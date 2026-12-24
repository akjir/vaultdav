import {
    type App,
    PluginSettingTab,
    type Setting,
    type SettingDefinitionItem
} from "obsidian";
import type VaultDavPlugin from "./main";
import {
    type DraftSettingKey,
    SettingsControlManager
} from "./settings_controls";
import { buildSettingDefinitions } from "./settings_definitions";
import {
    DEFAULT_APP_PASSWORD_SECRET_ID,
    DEFAULT_CONCURRENCY,
    DEFAULT_REQUEST_TIMEOUT_SECONDS,
    DEFAULT_SETTINGS,
    hasEmbeddedUrlCredentials,
    MAX_CHUNKING_THRESHOLD_MB,
    MAX_CHUNK_SIZE_MB,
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
    sanitizeChunkingThresholdMB,
    sanitizeChunkSizeMB,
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
    sanitizeRemoteBaseDir,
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
    sanitizeSyncInterval,
    sanitizeSyncLogRetentionDays,
    sanitizeSyncOnlyOnWifi,
    sanitizeSyncOnReconnect,
    sanitizeSyncOnResume,
    sanitizeSyncOnStartup,
    sanitizeUsername,
    validateIntegerRange
} from "./settings_schema";
import type { VaultDavSettings } from "./types";
import { getWebDavTarget } from "./webdav/targets/registry";

export {
    DEFAULT_APP_PASSWORD_SECRET_ID,
    DEFAULT_CONCURRENCY,
    DEFAULT_REQUEST_TIMEOUT_SECONDS,
    DEFAULT_SETTINGS,
    hasEmbeddedUrlCredentials,
    MAX_CHUNKING_THRESHOLD_MB,
    MAX_CHUNK_SIZE_MB,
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
    validateIntegerRange
};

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
    private readonly controls: SettingsControlManager;
    private readonly pluginInstance: VaultDavPlugin;

    public constructor(app: App, plugin: VaultDavPlugin) {
        super(app, plugin);
        this.pluginInstance = plugin;
        this.controls = new SettingsControlManager({
            browseRemoteFolders: (
                initialPath: string,
                signal: AbortSignal
            ): Promise<string | null> =>
                this.pluginInstance.browseRemoteFolders(initialPath, signal),
            forceFullScan: (): Promise<unknown> =>
                this.pluginInstance.triggerSync("manual", {
                    forceFullWalk: true
                }),
            getConfigDir: (): string => this.app.vault.configDir,
            getSettings: (): Readonly<VaultDavSettings> =>
                this.pluginInstance.settings,
            getVaultName: (): string => this.app.vault.getName(),
            openSyncLog: (): Promise<void> =>
                this.pluginInstance.openSyncLogView(),
            previewSync: (): Promise<unknown> =>
                this.pluginInstance.previewSync(),
            resetSyncIndex: (): Promise<boolean> =>
                this.pluginInstance.resetSyncIndex(),
            setControlValue: (
                key: DraftSettingKey,
                value: string
            ): Promise<void> => this.setControlValue(key, value),
            signInWithNextcloud: (signal: AbortSignal): Promise<boolean> =>
                this.pluginInstance.signInWithNextcloud(signal),
            testConnection: (signal: AbortSignal): Promise<boolean> =>
                this.pluginInstance.testConnection(signal),
            updateDefinitions: (): void => {
                if (typeof this.update === "function") {
                    this.update();
                }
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
        return buildSettingDefinitions({
            attachForceFullScanButton: (setting: Setting): (() => void) =>
                this.controls.attachForceFullScanButton(setting),
            attachOpenSyncLogButton: (setting: Setting): (() => void) =>
                this.controls.attachOpenSyncLogButton(setting),
            attachPreviewSyncButton: (setting: Setting): (() => void) =>
                this.controls.attachPreviewSyncButton(setting),
            attachRemoteBaseDirControl: (setting: Setting): (() => void) =>
                this.controls.attachRemoteBaseDirControl(setting),
            attachResetSyncIndexButton: (setting: Setting): (() => void) =>
                this.controls.attachResetSyncIndexButton(setting),
            attachResolvedUrlPreview: (setting: Setting): (() => void) =>
                this.controls.attachResolvedUrlPreview(setting),
            attachServerUrlControl: (setting: Setting): (() => void) =>
                this.controls.attachServerUrlControl(setting),
            attachSignInButton: (setting: Setting): (() => void) =>
                this.controls.attachSignInButton(setting),
            attachTestConnectionButton: (setting: Setting): (() => void) =>
                this.controls.attachTestConnectionButton(setting),
            attachUsernameControl: (setting: Setting): (() => void) =>
                this.controls.attachUsernameControl(setting),
            getSettings: (): Readonly<VaultDavSettings> =>
                this.pluginInstance.settings,
            supportsLoginFlowV2: (): boolean => this.supportsLoginFlowV2()
        });
    }

    public hide(): void {
        super.hide();
        this.controls.disposeAll();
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
            case "debugLogging":
                this.pluginInstance.settings.debugLogging =
                    sanitizeDebugLogging(value);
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
            case "maxConcurrency":
                this.pluginInstance.settings.maxConcurrency =
                    sanitizeMaxConcurrency(parseNumericInput(value));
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
                this.controls.clearDraftIfExternal("remoteBaseDir");
                shouldRefreshPreview = true;
                break;
            case "requestTimeoutSeconds":
                this.pluginInstance.settings.requestTimeoutSeconds =
                    sanitizeRequestTimeoutSeconds(parseNumericInput(value));
                break;
            case "resumeSyncCooldownSeconds":
                this.pluginInstance.settings.resumeSyncCooldownSeconds =
                    sanitizeResumeSyncCooldownSeconds(parseNumericInput(value));
                break;
            case "serverTarget":
                this.pluginInstance.settings.serverTarget =
                    sanitizeServerTarget(value);
                if (!this.supportsLoginFlowV2()) {
                    this.controls.disposeSignIn();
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
                if (typeof this.refreshDomState === "function") {
                    this.refreshDomState();
                }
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
            case "url": {
                const previousUrl: string = this.pluginInstance.settings.url;
                const nextUrl: string = sanitizeServerUrl(
                    typeof value === "string" ? value : ""
                );
                this.pluginInstance.settings.url = nextUrl;
                if (nextUrl !== previousUrl) {
                    this.controls.cancelActiveSignIn();
                    this.pluginInstance.cancelSignIn();
                }
                this.controls.clearDraftIfExternal("url");
                shouldRefreshPreview = true;
                break;
            }
            case "username":
                this.pluginInstance.settings.username = sanitizeUsername(
                    typeof value === "string" ? value : ""
                );
                this.controls.clearDraftIfExternal("username");
                shouldRefreshPreview = true;
                break;
            default:
                return;
        }
        if (shouldRefreshPreview) {
            this.controls.refreshResolvedUrlPreview();
        }
        if (shouldUpdateDefinitions && typeof this.update === "function") {
            this.update();
        }
        await this.pluginInstance.saveSettings();
    }

    private supportsLoginFlowV2(): boolean {
        return getWebDavTarget(this.pluginInstance.getActiveTargetId())
            .capabilities.supportsLoginFlowV2;
    }
}
