import { isSyncCancelledError, SyncCancelledError } from "./types";
import {
    checkAutoSyncEligibility,
    checkAutoSyncEligibilitySync,
    LOW_BATTERY_THRESHOLD,
    MAX_BATTERY_PROBE_TIMEOUT_MS
} from "./util/eligibility";
import {
    buildIgnorePatternForPath,
    compileIgnorePatterns,
    computeIgnoreRulesSignature,
    DEFAULT_CONFIG_SYNC_OPTIONS,
    hasEnabledConfigSync,
    isConfigDirProtectedRootPath,
    isExcludedNormalizedPath,
    isExcludedPath,
    isRawPathExcluded,
    MAX_IGNORE_COMPILE_WARNINGS,
    MAX_IGNORE_FILE_BYTES,
    MAX_IGNORE_PATTERN_LENGTH,
    MAX_IGNORE_PATTERNS,
    sanitizeConfigSyncOptions,
    VAULTDAV_IGNORE_FILE_PATH
} from "./util/ignore";
import {
    countNormalizedPathDepth,
    createSkippedPathWarningTracker,
    formatSkippedPathForLog,
    getFolderLevels,
    getNormalizedFolderLevels,
    getParentPath,
    getParentPathNormalized,
    getPathDepth,
    getPluginDataFilePath,
    getSyncHistoryFilePath,
    getSyncStateFilePath,
    hasControlChars,
    isExplicitRootPath,
    MAX_SKIPPED_PATH_DISPLAY_LENGTH,
    MAX_SKIPPED_PATH_WARNINGS,
    MAX_WALK_DEPTH,
    MAX_WALK_ITEMS,
    normalizeVaultPath,
    parseConflictCopyPath,
    PLUGIN_DATA_RELATIVE_PATH,
    SYNC_HISTORY_RELATIVE_PATH,
    SYNC_STATE_RELATIVE_PATH
} from "./util/paths";
import {
    createPrefixWebDavScope,
    createWebDavScope,
    decodeWebDavHref,
    decodeWebDavHrefWithScope,
    inspectInvalidWebDavHref,
    inspectInvalidWebDavHrefWithScope,
    type NextcloudWebDavScope,
    type ParsedWebDavScope,
    type PrefixWebDavScope
} from "./util/webdav_href";
import {
    assertSafeRawServerPathname,
    buildNextcloudWebDavBaseUrl,
    buildStandardWebDavBaseUrl,
    encodeBasicAuth,
    encodeWebDavPath,
    normalizeEtag,
    normalizeServerUrl,
    normalizeUsername
} from "./util/webdav_url";

export {
    assertSafeRawServerPathname,
    buildIgnorePatternForPath,
    buildNextcloudWebDavBaseUrl,
    buildStandardWebDavBaseUrl,
    checkAutoSyncEligibility,
    checkAutoSyncEligibilitySync,
    compileIgnorePatterns,
    computeIgnoreRulesSignature,
    countNormalizedPathDepth,
    createPrefixWebDavScope,
    createSkippedPathWarningTracker,
    createWebDavScope,
    decodeWebDavHref,
    decodeWebDavHrefWithScope,
    DEFAULT_CONFIG_SYNC_OPTIONS,
    encodeBasicAuth,
    encodeWebDavPath,
    formatSkippedPathForLog,
    getFolderLevels,
    getNormalizedFolderLevels,
    getParentPath,
    getParentPathNormalized,
    getPathDepth,
    getPluginDataFilePath,
    getSyncHistoryFilePath,
    getSyncStateFilePath,
    hasControlChars,
    hasEnabledConfigSync,
    inspectInvalidWebDavHref,
    inspectInvalidWebDavHrefWithScope,
    isConfigDirProtectedRootPath,
    isExcludedNormalizedPath,
    isExcludedPath,
    isExplicitRootPath,
    isRawPathExcluded,
    LOW_BATTERY_THRESHOLD,
    MAX_BATTERY_PROBE_TIMEOUT_MS,
    MAX_IGNORE_COMPILE_WARNINGS,
    MAX_IGNORE_FILE_BYTES,
    MAX_IGNORE_PATTERN_LENGTH,
    MAX_IGNORE_PATTERNS,
    MAX_SKIPPED_PATH_DISPLAY_LENGTH,
    MAX_SKIPPED_PATH_WARNINGS,
    MAX_WALK_DEPTH,
    MAX_WALK_ITEMS,
    type NextcloudWebDavScope,
    normalizeEtag,
    normalizeServerUrl,
    normalizeUsername,
    normalizeVaultPath,
    parseConflictCopyPath,
    type ParsedWebDavScope,
    PLUGIN_DATA_RELATIVE_PATH,
    type PrefixWebDavScope,
    sanitizeConfigSyncOptions,
    SYNC_HISTORY_RELATIVE_PATH,
    SYNC_STATE_RELATIVE_PATH,
    VAULTDAV_IGNORE_FILE_PATH
};

export const MAX_FILE_SIZE_BYTES: number = 50 * 1024 * 1024;
export const MAX_REMOTE_FILE_ID_LENGTH: number = 64;

const MAX_CONFLICT_TIMESTAMP_MS: number = 253_402_300_799_999;
const MAX_DATE_TIMESTAMP_MS: number = 8_640_000_000_000_000;
const MAX_SAFE_TIMEOUT_MS: number = 2_147_483_647;
const SAFE_FILE_ID_REGEX: RegExp = /^[A-Za-z0-9_-]{1,64}$/;

export function areArrayBuffersEqual(a: ArrayBuffer, b: ArrayBuffer): boolean {
    if (a === b) {
        return true;
    }
    const len: number = a.byteLength;
    if (len !== b.byteLength) {
        return false;
    }
    const wordCount: number = len >>> 2;
    if (wordCount > 0) {
        const wordsA: Uint32Array = new Uint32Array(a, 0, wordCount);
        const wordsB: Uint32Array = new Uint32Array(b, 0, wordCount);
        for (let i: number = 0; i < wordCount; i += 1) {
            if (wordsA[i] !== wordsB[i]) {
                return false;
            }
        }
    }
    const tailOffset: number = wordCount << 2;
    if (tailOffset < len) {
        const bytesA: Uint8Array = new Uint8Array(a);
        const bytesB: Uint8Array = new Uint8Array(b);
        for (let i: number = tailOffset; i < len; i += 1) {
            if (bytesA[i] !== bytesB[i]) {
                return false;
            }
        }
    }
    return true;
}

export function delay(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted === true) {
        return Promise.reject(new SyncCancelledError());
    }
    const safeMs: number =
        Number.isFinite(ms) && ms > 0
            ? Math.min(MAX_SAFE_TIMEOUT_MS, Math.floor(ms))
            : 0;
    return new Promise<void>(
        (resolve: () => void, reject: (reason?: unknown) => void) => {
            let settled: boolean = false;
            let timerId: number = 0;
            const onAbort = (): void => {
                if (settled) {
                    return;
                }
                settled = true;
                window.clearTimeout(timerId);
                signal?.removeEventListener("abort", onAbort);
                reject(new SyncCancelledError());
            };
            timerId = window.setTimeout((): void => {
                if (settled) {
                    return;
                }
                settled = true;
                signal?.removeEventListener("abort", onAbort);
                resolve();
            }, safeMs);
            if (!settled && signal !== undefined) {
                if (signal.aborted) {
                    onAbort();
                } else {
                    signal.addEventListener("abort", onAbort, { once: true });
                }
            }
        }
    );
}

export function formatByteSize(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) {
        return "0 B";
    }
    const kb: number = 1024;
    const mb: number = kb * 1024;
    const gb: number = mb * 1024;
    if (bytes < kb) {
        return `${Math.floor(bytes)} B`;
    }
    const kbValue: number = bytes / kb;
    if (bytes < mb && Number(kbValue.toFixed(1)) < 1024) {
        return `${kbValue.toFixed(1)} KB`;
    }
    const mbValue: number = bytes / mb;
    if (bytes < gb && Number(mbValue.toFixed(1)) < 1024) {
        return `${mbValue.toFixed(1)} MB`;
    }
    return `${(bytes / gb).toFixed(2)} GB`;
}

export function getConflictPath(
    path: string,
    timestamp: number,
    existingPaths?: ReadonlySet<string>,
    existingLowerPaths?: ReadonlySet<string>
): string {
    const normalized: string = normalizeVaultPath(path);
    if (normalized === "") {
        throw new Error(
            "Conflict path cannot be generated for an empty or invalid path"
        );
    }
    const parent: string = getParentPathNormalized(normalized);
    const lastSlash: number = normalized.lastIndexOf("/");
    const fileName: string =
        lastSlash === -1 ? normalized : normalized.slice(lastSlash + 1);

    const safeTimestamp: number =
        Number.isFinite(timestamp) &&
        timestamp > 0 &&
        timestamp <= MAX_CONFLICT_TIMESTAMP_MS
            ? Math.floor(timestamp)
            : 0;
    const rawDate: Date = new Date(safeTimestamp);
    const date: Date = Number.isFinite(rawDate.getTime())
        ? rawDate
        : new Date(0);
    const yyyy: string = String(date.getUTCFullYear()).padStart(4, "0");
    const mm: string = String(date.getUTCMonth() + 1).padStart(2, "0");
    const dd: string = String(date.getUTCDate()).padStart(2, "0");
    const hh: string = String(date.getUTCHours()).padStart(2, "0");
    const min: string = String(date.getUTCMinutes()).padStart(2, "0");
    const ss: string = String(date.getUTCSeconds()).padStart(2, "0");
    const stamp: string = `${yyyy}${mm}${dd}-${hh}${min}${ss}`;

    const lastDotIndex: number = fileName.lastIndexOf(".");
    let stem: string = fileName;
    let ext: string = "";
    if (lastDotIndex > 0 && lastDotIndex < fileName.length - 1) {
        stem = fileName.slice(0, lastDotIndex);
        ext = fileName.slice(lastDotIndex);
    }

    const maxAttempts: number =
        (existingLowerPaths?.size ?? existingPaths?.size ?? 0) + 1;
    let fallbackLowerSet: Set<string> | null = null;
    for (let counter: number = 1; counter <= maxAttempts; counter += 1) {
        const suffix: string =
            counter === 1 ? `conflict-${stamp}` : `conflict-${stamp}-${counter}`;
        const candidateName: string = `${stem}.${suffix}${ext}`;
        const candidatePath: string =
            parent === "" ? candidateName : `${parent}/${candidateName}`;
        let hasCollision: boolean = false;
        if (existingLowerPaths !== undefined) {
            hasCollision = existingLowerPaths.has(candidatePath.toLowerCase());
        } else if (existingPaths !== undefined) {
            if (existingPaths.has(candidatePath)) {
                hasCollision = true;
            } else {
                const lowerCandidate: string = candidatePath.toLowerCase();
                if (fallbackLowerSet === null && counter > 1) {
                    fallbackLowerSet = new Set<string>();
                    for (const existing of existingPaths) {
                        fallbackLowerSet.add(existing.toLowerCase());
                    }
                }
                if (fallbackLowerSet !== null) {
                    hasCollision = fallbackLowerSet.has(lowerCandidate);
                } else {
                    for (const existing of existingPaths) {
                        if (existing.toLowerCase() === lowerCandidate) {
                            hasCollision = true;
                            break;
                        }
                    }
                }
            }
        }
        if (!hasCollision) {
            return candidatePath;
        }
    }
    const fallbackName: string = `${stem}.conflict-${stamp}-${maxAttempts + 1}${ext}`;
    return parent === "" ? fallbackName : `${parent}/${fallbackName}`;
}

export function normalizeRemoteFileId(value: unknown): string | undefined {
    if (typeof value !== "string") {
        return undefined;
    }
    const trimmed: string = value.trim();
    if (
        trimmed.length === 0 ||
        trimmed.length > MAX_REMOTE_FILE_ID_LENGTH ||
        hasControlChars(trimmed) ||
        !SAFE_FILE_ID_REGEX.test(trimmed)
    ) {
        return undefined;
    }
    return trimmed;
}

export async function runConcurrent<T>(
    tasks: ReadonlyArray<() => Promise<T>>,
    concurrency: number = 4,
    signal?: AbortSignal
): Promise<T[]> {
    throwIfAborted(signal);
    const rawConcurrency: number = Number.isFinite(concurrency)
        ? Math.floor(concurrency)
        : 4;
    const safeConcurrency: number = Math.max(1, Math.min(5, rawConcurrency));
    const results: T[] = new Array<T>(tasks.length);
    let aborted: boolean = false;
    const errorState: {
        cancelledError: SyncCancelledError | null;
        firstError: unknown;
        hasError: boolean;
    } = {
        cancelledError: null,
        firstError: undefined,
        hasError: false
    };
    let nextIndex: number = 0;

    const worker = async (): Promise<void> => {
        while (
            !aborted &&
            !(signal?.aborted ?? false) &&
            nextIndex < tasks.length
        ) {
            const currentIndex: number = nextIndex;
            nextIndex += 1;
            const task: (() => Promise<T>) | undefined = tasks[currentIndex];
            if (task !== undefined) {
                try {
                    results[currentIndex] = await task();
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
                    aborted = true;
                    return;
                }
            }
        }
    };

    const workerCount: number = Math.min(safeConcurrency, tasks.length);
    const workers: Promise<void>[] = [];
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
    return results;
}

export function throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted === true) {
        throw new SyncCancelledError();
    }
}

export function toSecondPrecision(ms: number): number {
    if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_DATE_TIMESTAMP_MS) {
        return 0;
    }
    return Math.floor(ms / 1000) * 1000;
}

export const util = {
    DEFAULT_CONFIG_SYNC_OPTIONS,
    LOW_BATTERY_THRESHOLD,
    MAX_BATTERY_PROBE_TIMEOUT_MS,
    MAX_FILE_SIZE_BYTES,
    MAX_IGNORE_COMPILE_WARNINGS,
    MAX_IGNORE_FILE_BYTES,
    MAX_IGNORE_PATTERN_LENGTH,
    MAX_IGNORE_PATTERNS,
    MAX_REMOTE_FILE_ID_LENGTH,
    MAX_SKIPPED_PATH_DISPLAY_LENGTH,
    MAX_SKIPPED_PATH_WARNINGS,
    MAX_WALK_DEPTH,
    MAX_WALK_ITEMS,
    PLUGIN_DATA_RELATIVE_PATH,
    SYNC_HISTORY_RELATIVE_PATH,
    SYNC_STATE_RELATIVE_PATH,
    VAULTDAV_IGNORE_FILE_PATH,
    areArrayBuffersEqual,
    assertSafeRawServerPathname,
    buildIgnorePatternForPath,
    buildNextcloudWebDavBaseUrl,
    buildStandardWebDavBaseUrl,
    checkAutoSyncEligibility,
    checkAutoSyncEligibilitySync,
    compileIgnorePatterns,
    computeIgnoreRulesSignature,
    countNormalizedPathDepth,
    createPrefixWebDavScope,
    createSkippedPathWarningTracker,
    createWebDavScope,
    decodeWebDavHref,
    decodeWebDavHrefWithScope,
    delay,
    encodeBasicAuth,
    encodeWebDavPath,
    formatByteSize,
    formatSkippedPathForLog,
    getConflictPath,
    getFolderLevels,
    getNormalizedFolderLevels,
    getParentPath,
    getParentPathNormalized,
    getPathDepth,
    getPluginDataFilePath,
    getSyncHistoryFilePath,
    getSyncStateFilePath,
    hasControlChars,
    hasEnabledConfigSync,
    inspectInvalidWebDavHref,
    inspectInvalidWebDavHrefWithScope,
    isConfigDirProtectedRootPath,
    isExcludedNormalizedPath,
    isExcludedPath,
    isExplicitRootPath,
    isRawPathExcluded,
    normalizeEtag,
    normalizeRemoteFileId,
    normalizeServerUrl,
    normalizeUsername,
    normalizeVaultPath,
    parseConflictCopyPath,
    runConcurrent,
    sanitizeConfigSyncOptions,
    throwIfAborted,
    toSecondPrecision
};
