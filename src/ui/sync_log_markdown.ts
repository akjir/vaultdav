import { redactSensitiveText } from "../log";
import type {
    ActiveConflictItem,
    SyncLogEvent,
    SyncRunRecord,
    SyncRunSummary
} from "../types";
import { util } from "../utilities";
import {
    addSafeBytes,
    computeRunEventStats,
    formatDuration,
    getConflictResolutionLabel,
    getEventKindLabel,
    getRunStatusMeta,
    normalizeVisibleVaultPath,
    resolveRunTransferBytes,
    toSafeCount,
    type TransferByteTotals
} from "./sync_log_model";
import { formatTimestamp } from "./ui_utils";

export const MAX_MARKDOWN_CONFLICTS: number = 500;
export const MAX_MARKDOWN_EVENTS: number = 500;

const MARKDOWN_INLINE_ESCAPES: ReadonlyMap<string, string> = new Map<
    string,
    string
>([
    ["<", "&lt;"],
    [">", "&gt;"],
    ["\\", "\\\\"],
    ["[[", "\\[\\["],
    ["](", "\\]("],
    ["][", "\\]["],
    ["]]", "\\]\\]"]
]);
const MARKDOWN_INLINE_TOKEN_REGEX: RegExp = /\\|\[\[|\]\]|\]\(|\]\[|[<>]/g;
const WHITESPACE_RUN_REGEX: RegExp = /\s+/g;

export function formatRunSummaryMarkdown(
    run: SyncRunRecord | null,
    activeConflicts: ReadonlyArray<ActiveConflictItem>,
    configDir: string = ""
): string {
    const lines: string[] = ["# VaultDAV sync summary"];
    if (run === null) {
        lines.push("", "No sync runs recorded yet.");
    } else {
        appendRunMarkdownSection(lines, run, configDir);
    }
    appendActiveConflictsMarkdownSection(lines, activeConflicts, configDir);
    return lines.join("\n");
}

function appendActiveConflictsMarkdownSection(
    lines: string[],
    activeConflicts: ReadonlyArray<ActiveConflictItem>,
    configDir: string
): void {
    const safeConflicts: ActiveConflictItem[] = [];
    for (const item of activeConflicts) {
        if (
            !util.isExcludedPath(item.conflictPath, configDir) &&
            !util.isExcludedPath(item.originalPath, configDir)
        ) {
            safeConflicts.push(item);
        }
    }
    if (safeConflicts.length === 0) {
        return;
    }
    const visibleConflicts: number = Math.min(
        safeConflicts.length,
        MAX_MARKDOWN_CONFLICTS
    );
    lines.push("", `## Active conflict copies (${safeConflicts.length})`);
    for (let i: number = 0; i < visibleConflicts; i += 1) {
        const item: ActiveConflictItem | undefined = safeConflicts[i];
        if (item === undefined) {
            continue;
        }
        const conflictPath: string = sanitizeMarkdownInline(item.conflictPath);
        const originalPath: string = sanitizeMarkdownInline(item.originalPath);
        const timestampUtc: string = sanitizeMarkdownInline(item.timestampUtc);
        lines.push(
            `- ${conflictPath} (original: ${originalPath}, ${timestampUtc})`
        );
    }
    const omittedConflicts: number = safeConflicts.length - visibleConflicts;
    if (omittedConflicts > 0) {
        lines.push(
            "",
            `Note: ${omittedConflicts} additional conflict copies omitted.`
        );
    }
}

function appendRunMarkdownSection(
    lines: string[],
    run: SyncRunRecord,
    configDir: string
): void {
    const summary: SyncRunSummary = run.summary;
    const bytes: TransferByteTotals = resolveRunTransferBytes(run);
    const statusLabel: string = getRunStatusMeta(run).label;
    const uploadedCount: number = toSafeCount(summary.uploaded);
    const downloadedCount: number = toSafeCount(summary.downloaded);
    const conflictsResolved: number = toSafeCount(summary.conflictsResolved);
    const conflictsKeepBoth: number = toSafeCount(summary.conflictsKeepBoth);
    const conflictsNewestWins: number = toSafeCount(
        summary.conflictsNewestWins
    );
    const conflictsIdentical: number = toSafeCount(summary.conflictsIdentical);
    const conflictsInteractive: number = toSafeCount(
        summary.conflictsInteractive
    );
    const deletedLocal: number = toSafeCount(summary.deletedLocal);
    const deletedLocalDirs: number = toSafeCount(summary.deletedLocalDirs);
    const deletedRemote: number = toSafeCount(summary.deletedRemote);
    const deletedRemoteDirs: number = toSafeCount(summary.deletedRemoteDirs);
    const totalDeleted: number = addSafeBytes(
        addSafeBytes(deletedLocal, deletedLocalDirs),
        addSafeBytes(deletedRemote, deletedRemoteDirs)
    );
    const totalDirsCreated: number = addSafeBytes(
        summary.dirsCreatedLocal,
        summary.dirsCreatedRemote
    );
    const warningsCount: number = toSafeCount(summary.warnings);
    const errorsCount: number = toSafeCount(summary.errors);
    const collapsedCount: number = toSafeCount(run.collapsedCount);
    const safeTrigger: string = sanitizeMarkdownInline(String(run.trigger));

    lines.push(
        "",
        `- Status: ${statusLabel}`,
        `- Finished: ${formatTimestamp(run.finishedAt)}`,
        `- Trigger: ${safeTrigger}`,
        `- Duration: ${formatDuration(run.durationMs)}`,
        `- Uploaded: ${uploadedCount} (${util.formatByteSize(bytes.uploaded)})`,
        `- Downloaded: ${downloadedCount} (${util.formatByteSize(bytes.downloaded)})`,
        `- Conflicts: ${conflictsResolved} (keep both: ${conflictsKeepBoth}, newest wins: ${conflictsNewestWins}, interactive: ${conflictsInteractive}, identical: ${conflictsIdentical})`,
        `- Deleted: ${totalDeleted} (local files: ${deletedLocal}, remote files: ${deletedRemote}, local folders: ${deletedLocalDirs}, remote folders: ${deletedRemoteDirs})`,
        `- Folders created: ${totalDirsCreated}`,
        `- Warnings: ${warningsCount}`,
        `- Errors: ${errorsCount}`
    );
    if (collapsedCount > 1) {
        lines.push(`- Consecutive no-op checks: ${collapsedCount}`);
    }

    let truncatedEvents: number = 0;
    if (run.events.length > 0) {
        const visibleEvents: number = Math.min(
            run.events.length,
            MAX_MARKDOWN_EVENTS
        );
        truncatedEvents = run.events.length - visibleEvents;
        lines.push("", "## Events");
        for (let i: number = 0; i < visibleEvents; i += 1) {
            const event: SyncLogEvent | undefined = run.events[i];
            if (event !== undefined) {
                lines.push(formatEventMarkdownLine(event, configDir));
            }
        }
    }

    const totalOmittedEvents: number = addSafeBytes(
        toSafeCount(run.omittedEvents),
        truncatedEvents
    );
    if (totalOmittedEvents > 0) {
        const omittedCritical: boolean =
            truncatedEvents > 0 ||
            computeRunEventStats(run).hasOmittedCritical;
        lines.push(
            "",
            omittedCritical
                ? `Note: ${totalOmittedEvents} additional event(s) omitted.`
                : `Note: ${totalOmittedEvents} additional routine event(s) omitted.`
        );
    }
}

function escapeMarkdownInlineToken(token: string): string {
    return MARKDOWN_INLINE_ESCAPES.get(token) ?? token;
}

function formatEventMarkdownLine(
    event: SyncLogEvent,
    configDir: string
): string {
    const label: string = getEventKindLabel(event.kind);
    const parts: string[] = [`- [${label}]`];
    if (event.path !== undefined && event.path !== "") {
        parts.push(sanitizeMarkdownPath(event.path, configDir));
    }
    if (event.resolution !== undefined) {
        const resText: string | null = getConflictResolutionLabel(
            event.resolution
        );
        if (resText !== null) {
            parts.push(`(${resText})`);
        }
    }
    if (event.conflictCopyPath !== undefined && event.conflictCopyPath !== "") {
        parts.push(
            `-> ${sanitizeMarkdownPath(event.conflictCopyPath, configDir)}`
        );
    }
    if (event.size !== undefined) {
        parts.push(`[${util.formatByteSize(event.size)}]`);
    }
    if (event.message !== undefined && event.message !== "") {
        const safeMessage: string = sanitizeMarkdownInline(event.message);
        if (safeMessage !== "") {
            parts.push(`: ${safeMessage}`);
        }
    }
    return parts.join(" ");
}

function sanitizeMarkdownInline(value: string): string {
    const redacted: string = redactSensitiveText(value);
    const flattened: string = stripAndFlattenControlChars(redacted)
        .replace(WHITESPACE_RUN_REGEX, " ")
        .trim();
    return flattened.replace(
        MARKDOWN_INLINE_TOKEN_REGEX,
        escapeMarkdownInlineToken
    );
}

function sanitizeMarkdownPath(path: string, configDir: string): string {
    const normalized: string | null = normalizeVisibleVaultPath(
        path,
        configDir
    );
    if (normalized === null) {
        return "(excluded path)";
    }
    return sanitizeMarkdownInline(normalized);
}

function stripAndFlattenControlChars(value: string): string {
    let result: string = "";
    let changed: boolean = false;
    let sliceStart: number = 0;
    for (let i: number = 0; i < value.length; i += 1) {
        const code: number = value.charCodeAt(i);
        const isLineBreakOrTab: boolean =
            code === 9 ||
            code === 10 ||
            code === 13 ||
            code === 0x2028 ||
            code === 0x2029;
        const isOtherControl: boolean =
            (code <= 0x1f && !isLineBreakOrTab) || code === 0x7f;
        if (isLineBreakOrTab || isOtherControl) {
            changed = true;
            if (i > sliceStart) {
                result += value.slice(sliceStart, i);
            }
            if (isLineBreakOrTab) {
                result += " ";
            }
            sliceStart = i + 1;
        }
    }
    if (!changed) {
        return value;
    }
    if (sliceStart < value.length) {
        result += value.slice(sliceStart);
    }
    return result;
}
