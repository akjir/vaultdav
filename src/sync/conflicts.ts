import type { Stat } from "obsidian";
import { log, redactSensitiveText } from "../log";
import {
    type CompiledIgnoreRule,
    type ConflictModalContext,
    type ConflictOutcome,
    type ConflictResolutionDecision,
    type ConflictResolutionHandler,
    type DownloadedFile,
    isSyncCancelledError,
    type LocalItem,
    type RemoteItem,
    type SyncAction,
    SyncCancelledError,
    type SyncLogEvent
} from "../types";
import { util } from "../utilities";
import {
    assertWithinMaxFileSize,
    exceedsMaxFileSize,
    getOversizedFileSize,
    hasCaseInsensitivePath,
    isOversizedFileSkipError,
    isSignalAborted,
    MAX_CHUNKED_FILE_SIZE_BYTES,
    OversizedFileSkipError,
    resolveLocalFsPath,
    resolveLocalWritePath,
    resolveMaxFileSizeBytes,
    resolveRemotePathCasing,
    statLocalPathSafe
} from "./engine_helpers";
import { writeLocalFileAndResolveMtime } from "./local_fs";
import {
    downloadContent,
    type TransferContext,
    uploadContent
} from "./transfers";

export interface ConflictContext extends TransferContext {
    readonly conflictPromptQueue: ConflictPromptQueue;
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
    readonly resolveConflictInteractive: ConflictResolutionHandler | null;
}

const RESERVED_CONFLICT_PATHS_BY_EXISTING_SET: WeakMap<
    Set<string>,
    Set<string>
> = new WeakMap<Set<string>, Set<string>>();

export class ConflictPromptQueue {
    private tail: Promise<void> = Promise.resolve();

    public async run<T>(
        task: () => Promise<T>,
        signal?: AbortSignal
    ): Promise<T> {
        util.throwIfAborted(signal);
        const previous: Promise<void> = this.tail;
        let release: () => void = (): void => undefined;
        const current: Promise<void> = new Promise<void>(
            (resolve: () => void): void => {
                release = resolve;
            }
        );
        this.tail = previous.then(
            () => current,
            () => current
        );
        try {
            await previous;
            util.throwIfAborted(signal);
            return await task();
        } finally {
            release();
        }
    }
}

export function bindPlanReservedConflictPaths(
    existingPaths: Set<string>,
    reservedPaths: Set<string>
): void {
    RESERVED_CONFLICT_PATHS_BY_EXISTING_SET.set(existingPaths, reservedPaths);
}

export async function executeConflict(
    ctx: ConflictContext,
    action: SyncAction,
    localMap: ReadonlyMap<string, LocalItem>,
    remoteMap: ReadonlyMap<string, RemoteItem>,
    existingPaths: Set<string>,
    now: number,
    fileIndex: number = 1,
    totalFiles: number = 1,
    remoteDirCasingByLower?: ReadonlyMap<string, string>,
    localDirFsPathByLower?: ReadonlyMap<string, string>,
    existingLowerPaths?: Set<string>,
    signal?: AbortSignal,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
    reservedConflictPaths?: Set<string>,
    onWarning?: (warning: SyncLogEvent) => void
): Promise<ConflictOutcome | null> {
    const normalizedPath: string = util.normalizeVaultPath(action.path);
    if (
        normalizedPath === "" ||
        util.isExcludedNormalizedPath(
            normalizedPath,
            ctx.configDirLower,
            customMatchers
        )
    ) {
        throw new Error(
            `Conflict resolution refused on invalid or excluded path: ${action.path}`
        );
    }
    const local: LocalItem | undefined = localMap.get(normalizedPath);
    const remote: RemoteItem | undefined = remoteMap.get(normalizedPath);
    if (local === undefined || remote === undefined) {
        return null;
    }
    if (local.isDirectory || remote.isDirectory) {
        throw new Error(
            `Conflict resolution refused on directory path: ${normalizedPath}`
        );
    }

    util.throwIfAborted(signal);
    const maxFileSizeBytes: number = resolveMaxFileSizeBytes(
        ctx.settings.maxFileSizeMB
    );
    const conflictOversizedSize: number | null = getOversizedFileSize(
        local,
        remote,
        maxFileSizeBytes
    );
    if (conflictOversizedSize !== null) {
        throw new OversizedFileSkipError(normalizedPath, conflictOversizedSize);
    }

    if (ctx.settings.conflictStrategy === "newest_wins") {
        return await executeNewestWinsConflict(
            ctx,
            normalizedPath,
            local,
            remote,
            localMap,
            remoteMap,
            now,
            fileIndex,
            totalFiles,
            remoteDirCasingByLower,
            localDirFsPathByLower,
            signal,
            customMatchers
        );
    }

    validateConflictMetadataSizes(normalizedPath, local, remote);

    const effectiveReserved: Set<string> | undefined =
        reservedConflictPaths ??
        RESERVED_CONFLICT_PATHS_BY_EXISTING_SET.get(existingPaths);
    const interactiveResolver: ConflictResolutionHandler | null =
        ctx.settings.conflictStrategy === "interactive"
            ? ctx.resolveConflictInteractive
            : null;
    const runBody = (): Promise<ConflictOutcome> =>
        executeBufferConflict(
            ctx,
            action,
            normalizedPath,
            local,
            remote,
            localMap,
            remoteMap,
            existingPaths,
            now,
            fileIndex,
            totalFiles,
            remoteDirCasingByLower,
            localDirFsPathByLower,
            existingLowerPaths,
            signal,
            customMatchers,
            effectiveReserved,
            interactiveResolver,
            onWarning
        );

    if (interactiveResolver !== null) {
        return await ctx.conflictPromptQueue.run(runBody, signal);
    }
    return await runBody();
}

async function executeBufferConflict(
    ctx: ConflictContext,
    action: SyncAction,
    normalizedPath: string,
    local: LocalItem,
    remote: RemoteItem,
    localMap: ReadonlyMap<string, LocalItem>,
    remoteMap: ReadonlyMap<string, RemoteItem>,
    existingPaths: Set<string>,
    now: number,
    fileIndex: number,
    totalFiles: number,
    remoteDirCasingByLower: ReadonlyMap<string, string> | undefined,
    localDirFsPathByLower: ReadonlyMap<string, string> | undefined,
    existingLowerPaths: Set<string> | undefined,
    signal: AbortSignal | undefined,
    customMatchers: ReadonlyArray<CompiledIgnoreRule> | undefined,
    reservedConflictPaths: Set<string> | undefined,
    interactiveResolver: ConflictResolutionHandler | null,
    onWarning: ((warning: SyncLogEvent) => void) | undefined
): Promise<ConflictOutcome> {
    util.throwIfAborted(signal);
    const maxFileSizeBytes: number = resolveMaxFileSizeBytes(
        ctx.settings.maxFileSizeMB
    );
    const localReadPath: string = resolveLocalFsPath(normalizedPath, local);
    const preReadStat: Stat | null = await statLocalPathSafe(
        ctx.vault.adapter,
        localReadPath
    );
    util.throwIfAborted(signal);
    if (preReadStat !== null) {
        if (preReadStat.type === "folder") {
            throw new Error(
                `Conflict resolution refused on directory path: ${normalizedPath}`
            );
        }
        assertWithinMaxFileSize(
            normalizedPath,
            preReadStat.size,
            maxFileSizeBytes
        );
        if (
            Number.isFinite(preReadStat.size) &&
            preReadStat.size > MAX_CHUNKED_FILE_SIZE_BYTES
        ) {
            throw new Error(
                `Conflict resolution refused on oversized local file (${preReadStat.size} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${normalizedPath}`
            );
        }
    }
    const rawLocalMtime: number =
        preReadStat !== null &&
        Number.isFinite(preReadStat.mtime) &&
        preReadStat.mtime > 0
            ? preReadStat.mtime
            : local.mtime;
    const resolvedLocalMtime: number = util.toSecondPrecision(rawLocalMtime);
    const remoteDownloadPath: string =
        util.normalizeVaultPath(remote.path) || normalizedPath;

    const [localResult, remoteResult]: [
        PromiseSettledResult<ArrayBuffer>,
        PromiseSettledResult<DownloadedFile>
    ] = await Promise.allSettled([
        ctx.vault.adapter.readBinary(localReadPath),
        downloadContent(
            ctx,
            remoteDownloadPath,
            normalizedPath,
            remote.size,
            fileIndex,
            totalFiles,
            remote.etag,
            signal
        )
    ]);
    if (
        signal?.aborted === true ||
        (localResult.status === "rejected" &&
            isSyncCancelledError(localResult.reason)) ||
        (remoteResult.status === "rejected" &&
            isSyncCancelledError(remoteResult.reason))
    ) {
        throw new SyncCancelledError();
    }
    if (localResult.status === "rejected") {
        throw localResult.reason;
    }
    if (remoteResult.status === "rejected") {
        if (isOversizedFileSkipError(remoteResult.reason)) {
            throw new OversizedFileSkipError(
                normalizedPath,
                Math.max(
                    localResult.value.byteLength,
                    remoteResult.reason.fileSize
                )
            );
        }
        throw remoteResult.reason;
    }

    const localBuffer: ArrayBuffer = localResult.value;
    const downloadedRemote: DownloadedFile = remoteResult.value;
    util.throwIfAborted(signal);

    const remoteBuffer: ArrayBuffer = downloadedRemote.content;
    const effectiveRemoteEtag: string =
        downloadedRemote.etag !== ""
            ? downloadedRemote.etag
            : util.normalizeEtag(remote.etag);
    const effectiveRemoteMtime: number =
        downloadedRemote.mtime > 0
            ? downloadedRemote.mtime
            : util.toSecondPrecision(remote.mtime);

    if (
        exceedsMaxFileSize(localBuffer.byteLength, maxFileSizeBytes) ||
        exceedsMaxFileSize(remoteBuffer.byteLength, maxFileSizeBytes)
    ) {
        throw new OversizedFileSkipError(
            normalizedPath,
            Math.max(localBuffer.byteLength, remoteBuffer.byteLength)
        );
    }
    if (
        localBuffer.byteLength > MAX_CHUNKED_FILE_SIZE_BYTES ||
        remoteBuffer.byteLength > MAX_CHUNKED_FILE_SIZE_BYTES
    ) {
        throw new Error(
            `Conflict resolution refused on oversized file buffer: ${normalizedPath}`
        );
    }

    if (
        localBuffer.byteLength === remoteBuffer.byteLength &&
        util.areArrayBuffersEqual(localBuffer, remoteBuffer)
    ) {
        ctx.stateStore.upsertRecord({
            etag: effectiveRemoteEtag,
            isDirectory: false,
            lastSyncTime: now,
            localMtime: resolvedLocalMtime,
            path: normalizedPath,
            remoteMtime: effectiveRemoteMtime,
            size: remoteBuffer.byteLength
        });
        return {
            bytesDownloaded: remoteBuffer.byteLength,
            bytesUploaded: 0,
            resolution: "identical",
            size: remoteBuffer.byteLength
        };
    }

    if (interactiveResolver !== null) {
        const modalContext: ConflictModalContext = {
            localContent: localBuffer,
            localMtime: resolvedLocalMtime,
            localSize: localBuffer.byteLength,
            path: normalizedPath,
            remoteContent: remoteBuffer,
            remoteMtime: effectiveRemoteMtime,
            remoteSize: remoteBuffer.byteLength
        };
        const decision: ConflictResolutionDecision =
            await invokeInteractiveResolver(
                interactiveResolver,
                modalContext,
                signal
            );
        const interactiveOutcome: ConflictOutcome | null =
            await executeInteractiveConflictChoice(
                ctx,
                decision,
                normalizedPath,
                localReadPath,
                localBuffer,
                resolvedLocalMtime,
                remoteBuffer,
                effectiveRemoteEtag,
                effectiveRemoteMtime,
                remoteMap,
                now,
                fileIndex,
                totalFiles,
                remoteDirCasingByLower,
                signal
            );
        if (interactiveOutcome !== null) {
            return interactiveOutcome;
        }
    }

    return await executeKeepBothConflict(
        ctx,
        action,
        normalizedPath,
        local,
        localReadPath,
        localBuffer,
        resolvedLocalMtime,
        remoteBuffer,
        effectiveRemoteEtag,
        effectiveRemoteMtime,
        localMap,
        remoteMap,
        existingPaths,
        now,
        fileIndex,
        totalFiles,
        remoteDirCasingByLower,
        localDirFsPathByLower,
        existingLowerPaths,
        signal,
        customMatchers,
        reservedConflictPaths,
        onWarning
    );
}

async function executeInteractiveConflictChoice(
    ctx: ConflictContext,
    decision: ConflictResolutionDecision,
    normalizedPath: string,
    localReadPath: string,
    localBuffer: ArrayBuffer,
    safeLocalMtime: number,
    remoteBuffer: ArrayBuffer,
    effectiveRemoteEtag: string,
    effectiveRemoteMtime: number,
    remoteMap: ReadonlyMap<string, RemoteItem>,
    now: number,
    fileIndex: number,
    totalFiles: number,
    remoteDirCasingByLower?: ReadonlyMap<string, string>,
    signal?: AbortSignal
): Promise<ConflictOutcome | null> {
    const maxFileSizeBytes: number = resolveMaxFileSizeBytes(
        ctx.settings.maxFileSizeMB
    );
    switch (decision.choice) {
        case "keep_local": {
            const remoteUploadPath: string = resolveRemotePathCasing(
                normalizedPath,
                remoteMap,
                remoteDirCasingByLower
            );
            const uploaded: RemoteItem = await uploadContent(
                ctx,
                remoteUploadPath,
                localBuffer,
                safeLocalMtime,
                fileIndex,
                totalFiles,
                signal
            );
            ctx.stateStore.upsertRecord({
                etag: util.normalizeEtag(uploaded.etag),
                isDirectory: false,
                lastSyncTime: now,
                localMtime: safeLocalMtime,
                path: normalizedPath,
                remoteMtime: util.toSecondPrecision(uploaded.mtime),
                size: localBuffer.byteLength
            });
            return {
                bytesDownloaded: remoteBuffer.byteLength,
                bytesUploaded: localBuffer.byteLength,
                resolution: "interactive_local",
                size: localBuffer.byteLength
            };
        }
        case "keep_remote": {
            const resolvedMainMtime: number =
                await writeLocalFileAndResolveMtime(
                    ctx,
                    localReadPath,
                    normalizedPath,
                    remoteBuffer,
                    effectiveRemoteMtime
                );
            ctx.stateStore.upsertRecord({
                etag: effectiveRemoteEtag,
                isDirectory: false,
                lastSyncTime: now,
                localMtime: resolvedMainMtime,
                path: normalizedPath,
                remoteMtime: effectiveRemoteMtime,
                size: remoteBuffer.byteLength
            });
            return {
                bytesDownloaded: remoteBuffer.byteLength,
                bytesUploaded: 0,
                resolution: "interactive_remote",
                size: remoteBuffer.byteLength
            };
        }
        case "merge": {
            if (!(decision.mergedContent instanceof ArrayBuffer)) {
                throw new Error(
                    `Interactive merge resolution missing valid ArrayBuffer content: ${normalizedPath}`
                );
            }
            const mergedContent: ArrayBuffer = decision.mergedContent;
            assertWithinMaxFileSize(
                normalizedPath,
                mergedContent.byteLength,
                maxFileSizeBytes
            );
            if (mergedContent.byteLength > MAX_CHUNKED_FILE_SIZE_BYTES) {
                throw new Error(
                    `Interactive merge content exceeds maximum allowed size (${mergedContent.byteLength} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${normalizedPath}`
                );
            }
            util.throwIfAborted(signal);
            const mergeMtime: number = util.toSecondPrecision(
                Number.isFinite(now) && now > 0 ? now : Date.now()
            );
            const resolvedMergedMtime: number =
                await writeLocalFileAndResolveMtime(
                    ctx,
                    localReadPath,
                    normalizedPath,
                    mergedContent,
                    mergeMtime
                );
            util.throwIfAborted(signal);
            const remoteUploadPath: string = resolveRemotePathCasing(
                normalizedPath,
                remoteMap,
                remoteDirCasingByLower
            );
            const uploaded: RemoteItem = await uploadContent(
                ctx,
                remoteUploadPath,
                mergedContent,
                resolvedMergedMtime,
                fileIndex,
                totalFiles,
                signal
            );
            ctx.stateStore.upsertRecord({
                etag: util.normalizeEtag(uploaded.etag),
                isDirectory: false,
                lastSyncTime: now,
                localMtime: resolvedMergedMtime,
                path: normalizedPath,
                remoteMtime: util.toSecondPrecision(uploaded.mtime),
                size: mergedContent.byteLength
            });
            return {
                bytesDownloaded: remoteBuffer.byteLength,
                bytesUploaded: mergedContent.byteLength,
                resolution: "interactive_merged",
                size: mergedContent.byteLength
            };
        }
        case "keep_both":
            util.throwIfAborted(signal);
            return null;
        default: {
            const exhaustive: never = decision.choice;
            throw new Error(
                `Unsupported interactive conflict choice: ${String(exhaustive)}`
            );
        }
    }
}

async function executeKeepBothConflict(
    ctx: ConflictContext,
    action: SyncAction,
    normalizedPath: string,
    local: LocalItem,
    localReadPath: string,
    localBuffer: ArrayBuffer,
    resolvedLocalMtime: number,
    remoteBuffer: ArrayBuffer,
    effectiveRemoteEtag: string,
    effectiveRemoteMtime: number,
    localMap: ReadonlyMap<string, LocalItem>,
    remoteMap: ReadonlyMap<string, RemoteItem>,
    existingPaths: Set<string>,
    now: number,
    fileIndex: number,
    totalFiles: number,
    remoteDirCasingByLower: ReadonlyMap<string, string> | undefined,
    localDirFsPathByLower: ReadonlyMap<string, string> | undefined,
    existingLowerPaths: Set<string> | undefined,
    signal: AbortSignal | undefined,
    customMatchers: ReadonlyArray<CompiledIgnoreRule> | undefined,
    reservedConflictPaths: Set<string> | undefined,
    onWarning: ((warning: SyncLogEvent) => void) | undefined
): Promise<ConflictOutcome> {
    existingPaths.add(normalizedPath);
    existingLowerPaths?.add(normalizedPath.toLowerCase());
    const normalizedPlannedConflict: string =
        action.conflictCopyPath !== undefined
            ? util.normalizeVaultPath(action.conflictCopyPath)
            : "";
    const plannedConflictLower: string =
        normalizedPlannedConflict.toLowerCase();
    const isPlannedConflictTaken: boolean =
        existingLowerPaths !== undefined
            ? existingLowerPaths.has(plannedConflictLower)
            : hasCaseInsensitivePath(existingPaths, normalizedPlannedConflict);
    const canUsePlannedConflictPath: boolean =
        normalizedPlannedConflict !== "" &&
        plannedConflictLower !== normalizedPath.toLowerCase() &&
        !util.isExcludedNormalizedPath(
            normalizedPlannedConflict,
            ctx.configDirLower,
            customMatchers
        ) &&
        ((reservedConflictPaths?.delete(normalizedPlannedConflict) ?? false) ||
            !isPlannedConflictTaken);
    const conflictPath: string = canUsePlannedConflictPath
        ? normalizedPlannedConflict
        : util.getConflictPath(
              normalizedPath,
              now,
              existingPaths,
              existingLowerPaths
          );
    if (util.isExcludedNormalizedPath(conflictPath, ctx.configDirLower)) {
        throw new Error(
            `Conflict copy refused on excluded path: ${conflictPath}`
        );
    }
    const isConflictCopyCustomIgnored: boolean = util.isExcludedNormalizedPath(
        conflictPath,
        ctx.configDirLower,
        customMatchers
    );
    existingPaths.add(conflictPath);
    existingLowerPaths?.add(conflictPath.toLowerCase());

    const localConflictWritePath: string = resolveLocalWritePath(
        conflictPath,
        localMap,
        localDirFsPathByLower
    );
    const parentDir: string = util.getParentPathNormalized(conflictPath);
    if (parentDir !== "") {
        const parentFsDir: string = util.getParentPathNormalized(
            localConflictWritePath
        );
        await ctx.createLocalDirectory(
            parentDir,
            parentFsDir,
            signal,
            customMatchers
        );
        util.throwIfAborted(signal);
    }

    const resolvedConflictMtime: number = await writeLocalFileAndResolveMtime(
        ctx,
        localConflictWritePath,
        conflictPath,
        localBuffer,
        resolvedLocalMtime,
        local.ctime
    );

    let conflictBytesUploaded: number = 0;
    if (isConflictCopyCustomIgnored) {
        const warningMsg: string = `Saved conflict copy locally without uploading because it matches ignore rules: ${redactSensitiveText(conflictPath)}`;
        log.warn(warningMsg);
        onWarning?.({
            isDirectory: false,
            kind: "warning",
            message: warningMsg,
            path: conflictPath
        });
    } else {
        const remoteConflictPath: string = resolveRemotePathCasing(
            conflictPath,
            remoteMap,
            remoteDirCasingByLower
        );
        const uploadedConflict: RemoteItem = await uploadContent(
            ctx,
            remoteConflictPath,
            localBuffer,
            resolvedLocalMtime,
            fileIndex,
            totalFiles,
            signal
        );
        ctx.stateStore.upsertRecord({
            etag: util.normalizeEtag(uploadedConflict.etag),
            isDirectory: false,
            lastSyncTime: now,
            localMtime: resolvedConflictMtime,
            path: conflictPath,
            remoteMtime: util.toSecondPrecision(uploadedConflict.mtime),
            size: localBuffer.byteLength
        });
        conflictBytesUploaded = localBuffer.byteLength;
    }

    util.throwIfAborted(signal);
    const resolvedMainMtime: number = await writeLocalFileAndResolveMtime(
        ctx,
        localReadPath,
        normalizedPath,
        remoteBuffer,
        effectiveRemoteMtime
    );

    ctx.stateStore.upsertRecord({
        etag: effectiveRemoteEtag,
        isDirectory: false,
        lastSyncTime: now,
        localMtime: resolvedMainMtime,
        path: normalizedPath,
        remoteMtime: effectiveRemoteMtime,
        size: remoteBuffer.byteLength
    });
    return {
        bytesDownloaded: remoteBuffer.byteLength,
        bytesUploaded: conflictBytesUploaded,
        conflictCopyPath: conflictPath,
        resolution: "keep_both",
        size: localBuffer.byteLength
    };
}

async function executeNewestWinsConflict(
    ctx: ConflictContext,
    normalizedPath: string,
    local: LocalItem,
    remote: RemoteItem,
    localMap: ReadonlyMap<string, LocalItem>,
    remoteMap: ReadonlyMap<string, RemoteItem>,
    now: number,
    fileIndex: number,
    totalFiles: number,
    remoteDirCasingByLower: ReadonlyMap<string, string> | undefined,
    localDirFsPathByLower: ReadonlyMap<string, string> | undefined,
    signal: AbortSignal | undefined,
    customMatchers: ReadonlyArray<CompiledIgnoreRule> | undefined
): Promise<ConflictOutcome> {
    if (
        util.toSecondPrecision(local.mtime) >=
        util.toSecondPrecision(remote.mtime)
    ) {
        const uploadedSize: number = await ctx.executeUpload(
            normalizedPath,
            localMap,
            now,
            fileIndex,
            totalFiles,
            remoteMap,
            remoteDirCasingByLower,
            signal,
            customMatchers
        );
        return {
            bytesDownloaded: 0,
            bytesUploaded: uploadedSize,
            resolution: "newest_wins_local",
            size: uploadedSize
        };
    }
    const downloadedSize: number = await ctx.executeDownload(
        normalizedPath,
        remoteMap,
        now,
        fileIndex,
        totalFiles,
        localMap,
        localDirFsPathByLower,
        signal,
        customMatchers
    );
    return {
        bytesDownloaded: downloadedSize,
        bytesUploaded: 0,
        resolution: "newest_wins_remote",
        size: downloadedSize
    };
}

async function invokeInteractiveResolver(
    resolver: ConflictResolutionHandler,
    modalContext: ConflictModalContext,
    signal?: AbortSignal
): Promise<ConflictResolutionDecision> {
    try {
        const decision: ConflictResolutionDecision = await resolver(
            modalContext,
            signal
        );
        util.throwIfAborted(signal);
        return decision;
    } catch (err: unknown) {
        if (isSyncCancelledError(err) || isSignalAborted(signal)) {
            throw new SyncCancelledError();
        }
        throw err;
    }
}

function validateConflictMetadataSizes(
    normalizedPath: string,
    local: LocalItem,
    remote: RemoteItem
): void {
    if (
        Number.isFinite(local.size) &&
        local.size > MAX_CHUNKED_FILE_SIZE_BYTES
    ) {
        throw new Error(
            `Conflict resolution refused on oversized local file (${local.size} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${normalizedPath}`
        );
    }
    if (
        Number.isFinite(remote.size) &&
        remote.size > MAX_CHUNKED_FILE_SIZE_BYTES
    ) {
        throw new Error(
            `Conflict resolution refused on oversized remote file (${remote.size} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${normalizedPath}`
        );
    }
}
