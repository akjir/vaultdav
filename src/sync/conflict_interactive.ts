import {
    type ConflictModalContext,
    type ConflictOutcome,
    type ConflictResolutionDecision,
    type ConflictResolutionHandler,
    isSyncCancelledError,
    type LocalItem,
    type RemoteItem,
    SyncCancelledError
} from "../types";
import { util } from "../utilities";
import { MAX_CHUNKED_FILE_SIZE_BYTES } from "../webdav/transfers";
import {
    assertLocalSnapshotUnchanged,
    assertLocalUnchangedBeforeConflictWrite,
    assertRemoteUnchangedBeforeConflictUpload,
    type ConflictBufferData,
    type ConflictContext,
    type ConflictLocalSnapshot,
    type ConflictRunParams,
    requireConflictBuffer,
    uploadAndRecordConflictFile,
    upsertConflictFileState
} from "./conflict_io";
import { MAX_DIFF_TEXT_BYTES } from "./diff";
import {
    assertWithinMaxFileSize,
    isSignalAborted,
    resolveMaxFileSizeBytes
} from "./engine_helpers";
import { writeLocalFileAndResolveMtime } from "./local_fs";

export async function executeInteractiveConflictChoice(
    ctx: ConflictContext,
    decision: ConflictResolutionDecision,
    params: ConflictRunParams,
    buffers: ConflictBufferData
): Promise<ConflictOutcome | null> {
    const maxFileSizeBytes: number = resolveMaxFileSizeBytes(
        ctx.settings.maxFileSizeMB
    );
    const isWeakRemoteEtag: boolean =
        params.remote.isWeakEtag === true ||
        buffers.effectiveRemoteIsWeakEtag === true;
    const expectedUploadEtag: string | undefined = resolveExpectedUploadEtag(
        buffers.effectiveRemoteEtag,
        isWeakRemoteEtag
    );
    switch (decision.choice) {
        case "keep_local": {
            await assertLocalUnchangedBeforeConflictWrite(
                ctx,
                params,
                buffers,
                "Interactive conflict resolution"
            );
            await assertRemoteUnchangedBeforeConflictUpload(
                ctx,
                params,
                buffers.effectiveRemoteEtag,
                buffers.effectiveRemoteMtime,
                buffers.remoteByteLength,
                isWeakRemoteEtag
            );
            buffers.remoteBuffer = null;
            let localBuffer: ArrayBuffer | null = requireConflictBuffer(
                buffers.localBuffer,
                "local",
                params.normalizedPath
            );
            await uploadAndRecordConflictFile(
                ctx,
                params,
                params.normalizedPath,
                localBuffer,
                buffers.resolvedLocalMtime,
                buffers.resolvedLocalMtime,
                expectedUploadEtag
            );
            localBuffer = null;
            buffers.localBuffer = null;
            return {
                bytesDownloaded: buffers.remoteByteLength,
                bytesUploaded: buffers.localByteLength,
                resolution: "interactive_local",
                size: buffers.localByteLength
            };
        }
        case "keep_remote": {
            await assertLocalUnchangedBeforeConflictWrite(
                ctx,
                params,
                buffers,
                "Interactive conflict resolution"
            );
            buffers.localBuffer = null;
            let remoteBuffer: ArrayBuffer | null = requireConflictBuffer(
                buffers.remoteBuffer,
                "remote",
                params.normalizedPath
            );
            const resolvedMainMtime: number =
                await writeLocalFileAndResolveMtime(
                    ctx,
                    buffers.localReadPath,
                    params.normalizedPath,
                    remoteBuffer,
                    buffers.effectiveRemoteMtime
                );
            remoteBuffer = null;
            buffers.remoteBuffer = null;
            upsertConflictFileState(
                ctx,
                params.normalizedPath,
                buffers.effectiveRemoteEtag,
                params.now,
                resolvedMainMtime,
                buffers.effectiveRemoteMtime,
                buffers.remoteByteLength,
                util.normalizeRemoteFileId(params.remote.remoteFileId)
            );
            return {
                bytesDownloaded: buffers.remoteByteLength,
                bytesUploaded: 0,
                resolution: "interactive_remote",
                size: buffers.remoteByteLength
            };
        }
        case "merge": {
            const mergedContent: ArrayBuffer = validateMergedContent(
                decision.mergedContent,
                params.normalizedPath,
                maxFileSizeBytes
            );
            await assertLocalUnchangedBeforeConflictWrite(
                ctx,
                params,
                buffers,
                "Interactive conflict resolution"
            );
            await assertRemoteUnchangedBeforeConflictUpload(
                ctx,
                params,
                buffers.effectiveRemoteEtag,
                buffers.effectiveRemoteMtime,
                buffers.remoteByteLength,
                isWeakRemoteEtag
            );
            buffers.localBuffer = null;
            buffers.remoteBuffer = null;
            return await writeAndUploadMergedConflict(
                ctx,
                params,
                buffers.localReadPath,
                mergedContent,
                buffers.remoteByteLength,
                expectedUploadEtag
            );
        }
        case "keep_both":
            await assertLocalUnchangedBeforeConflictWrite(
                ctx,
                params,
                buffers,
                "Interactive conflict resolution"
            );
            return null;
        default: {
            const exhaustive: never = decision.choice;
            throw new Error(
                `Unsupported interactive conflict choice: ${String(exhaustive)}`
            );
        }
    }
}

export async function executeLazyInteractiveConflictChoice(
    ctx: ConflictContext,
    decision: ConflictResolutionDecision,
    params: ConflictRunParams,
    localSnapshot: ConflictLocalSnapshot
): Promise<ConflictOutcome | null> {
    const maxFileSizeBytes: number = resolveMaxFileSizeBytes(
        ctx.settings.maxFileSizeMB
    );
    const effectiveRemoteEtag: string = util.normalizeEtag(params.remote.etag);
    const effectiveRemoteMtime: number = util.toSecondPrecision(
        params.remote.mtime
    );
    const effectiveRemoteSize: number =
        Number.isFinite(params.remote.size) && params.remote.size > 0
            ? params.remote.size
            : 0;
    const isWeakRemoteEtag: boolean = params.remote.isWeakEtag === true;
    const expectedUploadEtag: string | undefined = resolveExpectedUploadEtag(
        effectiveRemoteEtag,
        isWeakRemoteEtag
    );

    switch (decision.choice) {
        case "keep_local": {
            await assertLocalSnapshotUnchanged(
                ctx,
                params,
                localSnapshot,
                "Interactive conflict resolution"
            );
            await assertRemoteUnchangedBeforeConflictUpload(
                ctx,
                params,
                effectiveRemoteEtag,
                effectiveRemoteMtime,
                effectiveRemoteSize,
                isWeakRemoteEtag
            );
            let localBuffer: ArrayBuffer | null =
                await ctx.vault.adapter.readBinary(localSnapshot.localReadPath);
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
            await uploadAndRecordConflictFile(
                ctx,
                params,
                params.normalizedPath,
                localBuffer,
                localSnapshot.resolvedLocalMtime,
                localSnapshot.resolvedLocalMtime,
                expectedUploadEtag
            );
            localBuffer = null;
            return {
                bytesDownloaded: 0,
                bytesUploaded: localByteLength,
                resolution: "interactive_local",
                size: localByteLength
            };
        }
        case "keep_remote": {
            await assertLocalSnapshotUnchanged(
                ctx,
                params,
                localSnapshot,
                "Interactive conflict resolution"
            );
            const effectiveLocalMap: ReadonlyMap<string, LocalItem> =
                buildLazyDownloadLocalMap(params, localSnapshot);
            const downloadedSize: number = await ctx.executeDownload(
                params.normalizedPath,
                params.remoteMap,
                params.now,
                params.fileIndex,
                params.totalFiles,
                effectiveLocalMap,
                params.localDirFsPathByLower,
                params.signal,
                params.customMatchers
            );
            return {
                bytesDownloaded: downloadedSize,
                bytesUploaded: 0,
                resolution: "interactive_remote",
                size: downloadedSize
            };
        }
        case "merge": {
            const mergedContent: ArrayBuffer = validateMergedContent(
                decision.mergedContent,
                params.normalizedPath,
                maxFileSizeBytes
            );
            await assertLocalSnapshotUnchanged(
                ctx,
                params,
                localSnapshot,
                "Interactive conflict resolution"
            );
            await assertRemoteUnchangedBeforeConflictUpload(
                ctx,
                params,
                effectiveRemoteEtag,
                effectiveRemoteMtime,
                effectiveRemoteSize,
                isWeakRemoteEtag
            );
            return await writeAndUploadMergedConflict(
                ctx,
                params,
                localSnapshot.localReadPath,
                mergedContent,
                0,
                expectedUploadEtag
            );
        }
        case "keep_both":
            await assertLocalSnapshotUnchanged(
                ctx,
                params,
                localSnapshot,
                "Interactive conflict resolution"
            );
            return null;
        default: {
            const exhaustive: never = decision.choice;
            throw new Error(
                `Unsupported interactive conflict choice: ${String(exhaustive)}`
            );
        }
    }
}

export function isOversizedForInteractiveDiff(
    localSnapshot: ConflictLocalSnapshot,
    remote: RemoteItem
): boolean {
    const remoteSize: number =
        Number.isFinite(remote.size) && remote.size > 0 ? remote.size : 0;
    return (
        localSnapshot.localSize > MAX_DIFF_TEXT_BYTES ||
        remoteSize > MAX_DIFF_TEXT_BYTES
    );
}

export async function promptInteractiveConflict(
    resolver: ConflictResolutionHandler,
    normalizedPath: string,
    buffers: ConflictBufferData,
    signal?: AbortSignal
): Promise<ConflictResolutionDecision> {
    const canAttachDiffBuffers: boolean =
        buffers.localByteLength <= MAX_DIFF_TEXT_BYTES &&
        buffers.remoteByteLength <= MAX_DIFF_TEXT_BYTES;
    const modalContext: ConflictModalContext = {
        localContent: canAttachDiffBuffers
            ? requireConflictBuffer(
                  buffers.localBuffer,
                  "local",
                  normalizedPath
              )
            : undefined,
        localMtime: buffers.resolvedLocalMtime,
        localSize: buffers.localByteLength,
        path: normalizedPath,
        remoteContent: canAttachDiffBuffers
            ? requireConflictBuffer(
                  buffers.remoteBuffer,
                  "remote",
                  normalizedPath
              )
            : undefined,
        remoteMtime: buffers.effectiveRemoteMtime,
        remoteSize: buffers.remoteByteLength
    };
    try {
        return await invokeInteractiveResolver(resolver, modalContext, signal);
    } finally {
        modalContext.localContent = undefined;
        modalContext.remoteContent = undefined;
    }
}

export async function promptLazyInteractiveConflict(
    resolver: ConflictResolutionHandler,
    params: ConflictRunParams,
    localSnapshot: ConflictLocalSnapshot
): Promise<ConflictResolutionDecision> {
    const remoteSize: number =
        Number.isFinite(params.remote.size) && params.remote.size > 0
            ? params.remote.size
            : 0;
    const modalContext: ConflictModalContext = {
        localContent: undefined,
        localMtime: localSnapshot.resolvedLocalMtime,
        localSize: localSnapshot.localSize,
        path: params.normalizedPath,
        remoteContent: undefined,
        remoteMtime: util.toSecondPrecision(params.remote.mtime),
        remoteSize
    };
    return await invokeInteractiveResolver(
        resolver,
        modalContext,
        params.signal
    );
}

function buildLazyDownloadLocalMap(
    params: ConflictRunParams,
    localSnapshot: ConflictLocalSnapshot
): ReadonlyMap<string, LocalItem> {
    if (
        localSnapshot.preReadStat === null ||
        (localSnapshot.preReadStat.size === params.local.size &&
            util.toSecondPrecision(localSnapshot.preReadStat.mtime) ===
                util.toSecondPrecision(params.local.mtime))
    ) {
        return params.localMap;
    }
    const adjustedLocalMap: Map<string, LocalItem> = new Map<string, LocalItem>(
        params.localMap
    );
    adjustedLocalMap.set(params.normalizedPath, {
        ...params.local,
        mtime: localSnapshot.preReadStat.mtime,
        size: localSnapshot.preReadStat.size
    });
    return adjustedLocalMap;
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

function resolveExpectedUploadEtag(
    effectiveRemoteEtag: string,
    isWeakRemoteEtag: boolean
): string | undefined {
    return !isWeakRemoteEtag && effectiveRemoteEtag !== ""
        ? effectiveRemoteEtag
        : undefined;
}

function validateMergedContent(
    mergedContent: ArrayBuffer | undefined,
    normalizedPath: string,
    maxFileSizeBytes: number
): ArrayBuffer {
    if (!(mergedContent instanceof ArrayBuffer)) {
        throw new Error(
            `Interactive merge resolution missing valid ArrayBuffer content: ${normalizedPath}`
        );
    }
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
    return mergedContent;
}

async function writeAndUploadMergedConflict(
    ctx: ConflictContext,
    params: ConflictRunParams,
    localReadPath: string,
    mergedContent: ArrayBuffer,
    bytesDownloaded: number,
    expectedUploadEtag: string | undefined
): Promise<ConflictOutcome> {
    const mergeMtime: number = util.toSecondPrecision(
        Number.isFinite(params.now) && params.now > 0 ? params.now : Date.now()
    );
    const resolvedMergedMtime: number = await writeLocalFileAndResolveMtime(
        ctx,
        localReadPath,
        params.normalizedPath,
        mergedContent,
        mergeMtime
    );
    util.throwIfAborted(params.signal);
    await uploadAndRecordConflictFile(
        ctx,
        params,
        params.normalizedPath,
        mergedContent,
        resolvedMergedMtime,
        resolvedMergedMtime,
        expectedUploadEtag
    );
    return {
        bytesDownloaded,
        bytesUploaded: mergedContent.byteLength,
        resolution: "interactive_merged",
        size: mergedContent.byteLength
    };
}
