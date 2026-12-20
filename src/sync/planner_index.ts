import type {
    CompiledIgnoreRule,
    ConfigSyncOptions,
    LocalItem,
    RemoteItem,
    SkippedPathWarningTracker,
    SyncLogEvent,
    SyncStateRecord
} from "../types";
import { util } from "../utilities";
import { appendBoundedWarning } from "./engine_helpers";

export interface PlanIndexState {
    allPathsSet: Set<string>;
    canonicalPathByLower: Map<string, string>;
    configDirLower: string;
    configSyncOptions: Readonly<ConfigSyncOptions>;
    conflictWarningTracker: SkippedPathWarningTracker;
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>;
    directoryPaths: Set<string>;
    localLowerMap: Map<string, string>;
    localMap: Map<string, LocalItem>;
    remoteLowerMap: Map<string, string>;
    remoteMap: Map<string, RemoteItem>;
    stateMap: Map<string, SyncStateRecord>;
    warnings: SyncLogEvent[];
}

export function collectTypeConflictPaths(
    allPathsSet: ReadonlySet<string>,
    localMap: ReadonlyMap<string, LocalItem>,
    remoteMap: ReadonlyMap<string, RemoteItem>,
    directoryPaths: ReadonlySet<string>
): {
    typeConflictLower: Set<string>;
    typeConflictPaths: Set<string>;
} {
    const typeConflictPaths: Set<string> = new Set<string>();
    const typeConflictLower: Set<string> = new Set<string>();
    for (const candidatePath of allPathsSet) {
        const localItem: LocalItem | undefined = localMap.get(candidatePath);
        const remoteItem: RemoteItem | undefined = remoteMap.get(candidatePath);
        if (
            (localItem !== undefined &&
                remoteItem !== undefined &&
                localItem.isDirectory !== remoteItem.isDirectory) ||
            (localItem !== undefined &&
                !localItem.isDirectory &&
                directoryPaths.has(candidatePath)) ||
            (remoteItem !== undefined &&
                !remoteItem.isDirectory &&
                directoryPaths.has(candidatePath))
        ) {
            typeConflictPaths.add(candidatePath);
            typeConflictLower.add(candidatePath.toLowerCase());
        }
    }
    return { typeConflictLower, typeConflictPaths };
}

export function createPlanIndexState(
    configDirLower: string,
    configSyncOptions: Readonly<ConfigSyncOptions>,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
): PlanIndexState {
    return {
        allPathsSet: new Set<string>(),
        canonicalPathByLower: new Map<string, string>(),
        configDirLower,
        configSyncOptions,
        conflictWarningTracker: util.createSkippedPathWarningTracker(),
        customMatchers,
        directoryPaths: new Set<string>(),
        localLowerMap: new Map<string, string>(),
        localMap: new Map<string, LocalItem>(),
        remoteLowerMap: new Map<string, string>(),
        remoteMap: new Map<string, RemoteItem>(),
        stateMap: new Map<string, SyncStateRecord>(),
        warnings: []
    };
}

export function hasTypeConflictAncestor(
    candidatePath: string,
    typeConflictLower: ReadonlySet<string>
): boolean {
    if (typeConflictLower.size === 0) {
        return false;
    }
    let parent: string = util.getParentPathNormalized(candidatePath);
    while (parent !== "") {
        if (typeConflictLower.has(parent.toLowerCase())) {
            return true;
        }
        parent = util.getParentPathNormalized(parent);
    }
    return false;
}

export function indexLocalItemsForPlan(
    localItems: ReadonlyArray<LocalItem>,
    state: PlanIndexState
): void {
    indexSideItemsForPlan(
        localItems,
        "local",
        state.localLowerMap,
        state.localMap,
        state
    );
}

export function indexRemoteItemsForPlan(
    remoteItems: ReadonlyArray<RemoteItem>,
    state: PlanIndexState
): void {
    indexSideItemsForPlan(
        remoteItems,
        "remote",
        state.remoteLowerMap,
        state.remoteMap,
        state
    );
}

export function indexStateRecordsForPlan(
    stateRecords: Readonly<Record<string, SyncStateRecord>>,
    state: PlanIndexState
): void {
    for (const [rawKey, record] of Object.entries(stateRecords)) {
        if (typeof record !== "object" || record === null) {
            continue;
        }
        const norm: string = util.normalizeVaultPath(rawKey);
        if (
            norm === "" ||
            util.isExcludedNormalizedPath(
                norm,
                state.configDirLower,
                state.customMatchers,
                state.configSyncOptions
            )
        ) {
            continue;
        }
        const canonical: string = resolveCanonicalPath(
            norm,
            state.canonicalPathByLower,
            norm.toLowerCase()
        );
        state.stateMap.set(
            canonical,
            record.path === canonical ? record : { ...record, path: canonical }
        );
        state.allPathsSet.add(canonical);
    }
}

function addAncestorsToPlanSets(
    canonical: string,
    allPathsSet: Set<string>,
    directoryPaths: Set<string>
): void {
    let ancestor: string = util.getParentPathNormalized(canonical);
    while (ancestor !== "") {
        if (directoryPaths.has(ancestor)) {
            return;
        }
        allPathsSet.add(ancestor);
        directoryPaths.add(ancestor);
        ancestor = util.getParentPathNormalized(ancestor);
    }
}

function indexSideItemsForPlan<T extends { isDirectory: boolean; path: string }>(
    items: ReadonlyArray<T>,
    side: "local" | "remote",
    lowerMap: Map<string, string>,
    targetMap: Map<string, T>,
    state: PlanIndexState
): void {
    for (const item of items) {
        const norm: string = util.normalizeVaultPath(item.path);
        if (
            norm === "" ||
            util.isExcludedNormalizedPath(
                norm,
                state.configDirLower,
                state.customMatchers,
                state.configSyncOptions
            )
        ) {
            continue;
        }
        const lowerNorm: string = norm.toLowerCase();
        const existingSidePath: string | undefined = lowerMap.get(lowerNorm);
        if (existingSidePath !== undefined) {
            if (existingSidePath !== norm) {
                appendBoundedWarning(
                    state.conflictWarningTracker,
                    state.warnings,
                    item.isDirectory,
                    `Skipping case-colliding ${side} path: ${norm} (collides with ${existingSidePath})`,
                    norm
                );
            }
            continue;
        }
        lowerMap.set(lowerNorm, norm);
        if (side === "remote") {
            const existingCanonical: string | undefined =
                state.canonicalPathByLower.get(lowerNorm);
            if (existingCanonical !== undefined && existingCanonical !== norm) {
                appendBoundedWarning(
                    state.conflictWarningTracker,
                    state.warnings,
                    item.isDirectory,
                    `Case mismatch detected between local "${existingCanonical}" and remote "${norm}"`,
                    existingCanonical
                );
            }
        }
        const canonical: string = resolveCanonicalPath(
            norm,
            state.canonicalPathByLower,
            lowerNorm
        );
        targetMap.set(
            canonical,
            item.path === norm ? item : { ...item, path: norm }
        );
        state.allPathsSet.add(canonical);
        if (item.isDirectory) {
            state.directoryPaths.add(canonical);
        }
        addAncestorsToPlanSets(
            canonical,
            state.allPathsSet,
            state.directoryPaths
        );
    }
}

function resolveCanonicalPath(
    normalizedPath: string,
    canonicalPathByLower: Map<string, string>,
    lowerFull: string = normalizedPath.toLowerCase()
): string {
    const direct: string | undefined = canonicalPathByLower.get(lowerFull);
    if (direct !== undefined) {
        return direct;
    }
    const lastSlash: number = normalizedPath.lastIndexOf("/");
    if (lastSlash === -1) {
        canonicalPathByLower.set(lowerFull, normalizedPath);
        return normalizedPath;
    }
    const lowerLastSlash: number = lowerFull.lastIndexOf("/");
    const parentLower: string =
        lowerLastSlash !== -1 ? lowerFull.slice(0, lowerLastSlash) : "";
    const canonicalParent: string | undefined =
        canonicalPathByLower.get(parentLower);
    if (canonicalParent !== undefined) {
        const canonical: string = `${canonicalParent}${normalizedPath.slice(lastSlash)}`;
        canonicalPathByLower.set(lowerFull, canonical);
        return canonical;
    }
    const parts: string[] = normalizedPath.split("/");
    let current: string = "";
    let currentLower: string = "";
    for (let i: number = 0; i < parts.length; i += 1) {
        const part: string = parts[i] ?? "";
        const candidate: string = i === 0 ? part : `${current}/${part}`;
        const lowerCandidate: string =
            i === 0
                ? part.toLowerCase()
                : `${currentLower}/${part.toLowerCase()}`;
        const existing: string | undefined =
            canonicalPathByLower.get(lowerCandidate);
        if (existing !== undefined) {
            current = existing;
        } else {
            current = candidate;
            canonicalPathByLower.set(lowerCandidate, current);
        }
        currentLower = lowerCandidate;
    }
    return current;
}
