import { log } from "../log";
import {
    DEFAULT_CONCURRENCY,
    DEFAULT_SETTINGS,
    MAX_CHUNKING_THRESHOLD_MB,
    MAX_MASS_DELETE_FILE_THRESHOLD,
    MAX_MASS_DELETE_PERCENT_THRESHOLD,
    MAX_USER_FILE_SIZE_MB,
    sanitizeMaxConcurrency
} from "../settings_schema";
import type {
    CompiledIgnoreRule,
    ConfigSyncOptions,
    LocalItem,
    RemoteItem,
    SyncLogEvent,
    SyncResult,
    SyncStateRecord,
    VaultDavSettings,
    WebDavTargetId
} from "../types";
import { util } from "../utilities";
import {
    DEFAULT_WEBDAV_TARGET_ID,
    sanitizeWebDavTargetId
} from "../webdav/targets/registry";
import type { SyncStateStore } from "./state";

export const FULL_WALK_CADENCE: number = 10;
export const MIN_TRACKED_FILES_FOR_PERCENT_GUARD: number = 10;
export const OVERSIZED_FILE_WARNING_MESSAGE: string =
    "Skipped file exceeding maximum file size limit.";
export const PARALLEL_DOWNLOAD_THRESHOLD_BYTES: number = 5 * 1024 * 1024;
export const STATE_CHECKPOINT_INTERVAL: number = 25;
export const TRANSFER_CONCURRENCY: number = DEFAULT_CONCURRENCY;
export const WALK_STAT_CONCURRENCY: number = 5;

const BYTES_PER_MB: number = 1024 * 1024;
const MAX_SAFE_PERCENT_TRACKED_FILES: number = Math.floor(
    Number.MAX_SAFE_INTEGER / MAX_MASS_DELETE_PERCENT_THRESHOLD
);
const TARGET_DRIFT_WARNING_MESSAGE: string =
    "Remote WebDAV target changed; local sync state was reset to prevent unintended deletions.";
const TRAILING_SLASHES_REGEX: RegExp = /\/+$/;

export class OversizedFileSkipError extends Error {
    public readonly filePath: string;
    public readonly fileSize: number;

    public constructor(filePath: string, fileSize: number) {
        super(OVERSIZED_FILE_WARNING_MESSAGE);
        this.name = "OversizedFileSkipError";
        this.filePath = filePath;
        this.fileSize =
            Number.isFinite(fileSize) && fileSize > 0
                ? Math.floor(fileSize)
                : 0;
        Object.setPrototypeOf(this, new.target.prototype);
    }
}

export function assertWithinMaxFileSize(
    path: string,
    size: number,
    maxFileSizeBytes: number
): void {
    if (exceedsMaxFileSize(size, maxFileSizeBytes)) {
        throw new OversizedFileSkipError(path, size);
    }
}

export function countTrackedFilesInStore(
    stateStore: SyncStateStore,
    configDirLower: string,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
    maxFileSizeBytes: number = 0,
    configSyncOptions?: ConfigSyncOptions
): number {
    const effectiveMaxFileSizeBytes: number =
        Number.isFinite(maxFileSizeBytes) && maxFileSizeBytes > 0
            ? Math.floor(maxFileSizeBytes)
            : 0;
    let count: number = 0;
    stateStore.forEachRecord((record: Readonly<SyncStateRecord>): void => {
        if (
            isCountableTrackedFile(
                record,
                configDirLower,
                customMatchers,
                effectiveMaxFileSizeBytes,
                configSyncOptions
            )
        ) {
            count += 1;
        }
    });
    return count;
}

export function exceedsMassDeletionThresholds(
    totalDeletions: number,
    totalTrackedFiles: number,
    settings: Pick<
        VaultDavSettings,
        "massDeleteFileThreshold" | "massDeletePercentThreshold"
    >
): boolean {
    if (!Number.isFinite(totalDeletions) || totalDeletions <= 0) {
        return false;
    }
    const safeDeletions: number = Math.floor(totalDeletions);
    const safeTrackedFiles: number =
        Number.isFinite(totalTrackedFiles) && totalTrackedFiles > 0
            ? Math.floor(totalTrackedFiles)
            : 0;
    const fileThreshold: number =
        Number.isFinite(settings.massDeleteFileThreshold) &&
        settings.massDeleteFileThreshold >= 0
            ? Math.min(
                  MAX_MASS_DELETE_FILE_THRESHOLD,
                  Math.floor(settings.massDeleteFileThreshold)
              )
            : DEFAULT_SETTINGS.massDeleteFileThreshold;
    const percentThreshold: number =
        Number.isFinite(settings.massDeletePercentThreshold) &&
        settings.massDeletePercentThreshold >= 0
            ? Math.min(
                  MAX_MASS_DELETE_PERCENT_THRESHOLD,
                  Math.floor(settings.massDeletePercentThreshold)
              )
            : DEFAULT_SETTINGS.massDeletePercentThreshold;
    const exceedsFileThreshold: boolean =
        fileThreshold > 0 && safeDeletions >= fileThreshold;
    const deletionPercentage: number =
        safeTrackedFiles > 0 ? (safeDeletions * 100) / safeTrackedFiles : 0;
    const meetsPercentRatio: boolean =
        safeTrackedFiles <= MAX_SAFE_PERCENT_TRACKED_FILES
            ? safeDeletions * 100 >= percentThreshold * safeTrackedFiles
            : deletionPercentage >= percentThreshold;
    const exceedsPercentThreshold: boolean =
        percentThreshold > 0 &&
        safeTrackedFiles >= MIN_TRACKED_FILES_FOR_PERCENT_GUARD &&
        meetsPercentRatio;
    return exceedsFileThreshold || exceedsPercentThreshold;
}

export function exceedsMaxFileSize(
    size: number,
    maxFileSizeBytes: number
): boolean {
    return (
        maxFileSizeBytes > 0 &&
        Number.isFinite(size) &&
        size > maxFileSizeBytes
    );
}

export function getChunkingThresholdBytes(
    settings: Pick<VaultDavSettings, "chunkingThresholdMB">
): number {
    const thresholdMB: number =
        Number.isFinite(settings.chunkingThresholdMB) &&
        settings.chunkingThresholdMB >= 1
            ? Math.min(
                  MAX_CHUNKING_THRESHOLD_MB,
                  Math.floor(settings.chunkingThresholdMB)
              )
            : DEFAULT_SETTINGS.chunkingThresholdMB;
    return thresholdMB * BYTES_PER_MB;
}

export function getOversizedFileSize(
    local: LocalItem | undefined,
    remote: RemoteItem | undefined,
    maxFileSizeBytes: number
): number | null {
    if (maxFileSizeBytes <= 0) {
        return null;
    }
    const localOversized: boolean =
        local !== undefined && exceedsMaxFileSize(local.size, maxFileSizeBytes);
    const remoteOversized: boolean =
        remote !== undefined &&
        exceedsMaxFileSize(remote.size, maxFileSizeBytes);
    if (!localOversized && !remoteOversized) {
        return null;
    }
    const localSize: number =
        local !== undefined && Number.isFinite(local.size) ? local.size : 0;
    const remoteSize: number =
        remote !== undefined && Number.isFinite(remote.size) ? remote.size : 0;
    return Math.max(localSize, remoteSize);
}

export function handleRemoteTargetDrift(
    stateStore: SyncStateStore,
    previousTarget: string,
    currentTarget: string,
    warnings: SyncLogEvent[],
    previousTargetId: WebDavTargetId = DEFAULT_WEBDAV_TARGET_ID,
    currentTargetId: WebDavTargetId = DEFAULT_WEBDAV_TARGET_ID
): boolean {
    const sameUrl: boolean =
        normalizeRemoteTargetKey(previousTarget) ===
        normalizeRemoteTargetKey(currentTarget);
    const sameId: boolean =
        sanitizeWebDavTargetId(previousTargetId) ===
        sanitizeWebDavTargetId(currentTargetId);
    if (currentTarget === "" || previousTarget === "" || (sameUrl && sameId)) {
        return false;
    }
    log.warn(TARGET_DRIFT_WARNING_MESSAGE);
    warnings.push({ kind: "warning", message: TARGET_DRIFT_WARNING_MESSAGE });
    stateStore.resetForRemoteTarget(currentTarget, currentTargetId);
    return true;
}

export function isLocalModified(
    local: LocalItem,
    state: SyncStateRecord
): boolean {
    if (local.isDirectory !== state.isDirectory || local.size !== state.size) {
        return true;
    }
    return (
        util.toSecondPrecision(local.mtime) !==
        util.toSecondPrecision(state.localMtime)
    );
}

export function isMetadataEqual(
    local: LocalItem,
    remote: RemoteItem
): boolean {
    if (
        local.isDirectory !== remote.isDirectory ||
        !Number.isFinite(local.size) ||
        local.size < 0 ||
        local.size !== remote.size
    ) {
        return false;
    }
    const localMtime: number = util.toSecondPrecision(local.mtime);
    const remoteMtime: number = util.toSecondPrecision(remote.mtime);
    if (localMtime !== remoteMtime) {
        return false;
    }
    return localMtime > 0 || local.size === 0;
}

export function isOversizedFileSkipError(
    err: unknown
): err is OversizedFileSkipError {
    return err instanceof OversizedFileSkipError;
}

export function isRemoteModified(
    remote: RemoteItem,
    state: SyncStateRecord
): boolean {
    if (remote.isDirectory !== state.isDirectory) {
        return true;
    }
    const remoteEtag: string = util.normalizeEtag(remote.etag);
    const stateEtag: string = util.normalizeEtag(state.etag);
    if (remoteEtag !== "" && stateEtag !== "") {
        const etagOrSizeChanged: boolean =
            remoteEtag !== stateEtag || remote.size !== state.size;
        if (remote.isWeakEtag !== true || etagOrSizeChanged) {
            return etagOrSizeChanged;
        }
    }
    if (remote.size !== state.size) {
        return true;
    }
    return (
        util.toSecondPrecision(remote.mtime) !==
        util.toSecondPrecision(state.remoteMtime)
    );
}

export function isResultAborted(result: SyncResult): boolean {
    return result.aborted === true;
}

export function isSignalAborted(signal?: AbortSignal): boolean {
    return signal?.aborted === true;
}

export function normalizeRemoteTargetKey(target: string): string {
    const trimmed: string = target.trim().replace(TRAILING_SLASHES_REGEX, "");
    if (trimmed === "") {
        return "";
    }
    try {
        const parsed: URL = new URL(trimmed);
        const cleanPath: string = parsed.pathname.replace(
            TRAILING_SLASHES_REGEX,
            ""
        );
        return `${parsed.origin.toLowerCase()}${cleanPath}`;
    } catch {
        return trimmed;
    }
}

export function resolveMaxFileSizeBytes(maxFileSizeMB: unknown): number {
    return resolveMaxFileSizeMB(maxFileSizeMB) * BYTES_PER_MB;
}

export function resolveMaxFileSizeMB(value: unknown): number {
    if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
        return Math.min(MAX_USER_FILE_SIZE_MB, Math.floor(value));
    }
    return 0;
}

export function resolveMaxWalkItems(rawLimit?: number): number {
    if (
        rawLimit !== undefined &&
        Number.isFinite(rawLimit) &&
        rawLimit >= 1
    ) {
        return Math.min(util.MAX_WALK_ITEMS, Math.floor(rawLimit));
    }
    return util.MAX_WALK_ITEMS;
}

export function resolveTransferConcurrency(value: unknown): number {
    return sanitizeMaxConcurrency(value);
}

function isCountableTrackedFile(
    record: Readonly<SyncStateRecord> | null | undefined,
    configDirLower: string,
    customMatchers: ReadonlyArray<CompiledIgnoreRule> | undefined,
    effectiveMaxFileSizeBytes: number,
    configSyncOptions?: ConfigSyncOptions
): boolean {
    if (typeof record !== "object" || record === null || record.isDirectory) {
        return false;
    }
    if (exceedsMaxFileSize(record.size, effectiveMaxFileSizeBytes)) {
        return false;
    }
    const normalizedPath: string = util.normalizeVaultPath(record.path);
    return (
        normalizedPath !== "" &&
        !util.isExcludedNormalizedPath(
            normalizedPath,
            configDirLower,
            customMatchers,
            configSyncOptions
        )
    );
}
