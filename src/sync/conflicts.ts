import { log, redactSensitiveText } from "../log";
import { sanitizeSyncDirection } from "../settings_schema";
import type {
    CompiledIgnoreRule,
    ConflictOutcome,
    ConflictResolutionDecision,
    LocalItem,
    RemoteItem,
    SyncAction,
    SyncDirection,
    SyncLogEvent
} from "../types";
import { util } from "../utilities";
import { executeInteractiveConflictChoice, promptInteractiveConflict } from "./conflict_interactive";
import {
    assertLocalUnchangedBeforeConflictWrite,
    type ConflictBufferData,
    type ConflictContext,
    ConflictPromptQueue,
    type ConflictRunParams,
    isLargeBufferConflict,
    loadConflictBufferData,
    type PreparedConflictBuffers,
    requireConflictBuffer,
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
import { getOversizedFileSize, OversizedFileSkipError, resolveMaxFileSizeBytes } from "./engine_helpers";
import { writeLocalFileAndResolveMtime } from "./local_fs";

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
    const prepared: PreparedConflictBuffers = await loadConflictBufferData(ctx, params);
    if (prepared.kind === "identical") {
        return prepared.outcome;
    }
    const buffers: ConflictBufferData = prepared.buffers;

    if (params.interactiveResolver !== null) {
        const decision: ConflictResolutionDecision = await promptInteractiveConflict(
            params.interactiveResolver, params.normalizedPath, buffers, params.signal
        );
        const interactiveOutcome: ConflictOutcome | null = await executeInteractiveConflictChoice(
            ctx, decision, params, buffers
        );
        if (interactiveOutcome !== null) {
            return interactiveOutcome;
        }
    }

    return await executeKeepBothConflict(ctx, params, buffers);
}

async function executeKeepBothConflict(
    ctx: ConflictContext,
    params: ConflictRunParams,
    buffers: ConflictBufferData
): Promise<ConflictOutcome> {
    if (params.interactiveResolver === null) {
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
