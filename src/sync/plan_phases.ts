import { log, redactSensitiveText } from "../log";
import {
    type CompiledIgnoreRule,
    type ConflictOutcome,
    isSyncCancelledError,
    type LocalItem,
    type MassDeletionConfirmHandler,
    type RemoteItem,
    type SkippedPathWarningTracker,
    type SyncAction,
    type SyncLogEvent,
    type SyncResult,
    type VaultDavSettings
} from "../types";
import { util } from "../utilities";
import type { WebDavClient } from "../webdav/client";
import {
    addProtectedAncestors,
    addSafeNonNegativeInt,
    addTaintedDirectoryChain,
    appendOversizedSummaryWarning,
    isOversizedFileSkipError,
    isSignalAborted,
    recordConflictOutcome,
    recordOversizedFileWarning,
    resolveLocalWritePath,
    resolveRemotePathCasing,
    STATE_CHECKPOINT_INTERVAL,
    TRANSFER_CONCURRENCY
} from "./engine_helpers";
import type { SyncStateStore } from "./state";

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

export interface PlanExecutorRuntime {
    readonly client: WebDavClient;
    readonly configDir: string;
    readonly configDirLower: string;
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
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>
    ) => Promise<void>;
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
    readonly settings: VaultDavSettings;
    readonly stateStore: SyncStateStore;
}

export async function executeDirCreationPhase(
    runtime: PlanExecutorRuntime,
    dirCreationsByDepth: ReadonlyMap<number, SyncAction[]>,
    indexes: PlanExecutionIndexes,
    taintedDirsLower: Set<string>,
    result: SyncResult,
    now: number,
    saveStateCheckpoint: () => Promise<void>,
    initialCancelled: boolean,
    signal?: AbortSignal,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
): Promise<boolean> {
    let cancelled: boolean = initialCancelled;
    const dirDepthLevels: number[] = Array.from(
        dirCreationsByDepth.keys()
    ).sort((a: number, b: number): number => a - b);

    for (const level of dirDepthLevels) {
        if (cancelled || isSignalAborted(signal)) {
            return true;
        }
        const levelActions: SyncAction[] = dirCreationsByDepth.get(level) ?? [];
        const tasks: Array<() => Promise<void>> = levelActions.map(
            (action: SyncAction) => async (): Promise<void> => {
                try {
                    util.throwIfAborted(signal);
                    const normalizedDir: string = util.normalizeVaultPath(
                        action.path
                    );
                    if (
                        normalizedDir === "" ||
                        util.isExcludedNormalizedPath(
                            normalizedDir,
                            runtime.configDirLower,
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
                            indexes.localMap,
                            indexes.localDirFsPathByLower
                        );
                        await runtime.createLocalDirectory(
                            normalizedDir,
                            localDirWritePath,
                            signal,
                            customMatchers
                        );
                        const lowerDir: string = normalizedDir.toLowerCase();
                        if (!indexes.localDirFsPathByLower.has(lowerDir)) {
                            indexes.localDirFsPathByLower.set(
                                lowerDir,
                                localDirWritePath
                            );
                        }
                        result.summary.dirsCreatedLocal += 1;
                        result.events.push({
                            isDirectory: true,
                            kind: "create_local_dir",
                            path: normalizedDir
                        });
                    } else {
                        const remoteDirPath: string = resolveRemotePathCasing(
                            normalizedDir,
                            indexes.remoteMap,
                            indexes.remoteDirCasingByLower
                        );
                        await runtime.client.createDirectory(
                            remoteDirPath,
                            signal
                        );
                        addTaintedDirectoryChain(
                            taintedDirsLower,
                            normalizedDir,
                            true
                        );
                        result.summary.dirsCreatedRemote += 1;
                        result.events.push({
                            isDirectory: true,
                            kind: "create_remote_dir",
                            path: normalizedDir
                        });
                    }
                    runtime.stateStore.upsertRecord({
                        etag: "",
                        isDirectory: true,
                        lastSyncTime: now,
                        localMtime: util.toSecondPrecision(now),
                        path: normalizedDir,
                        remoteMtime: util.toSecondPrecision(now),
                        size: 0
                    });
                } catch (err: unknown) {
                    addTaintedDirectoryChain(
                        taintedDirsLower,
                        action.path,
                        true
                    );
                    if (isSyncCancelledError(err)) {
                        throw err;
                    }
                    recordPlanError(
                        "Directory creation failed",
                        action.path,
                        util.normalizeVaultPath(action.path) || action.path,
                        true,
                        err,
                        result
                    );
                }
            }
        );
        cancelled = await runConcurrentPhase(tasks, signal);
        if (cancelled || isSignalAborted(signal)) {
            return true;
        }
        await saveStateCheckpoint();
    }
    return cancelled;
}

export async function executeDirDeletionPhase(
    runtime: PlanExecutorRuntime,
    dirDeletionsByDepth: ReadonlyMap<number, SyncAction[]>,
    indexes: PlanExecutionIndexes,
    protectedDeleteDirsLower: Set<string>,
    taintedDirsLower: Set<string>,
    deletedRemotePathsLower: Set<string>,
    result: SyncResult,
    saveStateCheckpoint: () => Promise<void>,
    initialCancelled: boolean,
    signal?: AbortSignal,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
): Promise<boolean> {
    let cancelled: boolean = initialCancelled;
    const deleteDepthLevels: number[] = Array.from(
        dirDeletionsByDepth.keys()
    ).sort((a: number, b: number): number => b - a);

    for (const level of deleteDepthLevels) {
        if (cancelled || isSignalAborted(signal)) {
            return true;
        }
        const levelActions: SyncAction[] = dirDeletionsByDepth.get(level) ?? [];
        const tasks: Array<() => Promise<void>> = levelActions.map(
            (action: SyncAction) => async (): Promise<void> => {
                const normalizedDir: string = util.normalizeVaultPath(
                    action.path
                );
                try {
                    util.throwIfAborted(signal);
                    if (
                        normalizedDir === "" ||
                        util.isExcludedNormalizedPath(
                            normalizedDir,
                            runtime.configDirLower,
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
                        await runtime.deleteLocalItem(
                            normalizedDir,
                            true,
                            indexes.localMap.get(normalizedDir)?.fsPath,
                            signal,
                            customMatchers
                        );
                        result.summary.deletedLocalDirs += 1;
                        result.events.push({
                            isDirectory: true,
                            kind: "delete_local",
                            path: normalizedDir
                        });
                    } else {
                        const remoteDeleteDir: string = resolveRemotePathCasing(
                            normalizedDir,
                            indexes.remoteMap,
                            indexes.remoteDirCasingByLower
                        );
                        await runtime.client.deleteItem(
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
                        result.summary.deletedRemoteDirs += 1;
                        result.events.push({
                            isDirectory: true,
                            kind: "delete_remote",
                            path: normalizedDir
                        });
                    }
                    runtime.stateStore.removeRecord(normalizedDir);
                } catch (err: unknown) {
                    if (normalizedDir !== "") {
                        addProtectedAncestors(
                            protectedDeleteDirsLower,
                            normalizedDir
                        );
                    }
                    addTaintedDirectoryChain(
                        taintedDirsLower,
                        normalizedDir || action.path,
                        true
                    );
                    if (isSyncCancelledError(err)) {
                        throw err;
                    }
                    recordPlanError(
                        "Directory deletion failed",
                        action.path,
                        normalizedDir || action.path,
                        true,
                        err,
                        result
                    );
                }
            }
        );
        cancelled = await runConcurrentPhase(tasks, signal);
        if (cancelled || isSignalAborted(signal)) {
            return true;
        }
        await saveStateCheckpoint();
    }
    return cancelled;
}

export async function executeFileDeletionPhase(
    runtime: PlanExecutorRuntime,
    fileDeletions: ReadonlyArray<SyncAction>,
    indexes: PlanExecutionIndexes,
    protectedDeleteDirsLower: Set<string>,
    taintedDirsLower: Set<string>,
    deletedRemotePathsLower: Set<string>,
    result: SyncResult,
    saveStateCheckpoint: () => Promise<void>,
    initialCancelled: boolean,
    signal?: AbortSignal,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
): Promise<boolean> {
    if (initialCancelled || isSignalAborted(signal)) {
        return true;
    }
    if (fileDeletions.length === 0) {
        return false;
    }
    const tasks: Array<() => Promise<void>> = fileDeletions.map(
        (action: SyncAction) => async (): Promise<void> => {
            const normalizedPath: string = util.normalizeVaultPath(action.path);
            try {
                util.throwIfAborted(signal);
                if (
                    normalizedPath === "" ||
                    util.isExcludedNormalizedPath(
                        normalizedPath,
                        runtime.configDirLower,
                        customMatchers
                    )
                ) {
                    throw new Error(
                        `File deletion refused on invalid or excluded path: ${action.path}`
                    );
                }
                if (action.type === "delete_local") {
                    await runtime.deleteLocalItem(
                        normalizedPath,
                        false,
                        indexes.localMap.get(normalizedPath)?.fsPath,
                        signal,
                        customMatchers
                    );
                    result.deletedLocal += 1;
                    result.summary.deletedLocal += 1;
                    result.events.push({
                        isDirectory: false,
                        kind: "delete_local",
                        path: normalizedPath
                    });
                } else {
                    const remoteDeletePath: string = resolveRemotePathCasing(
                        normalizedPath,
                        indexes.remoteMap,
                        indexes.remoteDirCasingByLower
                    );
                    const expectedDeleteEtag: string = util.normalizeEtag(
                        indexes.remoteMap.get(normalizedPath)?.etag ??
                            runtime.stateStore.getRecord(normalizedPath)?.etag
                    );
                    await runtime.client.deleteItem(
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
                    result.summary.deletedRemote += 1;
                    result.events.push({
                        isDirectory: false,
                        kind: "delete_remote",
                        path: normalizedPath
                    });
                }
                runtime.stateStore.removeRecord(normalizedPath);
            } catch (err: unknown) {
                if (normalizedPath !== "") {
                    addProtectedAncestors(
                        protectedDeleteDirsLower,
                        normalizedPath
                    );
                }
                addTaintedDirectoryChain(
                    taintedDirsLower,
                    normalizedPath || action.path,
                    false
                );
                if (isSyncCancelledError(err)) {
                    throw err;
                }
                recordPlanError(
                    "File deletion failed",
                    action.path,
                    normalizedPath || action.path,
                    false,
                    err,
                    result
                );
            }
        }
    );
    const cancelled: boolean = await runConcurrentPhase(tasks, signal);
    if (cancelled || isSignalAborted(signal)) {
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
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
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
    let completedTransfers: number = 0;
    let savedAtCompletedCount: number = 0;

    const maybeCheckpointState = async (): Promise<void> => {
        completedTransfers += 1;
        if (
            completedTransfers - savedAtCompletedCount >=
            STATE_CHECKPOINT_INTERVAL
        ) {
            savedAtCompletedCount = completedTransfers;
            try {
                await saveStateCheckpoint();
            } catch (saveErr: unknown) {
                const safeMsg: string = redactSensitiveText(
                    saveErr instanceof Error ? saveErr.message : String(saveErr)
                );
                log.warn(`Sync state checkpoint save failed: ${safeMsg}`);
                savedAtCompletedCount =
                    completedTransfers - STATE_CHECKPOINT_INTERVAL;
            }
        }
    };

    const tasks: Array<() => Promise<void>> = transfers.map(
        (action: SyncAction, index: number) => async (): Promise<void> => {
            const fileIndex: number = index + 1;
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
                    const downloadedSize: number =
                        await runtime.executeDownload(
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
                }
            } catch (err: unknown) {
                addTaintedDirectoryChain(
                    taintedDirsLower,
                    normalizedTransferPath,
                    false
                );
                if (isSyncCancelledError(err)) {
                    throw err;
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
    );

    const cancelled: boolean = await runConcurrentPhase(tasks, signal);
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

function recordPlanError(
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

async function runConcurrentPhase(
    tasks: ReadonlyArray<() => Promise<void>>,
    signal?: AbortSignal
): Promise<boolean> {
    try {
        await util.runConcurrent(tasks, TRANSFER_CONCURRENCY, signal);
        return false;
    } catch (err: unknown) {
        if (isSyncCancelledError(err)) {
            return true;
        }
        throw err;
    }
}
