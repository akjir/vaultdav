import {
    Component,
    Plugin,
    type SecretStorage,
    type Stat,
    type TAbstractFile,
    TFile,
    TFolder,
    type WorkspaceLeaf
} from "obsidian";
import { log, redactSensitiveText } from "./log";
import {
    DEFAULT_APP_PASSWORD_SECRET_ID,
    DEFAULT_SETTINGS,
    hasEmbeddedUrlCredentials,
    hasServerUrlQueryOrHash,
    MAX_SYNC_INTERVAL_MINUTES,
    resolveRemoteBaseDir,
    sanitizeAppPassword,
    sanitizeChunkingThresholdMB,
    sanitizeChunkSizeMB,
    sanitizeConflictStrategy,
    sanitizeEnableRealtimeSync,
    sanitizeIgnorePatterns,
    sanitizeMassDeleteFileThreshold,
    sanitizeMassDeletePercentThreshold,
    sanitizeMaxFileSizeMB,
    sanitizePauseAutoSyncOnLowBattery,
    sanitizeRealtimeDebounceSeconds,
    sanitizeRemoteBaseDir,
    sanitizeResumeSyncCooldownSeconds,
    sanitizeSecretId,
    sanitizeServerUrl,
    sanitizeStartupSyncDelaySeconds,
    sanitizeSyncInterval,
    sanitizeSyncLogRetentionDays,
    sanitizeSyncOnlyOnWifi,
    sanitizeSyncOnReconnect,
    sanitizeSyncOnResume,
    sanitizeSyncOnStartup,
    sanitizeUsername,
    VaultDavSettingTab
} from "./settings";
import { SyncEngine } from "./sync/engine";
import { createEmptyRunSummary, SyncHistoryStore } from "./sync/history";
import { SyncStateStore } from "./sync/state";
import { VaultWatcher } from "./sync/watcher";
import {
    type ActiveConflictItem,
    type AutoSyncEligibility,
    type CompiledIgnoreRule,
    type ConflictModalContext,
    type ConflictResolutionDecision,
    type ConflictResolutionHandler,
    type ConflictStrategy,
    type ConnectionCheckResult,
    isSyncCancelledError,
    type MassDeletionConfirmHandler,
    type MassDeletionSummary,
    type ProgressReporter,
    type QueuedVaultEvent,
    type SyncResult,
    type SyncRunRecord,
    type SyncRunSummary,
    type SyncRunTrigger,
    type VaultDavSettings,
    type WebDavClientConfig
} from "./types";
import { resolveConflictModal } from "./ui/conflict_modal";
import { confirmMassDeletionModal } from "./ui/safety_modal";
import {
    collectActiveConflicts,
    SYNC_LOG_VIEW_TYPE,
    SyncLogView
} from "./ui/sync_log_view";
import { util } from "./utilities";
import { WebDavClient } from "./webdav/client";

interface ActiveConflictAttemptResult {
    needsRefresh: boolean;
    outcome: ActiveConflictResolutionOutcome;
}

type ActiveConflictReadResult =
    | {
          conflictContent: ArrayBuffer;
          conflictStat: Stat;
          localContent: ArrayBuffer;
          ok: true;
          originalStat: Stat | null;
      }
    | {
          attempt: ActiveConflictAttemptResult;
          ok: false;
      };

type ActiveConflictResolutionOutcome =
    | "aborted"
    | "cancelled"
    | "error"
    | "missing"
    | "resolved"
    | "skipped";

type AutoConfigFailureState =
    | "missing_app_password"
    | "missing_secret_storage"
    | "unconfigured";

export const RECONNECT_SYNC_DEBOUNCE_MS: number = 2000;

const MAX_MIGRATION_SECRET_ATTEMPTS: number = 1000;
const OFFLINE_ELIGIBILITY_REASON: string = "Device is offline";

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

function isFolderLikeAbstractFile(candidate: TAbstractFile): boolean {
    return (
        candidate instanceof TFolder ||
        ("children" in candidate &&
            Array.isArray((candidate as { children?: unknown }).children)) ||
        typeof (candidate as { isRoot?: unknown }).isRoot === "function"
    );
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
    return signal?.aborted === true;
}

function normalizeConflictMtime(mtime: number | undefined): number {
    return mtime !== undefined && Number.isFinite(mtime) && mtime > 0
        ? Math.floor(mtime)
        : 0;
}

export default class VaultDavPlugin extends Plugin implements ProgressReporter {
    private activeConflictAbortController: AbortController | null = null;
    private activeSyncAbortController: AbortController | null = null;
    private activeSyncInterval: number = 0;
    private activeSyncOnReconnect: boolean = false;
    private activeSyncOnResume: boolean = false;
    private autoSyncComponent: Component | null = null;
    private hasScheduledStartupSync: boolean = false;
    private historyStore: SyncHistoryStore | null = null;
    private isAutoSyncPaused: boolean = false;
    private isCheckingAutoSyncEligibility: boolean = false;
    private isLayoutReady: boolean = false;
    private isResolvingConflict: boolean = false;
    public isSyncing: boolean = false;
    private isUnloaded: boolean = false;
    private lastAutoConfigFailureState: AutoConfigFailureState | null = null;
    private lastFullSyncFinishedAt: number = 0;
    private lastResumeTriggerAt: number = 0;
    private lifecycleTriggersComponent: Component | null = null;
    private lifecycleVersion: number = 0;
    private realtimeSyncComponent: Component | null = null;
    private realtimeWatcher: VaultWatcher | null = null;
    private reconnectSyncTimerId: number | null = null;
    private runIdSequence: number = 0;
    private saveSettingsPromise: Promise<void> = Promise.resolve();
    private sawOfflineState: boolean = false;
    public settings: VaultDavSettings = { ...DEFAULT_SETTINGS };
    private startupSyncTimerId: number | null = null;
    private stateStore: SyncStateStore | null = null;
    private statusBarItem: HTMLElement | null = null;
    private syncIntervalId: number | null = null;

    private abortActiveConflictResolution(): void {
        if (this.activeConflictAbortController !== null) {
            const controller: AbortController =
                this.activeConflictAbortController;
            this.activeConflictAbortController = null;
            if (!controller.signal.aborted) {
                controller.abort();
            }
        }
        this.isResolvingConflict = false;
    }

    private async applyActiveConflictDecision(
        decision: ConflictResolutionDecision,
        normalizedOriginal: string,
        normalizedConflict: string,
        conflictContent: ArrayBuffer,
        configDir: string,
        signal: AbortSignal,
        notifyOnResolve: boolean
    ): Promise<ActiveConflictAttemptResult> {
        if (isSignalAborted(signal) || this.isUnloaded) {
            return { needsRefresh: false, outcome: "aborted" };
        }
        let contentToWrite: ArrayBuffer | null = null;
        switch (decision.choice) {
            case "keep_both":
                return { needsRefresh: false, outcome: "cancelled" };
            case "keep_local":
                break;
            case "keep_remote":
                contentToWrite = conflictContent;
                break;
            case "merge":
                if (
                    !(decision.mergedContent instanceof ArrayBuffer) ||
                    decision.mergedContent.byteLength > util.MAX_FILE_SIZE_BYTES
                ) {
                    log.warn(
                        "Conflict merge content is invalid or exceeds maximum size."
                    );
                    log.notify("Failed to apply conflict resolution.");
                    return { needsRefresh: false, outcome: "error" };
                }
                contentToWrite = decision.mergedContent;
                break;
            default: {
                const exhaustive: never = decision.choice;
                return exhaustive;
            }
        }

        if (contentToWrite !== null) {
            try {
                const targetStat: Stat | null =
                    typeof this.app.vault.adapter.stat === "function"
                        ? ((await this.app.vault.adapter.stat(
                              normalizedOriginal
                          )) ?? null)
                        : null;
                if (isSignalAborted(signal) || this.isUnloaded) {
                    return { needsRefresh: false, outcome: "aborted" };
                }
                if (targetStat !== null && targetStat.type !== "file") {
                    throw new Error(
                        `Conflict target is not a file: ${normalizedOriginal}`
                    );
                }
                await this.app.vault.adapter.writeBinary(
                    normalizedOriginal,
                    contentToWrite
                );
            } catch (err: unknown) {
                if (isSignalAborted(signal) || this.isUnloaded) {
                    return { needsRefresh: false, outcome: "aborted" };
                }
                log.warn("Failed to apply conflict resolution:", err);
                log.notify("Failed to apply conflict resolution.");
                return { needsRefresh: true, outcome: "error" };
            }
            if (isSignalAborted(signal) || this.isUnloaded) {
                return { needsRefresh: false, outcome: "aborted" };
            }
        }

        try {
            await this.trashResolvedConflictCopy(
                normalizedConflict,
                configDir,
                signal
            );
        } catch (err: unknown) {
            if (isSignalAborted(signal) || this.isUnloaded) {
                return { needsRefresh: false, outcome: "aborted" };
            }
            if (contentToWrite !== null) {
                log.warn(
                    "Updated original file, but could not remove conflict copy:",
                    err
                );
                log.notify(
                    "Updated original file, but could not remove the conflict copy."
                );
            } else {
                log.warn("Failed to apply conflict resolution:", err);
                log.notify("Failed to apply conflict resolution.");
            }
            return { needsRefresh: true, outcome: "error" };
        }
        if (isSignalAborted(signal) || this.isUnloaded) {
            return { needsRefresh: false, outcome: "aborted" };
        }

        if (notifyOnResolve) {
            log.notify("Conflict resolved.");
        }
        return { needsRefresh: true, outcome: "resolved" };
    }

    private async awaitAutoSyncEligibility(
        skipLogPrefix: string
    ): Promise<boolean> {
        if (this.isCheckingAutoSyncEligibility) {
            return false;
        }
        const probeVersion: number = this.lifecycleVersion;
        this.isCheckingAutoSyncEligibility = true;
        try {
            const eligibility: AutoSyncEligibility =
                await util.checkAutoSyncEligibility(this.settings);
            if (
                this.isUnloaded ||
                this.isSyncing ||
                this.isResolvingConflict ||
                this.lifecycleVersion !== probeVersion
            ) {
                return false;
            }
            if (this.isAutoSyncPaused) {
                log.debug(`${skipLogPrefix}: automatic sync is paused.`);
                return false;
            }
            if (!eligibility.allowed) {
                this.noteOfflineEligibilitySkip(eligibility.reason);
                log.debug(`${skipLogPrefix}: ${eligibility.reason}`);
                return false;
            }
            return true;
        } finally {
            if (this.lifecycleVersion === probeVersion) {
                this.isCheckingAutoSyncEligibility = false;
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
        if (!this.isUnloaded) {
            this.reportProgress("Cancelling synchronization...");
            this.refreshSyncLogViews(true);
        }
    }

    private clearAutoSyncTimer(): void {
        if (this.autoSyncComponent !== null) {
            const existing: Component = this.autoSyncComponent;
            this.autoSyncComponent = null;
            this.syncIntervalId = null;
            this.removeChild(existing);
        } else if (this.syncIntervalId !== null) {
            window.clearInterval(this.syncIntervalId);
            this.syncIntervalId = null;
        }
        this.activeSyncInterval = 0;
    }

    private clearIdleStatusBar(): void {
        if (this.statusBarItem === null || this.statusBarItem === undefined) {
            return;
        }
        this.statusBarItem.classList.remove("vaultdav-status-error");
        this.statusBarItem.classList.remove("vaultdav-status-paused");
        this.statusBarItem.removeAttribute("title");
        this.writeStatusBarText("");
    }

    private clearLifecycleTriggers(): void {
        this.clearStartupSyncTimer();
        this.clearReconnectSyncTimer();
        this.removeLifecycleTriggersComponent();
        this.activeSyncOnReconnect = false;
        this.activeSyncOnResume = false;
        this.hasScheduledStartupSync = false;
        this.lastFullSyncFinishedAt = 0;
        this.lastResumeTriggerAt = 0;
        this.sawOfflineState = false;
    }

    private clearRealtimeSync(): void {
        if (this.realtimeSyncComponent !== null) {
            const existing: Component = this.realtimeSyncComponent;
            this.realtimeSyncComponent = null;
            this.removeChild(existing);
        }
        if (this.realtimeWatcher !== null) {
            const existingWatcher: VaultWatcher = this.realtimeWatcher;
            this.realtimeWatcher = null;
            existingWatcher.dispose();
        }
    }

    private clearReconnectSyncTimer(): void {
        if (this.reconnectSyncTimerId !== null) {
            window.clearTimeout(this.reconnectSyncTimerId);
            this.reconnectSyncTimerId = null;
        }
    }

    private clearStartupSyncTimer(): void {
        if (this.startupSyncTimerId !== null) {
            window.clearTimeout(this.startupSyncTimerId);
            this.startupSyncTimerId = null;
        }
    }

    public async clearSyncHistory(): Promise<void> {
        const store: SyncHistoryStore = this.getHistoryStore();
        await store.clear();
        if (!this.isSyncing) {
            this.reportProgress("");
        }
        this.resetSyncLogViewsAfterClear();
    }

    public configureAutoSync(): void {
        if (this.isUnloaded) {
            return;
        }
        const targetMinutes: number =
            Number.isFinite(this.settings.syncInterval) &&
            this.settings.syncInterval > 0
                ? Math.min(
                      MAX_SYNC_INTERVAL_MINUTES,
                      Math.floor(this.settings.syncInterval)
                  )
                : 0;
        if (
            targetMinutes === this.activeSyncInterval &&
            (targetMinutes === 0 || this.syncIntervalId !== null)
        ) {
            return;
        }
        this.clearAutoSyncTimer();
        this.activeSyncInterval = targetMinutes;
        if (targetMinutes > 0) {
            const intervalMs: number = targetMinutes * 60 * 1000;
            const child: Component = new Component();
            child.load();
            this.addChild(child);
            const id: number = window.setInterval(() => {
                void this.triggerSync("auto");
            }, intervalMs);
            this.autoSyncComponent = child;
            this.syncIntervalId = child.registerInterval(id);
        }
    }

    public configureLifecycleTriggers(): void {
        if (this.isUnloaded) {
            this.clearLifecycleTriggers();
            return;
        }
        const enableStartup: boolean = sanitizeSyncOnStartup(
            this.settings.syncOnStartup
        );
        const enableResume: boolean = sanitizeSyncOnResume(
            this.settings.syncOnResume
        );
        const enableReconnect: boolean = sanitizeSyncOnReconnect(
            this.settings.syncOnReconnect
        );
        if (!enableStartup) {
            this.clearStartupSyncTimer();
        }
        if (!enableReconnect) {
            this.clearReconnectSyncTimer();
            this.sawOfflineState = false;
        }
        if (!this.isLayoutReady) {
            return;
        }
        if (!enableResume && !enableReconnect) {
            this.removeLifecycleTriggersComponent();
            this.activeSyncOnResume = false;
            this.activeSyncOnReconnect = false;
            return;
        }
        if (
            this.lifecycleTriggersComponent !== null &&
            this.activeSyncOnResume === enableResume &&
            this.activeSyncOnReconnect === enableReconnect
        ) {
            return;
        }
        const wasReconnectEnabled: boolean = this.activeSyncOnReconnect;
        this.removeLifecycleTriggersComponent();
        const child: Component = new Component();
        child.load();
        this.addChild(child);
        if (enableResume) {
            this.registerResumeDomEvents(child);
        }
        if (enableReconnect) {
            this.registerReconnectDomEvents(child);
        }
        if (enableReconnect && !wasReconnectEnabled) {
            const probe: AutoSyncEligibility | null =
                util.checkAutoSyncEligibilitySync({
                    pauseAutoSyncOnLowBattery: false,
                    syncOnlyOnWifi: false
                });
            if (probe !== null && !probe.allowed) {
                this.sawOfflineState = true;
            }
        }
        this.lifecycleTriggersComponent = child;
        this.activeSyncOnResume = enableResume;
        this.activeSyncOnReconnect = enableReconnect;
    }

    public configureRealtimeSync(): void {
        if (this.isUnloaded || !this.settings.enableRealtimeSync) {
            this.clearRealtimeSync();
            return;
        }
        if (!this.isLayoutReady) {
            return;
        }
        const customIgnoreMatchers: ReadonlyArray<CompiledIgnoreRule> =
            util.compileIgnorePatterns([
                sanitizeIgnorePatterns(this.settings.ignorePatterns)
            ]);
        if (
            this.realtimeWatcher !== null &&
            this.realtimeSyncComponent !== null
        ) {
            this.realtimeWatcher.setDebounceSeconds(
                this.settings.realtimeDebounceSeconds
            );
            this.realtimeWatcher.setCustomIgnoreMatchers(customIgnoreMatchers);
            return;
        }
        if (typeof this.app.vault.on !== "function") {
            return;
        }
        this.clearRealtimeSync();
        const watcher: VaultWatcher = new VaultWatcher({
            configDir: this.app.vault.configDir,
            customIgnoreMatchers,
            debounceSeconds: this.settings.realtimeDebounceSeconds,
            isSyncing: (): boolean => this.isSyncing,
            onFlush: (events: QueuedVaultEvent[]): void => {
                void this.triggerTargetedSync(events);
            },
            onOverflow: (): void => {
                if (!this.isUnloaded && this.settings.enableRealtimeSync) {
                    void this.triggerSync("auto");
                }
            }
        });
        const child: Component = new Component();
        child.load();
        this.addChild(child);
        child.registerEvent(
            this.app.vault.on("create", (file: TAbstractFile): void => {
                if (this.isAutoSyncPaused) {
                    return;
                }
                watcher.enqueueEvent(
                    "create",
                    file.path,
                    file instanceof TFolder
                );
            })
        );
        child.registerEvent(
            this.app.vault.on("modify", (file: TAbstractFile): void => {
                if (this.isAutoSyncPaused) {
                    return;
                }
                watcher.enqueueEvent(
                    "modify",
                    file.path,
                    file instanceof TFolder
                );
            })
        );
        child.registerEvent(
            this.app.vault.on("delete", (file: TAbstractFile): void => {
                if (this.isAutoSyncPaused) {
                    return;
                }
                watcher.enqueueEvent(
                    "delete",
                    file.path,
                    file instanceof TFolder
                );
            })
        );
        child.registerEvent(
            this.app.vault.on(
                "rename",
                (file: TAbstractFile, oldPath: string): void => {
                    if (this.isAutoSyncPaused) {
                        return;
                    }
                    watcher.enqueueEvent(
                        "rename",
                        file.path,
                        file instanceof TFolder,
                        oldPath
                    );
                }
            )
        );
        this.realtimeWatcher = watcher;
        this.realtimeSyncComponent = child;
    }

    private createRunId(timestamp: number): string {
        this.runIdSequence += 1;
        const safeTimestamp: number =
            Number.isFinite(timestamp) && timestamp > 0
                ? Math.floor(timestamp)
                : 0;
        return `${safeTimestamp}-${this.runIdSequence}`;
    }

    public getAppPassword(): string {
        const secretId: string = sanitizeSecretId(
            this.settings.appPasswordSecret
        );
        if (secretId === "") {
            return "";
        }
        const storage: SecretStorage | null = this.getSecretStorage();
        if (storage === null) {
            return "";
        }
        try {
            const storedSecret: string | null = storage.getSecret(secretId);
            if (typeof storedSecret !== "string") {
                return "";
            }
            return sanitizeAppPassword(storedSecret);
        } catch (err: unknown) {
            log.warn("Failed to read app password from secret storage:", err);
            return "";
        }
    }

    private getHistoryStore(): SyncHistoryStore {
        if (this.historyStore === null) {
            const configDir: string = this.app.vault.configDir;
            this.historyStore = new SyncHistoryStore(
                this.app.vault.adapter,
                util.getSyncHistoryFilePath(configDir),
                configDir
            );
        }
        return this.historyStore;
    }

    private getResolvedClientConfig(
        resolvedSettings: VaultDavSettings,
        appPassword: string
    ): WebDavClientConfig {
        return {
            appPassword,
            chunkSizeMB: resolvedSettings.chunkSizeMB,
            chunkingThresholdMB: resolvedSettings.chunkingThresholdMB,
            remoteBaseDir: resolvedSettings.remoteBaseDir,
            url: resolvedSettings.url,
            username: resolvedSettings.username
        };
    }

    private getResolvedSettings(): VaultDavSettings {
        const configDir: string = this.app.vault.configDir;
        const fallbackBaseDir: string = resolveRemoteBaseDir(
            this.settings.remoteBaseDir,
            this.app.vault.getName(),
            configDir
        );
        return {
            ...this.settings,
            conflictStrategy: sanitizeConflictStrategy(
                this.settings.conflictStrategy
            ),
            ignorePatterns: sanitizeIgnorePatterns(this.settings.ignorePatterns),
            massDeleteFileThreshold: sanitizeMassDeleteFileThreshold(
                this.settings.massDeleteFileThreshold
            ),
            massDeletePercentThreshold: sanitizeMassDeletePercentThreshold(
                this.settings.massDeletePercentThreshold
            ),
            maxFileSizeMB: sanitizeMaxFileSizeMB(this.settings.maxFileSizeMB),
            remoteBaseDir: fallbackBaseDir
        };
    }

    private getSecretStorage(): SecretStorage | null {
        const storage: SecretStorage | undefined = this.app.secretStorage;
        if (
            storage === undefined ||
            storage === null ||
            typeof storage.getSecret !== "function" ||
            typeof storage.setSecret !== "function"
        ) {
            return null;
        }
        return storage;
    }

    public getSyncHistoryRuns(): SyncRunRecord[] {
        return this.historyStore !== null ? this.historyStore.getRuns() : [];
    }

    private handleOfflineEvent(): void {
        if (
            this.isUnloaded ||
            !this.isLayoutReady ||
            !sanitizeSyncOnReconnect(this.settings.syncOnReconnect)
        ) {
            return;
        }
        this.sawOfflineState = true;
        this.clearReconnectSyncTimer();
    }

    private handleOnlineEvent(): void {
        if (
            this.isUnloaded ||
            !this.isLayoutReady ||
            !sanitizeSyncOnReconnect(this.settings.syncOnReconnect) ||
            !this.sawOfflineState
        ) {
            return;
        }
        this.sawOfflineState = false;
        this.clearReconnectSyncTimer();
        this.reconnectSyncTimerId = window.setTimeout((): void => {
            this.reconnectSyncTimerId = null;
            if (
                this.isUnloaded ||
                !this.isLayoutReady ||
                !sanitizeSyncOnReconnect(this.settings.syncOnReconnect)
            ) {
                return;
            }
            void this.triggerSync("auto");
        }, RECONNECT_SYNC_DEBOUNCE_MS);
    }

    private handleResumeEvent(): void {
        if (
            this.isUnloaded ||
            !this.isLayoutReady ||
            !sanitizeSyncOnResume(this.settings.syncOnResume) ||
            this.isSyncing ||
            this.isCheckingAutoSyncEligibility
        ) {
            return;
        }
        if (this.isAutoSyncPaused) {
            log.debug("Skipping auto-sync: automatic sync is paused.");
            return;
        }
        const now: number = Date.now();
        const cooldownMs: number =
            sanitizeResumeSyncCooldownSeconds(
                this.settings.resumeSyncCooldownSeconds
            ) * 1000;
        if (this.lastResumeTriggerAt > now) {
            this.lastResumeTriggerAt = 0;
        }
        if (this.lastFullSyncFinishedAt > now) {
            this.lastFullSyncFinishedAt = 0;
        }
        const lastActivityAt: number = Math.max(
            this.lastResumeTriggerAt,
            this.lastFullSyncFinishedAt
        );
        if (lastActivityAt > 0 && now - lastActivityAt < cooldownMs) {
            return;
        }
        this.lastResumeTriggerAt = now;
        void this.triggerSync("auto");
    }

    public hasSecretStorage(): boolean {
        return this.getSecretStorage() !== null;
    }

    private hasStatusBarError(): boolean {
        return (
            this.statusBarItem !== null &&
            this.statusBarItem !== undefined &&
            this.statusBarItem.classList.contains("vaultdav-status-error")
        );
    }

    public isAutoSyncPausedState(): boolean {
        return this.isAutoSyncPaused;
    }

    public isCancellingSync(): boolean {
        return (
            this.activeSyncAbortController !== null &&
            this.activeSyncAbortController.signal.aborted
        );
    }

    public isConfigured(): boolean {
        return (
            this.settings.url.trim() !== "" &&
            this.settings.username.trim() !== "" &&
            this.getAppPassword() !== ""
        );
    }

    public isResolvingConflictState(): boolean {
        return this.isResolvingConflict;
    }

    public async loadSettings(): Promise<void> {
        const loadVersion: number = this.lifecycleVersion;
        const loaded: unknown = await this.loadData();
        if (this.isUnloaded || this.lifecycleVersion !== loadVersion) {
            return;
        }
        const record: Record<string, unknown> =
            typeof loaded === "object" && loaded !== null
                ? (loaded as Record<string, unknown>)
                : {};
        const configDir: string = this.app.vault.configDir;

        let appPasswordSecret: string = sanitizeSecretId(
            record.appPasswordSecret
        );
        const chunkSizeMB: number = sanitizeChunkSizeMB(record.chunkSizeMB);
        const chunkingThresholdMB: number = sanitizeChunkingThresholdMB(
            record.chunkingThresholdMB
        );
        const conflictStrategy: ConflictStrategy = sanitizeConflictStrategy(
            record.conflictStrategy
        );
        const enableRealtimeSync: boolean = sanitizeEnableRealtimeSync(
            record.enableRealtimeSync
        );
        const ignorePatterns: string = sanitizeIgnorePatterns(
            record.ignorePatterns
        );
        const massDeleteFileThreshold: number = sanitizeMassDeleteFileThreshold(
            record.massDeleteFileThreshold
        );
        const massDeletePercentThreshold: number =
            sanitizeMassDeletePercentThreshold(
                record.massDeletePercentThreshold
            );
        const maxFileSizeMB: number = sanitizeMaxFileSizeMB(
            record.maxFileSizeMB
        );
        const pauseAutoSyncOnLowBattery: boolean =
            sanitizePauseAutoSyncOnLowBattery(
                record.pauseAutoSyncOnLowBattery
            );
        const realtimeDebounceSeconds: number = sanitizeRealtimeDebounceSeconds(
            record.realtimeDebounceSeconds
        );
        const remoteBaseDir: string =
            typeof record.remoteBaseDir === "string"
                ? sanitizeRemoteBaseDir(record.remoteBaseDir, configDir)
                : DEFAULT_SETTINGS.remoteBaseDir;
        const resumeSyncCooldownSeconds: number =
            sanitizeResumeSyncCooldownSeconds(record.resumeSyncCooldownSeconds);
        const startupSyncDelaySeconds: number = sanitizeStartupSyncDelaySeconds(
            record.startupSyncDelaySeconds
        );
        const syncInterval: number = sanitizeSyncInterval(record.syncInterval);
        const syncLogRetentionDays: number = sanitizeSyncLogRetentionDays(
            record.syncLogRetentionDays
        );
        const syncOnReconnect: boolean = sanitizeSyncOnReconnect(
            record.syncOnReconnect
        );
        const syncOnResume: boolean = sanitizeSyncOnResume(record.syncOnResume);
        const syncOnStartup: boolean = sanitizeSyncOnStartup(
            record.syncOnStartup
        );
        const syncOnlyOnWifi: boolean = sanitizeSyncOnlyOnWifi(
            record.syncOnlyOnWifi
        );
        const rawUrl: string = typeof record.url === "string" ? record.url : "";
        const hadEmbeddedUrlCredentials: boolean =
            rawUrl !== "" && hasEmbeddedUrlCredentials(rawUrl);
        const hadQueryOrHashUrl: boolean =
            rawUrl !== "" && hasServerUrlQueryOrHash(rawUrl);
        const url: string =
            rawUrl !== "" ? sanitizeServerUrl(rawUrl) : DEFAULT_SETTINGS.url;
        const username: string =
            typeof record.username === "string"
                ? sanitizeUsername(record.username)
                : DEFAULT_SETTINGS.username;

        const hasLegacyPasswordField: boolean = Object.hasOwn(
            record,
            "appPassword"
        );
        const legacyAppPassword: string =
            typeof record.appPassword === "string"
                ? sanitizeAppPassword(record.appPassword)
                : "";
        let shouldPersistScrubbedSettings: boolean =
            hadEmbeddedUrlCredentials || hadQueryOrHashUrl;

        if (hasLegacyPasswordField) {
            if (legacyAppPassword === "") {
                shouldPersistScrubbedSettings = true;
            } else {
                const migratedSecretId: string | null =
                    this.migrateLegacyAppPassword(
                        legacyAppPassword,
                        appPasswordSecret
                    );
                if (migratedSecretId !== null) {
                    appPasswordSecret = migratedSecretId;
                    shouldPersistScrubbedSettings = true;
                }
            }
        }

        this.settings = {
            appPasswordSecret,
            chunkSizeMB,
            chunkingThresholdMB,
            conflictStrategy,
            enableRealtimeSync,
            ignorePatterns,
            massDeleteFileThreshold,
            massDeletePercentThreshold,
            maxFileSizeMB,
            pauseAutoSyncOnLowBattery,
            realtimeDebounceSeconds,
            remoteBaseDir,
            resumeSyncCooldownSeconds,
            startupSyncDelaySeconds,
            syncInterval,
            syncLogRetentionDays,
            syncOnReconnect,
            syncOnResume,
            syncOnStartup,
            syncOnlyOnWifi,
            url,
            username
        };

        if (
            shouldPersistScrubbedSettings &&
            !this.isUnloaded &&
            this.lifecycleVersion === loadVersion
        ) {
            try {
                await this.persistSettingsData();
            } catch (err: unknown) {
                log.error(
                    "Failed to remove legacy plaintext credentials from plugin data:",
                    err
                );
            }
        }
    }

    public async loadSyncHistory(): Promise<SyncRunRecord[]> {
        try {
            const store: SyncHistoryStore = this.getHistoryStore();
            const data = await store.load(this.settings.syncLogRetentionDays);
            return data.runs;
        } catch (err: unknown) {
            log.warn("Failed to load sync history:", err);
            return [];
        }
    }

    private migrateLegacyAppPassword(
        legacyAppPassword: string,
        existingSecretId: string
    ): string | null {
        const storage: SecretStorage | null = this.getSecretStorage();
        if (storage === null) {
            log.warn(
                "Obsidian 1.13.2 or newer is required to migrate the stored app password into secret storage."
            );
            return null;
        }
        try {
            const resolved: { secretId: string; shouldWrite: boolean } | null =
                this.resolveMigrationSecretId(
                    storage,
                    existingSecretId,
                    legacyAppPassword
                );
            if (resolved === null) {
                log.warn(
                    "Unable to allocate an unused secret ID for legacy app password migration."
                );
                return null;
            }
            if (resolved.shouldWrite) {
                storage.setSecret(resolved.secretId, legacyAppPassword);
                const verified: string | null = storage.getSecret(
                    resolved.secretId
                );
                if (
                    typeof verified !== "string" ||
                    sanitizeAppPassword(verified) !== legacyAppPassword
                ) {
                    log.error(
                        "Failed to verify migrated app password in secret storage."
                    );
                    return null;
                }
            }
            return resolved.secretId;
        } catch (err: unknown) {
            log.error(
                "Failed to migrate legacy app password to secret storage:",
                err
            );
            return null;
        }
    }

    private noteOfflineEligibilitySkip(reason: string): void {
        if (
            sanitizeSyncOnReconnect(this.settings.syncOnReconnect) &&
            reason === OFFLINE_ELIGIBILITY_REASON
        ) {
            this.sawOfflineState = true;
        }
    }

    public async onload(): Promise<void> {
        this.lifecycleVersion += 1;
        const loadVersion: number = this.lifecycleVersion;
        this.isUnloaded = false;
        this.activeConflictAbortController = null;
        this.isAutoSyncPaused = false;
        this.isCheckingAutoSyncEligibility = false;
        this.isLayoutReady = false;
        this.isResolvingConflict = false;
        this.lastAutoConfigFailureState = null;
        this.clearLifecycleTriggers();
        await this.loadSettings();
        if (this.isUnloaded || this.lifecycleVersion !== loadVersion) {
            return;
        }
        const configDir: string = this.app.vault.configDir;
        this.stateStore = new SyncStateStore(
            this.app.vault.adapter,
            util.getSyncStateFilePath(configDir),
            configDir
        );
        this.historyStore = new SyncHistoryStore(
            this.app.vault.adapter,
            util.getSyncHistoryFilePath(configDir),
            configDir
        );
        this.statusBarItem = this.addStatusBarItem() ?? null;
        if (this.statusBarItem !== null) {
            this.statusBarItem.classList.add("vaultdav-status");
            this.registerDomEvent(this.statusBarItem, "click", (): void => {
                void this.openSyncLogView();
            });
        }

        this.registerView(
            SYNC_LOG_VIEW_TYPE,
            (leaf: WorkspaceLeaf): SyncLogView => new SyncLogView(leaf, this)
        );

        this.addRibbonIcon("refresh-cw", "Synchronize with Nextcloud", () => {
            void this.triggerSync("manual");
        });

        this.addRibbonIcon("history", "Open sync log", () => {
            void this.openSyncLogView();
        });

        this.addCommand({
            callback: () => {
                void this.triggerSync("manual");
            },
            id: "sync-now",
            name: "Synchronize now"
        });

        this.addCommand({
            callback: () => {
                void this.testConnection();
            },
            id: "test-connection",
            name: "Test Nextcloud WebDAV connection"
        });

        this.addCommand({
            callback: () => {
                void this.openSyncLogView();
            },
            id: "open-sync-log",
            name: "Open sync log"
        });

        this.addCommand({
            callback: () => {
                if (!this.isSyncing) {
                    log.notify("No synchronization is currently in progress.");
                    return;
                }
                this.cancelActiveSync();
            },
            id: "cancel-sync",
            name: "Cancel synchronization"
        });

        this.addCommand({
            callback: () => {
                this.setAutoSyncPaused(!this.isAutoSyncPaused);
            },
            id: "toggle-pause-auto-sync",
            name: "Pause or resume automatic sync"
        });

        this.addCommand({
            callback: () => {
                void this.resolveActiveConflicts();
            },
            id: "resolve-active-conflicts",
            name: "Resolve active conflicts"
        });

        this.addSettingTab(new VaultDavSettingTab(this.app, this));
        this.configureAutoSync();
        if (
            this.app.workspace !== undefined &&
            typeof this.app.workspace.onLayoutReady === "function"
        ) {
            this.app.workspace.onLayoutReady((): void => {
                if (this.isUnloaded || this.lifecycleVersion !== loadVersion) {
                    return;
                }
                this.isLayoutReady = true;
                this.configureRealtimeSync();
                this.configureLifecycleTriggers();
                this.scheduleStartupSync();
            });
        }
    }

    public onunload(): void {
        this.lifecycleVersion += 1;
        this.isUnloaded = true;
        this.isAutoSyncPaused = false;
        this.isLayoutReady = false;
        this.lastAutoConfigFailureState = null;
        this.cancelActiveSync();
        this.abortActiveConflictResolution();
        this.clearAutoSyncTimer();
        this.clearRealtimeSync();
        this.clearLifecycleTriggers();
        this.reportProgress("");
        this.statusBarItem = null;
    }

    public async openSyncLogView(): Promise<void> {
        if (
            this.app.workspace === undefined ||
            typeof this.app.workspace.getLeavesOfType !== "function"
        ) {
            return;
        }
        const existingLeaves: WorkspaceLeaf[] =
            this.app.workspace.getLeavesOfType(SYNC_LOG_VIEW_TYPE);
        let leaf: WorkspaceLeaf | null = existingLeaves[0] ?? null;
        if (leaf === null) {
            const rightLeaf: WorkspaceLeaf | null =
                typeof this.app.workspace.getRightLeaf === "function"
                    ? this.app.workspace.getRightLeaf(false)
                    : null;
            leaf =
                rightLeaf ??
                (typeof this.app.workspace.getLeaf === "function"
                    ? this.app.workspace.getLeaf(true)
                    : null);
            if (leaf === null) {
                return;
            }
            await leaf.setViewState({
                active: true,
                type: SYNC_LOG_VIEW_TYPE
            });
        }
        if (typeof this.app.workspace.revealLeaf === "function") {
            await this.app.workspace.revealLeaf(leaf);
        }
    }

    private persistSettingsData(): Promise<void> {
        const snapshot: VaultDavSettings = {
            appPasswordSecret: sanitizeSecretId(this.settings.appPasswordSecret),
            chunkSizeMB: this.settings.chunkSizeMB,
            chunkingThresholdMB: this.settings.chunkingThresholdMB,
            conflictStrategy: sanitizeConflictStrategy(
                this.settings.conflictStrategy
            ),
            enableRealtimeSync: this.settings.enableRealtimeSync,
            ignorePatterns: sanitizeIgnorePatterns(
                this.settings.ignorePatterns
            ),
            massDeleteFileThreshold: sanitizeMassDeleteFileThreshold(
                this.settings.massDeleteFileThreshold
            ),
            massDeletePercentThreshold: sanitizeMassDeletePercentThreshold(
                this.settings.massDeletePercentThreshold
            ),
            maxFileSizeMB: sanitizeMaxFileSizeMB(this.settings.maxFileSizeMB),
            pauseAutoSyncOnLowBattery: sanitizePauseAutoSyncOnLowBattery(
                this.settings.pauseAutoSyncOnLowBattery
            ),
            realtimeDebounceSeconds: this.settings.realtimeDebounceSeconds,
            remoteBaseDir: this.settings.remoteBaseDir,
            resumeSyncCooldownSeconds: sanitizeResumeSyncCooldownSeconds(
                this.settings.resumeSyncCooldownSeconds
            ),
            startupSyncDelaySeconds: sanitizeStartupSyncDelaySeconds(
                this.settings.startupSyncDelaySeconds
            ),
            syncInterval: this.settings.syncInterval,
            syncLogRetentionDays: this.settings.syncLogRetentionDays,
            syncOnReconnect: sanitizeSyncOnReconnect(
                this.settings.syncOnReconnect
            ),
            syncOnResume: sanitizeSyncOnResume(this.settings.syncOnResume),
            syncOnStartup: sanitizeSyncOnStartup(this.settings.syncOnStartup),
            syncOnlyOnWifi: sanitizeSyncOnlyOnWifi(this.settings.syncOnlyOnWifi),
            url: sanitizeServerUrl(this.settings.url),
            username: this.settings.username
        };
        const writeTask = async (): Promise<void> => {
            await this.saveData(snapshot);
        };
        const nextPromise: Promise<void> = this.saveSettingsPromise.then(
            writeTask,
            writeTask
        );
        this.saveSettingsPromise = nextPromise.catch(() => undefined);
        return nextPromise;
    }

    private async readActiveConflictPair(
        normalizedOriginal: string,
        normalizedConflict: string,
        signal: AbortSignal
    ): Promise<ActiveConflictReadResult> {
        try {
            const conflictStat: Stat | null =
                (await this.app.vault.adapter.stat(normalizedConflict)) ?? null;
            if (isSignalAborted(signal) || this.isUnloaded) {
                return {
                    attempt: { needsRefresh: false, outcome: "aborted" },
                    ok: false
                };
            }
            const originalStat: Stat | null =
                (await this.app.vault.adapter.stat(normalizedOriginal)) ?? null;
            if (isSignalAborted(signal) || this.isUnloaded) {
                return {
                    attempt: { needsRefresh: false, outcome: "aborted" },
                    ok: false
                };
            }
            if (conflictStat === null) {
                log.notify("Conflict copy no longer exists.");
                return {
                    attempt: { needsRefresh: true, outcome: "missing" },
                    ok: false
                };
            }
            if (
                conflictStat.type !== "file" ||
                (originalStat !== null && originalStat.type !== "file")
            ) {
                log.notify("Conflict target must be a file.");
                return {
                    attempt: { needsRefresh: false, outcome: "skipped" },
                    ok: false
                };
            }
            const hasInvalidConflictSize: boolean =
                !Number.isFinite(conflictStat.size) || conflictStat.size < 0;
            const hasInvalidOriginalSize: boolean =
                originalStat !== null &&
                (!Number.isFinite(originalStat.size) || originalStat.size < 0);
            if (hasInvalidConflictSize || hasInvalidOriginalSize) {
                log.notify("Failed to read conflict files.");
                return {
                    attempt: { needsRefresh: false, outcome: "error" },
                    ok: false
                };
            }
            if (
                conflictStat.size > util.MAX_FILE_SIZE_BYTES ||
                (originalStat !== null &&
                    originalStat.size > util.MAX_FILE_SIZE_BYTES)
            ) {
                log.notify(
                    "Conflict file exceeds the 50 MB resolution limit."
                );
                return {
                    attempt: { needsRefresh: false, outcome: "skipped" },
                    ok: false
                };
            }
            const conflictContent: ArrayBuffer =
                await this.app.vault.adapter.readBinary(normalizedConflict);
            if (isSignalAborted(signal) || this.isUnloaded) {
                return {
                    attempt: { needsRefresh: false, outcome: "aborted" },
                    ok: false
                };
            }
            const localContent: ArrayBuffer =
                originalStat !== null
                    ? await this.app.vault.adapter.readBinary(
                          normalizedOriginal
                      )
                    : new ArrayBuffer(0);
            if (isSignalAborted(signal) || this.isUnloaded) {
                return {
                    attempt: { needsRefresh: false, outcome: "aborted" },
                    ok: false
                };
            }
            if (
                localContent.byteLength > util.MAX_FILE_SIZE_BYTES ||
                conflictContent.byteLength > util.MAX_FILE_SIZE_BYTES
            ) {
                log.notify(
                    "Conflict file exceeds the 50 MB resolution limit."
                );
                return {
                    attempt: { needsRefresh: false, outcome: "skipped" },
                    ok: false
                };
            }
            return {
                conflictContent,
                conflictStat,
                localContent,
                ok: true,
                originalStat
            };
        } catch (err: unknown) {
            if (isSignalAborted(signal) || this.isUnloaded) {
                return {
                    attempt: { needsRefresh: false, outcome: "aborted" },
                    ok: false
                };
            }
            log.warn("Failed to read conflict files:", err);
            log.notify("Failed to read conflict files.");
            return {
                attempt: { needsRefresh: false, outcome: "error" },
                ok: false
            };
        }
    }

    private async recordSyncRunSafely(run: SyncRunRecord): Promise<void> {
        try {
            const store: SyncHistoryStore = this.getHistoryStore();
            await store.recordRun(
                run,
                this.settings.syncLogRetentionDays,
                run.finishedAt
            );
        } catch (err: unknown) {
            log.warn("Failed to save sync history entry:", err);
        }
    }

    public refreshSyncLogViews(toolbarOnly: boolean = false): void {
        if (
            this.app.workspace === undefined ||
            typeof this.app.workspace.getLeavesOfType !== "function"
        ) {
            return;
        }
        const leaves: WorkspaceLeaf[] =
            this.app.workspace.getLeavesOfType(SYNC_LOG_VIEW_TYPE);
        for (const leaf of leaves) {
            if (leaf.view instanceof SyncLogView) {
                if (toolbarOnly) {
                    leaf.view.refreshSyncStatus();
                } else {
                    leaf.view.refresh();
                }
            }
        }
    }

    private registerReconnectDomEvents(child: Component): void {
        if (
            typeof window !== "undefined" &&
            typeof window.addEventListener === "function"
        ) {
            child.registerDomEvent(window, "offline", (): void => {
                this.handleOfflineEvent();
            });
            child.registerDomEvent(window, "online", (): void => {
                this.handleOnlineEvent();
            });
        }
    }

    private registerResumeDomEvents(child: Component): void {
        const targetDocument: Document | null =
            typeof activeDocument !== "undefined" &&
            activeDocument !== null &&
            typeof activeDocument.addEventListener === "function"
                ? activeDocument
                : null;
        if (targetDocument !== null) {
            child.registerDomEvent(
                targetDocument,
                "visibilitychange",
                (): void => {
                    if (targetDocument.visibilityState === "visible") {
                        this.handleResumeEvent();
                    }
                }
            );
        }
        if (
            typeof window !== "undefined" &&
            typeof window.addEventListener === "function"
        ) {
            child.registerDomEvent(window, "focus", (): void => {
                this.handleResumeEvent();
            });
        }
    }

    private removeLifecycleTriggersComponent(): void {
        if (this.lifecycleTriggersComponent !== null) {
            const existing: Component = this.lifecycleTriggersComponent;
            this.lifecycleTriggersComponent = null;
            this.removeChild(existing);
        }
    }

    public reportProgress(message: string): void {
        if (this.statusBarItem === null || this.statusBarItem === undefined) {
            return;
        }
        const safeText: string =
            message === "" ? "" : redactSensitiveText(message);
        if (safeText === "") {
            if (!this.isUnloaded && this.isAutoSyncPaused) {
                this.setStatusBarPaused();
            } else {
                this.clearIdleStatusBar();
            }
            return;
        }
        this.statusBarItem.classList.remove("vaultdav-status-error");
        this.statusBarItem.classList.remove("vaultdav-status-paused");
        this.statusBarItem.setAttribute("title", "Open sync log");
        this.writeStatusBarText(safeText);
    }

    private resetSyncLogViewsAfterClear(): void {
        if (
            this.app.workspace === undefined ||
            typeof this.app.workspace.getLeavesOfType !== "function"
        ) {
            return;
        }
        const leaves: WorkspaceLeaf[] =
            this.app.workspace.getLeavesOfType(SYNC_LOG_VIEW_TYPE);
        for (const leaf of leaves) {
            if (leaf.view instanceof SyncLogView) {
                leaf.view.resetForHistoryClear();
            }
        }
    }

    public async resolveActiveConflict(
        item: ActiveConflictItem
    ): Promise<boolean> {
        if (this.isUnloaded) {
            return false;
        }
        if (this.isSyncing) {
            log.notify(
                "Wait for synchronization to finish before resolving conflicts."
            );
            return false;
        }
        if (this.isResolvingConflict) {
            log.notify("Conflict resolution is already in progress.");
            return false;
        }

        const sessionVersion: number = this.lifecycleVersion;
        this.isResolvingConflict = true;
        let needsFullRefresh: boolean = false;
        try {
            this.refreshSyncLogViews(true);
            const attempt: ActiveConflictAttemptResult =
                await this.resolveActiveConflictItem(item, true);
            needsFullRefresh = attempt.needsRefresh;
            return attempt.outcome === "resolved";
        } finally {
            if (this.lifecycleVersion === sessionVersion) {
                this.isResolvingConflict = false;
                if (!this.isUnloaded) {
                    this.refreshSyncLogViews(!needsFullRefresh);
                }
            }
        }
    }

    private async resolveActiveConflictItem(
        item: ActiveConflictItem,
        notifyOnResolve: boolean
    ): Promise<ActiveConflictAttemptResult> {
        if (this.isUnloaded) {
            return { needsRefresh: false, outcome: "aborted" };
        }
        if (this.isSyncing) {
            log.notify(
                "Wait for synchronization to finish before resolving conflicts."
            );
            return { needsRefresh: false, outcome: "skipped" };
        }

        const controller: AbortController = new AbortController();
        this.activeConflictAbortController = controller;
        try {
            const configDir: string = this.app.vault.configDir;
            const normalizedOriginal: string =
                typeof item.originalPath === "string"
                    ? util.normalizeVaultPath(item.originalPath)
                    : "";
            const normalizedConflict: string =
                typeof item.conflictPath === "string"
                    ? util.normalizeVaultPath(item.conflictPath)
                    : "";
            const parsed: { originalPath: string; timestampUtc: string } | null =
                normalizedConflict !== ""
                    ? util.parseConflictCopyPath(normalizedConflict)
                    : null;
            if (
                normalizedOriginal === "" ||
                normalizedConflict === "" ||
                normalizedOriginal === normalizedConflict ||
                util.isExcludedPath(normalizedOriginal, configDir) ||
                util.isExcludedPath(normalizedConflict, configDir) ||
                parsed === null ||
                parsed.originalPath !== normalizedOriginal
            ) {
                log.notify(
                    "Cannot resolve conflict for an invalid or excluded file path."
                );
                return { needsRefresh: false, outcome: "skipped" };
            }

            const loaded: ActiveConflictReadResult =
                await this.readActiveConflictPair(
                    normalizedOriginal,
                    normalizedConflict,
                    controller.signal
                );
            if (!loaded.ok) {
                return loaded.attempt;
            }

            const context: ConflictModalContext = {
                keepBothLabel: "Cancel",
                keepLocalLabel:
                    loaded.originalStat !== null
                        ? "Keep original"
                        : "Delete conflict copy",
                keepRemoteLabel: "Keep conflict copy",
                localContent: loaded.localContent,
                localLabel:
                    loaded.originalStat !== null
                        ? "Original file"
                        : "Original file (missing)",
                localMtime: normalizeConflictMtime(loaded.originalStat?.mtime),
                localSize: loaded.localContent.byteLength,
                path: normalizedOriginal,
                remoteContent: loaded.conflictContent,
                remoteLabel: "Conflict copy",
                remoteMtime: normalizeConflictMtime(loaded.conflictStat.mtime),
                remoteSize: loaded.conflictContent.byteLength,
                title: "Resolve conflict"
            };
            const decision: ConflictResolutionDecision =
                await resolveConflictModal(
                    this.app,
                    context,
                    controller.signal
                );
            if (isSignalAborted(controller.signal) || this.isUnloaded) {
                return { needsRefresh: false, outcome: "aborted" };
            }

            return await this.applyActiveConflictDecision(
                decision,
                normalizedOriginal,
                normalizedConflict,
                loaded.conflictContent,
                configDir,
                controller.signal,
                notifyOnResolve
            );
        } finally {
            if (this.activeConflictAbortController === controller) {
                this.activeConflictAbortController = null;
            }
        }
    }

    public async resolveActiveConflicts(): Promise<void> {
        if (this.isUnloaded) {
            return;
        }
        if (this.isSyncing) {
            log.notify(
                "Wait for synchronization to finish before resolving conflicts."
            );
            return;
        }
        if (this.isResolvingConflict) {
            log.notify("Conflict resolution is already in progress.");
            return;
        }

        const conflicts: ActiveConflictItem[] =
            typeof this.app.vault.getFiles === "function"
                ? collectActiveConflicts(
                      this.app.vault.getFiles(),
                      this.app.vault.configDir
                  )
                : [];
        if (conflicts.length === 0) {
            log.notify("No active conflict copies found.");
            return;
        }

        const sessionVersion: number = this.lifecycleVersion;
        this.isResolvingConflict = true;
        let needsFullRefresh: boolean = false;
        let resolvedCount: number = 0;
        try {
            this.refreshSyncLogViews(true);
            for (const item of conflicts) {
                if (
                    this.isUnloaded ||
                    this.isSyncing ||
                    this.lifecycleVersion !== sessionVersion
                ) {
                    break;
                }
                const attempt: ActiveConflictAttemptResult =
                    await this.resolveActiveConflictItem(item, false);
                if (attempt.needsRefresh) {
                    needsFullRefresh = true;
                }
                if (attempt.outcome === "resolved") {
                    resolvedCount += 1;
                } else if (
                    attempt.outcome === "cancelled" ||
                    attempt.outcome === "aborted"
                ) {
                    break;
                }
            }
        } finally {
            if (this.lifecycleVersion === sessionVersion) {
                this.isResolvingConflict = false;
                if (!this.isUnloaded) {
                    this.refreshSyncLogViews(!needsFullRefresh);
                }
                if (!this.isUnloaded && resolvedCount > 0) {
                    log.notify(
                        `Resolved ${resolvedCount} ${resolvedCount === 1 ? "conflict copy" : "conflict copies"}.`
                    );
                }
            }
        }
    }

    private resolveIndexedConflictFile(
        normalizedPath: string,
        configDir: string
    ): TFile | null {
        if (
            typeof this.app.fileManager?.trashFile !== "function" ||
            typeof this.app.vault.getAbstractFileByPath !== "function"
        ) {
            return null;
        }
        const candidate: TAbstractFile | null =
            this.app.vault.getAbstractFileByPath(normalizedPath);
        if (candidate === null) {
            return null;
        }
        if (isFolderLikeAbstractFile(candidate)) {
            throw new Error(
                `Conflict copy delete refused because target is a directory: ${normalizedPath}`
            );
        }
        if (!(candidate instanceof TFile)) {
            return null;
        }
        const candidatePath: string = util.normalizeVaultPath(candidate.path);
        if (
            candidatePath !== normalizedPath ||
            util.isExcludedPath(candidatePath, configDir)
        ) {
            return null;
        }
        return candidate;
    }

    private resolveMigrationSecretId(
        storage: SecretStorage,
        existingSecretId: string,
        legacyAppPassword: string
    ): { secretId: string; shouldWrite: boolean } | null {
        if (existingSecretId !== "") {
            const existingSecret: string | null =
                storage.getSecret(existingSecretId);
            if (
                typeof existingSecret === "string" &&
                sanitizeAppPassword(existingSecret) !== ""
            ) {
                return { secretId: existingSecretId, shouldWrite: false };
            }
            return { secretId: existingSecretId, shouldWrite: true };
        }

        const listedIds: ReadonlySet<string> = new Set<string>(
            typeof storage.listSecrets === "function"
                ? storage.listSecrets()
                : []
        );
        for (
            let attempt: number = 1;
            attempt <= MAX_MIGRATION_SECRET_ATTEMPTS;
            attempt += 1
        ) {
            const candidate: string =
                attempt === 1
                    ? DEFAULT_APP_PASSWORD_SECRET_ID
                    : `${DEFAULT_APP_PASSWORD_SECRET_ID}-${attempt}`;
            const existingValue: string | null = storage.getSecret(candidate);
            if (
                typeof existingValue === "string" &&
                sanitizeAppPassword(existingValue) === legacyAppPassword
            ) {
                return { secretId: candidate, shouldWrite: false };
            }
            if (!listedIds.has(candidate) && existingValue === null) {
                return { secretId: candidate, shouldWrite: true };
            }
        }
        return null;
    }

    public async saveSettings(): Promise<void> {
        this.lastAutoConfigFailureState = null;
        await this.persistSettingsData();
        this.configureAutoSync();
        this.configureRealtimeSync();
        this.configureLifecycleTriggers();
    }

    private scheduleStartupSync(): void {
        if (
            this.isUnloaded ||
            !this.isLayoutReady ||
            this.hasScheduledStartupSync ||
            !sanitizeSyncOnStartup(this.settings.syncOnStartup)
        ) {
            return;
        }
        this.hasScheduledStartupSync = true;
        const delayMs: number =
            sanitizeStartupSyncDelaySeconds(
                this.settings.startupSyncDelaySeconds
            ) * 1000;
        this.startupSyncTimerId = window.setTimeout((): void => {
            this.startupSyncTimerId = null;
            if (
                this.isUnloaded ||
                !sanitizeSyncOnStartup(this.settings.syncOnStartup)
            ) {
                return;
            }
            void this.triggerSync("auto");
        }, delayMs);
    }

    public setAutoSyncPaused(paused: boolean): void {
        const nextPaused: boolean = paused === true;
        if (this.isUnloaded || this.isAutoSyncPaused === nextPaused) {
            return;
        }
        this.isAutoSyncPaused = nextPaused;
        if (!this.isSyncing && !this.hasStatusBarError()) {
            if (nextPaused) {
                this.setStatusBarPaused();
            } else {
                this.clearIdleStatusBar();
            }
        }
        this.refreshSyncLogViews(true);
        if (nextPaused) {
            log.notify("Automatic sync paused.");
        } else {
            log.notify("Automatic sync resumed.");
        }
    }

    private setStatusBarError(message: string): void {
        if (this.statusBarItem === null || this.statusBarItem === undefined) {
            return;
        }
        const safeText: string = redactSensitiveText(message);
        this.statusBarItem.classList.remove("vaultdav-status-paused");
        this.statusBarItem.classList.add("vaultdav-status-error");
        this.statusBarItem.setAttribute("title", "Open sync log");
        this.writeStatusBarText(safeText);
    }

    private setStatusBarPaused(): void {
        if (this.statusBarItem === null || this.statusBarItem === undefined) {
            return;
        }
        this.statusBarItem.classList.remove("vaultdav-status-error");
        this.statusBarItem.classList.add("vaultdav-status-paused");
        this.statusBarItem.setAttribute("title", "Open sync log");
        this.writeStatusBarText("VaultDAV: paused");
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

    public async testConnection(): Promise<boolean> {
        if (!this.hasSecretStorage()) {
            log.notify(
                "Obsidian 1.13.2 or newer is required for secure password storage."
            );
            return false;
        }
        const secretId: string = sanitizeSecretId(
            this.settings.appPasswordSecret
        );
        if (
            this.settings.url.trim() === "" ||
            this.settings.username.trim() === "" ||
            secretId === ""
        ) {
            log.notify("Configure server URL, username, and app password first.");
            return false;
        }
        const appPassword: string = this.getAppPassword();
        if (appPassword === "") {
            log.notify("App password secret was not found in secret storage.");
            return false;
        }
        try {
            const resolvedSettings: VaultDavSettings = this.getResolvedSettings();
            const clientConfig: WebDavClientConfig =
                this.getResolvedClientConfig(resolvedSettings, appPassword);
            const client: WebDavClient = new WebDavClient(
                clientConfig,
                undefined,
                this.app.vault.configDir
            );
            const result: ConnectionCheckResult = await client.probeConnection();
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
            const msg: string = err instanceof Error ? err.message : String(err);
            log.error("Connection test failed:", err);
            log.notify(`Connection failed: ${msg}`);
            return false;
        }
    }

    private async trashResolvedConflictCopy(
        normalizedPath: string,
        configDir: string,
        signal?: AbortSignal
    ): Promise<void> {
        const safePath: string = util.normalizeVaultPath(normalizedPath);
        if (
            safePath === "" ||
            safePath !== normalizedPath ||
            util.isExcludedPath(safePath, configDir)
        ) {
            throw new Error(
                `Conflict copy delete refused on invalid or excluded path: ${normalizedPath}`
            );
        }
        const exists: boolean = await this.app.vault.adapter.exists(safePath);
        if (!exists || this.isUnloaded || isSignalAborted(signal)) {
            return;
        }
        if (typeof this.app.vault.adapter.stat === "function") {
            const targetStat: Stat | null =
                (await this.app.vault.adapter.stat(safePath)) ?? null;
            if (this.isUnloaded || isSignalAborted(signal)) {
                return;
            }
            if (targetStat !== null && targetStat.type === "folder") {
                throw new Error(
                    `Conflict copy delete refused because target is a directory: ${safePath}`
                );
            }
        }
        const indexedFile: TFile | null = this.resolveIndexedConflictFile(
            safePath,
            configDir
        );
        if (
            indexedFile !== null &&
            typeof this.app.fileManager?.trashFile === "function"
        ) {
            await this.app.fileManager.trashFile(indexedFile);
            return;
        }
        if (typeof this.app.vault.adapter.trashLocal === "function") {
            await this.app.vault.adapter.trashLocal(safePath);
            return;
        }
        await this.app.vault.adapter.remove(safePath);
    }

    public async triggerSync(
        trigger: SyncRunTrigger = "manual"
    ): Promise<SyncResult | null> {
        if (this.isUnloaded) {
            return null;
        }
        if (this.isSyncing) {
            if (trigger === "auto") {
                log.debug(
                    "Skipping scheduled auto-sync: synchronization is already in progress."
                );
                return null;
            }
            log.notify("Synchronization is already in progress.");
            return null;
        }
        if (this.isResolvingConflict) {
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
            if (this.isAutoSyncPaused) {
                log.debug("Skipping auto-sync: automatic sync is paused.");
                return null;
            }
            const syncEligibility: AutoSyncEligibility | null =
                util.checkAutoSyncEligibilitySync(this.settings);
            if (syncEligibility !== null && !syncEligibility.allowed) {
                this.noteOfflineEligibilitySkip(syncEligibility.reason);
                log.debug(`Skipping auto-sync: ${syncEligibility.reason}`);
                return null;
            }
            if (syncEligibility === null) {
                const allowed: boolean = await this.awaitAutoSyncEligibility(
                    "Skipping auto-sync"
                );
                if (
                    !allowed ||
                    this.isUnloaded ||
                    this.isSyncing ||
                    this.isResolvingConflict ||
                    this.isAutoSyncPaused
                ) {
                    return null;
                }
            }
        }
        if (!this.hasSecretStorage()) {
            if (
                this.shouldNotifyConfigFailure(
                    trigger,
                    "missing_secret_storage",
                    "Skipping auto-sync: secret storage is unavailable."
                )
            ) {
                log.notify(
                    "Obsidian 1.13.2 or newer is required for secure password storage."
                );
            }
            return null;
        }
        const secretId: string = sanitizeSecretId(
            this.settings.appPasswordSecret
        );
        if (
            this.settings.url.trim() === "" ||
            this.settings.username.trim() === "" ||
            secretId === ""
        ) {
            if (
                this.shouldNotifyConfigFailure(
                    trigger,
                    "unconfigured",
                    "Skipping auto-sync: plugin is not configured."
                )
            ) {
                log.notify("Configure Nextcloud WebDAV settings before syncing.");
            }
            return null;
        }
        const appPassword: string = this.getAppPassword();
        if (appPassword === "") {
            if (
                this.shouldNotifyConfigFailure(
                    trigger,
                    "missing_app_password",
                    "Skipping auto-sync: app password secret is missing."
                )
            ) {
                log.notify("App password secret was not found in secret storage.");
            }
            return null;
        }

        this.lastAutoConfigFailureState = null;
        const startedAt: number = Date.now();
        let hasErrorStatus: boolean = false;
        const controller: AbortController = new AbortController();
        this.activeSyncAbortController = controller;
        this.isSyncing = true;
        this.reportProgress("Scanning vault...");
        this.refreshSyncLogViews(true);
        try {
            const resolvedSettings: VaultDavSettings = this.getResolvedSettings();
            const clientConfig: WebDavClientConfig =
                this.getResolvedClientConfig(resolvedSettings, appPassword);
            const configDir: string = this.app.vault.configDir;
            const store: SyncStateStore =
                this.stateStore ??
                new SyncStateStore(
                    this.app.vault.adapter,
                    util.getSyncStateFilePath(configDir),
                    configDir
                );
            const client: WebDavClient = new WebDavClient(
                clientConfig,
                undefined,
                configDir
            );
            const confirmMassDeletion: MassDeletionConfirmHandler | null =
                trigger === "manual"
                    ? (
                          summary: MassDeletionSummary,
                          signal?: AbortSignal
                      ): Promise<boolean> =>
                          confirmMassDeletionModal(this.app, summary, signal)
                    : null;
            const resolveConflictInteractive: ConflictResolutionHandler | null =
                trigger === "manual"
                    ? (
                          context: ConflictModalContext,
                          signal?: AbortSignal
                      ): Promise<ConflictResolutionDecision> =>
                          resolveConflictModal(this.app, context, signal)
                    : null;
            const engine: SyncEngine = new SyncEngine(
                this.app.vault,
                client,
                store,
                resolvedSettings,
                this,
                (mutatedPath: string): void => {
                    this.realtimeWatcher?.suppressLocalMutation(mutatedPath);
                },
                confirmMassDeletion,
                resolveConflictInteractive,
                this.app.fileManager ?? null
            );

            if (trigger === "manual") {
                log.notify("Starting synchronization...");
            }
            const result: SyncResult = await engine.runSync(controller.signal);
            if (this.isUnloaded) {
                return null;
            }
            const finishedAt: number = Date.now();
            const runSummary: SyncRunSummary = createFallbackSummary(result);
            if (result.cancelled === true) {
                const runRecord: SyncRunRecord = {
                    collapsedCount: 1,
                    detailsPruned: false,
                    durationMs: Math.max(0, finishedAt - startedAt),
                    events: Array.isArray(result.events) ? result.events : [],
                    finishedAt,
                    id: this.createRunId(finishedAt),
                    omittedEvents: 0,
                    startedAt,
                    status: "cancelled",
                    summary: runSummary,
                    trigger
                };
                await this.recordSyncRunSafely(runRecord);
                if (this.isUnloaded) {
                    return null;
                }
                if (result.errors.length > 0) {
                    log.notify(
                        `Sync cancelled with ${result.errors.length} error(s) (up: ${result.uploaded}, down: ${result.downloaded}).`
                    );
                } else if (hasVisibleSyncChanges(result)) {
                    log.notify(
                        `Sync cancelled (up: ${result.uploaded}, down: ${result.downloaded}, conflicts: ${result.conflictsResolved}, del: ${result.deletedLocal + result.deletedRemote}).`
                    );
                } else {
                    log.notify("Sync cancelled.");
                }
                return result;
            }
            if (result.aborted === true) {
                const abortedRecord: SyncRunRecord = {
                    collapsedCount: 1,
                    detailsPruned: false,
                    durationMs: Math.max(0, finishedAt - startedAt),
                    events: Array.isArray(result.events) ? result.events : [],
                    finishedAt,
                    id: this.createRunId(finishedAt),
                    omittedEvents: 0,
                    startedAt,
                    status: result.errors.length > 0 ? "failed" : "cancelled",
                    summary: runSummary,
                    trigger
                };
                await this.recordSyncRunSafely(abortedRecord);
                if (this.isUnloaded) {
                    return null;
                }
                if (result.errors.length > 0) {
                    hasErrorStatus = true;
                    this.setStatusBarError("VaultDAV: mass deletion blocked");
                    log.notify(
                        "Mass deletion blocked by safety guard; run a manual sync to review and confirm."
                    );
                } else {
                    log.notify(
                        "Synchronization aborted by mass deletion safety guard."
                    );
                }
                return result;
            }

            const runRecord: SyncRunRecord = {
                collapsedCount: 1,
                detailsPruned: false,
                durationMs: Math.max(0, finishedAt - startedAt),
                events: Array.isArray(result.events) ? result.events : [],
                finishedAt,
                id: this.createRunId(finishedAt),
                omittedEvents: 0,
                startedAt,
                status: result.errors.length > 0 ? "partial" : "success",
                summary: runSummary,
                trigger
            };
            await this.recordSyncRunSafely(runRecord);
            if (this.isUnloaded) {
                return null;
            }

            if (result.errors.length > 0) {
                hasErrorStatus = true;
                const errorStatusText: string =
                    result.errors.length === 1
                        ? "VaultDAV: 1 sync error"
                        : `VaultDAV: ${result.errors.length} sync errors`;
                this.setStatusBarError(errorStatusText);
                log.notify(
                    `Sync completed with ${result.errors.length} error(s). Uploaded ${result.uploaded}, downloaded ${result.downloaded}.`
                );
            } else if (trigger === "manual" || hasVisibleSyncChanges(result)) {
                log.notify(
                    `Sync complete (up: ${result.uploaded}, down: ${result.downloaded}, conflicts: ${result.conflictsResolved}, del: ${result.deletedLocal + result.deletedRemote}).`
                );
            }
            return result;
        } catch (err: unknown) {
            if (this.isUnloaded) {
                return null;
            }
            const finishedAt: number = Date.now();
            if (isSyncCancelledError(err)) {
                const cancelledRun: SyncRunRecord = {
                    collapsedCount: 1,
                    detailsPruned: false,
                    durationMs: Math.max(0, finishedAt - startedAt),
                    events: [],
                    finishedAt,
                    id: this.createRunId(finishedAt),
                    omittedEvents: 0,
                    startedAt,
                    status: "cancelled",
                    summary: createEmptyRunSummary(),
                    trigger
                };
                await this.recordSyncRunSafely(cancelledRun);
                if (this.isUnloaded) {
                    return null;
                }
                log.notify("Sync cancelled.");
                return null;
            }
            const msg: string = err instanceof Error ? err.message : String(err);
            const failedSummary: SyncRunSummary = createEmptyRunSummary();
            failedSummary.errors = 1;
            const failedRun: SyncRunRecord = {
                collapsedCount: 1,
                detailsPruned: false,
                durationMs: Math.max(0, finishedAt - startedAt),
                events: [
                    {
                        kind: "error",
                        message: redactSensitiveText(msg)
                    }
                ],
                finishedAt,
                id: this.createRunId(finishedAt),
                omittedEvents: 0,
                startedAt,
                status: "failed",
                summary: failedSummary,
                trigger
            };
            await this.recordSyncRunSafely(failedRun);
            if (this.isUnloaded) {
                return null;
            }
            hasErrorStatus = true;
            this.setStatusBarError("VaultDAV: sync failed");
            log.error("Synchronization failed:", err);
            log.notify(`Sync failed: ${msg}`);
            return null;
        } finally {
            if (this.activeSyncAbortController === controller) {
                this.activeSyncAbortController = null;
            }
            if (!hasErrorStatus && !this.isUnloaded) {
                this.reportProgress("");
            }
            this.isSyncing = false;
            if (!this.isUnloaded) {
                this.lastFullSyncFinishedAt = Date.now();
                this.refreshSyncLogViews(false);
            }
        }
    }

    public async triggerTargetedSync(
        events: ReadonlyArray<QueuedVaultEvent>
    ): Promise<SyncResult | null> {
        if (
            this.isUnloaded ||
            !this.settings.enableRealtimeSync ||
            events.length === 0 ||
            this.isSyncing ||
            this.isResolvingConflict
        ) {
            return null;
        }
        if (this.isAutoSyncPaused) {
            log.debug("Skipping real-time sync: automatic sync is paused.");
            return null;
        }
        const syncEligibility: AutoSyncEligibility | null =
            util.checkAutoSyncEligibilitySync(this.settings);
        if (syncEligibility !== null && !syncEligibility.allowed) {
            this.noteOfflineEligibilitySkip(syncEligibility.reason);
            log.debug(`Skipping real-time sync: ${syncEligibility.reason}`);
            return null;
        }
        if (syncEligibility === null) {
            const allowed: boolean = await this.awaitAutoSyncEligibility(
                "Skipping real-time sync"
            );
            if (
                !allowed ||
                this.isUnloaded ||
                this.isSyncing ||
                this.isResolvingConflict ||
                this.isAutoSyncPaused ||
                !this.settings.enableRealtimeSync
            ) {
                return null;
            }
        }
        if (!this.hasSecretStorage() || !this.isConfigured()) {
            log.debug("Skipping real-time sync: plugin is not configured.");
            return null;
        }
        const appPassword: string = this.getAppPassword();
        if (appPassword === "") {
            log.debug("Skipping real-time sync: app password secret is missing.");
            return null;
        }

        const startedAt: number = Date.now();
        let hasErrorStatus: boolean = false;
        const controller: AbortController = new AbortController();
        this.activeSyncAbortController = controller;
        this.isSyncing = true;
        this.refreshSyncLogViews(true);
        try {
            const resolvedSettings: VaultDavSettings = this.getResolvedSettings();
            const clientConfig: WebDavClientConfig =
                this.getResolvedClientConfig(resolvedSettings, appPassword);
            const configDir: string = this.app.vault.configDir;
            const store: SyncStateStore =
                this.stateStore ??
                new SyncStateStore(
                    this.app.vault.adapter,
                    util.getSyncStateFilePath(configDir),
                    configDir
                );
            const client: WebDavClient = new WebDavClient(
                clientConfig,
                undefined,
                configDir
            );
            const engine: SyncEngine = new SyncEngine(
                this.app.vault,
                client,
                store,
                resolvedSettings,
                this,
                (mutatedPath: string): void => {
                    this.realtimeWatcher?.suppressLocalMutation(mutatedPath);
                },
                null,
                null,
                this.app.fileManager ?? null
            );

            const result: SyncResult = await engine.runTargetedSync(
                events,
                controller.signal
            );
            if (this.isUnloaded) {
                return null;
            }
            const finishedAt: number = Date.now();
            const runSummary: SyncRunSummary = createFallbackSummary(result);
            if (result.cancelled === true) {
                const cancelledRecord: SyncRunRecord = {
                    collapsedCount: 1,
                    detailsPruned: false,
                    durationMs: Math.max(0, finishedAt - startedAt),
                    events: Array.isArray(result.events) ? result.events : [],
                    finishedAt,
                    id: this.createRunId(finishedAt),
                    omittedEvents: 0,
                    startedAt,
                    status: "cancelled",
                    summary: runSummary,
                    trigger: "auto"
                };
                await this.recordSyncRunSafely(cancelledRecord);
                if (this.isUnloaded) {
                    return null;
                }
                if (result.errors.length > 0) {
                    hasErrorStatus = true;
                    const errorStatusText: string =
                        result.errors.length === 1
                            ? "VaultDAV: 1 sync error"
                            : `VaultDAV: ${result.errors.length} sync errors`;
                    this.setStatusBarError(errorStatusText);
                    log.notify(
                        `Sync cancelled with ${result.errors.length} error(s) (up: ${result.uploaded}, down: ${result.downloaded}).`
                    );
                }
                return result;
            }
            if (result.aborted === true) {
                const abortedRecord: SyncRunRecord = {
                    collapsedCount: 1,
                    detailsPruned: false,
                    durationMs: Math.max(0, finishedAt - startedAt),
                    events: Array.isArray(result.events) ? result.events : [],
                    finishedAt,
                    id: this.createRunId(finishedAt),
                    omittedEvents: 0,
                    startedAt,
                    status: result.errors.length > 0 ? "failed" : "cancelled",
                    summary: runSummary,
                    trigger: "auto"
                };
                await this.recordSyncRunSafely(abortedRecord);
                if (this.isUnloaded) {
                    return null;
                }
                hasErrorStatus = true;
                this.setStatusBarError("VaultDAV: mass deletion blocked");
                log.notify(
                    "Mass deletion blocked by safety guard; run a manual sync to review and confirm."
                );
                return result;
            }

            const runRecord: SyncRunRecord = {
                collapsedCount: 1,
                detailsPruned: false,
                durationMs: Math.max(0, finishedAt - startedAt),
                events: Array.isArray(result.events) ? result.events : [],
                finishedAt,
                id: this.createRunId(finishedAt),
                omittedEvents: 0,
                startedAt,
                status: result.errors.length > 0 ? "partial" : "success",
                summary: runSummary,
                trigger: "auto"
            };
            await this.recordSyncRunSafely(runRecord);
            if (this.isUnloaded) {
                return null;
            }

            if (result.errors.length > 0) {
                hasErrorStatus = true;
                const errorStatusText: string =
                    result.errors.length === 1
                        ? "VaultDAV: 1 sync error"
                        : `VaultDAV: ${result.errors.length} sync errors`;
                this.setStatusBarError(errorStatusText);
                log.notify(
                    `Sync completed with ${result.errors.length} error(s). Uploaded ${result.uploaded}, downloaded ${result.downloaded}.`
                );
            }
            return result;
        } catch (err: unknown) {
            if (this.isUnloaded) {
                return null;
            }
            const finishedAt: number = Date.now();
            if (isSyncCancelledError(err)) {
                const cancelledRun: SyncRunRecord = {
                    collapsedCount: 1,
                    detailsPruned: false,
                    durationMs: Math.max(0, finishedAt - startedAt),
                    events: [],
                    finishedAt,
                    id: this.createRunId(finishedAt),
                    omittedEvents: 0,
                    startedAt,
                    status: "cancelled",
                    summary: createEmptyRunSummary(),
                    trigger: "auto"
                };
                await this.recordSyncRunSafely(cancelledRun);
                return null;
            }
            const msg: string = err instanceof Error ? err.message : String(err);
            const failedSummary: SyncRunSummary = createEmptyRunSummary();
            failedSummary.errors = 1;
            const failedRun: SyncRunRecord = {
                collapsedCount: 1,
                detailsPruned: false,
                durationMs: Math.max(0, finishedAt - startedAt),
                events: [
                    {
                        kind: "error",
                        message: redactSensitiveText(msg)
                    }
                ],
                finishedAt,
                id: this.createRunId(finishedAt),
                omittedEvents: 0,
                startedAt,
                status: "failed",
                summary: failedSummary,
                trigger: "auto"
            };
            await this.recordSyncRunSafely(failedRun);
            if (this.isUnloaded) {
                return null;
            }
            hasErrorStatus = true;
            this.setStatusBarError("VaultDAV: sync failed");
            log.error("Real-time synchronization failed:", err);
            log.notify(`Sync failed: ${msg}`);
            return null;
        } finally {
            if (this.activeSyncAbortController === controller) {
                this.activeSyncAbortController = null;
            }
            if (!hasErrorStatus && !this.isUnloaded) {
                this.reportProgress("");
            }
            this.isSyncing = false;
            if (!this.isUnloaded) {
                this.refreshSyncLogViews(false);
            }
        }
    }

    private writeStatusBarText(text: string): void {
        if (this.statusBarItem === null || this.statusBarItem === undefined) {
            return;
        }
        if (typeof this.statusBarItem.setText === "function") {
            this.statusBarItem.setText(text);
        } else {
            this.statusBarItem.textContent = text;
        }
    }
}
