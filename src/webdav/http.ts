import {
    requestUrl,
    type RequestUrlParam,
    type RequestUrlResponse
} from "obsidian";
import { log } from "../log";
import {
    isSyncCancelledError,
    isWebDavTimeoutError,
    SyncCancelledError,
    type WebDavRequestOptions,
    WebDavTimeoutError
} from "../types";
import { util } from "../utilities";

export interface ExtractedHeaderEtag {
    readonly etag: string;
    readonly isWeak: boolean;
}

export interface HttpRetryContext {
    readonly authHeader: string;
    readonly buildResourceUrl: (path: string, isDirectory: boolean) => string;
    readonly defaultTimeoutMs?: number;
    readonly expectedOrigin: string;
    readonly retryBaseMs: number;
}

export const DEFAULT_CONCURRENCY: number = 4;
export const DEFAULT_MAX_RETRIES: number = 3;
export const DEFAULT_REQUEST_TIMEOUT_SECONDS: number = 30;
export const DEFAULT_RETRY_BASE_MS: number = 500;
export const MAX_CONCURRENCY: number = 5;
export const MAX_REQUEST_TIMEOUT_SECONDS: number = 300;
export const MAX_RETRY_AFTER_MS: number = 60000;
export const MAX_TRANSFER_TIMEOUT_MS: number = 600000;
export const MIN_CONCURRENCY: number = 1;
export const MIN_REQUEST_TIMEOUT_SECONDS: number = 5;

const DEFAULT_REQUEST_TIMEOUT_MS: number =
    DEFAULT_REQUEST_TIMEOUT_SECONDS * 1000;
const EMPTY_FALLBACK_HEADERS: ReadonlyArray<string> = Object.freeze<string[]>(
    []
);
const FORBIDDEN_HEADER_KEYS_LOWER: ReadonlySet<string> = new Set<string>([
    "__proto__",
    "constructor",
    "prototype"
]);
const HTTP_HEADER_NAME_TOKEN_REGEX: RegExp = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HTTP_OR_HTTPS_PROTOCOL_REGEX: RegExp = /^https?:\/\//i;
const MAX_RETRY_AFTER_HEADER_LENGTH: number = 128;
const MAX_TIMER_TIMEOUT_MS: number = 2_147_483_647;
const RETRY_AFTER_HTTP_DATE_REGEX: RegExp =
    /^(?:[A-Za-z]{3,9}, +\d{1,2}[- ][A-Za-z]{3}[- ]\d{2,4} +\d{2}:\d{2}:\d{2} +(?:GMT|UTC)|[A-Za-z]{3} +[A-Za-z]{3} +\d{1,2} +\d{2}:\d{2}:\d{2} +\d{4})$/i;
const RETRY_AFTER_SECONDS_REGEX: RegExp = /^\d+$/;
const RETRY_JITTER_MIN: number = 0.75;
const RETRY_JITTER_SPAN: number = 0.5;
const RETRYABLE_STATUS_CODES: ReadonlySet<number> = new Set<number>([
    423,
    425,
    429,
    502,
    503,
    504
]);
const STATUS_ERROR_LABELS: ReadonlyMap<number, string> = new Map<
    number,
    string
>([
    [401, "401 Unauthorized"],
    [403, "403 Forbidden"],
    [404, "404 Not Found"],
    [409, "409 Conflict"],
    [412, "412 Precondition Failed"],
    [423, "423 Locked"],
    [425, "425 Too Early"],
    [429, "429 Too Many Requests"],
    [502, "502 Bad Gateway"],
    [503, "503 Service Unavailable"],
    [504, "504 Gateway Timeout"],
    [507, "507 Insufficient Storage"]
]);

function assertUrlMatchesOrigin(url: string, expectedOrigin: string): void {
    if (
        util.hasControlChars(url) ||
        url.includes("\\") ||
        url !== url.trim()
    ) {
        throw new Error("WebDAV request URL is invalid");
    }
    if (!HTTP_OR_HTTPS_PROTOCOL_REGEX.test(url)) {
        throw new Error("WebDAV request refused: URL must use HTTP or HTTPS");
    }
    const schemeSepIndex: number = url.indexOf("://");
    const afterScheme: string = url.slice(schemeSepIndex + 3);
    const rawAuthority: string = afterScheme.slice(
        0,
        findAuthorityEnd(afterScheme)
    );
    if (rawAuthority === "") {
        throw new Error("WebDAV request URL is invalid");
    }
    if (rawAuthority.includes("@")) {
        throw new Error(
            "WebDAV request refused: URL must not contain embedded credentials"
        );
    }
    let parsed: URL | null = null;
    try {
        parsed = new URL(url);
    } catch {
        throw new Error("WebDAV request URL is invalid");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("WebDAV request refused: URL must use HTTP or HTTPS");
    }
    if (parsed.username !== "" || parsed.password !== "") {
        throw new Error(
            "WebDAV request refused: URL must not contain embedded credentials"
        );
    }
    if (
        parsed.search !== "" ||
        parsed.hash !== "" ||
        url.includes("?") ||
        url.includes("#")
    ) {
        throw new Error(
            "WebDAV request refused: URL must not contain query or hash parameters"
        );
    }
    if (parsed.origin.toLowerCase() !== expectedOrigin.toLowerCase()) {
        throw new Error(
            "WebDAV request refused: target origin does not match configured server"
        );
    }
}

function buildRequestHeaders(
    authHeader: string,
    extraHeaders?: Record<string, string>,
    depth?: "0" | "1"
): Record<string, string> {
    const headers: Record<string, string> = {};
    if (extraHeaders !== undefined) {
        for (const [key, value] of Object.entries(extraHeaders)) {
            if (
                !HTTP_HEADER_NAME_TOKEN_REGEX.test(key) ||
                typeof value !== "string" ||
                !isValidHttpHeaderValue(value)
            ) {
                throw new Error("WebDAV request header is invalid");
            }
            const lowerKey: string = key.toLowerCase();
            if (
                FORBIDDEN_HEADER_KEYS_LOWER.has(lowerKey) ||
                lowerKey === "authorization" ||
                lowerKey === "cache-control" ||
                (depth !== undefined && lowerKey === "depth")
            ) {
                continue;
            }
            Object.defineProperty(headers, key, {
                configurable: true,
                enumerable: true,
                value,
                writable: true
            });
        }
    }
    headers["Authorization"] = authHeader;
    headers["Cache-Control"] = "no-cache";
    if (depth !== undefined) {
        headers["Depth"] = depth;
    }
    return headers;
}

export function computeRetryDelayMs(
    retryBaseMs: number,
    attempt: number,
    headers?: Record<string, string> | null,
    nowMs: number = Date.now()
): number {
    const safeAttempt: number =
        Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
    const rawBaseDelay: number =
        retryBaseMs > 0 ? retryBaseMs * Math.pow(2, safeAttempt) : 0;
    let jitteredDelay: number = 0;
    if (rawBaseDelay > 0) {
        const multiplier: number =
            RETRY_JITTER_MIN + Math.random() * RETRY_JITTER_SPAN;
        const rawJittered: number = rawBaseDelay * multiplier;
        jitteredDelay = Number.isFinite(rawJittered)
            ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.round(rawJittered)))
            : MAX_RETRY_AFTER_MS;
    }
    const retryAfterMs: number | null = parseRetryAfterMs(headers, nowMs);
    return retryAfterMs !== null
        ? Math.min(MAX_RETRY_AFTER_MS, Math.max(jitteredDelay, retryAfterMs))
        : jitteredDelay;
}

export async function executeTimedRequest(
    param: RequestUrlParam,
    timeoutMessage: string,
    timeoutMs?: number,
    signal?: AbortSignal
): Promise<RequestUrlResponse> {
    util.throwIfAborted(signal);
    const safeTimeoutMs: number =
        timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
            ? Math.max(1, Math.min(MAX_TIMER_TIMEOUT_MS, Math.floor(timeoutMs)))
            : 0;
    const hasTimeout: boolean = safeTimeoutMs > 0;
    const reqPromise: Promise<RequestUrlResponse> = requestUrl(param);
    if (signal?.aborted === true) {
        void reqPromise.catch(() => undefined);
        return await Promise.race([
            reqPromise,
            Promise.reject<never>(new SyncCancelledError())
        ]);
    }
    const shouldRaceAbort: boolean = signal !== undefined;
    if (!hasTimeout && !shouldRaceAbort) {
        return await reqPromise;
    }
    void reqPromise.catch(() => undefined);

    let timerId: number | null = null;
    let onAbort: (() => void) | null = null;
    try {
        const competitors: Array<Promise<RequestUrlResponse>> = [reqPromise];
        if (hasTimeout) {
            competitors.push(
                new Promise<never>(
                    (_resolve, reject: (reason?: unknown) => void): void => {
                        timerId = window.setTimeout((): void => {
                            reject(new WebDavTimeoutError(timeoutMessage));
                        }, safeTimeoutMs);
                    }
                )
            );
        }
        if (shouldRaceAbort && signal !== undefined) {
            competitors.push(
                new Promise<never>(
                    (_resolve, reject: (reason?: unknown) => void): void => {
                        onAbort = (): void => {
                            reject(new SyncCancelledError());
                        };
                        signal.addEventListener("abort", onAbort, {
                            once: true
                        });
                    }
                )
            );
        }
        return await Promise.race(competitors);
    } finally {
        if (timerId !== null) {
            window.clearTimeout(timerId);
        }
        if (signal !== undefined && onAbort !== null) {
            signal.removeEventListener("abort", onAbort);
        }
    }
}

export function extractHeaderEtag(
    headers: Record<string, string> | null | undefined,
    fallbackHeaderNames: ReadonlyArray<string> = EMPTY_FALLBACK_HEADERS
): string {
    return extractHeaderEtagInfo(headers, fallbackHeaderNames).etag;
}

export function extractHeaderEtagInfo(
    headers: Record<string, string> | null | undefined,
    fallbackHeaderNames: ReadonlyArray<string> = EMPTY_FALLBACK_HEADERS
): ExtractedHeaderEtag {
    if (headers === null || headers === undefined) {
        return { etag: "", isWeak: false };
    }
    let bestFallbackIndex: number = fallbackHeaderNames.length;
    let bestFallback: ExtractedHeaderEtag | null = null;
    for (const [key, value] of Object.entries(headers)) {
        const lower: string = key.toLowerCase();
        if (lower === "etag") {
            const parsed: ExtractedHeaderEtag | null =
                parseEtagHeaderValue(value);
            if (parsed !== null) {
                return parsed;
            }
            continue;
        }
        if (bestFallbackIndex === 0) {
            continue;
        }
        const fallbackIndex: number = findFallbackHeaderIndex(
            lower,
            fallbackHeaderNames,
            bestFallbackIndex
        );
        if (fallbackIndex === -1) {
            continue;
        }
        const parsed: ExtractedHeaderEtag | null = parseEtagHeaderValue(value);
        if (parsed !== null) {
            bestFallbackIndex = fallbackIndex;
            bestFallback = parsed;
        }
    }
    return bestFallback ?? { etag: "", isWeak: false };
}

export function extractHeaderValue(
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

function findAuthorityEnd(value: string): number {
    for (let i: number = 0; i < value.length; i += 1) {
        const ch: string = value.charAt(i);
        if (ch === "/" || ch === "?" || ch === "#") {
            return i;
        }
    }
    return value.length;
}

function findFallbackHeaderIndex(
    lowerHeaderName: string,
    fallbackHeaderNames: ReadonlyArray<string>,
    limit: number
): number {
    for (let i: number = 0; i < limit; i += 1) {
        if (fallbackHeaderNames[i]?.toLowerCase() === lowerHeaderName) {
            return i;
        }
    }
    return -1;
}

export function formatStatusError(
    method: string,
    path: string,
    status: number
): Error {
    const displayPath: string = path === "" ? "/" : path;
    const statusLabel: string =
        STATUS_ERROR_LABELS.get(status) ?? `HTTP ${status}`;
    return new Error(`WebDAV ${method} ${displayPath} failed (${statusLabel})`);
}

function isValidAsciiEtagContent(value: string): boolean {
    for (let i: number = 0; i < value.length; i += 1) {
        const code: number = value.charCodeAt(i);
        if (code !== 0x21 && (code < 0x23 || code > 0x7e)) {
            return false;
        }
    }
    return true;
}

function isValidHttpHeaderValue(value: string): boolean {
    for (let i: number = 0; i < value.length; i += 1) {
        const code: number = value.charCodeAt(i);
        if (code !== 0x09 && (code < 0x20 || code > 0x7e)) {
            return false;
        }
    }
    return true;
}

function parseEtagHeaderValue(value: unknown): ExtractedHeaderEtag | null {
    if (typeof value !== "string") {
        return null;
    }
    const trimmed: string = value.trim();
    const normalized: string = util.normalizeEtag(trimmed);
    if (normalized === "") {
        return null;
    }
    return {
        etag: normalized,
        isWeak: trimmed.startsWith("W/") || trimmed.startsWith("w/")
    };
}

export function parseRetryAfterMs(
    headers: Record<string, string> | null | undefined,
    nowMs: number = Date.now()
): number | null {
    const raw: string = extractHeaderValue(headers, "retry-after");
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

export async function requestWithRetry(
    ctx: HttpRetryContext,
    options: WebDavRequestOptions,
    isDirectory: boolean,
    urlOverride?: string
): Promise<RequestUrlResponse> {
    const url: string =
        urlOverride ?? ctx.buildResourceUrl(options.path, isDirectory);
    assertUrlMatchesOrigin(url, ctx.expectedOrigin);
    const headers: Record<string, string> = buildRequestHeaders(
        ctx.authHeader,
        options.headers,
        options.depth
    );
    const param: RequestUrlParam = {
        body: options.body,
        contentType: options.contentType,
        headers,
        method: options.method,
        throw: false,
        url
    };

    const fallbackTimeoutMs: number =
        ctx.defaultTimeoutMs !== undefined &&
        Number.isFinite(ctx.defaultTimeoutMs) &&
        ctx.defaultTimeoutMs > 0
            ? Math.max(
                  1,
                  Math.min(
                      MAX_TIMER_TIMEOUT_MS,
                      Math.floor(ctx.defaultTimeoutMs)
                  )
              )
            : DEFAULT_REQUEST_TIMEOUT_MS;
    const effectiveTimeoutMs: number =
        options.timeoutMs !== undefined &&
        Number.isFinite(options.timeoutMs) &&
        options.timeoutMs > 0
            ? Math.max(
                  1,
                  Math.min(MAX_TIMER_TIMEOUT_MS, Math.floor(options.timeoutMs))
              )
            : fallbackTimeoutMs;
    const maxRetries: number =
        options.maxRetries !== undefined &&
        Number.isFinite(options.maxRetries) &&
        options.maxRetries >= 0
            ? Math.min(DEFAULT_MAX_RETRIES, Math.floor(options.maxRetries))
            : DEFAULT_MAX_RETRIES;
    const timeoutMessage: string = `WebDAV ${options.method} ${options.path} timed out after ${effectiveTimeoutMs}ms`;

    for (let attempt: number = 0; attempt <= maxRetries; attempt += 1) {
        util.throwIfAborted(options.signal);
        try {
            const response: RequestUrlResponse = await executeTimedRequest(
                param,
                timeoutMessage,
                effectiveTimeoutMs,
                options.signal
            );
            const isRetryableStatus: boolean =
                RETRYABLE_STATUS_CODES.has(response.status) &&
                !(
                    response.status === 502 &&
                    options.retryOnNetworkError === false
                ) &&
                !(response.status === 504 && options.retryOnTimeout === false);
            if (isRetryableStatus) {
                util.throwIfAborted(options.signal);
            }
            if (isRetryableStatus && attempt < maxRetries) {
                const waitMs: number = computeRetryDelayMs(
                    ctx.retryBaseMs,
                    attempt,
                    response.headers
                );
                log.debug(
                    `Retrying ${options.method} ${options.path} after HTTP ${response.status} (${waitMs}ms)`
                );
                await util.delay(waitMs, options.signal);
                continue;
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
                isWebDavTimeoutError(err) ||
                (err instanceof Error &&
                    err.message.includes("timed out after"));
            const allowRetry: boolean =
                !isMockError &&
                (isTimeoutError
                    ? options.retryOnTimeout !== false
                    : options.retryOnNetworkError !== false);
            if (allowRetry && attempt < maxRetries) {
                const waitMs: number = computeRetryDelayMs(
                    ctx.retryBaseMs,
                    attempt
                );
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

export function resolveRequestTimeoutMs(seconds: unknown): number {
    const safeSeconds: number =
        typeof seconds === "number" &&
        Number.isFinite(seconds) &&
        seconds >= MIN_REQUEST_TIMEOUT_SECONDS
            ? Math.min(MAX_REQUEST_TIMEOUT_SECONDS, Math.floor(seconds))
            : DEFAULT_REQUEST_TIMEOUT_SECONDS;
    return safeSeconds * 1000;
}

export function resolveTransferTimeoutMs(seconds: unknown): number {
    return Math.min(
        MAX_TRANSFER_TIMEOUT_MS,
        resolveRequestTimeoutMs(seconds) * 2
    );
}

export function resolveWebDavConcurrency(value: unknown): number {
    if (
        typeof value === "number" &&
        Number.isFinite(value) &&
        value >= MIN_CONCURRENCY
    ) {
        return Math.min(MAX_CONCURRENCY, Math.floor(value));
    }
    return DEFAULT_CONCURRENCY;
}

export function sanitizeIfMatchEtag(rawEtag?: string): string {
    if (typeof rawEtag !== "string") {
        return "";
    }
    const trimmed: string = rawEtag.trim();
    if (trimmed.startsWith("W/") || trimmed.startsWith("w/")) {
        return "";
    }
    const normalized: string = util.normalizeEtag(trimmed);
    if (
        normalized === "" ||
        normalized === "*" ||
        !isValidAsciiEtagContent(normalized)
    ) {
        return "";
    }
    return normalized;
}
