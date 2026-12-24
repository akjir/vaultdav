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
    addTaintedDirectoryChain,
    buildLocalFileItemFromStat,
    exceedsMaxFileSize,
    extractDescendantSuffix,
    isResultAborted,
    isSignalAborted,
    resolveRemotePathCasing
} from "./engine_helpers";
import {
    addPathToStateChildrenIndex,
    isDownloadOnlySyncDirection,
    type TargetedSyncContext
} from "./targeted_context";
import { ensureRemoteAncestors } from "./targeted_events";

interface MigratedDescendant {
    migratedPath: string;
    record: SyncStateRecord;
    suffix: string;
}

export function hasExcludedMigratedDescendant(
    oldPath: string,
    newPath: string,
    ctx: TargetedSyncContext
): boolean {
    if (ctx.customMatchers.length === 0) {
        return false;
    }
    const oldPathLower: string = oldPath.toLowerCase();
    const oldSegmentCount: number = util.countNormalizedPathDepth(oldPath);
    const newPrefix: string = `${newPath}/`;
    if (ctx.stateChildrenByParentLower !== null) {
        return hasExcludedDescendantInStateIndex(
            ctx.stateChildrenByParentLower,
            oldPathLower,
            oldSegmentCount,
            newPrefix,
            ctx
        );
    }
    let foundExcluded: boolean = false;
    ctx.runtime.stateStore.forEachRecord(
        (record: Readonly<SyncStateRecord>): void => {
            if (foundExcluded) {
                return;
            }
            const suffix: string | null = extractDescendantSuffix(
                record.path,
                oldPathLower,
                oldSegmentCount
            );
            if (suffix === null) {
                return;
            }
            if (
                util.isExcludedNormalizedPath(
                    `${newPrefix}${suffix}`,
                    ctx.runtime.configDirLower,
                    ctx.customMatchers,
                    ctx.runtime.configSyncOptions
                )
            ) {
                foundExcluded = true;
            }
        }
    );
    return foundExcluded;
}

export function isInvalidAtomicMoveTarget(
    sourcePath: string,
    destPath: string,
    isDir: boolean
): boolean {
    if (sourcePath === destPath) {
        return true;
    }
    if (
        isDir &&
        destPath.toLowerCase().startsWith(`${sourcePath.toLowerCase()}/`)
    ) {
        return true;
    }
    return false;
}

export async function tryAtomicTargetedMove(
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
    if (
        isDownloadOnlySyncDirection(ctx) ||
        isInvalidAtomicMoveTarget(oldPath, newPath, isDir) ||
        (isDir && hasExcludedMigratedDescendant(oldPath, newPath, ctx))
    ) {
        return false;
    }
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
    if (
        isDownloadOnlySyncDirection(ctx) ||
        isInvalidAtomicMoveTarget(sourceMovePath, destMovePath, isDir)
    ) {
        return false;
    }
    const moved: boolean = isDir
        ? await ctx.runtime.client.moveItem(
              sourceMovePath,
              destMovePath,
              true,
              ctx.signal
          )
        : await ctx.runtime.client.moveItem(
              sourceMovePath,
              destMovePath,
              false,
              ctx.signal,
              oldRemote.etag,
              oldRemote.isWeakEtag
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
            if (isSyncCancelledError(statErr) || isSignalAborted(ctx.signal)) {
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
    const hasMatchingFreshRemote: boolean =
        freshRemote !== null &&
        !freshRemote.isDirectory &&
        freshRemote.size === localNewItem.size;
    const resolvedEtag: string =
        hasMatchingFreshRemote && freshRemote !== null
            ? util.normalizeEtag(freshRemote.etag)
            : util.normalizeEtag(oldState.etag);
    const resolvedRemoteMtime: number =
        hasMatchingFreshRemote && freshRemote !== null && freshRemote.mtime > 0
            ? util.toSecondPrecision(freshRemote.mtime)
            : util.toSecondPrecision(oldState.remoteMtime);
    const resolvedSize: number =
        hasMatchingFreshRemote && freshRemote !== null
            ? freshRemote.size
            : localNewItem.size;
    const resolvedRemoteFileId: string | undefined =
        (hasMatchingFreshRemote && freshRemote !== null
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

function hasExcludedDescendantInStateIndex(
    index: ReadonlyMap<string, ReadonlyMap<string, string>>,
    oldPathLower: string,
    oldSegmentCount: number,
    newPrefix: string,
    ctx: TargetedSyncContext
): boolean {
    const visitedDirsLower: Set<string> = new Set<string>([oldPathLower]);
    const stack: string[] = [oldPathLower];
    while (stack.length > 0) {
        const dirLower: string | undefined = stack.pop();
        if (dirLower === undefined) {
            continue;
        }
        const children: ReadonlyMap<string, string> | undefined =
            index.get(dirLower);
        if (children === undefined) {
            continue;
        }
        for (const [childLower, childPath] of children.entries()) {
            if (index.has(childLower) && !visitedDirsLower.has(childLower)) {
                visitedDirsLower.add(childLower);
                stack.push(childLower);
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
            if (
                suffix !== null &&
                util.isExcludedNormalizedPath(
                    `${newPrefix}${suffix}`,
                    ctx.runtime.configDirLower,
                    ctx.customMatchers,
                    ctx.runtime.configSyncOptions
                )
            ) {
                return true;
            }
        }
    }
    return false;
}

function migrateMovedDirectoryState(
    oldPath: string,
    newPath: string,
    destMovePath: string,
    ctx: TargetedSyncContext
): void {
    const oldPathLower: string = oldPath.toLowerCase();
    const newPathLower: string = newPath.toLowerCase();
    const oldSegmentCount: number = util.countNormalizedPathDepth(oldPath);
    const newPrefix: string = `${newPath}/`;
    const stateIndex: Map<string, Map<string, string>> | null =
        ctx.migratedDirRenameCount >= 1
            ? getOrBuildStateChildrenIndex(ctx)
            : null;
    ctx.migratedDirRenameCount += 1;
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
    ctx.remoteDirCasingByLower.set(newPathLower, destMovePath);
    const hasStaleCaseOnlyDirs: boolean =
        ctx.staleCaseOnlyRemoteDirCasingByLower.size > 0;
    if (hasStaleCaseOnlyDirs) {
        if (oldPathLower !== newPathLower) {
            ctx.staleCaseOnlyRemoteDirCasingByLower.delete(oldPathLower);
        }
        ctx.staleCaseOnlyRemoteDirCasingByLower.set(newPathLower, destMovePath);
    }

    for (const item of descendantsToMigrate) {
        ctx.runtime.stateStore.removeRecord(item.record.path);
        const oldDescLower: string = item.record.path.toLowerCase();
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
                ctx.remoteDirCasingByLower.delete(oldDescLower);
                if (hasStaleCaseOnlyDirs) {
                    ctx.staleCaseOnlyRemoteDirCasingByLower.delete(
                        oldDescLower
                    );
                }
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
            const migratedDescLower: string = item.migratedPath.toLowerCase();
            const migratedRemoteDir: string = `${destMovePath}/${item.suffix}`;
            ctx.remoteDirCasingByLower.delete(oldDescLower);
            ctx.remoteDirCasingByLower.set(
                migratedDescLower,
                migratedRemoteDir
            );
            if (hasStaleCaseOnlyDirs) {
                if (oldDescLower !== migratedDescLower) {
                    ctx.staleCaseOnlyRemoteDirCasingByLower.delete(
                        oldDescLower
                    );
                }
                ctx.staleCaseOnlyRemoteDirCasingByLower.set(
                    migratedDescLower,
                    migratedRemoteDir
                );
            }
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
