import type { Stat } from "obsidian";
import {
    type CompiledIgnoreRule,
    type ConflictOutcome,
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
    exceedsMaxFileSize,
    isOversizedFileSkipError,
    OversizedFileSkipError,
    PARALLEL_DOWNLOAD_THRESHOLD_BYTES,
    resolveLocalFsPath,
    resolveMaxFileSizeBytes,
    resolveRemotePathCasing,
    statLocalPathSafe,
    type SyncFileTransferExecutors
} from "./engine_helpers";
import {
    downloadContent,
    TransferConcurrencyGate,
    type TransferContext,
    uploadContent,
    validatePreReadLocalFileStat
} from "./transfers";

export interface ConflictBufferData {
    effectiveRemoteEtag: string;
    effectiveRemoteIsWeakEtag?: boolean;
    effectiveRemoteMtime: number;
    localBuffer: ArrayBuffer | null;
    localByteLength: number;
    localReadPath: string;
    preReadStat: Stat | null;
    remoteBuffer: ArrayBuffer | null;
    remoteByteLength: number;
    resolvedLocalMtime: number;
}

export interface ConflictContext extends TransferContext, SyncFileTransferExecutors {
    readonly conflictPromptQueue: ConflictPromptQueue;
    readonly largeConflictGate?: TransferConcurrencyGate;
    readonly resolveConflictInteractive: ConflictResolutionHandler | null;
}

export interface ConflictLocalSnapshot {
    readonly localReadPath: string;
    readonly localSize: number;
    readonly preReadStat: Stat | null;
    readonly resolvedLocalMtime: number;
}

export interface ConflictRunParams {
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

export type PreparedConflictBuffers =
    | { readonly buffers: ConflictBufferData; readonly kind: "conflict" }
    | { readonly kind: "identical"; readonly outcome: ConflictOutcome };

export class ConflictPromptQueue {
    private readonly gate: TransferConcurrencyGate = new TransferConcurrencyGate(1);

    public run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
        return this.gate.run(1, task, signal);
    }
}

export async function assertLocalSnapshotUnchanged(
    ctx: ConflictContext,
    params: ConflictRunParams,
    snapshot: ConflictLocalSnapshot,
    operationLabel: "Conflict resolution" | "Interactive conflict resolution" = "Conflict resolution"
): Promise<void> {
    if (
        snapshot.preReadStat === null &&
        typeof ctx.vault.adapter.stat !== "function"
    ) {
        return;
    }
    util.throwIfAborted(params.signal);
    const currentStat: Stat | null = await statLocalPathSafe(
        ctx.vault.adapter,
        snapshot.localReadPath
    );
    util.throwIfAborted(params.signal);
    const changed: boolean =
        snapshot.preReadStat !== null
            ? currentStat === null ||
              currentStat.type !== "file" ||
              currentStat.mtime !== snapshot.preReadStat.mtime ||
              currentStat.size !== snapshot.preReadStat.size
            : currentStat !== null &&
              (currentStat.type !== "file" ||
                  currentStat.size !== snapshot.localSize);
    if (changed) {
        throw new Error(
            `${operationLabel} aborted because local file changed on disk: ${params.normalizedPath}`
        );
    }
}

export async function assertLocalUnchangedBeforeConflictWrite(
    ctx: ConflictContext,
    params: ConflictRunParams,
    buffers: ConflictBufferData,
    operationLabel: "Conflict resolution" | "Interactive conflict resolution" = "Conflict resolution"
): Promise<void> {
    await assertLocalSnapshotUnchanged(
        ctx,
        params,
        {
            localReadPath: buffers.localReadPath,
            localSize: buffers.localByteLength,
            preReadStat: buffers.preReadStat,
            resolvedLocalMtime: buffers.resolvedLocalMtime
        },
        operationLabel
    );
}

export async function assertRemoteUnchangedBeforeConflictUpload(
    ctx: ConflictContext,
    params: ConflictRunParams,
    expectedRemoteEtag: string,
    expectedRemoteMtime: number,
    expectedRemoteSize: number,
    expectedRemoteIsWeakEtag: boolean = params.remote.isWeakEtag === true
): Promise<void> {
    if (typeof ctx.client.statRemote !== "function") {
        return;
    }
    util.throwIfAborted(params.signal);
    const remoteUploadPath: string = resolveRemotePathCasing(
        params.normalizedPath,
        params.remoteMap,
        params.remoteDirCasingByLower
    );
    const remoteProbePath: string =
        util.normalizeVaultPath(params.remote.path) || remoteUploadPath;
    const currentRemote: RemoteItem | null = await ctx.client.statRemote(
        remoteProbePath,
        false,
        params.signal
    );
    util.throwIfAborted(params.signal);
    if (
        hasRemoteChangedSinceSnapshot(
            currentRemote,
            expectedRemoteEtag,
            expectedRemoteMtime,
            expectedRemoteSize,
            expectedRemoteIsWeakEtag
        )
    ) {
        throw new Error(
            `Interactive conflict resolution aborted because remote file changed: ${params.normalizedPath}`
        );
    }
}

export function isLargeBufferConflict(local: LocalItem, remote: RemoteItem): boolean {
    const localSize: number = Number.isFinite(local.size) && local.size > 0 ? local.size : 0;
    const remoteSize: number = Number.isFinite(remote.size) && remote.size > 0 ? remote.size : 0;
    return (
        localSize > PARALLEL_DOWNLOAD_THRESHOLD_BYTES ||
        remoteSize > PARALLEL_DOWNLOAD_THRESHOLD_BYTES ||
        localSize + remoteSize > PARALLEL_DOWNLOAD_THRESHOLD_BYTES
    );
}

export async function loadConflictBufferData(
    ctx: ConflictContext,
    params: ConflictRunParams,
    preparedSnapshot?: ConflictLocalSnapshot
): Promise<PreparedConflictBuffers> {
    const { normalizedPath, now, remote, signal } = params;
    const maxFileSizeBytes: number = resolveMaxFileSizeBytes(ctx.settings.maxFileSizeMB);
    const localSnapshot: ConflictLocalSnapshot =
        preparedSnapshot ?? (await prepareConflictLocalSnapshot(ctx, params));
    const { localReadPath, preReadStat, resolvedLocalMtime } = localSnapshot;
    const remoteDownloadPath: string = util.normalizeVaultPath(remote.path) || normalizedPath;

    const { downloadedRemote, localBuffer } = await readConflictBufferPair(
        ctx, localReadPath, remoteDownloadPath, params, preReadStat
    );
    util.throwIfAborted(signal);

    const remoteBuffer: ArrayBuffer = downloadedRemote.content;
    const effectiveRemoteEtag: string =
        downloadedRemote.etag !== "" ? downloadedRemote.etag : util.normalizeEtag(remote.etag);
    const effectiveRemoteIsWeakEtag: boolean =
        remote.isWeakEtag === true || downloadedRemote.isWeakEtag === true;
    const effectiveRemoteMtime: number =
        downloadedRemote.mtime > 0 ? downloadedRemote.mtime : util.toSecondPrecision(remote.mtime);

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
            ctx, normalizedPath, effectiveRemoteEtag, now, resolvedLocalMtime,
            effectiveRemoteMtime, remoteBuffer.byteLength, util.normalizeRemoteFileId(remote.remoteFileId)
        );
        return {
            kind: "identical",
            outcome: {
                bytesDownloaded: remoteBuffer.byteLength,
                bytesUploaded: 0,
                resolution: "identical",
                size: remoteBuffer.byteLength
            }
        };
    }

    return {
        buffers: {
            effectiveRemoteEtag,
            effectiveRemoteIsWeakEtag,
            effectiveRemoteMtime,
            localBuffer,
            localByteLength: localBuffer.byteLength,
            localReadPath,
            preReadStat,
            remoteBuffer,
            remoteByteLength: remoteBuffer.byteLength,
            resolvedLocalMtime
        },
        kind: "conflict"
    };
}

export async function prepareConflictLocalSnapshot(
    ctx: ConflictContext,
    params: ConflictRunParams
): Promise<ConflictLocalSnapshot> {
    const { local, normalizedPath, signal } = params;
    util.throwIfAborted(signal);
    const maxFileSizeBytes: number = resolveMaxFileSizeBytes(ctx.settings.maxFileSizeMB);
    const localReadPath: string = resolveLocalFsPath(normalizedPath, local);
    const preReadStat: Stat | null =
        typeof ctx.vault.adapter.stat === "function"
            ? ((await ctx.vault.adapter.stat(localReadPath)) ?? null)
            : null;
    util.throwIfAborted(signal);
    validatePreReadLocalFileStat(
        preReadStat,
        normalizedPath,
        maxFileSizeBytes,
        "Conflict resolution"
    );
    const rawLocalMtime: number =
        preReadStat !== null && Number.isFinite(preReadStat.mtime) && preReadStat.mtime > 0
            ? preReadStat.mtime
            : local.mtime;
    const localSize: number =
        preReadStat !== null
            ? preReadStat.size
            : Number.isFinite(local.size) && local.size > 0
              ? local.size
              : 0;
    return {
        localReadPath,
        localSize,
        preReadStat,
        resolvedLocalMtime: util.toSecondPrecision(rawLocalMtime)
    };
}

export async function readConflictBufferPair(
    ctx: ConflictContext,
    localReadPath: string,
    remoteDownloadPath: string,
    params: ConflictRunParams,
    preReadStat: Stat | null = null
): Promise<{ downloadedRemote: DownloadedFile; localBuffer: ArrayBuffer }> {
    const { fileIndex, local, normalizedPath, remote, signal, totalFiles } = params;
    const isLarge: boolean =
        isLargeBufferConflict(local, remote) ||
        (preReadStat !== null &&
            Number.isFinite(preReadStat.size) &&
            preReadStat.size > PARALLEL_DOWNLOAD_THRESHOLD_BYTES);
    if (isLarge) {
        const downloadedRemote: DownloadedFile = await downloadContent(
            ctx, remoteDownloadPath, normalizedPath, remote.size, fileIndex, totalFiles,
            remote.etag, signal, remote.isWeakEtag
        );
        util.throwIfAborted(signal);
        await verifyLocalBeforeLargeConflictRead(
            ctx,
            localReadPath,
            normalizedPath,
            preReadStat,
            signal
        );
        const localBuffer: ArrayBuffer = await ctx.vault.adapter.readBinary(localReadPath);
        util.throwIfAborted(signal);
        return { downloadedRemote, localBuffer };
    }
    return await readSmallConflictBufferPair(ctx, localReadPath, remoteDownloadPath, params);
}

export function requireConflictBuffer(
    buffer: ArrayBuffer | null,
    side: "local" | "remote",
    normalizedPath: string
): ArrayBuffer {
    if (buffer === null) {
        throw new Error(`Conflict resolution missing ${side} buffer: ${normalizedPath}`);
    }
    return buffer;
}

export function shouldUseSequentialKeepBoth(
    localSnapshot: ConflictLocalSnapshot,
    local: LocalItem,
    remote: RemoteItem
): boolean {
    const preReadStat: Stat | null = localSnapshot.preReadStat;
    const isLarge: boolean =
        isLargeBufferConflict(local, remote) ||
        (preReadStat !== null &&
            Number.isFinite(preReadStat.size) &&
            preReadStat.size > PARALLEL_DOWNLOAD_THRESHOLD_BYTES);
    if (!isLarge) {
        return false;
    }
    const effectiveRemoteSize: number =
        Number.isFinite(remote.size) && remote.size > 0 ? remote.size : 0;
    const hasKnownDifferentSizes: boolean =
        preReadStat !== null &&
        effectiveRemoteSize > 0 &&
        preReadStat.size !== effectiveRemoteSize;
    const exceedsByteCompareCap: boolean =
        Math.max(localSnapshot.localSize, effectiveRemoteSize) >
        util.MAX_FILE_SIZE_BYTES;
    return hasKnownDifferentSizes || exceedsByteCompareCap;
}

export async function uploadAndRecordConflictFile(
    ctx: ConflictContext,
    params: ConflictRunParams,
    targetPath: string,
    content: ArrayBuffer,
    uploadMtime: number,
    recordedLocalMtime: number,
    expectedEtag?: string
): Promise<void> {
    const remoteUploadPath: string = resolveRemotePathCasing(
        targetPath, params.remoteMap, params.remoteDirCasingByLower
    );
    const remoteSourcePath: string =
        util.normalizeVaultPath(params.remote.path) || params.normalizedPath;
    const normalizedExpectedEtag: string | undefined =
        targetPath === params.normalizedPath &&
        remoteUploadPath === remoteSourcePath &&
        expectedEtag !== undefined &&
        expectedEtag !== ""
            ? util.normalizeEtag(expectedEtag) || undefined
            : undefined;
    const uploaded: RemoteItem = await uploadContent(
        ctx,
        remoteUploadPath,
        content,
        uploadMtime,
        params.fileIndex,
        params.totalFiles,
        params.signal,
        normalizedExpectedEtag
    );
    const remoteFileId: string | undefined =
        util.normalizeRemoteFileId(uploaded.remoteFileId) ??
        (targetPath === params.normalizedPath
            ? util.normalizeRemoteFileId(params.remote.remoteFileId)
            : undefined);
    upsertConflictFileState(
        ctx, targetPath, util.normalizeEtag(uploaded.etag), params.now, recordedLocalMtime,
        util.toSecondPrecision(uploaded.mtime), content.byteLength, remoteFileId
    );
}

export function upsertConflictFileState(
    ctx: ConflictContext,
    path: string,
    etag: string,
    lastSyncTime: number,
    localMtime: number,
    remoteMtime: number,
    size: number,
    remoteFileId?: string
): void {
    const normalizedRemoteFileId: string | undefined = util.normalizeRemoteFileId(remoteFileId);
    ctx.stateStore.upsertRecord({
        etag,
        isDirectory: false,
        lastSyncTime,
        localMtime,
        path,
        ...(normalizedRemoteFileId !== undefined ? { remoteFileId: normalizedRemoteFileId } : {}),
        remoteMtime,
        size
    });
}

export function validateConflictMetadataSizes(
    normalizedPath: string,
    local: LocalItem,
    remote: RemoteItem
): void {
    if (Number.isFinite(local.size) && local.size > MAX_CHUNKED_FILE_SIZE_BYTES) {
        throw new Error(
            `Conflict resolution refused on oversized local file (${local.size} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${normalizedPath}`
        );
    }
    if (Number.isFinite(remote.size) && remote.size > MAX_CHUNKED_FILE_SIZE_BYTES) {
        throw new Error(
            `Conflict resolution refused on oversized remote file (${remote.size} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${normalizedPath}`
        );
    }
}

function hasRemoteChangedSinceSnapshot(
    currentRemote: RemoteItem | null,
    expectedRemoteEtag: string,
    expectedRemoteMtime: number,
    expectedRemoteSize: number,
    expectedRemoteIsWeakEtag: boolean
): boolean {
    if (currentRemote === null || currentRemote.isDirectory) {
        return true;
    }
    if (
        !Number.isFinite(currentRemote.size) ||
        currentRemote.size < 0 ||
        currentRemote.size !== expectedRemoteSize
    ) {
        return true;
    }
    const expectedEtag: string = util.normalizeEtag(expectedRemoteEtag);
    const currentEtag: string = util.normalizeEtag(currentRemote.etag);
    if (
        expectedEtag !== "" &&
        currentEtag !== "" &&
        currentEtag !== expectedEtag
    ) {
        return true;
    }
    const hasStrongEtagPair: boolean =
        expectedEtag !== "" &&
        currentEtag !== "" &&
        !expectedRemoteIsWeakEtag &&
        currentRemote.isWeakEtag !== true;
    if (!hasStrongEtagPair) {
        return (
            util.toSecondPrecision(currentRemote.mtime) !==
            util.toSecondPrecision(expectedRemoteMtime)
        );
    }
    return false;
}

async function readSmallConflictBufferPair(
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
    let localResult: PromiseSettledResult<ArrayBuffer> = { reason: undefined, status: "rejected" };
    let remoteResult: PromiseSettledResult<DownloadedFile> = { reason: undefined, status: "rejected" };
    try {
        const localReadPromise: Promise<ArrayBuffer> = ctx.vault.adapter
            .readBinary(localReadPath)
            .catch((err: unknown): never => {
                pairController.abort();
                throw err;
            });
        const remoteDownloadPromise: Promise<DownloadedFile> = downloadContent(
            ctx, remoteDownloadPath, normalizedPath, remote.size, fileIndex, totalFiles,
            remote.etag, pairController.signal, remote.isWeakEtag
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

async function verifyLocalBeforeLargeConflictRead(
    ctx: ConflictContext,
    localReadPath: string,
    normalizedPath: string,
    preReadStat: Stat | null,
    signal: AbortSignal | undefined
): Promise<void> {
    if (typeof ctx.vault.adapter.stat !== "function") {
        return;
    }
    const freshStat: Stat | null =
        (await ctx.vault.adapter.stat(localReadPath)) ?? null;
    util.throwIfAborted(signal);
    validatePreReadLocalFileStat(
        freshStat,
        normalizedPath,
        resolveMaxFileSizeBytes(ctx.settings.maxFileSizeMB),
        "Conflict resolution"
    );
    if (
        preReadStat !== null &&
        (freshStat === null ||
            freshStat.type !== "file" ||
            freshStat.size !== preReadStat.size ||
            util.toSecondPrecision(freshStat.mtime) !==
                util.toSecondPrecision(preReadStat.mtime))
    ) {
        throw new Error(
            `Conflict resolution aborted because local file changed on disk: ${normalizedPath}`
        );
    }
}
