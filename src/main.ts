import {
    type App,
    type Component,
    type FileManager,
    type Menu,
    Plugin,
    type PluginManifest,
    type SecretStorage,
    type TAbstractFile,
    type Vault,
    type WorkspaceLeaf
} from "obsidian";
import { FileMenuActions } from "./file_actions";
import { log } from "./log";
import { LoginFlowController } from "./login_flow";
import { VaultDavSettingTab } from "./settings";
import { DEFAULT_SETTINGS, sanitizeServerTarget } from "./settings_schema";
import { SettingsStore, type StoredAppPasswordResult } from "./settings_store";
import { ActiveConflictResolver } from "./sync/active_conflicts";
import { SyncCoordinator } from "./sync/coordinator";
import {
    RECONNECT_SYNC_DEBOUNCE_MS,
    SyncScheduler
} from "./sync/scheduler";
import type {
    ActiveConflictItem,
    ProgressReporter,
    QueuedVaultEvent,
    SyncPreviewSummary,
    SyncResult,
    SyncRunOptions,
    SyncRunRecord,
    SyncRunTrigger,
    VaultDavSettings,
    WebDavClientConfig,
    WebDavTargetId
} from "./types";
import { StatusBarController } from "./ui/status_bar";
import { SYNC_LOG_VIEW_TYPE, SyncLogView } from "./ui/sync_log_view";
import { SyncLogWorkspaceController } from "./ui/sync_log_workspace";

export { RECONNECT_SYNC_DEBOUNCE_MS };

export default class VaultDavPlugin extends Plugin implements ProgressReporter {
    private readonly activeConflicts: ActiveConflictResolver;
    private readonly coordinator: SyncCoordinator;
    private readonly fileActions: FileMenuActions;
    private isAutoSyncPaused: boolean = false;
    public isSyncing: boolean = false;
    private isUnloaded: boolean = false;
    private lifecycleVersion: number = 0;
    private readonly loginFlow: LoginFlowController;
    private readonly scheduler: SyncScheduler;
    public settings: VaultDavSettings = { ...DEFAULT_SETTINGS };
    private readonly settingsStore: SettingsStore;
    private readonly statusBar: StatusBarController = new StatusBarController();
    private readonly syncLogWorkspace: SyncLogWorkspaceController;

    public constructor(app: App, manifest: PluginManifest) {
        super(app, manifest);
        this.settingsStore = new SettingsStore({
            getConfigDir: (): string => this.app.vault.configDir,
            getLifecycleVersion: (): number => this.lifecycleVersion,
            getSecretStorage: (): SecretStorage | null | undefined =>
                this.app.secretStorage,
            getVaultName: (): string => this.app.vault.getName(),
            isUnloaded: (): boolean => this.isUnloaded,
            loadData: (): Promise<unknown> => this.loadData(),
            saveData: (data: VaultDavSettings): Promise<void> =>
                this.saveData(data)
        });
        this.syncLogWorkspace = new SyncLogWorkspaceController({
            app: this.app,
            getLifecycleVersion: (): number => this.lifecycleVersion,
            isUnloaded: (): boolean => this.isUnloaded
        });
        this.activeConflicts = new ActiveConflictResolver({
            app: this.app,
            getFileManager: (): FileManager | null =>
                this.app.fileManager ?? null,
            getLifecycleVersion: (): number => this.lifecycleVersion,
            isPreviewingSync: (): boolean => this.isPreviewingSyncState(),
            isResettingSyncIndex: (): boolean =>
                this.isResettingSyncIndexState(),
            isSyncing: (): boolean => this.isSyncing,
            isUnloaded: (): boolean => this.isUnloaded,
            refreshSyncLogViews: (toolbarOnly: boolean): void => {
                this.refreshSyncLogViews(toolbarOnly);
            }
        });
        this.scheduler = new SyncScheduler({
            addChild: <T extends Component>(component: T): T =>
                this.addChild(component),
            getLifecycleVersion: (): number => this.lifecycleVersion,
            getSettings: (): VaultDavSettings => this.settings,
            getVault: (): Vault => this.app.vault,
            isAutoSyncPaused: (): boolean => this.isAutoSyncPaused,
            isPreviewingSync: (): boolean => this.isPreviewingSyncState(),
            isResettingSyncIndex: (): boolean =>
                this.isResettingSyncIndexState(),
            isResolvingConflict: (): boolean =>
                this.activeConflicts.isResolvingConflictState(),
            isSyncing: (): boolean => this.isSyncing,
            isUnloaded: (): boolean => this.isUnloaded,
            removeChild: <T extends Component>(component: T): T =>
                this.removeChild(component),
            triggerSync: (trigger: SyncRunTrigger): Promise<SyncResult | null> =>
                this.triggerSync(trigger),
            triggerTargetedSync: (
                events: ReadonlyArray<QueuedVaultEvent>
            ): Promise<SyncResult | null> => this.triggerTargetedSync(events)
        });
        this.coordinator = new SyncCoordinator({
            app: this.app,
            awaitAutoSyncEligibility: (skipLogPrefix: string): Promise<boolean> =>
                this.scheduler.awaitAutoSyncEligibility(skipLogPrefix),
            consumeVerifiedAutoSyncEligibility: (): boolean =>
                this.scheduler.consumeVerifiedAutoSyncEligibility(),
            getFileManager: (): FileManager | null =>
                this.app.fileManager ?? null,
            getLifecycleVersion: (): number => this.lifecycleVersion,
            getResolvedClientConfig: (
                resolvedSettings: VaultDavSettings,
                appPassword: string
            ): WebDavClientConfig =>
                this.settingsStore.getResolvedClientConfig(
                    resolvedSettings,
                    appPassword
                ),
            getResolvedSettings: (): VaultDavSettings =>
                this.settingsStore.getResolvedSettings(this.settings),
            getSettings: (): VaultDavSettings => this.settings,
            isAutoSyncPaused: (): boolean => this.isAutoSyncPaused,
            isResolvingConflict: (): boolean =>
                this.activeConflicts.isResolvingConflictState(),
            isSyncing: (): boolean => this.isSyncing,
            isUnloaded: (): boolean => this.isUnloaded,
            noteFullSyncFinished: (timestamp: number): void => {
                this.scheduler.noteFullSyncFinished(timestamp);
            },
            noteOfflineEligibilitySkip: (reason: string): void => {
                this.scheduler.noteOfflineEligibilitySkip(reason);
            },
            progressReporter: this,
            refreshSyncLogViews: (toolbarOnly: boolean): void => {
                this.refreshSyncLogViews(toolbarOnly);
            },
            reportProgress: (message: string): void => {
                this.reportProgress(message);
            },
            resetSyncLogViewsAfterClear: (): void => {
                this.syncLogWorkspace.resetSyncLogViewsAfterClear();
            },
            resolveActiveCredentials: () =>
                this.settingsStore.resolveActiveCredentials(this.settings),
            setStatusBarError: (message: string): void => {
                this.statusBar.setError(message);
            },
            setSyncing: (syncing: boolean): void => {
                this.isSyncing = syncing;
            },
            suppressLocalMutation: (path: string): void => {
                this.scheduler.suppressLocalMutation(path);
            }
        });
        this.loginFlow = new LoginFlowController({
            cancelSignIn: (): void => {
                this.cancelSignIn();
            },
            getActiveTargetId: (): WebDavTargetId => this.getActiveTargetId(),
            getLifecycleVersion: (): number => this.lifecycleVersion,
            getSettings: (): VaultDavSettings => this.settings,
            hasSecretStorage: (): boolean =>
                this.settingsStore.hasSecretStorage(),
            isUnloaded: (): boolean => this.isUnloaded,
            restoreAppPassword: (
                stored: StoredAppPasswordResult,
                expectedCurrentPassword?: string
            ): boolean =>
                this.settingsStore.restoreAppPassword(
                    stored,
                    expectedCurrentPassword
                ),
            saveSettings: (): Promise<void> => this.saveSettings(),
            saveSettingsPersisted: (): Promise<boolean> =>
                this.saveSettingsPersisted(),
            storeAppPasswordWithRollback: (
                appPassword: string,
                existingSecretId?: string
            ): StoredAppPasswordResult | null =>
                this.settingsStore.storeAppPasswordWithRollback(
                    appPassword,
                    existingSecretId
                )
        });
        this.fileActions = new FileMenuActions({
            configureRealtimeSync: (): void => {
                this.configureRealtimeSync();
            },
            excludePathFromSync: (
                path: string,
                isDirectory: boolean
            ): Promise<boolean> => this.excludePathFromSync(path, isDirectory),
            getActiveTargetId: (): WebDavTargetId => this.getActiveTargetId(),
            getCachedRemoteFileId: (
                normalizedPath: string,
                expectedRemoteTarget: string,
                expectedTargetId: WebDavTargetId
            ): Promise<string | undefined> =>
                this.coordinator.getCachedRemoteFileId(
                    normalizedPath,
                    expectedRemoteTarget,
                    expectedTargetId
                ),
            getConfigDir: (): string => this.app.vault.configDir,
            getLifecycleVersion: (): number => this.lifecycleVersion,
            getResolvedSettings: (): VaultDavSettings =>
                this.settingsStore.getResolvedSettings(this.settings),
            getSettings: (): VaultDavSettings => this.settings,
            isConfigured: (): boolean => this.isConfigured(),
            isPreviewingSync: (): boolean => this.isPreviewingSyncState(),
            isResettingSyncIndex: (): boolean =>
                this.isResettingSyncIndexState(),
            isResolvingConflict: (): boolean => this.isResolvingConflictState(),
            isSyncing: (): boolean => this.isSyncing,
            isUnloaded: (): boolean => this.isUnloaded,
            openPathInNextcloud: (
                path: string,
                isDirectory: boolean
            ): Promise<boolean> => this.openPathInNextcloud(path, isDirectory),
            reconcileSettingsTriggers: (): void => {
                this.reconcileSettingsTriggers();
            },
            runSerializedSettingsMutation: <T>(
                mutator: (
                    persistSnapshot: (
                        snapshot: VaultDavSettings
                    ) => Promise<boolean>
                ) => Promise<T>
            ): Promise<T> =>
                this.runSerializedSettingsMutation(mutator),
            syncSinglePath: (
                path: string,
                isDirectory: boolean
            ): Promise<SyncResult | null> =>
                this.syncSinglePath(path, isDirectory),
            triggerManualTargetedSync: (
                events: ReadonlyArray<QueuedVaultEvent>
            ): Promise<SyncResult | null> =>
                this.coordinator.triggerManualTargetedSync(events),
            triggerSync: (trigger: "manual"): Promise<SyncResult | null> =>
                this.triggerSync(trigger)
        });
    }

    public async browseRemoteFolders(
        initialPath?: string,
        signal?: AbortSignal
    ): Promise<string | null> {
        return await this.coordinator.browseRemoteFolders(initialPath, signal);
    }

    public cancelActiveSync(): void {
        this.coordinator.cancelActiveSync();
    }

    public cancelSignIn(): void {
        this.loginFlow.cancelSignIn();
    }

    public async clearSyncHistory(): Promise<void> {
        await this.coordinator.clearSyncHistory();
    }

    public configureAutoSync(): void {
        this.scheduler.configureAutoSync();
    }

    public configureLifecycleTriggers(): void {
        this.scheduler.configureLifecycleTriggers();
    }

    public configureRealtimeSync(): void {
        this.scheduler.configureRealtimeSync();
    }

    public async ensureSyncHistoryLoaded(): Promise<SyncRunRecord[]> {
        return await this.coordinator.ensureSyncHistoryLoaded();
    }

    public async excludePathFromSync(
        path: string,
        isDirectory: boolean
    ): Promise<boolean> {
        return await this.fileActions.excludePathFromSync(path, isDirectory);
    }

    public getActiveTargetId(): WebDavTargetId {
        return sanitizeServerTarget(this.settings.serverTarget);
    }

    public getAppPassword(): string {
        return this.settingsStore.getAppPassword(this.settings);
    }

    public getSyncHistoryRuns(): SyncRunRecord[] {
        return this.coordinator.getSyncHistoryRuns();
    }

    public isAutoSyncPausedState(): boolean {
        return this.isAutoSyncPaused;
    }

    public isCancellingSync(): boolean {
        return this.coordinator.isCancellingSync();
    }

    public isConfigured(): boolean {
        return this.settingsStore.isConfigured(this.settings);
    }

    public isPreviewingSyncState(): boolean {
        return this.coordinator.isPreviewingSyncState();
    }

    public isResettingSyncIndexState(): boolean {
        return this.coordinator.isResettingSyncIndexState();
    }

    public isResolvingConflictState(): boolean {
        return this.activeConflicts.isResolvingConflictState();
    }

    public isUnloadedState(): boolean {
        return this.isUnloaded;
    }

    public async loadSettings(): Promise<void> {
        await this.settingsStore.loadSettings(
            (loadedSettings: VaultDavSettings): void => {
                this.settings = loadedSettings;
                this.syncDebugLogging();
            }
        );
    }

    public async loadSyncHistory(): Promise<SyncRunRecord[]> {
        return await this.coordinator.loadSyncHistory();
    }

    public async onload(): Promise<void> {
        this.lifecycleVersion += 1;
        const loadVersion: number = this.lifecycleVersion;
        this.isUnloaded = false;
        this.isAutoSyncPaused = false;
        this.isSyncing = false;
        log.debugEnabled = false;
        this.statusBar.resetMode();
        this.syncLogWorkspace.reset();
        this.coordinator.abortActiveOperations();
        this.cancelSignIn();
        this.coordinator.resetConfigFailureState();
        this.activeConflicts.resetOnLoad();
        this.scheduler.resetOnLoad();
        await this.loadSettings();
        if (this.isUnloaded || this.lifecycleVersion !== loadVersion) {
            return;
        }
        this.coordinator.initializeStores();
        const statusBarItem: HTMLElement | null =
            this.addStatusBarItem() ?? null;
        this.statusBar.attach(statusBarItem);
        if (statusBarItem !== null) {
            this.registerDomEvent(statusBarItem, "click", (): void => {
                void this.openSyncLogView();
            });
        }

        this.registerView(
            SYNC_LOG_VIEW_TYPE,
            (leaf: WorkspaceLeaf): SyncLogView => new SyncLogView(leaf, this)
        );
        this.registerRibbonAndCommands();
        this.registerFileMenu();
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
                this.scheduler.markLayoutReady();
            });
        }
    }

    public onunload(): void {
        this.lifecycleVersion += 1;
        this.isUnloaded = true;
        this.isAutoSyncPaused = false;
        this.isSyncing = false;
        log.debugEnabled = false;
        this.coordinator.abortActiveOperations();
        this.cancelSignIn();
        this.activeConflicts.abortActiveResolution();
        this.scheduler.resetOnUnload();
        this.syncLogWorkspace.reset();
        this.reportProgress("");
        this.fileActions.clearIgnoreCache();
        this.statusBar.detach();
    }

    public async openPathInNextcloud(
        path: string,
        isDirectory: boolean
    ): Promise<boolean> {
        return await this.fileActions.openPathInNextcloud(path, isDirectory);
    }

    public async openSyncLogView(): Promise<void> {
        await this.syncLogWorkspace.openSyncLogView();
    }

    public async previewSync(): Promise<SyncPreviewSummary | null> {
        return await this.coordinator.previewSync();
    }

    private reconcileSettingsTriggers(): void {
        this.configureAutoSync();
        this.configureRealtimeSync();
        this.configureLifecycleTriggers();
    }

    public refreshSyncLogViews(toolbarOnly: boolean = false): void {
        this.syncLogWorkspace.refreshSyncLogViews(toolbarOnly);
    }

    private registerFileMenu(): void {
        if (
            this.app.workspace === undefined ||
            typeof this.app.workspace.on !== "function"
        ) {
            return;
        }
        this.registerEvent(
            this.app.workspace.on(
                "file-menu",
                (menu: Menu, file: TAbstractFile): void => {
                    this.fileActions.handleFileMenu(menu, file);
                }
            )
        );
    }

    private registerRibbonAndCommands(): void {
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

        this.addCommand({
            callback: () => {
                void this.triggerSync("manual", { forceFullWalk: true });
            },
            id: "force-full-scan",
            name: "Force full remote scan"
        });

        this.addCommand({
            callback: () => {
                void this.resetSyncIndex();
            },
            id: "reset-sync-index",
            name: "Reset local sync index"
        });

        this.addCommand({
            callback: () => {
                void this.previewSync();
            },
            id: "preview-sync",
            name: "Preview sync changes"
        });
    }

    public reportProgress(message: string): void {
        this.statusBar.reportProgress(
            message,
            !this.isUnloaded && this.isAutoSyncPaused
        );
    }

    public async resetSyncIndex(): Promise<boolean> {
        return await this.coordinator.resetSyncIndex();
    }

    public async resolveActiveConflict(
        item: ActiveConflictItem
    ): Promise<boolean> {
        return await this.activeConflicts.resolveActiveConflict(item);
    }

    public async resolveActiveConflicts(): Promise<void> {
        await this.activeConflicts.resolveActiveConflicts();
    }

    private runSerializedSettingsMutation<T>(
        mutator: (
            persistSnapshot: (snapshot: VaultDavSettings) => Promise<boolean>
        ) => Promise<T>
    ): Promise<T> {
        return this.settingsStore.runSerializedSettingsMutation(
            (
                persistSnapshot: (
                    snapshot: VaultDavSettings
                ) => Promise<boolean>
            ): Promise<T> =>
                mutator(
                    (snapshot: VaultDavSettings): Promise<boolean> => {
                        if (this.isUnloaded) {
                            return Promise.resolve(false);
                        }
                        this.coordinator.resetConfigFailureState();
                        return persistSnapshot(snapshot);
                    }
                )
        );
    }

    public async saveSettings(): Promise<void> {
        await this.saveSettingsPersisted();
    }

    private async saveSettingsPersisted(): Promise<boolean> {
        if (this.isUnloaded) {
            return false;
        }
        const saveVersion: number = this.lifecycleVersion;
        this.syncDebugLogging();
        this.coordinator.resetConfigFailureState();
        try {
            return await this.settingsStore.persistSettingsData(
                (): VaultDavSettings => this.settings
            );
        } finally {
            if (!this.isUnloaded && this.lifecycleVersion === saveVersion) {
                this.syncDebugLogging();
                this.reconcileSettingsTriggers();
            }
        }
    }

    public setAutoSyncPaused(paused: boolean): void {
        const nextPaused: boolean = paused === true;
        if (this.isUnloaded || this.isAutoSyncPaused === nextPaused) {
            return;
        }
        this.isAutoSyncPaused = nextPaused;
        this.statusBar.updatePauseState(nextPaused, this.isSyncing);
        this.refreshSyncLogViews(true);
        if (nextPaused) {
            log.notify("Automatic sync paused.");
        } else {
            log.notify("Automatic sync resumed.");
        }
    }

    public async signInWithNextcloud(
        externalSignal?: AbortSignal
    ): Promise<boolean> {
        return await this.loginFlow.signInWithNextcloud(externalSignal);
    }

    private syncDebugLogging(): void {
        log.debugEnabled = !this.isUnloaded && this.settings.debugLogging === true;
    }

    public async syncSinglePath(
        path: string,
        isDirectory: boolean
    ): Promise<SyncResult | null> {
        return await this.fileActions.syncSinglePath(path, isDirectory);
    }

    public async testConnection(signal?: AbortSignal): Promise<boolean> {
        return await this.coordinator.testConnection(signal);
    }

    public async triggerSync(
        trigger: SyncRunTrigger = "manual",
        options?: SyncRunOptions
    ): Promise<SyncResult | null> {
        return await this.coordinator.triggerSync(trigger, options);
    }

    public async triggerTargetedSync(
        events: ReadonlyArray<QueuedVaultEvent>
    ): Promise<SyncResult | null> {
        return await this.coordinator.triggerTargetedSync(events);
    }
}
