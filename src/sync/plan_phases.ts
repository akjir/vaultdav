import {
    type CompiledIgnoreRule,
    type ConfigSyncOptions,
    isSyncCancelledError,
    type LocalItem,
    type RemoteItem,
    type SyncAction,
    SyncCancelledError,
    type SyncPlan,
    type SyncResult,
    type SyncStateRecord
} from "../types";
import { util } from "../utilities";
import {
    addProtectedAncestors,
    addTaintedDirectoryChain,
    deleteRemoteFileItem,
    isSignalAborted,
    resolveLocalFsPath,
    resolveLocalWritePath,
    resolveRemotePathCasing
} from "./engine_helpers";
import {
    assertPhasePathAllowed,
    executeLocalRenamePhase,
    executeTransferPhase,
    type PlanExecutionIndexes,
    type PlanExecutorRuntime,
    recordPlanError,
    runConcurrentPhase
} from "./plan_file_phases";

export {
    executeLocalRenamePhase,
    executeTransferPhase,
    type PlanExecutionIndexes,
    type PlanExecutorRuntime
};

interface DirCreationGroup {
    readonly actions: SyncAction[];
    readonly normalizedDir: string;
}

export function buildPlanExecutionIndexes(
    plan: SyncPlan,
    localItems: ReadonlyArray<LocalItem>,
    remoteItems: ReadonlyArray<RemoteItem>,
    configDirLower: string,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
    configSyncOptions?: ConfigSyncOptions
): PlanExecutionIndexes {
    const localMap: Map<string, LocalItem> = new Map<string, LocalItem>();
    const localLowerMap: Map<string, LocalItem> = new Map<string, LocalItem>();
    const localDirFsPathByLower: Map<string, string> = new Map<string, string>();
    indexLocalPlanItems(localItems, localMap, localLowerMap, localDirFsPathByLower);

    const remoteMap: Map<string, RemoteItem> = new Map<string, RemoteItem>();
    const remoteLowerMap: Map<string, RemoteItem> = new Map<string, RemoteItem>();
    const remoteDirCasingByLower: Map<string, string> = new Map<string, string>();
    indexRemotePlanItems(remoteItems, remoteMap, remoteLowerMap, remoteDirCasingByLower);

    let hasConflictAction: boolean = false;
    for (const action of plan.actions) {
        if (action.type === "conflict") {
            hasConflictAction = true;
        }
        const normActionPath: string = util.normalizeVaultPath(action.path);
        if (normActionPath === "") {
            continue;
        }
        const lowerActionPath: string = normActionPath.toLowerCase();
        if (!localMap.has(normActionPath)) {
            const matchedLocal: LocalItem | undefined = localLowerMap.get(lowerActionPath);
            if (matchedLocal !== undefined) {
                localMap.set(normActionPath, matchedLocal);
            }
        }
        if (!remoteMap.has(normActionPath)) {
            const matchedRemote: RemoteItem | undefined = remoteLowerMap.get(lowerActionPath);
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
    const existingPaths: Set<string> = new Set<string>();
    const existingPathsLower: Set<string> = new Set<string>();
    if (hasConflictAction) {
        populateConflictPathIndexes(
            plan.actions,
            localMap,
            remoteMap,
            existingPaths,
            existingPathsLower,
            planReservedConflictPaths,
            configDirLower,
            customMatchers,
            configSyncOptions
        );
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

export async function executeDirCreationPhase(
    runtime: PlanExecutorRuntime,
    dirCreationsByDepth: ReadonlyMap<number, SyncAction[]>,
    indexes: PlanExecutionIndexes,
    taintedDirsLower: Set<string>,
    result: SyncResult,
    now: number,
    saveStateCheckpoint: () => Promise<void>,
    initialCancelled: boolean,
    signal?: AbortSignal,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
): Promise<boolean> {
    let cancelled: boolean = initialCancelled;
    const dirDepthLevels: number[] = Array.from(dirCreationsByDepth.keys()).sort(
        (a: number, b: number): number => a - b
    );

    for (const level of dirDepthLevels) {
        if (cancelled || isSignalAborted(signal)) {
            return true;
        }
        const levelActions: SyncAction[] = dirCreationsByDepth.get(level) ?? [];
        const groups: DirCreationGroup[] = groupDirCreationLevelActions(levelActions);
        const tasks: Array<() => Promise<void>> = groups.map(
            (group: DirCreationGroup) => (): Promise<void> =>
                executeDirCreationGroup(
                    runtime,
                    group,
                    indexes,
                    taintedDirsLower,
                    result,
                    now,
                    signal,
                    customMatchers
                )
        );
        cancelled = await runConcurrentPhase(
            tasks,
            signal,
            runtime.transferConcurrency ?? runtime.settings.maxConcurrency
        );
        if (cancelled || isSignalAborted(signal)) {
            return true;
        }
        await saveStateCheckpoint();
    }
    return cancelled;
}

export async function executeDirDeletionPhase(
    runtime: PlanExecutorRuntime,
    dirDeletionsByDepth: ReadonlyMap<number, SyncAction[]>,
    indexes: PlanExecutionIndexes,
    protectedDeleteDirsLower: Set<string>,
    taintedDirsLower: Set<string>,
    deletedRemotePathsLower: Set<string>,
    result: SyncResult,
    saveStateCheckpoint: () => Promise<void>,
    initialCancelled: boolean,
    signal?: AbortSignal,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
): Promise<boolean> {
    let cancelled: boolean = initialCancelled;
    const deleteDepthLevels: number[] = Array.from(dirDeletionsByDepth.keys()).sort(
        (a: number, b: number): number => b - a
    );

    for (const level of deleteDepthLevels) {
        if (cancelled || isSignalAborted(signal)) {
            return true;
        }
        const levelActions: SyncAction[] = dirDeletionsByDepth.get(level) ?? [];
        const tasks: Array<() => Promise<void>> = levelActions.map(
            (action: SyncAction) => (): Promise<void> =>
                executeSingleDirDeletion(
                    runtime,
                    action,
                    indexes,
                    protectedDeleteDirsLower,
                    taintedDirsLower,
                    deletedRemotePathsLower,
                    result,
                    signal,
                    customMatchers
                )
        );
        cancelled = await runConcurrentPhase(
            tasks,
            signal,
            runtime.transferConcurrency ?? runtime.settings.maxConcurrency
        );
        if (cancelled || isSignalAborted(signal)) {
            return true;
        }
        await saveStateCheckpoint();
    }
    return cancelled;
}

export async function executeFileDeletionPhase(
    runtime: PlanExecutorRuntime,
    fileDeletions: ReadonlyArray<SyncAction>,
    indexes: PlanExecutionIndexes,
    protectedDeleteDirsLower: Set<string>,
    taintedDirsLower: Set<string>,
    deletedRemotePathsLower: Set<string>,
    result: SyncResult,
    saveStateCheckpoint: () => Promise<void>,
    initialCancelled: boolean,
    signal?: AbortSignal,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
): Promise<boolean> {
    if (initialCancelled || isSignalAborted(signal)) {
        return true;
    }
    if (fileDeletions.length === 0) {
        return false;
    }
    const tasks: Array<() => Promise<void>> = fileDeletions.map(
        (action: SyncAction) => (): Promise<void> =>
            executeSingleFileDeletion(
                runtime,
                action,
                indexes,
                protectedDeleteDirsLower,
                taintedDirsLower,
                deletedRemotePathsLower,
                result,
                signal,
                customMatchers
            )
    );
    const cancelled: boolean = await runConcurrentPhase(
        tasks,
        signal,
        runtime.transferConcurrency ?? runtime.settings.maxConcurrency
    );
    if (cancelled || isSignalAborted(signal)) {
        return true;
    }
    await saveStateCheckpoint();
    return false;
}

async function executeDirCreationGroup(
    runtime: PlanExecutorRuntime,
    group: DirCreationGroup,
    indexes: PlanExecutionIndexes,
    taintedDirsLower: Set<string>,
    result: SyncResult,
    now: number,
    signal?: AbortSignal,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
): Promise<void> {
    let allSucceeded: boolean = true;
    let canonicalDir: string = group.normalizedDir;

    for (const action of group.actions) {
        const normalizedDir: string = util.normalizeVaultPath(action.path);
        try {
            util.throwIfAborted(signal);
            assertPhasePathAllowed(
                action.path,
                normalizedDir,
                runtime,
                customMatchers,
                "Directory creation",
                false
            );
            canonicalDir = normalizedDir;
            await executeSingleDirCreationAction(
                runtime,
                action,
                normalizedDir,
                indexes,
                taintedDirsLower,
                result,
                signal,
                customMatchers
            );
        } catch (err: unknown) {
            allSucceeded = false;
            addTaintedDirectoryChain(taintedDirsLower, action.path, true);
            if (isSyncCancelledError(err) || isSignalAborted(signal)) {
                throw isSyncCancelledError(err) ? err : new SyncCancelledError();
            }
            recordPlanError(
                "Directory creation failed",
                action.path,
                normalizedDir || action.path,
                true,
                err,
                result
            );
        }
    }

    if (allSucceeded && canonicalDir !== "") {
        runtime.stateStore.upsertRecord({
            etag: "",
            isDirectory: true,
            lastSyncTime: now,
            localMtime: util.toSecondPrecision(now),
            path: canonicalDir,
            remoteMtime: util.toSecondPrecision(now),
            size: 0
        });
    }
}

async function executeSingleDirCreationAction(
    runtime: PlanExecutorRuntime,
    action: SyncAction,
    normalizedDir: string,
    indexes: PlanExecutionIndexes,
    taintedDirsLower: Set<string>,
    result: SyncResult,
    signal?: AbortSignal,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
): Promise<void> {
    const lowerDir: string = normalizedDir.toLowerCase();
    if (action.type === "create_local_dir") {
        const localDirWritePath: string = resolveLocalWritePath(
            normalizedDir,
            indexes.localMap,
            indexes.localDirFsPathByLower
        );
        await runtime.createLocalDirectory(normalizedDir, localDirWritePath, signal, customMatchers);
        if (!indexes.localDirFsPathByLower.has(lowerDir)) {
            indexes.localDirFsPathByLower.set(lowerDir, localDirWritePath);
        }
        result.summary.dirsCreatedLocal += 1;
        result.events.push({ isDirectory: true, kind: "create_local_dir", path: normalizedDir });
    } else if (action.type === "create_remote_dir") {
        const remoteDirPath: string = resolveRemotePathCasing(
            normalizedDir,
            indexes.remoteMap,
            indexes.remoteDirCasingByLower
        );
        await runtime.client.createDirectory(remoteDirPath, signal);
        if (!indexes.remoteDirCasingByLower.has(lowerDir)) {
            indexes.remoteDirCasingByLower.set(lowerDir, remoteDirPath);
        }
        addTaintedDirectoryChain(taintedDirsLower, normalizedDir, true);
        result.summary.dirsCreatedRemote += 1;
        result.events.push({ isDirectory: true, kind: "create_remote_dir", path: normalizedDir });
    } else {
        throw new Error(`Unexpected directory creation action type: ${action.type}`);
    }
}

async function executeSingleDirDeletion(
    runtime: PlanExecutorRuntime,
    action: SyncAction,
    indexes: PlanExecutionIndexes,
    protectedDeleteDirsLower: Set<string>,
    taintedDirsLower: Set<string>,
    deletedRemotePathsLower: Set<string>,
    result: SyncResult,
    signal?: AbortSignal,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
): Promise<void> {
    const normalizedDir: string = util.normalizeVaultPath(action.path);
    try {
        util.throwIfAborted(signal);
        assertPhasePathAllowed(
            action.path,
            normalizedDir,
            runtime,
            customMatchers,
            "Directory deletion",
            true
        );
        if (protectedDeleteDirsLower.has(normalizedDir.toLowerCase())) {
            throw new Error(
                `Directory deletion aborted because child item remains in ${normalizedDir}`
            );
        }
        if (action.type === "delete_local") {
            const localItem: LocalItem | undefined =
                indexes.localMap.get(normalizedDir);
            const stateRecord: SyncStateRecord | undefined =
                runtime.stateStore.getRecord(normalizedDir);
            if (
                (localItem !== undefined && !localItem.isDirectory) ||
                (localItem === undefined &&
                    stateRecord !== undefined &&
                    !stateRecord.isDirectory)
            ) {
                throw new Error(
                    `Directory deletion refused on file path: ${normalizedDir}`
                );
            }
            await runtime.deleteLocalItem(
                normalizedDir,
                true,
                resolveLocalFsPath(normalizedDir, localItem),
                signal,
                customMatchers
            );
            result.summary.deletedLocalDirs += 1;
            result.events.push({ isDirectory: true, kind: "delete_local", path: normalizedDir });
        } else if (action.type === "delete_remote") {
            const remoteItem: RemoteItem | undefined =
                indexes.remoteMap.get(normalizedDir);
            const stateRecord: SyncStateRecord | undefined =
                runtime.stateStore.getRecord(normalizedDir);
            if (
                (remoteItem !== undefined && !remoteItem.isDirectory) ||
                (remoteItem === undefined &&
                    stateRecord !== undefined &&
                    !stateRecord.isDirectory)
            ) {
                throw new Error(
                    `Directory deletion refused on file path: ${normalizedDir}`
                );
            }
            const remoteDeleteDir: string = resolveRemotePathCasing(
                normalizedDir,
                indexes.remoteMap,
                indexes.remoteDirCasingByLower
            );
            await runtime.client.deleteItem(remoteDeleteDir, true, signal);
            addTaintedDirectoryChain(taintedDirsLower, normalizedDir, true);
            deletedRemotePathsLower.add(normalizedDir.toLowerCase());
            result.summary.deletedRemoteDirs += 1;
            result.events.push({ isDirectory: true, kind: "delete_remote", path: normalizedDir });
        } else {
            throw new Error(`Unexpected directory deletion action type: ${action.type}`);
        }
        runtime.stateStore.removeRecord(normalizedDir);
    } catch (err: unknown) {
        if (normalizedDir !== "") {
            addProtectedAncestors(protectedDeleteDirsLower, normalizedDir);
        }
        addTaintedDirectoryChain(taintedDirsLower, normalizedDir || action.path, true);
        if (isSyncCancelledError(err) || isSignalAborted(signal)) {
            throw isSyncCancelledError(err) ? err : new SyncCancelledError();
        }
        recordPlanError(
            "Directory deletion failed",
            action.path,
            normalizedDir || action.path,
            true,
            err,
            result
        );
    }
}

async function executeSingleFileDeletion(
    runtime: PlanExecutorRuntime,
    action: SyncAction,
    indexes: PlanExecutionIndexes,
    protectedDeleteDirsLower: Set<string>,
    taintedDirsLower: Set<string>,
    deletedRemotePathsLower: Set<string>,
    result: SyncResult,
    signal?: AbortSignal,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
): Promise<void> {
    const normalizedPath: string = util.normalizeVaultPath(action.path);
    try {
        util.throwIfAborted(signal);
        assertPhasePathAllowed(
            action.path,
            normalizedPath,
            runtime,
            customMatchers,
            "File deletion",
            true
        );
        if (action.type === "delete_local") {
            const localItem: LocalItem | undefined =
                indexes.localMap.get(normalizedPath);
            const stateRecord: SyncStateRecord | undefined =
                runtime.stateStore.getRecord(normalizedPath);
            if (
                localItem?.isDirectory === true ||
                (localItem === undefined && stateRecord?.isDirectory === true)
            ) {
                throw new Error(
                    `File deletion refused on directory path: ${normalizedPath}`
                );
            }
            const fileState: SyncStateRecord | undefined =
                stateRecord !== undefined && !stateRecord.isDirectory
                    ? stateRecord
                    : undefined;
            const fileLocal: LocalItem | undefined =
                localItem !== undefined && !localItem.isDirectory
                    ? localItem
                    : undefined;
            const expectedLocalSize: number | undefined =
                fileState?.size ?? fileLocal?.size;
            const expectedLocalMtime: number | undefined =
                fileState?.localMtime ?? fileLocal?.mtime;
            const localFsPath: string = resolveLocalFsPath(
                normalizedPath,
                localItem
            );
            if (
                expectedLocalSize !== undefined ||
                expectedLocalMtime !== undefined
            ) {
                await runtime.deleteLocalItem(
                    normalizedPath,
                    false,
                    localFsPath,
                    signal,
                    customMatchers,
                    expectedLocalSize,
                    expectedLocalMtime
                );
            } else {
                await runtime.deleteLocalItem(
                    normalizedPath,
                    false,
                    localFsPath,
                    signal,
                    customMatchers
                );
            }
            result.deletedLocal += 1;
            result.summary.deletedLocal += 1;
            result.events.push({ isDirectory: false, kind: "delete_local", path: normalizedPath });
        } else if (action.type === "delete_remote") {
            const remoteItem: RemoteItem | undefined =
                indexes.remoteMap.get(normalizedPath);
            const stateRecord: SyncStateRecord | undefined =
                runtime.stateStore.getRecord(normalizedPath);
            if (
                remoteItem?.isDirectory === true ||
                (remoteItem === undefined && stateRecord?.isDirectory === true)
            ) {
                throw new Error(
                    `File deletion refused on directory path: ${normalizedPath}`
                );
            }
            const remoteDeletePath: string = resolveRemotePathCasing(
                normalizedPath,
                indexes.remoteMap,
                indexes.remoteDirCasingByLower
            );
            const expectedDeleteEtag: string =
                util.normalizeEtag(remoteItem?.etag) ||
                (stateRecord !== undefined && !stateRecord.isDirectory
                    ? util.normalizeEtag(stateRecord.etag)
                    : "");
            await deleteRemoteFileItem(
                runtime.client,
                remoteDeletePath,
                signal,
                expectedDeleteEtag,
                remoteItem?.isWeakEtag === true
            );
            addTaintedDirectoryChain(taintedDirsLower, normalizedPath, false);
            deletedRemotePathsLower.add(normalizedPath.toLowerCase());
            result.deletedRemote += 1;
            result.summary.deletedRemote += 1;
            result.events.push({ isDirectory: false, kind: "delete_remote", path: normalizedPath });
        } else {
            throw new Error(`Unexpected file deletion action type: ${action.type}`);
        }
        runtime.stateStore.removeRecord(normalizedPath);
    } catch (err: unknown) {
        if (normalizedPath !== "") {
            addProtectedAncestors(protectedDeleteDirsLower, normalizedPath);
        }
        addTaintedDirectoryChain(taintedDirsLower, normalizedPath || action.path, false);
        if (isSyncCancelledError(err) || isSignalAborted(signal)) {
            throw isSyncCancelledError(err) ? err : new SyncCancelledError();
        }
        recordPlanError(
            "File deletion failed",
            action.path,
            normalizedPath || action.path,
            false,
            err,
            result
        );
    }
}

function groupDirCreationLevelActions(
    levelActions: ReadonlyArray<SyncAction>
): DirCreationGroup[] {
    const groups: DirCreationGroup[] = [];
    const byLowerPath: Map<string, DirCreationGroup> = new Map<string, DirCreationGroup>();
    for (const action of levelActions) {
        const normalizedDir: string = util.normalizeVaultPath(action.path);
        if (normalizedDir === "") {
            groups.push({ actions: [action], normalizedDir: "" });
            continue;
        }
        const lowerDir: string = normalizedDir.toLowerCase();
        const existing: DirCreationGroup | undefined = byLowerPath.get(lowerDir);
        if (existing !== undefined) {
            existing.actions.push(action);
        } else {
            const group: DirCreationGroup = { actions: [action], normalizedDir };
            byLowerPath.set(lowerDir, group);
            groups.push(group);
        }
    }
    return groups;
}

function indexLocalPlanItems(
    localItems: ReadonlyArray<LocalItem>,
    localMap: Map<string, LocalItem>,
    localLowerMap: Map<string, LocalItem>,
    localDirFsPathByLower: Map<string, string>
): void {
    for (const item of localItems) {
        const norm: string = util.normalizeVaultPath(item.path);
        if (norm === "") {
            continue;
        }
        const lower: string = norm.toLowerCase();
        if (localLowerMap.has(lower)) {
            continue;
        }
        localMap.set(norm, item);
        localLowerMap.set(lower, item);
        const lastSlash: number = norm.lastIndexOf("/");
        if (!item.isDirectory && lastSlash === -1) {
            continue;
        }
        const deepestFolderLower: string = item.isDirectory
            ? lower
            : norm.slice(0, lastSlash).toLowerCase();
        if (localDirFsPathByLower.has(deepestFolderLower)) {
            continue;
        }
        const itemFsPath: string = resolveLocalFsPath(norm, item);
        const normLevels: string[] = util.getNormalizedFolderLevels(norm, item.isDirectory);
        if (itemFsPath === norm) {
            for (const normFolder of normLevels) {
                const lowerFolder: string = normFolder.toLowerCase();
                if (!localDirFsPathByLower.has(lowerFolder)) {
                    localDirFsPathByLower.set(lowerFolder, normFolder);
                }
            }
            continue;
        }
        const fsParts: string[] = itemFsPath.split("/");
        const useFsParts: boolean =
            !itemFsPath.includes("\\") && fsParts.length === util.countNormalizedPathDepth(norm);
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
}

function indexRemotePlanItems(
    remoteItems: ReadonlyArray<RemoteItem>,
    remoteMap: Map<string, RemoteItem>,
    remoteLowerMap: Map<string, RemoteItem>,
    remoteDirCasingByLower: Map<string, string>
): void {
    for (const item of remoteItems) {
        const norm: string = util.normalizeVaultPath(item.path);
        if (norm === "") {
            continue;
        }
        const lower: string = norm.toLowerCase();
        if (remoteLowerMap.has(lower)) {
            continue;
        }
        remoteMap.set(norm, item);
        remoteLowerMap.set(lower, item);
        const lastSlash: number = norm.lastIndexOf("/");
        if (!item.isDirectory && lastSlash === -1) {
            continue;
        }
        const deepestFolderLower: string = item.isDirectory
            ? lower
            : norm.slice(0, lastSlash).toLowerCase();
        if (remoteDirCasingByLower.has(deepestFolderLower)) {
            continue;
        }
        for (const folderLevel of util.getNormalizedFolderLevels(norm, item.isDirectory)) {
            const lowerFolder: string = folderLevel.toLowerCase();
            if (!remoteDirCasingByLower.has(lowerFolder)) {
                remoteDirCasingByLower.set(lowerFolder, folderLevel);
            }
        }
    }
}

function populateConflictPathIndexes(
    actions: ReadonlyArray<SyncAction>,
    localMap: ReadonlyMap<string, LocalItem>,
    remoteMap: ReadonlyMap<string, RemoteItem>,
    existingPaths: Set<string>,
    existingPathsLower: Set<string>,
    planReservedConflictPaths: Set<string>,
    configDirLower: string,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
    configSyncOptions?: ConfigSyncOptions
): void {
    for (const localPath of localMap.keys()) {
        existingPaths.add(localPath);
        existingPathsLower.add(localPath.toLowerCase());
    }
    for (const remotePath of remoteMap.keys()) {
        existingPaths.add(remotePath);
        existingPathsLower.add(remotePath.toLowerCase());
    }
    for (const action of actions) {
        if (action.conflictCopyPath === undefined) {
            continue;
        }
        const normalizedConflict: string = util.normalizeVaultPath(action.conflictCopyPath);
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
}
