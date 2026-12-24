import type { App, DataAdapter } from "obsidian";
import { log } from "../log";
import type {
    ConfigSyncOptions,
    SyncRunRecord,
    SyncStateRecord,
    VaultDavSettings,
    WebDavTargetId
} from "../types";
import { confirmResetSyncIndexModal } from "../ui/safety_modal";
import { util } from "../utilities";
import { sanitizeWebDavTargetId } from "../webdav/targets/registry";
import { normalizeRemoteTargetKey } from "./engine_helpers";
import { SyncHistoryStore } from "./history";
import { SyncStateStore } from "./state";

export interface CoordinatorStoreHost {
    app: App;
    getLifecycleVersion: () => number;
    getSettings: () => VaultDavSettings;
    isPreviewingSync: () => boolean;
    isResolvingConflict: () => boolean;
    isSyncing: () => boolean;
    isUnloaded: () => boolean;
    refreshSyncLogViews: (toolbarOnly: boolean) => void;
    reportProgress: (message: string) => void;
    resetSyncLogViewsAfterClear: () => void;
}

export class SyncStoreController {
    private activeResetController: AbortController | null = null;
    private hasLoadedStateStore: boolean = false;
    private historyStore: SyncHistoryStore | null = null;
    private historyStoreAdapter: DataAdapter | null = null;
    private historyStorePath: string = "";
    private readonly host: CoordinatorStoreHost;
    private isResettingSyncIndex: boolean = false;
    private pendingStateMetadataLoad: Promise<boolean> | null = null;
    private stateStore: SyncStateStore | null = null;
    private stateStoreAdapter: DataAdapter | null = null;
    private stateStorePath: string = "";

    public constructor(host: CoordinatorStoreHost) {
        this.host = host;
    }

    public abortReset(): void {
        if (this.activeResetController !== null) {
            const resetController: AbortController = this.activeResetController;
            this.activeResetController = null;
            if (!resetController.signal.aborted) {
                resetController.abort();
            }
        }
        this.isResettingSyncIndex = false;
        this.pendingStateMetadataLoad = null;
    }

    private canStartReset(): boolean {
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
        if (this.host.isPreviewingSync()) {
            log.notify(
                "Close the sync preview before resetting the local sync index."
            );
            return false;
        }
        return !this.isResettingSyncIndex;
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
        if (!this.host.isSyncing() && !this.host.isPreviewingSync()) {
            this.host.reportProgress("");
        }
        this.host.resetSyncLogViewsAfterClear();
    }

    private async ensureStateMetadataLoaded(
        store: SyncStateStore,
        loadVersion: number
    ): Promise<boolean> {
        if (this.pendingStateMetadataLoad !== null) {
            const loaded: boolean = await this.pendingStateMetadataLoad;
            return (
                loaded &&
                !this.isStale(loadVersion) &&
                this.stateStore === store
            );
        }
        const loadPromise: Promise<boolean> = this.runStateMetadataLoad(
            store,
            loadVersion
        ).finally((): void => {
            if (this.pendingStateMetadataLoad === loadPromise) {
                this.pendingStateMetadataLoad = null;
            }
        });
        this.pendingStateMetadataLoad = loadPromise;
        const loaded: boolean = await loadPromise;
        return (
            loaded && !this.isStale(loadVersion) && this.stateStore === store
        );
    }

    public async ensureSyncHistoryLoaded(): Promise<SyncRunRecord[]> {
        if (this.host.isUnloaded()) {
            return [];
        }
        const loadVersion: number = this.host.getLifecycleVersion();
        try {
            const store: SyncHistoryStore = this.getHistoryStore();
            await store.ensureLoaded(
                this.host.getSettings().syncLogRetentionDays
            );
            if (this.isStale(loadVersion)) {
                return [];
            }
            return store.getRuns();
        } catch (err: unknown) {
            if (this.isStale(loadVersion)) {
                return [];
            }
            log.warn("Failed to load sync history:", err);
            return [];
        }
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
            !this.isResettingSyncIndexState() &&
            !this.host.isPreviewingSync()
        ) {
            const loaded: boolean = await this.ensureStateMetadataLoaded(
                store,
                loadVersion
            );
            if (!loaded) {
                return undefined;
            }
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

    public getHistoryStore(): SyncHistoryStore {
        const adapter: DataAdapter = this.host.app.vault.adapter;
        const configDir: string = this.host.app.vault.configDir;
        const historyPath: string = util.getSyncHistoryFilePath(configDir);
        if (
            this.historyStore === null ||
            this.historyStoreAdapter !== adapter ||
            this.historyStorePath !== historyPath
        ) {
            this.historyStore = new SyncHistoryStore(
                adapter,
                historyPath,
                configDir
            );
            this.historyStoreAdapter = adapter;
            this.historyStorePath = historyPath;
        }
        return this.historyStore;
    }

    public getStateStore(): SyncStateStore {
        const adapter: DataAdapter = this.host.app.vault.adapter;
        const configDir: string = this.host.app.vault.configDir;
        const statePath: string = util.getSyncStateFilePath(configDir);
        if (
            this.stateStore === null ||
            this.stateStoreAdapter !== adapter ||
            this.stateStorePath !== statePath
        ) {
            this.hasLoadedStateStore = false;
            this.pendingStateMetadataLoad = null;
            this.stateStore = new SyncStateStore(
                adapter,
                statePath,
                configDir,
                util.sanitizeConfigSyncOptions(this.host.getSettings())
            );
            this.stateStoreAdapter = adapter;
            this.stateStorePath = statePath;
        }
        return this.stateStore;
    }

    public getSyncHistoryRuns(): SyncRunRecord[] {
        return this.historyStore !== null ? this.historyStore.getRuns() : [];
    }

    public initializeStores(): void {
        this.hasLoadedStateStore = false;
        this.pendingStateMetadataLoad = null;
        const adapter: DataAdapter = this.host.app.vault.adapter;
        const configDir: string = this.host.app.vault.configDir;
        const statePath: string = util.getSyncStateFilePath(configDir);
        const configSyncOptions: Readonly<ConfigSyncOptions> =
            util.sanitizeConfigSyncOptions(this.host.getSettings());
        if (
            this.stateStore !== null &&
            this.stateStoreAdapter === adapter &&
            this.stateStorePath === statePath
        ) {
            this.stateStore.setConfigSyncOptions(configSyncOptions);
        } else {
            this.stateStore = new SyncStateStore(
                adapter,
                statePath,
                configDir,
                configSyncOptions
            );
            this.stateStoreAdapter = adapter;
            this.stateStorePath = statePath;
        }
        const historyPath: string = util.getSyncHistoryFilePath(configDir);
        if (
            this.historyStore === null ||
            this.historyStoreAdapter !== adapter ||
            this.historyStorePath !== historyPath
        ) {
            this.historyStore = new SyncHistoryStore(
                adapter,
                historyPath,
                configDir
            );
            this.historyStoreAdapter = adapter;
            this.historyStorePath = historyPath;
        }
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
        if (this.host.isUnloaded()) {
            return [];
        }
        const loadVersion: number = this.host.getLifecycleVersion();
        try {
            const store: SyncHistoryStore = this.getHistoryStore();
            const data = await store.load(
                this.host.getSettings().syncLogRetentionDays
            );
            if (this.isStale(loadVersion)) {
                return [];
            }
            return data.runs;
        } catch (err: unknown) {
            if (this.isStale(loadVersion)) {
                return [];
            }
            log.warn("Failed to load sync history:", err);
            return [];
        }
    }

    public async recordSyncRunSafely(run: SyncRunRecord): Promise<void> {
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

    public async resetSyncIndex(): Promise<boolean> {
        if (
            this.host.isUnloaded() ||
            !this.canStartReset() ||
            this.activeResetController !== null
        ) {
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
        if (!this.canStartReset()) {
            return false;
        }

        this.isResettingSyncIndex = true;
        try {
            this.host.refreshSyncLogViews(true);
            const store: SyncStateStore = this.getStateStore();
            await store.clear();
            if (this.isStale(resetVersion)) {
                return false;
            }
            if (this.stateStore === store) {
                this.hasLoadedStateStore = true;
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
                if (!this.host.isUnloaded()) {
                    this.host.refreshSyncLogViews(true);
                }
            }
        }
    }

    private async runStateMetadataLoad(
        store: SyncStateStore,
        loadVersion: number
    ): Promise<boolean> {
        try {
            await store.loadMetadata();
            if (this.isStale(loadVersion) || this.stateStore !== store) {
                return false;
            }
            this.hasLoadedStateStore = true;
            return true;
        } catch (err: unknown) {
            log.debug("Failed to load cached sync state:", err);
            return false;
        }
    }
}
