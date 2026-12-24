import type { Stat } from "obsidian";
import { formatTransferProgress, redactSensitiveText } from "../log";
import { sanitizeSyncDirection } from "../settings_schema";
import {
    type CompiledIgnoreRule,
    type DownloadedFile,
    isSyncCancelledError,
    type LocalItem,
    type MassDeletionConfirmHandler,
    type MassDeletionSummary,
    type ProgressReporter,
    type RemoteItem,
    SyncCancelledError,
    type SyncDirection,
    type SyncResult,
    type VaultDavSettings
} from "../types";
import { util } from "../utilities";
import type { WebDavClient } from "../webdav/client";
import { resolveClientCapabilities } from "../webdav/targets/registry";
import { MAX_CHUNKED_FILE_SIZE_BYTES } from "../webdav/transfers";
import {
    assertWithinMaxFileSize,
    getChunkingThresholdBytes,
    isSignalAborted,
    PARALLEL_DOWNLOAD_THRESHOLD_BYTES,
    resolveLocalFsPath,
    resolveLocalWritePath,
    resolveMaxFileSizeBytes,
    resolveRemotePathCasing,
    resolveTransferConcurrency,
    statLocalPathSafe
} from "./engine_helpers";
import { type LocalFsContext, writeLocalFileAndResolveMtime } from "./local_fs";
import type { SyncStateStore } from "./state";

export interface TransferContext extends LocalFsContext {
    readonly client: WebDavClient;
    readonly createLocalDirectory: (
        path: string,
        fsPath?: string,
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>
    ) => Promise<void>;
    readonly progressReporter: ProgressReporter | null;
    readonly settings: VaultDavSettings;
    readonly stateStore: SyncStateStore;
    readonly transferConcurrency?: number;
    readonly transferGate?: TransferConcurrencyGate;
}

interface DownloadExecutionOutput {
    byteLength: number;
    effectiveEtag: string;
    resolvedLocalMtime: number;
    targetMtime: number;
}

interface DownloadExecutionPlan {
    readonly gatePermits: number;
    readonly isChunked: boolean;
    readonly maxFileSizeBytes: number;
}

interface GateWaiter {
    readonly permits: number;
    readonly resolve: () => void;
    settled: boolean;
}

interface UploadExecutionOutput {
    byteLength: number;
    localMtime: number;
    remoteItem: RemoteItem;
}

export class TransferConcurrencyGate {
    private availablePermits: number;
    private readonly maxPermits: number;
    private readonly waiters: GateWaiter[] = [];

    public constructor(maxPermits: number) {
        const safeMax: number =
            Number.isFinite(maxPermits) && maxPermits >= 1 ? Math.floor(maxPermits) : 1;
        this.maxPermits = safeMax;
        this.availablePermits = safeMax;
    }

    private acquire(requestedPermits: number, signal?: AbortSignal): Promise<number> {
        const permits: number = this.normalizePermits(requestedPermits);
        return new Promise<number>(
            (resolve: (value: number) => void, reject: (reason?: unknown) => void): void => {
                const waiter: GateWaiter = {
                    permits,
                    resolve: (): void => {
                        signal?.removeEventListener("abort", onAbort);
                        resolve(permits);
                    },
                    settled: false
                };
                const onAbort = (): void => {
                    if (waiter.settled) {
                        return;
                    }
                    waiter.settled = true;
                    const idx: number = this.waiters.indexOf(waiter);
                    if (idx !== -1) {
                        this.waiters.splice(idx, 1);
                    }
                    this.drain();
                    reject(new SyncCancelledError());
                };
                if (signal !== undefined) {
                    if (signal.aborted) {
                        waiter.settled = true;
                        reject(new SyncCancelledError());
                        return;
                    }
                    signal.addEventListener("abort", onAbort, { once: true });
                }
                this.waiters.push(waiter);
            }
        );
    }

    private drain(): void {
        while (this.waiters.length > 0) {
            const head: GateWaiter | undefined = this.waiters[0];
            if (head === undefined) {
                break;
            }
            if (head.settled) {
                this.waiters.shift();
                continue;
            }
            if (this.availablePermits < head.permits) {
                break;
            }
            this.waiters.shift();
            head.settled = true;
            this.availablePermits -= head.permits;
            head.resolve();
        }
    }

    private normalizePermits(requestedPermits: number): number {
        const safeRequested: number = Number.isFinite(requestedPermits)
            ? Math.floor(requestedPermits)
            : 1;
        return Math.min(this.maxPermits, Math.max(1, safeRequested));
    }

    private release(permits: number): void {
        this.availablePermits = Math.min(this.maxPermits, this.availablePermits + permits);
        this.drain();
    }

    public run<T>(
        permits: number,
        task: (waited: boolean) => Promise<T>,
        signal?: AbortSignal
    ): Promise<T> {
        let immediate: number | null = null;
        try {
            immediate = this.tryAcquireImmediate(permits, signal);
        } catch (err: unknown) {
            return Promise.reject(
                err instanceof Error ? err : new Error("Transfer concurrency gate failed")
            );
        }
        if (immediate !== null) {
            return this.runWithHeldPermits(immediate, false, task, signal);
        }
        return this.acquire(permits, signal).then((acquired: number): Promise<T> =>
            this.runWithHeldPermits(acquired, true, task, signal)
        );
    }

    private runWithHeldPermits<T>(
        held: number,
        waited: boolean,
        task: (waited: boolean) => Promise<T>,
        signal?: AbortSignal
    ): Promise<T> {
        let taskPromise: Promise<T>;
        try {
            util.throwIfAborted(signal);
            taskPromise = task(waited);
        } catch (err: unknown) {
            this.release(held);
            return Promise.reject(
                err instanceof Error ? err : new Error("Transfer task failed")
            );
        }
        taskPromise.then(
            (): void => {
                this.release(held);
            },
            (): void => {
                this.release(held);
            }
        );
        return taskPromise;
    }

    private tryAcquireImmediate(requestedPermits: number, signal?: AbortSignal): number | null {
        util.throwIfAborted(signal);
        const permits: number = this.normalizePermits(requestedPermits);
        if (this.waiters.length === 0 && this.availablePermits >= permits) {
            this.availablePermits -= permits;
            return permits;
        }
        return null;
    }
}

export function downloadContent(
    ctx: TransferContext,
    remoteDownloadPath: string,
    progressLabelPath: string,
    remoteSize: number,
    fileIndex: number,
    totalFiles: number,
    remoteEtag?: string,
    signal?: AbortSignal,
    remoteIsWeakEtag?: boolean
): Promise<DownloadedFile> {
    let plan: DownloadExecutionPlan;
    try {
        plan = prepareDownloadExecutionPlan(
            ctx,
            progressLabelPath,
            remoteSize,
            signal,
            remoteIsWeakEtag
        );
    } catch (err: unknown) {
        return Promise.reject(
            err instanceof Error ? err : new Error("Download preparation failed")
        );
    }
    return runWithTransferGate(
        ctx.transferGate,
        plan.gatePermits,
        (): Promise<DownloadedFile> =>
            downloadContentUnlocked(
                ctx,
                remoteDownloadPath,
                progressLabelPath,
                remoteSize,
                fileIndex,
                totalFiles,
                plan,
                remoteEtag,
                signal
            ),
        signal
    );
}

export async function enforceMassDeletionGuard(
    confirmMassDeletion: MassDeletionConfirmHandler | null,
    risk: MassDeletionSummary,
    result: SyncResult,
    signal?: AbortSignal
): Promise<"aborted" | "allow" | "cancelled"> {
    if (confirmMassDeletion === null) {
        const message: string = "Mass deletion aborted by safety guard.";
        result.aborted = true;
        result.errors.push(message);
        result.summary.errors += 1;
        result.events.push({ kind: "error", message });
        return "aborted";
    }
    let confirmed: boolean = false;
    try {
        confirmed = await confirmMassDeletion(risk, signal);
    } catch (err: unknown) {
        if (isSyncCancelledError(err) || isSignalAborted(signal)) {
            result.cancelled = true;
            return "cancelled";
        }
        const msg: string =
            "Mass deletion confirmation failed: " +
            redactSensitiveText(err instanceof Error ? err.message : String(err));
        result.aborted = true;
        result.errors.push(msg);
        result.summary.errors += 1;
        result.events.push({ kind: "error", message: msg });
        return "aborted";
    }
    if (isSignalAborted(signal)) {
        result.cancelled = true;
        return "cancelled";
    }
    if (confirmed !== true) {
        const message: string = "Mass deletion aborted by user.";
        result.aborted = true;
        result.events.push({ kind: "warning", message });
        result.summary.warnings += 1;
        return "aborted";
    }
    return "allow";
}

export async function executeDownload(
    ctx: TransferContext,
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
    const { item: remote, normalizedPath } = validateTransferTarget(
        ctx, path, "Download", remoteMap, signal, customMatchers
    );
    const remoteDownloadPath: string =
        remote !== undefined ? util.normalizeVaultPath(remote.path) || normalizedPath : normalizedPath;
    const remoteSize: number = remote !== undefined && Number.isFinite(remote.size) ? remote.size : 0;
    const downloadPlan: DownloadExecutionPlan = prepareDownloadExecutionPlan(
        ctx, normalizedPath, remoteSize, signal, remote?.isWeakEtag
    );
    const localWritePath: string = resolveLocalWritePath(normalizedPath, localMap, localDirFsPathByLower);
    if (
        localMap !== undefined &&
        localMap.get(normalizedPath) === undefined &&
        typeof ctx.vault.adapter.stat === "function"
    ) {
        const preDownloadStat: Stat | null = await statLocalPathSafe(ctx.vault.adapter, localWritePath);
        util.throwIfAborted(signal);
        assertNoUnexpectedLocalTargetOnDownload(preDownloadStat, normalizedPath);
    }

    const downloadAndWrite = async (): Promise<DownloadExecutionOutput> => {
        const downloaded: DownloadedFile = await downloadContentUnlocked(
            ctx, remoteDownloadPath, normalizedPath, remoteSize, fileIndex, totalFiles,
            downloadPlan, remote?.etag, signal
        );
        const content: ArrayBuffer = downloaded.content;
        const byteLength: number = content.byteLength;
        const parentDir: string = util.getParentPathNormalized(normalizedPath);
        if (parentDir !== "") {
            await ctx.createLocalDirectory(
                parentDir, util.getParentPathNormalized(localWritePath), signal, customMatchers
            );
            util.throwIfAborted(signal);
        }
        await assertLocalUnchangedBeforeDownloadWrite(
            ctx, normalizedPath, localWritePath, localMap, signal
        );
        const targetMtime: number =
            downloaded.mtime > 0 ? downloaded.mtime : util.toSecondPrecision(remote?.mtime ?? now);
        const effectiveEtag: string =
            downloaded.etag !== "" ? downloaded.etag : util.normalizeEtag(remote?.etag);
        const resolvedLocalMtime: number = await writeLocalFileAndResolveMtime(
            ctx, localWritePath, normalizedPath, content, targetMtime
        );
        return { byteLength, effectiveEtag, resolvedLocalMtime, targetMtime };
    };

    const { byteLength, effectiveEtag, resolvedLocalMtime, targetMtime } = await runWithTransferGate(
        ctx.transferGate, downloadPlan.gatePermits, downloadAndWrite, signal
    );
    upsertTransferStateRecord(
        ctx, normalizedPath, effectiveEtag, now, resolvedLocalMtime, targetMtime,
        byteLength, util.normalizeRemoteFileId(remote?.remoteFileId)
    );
    return byteLength;
}

export async function executeUpload(
    ctx: TransferContext,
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
    const { item: local, normalizedPath } = validateTransferTarget(
        ctx, path, "Upload", localMap, signal, customMatchers
    );
    const maxFileSizeBytes: number = resolveMaxFileSizeBytes(ctx.settings.maxFileSizeMB);
    if (local !== undefined) {
        assertUploadSizeWithinLimits(normalizedPath, local.size, maxFileSizeBytes);
    }
    const localReadPath: string = resolveLocalFsPath(normalizedPath, local);
    const remoteUploadPath: string = resolveRemotePathCasing(
        normalizedPath, remoteMap, remoteDirCasingByLower
    );
    let expectedSize: number = local !== undefined && Number.isFinite(local.size) ? local.size : 0;
    let preGateStat: Stat | null = null;
    if (ctx.transferGate !== undefined) {
        preGateStat = await statLocalPathSafe(ctx.vault.adapter, localReadPath);
        util.throwIfAborted(signal);
        validatePreReadLocalFileStat(preGateStat, normalizedPath, maxFileSizeBytes, "Upload");
        if (preGateStat !== null && Number.isFinite(preGateStat.size)) {
            expectedSize = preGateStat.size;
        }
    }

    const uploadPermits: number = resolveUploadGatePermits(
        expectedSize,
        ctx.settings,
        ctx.transferConcurrency
    );
    const readAndUpload = async (waited: boolean): Promise<UploadExecutionOutput> => {
        let preReadStat: Stat | null = preGateStat;
        if (ctx.transferGate === undefined || waited) {
            preReadStat = await statLocalPathSafe(ctx.vault.adapter, localReadPath);
            util.throwIfAborted(signal);
            validatePreReadLocalFileStat(preReadStat, normalizedPath, maxFileSizeBytes, "Upload");
        }
        const rawLocalMtime: number =
            preReadStat !== null && Number.isFinite(preReadStat.mtime) && preReadStat.mtime > 0
                ? preReadStat.mtime
                : (local?.mtime ?? now);
        const localMtime: number = util.toSecondPrecision(rawLocalMtime);
        const content: ArrayBuffer = await ctx.vault.adapter.readBinary(localReadPath);
        util.throwIfAborted(signal);
        assertUploadSizeWithinLimits(normalizedPath, content.byteLength, maxFileSizeBytes);
        const remoteItem: RemoteItem = await uploadContentUnlocked(
            ctx, remoteUploadPath, content, localMtime, fileIndex, totalFiles, signal
        );
        return { byteLength: content.byteLength, localMtime, remoteItem };
    };

    const { byteLength, localMtime, remoteItem } = await runWithTransferGate(
        ctx.transferGate, uploadPermits, readAndUpload, signal
    );
    const remoteFileId: string | undefined =
        util.normalizeRemoteFileId(remoteItem.remoteFileId) ??
        util.normalizeRemoteFileId(remoteMap?.get(normalizedPath)?.remoteFileId);
    upsertTransferStateRecord(
        ctx, normalizedPath, util.normalizeEtag(remoteItem.etag), now, localMtime,
        util.toSecondPrecision(remoteItem.mtime), byteLength, remoteFileId
    );
    return byteLength;
}

export async function uploadContent(
    ctx: TransferContext,
    normalizedPath: string,
    content: ArrayBuffer,
    localMtime: number,
    fileIndex: number,
    totalFiles: number,
    signal?: AbortSignal,
    expectedEtag?: string
): Promise<RemoteItem> {
    util.throwIfAborted(signal);
    assertUploadSizeWithinLimits(
        normalizedPath, content.byteLength, resolveMaxFileSizeBytes(ctx.settings.maxFileSizeMB)
    );
    return await runWithTransferGate(
        ctx.transferGate,
        resolveUploadGatePermits(
            content.byteLength,
            ctx.settings,
            ctx.transferConcurrency
        ),
        (): Promise<RemoteItem> =>
            uploadContentUnlocked(
                ctx, normalizedPath, content, localMtime, fileIndex, totalFiles, signal, expectedEtag
            ),
        signal
    );
}

export function validatePreReadLocalFileStat(
    preReadStat: Stat | null,
    normalizedPath: string,
    maxFileSizeBytes: number,
    operationLabel: "Conflict resolution" | "Upload"
): void {
    if (preReadStat === null) {
        return;
    }
    if (preReadStat.type === "folder") {
        throw new Error(`${operationLabel} refused on directory path: ${normalizedPath}`);
    }
    if (preReadStat.type !== "file") {
        throw new Error(`${operationLabel} refused on non-file path: ${normalizedPath}`);
    }
    if (!Number.isFinite(preReadStat.size) || preReadStat.size < 0) {
        throw new Error(
            `${operationLabel} refused on invalid file size metadata: ${normalizedPath}`
        );
    }
    assertWithinMaxFileSize(normalizedPath, preReadStat.size, maxFileSizeBytes);
    if (preReadStat.size > MAX_CHUNKED_FILE_SIZE_BYTES) {
        const sizeLabel: string =
            operationLabel === "Conflict resolution" ? "oversized local file" : "oversized file";
        throw new Error(
            `${operationLabel} refused on ${sizeLabel} (${preReadStat.size} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${normalizedPath}`
        );
    }
}

async function assertLocalUnchangedBeforeDownloadWrite(
    ctx: TransferContext,
    normalizedPath: string,
    localWritePath: string,
    localMap: ReadonlyMap<string, LocalItem> | undefined,
    signal?: AbortSignal
): Promise<void> {
    if (localMap === undefined || typeof ctx.vault.adapter.stat !== "function") {
        return;
    }
    const expectedLocal: LocalItem | undefined = localMap.get(normalizedPath);
    util.throwIfAborted(signal);
    const currentStat: Stat | null = await statLocalPathSafe(ctx.vault.adapter, localWritePath);
    util.throwIfAborted(signal);
    if (expectedLocal !== undefined) {
        if (
            expectedLocal.isDirectory ||
            isStatMismatched(currentStat, "file", expectedLocal.size, expectedLocal.mtime)
        ) {
            throw new Error(`Download aborted because local file changed on disk: ${normalizedPath}`);
        }
        return;
    }
    assertNoUnexpectedLocalTargetOnDownload(currentStat, normalizedPath);
}

function assertNoUnexpectedLocalTargetOnDownload(
    targetStat: Stat | null,
    normalizedPath: string
): void {
    if (targetStat === null) {
        return;
    }
    if (targetStat.type === "folder") {
        throw new Error(`Download refused on directory path: ${normalizedPath}`);
    }
    if (targetStat.type !== "file") {
        throw new Error(`Download refused on non-file path: ${normalizedPath}`);
    }
    throw new Error(`Download aborted because local file appeared on disk: ${normalizedPath}`);
}

function assertUploadSizeWithinLimits(
    labelPath: string,
    byteLength: number,
    maxFileSizeBytes: number
): void {
    assertWithinMaxFileSize(labelPath, byteLength, maxFileSizeBytes);
    if (Number.isFinite(byteLength) && byteLength > MAX_CHUNKED_FILE_SIZE_BYTES) {
        throw new Error(
            `Upload refused on oversized file (${byteLength} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${labelPath}`
        );
    }
}

async function downloadContentUnlocked(
    ctx: TransferContext,
    remoteDownloadPath: string,
    progressLabelPath: string,
    remoteSize: number,
    fileIndex: number,
    totalFiles: number,
    plan: DownloadExecutionPlan,
    remoteEtag?: string,
    signal?: AbortSignal
): Promise<DownloadedFile> {
    util.throwIfAborted(signal);
    let downloaded: DownloadedFile;
    if (plan.isChunked) {
        const chunkedBuffer: ArrayBuffer = await ctx.client.downloadFileChunked(
            remoteDownloadPath,
            remoteSize,
            (chunkIndex: number, totalChunks: number): void => {
                reportTransferProgress(
                    ctx, "Downloading", progressLabelPath, fileIndex, totalFiles,
                    signal, chunkIndex, totalChunks
                );
            },
            remoteEtag,
            signal
        );
        downloaded = { content: chunkedBuffer, etag: util.normalizeEtag(remoteEtag), mtime: 0 };
    } else {
        reportTransferProgress(ctx, "Downloading", progressLabelPath, fileIndex, totalFiles, signal);
        downloaded =
            typeof ctx.client.downloadFileWithMetadata === "function"
                ? await ctx.client.downloadFileWithMetadata(remoteDownloadPath, signal)
                : { content: await ctx.client.downloadFile(remoteDownloadPath, signal), etag: "", mtime: 0 };
    }
    util.throwIfAborted(signal);
    assertWithinMaxFileSize(progressLabelPath, downloaded.content.byteLength, plan.maxFileSizeBytes);
    if (downloaded.content.byteLength > MAX_CHUNKED_FILE_SIZE_BYTES) {
        throw new Error(
            `Download refused on oversized file (${downloaded.content.byteLength} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${progressLabelPath}`
        );
    }
    return downloaded;
}

function isStatMismatched(
    currentStat: Stat | null,
    expectedType: "file" | "folder",
    expectedSize: number,
    expectedMtime: number
): boolean {
    return (
        currentStat === null ||
        currentStat.type !== expectedType ||
        currentStat.size !== expectedSize ||
        util.toSecondPrecision(currentStat.mtime) !== util.toSecondPrecision(expectedMtime)
    );
}

function prepareDownloadExecutionPlan(
    ctx: TransferContext,
    progressLabelPath: string,
    remoteSize: number,
    signal?: AbortSignal,
    remoteIsWeakEtag?: boolean
): DownloadExecutionPlan {
    util.throwIfAborted(signal);
    const maxFileSizeBytes: number = resolveMaxFileSizeBytes(ctx.settings.maxFileSizeMB);
    assertWithinMaxFileSize(progressLabelPath, remoteSize, maxFileSizeBytes);
    if (Number.isFinite(remoteSize) && remoteSize > MAX_CHUNKED_FILE_SIZE_BYTES) {
        throw new Error(
            `Download refused on oversized file (${remoteSize} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${progressLabelPath}`
        );
    }
    const isWeakEtag: boolean = remoteIsWeakEtag === true;
    if (isWeakEtag && Number.isFinite(remoteSize) && remoteSize > util.MAX_FILE_SIZE_BYTES) {
        throw new Error(
            `Download refused: weak ETag prevents safe multi-range download above ${util.MAX_FILE_SIZE_BYTES} bytes (${remoteSize} bytes): ${progressLabelPath}`
        );
    }
    const isLargeDownload: boolean =
        Number.isFinite(remoteSize) && remoteSize > PARALLEL_DOWNLOAD_THRESHOLD_BYTES;
    const isChunked: boolean =
        !isWeakEtag && resolveClientCapabilities(ctx.client).supportsRangeDownload && isLargeDownload;
    const transferConcurrency: number = resolveTransferConcurrency(
        ctx.transferConcurrency ?? ctx.settings.maxConcurrency
    );
    return {
        gatePermits: isLargeDownload ? transferConcurrency : 1,
        isChunked,
        maxFileSizeBytes
    };
}

function reportTransferProgress(
    ctx: TransferContext,
    verb: "Downloading" | "Uploading",
    labelPath: string,
    fileIndex: number,
    totalFiles: number,
    signal?: AbortSignal,
    chunkIndex?: number,
    totalChunks?: number
): void {
    if (ctx.progressReporter !== null && !signal?.aborted) {
        ctx.progressReporter.reportProgress(
            formatTransferProgress(verb, labelPath, fileIndex, totalFiles, chunkIndex, totalChunks)
        );
    }
}

function resolveUploadGatePermits(
    byteLength: number,
    settings: Pick<VaultDavSettings, "chunkingThresholdMB" | "maxConcurrency">,
    transferConcurrency?: number
): number {
    const serializationThreshold: number = Math.min(
        getChunkingThresholdBytes(settings),
        PARALLEL_DOWNLOAD_THRESHOLD_BYTES
    );
    return Number.isFinite(byteLength) && byteLength > serializationThreshold
        ? resolveTransferConcurrency(
              transferConcurrency ?? settings.maxConcurrency
          )
        : 1;
}

function runWithTransferGate<T>(
    gate: TransferConcurrencyGate | undefined,
    permits: number,
    task: (waited: boolean) => Promise<T>,
    signal?: AbortSignal
): Promise<T> {
    return gate === undefined ? task(false) : gate.run(permits, task, signal);
}

async function uploadContentUnlocked(
    ctx: TransferContext,
    normalizedPath: string,
    content: ArrayBuffer,
    localMtime: number,
    fileIndex: number,
    totalFiles: number,
    signal?: AbortSignal,
    expectedEtag?: string
): Promise<RemoteItem> {
    util.throwIfAborted(signal);
    assertUploadSizeWithinLimits(
        normalizedPath, content.byteLength, resolveMaxFileSizeBytes(ctx.settings.maxFileSizeMB)
    );
    const canUseChunkedUpload: boolean =
        resolveClientCapabilities(ctx.client).chunkedUpload !== "none";
    if (canUseChunkedUpload && content.byteLength > getChunkingThresholdBytes(ctx.settings)) {
        return await ctx.client.uploadFileChunked(
            normalizedPath,
            content,
            localMtime,
            (chunkIndex: number, totalChunks: number): void => {
                reportTransferProgress(
                    ctx, "Uploading", normalizedPath, fileIndex, totalFiles,
                    signal, chunkIndex, totalChunks
                );
            },
            signal
        );
    }
    reportTransferProgress(ctx, "Uploading", normalizedPath, fileIndex, totalFiles, signal);
    if (expectedEtag !== undefined && expectedEtag !== "") {
        return await ctx.client.uploadFile(
            normalizedPath, content, localMtime, signal, expectedEtag
        );
    }
    return await ctx.client.uploadFile(normalizedPath, content, localMtime, signal);
}

function upsertTransferStateRecord(
    ctx: TransferContext,
    path: string,
    etag: string,
    lastSyncTime: number,
    localMtime: number,
    remoteMtime: number,
    size: number,
    remoteFileId?: string
): void {
    ctx.stateStore.upsertRecord({
        etag,
        isDirectory: false,
        lastSyncTime,
        localMtime,
        path,
        ...(remoteFileId !== undefined ? { remoteFileId } : {}),
        remoteMtime,
        size
    });
}

function validateTransferTarget<T extends { readonly isDirectory: boolean }>(
    ctx: TransferContext,
    rawPath: string,
    operation: "Download" | "Upload",
    itemMap: ReadonlyMap<string, T>,
    signal?: AbortSignal,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
): { item: T | undefined; normalizedPath: string } {
    const normalizedPath: string = util.normalizeVaultPath(rawPath);
    if (
        normalizedPath === "" ||
        util.isExcludedNormalizedPath(
            normalizedPath, ctx.configDirLower, customMatchers, ctx.configSyncOptions
        )
    ) {
        throw new Error(`${operation} refused on invalid or excluded path: ${rawPath}`);
    }
    if (util.isConfigDirProtectedRootPath(normalizedPath, ctx.configDirLower, ctx.configSyncOptions)) {
        throw new Error(`${operation} refused on protected configuration directory: ${normalizedPath}`);
    }
    const disallowedDirection: SyncDirection =
        operation === "Download" ? "upload_only" : "download_only";
    if (sanitizeSyncDirection(ctx.settings.syncDirection) === disallowedDirection) {
        const modeLabel: string = operation === "Download" ? "upload-only" : "download-only";
        throw new Error(`${operation} refused in ${modeLabel} mode: ${normalizedPath}`);
    }
    const item: T | undefined = itemMap.get(normalizedPath);
    if (item?.isDirectory === true) {
        throw new Error(`${operation} refused on directory path: ${normalizedPath}`);
    }
    util.throwIfAborted(signal);
    return { item, normalizedPath };
}
