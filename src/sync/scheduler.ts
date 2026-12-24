import { Component, type TAbstractFile, TFolder, type Vault } from "obsidian";
import { log } from "../log";
import {
    MAX_SYNC_INTERVAL_MINUTES,
    sanitizeIgnorePatterns,
    sanitizeRealtimeDebounceSeconds,
    sanitizeResumeSyncCooldownSeconds,
    sanitizeStartupSyncDelaySeconds,
    sanitizeSyncDirection,
    sanitizeSyncOnReconnect,
    sanitizeSyncOnResume,
    sanitizeSyncOnStartup
} from "../settings_schema";
import type {
    AutoSyncEligibility,
    CompiledIgnoreRule,
    ConfigSyncOptions,
    QueuedVaultEvent,
    SyncResult,
    SyncRunTrigger,
    VaultDavSettings
} from "../types";
import { util } from "../utilities";
import { VaultWatcher } from "./watcher";

export interface SyncSchedulerHost {
    addChild: <T extends Component>(component: T) => T;
    getLifecycleVersion: () => number;
    getSettings: () => VaultDavSettings;
    getVault: () => Vault;
    isAutoSyncPaused: () => boolean;
    isPreviewingSync?: () => boolean;
    isResettingSyncIndex?: () => boolean;
    isResolvingConflict: () => boolean;
    isSyncing: () => boolean;
    isUnloaded: () => boolean;
    removeChild: <T extends Component>(component: T) => T;
    triggerSync: (trigger: SyncRunTrigger) => Promise<SyncResult | null>;
    triggerTargetedSync: (
        events: ReadonlyArray<QueuedVaultEvent>
    ) => Promise<SyncResult | null>;
}

type EligibilityCheckOutcome = "allowed" | "blocked" | "ineligible" | "stale";

interface PendingEligibilityProbe {
    controller: AbortController;
    promise: Promise<AutoSyncEligibility>;
    version: number;
}

export const RECONNECT_SYNC_DEBOUNCE_MS: number = 2000;

const OFFLINE_ELIGIBILITY_REASON: string = "Device is offline";

function computeConfigSyncMask(options: Readonly<ConfigSyncOptions>): number {
    return (
        (options.syncConfigAppearance ? 1 : 0) |
        (options.syncConfigCoreSettings ? 2 : 0) |
        (options.syncConfigPluginList ? 4 : 0)
    );
}

export class SyncScheduler {
    private activeRealtimeConfigSyncMask: number | null = null;
    private activeRealtimeDebounceSeconds: number | null = null;
    private activeRealtimeIgnorePatterns: string | null = null;
    private activeSyncInterval: number = 0;
    private activeSyncOnReconnect: boolean = false;
    private activeSyncOnResume: boolean = false;
    private autoSyncComponent: Component | null = null;
    private hasScheduledStartupSync: boolean = false;
    private hasVerifiedWatcherEligibility: boolean = false;
    private readonly host: SyncSchedulerHost;
    private isLayoutReady: boolean = false;
    private lastFullSyncFinishedAt: number = 0;
    private lastResumeTriggerAt: number = 0;
    private lifecycleTriggersComponent: Component | null = null;
    private pendingEligibilityProbe: PendingEligibilityProbe | null = null;
    private realtimeSyncComponent: Component | null = null;
    private realtimeWatcher: VaultWatcher | null = null;
    private reconnectSyncTimerId: number | null = null;
    private sawOfflineState: boolean = false;
    private startupSyncTimerId: number | null = null;
    private syncIntervalId: number | null = null;
    private verifiedWatcherEligibilityVersion: number = -1;

    public constructor(host: SyncSchedulerHost) {
        this.host = host;
    }

    private abortPendingEligibilityProbe(): void {
        if (this.pendingEligibilityProbe === null) {
            return;
        }
        const existing: PendingEligibilityProbe = this.pendingEligibilityProbe;
        this.pendingEligibilityProbe = null;
        if (!existing.controller.signal.aborted) {
            existing.controller.abort();
        }
    }

    public async awaitAutoSyncEligibility(
        skipLogPrefix: string
    ): Promise<boolean> {
        return (
            (await this.evaluateAutoSyncEligibility(skipLogPrefix)) ===
            "allowed"
        );
    }

    private clearAutoSyncTimer(): void {
        if (this.autoSyncComponent !== null) {
            const existing: Component = this.autoSyncComponent;
            this.autoSyncComponent = null;
            this.syncIntervalId = null;
            this.host.removeChild(existing);
        } else if (this.syncIntervalId !== null) {
            window.clearInterval(this.syncIntervalId);
            this.syncIntervalId = null;
        }
        this.activeSyncInterval = 0;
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
            this.host.removeChild(existing);
        }
        if (this.realtimeWatcher !== null) {
            const existingWatcher: VaultWatcher = this.realtimeWatcher;
            this.realtimeWatcher = null;
            existingWatcher.dispose();
        }
        this.activeRealtimeConfigSyncMask = null;
        this.activeRealtimeDebounceSeconds = null;
        this.activeRealtimeIgnorePatterns = null;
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

    public configureAutoSync(): void {
        if (this.host.isUnloaded()) {
            return;
        }
        const syncInterval: number = this.host.getSettings().syncInterval;
        const targetMinutes: number =
            Number.isFinite(syncInterval) && syncInterval > 0
                ? Math.min(MAX_SYNC_INTERVAL_MINUTES, Math.floor(syncInterval))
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
            let addedChild: boolean = false;
            let intervalId: number | null = null;
            try {
                child.load();
                this.host.addChild(child);
                addedChild = true;
                intervalId = window.setInterval(() => {
                    void this.host.triggerSync("auto");
                }, intervalMs);
                this.syncIntervalId = child.registerInterval(intervalId);
                this.autoSyncComponent = child;
            } catch (err: unknown) {
                if (intervalId !== null && this.syncIntervalId === null) {
                    window.clearInterval(intervalId);
                }
                this.syncIntervalId = null;
                this.autoSyncComponent = null;
                this.activeSyncInterval = 0;
                if (addedChild) {
                    this.host.removeChild(child);
                } else {
                    child.unload();
                }
                throw err;
            }
        }
    }

    public configureLifecycleTriggers(): void {
        if (this.host.isUnloaded()) {
            this.clearLifecycleTriggers();
            return;
        }
        const settings: VaultDavSettings = this.host.getSettings();
        const enableStartup: boolean = sanitizeSyncOnStartup(
            settings.syncOnStartup
        );
        const enableResume: boolean = sanitizeSyncOnResume(
            settings.syncOnResume
        );
        const enableReconnect: boolean = sanitizeSyncOnReconnect(
            settings.syncOnReconnect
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
        let addedChild: boolean = false;
        try {
            child.load();
            this.host.addChild(child);
            addedChild = true;
            if (enableResume) {
                this.registerResumeDomEvents(child);
            }
            if (enableReconnect) {
                this.registerReconnectDomEvents(child);
            }
        } catch (err: unknown) {
            if (addedChild) {
                this.host.removeChild(child);
            } else {
                child.unload();
            }
            throw err;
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
        const settings: VaultDavSettings = this.host.getSettings();
        if (
            this.host.isUnloaded() ||
            !settings.enableRealtimeSync ||
            sanitizeSyncDirection(settings.syncDirection) === "download_only"
        ) {
            this.clearRealtimeSync();
            return;
        }
        if (!this.isLayoutReady) {
            return;
        }
        const sanitizedConfigSyncOptions: Readonly<ConfigSyncOptions> =
            util.sanitizeConfigSyncOptions(settings);
        const configSyncMask: number = computeConfigSyncMask(
            sanitizedConfigSyncOptions
        );
        const sanitizedDebounce: number = sanitizeRealtimeDebounceSeconds(
            settings.realtimeDebounceSeconds
        );
        const sanitizedIgnorePatterns: string = sanitizeIgnorePatterns(
            settings.ignorePatterns
        );
        if (
            this.realtimeWatcher !== null &&
            this.realtimeSyncComponent !== null
        ) {
            if (configSyncMask !== this.activeRealtimeConfigSyncMask) {
                this.activeRealtimeConfigSyncMask = configSyncMask;
                this.realtimeWatcher.setConfigSyncOptions(
                    sanitizedConfigSyncOptions
                );
            }
            if (sanitizedDebounce !== this.activeRealtimeDebounceSeconds) {
                this.activeRealtimeDebounceSeconds = sanitizedDebounce;
                this.realtimeWatcher.setDebounceSeconds(sanitizedDebounce);
            }
            if (sanitizedIgnorePatterns !== this.activeRealtimeIgnorePatterns) {
                this.activeRealtimeIgnorePatterns = sanitizedIgnorePatterns;
                this.realtimeWatcher.setCustomIgnoreMatchers(
                    util.compileIgnorePatterns([sanitizedIgnorePatterns])
                );
            }
            return;
        }
        const vault: Vault = this.host.getVault();
        if (typeof vault.on !== "function") {
            return;
        }
        this.clearRealtimeSync();
        const customIgnoreMatchers: ReadonlyArray<CompiledIgnoreRule> =
            util.compileIgnorePatterns([sanitizedIgnorePatterns]);
        const watcher: VaultWatcher = new VaultWatcher({
            configDir: vault.configDir,
            configSyncOptions: sanitizedConfigSyncOptions,
            customIgnoreMatchers,
            debounceSeconds: sanitizedDebounce,
            isFlushDeferred: (): boolean => this.shouldDeferWatcherFlush(),
            isSyncing: (): boolean => this.host.isSyncing(),
            onFlush: (events: QueuedVaultEvent[]): void => {
                void this.host.triggerTargetedSync(events);
            },
            onOverflow: (): void => {
                const currentSettings: VaultDavSettings =
                    this.host.getSettings();
                if (
                    !this.host.isUnloaded() &&
                    currentSettings.enableRealtimeSync &&
                    sanitizeSyncDirection(currentSettings.syncDirection) !==
                        "download_only"
                ) {
                    void this.host.triggerSync("auto");
                }
            }
        });
        const child: Component = new Component();
        let addedChild: boolean = false;
        try {
            child.load();
            this.host.addChild(child);
            addedChild = true;
            child.registerEvent(
                vault.on("create", (file: TAbstractFile): void => {
                    if (this.host.isAutoSyncPaused()) {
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
                vault.on("modify", (file: TAbstractFile): void => {
                    if (this.host.isAutoSyncPaused()) {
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
                vault.on("delete", (file: TAbstractFile): void => {
                    if (this.host.isAutoSyncPaused()) {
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
                vault.on(
                    "rename",
                    (file: TAbstractFile, oldPath: string): void => {
                        if (this.host.isAutoSyncPaused()) {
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
        } catch (err: unknown) {
            if (addedChild) {
                this.host.removeChild(child);
            } else {
                child.unload();
            }
            watcher.dispose();
            throw err;
        }
        this.realtimeWatcher = watcher;
        this.realtimeSyncComponent = child;
        this.activeRealtimeConfigSyncMask = configSyncMask;
        this.activeRealtimeDebounceSeconds = sanitizedDebounce;
        this.activeRealtimeIgnorePatterns = sanitizedIgnorePatterns;
    }

    public consumeVerifiedAutoSyncEligibility(): boolean {
        if (
            !this.hasVerifiedWatcherEligibility ||
            this.verifiedWatcherEligibilityVersion !==
                this.host.getLifecycleVersion()
        ) {
            return false;
        }
        this.hasVerifiedWatcherEligibility = false;
        return true;
    }

    private async evaluateAutoSyncEligibility(
        skipLogPrefix: string
    ): Promise<EligibilityCheckOutcome> {
        const probeVersion: number = this.host.getLifecycleVersion();
        let probePromise: Promise<AutoSyncEligibility>;
        if (
            this.pendingEligibilityProbe !== null &&
            this.pendingEligibilityProbe.version === probeVersion
        ) {
            probePromise = this.pendingEligibilityProbe.promise;
        } else {
            this.abortPendingEligibilityProbe();
            const controller: AbortController = new AbortController();
            const entry: PendingEligibilityProbe = {
                controller,
                promise: Promise.resolve({ allowed: true, reason: "" }),
                version: probeVersion
            };
            entry.promise = util
                .checkAutoSyncEligibility(
                    this.host.getSettings(),
                    undefined,
                    controller.signal
                )
                .catch(
                    (): AutoSyncEligibility => ({
                        allowed: true,
                        reason: ""
                    })
                )
                .then((result: AutoSyncEligibility): AutoSyncEligibility => {
                    if (this.pendingEligibilityProbe === entry) {
                        this.pendingEligibilityProbe = null;
                    }
                    return result;
                });
            this.pendingEligibilityProbe = entry;
            probePromise = entry.promise;
        }

        const eligibility: AutoSyncEligibility = await probePromise;
        if (
            this.host.isUnloaded() ||
            this.host.getLifecycleVersion() !== probeVersion
        ) {
            return "stale";
        }
        if (this.isWatcherBlockedByActiveOperation()) {
            return "blocked";
        }
        if (this.host.isAutoSyncPaused()) {
            log.debug(`${skipLogPrefix}: automatic sync is paused.`);
            return "ineligible";
        }
        if (!eligibility.allowed) {
            this.noteOfflineEligibilitySkip(eligibility.reason);
            log.debug(`${skipLogPrefix}: ${eligibility.reason}`);
            return "ineligible";
        }
        const postProbeSync: AutoSyncEligibility | null =
            util.checkAutoSyncEligibilitySync(this.host.getSettings());
        if (postProbeSync !== null && !postProbeSync.allowed) {
            this.noteOfflineEligibilitySkip(postProbeSync.reason);
            log.debug(`${skipLogPrefix}: ${postProbeSync.reason}`);
            return "ineligible";
        }
        return "allowed";
    }

    private flushWatcherAfterVerifiedEligibility(probeVersion: number): void {
        const watcher: VaultWatcher | null = this.realtimeWatcher;
        if (
            watcher === null ||
            !watcher.hasPendingWork() ||
            this.host.isUnloaded() ||
            this.host.getLifecycleVersion() !== probeVersion
        ) {
            return;
        }
        this.hasVerifiedWatcherEligibility = true;
        this.verifiedWatcherEligibilityVersion = probeVersion;
        try {
            watcher.flushNow();
        } finally {
            this.hasVerifiedWatcherEligibility = false;
        }
    }

    private handleOfflineEvent(): void {
        if (
            this.host.isUnloaded() ||
            !this.isLayoutReady ||
            !sanitizeSyncOnReconnect(this.host.getSettings().syncOnReconnect)
        ) {
            return;
        }
        this.sawOfflineState = true;
        this.clearReconnectSyncTimer();
    }

    private handleOnlineEvent(): void {
        if (
            this.host.isUnloaded() ||
            !this.isLayoutReady ||
            !sanitizeSyncOnReconnect(this.host.getSettings().syncOnReconnect) ||
            !this.sawOfflineState
        ) {
            return;
        }
        this.sawOfflineState = false;
        this.clearReconnectSyncTimer();
        this.reconnectSyncTimerId = window.setTimeout((): void => {
            this.reconnectSyncTimerId = null;
            if (
                this.host.isUnloaded() ||
                !this.isLayoutReady ||
                !sanitizeSyncOnReconnect(
                    this.host.getSettings().syncOnReconnect
                )
            ) {
                return;
            }
            void this.host.triggerSync("auto");
        }, RECONNECT_SYNC_DEBOUNCE_MS);
    }

    private handleResumeEvent(): void {
        const settings: VaultDavSettings = this.host.getSettings();
        if (
            this.host.isUnloaded() ||
            !this.isLayoutReady ||
            !sanitizeSyncOnResume(settings.syncOnResume) ||
            this.host.isSyncing() ||
            this.host.isResolvingConflict() ||
            this.host.isPreviewingSync?.() === true ||
            this.host.isResettingSyncIndex?.() === true ||
            this.isCheckingEligibility()
        ) {
            return;
        }
        if (this.host.isAutoSyncPaused()) {
            log.debug("Skipping auto-sync: automatic sync is paused.");
            return;
        }
        const now: number = Date.now();
        const cooldownMs: number =
            sanitizeResumeSyncCooldownSeconds(
                settings.resumeSyncCooldownSeconds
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
        void this.host.triggerSync("auto");
    }

    private isCheckingEligibility(): boolean {
        return (
            this.pendingEligibilityProbe !== null &&
            this.pendingEligibilityProbe.version ===
                this.host.getLifecycleVersion()
        );
    }

    private isWatcherBlockedByActiveOperation(): boolean {
        return (
            this.host.isSyncing() ||
            this.host.isResolvingConflict() ||
            this.host.isPreviewingSync?.() === true ||
            this.host.isResettingSyncIndex?.() === true
        );
    }

    public markLayoutReady(): void {
        this.isLayoutReady = true;
        this.configureRealtimeSync();
        this.configureLifecycleTriggers();
        this.scheduleStartupSync();
    }

    public noteFullSyncFinished(timestamp: number): void {
        this.lastFullSyncFinishedAt = timestamp;
    }

    public noteOfflineEligibilitySkip(reason: string): void {
        if (
            sanitizeSyncOnReconnect(this.host.getSettings().syncOnReconnect) &&
            reason === OFFLINE_ELIGIBILITY_REASON
        ) {
            this.sawOfflineState = true;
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
            this.host.removeChild(existing);
        }
    }

    public resetOnLoad(): void {
        this.resetOnUnload();
    }

    public resetOnUnload(): void {
        this.isLayoutReady = false;
        this.hasVerifiedWatcherEligibility = false;
        this.verifiedWatcherEligibilityVersion = -1;
        this.abortPendingEligibilityProbe();
        this.clearAutoSyncTimer();
        this.clearRealtimeSync();
        this.clearLifecycleTriggers();
    }

    private scheduleStartupSync(): void {
        const settings: VaultDavSettings = this.host.getSettings();
        if (
            this.host.isUnloaded() ||
            !this.isLayoutReady ||
            this.hasScheduledStartupSync ||
            !sanitizeSyncOnStartup(settings.syncOnStartup)
        ) {
            return;
        }
        this.hasScheduledStartupSync = true;
        const delayMs: number =
            sanitizeStartupSyncDelaySeconds(settings.startupSyncDelaySeconds) *
            1000;
        this.startupSyncTimerId = window.setTimeout((): void => {
            this.startupSyncTimerId = null;
            if (
                this.host.isUnloaded() ||
                !sanitizeSyncOnStartup(this.host.getSettings().syncOnStartup)
            ) {
                return;
            }
            void this.host.triggerSync("auto");
        }, delayMs);
    }

    private shouldDeferWatcherFlush(): boolean {
        if (
            this.isWatcherBlockedByActiveOperation() ||
            this.isCheckingEligibility()
        ) {
            return true;
        }
        if (
            this.hasVerifiedWatcherEligibility &&
            this.verifiedWatcherEligibilityVersion ===
                this.host.getLifecycleVersion()
        ) {
            return false;
        }
        if (this.host.isUnloaded() || this.host.isAutoSyncPaused()) {
            return false;
        }
        const settings: VaultDavSettings = this.host.getSettings();
        if (
            !settings.enableRealtimeSync ||
            sanitizeSyncDirection(settings.syncDirection) === "download_only"
        ) {
            return false;
        }
        if (util.checkAutoSyncEligibilitySync(settings) === null) {
            this.startWatcherEligibilityProbe();
            return true;
        }
        return false;
    }

    private startWatcherEligibilityProbe(): void {
        const probeVersion: number = this.host.getLifecycleVersion();
        void this.evaluateAutoSyncEligibility("Skipping real-time sync").then(
            (outcome: EligibilityCheckOutcome): void => {
                if (
                    this.host.isUnloaded() ||
                    this.host.getLifecycleVersion() !== probeVersion
                ) {
                    return;
                }
                switch (outcome) {
                    case "allowed":
                        this.flushWatcherAfterVerifiedEligibility(probeVersion);
                        return;
                    case "blocked":
                    case "stale":
                        return;
                    case "ineligible":
                        this.realtimeWatcher?.clearPendingWork();
                        return;
                    default: {
                        const exhaustive: never = outcome;
                        return exhaustive;
                    }
                }
            }
        );
    }

    public suppressLocalMutation(path: string): void {
        this.realtimeWatcher?.suppressLocalMutation(path);
    }
}
