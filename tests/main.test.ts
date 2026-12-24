import type {
    App,
    Command,
    EventRef,
    FileManager,
    Menu,
    MenuItem,
    PluginManifest,
    RequestUrlParam,
    RequestUrlResponse,
    RequestUrlResponsePromise,
    TAbstractFile
} from "obsidian";
import * as obsidian from "obsidian";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { log } from "../src/log";
import VaultDavPlugin, { RECONNECT_SYNC_DEBOUNCE_MS } from "../src/main";
import {
    DEFAULT_APP_PASSWORD_SECRET_ID,
    DEFAULT_SETTINGS,
    VaultDavSettingTab
} from "../src/settings";
import { SettingsStore } from "../src/settings_store";
import {
    type ActiveConflictHost,
    trashResolvedConflictCopy,
    writeResolvedOriginal
} from "../src/sync/active_conflict_io";
import { ActiveConflictResolver } from "../src/sync/active_conflicts";
import { SyncCoordinator } from "../src/sync/coordinator";
import { notifyTestConnectionResult } from "../src/sync/coordinator_results";
import { MAX_DIFF_TEXT_BYTES } from "../src/sync/diff";
import { SyncEngine } from "../src/sync/engine";
import { createEmptyRunSummary, SyncHistoryStore } from "../src/sync/history";
import { SyncStateStore } from "../src/sync/state";
import { MAX_PENDING_WATCHER_EVENTS, VaultWatcher } from "../src/sync/watcher";
import {
    type ActiveConflictItem,
    type BatteryManagerLike,
    type ConnectionCheckResult,
    type LocalItem,
    type QueuedVaultEvent,
    type RemoteItem,
    type RemoteQuotaInfo,
    SyncCancelledError,
    type SyncPreviewSummary,
    type SyncResult,
    type SyncRunRecord,
    type VaultDavSettings,
    type WebDavClientConfig,
    type WebDavTargetId
} from "../src/types";
import { SYNC_LOG_VIEW_TYPE, SyncLogView } from "../src/ui/sync_log_view";
import { util } from "../src/utilities";
import { WebDavClient } from "../src/webdav/client";
import {
    Component as MockComponent,
    Modal as MockModal,
    SecretStorage as MockSecretStorage,
    Setting as MockSetting,
    TAbstractFile as MockTAbstractFile,
    TFile as MockTFile,
    TFolder as MockTFolder,
    WorkspaceLeaf as MockWorkspaceLeaf
} from "./obsidian_mock";

function createConfiguredSettings(
    overrides: Partial<VaultDavSettings> = {}
): VaultDavSettings {
    return {
        ...DEFAULT_SETTINGS,
        appPasswordSecret: DEFAULT_APP_PASSWORD_SECRET_ID,
        remoteBaseDir: "ObsidianVault",
        url: "https://cloud.example.com",
        username: "alice",
        ...overrides
    };
}

function createTestPlugin(
    vaultName: string = "MyVault",
    configDir: string = ".obsidian",
    includeSecretStorage: boolean = true
): {
    app: App;
    plugin: VaultDavPlugin;
    secretStorage: MockSecretStorage;
} {
    const secretStorage: MockSecretStorage = new MockSecretStorage();
    const mockApp: App = {
        ...(includeSecretStorage ? { secretStorage } : {}),
        vault: {
            adapter: {
                exists: async (): Promise<boolean> => false,
                mkdir: async (): Promise<void> => undefined,
                read: async (): Promise<string> => "{}",
                write: async (): Promise<void> => undefined
            },
            configDir,
            getName: (): string => vaultName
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

describe("VaultDavPlugin lifecycle, settings, and actions", () => {
    beforeEach(() => {
        MockModal.instances.length = 0;
        MockSetting.instances.length = 0;
        vi.restoreAllMocks();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it("falls back safely in loadSettings() when loadData() returns null, primitives, or malformed fields, and migrates legacy plaintext appPassword into SecretStorage", async () => {
        const { plugin, secretStorage } = createTestPlugin();
        const saveDataSpy = vi.spyOn(plugin, "saveData").mockResolvedValue(undefined);

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce(null);
        await plugin.loadSettings();
        expect(plugin.settings).toEqual(DEFAULT_SETTINGS);
        expect(saveDataSpy).not.toHaveBeenCalled();

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce("primitive-string");
        await plugin.loadSettings();
        expect(plugin.settings).toEqual(DEFAULT_SETTINGS);

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce(42);
        await plugin.loadSettings();
        expect(plugin.settings).toEqual(DEFAULT_SETTINGS);

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            appPassword: 999,
            appPasswordSecret: "INVALID_SECRET!",
            conflictStrategy: "invalid_mode",
            remoteBaseDir: "  //Notes//Vault/  ",
            syncInterval: -5,
            url: { nested: true },
            username: ["alice"]
        });
        await plugin.loadSettings();
        expect(plugin.settings).toEqual({
            ...DEFAULT_SETTINGS,
            remoteBaseDir: "Notes/Vault"
        });
        expect(saveDataSpy).toHaveBeenCalledTimes(1);
        expect(
            Object.prototype.hasOwnProperty.call(
                saveDataSpy.mock.calls[0]?.[0] as Record<string, unknown>,
                "appPassword"
            )
        ).toBe(false);

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            appPassword: "  secret  ",
            chunkSizeMB: 0,
            chunkingThresholdMB: -10,
            conflictStrategy: "newest_wins",
            remoteBaseDir: 123,
            syncInterval: "invalid",
            url: "  https://nc.example.com  ",
            username: "  bob  "
        });
        await plugin.loadSettings();
        expect(plugin.settings).toEqual({
            appPasswordSecret: DEFAULT_APP_PASSWORD_SECRET_ID,
            chunkSizeMB: 10,
            chunkingThresholdMB: 90,
            conflictStrategy: "newest_wins",
            debugLogging: false,
            enableRealtimeSync: false,
            ignorePatterns: "",
            massDeleteFileThreshold: 50,
            massDeletePercentThreshold: 10,
            maxConcurrency: 4,
            maxFileSizeMB: 0,
            pauseAutoSyncOnLowBattery: false,
            realtimeDebounceSeconds: 5,
            remoteBaseDir: "",
            requestTimeoutSeconds: 30,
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
            url: "https://nc.example.com",
            username: "bob"
        });
        expect(secretStorage.getSecret(DEFAULT_APP_PASSWORD_SECRET_ID)).toBe("secret");
        expect(plugin.getAppPassword()).toBe("secret");
        const migratedData: Record<string, unknown> =
            saveDataSpy.mock.calls[1]?.[0] as Record<string, unknown>;
        expect(migratedData.appPasswordSecret).toBe(DEFAULT_APP_PASSWORD_SECRET_ID);
        expect(Object.prototype.hasOwnProperty.call(migratedData, "appPassword")).toBe(
            false
        );

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            appPasswordSecret: "  custom-nc-key  ",
            chunkSizeMB: 16.8,
            chunkingThresholdMB: 105.4,
            conflictStrategy: "keep_both",
            syncInterval: 12.9
        });
        await plugin.loadSettings();
        expect(plugin.settings.appPasswordSecret).toBe("custom-nc-key");
        expect(plugin.settings.conflictStrategy).toBe("keep_both");
        expect(plugin.settings.syncInterval).toBe(12);
        expect(plugin.settings.chunkingThresholdMB).toBe(105);
        expect(plugin.settings.chunkSizeMB).toBe(16);
    });

    it("handles collision-safe legacy appPassword migration, deduplication, SecretStorage failures, and unavailable SecretStorage", async () => {
        const { plugin, secretStorage } = createTestPlugin();
        const saveDataSpy = vi.spyOn(plugin, "saveData").mockResolvedValue(undefined);
        const errorSpy = vi.spyOn(log, "error").mockImplementation((): void => undefined);
        const warnSpy = vi.spyOn(log, "warn").mockImplementation((): void => undefined);

        // 1. Existing secret under default ID with DIFFERENT value must not be overwritten
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "vault-a-password");
        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            appPassword: "vault-b-password",
            url: "https://cloud.example.com",
            username: "alice"
        });
        await plugin.loadSettings();
        expect(plugin.settings.appPasswordSecret).toBe(
            `${DEFAULT_APP_PASSWORD_SECRET_ID}-2`
        );
        expect(secretStorage.getSecret(DEFAULT_APP_PASSWORD_SECRET_ID)).toBe(
            "vault-a-password"
        );
        expect(secretStorage.getSecret(`${DEFAULT_APP_PASSWORD_SECRET_ID}-2`)).toBe(
            "vault-b-password"
        );
        expect(saveDataSpy).toHaveBeenCalledTimes(1);

        // 2. Existing secret with SAME value reuses existing ID without duplicating
        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            appPassword: "vault-a-password",
            url: "https://cloud.example.com",
            username: "alice"
        });
        await plugin.loadSettings();
        expect(plugin.settings.appPasswordSecret).toBe(DEFAULT_APP_PASSWORD_SECRET_ID);
        expect(secretStorage.listSecrets()).toEqual([
            DEFAULT_APP_PASSWORD_SECRET_ID,
            `${DEFAULT_APP_PASSWORD_SECRET_ID}-2`
        ]);
        expect(saveDataSpy).toHaveBeenCalledTimes(2);

        // 3. Existing valid appPasswordSecret in data.json is kept and stale legacy appPassword is purged
        secretStorage.setSecret("my-own-secret", "real-secret");
        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            appPassword: "stale-legacy-password",
            appPasswordSecret: "my-own-secret",
            url: "https://cloud.example.com",
            username: "alice"
        });
        await plugin.loadSettings();
        expect(plugin.settings.appPasswordSecret).toBe("my-own-secret");
        expect(secretStorage.getSecret("my-own-secret")).toBe("real-secret");
        expect(saveDataSpy).toHaveBeenCalledTimes(3);

        // 4. Failing setSecret must NOT purge data.json and must not leak password
        vi.spyOn(secretStorage, "setSecret").mockImplementationOnce(() => {
            throw new Error("Keychain locked for brand-new-secret-pw");
        });
        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            appPassword: "brand-new-secret-pw",
            url: "https://cloud.example.com",
            username: "alice"
        });
        await plugin.loadSettings();
        expect(plugin.settings.appPasswordSecret).toBe("");
        expect(saveDataSpy).toHaveBeenCalledTimes(3);
        expect(errorSpy).toHaveBeenCalledWith(
            "Failed to migrate legacy app password to secret storage."
        );
        expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(
            "brand-new-secret-pw"
        );

        // 5. Unavailable SecretStorage fails closed without clobbering legacy data.json
        const { plugin: oldPlugin } = createTestPlugin("MyVault", ".obsidian", false);
        const oldSaveSpy = vi.spyOn(oldPlugin, "saveData").mockResolvedValue(undefined);
        vi.spyOn(oldPlugin, "loadData").mockResolvedValueOnce({
            appPassword: "legacy-pw",
            url: "https://cloud.example.com",
            username: "alice"
        });
        await oldPlugin.loadSettings();
        expect(oldPlugin.settings.appPasswordSecret).toBe("");
        expect(oldPlugin.isConfigured()).toBe(false);
        expect(oldSaveSpy).not.toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalled();
    });

    it("checks credentials dynamically against SecretStorage in isConfigured() and getAppPassword()", () => {
        const { plugin, secretStorage } = createTestPlugin();
        expect(plugin.isConfigured()).toBe(false);

        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-password-123");

        plugin.settings = createConfiguredSettings({ url: "   " });
        expect(plugin.isConfigured()).toBe(false);

        plugin.settings = createConfiguredSettings({ username: "   " });
        expect(plugin.isConfigured()).toBe(false);

        plugin.settings = createConfiguredSettings({ appPasswordSecret: "   " });
        expect(plugin.isConfigured()).toBe(false);

        plugin.settings = createConfiguredSettings({
            appPasswordSecret: "missing-secret"
        });
        expect(plugin.isConfigured()).toBe(false);

        plugin.settings = createConfiguredSettings();
        expect(plugin.isConfigured()).toBe(true);
        expect(plugin.getAppPassword()).toBe("app-password-123");

        // Live rotation in SecretStorage is observed immediately without caching
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "  rotated-pw-456  ");
        expect(plugin.getAppPassword()).toBe("rotated-pw-456");

        // Control characters in SecretStorage value are rejected
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "bad\r\npw");
        expect(plugin.getAppPassword()).toBe("");
        expect(plugin.isConfigured()).toBe(false);
    });

    it("registers ribbon icon, status bar item, commands, setting tab, and auto-sync in onload(), and cleans up in onunload()", async () => {
        vi.useFakeTimers();
        const { plugin } = createTestPlugin();
        vi.spyOn(plugin, "loadData").mockResolvedValueOnce(
            createConfiguredSettings({ syncInterval: 10 })
        );

        const ribbonSpy = vi
            .spyOn(plugin, "addRibbonIcon")
            .mockImplementation(
                (
                    _icon: string,
                    _title: string,
                    _callback: (evt: MouseEvent) => unknown
                ): HTMLElement => document.createElement("div")
            );
        const statusBarEl: HTMLElement = document.createElement("div");
        const setTextSpy = vi.fn((text: string): void => {
            statusBarEl.textContent = text;
        });
        statusBarEl.setText = setTextSpy;
        const statusBarSpy = vi
            .spyOn(plugin, "addStatusBarItem")
            .mockReturnValue(statusBarEl);
        const registeredCommands: Command[] = [];
        const commandSpy = vi
            .spyOn(plugin, "addCommand")
            .mockImplementation((command: Command): Command => {
                registeredCommands.push(command);
                return command;
            });
        const settingTabSpy = vi.spyOn(plugin, "addSettingTab");
        const registerIntervalSpy = vi.spyOn(
            MockComponent.prototype,
            "registerInterval"
        );
        const clearIntervalSpy = vi.spyOn(window, "clearInterval");
        const triggerSyncSpy = vi
            .spyOn(plugin, "triggerSync")
            .mockResolvedValue(null);
        const testConnectionSpy = vi
            .spyOn(plugin, "testConnection")
            .mockResolvedValue(true);
        const openSyncLogSpy = vi
            .spyOn(plugin, "openSyncLogView")
            .mockResolvedValue(undefined);
        const cancelActiveSyncSpy = vi
            .spyOn(plugin, "cancelActiveSync")
            .mockImplementation((): void => undefined);
        const resolveActiveConflictsSpy = vi
            .spyOn(plugin, "resolveActiveConflicts")
            .mockResolvedValue(undefined);
        const resetSyncIndexSpy = vi
            .spyOn(plugin, "resetSyncIndex")
            .mockResolvedValue(true);
        const previewSyncSpy = vi
            .spyOn(plugin, "previewSync")
            .mockResolvedValue(null);
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        const registerViewSpy = vi.spyOn(plugin, "registerView");

        await plugin.onload();

        expect(registerViewSpy).toHaveBeenCalledWith(
            SYNC_LOG_VIEW_TYPE,
            expect.any(Function)
        );
        expect(ribbonSpy).toHaveBeenCalledTimes(2);
        expect(ribbonSpy).toHaveBeenNthCalledWith(
            1,
            "refresh-cw",
            "Synchronize with Nextcloud",
            expect.any(Function)
        );
        expect(ribbonSpy).toHaveBeenNthCalledWith(
            2,
            "history",
            "Open sync log",
            expect.any(Function)
        );
        expect(statusBarSpy).toHaveBeenCalledTimes(1);
        expect(statusBarEl.classList.contains("vaultdav-status")).toBe(true);
        plugin.reportProgress("Uploading notes.md (3/12 · file 5/18)");
        expect(setTextSpy).toHaveBeenCalledWith("Uploading notes.md (3/12 · file 5/18)");
        expect(statusBarEl.getAttribute("title")).toBe("Open sync log");
        plugin.reportProgress("");
        expect(statusBarEl.getAttribute("title")).toBeNull();
        expect(commandSpy).toHaveBeenCalledTimes(9);
        expect(registeredCommands.map((cmd: Command) => cmd.id)).toEqual([
            "sync-now",
            "test-connection",
            "open-sync-log",
            "cancel-sync",
            "toggle-pause-auto-sync",
            "resolve-active-conflicts",
            "force-full-scan",
            "reset-sync-index",
            "preview-sync"
        ]);
        expect(registeredCommands.map((cmd: Command) => cmd.name)).toEqual([
            "Synchronize now",
            "Test Nextcloud WebDAV connection",
            "Open sync log",
            "Cancel synchronization",
            "Pause or resume automatic sync",
            "Resolve active conflicts",
            "Force full remote scan",
            "Reset local sync index",
            "Preview sync changes"
        ]);
        expect(settingTabSpy).toHaveBeenCalledTimes(1);
        expect(settingTabSpy.mock.calls[0]?.[0]).toBeInstanceOf(VaultDavSettingTab);
        expect(registerIntervalSpy).toHaveBeenCalledTimes(1);

        const syncRibbonCallback: ((evt: MouseEvent) => unknown) | undefined =
            ribbonSpy.mock.calls[0]?.[2];
        syncRibbonCallback?.(new MouseEvent("click"));
        expect(triggerSyncSpy).toHaveBeenCalledWith("manual");

        const logRibbonCallback: ((evt: MouseEvent) => unknown) | undefined =
            ribbonSpy.mock.calls[1]?.[2];
        logRibbonCallback?.(new MouseEvent("click"));
        expect(openSyncLogSpy).toHaveBeenCalledTimes(1);

        registeredCommands[0]?.callback?.();
        expect(triggerSyncSpy).toHaveBeenCalledTimes(2);

        registeredCommands[1]?.callback?.();
        expect(testConnectionSpy).toHaveBeenCalledTimes(1);

        registeredCommands[2]?.callback?.();
        expect(openSyncLogSpy).toHaveBeenCalledTimes(2);

        registeredCommands[3]?.callback?.();
        expect(notifySpy).toHaveBeenLastCalledWith(
            "No synchronization is currently in progress."
        );
        expect(cancelActiveSyncSpy).not.toHaveBeenCalled();

        plugin.isSyncing = true;
        registeredCommands[3]?.callback?.();
        expect(cancelActiveSyncSpy).toHaveBeenCalledTimes(1);
        plugin.isSyncing = false;

        const refreshViewsSpy = vi.spyOn(plugin, "refreshSyncLogViews");
        expect(plugin.isAutoSyncPausedState()).toBe(false);
        registeredCommands[4]?.callback?.();
        expect(plugin.isAutoSyncPausedState()).toBe(true);
        expect(refreshViewsSpy).toHaveBeenCalledTimes(1);
        expect(refreshViewsSpy).toHaveBeenLastCalledWith(true);
        expect(notifySpy).toHaveBeenLastCalledWith("Automatic sync paused.");
        expect(statusBarEl.textContent).toBe("VaultDAV: paused");
        expect(statusBarEl.classList.contains("vaultdav-status-paused")).toBe(
            true
        );
        expect(statusBarEl.getAttribute("title")).toBe("Open sync log");

        registeredCommands[4]?.callback?.();
        expect(plugin.isAutoSyncPausedState()).toBe(false);
        expect(refreshViewsSpy).toHaveBeenCalledTimes(2);
        expect(refreshViewsSpy).toHaveBeenLastCalledWith(true);
        expect(notifySpy).toHaveBeenLastCalledWith("Automatic sync resumed.");
        expect(statusBarEl.textContent).toBe("");
        expect(statusBarEl.classList.contains("vaultdav-status-paused")).toBe(
            false
        );
        expect(statusBarEl.getAttribute("title")).toBeNull();

        registeredCommands[5]?.callback?.();
        expect(resolveActiveConflictsSpy).toHaveBeenCalledTimes(1);

        registeredCommands[6]?.callback?.();
        expect(triggerSyncSpy).toHaveBeenLastCalledWith("manual", {
            forceFullWalk: true
        });

        registeredCommands[7]?.callback?.();
        expect(resetSyncIndexSpy).toHaveBeenCalledTimes(1);

        registeredCommands[8]?.callback?.();
        expect(previewSyncSpy).toHaveBeenCalledTimes(1);

        statusBarEl.dispatchEvent(new MouseEvent("click"));
        expect(openSyncLogSpy).toHaveBeenCalledTimes(3);

        vi.advanceTimersByTime(10 * 60 * 1000);
        expect(triggerSyncSpy).toHaveBeenCalledWith("auto");
        expect(triggerSyncSpy).toHaveBeenCalledTimes(4);

        plugin.onunload();
        expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
        expect(setTextSpy).toHaveBeenLastCalledWith("");

        vi.advanceTimersByTime(10 * 60 * 1000);
        expect(triggerSyncSpy).toHaveBeenCalledTimes(4);
    });

    it("does not recreate auto-sync interval when syncInterval is unchanged, and clears interval when set to 0", async () => {
        vi.useFakeTimers();
        const { plugin } = createTestPlugin();
        const saveDataSpy = vi.spyOn(plugin, "saveData").mockResolvedValue(undefined);
        const setIntervalSpy = vi.spyOn(window, "setInterval");
        const clearIntervalSpy = vi.spyOn(window, "clearInterval");
        const registerIntervalSpy = vi.spyOn(
            MockComponent.prototype,
            "registerInterval"
        );

        plugin.settings = createConfiguredSettings({ syncInterval: 0 });
        await plugin.saveSettings();
        expect(saveDataSpy).toHaveBeenCalledTimes(1);
        expect(setIntervalSpy).not.toHaveBeenCalled();

        plugin.settings.syncInterval = 15;
        await plugin.saveSettings();
        expect(setIntervalSpy).toHaveBeenCalledTimes(1);
        expect(registerIntervalSpy).toHaveBeenCalledTimes(1);

        plugin.settings.url = "https://other.example.com";
        await plugin.saveSettings();
        expect(setIntervalSpy).toHaveBeenCalledTimes(1);
        expect(clearIntervalSpy).not.toHaveBeenCalled();

        plugin.settings.syncInterval = 15.7;
        await plugin.saveSettings();
        expect(setIntervalSpy).toHaveBeenCalledTimes(1);
        expect(clearIntervalSpy).not.toHaveBeenCalled();

        plugin.settings.syncInterval = 30;
        await plugin.saveSettings();
        expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
        expect(setIntervalSpy).toHaveBeenCalledTimes(2);

        plugin.settings.syncInterval = 0;
        await plugin.saveSettings();
        expect(clearIntervalSpy).toHaveBeenCalledTimes(2);
        expect(setIntervalSpy).toHaveBeenCalledTimes(2);

        await plugin.saveSettings();
        expect(clearIntervalSpy).toHaveBeenCalledTimes(2);

        // Changing syncInterval repeatedly must not accumulate stale child components or cleanups
        for (let i: number = 1; i <= 10; i += 1) {
            plugin.settings.syncInterval = i;
            await plugin.saveSettings();
        }
        expect((plugin as unknown as MockComponent).children.length).toBe(1);
        plugin.settings.syncInterval = 0;
        await plugin.saveSettings();
        expect((plugin as unknown as MockComponent).children.length).toBe(0);
    });

    it("handles unconfigured state, missing secret, unsupported API, fallback remoteBaseDir, success, failure, and thrown errors in testConnection()", async () => {
        const { plugin, secretStorage } = createTestPlugin("  /FallbackVault/  ");
        const notifySpy = vi.spyOn(log, "notify").mockImplementation((): void => undefined);
        const errorSpy = vi.spyOn(log, "error").mockImplementation((): void => undefined);

        const unconfiguredResult: boolean = await plugin.testConnection();
        expect(unconfiguredResult).toBe(false);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Configure server URL, username, and app password first."
        );

        plugin.settings = createConfiguredSettings({ remoteBaseDir: "   " });
        const missingSecretResult: boolean = await plugin.testConnection();
        expect(missingSecretResult).toBe(false);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "App password secret was not found in secret storage."
        );

        const { plugin: noSecretPlugin } = createTestPlugin(
            "MyVault",
            ".obsidian",
            false
        );
        noSecretPlugin.settings = createConfiguredSettings();
        const unsupportedResult: boolean = await noSecretPlugin.testConnection();
        expect(unsupportedResult).toBe(false);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Obsidian 1.13.2 or newer is required for secure password storage."
        );
        const unsupportedSyncResult: SyncResult | null =
            await noSecretPlugin.triggerSync();
        expect(unsupportedSyncResult).toBeNull();
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Obsidian 1.13.2 or newer is required for secure password storage."
        );

        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-password-123");
        let capturedBaseUrl: string = "";
        const quotaStub = vi
            .spyOn(WebDavClient.prototype, "getQuota")
            .mockResolvedValue(null);
        const probeSpy = vi
            .spyOn(WebDavClient.prototype, "probeConnection")
            .mockImplementationOnce(async function (
                this: WebDavClient
            ): Promise<ConnectionCheckResult> {
                capturedBaseUrl = this.buildResourceUrl("", false);
                return { baseDirExists: true, ok: true };
            });

        const okResult: boolean = await plugin.testConnection();
        expect(okResult).toBe(true);
        expect(capturedBaseUrl).toBe(
            "https://cloud.example.com/remote.php/dav/files/alice/FallbackVault"
        );
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Connection to Nextcloud WebDAV succeeded."
        );

        probeSpy.mockResolvedValueOnce({ baseDirExists: false, ok: true });
        const missingBaseDirResult: boolean = await plugin.testConnection();
        expect(missingBaseDirResult).toBe(true);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Connection succeeded; remote base directory will be created on first sync."
        );

        plugin.settings = createConfiguredSettings({
            remoteBaseDir: "  /CustomDir//Sub/  "
        });
        probeSpy.mockImplementationOnce(async function (
            this: WebDavClient
        ): Promise<ConnectionCheckResult> {
            capturedBaseUrl = this.buildResourceUrl("", false);
            return {
                baseDirExists: false,
                ok: false,
                reason: "Nextcloud user files root could not be verified."
            };
        });

        const rootReasonResult: boolean = await plugin.testConnection();
        expect(rootReasonResult).toBe(false);
        expect(capturedBaseUrl).toBe(
            "https://cloud.example.com/remote.php/dav/files/alice/CustomDir/Sub"
        );
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Connection failed: Nextcloud user files root could not be verified."
        );

        probeSpy.mockResolvedValueOnce({
            baseDirExists: false,
            ok: false,
            reason: "  remote folder could not be verified.  "
        });
        const trimmedReasonResult: boolean = await plugin.testConnection();
        expect(trimmedReasonResult).toBe(false);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Connection failed: remote folder could not be verified."
        );

        probeSpy.mockResolvedValueOnce({ baseDirExists: false, ok: false });
        const omittedReasonResult: boolean = await plugin.testConnection();
        expect(omittedReasonResult).toBe(false);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Connection failed: remote folder could not be verified."
        );

        probeSpy.mockResolvedValueOnce({
            baseDirExists: false,
            ok: false,
            reason: "   "
        });
        const blankReasonResult: boolean = await plugin.testConnection();
        expect(blankReasonResult).toBe(false);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Connection failed: remote folder could not be verified."
        );

        probeSpy.mockRejectedValueOnce(new Error("HTTP 401 Unauthorized"));
        const errorResult: boolean = await plugin.testConnection();
        expect(errorResult).toBe(false);
        expect(errorSpy).toHaveBeenCalledWith(
            "Connection test failed:",
            expect.any(Error)
        );
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Connection failed: HTTP 401 Unauthorized"
        );

        probeSpy.mockRejectedValueOnce("raw string failure");
        const stringErrorResult: boolean = await plugin.testConnection();
        expect(stringErrorResult).toBe(false);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Connection failed: raw string failure"
        );

        const {
            plugin: emptyNamePlugin,
            secretStorage: emptyNameSecretStorage
        } = createTestPlugin("..");
        emptyNameSecretStorage.setSecret(
            DEFAULT_APP_PASSWORD_SECRET_ID,
            "app-password-123"
        );
        emptyNamePlugin.settings = createConfiguredSettings({ remoteBaseDir: ".." });
        probeSpy.mockImplementationOnce(async function (
            this: WebDavClient
        ): Promise<ConnectionCheckResult> {
            capturedBaseUrl = this.buildResourceUrl("", false);
            return { baseDirExists: true, ok: true };
        });
        const fallbackVaultDavResult: boolean = await emptyNamePlugin.testConnection();
        expect(fallbackVaultDavResult).toBe(true);
        expect(capturedBaseUrl).toBe(
            "https://cloud.example.com/remote.php/dav/files/alice/VaultDAV"
        );
        expect(probeSpy).toHaveBeenCalledTimes(9);

        // End-to-end non-mutating testConnection() through real WebDavClient.probeConnection()
        probeSpy.mockRestore();
        quotaStub.mockRestore();
        const endToEndCalls: Array<{
            depth: string | undefined;
            method: string;
            url: string;
        }> = [];
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                endToEndCalls.push({
                    depth: param.headers?.["Depth"],
                    method: param.method ?? "GET",
                    url: param.url
                });
                const isRoot: boolean =
                    param.url ===
                    "https://cloud.example.com/remote.php/dav/files/alice/";
                const text: string = isRoot
                    ? `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`
                    : "";
                const response: RequestUrlResponse = {
                    arrayBuffer: new ArrayBuffer(0),
                    headers: {},
                    json: {},
                    status: isRoot ? 207 : 404,
                    text
                };
                return Object.assign(Promise.resolve(response), {
                    arrayBuffer: Promise.resolve(response.arrayBuffer),
                    json: Promise.resolve(response.json),
                    text: Promise.resolve(text)
                });
            }
        );
        const endToEndResult: boolean = await plugin.testConnection();
        expect(endToEndResult).toBe(true);
        expect(endToEndCalls).toEqual([
            {
                depth: "0",
                method: "PROPFIND",
                url: "https://cloud.example.com/remote.php/dav/files/alice/"
            },
            {
                depth: "0",
                method: "PROPFIND",
                url: "https://cloud.example.com/remote.php/dav/files/alice/CustomDir/Sub/"
            },
            {
                depth: "0",
                method: "PROPFIND",
                url: "https://cloud.example.com/remote.php/dav/files/alice/"
            }
        ]);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Connection succeeded; remote base directory will be created on first sync."
        );
    });

    it("guards concurrent runs, checks configuration, updates and clears status bar, reports SyncResult summaries, and resets isSyncing in triggerSync()", async () => {
        const { plugin, secretStorage } = createTestPlugin("MyVault");
        const statusBarEl: HTMLElement = document.createElement("div");
        statusBarEl.setText = (val: string): void => {
            statusBarEl.textContent = val;
        };
        vi.spyOn(plugin, "addStatusBarItem").mockReturnValue(statusBarEl);
        await plugin.onload();
        const notifySpy = vi.spyOn(log, "notify").mockImplementation((): void => undefined);
        const errorSpy = vi.spyOn(log, "error").mockImplementation((): void => undefined);
        const progressSpy = vi.spyOn(plugin, "reportProgress");

        plugin.isSyncing = true;
        const concurrentResult: SyncResult | null = await plugin.triggerSync();
        expect(concurrentResult).toBeNull();
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Synchronization is already in progress."
        );
        plugin.isSyncing = false;

        plugin.settings = { ...DEFAULT_SETTINGS };
        const unconfiguredResult: SyncResult | null = await plugin.triggerSync();
        expect(unconfiguredResult).toBeNull();
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Configure Nextcloud WebDAV settings before syncing."
        );

        plugin.settings = createConfiguredSettings({ remoteBaseDir: "" });
        const missingSecretSyncResult: SyncResult | null = await plugin.triggerSync();
        expect(missingSecretSyncResult).toBeNull();
        expect(notifySpy).toHaveBeenLastCalledWith(
            "App password secret was not found in secret storage."
        );

        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-password-123");
        const cleanSyncResult: SyncResult = {
            conflictsResolved: 1,
            deletedLocal: 2,
            deletedRemote: 3,
            downloaded: 4,
            errors: [],
            events: [
                {
                    conflictCopyPath: "Doc.conflict-20261124-120000.md",
                    isDirectory: false,
                    kind: "conflict",
                    path: "Doc.md",
                    resolution: "keep_both",
                    size: 128
                }
            ],
            summary: {
                ...createEmptyRunSummary(),
                conflictsKeepBoth: 1,
                conflictsResolved: 1,
                deletedLocal: 2,
                deletedRemote: 3,
                downloaded: 4,
                uploaded: 5
            },
            timestamp: 1700000000000,
            uploaded: 5
        };
        const runSyncSpy = vi
            .spyOn(SyncEngine.prototype, "runSync")
            .mockImplementationOnce(async (): Promise<SyncResult> => {
                expect(plugin.isSyncing).toBe(true);
                plugin.reportProgress("Uploading notes.md (3/12 · file 5/18)");
                return cleanSyncResult;
            });

        const firstResult: SyncResult | null = await plugin.triggerSync();
        expect(firstResult).toEqual(cleanSyncResult);
        expect(plugin.isSyncing).toBe(false);
        expect(progressSpy).toHaveBeenCalledWith(
            "Uploading notes.md (3/12 · file 5/18)"
        );
        expect(progressSpy).toHaveBeenLastCalledWith("");
        expect(statusBarEl.textContent).toBe("");
        expect(statusBarEl.classList.contains("vaultdav-status-error")).toBe(false);
        expect(plugin.getSyncHistoryRuns().length).toBe(1);
        expect(plugin.getSyncHistoryRuns()[0]?.status).toBe("success");
        expect(notifySpy).toHaveBeenCalledWith("Starting synchronization...");
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Sync complete (up: 5, down: 4, conflicts: 1, del: 5)."
        );

        const partialErrorResult: SyncResult = {
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 1,
            errors: ["Failed to upload note.md"],
            events: [
                {
                    isDirectory: false,
                    kind: "error",
                    message: "Failed to upload note.md",
                    path: "note.md"
                }
            ],
            summary: {
                ...createEmptyRunSummary(),
                downloaded: 1,
                errors: 1,
                uploaded: 2
            },
            timestamp: 1700000001000,
            uploaded: 2
        };
        runSyncSpy.mockResolvedValueOnce(partialErrorResult);

        const secondResult: SyncResult | null = await plugin.triggerSync();
        expect(secondResult).toEqual(partialErrorResult);
        expect(plugin.isSyncing).toBe(false);
        expect(statusBarEl.textContent).toBe("VaultDAV: 1 sync error");
        expect(statusBarEl.classList.contains("vaultdav-status-error")).toBe(true);
        expect(plugin.getSyncHistoryRuns()[0]?.status).toBe("partial");
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Sync completed with 1 error(s). Uploaded 2, downloaded 1."
        );

        runSyncSpy.mockImplementationOnce(async (): Promise<SyncResult> => {
            plugin.reportProgress("Uploading huge.bin (1/4 · file 1/1)");
            throw new Error("Network timeout");
        });
        const thrownResult: SyncResult | null = await plugin.triggerSync();
        expect(thrownResult).toBeNull();
        expect(plugin.isSyncing).toBe(false);
        expect(statusBarEl.textContent).toBe("VaultDAV: sync failed");
        expect(statusBarEl.classList.contains("vaultdav-status-error")).toBe(true);
        expect(plugin.getSyncHistoryRuns()[0]?.status).toBe("failed");
        expect(errorSpy).toHaveBeenCalledWith(
            "Synchronization failed:",
            expect.any(Error)
        );
        expect(notifySpy).toHaveBeenLastCalledWith("Sync failed: Network timeout");

        runSyncSpy.mockRejectedValueOnce("unexpected string error");
        const stringThrownResult: SyncResult | null = await plugin.triggerSync();
        expect(stringThrownResult).toBeNull();
        expect(plugin.isSyncing).toBe(false);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Sync failed: unexpected string error"
        );
        expect(statusBarEl.textContent).toBe("VaultDAV: sync failed");

        // Subsequent clean sync clears the error indicator from status bar
        runSyncSpy.mockResolvedValueOnce(cleanSyncResult);
        await plugin.triggerSync();
        expect(statusBarEl.textContent).toBe("");
        expect(statusBarEl.classList.contains("vaultdav-status-error")).toBe(false);
    });

    it("clamps and sanitizes loaded settings, scrubs embedded URL credentials and invalid legacy passwords from data.json, guards 32-bit auto-sync timer overflow, handles undefined statusBarItem on mobile, and serializes saveSettings()", async () => {
        vi.useFakeTimers();
        const { plugin } = createTestPlugin();
        const scrubSaveSpy = vi.spyOn(plugin, "saveData").mockResolvedValue(undefined);

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            appPassword: "bad\r\npassword",
            chunkSizeMB: 1e305,
            chunkingThresholdMB: 5000,
            conflictStrategy: "keep_both",
            remoteBaseDir: ".obsidian/plugins/vaultdav",
            syncInterval: 99999999,
            url: "https://alice@domain.com:secret@cloud.example.com/remote.php/dav",
            username: "alice:injected"
        });
        await plugin.loadSettings();

        expect(plugin.settings.appPasswordSecret).toBe("");
        expect(plugin.settings.chunkSizeMB).toBe(512);
        expect(plugin.settings.chunkingThresholdMB).toBe(512);
        expect(plugin.settings.remoteBaseDir).toBe("");
        expect(plugin.settings.syncInterval).toBe(10080);
        expect(plugin.settings.url).toBe("https://cloud.example.com/remote.php/dav");
        expect(plugin.settings.username).toBe("");
        expect(scrubSaveSpy).toHaveBeenCalledTimes(1);
        const scrubbedPayload: Record<string, unknown> =
            scrubSaveSpy.mock.calls[0]?.[0] as Record<string, unknown>;
        expect(Object.prototype.hasOwnProperty.call(scrubbedPayload, "appPassword")).toBe(
            false
        );
        expect(scrubbedPayload.url).toBe("https://cloud.example.com/remote.php/dav");
        scrubSaveSpy.mockRestore();

        // Embedded URL credentials without legacy appPassword field must also be scrubbed from data.json
        const urlScrubSpy = vi.spyOn(plugin, "saveData").mockResolvedValue(undefined);
        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            appPasswordSecret: DEFAULT_APP_PASSWORD_SECRET_ID,
            url: "https://alice:topsecret@cloud.example.com",
            username: "alice"
        });
        await plugin.loadSettings();
        expect(plugin.settings.url).toBe("https://cloud.example.com");
        expect(urlScrubSpy).toHaveBeenCalledTimes(1);
        expect(
            (urlScrubSpy.mock.calls[0]?.[0] as Record<string, unknown>).url
        ).toBe("https://cloud.example.com");
        urlScrubSpy.mockRestore();

        // Direct mutation of syncInterval above 32-bit timer max must still clamp in configureAutoSync()
        const setIntervalSpy = vi.spyOn(window, "setInterval");
        plugin.settings.syncInterval = 99999999;
        plugin.configureAutoSync();
        expect(setIntervalSpy).toHaveBeenLastCalledWith(
            expect.any(Function),
            10080 * 60 * 1000
        );
        plugin.onunload();

        // Mobile addStatusBarItem returning undefined must not throw in reportProgress()
        vi.spyOn(plugin, "addStatusBarItem").mockReturnValueOnce(
            undefined as unknown as HTMLElement
        );
        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({});
        await plugin.onload();
        expect(() => plugin.reportProgress("Uploading note.md (file 1/1)")).not.toThrow();
        plugin.onunload();

        // Concurrent saveSettings() calls must serialize sequentially without overlapping writes
        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({});
        await plugin.onload();
        let activeSaves: number = 0;
        let maxActiveSaves: number = 0;
        const savedUrls: string[] = [];
        vi.spyOn(plugin, "saveData").mockImplementation(
            async (data: unknown): Promise<void> => {
                activeSaves += 1;
                if (activeSaves > maxActiveSaves) {
                    maxActiveSaves = activeSaves;
                }
                const record: VaultDavSettings = data as VaultDavSettings;
                await Promise.resolve();
                savedUrls.push(record.url);
                activeSaves -= 1;
            }
        );

        plugin.settings.url = "https://first.example.com";
        const p1: Promise<void> = plugin.saveSettings();
        plugin.settings.url = "https://second.example.com";
        const p2: Promise<void> = plugin.saveSettings();
        await Promise.all([p1, p2]);

        expect(maxActiveSaves).toBe(1);
        expect(savedUrls).toEqual([
            "https://first.example.com",
            "https://second.example.com"
        ]);
    });

    it("does not schedule a leaked auto-sync timer when onunload() runs during an in-flight saveSettings() or onload()", async () => {
        vi.useFakeTimers();
        const { plugin } = createTestPlugin();
        const setIntervalSpy = vi.spyOn(window, "setInterval");

        // 1. Unload while saveSettings() is awaiting saveData()
        let resolveSave!: () => void;
        vi.spyOn(plugin, "saveData").mockImplementationOnce(
            (): Promise<void> =>
                new Promise<void>((resolve) => {
                    resolveSave = resolve;
                })
        );
        plugin.settings.syncInterval = 5;
        const savePromise: Promise<void> = plugin.saveSettings();
        await Promise.resolve();
        plugin.onunload();
        resolveSave();
        await savePromise;

        expect(setIntervalSpy).not.toHaveBeenCalled();

        // 2. Unload while onload() is awaiting loadSettings()
        let resolveLoad!: (value: unknown) => void;
        vi.spyOn(plugin, "loadData").mockImplementationOnce(
            (): Promise<unknown> =>
                new Promise<unknown>((resolve) => {
                    resolveLoad = resolve;
                })
        );
        const loadPromise: Promise<void> = plugin.onload();
        plugin.onunload();
        resolveLoad({ syncInterval: 10 });
        await loadPromise;

        expect(setIntervalSpy).not.toHaveBeenCalled();
    });

    it("opens and reveals SyncLogView and isolates history storage write failures from triggerSync()", async () => {
        const { app, plugin, secretStorage } = createTestPlugin("MyVault");
        const revealLeafSpy = vi.fn().mockResolvedValue(undefined);
        const createdLeaf: MockWorkspaceLeaf = new MockWorkspaceLeaf(app);
        const existingLeaves: MockWorkspaceLeaf[] = [];
        const getRightLeafSpy = vi.fn(() => {
            existingLeaves.push(createdLeaf);
            return createdLeaf;
        });
        Object.assign(app, {
            workspace: {
                getLeavesOfType: (): MockWorkspaceLeaf[] => existingLeaves,
                getRightLeaf: getRightLeafSpy,
                revealLeaf: revealLeafSpy
            }
        });

        await plugin.openSyncLogView();
        expect(getRightLeafSpy).toHaveBeenCalledWith(false);
        expect(createdLeaf.viewState).toEqual({
            active: true,
            type: SYNC_LOG_VIEW_TYPE
        });
        expect(revealLeafSpy).toHaveBeenCalledWith(createdLeaf);

        // Second call reuses existing leaf instead of creating another
        await plugin.openSyncLogView();
        expect(getRightLeafSpy).toHaveBeenCalledTimes(1);
        expect(revealLeafSpy).toHaveBeenCalledTimes(2);

        // Refreshing calls refresh() on mounted SyncLogView instances
        const mountedView: SyncLogView = new SyncLogView(
            createdLeaf as unknown as import("obsidian").WorkspaceLeaf,
            plugin
        );
        const refreshSpy = vi.spyOn(mountedView, "refresh").mockImplementation(
            (): void => undefined
        );
        createdLeaf.view = mountedView;
        plugin.refreshSyncLogViews();
        expect(refreshSpy).toHaveBeenCalledTimes(1);

        // History persistence error must not abort or fail triggerSync()
        const warnSpy = vi.spyOn(log, "warn").mockImplementation((): void => undefined);
        vi.spyOn(log, "notify").mockImplementation((): void => undefined);
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-password-123");
        plugin.settings = createConfiguredSettings();
        vi.spyOn(
            SyncHistoryStore.prototype,
            "recordRunWithoutSnapshot"
        ).mockRejectedValueOnce(new Error("Disk full"));
        const okResult: SyncResult = {
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 0,
            errors: [],
            events: [],
            summary: createEmptyRunSummary(),
            timestamp: 1700000002000,
            uploaded: 0
        };
        vi.spyOn(SyncEngine.prototype, "runSync").mockResolvedValueOnce(okResult);

        const syncOut: SyncResult | null = await plugin.triggerSync();
        expect(syncOut).toEqual(okResult);
        expect(warnSpy).toHaveBeenCalledWith(
            "Failed to save sync history entry:",
            expect.any(Error)
        );
    });

    it("normalizes bare server URLs to https://, allows http://, rejects non-HTTP schemes, and scrubs bare embedded URL credentials on loadSettings()", async () => {
        const { plugin } = createTestPlugin();
        const saveDataSpy = vi
            .spyOn(plugin, "saveData")
            .mockResolvedValue(undefined);

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            url: "example.com/nextcloud",
            username: "stefan"
        });
        await plugin.loadSettings();
        expect(plugin.settings.url).toBe("https://example.com/nextcloud");
        expect(saveDataSpy).not.toHaveBeenCalled();

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            url: "http://192.168.1.50:8080",
            username: "stefan"
        });
        await plugin.loadSettings();
        expect(plugin.settings.url).toBe("http://192.168.1.50:8080");
        expect(saveDataSpy).not.toHaveBeenCalled();

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            url: "ftp://example.com",
            username: "stefan"
        });
        await plugin.loadSettings();
        expect(plugin.settings.url).toBe("");
        expect(saveDataSpy).not.toHaveBeenCalled();

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            url: "alice:secret@cloud.example.com",
            username: "alice"
        });
        await plugin.loadSettings();
        expect(plugin.settings.url).toBe("");
        expect(saveDataSpy).toHaveBeenCalledTimes(1);

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            url: "https://alice:my secret@cloud.example.com",
            username: "alice"
        });
        await plugin.loadSettings();
        expect(plugin.settings.url).toBe("");
        expect(saveDataSpy).toHaveBeenCalledTimes(2);

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            url: "https://cloud.example.com?token=secret-token",
            username: "alice"
        });
        await plugin.loadSettings();
        expect(plugin.settings.url).toBe("");
        expect(saveDataSpy).toHaveBeenCalledTimes(3);
    });

    it("guards triggerSync() against plugin unload, refreshes toolbar-only on sync start, and preserves live status progress on clearSyncHistory() across multiple views", async () => {
        const { app, plugin, secretStorage } = createTestPlugin("MyVault");
        const statusBarEl: HTMLElement = document.createElement("div");
        statusBarEl.setText = (val: string): void => {
            statusBarEl.textContent = val;
        };
        vi.spyOn(plugin, "addStatusBarItem").mockReturnValue(statusBarEl);
        const notifySpy = vi.spyOn(log, "notify").mockImplementation((): void => undefined);

        const leafA: MockWorkspaceLeaf = new MockWorkspaceLeaf(app);
        const leafB: MockWorkspaceLeaf = new MockWorkspaceLeaf(app);
        Object.assign(app, {
            workspace: {
                getLeavesOfType: (): MockWorkspaceLeaf[] => [leafA, leafB]
            }
        });
        const viewA: SyncLogView = new SyncLogView(
            leafA as unknown as import("obsidian").WorkspaceLeaf,
            plugin
        );
        const viewB: SyncLogView = new SyncLogView(
            leafB as unknown as import("obsidian").WorkspaceLeaf,
            plugin
        );
        leafA.view = viewA;
        leafB.view = viewB;

        const refreshStatusASpy = vi
            .spyOn(viewA, "refreshSyncStatus")
            .mockImplementation((): void => undefined);
        const refreshASpy = vi
            .spyOn(viewA, "refresh")
            .mockImplementation((): void => undefined);
        const resetASpy = vi
            .spyOn(viewA, "resetForHistoryClear")
            .mockImplementation((): void => undefined);
        const resetBSpy = vi
            .spyOn(viewB, "resetForHistoryClear")
            .mockImplementation((): void => undefined);

        await plugin.onload();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-password-123");
        plugin.settings = createConfiguredSettings();

        // 1. clearSyncHistory() preserves active status progress while isSyncing is true and resets all views once
        plugin.isSyncing = true;
        plugin.reportProgress("Uploading video.mp4 (2/5 · file 1/1)");
        await plugin.clearSyncHistory();
        expect(statusBarEl.textContent).toBe("Uploading video.mp4 (2/5 · file 1/1)");
        expect(resetASpy).toHaveBeenCalledTimes(1);
        expect(resetBSpy).toHaveBeenCalledTimes(1);
        plugin.isSyncing = false;

        // 2. triggerSync() calls toolbar-only refreshSyncStatus() on start and full refresh() on finish
        let resolveSync!: (res: SyncResult) => void;
        const okResult: SyncResult = {
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 0,
            errors: [],
            events: [],
            summary: createEmptyRunSummary(),
            timestamp: 1700000010000,
            uploaded: 0
        };
        vi.spyOn(SyncEngine.prototype, "runSync").mockImplementationOnce(
            (): Promise<SyncResult> =>
                new Promise<SyncResult>((resolve) => {
                    resolveSync = resolve;
                })
        );
        const syncPromise: Promise<SyncResult | null> = plugin.triggerSync("manual");
        expect(refreshStatusASpy).toHaveBeenCalledTimes(1);
        expect(refreshASpy).toHaveBeenCalledTimes(0);
        resolveSync(okResult);
        await syncPromise;
        expect(refreshASpy).toHaveBeenCalledTimes(1);

        // 3. Unloading mid-sync suppresses post-unload history write, notices, and refreshes
        const recordRunSpy = vi.spyOn(
            SyncHistoryStore.prototype,
            "recordRunWithoutSnapshot"
        );
        recordRunSpy.mockClear();
        notifySpy.mockClear();
        refreshASpy.mockClear();
        vi.spyOn(SyncEngine.prototype, "runSync").mockImplementationOnce(
            (): Promise<SyncResult> =>
                new Promise<SyncResult>((resolve) => {
                    resolveSync = resolve;
                })
        );
        const midUnloadSync: Promise<SyncResult | null> = plugin.triggerSync("manual");
        plugin.onunload();
        resolveSync(okResult);
        expect(await midUnloadSync).toBeNull();
        expect(recordRunSpy).not.toHaveBeenCalled();
        expect(refreshASpy).not.toHaveBeenCalled();

        // 4. triggerSync() after onunload() returns null immediately without running
        const runSyncSpy = vi.spyOn(SyncEngine.prototype, "runSync");
        runSyncSpy.mockClear();
        expect(await plugin.triggerSync("manual")).toBeNull();
        expect(runSyncSpy).not.toHaveBeenCalled();
    });

    it("manages AbortController lifecycle in cancelActiveSync(), onunload(), and cancelled triggerSync() runs", async () => {
        const { app, plugin, secretStorage } = createTestPlugin("MyVault");
        const statusBarEl: HTMLElement = document.createElement("div");
        statusBarEl.setText = (val: string): void => {
            statusBarEl.textContent = val;
        };
        vi.spyOn(plugin, "addStatusBarItem").mockReturnValue(statusBarEl);
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        const errorSpy = vi
            .spyOn(log, "error")
            .mockImplementation((): void => undefined);
        const leaf: MockWorkspaceLeaf = new MockWorkspaceLeaf(app);
        Object.assign(app, {
            workspace: {
                getLeavesOfType: (): MockWorkspaceLeaf[] => [leaf]
            }
        });
        const view: SyncLogView = new SyncLogView(
            leaf as unknown as import("obsidian").WorkspaceLeaf,
            plugin
        );
        leaf.view = view;
        const refreshStatusSpy = vi
            .spyOn(view, "refreshSyncStatus")
            .mockImplementation((): void => undefined);
        const refreshFullSpy = vi
            .spyOn(view, "refresh")
            .mockImplementation((): void => undefined);

        await plugin.onload();
        secretStorage.setSecret(
            DEFAULT_APP_PASSWORD_SECRET_ID,
            "app-password-123"
        );
        plugin.settings = createConfiguredSettings();

        // 1. Idle cancelActiveSync() is a safe no-op
        expect(plugin.isCancellingSync()).toBe(false);
        plugin.cancelActiveSync();
        expect(plugin.isCancellingSync()).toBe(false);
        expect(statusBarEl.textContent).toBe("");

        // 2. Mid-plan cancelled SyncResult with completed transfers preserves counts, avoids error status, and resets controller
        let capturedSignal: AbortSignal | undefined = undefined;
        let resolveRun!: (res: SyncResult) => void;
        const runSyncSpy = vi
            .spyOn(SyncEngine.prototype, "runSync")
            .mockImplementationOnce(
                (signal?: AbortSignal): Promise<SyncResult> => {
                    capturedSignal = signal;
                    return new Promise<SyncResult>((resolve) => {
                        resolveRun = resolve;
                    });
                }
            );
        const syncPromise1: Promise<SyncResult | null> =
            plugin.triggerSync("manual");
        expect(capturedSignal).toBeDefined();
        expect(capturedSignal!.aborted).toBe(false);
        expect(plugin.isCancellingSync()).toBe(false);
        expect(refreshStatusSpy).toHaveBeenCalledTimes(1);

        plugin.cancelActiveSync();
        expect(capturedSignal!.aborted).toBe(true);
        expect(plugin.isCancellingSync()).toBe(true);
        expect(statusBarEl.textContent).toBe("Cancelling synchronization...");
        expect(refreshStatusSpy).toHaveBeenCalledTimes(2);
        // Repeated cancelActiveSync() is idempotent
        plugin.cancelActiveSync();
        expect(refreshStatusSpy).toHaveBeenCalledTimes(2);

        const cancelledWithTransfers: SyncResult = {
            cancelled: true,
            conflictsResolved: 0,
            deletedLocal: 1,
            deletedRemote: 0,
            downloaded: 2,
            errors: [],
            events: [
                { isDirectory: false, kind: "upload", path: "A.md", size: 50 }
            ],
            summary: {
                ...createEmptyRunSummary(),
                deletedLocal: 1,
                downloaded: 2,
                uploaded: 3
            },
            timestamp: 1700000020000,
            uploaded: 3
        };
        resolveRun(cancelledWithTransfers);
        const out1: SyncResult | null = await syncPromise1;
        expect(out1).toEqual(cancelledWithTransfers);
        expect(plugin.isSyncing).toBe(false);
        expect(plugin.isCancellingSync()).toBe(false);
        expect(statusBarEl.textContent).toBe("");
        expect(statusBarEl.classList.contains("vaultdav-status-error")).toBe(
            false
        );
        expect(plugin.getSyncHistoryRuns()[0]?.status).toBe("cancelled");
        expect(plugin.getSyncHistoryRuns()[0]?.summary.uploaded).toBe(3);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Sync cancelled (up: 3, down: 2, conflicts: 0, del: 1)."
        );

        // 3. Mid-plan cancelled SyncResult with pre-cancel errors reports error count without setting status bar error styling
        runSyncSpy.mockResolvedValueOnce({
            cancelled: true,
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 1,
            errors: ["B.md: HTTP 500"],
            events: [
                {
                    isDirectory: false,
                    kind: "error",
                    message: "HTTP 500",
                    path: "B.md"
                }
            ],
            summary: {
                ...createEmptyRunSummary(),
                downloaded: 1,
                errors: 1,
                uploaded: 2
            },
            timestamp: 1700000021000,
            uploaded: 2
        });
        await plugin.triggerSync("manual");
        expect(statusBarEl.textContent).toBe("");
        expect(statusBarEl.classList.contains("vaultdav-status-error")).toBe(
            false
        );
        expect(plugin.getSyncHistoryRuns()[0]?.status).toBe("cancelled");
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Sync cancelled with 1 error(s) (up: 2, down: 1)."
        );

        // 4. Mid-plan cancelled SyncResult with zero completed changes emits simple "Sync cancelled."
        runSyncSpy.mockResolvedValueOnce({
            cancelled: true,
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 0,
            errors: [],
            events: [],
            summary: createEmptyRunSummary(),
            timestamp: 1700000022000,
            uploaded: 0
        });
        await plugin.triggerSync("manual");
        expect(notifySpy).toHaveBeenLastCalledWith("Sync cancelled.");
        expect(plugin.getSyncHistoryRuns()[0]?.status).toBe("cancelled");

        // 5. Pre-plan SyncCancelledError records cancelled run with empty summary, zero errors, no log.error(), returns null
        errorSpy.mockClear();
        runSyncSpy.mockRejectedValueOnce(new SyncCancelledError());
        const outPrePlan: SyncResult | null = await plugin.triggerSync("auto");
        expect(outPrePlan).toBeNull();
        expect(errorSpy).not.toHaveBeenCalled();
        expect(statusBarEl.classList.contains("vaultdav-status-error")).toBe(
            false
        );
        expect(plugin.getSyncHistoryRuns()[0]?.status).toBe("cancelled");
        expect(plugin.getSyncHistoryRuns()[0]?.summary.errors).toBe(0);
        expect(plugin.getSyncHistoryRuns()[0]?.events).toEqual([]);
        expect(notifySpy).toHaveBeenLastCalledWith("Sync cancelled.");

        // 6. onunload() aborts active AbortController without mutating DOM or recording post-unload history/notices
        const recordRunSpy = vi.spyOn(
            SyncHistoryStore.prototype,
            "recordRunWithoutSnapshot"
        );
        recordRunSpy.mockClear();
        notifySpy.mockClear();
        refreshStatusSpy.mockClear();
        refreshFullSpy.mockClear();
        const unloadSignals: Array<AbortSignal | undefined> = [];
        let rejectUnloadRun!: (err: unknown) => void;
        runSyncSpy.mockImplementationOnce(
            (signal?: AbortSignal): Promise<SyncResult> => {
                unloadSignals.push(signal);
                return new Promise<SyncResult>((_resolve, reject) => {
                    rejectUnloadRun = reject;
                });
            }
        );
        const unloadSyncPromise: Promise<SyncResult | null> =
            plugin.triggerSync("manual");
        expect(refreshStatusSpy).toHaveBeenCalledTimes(1);
        const reportProgressSpy = vi.spyOn(plugin, "reportProgress");

        plugin.onunload();
        expect(unloadSignals[0]?.aborted).toBe(true);
        // onunload calls reportProgress("") once and must NOT write "Cancelling synchronization..." or refresh views
        expect(reportProgressSpy).not.toHaveBeenCalledWith(
            "Cancelling synchronization..."
        );
        expect(refreshStatusSpy).toHaveBeenCalledTimes(1);

        rejectUnloadRun(new SyncCancelledError());
        expect(await unloadSyncPromise).toBeNull();
        expect(recordRunSpy).not.toHaveBeenCalled();
        expect(refreshFullSpy).not.toHaveBeenCalled();
        expect(notifySpy).toHaveBeenCalledTimes(1); // Only "Starting synchronization..."
        expect(plugin.isSyncing).toBe(false);
        expect(plugin.isCancellingSync()).toBe(false);

        // 7. onunload() while awaiting recordSyncRunSafely() after mid-plan cancel or pre-plan cancel suppresses post-unload notices and view refreshes
        for (const outcomeKind of ["mid-plan", "pre-plan"] as const) {
            await plugin.onload();
            plugin.settings = createConfiguredSettings();
            recordRunSpy.mockClear();
            notifySpy.mockClear();
            refreshFullSpy.mockClear();
            reportProgressSpy.mockClear();

            let releaseRecordRun!: () => void;
            let resolveRecordStarted!: () => void;
            const recordStarted: Promise<void> = new Promise<void>(
                (resolve) => {
                    resolveRecordStarted = resolve;
                }
            );
            recordRunSpy.mockImplementationOnce(async () => {
                resolveRecordStarted();
                await new Promise<void>((resolve) => {
                    releaseRecordRun = resolve;
                });
            });
            if (outcomeKind === "mid-plan") {
                runSyncSpy.mockResolvedValueOnce({
                    cancelled: true,
                    conflictsResolved: 0,
                    deletedLocal: 0,
                    deletedRemote: 0,
                    downloaded: 0,
                    errors: [],
                    events: [],
                    summary: createEmptyRunSummary(),
                    timestamp: 1700000025000,
                    uploaded: 0
                });
            } else {
                runSyncSpy.mockRejectedValueOnce(new SyncCancelledError());
            }

            const pendingPromise: Promise<SyncResult | null> =
                plugin.triggerSync("manual");
            await recordStarted;
            plugin.onunload();
            releaseRecordRun();
            expect(await pendingPromise).toBeNull();
            expect(notifySpy).toHaveBeenCalledTimes(1); // Only "Starting synchronization..."
            expect(refreshFullSpy).not.toHaveBeenCalled();
            expect(plugin.isSyncing).toBe(false);
            expect(plugin.isCancellingSync()).toBe(false);
        }
    });

    it("keeps real-time sync disabled by default on startup and legacy data.json with zero vault listeners or timers", async () => {
        vi.useFakeTimers();
        const registeredListeners: Map<string, Set<(...args: unknown[]) => void>> =
            new Map<string, Set<(...args: unknown[]) => void>>();
        const layoutCallbacks: Array<() => void> = [];
        const vaultOnSpy = vi.fn(
            (name: string, cb: (...args: unknown[]) => void): EventRef => {
                let bucket: Set<(...args: unknown[]) => void> | undefined =
                    registeredListeners.get(name);
                if (bucket === undefined) {
                    bucket = new Set<(...args: unknown[]) => void>();
                    registeredListeners.set(name, bucket);
                }
                bucket.add(cb);
                return {
                    off: (): void => {
                        bucket?.delete(cb);
                    }
                } as unknown as EventRef;
            }
        );

        const { app, plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
        (
            app as unknown as {
                vault: { on: typeof vaultOnSpy };
                workspace: { onLayoutReady: (cb: () => void) => void };
            }
        ).vault.on = vaultOnSpy;
        (
            app as unknown as {
                workspace: { onLayoutReady: (cb: () => void) => void };
            }
        ).workspace = {
            onLayoutReady: (cb: () => void): void => {
                layoutCallbacks.push(cb);
            }
        };

        // Legacy data.json without enableRealtimeSync or realtimeDebounceSeconds
        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            appPasswordSecret: DEFAULT_APP_PASSWORD_SECRET_ID,
            remoteBaseDir: "ObsidianVault",
            url: "https://cloud.example.com",
            username: "alice"
        });
        const targetedSpy = vi.spyOn(SyncEngine.prototype, "runTargetedSync");
        const setTimeoutSpy = vi.spyOn(window, "setTimeout");

        await plugin.onload();
        expect(plugin.settings.enableRealtimeSync).toBe(false);
        expect(plugin.settings.realtimeDebounceSeconds).toBe(5);
        expect(layoutCallbacks).toHaveLength(1);
        layoutCallbacks[0]?.();

        expect(vaultOnSpy).not.toHaveBeenCalled();
        expect(setTimeoutSpy).not.toHaveBeenCalled();
        vi.advanceTimersByTime(60_000);
        expect(targetedSpy).not.toHaveBeenCalled();
        plugin.onunload();
    });

    it("manages real-time sync enable/disable, onLayoutReady gating, quiet targeted sync, debounce updates, overflow, cancel, and unload cleanup", async () => {
        vi.useFakeTimers();
        const listeners: Map<string, Set<(...args: unknown[]) => void>> = new Map<
            string,
            Set<(...args: unknown[]) => void>
        >();
        const emitVaultEvent = (name: string, ...args: unknown[]): void => {
            const bucket: Set<(...args: unknown[]) => void> | undefined =
                listeners.get(name);
            if (bucket !== undefined) {
                for (const cb of [...bucket]) {
                    cb(...args);
                }
            }
        };
        const activeListenerCount = (): number => {
            let count: number = 0;
            for (const bucket of listeners.values()) {
                count += bucket.size;
            }
            return count;
        };
        const layoutCallbacks: Array<() => void> = [];
        const vaultOnSpy = vi.fn(
            (name: string, cb: (...args: unknown[]) => void): EventRef => {
                let bucket: Set<(...args: unknown[]) => void> | undefined =
                    listeners.get(name);
                if (bucket === undefined) {
                    bucket = new Set<(...args: unknown[]) => void>();
                    listeners.set(name, bucket);
                }
                bucket.add(cb);
                return {
                    off: (): void => {
                        bucket?.delete(cb);
                    }
                } as unknown as EventRef;
            }
        );

        const { app, plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
        (
            app as unknown as {
                vault: { on: typeof vaultOnSpy };
                workspace: { onLayoutReady: (cb: () => void) => void };
            }
        ).vault.on = vaultOnSpy;
        (
            app as unknown as {
                workspace: { onLayoutReady: (cb: () => void) => void };
            }
        ).workspace = {
            onLayoutReady: (cb: () => void): void => {
                layoutCallbacks.push(cb);
            }
        };

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            appPasswordSecret: DEFAULT_APP_PASSWORD_SECRET_ID,
            enableRealtimeSync: true,
            realtimeDebounceSeconds: 3,
            remoteBaseDir: "ObsidianVault",
            url: "https://cloud.example.com",
            username: "alice"
        });
        vi.spyOn(plugin, "saveData").mockResolvedValue(undefined);
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        const recordRunSpy = vi
            .spyOn(SyncHistoryStore.prototype, "recordRunWithoutSnapshot")
            .mockResolvedValue(undefined);
        const targetedSpy = vi
            .spyOn(SyncEngine.prototype, "runTargetedSync")
            .mockResolvedValue({
                conflictsResolved: 0,
                deletedLocal: 0,
                deletedRemote: 0,
                downloaded: 0,
                errors: [],
                events: [{ isDirectory: false, kind: "upload", path: "Notes/a.md", size: 5 }],
                summary: { ...createEmptyRunSummary(), bytesUploaded: 5, uploaded: 1 },
                timestamp: 1_700_000_000_000,
                uploaded: 1
            });

        // 1. Before onLayoutReady fires, zero vault listeners are attached
        await plugin.onload();
        expect(vaultOnSpy).not.toHaveBeenCalled();
        expect(activeListenerCount()).toBe(0);

        // 2. Once onLayoutReady fires, create/modify/delete/rename listeners attach
        layoutCallbacks[0]?.();
        expect(vaultOnSpy).toHaveBeenCalledTimes(4);
        expect(activeListenerCount()).toBe(4);

        const fileA: MockTFile = new MockTFile();
        fileA.path = "Notes/a.md";
        const folderB: MockTFolder = new MockTFolder();
        folderB.path = "Notes/Sub";
        emitVaultEvent("modify", fileA as unknown as TAbstractFile);
        emitVaultEvent("create", folderB as unknown as TAbstractFile);

        await vi.advanceTimersByTimeAsync(2999);
        expect(targetedSpy).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(targetedSpy).toHaveBeenCalledTimes(1);
        const passedEvents: ReadonlyArray<QueuedVaultEvent> =
            targetedSpy.mock.calls[0]?.[0] ?? [];
        expect(passedEvents).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ isDirectory: false, path: "Notes/a.md", type: "modify" }),
                expect.objectContaining({ isDirectory: true, path: "Notes/Sub", type: "create" })
            ])
        );
        // Quiet policy: zero Notice popups on routine success, history recorded as trigger: "auto"
        expect(notifySpy).not.toHaveBeenCalled();
        expect(recordRunSpy).toHaveBeenCalledTimes(1);
        expect(recordRunSpy.mock.calls[0]?.[0]?.trigger).toBe("auto");
        expect(recordRunSpy.mock.calls[0]?.[0]?.status).toBe("success");

        // 3. Updating realtimeDebounceSeconds updates delay WITHOUT re-registering vault listeners
        plugin.settings.realtimeDebounceSeconds = 1;
        await plugin.saveSettings();
        expect(vaultOnSpy).toHaveBeenCalledTimes(4);
        expect(activeListenerCount()).toBe(4);

        emitVaultEvent("modify", fileA as unknown as TAbstractFile);
        await vi.advanceTimersByTimeAsync(1000);
        expect(targetedSpy).toHaveBeenCalledTimes(2);

        // 4. Partial error notifies user and marks status bar error
        targetedSpy.mockResolvedValueOnce({
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 0,
            errors: ["Notes/a.md: 500"],
            events: [{ isDirectory: false, kind: "error", message: "500", path: "Notes/a.md" }],
            summary: { ...createEmptyRunSummary(), errors: 1 },
            timestamp: 1_700_000_005_000,
            uploaded: 0
        });
        emitVaultEvent("modify", fileA as unknown as TAbstractFile);
        await vi.advanceTimersByTimeAsync(1000);
        expect(notifySpy).toHaveBeenCalledTimes(1);
        expect(notifySpy.mock.calls[0]?.[0]).toContain("error(s)");

        // 5. Cancellation integrates with cancelActiveSync() and records cancelled run quietly
        notifySpy.mockClear();
        recordRunSpy.mockClear();
        const capturedSignals: Array<AbortSignal | undefined> = [];
        let resolveCancelled!: (res: SyncResult) => void;
        targetedSpy.mockImplementationOnce(
            (_events: ReadonlyArray<QueuedVaultEvent>, signal?: AbortSignal): Promise<SyncResult> => {
                capturedSignals.push(signal);
                return new Promise<SyncResult>((resolve) => {
                    resolveCancelled = resolve;
                });
            }
        );
        const cancelRunPromise: Promise<SyncResult | null> = plugin.triggerTargetedSync([
            { isDirectory: false, path: "Notes/a.md", timestamp: 1_700_000_010_000, type: "modify" }
        ]);
        expect(plugin.isSyncing).toBe(true);
        plugin.cancelActiveSync();
        expect(capturedSignals[0]?.aborted).toBe(true);
        resolveCancelled({
            cancelled: true,
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 0,
            errors: [],
            events: [],
            summary: createEmptyRunSummary(),
            timestamp: 1_700_000_010_000,
            uploaded: 0
        });
        const cancelResult: SyncResult | null = await cancelRunPromise;
        expect(cancelResult?.cancelled).toBe(true);
        expect(recordRunSpy).toHaveBeenCalledTimes(1);
        expect(recordRunSpy.mock.calls[0]?.[0]?.status).toBe("cancelled");
        expect(recordRunSpy.mock.calls[0]?.[0]?.trigger).toBe("auto");
        expect(notifySpy).not.toHaveBeenCalled();

        // 5b. Uncaught failure notifies user and records failed run with trigger: "auto"
        notifySpy.mockClear();
        recordRunSpy.mockClear();
        const errorLogSpy = vi
            .spyOn(log, "error")
            .mockImplementation((): void => undefined);
        targetedSpy.mockRejectedValueOnce(new Error("Network offline"));
        const failedResult: SyncResult | null = await plugin.triggerTargetedSync([
            { isDirectory: false, path: "Notes/a.md", timestamp: 1_700_000_011_000, type: "modify" }
        ]);
        expect(failedResult).toBeNull();
        expect(recordRunSpy).toHaveBeenCalledTimes(1);
        expect(recordRunSpy.mock.calls[0]?.[0]?.status).toBe("failed");
        expect(recordRunSpy.mock.calls[0]?.[0]?.trigger).toBe("auto");
        expect(notifySpy).toHaveBeenCalledWith("Sync failed: Network offline");
        errorLogSpy.mockRestore();

        // 5c. Unconfigured state skips triggerTargetedSync silently with zero notices
        notifySpy.mockClear();
        const savedUrl: string = plugin.settings.url;
        plugin.settings.url = "";
        expect(
            await plugin.triggerTargetedSync([
                { isDirectory: false, path: "Notes/a.md", timestamp: 1_700_000_012_000, type: "modify" }
            ])
        ).toBeNull();
        expect(notifySpy).not.toHaveBeenCalled();
        plugin.settings.url = savedUrl;

        // 6. Overflow falls back to triggerSync("auto")
        const triggerSyncSpy = vi
            .spyOn(plugin, "triggerSync")
            .mockResolvedValue(null);
        for (let i: number = 0; i <= MAX_PENDING_WATCHER_EVENTS; i += 1) {
            const f: MockTFile = new MockTFile();
            f.path = `Notes/bulk-${i}.md`;
            emitVaultEvent("modify", f as unknown as TAbstractFile);
        }
        await vi.advanceTimersByTimeAsync(1000);
        expect(triggerSyncSpy).toHaveBeenCalledTimes(1);
        expect(triggerSyncSpy).toHaveBeenCalledWith("auto");

        // 7. Disabling enableRealtimeSync detaches all listeners and cancels pending timer
        targetedSpy.mockClear();
        emitVaultEvent("modify", fileA as unknown as TAbstractFile);
        plugin.settings.enableRealtimeSync = false;
        await plugin.saveSettings();
        expect(activeListenerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(targetedSpy).not.toHaveBeenCalled();

        // 8. Re-enabling attaches listeners again; onunload detaches listeners and blocks late onLayoutReady
        plugin.settings.enableRealtimeSync = true;
        await plugin.saveSettings();
        expect(activeListenerCount()).toBe(4);
        plugin.onunload();
        expect(activeListenerCount()).toBe(0);

        // Late onLayoutReady after onunload must NOT re-attach listeners
        const countBeforeLateReady: number = vaultOnSpy.mock.calls.length;
        layoutCallbacks[0]?.();
        expect(vaultOnSpy.mock.calls.length).toBe(countBeforeLateReady);
        expect(activeListenerCount()).toBe(0);
    });

    it("wires rename/delete events and suppresses post-sync local mutation echoes from both triggerSync and triggerTargetedSync", async () => {
        vi.useFakeTimers();
        const listeners: Map<string, Set<(...args: unknown[]) => void>> = new Map<
            string,
            Set<(...args: unknown[]) => void>
        >();
        const emitVaultEvent = (name: string, ...args: unknown[]): void => {
            const bucket: Set<(...args: unknown[]) => void> | undefined =
                listeners.get(name);
            if (bucket !== undefined) {
                for (const cb of [...bucket]) {
                    cb(...args);
                }
            }
        };
        const layoutCallbacks: Array<() => void> = [];
        const { app, plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
        (
            app as unknown as {
                vault: {
                    on: (
                        name: string,
                        cb: (...args: unknown[]) => void
                    ) => EventRef;
                };
                workspace: { onLayoutReady: (cb: () => void) => void };
            }
        ).vault.on = (
            name: string,
            cb: (...args: unknown[]) => void
        ): EventRef => {
            let bucket: Set<(...args: unknown[]) => void> | undefined =
                listeners.get(name);
            if (bucket === undefined) {
                bucket = new Set<(...args: unknown[]) => void>();
                listeners.set(name, bucket);
            }
            bucket.add(cb);
            return {
                off: (): void => {
                    bucket?.delete(cb);
                }
            } as unknown as EventRef;
        };
        (
            app as unknown as {
                workspace: { onLayoutReady: (cb: () => void) => void };
            }
        ).workspace = {
            onLayoutReady: (cb: () => void): void => {
                layoutCallbacks.push(cb);
            }
        };

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            appPasswordSecret: DEFAULT_APP_PASSWORD_SECRET_ID,
            enableRealtimeSync: true,
            realtimeDebounceSeconds: 1,
            remoteBaseDir: "ObsidianVault",
            url: "https://cloud.example.com",
            username: "alice"
        });
        vi.spyOn(log, "notify").mockImplementation((): void => undefined);
        vi.spyOn(
            SyncHistoryStore.prototype,
            "recordRunWithoutSnapshot"
        ).mockResolvedValue(undefined);

        // Full triggerSync invokes onLocalMutation when creating a local dir -> suppresses echo modify
        const runSyncSpy = vi
            .spyOn(SyncEngine.prototype, "runSync")
            .mockImplementationOnce(async function (this: SyncEngine): Promise<SyncResult> {
                await this.createLocalDirectory("SyncedFolder");
                return {
                    conflictsResolved: 0,
                    deletedLocal: 0,
                    deletedRemote: 0,
                    downloaded: 0,
                    errors: [],
                    events: [],
                    summary: createEmptyRunSummary(),
                    timestamp: Date.now(),
                    uploaded: 0
                };
            });
        const targetedSpy = vi
            .spyOn(SyncEngine.prototype, "runTargetedSync")
            .mockResolvedValue({
                conflictsResolved: 0,
                deletedLocal: 0,
                deletedRemote: 0,
                downloaded: 0,
                errors: [],
                events: [],
                summary: createEmptyRunSummary(),
                timestamp: Date.now(),
                uploaded: 0
            });

        await plugin.onload();
        layoutCallbacks[0]?.();

        await plugin.triggerSync("manual");
        expect(runSyncSpy).toHaveBeenCalledTimes(1);

        // Echo event immediately after full sync on SyncedFolder is suppressed
        const syncedFolder: MockTFolder = new MockTFolder();
        syncedFolder.path = "SyncedFolder";
        emitVaultEvent("create", syncedFolder as unknown as TAbstractFile);
        await vi.advanceTimersByTimeAsync(1500);
        expect(targetedSpy).not.toHaveBeenCalled();

        // Rename and delete events forward oldPath and directory flag cleanly
        targetedSpy.mockImplementationOnce(async function (
            this: SyncEngine
        ): Promise<SyncResult> {
            await this.createLocalDirectory("TargetedFolder");
            return {
                conflictsResolved: 0,
                deletedLocal: 0,
                deletedRemote: 0,
                downloaded: 0,
                errors: [],
                events: [],
                summary: createEmptyRunSummary(),
                timestamp: Date.now(),
                uploaded: 0
            };
        });
        const movedFile: MockTFile = new MockTFile();
        movedFile.path = "Notes/new.md";
        const deletedFolder: MockTFolder = new MockTFolder();
        deletedFolder.path = "OldFolder";
        emitVaultEvent("rename", movedFile as unknown as TAbstractFile, "Notes/old.md");
        emitVaultEvent("delete", deletedFolder as unknown as TAbstractFile);
        await vi.advanceTimersByTimeAsync(1000);
        expect(targetedSpy).toHaveBeenCalledTimes(1);
        expect(targetedSpy.mock.calls[0]?.[0]).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    isDirectory: false,
                    oldPath: "Notes/old.md",
                    path: "Notes/new.md",
                    type: "rename"
                }),
                expect.objectContaining({
                    isDirectory: true,
                    path: "OldFolder",
                    type: "delete"
                })
            ])
        );

        // Echo event immediately after targeted sync on TargetedFolder is suppressed
        const targetedFolder: MockTFolder = new MockTFolder();
        targetedFolder.path = "TargetedFolder";
        emitVaultEvent("create", targetedFolder as unknown as TAbstractFile);
        await vi.advanceTimersByTimeAsync(1500);
        expect(targetedSpy).toHaveBeenCalledTimes(1);

        // Re-entrancy guard and missing appPassword secret both return null quietly
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        plugin.isSyncing = true;
        expect(
            await plugin.triggerTargetedSync([
                { isDirectory: false, path: "Notes/busy.md", timestamp: Date.now(), type: "modify" }
            ])
        ).toBeNull();
        plugin.isSyncing = false;

        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "");
        expect(
            await plugin.triggerTargetedSync([
                { isDirectory: false, path: "Notes/no-pw.md", timestamp: Date.now(), type: "modify" }
            ])
        ).toBeNull();
        expect(notifySpy).not.toHaveBeenCalled();

        // Mobile null-safe statusBarItem still executes targeted sync cleanly
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
        (
            plugin as unknown as {
                statusBar: { detach: () => void };
            }
        ).statusBar.detach();
        const mobileRes: SyncResult | null = await plugin.triggerTargetedSync([
            { isDirectory: false, path: "Notes/mobile.md", timestamp: Date.now(), type: "modify" }
        ]);
        expect(mobileRes).not.toBeNull();
        expect(targetedSpy).toHaveBeenCalledTimes(2);
        plugin.onunload();
    });

    it("loads, persists, and propagates ignorePatterns and live setCustomIgnoreMatchers() updates to VaultWatcher", async () => {
        vi.useFakeTimers();
        const listeners: Map<string, Set<(...args: unknown[]) => void>> = new Map();
        const emitVaultEvent = (name: string, ...args: unknown[]): void => {
            const bucket: Set<(...args: unknown[]) => void> | undefined =
                listeners.get(name);
            if (bucket !== undefined) {
                for (const cb of bucket) {
                    cb(...args);
                }
            }
        };
        const layoutCallbacks: Array<() => void> = [];
        const { app, plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
        (
            app as unknown as {
                vault: {
                    on: (
                        name: string,
                        cb: (...args: unknown[]) => void
                    ) => EventRef;
                };
                workspace: { onLayoutReady: (cb: () => void) => void };
            }
        ).vault.on = (
            name: string,
            cb: (...args: unknown[]) => void
        ): EventRef => {
            let bucket: Set<(...args: unknown[]) => void> | undefined =
                listeners.get(name);
            if (bucket === undefined) {
                bucket = new Set<(...args: unknown[]) => void>();
                listeners.set(name, bucket);
            }
            bucket.add(cb);
            return {
                off: (): void => {
                    bucket?.delete(cb);
                }
            } as unknown as EventRef;
        };
        (
            app as unknown as {
                workspace: { onLayoutReady: (cb: () => void) => void };
            }
        ).workspace = {
            onLayoutReady: (cb: () => void): void => {
                layoutCallbacks.push(cb);
            }
        };

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            appPasswordSecret: DEFAULT_APP_PASSWORD_SECRET_ID,
            enableRealtimeSync: true,
            ignorePatterns: "Assets/**\r\n*.pdf\x00\x1f",
            realtimeDebounceSeconds: 2,
            remoteBaseDir: "ObsidianVault",
            url: "https://cloud.example.com",
            username: "alice"
        });
        const saveDataSpy = vi
            .spyOn(plugin, "saveData")
            .mockResolvedValue(undefined);
        const targetedSpy = vi
            .spyOn(SyncEngine.prototype, "runTargetedSync")
            .mockResolvedValue({
                conflictsResolved: 0,
                deletedLocal: 0,
                deletedRemote: 0,
                downloaded: 0,
                errors: [],
                events: [],
                summary: createEmptyRunSummary(),
                timestamp: Date.now(),
                uploaded: 0
            });

        await plugin.onload();
        expect(plugin.settings.ignorePatterns).toBe("Assets/**\n*.pdf");
        layoutCallbacks[0]?.();

        // Ignored files do not trigger targeted sync
        const ignoredImg: MockTFile = new MockTFile();
        ignoredImg.path = "Assets/photo.png";
        const ignoredPdf: MockTFile = new MockTFile();
        ignoredPdf.path = "Docs/manual.pdf";
        emitVaultEvent("create", ignoredImg as unknown as TAbstractFile);
        emitVaultEvent("modify", ignoredPdf as unknown as TAbstractFile);
        await vi.advanceTimersByTimeAsync(2500);
        expect(targetedSpy).not.toHaveBeenCalled();

        // Queue a pending file, then add an ignore rule matching it before debounce expires -> live setCustomIgnoreMatchers() drops it!
        const draftFile: MockTFile = new MockTFile();
        draftFile.path = "Drafts/wip.md";
        emitVaultEvent("modify", draftFile as unknown as TAbstractFile);
        await vi.advanceTimersByTimeAsync(500);

        plugin.settings.ignorePatterns = "Assets/**\r\nDrafts/**\x07";
        await plugin.saveSettings();
        expect(saveDataSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                ignorePatterns: "Assets/**\nDrafts/**"
            })
        );

        await vi.advanceTimersByTimeAsync(3000);
        expect(targetedSpy).not.toHaveBeenCalled();

        // Removing the rule allows previously ignored paths to sync
        plugin.settings.ignorePatterns = "";
        await plugin.saveSettings();
        emitVaultEvent("modify", draftFile as unknown as TAbstractFile);
        await vi.advanceTimersByTimeAsync(2000);
        expect(targetedSpy).toHaveBeenCalledTimes(1);
        expect(targetedSpy.mock.calls[0]?.[0]).toEqual([
            expect.objectContaining({ path: "Drafts/wip.md", type: "modify" })
        ]);

        plugin.onunload();
    });

    it("sanitizes ignorePatterns in getResolvedSettings() before constructing SyncEngine in triggerSync() and triggerTargetedSync()", async () => {
        const { plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
        plugin.settings = createConfiguredSettings({
            enableRealtimeSync: true,
            ignorePatterns: "Assets/**\rDrafts/**\x07"
        });

        const observedPatterns: string[] = [];
        const runSyncSpy = vi
            .spyOn(SyncEngine.prototype, "runSync")
            .mockImplementation(async function (this: SyncEngine): Promise<SyncResult> {
                const matchers = await this.loadCustomIgnoreMatchers();
                observedPatterns.push(
                    matchers
                        .map((rule) => `${rule.anchored ? "A:" : "U:"}${rule.segments.join("/")}`)
                        .join(",")
                );
                return {
                    conflictsResolved: 0,
                    deletedLocal: 0,
                    deletedRemote: 0,
                    downloaded: 0,
                    errors: [],
                    events: [],
                    summary: createEmptyRunSummary(),
                    timestamp: Date.now(),
                    uploaded: 0
                };
            });
        const targetedSpy = vi
            .spyOn(SyncEngine.prototype, "runTargetedSync")
            .mockImplementation(async function (this: SyncEngine): Promise<SyncResult> {
                const matchers = await this.loadCustomIgnoreMatchers();
                observedPatterns.push(
                    matchers
                        .map((rule) => `${rule.anchored ? "A:" : "U:"}${rule.segments.join("/")}`)
                        .join(",")
                );
                return {
                    conflictsResolved: 0,
                    deletedLocal: 0,
                    deletedRemote: 0,
                    downloaded: 0,
                    errors: [],
                    events: [],
                    summary: createEmptyRunSummary(),
                    timestamp: Date.now(),
                    uploaded: 0
                };
            });

        await plugin.triggerSync("manual");
        await plugin.triggerTargetedSync([
            { isDirectory: false, path: "Notes/a.md", timestamp: 1000, type: "modify" }
        ]);

        expect(runSyncSpy).toHaveBeenCalledTimes(1);
        expect(targetedSpy).toHaveBeenCalledTimes(1);
        expect(observedPatterns).toEqual([
            "A:assets,A:drafts",
            "A:assets,A:drafts"
        ]);
        plugin.onunload();
    });

    it("loads, sanitizes, and persists massDeleteFileThreshold and massDeletePercentThreshold in loadSettings() and saveSettings()", async () => {
        const { plugin } = createTestPlugin();
        const saveDataSpy = vi
            .spyOn(plugin, "saveData")
            .mockResolvedValue(undefined);

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            massDeleteFileThreshold: 0,
            massDeletePercentThreshold: 25.9
        });
        await plugin.loadSettings();
        expect(plugin.settings.massDeleteFileThreshold).toBe(0);
        expect(plugin.settings.massDeletePercentThreshold).toBe(25);

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            massDeleteFileThreshold: 50000,
            massDeletePercentThreshold: 200
        });
        await plugin.loadSettings();
        expect(plugin.settings.massDeleteFileThreshold).toBe(10000);
        expect(plugin.settings.massDeletePercentThreshold).toBe(100);

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            massDeleteFileThreshold: -5,
            massDeletePercentThreshold: Number.NaN
        });
        await plugin.loadSettings();
        expect(plugin.settings.massDeleteFileThreshold).toBe(50);
        expect(plugin.settings.massDeletePercentThreshold).toBe(10);

        plugin.settings.massDeleteFileThreshold = 15000;
        plugin.settings.massDeletePercentThreshold = -3;
        await plugin.saveSettings();
        expect(saveDataSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                massDeleteFileThreshold: 10000,
                massDeletePercentThreshold: 10
            })
        );
    });

    it("opens MassDeletionModal on manual sync, aborts cleanly when declined, completes when confirmed, and fails closed on auto and targeted sync", async () => {
        const t1: number = 1700000000000;
        const targetUrl: string =
            "https://cloud.example.com/remote.php/dav/files/alice/ObsidianVault";

        const createMassDeletePluginFixture = () => {
            const { app, plugin, secretStorage } = createTestPlugin();
            secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
            const records: Record<
                string,
                {
                    etag: string;
                    isDirectory: boolean;
                    lastSyncTime: number;
                    localMtime: number;
                    path: string;
                    remoteMtime: number;
                    size: number;
                }
            > = {};
            for (let i: number = 1; i <= 10; i += 1) {
                records[`note-${i}.md`] = {
                    etag: `etag-${i}`,
                    isDirectory: false,
                    lastSyncTime: t1,
                    localMtime: t1,
                    path: `note-${i}.md`,
                    remoteMtime: t1,
                    size: 4
                };
            }
            const stateJson: string = JSON.stringify({
                records,
                remoteTarget: targetUrl,
                version: 1
            });
            const adapter = app.vault.adapter as unknown as {
                exists: (path: string) => Promise<boolean>;
                list?: () => Promise<{ files: string[]; folders: string[] }>;
                mkdir: (path: string) => Promise<void>;
                read: (path: string) => Promise<string>;
                stat?: () => Promise<{
                    ctime: number;
                    mtime: number;
                    size: number;
                    type: "file";
                }>;
                write: (path: string, data: string) => Promise<void>;
            };
            adapter.exists = async (path: string): Promise<boolean> =>
                path.endsWith("sync-state.json");
            adapter.read = async (path: string): Promise<string> =>
                path.endsWith("sync-state.json") ? stateJson : "{}";
            adapter.list = async () => ({
                files: Array.from(
                    { length: 8 },
                    (_unused: unknown, index: number): string =>
                        `note-${index + 3}.md`
                ),
                folders: []
            });
            adapter.stat = async () => ({
                ctime: t1,
                mtime: t1,
                size: 4,
                type: "file"
            });

            const statusBarEl: HTMLElement = plugin.addStatusBarItem();
            statusBarEl.classList.add("vaultdav-status");
            vi.spyOn(plugin, "addStatusBarItem").mockReturnValue(statusBarEl);
            vi.spyOn(plugin, "loadData").mockResolvedValue(
                createConfiguredSettings({
                    enableRealtimeSync: true,
                    massDeleteFileThreshold: 50,
                    massDeletePercentThreshold: 10
                })
            );
            return { app, plugin, statusBarEl };
        };

        const remoteTenFiles: RemoteItem[] = Array.from(
            { length: 10 },
            (_unused: unknown, index: number): RemoteItem => ({
                etag: `etag-${index + 1}`,
                href: `/remote.php/dav/files/alice/ObsidianVault/note-${index + 1}.md`,
                isDirectory: false,
                mtime: t1,
                path: `note-${index + 1}.md`,
                size: 4
            })
        );

        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        vi.spyOn(WebDavClient.prototype, "ensureRemoteBaseDir").mockResolvedValue(
            undefined
        );
        vi.spyOn(WebDavClient.prototype, "walkRemote").mockResolvedValue(
            remoteTenFiles
        );
        const deleteItemSpy = vi
            .spyOn(WebDavClient.prototype, "deleteItem")
            .mockResolvedValue(undefined);
        vi.spyOn(WebDavClient.prototype, "statRemote").mockImplementation(
            async (path: string): Promise<RemoteItem | null> =>
                remoteTenFiles.find(
                    (item: RemoteItem): boolean => item.path === path
                ) ?? null
        );
        const recordedRuns: SyncRunRecord[] = [];
        vi.spyOn(
            SyncHistoryStore.prototype,
            "recordRunWithoutSnapshot"
        ).mockImplementation(async (run: SyncRunRecord): Promise<void> => {
            recordedRuns.push(run);
        });

        // 1. Manual sync -> opens MassDeletionModal; user declines via Cancel
        {
            const { plugin, statusBarEl } = createMassDeletePluginFixture();
            await plugin.onload();
            MockModal.instances.length = 0;
            MockSetting.instances.length = 0;
            notifySpy.mockClear();
            deleteItemSpy.mockClear();
            recordedRuns.length = 0;

            const syncPromise: Promise<SyncResult | null> =
                plugin.triggerSync("manual");
            await vi.waitFor(() => {
                expect(MockModal.instances.length).toBe(1);
            });
            expect(MockModal.instances[0]?.title).toBe("Confirm mass deletion");
            const cancelBtn = MockSetting.instances[0]?.buttons[0];
            expect(cancelBtn?.buttonEl.textContent).toBe("Cancel");
            cancelBtn?.buttonEl.click();

            const result: SyncResult | null = await syncPromise;
            expect(result?.aborted).toBe(true);
            expect(deleteItemSpy).not.toHaveBeenCalled();
            expect(recordedRuns).toHaveLength(1);
            expect(recordedRuns[0]?.status).toBe("cancelled");
            expect(recordedRuns[0]?.trigger).toBe("manual");
            expect(recordedRuns[0]?.summary.warnings).toBe(1);
            expect(notifySpy).toHaveBeenCalledWith(
                "Synchronization aborted by mass deletion safety guard."
            );
            expect(statusBarEl.classList.contains("vaultdav-status-error")).toBe(
                false
            );
            plugin.onunload();
        }

        // 2. Manual sync -> opens MassDeletionModal; user confirms via Delete files
        {
            const { plugin } = createMassDeletePluginFixture();
            await plugin.onload();
            MockModal.instances.length = 0;
            MockSetting.instances.length = 0;
            notifySpy.mockClear();
            deleteItemSpy.mockClear();
            recordedRuns.length = 0;

            const syncPromise: Promise<SyncResult | null> =
                plugin.triggerSync("manual");
            await vi.waitFor(() => {
                expect(MockModal.instances.length).toBe(1);
            });
            const deleteBtn = MockSetting.instances[0]?.buttons[1];
            expect(deleteBtn?.buttonEl.textContent).toBe("Delete files");
            deleteBtn?.buttonEl.click();

            const result: SyncResult | null = await syncPromise;
            expect(result?.aborted).toBeUndefined();
            expect(result?.deletedRemote).toBe(2);
            expect(deleteItemSpy).toHaveBeenCalledTimes(2);
            expect(recordedRuns).toHaveLength(1);
            expect(recordedRuns[0]?.status).toBe("success");
            plugin.onunload();
        }

        // 3. Auto sync -> fails closed without modal, records failed, sets status bar error, notifies
        {
            const { plugin, statusBarEl } = createMassDeletePluginFixture();
            await plugin.onload();
            MockModal.instances.length = 0;
            MockSetting.instances.length = 0;
            notifySpy.mockClear();
            deleteItemSpy.mockClear();
            recordedRuns.length = 0;

            const result: SyncResult | null = await plugin.triggerSync("auto");
            expect(MockModal.instances.length).toBe(0);
            expect(result?.aborted).toBe(true);
            expect(deleteItemSpy).not.toHaveBeenCalled();
            expect(recordedRuns).toHaveLength(1);
            expect(recordedRuns[0]?.status).toBe("failed");
            expect(recordedRuns[0]?.trigger).toBe("auto");
            expect(statusBarEl.classList.contains("vaultdav-status-error")).toBe(
                true
            );
            expect(statusBarEl.textContent).toBe(
                "VaultDAV: mass deletion blocked"
            );
            expect(notifySpy).toHaveBeenCalledWith(
                "Mass deletion blocked by safety guard; run a manual sync to review and confirm."
            );
            plugin.onunload();
        }

        // 4. Targeted real-time sync -> fails closed without modal, records failed, sets status bar error, notifies
        {
            const { plugin, statusBarEl } = createMassDeletePluginFixture();
            await plugin.onload();
            MockModal.instances.length = 0;
            MockSetting.instances.length = 0;
            notifySpy.mockClear();
            deleteItemSpy.mockClear();
            recordedRuns.length = 0;

            const result: SyncResult | null = await plugin.triggerTargetedSync([
                { isDirectory: false, path: "note-1.md", timestamp: t1, type: "delete" },
                { isDirectory: false, path: "note-2.md", timestamp: t1, type: "delete" }
            ]);
            expect(MockModal.instances.length).toBe(0);
            expect(result?.aborted).toBe(true);
            expect(deleteItemSpy).not.toHaveBeenCalled();
            expect(recordedRuns).toHaveLength(1);
            expect(recordedRuns[0]?.status).toBe("failed");
            expect(recordedRuns[0]?.trigger).toBe("auto");
            expect(statusBarEl.classList.contains("vaultdav-status-error")).toBe(
                true
            );
            expect(statusBarEl.textContent).toBe(
                "VaultDAV: mass deletion blocked"
            );
            expect(notifySpy).toHaveBeenCalledWith(
                "Mass deletion blocked by safety guard; run a manual sync to review and confirm."
            );
            plugin.onunload();
        }
    });

    it("closes an open MassDeletionModal on cancelActiveSync() and onunload(), and respects isUnloaded after recordSyncRunSafely() on abort", async () => {
        const t1: number = 1700000000000;
        const targetUrl: string =
            "https://cloud.example.com/remote.php/dav/files/alice/ObsidianVault";
        const remoteTenFiles: RemoteItem[] = Array.from(
            { length: 10 },
            (_unused: unknown, index: number): RemoteItem => ({
                etag: `etag-${index + 1}`,
                href: `/remote.php/dav/files/alice/ObsidianVault/note-${index + 1}.md`,
                isDirectory: false,
                mtime: t1,
                path: `note-${index + 1}.md`,
                size: 4
            })
        );
        const localEightFiles: LocalItem[] = Array.from(
            { length: 8 },
            (_unused: unknown, index: number): LocalItem => ({
                ctime: t1,
                isDirectory: false,
                mtime: t1,
                path: `note-${index + 3}.md`,
                size: 4
            })
        );

        const setupPlugin = async () => {
            const { app, plugin, secretStorage } = createTestPlugin();
            secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
            const records: Record<
                string,
                {
                    etag: string;
                    isDirectory: boolean;
                    lastSyncTime: number;
                    localMtime: number;
                    path: string;
                    remoteMtime: number;
                    size: number;
                }
            > = {};
            for (let i: number = 1; i <= 10; i += 1) {
                records[`note-${i}.md`] = {
                    etag: `etag-${i}`,
                    isDirectory: false,
                    lastSyncTime: t1,
                    localMtime: t1,
                    path: `note-${i}.md`,
                    remoteMtime: t1,
                    size: 4
                };
            }
            const stateJson: string = JSON.stringify({
                records,
                remoteTarget: targetUrl,
                version: 1
            });
            const adapter = app.vault.adapter as unknown as {
                exists: (path: string) => Promise<boolean>;
                read: (path: string) => Promise<string>;
            };
            adapter.exists = async (path: string): Promise<boolean> =>
                path.endsWith("sync-state.json");
            adapter.read = async (path: string): Promise<string> =>
                path.endsWith("sync-state.json") ? stateJson : "{}";
            vi.spyOn(plugin, "loadData").mockResolvedValue(
                createConfiguredSettings({ enableRealtimeSync: true })
            );
            await plugin.onload();
            return plugin;
        };

        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        vi.spyOn(WebDavClient.prototype, "ensureRemoteBaseDir").mockResolvedValue(
            undefined
        );
        vi.spyOn(WebDavClient.prototype, "walkRemote").mockResolvedValue(
            remoteTenFiles
        );
        vi.spyOn(SyncEngine.prototype, "walkLocal").mockResolvedValue(
            localEightFiles
        );
        const recordedRuns: SyncRunRecord[] = [];
        vi.spyOn(
            SyncHistoryStore.prototype,
            "recordRunWithoutSnapshot"
        ).mockImplementation(async (run: SyncRunRecord): Promise<void> => {
            recordedRuns.push(run);
        });

        // 1. cancelActiveSync() closes modal and records cancelled run
        {
            const plugin = await setupPlugin();
            MockModal.instances.length = 0;
            recordedRuns.length = 0;
            notifySpy.mockClear();

            const syncPromise: Promise<SyncResult | null> =
                plugin.triggerSync("manual");
            await vi.waitFor(() => {
                expect(MockModal.instances.length).toBe(1);
            });
            const modal: MockModal | undefined = MockModal.instances[0];
            expect(modal?.isOpen).toBe(true);

            plugin.cancelActiveSync();
            const result: SyncResult | null = await syncPromise;
            expect(modal?.isOpen).toBe(false);
            expect(result?.cancelled).toBe(true);
            expect(result?.aborted).toBeUndefined();
            expect(recordedRuns).toHaveLength(1);
            expect(recordedRuns[0]?.status).toBe("cancelled");
            expect(notifySpy).toHaveBeenCalledWith("Sync cancelled.");
            plugin.onunload();
        }

        // 2. onunload() closes open modal and returns null
        {
            const plugin = await setupPlugin();
            MockModal.instances.length = 0;

            const syncPromise: Promise<SyncResult | null> =
                plugin.triggerSync("manual");
            await vi.waitFor(() => {
                expect(MockModal.instances.length).toBe(1);
            });
            const modal: MockModal | undefined = MockModal.instances[0];
            plugin.onunload();

            const result: SyncResult | null = await syncPromise;
            expect(modal?.isOpen).toBe(false);
            expect(result).toBeNull();
        }

        // 3. isUnloaded checked after recordSyncRunSafely() in both triggerSync() and triggerTargetedSync() abort branches
        {
            const plugin = await setupPlugin();
            notifySpy.mockClear();
            vi.spyOn(
                SyncHistoryStore.prototype,
                "recordRunWithoutSnapshot"
            ).mockImplementationOnce(async (): Promise<void> => {
                plugin.onunload();
            });

            const autoResult: SyncResult | null = await plugin.triggerSync("auto");
            expect(autoResult).toBeNull();
            expect(notifySpy).not.toHaveBeenCalledWith(
                "Mass deletion blocked by safety guard; run a manual sync to review and confirm."
            );
        }

        {
            const plugin = await setupPlugin();
            notifySpy.mockClear();
            vi.spyOn(
                SyncHistoryStore.prototype,
                "recordRunWithoutSnapshot"
            ).mockImplementationOnce(async (): Promise<void> => {
                plugin.onunload();
            });

            const targetedResult: SyncResult | null =
                await plugin.triggerTargetedSync([
                    {
                        isDirectory: false,
                        path: "note-1.md",
                        timestamp: t1,
                        type: "delete"
                    },
                    {
                        isDirectory: false,
                        path: "note-2.md",
                        timestamp: t1,
                        type: "delete"
                    }
                ]);
            expect(targetedResult).toBeNull();
            expect(notifySpy).not.toHaveBeenCalledWith(
                "Mass deletion blocked by safety guard; run a manual sync to review and confirm."
            );
        }
    });

    it("persists interactive conflictStrategy and opens ConflictResolutionModal only on manual sync while auto and targeted syncs fall back to keep_both", async () => {
        const t1: number = 1700000000000;
        const t2: number = 1700000060000;
        const targetUrl: string =
            "https://cloud.example.com/remote.php/dav/files/alice/ObsidianVault";
        const encode = (text: string): ArrayBuffer => {
            const bytes: Uint8Array = new TextEncoder().encode(text);
            const buf: ArrayBuffer = new ArrayBuffer(bytes.byteLength);
            new Uint8Array(buf).set(bytes);
            return buf;
        };
        const decode = (buf: ArrayBuffer): string =>
            new TextDecoder("utf-8").decode(new Uint8Array(buf));

        // 1. loadSettings() and saveSettings() preserve "interactive" and sanitize invalid values
        {
            const { plugin } = createTestPlugin();
            const saveDataSpy = vi
                .spyOn(plugin, "saveData")
                .mockResolvedValue(undefined);
            vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
                conflictStrategy: "interactive"
            });
            await plugin.loadSettings();
            expect(plugin.settings.conflictStrategy).toBe("interactive");
            await plugin.saveSettings();
            expect(saveDataSpy).toHaveBeenLastCalledWith(
                expect.objectContaining({ conflictStrategy: "interactive" })
            );

            // Runtime corrupted value sanitized before saveData
            (
                plugin.settings as unknown as { conflictStrategy: string }
            ).conflictStrategy = "corrupted_mode";
            await plugin.saveSettings();
            expect(saveDataSpy).toHaveBeenLastCalledWith(
                expect.objectContaining({ conflictStrategy: "keep_both" })
            );
        }

        const createConflictFixture = async () => {
            const { app, plugin, secretStorage } = createTestPlugin();
            secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
            const localFiles: Map<string, ArrayBuffer> = new Map<
                string,
                ArrayBuffer
            >([["Notes/Doc.md", encode("shared\nlocal edit\nend")]]);
            let stateJson: string = JSON.stringify({
                records: {
                    Notes: {
                        etag: "dir-etag",
                        isDirectory: true,
                        lastSyncTime: t1,
                        localMtime: t1,
                        path: "Notes",
                        remoteMtime: t1,
                        size: 0
                    },
                    "Notes/Doc.md": {
                        etag: "base-etag",
                        isDirectory: false,
                        lastSyncTime: t1,
                        localMtime: t1,
                        path: "Notes/Doc.md",
                        remoteMtime: t1,
                        size: 10
                    }
                },
                remoteTarget: targetUrl,
                version: 1
            });
            const adapter = app.vault.adapter as unknown as {
                exists: (path: string) => Promise<boolean>;
                list: (
                    path: string
                ) => Promise<{ files: string[]; folders: string[] }>;
                mkdir: (path: string) => Promise<void>;
                read: (path: string) => Promise<string>;
                readBinary: (path: string) => Promise<ArrayBuffer>;
                stat: (
                    path: string
                ) => Promise<{
                    ctime: number;
                    mtime: number;
                    size: number;
                    type: "file";
                } | null>;
                write: (path: string, data: string) => Promise<void>;
                writeBinary: (
                    path: string,
                    content: ArrayBuffer
                ) => Promise<void>;
            };
            adapter.exists = async (path: string): Promise<boolean> =>
                path.endsWith("sync-state.json") || localFiles.has(path);
            adapter.list = async (): Promise<{
                files: string[];
                folders: string[];
            }> => ({
                files: Array.from(localFiles.keys()),
                folders: ["Notes"]
            });
            adapter.mkdir = async (): Promise<void> => undefined;
            adapter.read = async (path: string): Promise<string> =>
                path.endsWith("sync-state.json") ? stateJson : "{}";
            adapter.readBinary = async (path: string): Promise<ArrayBuffer> => {
                const found: ArrayBuffer | undefined = localFiles.get(path);
                if (found === undefined) {
                    throw new Error(`Missing local file: ${path}`);
                }
                return found;
            };
            adapter.stat = async (path: string) => {
                const found: ArrayBuffer | undefined = localFiles.get(path);
                if (found === undefined) {
                    return null;
                }
                return {
                    ctime: t1,
                    mtime: t2,
                    size: found.byteLength,
                    type: "file"
                };
            };
            adapter.write = async (path: string, data: string): Promise<void> => {
                if (path.endsWith("sync-state.json")) {
                    stateJson = data;
                }
            };
            adapter.writeBinary = async (
                path: string,
                content: ArrayBuffer
            ): Promise<void> => {
                localFiles.set(path, content);
            };
            vi.spyOn(plugin, "loadData").mockResolvedValue(
                createConfiguredSettings({
                    conflictStrategy: "interactive",
                    enableRealtimeSync: true
                })
            );
            await plugin.onload();
            return { localFiles, plugin };
        };

        const remoteBuf: ArrayBuffer = encode("shared\nremote edit\nend");
        const remoteItems: RemoteItem[] = [
            {
                etag: "dir-etag",
                href: "/remote.php/dav/files/alice/ObsidianVault/Notes/",
                isDirectory: true,
                mtime: t1,
                path: "Notes",
                size: 0
            },
            {
                etag: "remote-etag",
                href: "/remote.php/dav/files/alice/ObsidianVault/Notes/Doc.md",
                isDirectory: false,
                mtime: t2,
                path: "Notes/Doc.md",
                size: remoteBuf.byteLength
            }
        ];
        const localItems: LocalItem[] = [
            {
                ctime: t1,
                isDirectory: true,
                mtime: t1,
                path: "Notes",
                size: 0
            },
            {
                ctime: t1,
                isDirectory: false,
                mtime: t2,
                path: "Notes/Doc.md",
                size: encode("shared\nlocal edit\nend").byteLength
            }
        ];
        const uploadedPaths: string[] = [];
        vi.spyOn(log, "notify").mockImplementation((): void => undefined);
        vi.spyOn(WebDavClient.prototype, "createDirectory").mockResolvedValue(
            undefined
        );
        vi.spyOn(WebDavClient.prototype, "ensureRemoteBaseDir").mockResolvedValue(
            undefined
        );
        vi.spyOn(WebDavClient.prototype, "walkRemote").mockResolvedValue(
            remoteItems
        );
        vi.spyOn(WebDavClient.prototype, "statRemote").mockImplementation(
            async (path: string): Promise<RemoteItem | null> =>
                remoteItems.find(
                    (item: RemoteItem): boolean => item.path === path
                ) ?? null
        );
        vi.spyOn(
            WebDavClient.prototype,
            "downloadFileWithMetadata"
        ).mockResolvedValue({
            content: remoteBuf,
            etag: "remote-etag",
            mtime: t2
        });
        vi.spyOn(WebDavClient.prototype, "uploadFile").mockImplementation(
            async (path: string, content: ArrayBuffer): Promise<RemoteItem> => {
                uploadedPaths.push(path);
                return {
                    etag: "uploaded-etag",
                    href: `/remote.php/dav/files/alice/ObsidianVault/${path}`,
                    isDirectory: false,
                    mtime: t2 + 1000,
                    path,
                    size: content.byteLength
                };
            }
        );
        vi.spyOn(SyncEngine.prototype, "walkLocal").mockResolvedValue(
            localItems
        );
        const recordedRuns: SyncRunRecord[] = [];
        vi.spyOn(
            SyncHistoryStore.prototype,
            "recordRunWithoutSnapshot"
        ).mockImplementation(async (run: SyncRunRecord): Promise<void> => {
            recordedRuns.push(run);
        });

        // 2. Manual sync opens ConflictResolutionModal and saves merged result
        {
            const { localFiles, plugin } = await createConflictFixture();
            MockModal.instances.length = 0;
            MockSetting.instances.length = 0;
            uploadedPaths.length = 0;
            recordedRuns.length = 0;

            const syncPromise: Promise<SyncResult | null> =
                plugin.triggerSync("manual");
            await vi.waitFor(() => {
                expect(MockModal.instances.length).toBe(1);
            });
            const modal: MockModal | undefined = MockModal.instances[0];
            expect(modal?.title).toBe("Resolve conflict");
            const editorEl: HTMLTextAreaElement | null =
                modal?.contentEl.querySelector(
                    "textarea.vaultdav-conflict-editor"
                ) ?? null;
            expect(editorEl).not.toBeNull();
            if (editorEl !== null) {
                editorEl.value = "shared\nmerged cleanly\nend";
            }
            const saveMergedBtn = MockSetting.instances[0]?.buttons[3];
            expect(saveMergedBtn?.buttonEl.textContent).toBe("Save merged");
            saveMergedBtn?.buttonEl.click();

            const result: SyncResult | null = await syncPromise;
            expect(result?.summary.conflictsInteractive).toBe(1);
            expect(result?.events[0]?.resolution).toBe("interactive_merged");
            expect(
                decode(localFiles.get("Notes/Doc.md") as ArrayBuffer)
            ).toBe("shared\nmerged cleanly\nend");
            expect(uploadedPaths).toEqual(["Notes/Doc.md"]);
            expect(recordedRuns[0]?.summary.conflictsInteractive).toBe(1);
            plugin.onunload();
        }

        // 3. cancelActiveSync() and onunload() close an open ConflictResolutionModal
        {
            const { plugin } = await createConflictFixture();
            MockModal.instances.length = 0;
            MockSetting.instances.length = 0;
            uploadedPaths.length = 0;

            const syncPromise: Promise<SyncResult | null> =
                plugin.triggerSync("manual");
            await vi.waitFor(() => {
                expect(MockModal.instances.length).toBe(1);
            });
            const modal: MockModal | undefined = MockModal.instances[0];
            expect(modal?.isOpen).toBe(true);
            plugin.cancelActiveSync();

            const result: SyncResult | null = await syncPromise;
            expect(modal?.isOpen).toBe(false);
            expect(result?.cancelled).toBe(true);
            expect(uploadedPaths).toHaveLength(0);
            plugin.onunload();
        }

        {
            const { plugin } = await createConflictFixture();
            MockModal.instances.length = 0;
            MockSetting.instances.length = 0;

            const syncPromise: Promise<SyncResult | null> =
                plugin.triggerSync("manual");
            await vi.waitFor(() => {
                expect(MockModal.instances.length).toBe(1);
            });
            const modal: MockModal | undefined = MockModal.instances[0];
            plugin.onunload();

            const result: SyncResult | null = await syncPromise;
            expect(modal?.isOpen).toBe(false);
            expect(result).toBeNull();
        }

        // 4. Auto sync passes null handler and resolves via lossless keep_both without opening modal
        {
            const { plugin } = await createConflictFixture();
            MockModal.instances.length = 0;
            MockSetting.instances.length = 0;
            uploadedPaths.length = 0;

            const result: SyncResult | null = await plugin.triggerSync("auto");
            expect(MockModal.instances.length).toBe(0);
            expect(result?.summary.conflictsKeepBoth).toBe(1);
            expect(result?.summary.conflictsInteractive).toBe(0);
            expect(result?.events[0]?.resolution).toBe("keep_both");
            plugin.onunload();
        }

        // 5. Targeted real-time sync passes null handler and resolves via lossless keep_both without opening modal
        {
            const { plugin } = await createConflictFixture();
            MockModal.instances.length = 0;
            MockSetting.instances.length = 0;
            uploadedPaths.length = 0;

            const result: SyncResult | null = await plugin.triggerTargetedSync([
                {
                    isDirectory: false,
                    path: "Notes/Doc.md",
                    timestamp: t2,
                    type: "modify"
                }
            ]);
            expect(MockModal.instances.length).toBe(0);
            expect(result?.summary.conflictsKeepBoth).toBe(1);
            expect(result?.summary.conflictsInteractive).toBe(0);
            expect(result?.events[0]?.resolution).toBe("keep_both");
            plugin.onunload();
        }
    });

    it("loads, sanitizes, and persists pauseAutoSyncOnLowBattery and syncOnlyOnWifi in loadSettings() and saveSettings()", async () => {
        const { plugin } = createTestPlugin();
        const saveDataSpy = vi
            .spyOn(plugin, "saveData")
            .mockResolvedValue(undefined);

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            pauseAutoSyncOnLowBattery: true,
            syncOnlyOnWifi: true
        });
        await plugin.loadSettings();
        expect(plugin.settings.pauseAutoSyncOnLowBattery).toBe(true);
        expect(plugin.settings.syncOnlyOnWifi).toBe(true);

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            pauseAutoSyncOnLowBattery: "true",
            syncOnlyOnWifi: 1
        });
        await plugin.loadSettings();
        expect(plugin.settings.pauseAutoSyncOnLowBattery).toBe(false);
        expect(plugin.settings.syncOnlyOnWifi).toBe(false);

        plugin.settings.pauseAutoSyncOnLowBattery = true;
        plugin.settings.syncOnlyOnWifi = true;
        await plugin.saveSettings();
        expect(saveDataSpy).toHaveBeenLastCalledWith(
            expect.objectContaining({
                pauseAutoSyncOnLowBattery: true,
                syncOnlyOnWifi: true
            })
        );

        (
            plugin.settings as unknown as {
                pauseAutoSyncOnLowBattery: unknown;
                syncOnlyOnWifi: unknown;
            }
        ).pauseAutoSyncOnLowBattery = "yes";
        (
            plugin.settings as unknown as {
                pauseAutoSyncOnLowBattery: unknown;
                syncOnlyOnWifi: unknown;
            }
        ).syncOnlyOnWifi = 1;
        await plugin.saveSettings();
        expect(saveDataSpy).toHaveBeenLastCalledWith(
            expect.objectContaining({
                pauseAutoSyncOnLowBattery: false,
                syncOnlyOnWifi: false
            })
        );
    });

    it("skips automatic and real-time sync quietly on offline, cellular, or low battery while preserving manual sync bypass and status bar errors", async () => {
        vi.useFakeTimers();

        const createSuccessResult = (): SyncResult => ({
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 0,
            errors: [],
            events: [],
            summary: createEmptyRunSummary(),
            timestamp: 1_700_000_000_000,
            uploaded: 0
        });

        const vaultListeners: Map<
            string,
            Array<(file: TAbstractFile, oldPath?: string) => void>
        > = new Map();
        const layoutCallbacks: Array<() => void> = [];
        const registeredCommands: Command[] = [];
        const ribbonCallbacks: Map<string, (evt: MouseEvent) => void> =
            new Map();

        const { app, plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
        (
            app as unknown as {
                vault: {
                    on: (
                        name: string,
                        cb: (file: TAbstractFile, oldPath?: string) => void
                    ) => EventRef;
                };
                workspace: { onLayoutReady: (cb: () => void) => void };
            }
        ).vault.on = (
            name: string,
            cb: (file: TAbstractFile, oldPath?: string) => void
        ): EventRef => {
            const list = vaultListeners.get(name) ?? [];
            list.push(cb);
            vaultListeners.set(name, list);
            return {
                unload: (): void => undefined
            } as unknown as EventRef;
        };
        (
            app as unknown as {
                workspace: { onLayoutReady: (cb: () => void) => void };
            }
        ).workspace = {
            onLayoutReady: (cb: () => void): void => {
                layoutCallbacks.push(cb);
            }
        };

        const statusBarEl: HTMLElement = document.createElement("div");
        vi.spyOn(plugin, "addStatusBarItem").mockReturnValue(statusBarEl);
        vi.spyOn(plugin, "addCommand").mockImplementation(
            (command: Command): Command => {
                registeredCommands.push(command);
                return command;
            }
        );
        vi.spyOn(plugin, "addRibbonIcon").mockImplementation(
            (
                _icon: string,
                title: string,
                callback: (evt: MouseEvent) => void
            ): HTMLElement => {
                ribbonCallbacks.set(title, callback);
                return document.createElement("div");
            }
        );
        vi.spyOn(plugin, "loadData").mockResolvedValueOnce(
            createConfiguredSettings({
                enableRealtimeSync: true,
                pauseAutoSyncOnLowBattery: true,
                realtimeDebounceSeconds: 1,
                syncInterval: 1,
                syncOnlyOnWifi: true
            })
        );

        const debugSpy = vi
            .spyOn(log, "debug")
            .mockImplementation((): void => undefined);
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        const recordRunSpy = vi
            .spyOn(SyncHistoryStore.prototype, "recordRunWithoutSnapshot")
            .mockResolvedValue(undefined);
        const runSyncSpy = vi
            .spyOn(SyncEngine.prototype, "runSync")
            .mockResolvedValue(createSuccessResult());
        const runTargetedSpy = vi
            .spyOn(SyncEngine.prototype, "runTargetedSync")
            .mockResolvedValue(createSuccessResult());

        await plugin.onload();
        layoutCallbacks[0]?.();

        // Seed an existing error status bar indicator that quiet skips must NOT overwrite
        statusBarEl.textContent = "VaultDAV: 1 sync error";
        statusBarEl.classList.add("vaultdav-status-error");
        statusBarEl.setAttribute("title", "Open sync log");

        const sampleEvents: QueuedVaultEvent[] = [
            {
                isDirectory: false,
                path: "Notes/a.md",
                timestamp: 1_700_000_000_000,
                type: "modify"
            }
        ];

        // 1. Offline blocks scheduled interval, triggerSync("auto"), debounced real-time flush, triggerTargetedSync, and watcher overflow quietly
        vi.stubGlobal("navigator", { onLine: false });
        const modifyListeners: Array<
            (file: TAbstractFile, oldPath?: string) => void
        > = vaultListeners.get("modify") ?? [];
        expect(modifyListeners.length).toBeGreaterThan(0);

        expect(await plugin.triggerSync("auto")).toBeNull();
        expect(debugSpy).toHaveBeenCalledTimes(1);
        expect(debugSpy).toHaveBeenLastCalledWith(
            "Skipping auto-sync: Device is offline"
        );

        expect(await plugin.triggerTargetedSync(sampleEvents)).toBeNull();
        expect(debugSpy).toHaveBeenCalledTimes(2);
        expect(debugSpy).toHaveBeenLastCalledWith(
            "Skipping real-time sync: Device is offline"
        );

        // Debounced single-file real-time flush skips quietly
        const singleEditFile: MockTFile = new MockTFile();
        singleEditFile.path = "Notes/single-edit.md";
        for (const listener of modifyListeners) {
            listener(singleEditFile as unknown as TAbstractFile);
        }
        await vi.advanceTimersByTimeAsync(1_000);
        expect(debugSpy).toHaveBeenCalledTimes(3);
        expect(debugSpy).toHaveBeenLastCalledWith(
            "Skipping real-time sync: Device is offline"
        );

        // Scheduled interval tick (60s total elapsed) skips quietly
        await vi.advanceTimersByTimeAsync(59_000);
        expect(debugSpy).toHaveBeenCalledTimes(4);
        expect(debugSpy).toHaveBeenLastCalledWith(
            "Skipping auto-sync: Device is offline"
        );

        // Overflow fallback triggers triggerSync("auto") which skips quietly
        for (let i: number = 0; i <= MAX_PENDING_WATCHER_EVENTS; i += 1) {
            const file: MockTFile = new MockTFile();
            file.path = `Notes/overflow-${i}.md`;
            for (const listener of modifyListeners) {
                listener(file as unknown as TAbstractFile);
            }
        }
        await vi.advanceTimersByTimeAsync(1_000);
        expect(debugSpy).toHaveBeenCalledTimes(5);
        expect(debugSpy).toHaveBeenLastCalledWith(
            "Skipping auto-sync: Device is offline"
        );

        expect(runSyncSpy).not.toHaveBeenCalled();
        expect(runTargetedSpy).not.toHaveBeenCalled();
        expect(notifySpy).not.toHaveBeenCalled();
        expect(recordRunSpy).not.toHaveBeenCalled();
        expect(statusBarEl.textContent).toBe("VaultDAV: 1 sync error");
        expect(statusBarEl.classList.contains("vaultdav-status-error")).toBe(
            true
        );
        expect(statusBarEl.getAttribute("title")).toBe("Open sync log");

        // 2. Cellular network with syncOnlyOnWifi skips auto and real-time sync quietly
        debugSpy.mockClear();
        vi.stubGlobal("navigator", {
            connection: { type: "cellular" },
            onLine: true
        });
        expect(await plugin.triggerSync("auto")).toBeNull();
        expect(await plugin.triggerTargetedSync(sampleEvents)).toBeNull();
        expect(runSyncSpy).not.toHaveBeenCalled();
        expect(runTargetedSpy).not.toHaveBeenCalled();
        expect(notifySpy).not.toHaveBeenCalled();
        expect(recordRunSpy).not.toHaveBeenCalled();
        expect(statusBarEl.textContent).toBe("VaultDAV: 1 sync error");
        expect(statusBarEl.classList.contains("vaultdav-status-error")).toBe(
            true
        );
        expect(debugSpy).toHaveBeenCalledWith(
            "Skipping auto-sync: Network connection is cellular"
        );
        expect(debugSpy).toHaveBeenCalledWith(
            "Skipping real-time sync: Network connection is cellular"
        );

        // 3. Low battery skips auto and real-time sync quietly
        debugSpy.mockClear();
        vi.stubGlobal("navigator", {
            connection: { type: "wifi" },
            getBattery: async (): Promise<BatteryManagerLike> => ({
                charging: false,
                level: 0.1
            }),
            onLine: true
        });
        expect(await plugin.triggerSync("auto")).toBeNull();
        expect(await plugin.triggerTargetedSync(sampleEvents)).toBeNull();
        expect(runSyncSpy).not.toHaveBeenCalled();
        expect(runTargetedSpy).not.toHaveBeenCalled();
        expect(notifySpy).not.toHaveBeenCalled();
        expect(recordRunSpy).not.toHaveBeenCalled();
        expect(statusBarEl.textContent).toBe("VaultDAV: 1 sync error");
        expect(statusBarEl.classList.contains("vaultdav-status-error")).toBe(
            true
        );
        expect(debugSpy).toHaveBeenCalledWith(
            "Skipping auto-sync: Battery level is low"
        );
        expect(debugSpy).toHaveBeenCalledWith(
            "Skipping real-time sync: Battery level is low"
        );

        // 4. Manual sync (direct, command, ribbon icon) completely bypasses eligibility checks even when offline/cellular/low battery
        const syncEligibilitySpy = vi.spyOn(
            util,
            "checkAutoSyncEligibilitySync"
        );
        const asyncEligibilitySpy = vi.spyOn(util, "checkAutoSyncEligibility");

        vi.stubGlobal("navigator", {
            connection: { saveData: true, type: "cellular" },
            getBattery: async (): Promise<BatteryManagerLike> => ({
                charging: false,
                level: 0.05
            }),
            onLine: false
        });

        const directManualResult: SyncResult | null =
            await plugin.triggerSync("manual");
        expect(directManualResult).not.toBeNull();
        expect(runSyncSpy).toHaveBeenCalledTimes(1);

        const syncNowCmd: Command | undefined = registeredCommands.find(
            (command: Command): boolean => command.id === "sync-now"
        );
        expect(syncNowCmd?.callback).toBeDefined();
        syncNowCmd?.callback?.();
        await vi.waitFor(() => {
            expect(runSyncSpy).toHaveBeenCalledTimes(2);
            expect(plugin.isSyncing).toBe(false);
        });

        const ribbonSyncCallback: ((evt: MouseEvent) => void) | undefined =
            ribbonCallbacks.get("Synchronize with Nextcloud");
        expect(ribbonSyncCallback).toBeDefined();
        ribbonSyncCallback?.(new MouseEvent("click"));
        await vi.waitFor(() => {
            expect(runSyncSpy).toHaveBeenCalledTimes(3);
            expect(plugin.isSyncing).toBe(false);
        });

        expect(syncEligibilitySpy).not.toHaveBeenCalled();
        expect(asyncEligibilitySpy).not.toHaveBeenCalled();

        plugin.onunload();
    });

    it("preserves synchronous start when no async battery probe is needed and enforces post-await race guards during pending battery probes", async () => {
        const createSuccessResult = (): SyncResult => ({
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 0,
            errors: [],
            events: [],
            summary: createEmptyRunSummary(),
            timestamp: 1_700_000_000_000,
            uploaded: 0
        });
        const sampleEvents: QueuedVaultEvent[] = [
            {
                isDirectory: false,
                path: "Notes/a.md",
                timestamp: 1_700_000_000_000,
                type: "modify"
            }
        ];

        const createLoadedPlugin = async (
            overrides: Partial<VaultDavSettings> = {}
        ): Promise<VaultDavPlugin> => {
            const { plugin, secretStorage } = createTestPlugin();
            secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
            vi.spyOn(plugin, "loadData").mockResolvedValueOnce(
                createConfiguredSettings({
                    enableRealtimeSync: true,
                    pauseAutoSyncOnLowBattery: true,
                    ...overrides
                })
            );
            await plugin.onload();
            return plugin;
        };

        vi.spyOn(log, "notify").mockImplementation((): void => undefined);
        vi.spyOn(
            SyncHistoryStore.prototype,
            "recordRunWithoutSnapshot"
        ).mockResolvedValue(undefined);

        // 1. Synchronous start (isSyncing === true before any await) when no async battery probe is required
        {
            vi.stubGlobal("navigator", { onLine: true });
            const plugin: VaultDavPlugin = await createLoadedPlugin({
                pauseAutoSyncOnLowBattery: false
            });
            let resolveAutoSync: (result: SyncResult) => void = (): void =>
                undefined;
            vi.spyOn(SyncEngine.prototype, "runSync").mockImplementationOnce(
                (): Promise<SyncResult> =>
                    new Promise<SyncResult>((resolve) => {
                        resolveAutoSync = resolve;
                    })
            );
            const autoPromise: Promise<SyncResult | null> =
                plugin.triggerSync("auto");
            expect(plugin.isSyncing).toBe(true);
            resolveAutoSync(createSuccessResult());
            expect(await autoPromise).not.toBeNull();
            expect(plugin.isSyncing).toBe(false);

            let resolveTargetedSync: (result: SyncResult) => void = (): void =>
                undefined;
            vi.spyOn(
                SyncEngine.prototype,
                "runTargetedSync"
            ).mockImplementationOnce(
                (): Promise<SyncResult> =>
                    new Promise<SyncResult>((resolve) => {
                        resolveTargetedSync = resolve;
                    })
            );
            const targetedPromise: Promise<SyncResult | null> =
                plugin.triggerTargetedSync(sampleEvents);
            expect(plugin.isSyncing).toBe(true);
            resolveTargetedSync(createSuccessResult());
            expect(await targetedPromise).not.toBeNull();
            expect(plugin.isSyncing).toBe(false);
            plugin.onunload();
        }

        // 2. Overlapping auto/real-time triggers during a pending getBattery() do not spawn duplicate probes,
        //    and a concurrent manual sync starts immediately while aborting the pending auto trigger after probe resolves
        {
            let resolveBattery: (battery: BatteryManagerLike) => void =
                (): void => undefined;
            const getBatterySpy = vi.fn(
                (): Promise<BatteryManagerLike> =>
                    new Promise<BatteryManagerLike>((resolve) => {
                        resolveBattery = resolve;
                    })
            );
            vi.stubGlobal("navigator", {
                getBattery: getBatterySpy,
                onLine: true
            });

            const plugin: VaultDavPlugin = await createLoadedPlugin();
            let resolveManualSync: (result: SyncResult) => void = (): void =>
                undefined;
            const runSyncSpy = vi
                .spyOn(SyncEngine.prototype, "runSync")
                .mockImplementation(
                    (): Promise<SyncResult> =>
                        new Promise<SyncResult>((resolve) => {
                            resolveManualSync = resolve;
                        })
                );
            const runTargetedSpy = vi
                .spyOn(SyncEngine.prototype, "runTargetedSync")
                .mockResolvedValue(createSuccessResult());

            const autoProbePromise: Promise<SyncResult | null> =
                plugin.triggerSync("auto");
            expect(getBatterySpy).toHaveBeenCalledTimes(1);
            expect(plugin.isSyncing).toBe(false);

            // Second overlapping auto and real-time triggers join the single-flight probe without a second getBattery() call
            const overlappingAutoPromise: Promise<SyncResult | null> =
                plugin.triggerSync("auto");
            const overlappingTargetedPromise: Promise<SyncResult | null> =
                plugin.triggerTargetedSync(sampleEvents);
            expect(getBatterySpy).toHaveBeenCalledTimes(1);

            // Manual sync is NOT blocked by pending eligibility probe and sets isSyncing synchronously
            const manualPromise: Promise<SyncResult | null> =
                plugin.triggerSync("manual");
            expect(plugin.isSyncing).toBe(true);
            expect(runSyncSpy).toHaveBeenCalledTimes(1);

            // Battery probe resolves healthy while manual sync is running -> all pending auto/targeted triggers abort safely
            resolveBattery({ charging: true, level: 0.9 });
            expect(await autoProbePromise).toBeNull();
            expect(await overlappingAutoPromise).toBeNull();
            expect(await overlappingTargetedPromise).toBeNull();
            expect(runSyncSpy).toHaveBeenCalledTimes(1);
            expect(runTargetedSpy).not.toHaveBeenCalled();

            resolveManualSync(createSuccessResult());
            expect(await manualPromise).not.toBeNull();

            // Eligibility probe lock resets cleanly so a subsequent auto sync runs a fresh probe and syncs
            runSyncSpy.mockResolvedValueOnce(createSuccessResult());
            const followUpAutoPromise: Promise<SyncResult | null> =
                plugin.triggerSync("auto");
            expect(getBatterySpy).toHaveBeenCalledTimes(2);
            resolveBattery({ charging: true, level: 0.95 });
            expect(await followUpAutoPromise).not.toBeNull();
            expect(runSyncSpy).toHaveBeenCalledTimes(2);
            plugin.onunload();
        }

        // 3. onunload() during pending battery probe prevents both auto-sync and targeted sync from starting after probe resolves
        {
            let resolveBattery: (battery: BatteryManagerLike) => void =
                (): void => undefined;
            vi.stubGlobal("navigator", {
                getBattery: (): Promise<BatteryManagerLike> =>
                    new Promise<BatteryManagerLike>((resolve) => {
                        resolveBattery = resolve;
                    }),
                onLine: true
            });

            const plugin: VaultDavPlugin = await createLoadedPlugin();
            const runSyncSpy = vi
                .spyOn(SyncEngine.prototype, "runSync")
                .mockResolvedValue(createSuccessResult());

            const autoPromise: Promise<SyncResult | null> =
                plugin.triggerSync("auto");
            plugin.onunload();
            resolveBattery({ charging: true, level: 1 });
            expect(await autoPromise).toBeNull();
            expect(runSyncSpy).not.toHaveBeenCalled();

            const pluginForTargeted: VaultDavPlugin = await createLoadedPlugin();
            const runTargetedSpy = vi
                .spyOn(SyncEngine.prototype, "runTargetedSync")
                .mockResolvedValue(createSuccessResult());

            const targetedUnloadPromise: Promise<SyncResult | null> =
                pluginForTargeted.triggerTargetedSync(sampleEvents);
            pluginForTargeted.onunload();
            resolveBattery({ charging: true, level: 1 });
            expect(await targetedUnloadPromise).toBeNull();
            expect(runTargetedSpy).not.toHaveBeenCalled();
        }

        // 4. Disabling enableRealtimeSync during pending battery probe prevents targeted sync from starting
        {
            let resolveBattery: (battery: BatteryManagerLike) => void =
                (): void => undefined;
            vi.stubGlobal("navigator", {
                getBattery: (): Promise<BatteryManagerLike> =>
                    new Promise<BatteryManagerLike>((resolve) => {
                        resolveBattery = resolve;
                    }),
                onLine: true
            });

            const plugin: VaultDavPlugin = await createLoadedPlugin();
            const runTargetedSpy = vi
                .spyOn(SyncEngine.prototype, "runTargetedSync")
                .mockResolvedValue(createSuccessResult());

            const targetedPromise: Promise<SyncResult | null> =
                plugin.triggerTargetedSync(sampleEvents);
            plugin.settings.enableRealtimeSync = false;
            resolveBattery({ charging: true, level: 1 });
            expect(await targetedPromise).toBeNull();
            expect(runTargetedSpy).not.toHaveBeenCalled();
            plugin.onunload();
        }

        // 5. Reloading (onunload -> onload) while a previous battery probe is pending neither starts a stale sync nor clobbers the new session's probe lock
        {
            const batteryResolvers: Array<(battery: BatteryManagerLike) => void> =
                [];
            const getBatterySpy = vi.fn(
                (): Promise<BatteryManagerLike> =>
                    new Promise<BatteryManagerLike>((resolve) => {
                        batteryResolvers.push(resolve);
                    })
            );
            vi.stubGlobal("navigator", {
                getBattery: getBatterySpy,
                onLine: true
            });

            const { plugin, secretStorage } = createTestPlugin();
            secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
            vi.spyOn(plugin, "loadData").mockResolvedValue(
                createConfiguredSettings({
                    enableRealtimeSync: true,
                    pauseAutoSyncOnLowBattery: true
                })
            );
            const runSyncSpy = vi
                .spyOn(SyncEngine.prototype, "runSync")
                .mockResolvedValue(createSuccessResult());

            await plugin.onload();
            const staleAutoPromise: Promise<SyncResult | null> =
                plugin.triggerSync("auto");
            expect(getBatterySpy).toHaveBeenCalledTimes(1);

            plugin.onunload();
            await plugin.onload();

            const freshAutoPromise: Promise<SyncResult | null> =
                plugin.triggerSync("auto");
            expect(getBatterySpy).toHaveBeenCalledTimes(2);

            // Stale pre-unload probe resolves healthy: must NOT start sync and must NOT clear fresh session's lock
            batteryResolvers[0]?.({ charging: true, level: 1 });
            expect(await staleAutoPromise).toBeNull();
            expect(runSyncSpy).not.toHaveBeenCalled();

            // Fresh probe lock must remain held while fresh probe is still pending (joins single-flight without 3rd probe)
            const overlappingFreshAuto: Promise<SyncResult | null> =
                plugin.triggerSync("auto");
            expect(getBatterySpy).toHaveBeenCalledTimes(2);

            // Fresh probe resolves healthy: starts exactly one sync
            batteryResolvers[1]?.({ charging: true, level: 1 });
            expect(await freshAutoPromise).not.toBeNull();
            expect(await overlappingFreshAuto).toBeNull();
            expect(runSyncSpy).toHaveBeenCalledTimes(1);
            plugin.onunload();
        }
    });

    it("keeps scheduled auto-sync quiet on overlap and idle/folder-only runs while notifying on changes, errors, aborts, cancellations, and manual runs", async () => {
        const { app, plugin, secretStorage } = createTestPlugin();
        const storedFiles: Map<string, string> = new Map<string, string>();
        (
            app.vault.adapter as unknown as {
                exists: (path: string) => Promise<boolean>;
                read: (path: string) => Promise<string>;
                write: (path: string, data: string) => Promise<void>;
            }
        ).exists = async (path: string): Promise<boolean> =>
            storedFiles.has(path);
        (
            app.vault.adapter as unknown as {
                read: (path: string) => Promise<string>;
            }
        ).read = async (path: string): Promise<string> =>
            storedFiles.get(path) ?? "{}";
        (
            app.vault.adapter as unknown as {
                write: (path: string, data: string) => Promise<void>;
            }
        ).write = async (path: string, data: string): Promise<void> => {
            storedFiles.set(path, data);
        };

        const statusBarEl: HTMLElement = document.createElement("div");
        statusBarEl.setText = (val: string): void => {
            statusBarEl.textContent = val;
        };
        vi.spyOn(plugin, "addStatusBarItem").mockReturnValue(statusBarEl);
        secretStorage.setSecret(
            DEFAULT_APP_PASSWORD_SECRET_ID,
            "app-password-123"
        );
        vi.spyOn(plugin, "loadData").mockResolvedValueOnce(
            createConfiguredSettings()
        );
        await plugin.onload();

        const debugSpy = vi
            .spyOn(log, "debug")
            .mockImplementation((): void => undefined);
        const errorSpy = vi
            .spyOn(log, "error")
            .mockImplementation((): void => undefined);
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);

        const makeResult = (
            overrides: Partial<SyncResult> = {}
        ): SyncResult => ({
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 0,
            errors: [],
            events: [],
            summary: createEmptyRunSummary(),
            timestamp: 1_700_000_000_000,
            uploaded: 0,
            ...overrides
        });

        // 1. Overlapping auto-sync skips quietly with debug log and preserves status bar error; manual still notifies
        statusBarEl.textContent = "VaultDAV: 1 sync error";
        statusBarEl.classList.add("vaultdav-status-error");
        statusBarEl.setAttribute("title", "Open sync log");
        plugin.isSyncing = true;

        expect(await plugin.triggerSync("auto")).toBeNull();
        expect(notifySpy).not.toHaveBeenCalled();
        expect(debugSpy).toHaveBeenLastCalledWith(
            "Skipping scheduled auto-sync: synchronization is already in progress."
        );
        expect(plugin.getSyncHistoryRuns()).toHaveLength(0);
        expect(statusBarEl.textContent).toBe("VaultDAV: 1 sync error");
        expect(statusBarEl.classList.contains("vaultdav-status-error")).toBe(
            true
        );

        expect(await plugin.triggerSync("manual")).toBeNull();
        expect(notifySpy).toHaveBeenCalledTimes(1);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Synchronization is already in progress."
        );
        plugin.isSyncing = false;
        notifySpy.mockClear();

        // 2. Auto-sync clean no-op runs emit zero notices and fold consecutive no-op runs in SyncHistoryStore
        const runSyncSpy = vi.spyOn(SyncEngine.prototype, "runSync");
        runSyncSpy.mockResolvedValueOnce(makeResult());
        expect(await plugin.triggerSync("auto")).not.toBeNull();
        expect(notifySpy).not.toHaveBeenCalled();
        expect(plugin.getSyncHistoryRuns()).toHaveLength(1);
        expect(plugin.getSyncHistoryRuns()[0]?.collapsedCount).toBe(1);
        expect(plugin.getSyncHistoryRuns()[0]?.status).toBe("success");

        runSyncSpy.mockResolvedValueOnce(makeResult());
        expect(await plugin.triggerSync("auto")).not.toBeNull();
        expect(notifySpy).not.toHaveBeenCalled();
        expect(plugin.getSyncHistoryRuns()).toHaveLength(1);
        expect(plugin.getSyncHistoryRuns()[0]?.collapsedCount).toBe(2);

        // 3. Auto-sync folder-only clean run stays silent (no all-zero popup) while still recording in history
        const folderOnlySummary = createEmptyRunSummary();
        folderOnlySummary.dirsCreatedLocal = 1;
        folderOnlySummary.dirsCreatedRemote = 1;
        runSyncSpy.mockResolvedValueOnce(
            makeResult({ summary: folderOnlySummary })
        );
        expect(await plugin.triggerSync("auto")).not.toBeNull();
        expect(notifySpy).not.toHaveBeenCalled();
        expect(plugin.getSyncHistoryRuns()).toHaveLength(2);
        expect(plugin.getSyncHistoryRuns()[0]?.summary.dirsCreatedLocal).toBe(
            1
        );

        // 4. Non-finite or negative counters do not trigger a false visible-change notice
        runSyncSpy.mockResolvedValueOnce(
            makeResult({
                conflictsResolved: -1,
                deletedLocal: Number.NEGATIVE_INFINITY,
                deletedRemote: 0,
                downloaded: Number.POSITIVE_INFINITY,
                uploaded: Number.NaN
            })
        );
        expect(await plugin.triggerSync("auto")).not.toBeNull();
        expect(notifySpy).not.toHaveBeenCalled();

        // 5. Auto-sync notifies on clean completion (without "Starting synchronization...") when any visible counter > 0
        const visibleChangeCases: ReadonlyArray<{
            expected: string;
            patch: Partial<SyncResult>;
        }> = [
            {
                expected: "Sync complete (up: 1, down: 0, conflicts: 0, del: 0).",
                patch: { uploaded: 1 }
            },
            {
                expected: "Sync complete (up: 0, down: 2, conflicts: 0, del: 0).",
                patch: { downloaded: 2 }
            },
            {
                expected: "Sync complete (up: 0, down: 0, conflicts: 1, del: 0).",
                patch: { conflictsResolved: 1 }
            },
            {
                expected: "Sync complete (up: 0, down: 0, conflicts: 0, del: 1).",
                patch: { deletedLocal: 1 }
            },
            {
                expected: "Sync complete (up: 0, down: 0, conflicts: 0, del: 3).",
                patch: { deletedRemote: 3 }
            }
        ];
        for (const testCase of visibleChangeCases) {
            notifySpy.mockClear();
            runSyncSpy.mockResolvedValueOnce(makeResult(testCase.patch));
            expect(await plugin.triggerSync("auto")).not.toBeNull();
            expect(notifySpy).toHaveBeenCalledTimes(1);
            expect(notifySpy).toHaveBeenLastCalledWith(testCase.expected);
            expect(notifySpy).not.toHaveBeenCalledWith(
                "Starting synchronization..."
            );
        }

        // 6. Manual sync always emits both start and completion notices even on a clean no-op run
        notifySpy.mockClear();
        runSyncSpy.mockResolvedValueOnce(makeResult());
        expect(await plugin.triggerSync("manual")).not.toBeNull();
        expect(notifySpy).toHaveBeenCalledTimes(2);
        expect(notifySpy).toHaveBeenNthCalledWith(
            1,
            "Starting synchronization..."
        );
        expect(notifySpy).toHaveBeenNthCalledWith(
            2,
            "Sync complete (up: 0, down: 0, conflicts: 0, del: 0)."
        );

        // 7. Auto-sync preserves notices and vaultdav-status-error on partial errors, mass deletion abort, and thrown failures
        notifySpy.mockClear();
        runSyncSpy.mockResolvedValueOnce(
            makeResult({
                downloaded: 1,
                errors: ["note.md: HTTP 500"],
                uploaded: 2
            })
        );
        expect(await plugin.triggerSync("auto")).not.toBeNull();
        expect(notifySpy).toHaveBeenCalledTimes(1);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Sync completed with 1 error(s). Uploaded 2, downloaded 1."
        );
        expect(statusBarEl.textContent).toBe("VaultDAV: 1 sync error");
        expect(statusBarEl.classList.contains("vaultdav-status-error")).toBe(
            true
        );

        notifySpy.mockClear();
        runSyncSpy.mockResolvedValueOnce(
            makeResult({
                aborted: true,
                errors: ["Mass deletion threshold exceeded"]
            })
        );
        expect(await plugin.triggerSync("auto")).not.toBeNull();
        expect(notifySpy).toHaveBeenCalledTimes(1);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Mass deletion blocked by safety guard; run a manual sync to review and confirm."
        );
        expect(statusBarEl.textContent).toBe(
            "VaultDAV: mass deletion blocked"
        );
        expect(statusBarEl.classList.contains("vaultdav-status-error")).toBe(
            true
        );

        notifySpy.mockClear();
        errorSpy.mockClear();
        runSyncSpy.mockRejectedValueOnce(new Error("HTTP 503 Unavailable"));
        expect(await plugin.triggerSync("auto")).toBeNull();
        expect(notifySpy).toHaveBeenCalledTimes(1);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Sync failed: HTTP 503 Unavailable"
        );
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(statusBarEl.textContent).toBe("VaultDAV: sync failed");
        expect(statusBarEl.classList.contains("vaultdav-status-error")).toBe(
            true
        );

        // 8. Auto-sync preserves user-initiated cancellation notices while loaded (including non-finite fallback)
        notifySpy.mockClear();
        runSyncSpy.mockResolvedValueOnce(
            makeResult({ cancelled: true, deletedRemote: 1, uploaded: 2 })
        );
        expect(await plugin.triggerSync("auto")).not.toBeNull();
        expect(notifySpy).toHaveBeenCalledTimes(1);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Sync cancelled (up: 2, down: 0, conflicts: 0, del: 1)."
        );
        expect(statusBarEl.classList.contains("vaultdav-status-error")).toBe(
            false
        );

        notifySpy.mockClear();
        runSyncSpy.mockResolvedValueOnce(
            makeResult({
                cancelled: true,
                uploaded: Number.NaN
            })
        );
        expect(await plugin.triggerSync("auto")).not.toBeNull();
        expect(notifySpy).toHaveBeenCalledTimes(1);
        expect(notifySpy).toHaveBeenLastCalledWith("Sync cancelled.");

        notifySpy.mockClear();
        runSyncSpy.mockRejectedValueOnce(new SyncCancelledError());
        expect(await plugin.triggerSync("auto")).toBeNull();
        expect(notifySpy).toHaveBeenCalledTimes(1);
        expect(notifySpy).toHaveBeenLastCalledWith("Sync cancelled.");

        // 9. onunload() during an active auto-sync emits zero notices (both on rejection and late resolution)
        notifySpy.mockClear();
        let rejectAutoOnUnload!: (err: unknown) => void;
        runSyncSpy.mockImplementationOnce(
            (): Promise<SyncResult> =>
                new Promise<SyncResult>((_resolve, reject) => {
                    rejectAutoOnUnload = reject;
                })
        );
        const unloadAutoPromise: Promise<SyncResult | null> =
            plugin.triggerSync("auto");
        plugin.onunload();
        rejectAutoOnUnload(new SyncCancelledError());
        expect(await unloadAutoPromise).toBeNull();
        expect(notifySpy).not.toHaveBeenCalled();

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce(
            createConfiguredSettings()
        );
        await plugin.onload();
        let resolveAutoOnUnload!: (res: SyncResult) => void;
        runSyncSpy.mockImplementationOnce(
            (): Promise<SyncResult> =>
                new Promise<SyncResult>((resolve) => {
                    resolveAutoOnUnload = resolve;
                })
        );
        const unloadResolvedAutoPromise: Promise<SyncResult | null> =
            plugin.triggerSync("auto");
        plugin.onunload();
        resolveAutoOnUnload(makeResult({ uploaded: 1 }));
        expect(await unloadResolvedAutoPromise).toBeNull();
        expect(notifySpy).not.toHaveBeenCalled();
    });

    it("deduplicates auto-sync pre-flight config failure notices once per failure state with lifecycle/settings/preflight resets while keeping manual notices and quiet real-time sync", async () => {
        const debugSpy = vi
            .spyOn(log, "debug")
            .mockImplementation((): void => undefined);
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        const recordRunSpy = vi
            .spyOn(SyncHistoryStore.prototype, "recordRunWithoutSnapshot")
            .mockResolvedValue(undefined);

        const sampleEvents: QueuedVaultEvent[] = [
            {
                isDirectory: false,
                path: "Notes/a.md",
                timestamp: 1_700_000_000_000,
                type: "modify"
            }
        ];

        // 1. missing_secret_storage deduplicates on auto, preserves statusBar error and history, manual always notifies without resetting auto state, onunload/onload resets
        {
            const { plugin } = createTestPlugin("MyVault", ".obsidian", false);
            const statusBarEl: HTMLElement = document.createElement("div");
            statusBarEl.setText = (val: string): void => {
                statusBarEl.textContent = val;
            };
            vi.spyOn(plugin, "addStatusBarItem").mockReturnValue(statusBarEl);
            vi.spyOn(plugin, "loadData").mockResolvedValue(
                createConfiguredSettings()
            );
            await plugin.onload();

            statusBarEl.textContent = "VaultDAV: 1 sync error";
            statusBarEl.classList.add("vaultdav-status-error");

            expect(await plugin.triggerSync("auto")).toBeNull();
            expect(notifySpy).toHaveBeenCalledTimes(1);
            expect(notifySpy).toHaveBeenLastCalledWith(
                "Obsidian 1.13.2 or newer is required for secure password storage."
            );
            expect(debugSpy).not.toHaveBeenCalled();
            expect(recordRunSpy).not.toHaveBeenCalled();
            expect(statusBarEl.textContent).toBe("VaultDAV: 1 sync error");
            expect(
                statusBarEl.classList.contains("vaultdav-status-error")
            ).toBe(true);

            // Second auto-sync in same failure state is suppressed with debug log
            expect(await plugin.triggerSync("auto")).toBeNull();
            expect(notifySpy).toHaveBeenCalledTimes(1);
            expect(debugSpy).toHaveBeenLastCalledWith(
                "Skipping auto-sync: secret storage is unavailable."
            );

            // Manual sync always notifies without resetting auto dedup state
            expect(await plugin.triggerSync("manual")).toBeNull();
            expect(notifySpy).toHaveBeenCalledTimes(2);
            expect(notifySpy).toHaveBeenLastCalledWith(
                "Obsidian 1.13.2 or newer is required for secure password storage."
            );

            expect(await plugin.triggerSync("auto")).toBeNull();
            expect(notifySpy).toHaveBeenCalledTimes(2);
            expect(debugSpy).toHaveBeenLastCalledWith(
                "Skipping auto-sync: secret storage is unavailable."
            );

            // onunload() + onload() resets deduplication state
            plugin.onunload();
            await plugin.onload();
            expect(await plugin.triggerSync("auto")).toBeNull();
            expect(notifySpy).toHaveBeenCalledTimes(3);
            expect(notifySpy).toHaveBeenLastCalledWith(
                "Obsidian 1.13.2 or newer is required for secure password storage."
            );
            plugin.onunload();
        }

        // 2. unconfigured <-> missing_app_password transitions, synchronous saveSettings() reset, pre-flight pass reset, and quiet triggerTargetedSync()
        {
            debugSpy.mockClear();
            notifySpy.mockClear();
            recordRunSpy.mockClear();

            const { plugin, secretStorage } = createTestPlugin();
            const statusBarEl: HTMLElement = document.createElement("div");
            statusBarEl.setText = (val: string): void => {
                statusBarEl.textContent = val;
            };
            vi.spyOn(plugin, "addStatusBarItem").mockReturnValue(statusBarEl);
            vi.spyOn(plugin, "loadData").mockResolvedValue(DEFAULT_SETTINGS);
            await plugin.onload();

            statusBarEl.textContent = "VaultDAV: sync failed";
            statusBarEl.classList.add("vaultdav-status-error");
            plugin.settings = {
                ...DEFAULT_SETTINGS,
                enableRealtimeSync: true
            };

            // unconfigured: first auto notifies, second suppresses, manual still notifies without resetting auto state
            expect(await plugin.triggerSync("auto")).toBeNull();
            expect(notifySpy).toHaveBeenCalledTimes(1);
            expect(notifySpy).toHaveBeenLastCalledWith(
                "Configure Nextcloud WebDAV settings before syncing."
            );
            expect(statusBarEl.textContent).toBe("VaultDAV: sync failed");
            expect(
                statusBarEl.classList.contains("vaultdav-status-error")
            ).toBe(true);

            expect(await plugin.triggerSync("auto")).toBeNull();
            expect(notifySpy).toHaveBeenCalledTimes(1);
            expect(debugSpy).toHaveBeenLastCalledWith(
                "Skipping auto-sync: plugin is not configured."
            );

            expect(await plugin.triggerSync("manual")).toBeNull();
            expect(notifySpy).toHaveBeenCalledTimes(2);
            expect(notifySpy).toHaveBeenLastCalledWith(
                "Configure Nextcloud WebDAV settings before syncing."
            );

            expect(await plugin.triggerSync("auto")).toBeNull();
            expect(notifySpy).toHaveBeenCalledTimes(2);
            expect(debugSpy).toHaveBeenLastCalledWith(
                "Skipping auto-sync: plugin is not configured."
            );

            // Real-time targeted sync remains completely silent when unconfigured
            expect(await plugin.triggerTargetedSync(sampleEvents)).toBeNull();
            expect(notifySpy).toHaveBeenCalledTimes(2);

            // Transition to missing_app_password notifies once, then suppresses
            plugin.settings = createConfiguredSettings({
                enableRealtimeSync: true
            });
            expect(await plugin.triggerSync("auto")).toBeNull();
            expect(notifySpy).toHaveBeenCalledTimes(3);
            expect(notifySpy).toHaveBeenLastCalledWith(
                "App password secret was not found in secret storage."
            );

            expect(await plugin.triggerSync("auto")).toBeNull();
            expect(notifySpy).toHaveBeenCalledTimes(3);
            expect(debugSpy).toHaveBeenLastCalledWith(
                "Skipping auto-sync: app password secret is missing."
            );

            // Real-time targeted sync remains completely silent when secret is missing
            expect(await plugin.triggerTargetedSync(sampleEvents)).toBeNull();
            expect(notifySpy).toHaveBeenCalledTimes(3);

            // Transition back to unconfigured notifies again
            plugin.settings = {
                ...createConfiguredSettings({ enableRealtimeSync: true }),
                username: "   "
            };
            expect(await plugin.triggerSync("auto")).toBeNull();
            expect(notifySpy).toHaveBeenCalledTimes(4);
            expect(notifySpy).toHaveBeenLastCalledWith(
                "Configure Nextcloud WebDAV settings before syncing."
            );
            expect(await plugin.triggerSync("auto")).toBeNull();
            expect(notifySpy).toHaveBeenCalledTimes(4);

            // saveSettings() resets deduplication synchronously BEFORE saveData resolves
            let resolveSaveData!: () => void;
            vi.spyOn(plugin, "saveData").mockImplementationOnce(
                (): Promise<void> =>
                    new Promise<void>((resolve) => {
                        resolveSaveData = resolve;
                    })
            );
            const savePromise: Promise<void> = plugin.saveSettings();
            expect(await plugin.triggerSync("auto")).toBeNull();
            expect(notifySpy).toHaveBeenCalledTimes(5);
            expect(notifySpy).toHaveBeenLastCalledWith(
                "Configure Nextcloud WebDAV settings before syncing."
            );
            resolveSaveData();
            await savePromise;

            expect(await plugin.triggerSync("auto")).toBeNull();
            expect(notifySpy).toHaveBeenCalledTimes(5);

            // Passing pre-flight in manual or auto triggerSync() resets deduplication without calling saveSettings()
            const emptyResult: SyncResult = {
                conflictsResolved: 0,
                deletedLocal: 0,
                deletedRemote: 0,
                downloaded: 0,
                errors: [],
                events: [],
                summary: createEmptyRunSummary(),
                timestamp: 1_700_000_000_000,
                uploaded: 0
            };
            const runSyncSpy = vi
                .spyOn(SyncEngine.prototype, "runSync")
                .mockResolvedValue(emptyResult);

            plugin.settings = createConfiguredSettings({
                enableRealtimeSync: true
            });
            notifySpy.mockClear();
            expect(await plugin.triggerSync("auto")).toBeNull();
            expect(notifySpy).toHaveBeenCalledTimes(1);
            expect(await plugin.triggerSync("auto")).toBeNull();
            expect(notifySpy).toHaveBeenCalledTimes(1);

            // Restore secret -> manual pre-flight passes -> remove secret -> auto notifies again
            secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "valid-pw");
            expect(await plugin.triggerSync("manual")).not.toBeNull();
            expect(runSyncSpy).toHaveBeenCalledTimes(1);

            secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "");
            notifySpy.mockClear();
            expect(await plugin.triggerSync("auto")).toBeNull();
            expect(notifySpy).toHaveBeenCalledTimes(1);
            expect(notifySpy).toHaveBeenLastCalledWith(
                "App password secret was not found in secret storage."
            );
            expect(await plugin.triggerSync("auto")).toBeNull();
            expect(notifySpy).toHaveBeenCalledTimes(1);

            // Restore secret -> auto pre-flight passes -> remove secret -> auto notifies again
            secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "valid-pw");
            expect(await plugin.triggerSync("auto")).not.toBeNull();
            expect(runSyncSpy).toHaveBeenCalledTimes(2);

            secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "");
            notifySpy.mockClear();
            expect(await plugin.triggerSync("auto")).toBeNull();
            expect(notifySpy).toHaveBeenCalledTimes(1);
            expect(notifySpy).toHaveBeenLastCalledWith(
                "App password secret was not found in secret storage."
            );
            expect(recordRunSpy).toHaveBeenCalledTimes(2);
            expect(statusBarEl.textContent).toBe("");
            plugin.onunload();
        }
    });

    it("emits synchronous discovery progress at sync start, clears stale status bar error, leaves skipped/targeted runs untouched, and stays null-safe on mobile", async () => {
        vi.spyOn(log, "debug").mockImplementation((): void => undefined);
        vi.spyOn(log, "notify").mockImplementation((): void => undefined);
        vi.spyOn(
            SyncHistoryStore.prototype,
            "recordRunWithoutSnapshot"
        ).mockResolvedValue(undefined);

        const createCleanResult = (
            overrides: Partial<SyncResult> = {}
        ): SyncResult => ({
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 0,
            errors: [],
            events: [],
            summary: createEmptyRunSummary(),
            timestamp: 1_700_000_000_000,
            uploaded: 0,
            ...overrides
        });

        // 1. Desktop manual and auto runs show "Scanning vault..." synchronously before runSync() resolves, clearing stale error styling
        {
            const { plugin, secretStorage } = createTestPlugin();
            const statusBarEl: HTMLElement = document.createElement("div");
            statusBarEl.setText = (val: string): void => {
                statusBarEl.textContent = val;
            };
            vi.spyOn(plugin, "addStatusBarItem").mockReturnValue(statusBarEl);
            secretStorage.setSecret(
                DEFAULT_APP_PASSWORD_SECRET_ID,
                "app-password-123"
            );
            vi.spyOn(plugin, "loadData").mockResolvedValueOnce(
                createConfiguredSettings({ enableRealtimeSync: true })
            );
            await plugin.onload();

            const reportProgressSpy = vi.spyOn(plugin, "reportProgress");

            // Manual run: stale error clears synchronously on start -> transfer progress -> cleared on finish
            statusBarEl.textContent = "VaultDAV: 1 sync error";
            statusBarEl.classList.add("vaultdav-status-error");
            statusBarEl.setAttribute("title", "Open sync log");

            let resolveManualRun!: (res: SyncResult) => void;
            const runSyncSpy = vi
                .spyOn(SyncEngine.prototype, "runSync")
                .mockImplementationOnce(
                    (): Promise<SyncResult> =>
                        new Promise<SyncResult>((resolve) => {
                            resolveManualRun = resolve;
                        })
                );

            const manualPromise: Promise<SyncResult | null> =
                plugin.triggerSync("manual");
            expect(plugin.isSyncing).toBe(true);
            expect(reportProgressSpy).toHaveBeenCalledWith("Scanning vault...");
            expect(statusBarEl.textContent).toBe("Scanning vault...");
            expect(
                statusBarEl.classList.contains("vaultdav-status-error")
            ).toBe(false);
            expect(statusBarEl.getAttribute("title")).toBe("Open sync log");

            plugin.reportProgress("Uploading note.md (1/2 · file 1/1)");
            expect(statusBarEl.textContent).toBe(
                "Uploading note.md (1/2 · file 1/1)"
            );

            resolveManualRun(createCleanResult({ uploaded: 1 }));
            expect(await manualPromise).not.toBeNull();
            expect(statusBarEl.textContent).toBe("");
            expect(statusBarEl.getAttribute("title")).toBeNull();
            expect(
                statusBarEl.classList.contains("vaultdav-status-error")
            ).toBe(false);

            // Auto run: stale error clears synchronously on start -> user cancel sets "Cancelling synchronization..." -> cleared on exit
            statusBarEl.textContent = "VaultDAV: sync failed";
            statusBarEl.classList.add("vaultdav-status-error");
            statusBarEl.setAttribute("title", "Open sync log");
            reportProgressSpy.mockClear();

            let resolveAutoRun!: (res: SyncResult) => void;
            runSyncSpy.mockImplementationOnce(
                (): Promise<SyncResult> =>
                    new Promise<SyncResult>((resolve) => {
                        resolveAutoRun = resolve;
                    })
            );

            const autoPromise: Promise<SyncResult | null> =
                plugin.triggerSync("auto");
            expect(plugin.isSyncing).toBe(true);
            expect(reportProgressSpy).toHaveBeenCalledWith("Scanning vault...");
            expect(statusBarEl.textContent).toBe("Scanning vault...");
            expect(
                statusBarEl.classList.contains("vaultdav-status-error")
            ).toBe(false);
            expect(statusBarEl.getAttribute("title")).toBe("Open sync log");

            plugin.cancelActiveSync();
            expect(statusBarEl.textContent).toBe("Cancelling synchronization...");

            resolveAutoRun(createCleanResult({ cancelled: true }));
            expect(await autoPromise).not.toBeNull();
            expect(statusBarEl.textContent).toBe("");
            expect(statusBarEl.getAttribute("title")).toBeNull();

            // Clean no-op auto run transitions directly from "Scanning vault..." to "" in finally
            reportProgressSpy.mockClear();
            runSyncSpy.mockResolvedValueOnce(createCleanResult());
            expect(await plugin.triggerSync("auto")).not.toBeNull();
            expect(reportProgressSpy).toHaveBeenCalledTimes(2);
            expect(reportProgressSpy).toHaveBeenNthCalledWith(
                1,
                "Scanning vault..."
            );
            expect(reportProgressSpy).toHaveBeenNthCalledWith(2, "");
            expect(statusBarEl.textContent).toBe("");
            expect(statusBarEl.getAttribute("title")).toBeNull();

            // Skipped runs (offline, low battery async probe, already syncing, unconfigured, missing password) never emit "Scanning vault..." and preserve vaultdav-status-error
            statusBarEl.textContent = "VaultDAV: 2 sync errors";
            statusBarEl.classList.add("vaultdav-status-error");
            statusBarEl.setAttribute("title", "Open sync log");
            reportProgressSpy.mockClear();

            vi.stubGlobal("navigator", { onLine: false });
            expect(await plugin.triggerSync("auto")).toBeNull();
            vi.stubGlobal("navigator", {
                getBattery: async (): Promise<BatteryManagerLike> => ({
                    charging: false,
                    level: 0.1
                }),
                onLine: true
            });
            plugin.settings.pauseAutoSyncOnLowBattery = true;
            expect(await plugin.triggerSync("auto")).toBeNull();
            plugin.settings.pauseAutoSyncOnLowBattery = false;
            vi.stubGlobal("navigator", { onLine: true });

            plugin.isSyncing = true;
            expect(await plugin.triggerSync("auto")).toBeNull();
            plugin.isSyncing = false;

            const savedUrl: string = plugin.settings.url;
            plugin.settings.url = "";
            expect(await plugin.triggerSync("auto")).toBeNull();
            plugin.settings.url = savedUrl;

            secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "");
            expect(await plugin.triggerSync("auto")).toBeNull();
            secretStorage.setSecret(
                DEFAULT_APP_PASSWORD_SECRET_ID,
                "app-password-123"
            );

            expect(reportProgressSpy).not.toHaveBeenCalled();
            expect(statusBarEl.textContent).toBe("VaultDAV: 2 sync errors");
            expect(
                statusBarEl.classList.contains("vaultdav-status-error")
            ).toBe(true);

            // triggerTargetedSync() never emits "Scanning vault..."
            let resolveTargetedRun!: (res: SyncResult) => void;
            vi.spyOn(
                SyncEngine.prototype,
                "runTargetedSync"
            ).mockImplementationOnce(
                (): Promise<SyncResult> =>
                    new Promise<SyncResult>((resolve) => {
                        resolveTargetedRun = resolve;
                    })
            );
            reportProgressSpy.mockClear();
            const targetedPromise: Promise<SyncResult | null> =
                plugin.triggerTargetedSync([
                    {
                        isDirectory: false,
                        path: "Notes/a.md",
                        timestamp: 1_700_000_000_000,
                        type: "modify"
                    }
                ]);
            expect(plugin.isSyncing).toBe(true);
            expect(reportProgressSpy).not.toHaveBeenCalledWith(
                "Scanning vault..."
            );
            resolveTargetedRun(createCleanResult({ uploaded: 1 }));
            expect(await targetedPromise).not.toBeNull();
            expect(reportProgressSpy).not.toHaveBeenCalledWith(
                "Scanning vault..."
            );

            plugin.onunload();
        }

        // 2. Mobile null-safety when addStatusBarItem() returns undefined (statusBarItem === null)
        {
            const { plugin, secretStorage } = createTestPlugin();
            vi.spyOn(plugin, "addStatusBarItem").mockReturnValueOnce(
                undefined as unknown as HTMLElement
            );
            secretStorage.setSecret(
                DEFAULT_APP_PASSWORD_SECRET_ID,
                "app-password-123"
            );
            vi.spyOn(plugin, "loadData").mockResolvedValueOnce(
                createConfiguredSettings()
            );
            await plugin.onload();

            const mobileProgressSpy = vi.spyOn(plugin, "reportProgress");
            vi.spyOn(SyncEngine.prototype, "runSync").mockResolvedValue(
                createCleanResult({ uploaded: 1 })
            );

            expect(await plugin.triggerSync("manual")).not.toBeNull();
            expect(await plugin.triggerSync("auto")).not.toBeNull();
            expect(mobileProgressSpy).toHaveBeenCalledTimes(4);
            expect(mobileProgressSpy).toHaveBeenNthCalledWith(
                1,
                "Scanning vault..."
            );
            expect(mobileProgressSpy).toHaveBeenNthCalledWith(2, "");
            expect(mobileProgressSpy).toHaveBeenNthCalledWith(
                3,
                "Scanning vault..."
            );
            expect(mobileProgressSpy).toHaveBeenNthCalledWith(4, "");
            plugin.onunload();
        }
    });

    it("wires app.fileManager into SyncEngine in triggerSync() and triggerTargetedSync() so remote-deleted files use fileManager.trashFile()", async () => {
        const t0: number = 1_728_928_000_000;
        const trackedPath: string = "Notes/RemovedRemotely.md";
        const statePath: string = util.getSyncStateFilePath(".obsidian");
        const indexedFile: MockTFile = new MockTFile();
        indexedFile.path = trackedPath;
        indexedFile.name = "RemovedRemotely.md";

        const textFiles: Map<string, string> = new Map<string, string>([
            [
                statePath,
                JSON.stringify({
                    records: {
                        [trackedPath]: {
                            etag: "etag-1",
                            isDirectory: false,
                            lastSyncTime: t0,
                            localMtime: t0,
                            path: trackedPath,
                            remoteMtime: t0,
                            size: 12
                        }
                    },
                    remoteTarget:
                        "https://cloud.example.com/remote.php/dav/files/alice/ObsidianVault",
                    syncsSinceFullWalk: 0,
                    version: 1
                })
            ]
        ]);
        const localExists: Set<string> = new Set<string>([trackedPath]);
        const trashLocalSpy = vi.fn(async (): Promise<void> => undefined);
        const trashFileSpy = vi.fn(async (file: TAbstractFile): Promise<void> => {
            localExists.delete(file.path);
        });
        const mockFileManager: FileManager = {
            trashFile: trashFileSpy
        } as unknown as FileManager;

        const { app, plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(
            DEFAULT_APP_PASSWORD_SECRET_ID,
            "app-password-123"
        );
        (app as unknown as { fileManager: FileManager }).fileManager =
            mockFileManager;
        (
            app.vault as unknown as {
                getAbstractFileByPath: (path: string) => TAbstractFile | null;
            }
        ).getAbstractFileByPath = (path: string): TAbstractFile | null =>
            path === trackedPath && localExists.has(trackedPath)
                ? (indexedFile as unknown as TAbstractFile)
                : null;
        app.vault.adapter = {
            exists: async (path: string): Promise<boolean> =>
                localExists.has(path) || textFiles.has(path),
            list: async (dir: string) => {
                if (dir === "") {
                    return {
                        files: [],
                        folders: localExists.has(trackedPath) ? ["Notes"] : []
                    };
                }
                if (dir === "Notes") {
                    return {
                        files: localExists.has(trackedPath)
                            ? [trackedPath]
                            : [],
                        folders: []
                    };
                }
                return { files: [], folders: [] };
            },
            mkdir: async (): Promise<void> => undefined,
            read: async (path: string): Promise<string> =>
                textFiles.get(path) ?? "{}",
            remove: vi.fn(async (): Promise<void> => undefined),
            rmdir: vi.fn(async (): Promise<void> => undefined),
            stat: async (path: string) => {
                if (path === trackedPath && localExists.has(trackedPath)) {
                    return { ctime: t0, mtime: t0, size: 12, type: "file" };
                }
                if (path === "Notes") {
                    return { ctime: t0, mtime: t0, size: 0, type: "folder" };
                }
                return null;
            },
            trashLocal: trashLocalSpy,
            write: async (path: string, data: string): Promise<void> => {
                textFiles.set(path, data);
            }
        } as unknown as typeof app.vault.adapter;

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce(
            createConfiguredSettings({ enableRealtimeSync: true })
        );
        await plugin.onload();

        vi.spyOn(
            WebDavClient.prototype,
            "ensureRemoteBaseDir"
        ).mockResolvedValue(undefined);
        vi.spyOn(WebDavClient.prototype, "walkRemote").mockResolvedValue([
            {
                etag: "etag-notes",
                href: "/remote.php/dav/files/alice/ObsidianVault/Notes/",
                isDirectory: true,
                mtime: t0,
                path: "Notes",
                size: 0
            }
        ]);

        // 1. triggerSync() wires app.fileManager so remote-deleted local file uses fileManager.trashFile()
        const result: SyncResult | null = await plugin.triggerSync("manual");
        expect(result?.errors).toEqual([]);
        expect(result?.deletedLocal).toBe(1);
        expect(trashFileSpy).toHaveBeenCalledTimes(1);
        expect(trashFileSpy).toHaveBeenCalledWith(indexedFile);
        expect(trashLocalSpy).not.toHaveBeenCalled();

        // 2. triggerTargetedSync() also wires app.fileManager into SyncEngine
        let targetedFileManager: unknown = undefined;
        vi.spyOn(SyncEngine.prototype, "runTargetedSync").mockImplementationOnce(
            async function (this: SyncEngine): Promise<SyncResult> {
                targetedFileManager = (
                    this as unknown as { fileManager?: unknown }
                ).fileManager;
                return {
                    conflictsResolved: 0,
                    deletedLocal: 0,
                    deletedRemote: 0,
                    downloaded: 0,
                    errors: [],
                    events: [],
                    summary: createEmptyRunSummary(),
                    timestamp: t0,
                    uploaded: 0
                };
            }
        );
        const targetedResult: SyncResult | null =
            await plugin.triggerTargetedSync([
                {
                    isDirectory: false,
                    path: "Notes/a.md",
                    timestamp: t0,
                    type: "modify"
                }
            ]);
        expect(targetedResult).not.toBeNull();
        expect(targetedFileManager).toBe(mockFileManager);
        plugin.onunload();
    });

    it("loads, sanitizes, and persists lifecycle trigger settings in loadSettings() and saveSettings(), and creates zero lifecycle child components when disabled", async () => {
        const { app, plugin } = createTestPlugin();
        const layoutCallbacks: Array<() => void> = [];
        (
            app as unknown as {
                workspace: { onLayoutReady: (cb: () => void) => void };
            }
        ).workspace = {
            onLayoutReady: (cb: () => void): void => {
                layoutCallbacks.push(cb);
            }
        };
        const saveDataSpy = vi
            .spyOn(plugin, "saveData")
            .mockResolvedValue(undefined);

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            resumeSyncCooldownSeconds: 120.9,
            startupSyncDelaySeconds: 0,
            syncOnReconnect: true,
            syncOnResume: true,
            syncOnStartup: true
        });
        await plugin.loadSettings();
        expect(plugin.settings.syncOnStartup).toBe(true);
        expect(plugin.settings.startupSyncDelaySeconds).toBe(0);
        expect(plugin.settings.syncOnResume).toBe(true);
        expect(plugin.settings.resumeSyncCooldownSeconds).toBe(120);
        expect(plugin.settings.syncOnReconnect).toBe(true);

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            resumeSyncCooldownSeconds: 99999,
            startupSyncDelaySeconds: 99999,
            syncOnReconnect: "true",
            syncOnResume: 1,
            syncOnStartup: {}
        });
        await plugin.loadSettings();
        expect(plugin.settings.syncOnStartup).toBe(false);
        expect(plugin.settings.startupSyncDelaySeconds).toBe(300);
        expect(plugin.settings.syncOnResume).toBe(false);
        expect(plugin.settings.resumeSyncCooldownSeconds).toBe(3600);
        expect(plugin.settings.syncOnReconnect).toBe(false);

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            resumeSyncCooldownSeconds: 10,
            startupSyncDelaySeconds: -1,
            syncOnReconnect: null,
            syncOnResume: undefined,
            syncOnStartup: false
        });
        await plugin.loadSettings();
        expect(plugin.settings.syncOnStartup).toBe(false);
        expect(plugin.settings.startupSyncDelaySeconds).toBe(5);
        expect(plugin.settings.syncOnResume).toBe(false);
        expect(plugin.settings.resumeSyncCooldownSeconds).toBe(60);
        expect(plugin.settings.syncOnReconnect).toBe(false);

        plugin.settings.syncOnStartup = true;
        plugin.settings.startupSyncDelaySeconds = 12;
        plugin.settings.syncOnResume = true;
        plugin.settings.resumeSyncCooldownSeconds = 90;
        plugin.settings.syncOnReconnect = true;
        await plugin.saveSettings();
        expect(saveDataSpy).toHaveBeenLastCalledWith(
            expect.objectContaining({
                resumeSyncCooldownSeconds: 90,
                startupSyncDelaySeconds: 12,
                syncOnReconnect: true,
                syncOnResume: true,
                syncOnStartup: true
            })
        );

        const mutableSettings = plugin.settings as unknown as {
            resumeSyncCooldownSeconds: unknown;
            startupSyncDelaySeconds: unknown;
            syncOnReconnect: unknown;
            syncOnResume: unknown;
            syncOnStartup: unknown;
        };
        mutableSettings.syncOnStartup = "yes";
        mutableSettings.startupSyncDelaySeconds = 9999;
        mutableSettings.syncOnResume = 1;
        mutableSettings.resumeSyncCooldownSeconds = 5;
        mutableSettings.syncOnReconnect = "true";
        await plugin.saveSettings();
        expect(saveDataSpy).toHaveBeenLastCalledWith(
            expect.objectContaining({
                resumeSyncCooldownSeconds: 60,
                startupSyncDelaySeconds: 300,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false
            })
        );

        const addChildSpy = vi.spyOn(plugin, "addChild");
        const docAddSpy = vi.spyOn(document, "addEventListener");
        const winAddSpy = vi.spyOn(window, "addEventListener");
        vi.spyOn(plugin, "loadData").mockResolvedValueOnce(
            createConfiguredSettings({
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false
            })
        );
        await plugin.onload();
        expect(layoutCallbacks).toHaveLength(1);
        for (const callback of layoutCallbacks) {
            callback();
        }
        expect(addChildSpy).not.toHaveBeenCalled();
        expect(docAddSpy).not.toHaveBeenCalled();
        expect(winAddSpy).not.toHaveBeenCalled();
        plugin.onunload();
    });

    it("schedules startup sync once after onLayoutReady and startupSyncDelaySeconds, guards stale callbacks, and cancels cleanly on disable or unload", async () => {
        vi.useFakeTimers();

        const setupPlugin = async (
            overrides: Partial<VaultDavSettings> = {}
        ) => {
            const { app, plugin, secretStorage } = createTestPlugin();
            secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
            const layoutCallbacks: Array<() => void> = [];
            (
                app as unknown as {
                    workspace: { onLayoutReady: (cb: () => void) => void };
                }
            ).workspace = {
                onLayoutReady: (cb: () => void): void => {
                    layoutCallbacks.push(cb);
                }
            };
            vi.spyOn(plugin, "saveData").mockResolvedValue(undefined);
            vi.spyOn(plugin, "loadData").mockResolvedValue(
                createConfiguredSettings(overrides)
            );
            const triggerSpy = vi
                .spyOn(plugin, "triggerSync")
                .mockResolvedValue(null);
            await plugin.onload();
            return { layoutCallbacks, plugin, triggerSpy };
        };

        // 1. Default 5s delay fires once after onLayoutReady and does not re-arm on saveSettings()
        const run1 = await setupPlugin({
            startupSyncDelaySeconds: 5,
            syncOnStartup: true
        });
        await vi.advanceTimersByTimeAsync(10_000);
        expect(run1.triggerSpy).not.toHaveBeenCalled();

        run1.layoutCallbacks[0]?.();
        await vi.advanceTimersByTimeAsync(4_999);
        expect(run1.triggerSpy).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(run1.triggerSpy).toHaveBeenCalledTimes(1);
        expect(run1.triggerSpy).toHaveBeenCalledWith("auto");

        await run1.plugin.saveSettings();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(run1.triggerSpy).toHaveBeenCalledTimes(1);
        run1.plugin.onunload();

        // 2. 0s delay fires immediately on timer turn
        const run2 = await setupPlugin({
            startupSyncDelaySeconds: 0,
            syncOnStartup: true
        });
        run2.layoutCallbacks[0]?.();
        await vi.advanceTimersByTimeAsync(0);
        expect(run2.triggerSpy).toHaveBeenCalledTimes(1);
        expect(run2.triggerSpy).toHaveBeenCalledWith("auto");
        run2.plugin.onunload();

        // 3. In-memory overflow is sanitized to 300s (300_000 ms)
        const run3 = await setupPlugin({
            startupSyncDelaySeconds: 5,
            syncOnStartup: true
        });
        run3.plugin.settings.startupSyncDelaySeconds = 999_999;
        run3.layoutCallbacks[0]?.();
        await vi.advanceTimersByTimeAsync(299_999);
        expect(run3.triggerSpy).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(run3.triggerSpy).toHaveBeenCalledTimes(1);
        run3.plugin.onunload();

        // 4. Stale onLayoutReady callback after unload/reload is ignored via lifecycleVersion
        const run4 = await setupPlugin({
            startupSyncDelaySeconds: 1,
            syncOnStartup: true
        });
        const staleCallback: (() => void) | undefined = run4.layoutCallbacks[0];
        run4.plugin.onunload();
        await run4.plugin.onload();
        staleCallback?.();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(run4.triggerSpy).not.toHaveBeenCalled();
        run4.layoutCallbacks[1]?.();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(run4.triggerSpy).toHaveBeenCalledTimes(1);
        run4.plugin.onunload();

        // 5. Disabling syncOnStartup via saveSettings() before timer fires cancels cleanly
        const run5 = await setupPlugin({
            startupSyncDelaySeconds: 5,
            syncOnStartup: true
        });
        run5.layoutCallbacks[0]?.();
        await vi.advanceTimersByTimeAsync(2_000);
        run5.plugin.settings.syncOnStartup = false;
        await run5.plugin.saveSettings();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(run5.triggerSpy).not.toHaveBeenCalled();
        run5.plugin.onunload();

        // 6. Calling onunload() before timer fires cancels cleanly
        const run6 = await setupPlugin({
            startupSyncDelaySeconds: 5,
            syncOnStartup: true
        });
        run6.layoutCallbacks[0]?.();
        await vi.advanceTimersByTimeAsync(2_000);
        run6.plugin.onunload();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(run6.triggerSpy).not.toHaveBeenCalled();

        // 7. Enabling syncOnStartup via saveSettings() after layout is ready does not fire mid-session
        const run7 = await setupPlugin({
            startupSyncDelaySeconds: 0,
            syncOnStartup: false
        });
        run7.layoutCallbacks[0]?.();
        run7.plugin.settings.syncOnStartup = true;
        await run7.plugin.saveSettings();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(run7.triggerSpy).not.toHaveBeenCalled();
        run7.plugin.onunload();
    });

    it("triggers resume sync on visible visibilitychange and focus with deduplication, cooldown after resume and full syncs, clock-skew recovery, zero listener churn, and clean teardown", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-12-13T10:00:00.000Z"));

        const originalVisibilityDescriptor: PropertyDescriptor | undefined =
            Object.getOwnPropertyDescriptor(document, "visibilityState");
        let visibilityStateValue: DocumentVisibilityState = "visible";
        Object.defineProperty(document, "visibilityState", {
            configurable: true,
            get: (): DocumentVisibilityState => visibilityStateValue
        });

        try {
            const { app, plugin, secretStorage } = createTestPlugin();
            secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
            const layoutCallbacks: Array<() => void> = [];
            (
                app as unknown as {
                    workspace: { onLayoutReady: (cb: () => void) => void };
                }
            ).workspace = {
                onLayoutReady: (cb: () => void): void => {
                    layoutCallbacks.push(cb);
                }
            };
            vi.spyOn(plugin, "saveData").mockResolvedValue(undefined);
            vi.spyOn(plugin, "loadData").mockResolvedValueOnce(
                createConfiguredSettings({
                    resumeSyncCooldownSeconds: 60,
                    syncOnResume: true
                })
            );

            const triggerSpy = vi
                .spyOn(plugin, "triggerSync")
                .mockResolvedValue(null);

            await plugin.onload();

            // 1. Events before onLayoutReady do not trigger sync
            document.dispatchEvent(new Event("visibilitychange"));
            window.dispatchEvent(new Event("focus"));
            expect(triggerSpy).not.toHaveBeenCalled();

            // Activate layout
            layoutCallbacks[0]?.();

            // 2. Hidden visibilitychange is ignored
            visibilityStateValue = "hidden";
            document.dispatchEvent(new Event("visibilitychange"));
            expect(triggerSpy).not.toHaveBeenCalled();

            // 3. Visible visibilitychange triggers sync, and simultaneous focus is deduplicated
            visibilityStateValue = "visible";
            document.dispatchEvent(new Event("visibilitychange"));
            window.dispatchEvent(new Event("focus"));
            expect(triggerSpy).toHaveBeenCalledTimes(1);
            expect(triggerSpy).toHaveBeenCalledWith("auto");

            // 4. Cooldown suppresses focus within 60s, allows after 60s
            vi.advanceTimersByTime(59_000);
            window.dispatchEvent(new Event("focus"));
            expect(triggerSpy).toHaveBeenCalledTimes(1);

            vi.advanceTimersByTime(1_000);
            window.dispatchEvent(new Event("focus"));
            expect(triggerSpy).toHaveBeenCalledTimes(2);

            // 5. Skips while isSyncing is true (and does not reset cooldown)
            vi.advanceTimersByTime(60_000);
            plugin.isSyncing = true;
            window.dispatchEvent(new Event("focus"));
            expect(triggerSpy).toHaveBeenCalledTimes(2);
            plugin.isSyncing = false;
            window.dispatchEvent(new Event("focus"));
            expect(triggerSpy).toHaveBeenCalledTimes(3);

            // 6. Unrelated settings edit does not churn DOM listeners or child component
            const addChildSpy = vi.spyOn(plugin, "addChild");
            const removeChildSpy = vi.spyOn(plugin, "removeChild");
            plugin.settings.resumeSyncCooldownSeconds = 30;
            await plugin.saveSettings();
            expect(addChildSpy).not.toHaveBeenCalled();
            expect(removeChildSpy).not.toHaveBeenCalled();

            // 7. Backward clock jump does not lock out resume sync, and immediate follow-up is still deduplicated
            vi.setSystemTime(Date.now() - 500_000);
            document.dispatchEvent(new Event("visibilitychange"));
            window.dispatchEvent(new Event("focus"));
            expect(triggerSpy).toHaveBeenCalledTimes(4);

            // 8. Real manual and auto full syncs update lastFullSyncFinishedAt, while targeted sync does NOT
            triggerSpy.mockRestore();
            const emptyResult = (): SyncResult => ({
                conflictsResolved: 0,
                deletedLocal: 0,
                deletedRemote: 0,
                downloaded: 0,
                errors: [],
                events: [],
                summary: createEmptyRunSummary(),
                timestamp: Date.now(),
                uploaded: 0
            });
            const runSyncSpy = vi
                .spyOn(SyncEngine.prototype, "runSync")
                .mockImplementation(
                    async (): Promise<SyncResult> => emptyResult()
                );
            const runTargetedSpy = vi
                .spyOn(SyncEngine.prototype, "runTargetedSync")
                .mockImplementation(
                    async (): Promise<SyncResult> => emptyResult()
                );
            vi.spyOn(
                SyncHistoryStore.prototype,
                "recordRunWithoutSnapshot"
            ).mockResolvedValue(undefined);

            vi.advanceTimersByTime(60_000);
            await plugin.triggerSync("manual");
            expect(runSyncSpy).toHaveBeenCalledTimes(1);

            // Focus within 30s cooldown after manual full sync is suppressed
            vi.advanceTimersByTime(15_000);
            window.dispatchEvent(new Event("focus"));
            await Promise.resolve();
            expect(runSyncSpy).toHaveBeenCalledTimes(1);

            // Targeted single-file sync does not extend full-sync cooldown
            plugin.settings.enableRealtimeSync = true;
            vi.advanceTimersByTime(15_000);
            await plugin.triggerTargetedSync([
                {
                    isDirectory: false,
                    path: "note.md",
                    timestamp: Date.now(),
                    type: "modify"
                }
            ]);
            expect(runTargetedSpy).toHaveBeenCalledTimes(1);

            // Immediately after targeted sync (now 30s past manual full sync), resume sync is allowed
            window.dispatchEvent(new Event("focus"));
            await vi.advanceTimersByTimeAsync(0);
            expect(runSyncSpy).toHaveBeenCalledTimes(2);

            // Completed auto full sync also enforces 30s resume cooldown
            vi.advanceTimersByTime(60_000);
            await plugin.triggerSync("auto");
            expect(runSyncSpy).toHaveBeenCalledTimes(3);
            vi.advanceTimersByTime(29_000);
            window.dispatchEvent(new Event("focus"));
            await Promise.resolve();
            expect(runSyncSpy).toHaveBeenCalledTimes(3);
            vi.advanceTimersByTime(1_000);
            window.dispatchEvent(new Event("focus"));
            await vi.advanceTimersByTimeAsync(0);
            expect(runSyncSpy).toHaveBeenCalledTimes(4);

            // 9. Simultaneous visibilitychange + focus and post-cooldown focus during pending async battery probe deduplicate
            let resolveBattery: (battery: BatteryManagerLike) => void =
                (): void => undefined;
            vi.stubGlobal("navigator", {
                getBattery: (): Promise<BatteryManagerLike> =>
                    new Promise<BatteryManagerLike>(
                        (resolve: (value: BatteryManagerLike) => void): void => {
                            resolveBattery = resolve;
                        }
                    ),
                onLine: true
            });
            plugin.settings.pauseAutoSyncOnLowBattery = true;
            vi.advanceTimersByTime(60_000);

            document.dispatchEvent(new Event("visibilitychange"));
            window.dispatchEvent(new Event("focus"));
            // Advance past the 30s cooldown while battery probe is still pending to isolate isCheckingAutoSyncEligibility
            vi.advanceTimersByTime(60_000);
            window.dispatchEvent(new Event("focus"));
            resolveBattery({ charging: true, level: 0.9 });
            await vi.advanceTimersByTimeAsync(0);
            expect(runSyncSpy).toHaveBeenCalledTimes(5);

            // 9b. Backward clock jump after real full sync recovers with deduplication, and stale future lastResumeTriggerAt does not bypass a newer full-sync cooldown
            plugin.settings.pauseAutoSyncOnLowBattery = false;
            vi.stubGlobal("navigator", { onLine: true });
            vi.advanceTimersByTime(60_000);
            await plugin.triggerSync("manual");
            expect(runSyncSpy).toHaveBeenCalledTimes(6);

            // Clock jumps backward after completed full sync -> resume sync runs once and deduplicates immediate focus
            vi.setSystemTime(Date.now() - 500_000);
            document.dispatchEvent(new Event("visibilitychange"));
            window.dispatchEvent(new Event("focus"));
            await vi.advanceTimersByTimeAsync(0);
            expect(runSyncSpy).toHaveBeenCalledTimes(7);

            // Clock jumps backward after an offline-skipped resume trigger (leaving lastResumeTriggerAt in the future), then manual full sync completes at the lower clock time
            vi.advanceTimersByTime(60_000);
            vi.stubGlobal("navigator", { onLine: false });
            window.dispatchEvent(new Event("focus"));
            await vi.advanceTimersByTimeAsync(0);
            expect(runSyncSpy).toHaveBeenCalledTimes(7);

            vi.stubGlobal("navigator", { onLine: true });
            vi.setSystemTime(Date.now() - 500_000);
            await plugin.triggerSync("manual");
            expect(runSyncSpy).toHaveBeenCalledTimes(8);

            // Focus 5s after the manual full sync must still be suppressed by the 30s cooldown
            vi.advanceTimersByTime(5_000);
            window.dispatchEvent(new Event("focus"));
            await vi.advanceTimersByTimeAsync(0);
            expect(runSyncSpy).toHaveBeenCalledTimes(8);

            // Once 30s elapse past the manual full sync, resume sync triggers normally
            vi.advanceTimersByTime(25_000);
            window.dispatchEvent(new Event("focus"));
            await vi.advanceTimersByTimeAsync(0);
            expect(runSyncSpy).toHaveBeenCalledTimes(9);

            // 10. Disabling syncOnResume cleans up listeners
            vi.advanceTimersByTime(60_000);
            plugin.settings.syncOnResume = false;
            await plugin.saveSettings();
            document.dispatchEvent(new Event("visibilitychange"));
            window.dispatchEvent(new Event("focus"));
            await vi.advanceTimersByTimeAsync(0);
            expect(runSyncSpy).toHaveBeenCalledTimes(9);

            // 11. Re-enabling and calling onunload() cleans up listeners
            plugin.settings.syncOnResume = true;
            await plugin.saveSettings();
            plugin.onunload();
            vi.advanceTimersByTime(60_000);
            document.dispatchEvent(new Event("visibilitychange"));
            window.dispatchEvent(new Event("focus"));
            await vi.advanceTimersByTimeAsync(0);
            expect(runSyncSpy).toHaveBeenCalledTimes(9);
        } finally {
            if (originalVisibilityDescriptor !== undefined) {
                Object.defineProperty(
                    document,
                    "visibilityState",
                    originalVisibilityDescriptor
                );
            } else {
                Reflect.deleteProperty(document, "visibilityState");
            }
        }
    });

    it("triggers reconnect sync after RECONNECT_SYNC_DEBOUNCE_MS on offline-to-online, initial offline boot, and offline skips while cancelling on recurring offline, disable, or unload", async () => {
        vi.useFakeTimers();
        expect(RECONNECT_SYNC_DEBOUNCE_MS).toBe(2000);

        const setupReconnectPlugin = async (
            overrides: Partial<VaultDavSettings> = {},
            initialOnLine: boolean = true
        ): Promise<{
            layoutCallbacks: Array<() => void>;
            plugin: VaultDavPlugin;
            setOnlineState: (online: boolean) => void;
        }> => {
            let isOnline: boolean = initialOnLine;
            vi.stubGlobal("navigator", {
                get onLine(): boolean {
                    return isOnline;
                }
            });
            const { app, plugin, secretStorage } = createTestPlugin();
            secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
            const layoutCallbacks: Array<() => void> = [];
            (
                app as unknown as {
                    workspace: { onLayoutReady: (cb: () => void) => void };
                }
            ).workspace = {
                onLayoutReady: (cb: () => void): void => {
                    layoutCallbacks.push(cb);
                }
            };
            vi.spyOn(plugin, "saveData").mockResolvedValue(undefined);
            vi.spyOn(plugin, "loadData").mockResolvedValueOnce(
                createConfiguredSettings(overrides)
            );
            await plugin.onload();
            return {
                layoutCallbacks,
                plugin,
                setOnlineState: (online: boolean): void => {
                    isOnline = online;
                }
            };
        };

        // 1. Spurious online without prior offline skips; offline -> online fires after 2000 ms
        const case1 = await setupReconnectPlugin({ syncOnReconnect: true }, true);
        const triggerSpy1 = vi
            .spyOn(case1.plugin, "triggerSync")
            .mockResolvedValue(null);
        case1.layoutCallbacks[0]?.();

        window.dispatchEvent(new Event("online"));
        await vi.advanceTimersByTimeAsync(5_000);
        expect(triggerSpy1).not.toHaveBeenCalled();

        window.dispatchEvent(new Event("offline"));
        window.dispatchEvent(new Event("online"));
        await vi.advanceTimersByTimeAsync(1_999);
        expect(triggerSpy1).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(triggerSpy1).toHaveBeenCalledTimes(1);
        expect(triggerSpy1).toHaveBeenCalledWith("auto");

        // Second immediate online without offline is ignored
        window.dispatchEvent(new Event("online"));
        await vi.advanceTimersByTimeAsync(5_000);
        expect(triggerSpy1).toHaveBeenCalledTimes(1);

        // 2. Recurring offline before debounce elapses cancels pending reconnect sync
        window.dispatchEvent(new Event("offline"));
        window.dispatchEvent(new Event("online"));
        await vi.advanceTimersByTimeAsync(1_000);
        window.dispatchEvent(new Event("offline"));
        await vi.advanceTimersByTimeAsync(5_000);
        expect(triggerSpy1).toHaveBeenCalledTimes(1);

        // Subsequent online re-arms and fires after 2000 ms
        window.dispatchEvent(new Event("online"));
        await vi.advanceTimersByTimeAsync(2_000);
        expect(triggerSpy1).toHaveBeenCalledTimes(2);

        // 3. Disabling syncOnReconnect before debounce fires cancels timer and clears sawOfflineState
        window.dispatchEvent(new Event("offline"));
        window.dispatchEvent(new Event("online"));
        await vi.advanceTimersByTimeAsync(1_000);
        case1.plugin.settings.syncOnReconnect = false;
        await case1.plugin.saveSettings();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(triggerSpy1).toHaveBeenCalledTimes(2);

        // 4. Re-enabling and unloading before debounce fires cancels timer
        case1.plugin.settings.syncOnReconnect = true;
        await case1.plugin.saveSettings();
        window.dispatchEvent(new Event("offline"));
        window.dispatchEvent(new Event("online"));
        await vi.advanceTimersByTimeAsync(1_000);
        case1.plugin.onunload();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(triggerSpy1).toHaveBeenCalledTimes(2);

        // 5. Initial offline boot probes navigator.onLine and syncs on first online event
        const case2 = await setupReconnectPlugin(
            { syncOnReconnect: true },
            false
        );
        const triggerSpy2 = vi
            .spyOn(case2.plugin, "triggerSync")
            .mockResolvedValue(null);
        case2.layoutCallbacks[0]?.();

        case2.setOnlineState(true);
        window.dispatchEvent(new Event("online"));
        await vi.advanceTimersByTimeAsync(2_000);
        expect(triggerSpy2).toHaveBeenCalledTimes(1);
        expect(triggerSpy2).toHaveBeenCalledWith("auto");
        case2.plugin.onunload();

        // 6. "Device is offline" eligibility skip arms sawOfflineState only when syncOnReconnect is true
        const case3 = await setupReconnectPlugin(
            { enableRealtimeSync: true, syncOnReconnect: false },
            false
        );
        case3.layoutCallbacks[0]?.();
        await case3.plugin.triggerSync("auto");
        await case3.plugin.triggerTargetedSync([
            {
                isDirectory: false,
                path: "offline.md",
                timestamp: Date.now(),
                type: "modify"
            }
        ]);
        // Enable syncOnReconnect after coming online: prior disabled offline skips must NOT have leaked
        case3.setOnlineState(true);
        case3.plugin.settings.syncOnReconnect = true;
        await case3.plugin.saveSettings();
        const triggerSpy3 = vi
            .spyOn(case3.plugin, "triggerSync")
            .mockResolvedValue(null);
        window.dispatchEvent(new Event("online"));
        await vi.advanceTimersByTimeAsync(2_000);
        expect(triggerSpy3).not.toHaveBeenCalled();

        // Now skip while syncOnReconnect is enabled -> arms sawOfflineState -> online triggers sync
        triggerSpy3.mockRestore();
        const runSyncSpy3 = vi
            .spyOn(SyncEngine.prototype, "runSync")
            .mockResolvedValue({
                conflictsResolved: 0,
                deletedLocal: 0,
                deletedRemote: 0,
                downloaded: 0,
                errors: [],
                events: [],
                summary: createEmptyRunSummary(),
                timestamp: Date.now(),
                uploaded: 0
            });
        vi.spyOn(
            SyncHistoryStore.prototype,
            "recordRunWithoutSnapshot"
        ).mockResolvedValue(undefined);
        case3.setOnlineState(false);
        await case3.plugin.triggerSync("auto");
        expect(runSyncSpy3).not.toHaveBeenCalled();

        case3.setOnlineState(true);
        window.dispatchEvent(new Event("online"));
        await vi.advanceTimersByTimeAsync(2_000);
        expect(runSyncSpy3).toHaveBeenCalledTimes(1);

        // triggerTargetedSync() offline skip while enabled also arms sawOfflineState
        case3.setOnlineState(false);
        await case3.plugin.triggerTargetedSync([
            {
                isDirectory: false,
                path: "offline-targeted.md",
                timestamp: Date.now(),
                type: "modify"
            }
        ]);
        case3.setOnlineState(true);
        window.dispatchEvent(new Event("online"));
        await vi.advanceTimersByTimeAsync(2_000);
        expect(runSyncSpy3).toHaveBeenCalledTimes(2);

        // awaitAutoSyncEligibility() async offline skip while enabled also arms sawOfflineState
        const syncEligSpy = vi
            .spyOn(util, "checkAutoSyncEligibilitySync")
            .mockReturnValueOnce(null);
        const asyncEligSpy = vi
            .spyOn(util, "checkAutoSyncEligibility")
            .mockResolvedValueOnce({
                allowed: false,
                reason: "Device is offline"
            });
        await case3.plugin.triggerSync("auto");
        syncEligSpy.mockRestore();
        asyncEligSpy.mockRestore();
        window.dispatchEvent(new Event("online"));
        await vi.advanceTimersByTimeAsync(2_000);
        expect(runSyncSpy3).toHaveBeenCalledTimes(3);

        // 7. Reconnect sync respects cellular/low-battery quiet eligibility checks
        const notifySpy = vi.spyOn(log, "notify");
        vi.stubGlobal("navigator", {
            connection: { saveData: false, type: "cellular" },
            onLine: true
        });
        case3.plugin.settings.syncOnlyOnWifi = true;
        window.dispatchEvent(new Event("offline"));
        window.dispatchEvent(new Event("online"));
        await vi.advanceTimersByTimeAsync(2_000);
        expect(runSyncSpy3).toHaveBeenCalledTimes(3);
        expect(notifySpy).not.toHaveBeenCalled();

        vi.stubGlobal("navigator", {
            getBattery: async (): Promise<BatteryManagerLike> => ({
                charging: false,
                level: 0.1
            }),
            onLine: true
        });
        case3.plugin.settings.syncOnlyOnWifi = false;
        case3.plugin.settings.pauseAutoSyncOnLowBattery = true;
        window.dispatchEvent(new Event("offline"));
        window.dispatchEvent(new Event("online"));
        await vi.advanceTimersByTimeAsync(2_000);
        expect(runSyncSpy3).toHaveBeenCalledTimes(3);
        expect(notifySpy).not.toHaveBeenCalled();
        case3.plugin.onunload();

        // 8. Enabling syncOnReconnect mid-session while offline probes initial offline state, and toggling syncOnResume preserves sawOfflineState and pending reconnect debounce
        const case4 = await setupReconnectPlugin(
            { syncOnReconnect: false, syncOnResume: false },
            false
        );
        const triggerSpy4 = vi
            .spyOn(case4.plugin, "triggerSync")
            .mockResolvedValue(null);
        expect(case4.layoutCallbacks).toHaveLength(1);
        case4.layoutCallbacks[0]?.();

        case4.plugin.settings.syncOnReconnect = true;
        await case4.plugin.saveSettings();

        // Toggling syncOnResume while offline preserves sawOfflineState
        case4.plugin.settings.syncOnResume = true;
        await case4.plugin.saveSettings();

        case4.setOnlineState(true);
        window.dispatchEvent(new Event("online"));
        await vi.advanceTimersByTimeAsync(1_000);

        // Toggling syncOnResume off mid-debounce preserves pending reconnect timer
        case4.plugin.settings.syncOnResume = false;
        await case4.plugin.saveSettings();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(triggerSpy4).toHaveBeenCalledTimes(1);
        expect(triggerSpy4).toHaveBeenCalledWith("auto");
        case4.plugin.onunload();
    });

    it("ignores superseded onload() completion after onunload()/onload() reload race without registering duplicate onLayoutReady callbacks or overwriting newer settings", async () => {
        vi.useFakeTimers();

        const { app, plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
        const layoutCallbacks: Array<() => void> = [];
        (
            app as unknown as {
                workspace: { onLayoutReady: (cb: () => void) => void };
            }
        ).workspace = {
            onLayoutReady: (cb: () => void): void => {
                layoutCallbacks.push(cb);
            }
        };
        vi.spyOn(plugin, "saveData").mockResolvedValue(undefined);

        let resolveFirstLoad: (data: unknown) => void = (): void => undefined;
        let resolveSecondLoad: (data: unknown) => void = (): void => undefined;
        vi.spyOn(plugin, "loadData")
            .mockImplementationOnce(
                (): Promise<unknown> =>
                    new Promise<unknown>((resolve): void => {
                        resolveFirstLoad = resolve;
                    })
            )
            .mockImplementationOnce(
                (): Promise<unknown> =>
                    new Promise<unknown>((resolve): void => {
                        resolveSecondLoad = resolve;
                    })
            );

        const triggerSpy = vi
            .spyOn(plugin, "triggerSync")
            .mockResolvedValue(null);

        const firstLoadPromise: Promise<void> = plugin.onload();
        plugin.onunload();
        const secondLoadPromise: Promise<void> = plugin.onload();

        // First (superseded) loadData resolves before second loadData
        resolveFirstLoad(
            createConfiguredSettings({
                startupSyncDelaySeconds: 1,
                syncOnStartup: true
            })
        );
        await firstLoadPromise;

        expect(layoutCallbacks).toHaveLength(0);
        expect(plugin.settings.syncOnStartup).toBe(false);

        // Second (active) loadData resolves with startup sync disabled
        resolveSecondLoad(
            createConfiguredSettings({
                startupSyncDelaySeconds: 1,
                syncOnStartup: false
            })
        );
        await secondLoadPromise;

        expect(layoutCallbacks).toHaveLength(1);
        expect(plugin.settings.syncOnStartup).toBe(false);
        layoutCallbacks[0]?.();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(triggerSpy).not.toHaveBeenCalled();
        plugin.onunload();
    });

    it("registers resume visibilitychange on activeDocument (supporting popout documents) and degrades safely when activeDocument is unavailable", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-12-13T11:00:00.000Z"));

        // 1. Distinct popout activeDocument receives visibilitychange instead of global document
        const popoutTarget: EventTarget = new EventTarget();
        let popoutVisibility: DocumentVisibilityState = "hidden";
        const popoutDoc = {
            addEventListener: (
                type: string,
                listener: EventListenerOrEventListenerObject
            ): void => {
                popoutTarget.addEventListener(type, listener);
            },
            dispatchEvent: (event: Event): boolean =>
                popoutTarget.dispatchEvent(event),
            removeEventListener: (
                type: string,
                listener: EventListenerOrEventListenerObject
            ): void => {
                popoutTarget.removeEventListener(type, listener);
            },
            get visibilityState(): DocumentVisibilityState {
                return popoutVisibility;
            }
        };
        vi.stubGlobal("activeDocument", popoutDoc);

        const { app, plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
        const layoutCallbacks: Array<() => void> = [];
        (
            app as unknown as {
                workspace: { onLayoutReady: (cb: () => void) => void };
            }
        ).workspace = {
            onLayoutReady: (cb: () => void): void => {
                layoutCallbacks.push(cb);
            }
        };
        vi.spyOn(plugin, "saveData").mockResolvedValue(undefined);
        vi.spyOn(plugin, "loadData").mockResolvedValueOnce(
            createConfiguredSettings({
                resumeSyncCooldownSeconds: 60,
                syncOnResume: true
            })
        );
        const triggerSpy = vi
            .spyOn(plugin, "triggerSync")
            .mockResolvedValue(null);

        await plugin.onload();
        expect(layoutCallbacks).toHaveLength(1);
        layoutCallbacks[0]?.();

        // Global document visibilitychange must not trigger when activeDocument is popoutDoc
        document.dispatchEvent(new Event("visibilitychange"));
        expect(triggerSpy).not.toHaveBeenCalled();

        // Hidden popout visibilitychange is ignored; visible triggers once
        popoutVisibility = "hidden";
        popoutDoc.dispatchEvent(new Event("visibilitychange"));
        expect(triggerSpy).not.toHaveBeenCalled();

        popoutVisibility = "visible";
        popoutDoc.dispatchEvent(new Event("visibilitychange"));
        expect(triggerSpy).toHaveBeenCalledTimes(1);
        expect(triggerSpy).toHaveBeenCalledWith("auto");

        // Unload detaches popout activeDocument listener
        plugin.onunload();
        vi.advanceTimersByTime(60_000);
        popoutDoc.dispatchEvent(new Event("visibilitychange"));
        expect(triggerSpy).toHaveBeenCalledTimes(1);

        // 2. Unavailable activeDocument does not throw and preserves window focus resume sync
        vi.stubGlobal("activeDocument", undefined);
        const fallbackSetup = createTestPlugin();
        fallbackSetup.secretStorage.setSecret(
            DEFAULT_APP_PASSWORD_SECRET_ID,
            "app-pw"
        );
        const fallbackLayoutCallbacks: Array<() => void> = [];
        (
            fallbackSetup.app as unknown as {
                workspace: { onLayoutReady: (cb: () => void) => void };
            }
        ).workspace = {
            onLayoutReady: (cb: () => void): void => {
                fallbackLayoutCallbacks.push(cb);
            }
        };
        vi.spyOn(fallbackSetup.plugin, "saveData").mockResolvedValue(undefined);
        vi.spyOn(fallbackSetup.plugin, "loadData").mockResolvedValueOnce(
            createConfiguredSettings({
                resumeSyncCooldownSeconds: 60,
                syncOnResume: true
            })
        );
        const fallbackTriggerSpy = vi
            .spyOn(fallbackSetup.plugin, "triggerSync")
            .mockResolvedValue(null);

        await fallbackSetup.plugin.onload();
        expect(fallbackLayoutCallbacks).toHaveLength(1);
        expect(() => {
            fallbackLayoutCallbacks[0]?.();
        }).not.toThrow();

        window.dispatchEvent(new Event("focus"));
        expect(fallbackTriggerSpy).toHaveBeenCalledTimes(1);
        expect(fallbackTriggerSpy).toHaveBeenCalledWith("auto");
        fallbackSetup.plugin.onunload();
    });

    it("enforces session-scoped pause state idempotency, unload/reload reset, and non-persistence", async () => {
        const { plugin } = createTestPlugin();
        const statusBarEl: HTMLElement = document.createElement("div");
        statusBarEl.setText = (text: string): void => {
            statusBarEl.textContent = text;
        };
        vi.spyOn(plugin, "addStatusBarItem").mockReturnValue(statusBarEl);
        vi.spyOn(plugin, "loadData").mockResolvedValue(createConfiguredSettings());
        const saveDataSpy = vi
            .spyOn(plugin, "saveData")
            .mockResolvedValue(undefined);
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        const refreshSpy = vi.spyOn(plugin, "refreshSyncLogViews");

        await plugin.onload();
        expect(plugin.isAutoSyncPausedState()).toBe(false);

        // 1. Idempotency and boolean coercion: repeated identical calls emit no duplicate notice or refresh
        plugin.setAutoSyncPaused(false);
        expect(notifySpy).not.toHaveBeenCalled();
        expect(refreshSpy).not.toHaveBeenCalled();

        plugin.setAutoSyncPaused(true);
        expect(plugin.isAutoSyncPausedState()).toBe(true);
        expect(notifySpy).toHaveBeenCalledTimes(1);
        expect(notifySpy).toHaveBeenLastCalledWith("Automatic sync paused.");
        expect(refreshSpy).toHaveBeenCalledTimes(1);
        expect(refreshSpy).toHaveBeenCalledWith(true);
        expect(statusBarEl.textContent).toBe("VaultDAV: paused");
        expect(statusBarEl.classList.contains("vaultdav-status-paused")).toBe(
            true
        );
        expect(statusBarEl.getAttribute("title")).toBe("Open sync log");

        plugin.setAutoSyncPaused(true);
        expect(notifySpy).toHaveBeenCalledTimes(1);
        expect(refreshSpy).toHaveBeenCalledTimes(1);
        expect(saveDataSpy).not.toHaveBeenCalled();

        // 2. Non-boolean truthy value coerces via paused === true to false (resumes cleanly)
        plugin.setAutoSyncPaused("yes" as unknown as boolean);
        expect(plugin.isAutoSyncPausedState()).toBe(false);
        expect(notifySpy).toHaveBeenCalledTimes(2);
        expect(notifySpy).toHaveBeenLastCalledWith("Automatic sync resumed.");
        expect(refreshSpy).toHaveBeenCalledTimes(2);
        expect(refreshSpy).toHaveBeenLastCalledWith(true);
        expect(statusBarEl.textContent).toBe("");
        expect(statusBarEl.classList.contains("vaultdav-status-paused")).toBe(
            false
        );

        // 3. Unload clears pause state, paused status bar indicator, and ignores post-unload mutations
        plugin.setAutoSyncPaused(true);
        expect(statusBarEl.textContent).toBe("VaultDAV: paused");
        expect(statusBarEl.classList.contains("vaultdav-status-paused")).toBe(
            true
        );

        plugin.onunload();
        expect(plugin.isAutoSyncPausedState()).toBe(false);
        expect(statusBarEl.textContent).toBe("");
        expect(statusBarEl.classList.contains("vaultdav-status-paused")).toBe(
            false
        );
        expect(statusBarEl.getAttribute("title")).toBeNull();

        notifySpy.mockClear();
        refreshSpy.mockClear();
        plugin.setAutoSyncPaused(true);
        expect(plugin.isAutoSyncPausedState()).toBe(false);
        expect(notifySpy).not.toHaveBeenCalled();
        expect(refreshSpy).not.toHaveBeenCalled();

        // 4. Reload resets any stale pause flag before loadSettings completes
        (plugin as unknown as { isAutoSyncPaused: boolean }).isAutoSyncPaused =
            true;
        await plugin.onload();
        expect(plugin.isAutoSyncPausedState()).toBe(false);
        expect(statusBarEl.textContent).toBe("");
        expect(statusBarEl.classList.contains("vaultdav-status-paused")).toBe(
            false
        );
        plugin.onunload();
    });

    it("skips scheduled, startup, reconnect, resume, and real-time syncs quietly while paused without consuming resume cooldown or enqueuing watcher events", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-12-13T12:00:00.000Z"));
        const { app, plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");

        const vaultHandlers: Map<
            string,
            Array<(...args: unknown[]) => void>
        > = new Map();
        (
            app.vault as unknown as {
                on: (
                    name: string,
                    callback: (...args: unknown[]) => void
                ) => EventRef;
                offref: (ref: EventRef) => void;
            }
        ).on = (
            name: string,
            callback: (...args: unknown[]) => void
        ): EventRef => {
            const list: Array<(...args: unknown[]) => void> =
                vaultHandlers.get(name) ?? [];
            list.push(callback);
            vaultHandlers.set(name, list);
            return { callback, name } as unknown as EventRef;
        };
        (
            app.vault as unknown as {
                offref: (ref: EventRef) => void;
            }
        ).offref = (ref: EventRef): void => {
            const typed = ref as unknown as {
                callback: (...args: unknown[]) => void;
                name: string;
            };
            const list: Array<(...args: unknown[]) => void> =
                vaultHandlers.get(typed.name) ?? [];
            vaultHandlers.set(
                typed.name,
                list.filter((cb) => cb !== typed.callback)
            );
        };
        const layoutCallbacks: Array<() => void> = [];
        (
            app as unknown as {
                workspace: { onLayoutReady: (cb: () => void) => void };
            }
        ).workspace = {
            onLayoutReady: (cb: () => void): void => {
                layoutCallbacks.push(cb);
            }
        };

        const statusBarEl: HTMLElement = document.createElement("div");
        statusBarEl.setText = (text: string): void => {
            statusBarEl.textContent = text;
        };
        vi.spyOn(plugin, "addStatusBarItem").mockReturnValue(statusBarEl);
        vi.spyOn(plugin, "saveData").mockResolvedValue(undefined);
        vi.spyOn(plugin, "loadData").mockResolvedValue(
            createConfiguredSettings({
                enableRealtimeSync: true,
                realtimeDebounceSeconds: 2,
                resumeSyncCooldownSeconds: 60,
                startupSyncDelaySeconds: 3,
                syncInterval: 5,
                syncOnReconnect: true,
                syncOnResume: true,
                syncOnStartup: true
            })
        );

        const requestSpy = vi.spyOn(obsidian, "requestUrl");
        const runSyncSpy = vi
            .spyOn(SyncEngine.prototype, "runSync")
            .mockResolvedValue({
                conflictsResolved: 0,
                deletedLocal: 0,
                deletedRemote: 0,
                downloaded: 0,
                errors: [],
                events: [],
                summary: createEmptyRunSummary(),
                timestamp: Date.now(),
                uploaded: 0
            });
        const runTargetedSpy = vi
            .spyOn(SyncEngine.prototype, "runTargetedSync")
            .mockResolvedValue({
                conflictsResolved: 0,
                deletedLocal: 0,
                deletedRemote: 0,
                downloaded: 0,
                errors: [],
                events: [],
                summary: createEmptyRunSummary(),
                timestamp: Date.now(),
                uploaded: 0
            });
        const recordRunSpy = vi
            .spyOn(SyncHistoryStore.prototype, "recordRunWithoutSnapshot")
            .mockResolvedValue(undefined);
        const eligibilitySyncSpy = vi.spyOn(
            util,
            "checkAutoSyncEligibilitySync"
        );
        const eligibilityAsyncSpy = vi.spyOn(util, "checkAutoSyncEligibility");
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        const debugSpy = vi
            .spyOn(log, "debug")
            .mockImplementation((): void => undefined);

        await plugin.onload();
        layoutCallbacks[0]?.();

        // Pre-pause queued real-time event should be blocked on flush once paused
        const prePauseFile: MockTFile = new MockTFile();
        prePauseFile.path = "notes/pre-pause.md";
        for (const handler of vaultHandlers.get("modify") ?? []) {
            handler(prePauseFile);
        }

        // Pause auto-sync before startup, debounce, interval, reconnect, and resume events fire
        plugin.setAutoSyncPaused(true);
        notifySpy.mockClear();
        eligibilitySyncSpy.mockClear();
        eligibilityAsyncSpy.mockClear();
        debugSpy.mockClear();

        // 1. Pre-pause queued debounce flush skips quietly
        await vi.advanceTimersByTimeAsync(2_000);
        expect(runTargetedSpy).not.toHaveBeenCalled();
        expect(debugSpy).toHaveBeenCalledWith(
            "Skipping real-time sync: automatic sync is paused."
        );

        // 2. Startup sync skips quietly
        debugSpy.mockClear();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(runSyncSpy).not.toHaveBeenCalled();
        expect(debugSpy).toHaveBeenCalledWith(
            "Skipping auto-sync: automatic sync is paused."
        );

        // 3. Interval auto-sync skips quietly
        debugSpy.mockClear();
        await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
        expect(runSyncSpy).not.toHaveBeenCalled();
        expect(debugSpy).toHaveBeenCalledWith(
            "Skipping auto-sync: automatic sync is paused."
        );

        // 4. Reconnect offline -> online debounce skips quietly
        debugSpy.mockClear();
        window.dispatchEvent(new Event("offline"));
        window.dispatchEvent(new Event("online"));
        await vi.advanceTimersByTimeAsync(RECONNECT_SYNC_DEBOUNCE_MS);
        expect(runSyncSpy).not.toHaveBeenCalled();
        expect(debugSpy).toHaveBeenCalledWith(
            "Skipping auto-sync: automatic sync is paused."
        );

        // 5. Direct triggerSync("auto") and triggerTargetedSync() skip quietly even when unconfigured
        const savedUrl: string = plugin.settings.url;
        plugin.settings.url = "";
        debugSpy.mockClear();
        expect(await plugin.triggerSync("auto")).toBeNull();
        expect(debugSpy).toHaveBeenCalledWith(
            "Skipping auto-sync: automatic sync is paused."
        );
        debugSpy.mockClear();
        expect(
            await plugin.triggerTargetedSync([
                {
                    isDirectory: false,
                    path: "notes/direct.md",
                    timestamp: Date.now(),
                    type: "modify"
                }
            ])
        ).toBeNull();
        expect(debugSpy).toHaveBeenCalledWith(
            "Skipping real-time sync: automatic sync is paused."
        );
        plugin.settings.url = savedUrl;

        // 6. Vault events during pause (create, modify, delete, rename) must not enqueue into VaultWatcher
        expect(vaultHandlers.get("create")?.length).toBe(1);
        expect(vaultHandlers.get("modify")?.length).toBe(1);
        expect(vaultHandlers.get("delete")?.length).toBe(1);
        expect(vaultHandlers.get("rename")?.length).toBe(1);
        const pausedFile: MockTFile = new MockTFile();
        pausedFile.path = "notes/while-paused.md";
        const pausedFolder: MockTFolder = new MockTFolder();
        pausedFolder.path = "notes/sub";
        for (const handler of vaultHandlers.get("create") ?? []) {
            handler(pausedFile);
        }
        for (const handler of vaultHandlers.get("modify") ?? []) {
            handler(pausedFile);
        }
        for (const handler of vaultHandlers.get("delete") ?? []) {
            handler(pausedFolder);
        }
        for (const handler of vaultHandlers.get("rename") ?? []) {
            handler(pausedFile, "notes/old.md");
        }

        // 7. Resume event (focus) skips quietly while paused without consuming lastResumeTriggerAt cooldown
        debugSpy.mockClear();
        window.dispatchEvent(new Event("focus"));
        expect(debugSpy).toHaveBeenCalledWith(
            "Skipping auto-sync: automatic sync is paused."
        );

        expect(runSyncSpy).not.toHaveBeenCalled();
        expect(runTargetedSpy).not.toHaveBeenCalled();
        expect(requestSpy).not.toHaveBeenCalled();
        expect(recordRunSpy).not.toHaveBeenCalled();
        expect(eligibilitySyncSpy).not.toHaveBeenCalled();
        expect(eligibilityAsyncSpy).not.toHaveBeenCalled();
        expect(notifySpy).not.toHaveBeenCalled();
        expect(statusBarEl.textContent).toBe("VaultDAV: paused");

        // 8. Resuming auto-sync does NOT flush stale paused vault events, and immediately honors focus resume sync
        plugin.setAutoSyncPaused(false);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(runTargetedSpy).not.toHaveBeenCalled();

        // Immediately dispatching focus within the 60s window succeeds because paused focus did not consume cooldown
        window.dispatchEvent(new Event("focus"));
        await Promise.resolve();
        await Promise.resolve();
        expect(runSyncSpy).toHaveBeenCalledTimes(1);

        plugin.onunload();
    });

    it("aborts both triggerSync('auto') and triggerTargetedSync() when paused during a pending async battery eligibility probe", async () => {
        const { plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
        plugin.settings = createConfiguredSettings({
            enableRealtimeSync: true,
            pauseAutoSyncOnLowBattery: true
        });
        const plainStatusBarEl: HTMLElement = document.createElement("div");
        vi.spyOn(plugin, "addStatusBarItem").mockReturnValue(plainStatusBarEl);
        vi.spyOn(plugin, "loadData").mockResolvedValue(plugin.settings);
        await plugin.onload();

        const runSyncSpy = vi
            .spyOn(SyncEngine.prototype, "runSync")
            .mockResolvedValue({
                conflictsResolved: 0,
                deletedLocal: 0,
                deletedRemote: 0,
                downloaded: 0,
                errors: [],
                events: [],
                summary: createEmptyRunSummary(),
                timestamp: Date.now(),
                uploaded: 0
            });
        const runTargetedSpy = vi
            .spyOn(SyncEngine.prototype, "runTargetedSync")
            .mockResolvedValue({
                conflictsResolved: 0,
                deletedLocal: 0,
                deletedRemote: 0,
                downloaded: 0,
                errors: [],
                events: [],
                summary: createEmptyRunSummary(),
                timestamp: Date.now(),
                uploaded: 0
            });
        vi.spyOn(log, "notify").mockImplementation((): void => undefined);
        const debugSpy = vi
            .spyOn(log, "debug")
            .mockImplementation((): void => undefined);

        // 1. Auto-sync paused while async battery probe is in flight
        let resolveAutoProbe!: (result: {
            allowed: boolean;
            reason: string;
        }) => void;
        vi.spyOn(util, "checkAutoSyncEligibilitySync").mockReturnValue(null);
        vi.spyOn(util, "checkAutoSyncEligibility").mockImplementationOnce(
            (): Promise<{ allowed: boolean; reason: string }> =>
                new Promise((resolve): void => {
                    resolveAutoProbe = resolve;
                })
        );

        const autoPromise: Promise<SyncResult | null> =
            plugin.triggerSync("auto");
        plugin.setAutoSyncPaused(true);
        expect(plainStatusBarEl.textContent).toBe("VaultDAV: paused");
        resolveAutoProbe({ allowed: true, reason: "" });
        expect(await autoPromise).toBeNull();
        expect(runSyncSpy).not.toHaveBeenCalled();
        expect(debugSpy).toHaveBeenCalledWith(
            "Skipping auto-sync: automatic sync is paused."
        );

        // 2. Targeted real-time sync paused while async battery probe is in flight
        plugin.setAutoSyncPaused(false);
        expect(plainStatusBarEl.textContent).toBe("");
        debugSpy.mockClear();
        let resolveTargetedProbe!: (result: {
            allowed: boolean;
            reason: string;
        }) => void;
        vi.spyOn(util, "checkAutoSyncEligibility").mockImplementationOnce(
            (): Promise<{ allowed: boolean; reason: string }> =>
                new Promise((resolve): void => {
                    resolveTargetedProbe = resolve;
                })
        );

        const targetedPromise: Promise<SyncResult | null> =
            plugin.triggerTargetedSync([
                {
                    isDirectory: false,
                    path: "notes/race.md",
                    timestamp: Date.now(),
                    type: "modify"
                }
            ]);
        plugin.setAutoSyncPaused(true);
        resolveTargetedProbe({ allowed: true, reason: "" });
        expect(await targetedPromise).toBeNull();
        expect(runTargetedSpy).not.toHaveBeenCalled();
        expect(debugSpy).toHaveBeenCalledWith(
            "Skipping real-time sync: automatic sync is paused."
        );

        plugin.onunload();
    });

    it("keeps manual sync working while paused, enforces status bar error precedence and clearSyncHistory transitions, and remains mobile null-safe", async () => {
        const { plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
        const statusBarEl: HTMLElement = document.createElement("div");
        statusBarEl.setText = (text: string): void => {
            statusBarEl.textContent = text;
        };
        vi.spyOn(plugin, "addStatusBarItem").mockReturnValue(statusBarEl);
        vi.spyOn(plugin, "loadData").mockResolvedValue(createConfiguredSettings());
        vi.spyOn(
            SyncHistoryStore.prototype,
            "recordRunWithoutSnapshot"
        ).mockResolvedValue(undefined);
        vi.spyOn(SyncHistoryStore.prototype, "clear").mockResolvedValue(
            undefined
        );
        vi.spyOn(log, "notify").mockImplementation((): void => undefined);
        vi.spyOn(log, "error").mockImplementation((): void => undefined);

        await plugin.onload();
        plugin.setAutoSyncPaused(true);
        expect(statusBarEl.textContent).toBe("VaultDAV: paused");
        expect(statusBarEl.classList.contains("vaultdav-status-paused")).toBe(
            true
        );

        // 1. Manual sync while paused replaces "VaultDAV: paused" with "Scanning vault..." and restores paused on clean finish
        let resolveCleanSync!: (result: SyncResult) => void;
        const runSyncSpy = vi
            .spyOn(SyncEngine.prototype, "runSync")
            .mockImplementationOnce(
                (): Promise<SyncResult> =>
                    new Promise<SyncResult>((resolve): void => {
                        resolveCleanSync = resolve;
                    })
            );
        const cleanManualPromise: Promise<SyncResult | null> =
            plugin.triggerSync("manual");
        expect(statusBarEl.textContent).toBe("Scanning vault...");
        expect(statusBarEl.classList.contains("vaultdav-status-paused")).toBe(
            false
        );
        expect(statusBarEl.getAttribute("title")).toBe("Open sync log");

        resolveCleanSync({
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 0,
            errors: [],
            events: [],
            summary: createEmptyRunSummary(),
            timestamp: Date.now(),
            uploaded: 1
        });
        await cleanManualPromise;
        expect(statusBarEl.textContent).toBe("VaultDAV: paused");
        expect(statusBarEl.classList.contains("vaultdav-status-paused")).toBe(
            true
        );
        expect(statusBarEl.classList.contains("vaultdav-status-error")).toBe(
            false
        );
        expect(statusBarEl.getAttribute("title")).toBe("Open sync log");

        // 2. Manual sync clean cancellation (returned and thrown) restores "VaultDAV: paused"
        runSyncSpy.mockResolvedValueOnce({
            cancelled: true,
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 0,
            errors: [],
            events: [],
            summary: createEmptyRunSummary(),
            timestamp: Date.now(),
            uploaded: 0
        });
        await plugin.triggerSync("manual");
        expect(statusBarEl.textContent).toBe("VaultDAV: paused");
        expect(statusBarEl.classList.contains("vaultdav-status-paused")).toBe(
            true
        );
        expect(statusBarEl.getAttribute("title")).toBe("Open sync log");

        runSyncSpy.mockRejectedValueOnce(new SyncCancelledError());
        await plugin.triggerSync("manual");
        expect(statusBarEl.textContent).toBe("VaultDAV: paused");
        expect(statusBarEl.classList.contains("vaultdav-status-paused")).toBe(
            true
        );
        expect(statusBarEl.getAttribute("title")).toBe("Open sync log");

        // 3. Manual sync partial error keeps vaultdav-status-error without vaultdav-status-paused
        runSyncSpy.mockResolvedValueOnce({
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 0,
            errors: ["HTTP 500"],
            events: [],
            summary: { ...createEmptyRunSummary(), errors: 1 },
            timestamp: Date.now(),
            uploaded: 0
        });
        await plugin.triggerSync("manual");
        expect(statusBarEl.textContent).toBe("VaultDAV: 1 sync error");
        expect(statusBarEl.classList.contains("vaultdav-status-error")).toBe(
            true
        );
        expect(statusBarEl.classList.contains("vaultdav-status-paused")).toBe(
            false
        );

        // 4. Toggling pause while error is shown preserves vaultdav-status-error
        plugin.setAutoSyncPaused(false);
        expect(statusBarEl.textContent).toBe("VaultDAV: 1 sync error");
        expect(statusBarEl.classList.contains("vaultdav-status-error")).toBe(
            true
        );
        expect(statusBarEl.classList.contains("vaultdav-status-paused")).toBe(
            false
        );

        plugin.setAutoSyncPaused(true);
        expect(statusBarEl.textContent).toBe("VaultDAV: 1 sync error");
        expect(statusBarEl.classList.contains("vaultdav-status-error")).toBe(
            true
        );
        expect(statusBarEl.classList.contains("vaultdav-status-paused")).toBe(
            false
        );

        // 5. clearSyncHistory() while paused and idle replaces error indicator with "VaultDAV: paused"
        await plugin.clearSyncHistory();
        expect(statusBarEl.textContent).toBe("VaultDAV: paused");
        expect(statusBarEl.classList.contains("vaultdav-status-paused")).toBe(
            true
        );
        expect(statusBarEl.classList.contains("vaultdav-status-error")).toBe(
            false
        );
        expect(statusBarEl.getAttribute("title")).toBe("Open sync log");

        // 6. Manual sync thrown failure sets vaultdav-status-error and removes vaultdav-status-paused
        runSyncSpy.mockRejectedValueOnce(new Error("Network down"));
        await plugin.triggerSync("manual");
        expect(statusBarEl.textContent).toBe("VaultDAV: sync failed");
        expect(statusBarEl.classList.contains("vaultdav-status-error")).toBe(
            true
        );
        expect(statusBarEl.classList.contains("vaultdav-status-paused")).toBe(
            false
        );

        // 7. Pausing while isSyncing is true leaves live progress intact, then applies "VaultDAV: paused" on clean finish
        plugin.setAutoSyncPaused(false);
        await plugin.clearSyncHistory();
        expect(statusBarEl.textContent).toBe("");

        let resolveInFlight!: (result: SyncResult) => void;
        runSyncSpy.mockImplementationOnce(
            (): Promise<SyncResult> =>
                new Promise<SyncResult>((resolve): void => {
                    resolveInFlight = resolve;
                })
        );
        const inFlightPromise: Promise<SyncResult | null> =
            plugin.triggerSync("manual");
        plugin.reportProgress("Uploading notes.md (1/2)");
        expect(statusBarEl.textContent).toBe("Uploading notes.md (1/2)");

        plugin.setAutoSyncPaused(true);
        expect(statusBarEl.textContent).toBe("Uploading notes.md (1/2)");
        expect(statusBarEl.classList.contains("vaultdav-status-paused")).toBe(
            false
        );

        resolveInFlight({
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 0,
            errors: [],
            events: [],
            summary: createEmptyRunSummary(),
            timestamp: Date.now(),
            uploaded: 1
        });
        await inFlightPromise;
        expect(statusBarEl.textContent).toBe("VaultDAV: paused");
        expect(statusBarEl.classList.contains("vaultdav-status-paused")).toBe(
            true
        );
        plugin.onunload();

        // 8. Mobile null-safety when addStatusBarItem() returns undefined (statusBarItem === null)
        const mobileSetup = createTestPlugin();
        mobileSetup.secretStorage.setSecret(
            DEFAULT_APP_PASSWORD_SECRET_ID,
            "app-pw"
        );
        vi.spyOn(mobileSetup.plugin, "addStatusBarItem").mockReturnValue(
            undefined as unknown as HTMLElement
        );
        vi.spyOn(mobileSetup.plugin, "loadData").mockResolvedValue(
            createConfiguredSettings()
        );
        await mobileSetup.plugin.onload();

        expect(() => {
            mobileSetup.plugin.setAutoSyncPaused(true);
            mobileSetup.plugin.setAutoSyncPaused(false);
            mobileSetup.plugin.setAutoSyncPaused(true);
        }).not.toThrow();
        expect(mobileSetup.plugin.isAutoSyncPausedState()).toBe(true);
        await expect(
            mobileSetup.plugin.triggerSync("auto")
        ).resolves.toBeNull();
        runSyncSpy.mockResolvedValueOnce({
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 0,
            errors: [],
            events: [],
            summary: createEmptyRunSummary(),
            timestamp: Date.now(),
            uploaded: 0
        });
        await expect(
            mobileSetup.plugin.triggerSync("manual")
        ).resolves.not.toBeNull();
        await expect(
            mobileSetup.plugin.clearSyncHistory()
        ).resolves.toBeUndefined();
        expect(() => mobileSetup.plugin.onunload()).not.toThrow();
        expect(mobileSetup.plugin.isAutoSyncPausedState()).toBe(false);
    });

    it("loads, sanitizes, persists, and resolves maxFileSizeMB across loadSettings(), saveSettings(), triggerSync(), and triggerTargetedSync()", async () => {
        const { plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
        const saveDataSpy = vi
            .spyOn(plugin, "saveData")
            .mockResolvedValue(undefined);

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            maxFileSizeMB: 25.9
        });
        await plugin.loadSettings();
        expect(plugin.settings.maxFileSizeMB).toBe(25);

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            maxFileSizeMB: 5000
        });
        await plugin.loadSettings();
        expect(plugin.settings.maxFileSizeMB).toBe(1024);

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            maxFileSizeMB: -10
        });
        await plugin.loadSettings();
        expect(plugin.settings.maxFileSizeMB).toBe(0);

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            maxFileSizeMB: Number.NaN
        });
        await plugin.loadSettings();
        expect(plugin.settings.maxFileSizeMB).toBe(0);

        plugin.settings.maxFileSizeMB = 2048;
        await plugin.saveSettings();
        expect(saveDataSpy).toHaveBeenLastCalledWith(
            expect.objectContaining({
                maxFileSizeMB: 1024
            })
        );

        plugin.settings.maxFileSizeMB = -5;
        await plugin.saveSettings();
        expect(saveDataSpy).toHaveBeenLastCalledWith(
            expect.objectContaining({
                maxFileSizeMB: 0
            })
        );

        // Mutated in-memory settings must be sanitized by getResolvedSettings() before passing to SyncEngine
        plugin.settings = createConfiguredSettings({
            enableRealtimeSync: true,
            maxFileSizeMB: 2500
        });
        const observedLimits: number[] = [];
        const runSyncSpy = vi
            .spyOn(SyncEngine.prototype, "runSync")
            .mockImplementation(async function (this: SyncEngine): Promise<SyncResult> {
                const engineSettings: VaultDavSettings = (
                    this as unknown as { settings: VaultDavSettings }
                ).settings;
                observedLimits.push(engineSettings.maxFileSizeMB);
                return {
                    conflictsResolved: 0,
                    deletedLocal: 0,
                    deletedRemote: 0,
                    downloaded: 0,
                    errors: [],
                    events: [],
                    summary: createEmptyRunSummary(),
                    timestamp: Date.now(),
                    uploaded: 0
                };
            });
        const targetedSpy = vi
            .spyOn(SyncEngine.prototype, "runTargetedSync")
            .mockImplementation(async function (this: SyncEngine): Promise<SyncResult> {
                const engineSettings: VaultDavSettings = (
                    this as unknown as { settings: VaultDavSettings }
                ).settings;
                observedLimits.push(engineSettings.maxFileSizeMB);
                return {
                    conflictsResolved: 0,
                    deletedLocal: 0,
                    deletedRemote: 0,
                    downloaded: 0,
                    errors: [],
                    events: [],
                    summary: createEmptyRunSummary(),
                    timestamp: Date.now(),
                    uploaded: 0
                };
            });

        await plugin.triggerSync("manual");
        plugin.settings.maxFileSizeMB = -4;
        await plugin.triggerTargetedSync([
            { isDirectory: false, path: "Notes/a.md", timestamp: 1000, type: "modify" }
        ]);
        plugin.settings.maxFileSizeMB = 15.8;
        await plugin.triggerSync("manual");

        expect(runSyncSpy).toHaveBeenCalledTimes(2);
        expect(targetedSpy).toHaveBeenCalledTimes(1);
        expect(observedLimits).toEqual([1024, 0, 15]);
        plugin.onunload();
    });

    it("guards resolveActiveConflict() against syncing, concurrency, unload, invalid/excluded/mismatched paths, folders, stat errors, and >50 MB limits (stat + TOCTOU)", async () => {
        const { app, plugin } = createTestPlugin("MyVault", ".custom-cfg");
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        const warnSpy = vi
            .spyOn(log, "warn")
            .mockImplementation((): void => undefined);
        const refreshViewsSpy = vi.spyOn(plugin, "refreshSyncLogViews");

        const statMock = vi.fn();
        const readBinaryMock = vi.fn();
        const writeBinaryMock = vi.fn();
        const removeMock = vi.fn();
        const existsMock = vi.fn();
        Object.assign(app.vault.adapter, {
            exists: existsMock,
            readBinary: readBinaryMock,
            remove: removeMock,
            stat: statMock,
            writeBinary: writeBinaryMock
        });

        const validItem: ActiveConflictItem = {
            conflictPath: "Notes/Daily.conflict-20261213-100000.md",
            mtime: 1_760_000_000_000,
            originalPath: "Notes/Daily.md",
            size: 12,
            timestampUtc: "20261213-100000"
        };

        // 1. Refuses while syncing
        plugin.isSyncing = true;
        await expect(plugin.resolveActiveConflict(validItem)).resolves.toBe(
            false
        );
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Wait for synchronization to finish before resolving conflicts."
        );
        expect(statMock).not.toHaveBeenCalled();
        plugin.isSyncing = false;

        // 2. Refuses on invalid, traversal, excluded (custom configDir), or mismatched conflict/original paths
        const badItems: ActiveConflictItem[] = [
            {
                ...validItem,
                conflictPath: "",
                originalPath: "Notes/Daily.md"
            },
            {
                ...validItem,
                conflictPath: "Notes/Daily.md",
                originalPath: "Notes/Daily.md"
            },
            {
                ...validItem,
                conflictPath: "../outside.conflict-20261213-100000.md",
                originalPath: "../outside.md"
            },
            {
                ...validItem,
                conflictPath:
                    ".custom-cfg/plugins/vaultdav/data.conflict-20261213-100000.json",
                originalPath: ".custom-cfg/plugins/vaultdav/data.json"
            },
            {
                ...validItem,
                conflictPath: "Notes/Other.conflict-20261213-100000.md",
                originalPath: "Notes/Daily.md"
            }
        ];
        for (const badItem of badItems) {
            await expect(plugin.resolveActiveConflict(badItem)).resolves.toBe(
                false
            );
            expect(notifySpy).toHaveBeenLastCalledWith(
                "Cannot resolve conflict for an invalid or excluded file path."
            );
        }
        expect(statMock).not.toHaveBeenCalled();

        // 3. Missing conflictPath notifies, triggers full view refresh, and returns false
        statMock.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
        refreshViewsSpy.mockClear();
        await expect(plugin.resolveActiveConflict(validItem)).resolves.toBe(
            false
        );
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Conflict copy no longer exists."
        );
        expect(refreshViewsSpy).toHaveBeenNthCalledWith(1, true);
        expect(refreshViewsSpy).toHaveBeenNthCalledWith(2, false);

        // 4. Folder target (conflict or original) is refused
        statMock
            .mockResolvedValueOnce({
                ctime: 1000,
                mtime: 1000,
                size: 0,
                type: "folder"
            })
            .mockResolvedValueOnce({
                ctime: 1000,
                mtime: 1000,
                size: 10,
                type: "file"
            });
        await expect(plugin.resolveActiveConflict(validItem)).resolves.toBe(
            false
        );
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Conflict target must be a file."
        );

        statMock
            .mockResolvedValueOnce({
                ctime: 1000,
                mtime: 1000,
                size: 10,
                type: "file"
            })
            .mockResolvedValueOnce({
                ctime: 1000,
                mtime: 1000,
                size: 0,
                type: "folder"
            });
        await expect(plugin.resolveActiveConflict(validItem)).resolves.toBe(
            false
        );
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Conflict target must be a file."
        );

        // 5. stat() throwing or returning non-finite/negative size fails closed
        statMock.mockRejectedValueOnce(new Error("EACCES"));
        await expect(plugin.resolveActiveConflict(validItem)).resolves.toBe(
            false
        );
        expect(warnSpy).toHaveBeenCalledWith(
            "Failed to read conflict files:",
            expect.any(Error)
        );
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Failed to read conflict files."
        );

        statMock
            .mockResolvedValueOnce({
                ctime: 1000,
                mtime: 1000,
                size: Number.NaN,
                type: "file"
            })
            .mockResolvedValueOnce({
                ctime: 1000,
                mtime: 1000,
                size: 10,
                type: "file"
            });
        await expect(plugin.resolveActiveConflict(validItem)).resolves.toBe(
            false
        );
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Failed to read conflict files."
        );

        statMock
            .mockResolvedValueOnce({
                ctime: 1000,
                mtime: 1000,
                size: 10,
                type: "file"
            })
            .mockResolvedValueOnce({
                ctime: 1000,
                mtime: 1000,
                size: -1,
                type: "file"
            });
        await expect(plugin.resolveActiveConflict(validItem)).resolves.toBe(
            false
        );
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Failed to read conflict files."
        );

        // 6. Stat-time >50 MB limit is refused without calling readBinary
        statMock
            .mockResolvedValueOnce({
                ctime: 1000,
                mtime: 1000,
                size: util.MAX_FILE_SIZE_BYTES + 1,
                type: "file"
            })
            .mockResolvedValueOnce({
                ctime: 1000,
                mtime: 1000,
                size: 10,
                type: "file"
            });
        await expect(plugin.resolveActiveConflict(validItem)).resolves.toBe(
            false
        );
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Conflict file exceeds the 50 MB resolution limit."
        );
        expect(readBinaryMock).not.toHaveBeenCalled();

        // 7. Post-read TOCTOU >50 MB limit is refused without opening modal
        statMock
            .mockResolvedValueOnce({
                ctime: 1000,
                mtime: 1000,
                size: 10,
                type: "file"
            })
            .mockResolvedValueOnce({
                ctime: 1000,
                mtime: 1000,
                size: 10,
                type: "file"
            });
        const fakeOversizedBuffer: ArrayBuffer = {
            byteLength: util.MAX_FILE_SIZE_BYTES + 1
        } as unknown as ArrayBuffer;
        readBinaryMock
            .mockResolvedValueOnce(fakeOversizedBuffer)
            .mockResolvedValueOnce(new TextEncoder().encode("ok").buffer);
        await expect(plugin.resolveActiveConflict(validItem)).resolves.toBe(
            false
        );
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Conflict file exceeds the 50 MB resolution limit."
        );
        expect(MockModal.instances.length).toBe(0);

        // 8. Concurrent resolveActiveConflict() refuses while first modal is open
        statMock
            .mockResolvedValueOnce({
                ctime: 1000,
                mtime: 1_760_000_000_000,
                size: 6,
                type: "file"
            })
            .mockResolvedValueOnce({
                ctime: 1000,
                mtime: 1_760_000_001_000,
                size: 5,
                type: "file"
            });
        readBinaryMock
            .mockResolvedValueOnce(new TextEncoder().encode("remote").buffer)
            .mockResolvedValueOnce(new TextEncoder().encode("local").buffer);
        const firstPromise: Promise<boolean> =
            plugin.resolveActiveConflict(validItem);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(1);
        });
        expect(plugin.isResolvingConflictState()).toBe(true);

        await expect(plugin.resolveActiveConflict(validItem)).resolves.toBe(
            false
        );
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Conflict resolution is already in progress."
        );

        // Cancel first modal cleanly
        MockSetting.instances[0]?.buttons[2]?.buttonEl.click();
        await expect(firstPromise).resolves.toBe(false);
        expect(plugin.isResolvingConflictState()).toBe(false);

        // 9. Refuses silently when unloaded
        plugin.onunload();
        notifySpy.mockClear();
        await expect(plugin.resolveActiveConflict(validItem)).resolves.toBe(
            false
        );
        expect(notifySpy).not.toHaveBeenCalled();
    });

    it("handles Keep original, Keep conflict copy, Save merged, Cancel, missing originalPath, native trash/fallbacks, write-before-trash errors, and preserves watcher propagation", async () => {
        const encoder: TextEncoder = new TextEncoder();
        const decoder: TextDecoder = new TextDecoder("utf-8");
        const toBuffer = (text: string): ArrayBuffer => {
            const bytes: Uint8Array = encoder.encode(text);
            const buf: ArrayBuffer = new ArrayBuffer(bytes.byteLength);
            new Uint8Array(buf).set(bytes);
            return buf;
        };

        const { app, plugin } = createTestPlugin();
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        const warnSpy = vi
            .spyOn(log, "warn")
            .mockImplementation((): void => undefined);

        const files: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>();
        const trashFileMock = vi.fn(async (file: TAbstractFile): Promise<void> => {
            files.delete(file.path);
        });
        const trashLocalMock = vi.fn(async (path: string): Promise<void> => {
            files.delete(path);
        });
        const removeMock = vi.fn(async (path: string): Promise<void> => {
            files.delete(path);
        });
        const statMock = vi.fn(
            async (
                path: string
            ): Promise<{
                ctime: number;
                mtime: number;
                size: number;
                type: "file" | "folder";
            } | null> => {
                const buf: ArrayBuffer | undefined = files.get(path);
                if (buf === undefined) {
                    return null;
                }
                return {
                    ctime: 1_760_000_000_000,
                    mtime: 1_760_000_005_000,
                    size: buf.byteLength,
                    type: "file"
                };
            }
        );
        const readBinaryMock = vi.fn(
            async (path: string): Promise<ArrayBuffer> => {
                const buf: ArrayBuffer | undefined = files.get(path);
                if (buf === undefined) {
                    throw new Error(`ENOENT: ${path}`);
                }
                return buf;
            }
        );
        const writeBinaryMock = vi.fn(
            async (path: string, data: ArrayBuffer): Promise<void> => {
                files.set(path, data);
            }
        );
        const existsMock = vi.fn(
            async (path: string): Promise<boolean> => files.has(path)
        );

        let indexedAbstractFile: TAbstractFile | null = null;
        const getAbstractFileByPathMock = vi.fn(
            (_path: string): TAbstractFile | null => indexedAbstractFile
        );
        Object.assign(app.vault.adapter, {
            exists: existsMock,
            readBinary: readBinaryMock,
            remove: removeMock,
            stat: statMock,
            trashLocal: trashLocalMock,
            writeBinary: writeBinaryMock
        });
        Object.assign(app.vault, {
            getAbstractFileByPath: getAbstractFileByPathMock
        });
        Object.assign(app, {
            fileManager: {
                trashFile: trashFileMock
            } as unknown as FileManager
        });

        const suppressSpy = vi.fn();
        (
            plugin as unknown as {
                realtimeWatcher: { suppressLocalMutation: (path: string) => void };
            }
        ).realtimeWatcher = {
            suppressLocalMutation: suppressSpy
        };

        const item: ActiveConflictItem = {
            conflictPath: "Notes/Daily.conflict-20261213-100000.md",
            mtime: 1_760_000_005_000,
            originalPath: "Notes/Daily.md",
            size: 14,
            timestampUtc: "20261213-100000"
        };

        // 1. Keep original: trashes indexed conflict copy via fileManager.trashFile without touching original or suppressing watcher
        files.set(item.originalPath, toBuffer("original text"));
        files.set(item.conflictPath, toBuffer("conflict text"));
        const indexedConflictFile: MockTFile = new MockTFile();
        indexedConflictFile.path = item.conflictPath;
        indexedAbstractFile = indexedConflictFile as unknown as TAbstractFile;

        const keepOriginalPromise: Promise<boolean> =
            plugin.resolveActiveConflict(item);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(1);
        });
        expect(
            MockSetting.instances[0]?.buttons.map((b) => b.buttonEl.textContent)
        ).toEqual([
            "Keep original",
            "Keep conflict copy",
            "Cancel",
            "Save merged"
        ]);
        MockSetting.instances[0]?.buttons[0]?.buttonEl.click();
        await expect(keepOriginalPromise).resolves.toBe(true);
        expect(trashFileMock).toHaveBeenCalledTimes(1);
        expect(trashFileMock).toHaveBeenCalledWith(indexedConflictFile);
        expect(trashLocalMock).not.toHaveBeenCalled();
        expect(removeMock).not.toHaveBeenCalled();
        expect(writeBinaryMock).not.toHaveBeenCalled();
        expect(decoder.decode(files.get(item.originalPath))).toBe(
            "original text"
        );
        expect(files.has(item.conflictPath)).toBe(false);
        expect(suppressSpy).not.toHaveBeenCalled();
        expect(notifySpy).toHaveBeenLastCalledWith("Conflict resolved.");

        // 2. Keep conflict copy (unindexed -> falls back to adapter.trashLocal)
        files.set(item.originalPath, toBuffer("original text"));
        files.set(item.conflictPath, toBuffer("conflict text"));
        indexedAbstractFile = null;
        trashFileMock.mockClear();
        trashLocalMock.mockClear();
        writeBinaryMock.mockClear();

        const keepCopyPromise: Promise<boolean> =
            plugin.resolveActiveConflict(item);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(2);
        });
        MockSetting.instances[1]?.buttons[1]?.buttonEl.click();
        await expect(keepCopyPromise).resolves.toBe(true);
        expect(writeBinaryMock).toHaveBeenCalledTimes(1);
        expect(decoder.decode(files.get(item.originalPath))).toBe(
            "conflict text"
        );
        expect(trashFileMock).not.toHaveBeenCalled();
        expect(trashLocalMock).toHaveBeenCalledWith(item.conflictPath);
        expect(files.has(item.conflictPath)).toBe(false);
        expect(suppressSpy).not.toHaveBeenCalled();

        // 3. Save merged (adapter without trashLocal -> falls back to adapter.remove)
        files.set(item.originalPath, toBuffer("line A\norig\n"));
        files.set(item.conflictPath, toBuffer("line A\ncopy\n"));
        (app.vault.adapter as { trashLocal?: unknown }).trashLocal = undefined;
        removeMock.mockClear();

        const mergePromise: Promise<boolean> =
            plugin.resolveActiveConflict(item);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(3);
        });
        const editorEl: HTMLTextAreaElement | null =
            MockModal.instances[2]?.contentEl.querySelector(
                "textarea.vaultdav-conflict-editor"
            ) ?? null;
        expect(editorEl).not.toBeNull();
        if (editorEl !== null) {
            editorEl.value = "line A\nmerged cleanly\n";
        }
        MockSetting.instances[2]?.buttons[3]?.buttonEl.click();
        await expect(mergePromise).resolves.toBe(true);
        expect(decoder.decode(files.get(item.originalPath))).toBe(
            "line A\nmerged cleanly\n"
        );
        expect(removeMock).toHaveBeenCalledWith(item.conflictPath);
        expect(files.has(item.conflictPath)).toBe(false);
        expect(suppressSpy).not.toHaveBeenCalled();

        // Restore trashLocal for remaining sub-cases
        (app.vault.adapter as { trashLocal?: unknown }).trashLocal =
            trashLocalMock;

        // 4. Cancel performs zero mutations
        files.set(item.originalPath, toBuffer("keep untouched"));
        files.set(item.conflictPath, toBuffer("copy untouched"));
        writeBinaryMock.mockClear();
        trashLocalMock.mockClear();
        removeMock.mockClear();
        const cancelPromise: Promise<boolean> =
            plugin.resolveActiveConflict(item);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(4);
        });
        MockSetting.instances[3]?.buttons[2]?.buttonEl.click();
        await expect(cancelPromise).resolves.toBe(false);
        expect(writeBinaryMock).not.toHaveBeenCalled();
        expect(trashLocalMock).not.toHaveBeenCalled();
        expect(removeMock).not.toHaveBeenCalled();
        expect(files.has(item.conflictPath)).toBe(true);

        // 5. Missing originalPath renders "Original file (missing)" + "Delete conflict copy", supports both deleting orphan and promoting copy
        files.delete(item.originalPath);
        files.set(item.conflictPath, toBuffer("orphan copy content"));
        const deleteOrphanPromise: Promise<boolean> =
            plugin.resolveActiveConflict(item);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(5);
        });
        const missingCardLabels: string[] = Array.from(
            MockModal.instances[4]?.contentEl.querySelectorAll(
                ".vaultdav-conflict-meta-label"
            ) ?? []
        ).map((el: Element): string => el.textContent ?? "");
        expect(missingCardLabels).toEqual([
            "Original file (missing)",
            "Conflict copy"
        ]);
        expect(
            MockSetting.instances[4]?.buttons.map((b) => b.buttonEl.textContent)
        ).toEqual([
            "Delete conflict copy",
            "Keep conflict copy",
            "Cancel",
            "Save merged"
        ]);
        MockSetting.instances[4]?.buttons[0]?.buttonEl.click();
        await expect(deleteOrphanPromise).resolves.toBe(true);
        expect(files.has(item.originalPath)).toBe(false);
        expect(files.has(item.conflictPath)).toBe(false);

        files.set(item.conflictPath, toBuffer("promoted orphan content"));
        const promoteOrphanPromise: Promise<boolean> =
            plugin.resolveActiveConflict(item);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(6);
        });
        MockSetting.instances[5]?.buttons[1]?.buttonEl.click();
        await expect(promoteOrphanPromise).resolves.toBe(true);
        expect(decoder.decode(files.get(item.originalPath))).toBe(
            "promoted orphan content"
        );
        expect(files.has(item.conflictPath)).toBe(false);

        // 6. Write failure never deletes conflict copy (write-before-trash isolation)
        files.set(item.originalPath, toBuffer("before write fail"));
        files.set(item.conflictPath, toBuffer("precious copy"));
        writeBinaryMock.mockRejectedValueOnce(new Error("ENOSPC"));
        trashLocalMock.mockClear();
        const writeFailPromise: Promise<boolean> =
            plugin.resolveActiveConflict(item);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(7);
        });
        MockSetting.instances[6]?.buttons[1]?.buttonEl.click();
        await expect(writeFailPromise).resolves.toBe(false);
        expect(trashLocalMock).not.toHaveBeenCalled();
        expect(files.has(item.conflictPath)).toBe(true);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Failed to apply conflict resolution."
        );
        expect(warnSpy).toHaveBeenCalled();

        // 7. fileManager.trashFile() error fails closed without falling back to adapter deletion, and reports distinct partial-success message after write
        files.set(item.originalPath, toBuffer("old original"));
        files.set(item.conflictPath, toBuffer("new from copy"));
        indexedAbstractFile = indexedConflictFile as unknown as TAbstractFile;
        trashFileMock.mockRejectedValueOnce(new Error("OS trash failed"));
        trashLocalMock.mockClear();
        removeMock.mockClear();
        const trashFailAfterWritePromise: Promise<boolean> =
            plugin.resolveActiveConflict(item);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(8);
        });
        MockSetting.instances[7]?.buttons[1]?.buttonEl.click();
        await expect(trashFailAfterWritePromise).resolves.toBe(false);
        expect(decoder.decode(files.get(item.originalPath))).toBe(
            "new from copy"
        );
        expect(trashLocalMock).not.toHaveBeenCalled();
        expect(removeMock).not.toHaveBeenCalled();
        expect(files.has(item.conflictPath)).toBe(true);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Updated original file, but could not remove the conflict copy."
        );

        // 8. fileManager.trashFile() rejects TFolder fail-closed on keep_local without adapter fallback
        const folderAbstract: MockTFolder = new MockTFolder();
        folderAbstract.path = item.conflictPath;
        indexedAbstractFile = folderAbstract as unknown as TAbstractFile;
        trashLocalMock.mockClear();
        const folderTrashPromise: Promise<boolean> =
            plugin.resolveActiveConflict(item);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(9);
        });
        MockSetting.instances[8]?.buttons[0]?.buttonEl.click();
        await expect(folderTrashPromise).resolves.toBe(false);
        expect(trashLocalMock).not.toHaveBeenCalled();
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Failed to apply conflict resolution."
        );

        // 9. TOCTOU: originalPath turning into a folder before writeBinary fails closed without trashing conflict copy
        files.set(item.originalPath, toBuffer("orig before folder swap"));
        files.set(item.conflictPath, toBuffer("keep safe copy"));
        indexedAbstractFile = null;
        trashLocalMock.mockClear();
        writeBinaryMock.mockClear();
        const folderSwapPromise: Promise<boolean> =
            plugin.resolveActiveConflict(item);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(10);
        });
        statMock.mockResolvedValueOnce({
            ctime: 1000,
            mtime: 2000,
            size: 0,
            type: "folder"
        });
        MockSetting.instances[9]?.buttons[1]?.buttonEl.click();
        await expect(folderSwapPromise).resolves.toBe(false);
        expect(writeBinaryMock).not.toHaveBeenCalled();
        expect(trashLocalMock).not.toHaveBeenCalled();
        expect(files.has(item.conflictPath)).toBe(true);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Failed to apply conflict resolution."
        );

        // 10. Mismatched TFile path from getAbstractFileByPath fails closed without falling back to adapter deletion
        files.set(item.originalPath, toBuffer("orig"));
        files.set(item.conflictPath, toBuffer("copy"));
        const wrongFile: MockTFile = new MockTFile();
        wrongFile.path = "Notes/WrongFile.md";
        indexedAbstractFile = wrongFile as unknown as TAbstractFile;
        trashFileMock.mockClear();
        trashLocalMock.mockClear();
        removeMock.mockClear();
        const wrongIndexedPromise: Promise<boolean> =
            plugin.resolveActiveConflict(item);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(11);
        });
        MockSetting.instances[10]?.buttons[0]?.buttonEl.click();
        await expect(wrongIndexedPromise).resolves.toBe(false);
        expect(trashFileMock).not.toHaveBeenCalled();
        expect(trashLocalMock).not.toHaveBeenCalled();
        expect(removeMock).not.toHaveBeenCalled();
        expect(files.has(item.conflictPath)).toBe(true);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Failed to apply conflict resolution."
        );
    });

    it("enforces mutual exclusion between conflict resolution and sync triggers, and aborts open resolution modals on onunload() with zero mutations", async () => {
        const { app, plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
        plugin.settings = createConfiguredSettings({
            enableRealtimeSync: true
        });
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        const debugSpy = vi
            .spyOn(log, "debug")
            .mockImplementation((): void => undefined);
        const runSyncSpy = vi.spyOn(SyncEngine.prototype, "runSync");
        const targetedSyncSpy = vi.spyOn(
            SyncEngine.prototype,
            "runTargetedSync"
        );

        const writeBinaryMock = vi.fn().mockResolvedValue(undefined);
        const removeMock = vi.fn().mockResolvedValue(undefined);
        const readBinaryMock = vi
            .fn()
            .mockResolvedValue(new TextEncoder().encode("content").buffer);
        const statMock = vi.fn().mockResolvedValue({
            ctime: 1000,
            mtime: 2000,
            size: 7,
            type: "file"
        });
        Object.assign(app.vault.adapter, {
            exists: vi.fn().mockResolvedValue(true),
            readBinary: readBinaryMock,
            remove: removeMock,
            stat: statMock,
            writeBinary: writeBinaryMock
        });

        const item: ActiveConflictItem = {
            conflictPath: "Notes/A.conflict-20261213-100000.md",
            mtime: 2000,
            originalPath: "Notes/A.md",
            size: 7,
            timestampUtc: "20261213-100000"
        };

        const resolvePromise: Promise<boolean> =
            plugin.resolveActiveConflict(item);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(1);
        });
        expect(plugin.isResolvingConflictState()).toBe(true);

        // 1. Manual sync notifies and refuses
        await expect(plugin.triggerSync("manual")).resolves.toBeNull();
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Finish resolving conflicts before syncing."
        );
        expect(runSyncSpy).not.toHaveBeenCalled();

        // 2. Auto sync skips quietly with log.debug
        notifySpy.mockClear();
        await expect(plugin.triggerSync("auto")).resolves.toBeNull();
        expect(notifySpy).not.toHaveBeenCalled();
        expect(debugSpy).toHaveBeenCalledWith(
            "Skipping auto-sync: conflict resolution is in progress."
        );
        expect(runSyncSpy).not.toHaveBeenCalled();

        // 3. Targeted sync skips quietly
        await expect(
            plugin.triggerTargetedSync([
                {
                    isDirectory: false,
                    path: "Notes/A.md",
                    timestamp: 3000,
                    type: "modify"
                }
            ])
        ).resolves.toBeNull();
        expect(targetedSyncSpy).not.toHaveBeenCalled();

        // 4. Post-eligibility re-check prevents auto and targeted sync from starting if conflict resolution begins while eligibility probe is pending
        MockSetting.instances[0]?.buttons[2]?.buttonEl.click();
        await expect(resolvePromise).resolves.toBe(false);
        expect(plugin.isResolvingConflictState()).toBe(false);

        plugin.settings.pauseAutoSyncOnLowBattery = true;
        vi.spyOn(util, "checkAutoSyncEligibilitySync").mockReturnValue(null);
        const probeDeferred: {
            resolve:
                | ((value: { allowed: boolean; reason: string }) => void)
                | null;
        } = { resolve: null };
        vi.spyOn(util, "checkAutoSyncEligibility").mockImplementationOnce(
            () =>
                new Promise<{ allowed: boolean; reason: string }>((resolve) => {
                    probeDeferred.resolve = resolve;
                })
        );
        const pendingAutoSync: Promise<SyncResult | null> =
            plugin.triggerSync("auto");
        const secondResolvePromise: Promise<boolean> =
            plugin.resolveActiveConflict(item);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(2);
        });
        probeDeferred.resolve?.({ allowed: true, reason: "" });
        await expect(pendingAutoSync).resolves.toBeNull();
        expect(runSyncSpy).not.toHaveBeenCalled();

        // 5. onunload() aborts the open modal immediately with zero mutations
        plugin.onunload();
        await expect(secondResolvePromise).resolves.toBe(false);
        expect(plugin.isResolvingConflictState()).toBe(false);
        expect(MockModal.instances[1]?.isOpen).toBe(false);
        expect(writeBinaryMock).not.toHaveBeenCalled();
        expect(removeMock).not.toHaveBeenCalled();
    });

    it("resolves active conflicts sequentially via resolveActiveConflicts(), handles zero conflicts, skips vanished items, and stops immediately on cancel or unload", async () => {
        const encoder: TextEncoder = new TextEncoder();
        const toBuffer = (text: string): ArrayBuffer => {
            const bytes: Uint8Array = encoder.encode(text);
            const buf: ArrayBuffer = new ArrayBuffer(bytes.byteLength);
            new Uint8Array(buf).set(bytes);
            return buf;
        };

        const { app, plugin } = createTestPlugin();
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        const refreshViewsSpy = vi.spyOn(plugin, "refreshSyncLogViews");

        const files: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>();
        const vaultFiles: MockTFile[] = [];
        Object.assign(app.vault, {
            getFiles: () => vaultFiles
        });
        Object.assign(app.vault.adapter, {
            exists: vi.fn(async (path: string): Promise<boolean> =>
                files.has(path)
            ),
            readBinary: vi.fn(async (path: string): Promise<ArrayBuffer> => {
                const buf: ArrayBuffer | undefined = files.get(path);
                if (buf === undefined) {
                    throw new Error(`ENOENT: ${path}`);
                }
                return buf;
            }),
            remove: vi.fn(async (path: string): Promise<void> => {
                files.delete(path);
            }),
            stat: vi.fn(async (path: string) => {
                const buf: ArrayBuffer | undefined = files.get(path);
                if (buf === undefined) {
                    return null;
                }
                return {
                    ctime: 1000,
                    mtime: 2000,
                    size: buf.byteLength,
                    type: "file" as const
                };
            }),
            writeBinary: vi.fn(
                async (path: string, data: ArrayBuffer): Promise<void> => {
                    files.set(path, data);
                }
            )
        });

        // 1. Zero active conflicts notifies cleanly
        await plugin.resolveActiveConflicts();
        expect(notifySpy).toHaveBeenLastCalledWith(
            "No active conflict copies found."
        );
        expect(MockModal.instances.length).toBe(0);

        // 2. Multiple conflicts: newest resolves, vanished second item is skipped, third resolves -> continuous lock + summary notice
        const makeConflictFile = (path: string, mtime: number): MockTFile => {
            const file: MockTFile = new MockTFile();
            file.path = path;
            file.stat = { ctime: mtime, mtime, size: 10 };
            return file;
        };
        const newestConflict: string =
            "Notes/First.conflict-20261213-120000.md";
        const vanishedConflict: string =
            "Notes/Vanished.conflict-20261213-110000.md";
        const oldestConflict: string =
            "Notes/Third.conflict-20261213-100000.md";
        vaultFiles.push(
            makeConflictFile(oldestConflict, 1_000),
            makeConflictFile(newestConflict, 3_000),
            makeConflictFile(vanishedConflict, 2_000)
        );
        files.set("Notes/First.md", toBuffer("first orig"));
        files.set(newestConflict, toBuffer("first copy"));
        // vanishedConflict intentionally absent from files map
        files.set("Notes/Third.md", toBuffer("third orig"));
        files.set(oldestConflict, toBuffer("third copy"));

        refreshViewsSpy.mockClear();
        const batchPromise: Promise<void> = plugin.resolveActiveConflicts();
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(1);
        });
        expect(plugin.isResolvingConflictState()).toBe(true);
        expect(
            MockModal.instances[0]?.contentEl.querySelector(
                ".vaultdav-conflict-path"
            )?.textContent
        ).toBe("Notes/First.md");
        // Resolve first -> Keep original
        MockSetting.instances[0]?.buttons[0]?.buttonEl.click();

        // Vanished second is skipped automatically -> third modal opens immediately while lock stays true
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(2);
        });
        expect(plugin.isResolvingConflictState()).toBe(true);
        expect(
            MockModal.instances[1]?.contentEl.querySelector(
                ".vaultdav-conflict-path"
            )?.textContent
        ).toBe("Notes/Third.md");
        MockSetting.instances[1]?.buttons[1]?.buttonEl.click();

        await batchPromise;
        expect(plugin.isResolvingConflictState()).toBe(false);
        expect(files.has(newestConflict)).toBe(false);
        expect(files.has(oldestConflict)).toBe(false);
        expect(refreshViewsSpy).toHaveBeenCalledTimes(2);
        expect(refreshViewsSpy).toHaveBeenNthCalledWith(1, true);
        expect(refreshViewsSpy).toHaveBeenNthCalledWith(2, false);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Resolved 2 conflict copies."
        );

        // 3. Batch stops immediately on cancel after resolving 1 item (singular summary notice)
        files.set("Notes/First.md", toBuffer("first orig"));
        files.set(newestConflict, toBuffer("first copy"));
        files.set("Notes/Third.md", toBuffer("third orig"));
        files.set(oldestConflict, toBuffer("third copy"));
        vaultFiles.length = 0;
        vaultFiles.push(
            makeConflictFile(newestConflict, 3_000),
            makeConflictFile(oldestConflict, 1_000)
        );
        notifySpy.mockClear();

        const cancelMidBatchPromise: Promise<void> =
            plugin.resolveActiveConflicts();
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(3);
        });
        // Resolve first
        MockSetting.instances[2]?.buttons[0]?.buttonEl.click();
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(4);
        });
        // Cancel second
        MockSetting.instances[3]?.buttons[2]?.buttonEl.click();
        await cancelMidBatchPromise;
        expect(files.has(newestConflict)).toBe(false);
        expect(files.has(oldestConflict)).toBe(true);
        expect(notifySpy).toHaveBeenLastCalledWith("Resolved 1 conflict copy.");

        // 4. Guards while syncing, concurrent batch, and onunload() mid-batch (no post-unload mutations or summary notice)
        plugin.isSyncing = true;
        await plugin.resolveActiveConflicts();
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Wait for synchronization to finish before resolving conflicts."
        );
        plugin.isSyncing = false;

        files.set("Notes/First.md", toBuffer("first orig"));
        files.set(newestConflict, toBuffer("first copy"));
        files.set("Notes/Third.md", toBuffer("third orig"));
        files.set(oldestConflict, toBuffer("third copy"));
        notifySpy.mockClear();

        const unloadMidBatchPromise: Promise<void> =
            plugin.resolveActiveConflicts();
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(5);
        });
        await plugin.resolveActiveConflicts();
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Conflict resolution is already in progress."
        );
        // Resolve first, then unload while second modal is open
        MockSetting.instances[4]?.buttons[0]?.buttonEl.click();
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(6);
        });
        notifySpy.mockClear();
        plugin.onunload();
        await unloadMidBatchPromise;
        expect(plugin.isResolvingConflictState()).toBe(false);
        expect(files.has(newestConflict)).toBe(false);
        expect(files.has(oldestConflict)).toBe(true);
        expect(notifySpy).not.toHaveBeenCalled();
    });

    it("prevents stale unload-then-reload conflict resolution sessions from clobbering active locks, refreshing views, or emitting notices", async () => {
        const encoder: TextEncoder = new TextEncoder();
        const toBuffer = (text: string): ArrayBuffer => {
            const bytes: Uint8Array = encoder.encode(text);
            const buf: ArrayBuffer = new ArrayBuffer(bytes.byteLength);
            new Uint8Array(buf).set(bytes);
            return buf;
        };

        const { app, plugin } = createTestPlugin();
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        const refreshViewsSpy = vi.spyOn(plugin, "refreshSyncLogViews");
        vi.spyOn(plugin, "loadSettings").mockResolvedValue(undefined);

        const files: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>();
        const vaultFiles: MockTFile[] = [];
        Object.assign(app.vault, {
            getFiles: () => vaultFiles
        });
        Object.assign(app.vault.adapter, {
            exists: vi.fn(async (path: string): Promise<boolean> =>
                files.has(path)
            ),
            readBinary: vi.fn(async (path: string): Promise<ArrayBuffer> => {
                const buf: ArrayBuffer | undefined = files.get(path);
                if (buf === undefined) {
                    throw new Error(`ENOENT: ${path}`);
                }
                return buf;
            }),
            remove: vi.fn(async (path: string): Promise<void> => {
                files.delete(path);
            }),
            stat: vi.fn(async (path: string) => {
                const buf: ArrayBuffer | undefined = files.get(path);
                if (buf === undefined) {
                    return null;
                }
                return {
                    ctime: 1000,
                    mtime: 2000,
                    size: buf.byteLength,
                    type: "file" as const
                };
            }),
            writeBinary: vi.fn(
                async (path: string, data: ArrayBuffer): Promise<void> => {
                    files.set(path, data);
                }
            )
        });

        const item: ActiveConflictItem = {
            conflictPath: "Notes/Reload.conflict-20261213-100000.md",
            mtime: 2000,
            originalPath: "Notes/Reload.md",
            size: 10,
            timestampUtc: "20261213-100000"
        };
        files.set(item.originalPath, toBuffer("orig"));
        files.set(item.conflictPath, toBuffer("copy"));

        // 1. Single-item resolveActiveConflict(): unload + immediate reload + new session before stale finally flushes
        const staleSinglePromise: Promise<boolean> =
            plugin.resolveActiveConflict(item);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(1);
        });
        plugin.onunload();
        const reloadPromise1: Promise<void> = plugin.onload();
        const freshSinglePromise: Promise<boolean> =
            plugin.resolveActiveConflict(item);
        refreshViewsSpy.mockClear();

        await expect(staleSinglePromise).resolves.toBe(false);
        expect(plugin.isResolvingConflictState()).toBe(true);
        expect(refreshViewsSpy).not.toHaveBeenCalled();

        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(2);
        });
        MockSetting.instances[1]?.buttons[2]?.buttonEl.click();
        await expect(freshSinglePromise).resolves.toBe(false);
        await reloadPromise1;
        expect(plugin.isResolvingConflictState()).toBe(false);

        // 2. Batch resolveActiveConflicts(): resolve first item, then unload + immediate reload before stale finally flushes
        const firstConflict: string = "Notes/One.conflict-20261213-120000.md";
        const secondConflict: string = "Notes/Two.conflict-20261213-110000.md";
        const makeConflictFile = (path: string, mtime: number): MockTFile => {
            const file: MockTFile = new MockTFile();
            file.path = path;
            file.stat = { ctime: mtime, mtime, size: 10 };
            return file;
        };
        vaultFiles.push(
            makeConflictFile(firstConflict, 3_000),
            makeConflictFile(secondConflict, 2_000)
        );
        files.set("Notes/One.md", toBuffer("one orig"));
        files.set(firstConflict, toBuffer("one copy"));
        files.set("Notes/Two.md", toBuffer("two orig"));
        files.set(secondConflict, toBuffer("two copy"));

        const staleBatchPromise: Promise<void> =
            plugin.resolveActiveConflicts();
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(3);
        });
        // Resolve first item so resolvedCount becomes 1
        MockSetting.instances[2]?.buttons[0]?.buttonEl.click();
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(4);
        });

        notifySpy.mockClear();
        plugin.onunload();
        const reloadPromise2: Promise<void> = plugin.onload();
        const freshAfterBatchPromise: Promise<boolean> =
            plugin.resolveActiveConflict(item);
        refreshViewsSpy.mockClear();

        await staleBatchPromise;
        expect(plugin.isResolvingConflictState()).toBe(true);
        expect(refreshViewsSpy).not.toHaveBeenCalled();
        expect(notifySpy).not.toHaveBeenCalled();

        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(5);
        });
        MockSetting.instances[4]?.buttons[2]?.buttonEl.click();
        await expect(freshAfterBatchPromise).resolves.toBe(false);
        await reloadPromise2;
        plugin.onunload();
    });

    it("covers targeted-sync post-eligibility exclusion, missing-original merge, binary resolution, unindexed trash TOCTOU/vanished copy, and batch error/missing-getFiles resilience", async () => {
        const encoder: TextEncoder = new TextEncoder();
        const decoder: TextDecoder = new TextDecoder("utf-8");
        const toBuffer = (text: string): ArrayBuffer => {
            const bytes: Uint8Array = encoder.encode(text);
            const buf: ArrayBuffer = new ArrayBuffer(bytes.byteLength);
            new Uint8Array(buf).set(bytes);
            return buf;
        };

        const { app, plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
        plugin.settings = createConfiguredSettings({
            enableRealtimeSync: true,
            pauseAutoSyncOnLowBattery: true
        });
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        const warnSpy = vi
            .spyOn(log, "warn")
            .mockImplementation((): void => undefined);
        const targetedSyncSpy = vi.spyOn(
            SyncEngine.prototype,
            "runTargetedSync"
        );

        const files: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>();
        const statMock = vi.fn(
            async (
                path: string
            ): Promise<{
                ctime: number;
                mtime: number;
                size: number;
                type: "file" | "folder";
            } | null> => {
                const buf: ArrayBuffer | undefined = files.get(path);
                if (buf === undefined) {
                    return null;
                }
                return {
                    ctime: 1000,
                    mtime: 2000,
                    size: buf.byteLength,
                    type: "file"
                };
            }
        );
        const existsMock = vi.fn(
            async (path: string): Promise<boolean> => files.has(path)
        );
        const readBinaryMock = vi.fn(
            async (path: string): Promise<ArrayBuffer> => {
                const buf: ArrayBuffer | undefined = files.get(path);
                if (buf === undefined) {
                    throw new Error(`ENOENT: ${path}`);
                }
                return buf;
            }
        );
        const writeBinaryMock = vi.fn(
            async (path: string, data: ArrayBuffer): Promise<void> => {
                files.set(path, data);
            }
        );
        const trashLocalMock = vi.fn(async (path: string): Promise<void> => {
            files.delete(path);
        });
        Object.assign(app.vault.adapter, {
            exists: existsMock,
            readBinary: readBinaryMock,
            remove: vi.fn(async (path: string): Promise<void> => {
                files.delete(path);
            }),
            stat: statMock,
            trashLocal: trashLocalMock,
            writeBinary: writeBinaryMock
        });

        const textItem: ActiveConflictItem = {
            conflictPath: "Notes/Orphan.conflict-20261213-100000.md",
            mtime: 2000,
            originalPath: "Notes/Orphan.md",
            size: 16,
            timestampUtc: "20261213-100000"
        };

        // 1. Missing originalPath promoted via "Save merged" writes edited content and trashes conflict copy
        files.set(textItem.conflictPath, toBuffer("draft from copy\n"));
        const mergeOrphanPromise: Promise<boolean> =
            plugin.resolveActiveConflict(textItem);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(1);
        });
        const orphanEditor: HTMLTextAreaElement | null =
            MockModal.instances[0]?.contentEl.querySelector(
                "textarea.vaultdav-conflict-editor"
            ) ?? null;
        expect(orphanEditor).not.toBeNull();
        if (orphanEditor !== null) {
            orphanEditor.value = "merged orphan note\n";
        }
        MockSetting.instances[0]?.buttons[3]?.buttonEl.click();
        await expect(mergeOrphanPromise).resolves.toBe(true);
        expect(decoder.decode(files.get(textItem.originalPath))).toBe(
            "merged orphan note\n"
        );
        expect(files.has(textItem.conflictPath)).toBe(false);

        // 2. Binary conflict file hides "Save merged" and preserves exact raw bytes on "Keep conflict copy"
        const binaryItem: ActiveConflictItem = {
            conflictPath: "Assets/Logo.conflict-20261213-100000.png",
            mtime: 2000,
            originalPath: "Assets/Logo.png",
            size: 8,
            timestampUtc: "20261213-100000"
        };
        const origPngBytes: Uint8Array = new Uint8Array([
            0x89, 0x50, 0x4e, 0x47, 0x00, 0x01
        ]);
        const copyPngBytes: Uint8Array = new Uint8Array([
            0x89, 0x50, 0x4e, 0x47, 0x00, 0x02, 0xff, 0xfe
        ]);
        files.set(binaryItem.originalPath, origPngBytes.slice().buffer);
        files.set(binaryItem.conflictPath, copyPngBytes.slice().buffer);
        const binaryPromise: Promise<boolean> =
            plugin.resolveActiveConflict(binaryItem);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(2);
        });
        expect(
            MockSetting.instances[1]?.buttons.map((b) => b.buttonEl.textContent)
        ).toEqual(["Keep original", "Keep conflict copy", "Cancel"]);
        MockSetting.instances[1]?.buttons[1]?.buttonEl.click();
        await expect(binaryPromise).resolves.toBe(true);
        expect(
            Array.from(
                new Uint8Array(files.get(binaryItem.originalPath) ?? new ArrayBuffer(0))
            )
        ).toEqual(Array.from(copyPngBytes));
        expect(files.has(binaryItem.conflictPath)).toBe(false);

        // 3. Unindexed trash TOCTOU: conflictPath turns into a folder at stat time -> fail closed without trashLocal
        files.set(textItem.originalPath, toBuffer("orig"));
        files.set(textItem.conflictPath, toBuffer("copy"));
        trashLocalMock.mockClear();
        const folderOnTrashPromise: Promise<boolean> =
            plugin.resolveActiveConflict(textItem);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(3);
        });
        const defaultStatImpl = statMock.getMockImplementation();
        statMock.mockImplementation(async (path: string) => {
            if (path === textItem.conflictPath) {
                return {
                    ctime: 1000,
                    mtime: 2000,
                    size: 0,
                    type: "folder"
                };
            }
            return defaultStatImpl !== undefined
                ? await defaultStatImpl(path)
                : null;
        });
        MockSetting.instances[2]?.buttons[0]?.buttonEl.click();
        await expect(folderOnTrashPromise).resolves.toBe(false);
        if (defaultStatImpl !== undefined) {
            statMock.mockImplementation(defaultStatImpl);
        }
        expect(trashLocalMock).not.toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalled();
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Failed to apply conflict resolution."
        );

        // 4. Conflict copy already vanished before trash (exists === false) completes cleanly without calling trashLocal
        files.set(textItem.originalPath, toBuffer("orig"));
        files.set(textItem.conflictPath, toBuffer("copy"));
        trashLocalMock.mockClear();
        const vanishedBeforeTrashPromise: Promise<boolean> =
            plugin.resolveActiveConflict(textItem);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(4);
        });
        files.delete(textItem.conflictPath);
        MockSetting.instances[3]?.buttons[0]?.buttonEl.click();
        await expect(vanishedBeforeTrashPromise).resolves.toBe(true);
        expect(trashLocalMock).not.toHaveBeenCalled();
        expect(notifySpy).toHaveBeenLastCalledWith("Conflict resolved.");

        // 5. Post-eligibility mutual exclusion for triggerTargetedSync() when conflict resolution begins during pending probe
        files.set(textItem.originalPath, toBuffer("orig"));
        files.set(textItem.conflictPath, toBuffer("copy"));
        vi.spyOn(util, "checkAutoSyncEligibilitySync").mockReturnValue(null);
        const targetedProbe: {
            resolve:
                | ((value: { allowed: boolean; reason: string }) => void)
                | null;
        } = { resolve: null };
        vi.spyOn(util, "checkAutoSyncEligibility").mockImplementationOnce(
            () =>
                new Promise<{ allowed: boolean; reason: string }>((resolve) => {
                    targetedProbe.resolve = resolve;
                })
        );
        const pendingTargetedSync: Promise<SyncResult | null> =
            plugin.triggerTargetedSync([
                {
                    isDirectory: false,
                    path: "Notes/Orphan.md",
                    timestamp: 3000,
                    type: "modify"
                }
            ]);
        const overlapResolvePromise: Promise<boolean> =
            plugin.resolveActiveConflict(textItem);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(5);
        });
        targetedProbe.resolve?.({ allowed: true, reason: "" });
        await expect(pendingTargetedSync).resolves.toBeNull();
        expect(targetedSyncSpy).not.toHaveBeenCalled();
        MockSetting.instances[4]?.buttons[2]?.buttonEl.click();
        await expect(overlapResolvePromise).resolves.toBe(false);

        // 6. resolveActiveConflicts() degrades cleanly when vault.getFiles is missing and continues past errored items mid-batch
        const originalGetFiles = app.vault.getFiles;
        (app.vault as { getFiles?: unknown }).getFiles = undefined;
        await plugin.resolveActiveConflicts();
        expect(notifySpy).toHaveBeenLastCalledWith(
            "No active conflict copies found."
        );

        const makeConflictFile = (path: string, mtime: number): MockTFile => {
            const file: MockTFile = new MockTFile();
            file.path = path;
            file.stat = { ctime: mtime, mtime, size: 10 };
            return file;
        };
        const erroredConflict: string = "Notes/Bad.conflict-20261213-120000.md";
        const goodConflict: string = "Notes/Good.conflict-20261213-110000.md";
        Object.assign(app.vault, {
            getFiles: () => [
                makeConflictFile(erroredConflict, 3_000),
                makeConflictFile(goodConflict, 2_000)
            ]
        });
        files.set("Notes/Good.md", toBuffer("good orig"));
        files.set(goodConflict, toBuffer("good copy"));
        statMock.mockRejectedValueOnce(new Error("EIO on first item"));
        const resilientBatchPromise: Promise<void> =
            plugin.resolveActiveConflicts();
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(6);
        });
        expect(
            MockModal.instances[5]?.contentEl.querySelector(
                ".vaultdav-conflict-path"
            )?.textContent
        ).toBe("Notes/Good.md");
        MockSetting.instances[5]?.buttons[0]?.buttonEl.click();
        await resilientBatchPromise;
        expect(files.has(goodConflict)).toBe(false);
        expect(notifySpy).toHaveBeenLastCalledWith("Resolved 1 conflict copy.");

        Object.assign(app.vault, { getFiles: originalGetFiles });
    });

    it("prevents unload-then-reload stale sync races from clobbering newer session locks, status bar, history, or notices in triggerSync() and triggerTargetedSync()", async () => {
        const createResult = (): SyncResult => ({
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 0,
            errors: [],
            events: [],
            summary: createEmptyRunSummary(),
            timestamp: 1_700_000_100_000,
            uploaded: 1
        });
        const { plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
        const statusBarEl: HTMLElement = document.createElement("div");
        statusBarEl.setText = (val: string): void => {
            statusBarEl.textContent = val;
        };
        vi.spyOn(plugin, "addStatusBarItem").mockReturnValue(statusBarEl);
        vi.spyOn(plugin, "loadData").mockResolvedValue(
            createConfiguredSettings({ enableRealtimeSync: true })
        );
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        const recordRunSpy = vi
            .spyOn(SyncHistoryStore.prototype, "recordRunWithoutSnapshot")
            .mockResolvedValue(undefined);
        const refreshSpy = vi.spyOn(plugin, "refreshSyncLogViews");

        // 1. Stale full triggerSync() settling after onunload() + onload() + fresh sync must not clobber Session 2
        await plugin.onload();
        let resolveStaleRun!: (res: SyncResult) => void;
        let resolveFreshRun!: (res: SyncResult) => void;
        const runSyncSpy = vi
            .spyOn(SyncEngine.prototype, "runSync")
            .mockImplementationOnce(
                (): Promise<SyncResult> =>
                    new Promise<SyncResult>((resolve) => {
                        resolveStaleRun = resolve;
                    })
            )
            .mockImplementationOnce(
                (): Promise<SyncResult> =>
                    new Promise<SyncResult>((resolve) => {
                        resolveFreshRun = resolve;
                    })
            );

        const stalePromise: Promise<SyncResult | null> =
            plugin.triggerSync("manual");
        expect(plugin.isSyncing).toBe(true);

        plugin.onunload();
        expect(plugin.isSyncing).toBe(false);
        await plugin.onload();
        const freshPromise: Promise<SyncResult | null> =
            plugin.triggerSync("manual");
        expect(plugin.isSyncing).toBe(true);
        plugin.reportProgress("Session 2 progress");
        notifySpy.mockClear();
        recordRunSpy.mockClear();
        refreshSpy.mockClear();

        // Stale Session 1 resolves while Session 2 is still running
        resolveStaleRun(createResult());
        expect(await stalePromise).toBeNull();
        expect(plugin.isSyncing).toBe(true);
        expect(statusBarEl.textContent).toBe("Session 2 progress");
        expect(recordRunSpy).not.toHaveBeenCalled();
        expect(notifySpy).not.toHaveBeenCalled();
        expect(refreshSpy).not.toHaveBeenCalled();

        resolveFreshRun(createResult());
        expect(await freshPromise).not.toBeNull();
        expect(plugin.isSyncing).toBe(false);
        expect(runSyncSpy).toHaveBeenCalledTimes(2);

        // 2. Stale triggerTargetedSync() rejecting after onunload() + onload() + fresh targeted sync must not clobber Session 2
        let rejectStaleTargeted!: (err: unknown) => void;
        let resolveFreshTargeted!: (res: SyncResult) => void;
        vi.spyOn(SyncEngine.prototype, "runTargetedSync")
            .mockImplementationOnce(
                (): Promise<SyncResult> =>
                    new Promise<SyncResult>((_resolve, reject) => {
                        rejectStaleTargeted = reject;
                    })
            )
            .mockImplementationOnce(
                (): Promise<SyncResult> =>
                    new Promise<SyncResult>((resolve) => {
                        resolveFreshTargeted = resolve;
                    })
            );

        const eventBatch: QueuedVaultEvent[] = [
            {
                isDirectory: false,
                path: "Notes/a.md",
                timestamp: 1000,
                type: "modify"
            }
        ];
        const staleTargeted: Promise<SyncResult | null> =
            plugin.triggerTargetedSync(eventBatch);
        expect(plugin.isSyncing).toBe(true);

        plugin.onunload();
        expect(plugin.isSyncing).toBe(false);
        await plugin.onload();
        const freshTargeted: Promise<SyncResult | null> =
            plugin.triggerTargetedSync(eventBatch);
        expect(plugin.isSyncing).toBe(true);
        notifySpy.mockClear();
        recordRunSpy.mockClear();

        rejectStaleTargeted(new Error("Stale boom"));
        expect(await staleTargeted).toBeNull();
        expect(plugin.isSyncing).toBe(true);
        expect(recordRunSpy).not.toHaveBeenCalled();
        expect(notifySpy).not.toHaveBeenCalled();

        resolveFreshTargeted(createResult());
        expect(await freshTargeted).not.toBeNull();
        expect(plugin.isSyncing).toBe(false);
        plugin.onunload();
    });

    it("preserves legacy plaintext appPassword in data.json when migration fails even if url has embedded credentials or query/hash, and tolerates non-array listSecrets()", async () => {
        const warnSpy = vi
            .spyOn(log, "warn")
            .mockImplementation((): void => undefined);
        const errorSpy = vi
            .spyOn(log, "error")
            .mockImplementation((): void => undefined);

        // 1. Embedded URL credentials + failing setSecret must NOT overwrite data.json
        const { plugin, secretStorage } = createTestPlugin();
        const saveDataSpy = vi
            .spyOn(plugin, "saveData")
            .mockResolvedValue(undefined);
        vi.spyOn(secretStorage, "setSecret").mockImplementationOnce(() => {
            throw new Error("Keychain unavailable");
        });
        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            appPassword: "precious-legacy-password",
            url: "https://alice:pw@cloud.example.com",
            username: "alice"
        });
        await plugin.loadSettings();
        expect(saveDataSpy).not.toHaveBeenCalled();
        expect(plugin.settings.appPasswordSecret).toBe("");
        expect(plugin.settings.url).toBe("https://cloud.example.com");
        expect(warnSpy).toHaveBeenCalledWith(
            "Preserving plugin data without scrubbing URL parameters because legacy app password migration failed."
        );

        // 2. Query/hash URL + missing SecretStorage must NOT overwrite data.json
        const { plugin: oldPlugin } = createTestPlugin("MyVault", ".obsidian", false);
        const oldSaveSpy = vi
            .spyOn(oldPlugin, "saveData")
            .mockResolvedValue(undefined);
        vi.spyOn(oldPlugin, "loadData").mockResolvedValueOnce({
            appPassword: "precious-legacy-password",
            url: "https://cloud.example.com?token=abc",
            username: "alice"
        });
        await oldPlugin.loadSettings();
        expect(oldSaveSpy).not.toHaveBeenCalled();
        expect(oldPlugin.settings.url).toBe("");
        expect(oldPlugin.settings.appPasswordSecret).toBe("");

        // 3. Non-array storage.listSecrets() return does not break legacy migration
        vi.spyOn(secretStorage, "listSecrets").mockReturnValueOnce(
            null as unknown as string[]
        );
        vi.spyOn(plugin, "loadData").mockResolvedValueOnce({
            appPassword: "recovered-password",
            url: "https://cloud.example.com",
            username: "alice"
        });
        await plugin.loadSettings();
        expect(plugin.settings.appPasswordSecret).toBe(
            DEFAULT_APP_PASSWORD_SECRET_ID
        );
        expect(secretStorage.getSecret(DEFAULT_APP_PASSWORD_SECRET_ID)).toBe(
            "recovered-password"
        );
        expect(saveDataSpy).toHaveBeenCalledTimes(1);

        warnSpy.mockRestore();
        errorSpy.mockRestore();
    });

    it("preserves resume cooldown and defers real-time watcher flushes during conflict resolution and async battery probes without dropping edits, and avoids resetting watcher timers on unrelated setting edits", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-12-13T12:00:00.000Z"));
        const listeners: Map<string, Set<(...args: unknown[]) => void>> =
            new Map();
        const emitVaultEvent = (name: string, ...args: unknown[]): void => {
            for (const cb of [...(listeners.get(name) ?? [])]) {
                cb(...args);
            }
        };
        const layoutCallbacks: Array<() => void> = [];
        const { app, plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
        Object.assign(app.vault, {
            on: (name: string, cb: (...args: unknown[]) => void): EventRef => {
                let bucket: Set<(...args: unknown[]) => void> | undefined =
                    listeners.get(name);
                if (bucket === undefined) {
                    bucket = new Set<(...args: unknown[]) => void>();
                    listeners.set(name, bucket);
                }
                bucket.add(cb);
                return {
                    off: (): void => {
                        bucket?.delete(cb);
                    }
                } as unknown as EventRef;
            }
        });
        Object.assign(app, {
            workspace: {
                onLayoutReady: (cb: () => void): void => {
                    layoutCallbacks.push(cb);
                }
            }
        });

        const encoder: TextEncoder = new TextEncoder();
        const files: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>();
        const origBuf: ArrayBuffer = encoder.encode("orig").buffer;
        const copyBuf: ArrayBuffer = encoder.encode("copy").buffer;
        files.set("Notes/A.md", origBuf);
        files.set("Notes/A.conflict-20261213-100000.md", copyBuf);
        Object.assign(app.vault.adapter, {
            exists: vi.fn(async (p: string): Promise<boolean> => files.has(p)),
            readBinary: vi.fn(async (p: string): Promise<ArrayBuffer> => {
                const buf: ArrayBuffer | undefined = files.get(p);
                if (buf === undefined) {
                    throw new Error(`ENOENT: ${p}`);
                }
                return buf;
            }),
            remove: vi.fn(async (p: string): Promise<void> => {
                files.delete(p);
            }),
            stat: vi.fn(async (p: string) => {
                const buf: ArrayBuffer | undefined = files.get(p);
                return buf !== undefined
                    ? {
                          ctime: 1000,
                          mtime: 2000,
                          size: buf.byteLength,
                          type: "file" as const
                      }
                    : null;
            }),
            writeBinary: vi.fn(
                async (p: string, data: ArrayBuffer): Promise<void> => {
                    files.set(p, data);
                }
            )
        });

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce(
            createConfiguredSettings({
                enableRealtimeSync: true,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                resumeSyncCooldownSeconds: 60,
                syncOnResume: true
            })
        );
        vi.spyOn(plugin, "saveData").mockResolvedValue(undefined);
        vi.spyOn(log, "notify").mockImplementation((): void => undefined);
        vi.spyOn(
            SyncHistoryStore.prototype,
            "recordRunWithoutSnapshot"
        ).mockResolvedValue(undefined);
        const createOk = (): SyncResult => ({
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 0,
            errors: [],
            events: [],
            summary: createEmptyRunSummary(),
            timestamp: Date.now(),
            uploaded: 0
        });
        const runSyncSpy = vi
            .spyOn(SyncEngine.prototype, "runSync")
            .mockResolvedValue(createOk());
        const targetedSpy = vi
            .spyOn(SyncEngine.prototype, "runTargetedSync")
            .mockResolvedValue(createOk());

        await plugin.onload();
        layoutCallbacks[0]?.();

        // 1. Bug #5: Unrelated setting edit does NOT recompile ignore matchers or reset live debounce timer
        const compileSpy = vi.spyOn(util, "compileIgnorePatterns");
        const setDebounceSpy = vi.spyOn(
            VaultWatcher.prototype,
            "setDebounceSeconds"
        );
        const setMatchersSpy = vi.spyOn(
            VaultWatcher.prototype,
            "setCustomIgnoreMatchers"
        );
        const editedFile: MockTFile = new MockTFile();
        editedFile.path = "Notes/live.md";
        emitVaultEvent("modify", editedFile as unknown as TAbstractFile);
        await vi.advanceTimersByTimeAsync(3000);

        plugin.settings.syncLogRetentionDays = 45;
        await plugin.saveSettings();
        expect(compileSpy).not.toHaveBeenCalled();
        expect(setDebounceSpy).not.toHaveBeenCalled();
        expect(setMatchersSpy).not.toHaveBeenCalled();

        // Fires on original 5s schedule (remaining 2s), NOT reset to 5s+3s
        await vi.advanceTimersByTimeAsync(2000);
        expect(targetedSpy).toHaveBeenCalledTimes(1);
        compileSpy.mockRestore();
        setDebounceSpy.mockRestore();
        setMatchersSpy.mockRestore();

        // 2. Bug #3 & Bug #4a: During active conflict resolution, resume does not consume cooldown AND watcher defers flush instead of dropping edits
        plugin.settings.realtimeDebounceSeconds = 1;
        await plugin.saveSettings();
        const conflictItem: ActiveConflictItem = {
            conflictPath: "Notes/A.conflict-20261213-100000.md",
            mtime: 2000,
            originalPath: "Notes/A.md",
            size: 4,
            timestampUtc: "20261213-100000"
        };
        const resolvePromise: Promise<boolean> =
            plugin.resolveActiveConflict(conflictItem);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(1);
        });

        // Resume event while resolving conflict must NOT consume 60s cooldown
        window.dispatchEvent(new Event("focus"));
        expect(runSyncSpy).not.toHaveBeenCalled();

        // Vault edit during conflict resolution is queued and deferred (not dropped)
        emitVaultEvent("modify", editedFile as unknown as TAbstractFile);
        await vi.advanceTimersByTimeAsync(2500);
        expect(targetedSpy).toHaveBeenCalledTimes(1);

        // Close conflict modal -> immediate focus triggers resume sync (cooldown unconsumed) AND deferred edit flushes
        MockSetting.instances[0]?.buttons[2]?.buttonEl.click();
        await resolvePromise;
        await vi.advanceTimersByTimeAsync(1000);
        expect(targetedSpy).toHaveBeenCalledTimes(2);

        window.dispatchEvent(new Event("focus"));
        await vi.waitFor(() => {
            expect(runSyncSpy).toHaveBeenCalledTimes(1);
            expect(plugin.isSyncing).toBe(false);
        });

        // 3. Bug #4b & Post-probe sync re-check: Watcher defers during pending getBattery(), single-flight probe lets second caller proceed when first aborts, and mid-probe offline change blocks sync
        let resolveBattery!: (battery: BatteryManagerLike) => void;
        let onlineFlag: boolean = true;
        const getBatterySpy = vi.fn(
            (): Promise<BatteryManagerLike> =>
                new Promise<BatteryManagerLike>((resolve) => {
                    resolveBattery = resolve;
                })
        );
        vi.stubGlobal("navigator", {
            getBattery: getBatterySpy,
            get onLine(): boolean {
                return onlineFlag;
            }
        });
        plugin.settings.pauseAutoSyncOnLowBattery = true;

        // First caller (targeted) + second caller (auto) share one battery probe; disabling realtime mid-probe lets auto proceed
        const targetedFirst: Promise<SyncResult | null> =
            plugin.triggerTargetedSync([
                {
                    isDirectory: false,
                    path: "Notes/shared.md",
                    timestamp: Date.now(),
                    type: "modify"
                }
            ]);
        const autoSecond: Promise<SyncResult | null> =
            plugin.triggerSync("auto");
        expect(getBatterySpy).toHaveBeenCalledTimes(1);
        plugin.settings.enableRealtimeSync = false;
        resolveBattery({ charging: true, level: 0.9 });
        expect(await targetedFirst).toBeNull();
        expect(await autoSecond).not.toBeNull();
        expect(runSyncSpy).toHaveBeenCalledTimes(2);

        // Mid-probe connectivity drop caught by post-probe checkAutoSyncEligibilitySync
        plugin.settings.enableRealtimeSync = true;
        await plugin.saveSettings();
        const offlineDropAuto: Promise<SyncResult | null> =
            plugin.triggerSync("auto");
        emitVaultEvent("modify", editedFile as unknown as TAbstractFile);
        await vi.advanceTimersByTimeAsync(1000);
        // Deferred during pending battery probe (not dropped!)
        expect(targetedSpy).toHaveBeenCalledTimes(2);

        onlineFlag = false;
        resolveBattery({ charging: true, level: 0.95 });
        expect(await offlineDropAuto).toBeNull();
        expect(runSyncSpy).toHaveBeenCalledTimes(2);

        // Connectivity returns -> deferred watcher flush executes queued edit
        onlineFlag = true;
        const flushPromise: Promise<unknown> = vi.advanceTimersByTimeAsync(1000);
        await vi.waitFor(() => {
            expect(getBatterySpy).toHaveBeenCalledTimes(3);
        });
        resolveBattery({ charging: true, level: 0.95 });
        await flushPromise;
        await vi.waitFor(() => {
            expect(targetedSpy).toHaveBeenCalledTimes(3);
        });

        plugin.onunload();
    });

    it("enforces Bug #8 TOCTOU guards, fail-closed trash checks, and lazy >1 MB binary reading in active conflict resolution", async () => {
        const encoder: TextEncoder = new TextEncoder();
        const decoder: TextDecoder = new TextDecoder("utf-8");
        const toBuffer = (text: string): ArrayBuffer => {
            const bytes: Uint8Array = encoder.encode(text);
            const buf: ArrayBuffer = new ArrayBuffer(bytes.byteLength);
            new Uint8Array(buf).set(bytes);
            return buf;
        };

        const { app, plugin } = createTestPlugin();
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        const warnSpy = vi
            .spyOn(log, "warn")
            .mockImplementation((): void => undefined);

        const files: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>();
        const mtimes: Map<string, number> = new Map<string, number>();
        const statSizes: Map<string, number> = new Map<string, number>();
        const statTypes: Map<string, string> = new Map<string, string>();
        let indexedCandidate: TAbstractFile | null = null;

        const readBinaryMock = vi.fn(
            async (path: string): Promise<ArrayBuffer> => {
                const buf: ArrayBuffer | undefined = files.get(path);
                if (buf === undefined) {
                    throw new Error(`ENOENT: ${path}`);
                }
                return buf;
            }
        );
        const writeBinaryMock = vi.fn(
            async (path: string, data: ArrayBuffer): Promise<void> => {
                files.set(path, data);
                statSizes.set(path, data.byteLength);
            }
        );
        const trashFileMock = vi.fn(async (file: TAbstractFile): Promise<void> => {
            files.delete(file.path);
        });
        const trashLocalMock = vi.fn(async (path: string): Promise<void> => {
            files.delete(path);
        });
        const removeMock = vi.fn(async (path: string): Promise<void> => {
            files.delete(path);
        });
        const existsMock = vi.fn(
            async (path: string): Promise<boolean> =>
                files.has(path) || statSizes.has(path)
        );
        const statMock = vi.fn(async (path: string) => {
            if (!files.has(path) && !statSizes.has(path)) {
                return null;
            }
            return {
                ctime: 1000,
                mtime: mtimes.get(path) ?? 2000,
                size: statSizes.get(path) ?? files.get(path)?.byteLength ?? 0,
                type: (statTypes.get(path) ?? "file") as "file" | "folder"
            };
        });

        Object.assign(app.vault.adapter, {
            exists: existsMock,
            readBinary: readBinaryMock,
            remove: removeMock,
            stat: statMock,
            trashLocal: trashLocalMock,
            writeBinary: writeBinaryMock
        });
        Object.assign(app.vault, {
            getAbstractFileByPath: vi.fn(
                (): TAbstractFile | null => indexedCandidate
            )
        });
        Object.assign(app, {
            fileManager: {
                trashFile: trashFileMock
            } as unknown as FileManager
        });

        const item: ActiveConflictItem = {
            conflictPath: "Notes/Doc.conflict-20261213-100000.md",
            mtime: 2000,
            originalPath: "Notes/Doc.md",
            size: 10,
            timestampUtc: "20261213-100000"
        };

        // 1. TOCTOU overwrite race: original mtime changes while modal is open -> aborts before writeBinary or trash
        files.set(item.originalPath, toBuffer("original v1"));
        files.set(item.conflictPath, toBuffer("conflict v2"));
        mtimes.set(item.originalPath, 2000);
        mtimes.set(item.conflictPath, 2000);
        const toctouOverwritePromise: Promise<boolean> =
            plugin.resolveActiveConflict(item);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(1);
        });
        mtimes.set(item.originalPath, 9999);
        MockSetting.instances[0]?.buttons[1]?.buttonEl.click();
        await expect(toctouOverwritePromise).resolves.toBe(false);
        expect(writeBinaryMock).not.toHaveBeenCalled();
        expect(trashLocalMock).not.toHaveBeenCalled();
        expect(files.has(item.conflictPath)).toBe(true);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Original file changed while modal was open; conflict resolution aborted."
        );

        // 2. TOCTOU delete race on Keep original: original disappears while modal is open -> aborts before trashing conflict copy
        mtimes.set(item.originalPath, 2000);
        const toctouDeletePromise: Promise<boolean> =
            plugin.resolveActiveConflict(item);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(2);
        });
        files.delete(item.originalPath);
        statSizes.delete(item.originalPath);
        MockSetting.instances[1]?.buttons[0]?.buttonEl.click();
        await expect(toctouDeletePromise).resolves.toBe(false);
        expect(trashLocalMock).not.toHaveBeenCalled();
        expect(files.has(item.conflictPath)).toBe(true);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Original file no longer exists; conflict resolution aborted."
        );

        // 3. trashResolvedConflictCopy() returns cleanly when targetStat === null (vanished between exists and stat)
        files.set(item.originalPath, toBuffer("original v1"));
        files.set(item.conflictPath, toBuffer("conflict v2"));
        const vanishBetweenExistsAndStatPromise: Promise<boolean> =
            plugin.resolveActiveConflict(item);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(3);
        });
        existsMock.mockResolvedValueOnce(true);
        const baseStat = statMock.getMockImplementation();
        statMock.mockImplementationOnce(async (p: string) =>
            p === item.originalPath && baseStat !== undefined
                ? await baseStat(p)
                : null
        );
        statMock.mockResolvedValueOnce(null);
        MockSetting.instances[2]?.buttons[0]?.buttonEl.click();
        await expect(vanishBetweenExistsAndStatPromise).resolves.toBe(true);
        expect(trashLocalMock).not.toHaveBeenCalled();

        // 4. trashResolvedConflictCopy() fails closed on non-"file" stat type (e.g. symlink) and non-TFile indexed entry
        statTypes.set(item.conflictPath, "file");
        const symlinkPromise: Promise<boolean> =
            plugin.resolveActiveConflict(item);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(4);
        });
        statTypes.set(item.conflictPath, "symlink");
        MockSetting.instances[3]?.buttons[0]?.buttonEl.click();
        await expect(symlinkPromise).resolves.toBe(false);
        expect(trashLocalMock).not.toHaveBeenCalled();
        statTypes.delete(item.conflictPath);

        indexedCandidate = {
            path: item.conflictPath
        } as unknown as TAbstractFile;
        const nonTFilePromise: Promise<boolean> =
            plugin.resolveActiveConflict(item);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(5);
        });
        MockSetting.instances[4]?.buttons[0]?.buttonEl.click();
        await expect(nonTFilePromise).resolves.toBe(false);
        expect(trashFileMock).not.toHaveBeenCalled();
        expect(trashLocalMock).not.toHaveBeenCalled();
        expect(removeMock).not.toHaveBeenCalled();
        indexedCandidate = null;

        // 5. Lazy binary read for >1 MB active conflicts: zero upfront readBinary calls; Keep original reads 0 bytes; Keep conflict copy lazily reads conflict only
        const largeItem: ActiveConflictItem = {
            conflictPath: "Media/Big.conflict-20261213-100000.bin",
            mtime: 3000,
            originalPath: "Media/Big.bin",
            size: MAX_DIFF_TEXT_BYTES + 4096,
            timestampUtc: "20261213-100000"
        };
        const lazyPayload: ArrayBuffer = toBuffer("lazy-conflict-bytes");
        files.set(largeItem.originalPath, toBuffer("lazy-original-bytes"));
        files.set(largeItem.conflictPath, lazyPayload);
        statSizes.set(largeItem.originalPath, MAX_DIFF_TEXT_BYTES + 2048);
        statSizes.set(largeItem.conflictPath, MAX_DIFF_TEXT_BYTES + 4096);
        mtimes.set(largeItem.originalPath, 3000);
        mtimes.set(largeItem.conflictPath, 3000);

        readBinaryMock.mockClear();
        trashLocalMock.mockClear();
        const largeKeepOrigPromise: Promise<boolean> =
            plugin.resolveActiveConflict(largeItem);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(6);
        });
        expect(readBinaryMock).not.toHaveBeenCalled();
        expect(
            MockSetting.instances[5]?.buttons.map((b) => b.buttonEl.textContent)
        ).toEqual(["Keep original", "Keep conflict copy", "Cancel"]);
        MockSetting.instances[5]?.buttons[0]?.buttonEl.click();
        await expect(largeKeepOrigPromise).resolves.toBe(true);
        expect(readBinaryMock).not.toHaveBeenCalled();
        expect(trashLocalMock).toHaveBeenCalledWith(largeItem.conflictPath);

        files.set(largeItem.conflictPath, lazyPayload);
        statSizes.set(largeItem.conflictPath, MAX_DIFF_TEXT_BYTES + 4096);
        readBinaryMock.mockClear();
        writeBinaryMock.mockClear();
        const largeKeepCopyPromise: Promise<boolean> =
            plugin.resolveActiveConflict(largeItem);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(7);
        });
        expect(readBinaryMock).not.toHaveBeenCalled();
        MockSetting.instances[6]?.buttons[1]?.buttonEl.click();
        await expect(largeKeepCopyPromise).resolves.toBe(true);
        expect(readBinaryMock).toHaveBeenCalledTimes(1);
        expect(readBinaryMock).toHaveBeenCalledWith(largeItem.conflictPath);
        expect(decoder.decode(files.get(largeItem.originalPath))).toBe(
            "lazy-conflict-bytes"
        );
        expect(warnSpy).toHaveBeenCalled();
    });

    it("enforces settings sanitization on save/resolve, single getSecret() per targeted sync, cached SyncStateStore, testConnection/clearSyncHistory/openSyncLogView unload guards, aligned cancelled targeted status bar, and statusBarMode caching", async () => {
        const { app, plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
        const statusBarEl: HTMLElement = document.createElement("div");
        statusBarEl.setText = (val: string): void => {
            statusBarEl.textContent = val;
        };
        vi.spyOn(plugin, "addStatusBarItem").mockReturnValue(statusBarEl);
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        const warnSpy = vi
            .spyOn(log, "warn")
            .mockImplementation((): void => undefined);

        // 1. Bug #7: saveSettings() and getResolvedSettings() sanitize ALL fields (including chunkSizeMB/username/remoteBaseDir)
        const saveDataSpy = vi
            .spyOn(plugin, "saveData")
            .mockResolvedValue(undefined);
        plugin.settings = createConfiguredSettings({
            chunkSizeMB: 9999,
            chunkingThresholdMB: -5,
            enableRealtimeSync: true,
            remoteBaseDir: ".obsidian/bad",
            syncInterval: 999999,
            username: "alice."
        });
        await plugin.saveSettings();
        expect(saveDataSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                chunkSizeMB: 512,
                chunkingThresholdMB: 90,
                remoteBaseDir: "",
                syncInterval: 10080,
                username: ""
            })
        );

        // 2. Single SecretStorage.getSecret() lookup per targeted sync & aligned mid-plan cancelled status bar (no red error bar)
        await plugin.onload();
        plugin.settings = createConfiguredSettings({ enableRealtimeSync: true });
        const getSecretSpy = vi.spyOn(secretStorage, "getSecret");
        vi.spyOn(
            SyncHistoryStore.prototype,
            "recordRunWithoutSnapshot"
        ).mockResolvedValue(undefined);
        vi.spyOn(SyncEngine.prototype, "runTargetedSync").mockResolvedValueOnce({
            cancelled: true,
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 0,
            errors: ["Notes/x.md: HTTP 500"],
            events: [],
            summary: { ...createEmptyRunSummary(), errors: 1 },
            timestamp: 1_700_000_000_000,
            uploaded: 0
        });
        await plugin.triggerTargetedSync([
            {
                isDirectory: false,
                path: "Notes/x.md",
                timestamp: 1000,
                type: "modify"
            }
        ]);
        expect(getSecretSpy).toHaveBeenCalledTimes(1);
        expect(statusBarEl.classList.contains("vaultdav-status-error")).toBe(
            false
        );
        expect(statusBarEl.textContent).toBe("");
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Sync cancelled with 1 error(s) (up: 0, down: 0)."
        );

        // 3. statusBarMode cache avoids repeat setAttribute/classList DOM churn on consecutive progress ticks
        const setAttrSpy = vi.spyOn(statusBarEl, "setAttribute");
        const classListRemoveSpy = vi.spyOn(statusBarEl.classList, "remove");
        plugin.reportProgress("Uploading a.md (1/3)");
        expect(statusBarEl.getAttribute("title")).toBe("Open sync log");
        setAttrSpy.mockClear();
        classListRemoveSpy.mockClear();
        plugin.reportProgress("Uploading a.md (2/3)");
        plugin.reportProgress("Uploading a.md (3/3)");
        expect(setAttrSpy).not.toHaveBeenCalled();
        expect(classListRemoveSpy).not.toHaveBeenCalled();
        expect(statusBarEl.textContent).toBe("Uploading a.md (3/3)");
        plugin.reportProgress("");
        setAttrSpy.mockRestore();
        classListRemoveSpy.mockRestore();

        // 4. Cached SyncStateStore reused across sync runs even when onload() has not created it yet
        const { plugin: freshPlugin, secretStorage: freshSecrets } =
            createTestPlugin();
        freshSecrets.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
        freshPlugin.settings = createConfiguredSettings();
        const observedStores: SyncStateStore[] = [];
        vi.spyOn(SyncEngine.prototype, "runSync").mockImplementation(
            async function (this: SyncEngine): Promise<SyncResult> {
                const engineStore: SyncStateStore = (
                    this as unknown as { stateStore: SyncStateStore }
                ).stateStore;
                observedStores.push(engineStore);
                return {
                    conflictsResolved: 0,
                    deletedLocal: 0,
                    deletedRemote: 0,
                    downloaded: 0,
                    errors: [],
                    events: [],
                    summary: createEmptyRunSummary(),
                    timestamp: Date.now(),
                    uploaded: 0
                };
            }
        );
        await freshPlugin.triggerSync("manual");
        await freshPlugin.triggerSync("manual");
        expect(observedStores).toHaveLength(2);
        expect(observedStores[0]).toBeInstanceOf(SyncStateStore);
        expect(observedStores[0]).toBe(observedStores[1]);

        // 5. testConnection() aborts on onunload() and suppresses post-unload notices
        let probeSignal: AbortSignal | undefined = undefined;
        let resolveProbe!: (res: ConnectionCheckResult) => void;
        vi.spyOn(WebDavClient.prototype, "probeConnection").mockImplementationOnce(
            (signal?: AbortSignal): Promise<ConnectionCheckResult> => {
                probeSignal = signal;
                return new Promise<ConnectionCheckResult>((resolve) => {
                    resolveProbe = resolve;
                });
            }
        );
        notifySpy.mockClear();
        const probePromise: Promise<boolean> = plugin.testConnection();
        expect(probeSignal).toBeDefined();
        expect(probeSignal!.aborted).toBe(false);
        plugin.onunload();
        expect(probeSignal!.aborted).toBe(true);
        resolveProbe({ baseDirExists: true, ok: true });
        await expect(probePromise).resolves.toBe(false);
        expect(notifySpy).not.toHaveBeenCalled();

        // 6. clearSyncHistory() guards against unload during store.clear()
        await plugin.onload();
        let resolveClear!: () => void;
        vi.spyOn(SyncHistoryStore.prototype, "clear").mockImplementationOnce(
            (): Promise<void> =>
                new Promise<void>((resolve) => {
                    resolveClear = resolve;
                })
        );
        const reportSpy = vi.spyOn(plugin, "reportProgress");
        const clearPromise: Promise<void> = plugin.clearSyncHistory();
        plugin.onunload();
        reportSpy.mockClear();
        resolveClear();
        await clearPromise;
        expect(reportSpy).not.toHaveBeenCalled();

        // 7. openSyncLogView() catches workspace errors without unhandled rejection and aborts revealLeaf on unload
        await plugin.onload();
        const failingLeaf: MockWorkspaceLeaf = new MockWorkspaceLeaf(app);
        vi.spyOn(failingLeaf, "setViewState").mockRejectedValueOnce(
            new Error("Workspace detached")
        );
        Object.assign(app, {
            workspace: {
                getLeavesOfType: (): MockWorkspaceLeaf[] => [],
                getRightLeaf: (): MockWorkspaceLeaf => failingLeaf,
                revealLeaf: vi.fn().mockResolvedValue(undefined)
            }
        });
        await expect(plugin.openSyncLogView()).resolves.toBeUndefined();
        expect(warnSpy).toHaveBeenCalledWith(
            "Failed to open sync log view:",
            expect.any(Error)
        );

        let resolveSetView!: () => void;
        const slowLeaf: MockWorkspaceLeaf = new MockWorkspaceLeaf(app);
        vi.spyOn(slowLeaf, "setViewState").mockImplementationOnce(
            (): Promise<void> =>
                new Promise<void>((resolve) => {
                    resolveSetView = resolve;
                })
        );
        const revealSpy = vi.fn().mockResolvedValue(undefined);
        Object.assign(app, {
            workspace: {
                getLeavesOfType: (): MockWorkspaceLeaf[] => [],
                getRightLeaf: (): MockWorkspaceLeaf => slowLeaf,
                revealLeaf: revealSpy
            }
        });
        const openPromise: Promise<void> = plugin.openSyncLogView();
        plugin.onunload();
        resolveSetView();
        await openPromise;
        expect(revealSpy).not.toHaveBeenCalled();
    });

    it("enforces Wave 3A conflict copy TOCTOU guards across lazy read, eager keep_remote/merge, and trash, and skips redundant exists() when stat() is present", async () => {
        const encoder: TextEncoder = new TextEncoder();
        const toBuffer = (text: string): ArrayBuffer => {
            const bytes: Uint8Array = encoder.encode(text);
            const buf: ArrayBuffer = new ArrayBuffer(bytes.byteLength);
            new Uint8Array(buf).set(bytes);
            return buf;
        };

        const { app, plugin } = createTestPlugin();
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        const warnSpy = vi
            .spyOn(log, "warn")
            .mockImplementation((): void => undefined);

        const files: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>();
        const mtimes: Map<string, number> = new Map<string, number>();
        const statSizes: Map<string, number> = new Map<string, number>();

        const existsMock = vi.fn(
            async (path: string): Promise<boolean> =>
                files.has(path) || statSizes.has(path)
        );
        const readBinaryMock = vi.fn(
            async (path: string): Promise<ArrayBuffer> => {
                const buf: ArrayBuffer | undefined = files.get(path);
                if (buf === undefined) {
                    throw new Error(`ENOENT: ${path}`);
                }
                return buf;
            }
        );
        const writeBinaryMock = vi.fn(
            async (path: string, data: ArrayBuffer): Promise<void> => {
                files.set(path, data);
                statSizes.set(path, data.byteLength);
            }
        );
        const trashLocalMock = vi.fn(async (path: string): Promise<void> => {
            files.delete(path);
            statSizes.delete(path);
        });
        const statMock = vi.fn(async (path: string) => {
            if (!files.has(path) && !statSizes.has(path)) {
                return null;
            }
            return {
                ctime: 1000,
                mtime: mtimes.get(path) ?? 2000,
                size: statSizes.get(path) ?? files.get(path)?.byteLength ?? 0,
                type: "file" as const
            };
        });

        Object.assign(app.vault.adapter, {
            exists: existsMock,
            readBinary: readBinaryMock,
            remove: vi.fn(async (path: string): Promise<void> => {
                files.delete(path);
                statSizes.delete(path);
            }),
            stat: statMock,
            trashLocal: trashLocalMock,
            writeBinary: writeBinaryMock
        });

        const item: ActiveConflictItem = {
            conflictPath: "Notes/Spec.conflict-20261213-100000.md",
            mtime: 2000,
            originalPath: "Notes/Spec.md",
            size: 11,
            timestampUtc: "20261213-100000"
        };

        // 1. Eager keep_remote aborts before writeBinary if conflict copy mtime changes while modal is open
        files.set(item.originalPath, toBuffer("orig v1"));
        files.set(item.conflictPath, toBuffer("conflict v1"));
        mtimes.set(item.originalPath, 2000);
        mtimes.set(item.conflictPath, 2000);
        writeBinaryMock.mockClear();
        trashLocalMock.mockClear();
        const eagerKeepRemotePromise: Promise<boolean> =
            plugin.resolveActiveConflict(item);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(1);
        });
        mtimes.set(item.conflictPath, 5000);
        MockSetting.instances[0]?.buttons[1]?.buttonEl.click();
        await expect(eagerKeepRemotePromise).resolves.toBe(false);
        expect(writeBinaryMock).not.toHaveBeenCalled();
        expect(trashLocalMock).not.toHaveBeenCalled();
        expect(files.has(item.conflictPath)).toBe(true);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Conflict copy changed while modal was open; conflict resolution aborted."
        );

        // 2. Merge aborts before writeBinary if conflict copy size changes while modal is open
        mtimes.set(item.conflictPath, 2000);
        statSizes.delete(item.conflictPath);
        writeBinaryMock.mockClear();
        trashLocalMock.mockClear();
        const mergeToctouPromise: Promise<boolean> =
            plugin.resolveActiveConflict(item);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(2);
        });
        files.set(item.conflictPath, toBuffer("conflict v1 extended externally"));
        MockSetting.instances[1]?.buttons[3]?.buttonEl.click();
        await expect(mergeToctouPromise).resolves.toBe(false);
        expect(writeBinaryMock).not.toHaveBeenCalled();
        expect(trashLocalMock).not.toHaveBeenCalled();
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Conflict copy changed while modal was open; conflict resolution aborted."
        );

        // 3. keep_local refuses to trash conflict copy if conflict copy changed while modal was open
        files.set(item.conflictPath, toBuffer("conflict v1"));
        mtimes.set(item.conflictPath, 2000);
        trashLocalMock.mockClear();
        const keepLocalToctouPromise: Promise<boolean> =
            plugin.resolveActiveConflict(item);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(3);
        });
        mtimes.set(item.conflictPath, 7777);
        MockSetting.instances[2]?.buttons[0]?.buttonEl.click();
        await expect(keepLocalToctouPromise).resolves.toBe(false);
        expect(trashLocalMock).not.toHaveBeenCalled();
        expect(files.has(item.conflictPath)).toBe(true);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Conflict copy changed while modal was open; conflict resolution aborted."
        );

        // 4. Lazy >1 MB keep_remote aborts BEFORE readBinary if conflict copy changed while modal was open
        const largeItem: ActiveConflictItem = {
            conflictPath: "Media/Clip.conflict-20261213-100000.bin",
            mtime: 3000,
            originalPath: "Media/Clip.bin",
            size: MAX_DIFF_TEXT_BYTES + 4096,
            timestampUtc: "20261213-100000"
        };
        files.set(largeItem.originalPath, toBuffer("orig-big"));
        files.set(largeItem.conflictPath, toBuffer("copy-big"));
        statSizes.set(largeItem.originalPath, MAX_DIFF_TEXT_BYTES + 1024);
        statSizes.set(largeItem.conflictPath, MAX_DIFF_TEXT_BYTES + 4096);
        mtimes.set(largeItem.originalPath, 3000);
        mtimes.set(largeItem.conflictPath, 3000);
        readBinaryMock.mockClear();
        writeBinaryMock.mockClear();
        trashLocalMock.mockClear();
        const lazyToctouPromise: Promise<boolean> =
            plugin.resolveActiveConflict(largeItem);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(4);
        });
        mtimes.set(largeItem.conflictPath, 9999);
        MockSetting.instances[3]?.buttons[1]?.buttonEl.click();
        await expect(lazyToctouPromise).resolves.toBe(false);
        expect(readBinaryMock).not.toHaveBeenCalled();
        expect(writeBinaryMock).not.toHaveBeenCalled();
        expect(trashLocalMock).not.toHaveBeenCalled();
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Conflict copy changed while modal was open; conflict resolution aborted."
        );

        // 5. Post-write conflict change before trash keeps the modified conflict copy and warns/notifies
        files.set(item.originalPath, toBuffer("orig v1"));
        files.set(item.conflictPath, toBuffer("conflict v1"));
        statSizes.delete(item.originalPath);
        statSizes.delete(item.conflictPath);
        mtimes.set(item.originalPath, 2000);
        mtimes.set(item.conflictPath, 2000);
        trashLocalMock.mockClear();
        writeBinaryMock.mockImplementationOnce(
            async (path: string, data: ArrayBuffer): Promise<void> => {
                files.set(path, data);
                mtimes.set(item.conflictPath, 8888);
            }
        );
        const postWriteChangePromise: Promise<boolean> =
            plugin.resolveActiveConflict(item);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(5);
        });
        MockSetting.instances[4]?.buttons[1]?.buttonEl.click();
        await expect(postWriteChangePromise).resolves.toBe(false);
        expect(trashLocalMock).not.toHaveBeenCalled();
        expect(files.has(item.conflictPath)).toBe(true);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Updated original file, but kept the conflict copy because it changed."
        );

        // 6. trashResolvedConflictCopy skips redundant adapter.exists() when adapter.stat() is available
        files.set(item.originalPath, toBuffer("orig v1"));
        files.set(item.conflictPath, toBuffer("conflict v1"));
        mtimes.set(item.originalPath, 2000);
        mtimes.set(item.conflictPath, 2000);
        existsMock.mockClear();
        trashLocalMock.mockClear();
        const noExistsPromise: Promise<boolean> =
            plugin.resolveActiveConflict(item);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(6);
        });
        MockSetting.instances[5]?.buttons[0]?.buttonEl.click();
        await expect(noExistsPromise).resolves.toBe(true);
        expect(existsMock).not.toHaveBeenCalled();
        expect(trashLocalMock).toHaveBeenCalledWith(item.conflictPath);

        // 7. Eager keep_remote aborts before writeBinary if conflict copy vanishes while modal is open
        files.set(item.originalPath, toBuffer("orig v1"));
        files.set(item.conflictPath, toBuffer("conflict v1"));
        writeBinaryMock.mockClear();
        trashLocalMock.mockClear();
        const vanishedEagerPromise: Promise<boolean> =
            plugin.resolveActiveConflict(item);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(7);
        });
        files.delete(item.conflictPath);
        MockSetting.instances[6]?.buttons[1]?.buttonEl.click();
        await expect(vanishedEagerPromise).resolves.toBe(false);
        expect(writeBinaryMock).not.toHaveBeenCalled();
        expect(trashLocalMock).not.toHaveBeenCalled();
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Conflict copy no longer exists."
        );

        // 8. trashResolvedConflictCopy falls back to adapter.exists() when adapter.stat() is absent at trash time
        files.set(item.originalPath, toBuffer("orig v1"));
        files.set(item.conflictPath, toBuffer("conflict v1"));
        existsMock.mockClear();
        trashLocalMock.mockClear();
        const noStatTrashPromise: Promise<boolean> =
            plugin.resolveActiveConflict(item);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(8);
        });
        (app.vault.adapter as { stat?: unknown }).stat = undefined;
        MockSetting.instances[7]?.buttons[0]?.buttonEl.click();
        await expect(noStatTrashPromise).resolves.toBe(true);
        expect(existsMock).toHaveBeenCalledWith(item.conflictPath);
        expect(trashLocalMock).toHaveBeenCalledWith(item.conflictPath);
        (app.vault.adapter as { stat?: unknown }).stat = statMock;
        expect(warnSpy).toHaveBeenCalled();
    });

    it("enforces Wave 3A lifecycle guards (clearSyncHistory post-unload, saveSettings races/finally, credentials pre-validation, migration empty slots, re-entrant onload, and recordRunWithoutSnapshot)", async () => {
        vi.useFakeTimers();
        const { app, plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
        vi.spyOn(log, "notify").mockImplementation((): void => undefined);
        vi.spyOn(log, "warn").mockImplementation((): void => undefined);

        // 1. clearSyncHistory() after onunload() returns immediately without calling store.clear()
        const clearSpy = vi
            .spyOn(SyncHistoryStore.prototype, "clear")
            .mockResolvedValue(undefined);
        plugin.onunload();
        await plugin.clearSyncHistory();
        expect(clearSpy).not.toHaveBeenCalled();

        // 2. saveSettings() after onunload() returns immediately without calling saveData()
        const saveDataSpy = vi
            .spyOn(plugin, "saveData")
            .mockResolvedValue(undefined);
        plugin.settings = createConfiguredSettings({ syncInterval: 5 });
        await plugin.saveSettings();
        expect(saveDataSpy).not.toHaveBeenCalled();

        // Reload cleanly
        vi.spyOn(plugin, "loadData").mockResolvedValue(
            createConfiguredSettings({ syncInterval: 0 })
        );
        await plugin.onload();

        // 3. Queued saveSettings() bails out before saveData() on unload/reload, and failed saveSettings() still reconciles timers in finally
        const setIntervalSpy = vi.spyOn(window, "setInterval");
        let resolveFirstSave!: () => void;
        saveDataSpy.mockReset();
        saveDataSpy
            .mockImplementationOnce(
                (): Promise<void> =>
                    new Promise<void>((resolve) => {
                        resolveFirstSave = resolve;
                    })
            )
            .mockResolvedValue(undefined);

        plugin.settings.syncInterval = 15;
        const firstSave: Promise<void> = plugin.saveSettings();
        plugin.settings.syncInterval = 30;
        const queuedSave: Promise<void> = plugin.saveSettings();
        await Promise.resolve();
        plugin.onunload();
        await plugin.onload();
        setIntervalSpy.mockClear();
        resolveFirstSave();
        await Promise.all([firstSave, queuedSave]);
        // Second queued save must NOT have called saveData(), and stale saves must NOT configure Session 2 interval
        expect(saveDataSpy).toHaveBeenCalledTimes(1);
        expect(setIntervalSpy).not.toHaveBeenCalled();

        // Failed saveSettings() still reconciles timers in finally while rejecting
        saveDataSpy.mockRejectedValueOnce(new Error("ENOSPC"));
        plugin.settings.syncInterval = 10;
        await expect(plugin.saveSettings()).rejects.toThrow("ENOSPC");
        expect(setIntervalSpy).toHaveBeenCalledWith(
            expect.any(Function),
            10 * 60 * 1000
        );

        // 4. resolveActiveCredentials validates url/username BEFORE calling secretStorage.getSecret()
        const getSecretSpy = vi.spyOn(secretStorage, "getSecret");
        for (const badSettings of [
            createConfiguredSettings({ url: "ftp://invalid.example.com" }),
            createConfiguredSettings({ url: "https://cloud.example.com?q=1" }),
            createConfiguredSettings({ username: "alice:bad" }),
            createConfiguredSettings({ username: "alice." }),
            createConfiguredSettings({
                url: 123 as unknown as string
            }),
            createConfiguredSettings({
                username: null as unknown as string
            })
        ]) {
            getSecretSpy.mockClear();
            plugin.settings = badSettings;
            expect(plugin.isConfigured()).toBe(false);
            expect(getSecretSpy).not.toHaveBeenCalled();
        }
        getSecretSpy.mockRestore();

        // 5. resolveMigrationSecretId treats unlisted undefined or whitespace-only slots as available
        const { plugin: migPlugin, secretStorage: migSecrets } =
            createTestPlugin();
        vi.spyOn(migPlugin, "saveData").mockResolvedValue(undefined);
        vi.spyOn(migSecrets, "listSecrets").mockReturnValue([]);
        const origGetSecret = migSecrets.getSecret.bind(migSecrets);
        vi.spyOn(migSecrets, "getSecret").mockImplementation((id: string) => {
            const val: string | null = origGetSecret(id);
            return val === null ? ("   " as string) : val;
        });
        vi.spyOn(migPlugin, "loadData").mockResolvedValueOnce({
            appPassword: "migrated-pw",
            url: "https://cloud.example.com",
            username: "alice"
        });
        await migPlugin.loadSettings();
        expect(migPlugin.settings.appPasswordSecret).toBe(
            DEFAULT_APP_PASSWORD_SECRET_ID
        );

        const { plugin: undefMigPlugin, secretStorage: undefMigSecrets } =
            createTestPlugin();
        vi.spyOn(undefMigPlugin, "saveData").mockResolvedValue(undefined);
        vi.spyOn(undefMigSecrets, "listSecrets").mockReturnValue([]);
        const origUndefGetSecret =
            undefMigSecrets.getSecret.bind(undefMigSecrets);
        vi.spyOn(undefMigSecrets, "getSecret").mockImplementation(
            (id: string) => {
                const val: string | null = origUndefGetSecret(id);
                return val === null
                    ? (undefined as unknown as string | null)
                    : val;
            }
        );
        vi.spyOn(undefMigPlugin, "loadData").mockResolvedValueOnce({
            appPassword: "migrated-undef-pw",
            url: "https://cloud.example.com",
            username: "alice"
        });
        await undefMigPlugin.loadSettings();
        expect(undefMigPlugin.settings.appPasswordSecret).toBe(
            DEFAULT_APP_PASSWORD_SECRET_ID
        );

        // 6. Re-entrant onload() without prior onunload() aborts active sync, active testConnection, active conflict modal, and clears existing interval
        plugin.settings = createConfiguredSettings({ syncInterval: 5 });
        saveDataSpy.mockResolvedValue(undefined);
        await plugin.saveSettings();
        const clearIntervalSpy = vi.spyOn(window, "clearInterval");

        const syncSignals: Array<AbortSignal | undefined> = [];
        let resolveStaleSync!: (res: SyncResult) => void;
        vi.spyOn(SyncEngine.prototype, "runSync").mockImplementationOnce(
            (signal?: AbortSignal): Promise<SyncResult> => {
                syncSignals.push(signal);
                return new Promise<SyncResult>((resolve) => {
                    resolveStaleSync = resolve;
                });
            }
        );
        const probeSignals: Array<AbortSignal | undefined> = [];
        let resolveStaleProbe!: (res: ConnectionCheckResult) => void;
        vi.spyOn(WebDavClient.prototype, "probeConnection").mockImplementationOnce(
            (signal?: AbortSignal): Promise<ConnectionCheckResult> => {
                probeSignals.push(signal);
                return new Promise<ConnectionCheckResult>((resolve) => {
                    resolveStaleProbe = resolve;
                });
            }
        );

        const activeSync: Promise<SyncResult | null> =
            plugin.triggerSync("manual");
        const activeProbe: Promise<boolean> = plugin.testConnection();
        expect(syncSignals[0]?.aborted).toBe(false);
        expect(probeSignals[0]?.aborted).toBe(false);

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce(
            createConfiguredSettings({ syncInterval: 0 })
        );
        await plugin.onload();
        expect(syncSignals[0]?.aborted).toBe(true);
        expect(probeSignals[0]?.aborted).toBe(true);
        expect(clearIntervalSpy).toHaveBeenCalled();

        resolveStaleSync({
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 0,
            errors: [],
            events: [],
            summary: createEmptyRunSummary(),
            timestamp: Date.now(),
            uploaded: 0
        });
        resolveStaleProbe({ baseDirExists: true, ok: true });
        await expect(activeSync).resolves.toBeNull();
        await expect(activeProbe).resolves.toBe(false);

        // Re-entrant onload() also aborts an open active conflict modal
        const encoder: TextEncoder = new TextEncoder();
        Object.assign(app.vault.adapter, {
            readBinary: vi
                .fn()
                .mockResolvedValue(encoder.encode("content").buffer),
            stat: vi.fn().mockResolvedValue({
                ctime: 1000,
                mtime: 2000,
                size: 7,
                type: "file"
            })
        });
        MockModal.instances.length = 0;
        const conflictPromise: Promise<boolean> = plugin.resolveActiveConflict({
            conflictPath: "Notes/Reenter.conflict-20261213-100000.md",
            mtime: 2000,
            originalPath: "Notes/Reenter.md",
            size: 7,
            timestampUtc: "20261213-100000"
        });
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(1);
        });
        vi.spyOn(plugin, "loadData").mockResolvedValueOnce(
            createConfiguredSettings()
        );
        await plugin.onload();
        await expect(conflictPromise).resolves.toBe(false);
        expect(MockModal.instances[0]?.isOpen).toBe(false);

        // 7. triggerSync() calls SyncHistoryStore.recordRunWithoutSnapshot() instead of recordRun()
        const recordRunSpy = vi.spyOn(SyncHistoryStore.prototype, "recordRun");
        const recordWithoutSnapshotSpy = vi
            .spyOn(SyncHistoryStore.prototype, "recordRunWithoutSnapshot")
            .mockResolvedValue(undefined);
        vi.spyOn(SyncEngine.prototype, "runSync").mockResolvedValueOnce({
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 0,
            errors: [],
            events: [],
            summary: createEmptyRunSummary(),
            timestamp: Date.now(),
            uploaded: 0
        });
        await plugin.triggerSync("manual");
        expect(recordWithoutSnapshotSpy).toHaveBeenCalledTimes(1);
        expect(recordRunSpy).not.toHaveBeenCalled();

        plugin.onunload();
    });

    it("exposes sanitized getActiveTargetId() and propagates serverTarget through SettingsStore.getResolvedClientConfig()", async () => {
        const { app, plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
        expect(plugin.getActiveTargetId()).toBe("nextcloud");

        plugin.settings = createConfiguredSettings({
            remoteBaseDir: "Vault",
            serverTarget: "webdav",
            url: "https://dav.example.com/dav",
            username: "alice"
        });
        expect(plugin.getActiveTargetId()).toBe("webdav");

        const mutableSettings: { serverTarget: unknown } = plugin.settings as unknown as {
            serverTarget: unknown;
        };
        mutableSettings.serverTarget = "unexpected";
        expect(plugin.getActiveTargetId()).toBe("nextcloud");

        const store: SettingsStore = new SettingsStore({
            getConfigDir: (): string => app.vault.configDir,
            getLifecycleVersion: (): number => 1,
            getSecretStorage: () => app.secretStorage,
            getVaultName: (): string => app.vault.getName(),
            isUnloaded: (): boolean => false,
            loadData: async (): Promise<unknown> => ({}),
            saveData: async (): Promise<void> => undefined
        });
        const davConfig: WebDavClientConfig = store.getResolvedClientConfig(
            createConfiguredSettings({
                serverTarget: "webdav",
                url: "https://dav.example.com/dav"
            }),
            "secret"
        );
        expect(davConfig.target).toBe("webdav");

        const invalidConfig: WebDavClientConfig = store.getResolvedClientConfig(
            {
                ...createConfiguredSettings(),
                serverTarget: "bad-target" as WebDavTargetId
            },
            "secret"
        );
        expect(invalidConfig.target).toBe("nextcloud");

        // End-to-end check: testConnection uses standard WebDAV endpoint when serverTarget === "webdav"
        plugin.settings = createConfiguredSettings({
            remoteBaseDir: "Vault",
            serverTarget: "webdav",
            url: "https://dav.example.com/dav",
            username: "alice"
        });
        const notifySpy = vi.spyOn(log, "notify").mockImplementation((): void => undefined);
        const requestSpy = vi
            .spyOn(obsidian, "requestUrl")
            .mockResolvedValueOnce({
                arrayBuffer: new ArrayBuffer(0),
                headers: {},
                json: {},
                status: 207,
                text: `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`
            })
            .mockResolvedValueOnce({
                arrayBuffer: new ArrayBuffer(0),
                headers: {},
                json: {},
                status: 207,
                text: `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/Vault/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`
            });
        try {
            expect(await plugin.testConnection()).toBe(true);
            expect(requestSpy).toHaveBeenCalledTimes(2);
            const firstUrl: string = (
                requestSpy.mock.calls[0]?.[0] as RequestUrlParam | undefined
            )?.url ?? "";
            expect(firstUrl).toBe("https://dav.example.com/dav/");
            expect(firstUrl).not.toContain("/remote.php/dav/");
        } finally {
            notifySpy.mockRestore();
            requestSpy.mockRestore();
        }
    });

    it("supports SettingsStore.hasSecretStorage() and storeAppPassword() reuse, allocation, verification, and error guards", () => {
        const { app, secretStorage } = createTestPlugin();
        const createStore = (
            getSecretStorage: () => App["secretStorage"] | null | undefined
        ): SettingsStore =>
            new SettingsStore({
                getConfigDir: (): string => app.vault.configDir,
                getLifecycleVersion: (): number => 1,
                getSecretStorage,
                getVaultName: (): string => app.vault.getName(),
                isUnloaded: (): boolean => false,
                loadData: async (): Promise<unknown> => ({}),
                saveData: async (): Promise<void> => undefined
            });

        const store: SettingsStore = createStore(() => app.secretStorage);
        expect(store.hasSecretStorage()).toBe(true);
        expect(createStore(() => undefined).hasSecretStorage()).toBe(false);
        expect(createStore(() => null).hasSecretStorage()).toBe(false);
        expect(
            createStore(
                () =>
                    ({ getSecret: (): null => null }) as unknown as App["secretStorage"]
            ).hasSecretStorage()
        ).toBe(false);
        expect(createStore(() => null).storeAppPassword("pw", "")).toBeNull();

        const setSpy = vi.spyOn(secretStorage, "setSecret");
        const errorSpy = vi.spyOn(log, "error").mockImplementation((): void => undefined);
        const warnSpy = vi.spyOn(log, "warn").mockImplementation((): void => undefined);

        // Empty / whitespace / control-char passwords rejected
        expect(store.storeAppPassword("", "")).toBeNull();
        expect(store.storeAppPassword("   ", "")).toBeNull();
        expect(store.storeAppPassword("bad\u0000pw", "")).toBeNull();
        expect(setSpy).not.toHaveBeenCalled();

        // Reuse and overwrite valid existing secret ID
        secretStorage.setSecret("custom-nc-id", "old-pw");
        setSpy.mockClear();
        expect(store.storeAppPassword("  new-pw  ", " custom-nc-id ")).toBe("custom-nc-id");
        expect(setSpy).toHaveBeenCalledTimes(1);
        expect(secretStorage.getSecret("custom-nc-id")).toBe("new-pw");

        // Allocate default ID when existingSecretId is empty or invalid
        expect(store.storeAppPassword("vault-a-pw", "INVALID_ID!")).toBe(
            DEFAULT_APP_PASSWORD_SECRET_ID
        );
        expect(secretStorage.getSecret(DEFAULT_APP_PASSWORD_SECRET_ID)).toBe("vault-a-pw");

        // Reuse existing slot holding the exact same password without rewriting
        setSpy.mockClear();
        expect(store.storeAppPassword("vault-a-pw", "")).toBe(
            DEFAULT_APP_PASSWORD_SECRET_ID
        );
        expect(setSpy).not.toHaveBeenCalled();

        // Allocate -2 when default slot is occupied by another vault
        expect(store.storeAppPassword("vault-b-pw", "")).toBe(
            `${DEFAULT_APP_PASSWORD_SECRET_ID}-2`
        );
        expect(secretStorage.getSecret(`${DEFAULT_APP_PASSWORD_SECRET_ID}-2`)).toBe(
            "vault-b-pw"
        );

        // Skip slot present in listSecrets() even when getSecret() returns null
        const ghostValues: Map<string, string> = new Map<string, string>();
        const listedGhostStore: SettingsStore = createStore(
            () =>
                ({
                    getSecret: (id: string): string | null =>
                        ghostValues.get(id) ?? null,
                    listSecrets: (): string[] => [DEFAULT_APP_PASSWORD_SECRET_ID],
                    setSecret: (id: string, val: string): void => {
                        ghostValues.set(id, val);
                    }
                }) as unknown as App["secretStorage"]
        );
        expect(listedGhostStore.storeAppPassword("ghost-pw", "")).toBe(
            `${DEFAULT_APP_PASSWORD_SECRET_ID}-2`
        );
        expect(ghostValues.get(`${DEFAULT_APP_PASSWORD_SECRET_ID}-2`)).toBe(
            "ghost-pw"
        );

        // Read-back mismatch fails closed without leaking secret
        const leakedSecret: string = "SUPER-SECRET-PW-999";
        const getSpy = vi.spyOn(secretStorage, "getSecret");
        getSpy.mockImplementation((id: string): string | null =>
            id === "mismatch-id" ? "different-value" : null
        );
        errorSpy.mockClear();
        expect(store.storeAppPassword(leakedSecret, "mismatch-id")).toBeNull();
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(leakedSecret);

        // Thrown setSecret error fails closed without leaking secret
        getSpy.mockRestore();
        errorSpy.mockClear();
        setSpy.mockImplementationOnce((): never => {
            throw new Error(`disk full while writing ${leakedSecret}`);
        });
        expect(store.storeAppPassword(leakedSecret, "throw-id")).toBeNull();
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(leakedSecret);

        // Exhausted 1000 slots returns null and warns without leaking secret
        const fullStore: SettingsStore = createStore(
            () =>
                ({
                    getSecret: (): string => "other-vault-secret",
                    listSecrets: (): string[] => [DEFAULT_APP_PASSWORD_SECRET_ID],
                    setSecret: vi.fn()
                }) as unknown as App["secretStorage"]
        );
        expect(fullStore.storeAppPassword(leakedSecret, "")).toBeNull();
        expect(warnSpy).toHaveBeenCalled();
        expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(leakedSecret);
    });

    it("orchestrates Nextcloud Login Flow v2 signInWithNextcloud() and cancelSignIn() safely across lifecycle and errors", async () => {
        const makeResp = (status: number, text: string): RequestUrlResponse => ({
            arrayBuffer: new ArrayBuffer(0),
            headers: {},
            json: {},
            status,
            text
        });
        const makePendingPromise = (): RequestUrlResponsePromise => {
            const p: Promise<RequestUrlResponse> = new Promise<RequestUrlResponse>(
                () => undefined
            );
            return Object.assign(p, {
                arrayBuffer: new Promise<ArrayBuffer>(() => undefined),
                json: new Promise<unknown>(() => undefined),
                text: new Promise<string>(() => undefined)
            });
        };
        const initJson: string = JSON.stringify({
            login: "https://cloud.example.com/login/v2/flow/flow-tok",
            poll: {
                endpoint: "https://cloud.example.com/login/v2/poll",
                token: "poll-tok-secret"
            }
        });
        const credsJson: string = JSON.stringify({
            appPassword: "generated-app-password",
            loginName: "alice",
            server: "https://cloud.example.com/nextcloud"
        });

        // 1. Pre-flight guards: webdav target, missing SecretStorage, invalid URL, pre-aborted
        const { plugin: noStoragePlugin } = createTestPlugin("MyVault", ".obsidian", false);
        const notifySpy = vi.spyOn(log, "notify").mockImplementation((): void => undefined);
        const errorSpy = vi.spyOn(log, "error").mockImplementation((): void => undefined);
        const requestSpy = vi.spyOn(obsidian, "requestUrl");
        noStoragePlugin.settings.url = "https://cloud.example.com";
        expect(await noStoragePlugin.signInWithNextcloud()).toBe(false);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Obsidian 1.13.2 or newer is required for secure password storage."
        );
        expect(requestSpy).not.toHaveBeenCalled();

        const { plugin, secretStorage } = createTestPlugin();
        const saveDataSpy = vi.spyOn(plugin, "saveData").mockResolvedValue(undefined);
        const openSpy = vi.spyOn(window, "open").mockReturnValue(null);

        notifySpy.mockClear();
        plugin.settings.serverTarget = "webdav";
        plugin.settings.url = "https://dav.example.com";
        expect(await plugin.signInWithNextcloud()).toBe(false);
        expect(notifySpy).not.toHaveBeenCalled();

        plugin.settings.serverTarget = "nextcloud";
        plugin.settings.url = "ftp://bad.example.com";
        expect(await plugin.signInWithNextcloud()).toBe(false);
        expect(notifySpy).toHaveBeenLastCalledWith("Enter a valid server URL first.");

        notifySpy.mockClear();
        plugin.settings.url = "https://cloud.example.com";
        const preAborted: AbortController = new AbortController();
        preAborted.abort();
        expect(await plugin.signInWithNextcloud(preAborted.signal)).toBe(false);
        expect(notifySpy).not.toHaveBeenCalled();
        expect(requestSpy).not.toHaveBeenCalled();

        // 2. Happy path: window.open returning null is tolerated, secret stored outside data.json, remoteBaseDir preserved
        plugin.settings.remoteBaseDir = "KeepMe";
        plugin.settings.syncInterval = 15;
        requestSpy
            .mockResolvedValueOnce(makeResp(200, initJson))
            .mockResolvedValueOnce(makeResp(200, credsJson));
        expect(await plugin.signInWithNextcloud()).toBe(true);
        expect(openSpy).toHaveBeenCalledWith(
            "https://cloud.example.com/login/v2/flow/flow-tok",
            "_blank",
            "noopener,noreferrer"
        );
        expect(secretStorage.getSecret(DEFAULT_APP_PASSWORD_SECRET_ID)).toBe(
            "generated-app-password"
        );
        expect(plugin.settings.url).toBe("https://cloud.example.com/nextcloud");
        expect(plugin.settings.username).toBe("alice");
        expect(plugin.settings.appPasswordSecret).toBe(DEFAULT_APP_PASSWORD_SECRET_ID);
        expect(plugin.settings.remoteBaseDir).toBe("KeepMe");
        expect(plugin.settings.syncInterval).toBe(15);
        expect(saveDataSpy).toHaveBeenCalledTimes(1);
        const savedPayload: Record<string, unknown> = saveDataSpy.mock.calls[0]?.[0] as Record<
            string,
            unknown
        >;
        expect(Object.hasOwn(savedPayload, "appPassword")).toBe(false);
        expect(JSON.stringify(savedPayload)).not.toContain("generated-app-password");
        expect(notifySpy).toHaveBeenCalledWith("Complete Nextcloud sign-in in your browser.");
        expect(notifySpy).toHaveBeenCalledWith("Signed in to Nextcloud.");

        // 3. window.open throwing logs fixed message without raw err or loginUrl/pollToken
        errorSpy.mockClear();
        notifySpy.mockClear();
        plugin.settings.url = "https://cloud.example.com";
        requestSpy.mockResolvedValueOnce(makeResp(200, initJson));
        openSpy.mockImplementationOnce((): never => {
            throw new Error("raw-open-error-secret");
        });
        expect(await plugin.signInWithNextcloud()).toBe(false);
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(errorSpy).toHaveBeenCalledWith("Failed to open Nextcloud sign-in page.");
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Could not open the sign-in page in your browser."
        );

        // Also when window.open is unavailable
        errorSpy.mockClear();
        notifySpy.mockClear();
        const savedOpen = window.open;
        Object.defineProperty(window, "open", {
            configurable: true,
            value: undefined,
            writable: true
        });
        try {
            requestSpy.mockResolvedValueOnce(makeResp(200, initJson));
            expect(await plugin.signInWithNextcloud()).toBe(false);
            expect(errorSpy).toHaveBeenCalledWith("Failed to open Nextcloud sign-in page.");
            expect(notifySpy).toHaveBeenLastCalledWith(
                "Could not open the sign-in page in your browser."
            );
        } finally {
            Object.defineProperty(window, "open", {
                configurable: true,
                value: savedOpen,
                writable: true
            });
        }

        // 4. storeAppPassword failure does not mutate settings
        notifySpy.mockClear();
        plugin.settings.url = "https://cloud.example.com";
        plugin.settings.username = "orig";
        plugin.settings.appPasswordSecret = "orig-secret";
        vi.spyOn(secretStorage, "setSecret").mockImplementationOnce((): never => {
            throw new Error("write blocked");
        });
        requestSpy
            .mockResolvedValueOnce(makeResp(200, initJson))
            .mockResolvedValueOnce(makeResp(200, credsJson));
        expect(await plugin.signInWithNextcloud()).toBe(false);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Could not store the app password in secret storage."
        );
        expect(plugin.settings.url).toBe("https://cloud.example.com");
        expect(plugin.settings.username).toBe("orig");
        expect(plugin.settings.appPasswordSecret).toBe("orig-secret");

        // 5. saveSettings() rejection rolls back in-memory url, username, and appPasswordSecret
        notifySpy.mockClear();
        errorSpy.mockClear();
        saveDataSpy.mockRejectedValueOnce(new Error("disk error"));
        requestSpy
            .mockResolvedValueOnce(makeResp(200, initJson))
            .mockResolvedValueOnce(makeResp(200, credsJson));
        expect(await plugin.signInWithNextcloud()).toBe(false);
        expect(plugin.settings.url).toBe("https://cloud.example.com");
        expect(plugin.settings.username).toBe("orig");
        expect(plugin.settings.appPasswordSecret).toBe("orig-secret");
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Sign-in failed: could not save settings."
        );
        expect(errorSpy).toHaveBeenCalled();

        // 6. Overlapping call cancels prior flow silently; cancelSignIn() cancels active flow silently
        notifySpy.mockClear();
        requestSpy
            .mockImplementationOnce(makePendingPromise)
            .mockImplementationOnce(makePendingPromise);
        const firstFlow: Promise<boolean> = plugin.signInWithNextcloud();
        const secondFlow: Promise<boolean> = plugin.signInWithNextcloud();
        expect(await firstFlow).toBe(false);
        plugin.cancelSignIn();
        expect(await secondFlow).toBe(false);
        expect(notifySpy).not.toHaveBeenCalled();

        // 7. Synchronous externalSignal abort triggered inside cancelSignIn() aborts cleanly before initiating
        const extAbort: AbortController = new AbortController();
        requestSpy.mockClear();
        const origCancel = plugin.cancelSignIn.bind(plugin);
        vi.spyOn(plugin, "cancelSignIn").mockImplementationOnce((): void => {
            origCancel();
            extAbort.abort();
        });
        expect(await plugin.signInWithNextcloud(extAbort.signal)).toBe(false);
        expect(requestSpy).not.toHaveBeenCalled();

        // 8. Target switched to "webdav" mid-poll returns false silently without storing secret
        notifySpy.mockClear();
        const setSecretCheck = vi.spyOn(secretStorage, "setSecret");
        setSecretCheck.mockClear();
        requestSpy
            .mockResolvedValueOnce(makeResp(200, initJson))
            .mockImplementationOnce((): RequestUrlResponsePromise => {
                plugin.settings.serverTarget = "webdav";
                const p: Promise<RequestUrlResponse> = Promise.resolve(makeResp(200, credsJson));
                return Object.assign(p, {
                    arrayBuffer: Promise.resolve(new ArrayBuffer(0)),
                    json: Promise.resolve({}),
                    text: Promise.resolve(credsJson)
                });
            });
        expect(await plugin.signInWithNextcloud()).toBe(false);
        expect(setSecretCheck).not.toHaveBeenCalled();
        expect(notifySpy).not.toHaveBeenCalledWith("Signed in to Nextcloud.");
        plugin.settings.serverTarget = "nextcloud";

        // 9. Timeout and initiation failure notify appropriately
        notifySpy.mockClear();
        errorSpy.mockClear();
        requestSpy.mockResolvedValueOnce(makeResp(500, "err"));
        expect(await plugin.signInWithNextcloud()).toBe(false);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Sign-in failed: Nextcloud sign-in initiation failed (HTTP 500)"
        );

        notifySpy.mockClear();
        vi.useFakeTimers();
        requestSpy.mockImplementationOnce(makePendingPromise);
        const timedOutFlow: Promise<boolean> = plugin.signInWithNextcloud();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(await timedOutFlow).toBe(false);
        expect(notifySpy).toHaveBeenLastCalledWith("Nextcloud sign-in timed out.");
        vi.useRealTimers();

        // 10. onload() and onunload() cancel active sign-in silently, and unloaded plugin rejects silently
        notifySpy.mockClear();
        vi.spyOn(plugin, "loadData").mockResolvedValue({});
        requestSpy.mockImplementationOnce(makePendingPromise);
        const reloadFlow: Promise<boolean> = plugin.signInWithNextcloud();
        await plugin.onload();
        expect(await reloadFlow).toBe(false);
        expect(notifySpy).not.toHaveBeenCalled();

        plugin.settings.url = "https://cloud.example.com";
        requestSpy.mockImplementationOnce(makePendingPromise);
        const unloadFlow: Promise<boolean> = plugin.signInWithNextcloud();
        plugin.onunload();
        expect(await unloadFlow).toBe(false);
        expect(notifySpy).not.toHaveBeenCalled();
        expect(await plugin.signInWithNextcloud()).toBe(false);

        // 11. Stale lifecycleVersion when saveSettings() resolves suppresses success notice
        const { plugin: stalePlugin } = createTestPlugin();
        vi.spyOn(stalePlugin, "loadData").mockResolvedValue({});
        let resolveSave: () => void = (): void => undefined;
        let markSaveStarted: () => void = (): void => undefined;
        const saveStarted: Promise<void> = new Promise<void>((resolve) => {
            markSaveStarted = resolve;
        });
        const staleSaveSpy = vi.spyOn(stalePlugin, "saveData").mockImplementationOnce(
            (): Promise<void> => {
                markSaveStarted();
                return new Promise<void>((resolve) => {
                    resolveSave = resolve;
                });
            }
        );
        stalePlugin.settings.url = "https://cloud.example.com";
        notifySpy.mockClear();
        requestSpy
            .mockResolvedValueOnce(makeResp(200, initJson))
            .mockResolvedValueOnce(makeResp(200, credsJson));
        const staleFlow: Promise<boolean> = stalePlugin.signInWithNextcloud();
        await saveStarted;
        expect(staleSaveSpy).toHaveBeenCalledTimes(1);
        await stalePlugin.onload();
        resolveSave();
        expect(await staleFlow).toBe(false);
        expect(notifySpy).not.toHaveBeenCalledWith("Signed in to Nextcloud.");

        // 12. Stale lifecycleVersion when saveSettings() rejects does not roll back reloaded settings or notify
        vi.spyOn(stalePlugin, "loadData").mockResolvedValue({
            appPasswordSecret: "reloaded-secret",
            url: "https://reloaded.example.com",
            username: "reloaded"
        });
        let rejectSave: (err: Error) => void = (): void => undefined;
        let markRejectSaveStarted: () => void = (): void => undefined;
        const rejectSaveStarted: Promise<void> = new Promise<void>((resolve) => {
            markRejectSaveStarted = resolve;
        });
        vi.spyOn(stalePlugin, "saveData").mockImplementationOnce(
            (): Promise<void> => {
                markRejectSaveStarted();
                return new Promise<void>((_resolve, reject) => {
                    rejectSave = reject;
                });
            }
        );
        stalePlugin.settings.url = "https://cloud.example.com";
        stalePlugin.settings.username = "before-reload";
        stalePlugin.settings.appPasswordSecret = "before-secret";
        notifySpy.mockClear();
        errorSpy.mockClear();
        requestSpy
            .mockResolvedValueOnce(makeResp(200, initJson))
            .mockResolvedValueOnce(makeResp(200, credsJson));
        const staleRejectFlow: Promise<boolean> = stalePlugin.signInWithNextcloud();
        await rejectSaveStarted;
        await stalePlugin.onload();
        rejectSave(new Error("stale disk failure"));
        expect(await staleRejectFlow).toBe(false);
        expect(stalePlugin.settings.url).toBe("https://reloaded.example.com");
        expect(stalePlugin.settings.username).toBe("reloaded");
        expect(stalePlugin.settings.appPasswordSecret).toBe("reloaded-secret");
        expect(notifySpy).not.toHaveBeenCalledWith(
            "Sign-in failed: could not save settings."
        );
        expect(errorSpy).not.toHaveBeenCalled();

        // 13. Empty-message unexpected error in signInWithNextcloud notifies fallback
        notifySpy.mockClear();
        stalePlugin.settings.url = "https://cloud.example.com";
        requestSpy.mockResolvedValueOnce(makeResp(200, initJson));
        const loginFlowRef = (
            stalePlugin as unknown as {
                loginFlow: { openLoginFlowPage: (url: string) => boolean };
            }
        ).loginFlow;
        vi.spyOn(loginFlowRef, "openLoginFlowPage").mockImplementationOnce(
            (): never => {
                throw new Error("   ");
            }
        );
        expect(await stalePlugin.signInWithNextcloud()).toBe(false);
        expect(notifySpy).toHaveBeenLastCalledWith("Sign-in failed.");
        stalePlugin.onunload();
    });

    it("surfaces formatted Nextcloud storage quota in testConnection() while keeping static notices on unlimited, absent, error, or standard WebDAV", async () => {
        const { plugin, secretStorage } = createTestPlugin("MyVault");
        secretStorage.setSecret(
            DEFAULT_APP_PASSWORD_SECRET_ID,
            "app-password-123"
        );
        plugin.settings = createConfiguredSettings({
            remoteBaseDir: "Vault"
        });
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        const debugSpy = vi
            .spyOn(log, "debug")
            .mockImplementation((): void => undefined);
        const probeSpy = vi.spyOn(WebDavClient.prototype, "probeConnection");
        const quotaSpy = vi.spyOn(WebDavClient.prototype, "getQuota");

        // 1. Formatted available space when baseDirExists is true
        probeSpy.mockResolvedValueOnce({ baseDirExists: true, ok: true });
        quotaSpy.mockResolvedValueOnce({
            availableBytes: 45_634_027_520,
            usedBytes: 1_048_576
        });
        expect(await plugin.testConnection()).toBe(true);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Connection to Nextcloud WebDAV succeeded (42.50 GB available)."
        );

        // 2. Exact 0 B available when baseDirExists is false
        probeSpy.mockResolvedValueOnce({ baseDirExists: false, ok: true });
        quotaSpy.mockResolvedValueOnce({ availableBytes: 0, usedBytes: 1024 });
        expect(await plugin.testConnection()).toBe(true);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Connection succeeded (0 B available); remote base directory will be created on first sync."
        );

        // 3. Unlimited (availableBytes: null) and absent (null) preserve exact static notices
        probeSpy.mockResolvedValueOnce({ baseDirExists: true, ok: true });
        quotaSpy.mockResolvedValueOnce({
            availableBytes: null,
            usedBytes: 5000
        });
        expect(await plugin.testConnection()).toBe(true);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Connection to Nextcloud WebDAV succeeded."
        );

        probeSpy.mockResolvedValueOnce({ baseDirExists: false, ok: true });
        quotaSpy.mockResolvedValueOnce(null);
        expect(await plugin.testConnection()).toBe(true);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Connection succeeded; remote base directory will be created on first sync."
        );

        // 4. Non-cancel error in getQuota logs debug and preserves static success notice
        probeSpy.mockResolvedValueOnce({ baseDirExists: false, ok: true });
        quotaSpy.mockRejectedValueOnce(new Error("Temporary quota timeout"));
        expect(await plugin.testConnection()).toBe(true);
        expect(debugSpy).toHaveBeenCalledWith(
            "Storage quota probe failed:",
            expect.any(Error)
        );
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Connection succeeded; remote base directory will be created on first sync."
        );

        // 5. Standard WebDAV target skips getQuota completely
        plugin.settings.serverTarget = "webdav";
        plugin.settings.url = "https://dav.example.com/dav";
        probeSpy.mockResolvedValueOnce({ baseDirExists: true, ok: true });
        quotaSpy.mockClear();
        expect(await plugin.testConnection()).toBe(true);
        expect(quotaSpy).not.toHaveBeenCalled();
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Connection to Nextcloud WebDAV succeeded."
        );
        plugin.settings.serverTarget = "nextcloud";
        plugin.settings.url = "https://cloud.example.com";

        // 6. External abort during getQuota returns false without notice
        const extAbort: AbortController = new AbortController();
        let resolveQuota: (value: RemoteQuotaInfo | null) => void = (): void =>
            undefined;
        probeSpy.mockResolvedValueOnce({ baseDirExists: true, ok: true });
        quotaSpy.mockImplementationOnce(
            (): Promise<RemoteQuotaInfo | null> =>
                new Promise<RemoteQuotaInfo | null>((resolve) => {
                    resolveQuota = resolve;
                })
        );
        notifySpy.mockClear();
        const abortPromise: Promise<boolean> = plugin.testConnection(
            extAbort.signal
        );
        await Promise.resolve();
        await Promise.resolve();
        extAbort.abort();
        resolveQuota({ availableBytes: 1024, usedBytes: 0 });
        expect(await abortPromise).toBe(false);
        expect(notifySpy).not.toHaveBeenCalled();

        // 7. Unload during getQuota rejection with SyncCancelledError returns false without notice
        probeSpy.mockResolvedValueOnce({ baseDirExists: true, ok: true });
        quotaSpy.mockRejectedValueOnce(new SyncCancelledError());
        notifySpy.mockClear();
        expect(await plugin.testConnection()).toBe(false);
        expect(notifySpy).not.toHaveBeenCalled();

        // 8. notifyTestConnectionResult rejects negative, NaN, and Infinity availableBytes cleanly
        for (const invalidAvailable of [
            -1,
            Number.NaN,
            Number.POSITIVE_INFINITY,
            Number.NEGATIVE_INFINITY
        ]) {
            notifySpy.mockClear();
            expect(
                notifyTestConnectionResult(
                    { baseDirExists: true, ok: true },
                    { availableBytes: invalidAvailable, usedBytes: 0 }
                )
            ).toBe(true);
            expect(notifySpy).toHaveBeenLastCalledWith(
                "Connection to Nextcloud WebDAV succeeded."
            );
        }
    });

    it("guards browseRemoteFolders() credentials, unexpected errors, and unload/reload aborts cleanly", async () => {
        const { plugin, secretStorage } = createTestPlugin("MyVault");
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        const errorSpy = vi
            .spyOn(log, "error")
            .mockImplementation((): void => undefined);

        // 1. Unconfigured, missing secret, missing SecretStorage, and pre-aborted
        expect(await plugin.browseRemoteFolders()).toBeNull();
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Configure server URL, username, and app password first."
        );

        plugin.settings = createConfiguredSettings({ remoteBaseDir: "Vault" });
        expect(await plugin.browseRemoteFolders()).toBeNull();
        expect(notifySpy).toHaveBeenLastCalledWith(
            "App password secret was not found in secret storage."
        );

        const { plugin: noSecretPlugin } = createTestPlugin(
            "MyVault",
            ".obsidian",
            false
        );
        noSecretPlugin.settings = createConfiguredSettings();
        expect(await noSecretPlugin.browseRemoteFolders()).toBeNull();
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Obsidian 1.13.2 or newer is required for secure password storage."
        );

        secretStorage.setSecret(
            DEFAULT_APP_PASSWORD_SECRET_ID,
            "app-password-123"
        );
        const preAborted: AbortController = new AbortController();
        preAborted.abort();
        expect(
            await plugin.browseRemoteFolders("Vault", preAborted.signal)
        ).toBeNull();

        // 2. Happy path: opens modal, selects folder, returns normalized path
        MockModal.instances.length = 0;
        MockSetting.instances.length = 0;
        const listSpy = vi
            .spyOn(WebDavClient.prototype, "listDirectories")
            .mockResolvedValueOnce([
                {
                    etag: "",
                    href: "/remote.php/dav/files/alice/Vault/Sub/",
                    isDirectory: true,
                    mtime: 0,
                    path: "Vault/Sub",
                    size: 0
                }
            ]);
        const browsePromise: Promise<string | null> =
            plugin.browseRemoteFolders("Vault");
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        const selectBtn = MockSetting.instances[0]?.buttons[1];
        expect(selectBtn?.disabled).toBe(false);
        selectBtn?.buttonEl.click();
        expect(await browsePromise).toBe("Vault");
        expect(listSpy).toHaveBeenCalledWith("Vault", expect.any(AbortSignal));

        // 3. Unexpected client/modal error logs error, notifies redacted Notice, and detaches external abort listener
        notifySpy.mockRestore();
        errorSpy.mockClear();
        const noticeMessages: string[] = [];
        const noticeSpy = vi
            .spyOn(obsidian, "Notice")
            .mockImplementation(function (
                this: obsidian.Notice,
                message: string | DocumentFragment
            ): obsidian.Notice {
                noticeMessages.push(String(message));
                return this;
            });
        const badUrlPlugin = createTestPlugin("MyVault");
        badUrlPlugin.secretStorage.setSecret(
            DEFAULT_APP_PASSWORD_SECRET_ID,
            "app-password-123"
        );
        badUrlPlugin.plugin.settings = createConfiguredSettings();
        const errSignalController: AbortController = new AbortController();
        const errRemoveSpy = vi.spyOn(
            errSignalController.signal,
            "removeEventListener"
        );
        const openSpy = vi
            .spyOn(MockModal.prototype, "open")
            .mockImplementationOnce((): never => {
                throw new Error(
                    "Modal crash at https://alice:topsecret@cloud.example.com/dav"
                );
            });
        expect(
            await badUrlPlugin.plugin.browseRemoteFolders(
                "Vault",
                errSignalController.signal
            )
        ).toBeNull();
        expect(errorSpy).toHaveBeenCalledWith(
            "Remote folder browser failed:",
            expect.any(Error)
        );
        expect(noticeMessages).toHaveLength(1);
        expect(noticeMessages[0]).toContain("Could not open folder browser:");
        expect(noticeMessages[0]).not.toContain("topsecret");
        expect(errRemoveSpy).toHaveBeenCalledWith(
            "abort",
            expect.any(Function)
        );
        openSpy.mockRestore();
        noticeSpy.mockRestore();
        badUrlPlugin.plugin.onunload();

        // 4. onunload() and re-entrant onload() abort an open browse modal cleanly
        const unloadSignals: AbortSignal[] = [];
        listSpy.mockImplementationOnce(
            (_dir?: string, signal?: AbortSignal): Promise<RemoteItem[]> => {
                if (signal !== undefined) {
                    unloadSignals.push(signal);
                }
                return new Promise<RemoteItem[]>(() => undefined);
            }
        );
        MockModal.instances.length = 0;
        const unloadBrowse: Promise<string | null> =
            plugin.browseRemoteFolders("Vault");
        await Promise.resolve();
        expect(unloadSignals[0]?.aborted).toBe(false);
        plugin.onunload();
        expect(unloadSignals[0]?.aborted).toBe(true);
        expect(await unloadBrowse).toBeNull();

        await plugin.onload();
        plugin.settings = createConfiguredSettings({ remoteBaseDir: "Vault" });
        const reloadSignals: AbortSignal[] = [];
        listSpy.mockImplementationOnce(
            (_dir?: string, signal?: AbortSignal): Promise<RemoteItem[]> => {
                if (signal !== undefined) {
                    reloadSignals.push(signal);
                }
                return new Promise<RemoteItem[]>(() => undefined);
            }
        );
        const reloadBrowse: Promise<string | null> =
            plugin.browseRemoteFolders("Vault");
        await Promise.resolve();
        expect(reloadSignals[0]?.aborted).toBe(false);
        vi.spyOn(plugin, "loadData").mockResolvedValueOnce(
            createConfiguredSettings({ remoteBaseDir: "Vault" })
        );
        await plugin.onload();
        expect(reloadSignals[0]?.aborted).toBe(true);
        expect(await reloadBrowse).toBeNull();
        plugin.onunload();
    });

    it("appends conditional renamed count to sync completion and cancellation toasts while preserving zero-rename wording and notifying on rename-only auto-sync", async () => {
        const { plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
        await plugin.onload();
        plugin.settings = createConfiguredSettings();
        vi.spyOn(
            SyncHistoryStore.prototype,
            "recordRunWithoutSnapshot"
        ).mockResolvedValue(undefined);
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);

        // 1. Zero-rename manual sync keeps exact existing toast wording
        const fixedTimestamp: number = 1_760_000_000_000;
        vi.spyOn(SyncEngine.prototype, "runSync").mockResolvedValueOnce({
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 1,
            errors: [],
            events: [],
            renamedLocal: 0,
            summary: { ...createEmptyRunSummary(), downloaded: 1 },
            timestamp: fixedTimestamp,
            uploaded: 2
        });
        await plugin.triggerSync("manual");
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Sync complete (up: 2, down: 1, conflicts: 0, del: 0)."
        );

        // 2. Rename-only auto sync counts as visible change and appends ", renamed: 3"
        notifySpy.mockClear();
        vi.spyOn(SyncEngine.prototype, "runSync").mockResolvedValueOnce({
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 0,
            errors: [],
            events: [
                {
                    isDirectory: false,
                    kind: "rename_local",
                    oldPath: "a.md",
                    path: "b.md",
                    size: 10
                }
            ],
            renamedLocal: 3,
            summary: { ...createEmptyRunSummary(), renamedLocal: 3 },
            timestamp: fixedTimestamp,
            uploaded: 0
        });
        await plugin.triggerSync("auto");
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Sync complete (up: 0, down: 0, conflicts: 0, del: 0, renamed: 3)."
        );

        // 3. Cancelled sync with partial renames appends ", renamed: 2"
        notifySpy.mockClear();
        vi.spyOn(SyncEngine.prototype, "runSync").mockResolvedValueOnce({
            cancelled: true,
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 0,
            errors: [],
            events: [],
            renamedLocal: 2,
            summary: { ...createEmptyRunSummary(), renamedLocal: 2 },
            timestamp: fixedTimestamp,
            uploaded: 0
        });
        await plugin.triggerSync("manual");
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Sync cancelled (up: 0, down: 0, conflicts: 0, del: 0, renamed: 2)."
        );

        plugin.onunload();
    });

    it("forwards SyncRunOptions from force-full-scan and triggerSync() to SyncEngine.runSync()", async () => {
        const { plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
        const commands: Command[] = [];
        vi.spyOn(plugin, "addCommand").mockImplementation(
            (cmd: Command): Command => {
                commands.push(cmd);
                return cmd;
            }
        );
        await plugin.onload();
        plugin.settings = createConfiguredSettings();
        vi.spyOn(
            SyncHistoryStore.prototype,
            "recordRunWithoutSnapshot"
        ).mockResolvedValue(undefined);
        vi.spyOn(log, "notify").mockImplementation((): void => undefined);
        const runSyncSpy = vi
            .spyOn(SyncEngine.prototype, "runSync")
            .mockResolvedValue({
                conflictsResolved: 0,
                deletedLocal: 0,
                deletedRemote: 0,
                downloaded: 0,
                errors: [],
                events: [],
                summary: createEmptyRunSummary(),
                timestamp: Date.now(),
                uploaded: 0
            });

        await plugin.triggerSync("manual", { forceFullWalk: true });
        expect(runSyncSpy).toHaveBeenCalledTimes(1);
        expect(runSyncSpy.mock.calls[0]?.[1]).toEqual({ forceFullWalk: true });

        const forceCmd: Command | undefined = commands.find(
            (c: Command) => c.id === "force-full-scan"
        );
        expect(forceCmd).toBeDefined();
        forceCmd?.callback?.();
        await vi.waitFor(() => {
            expect(runSyncSpy).toHaveBeenCalledTimes(2);
            expect(plugin.isSyncing).toBe(false);
        });
        expect(runSyncSpy.mock.calls[1]?.[1]).toEqual({ forceFullWalk: true });

        await plugin.triggerSync("manual");
        expect(runSyncSpy).toHaveBeenCalledTimes(3);
        expect(runSyncSpy.mock.calls[2]?.[1]).toBeUndefined();

        plugin.onunload();
    });

    it("guards resetSyncIndex() against active sync, conflict resolution, duplicate modals, unload, TOCTOU races, concurrent sync starts, and storage errors", async () => {
        const { plugin, secretStorage } = createTestPlugin();
        await plugin.onload();
        // Deliberately leave plugin unconfigured to verify offline / unconfigured reset works
        plugin.settings = { ...DEFAULT_SETTINGS };
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        const errorSpy = vi
            .spyOn(log, "error")
            .mockImplementation((): void => undefined);
        const historyClearSpy = vi.spyOn(SyncHistoryStore.prototype, "clear");

        // 1. Blocks during active sync
        plugin.isSyncing = true;
        expect(await plugin.resetSyncIndex()).toBe(false);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Wait for synchronization to finish before resetting the local sync index."
        );
        expect(MockModal.instances.length).toBe(0);
        plugin.isSyncing = false;

        // 2. Blocks during conflict resolution
        const activeConflictsInternal = (
            plugin as unknown as {
                activeConflicts: { resolvingConflict: boolean };
            }
        ).activeConflicts;
        activeConflictsInternal.resolvingConflict = true;
        expect(await plugin.resetSyncIndex()).toBe(false);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Finish resolving conflicts before resetting the local sync index."
        );
        expect(MockModal.instances.length).toBe(0);
        activeConflictsInternal.resolvingConflict = false;

        // 3. Prevents duplicate modals and succeeds unconfigured while leaving sync history untouched
        const clearSpy = vi
            .spyOn(SyncStateStore.prototype, "clear")
            .mockResolvedValue(undefined);
        const firstReset: Promise<boolean> = plugin.resetSyncIndex();
        expect(MockModal.instances.length).toBe(1);
        expect(await plugin.resetSyncIndex()).toBe(false);
        expect(MockModal.instances.length).toBe(1);
        MockSetting.instances[0]?.buttons[1]?.buttonEl.click();
        expect(await firstReset).toBe(true);
        expect(clearSpy).toHaveBeenCalledTimes(1);
        expect(historyClearSpy).not.toHaveBeenCalled();
        expect(notifySpy).toHaveBeenLastCalledWith("Local sync index reset.");

        // 4. Post-confirmation TOCTOU race: sync or conflict resolution starts before user confirms
        MockModal.instances.length = 0;
        MockSetting.instances.length = 0;
        const toctouReset: Promise<boolean> = plugin.resetSyncIndex();
        plugin.isSyncing = true;
        MockSetting.instances[0]?.buttons[1]?.buttonEl.click();
        expect(await toctouReset).toBe(false);
        expect(clearSpy).toHaveBeenCalledTimes(1);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Wait for synchronization to finish before resetting the local sync index."
        );
        plugin.isSyncing = false;

        MockModal.instances.length = 0;
        MockSetting.instances.length = 0;
        const toctouConflictReset: Promise<boolean> = plugin.resetSyncIndex();
        activeConflictsInternal.resolvingConflict = true;
        MockSetting.instances[0]?.buttons[1]?.buttonEl.click();
        expect(await toctouConflictReset).toBe(false);
        expect(clearSpy).toHaveBeenCalledTimes(1);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Finish resolving conflicts before resetting the local sync index."
        );
        activeConflictsInternal.resolvingConflict = false;

        // 5. Blocks triggerSync (manual + auto) and triggerTargetedSync while stateStore.clear() is in flight
        MockModal.instances.length = 0;
        MockSetting.instances.length = 0;
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
        plugin.settings = createConfiguredSettings({ enableRealtimeSync: true });
        const clearDeferred: { resolve: (() => void) | null } = {
            resolve: null
        };
        clearSpy.mockImplementationOnce(
            (): Promise<void> =>
                new Promise<void>((resolve: () => void): void => {
                    clearDeferred.resolve = resolve;
                })
        );
        const runSyncSpy = vi.spyOn(SyncEngine.prototype, "runSync");
        const targetedSpy = vi.spyOn(SyncEngine.prototype, "runTargetedSync");
        const inflightReset: Promise<boolean> = plugin.resetSyncIndex();
        MockSetting.instances[0]?.buttons[1]?.buttonEl.click();
        await vi.waitFor(() => {
            expect(clearDeferred.resolve).not.toBeNull();
        });

        expect(await plugin.triggerSync("manual")).toBeNull();
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Local sync index reset is in progress."
        );
        notifySpy.mockClear();
        expect(await plugin.triggerSync("auto")).toBeNull();
        expect(notifySpy).not.toHaveBeenCalled();
        expect(
            await plugin.triggerTargetedSync([
                { isDirectory: false, path: "a.md", timestamp: Date.now(), type: "modify" }
            ])
        ).toBeNull();
        expect(runSyncSpy).not.toHaveBeenCalled();
        expect(targetedSpy).not.toHaveBeenCalled();

        clearDeferred.resolve?.();
        expect(await inflightReset).toBe(true);
        expect(notifySpy).toHaveBeenLastCalledWith("Local sync index reset.");

        // 6. Storage error notifies failure, logs error, returns false, and unblocks future operations
        MockModal.instances.length = 0;
        MockSetting.instances.length = 0;
        clearSpy.mockRejectedValueOnce(new Error("Disk full"));
        const failedReset: Promise<boolean> = plugin.resetSyncIndex();
        MockSetting.instances[0]?.buttons[1]?.buttonEl.click();
        expect(await failedReset).toBe(false);
        expect(errorSpy).toHaveBeenCalledWith(
            "Failed to reset local sync index:",
            expect.any(Error)
        );
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Failed to reset local sync index."
        );

        // 7. onunload() aborts open confirmation modal without clearing state
        MockModal.instances.length = 0;
        MockSetting.instances.length = 0;
        clearSpy.mockClear();
        const unloadReset: Promise<boolean> = plugin.resetSyncIndex();
        expect(MockModal.instances[0]?.isOpen).toBe(true);
        plugin.onunload();
        expect(MockModal.instances[0]?.isOpen).toBe(false);
        expect(await unloadReset).toBe(false);
        expect(clearSpy).not.toHaveBeenCalled();

        // 8. Stale in-flight clear() settling after unload+reload does not notify or clear new lifecycle's reset lock
        await plugin.onload();
        plugin.settings = createConfiguredSettings({ enableRealtimeSync: true });
        MockModal.instances.length = 0;
        MockSetting.instances.length = 0;
        notifySpy.mockClear();
        const staleClearDeferred: { resolve: (() => void) | null } = {
            resolve: null
        };
        const reloadedClearDeferred: { resolve: (() => void) | null } = {
            resolve: null
        };
        clearSpy
            .mockImplementationOnce(
                (): Promise<void> =>
                    new Promise<void>((resolve: () => void): void => {
                        staleClearDeferred.resolve = resolve;
                    })
            )
            .mockImplementationOnce(
                (): Promise<void> =>
                    new Promise<void>((resolve: () => void): void => {
                        reloadedClearDeferred.resolve = resolve;
                    })
            );
        const staleReset: Promise<boolean> = plugin.resetSyncIndex();
        MockSetting.instances[0]?.buttons[1]?.buttonEl.click();
        await vi.waitFor(() => {
            expect(staleClearDeferred.resolve).not.toBeNull();
        });

        plugin.onunload();
        await plugin.onload();
        plugin.settings = createConfiguredSettings({ enableRealtimeSync: true });
        MockModal.instances.length = 0;
        MockSetting.instances.length = 0;

        const reloadedReset: Promise<boolean> = plugin.resetSyncIndex();
        MockSetting.instances[0]?.buttons[1]?.buttonEl.click();
        await vi.waitFor(() => {
            expect(reloadedClearDeferred.resolve).not.toBeNull();
        });

        // Stale clear resolves: must return false, emit no notice, and keep reloaded reset lock intact
        staleClearDeferred.resolve?.();
        expect(await staleReset).toBe(false);
        expect(notifySpy).not.toHaveBeenCalled();
        expect(await plugin.triggerSync("manual")).toBeNull();
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Local sync index reset is in progress."
        );

        reloadedClearDeferred.resolve?.();
        expect(await reloadedReset).toBe(true);
        expect(notifySpy).toHaveBeenLastCalledWith("Local sync index reset.");
        plugin.onunload();
    });

    it("suspends real-time watcher and blocks targeted syncs in download_only without mutating enableRealtimeSync, and restores on switching back", async () => {
        vi.useFakeTimers();
        const { app, plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");

        const vaultHandlers: Map<string, Set<(...args: unknown[]) => void>> =
            new Map();
        const vault = app.vault as unknown as {
            on: (name: string, cb: (...args: unknown[]) => void) => EventRef;
            offref: (ref: EventRef) => void;
        };
        vault.on = vi.fn(
            (name: string, cb: (...args: unknown[]) => void): EventRef => {
                let set = vaultHandlers.get(name);
                if (set === undefined) {
                    set = new Set();
                    vaultHandlers.set(name, set);
                }
                set.add(cb);
                return { cb, e: vault, name } as unknown as EventRef;
            }
        );
        vault.offref = vi.fn((ref: EventRef): void => {
            const entry = ref as unknown as {
                cb: (...args: unknown[]) => void;
                name: string;
            };
            vaultHandlers.get(entry.name)?.delete(entry.cb);
        });
        const layoutHolder: { cb: (() => void) | null } = { cb: null };
        (app as unknown as { workspace: unknown }).workspace = {
            getLeavesOfType: (): MockWorkspaceLeaf[] => [],
            onLayoutReady: (cb: () => void): void => {
                layoutHolder.cb = cb;
            }
        };

        vi.spyOn(plugin, "loadData").mockResolvedValueOnce(
            createConfiguredSettings({
                enableRealtimeSync: true,
                realtimeDebounceSeconds: 1,
                syncDirection: "bidirectional"
            })
        );
        vi.spyOn(plugin, "saveData").mockResolvedValue(undefined);
        vi.spyOn(
            SyncHistoryStore.prototype,
            "recordRunWithoutSnapshot"
        ).mockResolvedValue(undefined);
        const targetedSpy = vi
            .spyOn(SyncEngine.prototype, "runTargetedSync")
            .mockResolvedValue({
                conflictsResolved: 0,
                deletedLocal: 0,
                deletedRemote: 0,
                downloaded: 0,
                errors: [],
                events: [],
                summary: createEmptyRunSummary(),
                timestamp: Date.now(),
                uploaded: 1
            });

        await plugin.onload();
        layoutHolder.cb?.();
        expect(vaultHandlers.get("modify")?.size).toBe(1);

        // Switching to download_only suspends watcher without mutating enableRealtimeSync
        plugin.settings.syncDirection = "download_only";
        await plugin.saveSettings();
        expect(plugin.settings.enableRealtimeSync).toBe(true);
        expect(vaultHandlers.get("modify")?.size ?? 0).toBe(0);

        // Direct triggerTargetedSync is blocked in download_only
        expect(
            await plugin.triggerTargetedSync([
                { isDirectory: false, path: "note.md", timestamp: Date.now(), type: "modify" }
            ])
        ).toBeNull();
        expect(targetedSpy).not.toHaveBeenCalled();

        // Switching back to upload_only restores watcher automatically
        plugin.settings.syncDirection = "upload_only";
        await plugin.saveSettings();
        expect(plugin.settings.enableRealtimeSync).toBe(true);
        expect(vaultHandlers.get("modify")?.size).toBe(1);

        // Emitting a local modify now flushes targeted sync in upload_only
        const modifiedFile: MockTFile = new MockTFile();
        modifiedFile.name = "note.md";
        modifiedFile.path = "note.md";
        for (const handler of vaultHandlers.get("modify") ?? []) {
            handler(modifiedFile);
        }
        await vi.advanceTimersByTimeAsync(1100);
        expect(targetedSpy).toHaveBeenCalledTimes(1);

        // Async eligibility probe rejects targeted sync if direction changes to download_only mid-probe
        const batteryDeferred: {
            resolve: ((b: BatteryManagerLike) => void) | null;
        } = { resolve: null };
        plugin.settings.pauseAutoSyncOnLowBattery = true;
        const origNav = globalThis.navigator;
        Object.defineProperty(globalThis, "navigator", {
            configurable: true,
            value: {
                getBattery: (): Promise<BatteryManagerLike> =>
                    new Promise<BatteryManagerLike>((resolve): void => {
                        batteryDeferred.resolve = resolve;
                    }),
                onLine: true
            }
        });
        try {
            const pendingTargeted: Promise<SyncResult | null> =
                plugin.triggerTargetedSync([
                    { isDirectory: false, path: "note2.md", timestamp: Date.now(), type: "modify" }
                ]);
            plugin.settings.syncDirection = "download_only";
            batteryDeferred.resolve?.({ charging: true, level: 0.9 });
            expect(await pendingTargeted).toBeNull();
            expect(targetedSpy).toHaveBeenCalledTimes(1);
        } finally {
            Object.defineProperty(globalThis, "navigator", {
                configurable: true,
                value: origNav
            });
            plugin.onunload();
            vi.useRealTimers();
        }
    });

    it("propagates opt-in configSyncOptions through SyncCoordinator and live VaultWatcher updates while keeping browseRemoteFolders excluding configDir", async () => {
        vi.useFakeTimers();
        const layoutHolder: { cb: (() => void) | null } = { cb: null };
        const vaultHandlers: Map<
            string,
            Set<(...args: unknown[]) => void>
        > = new Map();
        const { app, plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pass");
        (app as unknown as { workspace: unknown }).workspace = {
            getLeavesOfType: (): MockWorkspaceLeaf[] => [],
            onLayoutReady: (cb: () => void): void => {
                layoutHolder.cb = cb;
            }
        };
        app.vault.on = ((
            eventName: string,
            callback: (...args: unknown[]) => void
        ): EventRef => {
            let bucket = vaultHandlers.get(eventName);
            if (bucket === undefined) {
                bucket = new Set();
                vaultHandlers.set(eventName, bucket);
            }
            bucket.add(callback);
            return { callback, eventName } as unknown as EventRef;
        }) as unknown as typeof app.vault.on;
        app.vault.offref = ((ref: EventRef): void => {
            const typedRef = ref as unknown as {
                callback: (...args: unknown[]) => void;
                eventName: string;
            };
            vaultHandlers.get(typedRef.eventName)?.delete(typedRef.callback);
        }) as unknown as typeof app.vault.offref;

        vi.spyOn(plugin, "loadData").mockResolvedValue(
            createConfiguredSettings({
                enableRealtimeSync: true,
                realtimeDebounceSeconds: 2,
                syncConfigAppearance: true,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false
            })
        );
        vi.spyOn(plugin, "saveData").mockResolvedValue(undefined);
        vi.spyOn(
            SyncHistoryStore.prototype,
            "recordRunWithoutSnapshot"
        ).mockResolvedValue(undefined);
        const setConfigSpy = vi.spyOn(
            VaultWatcher.prototype,
            "setConfigSyncOptions"
        );
        const stateSetConfigSpy = vi.spyOn(
            SyncStateStore.prototype,
            "setConfigSyncOptions"
        );
        const targetedBatches: QueuedVaultEvent[][] = [];
        vi.spyOn(SyncEngine.prototype, "runTargetedSync").mockImplementation(
            async (
                events: ReadonlyArray<QueuedVaultEvent>
            ): Promise<SyncResult> => {
                targetedBatches.push([...events]);
                return {
                    conflictsResolved: 0,
                    deletedLocal: 0,
                    deletedRemote: 0,
                    downloaded: 0,
                    errors: [],
                    events: [],
                    summary: createEmptyRunSummary(),
                    timestamp: Date.now(),
                    uploaded: events.length
                };
            }
        );

        await plugin.onload();
        layoutHolder.cb?.();

        try {
            // 1. Live watcher accepts allowlisted appearance.json when enabled, and drops pending event immediately when toggled off
            const appearanceFile: MockTFile = new MockTFile();
            appearanceFile.name = "appearance.json";
            appearanceFile.path = ".obsidian/appearance.json";
            for (const handler of vaultHandlers.get("modify") ?? []) {
                handler(appearanceFile);
            }
            plugin.settings.syncConfigAppearance = false;
            await plugin.saveSettings();
            expect(setConfigSpy).toHaveBeenCalledWith({
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false
            });
            await vi.advanceTimersByTimeAsync(2500);
            expect(targetedBatches).toHaveLength(0);

            // Re-enabling core settings lets hotkeys.json flush via targeted sync while keeping plugins/ excluded
            plugin.settings.syncConfigCoreSettings = true;
            await plugin.saveSettings();
            const hotkeysFile: MockTFile = new MockTFile();
            hotkeysFile.name = "hotkeys.json";
            hotkeysFile.path = ".obsidian/hotkeys.json";
            const secretPluginFile: MockTFile = new MockTFile();
            secretPluginFile.name = "data.json";
            secretPluginFile.path = ".obsidian/plugins/vaultdav/data.json";
            for (const handler of vaultHandlers.get("modify") ?? []) {
                handler(hotkeysFile);
                handler(secretPluginFile);
            }
            await vi.advanceTimersByTimeAsync(2500);
            expect(targetedBatches).toHaveLength(1);
            expect(
                targetedBatches[0]?.map((evt: QueuedVaultEvent) => evt.path)
            ).toEqual([".obsidian/hotkeys.json"]);

            // 2. SyncCoordinator propagates configSyncOptions into SyncStateStore during full sync
            vi.spyOn(SyncEngine.prototype, "runSync").mockResolvedValueOnce({
                conflictsResolved: 0,
                deletedLocal: 0,
                deletedRemote: 0,
                downloaded: 0,
                errors: [],
                events: [],
                summary: createEmptyRunSummary(),
                timestamp: Date.now(),
                uploaded: 0
            });
            await plugin.triggerSync("manual");
            expect(stateSetConfigSpy).toHaveBeenCalledWith({
                syncConfigAppearance: false,
                syncConfigCoreSettings: true,
                syncConfigPluginList: false
            });

            // 3. browseRemoteFolders client strictly excludes <configDir> even when config sync is enabled
            const requestSpy = vi.spyOn(obsidian, "requestUrl");
            requestSpy.mockResolvedValueOnce({
                arrayBuffer: new ArrayBuffer(0),
                headers: {},
                json: {},
                status: 207,
                text: `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/.obsidian/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`
            } as unknown as RequestUrlResponse);
            const listDirsSpy = vi.spyOn(
                WebDavClient.prototype,
                "listDirectories"
            );
            const browsePromise: Promise<string | null> =
                plugin.browseRemoteFolders("");
            await vi.advanceTimersByTimeAsync(10);
            expect(listDirsSpy).toHaveBeenCalled();
            const firstDirsResult: RemoteItem[] = await (listDirsSpy.mock
                .results[0]?.value as Promise<RemoteItem[]>);
            expect(firstDirsResult).toEqual([]);
            plugin.onunload();
            expect(await browsePromise).toBeNull();
        } finally {
            plugin.onunload();
            vi.useRealTimers();
        }
    });

    it("tolerates missing workspace in onload() and registers/unregisters file-menu with strict visibility and icon gating", async () => {
        // 1. Minimal app without workspace loads cleanly without throwing
        const { plugin: minimalPlugin } = createTestPlugin();
        await expect(minimalPlugin.onload()).resolves.toBeUndefined();
        minimalPlugin.onunload();

        // 2. App with workspace.on registers file-menu via registerEvent and cleans up on unload
        interface RecordedMenuItem {
            icon: string;
            onClick: (() => void) | null;
            title: string;
        }
        const createMockMenu = (): { items: RecordedMenuItem[]; menu: Menu } => {
            const items: RecordedMenuItem[] = [];
            const menu: Menu = {
                addItem: (cb: (item: MenuItem) => unknown): Menu => {
                    const entry: RecordedMenuItem = {
                        icon: "",
                        onClick: null,
                        title: ""
                    };
                    const item: MenuItem = {
                        onClick: (handler: () => void): MenuItem => {
                            entry.onClick = handler;
                            return item;
                        },
                        setIcon: (icon: string): MenuItem => {
                            entry.icon = icon;
                            return item;
                        },
                        setTitle: (title: string): MenuItem => {
                            entry.title = title;
                            return item;
                        }
                    } as unknown as MenuItem;
                    cb(item);
                    items.push(entry);
                    return menu;
                }
            } as unknown as Menu;
            return { items, menu };
        };

        const { app, plugin, secretStorage } = createTestPlugin(
            "MyVault",
            "custom-config"
        );
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw-123");
        const fileMenuHandlers: Array<(menu: Menu, file: TAbstractFile) => void> = [];
        let unregisteredCount: number = 0;
        (
            app as unknown as {
                workspace: {
                    on: (
                        name: string,
                        cb: (menu: Menu, file: TAbstractFile) => void
                    ) => EventRef;
                    onLayoutReady: (cb: () => void) => void;
                };
            }
        ).workspace = {
            on: (
                name: string,
                cb: (menu: Menu, file: TAbstractFile) => void
            ): EventRef => {
                if (name === "file-menu") {
                    fileMenuHandlers.push(cb);
                }
                return {
                    off: (): void => {
                        unregisteredCount += 1;
                    }
                } as unknown as EventRef;
            },
            onLayoutReady: (): void => undefined
        };
        vi.spyOn(plugin, "loadData").mockResolvedValueOnce(
            createConfiguredSettings({
                syncConfigAppearance: true,
                syncConfigCoreSettings: true
            })
        );
        await plugin.onload();
        expect(fileMenuHandlers).toHaveLength(1);
        const emitFileMenu = (file: TAbstractFile): RecordedMenuItem[] => {
            const { items, menu } = createMockMenu();
            fileMenuHandlers[0]?.(menu, file);
            return items;
        };

        const makeFile = (path: string): TAbstractFile => {
            const file: MockTFile = new MockTFile();
            file.path = path;
            file.name = path.split("/").pop() ?? path;
            return file as unknown as TAbstractFile;
        };
        const makeFolder = (path: string): TAbstractFile => {
            const folder: MockTFolder = new MockTFolder();
            folder.path = path;
            folder.name = path.split("/").pop() ?? path;
            return folder as unknown as TAbstractFile;
        };

        // Regular TFile and TFolder show all three actions with exact Sentence case titles and icons
        const fileItems: RecordedMenuItem[] = emitFileMenu(makeFile("Projects/Plan.md"));
        expect(fileItems.map((entry) => [entry.title, entry.icon])).toEqual([
            ["Sync with Nextcloud", "refresh-cw"],
            ["Exclude from sync", "eye-off"],
            ["Open in Nextcloud", "external-link"]
        ]);
        // Clicking each menu item invokes its corresponding plugin action with expected arguments
        const syncSingleSpy = vi
            .spyOn(plugin, "syncSinglePath")
            .mockResolvedValue(null);
        const excludePathSpy = vi
            .spyOn(plugin, "excludePathFromSync")
            .mockResolvedValue(true);
        const openNextcloudSpy = vi
            .spyOn(plugin, "openPathInNextcloud")
            .mockResolvedValue(true);
        fileItems[0]?.onClick?.();
        fileItems[1]?.onClick?.();
        fileItems[2]?.onClick?.();
        expect(syncSingleSpy).toHaveBeenCalledWith("Projects/Plan.md", false);
        expect(excludePathSpy).toHaveBeenCalledWith("Projects/Plan.md", false);
        expect(openNextcloudSpy).toHaveBeenCalledWith("Projects/Plan.md", false);
        syncSingleSpy.mockRestore();
        excludePathSpy.mockRestore();
        openNextcloudSpy.mockRestore();

        const folderItems: RecordedMenuItem[] = emitFileMenu(makeFolder("Projects"));
        expect(folderItems.map((entry) => [entry.title, entry.icon])).toEqual([
            ["Sync with Nextcloud", "refresh-cw"],
            ["Exclude from sync", "eye-off"],
            ["Open in Nextcloud", "external-link"]
        ]);

        // Vault root, custom non-dot configDir (even with config sync enabled), dot-files, invalid paths, and non-TFile/TFolder hide ALL items
        expect(emitFileMenu(makeFolder(""))).toEqual([]);
        expect(emitFileMenu(makeFolder("/"))).toEqual([]);
        expect(emitFileMenu(makeFolder("custom-config"))).toEqual([]);
        expect(emitFileMenu(makeFile("custom-config/appearance.json"))).toEqual([]);
        expect(emitFileMenu(makeFile("custom-config/app.json"))).toEqual([]);
        expect(emitFileMenu(makeFile(".git/config"))).toEqual([]);
        expect(emitFileMenu(makeFile(".hidden.md"))).toEqual([]);
        expect(emitFileMenu(makeFile(".vaultdavignore"))).toEqual([]);
        expect(emitFileMenu(makeFile("../escape.md"))).toEqual([]);
        expect(emitFileMenu(makeFile("bad:name.md"))).toEqual([]);
        const abstractOnly: MockTAbstractFile = new MockTAbstractFile();
        abstractOnly.path = "note.md";
        expect(emitFileMenu(abstractOnly as unknown as TAbstractFile)).toEqual([]);
        expect(
            emitFileMenu({ path: "note.md" } as unknown as TAbstractFile)
        ).toEqual([]);

        // Sync hidden when syncing, resolving conflicts, resetting sync index, or unconfigured
        plugin.isSyncing = true;
        expect(
            emitFileMenu(makeFile("note.md")).map((entry) => entry.title)
        ).toEqual(["Exclude from sync", "Open in Nextcloud"]);
        plugin.isSyncing = false;

        vi.spyOn(plugin, "isResolvingConflictState").mockReturnValueOnce(true);
        expect(
            emitFileMenu(makeFile("note.md")).map((entry) => entry.title)
        ).toEqual(["Exclude from sync", "Open in Nextcloud"]);

        const coordinatorRef = (
            plugin as unknown as {
                coordinator: { isResettingSyncIndexState: () => boolean };
            }
        ).coordinator;
        const resetSpy = vi
            .spyOn(coordinatorRef, "isResettingSyncIndexState")
            .mockReturnValueOnce(true);
        expect(
            emitFileMenu(makeFile("note.md")).map((entry) => entry.title)
        ).toEqual(["Exclude from sync", "Open in Nextcloud"]);
        resetSpy.mockRestore();

        const prevSecret: string = plugin.settings.appPasswordSecret;
        plugin.settings.appPasswordSecret = "";
        expect(
            emitFileMenu(makeFile("note.md")).map((entry) => entry.title)
        ).toEqual(["Exclude from sync", "Open in Nextcloud"]);
        plugin.settings.appPasswordSecret = prevSecret;

        // Custom-ignored path hides Sync and Exclude, keeps Open in Nextcloud
        plugin.settings.ignorePatterns = "/Projects/**\n/secret.md";
        expect(
            emitFileMenu(makeFile("Projects/Plan.md")).map((entry) => entry.title)
        ).toEqual(["Open in Nextcloud"]);
        expect(
            emitFileMenu(makeFile("secret.md")).map((entry) => entry.title)
        ).toEqual(["Open in Nextcloud"]);
        expect(
            emitFileMenu(makeFile("sub/secret.md")).map((entry) => entry.title)
        ).toEqual(["Sync with Nextcloud", "Exclude from sync", "Open in Nextcloud"]);
        plugin.settings.ignorePatterns = "";

        // Open in Nextcloud hidden when serverTarget === "webdav" or URL/username missing
        plugin.settings.serverTarget = "webdav";
        expect(
            emitFileMenu(makeFile("note.md")).map((entry) => entry.title)
        ).toEqual(["Sync with Nextcloud", "Exclude from sync"]);
        plugin.settings.serverTarget = "nextcloud";

        plugin.settings.url = "";
        expect(
            emitFileMenu(makeFile("note.md")).map((entry) => entry.title)
        ).toEqual(["Exclude from sync"]);
        plugin.settings.url = "https://cloud.example.com";

        plugin.settings.username = "";
        expect(
            emitFileMenu(makeFile("note.md")).map((entry) => entry.title)
        ).toEqual(["Exclude from sync"]);
        plugin.settings.username = "alice";

        // Unload unregisters file-menu listener and blocks any late invocation
        (plugin as unknown as MockComponent).loaded = true;
        plugin.unload();
        expect(unregisteredCount).toBe(1);
        expect(emitFileMenu(makeFile("note.md"))).toEqual([]);
    });

    it("executes manual targeted sync for single files (with modals, notices, history, NFD path, and untouched resume cooldown) and delegates folders or download_only to full manual sync", async () => {
        const { app, plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw-123");
        plugin.settings = createConfiguredSettings({
            enableRealtimeSync: false,
            syncDirection: "bidirectional",
            syncOnlyOnWifi: true
        });
        plugin.setAutoSyncPaused(true);
        vi.stubGlobal("navigator", { onLine: false });

        const notifySpy = vi.spyOn(log, "notify").mockImplementation((): void => undefined);
        const errorSpy = vi.spyOn(log, "error").mockImplementation((): void => undefined);
        const progressMessages: string[] = [];
        const reportProgressSpy = vi
            .spyOn(plugin, "reportProgress")
            .mockImplementation((msg: string): void => {
                progressMessages.push(msg);
            });
        const schedulerRef = (
            plugin as unknown as {
                scheduler: { noteFullSyncFinished: (ts: number) => void };
            }
        ).scheduler;
        const noteFullSyncSpy = vi.spyOn(schedulerRef, "noteFullSyncFinished");
        const recordRunSpy = vi
            .spyOn(SyncHistoryStore.prototype, "recordRunWithoutSnapshot")
            .mockResolvedValue(undefined);

        const targetedCalls: Array<{
            events: QueuedVaultEvent[];
            hasConflictModal: boolean;
            hasMassDeleteModal: boolean;
        }> = [];
        const runTargetedSpy = vi
            .spyOn(SyncEngine.prototype, "runTargetedSync")
            .mockImplementation(async function (
                this: SyncEngine,
                events: ReadonlyArray<QueuedVaultEvent>
            ): Promise<SyncResult> {
                const engineInternal = this as unknown as {
                    confirmMassDeletion: unknown;
                    resolveConflictInteractive: unknown;
                };
                targetedCalls.push({
                    events: [...events],
                    hasConflictModal:
                        typeof engineInternal.resolveConflictInteractive === "function",
                    hasMassDeleteModal:
                        typeof engineInternal.confirmMassDeletion === "function"
                });
                return {
                    conflictsResolved: 0,
                    deletedLocal: 0,
                    deletedRemote: 0,
                    downloaded: 0,
                    errors: [],
                    events: [],
                    summary: createEmptyRunSummary(),
                    timestamp: Date.now(),
                    uploaded: 1
                };
            });
        const runSyncSpy = vi
            .spyOn(SyncEngine.prototype, "runSync")
            .mockResolvedValue({
                conflictsResolved: 0,
                deletedLocal: 0,
                deletedRemote: 0,
                downloaded: 1,
                errors: [],
                events: [],
                summary: createEmptyRunSummary(),
                timestamp: Date.now(),
                uploaded: 0
            });

        // 1. Single file in bidirectional mode runs manual targeted sync even with realtime disabled, auto-sync paused, and offline
        const nfdPath: string = "Cafe\u0301/note.md";
        const singleRes: SyncResult | null = await plugin.syncSinglePath(
            nfdPath,
            false
        );
        expect(singleRes?.uploaded).toBe(1);
        expect(runTargetedSpy).toHaveBeenCalledTimes(1);
        expect(runSyncSpy).not.toHaveBeenCalled();
        expect(targetedCalls[0]?.events).toHaveLength(1);
        expect(targetedCalls[0]?.events[0]?.path).toBe(nfdPath);
        expect(targetedCalls[0]?.events[0]?.hasLocalModification).toBe(false);
        expect(targetedCalls[0]?.events[0]?.isDirectory).toBe(false);
        expect(targetedCalls[0]?.events[0]?.type).toBe("modify");
        expect(targetedCalls[0]?.hasConflictModal).toBe(true);
        expect(targetedCalls[0]?.hasMassDeleteModal).toBe(true);
        expect(progressMessages).toContain("Syncing file...");
        expect(notifySpy).not.toHaveBeenCalledWith("Starting synchronization...");
        expect(notifySpy).toHaveBeenCalledWith(
            "Sync complete (up: 1, down: 0, conflicts: 0, del: 0)."
        );
        expect(noteFullSyncSpy).not.toHaveBeenCalled();
        expect(recordRunSpy).toHaveBeenCalledTimes(1);
        expect(recordRunSpy.mock.calls[0]?.[0]?.trigger).toBe("manual");

        // 2. Manual targeted sync reports cancellation (result.cancelled and thrown SyncCancelledError), mass-deletion abort, and error
        notifySpy.mockClear();
        runTargetedSpy.mockResolvedValueOnce({
            cancelled: true,
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 0,
            errors: [],
            events: [],
            summary: createEmptyRunSummary(),
            timestamp: Date.now(),
            uploaded: 0
        });
        await plugin.syncSinglePath("note.md", false);
        expect(notifySpy).toHaveBeenCalledWith("Sync cancelled.");

        notifySpy.mockClear();
        runTargetedSpy.mockResolvedValueOnce({
            cancelled: true,
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 0,
            errors: [],
            events: [],
            summary: createEmptyRunSummary(),
            timestamp: Date.now(),
            uploaded: 1
        });
        await plugin.syncSinglePath("note.md", false);
        expect(notifySpy).toHaveBeenCalledWith(
            "Sync cancelled (up: 1, down: 0, conflicts: 0, del: 0)."
        );

        notifySpy.mockClear();
        runTargetedSpy.mockRejectedValueOnce(new SyncCancelledError());
        await plugin.syncSinglePath("note.md", false);
        expect(notifySpy).toHaveBeenCalledWith("Sync cancelled.");

        notifySpy.mockClear();
        runTargetedSpy.mockResolvedValueOnce({
            aborted: true,
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 0,
            errors: [],
            events: [],
            summary: createEmptyRunSummary(),
            timestamp: Date.now(),
            uploaded: 0
        });
        await plugin.syncSinglePath("note.md", false);
        expect(notifySpy).toHaveBeenCalledWith(
            "Synchronization aborted by mass deletion safety guard."
        );

        notifySpy.mockClear();
        errorSpy.mockClear();
        runTargetedSpy.mockRejectedValueOnce(new Error("WebDAV 503"));
        await plugin.syncSinglePath("note.md", false);
        expect(errorSpy).toHaveBeenCalledWith(
            "Synchronization failed:",
            expect.any(Error)
        );
        expect(notifySpy).toHaveBeenCalledWith("Sync failed: WebDAV 503");

        // 3. Folder delegates to full manual sync; download_only delegates even for single files
        await plugin.syncSinglePath("Projects", true);
        expect(runSyncSpy).toHaveBeenCalledTimes(1);
        expect(noteFullSyncSpy).toHaveBeenCalledTimes(1);

        const targetedBeforeDownloadOnly: number =
            runTargetedSpy.mock.calls.length;
        plugin.settings.syncDirection = "download_only";
        await plugin.syncSinglePath("note.md", false);
        expect(runSyncSpy).toHaveBeenCalledTimes(2);
        expect(runTargetedSpy).toHaveBeenCalledTimes(
            targetedBeforeDownloadOnly
        );
        plugin.settings.syncDirection = "upload_only";
        const targetedBeforeUploadOnly: number =
            runTargetedSpy.mock.calls.length;
        await plugin.syncSinglePath("note.md", false);
        expect(runTargetedSpy).toHaveBeenCalledTimes(
            targetedBeforeUploadOnly + 1
        );
        expect(runSyncSpy).toHaveBeenCalledTimes(2);
        plugin.settings.syncDirection = "bidirectional";

        // 3b. Background real-time targeted sync stays quiet on cancel and marks mass-deletion abort as blocked
        plugin.settings.enableRealtimeSync = true;
        plugin.setAutoSyncPaused(false);
        vi.stubGlobal("navigator", { onLine: true });
        notifySpy.mockClear();
        runTargetedSpy.mockResolvedValueOnce({
            cancelled: true,
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 0,
            errors: [],
            events: [],
            summary: createEmptyRunSummary(),
            timestamp: Date.now(),
            uploaded: 0
        });
        await plugin.triggerTargetedSync([
            { isDirectory: false, path: "note.md", timestamp: Date.now(), type: "modify" }
        ]);
        expect(notifySpy).not.toHaveBeenCalled();

        notifySpy.mockClear();
        runTargetedSpy.mockResolvedValueOnce({
            aborted: true,
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 0,
            errors: [],
            events: [],
            summary: createEmptyRunSummary(),
            timestamp: Date.now(),
            uploaded: 0
        });
        await plugin.triggerTargetedSync([
            { isDirectory: false, path: "note.md", timestamp: Date.now(), type: "modify" }
        ]);
        expect(notifySpy).toHaveBeenCalledWith(
            "Mass deletion blocked by safety guard; run a manual sync to review and confirm."
        );
        plugin.settings.enableRealtimeSync = false;
        plugin.setAutoSyncPaused(true);
        vi.stubGlobal("navigator", { onLine: false });

        // 4. Click-time busy, conflict, index-reset, excluded, and custom-ignored guards
        notifySpy.mockClear();
        plugin.isSyncing = true;
        expect(await plugin.syncSinglePath("note.md", false)).toBeNull();
        expect(notifySpy).toHaveBeenCalledWith(
            "Synchronization is already in progress."
        );
        plugin.isSyncing = false;

        notifySpy.mockClear();
        const activeConflictsRef = (
            plugin as unknown as {
                activeConflicts: { isResolvingConflictState: () => boolean };
            }
        ).activeConflicts;
        vi.spyOn(
            activeConflictsRef,
            "isResolvingConflictState"
        ).mockReturnValueOnce(true);
        expect(await plugin.syncSinglePath("note.md", false)).toBeNull();
        expect(notifySpy).toHaveBeenCalledWith(
            "Finish resolving conflicts before syncing."
        );

        notifySpy.mockClear();
        const coordinatorRef = (
            plugin as unknown as {
                coordinator: { isResettingSyncIndexState: () => boolean };
            }
        ).coordinator;
        vi.spyOn(
            coordinatorRef,
            "isResettingSyncIndexState"
        ).mockReturnValueOnce(true);
        expect(await plugin.syncSinglePath("note.md", false)).toBeNull();
        expect(notifySpy).toHaveBeenCalledWith(
            "Local sync index reset is in progress."
        );

        expect(await plugin.syncSinglePath(".obsidian/app.json", false)).toBeNull();
        plugin.settings.ignorePatterns = "/ignored.md";
        expect(await plugin.syncSinglePath("ignored.md", false)).toBeNull();
        plugin.settings.ignorePatterns = "";

        // Click-time unconfigured credentials failure notifies and aborts manual targeted sync
        notifySpy.mockClear();
        const savedSecretId: string = plugin.settings.appPasswordSecret;
        plugin.settings.appPasswordSecret = "";
        expect(await plugin.syncSinglePath("note.md", false)).toBeNull();
        expect(notifySpy).toHaveBeenCalledWith(
            "Configure Nextcloud WebDAV settings before syncing."
        );
        plugin.settings.appPasswordSecret = savedSecretId;

        // Unloaded plugin returns null immediately without syncing
        const targetedBeforeUnload: number = runTargetedSpy.mock.calls.length;
        plugin.onunload();
        expect(await plugin.syncSinglePath("note.md", false)).toBeNull();
        expect(runTargetedSpy).toHaveBeenCalledTimes(targetedBeforeUnload);

        reportProgressSpy.mockRestore();
        expect(app.vault.configDir).toBe(".obsidian");
    });

    it("appends anchored ignore patterns in excludePathFromSync() with TOCTOU dedupe, count/byte limits, and rollback on saveSettings() failure", async () => {
        const { plugin } = createTestPlugin();
        const notifySpy = vi.spyOn(log, "notify").mockImplementation((): void => undefined);
        const errorSpy = vi.spyOn(log, "error").mockImplementation((): void => undefined);
        const saveDataSpy = vi.spyOn(plugin, "saveData").mockResolvedValue(undefined);
        const configureRealtimeSpy = vi.spyOn(plugin, "configureRealtimeSync");

        // 1. Whitespace-only base becomes clean anchored pattern without blank lines
        plugin.settings.ignorePatterns = "   \n\t  ";
        expect(await plugin.excludePathFromSync("note.md", false)).toBe(true);
        expect(plugin.settings.ignorePatterns).toBe("/note.md");
        expect(notifySpy).toHaveBeenLastCalledWith("Added to ignore patterns.");
        expect(saveDataSpy).toHaveBeenCalledTimes(1);

        // 2. Appends directory rule and #-prefixed file rule cleanly
        expect(await plugin.excludePathFromSync("Projects/Archive", true)).toBe(true);
        expect(plugin.settings.ignorePatterns).toBe("/note.md\n/Projects/Archive/**");
        plugin.settings.ignorePatterns = `${plugin.settings.ignorePatterns}\n`;
        expect(await plugin.excludePathFromSync("#inbox.md", false)).toBe(true);
        expect(plugin.settings.ignorePatterns).toBe(
            "/note.md\n/Projects/Archive/**\n/#inbox.md"
        );

        // 3. TOCTOU dedupe returns false silently when already matched
        notifySpy.mockClear();
        const savesBeforeDedupe: number = saveDataSpy.mock.calls.length;
        expect(await plugin.excludePathFromSync("note.md", false)).toBe(false);
        expect(await plugin.excludePathFromSync("Projects/Archive/sub.md", false)).toBe(
            false
        );
        expect(saveDataSpy).toHaveBeenCalledTimes(savesBeforeDedupe);
        expect(notifySpy).not.toHaveBeenCalled();

        // 4. Invalid / wildcard / excluded path notifies without mutating
        expect(await plugin.excludePathFromSync("bad*.md", false)).toBe(false);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Could not add ignore pattern for this path."
        );
        expect(await plugin.excludePathFromSync(".obsidian/app.json", false)).toBe(
            false
        );

        // 5. Enforces MAX_IGNORE_PATTERNS (500) before mutating
        const maxPatterns: string = Array.from(
            { length: util.MAX_IGNORE_PATTERNS },
            (_unused: unknown, idx: number): string => `/rule-${idx}.md`
        ).join("\n");
        plugin.settings.ignorePatterns = maxPatterns;
        const savesBeforeLimit: number = saveDataSpy.mock.calls.length;
        expect(await plugin.excludePathFromSync("overflow.md", false)).toBe(false);
        expect(plugin.settings.ignorePatterns).toBe(maxPatterns);
        expect(saveDataSpy).toHaveBeenCalledTimes(savesBeforeLimit);
        expect(notifySpy).toHaveBeenLastCalledWith("Ignore pattern limit reached.");

        // 6. Enforces MAX_IGNORE_FILE_BYTES (65536) without silent truncation
        const largeCommentBase: string = `# ${"x".repeat(util.MAX_IGNORE_FILE_BYTES - 10)}`;
        plugin.settings.ignorePatterns = largeCommentBase;
        expect(await plugin.excludePathFromSync("too-large-to-fit.md", false)).toBe(
            false
        );
        expect(plugin.settings.ignorePatterns).toBe(largeCommentBase);
        expect(saveDataSpy).toHaveBeenCalledTimes(savesBeforeLimit);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Ignore pattern size limit reached."
        );

        // 7. Rolls back settings.ignorePatterns and refreshes watcher on saveSettings() failure
        plugin.settings.ignorePatterns = "/existing.md";
        saveDataSpy.mockRejectedValueOnce(new Error("Disk full"));
        configureRealtimeSpy.mockClear();
        expect(await plugin.excludePathFromSync("failed.md", false)).toBe(false);
        expect(plugin.settings.ignorePatterns).toBe("/existing.md");
        expect(errorSpy).toHaveBeenCalledWith(
            "Failed to save ignore patterns:",
            expect.any(Error)
        );
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Could not save ignore patterns."
        );
        expect(configureRealtimeSpy).toHaveBeenCalled();

        // 7b. Unload during saveSettings() rejects silently without stale notice or stale rollback
        const { plugin: unloadSavePlugin } = createTestPlugin();
        unloadSavePlugin.settings.ignorePatterns = "/initial.md";
        const saveControl: {
            reject: ((err: Error) => void) | null;
            started: (() => void) | null;
        } = {
            reject: null,
            started: null
        };
        const saveStarted: Promise<void> = new Promise<void>((resolve) => {
            saveControl.started = resolve;
        });
        vi.spyOn(unloadSavePlugin, "saveData").mockImplementationOnce(
            () =>
                new Promise<void>((_resolve, reject) => {
                    saveControl.reject = reject;
                    saveControl.started?.();
                })
        );
        notifySpy.mockClear();
        const pendingExclude: Promise<boolean> =
            unloadSavePlugin.excludePathFromSync("mid-unload.md", false);
        await saveStarted;
        unloadSavePlugin.onunload();
        saveControl.reject?.(new Error("Late write failure"));
        expect(await pendingExclude).toBe(false);
        expect(notifySpy).not.toHaveBeenCalled();

        // 8. Unloaded plugin rejects immediately
        plugin.onunload();
        expect(await plugin.excludePathFromSync("after-unload.md", false)).toBe(false);
    });

    it("opens validated Nextcloud URLs in openPathInNextcloud() with remoteBaseDir fallback, cold-start remoteFileId lookup, active-sync/reset protection, drift check, and unload/window.open safety", async () => {
        const { app, plugin } = createTestPlugin("My Vault");
        plugin.settings = createConfiguredSettings({
            remoteBaseDir: "",
            url: "https://cloud.example.com/nextcloud",
            username: "alice"
        });
        const notifySpy = vi.spyOn(log, "notify").mockImplementation((): void => undefined);
        const errorSpy = vi.spyOn(log, "error").mockImplementation((): void => undefined);
        const openSpy = vi.fn();
        vi.stubGlobal("window", {
            clearInterval: globalThis.clearInterval,
            clearTimeout: globalThis.clearTimeout,
            open: openSpy,
            setInterval: globalThis.setInterval,
            setTimeout: globalThis.setTimeout
        });

        const expectedBaseUrl: string =
            "https://cloud.example.com/nextcloud/remote.php/dav/files/alice/My%20Vault";
        const statePayload: string = JSON.stringify({
            records: {
                "Projects/Plan.md": {
                    etag: "e1",
                    isDirectory: false,
                    lastSyncTime: 1000,
                    localMtime: 1000,
                    path: "Projects/Plan.md",
                    remoteFileId: "987654321",
                    remoteMtime: 1000,
                    size: 10
                }
            },
            remoteTarget: expectedBaseUrl,
            remoteTargetId: "nextcloud",
            version: 1
        });
        const existsSpy = vi
            .spyOn(app.vault.adapter, "exists")
            .mockResolvedValue(true);
        const readSpy = vi
            .spyOn(app.vault.adapter, "read")
            .mockResolvedValue(statePayload);
        const statSpy = vi.fn(async () => ({
            ctime: 1000,
            mtime: 1000,
            size: statePayload.length,
            type: "file" as const
        }));
        (app.vault.adapter as unknown as { stat: typeof statSpy }).stat = statSpy;

        // 1. While syncing on cold start, skips sync-state.json reload so in-flight state is never overwritten
        plugin.isSyncing = true;
        expect(await plugin.openPathInNextcloud("Projects/Plan.md", false)).toBe(true);
        expect(readSpy).not.toHaveBeenCalled();
        expect(openSpy).toHaveBeenLastCalledWith(
            "https://cloud.example.com/nextcloud/apps/files/?dir=/My%20Vault/Projects",
            "_blank",
            "noopener,noreferrer"
        );
        plugin.isSyncing = false;

        // 2. While resetting sync index on cold start, skips sync-state.json reload as well
        const storesRef = (
            plugin as unknown as {
                coordinator: {
                    stores: { isResettingSyncIndexState: () => boolean };
                };
            }
        ).coordinator.stores;
        vi.spyOn(storesRef, "isResettingSyncIndexState").mockReturnValueOnce(
            true
        );
        expect(await plugin.openPathInNextcloud("Projects/Plan.md", false)).toBe(true);
        expect(readSpy).not.toHaveBeenCalled();
        expect(openSpy).toHaveBeenLastCalledWith(
            "https://cloud.example.com/nextcloud/apps/files/?dir=/My%20Vault/Projects",
            "_blank",
            "noopener,noreferrer"
        );

        // 3. Cold start when idle lazily loads sync-state.json once and resolves remoteFileId
        expect(await plugin.openPathInNextcloud("Projects/Plan.md", false)).toBe(true);
        expect(readSpy).toHaveBeenCalledTimes(1);
        expect(openSpy).toHaveBeenLastCalledWith(
            "https://cloud.example.com/nextcloud/apps/files/files/987654321",
            "_blank",
            "noopener,noreferrer"
        );

        // Subsequent call reuses loaded state without re-reading disk; folders always open ?dir=
        expect(await plugin.openPathInNextcloud("Projects/Plan.md", false)).toBe(true);
        expect(readSpy).toHaveBeenCalledTimes(1);
        expect(await plugin.openPathInNextcloud("Projects", true)).toBe(true);
        expect(openSpy).toHaveBeenLastCalledWith(
            "https://cloud.example.com/nextcloud/apps/files/?dir=/My%20Vault/Projects",
            "_blank",
            "noopener,noreferrer"
        );

        // 4. Ignores stale remoteFileId after target drift (remoteBaseDir changed)
        plugin.settings.remoteBaseDir = "OtherVault";
        expect(await plugin.openPathInNextcloud("Projects/Plan.md", false)).toBe(true);
        expect(openSpy).toHaveBeenLastCalledWith(
            "https://cloud.example.com/nextcloud/apps/files/?dir=/OtherVault/Projects",
            "_blank",
            "noopener,noreferrer"
        );
        plugin.settings.remoteBaseDir = "";

        // 4b. Ignores stale remoteFileId after targetId drift and retries after transient read I/O failure
        const { app: driftApp, plugin: driftPlugin } = createTestPlugin("My Vault");
        driftPlugin.settings = createConfiguredSettings({
            remoteBaseDir: "",
            url: "https://cloud.example.com/nextcloud",
            username: "alice"
        });
        const driftedPayload: string = JSON.stringify({
            records: {
                "Projects/Plan.md": {
                    etag: "e1",
                    isDirectory: false,
                    lastSyncTime: 1000,
                    localMtime: 1000,
                    path: "Projects/Plan.md",
                    remoteFileId: "555555",
                    remoteMtime: 1000,
                    size: 10
                }
            },
            remoteTarget: expectedBaseUrl,
            remoteTargetId: "webdav",
            version: 1
        });
        vi.spyOn(driftApp.vault.adapter, "exists").mockResolvedValue(true);
        (driftApp.vault.adapter as unknown as { stat: typeof statSpy }).stat =
            vi.fn(async () => ({
                ctime: 1000,
                mtime: 1000,
                size: driftedPayload.length,
                type: "file" as const
            }));
        const driftReadSpy = vi
            .spyOn(driftApp.vault.adapter, "read")
            .mockRejectedValueOnce(new Error("Temporary I/O error"))
            .mockResolvedValueOnce(driftedPayload);
        // Transient read failure falls back to ?dir= without locking out subsequent retry
        expect(await driftPlugin.openPathInNextcloud("Projects/Plan.md", false)).toBe(
            true
        );
        expect(driftReadSpy).toHaveBeenCalledTimes(1);
        expect(openSpy).toHaveBeenLastCalledWith(
            "https://cloud.example.com/nextcloud/apps/files/?dir=/My%20Vault/Projects",
            "_blank",
            "noopener,noreferrer"
        );
        // Second call retries disk read, sees remoteTargetId mismatch ("webdav" !== "nextcloud"), and ignores stale remoteFileId
        expect(await driftPlugin.openPathInNextcloud("Projects/Plan.md", false)).toBe(
            true
        );
        expect(driftReadSpy).toHaveBeenCalledTimes(2);
        expect(openSpy).toHaveBeenLastCalledWith(
            "https://cloud.example.com/nextcloud/apps/files/?dir=/My%20Vault/Projects",
            "_blank",
            "noopener,noreferrer"
        );

        // 5. Rejects webdav target, excluded paths, and missing URL/username without calling window.open
        openSpy.mockClear();
        plugin.settings.serverTarget = "webdav";
        expect(await plugin.openPathInNextcloud("Projects/Plan.md", false)).toBe(false);
        plugin.settings.serverTarget = "nextcloud";
        expect(await plugin.openPathInNextcloud(".obsidian/app.json", false)).toBe(
            false
        );
        expect(openSpy).not.toHaveBeenCalled();

        // 6. Handles throwing or missing window.open safely
        openSpy.mockImplementationOnce(() => {
            throw new Error("Popup blocked");
        });
        expect(await plugin.openPathInNextcloud("Projects/Plan.md", false)).toBe(false);
        expect(errorSpy).toHaveBeenCalledWith("Failed to open Nextcloud file page.");
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Could not open the Nextcloud page in your browser."
        );

        vi.stubGlobal("window", {
            clearInterval: globalThis.clearInterval,
            clearTimeout: globalThis.clearTimeout,
            setInterval: globalThis.setInterval,
            setTimeout: globalThis.setTimeout
        });
        notifySpy.mockClear();
        expect(await plugin.openPathInNextcloud("Projects/Plan.md", false)).toBe(false);
        expect(notifySpy).toHaveBeenCalledWith(
            "Could not open the Nextcloud page in your browser."
        );

        // 6b. Rejects raw traversal server URL early and handles buildWebFileUrl() failure cleanly without calling window.open
        vi.stubGlobal("window", {
            clearInterval: globalThis.clearInterval,
            clearTimeout: globalThis.clearTimeout,
            open: openSpy,
            setInterval: globalThis.setInterval,
            setTimeout: globalThis.setTimeout
        });
        openSpy.mockClear();
        errorSpy.mockClear();
        notifySpy.mockClear();
        const savedUrl: string = plugin.settings.url;
        plugin.settings.url = "https://cloud.example.com/nextcloud/../escape";
        expect(await plugin.openPathInNextcloud("Projects/Plan.md", false)).toBe(false);
        expect(openSpy).not.toHaveBeenCalled();
        plugin.settings.url = savedUrl;

        const resolvedSpy = vi
            .spyOn(SettingsStore.prototype, "getResolvedSettings")
            .mockReturnValueOnce({
                ...plugin.settings,
                remoteBaseDir: "Vault",
                url: "https://cloud.example.com/nextcloud/../escape"
            });
        expect(await plugin.openPathInNextcloud("Projects/Plan.md", false)).toBe(false);
        resolvedSpy.mockRestore();
        expect(openSpy).not.toHaveBeenCalled();
        expect(errorSpy).toHaveBeenCalledWith(
            "Failed to build Nextcloud file URL:",
            expect.any(Error)
        );
        expect(notifySpy).toHaveBeenCalledWith(
            "Could not open the Nextcloud page in your browser."
        );

        // 7. Guards unload staleness after async cold-start state load
        const { app: unloadApp, plugin: unloadPlugin } = createTestPlugin("My Vault");
        unloadPlugin.settings = createConfiguredSettings({ remoteBaseDir: "" });
        const unloadOpenSpy = vi.fn();
        vi.stubGlobal("window", {
            clearInterval: globalThis.clearInterval,
            clearTimeout: globalThis.clearTimeout,
            open: unloadOpenSpy,
            setInterval: globalThis.setInterval,
            setTimeout: globalThis.setTimeout
        });
        vi.spyOn(unloadApp.vault.adapter, "exists").mockResolvedValue(true);
        (unloadApp.vault.adapter as unknown as { stat: typeof statSpy }).stat =
            vi.fn(async () => ({
                ctime: 1000,
                mtime: 1000,
                size: statePayload.length,
                type: "file" as const
            }));
        const readControl: {
            resolve: ((val: string) => void) | null;
            started: (() => void) | null;
        } = {
            resolve: null,
            started: null
        };
        const readStarted: Promise<void> = new Promise<void>((resolve) => {
            readControl.started = resolve;
        });
        vi.spyOn(unloadApp.vault.adapter, "read").mockImplementation(
            () =>
                new Promise<string>((resolve) => {
                    readControl.resolve = resolve;
                    readControl.started?.();
                })
        );
        const pendingOpen: Promise<boolean> = unloadPlugin.openPathInNextcloud(
            "Projects/Plan.md",
            false
        );
        await readStarted;
        unloadPlugin.onunload();
        readControl.resolve?.(statePayload);
        expect(await pendingOpen).toBe(false);
        expect(unloadOpenSpy).not.toHaveBeenCalled();

        existsSpy.mockRestore();
    });

    it("orchestrates dry-run previewSync() with credential/concurrency guards, desktop status bar progress, zero state/history writes, Apply vs Close, unload abort, and redacted error notices", async () => {
        const { app, plugin, secretStorage } = createTestPlugin();
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        const errorSpy = vi
            .spyOn(log, "error")
            .mockImplementation((): void => undefined);
        const statusBarEl: HTMLElement = document.createElement("div");
        statusBarEl.setText = (val: string): void => {
            statusBarEl.textContent = val;
        };
        vi.spyOn(plugin, "addStatusBarItem").mockReturnValue(statusBarEl);
        const writeSpy = vi
            .spyOn(app.vault.adapter, "write")
            .mockResolvedValue(undefined);
        vi.spyOn(plugin, "loadData").mockResolvedValue({});
        await plugin.onload();

        // 1. Unconfigured notifies and skips
        expect(await plugin.previewSync()).toBeNull();
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Configure Nextcloud WebDAV settings before syncing."
        );

        // Configure credentials
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pass");
        plugin.settings = createConfiguredSettings();

        // 2. Entry concurrency guard: syncing blocks preview
        plugin.isSyncing = true;
        expect(await plugin.previewSync()).toBeNull();
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Wait for synchronization to finish before previewing changes."
        );
        plugin.isSyncing = false;

        // 3. Happy path with Close: updates status bar, clears before modal, writes zero state/history, does not trigger sync
        const sampleSummary: SyncPreviewSummary = {
            conflicts: [],
            deleteLocal: [],
            deleteRemote: [],
            downloads: [],
            estimatedDownloadBytes: 0,
            estimatedUploadBytes: 512,
            foldersToCreate: [],
            massDeletionRisk: null,
            remoteBaseDirExists: true,
            renames: [],
            syncDirection: "bidirectional",
            uploads: [
                { isDirectory: false, path: "new.md", size: 512, type: "upload" }
            ],
            warnings: []
        };
        const refreshViewsSpy = vi.spyOn(plugin, "refreshSyncLogViews");
        const coordinatorTriggerSpy = vi.spyOn(
            SyncCoordinator.prototype,
            "triggerSync"
        );
        const runSyncSpy = vi
            .spyOn(SyncEngine.prototype, "runSync")
            .mockResolvedValue({
                conflictsResolved: 0,
                deletedLocal: 0,
                deletedRemote: 0,
                downloaded: 0,
                errors: [],
                events: [],
                summary: createEmptyRunSummary(),
                timestamp: Date.now(),
                uploaded: 0
            });

        const scanControl: {
            resolve: ((summary: SyncPreviewSummary) => void) | null;
        } = { resolve: null };
        const scanStarted: Promise<void> = new Promise<void>((resolve) => {
            vi.spyOn(SyncEngine.prototype, "previewSync").mockImplementationOnce(
                () =>
                    new Promise<SyncPreviewSummary>((res) => {
                        scanControl.resolve = res;
                        resolve();
                    })
            );
        });

        const closePreviewPromise: Promise<SyncPreviewSummary | null> =
            plugin.previewSync();
        await scanStarted;
        expect(plugin.isPreviewingSyncState()).toBe(true);
        expect(statusBarEl.textContent).toBe("Previewing sync changes...");
        expect(refreshViewsSpy).toHaveBeenCalledWith(true);

        // Re-entrant previewSync while already previewing
        expect(await plugin.previewSync()).toBeNull();
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Sync preview is already in progress."
        );

        scanControl.resolve?.(sampleSummary);
        await Promise.resolve();
        await Promise.resolve();

        // Status bar cleared before modal opens, preview lock still held while modal is open
        expect(statusBarEl.textContent).toBe("");
        expect(plugin.isPreviewingSyncState()).toBe(true);
        expect(MockModal.instances.length).toBe(1);
        MockSetting.instances[0]?.buttons[0]?.buttonEl.click(); // Close
        const closedResult: SyncPreviewSummary | null = await closePreviewPromise;
        expect(closedResult).toEqual(sampleSummary);
        expect(plugin.isPreviewingSyncState()).toBe(false);
        expect(coordinatorTriggerSpy).not.toHaveBeenCalled();
        expect(runSyncSpy).not.toHaveBeenCalled();
        expect(writeSpy).not.toHaveBeenCalled();

        // 4. Happy path with Apply changes: releases preview lock before calling real triggerSync("manual") -> runSync()
        vi.spyOn(SyncEngine.prototype, "previewSync").mockResolvedValueOnce(
            sampleSummary
        );
        let sawPreviewLockedDuringApplySync: boolean = true;
        let sawSyncingDuringApplySync: boolean = false;
        runSyncSpy.mockImplementationOnce(async () => {
            sawPreviewLockedDuringApplySync = plugin.isPreviewingSyncState();
            sawSyncingDuringApplySync = plugin.isSyncing;
            return {
                conflictsResolved: 0,
                deletedLocal: 0,
                deletedRemote: 0,
                downloaded: 0,
                errors: [],
                events: [],
                summary: createEmptyRunSummary(),
                timestamp: Date.now(),
                uploaded: 0
            };
        });
        const applyPromise: Promise<SyncPreviewSummary | null> =
            plugin.previewSync();
        await Promise.resolve();
        await Promise.resolve();
        const applySetting = MockSetting.instances[MockSetting.instances.length - 1];
        applySetting?.buttons[1]?.buttonEl.click(); // Apply changes
        const appliedResult: SyncPreviewSummary | null = await applyPromise;
        expect(appliedResult).toEqual(sampleSummary);
        expect(sawPreviewLockedDuringApplySync).toBe(false);
        expect(sawSyncingDuringApplySync).toBe(true);
        expect(coordinatorTriggerSpy).toHaveBeenCalledWith("manual");
        expect(runSyncSpy).toHaveBeenCalledTimes(1);

        // 5. Preview failure redacts credentials in error notice and restores state
        vi.spyOn(SyncEngine.prototype, "previewSync").mockRejectedValueOnce(
            new Error("Failed against https://alice:supersecret@cloud.example.com/")
        );
        expect(await plugin.previewSync()).toBeNull();
        expect(plugin.isPreviewingSyncState()).toBe(false);
        expect(statusBarEl.textContent).toBe("");
        expect(errorSpy).toHaveBeenCalledWith(
            "Sync preview failed:",
            expect.any(Error)
        );
        const lastNotice: string = String(
            notifySpy.mock.calls[notifySpy.mock.calls.length - 1]?.[0] ?? ""
        );
        expect(lastNotice).toContain("Sync preview failed:");
        expect(lastNotice).not.toContain("supersecret");

        // Blank error falls back to generic notice
        vi.spyOn(SyncEngine.prototype, "previewSync").mockRejectedValueOnce(
            new Error("   ")
        );
        expect(await plugin.previewSync()).toBeNull();
        expect(notifySpy).toHaveBeenLastCalledWith("Sync preview failed.");

        // 6. Conflict resolution and resetSyncIndex entry guards block previewSync()
        vi.spyOn(
            ActiveConflictResolver.prototype,
            "isResolvingConflictState"
        ).mockReturnValueOnce(true);
        expect(await plugin.previewSync()).toBeNull();
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Finish resolving conflicts before previewing changes."
        );

        const clearControl: {
            resolve: (() => void) | null;
            started: (() => void) | null;
        } = { resolve: null, started: null };
        const clearStarted: Promise<void> = new Promise<void>((resolve) => {
            clearControl.started = resolve;
        });
        vi.spyOn(SyncStateStore.prototype, "clear").mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    clearControl.resolve = resolve;
                    clearControl.started?.();
                })
        );
        const pendingReset: Promise<boolean> = plugin.resetSyncIndex();
        await Promise.resolve();
        const resetModalSetting =
            MockSetting.instances[MockSetting.instances.length - 1];
        resetModalSetting?.buttons[1]?.buttonEl.click(); // Reset index
        await clearStarted;
        expect(await plugin.previewSync()).toBeNull();
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Local sync index reset is in progress."
        );
        clearControl.resolve?.();
        expect(await pendingReset).toBe(true);

        // 7. Plugin unload during in-flight scan returns null without opening modal or calling triggerSync
        coordinatorTriggerSpy.mockClear();
        const staleControl: {
            resolve: ((summary: SyncPreviewSummary) => void) | null;
        } = { resolve: null };
        const staleScanStarted: Promise<void> = new Promise<void>((resolve) => {
            vi.spyOn(SyncEngine.prototype, "previewSync").mockImplementationOnce(
                () =>
                    new Promise<SyncPreviewSummary>((res) => {
                        staleControl.resolve = res;
                        resolve();
                    })
            );
        });
        const modalCountBeforeStale: number = MockModal.instances.length;
        const stalePreviewPromise: Promise<SyncPreviewSummary | null> =
            plugin.previewSync();
        await staleScanStarted;
        plugin.onunload();
        staleControl.resolve?.(sampleSummary);
        expect(await stalePreviewPromise).toBeNull();
        expect(MockModal.instances.length).toBe(modalCountBeforeStale);
        expect(coordinatorTriggerSpy).not.toHaveBeenCalled();

        // Reload and verify unload while modal is open aborts cleanly
        await plugin.onload();
        plugin.settings = createConfiguredSettings();
        vi.spyOn(SyncEngine.prototype, "previewSync").mockResolvedValueOnce(
            sampleSummary
        );
        const unloadPreviewPromise: Promise<SyncPreviewSummary | null> =
            plugin.previewSync();
        await Promise.resolve();
        await Promise.resolve();
        const openModal = MockModal.instances[MockModal.instances.length - 1];
        expect(openModal?.isOpen).toBe(true);
        plugin.onunload();
        expect(await unloadPreviewPromise).toBeNull();
        expect(openModal?.isOpen).toBe(false);
        expect(plugin.isPreviewingSyncState()).toBe(false);
        expect(coordinatorTriggerSpy).not.toHaveBeenCalled();
    });

    it("enforces bidirectional mutual exclusion during previewSync across sync, reset, conflicts, file-menu, scheduler, and cold-start metadata load", async () => {
        const { app, plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pass");
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        const callbacks: {
            fileMenu: ((menu: Menu, file: TAbstractFile) => void) | null;
            layoutReady: (() => void) | null;
        } = {
            fileMenu: null,
            layoutReady: null
        };
        (app as unknown as { workspace: unknown }).workspace = {
            on: vi.fn((event: string, cb: (menu: Menu, file: TAbstractFile) => void) => {
                if (event === "file-menu") {
                    callbacks.fileMenu = cb;
                }
                return { off: vi.fn() } as unknown as EventRef;
            }),
            onLayoutReady: vi.fn((cb: () => void) => {
                callbacks.layoutReady = cb;
            })
        };
        vi.spyOn(plugin, "loadData").mockResolvedValue(
            createConfiguredSettings({
                enableRealtimeSync: true,
                resumeSyncCooldownSeconds: 60,
                syncOnResume: true
            })
        );
        const readSpy = vi.spyOn(app.vault.adapter, "read");
        const existsSpy = vi
            .spyOn(app.vault.adapter, "exists")
            .mockResolvedValue(true);
        await plugin.onload();
        callbacks.layoutReady?.();

        const sampleSummary: SyncPreviewSummary = {
            conflicts: [],
            deleteLocal: [],
            deleteRemote: [],
            downloads: [],
            estimatedDownloadBytes: 0,
            estimatedUploadBytes: 100,
            foldersToCreate: [],
            massDeletionRisk: null,
            remoteBaseDirExists: true,
            renames: [],
            syncDirection: "bidirectional",
            uploads: [{ isDirectory: false, path: "a.md", size: 100, type: "upload" }],
            warnings: []
        };
        vi.spyOn(SyncEngine.prototype, "previewSync").mockResolvedValueOnce(
            sampleSummary
        );
        const previewPromise: Promise<SyncPreviewSummary | null> =
            plugin.previewSync();
        await Promise.resolve();
        await Promise.resolve();
        expect(plugin.isPreviewingSyncState()).toBe(true);

        // 1. Manual & auto triggerSync, manual & auto targeted sync blocked
        expect(await plugin.triggerSync("manual")).toBeNull();
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Finish or close the sync preview before syncing."
        );
        notifySpy.mockClear();
        expect(await plugin.triggerSync("auto")).toBeNull();
        expect(notifySpy).not.toHaveBeenCalled();

        expect(
            await plugin.triggerTargetedSync([
                { isDirectory: false, path: "a.md", timestamp: Date.now(), type: "modify" }
            ])
        ).toBeNull();
        expect(notifySpy).not.toHaveBeenCalled();

        expect(await plugin.syncSinglePath("a.md", false)).toBeNull();
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Finish or close the sync preview before syncing."
        );

        // 2. resetSyncIndex blocked
        expect(await plugin.resetSyncIndex()).toBe(false);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Close the sync preview before resetting the local sync index."
        );

        // 3. Conflict resolution blocked
        const conflictItem: ActiveConflictItem = {
            conflictPath: "a.conflict-20261201-120000.md",
            mtime: 1000,
            originalPath: "a.md",
            size: 10,
            timestampUtc: "2026-12-01 12:00:00 UTC"
        };
        expect(await plugin.resolveActiveConflict(conflictItem)).toBe(false);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Close the sync preview before resolving conflicts."
        );

        // 4. File Explorer context menu hides "Sync with Nextcloud" while previewing
        const menuTitles: string[] = [];
        const mockMenu: Menu = {
            addItem: (cb: (item: MenuItem) => void): void => {
                const item: MenuItem = {
                    onClick: (): MenuItem => item,
                    setIcon: (): MenuItem => item,
                    setTitle: (title: string): MenuItem => {
                        menuTitles.push(title);
                        return item;
                    }
                } as unknown as MenuItem;
                cb(item);
            }
        } as unknown as Menu;
        const noteFile: MockTFile = new MockTFile();
        noteFile.path = "a.md";
        callbacks.fileMenu?.(mockMenu, noteFile as unknown as TAbstractFile);
        expect(menuTitles).not.toContain("Sync with Nextcloud");
        expect(menuTitles).toContain("Exclude from sync");
        expect(menuTitles).toContain("Open in Nextcloud");

        // 5. Cold-start getCachedRemoteFileId skips disk reload while previewing
        readSpy.mockClear();
        const openSpy = vi.fn();
        vi.stubGlobal("window", {
            addEventListener: globalThis.window.addEventListener.bind(globalThis.window),
            clearInterval: globalThis.clearInterval,
            clearTimeout: globalThis.clearTimeout,
            dispatchEvent: globalThis.window.dispatchEvent.bind(globalThis.window),
            open: openSpy,
            removeEventListener: globalThis.window.removeEventListener.bind(globalThis.window),
            setInterval: globalThis.setInterval,
            setTimeout: globalThis.setTimeout
        });
        await plugin.openPathInNextcloud("a.md", false);
        expect(readSpy).not.toHaveBeenCalled();

        // 6. Real-time watcher defers flush while previewing; resume event does NOT trigger sync or consume cooldown
        const triggerAfterCloseSpy = vi
            .spyOn(plugin, "triggerSync")
            .mockResolvedValue(null);
        window.dispatchEvent(new Event("focus"));
        expect(triggerAfterCloseSpy).not.toHaveBeenCalled();

        // Close preview modal -> subsequent focus immediately triggers resume sync (cooldown unconsumed)
        const openSetting = MockSetting.instances[MockSetting.instances.length - 1];
        openSetting?.buttons[0]?.buttonEl.click();
        await previewPromise;
        expect(plugin.isPreviewingSyncState()).toBe(false);

        window.dispatchEvent(new Event("focus"));
        expect(triggerAfterCloseSpy).toHaveBeenCalledWith("auto");
        triggerAfterCloseSpy.mockRestore();

        // 7. In-flight async eligibility probe returns false when preview starts before probe resolves
        plugin.settings.pauseAutoSyncOnLowBattery = true;
        const probeControl: {
            resolve: ((val: { allowed: boolean; reason: string }) => void) | null;
        } = { resolve: null };
        vi.spyOn(util, "checkAutoSyncEligibilitySync").mockReturnValueOnce(null);
        vi.spyOn(util, "checkAutoSyncEligibility").mockImplementationOnce(
            () =>
                new Promise<{ allowed: boolean; reason: string }>((resolve) => {
                    probeControl.resolve = resolve;
                })
        );
        const autoSyncDuringProbe: Promise<SyncResult | null> =
            plugin.triggerSync("auto");
        vi.spyOn(SyncEngine.prototype, "previewSync").mockResolvedValueOnce(
            sampleSummary
        );
        const previewDuringProbe: Promise<SyncPreviewSummary | null> =
            plugin.previewSync();
        await Promise.resolve();
        await Promise.resolve();
        expect(plugin.isPreviewingSyncState()).toBe(true);
        probeControl.resolve?.({ allowed: true, reason: "" });
        expect(await autoSyncDuringProbe).toBeNull();
        MockSetting.instances[MockSetting.instances.length - 1]?.buttons[0]?.buttonEl.click();
        await previewDuringProbe;
        plugin.settings.pauseAutoSyncOnLowBattery = false;

        // Verify File Explorer shows "Sync with Nextcloud" again once idle
        menuTitles.length = 0;
        callbacks.fileMenu?.(mockMenu, noteFile as unknown as TAbstractFile);
        expect(menuTitles).toContain("Sync with Nextcloud");

        existsSpy.mockRestore();
        plugin.onunload();
    });

    it("preserves desktop preview scan progress when toggling auto-sync pause and defers real-time watcher flushes until preview closes", async () => {
        vi.useFakeTimers();
        const { app, plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pass");
        vi.spyOn(log, "notify").mockImplementation((): void => undefined);
        const statusBarEl: HTMLElement = document.createElement("div");
        statusBarEl.setText = (val: string): void => {
            statusBarEl.textContent = val;
        };
        vi.spyOn(plugin, "addStatusBarItem").mockReturnValue(statusBarEl);

        const vaultListeners: Map<string, Set<(...args: unknown[]) => void>> =
            new Map<string, Set<(...args: unknown[]) => void>>();
        const layoutHolder: { cb: (() => void) | null } = { cb: null };
        (app as unknown as { vault: { on: unknown } }).vault.on = vi.fn(
            (event: string, cb: (...args: unknown[]) => void): EventRef => {
                let set: Set<(...args: unknown[]) => void> | undefined =
                    vaultListeners.get(event);
                if (set === undefined) {
                    set = new Set<(...args: unknown[]) => void>();
                    vaultListeners.set(event, set);
                }
                set.add(cb);
                return {
                    off: (): void => {
                        set?.delete(cb);
                    }
                } as unknown as EventRef;
            }
        );
        (app as unknown as { workspace: unknown }).workspace = {
            on: vi.fn(() => ({ off: vi.fn() }) as unknown as EventRef),
            onLayoutReady: vi.fn((cb: () => void): void => {
                layoutHolder.cb = cb;
            })
        };
        vi.spyOn(plugin, "loadData").mockResolvedValue(
            createConfiguredSettings({
                enableRealtimeSync: true,
                realtimeDebounceSeconds: 5
            })
        );
        await plugin.onload();
        layoutHolder.cb?.();

        const sampleSummary: SyncPreviewSummary = {
            conflicts: [],
            deleteLocal: [],
            deleteRemote: [],
            downloads: [],
            estimatedDownloadBytes: 0,
            estimatedUploadBytes: 100,
            foldersToCreate: [],
            massDeletionRisk: null,
            remoteBaseDirExists: true,
            renames: [],
            syncDirection: "bidirectional",
            uploads: [{ isDirectory: false, path: "edit.md", size: 100, type: "upload" }],
            warnings: []
        };
        const scanControl: {
            resolve: ((summary: SyncPreviewSummary) => void) | null;
        } = { resolve: null };
        const scanStarted: Promise<void> = new Promise<void>((resolve) => {
            vi.spyOn(SyncEngine.prototype, "previewSync").mockImplementationOnce(
                () =>
                    new Promise<SyncPreviewSummary>((res) => {
                        scanControl.resolve = res;
                        resolve();
                    })
            );
        });
        const targetedSpy = vi
            .spyOn(plugin, "triggerTargetedSync")
            .mockResolvedValue(null);

        const previewPromise: Promise<SyncPreviewSummary | null> =
            plugin.previewSync();
        await scanStarted;
        expect(statusBarEl.textContent).toBe("Previewing sync changes...");

        // Toggling pause during in-flight preview scan must NOT overwrite active progress text
        plugin.setAutoSyncPaused(true);
        expect(statusBarEl.textContent).toBe("Previewing sync changes...");
        expect(statusBarEl.classList.contains("vaultdav-status-paused")).toBe(false);

        // Once scan completes and clears progress before opening modal, paused indicator appears
        scanControl.resolve?.(sampleSummary);
        await Promise.resolve();
        await Promise.resolve();
        expect(statusBarEl.textContent).toBe("VaultDAV: paused");
        expect(statusBarEl.classList.contains("vaultdav-status-paused")).toBe(true);

        // Resuming while preview modal is open updates status bar immediately (no longer in progress mode)
        plugin.setAutoSyncPaused(false);
        expect(statusBarEl.textContent).toBe("");
        expect(statusBarEl.classList.contains("vaultdav-status-paused")).toBe(false);

        // Vault edit while preview modal is open is queued and deferred past debounce window
        const editedFile: MockTFile = new MockTFile();
        editedFile.path = "edit.md";
        for (const cb of vaultListeners.get("modify") ?? []) {
            cb(editedFile);
        }
        vi.advanceTimersByTime(10_000);
        expect(targetedSpy).not.toHaveBeenCalled();

        // Closing preview modal allows the deferred watcher batch to flush on next debounce tick
        const openSetting = MockSetting.instances[MockSetting.instances.length - 1];
        openSetting?.buttons[0]?.buttonEl.click();
        await previewPromise;
        expect(plugin.isPreviewingSyncState()).toBe(false);

        vi.advanceTimersByTime(5_000);
        expect(targetedSpy).toHaveBeenCalledTimes(1);
        expect(targetedSpy).toHaveBeenCalledWith([
            expect.objectContaining({ path: "edit.md", type: "modify" })
        ]);

        plugin.onunload();
    });

    it("defers watcher flushes, preserves resume cooldown, guards eligibility/conflicts, and refreshes SyncLogView toolbar during resetSyncIndex()", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));
        const { app, plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);

        const vaultListeners: Map<string, Set<(...args: unknown[]) => void>> =
            new Map<string, Set<(...args: unknown[]) => void>>();
        const layoutHolder: { cb: (() => void) | null } = { cb: null };
        (app as unknown as { vault: { on: unknown } }).vault.on = vi.fn(
            (event: string, cb: (...args: unknown[]) => void): EventRef => {
                let set: Set<(...args: unknown[]) => void> | undefined =
                    vaultListeners.get(event);
                if (set === undefined) {
                    set = new Set<(...args: unknown[]) => void>();
                    vaultListeners.set(event, set);
                }
                set.add(cb);
                return {
                    off: (): void => {
                        set?.delete(cb);
                    }
                } as unknown as EventRef;
            }
        );
        const leaf: MockWorkspaceLeaf = new MockWorkspaceLeaf(app);
        const logView: SyncLogView = new SyncLogView(
            leaf as unknown as import("obsidian").WorkspaceLeaf,
            plugin
        );
        leaf.view = logView;
        const refreshStatusSpy = vi
            .spyOn(logView, "refreshSyncStatus")
            .mockImplementation((): void => undefined);
        (app as unknown as { workspace: unknown }).workspace = {
            getLeavesOfType: vi.fn(() => [leaf]),
            on: vi.fn(() => ({ off: vi.fn() }) as unknown as EventRef),
            onLayoutReady: vi.fn((cb: () => void): void => {
                layoutHolder.cb = cb;
            })
        };
        vi.spyOn(plugin, "loadData").mockResolvedValue(
            createConfiguredSettings({
                enableRealtimeSync: true,
                pauseAutoSyncOnLowBattery: true,
                realtimeDebounceSeconds: 5,
                resumeSyncCooldownSeconds: 60,
                syncOnResume: true
            })
        );
        await plugin.onload();
        layoutHolder.cb?.();

        const clearDeferred: { resolve: (() => void) | null } = {
            resolve: null
        };
        vi.spyOn(SyncStateStore.prototype, "clear").mockImplementationOnce(
            (): Promise<void> =>
                new Promise<void>((resolve: () => void): void => {
                    clearDeferred.resolve = resolve;
                })
        );

        const targetedSpy = vi
            .spyOn(plugin, "triggerTargetedSync")
            .mockResolvedValue(null);
        const triggerSyncSpy = vi
            .spyOn(plugin, "triggerSync")
            .mockResolvedValue(null);

        refreshStatusSpy.mockClear();
        const resetPromise: Promise<boolean> = plugin.resetSyncIndex();
        MockSetting.instances[0]?.buttons[1]?.buttonEl.click();
        await vi.waitFor(() => {
            expect(clearDeferred.resolve).not.toBeNull();
        });
        // Entering resetSyncIndex refreshes SyncLogView toolbar
        expect(refreshStatusSpy).toHaveBeenCalledTimes(1);

        // 1. Vault edit during resetSyncIndex is deferred past debounce rather than dropped
        const editedFile: MockTFile = new MockTFile();
        editedFile.path = "deferred-during-reset.md";
        for (const cb of vaultListeners.get("modify") ?? []) {
            cb(editedFile);
        }
        vi.advanceTimersByTime(10_000);
        expect(targetedSpy).not.toHaveBeenCalled();

        // 2. Focus/resume event during resetSyncIndex does NOT trigger sync or consume cooldown
        window.dispatchEvent(new Event("focus"));
        expect(triggerSyncSpy).not.toHaveBeenCalled();

        // 3. Active conflict resolution (single and batch) is blocked during resetSyncIndex
        const conflictItem: ActiveConflictItem = {
            conflictPath: "Notes/A.conflict-20261220-120000.md",
            mtime: 1000,
            originalPath: "Notes/A.md",
            size: 10,
            timestampUtc: "20261220-120000"
        };
        expect(await plugin.resolveActiveConflict(conflictItem)).toBe(false);
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Local sync index reset is in progress."
        );
        notifySpy.mockClear();
        await plugin.resolveActiveConflicts();
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Local sync index reset is in progress."
        );

        // 4. Async eligibility probe resolving during resetSyncIndex returns false
        const probeControl: {
            resolve:
                | ((val: { allowed: boolean; reason: string }) => void)
                | null;
        } = { resolve: null };
        vi.spyOn(util, "checkAutoSyncEligibility").mockImplementationOnce(
            () =>
                new Promise<{ allowed: boolean; reason: string }>((resolve) => {
                    probeControl.resolve = resolve;
                })
        );
        const schedulerRef = (
            plugin as unknown as {
                scheduler: {
                    awaitAutoSyncEligibility: (
                        prefix: string
                    ) => Promise<boolean>;
                };
            }
        ).scheduler;
        const eligPromise: Promise<boolean> =
            schedulerRef.awaitAutoSyncEligibility("Skipping auto-sync");
        probeControl.resolve?.({ allowed: true, reason: "" });
        expect(await eligPromise).toBe(false);

        // Finish resetSyncIndex -> toolbar refreshes again, deferred edit flushes, cooldown unconsumed
        clearDeferred.resolve?.();
        expect(await resetPromise).toBe(true);
        expect(refreshStatusSpy).toHaveBeenCalledTimes(2);

        window.dispatchEvent(new Event("focus"));
        expect(triggerSyncSpy).toHaveBeenCalledWith("auto");

        vi.advanceTimersByTime(5_000);
        expect(targetedSpy).toHaveBeenCalledTimes(1);
        expect(targetedSpy).toHaveBeenCalledWith([
            expect.objectContaining({
                path: "deferred-during-reset.md",
                type: "modify"
            })
        ]);

        // 5. Batch resolveActiveConflicts loop stops early if resetSyncIndex becomes active mid-batch
        const encoder: TextEncoder = new TextEncoder();
        const fileBuf: ArrayBuffer = encoder.encode("same-len").buffer;
        const conflictA: MockTFile = new MockTFile();
        conflictA.path = "Notes/One.conflict-20261220-120000.md";
        conflictA.stat = { ctime: 1000, mtime: 2000, size: 8 };
        const conflictB: MockTFile = new MockTFile();
        conflictB.path = "Notes/Two.conflict-20261220-120001.md";
        conflictB.stat = { ctime: 1000, mtime: 2000, size: 8 };
        Object.assign(app.vault, {
            getFiles: vi.fn(() => [conflictA, conflictB])
        });
        Object.assign(app.vault.adapter, {
            exists: vi.fn().mockResolvedValue(true),
            readBinary: vi.fn().mockResolvedValue(fileBuf),
            stat: vi.fn().mockResolvedValue({
                ctime: 1000,
                mtime: 2000,
                size: 8,
                type: "file"
            }),
            trashLocal: vi.fn().mockResolvedValue(undefined)
        });
        let resettingFlag: boolean = false;
        const batchResolver: ActiveConflictResolver = new ActiveConflictResolver(
            {
                app,
                getFileManager: (): FileManager | null => null,
                getLifecycleVersion: (): number => 1,
                isPreviewingSync: (): boolean => false,
                isResettingSyncIndex: (): boolean => resettingFlag,
                isSyncing: (): boolean => false,
                isUnloaded: (): boolean => false,
                refreshSyncLogViews: (): void => undefined
            }
        );
        MockModal.instances.length = 0;
        MockSetting.instances.length = 0;
        const batchPromise: Promise<void> =
            batchResolver.resolveActiveConflicts();
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(1);
        });
        resettingFlag = true;
        MockSetting.instances[0]?.buttons[0]?.buttonEl.click();
        await batchPromise;
        // Second conflict modal must never open once resetSyncIndex became active
        expect(MockModal.instances.length).toBe(1);

        plugin.onunload();
    });

    it("enforces lazy keep_remote post-read TOCTOU verification and active_conflict_io defense-in-depth hardening", async () => {
        const encoder: TextEncoder = new TextEncoder();
        const toBuffer = (text: string): ArrayBuffer => {
            const bytes: Uint8Array = encoder.encode(text);
            const buf: ArrayBuffer = new ArrayBuffer(bytes.byteLength);
            new Uint8Array(buf).set(bytes);
            return buf;
        };

        const { app, plugin } = createTestPlugin();
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        vi.spyOn(log, "warn").mockImplementation((): void => undefined);

        const files: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>();
        const mtimes: Map<string, number> = new Map<string, number>();
        const statSizes: Map<string, number> = new Map<string, number>();

        const largeItem: ActiveConflictItem = {
            conflictPath: "Media/Large.conflict-20261220-120000.bin",
            mtime: 3000,
            originalPath: "Media/Large.bin",
            size: MAX_DIFF_TEXT_BYTES + 4096,
            timestampUtc: "20261220-120000"
        };
        files.set(largeItem.originalPath, toBuffer("orig-large"));
        files.set(largeItem.conflictPath, toBuffer("conflict-large"));
        statSizes.set(largeItem.originalPath, MAX_DIFF_TEXT_BYTES + 2048);
        statSizes.set(largeItem.conflictPath, MAX_DIFF_TEXT_BYTES + 4096);
        mtimes.set(largeItem.originalPath, 3000);
        mtimes.set(largeItem.conflictPath, 3000);

        const writeBinaryMock = vi.fn(
            async (path: string, data: ArrayBuffer): Promise<void> => {
                files.set(path, data);
            }
        );
        const trashLocalMock = vi.fn(async (path: string): Promise<void> => {
            files.delete(path);
        });
        const removeMock = vi.fn(async (path: string): Promise<void> => {
            files.delete(path);
        });
        const statMock = vi.fn(async (path: string) => {
            if (!files.has(path) && !statSizes.has(path)) {
                return null;
            }
            return {
                ctime: 1000,
                mtime: mtimes.get(path) ?? 3000,
                size: statSizes.get(path) ?? files.get(path)?.byteLength ?? 0,
                type: "file" as const
            };
        });
        // Simulate conflict copy mutating during/right after lazy readBinary before writeBinary
        const readBinaryMock = vi.fn(
            async (path: string): Promise<ArrayBuffer> => {
                const buf: ArrayBuffer = files.get(path) ?? new ArrayBuffer(0);
                if (path === largeItem.conflictPath) {
                    mtimes.set(largeItem.conflictPath, 9999);
                }
                return buf;
            }
        );

        Object.assign(app.vault.adapter, {
            exists: vi.fn(async (path: string): Promise<boolean> =>
                files.has(path)
            ),
            readBinary: readBinaryMock,
            remove: removeMock,
            stat: statMock,
            trashLocal: trashLocalMock,
            writeBinary: writeBinaryMock
        });

        // 1. Lazy keep_remote detects conflict copy change between readBinary and writeBinary
        const lazyRacePromise: Promise<boolean> =
            plugin.resolveActiveConflict(largeItem);
        await vi.waitFor(() => {
            expect(MockModal.instances.length).toBe(1);
        });
        MockSetting.instances[0]?.buttons[1]?.buttonEl.click();
        await expect(lazyRacePromise).resolves.toBe(false);
        expect(readBinaryMock).toHaveBeenCalledTimes(1);
        expect(writeBinaryMock).not.toHaveBeenCalled();
        expect(trashLocalMock).not.toHaveBeenCalled();
        expect(notifySpy).toHaveBeenLastCalledWith(
            "Conflict copy changed while modal was open; conflict resolution aborted."
        );

        // 2. trashResolvedConflictCopy rejects non-conflict copy paths (defense-in-depth)
        const hostWithoutFileManager: ActiveConflictHost = {
            app,
            getFileManager: (): FileManager | null => null,
            getLifecycleVersion: (): number => 1,
            isSyncing: (): boolean => false,
            isUnloaded: (): boolean => false,
            refreshSyncLogViews: (): void => undefined
        };
        await expect(
            trashResolvedConflictCopy(
                hostWithoutFileManager,
                "Notes/PlainNote.md",
                ".obsidian"
            )
        ).rejects.toThrow("invalid or excluded path");

        // 3. trashResolvedConflictCopy validates getAbstractFileByPath even when fileManager is null
        const folderCandidate: MockTFolder = new MockTFolder();
        folderCandidate.path = largeItem.conflictPath;
        Object.assign(app.vault, {
            getAbstractFileByPath: vi.fn(
                (): TAbstractFile => folderCandidate as unknown as TAbstractFile
            )
        });
        mtimes.set(largeItem.conflictPath, 3000);
        trashLocalMock.mockClear();
        removeMock.mockClear();
        await expect(
            trashResolvedConflictCopy(
                hostWithoutFileManager,
                largeItem.conflictPath,
                ".obsidian"
            )
        ).rejects.toThrow("target is a directory");
        expect(trashLocalMock).not.toHaveBeenCalled();
        expect(removeMock).not.toHaveBeenCalled();

        // 4. writeResolvedOriginal fails closed when adapter.stat is missing and stat verification was requested
        const noStatAdapter = {
            ...app.vault.adapter,
            stat: undefined
        };
        const noStatHost: ActiveConflictHost = {
            app: {
                vault: {
                    adapter: noStatAdapter,
                    configDir: ".obsidian"
                }
            } as unknown as App,
            getFileManager: (): FileManager | null => null,
            getLifecycleVersion: (): number => 1,
            isSyncing: (): boolean => false,
            isUnloaded: (): boolean => false,
            refreshSyncLogViews: (): void => undefined
        };
        writeBinaryMock.mockClear();
        const controller: AbortController = new AbortController();
        const failClosedResult = await writeResolvedOriginal(
            noStatHost,
            "Notes/Target.md",
            toBuffer("updated"),
            { ctime: 1000, mtime: 2000, size: 5, type: "file" },
            null,
            controller.signal
        );
        expect(failClosedResult).toEqual({
            needsRefresh: true,
            outcome: "error"
        });
        expect(writeBinaryMock).not.toHaveBeenCalled();

        // When both initialOriginalStat and conflictExpectation are null, no stat verification was requested -> write proceeds
        const noCheckResult = await writeResolvedOriginal(
            noStatHost,
            "Notes/Target.md",
            toBuffer("updated"),
            null,
            null,
            controller.signal
        );
        expect(noCheckResult).toBeNull();
        expect(writeBinaryMock).toHaveBeenCalledTimes(1);
    });

    it("restores SecretStorage on signInWithNextcloud save failure, guards concurrent field edits and mid-save aborts, and preserves watcher queue on failed excludePathFromSync", async () => {
        const makeResp = (status: number, text: string): RequestUrlResponse => ({
            arrayBuffer: new ArrayBuffer(0),
            headers: {},
            json: {},
            status,
            text
        });
        const initJson: string = JSON.stringify({
            login: "https://cloud.example.com/login/v2/flow/tok",
            poll: {
                endpoint: "https://cloud.example.com/login/v2/poll",
                token: "poll-tok"
            }
        });
        const credsJson: string = JSON.stringify({
            appPassword: "new-generated-app-password",
            loginName: "bob",
            server: "https://cloud.example.com/nextcloud"
        });

        const { app, plugin, secretStorage } = createTestPlugin();
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        vi.spyOn(log, "error").mockImplementation((): void => undefined);
        vi.spyOn(window, "open").mockReturnValue(null);
        const requestSpy = vi.spyOn(obsidian, "requestUrl");

        // 1. Reused SecretStorage slot is restored to prior secret when saveSettings() fails
        secretStorage.setSecret("existing-slot", "prior-good-password");
        plugin.settings = createConfiguredSettings({
            appPasswordSecret: "existing-slot",
            url: "https://cloud.example.com",
            username: "alice"
        });
        const saveDataSpy = vi
            .spyOn(plugin, "saveData")
            .mockRejectedValueOnce(new Error("ENOSPC"));
        requestSpy
            .mockResolvedValueOnce(makeResp(200, initJson))
            .mockResolvedValueOnce(makeResp(200, credsJson));
        expect(await plugin.signInWithNextcloud()).toBe(false);
        expect(secretStorage.getSecret("existing-slot")).toBe(
            "prior-good-password"
        );
        expect(plugin.settings.url).toBe("https://cloud.example.com");
        expect(plugin.settings.username).toBe("alice");
        expect(plugin.settings.appPasswordSecret).toBe("existing-slot");

        // 2. Concurrent field edits during in-flight saveSettings() are NOT clobbered on rejection
        secretStorage.setSecret("existing-slot", "prior-good-password");
        secretStorage.setSecret("concurrent-slot", "concurrent-password");
        let rejectConcurrentSave!: (err: Error) => void;
        let markConcurrentSaveStarted!: () => void;
        const concurrentSaveStarted: Promise<void> = new Promise<void>(
            (resolve) => {
                markConcurrentSaveStarted = resolve;
            }
        );
        saveDataSpy.mockImplementationOnce(
            (): Promise<void> => {
                markConcurrentSaveStarted();
                return new Promise<void>((_resolve, reject) => {
                    rejectConcurrentSave = reject;
                });
            }
        );
        requestSpy
            .mockResolvedValueOnce(makeResp(200, initJson))
            .mockResolvedValueOnce(makeResp(200, credsJson));
        const concurrentFlow: Promise<boolean> = plugin.signInWithNextcloud();
        await concurrentSaveStarted;
        plugin.settings.url = "https://concurrent-edit.example.com";
        plugin.settings.appPasswordSecret = "concurrent-slot";
        rejectConcurrentSave(new Error("save failed"));
        expect(await concurrentFlow).toBe(false);
        expect(plugin.settings.url).toBe(
            "https://concurrent-edit.example.com"
        );
        expect(plugin.settings.username).toBe("alice");
        expect(plugin.settings.appPasswordSecret).toBe("concurrent-slot");
        expect(secretStorage.getSecret("concurrent-slot")).toBe(
            "concurrent-password"
        );
        // SecretStorage on existing-slot was not reverted because appPasswordSecret changed concurrently
        expect(secretStorage.getSecret("existing-slot")).toBe(
            "new-generated-app-password"
        );

        // 3. cancelSignIn() mid-saveSettings() suppresses both success notice and catch rollback/notice
        plugin.settings.url = "https://cloud.example.com";
        plugin.settings.username = "alice";
        plugin.settings.appPasswordSecret = "existing-slot";
        let resolveAbortedSave!: () => void;
        let markAbortedSaveStarted!: () => void;
        const abortedSaveStarted: Promise<void> = new Promise<void>(
            (resolve) => {
                markAbortedSaveStarted = resolve;
            }
        );
        saveDataSpy.mockImplementationOnce(
            (): Promise<void> => {
                markAbortedSaveStarted();
                return new Promise<void>((resolve) => {
                    resolveAbortedSave = resolve;
                });
            }
        );
        notifySpy.mockClear();
        requestSpy
            .mockResolvedValueOnce(makeResp(200, initJson))
            .mockResolvedValueOnce(makeResp(200, credsJson));
        const cancelledMidSaveFlow: Promise<boolean> =
            plugin.signInWithNextcloud();
        await abortedSaveStarted;
        plugin.cancelSignIn();
        resolveAbortedSave();
        expect(await cancelledMidSaveFlow).toBe(false);
        expect(notifySpy).not.toHaveBeenCalledWith("Signed in to Nextcloud.");

        // 3b. cancelSignIn() mid-saveSettings() when saveSettings() rejects still rolls back settings and SecretStorage while suppressing error notice
        secretStorage.setSecret("existing-slot", "prior-good-password");
        plugin.settings.url = "https://cloud.example.com";
        plugin.settings.username = "alice";
        plugin.settings.appPasswordSecret = "existing-slot";
        let rejectAbortedSave!: (err: Error) => void;
        let markRejectAbortedSaveStarted!: () => void;
        const rejectAbortedSaveStarted: Promise<void> = new Promise<void>(
            (resolve) => {
                markRejectAbortedSaveStarted = resolve;
            }
        );
        saveDataSpy.mockImplementationOnce(
            (): Promise<void> => {
                markRejectAbortedSaveStarted();
                return new Promise<void>((_resolve, reject) => {
                    rejectAbortedSave = reject;
                });
            }
        );
        notifySpy.mockClear();
        requestSpy
            .mockResolvedValueOnce(makeResp(200, initJson))
            .mockResolvedValueOnce(makeResp(200, credsJson));
        const cancelledRejectFlow: Promise<boolean> =
            plugin.signInWithNextcloud();
        await rejectAbortedSaveStarted;
        plugin.cancelSignIn();
        rejectAbortedSave(new Error("aborted write error"));
        expect(await cancelledRejectFlow).toBe(false);
        expect(plugin.settings.url).toBe("https://cloud.example.com");
        expect(plugin.settings.username).toBe("alice");
        expect(plugin.settings.appPasswordSecret).toBe("existing-slot");
        expect(secretStorage.getSecret("existing-slot")).toBe(
            "prior-good-password"
        );
        expect(notifySpy).not.toHaveBeenCalledWith(
            "Sign-in failed: could not save settings."
        );

        // 4. Failed excludePathFromSync() must NOT prematurely evict queued VaultWatcher events before rollback
        vi.useFakeTimers();
        const vaultListeners: Map<string, Set<(...args: unknown[]) => void>> =
            new Map<string, Set<(...args: unknown[]) => void>>();
        const layoutHolder: { cb: (() => void) | null } = { cb: null };
        (app as unknown as { vault: { on: unknown } }).vault.on = vi.fn(
            (event: string, cb: (...args: unknown[]) => void): EventRef => {
                let set: Set<(...args: unknown[]) => void> | undefined =
                    vaultListeners.get(event);
                if (set === undefined) {
                    set = new Set<(...args: unknown[]) => void>();
                    vaultListeners.set(event, set);
                }
                set.add(cb);
                return {
                    off: (): void => {
                        set?.delete(cb);
                    }
                } as unknown as EventRef;
            }
        );
        (app as unknown as { workspace: unknown }).workspace = {
            on: vi.fn(() => ({ off: vi.fn() }) as unknown as EventRef),
            onLayoutReady: vi.fn((cb: () => void): void => {
                layoutHolder.cb = cb;
            })
        };
        vi.spyOn(plugin, "loadData").mockResolvedValue(
            createConfiguredSettings({
                enableRealtimeSync: true,
                ignorePatterns: "/existing.md",
                realtimeDebounceSeconds: 5
            })
        );
        await plugin.onload();
        layoutHolder.cb?.();

        const targetedSpy = vi
            .spyOn(plugin, "triggerTargetedSync")
            .mockResolvedValue(null);
        const draftFile: MockTFile = new MockTFile();
        draftFile.path = "draft.md";
        for (const cb of vaultListeners.get("modify") ?? []) {
            cb(draftFile);
        }

        saveDataSpy.mockRejectedValueOnce(new Error("Disk full"));
        expect(await plugin.excludePathFromSync("draft.md", false)).toBe(false);
        expect(plugin.settings.ignorePatterns).toBe("/existing.md");

        vi.advanceTimersByTime(5_000);
        expect(targetedSpy).toHaveBeenCalledTimes(1);
        expect(targetedSpy).toHaveBeenCalledWith([
            expect.objectContaining({ path: "draft.md", type: "modify" })
        ]);
        plugin.onunload();
    });

    it("deduplicates openSyncLogView and cold-start metadata reads, guards history load/ensureLoaded/isUnloadedState, resets config failure in triggerTargetedSync, avoids keychain reads in busy file-menu, and cleans up partial scheduler registrations", async () => {
        const { app, plugin, secretStorage } = createTestPlugin("My Vault");
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        vi.spyOn(log, "warn").mockImplementation((): void => undefined);
        vi.spyOn(log, "debug").mockImplementation((): void => undefined);

        // 1. Concurrent openSyncLogView() calls deduplicate via single-flight promise
        let resolveViewState!: () => void;
        const createdLeaf: MockWorkspaceLeaf = new MockWorkspaceLeaf(app);
        const setViewStateSpy = vi
            .spyOn(createdLeaf, "setViewState")
            .mockImplementation(
                (): Promise<void> =>
                    new Promise<void>((resolve) => {
                        resolveViewState = resolve;
                    })
            );
        const getRightLeafSpy = vi.fn(() => createdLeaf);
        const revealLeafSpy = vi.fn().mockResolvedValue(undefined);
        const callbacks: {
            fileMenu: ((menu: Menu, file: TAbstractFile) => void) | null;
            layoutReady: (() => void) | null;
        } = {
            fileMenu: null,
            layoutReady: null
        };
        (app as unknown as { workspace: unknown }).workspace = {
            getLeavesOfType: vi.fn(() => []),
            getRightLeaf: getRightLeafSpy,
            on: vi.fn((event: string, cb: (menu: Menu, file: TAbstractFile) => void) => {
                if (event === "file-menu") {
                    callbacks.fileMenu = cb;
                }
                return { off: vi.fn() } as unknown as EventRef;
            }),
            onLayoutReady: vi.fn((cb: () => void) => {
                callbacks.layoutReady = cb;
            }),
            revealLeaf: revealLeafSpy
        };
        vi.spyOn(plugin, "loadData").mockResolvedValue(
            createConfiguredSettings({ enableRealtimeSync: true })
        );
        await plugin.onload();
        expect(plugin.isUnloadedState()).toBe(false);

        const openA: Promise<void> = plugin.openSyncLogView();
        const openB: Promise<void> = plugin.openSyncLogView();
        resolveViewState();
        await Promise.all([openA, openB]);
        expect(getRightLeafSpy).toHaveBeenCalledTimes(1);
        expect(setViewStateSpy).toHaveBeenCalledTimes(1);
        expect(revealLeafSpy).toHaveBeenCalledTimes(1);

        // 2. handleFileMenu checks O(1) busy flags BEFORE calling SecretStorage.getSecret()
        const getSecretSpy = vi.spyOn(secretStorage, "getSecret");
        const mockMenu: Menu = {
            addItem: (cb: (item: MenuItem) => void): void => {
                const item: MenuItem = {
                    onClick: (): MenuItem => item,
                    setIcon: (): MenuItem => item,
                    setTitle: (): MenuItem => item
                } as unknown as MenuItem;
                cb(item);
            }
        } as unknown as Menu;
        const noteFile: MockTFile = new MockTFile();
        noteFile.path = "note.md";
        plugin.isSyncing = true;
        getSecretSpy.mockClear();
        callbacks.fileMenu?.(mockMenu, noteFile as unknown as TAbstractFile);
        expect(getSecretSpy).not.toHaveBeenCalled();
        plugin.isSyncing = false;

        // 3. triggerTargetedSync resets lastAutoConfigFailureState when credentials recover
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "");
        notifySpy.mockClear();
        await plugin.triggerSync("auto");
        expect(notifySpy).toHaveBeenCalledTimes(1);
        notifySpy.mockClear();
        await plugin.triggerSync("auto");
        expect(notifySpy).not.toHaveBeenCalled();

        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
        vi.spyOn(SyncEngine.prototype, "runTargetedSync").mockResolvedValueOnce(
            {
                conflictsResolved: 0,
                deletedLocal: 0,
                deletedRemote: 0,
                downloaded: 0,
                errors: [],
                events: [],
                summary: createEmptyRunSummary(),
                timestamp: Date.now(),
                uploaded: 1
            }
        );
        vi.spyOn(
            SyncHistoryStore.prototype,
            "recordRunWithoutSnapshot"
        ).mockResolvedValue(undefined);
        await plugin.triggerTargetedSync([
            {
                isDirectory: false,
                path: "note.md",
                timestamp: Date.now(),
                type: "modify"
            }
        ]);
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "");
        notifySpy.mockClear();
        await plugin.triggerSync("auto");
        expect(notifySpy).toHaveBeenCalledWith(
            "App password secret was not found in secret storage."
        );
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");

        // 4. ensureSyncHistoryLoaded() uses store.ensureLoaded() cache and guards unloaded/stale state
        const ensureLoadedSpy = vi.spyOn(
            SyncHistoryStore.prototype,
            "ensureLoaded"
        );
        const loadHistorySpy = vi.spyOn(SyncHistoryStore.prototype, "load");
        await plugin.ensureSyncHistoryLoaded();
        await plugin.ensureSyncHistoryLoaded();
        expect(ensureLoadedSpy).toHaveBeenCalledTimes(2);
        expect(loadHistorySpy).not.toHaveBeenCalled();

        // SyncLogView.handleClearHistory suppresses false "Sync history cleared." notice when plugin unloads mid-clear
        let resolveClear!: () => void;
        vi.spyOn(SyncHistoryStore.prototype, "clear").mockImplementationOnce(
            (): Promise<void> =>
                new Promise<void>((resolve) => {
                    resolveClear = resolve;
                })
        );
        const viewLeaf: MockWorkspaceLeaf = new MockWorkspaceLeaf(app);
        const view: SyncLogView = new SyncLogView(
            viewLeaf as unknown as import("obsidian").WorkspaceLeaf,
            plugin
        );
        await view.onOpen();
        const clearBtn: HTMLButtonElement | null = view.contentEl.querySelector(
            ".vaultdav-log-clear-btn"
        );
        if (clearBtn !== null) {
            clearBtn.click();
        }
        // Confirm clear via SyncLogView internal handler directly if history was empty
        notifySpy.mockClear();
        const clearHandlePromise: Promise<void> = (
            view as unknown as { handleClearHistory: () => Promise<void> }
        ).handleClearHistory();
        plugin.onunload();
        expect(plugin.isUnloadedState()).toBe(true);
        resolveClear();
        await clearHandlePromise;
        expect(notifySpy).not.toHaveBeenCalledWith("Sync history cleared.");
        expect(await plugin.loadSyncHistory()).toEqual([]);
        expect(await plugin.ensureSyncHistoryLoaded()).toEqual([]);

        // 5. Cold-start getCachedRemoteFileId deduplicates concurrent loadMetadata() and resetSyncIndex marks store loaded
        await plugin.onload();
        plugin.settings = createConfiguredSettings({
            remoteBaseDir: "",
            url: "https://cloud.example.com/nextcloud",
            username: "alice"
        });
        const expectedBaseUrl: string =
            "https://cloud.example.com/nextcloud/remote.php/dav/files/alice/My%20Vault";
        const statePayload: string = JSON.stringify({
            records: {
                "Projects/Plan.md": {
                    etag: "e1",
                    isDirectory: false,
                    lastSyncTime: 1000,
                    localMtime: 1000,
                    path: "Projects/Plan.md",
                    remoteFileId: "424242",
                    remoteMtime: 1000,
                    size: 10
                }
            },
            remoteTarget: expectedBaseUrl,
            remoteTargetId: "nextcloud",
            version: 1
        });
        const openSpy = vi.fn();
        vi.stubGlobal("window", {
            addEventListener: globalThis.window.addEventListener.bind(
                globalThis.window
            ),
            clearInterval: globalThis.clearInterval,
            clearTimeout: globalThis.clearTimeout,
            dispatchEvent: globalThis.window.dispatchEvent.bind(
                globalThis.window
            ),
            open: openSpy,
            removeEventListener: globalThis.window.removeEventListener.bind(
                globalThis.window
            ),
            setInterval: globalThis.setInterval,
            setTimeout: globalThis.setTimeout
        });
        vi.spyOn(app.vault.adapter, "exists").mockResolvedValue(true);
        (app.vault.adapter as unknown as { stat: unknown }).stat = vi.fn(
            async () => ({
                ctime: 1000,
                mtime: 1000,
                size: statePayload.length,
                type: "file" as const
            })
        );
        let resolveRead!: (value: string) => void;
        const readSpy = vi.spyOn(app.vault.adapter, "read").mockImplementation(
            (): Promise<string> =>
                new Promise<string>((resolve) => {
                    resolveRead = resolve;
                })
        );
        const openFirst: Promise<boolean> = plugin.openPathInNextcloud(
            "Projects/Plan.md",
            false
        );
        const openSecond: Promise<boolean> = plugin.openPathInNextcloud(
            "Projects/Plan.md",
            false
        );
        await vi.waitFor(() => {
            expect(readSpy).toHaveBeenCalledTimes(1);
        });
        resolveRead(statePayload);
        expect(await Promise.all([openFirst, openSecond])).toEqual([
            true,
            true
        ]);
        expect(readSpy).toHaveBeenCalledTimes(1);
        expect(openSpy).toHaveBeenCalledWith(
            "https://cloud.example.com/nextcloud/apps/files/files/424242",
            "_blank",
            "noopener,noreferrer"
        );

        // Fresh cold start -> resetSyncIndex() marks state store loaded so subsequent openPathInNextcloud avoids disk read
        await plugin.onload();
        plugin.settings = createConfiguredSettings({
            remoteBaseDir: "",
            url: "https://cloud.example.com/nextcloud",
            username: "alice"
        });
        readSpy.mockClear();
        vi.spyOn(SyncStateStore.prototype, "clear").mockResolvedValueOnce(
            undefined
        );
        MockModal.instances.length = 0;
        MockSetting.instances.length = 0;
        const resetAfterLoad: Promise<boolean> = plugin.resetSyncIndex();
        MockSetting.instances[0]?.buttons[1]?.buttonEl.click();
        expect(await resetAfterLoad).toBe(true);
        expect(
            await plugin.openPathInNextcloud("Projects/Plan.md", false)
        ).toBe(true);
        expect(readSpy).not.toHaveBeenCalled();

        // 6. Scheduler cleans up child Component and VaultWatcher if partial listener registration throws
        let registeredEvents: number = 0;
        let disposedEvents: number = 0;
        const disposeWatcherSpy = vi.spyOn(VaultWatcher.prototype, "dispose");
        (app as unknown as { vault: { on: unknown } }).vault.on = vi.fn(
            (event: string): EventRef => {
                if (event === "delete") {
                    throw new Error("vault listener failure");
                }
                registeredEvents += 1;
                return {
                    off: (): void => {
                        disposedEvents += 1;
                    }
                } as unknown as EventRef;
            }
        );
        await plugin.onload();
        plugin.settings = createConfiguredSettings({
            enableRealtimeSync: true
        });
        const childrenBefore: number = (
            plugin as unknown as MockComponent
        ).children.length;
        expect(() => {
            callbacks.layoutReady?.();
        }).toThrow("vault listener failure");
        expect(registeredEvents).toBe(2);
        expect(disposedEvents).toBe(2);
        expect(disposeWatcherSpy).toHaveBeenCalled();
        expect((plugin as unknown as MockComponent).children.length).toBe(
            childrenBefore
        );

        // 6b. Scheduler also cleans up lifecycle child Component if DOM listener registration throws partway
        const removedDomEvents: string[] = [];
        const addWindowListener = vi.fn((type: string): void => {
            if (type === "online") {
                throw new Error("dom listener failure");
            }
        });
        const removeWindowListener = vi.fn((type: string): void => {
            removedDomEvents.push(type);
        });
        vi.stubGlobal("window", {
            addEventListener: addWindowListener,
            clearInterval: globalThis.clearInterval,
            clearTimeout: globalThis.clearTimeout,
            dispatchEvent: globalThis.window.dispatchEvent.bind(
                globalThis.window
            ),
            open: openSpy,
            removeEventListener: removeWindowListener,
            setInterval: globalThis.setInterval,
            setTimeout: globalThis.setTimeout
        });
        plugin.settings = createConfiguredSettings({
            enableRealtimeSync: false,
            syncOnReconnect: true,
            syncOnResume: true
        });
        const childrenBeforeLifecycle: number = (
            plugin as unknown as MockComponent
        ).children.length;
        expect(() => {
            plugin.configureLifecycleTriggers();
        }).toThrow("dom listener failure");
        expect(removedDomEvents).toContain("focus");
        expect(removedDomEvents).toContain("offline");
        expect((plugin as unknown as MockComponent).children.length).toBe(
            childrenBeforeLifecycle
        );

        plugin.onunload();
    });

    it("serializes state and history store queues across unload/reload so stale resetSyncIndex() clear() cannot wipe post-reload saves (SYNC-13)", async () => {
        const { app, plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        vi.spyOn(plugin, "loadData").mockResolvedValue(
            createConfiguredSettings()
        );

        const diskFiles: Map<string, string> = new Map<string, string>();
        let releaseStaleWrite!: () => void;
        let blockNextStateWrite: boolean = false;
        let stateWriteCount: number = 0;
        const statePath: string = util.getSyncStateFilePath(".obsidian");
        const historyPath: string = util.getSyncHistoryFilePath(".obsidian");
        const writeLog: string[] = [];

        Object.assign(app.vault.adapter, {
            exists: vi.fn(
                async (path: string): Promise<boolean> =>
                    diskFiles.has(path) || path.endsWith("vaultdav")
            ),
            mkdir: vi.fn(async (): Promise<void> => undefined),
            read: vi.fn(async (path: string): Promise<string> => {
                return diskFiles.get(path) ?? "{}";
            }),
            stat: vi.fn(async (path: string) => {
                const raw: string | undefined = diskFiles.get(path);
                if (raw !== undefined) {
                    return {
                        ctime: 1000,
                        mtime: 1000,
                        size: raw.length,
                        type: "file" as const
                    };
                }
                return {
                    ctime: 1000,
                    mtime: 1000,
                    size: 0,
                    type: "folder" as const
                };
            }),
            write: vi.fn(async (path: string, data: string): Promise<void> => {
                if (path === statePath) {
                    stateWriteCount += 1;
                    if (blockNextStateWrite) {
                        blockNextStateWrite = false;
                        await new Promise<void>((resolve) => {
                            releaseStaleWrite = resolve;
                        });
                    }
                }
                writeLog.push(`${path}:${data.includes("fresh.md") ? "fresh" : "clear"}`);
                diskFiles.set(path, data);
            })
        });

        await plugin.onload();
        const storesBefore = (
            plugin as unknown as {
                coordinator: {
                    stores: {
                        getHistoryStore: () => SyncHistoryStore;
                        getStateStore: () => SyncStateStore;
                    };
                };
            }
        ).coordinator.stores;
        const initialStateStore: SyncStateStore = storesBefore.getStateStore();
        const initialHistoryStore: SyncHistoryStore =
            storesBefore.getHistoryStore();

        // Start resetSyncIndex() whose clear() write is blocked on disk
        blockNextStateWrite = true;
        MockModal.instances.length = 0;
        MockSetting.instances.length = 0;
        const staleResetPromise: Promise<boolean> = plugin.resetSyncIndex();
        MockSetting.instances[0]?.buttons[1]?.buttonEl.click();
        await vi.waitFor(() => {
            expect(stateWriteCount).toBe(1);
            expect(plugin.isResettingSyncIndexState()).toBe(true);
        });

        // Unload + reload while stale clear() is still in flight on disk
        plugin.onunload();
        expect(plugin.isResettingSyncIndexState()).toBe(false);
        await plugin.onload();

        // Reload MUST reuse the exact same SyncStateStore and SyncHistoryStore queues
        expect(storesBefore.getStateStore()).toBe(initialStateStore);
        expect(storesBefore.getHistoryStore()).toBe(initialHistoryStore);

        // Post-reload session saves fresh sync state (queued behind the stale clear())
        const postReloadSave: Promise<void> = (async (): Promise<void> => {
            const store: SyncStateStore = storesBefore.getStateStore();
            await store.load();
            store.upsertRecord({
                etag: "e-fresh",
                isDirectory: false,
                lastSyncTime: 2000,
                localMtime: 2000,
                path: "fresh.md",
                remoteMtime: 2000,
                size: 42
            });
            await store.save();
        })();

        // Release the stale clear() write -> must complete BEFORE post-reload save() so fresh.md survives on disk
        notifySpy.mockClear();
        releaseStaleWrite();
        expect(await staleResetPromise).toBe(false);
        await postReloadSave;

        expect(notifySpy).not.toHaveBeenCalledWith("Local sync index reset.");
        expect(writeLog).toEqual([
            `${statePath}:clear`,
            `${statePath}:fresh`
        ]);
        const persistedRaw: string = diskFiles.get(statePath) ?? "";
        expect(persistedRaw).toContain("fresh.md");

        // Also verify SyncHistoryStore serializes an in-flight clearSyncHistory() before post-reload recordSyncRunSafely()
        let releaseStaleHistoryWrite!: () => void;
        let blockNextHistoryWrite: boolean = true;
        const historyWrites: string[] = [];
        const baseWrite = app.vault.adapter.write;
        app.vault.adapter.write = vi.fn(
            async (path: string, data: string): Promise<void> => {
                if (path === historyPath) {
                    if (blockNextHistoryWrite) {
                        blockNextHistoryWrite = false;
                        await new Promise<void>((resolve) => {
                            releaseStaleHistoryWrite = resolve;
                        });
                    }
                    historyWrites.push(
                        data.includes("post-reload-run") ? "record" : "clear"
                    );
                }
                await baseWrite(path, data);
            }
        );
        const staleHistoryClear: Promise<void> = plugin.clearSyncHistory();
        await vi.waitFor(() => {
            expect(releaseStaleHistoryWrite).toBeDefined();
        });
        plugin.onunload();
        await plugin.onload();
        expect(storesBefore.getHistoryStore()).toBe(initialHistoryStore);
        const postReloadRecord: Promise<void> = (
            plugin as unknown as {
                coordinator: {
                    stores: {
                        recordSyncRunSafely: (
                            run: SyncRunRecord
                        ) => Promise<void>;
                    };
                };
            }
        ).coordinator.stores.recordSyncRunSafely({
            collapsedCount: 1,
            detailsPruned: false,
            durationMs: 10,
            events: [],
            finishedAt: 3000,
            id: "post-reload-run",
            omittedEvents: 0,
            startedAt: 2990,
            status: "success",
            summary: createEmptyRunSummary(),
            trigger: "manual"
        });
        releaseStaleHistoryWrite();
        await Promise.all([staleHistoryClear, postReloadRecord]);
        expect(historyWrites).toEqual(["clear", "record"]);
        expect(diskFiles.get(historyPath) ?? "").toContain("post-reload-run");

        // Changing configDir allocates fresh store instances cleanly
        (app.vault as { configDir: string }).configDir = ".obsidian-alt";
        await plugin.onload();
        expect(storesBefore.getStateStore()).not.toBe(initialStateStore);
        expect(storesBefore.getHistoryStore()).not.toBe(initialHistoryStore);
        plugin.onunload();
    });

    it("preserves queued real-time edits and overflow catch-up when preview, conflict, or reset starts during async battery probe (SYNC-16)", async () => {
        vi.useFakeTimers();
        const { app, plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
        vi.spyOn(log, "notify").mockImplementation((): void => undefined);
        vi.spyOn(log, "debug").mockImplementation((): void => undefined);

        const vaultListeners: Map<string, Set<(...args: unknown[]) => void>> =
            new Map<string, Set<(...args: unknown[]) => void>>();
        const layoutHolder: { cb: (() => void) | null } = { cb: null };
        (app as unknown as { vault: { on: unknown } }).vault.on = vi.fn(
            (event: string, cb: (...args: unknown[]) => void): EventRef => {
                let set: Set<(...args: unknown[]) => void> | undefined =
                    vaultListeners.get(event);
                if (set === undefined) {
                    set = new Set<(...args: unknown[]) => void>();
                    vaultListeners.set(event, set);
                }
                set.add(cb);
                return {
                    off: (): void => {
                        set?.delete(cb);
                    }
                } as unknown as EventRef;
            }
        );
        (app as unknown as { workspace: unknown }).workspace = {
            getLeavesOfType: vi.fn(() => []),
            on: vi.fn(() => ({ off: vi.fn() }) as unknown as EventRef),
            onLayoutReady: vi.fn((cb: () => void): void => {
                layoutHolder.cb = cb;
            })
        };
        vi.spyOn(plugin, "loadData").mockResolvedValue(
            createConfiguredSettings({
                enableRealtimeSync: true,
                pauseAutoSyncOnLowBattery: true,
                realtimeDebounceSeconds: 1
            })
        );

        const batteryResolvers: Array<(battery: BatteryManagerLike) => void> =
            [];
        const getBatterySpy = vi.fn(
            (): Promise<BatteryManagerLike> =>
                new Promise<BatteryManagerLike>((resolve) => {
                    batteryResolvers.push(resolve);
                })
        );
        vi.stubGlobal("navigator", {
            getBattery: getBatterySpy,
            onLine: true
        });

        await plugin.onload();
        layoutHolder.cb?.();

        const runTargetedSpy = vi
            .spyOn(SyncEngine.prototype, "runTargetedSync")
            .mockResolvedValue({
                conflictsResolved: 0,
                deletedLocal: 0,
                deletedRemote: 0,
                downloaded: 0,
                errors: [],
                events: [],
                summary: createEmptyRunSummary(),
                timestamp: Date.now(),
                uploaded: 1
            });
        const runSyncSpy = vi
            .spyOn(SyncEngine.prototype, "runSync")
            .mockResolvedValue({
                conflictsResolved: 0,
                deletedLocal: 0,
                deletedRemote: 0,
                downloaded: 0,
                errors: [],
                events: [],
                summary: createEmptyRunSummary(),
                timestamp: Date.now(),
                uploaded: 0
            });
        vi.spyOn(
            SyncHistoryStore.prototype,
            "recordRunWithoutSnapshot"
        ).mockResolvedValue(undefined);

        const samplePreviewSummary: SyncPreviewSummary = {
            conflicts: [],
            deleteLocal: [],
            deleteRemote: [],
            downloads: [],
            estimatedDownloadBytes: 0,
            estimatedUploadBytes: 10,
            foldersToCreate: [],
            massDeletionRisk: null,
            remoteBaseDirExists: true,
            renames: [],
            syncDirection: "bidirectional",
            uploads: [],
            warnings: []
        };

        // 1. Single edit queued -> debounce starts getBattery() -> previewSync() starts mid-probe -> edit MUST NOT be dropped
        const editedFile: MockTFile = new MockTFile();
        editedFile.path = "Notes/battery-race.md";
        for (const cb of vaultListeners.get("modify") ?? []) {
            cb(editedFile);
        }
        await vi.advanceTimersByTimeAsync(1_000);
        expect(getBatterySpy).toHaveBeenCalledTimes(1);
        expect(runTargetedSpy).not.toHaveBeenCalled();

        vi.spyOn(SyncEngine.prototype, "previewSync").mockResolvedValueOnce(
            samplePreviewSummary
        );
        MockModal.instances.length = 0;
        MockSetting.instances.length = 0;
        const previewPromise: Promise<SyncPreviewSummary | null> =
            plugin.previewSync();
        await Promise.resolve();
        await Promise.resolve();
        expect(plugin.isPreviewingSyncState()).toBe(true);

        // Battery probe resolves healthy while preview is open -> must stay queued (NOT dropped)
        batteryResolvers.shift()?.({ charging: true, level: 0.95 });
        await vi.advanceTimersByTimeAsync(0);
        expect(runTargetedSpy).not.toHaveBeenCalled();

        // Close preview -> next debounce tick re-probes battery once and flushes the preserved edit
        MockSetting.instances[MockSetting.instances.length - 1]?.buttons[0]?.buttonEl.click();
        await previewPromise;
        expect(plugin.isPreviewingSyncState()).toBe(false);

        const retryAdvance: Promise<unknown> = vi.advanceTimersByTimeAsync(1_000);
        await vi.waitFor(() => {
            expect(getBatterySpy).toHaveBeenCalledTimes(2);
        });
        batteryResolvers.shift()?.({ charging: true, level: 0.95 });
        await retryAdvance;
        await vi.waitFor(() => {
            expect(runTargetedSpy).toHaveBeenCalledTimes(1);
        });
        expect(runTargetedSpy.mock.calls[0]?.[0]).toEqual([
            expect.objectContaining({
                path: "Notes/battery-race.md",
                type: "modify"
            })
        ]);
        expect(getBatterySpy).toHaveBeenCalledTimes(2);

        // 1b. Conflict resolution starting while getBattery() is pending preserves queued edit until conflict closes
        const conflictEditFile: MockTFile = new MockTFile();
        conflictEditFile.path = "Notes/conflict-battery-race.md";
        for (const cb of vaultListeners.get("modify") ?? []) {
            cb(conflictEditFile);
        }
        await vi.advanceTimersByTimeAsync(1_000);
        expect(getBatterySpy).toHaveBeenCalledTimes(3);

        const activeConflictsInternal = (
            plugin as unknown as {
                activeConflicts: { resolvingConflict: boolean };
            }
        ).activeConflicts;
        activeConflictsInternal.resolvingConflict = true;
        batteryResolvers.shift()?.({ charging: true, level: 0.95 });
        await vi.advanceTimersByTimeAsync(0);
        expect(runTargetedSpy).toHaveBeenCalledTimes(1);

        activeConflictsInternal.resolvingConflict = false;
        const conflictRetryAdvance: Promise<unknown> =
            vi.advanceTimersByTimeAsync(1_000);
        await vi.waitFor(() => {
            expect(getBatterySpy).toHaveBeenCalledTimes(4);
        });
        batteryResolvers.shift()?.({ charging: true, level: 0.95 });
        await conflictRetryAdvance;
        await vi.waitFor(() => {
            expect(runTargetedSpy).toHaveBeenCalledTimes(2);
        });
        expect(runTargetedSpy.mock.calls[1]?.[0]).toEqual([
            expect.objectContaining({
                path: "Notes/conflict-battery-race.md",
                type: "modify"
            })
        ]);

        // 2. Watcher overflow (> MAX_PENDING_WATCHER_EVENTS) -> resetSyncIndex() starts mid-probe -> overflow catch-up MUST NOT be lost
        for (let idx: number = 0; idx <= MAX_PENDING_WATCHER_EVENTS; idx += 1) {
            const overflowFile: MockTFile = new MockTFile();
            overflowFile.path = `Overflow/file-${idx}.md`;
            for (const cb of vaultListeners.get("modify") ?? []) {
                cb(overflowFile);
            }
        }
        await vi.advanceTimersByTimeAsync(1_000);
        expect(getBatterySpy).toHaveBeenCalledTimes(5);
        expect(runSyncSpy).not.toHaveBeenCalled();

        let releaseClear!: () => void;
        vi.spyOn(SyncStateStore.prototype, "clear").mockImplementationOnce(
            (): Promise<void> =>
                new Promise<void>((resolve) => {
                    releaseClear = resolve;
                })
        );
        MockModal.instances.length = 0;
        MockSetting.instances.length = 0;
        const resetPromise: Promise<boolean> = plugin.resetSyncIndex();
        MockSetting.instances[0]?.buttons[1]?.buttonEl.click();
        await vi.waitFor(() => {
            expect(plugin.isResettingSyncIndexState()).toBe(true);
        });

        // Battery probe resolves while resetSyncIndex is active -> overflow flag remains armed
        batteryResolvers.shift()?.({ charging: true, level: 0.95 });
        await vi.advanceTimersByTimeAsync(0);
        expect(runSyncSpy).not.toHaveBeenCalled();

        // Reset finishes -> next debounce tick re-probes once and runs full catch-up auto-sync
        releaseClear();
        expect(await resetPromise).toBe(true);
        const overflowAdvance: Promise<unknown> =
            vi.advanceTimersByTimeAsync(1_000);
        await vi.waitFor(() => {
            expect(getBatterySpy).toHaveBeenCalledTimes(6);
        });
        batteryResolvers.shift()?.({ charging: true, level: 0.95 });
        await overflowAdvance;
        await vi.waitFor(() => {
            expect(runSyncSpy).toHaveBeenCalledTimes(1);
        });
        expect(getBatterySpy).toHaveBeenCalledTimes(6);

        // 3. Low battery (no active lock) skips cleanly without infinite polling loop
        const lowBattFile: MockTFile = new MockTFile();
        lowBattFile.path = "Notes/low-battery.md";
        for (const cb of vaultListeners.get("modify") ?? []) {
            cb(lowBattFile);
        }
        await vi.advanceTimersByTimeAsync(1_000);
        expect(getBatterySpy).toHaveBeenCalledTimes(7);
        batteryResolvers.shift()?.({ charging: false, level: 0.1 });
        await vi.advanceTimersByTimeAsync(5_000);
        expect(getBatterySpy).toHaveBeenCalledTimes(7);
        expect(runTargetedSpy).toHaveBeenCalledTimes(2);

        plugin.onunload();
    });

    it("releases sync, preview, and reset locks cleanly when reportProgress or refreshSyncLogViews throws synchronously (BUG-02)", async () => {
        const { plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
        vi.spyOn(log, "notify").mockImplementation((): void => undefined);
        vi.spyOn(log, "error").mockImplementation((): void => undefined);
        vi.spyOn(plugin, "loadData").mockResolvedValue(
            createConfiguredSettings()
        );
        vi.spyOn(
            SyncHistoryStore.prototype,
            "recordRunWithoutSnapshot"
        ).mockResolvedValue(undefined);
        await plugin.onload();

        // 1. Synchronous throw in reportProgress during triggerSync() releases isSyncing and activeSync controller
        const reportProgressSpy = vi
            .spyOn(plugin, "reportProgress")
            .mockImplementationOnce((): never => {
                throw new Error("DOM detached in status bar");
            });
        const runSyncSpy = vi
            .spyOn(SyncEngine.prototype, "runSync")
            .mockResolvedValue({
                conflictsResolved: 0,
                deletedLocal: 0,
                deletedRemote: 0,
                downloaded: 0,
                errors: [],
                events: [],
                summary: createEmptyRunSummary(),
                timestamp: Date.now(),
                uploaded: 0
            });
        expect(await plugin.triggerSync("manual")).toBeNull();
        expect(plugin.isSyncing).toBe(false);
        expect(plugin.isCancellingSync()).toBe(false);
        reportProgressSpy.mockRestore();
        expect(await plugin.triggerSync("manual")).not.toBeNull();
        expect(runSyncSpy).toHaveBeenCalledTimes(1);

        // 2. Synchronous throw in refreshSyncLogViews during previewSync() releases isPreviewingSyncState()
        const refreshSpy = vi
            .spyOn(plugin, "refreshSyncLogViews")
            .mockImplementationOnce((): never => {
                throw new Error("SyncLogView exploded");
            });
        expect(await plugin.previewSync()).toBeNull();
        expect(plugin.isPreviewingSyncState()).toBe(false);
        refreshSpy.mockRestore();

        const previewSummary: SyncPreviewSummary = {
            conflicts: [],
            deleteLocal: [],
            deleteRemote: [],
            downloads: [],
            estimatedDownloadBytes: 0,
            estimatedUploadBytes: 0,
            foldersToCreate: [],
            massDeletionRisk: null,
            remoteBaseDirExists: true,
            renames: [],
            syncDirection: "bidirectional",
            uploads: [],
            warnings: []
        };
        vi.spyOn(SyncEngine.prototype, "previewSync").mockResolvedValueOnce(
            previewSummary
        );
        MockModal.instances.length = 0;
        MockSetting.instances.length = 0;
        const followUpPreview: Promise<SyncPreviewSummary | null> =
            plugin.previewSync();
        await vi.waitFor(() => {
            expect(MockSetting.instances.length).toBeGreaterThan(0);
        });
        MockSetting.instances[0]?.buttons[0]?.buttonEl.click();
        expect(await followUpPreview).toEqual(previewSummary);
        expect(plugin.isPreviewingSyncState()).toBe(false);

        // 3. Synchronous throw in refreshSyncLogViews during resetSyncIndex() releases isResettingSyncIndexState()
        const resetRefreshSpy = vi
            .spyOn(plugin, "refreshSyncLogViews")
            .mockImplementationOnce((): never => {
                throw new Error("Toolbar render crash");
            });
        MockModal.instances.length = 0;
        MockSetting.instances.length = 0;
        const failedReset: Promise<boolean> = plugin.resetSyncIndex();
        MockSetting.instances[0]?.buttons[1]?.buttonEl.click();
        expect(await failedReset).toBe(false);
        expect(plugin.isResettingSyncIndexState()).toBe(false);
        resetRefreshSpy.mockRestore();

        vi.spyOn(SyncStateStore.prototype, "clear").mockResolvedValueOnce(
            undefined
        );
        MockModal.instances.length = 0;
        MockSetting.instances.length = 0;
        const followUpReset: Promise<boolean> = plugin.resetSyncIndex();
        MockSetting.instances[0]?.buttons[1]?.buttonEl.click();
        expect(await followUpReset).toBe(true);
        expect(plugin.isResettingSyncIndexState()).toBe(false);

        plugin.onunload();
    });

    it("preserves active status bar error across quiet no-op automatic targeted sync while clearing when progress is reported (BUG-09)", async () => {
        const { plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
        vi.spyOn(log, "notify").mockImplementation((): void => undefined);
        const statusBarEl: HTMLElement = document.createElement("div");
        statusBarEl.setText = (val: string): void => {
            statusBarEl.textContent = val;
        };
        vi.spyOn(plugin, "addStatusBarItem").mockReturnValue(statusBarEl);
        vi.spyOn(plugin, "loadData").mockResolvedValue(
            createConfiguredSettings({ enableRealtimeSync: true })
        );
        vi.spyOn(
            SyncHistoryStore.prototype,
            "recordRunWithoutSnapshot"
        ).mockResolvedValue(undefined);
        await plugin.onload();

        // Trigger a full-sync mass-deletion block to set status bar error state
        vi.spyOn(SyncEngine.prototype, "runSync").mockResolvedValueOnce({
            aborted: true,
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 0,
            errors: ["Mass deletion blocked"],
            events: [],
            summary: { ...createEmptyRunSummary(), errors: 1 },
            timestamp: Date.now(),
            uploaded: 0
        });
        await plugin.triggerSync("auto");
        expect(statusBarEl.classList.contains("vaultdav-status-error")).toBe(
            true
        );
        expect(statusBarEl.textContent).toBe("VaultDAV: mass deletion blocked");

        // 1. Quiet no-op automatic targeted sync (emits zero progress) MUST preserve status bar error
        vi.spyOn(SyncEngine.prototype, "runTargetedSync").mockResolvedValueOnce(
            {
                conflictsResolved: 0,
                deletedLocal: 0,
                deletedRemote: 0,
                downloaded: 0,
                errors: [],
                events: [],
                summary: createEmptyRunSummary(),
                timestamp: Date.now(),
                uploaded: 0
            }
        );
        await plugin.triggerTargetedSync([
            {
                isDirectory: false,
                path: "Notes/unchanged.md",
                timestamp: Date.now(),
                type: "modify"
            }
        ]);
        expect(statusBarEl.classList.contains("vaultdav-status-error")).toBe(
            true
        );
        expect(statusBarEl.textContent).toBe("VaultDAV: mass deletion blocked");

        // 2. Targeted sync that actually reports progress clears status bar normally when it completes
        vi.spyOn(SyncEngine.prototype, "runTargetedSync").mockImplementationOnce(
            async function (this: SyncEngine): Promise<SyncResult> {
                const reporter = (
                    this as unknown as {
                        progressReporter: {
                            reportProgress: (msg: string) => void;
                        } | null;
                    }
                ).progressReporter;
                reporter?.reportProgress("Uploading Notes/edited.md (1/1)");
                return {
                    conflictsResolved: 0,
                    deletedLocal: 0,
                    deletedRemote: 0,
                    downloaded: 0,
                    errors: [],
                    events: [],
                    summary: { ...createEmptyRunSummary(), uploaded: 1 },
                    timestamp: Date.now(),
                    uploaded: 1
                };
            }
        );
        await plugin.triggerTargetedSync([
            {
                isDirectory: false,
                path: "Notes/edited.md",
                timestamp: Date.now(),
                type: "modify"
            }
        ]);
        expect(statusBarEl.classList.contains("vaultdav-status-error")).toBe(
            false
        );
        expect(statusBarEl.textContent).toBe("");

        // 3. Cancelling an otherwise quiet automatic targeted sync clears "Cancelling synchronization..." on completion
        let resolveCancelRun!: (result: SyncResult) => void;
        vi.spyOn(SyncEngine.prototype, "runTargetedSync").mockImplementationOnce(
            (): Promise<SyncResult> =>
                new Promise<SyncResult>((resolve) => {
                    resolveCancelRun = resolve;
                })
        );
        const cancelledRun: Promise<SyncResult | null> =
            plugin.triggerTargetedSync([
                {
                    isDirectory: false,
                    path: "Notes/cancel.md",
                    timestamp: Date.now(),
                    type: "modify"
                }
            ]);
        plugin.cancelActiveSync();
        expect(statusBarEl.textContent).toBe("Cancelling synchronization...");
        resolveCancelRun({
            cancelled: true,
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 0,
            errors: [],
            events: [],
            summary: createEmptyRunSummary(),
            timestamp: Date.now(),
            uploaded: 0
        });
        await cancelledRun;
        expect(statusBarEl.textContent).toBe("");

        plugin.onunload();
    });

    it("rolls back SecretStorage and settings when onunload() cancels a queued Login Flow save and honors CAS against newer secret writes (BUG-01)", async () => {
        const makeResp = (status: number, text: string): RequestUrlResponse => ({
            arrayBuffer: new ArrayBuffer(0),
            headers: {},
            json: {},
            status,
            text
        });
        const initJson: string = JSON.stringify({
            login: "https://cloud.example.com/login/v2/flow/tok",
            poll: {
                endpoint: "https://cloud.example.com/login/v2/poll",
                token: "poll-tok"
            }
        });
        const credsJson: string = JSON.stringify({
            appPassword: "new-generated-app-password",
            loginName: "bob",
            server: "https://cloud.example.com/nextcloud"
        });

        const { plugin, secretStorage } = createTestPlugin();
        vi.spyOn(log, "notify").mockImplementation((): void => undefined);
        vi.spyOn(log, "error").mockImplementation((): void => undefined);
        vi.spyOn(window, "open").mockReturnValue(null);
        const requestSpy = vi.spyOn(obsidian, "requestUrl");

        // 1. Plugin onunload() while signInWithNextcloud()'s saveSettingsPersisted() is queued behind an earlier saveData()
        secretStorage.setSecret("existing-slot", "prior-good-password");
        plugin.settings = createConfiguredSettings({
            appPasswordSecret: "existing-slot",
            url: "https://cloud.example.com",
            username: "alice"
        });
        let releasePriorSave!: () => void;
        const saveDataSpy = vi
            .spyOn(plugin, "saveData")
            .mockImplementationOnce(
                (): Promise<void> =>
                    new Promise<void>((resolve) => {
                        releasePriorSave = resolve;
                    })
            );
        const priorSave: Promise<void> = plugin.saveSettings();
        requestSpy
            .mockResolvedValueOnce(makeResp(200, initJson))
            .mockResolvedValueOnce(makeResp(200, credsJson));
        const signInPromise: Promise<boolean> = plugin.signInWithNextcloud();
        await vi.waitFor(() => {
            expect(secretStorage.getSecret("existing-slot")).toBe(
                "new-generated-app-password"
            );
        });
        plugin.onunload();
        releasePriorSave();
        await priorSave;
        expect(await signInPromise).toBe(false);
        expect(saveDataSpy).toHaveBeenCalledTimes(1);
        expect(secretStorage.getSecret("existing-slot")).toBe(
            "prior-good-password"
        );
        expect(plugin.settings.url).toBe("https://cloud.example.com");
        expect(plugin.settings.username).toBe("alice");
        expect(plugin.settings.appPasswordSecret).toBe("existing-slot");

        // 2. CAS prevents rollback from clobbering a newer unrelated password written to the reused SecretStorage slot
        vi.spyOn(plugin, "loadData").mockResolvedValue(
            createConfiguredSettings({
                appPasswordSecret: "existing-slot",
                url: "https://cloud.example.com",
                username: "alice"
            })
        );
        await plugin.onload();
        secretStorage.setSecret("existing-slot", "prior-good-password");
        let rejectCasSave!: (err: Error) => void;
        let markCasSaveStarted!: () => void;
        const casSaveStarted: Promise<void> = new Promise<void>((resolve) => {
            markCasSaveStarted = resolve;
        });
        saveDataSpy.mockImplementationOnce(
            (): Promise<void> => {
                markCasSaveStarted();
                return new Promise<void>((_resolve, reject) => {
                    rejectCasSave = reject;
                });
            }
        );
        requestSpy
            .mockResolvedValueOnce(makeResp(200, initJson))
            .mockResolvedValueOnce(makeResp(200, credsJson));
        const casFlow: Promise<boolean> = plugin.signInWithNextcloud();
        await casSaveStarted;
        secretStorage.setSecret("existing-slot", "newer-manual-password");
        rejectCasSave(new Error("ENOSPC"));
        expect(await casFlow).toBe(false);
        expect(secretStorage.getSecret("existing-slot")).toBe(
            "newer-manual-password"
        );
        plugin.onunload();
    });

    it("serializes overlapping excludePathFromSync() and saveSettings() calls atomically without lost exclusions or false notices (SYNC-14)", async () => {
        const { plugin } = createTestPlugin();
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        vi.spyOn(log, "error").mockImplementation((): void => undefined);

        const savedPayloads: VaultDavSettings[] = [];
        const saveGates: Array<() => void> = [];
        let holdSaves: boolean = true;
        vi.spyOn(plugin, "saveData").mockImplementation(
            async (data: unknown): Promise<void> => {
                const copy: VaultDavSettings = {
                    ...(data as VaultDavSettings)
                };
                if (holdSaves) {
                    await new Promise<void>((resolve) => {
                        saveGates.push(resolve);
                    });
                }
                savedPayloads.push(copy);
            }
        );

        // 1. Overlapping excludePathFromSync("a.md") + excludePathFromSync("b.md") preserves BOTH
        plugin.settings.ignorePatterns = "";
        const excludeA: Promise<boolean> = plugin.excludePathFromSync(
            "a.md",
            false
        );
        const excludeB: Promise<boolean> = plugin.excludePathFromSync(
            "b.md",
            false
        );
        await vi.waitFor(() => {
            expect(saveGates.length).toBe(1);
        });
        saveGates.shift()?.();
        await vi.waitFor(() => {
            expect(saveGates.length).toBe(1);
        });
        saveGates.shift()?.();
        expect(await Promise.all([excludeA, excludeB])).toEqual([true, true]);
        expect(plugin.settings.ignorePatterns).toBe("/a.md\n/b.md");
        expect(savedPayloads[savedPayloads.length - 1]?.ignorePatterns).toBe(
            "/a.md\n/b.md"
        );

        // 2. excludePathFromSync("c.md") overlapping saveSettings() (syncInterval = 15) preserves BOTH on disk
        const excludeC: Promise<boolean> = plugin.excludePathFromSync(
            "c.md",
            false
        );
        await vi.waitFor(() => {
            expect(saveGates.length).toBe(1);
        });
        plugin.settings.syncInterval = 15;
        const concurrentSave: Promise<void> = plugin.saveSettings();
        saveGates.shift()?.();
        await vi.waitFor(() => {
            expect(saveGates.length).toBe(1);
        });
        saveGates.shift()?.();
        expect(await excludeC).toBe(true);
        await concurrentSave;
        expect(plugin.settings.ignorePatterns).toBe("/a.md\n/b.md\n/c.md");
        expect(savedPayloads[savedPayloads.length - 1]).toMatchObject({
            ignorePatterns: "/a.md\n/b.md\n/c.md",
            syncInterval: 15
        });

        // 3. Concurrent direct edit to settings.ignorePatterns during in-flight saveData suppresses false confirmation notice
        notifySpy.mockClear();
        const excludeD: Promise<boolean> = plugin.excludePathFromSync(
            "d.md",
            false
        );
        await vi.waitFor(() => {
            expect(saveGates.length).toBe(1);
        });
        plugin.settings.ignorePatterns = "/manual-override.md";
        saveGates.shift()?.();
        expect(await excludeD).toBe(false);
        expect(plugin.settings.ignorePatterns).toBe("/manual-override.md");
        expect(notifySpy).not.toHaveBeenCalledWith("Added to ignore patterns.");

        holdSaves = false;
        plugin.onunload();
    });

    it("emits hasLocalModification: false in syncSinglePath() so unmodified locally-present files deleted remotely are trashed instead of resurrected (SYNC-15)", async () => {
        const { app, plugin, secretStorage } = createTestPlugin();
        secretStorage.setSecret(DEFAULT_APP_PASSWORD_SECRET_ID, "app-pw");
        vi.spyOn(log, "notify").mockImplementation((): void => undefined);
        vi.spyOn(plugin, "loadData").mockResolvedValue(
            createConfiguredSettings({ syncDirection: "bidirectional" })
        );
        vi.spyOn(
            SyncHistoryStore.prototype,
            "recordRunWithoutSnapshot"
        ).mockResolvedValue(undefined);

        const statePath: string = util.getSyncStateFilePath(".obsidian");
        const initialStateJson: string = JSON.stringify({
            records: {
                "Notes/doc.md": {
                    etag: "etag-v1",
                    isDirectory: false,
                    lastSyncTime: 10_000,
                    localMtime: 10_000,
                    path: "Notes/doc.md",
                    remoteMtime: 10_000,
                    size: 5
                }
            },
            remoteTarget:
                "https://cloud.example.com/remote.php/dav/files/alice/ObsidianVault",
            remoteTargetId: "nextcloud",
            version: 1
        });
        const files: Map<string, string> = new Map<string, string>([
            [statePath, initialStateJson],
            ["Notes/doc.md", "hello"]
        ]);
        const trashedPaths: string[] = [];
        Object.assign(app.vault.adapter, {
            exists: vi.fn(
                async (path: string): Promise<boolean> =>
                    files.has(path) || path.endsWith("vaultdav")
            ),
            mkdir: vi.fn(async (): Promise<void> => undefined),
            read: vi.fn(async (path: string): Promise<string> => {
                const raw: string | undefined = files.get(path);
                if (raw === undefined) {
                    throw new Error(`ENOENT: ${path}`);
                }
                return raw;
            }),
            readBinary: vi.fn(async (path: string): Promise<ArrayBuffer> => {
                const raw: string | undefined = files.get(path);
                if (raw === undefined) {
                    throw new Error(`ENOENT: ${path}`);
                }
                return new TextEncoder().encode(raw).buffer;
            }),
            stat: vi.fn(async (path: string) => {
                const raw: string | undefined = files.get(path);
                if (raw !== undefined) {
                    return {
                        ctime: 10_000,
                        mtime: 10_000,
                        size: raw.length,
                        type: "file" as const
                    };
                }
                if (path === "Notes" || path.endsWith("vaultdav")) {
                    return {
                        ctime: 10_000,
                        mtime: 10_000,
                        size: 0,
                        type: "folder" as const
                    };
                }
                return null;
            }),
            trashLocal: vi.fn(async (path: string): Promise<void> => {
                trashedPaths.push(path);
                files.delete(path);
            }),
            write: vi.fn(async (path: string, data: string): Promise<void> => {
                files.set(path, data);
            })
        });
        Object.assign(app.vault, {
            getAbstractFileByPath: vi.fn(() => null)
        });

        await plugin.onload();
        vi.spyOn(
            WebDavClient.prototype,
            "ensureRemoteBaseDir"
        ).mockResolvedValue(undefined);
        vi.spyOn(WebDavClient.prototype, "statRemote").mockResolvedValue(null);
        const putSpy = vi
            .spyOn(WebDavClient.prototype, "uploadFile")
            .mockResolvedValue({
                etag: "new-etag",
                href: "/remote.php/dav/files/alice/ObsidianVault/Notes/doc.md",
                isDirectory: false,
                mtime: 10_000,
                path: "Notes/doc.md",
                size: 5
            });

        const result: SyncResult | null = await plugin.syncSinglePath(
            "Notes/doc.md",
            false
        );
        expect(result).not.toBeNull();
        expect(result?.uploaded).toBe(0);
        expect(result?.deletedLocal).toBe(1);
        expect(putSpy).not.toHaveBeenCalled();
        expect(trashedPaths).toEqual(["Notes/doc.md"]);
        expect(files.has("Notes/doc.md")).toBe(false);
        expect(files.get(statePath)).not.toContain("Notes/doc.md");

        plugin.onunload();
    });

    it("synchronizes log.debugEnabled with persisted debugLogging across onload, saveSettings, and onunload", async () => {
        const { plugin } = createTestPlugin();
        let savedData: Record<string, unknown> = {
            debugLogging: true
        };
        vi.spyOn(plugin, "loadData").mockImplementation(
            async (): Promise<unknown> => savedData
        );
        vi.spyOn(plugin, "saveData").mockImplementation(
            async (data: unknown): Promise<void> => {
                savedData = { ...(data as Record<string, unknown>) };
            }
        );

        log.debugEnabled = false;
        await plugin.onload();
        expect(plugin.settings.debugLogging).toBe(true);
        expect(log.debugEnabled).toBe(true);

        plugin.settings.debugLogging = false;
        await plugin.saveSettings();
        expect(log.debugEnabled).toBe(false);
        expect(savedData.debugLogging).toBe(false);

        plugin.settings.debugLogging = true;
        await plugin.saveSettings();
        expect(log.debugEnabled).toBe(true);
        expect(savedData.debugLogging).toBe(true);

        plugin.onunload();
        expect(log.debugEnabled).toBe(false);
    });
});
