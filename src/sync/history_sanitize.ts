import { redactSensitiveText } from "../log";
import type {
    ConflictResolutionMode,
    SyncEventKind,
    SyncLogEvent,
    SyncRunRecord,
    SyncRunStatus,
    SyncRunSummary,
    SyncRunTrigger
} from "../types";
import { util } from "../utilities";
import {
    addSafeNonNegativeInt,
    isPlainRecord,
    readOwn,
    sanitizePositiveTimestamp
} from "./storage";

interface LegacyTransferByteTotals {
    bytesDownloaded: number;
    bytesUploaded: number;
}

export const CURRENT_HISTORY_VERSION: number = 1;
export const MAX_EVENT_MESSAGE_LENGTH: number = 500;
export const MAX_EVENTS_PER_RUN: number = 500;

const EVENT_PRIORITIES: Readonly<Record<SyncEventKind, number>> = Object.freeze(
    {
        conflict: 1,
        create_local_dir: 5,
        create_remote_dir: 5,
        delete_local: 3,
        delete_remote: 3,
        download: 4,
        error: 1,
        rename_local: 4,
        upload: 4,
        warning: 2
    }
);
const LEGACY_DOWNLOAD_RESOLUTIONS: ReadonlySet<string> =
    new Set<ConflictResolutionMode>([
        "identical",
        "interactive_remote",
        "newest_wins_remote"
    ]);
const LEGACY_UPLOAD_RESOLUTIONS: ReadonlySet<string> =
    new Set<ConflictResolutionMode>([
        "interactive_local",
        "interactive_merged",
        "keep_both",
        "newest_wins_local"
    ]);
const MAX_EVENT_PRIORITY: number = 5;
const MAX_RAW_EVENT_MESSAGE_LENGTH: number = 16_384;
const MAX_RUN_ID_LENGTH: number = 64;
const VALID_EVENT_KINDS: ReadonlySet<string> = new Set<SyncEventKind>([
    "conflict",
    "create_local_dir",
    "create_remote_dir",
    "delete_local",
    "delete_remote",
    "download",
    "error",
    "rename_local",
    "upload",
    "warning"
]);
const VALID_RESOLUTIONS: ReadonlySet<string> = new Set<ConflictResolutionMode>([
    "identical",
    "interactive_local",
    "interactive_merged",
    "interactive_remote",
    "keep_both",
    "newest_wins_local",
    "newest_wins_remote"
]);
const VALID_RUN_STATUSES: ReadonlySet<string> = new Set<SyncRunStatus>([
    "cancelled",
    "failed",
    "partial",
    "success"
]);
const VALID_RUN_TRIGGERS: ReadonlySet<string> = new Set<SyncRunTrigger>([
    "auto",
    "manual"
]);
const WHITESPACE_CHAR_REGEX: RegExp = /\s/;

export function bucketEventsByPriority(
    events: ReadonlyArray<SyncLogEvent>,
    perBucketLimit: number,
    cloneItems: boolean
): SyncLogEvent[][] {
    const buckets: SyncLogEvent[][] = [[], [], [], [], []];
    for (const event of events) {
        const bucket: SyncLogEvent[] | undefined =
            buckets[getEventPriority(event.kind) - 1];
        if (bucket !== undefined && bucket.length < perBucketLimit) {
            bucket.push(cloneItems ? cloneLogEvent(event) : event);
        }
    }
    return buckets;
}

export function capRunEvents(
    events: ReadonlyArray<SyncLogEvent>,
    maxEvents: number = MAX_EVENTS_PER_RUN
): { events: SyncLogEvent[]; omittedEvents: number } {
    const safeMax: number =
        Number.isFinite(maxEvents) && maxEvents >= 0
            ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(maxEvents))
            : MAX_EVENTS_PER_RUN;
    if (safeMax === 0) {
        return {
            events: [],
            omittedEvents: events.length
        };
    }
    if (events.length <= safeMax) {
        return {
            events: events.map((event: SyncLogEvent) => cloneLogEvent(event)),
            omittedEvents: 0
        };
    }
    const buckets: SyncLogEvent[][] = bucketEventsByPriority(
        events,
        safeMax,
        true
    );
    const kept: SyncLogEvent[] = drainPriorityBuckets(buckets, safeMax);
    return {
        events: kept,
        omittedEvents: events.length - kept.length
    };
}

export function cloneRunRecord(run: SyncRunRecord): SyncRunRecord {
    const copy: SyncRunRecord = {
        collapsedCount: run.collapsedCount,
        detailsPruned: run.detailsPruned,
        durationMs: run.durationMs,
        events: run.events.map((event: SyncLogEvent) => cloneLogEvent(event)),
        finishedAt: run.finishedAt,
        id: run.id,
        omittedEvents: run.omittedEvents,
        startedAt: run.startedAt,
        status: run.status,
        summary: cloneRunSummary(run.summary),
        trigger: run.trigger
    };
    if (run.firstCollapsedAt !== undefined) {
        copy.firstCollapsedAt = run.firstCollapsedAt;
    }
    return copy;
}

export function createEmptyRunSummary(): SyncRunSummary {
    return {
        bytesDownloaded: 0,
        bytesUploaded: 0,
        conflictsIdentical: 0,
        conflictsInteractive: 0,
        conflictsKeepBoth: 0,
        conflictsNewestWins: 0,
        conflictsResolved: 0,
        deletedLocal: 0,
        deletedLocalDirs: 0,
        deletedRemote: 0,
        deletedRemoteDirs: 0,
        dirsCreatedLocal: 0,
        dirsCreatedRemote: 0,
        downloaded: 0,
        errors: 0,
        renamedLocal: 0,
        uploaded: 0,
        warnings: 0
    };
}

export function drainPriorityBuckets(
    buckets: ReadonlyArray<ReadonlyArray<SyncLogEvent>>,
    maxCount: number
): SyncLogEvent[] {
    const kept: SyncLogEvent[] = [];
    for (const bucket of buckets) {
        const remaining: number = maxCount - kept.length;
        if (remaining <= 0) {
            break;
        }
        appendBucketItems(kept, bucket, remaining);
        if (bucket.length > remaining) {
            break;
        }
    }
    return kept;
}

export function isCriticalRun(run: SyncRunRecord): boolean {
    return (
        run.status === "failed" ||
        run.status === "partial" ||
        run.summary.conflictsResolved > 0 ||
        run.summary.errors > 0 ||
        run.summary.warnings > 0
    );
}

export function isNoopRun(run: SyncRunRecord): boolean {
    const summary: SyncRunSummary = run.summary;
    return (
        run.status === "success" &&
        !run.detailsPruned &&
        summary.bytesDownloaded === 0 &&
        summary.bytesUploaded === 0 &&
        summary.conflictsIdentical === 0 &&
        summary.conflictsInteractive === 0 &&
        summary.conflictsKeepBoth === 0 &&
        summary.conflictsNewestWins === 0 &&
        summary.conflictsResolved === 0 &&
        summary.deletedLocal === 0 &&
        summary.deletedLocalDirs === 0 &&
        summary.deletedRemote === 0 &&
        summary.deletedRemoteDirs === 0 &&
        summary.dirsCreatedLocal === 0 &&
        summary.dirsCreatedRemote === 0 &&
        summary.downloaded === 0 &&
        summary.errors === 0 &&
        summary.renamedLocal === 0 &&
        summary.uploaded === 0 &&
        summary.warnings === 0 &&
        run.events.length === 0 &&
        run.omittedEvents === 0
    );
}

export function sanitizeRunRecord(raw: unknown): SyncRunRecord | null {
    if (!isPlainRecord(raw)) {
        return null;
    }
    const runId: string = sanitizeRunId(readOwn(raw, "id"));
    const startedAt: number = sanitizePositiveTimestamp(
        readOwn(raw, "startedAt")
    );
    const finishedAt: number = sanitizePositiveTimestamp(
        readOwn(raw, "finishedAt")
    );
    if (runId === "" || finishedAt === 0) {
        return null;
    }
    const safeStartedAt: number = startedAt > 0 ? startedAt : finishedAt;
    const rawStatus: unknown = readOwn(raw, "status");
    const status: SyncRunStatus = isSyncRunStatus(rawStatus)
        ? rawStatus
        : "success";
    const rawTrigger: unknown = readOwn(raw, "trigger");
    const trigger: SyncRunTrigger = isSyncRunTrigger(rawTrigger)
        ? rawTrigger
        : "manual";
    const rawSummaryVal: unknown = readOwn(raw, "summary");
    const rawSummaryObj: Record<string, unknown> | null = isPlainRecord(
        rawSummaryVal
    )
        ? rawSummaryVal
        : null;
    const hasExplicitBytesUploaded: boolean =
        rawSummaryObj !== null && Object.hasOwn(rawSummaryObj, "bytesUploaded");
    const hasExplicitBytesDownloaded: boolean =
        rawSummaryObj !== null &&
        Object.hasOwn(rawSummaryObj, "bytesDownloaded");
    const summary: SyncRunSummary = sanitizeRunSummary(rawSummaryObj);
    const rawEventsVal: unknown = readOwn(raw, "events");
    const rawEvents: unknown[] = Array.isArray(rawEventsVal)
        ? rawEventsVal
        : [];

    let orderedEvents: SyncLogEvent[] = [];
    let buckets: SyncLogEvent[][] | null = null;
    let validEventCount: number = 0;
    const legacyTotals: LegacyTransferByteTotals = {
        bytesDownloaded: 0,
        bytesUploaded: 0
    };

    for (const item of rawEvents) {
        if (!isPlainRecord(item)) {
            continue;
        }
        const rawKindVal: unknown = readOwn(item, "kind");
        if (!isSyncEventKind(rawKindVal)) {
            continue;
        }
        validEventCount += 1;
        if (!hasExplicitBytesUploaded || !hasExplicitBytesDownloaded) {
            accumulateLegacyTransferBytes(item, rawKindVal, legacyTotals);
        }
        if (buckets === null) {
            if (validEventCount <= MAX_EVENTS_PER_RUN) {
                orderedEvents.push(sanitizeLogEventFromRecord(item, rawKindVal));
                continue;
            }
            buckets = bucketEventsByPriority(
                orderedEvents,
                MAX_EVENTS_PER_RUN,
                false
            );
            orderedEvents = [];
        }
        const targetBucket: SyncLogEvent[] | undefined =
            buckets[getEventPriority(rawKindVal) - 1];
        if (
            targetBucket !== undefined &&
            targetBucket.length < MAX_EVENTS_PER_RUN
        ) {
            targetBucket.push(sanitizeLogEventFromRecord(item, rawKindVal));
        }
    }

    if (!hasExplicitBytesUploaded) {
        summary.bytesUploaded = legacyTotals.bytesUploaded;
    }
    if (!hasExplicitBytesDownloaded) {
        summary.bytesDownloaded = legacyTotals.bytesDownloaded;
    }

    const keptEvents: SyncLogEvent[] =
        buckets === null
            ? orderedEvents
            : drainPriorityBuckets(buckets, MAX_EVENTS_PER_RUN);
    const newlyOmitted: number = Math.max(
        0,
        validEventCount - keptEvents.length
    );
    const existingOmitted: number = sanitizeNonNegativeInt(
        readOwn(raw, "omittedEvents"),
        0
    );
    const collapsedCount: number = Math.max(
        1,
        sanitizeNonNegativeInt(readOwn(raw, "collapsedCount"), 1)
    );
    const durationMs: number = sanitizeNonNegativeInt(
        readOwn(raw, "durationMs"),
        Math.max(0, finishedAt - safeStartedAt)
    );
    const run: SyncRunRecord = {
        collapsedCount,
        detailsPruned: readOwn(raw, "detailsPruned") === true,
        durationMs,
        events: keptEvents,
        finishedAt,
        id: runId,
        omittedEvents: addSafeNonNegativeInt(existingOmitted, newlyOmitted),
        startedAt: safeStartedAt,
        status,
        summary,
        trigger
    };
    const firstCollapsedAt: number = sanitizePositiveTimestamp(
        readOwn(raw, "firstCollapsedAt")
    );
    if (collapsedCount > 1 && firstCollapsedAt > 0) {
        run.firstCollapsedAt = Math.min(firstCollapsedAt, safeStartedAt);
    }
    return run;
}

function accumulateLegacyTransferBytes(
    item: Readonly<Record<string, unknown>>,
    kind: SyncEventKind,
    totals: LegacyTransferByteTotals
): void {
    const eventBytes: number = sanitizeNonNegativeInt(readOwn(item, "size"), 0);
    if (eventBytes <= 0) {
        return;
    }
    if (kind === "upload") {
        totals.bytesUploaded = addSafeNonNegativeInt(
            totals.bytesUploaded,
            eventBytes
        );
        return;
    }
    if (kind === "download") {
        totals.bytesDownloaded = addSafeNonNegativeInt(
            totals.bytesDownloaded,
            eventBytes
        );
        return;
    }
    if (kind !== "conflict") {
        return;
    }
    const rawResolution: unknown = readOwn(item, "resolution");
    if (
        typeof rawResolution === "string" &&
        LEGACY_UPLOAD_RESOLUTIONS.has(rawResolution)
    ) {
        totals.bytesUploaded = addSafeNonNegativeInt(
            totals.bytesUploaded,
            eventBytes
        );
    } else if (
        typeof rawResolution === "string" &&
        LEGACY_DOWNLOAD_RESOLUTIONS.has(rawResolution)
    ) {
        totals.bytesDownloaded = addSafeNonNegativeInt(
            totals.bytesDownloaded,
            eventBytes
        );
    }
}

function appendBucketItems(
    target: SyncLogEvent[],
    bucket: ReadonlyArray<SyncLogEvent>,
    limit: number
): void {
    const count: number = Math.min(bucket.length, limit);
    for (let i: number = 0; i < count; i += 1) {
        const item: SyncLogEvent | undefined = bucket[i];
        if (item !== undefined) {
            target.push(item);
        }
    }
}

function cloneLogEvent(event: SyncLogEvent): SyncLogEvent {
    const copy: SyncLogEvent = {
        kind: event.kind
    };
    if (event.path !== undefined) {
        copy.path = event.path;
    }
    if (event.oldPath !== undefined) {
        copy.oldPath = event.oldPath;
    }
    if (event.conflictCopyPath !== undefined) {
        copy.conflictCopyPath = event.conflictCopyPath;
    }
    if (event.isDirectory !== undefined) {
        copy.isDirectory = event.isDirectory;
    }
    if (event.message !== undefined) {
        copy.message = event.message;
    }
    if (event.resolution !== undefined) {
        copy.resolution = event.resolution;
    }
    if (event.size !== undefined) {
        copy.size = event.size;
    }
    return copy;
}

function cloneRunSummary(summary: SyncRunSummary): SyncRunSummary {
    return {
        bytesDownloaded: summary.bytesDownloaded,
        bytesUploaded: summary.bytesUploaded,
        conflictsIdentical: summary.conflictsIdentical,
        conflictsInteractive: summary.conflictsInteractive,
        conflictsKeepBoth: summary.conflictsKeepBoth,
        conflictsNewestWins: summary.conflictsNewestWins,
        conflictsResolved: summary.conflictsResolved,
        deletedLocal: summary.deletedLocal,
        deletedLocalDirs: summary.deletedLocalDirs,
        deletedRemote: summary.deletedRemote,
        deletedRemoteDirs: summary.deletedRemoteDirs,
        dirsCreatedLocal: summary.dirsCreatedLocal,
        dirsCreatedRemote: summary.dirsCreatedRemote,
        downloaded: summary.downloaded,
        errors: summary.errors,
        renamedLocal: summary.renamedLocal,
        uploaded: summary.uploaded,
        warnings: summary.warnings
    };
}

function flattenMessageControlChars(value: string): string {
    if (!util.hasControlChars(value)) {
        return value;
    }
    const parts: string[] = [];
    let spanStart: number = 0;
    for (let i: number = 0; i < value.length; i += 1) {
        const code: number = value.charCodeAt(i);
        if (code > 0x1f && code !== 0x7f) {
            continue;
        }
        if (i > spanStart) {
            parts.push(value.slice(spanStart, i));
        }
        if (code === 10 || code === 13 || code === 9) {
            parts.push(" ");
        }
        spanStart = i + 1;
    }
    if (spanStart < value.length) {
        parts.push(value.slice(spanStart));
    }
    return parts.join("");
}

function getEventPriority(kind: unknown): number {
    if (!isSyncEventKind(kind)) {
        return MAX_EVENT_PRIORITY;
    }
    return EVENT_PRIORITIES[kind];
}

function isConflictResolutionMode(
    value: unknown
): value is ConflictResolutionMode {
    return typeof value === "string" && VALID_RESOLUTIONS.has(value);
}

function isSyncEventKind(value: unknown): value is SyncEventKind {
    return typeof value === "string" && VALID_EVENT_KINDS.has(value);
}

function isSyncRunStatus(value: unknown): value is SyncRunStatus {
    return typeof value === "string" && VALID_RUN_STATUSES.has(value);
}

function isSyncRunTrigger(value: unknown): value is SyncRunTrigger {
    return typeof value === "string" && VALID_RUN_TRIGGERS.has(value);
}

function redactBoundedText(
    raw: string,
    flattenControls: boolean = false
): string {
    const wasBounded: boolean = raw.length > MAX_RAW_EVENT_MESSAGE_LENGTH;
    const boundedRaw: string = wasBounded
        ? sliceUtf16Safe(raw, MAX_RAW_EVENT_MESSAGE_LENGTH)
        : raw;
    const prepared: string = flattenControls
        ? flattenMessageControlChars(boundedRaw)
        : boundedRaw;
    const redacted: string = redactSensitiveText(prepared);
    return wasBounded ? redactTruncatedUrlAuthority(redacted) : redacted;
}

function redactTruncatedUrlAuthority(text: string): string {
    const lastSchemeSep: number = text.lastIndexOf("://");
    if (lastSchemeSep === -1) {
        return text;
    }
    const authorityStart: number = lastSchemeSep + 3;
    for (let i: number = authorityStart; i < text.length; i += 1) {
        const code: number = text.charCodeAt(i);
        if (
            code === 47 ||
            code === 63 ||
            code === 35 ||
            code === 32 ||
            (code >= 9 && code <= 13) ||
            (code >= 128 && WHITESPACE_CHAR_REGEX.test(text.charAt(i)))
        ) {
            return text;
        }
    }
    return `${text.slice(0, authorityStart)}[REDACTED]`;
}

function sanitizeEventMessage(raw: unknown): string | undefined {
    if (typeof raw !== "string") {
        return undefined;
    }
    const trimmed: string = redactBoundedText(raw, true).trim();
    if (trimmed === "") {
        return undefined;
    }
    if (trimmed.length > MAX_EVENT_MESSAGE_LENGTH) {
        return `${sliceUtf16Safe(trimmed, MAX_EVENT_MESSAGE_LENGTH - 3)}...`;
    }
    return trimmed;
}

function sanitizeLogEventFromRecord(
    raw: Readonly<Record<string, unknown>>,
    kind: SyncEventKind
): SyncLogEvent {
    const event: SyncLogEvent = { kind };
    const rawPath: unknown = readOwn(raw, "path");
    if (typeof rawPath === "string") {
        const normPath: string = util.normalizeVaultPath(rawPath);
        if (normPath !== "") {
            event.path = normPath;
        }
    }
    const rawOldPath: unknown = readOwn(raw, "oldPath");
    if (typeof rawOldPath === "string") {
        const normOldPath: string = util.normalizeVaultPath(rawOldPath);
        if (normOldPath !== "") {
            event.oldPath = normOldPath;
        }
    }
    const rawConflictPath: unknown = readOwn(raw, "conflictCopyPath");
    if (typeof rawConflictPath === "string") {
        const normConflictPath: string =
            util.normalizeVaultPath(rawConflictPath);
        if (normConflictPath !== "") {
            event.conflictCopyPath = normConflictPath;
        }
    }
    const rawIsDir: unknown = readOwn(raw, "isDirectory");
    if (typeof rawIsDir === "boolean") {
        event.isDirectory = rawIsDir;
    }
    const safeMessage: string | undefined = sanitizeEventMessage(
        readOwn(raw, "message")
    );
    if (safeMessage !== undefined) {
        event.message = safeMessage;
    }
    const rawResolution: unknown = readOwn(raw, "resolution");
    if (isConflictResolutionMode(rawResolution)) {
        event.resolution = rawResolution;
    }
    const rawSize: unknown = readOwn(raw, "size");
    if (
        typeof rawSize === "number" &&
        Number.isFinite(rawSize) &&
        rawSize >= 0 &&
        rawSize <= Number.MAX_SAFE_INTEGER
    ) {
        event.size = Math.floor(rawSize);
    }
    return event;
}

function sanitizeNonNegativeInt(value: unknown, fallback: number = 0): number {
    if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        value < 0 ||
        value > Number.MAX_SAFE_INTEGER
    ) {
        return fallback;
    }
    return Math.floor(value);
}

function sanitizeRunId(rawIdVal: unknown): string {
    if (typeof rawIdVal !== "string") {
        return "";
    }
    const redacted: string = redactBoundedText(rawIdVal).trim();
    if (redacted === "" || util.hasControlChars(redacted)) {
        return "";
    }
    return sliceUtf16Safe(redacted, MAX_RUN_ID_LENGTH);
}

function sanitizeRunSummary(
    raw: Readonly<Record<string, unknown>> | null
): SyncRunSummary {
    if (raw === null) {
        return createEmptyRunSummary();
    }
    return {
        bytesDownloaded: sanitizeNonNegativeInt(readOwn(raw, "bytesDownloaded")),
        bytesUploaded: sanitizeNonNegativeInt(readOwn(raw, "bytesUploaded")),
        conflictsIdentical: sanitizeNonNegativeInt(
            readOwn(raw, "conflictsIdentical")
        ),
        conflictsInteractive: sanitizeNonNegativeInt(
            readOwn(raw, "conflictsInteractive")
        ),
        conflictsKeepBoth: sanitizeNonNegativeInt(
            readOwn(raw, "conflictsKeepBoth")
        ),
        conflictsNewestWins: sanitizeNonNegativeInt(
            readOwn(raw, "conflictsNewestWins")
        ),
        conflictsResolved: sanitizeNonNegativeInt(
            readOwn(raw, "conflictsResolved")
        ),
        deletedLocal: sanitizeNonNegativeInt(readOwn(raw, "deletedLocal")),
        deletedLocalDirs: sanitizeNonNegativeInt(
            readOwn(raw, "deletedLocalDirs")
        ),
        deletedRemote: sanitizeNonNegativeInt(readOwn(raw, "deletedRemote")),
        deletedRemoteDirs: sanitizeNonNegativeInt(
            readOwn(raw, "deletedRemoteDirs")
        ),
        dirsCreatedLocal: sanitizeNonNegativeInt(
            readOwn(raw, "dirsCreatedLocal")
        ),
        dirsCreatedRemote: sanitizeNonNegativeInt(
            readOwn(raw, "dirsCreatedRemote")
        ),
        downloaded: sanitizeNonNegativeInt(readOwn(raw, "downloaded")),
        errors: sanitizeNonNegativeInt(readOwn(raw, "errors")),
        renamedLocal: sanitizeNonNegativeInt(readOwn(raw, "renamedLocal")),
        uploaded: sanitizeNonNegativeInt(readOwn(raw, "uploaded")),
        warnings: sanitizeNonNegativeInt(readOwn(raw, "warnings"))
    };
}

function sliceUtf16Safe(value: string, maxLength: number): string {
    if (maxLength <= 0) {
        return "";
    }
    if (value.length <= maxLength) {
        return value;
    }
    let end: number = maxLength;
    const lastCode: number = value.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
        end -= 1;
    }
    return value.slice(0, end);
}
