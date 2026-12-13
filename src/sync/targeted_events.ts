import type { ListedFiles, Stat, Vault } from "obsidian";
import { log, redactSensitiveText } from "../log";
import {
    type CompiledIgnoreRule,
    type ConflictOutcome,
    isSyncCancelledError,
    type LocalItem,
    type RemoteItem,
    type SkippedPathWarningTracker,
    type SyncAction,
    SyncCancelledError,
    type SyncLogEvent,
    type SyncResult,
    type SyncStateRecord,
    type VaultDavSettings
} from "../types";
import { util } from "../utilities";
import type { WebDavClient } from "../webdav/client";
import {
    addProtectedAndTaintedAncestors,
    addSafeNonNegativeInt,
    addTaintedDirectoryChain,
    appendBoundedWarning,
    buildLocalFileItemFromStat,
    exceedsMaxFileSize,
    isLocalModified,
    isMetadataEqual,
    isOversizedFileSkipError,
    isRemoteModified,
    isResultAborted,
    isSignalAborted,
    recordConflictOutcome,
    recordOversizedFileWarning,
    resolveRemotePathCasing,
    statLocalPathSafe
} from "./engine_helpers";
import type { SyncStateStore } from "./state";
import type { MovedDirPrefix } from "./targeted_order";

export interface FallbackDirDeleteEntry {
    afterPrefixIndex: number;
    path: string;
}

export interface TargetedSyncContext {
    allowMassDeletion: boolean;
    batchPaths: Set<string>;
    customMatchers: ReadonlyArray<CompiledIgnoreRule>;
    ensuredRemoteDirPromisesLower: Map<string, Promise<void>>;
    fallbackCaseOnlyDeleteDirs: FallbackDirDeleteEntry[];
    fallbackDeleteDirs: FallbackDirDeleteEntry[];
    maxFileSizeBytes: number;
    movedDirPrefixes: MovedDirPrefix[];
    now: number;
    oversizedTracker: SkippedPathWarningTracker;
    plannedFileDeletePathsLower: Set<string>;
    protectedDeleteDirsLower: Set<string>;
    remoteDirCasingByLower: Map<string, string>;
    result: SyncResult;
    runtime: TargetedSyncRuntime;
    signal?: AbortSignal;
    taintedDirsLower: Set<string>;
    totalFiles: number;
    totalTrackedFiles: number;
    typeConflictTracker: SkippedPathWarningTracker;
    warnedOversizedPathsLower: Set<string>;
}

export interface TargetedSyncRuntime {
    readonly client: WebDavClient;
    readonly configDirLower: string;
    readonly executeConflict: (
        action: SyncAction,
        localMap: ReadonlyMap<string, LocalItem>,
        remoteMap: ReadonlyMap<string, RemoteItem>,
        existingPaths: Set<string>,
        now: number,
        fileIndex?: number,
        totalFiles?: number,
        remoteDirCasingByLower?: ReadonlyMap<string, string>,
        localDirFsPathByLower?: ReadonlyMap<string, string>,
        existingLowerPaths?: Set<string>,
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
        reservedConflictPaths?: Set<string>,
        onWarning?: (warning: SyncLogEvent) => void
    ) => Promise<ConflictOutcome | null>;
    readonly executeDownload: (
        path: string,
        remoteMap: ReadonlyMap<string, RemoteItem>,
        now: number,
        fileIndex?: number,
        totalFiles?: number,
        localMap?: ReadonlyMap<string, LocalItem>,
        localDirFsPathByLower?: ReadonlyMap<string, string>,
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>
    ) => Promise<number>;
    readonly executeUpload: (
        path: string,
        localMap: ReadonlyMap<string, LocalItem>,
        now: number,
        fileIndex?: number,
        totalFiles?: number,
        remoteMap?: ReadonlyMap<string, RemoteItem>,
        remoteDirCasingByLower?: ReadonlyMap<string, string>,
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>
    ) => Promise<number>;
    readonly settings: VaultDavSettings;
    readonly stateStore: SyncStateStore;
    readonly vault: Vault;
}

export async function ensureRemoteAncestors(
    normalizedPath: string,
    ctx: TargetedSyncContext
): Promise<void> {
    for (const ancestor of util.getNormalizedFolderLevels(
        normalizedPath,
        false
    )) {
        util.throwIfAborted(ctx.signal);
        if (isResultAborted(ctx.result)) {
            return;
        }
        if (ctx.runtime.stateStore.getRecord(ancestor)?.isDirectory === true) {
            continue;
        }
        const lowerAncestor: string = ancestor.toLowerCase();
        const existingPromise: Promise<void> | undefined =
            ctx.ensuredRemoteDirPromisesLower.get(lowerAncestor);
        if (existingPromise !== undefined) {
            await existingPromise;
            continue;
        }
        const ensureTask: Promise<void> = (async (): Promise<void> => {
            const remoteAncestorPath: string = resolveRemotePathCasing(
                ancestor,
                undefined,
                ctx.remoteDirCasingByLower
            );
            await ctx.runtime.client.createDirectory(
                remoteAncestorPath,
                ctx.signal
            );
            addTaintedDirectoryChain(ctx.taintedDirsLower, ancestor, true);
            ctx.remoteDirCasingByLower.set(lowerAncestor, remoteAncestorPath);
            ctx.runtime.stateStore.upsertRecord({
                etag: "",
                isDirectory: true,
                lastSyncTime: ctx.now,
                localMtime: util.toSecondPrecision(ctx.now),
                path: ancestor,
                remoteMtime: util.toSecondPrecision(ctx.now),
                size: 0
            });
            ctx.result.summary.dirsCreatedRemote += 1;
            ctx.result.events.push({
                isDirectory: true,
                kind: "create_remote_dir",
                path: ancestor
            });
        })();
        ctx.ensuredRemoteDirPromisesLower.set(lowerAncestor, ensureTask);
        try {
            await ensureTask;
        } catch (err: unknown) {
            if (
                ctx.ensuredRemoteDirPromisesLower.get(lowerAncestor) ===
                ensureTask
            ) {
                ctx.ensuredRemoteDirPromisesLower.delete(lowerAncestor);
            }
            throw err;
        }
    }
}

export async function executeTargetedCaseOnlyDirDelete(
    remoteDirPath: string,
    ctx: TargetedSyncContext
): Promise<void> {
    util.throwIfAborted(ctx.signal);
    if (isResultAborted(ctx.result)) {
        return;
    }
    if (
        util.isExcludedNormalizedPath(
            remoteDirPath,
            ctx.runtime.configDirLower,
            ctx.customMatchers
        )
    ) {
        return;
    }
    if (ctx.protectedDeleteDirsLower.has(remoteDirPath.toLowerCase())) {
        addTaintedDirectoryChain(ctx.taintedDirsLower, remoteDirPath, true);
        return;
    }
    await ctx.runtime.client.deleteItem(remoteDirPath, true, ctx.signal);
    ctx.result.summary.deletedRemoteDirs += 1;
    ctx.result.events.push({
        isDirectory: true,
        kind: "delete_remote",
        path: remoteDirPath
    });
    addTaintedDirectoryChain(ctx.taintedDirsLower, remoteDirPath, true);
}

export async function executeTargetedCreateOrModify(
    normalizedPath: string,
    fileIndex: number,
    ctx: TargetedSyncContext,
    fsPath?: string
): Promise<boolean> {
    util.throwIfAborted(ctx.signal);
    if (isResultAborted(ctx.result)) {
        return false;
    }
    if (
        util.isExcludedNormalizedPath(
            normalizedPath,
            ctx.runtime.configDirLower,
            ctx.customMatchers
        )
    ) {
        return false;
    }
    const { effectiveFsPath, stat: localStat } = await statWithFsPathFallback(
        ctx.runtime.vault,
        normalizedPath,
        fsPath,
        ctx.signal
    );
    if (isResultAborted(ctx.result) || localStat === null) {
        return false;
    }
    const isDir: boolean = localStat.type === "folder";
    if (!isDir && exceedsMaxFileSize(localStat.size, ctx.maxFileSizeBytes)) {
        skipTargetedOversizedFile(normalizedPath, localStat.size, ctx);
        return false;
    }
    const remoteProbePath: string = resolveRemotePathCasing(
        normalizedPath,
        undefined,
        ctx.remoteDirCasingByLower
    );
    const remoteItem: RemoteItem | null = await ctx.runtime.client.statRemote(
        remoteProbePath,
        isDir,
        ctx.signal
    );
    util.throwIfAborted(ctx.signal);
    if (isResultAborted(ctx.result)) {
        return false;
    }
    const state: SyncStateRecord | undefined =
        ctx.runtime.stateStore.getRecord(normalizedPath);

    if (remoteItem !== null && remoteItem.isDirectory !== isDir) {
        if (
            appendBoundedWarning(
                ctx.typeConflictTracker,
                ctx.result.events,
                isDir,
                `Skipping path with file/directory type conflict: ${normalizedPath}`,
                normalizedPath
            )
        ) {
            ctx.result.summary.warnings += 1;
        }
        addProtectedAndTaintedAncestors(
            normalizedPath,
            ctx.protectedDeleteDirsLower,
            ctx.taintedDirsLower
        );
        addTaintedDirectoryChain(ctx.taintedDirsLower, normalizedPath, isDir);
        return false;
    }

    if (isDir) {
        await ensureRemoteAncestors(normalizedPath, ctx);
        if (isResultAborted(ctx.result)) {
            return false;
        }
        if (remoteItem === null) {
            const remoteDirPath: string = resolveRemotePathCasing(
                normalizedPath,
                undefined,
                ctx.remoteDirCasingByLower
            );
            await ctx.runtime.client.createDirectory(remoteDirPath, ctx.signal);
            ctx.remoteDirCasingByLower.set(
                normalizedPath.toLowerCase(),
                remoteDirPath
            );
            ctx.result.summary.dirsCreatedRemote += 1;
            ctx.result.events.push({
                isDirectory: true,
                kind: "create_remote_dir",
                path: normalizedPath
            });
        } else {
            const normRemoteDir: string =
                util.normalizeVaultPath(remoteItem.path) || normalizedPath;
            ctx.remoteDirCasingByLower.set(
                normalizedPath.toLowerCase(),
                normRemoteDir
            );
        }
        ctx.runtime.stateStore.upsertRecord({
            etag: "",
            isDirectory: true,
            lastSyncTime: ctx.now,
            localMtime: util.toSecondPrecision(ctx.now),
            path: normalizedPath,
            remoteMtime: util.toSecondPrecision(remoteItem?.mtime ?? ctx.now),
            size: 0
        });
        addTaintedDirectoryChain(ctx.taintedDirsLower, normalizedPath, true);
        return true;
    }

    if (
        remoteItem !== null &&
        exceedsMaxFileSize(remoteItem.size, ctx.maxFileSizeBytes)
    ) {
        const localSize: number = Number.isFinite(localStat.size)
            ? localStat.size
            : 0;
        skipTargetedOversizedFile(
            normalizedPath,
            Math.max(localSize, remoteItem.size),
            ctx
        );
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
    if (isResultAborted(ctx.result)) {
        return;
    }
    if (
        util.isExcludedNormalizedPath(
            normalizedPath,
            ctx.runtime.configDirLower,
            ctx.customMatchers
        )
    ) {
        return;
    }
    let existsLocally: boolean =
        await ctx.runtime.vault.adapter.exists(normalizedPath);
    util.throwIfAborted(ctx.signal);
    if (
        !existsLocally &&
        fsPath !== undefined &&
        fsPath !== normalizedPath
    ) {
        existsLocally = await ctx.runtime.vault.adapter.exists(fsPath);
        util.throwIfAborted(ctx.signal);
    }
    if (isResultAborted(ctx.result) || existsLocally) {
        return;
    }
    const state: SyncStateRecord | undefined =
        ctx.runtime.stateStore.getRecord(normalizedPath);
    if (state === undefined) {
        return;
    }
    if (
        isDirectory &&
        ctx.protectedDeleteDirsLower.has(normalizedPath.toLowerCase())
    ) {
        addTaintedDirectoryChain(ctx.taintedDirsLower, normalizedPath, true);
        return;
    }
    if (!isDirectory && exceedsMaxFileSize(state.size, ctx.maxFileSizeBytes)) {
        skipTargetedOversizedFile(normalizedPath, state.size, ctx);
        return;
    }
    const remoteDeletePath: string = resolveRemotePathCasing(
        normalizedPath,
        undefined,
        ctx.remoteDirCasingByLower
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
        if (
            appendBoundedWarning(
                ctx.typeConflictTracker,
                ctx.result.events,
                isDirectory,
                `Skipping remote delete due to file/directory type conflict: ${normalizedPath}`,
                normalizedPath
            )
        ) {
            ctx.result.summary.warnings += 1;
        }
        addProtectedAndTaintedAncestors(
            normalizedPath,
            ctx.protectedDeleteDirsLower,
            ctx.taintedDirsLower
        );
        addTaintedDirectoryChain(
            ctx.taintedDirsLower,
            normalizedPath,
            isDirectory
        );
        return;
    }
    if (isDirectory) {
        const targetRemoteDir: string =
            util.normalizeVaultPath(remoteItem.path) || remoteDeletePath;
        await ctx.runtime.client.deleteItem(targetRemoteDir, true, ctx.signal);
        ctx.runtime.stateStore.removeRecord(normalizedPath);
        ctx.result.summary.deletedRemoteDirs += 1;
        ctx.result.events.push({
            isDirectory: true,
            kind: "delete_remote",
            path: normalizedPath
        });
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
        const remoteMap: Map<string, RemoteItem> = new Map<string, RemoteItem>([
            [normalizedPath, remoteItem]
        ]);
        try {
            await executeTargetedDownload(
                normalizedPath,
                remoteMap,
                undefined,
                fileIndex,
                ctx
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
    const expectedDeleteEtag: string = util.normalizeEtag(
        remoteItem.etag || state.etag
    );
    await ctx.runtime.client.deleteItem(
        targetRemoteFile,
        false,
        ctx.signal,
        expectedDeleteEtag !== "" ? expectedDeleteEtag : undefined
    );
    ctx.runtime.stateStore.removeRecord(normalizedPath);
    ctx.result.deletedRemote += 1;
    ctx.result.summary.deletedRemote += 1;
    ctx.result.events.push({
        isDirectory: false,
        kind: "delete_remote",
        path: normalizedPath
    });
    addTaintedDirectoryChain(ctx.taintedDirsLower, normalizedPath, false);
}

export function recordTargetedError(
    path: string,
    isDirectory: boolean,
    err: unknown,
    ctx: TargetedSyncContext,
    secondaryPath?: string
): void {
    addProtectedAndTaintedAncestors(
        path,
        ctx.protectedDeleteDirsLower,
        ctx.taintedDirsLower
    );
    addTaintedDirectoryChain(ctx.taintedDirsLower, path, isDirectory);
    if (secondaryPath !== undefined && secondaryPath !== "") {
        addProtectedAndTaintedAncestors(
            secondaryPath,
            ctx.protectedDeleteDirsLower,
            ctx.taintedDirsLower
        );
        addTaintedDirectoryChain(
            ctx.taintedDirsLower,
            secondaryPath,
            isDirectory
        );
    }
    const msg: string = err instanceof Error ? err.message : String(err);
    const safeMsg: string = redactSensitiveText(msg);
    log.error(`Targeted sync failed for ${path}: ${safeMsg}`);
    ctx.result.errors.push(`${path}: ${safeMsg}`);
    ctx.result.summary.errors += 1;
    ctx.result.events.push({
        isDirectory,
        kind: "error",
        message: safeMsg,
        path
    });
}

export function recordTargetedOversizedWarning(
    path: string,
    size: number,
    ctx: TargetedSyncContext
): void {
    const lowerPath: string = path.toLowerCase();
    if (ctx.warnedOversizedPathsLower.has(lowerPath)) {
        return;
    }
    ctx.warnedOversizedPathsLower.add(lowerPath);
    if (
        recordOversizedFileWarning(
            path,
            size,
            ctx.oversizedTracker,
            ctx.result.events
        )
    ) {
        ctx.result.summary.warnings += 1;
    }
}

export function skipTargetedOversizedFile(
    path: string,
    size: number,
    ctx: TargetedSyncContext
): void {
    ctx.runtime.stateStore.removeRecord(path);
    addProtectedAndTaintedAncestors(
        path,
        ctx.protectedDeleteDirsLower,
        ctx.taintedDirsLower
    );
    recordTargetedOversizedWarning(path, size, ctx);
}

export async function statWithFsPathFallback(
    vault: Vault,
    normalizedPath: string,
    fsPath: string | undefined,
    signal?: AbortSignal
): Promise<{ effectiveFsPath: string | undefined; stat: Stat | null }> {
    let localStat: Stat | null = await statLocalPathSafe(
        vault.adapter,
        normalizedPath
    );
    util.throwIfAborted(signal);
    let effectiveFsPath: string | undefined = undefined;
    if (
        localStat === null &&
        fsPath !== undefined &&
        fsPath !== normalizedPath
    ) {
        localStat = await statLocalPathSafe(vault.adapter, fsPath);
        util.throwIfAborted(signal);
        if (localStat !== null) {
            effectiveFsPath = fsPath;
        }
    }
    return { effectiveFsPath, stat: localStat };
}

async function executeTargetedConflict(
    normalizedPath: string,
    localMap: ReadonlyMap<string, LocalItem>,
    remoteMap: ReadonlyMap<string, RemoteItem>,
    fileIndex: number,
    ctx: TargetedSyncContext
): Promise<void> {
    const existingPaths: Set<string> = new Set<string>(ctx.batchPaths);
    ctx.runtime.stateStore.forEachRecord(
        (_record: Readonly<SyncStateRecord>, key: string): void => {
            existingPaths.add(key);
        }
    );
    const parentDir: string = util.getParentPathNormalized(normalizedPath);
    if (typeof ctx.runtime.vault.adapter.list === "function") {
        try {
            util.throwIfAborted(ctx.signal);
            const listed: ListedFiles =
                await ctx.runtime.vault.adapter.list(parentDir);
            util.throwIfAborted(ctx.signal);
            for (const siblingFile of listed.files) {
                const normSibling: string =
                    util.normalizeVaultPath(siblingFile);
                if (normSibling !== "") {
                    existingPaths.add(normSibling);
                }
            }
            for (const siblingFolder of listed.folders) {
                const normSibling: string =
                    util.normalizeVaultPath(siblingFolder);
                if (normSibling !== "") {
                    existingPaths.add(normSibling);
                }
            }
        } catch (listErr: unknown) {
            if (isSyncCancelledError(listErr) || isSignalAborted(ctx.signal)) {
                throw isSyncCancelledError(listErr)
                    ? listErr
                    : new SyncCancelledError();
            }
            log.warn(
                `Failed to list sibling paths in ${parentDir || "/"}:`,
                listErr
            );
        }
    }
    const existingPathsLower: Set<string> = new Set<string>();
    for (const existingPath of existingPaths) {
        existingPathsLower.add(existingPath.toLowerCase());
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
        undefined,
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
        return;
    }
    recordConflictOutcome(
        outcome,
        normalizedPath,
        ctx.result,
        ctx.taintedDirsLower
    );
}

async function executeTargetedDownload(
    normalizedPath: string,
    remoteMap: ReadonlyMap<string, RemoteItem>,
    localMap: ReadonlyMap<string, LocalItem> | undefined,
    fileIndex: number,
    ctx: TargetedSyncContext
): Promise<void> {
    const downloadedSize: number = await ctx.runtime.executeDownload(
        normalizedPath,
        remoteMap,
        ctx.now,
        fileIndex,
        ctx.totalFiles,
        localMap,
        undefined,
        ctx.signal,
        ctx.customMatchers
    );
    ctx.result.downloaded += 1;
    ctx.result.summary.downloaded += 1;
    ctx.result.summary.bytesDownloaded = addSafeNonNegativeInt(
        ctx.result.summary.bytesDownloaded,
        downloadedSize
    );
    ctx.result.events.push({
        isDirectory: false,
        kind: "download",
        path: normalizedPath,
        size: downloadedSize
    });
}

async function executeTargetedFileTransfer(
    normalizedPath: string,
    localStat: Stat,
    effectiveFsPath: string | undefined,
    remoteItem: RemoteItem | null,
    state: SyncStateRecord | undefined,
    fileIndex: number,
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
    if (remoteItem !== null) {
        remoteMap.set(normalizedPath, remoteItem);
        if (state === undefined) {
            if (isMetadataEqual(localItem, remoteItem)) {
                ctx.runtime.stateStore.upsertRecord({
                    etag: util.normalizeEtag(remoteItem.etag),
                    isDirectory: false,
                    lastSyncTime: ctx.now,
                    localMtime: util.toSecondPrecision(localItem.mtime),
                    path: normalizedPath,
                    remoteMtime: util.toSecondPrecision(remoteItem.mtime),
                    size: remoteItem.size
                });
                return;
            }
            await executeTargetedConflict(
                normalizedPath,
                localMap,
                remoteMap,
                fileIndex,
                ctx
            );
            return;
        }
        const localMod: boolean = isLocalModified(localItem, state);
        const remoteMod: boolean = isRemoteModified(remoteItem, state);
        if (!localMod && !remoteMod) {
            return;
        }
        if (!localMod && remoteMod) {
            await executeTargetedDownload(
                normalizedPath,
                remoteMap,
                localMap,
                fileIndex,
                ctx
            );
            return;
        }
        if (localMod && remoteMod) {
            await executeTargetedConflict(
                normalizedPath,
                localMap,
                remoteMap,
                fileIndex,
                ctx
            );
            return;
        }
    }

    await ensureRemoteAncestors(normalizedPath, ctx);
    if (isResultAborted(ctx.result)) {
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
    ctx.result.uploaded += 1;
    ctx.result.summary.uploaded += 1;
    ctx.result.summary.bytesUploaded = addSafeNonNegativeInt(
        ctx.result.summary.bytesUploaded,
        uploadedSize
    );
    ctx.result.events.push({
        isDirectory: false,
        kind: "upload",
        path: normalizedPath,
        size: uploadedSize
    });
    addTaintedDirectoryChain(ctx.taintedDirsLower, normalizedPath, false);
}
