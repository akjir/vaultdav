import {
    type Menu,
    type MenuItem,
    type TAbstractFile,
    TFile,
    TFolder
} from "obsidian";
import { log } from "./log";
import {
    sanitizeIgnorePatterns,
    sanitizeServerUrl,
    sanitizeSyncDirection,
    sanitizeUsername
} from "./settings_schema";
import type {
    CompiledIgnoreRule,
    QueuedVaultEvent,
    SyncResult,
    VaultDavSettings,
    WebDavTargetId
} from "./types";
import { openExternalUrl } from "./ui/ui_utils";
import { util } from "./utilities";
import { getWebDavTarget } from "./webdav/targets/registry";
import type { WebDavTarget } from "./webdav/targets/types";

export interface FileMenuActionsHost {
    configureRealtimeSync: () => void;
    excludePathFromSync: (
        path: string,
        isDirectory: boolean
    ) => Promise<boolean>;
    getActiveTargetId: () => WebDavTargetId;
    getCachedRemoteFileId: (
        normalizedPath: string,
        expectedRemoteTarget: string,
        expectedTargetId: WebDavTargetId
    ) => Promise<string | undefined>;
    getConfigDir: () => string;
    getLifecycleVersion: () => number;
    getResolvedSettings: () => VaultDavSettings;
    getSettings: () => VaultDavSettings;
    isConfigured: () => boolean;
    isPreviewingSync: () => boolean;
    isResettingSyncIndex: () => boolean;
    isResolvingConflict: () => boolean;
    isSyncing: () => boolean;
    isUnloaded: () => boolean;
    openPathInNextcloud: (
        path: string,
        isDirectory: boolean
    ) => Promise<boolean>;
    reconcileSettingsTriggers: () => void;
    runSerializedSettingsMutation: <T>(
        mutator: (
            persistSnapshot: (snapshot: VaultDavSettings) => Promise<boolean>
        ) => Promise<T>
    ) => Promise<T>;
    syncSinglePath: (
        path: string,
        isDirectory: boolean
    ) => Promise<SyncResult | null>;
    triggerManualTargetedSync: (
        events: ReadonlyArray<QueuedVaultEvent>
    ) => Promise<SyncResult | null>;
    triggerSync: (trigger: "manual") => Promise<SyncResult | null>;
}

export class FileMenuActions {
    private compiledIgnoreMatchers: ReadonlyArray<CompiledIgnoreRule> = [];
    private compiledIgnoreRaw: string = "";
    private readonly host: FileMenuActionsHost;

    public constructor(host: FileMenuActionsHost) {
        this.host = host;
    }

    private async applyExcludePathInQueue(
        path: string,
        pattern: string,
        excludeVersion: number,
        persistSnapshot: (snapshot: VaultDavSettings) => Promise<boolean>
    ): Promise<boolean> {
        if (this.isStale(excludeVersion)) {
            return false;
        }
        const liveConfigDir: string = this.host.getConfigDir();
        const matchers: ReadonlyArray<CompiledIgnoreRule> =
            this.getCompiledIgnoreMatchers();
        if (util.isExcludedPath(path, liveConfigDir, matchers)) {
            return false;
        }
        if (matchers.length >= util.MAX_IGNORE_PATTERNS) {
            log.notify("Ignore pattern limit reached.");
            return false;
        }
        const currentSettings: VaultDavSettings = this.host.getSettings();
        const previousPatterns: string = currentSettings.ignorePatterns;
        const base: string = sanitizeIgnorePatterns(previousPatterns);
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
        const candidateSnapshot: VaultDavSettings = {
            ...currentSettings,
            ignorePatterns: candidate
        };
        let persisted: boolean = false;
        try {
            persisted = await persistSnapshot(candidateSnapshot);
        } catch (err: unknown) {
            if (this.isStale(excludeVersion)) {
                return false;
            }
            this.host.configureRealtimeSync();
            log.error("Failed to save ignore patterns:", err);
            log.notify("Could not save ignore patterns.");
            return false;
        }
        if (!persisted || this.isStale(excludeVersion)) {
            return false;
        }
        const liveSettings: VaultDavSettings = this.host.getSettings();
        if (liveSettings.ignorePatterns !== previousPatterns) {
            return false;
        }
        liveSettings.ignorePatterns = candidate;
        this.host.reconcileSettingsTriggers();
        log.notify("Added to ignore patterns.");
        return true;
    }

    public clearIgnoreCache(): void {
        this.compiledIgnoreMatchers = [];
        this.compiledIgnoreRaw = "";
    }

    public async excludePathFromSync(
        path: string,
        isDirectory: boolean
    ): Promise<boolean> {
        if (this.host.isUnloaded()) {
            return false;
        }
        const configDir: string = this.host.getConfigDir();
        let pattern: string = "";
        try {
            pattern = util.buildIgnorePatternForPath(
                path,
                isDirectory,
                configDir
            );
        } catch {
            log.notify("Could not add ignore pattern for this path.");
            return false;
        }
        const excludeVersion: number = this.host.getLifecycleVersion();
        return await this.host.runSerializedSettingsMutation(
            (
                persistSnapshot: (
                    snapshot: VaultDavSettings
                ) => Promise<boolean>
            ): Promise<boolean> =>
                this.applyExcludePathInQueue(
                    path,
                    pattern,
                    excludeVersion,
                    persistSnapshot
                )
        );
    }

    private getCompiledIgnoreMatchers(): ReadonlyArray<CompiledIgnoreRule> {
        const ignorePatterns: unknown = this.host.getSettings().ignorePatterns;
        const raw: string =
            typeof ignorePatterns === "string" ? ignorePatterns : "";
        if (raw !== this.compiledIgnoreRaw) {
            this.compiledIgnoreRaw = raw;
            this.compiledIgnoreMatchers = util.compileIgnorePatterns([raw]);
        }
        return this.compiledIgnoreMatchers;
    }

    public handleFileMenu(menu: Menu, file: TAbstractFile): void {
        if (
            this.host.isUnloaded() ||
            (!(file instanceof TFile) && !(file instanceof TFolder))
        ) {
            return;
        }
        const configDir: string = this.host.getConfigDir();
        const normalized: string = util.normalizeVaultPath(file.path);
        if (normalized === "" || util.isExcludedPath(normalized, configDir)) {
            return;
        }
        const isDirectory: boolean = file instanceof TFolder;
        const isCustomIgnored: boolean = util.isExcludedPath(
            normalized,
            configDir,
            this.getCompiledIgnoreMatchers()
        );
        if (
            !isCustomIgnored &&
            !this.host.isSyncing() &&
            !this.host.isPreviewingSync() &&
            !this.host.isResolvingConflict() &&
            !this.host.isResettingSyncIndex() &&
            this.host.isConfigured()
        ) {
            menu.addItem((item: MenuItem): void => {
                item.setTitle("Sync with Nextcloud")
                    .setIcon("refresh-cw")
                    .onClick((): void => {
                        void this.host.syncSinglePath(file.path, isDirectory);
                    });
            });
        }
        if (!isCustomIgnored) {
            menu.addItem((item: MenuItem): void => {
                item.setTitle("Exclude from sync")
                    .setIcon("eye-off")
                    .onClick((): void => {
                        void this.host.excludePathFromSync(
                            normalized,
                            isDirectory
                        );
                    });
            });
        }
        const settings: VaultDavSettings = this.host.getSettings();
        const target: WebDavTarget = getWebDavTarget(
            this.host.getActiveTargetId()
        );
        if (
            target.capabilities.supportsWebUiUrl &&
            typeof target.buildWebFileUrl === "function" &&
            sanitizeServerUrl(settings.url) !== "" &&
            (!target.capabilities.requiresUsernameInUrl ||
                sanitizeUsername(settings.username) !== "")
        ) {
            menu.addItem((item: MenuItem): void => {
                item.setTitle("Open in Nextcloud")
                    .setIcon("external-link")
                    .onClick((): void => {
                        void this.host.openPathInNextcloud(
                            normalized,
                            isDirectory
                        );
                    });
            });
        }
    }

    private isStale(version: number): boolean {
        return (
            this.host.isUnloaded() ||
            this.host.getLifecycleVersion() !== version
        );
    }

    public async openPathInNextcloud(
        path: string,
        isDirectory: boolean
    ): Promise<boolean> {
        if (this.host.isUnloaded()) {
            return false;
        }
        const normalized: string = util.normalizeVaultPath(path);
        if (
            normalized === "" ||
            util.isExcludedPath(normalized, this.host.getConfigDir())
        ) {
            return false;
        }
        const targetId: WebDavTargetId = this.host.getActiveTargetId();
        const target: WebDavTarget = getWebDavTarget(targetId);
        if (
            !target.capabilities.supportsWebUiUrl ||
            typeof target.buildWebFileUrl !== "function"
        ) {
            return false;
        }
        const resolved: VaultDavSettings = this.host.getResolvedSettings();
        if (
            resolved.url === "" ||
            (target.capabilities.requiresUsernameInUrl &&
                resolved.username === "")
        ) {
            return false;
        }
        const openVersion: number = this.host.getLifecycleVersion();
        let remoteFileId: string | undefined = undefined;
        if (!isDirectory && target.capabilities.supportsRemoteFileId) {
            try {
                const expectedTargetUrl: string = target.resolveEndpoint({
                    remoteBaseDir: resolved.remoteBaseDir,
                    url: resolved.url,
                    username: resolved.username
                }).baseUrl;
                remoteFileId = await this.host.getCachedRemoteFileId(
                    normalized,
                    expectedTargetUrl,
                    targetId
                );
            } catch {
                remoteFileId = undefined;
            }
            if (this.isStale(openVersion)) {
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
            if (openExternalUrl(url)) {
                return true;
            }
            log.error("Failed to open Nextcloud file page.");
            log.notify("Could not open the Nextcloud page in your browser.");
            return false;
        } catch (err: unknown) {
            log.error("Failed to build Nextcloud file URL:", err);
            log.notify("Could not open the Nextcloud page in your browser.");
            return false;
        }
    }

    public async syncSinglePath(
        path: string,
        isDirectory: boolean
    ): Promise<SyncResult | null> {
        if (this.host.isUnloaded()) {
            return null;
        }
        const normalized: string = util.normalizeVaultPath(path);
        if (
            normalized === "" ||
            util.isExcludedPath(
                normalized,
                this.host.getConfigDir(),
                this.getCompiledIgnoreMatchers()
            )
        ) {
            return null;
        }
        if (
            isDirectory ||
            sanitizeSyncDirection(this.host.getSettings().syncDirection) ===
                "download_only"
        ) {
            return await this.host.triggerSync("manual");
        }
        return await this.host.triggerManualTargetedSync([
            {
                hasLocalModification: false,
                isDirectory: false,
                path,
                timestamp: Date.now(),
                type: "modify"
            }
        ]);
    }
}
