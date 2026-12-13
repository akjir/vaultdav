import type { DataAdapter } from "obsidian";
import { log } from "../log";
import type { SyncHistoryData, SyncRunRecord } from "../types";
import { util } from "../utilities";
import {
    computeRetentionCutoffMs,
    DEFAULT_HISTORY_RETENTION_DAYS,
    MAX_HISTORY_FILE_BYTES,
    MAX_HISTORY_RUNS,
    pruneHistoryRuns
} from "./history_retention";
import {
    capRunEvents,
    cloneRunRecord,
    createEmptyRunSummary,
    CURRENT_HISTORY_VERSION,
    isCriticalRun,
    isNoopRun,
    MAX_EVENT_MESSAGE_LENGTH,
    MAX_EVENTS_PER_RUN,
    sanitizeRunRecord
} from "./history_sanitize";
import {
    addSafeNonNegativeInt,
    AsyncOperationQueue,
    isPlainRecord,
    ParentDirEnsurer,
    readBoundedJsonStoreFile,
    readOwn,
    resolvePluginStoreFilePath,
    writeJsonStoreFile
} from "./storage";

export {
    capRunEvents,
    createEmptyRunSummary,
    CURRENT_HISTORY_VERSION,
    isCriticalRun,
    isNoopRun,
    MAX_EVENT_MESSAGE_LENGTH,
    MAX_EVENTS_PER_RUN,
    MAX_HISTORY_RUNS,
    pruneHistoryRuns
};

const MAX_PARSED_HISTORY_RUNS: number = 50_000;

function isSupportedHistoryVersion(rawVersion: unknown): boolean {
    return (
        rawVersion === undefined ||
        (typeof rawVersion === "number" &&
            Number.isSafeInteger(rawVersion) &&
            rawVersion >= 1 &&
            rawVersion <= CURRENT_HISTORY_VERSION)
    );
}

export class SyncHistoryStore {
    private readonly adapter: DataAdapter;
    private readonly historyFilePath: string;
    private isLoaded: boolean = false;
    private readonly parentDirEnsurer: ParentDirEnsurer;
    private readonly queue: AsyncOperationQueue = new AsyncOperationQueue();
    private runs: SyncRunRecord[] = [];

    public constructor(
        adapter: DataAdapter,
        historyFilePath: string,
        configDir: string = ""
    ) {
        this.adapter = adapter;
        this.historyFilePath = resolvePluginStoreFilePath(
            historyFilePath,
            configDir,
            util.SYNC_HISTORY_RELATIVE_PATH,
            util.getSyncHistoryFilePath,
            "sync history"
        );
        this.parentDirEnsurer = new ParentDirEnsurer(
            this.adapter,
            this.historyFilePath
        );
    }

    public clear(): Promise<void> {
        return this.queue.enqueue(async (): Promise<void> => {
            await this.writeSnapshotInternal([]);
            this.runs = [];
            this.isLoaded = true;
        });
    }

    public async ensureLoaded(
        retentionDays: number = DEFAULT_HISTORY_RETENTION_DAYS,
        now: number = Date.now()
    ): Promise<void> {
        return this.queue.enqueue(async (): Promise<void> => {
            if (!this.isLoaded) {
                await this.loadStateInternal(retentionDays, now);
            }
        });
    }

    public getRuns(): SyncRunRecord[] {
        return this.runs.map((run: SyncRunRecord) => cloneRunRecord(run));
    }

    public load(
        retentionDays: number = DEFAULT_HISTORY_RETENTION_DAYS,
        now: number = Date.now()
    ): Promise<SyncHistoryData> {
        return this.queue.enqueue(async (): Promise<SyncHistoryData> => {
            await this.loadStateInternal(retentionDays, now);
            return {
                runs: this.getRuns(),
                version: CURRENT_HISTORY_VERSION
            };
        });
    }

    private async loadStateInternal(
        retentionDays: number,
        now: number
    ): Promise<void> {
        const sanitizedRaw: string | null = await readBoundedJsonStoreFile(
            this.adapter,
            this.historyFilePath,
            MAX_HISTORY_FILE_BYTES,
            "sync history"
        );
        if (sanitizedRaw === null) {
            this.runs = [];
            this.isLoaded = true;
            return;
        }

        let parsed: unknown = null;
        try {
            parsed = JSON.parse(sanitizedRaw);
        } catch (err: unknown) {
            log.warn(
                "Failed to parse sync history file; resetting history.",
                err
            );
            this.runs = [];
            this.isLoaded = true;
            return;
        }

        if (!isPlainRecord(parsed)) {
            this.runs = [];
            this.isLoaded = true;
            return;
        }
        const rawVersion: unknown = readOwn(parsed, "version");
        if (!isSupportedHistoryVersion(rawVersion)) {
            const versionLabel: string =
                typeof rawVersion === "number"
                    ? String(rawVersion)
                    : typeof rawVersion;
            log.warn(
                `Unsupported sync history schema version (${versionLabel}); resetting history.`
            );
            this.runs = [];
            this.isLoaded = true;
            return;
        }
        const parsedRuns: unknown = readOwn(parsed, "runs");
        if (!Array.isArray(parsedRuns)) {
            this.runs = [];
            this.isLoaded = true;
            return;
        }

        const limit: number = Math.min(
            parsedRuns.length,
            MAX_PARSED_HISTORY_RUNS
        );
        const validated: SyncRunRecord[] = [];
        for (let i: number = 0; i < limit; i += 1) {
            const run: SyncRunRecord | null = sanitizeRunRecord(parsedRuns[i]);
            if (run !== null) {
                validated.push(run);
            }
        }
        this.runs = pruneHistoryRuns(validated, now, retentionDays);
        this.isLoaded = true;
    }

    public recordRun(
        run: SyncRunRecord,
        retentionDays: number = DEFAULT_HISTORY_RETENTION_DAYS,
        now: number = Date.now()
    ): Promise<SyncRunRecord[]> {
        return this.queue.enqueue(async (): Promise<SyncRunRecord[]> => {
            await this.recordRunInternal(run, retentionDays, now);
            return this.getRuns();
        });
    }

    private async recordRunInternal(
        run: SyncRunRecord,
        retentionDays: number,
        now: number
    ): Promise<void> {
        if (!this.isLoaded) {
            await this.loadStateInternal(retentionDays, now);
        }
        const sanitized: SyncRunRecord | null = sanitizeRunRecord(run);
        if (sanitized === null) {
            return;
        }
        const cutoffMs: number = computeRetentionCutoffMs(now, retentionDays);
        const latest: SyncRunRecord | undefined = this.runs[0];
        const latestWithinWindow: boolean =
            latest !== undefined &&
            (cutoffMs === 0 ||
                latest.finishedAt === 0 ||
                latest.finishedAt >= cutoffMs);
        const sanitizedWithinWindow: boolean =
            cutoffMs === 0 ||
            sanitized.finishedAt === 0 ||
            sanitized.finishedAt >= cutoffMs;

        let candidateRuns: SyncRunRecord[] = [];
        if (
            latest !== undefined &&
            latestWithinWindow &&
            sanitizedWithinWindow &&
            isNoopRun(sanitized) &&
            isNoopRun(latest)
        ) {
            const earliestStart: number = Math.min(
                latest.firstCollapsedAt ?? latest.startedAt,
                sanitized.firstCollapsedAt ?? sanitized.startedAt
            );
            const folded: SyncRunRecord = {
                ...cloneRunRecord(latest),
                collapsedCount: addSafeNonNegativeInt(
                    latest.collapsedCount,
                    sanitized.collapsedCount
                ),
                durationMs: sanitized.durationMs,
                finishedAt: Math.max(latest.finishedAt, sanitized.finishedAt),
                firstCollapsedAt: earliestStart,
                id: sanitized.id,
                startedAt: sanitized.startedAt,
                trigger: sanitized.trigger
            };
            candidateRuns = [folded, ...this.runs.slice(1)];
        } else {
            candidateRuns = [sanitized, ...this.runs];
        }

        const nextRuns: SyncRunRecord[] = pruneHistoryRuns(
            candidateRuns,
            now,
            retentionDays
        );
        await this.writeSnapshotInternal(nextRuns);
        this.runs = nextRuns;
    }

    public async recordRunWithoutSnapshot(
        run: SyncRunRecord,
        retentionDays: number = DEFAULT_HISTORY_RETENTION_DAYS,
        now: number = Date.now()
    ): Promise<void> {
        return this.queue.enqueue((): Promise<void> =>
            this.recordRunInternal(run, retentionDays, now)
        );
    }

    private writeSnapshotInternal(
        runsSnapshot: SyncRunRecord[]
    ): Promise<void> {
        const payload: SyncHistoryData = {
            runs: runsSnapshot,
            version: CURRENT_HISTORY_VERSION
        };
        return writeJsonStoreFile(
            this.adapter,
            this.parentDirEnsurer,
            this.historyFilePath,
            payload
        );
    }
}
