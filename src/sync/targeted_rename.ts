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
    ensureRemoteAncestors,
    executeTargetedCreateOrModify,
    executeTargetedDelete,
    recordTargetedError,
    recordTargetedOversizedWarning,
    statWithFsPathFallback,
    type TargetedSyncContext
} from "./targeted_events";
import {
    isCoveredByMovedDirectory,
    remapMovedPath,
    type TargetedSyncEvent
} from "./targeted_order";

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
            if (
                isCoveredByMovedDirectory(
                    fileEvent.oldPath,
                    fileEvent.path,
                    ctx.movedDirPrefixes
                )
            ) {
                if (fileEvent.hasLocalModification === true) {
                    await executeTargetedCreateOrModify(
                        fileEvent.path,
                        fileIndex,
                        ctx,
                        fileEvent.fsPath
                    );
                }
                return;
            }
            effectiveOldPath = remapMovedPath(
                fileEvent.oldPath,
                ctx.movedDirPrefixes
            );
            const effectiveOldFsPath: string | undefined =
                effectiveOldPath === fileEvent.oldPath
                    ? fileEvent.oldFsPath
                    : undefined;
            await executeTargetedRename(
                effectiveOldPath,
                fileEvent.path,
                false,
                fileEvent.hasLocalModification === true,
                fileIndex,
                ctx,
                effectiveOldFsPath,
                fileEvent.fsPath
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
            addTaintedDirectoryChain(
                ctx.taintedDirsLower,
                fileEvent.path,
                false
            );
            if (effectiveOldPath !== undefined) {
                addTaintedDirectoryChain(
                    ctx.taintedDirsLower,
                    effectiveOldPath,
                    false
                );
            }
            if (
                fileEvent.oldPath !== undefined &&
                fileEvent.oldPath !== effectiveOldPath
            ) {
                addTaintedDirectoryChain(
                    ctx.taintedDirsLower,
                    fileEvent.oldPath,
                    false
                );
            }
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
        if (
            !deleteIsDir &&
            !tryReserveDegradedFileDelete(oldPath, oldState, ctx)
        ) {
            return;
        }
        await executeTargetedDelete(
            oldPath,
            deleteIsDir,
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
    const oldRemotePath: string = resolveRemotePathCasing(
        oldPath,
        undefined,
        ctx.remoteDirCasingByLower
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
    const oldRemoteOversized: boolean =
        oldRemote !== null &&
        !oldRemote.isDirectory &&
        exceedsMaxFileSize(oldRemote.size, ctx.maxFileSizeBytes);
    const newRemoteOversized: boolean =
        newRemote !== null &&
        !newRemote.isDirectory &&
        exceedsMaxFileSize(newRemote.size, ctx.maxFileSizeBytes);
    if (!oldRemoteOversized && !newRemoteOversized) {
        return false;
    }
    const localNewSize: number = Number.isFinite(localNewStat.size)
        ? localNewStat.size
        : 0;
    const oldRemoteSize: number =
        oldRemote !== null &&
        !oldRemote.isDirectory &&
        Number.isFinite(oldRemote.size)
            ? oldRemote.size
            : 0;
    const newRemoteSize: number =
        newRemote !== null &&
        !newRemote.isDirectory &&
        Number.isFinite(newRemote.size)
            ? newRemote.size
            : 0;
    skipTargetedOversizedRename(
        oldPath,
        newPath,
        oldState,
        newRemoteOversized ? newPath : oldPath,
        Math.max(localNewSize, oldRemoteSize, newRemoteSize),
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
    const localNewOversized: boolean = exceedsMaxFileSize(
        localNewStat.size,
        ctx.maxFileSizeBytes
    );
    const oldStateOversized: boolean =
        oldState !== undefined &&
        !oldState.isDirectory &&
        exceedsMaxFileSize(oldState.size, ctx.maxFileSizeBytes);
    if (!localNewOversized && !oldStateOversized) {
        return false;
    }
    const localNewSize: number = Number.isFinite(localNewStat.size)
        ? localNewStat.size
        : 0;
    const oldStateSize: number =
        oldState !== undefined &&
        !oldState.isDirectory &&
        Number.isFinite(oldState.size)
            ? oldState.size
            : 0;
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
            const expectedDeleteEtag: string = util.normalizeEtag(
                oldRemote.etag || oldState.etag
            );
            await ctx.runtime.client.deleteItem(
                staleRemoteFile,
                false,
                ctx.signal,
                expectedDeleteEtag !== "" ? expectedDeleteEtag : undefined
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

function migrateMovedDirectoryState(
    oldPath: string,
    newPath: string,
    destMovePath: string,
    ctx: TargetedSyncContext
): void {
    const oldPathLower: string = oldPath.toLowerCase();
    const oldSegmentCount: number = util.countNormalizedPathDepth(oldPath);
    const newPrefix: string = `${newPath}/`;
    const descendantsToMigrate: Array<{
        migratedPath: string;
        record: SyncStateRecord;
        suffix: string;
    }> = [];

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
    ctx.remoteDirCasingByLower.delete(oldPathLower);
    ctx.remoteDirCasingByLower.set(newPath.toLowerCase(), destMovePath);

    for (const item of descendantsToMigrate) {
        ctx.runtime.stateStore.removeRecord(item.record.path);
        if (
            util.isExcludedNormalizedPath(
                item.migratedPath,
                ctx.runtime.configDirLower,
                ctx.customMatchers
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
    ctx.runtime.stateStore.removeRecord(oldPath);
    ctx.runtime.stateStore.upsertRecord({
        etag: resolvedEtag,
        isDirectory: false,
        lastSyncTime: ctx.now,
        localMtime: util.toSecondPrecision(localNewItem.mtime),
        path: newPath,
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
