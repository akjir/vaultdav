import type { RequestUrlResponse } from "obsidian";
import { log } from "../log";
import { MAX_CHUNK_SIZE_MB, MAX_CHUNKING_THRESHOLD_MB } from "../settings_schema";
import {
    type DownloadedFile,
    isSyncCancelledError,
    isWebDavTimeoutError,
    type RemoteItem,
    SyncCancelledError,
    type WebDavRequestOptions
} from "../types";
import { util } from "../utilities";
import {
    type ExtractedHeaderEtag,
    extractHeaderEtag,
    extractHeaderEtagInfo,
    extractHeaderValue,
    formatStatusError
} from "./http";

export interface WebDavTransferContext {
    readonly buildResourceUrl: (path: string, isDirectory: boolean) => string;
    readonly chunkingThresholdMB: number;
    readonly chunkSizeMB: number;
    readonly requestWithRetry: (
        options: WebDavRequestOptions,
        isDirectory: boolean,
        urlOverride?: string
    ) => Promise<RequestUrlResponse>;
    readonly resolveScopedPath: (
        path: string,
        allowRoot: boolean,
        method: string
    ) => string;
    readonly statRemote: (
        path: string,
        isDirectory: boolean,
        signal?: AbortSignal
    ) => Promise<RemoteItem | null>;
    readonly uploadsRootUrl: string;
}

export const MAX_CHUNKED_FILE_SIZE_BYTES: number = 1024 * 1024 * 1024;

const BYTES_PER_MB: number = 1024 * 1024;
const CHUNK_ASSEMBLY_TIMEOUT_MS: number = 300000;
const CHUNK_CLEANUP_TIMEOUT_MS: number = 10000;
const CHUNK_DOWNLOAD_CONCURRENCY: number = 4;
const CHUNK_INDEX_PAD_LENGTH: number = 16;
const CHUNK_UPLOAD_TIMEOUT_MS: number = 60000;
const CONTENT_RANGE_REGEX: RegExp = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i;
const DEFAULT_CHUNKING_THRESHOLD_MB: number = 90;
const DEFAULT_CHUNK_SIZE_MB: number = 10;
const OCTET_STREAM_CONTENT_TYPE: string = "application/octet-stream";
const TRANSFER_TIMEOUT_MS: number = 60000;

async function cleanupTransferDir(
    ctx: WebDavTransferContext,
    transferDirUrl: string,
    normalizedPath: string
): Promise<void> {
    try {
        await ctx.requestWithRetry(
            {
                maxRetries: 0,
                method: "DELETE",
                path: normalizedPath,
                timeoutMs: CHUNK_CLEANUP_TIMEOUT_MS
            },
            true,
            transferDirUrl
        );
    } catch (cleanupErr: unknown) {
        log.warn(
            `Failed to clean up aborted chunked upload directory for ${normalizedPath}`,
            cleanupErr
        );
    }
}

export async function downloadFileChunked(
    ctx: WebDavTransferContext,
    path: string,
    totalSize: number,
    onProgress?: (completedChunks: number, totalChunks: number) => void,
    expectedEtag?: string,
    signal?: AbortSignal
): Promise<ArrayBuffer> {
    util.throwIfAborted(signal);
    const normalizedPath: string = ctx.resolveScopedPath(path, false, "GET");
    if (!Number.isFinite(totalSize) || totalSize < 0) {
        throw new Error(`Invalid file size for chunked download: ${totalSize}`);
    }
    if (totalSize > MAX_CHUNKED_FILE_SIZE_BYTES) {
        throw new Error(
            `WebDAV GET refused on oversized chunked file (${totalSize} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${normalizedPath}`
        );
    }
    const safeTotalSize: number = Math.floor(totalSize);
    if (safeTotalSize === 0) {
        return new ArrayBuffer(0);
    }

    const chunkSizeBytes: number = getChunkSizeBytes(ctx.chunkSizeMB);
    const totalChunks: number = Math.ceil(safeTotalSize / chunkSizeBytes);
    const runController: AbortController = new AbortController();
    const handleParentAbort = (): void => {
        runController.abort();
    };
    if (signal !== undefined) {
        if (signal.aborted) {
            throw new SyncCancelledError();
        }
        signal.addEventListener("abort", handleParentAbort, { once: true });
    }

    const state: {
        assembled: Uint8Array<ArrayBuffer> | null;
        completedChunks: number;
        directResult: ArrayBuffer | null;
        failed: boolean;
        fullBodyReceived: boolean;
        observedEtag: string;
    } = {
        assembled: null,
        completedChunks: 0,
        directResult: null,
        failed: false,
        fullBodyReceived: false,
        observedEtag: util.normalizeEtag(expectedEtag)
    };

    const downloadChunk = async (chunkIndex: number): Promise<void> => {
        util.throwIfAborted(signal);
        if (state.failed || state.fullBodyReceived) {
            return;
        }
        const start: number = chunkIndex * chunkSizeBytes;
        const end: number = Math.min(
            start + chunkSizeBytes - 1,
            safeTotalSize - 1
        );
        const expectedLength: number = end - start + 1;

        try {
            const response: RequestUrlResponse = await ctx.requestWithRetry(
                {
                    headers: {
                        Range: `bytes=${start}-${end}`
                    },
                    method: "GET",
                    path: normalizedPath,
                    signal: runController.signal,
                    timeoutMs: TRANSFER_TIMEOUT_MS
                },
                false
            );
            util.throwIfAborted(signal);
            if (state.failed || state.fullBodyReceived) {
                return;
            }
            if (response.status !== 206 && response.status !== 200) {
                throw formatStatusError("GET", normalizedPath, response.status);
            }
            const responseEtag: string = extractHeaderEtag(response.headers);
            if (responseEtag !== "") {
                if (
                    state.observedEtag !== "" &&
                    responseEtag !== state.observedEtag
                ) {
                    throw new Error(
                        `WebDAV GET ${normalizedPath} ETag changed during chunked download (expected ${state.observedEtag}, got ${responseEtag})`
                    );
                }
                state.observedEtag = responseEtag;
            }

            const rawBuffer: ArrayBuffer = response.arrayBuffer;
            if (response.status === 206) {
                validateContentRange(
                    response.headers,
                    normalizedPath,
                    start,
                    end,
                    safeTotalSize
                );
                if (rawBuffer.byteLength !== expectedLength) {
                    throw new Error(
                        `WebDAV GET ${normalizedPath} returned unexpected chunk length (${rawBuffer.byteLength} bytes, expected ${expectedLength} bytes)`
                    );
                }
                if (
                    chunkIndex === 0 &&
                    totalChunks === 1 &&
                    start === 0 &&
                    state.assembled === null
                ) {
                    state.directResult = rawBuffer;
                    state.completedChunks = 1;
                    if (!signal?.aborted) {
                        onProgress?.(state.completedChunks, totalChunks);
                    }
                    return;
                }
                if (state.assembled === null) {
                    state.assembled = new Uint8Array(safeTotalSize);
                }
                state.assembled.set(new Uint8Array(rawBuffer), start);
                state.completedChunks += 1;
                if (!signal?.aborted) {
                    onProgress?.(state.completedChunks, totalChunks);
                }
            } else {
                if (rawBuffer.byteLength !== safeTotalSize) {
                    throw new Error(
                        `WebDAV GET ${normalizedPath} returned unexpected full body length (${rawBuffer.byteLength} bytes, expected ${safeTotalSize} bytes)`
                    );
                }
                state.directResult = rawBuffer;
                state.assembled = null;
                state.fullBodyReceived = true;
                state.completedChunks = totalChunks;
                runController.abort();
                if (!signal?.aborted) {
                    onProgress?.(state.completedChunks, totalChunks);
                }
            }
        } catch (err: unknown) {
            if (signal?.aborted === true) {
                throw isSyncCancelledError(err)
                    ? err
                    : new SyncCancelledError();
            }
            if (state.fullBodyReceived) {
                return;
            }
            if (state.failed && isSyncCancelledError(err)) {
                return;
            }
            state.failed = true;
            runController.abort();
            throw err;
        }
    };

    try {
        await downloadChunk(0);
        util.throwIfAborted(signal);
        if (state.directResult !== null) {
            return state.directResult;
        }
        if (!state.fullBodyReceived && totalChunks > 1) {
            const remainingTasks: Array<() => Promise<void>> = [];
            for (let i: number = 1; i < totalChunks; i += 1) {
                const index: number = i;
                remainingTasks.push(async (): Promise<void> => {
                    await downloadChunk(index);
                });
            }
            await util.runConcurrent(
                remainingTasks,
                CHUNK_DOWNLOAD_CONCURRENCY,
                signal
            );
        }
        util.throwIfAborted(signal);
        if (state.directResult !== null) {
            return state.directResult;
        }
        return state.assembled !== null
            ? state.assembled.buffer
            : new ArrayBuffer(0);
    } finally {
        if (signal !== undefined) {
            signal.removeEventListener("abort", handleParentAbort);
        }
    }
}

export async function downloadFileWithMetadata(
    ctx: WebDavTransferContext,
    path: string,
    signal?: AbortSignal
): Promise<DownloadedFile> {
    const normalizedPath: string = ctx.resolveScopedPath(path, false, "GET");
    const response: RequestUrlResponse = await ctx.requestWithRetry(
        {
            method: "GET",
            path: normalizedPath,
            signal,
            timeoutMs: TRANSFER_TIMEOUT_MS
        },
        false
    );
    util.throwIfAborted(signal);
    if (response.status === 200) {
        const byteLength: number = response.arrayBuffer.byteLength;
        if (byteLength > util.MAX_FILE_SIZE_BYTES) {
            log.warn(
                `Skipping download for oversized file (${byteLength} bytes exceeds ${util.MAX_FILE_SIZE_BYTES} bytes): ${normalizedPath}`
            );
            throw new Error(
                `WebDAV GET refused on oversized file (${byteLength} bytes exceeds ${util.MAX_FILE_SIZE_BYTES} bytes): ${normalizedPath}`
            );
        }
        const headerEtagInfo: ExtractedHeaderEtag = extractHeaderEtagInfo(
            response.headers
        );
        const rawLastModified: string = extractHeaderValue(
            response.headers,
            "last-modified"
        );
        const parsedMtime: number =
            rawLastModified !== "" ? Date.parse(rawLastModified) : 0;
        const mtime: number =
            Number.isFinite(parsedMtime) && parsedMtime > 0
                ? util.toSecondPrecision(parsedMtime)
                : 0;
        return {
            content: response.arrayBuffer,
            etag: headerEtagInfo.etag,
            ...(headerEtagInfo.isWeak ? { isWeakEtag: true } : {}),
            mtime
        };
    }
    throw formatStatusError("GET", normalizedPath, response.status);
}

function generateTransferId(): string {
    if (
        typeof crypto !== "undefined" &&
        typeof crypto.randomUUID === "function"
    ) {
        return crypto.randomUUID();
    }
    const randomSuffix: string = Math.floor(Math.random() * 1e9).toString(36);
    return `${Date.now()}-${randomSuffix}`;
}

function getChunkingThresholdBytes(chunkingThresholdMB: number): number {
    if (Number.isFinite(chunkingThresholdMB) && chunkingThresholdMB >= 1) {
        const clampedMb: number = Math.min(
            MAX_CHUNKING_THRESHOLD_MB,
            Math.floor(chunkingThresholdMB)
        );
        return clampedMb * BYTES_PER_MB;
    }
    return DEFAULT_CHUNKING_THRESHOLD_MB * BYTES_PER_MB;
}

function getChunkSizeBytes(chunkSizeMB: number): number {
    if (Number.isFinite(chunkSizeMB) && chunkSizeMB > 0) {
        const clampedMb: number = Math.min(chunkSizeMB, MAX_CHUNK_SIZE_MB);
        return Math.max(1, Math.floor(clampedMb * BYTES_PER_MB));
    }
    return DEFAULT_CHUNK_SIZE_MB * BYTES_PER_MB;
}

async function reconcileUploadedRemoteItem(
    ctx: WebDavTransferContext,
    normalizedPath: string,
    destinationUrl: string,
    responseHeaders: Record<string, string> | null | undefined,
    safeMtime: number,
    totalBytes: number,
    signal?: AbortSignal
): Promise<RemoteItem> {
    const headerEtagInfo: ExtractedHeaderEtag =
        extractHeaderEtagInfo(responseHeaders);
    if (headerEtagInfo.etag !== "") {
        return {
            etag: headerEtagInfo.etag,
            href: destinationUrl,
            isDirectory: false,
            ...(headerEtagInfo.isWeak ? { isWeakEtag: true } : {}),
            mtime: safeMtime,
            path: normalizedPath,
            size: totalBytes
        };
    }

    let fallbackStat: RemoteItem | null = null;
    if (signal?.aborted !== true) {
        try {
            fallbackStat = await ctx.statRemote(normalizedPath, false, signal);
        } catch (err: unknown) {
            if (!isSyncCancelledError(err)) {
                throw err;
            }
        }
    }
    if (fallbackStat !== null && !fallbackStat.isDirectory) {
        return {
            ...fallbackStat,
            etag: util.normalizeEtag(fallbackStat.etag),
            mtime:
                fallbackStat.mtime > 0
                    ? util.toSecondPrecision(fallbackStat.mtime)
                    : safeMtime
        };
    }

    return {
        etag: "",
        href: destinationUrl,
        isDirectory: false,
        mtime: safeMtime,
        path: normalizedPath,
        size: totalBytes
    };
}

function resolveUploadMtime(localMtime: number): number {
    const normalized: number = util.toSecondPrecision(localMtime);
    return normalized > 0 ? normalized : util.toSecondPrecision(Date.now());
}

export async function uploadFile(
    ctx: WebDavTransferContext,
    path: string,
    content: ArrayBuffer,
    localMtime: number,
    signal?: AbortSignal
): Promise<RemoteItem> {
    const normalizedPath: string = ctx.resolveScopedPath(path, false, "PUT");
    const maxSingleUploadBytes: number = getChunkingThresholdBytes(
        ctx.chunkingThresholdMB
    );
    if (content.byteLength > maxSingleUploadBytes) {
        log.warn(
            `Skipping upload for oversized file (${content.byteLength} bytes exceeds ${maxSingleUploadBytes} bytes): ${normalizedPath}`
        );
        throw new Error(
            `WebDAV PUT refused on oversized file (${content.byteLength} bytes exceeds ${maxSingleUploadBytes} bytes): ${normalizedPath}`
        );
    }
    const safeMtime: number = resolveUploadMtime(localMtime);
    const mtimeSeconds: number = Math.floor(safeMtime / 1000);
    const response: RequestUrlResponse = await ctx.requestWithRetry(
        {
            body: content,
            contentType: OCTET_STREAM_CONTENT_TYPE,
            headers: {
                "X-OC-Mtime": String(mtimeSeconds)
            },
            method: "PUT",
            path: normalizedPath,
            signal,
            timeoutMs: TRANSFER_TIMEOUT_MS
        },
        false
    );

    if (
        response.status !== 200 &&
        response.status !== 201 &&
        response.status !== 204
    ) {
        throw formatStatusError("PUT", normalizedPath, response.status);
    }

    return await reconcileUploadedRemoteItem(
        ctx,
        normalizedPath,
        ctx.buildResourceUrl(normalizedPath, false),
        response.headers,
        safeMtime,
        content.byteLength,
        signal
    );
}

export async function uploadFileChunked(
    ctx: WebDavTransferContext,
    path: string,
    content: ArrayBuffer,
    localMtime: number,
    onProgress?: (completedChunks: number, totalChunks: number) => void,
    signal?: AbortSignal
): Promise<RemoteItem> {
    const normalizedPath: string = ctx.resolveScopedPath(path, false, "PUT");
    const totalBytes: number = content.byteLength;
    if (totalBytes > MAX_CHUNKED_FILE_SIZE_BYTES) {
        throw new Error(
            `WebDAV PUT refused on oversized chunked file (${totalBytes} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${normalizedPath}`
        );
    }

    const safeMtime: number = resolveUploadMtime(localMtime);
    const mtimeSeconds: number = Math.floor(safeMtime / 1000);
    const totalLengthHeader: string = String(totalBytes);
    const totalLengthHeaders: Record<string, string> = {
        "OC-Total-Length": totalLengthHeader
    };

    util.throwIfAborted(signal);
    const transferId: string = generateTransferId();
    const transferDirUrl: string = `${ctx.uploadsRootUrl}/${transferId}`;

    const mkcolResp: RequestUrlResponse = await ctx.requestWithRetry(
        {
            headers: totalLengthHeaders,
            method: "MKCOL",
            path: normalizedPath,
            signal,
            timeoutMs: CHUNK_UPLOAD_TIMEOUT_MS
        },
        true,
        transferDirUrl
    );
    if (mkcolResp.status !== 201 && mkcolResp.status !== 405) {
        throw formatStatusError("MKCOL", normalizedPath, mkcolResp.status);
    }

    const chunkSizeBytes: number = getChunkSizeBytes(ctx.chunkSizeMB);
    const totalChunks: number =
        totalBytes === 0 ? 1 : Math.ceil(totalBytes / chunkSizeBytes);
    const destinationUrl: string = ctx.buildResourceUrl(normalizedPath, false);
    let inMovePhase: boolean = false;
    let moveResp: RequestUrlResponse | null = null;

    try {
        for (
            let chunkIndex: number = 0;
            chunkIndex < totalChunks;
            chunkIndex += 1
        ) {
            util.throwIfAborted(signal);
            const start: number = chunkIndex * chunkSizeBytes;
            const end: number = Math.min(start + chunkSizeBytes, totalBytes);
            const chunkBuffer: ArrayBuffer = content.slice(start, end);
            const paddedIndex: string = String(chunkIndex + 1).padStart(
                CHUNK_INDEX_PAD_LENGTH,
                "0"
            );
            const chunkUrl: string = `${transferDirUrl}/${paddedIndex}`;
            const putResp: RequestUrlResponse = await ctx.requestWithRetry(
                {
                    body: chunkBuffer,
                    contentType: OCTET_STREAM_CONTENT_TYPE,
                    headers: totalLengthHeaders,
                    method: "PUT",
                    path: normalizedPath,
                    signal,
                    timeoutMs: CHUNK_UPLOAD_TIMEOUT_MS
                },
                false,
                chunkUrl
            );
            if (
                putResp.status !== 200 &&
                putResp.status !== 201 &&
                putResp.status !== 204
            ) {
                throw formatStatusError("PUT", normalizedPath, putResp.status);
            }
            if (!signal?.aborted) {
                onProgress?.(chunkIndex + 1, totalChunks);
            }
        }

        util.throwIfAborted(signal);
        const assembleUrl: string = `${transferDirUrl}/.file`;
        inMovePhase = true;
        moveResp = await ctx.requestWithRetry(
            {
                headers: {
                    Destination: destinationUrl,
                    "OC-Total-Length": totalLengthHeader,
                    Overwrite: "T",
                    "X-OC-Mtime": String(mtimeSeconds)
                },
                method: "MOVE",
                path: normalizedPath,
                retryOnNetworkError: false,
                retryOnTimeout: false,
                signal,
                timeoutMs: CHUNK_ASSEMBLY_TIMEOUT_MS
            },
            false,
            assembleUrl
        );
        if (
            moveResp.status !== 200 &&
            moveResp.status !== 201 &&
            moveResp.status !== 204
        ) {
            throw formatStatusError("MOVE", normalizedPath, moveResp.status);
        }
    } catch (err: unknown) {
        const isMoveTransportOrTimeout: boolean =
            (inMovePhase &&
                moveResp === null &&
                (isWebDavTimeoutError(err) || err instanceof Error)) ||
            moveResp?.status === 502 ||
            moveResp?.status === 504;
        const skipCleanup: boolean =
            isMoveTransportOrTimeout ||
            (inMovePhase && isSyncCancelledError(err));
        if (!skipCleanup) {
            await cleanupTransferDir(ctx, transferDirUrl, normalizedPath);
        }
        throw err;
    }

    return await reconcileUploadedRemoteItem(
        ctx,
        normalizedPath,
        destinationUrl,
        moveResp.headers,
        safeMtime,
        totalBytes,
        signal
    );
}

function validateContentRange(
    headers: Record<string, string> | null | undefined,
    normalizedPath: string,
    start: number,
    end: number,
    safeTotalSize: number
): void {
    const contentRange: string = extractHeaderValue(headers, "content-range");
    if (contentRange === "") {
        throw new Error(
            `WebDAV GET ${normalizedPath} returned 206 Partial Content without Content-Range header`
        );
    }
    const rangeMatch: RegExpExecArray | null =
        CONTENT_RANGE_REGEX.exec(contentRange);
    const rangeStart: number =
        rangeMatch !== null ? Number(rangeMatch[1]) : -1;
    const rangeEnd: number = rangeMatch !== null ? Number(rangeMatch[2]) : -1;
    const rawRangeTotal: string =
        rangeMatch !== null ? (rangeMatch[3] ?? "") : "";
    const rangeTotalMatches: boolean =
        rawRangeTotal === "*" || Number(rawRangeTotal) === safeTotalSize;
    if (
        rangeMatch === null ||
        rangeStart !== start ||
        rangeEnd !== end ||
        !rangeTotalMatches
    ) {
        throw new Error(
            `WebDAV GET ${normalizedPath} returned mismatched Content-Range: ${contentRange}`
        );
    }
}
