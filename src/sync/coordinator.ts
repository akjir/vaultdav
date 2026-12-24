import type { App, FileManager } from "obsidian";
import { log } from "../log";
import { sanitizeSyncDirection } from "../settings_schema";
import type {
    ActiveCredentialsResult,
    AutoConfigFailureState
} from "../settings_store";
import type {
    AutoSyncEligibility,
    ConfigSyncOptions,
    ConflictModalContext,
    ConflictResolutionDecision,
    ConflictResolutionHandler,
    MassDeletionConfirmHandler,
    MassDeletionSummary,
    ProgressReporter,
    QueuedVaultEvent,
    SyncLogEvent,
    SyncPreviewSummary,
    SyncResult,
    SyncRunOptions,
    SyncRunRecord,
    SyncRunStatus,
    SyncRunSummary,
    SyncRunTrigger,
    VaultDavSettings,
    WebDavClientConfig,
    WebDavTargetId
} from "../types";
import { resolveConflictModal } from "../ui/conflict_modal";
import { confirmMassDeletionModal } from "../ui/safety_modal";
import { util } from "../utilities";
import { WebDavClient } from "../webdav/client";
import { SyncPreviewRunner } from "./coordinator_preview";
import { SyncProbeRunner } from "./coordinator_probes";
import {
    buildSyncRunRecord,
    type CompletedSyncOutcome,
    handleCompletedSyncResult,
    handleSyncRunError,
    notifyAutoOrManualConfigFailure,
    type SyncResultRecordContext
} from "./coordinator_results";
import { SyncStoreController } from "./coordinator_stores";
import { SyncEngine } from "./engine";
import type { SyncStateStore } from "./state";

export interface SyncCoordinatorHost {
    app: App;
    awaitAutoSyncEligibility: (skipLogPrefix: string) => Promise<boolean>;
    consumeVerifiedAutoSyncEligibility?: () => boolean;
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

interface ActiveSyncRunState {
    controller: AbortController;
    didReportProgress: boolean;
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
    private activeSyncRun: ActiveSyncRunState | null = null;
    private readonly host: SyncCoordinatorHost;
    private lastAutoConfigFailureState: AutoConfigFailureState | null = null;
    private readonly preview: SyncPreviewRunner;
    private readonly probes: SyncProbeRunner;
    private runIdSequence: number = 0;
    private readonly stores: SyncStoreController;

    public constructor(host: SyncCoordinatorHost) {
        this.host = host;
        this.stores = new SyncStoreController({
            app: this.host.app,
            getLifecycleVersion: (): number => this.host.getLifecycleVersion(),
            getSettings: (): VaultDavSettings => this.host.getSettings(),
            isPreviewingSync: (): boolean => this.isPreviewingSyncState(),
            isResolvingConflict: (): boolean => this.host.isResolvingConflict(),
            isSyncing: (): boolean => this.host.isSyncing(),
            isUnloaded: (): boolean => this.host.isUnloaded(),
            refreshSyncLogViews: (toolbarOnly: boolean): void => {
                this.host.refreshSyncLogViews(toolbarOnly);
            },
            reportProgress: (message: string): void => {
                this.host.reportProgress(message);
            },
            resetSyncLogViewsAfterClear: (): void => {
                this.host.resetSyncLogViewsAfterClear();
            }
        });
        this.probes = new SyncProbeRunner({
            app: this.host.app,
            createWebDavClient: (
                resolvedSettings: VaultDavSettings,
                appPassword: string
            ): WebDavClient =>
                this.createWebDavClient(resolvedSettings, appPassword),
            getLifecycleVersion: (): number => this.host.getLifecycleVersion(),
            getResolvedSettings: (): VaultDavSettings =>
                this.host.getResolvedSettings(),
            getSettings: (): VaultDavSettings => this.host.getSettings(),
            isUnloaded: (): boolean => this.host.isUnloaded(),
            resolveActiveCredentials: (): ActiveCredentialsResult =>
                this.host.resolveActiveCredentials()
        });
        this.preview = new SyncPreviewRunner({
            app: this.host.app,
            createSyncEngine: (
                appPassword: string,
                allowInteractiveModals: boolean
            ): SyncEngine =>
                this.createSyncEngine(appPassword, allowInteractiveModals),
            getLifecycleVersion: (): number => this.host.getLifecycleVersion(),
            isResettingSyncIndex: (): boolean =>
                this.isResettingSyncIndexState(),
            isResolvingConflict: (): boolean => this.host.isResolvingConflict(),
            isSyncing: (): boolean => this.host.isSyncing(),
            isUnloaded: (): boolean => this.host.isUnloaded(),
            notifyConfigFailure: (
                failureState: AutoConfigFailureState
            ): void => {
                this.notifyConfigFailure("manual", failureState);
            },
            refreshSyncLogViews: (toolbarOnly: boolean): void => {
                this.host.refreshSyncLogViews(toolbarOnly);
            },
            reportProgress: (message: string): void => {
                this.host.reportProgress(message);
            },
            resolveActiveCredentials: (): ActiveCredentialsResult =>
                this.host.resolveActiveCredentials(),
            triggerManualSync: (): Promise<SyncResult | null> =>
                this.triggerSync("manual")
        });
    }

    public abortActiveOperations(): void {
        if (this.activeSyncRun !== null) {
            const controller: AbortController = this.activeSyncRun.controller;
            this.activeSyncRun = null;
            if (!controller.signal.aborted) {
                controller.abort();
            }
        }
        this.stores.abortReset();
        this.preview.abortPreview();
        this.probes.abortProbes();
        this.lastAutoConfigFailureState = null;
    }

    public async browseRemoteFolders(
        initialPath?: string,
        externalSignal?: AbortSignal
    ): Promise<string | null> {
        return await this.probes.browseRemoteFolders(
            initialPath,
            externalSignal
        );
    }

    public cancelActiveSync(): void {
        if (
            this.activeSyncRun === null ||
            this.activeSyncRun.controller.signal.aborted
        ) {
            return;
        }
        const run: ActiveSyncRunState = this.activeSyncRun;
        run.controller.abort();
        if (!this.host.isUnloaded()) {
            run.didReportProgress = true;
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
            if (this.host.consumeVerifiedAutoSyncEligibility?.() === true) {
                return "allow";
            }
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
        await this.stores.clearSyncHistory();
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
                this.stores.recordSyncRunSafely(run),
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
        allowInteractiveModals: boolean,
        progressReporter: ProgressReporter = this.host.progressReporter
    ): SyncEngine {
        const resolvedSettings: VaultDavSettings =
            this.host.getResolvedSettings();
        const configSyncOptions: Readonly<ConfigSyncOptions> =
            util.sanitizeConfigSyncOptions(resolvedSettings);
        const store: SyncStateStore = this.stores.getStateStore();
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
            progressReporter,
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

    public async ensureSyncHistoryLoaded(): Promise<SyncRunRecord[]> {
        return await this.stores.ensureSyncHistoryLoaded();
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
        const runState: ActiveSyncRunState = {
            controller,
            didReportProgress: !isTargeted || trigger === "manual"
        };
        this.activeSyncRun = runState;
        this.host.setSyncing(true);
        let resultContext: SyncResultRecordContext | null = null;
        try {
            resultContext = this.createResultRecordContext();
            if (!isTargeted) {
                this.host.reportProgress("Scanning vault...");
            } else if (trigger === "manual") {
                this.host.reportProgress("Syncing file...");
            }
            this.host.refreshSyncLogViews(true);
            const runProgressReporter: ProgressReporter = {
                reportProgress: (message: string): void => {
                    if (message !== "") {
                        runState.didReportProgress = true;
                    }
                    this.host.progressReporter.reportProgress(message);
                }
            };
            const engine: SyncEngine = this.createSyncEngine(
                appPassword,
                allowInteractiveModals,
                runProgressReporter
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
                resultContext ?? this.createResultRecordContext(),
                err,
                trigger,
                isTargeted,
                startedAt,
                syncVersion
            );
            return null;
        } finally {
            if (this.activeSyncRun === runState) {
                this.activeSyncRun = null;
            }
            this.finalizeSyncRun(
                syncVersion,
                hasErrorStatus,
                isTargeted,
                runState.didReportProgress
            );
        }
    }

    private finalizeSyncRun(
        syncVersion: number,
        hasErrorStatus: boolean,
        isTargeted: boolean,
        didReportProgress: boolean
    ): void {
        if (this.host.getLifecycleVersion() !== syncVersion) {
            return;
        }
        this.host.setSyncing(false);
        if (this.host.isUnloaded()) {
            return;
        }
        if (!hasErrorStatus && didReportProgress) {
            this.host.reportProgress("");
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
        return await this.stores.getCachedRemoteFileId(
            normalizedPath,
            expectedRemoteTarget,
            expectedTargetId
        );
    }

    public getSyncHistoryRuns(): SyncRunRecord[] {
        return this.stores.getSyncHistoryRuns();
    }

    public initializeStores(): void {
        this.stores.initializeStores();
    }

    public isCancellingSync(): boolean {
        return (
            this.activeSyncRun !== null &&
            this.activeSyncRun.controller.signal.aborted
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
            !this.isResettingSyncIndexState() &&
            !this.isPreviewingSyncState() &&
            !this.host.isAutoSyncPaused() &&
            (!requireRealtimeEnabled ||
                (settings.enableRealtimeSync &&
                    sanitizeSyncDirection(settings.syncDirection) !==
                        "download_only"))
        );
    }

    public isPreviewingSyncState(): boolean {
        return this.preview.isPreviewingSyncState();
    }

    public isResettingSyncIndexState(): boolean {
        return this.stores.isResettingSyncIndexState();
    }

    private isStale(version: number): boolean {
        return (
            this.host.isUnloaded() ||
            this.host.getLifecycleVersion() !== version
        );
    }

    private isSyncBlockedByActiveOperation(trigger: SyncRunTrigger): boolean {
        if (this.host.isSyncing()) {
            if (trigger === "auto") {
                log.debug(
                    "Skipping scheduled auto-sync: synchronization is already in progress."
                );
            } else {
                log.notify("Synchronization is already in progress.");
            }
            return true;
        }
        if (this.host.isResolvingConflict()) {
            if (trigger === "auto") {
                log.debug(
                    "Skipping auto-sync: conflict resolution is in progress."
                );
            } else {
                log.notify("Finish resolving conflicts before syncing.");
            }
            return true;
        }
        if (this.isResettingSyncIndexState()) {
            if (trigger === "auto") {
                log.debug(
                    "Skipping auto-sync: local sync index reset is in progress."
                );
            } else {
                log.notify("Local sync index reset is in progress.");
            }
            return true;
        }
        if (this.isPreviewingSyncState()) {
            if (trigger === "auto") {
                log.debug(
                    "Skipping auto-sync: sync preview is in progress."
                );
            } else {
                log.notify("Finish or close the sync preview before syncing.");
            }
            return true;
        }
        return false;
    }

    public async loadSyncHistory(): Promise<SyncRunRecord[]> {
        return await this.stores.loadSyncHistory();
    }

    private notifyConfigFailure(
        trigger: SyncRunTrigger,
        failureState: AutoConfigFailureState
    ): void {
        this.lastAutoConfigFailureState = notifyAutoOrManualConfigFailure(
            trigger,
            failureState,
            this.lastAutoConfigFailureState
        );
    }

    public async previewSync(): Promise<SyncPreviewSummary | null> {
        return await this.preview.previewSync();
    }

    public resetConfigFailureState(): void {
        this.lastAutoConfigFailureState = null;
    }

    public async resetSyncIndex(): Promise<boolean> {
        return await this.stores.resetSyncIndex();
    }

    public async testConnection(externalSignal?: AbortSignal): Promise<boolean> {
        return await this.probes.testConnection(externalSignal);
    }

    public async triggerManualTargetedSync(
        events: ReadonlyArray<QueuedVaultEvent>
    ): Promise<SyncResult | null> {
        if (this.host.isUnloaded() || events.length === 0) {
            return null;
        }
        const syncVersion: number = this.host.getLifecycleVersion();
        if (this.isSyncBlockedByActiveOperation("manual")) {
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
        if (this.isSyncBlockedByActiveOperation(trigger)) {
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
            this.isResettingSyncIndexState()
        ) {
            return null;
        }
        if (this.isPreviewingSyncState()) {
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

        this.lastAutoConfigFailureState = null;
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
