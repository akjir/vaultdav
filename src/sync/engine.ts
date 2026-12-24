import type { FileManager, Vault } from "obsidian";
import { sanitizeSyncDirection } from "../settings_schema";
import {
    type CompiledIgnoreRule,
    type ConfigSyncOptions,
    type ConflictOutcome,
    type ConflictResolutionHandler,
    type LocalItem,
    type MassDeletionConfirmHandler,
    type ProgressReporter,
    type QueuedVaultEvent,
    type RemoteItem,
    type SyncAction,
    type SyncDirection,
    type SyncLogEvent,
    type SyncPlan,
    type SyncPreviewSummary,
    type SyncResult,
    type SyncRunOptions,
    type SyncStateData,
    type SyncStateRecord,
    type VaultDavSettings
} from "../types";
import { util } from "../utilities";
import type { WebDavClient } from "../webdav/client";
import { DEFAULT_WEBDAV_TARGET_ID } from "../webdav/targets/registry";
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
    resolveMaxFileSizeBytes,
    resolveTransferConcurrency,
    type SyncTransferExecutors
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
    evaluateWalkPruningEligibility,
    type ParallelWalkResult,
    runParallelWalks,
    runSyncPreview,
    type SyncPreviewRuntime,
    type WalkPruningEligibility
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
    private readonly transferGate: TransferConcurrencyGate;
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
        const transferConcurrency: number = resolveTransferConcurrency(
            settings.maxConcurrency
        );
        this.transferGate = new TransferConcurrencyGate(transferConcurrency);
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
            transferConcurrency,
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
            stateStore: this.stateStore,
            transferConcurrency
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
            deleteLocalItem: deleteLocalItemDelegate,
            loadCustomIgnoreMatchers: loadCustomIgnoreMatchersDelegate,
            settings: this.settings,
            stateStore: this.stateStore,
            transferConcurrency,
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
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
        expectedLocalSize?: number,
        expectedLocalMtime?: number
    ): Promise<void> {
        if (
            expectedLocalSize !== undefined ||
            expectedLocalMtime !== undefined
        ) {
            return runDeleteLocalItem(
                this.localFsContext,
                path,
                isDirectory,
                fsPath,
                signal,
                customMatchers,
                expectedLocalSize,
                expectedLocalMtime
            );
        }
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

        const eligibility: WalkPruningEligibility =
            evaluateWalkPruningEligibility(
                this.client,
                stateData,
                customMatchers,
                this.configSyncOptions,
                this.settings.maxFileSizeMB,
                forceFullWalk
            );

        const walkResult: ParallelWalkResult = await runParallelWalks({
            client: this.client,
            configDir: this.configDir,
            configSyncOptions: this.configSyncOptions,
            customMatchers,
            shouldAttemptPruning: eligibility.shouldAttemptPruning,
            signal,
            stateRecords: stateData.records,
            walkLocal: (
                warnings?: SyncLogEvent[],
                walkSignal?: AbortSignal,
                matchers?: ReadonlyArray<CompiledIgnoreRule>,
                maxItems?: number
            ): Promise<LocalItem[]> =>
                this.walkLocal(warnings, walkSignal, matchers, maxItems)
        });
        util.throwIfAborted(signal);
        walkWarnings.push(
            ...walkResult.localWalkWarnings,
            ...walkResult.remoteWalkWarnings
        );

        let effectiveRecords: Record<string, SyncStateRecord> =
            stateData.records;
        let shouldPersistTarget: boolean = false;

        if (eligibility.currentTarget !== "") {
            if (
                handleRemoteTargetDrift(
                    this.stateStore,
                    eligibility.previousTarget,
                    eligibility.currentTarget,
                    walkWarnings,
                    eligibility.previousTargetId,
                    eligibility.currentTargetId
                )
            ) {
                effectiveRecords = {};
                shouldPersistTarget = true;
            } else if (eligibility.previousTarget === "") {
                this.stateStore.setRemoteTarget(eligibility.currentTarget);
                this.stateStore.setRemoteTargetId(eligibility.currentTargetId);
                shouldPersistTarget = true;
            }
        }

        const plan: SyncPlan = buildSyncPlan(
            walkResult.localItems,
            walkResult.remoteItems,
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
            walkResult.localItems,
            walkResult.remoteItems,
            walkWarnings,
            signal,
            customMatchers
        );
        if (result.aborted === true) {
            if (
                eligibility.currentTarget !== "" &&
                eligibility.previousTarget === ""
            ) {
                this.stateStore.setRemoteTarget("");
                this.stateStore.setRemoteTargetId(DEFAULT_WEBDAV_TARGET_ID);
            }
            return result;
        }

        let shouldSaveFinalState: boolean = shouldPersistTarget;
        if (eligibility.currentTarget !== "" && result.cancelled !== true) {
            const performedFullWalk: boolean =
                !eligibility.shouldAttemptPruning ||
                walkResult.fellBackToFullWalk;
            const previousCount: number | undefined =
                this.stateStore.getSyncsSinceFullWalk();
            const storedIgnoreSig: string =
                this.stateStore.getIgnoreRulesSignature();
            const storedMaxFileSizeMB: number =
                this.stateStore.getMaxFileSizeMB();
            if (performedFullWalk) {
                if (result.errors.length === 0) {
                    this.stateStore.setSyncsSinceFullWalk(0);
                    this.stateStore.setIgnoreRulesSignature(
                        eligibility.currentIgnoreSig
                    );
                    this.stateStore.setMaxFileSizeMB(
                        eligibility.currentMaxFileSizeMB
                    );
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
