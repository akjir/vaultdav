import type { RequestUrlResponse } from "obsidian";
import { log } from "../log";
import {
    type DownloadedFile,
    isSyncCancelledError,
    type RemoteItem,
    SyncCancelledError,
    type WebDavRequestOptions
} from "../types";
import { util } from "../utilities";
import {
    type ExtractedHeaderEtag,
    extractHeaderEtagInfo,
    extractHeaderValue,
    formatStatusError,
    resolveWebDavConcurrency,
    sanitizeIfMatchEtag
} from "./http";

export interface WebDavTransferContext {
    readonly buildResourceUrl: (path: string, isDirectory: boolean) => string;
    readonly buildSingleUploadHeaders: (
        mtimeSeconds: number
    ) => Record<string, string>;
    readonly chunkingThresholdMB: number;
    readonly chunkSizeMB: number;
    readonly enforceChunkingThresholdOnSinglePut: boolean;
    readonly etagFallbackHeaders: ReadonlyArray<string>;
    readonly maxConcurrency?: number;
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
    readonly supportsMtimeHeader: boolean;
    readonly transferTimeoutMs?: number;
    readonly uploadsRootUrl?: string;
}

interface ChunkDownloadState {
    assembled: Uint8Array<ArrayBuffer> | null;
    completedChunks: number;
    directResult: ArrayBuffer | null;
    failed: boolean;
    fullBodyReceived: boolean;
    observedEtag: string;
    strongIfRangeEtag: string;
}

export const MAX_CHUNKED_FILE_SIZE_BYTES: number = 1024 * 1024 * 1024;
export const MAX_CHUNKING_THRESHOLD_MB: number = 512;
export const MAX_CHUNK_SIZE_MB: number = 512;
export const MAX_DOWNLOAD_CHUNKS: number = 4096;
export const OCTET_STREAM_CONTENT_TYPE: string = "application/octet-stream";

const BYTES_PER_MB: number = 1024 * 1024;
const CONTENT_RANGE_REGEX: RegExp = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i;
const DEFAULT_CHUNKING_THRESHOLD_MB: number = 90;
const DEFAULT_CHUNK_SIZE_MB: number = 10;
const TRANSFER_TIMEOUT_MS: number = 60000;

function applyChunkDownloadResponse(
    state: ChunkDownloadState,
    response: RequestUrlResponse,
    normalizedPath: string,
    chunkIndex: number,
    start: number,
    end: number,
    safeTotalSize: number,
    totalChunks: number,
    runController: AbortController,
    onProgress?: (completedChunks: number, totalChunks: number) => void,
    signal?: AbortSignal
): void {
    const rawBuffer: ArrayBuffer = response.arrayBuffer;
    if (response.status === 206) {
        const expectedLength: number = end - start + 1;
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
        } else {
            if (state.assembled === null) {
                state.assembled = new Uint8Array(safeTotalSize);
            }
            state.assembled.set(new Uint8Array(rawBuffer), start);
            state.completedChunks += 1;
        }
        if (!signal?.aborted) {
            onProgress?.(state.completedChunks, totalChunks);
        }
        return;
    }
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
    const transferTimeoutMs: number = resolveContextTransferTimeoutMs(ctx);
    const totalChunks: number = Math.ceil(safeTotalSize / chunkSizeBytes);
    if (totalChunks > MAX_DOWNLOAD_CHUNKS) {
        throw new Error(
            `WebDAV GET refused: chunk count (${totalChunks}) exceeds maximum (${MAX_DOWNLOAD_CHUNKS}) for ${normalizedPath}`
        );
    }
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

    const state: ChunkDownloadState = {
        assembled: null,
        completedChunks: 0,
        directResult: null,
        failed: false,
        fullBodyReceived: false,
        observedEtag: util.normalizeEtag(expectedEtag),
        strongIfRangeEtag: sanitizeIfMatchEtag(expectedEtag)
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
        try {
            const response: RequestUrlResponse = await ctx.requestWithRetry(
                {
                    headers: {
                        ...(state.strongIfRangeEtag !== ""
                            ? { "If-Range": `"${state.strongIfRangeEtag}"` }
                            : {}),
                        Range: `bytes=${start}-${end}`
                    },
                    method: "GET",
                    path: normalizedPath,
                    signal: runController.signal,
                    timeoutMs: transferTimeoutMs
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
            const responseEtagInfo: ExtractedHeaderEtag = extractHeaderEtagInfo(
                response.headers,
                ctx.etagFallbackHeaders
            );
            if (
                response.status === 206 &&
                totalChunks > 1 &&
                responseEtagInfo.isWeak
            ) {
                throw new Error(
                    `WebDAV GET ${normalizedPath} returned weak ETag on multi-chunk 206 Partial Content response`
                );
            }
            recordChunkResponseEtag(state, responseEtagInfo, normalizedPath);
            applyChunkDownloadResponse(
                state,
                response,
                normalizedPath,
                chunkIndex,
                start,
                end,
                safeTotalSize,
                totalChunks,
                runController,
                onProgress,
                signal
            );
        } catch (err: unknown) {
            if (signal?.aborted === true) {
                throw isSyncCancelledError(err)
                    ? err
                    : new SyncCancelledError();
            }
            if (
                state.fullBodyReceived ||
                (state.failed && isSyncCancelledError(err))
            ) {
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
            await runChunkDownloadWorkers(
                totalChunks,
                downloadChunk,
                state,
                resolveWebDavConcurrency(ctx.maxConcurrency),
                signal
            );
        }
        util.throwIfAborted(signal);
        if (state.directResult !== null) {
            return state.directResult;
        }
        if (state.assembled === null || state.completedChunks !== totalChunks) {
            throw new Error(
                `WebDAV GET ${normalizedPath} incomplete chunked download (${state.completedChunks}/${totalChunks} chunks)`
            );
        }
        return state.assembled.buffer;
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
            timeoutMs: resolveContextTransferTimeoutMs(ctx)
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
            response.headers,
            ctx.etagFallbackHeaders
        );
        const mtime: number = parseLastModifiedHeader(response.headers);
        return {
            content: response.arrayBuffer,
            etag: headerEtagInfo.etag,
            ...(headerEtagInfo.isWeak ? { isWeakEtag: true } : {}),
            mtime
        };
    }
    throw formatStatusError("GET", normalizedPath, response.status);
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

export function getChunkSizeBytes(chunkSizeMB: number): number {
    if (Number.isFinite(chunkSizeMB) && chunkSizeMB > 0) {
        const clampedMb: number = Math.min(chunkSizeMB, MAX_CHUNK_SIZE_MB);
        return Math.max(1, Math.floor(clampedMb * BYTES_PER_MB));
    }
    return DEFAULT_CHUNK_SIZE_MB * BYTES_PER_MB;
}

function parseLastModifiedHeader(
    headers: Record<string, string> | null | undefined
): number {
    const rawLastModified: string = extractHeaderValue(
        headers,
        "last-modified"
    );
    const parsedMtime: number =
        rawLastModified !== "" ? Date.parse(rawLastModified) : 0;
    return Number.isFinite(parsedMtime) && parsedMtime > 0
        ? util.toSecondPrecision(parsedMtime)
        : 0;
}

export async function reconcileUploadedRemoteItem(
    ctx: WebDavTransferContext,
    normalizedPath: string,
    destinationUrl: string,
    responseHeaders: Record<string, string> | null | undefined,
    safeMtime: number,
    totalBytes: number,
    signal?: AbortSignal
): Promise<RemoteItem> {
    const headerEtagInfo: ExtractedHeaderEtag = extractHeaderEtagInfo(
        responseHeaders,
        ctx.etagFallbackHeaders
    );
    if (headerEtagInfo.etag !== "") {
        const headerMtime: number = !ctx.supportsMtimeHeader
            ? parseLastModifiedHeader(responseHeaders)
            : 0;
        return {
            etag: headerEtagInfo.etag,
            href: destinationUrl,
            isDirectory: false,
            ...(headerEtagInfo.isWeak ? { isWeakEtag: true } : {}),
            mtime: headerMtime > 0 ? headerMtime : safeMtime,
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

function recordChunkResponseEtag(
    state: ChunkDownloadState,
    responseEtagInfo: ExtractedHeaderEtag,
    normalizedPath: string
): void {
    if (responseEtagInfo.etag === "") {
        return;
    }
    if (
        state.observedEtag !== "" &&
        responseEtagInfo.etag !== state.observedEtag
    ) {
        throw new Error(
            `WebDAV GET ${normalizedPath} ETag changed during chunked download (expected ${state.observedEtag}, got ${responseEtagInfo.etag})`
        );
    }
    state.observedEtag = responseEtagInfo.etag;
    if (state.strongIfRangeEtag === "" && !responseEtagInfo.isWeak) {
        const strongCandidate: string = sanitizeIfMatchEtag(
            responseEtagInfo.etag
        );
        if (strongCandidate !== "") {
            state.strongIfRangeEtag = strongCandidate;
        }
    }
}

export function resolveContextTransferTimeoutMs(
    ctx: WebDavTransferContext
): number {
    return ctx.transferTimeoutMs !== undefined &&
        Number.isFinite(ctx.transferTimeoutMs) &&
        ctx.transferTimeoutMs > 0
        ? Math.floor(ctx.transferTimeoutMs)
        : TRANSFER_TIMEOUT_MS;
}

export function resolveUploadMtime(localMtime: number): number {
    const normalized: number = util.toSecondPrecision(localMtime);
    return normalized > 0 ? normalized : util.toSecondPrecision(Date.now());
}

async function runChunkDownloadWorkers(
    totalChunks: number,
    downloadChunk: (chunkIndex: number) => Promise<void>,
    state: ChunkDownloadState,
    maxConcurrency: number,
    signal?: AbortSignal
): Promise<void> {
    const workerCount: number = Math.min(maxConcurrency, totalChunks - 1);
    let nextChunkIndex: number = 1;
    const errorState: {
        cancelledError: SyncCancelledError | null;
        firstError: unknown;
        hasError: boolean;
    } = {
        cancelledError: null,
        firstError: undefined,
        hasError: false
    };

    const worker = async (): Promise<void> => {
        while (
            !state.failed &&
            !state.fullBodyReceived &&
            !(signal?.aborted ?? false) &&
            nextChunkIndex < totalChunks
        ) {
            const chunkIndex: number = nextChunkIndex;
            nextChunkIndex += 1;
            try {
                await downloadChunk(chunkIndex);
            } catch (err: unknown) {
                if (
                    errorState.cancelledError === null &&
                    isSyncCancelledError(err)
                ) {
                    errorState.cancelledError = err;
                }
                if (!errorState.hasError) {
                    errorState.hasError = true;
                    errorState.firstError = err;
                }
                return;
            }
        }
    };

    const workers: Array<Promise<void>> = [];
    for (let i: number = 0; i < workerCount; i += 1) {
        workers.push(worker());
    }
    await Promise.allSettled(workers);
    if (errorState.cancelledError !== null) {
        throw errorState.cancelledError;
    }
    if (signal?.aborted === true) {
        throw new SyncCancelledError();
    }
    if (errorState.hasError) {
        throw errorState.firstError;
    }
}

export async function uploadFile(
    ctx: WebDavTransferContext,
    path: string,
    content: ArrayBuffer,
    localMtime: number,
    signal?: AbortSignal,
    expectedEtag?: string
): Promise<RemoteItem> {
    const normalizedPath: string = ctx.resolveScopedPath(path, false, "PUT");
    const maxSingleUploadBytes: number = ctx.enforceChunkingThresholdOnSinglePut
        ? getChunkingThresholdBytes(ctx.chunkingThresholdMB)
        : MAX_CHUNKED_FILE_SIZE_BYTES;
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
    const baseUploadHeaders: Record<string, string> =
        ctx.buildSingleUploadHeaders(mtimeSeconds);
    const safeIfMatchEtag: string =
        expectedEtag !== undefined ? sanitizeIfMatchEtag(expectedEtag) : "";
    const uploadHeaders: Record<string, string> =
        safeIfMatchEtag !== ""
            ? { ...baseUploadHeaders, "If-Match": `"${safeIfMatchEtag}"` }
            : baseUploadHeaders;
    const hasUploadHeaders: boolean = Object.keys(uploadHeaders).length > 0;
    const response: RequestUrlResponse = await ctx.requestWithRetry(
        {
            body: content,
            contentType: OCTET_STREAM_CONTENT_TYPE,
            ...(hasUploadHeaders ? { headers: uploadHeaders } : {}),
            method: "PUT",
            path: normalizedPath,
            signal,
            timeoutMs: resolveContextTransferTimeoutMs(ctx)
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
    const rangeTotal: number =
        rangeMatch !== null ? Number(rangeMatch[3]) : -1;
    if (
        rangeMatch === null ||
        rangeStart !== start ||
        rangeEnd !== end ||
        rangeTotal !== safeTotalSize
    ) {
        throw new Error(
            `WebDAV GET ${normalizedPath} returned mismatched Content-Range: ${contentRange}`
        );
    }
}
