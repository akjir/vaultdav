import type { Stat } from "obsidian";
import { sanitizeSyncDirection } from "../settings_schema";
import {
    type ConflictOutcome,
    isSyncCancelledError,
    type LocalItem,
    type RemoteItem,
    SyncCancelledError,
    type SyncDirection,
    type SyncStateRecord
} from "../types";
import { util } from "../utilities";
import {
    addProtectedAndTaintedAncestors,
    addTaintedDirectoryChain,
    buildLocalFileItemFromStat,
    exceedsMaxFileSize,
    isLocalModified,
    isOversizedFileSkipError,
    isRemoteModified,
    isResultAborted,
    isSignalAborted,
    recordConflictOutcome,
    recordRemoteModifiedDeleteWarning,
    resolveRemotePathCasing
} from "./engine_helpers";
import {
    isDownloadOnlySyncDirection,
    recordTargetedError,
    recordTargetedFileTransfer,
    recordTargetedOversizedWarning,
    resolveTargetedRemoteSourcePath,
    shouldSkipTargetedPath,
    skipTargetedOversizedFile,
    statWithFsPathFallback,
    taintTargetedCancelPaths,
    type TargetedSyncContext,
    tryReserveDegradedFileDelete
} from "./targeted_context";
import {
    deleteAndRecordTargetedRemoteFile,
    ensureRemoteAncestors,
    executeTargetedConflict,
    executeTargetedCreateOrModify,
    executeTargetedDelete,
    executeTargetedDownload,
    type TargetedPreprobedItem
} from "./targeted_events";
import {
    isInvalidAtomicMoveTarget,
    tryAtomicTargetedMove
} from "./targeted_move";
import {
    type MovedPathResolution,
    resolveMovedPath,
    type TargetedSyncEvent
} from "./targeted_order";

interface CaseOnlyConflictResult {
    readonly alreadyUploadedNewPath: boolean;
    readonly proceed: boolean;
}

interface FallbackRenameParams {
    readonly effectiveNewFsPath: string | undefined;
    readonly fileIndex: number;
    readonly hasLocalModification: boolean;
    readonly isDir: boolean;
    readonly isOldPathExcluded: boolean;
    readonly localNewStat: Stat;
    readonly newPath: string;
    readonly newRemote: RemoteItem | null;
    readonly oldFsPath: string | undefined;
    readonly oldIsDir: boolean;
    readonly oldPath: string;
    readonly oldRemote: RemoteItem | null;
    readonly oldRemotePath: string;
    readonly oldState: SyncStateRecord | undefined;
    readonly preprobed: TargetedPreprobedItem | undefined;
}

class CaseOnlyConflictRemoteMap extends Map<string, RemoteItem> {
    private remainingLookups: number;
    private readonly singleKey: string;

    public constructor(key: string, item: RemoteItem, maxLookups: number) {
        super([[key, item]]);
        this.singleKey = key;
        this.remainingLookups = maxLookups;
    }

    public override get(key: string): RemoteItem | undefined {
        const value: RemoteItem | undefined = super.get(key);
        if (value !== undefined && key === this.singleKey) {
            this.remainingLookups -= 1;
            if (this.remainingLookups <= 0) {
                this.delete(key);
            }
        }
        return value;
    }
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
        util.isConfigDirProtectedRootPath(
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
        )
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
            await executeTargetedCreateOrModify(event.path, fileIndex, ctx, event.fsPath);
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
            fileEvent.fsPath,
            fileEvent.hasLocalModification === false
                ? { explicitNoLocalEdit: true }
                : undefined
        );
    } catch (err: unknown) {
        if (isSyncCancelledError(err) || isSignalAborted(ctx.signal)) {
            taintTargetedCancelPaths(
                ctx,
                fileEvent.path,
                false,
                effectiveOldPath,
                fileEvent.oldPath
            );
            throw isSyncCancelledError(err) ? err : new SyncCancelledError();
        }
        recordTargetedError(fileEvent.path, false, err, ctx, effectiveOldPath);
    }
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
        oldRemote !== null && !oldRemote.isDirectory ? getFiniteFileSize(oldRemote.size) : 0;
    const newRemoteSize: number =
        newRemote !== null && !newRemote.isDirectory ? getFiniteFileSize(newRemote.size) : 0;
    const oldRemoteOversized: boolean = exceedsMaxFileSize(oldRemoteSize, ctx.maxFileSizeBytes);
    const newRemoteOversized: boolean = exceedsMaxFileSize(newRemoteSize, ctx.maxFileSizeBytes);
    if (!oldRemoteOversized && !newRemoteOversized) {
        return false;
    }
    skipTargetedOversizedRename(
        oldPath,
        newPath,
        oldState,
        newRemoteOversized ? newPath : oldPath,
        Math.max(getFiniteFileSize(localNewStat.size), oldRemoteSize, newRemoteSize),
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
        oldState !== undefined && !oldState.isDirectory ? getFiniteFileSize(oldState.size) : 0;
    const localNewOversized: boolean = exceedsMaxFileSize(localNewSize, ctx.maxFileSizeBytes);
    const oldStateOversized: boolean = exceedsMaxFileSize(oldStateSize, ctx.maxFileSizeBytes);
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

function clearDescendantRemoteDirCasing(
    dirPathLower: string,
    remoteDirCasingByLower: Map<string, string>
): void {
    const prefix: string = `${dirPathLower}/`;
    for (const cachedKey of Array.from(remoteDirCasingByLower.keys())) {
        if (cachedKey.startsWith(prefix)) {
            remoteDirCasingByLower.delete(cachedKey);
        }
    }
}

async function executeFallbackTargetedRename(
    params: FallbackRenameParams,
    ctx: TargetedSyncContext
): Promise<void> {
    const {
        effectiveNewFsPath,
        fileIndex,
        hasLocalModification,
        isDir,
        isOldPathExcluded,
        localNewStat,
        newPath,
        newRemote,
        oldFsPath,
        oldIsDir,
        oldPath,
        oldRemote,
        oldRemotePath,
        oldState,
        preprobed
    } = params;
    const isCaseOnlyRename: boolean =
        oldPath.toLowerCase() === newPath.toLowerCase() && oldPath !== newPath;
    const isCaseOnlyModifiedRemoteFile: boolean =
        isCaseOnlyRename &&
        !isDir &&
        !oldIsDir &&
        oldRemote !== null &&
        !oldRemote.isDirectory &&
        newRemote === null &&
        oldState !== undefined &&
        !oldState.isDirectory &&
        isRemoteModified(oldRemote, oldState);
    const syncDirection: SyncDirection = sanitizeSyncDirection(
        ctx.runtime.settings.syncDirection
    );

    if (
        isCaseOnlyModifiedRemoteFile &&
        oldRemote !== null &&
        oldState !== undefined &&
        syncDirection === "bidirectional"
    ) {
        await resolveCaseOnlyModifiedRemoteRename(
            oldPath,
            newPath,
            oldRemotePath,
            oldRemote,
            oldState,
            localNewStat,
            effectiveNewFsPath,
            hasLocalModification,
            fileIndex,
            ctx
        );
        return;
    }

    const synced: boolean = await executeTargetedCreateOrModify(
        newPath,
        fileIndex,
        ctx,
        effectiveNewFsPath,
        {
            forceLocalModified: !isDir && !isCaseOnlyRename,
            ...(preprobed !== undefined ? { preprobed } : {}),
            ...(isDir && isCaseOnlyRename ? { useExactDirCasing: true } : {})
        }
    );
    if (!synced) {
        if (
            !isDir &&
            !isCaseOnlyRename &&
            oldState !== undefined &&
            !oldState.isDirectory &&
            ctx.warnedOversizedPathsLower.has(newPath.toLowerCase())
        ) {
            ctx.runtime.stateStore.removeRecord(oldPath);
        }
        addProtectedAndTaintedAncestors(oldPath, ctx.protectedDeleteDirsLower, ctx.taintedDirsLower);
        return;
    }

    if (isDir && isCaseOnlyRename) {
        clearDescendantRemoteDirCasing(newPath.toLowerCase(), ctx.remoteDirCasingByLower);
    }

    if (!isCaseOnlyRename) {
        if (isOldPathExcluded) {
            return;
        }
        if (oldIsDir) {
            ctx.fallbackDeleteDirs.push({
                afterPrefixIndex: ctx.movedDirPrefixes.length,
                ...(oldFsPath !== undefined ? { fsPath: oldFsPath } : {}),
                path: oldPath
            });
            return;
        }
        await executeTargetedDelete(oldPath, false, fileIndex, ctx, oldFsPath);
        return;
    }

    if (oldIsDir) {
        if (oldRemote !== null && oldRemote.isDirectory && newRemote === null) {
            const staleRemoteDir: string = util.normalizeVaultPath(oldRemote.path) || oldRemotePath;
            ctx.fallbackCaseOnlyDeleteDirs.push({
                afterPrefixIndex: ctx.movedDirPrefixes.length,
                path: staleRemoteDir
            });
            ctx.staleCaseOnlyRemoteDirCasingByLower.set(
                staleRemoteDir.toLowerCase(),
                staleRemoteDir
            );
        }
        return;
    }

    if (
        oldRemote === null ||
        oldRemote.isDirectory ||
        newRemote !== null ||
        oldState === undefined ||
        oldState.isDirectory
    ) {
        return;
    }
    const staleRemoteFile: string = util.normalizeVaultPath(oldRemote.path) || oldRemotePath;
    if (isRemoteModified(oldRemote, oldState)) {
        addProtectedAndTaintedAncestors(oldPath, ctx.protectedDeleteDirsLower, ctx.taintedDirsLower);
        addTaintedDirectoryChain(ctx.taintedDirsLower, staleRemoteFile, false);
        if (
            recordRemoteModifiedDeleteWarning(
                staleRemoteFile,
                ctx.remoteModifiedDeleteTracker,
                ctx.result.events
            )
        ) {
            ctx.result.summary.warnings += 1;
        }
        return;
    }
    util.throwIfAborted(ctx.signal);
    if (isResultAborted(ctx.result)) {
        return;
    }
    const expectedDeleteEtag: string =
        util.normalizeEtag(oldRemote.etag) || util.normalizeEtag(oldState.etag);
    await deleteAndRecordTargetedRemoteFile(
        staleRemoteFile,
        expectedDeleteEtag,
        oldRemote.isWeakEtag === true,
        ctx
    );
}

async function executeTargetedRename(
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
    if (shouldSkipTargetedPath(newPath, ctx)) {
        return;
    }
    if (
        util.isConfigDirProtectedRootPath(
            oldPath,
            ctx.runtime.configDirLower,
            ctx.runtime.configSyncOptions
        ) ||
        util.isConfigDirProtectedRootPath(
            newPath,
            ctx.runtime.configDirLower,
            ctx.runtime.configSyncOptions
        )
    ) {
        addProtectedAndTaintedAncestors(oldPath, ctx.protectedDeleteDirsLower, ctx.taintedDirsLower);
        addTaintedDirectoryChain(ctx.taintedDirsLower, oldPath, true);
        addTaintedDirectoryChain(ctx.taintedDirsLower, newPath, true);
        return;
    }
    const { effectiveFsPath: effectiveNewFsPath, stat: localNewStat } =
        await statWithFsPathFallback(ctx.runtime.vault, newPath, newFsPath, ctx.signal);
    if (isResultAborted(ctx.result)) {
        return;
    }
    const isOldPathExcluded: boolean = util.isExcludedNormalizedPath(
        oldPath,
        ctx.runtime.configDirLower,
        ctx.customMatchers,
        ctx.runtime.configSyncOptions
    );
    const oldState: SyncStateRecord | undefined = isOldPathExcluded
        ? undefined
        : ctx.runtime.stateStore.getRecord(oldPath);
    const oldIsDir: boolean = oldState?.isDirectory ?? eventIsDirectory;
    if (localNewStat === null) {
        if (isOldPathExcluded) {
            return;
        }
        if (oldIsDir) {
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
        await executeTargetedDelete(oldPath, false, fileIndex, ctx, oldFsPath);
        return;
    }
    const isDir: boolean = localNewStat.type === "folder";
    if (!isDir && checkOversizedRenameBeforeRemote(oldPath, newPath, localNewStat, oldState, ctx)) {
        return;
    }
    const oldRemotePath: string = resolveTargetedRemoteSourcePath(oldPath, oldIsDir, ctx);
    const newRemotePath: string = resolveRemotePathCasing(
        newPath,
        undefined,
        ctx.remoteDirCasingByLower
    );
    const oldRemote: RemoteItem | null =
        oldState !== undefined
            ? await ctx.runtime.client.statRemote(oldRemotePath, oldIsDir, ctx.signal)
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
        newRemote === null &&
        !isInvalidAtomicMoveTarget(oldPath, newPath, isDir) &&
        !isInvalidAtomicMoveTarget(oldRemotePath, newRemotePath, isDir);
    if (canAtomicMove && !isDir && oldRemote !== null && oldState !== undefined) {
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

    let attemptedAtomicMove: boolean = false;
    if (canAtomicMove && oldRemote !== null && oldState !== undefined) {
        attemptedAtomicMove = true;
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
        {
            effectiveNewFsPath,
            fileIndex,
            hasLocalModification,
            isDir,
            isOldPathExcluded,
            localNewStat,
            newPath,
            newRemote,
            oldFsPath,
            oldIsDir,
            oldPath,
            oldRemote,
            oldRemotePath,
            oldState,
            preprobed: attemptedAtomicMove
                ? undefined
                : { effectiveFsPath: effectiveNewFsPath, localStat: localNewStat, remoteItem: newRemote }
        },
        ctx
    );
}

function getFiniteFileSize(size: number): number {
    return Number.isFinite(size) && size > 0 ? size : 0;
}

async function resolveCaseOnlyModifiedRemoteRename(
    oldPath: string,
    newPath: string,
    oldRemotePath: string,
    oldRemote: RemoteItem,
    oldState: SyncStateRecord,
    localNewStat: Stat,
    effectiveNewFsPath: string | undefined,
    hasLocalModification: boolean,
    fileIndex: number,
    ctx: TargetedSyncContext
): Promise<void> {
    const staleRemoteFile: string = util.normalizeVaultPath(oldRemote.path) || oldRemotePath;
    addProtectedAndTaintedAncestors(oldPath, ctx.protectedDeleteDirsLower, ctx.taintedDirsLower);
    addTaintedDirectoryChain(ctx.taintedDirsLower, staleRemoteFile, false);
    await ensureRemoteAncestors(newPath, ctx);
    util.throwIfAborted(ctx.signal);
    if (isResultAborted(ctx.result) || isDownloadOnlySyncDirection(ctx)) {
        return;
    }

    const localNewItem: LocalItem = buildLocalFileItemFromStat(
        newPath,
        localNewStat,
        effectiveNewFsPath
    );
    const localMod: boolean = hasLocalModification || isLocalModified(localNewItem, oldState);
    const localMap: Map<string, LocalItem> = new Map<string, LocalItem>([[newPath, localNewItem]]);
    const staleEtag: string =
        util.normalizeEtag(oldRemote.etag) || util.normalizeEtag(oldState.etag);
    const staleIsWeak: boolean = oldRemote.isWeakEtag === true;
    let alreadyUploadedNewPath: boolean = false;

    try {
        if (localMod) {
            const resolution: CaseOnlyConflictResult = await runCaseOnlyLocalModifiedConflict(
                newPath, staleRemoteFile, localNewItem, oldRemote, localMap, fileIndex, ctx
            );
            if (!resolution.proceed) {
                return;
            }
            alreadyUploadedNewPath = resolution.alreadyUploadedNewPath;
        } else {
            const remoteMap: Map<string, RemoteItem> = new Map<string, RemoteItem>([
                [newPath, oldRemote]
            ]);
            await executeTargetedDownload(
                newPath, remoteMap, localMap, fileIndex, ctx, effectiveNewFsPath
            );
            util.throwIfAborted(ctx.signal);
            if (isResultAborted(ctx.result)) {
                return;
            }
        }
    } catch (err: unknown) {
        if (isOversizedFileSkipError(err)) {
            skipTargetedOversizedFile(newPath, err.fileSize, ctx);
            return;
        }
        throw err;
    }

    if (isDownloadOnlySyncDirection(ctx)) {
        return;
    }
    if (
        !alreadyUploadedNewPath &&
        !(await uploadCaseOnlyResolvedFile(newPath, effectiveNewFsPath, fileIndex, ctx))
    ) {
        return;
    }
    util.throwIfAborted(ctx.signal);
    if (isResultAborted(ctx.result)) {
        return;
    }
    await deleteAndRecordTargetedRemoteFile(staleRemoteFile, staleEtag, staleIsWeak, ctx);
}

async function runCaseOnlyLocalModifiedConflict(
    newPath: string,
    staleRemoteFile: string,
    localNewItem: LocalItem,
    oldRemote: RemoteItem,
    localMap: ReadonlyMap<string, LocalItem>,
    fileIndex: number,
    ctx: TargetedSyncContext
): Promise<CaseOnlyConflictResult> {
    if (
        ctx.runtime.settings.conflictStrategy === "newest_wins" &&
        util.toSecondPrecision(localNewItem.mtime) >= util.toSecondPrecision(oldRemote.mtime)
    ) {
        const uploadedSize: number = await ctx.runtime.executeUpload(
            newPath, localMap, ctx.now, fileIndex, ctx.totalFiles,
            new Map<string, RemoteItem>(), ctx.remoteDirCasingByLower, ctx.signal, ctx.customMatchers
        );
        recordConflictOutcome(
            { bytesDownloaded: 0, bytesUploaded: uploadedSize, resolution: "newest_wins_local", size: uploadedSize },
            newPath,
            ctx.result,
            ctx.taintedDirsLower
        );
        util.throwIfAborted(ctx.signal);
        return { alreadyUploadedNewPath: true, proceed: !isResultAborted(ctx.result) };
    }
    const isNewestWins: boolean =
        ctx.runtime.settings.conflictStrategy === "newest_wins";
    const suppressUploadIfMatch: boolean =
        !isNewestWins &&
        (!Number.isFinite(oldRemote.size) || oldRemote.size <= util.MAX_FILE_SIZE_BYTES);
    const conflictRemote: RemoteItem = {
        etag: oldRemote.etag,
        href: oldRemote.href,
        isDirectory: false,
        ...(oldRemote.isWeakEtag === true || suppressUploadIfMatch
            ? { isWeakEtag: true }
            : {}),
        mtime: oldRemote.mtime,
        path: staleRemoteFile,
        size: oldRemote.size
    };
    const conflictRemoteMap: ReadonlyMap<string, RemoteItem> = isNewestWins
        ? new Map<string, RemoteItem>([[newPath, conflictRemote]])
        : new CaseOnlyConflictRemoteMap(
              newPath,
              conflictRemote,
              typeof ctx.runtime.client.statRemote === "function" ? 2 : 1
          );
    const outcome: ConflictOutcome | null = await executeTargetedConflict(
        newPath, localMap, conflictRemoteMap, fileIndex, ctx
    );
    util.throwIfAborted(ctx.signal);
    if (outcome === null || isResultAborted(ctx.result)) {
        return { alreadyUploadedNewPath: false, proceed: false };
    }
    const alreadyUploadedNewPath: boolean =
        outcome.resolution === "interactive_local" ||
        outcome.resolution === "interactive_merged" ||
        outcome.resolution === "newest_wins_local";
    return { alreadyUploadedNewPath, proceed: true };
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
    const newState: SyncStateRecord | undefined = ctx.runtime.stateStore.getRecord(newPath);
    if (newState !== undefined && !newState.isDirectory) {
        ctx.runtime.stateStore.removeRecord(newPath);
    }
    addProtectedAndTaintedAncestors(oldPath, ctx.protectedDeleteDirsLower, ctx.taintedDirsLower);
    addProtectedAndTaintedAncestors(newPath, ctx.protectedDeleteDirsLower, ctx.taintedDirsLower);
    recordTargetedOversizedWarning(warningPath, warningSize, ctx);
}

async function uploadCaseOnlyResolvedFile(
    newPath: string,
    effectiveNewFsPath: string | undefined,
    fileIndex: number,
    ctx: TargetedSyncContext
): Promise<boolean> {
    const { effectiveFsPath: refreshedFsPath, stat: refreshedStat } =
        await statWithFsPathFallback(ctx.runtime.vault, newPath, effectiveNewFsPath, ctx.signal);
    if (isResultAborted(ctx.result) || refreshedStat === null || isDownloadOnlySyncDirection(ctx)) {
        return false;
    }
    const freshLocalMap: Map<string, LocalItem> = new Map<string, LocalItem>([
        [newPath, buildLocalFileItemFromStat(newPath, refreshedStat, refreshedFsPath)]
    ]);
    const uploadedSize: number = await ctx.runtime.executeUpload(
        newPath, freshLocalMap, ctx.now, fileIndex, ctx.totalFiles,
        new Map<string, RemoteItem>(), ctx.remoteDirCasingByLower, ctx.signal, ctx.customMatchers
    );
    recordTargetedFileTransfer(ctx, "upload", newPath, uploadedSize);
    addTaintedDirectoryChain(ctx.taintedDirsLower, newPath, false);
    return true;
}
