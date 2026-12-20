import type { App, FileManager } from "obsidian";
import { log, redactSensitiveText } from "../log";
import { sanitizeSyncDirection } from "../settings_schema";
import type {
    ActiveCredentialsResult,
    AutoConfigFailureState
} from "../settings_store";
import {
    type AutoSyncEligibility,
    type ConfigSyncOptions,
    type ConflictModalContext,
    type ConflictResolutionDecision,
    type ConflictResolutionHandler,
    type ConnectionCheckResult,
    isSyncCancelledError,
    type MassDeletionConfirmHandler,
    type MassDeletionSummary,
    type ProgressReporter,
    type QueuedVaultEvent,
    type RemoteQuotaInfo,
    type SyncLogEvent,
    type SyncPreviewSummary,
    type SyncResult,
    type SyncRunOptions,
    type SyncRunRecord,
    type SyncRunStatus,
    type SyncRunSummary,
    type SyncRunTrigger,
    type SyncStateRecord,
    type VaultDavSettings,
    type WebDavClientConfig,
    type WebDavTargetId
} from "../types";
import { resolveConflictModal } from "../ui/conflict_modal";
import { browseRemoteFolderModal } from "../ui/folder_browser_modal";
import { openSyncPreviewModal } from "../ui/preview_modal";
import {
    confirmMassDeletionModal,
    confirmResetSyncIndexModal
} from "../ui/safety_modal";
import { util } from "../utilities";
import { WebDavClient } from "../webdav/client";
import {
    resolveClientCapabilities,
    sanitizeWebDavTargetId
} from "../webdav/targets/registry";
import {
    buildSyncRunRecord,
    type CompletedSyncOutcome,
    handleCompletedSyncResult,
    handleSyncRunError,
    notifyTestConnectionFailureState,
    notifyTestConnectionResult,
    type SyncResultRecordContext
} from "./coordinator_results";
import { SyncEngine } from "./engine";
import { normalizeRemoteTargetKey } from "./engine_helpers";
import { SyncHistoryStore } from "./history";
import { SyncStateStore } from "./state";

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
    resolveActiveCredentials: () => ActiveCredentialsResult;
    setStatusBarError: (message: string) => void;
    setSyncing: (syncing: boolean) => void;
    suppressLocalMutation: (path: string) => void;
}

type AutoSyncGateDecision = "allow" | "deny" | "needs_async";

interface SyncExecutionOptions {
    allowInteractiveModals: boolean;
    appPassword: string;
    execute: (engine: SyncEngine, signal: AbortSignal) => Promise<SyncResult>;
    isTargeted: boolean;
    syncVersion: number;
    trigger: SyncRunTrigger;
}

export class SyncCoordinator {
    private readonly activeConnectionProbes: Set<AbortController> =
        new Set<AbortController>();
    private activePreviewController: AbortController | null = null;
    private activeResetController: AbortController | null = null;
    private activeSyncAbortController: AbortController | null = null;
    private hasLoadedStateStore: boolean = false;
    private historyStore: SyncHistoryStore | null = null;
    private readonly host: SyncCoordinatorHost;
    private isPreviewingSync: boolean = false;
    private isResettingSyncIndex: boolean = false;
    private lastAutoConfigFailureState: AutoConfigFailureState | null = null;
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
        if (this.activeResetController !== null) {
            const resetController: AbortController = this.activeResetController;
            this.activeResetController = null;
            if (!resetController.signal.aborted) {
                resetController.abort();
            }
        }
        this.isResettingSyncIndex = false;
        if (this.activePreviewController !== null) {
            const previewController: AbortController =
                this.activePreviewController;
            this.activePreviewController = null;
            if (!previewController.signal.aborted) {
                previewController.abort();
            }
        }
        this.isPreviewingSync = false;
        for (const probeController of [...this.activeConnectionProbes]) {
            this.activeConnectionProbes.delete(probeController);
            if (!probeController.signal.aborted) {
                probeController.abort();
            }
        }
        this.lastAutoConfigFailureState = null;
    }

    public async browseRemoteFolders(
        initialPath?: string,
        externalSignal?: AbortSignal
    ): Promise<string | null> {
        if (this.host.isUnloaded() || externalSignal?.aborted === true) {
            return null;
        }
        const browseVersion: number = this.host.getLifecycleVersion();
        const creds: ActiveCredentialsResult =
            this.host.resolveActiveCredentials();
        if (creds.failureState !== null) {
            notifyTestConnectionFailureState(creds.failureState);
            return null;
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
            const client: WebDavClient = this.createWebDavClient(
                this.host.getResolvedSettings(),
                creds.appPassword
            );
            const selected: string | null = await browseRemoteFolderModal(
                this.host.app,
                client,
                initialPath ?? this.host.getSettings().remoteBaseDir,
                this.host.app.vault.configDir,
                controller.signal
            );
            if (this.isStale(browseVersion) || controller.signal.aborted) {
                return null;
            }
            return selected;
        } catch (err: unknown) {
            if (
                this.isStale(browseVersion) ||
                controller.signal.aborted ||
                isSyncCancelledError(err)
            ) {
                return null;
            }
            const msg: string = err instanceof Error ? err.message : String(err);
            log.error("Remote folder browser failed:", err);
            log.notify(`Could not open folder browser: ${msg}`);
            return null;
        } finally {
            this.activeConnectionProbes.delete(controller);
            if (externalSignal !== undefined) {
                externalSignal.removeEventListener("abort", onExternalAbort);
            }
        }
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

    private checkAutoSyncGateSync(
        settings: VaultDavSettings,
        skipLogPrefix: string
    ): AutoSyncGateDecision {
        if (this.host.isAutoSyncPaused()) {
            log.debug(`${skipLogPrefix}: automatic sync is paused.`);
            return "deny";
        }
        const syncEligibility: AutoSyncEligibility | null =
            util.checkAutoSyncEligibilitySync(settings);
        if (syncEligibility === null) {
            return "needs_async";
        }
        if (!syncEligibility.allowed) {
            this.host.noteOfflineEligibilitySkip(syncEligibility.reason);
            log.debug(`${skipLogPrefix}: ${syncEligibility.reason}`);
            return "deny";
        }
        return "allow";
    }

    public async clearSyncHistory(): Promise<void> {
        if (this.host.isUnloaded()) {
            return;
        }
        const clearVersion: number = this.host.getLifecycleVersion();
        const store: SyncHistoryStore = this.getHistoryStore();
        await store.clear();
        if (this.isStale(clearVersion)) {
            return;
        }
        if (!this.host.isSyncing() && !this.isPreviewingSync) {
            this.host.reportProgress("");
        }
        this.host.resetSyncLogViewsAfterClear();
    }

    private createResultRecordContext(): SyncResultRecordContext {
        return {
            createRunRecord: (
                trigger: SyncRunTrigger,
                status: SyncRunStatus,
                startedAt: number,
                finishedAt: number,
                summary: SyncRunSummary,
                events: SyncLogEvent[]
            ): SyncRunRecord =>
                buildSyncRunRecord(
                    this.createRunId(finishedAt),
                    trigger,
                    status,
                    startedAt,
                    finishedAt,
                    summary,
                    events
                ),
            isStale: (version: number): boolean => this.isStale(version),
            recordRunSafely: (run: SyncRunRecord): Promise<void> =>
                this.recordSyncRunSafely(run),
            setStatusBarError: (message: string): void => {
                this.host.setStatusBarError(message);
            }
        };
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
        const configSyncOptions: Readonly<ConfigSyncOptions> =
            util.sanitizeConfigSyncOptions(resolvedSettings);
        const store: SyncStateStore = this.getStateStore();
        store.setConfigSyncOptions(configSyncOptions);
        const client: WebDavClient = this.createWebDavClient(
            resolvedSettings,
            appPassword,
            configSyncOptions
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

    private createWebDavClient(
        resolvedSettings: VaultDavSettings,
        appPassword: string,
        configSyncOptions?: ConfigSyncOptions
    ): WebDavClient {
        const clientConfig: WebDavClientConfig =
            this.host.getResolvedClientConfig(resolvedSettings, appPassword);
        return new WebDavClient(
            clientConfig,
            undefined,
            this.host.app.vault.configDir,
            configSyncOptions
        );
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
        } else if (trigger === "manual") {
            this.host.reportProgress("Syncing file...");
        }
        this.host.refreshSyncLogViews(true);
        const resultContext: SyncResultRecordContext =
            this.createResultRecordContext();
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
            const completed: CompletedSyncOutcome =
                await handleCompletedSyncResult(
                    resultContext,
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
            hasErrorStatus = await handleSyncRunError(
                resultContext,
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
            this.finalizeSyncRun(syncVersion, hasErrorStatus, isTargeted);
        }
    }

    private finalizeSyncRun(
        syncVersion: number,
        hasErrorStatus: boolean,
        isTargeted: boolean
    ): void {
        if (this.host.getLifecycleVersion() !== syncVersion) {
            return;
        }
        if (!hasErrorStatus && !this.host.isUnloaded()) {
            this.host.reportProgress("");
        }
        this.host.setSyncing(false);
        if (this.host.isUnloaded()) {
            return;
        }
        if (!isTargeted) {
            this.host.noteFullSyncFinished(Date.now());
        }
        this.host.refreshSyncLogViews(false);
    }

    public async getCachedRemoteFileId(
        normalizedPath: string,
        expectedRemoteTarget: string,
        expectedTargetId: WebDavTargetId
    ): Promise<string | undefined> {
        if (this.host.isUnloaded() || normalizedPath === "") {
            return undefined;
        }
        const store: SyncStateStore = this.getStateStore();
        const loadVersion: number = this.host.getLifecycleVersion();
        if (
            !this.hasLoadedStateStore &&
            store.getRemoteTarget() === "" &&
            !this.host.isSyncing() &&
            !this.isResettingSyncIndex &&
            !this.isPreviewingSync
        ) {
            try {
                await store.loadMetadata();
            } catch (err: unknown) {
                log.debug("Failed to load cached sync state:", err);
                return undefined;
            }
            if (this.isStale(loadVersion) || this.stateStore !== store) {
                return undefined;
            }
            this.hasLoadedStateStore = true;
        }
        const currentTarget: string = store.getRemoteTarget();
        if (
            currentTarget === "" ||
            normalizeRemoteTargetKey(currentTarget) !==
                normalizeRemoteTargetKey(expectedRemoteTarget) ||
            store.getRemoteTargetId() !==
                sanitizeWebDavTargetId(expectedTargetId)
        ) {
            return undefined;
        }
        const record: SyncStateRecord | undefined =
            store.getRecord(normalizedPath);
        return record !== undefined && !record.isDirectory
            ? record.remoteFileId
            : undefined;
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
                configDir,
                util.sanitizeConfigSyncOptions(this.host.getSettings())
            );
        }
        return this.stateStore;
    }

    public getSyncHistoryRuns(): SyncRunRecord[] {
        return this.historyStore !== null ? this.historyStore.getRuns() : [];
    }

    public initializeStores(): void {
        this.hasLoadedStateStore = false;
        const configDir: string = this.host.app.vault.configDir;
        this.stateStore = new SyncStateStore(
            this.host.app.vault.adapter,
            util.getSyncStateFilePath(configDir),
            configDir,
            util.sanitizeConfigSyncOptions(this.host.getSettings())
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

    private isPostEligibilitySyncAllowed(
        allowed: boolean,
        syncVersion: number,
        requireRealtimeEnabled: boolean
    ): boolean {
        const settings: VaultDavSettings = this.host.getSettings();
        return (
            allowed &&
            !this.isStale(syncVersion) &&
            !this.host.isSyncing() &&
            !this.host.isResolvingConflict() &&
            !this.isResettingSyncIndex &&
            !this.isPreviewingSync &&
            !this.host.isAutoSyncPaused() &&
            (!requireRealtimeEnabled ||
                (settings.enableRealtimeSync &&
                    sanitizeSyncDirection(settings.syncDirection) !==
                        "download_only"))
        );
    }

    public isPreviewingSyncState(): boolean {
        return this.isPreviewingSync;
    }

    public isResettingSyncIndexState(): boolean {
        return this.isResettingSyncIndex;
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
        failureState: AutoConfigFailureState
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

    public async previewSync(): Promise<SyncPreviewSummary | null> {
        if (this.host.isUnloaded()) {
            return null;
        }
        if (this.host.isSyncing()) {
            log.notify(
                "Wait for synchronization to finish before previewing changes."
            );
            return null;
        }
        if (this.host.isResolvingConflict()) {
            log.notify(
                "Finish resolving conflicts before previewing changes."
            );
            return null;
        }
        if (this.isResettingSyncIndex) {
            log.notify("Local sync index reset is in progress.");
            return null;
        }
        if (this.isPreviewingSync || this.activePreviewController !== null) {
            log.notify("Sync preview is already in progress.");
            return null;
        }
        const creds: ActiveCredentialsResult =
            this.host.resolveActiveCredentials();
        if (creds.failureState !== null) {
            this.notifyConfigFailure("manual", creds.failureState);
            return null;
        }

        const previewVersion: number = this.host.getLifecycleVersion();
        const controller: AbortController = new AbortController();
        this.activePreviewController = controller;
        this.isPreviewingSync = true;
        this.host.reportProgress("Previewing sync changes...");
        this.host.refreshSyncLogViews(true);

        let summary: SyncPreviewSummary | null = null;
        let shouldApply: boolean = false;
        try {
            const engine: SyncEngine = this.createSyncEngine(
                creds.appPassword,
                false
            );
            summary = await engine.previewSync(controller.signal);
            if (this.isStale(previewVersion) || controller.signal.aborted) {
                return null;
            }
            this.host.reportProgress("");
            shouldApply = await openSyncPreviewModal(
                this.host.app,
                summary,
                controller.signal
            );
        } catch (err: unknown) {
            if (
                this.isStale(previewVersion) ||
                controller.signal.aborted ||
                isSyncCancelledError(err)
            ) {
                return null;
            }
            const rawMsg: string =
                err instanceof Error ? err.message.trim() : String(err).trim();
            const safeMsg: string =
                rawMsg !== "" ? redactSensitiveText(rawMsg) : "";
            log.error("Sync preview failed:", err);
            if (safeMsg !== "") {
                log.notify(`Sync preview failed: ${safeMsg}`);
            } else {
                log.notify("Sync preview failed.");
            }
            return null;
        } finally {
            if (this.activePreviewController === controller) {
                this.activePreviewController = null;
            }
            if (this.host.getLifecycleVersion() === previewVersion) {
                this.isPreviewingSync = false;
                if (!this.host.isUnloaded()) {
                    this.host.reportProgress("");
                    this.host.refreshSyncLogViews(true);
                }
            }
        }
        if (
            summary === null ||
            this.isStale(previewVersion) ||
            controller.signal.aborted
        ) {
            return null;
        }
        if (shouldApply) {
            await this.triggerSync("manual");
        }
        return summary;
    }

    private async probeOptionalQuota(
        client: WebDavClient,
        controller: AbortController,
        testVersion: number
    ): Promise<{ cancelled: boolean; quota: RemoteQuotaInfo | null }> {
        if (!resolveClientCapabilities(client).supportsQuota) {
            return { cancelled: false, quota: null };
        }
        try {
            const quota: RemoteQuotaInfo | null = await client.getQuota(
                controller.signal
            );
            if (this.isStale(testVersion) || controller.signal.aborted) {
                return { cancelled: true, quota: null };
            }
            return { cancelled: false, quota };
        } catch (quotaErr: unknown) {
            if (
                this.isStale(testVersion) ||
                controller.signal.aborted ||
                isSyncCancelledError(quotaErr)
            ) {
                return { cancelled: true, quota: null };
            }
            log.debug("Storage quota probe failed:", quotaErr);
            return { cancelled: false, quota: null };
        }
    }

    private async recordSyncRunSafely(run: SyncRunRecord): Promise<void> {
        try {
            const store: SyncHistoryStore = this.getHistoryStore();
            await store.recordRunWithoutSnapshot(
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

    public async resetSyncIndex(): Promise<boolean> {
        if (this.host.isUnloaded()) {
            return false;
        }
        if (this.host.isSyncing()) {
            log.notify(
                "Wait for synchronization to finish before resetting the local sync index."
            );
            return false;
        }
        if (this.host.isResolvingConflict()) {
            log.notify(
                "Finish resolving conflicts before resetting the local sync index."
            );
            return false;
        }
        if (this.isPreviewingSync) {
            log.notify(
                "Close the sync preview before resetting the local sync index."
            );
            return false;
        }
        if (this.activeResetController !== null || this.isResettingSyncIndex) {
            return false;
        }

        const resetVersion: number = this.host.getLifecycleVersion();
        const controller: AbortController = new AbortController();
        this.activeResetController = controller;
        let confirmed: boolean = false;
        try {
            confirmed = await confirmResetSyncIndexModal(
                this.host.app,
                controller.signal
            );
        } finally {
            if (this.activeResetController === controller) {
                this.activeResetController = null;
            }
        }
        if (
            !confirmed ||
            this.isStale(resetVersion) ||
            controller.signal.aborted
        ) {
            return false;
        }
        if (this.host.isSyncing()) {
            log.notify(
                "Wait for synchronization to finish before resetting the local sync index."
            );
            return false;
        }
        if (this.host.isResolvingConflict()) {
            log.notify(
                "Finish resolving conflicts before resetting the local sync index."
            );
            return false;
        }
        if (this.isPreviewingSync) {
            log.notify(
                "Close the sync preview before resetting the local sync index."
            );
            return false;
        }
        if (this.isResettingSyncIndex) {
            return false;
        }

        this.isResettingSyncIndex = true;
        try {
            await this.getStateStore().clear();
            if (this.isStale(resetVersion)) {
                return false;
            }
            log.notify("Local sync index reset.");
            return true;
        } catch (err: unknown) {
            if (this.isStale(resetVersion)) {
                return false;
            }
            log.error("Failed to reset local sync index:", err);
            log.notify("Failed to reset local sync index.");
            return false;
        } finally {
            if (this.host.getLifecycleVersion() === resetVersion) {
                this.isResettingSyncIndex = false;
            }
        }
    }

    private shouldNotifyConfigFailure(
        trigger: SyncRunTrigger,
        state: AutoConfigFailureState,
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
        const creds: ActiveCredentialsResult =
            this.host.resolveActiveCredentials();
        if (creds.failureState !== null) {
            notifyTestConnectionFailureState(creds.failureState);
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
            const client: WebDavClient = this.createWebDavClient(
                this.host.getResolvedSettings(),
                creds.appPassword
            );
            const result: ConnectionCheckResult = await client.probeConnection(
                controller.signal
            );
            if (this.isStale(testVersion) || controller.signal.aborted) {
                return false;
            }
            if (!result.ok) {
                return notifyTestConnectionResult(result);
            }
            const quotaOutcome: {
                cancelled: boolean;
                quota: RemoteQuotaInfo | null;
            } = await this.probeOptionalQuota(client, controller, testVersion);
            if (quotaOutcome.cancelled) {
                return false;
            }
            return notifyTestConnectionResult(result, quotaOutcome.quota);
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

    public async triggerManualTargetedSync(
        events: ReadonlyArray<QueuedVaultEvent>
    ): Promise<SyncResult | null> {
        if (this.host.isUnloaded() || events.length === 0) {
            return null;
        }
        const syncVersion: number = this.host.getLifecycleVersion();
        if (this.host.isSyncing()) {
            log.notify("Synchronization is already in progress.");
            return null;
        }
        if (this.host.isResolvingConflict()) {
            log.notify("Finish resolving conflicts before syncing.");
            return null;
        }
        if (this.isResettingSyncIndex) {
            log.notify("Local sync index reset is in progress.");
            return null;
        }
        if (this.isPreviewingSync) {
            log.notify("Finish or close the sync preview before syncing.");
            return null;
        }
        if (
            sanitizeSyncDirection(this.host.getSettings().syncDirection) ===
            "download_only"
        ) {
            return await this.triggerSync("manual");
        }
        const creds: ActiveCredentialsResult =
            this.host.resolveActiveCredentials();
        if (creds.failureState !== null) {
            this.notifyConfigFailure("manual", creds.failureState);
            return null;
        }
        this.lastAutoConfigFailureState = null;
        return await this.executeSyncRun({
            allowInteractiveModals: true,
            appPassword: creds.appPassword,
            execute: (
                engine: SyncEngine,
                signal: AbortSignal
            ): Promise<SyncResult> => engine.runTargetedSync(events, signal),
            isTargeted: true,
            syncVersion,
            trigger: "manual"
        });
    }

    public async triggerSync(
        trigger: SyncRunTrigger = "manual",
        options?: SyncRunOptions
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
        if (this.isResettingSyncIndex) {
            if (trigger === "auto") {
                log.debug(
                    "Skipping auto-sync: local sync index reset is in progress."
                );
                return null;
            }
            log.notify("Local sync index reset is in progress.");
            return null;
        }
        if (this.isPreviewingSync) {
            if (trigger === "auto") {
                log.debug(
                    "Skipping auto-sync: sync preview is in progress."
                );
                return null;
            }
            log.notify("Finish or close the sync preview before syncing.");
            return null;
        }
        if (trigger === "auto") {
            const gate: AutoSyncGateDecision = this.checkAutoSyncGateSync(
                this.host.getSettings(),
                "Skipping auto-sync"
            );
            if (gate === "deny") {
                return null;
            }
            if (gate === "needs_async") {
                const allowed: boolean =
                    await this.host.awaitAutoSyncEligibility(
                        "Skipping auto-sync"
                    );
                if (
                    !this.isPostEligibilitySyncAllowed(
                        allowed,
                        syncVersion,
                        false
                    )
                ) {
                    return null;
                }
            }
        }
        const creds: ActiveCredentialsResult =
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
            ): Promise<SyncResult> => engine.runSync(signal, options),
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
            sanitizeSyncDirection(settings.syncDirection) === "download_only" ||
            events.length === 0 ||
            this.host.isSyncing() ||
            this.host.isResolvingConflict() ||
            this.isResettingSyncIndex
        ) {
            return null;
        }
        if (this.isPreviewingSync) {
            log.debug("Skipping real-time sync: sync preview is in progress.");
            return null;
        }
        const syncVersion: number = this.host.getLifecycleVersion();
        const gate: AutoSyncGateDecision = this.checkAutoSyncGateSync(
            settings,
            "Skipping real-time sync"
        );
        if (gate === "deny") {
            return null;
        }
        if (gate === "needs_async") {
            const allowed: boolean = await this.host.awaitAutoSyncEligibility(
                "Skipping real-time sync"
            );
            if (
                !this.isPostEligibilitySyncAllowed(allowed, syncVersion, true)
            ) {
                return null;
            }
        }
        const creds: ActiveCredentialsResult =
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
