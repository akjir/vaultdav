import { sanitizeSyncDirection } from "../settings_schema";
import {
    type CompiledIgnoreRule,
    type ConfigSyncOptions,
    type LocalItem,
    type MassDeletionSummary,
    type RemoteItem,
    type SyncAction,
    type SyncDirection,
    type SyncLogEvent,
    type SyncPlan,
    type SyncResult,
    type SyncRunSummary,
    type SyncStateRecord
} from "../types";
import { util } from "../utilities";
import { resolveClientCapabilities } from "../webdav/targets/registry";
import { bindPlanReservedConflictPaths } from "./conflicts";
import {
    addProtectedAncestors,
    addTaintedDirectoryChain,
    countTrackedFilesInStore,
    exceedsMaxFileSize,
    flushTaintedDirectoryEtags,
    isLocalModified,
    isMetadataEqual,
    isRemoteModified,
    isSignalAborted,
    resolveMaxFileSizeBytes
} from "./engine_helpers";
import { reconcileDirectoryEtags } from "./etag_pruner";
import { createEmptyRunSummary } from "./history";
import {
    buildPlanExecutionIndexes,
    executeDirCreationPhase,
    executeDirDeletionPhase,
    executeFileDeletionPhase,
    executeLocalRenamePhase,
    executeTransferPhase,
    type PlanExecutionIndexes,
    type PlanExecutorRuntime
} from "./plan_phases";
import { evaluateMassDeletionRisk } from "./planner";
import {
    checkUploadQuotaWarning,
    type QuotaWarningCheckResult
} from "./preview";
import type { SyncStateStore } from "./state";
import { addSafeNonNegativeInt } from "./storage";
import { enforceMassDeletionGuard } from "./transfers";

export type { PlanExecutorRuntime };

interface BucketedPlanActions {
    dirCreationsByDepth: Map<number, SyncAction[]>;
    dirDeletionsByDepth: Map<number, SyncAction[]>;
    fileDeletions: SyncAction[];
    localRenames: SyncAction[];
    stateDirty: boolean;
    transfers: SyncAction[];
}

export async function executePlan(
    runtime: PlanExecutorRuntime,
    plan: SyncPlan,
    localItems: ReadonlyArray<LocalItem>,
    remoteItems: ReadonlyArray<RemoteItem>,
    initialWarnings: ReadonlyArray<SyncLogEvent> = [],
    signal?: AbortSignal,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
): Promise<SyncResult> {
    const now: number =
        Number.isFinite(plan.timestamp) && plan.timestamp > 0 ? plan.timestamp : 0;
    const syncDirection: SyncDirection = sanitizeSyncDirection(
        runtime.settings.syncDirection
    );
    const effectivePlan: SyncPlan = normalizePlanForSyncDirection(plan, syncDirection);
    const indexes: PlanExecutionIndexes = buildPlanExecutionIndexes(
        effectivePlan,
        localItems,
        remoteItems,
        runtime.configDirLower,
        customMatchers,
        runtime.configSyncOptions
    );
    bindPlanReservedConflictPaths(
        indexes.existingPaths,
        indexes.planReservedConflictPaths
    );

    const summary: SyncRunSummary = createEmptyRunSummary();
    const events: SyncLogEvent[] = [];
    for (const warning of initialWarnings) {
        events.push({ ...warning });
        summary.warnings += 1;
    }
    if (Array.isArray(effectivePlan.warnings)) {
        for (const warning of effectivePlan.warnings) {
            events.push({ ...warning });
            summary.warnings += 1;
        }
    }
    const result: SyncResult = {
        conflictsResolved: 0,
        deletedLocal: 0,
        deletedRemote: 0,
        downloaded: 0,
        errors: [],
        events,
        renamedLocal: 0,
        summary,
        timestamp: now,
        uploaded: 0
    };

    if (isSignalAborted(signal)) {
        result.cancelled = true;
        return result;
    }

    if (hasPlannedFileDeletion(effectivePlan.actions)) {
        const totalTrackedFiles: number = countTrackedFilesInStore(
            runtime.stateStore,
            runtime.configDirLower,
            customMatchers,
            resolveMaxFileSizeBytes(runtime.settings.maxFileSizeMB),
            runtime.configSyncOptions
        );
        const massDeletionRisk: MassDeletionSummary | null = evaluateMassDeletionRisk(
            effectivePlan,
            totalTrackedFiles,
            runtime.settings,
            runtime.configDir,
            customMatchers,
            runtime.configSyncOptions
        );
        if (massDeletionRisk !== null) {
            const guardOutcome: "aborted" | "allow" | "cancelled" =
                await enforceMassDeletionGuard(
                    runtime.confirmMassDeletion,
                    massDeletionRisk,
                    result,
                    signal
                );
            if (guardOutcome !== "allow") {
                return result;
            }
        }
    }

    const protectedDeleteDirsLower: Set<string> = new Set<string>();
    const taintedDirsLower: Set<string> = new Set<string>();
    const flushedDirsLower: Set<string> = new Set<string>();
    const deletedRemotePathsLower: Set<string> = new Set<string>();
    const failedLocalRenameDestsLower: Set<string> = new Set<string>();

    const saveStateCheckpoint = async (): Promise<void> => {
        flushTaintedDirectoryEtags(
            runtime.stateStore,
            taintedDirsLower,
            flushedDirsLower
        );
        await runtime.stateStore.save();
    };

    const buckets: BucketedPlanActions = bucketAndPreparePlanActions(
        runtime,
        effectivePlan,
        indexes.localMap,
        indexes.remoteMap,
        protectedDeleteDirsLower,
        taintedDirsLower,
        now,
        customMatchers
    );
    if (buckets.stateDirty) {
        await saveStateCheckpoint();
    }

    let cancelled: boolean = isSignalAborted(signal);
    cancelled = await executeDirCreationPhase(
        runtime,
        buckets.dirCreationsByDepth,
        indexes,
        taintedDirsLower,
        result,
        now,
        saveStateCheckpoint,
        cancelled,
        signal,
        customMatchers
    );
    cancelled = await executeLocalRenamePhase(
        runtime,
        buckets.localRenames,
        buckets.transfers,
        indexes,
        protectedDeleteDirsLower,
        taintedDirsLower,
        result,
        now,
        saveStateCheckpoint,
        cancelled,
        signal,
        customMatchers,
        failedLocalRenameDestsLower
    );
    cancelled = await executeFileDeletionPhase(
        runtime,
        buckets.fileDeletions,
        indexes,
        protectedDeleteDirsLower,
        taintedDirsLower,
        deletedRemotePathsLower,
        result,
        saveStateCheckpoint,
        cancelled,
        signal,
        customMatchers
    );
    cancelled = await executeDirDeletionPhase(
        runtime,
        buckets.dirDeletionsByDepth,
        indexes,
        protectedDeleteDirsLower,
        taintedDirsLower,
        deletedRemotePathsLower,
        result,
        saveStateCheckpoint,
        cancelled,
        signal,
        customMatchers
    );
    if (!cancelled && !isSignalAborted(signal)) {
        const plannedUploadBytes: number = computePlannedUploadBytes(
            buckets.transfers,
            indexes.localMap,
            runtime.configDirLower,
            resolveMaxFileSizeBytes(runtime.settings.maxFileSizeMB),
            customMatchers,
            runtime.configSyncOptions
        );
        cancelled = await warnIfUploadExceedsQuota(
            runtime,
            plannedUploadBytes,
            result,
            signal
        );
    }
    cancelled = await executeTransferPhase(
        runtime,
        buckets.transfers,
        indexes,
        taintedDirsLower,
        result,
        now,
        saveStateCheckpoint,
        cancelled,
        signal,
        customMatchers,
        failedLocalRenameDestsLower
    );

    if (cancelled || isSignalAborted(signal)) {
        await saveStateCheckpoint();
        result.cancelled = true;
        return result;
    }

    if (resolveClientCapabilities(runtime.client).supportsRecursiveCollectionEtag) {
        await reconcileDirectoryEtags(
            runtime.stateStore,
            runtime.configDirLower,
            remoteItems,
            indexes.localLowerMap,
            deletedRemotePathsLower,
            taintedDirsLower,
            now,
            customMatchers,
            runtime.configSyncOptions
        );
    }

    return result;
}

function addActionToDepthMap(
    depthMap: Map<number, SyncAction[]>,
    action: SyncAction
): void {
    const depth: number = util.getPathDepth(action.path);
    const bucket: SyncAction[] | undefined = depthMap.get(depth);
    if (bucket !== undefined) {
        bucket.push(action);
    } else {
        depthMap.set(depth, [action]);
    }
}

function bucketAndPreparePlanActions(
    runtime: PlanExecutorRuntime,
    plan: SyncPlan,
    localMap: ReadonlyMap<string, LocalItem>,
    remoteMap: ReadonlyMap<string, RemoteItem>,
    protectedDeleteDirsLower: Set<string>,
    taintedDirsLower: Set<string>,
    now: number,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
): BucketedPlanActions {
    const dirCreationsByDepth: Map<number, SyncAction[]> = new Map<
        number,
        SyncAction[]
    >();
    const dirDeletionsByDepth: Map<number, SyncAction[]> = new Map<
        number,
        SyncAction[]
    >();
    const fileDeletions: SyncAction[] = [];
    const localRenames: SyncAction[] = [];
    const transfers: SyncAction[] = [];
    let stateDirty: boolean =
        runtime.stateStore.pruneExcludedRecords(
            customMatchers,
            runtime.configSyncOptions
        ) > 0;

    for (const action of plan.actions) {
        if (
            action.type === "create_local_dir" ||
            action.type === "create_remote_dir"
        ) {
            addActionToDepthMap(dirCreationsByDepth, action);
        } else if (
            action.type === "rename_local" &&
            !action.isDirectory &&
            typeof action.oldPath === "string" &&
            action.oldPath !== ""
        ) {
            localRenames.push(action);
        } else if (
            action.type === "delete_local" ||
            action.type === "delete_remote"
        ) {
            if (action.isDirectory) {
                addActionToDepthMap(dirDeletionsByDepth, action);
            } else {
                fileDeletions.push(action);
            }
        } else if (
            action.type === "upload" ||
            action.type === "download" ||
            action.type === "conflict"
        ) {
            transfers.push(action);
        }

        const normActionPath: string = util.normalizeVaultPath(action.path);
        if (
            normActionPath === "" ||
            util.isExcludedNormalizedPath(
                normActionPath,
                runtime.configDirLower,
                customMatchers,
                runtime.configSyncOptions
            )
        ) {
            continue;
        }
        if (
            action.type === "noop" ||
            action.type === "upload" ||
            action.type === "download" ||
            action.type === "conflict" ||
            action.type === "rename_local" ||
            action.type === "create_local_dir" ||
            action.type === "create_remote_dir"
        ) {
            addProtectedAncestors(protectedDeleteDirsLower, normActionPath);
        }
        if (action.type === "prune_state") {
            runtime.stateStore.removeRecord(normActionPath);
            addTaintedDirectoryChain(
                taintedDirsLower,
                normActionPath,
                action.isDirectory
            );
            stateDirty = true;
        } else if (action.type === "noop") {
            if (
                refreshNoopStateRecord(
                    runtime.stateStore,
                    normActionPath,
                    localMap.get(normActionPath),
                    remoteMap.get(normActionPath),
                    now
                )
            ) {
                stateDirty = true;
            }
        }
    }

    return {
        dirCreationsByDepth,
        dirDeletionsByDepth,
        fileDeletions,
        localRenames,
        stateDirty,
        transfers
    };
}

function computePlannedUploadBytes(
    transfers: ReadonlyArray<SyncAction>,
    localMap: ReadonlyMap<string, LocalItem>,
    configDirLower: string,
    maxFileSizeBytes: number,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
    configSyncOptions?: ConfigSyncOptions
): number {
    let totalBytes: number = 0;
    for (const action of transfers) {
        if (action.type !== "upload") {
            continue;
        }
        const normalizedPath: string = util.normalizeVaultPath(action.path);
        if (
            normalizedPath === "" ||
            util.isExcludedNormalizedPath(
                normalizedPath,
                configDirLower,
                customMatchers,
                configSyncOptions
            )
        ) {
            continue;
        }
        const localItem: LocalItem | undefined = localMap.get(normalizedPath);
        if (
            localItem === undefined ||
            localItem.isDirectory ||
            !Number.isFinite(localItem.size) ||
            localItem.size <= 0 ||
            exceedsMaxFileSize(localItem.size, maxFileSizeBytes)
        ) {
            continue;
        }
        totalBytes = addSafeNonNegativeInt(totalBytes, localItem.size);
    }
    return totalBytes;
}

function hasPlannedFileDeletion(actions: ReadonlyArray<SyncAction>): boolean {
    for (const action of actions) {
        if (
            !action.isDirectory &&
            (action.type === "delete_local" || action.type === "delete_remote")
        ) {
            return true;
        }
    }
    return false;
}

function normalizePlanForSyncDirection(
    plan: SyncPlan,
    syncDirection: SyncDirection
): SyncPlan {
    if (syncDirection === "bidirectional") {
        return plan;
    }
    const normalizedActions: SyncAction[] = [];
    for (const action of plan.actions) {
        if (syncDirection === "download_only") {
            if (action.type === "delete_remote") {
                continue;
            }
            if (
                action.type === "create_remote_dir" ||
                action.type === "upload"
            ) {
                normalizedActions.push({
                    depth: action.depth,
                    isDirectory: action.isDirectory,
                    path: action.path,
                    type: "noop"
                });
                continue;
            }
            normalizedActions.push(action);
            continue;
        }
        if (action.type === "delete_local") {
            continue;
        }
        if (
            action.type === "create_local_dir" ||
            action.type === "download" ||
            action.type === "rename_local"
        ) {
            normalizedActions.push({
                depth: action.depth,
                isDirectory: action.isDirectory,
                path: action.path,
                type: "noop"
            });
            continue;
        }
        if (action.type === "conflict") {
            normalizedActions.push({
                depth: action.depth,
                isDirectory: action.isDirectory,
                path: action.path,
                type: "upload"
            });
            continue;
        }
        normalizedActions.push(action);
    }
    return {
        ...plan,
        actions: normalizedActions
    };
}

function refreshNoopStateRecord(
    stateStore: SyncStateStore,
    normActionPath: string,
    local: LocalItem | undefined,
    remote: RemoteItem | undefined,
    now: number
): boolean {
    if (
        local === undefined ||
        remote === undefined ||
        local.isDirectory !== remote.isDirectory
    ) {
        return false;
    }
    const existing: SyncStateRecord | undefined =
        stateStore.getRecord(normActionPath);
    const isDir: boolean = local.isDirectory;
    if (!isDir) {
        const isSynchronized: boolean =
            existing === undefined
                ? isMetadataEqual(local, remote)
                : !isLocalModified(local, existing) &&
                  !isRemoteModified(remote, existing);
        if (!isSynchronized) {
            return false;
        }
    }
    const normalizedRemoteEtag: string = isDir
        ? ""
        : util.normalizeEtag(remote.etag);
    const normalizedRemoteFileId: string | undefined = isDir
        ? undefined
        : util.normalizeRemoteFileId(remote.remoteFileId);
    const hasAlignedCaseChange: boolean =
        existing !== undefined &&
        existing.path !== normActionPath &&
        util.normalizeVaultPath(local.path) === normActionPath &&
        util.normalizeVaultPath(remote.path) === normActionPath;
    const hasRemoteFileIdChange: boolean =
        !isDir &&
        normalizedRemoteFileId !== undefined &&
        normalizedRemoteFileId !== existing?.remoteFileId;
    const needsRefresh: boolean =
        existing === undefined ||
        existing.isDirectory !== isDir ||
        hasAlignedCaseChange ||
        hasRemoteFileIdChange ||
        (!isDir && existing.etag === "" && normalizedRemoteEtag !== "");
    if (!needsRefresh) {
        return false;
    }
    const persistedEtag: string = isDir
        ? ""
        : normalizedRemoteEtag || util.normalizeEtag(existing?.etag);
    const persistedRemoteFileId: string | undefined = isDir
        ? undefined
        : (normalizedRemoteFileId ??
          util.normalizeRemoteFileId(existing?.remoteFileId));
    stateStore.upsertRecord({
        etag: persistedEtag,
        isDirectory: isDir,
        lastSyncTime: now,
        localMtime: util.toSecondPrecision(local.mtime),
        path: normActionPath,
        ...(persistedRemoteFileId !== undefined
            ? { remoteFileId: persistedRemoteFileId }
            : {}),
        remoteMtime: util.toSecondPrecision(remote.mtime),
        size: isDir ? 0 : remote.size
    });
    return true;
}

async function warnIfUploadExceedsQuota(
    runtime: PlanExecutorRuntime,
    plannedUploadBytes: number,
    result: SyncResult,
    signal?: AbortSignal
): Promise<boolean> {
    const quotaCheck: QuotaWarningCheckResult = await checkUploadQuotaWarning(
        runtime.client,
        plannedUploadBytes,
        "Pre-upload",
        signal
    );
    if (quotaCheck.cancelled) {
        return true;
    }
    if (quotaCheck.warning !== null) {
        result.events.push(quotaCheck.warning);
        result.summary.warnings += 1;
    }
    return false;
}
