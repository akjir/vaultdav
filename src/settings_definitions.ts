import type {
    Setting,
    SettingDefinitionItem,
    SettingDefinitionRender
} from "obsidian";
import {
    DEFAULT_SETTINGS,
    MAX_CHUNKING_THRESHOLD_MB,
    MAX_CHUNK_SIZE_MB,
    MAX_CONCURRENCY,
    MAX_MASS_DELETE_FILE_THRESHOLD,
    MAX_MASS_DELETE_PERCENT_THRESHOLD,
    MAX_REALTIME_DEBOUNCE_SECONDS,
    MAX_REQUEST_TIMEOUT_SECONDS,
    MAX_RESUME_SYNC_COOLDOWN_SECONDS,
    MAX_STARTUP_SYNC_DELAY_SECONDS,
    MAX_SYNC_INTERVAL_MINUTES,
    MAX_SYNC_LOG_RETENTION_DAYS,
    MAX_USER_FILE_SIZE_MB,
    MIN_CONCURRENCY,
    MIN_REALTIME_DEBOUNCE_SECONDS,
    MIN_REQUEST_TIMEOUT_SECONDS,
    MIN_RESUME_SYNC_COOLDOWN_SECONDS,
    MIN_STARTUP_SYNC_DELAY_SECONDS,
    MIN_SYNC_LOG_RETENTION_DAYS,
    validateIntegerRange
} from "./settings_schema";
import type { VaultDavSettings } from "./types";

export interface SettingDefinitionsHost {
    attachForceFullScanButton: (setting: Setting) => () => void;
    attachOpenSyncLogButton: (setting: Setting) => () => void;
    attachPreviewSyncButton: (setting: Setting) => () => void;
    attachRemoteBaseDirControl: (setting: Setting) => () => void;
    attachResetSyncIndexButton: (setting: Setting) => () => void;
    attachResolvedUrlPreview: (setting: Setting) => () => void;
    attachServerUrlControl: (setting: Setting) => () => void;
    attachSignInButton: (setting: Setting) => () => void;
    attachTestConnectionButton: (setting: Setting) => () => void;
    attachUsernameControl: (setting: Setting) => () => void;
    getSettings: () => Readonly<VaultDavSettings>;
    supportsLoginFlowV2: () => boolean;
}

function createRangeValidator(
    min: number,
    max: number
): (value: number) => string | undefined {
    return (value: number): string | undefined =>
        validateIntegerRange(value, min, max);
}

export function buildSettingDefinitions(
    host: SettingDefinitionsHost
): SettingDefinitionItem[] {
    const signInItems: SettingDefinitionRender[] = host.supportsLoginFlowV2()
        ? [
              {
                  desc: "Authenticate in your browser to create and store a Nextcloud app password automatically.",
                  name: "Sign in with Nextcloud",
                  render: (setting: Setting): (() => void) =>
                      host.attachSignInButton(setting)
              }
          ]
        : [];
    const definitions: SettingDefinitionItem<keyof VaultDavSettings>[] = [
        {
            heading: "Connection",
            items: [
                {
                    desc: "Nextcloud host or WebDAV URL (uses https:// if omitted; only http:// and https:// allowed).",
                    name: "Server URL",
                    render: (setting: Setting): (() => void) =>
                        host.attachServerUrlControl(setting)
                },
                ...signInItems,
                {
                    desc: "Nextcloud account username.",
                    name: "Username",
                    render: (setting: Setting): (() => void) =>
                        host.attachUsernameControl(setting)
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
                        host.attachRemoteBaseDirControl(setting)
                },
                {
                    desc: "Full WebDAV endpoint constructed from server URL, username, and remote base directory.",
                    name: "Resolved WebDAV URL",
                    render: (setting: Setting): (() => void) =>
                        host.attachResolvedUrlPreview(setting)
                },
                {
                    desc: "Verify Nextcloud WebDAV credentials and remote directory access.",
                    name: "Test connection",
                    render: (setting: Setting): (() => void) =>
                        host.attachTestConnectionButton(setting)
                }
            ],
            type: "group"
        },
        {
            heading: "Sync behavior",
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
            heading: "Automatic sync",
            items: [
                {
                    control: {
                        defaultValue: DEFAULT_SETTINGS.syncInterval,
                        key: "syncInterval",
                        max: MAX_SYNC_INTERVAL_MINUTES,
                        min: 0,
                        placeholder: "0",
                        step: 1,
                        type: "number",
                        validate: createRangeValidator(
                            0,
                            MAX_SYNC_INTERVAL_MINUTES
                        )
                    },
                    desc: "Automatic synchronization interval in minutes (0 to disable).",
                    name: "Sync interval"
                },
                {
                    aliases: ["debounce", "real-time debounce delay"],
                    control: {
                        defaultValue: DEFAULT_SETTINGS.enableRealtimeSync,
                        key: "enableRealtimeSync",
                        type: "toggle"
                    },
                    desc: "Automatically sync local file changes shortly after editing (disabled by default; paused in download-only mode).",
                    name: "Real-time sync"
                },
                {
                    control: {
                        defaultValue: DEFAULT_SETTINGS.realtimeDebounceSeconds,
                        disabled: (): boolean => {
                            const settings: Readonly<VaultDavSettings> =
                                host.getSettings();
                            return (
                                !settings.enableRealtimeSync ||
                                settings.syncDirection === "download_only"
                            );
                        },
                        key: "realtimeDebounceSeconds",
                        max: MAX_REALTIME_DEBOUNCE_SECONDS,
                        min: MIN_REALTIME_DEBOUNCE_SECONDS,
                        placeholder: "5",
                        step: 1,
                        type: "number",
                        validate: createRangeValidator(
                            MIN_REALTIME_DEBOUNCE_SECONDS,
                            MAX_REALTIME_DEBOUNCE_SECONDS
                        )
                    },
                    desc: "Seconds to wait after the last local edit before syncing changes (1 to 300).",
                    name: "Real-time debounce delay",
                    visible: (): boolean =>
                        host.getSettings().enableRealtimeSync
                },
                {
                    aliases: ["delay", "startup sync delay"],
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
                        defaultValue: DEFAULT_SETTINGS.startupSyncDelaySeconds,
                        disabled: (): boolean =>
                            !host.getSettings().syncOnStartup,
                        key: "startupSyncDelaySeconds",
                        max: MAX_STARTUP_SYNC_DELAY_SECONDS,
                        min: MIN_STARTUP_SYNC_DELAY_SECONDS,
                        placeholder: "5",
                        step: 1,
                        type: "number",
                        validate: createRangeValidator(
                            MIN_STARTUP_SYNC_DELAY_SECONDS,
                            MAX_STARTUP_SYNC_DELAY_SECONDS
                        )
                    },
                    desc: "Seconds to wait after vault layout loads before running startup sync (0 to 300).",
                    name: "Startup sync delay",
                    visible: (): boolean => host.getSettings().syncOnStartup
                },
                {
                    aliases: ["cooldown", "resume sync cooldown"],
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
                            !host.getSettings().syncOnResume,
                        key: "resumeSyncCooldownSeconds",
                        max: MAX_RESUME_SYNC_COOLDOWN_SECONDS,
                        min: MIN_RESUME_SYNC_COOLDOWN_SECONDS,
                        placeholder: "60",
                        step: 1,
                        type: "number",
                        validate: createRangeValidator(
                            MIN_RESUME_SYNC_COOLDOWN_SECONDS,
                            MAX_RESUME_SYNC_COOLDOWN_SECONDS
                        )
                    },
                    desc: "Minimum seconds between the previous sync and a resume-triggered sync (15 to 3600).",
                    name: "Resume sync cooldown",
                    visible: (): boolean => host.getSettings().syncOnResume
                },
                {
                    control: {
                        defaultValue: DEFAULT_SETTINGS.syncOnReconnect,
                        key: "syncOnReconnect",
                        type: "toggle"
                    },
                    desc: "Run an automatic sync shortly after the device regains network connectivity (disabled by default).",
                    name: "Sync when back online"
                }
            ],
            type: "group"
        },
        {
            heading: "Network and battery",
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
            heading: "Selective sync",
            items: [
                {
                    control: {
                        defaultValue: DEFAULT_SETTINGS.ignorePatterns,
                        key: "ignorePatterns",
                        placeholder: "Assets/**\n*.pdf",
                        rows: 4,
                        type: "textarea"
                    },
                    desc: "Newline-separated glob patterns or folder paths to exclude from synchronization on this device (for example, assets/** or *.pdf; also reads an optional vault-root .vaultdavignore file).",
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
                        type: "number",
                        validate: createRangeValidator(0, MAX_USER_FILE_SIZE_MB)
                    },
                    desc: "Skip syncing files larger than this size in MB on this device (0 for no limit).",
                    name: "Maximum file size"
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
                        defaultValue: DEFAULT_SETTINGS.syncConfigCoreSettings,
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
        },
        {
            heading: "Deletion protection",
            items: [
                {
                    control: {
                        defaultValue: DEFAULT_SETTINGS.massDeleteFileThreshold,
                        key: "massDeleteFileThreshold",
                        max: MAX_MASS_DELETE_FILE_THRESHOLD,
                        min: 0,
                        placeholder: "50",
                        step: 1,
                        type: "number",
                        validate: createRangeValidator(
                            0,
                            MAX_MASS_DELETE_FILE_THRESHOLD
                        )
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
                        type: "number",
                        validate: createRangeValidator(
                            0,
                            MAX_MASS_DELETE_PERCENT_THRESHOLD
                        )
                    },
                    desc: "Warn before deleting at least this percentage of tracked files in a single sync (0 to disable).",
                    name: "Mass deletion percentage threshold"
                }
            ],
            type: "group"
        },
        {
            heading: "Transfers and history",
            items: [
                {
                    control: {
                        defaultValue: DEFAULT_SETTINGS.maxConcurrency,
                        key: "maxConcurrency",
                        max: MAX_CONCURRENCY,
                        min: MIN_CONCURRENCY,
                        placeholder: "4",
                        step: 1,
                        type: "number",
                        validate: createRangeValidator(
                            MIN_CONCURRENCY,
                            MAX_CONCURRENCY
                        )
                    },
                    desc: "Maximum parallel WebDAV requests for remote scans and file transfers (1 to 5).",
                    name: "Parallel requests"
                },
                {
                    control: {
                        defaultValue: DEFAULT_SETTINGS.requestTimeoutSeconds,
                        key: "requestTimeoutSeconds",
                        max: MAX_REQUEST_TIMEOUT_SECONDS,
                        min: MIN_REQUEST_TIMEOUT_SECONDS,
                        placeholder: "30",
                        step: 1,
                        type: "number",
                        validate: createRangeValidator(
                            MIN_REQUEST_TIMEOUT_SECONDS,
                            MAX_REQUEST_TIMEOUT_SECONDS
                        )
                    },
                    desc: "Timeout in seconds for standard WebDAV requests (5 to 300; file transfers allow twice this limit).",
                    name: "Request timeout"
                },
                {
                    control: {
                        defaultValue: DEFAULT_SETTINGS.chunkingThresholdMB,
                        key: "chunkingThresholdMB",
                        max: MAX_CHUNKING_THRESHOLD_MB,
                        min: 1,
                        placeholder: "90",
                        step: 1,
                        type: "number",
                        validate: createRangeValidator(
                            1,
                            MAX_CHUNKING_THRESHOLD_MB
                        )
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
                        type: "number",
                        validate: createRangeValidator(1, MAX_CHUNK_SIZE_MB)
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
                        type: "number",
                        validate: createRangeValidator(
                            MIN_SYNC_LOG_RETENTION_DAYS,
                            MAX_SYNC_LOG_RETENTION_DAYS
                        )
                    },
                    desc: "Days to retain local sync history (1 to 365).",
                    name: "Sync log retention"
                }
            ],
            type: "group"
        },
        {
            heading: "Troubleshooting",
            items: [
                {
                    control: {
                        defaultValue: DEFAULT_SETTINGS.debugLogging,
                        key: "debugLogging",
                        type: "toggle"
                    },
                    desc: "Write redacted debug messages to the developer console to help diagnose sync issues (disabled by default).",
                    name: "Debug logging"
                },
                {
                    desc: "Open the sync log pane to inspect run history, warnings, and active conflicts.",
                    name: "Open sync log",
                    render: (setting: Setting): (() => void) =>
                        host.attachOpenSyncLogButton(setting)
                },
                {
                    desc: "Run a read-only dry-run scan to review planned uploads, downloads, renames, conflicts, and deletions.",
                    name: "Preview sync changes",
                    render: (setting: Setting): (() => void) =>
                        host.attachPreviewSyncButton(setting)
                },
                {
                    desc: "Run a manual sync that inspects every remote folder instead of reusing cached folder tags.",
                    name: "Force full remote scan",
                    render: (setting: Setting): (() => void) =>
                        host.attachForceFullScanButton(setting)
                },
                {
                    desc: "Clear the device-local sync index after confirmation without deleting vault or Nextcloud files.",
                    name: "Reset local sync index",
                    render: (setting: Setting): (() => void) =>
                        host.attachResetSyncIndexButton(setting)
                }
            ],
            type: "group"
        }
    ];

    return definitions;
}
