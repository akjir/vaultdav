import { log } from "../log";
import { sanitizeSyncDirection } from "../settings_schema";
import {
    type CompiledIgnoreRule,
    type ConfigSyncOptions,
    isSyncCancelledError,
    type LocalItem,
    type MassDeletionSummary,
    type RemoteItem,
    type RemoteQuotaInfo,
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
    countTrackedFilesInStore,
    exceedsMaxFileSize,
    flushTaintedDirectoryEtags,
    isLocalModified,
    isMetadataEqual,
    isRemoteModified,
    isSignalAborted,
    resolveLocalFsPath,
    resolveMaxFileSizeBytes
} from "./engine_helpers";
import { reconcileDirectoryEtags } from "./etag_pruner";
import { createEmptyRunSummary } from "./history";
import {
    executeDirCreationPhase,
    executeDirDeletionPhase,
    executeFileDeletionPhase,
    executeLocalRenamePhase,
    executeTransferPhase,
    type PlanExecutionIndexes,
    type PlanExecutorRuntime
} from "./plan_phases";
import { evaluateMassDeletionRisk } from "./planner";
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
        Number.isFinite(plan.timestamp) && plan.timestamp > 0
            ? plan.timestamp
            : 0;
    const syncDirection: SyncDirection = sanitizeSyncDirection(
        runtime.settings.syncDirection
    );
    const effectivePlan: SyncPlan = normalizePlanForSyncDirection(
        plan,
        syncDirection
    );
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

    const totalTrackedFiles: number = countTrackedFilesInStore(
        runtime.stateStore,
        runtime.configDirLower,
        customMatchers,
        resolveMaxFileSizeBytes(runtime.settings.maxFileSizeMB),
        runtime.configSyncOptions
    );
    const massDeletionRisk: MassDeletionSummary | null =
        evaluateMassDeletionRisk(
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

    const protectedDeleteDirsLower: Set<string> = new Set<string>();
    const taintedDirsLower: Set<string> = new Set<string>();
    const deletedRemotePathsLower: Set<string> = new Set<string>();

    const saveStateCheckpoint = async (): Promise<void> => {
        flushTaintedDirectoryEtags(runtime.stateStore, taintedDirsLower);
        await runtime.stateStore.save();
    };

    const buckets: BucketedPlanActions = bucketAndPreparePlanActions(
        runtime,
        effectivePlan,
        indexes.localMap,
        indexes.remoteMap,
        protectedDeleteDirsLower,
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
        customMatchers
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
        customMatchers
    );

    if (cancelled || isSignalAborted(signal)) {
        await saveStateCheckpoint();
        result.cancelled = true;
        return result;
    }

    if (
        resolveClientCapabilities(runtime.client)
            .supportsRecursiveCollectionEtag
    ) {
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

function buildPlanExecutionIndexes(
    plan: SyncPlan,
    localItems: ReadonlyArray<LocalItem>,
    remoteItems: ReadonlyArray<RemoteItem>,
    configDirLower: string,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
    configSyncOptions?: ConfigSyncOptions
): PlanExecutionIndexes {
    const localMap: Map<string, LocalItem> = new Map<string, LocalItem>();
    const localLowerMap: Map<string, LocalItem> = new Map<string, LocalItem>();
    const localDirFsPathByLower: Map<string, string> = new Map<
        string,
        string
    >();
    for (const item of localItems) {
        const norm: string = util.normalizeVaultPath(item.path);
        if (norm === "") {
            continue;
        }
        localMap.set(norm, item);
        const lower: string = norm.toLowerCase();
        if (!localLowerMap.has(lower)) {
            localLowerMap.set(lower, item);
        }
        const itemFsPath: string = resolveLocalFsPath(norm, item);
        const normLevels: string[] = util.getNormalizedFolderLevels(
            norm,
            item.isDirectory
        );
        const fsParts: string[] = itemFsPath.split("/");
        const useFsParts: boolean =
            !itemFsPath.includes("\\") &&
            fsParts.length === util.countNormalizedPathDepth(norm);
        for (let i: number = 0; i < normLevels.length; i += 1) {
            const normFolder: string | undefined = normLevels[i];
            if (normFolder === undefined) {
                continue;
            }
            const lowerFolder: string = normFolder.toLowerCase();
            if (!localDirFsPathByLower.has(lowerFolder)) {
                localDirFsPathByLower.set(
                    lowerFolder,
                    useFsParts ? fsParts.slice(0, i + 1).join("/") : normFolder
                );
            }
        }
    }

    const remoteMap: Map<string, RemoteItem> = new Map<string, RemoteItem>();
    const remoteLowerMap: Map<string, RemoteItem> = new Map<
        string,
        RemoteItem
    >();
    const remoteDirCasingByLower: Map<string, string> = new Map<
        string,
        string
    >();
    for (const item of remoteItems) {
        const norm: string = util.normalizeVaultPath(item.path);
        if (norm === "") {
            continue;
        }
        remoteMap.set(norm, item);
        const lower: string = norm.toLowerCase();
        if (!remoteLowerMap.has(lower)) {
            remoteLowerMap.set(lower, item);
        }
        for (const folderLevel of util.getNormalizedFolderLevels(
            norm,
            item.isDirectory
        )) {
            const lowerFolder: string = folderLevel.toLowerCase();
            if (!remoteDirCasingByLower.has(lowerFolder)) {
                remoteDirCasingByLower.set(lowerFolder, folderLevel);
            }
        }
    }

    for (const action of plan.actions) {
        const normActionPath: string = util.normalizeVaultPath(action.path);
        if (normActionPath === "") {
            continue;
        }
        const lowerActionPath: string = normActionPath.toLowerCase();
        if (!localMap.has(normActionPath)) {
            const matchedLocal: LocalItem | undefined =
                localLowerMap.get(lowerActionPath);
            if (matchedLocal !== undefined) {
                localMap.set(normActionPath, matchedLocal);
            }
        }
        if (!remoteMap.has(normActionPath)) {
            const matchedRemote: RemoteItem | undefined =
                remoteLowerMap.get(lowerActionPath);
            if (matchedRemote !== undefined) {
                remoteMap.set(normActionPath, matchedRemote);
            }
        }
        if (
            action.type !== "rename_local" ||
            typeof action.oldPath !== "string" ||
            action.oldPath === ""
        ) {
            continue;
        }
        const normOldPath: string = util.normalizeVaultPath(action.oldPath);
        if (normOldPath !== "" && !localMap.has(normOldPath)) {
            const matchedOldLocal: LocalItem | undefined = localLowerMap.get(
                normOldPath.toLowerCase()
            );
            if (matchedOldLocal !== undefined) {
                localMap.set(normOldPath, matchedOldLocal);
            }
        }
    }

    const planReservedConflictPaths: Set<string> = new Set<string>();
    const existingPaths: Set<string> = new Set<string>([
        ...localMap.keys(),
        ...remoteMap.keys()
    ]);
    const existingPathsLower: Set<string> = new Set<string>();
    for (const existingPath of existingPaths) {
        existingPathsLower.add(existingPath.toLowerCase());
    }
    for (const action of plan.actions) {
        if (action.conflictCopyPath === undefined) {
            continue;
        }
        const normalizedConflict: string = util.normalizeVaultPath(
            action.conflictCopyPath
        );
        const lowerConflict: string = normalizedConflict.toLowerCase();
        if (
            normalizedConflict !== "" &&
            !util.isExcludedNormalizedPath(
                normalizedConflict,
                configDirLower,
                customMatchers,
                configSyncOptions
            ) &&
            !existingPathsLower.has(lowerConflict)
        ) {
            existingPaths.add(normalizedConflict);
            existingPathsLower.add(lowerConflict);
            planReservedConflictPaths.add(normalizedConflict);
        }
    }

    return {
        existingPaths,
        existingPathsLower,
        localDirFsPathByLower,
        localLowerMap,
        localMap,
        planReservedConflictPaths,
        remoteDirCasingByLower,
        remoteMap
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
    const persistedRemoteFileId: string | undefined = isDir
        ? undefined
        : (normalizedRemoteFileId ??
          util.normalizeRemoteFileId(existing?.remoteFileId));
    stateStore.upsertRecord({
        etag: normalizedRemoteEtag,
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
    if (
        plannedUploadBytes <= 0 ||
        !resolveClientCapabilities(runtime.client).supportsQuota ||
        typeof runtime.client.getQuota !== "function"
    ) {
        return false;
    }
    let quota: RemoteQuotaInfo | null = null;
    try {
        quota = await runtime.client.getQuota(signal);
    } catch (err: unknown) {
        if (isSyncCancelledError(err) || isSignalAborted(signal)) {
            return true;
        }
        log.debug("Pre-upload quota check failed:", err);
        return false;
    }
    if (isSignalAborted(signal)) {
        return true;
    }
    if (
        quota !== null &&
        quota.availableBytes !== null &&
        Number.isFinite(quota.availableBytes) &&
        quota.availableBytes >= 0 &&
        plannedUploadBytes > quota.availableBytes
    ) {
        const message: string = `Planned upload size exceeds reported Nextcloud available quota (${util.formatByteSize(plannedUploadBytes)} planned, ${util.formatByteSize(quota.availableBytes)} available).`;
        log.warn(message);
        result.events.push({ kind: "warning", message });
        result.summary.warnings += 1;
    }
    return false;
}
