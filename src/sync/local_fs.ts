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
import {
    type CompiledIgnoreRule,
    type ConfigSyncOptions,
    isSyncCancelledError,
    type LocalItem,
    SyncCancelledError
} from "../types";
import { util } from "../utilities";
import {
    buildWriteOptions,
    resolveLocalFsPath,
    resolveLocalWritePath,
    statLocalPathSafe
} from "./sync_paths";
import { isSignalAborted } from "./sync_policy";

export { loadCustomIgnoreMatchers, walkLocal } from "./local_walk";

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
    const effectiveFsPath: string = resolveLocalFsPath(normalizedPath, undefined, fsPath);
    const levels: string[] = util.getNormalizedFolderLevels(effectiveFsPath, true);
    if (levels.length > 1) {
        const leafFolder: string | undefined = levels[levels.length - 1];
        if (leafFolder !== undefined) {
            const leafExists: boolean = await ctx.vault.adapter.exists(leafFolder);
            util.throwIfAborted(signal);
            if (leafExists) {
                await assertExistingLocalDirectory(ctx, leafFolder, signal);
                return;
            }
        }
    }
    for (const folder of levels) {
        await ensureSingleLocalDirectory(ctx, folder, signal);
    }
}

export async function deleteLocalItem(
    ctx: LocalFsContext,
    path: string,
    isDirectory: boolean,
    fsPath?: string,
    signal?: AbortSignal,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
    expectedLocalSize?: number,
    expectedLocalMtime?: number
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
    const targetPath: string | null = await resolveExistingLocalTargetPath(
        ctx, normalizedPath, resolveLocalFsPath(normalizedPath, undefined, fsPath), signal
    );
    if (targetPath === null) {
        return;
    }
    const targetStat: Stat | null = await statLocalPathSafe(ctx.vault.adapter, targetPath);
    util.throwIfAborted(signal);
    assertDeleteTargetStatMatchesKind(targetStat, isDirectory, normalizedPath);
    if (!isDirectory && targetStat !== null) {
        assertLocalFileStatUnchanged(
            targetStat,
            normalizedPath,
            "Local file delete aborted because file changed on disk",
            expectedLocalSize,
            expectedLocalMtime
        );
    }
    let verifiedEmptyDir: boolean = false;
    if (isDirectory && typeof ctx.vault.adapter.list === "function") {
        const listed: ListedFiles = await ctx.vault.adapter.list(targetPath);
        util.throwIfAborted(signal);
        if (listed.files.length > 0 || listed.folders.length > 0) {
            throw new Error(`ENOTEMPTY: Local directory not empty: ${normalizedPath}`);
        }
        verifiedEmptyDir = true;
    }
    util.throwIfAborted(signal);
    if (isDirectory && !verifiedEmptyDir) {
        await ctx.vault.adapter.rmdir(targetPath, false);
        ctx.notifyLocalMutation(targetPath);
        return;
    }
    const trashedNatively: boolean = await tryNativeTrashLocalItem(
        ctx, targetPath, normalizedPath, isDirectory, targetStat, signal, customMatchers
    );
    util.throwIfAborted(signal);
    if (trashedNatively) {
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

    const actualOldPath: string | null = await resolveExistingLocalTargetPath(
        ctx, normOld, resolveLocalFsPath(normOld, oldLocalItem), signal
    );
    if (actualOldPath === null) {
        throw new Error(`Local file rename source not found: ${normOld}`);
    }
    const sourceStat: Stat | null = await statLocalPathSafe(ctx.vault.adapter, actualOldPath);
    util.throwIfAborted(signal);
    assertRenameSourceUnchanged(sourceStat, normOld, expectedLocalSize, expectedLocalMtime);

    const destWritePath: string = resolveLocalWritePath(
        normNew, localMap, localDirFsPathByLower
    );
    await assertRenameDestinationAvailable(ctx, destWritePath, normNew, signal);

    const parentDir: string = util.getParentPathNormalized(normNew);
    if (parentDir !== "") {
        await createLocalDirectory(
            ctx, parentDir, util.getParentPathNormalized(destWritePath), signal, customMatchers
        );
        util.throwIfAborted(signal);
    }

    const renamedNatively: boolean = await tryNativeRenameLocalFile(
        ctx, actualOldPath, normOld, destWritePath, normNew, sourceStat, signal, customMatchers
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
    const localMtime: number = resolvePostRenameMtime(
        renamedStat,
        sourceStat,
        expectedLocalMtime
    );
    return { fsPath: destWritePath, localMtime };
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

function assertDeleteTargetStatMatchesKind(
    targetStat: Stat | null,
    isDirectory: boolean,
    normalizedPath: string
): void {
    if (targetStat === null) {
        return;
    }
    if (!isDirectory && targetStat.type !== "file") {
        const actualKind: string =
            targetStat.type === "folder" ? "a directory" : "not a file";
        throw new Error(
            `Local file delete refused because target is ${actualKind}: ${normalizedPath}`
        );
    }
    if (isDirectory && targetStat.type !== "folder") {
        const actualKind: string =
            targetStat.type === "file" ? "a file" : "not a directory";
        throw new Error(
            `Local directory delete refused because target is ${actualKind}: ${normalizedPath}`
        );
    }
}

async function assertExistingLocalDirectory(
    ctx: LocalFsContext,
    folder: string,
    signal?: AbortSignal
): Promise<void> {
    const existingStat: Stat | null = await statLocalPathSafe(
        ctx.vault.adapter,
        folder
    );
    util.throwIfAborted(signal);
    if (existingStat !== null && existingStat.type !== "folder") {
        throw new Error(
            `Local mkdir refused because path exists and is not a directory: ${folder}`
        );
    }
}

function assertLocalFileStatUnchanged(
    fileStat: Stat,
    normalizedPath: string,
    mismatchPrefix: string,
    expectedLocalSize?: number,
    expectedLocalMtime?: number
): void {
    const sizeMismatch: boolean =
        expectedLocalSize !== undefined &&
        Number.isFinite(expectedLocalSize) &&
        fileStat.size !== expectedLocalSize;
    const mtimeMismatch: boolean =
        expectedLocalMtime !== undefined &&
        Number.isFinite(expectedLocalMtime) &&
        util.toSecondPrecision(fileStat.mtime) !==
            util.toSecondPrecision(expectedLocalMtime);
    if (sizeMismatch || mtimeMismatch) {
        throw new Error(`${mismatchPrefix}: ${normalizedPath}`);
    }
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
    if (
        typeof ctx.vault.getAbstractFileByPath === "function" &&
        (ctx.vault.getAbstractFileByPath(destWritePath) !== null ||
            (destWritePath !== normNew &&
                ctx.vault.getAbstractFileByPath(normNew) !== null))
    ) {
        throw new Error(
            `Local file rename refused because destination already exists: ${normNew}`
        );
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
    if (sourceStat.type !== "file") {
        const actualKind: string =
            sourceStat.type === "folder" ? "a directory" : "not a file";
        throw new Error(
            `Local file rename refused because source is ${actualKind}: ${normOld}`
        );
    }
    assertLocalFileStatUnchanged(
        sourceStat,
        normOld,
        "Local file rename aborted because source file changed on disk",
        expectedLocalSize,
        expectedLocalMtime
    );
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

async function ensureSingleLocalDirectory(
    ctx: LocalFsContext,
    folder: string,
    signal?: AbortSignal
): Promise<void> {
    util.throwIfAborted(signal);
    const exists: boolean = await ctx.vault.adapter.exists(folder);
    util.throwIfAborted(signal);
    if (exists) {
        await assertExistingLocalDirectory(ctx, folder, signal);
        return;
    }
    try {
        await ctx.vault.adapter.mkdir(folder);
        ctx.notifyLocalMutation(folder);
    } catch (err: unknown) {
        if (isSyncCancelledError(err) || isSignalAborted(signal)) {
            throw isSyncCancelledError(err) ? err : new SyncCancelledError();
        }
        const existsAfterError: boolean =
            await ctx.vault.adapter.exists(folder);
        util.throwIfAborted(signal);
        if (!existsAfterError) {
            throw err;
        }
        const statAfterError: Stat | null = await statLocalPathSafe(
            ctx.vault.adapter,
            folder
        );
        util.throwIfAborted(signal);
        if (statAfterError !== null && statAfterError.type !== "folder") {
            throw err;
        }
    }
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

function isSafeNativeAbstractIdentity(
    ctx: LocalFsContext,
    abstractFile: TAbstractFile,
    actualPath: string,
    normalizedPath: string,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
): boolean {
    const abstractNormPath: string =
        typeof abstractFile.path === "string"
            ? util.normalizeVaultPath(abstractFile.path)
            : "";
    return (
        abstractNormPath !== "" &&
        !util.isExcludedNormalizedPath(
            abstractNormPath,
            ctx.configDirLower,
            customMatchers,
            ctx.configSyncOptions
        ) &&
        (abstractFile.path === actualPath ||
            abstractNormPath === normalizedPath)
    );
}

async function isSafeNormalizedNativeFallback(
    ctx: LocalFsContext,
    normalizedPath: string,
    actualStat: Stat | null,
    signal?: AbortSignal
): Promise<boolean> {
    const normalizedExists: boolean = await ctx.vault.adapter.exists(normalizedPath);
    util.throwIfAborted(signal);
    if (!normalizedExists) {
        return true;
    }
    if (actualStat === null) {
        return false;
    }
    const normalizedStat: Stat | null = await statLocalPathSafe(ctx.vault.adapter, normalizedPath);
    util.throwIfAborted(signal);
    return (
        normalizedStat !== null &&
        normalizedStat.type === actualStat.type &&
        normalizedStat.size === actualStat.size &&
        normalizedStat.mtime === actualStat.mtime &&
        normalizedStat.ctime === actualStat.ctime
    );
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

async function resolveExistingLocalTargetPath(
    ctx: LocalFsContext,
    normalizedPath: string,
    safeFsPath: string,
    signal?: AbortSignal
): Promise<string | null> {
    if (safeFsPath !== normalizedPath) {
        const fsExists: boolean = await ctx.vault.adapter.exists(safeFsPath);
        util.throwIfAborted(signal);
        if (fsExists) {
            return safeFsPath;
        }
    }
    const normalizedExists: boolean = await ctx.vault.adapter.exists(normalizedPath);
    util.throwIfAborted(signal);
    return normalizedExists ? normalizedPath : null;
}

async function resolveNativeAbstractFile(
    ctx: LocalFsContext,
    actualPath: string,
    normalizedPath: string,
    actualStat: Stat | null,
    signal?: AbortSignal
): Promise<TAbstractFile | null> {
    const directFile: TAbstractFile | null = ctx.vault.getAbstractFileByPath(actualPath);
    if (
        directFile !== null &&
        (normalizedPath === actualPath || directFile.path !== normalizedPath)
    ) {
        return directFile;
    }
    if (normalizedPath === actualPath) {
        return null;
    }
    const candidate: TAbstractFile | null =
        directFile ?? ctx.vault.getAbstractFileByPath(normalizedPath);
    if (candidate === null) {
        return null;
    }
    const safeFallback: boolean = await isSafeNormalizedNativeFallback(
        ctx, normalizedPath, actualStat, signal
    );
    return safeFallback ? candidate : null;
}

function resolvePostRenameMtime(
    renamedStat: Stat | null,
    sourceStat: Stat | null,
    expectedLocalMtime?: number
): number {
    if (
        renamedStat !== null &&
        Number.isFinite(renamedStat.mtime) &&
        renamedStat.mtime > 0
    ) {
        return util.toSecondPrecision(renamedStat.mtime);
    }
    if (
        expectedLocalMtime !== undefined &&
        Number.isFinite(expectedLocalMtime) &&
        expectedLocalMtime > 0
    ) {
        return util.toSecondPrecision(expectedLocalMtime);
    }
    if (
        sourceStat !== null &&
        Number.isFinite(sourceStat.mtime) &&
        sourceStat.mtime > 0
    ) {
        return util.toSecondPrecision(sourceStat.mtime);
    }
    return 0;
}

async function tryNativeRenameLocalFile(
    ctx: LocalFsContext,
    actualOldPath: string,
    normOld: string,
    destWritePath: string,
    normNew: string,
    sourceStat: Stat | null,
    signal?: AbortSignal,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
): Promise<boolean> {
    if (
        typeof ctx.vault.getAbstractFileByPath !== "function" ||
        typeof ctx.fileManager?.renameFile !== "function"
    ) {
        return false;
    }
    const abstractFile: TAbstractFile | null = await resolveNativeAbstractFile(
        ctx, actualOldPath, normOld, sourceStat, signal
    );
    if (abstractFile === null) {
        return false;
    }
    const abstractKind: "file" | "folder" | "unknown" = classifyAbstractFile(abstractFile);
    if (abstractKind === "folder") {
        throw new Error(`Local file rename refused because source is a directory: ${normOld}`);
    }
    if (
        abstractKind !== "file" ||
        !isSafeNativeAbstractIdentity(ctx, abstractFile, actualOldPath, normOld, customMatchers)
    ) {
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
    targetStat: Stat | null,
    signal?: AbortSignal,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
): Promise<boolean> {
    if (
        typeof ctx.vault.getAbstractFileByPath !== "function" ||
        typeof ctx.fileManager?.trashFile !== "function"
    ) {
        return false;
    }
    const abstractFile: TAbstractFile | null = await resolveNativeAbstractFile(
        ctx, targetPath, normalizedPath, targetStat, signal
    );
    if (abstractFile === null) {
        return false;
    }
    const abstractKind: "file" | "folder" | "unknown" = classifyAbstractFile(abstractFile);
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
        throw new Error(`ENOTEMPTY: Local directory not empty: ${normalizedPath}`);
    }
    const matchesExpectedKind: boolean =
        (isDirectory && abstractKind === "folder") ||
        (!isDirectory && abstractKind === "file");
    if (
        !matchesExpectedKind ||
        !isSafeNativeAbstractIdentity(
            ctx, abstractFile, targetPath, normalizedPath, customMatchers
        )
    ) {
        return false;
    }
    util.throwIfAborted(signal);
    ctx.notifyLocalMutation(targetPath);
    await ctx.fileManager.trashFile(abstractFile);
    ctx.notifyLocalMutation(targetPath);
    return true;
}
