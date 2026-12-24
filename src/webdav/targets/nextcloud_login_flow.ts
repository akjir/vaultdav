import type { RequestUrlParam, RequestUrlResponse } from "obsidian";
import { redactSensitiveText } from "../../log";
import {
    hasEmbeddedUrlCredentials,
    sanitizeAppPassword,
    sanitizeServerUrl,
    sanitizeUsername
} from "../../settings_schema";
import {
    isSyncCancelledError,
    isWebDavTimeoutError,
    type NextcloudLoginFlowCredentials,
    type NextcloudLoginFlowInit,
    SyncCancelledError,
    WebDavTimeoutError
} from "../../types";
import { util } from "../../utilities";
import {
    executeTimedRequest,
    MAX_RETRY_AFTER_MS,
    parseRetryAfterMs
} from "../http";

type LoginFlowUrlKind = "login" | "poll" | "server";

interface MonotonicClock {
    elapsedMs: number;
    lastNow: number;
}

interface PollEndpointScope {
    readonly expectedOrigin: string;
    readonly prefixSegments: ReadonlyArray<string>;
}

export const LOGIN_FLOW_POLL_INTERVAL_MS: number = 2_000;
export const LOGIN_FLOW_REQUEST_TIMEOUT_MS: number = 30_000;
export const MAX_LOGIN_FLOW_PASSWORD_LENGTH: number = 4_096;
export const MAX_LOGIN_FLOW_POLL_ATTEMPTS: number = 300;
export const MAX_LOGIN_FLOW_POLL_DURATION_MS: number = 300_000;
export const MAX_LOGIN_FLOW_RESPONSE_CHARS: number = 65_536;
export const MAX_LOGIN_FLOW_TOKEN_LENGTH: number = 4_096;
export const MAX_LOGIN_FLOW_TRANSIENT_ERRORS: number = 5;
export const MAX_LOGIN_FLOW_URL_LENGTH: number = 4_096;
export const MAX_LOGIN_FLOW_USERNAME_LENGTH: number = 1_024;

const EMPTY_PREFIX_SEGMENTS: ReadonlyArray<string> = Object.freeze<string[]>([]);
const HTTP_OR_HTTPS_PROTOCOL_REGEX: RegExp = /^https?:\/\//i;
const INIT_SUBPATH_PREFIXES: WeakMap<
    NextcloudLoginFlowInit,
    ReadonlyArray<string>
> = new WeakMap<NextcloudLoginFlowInit, ReadonlyArray<string>>();
const LOGIN_FLOW_USER_AGENT: string = "VaultDAV";
const MOCK_REQUEST_URL_ERROR: string = "requestUrl must be mocked";
const PLACEHOLDER_DAV_SUFFIX: string = "/remote.php/dav/files/user";
const POLL_RETRYABLE_STATUS_CODES: ReadonlySet<number> = new Set<number>([
    408, 425, 429, 502, 503, 504
]);
const REQUEST_TIMEOUT_ERROR_MESSAGE: string =
    "Nextcloud sign-in request timed out.";
const WHITESPACE_CHAR_REGEX: RegExp = /\s/;

function advanceMonotonicClock(clock: MonotonicClock): number {
    const now: number = Date.now();
    if (Number.isFinite(now)) {
        clock.elapsedMs += Math.max(0, now - clock.lastNow);
        clock.lastNow = now;
    }
    return clock.elapsedMs;
}

function buildKnownSecrets(pollToken: string, loginUrl: string): string[] {
    const candidates: string[] = [
        pollToken,
        safeEncodeUriComponent(pollToken),
        loginUrl
    ];
    return candidates.filter((entry: string): boolean => entry !== "");
}

function computeRetryablePollDelayMs(
    headers: Record<string, string> | null | undefined,
    remainingMs: number
): number {
    const retryAfterMs: number =
        parseRetryAfterMs(headers) ?? LOGIN_FLOW_POLL_INTERVAL_MS;
    const boundedMs: number = Math.min(
        MAX_RETRY_AFTER_MS,
        Math.max(LOGIN_FLOW_POLL_INTERVAL_MS, retryAfterMs)
    );
    return Math.min(remainingMs, boundedMs);
}

function deriveInstanceBaseUrl(serverUrl: string): string {
    if (
        typeof serverUrl !== "string" ||
        serverUrl.length > MAX_LOGIN_FLOW_URL_LENGTH
    ) {
        throw new Error("Invalid Nextcloud server URL");
    }
    const normalizedServer: string = util.normalizeServerUrl(
        serverUrl,
        "Nextcloud server"
    );
    util.assertSafeRawServerPathname(normalizedServer, "Nextcloud server");
    const davRootUrl: string = util.buildNextcloudWebDavBaseUrl(
        normalizedServer,
        "user",
        ""
    );
    if (!davRootUrl.endsWith(PLACEHOLDER_DAV_SUFFIX)) {
        throw new Error("Invalid Nextcloud server URL");
    }
    return davRootUrl.slice(0, -PLACEHOLDER_DAV_SUFFIX.length);
}

function derivePollEndpointPrefixSegments(
    pollSegments: ReadonlyArray<string>
): ReadonlyArray<string> | null {
    const len: number = pollSegments.length;
    if (
        len < 3 ||
        pollSegments[len - 3]?.toLowerCase() !== "login" ||
        pollSegments[len - 2]?.toLowerCase() !== "v2" ||
        pollSegments[len - 1]?.toLowerCase() !== "poll"
    ) {
        return null;
    }
    const prefixEnd: number =
        len >= 4 && pollSegments[len - 4]?.toLowerCase() === "index.php"
            ? len - 4
            : len - 3;
    return prefixEnd > 0
        ? Object.freeze(pollSegments.slice(0, prefixEnd))
        : EMPTY_PREFIX_SEGMENTS;
}

function formatRedactedError(
    prefix: string,
    fallback: string,
    err: unknown,
    knownSecrets: ReadonlyArray<string>
): Error {
    const rawMessage: string = err instanceof Error ? err.message : "";
    const sanitizedMessage: string = scrubLoginFlowSecrets(
        rawMessage,
        knownSecrets
    ).trim();
    return new Error(
        sanitizedMessage !== "" ? `${prefix}: ${sanitizedMessage}` : fallback
    );
}

function getRemainingPollMs(clock: MonotonicClock): number {
    return MAX_LOGIN_FLOW_POLL_DURATION_MS - advanceMonotonicClock(clock);
}

function hasRequiredPrefix(
    pathSegments: ReadonlyArray<string>,
    requiredPrefixSegments: ReadonlyArray<string>
): boolean {
    if (requiredPrefixSegments.length === 0) {
        return true;
    }
    if (pathSegments.length < requiredPrefixSegments.length) {
        return false;
    }
    for (let i: number = 0; i < requiredPrefixSegments.length; i += 1) {
        if (pathSegments[i] !== requiredPrefixSegments[i]) {
            return false;
        }
    }
    return true;
}

function hasValidHostname(parsed: URL): boolean {
    if (parsed.port === "0") {
        return false;
    }
    const hostname: string = parsed.hostname.toLowerCase();
    return (
        hostname !== "" &&
        !hostname.startsWith(".") &&
        !hostname.endsWith(".") &&
        !hostname.includes("..")
    );
}

export async function initiateLoginFlow(
    serverUrl: string,
    signal?: AbortSignal
): Promise<NextcloudLoginFlowInit> {
    util.throwIfAborted(signal);
    const instanceBase: string = deriveInstanceBaseUrl(serverUrl);
    const expectedOrigin: string = new URL(instanceBase).origin;
    const rawInstancePrefix: string[] = util.assertSafeRawServerPathname(
        instanceBase,
        "Nextcloud server"
    );
    const instancePrefix: ReadonlyArray<string> =
        rawInstancePrefix.length > 0
            ? Object.freeze(rawInstancePrefix)
            : EMPTY_PREFIX_SEGMENTS;
    const param: RequestUrlParam = {
        headers: {
            Accept: "application/json",
            "Cache-Control": "no-cache",
            "User-Agent": LOGIN_FLOW_USER_AGENT
        },
        method: "POST",
        throw: false,
        url: `${instanceBase}/index.php/login/v2`
    };
    let response: RequestUrlResponse | null = null;
    try {
        response = await executeTimedRequest(
            param,
            REQUEST_TIMEOUT_ERROR_MESSAGE,
            LOGIN_FLOW_REQUEST_TIMEOUT_MS,
            signal
        );
    } catch (err: unknown) {
        if (isSyncCancelledError(err) || signal?.aborted === true) {
            throw isSyncCancelledError(err) ? err : new SyncCancelledError();
        }
        if (
            isWebDavTimeoutError(err) ||
            (err instanceof Error && err.message.includes(MOCK_REQUEST_URL_ERROR))
        ) {
            throw err;
        }
        throw formatRedactedError(
            "Nextcloud sign-in initiation failed",
            "Nextcloud sign-in initiation failed.",
            err,
            []
        );
    }
    util.throwIfAborted(signal);
    if (response.status !== 200) {
        throw new Error(
            `Nextcloud sign-in initiation failed (HTTP ${response.status})`
        );
    }
    return parseLoginFlowInit(response, expectedOrigin, instancePrefix);
}

function isSafePlainRecord(value: unknown): value is Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return false;
    }
    return (
        !Object.hasOwn(value, "__proto__") &&
        !Object.hasOwn(value, "constructor") &&
        !Object.hasOwn(value, "prototype")
    );
}

function isValidPollToken(value: unknown): value is string {
    return (
        typeof value === "string" &&
        value.length > 0 &&
        value.length <= MAX_LOGIN_FLOW_TOKEN_LENGTH &&
        !util.hasControlChars(value) &&
        !WHITESPACE_CHAR_REGEX.test(value)
    );
}

function matchesLoginFlowSuffix(
    pathSegments: ReadonlyArray<string>,
    suffixStart: number,
    isLoginFlow: boolean
): boolean {
    let index: number = suffixStart;
    if (pathSegments[index]?.toLowerCase() === "index.php") {
        index += 1;
    }
    const remaining: number = pathSegments.length - index;
    if (isLoginFlow) {
        return (
            remaining === 4 &&
            pathSegments[index]?.toLowerCase() === "login" &&
            pathSegments[index + 1]?.toLowerCase() === "v2" &&
            pathSegments[index + 2]?.toLowerCase() === "flow" &&
            (pathSegments[index + 3] ?? "") !== ""
        );
    }
    return (
        remaining === 3 &&
        pathSegments[index]?.toLowerCase() === "login" &&
        pathSegments[index + 1]?.toLowerCase() === "v2" &&
        pathSegments[index + 2]?.toLowerCase() === "poll"
    );
}

function matchesLoginFlowUrlPath(
    pathSegments: ReadonlyArray<string>,
    requiredPrefixSegments: ReadonlyArray<string>,
    kind: LoginFlowUrlKind
): boolean {
    if (!hasRequiredPrefix(pathSegments, requiredPrefixSegments)) {
        return false;
    }
    const suffixStart: number = requiredPrefixSegments.length;
    switch (kind) {
        case "server":
            return true;
        case "poll":
            return matchesLoginFlowSuffix(pathSegments, suffixStart, false);
        case "login":
            return matchesLoginFlowSuffix(pathSegments, suffixStart, true);
        default: {
            const exhaustiveCheck: never = kind;
            return exhaustiveCheck;
        }
    }
}

function parseLoginFlowCredentials(
    response: RequestUrlResponse,
    expectedOrigin: string,
    requiredPrefixSegments: ReadonlyArray<string>
): NextcloudLoginFlowCredentials {
    const parsed: unknown = parseLoginFlowJson(response);
    if (!isSafePlainRecord(parsed)) {
        throw new Error("Nextcloud sign-in returned invalid credentials.");
    }
    const rawServer: string | null = readOwnString(parsed, "server");
    const rawLoginName: string | null = readOwnString(parsed, "loginName");
    const rawAppPassword: string | null = readOwnString(parsed, "appPassword");
    if (rawServer === null || rawLoginName === null || rawAppPassword === null) {
        throw new Error("Nextcloud sign-in returned invalid credentials.");
    }
    const validatedServer: string | null = validateLoginFlowUrl(
        rawServer, expectedOrigin, false, requiredPrefixSegments, "server"
    );
    if (validatedServer === null) {
        throw new Error("Nextcloud sign-in returned invalid credentials.");
    }
    const server: string = sanitizeServerUrl(validatedServer);
    if (
        server === "" ||
        validateLoginFlowUrl(
            server, expectedOrigin, false, requiredPrefixSegments, "server"
        ) === null
    ) {
        throw new Error("Nextcloud sign-in returned invalid credentials.");
    }
    const loginName: string =
        rawLoginName.length <= MAX_LOGIN_FLOW_USERNAME_LENGTH
            ? sanitizeUsername(rawLoginName)
            : "";
    const appPassword: string =
        rawAppPassword.length <= MAX_LOGIN_FLOW_PASSWORD_LENGTH
            ? sanitizeAppPassword(rawAppPassword)
            : "";
    if (loginName === "" || appPassword === "") {
        throw new Error("Nextcloud sign-in returned invalid credentials.");
    }
    return { appPassword, loginName, server };
}

function parseLoginFlowInit(
    response: RequestUrlResponse,
    expectedOrigin: string,
    requiredPrefixSegments: ReadonlyArray<string>
): NextcloudLoginFlowInit {
    const parsed: unknown = parseLoginFlowJson(response);
    if (!isSafePlainRecord(parsed)) {
        throw new Error("Nextcloud sign-in returned an invalid response.");
    }
    const rawLogin: unknown = Object.hasOwn(parsed, "login") ? parsed.login : undefined;
    const rawPoll: unknown = Object.hasOwn(parsed, "poll") ? parsed.poll : undefined;
    if (!isSafePlainRecord(rawPoll)) {
        throw new Error("Nextcloud sign-in returned an invalid response.");
    }
    const rawEndpoint: unknown = Object.hasOwn(rawPoll, "endpoint") ? rawPoll.endpoint : undefined;
    const rawToken: unknown = Object.hasOwn(rawPoll, "token") ? rawPoll.token : undefined;
    const loginUrl: string | null = validateLoginFlowUrl(
        rawLogin, expectedOrigin, true, requiredPrefixSegments, "login"
    );
    const pollEndpoint: string | null = validateLoginFlowUrl(
        rawEndpoint, expectedOrigin, false, requiredPrefixSegments, "poll"
    );
    if (loginUrl === null || pollEndpoint === null || !isValidPollToken(rawToken)) {
        throw new Error("Nextcloud sign-in returned an invalid response.");
    }
    const init: NextcloudLoginFlowInit = { loginUrl, pollEndpoint, pollToken: rawToken };
    INIT_SUBPATH_PREFIXES.set(init, requiredPrefixSegments);
    return init;
}

function parseLoginFlowJson(response: RequestUrlResponse): unknown {
    if (typeof response.text !== "string") {
        throw new Error("Nextcloud sign-in returned invalid JSON.");
    }
    if (response.text.length > MAX_LOGIN_FLOW_RESPONSE_CHARS) {
        throw new Error(
            "Nextcloud sign-in response exceeded the maximum allowed size."
        );
    }
    try {
        return JSON.parse(response.text) as unknown;
    } catch {
        throw new Error("Nextcloud sign-in returned invalid JSON.");
    }
}

export async function pollLoginFlow(
    init: NextcloudLoginFlowInit,
    signal?: AbortSignal
): Promise<NextcloudLoginFlowCredentials> {
    util.throwIfAborted(signal);
    const endpointScope: PollEndpointScope | null = resolvePollEndpointScope(init);
    if (endpointScope === null || !isValidPollToken(init.pollToken)) {
        throw new Error("Invalid Nextcloud sign-in poll configuration.");
    }
    const encodedToken: string = safeEncodeUriComponent(init.pollToken);
    if (encodedToken === "") {
        throw new Error("Invalid Nextcloud sign-in poll configuration.");
    }
    const knownSecrets: ReadonlyArray<string> = buildKnownSecrets(
        init.pollToken,
        typeof init.loginUrl === "string" ? init.loginUrl : ""
    );
    const param: RequestUrlParam = {
        body: `token=${encodedToken}`,
        contentType: "application/x-www-form-urlencoded",
        headers: { Accept: "application/json", "Cache-Control": "no-cache" },
        method: "POST",
        throw: false,
        url: init.pollEndpoint
    };
    const initialNow: number = Date.now();
    const clock: MonotonicClock = {
        elapsedMs: 0,
        lastNow: Number.isFinite(initialNow) ? initialNow : 0
    };
    let consecutiveTransientErrors: number = 0;

    for (let attempt: number = 0; attempt < MAX_LOGIN_FLOW_POLL_ATTEMPTS; attempt += 1) {
        util.throwIfAborted(signal);
        const remainingMs: number = getRemainingPollMs(clock);
        if (remainingMs <= 0) {
            throw new WebDavTimeoutError("Nextcloud sign-in timed out.");
        }
        let response: RequestUrlResponse | null = null;
        try {
            response = await executeTimedRequest(
                param,
                REQUEST_TIMEOUT_ERROR_MESSAGE,
                Math.min(LOGIN_FLOW_REQUEST_TIMEOUT_MS, remainingMs),
                signal
            );
            util.throwIfAborted(signal);
        } catch (err: unknown) {
            if (isSyncCancelledError(err) || signal?.aborted === true) {
                throw isSyncCancelledError(err) ? err : new SyncCancelledError();
            }
            if (err instanceof Error && err.message.includes(MOCK_REQUEST_URL_ERROR)) {
                throw err;
            }
            const afterErrRemainingMs: number = getRemainingPollMs(clock);
            if (afterErrRemainingMs <= 0) {
                throw new WebDavTimeoutError("Nextcloud sign-in timed out.");
            }
            consecutiveTransientErrors += 1;
            if (consecutiveTransientErrors > MAX_LOGIN_FLOW_TRANSIENT_ERRORS) {
                throw isWebDavTimeoutError(err)
                    ? new WebDavTimeoutError("Nextcloud sign-in timed out.")
                    : formatRedactedError(
                          "Nextcloud sign-in poll failed",
                          "Nextcloud sign-in poll failed.",
                          err,
                          knownSecrets
                      );
            }
            if (attempt + 1 >= MAX_LOGIN_FLOW_POLL_ATTEMPTS) {
                break;
            }
            await util.delay(Math.min(LOGIN_FLOW_POLL_INTERVAL_MS, afterErrRemainingMs), signal);
            continue;
        }

        if (response.status === 200) {
            return parseLoginFlowCredentials(
                response, endpointScope.expectedOrigin, endpointScope.prefixSegments
            );
        }
        if (response.status === 404) {
            consecutiveTransientErrors = 0;
            const afterRemainingMs: number = getRemainingPollMs(clock);
            if (afterRemainingMs <= 0 || attempt + 1 >= MAX_LOGIN_FLOW_POLL_ATTEMPTS) {
                break;
            }
            await util.delay(Math.min(LOGIN_FLOW_POLL_INTERVAL_MS, afterRemainingMs), signal);
            continue;
        }
        if (POLL_RETRYABLE_STATUS_CODES.has(response.status)) {
            const afterRemainingMs: number = getRemainingPollMs(clock);
            if (afterRemainingMs <= 0) {
                break;
            }
            consecutiveTransientErrors += 1;
            if (consecutiveTransientErrors > MAX_LOGIN_FLOW_TRANSIENT_ERRORS) {
                throw new Error(`Nextcloud sign-in poll failed (HTTP ${response.status})`);
            }
            if (attempt + 1 >= MAX_LOGIN_FLOW_POLL_ATTEMPTS) {
                break;
            }
            await util.delay(computeRetryablePollDelayMs(response.headers, afterRemainingMs), signal);
            continue;
        }
        throw new Error(`Nextcloud sign-in poll failed (HTTP ${response.status})`);
    }

    throw new WebDavTimeoutError("Nextcloud sign-in timed out.");
}

function readOwnString(record: Record<string, unknown>, key: string): string | null {
    if (!Object.hasOwn(record, key)) {
        return null;
    }
    const value: unknown = record[key];
    return typeof value === "string" ? value : null;
}

function resolvePollEndpointScope(init: NextcloudLoginFlowInit): PollEndpointScope | null {
    if (
        typeof init !== "object" ||
        init === null ||
        typeof init.pollEndpoint !== "string" ||
        init.pollEndpoint.length === 0 ||
        init.pollEndpoint.length > MAX_LOGIN_FLOW_URL_LENGTH ||
        !HTTP_OR_HTTPS_PROTOCOL_REGEX.test(init.pollEndpoint)
    ) {
        return null;
    }
    let parsedOrigin: string = "";
    try {
        parsedOrigin = new URL(init.pollEndpoint).origin;
    } catch {
        return null;
    }
    if (parsedOrigin === "" || parsedOrigin === "null") {
        return null;
    }
    const storedPrefix: ReadonlyArray<string> | undefined = INIT_SUBPATH_PREFIXES.get(init);
    if (storedPrefix !== undefined) {
        const validated: string | null = validateLoginFlowUrl(
            init.pollEndpoint, parsedOrigin, false, storedPrefix, "poll"
        );
        return validated !== null
            ? { expectedOrigin: parsedOrigin, prefixSegments: storedPrefix }
            : null;
    }
    const validated: string | null = validateLoginFlowUrl(
        init.pollEndpoint, parsedOrigin, false, EMPTY_PREFIX_SEGMENTS, "server"
    );
    if (validated === null) {
        return null;
    }
    let pollSegments: string[] = [];
    try {
        pollSegments = util.assertSafeRawServerPathname(validated, "Nextcloud server");
    } catch {
        return null;
    }
    const derivedPrefix: ReadonlyArray<string> | null =
        derivePollEndpointPrefixSegments(pollSegments);
    if (derivedPrefix === null) {
        return null;
    }
    return {
        expectedOrigin: parsedOrigin,
        prefixSegments: derivedPrefix
    };
}

function safeEncodeUriComponent(value: string): string {
    if (value === "") {
        return "";
    }
    try {
        return encodeURIComponent(value);
    } catch {
        return "";
    }
}

function scrubLoginFlowSecrets(text: string, secrets: ReadonlyArray<string>): string {
    const uniqueSecrets: string[] = Array.from(
        new Set<string>(secrets.filter((entry: string): boolean => entry !== ""))
    ).sort((left: string, right: string): number => right.length - left.length);
    let scrubbed: string = text;
    for (const secret of uniqueSecrets) {
        scrubbed = scrubbed.split(secret).join("[REDACTED]");
    }
    return redactSensitiveText(scrubbed);
}

function sliceAuthority(afterScheme: string): string {
    for (let i: number = 0; i < afterScheme.length; i += 1) {
        const ch: string = afterScheme.charAt(i);
        if (ch === "/" || ch === "?" || ch === "#") {
            return afterScheme.slice(0, i);
        }
    }
    return afterScheme;
}

function validateLoginFlowUrl(
    raw: unknown,
    expectedOrigin: string,
    allowQuery: boolean,
    requiredPrefixSegments: ReadonlyArray<string> = EMPTY_PREFIX_SEGMENTS,
    kind: LoginFlowUrlKind = "server"
): string | null {
    if (
        typeof raw !== "string" ||
        raw.length === 0 ||
        raw.length > MAX_LOGIN_FLOW_URL_LENGTH ||
        util.hasControlChars(raw) ||
        raw.includes("\\") ||
        WHITESPACE_CHAR_REGEX.test(raw) ||
        !HTTP_OR_HTTPS_PROTOCOL_REGEX.test(raw) ||
        raw.includes("#") ||
        (!allowQuery && raw.includes("?")) ||
        hasEmbeddedUrlCredentials(raw)
    ) {
        return null;
    }
    const schemeSepIndex: number = raw.indexOf("://");
    if (schemeSepIndex === -1) {
        return null;
    }
    const authority: string = sliceAuthority(raw.slice(schemeSepIndex + 3));
    if (authority === "" || authority.includes("@") || authority.endsWith(":")) {
        return null;
    }
    let parsed: URL | null = null;
    try {
        parsed = new URL(raw);
    } catch {
        return null;
    }
    if (
        (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
        parsed.username !== "" ||
        parsed.password !== "" ||
        parsed.hash !== "" ||
        (!allowQuery && parsed.search !== "") ||
        !hasValidHostname(parsed) ||
        parsed.origin.toLowerCase() !== expectedOrigin.toLowerCase()
    ) {
        return null;
    }
    const queryIndex: number = raw.indexOf("?");
    const urlWithoutQuery: string = queryIndex === -1 ? raw : raw.slice(0, queryIndex);
    try {
        const pathSegments: string[] = util.assertSafeRawServerPathname(
            urlWithoutQuery, "Nextcloud server"
        );
        return matchesLoginFlowUrlPath(
            pathSegments,
            requiredPrefixSegments,
            kind
        )
            ? raw
            : null;
    } catch {
        return null;
    }
}
