import {
    requestUrl,
    type RequestUrlParam,
    type RequestUrlResponse
} from "obsidian";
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
import { MAX_RETRY_AFTER_MS, parseRetryAfterMs } from "../http";

interface MonotonicClock {
    elapsedMs: number;
    lastNow: number;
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

const HTTP_OR_HTTPS_PROTOCOL_REGEX: RegExp = /^https?:\/\//i;
const LOGIN_FLOW_USER_AGENT: string = "VaultDAV";
const MOCK_REQUEST_URL_ERROR: string = "requestUrl must be mocked";
const PLACEHOLDER_DAV_SUFFIX: string = "/remote.php/dav/files/user";
const POLL_RETRYABLE_STATUS_CODES: ReadonlySet<number> = new Set<number>([
    408,
    425,
    429,
    502,
    503,
    504
]);
const WHITESPACE_CHAR_REGEX: RegExp = /\s/;

function advanceMonotonicClock(clock: MonotonicClock): number {
    const now: number = Date.now();
    if (Number.isFinite(now)) {
        clock.elapsedMs += Math.max(0, now - clock.lastNow);
        clock.lastNow = now;
    }
    return clock.elapsedMs;
}

function buildKnownSecrets(
    pollToken: string,
    appPassword: string,
    loginUrl: string
): string[] {
    const candidates: string[] = [
        pollToken,
        safeEncodeUriComponent(pollToken),
        appPassword,
        safeEncodeUriComponent(appPassword),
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
    const davRootUrl: string = util.buildNextcloudWebDavBaseUrl(
        serverUrl,
        "user",
        ""
    );
    if (!davRootUrl.endsWith(PLACEHOLDER_DAV_SUFFIX)) {
        throw new Error("Invalid Nextcloud server URL");
    }
    return davRootUrl.slice(0, -PLACEHOLDER_DAV_SUFFIX.length);
}

async function executeLoginFlowRequest(
    param: RequestUrlParam,
    timeoutMs: number,
    signal?: AbortSignal
): Promise<RequestUrlResponse> {
    util.throwIfAborted(signal);
    const reqPromise: Promise<RequestUrlResponse> = requestUrl(param);
    void reqPromise.catch(() => undefined);
    if (signal?.aborted === true) {
        throw new SyncCancelledError();
    }
    const safeTimeoutMs: number =
        Number.isFinite(timeoutMs) && timeoutMs > 0
            ? Math.max(1, Math.floor(timeoutMs))
            : 1;
    let timerId: number | null = null;
    let onAbort: (() => void) | null = null;
    try {
        const timeoutPromise: Promise<never> = new Promise<never>(
            (_resolve, reject: (reason?: unknown) => void): void => {
                timerId = window.setTimeout((): void => {
                    reject(
                        new WebDavTimeoutError(
                            "Nextcloud sign-in request timed out."
                        )
                    );
                }, safeTimeoutMs);
            }
        );
        const competitors: Array<Promise<RequestUrlResponse>> = [
            reqPromise,
            timeoutPromise
        ];
        if (signal !== undefined) {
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

export async function initiateLoginFlow(
    serverUrl: string,
    signal?: AbortSignal
): Promise<NextcloudLoginFlowInit> {
    util.throwIfAborted(signal);
    const instanceBase: string = deriveInstanceBaseUrl(serverUrl);
    const expectedOrigin: string = new URL(instanceBase).origin;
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
        response = await executeLoginFlowRequest(
            param,
            LOGIN_FLOW_REQUEST_TIMEOUT_MS,
            signal
        );
    } catch (err: unknown) {
        if (isSyncCancelledError(err) || signal?.aborted === true) {
            throw isSyncCancelledError(err) ? err : new SyncCancelledError();
        }
        if (isWebDavTimeoutError(err)) {
            throw err;
        }
        if (
            err instanceof Error &&
            err.message.includes(MOCK_REQUEST_URL_ERROR)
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
    return parseLoginFlowInit(response, expectedOrigin);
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

function parseLoginFlowCredentials(
    response: RequestUrlResponse,
    expectedOrigin: string
): NextcloudLoginFlowCredentials {
    const parsed: unknown = parseLoginFlowJson(response);
    if (!isSafePlainRecord(parsed)) {
        throw new Error("Nextcloud sign-in returned invalid credentials.");
    }
    const rawServer: string | null = readOwnString(parsed, "server");
    const rawLoginName: string | null = readOwnString(parsed, "loginName");
    const rawAppPassword: string | null = readOwnString(parsed, "appPassword");
    if (
        rawServer === null ||
        rawLoginName === null ||
        rawAppPassword === null
    ) {
        throw new Error("Nextcloud sign-in returned invalid credentials.");
    }
    const validatedServer: string | null = validateLoginFlowUrl(
        rawServer,
        expectedOrigin,
        false
    );
    if (validatedServer === null) {
        throw new Error("Nextcloud sign-in returned invalid credentials.");
    }
    const server: string = sanitizeServerUrl(validatedServer);
    if (
        server === "" ||
        validateLoginFlowUrl(server, expectedOrigin, false) === null
    ) {
        throw new Error("Nextcloud sign-in returned invalid credentials.");
    }
    if (rawLoginName.length > MAX_LOGIN_FLOW_USERNAME_LENGTH) {
        throw new Error("Nextcloud sign-in returned invalid credentials.");
    }
    const loginName: string = sanitizeUsername(rawLoginName);
    if (loginName === "") {
        throw new Error("Nextcloud sign-in returned invalid credentials.");
    }
    if (rawAppPassword.length > MAX_LOGIN_FLOW_PASSWORD_LENGTH) {
        throw new Error("Nextcloud sign-in returned invalid credentials.");
    }
    const appPassword: string = sanitizeAppPassword(rawAppPassword);
    if (appPassword === "") {
        throw new Error("Nextcloud sign-in returned invalid credentials.");
    }
    return { appPassword, loginName, server };
}

function parseLoginFlowInit(
    response: RequestUrlResponse,
    expectedOrigin: string
): NextcloudLoginFlowInit {
    const parsed: unknown = parseLoginFlowJson(response);
    if (!isSafePlainRecord(parsed)) {
        throw new Error("Nextcloud sign-in returned an invalid response.");
    }
    const rawLogin: unknown = Object.hasOwn(parsed, "login")
        ? parsed.login
        : undefined;
    const rawPoll: unknown = Object.hasOwn(parsed, "poll")
        ? parsed.poll
        : undefined;
    if (!isSafePlainRecord(rawPoll)) {
        throw new Error("Nextcloud sign-in returned an invalid response.");
    }
    const rawEndpoint: unknown = Object.hasOwn(rawPoll, "endpoint")
        ? rawPoll.endpoint
        : undefined;
    const rawToken: unknown = Object.hasOwn(rawPoll, "token")
        ? rawPoll.token
        : undefined;
    const loginUrl: string | null = validateLoginFlowUrl(
        rawLogin,
        expectedOrigin,
        true
    );
    const pollEndpoint: string | null = validateLoginFlowUrl(
        rawEndpoint,
        expectedOrigin,
        false
    );
    if (
        loginUrl === null ||
        pollEndpoint === null ||
        !isValidPollToken(rawToken)
    ) {
        throw new Error("Nextcloud sign-in returned an invalid response.");
    }
    return { loginUrl, pollEndpoint, pollToken: rawToken };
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
    const expectedOrigin: string | null = resolvePollEndpointOrigin(init);
    if (expectedOrigin === null || !isValidPollToken(init.pollToken)) {
        throw new Error("Invalid Nextcloud sign-in poll configuration.");
    }
    const encodedToken: string = safeEncodeUriComponent(init.pollToken);
    if (encodedToken === "") {
        throw new Error("Invalid Nextcloud sign-in poll configuration.");
    }
    const knownSecrets: ReadonlyArray<string> = buildKnownSecrets(
        init.pollToken,
        "",
        typeof init.loginUrl === "string" ? init.loginUrl : ""
    );
    const param: RequestUrlParam = {
        body: `token=${encodedToken}`,
        contentType: "application/x-www-form-urlencoded",
        headers: {
            Accept: "application/json",
            "Cache-Control": "no-cache"
        },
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

    for (
        let attempt: number = 0;
        attempt < MAX_LOGIN_FLOW_POLL_ATTEMPTS;
        attempt += 1
    ) {
        util.throwIfAborted(signal);
        const remainingMs: number = getRemainingPollMs(clock);
        if (remainingMs <= 0) {
            throw new WebDavTimeoutError("Nextcloud sign-in timed out.");
        }
        let response: RequestUrlResponse | null = null;
        try {
            response = await executeLoginFlowRequest(
                param,
                Math.min(LOGIN_FLOW_REQUEST_TIMEOUT_MS, remainingMs),
                signal
            );
            util.throwIfAborted(signal);
        } catch (err: unknown) {
            if (isSyncCancelledError(err) || signal?.aborted === true) {
                throw isSyncCancelledError(err)
                    ? err
                    : new SyncCancelledError();
            }
            if (
                err instanceof Error &&
                err.message.includes(MOCK_REQUEST_URL_ERROR)
            ) {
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
            await util.delay(
                Math.min(LOGIN_FLOW_POLL_INTERVAL_MS, afterErrRemainingMs),
                signal
            );
            continue;
        }

        if (response.status === 200) {
            return parseLoginFlowCredentials(response, expectedOrigin);
        }
        if (response.status === 404) {
            consecutiveTransientErrors = 0;
            const afterRemainingMs: number = getRemainingPollMs(clock);
            if (afterRemainingMs <= 0) {
                break;
            }
            await util.delay(
                Math.min(LOGIN_FLOW_POLL_INTERVAL_MS, afterRemainingMs),
                signal
            );
            continue;
        }
        if (POLL_RETRYABLE_STATUS_CODES.has(response.status)) {
            const afterRemainingMs: number = getRemainingPollMs(clock);
            if (afterRemainingMs <= 0) {
                break;
            }
            consecutiveTransientErrors += 1;
            if (consecutiveTransientErrors > MAX_LOGIN_FLOW_TRANSIENT_ERRORS) {
                throw new Error(
                    `Nextcloud sign-in poll failed (HTTP ${response.status})`
                );
            }
            await util.delay(
                computeRetryablePollDelayMs(response.headers, afterRemainingMs),
                signal
            );
            continue;
        }
        throw new Error(
            `Nextcloud sign-in poll failed (HTTP ${response.status})`
        );
    }

    throw new WebDavTimeoutError("Nextcloud sign-in timed out.");
}

function readOwnString(
    record: Record<string, unknown>,
    key: string
): string | null {
    if (!Object.hasOwn(record, key)) {
        return null;
    }
    const value: unknown = record[key];
    return typeof value === "string" ? value : null;
}

function resolvePollEndpointOrigin(
    init: NextcloudLoginFlowInit
): string | null {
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
    const validated: string | null = validateLoginFlowUrl(
        init.pollEndpoint,
        parsedOrigin,
        false
    );
    return validated !== null ? parsedOrigin : null;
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

function scrubLoginFlowSecrets(
    text: string,
    secrets: ReadonlyArray<string>
): string {
    const uniqueSecrets: string[] = Array.from(
        new Set<string>(
            secrets.filter((entry: string): boolean => entry !== "")
        )
    ).sort((left: string, right: string): number => right.length - left.length);
    let scrubbed: string = text;
    for (const secret of uniqueSecrets) {
        scrubbed = scrubbed.split(secret).join("[REDACTED]");
    }
    return redactSensitiveText(scrubbed);
}

function sliceAuthority(afterScheme: string): string {
    let endIndex: number = afterScheme.length;
    for (let i: number = 0; i < afterScheme.length; i += 1) {
        const ch: string = afterScheme.charAt(i);
        if (ch === "/" || ch === "?" || ch === "#") {
            endIndex = i;
            break;
        }
    }
    return afterScheme.slice(0, endIndex);
}

function validateLoginFlowUrl(
    raw: unknown,
    expectedOrigin: string,
    allowQuery: boolean
): string | null {
    if (
        typeof raw !== "string" ||
        raw.length === 0 ||
        raw.length > MAX_LOGIN_FLOW_URL_LENGTH ||
        util.hasControlChars(raw) ||
        raw.includes("\\") ||
        WHITESPACE_CHAR_REGEX.test(raw) ||
        !HTTP_OR_HTTPS_PROTOCOL_REGEX.test(raw)
    ) {
        return null;
    }
    if (raw.includes("#") || (!allowQuery && raw.includes("?"))) {
        return null;
    }
    if (hasEmbeddedUrlCredentials(raw)) {
        return null;
    }
    const schemeSepIndex: number = raw.indexOf("://");
    if (schemeSepIndex === -1) {
        return null;
    }
    const authority: string = sliceAuthority(raw.slice(schemeSepIndex + 3));
    if (authority === "" || authority.includes("@")) {
        return null;
    }
    let parsed: URL | null = null;
    try {
        parsed = new URL(raw);
    } catch {
        return null;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return null;
    }
    if (parsed.username !== "" || parsed.password !== "") {
        return null;
    }
    if (parsed.hash !== "" || (!allowQuery && parsed.search !== "")) {
        return null;
    }
    if (parsed.origin.toLowerCase() !== expectedOrigin.toLowerCase()) {
        return null;
    }
    return raw;
}
