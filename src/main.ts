import {
    type App,
    type Component,
    type FileManager,
    type Menu,
    type MenuItem,
    Plugin,
    type PluginManifest,
    type SecretStorage,
    type TAbstractFile,
    TFile,
    TFolder,
    type Vault,
    type WorkspaceLeaf
} from "obsidian";
import { log, redactSensitiveText } from "./log";
import { VaultDavSettingTab } from "./settings";
import {
    DEFAULT_SETTINGS,
    sanitizeIgnorePatterns,
    sanitizeServerTarget,
    sanitizeServerUrl,
    sanitizeSyncDirection,
    sanitizeUsername
} from "./settings_schema";
import { SettingsStore } from "./settings_store";
import { ActiveConflictResolver } from "./sync/active_conflicts";
import { SyncCoordinator } from "./sync/coordinator";
import {
    RECONNECT_SYNC_DEBOUNCE_MS,
    SyncScheduler
} from "./sync/scheduler";
import {
    type ActiveConflictItem,
    type CompiledIgnoreRule,
    isSyncCancelledError,
    isWebDavTimeoutError,
    type NextcloudLoginFlowCredentials,
    type NextcloudLoginFlowInit,
    type ProgressReporter,
    type QueuedVaultEvent,
    type SyncPreviewSummary,
    type SyncResult,
    type SyncRunOptions,
    type SyncRunRecord,
    type SyncRunTrigger,
    type VaultDavSettings,
    type WebDavClientConfig,
    type WebDavTargetId
} from "./types";
import { SYNC_LOG_VIEW_TYPE, SyncLogView } from "./ui/sync_log_view";
import { util } from "./utilities";
import {
    initiateLoginFlow,
    pollLoginFlow
} from "./webdav/targets/nextcloud_login_flow";
import { getWebDavTarget } from "./webdav/targets/registry";
import type { WebDavTarget } from "./webdav/targets/types";

export { RECONNECT_SYNC_DEBOUNCE_MS };

type StatusBarMode = "error" | "idle" | "paused" | "progress";

export default class VaultDavPlugin extends Plugin implements ProgressReporter {
    private readonly activeConflicts: ActiveConflictResolver;
    private compiledIgnoreMatchers: ReadonlyArray<CompiledIgnoreRule> = [];
    private compiledIgnoreRaw: string = "";
    private readonly coordinator: SyncCoordinator;
    private isAutoSyncPaused: boolean = false;
    public isSyncing: boolean = false;
    private isUnloaded: boolean = false;
    private lifecycleVersion: number = 0;
    private loginFlowController: AbortController | null = null;
    private readonly scheduler: SyncScheduler;
    public settings: VaultDavSettings = { ...DEFAULT_SETTINGS };
    private readonly settingsStore: SettingsStore;
    private statusBarItem: HTMLElement | null = null;
    private statusBarMode: StatusBarMode = "idle";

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
        this.activeConflicts = new ActiveConflictResolver({
            app: this.app,
            getFileManager: (): FileManager | null =>
                this.app.fileManager ?? null,
            getLifecycleVersion: (): number => this.lifecycleVersion,
            isPreviewingSync: (): boolean => this.isPreviewingSyncState(),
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
                this.resetSyncLogViewsAfterClear();
            },
            resolveActiveCredentials: () =>
                this.settingsStore.resolveActiveCredentials(this.settings),
            setStatusBarError: (message: string): void => {
                this.setStatusBarError(message);
            },
            setSyncing: (syncing: boolean): void => {
                this.isSyncing = syncing;
            },
            suppressLocalMutation: (path: string): void => {
                this.scheduler.suppressLocalMutation(path);
            }
        });
    }

    private async applySignedInCredentials(
        credentials: NextcloudLoginFlowCredentials,
        secretId: string,
        flowVersion: number
    ): Promise<boolean> {
        const prevUrl: string = this.settings.url;
        const prevUsername: string = this.settings.username;
        const prevSecretId: string = this.settings.appPasswordSecret;
        this.settings.url = credentials.server;
        this.settings.username = credentials.loginName;
        this.settings.appPasswordSecret = secretId;
        try {
            await this.saveSettings();
            return true;
        } catch (saveErr: unknown) {
            if (!this.isUnloaded && this.lifecycleVersion === flowVersion) {
                this.settings.url = prevUrl;
                this.settings.username = prevUsername;
                this.settings.appPasswordSecret = prevSecretId;
                log.error("Failed to save Nextcloud sign-in settings:", saveErr);
                log.notify("Sign-in failed: could not save settings.");
            }
            return false;
        }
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
        if (this.loginFlowController === null) {
            return;
        }
        const controller: AbortController = this.loginFlowController;
        this.loginFlowController = null;
        if (!controller.signal.aborted) {
            controller.abort();
        }
    }

    private clearIdleStatusBar(): void {
        if (this.statusBarItem === null || this.statusBarItem === undefined) {
            return;
        }
        if (this.statusBarMode !== "idle") {
            this.statusBarItem.classList.remove("vaultdav-status-error");
            this.statusBarItem.classList.remove("vaultdav-status-paused");
            this.statusBarItem.removeAttribute("title");
            this.statusBarMode = "idle";
        }
        this.writeStatusBarText("");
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

    public async excludePathFromSync(
        path: string,
        isDirectory: boolean
    ): Promise<boolean> {
        if (this.isUnloaded) {
            return false;
        }
        let pattern: string = "";
        try {
            pattern = util.buildIgnorePatternForPath(
                path,
                isDirectory,
                this.app.vault.configDir
            );
        } catch {
            log.notify("Could not add ignore pattern for this path.");
            return false;
        }
        const matchers: ReadonlyArray<CompiledIgnoreRule> =
            this.getCompiledIgnoreMatchers();
        if (util.isExcludedPath(path, this.app.vault.configDir, matchers)) {
            return false;
        }
        if (matchers.length >= util.MAX_IGNORE_PATTERNS) {
            log.notify("Ignore pattern limit reached.");
            return false;
        }
        const base: string = sanitizeIgnorePatterns(
            this.settings.ignorePatterns
        );
        let candidate: string = pattern;
        if (base.trim() !== "") {
            candidate = base.endsWith("\n")
                ? `${base}${pattern}`
                : `${base}\n${pattern}`;
        }
        if (candidate.length > util.MAX_IGNORE_FILE_BYTES) {
            log.notify("Ignore pattern size limit reached.");
            return false;
        }
        const excludeVersion: number = this.lifecycleVersion;
        const previousPatterns: string = this.settings.ignorePatterns;
        this.settings.ignorePatterns = candidate;
        try {
            await this.saveSettings();
        } catch (err: unknown) {
            if (this.isUnloaded || this.lifecycleVersion !== excludeVersion) {
                return false;
            }
            if (this.settings.ignorePatterns === candidate) {
                this.settings.ignorePatterns = previousPatterns;
                this.configureRealtimeSync();
            }
            log.error("Failed to save ignore patterns:", err);
            log.notify("Could not save ignore patterns.");
            return false;
        }
        if (this.isUnloaded || this.lifecycleVersion !== excludeVersion) {
            return false;
        }
        log.notify("Added to ignore patterns.");
        return true;
    }

    private forEachSyncLogView(visitor: (view: SyncLogView) => void): void {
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
                visitor(leaf.view);
            }
        }
    }

    public getActiveTargetId(): WebDavTargetId {
        return sanitizeServerTarget(this.settings.serverTarget);
    }

    public getAppPassword(): string {
        return this.settingsStore.getAppPassword(this.settings);
    }

    private getCompiledIgnoreMatchers(): ReadonlyArray<CompiledIgnoreRule> {
        const raw: string =
            typeof this.settings.ignorePatterns === "string"
                ? this.settings.ignorePatterns
                : "";
        if (raw !== this.compiledIgnoreRaw) {
            this.compiledIgnoreRaw = raw;
            this.compiledIgnoreMatchers = util.compileIgnorePatterns([raw]);
        }
        return this.compiledIgnoreMatchers;
    }

    public getSyncHistoryRuns(): SyncRunRecord[] {
        return this.coordinator.getSyncHistoryRuns();
    }

    private handleFileMenu(menu: Menu, file: TAbstractFile): void {
        if (
            this.isUnloaded ||
            (!(file instanceof TFile) && !(file instanceof TFolder))
        ) {
            return;
        }
        const normalized: string = util.normalizeVaultPath(file.path);
        if (
            normalized === "" ||
            util.isExcludedPath(normalized, this.app.vault.configDir)
        ) {
            return;
        }
        const isDirectory: boolean = file instanceof TFolder;
        const isCustomIgnored: boolean = util.isExcludedPath(
            normalized,
            this.app.vault.configDir,
            this.getCompiledIgnoreMatchers()
        );
        if (
            !isCustomIgnored &&
            this.isConfigured() &&
            !this.isSyncing &&
            !this.isPreviewingSyncState() &&
            !this.isResolvingConflictState() &&
            !this.coordinator.isResettingSyncIndexState()
        ) {
            menu.addItem((item: MenuItem): void => {
                item.setTitle("Sync with Nextcloud")
                    .setIcon("refresh-cw")
                    .onClick((): void => {
                        void this.syncSinglePath(file.path, isDirectory);
                    });
            });
        }
        if (!isCustomIgnored) {
            menu.addItem((item: MenuItem): void => {
                item.setTitle("Exclude from sync")
                    .setIcon("eye-off")
                    .onClick((): void => {
                        void this.excludePathFromSync(normalized, isDirectory);
                    });
            });
        }
        const target: WebDavTarget = getWebDavTarget(this.getActiveTargetId());
        if (
            target.capabilities.supportsWebUiUrl &&
            typeof target.buildWebFileUrl === "function" &&
            sanitizeServerUrl(this.settings.url) !== "" &&
            (!target.capabilities.requiresUsernameInUrl ||
                sanitizeUsername(this.settings.username) !== "")
        ) {
            menu.addItem((item: MenuItem): void => {
                item.setTitle("Open in Nextcloud")
                    .setIcon("external-link")
                    .onClick((): void => {
                        void this.openPathInNextcloud(normalized, isDirectory);
                    });
            });
        }
    }

    private hasStatusBarError(): boolean {
        return (
            this.statusBarItem !== null &&
            this.statusBarItem !== undefined &&
            (this.statusBarMode === "error" ||
                this.statusBarItem.classList.contains("vaultdav-status-error"))
        );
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

    private isLoginFlowStale(
        flowVersion: number,
        signal?: AbortSignal
    ): boolean {
        return (
            this.isUnloaded ||
            this.lifecycleVersion !== flowVersion ||
            signal?.aborted === true
        );
    }

    public isPreviewingSyncState(): boolean {
        return this.coordinator.isPreviewingSyncState();
    }

    public isResolvingConflictState(): boolean {
        return this.activeConflicts.isResolvingConflictState();
    }

    public async loadSettings(): Promise<void> {
        await this.settingsStore.loadSettings(
            (loadedSettings: VaultDavSettings): void => {
                this.settings = loadedSettings;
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
        this.statusBarMode = "idle";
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
        this.statusBarItem = this.addStatusBarItem() ?? null;
        this.statusBarMode = "idle";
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
        this.coordinator.abortActiveOperations();
        this.cancelSignIn();
        this.activeConflicts.abortActiveResolution();
        this.scheduler.resetOnUnload();
        this.reportProgress("");
        this.compiledIgnoreMatchers = [];
        this.compiledIgnoreRaw = "";
        this.statusBarItem = null;
        this.statusBarMode = "idle";
    }

    private openExternalUrl(
        url: string,
        logMessage: string,
        noticeMessage: string
    ): boolean {
        try {
            if (typeof window.open === "function") {
                window.open(url, "_blank", "noopener,noreferrer");
                return true;
            }
        } catch {
            // Fall through to shared error logging and user notice.
        }
        log.error(logMessage);
        log.notify(noticeMessage);
        return false;
    }

    private openLoginFlowPage(loginUrl: string): boolean {
        return this.openExternalUrl(
            loginUrl,
            "Failed to open Nextcloud sign-in page.",
            "Could not open the sign-in page in your browser."
        );
    }

    public async openPathInNextcloud(
        path: string,
        isDirectory: boolean
    ): Promise<boolean> {
        if (this.isUnloaded) {
            return false;
        }
        const normalized: string = util.normalizeVaultPath(path);
        if (
            normalized === "" ||
            util.isExcludedPath(normalized, this.app.vault.configDir)
        ) {
            return false;
        }
        const targetId: WebDavTargetId = this.getActiveTargetId();
        const target: WebDavTarget = getWebDavTarget(targetId);
        if (
            !target.capabilities.supportsWebUiUrl ||
            typeof target.buildWebFileUrl !== "function"
        ) {
            return false;
        }
        const resolved: VaultDavSettings =
            this.settingsStore.getResolvedSettings(this.settings);
        if (
            resolved.url === "" ||
            (target.capabilities.requiresUsernameInUrl &&
                resolved.username === "")
        ) {
            return false;
        }
        const openVersion: number = this.lifecycleVersion;
        let remoteFileId: string | undefined = undefined;
        if (!isDirectory && target.capabilities.supportsRemoteFileId) {
            try {
                const expectedTargetUrl: string = target.resolveEndpoint({
                    remoteBaseDir: resolved.remoteBaseDir,
                    url: resolved.url,
                    username: resolved.username
                }).baseUrl;
                remoteFileId = await this.coordinator.getCachedRemoteFileId(
                    normalized,
                    expectedTargetUrl,
                    targetId
                );
            } catch {
                remoteFileId = undefined;
            }
            if (this.isUnloaded || this.lifecycleVersion !== openVersion) {
                return false;
            }
        }
        try {
            const url: string = target.buildWebFileUrl(
                resolved.url,
                resolved.remoteBaseDir,
                normalized,
                isDirectory,
                remoteFileId
            );
            return this.openExternalUrl(
                url,
                "Failed to open Nextcloud file page.",
                "Could not open the Nextcloud page in your browser."
            );
        } catch (err: unknown) {
            log.error("Failed to build Nextcloud file URL:", err);
            log.notify("Could not open the Nextcloud page in your browser.");
            return false;
        }
    }

    public async openSyncLogView(): Promise<void> {
        if (
            this.isUnloaded ||
            this.app.workspace === undefined ||
            typeof this.app.workspace.getLeavesOfType !== "function"
        ) {
            return;
        }
        const openVersion: number = this.lifecycleVersion;
        try {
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
                if (this.isUnloaded || this.lifecycleVersion !== openVersion) {
                    return;
                }
            }
            if (typeof this.app.workspace.revealLeaf === "function") {
                await this.app.workspace.revealLeaf(leaf);
            }
        } catch (err: unknown) {
            if (this.isUnloaded || this.lifecycleVersion !== openVersion) {
                return;
            }
            log.warn("Failed to open sync log view:", err);
        }
    }

    public async previewSync(): Promise<SyncPreviewSummary | null> {
        return await this.coordinator.previewSync();
    }

    public refreshSyncLogViews(toolbarOnly: boolean = false): void {
        this.forEachSyncLogView((view: SyncLogView): void => {
            if (toolbarOnly) {
                view.refreshSyncStatus();
            } else {
                view.refresh();
            }
        });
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
                    this.handleFileMenu(menu, file);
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
        if (this.statusBarMode !== "progress") {
            this.statusBarItem.classList.remove("vaultdav-status-error");
            this.statusBarItem.classList.remove("vaultdav-status-paused");
            this.statusBarItem.setAttribute("title", "Open sync log");
            this.statusBarMode = "progress";
        }
        this.writeStatusBarText(safeText);
    }

    public async resetSyncIndex(): Promise<boolean> {
        return await this.coordinator.resetSyncIndex();
    }

    private resetSyncLogViewsAfterClear(): void {
        this.forEachSyncLogView((view: SyncLogView): void => {
            view.resetForHistoryClear();
        });
    }

    public async resolveActiveConflict(
        item: ActiveConflictItem
    ): Promise<boolean> {
        return await this.activeConflicts.resolveActiveConflict(item);
    }

    public async resolveActiveConflicts(): Promise<void> {
        await this.activeConflicts.resolveActiveConflicts();
    }

    public async saveSettings(): Promise<void> {
        if (this.isUnloaded) {
            return;
        }
        const saveVersion: number = this.lifecycleVersion;
        this.coordinator.resetConfigFailureState();
        try {
            await this.settingsStore.persistSettingsData(this.settings);
        } finally {
            if (!this.isUnloaded && this.lifecycleVersion === saveVersion) {
                this.configureAutoSync();
                this.configureRealtimeSync();
                this.configureLifecycleTriggers();
            }
        }
    }

    public setAutoSyncPaused(paused: boolean): void {
        const nextPaused: boolean = paused === true;
        if (this.isUnloaded || this.isAutoSyncPaused === nextPaused) {
            return;
        }
        this.isAutoSyncPaused = nextPaused;
        if (
            !this.isSyncing &&
            this.statusBarMode !== "progress" &&
            !this.hasStatusBarError()
        ) {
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
        if (this.statusBarMode !== "error") {
            this.statusBarItem.classList.remove("vaultdav-status-paused");
            this.statusBarItem.classList.add("vaultdav-status-error");
            this.statusBarItem.setAttribute("title", "Open sync log");
            this.statusBarMode = "error";
        }
        this.writeStatusBarText(safeText);
    }

    private setStatusBarPaused(): void {
        if (this.statusBarItem === null || this.statusBarItem === undefined) {
            return;
        }
        if (this.statusBarMode !== "paused") {
            this.statusBarItem.classList.remove("vaultdav-status-error");
            this.statusBarItem.classList.add("vaultdav-status-paused");
            this.statusBarItem.setAttribute("title", "Open sync log");
            this.statusBarMode = "paused";
        }
        this.writeStatusBarText("VaultDAV: paused");
    }

    public async signInWithNextcloud(
        externalSignal?: AbortSignal
    ): Promise<boolean> {
        if (this.isUnloaded || externalSignal?.aborted === true) {
            return false;
        }
        if (
            !getWebDavTarget(this.getActiveTargetId()).capabilities
                .supportsLoginFlowV2
        ) {
            return false;
        }
        if (!this.settingsStore.hasSecretStorage()) {
            log.notify(
                "Obsidian 1.13.2 or newer is required for secure password storage."
            );
            return false;
        }
        const serverUrl: string = sanitizeServerUrl(this.settings.url);
        if (serverUrl === "") {
            log.notify("Enter a valid server URL first.");
            return false;
        }
        const flowVersion: number = this.lifecycleVersion;
        this.cancelSignIn();
        if (this.isLoginFlowStale(flowVersion, externalSignal)) {
            return false;
        }
        const controller: AbortController = new AbortController();
        this.loginFlowController = controller;
        let onExternalAbort: (() => void) | null = null;
        if (externalSignal !== undefined) {
            onExternalAbort = (): void => {
                if (!controller.signal.aborted) {
                    controller.abort();
                }
            };
            externalSignal.addEventListener("abort", onExternalAbort, {
                once: true
            });
        }
        try {
            const init: NextcloudLoginFlowInit = await initiateLoginFlow(
                serverUrl,
                controller.signal
            );
            if (this.isLoginFlowStale(flowVersion, controller.signal)) {
                return false;
            }
            if (!this.openLoginFlowPage(init.loginUrl)) {
                return false;
            }
            if (this.isLoginFlowStale(flowVersion, controller.signal)) {
                return false;
            }
            log.notify("Complete Nextcloud sign-in in your browser.");
            const credentials: NextcloudLoginFlowCredentials =
                await pollLoginFlow(init, controller.signal);
            if (
                this.isLoginFlowStale(flowVersion, controller.signal) ||
                !getWebDavTarget(this.getActiveTargetId()).capabilities
                    .supportsLoginFlowV2
            ) {
                return false;
            }
            const secretId: string | null = this.settingsStore.storeAppPassword(
                credentials.appPassword,
                this.settings.appPasswordSecret
            );
            if (secretId === null) {
                log.notify("Could not store the app password in secret storage.");
                return false;
            }
            const saved: boolean = await this.applySignedInCredentials(
                credentials,
                secretId,
                flowVersion
            );
            if (!saved || this.isUnloaded || this.lifecycleVersion !== flowVersion) {
                return false;
            }
            log.notify("Signed in to Nextcloud.");
            return true;
        } catch (err: unknown) {
            if (
                this.isLoginFlowStale(flowVersion, controller.signal) ||
                isSyncCancelledError(err)
            ) {
                return false;
            }
            if (isWebDavTimeoutError(err)) {
                log.notify("Nextcloud sign-in timed out.");
                return false;
            }
            log.error("Nextcloud sign-in failed:", err);
            const message: string =
                err instanceof Error ? err.message.trim() : "";
            if (message !== "") {
                log.notify(`Sign-in failed: ${message}`);
            } else {
                log.notify("Sign-in failed.");
            }
            return false;
        } finally {
            if (this.loginFlowController === controller) {
                this.loginFlowController = null;
            }
            if (externalSignal !== undefined && onExternalAbort !== null) {
                externalSignal.removeEventListener("abort", onExternalAbort);
            }
        }
    }

    public async syncSinglePath(
        path: string,
        isDirectory: boolean
    ): Promise<SyncResult | null> {
        if (this.isUnloaded) {
            return null;
        }
        const normalized: string = util.normalizeVaultPath(path);
        if (
            normalized === "" ||
            util.isExcludedPath(
                normalized,
                this.app.vault.configDir,
                this.getCompiledIgnoreMatchers()
            )
        ) {
            return null;
        }
        if (
            isDirectory ||
            sanitizeSyncDirection(this.settings.syncDirection) ===
                "download_only"
        ) {
            return await this.triggerSync("manual");
        }
        return await this.coordinator.triggerManualTargetedSync([
            {
                isDirectory: false,
                path,
                timestamp: Date.now(),
                type: "modify"
            }
        ]);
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
