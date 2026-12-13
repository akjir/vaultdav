import type { DataAdapter } from "obsidian";
import { log } from "../log";
import type { SyncHistoryData, SyncRunRecord } from "../types";
import { util } from "../utilities";
import {
    capRunEvents,
    clampSafeNonNegativeAdd,
    cloneRunRecord,
    computeRetentionCutoffMs,
    createEmptyRunSummary,
    CURRENT_HISTORY_VERSION,
    DEFAULT_HISTORY_RETENTION_DAYS,
    isCriticalRun,
    isNoopRun,
    MAX_EVENT_MESSAGE_LENGTH,
    MAX_EVENTS_PER_RUN,
    MAX_HISTORY_BYTES,
    MAX_HISTORY_FILE_BYTES,
    MAX_HISTORY_RETENTION_DAYS,
    MAX_HISTORY_RUNS,
    MIN_HISTORY_RETENTION_DAYS,
    pruneHistoryRuns,
    sanitizeRunRecord
} from "./history_retention";
import {
    AsyncOperationQueue,
    isPlainRecord,
    ParentDirEnsurer,
    readBoundedJsonStoreFile,
    readOwn,
    resolvePluginStoreFilePath
} from "./storage";

export {
    capRunEvents,
    createEmptyRunSummary,
    CURRENT_HISTORY_VERSION,
    DEFAULT_HISTORY_RETENTION_DAYS,
    isCriticalRun,
    isNoopRun,
    MAX_EVENT_MESSAGE_LENGTH,
    MAX_EVENTS_PER_RUN,
    MAX_HISTORY_BYTES,
    MAX_HISTORY_FILE_BYTES,
    MAX_HISTORY_RETENTION_DAYS,
    MAX_HISTORY_RUNS,
    MIN_HISTORY_RETENTION_DAYS,
    pruneHistoryRuns
};

const MAX_PARSED_HISTORY_RUNS: number = 50_000;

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
            this.runs = [];
            this.isLoaded = true;
            await this.writeSnapshotInternal(this.runs);
        });
    }

    public ensureParentDirectory(): Promise<void> {
        return this.parentDirEnsurer.ensure();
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

        try {
            const parsed: unknown = JSON.parse(sanitizedRaw);
            if (isPlainRecord(parsed)) {
                const rawVersion: unknown = readOwn(parsed, "version");
                if (
                    typeof rawVersion === "number" &&
                    Number.isFinite(rawVersion) &&
                    rawVersion > CURRENT_HISTORY_VERSION
                ) {
                    log.warn(
                        `Unsupported sync history schema version (${rawVersion}); resetting history.`
                    );
                    this.runs = [];
                    this.isLoaded = true;
                    return;
                }
                const parsedRuns: unknown = readOwn(parsed, "runs");
                if (Array.isArray(parsedRuns)) {
                    const limit: number = Math.min(
                        parsedRuns.length,
                        MAX_PARSED_HISTORY_RUNS
                    );
                    const validated: SyncRunRecord[] = [];
                    for (let i: number = 0; i < limit; i += 1) {
                        const run: SyncRunRecord | null = sanitizeRunRecord(
                            parsedRuns[i]
                        );
                        if (run !== null) {
                            validated.push(run);
                        }
                    }
                    this.runs = pruneHistoryRuns(validated, now, retentionDays);
                    this.isLoaded = true;
                    return;
                }
            }
        } catch (err: unknown) {
            log.warn(
                "Failed to parse sync history file; resetting history.",
                err
            );
        }

        this.runs = [];
        this.isLoaded = true;
    }

    public recordRun(
        run: SyncRunRecord,
        retentionDays: number = DEFAULT_HISTORY_RETENTION_DAYS,
        now: number = Date.now()
    ): Promise<SyncRunRecord[]> {
        return this.queue.enqueue(async (): Promise<SyncRunRecord[]> => {
            if (!this.isLoaded) {
                await this.loadStateInternal(retentionDays, now);
            }
            const sanitized: SyncRunRecord | null = sanitizeRunRecord(run);
            if (sanitized === null) {
                return this.getRuns();
            }
            const cutoffMs: number = computeRetentionCutoffMs(
                now,
                retentionDays
            );
            const latest: SyncRunRecord | undefined = this.runs[0];
            const latestWithinWindow: boolean =
                latest !== undefined &&
                (cutoffMs === 0 ||
                    latest.finishedAt === 0 ||
                    latest.finishedAt >= cutoffMs);
            if (
                latest !== undefined &&
                latestWithinWindow &&
                isNoopRun(sanitized) &&
                isNoopRun(latest)
            ) {
                const earliestStart: number = Math.min(
                    latest.firstCollapsedAt ?? latest.startedAt,
                    sanitized.firstCollapsedAt ?? sanitized.startedAt
                );
                const folded: SyncRunRecord = {
                    ...cloneRunRecord(latest),
                    collapsedCount: clampSafeNonNegativeAdd(
                        latest.collapsedCount,
                        sanitized.collapsedCount
                    ),
                    durationMs: sanitized.durationMs,
                    finishedAt: Math.max(
                        latest.finishedAt,
                        sanitized.finishedAt
                    ),
                    firstCollapsedAt: earliestStart,
                    id: sanitized.id,
                    startedAt: sanitized.startedAt,
                    trigger: sanitized.trigger
                };
                this.runs = [folded, ...this.runs.slice(1)];
            } else {
                this.runs = [sanitized, ...this.runs];
            }

            this.runs = pruneHistoryRuns(this.runs, now, retentionDays);
            await this.writeSnapshotInternal(this.runs);
            return this.getRuns();
        });
    }

    private async writeSnapshotInternal(
        runsSnapshot: SyncRunRecord[]
    ): Promise<void> {
        await this.ensureParentDirectory();
        const payload: SyncHistoryData = {
            runs: runsSnapshot,
            version: CURRENT_HISTORY_VERSION
        };
        const serialized: string = JSON.stringify(payload);
        try {
            await this.adapter.write(this.historyFilePath, serialized);
        } catch (err: unknown) {
            this.parentDirEnsurer.reset();
            throw err;
        }
    }
}
