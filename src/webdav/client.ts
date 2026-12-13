import { requestUrl, type RequestUrlParam, type RequestUrlResponse } from "obsidian";
import { log, redactSensitiveText } from "../log";
import {
    type CompiledIgnoreRule,
    type ConnectionCheckResult,
    type DownloadedFile,
    isSyncCancelledError,
    type MultiStatusParseOptions,
    type MultiStatusResult,
    type RemoteItem,
    type RemoteWalkOptions,
    type SkippedPathWarningTracker,
    type SyncLogEvent,
    type WebDavClientConfig,
    type WebDavRequestOptions
} from "../types";
import { util } from "../utilities";
import {
    buildPropfindBody,
    isRemoteDirectoryEmpty,
    parseMultiStatusWithSelf,
    parseSingleStat
} from "./xml_parser";

interface SanitizedClientSettings {
    chunkingThresholdMB: number;
    chunkSizeMB: number;
    remoteBaseDir: string;
    username: string;
}

interface WalkDirectoryFetchResult {
    items: RemoteItem[];
    omitted: number;
    warnings: SyncLogEvent[];
}

export const MAX_CHUNKED_FILE_SIZE_BYTES: number = 1024 * 1024 * 1024;
export const MAX_FILE_SIZE_BYTES: number = util.MAX_FILE_SIZE_BYTES;

const BYTES_PER_MB: number = 1024 * 1024;
const CHUNK_ASSEMBLY_TIMEOUT_MS: number = 300000;
const CHUNK_DOWNLOAD_CONCURRENCY: number = 4;
const CHUNK_INDEX_PAD_LENGTH: number = 16;
const CHUNK_UPLOAD_TIMEOUT_MS: number = 60000;
const CONTENT_RANGE_REGEX: RegExp = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i;
const DEFAULT_CHUNKING_THRESHOLD_MB: number = 90;
const DEFAULT_CHUNK_SIZE_MB: number = 10;
const DEFAULT_MAX_RETRIES: number = 3;
const DEFAULT_REQUEST_TIMEOUT_MS: number = 30000;
const DEFAULT_RETRY_BASE_MS: number = 500;
const FILES_DAV_MARKER: string = "/remote.php/dav/files/";
const MAX_CHUNKING_THRESHOLD_MB: number = 512;
const MAX_CHUNK_SIZE_MB: number = 512;
const MAX_RETRY_AFTER_HEADER_LENGTH: number = 128;
const MAX_RETRY_AFTER_MS: number = 60000;
const OCTET_STREAM_CONTENT_TYPE: string = "application/octet-stream";
const RETRYABLE_STATUS_CODES: ReadonlySet<number> = new Set<number>([
    423,
    425,
    429,
    502,
    503,
    504
]);
const RETRY_AFTER_HTTP_DATE_REGEX: RegExp =
    /^(?:[A-Za-z]{3,9}, +\d{1,2}[- ][A-Za-z]{3}[- ]\d{2,4} +\d{2}:\d{2}:\d{2} +(?:GMT|UTC)|[A-Za-z]{3} +[A-Za-z]{3} +\d{1,2} +\d{2}:\d{2}:\d{2} +\d{4})$/i;
const RETRY_AFTER_SECONDS_REGEX: RegExp = /^\d+$/;
const RETRY_JITTER_MIN: number = 0.75;
const RETRY_JITTER_SPAN: number = 0.5;
const TRANSFER_TIMEOUT_MS: number = 60000;
const UPLOADS_DAV_MARKER: string = "/remote.php/dav/uploads/";
const WALK_CONCURRENCY: number = 4;
const XML_CONTENT_TYPE: string = "application/xml; charset=utf-8";

function resolveMaxWalkItems(rawLimit?: number): number {
    if (
        rawLimit !== undefined &&
        Number.isFinite(rawLimit) &&
        rawLimit >= 1
    ) {
        return Math.min(util.MAX_WALK_ITEMS, Math.floor(rawLimit));
    }
    return util.MAX_WALK_ITEMS;
}

function sanitizeIfMatchEtag(rawEtag?: string): string {
    const normalized: string = util.normalizeEtag(rawEtag);
    if (
        normalized === "" ||
        normalized === "*" ||
        util.hasControlChars(normalized) ||
        normalized.includes('"')
    ) {
        return "";
    }
    return normalized;
}

export class WebDavClient {
    private readonly authHeader: string;
    private readonly baseUrl: string;
    private readonly configDir: string;
    private readonly retryBaseMs: number;
    private readonly settings: Readonly<SanitizedClientSettings>;
    private readonly uploadsRootUrl: string;
    private readonly userRootUrl: string;

    public constructor(
        config: WebDavClientConfig,
        retryBaseMs: number = DEFAULT_RETRY_BASE_MS,
        configDir: string = ""
    ) {
        if (
            typeof config.appPassword !== "string" ||
            util.hasControlChars(config.appPassword) ||
            config.appPassword.trim() === ""
        ) {
            throw new Error("Nextcloud app password must not be empty or invalid");
        }
        const safeAppPassword: string = config.appPassword.trim();
        const safeUsername: string =
            typeof config.username === "string"
                ? config.username.normalize("NFC").trim()
                : "";
        const frozenSettings: Readonly<SanitizedClientSettings> = Object.freeze({
            chunkSizeMB: config.chunkSizeMB,
            chunkingThresholdMB: config.chunkingThresholdMB,
            remoteBaseDir: config.remoteBaseDir,
            username: safeUsername
        });
        this.settings = frozenSettings;
        if (configDir !== "") {
            const normalizedConfigDir: string =
                util.normalizeVaultPath(configDir);
            if (normalizedConfigDir === "") {
                throw new Error(`Invalid Obsidian configDir: ${configDir}`);
            }
            this.configDir = normalizedConfigDir;
        } else {
            this.configDir = "";
        }
        this.retryBaseMs =
            Number.isFinite(retryBaseMs) && retryBaseMs >= 0
                ? retryBaseMs
                : DEFAULT_RETRY_BASE_MS;
        this.userRootUrl = util.buildNextcloudWebDavBaseUrl(
            config.url,
            frozenSettings.username,
            ""
        );
        const markerIndex: number = this.userRootUrl.lastIndexOf(FILES_DAV_MARKER);
        this.uploadsRootUrl =
            markerIndex !== -1
                ? `${this.userRootUrl.slice(0, markerIndex)}${UPLOADS_DAV_MARKER}${this.userRootUrl.slice(markerIndex + FILES_DAV_MARKER.length)}`
                : `${this.userRootUrl}/uploads`;
        this.baseUrl = util.buildNextcloudWebDavBaseUrl(
            config.url,
            frozenSettings.username,
            util.normalizeVaultPath(frozenSettings.remoteBaseDir)
        );
        this.authHeader = util.encodeBasicAuth(
            frozenSettings.username,
            safeAppPassword
        );
    }

    private assertValidRemoteBaseDir(): string {
        const normalizedBase: string = util.normalizeVaultPath(
            this.settings.remoteBaseDir
        );
        if (normalizedBase === "") {
            throw new Error("WebDAV remoteBaseDir must not be empty");
        }
        if (util.isExcludedPath(normalizedBase, this.configDir)) {
            throw new Error(
                `WebDAV remoteBaseDir refused on excluded path: ${normalizedBase}`
            );
        }
        return normalizedBase;
    }

    public buildResourceUrl(path: string, isDirectory: boolean): string {
        this.assertValidRemoteBaseDir();
        const encodedRel: string = util.encodeWebDavPath(path);
        const rawUrl: string =
            encodedRel === "" ? this.baseUrl : `${this.baseUrl}/${encodedRel}`;
        if (isDirectory && !rawUrl.endsWith("/")) {
            return `${rawUrl}/`;
        }
        return rawUrl;
    }

    public async checkConnection(signal?: AbortSignal): Promise<boolean> {
        return (await this.probeConnection(signal)).ok;
    }

    private async cleanupTransferDir(
        transferDirUrl: string,
        normalizedPath: string
    ): Promise<void> {
        try {
            await this.requestWithRetry(
                {
                    method: "DELETE",
                    path: normalizedPath,
                    timeoutMs: CHUNK_UPLOAD_TIMEOUT_MS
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

    public computeRetryDelayMs(
        attempt: number,
        headers?: Record<string, string> | null,
        nowMs: number = Date.now()
    ): number {
        const safeAttempt: number =
            Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
        const rawBaseDelay: number =
            this.retryBaseMs > 0
                ? this.retryBaseMs * Math.pow(2, safeAttempt)
                : 0;
        let jitteredDelay: number = 0;
        if (rawBaseDelay > 0) {
            const multiplier: number =
                RETRY_JITTER_MIN + Math.random() * RETRY_JITTER_SPAN;
            const rawJittered: number = rawBaseDelay * multiplier;
            jitteredDelay = Number.isFinite(rawJittered)
                ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.round(rawJittered)))
                : MAX_RETRY_AFTER_MS;
        }
        const retryAfterMs: number | null = this.parseRetryAfterMs(headers, nowMs);
        return retryAfterMs !== null
            ? Math.min(MAX_RETRY_AFTER_MS, Math.max(jitteredDelay, retryAfterMs))
            : jitteredDelay;
    }

    public async createDirectory(
        path: string,
        signal?: AbortSignal
    ): Promise<void> {
        const normalizedPath: string = this.resolveScopedPath(path, false, "MKCOL");
        const response: RequestUrlResponse = await this.requestWithRetry(
            {
                method: "MKCOL",
                path: normalizedPath,
                signal
            },
            true
        );
        if (response.status === 201 || response.status === 405) {
            return;
        }
        throw this.formatStatusError("MKCOL", normalizedPath, response.status);
    }

    public async deleteItem(
        path: string,
        isDirectory: boolean,
        signal?: AbortSignal,
        expectedEtag?: string
    ): Promise<void> {
        util.throwIfAborted(signal);
        const normalizedPath: string = this.resolveScopedPath(
            path,
            false,
            "DELETE"
        );
        let ifMatchEtag: string = "";
        if (isDirectory) {
            const listResp: RequestUrlResponse = await this.requestWithRetry(
                {
                    body: buildPropfindBody(),
                    contentType: XML_CONTENT_TYPE,
                    depth: "1",
                    method: "PROPFIND",
                    path: normalizedPath,
                    signal
                },
                true
            );
            util.throwIfAborted(signal);
            if (listResp.status === 404) {
                return;
            }
            if (listResp.status !== 207 && listResp.status !== 200) {
                throw this.formatStatusError(
                    "PROPFIND",
                    normalizedPath,
                    listResp.status
                );
            }
            const isEmpty: boolean = isRemoteDirectoryEmpty(
                listResp.text,
                this.settings.username,
                this.settings.remoteBaseDir,
                normalizedPath
            );
            if (!isEmpty) {
                throw new Error(
                    `ENOTEMPTY: Remote directory not empty: ${normalizedPath}`
                );
            }
        } else {
            ifMatchEtag = sanitizeIfMatchEtag(expectedEtag);
            if (ifMatchEtag === "") {
                const remoteStat: RemoteItem | null = await this.statRemote(
                    normalizedPath,
                    false,
                    signal
                );
                util.throwIfAborted(signal);
                if (remoteStat === null) {
                    return;
                }
                if (remoteStat.isDirectory) {
                    throw new Error(
                        `WebDAV DELETE refused because remote target is a directory: ${normalizedPath}`
                    );
                }
                ifMatchEtag = sanitizeIfMatchEtag(remoteStat.etag);
            }
        }
        const deleteHeaders: Record<string, string> | undefined =
            !isDirectory && ifMatchEtag !== ""
                ? { "If-Match": `"${ifMatchEtag}"` }
                : undefined;
        const response: RequestUrlResponse = await this.requestWithRetry(
            {
                ...(deleteHeaders !== undefined
                    ? { headers: deleteHeaders }
                    : {}),
                method: "DELETE",
                path: normalizedPath,
                signal
            },
            isDirectory
        );
        if (
            response.status === 200 ||
            response.status === 204 ||
            response.status === 404
        ) {
            return;
        }
        throw this.formatStatusError("DELETE", normalizedPath, response.status);
    }

    public async downloadFile(
        path: string,
        signal?: AbortSignal
    ): Promise<ArrayBuffer> {
        const downloaded: DownloadedFile =
            await this.downloadFileWithMetadata(path, signal);
        return downloaded.content;
    }

    public async downloadFileChunked(
        path: string,
        totalSize: number,
        onProgress?: (completedChunks: number, totalChunks: number) => void,
        expectedEtag?: string,
        signal?: AbortSignal
    ): Promise<ArrayBuffer> {
        util.throwIfAborted(signal);
        const normalizedPath: string = this.resolveScopedPath(path, false, "GET");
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

        const chunkSizeBytes: number = this.getChunkSizeBytes();
        const totalChunks: number = Math.ceil(safeTotalSize / chunkSizeBytes);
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
                const response: RequestUrlResponse = await this.requestWithRetry(
                    {
                        headers: {
                            Range: `bytes=${start}-${end}`
                        },
                        method: "GET",
                        path: normalizedPath,
                        signal,
                        timeoutMs: TRANSFER_TIMEOUT_MS
                    },
                    false
                );
                util.throwIfAborted(signal);
                if (state.failed || state.fullBodyReceived) {
                    return;
                }
                if (response.status !== 206 && response.status !== 200) {
                    throw this.formatStatusError(
                        "GET",
                        normalizedPath,
                        response.status
                    );
                }
                const responseEtag: string = this.extractHeaderEtag(
                    response.headers
                );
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
                    const contentRange: string = this.extractHeaderValue(
                        response.headers,
                        "content-range"
                    );
                    if (contentRange !== "") {
                        const rangeMatch: RegExpExecArray | null =
                            CONTENT_RANGE_REGEX.exec(contentRange);
                        const rangeStart: number =
                            rangeMatch !== null ? Number(rangeMatch[1]) : -1;
                        const rangeEnd: number =
                            rangeMatch !== null ? Number(rangeMatch[2]) : -1;
                        const rawRangeTotal: string =
                            rangeMatch !== null ? (rangeMatch[3] ?? "") : "";
                        const rangeTotalMatches: boolean =
                            rawRangeTotal === "*" ||
                            Number(rawRangeTotal) === safeTotalSize;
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
                    if (state.assembled === null) {
                        state.directResult = rawBuffer;
                    } else {
                        state.assembled.set(new Uint8Array(rawBuffer), 0);
                    }
                    state.fullBodyReceived = true;
                    state.completedChunks = totalChunks;
                    if (!signal?.aborted) {
                        onProgress?.(state.completedChunks, totalChunks);
                    }
                }
            } catch (err: unknown) {
                state.failed = true;
                throw err;
            }
        };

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
        return state.assembled !== null ? state.assembled.buffer : new ArrayBuffer(0);
    }

    public async downloadFileWithMetadata(
        path: string,
        signal?: AbortSignal
    ): Promise<DownloadedFile> {
        const normalizedPath: string = this.resolveScopedPath(path, false, "GET");
        const response: RequestUrlResponse = await this.requestWithRetry(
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
            if (byteLength > MAX_FILE_SIZE_BYTES) {
                log.warn(
                    `Skipping download for oversized file (${byteLength} bytes exceeds ${MAX_FILE_SIZE_BYTES} bytes): ${normalizedPath}`
                );
                throw new Error(
                    `WebDAV GET refused on oversized file (${byteLength} bytes exceeds ${MAX_FILE_SIZE_BYTES} bytes): ${normalizedPath}`
                );
            }
            const etag: string = this.extractHeaderEtag(response.headers);
            const rawLastModified: string = this.extractHeaderValue(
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
                etag,
                mtime
            };
        }
        throw this.formatStatusError("GET", normalizedPath, response.status);
    }

    public async ensureRemoteBaseDir(signal?: AbortSignal): Promise<void> {
        util.throwIfAborted(signal);
        const normalizedBaseDir: string = this.assertValidRemoteBaseDir();
        const levels: string[] = util.getFolderLevels(normalizedBaseDir, true);

        for (const levelPath of levels) {
            util.throwIfAborted(signal);
            const encodedLevel: string = util.encodeWebDavPath(levelPath);
            const targetUrl: string = `${this.userRootUrl}/${encodedLevel}/`;

            const propfindResp: RequestUrlResponse = await this.requestWithRetry(
                {
                    body: buildPropfindBody(),
                    contentType: XML_CONTENT_TYPE,
                    depth: "0",
                    method: "PROPFIND",
                    path: levelPath,
                    signal
                },
                true,
                targetUrl
            );
            util.throwIfAborted(signal);

            if (propfindResp.status === 207 || propfindResp.status === 200) {
                if (propfindResp.text.trim() !== "") {
                    const item: RemoteItem | null = parseSingleStat(
                        propfindResp.text,
                        this.settings.username,
                        "",
                        levelPath
                    );
                    if (item !== null && !item.isDirectory) {
                        throw new Error(
                            `WebDAV PROPFIND ${levelPath} failed (remote path is not a directory)`
                        );
                    }
                }
                continue;
            }
            if (propfindResp.status === 404) {
                const mkcolResp: RequestUrlResponse = await this.requestWithRetry(
                    {
                        method: "MKCOL",
                        path: levelPath,
                        signal
                    },
                    true,
                    targetUrl
                );
                if (mkcolResp.status !== 201 && mkcolResp.status !== 405) {
                    throw this.formatStatusError("MKCOL", levelPath, mkcolResp.status);
                }
                continue;
            }
            throw this.formatStatusError("PROPFIND", levelPath, propfindResp.status);
        }
    }

    private async executeRequest(
        param: RequestUrlParam,
        method: string,
        path: string,
        timeoutMs?: number
    ): Promise<RequestUrlResponse> {
        if (
            timeoutMs === undefined ||
            !Number.isFinite(timeoutMs) ||
            timeoutMs <= 0
        ) {
            return await requestUrl(param);
        }
        let timerId: number | null = null;
        try {
            return await Promise.race([
                requestUrl(param),
                new Promise<never>(
                    (_resolve, reject: (reason?: unknown) => void) => {
                        timerId = window.setTimeout(() => {
                            reject(
                                new Error(
                                    `WebDAV ${method} ${path} timed out after ${timeoutMs}ms`
                                )
                            );
                        }, timeoutMs);
                    }
                )
            ]);
        } finally {
            if (timerId !== null) {
                window.clearTimeout(timerId);
            }
        }
    }

    public extractHeaderEtag(
        headers: Record<string, string> | null | undefined
    ): string {
        if (headers === null || headers === undefined) {
            return "";
        }
        for (const [key, value] of Object.entries(headers)) {
            const lower: string = key.toLowerCase();
            if (lower === "etag" || lower === "oc-etag") {
                const normalized: string = util.normalizeEtag(value);
                if (normalized !== "") {
                    return normalized;
                }
            }
        }
        return "";
    }

    private extractHeaderValue(
        headers: Record<string, string> | null | undefined,
        lowerName: string
    ): string {
        if (headers === null || headers === undefined) {
            return "";
        }
        for (const [key, value] of Object.entries(headers)) {
            if (key.toLowerCase() === lowerName) {
                return typeof value === "string" ? value.trim() : "";
            }
        }
        return "";
    }

    public formatStatusError(method: string, path: string, status: number): Error {
        const displayPath: string = path === "" ? "/" : path;
        if (status === 401) {
            return new Error(`WebDAV ${method} ${displayPath} failed (401 Unauthorized)`);
        }
        if (status === 403) {
            return new Error(`WebDAV ${method} ${displayPath} failed (403 Forbidden)`);
        }
        if (status === 404) {
            return new Error(`WebDAV ${method} ${displayPath} failed (404 Not Found)`);
        }
        if (status === 409) {
            return new Error(`WebDAV ${method} ${displayPath} failed (409 Conflict)`);
        }
        if (status === 412) {
            return new Error(
                `WebDAV ${method} ${displayPath} failed (412 Precondition Failed)`
            );
        }
        if (status === 423) {
            return new Error(`WebDAV ${method} ${displayPath} failed (423 Locked)`);
        }
        if (status === 425) {
            return new Error(`WebDAV ${method} ${displayPath} failed (425 Too Early)`);
        }
        if (status === 429) {
            return new Error(
                `WebDAV ${method} ${displayPath} failed (429 Too Many Requests)`
            );
        }
        if (status === 502) {
            return new Error(
                `WebDAV ${method} ${displayPath} failed (502 Bad Gateway)`
            );
        }
        if (status === 503) {
            return new Error(
                `WebDAV ${method} ${displayPath} failed (503 Service Unavailable)`
            );
        }
        if (status === 504) {
            return new Error(
                `WebDAV ${method} ${displayPath} failed (504 Gateway Timeout)`
            );
        }
        if (status === 507) {
            return new Error(
                `WebDAV ${method} ${displayPath} failed (507 Insufficient Storage)`
            );
        }
        return new Error(`WebDAV ${method} ${displayPath} failed (HTTP ${status})`);
    }

    private generateTransferId(): string {
        if (
            typeof crypto !== "undefined" &&
            typeof crypto.randomUUID === "function"
        ) {
            return crypto.randomUUID();
        }
        const randomSuffix: string = Math.floor(Math.random() * 1e9).toString(36);
        return `${Date.now()}-${randomSuffix}`;
    }

    private getChunkingThresholdBytes(): number {
        const mb: number = this.settings.chunkingThresholdMB;
        if (Number.isFinite(mb) && mb >= 1) {
            const clampedMb: number = Math.min(
                MAX_CHUNKING_THRESHOLD_MB,
                Math.floor(mb)
            );
            return clampedMb * BYTES_PER_MB;
        }
        return DEFAULT_CHUNKING_THRESHOLD_MB * BYTES_PER_MB;
    }

    private getChunkSizeBytes(): number {
        const mb: number = this.settings.chunkSizeMB;
        if (Number.isFinite(mb) && mb > 0) {
            const clampedMb: number = Math.min(mb, MAX_CHUNK_SIZE_MB);
            return Math.max(1, Math.floor(clampedMb * BYTES_PER_MB));
        }
        return DEFAULT_CHUNK_SIZE_MB * BYTES_PER_MB;
    }

    public getRemoteTarget(): string {
        return this.baseUrl;
    }

    private ingestPrunedDescendants(
        parentDirPath: string,
        cachedDescendants: ReadonlyArray<RemoteItem>,
        discovered: RemoteItem[],
        seenLowerPaths: Map<string, string>,
        visitedLowerDirs: Set<string>,
        maxItems: number,
        walkTracker: SkippedPathWarningTracker,
        targetWarnings?: SyncLogEvent[],
        customIgnoreMatchers?: ReadonlyArray<CompiledIgnoreRule>
    ): void {
        const requiredPrefix: string = `${parentDirPath}/`;
        for (const descendant of cachedDescendants) {
            if (
                typeof descendant !== "object" ||
                descendant === null ||
                typeof descendant.path !== "string"
            ) {
                continue;
            }
            const normDescPath: string = util.normalizeVaultPath(
                descendant.path
            );
            if (
                normDescPath === "" ||
                !normDescPath.startsWith(requiredPrefix) ||
                util.isExcludedPath(
                    normDescPath,
                    this.configDir,
                    customIgnoreMatchers
                )
            ) {
                continue;
            }
            const isDescDir: boolean = Boolean(descendant.isDirectory);
            const depth: number = util.getPathDepth(normDescPath);
            if (depth > util.MAX_WALK_DEPTH) {
                const safeDisplay: string = redactSensitiveText(
                    util.formatSkippedPathForLog(normDescPath)
                );
                this.recordSkippedWalkWarning(
                    isDescDir,
                    `Skipping remote ${isDescDir ? "folder" : "file"} exceeding maximum depth (${util.MAX_WALK_DEPTH}): ${safeDisplay}`,
                    walkTracker,
                    targetWarnings
                );
                continue;
            }
            const descLower: string = normDescPath.toLowerCase();
            const existingPath: string | undefined =
                seenLowerPaths.get(descLower);
            if (existingPath !== undefined) {
                if (existingPath !== normDescPath) {
                    log.warn(
                        `Skipping case-colliding remote path: ${normDescPath} (collides with ${existingPath})`
                    );
                }
                continue;
            }
            if (discovered.length >= maxItems) {
                throw new Error(
                    `Remote walk aborted: discovered items exceeded maximum limit (${maxItems})`
                );
            }
            seenLowerPaths.set(descLower, normDescPath);
            if (isDescDir) {
                if (
                    !visitedLowerDirs.has(descLower) &&
                    depth >= util.MAX_WALK_DEPTH
                ) {
                    const safeDisplay: string = redactSensitiveText(
                        util.formatSkippedPathForLog(normDescPath)
                    );
                    this.recordSkippedWalkWarning(
                        true,
                        `Skipping descendants of remote folder at maximum depth (${util.MAX_WALK_DEPTH}): ${safeDisplay}`,
                        walkTracker,
                        targetWarnings
                    );
                }
                visitedLowerDirs.add(descLower);
            }
            const rawHref: string =
                typeof descendant.href === "string" ? descendant.href : "";
            const trimmedHref: string = rawHref.trim();
            const safeHref: string =
                trimmedHref !== "" && !util.hasControlChars(rawHref)
                    ? trimmedHref
                    : this.buildResourceUrl(normDescPath, isDescDir);
            const safeEtag: string =
                typeof descendant.etag === "string"
                    ? util.normalizeEtag(descendant.etag)
                    : "";
            const safeSize: number =
                !isDescDir &&
                typeof descendant.size === "number" &&
                Number.isSafeInteger(descendant.size) &&
                descendant.size >= 0
                    ? descendant.size
                    : 0;
            discovered.push({
                etag: safeEtag,
                href: safeHref,
                isDirectory: isDescDir,
                mtime: util.toSecondPrecision(descendant.mtime),
                path: normDescPath,
                size: safeSize
            });
        }
    }

    public async listDirectory(
        dirPath: string,
        signal?: AbortSignal
    ): Promise<RemoteItem[]> {
        const result: MultiStatusResult = await this.listDirectoryWithSelf(
            dirPath,
            signal
        );
        return result.items;
    }

    private async listDirectoryWithSelf(
        dirPath: string,
        signal?: AbortSignal,
        parseOptions?: MultiStatusParseOptions
    ): Promise<MultiStatusResult> {
        const normalizedDir: string = this.resolveScopedPath(
            dirPath,
            true,
            "PROPFIND"
        );
        const response: RequestUrlResponse = await this.requestWithRetry(
            {
                body: buildPropfindBody(),
                contentType: XML_CONTENT_TYPE,
                depth: "1",
                method: "PROPFIND",
                path: normalizedDir,
                signal
            },
            true
        );
        util.throwIfAborted(signal);

        if (response.status !== 207 && response.status !== 200) {
            throw this.formatStatusError(
                "PROPFIND",
                normalizedDir,
                response.status
            );
        }

        return parseMultiStatusWithSelf(
            response.text,
            this.settings.username,
            this.settings.remoteBaseDir,
            normalizedDir,
            parseOptions
        );
    }

    private mergeSkippedWalkWarnings(
        dirWarnings: ReadonlyArray<SyncLogEvent>,
        dirOmitted: number,
        walkTracker: SkippedPathWarningTracker,
        targetWarnings?: SyncLogEvent[]
    ): void {
        for (const warningEvent of dirWarnings) {
            if (walkTracker.emitted < walkTracker.maxWarnings) {
                walkTracker.emitted += 1;
                if (warningEvent.message !== undefined) {
                    log.warn(warningEvent.message);
                }
                targetWarnings?.push(warningEvent);
            } else {
                walkTracker.omitted += 1;
            }
        }
        if (dirOmitted > 0) {
            walkTracker.omitted += dirOmitted;
        }
    }

    public async moveItem(
        sourcePath: string,
        destinationPath: string,
        isDirectory: boolean,
        signal?: AbortSignal
    ): Promise<boolean> {
        util.throwIfAborted(signal);
        const normalizedSource: string = this.resolveScopedPath(
            sourcePath,
            false,
            "MOVE"
        );
        const normalizedDest: string = this.resolveScopedPath(
            destinationPath,
            false,
            "MOVE"
        );
        if (normalizedSource === normalizedDest) {
            throw new Error(
                `WebDAV MOVE refused on identical paths: ${normalizedSource}`
            );
        }
        if (
            isDirectory &&
            normalizedDest
                .toLowerCase()
                .startsWith(`${normalizedSource.toLowerCase()}/`)
        ) {
            throw new Error(
                `WebDAV MOVE refused into descendant directory: ${normalizedSource} -> ${normalizedDest}`
            );
        }
        const response: RequestUrlResponse = await this.requestWithRetry(
            {
                headers: {
                    Destination: this.buildResourceUrl(
                        normalizedDest,
                        isDirectory
                    ),
                    Overwrite: "F"
                },
                method: "MOVE",
                path: normalizedSource,
                retryOnTimeout: false,
                signal
            },
            isDirectory
        );
        util.throwIfAborted(signal);
        if (
            response.status === 200 ||
            response.status === 201 ||
            response.status === 204
        ) {
            return true;
        }
        if (
            response.status === 404 ||
            response.status === 409 ||
            response.status === 412
        ) {
            return false;
        }
        throw this.formatStatusError("MOVE", normalizedSource, response.status);
    }

    public parseRetryAfterMs(
        headers: Record<string, string> | null | undefined,
        nowMs: number = Date.now()
    ): number | null {
        const raw: string = this.extractHeaderValue(headers, "retry-after");
        if (
            raw === "" ||
            raw.length > MAX_RETRY_AFTER_HEADER_LENGTH ||
            util.hasControlChars(raw)
        ) {
            return null;
        }
        if (RETRY_AFTER_SECONDS_REGEX.test(raw)) {
            const seconds: number = Number(raw);
            const delayMs: number = seconds * 1000;
            if (!Number.isFinite(seconds) || !Number.isFinite(delayMs)) {
                return MAX_RETRY_AFTER_MS;
            }
            return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.round(delayMs)));
        }
        if (!RETRY_AFTER_HTTP_DATE_REGEX.test(raw)) {
            return null;
        }
        const upper: string = raw.toUpperCase();
        const dateInput: string =
            upper.endsWith(" GMT") || upper.endsWith(" UTC")
                ? raw
                : `${raw} GMT`;
        const parsedDateMs: number = Date.parse(dateInput);
        if (!Number.isFinite(parsedDateMs)) {
            return null;
        }
        const safeNowMs: number = Number.isFinite(nowMs) ? nowMs : Date.now();
        const deltaMs: number = parsedDateMs - safeNowMs;
        if (!Number.isFinite(deltaMs)) {
            return null;
        }
        return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.round(deltaMs)));
    }

    public async probeConnection(
        signal?: AbortSignal
    ): Promise<ConnectionCheckResult> {
        util.throwIfAborted(signal);
        const normalizedBaseDir: string = this.assertValidRemoteBaseDir();

        const rootResp: RequestUrlResponse = await this.requestWithRetry(
            {
                body: buildPropfindBody(),
                contentType: XML_CONTENT_TYPE,
                depth: "0",
                method: "PROPFIND",
                path: "/",
                signal
            },
            true,
            `${this.userRootUrl}/`
        );
        util.throwIfAborted(signal);
        if (rootResp.status !== 207 && rootResp.status !== 200) {
            throw this.formatStatusError("PROPFIND", "/", rootResp.status);
        }
        const rootStat: RemoteItem | null = parseSingleStat(
            rootResp.text,
            this.settings.username,
            "",
            ""
        );
        if (rootStat === null || !rootStat.isDirectory) {
            return {
                baseDirExists: false,
                ok: false,
                reason: "Nextcloud user files root could not be verified."
            };
        }

        const targetUrl: string = this.buildResourceUrl("", true);
        const baseResp: RequestUrlResponse = await this.requestWithRetry(
            {
                body: buildPropfindBody(),
                contentType: XML_CONTENT_TYPE,
                depth: "0",
                method: "PROPFIND",
                path: normalizedBaseDir,
                signal
            },
            true,
            targetUrl
        );
        util.throwIfAborted(signal);
        if (baseResp.status === 404) {
            return { baseDirExists: false, ok: true };
        }
        if (baseResp.status !== 207 && baseResp.status !== 200) {
            throw this.formatStatusError(
                "PROPFIND",
                normalizedBaseDir,
                baseResp.status
            );
        }
        const baseStat: RemoteItem | null = parseSingleStat(
            baseResp.text,
            this.settings.username,
            "",
            normalizedBaseDir
        );
        if (baseStat === null) {
            return {
                baseDirExists: false,
                ok: false,
                reason: "remote folder could not be verified."
            };
        }
        if (!baseStat.isDirectory) {
            throw new Error(
                `WebDAV PROPFIND ${normalizedBaseDir} failed (remote path is not a directory)`
            );
        }
        return { baseDirExists: true, ok: true };
    }

    private processWalkDirectoryChildren(
        children: ReadonlyArray<RemoteItem>,
        discovered: RemoteItem[],
        seenLowerPaths: Map<string, string>,
        visitedLowerDirs: Set<string>,
        nextQueue: string[],
        activePruneFn: ((dir: RemoteItem) => RemoteItem[] | null) | undefined,
        maxItems: number,
        walkTracker: SkippedPathWarningTracker,
        targetWarnings?: SyncLogEvent[],
        customIgnoreMatchers?: ReadonlyArray<CompiledIgnoreRule>
    ): void {
        for (const item of children) {
            if (
                item.path === "" ||
                util.isExcludedPath(
                    item.path,
                    this.configDir,
                    customIgnoreMatchers
                )
            ) {
                continue;
            }
            const depth: number = util.getPathDepth(item.path);
            if (depth > util.MAX_WALK_DEPTH) {
                const safeDisplay: string = redactSensitiveText(
                    util.formatSkippedPathForLog(item.path)
                );
                this.recordSkippedWalkWarning(
                    item.isDirectory,
                    `Skipping remote ${item.isDirectory ? "folder" : "file"} exceeding maximum depth (${util.MAX_WALK_DEPTH}): ${safeDisplay}`,
                    walkTracker,
                    targetWarnings
                );
                continue;
            }
            const lowerPath: string = item.path.toLowerCase();
            const existingPath: string | undefined = seenLowerPaths.get(lowerPath);
            if (existingPath !== undefined) {
                if (existingPath !== item.path) {
                    log.warn(
                        `Skipping case-colliding remote path: ${item.path} (collides with ${existingPath})`
                    );
                }
                continue;
            }
            if (discovered.length >= maxItems) {
                throw new Error(
                    `Remote walk aborted: discovered items exceeded maximum limit (${maxItems})`
                );
            }
            seenLowerPaths.set(lowerPath, item.path);
            discovered.push(item);
            if (!item.isDirectory || visitedLowerDirs.has(lowerPath)) {
                continue;
            }
            visitedLowerDirs.add(lowerPath);
            if (depth >= util.MAX_WALK_DEPTH) {
                const safeDisplay: string = redactSensitiveText(
                    util.formatSkippedPathForLog(item.path)
                );
                this.recordSkippedWalkWarning(
                    true,
                    `Skipping descendants of remote folder at maximum depth (${util.MAX_WALK_DEPTH}): ${safeDisplay}`,
                    walkTracker,
                    targetWarnings
                );
                continue;
            }
            if (
                activePruneFn !== undefined &&
                util.normalizeEtag(item.etag) !== ""
            ) {
                const cachedDescendants: RemoteItem[] | null =
                    activePruneFn(item);
                if (cachedDescendants !== null) {
                    this.ingestPrunedDescendants(
                        item.path,
                        cachedDescendants,
                        discovered,
                        seenLowerPaths,
                        visitedLowerDirs,
                        maxItems,
                        walkTracker,
                        targetWarnings,
                        customIgnoreMatchers
                    );
                    continue;
                }
            }
            nextQueue.push(item.path);
        }
    }

    private recordSkippedWalkWarning(
        isDirectory: boolean,
        message: string,
        walkTracker: SkippedPathWarningTracker,
        targetWarnings?: SyncLogEvent[]
    ): void {
        if (walkTracker.emitted < walkTracker.maxWarnings) {
            walkTracker.emitted += 1;
            log.warn(message);
            targetWarnings?.push({
                isDirectory,
                kind: "warning",
                message
            });
        } else {
            walkTracker.omitted += 1;
        }
    }

    public async requestWithRetry(
        options: WebDavRequestOptions,
        isDirectory: boolean,
        urlOverride?: string
    ): Promise<RequestUrlResponse> {
        const url: string =
            urlOverride ?? this.buildResourceUrl(options.path, isDirectory);
        const headers: Record<string, string> = {
            Authorization: this.authHeader,
            "Cache-Control": "no-cache",
            ...(options.headers ?? {})
        };
        if (options.depth !== undefined) {
            headers["Depth"] = options.depth;
        }

        const param: RequestUrlParam = {
            body: options.body,
            contentType: options.contentType,
            headers,
            method: options.method,
            throw: false,
            url
        };

        const effectiveTimeoutMs: number =
            options.timeoutMs !== undefined &&
            Number.isFinite(options.timeoutMs) &&
            options.timeoutMs > 0
                ? options.timeoutMs
                : DEFAULT_REQUEST_TIMEOUT_MS;

        for (let attempt: number = 0; attempt <= DEFAULT_MAX_RETRIES; attempt += 1) {
            util.throwIfAborted(options.signal);
            try {
                const response: RequestUrlResponse = await this.executeRequest(
                    param,
                    options.method,
                    options.path,
                    effectiveTimeoutMs
                );
                const isRetryableStatus: boolean =
                    RETRYABLE_STATUS_CODES.has(response.status) &&
                    !(response.status === 504 && options.retryOnTimeout === false);
                if (isRetryableStatus) {
                    util.throwIfAborted(options.signal);
                    if (attempt < DEFAULT_MAX_RETRIES) {
                        const waitMs: number = this.computeRetryDelayMs(
                            attempt,
                            response.headers
                        );
                        log.debug(
                            `Retrying ${options.method} ${options.path} after HTTP ${response.status} (${waitMs}ms)`
                        );
                        await util.delay(waitMs, options.signal);
                        continue;
                    }
                }
                return response;
            } catch (err: unknown) {
                if (isSyncCancelledError(err)) {
                    throw err;
                }
                util.throwIfAborted(options.signal);
                const isMockError: boolean =
                    err instanceof Error &&
                    err.message.includes("requestUrl must be mocked");
                const isTimeoutError: boolean =
                    err instanceof Error &&
                    err.message.includes("timed out after");
                const allowRetry: boolean =
                    !isMockError &&
                    (!isTimeoutError || options.retryOnTimeout !== false);
                if (allowRetry && attempt < DEFAULT_MAX_RETRIES) {
                    const waitMs: number = this.computeRetryDelayMs(attempt);
                    log.debug(
                        `Retrying ${options.method} ${options.path} after request error (${waitMs}ms)`
                    );
                    await util.delay(waitMs, options.signal);
                    continue;
                }
                throw err;
            }
        }
        throw new Error(
            `WebDAV ${options.method} ${options.path} exhausted retry attempts`
        );
    }

    private resolveScopedPath(
        path: string,
        allowRoot: boolean,
        method: string
    ): string {
        this.assertValidRemoteBaseDir();
        const isExplicitRoot: boolean = util.isExplicitRootPath(path);
        const normalizedPath: string = util.normalizeVaultPath(path);
        if (normalizedPath === "") {
            if (allowRoot && isExplicitRoot) {
                return "";
            }
            throw new Error(`WebDAV ${method} refused on empty root path`);
        }
        if (util.isExcludedPath(normalizedPath, this.configDir)) {
            throw new Error(
                `WebDAV ${method} refused on excluded path: ${normalizedPath}`
            );
        }
        return normalizedPath;
    }

    public async statRemote(
        path: string,
        isDirectory: boolean = false,
        signal?: AbortSignal
    ): Promise<RemoteItem | null> {
        const normalizedPath: string = this.resolveScopedPath(
            path,
            true,
            "PROPFIND"
        );
        const response: RequestUrlResponse = await this.requestWithRetry(
            {
                body: buildPropfindBody(),
                contentType: XML_CONTENT_TYPE,
                depth: "0",
                method: "PROPFIND",
                path: normalizedPath,
                signal
            },
            isDirectory
        );
        util.throwIfAborted(signal);

        if (response.status === 404) {
            return null;
        }
        if (response.status !== 207 && response.status !== 200) {
            throw this.formatStatusError(
                "PROPFIND",
                normalizedPath,
                response.status
            );
        }

        return parseSingleStat(
            response.text,
            this.settings.username,
            this.settings.remoteBaseDir,
            normalizedPath
        );
    }

    public async uploadFile(
        path: string,
        content: ArrayBuffer,
        localMtime: number,
        signal?: AbortSignal
    ): Promise<RemoteItem> {
        const normalizedPath: string = this.resolveScopedPath(path, false, "PUT");
        const maxSingleUploadBytes: number = this.getChunkingThresholdBytes();
        if (content.byteLength > maxSingleUploadBytes) {
            log.warn(
                `Skipping upload for oversized file (${content.byteLength} bytes exceeds ${maxSingleUploadBytes} bytes): ${normalizedPath}`
            );
            throw new Error(
                `WebDAV PUT refused on oversized file (${content.byteLength} bytes exceeds ${maxSingleUploadBytes} bytes): ${normalizedPath}`
            );
        }
        const safeMtime: number =
            Number.isFinite(localMtime) && localMtime > 0
                ? util.toSecondPrecision(localMtime)
                : util.toSecondPrecision(Date.now());
        const mtimeSeconds: number = Math.floor(safeMtime / 1000);
        const response: RequestUrlResponse = await this.requestWithRetry(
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
            throw this.formatStatusError("PUT", normalizedPath, response.status);
        }

        const headerEtag: string = this.extractHeaderEtag(response.headers);
        if (headerEtag !== "") {
            return {
                etag: headerEtag,
                href: this.buildResourceUrl(normalizedPath, false),
                isDirectory: false,
                mtime: safeMtime,
                path: normalizedPath,
                size: content.byteLength
            };
        }

        let fallbackStat: RemoteItem | null = null;
        if (signal?.aborted !== true) {
            try {
                fallbackStat = await this.statRemote(
                    normalizedPath,
                    false,
                    signal
                );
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
            href: this.buildResourceUrl(normalizedPath, false),
            isDirectory: false,
            mtime: safeMtime,
            path: normalizedPath,
            size: content.byteLength
        };
    }

    public async uploadFileChunked(
        path: string,
        content: ArrayBuffer,
        localMtime: number,
        onProgress?: (completedChunks: number, totalChunks: number) => void,
        signal?: AbortSignal
    ): Promise<RemoteItem> {
        const normalizedPath: string = this.resolveScopedPath(path, false, "PUT");
        const totalBytes: number = content.byteLength;
        if (totalBytes > MAX_CHUNKED_FILE_SIZE_BYTES) {
            throw new Error(
                `WebDAV PUT refused on oversized chunked file (${totalBytes} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${normalizedPath}`
            );
        }

        const safeMtime: number =
            Number.isFinite(localMtime) && localMtime > 0
                ? util.toSecondPrecision(localMtime)
                : util.toSecondPrecision(Date.now());
        const mtimeSeconds: number = Math.floor(safeMtime / 1000);
        const totalLengthHeader: string = String(totalBytes);
        const totalLengthHeaders: Record<string, string> = {
            "OC-Total-Length": totalLengthHeader
        };

        util.throwIfAborted(signal);
        const transferId: string = this.generateTransferId();
        const transferDirUrl: string = `${this.uploadsRootUrl}/${transferId}`;

        const mkcolResp: RequestUrlResponse = await this.requestWithRetry(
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
            throw this.formatStatusError("MKCOL", normalizedPath, mkcolResp.status);
        }

        const chunkSizeBytes: number = this.getChunkSizeBytes();
        const totalChunks: number =
            totalBytes === 0 ? 1 : Math.ceil(totalBytes / chunkSizeBytes);
        const destinationUrl: string = this.buildResourceUrl(normalizedPath, false);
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
                const putResp: RequestUrlResponse = await this.requestWithRetry(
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
                    throw this.formatStatusError(
                        "PUT",
                        normalizedPath,
                        putResp.status
                    );
                }
                if (!signal?.aborted) {
                    onProgress?.(chunkIndex + 1, totalChunks);
                }
            }

            util.throwIfAborted(signal);
            const assembleUrl: string = `${transferDirUrl}/.file`;
            inMovePhase = true;
            moveResp = await this.requestWithRetry(
                {
                    headers: {
                        Destination: destinationUrl,
                        "OC-Total-Length": totalLengthHeader,
                        Overwrite: "T",
                        "X-OC-Mtime": String(mtimeSeconds)
                    },
                    method: "MOVE",
                    path: normalizedPath,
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
                throw this.formatStatusError(
                    "MOVE",
                    normalizedPath,
                    moveResp.status
                );
            }
        } catch (err: unknown) {
            const isMoveTimeout: boolean =
                (inMovePhase &&
                    moveResp === null &&
                    err instanceof Error &&
                    err.message.includes("timed out after")) ||
                moveResp?.status === 504;
            const skipCleanup: boolean =
                isMoveTimeout || (inMovePhase && isSyncCancelledError(err));
            if (!skipCleanup) {
                await this.cleanupTransferDir(transferDirUrl, normalizedPath);
            }
            throw err;
        }

        const headerEtag: string = this.extractHeaderEtag(moveResp.headers);
        if (headerEtag !== "") {
            return {
                etag: headerEtag,
                href: destinationUrl,
                isDirectory: false,
                mtime: safeMtime,
                path: normalizedPath,
                size: totalBytes
            };
        }

        let fallbackStat: RemoteItem | null = null;
        if (signal?.aborted !== true) {
            try {
                fallbackStat = await this.statRemote(
                    normalizedPath,
                    false,
                    signal
                );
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

    public async walkRemote(options?: RemoteWalkOptions): Promise<RemoteItem[]> {
        const signal: AbortSignal | undefined = options?.signal;
        const customIgnoreMatchers:
            | ReadonlyArray<CompiledIgnoreRule>
            | undefined = options?.customIgnoreMatchers;
        const targetWarnings: SyncLogEvent[] | undefined = options?.warnings;
        const maxItems: number = resolveMaxWalkItems(options?.maxItems);
        util.throwIfAborted(signal);
        const discovered: RemoteItem[] = [];
        const seenLowerPaths: Map<string, string> = new Map<string, string>();
        const visitedLowerDirs: Set<string> = new Set<string>([""]);
        const walkTracker: SkippedPathWarningTracker =
            util.createSkippedPathWarningTracker();
        let activePruneFn:
            | ((dir: RemoteItem) => RemoteItem[] | null)
            | undefined = options?.canPruneDirectory;
        let currentQueue: string[] = [""];
        let isRootBatch: boolean = true;

        while (currentQueue.length > 0) {
            util.throwIfAborted(signal);
            const batch: string[] = currentQueue;
            currentQueue = [];

            let batchResults: WalkDirectoryFetchResult[] = [];
            if (isRootBatch && activePruneFn !== undefined) {
                const dirTracker: SkippedPathWarningTracker =
                    util.createSkippedPathWarningTracker();
                const dirWarnings: SyncLogEvent[] = [];
                const rootResult: MultiStatusResult =
                    await this.listDirectoryWithSelf("", signal, {
                        configDir: this.configDir,
                        customIgnoreMatchers,
                        emitSummary: false,
                        tracker: dirTracker,
                        warnings: dirWarnings
                    });
                util.throwIfAborted(signal);
                if (
                    rootResult.self === null ||
                    util.normalizeEtag(rootResult.self.etag) === ""
                ) {
                    activePruneFn = undefined;
                    options?.onFullWalkFallback?.();
                }
                batchResults = [
                    {
                        items: rootResult.items,
                        omitted: dirTracker.omitted,
                        warnings: dirWarnings
                    }
                ];
            } else {
                const tasks: Array<() => Promise<WalkDirectoryFetchResult>> =
                    batch.map(
                        (dirPath: string) =>
                            async (): Promise<WalkDirectoryFetchResult> => {
                                const dirTracker: SkippedPathWarningTracker =
                                    util.createSkippedPathWarningTracker();
                                const dirWarnings: SyncLogEvent[] = [];
                                const result: MultiStatusResult =
                                    await this.listDirectoryWithSelf(
                                        dirPath,
                                        signal,
                                        {
                                            configDir: this.configDir,
                                            customIgnoreMatchers,
                                            emitSummary: false,
                                            tracker: dirTracker,
                                            warnings: dirWarnings
                                        }
                                    );
                                return {
                                    items: result.items,
                                    omitted: dirTracker.omitted,
                                    warnings: dirWarnings
                                };
                            }
                    );
                batchResults = await util.runConcurrent(
                    tasks,
                    WALK_CONCURRENCY,
                    signal
                );
            }
            isRootBatch = false;

            for (const entry of batchResults) {
                this.mergeSkippedWalkWarnings(
                    entry.warnings,
                    entry.omitted,
                    walkTracker,
                    targetWarnings
                );
                this.processWalkDirectoryChildren(
                    entry.items,
                    discovered,
                    seenLowerPaths,
                    visitedLowerDirs,
                    currentQueue,
                    activePruneFn,
                    maxItems,
                    walkTracker,
                    targetWarnings,
                    customIgnoreMatchers
                );
            }
        }

        if (walkTracker.omitted > 0) {
            const summaryMsg: string = `Skipped ${walkTracker.omitted} additional remote path(s) due to invalid path names or depth limits.`;
            log.warn(summaryMsg);
            targetWarnings?.push({
                kind: "warning",
                message: summaryMsg
            });
        }

        return discovered;
    }
}
