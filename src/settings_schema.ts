import type {
    ConflictStrategy,
    SyncDirection,
    VaultDavSettings,
    WebDavTargetId
} from "./types";
import { util } from "./utilities";
import {
    DEFAULT_CONCURRENCY,
    DEFAULT_REQUEST_TIMEOUT_SECONDS,
    MAX_CONCURRENCY,
    MAX_REQUEST_TIMEOUT_SECONDS,
    MIN_CONCURRENCY,
    MIN_REQUEST_TIMEOUT_SECONDS
} from "./webdav/http";
import {
    DEFAULT_WEBDAV_TARGET_ID,
    getWebDavTarget,
    sanitizeWebDavTargetId
} from "./webdav/targets/registry";
import type { WebDavTarget } from "./webdav/targets/types";
import { MAX_CHUNKING_THRESHOLD_MB, MAX_CHUNK_SIZE_MB } from "./webdav/transfers";

export {
    DEFAULT_CONCURRENCY,
    DEFAULT_REQUEST_TIMEOUT_SECONDS,
    MAX_CHUNKING_THRESHOLD_MB,
    MAX_CHUNK_SIZE_MB,
    MAX_CONCURRENCY,
    MAX_REQUEST_TIMEOUT_SECONDS,
    MIN_CONCURRENCY,
    MIN_REQUEST_TIMEOUT_SECONDS
};

export interface WebDavUrlPreview {
    isError: boolean;
    isReady: boolean;
    text: string;
}

export const DEFAULT_APP_PASSWORD_SECRET_ID: string = "vaultdav-app-password";
export const DEFAULT_SETTINGS: Readonly<VaultDavSettings> =
    Object.freeze<VaultDavSettings>({
        appPasswordSecret: "",
        chunkSizeMB: 10,
        chunkingThresholdMB: 90,
        conflictStrategy: "keep_both",
        debugLogging: false,
        enableRealtimeSync: false,
        ignorePatterns: "",
        massDeleteFileThreshold: 50,
        massDeletePercentThreshold: 10,
        maxConcurrency: DEFAULT_CONCURRENCY,
        maxFileSizeMB: 0,
        pauseAutoSyncOnLowBattery: false,
        realtimeDebounceSeconds: 5,
        remoteBaseDir: "",
        requestTimeoutSeconds: DEFAULT_REQUEST_TIMEOUT_SECONDS,
        resumeSyncCooldownSeconds: 60,
        serverTarget: DEFAULT_WEBDAV_TARGET_ID,
        startupSyncDelaySeconds: 5,
        syncConfigAppearance: false,
        syncConfigCoreSettings: false,
        syncConfigPluginList: false,
        syncDirection: "bidirectional",
        syncInterval: 0,
        syncLogRetentionDays: 30,
        syncOnReconnect: false,
        syncOnResume: false,
        syncOnStartup: false,
        syncOnlyOnWifi: false,
        url: "",
        username: ""
    });
export const MAX_APP_PASSWORD_LENGTH: number = 4096;
export const MAX_MASS_DELETE_FILE_THRESHOLD: number = 10000;
export const MAX_MASS_DELETE_PERCENT_THRESHOLD: number = 100;
export const MAX_REALTIME_DEBOUNCE_SECONDS: number = 300;
export const MAX_RESUME_SYNC_COOLDOWN_SECONDS: number = 3600;
export const MAX_SECRET_ID_LENGTH: number = 64;
export const MAX_SERVER_URL_LENGTH: number = 2048;
export const MAX_STARTUP_SYNC_DELAY_SECONDS: number = 300;
export const MAX_SYNC_INTERVAL_MINUTES: number = 10080;
export const MAX_SYNC_LOG_RETENTION_DAYS: number = 365;
export const MAX_USERNAME_LENGTH: number = 256;
export const MAX_USER_FILE_SIZE_MB: number = 1024;
export const MIN_REALTIME_DEBOUNCE_SECONDS: number = 1;
export const MIN_RESUME_SYNC_COOLDOWN_SECONDS: number = 15;
export const MIN_STARTUP_SYNC_DELAY_SECONDS: number = 0;
export const MIN_SYNC_LOG_RETENTION_DAYS: number = 1;

const BARE_URL_USERINFO_REGEX: RegExp = /^[^/?#]*@/;
const HIGH_SURROGATE_MAX: number = 0xdbff;
const HIGH_SURROGATE_MIN: number = 0xd800;
const HTTP_URL_USERINFO_REGEX: RegExp = /^(https?:\/\/)[^/\s?#\\]+@/i;
const LOW_SURROGATE_MAX: number = 0xdfff;
const LOW_SURROGATE_MIN: number = 0xdc00;
const QUERY_OR_HASH_REGEX: RegExp = /[?#]/;
const SECRET_ID_REGEX: RegExp = /^[a-z0-9-]+$/;
const URL_USERINFO_REGEX: RegExp = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*@/i;

function clampIntSetting(
    value: unknown,
    min: number,
    max: number,
    fallback: number
): number {
    if (typeof value === "number" && Number.isFinite(value) && value >= min) {
        return Math.min(max, Math.floor(value));
    }
    return fallback;
}

export function hasEmbeddedUrlCredentials(value: string): boolean {
    const trimmed: string = value.trim();
    return (
        URL_USERINFO_REGEX.test(trimmed) ||
        BARE_URL_USERINFO_REGEX.test(trimmed)
    );
}

export function hasServerUrlQueryOrHash(value: string): boolean {
    return QUERY_OR_HASH_REGEX.test(value);
}

function isHighSurrogate(code: number): boolean {
    return code >= HIGH_SURROGATE_MIN && code <= HIGH_SURROGATE_MAX;
}

function isLowSurrogate(code: number): boolean {
    return code >= LOW_SURROGATE_MIN && code <= LOW_SURROGATE_MAX;
}

function readOwnProperty(
    record: Record<string, unknown>,
    key: string
): unknown {
    return Object.hasOwn(record, key) ? record[key] : undefined;
}

export function resolveRemoteBaseDir(
    remoteBaseDir: string,
    vaultName: string,
    configDir: string
): string {
    const normalizedRemoteBaseDir: string = sanitizeRemoteBaseDir(
        remoteBaseDir,
        configDir
    );
    if (normalizedRemoteBaseDir !== "") {
        return normalizedRemoteBaseDir;
    }
    const normalizedVaultName: string = sanitizeRemoteBaseDir(
        vaultName,
        configDir
    );
    return normalizedVaultName !== "" ? normalizedVaultName : "VaultDAV";
}

export function resolveWebDavUrlPreview(
    rawUrl: string,
    rawUsername: string,
    rawRemoteBaseDir: string,
    vaultName: string,
    configDir: string,
    targetId: WebDavTargetId = DEFAULT_WEBDAV_TARGET_ID
): WebDavUrlPreview {
    const target: WebDavTarget = getWebDavTarget(targetId);
    const requiresUsername: boolean = target.capabilities.requiresUsernameInUrl;
    const trimmedUrl: string = rawUrl.trim();
    if (trimmedUrl === "") {
        return {
            isError: false,
            isReady: false,
            text: requiresUsername
                ? "Enter server URL and username to preview the WebDAV URL."
                : "Enter server URL to preview the WebDAV URL."
        };
    }
    if (
        trimmedUrl.length > MAX_SERVER_URL_LENGTH ||
        util.hasControlChars(rawUrl)
    ) {
        return {
            isError: true,
            isReady: false,
            text: "Enter a valid server URL (http:// or https://)."
        };
    }
    const strippedUrl: string = trimmedUrl.replace(
        HTTP_URL_USERINFO_REGEX,
        "$1"
    );
    let normalizedUrl: string = "";
    try {
        normalizedUrl = util.normalizeServerUrl(
            strippedUrl,
            `${target.displayName} server`
        );
        if (normalizedUrl.length > MAX_SERVER_URL_LENGTH) {
            return {
                isError: true,
                isReady: false,
                text: "Enter a valid server URL (http:// or https://)."
            };
        }
        util.assertSafeRawServerPathname(
            normalizedUrl,
            `${target.displayName} server`
        );
    } catch (err: unknown) {
        const message: string = err instanceof Error ? err.message : "";
        if (message.includes("HTTP or HTTPS")) {
            return {
                isError: true,
                isReady: false,
                text: "Server URL must use http:// or https://."
            };
        }
        if (message.includes("query or hash")) {
            return {
                isError: true,
                isReady: false,
                text: "Server URL must not contain query or hash parameters."
            };
        }
        return {
            isError: true,
            isReady: false,
            text: "Enter a valid server URL (http:// or https://)."
        };
    }

    let safeUsername: string = "";
    if (requiresUsername) {
        const trimmedUsername: string = rawUsername.trim();
        if (trimmedUsername === "") {
            return {
                isError: false,
                isReady: false,
                text: "Enter username to preview the WebDAV URL."
            };
        }
        safeUsername = sanitizeUsername(rawUsername);
        if (safeUsername === "") {
            return {
                isError: true,
                isReady: false,
                text: "Username must not contain colons, slashes, or control characters."
            };
        }
    }

    const trimmedRemoteBaseDir: string = rawRemoteBaseDir.trim();
    const sanitizedRemoteBaseDir: string = sanitizeRemoteBaseDir(
        rawRemoteBaseDir,
        configDir
    );
    if (
        trimmedRemoteBaseDir !== "" &&
        trimmedRemoteBaseDir !== "/" &&
        sanitizedRemoteBaseDir === ""
    ) {
        return {
            isError: true,
            isReady: false,
            text: "Remote base directory cannot use excluded or invalid paths."
        };
    }

    const effectiveBaseDir: string = resolveRemoteBaseDir(
        sanitizedRemoteBaseDir,
        vaultName,
        configDir
    );
    try {
        const baseUrl: string = target.resolveEndpoint({
            remoteBaseDir: effectiveBaseDir,
            url: normalizedUrl,
            username: safeUsername
        }).baseUrl;
        return {
            isError: false,
            isReady: true,
            text: baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`
        };
    } catch (err: unknown) {
        const message: string = err instanceof Error ? err.message : "";
        if (message.toLowerCase().includes("username")) {
            return {
                isError: true,
                isReady: false,
                text: "Enter a valid Nextcloud username."
            };
        }
        return {
            isError: true,
            isReady: false,
            text: "Enter a valid server URL (http:// or https://)."
        };
    }
}

export function sanitizeAppPassword(value: string): string {
    if (util.hasControlChars(value)) {
        return "";
    }
    const trimmed: string = value.trim();
    if (trimmed === "" || trimmed.length > MAX_APP_PASSWORD_LENGTH) {
        return "";
    }
    return trimmed;
}

function sanitizeBoolean(value: unknown): boolean {
    return value === true;
}

export function sanitizeChunkingThresholdMB(value: unknown): number {
    return clampIntSetting(
        value,
        1,
        MAX_CHUNKING_THRESHOLD_MB,
        DEFAULT_SETTINGS.chunkingThresholdMB
    );
}

export function sanitizeChunkSizeMB(value: unknown): number {
    return clampIntSetting(
        value,
        1,
        MAX_CHUNK_SIZE_MB,
        DEFAULT_SETTINGS.chunkSizeMB
    );
}

export function sanitizeConflictStrategy(value: unknown): ConflictStrategy {
    if (
        value === "interactive" ||
        value === "keep_both" ||
        value === "newest_wins"
    ) {
        return value;
    }
    return DEFAULT_SETTINGS.conflictStrategy;
}

export function sanitizeDebugLogging(value: unknown): boolean {
    return sanitizeBoolean(value);
}

export function sanitizeEnableRealtimeSync(value: unknown): boolean {
    return sanitizeBoolean(value);
}

export function sanitizeIgnorePatterns(value: unknown): string {
    if (typeof value !== "string") {
        return DEFAULT_SETTINGS.ignorePatterns;
    }
    const maxLen: number = util.MAX_IGNORE_FILE_BYTES;
    const parts: string[] = [];
    let outLen: number = 0;
    let runStart: number = 0;
    let index: number = 0;
    while (index < value.length && outLen < maxLen) {
        const code: number = value.charCodeAt(index);
        if (isHighSurrogate(code)) {
            const isPair: boolean =
                index + 1 < value.length &&
                isLowSurrogate(value.charCodeAt(index + 1));
            if (isPair && outLen + 2 > maxLen) {
                break;
            }
            if (!isPair && outLen + 1 >= maxLen) {
                break;
            }
            const step: number = isPair ? 2 : 1;
            outLen += step;
            index += step;
            continue;
        }
        if (code === 0x09 || code === 0x0a || (code > 0x1f && code !== 0x7f)) {
            outLen += 1;
            index += 1;
            continue;
        }
        if (index > runStart) {
            parts.push(value.slice(runStart, index));
        }
        if (code === 0x0d) {
            if (
                index + 1 < value.length &&
                value.charCodeAt(index + 1) === 0x0a
            ) {
                index += 1;
            }
            parts.push("\n");
            outLen += 1;
        }
        index += 1;
        runStart = index;
    }
    if (index > runStart) {
        if (parts.length === 0) {
            return value.slice(runStart, index);
        }
        parts.push(value.slice(runStart, index));
    }
    return parts.join("");
}

export function sanitizeMassDeleteFileThreshold(value: unknown): number {
    return clampIntSetting(
        value,
        0,
        MAX_MASS_DELETE_FILE_THRESHOLD,
        DEFAULT_SETTINGS.massDeleteFileThreshold
    );
}

export function sanitizeMassDeletePercentThreshold(value: unknown): number {
    return clampIntSetting(
        value,
        0,
        MAX_MASS_DELETE_PERCENT_THRESHOLD,
        DEFAULT_SETTINGS.massDeletePercentThreshold
    );
}

export function sanitizeMaxConcurrency(value: unknown): number {
    return clampIntSetting(
        value,
        MIN_CONCURRENCY,
        MAX_CONCURRENCY,
        DEFAULT_SETTINGS.maxConcurrency
    );
}

export function sanitizeMaxFileSizeMB(value: unknown): number {
    return clampIntSetting(
        value,
        0,
        MAX_USER_FILE_SIZE_MB,
        DEFAULT_SETTINGS.maxFileSizeMB
    );
}

export function sanitizePauseAutoSyncOnLowBattery(value: unknown): boolean {
    return sanitizeBoolean(value);
}

export function sanitizeRealtimeDebounceSeconds(value: unknown): number {
    return clampIntSetting(
        value,
        MIN_REALTIME_DEBOUNCE_SECONDS,
        MAX_REALTIME_DEBOUNCE_SECONDS,
        DEFAULT_SETTINGS.realtimeDebounceSeconds
    );
}

export function sanitizeRemoteBaseDir(value: string, configDir: string): string {
    const normalized: string = util.normalizeVaultPath(value);
    return normalized !== "" && util.isExcludedPath(normalized, configDir)
        ? ""
        : normalized;
}

export function sanitizeRequestTimeoutSeconds(value: unknown): number {
    return clampIntSetting(
        value,
        MIN_REQUEST_TIMEOUT_SECONDS,
        MAX_REQUEST_TIMEOUT_SECONDS,
        DEFAULT_SETTINGS.requestTimeoutSeconds
    );
}

export function sanitizeResumeSyncCooldownSeconds(value: unknown): number {
    return clampIntSetting(
        value,
        MIN_RESUME_SYNC_COOLDOWN_SECONDS,
        MAX_RESUME_SYNC_COOLDOWN_SECONDS,
        DEFAULT_SETTINGS.resumeSyncCooldownSeconds
    );
}

export function sanitizeSecretId(value: unknown): string {
    if (typeof value !== "string" || util.hasControlChars(value)) {
        return "";
    }
    const trimmed: string = value.trim();
    if (
        trimmed === "" ||
        trimmed.length > MAX_SECRET_ID_LENGTH ||
        !SECRET_ID_REGEX.test(trimmed)
    ) {
        return "";
    }
    return trimmed;
}

export function sanitizeServerTarget(value: unknown): WebDavTargetId {
    return sanitizeWebDavTargetId(value);
}

export function sanitizeServerUrl(value: string): string {
    if (util.hasControlChars(value)) {
        return "";
    }
    const trimmed: string = value.trim();
    if (trimmed === "" || trimmed.length > MAX_SERVER_URL_LENGTH) {
        return "";
    }
    const stripped: string = trimmed.replace(HTTP_URL_USERINFO_REGEX, "$1");
    try {
        const normalized: string = util.normalizeServerUrl(stripped);
        if (normalized.length > MAX_SERVER_URL_LENGTH) {
            return "";
        }
        util.assertSafeRawServerPathname(normalized);
        return normalized;
    } catch {
        return "";
    }
}

export function sanitizeSettings(
    raw: unknown,
    configDir: string
): VaultDavSettings {
    const record: Record<string, unknown> =
        typeof raw === "object" && raw !== null
            ? (raw as Record<string, unknown>)
            : {};
    const rawRemoteBaseDir: unknown = readOwnProperty(record, "remoteBaseDir");
    const rawUrl: unknown = readOwnProperty(record, "url");
    const rawUsername: unknown = readOwnProperty(record, "username");
    return {
        appPasswordSecret: sanitizeSecretId(
            readOwnProperty(record, "appPasswordSecret")
        ),
        chunkSizeMB: sanitizeChunkSizeMB(readOwnProperty(record, "chunkSizeMB")),
        chunkingThresholdMB: sanitizeChunkingThresholdMB(
            readOwnProperty(record, "chunkingThresholdMB")
        ),
        conflictStrategy: sanitizeConflictStrategy(
            readOwnProperty(record, "conflictStrategy")
        ),
        debugLogging: sanitizeDebugLogging(
            readOwnProperty(record, "debugLogging")
        ),
        enableRealtimeSync: sanitizeEnableRealtimeSync(
            readOwnProperty(record, "enableRealtimeSync")
        ),
        ignorePatterns: sanitizeIgnorePatterns(
            readOwnProperty(record, "ignorePatterns")
        ),
        massDeleteFileThreshold: sanitizeMassDeleteFileThreshold(
            readOwnProperty(record, "massDeleteFileThreshold")
        ),
        massDeletePercentThreshold: sanitizeMassDeletePercentThreshold(
            readOwnProperty(record, "massDeletePercentThreshold")
        ),
        maxConcurrency: sanitizeMaxConcurrency(
            readOwnProperty(record, "maxConcurrency")
        ),
        maxFileSizeMB: sanitizeMaxFileSizeMB(
            readOwnProperty(record, "maxFileSizeMB")
        ),
        pauseAutoSyncOnLowBattery: sanitizePauseAutoSyncOnLowBattery(
            readOwnProperty(record, "pauseAutoSyncOnLowBattery")
        ),
        realtimeDebounceSeconds: sanitizeRealtimeDebounceSeconds(
            readOwnProperty(record, "realtimeDebounceSeconds")
        ),
        remoteBaseDir:
            typeof rawRemoteBaseDir === "string"
                ? sanitizeRemoteBaseDir(rawRemoteBaseDir, configDir)
                : DEFAULT_SETTINGS.remoteBaseDir,
        requestTimeoutSeconds: sanitizeRequestTimeoutSeconds(
            readOwnProperty(record, "requestTimeoutSeconds")
        ),
        resumeSyncCooldownSeconds: sanitizeResumeSyncCooldownSeconds(
            readOwnProperty(record, "resumeSyncCooldownSeconds")
        ),
        serverTarget: sanitizeServerTarget(
            readOwnProperty(record, "serverTarget")
        ),
        startupSyncDelaySeconds: sanitizeStartupSyncDelaySeconds(
            readOwnProperty(record, "startupSyncDelaySeconds")
        ),
        syncConfigAppearance: sanitizeSyncConfigAppearance(
            readOwnProperty(record, "syncConfigAppearance")
        ),
        syncConfigCoreSettings: sanitizeSyncConfigCoreSettings(
            readOwnProperty(record, "syncConfigCoreSettings")
        ),
        syncConfigPluginList: sanitizeSyncConfigPluginList(
            readOwnProperty(record, "syncConfigPluginList")
        ),
        syncDirection: sanitizeSyncDirection(
            readOwnProperty(record, "syncDirection")
        ),
        syncInterval: sanitizeSyncInterval(
            readOwnProperty(record, "syncInterval")
        ),
        syncLogRetentionDays: sanitizeSyncLogRetentionDays(
            readOwnProperty(record, "syncLogRetentionDays")
        ),
        syncOnReconnect: sanitizeSyncOnReconnect(
            readOwnProperty(record, "syncOnReconnect")
        ),
        syncOnResume: sanitizeSyncOnResume(
            readOwnProperty(record, "syncOnResume")
        ),
        syncOnStartup: sanitizeSyncOnStartup(
            readOwnProperty(record, "syncOnStartup")
        ),
        syncOnlyOnWifi: sanitizeSyncOnlyOnWifi(
            readOwnProperty(record, "syncOnlyOnWifi")
        ),
        url:
            typeof rawUrl === "string" && rawUrl !== ""
                ? sanitizeServerUrl(rawUrl)
                : DEFAULT_SETTINGS.url,
        username:
            typeof rawUsername === "string"
                ? sanitizeUsername(rawUsername)
                : DEFAULT_SETTINGS.username
    };
}

export function sanitizeStartupSyncDelaySeconds(value: unknown): number {
    return clampIntSetting(
        value,
        MIN_STARTUP_SYNC_DELAY_SECONDS,
        MAX_STARTUP_SYNC_DELAY_SECONDS,
        DEFAULT_SETTINGS.startupSyncDelaySeconds
    );
}

export function sanitizeSyncConfigAppearance(value: unknown): boolean {
    return sanitizeBoolean(value);
}

export function sanitizeSyncConfigCoreSettings(value: unknown): boolean {
    return sanitizeBoolean(value);
}

export function sanitizeSyncConfigPluginList(value: unknown): boolean {
    return sanitizeBoolean(value);
}

export function sanitizeSyncDirection(value: unknown): SyncDirection {
    if (
        value === "bidirectional" ||
        value === "download_only" ||
        value === "upload_only"
    ) {
        return value;
    }
    return DEFAULT_SETTINGS.syncDirection;
}

export function sanitizeSyncInterval(value: unknown): number {
    return clampIntSetting(
        value,
        0,
        MAX_SYNC_INTERVAL_MINUTES,
        DEFAULT_SETTINGS.syncInterval
    );
}

export function sanitizeSyncLogRetentionDays(value: unknown): number {
    return clampIntSetting(
        value,
        MIN_SYNC_LOG_RETENTION_DAYS,
        MAX_SYNC_LOG_RETENTION_DAYS,
        DEFAULT_SETTINGS.syncLogRetentionDays
    );
}

export function sanitizeSyncOnlyOnWifi(value: unknown): boolean {
    return sanitizeBoolean(value);
}

export function sanitizeSyncOnReconnect(value: unknown): boolean {
    return sanitizeBoolean(value);
}

export function sanitizeSyncOnResume(value: unknown): boolean {
    return sanitizeBoolean(value);
}

export function sanitizeSyncOnStartup(value: unknown): boolean {
    return sanitizeBoolean(value);
}

export function sanitizeUsername(value: string): string {
    const normalized: string | null = util.normalizeUsername(value);
    if (normalized === null || normalized.length > MAX_USERNAME_LENGTH) {
        return "";
    }
    return normalized;
}

export function validateIntegerRange(
    value: unknown,
    min: number,
    max: number
): string | undefined {
    let parsed: number = Number.NaN;
    if (typeof value === "number") {
        parsed = value;
    } else if (typeof value === "string") {
        const trimmed: string = value.trim();
        parsed = trimmed === "" ? Number.NaN : Number(trimmed);
    }
    if (
        !Number.isFinite(parsed) ||
        !Number.isSafeInteger(parsed) ||
        parsed < min ||
        parsed > max
    ) {
        return `Enter a whole number between ${min} and ${max}.`;
    }
    return undefined;
}
