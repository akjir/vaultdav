import { log } from "../log";
import {
    type CompiledIgnoreRule,
    isSyncCancelledError,
    type MassDeletionConfirmHandler,
    type MassDeletionSummary,
    type QueuedVaultEvent,
    type SyncAction,
    type SyncLogEvent,
    type SyncPlan,
    type SyncResult,
    type SyncRunSummary,
    type SyncStateData,
    type SyncStateRecord
} from "../types";
import { util } from "../utilities";
import {
    addTaintedDirectoryChain,
    appendOversizedSummaryWarning,
    countTrackedFilesInStore,
    exceedsMaxFileSize,
    flushTaintedDirectoryEtags,
    handleRemoteTargetDrift,
    isResultAborted,
    isSignalAborted,
    resolveMaxFileSizeBytes,
    TRANSFER_CONCURRENCY
} from "./engine_helpers";
import { createEmptyRunSummary } from "./history";
import { evaluateMassDeletionRisk } from "./planner";
import type { SyncStateStore } from "./state";
import {
    executeTargetedCaseOnlyDirDelete,
    executeTargetedCreateOrModify,
    executeTargetedDelete,
    recordTargetedError,
    type TargetedSyncContext,
    type TargetedSyncRuntime
} from "./targeted_events";
import {
    filterTargetedEvents,
    isCoveredByMovedDirectory,
    orderPhase1DirectoryEvents,
    partitionPhase2FileWaves,
    remapMovedPath,
    type TargetedDirDeleteEntry,
    type TargetedSyncEvent
} from "./targeted_order";
import {
    executeTargetedFileEvent,
    executeTargetedRename
} from "./targeted_rename";
import { enforceMassDeletionGuard } from "./transfers";

export interface RunTargetedSyncRuntime extends TargetedSyncRuntime {
    readonly configDir: string;
    readonly confirmMassDeletion: MassDeletionConfirmHandler | null;
    readonly loadCustomIgnoreMatchers: (
        warnings?: SyncLogEvent[],
        signal?: AbortSignal
    ) => Promise<ReadonlyArray<CompiledIgnoreRule>>;
}

interface Phase4DirDeleteTask {
    caseOnly: boolean;
    fsPath?: string;
    path: string;
}

export async function runTargetedSync(
    runtime: RunTargetedSyncRuntime,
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
        customMatchers = await runtime.loadCustomIgnoreMatchers(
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
    } = filterTargetedEvents(events, runtime.configDirLower, customMatchers);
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
        await runtime.client.ensureRemoteBaseDir(signal);
        util.throwIfAborted(signal);
        stateData = await runtime.stateStore.load();
        util.throwIfAborted(signal);
    } catch (err: unknown) {
        if (isSyncCancelledError(err) || isSignalAborted(signal)) {
            result.cancelled = true;
            return result;
        }
        throw err;
    }

    const currentTarget: string =
        typeof runtime.client.getRemoteTarget === "function"
            ? runtime.client.getRemoteTarget()
            : "";
    const previousTarget: string =
        typeof stateData.remoteTarget === "string"
            ? stateData.remoteTarget
            : "";
    if (
        handleRemoteTargetDrift(
            runtime.stateStore,
            previousTarget,
            currentTarget,
            result.events
        )
    ) {
        summary.warnings += 1;
        await runtime.stateStore.save();
    }

    let activePhase2FileEvents: TargetedSyncEvent[] = phase2FileEvents;
    let effectivePhase3FileDeletes: TargetedSyncEvent[] = phase3FileDeletes;
    try {
        const partitioned = await partitionDegradedFileRenames(
            runtime,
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

    const maxFileSizeBytes: number = resolveMaxFileSizeBytes(
        runtime.settings.maxFileSizeMB
    );
    const totalTrackedFiles: number = countTrackedFilesInStore(
        runtime.stateStore,
        runtime.configDirLower,
        customMatchers,
        maxFileSizeBytes
    );
    const plannedFileDeletePathsLower: Set<string> = new Set<string>();
    let allowMassDeletion: boolean = false;
    if (effectivePhase3FileDeletes.length > 0) {
        const targetedDeletePlan: SyncPlan = buildTargetedDeletePlan(
            runtime.stateStore,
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
                runtime.settings,
                runtime.configDir,
                customMatchers
            );
        if (massDeletionRisk !== null) {
            const guardOutcome: "aborted" | "allow" | "cancelled" =
                await enforceMassDeletionGuard(
                    runtime.confirmMassDeletion,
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
        runtime.stateStore.setRemoteTarget(currentTarget);
    }

    const remoteDirCasingByLower: Map<string, string> = new Map<
        string,
        string
    >();
    runtime.stateStore.forEachRecord(
        (record: Readonly<SyncStateRecord>): void => {
            if (record.isDirectory) {
                remoteDirCasingByLower.set(
                    record.path.toLowerCase(),
                    record.path
                );
            }
        }
    );

    const ctx: TargetedSyncContext = {
        allowMassDeletion,
        batchPaths,
        customMatchers,
        ensuredRemoteDirPromisesLower: new Map<string, Promise<void>>(),
        fallbackCaseOnlyDeleteDirs: [],
        fallbackDeleteDirs: [],
        maxFileSizeBytes,
        movedDirPrefixes: [],
        now,
        oversizedTracker: util.createSkippedPathWarningTracker(),
        plannedFileDeletePathsLower,
        protectedDeleteDirsLower: new Set<string>(),
        remoteDirCasingByLower,
        result,
        runtime,
        signal,
        taintedDirsLower: new Set<string>(),
        totalFiles: Math.max(1, activePhase2FileEvents.length),
        totalTrackedFiles,
        typeConflictTracker: util.createSkippedPathWarningTracker(),
        warnedOversizedPathsLower: new Set<string>()
    };

    let cancelled: boolean = isSignalAborted(signal);
    cancelled = await runTargetedPhase1Dirs(
        orderPhase1DirectoryEvents(phase1DirEvents),
        ctx,
        cancelled
    );
    cancelled = await runTargetedPhase2Files(
        activePhase2FileEvents,
        ctx,
        cancelled
    );
    cancelled = await runTargetedPhase3FileDeletes(
        effectivePhase3FileDeletes,
        ctx,
        cancelled
    );
    cancelled = await runTargetedPhase4DirDeletes(
        phase4DirDeletes,
        ctx,
        cancelled
    );

    if (
        appendOversizedSummaryWarning(ctx.oversizedTracker, ctx.result.events)
    ) {
        ctx.result.summary.warnings += 1;
    }
    if (ctx.typeConflictTracker.omitted > 0) {
        const summaryMsg: string = `Skipped ${ctx.typeConflictTracker.omitted} additional path type conflict warning(s).`;
        log.warn(summaryMsg);
        ctx.result.events.push({
            kind: "warning",
            message: summaryMsg
        });
        ctx.result.summary.warnings += 1;
    }
    flushTaintedDirectoryEtags(runtime.stateStore, ctx.taintedDirsLower);
    await runtime.stateStore.save();
    if (cancelled || isSignalAborted(signal)) {
        result.cancelled = true;
    }
    return result;
}

function buildPhase4DirDeleteTasks(
    phase4DirDeletes: ReadonlyArray<TargetedDirDeleteEntry>,
    ctx: TargetedSyncContext
): Phase4DirDeleteTask[] {
    const dedupedRegular: Map<string, Phase4DirDeleteTask> = new Map<
        string,
        Phase4DirDeleteTask
    >();
    const dedupedCaseOnly: Map<string, Phase4DirDeleteTask> = new Map<
        string,
        Phase4DirDeleteTask
    >();

    for (const entry of phase4DirDeletes) {
        const remappedPath: string = remapMovedPath(
            entry.path,
            ctx.movedDirPrefixes
        );
        const lower: string = remappedPath.toLowerCase();
        if (!dedupedRegular.has(lower)) {
            const task: Phase4DirDeleteTask = {
                caseOnly: false,
                path: remappedPath
            };
            if (remappedPath === entry.path && entry.fsPath !== undefined) {
                task.fsPath = entry.fsPath;
            }
            dedupedRegular.set(lower, task);
        }
    }
    for (const entry of ctx.fallbackDeleteDirs) {
        const remappedPath: string = remapMovedPath(
            entry.path,
            ctx.movedDirPrefixes.slice(entry.afterPrefixIndex)
        );
        const lower: string = remappedPath.toLowerCase();
        if (!dedupedRegular.has(lower)) {
            dedupedRegular.set(lower, {
                caseOnly: false,
                path: remappedPath
            });
        }
    }
    for (const entry of ctx.fallbackCaseOnlyDeleteDirs) {
        const remappedPath: string = remapMovedPath(
            entry.path,
            ctx.movedDirPrefixes.slice(entry.afterPrefixIndex)
        );
        if (!dedupedCaseOnly.has(remappedPath)) {
            dedupedCaseOnly.set(remappedPath, {
                caseOnly: true,
                path: remappedPath
            });
        }
    }

    const combined: Phase4DirDeleteTask[] = [
        ...dedupedRegular.values(),
        ...dedupedCaseOnly.values()
    ];
    combined.sort(
        (a: Phase4DirDeleteTask, b: Phase4DirDeleteTask): number => {
            const depthDiff: number =
                util.countNormalizedPathDepth(b.path) -
                util.countNormalizedPathDepth(a.path);
            if (depthDiff !== 0) {
                return depthDiff;
            }
            return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
        }
    );
    return combined;
}

function buildTargetedDeletePlan(
    stateStore: SyncStateStore,
    phase3FileDeletes: ReadonlyArray<TargetedSyncEvent>,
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
            stateStore.getRecord(normalizedPath);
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

async function partitionDegradedFileRenames(
    runtime: TargetedSyncRuntime,
    phase2FileEvents: ReadonlyArray<TargetedSyncEvent>,
    phase3FileDeletes: ReadonlyArray<TargetedSyncEvent>,
    signal?: AbortSignal
): Promise<{
    activePhase2FileEvents: TargetedSyncEvent[];
    effectivePhase3FileDeletes: TargetedSyncEvent[];
}> {
    if (typeof runtime.vault.adapter.exists !== "function") {
        return {
            activePhase2FileEvents: [...phase2FileEvents],
            effectivePhase3FileDeletes: [...phase3FileDeletes]
        };
    }
    const activePhase2FileEvents: TargetedSyncEvent[] = [];
    const effectivePhase3FileDeletes: TargetedSyncEvent[] = [
        ...phase3FileDeletes
    ];
    for (const fileEvent of phase2FileEvents) {
        util.throwIfAborted(signal);
        if (fileEvent.type === "rename" && fileEvent.oldPath !== undefined) {
            let destExists: boolean = await runtime.vault.adapter.exists(
                fileEvent.path
            );
            util.throwIfAborted(signal);
            if (
                !destExists &&
                fileEvent.fsPath !== undefined &&
                fileEvent.fsPath !== fileEvent.path
            ) {
                destExists = await runtime.vault.adapter.exists(
                    fileEvent.fsPath
                );
                util.throwIfAborted(signal);
            }
            if (!destExists) {
                const deleteEvt: TargetedSyncEvent = {
                    isDirectory: false,
                    path: fileEvent.oldPath,
                    timestamp: fileEvent.timestamp,
                    type: "delete"
                };
                if (fileEvent.oldFsPath !== undefined) {
                    deleteEvt.fsPath = fileEvent.oldFsPath;
                }
                effectivePhase3FileDeletes.push(deleteEvt);
                continue;
            }
        }
        activePhase2FileEvents.push(fileEvent);
    }
    return { activePhase2FileEvents, effectivePhase3FileDeletes };
}

async function runTargetedPhase1Dirs(
    orderedPhase1Dirs: ReadonlyArray<TargetedSyncEvent>,
    ctx: TargetedSyncContext,
    initialCancelled: boolean
): Promise<boolean> {
    let cancelled: boolean = initialCancelled;
    for (const dirEvent of orderedPhase1Dirs) {
        if (
            cancelled ||
            isResultAborted(ctx.result) ||
            isSignalAborted(ctx.signal)
        ) {
            if (isSignalAborted(ctx.signal)) {
                cancelled = true;
            }
            break;
        }
        let effectiveOldPath: string | undefined = dirEvent.oldPath;
        try {
            if (dirEvent.type === "rename" && dirEvent.oldPath !== undefined) {
                if (
                    isCoveredByMovedDirectory(
                        dirEvent.oldPath,
                        dirEvent.path,
                        ctx.movedDirPrefixes
                    )
                ) {
                    if (
                        ctx.runtime.stateStore.getRecord(dirEvent.path)
                            ?.isDirectory !== true
                    ) {
                        await executeTargetedCreateOrModify(
                            dirEvent.path,
                            1,
                            ctx,
                            dirEvent.fsPath
                        );
                    }
                    continue;
                }
                effectiveOldPath = remapMovedPath(
                    dirEvent.oldPath,
                    ctx.movedDirPrefixes
                );
                const effectiveOldFsPath: string | undefined =
                    effectiveOldPath === dirEvent.oldPath
                        ? dirEvent.oldFsPath
                        : undefined;
                await executeTargetedRename(
                    effectiveOldPath,
                    dirEvent.path,
                    true,
                    dirEvent.hasLocalModification === true,
                    1,
                    ctx,
                    effectiveOldFsPath,
                    dirEvent.fsPath
                );
            } else {
                await executeTargetedCreateOrModify(
                    dirEvent.path,
                    1,
                    ctx,
                    dirEvent.fsPath
                );
            }
        } catch (err: unknown) {
            if (isSyncCancelledError(err)) {
                addTaintedDirectoryChain(
                    ctx.taintedDirsLower,
                    dirEvent.path,
                    true
                );
                if (effectiveOldPath !== undefined) {
                    addTaintedDirectoryChain(
                        ctx.taintedDirsLower,
                        effectiveOldPath,
                        true
                    );
                }
                if (
                    dirEvent.oldPath !== undefined &&
                    dirEvent.oldPath !== effectiveOldPath
                ) {
                    addTaintedDirectoryChain(
                        ctx.taintedDirsLower,
                        dirEvent.oldPath,
                        true
                    );
                }
                cancelled = true;
                break;
            }
            recordTargetedError(
                dirEvent.path,
                true,
                err,
                ctx,
                effectiveOldPath
            );
        }
    }
    return cancelled;
}

async function runTargetedPhase2Files(
    activePhase2FileEvents: ReadonlyArray<TargetedSyncEvent>,
    ctx: TargetedSyncContext,
    initialCancelled: boolean
): Promise<boolean> {
    let cancelled: boolean = initialCancelled;
    if (
        cancelled ||
        isResultAborted(ctx.result) ||
        isSignalAborted(ctx.signal) ||
        activePhase2FileEvents.length === 0
    ) {
        return cancelled;
    }
    const phase2Waves: TargetedSyncEvent[][] = partitionPhase2FileWaves(
        activePhase2FileEvents
    );
    let nextFileIndex: number = 1;
    for (const wave of phase2Waves) {
        if (
            cancelled ||
            isResultAborted(ctx.result) ||
            isSignalAborted(ctx.signal)
        ) {
            if (isSignalAborted(ctx.signal)) {
                cancelled = true;
            }
            break;
        }
        const waveStartIndex: number = nextFileIndex;
        nextFileIndex += wave.length;
        const fileTasks: Array<() => Promise<void>> = wave.map(
            (fileEvent: TargetedSyncEvent, index: number) =>
                (): Promise<void> =>
                    executeTargetedFileEvent(
                        fileEvent,
                        waveStartIndex + index,
                        ctx
                    )
        );
        try {
            await util.runConcurrent(
                fileTasks,
                TRANSFER_CONCURRENCY,
                ctx.signal
            );
        } catch (err: unknown) {
            if (isSyncCancelledError(err)) {
                cancelled = true;
                break;
            }
            throw err;
        }
    }
    return cancelled;
}

async function runTargetedPhase3FileDeletes(
    effectivePhase3FileDeletes: ReadonlyArray<TargetedSyncEvent>,
    ctx: TargetedSyncContext,
    initialCancelled: boolean
): Promise<boolean> {
    let cancelled: boolean = initialCancelled;
    if (
        cancelled ||
        isResultAborted(ctx.result) ||
        isSignalAborted(ctx.signal) ||
        effectivePhase3FileDeletes.length === 0
    ) {
        return cancelled;
    }
    const deleteTasks: Array<() => Promise<void>> =
        effectivePhase3FileDeletes.map(
            (deleteEvent: TargetedSyncEvent, index: number) =>
                async (): Promise<void> => {
                    const effectiveDeletePath: string = remapMovedPath(
                        deleteEvent.path,
                        ctx.movedDirPrefixes
                    );
                    const effectiveFsPath: string | undefined =
                        effectiveDeletePath === deleteEvent.path
                            ? deleteEvent.fsPath
                            : undefined;
                    try {
                        util.throwIfAborted(ctx.signal);
                        await executeTargetedDelete(
                            effectiveDeletePath,
                            false,
                            index + 1,
                            ctx,
                            effectiveFsPath
                        );
                    } catch (err: unknown) {
                        if (isSyncCancelledError(err)) {
                            addTaintedDirectoryChain(
                                ctx.taintedDirsLower,
                                effectiveDeletePath,
                                false
                            );
                            throw err;
                        }
                        recordTargetedError(
                            effectiveDeletePath,
                            false,
                            err,
                            ctx
                        );
                    }
                }
        );
    try {
        await util.runConcurrent(deleteTasks, TRANSFER_CONCURRENCY, ctx.signal);
    } catch (err: unknown) {
        if (isSyncCancelledError(err)) {
            cancelled = true;
        } else {
            throw err;
        }
    }
    return cancelled;
}

async function runTargetedPhase4DirDeletes(
    phase4DirDeletes: ReadonlyArray<TargetedDirDeleteEntry>,
    ctx: TargetedSyncContext,
    initialCancelled: boolean
): Promise<boolean> {
    let cancelled: boolean = initialCancelled;
    if (
        cancelled ||
        isResultAborted(ctx.result) ||
        isSignalAborted(ctx.signal)
    ) {
        return cancelled;
    }
    const tasks: Phase4DirDeleteTask[] = buildPhase4DirDeleteTasks(
        phase4DirDeletes,
        ctx
    );
    for (const task of tasks) {
        if (
            cancelled ||
            isResultAborted(ctx.result) ||
            isSignalAborted(ctx.signal)
        ) {
            if (isSignalAborted(ctx.signal)) {
                cancelled = true;
            }
            break;
        }
        try {
            if (task.caseOnly) {
                await executeTargetedCaseOnlyDirDelete(task.path, ctx);
            } else {
                await executeTargetedDelete(
                    task.path,
                    true,
                    1,
                    ctx,
                    task.fsPath
                );
            }
        } catch (err: unknown) {
            if (isSyncCancelledError(err)) {
                addTaintedDirectoryChain(ctx.taintedDirsLower, task.path, true);
                cancelled = true;
                break;
            }
            recordTargetedError(task.path, true, err, ctx);
        }
    }
    return cancelled;
}
