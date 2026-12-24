import type { Stat, Vault } from "obsidian";
import { log, redactSensitiveText } from "../log";
import { sanitizeSyncDirection } from "../settings_schema";
import type {
    CompiledIgnoreRule,
    ConfigSyncOptions,
    SkippedPathWarningTracker,
    SyncResult,
    SyncStateRecord,
    VaultDavSettings
} from "../types";
import { util } from "../utilities";
import type { WebDavClient } from "../webdav/client";
import {
    addProtectedAndTaintedAncestors,
    addTaintedDirectoryChain,
    appendBoundedWarning,
    countTrackedFilesInStore,
    exceedsMassDeletionThresholds,
    exceedsMaxFileSize,
    isResultAborted,
    recordOversizedFileWarning,
    recordRemoteModifiedDeleteWarning,
    resolveLocalFsPath,
    resolveRemotePathCasing,
    statLocalPathSafe,
    type SyncTransferExecutors
} from "./engine_helpers";
import type { SyncStateStore } from "./state";
import { addSafeNonNegativeInt } from "./storage";
import type { MovedDirPrefix } from "./targeted_order";

export interface FallbackDirDeleteEntry {
    afterPrefixIndex: number;
    fsPath?: string;
    path: string;
}

export interface TargetedSyncContext {
    allowMassDeletion: boolean;
    batchPaths: Set<string>;
    conflictExistingPaths: Set<string> | null;
    conflictExistingPathsLower: Set<string> | null;
    customMatchers: ReadonlyArray<CompiledIgnoreRule>;
    ensuredRemoteDirPromisesLower: Map<string, Promise<void>>;
    fallbackCaseOnlyDeleteDirs: FallbackDirDeleteEntry[];
    fallbackDeleteDirs: FallbackDirDeleteEntry[];
    listedConflictParentsLower: Map<string, Promise<void>>;
    maxFileSizeBytes: number;
    migratedDirRenameCount: number;
    movedDirPrefixes: MovedDirPrefix[];
    now: number;
    oversizedTracker: SkippedPathWarningTracker;
    plannedFileDeletePathsLower: Set<string>;
    protectedDeleteDirsLower: Set<string>;
    remoteDirCasingByLower: Map<string, string>;
    remoteModifiedDeleteTracker: SkippedPathWarningTracker;
    result: SyncResult;
    runtime: TargetedSyncRuntime;
    signal?: AbortSignal;
    staleCaseOnlyRemoteDirCasingByLower: Map<string, string>;
    stateChildrenByParentLower: Map<string, Map<string, string>> | null;
    taintedDirsLower: Set<string>;
    totalFiles: number;
    totalTrackedFiles: number | null;
    typeConflictTracker: SkippedPathWarningTracker;
    warnedOversizedPathsLower: Set<string>;
}

export interface TargetedSyncRuntime extends SyncTransferExecutors {
    readonly client: WebDavClient;
    readonly configDirLower: string;
    readonly configSyncOptions?: Readonly<ConfigSyncOptions>;
    readonly deleteLocalItem?: (
        path: string,
        isDirectory: boolean,
        fsPath?: string,
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
        expectedLocalSize?: number,
        expectedLocalMtime?: number
    ) => Promise<void>;
    readonly settings: VaultDavSettings;
    readonly stateStore: SyncStateStore;
    readonly transferConcurrency?: number;
    readonly vault: Vault;
}

export function addPathToStateChildrenIndex(
    index: Map<string, Map<string, string>>,
    path: string
): void {
    let child: string = path;
    while (child !== "") {
        const parent: string = util.getParentPathNormalized(child);
        if (parent === "") {
            break;
        }
        const parentLower: string = parent.toLowerCase();
        const childLower: string = child.toLowerCase();
        let bucket: Map<string, string> | undefined = index.get(parentLower);
        if (bucket === undefined) {
            bucket = new Map<string, string>();
            index.set(parentLower, bucket);
        }
        const alreadyLinked: boolean = bucket.has(childLower);
        bucket.set(childLower, child);
        if (alreadyLinked) {
            break;
        }
        child = parent;
    }
}

export function buildLocalDirFsPathMap(
    normalizedPath: string,
    effectiveFsPath: string | undefined
): Map<string, string> | undefined {
    if (effectiveFsPath === undefined || effectiveFsPath === normalizedPath) {
        return undefined;
    }
    const safeFsPath: string = resolveLocalFsPath(
        normalizedPath,
        undefined,
        effectiveFsPath
    );
    if (safeFsPath === normalizedPath || safeFsPath.includes("\\")) {
        return undefined;
    }
    const normLevels: string[] = util.getNormalizedFolderLevels(normalizedPath, false);
    if (normLevels.length === 0) {
        return undefined;
    }
    const fsParts: string[] = safeFsPath.split("/");
    if (fsParts.length !== util.countNormalizedPathDepth(normalizedPath)) {
        return undefined;
    }
    const dirMap: Map<string, string> = new Map<string, string>();
    for (let i: number = 0; i < normLevels.length; i += 1) {
        const normLevel: string | undefined = normLevels[i];
        if (normLevel === undefined) {
            continue;
        }
        const fsLevel: string = fsParts.slice(0, i + 1).join("/");
        if (fsLevel !== normLevel) {
            dirMap.set(normLevel.toLowerCase(), fsLevel);
        }
    }
    return dirMap.size > 0 ? dirMap : undefined;
}

export function getTotalTrackedFiles(ctx: TargetedSyncContext): number {
    if (ctx.totalTrackedFiles === null) {
        ctx.totalTrackedFiles = countTrackedFilesInStore(
            ctx.runtime.stateStore,
            ctx.runtime.configDirLower,
            ctx.customMatchers,
            ctx.maxFileSizeBytes,
            ctx.runtime.configSyncOptions
        );
    }
    return ctx.totalTrackedFiles;
}

export function isDownloadOnlySyncDirection(ctx: TargetedSyncContext): boolean {
    return sanitizeSyncDirection(ctx.runtime.settings.syncDirection) === "download_only";
}

export function recordTargetedDirEvent(
    ctx: TargetedSyncContext,
    kind: "create_remote_dir" | "delete_remote",
    path: string
): void {
    if (kind === "create_remote_dir") {
        ctx.result.summary.dirsCreatedRemote += 1;
    } else {
        ctx.result.summary.deletedRemoteDirs += 1;
    }
    ctx.result.events.push({ isDirectory: true, kind, path });
}

export function recordTargetedError(
    path: string,
    isDirectory: boolean,
    err: unknown,
    ctx: TargetedSyncContext,
    secondaryPath?: string
): void {
    addProtectedAndTaintedAncestors(path, ctx.protectedDeleteDirsLower, ctx.taintedDirsLower);
    addTaintedDirectoryChain(ctx.taintedDirsLower, path, isDirectory);
    if (secondaryPath !== undefined && secondaryPath !== "") {
        addProtectedAndTaintedAncestors(
            secondaryPath,
            ctx.protectedDeleteDirsLower,
            ctx.taintedDirsLower
        );
        addTaintedDirectoryChain(ctx.taintedDirsLower, secondaryPath, isDirectory);
    }
    const msg: string = err instanceof Error ? err.message : String(err);
    const safeMsg: string = redactSensitiveText(msg);
    log.error(`Targeted sync failed for ${path}: ${safeMsg}`);
    ctx.result.errors.push(`${path}: ${safeMsg}`);
    ctx.result.summary.errors += 1;
    ctx.result.events.push({ isDirectory, kind: "error", message: safeMsg, path });
}

export function recordTargetedFileTransfer(
    ctx: TargetedSyncContext,
    kind: "download" | "upload",
    path: string,
    size: number
): void {
    if (kind === "download") {
        ctx.result.downloaded += 1;
        ctx.result.summary.downloaded += 1;
        ctx.result.summary.bytesDownloaded = addSafeNonNegativeInt(
            ctx.result.summary.bytesDownloaded,
            size
        );
    } else {
        ctx.result.uploaded += 1;
        ctx.result.summary.uploaded += 1;
        ctx.result.summary.bytesUploaded = addSafeNonNegativeInt(
            ctx.result.summary.bytesUploaded,
            size
        );
    }
    ctx.result.events.push({ isDirectory: false, kind, path, size });
}

export function recordTargetedOversizedWarning(
    path: string,
    size: number,
    ctx: TargetedSyncContext
): void {
    const lowerPath: string = path.toLowerCase();
    if (ctx.warnedOversizedPathsLower.has(lowerPath)) {
        return;
    }
    ctx.warnedOversizedPathsLower.add(lowerPath);
    if (recordOversizedFileWarning(path, size, ctx.oversizedTracker, ctx.result.events)) {
        ctx.result.summary.warnings += 1;
    }
}

export function recordTargetedRemoteModifiedDeleteSkip(
    normalizedPath: string,
    ctx: TargetedSyncContext
): void {
    ctx.runtime.stateStore.removeRecord(normalizedPath);
    if (
        recordRemoteModifiedDeleteWarning(
            normalizedPath,
            ctx.remoteModifiedDeleteTracker,
            ctx.result.events
        )
    ) {
        ctx.result.summary.warnings += 1;
    }
}

export function recordTargetedTypeConflict(
    normalizedPath: string,
    isDirectory: boolean,
    message: string,
    ctx: TargetedSyncContext
): void {
    if (
        appendBoundedWarning(
            ctx.typeConflictTracker,
            ctx.result.events,
            isDirectory,
            message,
            normalizedPath
        )
    ) {
        ctx.result.summary.warnings += 1;
    }
    addProtectedAndTaintedAncestors(
        normalizedPath,
        ctx.protectedDeleteDirsLower,
        ctx.taintedDirsLower
    );
    addTaintedDirectoryChain(ctx.taintedDirsLower, normalizedPath, isDirectory);
}

export function resolveRemoteDirPathCasing(
    normalizedDirPath: string,
    remoteDirCasingByLower: ReadonlyMap<string, string>
): string {
    const dirLower: string = normalizedDirPath.toLowerCase();
    const cachedDir: string | undefined = remoteDirCasingByLower.get(dirLower);
    if (cachedDir !== undefined) {
        const normCased: string = util.normalizeVaultPath(cachedDir);
        if (normCased !== "" && normCased.toLowerCase() === dirLower) {
            return normCased;
        }
    }
    return resolveRemotePathCasing(
        normalizedDirPath,
        undefined,
        remoteDirCasingByLower
    );
}

export function resolveTargetedRemoteSourcePath(
    normalizedPath: string,
    isDirectory: boolean,
    ctx: TargetedSyncContext
): string {
    if (ctx.staleCaseOnlyRemoteDirCasingByLower.size > 0) {
        const levels: string[] = util.getNormalizedFolderLevels(normalizedPath, isDirectory);
        for (let i: number = levels.length - 1; i >= 0; i -= 1) {
            const level: string | undefined = levels[i];
            if (level === undefined) {
                continue;
            }
            const levelLower: string = level.toLowerCase();
            const overrideCasing: string | undefined =
                ctx.staleCaseOnlyRemoteDirCasingByLower.get(levelLower);
            if (overrideCasing !== undefined) {
                const normOverride: string = util.normalizeVaultPath(overrideCasing);
                if (normOverride !== "" && normOverride.toLowerCase() === levelLower) {
                    return `${normOverride}${normalizedPath.slice(level.length)}`;
                }
            }
        }
    }
    if (isDirectory) {
        return resolveRemoteDirPathCasing(
            normalizedPath,
            ctx.remoteDirCasingByLower
        );
    }
    return resolveRemotePathCasing(normalizedPath, undefined, ctx.remoteDirCasingByLower);
}

export function seedRemoteDirCasingFromBatch(
    batchPaths: ReadonlySet<string>,
    stateStore: SyncStateStore
): Map<string, string> {
    const remoteDirCasingByLower: Map<string, string> = new Map<string, string>();
    const checkedLevelsLower: Set<string> = new Set<string>();
    for (const batchPath of batchPaths) {
        for (const level of util.getNormalizedFolderLevels(batchPath, true)) {
            const levelLower: string = level.toLowerCase();
            if (checkedLevelsLower.has(levelLower)) {
                continue;
            }
            checkedLevelsLower.add(levelLower);
            const record: SyncStateRecord | undefined = stateStore.getRecord(level);
            if (record?.isDirectory === true) {
                remoteDirCasingByLower.set(levelLower, record.path);
            }
        }
    }
    return remoteDirCasingByLower;
}

export function shouldSkipTargetedPath(
    normalizedPath: string,
    ctx: TargetedSyncContext
): boolean {
    return (
        isResultAborted(ctx.result) ||
        isDownloadOnlySyncDirection(ctx) ||
        util.isExcludedNormalizedPath(
            normalizedPath,
            ctx.runtime.configDirLower,
            ctx.customMatchers,
            ctx.runtime.configSyncOptions
        )
    );
}

export function skipTargetedOversizedFile(
    path: string,
    size: number,
    ctx: TargetedSyncContext
): void {
    ctx.runtime.stateStore.removeRecord(path);
    addProtectedAndTaintedAncestors(path, ctx.protectedDeleteDirsLower, ctx.taintedDirsLower);
    recordTargetedOversizedWarning(path, size, ctx);
}

export async function statWithFsPathFallback(
    vault: Vault,
    normalizedPath: string,
    fsPath: string | undefined,
    signal?: AbortSignal
): Promise<{ effectiveFsPath: string | undefined; stat: Stat | null }> {
    let localStat: Stat | null = await statLocalPathSafe(vault.adapter, normalizedPath);
    util.throwIfAborted(signal);
    let effectiveFsPath: string | undefined = undefined;
    if (localStat === null && fsPath !== undefined && fsPath !== normalizedPath) {
        localStat = await statLocalPathSafe(vault.adapter, fsPath);
        util.throwIfAborted(signal);
        if (localStat !== null) {
            effectiveFsPath = fsPath;
        }
    }
    return { effectiveFsPath, stat: localStat };
}

export function taintTargetedCancelPaths(
    ctx: TargetedSyncContext,
    primaryPath: string,
    isDirectory: boolean,
    effectiveOldPath?: string,
    originalOldPath?: string
): void {
    addTaintedDirectoryChain(ctx.taintedDirsLower, primaryPath, isDirectory);
    if (effectiveOldPath !== undefined) {
        addTaintedDirectoryChain(ctx.taintedDirsLower, effectiveOldPath, isDirectory);
    }
    if (originalOldPath !== undefined && originalOldPath !== effectiveOldPath) {
        addTaintedDirectoryChain(ctx.taintedDirsLower, originalOldPath, isDirectory);
    }
}

export function tryReserveDegradedFileDelete(
    oldPath: string,
    oldState: SyncStateRecord | undefined,
    ctx: TargetedSyncContext
): boolean {
    if (isResultAborted(ctx.result)) {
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
    const projectedDeletions: number = ctx.plannedFileDeletePathsLower.size + 1;
    if (
        exceedsMassDeletionThresholds(
            projectedDeletions,
            getTotalTrackedFiles(ctx),
            ctx.runtime.settings
        )
    ) {
        const message: string = "Mass deletion aborted by safety guard.";
        ctx.result.aborted = true;
        ctx.result.errors.push(message);
        ctx.result.summary.errors += 1;
        ctx.result.events.push({ kind: "error", message });
        return false;
    }
    ctx.plannedFileDeletePathsLower.add(lowerOldPath);
    return true;
}

export function upsertTargetedDirRecord(
    ctx: TargetedSyncContext,
    path: string,
    remoteMtime: number
): void {
    ctx.runtime.stateStore.upsertRecord({
        etag: "",
        isDirectory: true,
        lastSyncTime: ctx.now,
        localMtime: util.toSecondPrecision(ctx.now),
        path,
        remoteMtime: util.toSecondPrecision(remoteMtime),
        size: 0
    });
    if (ctx.stateChildrenByParentLower !== null) {
        addPathToStateChildrenIndex(ctx.stateChildrenByParentLower, path);
    }
}
