import type { Stat } from "obsidian";
import { formatTransferProgress, redactSensitiveText } from "../log";
import { sanitizeSyncDirection } from "../settings_schema";
import {
    type CompiledIgnoreRule,
    type DownloadedFile,
    isSyncCancelledError,
    type LocalItem,
    type MassDeletionConfirmHandler,
    type MassDeletionSummary,
    type ProgressReporter,
    type RemoteItem,
    SyncCancelledError,
    type SyncResult,
    type VaultDavSettings
} from "../types";
import { util } from "../utilities";
import type { WebDavClient } from "../webdav/client";
import { resolveClientCapabilities } from "../webdav/targets/registry";
import { MAX_CHUNKED_FILE_SIZE_BYTES } from "../webdav/transfers";
import {
    assertWithinMaxFileSize,
    getChunkingThresholdBytes,
    isSignalAborted,
    PARALLEL_DOWNLOAD_THRESHOLD_BYTES,
    resolveLocalFsPath,
    resolveLocalWritePath,
    resolveMaxFileSizeBytes,
    resolveRemotePathCasing,
    statLocalPathSafe,
    TRANSFER_CONCURRENCY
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
    readonly transferGate?: TransferConcurrencyGate;
}

interface GateWaiter {
    readonly permits: number;
    readonly reject: (err: Error) => void;
    readonly resolve: () => void;
    settled: boolean;
}

export class TransferConcurrencyGate {
    private availablePermits: number;
    private readonly maxPermits: number;
    private readonly waiters: GateWaiter[] = [];

    public constructor(maxPermits: number) {
        const safeMax: number =
            Number.isFinite(maxPermits) && maxPermits >= 1
                ? Math.floor(maxPermits)
                : 1;
        this.maxPermits = safeMax;
        this.availablePermits = safeMax;
    }

    private acquire(
        requestedPermits: number,
        signal?: AbortSignal
    ): Promise<number> {
        util.throwIfAborted(signal);
        const permits: number = Math.min(
            this.maxPermits,
            Math.max(1, Math.floor(requestedPermits))
        );
        if (this.waiters.length === 0 && this.availablePermits >= permits) {
            this.availablePermits -= permits;
            return Promise.resolve(permits);
        }
        return new Promise<number>(
            (
                resolve: (value: number) => void,
                reject: (reason?: unknown) => void
            ): void => {
                const waiter: GateWaiter = {
                    permits,
                    reject: (err: Error): void => {
                        reject(err);
                    },
                    resolve: (): void => {
                        signal?.removeEventListener("abort", onAbort);
                        resolve(permits);
                    },
                    settled: false
                };
                const onAbort = (): void => {
                    if (waiter.settled) {
                        return;
                    }
                    waiter.settled = true;
                    const idx: number = this.waiters.indexOf(waiter);
                    if (idx !== -1) {
                        this.waiters.splice(idx, 1);
                    }
                    this.drain();
                    reject(new SyncCancelledError());
                };
                if (signal !== undefined) {
                    if (signal.aborted) {
                        waiter.settled = true;
                        reject(new SyncCancelledError());
                        return;
                    }
                    signal.addEventListener("abort", onAbort, { once: true });
                }
                this.waiters.push(waiter);
            }
        );
    }

    private drain(): void {
        while (this.waiters.length > 0) {
            const head: GateWaiter | undefined = this.waiters[0];
            if (head === undefined) {
                break;
            }
            if (head.settled) {
                this.waiters.shift();
                continue;
            }
            if (this.availablePermits < head.permits) {
                break;
            }
            this.waiters.shift();
            head.settled = true;
            this.availablePermits -= head.permits;
            head.resolve();
        }
    }

    private release(permits: number): void {
        this.availablePermits = Math.min(
            this.maxPermits,
            this.availablePermits + permits
        );
        this.drain();
    }

    public async run<T>(
        permits: number,
        task: () => Promise<T>,
        signal?: AbortSignal
    ): Promise<T> {
        const acquired: number = await this.acquire(permits, signal);
        try {
            util.throwIfAborted(signal);
            return await task();
        } finally {
            this.release(acquired);
        }
    }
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
    const isChunked: boolean =
        resolveClientCapabilities(ctx.client).supportsRangeDownload &&
        Number.isFinite(remoteSize) &&
        remoteSize > PARALLEL_DOWNLOAD_THRESHOLD_BYTES;
    const downloaded: DownloadedFile = await runWithTransferGate(
        ctx.transferGate,
        isChunked ? TRANSFER_CONCURRENCY : 1,
        async (): Promise<DownloadedFile> => {
            if (isChunked) {
                const chunkedBuffer: ArrayBuffer =
                    await ctx.client.downloadFileChunked(
                        remoteDownloadPath,
                        remoteSize,
                        (chunkIndex: number, totalChunks: number): void => {
                            if (
                                ctx.progressReporter !== null &&
                                !signal?.aborted
                            ) {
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
            return typeof ctx.client.downloadFileWithMetadata === "function"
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
        },
        signal
    );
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
            customMatchers,
            ctx.configSyncOptions
        )
    ) {
        throw new Error(`Download refused on invalid or excluded path: ${path}`);
    }
    if (
        util.isConfigDirProtectedRootPath(
            normalizedPath,
            ctx.configDirLower,
            ctx.configSyncOptions
        )
    ) {
        throw new Error(
            `Download refused on protected configuration directory: ${normalizedPath}`
        );
    }
    if (sanitizeSyncDirection(ctx.settings.syncDirection) === "upload_only") {
        throw new Error(
            `Download refused in upload-only mode: ${normalizedPath}`
        );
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

    const remoteFileId: string | undefined = util.normalizeRemoteFileId(
        remote?.remoteFileId
    );
    ctx.stateStore.upsertRecord({
        etag: effectiveEtag,
        isDirectory: false,
        lastSyncTime: now,
        localMtime: resolvedLocalMtime,
        path: normalizedPath,
        ...(remoteFileId !== undefined ? { remoteFileId } : {}),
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
            customMatchers,
            ctx.configSyncOptions
        )
    ) {
        throw new Error(`Upload refused on invalid or excluded path: ${path}`);
    }
    if (
        util.isConfigDirProtectedRootPath(
            normalizedPath,
            ctx.configDirLower,
            ctx.configSyncOptions
        )
    ) {
        throw new Error(
            `Upload refused on protected configuration directory: ${normalizedPath}`
        );
    }
    if (sanitizeSyncDirection(ctx.settings.syncDirection) === "download_only") {
        throw new Error(
            `Upload refused in download-only mode: ${normalizedPath}`
        );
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
    validatePreReadLocalFileStat(
        preReadStat,
        normalizedPath,
        maxFileSizeBytes,
        "Upload"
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
    const expectedSize: number =
        preReadStat !== null && Number.isFinite(preReadStat.size)
            ? preReadStat.size
            : local !== undefined && Number.isFinite(local.size)
              ? local.size
              : 0;
    const serializeBeforeRead: boolean =
        ctx.transferGate !== undefined &&
        expectedSize > getChunkingThresholdBytes(ctx.settings);
    const readAndUpload = async (
        gateHeld: boolean
    ): Promise<{ byteLength: number; remoteItem: RemoteItem }> => {
        const content: ArrayBuffer =
            await ctx.vault.adapter.readBinary(localReadPath);
        util.throwIfAborted(signal);
        assertWithinMaxFileSize(
            normalizedPath,
            content.byteLength,
            maxFileSizeBytes
        );
        const remoteItem: RemoteItem = gateHeld
            ? await uploadContentUnlocked(
                  ctx,
                  remoteUploadPath,
                  content,
                  localMtime,
                  fileIndex,
                  totalFiles,
                  signal
              )
            : await uploadContent(
                  ctx,
                  remoteUploadPath,
                  content,
                  localMtime,
                  fileIndex,
                  totalFiles,
                  signal
              );
        return { byteLength: content.byteLength, remoteItem };
    };
    const { byteLength, remoteItem } = serializeBeforeRead
        ? await runWithTransferGate(
              ctx.transferGate,
              TRANSFER_CONCURRENCY,
              (): Promise<{ byteLength: number; remoteItem: RemoteItem }> =>
                  readAndUpload(true),
              signal
          )
        : await readAndUpload(false);

    const remoteFileId: string | undefined =
        util.normalizeRemoteFileId(remoteItem.remoteFileId) ??
        util.normalizeRemoteFileId(remoteMap?.get(normalizedPath)?.remoteFileId);
    ctx.stateStore.upsertRecord({
        etag: util.normalizeEtag(remoteItem.etag),
        isDirectory: false,
        lastSyncTime: now,
        localMtime,
        path: normalizedPath,
        ...(remoteFileId !== undefined ? { remoteFileId } : {}),
        remoteMtime: util.toSecondPrecision(remoteItem.mtime),
        size: byteLength
    });
    return byteLength;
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
    const isChunked: boolean =
        content.byteLength > getChunkingThresholdBytes(ctx.settings);
    return await runWithTransferGate(
        ctx.transferGate,
        isChunked ? TRANSFER_CONCURRENCY : 1,
        (): Promise<RemoteItem> =>
            uploadContentUnlocked(
                ctx,
                normalizedPath,
                content,
                localMtime,
                fileIndex,
                totalFiles,
                signal
            ),
        signal
    );
}

export function validatePreReadLocalFileStat(
    preReadStat: Stat | null,
    normalizedPath: string,
    maxFileSizeBytes: number,
    operationLabel: "Conflict resolution" | "Upload"
): void {
    if (preReadStat === null) {
        return;
    }
    if (preReadStat.type === "folder") {
        throw new Error(
            `${operationLabel} refused on directory path: ${normalizedPath}`
        );
    }
    assertWithinMaxFileSize(normalizedPath, preReadStat.size, maxFileSizeBytes);
    if (
        Number.isFinite(preReadStat.size) &&
        preReadStat.size > MAX_CHUNKED_FILE_SIZE_BYTES
    ) {
        const sizeLabel: string =
            operationLabel === "Conflict resolution"
                ? "oversized local file"
                : "oversized file";
        throw new Error(
            `${operationLabel} refused on ${sizeLabel} (${preReadStat.size} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${normalizedPath}`
        );
    }
}

function runWithTransferGate<T>(
    gate: TransferConcurrencyGate | undefined,
    permits: number,
    task: () => Promise<T>,
    signal?: AbortSignal
): Promise<T> {
    if (gate === undefined) {
        return task();
    }
    return gate.run(permits, task, signal);
}

async function uploadContentUnlocked(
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
    const canUseChunkedUpload: boolean =
        resolveClientCapabilities(ctx.client).chunkedUpload !== "none";
    if (canUseChunkedUpload && content.byteLength > thresholdBytes) {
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
