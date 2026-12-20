import {
    type App,
    PluginSettingTab,
    type Setting,
    type SettingDefinitionItem,
    type SettingDefinitionRender,
    type TextComponent
} from "obsidian";
import { log } from "./log";
import type VaultDavPlugin from "./main";
import {
    DEFAULT_APP_PASSWORD_SECRET_ID,
    DEFAULT_SETTINGS,
    hasEmbeddedUrlCredentials,
    MAX_CHUNKING_THRESHOLD_MB,
    MAX_CHUNK_SIZE_MB,
    MAX_MASS_DELETE_FILE_THRESHOLD,
    MAX_MASS_DELETE_PERCENT_THRESHOLD,
    MAX_REALTIME_DEBOUNCE_SECONDS,
    MAX_RESUME_SYNC_COOLDOWN_SECONDS,
    MAX_SECRET_ID_LENGTH,
    MAX_STARTUP_SYNC_DELAY_SECONDS,
    MAX_SYNC_INTERVAL_MINUTES,
    MAX_SYNC_LOG_RETENTION_DAYS,
    MAX_USER_FILE_SIZE_MB,
    MIN_REALTIME_DEBOUNCE_SECONDS,
    MIN_RESUME_SYNC_COOLDOWN_SECONDS,
    MIN_STARTUP_SYNC_DELAY_SECONDS,
    MIN_SYNC_LOG_RETENTION_DAYS,
    resolveRemoteBaseDir,
    resolveWebDavUrlPreview,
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
    sanitizeServerTarget,
    sanitizeServerUrl,
    sanitizeSettings,
    sanitizeStartupSyncDelaySeconds,
    sanitizeSyncConfigAppearance,
    sanitizeSyncConfigCoreSettings,
    sanitizeSyncConfigPluginList,
    sanitizeSyncDirection,
    sanitizeSyncInterval,
    sanitizeSyncLogRetentionDays,
    sanitizeSyncOnlyOnWifi,
    sanitizeSyncOnReconnect,
    sanitizeSyncOnResume,
    sanitizeSyncOnStartup,
    sanitizeUsername,
    type WebDavUrlPreview
} from "./settings_schema";
import type { VaultDavSettings } from "./types";
import { getWebDavTarget } from "./webdav/targets/registry";

export {
    DEFAULT_APP_PASSWORD_SECRET_ID,
    DEFAULT_SETTINGS,
    hasEmbeddedUrlCredentials,
    MAX_CHUNKING_THRESHOLD_MB,
    MAX_CHUNK_SIZE_MB,
    MAX_MASS_DELETE_FILE_THRESHOLD,
    MAX_MASS_DELETE_PERCENT_THRESHOLD,
    MAX_REALTIME_DEBOUNCE_SECONDS,
    MAX_RESUME_SYNC_COOLDOWN_SECONDS,
    MAX_SECRET_ID_LENGTH,
    MAX_STARTUP_SYNC_DELAY_SECONDS,
    MAX_SYNC_INTERVAL_MINUTES,
    MAX_SYNC_LOG_RETENTION_DAYS,
    MAX_USER_FILE_SIZE_MB,
    MIN_REALTIME_DEBOUNCE_SECONDS,
    MIN_RESUME_SYNC_COOLDOWN_SECONDS,
    MIN_STARTUP_SYNC_DELAY_SECONDS,
    MIN_SYNC_LOG_RETENTION_DAYS,
    resolveRemoteBaseDir,
    resolveWebDavUrlPreview,
    sanitizeConflictStrategy,
    sanitizeEnableRealtimeSync,
    sanitizeIgnorePatterns,
    sanitizeMassDeleteFileThreshold,
    sanitizeMassDeletePercentThreshold,
    sanitizeMaxFileSizeMB,
    sanitizePauseAutoSyncOnLowBattery,
    sanitizeRealtimeDebounceSeconds,
    sanitizeResumeSyncCooldownSeconds,
    sanitizeSecretId,
    sanitizeServerTarget,
    sanitizeServerUrl,
    sanitizeSettings,
    sanitizeStartupSyncDelaySeconds,
    sanitizeSyncConfigAppearance,
    sanitizeSyncConfigCoreSettings,
    sanitizeSyncConfigPluginList,
    sanitizeSyncDirection,
    sanitizeSyncOnlyOnWifi,
    sanitizeSyncOnReconnect,
    sanitizeSyncOnResume,
    sanitizeSyncOnStartup,
    sanitizeUsername
};

type DraftSettingKey = "remoteBaseDir" | "url" | "username";

interface TextSettingControlOptions {
    configureText: (text: TextComponent) => void;
    isUrl?: boolean;
    onBlur?: (inputEl: HTMLInputElement) => void;
}

function abortIfActive(controller: AbortController | null): void {
    if (controller !== null && !controller.signal.aborted) {
        controller.abort();
    }
}

function applyMobileLowercaseInputAttributes(
    inputEl: HTMLInputElement,
    isUrl: boolean = false
): void {
    inputEl.autocapitalize = "none";
    inputEl.setAttribute("autocapitalize", "none");
    inputEl.setAttribute("autocorrect", "off");
    inputEl.autocomplete = "off";
    inputEl.spellcheck = false;
    if (isUrl) {
        inputEl.inputMode = "url";
        inputEl.setAttribute("inputmode", "url");
    }
}

function isSettingsKey(key: string): key is keyof VaultDavSettings {
    return Object.hasOwn(DEFAULT_SETTINGS, key);
}

function parseNumericInput(value: unknown): number {
    if (typeof value === "number") {
        return value;
    }
    if (typeof value === "string") {
        const trimmed: string = value.trim();
        return trimmed === "" ? Number.NaN : Number(trimmed);
    }
    return Number.NaN;
}

export class VaultDavSettingTab extends PluginSettingTab {
    private browseFoldersCleanup: (() => void) | null = null;
    private draftFromInputKey: DraftSettingKey | null = null;
    private draftRemoteBaseDir: string | null = null;
    private draftUrl: string | null = null;
    private draftUsername: string | null = null;
    private readonly pluginInstance: VaultDavPlugin;
    private remoteBaseDirInputEl: HTMLInputElement | null = null;
    private resolvedUrlEl: HTMLElement | null = null;
    private signInCleanup: (() => void) | null = null;
    private testConnectionCleanup: (() => void) | null = null;
    private urlInputEl: HTMLInputElement | null = null;
    private usernameInputEl: HTMLInputElement | null = null;

    public constructor(app: App, plugin: VaultDavPlugin) {
        super(app, plugin);
        this.pluginInstance = plugin;
    }

    private attachRemoteBaseDirControl(setting: Setting): () => void {
        this.browseFoldersCleanup?.();
        const cleanupText: () => void = this.attachTextSettingControl(
            setting,
            "remoteBaseDir",
            {
                configureText: (text: TextComponent): void => {
                    text.setPlaceholder(this.app.vault.getName());
                }
            }
        );
        let activeController: AbortController | null = null;
        let disposed: boolean = false;
        const cleanup = (): void => {
            if (disposed) {
                return;
            }
            disposed = true;
            if (this.browseFoldersCleanup === cleanup) {
                this.browseFoldersCleanup = null;
            }
            const controller: AbortController | null = activeController;
            activeController = null;
            abortIfActive(controller);
            cleanupText();
        };
        this.browseFoldersCleanup = cleanup;
        setting.addButton((button) =>
            button.setButtonText("Browse...").onClick(async (): Promise<void> => {
                if (disposed || activeController !== null) {
                    return;
                }
                const controller: AbortController = new AbortController();
                activeController = controller;
                button.setDisabled(true);
                let selectedPath: string | null = null;
                try {
                    const currentPath: string =
                        this.draftRemoteBaseDir ??
                        this.pluginInstance.settings.remoteBaseDir;
                    selectedPath =
                        await this.pluginInstance.browseRemoteFolders(
                            currentPath,
                            controller.signal
                        );
                } finally {
                    if (activeController === controller) {
                        activeController = null;
                        if (!disposed) {
                            button.setDisabled(false);
                        }
                    }
                }
                if (
                    disposed ||
                    selectedPath === null ||
                    selectedPath.trim() === ""
                ) {
                    return;
                }
                let pendingSave: Promise<void> = Promise.resolve();
                try {
                    pendingSave = this.setControlValue(
                        "remoteBaseDir",
                        selectedPath
                    );
                } catch (err: unknown) {
                    log.error(
                        'Failed to update setting "remoteBaseDir":',
                        err
                    );
                    return;
                }
                if (this.remoteBaseDirInputEl !== null) {
                    this.remoteBaseDirInputEl.value =
                        this.pluginInstance.settings.remoteBaseDir;
                }
                try {
                    await pendingSave;
                } catch (err: unknown) {
                    log.error('Failed to save setting "remoteBaseDir":', err);
                }
            })
        );
        return cleanup;
    }

    private attachResolvedUrlPreview(setting: Setting): () => void {
        setting.settingEl.classList.add("vaultdav-settings-endpoint-row");
        const previewEl: HTMLElement = setting.descEl.createDiv({
            cls: "vaultdav-settings-endpoint-preview"
        });
        this.resolvedUrlEl = previewEl;
        this.refreshResolvedUrlPreview();
        return (): void => {
            if (this.resolvedUrlEl === previewEl) {
                this.resolvedUrlEl = null;
            }
        };
    }

    private attachServerUrlControl(setting: Setting): () => void {
        return this.attachTextSettingControl(setting, "url", {
            configureText: (text: TextComponent): void => {
                text.setPlaceholder("https://cloud.example.com");
            },
            isUrl: true,
            onBlur: (inputEl: HTMLInputElement): void => {
                const rawValue: string = inputEl.value;
                if (rawValue.trim() === "") {
                    this.draftUrl = null;
                    this.refreshResolvedUrlPreview();
                    return;
                }
                const normalized: string = sanitizeServerUrl(rawValue);
                if (normalized !== "") {
                    if (inputEl.value !== normalized) {
                        inputEl.value = normalized;
                    }
                    this.draftUrl = null;
                    this.refreshResolvedUrlPreview();
                }
            }
        });
    }

    private attachSignInButton(setting: Setting): () => void {
        this.signInCleanup?.();
        let activeController: AbortController | null = null;
        let disposed: boolean = false;
        const isDisposed = (): boolean => disposed;
        const cleanup = (): void => {
            disposed = true;
            if (this.signInCleanup === cleanup) {
                this.signInCleanup = null;
            }
            const controller: AbortController | null = activeController;
            activeController = null;
            abortIfActive(controller);
        };
        this.signInCleanup = cleanup;
        setting.addButton((button) =>
            button
                .setButtonText("Sign in with Nextcloud")
                .onClick(async (): Promise<void> => {
                    if (isDisposed()) {
                        return;
                    }
                    if (activeController !== null) {
                        const controller: AbortController = activeController;
                        activeController = null;
                        abortIfActive(controller);
                        if (!isDisposed()) {
                            button.setButtonText("Sign in with Nextcloud");
                        }
                        return;
                    }
                    const controller: AbortController = new AbortController();
                    activeController = controller;
                    button.setButtonText("Cancel sign-in");
                    let succeeded: boolean = false;
                    try {
                        succeeded =
                            await this.pluginInstance.signInWithNextcloud(
                                controller.signal
                            );
                    } finally {
                        if (activeController === controller) {
                            activeController = null;
                            if (!isDisposed()) {
                                button.setButtonText("Sign in with Nextcloud");
                            }
                        }
                    }
                    if (succeeded && !isDisposed()) {
                        this.syncSignInSuccessFields();
                    }
                })
        );
        return cleanup;
    }

    private attachTestConnectionButton(setting: Setting): () => void {
        this.testConnectionCleanup?.();
        let activeController: AbortController | null = null;
        let disposed: boolean = false;
        const cleanup = (): void => {
            disposed = true;
            if (this.testConnectionCleanup === cleanup) {
                this.testConnectionCleanup = null;
            }
            if (activeController !== null) {
                const controller: AbortController = activeController;
                activeController = null;
                if (!controller.signal.aborted) {
                    controller.abort();
                }
            }
        };
        this.testConnectionCleanup = cleanup;
        setting.addButton((button) =>
            button
                .setButtonText("Test connection")
                .setCta()
                .onClick(async (): Promise<void> => {
                    if (disposed) {
                        return;
                    }
                    if (
                        activeController !== null &&
                        !activeController.signal.aborted
                    ) {
                        activeController.abort();
                    }
                    const controller: AbortController = new AbortController();
                    activeController = controller;
                    button.setDisabled(true);
                    button.setButtonText("Testing...");
                    try {
                        await this.pluginInstance.testConnection(
                            controller.signal
                        );
                    } finally {
                        if (activeController === controller) {
                            activeController = null;
                            if (!disposed) {
                                button.setDisabled(false);
                                button.setButtonText("Test connection");
                            }
                        }
                    }
                })
        );
        return cleanup;
    }

    private attachTextSettingControl(
        setting: Setting,
        key: DraftSettingKey,
        options: TextSettingControlOptions
    ): () => void {
        this.setDraftValue(key, null);
        let inputEl: HTMLInputElement | null = null;
        const blurListener: (() => void) | null =
            options.onBlur !== undefined
                ? (): void => {
                      if (inputEl !== null) {
                          options.onBlur?.(inputEl);
                      }
                  }
                : null;

        setting.addText((text) => {
            inputEl = text.inputEl;
            if (key === "remoteBaseDir") {
                this.remoteBaseDirInputEl = text.inputEl;
            } else if (key === "url") {
                this.urlInputEl = text.inputEl;
            } else if (key === "username") {
                this.usernameInputEl = text.inputEl;
            }
            applyMobileLowercaseInputAttributes(
                text.inputEl,
                options.isUrl === true
            );
            if (blurListener !== null) {
                text.inputEl.addEventListener("blur", blurListener);
            }
            options.configureText(text);
            return text
                .setValue(this.pluginInstance.settings[key])
                .onChange(async (value: string): Promise<void> => {
                    let pendingSave: Promise<void> = Promise.resolve();
                    this.draftFromInputKey = key;
                    this.setDraftValue(key, value);
                    try {
                        pendingSave = this.setControlValue(key, value);
                    } catch (err: unknown) {
                        log.error(`Failed to update setting "${key}":`, err);
                        return;
                    } finally {
                        if (this.draftFromInputKey === key) {
                            this.draftFromInputKey = null;
                        }
                    }
                    try {
                        await pendingSave;
                    } catch (err: unknown) {
                        log.error(`Failed to save setting "${key}":`, err);
                    }
                });
        });

        return (): void => {
            if (inputEl !== null) {
                if (blurListener !== null) {
                    inputEl.removeEventListener("blur", blurListener);
                }
                if (
                    key === "remoteBaseDir" &&
                    this.remoteBaseDirInputEl === inputEl
                ) {
                    this.remoteBaseDirInputEl = null;
                } else if (key === "url" && this.urlInputEl === inputEl) {
                    this.urlInputEl = null;
                } else if (
                    key === "username" &&
                    this.usernameInputEl === inputEl
                ) {
                    this.usernameInputEl = null;
                }
            }
            this.setDraftValue(key, null);
        };
    }

    private attachUsernameControl(setting: Setting): () => void {
        return this.attachTextSettingControl(setting, "username", {
            configureText: (text: TextComponent): void => {
                text.setPlaceholder("Enter username");
            }
        });
    }

    public getControlValue(key: string): unknown {
        if (!isSettingsKey(key)) {
            return undefined;
        }
        return this.pluginInstance.settings[key];
    }

    public getSettingDefinitions(): SettingDefinitionItem[] {
        const signInItems: SettingDefinitionRender[] =
            this.supportsLoginFlowV2()
                ? [
                      {
                          desc: "Authenticate in your browser to create and store a Nextcloud app password automatically.",
                          name: "Sign in with Nextcloud",
                          render: (setting: Setting): (() => void) =>
                              this.attachSignInButton(setting)
                      }
                  ]
                : [];
        const definitions: SettingDefinitionItem<keyof VaultDavSettings>[] = [
            {
                items: [
                    {
                        desc: "Nextcloud host or WebDAV URL (uses https:// if omitted; only http:// and https:// allowed).",
                        name: "Server URL",
                        render: (setting: Setting): (() => void) =>
                            this.attachServerUrlControl(setting)
                    },
                    ...signInItems,
                    {
                        desc: "Nextcloud account username.",
                        name: "Username",
                        render: (setting: Setting): (() => void) =>
                            this.attachUsernameControl(setting)
                    },
                    {
                        control: {
                            defaultValue: DEFAULT_SETTINGS.appPasswordSecret,
                            key: "appPasswordSecret",
                            type: "secret"
                        },
                        desc: "Select or create a secret for your Nextcloud app password.",
                        name: "App password"
                    },
                    {
                        desc: "Target remote folder path inside the Nextcloud user files root.",
                        name: "Remote base directory",
                        render: (setting: Setting): (() => void) =>
                            this.attachRemoteBaseDirControl(setting)
                    },
                    {
                        desc: "Full WebDAV endpoint constructed from server URL, username, and remote base directory.",
                        name: "Resolved WebDAV URL",
                        render: (setting: Setting): (() => void) =>
                            this.attachResolvedUrlPreview(setting)
                    }
                ],
                type: "group"
            },
            {
                items: [
                    {
                        control: {
                            defaultValue: DEFAULT_SETTINGS.syncInterval,
                            key: "syncInterval",
                            max: MAX_SYNC_INTERVAL_MINUTES,
                            min: 0,
                            placeholder: "0",
                            step: 1,
                            type: "number"
                        },
                        desc: "Automatic synchronization interval in minutes (0 to disable).",
                        name: "Sync interval"
                    },
                    {
                        control: {
                            defaultValue: DEFAULT_SETTINGS.enableRealtimeSync,
                            key: "enableRealtimeSync",
                            type: "toggle"
                        },
                        desc: "Automatically sync local file changes shortly after editing (disabled by default).",
                        name: "Real-time sync"
                    },
                    {
                        control: {
                            defaultValue:
                                DEFAULT_SETTINGS.realtimeDebounceSeconds,
                            disabled: (): boolean =>
                                !this.pluginInstance.settings.enableRealtimeSync,
                            key: "realtimeDebounceSeconds",
                            max: MAX_REALTIME_DEBOUNCE_SECONDS,
                            min: MIN_REALTIME_DEBOUNCE_SECONDS,
                            placeholder: "5",
                            step: 1,
                            type: "number"
                        },
                        desc: "Seconds to wait after the last local edit before syncing changes (1 to 300).",
                        name: "Real-time debounce delay"
                    },
                    {
                        control: {
                            defaultValue: DEFAULT_SETTINGS.syncOnStartup,
                            key: "syncOnStartup",
                            type: "toggle"
                        },
                        desc: "Run an automatic sync shortly after opening the vault (disabled by default).",
                        name: "Sync on startup"
                    },
                    {
                        control: {
                            defaultValue:
                                DEFAULT_SETTINGS.startupSyncDelaySeconds,
                            disabled: (): boolean =>
                                !this.pluginInstance.settings.syncOnStartup,
                            key: "startupSyncDelaySeconds",
                            max: MAX_STARTUP_SYNC_DELAY_SECONDS,
                            min: MIN_STARTUP_SYNC_DELAY_SECONDS,
                            placeholder: "5",
                            step: 1,
                            type: "number"
                        },
                        desc: "Seconds to wait after vault layout loads before running startup sync (0 to 300).",
                        name: "Startup sync delay"
                    },
                    {
                        control: {
                            defaultValue: DEFAULT_SETTINGS.syncOnResume,
                            key: "syncOnResume",
                            type: "toggle"
                        },
                        desc: "Run an automatic sync when returning to the app after the cooldown elapses (disabled by default).",
                        name: "Sync on app resume"
                    },
                    {
                        control: {
                            defaultValue:
                                DEFAULT_SETTINGS.resumeSyncCooldownSeconds,
                            disabled: (): boolean =>
                                !this.pluginInstance.settings.syncOnResume,
                            key: "resumeSyncCooldownSeconds",
                            max: MAX_RESUME_SYNC_COOLDOWN_SECONDS,
                            min: MIN_RESUME_SYNC_COOLDOWN_SECONDS,
                            placeholder: "60",
                            step: 1,
                            type: "number"
                        },
                        desc: "Minimum seconds between the previous sync and a resume-triggered sync (15 to 3600).",
                        name: "Resume sync cooldown"
                    },
                    {
                        control: {
                            defaultValue: DEFAULT_SETTINGS.syncOnReconnect,
                            key: "syncOnReconnect",
                            type: "toggle"
                        },
                        desc: "Run an automatic sync shortly after the device regains network connectivity (disabled by default).",
                        name: "Sync when back online"
                    },
                    {
                        control: {
                            defaultValue: DEFAULT_SETTINGS.conflictStrategy,
                            key: "conflictStrategy",
                            options: {
                                interactive: "Ask me (visual diff)",
                                keep_both: "Keep both (create conflict copy)",
                                newest_wins: "Newest wins"
                            },
                            type: "dropdown"
                        },
                        desc: "Resolution mode for concurrent edits (keep both, newest wins, or visual diff).",
                        name: "Conflict strategy"
                    }
                ],
                type: "group"
            },
            {
                items: [
                    {
                        desc: "Verify Nextcloud WebDAV credentials and remote directory access.",
                        name: "Test connection",
                        render: (setting: Setting): (() => void) =>
                            this.attachTestConnectionButton(setting)
                    }
                ],
                type: "group"
            },
            {
                heading: "Advanced sync",
                items: [
                    {
                        control: {
                            defaultValue: DEFAULT_SETTINGS.syncDirection,
                            key: "syncDirection",
                            options: {
                                bidirectional: "Bidirectional (default)",
                                download_only: "Download only (mirror remote)",
                                upload_only: "Upload only (push local)"
                            },
                            type: "dropdown"
                        },
                        desc: "Choose whether this device syncs both ways, downloads remote changes only, or uploads local changes only.",
                        name: "Sync direction"
                    },
                    {
                        control: {
                            defaultValue: DEFAULT_SETTINGS.chunkingThresholdMB,
                            key: "chunkingThresholdMB",
                            max: MAX_CHUNKING_THRESHOLD_MB,
                            min: 1,
                            placeholder: "90",
                            step: 1,
                            type: "number"
                        },
                        desc: "Minimum file size in MB before switching to Nextcloud chunked uploads.",
                        name: "Chunking threshold"
                    },
                    {
                        control: {
                            defaultValue: DEFAULT_SETTINGS.chunkSizeMB,
                            key: "chunkSizeMB",
                            max: MAX_CHUNK_SIZE_MB,
                            min: 1,
                            placeholder: "10",
                            step: 1,
                            type: "number"
                        },
                        desc: "Target chunk size in MB for chunked uploads and parallel range downloads.",
                        name: "Chunk size"
                    },
                    {
                        control: {
                            defaultValue: DEFAULT_SETTINGS.syncLogRetentionDays,
                            key: "syncLogRetentionDays",
                            max: MAX_SYNC_LOG_RETENTION_DAYS,
                            min: MIN_SYNC_LOG_RETENTION_DAYS,
                            placeholder: "30",
                            step: 1,
                            type: "number"
                        },
                        desc: "Days to retain local sync history (1 to 365).",
                        name: "Sync log retention"
                    },
                    {
                        control: {
                            defaultValue: DEFAULT_SETTINGS.ignorePatterns,
                            key: "ignorePatterns",
                            placeholder: "Assets/**\n*.pdf",
                            rows: 4,
                            type: "textarea"
                        },
                        desc: "Newline-separated glob patterns or folder paths to exclude from synchronization (for example, assets/** or *.pdf).",
                        name: "Ignore patterns"
                    },
                    {
                        control: {
                            defaultValue: DEFAULT_SETTINGS.maxFileSizeMB,
                            key: "maxFileSizeMB",
                            max: MAX_USER_FILE_SIZE_MB,
                            min: 0,
                            placeholder: "0",
                            step: 1,
                            type: "number"
                        },
                        desc: "Skip syncing files larger than this size in MB on this device (0 for no limit).",
                        name: "Maximum file size"
                    },
                    {
                        control: {
                            defaultValue:
                                DEFAULT_SETTINGS.massDeleteFileThreshold,
                            key: "massDeleteFileThreshold",
                            max: MAX_MASS_DELETE_FILE_THRESHOLD,
                            min: 0,
                            placeholder: "50",
                            step: 1,
                            type: "number"
                        },
                        desc: "Warn before deleting at least this many files in a single sync (0 to disable).",
                        name: "Mass deletion file threshold"
                    },
                    {
                        control: {
                            defaultValue:
                                DEFAULT_SETTINGS.massDeletePercentThreshold,
                            key: "massDeletePercentThreshold",
                            max: MAX_MASS_DELETE_PERCENT_THRESHOLD,
                            min: 0,
                            placeholder: "10",
                            step: 1,
                            type: "number"
                        },
                        desc: "Warn before deleting at least this percentage of tracked files in a single sync (0 to disable).",
                        name: "Mass deletion percentage threshold"
                    }
                ],
                type: "group"
            },
            {
                heading: "Mobile and network",
                items: [
                    {
                        control: {
                            defaultValue: DEFAULT_SETTINGS.syncOnlyOnWifi,
                            key: "syncOnlyOnWifi",
                            type: "toggle"
                        },
                        desc: "Skip automatic background and real-time sync when connected to a cellular, metered, or data-saver network.",
                        name: "Pause auto-sync on cellular or metered networks"
                    },
                    {
                        control: {
                            defaultValue:
                                DEFAULT_SETTINGS.pauseAutoSyncOnLowBattery,
                            key: "pauseAutoSyncOnLowBattery",
                            type: "toggle"
                        },
                        desc: "Skip automatic background and real-time sync when the device is discharging at or below 15% battery or data saver is active.",
                        name: "Pause auto-sync on low battery"
                    }
                ],
                type: "group"
            },
            {
                heading: "Configuration sync",
                items: [
                    {
                        control: {
                            defaultValue: DEFAULT_SETTINGS.syncConfigAppearance,
                            key: "syncConfigAppearance",
                            type: "toggle"
                        },
                        desc: "Sync appearance.json, themes, and snippets across devices (disabled by default; credentials, workspaces, and plugin data remain permanently excluded).",
                        name: "Sync appearance and snippets"
                    },
                    {
                        control: {
                            defaultValue:
                                DEFAULT_SETTINGS.syncConfigCoreSettings,
                            key: "syncConfigCoreSettings",
                            type: "toggle"
                        },
                        desc: "Sync app.json, core-plugins.json, and hotkeys.json across devices (disabled by default; credentials, workspaces, and plugin data remain permanently excluded).",
                        name: "Sync core settings and hotkeys"
                    },
                    {
                        control: {
                            defaultValue: DEFAULT_SETTINGS.syncConfigPluginList,
                            key: "syncConfigPluginList",
                            type: "toggle"
                        },
                        desc: "Sync community-plugins.json (enabled plugin list only; disabled by default; plugin files, plugin data, credentials, and workspaces remain permanently excluded).",
                        name: "Sync community plugin list"
                    }
                ],
                type: "group"
            }
        ];

        return definitions;
    }

    public hide(): void {
        super.hide();
        if (this.browseFoldersCleanup !== null) {
            const cleanup: () => void = this.browseFoldersCleanup;
            this.browseFoldersCleanup = null;
            cleanup();
        }
        if (this.signInCleanup !== null) {
            const cleanup: () => void = this.signInCleanup;
            this.signInCleanup = null;
            cleanup();
        }
        if (this.testConnectionCleanup !== null) {
            const cleanup: () => void = this.testConnectionCleanup;
            this.testConnectionCleanup = null;
            cleanup();
        }
        this.draftFromInputKey = null;
        this.draftRemoteBaseDir = null;
        this.draftUrl = null;
        this.draftUsername = null;
        this.remoteBaseDirInputEl = null;
        this.resolvedUrlEl = null;
        this.urlInputEl = null;
        this.usernameInputEl = null;
    }

    private refreshResolvedUrlPreview(): void {
        if (this.resolvedUrlEl === null) {
            return;
        }
        const preview: WebDavUrlPreview = resolveWebDavUrlPreview(
            this.draftUrl ?? this.pluginInstance.settings.url,
            this.draftUsername ?? this.pluginInstance.settings.username,
            this.draftRemoteBaseDir ??
                this.pluginInstance.settings.remoteBaseDir,
            this.app.vault.getName(),
            this.app.vault.configDir,
            this.pluginInstance.settings.serverTarget
        );
        this.resolvedUrlEl.textContent = preview.text;
        this.resolvedUrlEl.classList.toggle("is-error", preview.isError);
        this.resolvedUrlEl.classList.toggle(
            "is-placeholder",
            !preview.isReady && !preview.isError
        );
    }

    public async setControlValue(key: string, value: unknown): Promise<void> {
        let shouldRefreshPreview: boolean = false;
        let shouldUpdateDefinitions: boolean = false;
        switch (key) {
            case "appPasswordSecret":
                this.pluginInstance.settings.appPasswordSecret =
                    sanitizeSecretId(value);
                break;
            case "chunkSizeMB":
                this.pluginInstance.settings.chunkSizeMB = sanitizeChunkSizeMB(
                    parseNumericInput(value)
                );
                break;
            case "chunkingThresholdMB":
                this.pluginInstance.settings.chunkingThresholdMB =
                    sanitizeChunkingThresholdMB(parseNumericInput(value));
                break;
            case "conflictStrategy":
                this.pluginInstance.settings.conflictStrategy =
                    sanitizeConflictStrategy(value);
                break;
            case "enableRealtimeSync":
                this.pluginInstance.settings.enableRealtimeSync =
                    sanitizeEnableRealtimeSync(value);
                if (typeof this.refreshDomState === "function") {
                    this.refreshDomState();
                }
                break;
            case "ignorePatterns":
                this.pluginInstance.settings.ignorePatterns =
                    sanitizeIgnorePatterns(value);
                break;
            case "massDeleteFileThreshold":
                this.pluginInstance.settings.massDeleteFileThreshold =
                    sanitizeMassDeleteFileThreshold(parseNumericInput(value));
                break;
            case "massDeletePercentThreshold":
                this.pluginInstance.settings.massDeletePercentThreshold =
                    sanitizeMassDeletePercentThreshold(
                        parseNumericInput(value)
                    );
                break;
            case "maxFileSizeMB":
                this.pluginInstance.settings.maxFileSizeMB =
                    sanitizeMaxFileSizeMB(parseNumericInput(value));
                break;
            case "pauseAutoSyncOnLowBattery":
                this.pluginInstance.settings.pauseAutoSyncOnLowBattery =
                    sanitizePauseAutoSyncOnLowBattery(value);
                break;
            case "realtimeDebounceSeconds":
                this.pluginInstance.settings.realtimeDebounceSeconds =
                    sanitizeRealtimeDebounceSeconds(parseNumericInput(value));
                break;
            case "remoteBaseDir":
                this.pluginInstance.settings.remoteBaseDir =
                    sanitizeRemoteBaseDir(
                        typeof value === "string" ? value : "",
                        this.app.vault.configDir
                    );
                if (this.draftFromInputKey !== "remoteBaseDir") {
                    this.draftRemoteBaseDir = null;
                }
                shouldRefreshPreview = true;
                break;
            case "resumeSyncCooldownSeconds":
                this.pluginInstance.settings.resumeSyncCooldownSeconds =
                    sanitizeResumeSyncCooldownSeconds(parseNumericInput(value));
                break;
            case "serverTarget":
                this.pluginInstance.settings.serverTarget =
                    sanitizeServerTarget(value);
                if (!this.supportsLoginFlowV2()) {
                    this.signInCleanup?.();
                    this.pluginInstance.cancelSignIn();
                }
                shouldRefreshPreview = true;
                shouldUpdateDefinitions = true;
                break;
            case "startupSyncDelaySeconds":
                this.pluginInstance.settings.startupSyncDelaySeconds =
                    sanitizeStartupSyncDelaySeconds(parseNumericInput(value));
                break;
            case "syncConfigAppearance":
                this.pluginInstance.settings.syncConfigAppearance =
                    sanitizeSyncConfigAppearance(value);
                break;
            case "syncConfigCoreSettings":
                this.pluginInstance.settings.syncConfigCoreSettings =
                    sanitizeSyncConfigCoreSettings(value);
                break;
            case "syncConfigPluginList":
                this.pluginInstance.settings.syncConfigPluginList =
                    sanitizeSyncConfigPluginList(value);
                break;
            case "syncDirection":
                this.pluginInstance.settings.syncDirection =
                    sanitizeSyncDirection(value);
                break;
            case "syncInterval":
                this.pluginInstance.settings.syncInterval =
                    sanitizeSyncInterval(parseNumericInput(value));
                break;
            case "syncLogRetentionDays":
                this.pluginInstance.settings.syncLogRetentionDays =
                    sanitizeSyncLogRetentionDays(parseNumericInput(value));
                break;
            case "syncOnlyOnWifi":
                this.pluginInstance.settings.syncOnlyOnWifi =
                    sanitizeSyncOnlyOnWifi(value);
                break;
            case "syncOnReconnect":
                this.pluginInstance.settings.syncOnReconnect =
                    sanitizeSyncOnReconnect(value);
                break;
            case "syncOnResume":
                this.pluginInstance.settings.syncOnResume =
                    sanitizeSyncOnResume(value);
                if (typeof this.refreshDomState === "function") {
                    this.refreshDomState();
                }
                break;
            case "syncOnStartup":
                this.pluginInstance.settings.syncOnStartup =
                    sanitizeSyncOnStartup(value);
                if (typeof this.refreshDomState === "function") {
                    this.refreshDomState();
                }
                break;
            case "url":
                this.pluginInstance.settings.url = sanitizeServerUrl(
                    typeof value === "string" ? value : ""
                );
                if (this.draftFromInputKey !== "url") {
                    this.draftUrl = null;
                }
                shouldRefreshPreview = true;
                break;
            case "username":
                this.pluginInstance.settings.username = sanitizeUsername(
                    typeof value === "string" ? value : ""
                );
                if (this.draftFromInputKey !== "username") {
                    this.draftUsername = null;
                }
                shouldRefreshPreview = true;
                break;
            default:
                return;
        }
        if (shouldRefreshPreview) {
            this.refreshResolvedUrlPreview();
        }
        if (shouldUpdateDefinitions && typeof this.update === "function") {
            this.update();
        }
        await this.pluginInstance.saveSettings();
    }

    private setDraftValue(key: DraftSettingKey, value: string | null): void {
        switch (key) {
            case "remoteBaseDir":
                this.draftRemoteBaseDir = value;
                return;
            case "url":
                this.draftUrl = value;
                return;
            case "username":
                this.draftUsername = value;
                return;
            default: {
                const exhaustive: never = key;
                return exhaustive;
            }
        }
    }

    private supportsLoginFlowV2(): boolean {
        return getWebDavTarget(this.pluginInstance.getActiveTargetId())
            .capabilities.supportsLoginFlowV2;
    }

    private syncSignInSuccessFields(): void {
        this.draftUrl = null;
        this.draftUsername = null;
        if (this.urlInputEl !== null) {
            this.urlInputEl.value = this.pluginInstance.settings.url;
        }
        if (this.usernameInputEl !== null) {
            this.usernameInputEl.value = this.pluginInstance.settings.username;
        }
        this.refreshResolvedUrlPreview();
        if (typeof this.update === "function") {
            this.update();
        }
    }
}
