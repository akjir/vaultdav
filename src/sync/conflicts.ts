import type { ListedFiles, Stat } from "obsidian";
import { log, redactSensitiveText } from "../log";
import { sanitizeSyncDirection } from "../settings_schema";
import {
    type CompiledIgnoreRule,
    type ConflictModalContext,
    type ConflictOutcome,
    type ConflictResolutionDecision,
    type ConflictResolutionHandler,
    type DownloadedFile,
    isSyncCancelledError,
    type LocalItem,
    type RemoteItem,
    type SyncAction,
    SyncCancelledError,
    type SyncDirection,
    type SyncLogEvent
} from "../types";
import { util } from "../utilities";
import { MAX_CHUNKED_FILE_SIZE_BYTES } from "../webdav/transfers";
import {
    assertWithinMaxFileSize,
    exceedsMaxFileSize,
    getOversizedFileSize,
    hasCaseInsensitivePath,
    isOversizedFileSkipError,
    isSignalAborted,
    OversizedFileSkipError,
    PARALLEL_DOWNLOAD_THRESHOLD_BYTES,
    resolveLocalFsPath,
    resolveLocalWritePath,
    resolveMaxFileSizeBytes,
    resolveRemotePathCasing,
    statLocalPathSafe,
    type SyncFileTransferExecutors
} from "./engine_helpers";
import { writeLocalFileAndResolveMtime } from "./local_fs";
import {
    downloadContent,
    TransferConcurrencyGate,
    type TransferContext,
    uploadContent,
    validatePreReadLocalFileStat
} from "./transfers";

export interface ConflictContext
    extends TransferContext,
        SyncFileTransferExecutors {
    readonly conflictPromptQueue: ConflictPromptQueue;
    readonly largeConflictGate?: TransferConcurrencyGate;
    readonly resolveConflictInteractive: ConflictResolutionHandler | null;
}

interface ConflictBufferData {
    effectiveRemoteEtag: string;
    effectiveRemoteMtime: number;
    localBuffer: ArrayBuffer;
    localReadPath: string;
    preReadStat: Stat | null;
    remoteBuffer: ArrayBuffer;
    resolvedLocalMtime: number;
}

interface ConflictRunParams {
    action: SyncAction;
    customMatchers: ReadonlyArray<CompiledIgnoreRule> | undefined;
    existingLowerPaths: Set<string> | undefined;
    existingPaths: Set<string>;
    fileIndex: number;
    interactiveResolver: ConflictResolutionHandler | null;
    local: LocalItem;
    localDirFsPathByLower: ReadonlyMap<string, string> | undefined;
    localMap: ReadonlyMap<string, LocalItem>;
    normalizedPath: string;
    now: number;
    onWarning: ((warning: SyncLogEvent) => void) | undefined;
    remote: RemoteItem;
    remoteDirCasingByLower: ReadonlyMap<string, string> | undefined;
    remoteMap: ReadonlyMap<string, RemoteItem>;
    reservedConflictPaths: Set<string> | undefined;
    signal: AbortSignal | undefined;
    syncDirection: SyncDirection;
    totalFiles: number;
}

interface ResolvedConflictCopyPath {
    conflictPath: string;
    isConflictCopyCustomIgnored: boolean;
    localConflictWritePath: string;
}

const MAX_CONFLICT_PATH_PROBES: number = 64;
const RESERVED_CONFLICT_PATHS_BY_EXISTING_SET: WeakMap<
    Set<string>,
    Set<string>
> = new WeakMap<Set<string>, Set<string>>();

export class ConflictPromptQueue {
    private readonly gate: TransferConcurrencyGate =
        new TransferConcurrencyGate(1);

    public run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
        return this.gate.run(1, task, signal);
    }
}

export function bindPlanReservedConflictPaths(
    existingPaths: Set<string>,
    reservedPaths: Set<string>
): void {
    RESERVED_CONFLICT_PATHS_BY_EXISTING_SET.set(existingPaths, reservedPaths);
}

export async function executeConflict(
    ctx: ConflictContext,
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
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
    reservedConflictPaths?: Set<string>,
    onWarning?: (warning: SyncLogEvent) => void
): Promise<ConflictOutcome | null> {
    const normalizedPath: string = util.normalizeVaultPath(action.path);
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
            `Conflict resolution refused on invalid or excluded path: ${action.path}`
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
            `Conflict resolution refused on protected configuration directory: ${normalizedPath}`
        );
    }
    const local: LocalItem | undefined = localMap.get(normalizedPath);
    const remote: RemoteItem | undefined = remoteMap.get(normalizedPath);
    if (local === undefined || remote === undefined) {
        return null;
    }
    if (local.isDirectory || remote.isDirectory) {
        throw new Error(`Conflict resolution refused on directory path: ${normalizedPath}`);
    }

    util.throwIfAborted(signal);
    const oversizedSize: number | null = getOversizedFileSize(
        local,
        remote,
        resolveMaxFileSizeBytes(ctx.settings.maxFileSizeMB)
    );
    if (oversizedSize !== null) {
        throw new OversizedFileSkipError(normalizedPath, oversizedSize);
    }

    const syncDirection: SyncDirection = sanitizeSyncDirection(
        ctx.settings.syncDirection
    );
    if (syncDirection === "upload_only") {
        const uploadedSize: number = await ctx.executeUpload(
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
    }

    const params: ConflictRunParams = {
        action,
        customMatchers,
        existingLowerPaths,
        existingPaths,
        fileIndex,
        interactiveResolver:
            syncDirection === "download_only"
                ? null
                : ctx.settings.conflictStrategy === "interactive"
                  ? ctx.resolveConflictInteractive
                  : null,
        local,
        localDirFsPathByLower,
        localMap,
        normalizedPath,
        now,
        onWarning,
        remote,
        remoteDirCasingByLower,
        remoteMap,
        reservedConflictPaths:
            reservedConflictPaths ??
            RESERVED_CONFLICT_PATHS_BY_EXISTING_SET.get(existingPaths),
        signal,
        syncDirection,
        totalFiles
    };

    if (
        syncDirection !== "download_only" &&
        ctx.settings.conflictStrategy === "newest_wins"
    ) {
        return await executeNewestWinsConflict(ctx, params);
    }

    validateConflictMetadataSizes(normalizedPath, local, remote);
    const runBody = (): Promise<ConflictOutcome> =>
        executeBufferConflict(ctx, params);

    if (params.interactiveResolver !== null) {
        return await ctx.conflictPromptQueue.run(runBody, signal);
    }
    if (
        ctx.largeConflictGate !== undefined &&
        isLargeBufferConflict(local, remote)
    ) {
        return await ctx.largeConflictGate.run(1, runBody, signal);
    }
    return await runBody();
}

async function assertLocalUnchangedAfterInteractivePrompt(
    ctx: ConflictContext,
    params: ConflictRunParams,
    buffers: ConflictBufferData
): Promise<void> {
    if (buffers.preReadStat === null && typeof ctx.vault.adapter.stat !== "function") {
        return;
    }
    util.throwIfAborted(params.signal);
    const currentStat: Stat | null = await statLocalPathSafe(ctx.vault.adapter, buffers.localReadPath);
    util.throwIfAborted(params.signal);
    const changed: boolean =
        buffers.preReadStat !== null
            ? currentStat === null ||
              currentStat.type !== "file" ||
              currentStat.mtime !== buffers.preReadStat.mtime ||
              currentStat.size !== buffers.preReadStat.size
            : currentStat !== null &&
              (currentStat.type !== "file" || currentStat.size !== buffers.localBuffer.byteLength);
    if (changed) {
        throw new Error(
            `Interactive conflict resolution aborted because local file changed on disk: ${params.normalizedPath}`
        );
    }
}

async function executeBufferConflict(
    ctx: ConflictContext,
    params: ConflictRunParams
): Promise<ConflictOutcome> {
    const { local, normalizedPath, now, remote, signal } = params;
    util.throwIfAborted(signal);
    const maxFileSizeBytes: number = resolveMaxFileSizeBytes(ctx.settings.maxFileSizeMB);
    const localReadPath: string = resolveLocalFsPath(normalizedPath, local);
    const preReadStat: Stat | null = await statLocalPathSafe(ctx.vault.adapter, localReadPath);
    util.throwIfAborted(signal);
    validatePreReadLocalFileStat(preReadStat, normalizedPath, maxFileSizeBytes, "Conflict resolution");
    const rawLocalMtime: number =
        preReadStat !== null && Number.isFinite(preReadStat.mtime) && preReadStat.mtime > 0
            ? preReadStat.mtime
            : local.mtime;
    const resolvedLocalMtime: number = util.toSecondPrecision(rawLocalMtime);
    const remoteDownloadPath: string = util.normalizeVaultPath(remote.path) || normalizedPath;

    const { downloadedRemote, localBuffer } = await readConflictBufferPair(
        ctx,
        localReadPath,
        remoteDownloadPath,
        params
    );
    util.throwIfAborted(signal);

    const remoteBuffer: ArrayBuffer = downloadedRemote.content;
    const effectiveRemoteEtag: string =
        downloadedRemote.etag !== "" ? downloadedRemote.etag : util.normalizeEtag(remote.etag);
    const effectiveRemoteMtime: number =
        downloadedRemote.mtime > 0
            ? downloadedRemote.mtime
            : util.toSecondPrecision(remote.mtime);

    if (
        exceedsMaxFileSize(localBuffer.byteLength, maxFileSizeBytes) ||
        exceedsMaxFileSize(remoteBuffer.byteLength, maxFileSizeBytes)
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
        throw new Error(`Conflict resolution refused on oversized file buffer: ${normalizedPath}`);
    }

    if (
        localBuffer.byteLength === remoteBuffer.byteLength &&
        util.areArrayBuffersEqual(localBuffer, remoteBuffer)
    ) {
        upsertConflictFileState(
            ctx,
            normalizedPath,
            effectiveRemoteEtag,
            now,
            resolvedLocalMtime,
            effectiveRemoteMtime,
            remoteBuffer.byteLength,
            util.normalizeRemoteFileId(remote.remoteFileId)
        );
        return {
            bytesDownloaded: remoteBuffer.byteLength,
            bytesUploaded: 0,
            resolution: "identical",
            size: remoteBuffer.byteLength
        };
    }

    const buffers: ConflictBufferData = {
        effectiveRemoteEtag,
        effectiveRemoteMtime,
        localBuffer,
        localReadPath,
        preReadStat,
        remoteBuffer,
        resolvedLocalMtime
    };

    if (params.interactiveResolver !== null) {
        const modalContext: ConflictModalContext = {
            localContent: localBuffer,
            localMtime: resolvedLocalMtime,
            localSize: localBuffer.byteLength,
            path: normalizedPath,
            remoteContent: remoteBuffer,
            remoteMtime: effectiveRemoteMtime,
            remoteSize: remoteBuffer.byteLength
        };
        const decision: ConflictResolutionDecision = await invokeInteractiveResolver(
            params.interactiveResolver,
            modalContext,
            signal
        );
        const interactiveOutcome: ConflictOutcome | null = await executeInteractiveConflictChoice(
            ctx,
            decision,
            params,
            buffers
        );
        if (interactiveOutcome !== null) {
            return interactiveOutcome;
        }
    }

    return await executeKeepBothConflict(ctx, params, buffers);
}

async function executeInteractiveConflictChoice(
    ctx: ConflictContext,
    decision: ConflictResolutionDecision,
    params: ConflictRunParams,
    buffers: ConflictBufferData
): Promise<ConflictOutcome | null> {
    const maxFileSizeBytes: number = resolveMaxFileSizeBytes(
        ctx.settings.maxFileSizeMB
    );
    switch (decision.choice) {
        case "keep_local": {
            await uploadAndRecordConflictFile(
                ctx,
                params,
                params.normalizedPath,
                buffers.localBuffer,
                buffers.resolvedLocalMtime,
                buffers.resolvedLocalMtime
            );
            return {
                bytesDownloaded: buffers.remoteBuffer.byteLength,
                bytesUploaded: buffers.localBuffer.byteLength,
                resolution: "interactive_local",
                size: buffers.localBuffer.byteLength
            };
        }
        case "keep_remote": {
            await assertLocalUnchangedAfterInteractivePrompt(ctx, params, buffers);
            const resolvedMainMtime: number = await writeLocalFileAndResolveMtime(
                ctx,
                buffers.localReadPath,
                params.normalizedPath,
                buffers.remoteBuffer,
                buffers.effectiveRemoteMtime
            );
            upsertConflictFileState(
                ctx,
                params.normalizedPath,
                buffers.effectiveRemoteEtag,
                params.now,
                resolvedMainMtime,
                buffers.effectiveRemoteMtime,
                buffers.remoteBuffer.byteLength,
                util.normalizeRemoteFileId(params.remote.remoteFileId)
            );
            return {
                bytesDownloaded: buffers.remoteBuffer.byteLength,
                bytesUploaded: 0,
                resolution: "interactive_remote",
                size: buffers.remoteBuffer.byteLength
            };
        }
        case "merge": {
            if (!(decision.mergedContent instanceof ArrayBuffer)) {
                throw new Error(
                    `Interactive merge resolution missing valid ArrayBuffer content: ${params.normalizedPath}`
                );
            }
            const mergedContent: ArrayBuffer = decision.mergedContent;
            assertWithinMaxFileSize(params.normalizedPath, mergedContent.byteLength, maxFileSizeBytes);
            if (mergedContent.byteLength > MAX_CHUNKED_FILE_SIZE_BYTES) {
                throw new Error(
                    `Interactive merge content exceeds maximum allowed size (${mergedContent.byteLength} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${params.normalizedPath}`
                );
            }
            await assertLocalUnchangedAfterInteractivePrompt(ctx, params, buffers);
            const mergeMtime: number = util.toSecondPrecision(
                Number.isFinite(params.now) && params.now > 0 ? params.now : Date.now()
            );
            const resolvedMergedMtime: number = await writeLocalFileAndResolveMtime(
                ctx,
                buffers.localReadPath,
                params.normalizedPath,
                mergedContent,
                mergeMtime
            );
            util.throwIfAborted(params.signal);
            await uploadAndRecordConflictFile(
                ctx,
                params,
                params.normalizedPath,
                mergedContent,
                resolvedMergedMtime,
                resolvedMergedMtime
            );
            return {
                bytesDownloaded: buffers.remoteBuffer.byteLength,
                bytesUploaded: mergedContent.byteLength,
                resolution: "interactive_merged",
                size: mergedContent.byteLength
            };
        }
        case "keep_both":
            await assertLocalUnchangedAfterInteractivePrompt(ctx, params, buffers);
            return null;
        default: {
            const exhaustive: never = decision.choice;
            throw new Error(
                `Unsupported interactive conflict choice: ${String(exhaustive)}`
            );
        }
    }
}

async function executeKeepBothConflict(
    ctx: ConflictContext,
    params: ConflictRunParams,
    buffers: ConflictBufferData
): Promise<ConflictOutcome> {
    const {
        conflictPath,
        isConflictCopyCustomIgnored,
        localConflictWritePath
    } = await resolveAvailableConflictCopyPath(ctx, params);
    const parentDir: string = util.getParentPathNormalized(conflictPath);
    if (parentDir !== "") {
        await ctx.createLocalDirectory(
            parentDir,
            util.getParentPathNormalized(localConflictWritePath),
            params.signal,
            params.customMatchers
        );
        util.throwIfAborted(params.signal);
    }

    const resolvedConflictMtime: number = await writeLocalFileAndResolveMtime(
        ctx,
        localConflictWritePath,
        conflictPath,
        buffers.localBuffer,
        buffers.resolvedLocalMtime,
        params.local.ctime
    );

    let conflictBytesUploaded: number = 0;
    if (params.syncDirection !== "download_only") {
        if (isConflictCopyCustomIgnored) {
            const warningMsg: string = `Saved conflict copy locally without uploading because it matches ignore rules: ${redactSensitiveText(conflictPath)}`;
            log.warn(warningMsg);
            params.onWarning?.({
                isDirectory: false,
                kind: "warning",
                message: warningMsg,
                path: conflictPath
            });
        } else {
            await uploadAndRecordConflictFile(
                ctx,
                params,
                conflictPath,
                buffers.localBuffer,
                buffers.resolvedLocalMtime,
                resolvedConflictMtime
            );
            conflictBytesUploaded = buffers.localBuffer.byteLength;
        }
    }

    util.throwIfAborted(params.signal);
    const resolvedMainMtime: number = await writeLocalFileAndResolveMtime(
        ctx,
        buffers.localReadPath,
        params.normalizedPath,
        buffers.remoteBuffer,
        buffers.effectiveRemoteMtime
    );

    upsertConflictFileState(
        ctx,
        params.normalizedPath,
        buffers.effectiveRemoteEtag,
        params.now,
        resolvedMainMtime,
        buffers.effectiveRemoteMtime,
        buffers.remoteBuffer.byteLength,
        util.normalizeRemoteFileId(params.remote.remoteFileId)
    );
    return {
        bytesDownloaded: buffers.remoteBuffer.byteLength,
        bytesUploaded: conflictBytesUploaded,
        conflictCopyPath: conflictPath,
        resolution: "keep_both",
        size: buffers.localBuffer.byteLength
    };
}

async function executeNewestWinsConflict(
    ctx: ConflictContext,
    params: ConflictRunParams
): Promise<ConflictOutcome> {
    if (
        util.toSecondPrecision(params.local.mtime) >=
        util.toSecondPrecision(params.remote.mtime)
    ) {
        const uploadedSize: number = await ctx.executeUpload(
            params.normalizedPath,
            params.localMap,
            params.now,
            params.fileIndex,
            params.totalFiles,
            params.remoteMap,
            params.remoteDirCasingByLower,
            params.signal,
            params.customMatchers
        );
        return {
            bytesDownloaded: 0,
            bytesUploaded: uploadedSize,
            resolution: "newest_wins_local",
            size: uploadedSize
        };
    }
    const downloadedSize: number = await ctx.executeDownload(
        params.normalizedPath,
        params.remoteMap,
        params.now,
        params.fileIndex,
        params.totalFiles,
        params.localMap,
        params.localDirFsPathByLower,
        params.signal,
        params.customMatchers
    );
    return {
        bytesDownloaded: downloadedSize,
        bytesUploaded: 0,
        resolution: "newest_wins_remote",
        size: downloadedSize
    };
}

async function invokeInteractiveResolver(
    resolver: ConflictResolutionHandler,
    modalContext: ConflictModalContext,
    signal?: AbortSignal
): Promise<ConflictResolutionDecision> {
    try {
        const decision: ConflictResolutionDecision = await resolver(
            modalContext,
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

function isLargeBufferConflict(local: LocalItem, remote: RemoteItem): boolean {
    const localSize: number =
        Number.isFinite(local.size) && local.size > 0 ? local.size : 0;
    const remoteSize: number =
        Number.isFinite(remote.size) && remote.size > 0 ? remote.size : 0;
    return (
        localSize > PARALLEL_DOWNLOAD_THRESHOLD_BYTES ||
        remoteSize > PARALLEL_DOWNLOAD_THRESHOLD_BYTES ||
        localSize + remoteSize > PARALLEL_DOWNLOAD_THRESHOLD_BYTES
    );
}

async function listConflictParentSiblings(
    ctx: ConflictContext,
    parentFsDir: string,
    existingPaths: Set<string>,
    existingLowerPaths: Set<string> | undefined,
    signal: AbortSignal | undefined
): Promise<Set<string>> {
    const diskLower: Set<string> = new Set<string>();
    if (typeof ctx.vault.adapter.list !== "function") {
        return diskLower;
    }
    try {
        util.throwIfAborted(signal);
        const listed: ListedFiles = await ctx.vault.adapter.list(parentFsDir);
        util.throwIfAborted(signal);
        for (const entry of [...listed.files, ...listed.folders]) {
            const norm: string = util.normalizeVaultPath(entry);
            if (norm !== "") {
                const lower: string = norm.toLowerCase();
                existingPaths.add(norm);
                existingLowerPaths?.add(lower);
                diskLower.add(lower);
            }
        }
    } catch (listErr: unknown) {
        if (isSyncCancelledError(listErr) || isSignalAborted(signal)) {
            throw isSyncCancelledError(listErr)
                ? listErr
                : new SyncCancelledError();
        }
    }
    return diskLower;
}

async function readConflictBufferPair(
    ctx: ConflictContext,
    localReadPath: string,
    remoteDownloadPath: string,
    params: ConflictRunParams
): Promise<{ downloadedRemote: DownloadedFile; localBuffer: ArrayBuffer }> {
    const { fileIndex, normalizedPath, remote, signal, totalFiles } = params;
    const pairController: AbortController = new AbortController();
    const onParentAbort = (): void => {
        pairController.abort();
    };
    if (signal !== undefined) {
        if (signal.aborted) {
            throw new SyncCancelledError();
        }
        signal.addEventListener("abort", onParentAbort, { once: true });
    }
    let localResult: PromiseSettledResult<ArrayBuffer> = {
        reason: undefined,
        status: "rejected"
    };
    let remoteResult: PromiseSettledResult<DownloadedFile> = {
        reason: undefined,
        status: "rejected"
    };
    try {
        const localReadPromise: Promise<ArrayBuffer> = ctx.vault.adapter
            .readBinary(localReadPath)
            .catch((err: unknown): never => {
                pairController.abort();
                throw err;
            });
        const remoteDownloadPromise: Promise<DownloadedFile> = downloadContent(
            ctx,
            remoteDownloadPath,
            normalizedPath,
            remote.size,
            fileIndex,
            totalFiles,
            remote.etag,
            pairController.signal
        );
        [localResult, remoteResult] = await Promise.allSettled([
            localReadPromise,
            remoteDownloadPromise
        ]);
    } finally {
        signal?.removeEventListener("abort", onParentAbort);
    }

    if (signal?.aborted === true) {
        throw new SyncCancelledError();
    }
    if (localResult.status === "rejected" && !isSyncCancelledError(localResult.reason)) {
        throw localResult.reason;
    }
    if (remoteResult.status === "rejected" && !isSyncCancelledError(remoteResult.reason)) {
        if (isOversizedFileSkipError(remoteResult.reason) && localResult.status === "fulfilled") {
            throw new OversizedFileSkipError(
                normalizedPath,
                Math.max(localResult.value.byteLength, remoteResult.reason.fileSize)
            );
        }
        throw remoteResult.reason;
    }
    if (localResult.status === "rejected" || remoteResult.status === "rejected") {
        throw new SyncCancelledError();
    }
    return { downloadedRemote: remoteResult.value, localBuffer: localResult.value };
}

async function resolveAvailableConflictCopyPath(
    ctx: ConflictContext,
    params: ConflictRunParams
): Promise<ResolvedConflictCopyPath> {
    const {
        action,
        customMatchers,
        existingLowerPaths,
        existingPaths,
        localDirFsPathByLower,
        localMap,
        normalizedPath,
        now,
        reservedConflictPaths,
        signal
    } = params;
    existingPaths.add(normalizedPath);
    existingLowerPaths?.add(normalizedPath.toLowerCase());
    const normalizedPlanned: string =
        action.conflictCopyPath !== undefined ? util.normalizeVaultPath(action.conflictCopyPath) : "";
    const plannedLower: string = normalizedPlanned.toLowerCase();
    const isPlannedTaken: boolean =
        existingLowerPaths !== undefined
            ? existingLowerPaths.has(plannedLower)
            : hasCaseInsensitivePath(existingPaths, normalizedPlanned);
    const canUsePlanned: boolean =
        normalizedPlanned !== "" &&
        plannedLower !== normalizedPath.toLowerCase() &&
        !util.isExcludedNormalizedPath(
            normalizedPlanned,
            ctx.configDirLower,
            customMatchers,
            ctx.configSyncOptions
        ) &&
        ((reservedConflictPaths?.delete(normalizedPlanned) ?? false) || !isPlannedTaken);

    const nextConflictPath = (): string =>
        util.getConflictPath(normalizedPath, now, existingPaths, existingLowerPaths);
    const reserveCandidate = (candidate: string): ResolvedConflictCopyPath => {
        if (
            util.isExcludedNormalizedPath(
                candidate,
                ctx.configDirLower,
                undefined,
                ctx.configSyncOptions
            )
        ) {
            throw new Error(`Conflict copy refused on excluded path: ${candidate}`);
        }
        existingPaths.add(candidate);
        existingLowerPaths?.add(candidate.toLowerCase());
        return {
            conflictPath: candidate,
            isConflictCopyCustomIgnored: util.isExcludedNormalizedPath(
                candidate,
                ctx.configDirLower,
                customMatchers,
                ctx.configSyncOptions
            ),
            localConflictWritePath: resolveLocalWritePath(candidate, localMap, localDirFsPathByLower)
        };
    };

    let current: ResolvedConflictCopyPath = reserveCandidate(
        canUsePlanned ? normalizedPlanned : nextConflictPath()
    );
    let listedParent: boolean = false;
    const ensureParentListed = async (): Promise<Set<string>> => {
        if (listedParent) {
            return new Set<string>();
        }
        listedParent = true;
        return await listConflictParentSiblings(
            ctx,
            util.getParentPathNormalized(current.localConflictWritePath),
            existingPaths,
            existingLowerPaths,
            signal
        );
    };

    if (current.isConflictCopyCustomIgnored) {
        const diskLower: Set<string> = await ensureParentListed();
        if (diskLower.has(current.conflictPath.toLowerCase())) {
            current = reserveCandidate(nextConflictPath());
        }
    }

    if (typeof ctx.vault.adapter.exists !== "function") {
        return current;
    }
    for (let probe: number = 0; probe < MAX_CONFLICT_PATH_PROBES; probe += 1) {
        util.throwIfAborted(signal);
        const existsOnDisk: boolean = await ctx.vault.adapter.exists(current.localConflictWritePath);
        util.throwIfAborted(signal);
        if (!existsOnDisk) {
            return current;
        }
        await ensureParentListed();
        if (probe === MAX_CONFLICT_PATH_PROBES - 1) {
            throw new Error(`Conflict copy path collision limit exceeded for ${normalizedPath}`);
        }
        current = reserveCandidate(nextConflictPath());
    }
    return current;
}

async function uploadAndRecordConflictFile(
    ctx: ConflictContext,
    params: ConflictRunParams,
    targetPath: string,
    content: ArrayBuffer,
    uploadMtime: number,
    recordedLocalMtime: number
): Promise<void> {
    const remoteUploadPath: string = resolveRemotePathCasing(
        targetPath,
        params.remoteMap,
        params.remoteDirCasingByLower
    );
    const uploaded: RemoteItem = await uploadContent(
        ctx,
        remoteUploadPath,
        content,
        uploadMtime,
        params.fileIndex,
        params.totalFiles,
        params.signal
    );
    const remoteFileId: string | undefined =
        util.normalizeRemoteFileId(uploaded.remoteFileId) ??
        (targetPath === params.normalizedPath
            ? util.normalizeRemoteFileId(params.remote.remoteFileId)
            : undefined);
    upsertConflictFileState(
        ctx,
        targetPath,
        util.normalizeEtag(uploaded.etag),
        params.now,
        recordedLocalMtime,
        util.toSecondPrecision(uploaded.mtime),
        content.byteLength,
        remoteFileId
    );
}

function upsertConflictFileState(
    ctx: ConflictContext,
    path: string,
    etag: string,
    lastSyncTime: number,
    localMtime: number,
    remoteMtime: number,
    size: number,
    remoteFileId?: string
): void {
    const normalizedRemoteFileId: string | undefined =
        util.normalizeRemoteFileId(remoteFileId);
    ctx.stateStore.upsertRecord({
        etag,
        isDirectory: false,
        lastSyncTime,
        localMtime,
        path,
        ...(normalizedRemoteFileId !== undefined
            ? { remoteFileId: normalizedRemoteFileId }
            : {}),
        remoteMtime,
        size
    });
}

function validateConflictMetadataSizes(
    normalizedPath: string,
    local: LocalItem,
    remote: RemoteItem
): void {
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
}
