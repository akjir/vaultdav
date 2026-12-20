import {
    type ConflictModalContext,
    type ConflictOutcome,
    type ConflictResolutionDecision,
    type ConflictResolutionHandler,
    isSyncCancelledError,
    SyncCancelledError
} from "../types";
import { util } from "../utilities";
import { MAX_CHUNKED_FILE_SIZE_BYTES } from "../webdav/transfers";
import {
    assertLocalUnchangedBeforeConflictWrite,
    type ConflictBufferData,
    type ConflictContext,
    type ConflictRunParams,
    requireConflictBuffer,
    uploadAndRecordConflictFile,
    upsertConflictFileState
} from "./conflict_io";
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
    switch (decision.choice) {
        case "keep_local": {
            await assertLocalUnchangedBeforeConflictWrite(
                ctx,
                params,
                buffers,
                "Interactive conflict resolution"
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
                buffers.resolvedLocalMtime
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
            if (!(decision.mergedContent instanceof ArrayBuffer)) {
                throw new Error(
                    `Interactive merge resolution missing valid ArrayBuffer content: ${params.normalizedPath}`
                );
            }
            const mergedContent: ArrayBuffer = decision.mergedContent;
            assertWithinMaxFileSize(
                params.normalizedPath,
                mergedContent.byteLength,
                maxFileSizeBytes
            );
            if (mergedContent.byteLength > MAX_CHUNKED_FILE_SIZE_BYTES) {
                throw new Error(
                    `Interactive merge content exceeds maximum allowed size (${mergedContent.byteLength} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${params.normalizedPath}`
                );
            }
            await assertLocalUnchangedBeforeConflictWrite(
                ctx,
                params,
                buffers,
                "Interactive conflict resolution"
            );
            buffers.localBuffer = null;
            buffers.remoteBuffer = null;
            const mergeMtime: number = util.toSecondPrecision(
                Number.isFinite(params.now) && params.now > 0
                    ? params.now
                    : Date.now()
            );
            const resolvedMergedMtime: number =
                await writeLocalFileAndResolveMtime(
                    ctx,
                    buffers.localReadPath,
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
                resolvedMergedMtime
            );
            return {
                bytesDownloaded: buffers.remoteByteLength,
                bytesUploaded: mergedContent.byteLength,
                resolution: "interactive_merged",
                size: mergedContent.byteLength
            };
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

export async function promptInteractiveConflict(
    resolver: ConflictResolutionHandler,
    normalizedPath: string,
    buffers: ConflictBufferData,
    signal?: AbortSignal
): Promise<ConflictResolutionDecision> {
    const modalContext: ConflictModalContext = {
        localContent: requireConflictBuffer(
            buffers.localBuffer,
            "local",
            normalizedPath
        ),
        localMtime: buffers.resolvedLocalMtime,
        localSize: buffers.localByteLength,
        path: normalizedPath,
        remoteContent: requireConflictBuffer(
            buffers.remoteBuffer,
            "remote",
            normalizedPath
        ),
        remoteMtime: buffers.effectiveRemoteMtime,
        remoteSize: buffers.remoteByteLength
    };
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
