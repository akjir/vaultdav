import type { ListedFiles, Stat } from "obsidian";
import { log } from "../log";
import { sanitizeSyncDirection } from "../settings_schema";
import {
    type ConflictOutcome,
    isSyncCancelledError,
    type LocalItem,
    type RemoteItem,
    type SyncAction,
    SyncCancelledError,
    type SyncDirection,
    type SyncLogEvent,
    type SyncStateRecord
} from "../types";
import { util } from "../utilities";
import {
    addProtectedAndTaintedAncestors,
    addTaintedDirectoryChain,
    buildLocalFileItemFromStat,
    deleteRemoteFileItem,
    exceedsMaxFileSize,
    isLocalModified,
    isMetadataEqual,
    isOversizedFileSkipError,
    isRemoteModified,
    isResultAborted,
    isSignalAborted,
    recordConflictOutcome,
    resolveLocalFsPath,
    resolveRemotePathCasing
} from "./engine_helpers";
import {
    buildLocalDirFsPathMap,
    type FallbackDirDeleteEntry,
    isDownloadOnlySyncDirection,
    recordTargetedDirEvent,
    recordTargetedFileTransfer,
    recordTargetedRemoteModifiedDeleteSkip,
    recordTargetedTypeConflict,
    resolveRemoteDirPathCasing,
    resolveTargetedRemoteSourcePath,
    shouldSkipTargetedPath,
    skipTargetedOversizedFile,
    statWithFsPathFallback,
    type TargetedSyncContext,
    type TargetedSyncRuntime,
    upsertTargetedDirRecord
} from "./targeted_context";

export type {
    FallbackDirDeleteEntry,
    TargetedSyncContext,
    TargetedSyncRuntime
};

export interface TargetedCreateOrModifyOptions {
    readonly explicitNoLocalEdit?: boolean;
    readonly forceLocalModified?: boolean;
    readonly preprobed?: TargetedPreprobedItem;
    readonly useExactDirCasing?: boolean;
}

export interface TargetedPreprobedItem {
    readonly effectiveFsPath: string | undefined;
    readonly localStat: Stat;
    readonly remoteItem: RemoteItem | null;
}

export async function deleteAndRecordTargetedRemoteFile(
    remoteFilePath: string,
    expectedDeleteEtag: string,
    expectedEtagIsWeak: boolean,
    ctx: TargetedSyncContext,
    stateRecordPathToRemove?: string
): Promise<void> {
    if (isDownloadOnlySyncDirection(ctx)) {
        return;
    }
    await deleteRemoteFileItem(
        ctx.runtime.client,
        remoteFilePath,
        ctx.signal,
        expectedDeleteEtag,
        expectedEtagIsWeak
    );
    const hasStatePath: boolean =
        stateRecordPathToRemove !== undefined && stateRecordPathToRemove !== "";
    if (hasStatePath && stateRecordPathToRemove !== undefined) {
        ctx.runtime.stateStore.removeRecord(stateRecordPathToRemove);
    }
    const eventPath: string =
        hasStatePath && stateRecordPathToRemove !== undefined
            ? stateRecordPathToRemove
            : remoteFilePath;
    ctx.result.deletedRemote += 1;
    ctx.result.summary.deletedRemote += 1;
    ctx.result.events.push({ isDirectory: false, kind: "delete_remote", path: eventPath });
    addTaintedDirectoryChain(ctx.taintedDirsLower, eventPath, false);
}

export async function ensureRemoteAncestors(
    normalizedPath: string,
    ctx: TargetedSyncContext
): Promise<void> {
    if (isDownloadOnlySyncDirection(ctx)) {
        return;
    }
    for (const ancestor of util.getNormalizedFolderLevels(normalizedPath, false)) {
        util.throwIfAborted(ctx.signal);
        if (isResultAborted(ctx.result)) {
            return;
        }
        const remoteAncestorPath: string = resolveRemoteDirPathCasing(
            ancestor,
            ctx.remoteDirCasingByLower
        );
        const existingRecord: SyncStateRecord | undefined =
            ctx.runtime.stateStore.getRecord(ancestor);
        if (
            existingRecord?.isDirectory === true &&
            existingRecord.path === remoteAncestorPath
        ) {
            continue;
        }
        const lowerAncestor: string = ancestor.toLowerCase();
        const existingPromise: Promise<void> | undefined =
            ctx.ensuredRemoteDirPromisesLower.get(lowerAncestor);
        if (existingPromise !== undefined) {
            await existingPromise;
            util.throwIfAborted(ctx.signal);
            continue;
        }
        const ensureTask: Promise<void> = (async (): Promise<void> => {
            const targetRemoteDir: string = resolveRemoteDirPathCasing(
                ancestor,
                ctx.remoteDirCasingByLower
            );
            await ctx.runtime.client.createDirectory(targetRemoteDir, ctx.signal);
            addTaintedDirectoryChain(ctx.taintedDirsLower, ancestor, true);
            ctx.remoteDirCasingByLower.set(lowerAncestor, targetRemoteDir);
            upsertTargetedDirRecord(ctx, targetRemoteDir, ctx.now);
            recordTargetedDirEvent(ctx, "create_remote_dir", ancestor);
            util.throwIfAborted(ctx.signal);
        })();
        ctx.ensuredRemoteDirPromisesLower.set(lowerAncestor, ensureTask);
        try {
            await ensureTask;
        } finally {
            if (ctx.ensuredRemoteDirPromisesLower.get(lowerAncestor) === ensureTask) {
                ctx.ensuredRemoteDirPromisesLower.delete(lowerAncestor);
            }
        }
        util.throwIfAborted(ctx.signal);
    }
}

export async function executeTargetedCaseOnlyDirDelete(
    remoteDirPath: string,
    ctx: TargetedSyncContext
): Promise<void> {
    util.throwIfAborted(ctx.signal);
    if (shouldSkipTargetedPath(remoteDirPath, ctx)) {
        return;
    }
    if (
        util.isConfigDirProtectedRootPath(
            remoteDirPath,
            ctx.runtime.configDirLower,
            ctx.runtime.configSyncOptions
        ) ||
        ctx.protectedDeleteDirsLower.has(remoteDirPath.toLowerCase())
    ) {
        addTaintedDirectoryChain(ctx.taintedDirsLower, remoteDirPath, true);
        return;
    }
    await ctx.runtime.client.deleteItem(remoteDirPath, true, ctx.signal);
    recordTargetedDirEvent(ctx, "delete_remote", remoteDirPath);
    addTaintedDirectoryChain(ctx.taintedDirsLower, remoteDirPath, true);
}

export async function executeTargetedConflict(
    normalizedPath: string,
    localMap: ReadonlyMap<string, LocalItem>,
    remoteMap: ReadonlyMap<string, RemoteItem>,
    fileIndex: number,
    ctx: TargetedSyncContext
): Promise<ConflictOutcome | null> {
    if (ctx.conflictExistingPaths === null || ctx.conflictExistingPathsLower === null) {
        const existingPaths: Set<string> = new Set<string>(ctx.batchPaths);
        ctx.runtime.stateStore.forEachRecord(
            (_record: Readonly<SyncStateRecord>, key: string): void => {
                existingPaths.add(key);
            }
        );
        const existingPathsLower: Set<string> = new Set<string>();
        for (const existingPath of existingPaths) {
            existingPathsLower.add(existingPath.toLowerCase());
        }
        ctx.conflictExistingPaths = existingPaths;
        ctx.conflictExistingPathsLower = existingPathsLower;
    }
    const existingPaths: Set<string> = ctx.conflictExistingPaths;
    const existingPathsLower: Set<string> = ctx.conflictExistingPathsLower;
    const localItem: LocalItem | undefined = localMap.get(normalizedPath);
    const localFsPath: string | undefined = localItem?.fsPath;
    const localDirFsPathByLower: Map<string, string> | undefined = buildLocalDirFsPathMap(
        normalizedPath,
        localFsPath
    );
    const parentDirToList: string =
        localFsPath !== undefined
            ? util.getParentPathNormalized(resolveLocalFsPath(normalizedPath, localItem))
            : util.getParentPathNormalized(normalizedPath);
    await ensureConflictParentListed(parentDirToList, existingPaths, existingPathsLower, ctx);
    if (isResultAborted(ctx.result)) {
        return null;
    }
    const action: SyncAction = {
        depth: util.countNormalizedPathDepth(normalizedPath),
        isDirectory: false,
        path: normalizedPath,
        type: "conflict"
    };
    const outcome: ConflictOutcome | null = await ctx.runtime.executeConflict(
        action,
        localMap,
        remoteMap,
        existingPaths,
        ctx.now,
        fileIndex,
        ctx.totalFiles,
        ctx.remoteDirCasingByLower,
        localDirFsPathByLower,
        existingPathsLower,
        ctx.signal,
        ctx.customMatchers,
        undefined,
        (warning: SyncLogEvent): void => {
            ctx.result.events.push(warning);
            ctx.result.summary.warnings += 1;
        }
    );
    if (outcome === null) {
        addTaintedDirectoryChain(ctx.taintedDirsLower, normalizedPath, false);
        return null;
    }
    recordConflictOutcome(outcome, normalizedPath, ctx.result, ctx.taintedDirsLower);
    return outcome;
}

export async function executeTargetedCreateOrModify(
    normalizedPath: string,
    fileIndex: number,
    ctx: TargetedSyncContext,
    fsPath?: string,
    options?: TargetedCreateOrModifyOptions
): Promise<boolean> {
    util.throwIfAborted(ctx.signal);
    if (shouldSkipTargetedPath(normalizedPath, ctx)) {
        return false;
    }
    const preprobed: TargetedPreprobedItem | undefined = options?.preprobed;
    const { effectiveFsPath, stat: localStat } =
        preprobed !== undefined
            ? { effectiveFsPath: preprobed.effectiveFsPath, stat: preprobed.localStat }
            : await statWithFsPathFallback(ctx.runtime.vault, normalizedPath, fsPath, ctx.signal);
    if (isResultAborted(ctx.result) || localStat === null) {
        return false;
    }
    const isDir: boolean = localStat.type === "folder";
    if (
        !isDir &&
        util.isConfigDirProtectedRootPath(
            normalizedPath,
            ctx.runtime.configDirLower,
            ctx.runtime.configSyncOptions
        )
    ) {
        addTaintedDirectoryChain(ctx.taintedDirsLower, normalizedPath, true);
        return false;
    }
    if (!isDir && exceedsMaxFileSize(localStat.size, ctx.maxFileSizeBytes)) {
        skipTargetedOversizedFile(normalizedPath, localStat.size, ctx);
        return false;
    }
    let remoteItem: RemoteItem | null = null;
    if (preprobed !== undefined) {
        remoteItem = preprobed.remoteItem;
    } else {
        const remoteProbePath: string =
            isDir && options?.useExactDirCasing !== true
                ? resolveRemoteDirPathCasing(
                      normalizedPath,
                      ctx.remoteDirCasingByLower
                  )
                : resolveRemotePathCasing(
                      normalizedPath,
                      undefined,
                      ctx.remoteDirCasingByLower
                  );
        remoteItem = await ctx.runtime.client.statRemote(remoteProbePath, isDir, ctx.signal);
        util.throwIfAborted(ctx.signal);
        if (isResultAborted(ctx.result)) {
            return false;
        }
    }
    const state: SyncStateRecord | undefined = ctx.runtime.stateStore.getRecord(normalizedPath);

    if (remoteItem !== null && remoteItem.isDirectory !== isDir) {
        recordTargetedTypeConflict(
            normalizedPath,
            isDir,
            `Skipping path with file/directory type conflict: ${normalizedPath}`,
            ctx
        );
        return false;
    }

    if (isDir) {
        await ensureRemoteAncestors(normalizedPath, ctx);
        util.throwIfAborted(ctx.signal);
        if (isResultAborted(ctx.result) || isDownloadOnlySyncDirection(ctx)) {
            return false;
        }
        let resolvedRemoteDirPath: string = normalizedPath;
        if (remoteItem === null) {
            resolvedRemoteDirPath =
                options?.useExactDirCasing === true
                    ? resolveRemotePathCasing(
                          normalizedPath,
                          undefined,
                          ctx.remoteDirCasingByLower
                      )
                    : resolveRemoteDirPathCasing(
                          normalizedPath,
                          ctx.remoteDirCasingByLower
                      );
            await ctx.runtime.client.createDirectory(resolvedRemoteDirPath, ctx.signal);
            ctx.remoteDirCasingByLower.set(normalizedPath.toLowerCase(), resolvedRemoteDirPath);
            recordTargetedDirEvent(ctx, "create_remote_dir", normalizedPath);
        } else {
            resolvedRemoteDirPath =
                util.normalizeVaultPath(remoteItem.path) || normalizedPath;
            ctx.remoteDirCasingByLower.set(normalizedPath.toLowerCase(), resolvedRemoteDirPath);
        }
        upsertTargetedDirRecord(ctx, resolvedRemoteDirPath, remoteItem?.mtime ?? ctx.now);
        addTaintedDirectoryChain(ctx.taintedDirsLower, normalizedPath, true);
        return true;
    }

    if (remoteItem !== null && exceedsMaxFileSize(remoteItem.size, ctx.maxFileSizeBytes)) {
        const localSize: number = Number.isFinite(localStat.size) ? localStat.size : 0;
        skipTargetedOversizedFile(normalizedPath, Math.max(localSize, remoteItem.size), ctx);
        return false;
    }

    try {
        await executeTargetedFileTransfer(
            normalizedPath,
            localStat,
            effectiveFsPath,
            remoteItem,
            state,
            fileIndex,
            options?.forceLocalModified === true,
            options?.explicitNoLocalEdit === true,
            ctx
        );
        return true;
    } catch (err: unknown) {
        if (isOversizedFileSkipError(err)) {
            skipTargetedOversizedFile(normalizedPath, err.fileSize, ctx);
            return false;
        }
        throw err;
    }
}

export async function executeTargetedDelete(
    normalizedPath: string,
    isDirectory: boolean,
    fileIndex: number,
    ctx: TargetedSyncContext,
    fsPath?: string
): Promise<void> {
    util.throwIfAborted(ctx.signal);
    if (shouldSkipTargetedPath(normalizedPath, ctx)) {
        return;
    }
    if (
        util.isConfigDirProtectedRootPath(
            normalizedPath,
            ctx.runtime.configDirLower,
            ctx.runtime.configSyncOptions
        )
    ) {
        addTaintedDirectoryChain(ctx.taintedDirsLower, normalizedPath, true);
        return;
    }
    let existsLocally: boolean = await ctx.runtime.vault.adapter.exists(normalizedPath);
    util.throwIfAborted(ctx.signal);
    if (!existsLocally && fsPath !== undefined && fsPath !== normalizedPath) {
        existsLocally = await ctx.runtime.vault.adapter.exists(fsPath);
        util.throwIfAborted(ctx.signal);
    }
    if (isResultAborted(ctx.result) || existsLocally) {
        return;
    }
    const state: SyncStateRecord | undefined = ctx.runtime.stateStore.getRecord(normalizedPath);
    if (state === undefined) {
        return;
    }
    if (isDirectory && ctx.protectedDeleteDirsLower.has(normalizedPath.toLowerCase())) {
        addTaintedDirectoryChain(ctx.taintedDirsLower, normalizedPath, true);
        return;
    }
    if (!isDirectory && exceedsMaxFileSize(state.size, ctx.maxFileSizeBytes)) {
        skipTargetedOversizedFile(normalizedPath, state.size, ctx);
        return;
    }
    const remoteDeletePath: string = resolveTargetedRemoteSourcePath(
        normalizedPath,
        isDirectory,
        ctx
    );
    const remoteItem: RemoteItem | null = await ctx.runtime.client.statRemote(
        remoteDeletePath,
        isDirectory,
        ctx.signal
    );
    util.throwIfAborted(ctx.signal);
    if (isResultAborted(ctx.result)) {
        return;
    }
    if (remoteItem === null) {
        if (
            (!isDirectory && !state.isDirectory) ||
            !ctx.runtime.stateStore.hasDescendants(normalizedPath)
        ) {
            ctx.runtime.stateStore.removeRecord(normalizedPath);
        }
        return;
    }
    if (remoteItem.isDirectory !== isDirectory) {
        recordTargetedTypeConflict(
            normalizedPath,
            isDirectory,
            `Skipping remote delete due to file/directory type conflict: ${normalizedPath}`,
            ctx
        );
        return;
    }
    if (isDirectory) {
        if (!state.isDirectory) {
            recordTargetedTypeConflict(
                normalizedPath,
                true,
                `Skipping remote directory delete because sync state tracks a file: ${normalizedPath}`,
                ctx
            );
            return;
        }
        if (isDownloadOnlySyncDirection(ctx)) {
            return;
        }
        const targetRemoteDir: string =
            util.normalizeVaultPath(remoteItem.path) || remoteDeletePath;
        await ctx.runtime.client.deleteItem(targetRemoteDir, true, ctx.signal);
        ctx.runtime.stateStore.removeRecord(normalizedPath);
        recordTargetedDirEvent(ctx, "delete_remote", normalizedPath);
        addTaintedDirectoryChain(ctx.taintedDirsLower, normalizedPath, true);
        return;
    }
    if (exceedsMaxFileSize(remoteItem.size, ctx.maxFileSizeBytes)) {
        skipTargetedOversizedFile(normalizedPath, remoteItem.size, ctx);
        return;
    }
    if (isRemoteModified(remoteItem, state)) {
        addProtectedAndTaintedAncestors(
            normalizedPath,
            ctx.protectedDeleteDirsLower,
            ctx.taintedDirsLower
        );
        if (sanitizeSyncDirection(ctx.runtime.settings.syncDirection) === "upload_only") {
            recordTargetedRemoteModifiedDeleteSkip(normalizedPath, ctx);
            return;
        }
        const remoteMap: Map<string, RemoteItem> = new Map<string, RemoteItem>([
            [normalizedPath, remoteItem]
        ]);
        try {
            await executeTargetedDownload(
                normalizedPath,
                remoteMap,
                new Map<string, LocalItem>(),
                fileIndex,
                ctx,
                fsPath
            );
        } catch (err: unknown) {
            if (isOversizedFileSkipError(err)) {
                skipTargetedOversizedFile(normalizedPath, err.fileSize, ctx);
                return;
            }
            throw err;
        }
        return;
    }
    const targetRemoteFile: string =
        util.normalizeVaultPath(remoteItem.path) || remoteDeletePath;
    const expectedDeleteEtag: string =
        util.normalizeEtag(remoteItem.etag) || util.normalizeEtag(state.etag);
    await deleteAndRecordTargetedRemoteFile(
        targetRemoteFile,
        expectedDeleteEtag,
        remoteItem.isWeakEtag === true,
        ctx,
        normalizedPath
    );
}

export async function executeTargetedDownload(
    normalizedPath: string,
    remoteMap: ReadonlyMap<string, RemoteItem>,
    localMap: ReadonlyMap<string, LocalItem> | undefined,
    fileIndex: number,
    ctx: TargetedSyncContext,
    fsPath?: string
): Promise<void> {
    const effectiveFsPath: string | undefined =
        localMap?.get(normalizedPath)?.fsPath ?? fsPath;
    const localDirFsPathByLower: Map<string, string> | undefined = buildLocalDirFsPathMap(
        normalizedPath,
        effectiveFsPath
    );
    const downloadedSize: number = await ctx.runtime.executeDownload(
        normalizedPath,
        remoteMap,
        ctx.now,
        fileIndex,
        ctx.totalFiles,
        localMap,
        localDirFsPathByLower,
        ctx.signal,
        ctx.customMatchers
    );
    recordTargetedFileTransfer(ctx, "download", normalizedPath, downloadedSize);
}

async function ensureConflictParentListed(
    parentDir: string,
    existingPaths: Set<string>,
    existingPathsLower: Set<string>,
    ctx: TargetedSyncContext
): Promise<void> {
    if (typeof ctx.runtime.vault.adapter.list !== "function") {
        return;
    }
    const parentDirLower: string = parentDir.toLowerCase();
    let listTask: Promise<void> | undefined =
        ctx.listedConflictParentsLower.get(parentDirLower);
    const isOwner: boolean = listTask === undefined;
    if (listTask === undefined) {
        listTask = (async (): Promise<void> => {
            util.throwIfAborted(ctx.signal);
            const listed: ListedFiles = await ctx.runtime.vault.adapter.list(parentDir);
            util.throwIfAborted(ctx.signal);
            for (const entry of [...listed.files, ...listed.folders]) {
                const normSibling: string = util.normalizeVaultPath(entry);
                if (normSibling !== "") {
                    existingPaths.add(normSibling);
                    existingPathsLower.add(normSibling.toLowerCase());
                }
            }
        })();
        ctx.listedConflictParentsLower.set(parentDirLower, listTask);
    }
    try {
        await listTask;
    } catch (listErr: unknown) {
        if (ctx.listedConflictParentsLower.get(parentDirLower) === listTask) {
            ctx.listedConflictParentsLower.delete(parentDirLower);
        }
        if (isSyncCancelledError(listErr) || isSignalAborted(ctx.signal)) {
            throw isSyncCancelledError(listErr) ? listErr : new SyncCancelledError();
        }
        if (isOwner) {
            log.warn(`Failed to list sibling paths in ${parentDir || "/"}:`, listErr);
        }
    }
    util.throwIfAborted(ctx.signal);
}

async function executeTargetedFileTransfer(
    normalizedPath: string,
    localStat: Stat,
    effectiveFsPath: string | undefined,
    remoteItem: RemoteItem | null,
    state: SyncStateRecord | undefined,
    fileIndex: number,
    forceLocalModified: boolean,
    explicitNoLocalEdit: boolean,
    ctx: TargetedSyncContext
): Promise<void> {
    const localItem: LocalItem = buildLocalFileItemFromStat(
        normalizedPath,
        localStat,
        effectiveFsPath
    );
    const localMap: Map<string, LocalItem> = new Map<string, LocalItem>([
        [normalizedPath, localItem]
    ]);
    const remoteMap: Map<string, RemoteItem> = new Map<string, RemoteItem>();
    const syncDirection: SyncDirection = sanitizeSyncDirection(
        ctx.runtime.settings.syncDirection
    );
    if (remoteItem !== null) {
        remoteMap.set(normalizedPath, remoteItem);
        const handled: boolean = await resolveTargetedExistingRemoteFile(
            normalizedPath,
            localItem,
            remoteItem,
            state,
            localMap,
            remoteMap,
            fileIndex,
            syncDirection,
            forceLocalModified,
            ctx
        );
        util.throwIfAborted(ctx.signal);
        if (handled) {
            return;
        }
    } else if (
        state !== undefined &&
        !state.isDirectory &&
        explicitNoLocalEdit &&
        syncDirection === "bidirectional" &&
        !isLocalModified(localItem, state)
    ) {
        await reconcileTargetedRemoteDeletion(normalizedPath, localItem, ctx);
        return;
    }

    await ensureRemoteAncestors(normalizedPath, ctx);
    util.throwIfAborted(ctx.signal);
    if (isResultAborted(ctx.result) || isDownloadOnlySyncDirection(ctx)) {
        return;
    }
    const uploadedSize: number = await ctx.runtime.executeUpload(
        normalizedPath,
        localMap,
        ctx.now,
        fileIndex,
        ctx.totalFiles,
        remoteMap,
        ctx.remoteDirCasingByLower,
        ctx.signal,
        ctx.customMatchers
    );
    recordTargetedFileTransfer(ctx, "upload", normalizedPath, uploadedSize);
    addTaintedDirectoryChain(ctx.taintedDirsLower, normalizedPath, false);
}

async function reconcileTargetedRemoteDeletion(
    normalizedPath: string,
    localItem: LocalItem,
    ctx: TargetedSyncContext
): Promise<void> {
    if (isResultAborted(ctx.result)) {
        return;
    }
    if (typeof ctx.runtime.deleteLocalItem !== "function") {
        addTaintedDirectoryChain(ctx.taintedDirsLower, normalizedPath, false);
        return;
    }
    await ctx.runtime.deleteLocalItem(
        normalizedPath,
        false,
        resolveLocalFsPath(normalizedPath, localItem),
        ctx.signal,
        ctx.customMatchers,
        localItem.size,
        localItem.mtime
    );
    ctx.runtime.stateStore.removeRecord(normalizedPath);
    ctx.result.deletedLocal += 1;
    ctx.result.summary.deletedLocal += 1;
    ctx.result.events.push({
        isDirectory: false,
        kind: "delete_local",
        path: normalizedPath
    });
    addTaintedDirectoryChain(ctx.taintedDirsLower, normalizedPath, false);
    util.throwIfAborted(ctx.signal);
}

async function resolveTargetedExistingRemoteFile(
    normalizedPath: string,
    localItem: LocalItem,
    remoteItem: RemoteItem,
    state: SyncStateRecord | undefined,
    localMap: ReadonlyMap<string, LocalItem>,
    remoteMap: ReadonlyMap<string, RemoteItem>,
    fileIndex: number,
    syncDirection: SyncDirection,
    forceLocalModified: boolean,
    ctx: TargetedSyncContext
): Promise<boolean> {
    if (state === undefined) {
        if (!forceLocalModified && isMetadataEqual(localItem, remoteItem)) {
            const remoteFileId: string | undefined =
                util.normalizeRemoteFileId(remoteItem.remoteFileId);
            ctx.runtime.stateStore.upsertRecord({
                etag: util.normalizeEtag(remoteItem.etag),
                isDirectory: false,
                lastSyncTime: ctx.now,
                localMtime: util.toSecondPrecision(localItem.mtime),
                path: normalizedPath,
                ...(remoteFileId !== undefined ? { remoteFileId } : {}),
                remoteMtime: util.toSecondPrecision(remoteItem.mtime),
                size: remoteItem.size
            });
            return true;
        }
        if (syncDirection === "upload_only") {
            return false;
        }
        await executeTargetedConflict(normalizedPath, localMap, remoteMap, fileIndex, ctx);
        return true;
    }
    const localMod: boolean = forceLocalModified || isLocalModified(localItem, state);
    const remoteMod: boolean = isRemoteModified(remoteItem, state);
    if (!localMod && !remoteMod) {
        return true;
    }
    if (!localMod && remoteMod) {
        if (syncDirection === "upload_only") {
            addTaintedDirectoryChain(ctx.taintedDirsLower, normalizedPath, false);
            return true;
        }
        await executeTargetedDownload(normalizedPath, remoteMap, localMap, fileIndex, ctx);
        return true;
    }
    if (localMod && remoteMod) {
        if (syncDirection === "upload_only") {
            return false;
        }
        await executeTargetedConflict(normalizedPath, localMap, remoteMap, fileIndex, ctx);
        return true;
    }
    return false;
}
