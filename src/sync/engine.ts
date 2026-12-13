import {
    type DataWriteOptions,
    type FileManager,
    type ListedFiles,
    type Stat,
    type TAbstractFile,
    TFile,
    TFolder,
    type Vault
} from "obsidian";
import { formatTransferProgress, log, redactSensitiveText } from "../log";
import {
    type CompiledIgnoreRule,
    type ConflictModalContext,
    type ConflictOutcome,
    type ConflictResolutionDecision,
    type ConflictResolutionHandler,
    type DownloadedFile,
    isSyncCancelledError,
    type LocalItem,
    type MassDeletionConfirmHandler,
    type MassDeletionSummary,
    type ProgressReporter,
    type QueuedVaultEvent,
    type RemoteItem,
    type RemoteWalkOptions,
    type SkippedPathWarningTracker,
    type SyncAction,
    SyncCancelledError,
    type SyncLogEvent,
    type SyncPlan,
    type SyncResult,
    type SyncRunSummary,
    type SyncStateData,
    type SyncStateRecord,
    type VaultDavSettings
} from "../types";
import { util } from "../utilities";
import type { WebDavClient } from "../webdav/client";
import { createEmptyRunSummary } from "./history";
import type { SyncStateStore } from "./state";

interface MovedDirPrefix {
    newPrefix: string;
    oldPathLower: string;
    oldSegmentCount: number;
}

interface TargetedSyncContext {
    allowMassDeletion: boolean;
    batchPaths: Set<string>;
    customMatchers: ReadonlyArray<CompiledIgnoreRule>;
    ensuredRemoteDirPromisesLower: Map<string, Promise<void>>;
    fallbackDeleteDirs: Set<string>;
    maxFileSizeBytes: number;
    movedDirPrefixes: MovedDirPrefix[];
    now: number;
    oversizedTracker: SkippedPathWarningTracker;
    plannedFileDeletePathsLower: Set<string>;
    protectedDeleteDirsLower: Set<string>;
    remoteDirCasingByLower: Map<string, string>;
    result: SyncResult;
    signal?: AbortSignal;
    taintedDirsLower: Set<string>;
    totalFiles: number;
    totalTrackedFiles: number;
    warnedOversizedPathsLower: Set<string>;
}

interface WalkStatCandidate {
    depth: number;
    isDirectory: boolean;
    lowerPath: string;
    normalizedPath: string;
    rawPath: string;
}

interface WalkStatResult {
    resolvedFsPath: string;
    stat: Stat | null;
}

export const FULL_WALK_CADENCE: number = 10;
export const MAX_FILE_SIZE_BYTES: number = util.MAX_FILE_SIZE_BYTES;
export const MIN_TRACKED_FILES_FOR_PERCENT_GUARD: number = 10;

const BYTES_PER_MB: number = 1024 * 1024;
const DEFAULT_CHUNKING_THRESHOLD_MB: number = 90;
const DEFAULT_MASS_DELETE_FILE_THRESHOLD: number = 50;
const DEFAULT_MASS_DELETE_PERCENT_THRESHOLD: number = 10;
const MAX_CHUNKED_FILE_SIZE_BYTES: number = 1024 * 1024 * 1024;
const MAX_CHUNKING_THRESHOLD_MB: number = 512;
const MAX_MASS_DELETE_FILE_THRESHOLD: number = 10000;
const MAX_MASS_DELETE_PERCENT_THRESHOLD: number = 100;
const MAX_SAFE_PERCENT_TRACKED_FILES: number = Math.floor(
    Number.MAX_SAFE_INTEGER / MAX_MASS_DELETE_PERCENT_THRESHOLD
);
const MAX_USER_FILE_SIZE_MB: number = 1024;
const OVERSIZED_FILE_WARNING_MESSAGE: string =
    "Skipped file exceeding maximum file size limit.";
const PARALLEL_DOWNLOAD_THRESHOLD_BYTES: number = 5 * 1024 * 1024;
const STATE_CHECKPOINT_INTERVAL: number = 25;
const TRAILING_SLASHES_REGEX: RegExp = /\/+$/;
const TRANSFER_CONCURRENCY: number = 4;
const UTF8_ENCODER: TextEncoder = new TextEncoder();
const WALK_STAT_CONCURRENCY: number = 5;

function addGraphEdge(
    from: number,
    to: number,
    dependents: number[][],
    inDegree: number[],
    edgeKeys: Set<string>
): void {
    if (from === to) {
        return;
    }
    const key: string = `${from}:${to}`;
    if (edgeKeys.has(key)) {
        return;
    }
    edgeKeys.add(key);
    dependents[from]?.push(to);
    inDegree[to] = (inDegree[to] ?? 0) + 1;
}

function addProtectedAndTaintedAncestors(
    targetPath: string,
    ctx: TargetedSyncContext
): void {
    const normalizedTarget: string = util.normalizeVaultPath(targetPath);
    if (normalizedTarget === "") {
        return;
    }
    for (const ancestor of util.getFolderLevels(normalizedTarget, false)) {
        const lowerAncestor: string = ancestor.toLowerCase();
        ctx.protectedDeleteDirsLower.add(lowerAncestor);
        ctx.taintedDirsLower.add(lowerAncestor);
    }
}

function addSafeNonNegativeInt(current: number, delta: number): number {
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

function addTaintedDirectoryChain(
    taintedDirsLower: Set<string>,
    targetPath: string,
    includeSelf: boolean
): void {
    const normalizedTarget: string = util.normalizeVaultPath(targetPath);
    if (normalizedTarget === "") {
        return;
    }
    for (const level of util.getFolderLevels(normalizedTarget, includeSelf)) {
        taintedDirsLower.add(level.toLowerCase());
    }
}

function appendOversizedSummaryWarning(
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

function buildEventTargetIndex(
    events: ReadonlyArray<QueuedVaultEvent>
): {
    dependents: number[][];
    inDegree: number[];
    targetIndicesByLower: Map<string, number[]>;
} {
    const targetIndicesByLower: Map<string, number[]> = new Map<
        string,
        number[]
    >();
    const dependents: number[][] = [];
    const inDegree: number[] = [];
    for (let i: number = 0; i < events.length; i += 1) {
        dependents.push([]);
        inDegree.push(0);
        const evt: QueuedVaultEvent | undefined = events[i];
        if (evt === undefined) {
            continue;
        }
        const lower: string = evt.path.toLowerCase();
        const bucket: number[] | undefined = targetIndicesByLower.get(lower);
        if (bucket !== undefined) {
            bucket.push(i);
        } else {
            targetIndicesByLower.set(lower, [i]);
        }
    }
    return { dependents, inDegree, targetIndicesByLower };
}

function buildLocalFileItemFromStat(
    normalizedPath: string,
    stat: Stat
): LocalItem {
    const safeMtime: number =
        Number.isFinite(stat.mtime) && stat.mtime > 0 ? stat.mtime : 0;
    const safeCtime: number =
        Number.isFinite(stat.ctime) && stat.ctime > 0 ? stat.ctime : 0;
    const mtime: number = safeMtime > 0 ? safeMtime : safeCtime;
    const size: number =
        Number.isFinite(stat.size) && stat.size > 0 ? stat.size : 0;
    return {
        ctime: safeCtime > 0 ? safeCtime : mtime,
        isDirectory: false,
        mtime,
        path: normalizedPath,
        size
    };
}

export function buildSyncPlan(
    localItems: ReadonlyArray<LocalItem>,
    remoteItems: ReadonlyArray<RemoteItem>,
    stateRecords: Readonly<Record<string, SyncStateRecord>>,
    timestamp: number = Date.now(),
    configDir: string = "",
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
    maxFileSizeBytes: number = 0
): SyncPlan {
    const safeTimestamp: number =
        Number.isFinite(timestamp) && timestamp > 0 ? timestamp : 0;
    const effectiveMaxFileSizeBytes: number =
        Number.isFinite(maxFileSizeBytes) && maxFileSizeBytes > 0
            ? Math.floor(maxFileSizeBytes)
            : 0;
    const canonicalPathByLower: Map<string, string> = new Map<string, string>();
    const localLowerMap: Map<string, string> = new Map<string, string>();
    const remoteLowerMap: Map<string, string> = new Map<string, string>();
    const localMap: Map<string, LocalItem> = new Map<string, LocalItem>();
    const remoteMap: Map<string, RemoteItem> = new Map<string, RemoteItem>();
    const stateMap: Map<string, SyncStateRecord> = new Map<string, SyncStateRecord>();
    const directoryPaths: Set<string> = new Set<string>();
    const allPathsSet: Set<string> = new Set<string>();
    const warnings: SyncLogEvent[] = [];

    for (const item of localItems) {
        const norm: string = util.normalizeVaultPath(item.path);
        if (util.isExcludedPath(norm, configDir, customMatchers)) {
            continue;
        }
        const lowerNorm: string = norm.toLowerCase();
        const existingLocalPath: string | undefined = localLowerMap.get(lowerNorm);
        if (existingLocalPath !== undefined) {
            if (existingLocalPath !== norm) {
                const msg: string = `Skipping case-colliding local path: ${norm} (collides with ${existingLocalPath})`;
                log.warn(msg);
                warnings.push({
                    isDirectory: item.isDirectory,
                    kind: "warning",
                    message: msg,
                    path: norm
                });
            }
            continue;
        }
        localLowerMap.set(lowerNorm, norm);
        const canonical: string = resolveCanonicalPath(norm, canonicalPathByLower);
        localMap.set(canonical, { ...item, path: norm });
        allPathsSet.add(canonical);
        if (item.isDirectory) {
            directoryPaths.add(canonical);
        }
        let ancestor: string = getNormalizedParentPath(canonical);
        while (ancestor !== "") {
            allPathsSet.add(ancestor);
            directoryPaths.add(ancestor);
            ancestor = getNormalizedParentPath(ancestor);
        }
    }

    for (const item of remoteItems) {
        const norm: string = util.normalizeVaultPath(item.path);
        if (util.isExcludedPath(norm, configDir, customMatchers)) {
            continue;
        }
        const lowerNorm: string = norm.toLowerCase();
        const existingRemotePath: string | undefined = remoteLowerMap.get(lowerNorm);
        if (existingRemotePath !== undefined) {
            if (existingRemotePath !== norm) {
                const msg: string = `Skipping case-colliding remote path: ${norm} (collides with ${existingRemotePath})`;
                log.warn(msg);
                warnings.push({
                    isDirectory: item.isDirectory,
                    kind: "warning",
                    message: msg,
                    path: norm
                });
            }
            continue;
        }
        remoteLowerMap.set(lowerNorm, norm);
        const existingCanonical: string | undefined =
            canonicalPathByLower.get(lowerNorm);
        if (existingCanonical !== undefined && existingCanonical !== norm) {
            const msg: string = `Case mismatch detected between local "${existingCanonical}" and remote "${norm}"`;
            log.warn(msg);
            warnings.push({
                isDirectory: item.isDirectory,
                kind: "warning",
                message: msg,
                path: existingCanonical
            });
        }
        const canonical: string = resolveCanonicalPath(norm, canonicalPathByLower);
        remoteMap.set(canonical, { ...item, path: norm });
        allPathsSet.add(canonical);
        if (item.isDirectory) {
            directoryPaths.add(canonical);
        }
        let ancestor: string = getNormalizedParentPath(canonical);
        while (ancestor !== "") {
            allPathsSet.add(ancestor);
            directoryPaths.add(ancestor);
            ancestor = getNormalizedParentPath(ancestor);
        }
    }

    for (const [rawKey, record] of Object.entries(stateRecords)) {
        const norm: string = util.normalizeVaultPath(rawKey);
        if (util.isExcludedPath(norm, configDir, customMatchers)) {
            continue;
        }
        const canonical: string = resolveCanonicalPath(norm, canonicalPathByLower);
        stateMap.set(canonical, { ...record, path: canonical });
        allPathsSet.add(canonical);
    }

    const depthByPath: Map<string, number> = new Map<string, number>();
    const existingPaths: Set<string> = new Set<string>(allPathsSet);
    const existingPathsLower: Set<string> = new Set<string>();
    for (const candidatePath of allPathsSet) {
        depthByPath.set(candidatePath, countNormalizedPathDepth(candidatePath));
        existingPathsLower.add(candidatePath.toLowerCase());
    }

    const sortedPaths: string[] = Array.from(allPathsSet).sort(
        (a: string, b: string): number => {
            const depthDiff: number =
                (depthByPath.get(b) ?? 0) - (depthByPath.get(a) ?? 0);
            if (depthDiff !== 0) {
                return depthDiff;
            }
            const lenDiff: number = b.length - a.length;
            if (lenDiff !== 0) {
                return lenDiff;
            }
            return a < b ? 1 : a > b ? -1 : 0;
        }
    );

    const keptFolders: Set<string> = new Set<string>();
    const sizeProtectedLocalDirs: Set<string> = new Set<string>();
    const sizeProtectedRemoteDirs: Set<string> = new Set<string>();
    const oversizedTracker: SkippedPathWarningTracker =
        util.createSkippedPathWarningTracker();
    const typeConflictPaths: Set<string> = new Set<string>();
    const typeConflictLower: Set<string> = new Set<string>();
    for (const candidatePath of allPathsSet) {
        const localItem: LocalItem | undefined = localMap.get(candidatePath);
        const remoteItem: RemoteItem | undefined = remoteMap.get(candidatePath);
        if (
            (localItem !== undefined &&
                remoteItem !== undefined &&
                localItem.isDirectory !== remoteItem.isDirectory) ||
            (localItem !== undefined &&
                !localItem.isDirectory &&
                directoryPaths.has(candidatePath)) ||
            (remoteItem !== undefined &&
                !remoteItem.isDirectory &&
                directoryPaths.has(candidatePath))
        ) {
            typeConflictPaths.add(candidatePath);
            typeConflictLower.add(candidatePath.toLowerCase());
        }
    }
    const hasTypeConflictAncestor = (candidatePath: string): boolean => {
        if (typeConflictLower.size === 0) {
            return false;
        }
        let parent: string = getNormalizedParentPath(candidatePath);
        while (parent !== "") {
            if (typeConflictLower.has(parent.toLowerCase())) {
                return true;
            }
            parent = getNormalizedParentPath(parent);
        }
        return false;
    };
    const actions: SyncAction[] = [];

    const markParentKept = (path: string): void => {
        const parent: string = getNormalizedParentPath(path);
        if (parent !== "") {
            const canonicalParent: string =
                canonicalPathByLower.get(parent.toLowerCase()) ?? parent;
            keptFolders.add(canonicalParent);
        }
    };
    const markSizeProtectedAncestors = (
        targetPath: string,
        protectedDirs: Set<string>
    ): void => {
        let parent: string = getNormalizedParentPath(targetPath);
        while (parent !== "") {
            const canonicalParent: string =
                canonicalPathByLower.get(parent.toLowerCase()) ?? parent;
            protectedDirs.add(canonicalParent);
            parent = getNormalizedParentPath(canonicalParent);
        }
    };

    for (const path of sortedPaths) {
        const local: LocalItem | undefined = localMap.get(path);
        const remote: RemoteItem | undefined = remoteMap.get(path);
        const state: SyncStateRecord | undefined = stateMap.get(path);
        const depth: number = depthByPath.get(path) ?? countNormalizedPathDepth(path);

        if (hasTypeConflictAncestor(path)) {
            markParentKept(path);
            actions.push({
                depth,
                isDirectory:
                    directoryPaths.has(path) ||
                    Boolean(local?.isDirectory) ||
                    Boolean(remote?.isDirectory) ||
                    (local === undefined &&
                        remote === undefined &&
                        Boolean(state?.isDirectory)),
                path,
                type: "noop"
            });
            continue;
        }

        if (typeConflictPaths.has(path)) {
            const msg: string = `Skipping path with file/directory type conflict: ${path}`;
            log.warn(msg);
            warnings.push({
                isDirectory: Boolean(local?.isDirectory || remote?.isDirectory),
                kind: "warning",
                message: msg,
                path
            });
            markParentKept(path);
            actions.push({
                depth,
                isDirectory: Boolean(local?.isDirectory || remote?.isDirectory),
                path,
                type: "noop"
            });
            continue;
        }

        const isDirectory: boolean =
            directoryPaths.has(path) ||
            Boolean(local?.isDirectory) ||
            Boolean(remote?.isDirectory) ||
            (local === undefined && remote === undefined && Boolean(state?.isDirectory));

        if (isDirectory) {
            if (keptFolders.has(path)) {
                markParentKept(path);
                if (local !== undefined && remote !== undefined) {
                    actions.push({ depth, isDirectory: true, path, type: "noop" });
                } else if (local !== undefined && remote === undefined) {
                    actions.push({
                        depth,
                        isDirectory: true,
                        path,
                        type: "create_remote_dir"
                    });
                } else if (local === undefined && remote !== undefined) {
                    actions.push({
                        depth,
                        isDirectory: true,
                        path,
                        type: "create_local_dir"
                    });
                } else {
                    actions.push({
                        depth,
                        isDirectory: true,
                        path,
                        type: "create_local_dir"
                    });
                    actions.push({
                        depth,
                        isDirectory: true,
                        path,
                        type: "create_remote_dir"
                    });
                }
            } else if (local !== undefined && remote !== undefined) {
                markParentKept(path);
                actions.push({ depth, isDirectory: true, path, type: "noop" });
            } else if (local !== undefined && remote === undefined) {
                if (sizeProtectedLocalDirs.has(path)) {
                    actions.push({ depth, isDirectory: true, path, type: "noop" });
                } else if (state === undefined || !state.isDirectory) {
                    markParentKept(path);
                    actions.push({
                        depth,
                        isDirectory: true,
                        path,
                        type: "create_remote_dir"
                    });
                } else {
                    actions.push({
                        depth,
                        isDirectory: true,
                        path,
                        type: "delete_local"
                    });
                }
            } else if (local === undefined && remote !== undefined) {
                if (sizeProtectedRemoteDirs.has(path)) {
                    actions.push({ depth, isDirectory: true, path, type: "noop" });
                } else if (state === undefined || !state.isDirectory) {
                    markParentKept(path);
                    actions.push({
                        depth,
                        isDirectory: true,
                        path,
                        type: "create_local_dir"
                    });
                } else {
                    actions.push({
                        depth,
                        isDirectory: true,
                        path,
                        type: "delete_remote"
                    });
                }
            } else if (state !== undefined) {
                actions.push({
                    depth,
                    isDirectory: true,
                    path,
                    type: "prune_state"
                });
            }
            continue;
        }

        if (local === undefined && remote === undefined) {
            if (state !== undefined) {
                actions.push({
                    depth,
                    isDirectory: false,
                    path,
                    type: "prune_state"
                });
            }
            continue;
        }

        const oversizedSize: number | null = getOversizedFileSize(
            local,
            remote,
            effectiveMaxFileSizeBytes
        );
        if (oversizedSize !== null) {
            if (state !== undefined) {
                actions.push({
                    depth,
                    isDirectory: false,
                    path,
                    type: "prune_state"
                });
            }
            if (local !== undefined) {
                markSizeProtectedAncestors(path, sizeProtectedLocalDirs);
            }
            if (remote !== undefined) {
                markSizeProtectedAncestors(path, sizeProtectedRemoteDirs);
            }
            recordOversizedFileWarning(
                path,
                oversizedSize,
                oversizedTracker,
                warnings
            );
            continue;
        }

        if (local !== undefined && remote !== undefined) {
            markParentKept(path);
            if (state !== undefined) {
                const localMod: boolean = isLocalModified(local, state);
                const remoteMod: boolean = isRemoteModified(remote, state);

                if (!localMod && !remoteMod) {
                    actions.push({ depth, isDirectory: false, path, type: "noop" });
                } else if (localMod && !remoteMod) {
                    actions.push({ depth, isDirectory: false, path, type: "upload" });
                } else if (!localMod && remoteMod) {
                    actions.push({ depth, isDirectory: false, path, type: "download" });
                } else {
                    const conflictCopyPath: string = util.getConflictPath(
                        path,
                        safeTimestamp,
                        existingPaths,
                        existingPathsLower
                    );
                    existingPaths.add(conflictCopyPath);
                    existingPathsLower.add(conflictCopyPath.toLowerCase());
                    actions.push({
                        conflictCopyPath,
                        depth,
                        isDirectory: false,
                        path,
                        type: "conflict"
                    });
                }
            } else if (isMetadataEqual(local, remote)) {
                actions.push({ depth, isDirectory: false, path, type: "noop" });
            } else {
                const conflictCopyPath: string = util.getConflictPath(
                    path,
                    safeTimestamp,
                    existingPaths,
                    existingPathsLower
                );
                existingPaths.add(conflictCopyPath);
                existingPathsLower.add(conflictCopyPath.toLowerCase());
                actions.push({
                    conflictCopyPath,
                    depth,
                    isDirectory: false,
                    path,
                    type: "conflict"
                });
            }
            continue;
        }

        if (local !== undefined && remote === undefined) {
            if (state === undefined) {
                markParentKept(path);
                actions.push({ depth, isDirectory: false, path, type: "upload" });
            } else if (!isLocalModified(local, state)) {
                actions.push({ depth, isDirectory: false, path, type: "delete_local" });
            } else {
                markParentKept(path);
                actions.push({ depth, isDirectory: false, path, type: "upload" });
            }
            continue;
        }

        if (local === undefined && remote !== undefined) {
            if (state === undefined) {
                markParentKept(path);
                actions.push({ depth, isDirectory: false, path, type: "download" });
            } else if (!isRemoteModified(remote, state)) {
                actions.push({ depth, isDirectory: false, path, type: "delete_remote" });
            } else {
                markParentKept(path);
                actions.push({ depth, isDirectory: false, path, type: "download" });
            }
        }
    }

    appendOversizedSummaryWarning(oversizedTracker, warnings);

    return {
        actions,
        timestamp: safeTimestamp,
        warnings
    };
}

function buildWriteOptions(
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

function classifyAbstractFile(
    candidate: TAbstractFile | null
): "file" | "folder" | "unknown" {
    if (candidate === null) {
        return "unknown";
    }
    if (
        candidate instanceof TFolder ||
        ("children" in candidate &&
            Array.isArray((candidate as { children?: unknown }).children)) ||
        typeof (candidate as { isRoot?: unknown }).isRoot === "function"
    ) {
        return "folder";
    }
    if (candidate instanceof TFile) {
        return "file";
    }
    return "unknown";
}

function countNormalizedPathDepth(normalizedPath: string): number {
    if (normalizedPath === "") {
        return 0;
    }
    let depth: number = 1;
    for (let i: number = 0; i < normalizedPath.length; i += 1) {
        if (normalizedPath.charCodeAt(i) === 47) {
            depth += 1;
        }
    }
    return depth;
}

function countTrackedFiles(
    records: Readonly<Record<string, SyncStateRecord>>,
    configDir: string = "",
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
    maxFileSizeBytes: number = 0
): number {
    const effectiveMaxFileSizeBytes: number =
        Number.isFinite(maxFileSizeBytes) && maxFileSizeBytes > 0
            ? Math.floor(maxFileSizeBytes)
            : 0;
    let count: number = 0;
    for (const record of Object.values(records)) {
        if (typeof record !== "object" || record === null || record.isDirectory) {
            continue;
        }
        if (exceedsMaxFileSize(record.size, effectiveMaxFileSizeBytes)) {
            continue;
        }
        const normalizedPath: string = util.normalizeVaultPath(record.path);
        if (
            normalizedPath !== "" &&
            !util.isExcludedPath(normalizedPath, configDir, customMatchers)
        ) {
            count += 1;
        }
    }
    return count;
}

export function createDirectoryPruner(
    records: Readonly<Record<string, SyncStateRecord>>,
    configDir: string = "",
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
): (dir: RemoteItem) => RemoteItem[] | null {
    const dirRecordByExactPath: Map<string, SyncStateRecord> = new Map<
        string,
        SyncStateRecord
    >();
    const descendantsByDir: Map<string, SyncStateRecord[]> = new Map<
        string,
        SyncStateRecord[]
    >();
    const seenPathCasingByLower: Map<string, string> = new Map<string, string>();
    const ancestorCaseMismatchLower: Set<string> = new Set<string>();

    for (const [rawKey, record] of Object.entries(records)) {
        indexStateRecordForPruner(
            rawKey,
            record,
            configDir,
            dirRecordByExactPath,
            descendantsByDir,
            seenPathCasingByLower,
            ancestorCaseMismatchLower,
            customMatchers
        );
    }

    return (dir: RemoteItem): RemoteItem[] | null => {
        if (!dir.isDirectory) {
            return null;
        }
        const normDir: string = util.normalizeVaultPath(dir.path);
        if (
            normDir === "" ||
            normDir !== dir.path ||
            util.isExcludedPath(normDir, configDir, customMatchers)
        ) {
            return null;
        }
        const remoteEtag: string = util.normalizeEtag(dir.etag);
        if (remoteEtag === "") {
            return null;
        }
        if (ancestorCaseMismatchLower.has(normDir.toLowerCase())) {
            return null;
        }
        const stateRecord: SyncStateRecord | undefined =
            dirRecordByExactPath.get(normDir);
        if (
            stateRecord === undefined ||
            stateRecord.isDirectory !== true ||
            stateRecord.path !== normDir
        ) {
            return null;
        }
        const stateEtag: string = util.normalizeEtag(stateRecord.etag);
        if (stateEtag === "" || stateEtag !== remoteEtag) {
            return null;
        }
        const descendants: ReadonlyArray<SyncStateRecord> =
            descendantsByDir.get(normDir) ?? [];
        const mapped: RemoteItem[] = [];
        for (const rec of descendants) {
            const safeSize: number =
                !rec.isDirectory &&
                Number.isSafeInteger(rec.size) &&
                rec.size >= 0
                    ? rec.size
                    : 0;
            mapped.push({
                etag: util.normalizeEtag(rec.etag),
                href: "",
                isDirectory: rec.isDirectory,
                mtime: util.toSecondPrecision(rec.remoteMtime),
                path: rec.path,
                size: safeSize
            });
        }
        return mapped;
    };
}

export function evaluateMassDeletionRisk(
    plan: SyncPlan,
    totalTrackedFiles: number,
    settings: Pick<
        VaultDavSettings,
        "massDeleteFileThreshold" | "massDeletePercentThreshold"
    >,
    configDir: string = "",
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
): MassDeletionSummary | null {
    const safeTrackedFiles: number =
        Number.isFinite(totalTrackedFiles) && totalTrackedFiles > 0
            ? Math.floor(totalTrackedFiles)
            : 0;

    let deleteLocalCount: number = 0;
    let deleteRemoteCount: number = 0;
    const affectedPaths: string[] = [];
    const seenLower: Set<string> = new Set<string>();

    for (const action of plan.actions) {
        if (
            action.isDirectory === true ||
            (action.type !== "delete_local" && action.type !== "delete_remote")
        ) {
            continue;
        }
        const normalizedPath: string = util.normalizeVaultPath(action.path);
        if (
            normalizedPath === "" ||
            util.isExcludedPath(normalizedPath, configDir, customMatchers)
        ) {
            continue;
        }
        const lowerPath: string = normalizedPath.toLowerCase();
        if (seenLower.has(lowerPath)) {
            continue;
        }
        seenLower.add(lowerPath);
        if (action.type === "delete_local") {
            deleteLocalCount += 1;
        } else {
            deleteRemoteCount += 1;
        }
        affectedPaths.push(normalizedPath);
    }

    const totalDeletions: number = deleteLocalCount + deleteRemoteCount;
    if (totalDeletions === 0) {
        return null;
    }
    const deletionPercentage: number =
        safeTrackedFiles > 0 ? (totalDeletions * 100) / safeTrackedFiles : 0;
    if (
        !exceedsMassDeletionThresholds(
            totalDeletions,
            safeTrackedFiles,
            settings
        )
    ) {
        return null;
    }

    affectedPaths.sort((a: string, b: string): number =>
        a < b ? -1 : a > b ? 1 : 0
    );
    return {
        affectedPaths,
        deleteLocalCount,
        deleteRemoteCount,
        deletionPercentage,
        totalDeletions,
        totalTrackedFiles: safeTrackedFiles
    };
}

function exceedsMassDeletionThresholds(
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

function exceedsMaxFileSize(size: number, maxFileSizeBytes: number): boolean {
    return (
        maxFileSizeBytes > 0 &&
        Number.isFinite(size) &&
        size > maxFileSizeBytes
    );
}

function extractDescendantSuffix(
    path: string,
    ancestorPathLower: string,
    ancestorSegmentCount: number
): string | null {
    const segments: string[] = path.split("/");
    if (segments.length <= ancestorSegmentCount) {
        return null;
    }
    const prefixLower: string = segments
        .slice(0, ancestorSegmentCount)
        .join("/")
        .toLowerCase();
    if (prefixLower !== ancestorPathLower) {
        return null;
    }
    return segments.slice(ancestorSegmentCount).join("/");
}

function getNormalizedParentPath(normalizedPath: string): string {
    if (normalizedPath === "") {
        return "";
    }
    const lastSlash: number = normalizedPath.lastIndexOf("/");
    return lastSlash === -1 ? "" : normalizedPath.slice(0, lastSlash);
}

function getOversizedFileSize(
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

function hasCaseInsensitivePath(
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

function hasNonEmptyFolderChildren(candidate: TAbstractFile): boolean {
    if (candidate instanceof TFolder) {
        return Array.isArray(candidate.children) && candidate.children.length > 0;
    }
    if ("children" in candidate) {
        const children: unknown = (candidate as { children?: unknown }).children;
        return Array.isArray(children) && children.length > 0;
    }
    return false;
}

function indexStateRecordForPruner(
    rawKey: string,
    record: SyncStateRecord,
    configDir: string,
    dirRecordByExactPath: Map<string, SyncStateRecord>,
    descendantsByDir: Map<string, SyncStateRecord[]>,
    seenPathCasingByLower: Map<string, string>,
    ancestorCaseMismatchLower: Set<string>,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
): void {
    if (typeof record !== "object" || record === null) {
        return;
    }
    const normPath: string = util.normalizeVaultPath(rawKey);
    if (
        normPath === "" ||
        util.isExcludedPath(normPath, configDir, customMatchers) ||
        countNormalizedPathDepth(normPath) > util.MAX_WALK_DEPTH
    ) {
        return;
    }
    const allLevels: string[] = util.getFolderLevels(normPath, true);
    for (const level of allLevels) {
        const lowerLevel: string = level.toLowerCase();
        const existingCasing: string | undefined =
            seenPathCasingByLower.get(lowerLevel);
        if (existingCasing === undefined) {
            seenPathCasingByLower.set(lowerLevel, level);
        } else if (existingCasing !== level) {
            markAncestorMismatchChain(ancestorCaseMismatchLower, level);
        }
    }
    const hasRawRecordPath: boolean =
        typeof record.path === "string" && record.path !== "";
    const normRecordPath: string = hasRawRecordPath
        ? util.normalizeVaultPath(record.path)
        : "";
    if (hasRawRecordPath && normRecordPath !== normPath) {
        markAncestorMismatchChain(ancestorCaseMismatchLower, normPath);
        if (normRecordPath !== "") {
            markAncestorMismatchChain(ancestorCaseMismatchLower, normRecordPath);
        }
    }
    const clonedRecord: SyncStateRecord = { ...record, path: normPath };
    if (record.isDirectory === true && normRecordPath === normPath) {
        dirRecordByExactPath.set(normPath, clonedRecord);
    }
    const ancestorLevels: string[] = util.getFolderLevels(normPath, false);
    for (const ancestor of ancestorLevels) {
        if (!normPath.startsWith(`${ancestor}/`)) {
            continue;
        }
        const bucket: SyncStateRecord[] | undefined =
            descendantsByDir.get(ancestor);
        if (bucket !== undefined) {
            bucket.push(clonedRecord);
        } else {
            descendantsByDir.set(ancestor, [clonedRecord]);
        }
    }
}

export function isLocalModified(local: LocalItem, state: SyncStateRecord): boolean {
    if (local.isDirectory !== state.isDirectory || local.size !== state.size) {
        return true;
    }
    return (
        util.toSecondPrecision(local.mtime) !==
        util.toSecondPrecision(state.localMtime)
    );
}

export function isMetadataEqual(local: LocalItem, remote: RemoteItem): boolean {
    return (
        local.size === remote.size &&
        util.toSecondPrecision(local.mtime) ===
            util.toSecondPrecision(remote.mtime)
    );
}

function isOversizedFileSkipError(err: unknown): err is OversizedFileSkipError {
    return err instanceof OversizedFileSkipError;
}

export function isRemoteModified(remote: RemoteItem, state: SyncStateRecord): boolean {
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

function isResultAborted(result: SyncResult): boolean {
    return result.aborted === true;
}

function isSignalAborted(signal?: AbortSignal): boolean {
    return signal?.aborted === true;
}

function markAncestorMismatchChain(
    ancestorCaseMismatchLower: Set<string>,
    path: string
): void {
    for (const level of util.getFolderLevels(path, true)) {
        ancestorCaseMismatchLower.add(level.toLowerCase());
    }
}

function normalizeRemoteTargetKey(target: string): string {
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

function orderPhase1DirectoryEvents(
    events: ReadonlyArray<QueuedVaultEvent>
): QueuedVaultEvent[] {
    const sorted: QueuedVaultEvent[] = [...events].sort(
        (a: QueuedVaultEvent, b: QueuedVaultEvent) => {
            const depthDiff: number =
                util.getPathDepth(a.path) - util.getPathDepth(b.path);
            if (depthDiff !== 0) {
                return depthDiff;
            }
            return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
        }
    );
    const count: number = sorted.length;
    if (count <= 1) {
        return sorted;
    }

    const { dependents, inDegree, targetIndicesByLower } =
        buildEventTargetIndex(sorted);

    const edgeKeys: Set<string> = new Set<string>();
    for (let u: number = 0; u < count; u += 1) {
        const evt: QueuedVaultEvent | undefined = sorted[u];
        if (evt === undefined) {
            continue;
        }
        for (const ancestor of util.getFolderLevels(evt.path, false)) {
            const ancestorIndices: number[] | undefined =
                targetIndicesByLower.get(ancestor.toLowerCase());
            if (ancestorIndices !== undefined) {
                for (const aIdx of ancestorIndices) {
                    addGraphEdge(aIdx, u, dependents, inDegree, edgeKeys);
                }
            }
        }
        if (evt.type === "rename" && evt.oldPath !== undefined) {
            const blockedTargets: number[] | undefined =
                targetIndicesByLower.get(evt.oldPath.toLowerCase());
            if (blockedTargets !== undefined) {
                for (const v of blockedTargets) {
                    addGraphEdge(u, v, dependents, inDegree, edgeKeys);
                }
            }
        }
    }

    if (edgeKeys.size === 0) {
        return sorted;
    }

    const scheduled: boolean[] = new Array<boolean>(count).fill(false);
    const ordered: QueuedVaultEvent[] = [];
    for (let step: number = 0; step < count; step += 1) {
        let nextIdx: number = -1;
        let fallbackIdx: number = -1;
        for (let i: number = 0; i < count; i += 1) {
            if (scheduled[i]) {
                continue;
            }
            if (fallbackIdx === -1) {
                fallbackIdx = i;
            }
            if ((inDegree[i] ?? 0) === 0) {
                nextIdx = i;
                break;
            }
        }
        const chosen: number = nextIdx !== -1 ? nextIdx : fallbackIdx;
        if (chosen === -1) {
            break;
        }
        scheduled[chosen] = true;
        const chosenEvt: QueuedVaultEvent | undefined = sorted[chosen];
        if (chosenEvt !== undefined) {
            ordered.push(chosenEvt);
        }
        for (const dep of dependents[chosen] ?? []) {
            inDegree[dep] = Math.max(0, (inDegree[dep] ?? 0) - 1);
        }
    }
    return ordered;
}

function partitionPhase2FileWaves(
    events: ReadonlyArray<QueuedVaultEvent>
): QueuedVaultEvent[][] {
    const count: number = events.length;
    if (count === 0) {
        return [];
    }
    if (count === 1) {
        const single: QueuedVaultEvent | undefined = events[0];
        return single !== undefined ? [[single]] : [];
    }

    const { dependents, inDegree, targetIndicesByLower } =
        buildEventTargetIndex(events);

    const edgeKeys: Set<string> = new Set<string>();
    for (const indices of targetIndicesByLower.values()) {
        for (let k: number = 0; k + 1 < indices.length; k += 1) {
            const prevIdx: number | undefined = indices[k];
            const nextIdx: number | undefined = indices[k + 1];
            if (prevIdx !== undefined && nextIdx !== undefined) {
                addGraphEdge(prevIdx, nextIdx, dependents, inDegree, edgeKeys);
            }
        }
    }
    for (let u: number = 0; u < count; u += 1) {
        const evt: QueuedVaultEvent | undefined = events[u];
        if (
            evt === undefined ||
            evt.type !== "rename" ||
            evt.oldPath === undefined
        ) {
            continue;
        }
        const blockedTargets: number[] | undefined = targetIndicesByLower.get(
            evt.oldPath.toLowerCase()
        );
        if (blockedTargets !== undefined) {
            for (const v of blockedTargets) {
                addGraphEdge(u, v, dependents, inDegree, edgeKeys);
            }
        }
    }

    if (edgeKeys.size === 0) {
        return [[...events]];
    }

    const scheduled: boolean[] = new Array<boolean>(count).fill(false);
    const waves: QueuedVaultEvent[][] = [];
    let remaining: number = count;
    while (remaining > 0) {
        const readyIndices: number[] = [];
        let fallbackIdx: number = -1;
        for (let i: number = 0; i < count; i += 1) {
            if (scheduled[i]) {
                continue;
            }
            if (fallbackIdx === -1) {
                fallbackIdx = i;
            }
            if ((inDegree[i] ?? 0) === 0) {
                readyIndices.push(i);
            }
        }
        if (readyIndices.length === 0) {
            if (fallbackIdx === -1) {
                break;
            }
            readyIndices.push(fallbackIdx);
        }
        const wave: QueuedVaultEvent[] = [];
        for (const idx of readyIndices) {
            scheduled[idx] = true;
            remaining -= 1;
            const evt: QueuedVaultEvent | undefined = events[idx];
            if (evt !== undefined) {
                wave.push(evt);
            }
        }
        for (const idx of readyIndices) {
            for (const dep of dependents[idx] ?? []) {
                inDegree[dep] = Math.max(0, (inDegree[dep] ?? 0) - 1);
            }
        }
        if (wave.length > 0) {
            waves.push(wave);
        }
    }
    return waves;
}

function recordOversizedFileWarning(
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

function resolveCanonicalPath(
    normalizedPath: string,
    canonicalPathByLower: Map<string, string>
): string {
    const lowerFull: string = normalizedPath.toLowerCase();
    const direct: string | undefined = canonicalPathByLower.get(lowerFull);
    if (direct !== undefined) {
        return direct;
    }
    const parts: string[] = normalizedPath.split("/");
    let current: string = "";
    let currentLower: string = "";
    for (let i: number = 0; i < parts.length; i += 1) {
        const part: string = parts[i] ?? "";
        const candidate: string = i === 0 ? part : `${current}/${part}`;
        const lowerCandidate: string =
            i === 0 ? part.toLowerCase() : `${currentLower}/${part.toLowerCase()}`;
        const existing: string | undefined =
            canonicalPathByLower.get(lowerCandidate);
        if (existing !== undefined) {
            current = existing;
        } else {
            current = candidate;
            canonicalPathByLower.set(lowerCandidate, current);
        }
        currentLower = lowerCandidate;
    }
    return current;
}

function resolveLocalFsPath(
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

function resolveLocalWritePath(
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
    const ancestors: string[] = util.getFolderLevels(normalizedPath, false);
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

function resolveMaxFileSizeBytes(maxFileSizeMB: unknown): number {
    return resolveMaxFileSizeMB(maxFileSizeMB) * BYTES_PER_MB;
}

function resolveMaxFileSizeMB(value: unknown): number {
    if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
        return Math.min(MAX_USER_FILE_SIZE_MB, Math.floor(value));
    }
    return 0;
}

function resolveMaxWalkItems(rawLimit?: number): number {
    if (
        rawLimit !== undefined &&
        Number.isFinite(rawLimit) &&
        rawLimit >= 1
    ) {
        return Math.min(util.MAX_WALK_ITEMS, Math.floor(rawLimit));
    }
    return util.MAX_WALK_ITEMS;
}

function resolveRemotePathCasing(
    normalizedPath: string,
    remoteMap?: ReadonlyMap<string, RemoteItem>,
    remoteDirCasingByLower?: ReadonlyMap<string, string>
): string {
    if (remoteMap !== undefined) {
        const directRemote: RemoteItem | undefined = remoteMap.get(normalizedPath);
        if (directRemote !== undefined) {
            const normDirect: string = util.normalizeVaultPath(directRemote.path);
            if (normDirect !== "") {
                return normDirect;
            }
        }
    }
    const ancestors: string[] = util.getFolderLevels(normalizedPath, false);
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

class OversizedFileSkipError extends Error {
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

export class SyncEngine {
    private readonly client: WebDavClient;
    private readonly configDir: string;
    private readonly confirmMassDeletion: MassDeletionConfirmHandler | null;
    private conflictPromptQueue: Promise<void> = Promise.resolve();
    private readonly fileManager: FileManager | null;
    private readonly onLocalMutation: ((path: string) => void) | null;
    private readonly planReservedConflictPaths: Set<string> = new Set<string>();
    private readonly progressReporter: ProgressReporter | null;
    private readonly resolveConflictInteractive: ConflictResolutionHandler | null;
    private readonly settings: VaultDavSettings;
    private readonly stateStore: SyncStateStore;
    private readonly vault: Vault;

    public constructor(
        vault: Vault,
        client: WebDavClient,
        stateStore: SyncStateStore,
        settings: VaultDavSettings,
        progressReporter: ProgressReporter | null = null,
        onLocalMutation: ((path: string) => void) | null = null,
        confirmMassDeletion: MassDeletionConfirmHandler | null = null,
        resolveConflictInteractive: ConflictResolutionHandler | null = null,
        fileManager: FileManager | null = null
    ) {
        this.vault = vault;
        const rawConfigDir: string =
            typeof vault.configDir === "string" ? vault.configDir : "";
        if (rawConfigDir !== "") {
            const normalizedConfigDir: string =
                util.normalizeVaultPath(rawConfigDir);
            if (normalizedConfigDir === "") {
                throw new Error(`Invalid Obsidian configDir: ${rawConfigDir}`);
            }
            this.configDir = normalizedConfigDir;
        } else {
            this.configDir = "";
        }
        this.client = client;
        this.stateStore = stateStore;
        this.settings = settings;
        this.progressReporter = progressReporter;
        this.onLocalMutation = onLocalMutation;
        this.confirmMassDeletion = confirmMassDeletion;
        this.resolveConflictInteractive = resolveConflictInteractive;
        this.fileManager = fileManager;
    }

    private assertWithinMaxFileSize(path: string, size: number): void {
        const maxFileSizeBytes: number = this.getMaxFileSizeBytes();
        if (exceedsMaxFileSize(size, maxFileSizeBytes)) {
            throw new OversizedFileSkipError(path, size);
        }
    }

    private buildTargetedDeletePlan(
        phase3FileDeletes: ReadonlyArray<QueuedVaultEvent>,
        timestamp: number,
        maxFileSizeBytes: number = 0
    ): SyncPlan {
        const seenLower: Set<string> = new Set<string>();
        const actions: SyncAction[] = [];
        for (const event of phase3FileDeletes) {
            const normalizedPath: string = util.normalizeVaultPath(event.path);
            if (normalizedPath === "") {
                continue;
            }
            const lowerPath: string = normalizedPath.toLowerCase();
            if (seenLower.has(lowerPath)) {
                continue;
            }
            const record: SyncStateRecord | undefined =
                this.stateStore.getRecord(normalizedPath);
            if (
                record === undefined ||
                record.isDirectory ||
                exceedsMaxFileSize(record.size, maxFileSizeBytes)
            ) {
                continue;
            }
            seenLower.add(lowerPath);
            actions.push({
                depth: 0,
                isDirectory: false,
                path: normalizedPath,
                type: "delete_remote"
            });
        }
        return {
            actions,
            timestamp,
            warnings: []
        };
    }

    public async createLocalDirectory(
        path: string,
        fsPath?: string,
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>
    ): Promise<void> {
        util.throwIfAborted(signal);
        const normalizedPath: string = util.normalizeVaultPath(path);
        if (
            normalizedPath === "" ||
            util.isExcludedPath(normalizedPath, this.configDir, customMatchers)
        ) {
            throw new Error(`Local mkdir refused on invalid or excluded path: ${path}`);
        }
        let levels: string[] = util.getFolderLevels(normalizedPath, true);
        if (
            fsPath !== undefined &&
            fsPath !== "" &&
            !util.hasControlChars(fsPath) &&
            !fsPath.includes("\\")
        ) {
            const normFsPath: string = util.normalizeVaultPath(fsPath);
            if (
                normFsPath !== "" &&
                (normFsPath === normalizedPath ||
                    normFsPath.toLowerCase() === normalizedPath.toLowerCase())
            ) {
                const rawParts: string[] = fsPath
                    .split("/")
                    .filter((part: string) => part !== "");
                const fsLevels: string[] = [];
                for (let i: number = 1; i <= rawParts.length; i += 1) {
                    fsLevels.push(rawParts.slice(0, i).join("/"));
                }
                if (fsLevels.length > 0) {
                    levels = fsLevels;
                }
            }
        }
        for (const folder of levels) {
            util.throwIfAborted(signal);
            const exists: boolean = await this.vault.adapter.exists(folder);
            if (!exists) {
                util.throwIfAborted(signal);
                await this.vault.adapter.mkdir(folder);
                this.notifyLocalMutation(folder);
            }
        }
    }

    public async deleteLocalItem(
        path: string,
        isDirectory: boolean,
        fsPath?: string,
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>
    ): Promise<void> {
        util.throwIfAborted(signal);
        const normalizedPath: string = util.normalizeVaultPath(path);
        if (
            normalizedPath === "" ||
            util.isExcludedPath(normalizedPath, this.configDir, customMatchers)
        ) {
            throw new Error(`Local delete refused on invalid or excluded path: ${path}`);
        }
        const safeFsPath: string = resolveLocalFsPath(
            normalizedPath,
            undefined,
            fsPath
        );
        let targetPath: string = normalizedPath;
        let exists: boolean = await this.vault.adapter.exists(targetPath);
        util.throwIfAborted(signal);
        if (!exists && safeFsPath !== normalizedPath) {
            exists = await this.vault.adapter.exists(safeFsPath);
            util.throwIfAborted(signal);
            if (exists) {
                targetPath = safeFsPath;
            }
        }
        if (!exists) {
            return;
        }
        if (typeof this.vault.adapter.stat === "function") {
            const targetStat: Stat | null = await this.vault.adapter.stat(
                targetPath
            );
            util.throwIfAborted(signal);
            if (targetStat !== null) {
                if (!isDirectory && targetStat.type === "folder") {
                    throw new Error(
                        `Local file delete refused because target is a directory: ${normalizedPath}`
                    );
                }
                if (isDirectory && targetStat.type === "file") {
                    throw new Error(
                        `Local directory delete refused because target is a file: ${normalizedPath}`
                    );
                }
            }
        }
        if (isDirectory && typeof this.vault.adapter.list === "function") {
            const listed: ListedFiles = await this.vault.adapter.list(targetPath);
            util.throwIfAborted(signal);
            if (listed.files.length > 0 || listed.folders.length > 0) {
                throw new Error(
                    `ENOTEMPTY: Local directory not empty: ${normalizedPath}`
                );
            }
        }
        util.throwIfAborted(signal);
        if (
            await this.tryNativeTrashLocalItem(
                targetPath,
                normalizedPath,
                isDirectory,
                signal,
                customMatchers
            )
        ) {
            return;
        }
        if (typeof this.vault.adapter.trashLocal === "function") {
            await this.vault.adapter.trashLocal(targetPath);
            this.notifyLocalMutation(targetPath);
            return;
        }
        if (isDirectory) {
            await this.vault.adapter.rmdir(targetPath, false);
        } else {
            await this.vault.adapter.remove(targetPath);
        }
        this.notifyLocalMutation(targetPath);
    }

    private async downloadContent(
        remoteDownloadPath: string,
        progressLabelPath: string,
        remoteSize: number,
        fileIndex: number,
        totalFiles: number,
        remoteEtag?: string,
        signal?: AbortSignal
    ): Promise<DownloadedFile> {
        util.throwIfAborted(signal);
        this.assertWithinMaxFileSize(progressLabelPath, remoteSize);
        if (
            Number.isFinite(remoteSize) &&
            remoteSize > MAX_CHUNKED_FILE_SIZE_BYTES
        ) {
            throw new Error(
                `Download refused on oversized file (${remoteSize} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${progressLabelPath}`
            );
        }
        if (
            Number.isFinite(remoteSize) &&
            remoteSize > PARALLEL_DOWNLOAD_THRESHOLD_BYTES
        ) {
            const chunkedBuffer: ArrayBuffer =
                await this.client.downloadFileChunked(
                    remoteDownloadPath,
                    remoteSize,
                    (chunkIndex: number, totalChunks: number): void => {
                        if (this.progressReporter !== null && !signal?.aborted) {
                            this.progressReporter.reportProgress(
                                formatTransferProgress(
                                    "Downloading",
                                    progressLabelPath,
                                    fileIndex,
                                    totalFiles,
                                    chunkIndex,
                                    totalChunks
                                )
                            );
                        }
                    },
                    remoteEtag,
                    signal
                );
            util.throwIfAborted(signal);
            this.assertWithinMaxFileSize(
                progressLabelPath,
                chunkedBuffer.byteLength
            );
            if (chunkedBuffer.byteLength > MAX_CHUNKED_FILE_SIZE_BYTES) {
                throw new Error(
                    `Download refused on oversized file (${chunkedBuffer.byteLength} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${progressLabelPath}`
                );
            }
            return {
                content: chunkedBuffer,
                etag: util.normalizeEtag(remoteEtag),
                mtime: 0
            };
        }
        if (this.progressReporter !== null && !signal?.aborted) {
            this.progressReporter.reportProgress(
                formatTransferProgress(
                    "Downloading",
                    progressLabelPath,
                    fileIndex,
                    totalFiles
                )
            );
        }
        const downloaded: DownloadedFile =
            typeof this.client.downloadFileWithMetadata === "function"
                ? await this.client.downloadFileWithMetadata(
                      remoteDownloadPath,
                      signal
                  )
                : {
                      content: await this.client.downloadFile(
                          remoteDownloadPath,
                          signal
                      ),
                      etag: "",
                      mtime: 0
                  };
        util.throwIfAborted(signal);
        this.assertWithinMaxFileSize(
            progressLabelPath,
            downloaded.content.byteLength
        );
        if (downloaded.content.byteLength > MAX_CHUNKED_FILE_SIZE_BYTES) {
            throw new Error(
                `Download refused on oversized file (${downloaded.content.byteLength} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${progressLabelPath}`
            );
        }
        return downloaded;
    }

    private async enforceMassDeletionGuard(
        risk: MassDeletionSummary,
        result: SyncResult,
        signal?: AbortSignal
    ): Promise<"allow" | "aborted" | "cancelled"> {
        if (this.confirmMassDeletion === null) {
            const message: string = "Mass deletion aborted by safety guard.";
            result.aborted = true;
            result.errors.push(message);
            result.summary.errors += 1;
            result.events.push({
                kind: "error",
                message
            });
            return "aborted";
        }
        let confirmed: boolean = false;
        try {
            confirmed = await this.confirmMassDeletion(risk, signal);
        } catch (err: unknown) {
            if (isSyncCancelledError(err) || isSignalAborted(signal)) {
                result.cancelled = true;
                return "cancelled";
            }
            const msg: string =
                "Mass deletion confirmation failed: " +
                redactSensitiveText(
                    err instanceof Error ? err.message : String(err)
                );
            result.aborted = true;
            result.errors.push(msg);
            result.summary.errors += 1;
            result.events.push({
                kind: "error",
                message: msg
            });
            return "aborted";
        }
        if (isSignalAborted(signal)) {
            result.cancelled = true;
            return "cancelled";
        }
        if (confirmed !== true) {
            const message: string = "Mass deletion aborted by user.";
            result.aborted = true;
            result.events.push({
                kind: "warning",
                message
            });
            result.summary.warnings += 1;
            return "aborted";
        }
        return "allow";
    }

    private async ensureRemoteAncestors(
        normalizedPath: string,
        ctx: TargetedSyncContext
    ): Promise<void> {
        for (const ancestor of util.getFolderLevels(normalizedPath, false)) {
            util.throwIfAborted(ctx.signal);
            if (this.stateStore.getRecord(ancestor)?.isDirectory === true) {
                continue;
            }
            const lowerAncestor: string = ancestor.toLowerCase();
            const existingPromise: Promise<void> | undefined =
                ctx.ensuredRemoteDirPromisesLower.get(lowerAncestor);
            if (existingPromise !== undefined) {
                await existingPromise;
                continue;
            }
            const ensureTask: Promise<void> = (async (): Promise<void> => {
                const remoteAncestorPath: string = resolveRemotePathCasing(
                    ancestor,
                    undefined,
                    ctx.remoteDirCasingByLower
                );
                await this.client.createDirectory(
                    remoteAncestorPath,
                    ctx.signal
                );
                addTaintedDirectoryChain(ctx.taintedDirsLower, ancestor, true);
                ctx.remoteDirCasingByLower.set(
                    lowerAncestor,
                    remoteAncestorPath
                );
                this.stateStore.upsertRecord({
                    etag: "",
                    isDirectory: true,
                    lastSyncTime: ctx.now,
                    localMtime: util.toSecondPrecision(ctx.now),
                    path: ancestor,
                    remoteMtime: util.toSecondPrecision(ctx.now),
                    size: 0
                });
                ctx.result.summary.dirsCreatedRemote += 1;
                ctx.result.events.push({
                    isDirectory: true,
                    kind: "create_remote_dir",
                    path: ancestor
                });
            })();
            ctx.ensuredRemoteDirPromisesLower.set(lowerAncestor, ensureTask);
            try {
                await ensureTask;
            } catch (err: unknown) {
                if (
                    ctx.ensuredRemoteDirPromisesLower.get(lowerAncestor) ===
                    ensureTask
                ) {
                    ctx.ensuredRemoteDirPromisesLower.delete(lowerAncestor);
                }
                throw err;
            }
        }
    }

    public async executeConflict(
        action: SyncAction,
        localMap: ReadonlyMap<string, LocalItem>,
        remoteMap: ReadonlyMap<string, RemoteItem>,
        existingPaths: Set<string>,
        now: number,
        fileIndex: number = 1,
        totalFiles: number = 1,
        remoteDirCasingByLower?: ReadonlyMap<string, string>,
        localDirFsPathByLower?: ReadonlyMap<string, string>,
        existingLowerPaths?: Set<string>,
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>
    ): Promise<ConflictOutcome | null> {
        const normalizedPath: string = util.normalizeVaultPath(action.path);
        if (
            normalizedPath === "" ||
            util.isExcludedPath(normalizedPath, this.configDir, customMatchers)
        ) {
            throw new Error(
                `Conflict resolution refused on invalid or excluded path: ${action.path}`
            );
        }
        const local: LocalItem | undefined = localMap.get(normalizedPath);
        const remote: RemoteItem | undefined = remoteMap.get(normalizedPath);
        if (local === undefined || remote === undefined) {
            return null;
        }
        if (local.isDirectory || remote.isDirectory) {
            throw new Error(
                `Conflict resolution refused on directory path: ${normalizedPath}`
            );
        }

        util.throwIfAborted(signal);
        const conflictOversizedSize: number | null = getOversizedFileSize(
            local,
            remote,
            this.getMaxFileSizeBytes()
        );
        if (conflictOversizedSize !== null) {
            throw new OversizedFileSkipError(
                normalizedPath,
                conflictOversizedSize
            );
        }

        if (this.settings.conflictStrategy === "newest_wins") {
            if (
                util.toSecondPrecision(local.mtime) >=
                util.toSecondPrecision(remote.mtime)
            ) {
                const uploadedSize: number = await this.executeUpload(
                    normalizedPath,
                    localMap,
                    now,
                    fileIndex,
                    totalFiles,
                    remoteMap,
                    remoteDirCasingByLower,
                    signal,
                    customMatchers
                );
                return {
                    bytesDownloaded: 0,
                    bytesUploaded: uploadedSize,
                    resolution: "newest_wins_local",
                    size: uploadedSize
                };
            } else {
                const downloadedSize: number = await this.executeDownload(
                    normalizedPath,
                    remoteMap,
                    now,
                    fileIndex,
                    totalFiles,
                    localMap,
                    localDirFsPathByLower,
                    signal,
                    customMatchers
                );
                return {
                    bytesDownloaded: downloadedSize,
                    bytesUploaded: 0,
                    resolution: "newest_wins_remote",
                    size: downloadedSize
                };
            }
        }

        if (
            Number.isFinite(local.size) &&
            local.size > MAX_CHUNKED_FILE_SIZE_BYTES
        ) {
            throw new Error(
                `Conflict resolution refused on oversized local file (${local.size} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${normalizedPath}`
            );
        }
        if (
            Number.isFinite(remote.size) &&
            remote.size > MAX_CHUNKED_FILE_SIZE_BYTES
        ) {
            throw new Error(
                `Conflict resolution refused on oversized remote file (${remote.size} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${normalizedPath}`
            );
        }

        util.throwIfAborted(signal);
        const localReadPath: string = resolveLocalFsPath(normalizedPath, local);
        if (typeof this.vault.adapter.stat === "function") {
            const preReadStat: Stat | null =
                await this.vault.adapter.stat(localReadPath);
            util.throwIfAborted(signal);
            if (preReadStat !== null) {
                if (preReadStat.type === "folder") {
                    throw new Error(
                        `Conflict resolution refused on directory path: ${normalizedPath}`
                    );
                }
                this.assertWithinMaxFileSize(normalizedPath, preReadStat.size);
                if (
                    Number.isFinite(preReadStat.size) &&
                    preReadStat.size > MAX_CHUNKED_FILE_SIZE_BYTES
                ) {
                    throw new Error(
                        `Conflict resolution refused on oversized local file (${preReadStat.size} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${normalizedPath}`
                    );
                }
            }
        }
        const remoteDownloadPath: string =
            util.normalizeVaultPath(remote.path) || normalizedPath;

        const [localResult, remoteResult]: [
            PromiseSettledResult<ArrayBuffer>,
            PromiseSettledResult<DownloadedFile>
        ] = await Promise.allSettled([
            this.vault.adapter.readBinary(localReadPath),
            this.downloadContent(
                remoteDownloadPath,
                normalizedPath,
                remote.size,
                fileIndex,
                totalFiles,
                remote.etag,
                signal
            )
        ]);
        if (
            signal?.aborted === true ||
            (localResult.status === "rejected" &&
                isSyncCancelledError(localResult.reason)) ||
            (remoteResult.status === "rejected" &&
                isSyncCancelledError(remoteResult.reason))
        ) {
            throw new SyncCancelledError();
        }
        if (localResult.status === "rejected") {
            throw localResult.reason;
        }
        if (remoteResult.status === "rejected") {
            if (isOversizedFileSkipError(remoteResult.reason)) {
                throw new OversizedFileSkipError(
                    normalizedPath,
                    Math.max(
                        localResult.value.byteLength,
                        remoteResult.reason.fileSize
                    )
                );
            }
            throw remoteResult.reason;
        }
        const localBuffer: ArrayBuffer = localResult.value;
        const downloadedRemote: DownloadedFile = remoteResult.value;
        util.throwIfAborted(signal);

        const remoteBuffer: ArrayBuffer = downloadedRemote.content;
        const effectiveRemoteEtag: string =
            downloadedRemote.etag !== ""
                ? downloadedRemote.etag
                : util.normalizeEtag(remote.etag);
        const effectiveRemoteMtime: number =
            downloadedRemote.mtime > 0
                ? downloadedRemote.mtime
                : util.toSecondPrecision(remote.mtime);

        const conflictMaxFileSizeBytes: number = this.getMaxFileSizeBytes();
        if (
            exceedsMaxFileSize(localBuffer.byteLength, conflictMaxFileSizeBytes) ||
            exceedsMaxFileSize(remoteBuffer.byteLength, conflictMaxFileSizeBytes)
        ) {
            throw new OversizedFileSkipError(
                normalizedPath,
                Math.max(localBuffer.byteLength, remoteBuffer.byteLength)
            );
        }

        if (
            localBuffer.byteLength > MAX_CHUNKED_FILE_SIZE_BYTES ||
            remoteBuffer.byteLength > MAX_CHUNKED_FILE_SIZE_BYTES
        ) {
            throw new Error(
                `Conflict resolution refused on oversized file buffer: ${normalizedPath}`
            );
        }

        if (
            localBuffer.byteLength === remoteBuffer.byteLength &&
            util.areArrayBuffersEqual(localBuffer, remoteBuffer)
        ) {
            this.stateStore.upsertRecord({
                etag: effectiveRemoteEtag,
                isDirectory: false,
                lastSyncTime: now,
                localMtime: util.toSecondPrecision(local.mtime),
                path: normalizedPath,
                remoteMtime: effectiveRemoteMtime,
                size: remoteBuffer.byteLength
            });
            return {
                bytesDownloaded: remoteBuffer.byteLength,
                bytesUploaded: 0,
                resolution: "identical",
                size: remoteBuffer.byteLength
            };
        }

        if (
            this.settings.conflictStrategy === "interactive" &&
            this.resolveConflictInteractive !== null
        ) {
            const safeLocalMtime: number = util.toSecondPrecision(local.mtime);
            const decision: ConflictResolutionDecision =
                await this.promptInteractiveConflict(
                    this.resolveConflictInteractive,
                    {
                        localContent: localBuffer,
                        localMtime: safeLocalMtime,
                        localSize: localBuffer.byteLength,
                        path: normalizedPath,
                        remoteContent: remoteBuffer,
                        remoteMtime: effectiveRemoteMtime,
                        remoteSize: remoteBuffer.byteLength
                    },
                    signal
                );
            const interactiveOutcome: ConflictOutcome | null =
                await this.executeInteractiveConflictChoice(
                    decision,
                    normalizedPath,
                    localReadPath,
                    localBuffer,
                    safeLocalMtime,
                    remoteBuffer,
                    effectiveRemoteEtag,
                    effectiveRemoteMtime,
                    remoteMap,
                    now,
                    fileIndex,
                    totalFiles,
                    remoteDirCasingByLower,
                    signal
                );
            if (interactiveOutcome !== null) {
                return interactiveOutcome;
            }
        }

        existingPaths.add(normalizedPath);
        existingLowerPaths?.add(normalizedPath.toLowerCase());
        const normalizedPlannedConflict: string =
            action.conflictCopyPath !== undefined
                ? util.normalizeVaultPath(action.conflictCopyPath)
                : "";
        const plannedConflictLower: string =
            normalizedPlannedConflict.toLowerCase();
        const isPlannedConflictTaken: boolean =
            existingLowerPaths !== undefined
                ? existingLowerPaths.has(plannedConflictLower)
                : hasCaseInsensitivePath(existingPaths, normalizedPlannedConflict);
        const canUsePlannedConflictPath: boolean =
            normalizedPlannedConflict !== "" &&
            plannedConflictLower !== normalizedPath.toLowerCase() &&
            !util.isExcludedPath(normalizedPlannedConflict, this.configDir) &&
            (this.planReservedConflictPaths.delete(normalizedPlannedConflict) ||
                !isPlannedConflictTaken);
        const conflictPath: string = canUsePlannedConflictPath
            ? normalizedPlannedConflict
            : util.getConflictPath(
                  normalizedPath,
                  now,
                  existingPaths,
                  existingLowerPaths
              );
        existingPaths.add(conflictPath);
        existingLowerPaths?.add(conflictPath.toLowerCase());

        const localConflictWritePath: string = resolveLocalWritePath(
            conflictPath,
            localMap,
            localDirFsPathByLower
        );
        const parentDir: string = getNormalizedParentPath(conflictPath);
        if (parentDir !== "") {
            const parentFsDir: string = getNormalizedParentPath(
                localConflictWritePath
            );
            await this.createLocalDirectory(
                parentDir,
                parentFsDir,
                signal,
                customMatchers
            );
            util.throwIfAborted(signal);
        }

        const safeLocalMtime: number = util.toSecondPrecision(local.mtime);
        const conflictWriteOptions: DataWriteOptions | undefined =
            buildWriteOptions(safeLocalMtime, local.ctime);
        await this.vault.adapter.writeBinary(
            localConflictWritePath,
            localBuffer,
            conflictWriteOptions
        );
        this.notifyLocalMutation(conflictPath);
        const remoteConflictPath: string = resolveRemotePathCasing(
            conflictPath,
            remoteMap,
            remoteDirCasingByLower
        );
        const uploadedConflict: RemoteItem = await this.uploadContent(
            remoteConflictPath,
            localBuffer,
            safeLocalMtime,
            fileIndex,
            totalFiles,
            signal
        );
        const conflictStat: Stat | null = await this.vault.adapter.stat(
            localConflictWritePath
        );
        const resolvedConflictMtime: number =
            conflictStat !== null &&
            Number.isFinite(conflictStat.mtime) &&
            conflictStat.mtime > 0
                ? util.toSecondPrecision(conflictStat.mtime)
                : safeLocalMtime;

        this.stateStore.upsertRecord({
            etag: util.normalizeEtag(uploadedConflict.etag),
            isDirectory: false,
            lastSyncTime: now,
            localMtime: resolvedConflictMtime,
            path: conflictPath,
            remoteMtime: util.toSecondPrecision(uploadedConflict.mtime),
            size: localBuffer.byteLength
        });

        const mainWriteOptions: DataWriteOptions | undefined =
            buildWriteOptions(effectiveRemoteMtime);
        await this.vault.adapter.writeBinary(
            localReadPath,
            remoteBuffer,
            mainWriteOptions
        );
        this.notifyLocalMutation(normalizedPath);
        const mainStat: Stat | null = await this.vault.adapter.stat(localReadPath);
        const resolvedMainMtime: number =
            mainStat !== null && Number.isFinite(mainStat.mtime) && mainStat.mtime > 0
                ? util.toSecondPrecision(mainStat.mtime)
                : effectiveRemoteMtime;

        this.stateStore.upsertRecord({
            etag: effectiveRemoteEtag,
            isDirectory: false,
            lastSyncTime: now,
            localMtime: resolvedMainMtime,
            path: normalizedPath,
            remoteMtime: effectiveRemoteMtime,
            size: remoteBuffer.byteLength
        });
        return {
            bytesDownloaded: remoteBuffer.byteLength,
            bytesUploaded: localBuffer.byteLength,
            conflictCopyPath: conflictPath,
            resolution: "keep_both",
            size: localBuffer.byteLength
        };
    }

    public async executeDownload(
        path: string,
        remoteMap: ReadonlyMap<string, RemoteItem>,
        now: number,
        fileIndex: number = 1,
        totalFiles: number = 1,
        localMap?: ReadonlyMap<string, LocalItem>,
        localDirFsPathByLower?: ReadonlyMap<string, string>,
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>
    ): Promise<number> {
        const normalizedPath: string = util.normalizeVaultPath(path);
        if (
            normalizedPath === "" ||
            util.isExcludedPath(normalizedPath, this.configDir, customMatchers)
        ) {
            throw new Error(`Download refused on invalid or excluded path: ${path}`);
        }
        const remote: RemoteItem | undefined = remoteMap.get(normalizedPath);
        if (remote?.isDirectory === true) {
            throw new Error(`Download refused on directory path: ${normalizedPath}`);
        }
        util.throwIfAborted(signal);
        const remoteDownloadPath: string =
            remote !== undefined
                ? util.normalizeVaultPath(remote.path) || normalizedPath
                : normalizedPath;
        const remoteSize: number =
            remote !== undefined && Number.isFinite(remote.size) ? remote.size : 0;
        this.assertWithinMaxFileSize(normalizedPath, remoteSize);
        const downloaded: DownloadedFile = await this.downloadContent(
            remoteDownloadPath,
            normalizedPath,
            remoteSize,
            fileIndex,
            totalFiles,
            remote?.etag,
            signal
        );
        util.throwIfAborted(signal);
        const content: ArrayBuffer = downloaded.content;
        this.assertWithinMaxFileSize(normalizedPath, content.byteLength);
        const localWritePath: string = resolveLocalWritePath(
            normalizedPath,
            localMap,
            localDirFsPathByLower
        );
        const parentDir: string = getNormalizedParentPath(normalizedPath);
        if (parentDir !== "") {
            const parentFsDir: string = getNormalizedParentPath(localWritePath);
            await this.createLocalDirectory(
                parentDir,
                parentFsDir,
                signal,
                customMatchers
            );
            util.throwIfAborted(signal);
        }

        const targetMtime: number =
            downloaded.mtime > 0
                ? downloaded.mtime
                : util.toSecondPrecision(remote?.mtime ?? now);
        const effectiveEtag: string =
            downloaded.etag !== ""
                ? downloaded.etag
                : util.normalizeEtag(remote?.etag);
        const writeOptions: DataWriteOptions | undefined =
            buildWriteOptions(targetMtime);
        await this.vault.adapter.writeBinary(
            localWritePath,
            content,
            writeOptions
        );
        this.notifyLocalMutation(normalizedPath);
        const localStat: Stat | null = await this.vault.adapter.stat(localWritePath);
        const resolvedLocalMtime: number =
            localStat !== null &&
            Number.isFinite(localStat.mtime) &&
            localStat.mtime > 0
                ? util.toSecondPrecision(localStat.mtime)
                : targetMtime;

        this.stateStore.upsertRecord({
            etag: effectiveEtag,
            isDirectory: false,
            lastSyncTime: now,
            localMtime: resolvedLocalMtime,
            path: normalizedPath,
            remoteMtime: targetMtime,
            size: content.byteLength
        });
        return content.byteLength;
    }

    private async executeInteractiveConflictChoice(
        decision: ConflictResolutionDecision,
        normalizedPath: string,
        localReadPath: string,
        localBuffer: ArrayBuffer,
        safeLocalMtime: number,
        remoteBuffer: ArrayBuffer,
        effectiveRemoteEtag: string,
        effectiveRemoteMtime: number,
        remoteMap: ReadonlyMap<string, RemoteItem>,
        now: number,
        fileIndex: number,
        totalFiles: number,
        remoteDirCasingByLower?: ReadonlyMap<string, string>,
        signal?: AbortSignal
    ): Promise<ConflictOutcome | null> {
        switch (decision.choice) {
            case "keep_local": {
                const remoteUploadPath: string = resolveRemotePathCasing(
                    normalizedPath,
                    remoteMap,
                    remoteDirCasingByLower
                );
                const uploaded: RemoteItem = await this.uploadContent(
                    remoteUploadPath,
                    localBuffer,
                    safeLocalMtime,
                    fileIndex,
                    totalFiles,
                    signal
                );
                this.stateStore.upsertRecord({
                    etag: util.normalizeEtag(uploaded.etag),
                    isDirectory: false,
                    lastSyncTime: now,
                    localMtime: safeLocalMtime,
                    path: normalizedPath,
                    remoteMtime: util.toSecondPrecision(uploaded.mtime),
                    size: localBuffer.byteLength
                });
                return {
                    bytesDownloaded: remoteBuffer.byteLength,
                    bytesUploaded: localBuffer.byteLength,
                    resolution: "interactive_local",
                    size: localBuffer.byteLength
                };
            }
            case "keep_remote": {
                const mainWriteOptions: DataWriteOptions | undefined =
                    buildWriteOptions(effectiveRemoteMtime);
                await this.vault.adapter.writeBinary(
                    localReadPath,
                    remoteBuffer,
                    mainWriteOptions
                );
                this.notifyLocalMutation(normalizedPath);
                const mainStat: Stat | null =
                    await this.vault.adapter.stat(localReadPath);
                const resolvedMainMtime: number =
                    mainStat !== null &&
                    Number.isFinite(mainStat.mtime) &&
                    mainStat.mtime > 0
                        ? util.toSecondPrecision(mainStat.mtime)
                        : effectiveRemoteMtime;
                this.stateStore.upsertRecord({
                    etag: effectiveRemoteEtag,
                    isDirectory: false,
                    lastSyncTime: now,
                    localMtime: resolvedMainMtime,
                    path: normalizedPath,
                    remoteMtime: effectiveRemoteMtime,
                    size: remoteBuffer.byteLength
                });
                return {
                    bytesDownloaded: remoteBuffer.byteLength,
                    bytesUploaded: 0,
                    resolution: "interactive_remote",
                    size: remoteBuffer.byteLength
                };
            }
            case "merge": {
                if (!(decision.mergedContent instanceof ArrayBuffer)) {
                    throw new Error(
                        `Interactive merge resolution missing valid ArrayBuffer content: ${normalizedPath}`
                    );
                }
                const mergedContent: ArrayBuffer = decision.mergedContent;
                this.assertWithinMaxFileSize(
                    normalizedPath,
                    mergedContent.byteLength
                );
                if (mergedContent.byteLength > MAX_CHUNKED_FILE_SIZE_BYTES) {
                    throw new Error(
                        `Interactive merge content exceeds maximum allowed size (${mergedContent.byteLength} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${normalizedPath}`
                    );
                }
                util.throwIfAborted(signal);
                const mergeMtime: number = util.toSecondPrecision(
                    Number.isFinite(now) && now > 0 ? now : Date.now()
                );
                const mergeWriteOptions: DataWriteOptions | undefined =
                    buildWriteOptions(mergeMtime);
                await this.vault.adapter.writeBinary(
                    localReadPath,
                    mergedContent,
                    mergeWriteOptions
                );
                this.notifyLocalMutation(normalizedPath);
                const mergedStat: Stat | null =
                    await this.vault.adapter.stat(localReadPath);
                const resolvedMergedMtime: number =
                    mergedStat !== null &&
                    Number.isFinite(mergedStat.mtime) &&
                    mergedStat.mtime > 0
                        ? util.toSecondPrecision(mergedStat.mtime)
                        : mergeMtime;
                util.throwIfAborted(signal);
                const remoteUploadPath: string = resolveRemotePathCasing(
                    normalizedPath,
                    remoteMap,
                    remoteDirCasingByLower
                );
                const uploaded: RemoteItem = await this.uploadContent(
                    remoteUploadPath,
                    mergedContent,
                    resolvedMergedMtime,
                    fileIndex,
                    totalFiles,
                    signal
                );
                this.stateStore.upsertRecord({
                    etag: util.normalizeEtag(uploaded.etag),
                    isDirectory: false,
                    lastSyncTime: now,
                    localMtime: resolvedMergedMtime,
                    path: normalizedPath,
                    remoteMtime: util.toSecondPrecision(uploaded.mtime),
                    size: mergedContent.byteLength
                });
                return {
                    bytesDownloaded: remoteBuffer.byteLength,
                    bytesUploaded: mergedContent.byteLength,
                    resolution: "interactive_merged",
                    size: mergedContent.byteLength
                };
            }
            case "keep_both":
                util.throwIfAborted(signal);
                return null;
            default: {
                const exhaustive: never = decision.choice;
                throw new Error(
                    `Unsupported interactive conflict choice: ${String(exhaustive)}`
                );
            }
        }
    }

    public async executePlan(
        plan: SyncPlan,
        localItems: ReadonlyArray<LocalItem>,
        remoteItems: ReadonlyArray<RemoteItem>,
        initialWarnings: ReadonlyArray<SyncLogEvent> = [],
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>
    ): Promise<SyncResult> {
        const now: number =
            Number.isFinite(plan.timestamp) && plan.timestamp > 0
                ? plan.timestamp
                : 0;
        const localMap: Map<string, LocalItem> = new Map<string, LocalItem>();
        const localLowerMap: Map<string, LocalItem> = new Map<string, LocalItem>();
        const localDirFsPathByLower: Map<string, string> = new Map<string, string>();
        for (const item of localItems) {
            const norm: string = util.normalizeVaultPath(item.path);
            if (norm !== "") {
                localMap.set(norm, item);
                const lower: string = norm.toLowerCase();
                if (!localLowerMap.has(lower)) {
                    localLowerMap.set(lower, item);
                }
                const itemFsPath: string = resolveLocalFsPath(norm, item);
                const normLevels: string[] = util.getFolderLevels(
                    norm,
                    item.isDirectory
                );
                const fsParts: string[] = itemFsPath.split("/");
                const useFsParts: boolean =
                    !itemFsPath.includes("\\") &&
                    fsParts.length === countNormalizedPathDepth(norm);
                for (let i: number = 0; i < normLevels.length; i += 1) {
                    const normFolder: string | undefined = normLevels[i];
                    if (normFolder === undefined) {
                        continue;
                    }
                    const lowerFolder: string = normFolder.toLowerCase();
                    if (!localDirFsPathByLower.has(lowerFolder)) {
                        localDirFsPathByLower.set(
                            lowerFolder,
                            useFsParts
                                ? fsParts.slice(0, i + 1).join("/")
                                : normFolder
                        );
                    }
                }
            }
        }
        const remoteMap: Map<string, RemoteItem> = new Map<string, RemoteItem>();
        const remoteLowerMap: Map<string, RemoteItem> = new Map<string, RemoteItem>();
        const remoteDirCasingByLower: Map<string, string> = new Map<string, string>();
        for (const item of remoteItems) {
            const norm: string = util.normalizeVaultPath(item.path);
            if (norm !== "") {
                remoteMap.set(norm, item);
                const lower: string = norm.toLowerCase();
                if (!remoteLowerMap.has(lower)) {
                    remoteLowerMap.set(lower, item);
                }
                for (const folderLevel of util.getFolderLevels(norm, item.isDirectory)) {
                    const lowerFolder: string = folderLevel.toLowerCase();
                    if (!remoteDirCasingByLower.has(lowerFolder)) {
                        remoteDirCasingByLower.set(lowerFolder, folderLevel);
                    }
                }
            }
        }
        for (const action of plan.actions) {
            const normActionPath: string = util.normalizeVaultPath(action.path);
            if (normActionPath === "") {
                continue;
            }
            const lowerActionPath: string = normActionPath.toLowerCase();
            if (!localMap.has(normActionPath)) {
                const matchedLocal: LocalItem | undefined =
                    localLowerMap.get(lowerActionPath);
                if (matchedLocal !== undefined) {
                    localMap.set(normActionPath, matchedLocal);
                }
            }
            if (!remoteMap.has(normActionPath)) {
                const matchedRemote: RemoteItem | undefined =
                    remoteLowerMap.get(lowerActionPath);
                if (matchedRemote !== undefined) {
                    remoteMap.set(normActionPath, matchedRemote);
                }
            }
        }

        this.planReservedConflictPaths.clear();
        const existingPaths: Set<string> = new Set<string>([
            ...localMap.keys(),
            ...remoteMap.keys()
        ]);
        const existingPathsLower: Set<string> = new Set<string>();
        for (const existingPath of existingPaths) {
            existingPathsLower.add(existingPath.toLowerCase());
        }
        for (const action of plan.actions) {
            if (action.conflictCopyPath !== undefined) {
                const normalizedConflict: string = util.normalizeVaultPath(
                    action.conflictCopyPath
                );
                const lowerConflict: string = normalizedConflict.toLowerCase();
                if (
                    normalizedConflict !== "" &&
                    !util.isExcludedPath(normalizedConflict, this.configDir) &&
                    !existingPathsLower.has(lowerConflict)
                ) {
                    existingPaths.add(normalizedConflict);
                    existingPathsLower.add(lowerConflict);
                    this.planReservedConflictPaths.add(normalizedConflict);
                }
            }
        }

        const summary: SyncRunSummary = createEmptyRunSummary();
        const events: SyncLogEvent[] = [];
        for (const warning of initialWarnings) {
            events.push({ ...warning });
            summary.warnings += 1;
        }
        if (Array.isArray(plan.warnings)) {
            for (const warning of plan.warnings) {
                events.push({ ...warning });
                summary.warnings += 1;
            }
        }
        const result: SyncResult = {
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 0,
            errors: [],
            events,
            summary,
            timestamp: now,
            uploaded: 0
        };

        if (isSignalAborted(signal)) {
            result.cancelled = true;
            return result;
        }

        const totalTrackedFiles: number = countTrackedFiles(
            this.stateStore.getAll(),
            this.configDir,
            customMatchers,
            this.getMaxFileSizeBytes()
        );
        const massDeletionRisk: MassDeletionSummary | null =
            evaluateMassDeletionRisk(
                plan,
                totalTrackedFiles,
                this.settings,
                this.configDir,
                customMatchers
            );
        if (massDeletionRisk !== null) {
            const guardOutcome: "allow" | "aborted" | "cancelled" =
                await this.enforceMassDeletionGuard(
                    massDeletionRisk,
                    result,
                    signal
                );
            if (guardOutcome !== "allow") {
                return result;
            }
        }

        const protectedDeleteDirsLower: Set<string> = new Set<string>();
        const taintedDirsLower: Set<string> = new Set<string>();
        const deletedRemotePathsLower: Set<string> = new Set<string>();
        const protectAncestors = (targetPath: string): void => {
            for (const ancestor of util.getFolderLevels(targetPath, false)) {
                protectedDeleteDirsLower.add(ancestor.toLowerCase());
            }
        };

        let cancelled: boolean = false;
        let stateDirty: boolean =
            this.stateStore.pruneExcludedRecords(customMatchers) > 0;
        for (const action of plan.actions) {
            const normActionPath: string = util.normalizeVaultPath(action.path);
            if (
                normActionPath === "" ||
                util.isExcludedPath(
                    normActionPath,
                    this.configDir,
                    customMatchers
                )
            ) {
                continue;
            }
            if (
                action.type === "noop" ||
                action.type === "upload" ||
                action.type === "download" ||
                action.type === "conflict" ||
                action.type === "create_local_dir" ||
                action.type === "create_remote_dir"
            ) {
                protectAncestors(normActionPath);
            }
            if (action.type === "prune_state") {
                this.stateStore.removeRecord(normActionPath);
                stateDirty = true;
            } else if (action.type === "noop") {
                const existing: SyncStateRecord | undefined =
                    this.stateStore.getRecord(normActionPath);
                const local: LocalItem | undefined = localMap.get(normActionPath);
                const remote: RemoteItem | undefined = remoteMap.get(normActionPath);
                if (
                    local !== undefined &&
                    remote !== undefined &&
                    local.isDirectory === remote.isDirectory
                ) {
                    const isDir: boolean = local.isDirectory;
                    const needsRefresh: boolean =
                        existing === undefined ||
                        (!isDir &&
                            isMetadataEqual(local, remote) &&
                            (isLocalModified(local, existing) ||
                                isRemoteModified(remote, existing)));
                    if (needsRefresh) {
                        this.stateStore.upsertRecord({
                            etag: isDir ? "" : util.normalizeEtag(remote.etag),
                            isDirectory: isDir,
                            lastSyncTime: now,
                            localMtime: util.toSecondPrecision(local.mtime),
                            path: normActionPath,
                            remoteMtime: util.toSecondPrecision(remote.mtime),
                            size: isDir ? 0 : remote.size
                        });
                        stateDirty = true;
                    }
                }
            }
        }
        if (stateDirty) {
            await this.stateStore.save();
        }
        if (isSignalAborted(signal)) {
            cancelled = true;
        }

        const dirCreationsByDepth: Map<number, SyncAction[]> = new Map<
            number,
            SyncAction[]
        >();
        for (const action of plan.actions) {
            if (
                action.type === "create_local_dir" ||
                action.type === "create_remote_dir"
            ) {
                const depth: number = util.getPathDepth(action.path);
                const bucket: SyncAction[] | undefined =
                    dirCreationsByDepth.get(depth);
                if (bucket !== undefined) {
                    bucket.push(action);
                } else {
                    dirCreationsByDepth.set(depth, [action]);
                }
            }
        }
        const dirDepthLevels: number[] = Array.from(dirCreationsByDepth.keys()).sort(
            (a: number, b: number) => a - b
        );

        for (const level of dirDepthLevels) {
            if (cancelled || isSignalAborted(signal)) {
                cancelled = true;
                break;
            }
            const levelActions: SyncAction[] =
                dirCreationsByDepth.get(level) ?? [];
            const tasks: Array<() => Promise<void>> = levelActions.map(
                (action: SyncAction) => async (): Promise<void> => {
                    try {
                        util.throwIfAborted(signal);
                        const normalizedDir: string = util.normalizeVaultPath(
                            action.path
                        );
                        if (
                            normalizedDir === "" ||
                            util.isExcludedPath(
                                normalizedDir,
                                this.configDir,
                                customMatchers
                            )
                        ) {
                            throw new Error(
                                `Directory creation refused on invalid or excluded path: ${action.path}`
                            );
                        }
                        if (action.type === "create_local_dir") {
                            const localDirWritePath: string = resolveLocalWritePath(
                                normalizedDir,
                                localMap,
                                localDirFsPathByLower
                            );
                            await this.createLocalDirectory(
                                normalizedDir,
                                localDirWritePath,
                                signal,
                                customMatchers
                            );
                            const lowerDir: string = normalizedDir.toLowerCase();
                            if (!localDirFsPathByLower.has(lowerDir)) {
                                localDirFsPathByLower.set(
                                    lowerDir,
                                    localDirWritePath
                                );
                            }
                            summary.dirsCreatedLocal += 1;
                            events.push({
                                isDirectory: true,
                                kind: "create_local_dir",
                                path: normalizedDir
                            });
                        } else {
                            const remoteDirPath: string = resolveRemotePathCasing(
                                normalizedDir,
                                remoteMap,
                                remoteDirCasingByLower
                            );
                            await this.client.createDirectory(
                                remoteDirPath,
                                signal
                            );
                            addTaintedDirectoryChain(
                                taintedDirsLower,
                                normalizedDir,
                                true
                            );
                            summary.dirsCreatedRemote += 1;
                            events.push({
                                isDirectory: true,
                                kind: "create_remote_dir",
                                path: normalizedDir
                            });
                        }
                        this.stateStore.upsertRecord({
                            etag: "",
                            isDirectory: true,
                            lastSyncTime: now,
                            localMtime: util.toSecondPrecision(now),
                            path: normalizedDir,
                            remoteMtime: util.toSecondPrecision(now),
                            size: 0
                        });
                    } catch (err: unknown) {
                        if (isSyncCancelledError(err)) {
                            addTaintedDirectoryChain(
                                taintedDirsLower,
                                action.path,
                                true
                            );
                            throw err;
                        }
                        addTaintedDirectoryChain(
                            taintedDirsLower,
                            action.path,
                            true
                        );
                        const msg: string =
                            err instanceof Error ? err.message : String(err);
                        const safeMsg: string = redactSensitiveText(msg);
                        log.error(`Directory creation failed for ${action.path}: ${safeMsg}`);
                        result.errors.push(`${action.path}: ${safeMsg}`);
                        summary.errors += 1;
                        events.push({
                            isDirectory: true,
                            kind: "error",
                            message: safeMsg,
                            path: util.normalizeVaultPath(action.path) || action.path
                        });
                    }
                }
            );
            try {
                await util.runConcurrent(tasks, TRANSFER_CONCURRENCY, signal);
            } catch (err: unknown) {
                if (isSyncCancelledError(err)) {
                    cancelled = true;
                    break;
                }
                throw err;
            }
            if (isSignalAborted(signal)) {
                cancelled = true;
                break;
            }
            await this.stateStore.save();
        }

        const fileDeletions: SyncAction[] = plan.actions.filter(
            (a: SyncAction) =>
                !a.isDirectory &&
                (a.type === "delete_local" || a.type === "delete_remote")
        );
        const fileDeleteTasks: Array<() => Promise<void>> = fileDeletions.map(
            (action: SyncAction) => async (): Promise<void> => {
                const normalizedPath: string = util.normalizeVaultPath(action.path);
                try {
                    util.throwIfAborted(signal);
                    if (
                        normalizedPath === "" ||
                        util.isExcludedPath(
                            normalizedPath,
                            this.configDir,
                            customMatchers
                        )
                    ) {
                        throw new Error(
                            `File deletion refused on invalid or excluded path: ${action.path}`
                        );
                    }
                    if (action.type === "delete_local") {
                        await this.deleteLocalItem(
                            normalizedPath,
                            false,
                            localMap.get(normalizedPath)?.fsPath,
                            signal,
                            customMatchers
                        );
                        result.deletedLocal += 1;
                        summary.deletedLocal += 1;
                        events.push({
                            isDirectory: false,
                            kind: "delete_local",
                            path: normalizedPath
                        });
                    } else {
                        const remoteDeletePath: string = resolveRemotePathCasing(
                            normalizedPath,
                            remoteMap,
                            remoteDirCasingByLower
                        );
                        const expectedDeleteEtag: string = util.normalizeEtag(
                            remoteMap.get(normalizedPath)?.etag ??
                                this.stateStore.getRecord(normalizedPath)?.etag
                        );
                        await this.client.deleteItem(
                            remoteDeletePath,
                            false,
                            signal,
                            expectedDeleteEtag !== ""
                                ? expectedDeleteEtag
                                : undefined
                        );
                        addTaintedDirectoryChain(
                            taintedDirsLower,
                            normalizedPath,
                            false
                        );
                        deletedRemotePathsLower.add(normalizedPath.toLowerCase());
                        result.deletedRemote += 1;
                        summary.deletedRemote += 1;
                        events.push({
                            isDirectory: false,
                            kind: "delete_remote",
                            path: normalizedPath
                        });
                    }
                    this.stateStore.removeRecord(normalizedPath);
                } catch (err: unknown) {
                    if (isSyncCancelledError(err)) {
                        if (normalizedPath !== "") {
                            protectAncestors(normalizedPath);
                        }
                        addTaintedDirectoryChain(
                            taintedDirsLower,
                            normalizedPath || action.path,
                            false
                        );
                        throw err;
                    }
                    if (normalizedPath !== "") {
                        protectAncestors(normalizedPath);
                    }
                    addTaintedDirectoryChain(
                        taintedDirsLower,
                        normalizedPath || action.path,
                        false
                    );
                    const msg: string =
                        err instanceof Error ? err.message : String(err);
                    const safeMsg: string = redactSensitiveText(msg);
                    log.error(`File deletion failed for ${action.path}: ${safeMsg}`);
                    result.errors.push(`${action.path}: ${safeMsg}`);
                    summary.errors += 1;
                    events.push({
                        isDirectory: false,
                        kind: "error",
                        message: safeMsg,
                        path: normalizedPath || action.path
                    });
                }
            }
        );
        if (isSignalAborted(signal)) {
            cancelled = true;
        }
        if (!cancelled && fileDeleteTasks.length > 0) {
            try {
                await util.runConcurrent(
                    fileDeleteTasks,
                    TRANSFER_CONCURRENCY,
                    signal
                );
            } catch (err: unknown) {
                if (isSyncCancelledError(err)) {
                    cancelled = true;
                } else {
                    throw err;
                }
            }
            if (!cancelled && !isSignalAborted(signal)) {
                await this.stateStore.save();
            } else {
                cancelled = true;
            }
        }

        const dirDeletionsByDepth: Map<number, SyncAction[]> = new Map<
            number,
            SyncAction[]
        >();
        for (const action of plan.actions) {
            if (
                action.isDirectory &&
                (action.type === "delete_local" || action.type === "delete_remote")
            ) {
                const depth: number = util.getPathDepth(action.path);
                const bucket: SyncAction[] | undefined =
                    dirDeletionsByDepth.get(depth);
                if (bucket !== undefined) {
                    bucket.push(action);
                } else {
                    dirDeletionsByDepth.set(depth, [action]);
                }
            }
        }
        const deleteDepthLevels: number[] = Array.from(
            dirDeletionsByDepth.keys()
        ).sort((a: number, b: number) => b - a);

        for (const level of deleteDepthLevels) {
            if (cancelled || isSignalAborted(signal)) {
                cancelled = true;
                break;
            }
            const levelActions: SyncAction[] =
                dirDeletionsByDepth.get(level) ?? [];
            const tasks: Array<() => Promise<void>> = levelActions.map(
                (action: SyncAction) => async (): Promise<void> => {
                    const normalizedDir: string = util.normalizeVaultPath(
                        action.path
                    );
                    try {
                        util.throwIfAborted(signal);
                        if (
                            normalizedDir === "" ||
                            util.isExcludedPath(
                                normalizedDir,
                                this.configDir,
                                customMatchers
                            )
                        ) {
                            throw new Error(
                                `Directory deletion refused on invalid or excluded path: ${action.path}`
                            );
                        }
                        if (
                            protectedDeleteDirsLower.has(
                                normalizedDir.toLowerCase()
                            )
                        ) {
                            throw new Error(
                                `Directory deletion aborted because child item remains in ${normalizedDir}`
                            );
                        }
                        if (action.type === "delete_local") {
                            await this.deleteLocalItem(
                                normalizedDir,
                                true,
                                localMap.get(normalizedDir)?.fsPath,
                                signal,
                                customMatchers
                            );
                            summary.deletedLocalDirs += 1;
                            events.push({
                                isDirectory: true,
                                kind: "delete_local",
                                path: normalizedDir
                            });
                        } else {
                            const remoteDeleteDir: string = resolveRemotePathCasing(
                                normalizedDir,
                                remoteMap,
                                remoteDirCasingByLower
                            );
                            await this.client.deleteItem(
                                remoteDeleteDir,
                                true,
                                signal
                            );
                            addTaintedDirectoryChain(
                                taintedDirsLower,
                                normalizedDir,
                                true
                            );
                            deletedRemotePathsLower.add(
                                normalizedDir.toLowerCase()
                            );
                            summary.deletedRemoteDirs += 1;
                            events.push({
                                isDirectory: true,
                                kind: "delete_remote",
                                path: normalizedDir
                            });
                        }
                        this.stateStore.removeRecord(normalizedDir);
                    } catch (err: unknown) {
                        if (isSyncCancelledError(err)) {
                            if (normalizedDir !== "") {
                                protectAncestors(normalizedDir);
                            }
                            addTaintedDirectoryChain(
                                taintedDirsLower,
                                normalizedDir || action.path,
                                true
                            );
                            throw err;
                        }
                        if (normalizedDir !== "") {
                            protectAncestors(normalizedDir);
                        }
                        addTaintedDirectoryChain(
                            taintedDirsLower,
                            normalizedDir || action.path,
                            true
                        );
                        const msg: string =
                            err instanceof Error ? err.message : String(err);
                        const safeMsg: string = redactSensitiveText(msg);
                        log.error(`Directory deletion failed for ${action.path}: ${safeMsg}`);
                        result.errors.push(`${action.path}: ${safeMsg}`);
                        summary.errors += 1;
                        events.push({
                            isDirectory: true,
                            kind: "error",
                            message: safeMsg,
                            path: normalizedDir || action.path
                        });
                    }
                }
            );
            try {
                await util.runConcurrent(tasks, TRANSFER_CONCURRENCY, signal);
            } catch (err: unknown) {
                if (isSyncCancelledError(err)) {
                    cancelled = true;
                    break;
                }
                throw err;
            }
            if (isSignalAborted(signal)) {
                cancelled = true;
                break;
            }
            await this.stateStore.save();
        }

        const transfers: SyncAction[] = plan.actions.filter(
            (a: SyncAction) =>
                a.type === "upload" ||
                a.type === "download" ||
                a.type === "conflict"
        );
        const totalFiles: number = transfers.length;
        const transferOversizedTracker: SkippedPathWarningTracker =
            util.createSkippedPathWarningTracker();
        let completedTransfers: number = 0;
        let savedAtCompletedCount: number = 0;
        const maybeCheckpointState = async (): Promise<void> => {
            completedTransfers += 1;
            if (
                completedTransfers - savedAtCompletedCount >=
                STATE_CHECKPOINT_INTERVAL
            ) {
                savedAtCompletedCount = completedTransfers;
                await this.stateStore.save();
            }
        };
        const transferTasks: Array<() => Promise<void>> = transfers.map(
            (action: SyncAction, index: number) => async (): Promise<void> => {
                const fileIndex: number = index + 1;
                try {
                    util.throwIfAborted(signal);
                    const normalizedTransferPath: string =
                        util.normalizeVaultPath(action.path) || action.path;
                    if (action.type === "upload") {
                        const uploadedSize: number = await this.executeUpload(
                            action.path,
                            localMap,
                            now,
                            fileIndex,
                            totalFiles,
                            remoteMap,
                            remoteDirCasingByLower,
                            signal,
                            customMatchers
                        );
                        addTaintedDirectoryChain(
                            taintedDirsLower,
                            normalizedTransferPath,
                            false
                        );
                        result.uploaded += 1;
                        summary.uploaded += 1;
                        summary.bytesUploaded = addSafeNonNegativeInt(
                            summary.bytesUploaded,
                            uploadedSize
                        );
                        events.push({
                            isDirectory: false,
                            kind: "upload",
                            path: normalizedTransferPath,
                            size: uploadedSize
                        });
                        await maybeCheckpointState();
                    } else if (action.type === "download") {
                        const downloadedSize: number = await this.executeDownload(
                            action.path,
                            remoteMap,
                            now,
                            fileIndex,
                            totalFiles,
                            localMap,
                            localDirFsPathByLower,
                            signal,
                            customMatchers
                        );
                        result.downloaded += 1;
                        summary.downloaded += 1;
                        summary.bytesDownloaded = addSafeNonNegativeInt(
                            summary.bytesDownloaded,
                            downloadedSize
                        );
                        events.push({
                            isDirectory: false,
                            kind: "download",
                            path: normalizedTransferPath,
                            size: downloadedSize
                        });
                        await maybeCheckpointState();
                    } else if (action.type === "conflict") {
                        const outcome: ConflictOutcome | null =
                            await this.executeConflict(
                                action,
                                localMap,
                                remoteMap,
                                existingPaths,
                                now,
                                fileIndex,
                                totalFiles,
                                remoteDirCasingByLower,
                                localDirFsPathByLower,
                                existingPathsLower,
                                signal,
                                customMatchers
                            );
                        if (outcome !== null) {
                            if (
                                outcome.resolution === "interactive_local" ||
                                outcome.resolution === "interactive_merged" ||
                                outcome.resolution === "keep_both" ||
                                outcome.resolution === "newest_wins_local"
                            ) {
                                addTaintedDirectoryChain(
                                    taintedDirsLower,
                                    normalizedTransferPath,
                                    false
                                );
                                if (outcome.conflictCopyPath !== undefined) {
                                    addTaintedDirectoryChain(
                                        taintedDirsLower,
                                        outcome.conflictCopyPath,
                                        false
                                    );
                                }
                            }
                            result.conflictsResolved += 1;
                            summary.conflictsResolved += 1;
                            summary.bytesUploaded = addSafeNonNegativeInt(
                                summary.bytesUploaded,
                                outcome.bytesUploaded
                            );
                            summary.bytesDownloaded = addSafeNonNegativeInt(
                                summary.bytesDownloaded,
                                outcome.bytesDownloaded
                            );
                            switch (outcome.resolution) {
                                case "identical":
                                    summary.conflictsIdentical += 1;
                                    break;
                                case "interactive_local":
                                case "interactive_merged":
                                case "interactive_remote":
                                    summary.conflictsInteractive += 1;
                                    break;
                                case "keep_both":
                                    summary.conflictsKeepBoth += 1;
                                    break;
                                case "newest_wins_local":
                                case "newest_wins_remote":
                                    summary.conflictsNewestWins += 1;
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
                                path: normalizedTransferPath,
                                resolution: outcome.resolution,
                                size: outcome.size
                            };
                            if (outcome.conflictCopyPath !== undefined) {
                                conflictEvent.conflictCopyPath =
                                    outcome.conflictCopyPath;
                            }
                            events.push(conflictEvent);
                            await maybeCheckpointState();
                        } else {
                            addTaintedDirectoryChain(
                                taintedDirsLower,
                                normalizedTransferPath,
                                false
                            );
                        }
                    }
                } catch (err: unknown) {
                    if (isSyncCancelledError(err)) {
                        addTaintedDirectoryChain(
                            taintedDirsLower,
                            util.normalizeVaultPath(action.path) || action.path,
                            false
                        );
                        throw err;
                    }
                    if (isOversizedFileSkipError(err)) {
                        const skippedPath: string =
                            util.normalizeVaultPath(action.path) || action.path;
                        this.stateStore.removeRecord(skippedPath);
                        addTaintedDirectoryChain(
                            taintedDirsLower,
                            skippedPath,
                            false
                        );
                        if (
                            recordOversizedFileWarning(
                                skippedPath,
                                err.fileSize,
                                transferOversizedTracker,
                                events
                            )
                        ) {
                            summary.warnings += 1;
                        }
                        await maybeCheckpointState();
                        return;
                    }
                    addTaintedDirectoryChain(
                        taintedDirsLower,
                        util.normalizeVaultPath(action.path) || action.path,
                        false
                    );
                    const msg: string =
                        err instanceof Error ? err.message : String(err);
                    const safeMsg: string = redactSensitiveText(msg);
                    log.error(`Transfer failed for ${action.path}: ${safeMsg}`);
                    result.errors.push(`${action.path}: ${safeMsg}`);
                    summary.errors += 1;
                    events.push({
                        isDirectory: false,
                        kind: "error",
                        message: safeMsg,
                        path: util.normalizeVaultPath(action.path) || action.path
                    });
                }
            }
        );
        if (isSignalAborted(signal)) {
            cancelled = true;
        }
        if (!cancelled && transferTasks.length > 0) {
            try {
                await util.runConcurrent(
                    transferTasks,
                    TRANSFER_CONCURRENCY,
                    signal
                );
            } catch (err: unknown) {
                if (isSyncCancelledError(err)) {
                    cancelled = true;
                } else {
                    throw err;
                }
            }
            if (!cancelled && !isSignalAborted(signal)) {
                await this.stateStore.save();
            } else {
                cancelled = true;
            }
        }
        if (appendOversizedSummaryWarning(transferOversizedTracker, events)) {
            summary.warnings += 1;
        }

        if (cancelled || isSignalAborted(signal)) {
            const currentRecords: Record<string, SyncStateRecord> =
                this.stateStore.getAll();
            for (const record of Object.values(currentRecords)) {
                if (
                    record.isDirectory &&
                    taintedDirsLower.has(record.path.toLowerCase()) &&
                    record.etag !== ""
                ) {
                    this.stateStore.upsertRecord({
                        ...record,
                        etag: ""
                    });
                }
            }
            await this.stateStore.save();
            result.cancelled = true;
            return result;
        }

        await this.reconcileDirectoryEtags(
            remoteItems,
            localLowerMap,
            deletedRemotePathsLower,
            taintedDirsLower,
            now,
            customMatchers
        );

        return result;
    }

    private async executeTargetedConflict(
        normalizedPath: string,
        localMap: ReadonlyMap<string, LocalItem>,
        remoteMap: ReadonlyMap<string, RemoteItem>,
        fileIndex: number,
        ctx: TargetedSyncContext
    ): Promise<void> {
        const existingPaths: Set<string> = new Set<string>([
            ...Object.keys(this.stateStore.getAll()),
            ...ctx.batchPaths
        ]);
        const parentDir: string = getNormalizedParentPath(normalizedPath);
        if (typeof this.vault.adapter.list === "function") {
            try {
                const listed: ListedFiles =
                    await this.vault.adapter.list(parentDir);
                for (const siblingFile of listed.files) {
                    const normSibling: string =
                        util.normalizeVaultPath(siblingFile);
                    if (normSibling !== "") {
                        existingPaths.add(normSibling);
                    }
                }
                for (const siblingFolder of listed.folders) {
                    const normSibling: string =
                        util.normalizeVaultPath(siblingFolder);
                    if (normSibling !== "") {
                        existingPaths.add(normSibling);
                    }
                }
            } catch (listErr: unknown) {
                log.warn(
                    `Failed to list sibling paths in ${parentDir || "/"}:`,
                    listErr
                );
            }
        }
        const existingPathsLower: Set<string> = new Set<string>();
        for (const existingPath of existingPaths) {
            existingPathsLower.add(existingPath.toLowerCase());
        }
        const action: SyncAction = {
            depth: util.getPathDepth(normalizedPath),
            isDirectory: false,
            path: normalizedPath,
            type: "conflict"
        };
        const outcome: ConflictOutcome | null = await this.executeConflict(
            action,
            localMap,
            remoteMap,
            existingPaths,
            ctx.now,
            fileIndex,
            ctx.totalFiles,
            ctx.remoteDirCasingByLower,
            undefined,
            existingPathsLower,
            ctx.signal,
            ctx.customMatchers
        );
        if (outcome === null) {
            addTaintedDirectoryChain(ctx.taintedDirsLower, normalizedPath, false);
            return;
        }
        if (
            outcome.resolution === "interactive_local" ||
            outcome.resolution === "interactive_merged" ||
            outcome.resolution === "keep_both" ||
            outcome.resolution === "newest_wins_local"
        ) {
            addTaintedDirectoryChain(ctx.taintedDirsLower, normalizedPath, false);
            if (outcome.conflictCopyPath !== undefined) {
                addTaintedDirectoryChain(
                    ctx.taintedDirsLower,
                    outcome.conflictCopyPath,
                    false
                );
            }
        }
        ctx.result.conflictsResolved += 1;
        ctx.result.summary.conflictsResolved += 1;
        ctx.result.summary.bytesUploaded = addSafeNonNegativeInt(
            ctx.result.summary.bytesUploaded,
            outcome.bytesUploaded
        );
        ctx.result.summary.bytesDownloaded = addSafeNonNegativeInt(
            ctx.result.summary.bytesDownloaded,
            outcome.bytesDownloaded
        );
        switch (outcome.resolution) {
            case "identical":
                ctx.result.summary.conflictsIdentical += 1;
                break;
            case "interactive_local":
            case "interactive_merged":
            case "interactive_remote":
                ctx.result.summary.conflictsInteractive += 1;
                break;
            case "keep_both":
                ctx.result.summary.conflictsKeepBoth += 1;
                break;
            case "newest_wins_local":
            case "newest_wins_remote":
                ctx.result.summary.conflictsNewestWins += 1;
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
        ctx.result.events.push(conflictEvent);
    }

    private async executeTargetedCreateOrModify(
        normalizedPath: string,
        fileIndex: number,
        ctx: TargetedSyncContext
    ): Promise<boolean> {
        util.throwIfAborted(ctx.signal);
        if (
            util.isExcludedPath(
                normalizedPath,
                this.configDir,
                ctx.customMatchers
            )
        ) {
            return false;
        }
        const localStat: Stat | null =
            await this.vault.adapter.stat(normalizedPath);
        util.throwIfAborted(ctx.signal);
        if (localStat === null) {
            return false;
        }
        const isDir: boolean = localStat.type === "folder";
        if (!isDir && exceedsMaxFileSize(localStat.size, ctx.maxFileSizeBytes)) {
            this.skipTargetedOversizedFile(normalizedPath, localStat.size, ctx);
            return false;
        }
        const remoteProbePath: string = resolveRemotePathCasing(
            normalizedPath,
            undefined,
            ctx.remoteDirCasingByLower
        );
        const remoteItem: RemoteItem | null = await this.client.statRemote(
            remoteProbePath,
            isDir,
            ctx.signal
        );
        util.throwIfAborted(ctx.signal);
        const state: SyncStateRecord | undefined =
            this.stateStore.getRecord(normalizedPath);

        if (remoteItem !== null && remoteItem.isDirectory !== isDir) {
            const msg: string = `Skipping path with file/directory type conflict: ${normalizedPath}`;
            log.warn(msg);
            ctx.result.events.push({
                isDirectory: isDir,
                kind: "warning",
                message: msg,
                path: normalizedPath
            });
            ctx.result.summary.warnings += 1;
            addTaintedDirectoryChain(ctx.taintedDirsLower, normalizedPath, isDir);
            return false;
        }

        if (isDir) {
            await this.ensureRemoteAncestors(normalizedPath, ctx);
            if (remoteItem === null) {
                const remoteDirPath: string = resolveRemotePathCasing(
                    normalizedPath,
                    undefined,
                    ctx.remoteDirCasingByLower
                );
                await this.client.createDirectory(remoteDirPath, ctx.signal);
                ctx.remoteDirCasingByLower.set(
                    normalizedPath.toLowerCase(),
                    remoteDirPath
                );
                ctx.result.summary.dirsCreatedRemote += 1;
                ctx.result.events.push({
                    isDirectory: true,
                    kind: "create_remote_dir",
                    path: normalizedPath
                });
            } else {
                const normRemoteDir: string =
                    util.normalizeVaultPath(remoteItem.path) || normalizedPath;
                ctx.remoteDirCasingByLower.set(
                    normalizedPath.toLowerCase(),
                    normRemoteDir
                );
            }
            this.stateStore.upsertRecord({
                etag: "",
                isDirectory: true,
                lastSyncTime: ctx.now,
                localMtime: util.toSecondPrecision(ctx.now),
                path: normalizedPath,
                remoteMtime: util.toSecondPrecision(
                    remoteItem?.mtime ?? ctx.now
                ),
                size: 0
            });
            addTaintedDirectoryChain(ctx.taintedDirsLower, normalizedPath, true);
            return true;
        }

        if (
            remoteItem !== null &&
            exceedsMaxFileSize(remoteItem.size, ctx.maxFileSizeBytes)
        ) {
            const localSize: number = Number.isFinite(localStat.size)
                ? localStat.size
                : 0;
            this.skipTargetedOversizedFile(
                normalizedPath,
                Math.max(localSize, remoteItem.size),
                ctx
            );
            return false;
        }

        try {
            await this.executeTargetedFileTransfer(
                normalizedPath,
                localStat,
                remoteItem,
                state,
                fileIndex,
                ctx
            );
            return true;
        } catch (err: unknown) {
            if (isOversizedFileSkipError(err)) {
                this.skipTargetedOversizedFile(
                    normalizedPath,
                    err.fileSize,
                    ctx
                );
                return false;
            }
            throw err;
        }
    }

    private async executeTargetedDelete(
        normalizedPath: string,
        isDirectory: boolean,
        fileIndex: number,
        ctx: TargetedSyncContext
    ): Promise<void> {
        util.throwIfAborted(ctx.signal);
        if (
            util.isExcludedPath(
                normalizedPath,
                this.configDir,
                ctx.customMatchers
            )
        ) {
            return;
        }
        const existsLocally: boolean =
            await this.vault.adapter.exists(normalizedPath);
        util.throwIfAborted(ctx.signal);
        if (existsLocally) {
            return;
        }
        const state: SyncStateRecord | undefined =
            this.stateStore.getRecord(normalizedPath);
        if (state === undefined) {
            return;
        }
        if (
            isDirectory &&
            ctx.protectedDeleteDirsLower.has(normalizedPath.toLowerCase())
        ) {
            addTaintedDirectoryChain(ctx.taintedDirsLower, normalizedPath, true);
            return;
        }
        if (
            !isDirectory &&
            exceedsMaxFileSize(state.size, ctx.maxFileSizeBytes)
        ) {
            this.skipTargetedOversizedFile(normalizedPath, state.size, ctx);
            return;
        }
        const remoteDeletePath: string = resolveRemotePathCasing(
            normalizedPath,
            undefined,
            ctx.remoteDirCasingByLower
        );
        const remoteItem: RemoteItem | null = await this.client.statRemote(
            remoteDeletePath,
            isDirectory,
            ctx.signal
        );
        util.throwIfAborted(ctx.signal);
        if (remoteItem === null) {
            if (
                (!isDirectory && !state.isDirectory) ||
                !this.hasTrackedDescendants(normalizedPath)
            ) {
                this.stateStore.removeRecord(normalizedPath);
            }
            return;
        }
        if (remoteItem.isDirectory !== isDirectory) {
            const msg: string = `Skipping remote delete due to file/directory type conflict: ${normalizedPath}`;
            log.warn(msg);
            ctx.result.events.push({
                isDirectory,
                kind: "warning",
                message: msg,
                path: normalizedPath
            });
            ctx.result.summary.warnings += 1;
            addTaintedDirectoryChain(
                ctx.taintedDirsLower,
                normalizedPath,
                isDirectory
            );
            return;
        }
        if (isDirectory) {
            const targetRemoteDir: string =
                util.normalizeVaultPath(remoteItem.path) || remoteDeletePath;
            await this.client.deleteItem(targetRemoteDir, true, ctx.signal);
            this.stateStore.removeRecord(normalizedPath);
            ctx.result.summary.deletedRemoteDirs += 1;
            ctx.result.events.push({
                isDirectory: true,
                kind: "delete_remote",
                path: normalizedPath
            });
            addTaintedDirectoryChain(ctx.taintedDirsLower, normalizedPath, true);
            return;
        }
        if (exceedsMaxFileSize(remoteItem.size, ctx.maxFileSizeBytes)) {
            this.skipTargetedOversizedFile(
                normalizedPath,
                remoteItem.size,
                ctx
            );
            return;
        }
        if (isRemoteModified(remoteItem, state)) {
            const remoteMap: Map<string, RemoteItem> = new Map<
                string,
                RemoteItem
            >([[normalizedPath, remoteItem]]);
            try {
                await this.executeTargetedDownload(
                    normalizedPath,
                    remoteMap,
                    undefined,
                    fileIndex,
                    ctx
                );
            } catch (err: unknown) {
                if (isOversizedFileSkipError(err)) {
                    this.skipTargetedOversizedFile(
                        normalizedPath,
                        err.fileSize,
                        ctx
                    );
                    return;
                }
                throw err;
            }
            return;
        }
        const targetRemoteFile: string =
            util.normalizeVaultPath(remoteItem.path) || remoteDeletePath;
        const expectedDeleteEtag: string = util.normalizeEtag(
            remoteItem.etag || state.etag
        );
        await this.client.deleteItem(
            targetRemoteFile,
            false,
            ctx.signal,
            expectedDeleteEtag !== "" ? expectedDeleteEtag : undefined
        );
        this.stateStore.removeRecord(normalizedPath);
        ctx.result.deletedRemote += 1;
        ctx.result.summary.deletedRemote += 1;
        ctx.result.events.push({
            isDirectory: false,
            kind: "delete_remote",
            path: normalizedPath
        });
        addTaintedDirectoryChain(ctx.taintedDirsLower, normalizedPath, false);
    }

    private async executeTargetedDownload(
        normalizedPath: string,
        remoteMap: ReadonlyMap<string, RemoteItem>,
        localMap: ReadonlyMap<string, LocalItem> | undefined,
        fileIndex: number,
        ctx: TargetedSyncContext
    ): Promise<void> {
        const downloadedSize: number = await this.executeDownload(
            normalizedPath,
            remoteMap,
            ctx.now,
            fileIndex,
            ctx.totalFiles,
            localMap,
            undefined,
            ctx.signal,
            ctx.customMatchers
        );
        ctx.result.downloaded += 1;
        ctx.result.summary.downloaded += 1;
        ctx.result.summary.bytesDownloaded = addSafeNonNegativeInt(
            ctx.result.summary.bytesDownloaded,
            downloadedSize
        );
        ctx.result.events.push({
            isDirectory: false,
            kind: "download",
            path: normalizedPath,
            size: downloadedSize
        });
    }

    private async executeTargetedFileEvent(
        fileEvent: QueuedVaultEvent,
        fileIndex: number,
        ctx: TargetedSyncContext
    ): Promise<void> {
        try {
            util.throwIfAborted(ctx.signal);
            if (fileEvent.type === "rename" && fileEvent.oldPath !== undefined) {
                if (
                    this.isCoveredByMovedDirectory(
                        fileEvent.oldPath,
                        fileEvent.path,
                        ctx.movedDirPrefixes
                    )
                ) {
                    if (fileEvent.hasLocalModification === true) {
                        await this.executeTargetedCreateOrModify(
                            fileEvent.path,
                            fileIndex,
                            ctx
                        );
                    }
                    return;
                }
                await this.executeTargetedRename(
                    fileEvent.oldPath,
                    fileEvent.path,
                    false,
                    fileEvent.hasLocalModification === true,
                    fileIndex,
                    ctx
                );
                return;
            }
            await this.executeTargetedCreateOrModify(
                fileEvent.path,
                fileIndex,
                ctx
            );
        } catch (err: unknown) {
            if (isSyncCancelledError(err)) {
                addTaintedDirectoryChain(
                    ctx.taintedDirsLower,
                    fileEvent.path,
                    false
                );
                if (fileEvent.oldPath !== undefined) {
                    addTaintedDirectoryChain(
                        ctx.taintedDirsLower,
                        fileEvent.oldPath,
                        false
                    );
                }
                throw err;
            }
            this.recordTargetedError(
                fileEvent.path,
                false,
                err,
                ctx,
                fileEvent.oldPath
            );
        }
    }

    private async executeTargetedFileTransfer(
        normalizedPath: string,
        localStat: Stat,
        remoteItem: RemoteItem | null,
        state: SyncStateRecord | undefined,
        fileIndex: number,
        ctx: TargetedSyncContext
    ): Promise<void> {
        const localItem: LocalItem = buildLocalFileItemFromStat(
            normalizedPath,
            localStat
        );
        const localMap: Map<string, LocalItem> = new Map<string, LocalItem>([
            [normalizedPath, localItem]
        ]);
        const remoteMap: Map<string, RemoteItem> = new Map<
            string,
            RemoteItem
        >();
        if (remoteItem !== null) {
            remoteMap.set(normalizedPath, remoteItem);
            if (state === undefined) {
                if (isMetadataEqual(localItem, remoteItem)) {
                    this.stateStore.upsertRecord({
                        etag: util.normalizeEtag(remoteItem.etag),
                        isDirectory: false,
                        lastSyncTime: ctx.now,
                        localMtime: util.toSecondPrecision(localItem.mtime),
                        path: normalizedPath,
                        remoteMtime: util.toSecondPrecision(remoteItem.mtime),
                        size: remoteItem.size
                    });
                    return;
                }
                await this.executeTargetedConflict(
                    normalizedPath,
                    localMap,
                    remoteMap,
                    fileIndex,
                    ctx
                );
                return;
            }
            const localMod: boolean = isLocalModified(localItem, state);
            const remoteMod: boolean = isRemoteModified(remoteItem, state);
            if (!localMod && !remoteMod) {
                return;
            }
            if (!localMod && remoteMod) {
                await this.executeTargetedDownload(
                    normalizedPath,
                    remoteMap,
                    localMap,
                    fileIndex,
                    ctx
                );
                return;
            }
            if (localMod && remoteMod) {
                await this.executeTargetedConflict(
                    normalizedPath,
                    localMap,
                    remoteMap,
                    fileIndex,
                    ctx
                );
                return;
            }
        }

        await this.ensureRemoteAncestors(normalizedPath, ctx);
        const uploadedSize: number = await this.executeUpload(
            normalizedPath,
            localMap,
            ctx.now,
            fileIndex,
            ctx.totalFiles,
            remoteMap,
            ctx.remoteDirCasingByLower,
            ctx.signal,
            ctx.customMatchers
        );
        ctx.result.uploaded += 1;
        ctx.result.summary.uploaded += 1;
        ctx.result.summary.bytesUploaded = addSafeNonNegativeInt(
            ctx.result.summary.bytesUploaded,
            uploadedSize
        );
        ctx.result.events.push({
            isDirectory: false,
            kind: "upload",
            path: normalizedPath,
            size: uploadedSize
        });
        addTaintedDirectoryChain(ctx.taintedDirsLower, normalizedPath, false);
    }

    private async executeTargetedRename(
        oldPath: string,
        newPath: string,
        eventIsDirectory: boolean,
        hasLocalModification: boolean,
        fileIndex: number,
        ctx: TargetedSyncContext
    ): Promise<void> {
        util.throwIfAborted(ctx.signal);
        if (ctx.result.aborted === true) {
            return;
        }
        const localNewStat: Stat | null =
            await this.vault.adapter.stat(newPath);
        util.throwIfAborted(ctx.signal);
        const oldState: SyncStateRecord | undefined =
            this.stateStore.getRecord(oldPath);
        if (localNewStat === null) {
            const deleteIsDir: boolean =
                oldState?.isDirectory ?? eventIsDirectory;
            if (
                !deleteIsDir &&
                !this.tryReserveDegradedFileDelete(oldPath, oldState, ctx)
            ) {
                return;
            }
            await this.executeTargetedDelete(
                oldPath,
                deleteIsDir,
                fileIndex,
                ctx
            );
            return;
        }
        const isDir: boolean = localNewStat.type === "folder";
        if (!isDir && ctx.maxFileSizeBytes > 0) {
            const localNewOversized: boolean = exceedsMaxFileSize(
                localNewStat.size,
                ctx.maxFileSizeBytes
            );
            const oldStateOversized: boolean =
                oldState !== undefined &&
                !oldState.isDirectory &&
                exceedsMaxFileSize(oldState.size, ctx.maxFileSizeBytes);
            if (localNewOversized || oldStateOversized) {
                const localNewSize: number = Number.isFinite(localNewStat.size)
                    ? localNewStat.size
                    : 0;
                const oldStateSize: number =
                    oldState !== undefined &&
                    !oldState.isDirectory &&
                    Number.isFinite(oldState.size)
                        ? oldState.size
                        : 0;
                this.skipTargetedOversizedRename(
                    oldPath,
                    newPath,
                    oldState,
                    localNewOversized ? newPath : oldPath,
                    Math.max(localNewSize, oldStateSize),
                    ctx
                );
                return;
            }
        }
        const oldRemotePath: string = resolveRemotePathCasing(
            oldPath,
            undefined,
            ctx.remoteDirCasingByLower
        );
        const newRemotePath: string = resolveRemotePathCasing(
            newPath,
            undefined,
            ctx.remoteDirCasingByLower
        );
        const oldRemote: RemoteItem | null =
            oldState !== undefined
                ? await this.client.statRemote(oldRemotePath, isDir, ctx.signal)
                : null;
        util.throwIfAborted(ctx.signal);
        const newRemote: RemoteItem | null = await this.client.statRemote(
            newRemotePath,
            isDir,
            ctx.signal
        );
        util.throwIfAborted(ctx.signal);

        if (!isDir && ctx.maxFileSizeBytes > 0) {
            const oldRemoteOversized: boolean =
                oldRemote !== null &&
                !oldRemote.isDirectory &&
                exceedsMaxFileSize(oldRemote.size, ctx.maxFileSizeBytes);
            const newRemoteOversized: boolean =
                newRemote !== null &&
                !newRemote.isDirectory &&
                exceedsMaxFileSize(newRemote.size, ctx.maxFileSizeBytes);
            if (oldRemoteOversized || newRemoteOversized) {
                const localNewSize: number = Number.isFinite(localNewStat.size)
                    ? localNewStat.size
                    : 0;
                const oldRemoteSize: number =
                    oldRemote !== null &&
                    !oldRemote.isDirectory &&
                    Number.isFinite(oldRemote.size)
                        ? oldRemote.size
                        : 0;
                const newRemoteSize: number =
                    newRemote !== null &&
                    !newRemote.isDirectory &&
                    Number.isFinite(newRemote.size)
                        ? newRemote.size
                        : 0;
                this.skipTargetedOversizedRename(
                    oldPath,
                    newPath,
                    oldState,
                    newRemoteOversized ? newPath : oldPath,
                    Math.max(localNewSize, oldRemoteSize, newRemoteSize),
                    ctx
                );
                return;
            }
        }

        let canAtomicMove: boolean =
            oldState !== undefined &&
            oldState.isDirectory === isDir &&
            oldRemote !== null &&
            oldRemote.isDirectory === isDir &&
            newRemote === null;
        if (
            canAtomicMove &&
            !isDir &&
            oldRemote !== null &&
            oldState !== undefined
        ) {
            const localNewItem: LocalItem = buildLocalFileItemFromStat(
                newPath,
                localNewStat
            );
            canAtomicMove =
                !isRemoteModified(oldRemote, oldState) &&
                !hasLocalModification &&
                !isLocalModified(localNewItem, oldState);
        }

        if (canAtomicMove && oldRemote !== null && oldState !== undefined) {
            await this.ensureRemoteAncestors(newPath, ctx);
            const sourceMovePath: string =
                util.normalizeVaultPath(oldRemote.path) || oldRemotePath;
            const destMovePath: string = resolveRemotePathCasing(
                newPath,
                undefined,
                ctx.remoteDirCasingByLower
            );
            const moved: boolean = await this.client.moveItem(
                sourceMovePath,
                destMovePath,
                isDir,
                ctx.signal
            );
            if (moved) {
                if (isDir) {
                    this.migrateMovedDirectoryState(
                        oldPath,
                        newPath,
                        destMovePath,
                        ctx
                    );
                    return;
                }
                let postMoveCancelled: boolean = isSignalAborted(ctx.signal);
                let freshRemote: RemoteItem | null = null;
                if (!postMoveCancelled) {
                    try {
                        freshRemote = await this.client.statRemote(
                            destMovePath,
                            false,
                            ctx.signal
                        );
                    } catch (statErr: unknown) {
                        if (isSyncCancelledError(statErr)) {
                            postMoveCancelled = true;
                        } else {
                            log.warn(
                                `Failed to fetch post-MOVE metadata for ${newPath}:`,
                                statErr
                            );
                        }
                    }
                }
                const localNewItem: LocalItem = buildLocalFileItemFromStat(
                    newPath,
                    localNewStat
                );
                const resolvedEtag: string =
                    freshRemote !== null && !freshRemote.isDirectory
                        ? util.normalizeEtag(freshRemote.etag)
                        : util.normalizeEtag(oldState.etag);
                const resolvedRemoteMtime: number =
                    freshRemote !== null &&
                    !freshRemote.isDirectory &&
                    freshRemote.mtime > 0
                        ? util.toSecondPrecision(freshRemote.mtime)
                        : util.toSecondPrecision(oldState.remoteMtime);
                const resolvedSize: number =
                    freshRemote !== null && !freshRemote.isDirectory
                        ? freshRemote.size
                        : localNewItem.size;
                this.stateStore.removeRecord(oldPath);
                this.stateStore.upsertRecord({
                    etag: resolvedEtag,
                    isDirectory: false,
                    lastSyncTime: ctx.now,
                    localMtime: util.toSecondPrecision(localNewItem.mtime),
                    path: newPath,
                    remoteMtime: resolvedRemoteMtime,
                    size: resolvedSize
                });
                addTaintedDirectoryChain(ctx.taintedDirsLower, oldPath, false);
                addTaintedDirectoryChain(ctx.taintedDirsLower, newPath, false);
                ctx.result.uploaded += 1;
                ctx.result.summary.uploaded += 1;
                ctx.result.deletedRemote += 1;
                ctx.result.summary.deletedRemote += 1;
                ctx.result.events.push(
                    {
                        isDirectory: false,
                        kind: "upload",
                        path: newPath,
                        size: 0
                    },
                    {
                        isDirectory: false,
                        kind: "delete_remote",
                        path: oldPath
                    }
                );
                if (postMoveCancelled || isSignalAborted(ctx.signal)) {
                    throw new SyncCancelledError();
                }
                return;
            }
        }

        if (isDir) {
            const syncedDir: boolean = await this.executeTargetedCreateOrModify(
                newPath,
                fileIndex,
                ctx
            );
            if (syncedDir && oldPath.toLowerCase() !== newPath.toLowerCase()) {
                ctx.fallbackDeleteDirs.add(oldPath);
            }
            return;
        }
        const syncedFile: boolean = await this.executeTargetedCreateOrModify(
            newPath,
            fileIndex,
            ctx
        );
        if (syncedFile && oldPath.toLowerCase() !== newPath.toLowerCase()) {
            await this.executeTargetedDelete(oldPath, false, fileIndex, ctx);
        } else if (
            !syncedFile &&
            oldPath.toLowerCase() !== newPath.toLowerCase()
        ) {
            if (
                oldState !== undefined &&
                !oldState.isDirectory &&
                ctx.warnedOversizedPathsLower.has(newPath.toLowerCase())
            ) {
                this.stateStore.removeRecord(oldPath);
            }
            addProtectedAndTaintedAncestors(oldPath, ctx);
        }
    }

    public async executeUpload(
        path: string,
        localMap: ReadonlyMap<string, LocalItem>,
        now: number,
        fileIndex: number = 1,
        totalFiles: number = 1,
        remoteMap?: ReadonlyMap<string, RemoteItem>,
        remoteDirCasingByLower?: ReadonlyMap<string, string>,
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>
    ): Promise<number> {
        const normalizedPath: string = util.normalizeVaultPath(path);
        if (
            normalizedPath === "" ||
            util.isExcludedPath(normalizedPath, this.configDir, customMatchers)
        ) {
            throw new Error(`Upload refused on invalid or excluded path: ${path}`);
        }
        const local: LocalItem | undefined = localMap.get(normalizedPath);
        if (local?.isDirectory === true) {
            throw new Error(`Upload refused on directory path: ${normalizedPath}`);
        }
        util.throwIfAborted(signal);
        if (local !== undefined) {
            this.assertWithinMaxFileSize(normalizedPath, local.size);
        }
        if (
            local !== undefined &&
            Number.isFinite(local.size) &&
            local.size > MAX_CHUNKED_FILE_SIZE_BYTES
        ) {
            throw new Error(
                `Upload refused on oversized file (${local.size} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${normalizedPath}`
            );
        }
        const localReadPath: string = resolveLocalFsPath(normalizedPath, local);
        const preReadStat: Stat | null =
            typeof this.vault.adapter.stat === "function"
                ? await this.vault.adapter.stat(localReadPath)
                : null;
        util.throwIfAborted(signal);
        if (preReadStat !== null) {
            if (preReadStat.type === "folder") {
                throw new Error(
                    `Upload refused on directory path: ${normalizedPath}`
                );
            }
            this.assertWithinMaxFileSize(normalizedPath, preReadStat.size);
            if (
                Number.isFinite(preReadStat.size) &&
                preReadStat.size > MAX_CHUNKED_FILE_SIZE_BYTES
            ) {
                throw new Error(
                    `Upload refused on oversized file (${preReadStat.size} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${normalizedPath}`
                );
            }
        }
        const content: ArrayBuffer = await this.vault.adapter.readBinary(localReadPath);
        util.throwIfAborted(signal);
        this.assertWithinMaxFileSize(normalizedPath, content.byteLength);
        const rawLocalMtime: number =
            preReadStat !== null &&
            Number.isFinite(preReadStat.mtime) &&
            preReadStat.mtime > 0
                ? preReadStat.mtime
                : (local?.mtime ?? now);
        const localMtime: number = util.toSecondPrecision(rawLocalMtime);
        const remoteUploadPath: string = resolveRemotePathCasing(
            normalizedPath,
            remoteMap,
            remoteDirCasingByLower
        );
        const remoteItem: RemoteItem = await this.uploadContent(
            remoteUploadPath,
            content,
            localMtime,
            fileIndex,
            totalFiles,
            signal
        );

        this.stateStore.upsertRecord({
            etag: util.normalizeEtag(remoteItem.etag),
            isDirectory: false,
            lastSyncTime: now,
            localMtime,
            path: normalizedPath,
            remoteMtime: util.toSecondPrecision(remoteItem.mtime),
            size: content.byteLength
        });
        return content.byteLength;
    }

    private filterTargetedEvents(
        events: ReadonlyArray<QueuedVaultEvent>,
        customMatchers: ReadonlyArray<CompiledIgnoreRule>
    ): {
        batchPaths: Set<string>;
        phase1DirEvents: QueuedVaultEvent[];
        phase2FileEvents: QueuedVaultEvent[];
        phase3FileDeletes: QueuedVaultEvent[];
        phase4DirDeletes: string[];
    } {
        const batchPaths: Set<string> = new Set<string>();
        const phase1DirEvents: QueuedVaultEvent[] = [];
        const phase2FileEvents: QueuedVaultEvent[] = [];
        const phase3FileDeletes: QueuedVaultEvent[] = [];
        const phase4DirDeletes: string[] = [];

        const routeEvent = (normalizedEvent: QueuedVaultEvent): void => {
            batchPaths.add(normalizedEvent.path);
            if (normalizedEvent.oldPath !== undefined) {
                batchPaths.add(normalizedEvent.oldPath);
            }
            if (normalizedEvent.isDirectory) {
                if (
                    normalizedEvent.type === "create" ||
                    normalizedEvent.type === "rename"
                ) {
                    phase1DirEvents.push(normalizedEvent);
                } else if (normalizedEvent.type === "delete") {
                    phase4DirDeletes.push(normalizedEvent.path);
                }
            } else if (normalizedEvent.type === "delete") {
                phase3FileDeletes.push(normalizedEvent);
            } else {
                phase2FileEvents.push(normalizedEvent);
            }
        };

        for (const rawEvent of events) {
            const normalizedPath: string = util.normalizeVaultPath(
                rawEvent.path
            );
            if (normalizedPath === "") {
                continue;
            }
            if (rawEvent.type === "rename") {
                const candidateOld: string =
                    typeof rawEvent.oldPath === "string"
                        ? util.normalizeVaultPath(rawEvent.oldPath)
                        : "";
                if (candidateOld === "") {
                    continue;
                }
                const oldExcluded: boolean = util.isExcludedPath(
                    candidateOld,
                    this.configDir,
                    customMatchers
                );
                const newExcluded: boolean = util.isExcludedPath(
                    normalizedPath,
                    this.configDir,
                    customMatchers
                );
                if (oldExcluded && newExcluded) {
                    continue;
                }
                if (oldExcluded) {
                    routeEvent({
                        isDirectory: rawEvent.isDirectory,
                        path: normalizedPath,
                        timestamp: rawEvent.timestamp,
                        type: "create"
                    });
                    continue;
                }
                if (newExcluded) {
                    routeEvent({
                        isDirectory: rawEvent.isDirectory,
                        path: candidateOld,
                        timestamp: rawEvent.timestamp,
                        type: "delete"
                    });
                    continue;
                }
                const renameEvent: QueuedVaultEvent = {
                    isDirectory: rawEvent.isDirectory,
                    oldPath: candidateOld,
                    path: normalizedPath,
                    timestamp: rawEvent.timestamp,
                    type: "rename"
                };
                if (rawEvent.hasLocalModification === true) {
                    renameEvent.hasLocalModification = true;
                }
                routeEvent(renameEvent);
                continue;
            }
            if (
                util.isExcludedPath(
                    normalizedPath,
                    this.configDir,
                    customMatchers
                )
            ) {
                continue;
            }
            routeEvent({
                isDirectory: rawEvent.isDirectory,
                path: normalizedPath,
                timestamp: rawEvent.timestamp,
                type: rawEvent.type
            });
        }

        return {
            batchPaths,
            phase1DirEvents,
            phase2FileEvents,
            phase3FileDeletes,
            phase4DirDeletes
        };
    }

    private flushTaintedDirectoryEtags(
        taintedDirsLower: ReadonlySet<string>
    ): void {
        if (taintedDirsLower.size === 0) {
            return;
        }
        const currentRecords: Record<string, SyncStateRecord> =
            this.stateStore.getAll();
        for (const record of Object.values(currentRecords)) {
            if (
                record.isDirectory &&
                taintedDirsLower.has(record.path.toLowerCase()) &&
                record.etag !== ""
            ) {
                this.stateStore.upsertRecord({
                    ...record,
                    etag: ""
                });
            }
        }
    }

    private getChunkingThresholdBytes(): number {
        const thresholdMB: number =
            Number.isFinite(this.settings.chunkingThresholdMB) &&
            this.settings.chunkingThresholdMB >= 1
                ? Math.min(
                      MAX_CHUNKING_THRESHOLD_MB,
                      Math.floor(this.settings.chunkingThresholdMB)
                  )
                : DEFAULT_CHUNKING_THRESHOLD_MB;
        return thresholdMB * BYTES_PER_MB;
    }

    private getMaxFileSizeBytes(): number {
        return resolveMaxFileSizeBytes(this.settings.maxFileSizeMB);
    }

    private hasTrackedDescendants(dirPath: string): boolean {
        const prefixLower: string = `${dirPath.toLowerCase()}/`;
        for (const key of Object.keys(this.stateStore.getAll())) {
            if (key.toLowerCase().startsWith(prefixLower)) {
                return true;
            }
        }
        return false;
    }

    private isCoveredByMovedDirectory(
        oldPath: string,
        newPath: string,
        movedDirPrefixes: ReadonlyArray<MovedDirPrefix>
    ): boolean {
        for (const moved of movedDirPrefixes) {
            const suffix: string | null = extractDescendantSuffix(
                oldPath,
                moved.oldPathLower,
                moved.oldSegmentCount
            );
            if (suffix !== null && `${moved.newPrefix}${suffix}` === newPath) {
                return true;
            }
        }
        return false;
    }

    public async loadCustomIgnoreMatchers(
        warnings?: SyncLogEvent[],
        signal?: AbortSignal
    ): Promise<ReadonlyArray<CompiledIgnoreRule>> {
        util.throwIfAborted(signal);
        const ignoreFileContent: string = await this.readVaultIgnoreFile(signal);
        const compilerWarnings: string[] = [];
        const compiled: ReadonlyArray<CompiledIgnoreRule> =
            util.compileIgnorePatterns(
                [this.settings.ignorePatterns, ignoreFileContent],
                compilerWarnings
            );
        for (const msg of compilerWarnings) {
            log.warn(msg);
            warnings?.push({
                kind: "warning",
                message: msg
            });
        }
        return compiled;
    }

    private migrateMovedDirectoryState(
        oldPath: string,
        newPath: string,
        destMovePath: string,
        ctx: TargetedSyncContext
    ): void {
        const oldPathLower: string = oldPath.toLowerCase();
        const oldSegmentCount: number = oldPath.split("/").length;
        const newPrefix: string = `${newPath}/`;
        const allRecords: Record<string, SyncStateRecord> =
            this.stateStore.getAll();
        this.stateStore.removeRecord(oldPath);
        this.stateStore.upsertRecord({
            etag: "",
            isDirectory: true,
            lastSyncTime: ctx.now,
            localMtime: util.toSecondPrecision(ctx.now),
            path: newPath,
            remoteMtime: util.toSecondPrecision(ctx.now),
            size: 0
        });
        ctx.remoteDirCasingByLower.delete(oldPathLower);
        ctx.remoteDirCasingByLower.set(newPath.toLowerCase(), destMovePath);
        for (const record of Object.values(allRecords)) {
            const suffix: string | null = extractDescendantSuffix(
                record.path,
                oldPathLower,
                oldSegmentCount
            );
            if (suffix === null) {
                continue;
            }
            const migratedPath: string = `${newPrefix}${suffix}`;
            this.stateStore.removeRecord(record.path);
            if (
                util.isExcludedPath(
                    migratedPath,
                    this.configDir,
                    ctx.customMatchers
                ) ||
                (!record.isDirectory &&
                    exceedsMaxFileSize(record.size, ctx.maxFileSizeBytes))
            ) {
                if (record.isDirectory) {
                    ctx.remoteDirCasingByLower.delete(
                        record.path.toLowerCase()
                    );
                }
                continue;
            }
            this.stateStore.upsertRecord({
                ...record,
                etag: record.isDirectory ? "" : record.etag,
                lastSyncTime: ctx.now,
                path: migratedPath
            });
            if (record.isDirectory) {
                ctx.remoteDirCasingByLower.delete(record.path.toLowerCase());
                ctx.remoteDirCasingByLower.set(
                    migratedPath.toLowerCase(),
                    `${destMovePath}/${suffix}`
                );
            }
        }
        ctx.movedDirPrefixes.push({
            newPrefix,
            oldPathLower,
            oldSegmentCount
        });
        addTaintedDirectoryChain(ctx.taintedDirsLower, oldPath, true);
        addTaintedDirectoryChain(ctx.taintedDirsLower, newPath, true);
        ctx.result.summary.dirsCreatedRemote += 1;
        ctx.result.summary.deletedRemoteDirs += 1;
        ctx.result.events.push(
            {
                isDirectory: true,
                kind: "create_remote_dir",
                path: newPath
            },
            {
                isDirectory: true,
                kind: "delete_remote",
                path: oldPath
            }
        );
    }

    private notifyLocalMutation(path: string): void {
        if (this.onLocalMutation === null) {
            return;
        }
        const normalized: string = util.normalizeVaultPath(path);
        if (normalized !== "") {
            this.onLocalMutation(normalized);
        }
    }

    private async partitionDegradedFileRenames(
        phase2FileEvents: ReadonlyArray<QueuedVaultEvent>,
        phase3FileDeletes: ReadonlyArray<QueuedVaultEvent>,
        signal?: AbortSignal
    ): Promise<{
        activePhase2FileEvents: QueuedVaultEvent[];
        effectivePhase3FileDeletes: QueuedVaultEvent[];
    }> {
        if (typeof this.vault.adapter.exists !== "function") {
            return {
                activePhase2FileEvents: [...phase2FileEvents],
                effectivePhase3FileDeletes: [...phase3FileDeletes]
            };
        }
        const activePhase2FileEvents: QueuedVaultEvent[] = [];
        const effectivePhase3FileDeletes: QueuedVaultEvent[] = [
            ...phase3FileDeletes
        ];
        for (const fileEvent of phase2FileEvents) {
            util.throwIfAborted(signal);
            if (fileEvent.type === "rename" && fileEvent.oldPath !== undefined) {
                const destExists: boolean = await this.vault.adapter.exists(
                    fileEvent.path
                );
                util.throwIfAborted(signal);
                if (!destExists) {
                    effectivePhase3FileDeletes.push({
                        isDirectory: false,
                        path: fileEvent.oldPath,
                        timestamp: fileEvent.timestamp,
                        type: "delete"
                    });
                    continue;
                }
            }
            activePhase2FileEvents.push(fileEvent);
        }
        return { activePhase2FileEvents, effectivePhase3FileDeletes };
    }

    private async promptInteractiveConflict(
        resolver: ConflictResolutionHandler,
        context: ConflictModalContext,
        signal?: AbortSignal
    ): Promise<ConflictResolutionDecision> {
        try {
            const decision: ConflictResolutionDecision =
                await this.runSerializedConflictPrompt(
                    (): Promise<ConflictResolutionDecision> =>
                        resolver(context, signal),
                    signal
                );
            util.throwIfAborted(signal);
            return decision;
        } catch (err: unknown) {
            if (isSyncCancelledError(err) || isSignalAborted(signal)) {
                throw new SyncCancelledError();
            }
            throw err;
        }
    }

    private async readVaultIgnoreFile(signal?: AbortSignal): Promise<string> {
        if (typeof this.vault.adapter.exists !== "function") {
            return "";
        }
        const exists: boolean = await this.vault.adapter.exists(
            util.VAULTDAV_IGNORE_FILE_PATH
        );
        util.throwIfAborted(signal);
        if (!exists) {
            return "";
        }
        if (typeof this.vault.adapter.stat === "function") {
            const ignoreStat: Stat | null = await this.vault.adapter.stat(
                util.VAULTDAV_IGNORE_FILE_PATH
            );
            util.throwIfAborted(signal);
            if (ignoreStat !== null && ignoreStat.type === "folder") {
                throw new Error(
                    `Cannot read ${util.VAULTDAV_IGNORE_FILE_PATH}: path is a directory.`
                );
            }
            if (
                ignoreStat !== null &&
                Number.isFinite(ignoreStat.size) &&
                ignoreStat.size > util.MAX_IGNORE_FILE_BYTES
            ) {
                throw new Error(
                    `${util.VAULTDAV_IGNORE_FILE_PATH} exceeds maximum allowed size of ${util.MAX_IGNORE_FILE_BYTES} bytes.`
                );
            }
        }
        let content: string = "";
        try {
            content = await this.vault.adapter.read(
                util.VAULTDAV_IGNORE_FILE_PATH
            );
        } catch (err: unknown) {
            if (isSyncCancelledError(err) || isSignalAborted(signal)) {
                throw isSyncCancelledError(err) ? err : new SyncCancelledError();
            }
            const stillExists: boolean = await this.vault.adapter.exists(
                util.VAULTDAV_IGNORE_FILE_PATH
            );
            util.throwIfAborted(signal);
            if (!stillExists) {
                return "";
            }
            throw err;
        }
        util.throwIfAborted(signal);
        if (
            content.length > util.MAX_IGNORE_FILE_BYTES ||
            (content !== "" &&
                UTF8_ENCODER.encode(content).byteLength >
                    util.MAX_IGNORE_FILE_BYTES)
        ) {
            throw new Error(
                `${util.VAULTDAV_IGNORE_FILE_PATH} exceeds maximum allowed size of ${util.MAX_IGNORE_FILE_BYTES} bytes.`
            );
        }
        return content;
    }

    private async reconcileDirectoryEtags(
        remoteItems: ReadonlyArray<RemoteItem>,
        localLowerMap: ReadonlyMap<string, LocalItem>,
        deletedRemotePathsLower: ReadonlySet<string>,
        taintedDirsLower: Set<string>,
        now: number,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>
    ): Promise<void> {
        const survivingRemoteExactPaths: Set<string> = new Set<string>();
        const remoteDirsByExactPath: Map<string, RemoteItem> = new Map<
            string,
            RemoteItem
        >();
        const seenRemoteDirsByLower: Map<string, string> = new Map<
            string,
            string
        >();

        for (const item of remoteItems) {
            const normRemotePath: string = util.normalizeVaultPath(item.path);
            if (
                normRemotePath === "" ||
                util.isExcludedPath(
                    normRemotePath,
                    this.configDir,
                    customMatchers
                )
            ) {
                continue;
            }
            const lowerRemotePath: string = normRemotePath.toLowerCase();
            if (deletedRemotePathsLower.has(lowerRemotePath)) {
                continue;
            }
            survivingRemoteExactPaths.add(normRemotePath);
            if (item.isDirectory) {
                const existingRemoteDir: string | undefined =
                    seenRemoteDirsByLower.get(lowerRemotePath);
                if (
                    existingRemoteDir !== undefined &&
                    existingRemoteDir !== normRemotePath
                ) {
                    addTaintedDirectoryChain(
                        taintedDirsLower,
                        normRemotePath,
                        true
                    );
                    addTaintedDirectoryChain(
                        taintedDirsLower,
                        existingRemoteDir,
                        true
                    );
                } else {
                    seenRemoteDirsByLower.set(lowerRemotePath, normRemotePath);
                    remoteDirsByExactPath.set(normRemotePath, item);
                }
            }
            const localMatch: LocalItem | undefined =
                localLowerMap.get(lowerRemotePath);
            const record: SyncStateRecord | undefined =
                this.stateStore.getRecord(normRemotePath);
            if (
                record === undefined ||
                record.path !== normRemotePath ||
                record.isDirectory !== item.isDirectory ||
                (!item.isDirectory && isRemoteModified(item, record)) ||
                (localMatch !== undefined &&
                    (localMatch.isDirectory !== item.isDirectory ||
                        util.normalizeVaultPath(localMatch.path) !==
                            normRemotePath))
            ) {
                addTaintedDirectoryChain(
                    taintedDirsLower,
                    normRemotePath,
                    item.isDirectory
                );
            }
        }

        const currentRecords: Record<string, SyncStateRecord> =
            this.stateStore.getAll();
        for (const record of Object.values(currentRecords)) {
            if (!survivingRemoteExactPaths.has(record.path)) {
                addTaintedDirectoryChain(
                    taintedDirsLower,
                    record.path,
                    record.isDirectory
                );
            }
        }

        let reconciledDirty: boolean = false;
        for (const record of Object.values(currentRecords)) {
            if (
                record.isDirectory &&
                taintedDirsLower.has(record.path.toLowerCase()) &&
                record.etag !== ""
            ) {
                this.stateStore.upsertRecord({
                    ...record,
                    etag: ""
                });
                reconciledDirty = true;
            }
        }
        for (const [exactDirPath, remoteDir] of remoteDirsByExactPath.entries()) {
            if (taintedDirsLower.has(exactDirPath.toLowerCase())) {
                continue;
            }
            const existing: SyncStateRecord | undefined =
                this.stateStore.getRecord(exactDirPath);
            if (
                existing === undefined ||
                !existing.isDirectory ||
                existing.path !== exactDirPath
            ) {
                continue;
            }
            const normalizedRemoteEtag: string = util.normalizeEtag(
                remoteDir.etag
            );
            const remoteMtime: number = util.toSecondPrecision(remoteDir.mtime);
            if (
                existing.etag !== normalizedRemoteEtag ||
                existing.remoteMtime !== remoteMtime
            ) {
                this.stateStore.upsertRecord({
                    ...existing,
                    etag: normalizedRemoteEtag,
                    lastSyncTime: now,
                    remoteMtime
                });
                reconciledDirty = true;
            }
        }
        if (reconciledDirty) {
            await this.stateStore.save();
        }
    }

    private recordTargetedError(
        path: string,
        isDirectory: boolean,
        err: unknown,
        ctx: TargetedSyncContext,
        secondaryPath?: string
    ): void {
        addTaintedDirectoryChain(ctx.taintedDirsLower, path, isDirectory);
        if (secondaryPath !== undefined && secondaryPath !== "") {
            addTaintedDirectoryChain(
                ctx.taintedDirsLower,
                secondaryPath,
                isDirectory
            );
        }
        const msg: string = err instanceof Error ? err.message : String(err);
        const safeMsg: string = redactSensitiveText(msg);
        log.error(`Targeted sync failed for ${path}: ${safeMsg}`);
        ctx.result.errors.push(`${path}: ${safeMsg}`);
        ctx.result.summary.errors += 1;
        ctx.result.events.push({
            isDirectory,
            kind: "error",
            message: safeMsg,
            path
        });
    }

    private recordTargetedOversizedWarning(
        path: string,
        size: number,
        ctx: TargetedSyncContext
    ): void {
        const lowerPath: string = path.toLowerCase();
        if (ctx.warnedOversizedPathsLower.has(lowerPath)) {
            return;
        }
        ctx.warnedOversizedPathsLower.add(lowerPath);
        if (
            recordOversizedFileWarning(
                path,
                size,
                ctx.oversizedTracker,
                ctx.result.events
            )
        ) {
            ctx.result.summary.warnings += 1;
        }
    }

    private async runSerializedConflictPrompt<T>(
        task: () => Promise<T>,
        signal?: AbortSignal
    ): Promise<T> {
        const previous: Promise<void> = this.conflictPromptQueue;
        let release: () => void = (): void => undefined;
        const current: Promise<void> = new Promise<void>(
            (resolve: () => void): void => {
                release = resolve;
            }
        );
        this.conflictPromptQueue = previous.then(
            () => current,
            () => current
        );
        try {
            await previous;
            util.throwIfAborted(signal);
            return await task();
        } finally {
            release();
        }
    }

    public async runSync(signal?: AbortSignal): Promise<SyncResult> {
        util.throwIfAborted(signal);
        const walkWarnings: SyncLogEvent[] = [];
        const customMatchers: ReadonlyArray<CompiledIgnoreRule> =
            await this.loadCustomIgnoreMatchers(walkWarnings, signal);
        util.throwIfAborted(signal);
        await this.client.ensureRemoteBaseDir(signal);
        util.throwIfAborted(signal);
        const stateData: SyncStateData = await this.stateStore.load();
        util.throwIfAborted(signal);

        const currentTarget: string =
            typeof this.client.getRemoteTarget === "function"
                ? this.client.getRemoteTarget()
                : "";
        const previousTarget: string =
            typeof stateData.remoteTarget === "string"
                ? stateData.remoteTarget
                : "";
        const hasMatchingTarget: boolean =
            currentTarget !== "" &&
            previousTarget !== "" &&
            normalizeRemoteTargetKey(previousTarget) ===
                normalizeRemoteTargetKey(currentTarget);
        const currentIgnoreSig: string =
            util.computeIgnoreRulesSignature(customMatchers);
        const previousIgnoreSig: string =
            typeof stateData.ignoreRulesSignature === "string"
                ? stateData.ignoreRulesSignature
                : "";
        const hasMatchingIgnoreRules: boolean =
            previousIgnoreSig === currentIgnoreSig;
        const currentMaxFileSizeMB: number = resolveMaxFileSizeMB(
            this.settings.maxFileSizeMB
        );
        const previousMaxFileSizeMB: number =
            typeof stateData.maxFileSizeMB === "number"
                ? stateData.maxFileSizeMB
                : 0;
        const hasMatchingMaxFileSize: boolean =
            previousMaxFileSizeMB === currentMaxFileSizeMB;
        const shouldAttemptPruning: boolean =
            hasMatchingTarget &&
            hasMatchingIgnoreRules &&
            hasMatchingMaxFileSize &&
            stateData.syncsSinceFullWalk !== undefined &&
            stateData.syncsSinceFullWalk < FULL_WALK_CADENCE - 1;

        const localWalkWarnings: SyncLogEvent[] = [];
        const remoteWalkWarnings: SyncLogEvent[] = [];
        let fellBackToFullWalk: boolean = false;
        const walkOptions: RemoteWalkOptions = shouldAttemptPruning
            ? {
                  canPruneDirectory: createDirectoryPruner(
                      stateData.records,
                      this.configDir,
                      customMatchers
                  ),
                  ...(customMatchers.length > 0
                      ? { customIgnoreMatchers: customMatchers }
                      : {}),
                  onFullWalkFallback: (): void => {
                      fellBackToFullWalk = true;
                  },
                  ...(signal !== undefined ? { signal } : {}),
                  warnings: remoteWalkWarnings
              }
            : {
                  ...(customMatchers.length > 0
                      ? { customIgnoreMatchers: customMatchers }
                      : {}),
                  ...(signal !== undefined ? { signal } : {}),
                  warnings: remoteWalkWarnings
              };

        const remoteWalkPromise: Promise<RemoteItem[]> =
            this.client.walkRemote(walkOptions);
        const localWalkPromise: Promise<LocalItem[]> = this.walkLocal(
            localWalkWarnings,
            signal,
            customMatchers
        );
        const [remoteResult, localResult]: [
            PromiseSettledResult<RemoteItem[]>,
            PromiseSettledResult<LocalItem[]>
        ] = await Promise.allSettled([remoteWalkPromise, localWalkPromise]);
        if (
            signal?.aborted === true ||
            (remoteResult.status === "rejected" &&
                isSyncCancelledError(remoteResult.reason)) ||
            (localResult.status === "rejected" &&
                isSyncCancelledError(localResult.reason))
        ) {
            throw new SyncCancelledError();
        }
        if (remoteResult.status === "rejected") {
            throw remoteResult.reason;
        }
        if (localResult.status === "rejected") {
            throw localResult.reason;
        }
        const remoteItems: RemoteItem[] = remoteResult.value;
        const localItems: LocalItem[] = localResult.value;
        util.throwIfAborted(signal);
        walkWarnings.push(...localWalkWarnings, ...remoteWalkWarnings);

        let effectiveRecords: Record<string, SyncStateRecord> = stateData.records;
        let shouldPersistTarget: boolean = false;

        if (currentTarget !== "") {
            if (
                previousTarget !== "" &&
                normalizeRemoteTargetKey(previousTarget) !==
                    normalizeRemoteTargetKey(currentTarget)
            ) {
                const msg: string =
                    "Remote WebDAV target changed; local sync state was reset to prevent unintended deletions.";
                log.warn(msg);
                walkWarnings.push({
                    kind: "warning",
                    message: msg
                });
                this.stateStore.resetForRemoteTarget(currentTarget);
                effectiveRecords = {};
                shouldPersistTarget = true;
            } else if (previousTarget === "") {
                this.stateStore.setRemoteTarget(currentTarget);
                shouldPersistTarget = true;
            }
        }

        const plan: SyncPlan = buildSyncPlan(
            localItems,
            remoteItems,
            effectiveRecords,
            Date.now(),
            this.configDir,
            customMatchers,
            this.getMaxFileSizeBytes()
        );
        const result: SyncResult = await this.executePlan(
            plan,
            localItems,
            remoteItems,
            walkWarnings,
            signal,
            customMatchers
        );
        if (result.aborted === true) {
            if (currentTarget !== "" && previousTarget === "") {
                this.stateStore.setRemoteTarget("");
            }
            return result;
        }

        let shouldSaveFinalState: boolean = shouldPersistTarget;
        if (currentTarget !== "" && result.cancelled !== true) {
            const performedFullWalk: boolean =
                !shouldAttemptPruning || fellBackToFullWalk;
            const previousCount: number | undefined =
                this.stateStore.getSyncsSinceFullWalk();
            const storedIgnoreSig: string =
                this.stateStore.getIgnoreRulesSignature();
            const storedMaxFileSizeMB: number =
                this.stateStore.getMaxFileSizeMB();
            if (performedFullWalk) {
                if (result.errors.length === 0) {
                    this.stateStore.setSyncsSinceFullWalk(0);
                    this.stateStore.setIgnoreRulesSignature(currentIgnoreSig);
                    this.stateStore.setMaxFileSizeMB(currentMaxFileSizeMB);
                }
            } else {
                this.stateStore.setSyncsSinceFullWalk(
                    Math.min(
                        FULL_WALK_CADENCE - 1,
                        (stateData.syncsSinceFullWalk ?? 0) + 1
                    )
                );
            }
            if (
                this.stateStore.getSyncsSinceFullWalk() !== previousCount ||
                this.stateStore.getIgnoreRulesSignature() !== storedIgnoreSig ||
                this.stateStore.getMaxFileSizeMB() !== storedMaxFileSizeMB
            ) {
                shouldSaveFinalState = true;
            }
        }
        if (shouldSaveFinalState) {
            await this.stateStore.save();
        }
        return result;
    }

    public async runTargetedSync(
        events: ReadonlyArray<QueuedVaultEvent>,
        signal?: AbortSignal
    ): Promise<SyncResult> {
        const now: number = Date.now();
        const summary: SyncRunSummary = createEmptyRunSummary();
        const result: SyncResult = {
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 0,
            errors: [],
            events: [],
            summary,
            timestamp: now,
            uploaded: 0
        };
        this.planReservedConflictPaths.clear();

        if (events.length === 0) {
            return result;
        }
        if (isSignalAborted(signal)) {
            result.cancelled = true;
            return result;
        }

        const ignoreWarnings: SyncLogEvent[] = [];
        let customMatchers: ReadonlyArray<CompiledIgnoreRule> = [];
        try {
            customMatchers = await this.loadCustomIgnoreMatchers(
                ignoreWarnings,
                signal
            );
            util.throwIfAborted(signal);
        } catch (err: unknown) {
            if (isSyncCancelledError(err) || isSignalAborted(signal)) {
                result.cancelled = true;
                return result;
            }
            throw err;
        }
        for (const warning of ignoreWarnings) {
            result.events.push(warning);
            summary.warnings += 1;
        }

        const {
            batchPaths,
            phase1DirEvents,
            phase2FileEvents,
            phase3FileDeletes,
            phase4DirDeletes
        } = this.filterTargetedEvents(events, customMatchers);
        if (
            phase1DirEvents.length === 0 &&
            phase2FileEvents.length === 0 &&
            phase3FileDeletes.length === 0 &&
            phase4DirDeletes.length === 0
        ) {
            return result;
        }

        let stateData: SyncStateData = { records: {}, version: 1 };
        try {
            await this.client.ensureRemoteBaseDir(signal);
            util.throwIfAborted(signal);
            stateData = await this.stateStore.load();
            util.throwIfAborted(signal);
        } catch (err: unknown) {
            if (isSyncCancelledError(err) || isSignalAborted(signal)) {
                result.cancelled = true;
                return result;
            }
            throw err;
        }

        const currentTarget: string =
            typeof this.client.getRemoteTarget === "function"
                ? this.client.getRemoteTarget()
                : "";
        const previousTarget: string =
            typeof stateData.remoteTarget === "string"
                ? stateData.remoteTarget
                : "";
        if (
            currentTarget !== "" &&
            previousTarget !== "" &&
            normalizeRemoteTargetKey(previousTarget) !==
                normalizeRemoteTargetKey(currentTarget)
        ) {
            const msg: string =
                "Remote WebDAV target changed; local sync state was reset to prevent unintended deletions.";
            log.warn(msg);
            result.events.push({
                kind: "warning",
                message: msg
            });
            summary.warnings += 1;
            this.stateStore.resetForRemoteTarget(currentTarget);
            await this.stateStore.save();
        }

        let activePhase2FileEvents: QueuedVaultEvent[] = phase2FileEvents;
        let effectivePhase3FileDeletes: QueuedVaultEvent[] = phase3FileDeletes;
        try {
            const partitioned = await this.partitionDegradedFileRenames(
                phase2FileEvents,
                phase3FileDeletes,
                signal
            );
            activePhase2FileEvents = partitioned.activePhase2FileEvents;
            effectivePhase3FileDeletes = partitioned.effectivePhase3FileDeletes;
        } catch (err: unknown) {
            if (isSyncCancelledError(err) || isSignalAborted(signal)) {
                result.cancelled = true;
                return result;
            }
            throw err;
        }

        const maxFileSizeBytes: number = this.getMaxFileSizeBytes();
        const totalTrackedFiles: number = countTrackedFiles(
            this.stateStore.getAll(),
            this.configDir,
            customMatchers,
            maxFileSizeBytes
        );
        const plannedFileDeletePathsLower: Set<string> = new Set<string>();
        let allowMassDeletion: boolean = false;
        if (effectivePhase3FileDeletes.length > 0) {
            const targetedDeletePlan: SyncPlan = this.buildTargetedDeletePlan(
                effectivePhase3FileDeletes,
                now,
                maxFileSizeBytes
            );
            for (const deleteAction of targetedDeletePlan.actions) {
                if (
                    !deleteAction.isDirectory &&
                    deleteAction.type === "delete_remote"
                ) {
                    plannedFileDeletePathsLower.add(
                        deleteAction.path.toLowerCase()
                    );
                }
            }
            const massDeletionRisk: MassDeletionSummary | null =
                evaluateMassDeletionRisk(
                    targetedDeletePlan,
                    totalTrackedFiles,
                    this.settings,
                    this.configDir,
                    customMatchers
                );
            if (massDeletionRisk !== null) {
                const guardOutcome: "allow" | "aborted" | "cancelled" =
                    await this.enforceMassDeletionGuard(
                        massDeletionRisk,
                        result,
                        signal
                    );
                if (guardOutcome !== "allow") {
                    return result;
                }
                allowMassDeletion = true;
            }
        }

        if (currentTarget !== "" && previousTarget === "") {
            this.stateStore.setRemoteTarget(currentTarget);
        }

        const remoteDirCasingByLower: Map<string, string> = new Map<
            string,
            string
        >();
        for (const record of Object.values(this.stateStore.getAll())) {
            if (record.isDirectory) {
                remoteDirCasingByLower.set(
                    record.path.toLowerCase(),
                    record.path
                );
            }
        }

        const orderedPhase1Dirs: QueuedVaultEvent[] =
            orderPhase1DirectoryEvents(phase1DirEvents);

        const ctx: TargetedSyncContext = {
            allowMassDeletion,
            batchPaths,
            customMatchers,
            ensuredRemoteDirPromisesLower: new Map<string, Promise<void>>(),
            fallbackDeleteDirs: new Set<string>(),
            maxFileSizeBytes,
            movedDirPrefixes: [],
            now,
            oversizedTracker: util.createSkippedPathWarningTracker(),
            plannedFileDeletePathsLower,
            protectedDeleteDirsLower: new Set<string>(),
            remoteDirCasingByLower,
            result,
            signal,
            taintedDirsLower: new Set<string>(),
            totalFiles: Math.max(1, activePhase2FileEvents.length),
            totalTrackedFiles,
            warnedOversizedPathsLower: new Set<string>()
        };

        let cancelled: boolean = isSignalAborted(signal);

        // Phase 1: Shallowest-first sequential directory creates and renames
        for (const dirEvent of orderedPhase1Dirs) {
            if (cancelled || isSignalAborted(signal)) {
                cancelled = true;
                break;
            }
            try {
                if (dirEvent.type === "rename" && dirEvent.oldPath !== undefined) {
                    if (
                        this.isCoveredByMovedDirectory(
                            dirEvent.oldPath,
                            dirEvent.path,
                            ctx.movedDirPrefixes
                        )
                    ) {
                        if (
                            this.stateStore.getRecord(dirEvent.path)
                                ?.isDirectory !== true
                        ) {
                            await this.executeTargetedCreateOrModify(
                                dirEvent.path,
                                1,
                                ctx
                            );
                        }
                        continue;
                    }
                    await this.executeTargetedRename(
                        dirEvent.oldPath,
                        dirEvent.path,
                        true,
                        dirEvent.hasLocalModification === true,
                        1,
                        ctx
                    );
                } else {
                    await this.executeTargetedCreateOrModify(
                        dirEvent.path,
                        1,
                        ctx
                    );
                }
            } catch (err: unknown) {
                if (isSyncCancelledError(err)) {
                    addTaintedDirectoryChain(
                        ctx.taintedDirsLower,
                        dirEvent.path,
                        true
                    );
                    if (dirEvent.oldPath !== undefined) {
                        addTaintedDirectoryChain(
                            ctx.taintedDirsLower,
                            dirEvent.oldPath,
                            true
                        );
                    }
                    cancelled = true;
                    break;
                }
                this.recordTargetedError(
                    dirEvent.path,
                    true,
                    err,
                    ctx,
                    dirEvent.oldPath
                );
            }
        }

        // Phase 2: Dependency-ordered concurrent file renames, creates, and modifies
        if (
            !cancelled &&
            !isResultAborted(result) &&
            !isSignalAborted(signal) &&
            activePhase2FileEvents.length > 0
        ) {
            const phase2Waves: QueuedVaultEvent[][] =
                partitionPhase2FileWaves(activePhase2FileEvents);
            let nextFileIndex: number = 1;
            for (const wave of phase2Waves) {
                if (
                    cancelled ||
                    isResultAborted(result) ||
                    isSignalAborted(signal)
                ) {
                    if (isSignalAborted(signal)) {
                        cancelled = true;
                    }
                    break;
                }
                const waveStartIndex: number = nextFileIndex;
                nextFileIndex += wave.length;
                const fileTasks: Array<() => Promise<void>> = wave.map(
                    (fileEvent: QueuedVaultEvent, index: number) =>
                        (): Promise<void> =>
                            this.executeTargetedFileEvent(
                                fileEvent,
                                waveStartIndex + index,
                                ctx
                            )
                );
                try {
                    await util.runConcurrent(
                        fileTasks,
                        TRANSFER_CONCURRENCY,
                        signal
                    );
                } catch (err: unknown) {
                    if (isSyncCancelledError(err)) {
                        cancelled = true;
                        break;
                    }
                    throw err;
                }
            }
        }

        // Phase 3: Concurrent file deletes
        if (
            !cancelled &&
            !isResultAborted(result) &&
            !isSignalAborted(signal) &&
            effectivePhase3FileDeletes.length > 0
        ) {
            const deleteTasks: Array<() => Promise<void>> =
                effectivePhase3FileDeletes.map(
                    (deleteEvent: QueuedVaultEvent, index: number) =>
                        async (): Promise<void> => {
                            try {
                                util.throwIfAborted(signal);
                                await this.executeTargetedDelete(
                                    deleteEvent.path,
                                    false,
                                    index + 1,
                                    ctx
                                );
                            } catch (err: unknown) {
                                if (isSyncCancelledError(err)) {
                                    addTaintedDirectoryChain(
                                        ctx.taintedDirsLower,
                                        deleteEvent.path,
                                        false
                                    );
                                    throw err;
                                }
                                this.recordTargetedError(
                                    deleteEvent.path,
                                    false,
                                    err,
                                    ctx
                                );
                            }
                        }
                );
            try {
                await util.runConcurrent(
                    deleteTasks,
                    TRANSFER_CONCURRENCY,
                    signal
                );
            } catch (err: unknown) {
                if (isSyncCancelledError(err)) {
                    cancelled = true;
                } else {
                    throw err;
                }
            }
        }

        // Phase 4: Deepest-first sequential directory deletes (explicit + fallback rename old dirs)
        if (!cancelled && !isResultAborted(result) && !isSignalAborted(signal)) {
            const dedupedDirDeletes: Map<string, string> = new Map<
                string,
                string
            >();
            for (const dirPath of phase4DirDeletes) {
                const lower: string = dirPath.toLowerCase();
                if (!dedupedDirDeletes.has(lower)) {
                    dedupedDirDeletes.set(lower, dirPath);
                }
            }
            for (const fallbackDir of ctx.fallbackDeleteDirs) {
                const lower: string = fallbackDir.toLowerCase();
                if (!dedupedDirDeletes.has(lower)) {
                    dedupedDirDeletes.set(lower, fallbackDir);
                }
            }
            const sortedDirDeletes: string[] = Array.from(
                dedupedDirDeletes.values()
            ).sort((a: string, b: string) => {
                const depthDiff: number =
                    util.getPathDepth(b) - util.getPathDepth(a);
                if (depthDiff !== 0) {
                    return depthDiff;
                }
                return a < b ? -1 : a > b ? 1 : 0;
            });
            for (const dirPath of sortedDirDeletes) {
                if (cancelled || isSignalAborted(signal)) {
                    cancelled = true;
                    break;
                }
                try {
                    await this.executeTargetedDelete(dirPath, true, 1, ctx);
                } catch (err: unknown) {
                    if (isSyncCancelledError(err)) {
                        addTaintedDirectoryChain(
                            ctx.taintedDirsLower,
                            dirPath,
                            true
                        );
                        cancelled = true;
                        break;
                    }
                    this.recordTargetedError(dirPath, true, err, ctx);
                }
            }
        }

        if (appendOversizedSummaryWarning(ctx.oversizedTracker, ctx.result.events)) {
            ctx.result.summary.warnings += 1;
        }
        this.flushTaintedDirectoryEtags(ctx.taintedDirsLower);
        await this.stateStore.save();
        if (cancelled || isSignalAborted(signal)) {
            result.cancelled = true;
        }
        return result;
    }

    private skipTargetedOversizedFile(
        path: string,
        size: number,
        ctx: TargetedSyncContext
    ): void {
        this.stateStore.removeRecord(path);
        addProtectedAndTaintedAncestors(path, ctx);
        this.recordTargetedOversizedWarning(path, size, ctx);
    }

    private skipTargetedOversizedRename(
        oldPath: string,
        newPath: string,
        oldState: SyncStateRecord | undefined,
        warningPath: string,
        warningSize: number,
        ctx: TargetedSyncContext
    ): void {
        if (oldState !== undefined && !oldState.isDirectory) {
            this.stateStore.removeRecord(oldPath);
        }
        const newState: SyncStateRecord | undefined =
            this.stateStore.getRecord(newPath);
        if (newState !== undefined && !newState.isDirectory) {
            this.stateStore.removeRecord(newPath);
        }
        addProtectedAndTaintedAncestors(oldPath, ctx);
        addProtectedAndTaintedAncestors(newPath, ctx);
        this.recordTargetedOversizedWarning(warningPath, warningSize, ctx);
    }

    private async tryNativeTrashLocalItem(
        targetPath: string,
        normalizedPath: string,
        isDirectory: boolean,
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>
    ): Promise<boolean> {
        if (
            typeof this.vault.getAbstractFileByPath !== "function" ||
            typeof this.fileManager?.trashFile !== "function"
        ) {
            return false;
        }
        const abstractFile: TAbstractFile | null =
            this.vault.getAbstractFileByPath(targetPath);
        if (abstractFile === null) {
            return false;
        }
        const abstractKind: "file" | "folder" | "unknown" =
            classifyAbstractFile(abstractFile);
        if (!isDirectory && abstractKind === "folder") {
            throw new Error(
                `Local file delete refused because target is a directory: ${normalizedPath}`
            );
        }
        if (isDirectory && abstractKind === "file") {
            throw new Error(
                `Local directory delete refused because target is a file: ${normalizedPath}`
            );
        }
        if (
            isDirectory &&
            abstractKind === "folder" &&
            hasNonEmptyFolderChildren(abstractFile)
        ) {
            throw new Error(
                `ENOTEMPTY: Local directory not empty: ${normalizedPath}`
            );
        }
        const abstractNormPath: string =
            typeof abstractFile.path === "string"
                ? util.normalizeVaultPath(abstractFile.path)
                : "";
        const matchesExpectedKind: boolean =
            (isDirectory && abstractKind === "folder") ||
            (!isDirectory && abstractKind === "file");
        const isSafeIdentity: boolean =
            abstractNormPath !== "" &&
            !util.isExcludedPath(
                abstractNormPath,
                this.configDir,
                customMatchers
            ) &&
            (abstractFile.path === targetPath ||
                abstractNormPath === normalizedPath);
        if (!matchesExpectedKind || !isSafeIdentity) {
            return false;
        }
        util.throwIfAborted(signal);
        this.notifyLocalMutation(targetPath);
        await this.fileManager.trashFile(abstractFile);
        this.notifyLocalMutation(targetPath);
        return true;
    }

    private tryReserveDegradedFileDelete(
        oldPath: string,
        oldState: SyncStateRecord | undefined,
        ctx: TargetedSyncContext
    ): boolean {
        if (ctx.result.aborted === true) {
            return false;
        }
        if (
            oldState === undefined ||
            oldState.isDirectory ||
            exceedsMaxFileSize(oldState.size, ctx.maxFileSizeBytes) ||
            ctx.allowMassDeletion
        ) {
            return true;
        }
        const lowerOldPath: string = oldPath.toLowerCase();
        if (ctx.plannedFileDeletePathsLower.has(lowerOldPath)) {
            return true;
        }
        const projectedDeletions: number =
            ctx.plannedFileDeletePathsLower.size + 1;
        if (
            exceedsMassDeletionThresholds(
                projectedDeletions,
                ctx.totalTrackedFiles,
                this.settings
            )
        ) {
            const message: string = "Mass deletion aborted by safety guard.";
            ctx.result.aborted = true;
            ctx.result.errors.push(message);
            ctx.result.summary.errors += 1;
            ctx.result.events.push({
                kind: "error",
                message
            });
            return false;
        }
        ctx.plannedFileDeletePathsLower.add(lowerOldPath);
        return true;
    }

    private async uploadContent(
        normalizedPath: string,
        content: ArrayBuffer,
        localMtime: number,
        fileIndex: number,
        totalFiles: number,
        signal?: AbortSignal
    ): Promise<RemoteItem> {
        util.throwIfAborted(signal);
        this.assertWithinMaxFileSize(normalizedPath, content.byteLength);
        if (content.byteLength > MAX_CHUNKED_FILE_SIZE_BYTES) {
            throw new Error(
                `Upload refused on oversized file (${content.byteLength} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${normalizedPath}`
            );
        }
        const thresholdBytes: number = this.getChunkingThresholdBytes();
        if (content.byteLength > thresholdBytes) {
            return await this.client.uploadFileChunked(
                normalizedPath,
                content,
                localMtime,
                (chunkIndex: number, totalChunks: number): void => {
                    if (this.progressReporter !== null && !signal?.aborted) {
                        this.progressReporter.reportProgress(
                            formatTransferProgress(
                                "Uploading",
                                normalizedPath,
                                fileIndex,
                                totalFiles,
                                chunkIndex,
                                totalChunks
                            )
                        );
                    }
                },
                signal
            );
        }
        if (this.progressReporter !== null && !signal?.aborted) {
            this.progressReporter.reportProgress(
                formatTransferProgress(
                    "Uploading",
                    normalizedPath,
                    fileIndex,
                    totalFiles
                )
            );
        }
        return await this.client.uploadFile(
            normalizedPath,
            content,
            localMtime,
            signal
        );
    }

    private validateLocalWalkEntry(
        rawPath: string,
        isDirectory: boolean,
        customMatchers: ReadonlyArray<CompiledIgnoreRule> | undefined,
        recordSkippedWarning: (isDir: boolean, message: string) => void
    ): { depth: number; normalizedPath: string } | null {
        const entryKind: "file" | "folder" = isDirectory ? "folder" : "file";
        if (rawPath.trim() !== rawPath) {
            if (
                !util.isRawPathExcluded(
                    rawPath,
                    this.configDir,
                    customMatchers
                )
            ) {
                const safeDisplay: string = redactSensitiveText(
                    util.formatSkippedPathForLog(rawPath)
                );
                recordSkippedWarning(
                    isDirectory,
                    `Skipping local ${entryKind} with leading or trailing whitespace: ${safeDisplay}`
                );
            }
            return null;
        }
        const normalizedPath: string = util.normalizeVaultPath(rawPath);
        if (normalizedPath === "") {
            if (
                !util.isRawPathExcluded(
                    rawPath,
                    this.configDir,
                    customMatchers
                )
            ) {
                const safeDisplay: string = redactSensitiveText(
                    util.formatSkippedPathForLog(rawPath)
                );
                recordSkippedWarning(
                    isDirectory,
                    `Skipping invalid local ${entryKind} path: ${safeDisplay}`
                );
            }
            return null;
        }
        if (
            util.isExcludedPath(normalizedPath, this.configDir, customMatchers)
        ) {
            return null;
        }
        const depth: number = countNormalizedPathDepth(normalizedPath);
        if (depth > util.MAX_WALK_DEPTH) {
            const safeDisplay: string = redactSensitiveText(
                util.formatSkippedPathForLog(normalizedPath)
            );
            recordSkippedWarning(
                isDirectory,
                `Skipping local ${entryKind} exceeding maximum depth (${util.MAX_WALK_DEPTH}): ${safeDisplay}`
            );
            return null;
        }
        return { depth, normalizedPath };
    }

    public async walkLocal(
        warnings?: SyncLogEvent[],
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
        maxItems?: number
    ): Promise<LocalItem[]> {
        util.throwIfAborted(signal);
        const effectiveMaxItems: number = resolveMaxWalkItems(maxItems);
        const discovered: LocalItem[] = [];
        const seenLowerPaths: Map<string, string> = new Map<string, string>();
        const visitedLowerDirs: Set<string> = new Set<string>([""]);
        const tracker: SkippedPathWarningTracker =
            util.createSkippedPathWarningTracker();
        const recordSkippedWarning = (
            isDirectory: boolean,
            message: string
        ): void => {
            if (tracker.emitted < tracker.maxWarnings) {
                tracker.emitted += 1;
                log.warn(message);
                warnings?.push({
                    isDirectory,
                    kind: "warning",
                    message
                });
            } else {
                tracker.omitted += 1;
            }
        };
        let queue: string[] = [""];

        while (queue.length > 0) {
            util.throwIfAborted(signal);
            const currentBatch: string[] = queue;
            queue = [];

            const batchLists: ListedFiles[] = await util.runConcurrent(
                currentBatch.map(
                    (dirPath: string) => async (): Promise<ListedFiles> => {
                        util.throwIfAborted(signal);
                        try {
                            return await this.vault.adapter.list(dirPath);
                        } catch (err: unknown) {
                            if (isSyncCancelledError(err)) {
                                throw err;
                            }
                            log.error(`Failed to list directory ${dirPath}`, err);
                            throw err;
                        }
                    }
                ),
                TRANSFER_CONCURRENCY,
                signal
            );

            const candidates: WalkStatCandidate[] = [];
            for (const listed of batchLists) {
                for (const folderRaw of listed.folders) {
                    const validated: {
                        depth: number;
                        normalizedPath: string;
                    } | null = this.validateLocalWalkEntry(
                        folderRaw,
                        true,
                        customMatchers,
                        recordSkippedWarning
                    );
                    if (validated === null) {
                        continue;
                    }
                    const folderPath: string = validated.normalizedPath;
                    const depth: number = validated.depth;
                    const lowerFolder: string = folderPath.toLowerCase();
                    const existingFolder: string | undefined =
                        seenLowerPaths.get(lowerFolder);
                    if (existingFolder !== undefined) {
                        if (existingFolder !== folderPath) {
                            const msg: string = `Skipping case-colliding local folder: ${folderPath} (collides with ${existingFolder})`;
                            log.warn(msg);
                            warnings?.push({
                                isDirectory: true,
                                kind: "warning",
                                message: msg,
                                path: folderPath
                            });
                        }
                        continue;
                    }
                    if (discovered.length + candidates.length >= effectiveMaxItems) {
                        throw new Error(
                            `Local walk aborted: discovered items exceeded maximum limit (${effectiveMaxItems})`
                        );
                    }
                    seenLowerPaths.set(lowerFolder, folderPath);
                    candidates.push({
                        depth,
                        isDirectory: true,
                        lowerPath: lowerFolder,
                        normalizedPath: folderPath,
                        rawPath: folderRaw
                    });
                }

                for (const fileRaw of listed.files) {
                    const validated: {
                        depth: number;
                        normalizedPath: string;
                    } | null = this.validateLocalWalkEntry(
                        fileRaw,
                        false,
                        customMatchers,
                        recordSkippedWarning
                    );
                    if (validated === null) {
                        continue;
                    }
                    const filePath: string = validated.normalizedPath;
                    const depth: number = validated.depth;
                    const lowerFile: string = filePath.toLowerCase();
                    const existingFile: string | undefined =
                        seenLowerPaths.get(lowerFile);
                    if (existingFile !== undefined) {
                        if (existingFile !== filePath) {
                            const msg: string = `Skipping case-colliding local file: ${filePath} (collides with ${existingFile})`;
                            log.warn(msg);
                            warnings?.push({
                                isDirectory: false,
                                kind: "warning",
                                message: msg,
                                path: filePath
                            });
                        }
                        continue;
                    }
                    if (discovered.length + candidates.length >= effectiveMaxItems) {
                        throw new Error(
                            `Local walk aborted: discovered items exceeded maximum limit (${effectiveMaxItems})`
                        );
                    }
                    candidates.push({
                        depth,
                        isDirectory: false,
                        lowerPath: lowerFile,
                        normalizedPath: filePath,
                        rawPath: fileRaw
                    });
                }
            }

            const statResults: WalkStatResult[] = await util.runConcurrent(
                candidates.map(
                    (candidate: WalkStatCandidate) =>
                        async (): Promise<WalkStatResult> => {
                            util.throwIfAborted(signal);
                            let stat: Stat | null = await this.vault.adapter.stat(
                                candidate.normalizedPath
                            );
                            let resolvedFsPath: string = candidate.normalizedPath;
                            if (
                                stat === null &&
                                candidate.rawPath !== candidate.normalizedPath
                            ) {
                                util.throwIfAborted(signal);
                                const rawStat: Stat | null =
                                    await this.vault.adapter.stat(
                                        candidate.rawPath
                                    );
                                if (rawStat !== null) {
                                    stat = rawStat;
                                    resolvedFsPath = candidate.rawPath;
                                }
                            }
                            return { resolvedFsPath, stat };
                        }
                ),
                WALK_STAT_CONCURRENCY,
                signal
            );

            for (let i: number = 0; i < candidates.length; i += 1) {
                const candidate: WalkStatCandidate | undefined = candidates[i];
                const statResult: WalkStatResult | undefined = statResults[i];
                if (candidate === undefined || statResult === undefined) {
                    continue;
                }
                const { resolvedFsPath, stat } = statResult;
                if (candidate.isDirectory) {
                    const mtime: number =
                        stat !== null && Number.isFinite(stat.mtime) && stat.mtime > 0
                            ? stat.mtime
                            : 0;
                    const ctime: number =
                        stat !== null && Number.isFinite(stat.ctime) && stat.ctime > 0
                            ? stat.ctime
                            : mtime;
                    const folderItem: LocalItem = {
                        ctime,
                        isDirectory: true,
                        mtime,
                        path: candidate.normalizedPath,
                        size: 0
                    };
                    if (resolvedFsPath !== candidate.normalizedPath) {
                        folderItem.fsPath = resolvedFsPath;
                    }
                    discovered.push(folderItem);
                    if (!visitedLowerDirs.has(candidate.lowerPath)) {
                        visitedLowerDirs.add(candidate.lowerPath);
                        if (candidate.depth < util.MAX_WALK_DEPTH) {
                            queue.push(resolvedFsPath);
                        } else {
                            const safeDisplay: string = redactSensitiveText(
                                util.formatSkippedPathForLog(
                                    candidate.normalizedPath
                                )
                            );
                            recordSkippedWarning(
                                true,
                                `Skipping descendants of local folder at maximum depth (${util.MAX_WALK_DEPTH}): ${safeDisplay}`
                            );
                        }
                    }
                } else {
                    const existingFile: string | undefined = seenLowerPaths.get(
                        candidate.lowerPath
                    );
                    if (existingFile !== undefined) {
                        if (existingFile !== candidate.normalizedPath) {
                            const msg: string = `Skipping case-colliding local file: ${candidate.normalizedPath} (collides with ${existingFile})`;
                            log.warn(msg);
                            warnings?.push({
                                isDirectory: false,
                                kind: "warning",
                                message: msg,
                                path: candidate.normalizedPath
                            });
                        }
                        continue;
                    }
                    if (stat === null) {
                        continue;
                    }
                    seenLowerPaths.set(
                        candidate.lowerPath,
                        candidate.normalizedPath
                    );
                    const safeMtime: number =
                        Number.isFinite(stat.mtime) && stat.mtime > 0 ? stat.mtime : 0;
                    const safeCtime: number =
                        Number.isFinite(stat.ctime) && stat.ctime > 0 ? stat.ctime : 0;
                    const mtime: number = safeMtime > 0 ? safeMtime : safeCtime;
                    const fileItem: LocalItem = {
                        ctime: safeCtime > 0 ? safeCtime : mtime,
                        isDirectory: false,
                        mtime,
                        path: candidate.normalizedPath,
                        size:
                            Number.isFinite(stat.size) && stat.size > 0
                                ? stat.size
                                : 0
                    };
                    if (resolvedFsPath !== candidate.normalizedPath) {
                        fileItem.fsPath = resolvedFsPath;
                    }
                    discovered.push(fileItem);
                }
            }
        }

        if (tracker.omitted > 0) {
            const summaryMsg: string = `Skipped ${tracker.omitted} additional local path(s) due to invalid path names or depth limits.`;
            log.warn(summaryMsg);
            warnings?.push({
                kind: "warning",
                message: summaryMsg
            });
        }

        return discovered;
    }
}
