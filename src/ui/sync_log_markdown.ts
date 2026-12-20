import { redactSensitiveText } from "../log";
import { addSafeNonNegativeInt } from "../sync/storage";
import type {
    ActiveConflictItem,
    ConfigSyncOptions,
    SyncLogEvent,
    SyncRunRecord
} from "../types";
import { util } from "../utilities";
import {
    formatDuration,
    getConflictResolutionLabel,
    getEventKindLabel,
    getRunStatusMeta,
    type NormalizedRunSummaryMetrics,
    normalizeRunSummaryMetrics,
    toSafeCount
} from "./sync_log_format";
import { computeRunEventStats } from "./sync_log_model";
import { formatTimestamp } from "./ui_utils";

interface NormalizedMarkdownConflict {
    conflictPath: string;
    originalPath: string;
    timestampUtc: string;
}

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
    ["][[", "\\]\\[\\["],
    ["]]", "\\]\\]"]
]);
const MARKDOWN_INLINE_TOKEN_REGEX: RegExp =
    /\\|\[\[|\]\]|\]\(|\]\[\[|\]\[|[<>]/g;
const WHITESPACE_RUN_REGEX: RegExp = /\s+/g;

export function formatRunSummaryMarkdown(
    run: SyncRunRecord | null,
    activeConflicts: ReadonlyArray<ActiveConflictItem>,
    configDir: string = "",
    configSyncOptions?: ConfigSyncOptions
): string {
    const lines: string[] = ["# VaultDAV sync summary"];
    const normalizedConfigDirLower: string | null =
        normalizeConfigDirLower(configDir);
    if (run === null) {
        lines.push("", "No sync runs recorded yet.");
    } else {
        appendRunMarkdownSection(
            lines,
            run,
            normalizedConfigDirLower,
            configSyncOptions
        );
    }
    appendActiveConflictsMarkdownSection(
        lines,
        activeConflicts,
        normalizedConfigDirLower
    );
    return lines.join("\n");
}

function appendActiveConflictsMarkdownSection(
    lines: string[],
    activeConflicts: ReadonlyArray<ActiveConflictItem>,
    normalizedConfigDirLower: string | null
): void {
    if (normalizedConfigDirLower === null) {
        return;
    }
    const safeConflicts: NormalizedMarkdownConflict[] = [];
    for (const item of activeConflicts) {
        const normalizedConflictPath: string = util.normalizeVaultPath(
            item.conflictPath
        );
        const normalizedOriginalPath: string = util.normalizeVaultPath(
            item.originalPath
        );
        if (
            normalizedConflictPath === "" ||
            normalizedOriginalPath === "" ||
            util.isExcludedNormalizedPath(
                normalizedConflictPath,
                normalizedConfigDirLower
            ) ||
            util.isExcludedNormalizedPath(
                normalizedOriginalPath,
                normalizedConfigDirLower
            )
        ) {
            continue;
        }
        safeConflicts.push({
            conflictPath: normalizedConflictPath,
            originalPath: normalizedOriginalPath,
            timestampUtc: item.timestampUtc
        });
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
        const item: NormalizedMarkdownConflict | undefined = safeConflicts[i];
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
    normalizedConfigDirLower: string | null,
    configSyncOptions?: ConfigSyncOptions
): void {
    const metrics: NormalizedRunSummaryMetrics = normalizeRunSummaryMetrics(run);
    const statusLabel: string = getRunStatusMeta(run).label;
    const safeTrigger: string = sanitizeMarkdownInline(String(run.trigger));

    lines.push(
        "",
        `- Status: ${statusLabel}`,
        `- Finished: ${formatTimestamp(run.finishedAt)}`,
        `- Trigger: ${safeTrigger}`,
        `- Duration: ${formatDuration(run.durationMs)}`,
        `- Uploaded: ${metrics.uploaded} (${util.formatByteSize(metrics.bytes.uploaded)})`,
        `- Downloaded: ${metrics.downloaded} (${util.formatByteSize(metrics.bytes.downloaded)})`,
        `- Conflicts: ${metrics.conflictsResolved} (keep both: ${metrics.conflictsKeepBoth}, newest wins: ${metrics.conflictsNewestWins}, interactive: ${metrics.conflictsInteractive}, identical: ${metrics.conflictsIdentical})`,
        `- Deleted: ${metrics.deletedTotal} (local files: ${metrics.deletedLocal}, remote files: ${metrics.deletedRemote}, local folders: ${metrics.deletedLocalDirs}, remote folders: ${metrics.deletedRemoteDirs})`,
        `- Folders created: ${metrics.dirsCreatedTotal}`,
        `- Warnings: ${metrics.warnings}`,
        `- Errors: ${metrics.errors}`
    );
    if (metrics.renamedLocal > 0) {
        lines.push(`- Renamed locally: ${metrics.renamedLocal}`);
    }
    if (metrics.collapsedCount > 1) {
        lines.push(`- Consecutive no-op checks: ${metrics.collapsedCount}`);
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
                lines.push(
                    formatEventMarkdownLine(
                        event,
                        normalizedConfigDirLower,
                        configSyncOptions
                    )
                );
            }
        }
    }

    const totalOmittedEvents: number = addSafeNonNegativeInt(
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
    normalizedConfigDirLower: string | null,
    configSyncOptions?: ConfigSyncOptions
): string {
    const label: string = getEventKindLabel(event.kind);
    const parts: string[] = [`- [${label}]`];
    if (event.path !== undefined && event.path !== "") {
        parts.push(
            sanitizeMarkdownPath(
                event.path,
                normalizedConfigDirLower,
                configSyncOptions
            )
        );
    }
    if (
        event.kind === "rename_local" &&
        event.oldPath !== undefined &&
        event.oldPath !== ""
    ) {
        parts.push(
            `(from ${sanitizeMarkdownPath(event.oldPath, normalizedConfigDirLower, configSyncOptions)})`
        );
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
            `-> ${sanitizeMarkdownPath(event.conflictCopyPath, normalizedConfigDirLower, configSyncOptions)}`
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

function isStrippedControlCode(code: number): boolean {
    return (
        code <= 0x1f ||
        (code >= 0x7f && code <= 0x9f) ||
        code === 0x061c ||
        code === 0x200e ||
        code === 0x200f ||
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069)
    );
}

function normalizeConfigDirLower(configDir: string): string | null {
    if (configDir === "") {
        return "";
    }
    const normalized: string = util.normalizeVaultPath(configDir).toLowerCase();
    return normalized === "" ? null : normalized;
}

function sanitizeMarkdownInline(value: string): string {
    const flattened: string = stripAndFlattenControlChars(value)
        .replace(WHITESPACE_RUN_REGEX, " ")
        .trim();
    const redacted: string = redactSensitiveText(flattened);
    return redacted.replace(
        MARKDOWN_INLINE_TOKEN_REGEX,
        escapeMarkdownInlineToken
    );
}

function sanitizeMarkdownPath(
    path: string,
    normalizedConfigDirLower: string | null,
    configSyncOptions?: ConfigSyncOptions
): string {
    if (normalizedConfigDirLower === null) {
        return "(excluded path)";
    }
    const normalized: string = util.normalizeVaultPath(path);
    if (
        normalized === "" ||
        util.isExcludedNormalizedPath(
            normalized,
            normalizedConfigDirLower,
            undefined,
            configSyncOptions
        )
    ) {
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
            code === 0x85 ||
            code === 0x2028 ||
            code === 0x2029;
        const isStripped: boolean =
            !isLineBreakOrTab && isStrippedControlCode(code);
        if (isLineBreakOrTab || isStripped) {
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
