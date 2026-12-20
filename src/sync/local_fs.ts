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
import { log, redactSensitiveText } from "../log";
import {
    type CompiledIgnoreRule,
    type ConfigSyncOptions,
    isSyncCancelledError,
    type LocalItem,
    type SkippedPathWarningTracker,
    SyncCancelledError,
    type SyncLogEvent
} from "../types";
import { util } from "../utilities";
import {
    appendBoundedWarning,
    buildLocalFileItemFromStat,
    buildWriteOptions,
    isSignalAborted,
    resolveLocalFsPath,
    resolveLocalWritePath,
    resolveMaxWalkItems,
    statLocalPathSafe,
    TRANSFER_CONCURRENCY,
    WALK_STAT_CONCURRENCY
} from "./engine_helpers";

export interface LocalFsContext {
    readonly configDir: string;
    readonly configDirLower: string;
    readonly configSyncOptions?: Readonly<ConfigSyncOptions>;
    readonly fileManager: FileManager | null;
    readonly notifyLocalMutation: (path: string) => void;
    readonly vault: Vault;
}

export interface RenamedLocalFileResult {
    fsPath: string;
    localMtime: number;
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

export async function createLocalDirectory(
    ctx: LocalFsContext,
    path: string,
    fsPath?: string,
    signal?: AbortSignal,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
): Promise<void> {
    util.throwIfAborted(signal);
    const normalizedPath: string = util.normalizeVaultPath(path);
    if (
        normalizedPath === "" ||
        util.isExcludedNormalizedPath(
            normalizedPath,
            ctx.configDirLower,
            customMatchers,
            ctx.configSyncOptions
        )
    ) {
        throw new Error(
            `Local mkdir refused on invalid or excluded path: ${path}`
        );
    }
    const effectiveFsPath: string = resolveLocalFsPath(
        normalizedPath,
        undefined,
        fsPath
    );
    const levels: string[] = util.getNormalizedFolderLevels(
        effectiveFsPath,
        true
    );
    for (const folder of levels) {
        util.throwIfAborted(signal);
        const exists: boolean = await ctx.vault.adapter.exists(folder);
        if (!exists) {
            util.throwIfAborted(signal);
            await ctx.vault.adapter.mkdir(folder);
            ctx.notifyLocalMutation(folder);
        }
    }
}

export async function deleteLocalItem(
    ctx: LocalFsContext,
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
        util.isExcludedNormalizedPath(
            normalizedPath,
            ctx.configDirLower,
            customMatchers,
            ctx.configSyncOptions
        )
    ) {
        throw new Error(
            `Local delete refused on invalid or excluded path: ${path}`
        );
    }
    if (
        util.isConfigDirProtectedRootPath(
            normalizedPath,
            ctx.configDirLower,
            ctx.configSyncOptions
        )
    ) {
        throw new Error(
            `Local delete refused on protected configuration directory: ${normalizedPath}`
        );
    }
    const safeFsPath: string = resolveLocalFsPath(
        normalizedPath,
        undefined,
        fsPath
    );
    let targetPath: string = normalizedPath;
    let exists: boolean = await ctx.vault.adapter.exists(targetPath);
    util.throwIfAborted(signal);
    if (!exists && safeFsPath !== normalizedPath) {
        exists = await ctx.vault.adapter.exists(safeFsPath);
        util.throwIfAborted(signal);
        if (exists) {
            targetPath = safeFsPath;
        }
    }
    if (!exists) {
        return;
    }
    const targetStat: Stat | null = await statLocalPathSafe(
        ctx.vault.adapter,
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
    if (isDirectory && typeof ctx.vault.adapter.list === "function") {
        const listed: ListedFiles = await ctx.vault.adapter.list(targetPath);
        util.throwIfAborted(signal);
        if (listed.files.length > 0 || listed.folders.length > 0) {
            throw new Error(
                `ENOTEMPTY: Local directory not empty: ${normalizedPath}`
            );
        }
    }
    util.throwIfAborted(signal);
    if (
        await tryNativeTrashLocalItem(
            ctx,
            targetPath,
            normalizedPath,
            isDirectory,
            signal,
            customMatchers
        )
    ) {
        return;
    }
    if (typeof ctx.vault.adapter.trashLocal === "function") {
        await ctx.vault.adapter.trashLocal(targetPath);
        ctx.notifyLocalMutation(targetPath);
        return;
    }
    if (isDirectory) {
        await ctx.vault.adapter.rmdir(targetPath, false);
    } else {
        await ctx.vault.adapter.remove(targetPath);
    }
    ctx.notifyLocalMutation(targetPath);
}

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
        warnings?.push({
            kind: "warning",
            message: msg
        });
    }
    return compiled;
}

export async function renameLocalFile(
    ctx: LocalFsContext,
    oldPath: string,
    newPath: string,
    oldLocalItem?: LocalItem,
    expectedLocalSize?: number,
    expectedLocalMtime?: number,
    localMap?: ReadonlyMap<string, LocalItem>,
    localDirFsPathByLower?: ReadonlyMap<string, string>,
    signal?: AbortSignal,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
): Promise<RenamedLocalFileResult> {
    util.throwIfAborted(signal);
    const normOld: string = util.normalizeVaultPath(oldPath);
    const normNew: string = util.normalizeVaultPath(newPath);
    if (
        normOld === "" ||
        normNew === "" ||
        util.isExcludedNormalizedPath(
            normOld,
            ctx.configDirLower,
            customMatchers,
            ctx.configSyncOptions
        ) ||
        util.isExcludedNormalizedPath(
            normNew,
            ctx.configDirLower,
            customMatchers,
            ctx.configSyncOptions
        )
    ) {
        throw new Error(
            `Local file rename refused on invalid or excluded path: ${oldPath} -> ${newPath}`
        );
    }
    if (
        util.isConfigDirProtectedRootPath(
            normOld,
            ctx.configDirLower,
            ctx.configSyncOptions
        ) ||
        util.isConfigDirProtectedRootPath(
            normNew,
            ctx.configDirLower,
            ctx.configSyncOptions
        )
    ) {
        throw new Error(
            `Local file rename refused on protected configuration directory: ${normOld} -> ${normNew}`
        );
    }
    if (normOld.toLowerCase() === normNew.toLowerCase()) {
        throw new Error(
            `Local file rename refused on case-insensitively equal paths: ${normOld} -> ${normNew}`
        );
    }

    const actualOldPath: string = await resolveRenameSourcePath(
        ctx,
        normOld,
        oldLocalItem,
        signal
    );
    const sourceStat: Stat | null = await statLocalPathSafe(
        ctx.vault.adapter,
        actualOldPath
    );
    util.throwIfAborted(signal);
    assertRenameSourceUnchanged(
        sourceStat,
        normOld,
        expectedLocalSize,
        expectedLocalMtime
    );

    const destWritePath: string = resolveLocalWritePath(
        normNew,
        localMap,
        localDirFsPathByLower
    );
    await assertRenameDestinationAvailable(ctx, destWritePath, normNew, signal);

    const parentDir: string = util.getParentPathNormalized(normNew);
    if (parentDir !== "") {
        await createLocalDirectory(
            ctx,
            parentDir,
            util.getParentPathNormalized(destWritePath),
            signal,
            customMatchers
        );
        util.throwIfAborted(signal);
    }

    const renamedNatively: boolean = await tryNativeRenameLocalFile(
        ctx,
        actualOldPath,
        normOld,
        destWritePath,
        normNew,
        signal,
        customMatchers
    );
    if (!renamedNatively) {
        util.throwIfAborted(signal);
        notifyRenameMutation(ctx, actualOldPath, normOld, destWritePath, normNew);
        await ctx.vault.adapter.rename(actualOldPath, destWritePath);
        notifyRenameMutation(ctx, actualOldPath, normOld, destWritePath, normNew);
    }

    const renamedStat: Stat | null = await statLocalPathSafe(
        ctx.vault.adapter,
        destWritePath
    );
    const fallbackMtime: number =
        expectedLocalMtime !== undefined &&
        Number.isFinite(expectedLocalMtime) &&
        expectedLocalMtime > 0
            ? util.toSecondPrecision(expectedLocalMtime)
            : sourceStat !== null &&
                Number.isFinite(sourceStat.mtime) &&
                sourceStat.mtime > 0
              ? util.toSecondPrecision(sourceStat.mtime)
              : 0;
    const localMtime: number =
        renamedStat !== null &&
        Number.isFinite(renamedStat.mtime) &&
        renamedStat.mtime > 0
            ? util.toSecondPrecision(renamedStat.mtime)
            : fallbackMtime;
    return { fsPath: destWritePath, localMtime };
}

export async function walkLocal(
    ctx: LocalFsContext,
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
    const collisionTracker: SkippedPathWarningTracker =
        util.createSkippedPathWarningTracker();
    const recordSkippedWarning = (
        isDirectory: boolean,
        message: string
    ): void => {
        appendBoundedWarning(tracker, warnings, isDirectory, message);
    };
    let queue: string[] = [""];

    while (queue.length > 0) {
        util.throwIfAborted(signal);
        const currentBatch: string[] = queue;
        queue = [];
        const vanishedDirFsPaths: Set<string> = new Set<string>();

        const batchLists: ListedFiles[] = await util.runConcurrent(
            currentBatch.map(
                (dirPath: string) => async (): Promise<ListedFiles> => {
                    util.throwIfAborted(signal);
                    try {
                        return await ctx.vault.adapter.list(dirPath);
                    } catch (err: unknown) {
                        if (
                            isSyncCancelledError(err) ||
                            isSignalAborted(signal)
                        ) {
                            throw isSyncCancelledError(err)
                                ? err
                                : new SyncCancelledError();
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
            ),
            TRANSFER_CONCURRENCY,
            signal
        );

        if (vanishedDirFsPaths.size > 0) {
            removeVanishedFolders(discovered, vanishedDirFsPaths);
        }

        const candidates: WalkStatCandidate[] = collectWalkBatchCandidates(
            ctx,
            batchLists,
            discovered.length,
            effectiveMaxItems,
            seenLowerPaths,
            customMatchers,
            recordSkippedWarning,
            collisionTracker,
            warnings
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

        processWalkStatResults(
            candidates,
            statResults,
            discovered,
            seenLowerPaths,
            visitedLowerDirs,
            queue,
            recordSkippedWarning,
            collisionTracker,
            warnings
        );
    }

    if (tracker.omitted > 0) {
        const summaryMsg: string = `Skipped ${tracker.omitted} additional local path(s) due to invalid path names or depth limits.`;
        log.warn(summaryMsg);
        warnings?.push({
            kind: "warning",
            message: summaryMsg
        });
    }
    if (collisionTracker.omitted > 0) {
        const summaryMsg: string = `Skipped ${collisionTracker.omitted} additional case-colliding local path(s).`;
        log.warn(summaryMsg);
        warnings?.push({
            kind: "warning",
            message: summaryMsg
        });
    }

    return discovered;
}

export async function writeLocalFileAndResolveMtime(
    ctx: LocalFsContext,
    writePath: string,
    notifyPath: string,
    content: ArrayBuffer,
    targetMtime: number,
    ctime?: number
): Promise<number> {
    const writeOptions: DataWriteOptions | undefined = buildWriteOptions(
        targetMtime,
        ctime
    );
    await ctx.vault.adapter.writeBinary(writePath, content, writeOptions);
    ctx.notifyLocalMutation(notifyPath);
    const writtenStat: Stat | null = await statLocalPathSafe(
        ctx.vault.adapter,
        writePath
    );
    return writtenStat !== null &&
        Number.isFinite(writtenStat.mtime) &&
        writtenStat.mtime > 0
        ? util.toSecondPrecision(writtenStat.mtime)
        : util.toSecondPrecision(targetMtime);
}

async function assertRenameDestinationAvailable(
    ctx: LocalFsContext,
    destWritePath: string,
    normNew: string,
    signal?: AbortSignal
): Promise<void> {
    const destWriteExists: boolean =
        await ctx.vault.adapter.exists(destWritePath);
    util.throwIfAborted(signal);
    if (destWriteExists) {
        throw new Error(
            `Local file rename refused because destination already exists: ${normNew}`
        );
    }
    if (destWritePath !== normNew) {
        const normNewExists: boolean = await ctx.vault.adapter.exists(normNew);
        util.throwIfAborted(signal);
        if (normNewExists) {
            throw new Error(
                `Local file rename refused because destination already exists: ${normNew}`
            );
        }
    }
    if (typeof ctx.vault.getAbstractFileByPath === "function") {
        if (
            ctx.vault.getAbstractFileByPath(destWritePath) !== null ||
            (destWritePath !== normNew &&
                ctx.vault.getAbstractFileByPath(normNew) !== null)
        ) {
            throw new Error(
                `Local file rename refused because destination already exists: ${normNew}`
            );
        }
    }
}

function assertRenameSourceUnchanged(
    sourceStat: Stat | null,
    normOld: string,
    expectedLocalSize?: number,
    expectedLocalMtime?: number
): void {
    if (sourceStat === null) {
        return;
    }
    if (sourceStat.type === "folder") {
        throw new Error(
            `Local file rename refused because source is a directory: ${normOld}`
        );
    }
    const sizeMismatch: boolean =
        expectedLocalSize !== undefined &&
        Number.isFinite(expectedLocalSize) &&
        sourceStat.size !== expectedLocalSize;
    const mtimeMismatch: boolean =
        expectedLocalMtime !== undefined &&
        Number.isFinite(expectedLocalMtime) &&
        util.toSecondPrecision(sourceStat.mtime) !==
            util.toSecondPrecision(expectedLocalMtime);
    if (sizeMismatch || mtimeMismatch) {
        throw new Error(
            `Local file rename aborted because source file changed on disk: ${normOld}`
        );
    }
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

function collectWalkBatchCandidates(
    ctx: LocalFsContext,
    batchLists: ReadonlyArray<ListedFiles>,
    discoveredCount: number,
    effectiveMaxItems: number,
    seenLowerPaths: Map<string, string>,
    customMatchers: ReadonlyArray<CompiledIgnoreRule> | undefined,
    recordSkippedWarning: (isDir: boolean, message: string) => void,
    collisionTracker: SkippedPathWarningTracker,
    warnings: SyncLogEvent[] | undefined
): WalkStatCandidate[] {
    const candidates: WalkStatCandidate[] = [];
    const batchFileLowerPaths: Map<string, string> = new Map<string, string>();

    for (const listed of batchLists) {
        for (const folderRaw of listed.folders) {
            const validated: { depth: number; normalizedPath: string } | null =
                validateLocalWalkEntry(
                    ctx,
                    folderRaw,
                    true,
                    customMatchers,
                    recordSkippedWarning
                );
            if (validated === null) {
                continue;
            }
            const folderPath: string = validated.normalizedPath;
            const lowerFolder: string = folderPath.toLowerCase();
            const existingFolder: string | undefined =
                seenLowerPaths.get(lowerFolder);
            if (existingFolder !== undefined) {
                if (existingFolder !== folderPath) {
                    appendBoundedWarning(
                        collisionTracker,
                        warnings,
                        true,
                        `Skipping case-colliding local folder: ${folderPath} (collides with ${existingFolder})`,
                        folderPath
                    );
                }
                continue;
            }
            if (discoveredCount + candidates.length >= effectiveMaxItems) {
                throw new Error(
                    `Local walk aborted: discovered items exceeded maximum limit (${effectiveMaxItems})`
                );
            }
            seenLowerPaths.set(lowerFolder, folderPath);
            candidates.push({
                depth: validated.depth,
                isDirectory: true,
                lowerPath: lowerFolder,
                normalizedPath: folderPath,
                rawPath: folderRaw
            });
        }

        for (const fileRaw of listed.files) {
            const validated: { depth: number; normalizedPath: string } | null =
                validateLocalWalkEntry(
                    ctx,
                    fileRaw,
                    false,
                    customMatchers,
                    recordSkippedWarning
                );
            if (validated === null) {
                continue;
            }
            const filePath: string = validated.normalizedPath;
            const lowerFile: string = filePath.toLowerCase();
            const existingFile: string | undefined =
                seenLowerPaths.get(lowerFile) ??
                batchFileLowerPaths.get(lowerFile);
            if (existingFile !== undefined) {
                if (existingFile !== filePath) {
                    appendBoundedWarning(
                        collisionTracker,
                        warnings,
                        false,
                        `Skipping case-colliding local file: ${filePath} (collides with ${existingFile})`,
                        filePath
                    );
                }
                continue;
            }
            if (discoveredCount + candidates.length >= effectiveMaxItems) {
                throw new Error(
                    `Local walk aborted: discovered items exceeded maximum limit (${effectiveMaxItems})`
                );
            }
            batchFileLowerPaths.set(lowerFile, filePath);
            candidates.push({
                depth: validated.depth,
                isDirectory: false,
                lowerPath: lowerFile,
                normalizedPath: filePath,
                rawPath: fileRaw
            });
        }
    }
    return candidates;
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

function isNotFoundListError(err: unknown): boolean {
    if (typeof err === "object" && err !== null && Object.hasOwn(err, "code")) {
        const code: unknown = (err as { code?: unknown }).code;
        if (code === "ENOENT" || code === "ENOTDIR") {
            return true;
        }
    }
    return err instanceof Error && NOT_FOUND_ERROR_REGEX.test(err.message);
}

function notifyRenameMutation(
    ctx: LocalFsContext,
    actualOldPath: string,
    normOld: string,
    destWritePath: string,
    normNew: string
): void {
    ctx.notifyLocalMutation(actualOldPath);
    if (normOld !== actualOldPath) {
        ctx.notifyLocalMutation(normOld);
    }
    ctx.notifyLocalMutation(destWritePath);
    if (normNew !== destWritePath) {
        ctx.notifyLocalMutation(normNew);
    }
}

function processWalkStatResults(
    candidates: ReadonlyArray<WalkStatCandidate>,
    statResults: ReadonlyArray<WalkStatResult>,
    discovered: LocalItem[],
    seenLowerPaths: Map<string, string>,
    visitedLowerDirs: Set<string>,
    queue: string[],
    recordSkippedWarning: (isDir: boolean, message: string) => void,
    collisionTracker: SkippedPathWarningTracker,
    warnings: SyncLogEvent[] | undefined
): void {
    for (let i: number = 0; i < candidates.length; i += 1) {
        const candidate: WalkStatCandidate | undefined = candidates[i];
        const statResult: WalkStatResult | undefined = statResults[i];
        if (candidate === undefined || statResult === undefined) {
            continue;
        }
        const { resolvedFsPath, stat } = statResult;
        if (candidate.isDirectory) {
            if (stat !== null && stat.type === "file") {
                if (
                    seenLowerPaths.get(candidate.lowerPath) ===
                    candidate.normalizedPath
                ) {
                    seenLowerPaths.delete(candidate.lowerPath);
                }
                continue;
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
            discovered.push(folderItem);
            if (!visitedLowerDirs.has(candidate.lowerPath)) {
                visitedLowerDirs.add(candidate.lowerPath);
                if (candidate.depth < util.MAX_WALK_DEPTH) {
                    queue.push(resolvedFsPath);
                } else {
                    const safeDisplay: string = redactSensitiveText(
                        util.formatSkippedPathForLog(candidate.normalizedPath)
                    );
                    recordSkippedWarning(
                        true,
                        `Skipping descendants of local folder at maximum depth (${util.MAX_WALK_DEPTH}): ${safeDisplay}`
                    );
                }
            }
            continue;
        }

        const existingFile: string | undefined = seenLowerPaths.get(
            candidate.lowerPath
        );
        if (existingFile !== undefined) {
            if (existingFile !== candidate.normalizedPath) {
                appendBoundedWarning(
                    collisionTracker,
                    warnings,
                    false,
                    `Skipping case-colliding local file: ${candidate.normalizedPath} (collides with ${existingFile})`,
                    candidate.normalizedPath
                );
            }
            continue;
        }
        if (stat === null || stat.type === "folder") {
            continue;
        }
        seenLowerPaths.set(candidate.lowerPath, candidate.normalizedPath);
        discovered.push(
            buildLocalFileItemFromStat(
                candidate.normalizedPath,
                stat,
                resolvedFsPath
            )
        );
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

async function resolveRenameSourcePath(
    ctx: LocalFsContext,
    normOld: string,
    oldLocalItem?: LocalItem,
    signal?: AbortSignal
): Promise<string> {
    const safeOldFsPath: string = resolveLocalFsPath(normOld, oldLocalItem);
    let actualOldPath: string = normOld;
    let exists: boolean = await ctx.vault.adapter.exists(actualOldPath);
    util.throwIfAborted(signal);
    if (!exists && safeOldFsPath !== normOld) {
        exists = await ctx.vault.adapter.exists(safeOldFsPath);
        util.throwIfAborted(signal);
        if (exists) {
            actualOldPath = safeOldFsPath;
        }
    }
    if (!exists) {
        throw new Error(`Local file rename source not found: ${normOld}`);
    }
    return actualOldPath;
}

async function statWalkCandidate(
    ctx: LocalFsContext,
    candidate: WalkStatCandidate,
    signal?: AbortSignal
): Promise<WalkStatResult> {
    util.throwIfAborted(signal);
    let stat: Stat | null = await statLocalPathSafe(
        ctx.vault.adapter,
        candidate.normalizedPath
    );
    let resolvedFsPath: string = candidate.normalizedPath;
    if (stat === null && candidate.rawPath !== candidate.normalizedPath) {
        util.throwIfAborted(signal);
        const rawStat: Stat | null = await statLocalPathSafe(
            ctx.vault.adapter,
            candidate.rawPath
        );
        if (rawStat !== null) {
            stat = rawStat;
            resolvedFsPath = candidate.rawPath;
        } else if (candidate.isDirectory) {
            resolvedFsPath = resolveLocalFsPath(
                candidate.normalizedPath,
                undefined,
                candidate.rawPath
            );
        }
    }
    return { resolvedFsPath, stat };
}

async function tryNativeRenameLocalFile(
    ctx: LocalFsContext,
    actualOldPath: string,
    normOld: string,
    destWritePath: string,
    normNew: string,
    signal?: AbortSignal,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
): Promise<boolean> {
    if (
        typeof ctx.vault.getAbstractFileByPath !== "function" ||
        typeof ctx.fileManager?.renameFile !== "function"
    ) {
        return false;
    }
    const abstractFile: TAbstractFile | null =
        ctx.vault.getAbstractFileByPath(actualOldPath) ??
        (normOld !== actualOldPath
            ? ctx.vault.getAbstractFileByPath(normOld)
            : null);
    if (abstractFile === null) {
        return false;
    }
    const abstractKind: "file" | "folder" | "unknown" =
        classifyAbstractFile(abstractFile);
    if (abstractKind === "folder") {
        throw new Error(
            `Local file rename refused because source is a directory: ${normOld}`
        );
    }
    const abstractNormPath: string =
        typeof abstractFile.path === "string"
            ? util.normalizeVaultPath(abstractFile.path)
            : "";
    const isSafeIdentity: boolean =
        abstractKind === "file" &&
        abstractNormPath !== "" &&
        !util.isExcludedNormalizedPath(
            abstractNormPath,
            ctx.configDirLower,
            customMatchers,
            ctx.configSyncOptions
        ) &&
        (abstractFile.path === actualOldPath || abstractNormPath === normOld);
    if (!isSafeIdentity) {
        return false;
    }
    util.throwIfAborted(signal);
    notifyRenameMutation(ctx, actualOldPath, normOld, destWritePath, normNew);
    try {
        await ctx.fileManager.renameFile(abstractFile, destWritePath);
    } catch (renameErr: unknown) {
        if (isSyncCancelledError(renameErr) || isSignalAborted(signal)) {
            throw isSyncCancelledError(renameErr)
                ? renameErr
                : new SyncCancelledError();
        }
        const sourceStillExists: boolean =
            await ctx.vault.adapter.exists(actualOldPath);
        util.throwIfAborted(signal);
        let destExistsAfterError: boolean =
            await ctx.vault.adapter.exists(destWritePath);
        util.throwIfAborted(signal);
        if (!destExistsAfterError && destWritePath !== normNew) {
            destExistsAfterError = await ctx.vault.adapter.exists(normNew);
            util.throwIfAborted(signal);
        }
        if (!sourceStillExists || destExistsAfterError) {
            throw renameErr;
        }
        return false;
    }
    notifyRenameMutation(ctx, actualOldPath, normOld, destWritePath, normNew);
    return true;
}

async function tryNativeTrashLocalItem(
    ctx: LocalFsContext,
    targetPath: string,
    normalizedPath: string,
    isDirectory: boolean,
    signal?: AbortSignal,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
): Promise<boolean> {
    if (
        typeof ctx.vault.getAbstractFileByPath !== "function" ||
        typeof ctx.fileManager?.trashFile !== "function"
    ) {
        return false;
    }
    const abstractFile: TAbstractFile | null =
        ctx.vault.getAbstractFileByPath(targetPath);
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
        !util.isExcludedNormalizedPath(
            abstractNormPath,
            ctx.configDirLower,
            customMatchers,
            ctx.configSyncOptions
        ) &&
        (abstractFile.path === targetPath ||
            abstractNormPath === normalizedPath);
    if (!matchesExpectedKind || !isSafeIdentity) {
        return false;
    }
    util.throwIfAborted(signal);
    ctx.notifyLocalMutation(targetPath);
    await ctx.fileManager.trashFile(abstractFile);
    ctx.notifyLocalMutation(targetPath);
    return true;
}

function validateLocalWalkEntry(
    ctx: LocalFsContext,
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
                ctx.configDir,
                customMatchers,
                ctx.configSyncOptions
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
                ctx.configDir,
                customMatchers,
                ctx.configSyncOptions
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
        util.isExcludedNormalizedPath(
            normalizedPath,
            ctx.configDirLower,
            customMatchers,
            ctx.configSyncOptions
        )
    ) {
        return null;
    }
    const depth: number = util.countNormalizedPathDepth(normalizedPath);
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
