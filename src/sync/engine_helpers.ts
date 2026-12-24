import { log, redactSensitiveText } from "../log";
import type {
    CompiledIgnoreRule,
    ConflictOutcome,
    LocalItem,
    RemoteItem,
    SkippedPathWarningTracker,
    SyncAction,
    SyncLogEvent,
    SyncResult
} from "../types";
import { util } from "../utilities";
import type { WebDavClient } from "../webdav/client";
import type { SyncStateStore } from "./state";
import { addSafeNonNegativeInt } from "./storage";
import { OVERSIZED_FILE_WARNING_MESSAGE } from "./sync_policy";

export {
    buildLocalFileItemFromStat,
    buildWriteOptions,
    extractDescendantSuffix,
    hasCaseInsensitivePath,
    normalizeConfigDirLower,
    resolveLocalFsPath,
    resolveLocalWritePath,
    resolveRemotePathCasing,
    statLocalPathSafe
} from "./sync_paths";
export {
    assertWithinMaxFileSize,
    countTrackedFilesInStore,
    exceedsMassDeletionThresholds,
    exceedsMaxFileSize,
    FULL_WALK_CADENCE,
    getChunkingThresholdBytes,
    getOversizedFileSize,
    handleRemoteTargetDrift,
    isLocalModified,
    isMetadataEqual,
    isOversizedFileSkipError,
    isRemoteModified,
    isResultAborted,
    isSignalAborted,
    MIN_TRACKED_FILES_FOR_PERCENT_GUARD,
    normalizeRemoteTargetKey,
    OversizedFileSkipError,
    PARALLEL_DOWNLOAD_THRESHOLD_BYTES,
    resolveMaxFileSizeBytes,
    resolveMaxFileSizeMB,
    resolveMaxWalkItems,
    resolveTransferConcurrency,
    STATE_CHECKPOINT_INTERVAL,
    TRANSFER_CONCURRENCY,
    WALK_STAT_CONCURRENCY
} from "./sync_policy";

export interface SyncFileTransferExecutors {
    readonly executeDownload: (
        path: string,
        remoteMap: ReadonlyMap<string, RemoteItem>,
        now: number,
        fileIndex?: number,
        totalFiles?: number,
        localMap?: ReadonlyMap<string, LocalItem>,
        localDirFsPathByLower?: ReadonlyMap<string, string>,
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>
    ) => Promise<number>;
    readonly executeUpload: (
        path: string,
        localMap: ReadonlyMap<string, LocalItem>,
        now: number,
        fileIndex?: number,
        totalFiles?: number,
        remoteMap?: ReadonlyMap<string, RemoteItem>,
        remoteDirCasingByLower?: ReadonlyMap<string, string>,
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>
    ) => Promise<number>;
}

export interface SyncTransferExecutors extends SyncFileTransferExecutors {
    readonly executeConflict: (
        action: SyncAction,
        localMap: ReadonlyMap<string, LocalItem>,
        remoteMap: ReadonlyMap<string, RemoteItem>,
        existingPaths: Set<string>,
        now: number,
        fileIndex?: number,
        totalFiles?: number,
        remoteDirCasingByLower?: ReadonlyMap<string, string>,
        localDirFsPathByLower?: ReadonlyMap<string, string>,
        existingLowerPaths?: Set<string>,
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
        reservedConflictPaths?: Set<string>,
        onWarning?: (warning: SyncLogEvent) => void
    ) => Promise<ConflictOutcome | null>;
}

const REMOTE_MODIFIED_DELETE_WARNING_MESSAGE: string =
    "Skipped remote deletion because the remote file was modified.";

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

export function appendRemoteModifiedDeleteSummaryWarning(
    tracker: SkippedPathWarningTracker,
    warnings: SyncLogEvent[]
): boolean {
    if (tracker.omitted <= 0) {
        return false;
    }
    const summaryMsg: string = `Skipped ${tracker.omitted} additional remote deletion(s) because remote files were modified.`;
    log.warn(summaryMsg);
    warnings.push({
        kind: "warning",
        message: summaryMsg
    });
    return true;
}

export async function deleteRemoteFileItem(
    client: WebDavClient,
    remotePath: string,
    signal: AbortSignal | undefined,
    expectedEtag: string,
    expectedEtagIsWeak: boolean
): Promise<void> {
    const normalizedExpected: string | undefined =
        expectedEtag !== "" ? expectedEtag : undefined;
    if (expectedEtagIsWeak) {
        await client.deleteItem(
            remotePath,
            false,
            signal,
            normalizedExpected,
            true
        );
        return;
    }
    await client.deleteItem(remotePath, false, signal, normalizedExpected);
}

export function flushTaintedDirectoryEtags(
    stateStore: SyncStateStore,
    taintedDirsLower: ReadonlySet<string>,
    flushedDirsLower?: Set<string>
): boolean {
    if (taintedDirsLower.size === 0) {
        return false;
    }
    let changed: boolean = false;
    for (const dirLower of taintedDirsLower) {
        if (flushedDirsLower !== undefined && flushedDirsLower.has(dirLower)) {
            continue;
        }
        if (stateStore.clearDirectoryEtag(dirLower)) {
            changed = true;
        }
        flushedDirsLower?.add(dirLower);
    }
    return changed;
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

export function recordRemoteModifiedDeleteWarning(
    path: string,
    tracker: SkippedPathWarningTracker,
    warnings: SyncLogEvent[]
): boolean {
    if (tracker.emitted >= tracker.maxWarnings) {
        tracker.omitted += 1;
        return false;
    }
    tracker.emitted += 1;
    log.warn(
        `Skipped remote deletion because the remote file was modified: ${redactSensitiveText(path)}`
    );
    warnings.push({
        isDirectory: false,
        kind: "warning",
        message: REMOTE_MODIFIED_DELETE_WARNING_MESSAGE,
        path
    });
    return true;
}
