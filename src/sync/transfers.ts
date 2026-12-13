import type { Stat } from "obsidian";
import { formatTransferProgress, redactSensitiveText } from "../log";
import {
    type CompiledIgnoreRule,
    type DownloadedFile,
    isSyncCancelledError,
    type LocalItem,
    type MassDeletionConfirmHandler,
    type MassDeletionSummary,
    type ProgressReporter,
    type RemoteItem,
    type SyncResult,
    type VaultDavSettings
} from "../types";
import { util } from "../utilities";
import type { WebDavClient } from "../webdav/client";
import {
    assertWithinMaxFileSize,
    getChunkingThresholdBytes,
    isSignalAborted,
    MAX_CHUNKED_FILE_SIZE_BYTES,
    PARALLEL_DOWNLOAD_THRESHOLD_BYTES,
    resolveLocalFsPath,
    resolveLocalWritePath,
    resolveMaxFileSizeBytes,
    resolveRemotePathCasing,
    statLocalPathSafe
} from "./engine_helpers";
import {
    type LocalFsContext,
    writeLocalFileAndResolveMtime
} from "./local_fs";
import type { SyncStateStore } from "./state";

export interface TransferContext extends LocalFsContext {
    readonly client: WebDavClient;
    readonly createLocalDirectory: (
        path: string,
        fsPath?: string,
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>
    ) => Promise<void>;
    readonly progressReporter: ProgressReporter | null;
    readonly settings: VaultDavSettings;
    readonly stateStore: SyncStateStore;
}

export async function downloadContent(
    ctx: TransferContext,
    remoteDownloadPath: string,
    progressLabelPath: string,
    remoteSize: number,
    fileIndex: number,
    totalFiles: number,
    remoteEtag?: string,
    signal?: AbortSignal
): Promise<DownloadedFile> {
    util.throwIfAborted(signal);
    const maxFileSizeBytes: number = resolveMaxFileSizeBytes(
        ctx.settings.maxFileSizeMB
    );
    assertWithinMaxFileSize(progressLabelPath, remoteSize, maxFileSizeBytes);
    if (
        Number.isFinite(remoteSize) &&
        remoteSize > MAX_CHUNKED_FILE_SIZE_BYTES
    ) {
        throw new Error(
            `Download refused on oversized file (${remoteSize} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${progressLabelPath}`
        );
    }
    if (
        Number.isFinite(remoteSize) &&
        remoteSize > PARALLEL_DOWNLOAD_THRESHOLD_BYTES
    ) {
        const chunkedBuffer: ArrayBuffer =
            await ctx.client.downloadFileChunked(
                remoteDownloadPath,
                remoteSize,
                (chunkIndex: number, totalChunks: number): void => {
                    if (ctx.progressReporter !== null && !signal?.aborted) {
                        ctx.progressReporter.reportProgress(
                            formatTransferProgress(
                                "Downloading",
                                progressLabelPath,
                                fileIndex,
                                totalFiles,
                                chunkIndex,
                                totalChunks
                            )
                        );
                    }
                },
                remoteEtag,
                signal
            );
        util.throwIfAborted(signal);
        assertWithinMaxFileSize(
            progressLabelPath,
            chunkedBuffer.byteLength,
            maxFileSizeBytes
        );
        if (chunkedBuffer.byteLength > MAX_CHUNKED_FILE_SIZE_BYTES) {
            throw new Error(
                `Download refused on oversized file (${chunkedBuffer.byteLength} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${progressLabelPath}`
            );
        }
        return {
            content: chunkedBuffer,
            etag: util.normalizeEtag(remoteEtag),
            mtime: 0
        };
    }
    if (ctx.progressReporter !== null && !signal?.aborted) {
        ctx.progressReporter.reportProgress(
            formatTransferProgress(
                "Downloading",
                progressLabelPath,
                fileIndex,
                totalFiles
            )
        );
    }
    const downloaded: DownloadedFile =
        typeof ctx.client.downloadFileWithMetadata === "function"
            ? await ctx.client.downloadFileWithMetadata(
                  remoteDownloadPath,
                  signal
              )
            : {
                  content: await ctx.client.downloadFile(
                      remoteDownloadPath,
                      signal
                  ),
                  etag: "",
                  mtime: 0
              };
    util.throwIfAborted(signal);
    assertWithinMaxFileSize(
        progressLabelPath,
        downloaded.content.byteLength,
        maxFileSizeBytes
    );
    if (downloaded.content.byteLength > MAX_CHUNKED_FILE_SIZE_BYTES) {
        throw new Error(
            `Download refused on oversized file (${downloaded.content.byteLength} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${progressLabelPath}`
        );
    }
    return downloaded;
}

export async function enforceMassDeletionGuard(
    confirmMassDeletion: MassDeletionConfirmHandler | null,
    risk: MassDeletionSummary,
    result: SyncResult,
    signal?: AbortSignal
): Promise<"aborted" | "allow" | "cancelled"> {
    if (confirmMassDeletion === null) {
        const message: string = "Mass deletion aborted by safety guard.";
        result.aborted = true;
        result.errors.push(message);
        result.summary.errors += 1;
        result.events.push({
            kind: "error",
            message
        });
        return "aborted";
    }
    let confirmed: boolean = false;
    try {
        confirmed = await confirmMassDeletion(risk, signal);
    } catch (err: unknown) {
        if (isSyncCancelledError(err) || isSignalAborted(signal)) {
            result.cancelled = true;
            return "cancelled";
        }
        const msg: string =
            "Mass deletion confirmation failed: " +
            redactSensitiveText(
                err instanceof Error ? err.message : String(err)
            );
        result.aborted = true;
        result.errors.push(msg);
        result.summary.errors += 1;
        result.events.push({
            kind: "error",
            message: msg
        });
        return "aborted";
    }
    if (isSignalAborted(signal)) {
        result.cancelled = true;
        return "cancelled";
    }
    if (confirmed !== true) {
        const message: string = "Mass deletion aborted by user.";
        result.aborted = true;
        result.events.push({
            kind: "warning",
            message
        });
        result.summary.warnings += 1;
        return "aborted";
    }
    return "allow";
}

export async function executeDownload(
    ctx: TransferContext,
    path: string,
    remoteMap: ReadonlyMap<string, RemoteItem>,
    now: number,
    fileIndex: number = 1,
    totalFiles: number = 1,
    localMap?: ReadonlyMap<string, LocalItem>,
    localDirFsPathByLower?: ReadonlyMap<string, string>,
    signal?: AbortSignal,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
): Promise<number> {
    const normalizedPath: string = util.normalizeVaultPath(path);
    if (
        normalizedPath === "" ||
        util.isExcludedNormalizedPath(
            normalizedPath,
            ctx.configDirLower,
            customMatchers
        )
    ) {
        throw new Error(`Download refused on invalid or excluded path: ${path}`);
    }
    const remote: RemoteItem | undefined = remoteMap.get(normalizedPath);
    if (remote?.isDirectory === true) {
        throw new Error(`Download refused on directory path: ${normalizedPath}`);
    }
    util.throwIfAborted(signal);
    const maxFileSizeBytes: number = resolveMaxFileSizeBytes(
        ctx.settings.maxFileSizeMB
    );
    const remoteDownloadPath: string =
        remote !== undefined
            ? util.normalizeVaultPath(remote.path) || normalizedPath
            : normalizedPath;
    const remoteSize: number =
        remote !== undefined && Number.isFinite(remote.size) ? remote.size : 0;
    assertWithinMaxFileSize(normalizedPath, remoteSize, maxFileSizeBytes);
    const downloaded: DownloadedFile = await downloadContent(
        ctx,
        remoteDownloadPath,
        normalizedPath,
        remoteSize,
        fileIndex,
        totalFiles,
        remote?.etag,
        signal
    );
    util.throwIfAborted(signal);
    const content: ArrayBuffer = downloaded.content;
    assertWithinMaxFileSize(
        normalizedPath,
        content.byteLength,
        maxFileSizeBytes
    );
    const localWritePath: string = resolveLocalWritePath(
        normalizedPath,
        localMap,
        localDirFsPathByLower
    );
    const parentDir: string = util.getParentPathNormalized(normalizedPath);
    if (parentDir !== "") {
        const parentFsDir: string = util.getParentPathNormalized(localWritePath);
        await ctx.createLocalDirectory(
            parentDir,
            parentFsDir,
            signal,
            customMatchers
        );
        util.throwIfAborted(signal);
    }

    const targetMtime: number =
        downloaded.mtime > 0
            ? downloaded.mtime
            : util.toSecondPrecision(remote?.mtime ?? now);
    const effectiveEtag: string =
        downloaded.etag !== ""
            ? downloaded.etag
            : util.normalizeEtag(remote?.etag);
    const resolvedLocalMtime: number = await writeLocalFileAndResolveMtime(
        ctx,
        localWritePath,
        normalizedPath,
        content,
        targetMtime
    );

    ctx.stateStore.upsertRecord({
        etag: effectiveEtag,
        isDirectory: false,
        lastSyncTime: now,
        localMtime: resolvedLocalMtime,
        path: normalizedPath,
        remoteMtime: targetMtime,
        size: content.byteLength
    });
    return content.byteLength;
}

export async function executeUpload(
    ctx: TransferContext,
    path: string,
    localMap: ReadonlyMap<string, LocalItem>,
    now: number,
    fileIndex: number = 1,
    totalFiles: number = 1,
    remoteMap?: ReadonlyMap<string, RemoteItem>,
    remoteDirCasingByLower?: ReadonlyMap<string, string>,
    signal?: AbortSignal,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
): Promise<number> {
    const normalizedPath: string = util.normalizeVaultPath(path);
    if (
        normalizedPath === "" ||
        util.isExcludedNormalizedPath(
            normalizedPath,
            ctx.configDirLower,
            customMatchers
        )
    ) {
        throw new Error(`Upload refused on invalid or excluded path: ${path}`);
    }
    const local: LocalItem | undefined = localMap.get(normalizedPath);
    if (local?.isDirectory === true) {
        throw new Error(`Upload refused on directory path: ${normalizedPath}`);
    }
    util.throwIfAborted(signal);
    const maxFileSizeBytes: number = resolveMaxFileSizeBytes(
        ctx.settings.maxFileSizeMB
    );
    if (local !== undefined) {
        assertWithinMaxFileSize(normalizedPath, local.size, maxFileSizeBytes);
    }
    if (
        local !== undefined &&
        Number.isFinite(local.size) &&
        local.size > MAX_CHUNKED_FILE_SIZE_BYTES
    ) {
        throw new Error(
            `Upload refused on oversized file (${local.size} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${normalizedPath}`
        );
    }
    const localReadPath: string = resolveLocalFsPath(normalizedPath, local);
    const preReadStat: Stat | null = await statLocalPathSafe(
        ctx.vault.adapter,
        localReadPath
    );
    util.throwIfAborted(signal);
    if (preReadStat !== null) {
        if (preReadStat.type === "folder") {
            throw new Error(
                `Upload refused on directory path: ${normalizedPath}`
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
                `Upload refused on oversized file (${preReadStat.size} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${normalizedPath}`
            );
        }
    }
    const content: ArrayBuffer =
        await ctx.vault.adapter.readBinary(localReadPath);
    util.throwIfAborted(signal);
    assertWithinMaxFileSize(
        normalizedPath,
        content.byteLength,
        maxFileSizeBytes
    );
    const rawLocalMtime: number =
        preReadStat !== null &&
        Number.isFinite(preReadStat.mtime) &&
        preReadStat.mtime > 0
            ? preReadStat.mtime
            : (local?.mtime ?? now);
    const localMtime: number = util.toSecondPrecision(rawLocalMtime);
    const remoteUploadPath: string = resolveRemotePathCasing(
        normalizedPath,
        remoteMap,
        remoteDirCasingByLower
    );
    const remoteItem: RemoteItem = await uploadContent(
        ctx,
        remoteUploadPath,
        content,
        localMtime,
        fileIndex,
        totalFiles,
        signal
    );

    ctx.stateStore.upsertRecord({
        etag: util.normalizeEtag(remoteItem.etag),
        isDirectory: false,
        lastSyncTime: now,
        localMtime,
        path: normalizedPath,
        remoteMtime: util.toSecondPrecision(remoteItem.mtime),
        size: content.byteLength
    });
    return content.byteLength;
}

export async function uploadContent(
    ctx: TransferContext,
    normalizedPath: string,
    content: ArrayBuffer,
    localMtime: number,
    fileIndex: number,
    totalFiles: number,
    signal?: AbortSignal
): Promise<RemoteItem> {
    util.throwIfAborted(signal);
    const maxFileSizeBytes: number = resolveMaxFileSizeBytes(
        ctx.settings.maxFileSizeMB
    );
    assertWithinMaxFileSize(
        normalizedPath,
        content.byteLength,
        maxFileSizeBytes
    );
    if (content.byteLength > MAX_CHUNKED_FILE_SIZE_BYTES) {
        throw new Error(
            `Upload refused on oversized file (${content.byteLength} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${normalizedPath}`
        );
    }
    const thresholdBytes: number = getChunkingThresholdBytes(ctx.settings);
    if (content.byteLength > thresholdBytes) {
        return await ctx.client.uploadFileChunked(
            normalizedPath,
            content,
            localMtime,
            (chunkIndex: number, totalChunks: number): void => {
                if (ctx.progressReporter !== null && !signal?.aborted) {
                    ctx.progressReporter.reportProgress(
                        formatTransferProgress(
                            "Uploading",
                            normalizedPath,
                            fileIndex,
                            totalFiles,
                            chunkIndex,
                            totalChunks
                        )
                    );
                }
            },
            signal
        );
    }
    if (ctx.progressReporter !== null && !signal?.aborted) {
        ctx.progressReporter.reportProgress(
            formatTransferProgress(
                "Uploading",
                normalizedPath,
                fileIndex,
                totalFiles
            )
        );
    }
    return await ctx.client.uploadFile(
        normalizedPath,
        content,
        localMtime,
        signal
    );
}
