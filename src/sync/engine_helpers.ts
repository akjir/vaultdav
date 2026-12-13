import type { DataAdapter, DataWriteOptions, Stat } from "obsidian";
import { log, redactSensitiveText } from "../log";
import type {
    CompiledIgnoreRule,
    ConflictOutcome,
    LocalItem,
    RemoteItem,
    SkippedPathWarningTracker,
    SyncLogEvent,
    SyncResult,
    SyncStateRecord,
    VaultDavSettings
} from "../types";
import { util } from "../utilities";
import type { SyncStateStore } from "./state";

export const BYTES_PER_MB: number = 1024 * 1024;
export const DEFAULT_CHUNKING_THRESHOLD_MB: number = 90;
export const DEFAULT_MASS_DELETE_FILE_THRESHOLD: number = 50;
export const DEFAULT_MASS_DELETE_PERCENT_THRESHOLD: number = 10;
export const FULL_WALK_CADENCE: number = 10;
export const MAX_CHUNKED_FILE_SIZE_BYTES: number = 1024 * 1024 * 1024;
export const MAX_CHUNKING_THRESHOLD_MB: number = 512;
export const MAX_FILE_SIZE_BYTES: number = util.MAX_FILE_SIZE_BYTES;
export const MAX_MASS_DELETE_FILE_THRESHOLD: number = 10000;
export const MAX_MASS_DELETE_PERCENT_THRESHOLD: number = 100;
export const MAX_SAFE_PERCENT_TRACKED_FILES: number = Math.floor(
    Number.MAX_SAFE_INTEGER / MAX_MASS_DELETE_PERCENT_THRESHOLD
);
export const MAX_USER_FILE_SIZE_MB: number = 1024;
export const MIN_TRACKED_FILES_FOR_PERCENT_GUARD: number = 10;
export const OVERSIZED_FILE_WARNING_MESSAGE: string =
    "Skipped file exceeding maximum file size limit.";
export const PARALLEL_DOWNLOAD_THRESHOLD_BYTES: number = 5 * 1024 * 1024;
export const STATE_CHECKPOINT_INTERVAL: number = 25;
export const TRANSFER_CONCURRENCY: number = 4;
export const WALK_STAT_CONCURRENCY: number = 5;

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

export function addProtectedAncestors(
    protectedDeleteDirsLower: Set<string>,
    targetPath: string
): void {
    const normalizedTarget: string = util.normalizeVaultPath(targetPath);
    if (normalizedTarget === "") {
        return;
    }
    let cursor: string = util.getParentPathNormalized(
        normalizedTarget.toLowerCase()
    );
    while (cursor !== "") {
        if (protectedDeleteDirsLower.has(cursor)) {
            return;
        }
        protectedDeleteDirsLower.add(cursor);
        const lastSlash: number = cursor.lastIndexOf("/");
        cursor = lastSlash === -1 ? "" : cursor.slice(0, lastSlash);
    }
}

export function addProtectedAndTaintedAncestors(
    targetPath: string,
    protectedDeleteDirsLower: Set<string>,
    taintedDirsLower: Set<string>
): void {
    const normalizedTarget: string = util.normalizeVaultPath(targetPath);
    if (normalizedTarget === "") {
        return;
    }
    let cursor: string = util.getParentPathNormalized(
        normalizedTarget.toLowerCase()
    );
    while (cursor !== "") {
        const alreadyProtected: boolean = protectedDeleteDirsLower.has(cursor);
        const alreadyTainted: boolean = taintedDirsLower.has(cursor);
        if (alreadyProtected && alreadyTainted) {
            return;
        }
        if (!alreadyProtected) {
            protectedDeleteDirsLower.add(cursor);
        }
        if (!alreadyTainted) {
            taintedDirsLower.add(cursor);
        }
        const lastSlash: number = cursor.lastIndexOf("/");
        cursor = lastSlash === -1 ? "" : cursor.slice(0, lastSlash);
    }
}

export function addSafeNonNegativeInt(current: number, delta: number): number {
    const safeCurrent: number =
        Number.isFinite(current) && current > 0
            ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(current))
            : 0;
    const safeDelta: number =
        Number.isFinite(delta) && delta > 0
            ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(delta))
            : 0;
    if (safeCurrent >= Number.MAX_SAFE_INTEGER - safeDelta) {
        return Number.MAX_SAFE_INTEGER;
    }
    return safeCurrent + safeDelta;
}

export function addTaintedDirectoryChain(
    taintedDirsLower: Set<string>,
    targetPath: string,
    includeSelf: boolean
): void {
    const normalizedTarget: string = util.normalizeVaultPath(targetPath);
    if (normalizedTarget === "") {
        return;
    }
    const lowerTarget: string = normalizedTarget.toLowerCase();
    let cursor: string = includeSelf
        ? lowerTarget
        : util.getParentPathNormalized(lowerTarget);
    while (cursor !== "") {
        if (taintedDirsLower.has(cursor)) {
            return;
        }
        taintedDirsLower.add(cursor);
        const lastSlash: number = cursor.lastIndexOf("/");
        cursor = lastSlash === -1 ? "" : cursor.slice(0, lastSlash);
    }
}

export function appendBoundedWarning(
    tracker: SkippedPathWarningTracker,
    warnings: SyncLogEvent[] | undefined,
    isDirectory: boolean,
    message: string,
    path?: string
): boolean {
    if (tracker.emitted >= tracker.maxWarnings) {
        tracker.omitted += 1;
        return false;
    }
    tracker.emitted += 1;
    log.warn(message);
    if (warnings !== undefined) {
        const entry: SyncLogEvent = {
            isDirectory,
            kind: "warning",
            message
        };
        if (path !== undefined) {
            entry.path = path;
        }
        warnings.push(entry);
    }
    return true;
}

export function appendOversizedSummaryWarning(
    tracker: SkippedPathWarningTracker,
    warnings: SyncLogEvent[]
): boolean {
    if (tracker.omitted <= 0) {
        return false;
    }
    const summaryMsg: string = `Skipped ${tracker.omitted} additional file(s) exceeding maximum file size limit.`;
    log.warn(summaryMsg);
    warnings.push({
        kind: "warning",
        message: summaryMsg
    });
    return true;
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

export function buildLocalFileItemFromStat(
    normalizedPath: string,
    stat: Stat,
    fsPath?: string
): LocalItem {
    const safeMtime: number =
        Number.isFinite(stat.mtime) && stat.mtime > 0 ? stat.mtime : 0;
    const safeCtime: number =
        Number.isFinite(stat.ctime) && stat.ctime > 0 ? stat.ctime : 0;
    const mtime: number = safeMtime > 0 ? safeMtime : safeCtime;
    const size: number =
        Number.isFinite(stat.size) && stat.size > 0 ? stat.size : 0;
    const item: LocalItem = {
        ctime: safeCtime > 0 ? safeCtime : mtime,
        isDirectory: false,
        mtime,
        path: normalizedPath,
        size
    };
    if (fsPath !== undefined && fsPath !== normalizedPath) {
        item.fsPath = fsPath;
    }
    return item;
}

export function buildWriteOptions(
    mtime: number,
    ctime?: number
): DataWriteOptions | undefined {
    const safeMtime: number = util.toSecondPrecision(mtime);
    const safeCtime: number =
        ctime !== undefined && Number.isFinite(ctime) && ctime > 0
            ? Math.floor(ctime)
            : 0;
    if (safeMtime <= 0 && safeCtime <= 0) {
        return undefined;
    }
    const options: DataWriteOptions = {};
    if (safeMtime > 0) {
        options.mtime = safeMtime;
    }
    if (safeCtime > 0) {
        options.ctime = safeCtime;
    }
    return options;
}

export function countTrackedFiles(
    records: Readonly<Record<string, SyncStateRecord>>,
    configDir: string = "",
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
    maxFileSizeBytes: number = 0
): number {
    const configDirLower: string = normalizeConfigDirLower(configDir);
    if (configDir !== "" && configDirLower === "") {
        return 0;
    }
    const effectiveMaxFileSizeBytes: number =
        Number.isFinite(maxFileSizeBytes) && maxFileSizeBytes > 0
            ? Math.floor(maxFileSizeBytes)
            : 0;
    let count: number = 0;
    for (const record of Object.values(records)) {
        if (
            isCountableTrackedFile(
                record,
                configDirLower,
                customMatchers,
                effectiveMaxFileSizeBytes
            )
        ) {
            count += 1;
        }
    }
    return count;
}

export function countTrackedFilesInStore(
    stateStore: SyncStateStore,
    configDirLower: string,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
    maxFileSizeBytes: number = 0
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
                effectiveMaxFileSizeBytes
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
            : DEFAULT_MASS_DELETE_FILE_THRESHOLD;
    const percentThreshold: number =
        Number.isFinite(settings.massDeletePercentThreshold) &&
        settings.massDeletePercentThreshold >= 0
            ? Math.min(
                  MAX_MASS_DELETE_PERCENT_THRESHOLD,
                  Math.floor(settings.massDeletePercentThreshold)
              )
            : DEFAULT_MASS_DELETE_PERCENT_THRESHOLD;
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

export function extractDescendantSuffix(
    path: string,
    ancestorPathLower: string,
    ancestorSegmentCount: number
): string | null {
    const lowerPath: string = path.toLowerCase();
    if (
        lowerPath.length <= ancestorPathLower.length + 1 ||
        lowerPath.charCodeAt(ancestorPathLower.length) !== 47 ||
        !lowerPath.startsWith(ancestorPathLower)
    ) {
        return null;
    }
    if (
        path.length > ancestorPathLower.length + 1 &&
        path.charCodeAt(ancestorPathLower.length) === 47 &&
        path.slice(0, ancestorPathLower.length).toLowerCase() ===
            ancestorPathLower
    ) {
        return path.slice(ancestorPathLower.length + 1);
    }
    const segments: string[] = path.split("/");
    if (segments.length <= ancestorSegmentCount) {
        return null;
    }
    return segments.slice(ancestorSegmentCount).join("/");
}

export function flushTaintedDirectoryEtags(
    stateStore: SyncStateStore,
    taintedDirsLower: ReadonlySet<string>
): boolean {
    if (taintedDirsLower.size === 0) {
        return false;
    }
    let changed: boolean = false;
    for (const dirLower of taintedDirsLower) {
        if (stateStore.clearDirectoryEtag(dirLower)) {
            changed = true;
        }
    }
    return changed;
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
            : DEFAULT_CHUNKING_THRESHOLD_MB;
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
    warnings: SyncLogEvent[]
): boolean {
    if (
        currentTarget === "" ||
        previousTarget === "" ||
        normalizeRemoteTargetKey(previousTarget) ===
            normalizeRemoteTargetKey(currentTarget)
    ) {
        return false;
    }
    log.warn(TARGET_DRIFT_WARNING_MESSAGE);
    warnings.push({
        kind: "warning",
        message: TARGET_DRIFT_WARNING_MESSAGE
    });
    stateStore.resetForRemoteTarget(currentTarget);
    return true;
}

export function hasCaseInsensitivePath(
    paths: ReadonlySet<string>,
    candidatePath: string
): boolean {
    if (paths.has(candidatePath)) {
        return true;
    }
    const lowerCandidate: string = candidatePath.toLowerCase();
    for (const existing of paths) {
        if (existing.toLowerCase() === lowerCandidate) {
            return true;
        }
    }
    return false;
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
    return (
        local.size === remote.size &&
        util.toSecondPrecision(local.mtime) ===
            util.toSecondPrecision(remote.mtime)
    );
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
        return remoteEtag !== stateEtag || remote.size !== state.size;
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

export function normalizeConfigDirLower(configDir: string): string {
    if (configDir === "") {
        return "";
    }
    return util.normalizeVaultPath(configDir).toLowerCase();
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

export function recordConflictOutcome(
    outcome: ConflictOutcome,
    normalizedPath: string,
    result: SyncResult,
    taintedDirsLower: Set<string>
): void {
    if (
        outcome.resolution === "interactive_local" ||
        outcome.resolution === "interactive_merged" ||
        outcome.resolution === "keep_both" ||
        outcome.resolution === "newest_wins_local"
    ) {
        addTaintedDirectoryChain(taintedDirsLower, normalizedPath, false);
        if (outcome.conflictCopyPath !== undefined) {
            addTaintedDirectoryChain(
                taintedDirsLower,
                outcome.conflictCopyPath,
                false
            );
        }
    }
    result.conflictsResolved += 1;
    result.summary.conflictsResolved += 1;
    result.summary.bytesUploaded = addSafeNonNegativeInt(
        result.summary.bytesUploaded,
        outcome.bytesUploaded
    );
    result.summary.bytesDownloaded = addSafeNonNegativeInt(
        result.summary.bytesDownloaded,
        outcome.bytesDownloaded
    );
    switch (outcome.resolution) {
        case "identical":
            result.summary.conflictsIdentical += 1;
            break;
        case "interactive_local":
        case "interactive_merged":
        case "interactive_remote":
            result.summary.conflictsInteractive += 1;
            break;
        case "keep_both":
            result.summary.conflictsKeepBoth += 1;
            break;
        case "newest_wins_local":
        case "newest_wins_remote":
            result.summary.conflictsNewestWins += 1;
            break;
        default: {
            const exhaustive: never = outcome.resolution;
            throw new Error(
                `Unhandled conflict resolution: ${String(exhaustive)}`
            );
        }
    }
    const conflictEvent: SyncLogEvent = {
        isDirectory: false,
        kind: "conflict",
        path: normalizedPath,
        resolution: outcome.resolution,
        size: outcome.size
    };
    if (outcome.conflictCopyPath !== undefined) {
        conflictEvent.conflictCopyPath = outcome.conflictCopyPath;
    }
    result.events.push(conflictEvent);
}

export function recordOversizedFileWarning(
    path: string,
    size: number,
    tracker: SkippedPathWarningTracker,
    warnings: SyncLogEvent[]
): boolean {
    if (tracker.emitted >= tracker.maxWarnings) {
        tracker.omitted += 1;
        return false;
    }
    const safeSize: number =
        Number.isFinite(size) && size > 0 ? Math.floor(size) : 0;
    tracker.emitted += 1;
    log.warn(
        `Skipped oversized file (${util.formatByteSize(safeSize)}): ${redactSensitiveText(path)}`
    );
    warnings.push({
        isDirectory: false,
        kind: "warning",
        message: OVERSIZED_FILE_WARNING_MESSAGE,
        path,
        size: safeSize
    });
    return true;
}

export function resolveLocalFsPath(
    normalizedPath: string,
    local?: LocalItem,
    explicitFsPath?: string
): string {
    const candidate: string | undefined = explicitFsPath ?? local?.fsPath;
    if (
        candidate !== undefined &&
        candidate !== "" &&
        !util.hasControlChars(candidate) &&
        !candidate.startsWith("/") &&
        !candidate.endsWith("/") &&
        !candidate.includes("//") &&
        !candidate.includes("\\") &&
        candidate.trim() === candidate
    ) {
        const normCandidate: string = util.normalizeVaultPath(candidate);
        if (
            normCandidate !== "" &&
            (normCandidate === normalizedPath ||
                normCandidate.toLowerCase() === normalizedPath.toLowerCase())
        ) {
            return candidate;
        }
    }
    if (local !== undefined) {
        const normLocal: string = util.normalizeVaultPath(local.path);
        if (normLocal !== "") {
            return normLocal;
        }
    }
    return normalizedPath;
}

export function resolveLocalWritePath(
    normalizedPath: string,
    localMap?: ReadonlyMap<string, LocalItem>,
    localDirFsPathByLower?: ReadonlyMap<string, string>
): string {
    if (localMap !== undefined) {
        const directLocal: LocalItem | undefined = localMap.get(normalizedPath);
        if (directLocal !== undefined) {
            return resolveLocalFsPath(normalizedPath, directLocal);
        }
    }
    const ancestors: string[] = util.getNormalizedFolderLevels(
        normalizedPath,
        false
    );
    for (let i: number = ancestors.length - 1; i >= 0; i -= 1) {
        const ancestor: string | undefined = ancestors[i];
        if (ancestor === undefined) {
            continue;
        }
        let localDirPath: string = "";
        if (localMap !== undefined) {
            const localDir: LocalItem | undefined = localMap.get(ancestor);
            if (localDir !== undefined && localDir.isDirectory) {
                localDirPath = resolveLocalFsPath(ancestor, localDir);
            }
        }
        if (localDirPath === "" && localDirFsPathByLower !== undefined) {
            localDirPath =
                localDirFsPathByLower.get(ancestor.toLowerCase()) ?? "";
        }
        if (localDirPath !== "") {
            const suffix: string = normalizedPath.slice(ancestor.length);
            return `${localDirPath}${suffix}`;
        }
    }
    return normalizedPath;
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

export function resolveRemotePathCasing(
    normalizedPath: string,
    remoteMap?: ReadonlyMap<string, RemoteItem>,
    remoteDirCasingByLower?: ReadonlyMap<string, string>
): string {
    if (remoteMap !== undefined) {
        const directRemote: RemoteItem | undefined =
            remoteMap.get(normalizedPath);
        if (directRemote !== undefined) {
            const normDirect: string = util.normalizeVaultPath(
                directRemote.path
            );
            if (normDirect !== "") {
                return normDirect;
            }
        }
    }
    const ancestors: string[] = util.getNormalizedFolderLevels(
        normalizedPath,
        false
    );
    for (let i: number = ancestors.length - 1; i >= 0; i -= 1) {
        const ancestor: string | undefined = ancestors[i];
        if (ancestor === undefined) {
            continue;
        }
        let remoteDirPath: string = "";
        if (remoteMap !== undefined) {
            const remoteDir: RemoteItem | undefined = remoteMap.get(ancestor);
            if (remoteDir !== undefined && remoteDir.isDirectory) {
                remoteDirPath = util.normalizeVaultPath(remoteDir.path);
            }
        }
        if (remoteDirPath === "" && remoteDirCasingByLower !== undefined) {
            remoteDirPath =
                remoteDirCasingByLower.get(ancestor.toLowerCase()) ?? "";
        }
        if (remoteDirPath !== "") {
            const suffix: string = normalizedPath.slice(ancestor.length);
            return `${remoteDirPath}${suffix}`;
        }
    }
    return normalizedPath;
}

export async function statLocalPathSafe(
    adapter: DataAdapter,
    path: string
): Promise<Stat | null> {
    if (typeof adapter.stat !== "function") {
        return null;
    }
    return await adapter.stat(path);
}

function isCountableTrackedFile(
    record: Readonly<SyncStateRecord> | null | undefined,
    configDirLower: string,
    customMatchers: ReadonlyArray<CompiledIgnoreRule> | undefined,
    effectiveMaxFileSizeBytes: number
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
            customMatchers
        )
    );
}
