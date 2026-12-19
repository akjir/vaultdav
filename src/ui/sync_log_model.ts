import { type TAbstractFile, TFile, TFolder } from "obsidian";
import { isCriticalRun, isNoopRun } from "../sync/history";
import { addSafeNonNegativeInt } from "../sync/storage";
import type {
    ActiveConflictItem,
    ConflictResolutionMode,
    SyncEventKind,
    SyncLogEvent,
    SyncRunRecord,
    SyncRunSummary
} from "../types";
import { util } from "../utilities";
import { formatTimestamp, parseSafeDate } from "./ui_utils";

export { addSafeNonNegativeInt as addSafeBytes };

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

export interface NormalizedRunSummaryMetrics {
    bytes: TransferByteTotals;
    collapsedCount: number;
    conflictsIdentical: number;
    conflictsInteractive: number;
    conflictsKeepBoth: number;
    conflictsNewestWins: number;
    conflictsResolved: number;
    deletedLocal: number;
    deletedLocalDirs: number;
    deletedRemote: number;
    deletedRemoteDirs: number;
    deletedTotal: number;
    dirsCreatedTotal: number;
    downloaded: number;
    errors: number;
    renamedLocal: number;
    uploaded: number;
    warnings: number;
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

export interface RunStatusMeta {
    badgeCls: string;
    label: string;
}

export interface SummaryPillSpec {
    badgeCls: string;
    label: string;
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

export interface TransferByteTotals {
    downloaded: number;
    uploaded: number;
}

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

const CONFLICT_RESOLUTION_LABELS: Readonly<
    Record<ConflictResolutionMode, string>
> = Object.freeze({
    identical: "Local and remote contents matched (no copy created)",
    interactive_local: "Kept local version",
    interactive_merged: "Saved merged version",
    interactive_remote: "Kept remote version",
    keep_both: "Conflict copy created",
    newest_wins_local: "Local version overwrote remote",
    newest_wins_remote: "Remote version overwrote local"
});
const EVENT_KIND_BADGE_CLASSES: Readonly<Record<SyncEventKind, string>> =
    Object.freeze({
        conflict: "vaultdav-log-badge-warning",
        create_local_dir: "vaultdav-log-badge-muted",
        create_remote_dir: "vaultdav-log-badge-muted",
        delete_local: "vaultdav-log-badge-danger",
        delete_remote: "vaultdav-log-badge-danger",
        download: "vaultdav-log-badge-info",
        error: "vaultdav-log-badge-danger",
        rename_local: "vaultdav-log-badge-info",
        upload: "vaultdav-log-badge-success",
        warning: "vaultdav-log-badge-warning"
    });
const EVENT_KIND_LABELS: Readonly<Record<SyncEventKind, string>> =
    Object.freeze({
        conflict: "Conflict",
        create_local_dir: "Local folder",
        create_remote_dir: "Remote folder",
        delete_local: "Deleted locally",
        delete_remote: "Deleted remotely",
        download: "Downloaded",
        error: "Error",
        rename_local: "Renamed locally",
        upload: "Uploaded",
        warning: "Warning"
    });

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

export function buildSummaryPills(run: SyncRunRecord): SummaryPillSpec[] {
    const metrics: NormalizedRunSummaryMetrics = normalizeRunSummaryMetrics(run);
    const pills: SummaryPillSpec[] = [];

    if (metrics.uploaded > 0) {
        pills.push({
            badgeCls: "vaultdav-log-badge-success",
            label: `${metrics.uploaded} uploaded (${util.formatByteSize(metrics.bytes.uploaded)})`
        });
    } else if (metrics.bytes.uploaded > 0) {
        pills.push({
            badgeCls: "vaultdav-log-badge-success",
            label: `Uploaded ${util.formatByteSize(metrics.bytes.uploaded)}`
        });
    }
    if (metrics.downloaded > 0) {
        pills.push({
            badgeCls: "vaultdav-log-badge-info",
            label: `${metrics.downloaded} downloaded (${util.formatByteSize(metrics.bytes.downloaded)})`
        });
    } else if (metrics.bytes.downloaded > 0) {
        pills.push({
            badgeCls: "vaultdav-log-badge-info",
            label: `Downloaded ${util.formatByteSize(metrics.bytes.downloaded)}`
        });
    }
    if (metrics.renamedLocal > 0) {
        pills.push({
            badgeCls: "vaultdav-log-badge-info",
            label: `${metrics.renamedLocal} renamed`
        });
    }
    if (metrics.conflictsResolved > 0) {
        pills.push({
            badgeCls: "vaultdav-log-badge-warning",
            label:
                metrics.conflictsResolved === 1
                    ? "1 conflict"
                    : `${metrics.conflictsResolved} conflicts`
        });
    }
    if (metrics.deletedTotal > 0) {
        pills.push({
            badgeCls: "vaultdav-log-badge-danger",
            label: `${metrics.deletedTotal} deleted`
        });
    }
    if (metrics.dirsCreatedTotal > 0) {
        pills.push({
            badgeCls: "vaultdav-log-badge-muted",
            label:
                metrics.dirsCreatedTotal === 1
                    ? "1 folder"
                    : `${metrics.dirsCreatedTotal} folders`
        });
    }
    if (metrics.warnings > 0) {
        pills.push({
            badgeCls: "vaultdav-log-badge-warning",
            label:
                metrics.warnings === 1
                    ? "1 warning"
                    : `${metrics.warnings} warnings`
        });
    }
    if (metrics.errors > 0) {
        pills.push({
            badgeCls: "vaultdav-log-badge-danger",
            label:
                metrics.errors === 1 ? "1 error" : `${metrics.errors} errors`
        });
    }
    return pills;
}

export function calculateTotalTransferBytes(
    runs: ReadonlyArray<SyncRunRecord>
): TransferByteTotals {
    let downloaded: number = 0;
    let uploaded: number = 0;
    for (const run of runs) {
        const bytes: TransferByteTotals = resolveRunTransferBytes(run);
        downloaded = addSafeNonNegativeInt(downloaded, bytes.downloaded);
        uploaded = addSafeNonNegativeInt(uploaded, bytes.uploaded);
    }
    return { downloaded, uploaded };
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

export function formatDateGroupLabel(
    timestampMs: number,
    nowMs: number = Date.now()
): string {
    const date: Date | null = parseSafeDate(timestampMs);
    if (date === null) {
        return "Unknown date";
    }
    const today: Date | null = parseSafeDate(nowMs);
    if (today !== null) {
        if (
            date.getFullYear() === today.getFullYear() &&
            date.getMonth() === today.getMonth() &&
            date.getDate() === today.getDate()
        ) {
            return "Today";
        }
        const yesterday: Date = new Date(
            today.getFullYear(),
            today.getMonth(),
            today.getDate() - 1
        );
        if (
            date.getFullYear() === yesterday.getFullYear() &&
            date.getMonth() === yesterday.getMonth() &&
            date.getDate() === yesterday.getDate()
        ) {
            return "Yesterday";
        }
    }
    const yyyy: string = String(date.getFullYear()).padStart(4, "0");
    const mm: string = String(date.getMonth() + 1).padStart(2, "0");
    const dd: string = String(date.getDate()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd}`;
}

export function formatDuration(durationMs: number): string {
    if (!Number.isFinite(durationMs) || durationMs <= 0) {
        return "0 ms";
    }
    const safeMs: number = Math.floor(durationMs);
    if (safeMs < 1000) {
        return `${safeMs} ms`;
    }
    const totalSeconds: number = safeMs / 1000;
    if (totalSeconds < 59.95) {
        return `${totalSeconds.toFixed(1)} s`;
    }
    const roundedSeconds: number = Math.round(totalSeconds);
    const minutes: number = Math.floor(roundedSeconds / 60);
    const seconds: number = roundedSeconds % 60;
    return `${minutes}m ${seconds}s`;
}

export function formatTimeOfDay(timestampMs: number): string {
    const date: Date | null = parseSafeDate(timestampMs);
    if (date === null) {
        return "Unknown time";
    }
    const hh: string = String(date.getHours()).padStart(2, "0");
    const min: string = String(date.getMinutes()).padStart(2, "0");
    const ss: string = String(date.getSeconds()).padStart(2, "0");
    return `${hh}:${min}:${ss}`;
}

export function getCompactRunSummaryText(run: SyncRunRecord): string {
    if (isNoopRun(run)) {
        const collapsedCount: number = toSafeCount(run.collapsedCount);
        return collapsedCount > 1
            ? `No changes (${collapsedCount} checks)`
            : "No changes";
    }
    const metrics: NormalizedRunSummaryMetrics = normalizeRunSummaryMetrics(run);
    const parts: string[] = [];

    if (metrics.uploaded > 0) {
        parts.push(
            `${metrics.uploaded} up (${util.formatByteSize(metrics.bytes.uploaded)})`
        );
    } else if (metrics.bytes.uploaded > 0) {
        parts.push(`up ${util.formatByteSize(metrics.bytes.uploaded)}`);
    }
    if (metrics.downloaded > 0) {
        parts.push(
            `${metrics.downloaded} down (${util.formatByteSize(metrics.bytes.downloaded)})`
        );
    } else if (metrics.bytes.downloaded > 0) {
        parts.push(`down ${util.formatByteSize(metrics.bytes.downloaded)}`);
    }
    if (metrics.renamedLocal > 0) {
        parts.push(`${metrics.renamedLocal} renamed`);
    }
    if (metrics.conflictsResolved > 0) {
        parts.push(
            metrics.conflictsResolved === 1
                ? "1 conflict"
                : `${metrics.conflictsResolved} conflicts`
        );
    }
    if (metrics.deletedTotal > 0) {
        parts.push(`${metrics.deletedTotal} deleted`);
    }
    if (metrics.dirsCreatedTotal > 0) {
        parts.push(
            metrics.dirsCreatedTotal === 1
                ? "1 folder"
                : `${metrics.dirsCreatedTotal} folders`
        );
    }
    if (metrics.warnings > 0) {
        parts.push(
            metrics.warnings === 1 ? "1 warning" : `${metrics.warnings} warnings`
        );
    }
    if (metrics.errors > 0) {
        parts.push(
            metrics.errors === 1 ? "1 error" : `${metrics.errors} errors`
        );
    }
    if (parts.length === 0) {
        if (run.status === "failed") {
            return "Sync failed";
        }
        if (run.status === "cancelled") {
            return "Sync cancelled";
        }
        return "No changes";
    }
    return parts.join(" · ");
}

export function getConflictResolutionLabel(
    resolution: ConflictResolutionMode
): string | null {
    return Object.hasOwn(CONFLICT_RESOLUTION_LABELS, resolution)
        ? CONFLICT_RESOLUTION_LABELS[resolution]
        : null;
}

export function getEventKindBadgeClass(kind: SyncEventKind): string {
    return Object.hasOwn(EVENT_KIND_BADGE_CLASSES, kind)
        ? EVENT_KIND_BADGE_CLASSES[kind]
        : "vaultdav-log-badge-muted";
}

export function getEventKindLabel(kind: SyncEventKind): string {
    return Object.hasOwn(EVENT_KIND_LABELS, kind)
        ? EVENT_KIND_LABELS[kind]
        : "Unknown";
}

export function getRunStatusMeta(run: SyncRunRecord): RunStatusMeta {
    if (run.status === "failed") {
        return { badgeCls: "vaultdav-log-badge-danger", label: "Failed" };
    }
    if (run.status === "cancelled") {
        return { badgeCls: "vaultdav-log-badge-muted", label: "Cancelled" };
    }
    if (run.status === "partial" || toSafeCount(run.summary.errors) > 0) {
        return { badgeCls: "vaultdav-log-badge-danger", label: "Errors" };
    }
    if (toSafeCount(run.summary.conflictsResolved) > 0) {
        return { badgeCls: "vaultdav-log-badge-warning", label: "Conflicts" };
    }
    if (toSafeCount(run.summary.warnings) > 0) {
        return { badgeCls: "vaultdav-log-badge-warning", label: "Warnings" };
    }
    if (isNoopRun(run)) {
        return { badgeCls: "vaultdav-log-badge-muted", label: "No changes" };
    }
    return { badgeCls: "vaultdav-log-badge-success", label: "Synced" };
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
    const pathMatch: boolean =
        event.path !== undefined &&
        event.path.toLowerCase().includes(queryLower);
    const oldPathMatch: boolean =
        event.oldPath !== undefined &&
        event.oldPath.toLowerCase().includes(queryLower);
    const conflictCopyMatch: boolean =
        event.conflictCopyPath !== undefined &&
        event.conflictCopyPath.toLowerCase().includes(queryLower);
    const messageMatch: boolean =
        event.message !== undefined &&
        event.message.toLowerCase().includes(queryLower);
    return pathMatch || oldPathMatch || conflictCopyMatch || messageMatch;
}

export function matchesRunFilter(
    run: SyncRunRecord,
    filter: SyncRunFilter,
    queryLower: string,
    precomputedHaystack?: string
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
        return precomputedHaystack.includes(queryLower);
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

export function normalizeRunSummaryMetrics(
    run: SyncRunRecord
): NormalizedRunSummaryMetrics {
    const summary: SyncRunSummary = run.summary;
    const bytes: TransferByteTotals = resolveRunTransferBytes(run);
    const deletedLocal: number = toSafeCount(summary.deletedLocal);
    const deletedLocalDirs: number = toSafeCount(summary.deletedLocalDirs);
    const deletedRemote: number = toSafeCount(summary.deletedRemote);
    const deletedRemoteDirs: number = toSafeCount(summary.deletedRemoteDirs);
    return {
        bytes,
        collapsedCount: toSafeCount(run.collapsedCount),
        conflictsIdentical: toSafeCount(summary.conflictsIdentical),
        conflictsInteractive: toSafeCount(summary.conflictsInteractive),
        conflictsKeepBoth: toSafeCount(summary.conflictsKeepBoth),
        conflictsNewestWins: toSafeCount(summary.conflictsNewestWins),
        conflictsResolved: toSafeCount(summary.conflictsResolved),
        deletedLocal,
        deletedLocalDirs,
        deletedRemote,
        deletedRemoteDirs,
        deletedTotal: addSafeNonNegativeInt(
            addSafeNonNegativeInt(deletedLocal, deletedLocalDirs),
            addSafeNonNegativeInt(deletedRemote, deletedRemoteDirs)
        ),
        dirsCreatedTotal: addSafeNonNegativeInt(
            summary.dirsCreatedLocal,
            summary.dirsCreatedRemote
        ),
        downloaded: toSafeCount(summary.downloaded),
        errors: toSafeCount(summary.errors),
        renamedLocal: toSafeCount(summary.renamedLocal),
        uploaded: toSafeCount(summary.uploaded),
        warnings: toSafeCount(summary.warnings)
    };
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

export function resolveRunTransferBytes(run: SyncRunRecord): TransferByteTotals {
    let uploaded: number = addSafeNonNegativeInt(0, run.summary.bytesUploaded);
    let downloaded: number = addSafeNonNegativeInt(
        0,
        run.summary.bytesDownloaded
    );
    const needsUploadFallback: boolean =
        uploaded === 0 &&
        (toSafeCount(run.summary.uploaded) > 0 ||
            toSafeCount(run.summary.conflictsResolved) > 0);
    const needsDownloadFallback: boolean =
        downloaded === 0 &&
        (toSafeCount(run.summary.downloaded) > 0 ||
            toSafeCount(run.summary.conflictsResolved) > 0);

    if (
        (needsUploadFallback || needsDownloadFallback) &&
        run.events.length > 0
    ) {
        const fallback: TransferByteTotals = accumulateLegacyEventBytes(
            run.events
        );
        if (needsUploadFallback && fallback.uploaded > 0) {
            uploaded = fallback.uploaded;
        }
        if (needsDownloadFallback && fallback.downloaded > 0) {
            downloaded = fallback.downloaded;
        }
    }
    return { downloaded, uploaded };
}

export function toSafeCount(value: number): number {
    if (!Number.isFinite(value) || value <= 0) {
        return 0;
    }
    return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value));
}

function accumulateLegacyEventBytes(
    events: ReadonlyArray<SyncLogEvent>
): TransferByteTotals {
    let uploaded: number = 0;
    let downloaded: number = 0;
    for (const event of events) {
        if (event.size === undefined) {
            continue;
        }
        if (event.kind === "upload") {
            uploaded = addSafeNonNegativeInt(uploaded, event.size);
        } else if (event.kind === "download") {
            downloaded = addSafeNonNegativeInt(downloaded, event.size);
        } else if (event.kind === "conflict") {
            const direction: "download" | "none" | "upload" =
                getConflictTransferDirection(event.resolution);
            if (direction === "upload") {
                uploaded = addSafeNonNegativeInt(uploaded, event.size);
            } else if (direction === "download") {
                downloaded = addSafeNonNegativeInt(downloaded, event.size);
            }
        }
    }
    return { downloaded, uploaded };
}

function getConflictTransferDirection(
    resolution: ConflictResolutionMode | undefined
): "download" | "none" | "upload" {
    if (
        resolution === "interactive_local" ||
        resolution === "interactive_merged" ||
        resolution === "keep_both" ||
        resolution === "newest_wins_local"
    ) {
        return "upload";
    }
    if (
        resolution === "identical" ||
        resolution === "interactive_remote" ||
        resolution === "newest_wins_remote"
    ) {
        return "download";
    }
    return "none";
}
