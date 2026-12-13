import type { App, FileManager } from "obsidian";
import { log, redactSensitiveText } from "../log";
import {
    type AutoSyncEligibility,
    type ConflictModalContext,
    type ConflictResolutionDecision,
    type ConflictResolutionHandler,
    type ConnectionCheckResult,
    isSyncCancelledError,
    type MassDeletionConfirmHandler,
    type MassDeletionSummary,
    type ProgressReporter,
    type QueuedVaultEvent,
    type SyncLogEvent,
    type SyncResult,
    type SyncRunRecord,
    type SyncRunStatus,
    type SyncRunSummary,
    type SyncRunTrigger,
    type VaultDavSettings,
    type WebDavClientConfig
} from "../types";
import { resolveConflictModal } from "../ui/conflict_modal";
import { confirmMassDeletionModal } from "../ui/safety_modal";
import { util } from "../utilities";
import { WebDavClient } from "../webdav/client";
import { SyncEngine } from "./engine";
import { createEmptyRunSummary, SyncHistoryStore } from "./history";
import { SyncStateStore } from "./state";

export type ConfigFailureState =
    | "missing_app_password"
    | "missing_secret_storage"
    | "unconfigured";

export interface CoordinatorCredentials {
    appPassword: string;
    failureState: ConfigFailureState | null;
}

export interface SyncCoordinatorHost {
    app: App;
    awaitAutoSyncEligibility: (skipLogPrefix: string) => Promise<boolean>;
    getFileManager: () => FileManager | null;
    getLifecycleVersion: () => number;
    getResolvedClientConfig: (
        resolvedSettings: VaultDavSettings,
        appPassword: string
    ) => WebDavClientConfig;
    getResolvedSettings: () => VaultDavSettings;
    getSettings: () => VaultDavSettings;
    isAutoSyncPaused: () => boolean;
    isResolvingConflict: () => boolean;
    isSyncing: () => boolean;
    isUnloaded: () => boolean;
    noteFullSyncFinished: (timestamp: number) => void;
    noteOfflineEligibilitySkip: (reason: string) => void;
    progressReporter: ProgressReporter;
    refreshSyncLogViews: (toolbarOnly: boolean) => void;
    reportProgress: (message: string) => void;
    resetSyncLogViewsAfterClear: () => void;
    resolveActiveCredentials: () => CoordinatorCredentials;
    setStatusBarError: (message: string) => void;
    setSyncing: (syncing: boolean) => void;
    suppressLocalMutation: (path: string) => void;
}

interface SyncExecutionOptions {
    allowInteractiveModals: boolean;
    appPassword: string;
    execute: (engine: SyncEngine, signal: AbortSignal) => Promise<SyncResult>;
    isTargeted: boolean;
    syncVersion: number;
    trigger: SyncRunTrigger;
}

function createFallbackSummary(result: SyncResult): SyncRunSummary {
    if (result.summary !== undefined) {
        return { ...result.summary };
    }
    const summary: SyncRunSummary = createEmptyRunSummary();
    summary.conflictsResolved = result.conflictsResolved;
    summary.deletedLocal = result.deletedLocal;
    summary.deletedRemote = result.deletedRemote;
    summary.downloaded = result.downloaded;
    summary.errors = result.errors.length;
    summary.uploaded = result.uploaded;
    return summary;
}

function hasVisibleSyncChanges(result: SyncResult): boolean {
    return (
        (Number.isFinite(result.uploaded) && result.uploaded > 0) ||
        (Number.isFinite(result.downloaded) && result.downloaded > 0) ||
        (Number.isFinite(result.conflictsResolved) &&
            result.conflictsResolved > 0) ||
        (Number.isFinite(result.deletedLocal) && result.deletedLocal > 0) ||
        (Number.isFinite(result.deletedRemote) && result.deletedRemote > 0)
    );
}

export class SyncCoordinator {
    private readonly activeConnectionProbes: Set<AbortController> =
        new Set<AbortController>();
    private activeSyncAbortController: AbortController | null = null;
    private historyStore: SyncHistoryStore | null = null;
    private readonly host: SyncCoordinatorHost;
    private lastAutoConfigFailureState: ConfigFailureState | null = null;
    private runIdSequence: number = 0;
    private stateStore: SyncStateStore | null = null;

    public constructor(host: SyncCoordinatorHost) {
        this.host = host;
    }

    public abortActiveOperations(): void {
        if (this.activeSyncAbortController !== null) {
            const controller: AbortController = this.activeSyncAbortController;
            this.activeSyncAbortController = null;
            if (!controller.signal.aborted) {
                controller.abort();
            }
        }
        for (const probeController of [...this.activeConnectionProbes]) {
            this.activeConnectionProbes.delete(probeController);
            if (!probeController.signal.aborted) {
                probeController.abort();
            }
        }
        this.lastAutoConfigFailureState = null;
    }

    public cancelActiveSync(): void {
        if (
            this.activeSyncAbortController === null ||
            this.activeSyncAbortController.signal.aborted
        ) {
            return;
        }
        this.activeSyncAbortController.abort();
        if (!this.host.isUnloaded()) {
            this.host.reportProgress("Cancelling synchronization...");
            this.host.refreshSyncLogViews(true);
        }
    }

    public async clearSyncHistory(): Promise<void> {
        const clearVersion: number = this.host.getLifecycleVersion();
        const store: SyncHistoryStore = this.getHistoryStore();
        await store.clear();
        if (this.isStale(clearVersion)) {
            return;
        }
        if (!this.host.isSyncing()) {
            this.host.reportProgress("");
        }
        this.host.resetSyncLogViewsAfterClear();
    }

    private createRunId(timestamp: number): string {
        this.runIdSequence += 1;
        const safeTimestamp: number =
            Number.isFinite(timestamp) && timestamp > 0
                ? Math.floor(timestamp)
                : 0;
        return `${safeTimestamp}-${this.runIdSequence}`;
    }

    private createSyncEngine(
        appPassword: string,
        allowInteractiveModals: boolean
    ): SyncEngine {
        const resolvedSettings: VaultDavSettings =
            this.host.getResolvedSettings();
        const clientConfig: WebDavClientConfig =
            this.host.getResolvedClientConfig(resolvedSettings, appPassword);
        const configDir: string = this.host.app.vault.configDir;
        const store: SyncStateStore = this.getStateStore();
        const client: WebDavClient = new WebDavClient(
            clientConfig,
            undefined,
            configDir
        );
        const confirmMassDeletion: MassDeletionConfirmHandler | null =
            allowInteractiveModals
                ? (
                      summary: MassDeletionSummary,
                      signal?: AbortSignal
                  ): Promise<boolean> =>
                      confirmMassDeletionModal(this.host.app, summary, signal)
                : null;
        const resolveConflictInteractive: ConflictResolutionHandler | null =
            allowInteractiveModals
                ? (
                      context: ConflictModalContext,
                      signal?: AbortSignal
                  ): Promise<ConflictResolutionDecision> =>
                      resolveConflictModal(this.host.app, context, signal)
                : null;
        return new SyncEngine(
            this.host.app.vault,
            client,
            store,
            resolvedSettings,
            this.host.progressReporter,
            (mutatedPath: string): void => {
                this.host.suppressLocalMutation(mutatedPath);
            },
            confirmMassDeletion,
            resolveConflictInteractive,
            this.host.getFileManager()
        );
    }

    private createSyncRunRecord(
        trigger: SyncRunTrigger,
        status: SyncRunStatus,
        startedAt: number,
        finishedAt: number,
        summary: SyncRunSummary,
        events: SyncLogEvent[]
    ): SyncRunRecord {
        return {
            collapsedCount: 1,
            detailsPruned: false,
            durationMs: Math.max(0, finishedAt - startedAt),
            events,
            finishedAt,
            id: this.createRunId(finishedAt),
            omittedEvents: 0,
            startedAt,
            status,
            summary,
            trigger
        };
    }

    private async executeSyncRun(
        options: SyncExecutionOptions
    ): Promise<SyncResult | null> {
        const {
            allowInteractiveModals,
            appPassword,
            execute,
            isTargeted,
            syncVersion,
            trigger
        } = options;
        const startedAt: number = Date.now();
        let hasErrorStatus: boolean = false;
        const controller: AbortController = new AbortController();
        this.activeSyncAbortController = controller;
        this.host.setSyncing(true);
        if (!isTargeted) {
            this.host.reportProgress("Scanning vault...");
        }
        this.host.refreshSyncLogViews(true);
        try {
            const engine: SyncEngine = this.createSyncEngine(
                appPassword,
                allowInteractiveModals
            );
            if (!isTargeted && trigger === "manual") {
                log.notify("Starting synchronization...");
            }
            const result: SyncResult = await execute(engine, controller.signal);
            if (this.isStale(syncVersion)) {
                return null;
            }
            const completed: {
                hasError: boolean;
                result: SyncResult | null;
            } = await this.handleCompletedSyncResult(
                result,
                trigger,
                isTargeted,
                startedAt,
                syncVersion
            );
            hasErrorStatus = completed.hasError;
            return completed.result;
        } catch (err: unknown) {
            if (this.isStale(syncVersion)) {
                return null;
            }
            hasErrorStatus = await this.handleSyncRunError(
                err,
                trigger,
                isTargeted,
                startedAt,
                syncVersion
            );
            return null;
        } finally {
            if (this.activeSyncAbortController === controller) {
                this.activeSyncAbortController = null;
            }
            if (this.host.getLifecycleVersion() === syncVersion) {
                if (!hasErrorStatus && !this.host.isUnloaded()) {
                    this.host.reportProgress("");
                }
                this.host.setSyncing(false);
                if (!this.host.isUnloaded()) {
                    if (!isTargeted) {
                        this.host.noteFullSyncFinished(Date.now());
                    }
                    this.host.refreshSyncLogViews(false);
                }
            }
        }
    }

    private getHistoryStore(): SyncHistoryStore {
        if (this.historyStore === null) {
            const configDir: string = this.host.app.vault.configDir;
            this.historyStore = new SyncHistoryStore(
                this.host.app.vault.adapter,
                util.getSyncHistoryFilePath(configDir),
                configDir
            );
        }
        return this.historyStore;
    }

    private getStateStore(): SyncStateStore {
        if (this.stateStore === null) {
            const configDir: string = this.host.app.vault.configDir;
            this.stateStore = new SyncStateStore(
                this.host.app.vault.adapter,
                util.getSyncStateFilePath(configDir),
                configDir
            );
        }
        return this.stateStore;
    }

    public getSyncHistoryRuns(): SyncRunRecord[] {
        return this.historyStore !== null ? this.historyStore.getRuns() : [];
    }

    private async handleCompletedSyncResult(
        result: SyncResult,
        trigger: SyncRunTrigger,
        isTargeted: boolean,
        startedAt: number,
        syncVersion: number
    ): Promise<{ hasError: boolean; result: SyncResult | null }> {
        const finishedAt: number = Date.now();
        const runSummary: SyncRunSummary = createFallbackSummary(result);
        const events: SyncLogEvent[] = Array.isArray(result.events)
            ? result.events
            : [];

        if (result.cancelled === true) {
            const cancelledRecord: SyncRunRecord = this.createSyncRunRecord(
                trigger,
                "cancelled",
                startedAt,
                finishedAt,
                runSummary,
                events
            );
            await this.recordSyncRunSafely(cancelledRecord);
            if (this.isStale(syncVersion)) {
                return { hasError: false, result: null };
            }
            if (result.errors.length > 0) {
                log.notify(
                    `Sync cancelled with ${result.errors.length} error(s) (up: ${result.uploaded}, down: ${result.downloaded}).`
                );
            } else if (!isTargeted) {
                if (hasVisibleSyncChanges(result)) {
                    log.notify(
                        `Sync cancelled (up: ${result.uploaded}, down: ${result.downloaded}, conflicts: ${result.conflictsResolved}, del: ${result.deletedLocal + result.deletedRemote}).`
                    );
                } else {
                    log.notify("Sync cancelled.");
                }
            }
            return { hasError: false, result };
        }

        if (result.aborted === true) {
            const abortedRecord: SyncRunRecord = this.createSyncRunRecord(
                trigger,
                result.errors.length > 0 ? "failed" : "cancelled",
                startedAt,
                finishedAt,
                runSummary,
                events
            );
            await this.recordSyncRunSafely(abortedRecord);
            if (this.isStale(syncVersion)) {
                return { hasError: false, result: null };
            }
            if (isTargeted || result.errors.length > 0) {
                this.host.setStatusBarError("VaultDAV: mass deletion blocked");
                log.notify(
                    "Mass deletion blocked by safety guard; run a manual sync to review and confirm."
                );
                return { hasError: true, result };
            }
            log.notify(
                "Synchronization aborted by mass deletion safety guard."
            );
            return { hasError: false, result };
        }

        const runRecord: SyncRunRecord = this.createSyncRunRecord(
            trigger,
            result.errors.length > 0 ? "partial" : "success",
            startedAt,
            finishedAt,
            runSummary,
            events
        );
        await this.recordSyncRunSafely(runRecord);
        if (this.isStale(syncVersion)) {
            return { hasError: false, result: null };
        }

        if (result.errors.length > 0) {
            const errorStatusText: string =
                result.errors.length === 1
                    ? "VaultDAV: 1 sync error"
                    : `VaultDAV: ${result.errors.length} sync errors`;
            this.host.setStatusBarError(errorStatusText);
            log.notify(
                `Sync completed with ${result.errors.length} error(s). Uploaded ${result.uploaded}, downloaded ${result.downloaded}.`
            );
            return { hasError: true, result };
        }

        if (!isTargeted && (trigger === "manual" || hasVisibleSyncChanges(result))) {
            log.notify(
                `Sync complete (up: ${result.uploaded}, down: ${result.downloaded}, conflicts: ${result.conflictsResolved}, del: ${result.deletedLocal + result.deletedRemote}).`
            );
        }
        return { hasError: false, result };
    }

    private async handleSyncRunError(
        err: unknown,
        trigger: SyncRunTrigger,
        isTargeted: boolean,
        startedAt: number,
        syncVersion: number
    ): Promise<boolean> {
        const finishedAt: number = Date.now();
        if (isSyncCancelledError(err)) {
            const cancelledRun: SyncRunRecord = this.createSyncRunRecord(
                trigger,
                "cancelled",
                startedAt,
                finishedAt,
                createEmptyRunSummary(),
                []
            );
            await this.recordSyncRunSafely(cancelledRun);
            if (this.isStale(syncVersion)) {
                return false;
            }
            if (!isTargeted) {
                log.notify("Sync cancelled.");
            }
            return false;
        }

        const msg: string = err instanceof Error ? err.message : String(err);
        const failedSummary: SyncRunSummary = createEmptyRunSummary();
        failedSummary.errors = 1;
        const failedRun: SyncRunRecord = this.createSyncRunRecord(
            trigger,
            "failed",
            startedAt,
            finishedAt,
            failedSummary,
            [
                {
                    kind: "error",
                    message: redactSensitiveText(msg)
                }
            ]
        );
        await this.recordSyncRunSafely(failedRun);
        if (this.isStale(syncVersion)) {
            return false;
        }
        this.host.setStatusBarError("VaultDAV: sync failed");
        log.error(
            isTargeted
                ? "Real-time synchronization failed:"
                : "Synchronization failed:",
            err
        );
        log.notify(`Sync failed: ${msg}`);
        return true;
    }

    public initializeStores(): void {
        const configDir: string = this.host.app.vault.configDir;
        this.stateStore = new SyncStateStore(
            this.host.app.vault.adapter,
            util.getSyncStateFilePath(configDir),
            configDir
        );
        this.historyStore = new SyncHistoryStore(
            this.host.app.vault.adapter,
            util.getSyncHistoryFilePath(configDir),
            configDir
        );
    }

    public isCancellingSync(): boolean {
        return (
            this.activeSyncAbortController !== null &&
            this.activeSyncAbortController.signal.aborted
        );
    }

    private isStale(version: number): boolean {
        return (
            this.host.isUnloaded() ||
            this.host.getLifecycleVersion() !== version
        );
    }

    public async loadSyncHistory(): Promise<SyncRunRecord[]> {
        try {
            const store: SyncHistoryStore = this.getHistoryStore();
            const data = await store.load(
                this.host.getSettings().syncLogRetentionDays
            );
            return data.runs;
        } catch (err: unknown) {
            log.warn("Failed to load sync history:", err);
            return [];
        }
    }

    private notifyConfigFailure(
        trigger: SyncRunTrigger,
        failureState: ConfigFailureState
    ): void {
        switch (failureState) {
            case "missing_secret_storage":
                if (
                    this.shouldNotifyConfigFailure(
                        trigger,
                        failureState,
                        "Skipping auto-sync: secret storage is unavailable."
                    )
                ) {
                    log.notify(
                        "Obsidian 1.13.2 or newer is required for secure password storage."
                    );
                }
                return;
            case "unconfigured":
                if (
                    this.shouldNotifyConfigFailure(
                        trigger,
                        failureState,
                        "Skipping auto-sync: plugin is not configured."
                    )
                ) {
                    log.notify(
                        "Configure Nextcloud WebDAV settings before syncing."
                    );
                }
                return;
            case "missing_app_password":
                if (
                    this.shouldNotifyConfigFailure(
                        trigger,
                        failureState,
                        "Skipping auto-sync: app password secret is missing."
                    )
                ) {
                    log.notify(
                        "App password secret was not found in secret storage."
                    );
                }
                return;
            default: {
                const exhaustive: never = failureState;
                return exhaustive;
            }
        }
    }

    private async recordSyncRunSafely(run: SyncRunRecord): Promise<void> {
        try {
            const store: SyncHistoryStore = this.getHistoryStore();
            await store.recordRun(
                run,
                this.host.getSettings().syncLogRetentionDays,
                run.finishedAt
            );
        } catch (err: unknown) {
            log.warn("Failed to save sync history entry:", err);
        }
    }

    public resetConfigFailureState(): void {
        this.lastAutoConfigFailureState = null;
    }

    private shouldNotifyConfigFailure(
        trigger: SyncRunTrigger,
        state: ConfigFailureState,
        debugMessage: string
    ): boolean {
        if (trigger === "manual") {
            return true;
        }
        if (this.lastAutoConfigFailureState === state) {
            log.debug(debugMessage);
            return false;
        }
        this.lastAutoConfigFailureState = state;
        return true;
    }

    public async testConnection(externalSignal?: AbortSignal): Promise<boolean> {
        if (this.host.isUnloaded() || externalSignal?.aborted === true) {
            return false;
        }
        const testVersion: number = this.host.getLifecycleVersion();
        const creds: CoordinatorCredentials =
            this.host.resolveActiveCredentials();
        if (creds.failureState === "missing_secret_storage") {
            log.notify(
                "Obsidian 1.13.2 or newer is required for secure password storage."
            );
            return false;
        }
        if (creds.failureState === "unconfigured") {
            log.notify("Configure server URL, username, and app password first.");
            return false;
        }
        if (creds.failureState === "missing_app_password") {
            log.notify("App password secret was not found in secret storage.");
            return false;
        }

        const controller: AbortController = new AbortController();
        this.activeConnectionProbes.add(controller);
        const onExternalAbort = (): void => {
            if (!controller.signal.aborted) {
                controller.abort();
            }
        };
        if (externalSignal !== undefined) {
            externalSignal.addEventListener("abort", onExternalAbort, {
                once: true
            });
        }

        try {
            const resolvedSettings: VaultDavSettings =
                this.host.getResolvedSettings();
            const clientConfig: WebDavClientConfig =
                this.host.getResolvedClientConfig(
                    resolvedSettings,
                    creds.appPassword
                );
            const client: WebDavClient = new WebDavClient(
                clientConfig,
                undefined,
                this.host.app.vault.configDir
            );
            const result: ConnectionCheckResult = await client.probeConnection(
                controller.signal
            );
            if (this.isStale(testVersion) || controller.signal.aborted) {
                return false;
            }
            if (result.ok && result.baseDirExists) {
                log.notify("Connection to Nextcloud WebDAV succeeded.");
                return true;
            }
            if (result.ok) {
                log.notify(
                    "Connection succeeded; remote base directory will be created on first sync."
                );
                return true;
            }
            const reason: string = (result.reason ?? "").trim();
            if (reason !== "") {
                log.notify(`Connection failed: ${reason}`);
            } else {
                log.notify(
                    "Connection failed: remote folder could not be verified."
                );
            }
            return false;
        } catch (err: unknown) {
            if (
                this.isStale(testVersion) ||
                controller.signal.aborted ||
                isSyncCancelledError(err)
            ) {
                return false;
            }
            const msg: string = err instanceof Error ? err.message : String(err);
            log.error("Connection test failed:", err);
            log.notify(`Connection failed: ${msg}`);
            return false;
        } finally {
            this.activeConnectionProbes.delete(controller);
            if (externalSignal !== undefined) {
                externalSignal.removeEventListener("abort", onExternalAbort);
            }
        }
    }

    public async triggerSync(
        trigger: SyncRunTrigger = "manual"
    ): Promise<SyncResult | null> {
        if (this.host.isUnloaded()) {
            return null;
        }
        const syncVersion: number = this.host.getLifecycleVersion();
        if (this.host.isSyncing()) {
            if (trigger === "auto") {
                log.debug(
                    "Skipping scheduled auto-sync: synchronization is already in progress."
                );
                return null;
            }
            log.notify("Synchronization is already in progress.");
            return null;
        }
        if (this.host.isResolvingConflict()) {
            if (trigger === "auto") {
                log.debug(
                    "Skipping auto-sync: conflict resolution is in progress."
                );
                return null;
            }
            log.notify("Finish resolving conflicts before syncing.");
            return null;
        }
        if (trigger === "auto") {
            if (this.host.isAutoSyncPaused()) {
                log.debug("Skipping auto-sync: automatic sync is paused.");
                return null;
            }
            const syncEligibility: AutoSyncEligibility | null =
                util.checkAutoSyncEligibilitySync(this.host.getSettings());
            if (syncEligibility !== null && !syncEligibility.allowed) {
                this.host.noteOfflineEligibilitySkip(syncEligibility.reason);
                log.debug(`Skipping auto-sync: ${syncEligibility.reason}`);
                return null;
            }
            if (syncEligibility === null) {
                const allowed: boolean =
                    await this.host.awaitAutoSyncEligibility(
                        "Skipping auto-sync"
                    );
                if (
                    !allowed ||
                    this.isStale(syncVersion) ||
                    this.host.isSyncing() ||
                    this.host.isResolvingConflict() ||
                    this.host.isAutoSyncPaused()
                ) {
                    return null;
                }
            }
        }
        const creds: CoordinatorCredentials =
            this.host.resolveActiveCredentials();
        if (creds.failureState !== null) {
            this.notifyConfigFailure(trigger, creds.failureState);
            return null;
        }

        this.lastAutoConfigFailureState = null;
        return await this.executeSyncRun({
            allowInteractiveModals: trigger === "manual",
            appPassword: creds.appPassword,
            execute: (
                engine: SyncEngine,
                signal: AbortSignal
            ): Promise<SyncResult> => engine.runSync(signal),
            isTargeted: false,
            syncVersion,
            trigger
        });
    }

    public async triggerTargetedSync(
        events: ReadonlyArray<QueuedVaultEvent>
    ): Promise<SyncResult | null> {
        const settings: VaultDavSettings = this.host.getSettings();
        if (
            this.host.isUnloaded() ||
            !settings.enableRealtimeSync ||
            events.length === 0 ||
            this.host.isSyncing() ||
            this.host.isResolvingConflict()
        ) {
            return null;
        }
        const syncVersion: number = this.host.getLifecycleVersion();
        if (this.host.isAutoSyncPaused()) {
            log.debug("Skipping real-time sync: automatic sync is paused.");
            return null;
        }
        const syncEligibility: AutoSyncEligibility | null =
            util.checkAutoSyncEligibilitySync(settings);
        if (syncEligibility !== null && !syncEligibility.allowed) {
            this.host.noteOfflineEligibilitySkip(syncEligibility.reason);
            log.debug(`Skipping real-time sync: ${syncEligibility.reason}`);
            return null;
        }
        if (syncEligibility === null) {
            const allowed: boolean = await this.host.awaitAutoSyncEligibility(
                "Skipping real-time sync"
            );
            if (
                !allowed ||
                this.isStale(syncVersion) ||
                this.host.isSyncing() ||
                this.host.isResolvingConflict() ||
                this.host.isAutoSyncPaused() ||
                !this.host.getSettings().enableRealtimeSync
            ) {
                return null;
            }
        }
        const creds: CoordinatorCredentials =
            this.host.resolveActiveCredentials();
        if (creds.failureState !== null) {
            if (creds.failureState === "missing_app_password") {
                log.debug(
                    "Skipping real-time sync: app password secret is missing."
                );
            } else {
                log.debug("Skipping real-time sync: plugin is not configured.");
            }
            return null;
        }

        return await this.executeSyncRun({
            allowInteractiveModals: false,
            appPassword: creds.appPassword,
            execute: (
                engine: SyncEngine,
                signal: AbortSignal
            ): Promise<SyncResult> => engine.runTargetedSync(events, signal),
            isTargeted: true,
            syncVersion,
            trigger: "auto"
        });
    }
}
