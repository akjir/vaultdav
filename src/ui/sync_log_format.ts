import { isNoopRun } from "../sync/history";
import { addSafeNonNegativeInt } from "../sync/storage";
import type {
    ConflictResolutionMode,
    SyncEventKind,
    SyncLogEvent,
    SyncRunRecord,
    SyncRunSummary
} from "../types";
import { util } from "../utilities";
import { parseSafeDate } from "./ui_utils";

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

export interface RunStatusMeta {
    badgeCls: string;
    label: string;
}

export interface SummaryPillSpec {
    badgeCls: string;
    label: string;
}

export interface TransferByteTotals {
    downloaded: number;
    uploaded: number;
}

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

export function buildSummaryPills(run: SyncRunRecord): SummaryPillSpec[] {
    const pills: SummaryPillSpec[] = [];
    visitSummaryEntries(
        normalizeRunSummaryMetrics(run),
        false,
        (badgeCls: string, label: string): void => {
            pills.push({ badgeCls, label });
        }
    );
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
    const parts: string[] = [];
    visitSummaryEntries(
        normalizeRunSummaryMetrics(run),
        true,
        (_badgeCls: string, label: string): void => {
            parts.push(label);
        }
    );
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

export function resolveRunTransferBytes(run: SyncRunRecord): TransferByteTotals {
    const uploaded: number = addSafeNonNegativeInt(0, run.summary.bytesUploaded);
    const downloaded: number = addSafeNonNegativeInt(
        0,
        run.summary.bytesDownloaded
    );
    if (uploaded > 0 || downloaded > 0 || run.events.length === 0) {
        return { downloaded, uploaded };
    }
    const needsUploadFallback: boolean =
        toSafeCount(run.summary.uploaded) > 0 ||
        toSafeCount(run.summary.conflictsResolved) > 0;
    const needsDownloadFallback: boolean =
        toSafeCount(run.summary.downloaded) > 0 ||
        toSafeCount(run.summary.conflictsResolved) > 0;
    if (!needsUploadFallback && !needsDownloadFallback) {
        return { downloaded, uploaded };
    }
    const fallback: TransferByteTotals = accumulateLegacyEventBytes(run.events);
    return {
        downloaded: needsDownloadFallback ? fallback.downloaded : 0,
        uploaded: needsUploadFallback ? fallback.uploaded : 0
    };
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

function formatPluralCount(
    count: number,
    singular: string,
    plural: string
): string {
    return count === 1 ? `1 ${singular}` : `${count} ${plural}`;
}

function formatTransferSummary(
    count: number,
    bytes: number,
    countSuffix: string,
    bytesOnlyPrefix: string
): string | null {
    if (count > 0) {
        return `${count} ${countSuffix} (${util.formatByteSize(bytes)})`;
    }
    if (bytes > 0) {
        return `${bytesOnlyPrefix} ${util.formatByteSize(bytes)}`;
    }
    return null;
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

function visitSummaryEntries(
    metrics: NormalizedRunSummaryMetrics,
    compact: boolean,
    onEntry: (badgeCls: string, label: string) => void
): void {
    const uploadLabel: string | null = formatTransferSummary(
        metrics.uploaded,
        metrics.bytes.uploaded,
        compact ? "up" : "uploaded",
        compact ? "up" : "Uploaded"
    );
    if (uploadLabel !== null) {
        onEntry("vaultdav-log-badge-success", uploadLabel);
    }
    const downloadLabel: string | null = formatTransferSummary(
        metrics.downloaded,
        metrics.bytes.downloaded,
        compact ? "down" : "downloaded",
        compact ? "down" : "Downloaded"
    );
    if (downloadLabel !== null) {
        onEntry("vaultdav-log-badge-info", downloadLabel);
    }
    if (metrics.renamedLocal > 0) {
        onEntry("vaultdav-log-badge-info", `${metrics.renamedLocal} renamed`);
    }
    if (metrics.conflictsResolved > 0) {
        onEntry(
            "vaultdav-log-badge-warning",
            formatPluralCount(metrics.conflictsResolved, "conflict", "conflicts")
        );
    }
    if (metrics.deletedTotal > 0) {
        onEntry("vaultdav-log-badge-danger", `${metrics.deletedTotal} deleted`);
    }
    if (metrics.dirsCreatedTotal > 0) {
        onEntry(
            "vaultdav-log-badge-muted",
            formatPluralCount(metrics.dirsCreatedTotal, "folder", "folders")
        );
    }
    if (metrics.warnings > 0) {
        onEntry(
            "vaultdav-log-badge-warning",
            formatPluralCount(metrics.warnings, "warning", "warnings")
        );
    }
    if (metrics.errors > 0) {
        onEntry(
            "vaultdav-log-badge-danger",
            formatPluralCount(metrics.errors, "error", "errors")
        );
    }
}
