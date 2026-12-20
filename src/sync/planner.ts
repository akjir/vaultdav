import { log } from "../log";
import { sanitizeSyncDirection } from "../settings_schema";
import type {
    CompiledIgnoreRule,
    ConfigSyncOptions,
    LocalItem,
    MassDeletionSummary,
    RemoteItem,
    SkippedPathWarningTracker,
    SyncAction,
    SyncDirection,
    SyncPlan,
    SyncStateRecord,
    VaultDavSettings
} from "../types";
import { util } from "../utilities";
import { resolveConflictCopySourcePath } from "./conflict_paths";
import {
    appendBoundedWarning,
    appendOversizedSummaryWarning,
    appendRemoteModifiedDeleteSummaryWarning,
    exceedsMassDeletionThresholds,
    normalizeConfigDirLower
} from "./engine_helpers";
import {
    markParentKept,
    type PlanBuildContext,
    planDirectoryAction,
    planFileAction
} from "./planner_actions";
import {
    collectTypeConflictPaths,
    createPlanIndexState,
    hasTypeConflictAncestor,
    indexLocalItemsForPlan,
    indexRemoteItemsForPlan,
    indexStateRecordsForPlan,
    type PlanIndexState
} from "./planner_index";
import { applyRemoteFileRenameMatches } from "./planner_renames";

export function buildSyncPlan(
    localItems: ReadonlyArray<LocalItem>,
    remoteItems: ReadonlyArray<RemoteItem>,
    stateRecords: Readonly<Record<string, SyncStateRecord>>,
    timestamp: number = Date.now(),
    configDir: string = "",
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
    maxFileSizeBytes: number = 0,
    syncDirection: SyncDirection = "bidirectional",
    configSyncOptions?: ConfigSyncOptions
): SyncPlan {
    const safeTimestamp: number =
        Number.isFinite(timestamp) && timestamp > 0 ? timestamp : 0;
    const configDirLower: string = normalizeConfigDirLower(configDir);
    if (configDir !== "" && configDirLower === "") {
        return {
            actions: [],
            timestamp: safeTimestamp,
            warnings: []
        };
    }
    const safeConfigSyncOptions: Readonly<ConfigSyncOptions> =
        util.sanitizeConfigSyncOptions(configSyncOptions);
    const effectiveMaxFileSizeBytes: number =
        Number.isFinite(maxFileSizeBytes) && maxFileSizeBytes > 0
            ? Math.floor(maxFileSizeBytes)
            : 0;
    const effectiveSyncDirection: SyncDirection =
        sanitizeSyncDirection(syncDirection);
    const state: PlanIndexState = createPlanIndexState(
        configDirLower,
        safeConfigSyncOptions,
        customMatchers
    );

    indexLocalItemsForPlan(localItems, state);
    indexRemoteItemsForPlan(remoteItems, state);
    indexStateRecordsForPlan(stateRecords, state);

    const depthByPath: Map<string, number> = new Map<string, number>();
    for (const candidatePath of state.allPathsSet) {
        depthByPath.set(
            candidatePath,
            util.countNormalizedPathDepth(candidatePath)
        );
    }

    const sortedPaths: string[] = Array.from(state.allPathsSet).sort(
        (a: string, b: string): number => {
            const depthDiff: number =
                (depthByPath.get(b) ?? 0) - (depthByPath.get(a) ?? 0);
            if (depthDiff !== 0) {
                return depthDiff;
            }
            const lenDiff: number = b.length - a.length;
            if (lenDiff !== 0) {
                return lenDiff;
            }
            return a < b ? 1 : a > b ? -1 : 0;
        }
    );

    const { typeConflictLower, typeConflictPaths } = collectTypeConflictPaths(
        state.allPathsSet,
        state.localMap,
        state.remoteMap,
        state.directoryPaths
    );
    const keptFolders: Set<string> = new Set<string>();
    const sizeProtectedLocalDirs: Set<string> = new Set<string>();
    const sizeProtectedRemoteDirs: Set<string> = new Set<string>();
    const directionProtectedLocalDirs: Set<string> = new Set<string>();
    const directionProtectedRemoteDirs: Set<string> = new Set<string>();
    const oversizedTracker: SkippedPathWarningTracker =
        util.createSkippedPathWarningTracker();
    const remoteModifiedDeleteTracker: SkippedPathWarningTracker =
        util.createSkippedPathWarningTracker();
    let existingPaths: Set<string> | null = null;
    let existingPathsLower: Set<string> | null = null;
    const actions: SyncAction[] = [];

    const reserveConflictPath = (conflictTargetPath: string): string => {
        if (existingPaths === null || existingPathsLower === null) {
            existingPaths = new Set<string>(state.allPathsSet);
            existingPathsLower = new Set<string>();
            for (const candidatePath of state.allPathsSet) {
                existingPathsLower.add(candidatePath.toLowerCase());
            }
        }
        const sourcePath: string = resolveConflictCopySourcePath(
            conflictTargetPath,
            configDirLower,
            safeConfigSyncOptions
        );
        const conflictCopyPath: string = util.getConflictPath(
            sourcePath,
            safeTimestamp,
            existingPaths,
            existingPathsLower
        );
        existingPaths.add(conflictCopyPath);
        existingPathsLower.add(conflictCopyPath.toLowerCase());
        return conflictCopyPath;
    };

    const planCtx: PlanBuildContext = {
        actions,
        canonicalPathByLower: state.canonicalPathByLower,
        configDirLower,
        configSyncOptions: safeConfigSyncOptions,
        directionProtectedLocalDirs,
        directionProtectedRemoteDirs,
        effectiveMaxFileSizeBytes,
        effectiveSyncDirection,
        keptFolders,
        oversizedTracker,
        remoteModifiedDeleteTracker,
        reserveConflictPath,
        sizeProtectedLocalDirs,
        sizeProtectedRemoteDirs,
        warnings: state.warnings
    };

    for (const path of sortedPaths) {
        const local: LocalItem | undefined = state.localMap.get(path);
        const remote: RemoteItem | undefined = state.remoteMap.get(path);
        const stateRec: SyncStateRecord | undefined = state.stateMap.get(path);
        const depth: number =
            depthByPath.get(path) ?? util.countNormalizedPathDepth(path);

        if (hasTypeConflictAncestor(path, typeConflictLower)) {
            markParentKept(path, state.canonicalPathByLower, keptFolders);
            actions.push({
                depth,
                isDirectory:
                    state.directoryPaths.has(path) ||
                    Boolean(local?.isDirectory) ||
                    Boolean(remote?.isDirectory) ||
                    (local === undefined &&
                        remote === undefined &&
                        Boolean(stateRec?.isDirectory)),
                path,
                type: "noop"
            });
            continue;
        }

        if (typeConflictPaths.has(path)) {
            const isDir: boolean = Boolean(
                local?.isDirectory || remote?.isDirectory
            );
            appendBoundedWarning(
                state.conflictWarningTracker,
                state.warnings,
                isDir,
                `Skipping path with file/directory type conflict: ${path}`,
                path
            );
            markParentKept(path, state.canonicalPathByLower, keptFolders);
            actions.push({
                depth,
                isDirectory: isDir,
                path,
                type: "noop"
            });
            continue;
        }

        const isDirectory: boolean =
            state.directoryPaths.has(path) ||
            Boolean(local?.isDirectory) ||
            Boolean(remote?.isDirectory) ||
            (local === undefined &&
                remote === undefined &&
                Boolean(stateRec?.isDirectory));

        if (isDirectory) {
            planDirectoryAction(path, depth, local, remote, stateRec, planCtx);
            continue;
        }
        if (
            util.isConfigDirProtectedRootPath(
                path,
                configDirLower,
                safeConfigSyncOptions
            )
        ) {
            if (local !== undefined || remote !== undefined) {
                appendBoundedWarning(
                    state.conflictWarningTracker,
                    state.warnings,
                    false,
                    `Skipping protected configuration directory path with non-directory metadata: ${path}`,
                    path
                );
                markParentKept(path, state.canonicalPathByLower, keptFolders);
                actions.push({
                    depth,
                    isDirectory: false,
                    path,
                    type: "noop"
                });
            } else if (stateRec !== undefined) {
                actions.push({
                    depth,
                    isDirectory: false,
                    path,
                    type: "prune_state"
                });
            }
            continue;
        }

        planFileAction(path, depth, local, remote, stateRec, planCtx);
    }

    const finalActions: SyncAction[] = applyRemoteFileRenameMatches(
        actions,
        state,
        effectiveSyncDirection
    );

    appendOversizedSummaryWarning(oversizedTracker, state.warnings);
    appendRemoteModifiedDeleteSummaryWarning(
        remoteModifiedDeleteTracker,
        state.warnings
    );
    if (state.conflictWarningTracker.omitted > 0) {
        const summaryMsg: string = `Skipped ${state.conflictWarningTracker.omitted} additional path collision or conflict warning(s).`;
        log.warn(summaryMsg);
        state.warnings.push({
            kind: "warning",
            message: summaryMsg
        });
    }

    return {
        actions: finalActions,
        timestamp: safeTimestamp,
        warnings: state.warnings
    };
}

export function evaluateMassDeletionRisk(
    plan: SyncPlan,
    totalTrackedFiles: number,
    settings: Pick<
        VaultDavSettings,
        "massDeleteFileThreshold" | "massDeletePercentThreshold"
    >,
    configDir: string = "",
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
    configSyncOptions?: ConfigSyncOptions
): MassDeletionSummary | null {
    const configDirLower: string = normalizeConfigDirLower(configDir);
    if (configDir !== "" && configDirLower === "") {
        throw new Error(`Invalid Obsidian configDir: ${configDir}`);
    }
    const safeConfigSyncOptions: Readonly<ConfigSyncOptions> =
        util.sanitizeConfigSyncOptions(configSyncOptions);
    const safeTrackedFiles: number =
        Number.isFinite(totalTrackedFiles) && totalTrackedFiles > 0
            ? Math.floor(totalTrackedFiles)
            : 0;

    let deleteLocalCount: number = 0;
    let deleteRemoteCount: number = 0;
    const affectedPaths: string[] = [];
    const seenLower: Set<string> = new Set<string>();

    for (const action of plan.actions) {
        if (
            action.isDirectory === true ||
            (action.type !== "delete_local" && action.type !== "delete_remote")
        ) {
            continue;
        }
        const normalizedPath: string = util.normalizeVaultPath(action.path);
        if (
            normalizedPath === "" ||
            util.isExcludedNormalizedPath(
                normalizedPath,
                configDirLower,
                customMatchers,
                safeConfigSyncOptions
            )
        ) {
            continue;
        }
        const lowerPath: string = normalizedPath.toLowerCase();
        if (seenLower.has(lowerPath)) {
            continue;
        }
        seenLower.add(lowerPath);
        if (action.type === "delete_local") {
            deleteLocalCount += 1;
        } else {
            deleteRemoteCount += 1;
        }
        affectedPaths.push(normalizedPath);
    }

    const totalDeletions: number = deleteLocalCount + deleteRemoteCount;
    if (totalDeletions === 0) {
        return null;
    }
    const deletionPercentage: number =
        safeTrackedFiles > 0 ? (totalDeletions * 100) / safeTrackedFiles : 0;
    if (
        !exceedsMassDeletionThresholds(
            totalDeletions,
            safeTrackedFiles,
            settings
        )
    ) {
        return null;
    }

    affectedPaths.sort((a: string, b: string): number =>
        a < b ? -1 : a > b ? 1 : 0
    );
    return {
        affectedPaths,
        deleteLocalCount,
        deleteRemoteCount,
        deletionPercentage,
        totalDeletions,
        totalTrackedFiles: safeTrackedFiles
    };
}
