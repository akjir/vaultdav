import type { Stat } from "obsidian";
import { log } from "../log";
import {
    isSyncCancelledError,
    type LocalItem,
    type RemoteItem,
    SyncCancelledError,
    type SyncStateRecord
} from "../types";
import { util } from "../utilities";
import {
    addProtectedAndTaintedAncestors,
    addTaintedDirectoryChain,
    buildLocalFileItemFromStat,
    deleteRemoteFileItem,
    exceedsMassDeletionThresholds,
    exceedsMaxFileSize,
    extractDescendantSuffix,
    isLocalModified,
    isRemoteModified,
    isResultAborted,
    isSignalAborted,
    resolveRemotePathCasing
} from "./engine_helpers";
import {
    addPathToStateChildrenIndex,
    ensureRemoteAncestors,
    executeTargetedCreateOrModify,
    executeTargetedDelete,
    recordTargetedError,
    recordTargetedOversizedWarning,
    resolveTargetedRemoteSourcePath,
    statWithFsPathFallback,
    taintTargetedCancelPaths,
    type TargetedSyncContext
} from "./targeted_events";
import {
    type MovedPathResolution,
    resolveMovedPath,
    type TargetedSyncEvent
} from "./targeted_order";

interface MigratedDescendant {
    migratedPath: string;
    record: SyncStateRecord;
    suffix: string;
}

export async function dispatchRemappedTargetedRename(
    event: TargetedSyncEvent,
    fileIndex: number,
    ctx: TargetedSyncContext,
    onResolvedOldPath?: (effectiveOldPath: string) => void
): Promise<void> {
    if (event.oldPath === undefined) {
        return;
    }
    const resolvedOld: MovedPathResolution = resolveMovedPath(
        event.oldPath,
        ctx.movedDirPrefixes
    );
    if (
        event.isDirectory &&
        (util.isConfigDirProtectedRootPath(
            event.oldPath,
            ctx.runtime.configDirLower,
            ctx.runtime.configSyncOptions
        ) ||
            util.isConfigDirProtectedRootPath(
                resolvedOld.path,
                ctx.runtime.configDirLower,
                ctx.runtime.configSyncOptions
            ) ||
            util.isConfigDirProtectedRootPath(
                event.path,
                ctx.runtime.configDirLower,
                ctx.runtime.configSyncOptions
            ))
    ) {
        addProtectedAndTaintedAncestors(
            resolvedOld.path,
            ctx.protectedDeleteDirsLower,
            ctx.taintedDirsLower
        );
        addTaintedDirectoryChain(ctx.taintedDirsLower, resolvedOld.path, true);
        addTaintedDirectoryChain(ctx.taintedDirsLower, event.path, true);
        return;
    }
    if (resolvedOld.matched && resolvedOld.path === event.path) {
        const existingRecord: SyncStateRecord | undefined =
            ctx.runtime.stateStore.getRecord(event.path);
        const needsCoveredSync: boolean = event.isDirectory
            ? existingRecord?.isDirectory !== true
            : event.hasLocalModification === true ||
              existingRecord === undefined ||
              existingRecord.isDirectory;
        if (needsCoveredSync) {
            await executeTargetedCreateOrModify(
                event.path,
                fileIndex,
                ctx,
                event.fsPath
            );
        }
        return;
    }
    const effectiveOldPath: string = resolvedOld.path;
    onResolvedOldPath?.(effectiveOldPath);
    const effectiveOldFsPath: string | undefined =
        effectiveOldPath === event.oldPath ? event.oldFsPath : undefined;
    await executeTargetedRename(
        effectiveOldPath,
        event.path,
        event.isDirectory,
        event.hasLocalModification === true,
        fileIndex,
        ctx,
        effectiveOldFsPath,
        event.fsPath
    );
}

export async function executeTargetedFileEvent(
    fileEvent: TargetedSyncEvent,
    fileIndex: number,
    ctx: TargetedSyncContext
): Promise<void> {
    if (isResultAborted(ctx.result)) {
        return;
    }
    let effectiveOldPath: string | undefined = fileEvent.oldPath;
    try {
        util.throwIfAborted(ctx.signal);
        if (fileEvent.type === "rename" && fileEvent.oldPath !== undefined) {
            await dispatchRemappedTargetedRename(
                fileEvent,
                fileIndex,
                ctx,
                (resolvedPath: string): void => {
                    effectiveOldPath = resolvedPath;
                }
            );
            return;
        }
        await executeTargetedCreateOrModify(
            fileEvent.path,
            fileIndex,
            ctx,
            fileEvent.fsPath
        );
    } catch (err: unknown) {
        if (isSyncCancelledError(err)) {
            taintTargetedCancelPaths(
                ctx,
                fileEvent.path,
                false,
                effectiveOldPath,
                fileEvent.oldPath
            );
            throw err;
        }
        recordTargetedError(
            fileEvent.path,
            false,
            err,
            ctx,
            effectiveOldPath
        );
    }
}

export async function executeTargetedRename(
    oldPath: string,
    newPath: string,
    eventIsDirectory: boolean,
    hasLocalModification: boolean,
    fileIndex: number,
    ctx: TargetedSyncContext,
    oldFsPath?: string,
    newFsPath?: string
): Promise<void> {
    util.throwIfAborted(ctx.signal);
    if (isResultAborted(ctx.result)) {
        return;
    }
    const { effectiveFsPath: effectiveNewFsPath, stat: localNewStat } =
        await statWithFsPathFallback(
            ctx.runtime.vault,
            newPath,
            newFsPath,
            ctx.signal
        );
    if (isResultAborted(ctx.result)) {
        return;
    }
    const oldState: SyncStateRecord | undefined =
        ctx.runtime.stateStore.getRecord(oldPath);
    if (localNewStat === null) {
        const deleteIsDir: boolean = oldState?.isDirectory ?? eventIsDirectory;
        if (deleteIsDir) {
            ctx.fallbackDeleteDirs.push({
                afterPrefixIndex: ctx.movedDirPrefixes.length,
                ...(oldFsPath !== undefined ? { fsPath: oldFsPath } : {}),
                path: oldPath
            });
            return;
        }
        if (!tryReserveDegradedFileDelete(oldPath, oldState, ctx)) {
            return;
        }
        await executeTargetedDelete(
            oldPath,
            false,
            fileIndex,
            ctx,
            oldFsPath
        );
        return;
    }
    const isDir: boolean = localNewStat.type === "folder";
    if (
        !isDir &&
        checkOversizedRenameBeforeRemote(
            oldPath,
            newPath,
            localNewStat,
            oldState,
            ctx
        )
    ) {
        return;
    }
    const oldRemotePath: string = resolveTargetedRemoteSourcePath(
        oldPath,
        isDir,
        ctx
    );
    const newRemotePath: string = resolveRemotePathCasing(
        newPath,
        undefined,
        ctx.remoteDirCasingByLower
    );
    const oldRemote: RemoteItem | null =
        oldState !== undefined
            ? await ctx.runtime.client.statRemote(
                  oldRemotePath,
                  isDir,
                  ctx.signal
              )
            : null;
    util.throwIfAborted(ctx.signal);
    if (isResultAborted(ctx.result)) {
        return;
    }
    const newRemote: RemoteItem | null = await ctx.runtime.client.statRemote(
        newRemotePath,
        isDir,
        ctx.signal
    );
    util.throwIfAborted(ctx.signal);
    if (isResultAborted(ctx.result)) {
        return;
    }

    if (
        !isDir &&
        checkOversizedRenameAfterRemote(
            oldPath,
            newPath,
            localNewStat,
            oldState,
            oldRemote,
            newRemote,
            ctx
        )
    ) {
        return;
    }

    let canAtomicMove: boolean =
        oldState !== undefined &&
        oldState.isDirectory === isDir &&
        oldRemote !== null &&
        oldRemote.isDirectory === isDir &&
        newRemote === null;
    if (
        canAtomicMove &&
        !isDir &&
        oldRemote !== null &&
        oldState !== undefined
    ) {
        const localNewItem: LocalItem = buildLocalFileItemFromStat(
            newPath,
            localNewStat,
            effectiveNewFsPath
        );
        canAtomicMove =
            !isRemoteModified(oldRemote, oldState) &&
            !hasLocalModification &&
            !isLocalModified(localNewItem, oldState);
    }

    if (canAtomicMove && oldRemote !== null && oldState !== undefined) {
        const atomicHandled: boolean = await tryAtomicTargetedMove(
            oldPath,
            newPath,
            oldRemotePath,
            oldRemote,
            oldState,
            localNewStat,
            effectiveNewFsPath,
            isDir,
            ctx
        );
        if (atomicHandled) {
            return;
        }
    }

    await executeFallbackTargetedRename(
        oldPath,
        newPath,
        oldRemotePath,
        oldRemote,
        newRemote,
        oldState,
        isDir,
        fileIndex,
        ctx,
        oldFsPath,
        effectiveNewFsPath
    );
}

function checkOversizedRenameAfterRemote(
    oldPath: string,
    newPath: string,
    localNewStat: Stat,
    oldState: SyncStateRecord | undefined,
    oldRemote: RemoteItem | null,
    newRemote: RemoteItem | null,
    ctx: TargetedSyncContext
): boolean {
    if (ctx.maxFileSizeBytes <= 0) {
        return false;
    }
    const oldRemoteSize: number =
        oldRemote !== null && !oldRemote.isDirectory
            ? getFiniteFileSize(oldRemote.size)
            : 0;
    const newRemoteSize: number =
        newRemote !== null && !newRemote.isDirectory
            ? getFiniteFileSize(newRemote.size)
            : 0;
    const oldRemoteOversized: boolean = exceedsMaxFileSize(
        oldRemoteSize,
        ctx.maxFileSizeBytes
    );
    const newRemoteOversized: boolean = exceedsMaxFileSize(
        newRemoteSize,
        ctx.maxFileSizeBytes
    );
    if (!oldRemoteOversized && !newRemoteOversized) {
        return false;
    }
    skipTargetedOversizedRename(
        oldPath,
        newPath,
        oldState,
        newRemoteOversized ? newPath : oldPath,
        Math.max(
            getFiniteFileSize(localNewStat.size),
            oldRemoteSize,
            newRemoteSize
        ),
        ctx
    );
    return true;
}

function checkOversizedRenameBeforeRemote(
    oldPath: string,
    newPath: string,
    localNewStat: Stat,
    oldState: SyncStateRecord | undefined,
    ctx: TargetedSyncContext
): boolean {
    if (ctx.maxFileSizeBytes <= 0) {
        return false;
    }
    const localNewSize: number = getFiniteFileSize(localNewStat.size);
    const oldStateSize: number =
        oldState !== undefined && !oldState.isDirectory
            ? getFiniteFileSize(oldState.size)
            : 0;
    const localNewOversized: boolean = exceedsMaxFileSize(
        localNewSize,
        ctx.maxFileSizeBytes
    );
    const oldStateOversized: boolean = exceedsMaxFileSize(
        oldStateSize,
        ctx.maxFileSizeBytes
    );
    if (!localNewOversized && !oldStateOversized) {
        return false;
    }
    skipTargetedOversizedRename(
        oldPath,
        newPath,
        oldState,
        localNewOversized ? newPath : oldPath,
        Math.max(localNewSize, oldStateSize),
        ctx
    );
    return true;
}

function collectDescendantsFromStateIndex(
    index: Map<string, Map<string, string>>,
    oldPathLower: string,
    oldSegmentCount: number,
    newPrefix: string,
    ctx: TargetedSyncContext
): {
    descendants: MigratedDescendant[];
    visitedDirsLower: Set<string>;
} {
    const descendants: MigratedDescendant[] = [];
    const visitedDirsLower: Set<string> = new Set<string>([oldPathLower]);
    const seenRecordsLower: Set<string> = new Set<string>();
    const stack: string[] = [oldPathLower];
    while (stack.length > 0) {
        const dirLower: string | undefined = stack.pop();
        if (dirLower === undefined) {
            continue;
        }
        const children: Map<string, string> | undefined = index.get(dirLower);
        if (children === undefined) {
            continue;
        }
        for (const [childLower, childPath] of children.entries()) {
            if (index.has(childLower) && !visitedDirsLower.has(childLower)) {
                visitedDirsLower.add(childLower);
                stack.push(childLower);
            }
            if (seenRecordsLower.has(childLower)) {
                continue;
            }
            const record: SyncStateRecord | undefined =
                ctx.runtime.stateStore.getRecord(childPath);
            if (record === undefined) {
                continue;
            }
            const suffix: string | null = extractDescendantSuffix(
                record.path,
                oldPathLower,
                oldSegmentCount
            );
            if (suffix !== null) {
                seenRecordsLower.add(childLower);
                descendants.push({
                    migratedPath: `${newPrefix}${suffix}`,
                    record,
                    suffix
                });
            }
        }
    }
    return { descendants, visitedDirsLower };
}

async function executeFallbackTargetedRename(
    oldPath: string,
    newPath: string,
    oldRemotePath: string,
    oldRemote: RemoteItem | null,
    newRemote: RemoteItem | null,
    oldState: SyncStateRecord | undefined,
    isDir: boolean,
    fileIndex: number,
    ctx: TargetedSyncContext,
    oldFsPath: string | undefined,
    effectiveNewFsPath: string | undefined
): Promise<void> {
    const isCaseOnlyRename: boolean =
        oldPath.toLowerCase() === newPath.toLowerCase() && oldPath !== newPath;

    if (isDir) {
        const syncedDir: boolean = await executeTargetedCreateOrModify(
            newPath,
            fileIndex,
            ctx,
            effectiveNewFsPath
        );
        if (syncedDir) {
            if (!isCaseOnlyRename) {
                ctx.fallbackDeleteDirs.push({
                    afterPrefixIndex: ctx.movedDirPrefixes.length,
                    ...(oldFsPath !== undefined ? { fsPath: oldFsPath } : {}),
                    path: oldPath
                });
            } else if (
                oldRemote !== null &&
                oldRemote.isDirectory &&
                newRemote === null
            ) {
                const staleRemoteDir: string =
                    util.normalizeVaultPath(oldRemote.path) || oldRemotePath;
                ctx.fallbackCaseOnlyDeleteDirs.push({
                    afterPrefixIndex: ctx.movedDirPrefixes.length,
                    path: staleRemoteDir
                });
                ctx.staleCaseOnlyRemoteDirCasingByLower.set(
                    staleRemoteDir.toLowerCase(),
                    staleRemoteDir
                );
            }
        }
        return;
    }

    const syncedFile: boolean = await executeTargetedCreateOrModify(
        newPath,
        fileIndex,
        ctx,
        effectiveNewFsPath
    );
    if (syncedFile) {
        if (!isCaseOnlyRename) {
            await executeTargetedDelete(
                oldPath,
                false,
                fileIndex,
                ctx,
                oldFsPath
            );
        } else if (
            oldRemote !== null &&
            !oldRemote.isDirectory &&
            newRemote === null &&
            oldState !== undefined &&
            !oldState.isDirectory &&
            !isRemoteModified(oldRemote, oldState)
        ) {
            util.throwIfAborted(ctx.signal);
            if (ctx.result.aborted === true) {
                return;
            }
            const staleRemoteFile: string =
                util.normalizeVaultPath(oldRemote.path) || oldRemotePath;
            const expectedDeleteEtag: string =
                util.normalizeEtag(oldRemote.etag) ||
                util.normalizeEtag(oldState.etag);
            await deleteRemoteFileItem(
                ctx.runtime.client,
                staleRemoteFile,
                ctx.signal,
                expectedDeleteEtag,
                oldRemote.isWeakEtag === true
            );
            ctx.result.deletedRemote += 1;
            ctx.result.summary.deletedRemote += 1;
            ctx.result.events.push({
                isDirectory: false,
                kind: "delete_remote",
                path: staleRemoteFile
            });
            addTaintedDirectoryChain(
                ctx.taintedDirsLower,
                staleRemoteFile,
                false
            );
        }
        return;
    }

    if (
        !isCaseOnlyRename &&
        oldState !== undefined &&
        !oldState.isDirectory &&
        ctx.warnedOversizedPathsLower.has(newPath.toLowerCase())
    ) {
        ctx.runtime.stateStore.removeRecord(oldPath);
    }
    addProtectedAndTaintedAncestors(
        oldPath,
        ctx.protectedDeleteDirsLower,
        ctx.taintedDirsLower
    );
}

function getFiniteFileSize(size: number): number {
    return Number.isFinite(size) && size > 0 ? size : 0;
}

function getOrBuildStateChildrenIndex(
    ctx: TargetedSyncContext
): Map<string, Map<string, string>> {
    if (ctx.stateChildrenByParentLower !== null) {
        return ctx.stateChildrenByParentLower;
    }
    const index: Map<string, Map<string, string>> = new Map<
        string,
        Map<string, string>
    >();
    ctx.runtime.stateStore.forEachRecord(
        (record: Readonly<SyncStateRecord>): void => {
            addPathToStateChildrenIndex(index, record.path);
        }
    );
    ctx.stateChildrenByParentLower = index;
    return index;
}

function migrateMovedDirectoryState(
    oldPath: string,
    newPath: string,
    destMovePath: string,
    ctx: TargetedSyncContext
): void {
    const oldPathLower: string = oldPath.toLowerCase();
    const oldSegmentCount: number = util.countNormalizedPathDepth(oldPath);
    const newPrefix: string = `${newPath}/`;
    const stateIndex: Map<string, Map<string, string>> | null =
        ctx.phase1DirRenameCount >= 2 ? getOrBuildStateChildrenIndex(ctx) : null;
    let descendantsToMigrate: MigratedDescendant[] = [];
    let visitedDirsLower: Set<string> | null = null;

    if (stateIndex !== null) {
        const collected = collectDescendantsFromStateIndex(
            stateIndex,
            oldPathLower,
            oldSegmentCount,
            newPrefix,
            ctx
        );
        descendantsToMigrate = collected.descendants;
        visitedDirsLower = collected.visitedDirsLower;
    } else {
        ctx.runtime.stateStore.forEachRecord(
            (record: Readonly<SyncStateRecord>): void => {
                const suffix: string | null = extractDescendantSuffix(
                    record.path,
                    oldPathLower,
                    oldSegmentCount
                );
                if (suffix !== null) {
                    descendantsToMigrate.push({
                        migratedPath: `${newPrefix}${suffix}`,
                        record: { ...record },
                        suffix
                    });
                }
            }
        );
    }

    ctx.runtime.stateStore.removeRecord(oldPath);
    ctx.runtime.stateStore.upsertRecord({
        etag: "",
        isDirectory: true,
        lastSyncTime: ctx.now,
        localMtime: util.toSecondPrecision(ctx.now),
        path: newPath,
        remoteMtime: util.toSecondPrecision(ctx.now),
        size: 0
    });
    if (stateIndex !== null && visitedDirsLower !== null) {
        const oldParentLower: string = util
            .getParentPathNormalized(oldPath)
            .toLowerCase();
        if (oldParentLower !== "") {
            stateIndex.get(oldParentLower)?.delete(oldPathLower);
        }
        for (const dirLower of visitedDirsLower) {
            stateIndex.delete(dirLower);
        }
        addPathToStateChildrenIndex(stateIndex, newPath);
    }
    ctx.remoteDirCasingByLower.delete(oldPathLower);
    ctx.remoteDirCasingByLower.set(newPath.toLowerCase(), destMovePath);

    for (const item of descendantsToMigrate) {
        ctx.runtime.stateStore.removeRecord(item.record.path);
        if (
            util.isExcludedNormalizedPath(
                item.migratedPath,
                ctx.runtime.configDirLower,
                ctx.customMatchers,
                ctx.runtime.configSyncOptions
            ) ||
            (!item.record.isDirectory &&
                exceedsMaxFileSize(item.record.size, ctx.maxFileSizeBytes))
        ) {
            if (item.record.isDirectory) {
                ctx.remoteDirCasingByLower.delete(
                    item.record.path.toLowerCase()
                );
            }
            continue;
        }
        ctx.runtime.stateStore.upsertRecord({
            ...item.record,
            etag: item.record.isDirectory ? "" : item.record.etag,
            lastSyncTime: ctx.now,
            path: item.migratedPath
        });
        if (stateIndex !== null) {
            addPathToStateChildrenIndex(stateIndex, item.migratedPath);
        }
        if (item.record.isDirectory) {
            ctx.remoteDirCasingByLower.delete(item.record.path.toLowerCase());
            ctx.remoteDirCasingByLower.set(
                item.migratedPath.toLowerCase(),
                `${destMovePath}/${item.suffix}`
            );
        }
    }

    ctx.movedDirPrefixes.push({
        newPrefix,
        oldPathLower,
        oldSegmentCount
    });
    addTaintedDirectoryChain(ctx.taintedDirsLower, oldPath, true);
    addTaintedDirectoryChain(ctx.taintedDirsLower, newPath, true);
    ctx.result.summary.dirsCreatedRemote += 1;
    ctx.result.summary.deletedRemoteDirs += 1;
    ctx.result.events.push(
        {
            isDirectory: true,
            kind: "create_remote_dir",
            path: newPath
        },
        {
            isDirectory: true,
            kind: "delete_remote",
            path: oldPath
        }
    );
}

function skipTargetedOversizedRename(
    oldPath: string,
    newPath: string,
    oldState: SyncStateRecord | undefined,
    warningPath: string,
    warningSize: number,
    ctx: TargetedSyncContext
): void {
    if (oldState !== undefined && !oldState.isDirectory) {
        ctx.runtime.stateStore.removeRecord(oldPath);
    }
    const newState: SyncStateRecord | undefined =
        ctx.runtime.stateStore.getRecord(newPath);
    if (newState !== undefined && !newState.isDirectory) {
        ctx.runtime.stateStore.removeRecord(newPath);
    }
    addProtectedAndTaintedAncestors(
        oldPath,
        ctx.protectedDeleteDirsLower,
        ctx.taintedDirsLower
    );
    addProtectedAndTaintedAncestors(
        newPath,
        ctx.protectedDeleteDirsLower,
        ctx.taintedDirsLower
    );
    recordTargetedOversizedWarning(warningPath, warningSize, ctx);
}

async function tryAtomicTargetedMove(
    oldPath: string,
    newPath: string,
    oldRemotePath: string,
    oldRemote: RemoteItem,
    oldState: SyncStateRecord,
    localNewStat: Stat,
    effectiveNewFsPath: string | undefined,
    isDir: boolean,
    ctx: TargetedSyncContext
): Promise<boolean> {
    await ensureRemoteAncestors(newPath, ctx);
    util.throwIfAborted(ctx.signal);
    if (isResultAborted(ctx.result)) {
        return true;
    }
    const sourceMovePath: string =
        util.normalizeVaultPath(oldRemote.path) || oldRemotePath;
    const destMovePath: string = resolveRemotePathCasing(
        newPath,
        undefined,
        ctx.remoteDirCasingByLower
    );
    const moved: boolean = await ctx.runtime.client.moveItem(
        sourceMovePath,
        destMovePath,
        isDir,
        ctx.signal
    );
    if (!moved) {
        return false;
    }
    if (isDir) {
        migrateMovedDirectoryState(oldPath, newPath, destMovePath, ctx);
        return true;
    }
    let postMoveCancelled: boolean = isSignalAborted(ctx.signal);
    let freshRemote: RemoteItem | null = null;
    if (!postMoveCancelled) {
        try {
            freshRemote = await ctx.runtime.client.statRemote(
                destMovePath,
                false,
                ctx.signal
            );
        } catch (statErr: unknown) {
            if (isSyncCancelledError(statErr)) {
                postMoveCancelled = true;
            } else {
                log.warn(
                    `Failed to fetch post-MOVE metadata for ${newPath}:`,
                    statErr
                );
            }
        }
    }
    const localNewItem: LocalItem = buildLocalFileItemFromStat(
        newPath,
        localNewStat,
        effectiveNewFsPath
    );
    const resolvedEtag: string =
        freshRemote !== null && !freshRemote.isDirectory
            ? util.normalizeEtag(freshRemote.etag)
            : util.normalizeEtag(oldState.etag);
    const resolvedRemoteMtime: number =
        freshRemote !== null &&
        !freshRemote.isDirectory &&
        freshRemote.mtime > 0
            ? util.toSecondPrecision(freshRemote.mtime)
            : util.toSecondPrecision(oldState.remoteMtime);
    const resolvedSize: number =
        freshRemote !== null && !freshRemote.isDirectory
            ? freshRemote.size
            : localNewItem.size;
    const resolvedRemoteFileId: string | undefined =
        (freshRemote !== null && !freshRemote.isDirectory
            ? util.normalizeRemoteFileId(freshRemote.remoteFileId)
            : undefined) ??
        util.normalizeRemoteFileId(oldRemote.remoteFileId) ??
        util.normalizeRemoteFileId(oldState.remoteFileId);
    ctx.runtime.stateStore.removeRecord(oldPath);
    ctx.runtime.stateStore.upsertRecord({
        etag: resolvedEtag,
        isDirectory: false,
        lastSyncTime: ctx.now,
        localMtime: util.toSecondPrecision(localNewItem.mtime),
        path: newPath,
        ...(resolvedRemoteFileId !== undefined
            ? { remoteFileId: resolvedRemoteFileId }
            : {}),
        remoteMtime: resolvedRemoteMtime,
        size: resolvedSize
    });
    addTaintedDirectoryChain(ctx.taintedDirsLower, oldPath, false);
    addTaintedDirectoryChain(ctx.taintedDirsLower, newPath, false);
    ctx.result.uploaded += 1;
    ctx.result.summary.uploaded += 1;
    ctx.result.deletedRemote += 1;
    ctx.result.summary.deletedRemote += 1;
    ctx.result.events.push(
        {
            isDirectory: false,
            kind: "upload",
            path: newPath,
            size: 0
        },
        {
            isDirectory: false,
            kind: "delete_remote",
            path: oldPath
        }
    );
    if (postMoveCancelled || isSignalAborted(ctx.signal)) {
        throw new SyncCancelledError();
    }
    return true;
}

function tryReserveDegradedFileDelete(
    oldPath: string,
    oldState: SyncStateRecord | undefined,
    ctx: TargetedSyncContext
): boolean {
    if (isResultAborted(ctx.result)) {
        return false;
    }
    if (
        oldState === undefined ||
        oldState.isDirectory ||
        exceedsMaxFileSize(oldState.size, ctx.maxFileSizeBytes) ||
        ctx.allowMassDeletion
    ) {
        return true;
    }
    const lowerOldPath: string = oldPath.toLowerCase();
    if (ctx.plannedFileDeletePathsLower.has(lowerOldPath)) {
        return true;
    }
    const projectedDeletions: number = ctx.plannedFileDeletePathsLower.size + 1;
    if (
        exceedsMassDeletionThresholds(
            projectedDeletions,
            ctx.totalTrackedFiles,
            ctx.runtime.settings
        )
    ) {
        const message: string = "Mass deletion aborted by safety guard.";
        ctx.result.aborted = true;
        ctx.result.errors.push(message);
        ctx.result.summary.errors += 1;
        ctx.result.events.push({
            kind: "error",
            message
        });
        return false;
    }
    ctx.plannedFileDeletePathsLower.add(lowerOldPath);
    return true;
}
