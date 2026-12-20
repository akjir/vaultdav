import type { FileManager, Vault } from "obsidian";
import { sanitizeSyncDirection } from "../settings_schema";
import {
    type CompiledIgnoreRule,
    type ConfigSyncOptions,
    type ConflictOutcome,
    type ConflictResolutionHandler,
    isSyncCancelledError,
    type LocalItem,
    type MassDeletionConfirmHandler,
    type ProgressReporter,
    type QueuedVaultEvent,
    type RemoteItem,
    type RemoteWalkOptions,
    type SyncAction,
    SyncCancelledError,
    type SyncDirection,
    type SyncLogEvent,
    type SyncPlan,
    type SyncPreviewSummary,
    type SyncResult,
    type SyncRunOptions,
    type SyncStateData,
    type SyncStateRecord,
    type VaultDavSettings,
    type WebDavTargetId
} from "../types";
import { util } from "../utilities";
import type { WebDavClient } from "../webdav/client";
import {
    DEFAULT_WEBDAV_TARGET_ID,
    resolveClientCapabilities,
    resolveClientTargetId,
    sanitizeWebDavTargetId
} from "../webdav/targets/registry";
import {
    type ConflictContext,
    ConflictPromptQueue,
    executeConflict as runConflictResolution
} from "./conflicts";
import {
    FULL_WALK_CADENCE,
    handleRemoteTargetDrift,
    isLocalModified,
    isMetadataEqual,
    isRemoteModified,
    MIN_TRACKED_FILES_FOR_PERCENT_GUARD,
    normalizeRemoteTargetKey,
    resolveMaxFileSizeBytes,
    resolveMaxFileSizeMB,
    type SyncTransferExecutors,
    TRANSFER_CONCURRENCY
} from "./engine_helpers";
import { createDirectoryPruner } from "./etag_pruner";
import {
    createLocalDirectory as runCreateLocalDirectory,
    deleteLocalItem as runDeleteLocalItem,
    loadCustomIgnoreMatchers as runLoadCustomIgnoreMatchers,
    type LocalFsContext,
    type RenamedLocalFileResult,
    renameLocalFile as runRenameLocalFile,
    walkLocal as runWalkLocal
} from "./local_fs";
import {
    executePlan as runExecutePlan,
    type PlanExecutorRuntime
} from "./plan_executor";
import { buildSyncPlan, evaluateMassDeletionRisk } from "./planner";
import {
    buildSyncPreviewSummary,
    runSyncPreview,
    type SyncPreviewRuntime
} from "./preview";
import type { SyncStateStore } from "./state";
import {
    runTargetedSync as executeTargetedSync,
    type RunTargetedSyncRuntime
} from "./targeted";
import {
    executeDownload as runExecuteDownload,
    executeUpload as runExecuteUpload,
    TransferConcurrencyGate,
    type TransferContext
} from "./transfers";

export {
    buildSyncPlan,
    buildSyncPreviewSummary,
    createDirectoryPruner,
    evaluateMassDeletionRisk,
    FULL_WALK_CADENCE,
    isLocalModified,
    isMetadataEqual,
    isRemoteModified,
    MIN_TRACKED_FILES_FOR_PERCENT_GUARD
};

export class SyncEngine {
    private readonly client: WebDavClient;
    private readonly configDir: string;
    private readonly configDirLower: string;
    private readonly configSyncOptions: Readonly<ConfigSyncOptions>;
    private readonly confirmMassDeletion: MassDeletionConfirmHandler | null;
    private readonly conflictContext: ConflictContext;
    private readonly conflictPromptQueue: ConflictPromptQueue =
        new ConflictPromptQueue();
    private readonly fileManager: FileManager | null;
    private readonly largeConflictGate: TransferConcurrencyGate =
        new TransferConcurrencyGate(1);
    private readonly localFsContext: LocalFsContext;
    private readonly onLocalMutation: ((path: string) => void) | null;
    private readonly planExecutorRuntime: PlanExecutorRuntime;
    private readonly previewRuntime: SyncPreviewRuntime;
    private readonly progressReporter: ProgressReporter | null;
    private readonly resolveConflictInteractive: ConflictResolutionHandler | null;
    private readonly settings: VaultDavSettings;
    private readonly stateStore: SyncStateStore;
    private readonly targetedRuntime: RunTargetedSyncRuntime;
    private readonly transferContext: TransferContext;
    private readonly transferGate: TransferConcurrencyGate =
        new TransferConcurrencyGate(TRANSFER_CONCURRENCY);
    private readonly vault: Vault;

    public constructor(
        vault: Vault,
        client: WebDavClient,
        stateStore: SyncStateStore,
        settings: VaultDavSettings,
        progressReporter: ProgressReporter | null = null,
        onLocalMutation: ((path: string) => void) | null = null,
        confirmMassDeletion: MassDeletionConfirmHandler | null = null,
        resolveConflictInteractive: ConflictResolutionHandler | null = null,
        fileManager: FileManager | null = null
    ) {
        this.vault = vault;
        const rawConfigDir: string =
            typeof vault.configDir === "string" ? vault.configDir : "";
        if (rawConfigDir !== "") {
            const normalizedConfigDir: string =
                util.normalizeVaultPath(rawConfigDir);
            if (normalizedConfigDir === "") {
                throw new Error(`Invalid Obsidian configDir: ${rawConfigDir}`);
            }
            this.configDir = normalizedConfigDir;
            this.configDirLower = normalizedConfigDir.toLowerCase();
        } else {
            this.configDir = "";
            this.configDirLower = "";
        }
        this.client = client;
        this.stateStore = stateStore;
        this.settings = settings;
        this.configSyncOptions = util.sanitizeConfigSyncOptions(settings);
        if (typeof this.stateStore.setConfigSyncOptions === "function") {
            this.stateStore.setConfigSyncOptions(this.configSyncOptions);
        }
        this.progressReporter = progressReporter;
        this.onLocalMutation = onLocalMutation;
        this.confirmMassDeletion = confirmMassDeletion;
        this.resolveConflictInteractive = resolveConflictInteractive;
        this.fileManager = fileManager;

        const createLocalDirectoryDelegate = (
            ...args: Parameters<SyncEngine["createLocalDirectory"]>
        ): Promise<void> => this.createLocalDirectory(...args);
        const deleteLocalItemDelegate = (
            ...args: Parameters<SyncEngine["deleteLocalItem"]>
        ): Promise<void> => this.deleteLocalItem(...args);
        const renameLocalFileDelegate = (
            ...args: Parameters<SyncEngine["renameLocalFile"]>
        ): Promise<RenamedLocalFileResult> => this.renameLocalFile(...args);
        const transferExecutors: SyncTransferExecutors = {
            executeConflict: (
                ...args: Parameters<SyncEngine["executeConflict"]>
            ): Promise<ConflictOutcome | null> => this.executeConflict(...args),
            executeDownload: (
                ...args: Parameters<SyncEngine["executeDownload"]>
            ): Promise<number> => this.executeDownload(...args),
            executeUpload: (
                ...args: Parameters<SyncEngine["executeUpload"]>
            ): Promise<number> => this.executeUpload(...args)
        };

        this.localFsContext = {
            configDir: this.configDir,
            configDirLower: this.configDirLower,
            configSyncOptions: this.configSyncOptions,
            fileManager: this.fileManager,
            notifyLocalMutation: (path: string): void => {
                this.notifyLocalMutation(path);
            },
            vault: this.vault
        };
        this.transferContext = {
            ...this.localFsContext,
            client: this.client,
            createLocalDirectory: createLocalDirectoryDelegate,
            progressReporter: this.progressReporter,
            settings: this.settings,
            stateStore: this.stateStore,
            transferGate: this.transferGate
        };
        this.conflictContext = {
            ...this.transferContext,
            conflictPromptQueue: this.conflictPromptQueue,
            executeDownload: transferExecutors.executeDownload,
            executeUpload: transferExecutors.executeUpload,
            largeConflictGate: this.largeConflictGate,
            resolveConflictInteractive: this.resolveConflictInteractive
        };
        this.planExecutorRuntime = {
            ...transferExecutors,
            client: this.client,
            configDir: this.configDir,
            configDirLower: this.configDirLower,
            configSyncOptions: this.configSyncOptions,
            confirmMassDeletion: this.confirmMassDeletion,
            createLocalDirectory: createLocalDirectoryDelegate,
            deleteLocalItem: deleteLocalItemDelegate,
            renameLocalFile: renameLocalFileDelegate,
            settings: this.settings,
            stateStore: this.stateStore
        };
        const loadCustomIgnoreMatchersDelegate = (
            ...args: Parameters<SyncEngine["loadCustomIgnoreMatchers"]>
        ): Promise<ReadonlyArray<CompiledIgnoreRule>> =>
            this.loadCustomIgnoreMatchers(...args);
        this.previewRuntime = {
            client: this.client,
            configDir: this.configDir,
            configDirLower: this.configDirLower,
            configSyncOptions: this.configSyncOptions,
            loadCustomIgnoreMatchers: loadCustomIgnoreMatchersDelegate,
            settings: this.settings,
            stateStore: this.stateStore,
            walkLocal: (
                ...args: Parameters<SyncEngine["walkLocal"]>
            ): Promise<LocalItem[]> => this.walkLocal(...args)
        };
        this.targetedRuntime = {
            ...transferExecutors,
            client: this.client,
            configDir: this.configDir,
            configDirLower: this.configDirLower,
            configSyncOptions: this.configSyncOptions,
            confirmMassDeletion: this.confirmMassDeletion,
            loadCustomIgnoreMatchers: loadCustomIgnoreMatchersDelegate,
            settings: this.settings,
            stateStore: this.stateStore,
            vault: this.vault
        };
    }

    public createLocalDirectory(
        path: string,
        fsPath?: string,
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>
    ): Promise<void> {
        return runCreateLocalDirectory(
            this.localFsContext,
            path,
            fsPath,
            signal,
            customMatchers
        );
    }

    /**
     * Deletes a local file or empty directory via `FileManager#trashFile` with adapter fallbacks.
     */
    public deleteLocalItem(
        path: string,
        isDirectory: boolean,
        fsPath?: string,
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>
    ): Promise<void> {
        return runDeleteLocalItem(
            this.localFsContext,
            path,
            isDirectory,
            fsPath,
            signal,
            customMatchers
        );
    }

    public executeConflict(
        action: SyncAction,
        localMap: ReadonlyMap<string, LocalItem>,
        remoteMap: ReadonlyMap<string, RemoteItem>,
        existingPaths: Set<string>,
        now: number,
        fileIndex: number = 1,
        totalFiles: number = 1,
        remoteDirCasingByLower?: ReadonlyMap<string, string>,
        localDirFsPathByLower?: ReadonlyMap<string, string>,
        existingLowerPaths?: Set<string>,
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
        reservedConflictPaths?: Set<string>,
        onWarning?: (warning: SyncLogEvent) => void
    ): Promise<ConflictOutcome | null> {
        return runConflictResolution(
            this.conflictContext,
            action,
            localMap,
            remoteMap,
            existingPaths,
            now,
            fileIndex,
            totalFiles,
            remoteDirCasingByLower,
            localDirFsPathByLower,
            existingLowerPaths,
            signal,
            customMatchers,
            reservedConflictPaths,
            onWarning
        );
    }

    public executeDownload(
        path: string,
        remoteMap: ReadonlyMap<string, RemoteItem>,
        now: number,
        fileIndex: number = 1,
        totalFiles: number = 1,
        localMap?: ReadonlyMap<string, LocalItem>,
        localDirFsPathByLower?: ReadonlyMap<string, string>,
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>
    ): Promise<number> {
        return runExecuteDownload(
            this.transferContext,
            path,
            remoteMap,
            now,
            fileIndex,
            totalFiles,
            localMap,
            localDirFsPathByLower,
            signal,
            customMatchers
        );
    }

    public executePlan(
        plan: SyncPlan,
        localItems: ReadonlyArray<LocalItem>,
        remoteItems: ReadonlyArray<RemoteItem>,
        initialWarnings: ReadonlyArray<SyncLogEvent> = [],
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>
    ): Promise<SyncResult> {
        return runExecutePlan(
            this.planExecutorRuntime,
            plan,
            localItems,
            remoteItems,
            initialWarnings,
            signal,
            customMatchers
        );
    }

    public executeUpload(
        path: string,
        localMap: ReadonlyMap<string, LocalItem>,
        now: number,
        fileIndex: number = 1,
        totalFiles: number = 1,
        remoteMap?: ReadonlyMap<string, RemoteItem>,
        remoteDirCasingByLower?: ReadonlyMap<string, string>,
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>
    ): Promise<number> {
        return runExecuteUpload(
            this.transferContext,
            path,
            localMap,
            now,
            fileIndex,
            totalFiles,
            remoteMap,
            remoteDirCasingByLower,
            signal,
            customMatchers
        );
    }

    public loadCustomIgnoreMatchers(
        warnings?: SyncLogEvent[],
        signal?: AbortSignal
    ): Promise<ReadonlyArray<CompiledIgnoreRule>> {
        return runLoadCustomIgnoreMatchers(
            this.localFsContext,
            this.settings.ignorePatterns,
            warnings,
            signal
        );
    }

    private notifyLocalMutation(path: string): void {
        if (this.onLocalMutation === null) {
            return;
        }
        const normalized: string = util.normalizeVaultPath(path);
        if (normalized !== "") {
            this.onLocalMutation(normalized);
        }
    }

    public previewSync(signal?: AbortSignal): Promise<SyncPreviewSummary> {
        return runSyncPreview(this.previewRuntime, signal);
    }

    /**
     * Renames a local file via `FileManager#renameFile` with clean-disk adapter fallback.
     */
    public renameLocalFile(
        oldPath: string,
        newPath: string,
        oldLocalItem?: LocalItem,
        expectedLocalSize?: number,
        expectedLocalMtime?: number,
        localMap?: ReadonlyMap<string, LocalItem>,
        localDirFsPathByLower?: ReadonlyMap<string, string>,
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>
    ): Promise<RenamedLocalFileResult> {
        return runRenameLocalFile(
            this.localFsContext,
            oldPath,
            newPath,
            oldLocalItem,
            expectedLocalSize,
            expectedLocalMtime,
            localMap,
            localDirFsPathByLower,
            signal,
            customMatchers
        );
    }

    public async runSync(
        signal?: AbortSignal,
        options?: SyncRunOptions
    ): Promise<SyncResult> {
        util.throwIfAborted(signal);
        const syncDirection: SyncDirection = sanitizeSyncDirection(
            this.settings.syncDirection
        );
        const forceFullWalk: boolean = options?.forceFullWalk === true;
        const walkWarnings: SyncLogEvent[] = [];
        const customMatchers: ReadonlyArray<CompiledIgnoreRule> =
            await this.loadCustomIgnoreMatchers(walkWarnings, signal);
        util.throwIfAborted(signal);
        if (syncDirection !== "download_only") {
            await this.client.ensureRemoteBaseDir(signal);
            util.throwIfAborted(signal);
        }
        if (typeof this.stateStore.setConfigSyncOptions === "function") {
            this.stateStore.setConfigSyncOptions(this.configSyncOptions);
        }
        const stateData: SyncStateData = await this.stateStore.load();
        util.throwIfAborted(signal);

        const currentTarget: string =
            typeof this.client.getRemoteTarget === "function"
                ? this.client.getRemoteTarget()
                : "";
        const previousTarget: string =
            typeof stateData.remoteTarget === "string"
                ? stateData.remoteTarget
                : "";
        const currentTargetId: WebDavTargetId = resolveClientTargetId(
            this.client
        );
        const previousTargetId: WebDavTargetId = sanitizeWebDavTargetId(
            stateData.remoteTargetId
        );
        const hasMatchingTarget: boolean =
            currentTarget !== "" &&
            previousTarget !== "" &&
            previousTargetId === currentTargetId &&
            normalizeRemoteTargetKey(previousTarget) ===
                normalizeRemoteTargetKey(currentTarget);
        const currentIgnoreSig: string = util.computeIgnoreRulesSignature(
            customMatchers,
            this.configSyncOptions
        );
        const previousIgnoreSig: string =
            typeof stateData.ignoreRulesSignature === "string"
                ? stateData.ignoreRulesSignature
                : "";
        const hasMatchingIgnoreRules: boolean =
            previousIgnoreSig === currentIgnoreSig;
        const currentMaxFileSizeMB: number = resolveMaxFileSizeMB(
            this.settings.maxFileSizeMB
        );
        const previousMaxFileSizeMB: number =
            typeof stateData.maxFileSizeMB === "number"
                ? stateData.maxFileSizeMB
                : 0;
        const hasMatchingMaxFileSize: boolean =
            previousMaxFileSizeMB === currentMaxFileSizeMB;
        const shouldAttemptPruning: boolean =
            !forceFullWalk &&
            resolveClientCapabilities(this.client)
                .supportsRecursiveCollectionEtag &&
            hasMatchingTarget &&
            hasMatchingIgnoreRules &&
            hasMatchingMaxFileSize &&
            stateData.syncsSinceFullWalk !== undefined &&
            stateData.syncsSinceFullWalk < FULL_WALK_CADENCE - 1;

        const walkController: AbortController = new AbortController();
        const onParentAbort = (): void => {
            walkController.abort();
        };
        if (signal !== undefined) {
            if (signal.aborted) {
                walkController.abort();
            } else {
                signal.addEventListener("abort", onParentAbort, { once: true });
            }
        }
        const walkSignal: AbortSignal = walkController.signal;

        const localWalkWarnings: SyncLogEvent[] = [];
        const remoteWalkWarnings: SyncLogEvent[] = [];
        let fellBackToFullWalk: boolean = false;
        const walkOptions: RemoteWalkOptions = shouldAttemptPruning
            ? {
                  canPruneDirectory: createDirectoryPruner(
                      stateData.records,
                      this.configDir,
                      customMatchers,
                      this.configSyncOptions
                  ),
                  configSyncOptions: this.configSyncOptions,
                  ...(customMatchers.length > 0
                      ? { customIgnoreMatchers: customMatchers }
                      : {}),
                  onFullWalkFallback: (): void => {
                      fellBackToFullWalk = true;
                  },
                  signal: walkSignal,
                  warnings: remoteWalkWarnings
              }
            : {
                  configSyncOptions: this.configSyncOptions,
                  ...(customMatchers.length > 0
                      ? { customIgnoreMatchers: customMatchers }
                      : {}),
                  signal: walkSignal,
                  warnings: remoteWalkWarnings
              };

        let remoteResult: PromiseSettledResult<RemoteItem[]> = {
            reason: undefined,
            status: "rejected"
        };
        let localResult: PromiseSettledResult<LocalItem[]> = {
            reason: undefined,
            status: "rejected"
        };
        try {
            const remoteWalkPromise: Promise<RemoteItem[]> = this.client
                .walkRemote(walkOptions)
                .catch((err: unknown): never => {
                    walkController.abort();
                    throw err;
                });
            const localWalkPromise: Promise<LocalItem[]> = this.walkLocal(
                localWalkWarnings,
                walkSignal,
                customMatchers
            ).catch((err: unknown): never => {
                walkController.abort();
                throw err;
            });
            [remoteResult, localResult] = await Promise.allSettled([
                remoteWalkPromise,
                localWalkPromise
            ]);
        } finally {
            signal?.removeEventListener("abort", onParentAbort);
        }

        if (signal?.aborted === true) {
            throw new SyncCancelledError();
        }
        if (
            remoteResult.status === "rejected" &&
            !isSyncCancelledError(remoteResult.reason)
        ) {
            throw remoteResult.reason;
        }
        if (
            localResult.status === "rejected" &&
            !isSyncCancelledError(localResult.reason)
        ) {
            throw localResult.reason;
        }
        if (
            remoteResult.status === "rejected" ||
            localResult.status === "rejected"
        ) {
            throw new SyncCancelledError();
        }

        const remoteItems: RemoteItem[] = remoteResult.value;
        const localItems: LocalItem[] = localResult.value;
        util.throwIfAborted(signal);
        walkWarnings.push(...localWalkWarnings, ...remoteWalkWarnings);

        let effectiveRecords: Record<string, SyncStateRecord> =
            stateData.records;
        let shouldPersistTarget: boolean = false;

        if (currentTarget !== "") {
            if (
                handleRemoteTargetDrift(
                    this.stateStore,
                    previousTarget,
                    currentTarget,
                    walkWarnings,
                    previousTargetId,
                    currentTargetId
                )
            ) {
                effectiveRecords = {};
                shouldPersistTarget = true;
            } else if (previousTarget === "") {
                this.stateStore.setRemoteTarget(currentTarget);
                this.stateStore.setRemoteTargetId(currentTargetId);
                shouldPersistTarget = true;
            }
        }

        const plan: SyncPlan = buildSyncPlan(
            localItems,
            remoteItems,
            effectiveRecords,
            Date.now(),
            this.configDir,
            customMatchers,
            resolveMaxFileSizeBytes(this.settings.maxFileSizeMB),
            syncDirection,
            this.configSyncOptions
        );
        const result: SyncResult = await this.executePlan(
            plan,
            localItems,
            remoteItems,
            walkWarnings,
            signal,
            customMatchers
        );
        if (result.aborted === true) {
            if (currentTarget !== "" && previousTarget === "") {
                this.stateStore.setRemoteTarget("");
                this.stateStore.setRemoteTargetId(DEFAULT_WEBDAV_TARGET_ID);
            }
            return result;
        }

        let shouldSaveFinalState: boolean = shouldPersistTarget;
        if (currentTarget !== "" && result.cancelled !== true) {
            const performedFullWalk: boolean =
                !shouldAttemptPruning || fellBackToFullWalk;
            const previousCount: number | undefined =
                this.stateStore.getSyncsSinceFullWalk();
            const storedIgnoreSig: string =
                this.stateStore.getIgnoreRulesSignature();
            const storedMaxFileSizeMB: number =
                this.stateStore.getMaxFileSizeMB();
            if (performedFullWalk) {
                if (result.errors.length === 0) {
                    this.stateStore.setSyncsSinceFullWalk(0);
                    this.stateStore.setIgnoreRulesSignature(currentIgnoreSig);
                    this.stateStore.setMaxFileSizeMB(currentMaxFileSizeMB);
                }
            } else {
                this.stateStore.setSyncsSinceFullWalk(
                    Math.min(
                        FULL_WALK_CADENCE - 1,
                        (stateData.syncsSinceFullWalk ?? 0) + 1
                    )
                );
            }
            if (
                this.stateStore.getSyncsSinceFullWalk() !== previousCount ||
                this.stateStore.getIgnoreRulesSignature() !== storedIgnoreSig ||
                this.stateStore.getMaxFileSizeMB() !== storedMaxFileSizeMB
            ) {
                shouldSaveFinalState = true;
            }
        }
        if (shouldSaveFinalState) {
            await this.stateStore.save();
        }
        return result;
    }

    public runTargetedSync(
        events: ReadonlyArray<QueuedVaultEvent>,
        signal?: AbortSignal
    ): Promise<SyncResult> {
        return executeTargetedSync(this.targetedRuntime, events, signal);
    }

    public walkLocal(
        warnings?: SyncLogEvent[],
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
        maxItems?: number
    ): Promise<LocalItem[]> {
        return runWalkLocal(
            this.localFsContext,
            warnings,
            signal,
            customMatchers,
            maxItems
        );
    }
}
