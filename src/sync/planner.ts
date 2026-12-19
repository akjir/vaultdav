import { log } from "../log";
import type {
    CompiledIgnoreRule,
    LocalItem,
    MassDeletionSummary,
    RemoteItem,
    SkippedPathWarningTracker,
    SyncAction,
    SyncLogEvent,
    SyncPlan,
    SyncStateRecord,
    VaultDavSettings
} from "../types";
import { util } from "../utilities";
import {
    appendBoundedWarning,
    appendOversizedSummaryWarning,
    exceedsMassDeletionThresholds,
    getOversizedFileSize,
    isLocalModified,
    isMetadataEqual,
    isRemoteModified,
    normalizeConfigDirLower,
    recordOversizedFileWarning
} from "./engine_helpers";

interface PlanIndexState {
    allPathsSet: Set<string>;
    canonicalPathByLower: Map<string, string>;
    configDirLower: string;
    conflictWarningTracker: SkippedPathWarningTracker;
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>;
    directoryPaths: Set<string>;
    localLowerMap: Map<string, string>;
    localMap: Map<string, LocalItem>;
    remoteLowerMap: Map<string, string>;
    remoteMap: Map<string, RemoteItem>;
    stateMap: Map<string, SyncStateRecord>;
    warnings: SyncLogEvent[];
}

export function buildSyncPlan(
    localItems: ReadonlyArray<LocalItem>,
    remoteItems: ReadonlyArray<RemoteItem>,
    stateRecords: Readonly<Record<string, SyncStateRecord>>,
    timestamp: number = Date.now(),
    configDir: string = "",
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
    maxFileSizeBytes: number = 0
): SyncPlan {
    const safeTimestamp: number =
        Number.isFinite(timestamp) && timestamp > 0 ? timestamp : 0;
    const configDirLower: string = normalizeConfigDirLower(configDir);
    if (configDir !== "" && configDirLower === "") {
        return {
            actions: [],
            timestamp: safeTimestamp,
            warnings: []
        };
    }
    const effectiveMaxFileSizeBytes: number =
        Number.isFinite(maxFileSizeBytes) && maxFileSizeBytes > 0
            ? Math.floor(maxFileSizeBytes)
            : 0;
    const state: PlanIndexState = {
        allPathsSet: new Set<string>(),
        canonicalPathByLower: new Map<string, string>(),
        configDirLower,
        conflictWarningTracker: util.createSkippedPathWarningTracker(),
        customMatchers,
        directoryPaths: new Set<string>(),
        localLowerMap: new Map<string, string>(),
        localMap: new Map<string, LocalItem>(),
        remoteLowerMap: new Map<string, string>(),
        remoteMap: new Map<string, RemoteItem>(),
        stateMap: new Map<string, SyncStateRecord>(),
        warnings: []
    };

    indexLocalItemsForPlan(localItems, state);
    indexRemoteItemsForPlan(remoteItems, state);
    indexStateRecordsForPlan(stateRecords, state);

    const depthByPath: Map<string, number> = new Map<string, number>();
    for (const candidatePath of state.allPathsSet) {
        depthByPath.set(
            candidatePath,
            util.countNormalizedPathDepth(candidatePath)
        );
    }

    const sortedPaths: string[] = Array.from(state.allPathsSet).sort(
        (a: string, b: string): number => {
            const depthDiff: number =
                (depthByPath.get(b) ?? 0) - (depthByPath.get(a) ?? 0);
            if (depthDiff !== 0) {
                return depthDiff;
            }
            const lenDiff: number = b.length - a.length;
            if (lenDiff !== 0) {
                return lenDiff;
            }
            return a < b ? 1 : a > b ? -1 : 0;
        }
    );

    const { typeConflictLower, typeConflictPaths } = collectTypeConflictPaths(
        state.allPathsSet,
        state.localMap,
        state.remoteMap,
        state.directoryPaths
    );
    const keptFolders: Set<string> = new Set<string>();
    const sizeProtectedLocalDirs: Set<string> = new Set<string>();
    const sizeProtectedRemoteDirs: Set<string> = new Set<string>();
    const oversizedTracker: SkippedPathWarningTracker =
        util.createSkippedPathWarningTracker();
    let existingPaths: Set<string> | null = null;
    let existingPathsLower: Set<string> | null = null;
    const actions: SyncAction[] = [];

    const reserveConflictPath = (conflictTargetPath: string): string => {
        if (existingPaths === null || existingPathsLower === null) {
            existingPaths = new Set<string>(state.allPathsSet);
            existingPathsLower = new Set<string>();
            for (const candidatePath of state.allPathsSet) {
                existingPathsLower.add(candidatePath.toLowerCase());
            }
        }
        const conflictCopyPath: string = util.getConflictPath(
            conflictTargetPath,
            safeTimestamp,
            existingPaths,
            existingPathsLower
        );
        existingPaths.add(conflictCopyPath);
        existingPathsLower.add(conflictCopyPath.toLowerCase());
        return conflictCopyPath;
    };

    for (const path of sortedPaths) {
        const local: LocalItem | undefined = state.localMap.get(path);
        const remote: RemoteItem | undefined = state.remoteMap.get(path);
        const stateRec: SyncStateRecord | undefined = state.stateMap.get(path);
        const depth: number =
            depthByPath.get(path) ?? util.countNormalizedPathDepth(path);

        if (hasTypeConflictAncestor(path, typeConflictLower)) {
            markParentKept(path, state.canonicalPathByLower, keptFolders);
            actions.push({
                depth,
                isDirectory:
                    state.directoryPaths.has(path) ||
                    Boolean(local?.isDirectory) ||
                    Boolean(remote?.isDirectory) ||
                    (local === undefined &&
                        remote === undefined &&
                        Boolean(stateRec?.isDirectory)),
                path,
                type: "noop"
            });
            continue;
        }

        if (typeConflictPaths.has(path)) {
            const isDir: boolean = Boolean(
                local?.isDirectory || remote?.isDirectory
            );
            appendBoundedWarning(
                state.conflictWarningTracker,
                state.warnings,
                isDir,
                `Skipping path with file/directory type conflict: ${path}`,
                path
            );
            markParentKept(path, state.canonicalPathByLower, keptFolders);
            actions.push({
                depth,
                isDirectory: isDir,
                path,
                type: "noop"
            });
            continue;
        }

        const isDirectory: boolean =
            state.directoryPaths.has(path) ||
            Boolean(local?.isDirectory) ||
            Boolean(remote?.isDirectory) ||
            (local === undefined &&
                remote === undefined &&
                Boolean(stateRec?.isDirectory));

        if (isDirectory) {
            planDirectoryAction(
                path,
                depth,
                local,
                remote,
                stateRec,
                state.canonicalPathByLower,
                keptFolders,
                sizeProtectedLocalDirs,
                sizeProtectedRemoteDirs,
                actions
            );
            continue;
        }

        planFileAction(
            path,
            depth,
            local,
            remote,
            stateRec,
            effectiveMaxFileSizeBytes,
            state.canonicalPathByLower,
            keptFolders,
            sizeProtectedLocalDirs,
            sizeProtectedRemoteDirs,
            oversizedTracker,
            state.warnings,
            reserveConflictPath,
            actions
        );
    }

    const finalActions: SyncAction[] = applyRemoteFileRenameMatches(
        actions,
        state
    );

    appendOversizedSummaryWarning(oversizedTracker, state.warnings);
    if (state.conflictWarningTracker.omitted > 0) {
        const summaryMsg: string = `Skipped ${state.conflictWarningTracker.omitted} additional path collision or conflict warning(s).`;
        log.warn(summaryMsg);
        state.warnings.push({
            kind: "warning",
            message: summaryMsg
        });
    }

    return {
        actions: finalActions,
        timestamp: safeTimestamp,
        warnings: state.warnings
    };
}

export function evaluateMassDeletionRisk(
    plan: SyncPlan,
    totalTrackedFiles: number,
    settings: Pick<
        VaultDavSettings,
        "massDeleteFileThreshold" | "massDeletePercentThreshold"
    >,
    configDir: string = "",
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
): MassDeletionSummary | null {
    const configDirLower: string = normalizeConfigDirLower(configDir);
    if (configDir !== "" && configDirLower === "") {
        throw new Error(`Invalid Obsidian configDir: ${configDir}`);
    }
    const safeTrackedFiles: number =
        Number.isFinite(totalTrackedFiles) && totalTrackedFiles > 0
            ? Math.floor(totalTrackedFiles)
            : 0;

    let deleteLocalCount: number = 0;
    let deleteRemoteCount: number = 0;
    const affectedPaths: string[] = [];
    const seenLower: Set<string> = new Set<string>();

    for (const action of plan.actions) {
        if (
            action.isDirectory === true ||
            (action.type !== "delete_local" && action.type !== "delete_remote")
        ) {
            continue;
        }
        const normalizedPath: string = util.normalizeVaultPath(action.path);
        if (
            normalizedPath === "" ||
            util.isExcludedNormalizedPath(
                normalizedPath,
                configDirLower,
                customMatchers
            )
        ) {
            continue;
        }
        const lowerPath: string = normalizedPath.toLowerCase();
        if (seenLower.has(lowerPath)) {
            continue;
        }
        seenLower.add(lowerPath);
        if (action.type === "delete_local") {
            deleteLocalCount += 1;
        } else {
            deleteRemoteCount += 1;
        }
        affectedPaths.push(normalizedPath);
    }

    const totalDeletions: number = deleteLocalCount + deleteRemoteCount;
    if (totalDeletions === 0) {
        return null;
    }
    const deletionPercentage: number =
        safeTrackedFiles > 0 ? (totalDeletions * 100) / safeTrackedFiles : 0;
    if (
        !exceedsMassDeletionThresholds(
            totalDeletions,
            safeTrackedFiles,
            settings
        )
    ) {
        return null;
    }

    affectedPaths.sort((a: string, b: string): number =>
        a < b ? -1 : a > b ? 1 : 0
    );
    return {
        affectedPaths,
        deleteLocalCount,
        deleteRemoteCount,
        deletionPercentage,
        totalDeletions,
        totalTrackedFiles: safeTrackedFiles
    };
}

function addAncestorsToPlanSets(
    canonical: string,
    allPathsSet: Set<string>,
    directoryPaths: Set<string>
): void {
    let ancestor: string = util.getParentPathNormalized(canonical);
    while (ancestor !== "") {
        if (directoryPaths.has(ancestor)) {
            return;
        }
        allPathsSet.add(ancestor);
        directoryPaths.add(ancestor);
        ancestor = util.getParentPathNormalized(ancestor);
    }
}

function applyRemoteFileRenameMatches(
    actions: SyncAction[],
    state: PlanIndexState
): SyncAction[] {
    if (actions.length < 2) {
        return actions;
    }
    const stateIdCounts: Map<string, number> = countStateRemoteFileIds(
        state.stateMap
    );
    if (stateIdCounts.size === 0) {
        return actions;
    }
    const remoteIdCounts: Map<string, number> = countRemoteItemFileIds(
        state.remoteMap
    );
    if (remoteIdCounts.size === 0) {
        return actions;
    }

    const deleteIndexById: Map<string, number> = new Map<string, number>();
    const downloadIndexById: Map<string, number> = new Map<string, number>();
    for (let i: number = 0; i < actions.length; i += 1) {
        const action: SyncAction | undefined = actions[i];
        if (action === undefined || action.isDirectory) {
            continue;
        }
        if (action.type === "delete_local") {
            const local: LocalItem | undefined = state.localMap.get(action.path);
            const stateRec: SyncStateRecord | undefined = state.stateMap.get(
                action.path
            );
            if (
                local === undefined ||
                local.isDirectory ||
                stateRec === undefined ||
                stateRec.isDirectory ||
                isLocalModified(local, stateRec)
            ) {
                continue;
            }
            const stateId: string | undefined = util.normalizeRemoteFileId(
                stateRec.remoteFileId
            );
            if (
                stateId !== undefined &&
                stateIdCounts.get(stateId) === 1 &&
                remoteIdCounts.get(stateId) === 1
            ) {
                deleteIndexById.set(stateId, i);
            }
        } else if (action.type === "download") {
            const remote: RemoteItem | undefined = state.remoteMap.get(
                action.path
            );
            if (
                remote === undefined ||
                remote.isDirectory ||
                state.localLowerMap.has(action.path.toLowerCase()) ||
                state.directoryPaths.has(action.path)
            ) {
                continue;
            }
            const remoteId: string | undefined = util.normalizeRemoteFileId(
                remote.remoteFileId
            );
            if (
                remoteId !== undefined &&
                stateIdCounts.get(remoteId) === 1 &&
                remoteIdCounts.get(remoteId) === 1
            ) {
                downloadIndexById.set(remoteId, i);
            }
        }
    }
    if (deleteIndexById.size === 0 || downloadIndexById.size === 0) {
        return actions;
    }

    const removedIndices: Set<number> = new Set<number>();
    const renameByDownloadIndex: Map<
        number,
        { keepDownload: boolean; renameAction: SyncAction }
    > = new Map<number, { keepDownload: boolean; renameAction: SyncAction }>();
    for (const [fileId, deleteIndex] of deleteIndexById.entries()) {
        const downloadIndex: number | undefined = downloadIndexById.get(fileId);
        if (downloadIndex === undefined) {
            continue;
        }
        const deleteAction: SyncAction | undefined = actions[deleteIndex];
        const downloadAction: SyncAction | undefined = actions[downloadIndex];
        if (
            deleteAction === undefined ||
            downloadAction === undefined ||
            deleteAction.path.toLowerCase() ===
                downloadAction.path.toLowerCase()
        ) {
            continue;
        }
        const stateRec: SyncStateRecord | undefined = state.stateMap.get(
            deleteAction.path
        );
        const remote: RemoteItem | undefined = state.remoteMap.get(
            downloadAction.path
        );
        if (stateRec === undefined || remote === undefined) {
            continue;
        }
        removedIndices.add(deleteIndex);
        renameByDownloadIndex.set(downloadIndex, {
            keepDownload: isRemoteModified(remote, stateRec),
            renameAction: {
                depth: downloadAction.depth,
                isDirectory: false,
                oldPath: deleteAction.path,
                path: downloadAction.path,
                type: "rename_local"
            }
        });
    }
    if (removedIndices.size === 0) {
        return actions;
    }

    const rewritten: SyncAction[] = [];
    for (let i: number = 0; i < actions.length; i += 1) {
        if (removedIndices.has(i)) {
            continue;
        }
        const action: SyncAction | undefined = actions[i];
        if (action === undefined) {
            continue;
        }
        const matched:
            | { keepDownload: boolean; renameAction: SyncAction }
            | undefined = renameByDownloadIndex.get(i);
        if (matched !== undefined) {
            rewritten.push(matched.renameAction);
            if (matched.keepDownload) {
                rewritten.push(action);
            }
            continue;
        }
        rewritten.push(action);
    }
    return rewritten;
}

function collectTypeConflictPaths(
    allPathsSet: ReadonlySet<string>,
    localMap: ReadonlyMap<string, LocalItem>,
    remoteMap: ReadonlyMap<string, RemoteItem>,
    directoryPaths: ReadonlySet<string>
): {
    typeConflictLower: Set<string>;
    typeConflictPaths: Set<string>;
} {
    const typeConflictPaths: Set<string> = new Set<string>();
    const typeConflictLower: Set<string> = new Set<string>();
    for (const candidatePath of allPathsSet) {
        const localItem: LocalItem | undefined = localMap.get(candidatePath);
        const remoteItem: RemoteItem | undefined = remoteMap.get(candidatePath);
        if (
            (localItem !== undefined &&
                remoteItem !== undefined &&
                localItem.isDirectory !== remoteItem.isDirectory) ||
            (localItem !== undefined &&
                !localItem.isDirectory &&
                directoryPaths.has(candidatePath)) ||
            (remoteItem !== undefined &&
                !remoteItem.isDirectory &&
                directoryPaths.has(candidatePath))
        ) {
            typeConflictPaths.add(candidatePath);
            typeConflictLower.add(candidatePath.toLowerCase());
        }
    }
    return { typeConflictLower, typeConflictPaths };
}

function countRemoteItemFileIds(
    remoteMap: ReadonlyMap<string, RemoteItem>
): Map<string, number> {
    const counts: Map<string, number> = new Map<string, number>();
    for (const item of remoteMap.values()) {
        const id: string | undefined = util.normalizeRemoteFileId(
            item.remoteFileId
        );
        if (id !== undefined) {
            counts.set(id, (counts.get(id) ?? 0) + 1);
        }
    }
    return counts;
}

function countStateRemoteFileIds(
    stateMap: ReadonlyMap<string, SyncStateRecord>
): Map<string, number> {
    const counts: Map<string, number> = new Map<string, number>();
    for (const rec of stateMap.values()) {
        const id: string | undefined = util.normalizeRemoteFileId(
            rec.remoteFileId
        );
        if (id !== undefined) {
            counts.set(id, (counts.get(id) ?? 0) + 1);
        }
    }
    return counts;
}

function hasTypeConflictAncestor(
    candidatePath: string,
    typeConflictLower: ReadonlySet<string>
): boolean {
    if (typeConflictLower.size === 0) {
        return false;
    }
    let parent: string = util.getParentPathNormalized(candidatePath);
    while (parent !== "") {
        if (typeConflictLower.has(parent.toLowerCase())) {
            return true;
        }
        parent = util.getParentPathNormalized(parent);
    }
    return false;
}

function indexLocalItemsForPlan(
    localItems: ReadonlyArray<LocalItem>,
    state: PlanIndexState
): void {
    for (const item of localItems) {
        const norm: string = util.normalizeVaultPath(item.path);
        if (
            norm === "" ||
            util.isExcludedNormalizedPath(
                norm,
                state.configDirLower,
                state.customMatchers
            )
        ) {
            continue;
        }
        const lowerNorm: string = norm.toLowerCase();
        const existingLocalPath: string | undefined =
            state.localLowerMap.get(lowerNorm);
        if (existingLocalPath !== undefined) {
            if (existingLocalPath !== norm) {
                appendBoundedWarning(
                    state.conflictWarningTracker,
                    state.warnings,
                    item.isDirectory,
                    `Skipping case-colliding local path: ${norm} (collides with ${existingLocalPath})`,
                    norm
                );
            }
            continue;
        }
        state.localLowerMap.set(lowerNorm, norm);
        const canonical: string = resolveCanonicalPath(
            norm,
            state.canonicalPathByLower,
            lowerNorm
        );
        state.localMap.set(
            canonical,
            item.path === norm ? item : { ...item, path: norm }
        );
        state.allPathsSet.add(canonical);
        if (item.isDirectory) {
            state.directoryPaths.add(canonical);
        }
        addAncestorsToPlanSets(
            canonical,
            state.allPathsSet,
            state.directoryPaths
        );
    }
}

function indexRemoteItemsForPlan(
    remoteItems: ReadonlyArray<RemoteItem>,
    state: PlanIndexState
): void {
    for (const item of remoteItems) {
        const norm: string = util.normalizeVaultPath(item.path);
        if (
            norm === "" ||
            util.isExcludedNormalizedPath(
                norm,
                state.configDirLower,
                state.customMatchers
            )
        ) {
            continue;
        }
        const lowerNorm: string = norm.toLowerCase();
        const existingRemotePath: string | undefined =
            state.remoteLowerMap.get(lowerNorm);
        if (existingRemotePath !== undefined) {
            if (existingRemotePath !== norm) {
                appendBoundedWarning(
                    state.conflictWarningTracker,
                    state.warnings,
                    item.isDirectory,
                    `Skipping case-colliding remote path: ${norm} (collides with ${existingRemotePath})`,
                    norm
                );
            }
            continue;
        }
        state.remoteLowerMap.set(lowerNorm, norm);
        const existingCanonical: string | undefined =
            state.canonicalPathByLower.get(lowerNorm);
        if (existingCanonical !== undefined && existingCanonical !== norm) {
            appendBoundedWarning(
                state.conflictWarningTracker,
                state.warnings,
                item.isDirectory,
                `Case mismatch detected between local "${existingCanonical}" and remote "${norm}"`,
                existingCanonical
            );
        }
        const canonical: string = resolveCanonicalPath(
            norm,
            state.canonicalPathByLower,
            lowerNorm
        );
        state.remoteMap.set(
            canonical,
            item.path === norm ? item : { ...item, path: norm }
        );
        state.allPathsSet.add(canonical);
        if (item.isDirectory) {
            state.directoryPaths.add(canonical);
        }
        addAncestorsToPlanSets(
            canonical,
            state.allPathsSet,
            state.directoryPaths
        );
    }
}

function indexStateRecordsForPlan(
    stateRecords: Readonly<Record<string, SyncStateRecord>>,
    state: PlanIndexState
): void {
    for (const [rawKey, record] of Object.entries(stateRecords)) {
        if (typeof record !== "object" || record === null) {
            continue;
        }
        const norm: string = util.normalizeVaultPath(rawKey);
        if (
            norm === "" ||
            util.isExcludedNormalizedPath(
                norm,
                state.configDirLower,
                state.customMatchers
            )
        ) {
            continue;
        }
        const canonical: string = resolveCanonicalPath(
            norm,
            state.canonicalPathByLower,
            norm.toLowerCase()
        );
        state.stateMap.set(
            canonical,
            record.path === canonical ? record : { ...record, path: canonical }
        );
        state.allPathsSet.add(canonical);
    }
}

function markParentKept(
    path: string,
    canonicalPathByLower: ReadonlyMap<string, string>,
    keptFolders: Set<string>
): void {
    const parent: string = util.getParentPathNormalized(path);
    if (parent !== "") {
        const canonicalParent: string =
            canonicalPathByLower.get(parent.toLowerCase()) ?? parent;
        keptFolders.add(canonicalParent);
    }
}

function markSizeProtectedAncestors(
    targetPath: string,
    canonicalPathByLower: ReadonlyMap<string, string>,
    protectedDirs: Set<string>
): void {
    let parent: string = util.getParentPathNormalized(targetPath);
    while (parent !== "") {
        const canonicalParent: string =
            canonicalPathByLower.get(parent.toLowerCase()) ?? parent;
        if (protectedDirs.has(canonicalParent)) {
            return;
        }
        protectedDirs.add(canonicalParent);
        parent = util.getParentPathNormalized(canonicalParent);
    }
}

function planDirectoryAction(
    path: string,
    depth: number,
    local: LocalItem | undefined,
    remote: RemoteItem | undefined,
    stateRec: SyncStateRecord | undefined,
    canonicalPathByLower: ReadonlyMap<string, string>,
    keptFolders: Set<string>,
    sizeProtectedLocalDirs: ReadonlySet<string>,
    sizeProtectedRemoteDirs: ReadonlySet<string>,
    actions: SyncAction[]
): void {
    if (keptFolders.has(path)) {
        markParentKept(path, canonicalPathByLower, keptFolders);
        if (local !== undefined && remote !== undefined) {
            actions.push({ depth, isDirectory: true, path, type: "noop" });
        } else if (local !== undefined && remote === undefined) {
            actions.push({
                depth,
                isDirectory: true,
                path,
                type: "create_remote_dir"
            });
        } else if (local === undefined && remote !== undefined) {
            actions.push({
                depth,
                isDirectory: true,
                path,
                type: "create_local_dir"
            });
        } else {
            actions.push(
                { depth, isDirectory: true, path, type: "create_local_dir" },
                { depth, isDirectory: true, path, type: "create_remote_dir" }
            );
        }
        return;
    }
    if (local !== undefined && remote !== undefined) {
        markParentKept(path, canonicalPathByLower, keptFolders);
        actions.push({ depth, isDirectory: true, path, type: "noop" });
        return;
    }
    if (local !== undefined && remote === undefined) {
        if (sizeProtectedLocalDirs.has(path)) {
            actions.push({ depth, isDirectory: true, path, type: "noop" });
        } else if (stateRec === undefined || !stateRec.isDirectory) {
            markParentKept(path, canonicalPathByLower, keptFolders);
            actions.push({
                depth,
                isDirectory: true,
                path,
                type: "create_remote_dir"
            });
        } else {
            actions.push({
                depth,
                isDirectory: true,
                path,
                type: "delete_local"
            });
        }
        return;
    }
    if (local === undefined && remote !== undefined) {
        if (sizeProtectedRemoteDirs.has(path)) {
            actions.push({ depth, isDirectory: true, path, type: "noop" });
        } else if (stateRec === undefined || !stateRec.isDirectory) {
            markParentKept(path, canonicalPathByLower, keptFolders);
            actions.push({
                depth,
                isDirectory: true,
                path,
                type: "create_local_dir"
            });
        } else {
            actions.push({
                depth,
                isDirectory: true,
                path,
                type: "delete_remote"
            });
        }
        return;
    }
    if (stateRec !== undefined) {
        actions.push({ depth, isDirectory: true, path, type: "prune_state" });
    }
}

function planFileAction(
    path: string,
    depth: number,
    local: LocalItem | undefined,
    remote: RemoteItem | undefined,
    stateRec: SyncStateRecord | undefined,
    effectiveMaxFileSizeBytes: number,
    canonicalPathByLower: ReadonlyMap<string, string>,
    keptFolders: Set<string>,
    sizeProtectedLocalDirs: Set<string>,
    sizeProtectedRemoteDirs: Set<string>,
    oversizedTracker: SkippedPathWarningTracker,
    warnings: SyncLogEvent[],
    reserveConflictPath: (conflictTargetPath: string) => string,
    actions: SyncAction[]
): void {
    if (local === undefined && remote === undefined) {
        if (stateRec !== undefined) {
            actions.push({
                depth,
                isDirectory: false,
                path,
                type: "prune_state"
            });
        }
        return;
    }

    const oversizedSize: number | null = getOversizedFileSize(
        local,
        remote,
        effectiveMaxFileSizeBytes
    );
    if (oversizedSize !== null) {
        if (stateRec !== undefined) {
            actions.push({
                depth,
                isDirectory: false,
                path,
                type: "prune_state"
            });
        }
        if (local !== undefined) {
            markSizeProtectedAncestors(
                path,
                canonicalPathByLower,
                sizeProtectedLocalDirs
            );
        }
        if (remote !== undefined) {
            markSizeProtectedAncestors(
                path,
                canonicalPathByLower,
                sizeProtectedRemoteDirs
            );
        }
        recordOversizedFileWarning(
            path,
            oversizedSize,
            oversizedTracker,
            warnings
        );
        return;
    }

    if (local !== undefined && remote !== undefined) {
        markParentKept(path, canonicalPathByLower, keptFolders);
        if (stateRec !== undefined) {
            const localMod: boolean = isLocalModified(local, stateRec);
            const remoteMod: boolean = isRemoteModified(remote, stateRec);
            if (!localMod && !remoteMod) {
                actions.push({ depth, isDirectory: false, path, type: "noop" });
            } else if (localMod && !remoteMod) {
                actions.push({
                    depth,
                    isDirectory: false,
                    path,
                    type: "upload"
                });
            } else if (!localMod && remoteMod) {
                actions.push({
                    depth,
                    isDirectory: false,
                    path,
                    type: "download"
                });
            } else {
                actions.push({
                    conflictCopyPath: reserveConflictPath(path),
                    depth,
                    isDirectory: false,
                    path,
                    type: "conflict"
                });
            }
        } else if (isMetadataEqual(local, remote)) {
            actions.push({ depth, isDirectory: false, path, type: "noop" });
        } else {
            actions.push({
                conflictCopyPath: reserveConflictPath(path),
                depth,
                isDirectory: false,
                path,
                type: "conflict"
            });
        }
        return;
    }

    if (local !== undefined && remote === undefined) {
        if (stateRec === undefined || isLocalModified(local, stateRec)) {
            markParentKept(path, canonicalPathByLower, keptFolders);
            actions.push({ depth, isDirectory: false, path, type: "upload" });
        } else {
            actions.push({
                depth,
                isDirectory: false,
                path,
                type: "delete_local"
            });
        }
        return;
    }

    if (local === undefined && remote !== undefined) {
        if (stateRec === undefined || isRemoteModified(remote, stateRec)) {
            markParentKept(path, canonicalPathByLower, keptFolders);
            actions.push({ depth, isDirectory: false, path, type: "download" });
        } else {
            actions.push({
                depth,
                isDirectory: false,
                path,
                type: "delete_remote"
            });
        }
    }
}

function resolveCanonicalPath(
    normalizedPath: string,
    canonicalPathByLower: Map<string, string>,
    lowerFull: string = normalizedPath.toLowerCase()
): string {
    const direct: string | undefined = canonicalPathByLower.get(lowerFull);
    if (direct !== undefined) {
        return direct;
    }
    const lastSlash: number = normalizedPath.lastIndexOf("/");
    if (lastSlash === -1) {
        canonicalPathByLower.set(lowerFull, normalizedPath);
        return normalizedPath;
    }
    const lowerLastSlash: number = lowerFull.lastIndexOf("/");
    const parentLower: string =
        lowerLastSlash !== -1 ? lowerFull.slice(0, lowerLastSlash) : "";
    const canonicalParent: string | undefined =
        canonicalPathByLower.get(parentLower);
    if (canonicalParent !== undefined) {
        const canonical: string = `${canonicalParent}${normalizedPath.slice(lastSlash)}`;
        canonicalPathByLower.set(lowerFull, canonical);
        return canonical;
    }
    const parts: string[] = normalizedPath.split("/");
    let current: string = "";
    let currentLower: string = "";
    for (let i: number = 0; i < parts.length; i += 1) {
        const part: string = parts[i] ?? "";
        const candidate: string = i === 0 ? part : `${current}/${part}`;
        const lowerCandidate: string =
            i === 0
                ? part.toLowerCase()
                : `${currentLower}/${part.toLowerCase()}`;
        const existing: string | undefined =
            canonicalPathByLower.get(lowerCandidate);
        if (existing !== undefined) {
            current = existing;
        } else {
            current = candidate;
            canonicalPathByLower.set(lowerCandidate, current);
        }
        currentLower = lowerCandidate;
    }
    return current;
}
