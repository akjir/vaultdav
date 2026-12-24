import { log, redactSensitiveText } from "../log";
import { sanitizeSyncDirection } from "../settings_schema";
import type {
    CompiledIgnoreRule,
    ConflictOutcome,
    ConflictResolutionDecision,
    DownloadedFile,
    LocalItem,
    RemoteItem,
    SyncAction,
    SyncDirection,
    SyncLogEvent
} from "../types";
import { util } from "../utilities";
import { MAX_CHUNKED_FILE_SIZE_BYTES } from "../webdav/transfers";
import {
    executeInteractiveConflictChoice,
    executeLazyInteractiveConflictChoice,
    isOversizedForInteractiveDiff,
    promptInteractiveConflict,
    promptLazyInteractiveConflict
} from "./conflict_interactive";
import {
    assertLocalUnchangedBeforeConflictWrite,
    type ConflictBufferData,
    type ConflictContext,
    type ConflictLocalSnapshot,
    ConflictPromptQueue,
    type ConflictRunParams,
    isLargeBufferConflict,
    loadConflictBufferData,
    prepareConflictLocalSnapshot,
    type PreparedConflictBuffers,
    requireConflictBuffer,
    shouldUseSequentialKeepBoth,
    uploadAndRecordConflictFile,
    upsertConflictFileState,
    validateConflictMetadataSizes
} from "./conflict_io";
import {
    bindPlanReservedConflictPaths,
    getPlanReservedConflictPaths,
    resolveAvailableConflictCopyPath,
    type ResolvedConflictCopyPath
} from "./conflict_paths";
import {
    assertWithinMaxFileSize,
    getOversizedFileSize,
    OversizedFileSkipError,
    resolveMaxFileSizeBytes
} from "./engine_helpers";
import { writeLocalFileAndResolveMtime } from "./local_fs";
import { downloadContent } from "./transfers";

export { bindPlanReservedConflictPaths, type ConflictContext, ConflictPromptQueue };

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
        util.isExcludedNormalizedPath(normalizedPath, ctx.configDirLower, customMatchers, ctx.configSyncOptions)
    ) {
        throw new Error(`Conflict resolution refused on invalid or excluded path: ${action.path}`);
    }
    if (util.isConfigDirProtectedRootPath(normalizedPath, ctx.configDirLower, ctx.configSyncOptions)) {
        throw new Error(`Conflict resolution refused on protected configuration directory: ${normalizedPath}`);
    }
    const local: LocalItem | undefined = localMap.get(normalizedPath);
    const remote: RemoteItem | undefined = remoteMap.get(normalizedPath);
    if (local === undefined || remote === undefined) {
        return null;
    }
    if (local.isDirectory || remote.isDirectory) {
        throw new Error(`Conflict resolution refused on directory path: ${normalizedPath}`);
    }

    util.throwIfAborted(signal);
    const oversizedSize: number | null = getOversizedFileSize(
        local,
        remote,
        resolveMaxFileSizeBytes(ctx.settings.maxFileSizeMB)
    );
    if (oversizedSize !== null) {
        throw new OversizedFileSkipError(normalizedPath, oversizedSize);
    }

    const syncDirection: SyncDirection = sanitizeSyncDirection(ctx.settings.syncDirection);
    if (syncDirection === "upload_only") {
        const uploadedSize: number = await ctx.executeUpload(
            normalizedPath, localMap, now, fileIndex, totalFiles,
            remoteMap, remoteDirCasingByLower, signal, customMatchers
        );
        return {
            bytesDownloaded: 0,
            bytesUploaded: uploadedSize,
            resolution: "newest_wins_local",
            size: uploadedSize
        };
    }

    const params: ConflictRunParams = {
        action,
        customMatchers,
        existingLowerPaths,
        existingPaths,
        fileIndex,
        interactiveResolver:
            syncDirection === "download_only"
                ? null
                : ctx.settings.conflictStrategy === "interactive"
                  ? ctx.resolveConflictInteractive
                  : null,
        local,
        localDirFsPathByLower,
        localMap,
        normalizedPath,
        now,
        onWarning,
        remote,
        remoteDirCasingByLower,
        remoteMap,
        reservedConflictPaths: reservedConflictPaths ?? getPlanReservedConflictPaths(existingPaths),
        signal,
        syncDirection,
        totalFiles
    };

    if (syncDirection !== "download_only" && ctx.settings.conflictStrategy === "newest_wins") {
        return await executeNewestWinsConflict(ctx, params);
    }

    validateConflictMetadataSizes(normalizedPath, local, remote);
    const runBody = (): Promise<ConflictOutcome> => executeBufferConflict(ctx, params);
    if (params.interactiveResolver !== null) {
        return await ctx.conflictPromptQueue.run(runBody, signal);
    }
    if (ctx.largeConflictGate !== undefined && isLargeBufferConflict(local, remote)) {
        return await ctx.largeConflictGate.run(1, runBody, signal);
    }
    return await runBody();
}

async function executeBufferConflict(
    ctx: ConflictContext,
    params: ConflictRunParams
): Promise<ConflictOutcome> {
    const localSnapshot: ConflictLocalSnapshot =
        await prepareConflictLocalSnapshot(ctx, params);

    if (
        params.interactiveResolver !== null &&
        isOversizedForInteractiveDiff(localSnapshot, params.remote)
    ) {
        const decision: ConflictResolutionDecision =
            await promptLazyInteractiveConflict(
                params.interactiveResolver,
                params,
                localSnapshot
            );
        const lazyOutcome: ConflictOutcome | null =
            await executeLazyInteractiveConflictChoice(
                ctx,
                decision,
                params,
                localSnapshot
            );
        if (lazyOutcome !== null) {
            return lazyOutcome;
        }
        return await executeKeepBothAfterLocalSnapshot(
            ctx,
            params,
            localSnapshot
        );
    }

    if (
        params.interactiveResolver === null &&
        shouldUseSequentialKeepBoth(localSnapshot, params.local, params.remote)
    ) {
        return await executeSequentialKeepBothConflict(
            ctx,
            params,
            localSnapshot
        );
    }

    const prepared: PreparedConflictBuffers = await loadConflictBufferData(
        ctx,
        params,
        localSnapshot
    );
    if (prepared.kind === "identical") {
        return prepared.outcome;
    }
    const buffers: ConflictBufferData = prepared.buffers;

    if (params.interactiveResolver !== null) {
        const decision: ConflictResolutionDecision =
            await promptInteractiveConflict(
                params.interactiveResolver,
                params.normalizedPath,
                buffers,
                params.signal
            );
        const interactiveOutcome: ConflictOutcome | null =
            await executeInteractiveConflictChoice(
                ctx,
                decision,
                params,
                buffers
            );
        if (interactiveOutcome !== null) {
            return interactiveOutcome;
        }
        return await executeKeepBothConflict(ctx, params, buffers, true);
    }

    return await executeKeepBothConflict(ctx, params, buffers, false);
}

async function executeKeepBothAfterLocalSnapshot(
    ctx: ConflictContext,
    params: ConflictRunParams,
    localSnapshot: ConflictLocalSnapshot
): Promise<ConflictOutcome> {
    if (shouldUseSequentialKeepBoth(localSnapshot, params.local, params.remote)) {
        return await executeSequentialKeepBothConflict(
            ctx,
            params,
            localSnapshot
        );
    }
    const prepared: PreparedConflictBuffers = await loadConflictBufferData(
        ctx,
        params,
        localSnapshot
    );
    if (prepared.kind === "identical") {
        return prepared.outcome;
    }
    return await executeKeepBothConflict(ctx, params, prepared.buffers, false);
}

async function executeKeepBothConflict(
    ctx: ConflictContext,
    params: ConflictRunParams,
    buffers: ConflictBufferData,
    localCheckedAfterLoad: boolean
): Promise<ConflictOutcome> {
    if (!localCheckedAfterLoad) {
        await assertLocalUnchangedBeforeConflictWrite(ctx, params, buffers);
    }
    const resolvedCopy: ResolvedConflictCopyPath = await resolveAvailableConflictCopyPath(ctx, params);
    const conflictBytesUploaded: number = await persistConflictCopy(ctx, params, buffers, resolvedCopy);
    buffers.localBuffer = null;

    util.throwIfAborted(params.signal);
    await assertLocalUnchangedBeforeConflictWrite(ctx, params, buffers);
    let remoteBuffer: ArrayBuffer | null = requireConflictBuffer(
        buffers.remoteBuffer, "remote", params.normalizedPath
    );
    const resolvedMainMtime: number = await writeLocalFileAndResolveMtime(
        ctx, buffers.localReadPath, params.normalizedPath, remoteBuffer, buffers.effectiveRemoteMtime
    );
    remoteBuffer = null;
    buffers.remoteBuffer = null;

    upsertConflictFileState(
        ctx, params.normalizedPath, buffers.effectiveRemoteEtag, params.now,
        resolvedMainMtime, buffers.effectiveRemoteMtime, buffers.remoteByteLength,
        util.normalizeRemoteFileId(params.remote.remoteFileId)
    );
    return {
        bytesDownloaded: buffers.remoteByteLength,
        bytesUploaded: conflictBytesUploaded,
        conflictCopyPath: resolvedCopy.conflictPath,
        resolution: "keep_both",
        size: buffers.localByteLength
    };
}

async function executeNewestWinsConflict(
    ctx: ConflictContext,
    params: ConflictRunParams
): Promise<ConflictOutcome> {
    if (util.toSecondPrecision(params.local.mtime) >= util.toSecondPrecision(params.remote.mtime)) {
        const uploadedSize: number = await ctx.executeUpload(
            params.normalizedPath, params.localMap, params.now, params.fileIndex, params.totalFiles,
            params.remoteMap, params.remoteDirCasingByLower, params.signal, params.customMatchers
        );
        return {
            bytesDownloaded: 0,
            bytesUploaded: uploadedSize,
            resolution: "newest_wins_local",
            size: uploadedSize
        };
    }
    const downloadedSize: number = await ctx.executeDownload(
        params.normalizedPath, params.remoteMap, params.now, params.fileIndex, params.totalFiles,
        params.localMap, params.localDirFsPathByLower, params.signal, params.customMatchers
    );
    return {
        bytesDownloaded: downloadedSize,
        bytesUploaded: 0,
        resolution: "newest_wins_remote",
        size: downloadedSize
    };
}

async function executeSequentialKeepBothConflict(
    ctx: ConflictContext,
    params: ConflictRunParams,
    localSnapshot: ConflictLocalSnapshot
): Promise<ConflictOutcome> {
    util.throwIfAborted(params.signal);
    if (
        params.remote.isWeakEtag === true &&
        Number.isFinite(params.remote.size) &&
        params.remote.size > util.MAX_FILE_SIZE_BYTES
    ) {
        throw new Error(
            `Download refused: weak ETag prevents safe multi-range download above ${util.MAX_FILE_SIZE_BYTES} bytes (${params.remote.size} bytes): ${params.normalizedPath}`
        );
    }
    const maxFileSizeBytes: number = resolveMaxFileSizeBytes(
        ctx.settings.maxFileSizeMB
    );
    let localBuffer: ArrayBuffer | null = await ctx.vault.adapter.readBinary(
        localSnapshot.localReadPath
    );
    util.throwIfAborted(params.signal);
    const localByteLength: number = localBuffer.byteLength;
    assertWithinMaxFileSize(
        params.normalizedPath,
        localByteLength,
        maxFileSizeBytes
    );
    if (localByteLength > MAX_CHUNKED_FILE_SIZE_BYTES) {
        throw new Error(
            `Conflict resolution refused on oversized file buffer: ${params.normalizedPath}`
        );
    }

    const resolvedCopy: ResolvedConflictCopyPath =
        await resolveAvailableConflictCopyPath(ctx, params);
    const conflictBuffers: ConflictBufferData = {
        effectiveRemoteEtag: util.normalizeEtag(params.remote.etag),
        effectiveRemoteIsWeakEtag: params.remote.isWeakEtag === true,
        effectiveRemoteMtime: util.toSecondPrecision(params.remote.mtime),
        localBuffer,
        localByteLength,
        localReadPath: localSnapshot.localReadPath,
        preReadStat: localSnapshot.preReadStat,
        remoteBuffer: null,
        remoteByteLength: 0,
        resolvedLocalMtime: localSnapshot.resolvedLocalMtime
    };
    const conflictBytesUploaded: number = await persistConflictCopy(
        ctx,
        params,
        conflictBuffers,
        resolvedCopy
    );
    localBuffer = null;
    conflictBuffers.localBuffer = null;

    util.throwIfAborted(params.signal);
    const remoteDownloadPath: string =
        util.normalizeVaultPath(params.remote.path) || params.normalizedPath;
    let downloadedRemote: DownloadedFile | null = await downloadContent(
        ctx,
        remoteDownloadPath,
        params.normalizedPath,
        params.remote.size,
        params.fileIndex,
        params.totalFiles,
        params.remote.etag,
        params.signal,
        params.remote.isWeakEtag
    );
    util.throwIfAborted(params.signal);
    let remoteBuffer: ArrayBuffer | null = downloadedRemote.content;
    const remoteByteLength: number = remoteBuffer.byteLength;
    const effectiveRemoteEtag: string =
        downloadedRemote.etag !== ""
            ? downloadedRemote.etag
            : util.normalizeEtag(params.remote.etag);
    const effectiveRemoteMtime: number =
        downloadedRemote.mtime > 0
            ? downloadedRemote.mtime
            : util.toSecondPrecision(params.remote.mtime);
    downloadedRemote = null;

    assertWithinMaxFileSize(
        params.normalizedPath,
        remoteByteLength,
        maxFileSizeBytes
    );
    if (remoteByteLength > MAX_CHUNKED_FILE_SIZE_BYTES) {
        throw new Error(
            `Conflict resolution refused on oversized file buffer: ${params.normalizedPath}`
        );
    }

    await assertLocalUnchangedBeforeConflictWrite(ctx, params, conflictBuffers);
    const resolvedMainMtime: number = await writeLocalFileAndResolveMtime(
        ctx,
        conflictBuffers.localReadPath,
        params.normalizedPath,
        remoteBuffer,
        effectiveRemoteMtime
    );
    remoteBuffer = null;

    upsertConflictFileState(
        ctx,
        params.normalizedPath,
        effectiveRemoteEtag,
        params.now,
        resolvedMainMtime,
        effectiveRemoteMtime,
        remoteByteLength,
        util.normalizeRemoteFileId(params.remote.remoteFileId)
    );
    return {
        bytesDownloaded: remoteByteLength,
        bytesUploaded: conflictBytesUploaded,
        conflictCopyPath: resolvedCopy.conflictPath,
        resolution: "keep_both",
        size: localByteLength
    };
}

async function persistConflictCopy(
    ctx: ConflictContext,
    params: ConflictRunParams,
    buffers: ConflictBufferData,
    resolvedCopy: ResolvedConflictCopyPath
): Promise<number> {
    const { conflictPath, isConflictCopyCustomIgnored, localConflictWritePath } = resolvedCopy;
    const parentDir: string = util.getParentPathNormalized(conflictPath);
    if (parentDir !== "") {
        await ctx.createLocalDirectory(
            parentDir, util.getParentPathNormalized(localConflictWritePath),
            params.signal, params.customMatchers
        );
        util.throwIfAborted(params.signal);
    }

    const localBuffer: ArrayBuffer = requireConflictBuffer(
        buffers.localBuffer, "local", params.normalizedPath
    );
    const resolvedConflictMtime: number = await writeLocalFileAndResolveMtime(
        ctx, localConflictWritePath, conflictPath, localBuffer,
        buffers.resolvedLocalMtime, params.local.ctime
    );
    if (params.syncDirection === "download_only") {
        return 0;
    }
    if (isConflictCopyCustomIgnored) {
        const warningMsg: string = `Saved conflict copy locally without uploading because it matches ignore rules: ${redactSensitiveText(conflictPath)}`;
        log.warn(warningMsg);
        params.onWarning?.({ isDirectory: false, kind: "warning", message: warningMsg, path: conflictPath });
        return 0;
    }
    await uploadAndRecordConflictFile(
        ctx, params, conflictPath, localBuffer, buffers.resolvedLocalMtime, resolvedConflictMtime
    );
    return buffers.localByteLength;
}
