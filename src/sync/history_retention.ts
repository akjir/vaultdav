import {
    DEFAULT_SETTINGS,
    MAX_SYNC_LOG_RETENTION_DAYS,
    MIN_SYNC_LOG_RETENTION_DAYS
} from "../settings_schema";
import type { SyncRunRecord } from "../types";
import {
    bucketEventsByPriority,
    capRunEvents,
    cloneLogEvent,
    cloneRunRecord,
    createEmptyRunSummary,
    CURRENT_HISTORY_VERSION,
    drainPriorityBuckets,
    isCriticalRun,
    isNoopRun,
    MAX_EVENT_MESSAGE_LENGTH,
    MAX_EVENTS_PER_RUN,
    sanitizeRunRecord
} from "./history_sanitize";
import {
    addSafeNonNegativeInt,
    MAX_SAFE_TIMESTAMP_MS,
    measureUtf8ByteLength
} from "./storage";

export {
    capRunEvents,
    cloneLogEvent,
    cloneRunRecord,
    createEmptyRunSummary,
    CURRENT_HISTORY_VERSION,
    isCriticalRun,
    isNoopRun,
    MAX_EVENT_MESSAGE_LENGTH,
    MAX_EVENTS_PER_RUN,
    sanitizeRunRecord
};

export const DEFAULT_HISTORY_RETENTION_DAYS: number =
    DEFAULT_SETTINGS.syncLogRetentionDays;
export const MAX_HISTORY_BYTES: number = 1024 * 1024;
export const MAX_HISTORY_FILE_BYTES: number = MAX_HISTORY_BYTES * 4;
export const MAX_HISTORY_RETENTION_DAYS: number = MAX_SYNC_LOG_RETENTION_DAYS;
export const MAX_HISTORY_RUNS: number = 100;
export const MIN_HISTORY_RETENTION_DAYS: number = MIN_SYNC_LOG_RETENTION_DAYS;
export const MS_PER_DAY: number = 86_400_000;

const HISTORY_ENVELOPE_BYTES: number = measureUtf8ByteLength(
    JSON.stringify({
        runs: [],
        version: CURRENT_HISTORY_VERSION
    })
);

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

    let selected: SyncRunRecord[] = [];
    for (const run of runs) {
        if (cutoffMs > 0 && run.finishedAt > 0 && run.finishedAt < cutoffMs) {
            continue;
        }
        selected.push(run);
    }

    selected.sort(compareRunsNewestFirst);

    if (selected.length > safeMaxRuns) {
        let toEvict: number = selected.length - safeMaxRuns;
        selected = evictRunsCriticalPreserving(
            selected,
            0,
            (): boolean => toEvict > 0,
            (): void => {
                toEvict -= 1;
            }
        );
    }

    if (selected.length === 0) {
        return [];
    }

    let working: SyncRunRecord[] = selected.map((run: SyncRunRecord) =>
        cloneRunRecord(run)
    );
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
        trimLatestRunToByteBudget(latest, safeMaxBytes);
    }

    return working;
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
        run.omittedEvents = addSafeNonNegativeInt(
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

function compareRunsNewestFirst(a: SyncRunRecord, b: SyncRunRecord): number {
    const aFin: number = Number.isFinite(a.finishedAt) ? a.finishedAt : 0;
    const bFin: number = Number.isFinite(b.finishedAt) ? b.finishedAt : 0;
    if (bFin !== aFin) {
        return bFin - aFin;
    }
    const aStart: number = Number.isFinite(a.startedAt) ? a.startedAt : 0;
    const bStart: number = Number.isFinite(b.startedAt) ? b.startedAt : 0;
    return bStart - aStart;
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

function trimLatestRunToByteBudget(
    latest: SyncRunRecord,
    safeMaxBytes: number
): void {
    latest.events = drainPriorityBuckets(
        bucketEventsByPriority(latest.events, latest.events.length, false),
        latest.events.length
    );
    let totalBytes: number = HISTORY_ENVELOPE_BYTES + measureRunBytes(latest);
    while (latest.events.length > 0 && totalBytes > safeMaxBytes) {
        const dropCount: number = Math.max(
            1,
            Math.floor(latest.events.length / 2)
        );
        latest.events.splice(latest.events.length - dropCount, dropCount);
        latest.omittedEvents = addSafeNonNegativeInt(
            latest.omittedEvents,
            dropCount
        );
        if (latest.events.length === 0) {
            latest.detailsPruned = true;
        }
        totalBytes = HISTORY_ENVELOPE_BYTES + measureRunBytes(latest);
    }
}
