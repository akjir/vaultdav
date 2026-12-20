import {
    DEFAULT_SETTINGS,
    MAX_SYNC_LOG_RETENTION_DAYS,
    MIN_SYNC_LOG_RETENTION_DAYS
} from "../settings_schema";
import type { SyncLogEvent, SyncRunRecord } from "../types";
import {
    bucketEventsByPriority,
    cloneRunRecord,
    CURRENT_HISTORY_VERSION,
    drainPriorityBuckets,
    isCriticalRun
} from "./history_sanitize";
import {
    addSafeNonNegativeInt,
    MAX_SAFE_TIMESTAMP_MS,
    measureUtf8ByteLength
} from "./storage";

export interface PrunedHistoryResult {
    runs: SyncRunRecord[];
    serialized: string;
}

export const DEFAULT_HISTORY_RETENTION_DAYS: number =
    DEFAULT_SETTINGS.syncLogRetentionDays;
export const MAX_HISTORY_FILE_BYTES: number = 4 * 1024 * 1024;
export const MAX_HISTORY_RUNS: number = 100;

const HISTORY_ENVELOPE_BYTES: number = measureUtf8ByteLength(
    JSON.stringify({
        runs: [],
        version: CURRENT_HISTORY_VERSION
    })
);
const MAX_HISTORY_BYTES: number = 1024 * 1024;
const MAX_HISTORY_RETENTION_DAYS: number = MAX_SYNC_LOG_RETENTION_DAYS;
const MIN_HISTORY_RETENTION_DAYS: number = MIN_SYNC_LOG_RETENTION_DAYS;
const MS_PER_DAY: number = 86_400_000;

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
    return pruneHistoryRunsCore(
        runs,
        now,
        retentionDays,
        maxRuns,
        maxBytes,
        true,
        false
    ).runs;
}

export function pruneHistoryRunsForStore(
    runs: ReadonlyArray<SyncRunRecord>,
    now: number,
    retentionDays: number = DEFAULT_HISTORY_RETENTION_DAYS,
    includeSerialized: boolean = false
): PrunedHistoryResult {
    return pruneHistoryRunsCore(
        runs,
        now,
        retentionDays,
        MAX_HISTORY_RUNS,
        MAX_HISTORY_BYTES,
        false,
        includeSerialized
    );
}

function compactOldestRuns(
    working: SyncRunRecord[],
    runJson: string[],
    runBytes: number[],
    totalBytes: number,
    safeMaxBytes: number,
    onlyNonCritical: boolean,
    copyOnWrite: boolean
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
        const target: SyncRunRecord = copyOnWrite ? { ...run } : run;
        target.omittedEvents = addSafeNonNegativeInt(
            target.omittedEvents,
            target.events.length
        );
        target.events = [];
        target.detailsPruned = true;
        working[i] = target;
        const newJson: string = JSON.stringify(target);
        const newBytes: number = measureUtf8ByteLength(newJson);
        runJson[i] = newJson;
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

function computeEvictedRunFlags(
    working: ReadonlyArray<SyncRunRecord>,
    minIndex: number,
    shouldContinue: () => boolean,
    onEvict: (index: number) => void
): Uint8Array {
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
    return evicted;
}

function filterRetainedItems<T>(
    items: ReadonlyArray<T>,
    evicted: Uint8Array
): T[] {
    const retained: T[] = [];
    for (let i: number = 0; i < items.length; i += 1) {
        const item: T | undefined = items[i];
        if (evicted[i] === 0 && item !== undefined) {
            retained.push(item);
        }
    }
    return retained;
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

function pruneHistoryRunsCore(
    runs: ReadonlyArray<SyncRunRecord>,
    now: number,
    retentionDays: number,
    maxRuns: number,
    maxBytes: number,
    cloneAllOutputs: boolean,
    includeSerialized: boolean
): PrunedHistoryResult {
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
        const evictedFlags: Uint8Array = computeEvictedRunFlags(
            selected,
            0,
            (): boolean => toEvict > 0,
            (): void => {
                toEvict -= 1;
            }
        );
        selected = filterRetainedItems(selected, evictedFlags);
    }

    if (selected.length === 0) {
        return {
            runs: [],
            serialized: includeSerialized
                ? `{"runs":[],"version":${CURRENT_HISTORY_VERSION}}`
                : ""
        };
    }

    let working: SyncRunRecord[] = cloneAllOutputs
        ? selected.map((run: SyncRunRecord) => cloneRunRecord(run))
        : selected;
    let runJson: string[] = new Array<string>(working.length);
    const runBytes: number[] = new Array<number>(working.length);
    for (let i: number = 0; i < working.length; i += 1) {
        const run: SyncRunRecord | undefined = working[i];
        const json: string = run !== undefined ? JSON.stringify(run) : "";
        runJson[i] = json;
        runBytes[i] = measureUtf8ByteLength(json);
    }

    let totalBytes: number = measureRunsTotalBytes(runBytes);
    if (totalBytes > safeMaxBytes) {
        totalBytes = compactOldestRuns(
            working,
            runJson,
            runBytes,
            totalBytes,
            safeMaxBytes,
            true,
            !cloneAllOutputs
        );
    }
    if (totalBytes > safeMaxBytes) {
        totalBytes = compactOldestRuns(
            working,
            runJson,
            runBytes,
            totalBytes,
            safeMaxBytes,
            false,
            !cloneAllOutputs
        );
    }
    if (working.length > 1 && totalBytes > safeMaxBytes) {
        const evictedFlags: Uint8Array = computeEvictedRunFlags(
            working,
            1,
            (): boolean => totalBytes > safeMaxBytes,
            (index: number): void => {
                totalBytes -= (runBytes[index] ?? 0) + 1;
            }
        );
        working = filterRetainedItems(working, evictedFlags);
        runJson = filterRetainedItems(runJson, evictedFlags);
    }

    const latest: SyncRunRecord | undefined = working[0];
    if (latest !== undefined && totalBytes > safeMaxBytes) {
        const targetLatest: SyncRunRecord = cloneAllOutputs
            ? latest
            : { ...latest };
        runJson[0] = trimLatestRunToByteBudget(targetLatest, safeMaxBytes);
        working[0] = targetLatest;
    }

    return {
        runs: working,
        serialized: includeSerialized
            ? `{"runs":[${runJson.join(",")}],"version":${CURRENT_HISTORY_VERSION}}`
            : ""
    };
}

function sanitizeRetentionDays(value: unknown): number {
    if (
        typeof value === "number" &&
        Number.isFinite(value) &&
        value >= MIN_HISTORY_RETENTION_DAYS
    ) {
        return Math.min(MAX_HISTORY_RETENTION_DAYS, Math.floor(value));
    }
    return DEFAULT_HISTORY_RETENTION_DAYS;
}

function trimLatestRunToByteBudget(
    latest: SyncRunRecord,
    safeMaxBytes: number
): string {
    const prioritized: SyncLogEvent[] = drainPriorityBuckets(
        bucketEventsByPriority(latest.events, latest.events.length, false),
        latest.events.length
    );
    const originalCount: number = prioritized.length;
    if (originalCount === 0) {
        return JSON.stringify(latest);
    }
    const baseOmittedEvents: number = latest.omittedEvents;
    const baseDetailsPruned: boolean = latest.detailsPruned;

    let low: number = 0;
    let high: number = originalCount;
    let bestEvents: SyncLogEvent[] = [];
    let bestJson: string = "";

    while (low < high) {
        const mid: number = Math.floor((low + high + 1) / 2);
        const candidateEvents: SyncLogEvent[] = prioritized.slice(0, mid);
        latest.events = candidateEvents;
        latest.omittedEvents = addSafeNonNegativeInt(
            baseOmittedEvents,
            originalCount - mid
        );
        latest.detailsPruned = baseDetailsPruned;
        const candidateJson: string = JSON.stringify(latest);
        const candidateBytes: number =
            HISTORY_ENVELOPE_BYTES + measureUtf8ByteLength(candidateJson);
        if (candidateBytes <= safeMaxBytes) {
            low = mid;
            bestEvents = candidateEvents;
            bestJson = candidateJson;
        } else {
            high = mid - 1;
        }
    }

    if (low > 0) {
        latest.events = bestEvents;
        latest.omittedEvents = addSafeNonNegativeInt(
            baseOmittedEvents,
            originalCount - low
        );
        latest.detailsPruned = baseDetailsPruned;
        return bestJson;
    }
    latest.events = [];
    latest.omittedEvents = addSafeNonNegativeInt(
        baseOmittedEvents,
        originalCount
    );
    latest.detailsPruned = true;
    return JSON.stringify(latest);
}
