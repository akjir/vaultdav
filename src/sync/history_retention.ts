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
    isPlainRecord,
    MAX_SAFE_TIMESTAMP_MS,
    measureUtf8ByteLength,
    readOwn,
    sanitizePositiveTimestamp
} from "./storage";

export const CURRENT_HISTORY_VERSION: number = 1;
export const DEFAULT_HISTORY_RETENTION_DAYS: number = 30;
export const MAX_EVENTS_PER_RUN: number = 500;
export const MAX_EVENT_MESSAGE_LENGTH: number = 500;
export const MAX_HISTORY_BYTES: number = 1024 * 1024;
export const MAX_HISTORY_FILE_BYTES: number = MAX_HISTORY_BYTES * 4;
export const MAX_HISTORY_RETENTION_DAYS: number = 365;
export const MAX_HISTORY_RUNS: number = 100;
export const MIN_HISTORY_RETENTION_DAYS: number = 1;
export const MS_PER_DAY: number = 86_400_000;

const EVENT_PRIORITIES: Readonly<Record<SyncEventKind, number>> = Object.freeze(
    {
        conflict: 1,
        create_local_dir: 5,
        create_remote_dir: 5,
        delete_local: 3,
        delete_remote: 3,
        download: 4,
        error: 1,
        upload: 4,
        warning: 2
    }
);
const HISTORY_ENVELOPE_BYTES: number = measureUtf8ByteLength(
    JSON.stringify({
        runs: [],
        version: CURRENT_HISTORY_VERSION
    })
);
const MAX_EVENT_PRIORITY: number = 5;
const MAX_RAW_EVENT_MESSAGE_LENGTH: number = 16_384;
const VALID_EVENT_KINDS: ReadonlySet<string> = new Set<SyncEventKind>([
    "conflict",
    "create_local_dir",
    "create_remote_dir",
    "delete_local",
    "delete_remote",
    "download",
    "error",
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

function bucketEventsByPriority(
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

export function clampSafeNonNegativeAdd(a: number, b: number): number {
    const safeA: number =
        Number.isFinite(a) && a > 0
            ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(a))
            : 0;
    const safeB: number =
        Number.isFinite(b) && b > 0
            ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(b))
            : 0;
    if (safeA >= Number.MAX_SAFE_INTEGER - safeB) {
        return Number.MAX_SAFE_INTEGER;
    }
    return safeA + safeB;
}

export function cloneLogEvent(event: SyncLogEvent): SyncLogEvent {
    const copy: SyncLogEvent = {
        kind: event.kind
    };
    if (event.path !== undefined) {
        copy.path = event.path;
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
        uploaded: summary.uploaded,
        warnings: summary.warnings
    };
}

function compactOldestRuns(
    working: SyncRunRecord[],
    runBytes: number[],
    totalBytes: number,
    safeMaxBytes: number,
    onlyNonCritical: boolean
): number {
    let currentBytes: number = totalBytes;
    for (let i: number = working.length - 1; i >= 1; i -= 1) {
        const run: SyncRunRecord | undefined = working[i];
        if (
            run === undefined ||
            run.events.length === 0 ||
            (onlyNonCritical && isCriticalRun(run))
        ) {
            continue;
        }
        const oldBytes: number = runBytes[i] ?? 0;
        run.omittedEvents = clampSafeNonNegativeAdd(
            run.omittedEvents,
            run.events.length
        );
        run.events = [];
        run.detailsPruned = true;
        const newBytes: number = measureRunBytes(run);
        runBytes[i] = newBytes;
        currentBytes += newBytes - oldBytes;
        if (currentBytes <= safeMaxBytes) {
            return currentBytes;
        }
    }
    return currentBytes;
}

export function computeRetentionCutoffMs(
    now: number,
    retentionDays: number
): number {
    const safeNow: number =
        Number.isFinite(now) && now > 0 && now <= MAX_SAFE_TIMESTAMP_MS
            ? Math.floor(now)
            : 0;
    const safeRetentionDays: number = sanitizeRetentionDays(retentionDays);
    return safeNow > 0
        ? Math.max(0, safeNow - safeRetentionDays * MS_PER_DAY)
        : 0;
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
        uploaded: 0,
        warnings: 0
    };
}

function drainPriorityBuckets(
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

function evictRunsCriticalPreserving(
    working: SyncRunRecord[],
    minIndex: number,
    shouldContinue: () => boolean,
    onEvict: (index: number) => void
): SyncRunRecord[] {
    const evicted: Uint8Array = new Uint8Array(working.length);
    for (
        let i: number = working.length - 1;
        i >= minIndex && shouldContinue();
        i -= 1
    ) {
        const candidate: SyncRunRecord | undefined = working[i];
        if (candidate !== undefined && !isCriticalRun(candidate)) {
            evicted[i] = 1;
            onEvict(i);
        }
    }
    for (
        let i: number = working.length - 1;
        i >= minIndex && shouldContinue();
        i -= 1
    ) {
        if (evicted[i] === 0) {
            evicted[i] = 1;
            onEvict(i);
        }
    }
    const retained: SyncRunRecord[] = [];
    for (let i: number = 0; i < working.length; i += 1) {
        const run: SyncRunRecord | undefined = working[i];
        if (evicted[i] === 0 && run !== undefined) {
            retained.push(run);
        }
    }
    return retained;
}

function flattenMessageControlChars(value: string): string {
    if (!util.hasControlChars(value)) {
        return value;
    }
    let out: string = "";
    for (let i: number = 0; i < value.length; i += 1) {
        const code: number = value.charCodeAt(i);
        if (code === 10 || code === 13 || code === 9) {
            out += " ";
        } else if (code <= 0x1f || code === 0x7f) {
            continue;
        } else {
            out += value.charAt(i);
        }
    }
    return out;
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
        summary.bytesDownloaded === 0 &&
        summary.bytesUploaded === 0 &&
        summary.uploaded === 0 &&
        summary.downloaded === 0 &&
        summary.conflictsResolved === 0 &&
        summary.deletedLocal === 0 &&
        summary.deletedLocalDirs === 0 &&
        summary.deletedRemote === 0 &&
        summary.deletedRemoteDirs === 0 &&
        summary.dirsCreatedLocal === 0 &&
        summary.dirsCreatedRemote === 0 &&
        summary.errors === 0 &&
        summary.warnings === 0 &&
        run.events.length === 0 &&
        run.omittedEvents === 0
    );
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

function measureRunBytes(run: SyncRunRecord): number {
    return measureUtf8ByteLength(JSON.stringify(run));
}

function measureRunsTotalBytes(runBytes: ReadonlyArray<number>): number {
    if (runBytes.length === 0) {
        return HISTORY_ENVELOPE_BYTES;
    }
    let total: number = HISTORY_ENVELOPE_BYTES + runBytes.length - 1;
    for (let i: number = 0; i < runBytes.length; i += 1) {
        total += runBytes[i] ?? 0;
    }
    return total;
}

export function pruneHistoryRuns(
    runs: ReadonlyArray<SyncRunRecord>,
    now: number,
    retentionDays: number = DEFAULT_HISTORY_RETENTION_DAYS,
    maxRuns: number = MAX_HISTORY_RUNS,
    maxBytes: number = MAX_HISTORY_BYTES
): SyncRunRecord[] {
    const safeMaxRuns: number =
        Number.isFinite(maxRuns) && maxRuns >= 1
            ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(maxRuns))
            : MAX_HISTORY_RUNS;
    const safeMaxBytes: number =
        Number.isFinite(maxBytes) && maxBytes >= 1024
            ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(maxBytes))
            : MAX_HISTORY_BYTES;
    const cutoffMs: number = computeRetentionCutoffMs(now, retentionDays);

    let working: SyncRunRecord[] = [];
    for (const run of runs) {
        if (cutoffMs > 0 && run.finishedAt > 0 && run.finishedAt < cutoffMs) {
            continue;
        }
        working.push(cloneRunRecord(run));
    }

    working.sort((a: SyncRunRecord, b: SyncRunRecord): number => {
        const aFin: number = Number.isFinite(a.finishedAt) ? a.finishedAt : 0;
        const bFin: number = Number.isFinite(b.finishedAt) ? b.finishedAt : 0;
        if (bFin !== aFin) {
            return bFin - aFin;
        }
        const aStart: number = Number.isFinite(a.startedAt) ? a.startedAt : 0;
        const bStart: number = Number.isFinite(b.startedAt) ? b.startedAt : 0;
        return bStart - aStart;
    });

    if (working.length > safeMaxRuns) {
        let toEvict: number = working.length - safeMaxRuns;
        working = evictRunsCriticalPreserving(
            working,
            0,
            (): boolean => toEvict > 0,
            (): void => {
                toEvict -= 1;
            }
        );
    }

    if (working.length === 0) {
        return working;
    }

    const runBytes: number[] = working.map((run: SyncRunRecord) =>
        measureRunBytes(run)
    );
    let totalBytes: number = measureRunsTotalBytes(runBytes);
    if (totalBytes <= safeMaxBytes) {
        return working;
    }

    totalBytes = compactOldestRuns(
        working,
        runBytes,
        totalBytes,
        safeMaxBytes,
        true
    );
    if (totalBytes <= safeMaxBytes) {
        return working;
    }

    totalBytes = compactOldestRuns(
        working,
        runBytes,
        totalBytes,
        safeMaxBytes,
        false
    );
    if (totalBytes <= safeMaxBytes) {
        return working;
    }

    if (working.length > 1 && totalBytes > safeMaxBytes) {
        working = evictRunsCriticalPreserving(
            working,
            1,
            (): boolean => totalBytes > safeMaxBytes,
            (index: number): void => {
                totalBytes -= (runBytes[index] ?? 0) + 1;
            }
        );
    }

    const latest: SyncRunRecord | undefined = working[0];
    if (latest !== undefined && totalBytes > safeMaxBytes) {
        latest.events = drainPriorityBuckets(
            bucketEventsByPriority(latest.events, latest.events.length, false),
            latest.events.length
        );
        totalBytes = HISTORY_ENVELOPE_BYTES + measureRunBytes(latest);
        while (latest.events.length > 0 && totalBytes > safeMaxBytes) {
            const dropCount: number = Math.max(
                1,
                Math.floor(latest.events.length / 2)
            );
            latest.events.splice(latest.events.length - dropCount, dropCount);
            latest.omittedEvents = clampSafeNonNegativeAdd(
                latest.omittedEvents,
                dropCount
            );
            if (latest.events.length === 0) {
                latest.detailsPruned = true;
            }
            totalBytes = HISTORY_ENVELOPE_BYTES + measureRunBytes(latest);
        }
    }

    return working;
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
    const wasBounded: boolean = raw.length > MAX_RAW_EVENT_MESSAGE_LENGTH;
    const boundedRaw: string = wasBounded
        ? raw.slice(0, MAX_RAW_EVENT_MESSAGE_LENGTH)
        : raw;
    let redacted: string = redactSensitiveText(boundedRaw);
    if (wasBounded) {
        redacted = redactTruncatedUrlAuthority(redacted);
    }
    const trimmed: string = flattenMessageControlChars(redacted).trim();
    if (trimmed === "") {
        return undefined;
    }
    if (trimmed.length > MAX_EVENT_MESSAGE_LENGTH) {
        return `${trimmed.slice(0, MAX_EVENT_MESSAGE_LENGTH - 3)}...`;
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

export function sanitizeRetentionDays(value: unknown): number {
    if (
        typeof value === "number" &&
        Number.isFinite(value) &&
        value >= MIN_HISTORY_RETENTION_DAYS
    ) {
        return Math.min(MAX_HISTORY_RETENTION_DAYS, Math.floor(value));
    }
    return DEFAULT_HISTORY_RETENTION_DAYS;
}

export function sanitizeRunRecord(raw: unknown): SyncRunRecord | null {
    if (!isPlainRecord(raw)) {
        return null;
    }
    const rawIdVal: unknown = readOwn(raw, "id");
    const rawId: string =
        typeof rawIdVal === "string"
            ? redactSensitiveText(rawIdVal).trim()
            : "";
    const startedAt: number = sanitizePositiveTimestamp(
        readOwn(raw, "startedAt")
    );
    const finishedAt: number = sanitizePositiveTimestamp(
        readOwn(raw, "finishedAt")
    );
    if (rawId === "" || util.hasControlChars(rawId) || finishedAt === 0) {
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
    let legacyBytesUploaded: number = 0;
    let legacyBytesDownloaded: number = 0;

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
            const eventBytes: number = sanitizeNonNegativeInt(
                readOwn(item, "size"),
                0
            );
            if (eventBytes > 0) {
                if (rawKindVal === "upload") {
                    legacyBytesUploaded = clampSafeNonNegativeAdd(
                        legacyBytesUploaded,
                        eventBytes
                    );
                } else if (rawKindVal === "download") {
                    legacyBytesDownloaded = clampSafeNonNegativeAdd(
                        legacyBytesDownloaded,
                        eventBytes
                    );
                } else if (rawKindVal === "conflict") {
                    const rawRes: unknown = readOwn(item, "resolution");
                    if (
                        rawRes === "interactive_local" ||
                        rawRes === "interactive_merged" ||
                        rawRes === "keep_both" ||
                        rawRes === "newest_wins_local"
                    ) {
                        legacyBytesUploaded = clampSafeNonNegativeAdd(
                            legacyBytesUploaded,
                            eventBytes
                        );
                    } else if (
                        rawRes === "identical" ||
                        rawRes === "interactive_remote" ||
                        rawRes === "newest_wins_remote"
                    ) {
                        legacyBytesDownloaded = clampSafeNonNegativeAdd(
                            legacyBytesDownloaded,
                            eventBytes
                        );
                    }
                }
            }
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
        summary.bytesUploaded = legacyBytesUploaded;
    }
    if (!hasExplicitBytesDownloaded) {
        summary.bytesDownloaded = legacyBytesDownloaded;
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
        detailsPruned: Boolean(readOwn(raw, "detailsPruned")),
        durationMs,
        events: keptEvents,
        finishedAt,
        id: rawId.slice(0, 64),
        omittedEvents: clampSafeNonNegativeAdd(existingOmitted, newlyOmitted),
        startedAt: safeStartedAt,
        status,
        summary,
        trigger
    };
    const firstCollapsedAt: number = sanitizePositiveTimestamp(
        readOwn(raw, "firstCollapsedAt")
    );
    if (collapsedCount > 1 && firstCollapsedAt > 0) {
        run.firstCollapsedAt = firstCollapsedAt;
    }
    return run;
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
        uploaded: sanitizeNonNegativeInt(readOwn(raw, "uploaded")),
        warnings: sanitizeNonNegativeInt(readOwn(raw, "warnings"))
    };
}
