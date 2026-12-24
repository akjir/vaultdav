import { log, redactSensitiveText } from "../log";
import {
    type CompiledIgnoreRule,
    type ConfigSyncOptions,
    type ConflictOutcome,
    isSyncCancelledError,
    type LocalItem,
    type MassDeletionConfirmHandler,
    type RemoteItem,
    type SkippedPathWarningTracker,
    type SyncAction,
    SyncCancelledError,
    type SyncLogEvent,
    type SyncResult,
    type SyncStateRecord,
    type VaultDavSettings
} from "../types";
import { util } from "../utilities";
import type { WebDavClient } from "../webdav/client";
import {
    addProtectedAncestors,
    addTaintedDirectoryChain,
    appendOversizedSummaryWarning,
    isOversizedFileSkipError,
    isSignalAborted,
    recordConflictOutcome,
    recordOversizedFileWarning,
    resolveTransferConcurrency,
    STATE_CHECKPOINT_INTERVAL,
    type SyncTransferExecutors
} from "./engine_helpers";
import type { RenamedLocalFileResult } from "./local_fs";
import type { SyncStateStore } from "./state";
import { addSafeNonNegativeInt } from "./storage";

export interface PlanExecutionIndexes {
    existingPaths: Set<string>;
    existingPathsLower: Set<string>;
    localDirFsPathByLower: Map<string, string>;
    localLowerMap: Map<string, LocalItem>;
    localMap: Map<string, LocalItem>;
    planReservedConflictPaths: Set<string>;
    remoteDirCasingByLower: Map<string, string>;
    remoteMap: Map<string, RemoteItem>;
}

export interface PlanExecutorRuntime extends SyncTransferExecutors {
    readonly client: WebDavClient;
    readonly configDir: string;
    readonly configDirLower: string;
    readonly configSyncOptions?: Readonly<ConfigSyncOptions>;
    readonly confirmMassDeletion: MassDeletionConfirmHandler | null;
    readonly createLocalDirectory: (
        path: string,
        fsPath?: string,
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>
    ) => Promise<void>;
    readonly deleteLocalItem: (
        path: string,
        isDirectory: boolean,
        fsPath?: string,
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
        expectedLocalSize?: number,
        expectedLocalMtime?: number
    ) => Promise<void>;
    readonly renameLocalFile: (
        oldPath: string,
        newPath: string,
        oldLocalItem?: LocalItem,
        expectedLocalSize?: number,
        expectedLocalMtime?: number,
        localMap?: ReadonlyMap<string, LocalItem>,
        localDirFsPathByLower?: ReadonlyMap<string, string>,
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>
    ) => Promise<RenamedLocalFileResult>;
    readonly settings: VaultDavSettings;
    readonly stateStore: SyncStateStore;
    readonly transferConcurrency?: number;
}

export function assertPhasePathAllowed(
    rawPath: string,
    normalizedPath: string,
    runtime: PlanExecutorRuntime,
    customMatchers: ReadonlyArray<CompiledIgnoreRule> | undefined,
    operationLabel: string,
    checkProtectedConfigRoot: boolean
): void {
    if (
        normalizedPath === "" ||
        util.isExcludedNormalizedPath(
            normalizedPath,
            runtime.configDirLower,
            customMatchers,
            runtime.configSyncOptions
        )
    ) {
        throw new Error(
            `${operationLabel} refused on invalid or excluded path: ${rawPath}`
        );
    }
    if (
        checkProtectedConfigRoot &&
        util.isConfigDirProtectedRootPath(
            normalizedPath,
            runtime.configDirLower,
            runtime.configSyncOptions
        )
    ) {
        throw new Error(
            `${operationLabel} refused on protected configuration directory: ${normalizedPath}`
        );
    }
}

export function createStateCheckpointTracker(
    saveStateCheckpoint: () => Promise<void>
): () => Promise<void> {
    let completedCount: number = 0;
    let savedAtCompletedCount: number = 0;

    return async (): Promise<void> => {
        completedCount += 1;
        if (completedCount - savedAtCompletedCount < STATE_CHECKPOINT_INTERVAL) {
            return;
        }
        savedAtCompletedCount = completedCount;
        try {
            await saveStateCheckpoint();
        } catch (saveErr: unknown) {
            const safeMsg: string = redactSensitiveText(
                saveErr instanceof Error ? saveErr.message : String(saveErr)
            );
            log.warn(`Sync state checkpoint save failed: ${safeMsg}`);
            savedAtCompletedCount = completedCount - STATE_CHECKPOINT_INTERVAL;
        }
    };
}

export async function executeLocalRenamePhase(
    runtime: PlanExecutorRuntime,
    localRenames: ReadonlyArray<SyncAction>,
    transfers: ReadonlyArray<SyncAction>,
    indexes: PlanExecutionIndexes,
    protectedDeleteDirsLower: Set<string>,
    taintedDirsLower: Set<string>,
    result: SyncResult,
    now: number,
    saveStateCheckpoint: () => Promise<void>,
    initialCancelled: boolean,
    signal?: AbortSignal,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
    failedLocalRenameDestsLower?: Set<string>
): Promise<boolean> {
    if (initialCancelled || isSignalAborted(signal)) {
        return true;
    }
    if (localRenames.length === 0) {
        return false;
    }

    const followUpDownloadPathsLower: Set<string> =
        collectFollowUpDownloadPaths(transfers);
    const maybeCheckpointState: () => Promise<void> =
        createStateCheckpointTracker(saveStateCheckpoint);

    for (const action of localRenames) {
        if (isSignalAborted(signal)) {
            return true;
        }
        const normOld: string =
            typeof action.oldPath === "string"
                ? util.normalizeVaultPath(action.oldPath)
                : "";
        const normNew: string = util.normalizeVaultPath(action.path);
        try {
            util.throwIfAborted(signal);
            assertLocalRenamePathsAllowed(
                action,
                normOld,
                normNew,
                runtime,
                customMatchers
            );
            const remote: RemoteItem | undefined =
                indexes.remoteMap.get(normNew);
            if (remote === undefined || remote.isDirectory) {
                throw new Error(
                    `Local rename refused because remote destination metadata is missing: ${normNew}`
                );
            }
            const oldState: SyncStateRecord | undefined =
                runtime.stateStore.getRecord(normOld);
            const oldLocal: LocalItem | undefined =
                indexes.localMap.get(normOld);
            const renamed: RenamedLocalFileResult =
                await runtime.renameLocalFile(
                    normOld,
                    normNew,
                    oldLocal,
                    oldState?.size ?? oldLocal?.size,
                    oldState?.localMtime ?? oldLocal?.mtime,
                    indexes.localMap,
                    indexes.localDirFsPathByLower,
                    signal,
                    customMatchers
                );
            commitLocalRenameSuccess(
                runtime,
                indexes,
                normOld,
                normNew,
                oldState,
                oldLocal,
                remote,
                renamed,
                followUpDownloadPathsLower.has(normNew.toLowerCase()),
                now,
                result
            );
            await maybeCheckpointState();
        } catch (err: unknown) {
            taintLocalRenameFailure(
                action,
                normOld,
                normNew,
                protectedDeleteDirsLower,
                taintedDirsLower,
                failedLocalRenameDestsLower
            );
            if (isSyncCancelledError(err) || isSignalAborted(signal)) {
                return true;
            }
            recordPlanError(
                "Local rename failed",
                action.path,
                normNew || action.path,
                false,
                err,
                result
            );
        }
    }

    if (isSignalAborted(signal)) {
        return true;
    }
    await saveStateCheckpoint();
    return false;
}

export async function executeTransferPhase(
    runtime: PlanExecutorRuntime,
    transfers: ReadonlyArray<SyncAction>,
    indexes: PlanExecutionIndexes,
    taintedDirsLower: Set<string>,
    result: SyncResult,
    now: number,
    saveStateCheckpoint: () => Promise<void>,
    initialCancelled: boolean,
    signal?: AbortSignal,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
    failedLocalRenameDestsLower?: ReadonlySet<string>
): Promise<boolean> {
    if (initialCancelled || isSignalAborted(signal)) {
        return true;
    }
    if (transfers.length === 0) {
        return false;
    }
    const totalFiles: number = transfers.length;
    const transferOversizedTracker: SkippedPathWarningTracker =
        util.createSkippedPathWarningTracker();
    const maybeCheckpointState: () => Promise<void> =
        createStateCheckpointTracker(saveStateCheckpoint);

    const tasks: Array<() => Promise<void>> = transfers.map(
        (action: SyncAction, index: number) => (): Promise<void> =>
            executeSingleTransferAction(
                runtime,
                action,
                index + 1,
                totalFiles,
                indexes,
                taintedDirsLower,
                transferOversizedTracker,
                result,
                now,
                maybeCheckpointState,
                signal,
                customMatchers,
                failedLocalRenameDestsLower
            )
    );

    const cancelled: boolean = await runConcurrentPhase(
        tasks,
        signal,
        runtime.transferConcurrency ?? runtime.settings.maxConcurrency
    );
    if (
        appendOversizedSummaryWarning(transferOversizedTracker, result.events)
    ) {
        result.summary.warnings += 1;
    }
    if (cancelled || isSignalAborted(signal)) {
        return true;
    }
    await saveStateCheckpoint();
    return false;
}

export function recordPlanError(
    label: string,
    rawActionPath: string,
    eventPath: string,
    isDirectory: boolean,
    err: unknown,
    result: SyncResult
): void {
    const msg: string = err instanceof Error ? err.message : String(err);
    const safeMsg: string = redactSensitiveText(msg);
    log.error(`${label} for ${rawActionPath}: ${safeMsg}`);
    result.errors.push(`${rawActionPath}: ${safeMsg}`);
    result.summary.errors += 1;
    result.events.push({
        isDirectory,
        kind: "error",
        message: safeMsg,
        path: eventPath
    });
}

export async function runConcurrentPhase(
    tasks: ReadonlyArray<() => Promise<void>>,
    signal?: AbortSignal,
    concurrency?: number
): Promise<boolean> {
    try {
        await util.runConcurrent(
            tasks,
            resolveTransferConcurrency(concurrency),
            signal
        );
        return false;
    } catch (err: unknown) {
        if (isSyncCancelledError(err) || isSignalAborted(signal)) {
            return true;
        }
        throw err;
    }
}

function assertLocalRenamePathsAllowed(
    action: SyncAction,
    normOld: string,
    normNew: string,
    runtime: PlanExecutorRuntime,
    customMatchers: ReadonlyArray<CompiledIgnoreRule> | undefined
): void {
    if (
        normOld === "" ||
        normNew === "" ||
        util.isExcludedNormalizedPath(
            normOld,
            runtime.configDirLower,
            customMatchers,
            runtime.configSyncOptions
        ) ||
        util.isExcludedNormalizedPath(
            normNew,
            runtime.configDirLower,
            customMatchers,
            runtime.configSyncOptions
        ) ||
        normOld.toLowerCase() === normNew.toLowerCase()
    ) {
        throw new Error(
            `Local rename refused on invalid or excluded path: ${action.oldPath ?? ""} -> ${action.path}`
        );
    }
    if (
        util.isConfigDirProtectedRootPath(
            normOld,
            runtime.configDirLower,
            runtime.configSyncOptions
        ) ||
        util.isConfigDirProtectedRootPath(
            normNew,
            runtime.configDirLower,
            runtime.configSyncOptions
        )
    ) {
        throw new Error(
            `Local rename refused on protected configuration directory: ${normOld} -> ${normNew}`
        );
    }
}

function collectFollowUpDownloadPaths(
    transfers: ReadonlyArray<SyncAction>
): Set<string> {
    const downloadPathsLower: Set<string> = new Set<string>();
    for (const action of transfers) {
        if (action.type !== "download") {
            continue;
        }
        const normalized: string = util.normalizeVaultPath(action.path);
        if (normalized !== "") {
            downloadPathsLower.add(normalized.toLowerCase());
        }
    }
    return downloadPathsLower;
}

function commitLocalRenameSuccess(
    runtime: PlanExecutorRuntime,
    indexes: PlanExecutionIndexes,
    normOld: string,
    normNew: string,
    oldState: SyncStateRecord | undefined,
    oldLocal: LocalItem | undefined,
    remote: RemoteItem,
    renamed: RenamedLocalFileResult,
    hasFollowUpDownload: boolean,
    now: number,
    result: SyncResult
): void {
    runtime.stateStore.removeRecord(normOld);
    const resolvedRemoteFileId: string | undefined =
        util.normalizeRemoteFileId(remote.remoteFileId) ??
        oldState?.remoteFileId;
    if (hasFollowUpDownload) {
        if (oldState !== undefined) {
            runtime.stateStore.upsertRecord({
                etag: oldState.etag,
                isDirectory: false,
                lastSyncTime: now,
                localMtime: renamed.localMtime,
                path: normNew,
                ...(resolvedRemoteFileId !== undefined
                    ? { remoteFileId: resolvedRemoteFileId }
                    : {}),
                remoteMtime: oldState.remoteMtime,
                size: oldState.size
            });
        }
    } else {
        runtime.stateStore.upsertRecord({
            etag: util.normalizeEtag(remote.etag),
            isDirectory: false,
            lastSyncTime: now,
            localMtime: renamed.localMtime,
            path: normNew,
            ...(resolvedRemoteFileId !== undefined
                ? { remoteFileId: resolvedRemoteFileId }
                : {}),
            remoteMtime: util.toSecondPrecision(remote.mtime),
            size: remote.size
        });
    }

    indexes.localMap.delete(normOld);
    if (oldLocal !== undefined) {
        const oldLocalNorm: string = util.normalizeVaultPath(oldLocal.path);
        if (oldLocalNorm !== "" && oldLocalNorm !== normOld) {
            indexes.localMap.delete(oldLocalNorm);
        }
    }
    indexes.localLowerMap.delete(normOld.toLowerCase());
    const movedSize: number = oldState?.size ?? oldLocal?.size ?? remote.size;
    const movedLocalItem: LocalItem = {
        ctime: oldLocal?.ctime ?? renamed.localMtime,
        ...(renamed.fsPath !== normNew ? { fsPath: renamed.fsPath } : {}),
        isDirectory: false,
        mtime: renamed.localMtime,
        path: normNew,
        size: movedSize
    };
    indexes.localMap.set(normNew, movedLocalItem);
    indexes.localLowerMap.set(normNew.toLowerCase(), movedLocalItem);
    indexes.existingPaths.add(normNew);
    indexes.existingPathsLower.add(normNew.toLowerCase());

    result.renamedLocal = (result.renamedLocal ?? 0) + 1;
    result.summary.renamedLocal += 1;
    result.events.push({
        isDirectory: false,
        kind: "rename_local",
        oldPath: normOld,
        path: normNew,
        size: oldState?.size ?? remote.size
    });
}

async function executeSingleTransferAction(
    runtime: PlanExecutorRuntime,
    action: SyncAction,
    fileIndex: number,
    totalFiles: number,
    indexes: PlanExecutionIndexes,
    taintedDirsLower: Set<string>,
    transferOversizedTracker: SkippedPathWarningTracker,
    result: SyncResult,
    now: number,
    maybeCheckpointState: () => Promise<void>,
    signal?: AbortSignal,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
    failedLocalRenameDestsLower?: ReadonlySet<string>
): Promise<void> {
    const normalizedTransferPath: string =
        util.normalizeVaultPath(action.path) || action.path;
    try {
        util.throwIfAborted(signal);
        if (action.type === "upload") {
            const uploadedSize: number = await runtime.executeUpload(
                action.path,
                indexes.localMap,
                now,
                fileIndex,
                totalFiles,
                indexes.remoteMap,
                indexes.remoteDirCasingByLower,
                signal,
                customMatchers
            );
            addTaintedDirectoryChain(
                taintedDirsLower,
                normalizedTransferPath,
                false
            );
            result.uploaded += 1;
            result.summary.uploaded += 1;
            result.summary.bytesUploaded = addSafeNonNegativeInt(
                result.summary.bytesUploaded,
                uploadedSize
            );
            result.events.push({
                isDirectory: false,
                kind: "upload",
                path: normalizedTransferPath,
                size: uploadedSize
            });
            await maybeCheckpointState();
        } else if (action.type === "download") {
            if (
                failedLocalRenameDestsLower?.has(
                    normalizedTransferPath.toLowerCase()
                ) === true
            ) {
                addTaintedDirectoryChain(
                    taintedDirsLower,
                    normalizedTransferPath,
                    false
                );
                return;
            }
            const downloadedSize: number = await runtime.executeDownload(
                action.path,
                indexes.remoteMap,
                now,
                fileIndex,
                totalFiles,
                indexes.localMap,
                indexes.localDirFsPathByLower,
                signal,
                customMatchers
            );
            result.downloaded += 1;
            result.summary.downloaded += 1;
            result.summary.bytesDownloaded = addSafeNonNegativeInt(
                result.summary.bytesDownloaded,
                downloadedSize
            );
            result.events.push({
                isDirectory: false,
                kind: "download",
                path: normalizedTransferPath,
                size: downloadedSize
            });
            await maybeCheckpointState();
        } else if (action.type === "conflict") {
            const outcome: ConflictOutcome | null =
                await runtime.executeConflict(
                    action,
                    indexes.localMap,
                    indexes.remoteMap,
                    indexes.existingPaths,
                    now,
                    fileIndex,
                    totalFiles,
                    indexes.remoteDirCasingByLower,
                    indexes.localDirFsPathByLower,
                    indexes.existingPathsLower,
                    signal,
                    customMatchers,
                    indexes.planReservedConflictPaths,
                    (warning: SyncLogEvent): void => {
                        result.events.push(warning);
                        result.summary.warnings += 1;
                    }
                );
            if (outcome !== null) {
                recordConflictOutcome(
                    outcome,
                    normalizedTransferPath,
                    result,
                    taintedDirsLower
                );
                await maybeCheckpointState();
            } else {
                addTaintedDirectoryChain(
                    taintedDirsLower,
                    normalizedTransferPath,
                    false
                );
            }
        } else {
            throw new Error(`Unexpected transfer action type: ${action.type}`);
        }
    } catch (err: unknown) {
        addTaintedDirectoryChain(
            taintedDirsLower,
            normalizedTransferPath,
            false
        );
        if (isSyncCancelledError(err) || isSignalAborted(signal)) {
            throw isSyncCancelledError(err) ? err : new SyncCancelledError();
        }
        if (isOversizedFileSkipError(err)) {
            runtime.stateStore.removeRecord(normalizedTransferPath);
            if (
                recordOversizedFileWarning(
                    normalizedTransferPath,
                    err.fileSize,
                    transferOversizedTracker,
                    result.events
                )
            ) {
                result.summary.warnings += 1;
            }
            await maybeCheckpointState();
            return;
        }
        recordPlanError(
            "Transfer failed",
            action.path,
            normalizedTransferPath,
            false,
            err,
            result
        );
    }
}

function taintLocalRenameFailure(
    action: SyncAction,
    normOld: string,
    normNew: string,
    protectedDeleteDirsLower: Set<string>,
    taintedDirsLower: Set<string>,
    failedLocalRenameDestsLower?: Set<string>
): void {
    if (normOld !== "") {
        addProtectedAncestors(protectedDeleteDirsLower, normOld);
        addTaintedDirectoryChain(taintedDirsLower, normOld, false);
    } else if (typeof action.oldPath === "string" && action.oldPath !== "") {
        addTaintedDirectoryChain(taintedDirsLower, action.oldPath, false);
    }
    if (normNew !== "") {
        failedLocalRenameDestsLower?.add(normNew.toLowerCase());
    }
    addTaintedDirectoryChain(taintedDirsLower, normNew || action.path, false);
}
