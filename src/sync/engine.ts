import type { FileManager, Vault } from "obsidian";
import {
    type CompiledIgnoreRule,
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
    type SyncLogEvent,
    type SyncPlan,
    type SyncResult,
    type SyncStateData,
    type SyncStateRecord,
    type VaultDavSettings
} from "../types";
import { util } from "../utilities";
import type { WebDavClient } from "../webdav/client";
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
    MAX_FILE_SIZE_BYTES,
    MIN_TRACKED_FILES_FOR_PERCENT_GUARD,
    normalizeRemoteTargetKey,
    resolveMaxFileSizeBytes,
    resolveMaxFileSizeMB
} from "./engine_helpers";
import { createDirectoryPruner } from "./etag_pruner";
import {
    createLocalDirectory as runCreateLocalDirectory,
    deleteLocalItem as runDeleteLocalItem,
    loadCustomIgnoreMatchers as runLoadCustomIgnoreMatchers,
    type LocalFsContext,
    walkLocal as runWalkLocal
} from "./local_fs";
import {
    executePlan as runExecutePlan,
    type PlanExecutorRuntime
} from "./plan_executor";
import { buildSyncPlan, evaluateMassDeletionRisk } from "./planner";
import type { SyncStateStore } from "./state";
import {
    runTargetedSync as executeTargetedSync,
    type RunTargetedSyncRuntime
} from "./targeted";
import {
    executeDownload as runExecuteDownload,
    executeUpload as runExecuteUpload,
    type TransferContext
} from "./transfers";

export {
    buildSyncPlan,
    createDirectoryPruner,
    evaluateMassDeletionRisk,
    FULL_WALK_CADENCE,
    isLocalModified,
    isMetadataEqual,
    isRemoteModified,
    MAX_FILE_SIZE_BYTES,
    MIN_TRACKED_FILES_FOR_PERCENT_GUARD
};

export class SyncEngine {
    private readonly client: WebDavClient;
    private readonly configDir: string;
    private readonly configDirLower: string;
    private readonly confirmMassDeletion: MassDeletionConfirmHandler | null;
    private readonly conflictPromptQueue: ConflictPromptQueue =
        new ConflictPromptQueue();
    private readonly fileManager: FileManager | null;
    private readonly onLocalMutation: ((path: string) => void) | null;
    private readonly progressReporter: ProgressReporter | null;
    private readonly resolveConflictInteractive: ConflictResolutionHandler | null;
    private readonly settings: VaultDavSettings;
    private readonly stateStore: SyncStateStore;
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
        this.progressReporter = progressReporter;
        this.onLocalMutation = onLocalMutation;
        this.confirmMassDeletion = confirmMassDeletion;
        this.resolveConflictInteractive = resolveConflictInteractive;
        this.fileManager = fileManager;
    }

    private buildConflictContext(): ConflictContext {
        return {
            ...this.buildTransferContext(),
            conflictPromptQueue: this.conflictPromptQueue,
            executeDownload: (
                path: string,
                remoteMap: ReadonlyMap<string, RemoteItem>,
                now: number,
                fileIndex?: number,
                totalFiles?: number,
                localMap?: ReadonlyMap<string, LocalItem>,
                localDirFsPathByLower?: ReadonlyMap<string, string>,
                signal?: AbortSignal,
                customMatchers?: ReadonlyArray<CompiledIgnoreRule>
            ): Promise<number> =>
                this.executeDownload(
                    path,
                    remoteMap,
                    now,
                    fileIndex,
                    totalFiles,
                    localMap,
                    localDirFsPathByLower,
                    signal,
                    customMatchers
                ),
            executeUpload: (
                path: string,
                localMap: ReadonlyMap<string, LocalItem>,
                now: number,
                fileIndex?: number,
                totalFiles?: number,
                remoteMap?: ReadonlyMap<string, RemoteItem>,
                remoteDirCasingByLower?: ReadonlyMap<string, string>,
                signal?: AbortSignal,
                customMatchers?: ReadonlyArray<CompiledIgnoreRule>
            ): Promise<number> =>
                this.executeUpload(
                    path,
                    localMap,
                    now,
                    fileIndex,
                    totalFiles,
                    remoteMap,
                    remoteDirCasingByLower,
                    signal,
                    customMatchers
                ),
            resolveConflictInteractive: this.resolveConflictInteractive
        };
    }

    private buildLocalFsContext(): LocalFsContext {
        return {
            configDir: this.configDir,
            configDirLower: this.configDirLower,
            fileManager: this.fileManager,
            notifyLocalMutation: (path: string): void => {
                this.notifyLocalMutation(path);
            },
            vault: this.vault
        };
    }

    private buildPlanExecutorRuntime(): PlanExecutorRuntime {
        return {
            client: this.client,
            configDir: this.configDir,
            configDirLower: this.configDirLower,
            confirmMassDeletion: this.confirmMassDeletion,
            createLocalDirectory: (
                path: string,
                fsPath?: string,
                signal?: AbortSignal,
                customMatchers?: ReadonlyArray<CompiledIgnoreRule>
            ): Promise<void> =>
                this.createLocalDirectory(path, fsPath, signal, customMatchers),
            deleteLocalItem: (
                path: string,
                isDirectory: boolean,
                fsPath?: string,
                signal?: AbortSignal,
                customMatchers?: ReadonlyArray<CompiledIgnoreRule>
            ): Promise<void> =>
                this.deleteLocalItem(
                    path,
                    isDirectory,
                    fsPath,
                    signal,
                    customMatchers
                ),
            executeConflict: (
                action: SyncAction,
                localMap: ReadonlyMap<string, LocalItem>,
                remoteMap: ReadonlyMap<string, RemoteItem>,
                existingPaths: Set<string>,
                now: number,
                fileIndex?: number,
                totalFiles?: number,
                remoteDirCasingByLower?: ReadonlyMap<string, string>,
                localDirFsPathByLower?: ReadonlyMap<string, string>,
                existingLowerPaths?: Set<string>,
                signal?: AbortSignal,
                customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
                reservedConflictPaths?: Set<string>,
                onWarning?: (warning: SyncLogEvent) => void
            ): Promise<ConflictOutcome | null> =>
                this.executeConflict(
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
                ),
            executeDownload: (
                path: string,
                remoteMap: ReadonlyMap<string, RemoteItem>,
                now: number,
                fileIndex?: number,
                totalFiles?: number,
                localMap?: ReadonlyMap<string, LocalItem>,
                localDirFsPathByLower?: ReadonlyMap<string, string>,
                signal?: AbortSignal,
                customMatchers?: ReadonlyArray<CompiledIgnoreRule>
            ): Promise<number> =>
                this.executeDownload(
                    path,
                    remoteMap,
                    now,
                    fileIndex,
                    totalFiles,
                    localMap,
                    localDirFsPathByLower,
                    signal,
                    customMatchers
                ),
            executeUpload: (
                path: string,
                localMap: ReadonlyMap<string, LocalItem>,
                now: number,
                fileIndex?: number,
                totalFiles?: number,
                remoteMap?: ReadonlyMap<string, RemoteItem>,
                remoteDirCasingByLower?: ReadonlyMap<string, string>,
                signal?: AbortSignal,
                customMatchers?: ReadonlyArray<CompiledIgnoreRule>
            ): Promise<number> =>
                this.executeUpload(
                    path,
                    localMap,
                    now,
                    fileIndex,
                    totalFiles,
                    remoteMap,
                    remoteDirCasingByLower,
                    signal,
                    customMatchers
                ),
            settings: this.settings,
            stateStore: this.stateStore
        };
    }

    private buildTargetedRuntime(): RunTargetedSyncRuntime {
        return {
            client: this.client,
            configDir: this.configDir,
            configDirLower: this.configDirLower,
            confirmMassDeletion: this.confirmMassDeletion,
            executeConflict: (
                action: SyncAction,
                localMap: ReadonlyMap<string, LocalItem>,
                remoteMap: ReadonlyMap<string, RemoteItem>,
                existingPaths: Set<string>,
                now: number,
                fileIndex?: number,
                totalFiles?: number,
                remoteDirCasingByLower?: ReadonlyMap<string, string>,
                localDirFsPathByLower?: ReadonlyMap<string, string>,
                existingLowerPaths?: Set<string>,
                signal?: AbortSignal,
                customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
                reservedConflictPaths?: Set<string>,
                onWarning?: (warning: SyncLogEvent) => void
            ): Promise<ConflictOutcome | null> =>
                this.executeConflict(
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
                ),
            executeDownload: (
                path: string,
                remoteMap: ReadonlyMap<string, RemoteItem>,
                now: number,
                fileIndex?: number,
                totalFiles?: number,
                localMap?: ReadonlyMap<string, LocalItem>,
                localDirFsPathByLower?: ReadonlyMap<string, string>,
                signal?: AbortSignal,
                customMatchers?: ReadonlyArray<CompiledIgnoreRule>
            ): Promise<number> =>
                this.executeDownload(
                    path,
                    remoteMap,
                    now,
                    fileIndex,
                    totalFiles,
                    localMap,
                    localDirFsPathByLower,
                    signal,
                    customMatchers
                ),
            executeUpload: (
                path: string,
                localMap: ReadonlyMap<string, LocalItem>,
                now: number,
                fileIndex?: number,
                totalFiles?: number,
                remoteMap?: ReadonlyMap<string, RemoteItem>,
                remoteDirCasingByLower?: ReadonlyMap<string, string>,
                signal?: AbortSignal,
                customMatchers?: ReadonlyArray<CompiledIgnoreRule>
            ): Promise<number> =>
                this.executeUpload(
                    path,
                    localMap,
                    now,
                    fileIndex,
                    totalFiles,
                    remoteMap,
                    remoteDirCasingByLower,
                    signal,
                    customMatchers
                ),
            loadCustomIgnoreMatchers: (
                warnings?: SyncLogEvent[],
                signal?: AbortSignal
            ): Promise<ReadonlyArray<CompiledIgnoreRule>> =>
                this.loadCustomIgnoreMatchers(warnings, signal),
            settings: this.settings,
            stateStore: this.stateStore,
            vault: this.vault
        };
    }

    private buildTransferContext(): TransferContext {
        return {
            ...this.buildLocalFsContext(),
            client: this.client,
            createLocalDirectory: (
                path: string,
                fsPath?: string,
                signal?: AbortSignal,
                customMatchers?: ReadonlyArray<CompiledIgnoreRule>
            ): Promise<void> =>
                this.createLocalDirectory(path, fsPath, signal, customMatchers),
            progressReporter: this.progressReporter,
            settings: this.settings,
            stateStore: this.stateStore
        };
    }

    public createLocalDirectory(
        path: string,
        fsPath?: string,
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>
    ): Promise<void> {
        return runCreateLocalDirectory(
            this.buildLocalFsContext(),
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
            this.buildLocalFsContext(),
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
            this.buildConflictContext(),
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
            this.buildTransferContext(),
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
            this.buildPlanExecutorRuntime(),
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
            this.buildTransferContext(),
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
            this.buildLocalFsContext(),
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

    public async runSync(signal?: AbortSignal): Promise<SyncResult> {
        util.throwIfAborted(signal);
        const walkWarnings: SyncLogEvent[] = [];
        const customMatchers: ReadonlyArray<CompiledIgnoreRule> =
            await this.loadCustomIgnoreMatchers(walkWarnings, signal);
        util.throwIfAborted(signal);
        await this.client.ensureRemoteBaseDir(signal);
        util.throwIfAborted(signal);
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
        const hasMatchingTarget: boolean =
            currentTarget !== "" &&
            previousTarget !== "" &&
            normalizeRemoteTargetKey(previousTarget) ===
                normalizeRemoteTargetKey(currentTarget);
        const currentIgnoreSig: string =
            util.computeIgnoreRulesSignature(customMatchers);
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
                      customMatchers
                  ),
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
                    walkWarnings
                )
            ) {
                effectiveRecords = {};
                shouldPersistTarget = true;
            } else if (previousTarget === "") {
                this.stateStore.setRemoteTarget(currentTarget);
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
            resolveMaxFileSizeBytes(this.settings.maxFileSizeMB)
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
        return executeTargetedSync(this.buildTargetedRuntime(), events, signal);
    }

    public walkLocal(
        warnings?: SyncLogEvent[],
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
        maxItems?: number
    ): Promise<LocalItem[]> {
        return runWalkLocal(
            this.buildLocalFsContext(),
            warnings,
            signal,
            customMatchers,
            maxItems
        );
    }
}
