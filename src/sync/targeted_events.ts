import type { ListedFiles, Stat, Vault } from "obsidian";
import { log, redactSensitiveText } from "../log";
import { sanitizeSyncDirection } from "../settings_schema";
import {
    type CompiledIgnoreRule,
    type ConfigSyncOptions,
    type ConflictOutcome,
    isSyncCancelledError,
    type LocalItem,
    type RemoteItem,
    type SkippedPathWarningTracker,
    type SyncAction,
    SyncCancelledError,
    type SyncDirection,
    type SyncLogEvent,
    type SyncResult,
    type SyncStateRecord,
    type VaultDavSettings
} from "../types";
import { util } from "../utilities";
import type { WebDavClient } from "../webdav/client";
import {
    addProtectedAndTaintedAncestors,
    addTaintedDirectoryChain,
    appendBoundedWarning,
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
    recordOversizedFileWarning,
    recordRemoteModifiedDeleteWarning,
    resolveRemotePathCasing,
    statLocalPathSafe,
    type SyncTransferExecutors
} from "./engine_helpers";
import type { SyncStateStore } from "./state";
import { addSafeNonNegativeInt } from "./storage";
import type { MovedDirPrefix } from "./targeted_order";

export interface FallbackDirDeleteEntry {
    afterPrefixIndex: number;
    fsPath?: string;
    path: string;
}

export interface TargetedSyncContext {
    allowMassDeletion: boolean;
    batchPaths: Set<string>;
    conflictExistingPaths: Set<string> | null;
    conflictExistingPathsLower: Set<string> | null;
    customMatchers: ReadonlyArray<CompiledIgnoreRule>;
    ensuredRemoteDirPromisesLower: Map<string, Promise<void>>;
    fallbackCaseOnlyDeleteDirs: FallbackDirDeleteEntry[];
    fallbackDeleteDirs: FallbackDirDeleteEntry[];
    listedConflictParentsLower: Map<string, Promise<void>>;
    maxFileSizeBytes: number;
    movedDirPrefixes: MovedDirPrefix[];
    now: number;
    oversizedTracker: SkippedPathWarningTracker;
    phase1DirRenameCount: number;
    plannedFileDeletePathsLower: Set<string>;
    protectedDeleteDirsLower: Set<string>;
    remoteDirCasingByLower: Map<string, string>;
    remoteModifiedDeleteTracker: SkippedPathWarningTracker;
    result: SyncResult;
    runtime: TargetedSyncRuntime;
    signal?: AbortSignal;
    staleCaseOnlyRemoteDirCasingByLower: Map<string, string>;
    stateChildrenByParentLower: Map<string, Map<string, string>> | null;
    taintedDirsLower: Set<string>;
    totalFiles: number;
    totalTrackedFiles: number;
    typeConflictTracker: SkippedPathWarningTracker;
    warnedOversizedPathsLower: Set<string>;
}

export interface TargetedSyncRuntime extends SyncTransferExecutors {
    readonly client: WebDavClient;
    readonly configDirLower: string;
    readonly configSyncOptions?: Readonly<ConfigSyncOptions>;
    readonly settings: VaultDavSettings;
    readonly stateStore: SyncStateStore;
    readonly vault: Vault;
}

export function addPathToStateChildrenIndex(
    index: Map<string, Map<string, string>>,
    path: string
): void {
    let child: string = path;
    while (child !== "") {
        const parent: string = util.getParentPathNormalized(child);
        if (parent === "") {
            break;
        }
        const parentLower: string = parent.toLowerCase();
        const childLower: string = child.toLowerCase();
        let bucket: Map<string, string> | undefined = index.get(parentLower);
        if (bucket === undefined) {
            bucket = new Map<string, string>();
            index.set(parentLower, bucket);
        }
        const alreadyLinked: boolean = bucket.has(childLower);
        bucket.set(childLower, child);
        if (alreadyLinked) {
            break;
        }
        child = parent;
    }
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
            util.throwIfAborted(ctx.signal);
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
            util.throwIfAborted(ctx.signal);
            addTaintedDirectoryChain(ctx.taintedDirsLower, ancestor, true);
            ctx.remoteDirCasingByLower.set(lowerAncestor, remoteAncestorPath);
            upsertTargetedDirRecord(ctx, ancestor, ctx.now);
            recordTargetedDirEvent(ctx, "create_remote_dir", ancestor);
        })();
        ctx.ensuredRemoteDirPromisesLower.set(lowerAncestor, ensureTask);
        try {
            await ensureTask;
        } finally {
            if (
                ctx.ensuredRemoteDirPromisesLower.get(lowerAncestor) ===
                ensureTask
            ) {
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
        )
    ) {
        addTaintedDirectoryChain(ctx.taintedDirsLower, remoteDirPath, true);
        return;
    }
    if (ctx.protectedDeleteDirsLower.has(remoteDirPath.toLowerCase())) {
        addTaintedDirectoryChain(ctx.taintedDirsLower, remoteDirPath, true);
        return;
    }
    await ctx.runtime.client.deleteItem(remoteDirPath, true, ctx.signal);
    recordTargetedDirEvent(ctx, "delete_remote", remoteDirPath);
    addTaintedDirectoryChain(ctx.taintedDirsLower, remoteDirPath, true);
}

export async function executeTargetedCreateOrModify(
    normalizedPath: string,
    fileIndex: number,
    ctx: TargetedSyncContext,
    fsPath?: string
): Promise<boolean> {
    util.throwIfAborted(ctx.signal);
    if (shouldSkipTargetedPath(normalizedPath, ctx)) {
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
            recordTargetedDirEvent(ctx, "create_remote_dir", normalizedPath);
        } else {
            const normRemoteDir: string =
                util.normalizeVaultPath(remoteItem.path) || normalizedPath;
            ctx.remoteDirCasingByLower.set(
                normalizedPath.toLowerCase(),
                normRemoteDir
            );
        }
        upsertTargetedDirRecord(ctx, normalizedPath, remoteItem?.mtime ?? ctx.now);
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
        if (
            sanitizeSyncDirection(ctx.runtime.settings.syncDirection) ===
            "upload_only"
        ) {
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
    const expectedDeleteEtag: string =
        util.normalizeEtag(remoteItem.etag) || util.normalizeEtag(state.etag);
    await deleteRemoteFileItem(
        ctx.runtime.client,
        targetRemoteFile,
        ctx.signal,
        expectedDeleteEtag,
        remoteItem.isWeakEtag === true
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

export function resolveTargetedRemoteSourcePath(
    normalizedPath: string,
    isDirectory: boolean,
    ctx: TargetedSyncContext
): string {
    if (ctx.staleCaseOnlyRemoteDirCasingByLower.size > 0) {
        const levels: string[] = util.getNormalizedFolderLevels(normalizedPath, isDirectory);
        for (let i: number = levels.length - 1; i >= 0; i -= 1) {
            const level: string | undefined = levels[i];
            if (level === undefined) {
                continue;
            }
            const levelLower: string = level.toLowerCase();
            const staleCasing: string | undefined =
                ctx.staleCaseOnlyRemoteDirCasingByLower.get(levelLower);
            if (staleCasing !== undefined) {
                const normStale: string = util.normalizeVaultPath(staleCasing);
                if (normStale !== "" && normStale.toLowerCase() === levelLower) {
                    return `${normStale}${normalizedPath.slice(level.length)}`;
                }
            }
        }
    }
    return resolveRemotePathCasing(normalizedPath, undefined, ctx.remoteDirCasingByLower);
}

export async function statWithFsPathFallback(
    vault: Vault,
    normalizedPath: string,
    fsPath: string | undefined,
    signal?: AbortSignal
): Promise<{ effectiveFsPath: string | undefined; stat: Stat | null }> {
    let localStat: Stat | null = await statLocalPathSafe(vault.adapter, normalizedPath);
    util.throwIfAborted(signal);
    let effectiveFsPath: string | undefined = undefined;
    if (localStat === null && fsPath !== undefined && fsPath !== normalizedPath) {
        localStat = await statLocalPathSafe(vault.adapter, fsPath);
        util.throwIfAborted(signal);
        if (localStat !== null) {
            effectiveFsPath = fsPath;
        }
    }
    return { effectiveFsPath, stat: localStat };
}

export function taintTargetedCancelPaths(
    ctx: TargetedSyncContext,
    primaryPath: string,
    isDirectory: boolean,
    effectiveOldPath?: string,
    originalOldPath?: string
): void {
    addTaintedDirectoryChain(ctx.taintedDirsLower, primaryPath, isDirectory);
    if (effectiveOldPath !== undefined) {
        addTaintedDirectoryChain(ctx.taintedDirsLower, effectiveOldPath, isDirectory);
    }
    if (originalOldPath !== undefined && originalOldPath !== effectiveOldPath) {
        addTaintedDirectoryChain(ctx.taintedDirsLower, originalOldPath, isDirectory);
    }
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
            const listed: ListedFiles =
                await ctx.runtime.vault.adapter.list(parentDir);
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
            throw isSyncCancelledError(listErr)
                ? listErr
                : new SyncCancelledError();
        }
        if (isOwner) {
            log.warn(
                `Failed to list sibling paths in ${parentDir || "/"}:`,
                listErr
            );
        }
    }
    util.throwIfAborted(ctx.signal);
}

async function executeTargetedConflict(
    normalizedPath: string,
    localMap: ReadonlyMap<string, LocalItem>,
    remoteMap: ReadonlyMap<string, RemoteItem>,
    fileIndex: number,
    ctx: TargetedSyncContext
): Promise<void> {
    if (
        ctx.conflictExistingPaths === null ||
        ctx.conflictExistingPathsLower === null
    ) {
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
    await ensureConflictParentListed(
        util.getParentPathNormalized(normalizedPath),
        existingPaths,
        existingPathsLower,
        ctx
    );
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
    recordTargetedFileTransfer(ctx, "download", normalizedPath, downloadedSize);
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
        const syncDirection: SyncDirection = sanitizeSyncDirection(
            ctx.runtime.settings.syncDirection
        );
        const handled: boolean = await resolveTargetedExistingRemoteFile(
            normalizedPath,
            localItem,
            remoteItem,
            state,
            localMap,
            remoteMap,
            fileIndex,
            syncDirection,
            ctx
        );
        util.throwIfAborted(ctx.signal);
        if (handled) {
            return;
        }
    }

    await ensureRemoteAncestors(normalizedPath, ctx);
    util.throwIfAborted(ctx.signal);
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
    recordTargetedFileTransfer(ctx, "upload", normalizedPath, uploadedSize);
    addTaintedDirectoryChain(ctx.taintedDirsLower, normalizedPath, false);
}

function recordTargetedDirEvent(
    ctx: TargetedSyncContext,
    kind: "create_remote_dir" | "delete_remote",
    path: string
): void {
    if (kind === "create_remote_dir") {
        ctx.result.summary.dirsCreatedRemote += 1;
    } else {
        ctx.result.summary.deletedRemoteDirs += 1;
    }
    ctx.result.events.push({ isDirectory: true, kind, path });
}

function recordTargetedFileTransfer(
    ctx: TargetedSyncContext,
    kind: "download" | "upload",
    path: string,
    size: number
): void {
    if (kind === "download") {
        ctx.result.downloaded += 1;
        ctx.result.summary.downloaded += 1;
        ctx.result.summary.bytesDownloaded = addSafeNonNegativeInt(
            ctx.result.summary.bytesDownloaded,
            size
        );
    } else {
        ctx.result.uploaded += 1;
        ctx.result.summary.uploaded += 1;
        ctx.result.summary.bytesUploaded = addSafeNonNegativeInt(
            ctx.result.summary.bytesUploaded,
            size
        );
    }
    ctx.result.events.push({ isDirectory: false, kind, path, size });
}

function recordTargetedRemoteModifiedDeleteSkip(
    normalizedPath: string,
    ctx: TargetedSyncContext
): void {
    ctx.runtime.stateStore.removeRecord(normalizedPath);
    if (
        recordRemoteModifiedDeleteWarning(
            normalizedPath,
            ctx.remoteModifiedDeleteTracker,
            ctx.result.events
        )
    ) {
        ctx.result.summary.warnings += 1;
    }
}

function recordTargetedTypeConflict(
    normalizedPath: string,
    isDirectory: boolean,
    message: string,
    ctx: TargetedSyncContext
): void {
    if (
        appendBoundedWarning(
            ctx.typeConflictTracker,
            ctx.result.events,
            isDirectory,
            message,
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
    addTaintedDirectoryChain(ctx.taintedDirsLower, normalizedPath, isDirectory);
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
    ctx: TargetedSyncContext
): Promise<boolean> {
    if (state === undefined) {
        if (isMetadataEqual(localItem, remoteItem)) {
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
        await executeTargetedConflict(
            normalizedPath,
            localMap,
            remoteMap,
            fileIndex,
            ctx
        );
        return true;
    }
    const localMod: boolean = isLocalModified(localItem, state);
    const remoteMod: boolean = isRemoteModified(remoteItem, state);
    if (!localMod && !remoteMod) {
        return true;
    }
    if (!localMod && remoteMod) {
        if (syncDirection === "upload_only") {
            addTaintedDirectoryChain(ctx.taintedDirsLower, normalizedPath, false);
            return true;
        }
        await executeTargetedDownload(
            normalizedPath,
            remoteMap,
            localMap,
            fileIndex,
            ctx
        );
        return true;
    }
    if (localMod && remoteMod) {
        if (syncDirection === "upload_only") {
            return false;
        }
        await executeTargetedConflict(
            normalizedPath,
            localMap,
            remoteMap,
            fileIndex,
            ctx
        );
        return true;
    }
    return false;
}

function shouldSkipTargetedPath(
    normalizedPath: string,
    ctx: TargetedSyncContext
): boolean {
    return (
        isResultAborted(ctx.result) ||
        util.isExcludedNormalizedPath(
            normalizedPath,
            ctx.runtime.configDirLower,
            ctx.customMatchers,
            ctx.runtime.configSyncOptions
        )
    );
}

function skipTargetedOversizedFile(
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

function upsertTargetedDirRecord(
    ctx: TargetedSyncContext,
    path: string,
    remoteMtime: number
): void {
    ctx.runtime.stateStore.upsertRecord({
        etag: "",
        isDirectory: true,
        lastSyncTime: ctx.now,
        localMtime: util.toSecondPrecision(ctx.now),
        path,
        remoteMtime: util.toSecondPrecision(remoteMtime),
        size: 0
    });
    if (ctx.stateChildrenByParentLower !== null) {
        addPathToStateChildrenIndex(ctx.stateChildrenByParentLower, path);
    }
}
