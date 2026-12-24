import type {
    App,
    PluginManifest,
    Setting as ObsidianSetting,
    SettingDefinitionGroup,
    SettingDefinitionItem,
    SettingDefinitionRender,
    SettingGroup as ObsidianSettingGroup
} from "obsidian";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { log } from "../src/log";
import VaultDavPlugin from "../src/main";
import {
    DEFAULT_CONCURRENCY,
    DEFAULT_REQUEST_TIMEOUT_SECONDS,
    DEFAULT_SETTINGS,
    hasEmbeddedUrlCredentials,
    MAX_CHUNK_SIZE_MB,
    MAX_CHUNKING_THRESHOLD_MB,
    MAX_CONCURRENCY,
    MAX_MASS_DELETE_FILE_THRESHOLD,
    MAX_MASS_DELETE_PERCENT_THRESHOLD,
    MAX_REALTIME_DEBOUNCE_SECONDS,
    MAX_REQUEST_TIMEOUT_SECONDS,
    MAX_RESUME_SYNC_COOLDOWN_SECONDS,
    MAX_SECRET_ID_LENGTH,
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
    resolveRemoteBaseDir,
    resolveWebDavUrlPreview,
    sanitizeConflictStrategy,
    sanitizeDebugLogging,
    sanitizeEnableRealtimeSync,
    sanitizeIgnorePatterns,
    sanitizeMassDeleteFileThreshold,
    sanitizeMassDeletePercentThreshold,
    sanitizeMaxConcurrency,
    sanitizeMaxFileSizeMB,
    sanitizePauseAutoSyncOnLowBattery,
    sanitizeRealtimeDebounceSeconds,
    sanitizeRequestTimeoutSeconds,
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
    sanitizeUsername,
    validateIntegerRange,
    VaultDavSettingTab
} from "../src/settings";
import {
    MAX_APP_PASSWORD_LENGTH,
    MAX_CHUNK_SIZE_MB as SCHEMA_MAX_CHUNK_SIZE_MB,
    MAX_CHUNKING_THRESHOLD_MB as SCHEMA_MAX_CHUNKING_THRESHOLD_MB,
    MAX_SERVER_URL_LENGTH,
    MAX_USERNAME_LENGTH,
    sanitizeAppPassword,
    sanitizeRemoteBaseDir
} from "../src/settings_schema";
import {
    SettingsStore,
    type StoredAppPasswordResult
} from "../src/settings_store";
import { MAX_IGNORE_FILE_BYTES } from "../src/utilities";
import {
    PluginSettingTab as MockPluginSettingTab,
    SecretStorage as MockSecretStorage,
    Setting as MockSetting,
    SettingGroup as MockSettingGroup
} from "./obsidian_mock";

interface RenderedDeclarativeTab {
    cleanups: Array<() => void>;
    groups: SettingDefinitionGroup[];
}

function createTestPlugin(
    configDir: string = ".obsidian"
): { app: App; plugin: VaultDavPlugin; secretStorage: MockSecretStorage } {
    const secretStorage: MockSecretStorage = new MockSecretStorage();
    const mockApp: App = {
        secretStorage,
        vault: {
            adapter: {
                exists: async (): Promise<boolean> => false,
                mkdir: async (): Promise<void> => undefined,
                read: async (): Promise<string> => "{}",
                write: async (): Promise<void> => undefined
            },
            configDir,
            getName: (): string => "MyVault"
        }
    } as unknown as App;

    const mockManifest: PluginManifest = {
        author: "Test",
        description: "Test",
        id: "vaultdav",
        isDesktopOnly: false,
        minAppVersion: "1.13.2",
        name: "VaultDAV",
        version: "0.1.0"
    };

    const plugin: VaultDavPlugin = new VaultDavPlugin(mockApp, mockManifest);
    return { app: mockApp, plugin, secretStorage };
}

function getSettingByName(name: string): MockSetting {
    const found: MockSetting | undefined = MockSetting.instances.find(
        (item: MockSetting): boolean => item.name === name
    );
    if (found === undefined) {
        throw new Error(`Expected setting "${name}" to be rendered`);
    }
    return found;
}

function renderDeclarativeTab(tab: VaultDavSettingTab): RenderedDeclarativeTab {
    const definitions: SettingDefinitionItem[] = tab.getSettingDefinitions();
    const groups: SettingDefinitionGroup[] =
        definitions as SettingDefinitionGroup[];
    const cleanups: Array<() => void> = [];
    const containerEl: HTMLElement = document.createElement("div");

    for (const group of groups) {
        const mockGroup: MockSettingGroup = new MockSettingGroup(containerEl);
        if (group.heading !== undefined) {
            mockGroup.setHeading(group.heading);
        }
        for (const item of group.items ?? []) {
            if ("render" in item && typeof item.render === "function") {
                const renderItem: SettingDefinitionRender = item;
                const mockSetting: MockSetting = new MockSetting(mockGroup.listEl);
                mockSetting.setName(renderItem.name);
                if (typeof renderItem.desc === "string") {
                    mockSetting.setDesc(renderItem.desc);
                }
                const cleanup = renderItem.render(
                    mockSetting as unknown as ObsidianSetting,
                    mockGroup as unknown as ObsidianSettingGroup
                );
                if (typeof cleanup === "function") {
                    cleanups.push(cleanup);
                }
            }
        }
    }

    return { cleanups, groups };
}

describe("VaultDavSettingTab and DEFAULT_SETTINGS", () => {
    beforeEach(() => {
        MockSetting.instances.length = 0;
        MockSettingGroup.instances.length = 0;
    });

    it("defines expected DEFAULT_SETTINGS keys without plaintext passwords and freezes the object against mutation", () => {
        expect(Object.keys(DEFAULT_SETTINGS).sort()).toEqual([
            "appPasswordSecret",
            "chunkSizeMB",
            "chunkingThresholdMB",
            "conflictStrategy",
            "debugLogging",
            "enableRealtimeSync",
            "ignorePatterns",
            "massDeleteFileThreshold",
            "massDeletePercentThreshold",
            "maxConcurrency",
            "maxFileSizeMB",
            "pauseAutoSyncOnLowBattery",
            "realtimeDebounceSeconds",
            "remoteBaseDir",
            "requestTimeoutSeconds",
            "resumeSyncCooldownSeconds",
            "serverTarget",
            "startupSyncDelaySeconds",
            "syncConfigAppearance",
            "syncConfigCoreSettings",
            "syncConfigPluginList",
            "syncDirection",
            "syncInterval",
            "syncLogRetentionDays",
            "syncOnReconnect",
            "syncOnResume",
            "syncOnStartup",
            "syncOnlyOnWifi",
            "url",
            "username"
        ]);
        expect(DEFAULT_SETTINGS).toEqual({
            appPasswordSecret: "",
            chunkSizeMB: 10,
            chunkingThresholdMB: 90,
            conflictStrategy: "keep_both",
            debugLogging: false,
            enableRealtimeSync: false,
            ignorePatterns: "",
            massDeleteFileThreshold: 50,
            massDeletePercentThreshold: 10,
            maxConcurrency: DEFAULT_CONCURRENCY,
            maxFileSizeMB: 0,
            pauseAutoSyncOnLowBattery: false,
            realtimeDebounceSeconds: 5,
            remoteBaseDir: "",
            requestTimeoutSeconds: DEFAULT_REQUEST_TIMEOUT_SECONDS,
            resumeSyncCooldownSeconds: 60,
            serverTarget: "nextcloud",
            startupSyncDelaySeconds: 5,
            syncConfigAppearance: false,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false,
            syncDirection: "bidirectional",
            syncInterval: 0,
            syncLogRetentionDays: 30,
            syncOnReconnect: false,
            syncOnResume: false,
            syncOnStartup: false,
            syncOnlyOnWifi: false,
            url: "",
            username: ""
        });
        expect("appPassword" in DEFAULT_SETTINGS).toBe(false);
        expect(Object.isFrozen(DEFAULT_SETTINGS)).toBe(true);
        expect(() => {
            (DEFAULT_SETTINGS as { chunkSizeMB: number }).chunkSizeMB = 9999;
        }).toThrow();
    });

    it("returns declarative SettingDefinitionItem groups with strict Obsidian Sentence case names, controls, and mobile input hygiene", () => {
        const { app, plugin } = createTestPlugin();
        const tab: VaultDavSettingTab = new VaultDavSettingTab(app, plugin);

        const { cleanups, groups } = renderDeclarativeTab(tab);
        expect(groups.length).toBe(9);
        expect(
            groups.map((group: SettingDefinitionGroup) => ({
                heading: group.heading ?? "",
                names: (group.items ?? []).map((item) => item.name),
                type: group.type
            }))
        ).toEqual([
            {
                heading: "Connection",
                names: [
                    "Server URL",
                    "Sign in with Nextcloud",
                    "Username",
                    "App password",
                    "Remote base directory",
                    "Resolved WebDAV URL",
                    "Test connection"
                ],
                type: "group"
            },
            {
                heading: "Sync behavior",
                names: ["Sync direction", "Conflict strategy"],
                type: "group"
            },
            {
                heading: "Automatic sync",
                names: [
                    "Sync interval",
                    "Real-time sync",
                    "Real-time debounce delay",
                    "Sync on startup",
                    "Startup sync delay",
                    "Sync on app resume",
                    "Resume sync cooldown",
                    "Sync when back online"
                ],
                type: "group"
            },
            {
                heading: "Network and battery",
                names: [
                    "Pause auto-sync on cellular or metered networks",
                    "Pause auto-sync on low battery"
                ],
                type: "group"
            },
            {
                heading: "Selective sync",
                names: ["Ignore patterns", "Maximum file size"],
                type: "group"
            },
            {
                heading: "Configuration sync",
                names: [
                    "Sync appearance and snippets",
                    "Sync core settings and hotkeys",
                    "Sync community plugin list"
                ],
                type: "group"
            },
            {
                heading: "Deletion protection",
                names: [
                    "Mass deletion file threshold",
                    "Mass deletion percentage threshold"
                ],
                type: "group"
            },
            {
                heading: "Transfers and history",
                names: [
                    "Parallel requests",
                    "Request timeout",
                    "Chunking threshold",
                    "Chunk size",
                    "Sync log retention"
                ],
                type: "group"
            },
            {
                heading: "Troubleshooting",
                names: [
                    "Debug logging",
                    "Open sync log",
                    "Preview sync changes",
                    "Force full remote scan",
                    "Reset local sync index"
                ],
                type: "group"
            }
        ]);

        const connectionItems = groups[0]?.items ?? [];
        const urlItem: SettingDefinitionRender | undefined =
            connectionItems[0] as SettingDefinitionRender | undefined;
        const signInItem: SettingDefinitionRender | undefined =
            connectionItems[1] as SettingDefinitionRender | undefined;
        const usernameItem: SettingDefinitionRender | undefined =
            connectionItems[2] as SettingDefinitionRender | undefined;
        const remoteDirItem: SettingDefinitionRender | undefined =
            connectionItems[4] as SettingDefinitionRender | undefined;
        const previewItem: SettingDefinitionRender | undefined =
            connectionItems[5] as SettingDefinitionRender | undefined;
        const testItem: SettingDefinitionRender | undefined =
            connectionItems[6] as SettingDefinitionRender | undefined;

        expect(urlItem?.name).toBe("Server URL");
        expect(urlItem?.desc).toBe(
            "Nextcloud host or WebDAV URL (uses https:// if omitted; only http:// and https:// allowed)."
        );
        expect(typeof urlItem?.render).toBe("function");

        expect(signInItem?.name).toBe("Sign in with Nextcloud");
        expect(signInItem?.desc).toBe(
            "Authenticate in your browser to create and store a Nextcloud app password automatically."
        );
        expect(typeof signInItem?.render).toBe("function");
        const signInSetting: MockSetting = getSettingByName(
            "Sign in with Nextcloud"
        );
        expect(signInSetting.buttonComponent?.buttonEl.textContent).toBe(
            "Sign in with Nextcloud"
        );
        expect(signInSetting.buttonComponent?.cta).toBe(false);
        expect(signInSetting.buttonComponent?.disabled).toBe(false);

        expect(usernameItem?.name).toBe("Username");
        expect(usernameItem?.desc).toBe("Nextcloud account username.");
        expect(typeof usernameItem?.render).toBe("function");

        expect(connectionItems[3]).toEqual({
            control: {
                defaultValue: "",
                key: "appPasswordSecret",
                type: "secret"
            },
            desc: "Select or create a secret for your Nextcloud app password.",
            name: "App password"
        });

        expect(remoteDirItem?.name).toBe("Remote base directory");
        expect(remoteDirItem?.desc).toBe(
            "Target remote folder path inside the Nextcloud user files root."
        );
        expect(typeof remoteDirItem?.render).toBe("function");

        expect(previewItem?.name).toBe("Resolved WebDAV URL");
        expect(previewItem?.desc).toBe(
            "Full WebDAV endpoint constructed from server URL, username, and remote base directory."
        );
        expect(typeof previewItem?.render).toBe("function");

        for (const label of ["Server URL", "Username", "Remote base directory"]) {
            const setting: MockSetting = getSettingByName(label);
            const inputEl: HTMLInputElement | undefined =
                setting.textComponent?.inputEl;
            expect(inputEl).toBeDefined();
            expect(inputEl?.autocapitalize).toBe("none");
            expect(inputEl?.getAttribute("autocapitalize")).toBe("none");
            expect(inputEl?.getAttribute("autocorrect")).toBe("off");
            expect(inputEl?.autocomplete).toBe("off");
            expect(inputEl?.spellcheck).toBe(false);
        }
        expect(
            getSettingByName("Server URL").textComponent?.inputEl.getAttribute(
                "inputmode"
            )
        ).toBe("url");
        expect(
            getSettingByName("Server URL").textComponent?.inputEl.placeholder
        ).toBe("https://cloud.example.com");
        expect(
            getSettingByName("Username").textComponent?.inputEl.placeholder
        ).toBe("Enter username");
        expect(
            getSettingByName("Remote base directory").textComponent?.inputEl
                .placeholder
        ).toBe("MyVault");

        const previewEl: HTMLElement | null = getSettingByName(
            "Resolved WebDAV URL"
        ).descEl.querySelector(".vaultdav-settings-endpoint-preview");
        expect(previewEl?.textContent).toBe(
            "Enter server URL and username to preview the WebDAV URL."
        );

        expect(testItem?.name).toBe("Test connection");
        expect(testItem?.desc).toBe(
            "Verify Nextcloud WebDAV credentials and remote directory access."
        );
        expect(
            getSettingByName("Test connection").buttonComponent?.buttonEl
                .textContent
        ).toBe("Test connection");

        const behaviorItems = groups[1]?.items ?? [];
        expect(behaviorItems[0]).toEqual({
            control: {
                defaultValue: "bidirectional",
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
        });
        expect(behaviorItems[1]).toEqual({
            control: {
                defaultValue: "keep_both",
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
        });

        const autoSyncItems = groups[2]?.items ?? [];
        expect(autoSyncItems[0]).toMatchObject({
            control: {
                defaultValue: 0,
                key: "syncInterval",
                max: MAX_SYNC_INTERVAL_MINUTES,
                min: 0,
                placeholder: "0",
                step: 1,
                type: "number"
            },
            desc: "Automatic synchronization interval in minutes (0 to disable).",
            name: "Sync interval"
        });
        expect(autoSyncItems[1]).toEqual({
            aliases: ["debounce", "real-time debounce delay"],
            control: {
                defaultValue: false,
                key: "enableRealtimeSync",
                type: "toggle"
            },
            desc: "Automatically sync local file changes shortly after editing (disabled by default; paused in download-only mode).",
            name: "Real-time sync"
        });
        const debounceItem = autoSyncItems[2] as
            | {
                  control?: {
                      defaultValue?: number;
                      disabled?: () => boolean;
                      key?: string;
                      max?: number;
                      min?: number;
                      placeholder?: string;
                      step?: number;
                      type?: string;
                      validate?: (value: number) => string | undefined;
                  };
                  desc?: string;
                  name?: string;
                  visible?: () => boolean;
              }
            | undefined;
        expect(debounceItem?.name).toBe("Real-time debounce delay");
        expect(debounceItem?.desc).toBe(
            "Seconds to wait after the last local edit before syncing changes (1 to 300)."
        );
        expect(debounceItem?.control?.key).toBe("realtimeDebounceSeconds");
        expect(debounceItem?.control?.type).toBe("number");
        expect(debounceItem?.control?.defaultValue).toBe(5);
        expect(debounceItem?.control?.min).toBe(MIN_REALTIME_DEBOUNCE_SECONDS);
        expect(debounceItem?.control?.max).toBe(MAX_REALTIME_DEBOUNCE_SECONDS);
        expect(debounceItem?.control?.placeholder).toBe("5");
        expect(debounceItem?.control?.step).toBe(1);
        expect(typeof debounceItem?.control?.disabled).toBe("function");
        expect(typeof debounceItem?.control?.validate).toBe("function");
        expect(typeof debounceItem?.visible).toBe("function");
        expect(debounceItem?.control?.disabled?.()).toBe(true);
        expect(debounceItem?.visible?.()).toBe(false);
        plugin.settings.enableRealtimeSync = true;
        expect(debounceItem?.control?.disabled?.()).toBe(false);
        expect(debounceItem?.visible?.()).toBe(true);
        plugin.settings.syncDirection = "download_only";
        expect(debounceItem?.control?.disabled?.()).toBe(true);
        expect(debounceItem?.visible?.()).toBe(true);
        plugin.settings.syncDirection = "bidirectional";
        plugin.settings.enableRealtimeSync = false;

        expect(autoSyncItems[3]).toEqual({
            aliases: ["delay", "startup sync delay"],
            control: {
                defaultValue: false,
                key: "syncOnStartup",
                type: "toggle"
            },
            desc: "Run an automatic sync shortly after opening the vault (disabled by default).",
            name: "Sync on startup"
        });
        const startupDelayItem = autoSyncItems[4] as
            | {
                  control?: {
                      defaultValue?: number;
                      disabled?: () => boolean;
                      key?: string;
                      max?: number;
                      min?: number;
                      placeholder?: string;
                      step?: number;
                      type?: string;
                      validate?: (value: number) => string | undefined;
                  };
                  desc?: string;
                  name?: string;
                  visible?: () => boolean;
              }
            | undefined;
        expect(startupDelayItem?.name).toBe("Startup sync delay");
        expect(startupDelayItem?.desc).toBe(
            "Seconds to wait after vault layout loads before running startup sync (0 to 300)."
        );
        expect(startupDelayItem?.control?.key).toBe("startupSyncDelaySeconds");
        expect(startupDelayItem?.control?.type).toBe("number");
        expect(startupDelayItem?.control?.defaultValue).toBe(5);
        expect(startupDelayItem?.control?.min).toBe(
            MIN_STARTUP_SYNC_DELAY_SECONDS
        );
        expect(startupDelayItem?.control?.max).toBe(
            MAX_STARTUP_SYNC_DELAY_SECONDS
        );
        expect(startupDelayItem?.control?.placeholder).toBe("5");
        expect(startupDelayItem?.control?.step).toBe(1);
        expect(typeof startupDelayItem?.control?.disabled).toBe("function");
        expect(typeof startupDelayItem?.control?.validate).toBe("function");
        expect(typeof startupDelayItem?.visible).toBe("function");
        expect(startupDelayItem?.control?.disabled?.()).toBe(true);
        expect(startupDelayItem?.visible?.()).toBe(false);
        plugin.settings.syncOnStartup = true;
        expect(startupDelayItem?.control?.disabled?.()).toBe(false);
        expect(startupDelayItem?.visible?.()).toBe(true);
        plugin.settings.syncOnStartup = false;

        expect(autoSyncItems[5]).toEqual({
            aliases: ["cooldown", "resume sync cooldown"],
            control: {
                defaultValue: false,
                key: "syncOnResume",
                type: "toggle"
            },
            desc: "Run an automatic sync when returning to the app after the cooldown elapses (disabled by default).",
            name: "Sync on app resume"
        });
        const resumeCooldownItem = autoSyncItems[6] as
            | {
                  control?: {
                      defaultValue?: number;
                      disabled?: () => boolean;
                      key?: string;
                      max?: number;
                      min?: number;
                      placeholder?: string;
                      step?: number;
                      type?: string;
                      validate?: (value: number) => string | undefined;
                  };
                  desc?: string;
                  name?: string;
                  visible?: () => boolean;
              }
            | undefined;
        expect(resumeCooldownItem?.name).toBe("Resume sync cooldown");
        expect(resumeCooldownItem?.desc).toBe(
            "Minimum seconds between the previous sync and a resume-triggered sync (15 to 3600)."
        );
        expect(resumeCooldownItem?.control?.key).toBe(
            "resumeSyncCooldownSeconds"
        );
        expect(resumeCooldownItem?.control?.type).toBe("number");
        expect(resumeCooldownItem?.control?.defaultValue).toBe(60);
        expect(resumeCooldownItem?.control?.min).toBe(
            MIN_RESUME_SYNC_COOLDOWN_SECONDS
        );
        expect(resumeCooldownItem?.control?.max).toBe(
            MAX_RESUME_SYNC_COOLDOWN_SECONDS
        );
        expect(resumeCooldownItem?.control?.placeholder).toBe("60");
        expect(resumeCooldownItem?.control?.step).toBe(1);
        expect(typeof resumeCooldownItem?.control?.disabled).toBe("function");
        expect(typeof resumeCooldownItem?.control?.validate).toBe("function");
        expect(typeof resumeCooldownItem?.visible).toBe("function");
        expect(resumeCooldownItem?.control?.disabled?.()).toBe(true);
        expect(resumeCooldownItem?.visible?.()).toBe(false);
        plugin.settings.syncOnResume = true;
        expect(resumeCooldownItem?.control?.disabled?.()).toBe(false);
        expect(resumeCooldownItem?.visible?.()).toBe(true);
        plugin.settings.syncOnResume = false;

        expect(autoSyncItems[7]).toEqual({
            control: {
                defaultValue: false,
                key: "syncOnReconnect",
                type: "toggle"
            },
            desc: "Run an automatic sync shortly after the device regains network connectivity (disabled by default).",
            name: "Sync when back online"
        });

        const networkBatteryItems = groups[3]?.items ?? [];
        expect(networkBatteryItems).toEqual([
            {
                control: {
                    defaultValue: false,
                    key: "syncOnlyOnWifi",
                    type: "toggle"
                },
                desc: "Skip automatic background and real-time sync when connected to a cellular, metered, or data-saver network.",
                name: "Pause auto-sync on cellular or metered networks"
            },
            {
                control: {
                    defaultValue: false,
                    key: "pauseAutoSyncOnLowBattery",
                    type: "toggle"
                },
                desc: "Skip automatic background and real-time sync when the device is discharging at or below 15% battery or data saver is active.",
                name: "Pause auto-sync on low battery"
            }
        ]);

        const selectiveSyncItems = groups[4]?.items ?? [];
        expect(selectiveSyncItems[0]).toEqual({
            control: {
                defaultValue: "",
                key: "ignorePatterns",
                placeholder: "Assets/**\n*.pdf",
                rows: 4,
                type: "textarea"
            },
            desc: "Newline-separated glob patterns or folder paths to exclude from synchronization on this device (for example, assets/** or *.pdf; also reads an optional vault-root .vaultdavignore file).",
            name: "Ignore patterns"
        });
        expect(selectiveSyncItems[1]).toMatchObject({
            control: {
                defaultValue: 0,
                key: "maxFileSizeMB",
                max: MAX_USER_FILE_SIZE_MB,
                min: 0,
                placeholder: "0",
                step: 1,
                type: "number"
            },
            desc: "Skip syncing files larger than this size in MB on this device (0 for no limit).",
            name: "Maximum file size"
        });

        const deletionProtectionItems = groups[6]?.items ?? [];
        expect(deletionProtectionItems[0]).toMatchObject({
            control: {
                defaultValue: 50,
                key: "massDeleteFileThreshold",
                max: MAX_MASS_DELETE_FILE_THRESHOLD,
                min: 0,
                placeholder: "50",
                step: 1,
                type: "number"
            },
            desc: "Warn before deleting at least this many files in a single sync (0 to disable).",
            name: "Mass deletion file threshold"
        });
        expect(deletionProtectionItems[1]).toMatchObject({
            control: {
                defaultValue: 10,
                key: "massDeletePercentThreshold",
                max: MAX_MASS_DELETE_PERCENT_THRESHOLD,
                min: 0,
                placeholder: "10",
                step: 1,
                type: "number"
            },
            desc: "Warn before deleting at least this percentage of tracked files in a single sync (0 to disable).",
            name: "Mass deletion percentage threshold"
        });

        const transfersHistoryItems = groups[7]?.items ?? [];
        expect(transfersHistoryItems[0]).toMatchObject({
            control: {
                defaultValue: DEFAULT_CONCURRENCY,
                key: "maxConcurrency",
                max: MAX_CONCURRENCY,
                min: MIN_CONCURRENCY,
                placeholder: "4",
                step: 1,
                type: "number"
            },
            desc: "Maximum parallel WebDAV requests for remote scans and file transfers (1 to 5).",
            name: "Parallel requests"
        });
        expect(transfersHistoryItems[1]).toMatchObject({
            control: {
                defaultValue: DEFAULT_REQUEST_TIMEOUT_SECONDS,
                key: "requestTimeoutSeconds",
                max: MAX_REQUEST_TIMEOUT_SECONDS,
                min: MIN_REQUEST_TIMEOUT_SECONDS,
                placeholder: "30",
                step: 1,
                type: "number"
            },
            desc: "Timeout in seconds for standard WebDAV requests (5 to 300; file transfers allow twice this limit).",
            name: "Request timeout"
        });
        expect(transfersHistoryItems[2]).toMatchObject({
            control: {
                defaultValue: 90,
                key: "chunkingThresholdMB",
                max: MAX_CHUNKING_THRESHOLD_MB,
                min: 1,
                placeholder: "90",
                step: 1,
                type: "number"
            },
            desc: "Minimum file size in MB before switching to Nextcloud chunked uploads.",
            name: "Chunking threshold"
        });
        expect(transfersHistoryItems[3]).toMatchObject({
            control: {
                defaultValue: 10,
                key: "chunkSizeMB",
                max: MAX_CHUNK_SIZE_MB,
                min: 1,
                placeholder: "10",
                step: 1,
                type: "number"
            },
            desc: "Target chunk size in MB for chunked uploads and parallel range downloads.",
            name: "Chunk size"
        });
        expect(transfersHistoryItems[4]).toMatchObject({
            control: {
                defaultValue: 30,
                key: "syncLogRetentionDays",
                max: MAX_SYNC_LOG_RETENTION_DAYS,
                min: MIN_SYNC_LOG_RETENTION_DAYS,
                placeholder: "30",
                step: 1,
                type: "number"
            },
            desc: "Days to retain local sync history (1 to 365).",
            name: "Sync log retention"
        });

        const troubleshootingItems = groups[8]?.items ?? [];
        expect(troubleshootingItems[0]).toEqual({
            control: {
                defaultValue: false,
                key: "debugLogging",
                type: "toggle"
            },
            desc: "Write redacted debug messages to the developer console to help diagnose sync issues (disabled by default).",
            name: "Debug logging"
        });
        expect(
            getSettingByName("Open sync log").buttonComponent?.buttonEl
                .textContent
        ).toBe("Open sync log");
        expect(
            getSettingByName("Preview sync changes").buttonComponent?.buttonEl
                .textContent
        ).toBe("Preview changes");
        expect(
            getSettingByName("Force full remote scan").buttonComponent?.buttonEl
                .textContent
        ).toBe("Run full scan");
        const resetIndexSetting: MockSetting = getSettingByName(
            "Reset local sync index"
        );
        expect(resetIndexSetting.buttonComponent?.buttonEl.textContent).toBe(
            "Reset index"
        );
        expect(resetIndexSetting.buttonComponent?.destructive).toBe(true);
        expect(resetIndexSetting.buttonComponent?.warning).toBe(false);

        expect(cleanups.length).toBe(10);
        for (const cleanup of cleanups) {
            cleanup();
        }
    });

    it("normalizes and persists setting changes across rendered controls and getControlValue/setControlValue", async () => {
        const { app, plugin } = createTestPlugin("custom-config");
        const saveSpy = vi
            .spyOn(plugin, "saveSettings")
            .mockResolvedValue(undefined);
        const tab: VaultDavSettingTab = new VaultDavSettingTab(app, plugin);

        renderDeclarativeTab(tab);

        expect(tab.getControlValue("url")).toBe("");
        expect(tab.getControlValue("username")).toBe("");
        expect(tab.getControlValue("appPasswordSecret")).toBe("");
        expect(tab.getControlValue("remoteBaseDir")).toBe("");
        expect(tab.getControlValue("syncInterval")).toBe(0);
        expect(tab.getControlValue("conflictStrategy")).toBe("keep_both");
        expect(tab.getControlValue("chunkingThresholdMB")).toBe(90);
        expect(tab.getControlValue("chunkSizeMB")).toBe(10);
        expect(tab.getControlValue("syncLogRetentionDays")).toBe(30);
        expect(tab.getControlValue("unknown")).toBeUndefined();
        expect(tab.getControlValue("__proto__")).toBeUndefined();
        expect(tab.getControlValue("constructor")).toBeUndefined();

        await getSettingByName("Server URL").textOnChange?.(
            "  https://nc.example.com/  "
        );
        expect(tab.getControlValue("url")).toBe("https://nc.example.com/");

        await getSettingByName("Username").textOnChange?.("  alice  ");
        expect(tab.getControlValue("username")).toBe("alice");

        await tab.setControlValue(
            "appPasswordSecret",
            "  vaultdav-app-password  "
        );
        expect(tab.getControlValue("appPasswordSecret")).toBe(
            "vaultdav-app-password"
        );
        await tab.setControlValue("appPasswordSecret", null);
        expect(tab.getControlValue("appPasswordSecret")).toBe("");

        await getSettingByName("Remote base directory").textOnChange?.(
            "  /Notes//Subfolder/  "
        );
        expect(tab.getControlValue("remoteBaseDir")).toBe("Notes/Subfolder");

        await tab.setControlValue("syncInterval", "15");
        expect(tab.getControlValue("syncInterval")).toBe(15);
        await tab.setControlValue("syncInterval", 15.9);
        expect(tab.getControlValue("syncInterval")).toBe(15);
        await tab.setControlValue("syncInterval", "15abc");
        expect(tab.getControlValue("syncInterval")).toBe(0);
        await tab.setControlValue("syncInterval", "-5");
        expect(tab.getControlValue("syncInterval")).toBe(0);
        await tab.setControlValue("syncInterval", "   ");
        expect(tab.getControlValue("syncInterval")).toBe(0);
        await tab.setControlValue("syncInterval", Number.NaN);
        expect(tab.getControlValue("syncInterval")).toBe(0);

        await tab.setControlValue("conflictStrategy", "interactive");
        expect(tab.getControlValue("conflictStrategy")).toBe("interactive");
        await tab.setControlValue("conflictStrategy", "newest_wins");
        expect(tab.getControlValue("conflictStrategy")).toBe("newest_wins");
        await tab.setControlValue("conflictStrategy", "invalid_value");
        expect(tab.getControlValue("conflictStrategy")).toBe("keep_both");

        await tab.setControlValue("chunkingThresholdMB", 120.7);
        expect(tab.getControlValue("chunkingThresholdMB")).toBe(120);
        await tab.setControlValue("chunkingThresholdMB", 0);
        expect(tab.getControlValue("chunkingThresholdMB")).toBe(90);
        await tab.setControlValue("chunkingThresholdMB", "   ");
        expect(tab.getControlValue("chunkingThresholdMB")).toBe(90);

        await tab.setControlValue("chunkSizeMB", 25.4);
        expect(tab.getControlValue("chunkSizeMB")).toBe(25);
        await tab.setControlValue("chunkSizeMB", -2);
        expect(tab.getControlValue("chunkSizeMB")).toBe(10);
        await tab.setControlValue("chunkSizeMB", "   ");
        expect(tab.getControlValue("chunkSizeMB")).toBe(10);

        await tab.setControlValue("syncLogRetentionDays", 45.7);
        expect(tab.getControlValue("syncLogRetentionDays")).toBe(45);
        await tab.setControlValue("syncLogRetentionDays", 999);
        expect(tab.getControlValue("syncLogRetentionDays")).toBe(
            MAX_SYNC_LOG_RETENTION_DAYS
        );
        await tab.setControlValue("syncLogRetentionDays", 0);
        expect(tab.getControlValue("syncLogRetentionDays")).toBe(30);

        const saveCountBeforeUnknown: number = saveSpy.mock.calls.length;
        expect(saveCountBeforeUnknown).toBe(23);
        await tab.setControlValue("unknown", "ignored");
        await tab.setControlValue("__proto__", "polluted");
        expect(saveSpy.mock.calls.length).toBe(saveCountBeforeUnknown);
    });

    it("blocks red-team exploit inputs (32-bit timer overflow, OOM chunk sizes, excluded remoteBaseDir, embedded URL credentials, and control/colon injection)", async () => {
        const { app, plugin } = createTestPlugin();
        vi.spyOn(plugin, "saveSettings").mockResolvedValue(undefined);
        const tab: VaultDavSettingTab = new VaultDavSettingTab(app, plugin);

        renderDeclarativeTab(tab);

        await tab.setControlValue("syncInterval", "99999999");
        expect(plugin.settings.syncInterval).toBe(MAX_SYNC_INTERVAL_MINUTES);
        expect(plugin.settings.syncInterval * 60 * 1000).toBeLessThanOrEqual(
            2_147_483_647
        );

        await tab.setControlValue("chunkingThresholdMB", "999999");
        expect(MAX_CHUNKING_THRESHOLD_MB).toBe(512);
        expect(plugin.settings.chunkingThresholdMB).toBe(
            MAX_CHUNKING_THRESHOLD_MB
        );

        await tab.setControlValue("chunkSizeMB", "999999");
        expect(plugin.settings.chunkSizeMB).toBe(MAX_CHUNK_SIZE_MB);

        await getSettingByName("Remote base directory").textOnChange?.(
            ".obsidian"
        );
        expect(plugin.settings.remoteBaseDir).toBe("");

        await getSettingByName("Remote base directory").textOnChange?.(
            ".obsidian/plugins/vaultdav"
        );
        expect(plugin.settings.remoteBaseDir).toBe("");

        const { app: customApp, plugin: customPlugin } =
            createTestPlugin("custom-config");
        vi.spyOn(customPlugin, "saveSettings").mockResolvedValue(undefined);
        MockSetting.instances.length = 0;
        const customTab: VaultDavSettingTab = new VaultDavSettingTab(
            customApp,
            customPlugin
        );
        renderDeclarativeTab(customTab);
        await getSettingByName("Remote base directory").textOnChange?.(
            "custom-config"
        );
        expect(customPlugin.settings.remoteBaseDir).toBe("");
        await getSettingByName("Remote base directory").textOnChange?.(
            "custom-config/plugins/vaultdav"
        );
        expect(customPlugin.settings.remoteBaseDir).toBe("");
        MockSetting.instances.length = 0;
        renderDeclarativeTab(tab);

        await getSettingByName("Remote base directory").textOnChange?.(".trash");
        expect(plugin.settings.remoteBaseDir).toBe("");

        await getSettingByName("Remote base directory").textOnChange?.(
            ".git/hooks"
        );
        expect(plugin.settings.remoteBaseDir).toBe("");

        await getSettingByName("Server URL").textOnChange?.(
            "  https://alice:super-secret@cloud.example.com/remote.php/dav  "
        );
        expect(plugin.settings.url).toBe(
            "https://cloud.example.com/remote.php/dav"
        );

        await getSettingByName("Server URL").textOnChange?.(
            "  https://alice@domain.com:p@ss@cloud.example.com/remote.php/dav  "
        );
        expect(plugin.settings.url).toBe(
            "https://cloud.example.com/remote.php/dav"
        );

        await getSettingByName("Server URL").textOnChange?.(
            "https://cloud.example.com/users/alice@example.com"
        );
        expect(plugin.settings.url).toBe(
            "https://cloud.example.com/users/alice@example.com"
        );

        await getSettingByName("Server URL").textOnChange?.(
            "https://cloud.example.com?email=user@example.org"
        );
        expect(plugin.settings.url).toBe("");

        await getSettingByName("Server URL").textOnChange?.(
            "https://cloud.example.com#secret-fragment"
        );
        expect(plugin.settings.url).toBe("");

        await getSettingByName("Server URL").textOnChange?.(
            "https://cloud.example.com:0"
        );
        expect(plugin.settings.url).toBe("");

        await getSettingByName("Server URL").textOnChange?.(
            "https://cloud.example.com\r\nX-Injected: true"
        );
        expect(plugin.settings.url).toBe("");

        await getSettingByName("Username").textOnChange?.("alice:injected");
        expect(plugin.settings.username).toBe("");

        await getSettingByName("Username").textOnChange?.("alice/../../root");
        expect(plugin.settings.username).toBe("");

        await getSettingByName("Username").textOnChange?.("alice\x00admin");
        expect(plugin.settings.username).toBe("");

        await tab.setControlValue("appPasswordSecret", "token\r\ninjected");
        expect(plugin.settings.appPasswordSecret).toBe("");

        for (const badSecretId of [
            "",
            "   ",
            "UPPERCASE",
            "has spaces",
            "bad_underscore",
            "../traversal",
            "a".repeat(MAX_SECRET_ID_LENGTH + 1),
            null,
            123
        ]) {
            expect(sanitizeSecretId(badSecretId)).toBe("");
        }
        expect(sanitizeSecretId("  vaultdav-app-password-2  ")).toBe(
            "vaultdav-app-password-2"
        );
        expect(
            hasEmbeddedUrlCredentials(
                "https://alice:secret@cloud.example.com/remote.php/dav"
            )
        ).toBe(true);
        expect(
            hasEmbeddedUrlCredentials(
                "https://alice:secret@cloud.example.com\r\nX-Injected: true"
            )
        ).toBe(true);
        expect(
            hasEmbeddedUrlCredentials(
                "https://cloud.example.com?email=user@example.org"
            )
        ).toBe(false);
        expect(
            hasEmbeddedUrlCredentials(
                "https://alice:my secret@cloud.example.com/remote.php/dav"
            )
        ).toBe(true);
        expect(
            hasEmbeddedUrlCredentials("alice:my secret@cloud.example.com")
        ).toBe(true);
        expect(
            hasEmbeddedUrlCredentials(
                "https://alice:pass\tword@cloud.example.com/dav"
            )
        ).toBe(true);
    });

    it("disables Test connection button during execution and restores state in finally", async () => {
        const { app, plugin } = createTestPlugin();
        let resolveTest: (value: boolean) => void = (): void => undefined;
        vi.spyOn(plugin, "testConnection").mockImplementation(
            (): Promise<boolean> =>
                new Promise<boolean>((resolve: (value: boolean) => void) => {
                    resolveTest = resolve;
                })
        );

        const tab: VaultDavSettingTab = new VaultDavSettingTab(app, plugin);
        renderDeclarativeTab(tab);

        const testSetting: MockSetting = getSettingByName("Test connection");
        const buttonComp = testSetting.buttonComponent;
        expect(buttonComp).not.toBeNull();
        expect(buttonComp?.disabled).toBe(false);
        expect(buttonComp?.buttonEl.textContent).toBe("Test connection");

        const clickPromise: Promise<unknown> = Promise.resolve(
            testSetting.buttonOnClick?.()
        );
        expect(buttonComp?.disabled).toBe(true);
        expect(buttonComp?.buttonEl.textContent).toBe("Testing...");

        resolveTest(true);
        await clickPromise;

        expect(buttonComp?.disabled).toBe(false);
        expect(buttonComp?.buttonEl.textContent).toBe("Test connection");

        vi.spyOn(plugin, "testConnection").mockRejectedValueOnce(
            new Error("Network error")
        );
        await expect(
            Promise.resolve(testSetting.buttonOnClick?.())
        ).rejects.toThrow("Network error");
        expect(buttonComp?.disabled).toBe(false);
        expect(buttonComp?.buttonEl.textContent).toBe("Test connection");
    });

    it("auto-prepends https:// for bare hosts, allows only http:// and https://, updates the resolved WebDAV URL preview live, and normalizes on blur", async () => {
        const { app, plugin } = createTestPlugin();
        vi.spyOn(plugin, "saveSettings").mockResolvedValue(undefined);

        expect(sanitizeServerUrl("example.com")).toBe("https://example.com");
        expect(sanitizeServerUrl("  example.com/nextcloud  ")).toBe(
            "https://example.com/nextcloud"
        );
        expect(sanitizeServerUrl("example.com:8443/nextcloud")).toBe(
            "https://example.com:8443/nextcloud"
        );
        expect(sanitizeServerUrl("http://192.168.1.50:8080/nextcloud")).toBe(
            "http://192.168.1.50:8080/nextcloud"
        );
        expect(sanitizeServerUrl("HTTP://192.168.1.50/")).toBe(
            "http://192.168.1.50/"
        );
        expect(sanitizeServerUrl("http://alice:secret@192.168.1.50/dav")).toBe(
            "http://192.168.1.50/dav"
        );
        expect(sanitizeServerUrl("ftp://example.com")).toBe("");
        expect(sanitizeServerUrl("file:///etc/passwd")).toBe("");
        expect(sanitizeServerUrl("javascript:alert(1)")).toBe("");
        expect(sanitizeServerUrl("davs://example.com")).toBe("");
        expect(sanitizeServerUrl("ws://example.com")).toBe("");
        expect(sanitizeServerUrl("http:example.com")).toBe("");
        expect(sanitizeServerUrl("//example.com")).toBe("");
        expect(sanitizeServerUrl("/remote.php/dav")).toBe("");
        expect(sanitizeServerUrl("alice:secret@example.com")).toBe("");
        expect(sanitizeServerUrl("https://cloud.example.com\\@evil.com")).toBe("");
        expect(
            resolveWebDavUrlPreview(
                "https://cloud.example.com\\@evil.com",
                "stefan",
                "Vault",
                "Vault",
                ".obsidian"
            )
        ).toEqual({
            isError: true,
            isReady: false,
            text: "Enter a valid server URL (http:// or https://)."
        });
        expect(hasEmbeddedUrlCredentials("alice:secret@example.com")).toBe(true);
        expect(hasEmbeddedUrlCredentials("http://alice:secret@192.168.1.50")).toBe(
            true
        );
        expect(hasEmbeddedUrlCredentials("example.com/user@domain")).toBe(false);

        expect(resolveRemoteBaseDir("", "MyVault", ".obsidian")).toBe("MyVault");
        expect(resolveRemoteBaseDir("  /Vault/Notes/ ", "MyVault", ".obsidian")).toBe(
            "Vault/Notes"
        );
        expect(resolveRemoteBaseDir(".obsidian", ".obsidian", ".obsidian")).toBe(
            "VaultDAV"
        );

        expect(
            resolveWebDavUrlPreview("", "", "", "MyVault", ".obsidian")
        ).toEqual({
            isError: false,
            isReady: false,
            text: "Enter server URL and username to preview the WebDAV URL."
        });
        expect(
            resolveWebDavUrlPreview("example.com", "", "", "MyVault", ".obsidian")
        ).toEqual({
            isError: false,
            isReady: false,
            text: "Enter username to preview the WebDAV URL."
        });
        expect(
            resolveWebDavUrlPreview(
                "example.com",
                "stefan",
                "",
                "Vault",
                ".obsidian"
            )
        ).toEqual({
            isError: false,
            isReady: true,
            text: "https://example.com/remote.php/dav/files/stefan/Vault/"
        });
        expect(
            resolveWebDavUrlPreview(
                "http://192.168.1.50:8080/nextcloud",
                "stefan",
                "Notes/Work",
                "Vault",
                ".obsidian"
            )
        ).toEqual({
            isError: false,
            isReady: true,
            text: "http://192.168.1.50:8080/nextcloud/remote.php/dav/files/stefan/Notes/Work/"
        });
        expect(
            resolveWebDavUrlPreview(
                "ftp://example.com",
                "stefan",
                "Vault",
                "Vault",
                ".obsidian"
            )
        ).toEqual({
            isError: true,
            isReady: false,
            text: "Server URL must use http:// or https://."
        });
        expect(
            resolveWebDavUrlPreview(
                "https://example.com?foo=bar",
                "stefan",
                "Vault",
                "Vault",
                ".obsidian"
            )
        ).toEqual({
            isError: true,
            isReady: false,
            text: "Server URL must not contain query or hash parameters."
        });
        expect(
            resolveWebDavUrlPreview(
                "https://stefan:supersecret@example.com",
                "stefan",
                "Vault",
                "Vault",
                ".obsidian"
            )
        ).toEqual({
            isError: false,
            isReady: true,
            text: "https://example.com/remote.php/dav/files/stefan/Vault/"
        });
        expect(
            resolveWebDavUrlPreview(
                "example.com",
                "stefan:bad",
                "Vault",
                "Vault",
                ".obsidian"
            )
        ).toEqual({
            isError: true,
            isReady: false,
            text: "Username must not contain colons, slashes, or control characters."
        });
        expect(
            resolveWebDavUrlPreview(
                "example.com",
                "stefan",
                ".obsidian",
                "Vault",
                ".obsidian"
            )
        ).toEqual({
            isError: true,
            isReady: false,
            text: "Remote base directory cannot use excluded or invalid paths."
        });

        // Live UI updates in declarative render callbacks
        const tab: VaultDavSettingTab = new VaultDavSettingTab(app, plugin);
        const { cleanups } = renderDeclarativeTab(tab);

        const urlSetting: MockSetting = getSettingByName("Server URL");
        const userSetting: MockSetting = getSettingByName("Username");
        const dirSetting: MockSetting = getSettingByName("Remote base directory");
        const previewSetting: MockSetting = getSettingByName(
            "Resolved WebDAV URL"
        );
        const previewEl: HTMLElement | null =
            previewSetting.descEl.querySelector(
                ".vaultdav-settings-endpoint-preview"
            );
        expect(previewEl).not.toBeNull();
        expect(previewEl?.classList.contains("is-placeholder")).toBe(true);
        expect(previewEl?.textContent).toBe(
            "Enter server URL and username to preview the WebDAV URL."
        );

        // Bare domain automatically assumes https:// and updates preview live
        if (urlSetting.textComponent !== null) {
            urlSetting.textComponent.inputEl.value = "example.com";
        }
        await urlSetting.textOnChange?.("example.com");
        expect(plugin.settings.url).toBe("https://example.com");
        expect(previewEl?.textContent).toBe(
            "Enter username to preview the WebDAV URL."
        );

        // Blurring Server URL updates input field to normalized https:// URL
        urlSetting.textComponent?.inputEl.dispatchEvent(new Event("blur"));
        expect(urlSetting.textComponent?.inputEl.value).toBe(
            "https://example.com"
        );

        await userSetting.textOnChange?.("stefan");
        expect(previewEl?.classList.contains("is-placeholder")).toBe(false);
        expect(previewEl?.classList.contains("is-error")).toBe(false);
        expect(previewEl?.textContent).toBe(
            "https://example.com/remote.php/dav/files/stefan/MyVault/"
        );

        await dirSetting.textOnChange?.("Vault");
        expect(previewEl?.textContent).toBe(
            "https://example.com/remote.php/dav/files/stefan/Vault/"
        );

        // Switching to explicit http:// updates preview live
        await urlSetting.textOnChange?.("http://192.168.1.50:8080/nextcloud");
        expect(plugin.settings.url).toBe("http://192.168.1.50:8080/nextcloud");
        expect(previewEl?.textContent).toBe(
            "http://192.168.1.50:8080/nextcloud/remote.php/dav/files/stefan/Vault/"
        );

        // Entering forbidden scheme rejects persistence and shows inline error without wiping raw input on blur
        if (urlSetting.textComponent !== null) {
            urlSetting.textComponent.inputEl.value = "ftp://example.com";
        }
        await urlSetting.textOnChange?.("ftp://example.com");
        expect(plugin.settings.url).toBe("");
        expect(previewEl?.classList.contains("is-error")).toBe(true);
        expect(previewEl?.textContent).toBe(
            "Server URL must use http:// or https://."
        );
        urlSetting.textComponent?.inputEl.dispatchEvent(new Event("blur"));
        expect(urlSetting.textComponent?.inputEl.value).toBe("ftp://example.com");

        // Cleanup callbacks detach blur listener and hide() clears transient state safely
        for (const cleanup of cleanups) {
            cleanup();
        }
        if (urlSetting.textComponent !== null) {
            urlSetting.textComponent.inputEl.value = "example.org";
            urlSetting.textComponent.inputEl.dispatchEvent(new Event("blur"));
            expect(urlSetting.textComponent.inputEl.value).toBe("example.org");
        }
        const superHideSpy = vi.spyOn(MockPluginSettingTab.prototype, "hide");
        tab.hide();
        expect(superHideSpy).toHaveBeenCalledTimes(1);
        superHideSpy.mockRestore();
        await tab.setControlValue("url", "example.org");
        expect(plugin.settings.url).toBe("https://example.org");
    });

    it("sanitizes enableRealtimeSync and realtimeDebounceSeconds and refreshes DOM state on toggle", async () => {
        expect(MIN_REALTIME_DEBOUNCE_SECONDS).toBe(1);
        expect(MAX_REALTIME_DEBOUNCE_SECONDS).toBe(300);

        expect(sanitizeEnableRealtimeSync(true)).toBe(true);
        expect(sanitizeEnableRealtimeSync(false)).toBe(false);
        expect(sanitizeEnableRealtimeSync(undefined)).toBe(false);
        expect(sanitizeEnableRealtimeSync(null)).toBe(false);
        expect(sanitizeEnableRealtimeSync("true")).toBe(false);
        expect(sanitizeEnableRealtimeSync(1)).toBe(false);
        expect(sanitizeEnableRealtimeSync({})).toBe(false);

        expect(sanitizeRealtimeDebounceSeconds(1)).toBe(1);
        expect(sanitizeRealtimeDebounceSeconds(5)).toBe(5);
        expect(sanitizeRealtimeDebounceSeconds(12.9)).toBe(12);
        expect(sanitizeRealtimeDebounceSeconds(300)).toBe(300);
        expect(sanitizeRealtimeDebounceSeconds(999)).toBe(300);
        expect(sanitizeRealtimeDebounceSeconds(0)).toBe(5);
        expect(sanitizeRealtimeDebounceSeconds(0.9)).toBe(5);
        expect(sanitizeRealtimeDebounceSeconds(-10)).toBe(5);
        expect(sanitizeRealtimeDebounceSeconds(Number.NaN)).toBe(5);
        expect(sanitizeRealtimeDebounceSeconds(Number.POSITIVE_INFINITY)).toBe(5);
        expect(sanitizeRealtimeDebounceSeconds(Number.NEGATIVE_INFINITY)).toBe(5);
        expect(sanitizeRealtimeDebounceSeconds("10")).toBe(5);
        expect(sanitizeRealtimeDebounceSeconds(undefined)).toBe(5);

        const { app, plugin } = createTestPlugin();
        const saveSpy = vi
            .spyOn(plugin, "saveSettings")
            .mockResolvedValue(undefined);
        const tab: VaultDavSettingTab = new VaultDavSettingTab(app, plugin);
        const refreshSpy = vi.spyOn(tab, "refreshDomState");

        expect(tab.getControlValue("enableRealtimeSync")).toBe(false);
        expect(tab.getControlValue("realtimeDebounceSeconds")).toBe(5);

        await tab.setControlValue("enableRealtimeSync", true);
        expect(plugin.settings.enableRealtimeSync).toBe(true);
        expect(tab.getControlValue("enableRealtimeSync")).toBe(true);
        expect(refreshSpy).toHaveBeenCalledTimes(1);
        expect(saveSpy).toHaveBeenCalledTimes(1);

        await tab.setControlValue("enableRealtimeSync", "true");
        expect(plugin.settings.enableRealtimeSync).toBe(false);
        expect(refreshSpy).toHaveBeenCalledTimes(2);
        expect(saveSpy).toHaveBeenCalledTimes(2);

        await tab.setControlValue("realtimeDebounceSeconds", "15.8");
        expect(plugin.settings.realtimeDebounceSeconds).toBe(15);
        expect(tab.getControlValue("realtimeDebounceSeconds")).toBe(15);
        await tab.setControlValue("realtimeDebounceSeconds", "500");
        expect(plugin.settings.realtimeDebounceSeconds).toBe(300);
        await tab.setControlValue("realtimeDebounceSeconds", "0");
        expect(plugin.settings.realtimeDebounceSeconds).toBe(5);
        await tab.setControlValue("realtimeDebounceSeconds", "abc");
        expect(plugin.settings.realtimeDebounceSeconds).toBe(5);
        await tab.setControlValue("realtimeDebounceSeconds", "   ");
        expect(plugin.settings.realtimeDebounceSeconds).toBe(5);
        expect(refreshSpy).toHaveBeenCalledTimes(2);
        expect(saveSpy).toHaveBeenCalledTimes(7);
    });

    it("sanitizes ignorePatterns and persists them via getControlValue/setControlValue", async () => {
        expect(sanitizeIgnorePatterns(undefined)).toBe("");
        expect(sanitizeIgnorePatterns(null)).toBe("");
        expect(sanitizeIgnorePatterns(123)).toBe("");
        expect(sanitizeIgnorePatterns(["*.pdf"])).toBe("");
        expect(sanitizeIgnorePatterns("Assets/**\r\n*.pdf\rTemp/\n")).toBe(
            "Assets/**\n*.pdf\nTemp/\n"
        );
        expect(
            sanitizeIgnorePatterns("a\x00b\x07c\x1fd\x7fe\tf\ng")
        ).toBe("abcde\tf\ng");
        expect(
            sanitizeIgnorePatterns("x".repeat(MAX_IGNORE_FILE_BYTES + 250))
        ).toHaveLength(MAX_IGNORE_FILE_BYTES);
        expect(
            sanitizeIgnorePatterns("\r\n".repeat(MAX_IGNORE_FILE_BYTES + 10))
        ).toBe("\n".repeat(MAX_IGNORE_FILE_BYTES));

        const { app, plugin } = createTestPlugin();
        const saveSpy = vi
            .spyOn(plugin, "saveSettings")
            .mockResolvedValue(undefined);
        const tab: VaultDavSettingTab = new VaultDavSettingTab(app, plugin);

        expect(tab.getControlValue("ignorePatterns")).toBe("");
        await tab.setControlValue(
            "ignorePatterns",
            "Assets/**\r\n*.pdf\x00\x1f"
        );
        expect(plugin.settings.ignorePatterns).toBe("Assets/**\n*.pdf");
        expect(tab.getControlValue("ignorePatterns")).toBe("Assets/**\n*.pdf");
        await tab.setControlValue("ignorePatterns", 42);
        expect(plugin.settings.ignorePatterns).toBe("");
        expect(saveSpy).toHaveBeenCalledTimes(2);
    });

    it("sanitizes mass deletion thresholds and persists them via getControlValue/setControlValue", async () => {
        expect(MAX_MASS_DELETE_FILE_THRESHOLD).toBe(10000);
        expect(MAX_MASS_DELETE_PERCENT_THRESHOLD).toBe(100);

        expect(sanitizeMassDeleteFileThreshold(0)).toBe(0);
        expect(sanitizeMassDeleteFileThreshold(25)).toBe(25);
        expect(sanitizeMassDeleteFileThreshold(42.9)).toBe(42);
        expect(sanitizeMassDeleteFileThreshold(20000)).toBe(10000);
        expect(sanitizeMassDeleteFileThreshold(-1)).toBe(50);
        expect(sanitizeMassDeleteFileThreshold(Number.NaN)).toBe(50);
        expect(sanitizeMassDeleteFileThreshold(Number.POSITIVE_INFINITY)).toBe(50);
        expect(sanitizeMassDeleteFileThreshold(Number.NEGATIVE_INFINITY)).toBe(50);
        expect(sanitizeMassDeleteFileThreshold("25")).toBe(50);
        expect(sanitizeMassDeleteFileThreshold(null)).toBe(50);
        expect(sanitizeMassDeleteFileThreshold(undefined)).toBe(50);

        expect(sanitizeMassDeletePercentThreshold(0)).toBe(0);
        expect(sanitizeMassDeletePercentThreshold(15)).toBe(15);
        expect(sanitizeMassDeletePercentThreshold(33.8)).toBe(33);
        expect(sanitizeMassDeletePercentThreshold(250)).toBe(100);
        expect(sanitizeMassDeletePercentThreshold(-5)).toBe(10);
        expect(sanitizeMassDeletePercentThreshold(Number.NaN)).toBe(10);
        expect(sanitizeMassDeletePercentThreshold(Number.POSITIVE_INFINITY)).toBe(10);
        expect(sanitizeMassDeletePercentThreshold(Number.NEGATIVE_INFINITY)).toBe(10);
        expect(sanitizeMassDeletePercentThreshold("20")).toBe(10);
        expect(sanitizeMassDeletePercentThreshold(null)).toBe(10);
        expect(sanitizeMassDeletePercentThreshold(undefined)).toBe(10);

        const { app, plugin } = createTestPlugin();
        const saveSpy = vi
            .spyOn(plugin, "saveSettings")
            .mockResolvedValue(undefined);
        const tab: VaultDavSettingTab = new VaultDavSettingTab(app, plugin);

        expect(tab.getControlValue("massDeleteFileThreshold")).toBe(50);
        expect(tab.getControlValue("massDeletePercentThreshold")).toBe(10);

        await tab.setControlValue("massDeleteFileThreshold", "0");
        expect(plugin.settings.massDeleteFileThreshold).toBe(0);
        expect(tab.getControlValue("massDeleteFileThreshold")).toBe(0);

        await tab.setControlValue("massDeleteFileThreshold", "75.8");
        expect(plugin.settings.massDeleteFileThreshold).toBe(75);
        expect(tab.getControlValue("massDeleteFileThreshold")).toBe(75);

        await tab.setControlValue("massDeleteFileThreshold", "99999");
        expect(plugin.settings.massDeleteFileThreshold).toBe(10000);

        await tab.setControlValue("massDeleteFileThreshold", "-10");
        expect(plugin.settings.massDeleteFileThreshold).toBe(50);

        await tab.setControlValue("massDeleteFileThreshold", "   ");
        expect(plugin.settings.massDeleteFileThreshold).toBe(50);

        await tab.setControlValue("massDeleteFileThreshold", "abc");
        expect(plugin.settings.massDeleteFileThreshold).toBe(50);

        await tab.setControlValue("massDeletePercentThreshold", 0);
        expect(plugin.settings.massDeletePercentThreshold).toBe(0);
        expect(tab.getControlValue("massDeletePercentThreshold")).toBe(0);

        await tab.setControlValue("massDeletePercentThreshold", "25.9");
        expect(plugin.settings.massDeletePercentThreshold).toBe(25);
        expect(tab.getControlValue("massDeletePercentThreshold")).toBe(25);

        await tab.setControlValue("massDeletePercentThreshold", 150);
        expect(plugin.settings.massDeletePercentThreshold).toBe(100);

        await tab.setControlValue("massDeletePercentThreshold", -1);
        expect(plugin.settings.massDeletePercentThreshold).toBe(10);

        await tab.setControlValue("massDeletePercentThreshold", "   ");
        expect(plugin.settings.massDeletePercentThreshold).toBe(10);

        await tab.setControlValue("massDeletePercentThreshold", Number.NaN);
        expect(plugin.settings.massDeletePercentThreshold).toBe(10);

        expect(saveSpy).toHaveBeenCalledTimes(12);
    });

    it("sanitizes conflictStrategy values across valid modes and untrusted inputs", () => {
        expect(sanitizeConflictStrategy("interactive")).toBe("interactive");
        expect(sanitizeConflictStrategy("keep_both")).toBe("keep_both");
        expect(sanitizeConflictStrategy("newest_wins")).toBe("newest_wins");
        expect(sanitizeConflictStrategy("invalid_mode")).toBe("keep_both");
        expect(sanitizeConflictStrategy("")).toBe("keep_both");
        expect(sanitizeConflictStrategy(null)).toBe("keep_both");
        expect(sanitizeConflictStrategy(undefined)).toBe("keep_both");
        expect(sanitizeConflictStrategy(123)).toBe("keep_both");
        expect(sanitizeConflictStrategy("__proto__")).toBe("keep_both");
    });

    it("sanitizes syncOnlyOnWifi and pauseAutoSyncOnLowBattery and persists them via getControlValue/setControlValue", async () => {
        expect(sanitizeSyncOnlyOnWifi(true)).toBe(true);
        expect(sanitizeSyncOnlyOnWifi(false)).toBe(false);
        expect(sanitizeSyncOnlyOnWifi(undefined)).toBe(false);
        expect(sanitizeSyncOnlyOnWifi(null)).toBe(false);
        expect(sanitizeSyncOnlyOnWifi("true")).toBe(false);
        expect(sanitizeSyncOnlyOnWifi(1)).toBe(false);
        expect(sanitizeSyncOnlyOnWifi({})).toBe(false);

        expect(sanitizePauseAutoSyncOnLowBattery(true)).toBe(true);
        expect(sanitizePauseAutoSyncOnLowBattery(false)).toBe(false);
        expect(sanitizePauseAutoSyncOnLowBattery(undefined)).toBe(false);
        expect(sanitizePauseAutoSyncOnLowBattery(null)).toBe(false);
        expect(sanitizePauseAutoSyncOnLowBattery("true")).toBe(false);
        expect(sanitizePauseAutoSyncOnLowBattery(1)).toBe(false);
        expect(sanitizePauseAutoSyncOnLowBattery({})).toBe(false);

        const { app, plugin } = createTestPlugin();
        const saveSpy = vi
            .spyOn(plugin, "saveSettings")
            .mockResolvedValue(undefined);
        const tab: VaultDavSettingTab = new VaultDavSettingTab(app, plugin);

        expect(tab.getControlValue("syncOnlyOnWifi")).toBe(false);
        expect(tab.getControlValue("pauseAutoSyncOnLowBattery")).toBe(false);

        await tab.setControlValue("syncOnlyOnWifi", true);
        expect(plugin.settings.syncOnlyOnWifi).toBe(true);
        expect(tab.getControlValue("syncOnlyOnWifi")).toBe(true);

        await tab.setControlValue("syncOnlyOnWifi", "true");
        expect(plugin.settings.syncOnlyOnWifi).toBe(false);
        expect(tab.getControlValue("syncOnlyOnWifi")).toBe(false);

        await tab.setControlValue("pauseAutoSyncOnLowBattery", true);
        expect(plugin.settings.pauseAutoSyncOnLowBattery).toBe(true);
        expect(tab.getControlValue("pauseAutoSyncOnLowBattery")).toBe(true);

        await tab.setControlValue("pauseAutoSyncOnLowBattery", 1);
        expect(plugin.settings.pauseAutoSyncOnLowBattery).toBe(false);
        expect(tab.getControlValue("pauseAutoSyncOnLowBattery")).toBe(false);

        expect(saveSpy).toHaveBeenCalledTimes(4);
    });

    it("sanitizes lifecycle trigger settings, enforces numeric bounds, persists via getControlValue/setControlValue, and refreshes DOM state on dependent toggles", async () => {
        expect(MIN_STARTUP_SYNC_DELAY_SECONDS).toBe(0);
        expect(MAX_STARTUP_SYNC_DELAY_SECONDS).toBe(300);
        expect(MIN_RESUME_SYNC_COOLDOWN_SECONDS).toBe(15);
        expect(MAX_RESUME_SYNC_COOLDOWN_SECONDS).toBe(3600);

        for (const sanitizer of [
            sanitizeSyncOnStartup,
            sanitizeSyncOnResume,
            sanitizeSyncOnReconnect
        ]) {
            expect(sanitizer(true)).toBe(true);
            expect(sanitizer(false)).toBe(false);
            expect(sanitizer(undefined)).toBe(false);
            expect(sanitizer(null)).toBe(false);
            expect(sanitizer("true")).toBe(false);
            expect(sanitizer(1)).toBe(false);
            expect(sanitizer({})).toBe(false);
        }

        expect(sanitizeStartupSyncDelaySeconds(0)).toBe(0);
        expect(sanitizeStartupSyncDelaySeconds(5)).toBe(5);
        expect(sanitizeStartupSyncDelaySeconds(12.9)).toBe(12);
        expect(sanitizeStartupSyncDelaySeconds(300)).toBe(300);
        expect(sanitizeStartupSyncDelaySeconds(999)).toBe(300);
        expect(sanitizeStartupSyncDelaySeconds(-0.1)).toBe(5);
        expect(sanitizeStartupSyncDelaySeconds(-10)).toBe(5);
        expect(sanitizeStartupSyncDelaySeconds(Number.NaN)).toBe(5);
        expect(sanitizeStartupSyncDelaySeconds(Number.POSITIVE_INFINITY)).toBe(
            5
        );
        expect(sanitizeStartupSyncDelaySeconds(Number.NEGATIVE_INFINITY)).toBe(
            5
        );
        expect(sanitizeStartupSyncDelaySeconds("10")).toBe(5);
        expect(sanitizeStartupSyncDelaySeconds(null)).toBe(5);
        expect(sanitizeStartupSyncDelaySeconds(undefined)).toBe(5);

        expect(sanitizeResumeSyncCooldownSeconds(15)).toBe(15);
        expect(sanitizeResumeSyncCooldownSeconds(60)).toBe(60);
        expect(sanitizeResumeSyncCooldownSeconds(125.9)).toBe(125);
        expect(sanitizeResumeSyncCooldownSeconds(3600)).toBe(3600);
        expect(sanitizeResumeSyncCooldownSeconds(9999)).toBe(3600);
        expect(sanitizeResumeSyncCooldownSeconds(14.9)).toBe(60);
        expect(sanitizeResumeSyncCooldownSeconds(14)).toBe(60);
        expect(sanitizeResumeSyncCooldownSeconds(0)).toBe(60);
        expect(sanitizeResumeSyncCooldownSeconds(-5)).toBe(60);
        expect(sanitizeResumeSyncCooldownSeconds(Number.NaN)).toBe(60);
        expect(
            sanitizeResumeSyncCooldownSeconds(Number.POSITIVE_INFINITY)
        ).toBe(60);
        expect(
            sanitizeResumeSyncCooldownSeconds(Number.NEGATIVE_INFINITY)
        ).toBe(60);
        expect(sanitizeResumeSyncCooldownSeconds("60")).toBe(60);
        expect(sanitizeResumeSyncCooldownSeconds(null)).toBe(60);
        expect(sanitizeResumeSyncCooldownSeconds(undefined)).toBe(60);

        const { app, plugin } = createTestPlugin();
        const saveSpy = vi
            .spyOn(plugin, "saveSettings")
            .mockResolvedValue(undefined);
        const tab: VaultDavSettingTab = new VaultDavSettingTab(app, plugin);
        const refreshSpy = vi.spyOn(tab, "refreshDomState");

        expect(tab.getControlValue("syncOnStartup")).toBe(false);
        expect(tab.getControlValue("startupSyncDelaySeconds")).toBe(5);
        expect(tab.getControlValue("syncOnResume")).toBe(false);
        expect(tab.getControlValue("resumeSyncCooldownSeconds")).toBe(60);
        expect(tab.getControlValue("syncOnReconnect")).toBe(false);

        await tab.setControlValue("syncOnStartup", true);
        expect(plugin.settings.syncOnStartup).toBe(true);
        expect(tab.getControlValue("syncOnStartup")).toBe(true);
        expect(refreshSpy).toHaveBeenCalledTimes(1);

        await tab.setControlValue("syncOnStartup", "true");
        expect(plugin.settings.syncOnStartup).toBe(false);
        expect(tab.getControlValue("syncOnStartup")).toBe(false);
        expect(refreshSpy).toHaveBeenCalledTimes(2);

        await tab.setControlValue("startupSyncDelaySeconds", "0");
        expect(plugin.settings.startupSyncDelaySeconds).toBe(0);
        expect(tab.getControlValue("startupSyncDelaySeconds")).toBe(0);
        await tab.setControlValue("startupSyncDelaySeconds", "20.8");
        expect(plugin.settings.startupSyncDelaySeconds).toBe(20);
        await tab.setControlValue("startupSyncDelaySeconds", "500");
        expect(plugin.settings.startupSyncDelaySeconds).toBe(300);
        await tab.setControlValue("startupSyncDelaySeconds", "-1");
        expect(plugin.settings.startupSyncDelaySeconds).toBe(5);
        await tab.setControlValue("startupSyncDelaySeconds", "   ");
        expect(plugin.settings.startupSyncDelaySeconds).toBe(5);
        await tab.setControlValue("startupSyncDelaySeconds", "abc");
        expect(plugin.settings.startupSyncDelaySeconds).toBe(5);

        await tab.setControlValue("syncOnResume", true);
        expect(plugin.settings.syncOnResume).toBe(true);
        expect(tab.getControlValue("syncOnResume")).toBe(true);
        expect(refreshSpy).toHaveBeenCalledTimes(3);

        await tab.setControlValue("syncOnResume", 1);
        expect(plugin.settings.syncOnResume).toBe(false);
        expect(tab.getControlValue("syncOnResume")).toBe(false);
        expect(refreshSpy).toHaveBeenCalledTimes(4);

        await tab.setControlValue("resumeSyncCooldownSeconds", "15");
        expect(plugin.settings.resumeSyncCooldownSeconds).toBe(15);
        expect(tab.getControlValue("resumeSyncCooldownSeconds")).toBe(15);
        await tab.setControlValue("resumeSyncCooldownSeconds", "120.7");
        expect(plugin.settings.resumeSyncCooldownSeconds).toBe(120);
        await tab.setControlValue("resumeSyncCooldownSeconds", "9999");
        expect(plugin.settings.resumeSyncCooldownSeconds).toBe(3600);
        await tab.setControlValue("resumeSyncCooldownSeconds", "10");
        expect(plugin.settings.resumeSyncCooldownSeconds).toBe(60);
        await tab.setControlValue("resumeSyncCooldownSeconds", "   ");
        expect(plugin.settings.resumeSyncCooldownSeconds).toBe(60);
        await tab.setControlValue("resumeSyncCooldownSeconds", "abc");
        expect(plugin.settings.resumeSyncCooldownSeconds).toBe(60);

        await tab.setControlValue("syncOnReconnect", true);
        expect(plugin.settings.syncOnReconnect).toBe(true);
        expect(tab.getControlValue("syncOnReconnect")).toBe(true);
        await tab.setControlValue("syncOnReconnect", "yes");
        expect(plugin.settings.syncOnReconnect).toBe(false);
        expect(tab.getControlValue("syncOnReconnect")).toBe(false);

        expect(refreshSpy).toHaveBeenCalledTimes(4);
        expect(saveSpy).toHaveBeenCalledTimes(18);
    });

    it("sanitizes maxFileSizeMB across bounds and persists via getControlValue/setControlValue", async () => {
        expect(MAX_USER_FILE_SIZE_MB).toBe(1024);

        expect(sanitizeMaxFileSizeMB(0)).toBe(0);
        expect(sanitizeMaxFileSizeMB(1)).toBe(1);
        expect(sanitizeMaxFileSizeMB(25)).toBe(25);
        expect(sanitizeMaxFileSizeMB(25.9)).toBe(25);
        expect(sanitizeMaxFileSizeMB(0.9)).toBe(0);
        expect(sanitizeMaxFileSizeMB(1024)).toBe(1024);
        expect(sanitizeMaxFileSizeMB(2000)).toBe(1024);
        expect(sanitizeMaxFileSizeMB(-1)).toBe(0);
        expect(sanitizeMaxFileSizeMB(Number.NaN)).toBe(0);
        expect(sanitizeMaxFileSizeMB(Number.POSITIVE_INFINITY)).toBe(0);
        expect(sanitizeMaxFileSizeMB(Number.NEGATIVE_INFINITY)).toBe(0);
        expect(sanitizeMaxFileSizeMB("25")).toBe(0);
        expect(sanitizeMaxFileSizeMB(null)).toBe(0);
        expect(sanitizeMaxFileSizeMB(undefined)).toBe(0);

        const { app, plugin } = createTestPlugin();
        const saveSpy = vi
            .spyOn(plugin, "saveSettings")
            .mockResolvedValue(undefined);
        const tab: VaultDavSettingTab = new VaultDavSettingTab(app, plugin);

        expect(tab.getControlValue("maxFileSizeMB")).toBe(0);

        await tab.setControlValue("maxFileSizeMB", "50");
        expect(plugin.settings.maxFileSizeMB).toBe(50);
        expect(tab.getControlValue("maxFileSizeMB")).toBe(50);

        await tab.setControlValue("maxFileSizeMB", "25.9");
        expect(plugin.settings.maxFileSizeMB).toBe(25);
        expect(tab.getControlValue("maxFileSizeMB")).toBe(25);

        await tab.setControlValue("maxFileSizeMB", 2000);
        expect(plugin.settings.maxFileSizeMB).toBe(1024);
        expect(tab.getControlValue("maxFileSizeMB")).toBe(1024);

        await tab.setControlValue("maxFileSizeMB", "0");
        expect(plugin.settings.maxFileSizeMB).toBe(0);
        expect(tab.getControlValue("maxFileSizeMB")).toBe(0);

        await tab.setControlValue("maxFileSizeMB", "-5");
        expect(plugin.settings.maxFileSizeMB).toBe(0);

        await tab.setControlValue("maxFileSizeMB", "   ");
        expect(plugin.settings.maxFileSizeMB).toBe(0);

        await tab.setControlValue("maxFileSizeMB", "abc");
        expect(plugin.settings.maxFileSizeMB).toBe(0);

        expect(saveSpy).toHaveBeenCalledTimes(7);
    });

    it("sanitizes syncDirection across valid and untrusted inputs and persists via getControlValue/setControlValue", async () => {
        expect(sanitizeSyncDirection("bidirectional")).toBe("bidirectional");
        expect(sanitizeSyncDirection("download_only")).toBe("download_only");
        expect(sanitizeSyncDirection("upload_only")).toBe("upload_only");
        for (const invalidDirection of [
            "",
            "   ",
            "download",
            "upload",
            "DOWNLOAD_ONLY",
            " download_only ",
            "__proto__",
            0,
            1,
            true,
            false,
            null,
            undefined,
            {},
            ["download_only"]
        ]) {
            expect(
                sanitizeSyncDirection(invalidDirection),
                `expected invalid syncDirection ${String(invalidDirection)} to fall back to bidirectional`
            ).toBe("bidirectional");
        }

        const { app, plugin } = createTestPlugin();
        const saveSpy = vi
            .spyOn(plugin, "saveSettings")
            .mockResolvedValue(undefined);
        const tab: VaultDavSettingTab = new VaultDavSettingTab(app, plugin);

        expect(tab.getControlValue("syncDirection")).toBe("bidirectional");

        await tab.setControlValue("syncDirection", "download_only");
        expect(plugin.settings.syncDirection).toBe("download_only");
        expect(tab.getControlValue("syncDirection")).toBe("download_only");

        await tab.setControlValue("syncDirection", "upload_only");
        expect(plugin.settings.syncDirection).toBe("upload_only");
        expect(tab.getControlValue("syncDirection")).toBe("upload_only");

        await tab.setControlValue("syncDirection", "invalid_mode");
        expect(plugin.settings.syncDirection).toBe("bidirectional");
        expect(tab.getControlValue("syncDirection")).toBe("bidirectional");

        await tab.setControlValue("syncDirection", null);
        expect(plugin.settings.syncDirection).toBe("bidirectional");

        expect(saveSpy).toHaveBeenCalledTimes(4);
    });

    it("delegates sanitizeUsername() to util.normalizeUsername() and rejects WebDAV-invalid usernames", () => {
        for (const invalidUsername of [
            "",
            "   ",
            ".",
            "..",
            "...",
            "alice.",
            "alice..",
            "__proto__",
            "constructor",
            "prototype",
            "PROTOTYPE",
            "alice:bob",
            "alice/bob",
            "alice\\bob",
            "alice\x00bob",
            "alice\r\nbob"
        ]) {
            expect(
                sanitizeUsername(invalidUsername),
                `expected "${invalidUsername}" to be rejected`
            ).toBe("");
        }

        expect(sanitizeUsername("  stefan  ")).toBe("stefan");
        expect(sanitizeUsername("user.name")).toBe("user.name");
        expect(sanitizeUsername("cafe\u0301")).toBe("caf\u00e9");

        for (const badPreviewUser of ["..", "alice.", "__proto__"]) {
            expect(
                resolveWebDavUrlPreview(
                    "example.com",
                    badPreviewUser,
                    "Vault",
                    "Vault",
                    ".obsidian"
                )
            ).toEqual({
                isError: true,
                isReady: false,
                text: "Username must not contain colons, slashes, or control characters."
            });
        }
    });

    it("sanitizes all fields consistently in sanitizeSettings() and prevents UTF-16 surrogate bisection in sanitizeIgnorePatterns()", () => {
        expect(sanitizeSettings(null, ".obsidian")).toEqual(DEFAULT_SETTINGS);
        expect(sanitizeSettings("invalid", ".obsidian")).toEqual(
            DEFAULT_SETTINGS
        );

        const rawPayload: Record<string, unknown> = Object.create({
            url: "https://inherited.example.com"
        }) as Record<string, unknown>;
        Object.assign(rawPayload, {
            appPasswordSecret: "  vaultdav-secret-1  ",
            chunkSizeMB: 9999,
            chunkingThresholdMB: -10,
            conflictStrategy: "interactive",
            debugLogging: true,
            enableRealtimeSync: true,
            ignorePatterns: "Assets/**\r\n*.tmp\x00",
            massDeleteFileThreshold: 20000,
            massDeletePercentThreshold: -1,
            maxConcurrency: 99,
            maxFileSizeMB: 5000,
            pauseAutoSyncOnLowBattery: true,
            realtimeDebounceSeconds: 12.8,
            remoteBaseDir: "custom-cfg/subdir",
            requestTimeoutSeconds: 2,
            resumeSyncCooldownSeconds: 5,
            startupSyncDelaySeconds: 400,
            syncConfigAppearance: true,
            syncConfigCoreSettings: "yes",
            syncConfigPluginList: 1,
            syncDirection: "download_only",
            syncInterval: 20000,
            syncLogRetentionDays: 999,
            syncOnReconnect: "yes",
            syncOnResume: true,
            syncOnStartup: 1,
            syncOnlyOnWifi: true,
            username: "alice."
        });

        expect(sanitizeSettings(rawPayload, "custom-cfg")).toEqual({
            appPasswordSecret: "vaultdav-secret-1",
            chunkSizeMB: MAX_CHUNK_SIZE_MB,
            chunkingThresholdMB: DEFAULT_SETTINGS.chunkingThresholdMB,
            conflictStrategy: "interactive",
            debugLogging: true,
            enableRealtimeSync: true,
            ignorePatterns: "Assets/**\n*.tmp",
            massDeleteFileThreshold: MAX_MASS_DELETE_FILE_THRESHOLD,
            massDeletePercentThreshold:
                DEFAULT_SETTINGS.massDeletePercentThreshold,
            maxConcurrency: MAX_CONCURRENCY,
            maxFileSizeMB: MAX_USER_FILE_SIZE_MB,
            pauseAutoSyncOnLowBattery: true,
            realtimeDebounceSeconds: 12,
            remoteBaseDir: "",
            requestTimeoutSeconds: DEFAULT_REQUEST_TIMEOUT_SECONDS,
            resumeSyncCooldownSeconds:
                DEFAULT_SETTINGS.resumeSyncCooldownSeconds,
            serverTarget: "nextcloud",
            startupSyncDelaySeconds: MAX_STARTUP_SYNC_DELAY_SECONDS,
            syncConfigAppearance: true,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false,
            syncDirection: "download_only",
            syncInterval: MAX_SYNC_INTERVAL_MINUTES,
            syncLogRetentionDays: MAX_SYNC_LOG_RETENTION_DAYS,
            syncOnReconnect: false,
            syncOnResume: true,
            syncOnStartup: false,
            syncOnlyOnWifi: true,
            url: "",
            username: ""
        });

        // High-surrogate pair straddling MAX_IGNORE_FILE_BYTES must not be bisected
        const straddlingInput: string = `${"a".repeat(MAX_IGNORE_FILE_BYTES - 1)}\u{1F600}`;
        const truncatedStraddling: string =
            sanitizeIgnorePatterns(straddlingInput);
        expect(truncatedStraddling.length).toBe(MAX_IGNORE_FILE_BYTES - 1);
        const lastCodeUnit: number = truncatedStraddling.charCodeAt(
            truncatedStraddling.length - 1
        );
        expect(lastCodeUnit < 0xd800 || lastCodeUnit > 0xdbff).toBe(true);

        // Surrogate pair fitting exactly within MAX_IGNORE_FILE_BYTES is preserved intact
        const exactFitInput: string = `${"a".repeat(MAX_IGNORE_FILE_BYTES - 2)}\u{1F600}`;
        const exactFitOutput: string = sanitizeIgnorePatterns(exactFitInput);
        expect(exactFitOutput.length).toBe(MAX_IGNORE_FILE_BYTES);
        expect(exactFitOutput.endsWith("\u{1F600}")).toBe(true);

        // Lone high surrogate right at boundary is dropped before truncation
        const loneSurrogateInput: string = `${"a".repeat(MAX_IGNORE_FILE_BYTES - 1)}\ud83d`;
        expect(sanitizeIgnorePatterns(loneSurrogateInput).length).toBe(
            MAX_IGNORE_FILE_BYTES - 1
        );
    });

    it("catches async onChange save failures, clears stale drafts on external setControlValue(), and aborts in-flight testConnection on tab cleanup/hide", async () => {
        const { app, plugin } = createTestPlugin();
        const errorSpy = vi
            .spyOn(log, "error")
            .mockImplementation((): void => undefined);
        const saveSpy = vi
            .spyOn(plugin, "saveSettings")
            .mockRejectedValueOnce(new Error("Disk full"))
            .mockResolvedValue(undefined);

        const tab: VaultDavSettingTab = new VaultDavSettingTab(app, plugin);
        const { cleanups } = renderDeclarativeTab(tab);

        const urlSetting: MockSetting = getSettingByName("Server URL");
        const userSetting: MockSetting = getSettingByName("Username");
        const dirSetting: MockSetting = getSettingByName("Remote base directory");
        const previewEl: HTMLElement | null = getSettingByName(
            "Resolved WebDAV URL"
        ).descEl.querySelector(".vaultdav-settings-endpoint-preview");

        // 1. Rejected saveSettings() inside text onChange is logged without unhandled rejection
        await expect(
            urlSetting.textOnChange?.("ftp://bad.example.com")
        ).resolves.toBeUndefined();
        expect(errorSpy).toHaveBeenCalledWith(
            'Failed to save setting "url":',
            expect.any(Error)
        );
        expect(previewEl?.textContent).toBe(
            "Server URL must use http:// or https://."
        );

        // 2. External setControlValue() clears stale draftUrl / draftUsername / draftRemoteBaseDir
        await tab.setControlValue("url", "https://good.example.com");
        await userSetting.textOnChange?.("alice:bad");
        expect(previewEl?.textContent).toBe(
            "Username must not contain colons, slashes, or control characters."
        );
        await tab.setControlValue("username", "alice");
        expect(previewEl?.textContent).toBe(
            "https://good.example.com/remote.php/dav/files/alice/MyVault/"
        );

        await dirSetting.textOnChange?.(".obsidian");
        expect(previewEl?.textContent).toBe(
            "Remote base directory cannot use excluded or invalid paths."
        );
        await tab.setControlValue("remoteBaseDir", "Notes");
        expect(previewEl?.textContent).toBe(
            "https://good.example.com/remote.php/dav/files/alice/Notes/"
        );
        expect(saveSpy).toHaveBeenCalled();

        // 3. Closing tab via render cleanup aborts active testConnection probe and skips mutating detached button
        let capturedSignal: AbortSignal | undefined = undefined;
        let resolveTest: (ok: boolean) => void = (): void => undefined;
        vi.spyOn(plugin, "testConnection").mockImplementationOnce(
            (signal?: AbortSignal): Promise<boolean> => {
                capturedSignal = signal;
                return new Promise<boolean>((resolve) => {
                    resolveTest = resolve;
                });
            }
        );

        const testSetting: MockSetting = getSettingByName("Test connection");
        const buttonComp = testSetting.buttonComponent;
        const clickPromise: Promise<unknown> = Promise.resolve(
            testSetting.buttonOnClick?.()
        );
        expect(capturedSignal).toBeDefined();
        expect(capturedSignal!.aborted).toBe(false);
        expect(buttonComp?.disabled).toBe(true);
        expect(buttonComp?.buttonEl.textContent).toBe("Testing...");

        for (const cleanup of cleanups) {
            cleanup();
        }
        expect(capturedSignal!.aborted).toBe(true);

        resolveTest(false);
        await clickPromise;
        // Detached button must NOT be mutated back after cleanup
        expect(buttonComp?.disabled).toBe(true);
        expect(buttonComp?.buttonEl.textContent).toBe("Testing...");

        // 4. hide() also aborts an active testConnection probe when cleanups were not run directly
        MockSetting.instances.length = 0;
        renderDeclarativeTab(tab);
        const hideSignals: Array<AbortSignal | undefined> = [];
        let resolveHideTest: (ok: boolean) => void = (): void => undefined;
        vi.spyOn(plugin, "testConnection").mockImplementationOnce(
            (signal?: AbortSignal): Promise<boolean> => {
                hideSignals.push(signal);
                return new Promise<boolean>((resolve) => {
                    resolveHideTest = resolve;
                });
            }
        );
        const testSetting2: MockSetting = getSettingByName("Test connection");
        const buttonComp2 = testSetting2.buttonComponent;
        const clickPromise2: Promise<unknown> = Promise.resolve(
            testSetting2.buttonOnClick?.()
        );
        expect(hideSignals[0]?.aborted).toBe(false);
        tab.hide();
        expect(hideSignals[0]?.aborted).toBe(true);
        resolveHideTest(false);
        await clickPromise2;
        expect(buttonComp2?.disabled).toBe(true);
        expect(buttonComp2?.buttonEl.textContent).toBe("Testing...");

        errorSpy.mockRestore();
    });

    it("guards overlapping Test connection clicks against premature button reset and aborts prior probe on re-render", async () => {
        const { app, plugin } = createTestPlugin();
        const resolvers: Array<(ok: boolean) => void> = [];
        const signals: Array<AbortSignal | undefined> = [];
        vi.spyOn(plugin, "testConnection").mockImplementation(
            (signal?: AbortSignal): Promise<boolean> => {
                signals.push(signal);
                return new Promise<boolean>((resolve) => {
                    resolvers.push(resolve);
                });
            }
        );

        const tab: VaultDavSettingTab = new VaultDavSettingTab(app, plugin);
        renderDeclarativeTab(tab);

        const testSetting: MockSetting = getSettingByName("Test connection");
        const buttonComp = testSetting.buttonComponent;
        expect(buttonComp).not.toBeNull();

        // 1. Overlapping clicks: settling click 1 must NOT re-enable button while click 2 is still active
        const click1: Promise<unknown> = Promise.resolve(
            testSetting.buttonOnClick?.()
        );
        const click2: Promise<unknown> = Promise.resolve(
            testSetting.buttonOnClick?.()
        );
        expect(signals).toHaveLength(2);
        expect(signals[0]?.aborted).toBe(true);
        expect(signals[1]?.aborted).toBe(false);
        expect(buttonComp?.disabled).toBe(true);
        expect(buttonComp?.buttonEl.textContent).toBe("Testing...");

        resolvers[0]?.(false);
        await click1;
        expect(buttonComp?.disabled).toBe(true);
        expect(buttonComp?.buttonEl.textContent).toBe("Testing...");

        resolvers[1]?.(true);
        await click2;
        expect(buttonComp?.disabled).toBe(false);
        expect(buttonComp?.buttonEl.textContent).toBe("Test connection");

        // 2. Re-rendering without running previous cleanup aborts prior in-flight probe
        const click3: Promise<unknown> = Promise.resolve(
            testSetting.buttonOnClick?.()
        );
        expect(signals).toHaveLength(3);
        expect(signals[2]?.aborted).toBe(false);

        MockSetting.instances.length = 0;
        renderDeclarativeTab(tab);
        expect(signals[2]?.aborted).toBe(true);

        resolvers[2]?.(false);
        await click3;
        tab.hide();
    });

    it("hydrates, sanitizes, persists, and previews serverTarget without changing visible settings UI", async () => {
        expect(SCHEMA_MAX_CHUNKING_THRESHOLD_MB).toBe(512);
        expect(SCHEMA_MAX_CHUNK_SIZE_MB).toBe(512);
        expect(DEFAULT_SETTINGS.serverTarget).toBe("nextcloud");
        expect(sanitizeServerTarget("webdav")).toBe("webdav");
        expect(sanitizeServerTarget("nextcloud")).toBe("nextcloud");
        expect(sanitizeServerTarget("invalid")).toBe("nextcloud");
        expect(sanitizeServerTarget(null)).toBe("nextcloud");

        // Legacy data.json omitting serverTarget hydrates to "nextcloud" with zero startup writes
        const { app, plugin } = createTestPlugin();
        const saveDataSpy = vi
            .spyOn(plugin, "saveData")
            .mockResolvedValue(undefined);
        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            remoteBaseDir: "Vault",
            url: "https://cloud.example.com",
            username: "alice"
        });
        await plugin.loadSettings();
        expect(plugin.settings.serverTarget).toBe("nextcloud");
        expect(saveDataSpy).not.toHaveBeenCalled();

        // Saving persists serverTarget: "nextcloud"
        await plugin.saveSettings();
        expect(saveDataSpy).toHaveBeenCalledTimes(1);
        expect(saveDataSpy.mock.calls[0]?.[0]).toMatchObject({
            serverTarget: "nextcloud"
        });

        // Invalid persisted serverTarget falls back to "nextcloud"
        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            serverTarget: "bogus"
        });
        await plugin.loadSettings();
        expect(plugin.settings.serverTarget).toBe("nextcloud");

        // Valid persisted serverTarget: "webdav" loads and persists
        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            serverTarget: "webdav",
            url: "https://dav.example.com/dav"
        });
        await plugin.loadSettings();
        expect(plugin.settings.serverTarget).toBe("webdav");

        // Visible settings definitions contain no serverTarget selector
        const tab: VaultDavSettingTab = new VaultDavSettingTab(app, plugin);
        const { cleanups, groups } = renderDeclarativeTab(tab);
        const controlKeys: string[] = [];
        for (const group of groups) {
            for (const item of group.items ?? []) {
                if ("control" in item && typeof item.control?.key === "string") {
                    controlKeys.push(item.control.key);
                }
            }
        }
        expect(controlKeys.length).toBeGreaterThan(0);
        expect(controlKeys).not.toContain("serverTarget");

        // getControlValue / setControlValue sanitize, persist, and refresh resolved URL preview
        const previewSetting: MockSetting = getSettingByName("Resolved WebDAV URL");
        const previewEl: Element | null = previewSetting.descEl.querySelector(
            ".vaultdav-settings-endpoint-preview"
        );
        expect(previewEl).not.toBeNull();
        expect(tab.getControlValue("serverTarget")).toBe("webdav");
        expect(previewEl?.textContent).toBe(
            "https://dav.example.com/dav/MyVault/"
        );

        await tab.setControlValue("serverTarget", "nextcloud");
        expect(plugin.settings.serverTarget).toBe("nextcloud");
        expect(tab.getControlValue("serverTarget")).toBe("nextcloud");
        expect(previewEl?.textContent).toBe(
            "Enter username to preview the WebDAV URL."
        );

        await tab.setControlValue("serverTarget", "webdav");
        expect(plugin.settings.serverTarget).toBe("webdav");
        expect(previewEl?.textContent).toBe(
            "https://dav.example.com/dav/MyVault/"
        );
        expect(saveDataSpy.mock.calls.at(-1)?.[0]).toMatchObject({
            serverTarget: "webdav"
        });

        await tab.setControlValue("serverTarget", "invalid-value");
        expect(plugin.settings.serverTarget).toBe("nextcloud");
        expect(previewEl?.textContent).toBe(
            "Enter username to preview the WebDAV URL."
        );

        for (const cleanup of cleanups) {
            cleanup();
        }

        // resolveWebDavUrlPreview for "webdav" vs "nextcloud"
        expect(
            resolveWebDavUrlPreview("", "", "", "MyVault", ".obsidian", "webdav")
        ).toEqual({
            isError: false,
            isReady: false,
            text: "Enter server URL to preview the WebDAV URL."
        });
        expect(
            resolveWebDavUrlPreview("", "", "", "MyVault", ".obsidian", "nextcloud")
        ).toEqual({
            isError: false,
            isReady: false,
            text: "Enter server URL and username to preview the WebDAV URL."
        });
        expect(
            resolveWebDavUrlPreview(
                "dav.example.com/webdav/",
                "",
                "Team/Notes",
                "MyVault",
                ".obsidian",
                "webdav"
            )
        ).toEqual({
            isError: false,
            isReady: true,
            text: "https://dav.example.com/webdav/Team/Notes/"
        });
        expect(
            resolveWebDavUrlPreview(
                "https://dav.example.com/a/../b",
                "",
                "Notes",
                "MyVault",
                ".obsidian",
                "webdav"
            )
        ).toEqual({
            isError: true,
            isReady: false,
            text: "Enter a valid server URL (http:// or https://)."
        });
    });

    it("gates Sign in with Nextcloud by capability, toggles cancellation cleanly, and syncs fields on success", async () => {
        const { app, plugin } = createTestPlugin();
        vi.spyOn(plugin, "saveData").mockResolvedValue(undefined);
        const tab: VaultDavSettingTab = new VaultDavSettingTab(app, plugin);
        const updateSpy = vi.spyOn(tab, "update");

        // 1. Omitted when serverTarget is "webdav"
        plugin.settings.serverTarget = "webdav";
        const webdavDefs = tab.getSettingDefinitions() as SettingDefinitionGroup[];
        expect(webdavDefs).toHaveLength(9);
        expect((webdavDefs[0]?.items ?? []).map((item) => item.name)).toEqual([
            "Server URL",
            "Username",
            "App password",
            "Remote base directory",
            "Resolved WebDAV URL",
            "Test connection"
        ]);

        // 2. Render for "nextcloud" and verify toggle <-> Cancel sign-in (stays enabled) and second-click abort
        plugin.settings.serverTarget = "nextcloud";
        plugin.settings.url = "https://cloud.example.com";
        const signals: Array<AbortSignal | undefined> = [];
        const resolvers: Array<(ok: boolean) => void> = [];
        const signInSpy = vi
            .spyOn(plugin, "signInWithNextcloud")
            .mockImplementation(
                (signal?: AbortSignal): Promise<boolean> => {
                    signals.push(signal);
                    return new Promise<boolean>((resolve) => {
                        resolvers.push(resolve);
                    });
                }
            );
        const cancelSpy = vi.spyOn(plugin, "cancelSignIn");

        let rendered = renderDeclarativeTab(tab);
        const signInSetting: MockSetting = getSettingByName(
            "Sign in with Nextcloud"
        );
        const buttonComp = signInSetting.buttonComponent;
        expect(buttonComp?.cta).toBe(false);
        expect(buttonComp?.disabled).toBe(false);
        expect(buttonComp?.buttonEl.textContent).toBe("Sign in with Nextcloud");

        const firstClick: Promise<unknown> = Promise.resolve(
            signInSetting.buttonOnClick?.()
        );
        expect(signals).toHaveLength(1);
        expect(signals[0]?.aborted).toBe(false);
        expect(buttonComp?.disabled).toBe(false);
        expect(buttonComp?.buttonEl.textContent).toBe("Cancel sign-in");

        // Second click cancels without starting a second call
        await signInSetting.buttonOnClick?.();
        expect(signInSpy).toHaveBeenCalledTimes(1);
        expect(signals[0]?.aborted).toBe(true);
        expect(buttonComp?.buttonEl.textContent).toBe("Sign in with Nextcloud");
        resolvers[0]?.(false);
        await firstClick;
        expect(buttonComp?.buttonEl.textContent).toBe("Sign in with Nextcloud");

        // 3. Switching serverTarget to "webdav" cancels active sign-in and calls update()
        const targetClick: Promise<unknown> = Promise.resolve(
            signInSetting.buttonOnClick?.()
        );
        expect(signals[1]?.aborted).toBe(false);
        updateSpy.mockClear();
        cancelSpy.mockClear();
        await tab.setControlValue("serverTarget", "webdav");
        expect(signals[1]?.aborted).toBe(true);
        expect(cancelSpy).toHaveBeenCalledTimes(1);
        expect(updateSpy).toHaveBeenCalledTimes(1);
        resolvers[1]?.(false);
        await targetClick;

        updateSpy.mockClear();
        await tab.setControlValue("serverTarget", "nextcloud");
        expect(updateSpy).toHaveBeenCalledTimes(1);

        // 4. Re-render without prior cleanup aborts active sign-in; cleanup prevents mutating detached button
        MockSetting.instances.length = 0;
        rendered = renderDeclarativeTab(tab);
        const signIn2: MockSetting = getSettingByName("Sign in with Nextcloud");
        const rerenderClick: Promise<unknown> = Promise.resolve(
            signIn2.buttonOnClick?.()
        );
        expect(signals[2]?.aborted).toBe(false);
        MockSetting.instances.length = 0;
        rendered = renderDeclarativeTab(tab);
        expect(signals[2]?.aborted).toBe(true);
        resolvers[2]?.(false);
        await rerenderClick;
        expect(signIn2.buttonComponent?.buttonEl.textContent).toBe(
            "Cancel sign-in"
        );

        const signIn3: MockSetting = getSettingByName("Sign in with Nextcloud");
        const cleanupClick: Promise<unknown> = Promise.resolve(
            signIn3.buttonOnClick?.()
        );
        expect(signals[3]?.aborted).toBe(false);
        for (const cleanup of rendered.cleanups) {
            cleanup();
        }
        expect(signals[3]?.aborted).toBe(true);
        // Clicking after disposal is a no-op
        await signIn3.buttonOnClick?.();
        expect(signals).toHaveLength(4);
        resolvers[3]?.(false);
        await cleanupClick;
        expect(signIn3.buttonComponent?.buttonEl.textContent).toBe(
            "Cancel sign-in"
        );

        // 5. hide() aborts active sign-in and suppresses detached DOM mutation
        MockSetting.instances.length = 0;
        renderDeclarativeTab(tab);
        const signIn4: MockSetting = getSettingByName("Sign in with Nextcloud");
        const hideClick: Promise<unknown> = Promise.resolve(
            signIn4.buttonOnClick?.()
        );
        expect(signals[4]?.aborted).toBe(false);
        updateSpy.mockClear();
        tab.hide();
        expect(signals[4]?.aborted).toBe(true);
        resolvers[4]?.(true);
        await hideClick;
        expect(signIn4.buttonComponent?.buttonEl.textContent).toBe(
            "Cancel sign-in"
        );
        expect(updateSpy).not.toHaveBeenCalled();

        // 6. Failure (returns false) resets button text in finally without calling update()
        MockSetting.instances.length = 0;
        renderDeclarativeTab(tab);
        const signIn5: MockSetting = getSettingByName("Sign in with Nextcloud");
        const urlInput: HTMLInputElement | undefined =
            getSettingByName("Server URL").textComponent?.inputEl;
        const userInput: HTMLInputElement | undefined =
            getSettingByName("Username").textComponent?.inputEl;
        const previewEl: Element | null = getSettingByName(
            "Resolved WebDAV URL"
        ).descEl.querySelector(".vaultdav-settings-endpoint-preview");

        updateSpy.mockClear();
        const failClick: Promise<unknown> = Promise.resolve(
            signIn5.buttonOnClick?.()
        );
        resolvers[5]?.(false);
        await failClick;
        expect(signIn5.buttonComponent?.buttonEl.textContent).toBe(
            "Sign in with Nextcloud"
        );
        expect(updateSpy).not.toHaveBeenCalled();

        // 7. Success clears drafts, syncs urlInputEl and usernameInputEl, refreshes preview, and calls update()
        await getSettingByName("Server URL").textOnChange?.("ftp://draft-bad");
        await getSettingByName("Username").textOnChange?.("bad:draft");
        expect(previewEl?.textContent).toBe(
            "Server URL must use http:// or https://."
        );
        updateSpy.mockClear();
        const okClick: Promise<unknown> = Promise.resolve(
            signIn5.buttonOnClick?.()
        );
        plugin.settings.url = "https://cloud.example.com/nc";
        plugin.settings.username = "alice";
        plugin.settings.appPasswordSecret = "vaultdav-app-password";
        resolvers[6]?.(true);
        await okClick;
        expect(signIn5.buttonComponent?.buttonEl.textContent).toBe(
            "Sign in with Nextcloud"
        );
        expect(urlInput?.value).toBe("https://cloud.example.com/nc");
        expect(userInput?.value).toBe("alice");
        expect(previewEl?.textContent).toBe(
            "https://cloud.example.com/nc/remote.php/dav/files/alice/MyVault/"
        );
        expect(updateSpy).toHaveBeenCalledTimes(1);

        // 8. Individual text-control render cleanup detaches urlInputEl and usernameInputEl
        MockSetting.instances.length = 0;
        const detachedRender = renderDeclarativeTab(tab);
        const detachedUrlInput: HTMLInputElement | undefined =
            getSettingByName("Server URL").textComponent?.inputEl;
        const detachedUserInput: HTMLInputElement | undefined =
            getSettingByName("Username").textComponent?.inputEl;
        const signIn6: MockSetting = getSettingByName("Sign in with Nextcloud");
        expect(detachedUrlInput).toBeDefined();
        expect(detachedUserInput).toBeDefined();
        // Run Server URL (0) and Username (2) cleanups without disposing Sign in (1)
        detachedRender.cleanups[0]?.();
        detachedRender.cleanups[2]?.();
        const prevUrlVal: string = detachedUrlInput?.value ?? "";
        const prevUserVal: string = detachedUserInput?.value ?? "";
        const detachedOkClick: Promise<unknown> = Promise.resolve(
            signIn6.buttonOnClick?.()
        );
        plugin.settings.url = "https://cloud.example.com/updated";
        plugin.settings.username = "bob";
        resolvers[7]?.(true);
        await detachedOkClick;
        expect(detachedUrlInput?.value).toBe(prevUrlVal);
        expect(detachedUserInput?.value).toBe(prevUserVal);
        tab.hide();
    });

    it("wires Browse... on Remote base directory to browseRemoteFolders, syncs input and preview, and cleans up on dispose/hide", async () => {
        const { app, plugin } = createTestPlugin();
        plugin.settings.url = "https://cloud.example.com";
        plugin.settings.username = "alice";
        plugin.settings.remoteBaseDir = "InitialDir";
        const saveSettingsSpy = vi
            .spyOn(plugin, "saveSettings")
            .mockResolvedValue(undefined);
        const errorSpy = vi
            .spyOn(log, "error")
            .mockImplementation((): void => undefined);

        const browseCalls: Array<{
            initialPath: string | undefined;
            signal: AbortSignal | undefined;
        }> = [];
        const browseResolvers: Array<(selected: string | null) => void> = [];
        vi.spyOn(plugin, "browseRemoteFolders").mockImplementation(
            (
                initialPath?: string,
                signal?: AbortSignal
            ): Promise<string | null> => {
                browseCalls.push({ initialPath, signal });
                return new Promise<string | null>((resolve) => {
                    browseResolvers.push(resolve);
                });
            }
        );

        const tab: VaultDavSettingTab = new VaultDavSettingTab(app, plugin);
        let rendered = renderDeclarativeTab(tab);

        const dirSetting: MockSetting = getSettingByName(
            "Remote base directory"
        );
        const browseBtn = dirSetting.buttonComponent;
        const dirInput: HTMLInputElement | undefined =
            dirSetting.textComponent?.inputEl;
        const previewEl: Element | null = getSettingByName(
            "Resolved WebDAV URL"
        ).descEl.querySelector(".vaultdav-settings-endpoint-preview");
        expect(browseBtn?.buttonEl.textContent).toBe("Browse...");
        expect(browseBtn?.disabled).toBe(false);
        expect(dirInput?.value).toBe("InitialDir");

        // 1. Clicking Browse... disables button, blocks concurrent clicks, passes current/draft path, clears invalid draft, and updates setting + input + preview
        await dirSetting.textOnChange?.("../invalid");
        expect(previewEl?.classList.contains("is-error")).toBe(true);
        saveSettingsSpy.mockClear();

        const firstClick: Promise<unknown> = Promise.resolve(
            dirSetting.buttonOnClick?.()
        );
        await dirSetting.buttonOnClick?.();
        expect(browseBtn?.disabled).toBe(true);
        expect(browseCalls).toHaveLength(1);
        expect(browseCalls[0]?.initialPath).toBe("../invalid");
        expect(browseCalls[0]?.signal?.aborted).toBe(false);

        browseResolvers[0]?.("  /Picked//Folder/  ");
        await firstClick;
        expect(browseBtn?.disabled).toBe(false);
        expect(plugin.settings.remoteBaseDir).toBe("Picked/Folder");
        expect(dirInput?.value).toBe("Picked/Folder");
        expect(previewEl?.classList.contains("is-error")).toBe(false);
        expect(previewEl?.textContent).toBe(
            "https://cloud.example.com/remote.php/dav/files/alice/Picked/Folder/"
        );
        expect(saveSettingsSpy).toHaveBeenCalledTimes(1);

        // 2. Cancelling (null) preserves setting and skips saveSettings
        saveSettingsSpy.mockClear();
        const cancelClick: Promise<unknown> = Promise.resolve(
            dirSetting.buttonOnClick?.()
        );
        expect(browseBtn?.disabled).toBe(true);
        browseResolvers[1]?.(null);
        await cancelClick;
        expect(browseBtn?.disabled).toBe(false);
        expect(plugin.settings.remoteBaseDir).toBe("Picked/Folder");
        expect(dirInput?.value).toBe("Picked/Folder");
        expect(saveSettingsSpy).not.toHaveBeenCalled();

        // 3. Save rejection is caught and logged without unhandled rejection
        saveSettingsSpy.mockRejectedValueOnce(new Error("Disk full"));
        const failSaveClick: Promise<unknown> = Promise.resolve(
            dirSetting.buttonOnClick?.()
        );
        browseResolvers[2]?.("NextFolder");
        await failSaveClick;
        expect(plugin.settings.remoteBaseDir).toBe("NextFolder");
        expect(dirInput?.value).toBe("NextFolder");
        expect(errorSpy).toHaveBeenCalledWith(
            'Failed to save setting "remoteBaseDir":',
            expect.any(Error)
        );

        // 4. Disposing render cleanup aborts active browse signal and skips mutating detached controls/settings
        saveSettingsSpy.mockClear();
        const disposeClick: Promise<unknown> = Promise.resolve(
            dirSetting.buttonOnClick?.()
        );
        expect(browseCalls[3]?.signal?.aborted).toBe(false);
        for (const fn of rendered.cleanups) {
            fn();
        }
        expect(browseCalls[3]?.signal?.aborted).toBe(true);
        browseResolvers[3]?.("LateFolder");
        await disposeClick;
        expect(plugin.settings.remoteBaseDir).toBe("NextFolder");
        expect(dirInput?.value).toBe("NextFolder");
        expect(saveSettingsSpy).not.toHaveBeenCalled();

        // 5. hide() also aborts active browse modal when cleanup was not invoked directly
        MockSetting.instances.length = 0;
        rendered = renderDeclarativeTab(tab);
        const dirSetting2: MockSetting = getSettingByName(
            "Remote base directory"
        );
        const hideClick: Promise<unknown> = Promise.resolve(
            dirSetting2.buttonOnClick?.()
        );
        expect(browseCalls[4]?.signal?.aborted).toBe(false);
        tab.hide();
        expect(browseCalls[4]?.signal?.aborted).toBe(true);
        browseResolvers[4]?.("AfterHideFolder");
        await hideClick;
        expect(plugin.settings.remoteBaseDir).toBe("NextFolder");
        expect(saveSettingsSpy).not.toHaveBeenCalled();
    });

    it("sanitizes opt-in configuration sync toggles strictly, exposes declarative controls, and keeps remoteBaseDir excluding configDir", async () => {
        for (const sanitizer of [
            sanitizeSyncConfigAppearance,
            sanitizeSyncConfigCoreSettings,
            sanitizeSyncConfigPluginList
        ]) {
            expect(sanitizer(true)).toBe(true);
            expect(sanitizer(false)).toBe(false);
            expect(sanitizer("true")).toBe(false);
            expect(sanitizer(1)).toBe(false);
            expect(sanitizer(null)).toBe(false);
            expect(sanitizer(undefined)).toBe(false);
        }

        // Prototype-inherited config sync flags must be ignored
        const inherited: Record<string, unknown> = Object.create({
            syncConfigAppearance: true,
            syncConfigCoreSettings: true,
            syncConfigPluginList: true
        }) as Record<string, unknown>;
        const sanitizedInherited = sanitizeSettings(inherited, ".obsidian");
        expect(sanitizedInherited.syncConfigAppearance).toBe(false);
        expect(sanitizedInherited.syncConfigCoreSettings).toBe(false);
        expect(sanitizedInherited.syncConfigPluginList).toBe(false);

        // sanitizeRemoteBaseDir must always reject <configDir> even when all config sync flags are true
        expect(sanitizeRemoteBaseDir(".obsidian", ".obsidian")).toBe("");
        expect(
            sanitizeRemoteBaseDir(".obsidian/snippets", ".obsidian")
        ).toBe("");
        expect(
            sanitizeSettings(
                {
                    remoteBaseDir: "custom-cfg/appearance.json",
                    syncConfigAppearance: true,
                    syncConfigCoreSettings: true,
                    syncConfigPluginList: true
                },
                "custom-cfg"
            )
        ).toMatchObject({
            remoteBaseDir: "",
            syncConfigAppearance: true,
            syncConfigCoreSettings: true,
            syncConfigPluginList: true
        });

        const { app, plugin } = createTestPlugin(".obsidian");
        const saveSettingsSpy = vi
            .spyOn(plugin, "saveSettings")
            .mockResolvedValue(undefined);
        const tab: VaultDavSettingTab = new VaultDavSettingTab(app, plugin);
        const { groups } = renderDeclarativeTab(tab);
        const configSyncGroup: SettingDefinitionGroup | undefined = groups[5];
        expect(configSyncGroup?.heading).toBe("Configuration sync");
        expect(configSyncGroup?.items).toEqual([
            {
                control: {
                    defaultValue: false,
                    key: "syncConfigAppearance",
                    type: "toggle"
                },
                desc: "Sync appearance.json, themes, and snippets across devices (disabled by default; credentials, workspaces, and plugin data remain permanently excluded).",
                name: "Sync appearance and snippets"
            },
            {
                control: {
                    defaultValue: false,
                    key: "syncConfigCoreSettings",
                    type: "toggle"
                },
                desc: "Sync app.json, core-plugins.json, and hotkeys.json across devices (disabled by default; credentials, workspaces, and plugin data remain permanently excluded).",
                name: "Sync core settings and hotkeys"
            },
            {
                control: {
                    defaultValue: false,
                    key: "syncConfigPluginList",
                    type: "toggle"
                },
                desc: "Sync community-plugins.json (enabled plugin list only; disabled by default; plugin files, plugin data, credentials, and workspaces remain permanently excluded).",
                name: "Sync community plugin list"
            }
        ]);

        // setControlValue enforces strict booleans and persists changes
        expect(tab.getControlValue("syncConfigAppearance")).toBe(false);
        expect(tab.getControlValue("syncConfigCoreSettings")).toBe(false);
        expect(tab.getControlValue("syncConfigPluginList")).toBe(false);

        await tab.setControlValue("syncConfigAppearance", true);
        await tab.setControlValue("syncConfigCoreSettings", "true");
        await tab.setControlValue("syncConfigPluginList", true);
        expect(plugin.settings.syncConfigAppearance).toBe(true);
        expect(plugin.settings.syncConfigCoreSettings).toBe(false);
        expect(plugin.settings.syncConfigPluginList).toBe(true);
        expect(tab.getControlValue("syncConfigAppearance")).toBe(true);
        expect(tab.getControlValue("syncConfigCoreSettings")).toBe(false);
        expect(tab.getControlValue("syncConfigPluginList")).toBe(true);

        await tab.setControlValue("syncConfigCoreSettings", true);
        await tab.setControlValue("syncConfigAppearance", false);
        expect(plugin.settings.syncConfigAppearance).toBe(false);
        expect(plugin.settings.syncConfigCoreSettings).toBe(true);
        expect(saveSettingsSpy).toHaveBeenCalledTimes(5);
    });

    it("rejects unsafe raw server pathname segments and enforces MAX_* length bounds across URL, username, and appPassword sanitizers", () => {
        expect(MAX_SERVER_URL_LENGTH).toBe(2048);
        expect(MAX_USERNAME_LENGTH).toBe(256);
        expect(MAX_APP_PASSWORD_LENGTH).toBe(4096);

        // Unsafe raw pathname segments rejected uniformly by sanitizeServerUrl() and resolveWebDavUrlPreview()
        for (const unsafeUrl of [
            "https://cloud.example.com/a/../b",
            "https://cloud.example.com/.",
            "https://cloud.example.com/%2e%2e/secret",
            "https://cloud.example.com/a%2fb",
            "https://cloud.example.com/a%5cb",
            "https://cloud.example.com/a%00b",
            "https://cloud.example.com/bad%ZZseg",
            "https://cloud.example.com/foo:bar",
            "https://cloud.example.com/trailing.",
            "https://cloud.example.com/trailing%20",
            "https://cloud.example.com/__proto__/dav"
        ]) {
            expect(
                sanitizeServerUrl(unsafeUrl),
                `sanitizeServerUrl must reject "${unsafeUrl}"`
            ).toBe("");
            for (const targetId of ["nextcloud", "webdav"] as const) {
                expect(
                    resolveWebDavUrlPreview(
                        unsafeUrl,
                        "alice",
                        "Vault",
                        "Vault",
                        ".obsidian",
                        targetId
                    ),
                    `resolveWebDavUrlPreview(${targetId}) must reject "${unsafeUrl}"`
                ).toEqual({
                    isError: true,
                    isReady: false,
                    text: "Enter a valid server URL (http:// or https://)."
                });
                // Even with empty username on Nextcloud, invalid server pathname surfaces URL error
                expect(
                    resolveWebDavUrlPreview(
                        unsafeUrl,
                        "",
                        "",
                        "Vault",
                        ".obsidian",
                        targetId
                    ),
                    `resolveWebDavUrlPreview(${targetId}, empty user) must reject "${unsafeUrl}"`
                ).toEqual({
                    isError: true,
                    isReady: false,
                    text: "Enter a valid server URL (http:// or https://)."
                });
            }
        }

        // Exact MAX_SERVER_URL_LENGTH boundary accepted; +1 rejected; bare host exceeding limit after https:// prepend rejected
        const prefix: string = "https://cloud.example.com/";
        const maxLenUrl: string = `${prefix}${"a".repeat(MAX_SERVER_URL_LENGTH - prefix.length)}`;
        expect(maxLenUrl.length).toBe(MAX_SERVER_URL_LENGTH);
        expect(sanitizeServerUrl(maxLenUrl)).toBe(maxLenUrl);
        expect(sanitizeServerUrl(`  ${maxLenUrl}  `)).toBe(maxLenUrl);
        expect(sanitizeServerUrl(`${maxLenUrl}a`)).toBe("");
        expect(
            resolveWebDavUrlPreview(
                `${maxLenUrl}a`,
                "alice",
                "Vault",
                "Vault",
                ".obsidian",
                "nextcloud"
            )
        ).toEqual({
            isError: true,
            isReady: false,
            text: "Enter a valid server URL (http:// or https://)."
        });
        const barePrefix: string = "cloud.example.com/";
        const bareOverflowUrl: string = `${barePrefix}${"a".repeat(MAX_SERVER_URL_LENGTH - barePrefix.length)}`;
        expect(bareOverflowUrl.length).toBe(MAX_SERVER_URL_LENGTH);
        expect(sanitizeServerUrl(bareOverflowUrl)).toBe("");
        expect(
            resolveWebDavUrlPreview(
                bareOverflowUrl,
                "alice",
                "Vault",
                "Vault",
                ".obsidian",
                "nextcloud"
            )
        ).toEqual({
            isError: true,
            isReady: false,
            text: "Enter a valid server URL (http:// or https://)."
        });

        // Exact MAX_USERNAME_LENGTH boundary accepted; +1 rejected
        const maxUser: string = "u".repeat(MAX_USERNAME_LENGTH);
        expect(sanitizeUsername(maxUser)).toBe(maxUser);
        expect(sanitizeUsername(`  ${maxUser}  `)).toBe(maxUser);
        expect(sanitizeUsername(`${maxUser}u`)).toBe("");
        expect(
            resolveWebDavUrlPreview(
                "https://cloud.example.com",
                `${maxUser}u`,
                "Vault",
                "Vault",
                ".obsidian"
            )
        ).toEqual({
            isError: true,
            isReady: false,
            text: "Username must not contain colons, slashes, or control characters."
        });

        // Exact MAX_APP_PASSWORD_LENGTH boundary accepted; +1 rejected
        const maxPass: string = "p".repeat(MAX_APP_PASSWORD_LENGTH);
        expect(sanitizeAppPassword(maxPass)).toBe(maxPass);
        expect(sanitizeAppPassword(`  ${maxPass}  `)).toBe(maxPass);
        expect(sanitizeAppPassword(`${maxPass}p`)).toBe("");
        expect(sanitizeAppPassword("   ")).toBe("");
        expect(sanitizeAppPassword("bad\x00pw")).toBe("");
    });

    it("detects malformed @ URL credentials in hasEmbeddedUrlCredentials() and scrubs them in SettingsStore.loadSettings()", async () => {
        for (const malformedCredUrl of [
            "https://alice:sec\\ret@cloud.example.com",
            "https://@cloud.example.com",
            "@cloud.example.com",
            "https://cloud.example.com\\@evil.com"
        ]) {
            expect(
                hasEmbeddedUrlCredentials(malformedCredUrl),
                `hasEmbeddedUrlCredentials must detect "${malformedCredUrl}"`
            ).toBe(true);
            expect(
                sanitizeServerUrl(malformedCredUrl),
                `sanitizeServerUrl must reject "${malformedCredUrl}"`
            ).toBe("");
        }

        const { plugin } = createTestPlugin();
        const saveDataSpy = vi
            .spyOn(plugin, "saveData")
            .mockResolvedValue(undefined);

        for (const rawUrl of [
            "https://alice:sec\\ret@cloud.example.com",
            "https://@cloud.example.com",
            "https://alice:pw/slash@cloud.example.com"
        ]) {
            saveDataSpy.mockClear();
            vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
                url: rawUrl,
                username: "alice"
            });
            await plugin.loadSettings();
            expect(plugin.settings.url, `rawUrl "${rawUrl}" must sanitize to empty`).toBe("");
            expect(
                saveDataSpy,
                `rawUrl "${rawUrl}" must be scrubbed from data.json`
            ).toHaveBeenCalledTimes(1);
        }

        // Valid URL with @ in pathname must NOT trigger startup scrub write
        saveDataSpy.mockClear();
        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            url: "https://cloud.example.com/users/alice@example.com",
            username: "alice"
        });
        await plugin.loadSettings();
        expect(plugin.settings.url).toBe(
            "https://cloud.example.com/users/alice@example.com"
        );
        expect(saveDataSpy).not.toHaveBeenCalled();
    });

    it("omits raw errors in migrateLegacyAppPassword() and readSecretPassword() and supports atomic rollback in storeAppPasswordWithRollback()/restoreAppPassword()", async () => {
        const errorSpy = vi
            .spyOn(log, "error")
            .mockImplementation((): void => undefined);
        const warnSpy = vi
            .spyOn(log, "warn")
            .mockImplementation((): void => undefined);

        const secretStorage: MockSecretStorage = new MockSecretStorage();
        let storageRef: MockSecretStorage | null = secretStorage;
        let loadedPayload: unknown = {};
        const saveDataMock = vi.fn(async (): Promise<void> => undefined);
        const store: SettingsStore = new SettingsStore({
            getConfigDir: (): string => ".obsidian",
            getLifecycleVersion: (): number => 1,
            getSecretStorage: () =>
                storageRef as unknown as App["secretStorage"],
            getVaultName: (): string => "MyVault",
            isUnloaded: (): boolean => false,
            loadData: async (): Promise<unknown> => loadedPayload,
            saveData: saveDataMock
        });

        // 1. migrateLegacyAppPassword() never logs raw err or plaintext legacy password
        const legacySecret: string = "LEGACY-PLAINTEXT-PW-42";
        vi.spyOn(secretStorage, "setSecret").mockImplementationOnce((): never => {
            throw new Error(`keychain write failed for ${legacySecret}`);
        });
        loadedPayload = {
            appPassword: legacySecret,
            url: "https://cloud.example.com",
            username: "alice"
        };
        let appliedSettings = { ...DEFAULT_SETTINGS };
        await store.loadSettings((next) => {
            appliedSettings = next;
        });
        expect(appliedSettings.appPasswordSecret).toBe("");
        expect(saveDataMock).not.toHaveBeenCalled();
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(errorSpy).toHaveBeenCalledWith(
            "Failed to migrate legacy app password to secret storage."
        );
        expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(legacySecret);

        // 2. readSecretPassword() never logs raw err or stored password
        const storedSecret: string = "STORED-SECRET-PW-99";
        vi.spyOn(secretStorage, "getSecret").mockImplementationOnce((): never => {
            throw new Error(`keychain read error exposing ${storedSecret}`);
        });
        warnSpy.mockClear();
        expect(
            store.getAppPassword({
                ...DEFAULT_SETTINGS,
                appPasswordSecret: "vaultdav-app-password"
            })
        ).toBe("");
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledWith(
            "Failed to read app password from secret storage."
        );
        expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(storedSecret);

        // 3. storeAppPassword() 1-arg backward compatibility + storeAppPasswordWithRollback() new slot
        const newSlotStored: StoredAppPasswordResult | null =
            store.storeAppPasswordWithRollback("first-pw");
        expect(newSlotStored).toEqual({
            previousSecretValue: null,
            reusedExistingSlot: false,
            secretId: "vaultdav-app-password"
        });
        expect(secretStorage.getSecret("vaultdav-app-password")).toBe("first-pw");
        expect(store.storeAppPassword("second-pw")).toBe("vaultdav-app-password-2");

        // Restoring a non-reused slot is a no-op returning false without calling setSecret
        const setSpy = vi.spyOn(secretStorage, "setSecret");
        setSpy.mockClear();
        expect(store.restoreAppPassword(newSlotStored!)).toBe(false);
        expect(setSpy).not.toHaveBeenCalled();

        // 4. Overwriting an existing populated slot captures previousSecretValue and restoreAppPassword() rolls it back
        const overwritten: StoredAppPasswordResult | null =
            store.storeAppPasswordWithRollback("new-pw", "vaultdav-app-password");
        expect(overwritten).toEqual({
            previousSecretValue: "first-pw",
            reusedExistingSlot: true,
            secretId: "vaultdav-app-password"
        });
        expect(secretStorage.getSecret("vaultdav-app-password")).toBe("new-pw");
        expect(store.restoreAppPassword(overwritten!)).toBe(true);
        expect(secretStorage.getSecret("vaultdav-app-password")).toBe("first-pw");

        // 5. Overwriting an existing empty slot has previousSecretValue: null; restoreAppPassword() is a no-op
        const emptyExisting: StoredAppPasswordResult | null =
            store.storeAppPasswordWithRollback("brand-new", "custom-empty-slot");
        expect(emptyExisting).toEqual({
            previousSecretValue: null,
            reusedExistingSlot: true,
            secretId: "custom-empty-slot"
        });
        setSpy.mockClear();
        expect(store.restoreAppPassword(emptyExisting!)).toBe(false);
        expect(setSpy).not.toHaveBeenCalled();

        // 6. restoreAppPassword() fails closed without leaking password on throw, read-back mismatch, invalid ID, or missing storage
        const secretToRestore: string = "PREVIOUS-SECRET-DO-NOT-LEAK";
        const rollbackTarget: StoredAppPasswordResult = {
            previousSecretValue: secretToRestore,
            reusedExistingSlot: true,
            secretId: "vaultdav-app-password"
        };
        errorSpy.mockClear();
        setSpy.mockImplementationOnce((): never => {
            throw new Error(`write error for ${secretToRestore}`);
        });
        expect(store.restoreAppPassword(rollbackTarget)).toBe(false);
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(secretToRestore);

        errorSpy.mockClear();
        vi.spyOn(secretStorage, "getSecret").mockReturnValueOnce("corrupted-val");
        expect(store.restoreAppPassword(rollbackTarget)).toBe(false);
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(secretToRestore);

        expect(
            store.restoreAppPassword({
                previousSecretValue: secretToRestore,
                reusedExistingSlot: true,
                secretId: "INVALID_ID!"
            })
        ).toBe(false);

        storageRef = null;
        expect(store.restoreAppPassword(rollbackTarget)).toBe(false);
        expect(store.storeAppPasswordWithRollback("pw", "vaultdav-app-password")).toBeNull();

        errorSpy.mockRestore();
        warnSpy.mockRestore();
    });

    it("cleans up Server URL blur listeners and all custom render slots idempotently on re-render and hide()", async () => {
        const { app, plugin } = createTestPlugin();
        vi.spyOn(plugin, "saveSettings").mockResolvedValue(undefined);
        const tab: VaultDavSettingTab = new VaultDavSettingTab(app, plugin);

        // 1. hide() without invoking returned cleanups detaches Server URL blur listener
        renderDeclarativeTab(tab);
        const firstUrlInput: HTMLInputElement | undefined =
            getSettingByName("Server URL").textComponent?.inputEl;
        expect(firstUrlInput).toBeDefined();
        tab.hide();
        if (firstUrlInput !== undefined) {
            firstUrlInput.value = "example.org";
            firstUrlInput.dispatchEvent(new Event("blur"));
            expect(firstUrlInput.value).toBe("example.org");
        }

        // 2. Re-rendering without prior cleanup detaches old blur listener, and calling stale cleanup later does not clobber active render
        MockSetting.instances.length = 0;
        const firstRender = renderDeclarativeTab(tab);
        const staleUrlInput: HTMLInputElement | undefined =
            getSettingByName("Server URL").textComponent?.inputEl;
        const staleUserInput: HTMLInputElement | undefined =
            getSettingByName("Username").textComponent?.inputEl;

        MockSetting.instances.length = 0;
        const secondRender = renderDeclarativeTab(tab);
        const activeUrlSetting: MockSetting = getSettingByName("Server URL");
        const activePreviewEl: Element | null = getSettingByName(
            "Resolved WebDAV URL"
        ).descEl.querySelector(".vaultdav-settings-endpoint-preview");

        // Stale blur listener from first render was already removed on re-render
        if (staleUrlInput !== undefined) {
            staleUrlInput.value = "stale.example.org";
            staleUrlInput.dispatchEvent(new Event("blur"));
            expect(staleUrlInput.value).toBe("stale.example.org");
        }

        // Enter invalid draft in active render, then call stale cleanups from first render — must NOT clobber active draft or preview
        await activeUrlSetting.textOnChange?.("ftp://active-draft.example.com");
        expect(activePreviewEl?.textContent).toBe(
            "Server URL must use http:// or https://."
        );
        for (const staleCleanup of firstRender.cleanups) {
            staleCleanup();
        }
        // Refreshing active preview via username input still sees active invalid URL draft
        await getSettingByName("Username").textOnChange?.("alice");
        expect(activePreviewEl?.textContent).toBe(
            "Server URL must use http:// or https://."
        );
        expect(staleUserInput).toBeDefined();

        // Calling active cleanups twice is idempotent
        for (const activeCleanup of secondRender.cleanups) {
            activeCleanup();
            activeCleanup();
        }
        tab.hide();
    });

    it("cancels in-flight Login Flow v2 when Server URL changes without disposing the Sign in button", async () => {
        const { app, plugin } = createTestPlugin();
        vi.spyOn(plugin, "saveSettings").mockResolvedValue(undefined);
        plugin.settings.url = "https://cloud-a.example.com";

        const signals: Array<AbortSignal | undefined> = [];
        const resolvers: Array<(ok: boolean) => void> = [];
        const signInSpy = vi
            .spyOn(plugin, "signInWithNextcloud")
            .mockImplementation(
                (signal?: AbortSignal): Promise<boolean> => {
                    signals.push(signal);
                    return new Promise<boolean>((resolve) => {
                        resolvers.push(resolve);
                    });
                }
            );
        const cancelSpy = vi.spyOn(plugin, "cancelSignIn");

        const tab: VaultDavSettingTab = new VaultDavSettingTab(app, plugin);
        const updateSpy = vi.spyOn(tab, "update");
        renderDeclarativeTab(tab);

        const urlSetting: MockSetting = getSettingByName("Server URL");
        const signInSetting: MockSetting = getSettingByName(
            "Sign in with Nextcloud"
        );
        const signInBtn = signInSetting.buttonComponent;

        // Start sign-in against cloud-a
        const firstFlow: Promise<unknown> = Promise.resolve(
            signInSetting.buttonOnClick?.()
        );
        expect(signals).toHaveLength(1);
        expect(signals[0]?.aborted).toBe(false);
        expect(signInBtn?.buttonEl.textContent).toBe("Cancel sign-in");

        // Typing whitespace-only variation of the SAME URL must NOT cancel sign-in
        cancelSpy.mockClear();
        await urlSetting.textOnChange?.("  https://cloud-a.example.com  ");
        expect(signals[0]?.aborted).toBe(false);
        expect(cancelSpy).not.toHaveBeenCalled();
        expect(signInBtn?.buttonEl.textContent).toBe("Cancel sign-in");

        // Changing Server URL cancels active sign-in, calls plugin.cancelSignIn(), and resets button text without disposing button
        await urlSetting.textOnChange?.("https://cloud-b.example.com");
        expect(signals[0]?.aborted).toBe(true);
        expect(cancelSpy).toHaveBeenCalledTimes(1);
        expect(signInBtn?.buttonEl.textContent).toBe("Sign in with Nextcloud");

        // Even if the aborted first flow resolves true later, it must NOT trigger syncSignInSuccessFields()/update()
        updateSpy.mockClear();
        resolvers[0]?.(true);
        await firstFlow;
        expect(updateSpy).not.toHaveBeenCalled();

        // Clicking the SAME Sign in button immediately starts a fresh flow for cloud-b
        const secondFlow: Promise<unknown> = Promise.resolve(
            signInSetting.buttonOnClick?.()
        );
        expect(signInSpy).toHaveBeenCalledTimes(2);
        expect(signals[1]?.aborted).toBe(false);
        expect(signInBtn?.buttonEl.textContent).toBe("Cancel sign-in");

        resolvers[1]?.(false);
        await secondFlow;
        expect(signInBtn?.buttonEl.textContent).toBe("Sign in with Nextcloud");
        tab.hide();
    });

    it("returns persistence status from persistSettingsData(), enforces CAS in restoreAppPassword(), and serializes runSerializedSettingsMutation() with live snapshots", async () => {
        const secretStorage: MockSecretStorage = new MockSecretStorage();
        let unloaded: boolean = false;
        let lifecycleVersion: number = 1;
        const savedSnapshots: Array<Record<string, unknown>> = [];
        let releaseFirstSave!: () => void;
        let firstSavePending: boolean = false;
        const saveDataMock = vi.fn(async (data: unknown): Promise<void> => {
            if (firstSavePending) {
                firstSavePending = false;
                await new Promise<void>((resolve) => {
                    releaseFirstSave = resolve;
                });
            }
            savedSnapshots.push({ ...(data as Record<string, unknown>) });
        });
        const store: SettingsStore = new SettingsStore({
            getConfigDir: (): string => ".obsidian",
            getLifecycleVersion: (): number => lifecycleVersion,
            getSecretStorage: () =>
                secretStorage as unknown as App["secretStorage"],
            getVaultName: (): string => "MyVault",
            isUnloaded: (): boolean => unloaded,
            loadData: async (): Promise<unknown> => ({}),
            saveData: saveDataMock
        });

        // 1. persistSettingsData() returns true when written and false when unloaded or skipped on reload
        expect(await store.persistSettingsData({ ...DEFAULT_SETTINGS })).toBe(
            true
        );
        unloaded = true;
        expect(await store.persistSettingsData({ ...DEFAULT_SETTINGS })).toBe(
            false
        );
        unloaded = false;

        firstSavePending = true;
        const firstWrite: Promise<boolean> = store.persistSettingsData({
            ...DEFAULT_SETTINGS,
            syncInterval: 5
        });
        const queuedWrite: Promise<boolean> = store.persistSettingsData({
            ...DEFAULT_SETTINGS,
            syncInterval: 10
        });
        lifecycleVersion = 2;
        releaseFirstSave();
        expect(await firstWrite).toBe(true);
        expect(await queuedWrite).toBe(false);

        // 2. restoreAppPassword() CAS guard prevents clobbering a newer unrelated secret write
        secretStorage.setSecret("slot-a", "prior-password");
        const stored: StoredAppPasswordResult | null =
            store.storeAppPasswordWithRollback("signin-password", "slot-a");
        expect(stored).not.toBeNull();
        expect(secretStorage.getSecret("slot-a")).toBe("signin-password");

        secretStorage.setSecret("slot-a", "newer-unrelated-password");
        expect(store.restoreAppPassword(stored!, "signin-password")).toBe(
            false
        );
        expect(secretStorage.getSecret("slot-a")).toBe(
            "newer-unrelated-password"
        );

        secretStorage.setSecret("slot-a", "signin-password");
        expect(store.restoreAppPassword(stored!, "signin-password")).toBe(true);
        expect(secretStorage.getSecret("slot-a")).toBe("prior-password");

        // 3. runSerializedSettingsMutation() + persistSettingsData(() => live) preserve concurrent changes without stale overwrite
        const liveSettings = { ...DEFAULT_SETTINGS };
        savedSnapshots.length = 0;
        firstSavePending = true;
        const mutationPromise: Promise<boolean> =
            store.runSerializedSettingsMutation(async (persistSnapshot) => {
                const candidate = {
                    ...liveSettings,
                    ignorePatterns: "/a.md"
                };
                const ok: boolean = await persistSnapshot(candidate);
                if (ok) {
                    liveSettings.ignorePatterns = "/a.md";
                }
                return ok;
            });
        liveSettings.syncInterval = 20;
        const liveSavePromise: Promise<boolean> = store.persistSettingsData(
            () => liveSettings
        );
        releaseFirstSave();
        expect(await mutationPromise).toBe(true);
        expect(await liveSavePromise).toBe(true);
        expect(savedSnapshots).toHaveLength(2);
        expect(savedSnapshots[1]).toMatchObject({
            ignorePatterns: "/a.md",
            syncInterval: 20
        });
    });

    it("sanitizes debugLogging, maxConcurrency, and requestTimeoutSeconds, validates all numeric controls inline, and refreshes DOM on syncDirection changes", async () => {
        // 1. Direct sanitizer boundary and hostile-input checks
        expect(sanitizeDebugLogging(true)).toBe(true);
        expect(sanitizeDebugLogging(false)).toBe(false);
        expect(sanitizeDebugLogging("true")).toBe(false);
        expect(sanitizeDebugLogging(1)).toBe(false);
        expect(sanitizeDebugLogging(null)).toBe(false);

        expect(sanitizeMaxConcurrency(1)).toBe(1);
        expect(sanitizeMaxConcurrency(3.9)).toBe(3);
        expect(sanitizeMaxConcurrency(5)).toBe(5);
        expect(sanitizeMaxConcurrency(99)).toBe(MAX_CONCURRENCY);
        expect(sanitizeMaxConcurrency(0)).toBe(DEFAULT_CONCURRENCY);
        expect(sanitizeMaxConcurrency(-2)).toBe(DEFAULT_CONCURRENCY);
        expect(sanitizeMaxConcurrency(Number.NaN)).toBe(DEFAULT_CONCURRENCY);
        expect(sanitizeMaxConcurrency(Number.POSITIVE_INFINITY)).toBe(
            DEFAULT_CONCURRENCY
        );
        expect(sanitizeMaxConcurrency("3")).toBe(DEFAULT_CONCURRENCY);

        expect(sanitizeRequestTimeoutSeconds(5)).toBe(5);
        expect(sanitizeRequestTimeoutSeconds(45.8)).toBe(45);
        expect(sanitizeRequestTimeoutSeconds(300)).toBe(300);
        expect(sanitizeRequestTimeoutSeconds(9999)).toBe(
            MAX_REQUEST_TIMEOUT_SECONDS
        );
        expect(sanitizeRequestTimeoutSeconds(4)).toBe(
            DEFAULT_REQUEST_TIMEOUT_SECONDS
        );
        expect(sanitizeRequestTimeoutSeconds(0)).toBe(
            DEFAULT_REQUEST_TIMEOUT_SECONDS
        );
        expect(sanitizeRequestTimeoutSeconds(-10)).toBe(
            DEFAULT_REQUEST_TIMEOUT_SECONDS
        );
        expect(sanitizeRequestTimeoutSeconds(Number.NaN)).toBe(
            DEFAULT_REQUEST_TIMEOUT_SECONDS
        );
        expect(sanitizeRequestTimeoutSeconds(Number.POSITIVE_INFINITY)).toBe(
            DEFAULT_REQUEST_TIMEOUT_SECONDS
        );

        // Prototype-inherited values must be ignored by sanitizeSettings()
        const inherited: Record<string, unknown> = Object.create({
            debugLogging: true,
            maxConcurrency: 1,
            requestTimeoutSeconds: 120
        }) as Record<string, unknown>;
        expect(sanitizeSettings(inherited, ".obsidian")).toMatchObject({
            debugLogging: false,
            maxConcurrency: DEFAULT_CONCURRENCY,
            requestTimeoutSeconds: DEFAULT_REQUEST_TIMEOUT_SECONDS
        });

        // 2. validateIntegerRange rejects floats, empty/non-numeric strings, NaN, Infinity, and out-of-range numbers
        expect(validateIntegerRange(5, 1, 5)).toBeUndefined();
        expect(validateIntegerRange("5", 1, 5)).toBeUndefined();
        expect(validateIntegerRange(0, 1, 5)).toBe(
            "Enter a whole number between 1 and 5."
        );
        expect(validateIntegerRange(6, 1, 5)).toBe(
            "Enter a whole number between 1 and 5."
        );
        expect(validateIntegerRange(2.5, 1, 5)).toBe(
            "Enter a whole number between 1 and 5."
        );
        expect(validateIntegerRange(Number.NaN, 1, 5)).toBe(
            "Enter a whole number between 1 and 5."
        );
        expect(validateIntegerRange(Number.POSITIVE_INFINITY, 1, 5)).toBe(
            "Enter a whole number between 1 and 5."
        );
        expect(validateIntegerRange("", 1, 5)).toBe(
            "Enter a whole number between 1 and 5."
        );
        expect(validateIntegerRange(null, 1, 5)).toBe(
            "Enter a whole number between 1 and 5."
        );

        // 3. Every numeric setting control exposes a working inline validate() matching its [min, max] bounds
        const { app, plugin } = createTestPlugin();
        const saveSpy = vi
            .spyOn(plugin, "saveSettings")
            .mockResolvedValue(undefined);
        const tab: VaultDavSettingTab = new VaultDavSettingTab(app, plugin);
        const refreshSpy = vi.spyOn(tab, "refreshDomState");
        const { groups } = renderDeclarativeTab(tab);

        let validatedNumericCount: number = 0;
        for (const group of groups) {
            for (const item of group.items ?? []) {
                if ("control" in item && item.control?.type === "number") {
                    const numControl = item.control;
                    validatedNumericCount += 1;
                    expect(typeof numControl.validate).toBe("function");
                    const min: number = numControl.min ?? 0;
                    const max: number = numControl.max ?? 0;
                    expect(numControl.validate?.(min)).toBeUndefined();
                    expect(numControl.validate?.(max)).toBeUndefined();
                    expect(numControl.validate?.(min - 1)).toBe(
                        `Enter a whole number between ${min} and ${max}.`
                    );
                    expect(numControl.validate?.(max + 1)).toBe(
                        `Enter a whole number between ${min} and ${max}.`
                    );
                    expect(numControl.validate?.(min + 0.5)).toBe(
                        `Enter a whole number between ${min} and ${max}.`
                    );
                    expect(numControl.validate?.(Number.NaN)).toBe(
                        `Enter a whole number between ${min} and ${max}.`
                    );
                }
            }
        }
        expect(validatedNumericCount).toBe(12);

        // 4. getControlValue / setControlValue round-trips and syncDirection refreshes DOM state
        await tab.setControlValue("debugLogging", true);
        expect(tab.getControlValue("debugLogging")).toBe(true);
        await tab.setControlValue("debugLogging", "true");
        expect(tab.getControlValue("debugLogging")).toBe(false);

        await tab.setControlValue("maxConcurrency", "2");
        expect(tab.getControlValue("maxConcurrency")).toBe(2);
        await tab.setControlValue("maxConcurrency", 99);
        expect(tab.getControlValue("maxConcurrency")).toBe(MAX_CONCURRENCY);
        await tab.setControlValue("maxConcurrency", 0);
        expect(tab.getControlValue("maxConcurrency")).toBe(DEFAULT_CONCURRENCY);

        await tab.setControlValue("requestTimeoutSeconds", "90");
        expect(tab.getControlValue("requestTimeoutSeconds")).toBe(90);
        await tab.setControlValue("requestTimeoutSeconds", 1000);
        expect(tab.getControlValue("requestTimeoutSeconds")).toBe(
            MAX_REQUEST_TIMEOUT_SECONDS
        );
        await tab.setControlValue("requestTimeoutSeconds", 2);
        expect(tab.getControlValue("requestTimeoutSeconds")).toBe(
            DEFAULT_REQUEST_TIMEOUT_SECONDS
        );

        refreshSpy.mockClear();
        await tab.setControlValue("syncDirection", "download_only");
        expect(tab.getControlValue("syncDirection")).toBe("download_only");
        expect(refreshSpy).toHaveBeenCalledTimes(1);
        expect(saveSpy).toHaveBeenCalledTimes(9);

        // 5. SettingsStore.getResolvedClientConfig forwards maxConcurrency and requestTimeoutSeconds
        const store: SettingsStore = new SettingsStore({
            getConfigDir: (): string => ".obsidian",
            getLifecycleVersion: (): number => 1,
            getSecretStorage: (): null => null,
            getVaultName: (): string => "MyVault",
            isUnloaded: (): boolean => false,
            loadData: async (): Promise<unknown> => ({}),
            saveData: async (): Promise<void> => undefined
        });
        const resolvedSettings = store.getResolvedSettings({
            ...DEFAULT_SETTINGS,
            maxConcurrency: 2,
            requestTimeoutSeconds: 120,
            url: "https://cloud.example.com",
            username: "alice"
        });
        expect(store.getResolvedClientConfig(resolvedSettings, "pw")).toEqual({
            appPassword: "pw",
            chunkSizeMB: 10,
            chunkingThresholdMB: 90,
            maxConcurrency: 2,
            remoteBaseDir: "MyVault",
            requestTimeoutSeconds: 120,
            target: "nextcloud",
            url: "https://cloud.example.com",
            username: "alice"
        });
    });

    it("wires Troubleshooting buttons with busy guards, error logging, and safe disposal on hide()", async () => {
        const { app, plugin } = createTestPlugin();
        const errorSpy = vi
            .spyOn(log, "error")
            .mockImplementation((): void => undefined);

        let resolveOpenLog: () => void = (): void => undefined;
        let resolvePreview: () => void = (): void => undefined;
        let resolveFullScan: () => void = (): void => undefined;
        let resolveReset: (value: boolean) => void = (): void => undefined;

        const openLogSpy = vi.spyOn(plugin, "openSyncLogView").mockImplementation(
            (): Promise<void> =>
                new Promise<void>((resolve) => {
                    resolveOpenLog = resolve;
                })
        );
        const previewSpy = vi.spyOn(plugin, "previewSync").mockImplementation(
            () =>
                new Promise<null>((resolve) => {
                    resolvePreview = (): void => resolve(null);
                })
        );
        const triggerSyncSpy = vi
            .spyOn(plugin, "triggerSync")
            .mockImplementation(
                () =>
                    new Promise<null>((resolve) => {
                        resolveFullScan = (): void => resolve(null);
                    })
            );
        const resetIndexSpy = vi
            .spyOn(plugin, "resetSyncIndex")
            .mockImplementation(
                (): Promise<boolean> =>
                    new Promise<boolean>((resolve) => {
                        resolveReset = resolve;
                    })
            );

        const tab: VaultDavSettingTab = new VaultDavSettingTab(app, plugin);
        renderDeclarativeTab(tab);

        const openLogSetting: MockSetting = getSettingByName("Open sync log");
        const previewSetting: MockSetting = getSettingByName(
            "Preview sync changes"
        );
        const fullScanSetting: MockSetting = getSettingByName(
            "Force full remote scan"
        );
        const resetSetting: MockSetting = getSettingByName(
            "Reset local sync index"
        );

        // 1. Open sync log disables while running, blocks double click, restores on finish
        const openClick: Promise<unknown> = Promise.resolve(
            openLogSetting.buttonOnClick?.()
        );
        await openLogSetting.buttonOnClick?.();
        expect(openLogSpy).toHaveBeenCalledTimes(1);
        expect(openLogSetting.buttonComponent?.disabled).toBe(true);
        expect(openLogSetting.buttonComponent?.buttonEl.textContent).toBe(
            "Opening..."
        );
        resolveOpenLog();
        await openClick;
        expect(openLogSetting.buttonComponent?.disabled).toBe(false);
        expect(openLogSetting.buttonComponent?.buttonEl.textContent).toBe(
            "Open sync log"
        );

        // 2. Preview sync changes toggles Previewing... -> Preview changes
        const previewClick: Promise<unknown> = Promise.resolve(
            previewSetting.buttonOnClick?.()
        );
        await previewSetting.buttonOnClick?.();
        expect(previewSpy).toHaveBeenCalledTimes(1);
        expect(previewSetting.buttonComponent?.disabled).toBe(true);
        expect(previewSetting.buttonComponent?.buttonEl.textContent).toBe(
            "Previewing..."
        );
        resolvePreview();
        await previewClick;
        expect(previewSetting.buttonComponent?.disabled).toBe(false);
        expect(previewSetting.buttonComponent?.buttonEl.textContent).toBe(
            "Preview changes"
        );

        // 3. Force full remote scan invokes triggerSync("manual", { forceFullWalk: true })
        const scanClick: Promise<unknown> = Promise.resolve(
            fullScanSetting.buttonOnClick?.()
        );
        await fullScanSetting.buttonOnClick?.();
        expect(triggerSyncSpy).toHaveBeenCalledTimes(1);
        expect(triggerSyncSpy).toHaveBeenCalledWith("manual", {
            forceFullWalk: true
        });
        expect(fullScanSetting.buttonComponent?.disabled).toBe(true);
        expect(fullScanSetting.buttonComponent?.buttonEl.textContent).toBe(
            "Scanning..."
        );
        resolveFullScan();
        await scanClick;
        expect(fullScanSetting.buttonComponent?.disabled).toBe(false);
        expect(fullScanSetting.buttonComponent?.buttonEl.textContent).toBe(
            "Run full scan"
        );

        // 4. Reset local sync index uses destructive style and catches unexpected rejection
        expect(resetSetting.buttonComponent?.destructive).toBe(true);
        const resetClick: Promise<unknown> = Promise.resolve(
            resetSetting.buttonOnClick?.()
        );
        expect(resetIndexSpy).toHaveBeenCalledTimes(1);
        expect(resetSetting.buttonComponent?.disabled).toBe(true);
        expect(resetSetting.buttonComponent?.buttonEl.textContent).toBe(
            "Resetting..."
        );
        resolveReset(true);
        await resetClick;
        expect(resetSetting.buttonComponent?.disabled).toBe(false);
        expect(resetSetting.buttonComponent?.buttonEl.textContent).toBe(
            "Reset index"
        );

        previewSpy.mockRejectedValueOnce(new Error("Preview boom"));
        await previewSetting.buttonOnClick?.();
        expect(errorSpy).toHaveBeenCalledWith(
            "Failed to preview sync changes:",
            expect.any(Error)
        );
        expect(previewSetting.buttonComponent?.disabled).toBe(false);
        expect(previewSetting.buttonComponent?.buttonEl.textContent).toBe(
            "Preview changes"
        );

        // 5. hide() disposes buttons so settling promises do not mutate detached DOM and later clicks are no-ops
        let resolveDetachedScan: () => void = (): void => undefined;
        triggerSyncSpy.mockImplementationOnce(
            () =>
                new Promise<null>((resolve) => {
                    resolveDetachedScan = (): void => resolve(null);
                })
        );
        const detachedClick: Promise<unknown> = Promise.resolve(
            fullScanSetting.buttonOnClick?.()
        );
        expect(fullScanSetting.buttonComponent?.buttonEl.textContent).toBe(
            "Scanning..."
        );
        tab.hide();
        resolveDetachedScan();
        await detachedClick;
        expect(fullScanSetting.buttonComponent?.buttonEl.textContent).toBe(
            "Scanning..."
        );
        const callsBeforePostHide: number = triggerSyncSpy.mock.calls.length;
        await fullScanSetting.buttonOnClick?.();
        expect(triggerSyncSpy.mock.calls.length).toBe(callsBeforePostHide);

        // 6. Toggling debugLogging through setControlValue updates log.debugEnabled end-to-end
        vi.spyOn(plugin, "saveData").mockResolvedValue(undefined);
        log.debugEnabled = false;
        await tab.setControlValue("debugLogging", true);
        expect(log.debugEnabled).toBe(true);
        await tab.setControlValue("debugLogging", false);
        expect(log.debugEnabled).toBe(false);
    });
});
