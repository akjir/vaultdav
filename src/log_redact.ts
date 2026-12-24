export interface SanitizedText {
    changed: boolean;
    value: string;
}

interface AuthorityScan {
    authorityEnd: number;
    lastAtIndex: number;
}

interface RedactSpanState {
    changed: boolean;
    lastEmitted: number;
}

interface UrlQueryHashSpan {
    hashIdx: number;
    questionIdx: number;
    urlEnd: number;
}

export const SENSITIVE_LOG_KEYS_LOWER: ReadonlySet<string> = new Set<string>([
    "apppassword",
    "authorization",
    "cookie",
    "passwd",
    "password",
    "polltoken",
    "proxy-authorization",
    "secret",
    "set-cookie",
    "token"
]);

const AUTHORITY_DELIMITER_CODES: ReadonlySet<number> = new Set<number>([
    9, 10, 11, 12, 13, 32, 34, 35, 47, 60, 62, 63, 92, 123, 124, 125
]);
const BASIC_AUTH_REDACT_REGEX: RegExp =
    /Basic(?:\s|%20|%09)+(?:[A-Za-z0-9+/=]|%(?:2[bBfF]|3[dD]))+/gi;
const BEARER_AUTH_REDACT_REGEX: RegExp =
    /Bearer(?:\s|%20|%09)+(?:[A-Za-z0-9._~+/=-]|%(?:2[bBfF]|3[dD]))+/gi;
const ENCODED_REDACTED_REGEX: RegExp = /%5BREDACTED%5D/g;
const MAX_URL_PARAM_REDACT_DEPTH: number = 1;
const REDACTED_PLACEHOLDER: string = "[REDACTED]";
const URL_TEXT_DELIMITER_CODES: ReadonlySet<number> = new Set<number>([
    9, 10, 11, 12, 13, 32, 34, 39, 41, 44, 59, 60, 62, 91, 92, 93, 123, 124, 125
]);
const WHITESPACE_CHAR_REGEX: RegExp = /\s/;

function appendRedactedParamSpans(
    text: string,
    spanStart: number,
    spanEnd: number,
    parts: string[],
    state: RedactSpanState,
    depth: number
): void {
    let paramStart: number = spanStart;
    while (paramStart < spanEnd) {
        const ampIdx: number = text.indexOf("&", paramStart);
        const paramEnd: number =
            ampIdx === -1 || ampIdx > spanEnd ? spanEnd : ampIdx;
        const eqIdx: number = text.indexOf("=", paramStart);
        if (eqIdx !== -1 && eqIdx < paramEnd) {
            redactParamEntry(
                text,
                paramStart,
                eqIdx,
                paramEnd,
                parts,
                state,
                depth
            );
        }
        paramStart = paramEnd + 1;
    }
}

export function buildSanitizedQueryString(params: URLSearchParams): string {
    const queryParts: string[] = [];
    params.forEach((val: string, key: string): void => {
        queryParts.push(
            `${formatSanitizedQueryComponent(key)}=${formatSanitizedQueryComponent(val)}`
        );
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

function findIpv6HostEnd(text: string, bracketStart: number): number {
    let cursor: number = bracketStart + 1;
    let hasColon: boolean = false;
    while (cursor < text.length) {
        const code: number = text.charCodeAt(cursor);
        if (code === 93) {
            return hasColon && cursor > bracketStart + 1 ? cursor + 1 : -1;
        }
        if (code === 58) {
            hasColon = true;
        } else if (!isIpv6LiteralChar(code)) {
            return -1;
        }
        cursor += 1;
    }
    return -1;
}

function formatSanitizedQueryComponent(raw: string): string {
    return encodeURIComponent(raw).replace(
        ENCODED_REDACTED_REGEX,
        REDACTED_PLACEHOLDER
    );
}

function hasValidUrlSchemeBefore(
    text: string,
    schemeSepIndex: number,
    minStart: number
): boolean {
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

function isDelimiterCode(
    codes: ReadonlySet<number>,
    code: number,
    text: string,
    index: number
): boolean {
    return (
        codes.has(code) ||
        (code >= 128 && WHITESPACE_CHAR_REGEX.test(text.charAt(index)))
    );
}

function isIpv6LiteralChar(code: number): boolean {
    return (
        (code >= 48 && code <= 57) ||
        (code >= 65 && code <= 70) ||
        (code >= 97 && code <= 102) ||
        code === 46
    );
}

function isSchemeAlpha(code: number): boolean {
    return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isSchemeChar(code: number): boolean {
    return (
        isSchemeAlpha(code) ||
        (code >= 48 && code <= 57) ||
        code === 43 ||
        code === 45 ||
        code === 46
    );
}

function isSensitiveQueryKey(rawKey: string): boolean {
    return (
        SENSITIVE_LOG_KEYS_LOWER.has(rawKey.toLowerCase()) ||
        (rawKey.includes("%") &&
            SENSITIVE_LOG_KEYS_LOWER.has(
                decodeUriComponentSafe(rawKey).toLowerCase()
            ))
    );
}

function redactAuthTokens(text: string): string {
    const basicRedacted: string = text.replace(
        BASIC_AUTH_REDACT_REGEX,
        `Basic ${REDACTED_PLACEHOLDER}`
    );
    return basicRedacted.replace(
        BEARER_AUTH_REDACT_REGEX,
        `Bearer ${REDACTED_PLACEHOLDER}`
    );
}

function redactEncodedComponent(raw: string, reencode: boolean): SanitizedText {
    const decoded: string = decodeUriComponentSafe(raw);
    const redactedDecoded: string = redactSensitiveText(decoded);
    if (redactedDecoded !== decoded) {
        return {
            changed: true,
            value: reencode
                ? formatSanitizedQueryComponent(redactedDecoded)
                : redactedDecoded
        };
    }
    const redactedRaw: string = redactSensitiveText(raw);
    return { changed: redactedRaw !== raw, value: redactedRaw };
}

function redactNestedParamValue(rawVal: string, depth: number): string {
    if (depth >= MAX_URL_PARAM_REDACT_DEPTH) {
        return rawVal;
    }
    if (rawVal.includes("://")) {
        return redactSensitiveTextWithDepth(rawVal, depth + 1);
    }
    if (!rawVal.includes("%")) {
        return rawVal;
    }
    const decoded: string = decodeUriComponentSafe(rawVal);
    if (decoded === rawVal) {
        return rawVal;
    }
    if (!decoded.includes("://")) {
        const rawAuthRedacted: string = redactAuthTokens(rawVal);
        if (rawAuthRedacted === rawVal) {
            const redactedDecoded: string = redactSensitiveTextWithDepth(
                decoded,
                depth + 1
            );
            return redactedDecoded !== decoded
                ? formatSanitizedQueryComponent(redactedDecoded)
                : rawVal;
        }
        const decodedAfterRawAuth: string =
            decodeUriComponentSafe(rawAuthRedacted);
        if (
            redactSensitiveTextWithDepth(decodedAfterRawAuth, depth + 1) ===
            decodedAfterRawAuth
        ) {
            return rawVal;
        }
    }
    const redactedDecoded: string = redactSensitiveTextWithDepth(
        decoded,
        depth + 1
    );
    return redactedDecoded !== decoded
        ? formatSanitizedQueryComponent(redactedDecoded)
        : rawVal;
}

function redactParamEntry(
    text: string,
    paramStart: number,
    eqIdx: number,
    paramEnd: number,
    parts: string[],
    state: RedactSpanState,
    depth: number
): void {
    const rawVal: string = text.slice(eqIdx + 1, paramEnd);
    if (rawVal === "" || rawVal === REDACTED_PLACEHOLDER) {
        return;
    }
    const rawKeyPart: string = text.slice(paramStart, eqIdx);
    const questionIdx: number = rawKeyPart.lastIndexOf("?");
    const rawKey: string =
        questionIdx !== -1 ? rawKeyPart.slice(questionIdx + 1) : rawKeyPart;
    if (isSensitiveQueryKey(rawKey)) {
        parts.push(
            text.slice(state.lastEmitted, eqIdx + 1),
            REDACTED_PLACEHOLDER
        );
        state.lastEmitted = paramEnd;
        state.changed = true;
        return;
    }
    const redactedVal: string = redactNestedParamValue(rawVal, depth);
    if (redactedVal !== rawVal) {
        parts.push(text.slice(state.lastEmitted, eqIdx + 1), redactedVal);
        state.lastEmitted = paramEnd;
        state.changed = true;
    }
}

export function redactSensitiveText(text: string): string {
    return redactSensitiveTextWithDepth(text, 0);
}

function redactSensitiveTextWithDepth(text: string, depth: number): string {
    const userinfoRedacted: string = redactUrlUserinfo(text);
    const queryRedacted: string = redactUrlQueryParams(userinfoRedacted, depth);
    return redactAuthTokens(queryRedacted);
}

function redactUrlQueryParams(text: string, depth: number): string {
    if (!text.includes("://") || (!text.includes("?") && !text.includes("#"))) {
        return text;
    }
    const parts: string[] = [];
    const state: RedactSpanState = { changed: false, lastEmitted: 0 };
    let searchFrom: number = 0;
    let schemeSepIndex: number = text.indexOf("://", searchFrom);

    while (schemeSepIndex !== -1) {
        const afterScheme: number = schemeSepIndex + 3;
        if (!hasValidUrlSchemeBefore(text, schemeSepIndex, searchFrom)) {
            searchFrom = afterScheme;
            schemeSepIndex = text.indexOf("://", searchFrom);
            continue;
        }
        const span: UrlQueryHashSpan = scanUrlQueryAndHashSpan(
            text,
            afterScheme
        );
        if (span.questionIdx !== -1) {
            appendRedactedParamSpans(
                text,
                span.questionIdx + 1,
                span.hashIdx !== -1 ? span.hashIdx : span.urlEnd,
                parts,
                state,
                depth
            );
        }
        if (span.hashIdx !== -1 && span.hashIdx + 1 < span.urlEnd) {
            appendRedactedParamSpans(
                text,
                span.hashIdx + 1,
                span.urlEnd,
                parts,
                state,
                depth
            );
        }
        searchFrom = span.urlEnd;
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
        if (!hasValidUrlSchemeBefore(text, schemeSepIndex, minSchemeStart)) {
            minSchemeStart = authorityStart;
            searchFrom = authorityStart;
            schemeSepIndex = text.indexOf("://", searchFrom);
            continue;
        }
        const scan: AuthorityScan = scanAuthorityAt(text, authorityStart);
        if (scan.lastAtIndex > authorityStart) {
            const alreadyRedacted: boolean =
                scan.lastAtIndex - authorityStart ===
                    REDACTED_PLACEHOLDER.length &&
                text.startsWith(REDACTED_PLACEHOLDER, authorityStart);
            if (!alreadyRedacted) {
                parts.push(
                    text.slice(lastEmitted, authorityStart),
                    `${REDACTED_PLACEHOLDER}@`
                );
                changed = true;
                lastEmitted = scan.lastAtIndex + 1;
            }
            minSchemeStart = scan.lastAtIndex + 1;
            searchFrom = scan.lastAtIndex + 1;
        } else {
            minSchemeStart = authorityStart;
            const isColonBeforeSlash: boolean =
                scan.authorityEnd > authorityStart &&
                scan.authorityEnd < text.length &&
                text.charCodeAt(scan.authorityEnd) === 47 &&
                text.charCodeAt(scan.authorityEnd - 1) === 58;
            searchFrom = isColonBeforeSlash
                ? scan.authorityEnd - 1
                : scan.authorityEnd;
        }
        schemeSepIndex = text.indexOf("://", searchFrom);
    }

    if (!changed) {
        return text;
    }
    parts.push(text.slice(lastEmitted));
    return parts.join("");
}

export function sanitizeDelimitedText(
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

export function sanitizeHashPart(part: string): SanitizedText {
    const eqIdx: number = part.indexOf("=");
    if (eqIdx === -1) {
        return redactEncodedComponent(part, false);
    }
    const rawKeyPart: string = part.slice(0, eqIdx);
    const rawVal: string = part.slice(eqIdx + 1);
    const qIdx: number = rawKeyPart.lastIndexOf("?");
    const prefix: string = qIdx !== -1 ? rawKeyPart.slice(0, qIdx + 1) : "";
    const rawKey: string =
        qIdx !== -1 ? rawKeyPart.slice(qIdx + 1) : rawKeyPart;
    const sanitizedKey: SanitizedText = redactEncodedComponent(rawKey, true);
    if (isSensitiveQueryKey(rawKey)) {
        return {
            changed: sanitizedKey.changed || rawVal !== REDACTED_PLACEHOLDER,
            value: `${prefix}${sanitizedKey.value}=${REDACTED_PLACEHOLDER}`
        };
    }
    const sanitizedVal: SanitizedText = redactEncodedComponent(rawVal, true);
    return sanitizedKey.changed || sanitizedVal.changed
        ? {
              changed: true,
              value: `${prefix}${sanitizedKey.value}=${sanitizedVal.value}`
          }
        : { changed: false, value: part };
}

export function sanitizePathnameSegment(segment: string): SanitizedText {
    return segment === ""
        ? { changed: false, value: "" }
        : redactEncodedComponent(segment, true);
}

function scanAuthorityAt(text: string, authorityStart: number): AuthorityScan {
    let authorityEnd: number = authorityStart;
    let lastAtIndex: number = -1;
    while (authorityEnd < text.length) {
        const code: number = text.charCodeAt(authorityEnd);
        if (
            isDelimiterCode(AUTHORITY_DELIMITER_CODES, code, text, authorityEnd)
        ) {
            break;
        }
        if (code === 64) {
            lastAtIndex = authorityEnd;
        }
        authorityEnd += 1;
    }
    return { authorityEnd, lastAtIndex };
}

function scanUrlQueryAndHashSpan(
    text: string,
    afterScheme: number
): UrlQueryHashSpan {
    let urlEnd: number = afterScheme;
    let questionIdx: number = -1;
    let hashIdx: number = -1;
    let seenPathSlash: boolean = false;
    while (urlEnd < text.length) {
        const code: number = text.charCodeAt(urlEnd);
        if (code === 91) {
            if (text.startsWith(REDACTED_PLACEHOLDER, urlEnd)) {
                urlEnd += REDACTED_PLACEHOLDER.length;
                continue;
            }
            const canBeIpv6Host: boolean =
                !seenPathSlash &&
                questionIdx === -1 &&
                hashIdx === -1 &&
                (urlEnd === afterScheme || text.charCodeAt(urlEnd - 1) === 64);
            const ipv6End: number = canBeIpv6Host
                ? findIpv6HostEnd(text, urlEnd)
                : -1;
            if (ipv6End !== -1) {
                urlEnd = ipv6End;
                continue;
            }
            break;
        }
        if (isDelimiterCode(URL_TEXT_DELIMITER_CODES, code, text, urlEnd)) {
            break;
        }
        if (code === 47 && questionIdx === -1 && hashIdx === -1) {
            seenPathSlash = true;
        } else if (code === 63 && questionIdx === -1 && hashIdx === -1) {
            questionIdx = urlEnd;
        } else if (code === 35 && hashIdx === -1) {
            hashIdx = urlEnd;
        }
        urlEnd += 1;
    }
    return { hashIdx, questionIdx, urlEnd };
}
