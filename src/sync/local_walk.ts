import type { ListedFiles, Stat } from "obsidian";
import { log, redactSensitiveText } from "../log";
import {
    type CompiledIgnoreRule,
    isSyncCancelledError,
    type LocalItem,
    type SkippedPathWarningTracker,
    SyncCancelledError,
    type SyncLogEvent
} from "../types";
import { util } from "../utilities";
import { appendBoundedWarning } from "./engine_helpers";
import type { LocalFsContext } from "./local_fs";
import {
    buildLocalFileItemFromStat,
    resolveLocalFsPath,
    statLocalPathSafe
} from "./sync_paths";
import {
    isSignalAborted,
    resolveMaxWalkItems,
    TRANSFER_CONCURRENCY,
    WALK_STAT_CONCURRENCY
} from "./sync_policy";

interface LocalWalkBatchState {
    readonly collisionTracker: SkippedPathWarningTracker;
    readonly ctx: LocalFsContext;
    readonly customMatchers: ReadonlyArray<CompiledIgnoreRule> | undefined;
    readonly discovered: LocalItem[];
    readonly effectiveMaxItems: number;
    readonly queue: string[];
    readonly recordSkippedWarning: (isDir: boolean, message: string) => void;
    readonly seenLowerPaths: Map<string, SeenLocalWalkEntry>;
    readonly visitedLowerDirs: Set<string>;
    readonly warnings: SyncLogEvent[] | undefined;
}

interface SeenLocalWalkEntry {
    normalizedPath: string;
    rawPath: string;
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

const NOT_FOUND_ERROR_REGEX: RegExp = /\b(?:ENOENT|ENOTDIR)\b/i;
const UTF8_ENCODER: TextEncoder = new TextEncoder();

export async function loadCustomIgnoreMatchers(
    ctx: LocalFsContext,
    ignorePatterns: string,
    warnings?: SyncLogEvent[],
    signal?: AbortSignal
): Promise<ReadonlyArray<CompiledIgnoreRule>> {
    util.throwIfAborted(signal);
    const ignoreFileContent: string = await readVaultIgnoreFile(ctx, signal);
    const compilerWarnings: string[] = [];
    const compiled: ReadonlyArray<CompiledIgnoreRule> =
        util.compileIgnorePatterns(
            [ignorePatterns, ignoreFileContent],
            compilerWarnings
        );
    for (const msg of compilerWarnings) {
        log.warn(msg);
        warnings?.push({ kind: "warning", message: msg });
    }
    return compiled;
}

export async function walkLocal(
    ctx: LocalFsContext,
    warnings?: SyncLogEvent[],
    signal?: AbortSignal,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
    maxItems?: number
): Promise<LocalItem[]> {
    util.throwIfAborted(signal);
    const tracker: SkippedPathWarningTracker =
        util.createSkippedPathWarningTracker();
    const state: LocalWalkBatchState = {
        collisionTracker: util.createSkippedPathWarningTracker(),
        ctx,
        customMatchers,
        discovered: [],
        effectiveMaxItems: resolveMaxWalkItems(maxItems),
        queue: [],
        recordSkippedWarning: (isDirectory: boolean, message: string): void => {
            appendBoundedWarning(tracker, warnings, isDirectory, message);
        },
        seenLowerPaths: new Map<string, SeenLocalWalkEntry>(),
        visitedLowerDirs: new Set<string>([""]),
        warnings
    };
    let currentBatch: string[] = [""];

    while (currentBatch.length > 0) {
        util.throwIfAborted(signal);
        const vanishedDirFsPaths: Set<string> = new Set<string>();
        const batchLists: ListedFiles[] = await util.runConcurrent(
            currentBatch.map(
                (dirPath: string) => async (): Promise<ListedFiles> =>
                    listWalkDirectory(ctx, dirPath, vanishedDirFsPaths, signal)
            ),
            TRANSFER_CONCURRENCY,
            signal
        );
        if (vanishedDirFsPaths.size > 0) {
            removeVanishedFolders(state.discovered, vanishedDirFsPaths);
        }
        const candidates: WalkStatCandidate[] = collectWalkBatchCandidates(
            state,
            batchLists
        );
        const statResults: WalkStatResult[] = await util.runConcurrent(
            candidates.map(
                (candidate: WalkStatCandidate) =>
                    async (): Promise<WalkStatResult> =>
                        statWalkCandidate(ctx, candidate, signal)
            ),
            WALK_STAT_CONCURRENCY,
            signal
        );
        processWalkStatResults(state, candidates, statResults);
        currentBatch = state.queue.splice(0, state.queue.length);
    }

    appendWalkSummaryWarnings(tracker, state.collisionTracker, warnings);
    return state.discovered;
}

function appendWalkBatchEntries(
    state: LocalWalkBatchState,
    rawEntries: ReadonlyArray<string>,
    isDirectory: boolean,
    batchFileLowerPaths: Map<string, SeenLocalWalkEntry>,
    candidates: WalkStatCandidate[]
): void {
    const targetMap: Map<string, SeenLocalWalkEntry> = isDirectory
        ? state.seenLowerPaths
        : batchFileLowerPaths;
    for (const rawPath of rawEntries) {
        const validated: { depth: number; normalizedPath: string } | null =
            validateLocalWalkEntry(state, rawPath, isDirectory);
        if (validated === null) {
            continue;
        }
        const entryPath: string = validated.normalizedPath;
        const lowerPath: string = entryPath.toLowerCase();
        const existing: SeenLocalWalkEntry | undefined =
            state.seenLowerPaths.get(lowerPath) ??
            (isDirectory ? undefined : batchFileLowerPaths.get(lowerPath));
        if (existing !== undefined) {
            emitWalkCollisionWarning(
                state,
                existing,
                entryPath,
                rawPath,
                isDirectory
            );
            continue;
        }
        if (
            state.discovered.length + candidates.length >=
            state.effectiveMaxItems
        ) {
            throw new Error(
                `Local walk aborted: discovered items exceeded maximum limit (${state.effectiveMaxItems})`
            );
        }
        targetMap.set(lowerPath, { normalizedPath: entryPath, rawPath });
        candidates.push({
            depth: validated.depth,
            isDirectory,
            lowerPath,
            normalizedPath: entryPath,
            rawPath
        });
    }
}

function appendWalkSummaryWarnings(
    tracker: SkippedPathWarningTracker,
    collisionTracker: SkippedPathWarningTracker,
    warnings: SyncLogEvent[] | undefined
): void {
    if (tracker.omitted > 0) {
        const summaryMsg: string = `Skipped ${tracker.omitted} additional local path(s) due to invalid path names or depth limits.`;
        log.warn(summaryMsg);
        warnings?.push({ kind: "warning", message: summaryMsg });
    }
    if (collisionTracker.omitted > 0) {
        const summaryMsg: string = `Skipped ${collisionTracker.omitted} additional case- or Unicode-colliding local path(s).`;
        log.warn(summaryMsg);
        warnings?.push({ kind: "warning", message: summaryMsg });
    }
}

function collectWalkBatchCandidates(
    state: LocalWalkBatchState,
    batchLists: ReadonlyArray<ListedFiles>
): WalkStatCandidate[] {
    const candidates: WalkStatCandidate[] = [];
    const batchFileLowerPaths: Map<string, SeenLocalWalkEntry> = new Map<
        string,
        SeenLocalWalkEntry
    >();
    for (const listed of batchLists) {
        appendWalkBatchEntries(
            state,
            listed.folders,
            true,
            batchFileLowerPaths,
            candidates
        );
        appendWalkBatchEntries(
            state,
            listed.files,
            false,
            batchFileLowerPaths,
            candidates
        );
    }
    return candidates;
}

function emitWalkCollisionWarning(
    state: LocalWalkBatchState,
    existing: SeenLocalWalkEntry,
    entryPath: string,
    rawPath: string,
    isDirectory: boolean
): void {
    if (existing.normalizedPath === entryPath && existing.rawPath === rawPath) {
        return;
    }
    const entryKind: "file" | "folder" = isDirectory ? "folder" : "file";
    const collisionKind: string =
        existing.normalizedPath !== entryPath
            ? "case-colliding"
            : "Unicode-colliding";
    appendBoundedWarning(
        state.collisionTracker,
        state.warnings,
        isDirectory,
        `Skipping ${collisionKind} local ${entryKind}: ${entryPath} (collides with ${existing.normalizedPath})`,
        entryPath
    );
}

function handleWalkFileResult(
    state: LocalWalkBatchState,
    candidate: WalkStatCandidate,
    statResult: WalkStatResult
): void {
    const existingFile: SeenLocalWalkEntry | undefined =
        state.seenLowerPaths.get(candidate.lowerPath);
    if (existingFile !== undefined) {
        emitWalkCollisionWarning(
            state,
            existingFile,
            candidate.normalizedPath,
            candidate.rawPath,
            false
        );
        return;
    }
    if (statResult.stat === null || statResult.stat.type !== "file") {
        return;
    }
    state.seenLowerPaths.set(candidate.lowerPath, {
        normalizedPath: candidate.normalizedPath,
        rawPath: candidate.rawPath
    });
    state.discovered.push(
        buildLocalFileItemFromStat(
            candidate.normalizedPath,
            statResult.stat,
            statResult.resolvedFsPath
        )
    );
}

function handleWalkFolderResult(
    state: LocalWalkBatchState,
    candidate: WalkStatCandidate,
    statResult: WalkStatResult
): void {
    const { resolvedFsPath, stat } = statResult;
    if (stat !== null && stat.type !== "folder") {
        const seenFolder: SeenLocalWalkEntry | undefined =
            state.seenLowerPaths.get(candidate.lowerPath);
        if (
            seenFolder !== undefined &&
            seenFolder.normalizedPath === candidate.normalizedPath &&
            seenFolder.rawPath === candidate.rawPath
        ) {
            state.seenLowerPaths.delete(candidate.lowerPath);
        }
        return;
    }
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
    state.discovered.push(folderItem);
    if (state.visitedLowerDirs.has(candidate.lowerPath)) {
        return;
    }
    state.visitedLowerDirs.add(candidate.lowerPath);
    if (candidate.depth < util.MAX_WALK_DEPTH) {
        state.queue.push(resolvedFsPath);
    } else {
        const safeDisplay: string = redactSensitiveText(
            util.formatSkippedPathForLog(candidate.normalizedPath)
        );
        state.recordSkippedWarning(
            true,
            `Skipping descendants of local folder at maximum depth (${util.MAX_WALK_DEPTH}): ${safeDisplay}`
        );
    }
}

function isNotFoundListError(err: unknown): boolean {
    if (typeof err === "object" && err !== null && Object.hasOwn(err, "code")) {
        const code: unknown = (err as { code?: unknown }).code;
        if (code === "ENOENT" || code === "ENOTDIR") {
            return true;
        }
    }
    return err instanceof Error && NOT_FOUND_ERROR_REGEX.test(err.message);
}

async function listWalkDirectory(
    ctx: LocalFsContext,
    dirPath: string,
    vanishedDirFsPaths: Set<string>,
    signal?: AbortSignal
): Promise<ListedFiles> {
    util.throwIfAborted(signal);
    try {
        return await ctx.vault.adapter.list(dirPath);
    } catch (err: unknown) {
        if (isSyncCancelledError(err) || isSignalAborted(signal)) {
            throw isSyncCancelledError(err) ? err : new SyncCancelledError();
        }
        if (dirPath !== "" && isNotFoundListError(err)) {
            vanishedDirFsPaths.add(dirPath);
            log.warn(
                `Skipping vanished local directory during walk: ${redactSensitiveText(dirPath)}`
            );
            return { files: [], folders: [] };
        }
        log.error(`Failed to list directory ${dirPath}`, err);
        throw err;
    }
}

function processWalkStatResults(
    state: LocalWalkBatchState,
    candidates: ReadonlyArray<WalkStatCandidate>,
    statResults: ReadonlyArray<WalkStatResult>
): void {
    for (let i: number = 0; i < candidates.length; i += 1) {
        const candidate: WalkStatCandidate | undefined = candidates[i];
        const statResult: WalkStatResult | undefined = statResults[i];
        if (candidate === undefined || statResult === undefined) {
            continue;
        }
        if (candidate.isDirectory) {
            handleWalkFolderResult(state, candidate, statResult);
        } else {
            handleWalkFileResult(state, candidate, statResult);
        }
    }
}

async function readVaultIgnoreFile(
    ctx: LocalFsContext,
    signal?: AbortSignal
): Promise<string> {
    if (typeof ctx.vault.adapter.exists !== "function") {
        return "";
    }
    const exists: boolean = await ctx.vault.adapter.exists(
        util.VAULTDAV_IGNORE_FILE_PATH
    );
    util.throwIfAborted(signal);
    if (!exists) {
        return "";
    }
    const ignoreStat: Stat | null = await statLocalPathSafe(
        ctx.vault.adapter,
        util.VAULTDAV_IGNORE_FILE_PATH
    );
    util.throwIfAborted(signal);
    if (ignoreStat !== null && ignoreStat.type !== "file") {
        const actualKind: string =
            ignoreStat.type === "folder" ? "a directory" : "not a file";
        throw new Error(
            `Cannot read ${util.VAULTDAV_IGNORE_FILE_PATH}: path is ${actualKind}.`
        );
    }
    if (
        ignoreStat !== null &&
        (!Number.isFinite(ignoreStat.size) ||
            ignoreStat.size < 0 ||
            ignoreStat.size > util.MAX_IGNORE_FILE_BYTES)
    ) {
        throw new Error(
            `${util.VAULTDAV_IGNORE_FILE_PATH} has invalid or oversized file size (maximum ${util.MAX_IGNORE_FILE_BYTES} bytes).`
        );
    }
    let content: string = "";
    try {
        content = await ctx.vault.adapter.read(util.VAULTDAV_IGNORE_FILE_PATH);
    } catch (err: unknown) {
        if (isSyncCancelledError(err) || isSignalAborted(signal)) {
            throw isSyncCancelledError(err) ? err : new SyncCancelledError();
        }
        const stillExists: boolean = await ctx.vault.adapter.exists(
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

function removeVanishedFolders(
    discovered: LocalItem[],
    vanishedDirFsPaths: ReadonlySet<string>
): void {
    let writeIndex: number = 0;
    for (
        let readIndex: number = 0;
        readIndex < discovered.length;
        readIndex += 1
    ) {
        const item: LocalItem | undefined = discovered[readIndex];
        if (item === undefined) {
            continue;
        }
        if (
            item.isDirectory &&
            vanishedDirFsPaths.has(item.fsPath ?? item.path)
        ) {
            continue;
        }
        if (writeIndex !== readIndex) {
            discovered[writeIndex] = item;
        }
        writeIndex += 1;
    }
    discovered.length = writeIndex;
}

async function statWalkCandidate(
    ctx: LocalFsContext,
    candidate: WalkStatCandidate,
    signal?: AbortSignal
): Promise<WalkStatResult> {
    util.throwIfAborted(signal);
    const safeRawPath: string = resolveLocalFsPath(
        candidate.normalizedPath,
        undefined,
        candidate.rawPath
    );
    const hasDistinctRaw: boolean =
        candidate.rawPath !== candidate.normalizedPath;
    const preferRawFirst: boolean =
        hasDistinctRaw && safeRawPath === candidate.rawPath;
    const firstPath: string = preferRawFirst
        ? candidate.rawPath
        : candidate.normalizedPath;
    const firstStat: Stat | null = await statLocalPathSafe(
        ctx.vault.adapter,
        firstPath
    );
    util.throwIfAborted(signal);
    if (firstStat !== null || !hasDistinctRaw) {
        return {
            resolvedFsPath: preferRawFirst
                ? safeRawPath
                : candidate.normalizedPath,
            stat: firstStat
        };
    }
    const secondPath: string = preferRawFirst
        ? candidate.normalizedPath
        : candidate.rawPath;
    const secondStat: Stat | null = await statLocalPathSafe(
        ctx.vault.adapter,
        secondPath
    );
    util.throwIfAborted(signal);
    if (secondStat !== null) {
        return {
            resolvedFsPath: preferRawFirst
                ? candidate.normalizedPath
                : safeRawPath,
            stat: secondStat
        };
    }
    return {
        resolvedFsPath: candidate.isDirectory
            ? safeRawPath
            : candidate.normalizedPath,
        stat: null
    };
}

function validateLocalWalkEntry(
    state: LocalWalkBatchState,
    rawPath: string,
    isDirectory: boolean
): { depth: number; normalizedPath: string } | null {
    const entryKind: "file" | "folder" = isDirectory ? "folder" : "file";
    const hasOuterWhitespace: boolean = rawPath.trim() !== rawPath;
    const normalizedPath: string = hasOuterWhitespace
        ? ""
        : util.normalizeVaultPath(rawPath);
    if (hasOuterWhitespace || normalizedPath === "") {
        warnSkippedRawPath(
            state,
            rawPath,
            isDirectory,
            hasOuterWhitespace
                ? `Skipping local ${entryKind} with leading or trailing whitespace`
                : `Skipping invalid local ${entryKind} path`
        );
        return null;
    }
    if (
        util.isExcludedNormalizedPath(
            normalizedPath,
            state.ctx.configDirLower,
            state.customMatchers,
            state.ctx.configSyncOptions
        )
    ) {
        return null;
    }
    const depth: number = util.countNormalizedPathDepth(normalizedPath);
    if (depth > util.MAX_WALK_DEPTH) {
        const safeDisplay: string = redactSensitiveText(
            util.formatSkippedPathForLog(normalizedPath)
        );
        state.recordSkippedWarning(
            isDirectory,
            `Skipping local ${entryKind} exceeding maximum depth (${util.MAX_WALK_DEPTH}): ${safeDisplay}`
        );
        return null;
    }
    return { depth, normalizedPath };
}

function warnSkippedRawPath(
    state: LocalWalkBatchState,
    rawPath: string,
    isDirectory: boolean,
    prefix: string
): void {
    if (
        util.isRawPathExcluded(
            rawPath,
            state.ctx.configDir,
            state.customMatchers,
            state.ctx.configSyncOptions
        )
    ) {
        return;
    }
    const safeDisplay: string = redactSensitiveText(
        util.formatSkippedPathForLog(rawPath)
    );
    state.recordSkippedWarning(isDirectory, `${prefix}: ${safeDisplay}`);
}
