import { type TAbstractFile, TFile, TFolder } from "obsidian";
import { isCriticalRun, isNoopRun } from "../sync/history";
import { addSafeNonNegativeInt } from "../sync/storage";
import type {
    ActiveConflictItem,
    SyncLogEvent,
    SyncRunRecord
} from "../types";
import { util } from "../utilities";
import {
    getCompactRunSummaryText,
    getRunStatusMeta,
    normalizeRunSummaryMetrics
} from "./sync_log_format";
import { formatTimestamp } from "./ui_utils";

export {
    addSafeNonNegativeInt as addSafeBytes,
    normalizeRunSummaryMetrics
};

export interface AutoFollowCheckOptions {
    activeEventFilter: SyncLogFilter;
    activeRunFilter: SyncRunFilter;
    eventSearchQuery: string;
    filteredRuns?: ReadonlyArray<SyncRunRecord>;
    getHaystack?: (run: SyncRunRecord) => string;
    isEventSearchFocused: boolean;
    lastLatestRunId: string | null;
    lastLatestVisibleRunId?: string | null;
    queryLower: string;
    runs: ReadonlyArray<SyncRunRecord>;
    selectedRunId: string | null;
}

export interface EventFilterCounts {
    all: number;
    conflicts: number;
    deletions: number;
    downloads: number;
    folders: number;
    issues: number;
    renames: number;
    uploads: number;
}

export interface FilterChipSpec {
    id: SyncLogFilter;
    label: string;
}

export interface RunEventStats {
    counts: Readonly<EventFilterCounts>;
    hasOmittedCritical: boolean;
}

export interface RunFilterChipSpec {
    id: SyncRunFilter;
    label: string;
}

export interface RunFilterCounts {
    all: number;
    changes: number;
    issues: number;
}

export type SyncLogFilter =
    | "all"
    | "conflicts"
    | "deletions"
    | "downloads"
    | "folders"
    | "issues"
    | "renames"
    | "uploads";

export type SyncRunFilter = "all" | "changes" | "issues";

export const CONFLICT_MARKER_REGEX: RegExp = /\.conflict-/i;
export const CONFLICT_PAGE_SIZE: number = 10;
export const EVENT_PAGE_SIZE: number = 50;
export const FILTER_CHIPS: ReadonlyArray<FilterChipSpec> = Object.freeze([
    { id: "all", label: "All" },
    { id: "conflicts", label: "Conflicts" },
    { id: "issues", label: "Errors & warnings" },
    { id: "uploads", label: "Uploads" },
    { id: "downloads", label: "Downloads" },
    { id: "renames", label: "Renames" },
    { id: "deletions", label: "Deletions" },
    { id: "folders", label: "Folders" }
]);
export const RUN_FILTER_CHIPS: ReadonlyArray<RunFilterChipSpec> = Object.freeze(
    [
        { id: "all", label: "All" },
        { id: "changes", label: "Changes" },
        { id: "issues", label: "Issues" }
    ]
);
export const RUN_PAGE_SIZE: number = 20;
export const SYNC_LOG_VIEW_TYPE: string = "vaultdav-sync-log";

export function buildRunSearchHaystack(run: SyncRunRecord): string {
    const parts: string[] = [
        formatTimestamp(run.finishedAt),
        getRunStatusMeta(run).label,
        run.trigger,
        getCompactRunSummaryText(run)
    ];
    for (const event of run.events) {
        if (event.path !== undefined && event.path !== "") {
            parts.push(event.path);
        }
        if (event.oldPath !== undefined && event.oldPath !== "") {
            parts.push(event.oldPath);
        }
        if (
            event.conflictCopyPath !== undefined &&
            event.conflictCopyPath !== ""
        ) {
            parts.push(event.conflictCopyPath);
        }
        if (event.message !== undefined && event.message !== "") {
            parts.push(event.message);
        }
    }
    return parts.join("\0").toLowerCase();
}

export function collectActiveConflicts(
    files: ReadonlyArray<TFile>,
    configDir: string = ""
): ActiveConflictItem[] {
    const normalizedConfigDirLower: string =
        configDir === ""
            ? ""
            : util.normalizeVaultPath(configDir).toLowerCase();
    if (configDir !== "" && normalizedConfigDirLower === "") {
        return [];
    }
    const conflicts: ActiveConflictItem[] = [];
    for (const file of files) {
        if (
            file === null ||
            file === undefined ||
            typeof file.path !== "string" ||
            !CONFLICT_MARKER_REGEX.test(file.path)
        ) {
            continue;
        }
        const normalizedPath: string = util.normalizeVaultPath(file.path);
        if (
            normalizedPath === "" ||
            util.isExcludedNormalizedPath(
                normalizedPath,
                normalizedConfigDirLower
            )
        ) {
            continue;
        }
        const parsed: { originalPath: string; timestampUtc: string } | null =
            util.parseConflictCopyPath(normalizedPath);
        if (
            parsed === null ||
            util.isExcludedNormalizedPath(
                parsed.originalPath,
                normalizedConfigDirLower
            )
        ) {
            continue;
        }
        const stat: { mtime: number; size: number } | null | undefined =
            file.stat;
        const mtime: number =
            stat !== undefined &&
            stat !== null &&
            Number.isFinite(stat.mtime) &&
            stat.mtime > 0
                ? Math.floor(stat.mtime)
                : 0;
        const size: number =
            stat !== undefined &&
            stat !== null &&
            Number.isFinite(stat.size) &&
            stat.size > 0
                ? Math.floor(stat.size)
                : 0;
        conflicts.push({
            conflictPath: normalizedPath,
            mtime,
            originalPath: parsed.originalPath,
            size,
            timestampUtc: parsed.timestampUtc
        });
    }
    conflicts.sort((a: ActiveConflictItem, b: ActiveConflictItem): number => {
        if (b.mtime !== a.mtime) {
            return b.mtime - a.mtime;
        }
        return a.conflictPath < b.conflictPath
            ? -1
            : a.conflictPath > b.conflictPath
              ? 1
              : 0;
    });
    return conflicts;
}

export function computeRunEventStats(run: SyncRunRecord): RunEventStats {
    let conflicts: number = 0;
    let deletions: number = 0;
    let downloads: number = 0;
    let folders: number = 0;
    let issues: number = 0;
    let renames: number = 0;
    let uploads: number = 0;

    for (const event of run.events) {
        switch (event.kind) {
            case "conflict":
                conflicts += 1;
                break;
            case "error":
            case "warning":
                issues += 1;
                break;
            case "upload":
                uploads += 1;
                break;
            case "download":
                downloads += 1;
                break;
            case "rename_local":
                renames += 1;
                break;
            case "delete_local":
            case "delete_remote":
                deletions += 1;
                break;
            case "create_local_dir":
            case "create_remote_dir":
                folders += 1;
                break;
            default:
                break;
        }
    }

    const summaryCritical: number = addSafeNonNegativeInt(
        addSafeNonNegativeInt(run.summary.conflictsResolved, run.summary.errors),
        run.summary.warnings
    );
    return {
        counts: {
            all: run.events.length,
            conflicts,
            deletions,
            downloads,
            folders,
            issues,
            renames,
            uploads
        },
        hasOmittedCritical: conflicts + issues < summaryCritical
    };
}

export function computeRunFilterCounts(
    runs: ReadonlyArray<SyncRunRecord>
): RunFilterCounts {
    let changes: number = 0;
    let issues: number = 0;
    for (const run of runs) {
        if (!isNoopRun(run)) {
            changes += 1;
        }
        if (isCriticalRun(run)) {
            issues += 1;
        }
    }
    return {
        all: runs.length,
        changes,
        issues
    };
}

export function findSelectedRun(
    runs: ReadonlyArray<SyncRunRecord>,
    selectedRunId: string | null
): SyncRunRecord | null {
    if (runs.length === 0) {
        return null;
    }
    if (selectedRunId !== null) {
        const matched: SyncRunRecord | undefined = runs.find(
            (run: SyncRunRecord): boolean => run.id === selectedRunId
        );
        if (matched !== undefined) {
            return matched;
        }
    }
    return runs[0] ?? null;
}

export function isVaultFileHandle(
    candidate: TAbstractFile | null
): candidate is TFile {
    if (candidate === null || typeof candidate !== "object") {
        return false;
    }
    if (candidate instanceof TFolder) {
        return false;
    }
    if (
        ("children" in candidate &&
            Array.isArray((candidate as { children?: unknown }).children)) ||
        typeof (candidate as { isRoot?: unknown }).isRoot === "function"
    ) {
        return false;
    }
    if (candidate instanceof TFile) {
        return true;
    }
    return typeof candidate.path === "string" && candidate.path !== "";
}

export function matchesEventFilter(
    event: SyncLogEvent,
    filter: SyncLogFilter,
    queryLower: string
): boolean {
    switch (filter) {
        case "all":
            break;
        case "conflicts":
            if (event.kind !== "conflict") {
                return false;
            }
            break;
        case "issues":
            if (event.kind !== "error" && event.kind !== "warning") {
                return false;
            }
            break;
        case "uploads":
            if (event.kind !== "upload") {
                return false;
            }
            break;
        case "downloads":
            if (event.kind !== "download") {
                return false;
            }
            break;
        case "renames":
            if (event.kind !== "rename_local") {
                return false;
            }
            break;
        case "deletions":
            if (
                event.kind !== "delete_local" &&
                event.kind !== "delete_remote"
            ) {
                return false;
            }
            break;
        case "folders":
            if (
                event.kind !== "create_local_dir" &&
                event.kind !== "create_remote_dir"
            ) {
                return false;
            }
            break;
        default: {
            const exhaustive: never = filter;
            return exhaustive;
        }
    }
    if (queryLower === "") {
        return true;
    }
    if (
        event.path !== undefined &&
        event.path.toLowerCase().includes(queryLower)
    ) {
        return true;
    }
    if (
        event.oldPath !== undefined &&
        event.oldPath.toLowerCase().includes(queryLower)
    ) {
        return true;
    }
    if (
        event.conflictCopyPath !== undefined &&
        event.conflictCopyPath.toLowerCase().includes(queryLower)
    ) {
        return true;
    }
    return (
        event.message !== undefined &&
        event.message.toLowerCase().includes(queryLower)
    );
}

export function matchesRunFilter(
    run: SyncRunRecord,
    filter: SyncRunFilter,
    queryLower: string,
    precomputedHaystack?: string | ((run: SyncRunRecord) => string)
): boolean {
    switch (filter) {
        case "all":
            break;
        case "changes":
            if (isNoopRun(run)) {
                return false;
            }
            break;
        case "issues":
            if (!isCriticalRun(run)) {
                return false;
            }
            break;
        default: {
            const exhaustive: never = filter;
            return exhaustive;
        }
    }
    if (queryLower === "") {
        return true;
    }
    if (precomputedHaystack !== undefined) {
        const haystack: string =
            typeof precomputedHaystack === "function"
                ? precomputedHaystack(run)
                : precomputedHaystack;
        return haystack.includes(queryLower);
    }
    if (formatTimestamp(run.finishedAt).toLowerCase().includes(queryLower)) {
        return true;
    }
    if (getRunStatusMeta(run).label.toLowerCase().includes(queryLower)) {
        return true;
    }
    if (run.trigger.toLowerCase().includes(queryLower)) {
        return true;
    }
    if (getCompactRunSummaryText(run).toLowerCase().includes(queryLower)) {
        return true;
    }
    for (const event of run.events) {
        if (matchesEventFilter(event, "all", queryLower)) {
            return true;
        }
    }
    return false;
}

export function normalizeVisibleVaultPath(
    path: string,
    configDir: string
): string | null {
    const normalized: string = util.normalizeVaultPath(path);
    if (normalized === "" || util.isExcludedPath(normalized, configDir)) {
        return null;
    }
    return normalized;
}

export function resolveNextSelectedRunId(
    filteredRuns: ReadonlyArray<SyncRunRecord>,
    selectedRunId: string | null,
    resetScroll: boolean,
    visibleRunLimit: number
): string | null {
    if (filteredRuns.length === 0) {
        return null;
    }
    if (resetScroll) {
        const visibleEnd: number = Math.min(filteredRuns.length, visibleRunLimit);
        if (selectedRunId !== null) {
            for (let i: number = 0; i < visibleEnd; i += 1) {
                if (filteredRuns[i]?.id === selectedRunId) {
                    return selectedRunId;
                }
            }
        }
        return filteredRuns[0]?.id ?? null;
    }
    return findSelectedRun(filteredRuns, selectedRunId)?.id ?? null;
}

export function shouldAutoFollowLatestRun(
    options: AutoFollowCheckOptions
): boolean {
    const previousLatestId: string | null =
        options.lastLatestVisibleRunId !== undefined
            ? options.lastLatestVisibleRunId
            : options.lastLatestRunId;
    const newestVisibleRun: SyncRunRecord | undefined =
        options.filteredRuns !== undefined
            ? options.filteredRuns[0]
            : options.runs.find((run: SyncRunRecord): boolean =>
                  matchesRunFilter(
                      run,
                      options.activeRunFilter,
                      options.queryLower,
                      options.getHaystack
                  )
              );
    if (
        newestVisibleRun === undefined ||
        previousLatestId === null ||
        newestVisibleRun.id === previousLatestId ||
        options.selectedRunId !== previousLatestId
    ) {
        return false;
    }
    const isInspectingEvents: boolean =
        options.isEventSearchFocused ||
        options.eventSearchQuery.trim() !== "" ||
        options.activeEventFilter !== "all";
    if (!isInspectingEvents || options.selectedRunId === null) {
        return true;
    }
    const selectedStillVisible: boolean =
        options.filteredRuns !== undefined
            ? options.filteredRuns.some(
                  (run: SyncRunRecord): boolean =>
                      run.id === options.selectedRunId
              )
            : options.runs.some(
                  (run: SyncRunRecord): boolean =>
                      run.id === options.selectedRunId &&
                      matchesRunFilter(
                          run,
                          options.activeRunFilter,
                          options.queryLower,
                          options.getHaystack
                      )
              );
    return !selectedStillVisible;
}
