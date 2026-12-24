import type {
    CompiledIgnoreRule,
    ConfigSyncOptions,
    QueuedVaultEvent
} from "../types";
import { util } from "../utilities";
import { extractDescendantSuffix, resolveLocalFsPath } from "./engine_helpers";

export interface FilteredTargetedEvents {
    batchPaths: Set<string>;
    phase1DirEvents: TargetedSyncEvent[];
    phase2FileEvents: TargetedSyncEvent[];
    phase3FileDeletes: TargetedSyncEvent[];
    phase4DirDeletes: TargetedDirDeleteEntry[];
}

export interface MovedDirPrefix {
    newPrefix: string;
    oldPathLower: string;
    oldSegmentCount: number;
}

export interface MovedPathResolution {
    matched: boolean;
    path: string;
}

export interface TargetedDirDeleteEntry {
    fsPath?: string;
    path: string;
}

export interface TargetedSyncEvent extends QueuedVaultEvent {
    fsPath?: string;
    oldFsPath?: string;
}

interface Phase1ProjectionGraph {
    readonly dependents: number[][];
    readonly edgeKeys: Set<string>;
    readonly inDegree: number[];
    readonly renameSourceIndicesByLower: Map<string, number[]>;
    readonly sorted: ReadonlyArray<TargetedSyncEvent>;
    readonly targetIndicesByLower: ReadonlyMap<string, number[]>;
}

interface VacatedPathCandidate {
    readonly path: string;
    readonly usedRenames: ReadonlySet<number>;
}

interface VacatedRenameState {
    readonly candidates: VacatedPathCandidate[];
    readonly seenLower: Set<string>;
}

const BACKSLASH_REGEX: RegExp = /\\/g;
const DOTS_ONLY_REGEX: RegExp = /^\.+$/;
const FORBIDDEN_PATH_SEGMENTS: ReadonlySet<string> = new Set<string>([
    "__proto__",
    "constructor",
    "prototype"
]);
const MAX_PROJECTED_VACATED_PATHS_PER_RENAME: number = 256;
const MAX_VACATED_PROJECTION_PASSES: number = 32;

export function filterTargetedEvents(
    events: ReadonlyArray<QueuedVaultEvent>,
    configDirLower: string,
    customMatchers: ReadonlyArray<CompiledIgnoreRule>,
    configSyncOptions?: ConfigSyncOptions
): FilteredTargetedEvents {
    const batchPaths: Set<string> = new Set<string>();
    const phase1DirEvents: TargetedSyncEvent[] = [];
    const phase2FileEvents: TargetedSyncEvent[] = [];
    const phase3FileDeletes: TargetedSyncEvent[] = [];
    const phase4DirDeletes: TargetedDirDeleteEntry[] = [];

    const routeEvent = (normalizedEvent: TargetedSyncEvent): void => {
        batchPaths.add(normalizedEvent.path);
        if (normalizedEvent.oldPath !== undefined) {
            batchPaths.add(normalizedEvent.oldPath);
        }
        if (normalizedEvent.isDirectory) {
            if (normalizedEvent.type === "create" || normalizedEvent.type === "rename") {
                phase1DirEvents.push(normalizedEvent);
            } else if (normalizedEvent.type === "delete") {
                phase4DirDeletes.push({
                    ...(normalizedEvent.fsPath !== undefined
                        ? { fsPath: normalizedEvent.fsPath }
                        : {}),
                    path: normalizedEvent.path
                });
            }
        } else if (normalizedEvent.type === "delete") {
            phase3FileDeletes.push(normalizedEvent);
        } else {
            phase2FileEvents.push(normalizedEvent);
        }
    };

    for (const rawEvent of events) {
        if (rawEvent.type === "rename") {
            const rawOldPath: string = typeof rawEvent.oldPath === "string" ? rawEvent.oldPath : "";
            if (isMalformedRawPath(rawOldPath) || isMalformedRawPath(rawEvent.path)) {
                continue;
            }
            const candidateOld: string = util.normalizeVaultPath(rawOldPath);
            const normalizedPath: string = util.normalizeVaultPath(rawEvent.path);
            const oldExcluded: boolean =
                candidateOld === "" ||
                util.isExcludedNormalizedPath(
                    candidateOld,
                    configDirLower,
                    customMatchers,
                    configSyncOptions
                );
            const newExcluded: boolean =
                normalizedPath === "" ||
                util.isExcludedNormalizedPath(
                    normalizedPath,
                    configDirLower,
                    customMatchers,
                    configSyncOptions
                );
            if (oldExcluded && newExcluded) {
                continue;
            }
            const preservedFsPath: string | undefined =
                normalizedPath !== ""
                    ? extractPreservedFsPath(normalizedPath, rawEvent.path)
                    : undefined;
            const preservedOldFsPath: string | undefined =
                candidateOld !== ""
                    ? extractPreservedFsPath(candidateOld, rawOldPath)
                    : undefined;
            if (oldExcluded) {
                routeEvent({
                    ...(preservedFsPath !== undefined ? { fsPath: preservedFsPath } : {}),
                    isDirectory: rawEvent.isDirectory,
                    path: normalizedPath,
                    timestamp: rawEvent.timestamp,
                    type: "create"
                });
                continue;
            }
            if (newExcluded) {
                routeEvent({
                    ...(preservedOldFsPath !== undefined ? { fsPath: preservedOldFsPath } : {}),
                    isDirectory: rawEvent.isDirectory,
                    path: candidateOld,
                    timestamp: rawEvent.timestamp,
                    type: "delete"
                });
                continue;
            }
            if (candidateOld === normalizedPath) {
                if (!rawEvent.isDirectory && rawEvent.hasLocalModification === true) {
                    routeEvent({
                        ...(preservedFsPath !== undefined ? { fsPath: preservedFsPath } : {}),
                        isDirectory: false,
                        path: normalizedPath,
                        timestamp: rawEvent.timestamp,
                        type: "modify"
                    });
                }
                continue;
            }
            routeEvent({
                ...(preservedFsPath !== undefined ? { fsPath: preservedFsPath } : {}),
                ...(typeof rawEvent.hasLocalModification === "boolean"
                    ? { hasLocalModification: rawEvent.hasLocalModification }
                    : {}),
                isDirectory: rawEvent.isDirectory,
                ...(preservedOldFsPath !== undefined ? { oldFsPath: preservedOldFsPath } : {}),
                oldPath: candidateOld,
                path: normalizedPath,
                timestamp: rawEvent.timestamp,
                type: "rename"
            });
            continue;
        }
        const normalizedPath: string = util.normalizeVaultPath(rawEvent.path);
        if (
            normalizedPath === "" ||
            util.isExcludedNormalizedPath(
                normalizedPath,
                configDirLower,
                customMatchers,
                configSyncOptions
            )
        ) {
            continue;
        }
        const preservedFsPath: string | undefined = extractPreservedFsPath(
            normalizedPath,
            rawEvent.path
        );
        routeEvent({
            ...(preservedFsPath !== undefined ? { fsPath: preservedFsPath } : {}),
            ...(typeof rawEvent.hasLocalModification === "boolean"
                ? { hasLocalModification: rawEvent.hasLocalModification }
                : {}),
            isDirectory: rawEvent.isDirectory,
            path: normalizedPath,
            timestamp: rawEvent.timestamp,
            type: rawEvent.type
        });
    }

    return {
        batchPaths,
        phase1DirEvents,
        phase2FileEvents,
        phase3FileDeletes,
        phase4DirDeletes
    };
}

export function orderPhase1DirectoryEvents(
    events: ReadonlyArray<TargetedSyncEvent>
): TargetedSyncEvent[] {
    const sorted: TargetedSyncEvent[] = [...events].sort(
        (a: TargetedSyncEvent, b: TargetedSyncEvent): number => {
            const depthDiff: number =
                util.countNormalizedPathDepth(a.path) - util.countNormalizedPathDepth(b.path);
            if (depthDiff !== 0) {
                return depthDiff;
            }
            return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
        }
    );
    const count: number = sorted.length;
    if (count <= 1) {
        return sorted;
    }

    const { dependents, inDegree, targetIndicesByLower } = buildEventTargetIndex(sorted);
    const renameSourceIndicesByLower: Map<string, number[]> = new Map<string, number[]>();
    const vacatedByRename: Map<number, VacatedRenameState> = new Map<number, VacatedRenameState>();
    for (let i: number = 0; i < count; i += 1) {
        const evt: TargetedSyncEvent | undefined = sorted[i];
        if (evt === undefined || evt.type !== "rename" || evt.oldPath === undefined) {
            continue;
        }
        const oldLower: string = evt.oldPath.toLowerCase();
        addRenameSourceIndex(renameSourceIndicesByLower, oldLower, i);
        vacatedByRename.set(i, {
            candidates: [{ path: evt.oldPath, usedRenames: new Set<number>([i]) }],
            seenLower: new Set<string>([oldLower])
        });
    }

    const edgeKeys: Set<string> = new Set<string>();
    projectVacatedRenamePaths(
        { dependents, edgeKeys, inDegree, renameSourceIndicesByLower, sorted, targetIndicesByLower },
        vacatedByRename
    );

    for (let u: number = 0; u < count; u += 1) {
        const evt: TargetedSyncEvent | undefined = sorted[u];
        if (evt === undefined) {
            continue;
        }
        for (const ancestor of util.getNormalizedFolderLevels(evt.path, false)) {
            const ancestorLower: string = ancestor.toLowerCase();
            for (const aIdx of targetIndicesByLower.get(ancestorLower) ?? []) {
                addGraphEdge(aIdx, u, dependents, inDegree, edgeKeys);
            }
            for (const rIdx of renameSourceIndicesByLower.get(ancestorLower) ?? []) {
                addGraphEdge(rIdx, u, dependents, inDegree, edgeKeys);
            }
        }
        if (evt.type === "rename" && evt.oldPath !== undefined) {
            for (const v of targetIndicesByLower.get(evt.oldPath.toLowerCase()) ?? []) {
                addGraphEdge(u, v, dependents, inDegree, edgeKeys);
            }
        }
    }

    if (edgeKeys.size === 0) {
        return sorted;
    }

    const scheduled: boolean[] = new Array<boolean>(count).fill(false);
    const readyHeap: number[] = [];
    for (let i: number = 0; i < count; i += 1) {
        if ((inDegree[i] ?? 0) === 0) {
            readyHeap.push(i);
        }
    }
    const ordered: TargetedSyncEvent[] = [];
    let fallbackCursor: number = 0;

    for (let step: number = 0; step < count; step += 1) {
        let chosen: number = -1;
        while (readyHeap.length > 0) {
            const candidate: number = popMinHeap(readyHeap);
            if (!scheduled[candidate]) {
                chosen = candidate;
                break;
            }
        }
        if (chosen === -1) {
            while (fallbackCursor < count && scheduled[fallbackCursor]) {
                fallbackCursor += 1;
            }
            if (fallbackCursor >= count) {
                break;
            }
            chosen = fallbackCursor;
        }
        scheduled[chosen] = true;
        const chosenEvt: TargetedSyncEvent | undefined = sorted[chosen];
        if (chosenEvt !== undefined) {
            ordered.push(chosenEvt);
        }
        for (const dep of dependents[chosen] ?? []) {
            if (scheduled[dep]) {
                continue;
            }
            const nextDegree: number = Math.max(0, (inDegree[dep] ?? 0) - 1);
            inDegree[dep] = nextDegree;
            if (nextDegree === 0) {
                pushMinHeap(readyHeap, dep);
            }
        }
    }
    return ordered;
}

export function partitionPhase2FileWaves(
    events: ReadonlyArray<TargetedSyncEvent>,
    movedDirPrefixes: ReadonlyArray<MovedDirPrefix> = []
): TargetedSyncEvent[][] {
    const count: number = events.length;
    if (count === 0) {
        return [];
    }
    if (count === 1) {
        const single: TargetedSyncEvent | undefined = events[0];
        return single !== undefined ? [[single]] : [];
    }

    const { dependents, inDegree, targetIndicesByLower } = buildEventTargetIndex(events);
    const edgeKeys: Set<string> = new Set<string>();
    for (const indices of targetIndicesByLower.values()) {
        for (let k: number = 0; k + 1 < indices.length; k += 1) {
            const prevIdx: number | undefined = indices[k];
            const nextIdx: number | undefined = indices[k + 1];
            if (prevIdx !== undefined && nextIdx !== undefined) {
                addGraphEdge(prevIdx, nextIdx, dependents, inDegree, edgeKeys);
            }
        }
    }
    for (let u: number = 0; u < count; u += 1) {
        const evt: TargetedSyncEvent | undefined = events[u];
        if (evt === undefined || evt.type !== "rename" || evt.oldPath === undefined) {
            continue;
        }
        const resolvedOld: MovedPathResolution = resolveMovedPath(evt.oldPath, movedDirPrefixes);
        if (resolvedOld.matched && resolvedOld.path === evt.path) {
            continue;
        }
        for (const v of targetIndicesByLower.get(resolvedOld.path.toLowerCase()) ?? []) {
            addGraphEdge(u, v, dependents, inDegree, edgeKeys);
        }
    }

    if (edgeKeys.size === 0) {
        return [[...events]];
    }

    const scheduled: boolean[] = new Array<boolean>(count).fill(false);
    const waves: TargetedSyncEvent[][] = [];
    let currentReady: number[] = [];
    for (let i: number = 0; i < count; i += 1) {
        if ((inDegree[i] ?? 0) === 0) {
            currentReady.push(i);
        }
    }
    let remaining: number = count;
    let fallbackCursor: number = 0;

    while (remaining > 0) {
        const waveIndices: number[] = [];
        for (const idx of currentReady) {
            if (!scheduled[idx]) {
                waveIndices.push(idx);
            }
        }
        if (waveIndices.length === 0) {
            while (fallbackCursor < count && scheduled[fallbackCursor]) {
                fallbackCursor += 1;
            }
            if (fallbackCursor >= count) {
                break;
            }
            waveIndices.push(fallbackCursor);
        } else if (waveIndices.length > 1) {
            waveIndices.sort((a: number, b: number): number => a - b);
        }

        const wave: TargetedSyncEvent[] = [];
        for (const idx of waveIndices) {
            scheduled[idx] = true;
            remaining -= 1;
            const evt: TargetedSyncEvent | undefined = events[idx];
            if (evt !== undefined) {
                wave.push(evt);
            }
        }
        const nextReady: number[] = [];
        for (const idx of waveIndices) {
            for (const dep of dependents[idx] ?? []) {
                if (scheduled[dep]) {
                    continue;
                }
                const nextDegree: number = Math.max(0, (inDegree[dep] ?? 0) - 1);
                inDegree[dep] = nextDegree;
                if (nextDegree === 0) {
                    nextReady.push(dep);
                }
            }
        }
        currentReady = nextReady;
        if (wave.length > 0) {
            waves.push(wave);
        }
    }
    return waves;
}

export function remapMovedPath(
    path: string,
    movedDirPrefixes: ReadonlyArray<MovedDirPrefix>,
    startIndex: number = 0
): string {
    return resolveMovedPath(path, movedDirPrefixes, startIndex).path;
}

export function resolveMovedPath(
    path: string,
    movedDirPrefixes: ReadonlyArray<MovedDirPrefix>,
    startIndex: number = 0
): MovedPathResolution {
    const safeStart: number =
        Number.isSafeInteger(startIndex) && startIndex > 0 ? startIndex : 0;
    if (safeStart >= movedDirPrefixes.length) {
        return { matched: false, path };
    }
    let current: string = path;
    let matched: boolean = false;
    for (let i: number = safeStart; i < movedDirPrefixes.length; i += 1) {
        const moved: MovedDirPrefix | undefined = movedDirPrefixes[i];
        if (moved === undefined) {
            continue;
        }
        const suffix: string | null = extractDescendantSuffix(
            current,
            moved.oldPathLower,
            moved.oldSegmentCount
        );
        if (suffix !== null) {
            current = `${moved.newPrefix}${suffix}`;
            matched = true;
        }
    }
    return { matched, path: current };
}

function addGraphEdge(
    from: number,
    to: number,
    dependents: number[][],
    inDegree: number[],
    edgeKeys: Set<string>
): void {
    if (from === to) {
        return;
    }
    const key: string = `${from}:${to}`;
    if (edgeKeys.has(key)) {
        return;
    }
    edgeKeys.add(key);
    dependents[from]?.push(to);
    inDegree[to] = (inDegree[to] ?? 0) + 1;
}

function addRenameSourceIndex(
    renameSourceIndicesByLower: Map<string, number[]>,
    lowerPath: string,
    renameIndex: number
): void {
    const bucket: number[] | undefined = renameSourceIndicesByLower.get(lowerPath);
    if (bucket === undefined) {
        renameSourceIndicesByLower.set(lowerPath, [renameIndex]);
    } else if (!bucket.includes(renameIndex)) {
        bucket.push(renameIndex);
    }
}

function buildEventTargetIndex(
    events: ReadonlyArray<TargetedSyncEvent>
): {
    dependents: number[][];
    inDegree: number[];
    targetIndicesByLower: Map<string, number[]>;
} {
    const targetIndicesByLower: Map<string, number[]> = new Map<string, number[]>();
    const dependents: number[][] = [];
    const inDegree: number[] = [];
    for (let i: number = 0; i < events.length; i += 1) {
        dependents.push([]);
        inDegree.push(0);
        const evt: TargetedSyncEvent | undefined = events[i];
        if (evt === undefined) {
            continue;
        }
        const lower: string = evt.path.toLowerCase();
        const bucket: number[] | undefined = targetIndicesByLower.get(lower);
        if (bucket !== undefined) {
            bucket.push(i);
        } else {
            targetIndicesByLower.set(lower, [i]);
        }
    }
    return { dependents, inDegree, targetIndicesByLower };
}

function expandRenameVacatedCandidate(
    graph: Phase1ProjectionGraph,
    renameIndex: number,
    targetLower: string,
    candidate: VacatedPathCandidate,
    state: VacatedRenameState
): boolean {
    let changed: boolean = false;
    for (const ancestor of util.getNormalizedFolderLevels(candidate.path, false)) {
        const ancestorLower: string = ancestor.toLowerCase();
        const ancestorRenames: number[] | undefined =
            graph.renameSourceIndicesByLower.get(ancestorLower);
        if (ancestorRenames === undefined) {
            continue;
        }
        const suffix: string | null = extractDescendantSuffix(
            candidate.path,
            ancestorLower,
            util.countNormalizedPathDepth(ancestor)
        );
        if (suffix === null) {
            continue;
        }
        for (const rIdx of ancestorRenames) {
            if (rIdx === renameIndex || candidate.usedRenames.has(rIdx)) {
                continue;
            }
            const rEvt: TargetedSyncEvent | undefined = graph.sorted[rIdx];
            if (rEvt === undefined || rEvt.type !== "rename") {
                continue;
            }
            const projected: string = `${rEvt.path}/${suffix}`;
            const projectedLower: string = projected.toLowerCase();
            if (projectedLower === targetLower) {
                continue;
            }
            for (const targetIdx of graph.targetIndicesByLower.get(projectedLower) ?? []) {
                if (targetIdx !== renameIndex && targetIdx !== rIdx) {
                    addGraphEdge(
                        renameIndex,
                        targetIdx,
                        graph.dependents,
                        graph.inDegree,
                        graph.edgeKeys
                    );
                }
            }
            if (
                !state.seenLower.has(projectedLower) &&
                state.candidates.length < MAX_PROJECTED_VACATED_PATHS_PER_RENAME
            ) {
                state.seenLower.add(projectedLower);
                const nextUsed: Set<number> = new Set<number>(candidate.usedRenames);
                nextUsed.add(rIdx);
                state.candidates.push({ path: projected, usedRenames: nextUsed });
                addRenameSourceIndex(graph.renameSourceIndicesByLower, projectedLower, renameIndex);
                changed = true;
            }
        }
    }
    return changed;
}

function extractPreservedFsPath(
    normalizedPath: string,
    rawPath: string
): string | undefined {
    if (rawPath === normalizedPath) {
        return undefined;
    }
    const safeFsPath: string = resolveLocalFsPath(normalizedPath, undefined, rawPath);
    return safeFsPath !== normalizedPath ? safeFsPath : undefined;
}

function isMalformedRawPath(rawPath: string): boolean {
    if (rawPath === "" || util.hasControlChars(rawPath)) {
        return true;
    }
    const trimmed: string = rawPath.normalize("NFC").trim().replace(BACKSLASH_REGEX, "/");
    if (trimmed === "" || trimmed === "/" || DOTS_ONLY_REGEX.test(trimmed)) {
        return true;
    }
    for (const rawSegment of trimmed.split("/")) {
        if (rawSegment === "") {
            continue;
        }
        const trimmedSeg: string = rawSegment.trim();
        if (
            DOTS_ONLY_REGEX.test(trimmedSeg) ||
            FORBIDDEN_PATH_SEGMENTS.has(trimmedSeg.toLowerCase())
        ) {
            return true;
        }
    }
    return false;
}

function popMinHeap(heap: number[]): number {
    const top: number = heap[0] ?? -1;
    const last: number | undefined = heap.pop();
    if (heap.length === 0 || last === undefined) {
        return top;
    }
    heap[0] = last;
    let index: number = 0;
    const length: number = heap.length;
    while (index < length) {
        const left: number = index * 2 + 1;
        const right: number = left + 1;
        let smallest: number = index;
        const leftVal: number | undefined = heap[left];
        const smallestVal: number | undefined = heap[smallest];
        if (
            left < length &&
            leftVal !== undefined &&
            smallestVal !== undefined &&
            leftVal < smallestVal
        ) {
            smallest = left;
        }
        const rightVal: number | undefined = heap[right];
        const nextSmallestVal: number | undefined = heap[smallest];
        if (
            right < length &&
            rightVal !== undefined &&
            nextSmallestVal !== undefined &&
            rightVal < nextSmallestVal
        ) {
            smallest = right;
        }
        if (smallest === index) {
            break;
        }
        const swapA: number | undefined = heap[index];
        const swapB: number | undefined = heap[smallest];
        if (swapA !== undefined && swapB !== undefined) {
            heap[index] = swapB;
            heap[smallest] = swapA;
        }
        index = smallest;
    }
    return top;
}

function projectVacatedRenamePaths(
    graph: Phase1ProjectionGraph,
    vacatedByRename: ReadonlyMap<number, VacatedRenameState>
): void {
    if (vacatedByRename.size === 0) {
        return;
    }
    const maxPasses: number = Math.min(graph.sorted.length, MAX_VACATED_PROJECTION_PASSES);
    for (let pass: number = 0; pass < maxPasses; pass += 1) {
        let changed: boolean = false;
        for (const [renameIndex, state] of vacatedByRename.entries()) {
            const evt: TargetedSyncEvent | undefined = graph.sorted[renameIndex];
            if (evt === undefined) {
                continue;
            }
            const targetLower: string = evt.path.toLowerCase();
            for (let cIdx: number = 0; cIdx < state.candidates.length; cIdx += 1) {
                const candidate: VacatedPathCandidate | undefined = state.candidates[cIdx];
                if (
                    candidate !== undefined &&
                    expandRenameVacatedCandidate(graph, renameIndex, targetLower, candidate, state)
                ) {
                    changed = true;
                }
            }
        }
        if (!changed) {
            break;
        }
    }
}

function pushMinHeap(heap: number[], value: number): void {
    heap.push(value);
    let index: number = heap.length - 1;
    while (index > 0) {
        const parent: number = (index - 1) >> 1;
        const parentVal: number | undefined = heap[parent];
        const currentVal: number | undefined = heap[index];
        if (parentVal === undefined || currentVal === undefined || parentVal <= currentVal) {
            break;
        }
        heap[parent] = currentVal;
        heap[index] = parentVal;
        index = parent;
    }
}
