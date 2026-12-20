import type { DataAdapter } from "obsidian";
import { describe, expect, it, vi } from "vitest";
import { log } from "../src/log";
import {
    capRunEvents,
    createEmptyRunSummary,
    CURRENT_HISTORY_VERSION,
    isCriticalRun,
    isNoopRun,
    MAX_EVENT_MESSAGE_LENGTH,
    MAX_EVENTS_PER_RUN,
    MAX_HISTORY_RUNS,
    pruneHistoryRuns,
    SyncHistoryStore
} from "../src/sync/history";
import type {
    SyncLogEvent,
    SyncRunRecord,
    SyncRunSummary
} from "../src/types";
import { util } from "../src/utilities";

interface MockHistoryFs {
    adapter: DataAdapter;
    files: Map<string, string>;
    mkdirCalls: string[];
    writeCalls: string[];
}

function createMockHistoryAdapter(): MockHistoryFs {
    const files: Map<string, string> = new Map<string, string>();
    const mkdirCalls: string[] = [];
    const writeCalls: string[] = [];

    const adapter: DataAdapter = {
        exists: async (path: string): Promise<boolean> => files.has(path),
        mkdir: async (path: string): Promise<void> => {
            mkdirCalls.push(path);
        },
        read: async (path: string): Promise<string> => {
            const content: string | undefined = files.get(path);
            if (content === undefined) {
                throw new Error(`ENOENT: ${path}`);
            }
            return content;
        },
        write: async (path: string, data: string): Promise<void> => {
            writeCalls.push(path);
            files.set(path, data);
        }
    } as unknown as DataAdapter;

    return { adapter, files, mkdirCalls, writeCalls };
}

function makeRun(
    overrides: Partial<SyncRunRecord> & { id: string; finishedAt: number }
): SyncRunRecord {
    const summary: SyncRunSummary = {
        ...createEmptyRunSummary(),
        ...(overrides.summary ?? {})
    };
    return {
        collapsedCount: overrides.collapsedCount ?? 1,
        detailsPruned: overrides.detailsPruned ?? false,
        durationMs: overrides.durationMs ?? 250,
        events: overrides.events ?? [],
        finishedAt: overrides.finishedAt,
        firstCollapsedAt: overrides.firstCollapsedAt,
        id: overrides.id,
        omittedEvents: overrides.omittedEvents ?? 0,
        startedAt: overrides.startedAt ?? overrides.finishedAt - 250,
        status: overrides.status ?? "success",
        summary,
        trigger: overrides.trigger ?? "manual"
    };
}

describe("SyncHistoryStore and Hybrid Tiered Retention", () => {
    const historyPath: string = ".obsidian/plugins/vaultdav/sync-history.json";
    const dayMs: number = 86_400_000;
    const baseNow: number = 1_760_000_000_000;

    it("rejects invalid, non-excluded, data.json, and sync-state.json history file paths", () => {
        const { adapter } = createMockHistoryAdapter();
        expect(
            () => new SyncHistoryStore(adapter, "", ".obsidian")
        ).toThrow("Invalid sync history file path");
        expect(
            () => new SyncHistoryStore(adapter, "Notes/history.json", ".obsidian")
        ).toThrow("Invalid sync history file path");
        expect(
            () =>
                new SyncHistoryStore(
                    adapter,
                    ".obsidian/plugins/vaultdav/data.json",
                    ".obsidian"
                )
        ).toThrow("Invalid sync history file path");
        expect(
            () =>
                new SyncHistoryStore(
                    adapter,
                    ".obsidian/plugins/vaultdav/sync-state.json",
                    ".obsidian"
                )
        ).toThrow("Invalid sync history file path");
        expect(
            () =>
                new SyncHistoryStore(
                    adapter,
                    ".custom-cfg/plugins/vaultdav/sync-history.json",
                    ".custom-cfg"
                )
        ).not.toThrow();
    });

    it("folds consecutive no-op runs without losing separate active runs", async () => {
        const { adapter } = createMockHistoryAdapter();
        const store: SyncHistoryStore = new SyncHistoryStore(
            adapter,
            historyPath,
            ".obsidian"
        );

        await store.recordRun(
            makeRun({
                finishedAt: baseNow - 5_000,
                id: "r1",
                startedAt: baseNow - 5_200,
                trigger: "auto"
            }),
            30,
            baseNow - 5_000
        );
        await store.recordRun(
            makeRun({
                finishedAt: baseNow - 3_000,
                id: "r2",
                startedAt: baseNow - 3_100,
                trigger: "auto"
            }),
            30,
            baseNow - 3_000
        );
        await store.recordRun(
            makeRun({
                finishedAt: baseNow - 1_000,
                id: "r3",
                startedAt: baseNow - 1_100,
                trigger: "manual"
            }),
            30,
            baseNow - 1_000
        );

        let runs: SyncRunRecord[] = store.getRuns();
        expect(runs.length).toBe(1);
        expect(runs[0]?.collapsedCount).toBe(3);
        expect(runs[0]?.firstCollapsedAt).toBe(baseNow - 5_200);
        expect(runs[0]?.finishedAt).toBe(baseNow - 1_000);
        expect(isNoopRun(runs[0]!)).toBe(true);

        // Active run breaks the no-op streak
        await store.recordRun(
            makeRun({
                events: [{ kind: "upload", path: "Note.md", size: 42 }],
                finishedAt: baseNow,
                id: "r4",
                summary: { ...createEmptyRunSummary(), uploaded: 1 }
            }),
            30,
            baseNow
        );
        // Subsequent no-op starts a fresh folded streak
        await store.recordRun(
            makeRun({
                finishedAt: baseNow + 2_000,
                id: "r5",
                trigger: "auto"
            }),
            30,
            baseNow + 2_000
        );

        runs = store.getRuns();
        expect(runs.length).toBe(3);
        expect(runs[0]?.id).toBe("r5");
        expect(runs[0]?.collapsedCount).toBe(1);
        expect(runs[1]?.id).toBe("r4");
        expect(runs[2]?.collapsedCount).toBe(3);
    });

    it("prioritizes conflicts, errors, warnings, and deletions over routine events when capping per run", () => {
        const events: SyncLogEvent[] = [];
        for (let i: number = 0; i < 600; i += 1) {
            events.push({ kind: "upload", path: `Notes/File-${i}.md`, size: 100 });
        }
        events.push({
            conflictCopyPath: "Notes/A.conflict-20261124-120000.md",
            kind: "conflict",
            path: "Notes/A.md",
            resolution: "keep_both",
            size: 120
        });
        events.push({
            kind: "error",
            message: "HTTP 503",
            path: "Notes/Fail.md"
        });
        events.push({
            kind: "warning",
            message: "Case mismatch",
            path: "Notes/Case.md"
        });
        events.push({
            isDirectory: false,
            kind: "delete_remote",
            path: "Notes/Old.md"
        });
        events.push({
            isDirectory: true,
            kind: "create_remote_dir",
            path: "Notes/NewDir"
        });

        const capped = capRunEvents(events, MAX_EVENTS_PER_RUN);
        expect(capped.events.length).toBe(MAX_EVENTS_PER_RUN);
        expect(capped.omittedEvents).toBe(events.length - MAX_EVENTS_PER_RUN);
        expect(capped.events[0]?.kind).toBe("conflict");
        expect(capped.events[1]?.kind).toBe("error");
        expect(capped.events[2]?.kind).toBe("warning");
        expect(capped.events[3]?.kind).toBe("delete_remote");
        expect(
            capped.events.some((e: SyncLogEvent) => e.kind === "create_remote_dir")
        ).toBe(false);
    });

    it("prunes runs older than retentionDays and preserves critical runs ahead of clean runs under maxRuns", () => {
        const runs: SyncRunRecord[] = [];
        // Expired run (40 days old)
        runs.push(
            makeRun({
                events: [{ kind: "error", message: "Old error" }],
                finishedAt: baseNow - 40 * dayMs,
                id: "expired-critical",
                status: "failed",
                summary: { ...createEmptyRunSummary(), errors: 1 }
            })
        );
        // 15 critical runs inside 30-day window (older than routine runs)
        for (let i: number = 0; i < 15; i += 1) {
            runs.push(
                makeRun({
                    events: [
                        {
                            conflictCopyPath: `Doc${i}.conflict-20261120-000000.md`,
                            kind: "conflict",
                            path: `Doc${i}.md`,
                            resolution: "keep_both"
                        }
                    ],
                    finishedAt: baseNow - (20 * dayMs) + i * 1000,
                    id: `critical-${i}`,
                    summary: {
                        ...createEmptyRunSummary(),
                        conflictsKeepBoth: 1,
                        conflictsResolved: 1
                    }
                })
            );
        }
        // 100 newer routine upload runs inside 30-day window
        for (let i: number = 0; i < 100; i += 1) {
            runs.push(
                makeRun({
                    events: [{ kind: "upload", path: `Routine${i}.md`, size: 10 }],
                    finishedAt: baseNow - (5 * dayMs) + i * 1000,
                    id: `routine-${i}`,
                    summary: { ...createEmptyRunSummary(), uploaded: 1 }
                })
            );
        }

        const pruned: SyncRunRecord[] = pruneHistoryRuns(
            runs,
            baseNow,
            30,
            MAX_HISTORY_RUNS
        );
        expect(pruned.length).toBe(MAX_HISTORY_RUNS);
        expect(pruned.some((r: SyncRunRecord) => r.id === "expired-critical")).toBe(
            false
        );
        // All 15 in-window critical runs survive while oldest routine runs are evicted
        const criticalSurviving: SyncRunRecord[] = pruned.filter(
            (r: SyncRunRecord) => isCriticalRun(r)
        );
        expect(criticalSurviving.length).toBe(15);
        expect(pruned.some((r: SyncRunRecord) => r.id === "routine-0")).toBe(false);
        expect(pruned.some((r: SyncRunRecord) => r.id === "routine-99")).toBe(true);
    });

    it("enforces maxBytes by compacting older runs to summary-only before evicting or trimming latest run", () => {
        const bigEvents: SyncLogEvent[] = [];
        for (let i: number = 0; i < 80; i += 1) {
            bigEvents.push({
                kind: "upload",
                path: `Folder/SubFolder/LongDocumentNameForBudgetTest-${i}.md`,
                size: 1024
            });
        }
        const olderClean: SyncRunRecord = makeRun({
            events: bigEvents,
            finishedAt: baseNow - 3000,
            id: "older-clean",
            summary: { ...createEmptyRunSummary(), uploaded: 80 }
        });
        const olderCritical: SyncRunRecord = makeRun({
            events: [
                {
                    conflictCopyPath: "Important.conflict-20261124-120000.md",
                    kind: "conflict",
                    path: "Important.md",
                    resolution: "keep_both"
                },
                ...bigEvents.slice(0, 40)
            ],
            finishedAt: baseNow - 2000,
            id: "older-critical",
            summary: {
                ...createEmptyRunSummary(),
                conflictsKeepBoth: 1,
                conflictsResolved: 1,
                uploaded: 40
            }
        });
        const newest: SyncRunRecord = makeRun({
            events: [
                { kind: "error", message: "Timeout", path: "LatestFail.md" },
                ...bigEvents.slice(0, 20)
            ],
            finishedAt: baseNow,
            id: "newest",
            status: "partial",
            summary: { ...createEmptyRunSummary(), errors: 1, uploaded: 20 }
        });

        // Tight budget that fits summaries + newest events, forcing Phase A1 compaction on olderClean
        const compacted: SyncRunRecord[] = pruneHistoryRuns(
            [newest, olderCritical, olderClean],
            baseNow,
            30,
            100,
            6000
        );
        expect(compacted.length).toBe(3);
        const foundOlderClean: SyncRunRecord | undefined = compacted.find(
            (r: SyncRunRecord) => r.id === "older-clean"
        );
        expect(foundOlderClean?.detailsPruned).toBe(true);
        expect(foundOlderClean?.events).toEqual([]);
        expect(foundOlderClean?.omittedEvents).toBe(80);
        expect(foundOlderClean?.summary.uploaded).toBe(80);

        // Extremely tight budget (1500 bytes) forces eviction & latest run priority trimming while keeping the error
        const tight: SyncRunRecord[] = pruneHistoryRuns(
            [newest, olderCritical, olderClean],
            baseNow,
            30,
            100,
            1500
        );
        expect(tight.length).toBeGreaterThanOrEqual(1);
        expect(tight[0]?.id).toBe("newest");
        expect(
            new TextEncoder().encode(
                JSON.stringify({ runs: tight, version: CURRENT_HISTORY_VERSION })
            ).byteLength
        ).toBeLessThanOrEqual(1500);
        expect(tight[0]?.events[0]?.kind).toBe("error");
    });

    it("redacts sensitive credentials, truncates oversized messages, strips null padding, and recovers from corrupt or oversized files", async () => {
        const { adapter, files } = createMockHistoryAdapter();
        const warnSpy = vi.spyOn(log, "warn").mockImplementation((): void => undefined);
        const store: SyncHistoryStore = new SyncHistoryStore(
            adapter,
            historyPath,
            ".obsidian"
        );

        const longSecretMsg: string =
            "Authorization: Basic c2VjcmV0OnBhc3M= https://alice:topsecret@cloud.example.com " +
            "x".repeat(MAX_EVENT_MESSAGE_LENGTH + 100);
        await store.recordRun(
            makeRun({
                events: [{ kind: "error", message: longSecretMsg, path: "Note.md" }],
                finishedAt: baseNow,
                id: "secret-run",
                status: "partial",
                summary: { ...createEmptyRunSummary(), errors: 1 }
            }),
            30,
            baseNow
        );

        const persistedRaw: string = files.get(historyPath) ?? "";
        expect(persistedRaw).not.toContain("c2VjcmV0OnBhc3M=");
        expect(persistedRaw).not.toContain("topsecret");
        expect(persistedRaw).toContain("Basic [REDACTED]");
        expect(persistedRaw).toContain("https://[REDACTED]@cloud.example.com");

        // Reload with null-byte padding
        files.set(historyPath, `\u0000\u0000${persistedRaw}\u0000`);
        const reloaded = await store.load(30, baseNow);
        expect(reloaded.runs.length).toBe(1);
        const reloadedMsg: string = reloaded.runs[0]?.events[0]?.message ?? "";
        expect(reloadedMsg.length).toBeLessThanOrEqual(MAX_EVENT_MESSAGE_LENGTH);
        expect(reloadedMsg.endsWith("...")).toBe(true);

        // Corrupt JSON resets safely
        files.set(historyPath, "{bad-json");
        const corruptLoaded = await store.load(30, baseNow);
        expect(corruptLoaded.runs).toEqual([]);
        expect(warnSpy).toHaveBeenCalled();

        // Clear writes empty history
        await store.clear();
        expect(store.getRuns()).toEqual([]);
        expect(JSON.parse(files.get(historyPath) ?? "{}")).toEqual({
            runs: [],
            version: CURRENT_HISTORY_VERSION
        });

        warnSpy.mockRestore();
    });

    it("serializes concurrent recordRun() writes and clones getRuns() defensively", async () => {
        const files: Map<string, string> = new Map<string, string>();
        let activeWrites: number = 0;
        let maxActiveWrites: number = 0;
        const adapter: DataAdapter = {
            exists: async (path: string): Promise<boolean> => files.has(path),
            mkdir: async (): Promise<void> => undefined,
            read: async (path: string): Promise<string> => files.get(path) ?? "{}",
            write: async (path: string, data: string): Promise<void> => {
                activeWrites += 1;
                if (activeWrites > maxActiveWrites) {
                    maxActiveWrites = activeWrites;
                }
                await Promise.resolve();
                files.set(path, data);
                activeWrites -= 1;
            }
        } as unknown as DataAdapter;

        const store: SyncHistoryStore = new SyncHistoryStore(
            adapter,
            historyPath,
            ".obsidian"
        );
        await store.load(30, baseNow);

        await Promise.all([
            store.recordRun(
                makeRun({
                    events: [{ kind: "upload", path: "A.md", size: 10 }],
                    finishedAt: baseNow,
                    id: "run-1",
                    summary: { ...createEmptyRunSummary(), uploaded: 1 }
                }),
                30,
                baseNow
            ),
            store.recordRun(
                makeRun({
                    events: [{ kind: "download", path: "B.md", size: 20 }],
                    finishedAt: baseNow + 1000,
                    id: "run-2",
                    summary: { ...createEmptyRunSummary(), downloaded: 1 }
                }),
                30,
                baseNow + 1000
            )
        ]);

        expect(maxActiveWrites).toBe(1);
        const runs: SyncRunRecord[] = store.getRuns();
        expect(runs.length).toBe(2);
        runs[0]!.events.push({ kind: "error", message: "mutated" });
        expect(store.getRuns()[0]?.events.length).toBe(1);
    });

    it("enforces strict allowlist in constructor rejecting workspace, plugin code, .git, .trash, other plugins, and invalid configDir", () => {
        const { adapter } = createMockHistoryAdapter();

        expect(
            () =>
                new SyncHistoryStore(
                    adapter,
                    ".obsidian/workspace.json",
                    ".obsidian"
                )
        ).toThrow("Invalid sync history file path");
        expect(
            () =>
                new SyncHistoryStore(
                    adapter,
                    ".obsidian/plugins/vaultdav/main.js",
                    ".obsidian"
                )
        ).toThrow("Invalid sync history file path");
        expect(
            () =>
                new SyncHistoryStore(
                    adapter,
                    ".obsidian/plugins/vaultdav/manifest.json",
                    ".obsidian"
                )
        ).toThrow("Invalid sync history file path");
        expect(
            () =>
                new SyncHistoryStore(
                    adapter,
                    ".obsidian/plugins/vaultdav",
                    ".obsidian"
                )
        ).toThrow("Invalid sync history file path");
        expect(
            () =>
                new SyncHistoryStore(
                    adapter,
                    ".obsidian/plugins/other-plugin/sync-history.json",
                    ".obsidian"
                )
        ).toThrow("Invalid sync history file path");
        expect(
            () => new SyncHistoryStore(adapter, ".git/config", ".obsidian")
        ).toThrow("Invalid sync history file path");
        expect(
            () =>
                new SyncHistoryStore(
                    adapter,
                    ".git/plugins/vaultdav/sync-history.json",
                    ".git"
                )
        ).toThrow("Invalid sync history file path");
        expect(
            () =>
                new SyncHistoryStore(
                    adapter,
                    ".git/plugins/vaultdav/sync-history.json"
                )
        ).toThrow("Invalid sync history file path");
        expect(
            () => new SyncHistoryStore(adapter, ".trash/note.md", ".obsidian")
        ).toThrow("Invalid sync history file path");
        expect(
            () =>
                new SyncHistoryStore(
                    adapter,
                    ".obsidian/plugins/vaultdav/sync-history.json",
                    "../escape"
                )
        ).toThrow("Invalid sync history file path");
        expect(
            () =>
                new SyncHistoryStore(
                    adapter,
                    "custom-config/plugins/vaultdav/sync-history.json",
                    "custom-config"
                )
        ).not.toThrow();
        expect(
            () =>
                new SyncHistoryStore(
                    adapter,
                    ".obsidian/plugins/vaultdav/sync-history.json"
                )
        ).not.toThrow();
    });

    it("prevents lost updates on cold-start concurrent recordRun() and prevents stale load() from clobbering clear() or recordRun()", async () => {
        const files: Map<string, string> = new Map<string, string>();
        let delayReads: boolean = true;
        const adapter: DataAdapter = {
            exists: async (path: string): Promise<boolean> => {
                if (delayReads) {
                    await new Promise<void>((resolve: () => void) => {
                        setTimeout(resolve, 10);
                    });
                }
                return files.has(path);
            },
            mkdir: async (): Promise<void> => undefined,
            read: async (path: string): Promise<string> => {
                if (delayReads) {
                    await new Promise<void>((resolve: () => void) => {
                        setTimeout(resolve, 20);
                    });
                }
                return files.get(path) ?? '{"runs":[],"version":1}';
            },
            write: async (path: string, data: string): Promise<void> => {
                await new Promise<void>((resolve: () => void) => {
                    setTimeout(resolve, 5);
                });
                files.set(path, data);
            }
        } as unknown as DataAdapter;

        // Cold-start concurrent recordRun() must retain both runs
        const coldStore: SyncHistoryStore = new SyncHistoryStore(
            adapter,
            historyPath,
            ".obsidian"
        );
        await Promise.all([
            coldStore.recordRun(
                makeRun({
                    events: [{ kind: "upload", path: "First.md", size: 10 }],
                    finishedAt: baseNow,
                    id: "cold-1",
                    summary: { ...createEmptyRunSummary(), uploaded: 1 }
                }),
                30,
                baseNow
            ),
            coldStore.recordRun(
                makeRun({
                    events: [{ kind: "download", path: "Second.md", size: 20 }],
                    finishedAt: baseNow + 1000,
                    id: "cold-2",
                    summary: { ...createEmptyRunSummary(), downloaded: 1 }
                }),
                30,
                baseNow + 1000
            )
        ]);
        expect(coldStore.getRuns().map((r: SyncRunRecord) => r.id)).toEqual([
            "cold-2",
            "cold-1"
        ]);

        // Stale load() overlapping with clear() must not resurrect cleared runs
        const loadDuringClear: Promise<unknown> = coldStore.load(30, baseNow + 2000);
        const clearOp: Promise<void> = coldStore.clear();
        await Promise.all([loadDuringClear, clearOp]);
        expect(coldStore.getRuns()).toEqual([]);

        // Stale load() overlapping with recordRun() must not drop the new run
        await coldStore.recordRun(
            makeRun({
                events: [{ kind: "upload", path: "Seed.md", size: 10 }],
                finishedAt: baseNow + 3000,
                id: "seed-run",
                summary: { ...createEmptyRunSummary(), uploaded: 1 }
            }),
            30,
            baseNow + 3000
        );
        const loadDuringRecord: Promise<unknown> = coldStore.load(30, baseNow + 4000);
        const recordOp: Promise<SyncRunRecord[]> = coldStore.recordRun(
            makeRun({
                events: [{ kind: "upload", path: "Fresh.md", size: 15 }],
                finishedAt: baseNow + 4000,
                id: "fresh-run",
                summary: { ...createEmptyRunSummary(), uploaded: 1 }
            }),
            30,
            baseNow + 4000
        );
        await Promise.all([loadDuringRecord, recordOp]);
        expect(coldStore.getRuns().map((r: SyncRunRecord) => r.id)).toEqual([
            "fresh-run",
            "seed-run"
        ]);
        delayReads = false;
    });

    it("blocks ReDoS messages and redacts huge truncated credential URLs without leaking password prefixes", async () => {
        const { adapter, files } = createMockHistoryAdapter();
        const store: SyncHistoryStore = new SyncHistoryStore(
            adapter,
            historyPath,
            ".obsidian"
        );

        const redosMsg: string = "a".repeat(100_000);
        const hugeSecretUrl: string = `Failed: https://alice:${"p".repeat(30_000)}@cloud.example.com/dav`;
        const startMs: number = performance.now();
        await store.recordRun(
            makeRun({
                events: [
                    { kind: "error", message: redosMsg, path: "Redos.md" },
                    { kind: "error", message: hugeSecretUrl, path: "Secret.md" }
                ],
                finishedAt: baseNow,
                id: "redos-run",
                status: "partial",
                summary: { ...createEmptyRunSummary(), errors: 2 }
            }),
            30,
            baseNow
        );
        const elapsedMs: number = performance.now() - startMs;

        expect(elapsedMs).toBeLessThan(250);
        const persisted: string = files.get(historyPath) ?? "";
        expect(persisted).not.toContain("alice:");
        expect(persisted).not.toContain("pppppp");
        expect(persisted).toContain("https://[REDACTED]");
    });

    it("handles O(N) large-scale run eviction, Phase C priority sorting, stat() pre-check, and 4 MB read limit", async () => {
        // 1. O(N) eviction with 20,000 runs (10k newer routine + 10k older critical)
        const manyRuns: SyncRunRecord[] = [];
        for (let i: number = 0; i < 10_000; i += 1) {
            manyRuns.push(
                makeRun({
                    finishedAt: baseNow - (20 * dayMs) + i * 1000,
                    id: `old-crit-${i}`,
                    status: "failed",
                    summary: { ...createEmptyRunSummary(), errors: 1 }
                })
            );
            manyRuns.push(
                makeRun({
                    finishedAt: baseNow - (5 * dayMs) + i * 1000,
                    id: `new-clean-${i}`,
                    summary: { ...createEmptyRunSummary(), uploaded: 1 }
                })
            );
        }
        const startPruneMs: number = performance.now();
        const pruned: SyncRunRecord[] = pruneHistoryRuns(
            manyRuns,
            baseNow,
            30,
            MAX_HISTORY_RUNS
        );
        const pruneElapsedMs: number = performance.now() - startPruneMs;
        expect(pruneElapsedMs).toBeLessThan(300);
        expect(pruned.length).toBe(MAX_HISTORY_RUNS);
        expect(pruned.every((r: SyncRunRecord) => isCriticalRun(r))).toBe(true);
        expect(pruned[0]?.id).toBe("old-crit-9999");

        // 2. Phase C must prioritize an error even when it appears at the END of latest.events
        const tailErrorEvents: SyncLogEvent[] = [];
        for (let i: number = 0; i < 40; i += 1) {
            tailErrorEvents.push({
                kind: "upload",
                path: `Folder/SubFolder/RoutineUploadItem-${i}.md`,
                size: 512
            });
        }
        tailErrorEvents.push({
            kind: "error",
            message: "Critical tail failure",
            path: "Critical.md"
        });
        const phaseCRun: SyncRunRecord = makeRun({
            events: tailErrorEvents,
            finishedAt: baseNow,
            id: "phase-c-tail-error",
            status: "partial",
            summary: { ...createEmptyRunSummary(), errors: 1, uploaded: 40 }
        });
        const trimmedPhaseC: SyncRunRecord[] = pruneHistoryRuns(
            [phaseCRun],
            baseNow,
            30,
            100,
            1200
        );
        expect(trimmedPhaseC.length).toBe(1);
        expect(trimmedPhaseC[0]?.events[0]?.kind).toBe("error");
        expect(trimmedPhaseC[0]?.events[0]?.path).toBe("Critical.md");
        expect(
            new TextEncoder().encode(
                JSON.stringify({
                    runs: trimmedPhaseC,
                    version: CURRENT_HISTORY_VERSION
                })
            ).byteLength
        ).toBeLessThanOrEqual(1200);

        // 3. load() rejects huge file via stat() BEFORE calling read()
        const readSpy = vi.fn(async (): Promise<string> => '{"runs":[],"version":1}');
        const statAdapter: DataAdapter = {
            exists: async (): Promise<boolean> => true,
            mkdir: async (): Promise<void> => undefined,
            read: readSpy,
            stat: async () => ({
                ctime: 0,
                mtime: 0,
                size: 10 * 1024 * 1024,
                type: "file" as const
            }),
            write: async (): Promise<void> => undefined
        } as unknown as DataAdapter;
        const warnSpy = vi.spyOn(log, "warn").mockImplementation((): void => undefined);
        const statStore: SyncHistoryStore = new SyncHistoryStore(
            statAdapter,
            historyPath,
            ".obsidian"
        );
        const oversizedStatResult = await statStore.load(30, baseNow);
        expect(oversizedStatResult.runs).toEqual([]);
        expect(readSpy).not.toHaveBeenCalled();

        // 4. load() rejects >4 MB file even when stat() is unavailable
        const { adapter: bigAdapter, files: bigFiles } = createMockHistoryAdapter();
        bigFiles.set(historyPath, "x".repeat(4 * 1024 * 1024 + 1));
        const bigStore: SyncHistoryStore = new SyncHistoryStore(
            bigAdapter,
            historyPath,
            ".obsidian"
        );
        const oversizedReadResult = await bigStore.load(30, baseNow);
        expect(oversizedReadResult.runs).toEqual([]);
        warnSpy.mockRestore();
    });

    it("rejects unsafe integer overflows and Object.prototype event kind lookups", async () => {
        const { adapter, files } = createMockHistoryAdapter();
        const extremePayload: string = JSON.stringify({
            runs: [
                {
                    collapsedCount: 1e308,
                    detailsPruned: false,
                    durationMs: 1e308,
                    events: [
                        {
                            kind: "upload",
                            path: "Extreme.md",
                            size: Number.MAX_SAFE_INTEGER + 100
                        }
                    ],
                    finishedAt: baseNow - 2000,
                    id: "extreme-overflow",
                    omittedEvents: 1e308,
                    startedAt: baseNow - 2100,
                    status: "success",
                    summary: {
                        ...createEmptyRunSummary(),
                        deletedLocal: 1e308,
                        uploaded: Number.MAX_VALUE
                    },
                    trigger: "manual"
                },
                {
                    collapsedCount: Number.MAX_SAFE_INTEGER,
                    detailsPruned: false,
                    durationMs: 10,
                    events: [],
                    finishedAt: baseNow - 1000,
                    id: "noop-max",
                    omittedEvents: 0,
                    startedAt: baseNow - 1010,
                    status: "success",
                    summary: createEmptyRunSummary(),
                    trigger: "auto"
                }
            ],
            version: CURRENT_HISTORY_VERSION
        });
        files.set(historyPath, extremePayload);

        const store: SyncHistoryStore = new SyncHistoryStore(
            adapter,
            historyPath,
            ".obsidian"
        );
        await store.load(30, baseNow);
        const loadedRuns: SyncRunRecord[] = store.getRuns();
        const extremeRun: SyncRunRecord | undefined = loadedRuns.find(
            (r: SyncRunRecord) => r.id === "extreme-overflow"
        );
        expect(extremeRun?.collapsedCount).toBe(1);
        expect(extremeRun?.durationMs).toBe(100);
        expect(extremeRun?.omittedEvents).toBe(0);
        expect(extremeRun?.summary.deletedLocal).toBe(0);
        expect(extremeRun?.summary.uploaded).toBe(0);
        expect(extremeRun?.events[0]?.size).toBeUndefined();

        // Folding onto a MAX_SAFE_INTEGER no-op saturates instead of overflowing to Infinity/null
        await store.recordRun(
            makeRun({
                collapsedCount: 5,
                finishedAt: baseNow,
                id: "noop-fold-overflow",
                startedAt: baseNow - 5,
                trigger: "auto"
            }),
            30,
            baseNow
        );
        const afterFold: SyncRunRecord | undefined = store.getRuns()[0];
        expect(afterFold?.collapsedCount).toBe(Number.MAX_SAFE_INTEGER);
        expect(Number.isSafeInteger(afterFold?.collapsedCount)).toBe(true);
        expect(files.get(historyPath)).not.toContain('"collapsedCount":null');

        // Prototype keys in capRunEvents() must not resolve to Object.prototype functions
        const protoEvents: SyncLogEvent[] = [
            { kind: "toString" as unknown as SyncLogEvent["kind"], path: "Proto.md" },
            { kind: "constructor" as unknown as SyncLogEvent["kind"], path: "Ctor.md" },
            { kind: "error", message: "Real error", path: "Err.md" }
        ];
        const capped = capRunEvents(protoEvents, 1);
        expect(capped.events).toEqual([
            { kind: "error", message: "Real error", path: "Err.md" }
        ]);
        expect(capped.omittedEvents).toBe(2);
    });

    it("persists bytesUploaded/bytesDownloaded and backfills legacy runs missing byte totals from events", async () => {
        const { adapter, files }: MockHistoryFs = createMockHistoryAdapter();
        const historyPath: string = ".obsidian/plugins/vaultdav/sync-history.json";
        const baseNow: number = Date.UTC(2026, 10, 24, 18, 0, 0);

        const legacyPayload: string = JSON.stringify({
            runs: [
                {
                    collapsedCount: 1,
                    detailsPruned: false,
                    durationMs: 400,
                    events: [
                        { isDirectory: false, kind: "upload", path: "A.md", size: 120 },
                        { isDirectory: false, kind: "download", path: "B.md", size: 300 },
                        {
                            conflictCopyPath: "C.conflict-20261124-120000.md",
                            isDirectory: false,
                            kind: "conflict",
                            path: "C.md",
                            resolution: "keep_both",
                            size: 80
                        },
                        {
                            isDirectory: false,
                            kind: "conflict",
                            path: "D.md",
                            resolution: "identical",
                            size: 50
                        }
                    ],
                    finishedAt: baseNow - 5000,
                    id: "legacy-run",
                    omittedEvents: 0,
                    startedAt: baseNow - 5400,
                    status: "success",
                    summary: {
                        conflictsIdentical: 1,
                        conflictsKeepBoth: 1,
                        conflictsNewestWins: 0,
                        conflictsResolved: 2,
                        deletedLocal: 0,
                        deletedLocalDirs: 0,
                        deletedRemote: 0,
                        deletedRemoteDirs: 0,
                        dirsCreatedLocal: 0,
                        dirsCreatedRemote: 0,
                        downloaded: 1,
                        errors: 0,
                        uploaded: 1,
                        warnings: 0
                    },
                    trigger: "manual"
                },
                {
                    collapsedCount: 1,
                    detailsPruned: false,
                    durationMs: 300,
                    events: [],
                    finishedAt: baseNow - 1000,
                    id: "modern-run",
                    omittedEvents: 0,
                    startedAt: baseNow - 1300,
                    status: "success",
                    summary: {
                        ...createEmptyRunSummary(),
                        bytesDownloaded: 2048,
                        bytesUploaded: 1024,
                        downloaded: 1,
                        uploaded: 1
                    },
                    trigger: "manual"
                }
            ],
            version: CURRENT_HISTORY_VERSION
        });
        files.set(historyPath, legacyPayload);

        const store: SyncHistoryStore = new SyncHistoryStore(
            adapter,
            historyPath,
            ".obsidian"
        );
        await store.load(30, baseNow);
        const loadedRuns: SyncRunRecord[] = store.getRuns();
        const modernRun: SyncRunRecord | undefined = loadedRuns.find(
            (r: SyncRunRecord) => r.id === "modern-run"
        );
        const legacyRun: SyncRunRecord | undefined = loadedRuns.find(
            (r: SyncRunRecord) => r.id === "legacy-run"
        );
        expect(modernRun?.summary.bytesUploaded).toBe(1024);
        expect(modernRun?.summary.bytesDownloaded).toBe(2048);
        expect(legacyRun?.summary.bytesUploaded).toBe(200);
        expect(legacyRun?.summary.bytesDownloaded).toBe(350);
    });

    it("persists and reloads status 'cancelled', never folds cancelled runs into no-ops, and marks cancelled runs critical only with issues", async () => {
        const { adapter } = createMockHistoryAdapter();
        const store: SyncHistoryStore = new SyncHistoryStore(
            adapter,
            historyPath,
            ".obsidian"
        );

        const cleanCancelled: SyncRunRecord = makeRun({
            finishedAt: baseNow - 4_000,
            id: "cancelled-clean",
            status: "cancelled"
        });
        const cancelledWithError: SyncRunRecord = makeRun({
            events: [{ kind: "error", message: "HTTP 500", path: "A.md" }],
            finishedAt: baseNow - 3_000,
            id: "cancelled-error",
            status: "cancelled",
            summary: { ...createEmptyRunSummary(), errors: 1 }
        });
        const cancelledWithConflict: SyncRunRecord = makeRun({
            finishedAt: baseNow - 2_000,
            id: "cancelled-conflict",
            status: "cancelled",
            summary: { ...createEmptyRunSummary(), conflictsResolved: 1 }
        });
        const cancelledWithWarning: SyncRunRecord = makeRun({
            finishedAt: baseNow - 1_000,
            id: "cancelled-warning",
            status: "cancelled",
            summary: { ...createEmptyRunSummary(), warnings: 1 }
        });

        expect(isNoopRun(cleanCancelled)).toBe(false);
        expect(isCriticalRun(cleanCancelled)).toBe(false);
        expect(isCriticalRun(cancelledWithError)).toBe(true);
        expect(isCriticalRun(cancelledWithConflict)).toBe(true);
        expect(isCriticalRun(cancelledWithWarning)).toBe(true);

        // Consecutive no-op before and after cleanCancelled must NOT fold across it
        await store.recordRun(
            makeRun({ finishedAt: baseNow - 5_000, id: "noop-before" }),
            30,
            baseNow - 5_000
        );
        await store.recordRun(cleanCancelled, 30, baseNow - 4_000);
        await store.recordRun(cancelledWithError, 30, baseNow - 3_000);
        await store.recordRun(
            makeRun({ finishedAt: baseNow, id: "noop-after" }),
            30,
            baseNow
        );

        const reloadedStore: SyncHistoryStore = new SyncHistoryStore(
            adapter,
            historyPath,
            ".obsidian"
        );
        const reloaded = await reloadedStore.load(30, baseNow);
        expect(reloaded.runs.map((r: SyncRunRecord) => r.id)).toEqual([
            "noop-after",
            "cancelled-error",
            "cancelled-clean",
            "noop-before"
        ]);
        expect(reloaded.runs[1]?.status).toBe("cancelled");
        expect(reloaded.runs[2]?.status).toBe("cancelled");
        expect(reloaded.runs[2]?.collapsedCount).toBe(1);

        // Clean cancelled runs are evicted before critical cancelled runs under maxRuns pressure
        const pruned: SyncRunRecord[] = pruneHistoryRuns(
            [
                makeRun({
                    finishedAt: baseNow,
                    id: "newest-success",
                    status: "success"
                }),
                cleanCancelled,
                cancelledWithError,
                cancelledWithConflict,
                cancelledWithWarning
            ],
            baseNow,
            30,
            4
        );
        expect(pruned.map((r: SyncRunRecord) => r.id)).toEqual([
            "newest-success",
            "cancelled-warning",
            "cancelled-conflict",
            "cancelled-error"
        ]);
    });

    it("round-trips interactive conflict resolutions and conflictsInteractive, deserializes legacy summaries safely, and recovers legacy transfer bytes", async () => {
        const { adapter, files } = createMockHistoryAdapter();
        const store: SyncHistoryStore = new SyncHistoryStore(
            adapter,
            historyPath,
            ".obsidian"
        );

        const interactiveRun: SyncRunRecord = makeRun({
            events: [
                {
                    isDirectory: false,
                    kind: "conflict",
                    path: "Notes/Local.md",
                    resolution: "interactive_local",
                    size: 120
                },
                {
                    isDirectory: false,
                    kind: "conflict",
                    path: "Notes/Merged.md",
                    resolution: "interactive_merged",
                    size: 230
                },
                {
                    isDirectory: false,
                    kind: "conflict",
                    path: "Notes/Remote.md",
                    resolution: "interactive_remote",
                    size: 340
                }
            ],
            finishedAt: baseNow,
            id: "interactive-run",
            summary: {
                ...createEmptyRunSummary(),
                bytesDownloaded: 690,
                bytesUploaded: 350,
                conflictsInteractive: 3,
                conflictsResolved: 3
            }
        });
        await store.recordRun(interactiveRun, 30, baseNow);

        const reloadedStore: SyncHistoryStore = new SyncHistoryStore(
            adapter,
            historyPath,
            ".obsidian"
        );
        const reloaded = await reloadedStore.load(30, baseNow);
        expect(reloaded.runs).toHaveLength(1);
        expect(reloaded.runs[0]?.summary.conflictsInteractive).toBe(3);
        expect(reloaded.runs[0]?.events.map((e) => e.resolution)).toEqual([
            "interactive_local",
            "interactive_merged",
            "interactive_remote"
        ]);

        // Legacy payload missing conflictsInteractive and explicit bytesUploaded/bytesDownloaded
        files.set(
            historyPath,
            JSON.stringify({
                runs: [
                    {
                        collapsedCount: 1,
                        detailsPruned: false,
                        durationMs: 50,
                        events: [
                            {
                                kind: "conflict",
                                path: "Notes/Local.md",
                                resolution: "interactive_local",
                                size: 100
                            },
                            {
                                kind: "conflict",
                                path: "Notes/Merged.md",
                                resolution: "interactive_merged",
                                size: 250
                            },
                            {
                                kind: "conflict",
                                path: "Notes/Remote.md",
                                resolution: "interactive_remote",
                                size: 400
                            }
                        ],
                        finishedAt: baseNow,
                        id: "legacy-interactive-run",
                        omittedEvents: 0,
                        startedAt: baseNow - 50,
                        status: "success",
                        summary: {
                            conflictsIdentical: 0,
                            conflictsKeepBoth: 0,
                            conflictsNewestWins: 0,
                            conflictsResolved: 3,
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
                        },
                        trigger: "manual"
                    }
                ],
                version: 1
            })
        );
        const legacyStore: SyncHistoryStore = new SyncHistoryStore(
            adapter,
            historyPath,
            ".obsidian"
        );
        const legacyLoaded = await legacyStore.load(30, baseNow);
        expect(legacyLoaded.runs).toHaveLength(1);
        expect(legacyLoaded.runs[0]?.summary.conflictsInteractive).toBe(0);
        expect(legacyLoaded.runs[0]?.summary.bytesUploaded).toBe(350);
        expect(legacyLoaded.runs[0]?.summary.bytesDownloaded).toBe(400);
    });

    it("prevents folding expired no-op runs, clamps clock-skew firstCollapsedAt, recovers from missing parent dir, flattens control chars, and rejects future schema versions", async () => {
        const { adapter, files } = createMockHistoryAdapter();
        const historyPath: string = ".obsidian/plugins/vaultdav/sync-history.json";
        const store: SyncHistoryStore = new SyncHistoryStore(
            adapter,
            historyPath,
            ".obsidian"
        );
        const dayMs: number = 86_400_000;
        const oldNow: number = 1_760_000_000_000;

        // 1. Expired no-op run must not be resurrected by folding a fresh no-op run
        await store.recordRun(
            makeRun({
                finishedAt: oldNow,
                id: "expired-noop",
                startedAt: oldNow - 500
            }),
            7,
            oldNow
        );
        const freshNow: number = oldNow + 10 * dayMs;
        const afterFresh: SyncRunRecord[] = await store.recordRun(
            makeRun({
                finishedAt: freshNow,
                id: "fresh-noop",
                startedAt: freshNow - 200
            }),
            7,
            freshNow
        );
        expect(afterFresh).toHaveLength(1);
        expect(afterFresh[0]?.id).toBe("fresh-noop");
        expect(afterFresh[0]?.collapsedCount).toBe(1);
        expect(afterFresh[0]?.firstCollapsedAt).toBeUndefined();

        // 2. Clock regression does not produce firstCollapsedAt > startedAt
        const regressed: SyncRunRecord[] = await store.recordRun(
            makeRun({
                finishedAt: freshNow - 5000,
                id: "regressed-noop",
                startedAt: freshNow - 5500
            }),
            7,
            freshNow
        );
        expect(regressed[0]?.collapsedCount).toBe(2);
        expect(
            (regressed[0]?.firstCollapsedAt ?? Number.POSITIVE_INFINITY) <=
                (regressed[0]?.startedAt ?? 0)
        ).toBe(true);

        // 3. Control characters in event messages are flattened and secrets in run.id redacted
        const sanitizedRuns: SyncRunRecord[] = await store.recordRun(
            makeRun({
                events: [
                    {
                        kind: "error",
                        message: "line1\n\x1b[31mred\x00line2",
                        path: "Notes/A.md"
                    }
                ],
                finishedAt: freshNow + 1000,
                id: "Basic c2VjcmV0OnB3",
                startedAt: freshNow + 900,
                status: "failed",
                summary: { ...createEmptyRunSummary(), errors: 1 }
            }),
            7,
            freshNow + 1000
        );
        expect(sanitizedRuns[0]?.id).not.toContain("c2VjcmV0OnB3");
        const msg: string = sanitizedRuns[0]?.events[0]?.message ?? "";
        expect(util.hasControlChars(msg)).toBe(false);

        // 4. Future schema version resets safely
        const warnSpy = vi
            .spyOn(log, "warn")
            .mockImplementation((): void => undefined);
        try {
            files.set(
                historyPath,
                JSON.stringify({
                    runs: [
                        makeRun({
                            finishedAt: freshNow + 2000,
                            id: "future-run",
                            startedAt: freshNow + 1900
                        })
                    ],
                    version: 99
                })
            );
            const loadedFuture = await store.load(30, freshNow + 2000);
            expect(loadedFuture.runs).toEqual([]);
        } finally {
            warnSpy.mockRestore();
        }
    });

    it("prevents expired incoming no-ops from folding into fresh latest, enforces atomic writes, validates schema versions & strict booleans, and exposes ensureLoaded()/recordRunWithoutSnapshot()", async () => {
        const { adapter, files } = createMockHistoryAdapter();
        const store: SyncHistoryStore = new SyncHistoryStore(
            adapter,
            historyPath,
            ".obsidian"
        );

        // 1. Expired/backdated incoming no-op must NOT fold into fresh latest
        await store.recordRun(
            makeRun({
                finishedAt: baseNow,
                id: "fresh-noop",
                startedAt: baseNow - 100,
                trigger: "auto"
            }),
            7,
            baseNow
        );
        const afterBackdated: SyncRunRecord[] = await store.recordRun(
            makeRun({
                finishedAt: baseNow - 10 * dayMs,
                id: "expired-incoming-noop",
                startedAt: baseNow - 10 * dayMs - 100,
                trigger: "auto"
            }),
            7,
            baseNow
        );
        expect(afterBackdated).toHaveLength(1);
        expect(afterBackdated[0]?.id).toBe("fresh-noop");
        expect(afterBackdated[0]?.collapsedCount).toBe(1);
        expect(afterBackdated[0]?.firstCollapsedAt).toBeUndefined();

        // 2. Atomic write-before-mutate on clear(), recordRun(), and recordRunWithoutSnapshot()
        const writeSpy = vi.spyOn(adapter, "write");
        writeSpy.mockRejectedValueOnce(new Error("EIO: clear failed"));
        await expect(store.clear()).rejects.toThrow("EIO: clear failed");
        expect(store.getRuns().map((r: SyncRunRecord) => r.id)).toEqual([
            "fresh-noop"
        ]);

        writeSpy.mockRejectedValueOnce(new Error("EIO: recordRun failed"));
        await expect(
            store.recordRun(
                makeRun({
                    finishedAt: baseNow + 1000,
                    id: "failed-fold",
                    startedAt: baseNow + 900,
                    trigger: "auto"
                }),
                7,
                baseNow + 1000
            )
        ).rejects.toThrow("EIO: recordRun failed");
        expect(store.getRuns()).toHaveLength(1);
        expect(store.getRuns()[0]?.id).toBe("fresh-noop");
        expect(store.getRuns()[0]?.collapsedCount).toBe(1);

        writeSpy.mockRejectedValueOnce(new Error("EIO: recordNoSnap failed"));
        await expect(
            store.recordRunWithoutSnapshot(
                makeRun({
                    events: [{ kind: "upload", path: "Doc.md", size: 10 }],
                    finishedAt: baseNow + 2000,
                    id: "failed-nosnap",
                    summary: { ...createEmptyRunSummary(), uploaded: 1 }
                }),
                7,
                baseNow + 2000
            )
        ).rejects.toThrow("EIO: recordNoSnap failed");
        expect(store.getRuns().map((r: SyncRunRecord) => r.id)).toEqual([
            "fresh-noop"
        ]);

        // 3. recordRunWithoutSnapshot() persists and updates state cleanly; ensureLoaded() reads disk once
        await store.recordRunWithoutSnapshot(
            makeRun({
                events: [{ kind: "upload", path: "Ok.md", size: 12 }],
                finishedAt: baseNow + 3000,
                id: "ok-nosnap",
                summary: { ...createEmptyRunSummary(), uploaded: 1 }
            }),
            7,
            baseNow + 3000
        );
        expect(store.getRuns().map((r: SyncRunRecord) => r.id)).toEqual([
            "ok-nosnap",
            "fresh-noop"
        ]);

        const readSpy = vi.spyOn(adapter, "read");
        const coldStore: SyncHistoryStore = new SyncHistoryStore(
            adapter,
            historyPath,
            ".obsidian"
        );
        await coldStore.ensureLoaded(7, baseNow + 3000);
        await coldStore.ensureLoaded(7, baseNow + 3000);
        expect(readSpy).toHaveBeenCalledTimes(1);
        expect(coldStore.getRuns().map((r: SyncRunRecord) => r.id)).toEqual([
            "ok-nosnap",
            "fresh-noop"
        ]);

        // 4. Strict schema version validation rejects 0, -1, 1.5, "1", null, 2
        const warnSpy = vi
            .spyOn(log, "warn")
            .mockImplementation((): void => undefined);
        try {
            for (const badVersion of [0, -1, 1.5, "1", null, 2]) {
                files.set(
                    historyPath,
                    JSON.stringify({
                        runs: [makeRun({ finishedAt: baseNow, id: "kept-if-bad" })],
                        version: badVersion
                    })
                );
                const badLoaded = await coldStore.load(30, baseNow);
                expect(
                    badLoaded.runs,
                    `history version ${JSON.stringify(badVersion)} must reset`
                ).toEqual([]);
            }
        } finally {
            warnSpy.mockRestore();
        }

        // 5. Strict detailsPruned boolean, clamped firstCollapsedAt, bounded/redacted run.id, and isNoopRun() checks
        const hugeSecretId: string = `https://alice:${"p".repeat(30_000)}@cloud.example.com/dav`;
        files.set(
            historyPath,
            JSON.stringify({
                runs: [
                    {
                        collapsedCount: 4,
                        detailsPruned: "false",
                        durationMs: 100,
                        events: [],
                        finishedAt: baseNow,
                        firstCollapsedAt: baseNow + 999_999,
                        id: hugeSecretId,
                        omittedEvents: 0,
                        startedAt: baseNow - 500,
                        status: "success",
                        summary: createEmptyRunSummary(),
                        trigger: "auto"
                    }
                ],
                version: CURRENT_HISTORY_VERSION
            })
        );
        const startIdMs: number = performance.now();
        const sanitizedLoaded = await coldStore.load(30, baseNow);
        expect(performance.now() - startIdMs).toBeLessThan(200);
        expect(sanitizedLoaded.runs).toHaveLength(1);
        expect(sanitizedLoaded.runs[0]?.detailsPruned).toBe(false);
        expect(sanitizedLoaded.runs[0]?.firstCollapsedAt).toBe(baseNow - 500);
        expect(sanitizedLoaded.runs[0]?.id).not.toContain("alice:");
        expect(sanitizedLoaded.runs[0]?.id).not.toContain("pppppp");
        expect(sanitizedLoaded.runs[0]?.id).toContain("https://[REDACTED]");

        expect(
            isNoopRun(
                makeRun({
                    detailsPruned: true,
                    finishedAt: baseNow,
                    id: "pruned-noop"
                })
            )
        ).toBe(false);
        for (const conflictField of [
            "conflictsIdentical",
            "conflictsInteractive",
            "conflictsKeepBoth",
            "conflictsNewestWins"
        ] as const) {
            expect(
                isNoopRun(
                    makeRun({
                        finishedAt: baseNow,
                        id: `conflict-${conflictField}`,
                        summary: {
                            ...createEmptyRunSummary(),
                            [conflictField]: 1
                        }
                    })
                ),
                `isNoopRun must return false when ${conflictField} > 0`
            ).toBe(false);
        }

        // 6. pruneHistoryRuns() preserves input immutability even with deferred cloning
        const inputRun: SyncRunRecord = makeRun({
            events: Array.from({ length: 30 }, (_unused, index: number) => ({
                kind: "upload" as const,
                path: `Folder/LongInputImmutabilityPath-${index}.md`,
                size: 512
            })),
            finishedAt: baseNow,
            id: "immutable-input",
            summary: { ...createEmptyRunSummary(), uploaded: 30 }
        });
        const prunedImmutable: SyncRunRecord[] = pruneHistoryRuns(
            [inputRun],
            baseNow,
            30,
            100,
            1200
        );
        expect(prunedImmutable[0]?.events.length).toBeLessThan(30);
        expect(inputRun.events.length).toBe(30);
        expect(inputRun.detailsPruned).toBe(false);
    });

    it("sanitizes rename_local events with oldPath normalization and priority 4, hydrates renamedLocal from legacy history, and treats rename-only runs as non-noop", async () => {
        const { adapter, files } = createMockHistoryAdapter();
        const historyPath: string = ".obsidian/plugins/vaultdav/sync-history.json";
        const baseNow: number = 1_760_000_000_000;

        // 1. createEmptyRunSummary includes renamedLocal: 0 and isNoopRun returns false for rename-only runs
        expect(createEmptyRunSummary().renamedLocal).toBe(0);
        const renameOnlyRun: SyncRunRecord = makeRun({
            events: [
                {
                    isDirectory: false,
                    kind: "rename_local",
                    oldPath: "OldDir/a.md",
                    path: "NewDir/b.md",
                    size: 128
                }
            ],
            finishedAt: baseNow,
            id: "rename-only",
            summary: { ...createEmptyRunSummary(), renamedLocal: 1 }
        });
        expect(isNoopRun(renameOnlyRun)).toBe(false);
        expect(
            isNoopRun(
                makeRun({
                    events: [],
                    finishedAt: baseNow,
                    id: "rename-count-only",
                    summary: { ...createEmptyRunSummary(), renamedLocal: 2 }
                })
            )
        ).toBe(false);

        // 2. capRunEvents ranks rename_local at priority 4 (below delete_local/3, above create_local_dir/5)
        const capped = capRunEvents(
            [
                { isDirectory: true, kind: "create_local_dir", path: "DirA" },
                {
                    isDirectory: false,
                    kind: "rename_local",
                    oldPath: "Old/a.md",
                    path: "New/b.md",
                    size: 64
                },
                { isDirectory: false, kind: "delete_local", path: "Deleted.md" }
            ],
            2
        );
        expect(capped.events.map((ev: SyncLogEvent) => ev.kind)).toEqual([
            "delete_local",
            "rename_local"
        ]);
        expect(capped.events[1]?.oldPath).toBe("Old/a.md");

        // 3. Reloading legacy JSON hydrates renamedLocal to 0 and sanitizes rename_local oldPath
        files.set(
            historyPath,
            JSON.stringify({
                runs: [
                    {
                        collapsedCount: 1,
                        detailsPruned: false,
                        durationMs: 120,
                        events: [
                            {
                                isDirectory: false,
                                kind: "rename_local",
                                oldPath: " /OldDir//Note.md ",
                                path: "NewDir/Note.md",
                                size: 256
                            },
                            {
                                isDirectory: false,
                                kind: "rename_local",
                                oldPath: "../escape.md",
                                path: "Safe.md",
                                size: 32
                            }
                        ],
                        finishedAt: baseNow,
                        id: "rename-sanitized",
                        omittedEvents: 0,
                        startedAt: baseNow - 120,
                        status: "success",
                        summary: {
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
                            renamedLocal: 2.9,
                            uploaded: 0,
                            warnings: 0
                        },
                        trigger: "manual"
                    },
                    {
                        collapsedCount: 1,
                        detailsPruned: false,
                        durationMs: 80,
                        events: [],
                        finishedAt: baseNow - 5000,
                        id: "legacy-without-renamed",
                        omittedEvents: 0,
                        startedAt: baseNow - 5080,
                        status: "success",
                        summary: {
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
                        },
                        trigger: "auto"
                    }
                ],
                version: CURRENT_HISTORY_VERSION
            })
        );
        const store: SyncHistoryStore = new SyncHistoryStore(
            adapter,
            historyPath,
            ".obsidian"
        );
        const loaded = await store.load(30, baseNow);
        expect(loaded.runs).toHaveLength(2);
        const renamedRun: SyncRunRecord | undefined = loaded.runs.find(
            (r: SyncRunRecord) => r.id === "rename-sanitized"
        );
        expect(renamedRun?.summary.renamedLocal).toBe(2);
        expect(renamedRun?.events[0]?.oldPath).toBe("OldDir/Note.md");
        expect(renamedRun?.events[1]?.oldPath).toBeUndefined();
        const legacyRun: SyncRunRecord | undefined = loaded.runs.find(
            (r: SyncRunRecord) => r.id === "legacy-without-renamed"
        );
        expect(legacyRun?.summary.renamedLocal).toBe(0);
    });

    it("blocks control-character smuggling in event messages, preserves UTF-16 surrogate pairs on truncation, and uses exact binary search for latest-run budget trimming", async () => {
        const { adapter, files } = createMockHistoryAdapter();
        const store: SyncHistoryStore = new SyncHistoryStore(
            adapter,
            historyPath,
            ".obsidian"
        );

        // 1. Control-character smuggling bypasses must be flattened BEFORE redaction
        const smuggledEvents: SyncLogEvent[] = [
            {
                kind: "error",
                message: "Authorization: Basic\x00 c2VjcmV0OnBhc3M=",
                path: "A.md"
            },
            {
                kind: "error",
                message: "Bearer\x07\tmy-secret-token-123",
                path: "B.md"
            },
            {
                kind: "error",
                message: "ht\x00tps://al\x01ice:top\x02secret@cloud.example.com/dav",
                path: "C.md"
            },
            {
                kind: "error",
                message: "https\x00://alice:topsecret@cloud.example.com/dav",
                path: "D.md"
            },
            {
                kind: "error",
                message: `ht\x00tps://alice:${"p".repeat(20_000)}@cloud.example.com/dav`,
                path: "E.md"
            }
        ];

        const recorded: SyncRunRecord[] = await store.recordRun(
            makeRun({
                events: smuggledEvents,
                finishedAt: baseNow,
                id: "smuggle-run",
                status: "partial",
                summary: { ...createEmptyRunSummary(), errors: 5 }
            }),
            30,
            baseNow
        );
        const persisted: string = files.get(historyPath) ?? "";
        expect(persisted).not.toContain("c2VjcmV0OnBhc3M=");
        expect(persisted).not.toContain("my-secret-token-123");
        expect(persisted).not.toContain("topsecret");
        expect(persisted).not.toContain("alice:");
        expect(persisted).not.toContain("pppppp");

        const savedMsgs: string[] = (recorded[0]?.events ?? []).map(
            (ev: SyncLogEvent) => ev.message ?? ""
        );
        expect(savedMsgs[0]).toBe("Authorization: Basic [REDACTED]");
        expect(savedMsgs[1]).toBe("Bearer [REDACTED]");
        expect(savedMsgs[2]).toBe("https://[REDACTED]@cloud.example.com/dav");
        expect(savedMsgs[3]).toBe("https://[REDACTED]@cloud.example.com/dav");
        expect(savedMsgs[4]).toBe("https://[REDACTED]");

        // 2. UTF-16 truncation must not split surrogate pairs in event messages or run IDs
        const highSurrogatePrefixMsg: string = `${"a".repeat(MAX_EVENT_MESSAGE_LENGTH - 4)}😀extra`;
        const highSurrogateRunId: string = `${"r".repeat(63)}😀tail`;
        const surrogateRuns: SyncRunRecord[] = await store.recordRun(
            makeRun({
                events: [
                    {
                        kind: "error",
                        message: highSurrogatePrefixMsg,
                        path: "Surrogate.md"
                    }
                ],
                finishedAt: baseNow + 1000,
                id: highSurrogateRunId,
                status: "partial",
                summary: { ...createEmptyRunSummary(), errors: 1 }
            }),
            30,
            baseNow + 1000
        );
        const savedSurrogateMsg: string =
            surrogateRuns[0]?.events[0]?.message ?? "";
        const savedSurrogateId: string = surrogateRuns[0]?.id ?? "";
        expect(savedSurrogateMsg).toBe(
            `${"a".repeat(MAX_EVENT_MESSAGE_LENGTH - 4)}...`
        );
        expect(savedSurrogateId).toBe("r".repeat(63));
        const hasLoneSurrogate = (text: string): boolean => {
            for (let i: number = 0; i < text.length; i += 1) {
                const code: number = text.charCodeAt(i);
                if (code >= 0xd800 && code <= 0xdbff) {
                    const next: number =
                        i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
                    if (next < 0xdc00 || next > 0xdfff) {
                        return true;
                    }
                    i += 1;
                } else if (code >= 0xdc00 && code <= 0xdfff) {
                    return true;
                }
            }
            return false;
        };
        expect(hasLoneSurrogate(savedSurrogateMsg)).toBe(false);
        expect(hasLoneSurrogate(savedSurrogateId)).toBe(false);

        // 3. Exact binary search retains maximum fitting events (17 of 20 instead of halving to 10)
        const uniformEvents: SyncLogEvent[] = Array.from(
            { length: 20 },
            (_unused, idx: number) => ({
                kind: "upload" as const,
                path: `Notes/BinaryBudgetItem-${String(idx).padStart(2, "0")}.md`,
                size: 100
            })
        );
        const fullRun: SyncRunRecord = makeRun({
            events: uniformEvents,
            finishedAt: baseNow + 2000,
            id: "binary-search-run",
            summary: { ...createEmptyRunSummary(), uploaded: 20 }
        });
        const expected17Run: SyncRunRecord = makeRun({
            events: uniformEvents.slice(0, 17),
            finishedAt: baseNow + 2000,
            id: "binary-search-run",
            omittedEvents: 3,
            summary: { ...createEmptyRunSummary(), uploaded: 20 }
        });
        const budgetFor17Bytes: number =
            new TextEncoder().encode(
                JSON.stringify({
                    runs: [expected17Run],
                    version: CURRENT_HISTORY_VERSION
                })
            ).byteLength + 5;

        const trimmedExact: SyncRunRecord[] = pruneHistoryRuns(
            [fullRun],
            baseNow + 2000,
            30,
            100,
            budgetFor17Bytes
        );
        expect(trimmedExact).toHaveLength(1);
        expect(trimmedExact[0]?.events).toHaveLength(17);
        expect(trimmedExact[0]?.omittedEvents).toBe(3);
        expect(trimmedExact[0]?.detailsPruned).toBe(false);
        expect(
            new TextEncoder().encode(
                JSON.stringify({
                    runs: trimmedExact,
                    version: CURRENT_HISTORY_VERSION
                })
            ).byteLength
        ).toBeLessThanOrEqual(budgetFor17Bytes);

        // Budget smaller than 1 event trims to 0 and sets detailsPruned=true
        const trimmedToZero: SyncRunRecord[] = pruneHistoryRuns(
            [
                makeRun({
                    events: [
                        {
                            kind: "error",
                            message: "x".repeat(450),
                            path: "HugeSingleEvent.md"
                        },
                        {
                            kind: "error",
                            message: "y".repeat(450),
                            path: "HugeSingleEvent2.md"
                        }
                    ],
                    finishedAt: baseNow + 2000,
                    id: "zero-fit-run",
                    status: "failed",
                    summary: { ...createEmptyRunSummary(), errors: 2 }
                })
            ],
            baseNow + 2000,
            30,
            100,
            1024
        );
        expect(trimmedToZero).toHaveLength(1);
        expect(trimmedToZero[0]?.events).toEqual([]);
        expect(trimmedToZero[0]?.omittedEvents).toBe(2);
        expect(trimmedToZero[0]?.detailsPruned).toBe(true);
    });
});
