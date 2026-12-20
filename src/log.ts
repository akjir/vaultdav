import { Notice } from "obsidian";

interface Logger {
    debug: (message: string, ...args: unknown[]) => void;
    debugEnabled: boolean;
    error: (message: string, ...args: unknown[]) => void;
    info: (message: string, ...args: unknown[]) => void;
    notify: (message: string, duration?: number) => void;
    warn: (message: string, ...args: unknown[]) => void;
}

interface LogSanitizeContext {
    seen: WeakSet<object>;
    visited: number;
}

interface SafePropertyRead {
    ok: boolean;
    value: unknown;
}

interface SanitizedEntries {
    changed: boolean;
    entries: Array<[string, unknown]>;
}

interface SanitizedText {
    changed: boolean;
    value: string;
}

interface SanitizeResult {
    changed: boolean;
    value: unknown;
}

const AGGREGATE_ERROR_HANDLED_KEYS: ReadonlySet<string> = new Set<string>([
    "cause", "errors", "message", "name", "stack"
]);
const AUTHORITY_DELIMITER_CODES: ReadonlySet<number> = new Set<number>([
    9, 10, 11, 12, 13, 32, 34, 35, 47, 60, 62, 63, 92, 123, 124, 125
]);
const BASIC_AUTH_REDACT_REGEX: RegExp = /Basic(?:\s|%20|%09)+[A-Za-z0-9+/=]+/gi;
const BEARER_AUTH_REDACT_REGEX: RegExp = /Bearer(?:\s|%20|%09)+[A-Za-z0-9._~+/=-]+/gi;
const DEFAULT_NOTICE_DURATION_MS: number = 4000;
const ENCODED_REDACTED_REGEX: RegExp = /%5BREDACTED%5D/g;
const ERROR_HANDLED_KEYS: ReadonlySet<string> = new Set<string>([
    "cause", "message", "name", "stack"
]);
const LOG_PREFIX: string = "[VaultDAV]";
const MAX_LOG_SANITIZE_DEPTH: number = 6;
const MAX_LOG_SANITIZE_NODES: number = 1000;
const NOTICE_PREFIX: string = "VaultDAV:";
const SENSITIVE_LOG_KEYS_LOWER: ReadonlySet<string> = new Set<string>([
    "apppassword", "authorization", "cookie", "passwd", "password",
    "polltoken", "proxy-authorization", "secret", "set-cookie", "token"
]);
const UINT_KEY_REGEX: RegExp = /^(?:0|[1-9]\d*)$/;
const URL_TEXT_DELIMITER_CODES: ReadonlySet<number> = new Set<number>([
    9, 10, 11, 12, 13, 32, 34, 39, 41, 60, 62, 92, 123, 124, 125
]);
const WHITESPACE_CHAR_REGEX: RegExp = /\s/;

function appendRedactedParamSpans(
    text: string,
    spanStart: number,
    spanEnd: number,
    parts: string[],
    state: { changed: boolean; lastEmitted: number }
): void {
    let paramStart: number = spanStart;
    while (paramStart < spanEnd) {
        const ampIdx: number = text.indexOf("&", paramStart);
        const paramEnd: number = ampIdx === -1 || ampIdx > spanEnd ? spanEnd : ampIdx;
        const eqIdx: number = text.indexOf("=", paramStart);
        if (eqIdx !== -1 && eqIdx < paramEnd) {
            const rawVal: string = text.slice(eqIdx + 1, paramEnd);
            if (rawVal !== "" && rawVal !== "[REDACTED]" && isSensitiveQueryKey(text.slice(paramStart, eqIdx))) {
                parts.push(text.slice(state.lastEmitted, eqIdx + 1), "[REDACTED]");
                state.lastEmitted = paramEnd;
                state.changed = true;
            }
        }
        paramStart = paramEnd + 1;
    }
}

function buildSanitizedQueryString(params: URLSearchParams): string {
    const queryParts: string[] = [];
    params.forEach((val: string, key: string): void => {
        queryParts.push(`${formatSanitizedQueryComponent(key)}=${formatSanitizedQueryComponent(val)}`);
    });
    return queryParts.length > 0 ? `?${queryParts.join("&")}` : "";
}

function decodeUriComponentSafe(raw: string): string {
    if (!raw.includes("%")) {
        return raw;
    }
    try {
        return decodeURIComponent(raw);
    } catch {
        return raw;
    }
}

function defineSafeOwnProperty(target: object, key: string, value: unknown): void {
    Object.defineProperty(target, key, { configurable: true, enumerable: true, value, writable: true });
}

function formatSanitizedQueryComponent(raw: string): string {
    return encodeURIComponent(raw).replace(ENCODED_REDACTED_REGEX, "[REDACTED]");
}

export function formatTransferProgress(
    direction: "Downloading" | "Uploading",
    path: string,
    fileIndex: number,
    totalFiles: number,
    chunkIndex?: number,
    totalChunks?: number
): string {
    const safeFileIndex: number = Number.isFinite(fileIndex) && fileIndex > 0 ? Math.floor(fileIndex) : 1;
    const safeTotalFiles: number = Number.isFinite(totalFiles) && totalFiles > 0 ? Math.floor(totalFiles) : 1;
    const redactedPath: string = redactSensitiveText(path);
    if (
        chunkIndex !== undefined && totalChunks !== undefined &&
        Number.isFinite(chunkIndex) && Number.isFinite(totalChunks) &&
        chunkIndex > 0 && totalChunks > 0
    ) {
        return `${direction} ${redactedPath} (${Math.floor(chunkIndex)}/${Math.floor(totalChunks)} · file ${safeFileIndex}/${safeTotalFiles})`;
    }
    return `${direction} ${redactedPath} (file ${safeFileIndex}/${safeTotalFiles})`;
}

function hasValidUrlSchemeBefore(text: string, schemeSepIndex: number, minStart: number): boolean {
    let foundAlpha: boolean = false;
    for (let i: number = schemeSepIndex - 1; i >= minStart; i -= 1) {
        const code: number = text.charCodeAt(i);
        if (!isSchemeChar(code)) {
            break;
        }
        if (isSchemeAlpha(code)) {
            foundAlpha = true;
        }
    }
    return foundAlpha;
}

function isArrayIndexKey(key: string, length: number): boolean {
    if (!UINT_KEY_REGEX.test(key)) {
        return false;
    }
    const parsed: number = Number(key);
    return Number.isSafeInteger(parsed) && parsed < length;
}

function isDelimiterCode(codes: ReadonlySet<number>, code: number, text: string, index: number): boolean {
    return codes.has(code) || (code >= 128 && WHITESPACE_CHAR_REGEX.test(text.charAt(index)));
}

function isSchemeAlpha(code: number): boolean {
    return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isSchemeChar(code: number): boolean {
    return isSchemeAlpha(code) || (code >= 48 && code <= 57) || code === 43 || code === 45 || code === 46;
}

function isSensitiveQueryKey(rawKey: string): boolean {
    return (
        SENSITIVE_LOG_KEYS_LOWER.has(rawKey.toLowerCase()) ||
        (rawKey.includes("%") && SENSITIVE_LOG_KEYS_LOWER.has(decodeUriComponentSafe(rawKey).toLowerCase()))
    );
}

function readRedactedErrorStringField(
    arg: Error,
    key: string,
    allowUndefined: boolean
): { changed: boolean; value: string | undefined } {
    const read: SafePropertyRead = safeReadProperty(arg, key);
    if (!read.ok) {
        return { changed: true, value: "[Unreadable]" };
    }
    if (typeof read.value === "string") {
        const redacted: string = redactSensitiveText(read.value);
        return { changed: redacted !== read.value, value: redacted };
    }
    if (allowUndefined && read.value === undefined) {
        return { changed: false, value: undefined };
    }
    return { changed: true, value: "[Unreadable]" };
}

function redactEncodedComponent(raw: string, reencode: boolean): SanitizedText {
    const decoded: string = decodeUriComponentSafe(raw);
    const redactedDecoded: string = redactSensitiveText(decoded);
    if (redactedDecoded !== decoded) {
        return {
            changed: true,
            value: reencode ? formatSanitizedQueryComponent(redactedDecoded) : redactedDecoded
        };
    }
    const redactedRaw: string = redactSensitiveText(raw);
    return { changed: redactedRaw !== raw, value: redactedRaw };
}

export function redactSensitiveText(text: string): string {
    const userinfoRedacted: string = redactUrlUserinfo(text);
    const queryRedacted: string = redactUrlQueryParams(userinfoRedacted);
    const basicRedacted: string = queryRedacted.replace(BASIC_AUTH_REDACT_REGEX, "Basic [REDACTED]");
    return basicRedacted.replace(BEARER_AUTH_REDACT_REGEX, "Bearer [REDACTED]");
}

function redactUrlQueryParams(text: string): string {
    if (!text.includes("://") || (!text.includes("?") && !text.includes("#"))) {
        return text;
    }
    const parts: string[] = [];
    const state: { changed: boolean; lastEmitted: number } = { changed: false, lastEmitted: 0 };
    let searchFrom: number = 0;
    let schemeSepIndex: number = text.indexOf("://", searchFrom);

    while (schemeSepIndex !== -1) {
        const afterScheme: number = schemeSepIndex + 3;
        if (!hasValidUrlSchemeBefore(text, schemeSepIndex, searchFrom)) {
            searchFrom = afterScheme;
            schemeSepIndex = text.indexOf("://", searchFrom);
            continue;
        }
        let urlEnd: number = afterScheme;
        let questionIdx: number = -1;
        let hashIdx: number = -1;
        while (urlEnd < text.length) {
            const code: number = text.charCodeAt(urlEnd);
            if (isDelimiterCode(URL_TEXT_DELIMITER_CODES, code, text, urlEnd)) {
                break;
            }
            if (code === 63 && questionIdx === -1 && hashIdx === -1) {
                questionIdx = urlEnd;
            } else if (code === 35 && hashIdx === -1) {
                hashIdx = urlEnd;
            }
            urlEnd += 1;
        }
        if (questionIdx !== -1) {
            appendRedactedParamSpans(text, questionIdx + 1, hashIdx !== -1 ? hashIdx : urlEnd, parts, state);
        }
        if (hashIdx !== -1 && hashIdx + 1 < urlEnd) {
            appendRedactedParamSpans(text, hashIdx + 1, urlEnd, parts, state);
        }
        searchFrom = urlEnd;
        schemeSepIndex = text.indexOf("://", searchFrom);
    }

    if (!state.changed) {
        return text;
    }
    parts.push(text.slice(state.lastEmitted));
    return parts.join("");
}

function redactUrlUserinfo(text: string): string {
    let schemeSepIndex: number = text.indexOf("://");
    if (schemeSepIndex === -1) {
        return text;
    }
    const parts: string[] = [];
    let changed: boolean = false;
    let lastEmitted: number = 0;
    let minSchemeStart: number = 0;
    let searchFrom: number = 0;

    while (schemeSepIndex !== -1) {
        const authorityStart: number = schemeSepIndex + 3;
        if (hasValidUrlSchemeBefore(text, schemeSepIndex, minSchemeStart)) {
            let authorityEnd: number = authorityStart;
            let lastAtIndex: number = -1;
            while (authorityEnd < text.length) {
                const code: number = text.charCodeAt(authorityEnd);
                if (isDelimiterCode(AUTHORITY_DELIMITER_CODES, code, text, authorityEnd)) {
                    break;
                }
                if (code === 64) {
                    lastAtIndex = authorityEnd;
                }
                authorityEnd += 1;
            }
            if (lastAtIndex > authorityStart) {
                parts.push(text.slice(lastEmitted, authorityStart), "[REDACTED]@");
                changed = true;
                lastEmitted = lastAtIndex + 1;
                minSchemeStart = lastAtIndex + 1;
                searchFrom = lastAtIndex + 1;
            } else {
                minSchemeStart = authorityStart;
                const isColonBeforeSlash: boolean =
                    authorityEnd > authorityStart && authorityEnd < text.length &&
                    text.charCodeAt(authorityEnd) === 47 && text.charCodeAt(authorityEnd - 1) === 58;
                searchFrom = isColonBeforeSlash ? authorityEnd - 1 : authorityEnd;
            }
        } else {
            minSchemeStart = authorityStart;
            searchFrom = authorityStart;
        }
        schemeSepIndex = text.indexOf("://", searchFrom);
    }

    if (!changed) {
        return text;
    }
    parts.push(text.slice(lastEmitted));
    return parts.join("");
}

function safeHasOwn(target: object, key: string): boolean {
    try {
        return Object.hasOwn(target, key);
    } catch {
        return false;
    }
}

function safeObjectOwnEntries(arg: object, shouldSkip?: (key: string) => boolean): Array<[string, unknown]> | null {
    let keys: string[] = [];
    try {
        keys = Object.getOwnPropertyNames(arg);
    } catch {
        return null;
    }
    const entries: Array<[string, unknown]> = [];
    const record: Record<string, unknown> = arg as Record<string, unknown>;
    for (const key of keys) {
        if (shouldSkip !== undefined && shouldSkip(key)) {
            continue;
        }
        try {
            entries.push([key, record[key]]);
        } catch {
            return null;
        }
    }
    return entries;
}

function safeReadProperty(target: object, key: string): SafePropertyRead {
    try {
        return { ok: true, value: (target as Record<string, unknown>)[key] };
    } catch {
        return { ok: false, value: undefined };
    }
}

function sanitizeAggregateErrors(arg: Error, ctx: LogSanitizeContext, depth: number): { changed: boolean; errors: unknown[] } {
    const errorsRead: SafePropertyRead = safeReadProperty(arg, "errors");
    if (!errorsRead.ok) {
        return { changed: true, errors: ["[Unreadable]"] };
    }
    if (!Array.isArray(errorsRead.value)) {
        return errorsRead.value === undefined
            ? { changed: false, errors: [] }
            : { changed: true, errors: [sanitizeLogValue(errorsRead.value, ctx, depth + 1).value] };
    }
    const sanitized = sanitizeBoundedArrayItems(errorsRead.value, ctx, depth, false);
    return sanitized === null
        ? { changed: true, errors: ["[Unreadable]"] }
        : { changed: sanitized.changed, errors: sanitized.items };
}

function sanitizeArrayValue(arg: unknown[], ctx: LogSanitizeContext, depth: number): SanitizeResult {
    const sanitized = sanitizeBoundedArrayItems(arg, ctx, depth, true);
    if (sanitized === null) {
        return { changed: true, value: "[Unreadable]" };
    }
    let changed: boolean = sanitized.changed;
    const extraEntries: Array<[string, unknown]> | null = safeObjectOwnEntries(
        arg,
        (key: string): boolean => key === "length" || isArrayIndexKey(key, sanitized.length)
    );
    if (extraEntries === null) {
        return { changed: true, value: "[Unreadable]" };
    }
    if (extraEntries.length > 0) {
        const sanitizedExtra: SanitizedEntries = sanitizeObjectEntries(extraEntries, ctx, depth);
        changed = changed || sanitizedExtra.changed;
        if (changed) {
            for (const [key, val] of sanitizedExtra.entries) {
                defineSafeOwnProperty(sanitized.items, key, val);
            }
        }
    }
    return { changed, value: changed ? sanitized.items : arg };
}

function sanitizeBoundedArrayItems(
    arg: unknown[],
    ctx: LogSanitizeContext,
    depth: number,
    failWholeOnItemThrow: boolean
): { changed: boolean; items: unknown[]; length: number } | null {
    let length: number = 0;
    try {
        length = arg.length;
    } catch {
        return null;
    }
    let changed: boolean = false;
    const items: unknown[] = [];
    for (let i: number = 0; i < length; i += 1) {
        if (ctx.visited >= MAX_LOG_SANITIZE_NODES) {
            changed = true;
            items.push("[Truncated]");
            break;
        }
        let item: unknown = undefined;
        try {
            item = arg[i];
        } catch {
            if (failWholeOnItemThrow) {
                return null;
            }
            changed = true;
            items.push("[Unreadable]");
            continue;
        }
        const entry: SanitizeResult = sanitizeLogValue(item, ctx, depth + 1);
        changed = changed || entry.changed;
        items.push(entry.value);
    }
    return { changed, items, length };
}

function sanitizeDelimitedText(
    raw: string,
    delimiter: string,
    transform: (part: string) => SanitizedText
): SanitizedText {
    let changed: boolean = false;
    const output: string[] = [];
    for (const part of raw.split(delimiter)) {
        const next: SanitizedText = transform(part);
        changed = changed || next.changed;
        output.push(next.value);
    }
    return { changed, value: changed ? output.join(delimiter) : raw };
}

function sanitizeErrorValue(arg: Error, ctx: LogSanitizeContext, depth: number): SanitizeResult {
    const nameField = readRedactedErrorStringField(arg, "name", false);
    const messageField = readRedactedErrorStringField(arg, "message", false);
    const stackField = readRedactedErrorStringField(arg, "stack", true);

    let hasCause: boolean = false;
    let sanitizedCause: SanitizeResult = { changed: false, value: undefined };
    if (safeHasOwn(arg, "cause")) {
        const causeRead: SafePropertyRead = safeReadProperty(arg, "cause");
        if (!causeRead.ok) {
            hasCause = true;
            sanitizedCause = { changed: true, value: "[Unreadable]" };
        } else if (causeRead.value !== undefined) {
            hasCause = true;
            sanitizedCause = sanitizeLogValue(causeRead.value, ctx, depth + 1);
        }
    }

    const isAggregate: boolean = typeof AggregateError !== "undefined" && arg instanceof AggregateError;
    const aggregateResult = isAggregate
        ? sanitizeAggregateErrors(arg, ctx, depth)
        : { changed: false, errors: [] };
    const skipKeys: ReadonlySet<string> = isAggregate ? AGGREGATE_ERROR_HANDLED_KEYS : ERROR_HANDLED_KEYS;
    const rawEntries: Array<[string, unknown]> | null = safeObjectOwnEntries(arg, (key: string) => skipKeys.has(key));
    const sanitizedOwnProps: SanitizedEntries = rawEntries !== null
        ? sanitizeObjectEntries(rawEntries, ctx, depth)
        : { changed: true, entries: [] };

    const changed: boolean =
        nameField.changed || messageField.changed || stackField.changed ||
        sanitizedCause.changed || aggregateResult.changed || sanitizedOwnProps.changed;
    if (!changed) {
        return { changed: false, value: arg };
    }
    const redactedMessage: string = messageField.value ?? "[Unreadable]";
    const sanitizedError: Error = isAggregate
        ? new AggregateError(aggregateResult.errors, redactedMessage)
        : new Error(redactedMessage);
    sanitizedError.name = nameField.value ?? "[Unreadable]";
    if (stackField.value !== undefined) {
        sanitizedError.stack = stackField.value;
    }
    if (hasCause) {
        sanitizedError.cause = sanitizedCause.value;
    }
    for (const [key, val] of sanitizedOwnProps.entries) {
        defineSafeOwnProperty(sanitizedError, key, val);
    }
    return { changed: true, value: sanitizedError };
}

function sanitizeHashPart(part: string): SanitizedText {
    const eqIdx: number = part.indexOf("=");
    if (eqIdx === -1) {
        return redactEncodedComponent(part, false);
    }
    const rawKeyPart: string = part.slice(0, eqIdx);
    const rawVal: string = part.slice(eqIdx + 1);
    const qIdx: number = rawKeyPart.lastIndexOf("?");
    const prefix: string = qIdx !== -1 ? rawKeyPart.slice(0, qIdx + 1) : "";
    const rawKey: string = qIdx !== -1 ? rawKeyPart.slice(qIdx + 1) : rawKeyPart;
    const sanitizedKey: SanitizedText = redactEncodedComponent(rawKey, true);
    if (isSensitiveQueryKey(rawKey)) {
        return {
            changed: sanitizedKey.changed || rawVal !== "[REDACTED]",
            value: `${prefix}${sanitizedKey.value}=[REDACTED]`
        };
    }
    const sanitizedVal: SanitizedText = redactEncodedComponent(rawVal, true);
    return sanitizedKey.changed || sanitizedVal.changed
        ? { changed: true, value: `${prefix}${sanitizedKey.value}=${sanitizedVal.value}` }
        : { changed: false, value: part };
}

function sanitizeHeadersValue(arg: Headers, ctx: LogSanitizeContext): SanitizeResult {
    try {
        let changed: boolean = false;
        let truncated: boolean = false;
        const sanitizedHeaders: Record<string, string> = {};
        arg.forEach((val: string, key: string): void => {
            if (truncated) {
                return;
            }
            if (ctx.visited >= MAX_LOG_SANITIZE_NODES) {
                changed = true;
                truncated = true;
                defineSafeOwnProperty(sanitizedHeaders, "[Truncated]", "[Truncated]");
                return;
            }
            ctx.visited += 1;
            const lowerKey: string = key.toLowerCase();
            if (SENSITIVE_LOG_KEYS_LOWER.has(lowerKey)) {
                changed = true;
                defineSafeOwnProperty(sanitizedHeaders, lowerKey, "[REDACTED]");
            } else {
                const redactedVal: string = redactSensitiveText(val);
                changed = changed || redactedVal !== val;
                defineSafeOwnProperty(sanitizedHeaders, lowerKey, redactedVal);
            }
        });
        return { changed, value: changed ? sanitizedHeaders : arg };
    } catch {
        return { changed: true, value: "[Unreadable]" };
    }
}

function sanitizeLogArgs(args: ReadonlyArray<unknown>): unknown[] {
    const ctx: LogSanitizeContext = { seen: new WeakSet<object>(), visited: 0 };
    return args.map((arg: unknown) => sanitizeLogValue(arg, ctx, 0).value);
}

function sanitizeLogValue(arg: unknown, ctx: LogSanitizeContext, depth: number): SanitizeResult {
    if (ctx.visited >= MAX_LOG_SANITIZE_NODES) {
        return { changed: true, value: "[Truncated]" };
    }
    ctx.visited += 1;

    if (typeof arg === "string") {
        const redacted: string = redactSensitiveText(arg);
        return { changed: redacted !== arg, value: redacted };
    }
    if (typeof arg !== "object" || arg === null || arg instanceof Date || arg instanceof RegExp) {
        return { changed: false, value: arg };
    }
    if (arg instanceof ArrayBuffer || ArrayBuffer.isView(arg)) {
        return { changed: true, value: "[Binary]" };
    }
    if (arg instanceof URL) {
        return sanitizeUrlValue(arg);
    }
    if (typeof URLSearchParams !== "undefined" && arg instanceof URLSearchParams) {
        return sanitizeSearchParams(arg);
    }
    if (ctx.seen.has(arg)) {
        return { changed: true, value: "[Circular]" };
    }
    if (depth >= MAX_LOG_SANITIZE_DEPTH) {
        return { changed: true, value: "[Truncated]" };
    }

    ctx.seen.add(arg);
    try {
        if (typeof Headers !== "undefined" && arg instanceof Headers) {
            return sanitizeHeadersValue(arg, ctx);
        }
        if (arg instanceof Map) {
            return sanitizeMapValue(arg, ctx, depth);
        }
        if (arg instanceof Set) {
            return sanitizeSetValue(arg, ctx, depth);
        }
        if (arg instanceof Error) {
            return sanitizeErrorValue(arg, ctx, depth);
        }
        if (Array.isArray(arg)) {
            return sanitizeArrayValue(arg, ctx, depth);
        }

        const rawEntries: Array<[string, unknown]> | null = safeObjectOwnEntries(arg);
        if (rawEntries === null) {
            return { changed: true, value: "[Unreadable]" };
        }
        const sanitizedOwnProps: SanitizedEntries = sanitizeObjectEntries(rawEntries, ctx, depth);
        if (!sanitizedOwnProps.changed) {
            return { changed: false, value: arg };
        }
        const sanitizedRecord: Record<string, unknown> = {};
        for (const [key, val] of sanitizedOwnProps.entries) {
            defineSafeOwnProperty(sanitizedRecord, key, val);
        }
        return { changed: true, value: sanitizedRecord };
    } finally {
        ctx.seen.delete(arg);
    }
}

function sanitizeMapValue(arg: Map<unknown, unknown>, ctx: LogSanitizeContext, depth: number): SanitizeResult {
    try {
        let changed: boolean = false;
        const sanitizedMap: Map<unknown, unknown> = new Map<unknown, unknown>();
        for (const [key, val] of arg.entries()) {
            if (ctx.visited >= MAX_LOG_SANITIZE_NODES) {
                changed = true;
                sanitizedMap.set("[Truncated]", "[Truncated]");
                break;
            }
            const sanitizedKey: SanitizeResult = sanitizeLogValue(key, ctx, depth + 1);
            changed = changed || sanitizedKey.changed;
            if (typeof key === "string" && SENSITIVE_LOG_KEYS_LOWER.has(key.toLowerCase())) {
                changed = true;
                sanitizedMap.set(sanitizedKey.value, "[REDACTED]");
            } else {
                const sanitizedVal: SanitizeResult = sanitizeLogValue(val, ctx, depth + 1);
                changed = changed || sanitizedVal.changed;
                sanitizedMap.set(sanitizedKey.value, sanitizedVal.value);
            }
        }
        return { changed, value: changed ? sanitizedMap : arg };
    } catch {
        return { changed: true, value: "[Unreadable]" };
    }
}

function sanitizeObjectEntries(
    rawEntries: ReadonlyArray<readonly [string, unknown]>,
    ctx: LogSanitizeContext,
    depth: number
): SanitizedEntries {
    let changed: boolean = false;
    const entries: Array<[string, unknown]> = [];
    for (const [key, val] of rawEntries) {
        if (ctx.visited >= MAX_LOG_SANITIZE_NODES) {
            changed = true;
            entries.push(["[Truncated]", "[Truncated]"]);
            break;
        }
        const redactedKey: string = redactSensitiveText(key);
        changed = changed || redactedKey !== key;
        if (SENSITIVE_LOG_KEYS_LOWER.has(key.toLowerCase())) {
            ctx.visited += 1;
            changed = true;
            entries.push([redactedKey, "[REDACTED]"]);
        } else {
            const entry: SanitizeResult = sanitizeLogValue(val, ctx, depth + 1);
            changed = changed || entry.changed;
            entries.push([redactedKey, entry.value]);
        }
    }
    return { changed, entries };
}

function sanitizePathnameSegment(segment: string): SanitizedText {
    return segment === "" ? { changed: false, value: "" } : redactEncodedComponent(segment, true);
}

function sanitizeSearchParams(params: URLSearchParams): SanitizeResult {
    try {
        let changed: boolean = false;
        const sanitizedParams: URLSearchParams = new URLSearchParams();
        params.forEach((val: string, key: string): void => {
            const redactedKey: string = redactSensitiveText(key);
            changed = changed || redactedKey !== key;
            if (SENSITIVE_LOG_KEYS_LOWER.has(key.toLowerCase())) {
                changed = true;
                sanitizedParams.append(redactedKey, "[REDACTED]");
            } else {
                const redactedVal: string = redactSensitiveText(val);
                changed = changed || redactedVal !== val;
                sanitizedParams.append(redactedKey, redactedVal);
            }
        });
        return { changed, value: changed ? sanitizedParams : params };
    } catch {
        return { changed: true, value: "[Unreadable]" };
    }
}

function sanitizeSetValue(arg: Set<unknown>, ctx: LogSanitizeContext, depth: number): SanitizeResult {
    try {
        let changed: boolean = false;
        const sanitizedSet: Set<unknown> = new Set<unknown>();
        for (const item of arg.values()) {
            if (ctx.visited >= MAX_LOG_SANITIZE_NODES) {
                changed = true;
                sanitizedSet.add("[Truncated]");
                break;
            }
            const sanitizedItem: SanitizeResult = sanitizeLogValue(item, ctx, depth + 1);
            changed = changed || sanitizedItem.changed;
            sanitizedSet.add(sanitizedItem.value);
        }
        return { changed, value: changed ? sanitizedSet : arg };
    } catch {
        return { changed: true, value: "[Unreadable]" };
    }
}

function sanitizeUrlValue(arg: URL): SanitizeResult {
    try {
        const originalHref: string = arg.href;
        const sanitizedPath: SanitizedText =
            arg.pathname === "" || arg.pathname === "/"
                ? { changed: false, value: arg.pathname }
                : sanitizeDelimitedText(arg.pathname, "/", sanitizePathnameSegment);
        let queryChanged: boolean = false;
        let sanitizedQueryString: string = "";
        if (arg.search !== "") {
            const sanitizedParams: SanitizeResult = sanitizeSearchParams(arg.searchParams);
            if (!(sanitizedParams.value instanceof URLSearchParams)) {
                return { changed: true, value: "[Unreadable]" };
            }
            if (sanitizedParams.changed) {
                queryChanged = true;
                sanitizedQueryString = buildSanitizedQueryString(sanitizedParams.value);
            }
        }
        const rawHashBody: string = arg.hash.startsWith("#") ? arg.hash.slice(1) : arg.hash;
        const sanitizedHash: SanitizedText =
            rawHashBody === ""
                ? { changed: false, value: "" }
                : sanitizeDelimitedText(rawHashBody, "&", sanitizeHashPart);

        let hrefToRedact: string = originalHref;
        const componentChanged: boolean =
            sanitizedPath.changed || queryChanged || sanitizedHash.changed;
        if (componentChanged) {
            const cloned: URL = new URL(originalHref);
            if (sanitizedPath.changed) {
                cloned.pathname = sanitizedPath.value;
            }
            if (queryChanged) {
                cloned.search = sanitizedQueryString;
            }
            if (sanitizedHash.changed) {
                cloned.hash = sanitizedHash.value === "" ? "" : `#${sanitizedHash.value}`;
            }
            hrefToRedact = cloned.href;
        }
        const redactedHref: string = redactSensitiveText(hrefToRedact);
        return componentChanged || redactedHref !== originalHref
            ? { changed: true, value: redactedHref }
            : { changed: false, value: arg };
    } catch {
        return { changed: true, value: "[Unreadable]" };
    }
}

export const log: Logger = {
    debug(message: string, ...args: unknown[]): void {
        if (log.debugEnabled) {
            console.debug(`${LOG_PREFIX} ${redactSensitiveText(message)}`, ...sanitizeLogArgs(args));
        }
    },
    debugEnabled: false,
    error(message: string, ...args: unknown[]): void {
        console.error(`${LOG_PREFIX} ${redactSensitiveText(message)}`, ...sanitizeLogArgs(args));
    },
    info(message: string, ...args: unknown[]): void {
        console.debug(`${LOG_PREFIX} ${redactSensitiveText(message)}`, ...sanitizeLogArgs(args));
    },
    notify(message: string, duration: number = DEFAULT_NOTICE_DURATION_MS): void {
        const safeDuration: number =
            Number.isFinite(duration) && duration >= 0 ? Math.floor(duration) : DEFAULT_NOTICE_DURATION_MS;
        new Notice(`${NOTICE_PREFIX} ${redactSensitiveText(message)}`, safeDuration);
    },
    warn(message: string, ...args: unknown[]): void {
        console.warn(`${LOG_PREFIX} ${redactSensitiveText(message)}`, ...sanitizeLogArgs(args));
    }
};
