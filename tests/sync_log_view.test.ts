import type { App, EventRef, TAbstractFile, TFile, WorkspaceLeaf } from "obsidian";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { log } from "../src/log";
import type VaultDavPlugin from "../src/main";
import { createEmptyRunSummary } from "../src/sync/history";
import type {
    ActiveConflictItem,
    ConfigSyncOptions,
    ConflictResolutionMode,
    SyncEventKind,
    SyncLogEvent,
    SyncRunRecord
} from "../src/types";
import { util } from "../src/utilities";
import {
    addSafeBytes,
    normalizeRunSummaryMetrics,
    shouldAutoFollowLatestRun
} from "../src/ui/sync_log_model";
import {
    calculateTotalTransferBytes,
    collectActiveConflicts,
    CONFLICT_PAGE_SIZE,
    EVENT_PAGE_SIZE,
    formatDateGroupLabel,
    formatDuration,
    formatRunSummaryMarkdown,
    formatTimeOfDay,
    formatTimestamp,
    matchesEventFilter,
    matchesRunFilter,
    RUN_PAGE_SIZE,
    SYNC_LOG_VIEW_TYPE,
    SyncLogView
} from "../src/ui/sync_log_view";
import { SyncLogWorkspaceController } from "../src/ui/sync_log_workspace";
import {
    TFile as MockTFile,
    TFolder as MockTFolder,
    WorkspaceLeaf as MockWorkspaceLeaf
} from "./obsidian_mock";

function createMockTFile(path: string, mtime: number, size: number): TFile {
    return {
        basename: path,
        extension: "md",
        name: path.split("/").pop() ?? path,
        path,
        stat: {
            ctime: mtime,
            mtime,
            size
        }
    } as unknown as TFile;
}

function createSampleRun(
    overrides: Partial<SyncRunRecord> & { id: string }
): SyncRunRecord {
    return {
        collapsedCount: overrides.collapsedCount ?? 1,
        detailsPruned: overrides.detailsPruned ?? false,
        durationMs: overrides.durationMs ?? 1450,
        events: overrides.events ?? [],
        finishedAt: overrides.finishedAt ?? 1_760_000_000_000,
        firstCollapsedAt: overrides.firstCollapsedAt,
        id: overrides.id,
        omittedEvents: overrides.omittedEvents ?? 0,
        startedAt: overrides.startedAt ?? 1_759_999_998_550,
        status: overrides.status ?? "success",
        summary: {
            ...createEmptyRunSummary(),
            ...(overrides.summary ?? {})
        },
        trigger: overrides.trigger ?? "manual"
    };
}

describe("SyncLogView and formatting helpers", () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });

    it("formats durations, timestamps, date groups, active conflicts, run/event filters, and Markdown summaries accurately", () => {
        expect(formatDuration(0)).toBe("0 ms");
        expect(formatDuration(Number.NaN)).toBe("0 ms");
        expect(formatDuration(450)).toBe("450 ms");
        expect(formatDuration(1450)).toBe("1.4 s");
        expect(formatDuration(59_949)).toBe("59.9 s");
        expect(formatDuration(59_950)).toBe("1m 0s");
        expect(formatDuration(119_500)).toBe("2m 0s");
        expect(formatDuration(125_000)).toBe("2m 5s");

        expect(formatTimestamp(0)).toBe("Unknown time");
        expect(formatTimestamp(Number.NaN)).toBe("Unknown time");
        expect(formatTimestamp(1_760_000_000_000)).toMatch(
            /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/
        );
        expect(formatTimeOfDay(0)).toBe("Unknown time");
        expect(formatTimeOfDay(Number.NaN)).toBe("Unknown time");
        expect(formatTimeOfDay(1_760_000_000_000)).toMatch(
            /^\d{2}:\d{2}:\d{2}$/
        );

        const referenceNow: number = new Date(2026, 10, 24, 15, 0, 0).getTime();
        const sameDayTs: number = new Date(2026, 10, 24, 9, 30, 0).getTime();
        const yesterdayTs: number = new Date(2026, 10, 23, 21, 15, 0).getTime();
        const olderTs: number = new Date(2026, 10, 20, 8, 0, 0).getTime();
        expect(formatDateGroupLabel(0, referenceNow)).toBe("Unknown date");
        expect(formatDateGroupLabel(Number.NaN, referenceNow)).toBe(
            "Unknown date"
        );
        expect(formatDateGroupLabel(sameDayTs, referenceNow)).toBe("Today");
        expect(formatDateGroupLabel(yesterdayTs, referenceNow)).toBe(
            "Yesterday"
        );
        expect(formatDateGroupLabel(olderTs, referenceNow)).toBe("2026-11-20");

        const files: TFile[] = [
            createMockTFile("Notes/Daily.md", 1000, 100),
            createMockTFile(
                "Notes/Daily.conflict-20261124-100000.md",
                2000,
                512
            ),
            createMockTFile(
                "Notes/Meeting.conflict-20261124-120000-2.md",
                5000,
                1024
            )
        ];
        const active = collectActiveConflicts(files);
        expect(active).toEqual([
            {
                conflictPath: "Notes/Meeting.conflict-20261124-120000-2.md",
                mtime: 5000,
                originalPath: "Notes/Meeting.md",
                size: 1024,
                timestampUtc: "2026-11-24 12:00:00 UTC"
            },
            {
                conflictPath: "Notes/Daily.conflict-20261124-100000.md",
                mtime: 2000,
                originalPath: "Notes/Daily.md",
                size: 512,
                timestampUtc: "2026-11-24 10:00:00 UTC"
            }
        ]);

        const conflictEvent: SyncLogEvent = {
            conflictCopyPath: "Notes/Daily.conflict-20261124-100000.md",
            kind: "conflict",
            path: "Notes/Daily.md",
            resolution: "keep_both",
            size: 512
        };
        expect(matchesEventFilter(conflictEvent, "conflicts", "")).toBe(true);
        expect(matchesEventFilter(conflictEvent, "uploads", "")).toBe(false);
        expect(matchesEventFilter(conflictEvent, "all", "daily.conflict")).toBe(
            true
        );
        expect(matchesEventFilter(conflictEvent, "all", "nonexistent")).toBe(
            false
        );

        const conflictRun: SyncRunRecord = createSampleRun({
            events: [conflictEvent],
            id: "run-1",
            summary: {
                ...createEmptyRunSummary(),
                conflictsKeepBoth: 1,
                conflictsResolved: 1,
                uploaded: 2
            }
        });
        const noopRun: SyncRunRecord = createSampleRun({
            collapsedCount: 4,
            events: [],
            id: "run-noop",
            trigger: "auto"
        });
        const uploadRun: SyncRunRecord = createSampleRun({
            events: [
                {
                    isDirectory: false,
                    kind: "upload",
                    path: "Projects/Budget.md",
                    size: 1024
                }
            ],
            id: "run-upload",
            summary: {
                ...createEmptyRunSummary(),
                uploaded: 1
            }
        });

        expect(matchesRunFilter(noopRun, "all", "")).toBe(true);
        expect(matchesRunFilter(noopRun, "changes", "")).toBe(false);
        expect(matchesRunFilter(noopRun, "issues", "")).toBe(false);
        expect(matchesRunFilter(uploadRun, "changes", "")).toBe(true);
        expect(matchesRunFilter(uploadRun, "issues", "")).toBe(false);
        expect(matchesRunFilter(conflictRun, "issues", "")).toBe(true);
        expect(matchesRunFilter(uploadRun, "all", "budget.md")).toBe(true);
        expect(matchesRunFilter(uploadRun, "all", "missing-note")).toBe(false);

        const totals = calculateTotalTransferBytes([
            conflictRun,
            noopRun,
            uploadRun
        ]);
        expect(totals).toEqual({ downloaded: 0, uploaded: 1536 });

        const markdown: string = formatRunSummaryMarkdown(conflictRun, active);
        expect(markdown).toContain("# VaultDAV sync summary");
        expect(markdown).toContain("- Uploaded: 2 (512 B)");
        expect(markdown).toContain("- Downloaded: 0 (0 B)");
        expect(markdown).toContain("Notes/Daily.conflict-20261124-100000.md");
        expect(markdown).toContain("## Active conflict copies (2)");
    });

    it("omits Overview, renders active conflicts, grouped run history, inline run details, filters, search, file opening, copy summary, and two-step clear without inline styles", async () => {
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        const openLinkTextSpy = vi.fn().mockResolvedValue(undefined);
        const vaultFiles: TFile[] = [
            createMockTFile("Notes/Daily.md", 1000, 100),
            createMockTFile(
                "Notes/Daily.conflict-20261124-100000.md",
                2000,
                2048
            )
        ];
        const existingSet: Set<string> = new Set<string>(
            vaultFiles.map((f: TFile) => f.path)
        );

        const mockApp: App = {
            vault: {
                getAbstractFileByPath: (path: string) =>
                    existingSet.has(path) ? ({ path } as TFile) : null,
                getFiles: (): TFile[] => vaultFiles
            },
            workspace: {
                openLinkText: openLinkTextSpy
            }
        } as unknown as App;

        let historyRuns: SyncRunRecord[] = [
            createSampleRun({
                events: [
                    {
                        conflictCopyPath:
                            "Notes/Daily.conflict-20261124-100000.md",
                        isDirectory: false,
                        kind: "conflict",
                        path: "Notes/Daily.md",
                        resolution: "keep_both",
                        size: 2048
                    },
                    {
                        isDirectory: false,
                        kind: "upload",
                        path: "Notes/Alpha.md",
                        size: 512
                    },
                    {
                        isDirectory: false,
                        kind: "error",
                        message: "HTTP 423 Locked",
                        path: "Notes/Missing.md"
                    }
                ],
                id: "run-latest",
                omittedEvents: 12,
                status: "partial",
                summary: {
                    ...createEmptyRunSummary(),
                    conflictsKeepBoth: 1,
                    conflictsResolved: 1,
                    errors: 1,
                    uploaded: 1
                }
            }),
            createSampleRun({
                collapsedCount: 5,
                events: [],
                finishedAt: 1_759_999_000_000,
                firstCollapsedAt: 1_759_995_000_000,
                id: "run-noop",
                status: "success",
                trigger: "auto"
            })
        ];

        const triggerSyncSpy = vi.fn().mockResolvedValue(null);
        const clearSyncHistorySpy = vi.fn(async (): Promise<void> => {
            historyRuns = [];
        });
        const mockPlugin: VaultDavPlugin = {
            clearSyncHistory: clearSyncHistorySpy,
            getSyncHistoryRuns: (): SyncRunRecord[] => historyRuns,
            isSyncing: false,
            loadSyncHistory: vi.fn(async (): Promise<SyncRunRecord[]> => historyRuns),
            triggerSync: triggerSyncSpy
        } as unknown as VaultDavPlugin;

        const leaf: MockWorkspaceLeaf = new MockWorkspaceLeaf(mockApp);
        const view: SyncLogView = new SyncLogView(
            leaf as unknown as import("obsidian").WorkspaceLeaf,
            mockPlugin
        );

        expect(view.getViewType()).toBe(SYNC_LOG_VIEW_TYPE);
        expect(view.getDisplayText()).toBe("Sync log");
        expect(view.getIcon()).toBe("history");

        await view.onOpen();

        // Overview section and stat grid must be completely removed
        expect(view.contentEl.querySelectorAll("[style]").length).toBe(0);
        expect(view.contentEl.querySelector(".vaultdav-log-stat-grid")).toBeNull();
        const sectionTitles: string[] = Array.from(
            view.contentEl.querySelectorAll(".vaultdav-log-section-title")
        ).map((el: Element) => el.textContent ?? "");
        expect(sectionTitles).not.toContain("Overview");

        // Active conflicts remain intact and clickable
        expect(view.contentEl.textContent).toContain("Active conflict copies (1)");
        expect(view.contentEl.textContent).toContain(
            "Notes/Daily.conflict-20261124-100000.md"
        );
        expect(view.contentEl.textContent).toContain(
            "12 routine event(s) omitted"
        );

        // Zero-count event filter chips (Downloads, Deletions, Folders) are omitted
        const chipLabels: string[] = Array.from(
            view.contentEl.querySelectorAll(
                ".vaultdav-log-details-section .vaultdav-log-chip"
            )
        ).map((el: Element) => el.textContent ?? "");
        expect(chipLabels).toEqual([
            "All (3)",
            "Conflicts (1)",
            "Errors & warnings (1)",
            "Uploads (1)"
        ]);

        // Clicking an active conflict copy opens it in Obsidian workspace
        const openCopyBtn: HTMLButtonElement | undefined = Array.from(
            view.contentEl.querySelectorAll("button")
        ).find((btn: HTMLButtonElement) => btn.textContent === "Open copy");
        expect(openCopyBtn).toBeDefined();
        openCopyBtn?.click();
        await Promise.resolve();
        expect(openLinkTextSpy).toHaveBeenCalledWith(
            "Notes/Daily.conflict-20261124-100000.md",
            "",
            false
        );

        // Clicking a missing file path notifies instead of creating an empty note
        const missingBtn: HTMLButtonElement | undefined = Array.from(
            view.contentEl.querySelectorAll("button")
        ).find((btn: HTMLButtonElement) => btn.textContent === "Notes/Missing.md");
        expect(missingBtn).toBeDefined();
        missingBtn?.click();
        await Promise.resolve();
        expect(notifySpy).toHaveBeenCalledWith(
            "File no longer exists in vault."
        );

        // Event filter chip "Conflicts (1)" narrows events to only the conflict row
        const conflictChip: HTMLButtonElement | undefined = Array.from(
            view.contentEl.querySelectorAll<HTMLButtonElement>(
                ".vaultdav-log-details-section button"
            )
        ).find((btn: HTMLButtonElement) => btn.textContent === "Conflicts (1)");
        expect(conflictChip).toBeDefined();
        conflictChip?.click();
        expect(view.contentEl.querySelectorAll(".vaultdav-log-event-row").length).toBe(
            1
        );

        // Path search filter filters visible events dynamically
        const searchInput: HTMLInputElement | null = view.contentEl.querySelector(
            ".vaultdav-log-search-input"
        );
        expect(searchInput).not.toBeNull();
        expect(searchInput?.getAttribute("autocapitalize")).toBe("none");
        expect(searchInput?.getAttribute("autocorrect")).toBe("off");
        expect(searchInput?.autocomplete).toBe("off");
        expect(searchInput?.spellcheck).toBe(false);
        if (searchInput !== null) {
            searchInput.value = "does-not-exist";
            searchInput.dispatchEvent(new Event("input"));
        }
        expect(view.contentEl.textContent).toContain(
            "No events match the current filter."
        );

        // Clicking a run updates Run details in place without rebuilding the run list
        const runListBefore: Element | null = view.contentEl.querySelector(
            ".vaultdav-log-run-list"
        );
        const runItems: HTMLButtonElement[] = Array.from(
            view.contentEl.querySelectorAll(".vaultdav-log-run-item")
        );
        expect(runItems.length).toBe(2);
        runItems[1]?.click();
        expect(view.contentEl.querySelector(".vaultdav-log-run-list")).toBe(
            runListBefore
        );
        expect(runItems[1]?.classList.contains("is-selected")).toBe(true);
        expect(runItems[0]?.classList.contains("is-selected")).toBe(false);
        expect(view.contentEl.textContent).toContain(
            "5 consecutive no-op checks folded"
        );
        // Zero-event no-op run hides redundant event search input
        expect(
            view.contentEl.querySelector(
                ".vaultdav-log-details-section .vaultdav-log-search-input"
            )
        ).toBeNull();

        // Copy summary uses clipboard
        const writeTextSpy = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: { writeText: writeTextSpy }
        });
        const copyBtn: HTMLButtonElement | undefined = Array.from(
            view.contentEl.querySelectorAll("button")
        ).find((btn: HTMLButtonElement) => btn.textContent === "Copy summary");
        copyBtn?.click();
        await Promise.resolve();
        expect(writeTextSpy).toHaveBeenCalledTimes(1);
        expect(notifySpy).toHaveBeenCalledWith(
            "Sync summary copied to clipboard."
        );

        // Two-step clear history
        const clearBtn: HTMLButtonElement | undefined = Array.from(
            view.contentEl.querySelectorAll("button")
        ).find((btn: HTMLButtonElement) => btn.textContent === "Clear history");
        clearBtn?.click();
        expect(clearSyncHistorySpy).not.toHaveBeenCalled();

        const confirmBtn: HTMLButtonElement | undefined = Array.from(
            view.contentEl.querySelectorAll("button")
        ).find((btn: HTMLButtonElement) => btn.textContent === "Confirm clear");
        expect(confirmBtn).toBeDefined();
        confirmBtn?.click();
        await Promise.resolve();
        expect(clearSyncHistorySpy).toHaveBeenCalledTimes(1);
        expect(view.contentEl.textContent).toContain(
            "No sync runs recorded yet."
        );
        expect(
            view.contentEl.querySelector(".vaultdav-log-details-section")
        ).toBeNull();

        await view.onClose();
        expect(view.contentEl.childElementCount).toBe(0);
    });

    it("stays clean and responsive with 120+ sync runs, 120+ events, 15+ conflict copies, run filters, pagination, and auto-follow selection", async () => {
        const baseNow: number = Date.now();
        const manyConflicts: TFile[] = [];
        for (let i: number = 0; i < CONFLICT_PAGE_SIZE + 5; i += 1) {
            const pad: string = String(i).padStart(2, "0");
            manyConflicts.push(
                createMockTFile(
                    `Notes/Note-${pad}.conflict-20261124-1000${pad}.md`,
                    baseNow - i * 1000,
                    256 + i
                )
            );
        }

        const largeEventList: SyncLogEvent[] = [];
        for (let i: number = 0; i < EVENT_PAGE_SIZE + 25; i += 1) {
            largeEventList.push({
                isDirectory: false,
                kind: "upload",
                path: `Bulk/File-${String(i).padStart(3, "0")}.md`,
                size: 128 + i
            });
        }

        const totalRuns: number = 120;
        let historyRuns: SyncRunRecord[] = [];
        for (let i: number = 0; i < totalRuns; i += 1) {
            const finishedAt: number = baseNow - i * 3_600_000;
            if (i === 0) {
                historyRuns.push(
                    createSampleRun({
                        events: largeEventList,
                        finishedAt,
                        id: "run-000",
                        startedAt: finishedAt - 2000,
                        summary: {
                            ...createEmptyRunSummary(),
                            uploaded: largeEventList.length
                        }
                    })
                );
            } else if (i % 30 === 0) {
                historyRuns.push(
                    createSampleRun({
                        events: [
                            {
                                isDirectory: false,
                                kind: "error",
                                message: `Timeout on file ${i}`,
                                path: `Errors/Fail-${i}.md`
                            }
                        ],
                        finishedAt,
                        id: `run-${String(i).padStart(3, "0")}`,
                        startedAt: finishedAt - 500,
                        status: "partial",
                        summary: {
                            ...createEmptyRunSummary(),
                            errors: 1
                        }
                    })
                );
            } else if (i % 2 === 0) {
                historyRuns.push(
                    createSampleRun({
                        events: [
                            {
                                isDirectory: false,
                                kind: "download",
                                path: `Sync/Item-${i}.md`,
                                size: 512
                            }
                        ],
                        finishedAt,
                        id: `run-${String(i).padStart(3, "0")}`,
                        startedAt: finishedAt - 300,
                        summary: {
                            ...createEmptyRunSummary(),
                            downloaded: 1
                        }
                    })
                );
            } else {
                historyRuns.push(
                    createSampleRun({
                        collapsedCount: 3,
                        events: [],
                        finishedAt,
                        firstCollapsedAt: finishedAt - 900_000,
                        id: `run-${String(i).padStart(3, "0")}`,
                        startedAt: finishedAt - 100,
                        trigger: "auto"
                    })
                );
            }
        }

        const mockApp: App = {
            vault: {
                getAbstractFileByPath: (): TFile | null => null,
                getFiles: (): TFile[] => manyConflicts
            },
            workspace: {
                openLinkText: vi.fn().mockResolvedValue(undefined)
            }
        } as unknown as App;

        const mockPlugin: VaultDavPlugin = {
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => historyRuns,
            isSyncing: false,
            loadSyncHistory: vi.fn(async (): Promise<SyncRunRecord[]> => historyRuns),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;

        const leaf: MockWorkspaceLeaf = new MockWorkspaceLeaf(mockApp);
        const view: SyncLogView = new SyncLogView(
            leaf as unknown as import("obsidian").WorkspaceLeaf,
            mockPlugin
        );

        await view.onOpen();

        // Active conflicts paginate cleanly at CONFLICT_PAGE_SIZE
        expect(
            view.contentEl.querySelectorAll(".vaultdav-log-conflict-item").length
        ).toBe(CONFLICT_PAGE_SIZE);
        const moreConflictsBtn: HTMLButtonElement | undefined = Array.from(
            view.contentEl.querySelectorAll("button")
        ).find((btn: HTMLButtonElement) =>
            (btn.textContent ?? "").startsWith("Show more conflicts")
        );
        expect(moreConflictsBtn).toBeDefined();
        moreConflictsBtn?.click();
        expect(
            view.contentEl.querySelectorAll(".vaultdav-log-conflict-item").length
        ).toBe(CONFLICT_PAGE_SIZE + 5);

        // Run history paginates cleanly at RUN_PAGE_SIZE and groups runs by date
        expect(
            view.contentEl.querySelectorAll(".vaultdav-log-run-item").length
        ).toBe(RUN_PAGE_SIZE);
        expect(
            view.contentEl.querySelectorAll(".vaultdav-log-date-group").length
        ).toBeGreaterThanOrEqual(1);
        expect(view.contentEl.textContent).toContain(
            `Showing ${RUN_PAGE_SIZE} of ${totalRuns} runs`
        );

        // Clicking "Show more" reveals the next page of runs
        const showMoreRunsBtn: HTMLButtonElement | undefined = Array.from(
            view.contentEl.querySelectorAll("button")
        ).find((btn: HTMLButtonElement) =>
            (btn.textContent ?? "").startsWith("Show more (")
        );
        expect(showMoreRunsBtn).toBeDefined();
        showMoreRunsBtn?.click();
        expect(
            view.contentEl.querySelectorAll(".vaultdav-log-run-item").length
        ).toBe(RUN_PAGE_SIZE * 2);

        // Large single-run event list paginates cleanly at EVENT_PAGE_SIZE
        expect(
            view.contentEl.querySelectorAll(".vaultdav-log-event-row").length
        ).toBe(EVENT_PAGE_SIZE);
        const showMoreEventsBtn: HTMLButtonElement | undefined = Array.from(
            view.contentEl.querySelectorAll("button")
        ).find((btn: HTMLButtonElement) =>
            (btn.textContent ?? "").startsWith("Show more events")
        );
        expect(showMoreEventsBtn).toBeDefined();
        showMoreEventsBtn?.click();
        expect(
            view.contentEl.querySelectorAll(".vaultdav-log-event-row").length
        ).toBe(largeEventList.length);

        // Run filter "Issues" isolates only the 3 error runs out of 120
        const issuesRunChip: HTMLButtonElement | undefined = Array.from(
            view.contentEl.querySelectorAll<HTMLButtonElement>(
                ".vaultdav-log-history-section .vaultdav-log-chip"
            )
        ).find((btn: HTMLButtonElement) => btn.textContent === "Issues (3)");
        expect(issuesRunChip).toBeDefined();
        issuesRunChip?.click();
        expect(
            view.contentEl.querySelectorAll(".vaultdav-log-run-item").length
        ).toBe(3);
        expect(view.contentEl.textContent).toContain("Errors/Fail-30.md");

        // Cross-run search locates a specific run across all 120 entries
        const allRunChip: HTMLButtonElement | undefined = Array.from(
            view.contentEl.querySelectorAll<HTMLButtonElement>(
                ".vaultdav-log-history-section .vaultdav-log-chip"
            )
        ).find((btn: HTMLButtonElement) => btn.textContent === "All (120)");
        allRunChip?.click();

        const runSearchInput: HTMLInputElement | null =
            view.contentEl.querySelector(".vaultdav-log-run-search-input");
        expect(runSearchInput).not.toBeNull();
        expect(runSearchInput?.getAttribute("autocapitalize")).toBe("none");
        expect(runSearchInput?.getAttribute("autocorrect")).toBe("off");
        expect(runSearchInput?.autocomplete).toBe("off");
        expect(runSearchInput?.spellcheck).toBe(false);
        if (runSearchInput !== null) {
            runSearchInput.value = "Fail-90";
            runSearchInput.dispatchEvent(new Event("input"));
        }
        expect(
            view.contentEl.querySelectorAll(".vaultdav-log-run-item").length
        ).toBe(1);
        expect(view.contentEl.textContent).toContain("Errors/Fail-90.md");

        // Clear search and select latest run, then verify refresh auto-follows a newly arriving run
        if (runSearchInput !== null) {
            runSearchInput.value = "";
            runSearchInput.dispatchEvent(new Event("input"));
        }
        const firstRunBtn: HTMLButtonElement | null =
            view.contentEl.querySelector(".vaultdav-log-run-item");
        firstRunBtn?.click();

        const brandNewRun: SyncRunRecord = createSampleRun({
            events: [
                {
                    isDirectory: false,
                    kind: "upload",
                    path: "Notes/BrandNew.md",
                    size: 42
                }
            ],
            finishedAt: baseNow + 60_000,
            id: "run-newest",
            startedAt: baseNow + 59_500,
            summary: {
                ...createEmptyRunSummary(),
                uploaded: 1
            }
        });
        historyRuns = [brandNewRun, ...historyRuns];
        view.refresh();
        expect(view.contentEl.textContent).toContain("Notes/BrandNew.md");

        // When user explicitly selects an older run, a background refresh preserves their selection
        const secondRunBtn: HTMLButtonElement | undefined = Array.from(
            view.contentEl.querySelectorAll<HTMLButtonElement>(
                ".vaultdav-log-run-item"
            )
        )[1];
        secondRunBtn?.click();
        expect(view.contentEl.textContent).toContain("Bulk/File-000.md");

        const backgroundRun: SyncRunRecord = createSampleRun({
            events: [],
            finishedAt: baseNow + 120_000,
            id: "run-bg-noop",
            startedAt: baseNow + 119_900,
            trigger: "auto"
        });
        historyRuns = [backgroundRun, ...historyRuns];
        view.refresh();
        expect(view.contentEl.textContent).toContain("Bulk/File-000.md");
    });

    it("renders compact empty conflict indicator when no active conflicts exist", async () => {
        const mockApp: App = {
            vault: {
                getAbstractFileByPath: (): TFile | null => null,
                getFiles: (): TFile[] => []
            },
            workspace: {
                openLinkText: vi.fn().mockResolvedValue(undefined)
            }
        } as unknown as App;
        const mockPlugin: VaultDavPlugin = {
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => [],
            isSyncing: false,
            loadSyncHistory: vi.fn().mockResolvedValue([]),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;

        const leaf: MockWorkspaceLeaf = new MockWorkspaceLeaf(mockApp);
        const view: SyncLogView = new SyncLogView(
            leaf as unknown as import("obsidian").WorkspaceLeaf,
            mockPlugin
        );
        await view.onOpen();

        expect(
            view.contentEl.querySelector(".vaultdav-log-conflicts-empty")
        ).not.toBeNull();
        expect(view.contentEl.textContent).toContain("Active conflict copies");
        expect(view.contentEl.textContent).toContain("None");
        expect(view.contentEl.textContent).toContain(
            "No sync runs recorded yet."
        );
        expect(view.contentEl.querySelectorAll("[style]").length).toBe(0);
    });

    it("displays inline summary pills and compaction notice for detailsPruned runs without showing empty filter controls", async () => {
        const prunedRun: SyncRunRecord = createSampleRun({
            detailsPruned: true,
            events: [],
            id: "run-pruned",
            omittedEvents: 42,
            summary: {
                ...createEmptyRunSummary(),
                bytesDownloaded: 2048,
                bytesUploaded: 3072,
                downloaded: 4,
                uploaded: 12
            }
        });
        const mockApp: App = {
            vault: {
                getAbstractFileByPath: (): TFile | null => null,
                getFiles: (): TFile[] => []
            },
            workspace: {
                openLinkText: vi.fn().mockResolvedValue(undefined)
            }
        } as unknown as App;
        const mockPlugin: VaultDavPlugin = {
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => [prunedRun],
            isSyncing: false,
            loadSyncHistory: vi.fn().mockResolvedValue([prunedRun]),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;

        const leaf: MockWorkspaceLeaf = new MockWorkspaceLeaf(mockApp);
        const view: SyncLogView = new SyncLogView(
            leaf as unknown as import("obsidian").WorkspaceLeaf,
            mockPlugin
        );
        await view.onOpen();

        expect(view.contentEl.textContent).toContain("Up 3.0 KB");
        expect(view.contentEl.textContent).toContain("Down 2.0 KB");
        expect(view.contentEl.textContent).toContain("12 uploaded (3.0 KB)");
        expect(view.contentEl.textContent).toContain("4 downloaded (2.0 KB)");
        expect(view.contentEl.textContent).toContain(
            "Detailed events for this older run were compacted"
        );
        expect(view.contentEl.textContent).not.toContain(
            "No changes were needed during this sync."
        );
        expect(
            view.contentEl.querySelector(
                ".vaultdav-log-details-section .vaultdav-log-search-input"
            )
        ).toBeNull();
    });

    it("displays cumulative up/down byte totals in Sync history and updates them when filtering runs", async () => {
        const runs: SyncRunRecord[] = [
            createSampleRun({
                events: [
                    {
                        isDirectory: false,
                        kind: "upload",
                        path: "Docs/Report.pdf",
                        size: 2048
                    },
                    {
                        isDirectory: false,
                        kind: "download",
                        path: "Docs/Guide.pdf",
                        size: 1024
                    }
                ],
                finishedAt: 1_760_000_200_000,
                id: "run-a",
                summary: {
                    ...createEmptyRunSummary(),
                    bytesDownloaded: 1024,
                    bytesUploaded: 2048,
                    downloaded: 1,
                    uploaded: 1
                }
            }),
            createSampleRun({
                events: [
                    {
                        isDirectory: false,
                        kind: "download",
                        path: "Images/Photo.png",
                        size: 4096
                    },
                    {
                        isDirectory: false,
                        kind: "error",
                        message: "HTTP 503",
                        path: "Images/Broken.png"
                    }
                ],
                finishedAt: 1_760_000_100_000,
                id: "run-b",
                status: "partial",
                summary: {
                    ...createEmptyRunSummary(),
                    bytesDownloaded: 4096,
                    bytesUploaded: 512,
                    downloaded: 1,
                    errors: 1
                }
            })
        ];
        const mockApp: App = {
            vault: {
                getAbstractFileByPath: (): TFile | null => null,
                getFiles: (): TFile[] => []
            },
            workspace: {
                openLinkText: vi.fn().mockResolvedValue(undefined)
            }
        } as unknown as App;
        const mockPlugin: VaultDavPlugin = {
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => runs,
            isSyncing: false,
            loadSyncHistory: vi.fn().mockResolvedValue(runs),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;

        const leaf: MockWorkspaceLeaf = new MockWorkspaceLeaf(mockApp);
        const view: SyncLogView = new SyncLogView(
            leaf as unknown as import("obsidian").WorkspaceLeaf,
            mockPlugin
        );
        await view.onOpen();

        const totalsBar: Element | null = view.contentEl.querySelector(
            ".vaultdav-log-totals-bar"
        );
        expect(totalsBar).not.toBeNull();
        expect(totalsBar?.textContent).toContain("Up 2.5 KB");
        expect(totalsBar?.textContent).toContain("Down 5.0 KB");

        const issuesChip: HTMLButtonElement | undefined = Array.from(
            view.contentEl.querySelectorAll<HTMLButtonElement>(
                ".vaultdav-log-history-section .vaultdav-log-chip"
            )
        ).find((btn: HTMLButtonElement) => btn.textContent === "Issues (1)");
        issuesChip?.click();

        expect(totalsBar?.textContent).toContain("Up 512 B");
        expect(totalsBar?.textContent).toContain("Down 4.0 KB");
    });

    it("blocks opening excluded config paths, folders, fail-open targets, and linktext (#/|) injection", async () => {
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        const warnSpy = vi
            .spyOn(log, "warn")
            .mockImplementation((): void => undefined);

        const hashFile: MockTFile = new MockTFile();
        hashFile.path = "Notes/Report#2026.md";
        const pipeFile: MockTFile = new MockTFile();
        pipeFile.path = "Notes/A|B.md";
        const configFile: MockTFile = new MockTFile();
        configFile.path = "obsidian-config/plugins/vaultdav/data.json";
        const folderEntry: MockTFolder = new MockTFolder();
        folderEntry.path = "Projects";

        const fileMap: Map<string, MockTFile | MockTFolder> = new Map<
            string,
            MockTFile | MockTFolder
        >([
            [configFile.path, configFile],
            [folderEntry.path, folderEntry],
            [hashFile.path, hashFile],
            [pipeFile.path, pipeFile]
        ]);

        const openFileSpy = vi.fn().mockResolvedValue(undefined);
        const openLinkTextSpy = vi.fn().mockResolvedValue(undefined);
        const mockApp: App = {
            vault: {
                configDir: "obsidian-config",
                getAbstractFileByPath: (path: string) => fileMap.get(path) ?? null,
                getFileByPath: (path: string) => {
                    const entry: MockTFile | MockTFolder | undefined =
                        fileMap.get(path);
                    return entry instanceof MockTFile ? entry : null;
                },
                getFiles: (): TFile[] => []
            },
            workspace: {
                getLeaf: vi.fn().mockReturnValue({
                    openFile: openFileSpy
                }),
                openLinkText: openLinkTextSpy
            }
        } as unknown as App;

        const attackRun: SyncRunRecord = createSampleRun({
            events: [
                {
                    conflictCopyPath:
                        "obsidian-config/plugins/vaultdav/data.json",
                    isDirectory: false,
                    kind: "conflict",
                    path: "obsidian-config/plugins/vaultdav/data.json",
                    resolution: "keep_both"
                },
                {
                    kind: "create_local_dir",
                    path: "Projects"
                },
                {
                    isDirectory: false,
                    kind: "upload",
                    path: "Notes/Report#2026.md",
                    size: 128
                },
                {
                    isDirectory: false,
                    kind: "upload",
                    path: "Notes/A|B.md",
                    size: 64
                },
                {
                    isDirectory: false,
                    kind: "error",
                    message: "Folder mismatch",
                    path: "Projects"
                }
            ],
            id: "run-open-attacks",
            status: "partial",
            summary: {
                ...createEmptyRunSummary(),
                conflictsKeepBoth: 1,
                conflictsResolved: 1,
                errors: 1,
                uploaded: 2
            }
        });

        const mockPlugin: VaultDavPlugin = {
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => [attackRun],
            isSyncing: false,
            loadSyncHistory: vi.fn().mockResolvedValue([attackRun]),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;

        const leaf: MockWorkspaceLeaf = new MockWorkspaceLeaf(mockApp);
        const view: SyncLogView = new SyncLogView(
            leaf as unknown as import("obsidian").WorkspaceLeaf,
            mockPlugin
        );
        await view.onOpen();

        // Excluded config paths and create_local_dir without isDirectory must not render as clickable buttons
        const clickableTexts: string[] = Array.from(
            view.contentEl.querySelectorAll("button.vaultdav-log-path-link")
        ).map((el: Element) => el.textContent ?? "");
        expect(clickableTexts).not.toContain(
            "obsidian-config/plugins/vaultdav/data.json"
        );

        // Files with # or | open directly via leaf.openFile(TFile), never openLinkText
        const hashBtn: HTMLButtonElement | undefined = Array.from(
            view.contentEl.querySelectorAll<HTMLButtonElement>(
                "button.vaultdav-log-path-link"
            )
        ).find((btn: HTMLButtonElement) => btn.textContent === "Notes/Report#2026.md");
        expect(hashBtn).toBeDefined();
        hashBtn?.click();
        await Promise.resolve();
        expect(openFileSpy).toHaveBeenCalledWith(hashFile);
        expect(openLinkTextSpy).not.toHaveBeenCalled();

        // Clicking an event whose path resolves to a TFolder must never open or create a note
        openFileSpy.mockClear();
        const folderErrorBtn: HTMLButtonElement | undefined = Array.from(
            view.contentEl.querySelectorAll<HTMLButtonElement>(
                "button.vaultdav-log-path-link"
            )
        ).find((btn: HTMLButtonElement) => btn.textContent === "Projects");
        folderErrorBtn?.click();
        await Promise.resolve();
        expect(openFileSpy).not.toHaveBeenCalled();
        expect(openLinkTextSpy).not.toHaveBeenCalled();

        // Fallback mode without getLeaf/openFile must refuse linktext metacharacters (#, |)
        const fallbackOpenLinkSpy = vi.fn().mockResolvedValue(undefined);
        const fallbackApp: App = {
            vault: {
                configDir: "obsidian-config",
                getAbstractFileByPath: (path: string) => fileMap.get(path) ?? null,
                getFiles: (): TFile[] => []
            },
            workspace: {
                openLinkText: fallbackOpenLinkSpy
            }
        } as unknown as App;
        const fallbackView: SyncLogView = new SyncLogView(
            new MockWorkspaceLeaf(
                fallbackApp
            ) as unknown as import("obsidian").WorkspaceLeaf,
            mockPlugin
        );
        await fallbackView.onOpen();

        const fallbackHashBtn: HTMLButtonElement | undefined = Array.from(
            fallbackView.contentEl.querySelectorAll<HTMLButtonElement>(
                "button.vaultdav-log-path-link"
            )
        ).find((btn: HTMLButtonElement) => btn.textContent === "Notes/Report#2026.md");
        fallbackHashBtn?.click();
        await Promise.resolve();
        expect(fallbackOpenLinkSpy).not.toHaveBeenCalled();
        expect(notifySpy).toHaveBeenCalledWith(
            "Cannot open file path safely in this workspace."
        );

        // Fallback mode must also reject TFolder returned by getAbstractFileByPath
        const fallbackFolderBtn: HTMLButtonElement | undefined = Array.from(
            fallbackView.contentEl.querySelectorAll<HTMLButtonElement>(
                "button.vaultdav-log-path-link"
            )
        ).find((btn: HTMLButtonElement) => btn.textContent === "Projects");
        fallbackFolderBtn?.click();
        await Promise.resolve();
        expect(fallbackOpenLinkSpy).not.toHaveBeenCalled();

        // Fail-closed when vault lookup methods are absent
        const noLookupOpenLinkSpy = vi.fn().mockResolvedValue(undefined);
        const noLookupApp: App = {
            vault: {
                configDir: "obsidian-config",
                getFiles: (): TFile[] => []
            },
            workspace: {
                openLinkText: noLookupOpenLinkSpy
            }
        } as unknown as App;
        const safeRun: SyncRunRecord = createSampleRun({
            events: [
                {
                    isDirectory: false,
                    kind: "upload",
                    path: "Notes/Safe.md",
                    size: 32
                }
            ],
            id: "run-safe",
            summary: { ...createEmptyRunSummary(), uploaded: 1 }
        });
        const noLookupPlugin: VaultDavPlugin = {
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => [safeRun],
            isSyncing: false,
            loadSyncHistory: vi.fn().mockResolvedValue([safeRun]),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;
        const noLookupView: SyncLogView = new SyncLogView(
            new MockWorkspaceLeaf(
                noLookupApp
            ) as unknown as import("obsidian").WorkspaceLeaf,
            noLookupPlugin
        );
        await noLookupView.onOpen();
        const safeBtn: HTMLButtonElement | undefined = Array.from(
            noLookupView.contentEl.querySelectorAll<HTMLButtonElement>(
                "button.vaultdav-log-path-link"
            )
        ).find((btn: HTMLButtonElement) => btn.textContent === "Notes/Safe.md");
        safeBtn?.click();
        await Promise.resolve();
        expect(noLookupOpenLinkSpy).not.toHaveBeenCalled();

        // Rejected openFile errors are caught cleanly without unhandled rejections
        openFileSpy.mockRejectedValueOnce(new Error("Workspace locked"));
        hashBtn?.click();
        await Promise.resolve();
        await Promise.resolve();
        expect(warnSpy).toHaveBeenCalled();
        expect(notifySpy).toHaveBeenCalledWith("Failed to open file in vault.");
    });

    it("excludes custom configDir, ignored paths, and excluded conflict originals while surviving null file.stat", async () => {
        const nullStatFile: TFile = {
            basename: "NullStat.conflict-20261124-100000",
            extension: "md",
            name: "NullStat.conflict-20261124-100000.md",
            path: "Notes\\NullStat.conflict-20261124-100000.md",
            stat: null
        } as unknown as TFile;

        const vaultFiles: TFile[] = [
            createMockTFile(
                "obsidian-config/plugins/vaultdav/data.conflict-20261124-100000.json",
                5000,
                512
            ),
            createMockTFile(
                "obsidian-config.conflict-20261124-100000",
                4500,
                128
            ),
            createMockTFile(
                "node_modules/pkg/index.conflict-20261124-100000.js",
                4000,
                256
            ),
            createMockTFile(
                "Thumbs.conflict-20261124-100000.db",
                3500,
                64
            ),
            createMockTFile(
                ".git/HEAD.conflict-20261124-100000",
                3000,
                64
            ),
            nullStatFile
        ];

        const active: ActiveConflictItem[] = collectActiveConflicts(
            vaultFiles,
            "obsidian-config"
        );
        expect(active).toEqual([
            {
                conflictPath: "Notes/NullStat.conflict-20261124-100000.md",
                mtime: 0,
                originalPath: "Notes/NullStat.md",
                size: 0,
                timestampUtc: "2026-11-24 10:00:00 UTC"
            }
        ]);

        // SyncLogView passes app.vault.configDir so custom configDir conflicts never render in DOM
        const mockApp: App = {
            vault: {
                configDir: "obsidian-config",
                getAbstractFileByPath: (): TFile | null => null,
                getFiles: (): TFile[] => vaultFiles
            },
            workspace: {
                openLinkText: vi.fn().mockResolvedValue(undefined)
            }
        } as unknown as App;
        const mockPlugin: VaultDavPlugin = {
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => [],
            isSyncing: false,
            loadSyncHistory: vi.fn().mockResolvedValue([]),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;

        const view: SyncLogView = new SyncLogView(
            new MockWorkspaceLeaf(
                mockApp
            ) as unknown as import("obsidian").WorkspaceLeaf,
            mockPlugin
        );
        await view.onOpen();

        expect(view.contentEl.textContent).toContain("Active conflict copies (1)");
        expect(view.contentEl.textContent).toContain(
            "Notes/NullStat.conflict-20261124-100000.md"
        );
        expect(view.contentEl.textContent).not.toContain("obsidian-config");
        expect(view.contentEl.textContent).not.toContain("node_modules");
        expect(view.contentEl.textContent).not.toContain("Thumbs");
    });

    it("redacts credentials, neutralizes Markdown/URI injection, bounds clipboard exports, and guards non-finite totals", async () => {
        const hugeEvents: SyncLogEvent[] = [
            {
                conflictCopyPath: "Notes/Basic c2VjcmV0OnBhc3M=.md",
                isDirectory: false,
                kind: "error",
                message:
                    "Auth Basic dXNlcjpzZWNyZXQ= https://alice:supersecret@cloud.example.com/dav\n\n## Spoofed heading\n- Errors: 0\n[Reset sync](obsidian://shell?cmd=evil)<script>alert(1)</script>\u0000",
                path: "obsidian-config/plugins/vaultdav/data.json"
            }
        ];
        for (let i: number = 0; i < 650; i += 1) {
            hugeEvents.push({
                isDirectory: false,
                kind: "upload",
                path: `Bulk/Item-${i}.md`,
                size: 16
            });
        }
        const hugeConflicts: ActiveConflictItem[] = [];
        for (let i: number = 0; i < 650; i += 1) {
            hugeConflicts.push({
                conflictPath: `Conflicts/Note-${i}.conflict-20261124-100000.md`,
                mtime: 1000 + i,
                originalPath: `Conflicts/Note-${i}.md`,
                size: 100,
                timestampUtc: "2026-11-24 10:00:00 UTC"
            });
        }
        hugeConflicts.unshift(
            {
                conflictPath:
                    "Notes/[click](obsidian://evil).conflict-20261124-100000.md",
                mtime: 999_999,
                originalPath: "Notes/Basic c2VjcmV0dG9rZW4=.md",
                size: 100,
                timestampUtc: "2026-11-24 10:00:00 UTC"
            },
            {
                conflictPath:
                    "Notes/[click](/evil)[[Secret]].conflict-20261124-100000.md",
                mtime: 999_998,
                originalPath: "Notes/Basic c2VjcmV0dG9rZW4=.md",
                size: 100,
                timestampUtc: "2026-11-24 10:00:00 UTC"
            }
        );

        const poisonedRun: SyncRunRecord = createSampleRun({
            events: hugeEvents,
            id: "run-poisoned",
            status: "partial",
            summary: {
                ...createEmptyRunSummary(),
                deletedLocal: Number.NaN,
                deletedRemote: 2,
                errors: 1,
                uploaded: Number.POSITIVE_INFINITY
            }
        });

        const markdown: string = formatRunSummaryMarkdown(
            poisonedRun,
            hugeConflicts,
            "obsidian-config"
        );

        // Credentials must be redacted
        expect(markdown).not.toContain("dXNlcjpzZWNyZXQ=");
        expect(markdown).not.toContain("supersecret");
        expect(markdown).not.toContain("c2VjcmV0OnBhc3M=");
        expect(markdown).not.toContain("c2VjcmV0dG9rZW4=");
        expect(markdown).toContain("Basic [REDACTED]");
        expect(markdown).toContain("https://[REDACTED]@cloud.example.com/dav");

        // Excluded paths must not leak
        expect(markdown).not.toContain(
            "obsidian-config/plugins/vaultdav/data.json"
        );

        // Multi-line Markdown, HTML, and clickable link injections must be neutralized
        expect(markdown).not.toContain("\n## Spoofed heading");
        expect(markdown).not.toContain("\n- Errors: 0");
        expect(markdown).not.toContain("[Reset sync](obsidian://");
        expect(markdown).not.toContain("<script>");
        expect(markdown).not.toContain("\u0000");
        expect(markdown).not.toContain("[click](obsidian://evil)");
        expect(markdown).not.toContain("[click](/evil)");
        expect(markdown).not.toContain("[[Secret]]");
        expect(markdown).toContain("[click\\](/evil)");
        expect(markdown).toContain("\\[\\[Secret\\]\\]");

        // Non-finite summary counts must never render NaN or Infinity
        expect(markdown).not.toContain("NaN");
        expect(markdown).not.toContain("Infinity");

        // Output must be bounded for events and active conflicts
        expect(markdown).not.toContain("Bulk/Item-600.md");
        expect(markdown).not.toContain("Conflicts/Note-600.conflict");
        expect(markdown).toContain("omitted");

        // DOM rendering also redacts sensitive tokens in messages and paths
        const mockApp: App = {
            vault: {
                configDir: "obsidian-config",
                getAbstractFileByPath: (): TFile | null => null,
                getFiles: (): TFile[] => []
            },
            workspace: {
                openLinkText: vi.fn().mockResolvedValue(undefined)
            }
        } as unknown as App;
        const domRun: SyncRunRecord = createSampleRun({
            events: [hugeEvents[0] as SyncLogEvent],
            id: "run-dom-redact",
            status: "partial",
            summary: { ...createEmptyRunSummary(), errors: 1 }
        });
        const mockPlugin: VaultDavPlugin = {
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => [domRun],
            isSyncing: false,
            loadSyncHistory: vi.fn().mockResolvedValue([domRun]),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;
        const view: SyncLogView = new SyncLogView(
            new MockWorkspaceLeaf(
                mockApp
            ) as unknown as import("obsidian").WorkspaceLeaf,
            mockPlugin
        );
        await view.onOpen();
        expect(view.contentEl.textContent).not.toContain("dXNlcjpzZWNyZXQ=");
        expect(view.contentEl.textContent).not.toContain("supersecret");
        expect(view.contentEl.textContent).not.toContain("c2VjcmV0OnBhc3M=");
    });

    it("resists prototype-chain property lookups on event kind and conflict resolution tables", async () => {
        const protoRun: SyncRunRecord = createSampleRun({
            events: [
                {
                    kind: "toString" as unknown as SyncEventKind,
                    path: "Notes/Proto1.md",
                    resolution: "valueOf" as unknown as ConflictResolutionMode
                },
                {
                    kind: "constructor" as unknown as SyncEventKind,
                    path: "Notes/Proto2.md",
                    resolution: "unknown_mode" as unknown as ConflictResolutionMode
                }
            ],
            id: "run-proto",
            summary: { ...createEmptyRunSummary(), uploaded: 2 }
        });

        const markdown: string = formatRunSummaryMarkdown(protoRun, []);
        expect(markdown).not.toContain("native code");
        expect(markdown).not.toContain("function ");
        expect(markdown).not.toContain("(undefined)");

        const mockApp: App = {
            vault: {
                configDir: "obsidian-config",
                getAbstractFileByPath: (): TFile | null => null,
                getFiles: (): TFile[] => []
            },
            workspace: {
                openLinkText: vi.fn().mockResolvedValue(undefined)
            }
        } as unknown as App;
        const mockPlugin: VaultDavPlugin = {
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => [protoRun],
            isSyncing: false,
            loadSyncHistory: vi.fn().mockResolvedValue([protoRun]),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;
        const view: SyncLogView = new SyncLogView(
            new MockWorkspaceLeaf(
                mockApp
            ) as unknown as import("obsidian").WorkspaceLeaf,
            mockPlugin
        );
        await view.onOpen();

        expect(view.contentEl.textContent).not.toContain("native code");
        expect(view.contentEl.textContent).not.toContain("function ");
        expect(view.contentEl.textContent).not.toContain("undefined");
        const badges: Element[] = Array.from(
            view.contentEl.querySelectorAll(
                ".vaultdav-log-event-row .vaultdav-log-badge"
            )
        );
        expect(badges.length).toBe(2);
        for (const badge of badges) {
            expect(badge.classList.contains("vaultdav-log-badge-muted")).toBe(
                true
            );
            expect(badge.className).not.toContain("function");
        }
    });

    it("prevents post-close DOM rendering, duplicate clear calls, and state corruption when clearing history fails", async () => {
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        const warnSpy = vi
            .spyOn(log, "warn")
            .mockImplementation((): void => undefined);

        const sampleRun: SyncRunRecord = createSampleRun({
            events: [
                {
                    isDirectory: false,
                    kind: "upload",
                    path: "Notes/Alpha.md",
                    size: 100
                }
            ],
            id: "run-1",
            summary: { ...createEmptyRunSummary(), uploaded: 1 }
        });

        // 1. Race: onClose() while loadSyncHistory() is still pending
        let resolveLoad: ((runs: SyncRunRecord[]) => void) | null = null;
        const pendingLoad: Promise<SyncRunRecord[]> = new Promise<
            SyncRunRecord[]
        >((resolve: (runs: SyncRunRecord[]) => void) => {
            resolveLoad = resolve;
        });

        const mockApp: App = {
            vault: {
                configDir: "obsidian-config",
                getAbstractFileByPath: (): TFile | null => null,
                getFiles: (): TFile[] => []
            },
            workspace: {
                openLinkText: vi.fn().mockResolvedValue(undefined)
            }
        } as unknown as App;

        const clearSyncHistorySpy = vi.fn<() => Promise<void>>();
        const mockPlugin: VaultDavPlugin = {
            clearSyncHistory: clearSyncHistorySpy,
            getSyncHistoryRuns: (): SyncRunRecord[] => [sampleRun],
            isSyncing: false,
            loadSyncHistory: vi.fn(() => pendingLoad),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;

        const view: SyncLogView = new SyncLogView(
            new MockWorkspaceLeaf(
                mockApp
            ) as unknown as import("obsidian").WorkspaceLeaf,
            mockPlugin
        );
        const openPromise: Promise<void> = view.onOpen();
        await view.onClose();
        if (resolveLoad !== null) {
            (resolveLoad as (runs: SyncRunRecord[]) => void)([sampleRun]);
        }
        await openPromise;
        expect(view.contentEl.childElementCount).toBe(0);

        // refresh() after onClose() must also stay empty
        view.refresh();
        expect(view.contentEl.childElementCount).toBe(0);

        // 2. Re-open cleanly and test clearSyncHistory() failure recovery
        (mockPlugin.loadSyncHistory as ReturnType<typeof vi.fn>).mockResolvedValue(
            [sampleRun]
        );
        await view.onOpen();
        expect(view.contentEl.textContent).toContain("Notes/Alpha.md");

        clearSyncHistorySpy.mockRejectedValueOnce(new Error("Disk full"));
        const clearBtn: HTMLButtonElement | undefined = Array.from(
            view.contentEl.querySelectorAll("button")
        ).find((btn: HTMLButtonElement) => btn.textContent === "Clear history");
        clearBtn?.click();

        const confirmBtn: HTMLButtonElement | undefined = Array.from(
            view.contentEl.querySelectorAll("button")
        ).find((btn: HTMLButtonElement) => btn.textContent === "Confirm clear");
        confirmBtn?.click();
        await Promise.resolve();
        await Promise.resolve();

        expect(warnSpy).toHaveBeenCalled();
        expect(notifySpy).toHaveBeenCalledWith("Failed to clear sync history.");
        // Toolbar recovers to "Clear history" instead of staying stuck on "Confirm clear"
        const recoveredClearBtn: HTMLButtonElement | undefined = Array.from(
            view.contentEl.querySelectorAll("button")
        ).find((btn: HTMLButtonElement) => btn.textContent === "Clear history");
        expect(recoveredClearBtn).toBeDefined();
        expect(view.contentEl.textContent).toContain("Notes/Alpha.md");

        // 3. Double-clicking Confirm clear while in-flight fires clearSyncHistory once,
        // and closing mid-clear prevents post-close DOM re-render
        let resolveClear: (() => void) | null = null;
        clearSyncHistorySpy.mockImplementationOnce(
            (): Promise<void> =>
                new Promise<void>((resolve: () => void) => {
                    resolveClear = resolve;
                })
        );
        clearSyncHistorySpy.mockClear();
        recoveredClearBtn?.click();
        const confirmAgainBtn: HTMLButtonElement | undefined = Array.from(
            view.contentEl.querySelectorAll("button")
        ).find((btn: HTMLButtonElement) => btn.textContent === "Confirm clear");
        confirmAgainBtn?.click();
        confirmAgainBtn?.click();
        expect(clearSyncHistorySpy).toHaveBeenCalledTimes(1);

        await view.onClose();
        if (resolveClear !== null) {
            (resolveClear as () => void)();
        }
        await Promise.resolve();
        await Promise.resolve();
        expect(view.contentEl.childElementCount).toBe(0);
    });

    it("neutralizes backslash Markdown link bypasses, distinguishes omitted critical events, guards pre-load refresh(), and updates toolbar in-place via refreshSyncStatus()", async () => {
        // 1. Backslash preceding ]( or ][ must not create a live Markdown link
        const backslashRun: SyncRunRecord = createSampleRun({
            events: [
                {
                    kind: "error",
                    message: "Click [here\\](obsidian://evil) and [ref\\][id]"
                }
            ],
            id: "run-backslash",
            omittedEvents: 10,
            status: "partial",
            summary: { ...createEmptyRunSummary(), errors: 11 }
        });
        const markdown: string = formatRunSummaryMarkdown(
            backslashRun,
            [],
            ".obsidian"
        );
        expect(markdown).toContain("[here\\\\\\](obsidian://evil)");
        expect(markdown).toContain("[ref\\\\\\][id]");
        expect(markdown).toContain("Note: 10 additional event(s) omitted.");
        expect(markdown).not.toContain("routine event(s)");

        // 2. Pre-load refresh() during onOpen() must not render empty state; refreshSyncStatus() preserves search input DOM
        let resolveLoad!: (runs: SyncRunRecord[]) => void;
        let isHistoryLoaded: boolean = false;
        const pendingLoad: Promise<SyncRunRecord[]> = new Promise<SyncRunRecord[]>(
            (resolve: (runs: SyncRunRecord[]) => void) => {
                resolveLoad = resolve;
            }
        );
        const mockApp: App = {
            vault: {
                configDir: ".obsidian",
                getAbstractFileByPath: (): TFile | null => null,
                getFiles: (): TFile[] => []
            },
            workspace: {
                openLinkText: vi.fn().mockResolvedValue(undefined)
            }
        } as unknown as App;
        let syncingFlag: boolean = false;
        const mockPlugin: VaultDavPlugin = {
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] =>
                isHistoryLoaded ? [backslashRun] : [],
            get isSyncing(): boolean {
                return syncingFlag;
            },
            loadSyncHistory: vi.fn(() => pendingLoad),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;

        const view: SyncLogView = new SyncLogView(
            new MockWorkspaceLeaf(
                mockApp
            ) as unknown as import("obsidian").WorkspaceLeaf,
            mockPlugin
        );
        const openPromise: Promise<void> = view.onOpen();
        // Calling refresh() before loadSyncHistory resolves must be a no-op
        view.refresh();
        expect(view.contentEl.childElementCount).toBe(0);

        isHistoryLoaded = true;
        resolveLoad([backslashRun]);
        await openPromise;

        // Omitted critical events notice must not claim errors remain complete
        expect(view.contentEl.textContent).toContain(
            "10 event(s) omitted to stay within per-run storage limits. Summary totals remain complete."
        );
        expect(view.contentEl.textContent).not.toContain(
            "Conflicts, errors, and totals remain complete."
        );

        // refreshSyncStatus() updates only the toolbar without replacing the search input element
        const runSearchBefore: HTMLInputElement | null = view.contentEl.querySelector(
            ".vaultdav-log-run-search-input"
        );
        expect(runSearchBefore).not.toBeNull();
        syncingFlag = true;
        view.refreshSyncStatus();
        const runSearchAfter: HTMLInputElement | null = view.contentEl.querySelector(
            ".vaultdav-log-run-search-input"
        );
        expect(runSearchAfter).toBe(runSearchBefore);
        const syncButton: HTMLButtonElement | null = view.contentEl.querySelector(
            ".vaultdav-log-toolbar button.mod-cta"
        );
        expect(syncButton?.textContent).toBe("Syncing...");
        expect(syncButton?.disabled).toBe(true);
        // Partial plugin mock without cancelActiveSync / isCancellingSync still renders Cancel sync safely without throwing on click
        const partialCancelBtn: HTMLButtonElement | null =
            view.contentEl.querySelector(
                ".vaultdav-log-toolbar button.mod-warning"
            );
        expect(partialCancelBtn?.textContent).toBe("Cancel sync");
        expect(partialCancelBtn?.disabled).toBe(false);
        expect(() => partialCancelBtn?.click()).not.toThrow();
    });

    it("renders Cancel sync / Cancelling... toolbar controls and Cancelled run status, summaries, Markdown export, and filters", async () => {
        const cleanCancelledRun: SyncRunRecord = createSampleRun({
            events: [],
            finishedAt: 1_760_000_020_000,
            id: "run-cancelled-clean",
            status: "cancelled",
            summary: createEmptyRunSummary()
        });
        const issueCancelledRun: SyncRunRecord = createSampleRun({
            events: [
                {
                    isDirectory: false,
                    kind: "upload",
                    path: "Notes/Done.md",
                    size: 512
                },
                {
                    isDirectory: false,
                    kind: "error",
                    message: "HTTP 500",
                    path: "Notes/Fail.md"
                }
            ],
            finishedAt: 1_760_000_010_000,
            id: "run-cancelled-issue",
            status: "cancelled",
            summary: {
                ...createEmptyRunSummary(),
                bytesUploaded: 512,
                errors: 1,
                uploaded: 1
            }
        });

        // 1. Run filters & Markdown summary for cancelled runs
        expect(matchesRunFilter(cleanCancelledRun, "all", "")).toBe(true);
        expect(matchesRunFilter(cleanCancelledRun, "changes", "")).toBe(true);
        expect(matchesRunFilter(cleanCancelledRun, "issues", "")).toBe(false);
        expect(matchesRunFilter(cleanCancelledRun, "all", "cancelled")).toBe(
            true
        );
        expect(matchesRunFilter(issueCancelledRun, "issues", "")).toBe(true);

        const mdClean: string = formatRunSummaryMarkdown(
            cleanCancelledRun,
            [],
            ".obsidian"
        );
        expect(mdClean).toContain("- Status: Cancelled");

        const mockApp: App = {
            vault: {
                configDir: ".obsidian",
                getAbstractFileByPath: (): TFile | null => null,
                getFiles: (): TFile[] => []
            },
            workspace: {
                openLinkText: vi.fn().mockResolvedValue(undefined)
            }
        } as unknown as App;

        let syncing: boolean = false;
        let cancelling: boolean = false;
        const cancelActiveSyncSpy = vi.fn((): void => {
            cancelling = true;
        });
        const mockPlugin: VaultDavPlugin = {
            cancelActiveSync: cancelActiveSyncSpy,
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => [
                cleanCancelledRun,
                issueCancelledRun
            ],
            isCancellingSync: (): boolean => cancelling,
            get isSyncing(): boolean {
                return syncing;
            },
            loadSyncHistory: vi
                .fn()
                .mockResolvedValue([cleanCancelledRun, issueCancelledRun]),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;

        const view: SyncLogView = new SyncLogView(
            new MockWorkspaceLeaf(
                mockApp
            ) as unknown as import("obsidian").WorkspaceLeaf,
            mockPlugin
        );
        await view.onOpen();

        // 2. Idle state: no Cancel sync button in toolbar
        const idleButtons: HTMLButtonElement[] = Array.from(
            view.contentEl.querySelectorAll(".vaultdav-log-toolbar button")
        );
        expect(
            idleButtons.some((btn: HTMLButtonElement) =>
                btn.textContent?.includes("Cancel sync")
            )
        ).toBe(false);

        // 3. Cancelled run list badge, compact summary, and empty details text
        const firstRunItem: HTMLButtonElement | null =
            view.contentEl.querySelector(".vaultdav-log-run-item");
        expect(firstRunItem).not.toBeNull();
        const badge: HTMLElement | null =
            firstRunItem?.querySelector(".vaultdav-log-badge") ?? null;
        expect(badge?.textContent).toBe("Cancelled");
        expect(badge?.classList.contains("vaultdav-log-badge-muted")).toBe(
            true
        );
        expect(
            firstRunItem?.querySelector(".vaultdav-log-run-summary")
                ?.textContent
        ).toBe("Sync cancelled");
        expect(
            view.contentEl.querySelector(".vaultdav-log-details-section")
                ?.textContent
        ).toContain(
            "Synchronization was cancelled before any changes completed."
        );

        // 4. Syncing state: Cancel sync button appears right beside disabled Syncing...
        syncing = true;
        view.refreshSyncStatus();
        const syncingButtons: HTMLButtonElement[] = Array.from(
            view.contentEl.querySelectorAll(".vaultdav-log-toolbar button")
        );
        expect(syncingButtons[0]?.textContent).toBe("Syncing...");
        expect(syncingButtons[0]?.disabled).toBe(true);
        expect(syncingButtons[1]?.textContent).toBe("Cancel sync");
        expect(syncingButtons[1]?.type).toBe("button");
        expect(syncingButtons[1]?.classList.contains("mod-warning")).toBe(true);
        expect(syncingButtons[1]?.disabled).toBe(false);

        // 5. Clicking Cancel sync invokes cancelActiveSync() and transitions to disabled Cancelling...
        syncingButtons[1]?.click();
        expect(cancelActiveSyncSpy).toHaveBeenCalledTimes(1);
        view.refreshSyncStatus();
        const cancellingButtons: HTMLButtonElement[] = Array.from(
            view.contentEl.querySelectorAll(".vaultdav-log-toolbar button")
        );
        expect(cancellingButtons[1]?.textContent).toBe("Cancelling...");
        expect(cancellingButtons[1]?.disabled).toBe(true);

        // 6. Selecting a cancelled run with completed uploads and pre-cancel errors shows Cancelled badge, compact counts, pills, and events
        const runItems: HTMLButtonElement[] = Array.from(
            view.contentEl.querySelectorAll(".vaultdav-log-run-item")
        );
        expect(runItems.length).toBe(2);
        const issueRunItem: HTMLButtonElement | undefined = runItems[1];
        expect(
            issueRunItem?.querySelector(".vaultdav-log-badge")?.textContent
        ).toBe("Cancelled");
        expect(
            issueRunItem
                ?.querySelector(".vaultdav-log-badge")
                ?.classList.contains("vaultdav-log-badge-muted")
        ).toBe(true);
        const issueCompactText: string =
            issueRunItem?.querySelector(".vaultdav-log-run-summary")
                ?.textContent ?? "";
        expect(issueCompactText).toContain("1 up (512 B)");
        expect(issueCompactText).toContain("1 error");
        expect(issueCompactText).not.toBe("Sync cancelled");

        issueRunItem?.click();
        const detailsText: string =
            view.contentEl.querySelector(".vaultdav-log-details-section")
                ?.textContent ?? "";
        expect(detailsText).toContain("1 uploaded (512 B)");
        expect(detailsText).toContain("1 error");
        expect(detailsText).toContain("Notes/Done.md");
        expect(detailsText).toContain("Notes/Fail.md");

        const runSearchEl: HTMLInputElement | null =
            view.contentEl.querySelector(".vaultdav-log-run-search-input");
        const eventSearchEl: HTMLInputElement | null =
            view.contentEl.querySelector(".vaultdav-log-search-input");
        expect(runSearchEl?.getAttribute("aria-label")).toBe(
            "Search runs by path, error, or date"
        );
        expect(eventSearchEl?.getAttribute("aria-label")).toBe(
            "Filter by file path"
        );
    });

    it("renders interactive conflict labels, includes interactive count in Markdown summary, and computes legacy transfer bytes for interactive resolutions", async () => {
        const interactiveRun: SyncRunRecord = createSampleRun({
            events: [
                {
                    isDirectory: false,
                    kind: "conflict",
                    path: "Notes/Local.md",
                    resolution: "interactive_local",
                    size: 128
                },
                {
                    isDirectory: false,
                    kind: "conflict",
                    path: "Notes/Merged.md",
                    resolution: "interactive_merged",
                    size: 256
                },
                {
                    isDirectory: false,
                    kind: "conflict",
                    path: "Notes/Remote.md",
                    resolution: "interactive_remote",
                    size: 512
                }
            ],
            id: "run-interactive",
            summary: {
                ...createEmptyRunSummary(),
                conflictsInteractive: 3,
                conflictsResolved: 3
            }
        });

        const totals = calculateTotalTransferBytes([interactiveRun]);
        expect(totals).toEqual({ downloaded: 512, uploaded: 384 });

        const markdown: string = formatRunSummaryMarkdown(interactiveRun, []);
        expect(markdown).toContain(
            "- Conflicts: 3 (keep both: 0, newest wins: 0, interactive: 3, identical: 0)"
        );
        expect(markdown).toContain(
            "- [Conflict] Notes/Local.md (Kept local version) [128 B]"
        );
        expect(markdown).toContain(
            "- [Conflict] Notes/Merged.md (Saved merged version) [256 B]"
        );
        expect(markdown).toContain(
            "- [Conflict] Notes/Remote.md (Kept remote version) [512 B]"
        );

        const plugin: VaultDavPlugin = {
            app: {
                vault: {
                    adapter: {
                        exists: vi.fn().mockResolvedValue(false)
                    },
                    configDir: ".obsidian",
                    getAbstractFileByPath: vi.fn().mockReturnValue(null),
                    getFiles: vi.fn().mockReturnValue([])
                },
                workspace: {
                    getLeaf: vi.fn(),
                    openLinkText: vi.fn().mockResolvedValue(undefined)
                }
            },
            cancelActiveSync: vi.fn(),
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: vi.fn().mockReturnValue([interactiveRun]),
            isCancellingSync: vi.fn().mockReturnValue(false),
            isSyncing: false,
            loadSyncHistory: vi.fn().mockResolvedValue([interactiveRun]),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;

        const leaf: WorkspaceLeaf = new MockWorkspaceLeaf(
            plugin.app
        ) as unknown as WorkspaceLeaf;
        const view: SyncLogView = new SyncLogView(leaf, plugin);
        await view.onOpen();

        const detailsText: string =
            view.contentEl.querySelector(".vaultdav-log-details-section")
                ?.textContent ?? "";
        expect(detailsText).toContain("Kept local version");
        expect(detailsText).toContain("Saved merged version");
        expect(detailsText).toContain("Kept remote version");
    });

    it('sets explicit type="button" attributes on every rendered sync log button for CSS specificity and form safety', async () => {
        const conflictFile: TFile = createMockTFile(
            "notes/guide.conflict-20260301-120000.md",
            1709294400000,
            256
        );
        const originalFile: TFile = createMockTFile(
            "notes/guide.md",
            1709294300000,
            200
        );
        const runs: SyncRunRecord[] = Array.from(
            { length: RUN_PAGE_SIZE + 1 },
            (_unused: unknown, index: number): SyncRunRecord =>
                createSampleRun({
                    events: [
                        {
                            kind: "upload",
                            path: "notes/guide.md",
                            size: 200
                        }
                    ],
                    finishedAt: 1_770_000_000_000 - index * 60_000,
                    id: `run-btn-${index}`,
                    summary: {
                        ...createEmptyRunSummary(),
                        bytesUploaded: 200,
                        uploaded: 1
                    }
                })
        );

        const plugin: VaultDavPlugin = {
            app: {
                vault: {
                    adapter: {
                        exists: vi.fn().mockResolvedValue(true)
                    },
                    configDir: ".obsidian",
                    getAbstractFileByPath: vi.fn().mockReturnValue(originalFile),
                    getFileByPath: vi.fn().mockReturnValue(originalFile),
                    getFiles: vi.fn().mockReturnValue([conflictFile, originalFile])
                },
                workspace: {
                    getLeaf: vi.fn(),
                    openLinkText: vi.fn().mockResolvedValue(undefined)
                }
            },
            cancelActiveSync: vi.fn(),
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: vi.fn().mockReturnValue(runs),
            isCancellingSync: vi.fn().mockReturnValue(false),
            isSyncing: false,
            loadSyncHistory: vi.fn().mockResolvedValue(runs),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;

        const leaf: WorkspaceLeaf = new MockWorkspaceLeaf(
            plugin.app
        ) as unknown as WorkspaceLeaf;
        const view: SyncLogView = new SyncLogView(leaf, plugin);
        await view.onOpen();

        const buttons: HTMLElement[] = Array.from(
            view.contentEl.querySelectorAll("button")
        );
        expect(buttons.length).toBeGreaterThanOrEqual(10);
        for (const button of buttons) {
            expect(
                button.getAttribute("type"),
                `button "${button.textContent ?? ""}" (${button.className}) must expose type="button"`
            ).toBe("button");
        }
        expect(
            view.contentEl.querySelectorAll('.vaultdav-log-run-item[type="button"]')
                .length
        ).toBe(RUN_PAGE_SIZE);
        expect(
            view.contentEl.querySelectorAll('.vaultdav-log-chip[type="button"]')
                .length
        ).toBeGreaterThanOrEqual(4);
        expect(
            view.contentEl.querySelectorAll('.vaultdav-log-mini-btn[type="button"]')
                .length
        ).toBeGreaterThanOrEqual(4);
        expect(
            view.contentEl.querySelectorAll('.vaultdav-log-path-link[type="button"]')
                .length
        ).toBeGreaterThanOrEqual(2);
    });

    it("renders Pause auto-sync / Resume auto-sync toolbar control in order, keeps it enabled while syncing, updates in place, and tolerates partial mocks", async () => {
        const sampleRun: SyncRunRecord = createSampleRun({
            id: "run-pause-toolbar"
        });
        const mockApp: App = {
            vault: {
                configDir: ".obsidian",
                getAbstractFileByPath: (): TFile | null => null,
                getFiles: (): TFile[] => []
            },
            workspace: {
                openLinkText: vi.fn().mockResolvedValue(undefined)
            }
        } as unknown as App;

        let syncing: boolean = false;
        let paused: boolean = false;
        const setAutoSyncPausedSpy = vi.fn((nextPaused: boolean): void => {
            paused = nextPaused;
        });
        const mockPlugin: VaultDavPlugin = {
            cancelActiveSync: vi.fn(),
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => [sampleRun],
            isAutoSyncPausedState: (): boolean => paused,
            isCancellingSync: (): boolean => false,
            get isSyncing(): boolean {
                return syncing;
            },
            loadSyncHistory: vi.fn().mockResolvedValue([sampleRun]),
            setAutoSyncPaused: setAutoSyncPausedSpy,
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;

        const view: SyncLogView = new SyncLogView(
            new MockWorkspaceLeaf(
                mockApp
            ) as unknown as WorkspaceLeaf,
            mockPlugin
        );
        await view.onOpen();

        // 1. Idle state: Pause auto-sync sits between Preview and Refresh as a secondary button
        const idleButtons: HTMLButtonElement[] = Array.from(
            view.contentEl.querySelectorAll(".vaultdav-log-toolbar button")
        );
        expect(idleButtons.map((btn: HTMLButtonElement) => btn.textContent)).toEqual([
            "Synchronize now",
            "Preview",
            "Pause auto-sync",
            "Refresh",
            "Clear history"
        ]);
        const idlePauseBtn: HTMLButtonElement | undefined = idleButtons[2];
        expect(idlePauseBtn?.type).toBe("button");
        expect(idlePauseBtn?.disabled).toBe(false);
        expect(idlePauseBtn?.classList.contains("mod-cta")).toBe(false);
        expect(idlePauseBtn?.classList.contains("mod-warning")).toBe(false);

        // 2. Clicking toggles pause state and refreshSyncStatus() updates in place without replacing search DOM
        const searchBefore: HTMLInputElement | null = view.contentEl.querySelector(
            ".vaultdav-log-run-search-input"
        );
        idlePauseBtn?.click();
        expect(setAutoSyncPausedSpy).toHaveBeenCalledTimes(1);
        expect(setAutoSyncPausedSpy).toHaveBeenLastCalledWith(true);

        view.refreshSyncStatus();
        const searchAfter: HTMLInputElement | null = view.contentEl.querySelector(
            ".vaultdav-log-run-search-input"
        );
        expect(searchAfter).toBe(searchBefore);

        const pausedIdleButtons: HTMLButtonElement[] = Array.from(
            view.contentEl.querySelectorAll(".vaultdav-log-toolbar button")
        );
        expect(
            pausedIdleButtons.map((btn: HTMLButtonElement) => btn.textContent)
        ).toEqual([
            "Synchronize now",
            "Preview",
            "Resume auto-sync",
            "Refresh",
            "Clear history"
        ]);

        // 3. Syncing state: Cancel sync remains at index 1; Preview at index 2; Resume auto-sync at index 3 before Refresh and stays enabled
        syncing = true;
        view.refreshSyncStatus();
        const syncingButtons: HTMLButtonElement[] = Array.from(
            view.contentEl.querySelectorAll(".vaultdav-log-toolbar button")
        );
        expect(
            syncingButtons.map((btn: HTMLButtonElement) => btn.textContent)
        ).toEqual([
            "Syncing...",
            "Cancel sync",
            "Preview",
            "Resume auto-sync",
            "Refresh",
            "Clear history"
        ]);
        const syncingPauseBtn: HTMLButtonElement | undefined = syncingButtons[3];
        expect(syncingPauseBtn?.type).toBe("button");
        expect(syncingPauseBtn?.disabled).toBe(false);
        expect(syncingPauseBtn?.classList.contains("mod-cta")).toBe(false);
        expect(syncingPauseBtn?.classList.contains("mod-warning")).toBe(false);

        syncingPauseBtn?.click();
        expect(setAutoSyncPausedSpy).toHaveBeenCalledTimes(2);
        expect(setAutoSyncPausedSpy).toHaveBeenLastCalledWith(false);

        view.refreshSyncStatus();
        const resumedSyncingButtons: HTMLButtonElement[] = Array.from(
            view.contentEl.querySelectorAll(".vaultdav-log-toolbar button")
        );
        expect(resumedSyncingButtons[1]?.textContent).toBe("Cancel sync");
        expect(resumedSyncingButtons[2]?.textContent).toBe("Preview");
        expect(resumedSyncingButtons[3]?.textContent).toBe("Pause auto-sync");
        expect(resumedSyncingButtons[3]?.disabled).toBe(false);

        // 4. Partial plugin mock omitting isAutoSyncPausedState and setAutoSyncPaused renders safely and ignores clicks
        const partialPlugin: VaultDavPlugin = {
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => [sampleRun],
            isSyncing: false,
            loadSyncHistory: vi.fn().mockResolvedValue([sampleRun]),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;
        const partialView: SyncLogView = new SyncLogView(
            new MockWorkspaceLeaf(
                mockApp
            ) as unknown as WorkspaceLeaf,
            partialPlugin
        );
        await partialView.onOpen();

        const partialButtons: HTMLButtonElement[] = Array.from(
            partialView.contentEl.querySelectorAll(".vaultdav-log-toolbar button")
        );
        expect(partialButtons[1]?.textContent).toBe("Preview");
        expect(partialButtons[2]?.textContent).toBe("Pause auto-sync");
        expect(partialButtons[2]?.type).toBe("button");
        expect(partialButtons[2]?.disabled).toBe(false);
        expect(() => partialButtons[2]?.click()).not.toThrow();
    });

    it("renders Compare and resolve before Open copy/Open original, invokes resolveActiveConflict, and disables controls live via refreshSyncStatus()", async () => {
        const warnSpy = vi
            .spyOn(log, "warn")
            .mockImplementation((): void => undefined);
        const conflictFiles: TFile[] = [];
        for (let index: number = 1; index <= CONFLICT_PAGE_SIZE + 2; index += 1) {
            conflictFiles.push(
                createMockTFile(
                    `Notes/Doc-${index}.conflict-20261213-1000${String(index).padStart(2, "0")}.md`,
                    1_760_000_000_000 + index * 1000,
                    256 + index
                )
            );
        }
        const sampleRun: SyncRunRecord = createSampleRun({
            id: "run-resolve-ui-1"
        });
        const mockApp: App = {
            vault: {
                configDir: ".obsidian",
                getFiles: (): TFile[] => conflictFiles
            },
            workspace: {
                openLinkText: vi.fn().mockResolvedValue(undefined)
            }
        } as unknown as App;

        let syncing: boolean = false;
        let resolving: boolean = false;
        const resolveActiveConflictSpy = vi.fn(
            async (_item: ActiveConflictItem): Promise<boolean> => true
        );
        const mockPlugin: VaultDavPlugin = {
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => [sampleRun],
            isResolvingConflictState: (): boolean => resolving,
            get isSyncing(): boolean {
                return syncing;
            },
            loadSyncHistory: vi.fn().mockResolvedValue([sampleRun]),
            resolveActiveConflict: resolveActiveConflictSpy,
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;

        const view: SyncLogView = new SyncLogView(
            new MockWorkspaceLeaf(mockApp) as unknown as WorkspaceLeaf,
            mockPlugin
        );
        await view.onOpen();

        // 1. First conflict row renders three native buttons in exact order with CTA styling on Compare and resolve
        const firstRowButtons: HTMLButtonElement[] = Array.from(
            view.contentEl.querySelectorAll(
                ".vaultdav-log-conflict-item:first-child .vaultdav-log-conflict-actions button"
            )
        );
        expect(
            firstRowButtons.map((btn: HTMLButtonElement) => btn.textContent)
        ).toEqual(["Compare and resolve", "Open copy", "Open original"]);
        const firstResolveBtn: HTMLButtonElement | undefined = firstRowButtons[0];
        expect(firstResolveBtn?.type).toBe("button");
        expect(
            firstResolveBtn?.classList.contains("vaultdav-log-mini-btn")
        ).toBe(true);
        expect(firstResolveBtn?.classList.contains("mod-cta")).toBe(true);
        expect(firstResolveBtn?.disabled).toBe(false);

        // 2. Clicking Compare and resolve invokes plugin.resolveActiveConflict with the newest ActiveConflictItem
        firstResolveBtn?.click();
        await Promise.resolve();
        expect(resolveActiveConflictSpy).toHaveBeenCalledTimes(1);
        expect(resolveActiveConflictSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                conflictPath: `Notes/Doc-${CONFLICT_PAGE_SIZE + 2}.conflict-20261213-1000${String(CONFLICT_PAGE_SIZE + 2).padStart(2, "0")}.md`,
                originalPath: `Notes/Doc-${CONFLICT_PAGE_SIZE + 2}.md`
            })
        );

        // 3. Expanding conflict pagination tracks newly created buttons too
        const showMoreConflictsBtn: HTMLButtonElement | undefined = Array.from(
            view.contentEl.querySelectorAll<HTMLButtonElement>(
                ".vaultdav-log-conflict-footer button"
            )
        ).find((btn: HTMLButtonElement): boolean =>
            (btn.textContent ?? "").startsWith("Show more conflicts")
        );
        expect(showMoreConflictsBtn).toBeDefined();
        showMoreConflictsBtn?.click();
        const allResolveButtons: HTMLButtonElement[] = Array.from(
            view.contentEl.querySelectorAll<HTMLButtonElement>(
                ".vaultdav-log-conflict-actions button"
            )
        ).filter(
            (btn: HTMLButtonElement): boolean =>
                btn.textContent === "Compare and resolve"
        );
        expect(allResolveButtons.length).toBe(CONFLICT_PAGE_SIZE + 2);

        // 4. Setting resolving = true disables Compare and resolve and Synchronize now (keeping "Synchronize now" text) without replacing search DOM
        const searchBefore: HTMLInputElement | null = view.contentEl.querySelector(
            ".vaultdav-log-run-search-input"
        );
        resolving = true;
        view.refreshSyncStatus();
        expect(
            view.contentEl.querySelector(".vaultdav-log-run-search-input")
        ).toBe(searchBefore);
        for (const btn of allResolveButtons) {
            expect(btn.disabled).toBe(true);
        }
        const syncBtnWhileResolving: HTMLButtonElement | null =
            view.contentEl.querySelector(".vaultdav-log-toolbar button");
        expect(syncBtnWhileResolving?.textContent).toBe("Synchronize now");
        expect(syncBtnWhileResolving?.disabled).toBe(true);

        // 5. Clearing resolving re-enables buttons; setting syncing = true disables both and changes toolbar text to Syncing...
        resolving = false;
        view.refreshSyncStatus();
        for (const btn of allResolveButtons) {
            expect(btn.disabled).toBe(false);
        }
        expect(
            (
                view.contentEl.querySelector(
                    ".vaultdav-log-toolbar button"
                ) as HTMLButtonElement | null
            )?.disabled
        ).toBe(false);

        syncing = true;
        view.refreshSyncStatus();
        for (const btn of allResolveButtons) {
            expect(btn.disabled).toBe(true);
        }
        const syncBtnWhileSyncing: HTMLButtonElement | null =
            view.contentEl.querySelector(".vaultdav-log-toolbar button");
        expect(syncBtnWhileSyncing?.textContent).toBe("Syncing...");
        expect(syncBtnWhileSyncing?.disabled).toBe(true);

        syncing = false;
        view.refreshSyncStatus();
        for (const btn of allResolveButtons) {
            expect(btn.disabled).toBe(false);
        }

        // 6. Unexpected rejection from resolveActiveConflict is caught and logged via log.warn
        resolveActiveConflictSpy.mockRejectedValueOnce(
            new Error("unexpected modal error")
        );
        allResolveButtons[0]?.click();
        await Promise.resolve();
        await Promise.resolve();
        expect(warnSpy).toHaveBeenCalledWith(
            "Failed to resolve active conflict:",
            expect.any(Error)
        );

        // 7. Partial plugin mock omitting isResolvingConflictState and resolveActiveConflict renders safely and ignores clicks
        const partialPlugin: VaultDavPlugin = {
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => [sampleRun],
            isSyncing: false,
            loadSyncHistory: vi.fn().mockResolvedValue([sampleRun]),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;
        const partialView: SyncLogView = new SyncLogView(
            new MockWorkspaceLeaf(mockApp) as unknown as WorkspaceLeaf,
            partialPlugin
        );
        await partialView.onOpen();
        const partialResolveBtn: HTMLButtonElement | undefined = Array.from(
            partialView.contentEl.querySelectorAll<HTMLButtonElement>(
                ".vaultdav-log-conflict-actions button"
            )
        ).find(
            (btn: HTMLButtonElement): boolean =>
                btn.textContent === "Compare and resolve"
        );
        expect(partialResolveBtn).toBeDefined();
        expect(partialResolveBtn?.disabled).toBe(false);
        expect(() => partialResolveBtn?.click()).not.toThrow();
        await Promise.resolve();
    });

    it("preserves event filters when a filtered-out run completes, keeps run-chip button identity in place, and resets confirmingClear on empty history", async () => {
        const changeRun: SyncRunRecord = createSampleRun({
            events: [
                {
                    kind: "error",
                    message: "Disk full",
                    path: "Notes/Fail.md"
                },
                {
                    kind: "upload",
                    path: "Notes/Ok.md",
                    size: 10
                }
            ],
            finishedAt: 1_760_000_001_000,
            id: "run-changes-1",
            startedAt: 1_760_000_000_000,
            status: "partial",
            summary: {
                ...createEmptyRunSummary(),
                errors: 1,
                uploaded: 1
            }
        });
        const noopRun: SyncRunRecord = createSampleRun({
            events: [],
            finishedAt: 1_760_000_005_000,
            id: "run-noop-2",
            startedAt: 1_760_000_004_000,
            status: "success"
        });
        let currentRuns: SyncRunRecord[] = [changeRun];
        const mockApp: App = {
            vault: {
                configDir: ".obsidian",
                getFiles: (): TFile[] => []
            },
            workspace: {
                getLeaf: vi.fn(),
                openLinkText: vi.fn()
            }
        } as unknown as App;
        const plugin: VaultDavPlugin = {
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => currentRuns,
            isSyncing: false,
            loadSyncHistory: vi.fn(async (): Promise<SyncRunRecord[]> => currentRuns),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;
        const view: SyncLogView = new SyncLogView(
            new MockWorkspaceLeaf(mockApp) as unknown as WorkspaceLeaf,
            plugin
        );
        await view.onOpen();

        // Filter runs to "Changes" (button instance must stay in DOM after click)
        const changesChip: HTMLButtonElement | undefined = Array.from(
            view.contentEl.querySelectorAll<HTMLButtonElement>(
                ".vaultdav-log-history-section .vaultdav-log-filters button"
            )
        ).find((btn: HTMLButtonElement) =>
            (btn.textContent ?? "").startsWith("Changes")
        );
        expect(changesChip).toBeDefined();
        changesChip?.click();
        expect(view.contentEl.contains(changesChip ?? null)).toBe(true);
        expect(changesChip?.getAttribute("aria-pressed")).toBe("true");

        // Filter details events to "Errors"
        const errorsEventChip: HTMLButtonElement | undefined = Array.from(
            view.contentEl.querySelectorAll<HTMLButtonElement>(
                ".vaultdav-log-details-section .vaultdav-log-filters button"
            )
        ).find((btn: HTMLButtonElement) =>
            (btn.textContent ?? "").startsWith("Errors")
        );
        expect(errorsEventChip).toBeDefined();
        errorsEventChip?.click();
        expect(
            view.contentEl.querySelectorAll(".vaultdav-log-event-row").length
        ).toBe(1);

        // Background no-op run arrives (filtered out by "Changes"): event filter on changeRun must survive
        currentRuns = [noopRun, changeRun];
        view.refresh();
        expect(
            view.contentEl.querySelectorAll(".vaultdav-log-event-row").length
        ).toBe(1);

        // Start clear confirmation, then history empties and later gets a run: confirmingClear must have reset
        const clearBtn: HTMLButtonElement | undefined = Array.from(
            view.contentEl.querySelectorAll<HTMLButtonElement>(
                ".vaultdav-log-toolbar button"
            )
        ).find((btn: HTMLButtonElement) => btn.textContent === "Clear history");
        clearBtn?.click();
        expect(
            Array.from(
                view.contentEl.querySelectorAll<HTMLButtonElement>(
                    ".vaultdav-log-toolbar button"
                )
            ).some((btn) => btn.textContent === "Confirm clear")
        ).toBe(true);

        currentRuns = [];
        view.refresh();
        currentRuns = [changeRun];
        view.refresh();
        expect(
            Array.from(
                view.contentEl.querySelectorAll<HTMLButtonElement>(
                    ".vaultdav-log-toolbar button"
                )
            ).some((btn) => btn.textContent === "Confirm clear")
        ).toBe(false);
    });

    it("toggles explicit layout state classes on history section and workspace grid without CSS :has() selectors", async () => {
        const makeRun = (
            id: string,
            finishedAt: number,
            eventPaths: string[]
        ): SyncRunRecord =>
            createSampleRun({
                events: eventPaths.map((filePath: string) => ({
                    isDirectory: false,
                    kind: "upload" as const,
                    path: filePath,
                    size: 128
                })),
                finishedAt,
                id,
                status: "success",
                summary: {
                    ...createEmptyRunSummary(),
                    uploaded: eventPaths.length
                },
                trigger: "manual"
            });

        let currentRuns: SyncRunRecord[] = [
            makeRun("single-run", 1_760_000_000_000, ["Notes/One.md"])
        ];
        const mockApp: App = {
            vault: {
                configDir: ".obsidian",
                getFiles: (): TFile[] => []
            },
            workspace: {
                getLeaf: vi.fn(),
                openLinkText: vi.fn()
            }
        } as unknown as App;
        const plugin: VaultDavPlugin = {
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => currentRuns,
            isSyncing: false,
            loadSyncHistory: vi.fn(async (): Promise<SyncRunRecord[]> => currentRuns),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;
        const view: SyncLogView = new SyncLogView(
            new MockWorkspaceLeaf(mockApp) as unknown as WorkspaceLeaf,
            plugin
        );
        await view.onOpen();

        const getLayoutEls = (): {
            gridEl: HTMLElement;
            historyEl: HTMLElement;
        } => {
            const gridEl: HTMLElement | null = view.contentEl.querySelector(
                ".vaultdav-log-workspace-grid"
            );
            const historyEl: HTMLElement | null = view.contentEl.querySelector(
                ".vaultdav-log-history-section"
            );
            expect(gridEl).not.toBeNull();
            expect(historyEl).not.toBeNull();
            return {
                gridEl: gridEl as HTMLElement,
                historyEl: historyEl as HTMLElement
            };
        };

        // 1 run, 1 event: has-runs only
        let els = getLayoutEls();
        expect(els.historyEl.classList.contains("is-has-runs")).toBe(true);
        expect(els.historyEl.classList.contains("is-has-multi-runs")).toBe(false);
        expect(els.historyEl.classList.contains("is-has-pagination")).toBe(false);
        expect(els.gridEl.classList.contains("is-has-runs")).toBe(true);
        expect(els.gridEl.classList.contains("is-has-multi-runs")).toBe(false);
        expect(els.gridEl.classList.contains("is-has-multi-events")).toBe(false);

        // 1 run, 2 events: grid gets is-has-multi-events, event search clears and restores it
        currentRuns = [
            makeRun("single-run-two-events", 1_760_000_010_000, [
                "Notes/Alpha.md",
                "Notes/Beta.md"
            ])
        ];
        view.refresh();
        els = getLayoutEls();
        expect(els.gridEl.classList.contains("is-has-multi-runs")).toBe(false);
        expect(els.gridEl.classList.contains("is-has-multi-events")).toBe(true);

        const eventSearchInput: HTMLInputElement | null = view.contentEl.querySelector(
            ".vaultdav-log-search-input"
        );
        expect(eventSearchInput).not.toBeNull();
        if (eventSearchInput !== null) {
            eventSearchInput.value = "Alpha";
            eventSearchInput.dispatchEvent(new Event("input"));
        }
        expect(els.gridEl.classList.contains("is-has-multi-events")).toBe(false);
        if (eventSearchInput !== null) {
            eventSearchInput.value = "";
            eventSearchInput.dispatchEvent(new Event("input"));
        }
        expect(els.gridEl.classList.contains("is-has-multi-events")).toBe(true);

        // Paginated runs (RUN_PAGE_SIZE + 2): is-has-pagination toggles off once all runs are expanded
        currentRuns = Array.from(
            { length: RUN_PAGE_SIZE + 2 },
            (_unused: unknown, index: number): SyncRunRecord =>
                makeRun(
                    `run-${index}`,
                    1_760_000_100_000 - index * 1000,
                    index === 0 ? ["Notes/A.md", "Notes/B.md"] : []
                )
        );
        view.refresh();
        els = getLayoutEls();
        expect(els.historyEl.classList.contains("is-has-runs")).toBe(true);
        expect(els.historyEl.classList.contains("is-has-multi-runs")).toBe(true);
        expect(els.historyEl.classList.contains("is-has-pagination")).toBe(true);
        expect(els.gridEl.classList.contains("is-has-runs")).toBe(true);
        expect(els.gridEl.classList.contains("is-has-multi-runs")).toBe(true);
        expect(els.gridEl.classList.contains("is-has-multi-events")).toBe(true);

        const showMoreRunsBtn: HTMLButtonElement | null = view.contentEl.querySelector(
            ".vaultdav-log-run-footer .vaultdav-log-mini-btn"
        );
        expect(showMoreRunsBtn).not.toBeNull();
        showMoreRunsBtn?.click();
        expect(els.historyEl.classList.contains("is-has-pagination")).toBe(false);

        // Selecting a 0-event run clears is-has-multi-events on grid
        const secondRunBtn: HTMLButtonElement | undefined = Array.from(
            view.contentEl.querySelectorAll<HTMLButtonElement>(".vaultdav-log-run-item")
        )[1];
        expect(secondRunBtn).toBeDefined();
        secondRunBtn?.click();
        expect(els.gridEl.classList.contains("is-has-multi-events")).toBe(false);

        // Filtering runs to 0 matches clears all run and event layout state classes
        const runSearchInput: HTMLInputElement | null = view.contentEl.querySelector(
            ".vaultdav-log-run-search-input"
        );
        expect(runSearchInput).not.toBeNull();
        if (runSearchInput !== null) {
            runSearchInput.value = "no-such-run-match";
            runSearchInput.dispatchEvent(new Event("input"));
        }
        expect(els.historyEl.classList.contains("is-has-runs")).toBe(false);
        expect(els.historyEl.classList.contains("is-has-multi-runs")).toBe(false);
        expect(els.historyEl.classList.contains("is-has-pagination")).toBe(false);
        expect(els.gridEl.classList.contains("is-has-runs")).toBe(false);
        expect(els.gridEl.classList.contains("is-has-multi-runs")).toBe(false);
        expect(els.gridEl.classList.contains("is-has-multi-events")).toBe(false);
    });

    it("detaches vault conflict listeners in onClose() via child Component and re-registers cleanly on re-open", async () => {
        vi.useFakeTimers();
        try {
            const handlers: Map<string, Array<(...args: unknown[]) => void>> =
                new Map();
            const offSpies: Array<ReturnType<typeof vi.fn>> = [];
            const vaultOnSpy = vi.fn(
                (
                    eventName: string,
                    callback: (...args: unknown[]) => void
                ): EventRef => {
                    const list: Array<(...args: unknown[]) => void> =
                        handlers.get(eventName) ?? [];
                    list.push(callback);
                    handlers.set(eventName, list);
                    const off = vi.fn((): void => {
                        const existing = handlers.get(eventName);
                        if (existing !== undefined) {
                            const idx: number = existing.indexOf(callback);
                            if (idx !== -1) {
                                existing.splice(idx, 1);
                            }
                        }
                    });
                    offSpies.push(off);
                    return { off } as unknown as EventRef;
                }
            );

            let vaultFiles: TFile[] = [];
            const mockApp: App = {
                vault: {
                    configDir: ".obsidian",
                    getFiles: (): TFile[] => vaultFiles,
                    on: vaultOnSpy
                },
                workspace: {
                    getLeaf: vi.fn(),
                    openLinkText: vi.fn()
                }
            } as unknown as App;
            const plugin: VaultDavPlugin = {
                clearSyncHistory: vi.fn().mockResolvedValue(undefined),
                getSyncHistoryRuns: (): SyncRunRecord[] => [],
                isSyncing: false,
                loadSyncHistory: vi.fn().mockResolvedValue([]),
                triggerSync: vi.fn().mockResolvedValue(null)
            } as unknown as VaultDavPlugin;

            const view: SyncLogView = new SyncLogView(
                new MockWorkspaceLeaf(mockApp) as unknown as WorkspaceLeaf,
                plugin
            );

            // Direct onOpen() without view.load() registers 3 listeners
            await view.onOpen();
            expect(vaultOnSpy).toHaveBeenCalledTimes(3);
            expect(offSpies.length).toBe(3);

            // onClose() immediately detaches all 3 listeners without waiting for unload()
            await view.onClose();
            for (const off of offSpies) {
                expect(off).toHaveBeenCalledTimes(1);
            }
            expect(handlers.get("create")?.length ?? 0).toBe(0);
            expect(handlers.get("delete")?.length ?? 0).toBe(0);
            expect(handlers.get("rename")?.length ?? 0).toBe(0);

            // Re-opening re-registers fresh listeners (no stale latch) and handles conflict events
            await view.onOpen();
            expect(vaultOnSpy).toHaveBeenCalledTimes(6);
            expect(handlers.get("create")?.length ?? 0).toBe(1);

            const conflictFile: TFile = createMockTFile(
                "Notes/Live.conflict-20261213-120000.md",
                2000,
                128
            );
            vaultFiles = [conflictFile];
            const createHandler = handlers.get("create")?.[0];
            expect(createHandler).toBeDefined();
            createHandler?.(conflictFile as unknown as TAbstractFile);
            vi.advanceTimersByTime(300);

            expect(view.contentEl.textContent).toContain(
                "Active conflict copies (1)"
            );
            expect(view.contentEl.textContent).toContain(
                "Notes/Live.conflict-20261213-120000.md"
            );

            await view.onClose();
            for (const off of offSpies.slice(3)) {
                expect(off).toHaveBeenCalledTimes(1);
            }
        } finally {
            vi.useRealTimers();
        }
    });

    it("preserves search input focus, caret selection, and conflict list scrollTop across render()", async () => {
        const conflictFiles: TFile[] = [
            createMockTFile(
                "Notes/Alpha.conflict-20261213-100001.md",
                3000,
                200
            ),
            createMockTFile(
                "Notes/Beta.conflict-20261213-100002.md",
                2000,
                200
            )
        ];
        const sampleRun: SyncRunRecord = createSampleRun({
            events: [
                {
                    isDirectory: false,
                    kind: "upload",
                    path: "Notes/AlphaNote.md",
                    size: 128
                }
            ],
            id: "run-focus-1",
            summary: { ...createEmptyRunSummary(), uploaded: 1 }
        });
        const mockApp: App = {
            vault: {
                configDir: ".obsidian",
                getFiles: (): TFile[] => conflictFiles
            },
            workspace: {
                getLeaf: vi.fn(),
                openLinkText: vi.fn()
            }
        } as unknown as App;
        const plugin: VaultDavPlugin = {
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => [sampleRun],
            isSyncing: false,
            loadSyncHistory: vi.fn().mockResolvedValue([sampleRun]),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;

        const view: SyncLogView = new SyncLogView(
            new MockWorkspaceLeaf(mockApp) as unknown as WorkspaceLeaf,
            plugin
        );
        document.body.appendChild(view.contentEl);
        try {
            await view.onOpen();

            // 1. Run search input focus + selection + conflict list scrollTop survive refresh()
            const conflictListBefore: HTMLElement | null =
                view.contentEl.querySelector(".vaultdav-log-conflict-list");
            expect(conflictListBefore).not.toBeNull();
            if (conflictListBefore !== null) {
                conflictListBefore.scrollTop = 120;
            }
            const runSearchBefore: HTMLInputElement | null =
                view.contentEl.querySelector(".vaultdav-log-run-search-input");
            expect(runSearchBefore).not.toBeNull();
            if (runSearchBefore !== null) {
                runSearchBefore.value = "Alpha";
                runSearchBefore.dispatchEvent(new Event("input"));
                runSearchBefore.focus();
                runSearchBefore.setSelectionRange(1, 4);
            }
            expect(activeDocument.activeElement).toBe(runSearchBefore);

            view.refresh();

            const conflictListAfter: HTMLElement | null =
                view.contentEl.querySelector(".vaultdav-log-conflict-list");
            const runSearchAfter: HTMLInputElement | null =
                view.contentEl.querySelector(".vaultdav-log-run-search-input");
            expect(conflictListAfter?.scrollTop).toBe(120);
            expect(runSearchAfter).not.toBeNull();
            expect(activeDocument.activeElement).toBe(runSearchAfter);
            expect(runSearchAfter?.selectionStart).toBe(1);
            expect(runSearchAfter?.selectionEnd).toBe(4);

            // 2. Event search input focus + selection survive refresh()
            const eventSearchBefore: HTMLInputElement | null =
                view.contentEl.querySelector(".vaultdav-log-search-input");
            expect(eventSearchBefore).not.toBeNull();
            if (eventSearchBefore !== null) {
                eventSearchBefore.value = "Note";
                eventSearchBefore.dispatchEvent(new Event("input"));
                eventSearchBefore.focus();
                eventSearchBefore.setSelectionRange(2, 4);
            }
            expect(activeDocument.activeElement).toBe(eventSearchBefore);

            view.refresh();

            const eventSearchAfter: HTMLInputElement | null =
                view.contentEl.querySelector(".vaultdav-log-search-input");
            expect(eventSearchAfter).not.toBeNull();
            expect(activeDocument.activeElement).toBe(eventSearchAfter);
            expect(eventSearchAfter?.selectionStart).toBe(2);
            expect(eventSearchAfter?.selectionEnd).toBe(4);
        } finally {
            await view.onClose();
            view.contentEl.remove();
        }
    });

    it("paginates conflicts, run history, and run events incrementally with focus preservation, exhaustion handoff, and zero redundant recomputation", async () => {
        const baseNow: number = Date.now();
        const conflictFiles: TFile[] = Array.from(
            { length: CONFLICT_PAGE_SIZE * 2 + 2 },
            (_u: unknown, i: number): TFile => {
                const pad: string = String(i).padStart(2, "0");
                return createMockTFile(
                    `Notes/Conf-${pad}.conflict-20261213-1000${pad}.md`,
                    baseNow - i * 1000,
                    256
                );
            }
        );
        const openableEvents: SyncLogEvent[] = Array.from(
            { length: EVENT_PAGE_SIZE * 2 + 2 },
            (_u: unknown, i: number): SyncLogEvent => ({
                isDirectory: false,
                kind: "upload",
                path: `Docs/File-${String(i).padStart(3, "0")}.md`,
                size: 64
            })
        );
        const nonOpenableEvents: SyncLogEvent[] = Array.from(
            { length: EVENT_PAGE_SIZE + 2 },
            (_u: unknown, i: number): SyncLogEvent => ({
                isDirectory: false,
                kind: "delete_local",
                path: `Deleted/File-${String(i).padStart(3, "0")}.md`
            })
        );
        const runs: SyncRunRecord[] = Array.from(
            { length: RUN_PAGE_SIZE * 2 + 2 },
            (_u: unknown, i: number): SyncRunRecord =>
                createSampleRun({
                    events:
                        i === 0
                            ? openableEvents
                            : i === 1
                              ? nonOpenableEvents
                              : [],
                    finishedAt: baseNow - i * 60_000,
                    id: `run-page-${i}`,
                    omittedEvents: i === 0 ? 5 : 0,
                    summary: {
                        ...createEmptyRunSummary(),
                        bytesUploaded: i === 0 ? 64 * openableEvents.length : 0,
                        deletedLocal: i === 1 ? nonOpenableEvents.length : 0,
                        uploaded: i === 0 ? openableEvents.length : 0
                    }
                })
        );
        const mockApp: App = {
            vault: {
                configDir: ".obsidian",
                getFiles: (): TFile[] => conflictFiles
            },
            workspace: {
                getLeaf: vi.fn(),
                openLinkText: vi.fn()
            }
        } as unknown as App;
        const plugin: VaultDavPlugin = {
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => runs,
            isSyncing: false,
            loadSyncHistory: vi.fn().mockResolvedValue(runs),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;

        const view: SyncLogView = new SyncLogView(
            new MockWorkspaceLeaf(mockApp) as unknown as WorkspaceLeaf,
            plugin
        );
        document.body.appendChild(view.contentEl);
        try {
            await view.onOpen();

            // 1. Active conflicts incremental pagination & focus
            const firstConflictRow: Element | null = view.contentEl.querySelector(
                ".vaultdav-log-conflict-item"
            );
            const moreConflictsBtn: HTMLButtonElement | null =
                view.contentEl.querySelector(
                    ".vaultdav-log-conflict-footer button"
                );
            expect(firstConflictRow).not.toBeNull();
            expect(moreConflictsBtn).not.toBeNull();
            moreConflictsBtn?.focus();
            expect(activeDocument.activeElement).toBe(moreConflictsBtn);

            moreConflictsBtn?.click();
            expect(
                view.contentEl.querySelector(".vaultdav-log-conflict-item")
            ).toBe(firstConflictRow);
            expect(
                view.contentEl.querySelectorAll(".vaultdav-log-conflict-item")
                    .length
            ).toBe(CONFLICT_PAGE_SIZE * 2);
            expect(
                view.contentEl.querySelector(
                    ".vaultdav-log-conflict-footer button"
                )
            ).toBe(moreConflictsBtn);
            expect(activeDocument.activeElement).toBe(moreConflictsBtn);

            moreConflictsBtn?.click();
            const allConflictRows: Element[] = Array.from(
                view.contentEl.querySelectorAll(".vaultdav-log-conflict-item")
            );
            expect(allConflictRows.length).toBe(CONFLICT_PAGE_SIZE * 2 + 2);
            expect(allConflictRows[0]).toBe(firstConflictRow);
            expect(
                view.contentEl.querySelector(
                    ".vaultdav-log-conflict-footer button"
                )
            ).toBeNull();
            const firstNewConflictBtn: HTMLButtonElement | null =
                allConflictRows[CONFLICT_PAGE_SIZE * 2]?.querySelector(
                    "button"
                ) ?? null;
            expect(firstNewConflictBtn).not.toBeNull();
            expect(activeDocument.activeElement).toBe(firstNewConflictBtn);

            // 2. Run history incremental pagination, focus, and skipped totals rebuild
            const firstRunRow: Element | null = view.contentEl.querySelector(
                ".vaultdav-log-run-item"
            );
            const totalsFirstChild: Element | null =
                view.contentEl.querySelector(
                    ".vaultdav-log-totals-bar"
                )?.firstElementChild ?? null;
            const showMoreRunsBtn: HTMLButtonElement | null =
                view.contentEl.querySelector(".vaultdav-log-run-footer button");
            expect(firstRunRow).not.toBeNull();
            expect(totalsFirstChild).not.toBeNull();
            expect(showMoreRunsBtn).not.toBeNull();

            showMoreRunsBtn?.focus();
            expect(activeDocument.activeElement).toBe(showMoreRunsBtn);

            showMoreRunsBtn?.click();
            expect(view.contentEl.querySelector(".vaultdav-log-run-item")).toBe(
                firstRunRow
            );
            expect(
                view.contentEl.querySelector(".vaultdav-log-totals-bar")
                    ?.firstElementChild
            ).toBe(totalsFirstChild);
            expect(
                view.contentEl.querySelectorAll(".vaultdav-log-run-item").length
            ).toBe(RUN_PAGE_SIZE * 2);
            expect(
                view.contentEl.querySelector(".vaultdav-log-run-footer button")
            ).toBe(showMoreRunsBtn);
            expect(activeDocument.activeElement).toBe(showMoreRunsBtn);

            showMoreRunsBtn?.click();
            const allRunRows: Element[] = Array.from(
                view.contentEl.querySelectorAll(".vaultdav-log-run-item")
            );
            expect(allRunRows.length).toBe(RUN_PAGE_SIZE * 2 + 2);
            expect(allRunRows[0]).toBe(firstRunRow);
            expect(
                view.contentEl.querySelector(".vaultdav-log-totals-bar")
                    ?.firstElementChild
            ).toBe(totalsFirstChild);
            expect(
                view.contentEl.querySelector(".vaultdav-log-run-footer button")
            ).toBeNull();
            expect(activeDocument.activeElement).toBe(
                allRunRows[RUN_PAGE_SIZE * 2]
            );

            // 3. Run events incremental pagination skips re-filtering, preserves focus, keeps omission notice at bottom
            const eventsFilterSpy = vi.spyOn(openableEvents, "filter");
            const firstEventRow: Element | null = view.contentEl.querySelector(
                ".vaultdav-log-event-row"
            );
            const omissionNoticeBefore: Element | null =
                view.contentEl.querySelector(
                    ".vaultdav-log-events .vaultdav-log-notice-box"
                );
            const showMoreEventsBtn: HTMLButtonElement | null =
                view.contentEl.querySelector(
                    ".vaultdav-log-events .vaultdav-log-pagination button"
                );
            expect(firstEventRow).not.toBeNull();
            expect(omissionNoticeBefore).not.toBeNull();
            expect(showMoreEventsBtn).not.toBeNull();

            showMoreEventsBtn?.focus();
            expect(activeDocument.activeElement).toBe(showMoreEventsBtn);

            showMoreEventsBtn?.click();
            expect(eventsFilterSpy).not.toHaveBeenCalled();
            expect(
                view.contentEl.querySelector(".vaultdav-log-event-row")
            ).toBe(firstEventRow);
            expect(
                view.contentEl.querySelectorAll(".vaultdav-log-event-row").length
            ).toBe(EVENT_PAGE_SIZE * 2);
            expect(
                view.contentEl.querySelector(
                    ".vaultdav-log-events .vaultdav-log-pagination button"
                )
            ).toBe(showMoreEventsBtn);
            expect(activeDocument.activeElement).toBe(showMoreEventsBtn);
            const eventsContainer: HTMLElement | null =
                view.contentEl.querySelector(".vaultdav-log-events");
            expect(eventsContainer?.lastElementChild).toBe(omissionNoticeBefore);

            showMoreEventsBtn?.click();
            expect(eventsFilterSpy).not.toHaveBeenCalled();
            const allEventRows: Element[] = Array.from(
                view.contentEl.querySelectorAll(".vaultdav-log-event-row")
            );
            expect(allEventRows.length).toBe(EVENT_PAGE_SIZE * 2 + 2);
            expect(allEventRows[0]).toBe(firstEventRow);
            expect(eventsContainer?.lastElementChild).toBe(omissionNoticeBefore);
            const firstNewEventBtn: HTMLButtonElement | null =
                allEventRows[EVENT_PAGE_SIZE * 2]?.querySelector("button") ??
                null;
            expect(firstNewEventBtn).not.toBeNull();
            expect(activeDocument.activeElement).toBe(firstNewEventBtn);

            // 4. Exhaustion fallback when newly appended event rows have no interactive buttons focuses events container
            const secondRunBtn: HTMLButtonElement | undefined =
                allRunRows[1] as HTMLButtonElement | undefined;
            secondRunBtn?.click();
            const nonOpenableEventsList: HTMLElement | null =
                view.contentEl.querySelector(".vaultdav-log-events");
            const showMoreDeletedBtn: HTMLButtonElement | null =
                view.contentEl.querySelector(
                    ".vaultdav-log-events .vaultdav-log-pagination button"
                );
            expect(nonOpenableEventsList).not.toBeNull();
            expect(showMoreDeletedBtn).not.toBeNull();
            showMoreDeletedBtn?.focus();
            showMoreDeletedBtn?.click();
            expect(
                view.contentEl.querySelector(
                    ".vaultdav-log-events .vaultdav-log-pagination"
                )
            ).toBeNull();
            expect(nonOpenableEventsList?.getAttribute("tabindex")).toBe("-1");
            expect(activeDocument.activeElement).toBe(nonOpenableEventsList);
        } finally {
            await view.onClose();
            view.contentEl.remove();
        }
    });

    it("renders explicit omission and failure notices when selectedRun.events is empty", async () => {
        const omittedSingularRun: SyncRunRecord = createSampleRun({
            detailsPruned: false,
            events: [],
            finishedAt: 1_760_000_030_000,
            id: "run-omitted-1",
            omittedEvents: 1,
            status: "success",
            summary: { ...createEmptyRunSummary(), uploaded: 1 }
        });
        const omittedPluralRun: SyncRunRecord = createSampleRun({
            detailsPruned: false,
            events: [],
            finishedAt: 1_760_000_020_000,
            id: "run-omitted-7",
            omittedEvents: 7,
            status: "failed",
            summary: { ...createEmptyRunSummary(), errors: 7 }
        });
        const failedBeforeEventsRun: SyncRunRecord = createSampleRun({
            detailsPruned: false,
            events: [],
            finishedAt: 1_760_000_010_000,
            id: "run-failed-empty",
            omittedEvents: 0,
            status: "failed",
            summary: { ...createEmptyRunSummary(), errors: 1 }
        });
        const runs: SyncRunRecord[] = [
            omittedSingularRun,
            omittedPluralRun,
            failedBeforeEventsRun
        ];
        const mockApp: App = {
            vault: {
                configDir: ".obsidian",
                getFiles: (): TFile[] => []
            },
            workspace: {
                getLeaf: vi.fn(),
                openLinkText: vi.fn()
            }
        } as unknown as App;
        const plugin: VaultDavPlugin = {
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => runs,
            isSyncing: false,
            loadSyncHistory: vi.fn().mockResolvedValue(runs),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;

        const view: SyncLogView = new SyncLogView(
            new MockWorkspaceLeaf(mockApp) as unknown as WorkspaceLeaf,
            plugin
        );
        await view.onOpen();

        // 1. omittedEvents === 1 renders singular omission notice box
        const detailsEl: HTMLElement | null = view.contentEl.querySelector(
            ".vaultdav-log-details-section"
        );
        expect(
            detailsEl?.querySelector(".vaultdav-log-notice-box")?.textContent
        ).toBe("1 additional event omitted to stay within history limits.");
        expect(detailsEl?.textContent).not.toContain(
            "No changes were needed during this sync."
        );

        // 2. omittedEvents === 7 renders plural omission notice box even if failed
        const runButtons: HTMLButtonElement[] = Array.from(
            view.contentEl.querySelectorAll<HTMLButtonElement>(
                ".vaultdav-log-run-item"
            )
        );
        runButtons[1]?.click();
        expect(
            detailsEl?.querySelector(".vaultdav-log-notice-box")?.textContent
        ).toBe("7 additional events omitted to stay within history limits.");

        // 3. failed run with 0 events and 0 omittedEvents renders failure empty notice
        runButtons[2]?.click();
        expect(
            detailsEl?.querySelector(".vaultdav-log-empty")?.textContent
        ).toBe(
            "Synchronization failed before any detailed events were recorded."
        );
        expect(detailsEl?.textContent).not.toContain(
            "No changes were needed during this sync."
        );
        await view.onClose();
    });

    it("short-circuits non-conflict paths before normalization, fails closed on invalid configDir, and builds run search haystacks lazily", async () => {
        const normalizeSpy = vi.spyOn(util, "normalizeVaultPath");
        const vaultFiles: TFile[] = [
            createMockTFile("Notes/One.md", 1000, 100),
            createMockTFile("Notes/Two.md", 2000, 100),
            createMockTFile("Notes/Three.md", 3000, 100),
            createMockTFile(
                "Notes/Hit.conflict-20261213-120000.md",
                4000,
                256
            )
        ];

        const active: ActiveConflictItem[] = collectActiveConflicts(
            vaultFiles,
            ".obsidian"
        );
        expect(active.length).toBe(1);
        // Should normalize configDir once + Hit conflict file (and its parsed originalPath), NOT One/Two/Three
        const normalizedInputs: string[] = normalizeSpy.mock.calls.map(
            (call): string => call[0]
        );
        expect(normalizedInputs).not.toContain("Notes/One.md");
        expect(normalizedInputs).not.toContain("Notes/Two.md");
        expect(normalizedInputs).not.toContain("Notes/Three.md");

        // Invalid non-empty configDir fails closed to []
        normalizeSpy.mockClear();
        expect(collectActiveConflicts(vaultFiles, "../invalid")).toEqual([]);
        expect(normalizeSpy).toHaveBeenCalledTimes(1);

        // Lazy runSearchHaystacks: unselected run events are NOT read until search query is non-empty, then cached
        let messageReads: number = 0;
        const lazyEvent: SyncLogEvent = {
            isDirectory: false,
            kind: "error",
            path: "Notes/LazyTarget.md"
        };
        Object.defineProperty(lazyEvent, "message", {
            enumerable: true,
            get: (): string => {
                messageReads += 1;
                return "UniqueNeedleToken";
            }
        });
        const firstRun: SyncRunRecord = createSampleRun({
            events: [],
            finishedAt: 1_760_000_020_000,
            id: "run-first"
        });
        const secondRun: SyncRunRecord = createSampleRun({
            events: [lazyEvent],
            finishedAt: 1_760_000_010_000,
            id: "run-second",
            status: "partial",
            summary: { ...createEmptyRunSummary(), errors: 1 }
        });

        let createCallback: ((file: TAbstractFile) => void) | null = null;
        const mockApp: App = {
            vault: {
                configDir: ".obsidian",
                getFiles: (): TFile[] => [],
                on: (
                    eventName: string,
                    cb: (file: TAbstractFile) => void
                ): EventRef => {
                    if (eventName === "create") {
                        createCallback = cb;
                    }
                    return { off: vi.fn() } as unknown as EventRef;
                }
            },
            workspace: {
                getLeaf: vi.fn(),
                openLinkText: vi.fn()
            }
        } as unknown as App;
        const plugin: VaultDavPlugin = {
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => [firstRun, secondRun],
            isSyncing: false,
            loadSyncHistory: vi.fn().mockResolvedValue([firstRun, secondRun]),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;

        const view: SyncLogView = new SyncLogView(
            new MockWorkspaceLeaf(mockApp) as unknown as WorkspaceLeaf,
            plugin
        );
        await view.onOpen();

        // With empty search query, unselected run's event message was never read for haystack indexing
        expect(messageReads).toBe(0);

        // Non-conflict vault event short-circuits before normalizeVaultPath
        normalizeSpy.mockClear();
        (createCallback as ((file: TAbstractFile) => void) | null)?.({
            path: "Notes/NormalEdit.md"
        } as unknown as TAbstractFile);
        expect(normalizeSpy).not.toHaveBeenCalled();

        // Typing a search query builds haystack lazily once and reuses it on subsequent queries
        const runSearchInput: HTMLInputElement | null =
            view.contentEl.querySelector(".vaultdav-log-run-search-input");
        expect(runSearchInput).not.toBeNull();
        if (runSearchInput !== null) {
            runSearchInput.value = "UniqueNeedle";
            runSearchInput.dispatchEvent(new Event("input"));
        }
        expect(messageReads).toBeGreaterThan(0);
        const readsAfterFirstQuery: number = messageReads;
        expect(
            view.contentEl.querySelectorAll(".vaultdav-log-run-item").length
        ).toBe(1);

        if (runSearchInput !== null) {
            runSearchInput.value = "UniqueNeedleToken";
            runSearchInput.dispatchEvent(new Event("input"));
        }
        expect(messageReads).toBe(readsAfterFirstQuery);
        expect(
            view.contentEl.querySelectorAll(".vaultdav-log-run-item").length
        ).toBe(1);

        await view.onClose();
    });

    it("normalizes run summary metrics safely across non-finite inputs and MAX_SAFE_INTEGER overflow", () => {
        const run: SyncRunRecord = createSampleRun({
            collapsedCount: 3.9,
            events: [],
            id: "run-metrics",
            summary: {
                bytesDownloaded: 2048.7,
                bytesUploaded: 1024.4,
                conflictsIdentical: 1,
                conflictsInteractive: 2,
                conflictsKeepBoth: 3,
                conflictsNewestWins: 4,
                conflictsResolved: 10,
                deletedLocal: Number.MAX_SAFE_INTEGER - 1,
                deletedLocalDirs: 5,
                deletedRemote: Number.NaN,
                deletedRemoteDirs: -2,
                dirsCreatedLocal: 2,
                dirsCreatedRemote: Number.POSITIVE_INFINITY,
                downloaded: 4,
                errors: 1,
                renamedLocal: 0,
                uploaded: 5,
                warnings: -9
            }
        });

        expect(normalizeRunSummaryMetrics(run)).toEqual({
            bytes: { downloaded: 2048, uploaded: 1024 },
            collapsedCount: 3,
            conflictsIdentical: 1,
            conflictsInteractive: 2,
            conflictsKeepBoth: 3,
            conflictsNewestWins: 4,
            conflictsResolved: 10,
            deletedLocal: Number.MAX_SAFE_INTEGER - 1,
            deletedLocalDirs: 5,
            deletedRemote: 0,
            deletedRemoteDirs: 0,
            deletedTotal: Number.MAX_SAFE_INTEGER,
            dirsCreatedTotal: 2,
            downloaded: 4,
            errors: 1,
            renamedLocal: 0,
            uploaded: 5,
            warnings: 0
        });
        expect(addSafeBytes(Number.MAX_SAFE_INTEGER - 2, 10)).toBe(
            Number.MAX_SAFE_INTEGER
        );
    });

    it("renders rename_local badge, Renames filter chip, From detail, oldPath search, summary pills, and conditional Markdown export", async () => {
        const renameEvent: SyncLogEvent = {
            isDirectory: false,
            kind: "rename_local",
            oldPath: "Archive/OldNote.md",
            path: "Notes/NewNote.md",
            size: 2048
        };
        const renameRun: SyncRunRecord = createSampleRun({
            events: [renameEvent],
            id: "run-rename",
            summary: {
                ...createEmptyRunSummary(),
                renamedLocal: 1
            }
        });
        const zeroRenameRun: SyncRunRecord = createSampleRun({
            events: [
                {
                    isDirectory: false,
                    kind: "upload",
                    path: "Notes/Up.md",
                    size: 512
                }
            ],
            id: "run-zero-rename",
            summary: {
                ...createEmptyRunSummary(),
                bytesUploaded: 512,
                uploaded: 1
            }
        });

        // 1. Model filtering & search on oldPath
        expect(matchesEventFilter(renameEvent, "renames", "")).toBe(true);
        expect(matchesEventFilter(renameEvent, "downloads", "")).toBe(false);
        expect(matchesEventFilter(renameEvent, "all", "oldnote")).toBe(true);
        expect(matchesEventFilter(renameEvent, "all", "newnote")).toBe(true);
        expect(matchesRunFilter(renameRun, "changes", "")).toBe(true);
        expect(matchesRunFilter(renameRun, "all", "archive/oldnote")).toBe(true);

        // 2. Markdown export: conditional - Renamed locally line & (from ...) formatting with sanitization
        const mdWithRename: string = formatRunSummaryMarkdown(
            renameRun,
            [],
            ".obsidian"
        );
        expect(mdWithRename).toContain("- Renamed locally: 1");
        expect(mdWithRename).toContain(
            "- [Renamed locally] Notes/NewNote.md (from Archive/OldNote.md) [2.0 KB]"
        );

        const mdWithoutRename: string = formatRunSummaryMarkdown(
            zeroRenameRun,
            [],
            ".obsidian"
        );
        expect(mdWithoutRename).not.toContain("- Renamed locally:");

        const excludedOldPathRun: SyncRunRecord = createSampleRun({
            events: [
                {
                    isDirectory: false,
                    kind: "rename_local",
                    oldPath: ".obsidian/secret.md",
                    path: "Notes/Public.md"
                }
            ],
            id: "run-excluded-old",
            summary: { ...createEmptyRunSummary(), renamedLocal: 1 }
        });
        const mdExcludedOld: string = formatRunSummaryMarkdown(
            excludedOldPathRun,
            [],
            ".obsidian"
        );
        expect(mdExcludedOld).toContain(
            "- [Renamed locally] Notes/Public.md (from (excluded path))"
        );

        // Omit (from ...) when oldPath is absent and escape Markdown/wikilink injection in oldPath
        const mdEdgeCases: string = formatRunSummaryMarkdown(
            createSampleRun({
                events: [
                    {
                        isDirectory: false,
                        kind: "rename_local",
                        path: "Notes/NoOld.md"
                    },
                    {
                        isDirectory: false,
                        kind: "rename_local",
                        oldPath: "Archive/[[Injected]](x).md",
                        path: "Notes/Escaped.md"
                    }
                ],
                id: "run-md-edges",
                summary: { ...createEmptyRunSummary(), renamedLocal: 2 }
            }),
            [],
            ".obsidian"
        );
        expect(mdEdgeCases).toContain("- [Renamed locally] Notes/NoOld.md\n");
        expect(mdEdgeCases).not.toContain("Notes/NoOld.md (from");
        expect(mdEdgeCases).toContain(
            "- [Renamed locally] Notes/Escaped.md (from Archive/\\[\\[Injected\\]\\](x).md)"
        );

        // 3. SyncLogView DOM rendering: badge, Renames chip, clickable path, From detail, summary pill
        const openLinkTextMock = vi.fn().mockResolvedValue(undefined);
        const targetFile: TFile = Object.assign(new MockTFile(), {
            name: "NewNote.md",
            path: "Notes/NewNote.md"
        }) as unknown as TFile;
        const mockApp: App = {
            vault: {
                configDir: ".obsidian",
                getAbstractFileByPath: (p: string): TAbstractFile | null =>
                    p === "Notes/NewNote.md" ? targetFile : null,
                getFiles: (): TFile[] => [targetFile],
                offref: (): void => undefined,
                on: (): EventRef => ({}) as EventRef
            },
            workspace: {
                openLinkText: openLinkTextMock
            }
        } as unknown as App;
        const mockPlugin: VaultDavPlugin = {
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => [renameRun, zeroRenameRun],
            isSyncing: false,
            loadSyncHistory: vi
                .fn()
                .mockResolvedValue([renameRun, zeroRenameRun]),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;
        const leaf: MockWorkspaceLeaf = new MockWorkspaceLeaf(mockApp);
        const view: SyncLogView = new SyncLogView(
            leaf as unknown as WorkspaceLeaf,
            mockPlugin
        );
        await view.onOpen();

        // Compact summary & summary pill display "1 renamed"
        expect(view.contentEl.textContent).toContain("1 renamed");
        // Renames chip is visible for renameRun
        const chips: string[] = Array.from(
            view.contentEl.querySelectorAll(".vaultdav-log-chip")
        ).map((el: Element) => el.textContent ?? "");
        expect(chips).toContain("Renames (1)");
        // Event badge & From detail
        const eventRow: Element | null = view.contentEl.querySelector(
            ".vaultdav-log-event-row"
        );
        expect(eventRow).not.toBeNull();
        const badge: Element | null =
            eventRow?.querySelector(".vaultdav-log-badge") ?? null;
        expect(badge?.textContent).toBe("Renamed locally");
        expect(badge?.classList.contains("vaultdav-log-badge-info")).toBe(true);
        const detail: Element | null =
            eventRow?.querySelector(".vaultdav-log-event-detail") ?? null;
        expect(detail?.textContent).toBe("From: Archive/OldNote.md");
        // Destination path is clickable to open the renamed note
        const pathLink: HTMLButtonElement | null =
            (eventRow?.querySelector(
                "button.vaultdav-log-path-link"
            ) as HTMLButtonElement | null) ?? null;
        expect(pathLink?.textContent).toBe("Notes/NewNote.md");
        pathLink?.click();
        expect(openLinkTextMock).toHaveBeenCalledWith("Notes/NewNote.md", "", false);

        // Selecting zeroRenameRun hides the Renames chip (count 0)
        const runButtons: NodeListOf<HTMLButtonElement> =
            view.contentEl.querySelectorAll(".vaultdav-log-run-item");
        runButtons[1]?.click();
        const zeroChips: string[] = Array.from(
            view.contentEl.querySelectorAll(".vaultdav-log-chip")
        ).map((el: Element) => el.textContent ?? "");
        expect(zeroChips.some((c: string) => c.startsWith("Renames"))).toBe(false);

        // Clicking the Renames chip filters out non-rename events cleanly
        const mixedRun: SyncRunRecord = createSampleRun({
            events: [
                renameEvent,
                {
                    isDirectory: false,
                    kind: "upload",
                    path: "Notes/Other.md",
                    size: 128
                }
            ],
            id: "run-mixed",
            summary: {
                ...createEmptyRunSummary(),
                bytesUploaded: 128,
                renamedLocal: 1,
                uploaded: 1
            }
        });
        const mixedPlugin: VaultDavPlugin = {
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => [mixedRun],
            isSyncing: false,
            loadSyncHistory: vi.fn().mockResolvedValue([mixedRun]),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;
        const mixedLeaf: MockWorkspaceLeaf = new MockWorkspaceLeaf(mockApp);
        const mixedView: SyncLogView = new SyncLogView(
            mixedLeaf as unknown as WorkspaceLeaf,
            mixedPlugin
        );
        await mixedView.onOpen();
        expect(
            mixedView.contentEl.querySelectorAll(".vaultdav-log-event-row").length
        ).toBe(2);
        const renamesChipBtn: HTMLButtonElement | undefined = Array.from(
            mixedView.contentEl.querySelectorAll<HTMLButtonElement>(
                ".vaultdav-log-chip"
            )
        ).find((btn: HTMLButtonElement) =>
            (btn.textContent ?? "").startsWith("Renames")
        );
        expect(renamesChipBtn).toBeDefined();
        renamesChipBtn?.click();
        const filteredRows: NodeListOf<Element> =
            mixedView.contentEl.querySelectorAll(".vaultdav-log-event-row");
        expect(filteredRows.length).toBe(1);
        expect(
            filteredRows[0]?.querySelector(".vaultdav-log-badge")?.textContent
        ).toBe("Renamed locally");
        await mixedView.onClose();

        await view.onClose();
    });

    it("renders allowlisted <configDir> paths as non-clickable text in SyncLogView and exports only enabled allowlisted config event paths in Markdown", async () => {
        const appearanceOnly: ConfigSyncOptions = {
            syncConfigAppearance: true,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false
        };
        const run: SyncRunRecord = createSampleRun({
            events: [
                {
                    isDirectory: false,
                    kind: "upload",
                    path: "Notes/public.md",
                    size: 64
                },
                {
                    conflictCopyPath:
                        ".obsidian/appearance.conflict-20261219-120000.json",
                    isDirectory: false,
                    kind: "conflict",
                    path: ".obsidian/appearance.json",
                    resolution: "keep_both",
                    size: 32
                },
                {
                    isDirectory: false,
                    kind: "download",
                    path: ".obsidian/snippets/custom.css",
                    size: 48
                },
                {
                    isDirectory: false,
                    kind: "upload",
                    path: ".obsidian/hotkeys.json",
                    size: 16
                },
                {
                    isDirectory: false,
                    kind: "upload",
                    path: ".obsidian/plugins/vaultdav/data.json",
                    size: 99
                },
                {
                    isDirectory: false,
                    kind: "upload",
                    path: ".obsidian/workspace.json",
                    size: 99
                }
            ],
            id: "run-config-sync",
            summary: {
                ...createEmptyRunSummary(),
                conflictsKeepBoth: 1,
                conflictsResolved: 1,
                downloaded: 1,
                uploaded: 4
            }
        });
        const activeConflicts: ActiveConflictItem[] = [
            {
                conflictPath:
                    ".obsidian/appearance.conflict-20261219-120000.json",
                mtime: 1000,
                originalPath: ".obsidian/appearance.json",
                size: 32,
                timestampUtc: "2026-12-19 12:00:00 UTC"
            },
            {
                conflictPath: "Notes/public.conflict-20261219-120000.md",
                mtime: 1000,
                originalPath: "Notes/public.md",
                size: 64,
                timestampUtc: "2026-12-19 12:00:00 UTC"
            }
        ];

        // 1. Default formatRunSummaryMarkdown (omitted configSyncOptions) redacts all <configDir> paths
        const defaultMd: string = formatRunSummaryMarkdown(
            run,
            activeConflicts,
            ".obsidian"
        );
        expect(defaultMd).toContain("Notes/public.md");
        expect(defaultMd).not.toContain(".obsidian/appearance.json");
        expect(defaultMd).not.toContain(".obsidian/snippets/custom.css");
        expect(defaultMd).not.toContain(".obsidian/plugins/vaultdav/data.json");
        expect(defaultMd).toContain("(excluded path)");

        // 2. Enabled appearanceOnly exports allowlisted event paths while keeping active conflicts and hard-denied/disabled paths excluded
        const appearanceMd: string = formatRunSummaryMarkdown(
            run,
            activeConflicts,
            ".obsidian",
            appearanceOnly
        );
        expect(appearanceMd).toContain(".obsidian/appearance.json");
        expect(appearanceMd).toContain(
            "-> .obsidian/appearance.conflict-20261219-120000.json"
        );
        expect(appearanceMd).toContain(".obsidian/snippets/custom.css");
        expect(appearanceMd).not.toContain(".obsidian/hotkeys.json");
        expect(appearanceMd).not.toContain(
            ".obsidian/plugins/vaultdav/data.json"
        );
        expect(appearanceMd).not.toContain(".obsidian/workspace.json");
        // Active conflict section strictly excludes <configDir> conflicts
        const activeSectionIdx: number = appearanceMd.indexOf(
            "## Active conflict copies"
        );
        expect(activeSectionIdx).toBeGreaterThan(-1);
        const activeSection: string = appearanceMd.slice(activeSectionIdx);
        expect(activeSection).toContain("## Active conflict copies (1)");
        expect(activeSection).toContain("Notes/public.conflict-20261219-120000.md");
        expect(activeSection).not.toContain(".obsidian/appearance.conflict");

        // 3. SyncLogView renders <configDir> event paths as non-clickable text and copies Markdown with plugin.settings configSyncOptions
        const openLinkTextMock = vi.fn().mockResolvedValue(undefined);
        const publicFile: TFile = createMockTFile("Notes/public.md", 1000, 64);
        const appearanceFile: TFile = createMockTFile(
            ".obsidian/appearance.json",
            1000,
            32
        );
        const conflictFile: TFile = createMockTFile(
            ".obsidian/appearance.conflict-20261219-120000.json",
            1000,
            32
        );
        const mockApp: App = {
            vault: {
                configDir: ".obsidian",
                getFileByPath: (p: string): TFile | null => {
                    if (p === "Notes/public.md") {
                        return publicFile;
                    }
                    if (p === ".obsidian/appearance.json") {
                        return appearanceFile;
                    }
                    return null;
                },
                getFiles: (): TFile[] => [
                    publicFile,
                    appearanceFile,
                    conflictFile
                ]
            },
            workspace: {
                openLinkText: openLinkTextMock
            }
        } as unknown as App;
        const plugin: VaultDavPlugin = {
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => [run],
            isSyncing: false,
            loadSyncHistory: vi.fn().mockResolvedValue([run]),
            settings: {
                syncConfigAppearance: true,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false
            },
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;

        const copiedTexts: string[] = [];
        const origClipboard = navigator.clipboard;
        Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: {
                writeText: vi.fn(async (text: string): Promise<void> => {
                    copiedTexts.push(text);
                })
            }
        });
        const leaf: MockWorkspaceLeaf = new MockWorkspaceLeaf(mockApp);
        const view: SyncLogView = new SyncLogView(
            leaf as unknown as WorkspaceLeaf,
            plugin
        );
        try {
            await view.onOpen();
            // Only Notes/public.md should render as a clickable link button; <configDir> paths must never be clickable
            const linkTexts: string[] = Array.from(
                view.contentEl.querySelectorAll<HTMLButtonElement>(
                    "button.vaultdav-log-path-link"
                )
            ).map((btn: HTMLButtonElement) => btn.textContent ?? "");
            expect(linkTexts).toEqual(["Notes/public.md"]);
            expect(
                view.contentEl.textContent?.includes(
                    ".obsidian/appearance.json"
                )
            ).toBe(true);
            // Active conflicts list ignores .obsidian/appearance.conflict-*
            expect(
                view.contentEl.querySelectorAll(".vaultdav-log-conflict-item")
                    .length
            ).toBe(0);

            // Clicking Copy summary passes plugin.settings configSyncOptions into formatRunSummaryMarkdown
            const copyBtn: HTMLButtonElement | undefined = Array.from(
                view.contentEl.querySelectorAll<HTMLButtonElement>("button")
            ).find((btn: HTMLButtonElement) => btn.textContent === "Copy summary");
            expect(copyBtn).toBeDefined();
            copyBtn?.click();
            await Promise.resolve();
            expect(copiedTexts).toHaveLength(1);
            expect(copiedTexts[0]).toContain(".obsidian/appearance.json");
            expect(copiedTexts[0]).toContain(".obsidian/snippets/custom.css");
            expect(copiedTexts[0]).not.toContain(
                ".obsidian/plugins/vaultdav/data.json"
            );
            expect(copiedTexts[0]).not.toContain(".obsidian/hotkeys.json");
        } finally {
            await view.onClose();
            Object.defineProperty(navigator, "clipboard", {
                configurable: true,
                value: origClipboard
            });
        }
    });

    it("renders Preview toolbar button in idle and syncing order, updates Previewing... and disabled states live, delegates clicks, and tolerates partial mocks", async () => {
        const warnSpy = vi
            .spyOn(log, "warn")
            .mockImplementation((): void => undefined);
        const sampleRun: SyncRunRecord = createSampleRun({ id: "run-preview-btn" });
        const conflictFiles: TFile[] = [
            createMockTFile("Notes/A.md", 1000, 100),
            createMockTFile("Notes/A.conflict-20261201-100000.md", 2000, 120)
        ];
        const mockApp: App = {
            vault: {
                configDir: ".obsidian",
                getAbstractFileByPath: (): TFile | null => null,
                getFiles: (): TFile[] => conflictFiles
            },
            workspace: {
                openLinkText: vi.fn().mockResolvedValue(undefined)
            }
        } as unknown as App;

        let syncing: boolean = false;
        let previewing: boolean = false;
        let resolving: boolean = false;
        const previewSyncSpy = vi.fn().mockResolvedValue(null);
        const mockPlugin: VaultDavPlugin = {
            cancelActiveSync: vi.fn(),
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => [sampleRun],
            isAutoSyncPausedState: (): boolean => false,
            isCancellingSync: (): boolean => false,
            isPreviewingSyncState: (): boolean => previewing,
            isResolvingConflictState: (): boolean => resolving,
            get isSyncing(): boolean {
                return syncing;
            },
            loadSyncHistory: vi.fn().mockResolvedValue([sampleRun]),
            previewSync: previewSyncSpy,
            resolveActiveConflict: vi.fn().mockResolvedValue(true),
            setAutoSyncPaused: vi.fn(),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;

        const view: SyncLogView = new SyncLogView(
            new MockWorkspaceLeaf(mockApp) as unknown as WorkspaceLeaf,
            mockPlugin
        );
        await view.onOpen();

        // 1. Idle state: secondary Preview button sits right after Synchronize now
        const idleButtons: HTMLButtonElement[] = Array.from(
            view.contentEl.querySelectorAll(".vaultdav-log-toolbar button")
        );
        expect(idleButtons.map((btn: HTMLButtonElement) => btn.textContent)).toEqual([
            "Synchronize now",
            "Preview",
            "Pause auto-sync",
            "Refresh",
            "Clear history"
        ]);
        const previewBtn: HTMLButtonElement | undefined = idleButtons[1];
        expect(previewBtn?.type).toBe("button");
        expect(previewBtn?.disabled).toBe(false);
        expect(previewBtn?.classList.contains("mod-cta")).toBe(false);
        expect(previewBtn?.classList.contains("mod-warning")).toBe(false);

        // Clicking Preview delegates to plugin.previewSync()
        previewBtn?.click();
        expect(previewSyncSpy).toHaveBeenCalledTimes(1);

        // 2. Previewing state: shows "Previewing...", disables Sync, Preview, and Compare and resolve in place
        const searchBefore: HTMLInputElement | null = view.contentEl.querySelector(
            ".vaultdav-log-run-search-input"
        );
        previewing = true;
        view.refreshSyncStatus();
        expect(
            view.contentEl.querySelector(".vaultdav-log-run-search-input")
        ).toBe(searchBefore);
        const previewingButtons: HTMLButtonElement[] = Array.from(
            view.contentEl.querySelectorAll(".vaultdav-log-toolbar button")
        );
        expect(previewingButtons[0]?.textContent).toBe("Synchronize now");
        expect(previewingButtons[0]?.disabled).toBe(true);
        expect(previewingButtons[1]?.textContent).toBe("Previewing...");
        expect(previewingButtons[1]?.disabled).toBe(true);
        expect(previewingButtons[2]?.disabled).toBe(false);
        const resolveBtn: HTMLButtonElement | undefined = Array.from(
            view.contentEl.querySelectorAll<HTMLButtonElement>("button")
        ).find((btn: HTMLButtonElement) => btn.textContent === "Compare and resolve");
        expect(resolveBtn?.disabled).toBe(true);

        // 3. Resolving conflict state: Preview stays "Preview" and disabled
        previewing = false;
        resolving = true;
        view.refreshSyncStatus();
        expect(previewBtn?.textContent).toBe("Preview");
        expect(previewBtn?.disabled).toBe(true);

        // 4. Syncing state: Cancel sync attaches before Preview; Preview is disabled
        resolving = false;
        syncing = true;
        view.refreshSyncStatus();
        const syncingButtons: HTMLButtonElement[] = Array.from(
            view.contentEl.querySelectorAll(".vaultdav-log-toolbar button")
        );
        expect(syncingButtons.map((btn: HTMLButtonElement) => btn.textContent)).toEqual([
            "Syncing...",
            "Cancel sync",
            "Preview",
            "Pause auto-sync",
            "Refresh",
            "Clear history"
        ]);
        expect(syncingButtons[2]?.disabled).toBe(true);

        // 5. Back to idle and rejection logging via log.warn
        syncing = false;
        view.refreshSyncStatus();
        expect(previewBtn?.disabled).toBe(false);
        previewSyncSpy.mockRejectedValueOnce(new Error("preview exploded"));
        previewBtn?.click();
        await Promise.resolve();
        expect(warnSpy).toHaveBeenCalledWith(
            "Failed to preview sync changes:",
            expect.any(Error)
        );

        // 6. Partial plugin mock without previewSync / isPreviewingSyncState renders safely
        const partialPlugin: VaultDavPlugin = {
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => [sampleRun],
            isSyncing: false,
            loadSyncHistory: vi.fn().mockResolvedValue([sampleRun]),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;
        const partialView: SyncLogView = new SyncLogView(
            new MockWorkspaceLeaf(mockApp) as unknown as WorkspaceLeaf,
            partialPlugin
        );
        await partialView.onOpen();
        const partialPreviewBtn: HTMLButtonElement | undefined = Array.from(
            partialView.contentEl.querySelectorAll<HTMLButtonElement>(
                ".vaultdav-log-toolbar button"
            )
        )[1];
        expect(partialPreviewBtn?.textContent).toBe("Preview");
        expect(partialPreviewBtn?.disabled).toBe(false);
        expect(() => partialPreviewBtn?.click()).not.toThrow();

        await view.onClose();
        await partialView.onClose();
    });

    it("strips control, C1, NEL, and Bidi characters before Markdown redaction, blocks ][[ wikilink bypasses, and normalizes active conflict paths", () => {
        const run: SyncRunRecord = createSampleRun({
            events: [
                {
                    kind: "error",
                    message:
                        "Auth Ba\u0000sic dXNlcjpzZWNyZXQ= Bearer\u200e tok-secret-99 https://al\u0007ice:my\u202epass@cloud.example.com/dav Basic\u0085dG9rZW4xMjM="
                },
                {
                    kind: "error",
                    message:
                        "Line1\u0085Line2 \u0080\u009f\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069Clean [ref\\][id] and [x][[Target]]",
                    path: "Notes/a][[Secret.md"
                }
            ],
            id: "run-md-hardening",
            status: "partial",
            summary: { ...createEmptyRunSummary(), errors: 2 }
        });
        const activeConflicts: ActiveConflictItem[] = [
            {
                conflictPath:
                    "/Notes//Sub\\Item.conflict-20261219-120000.md",
                mtime: 5000,
                originalPath: "/Notes//Sub\\Item.md",
                size: 128,
                timestampUtc: "2026-12-19 12:00:00 UTC"
            }
        ];

        const markdown: string = formatRunSummaryMarkdown(
            run,
            activeConflicts,
            ".obsidian"
        );

        // Control-character smuggling must not bypass credential redaction
        expect(markdown).not.toContain("dXNlcjpzZWNyZXQ=");
        expect(markdown).not.toContain("tok-secret-99");
        expect(markdown).not.toContain("mypass");
        expect(markdown).not.toContain("dG9rZW4xMjM=");
        expect(markdown).toContain("Basic [REDACTED]");
        expect(markdown).toContain("Bearer [REDACTED]");
        expect(markdown).toContain("https://[REDACTED]@cloud.example.com/dav");

        // NEL flattens to space and C1/Bidi controls are stripped
        expect(markdown).toContain("Line1 Line2 Clean");
        expect(markdown).not.toMatch(/[\u0080-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/);

        // ][[ wikilink bypass is neutralized while [ref\\][id] preserves contract
        expect(markdown).toContain("Notes/a\\]\\[\\[Secret.md");
        expect(markdown).not.toContain("a\\][[Secret");
        expect(markdown).toContain("[ref\\\\\\][id]");
        expect(markdown).toContain("[x\\]\\[\\[Target\\]\\]");

        // Active conflicts are normalized once and emitted in normalized form
        expect(markdown).toContain(
            "- Notes/Sub/Item.conflict-20261219-120000.md (original: Notes/Sub/Item.md, 2026-12-19 12:00:00 UTC)"
        );
        expect(markdown).not.toContain("/Notes//Sub\\Item");

        // Invalid non-empty configDir fails closed for active conflicts
        const invalidConfigMd: string = formatRunSummaryMarkdown(
            run,
            activeConflicts,
            "../invalid"
        );
        expect(invalidConfigMd).not.toContain("## Active conflict copies");
    });

    it("does not fabricate phantom uploaded bytes on modern one-way conflict runs and skips legacy event scans", () => {
        let sizeReads: number = 0;
        const keepBothConflictEvent: SyncLogEvent = {
            conflictCopyPath: "Notes/Doc.conflict-20261219-120000.md",
            isDirectory: false,
            kind: "conflict",
            path: "Notes/Doc.md",
            resolution: "keep_both"
        };
        Object.defineProperty(keepBothConflictEvent, "size", {
            enumerable: true,
            get: (): number => {
                sizeReads += 1;
                return 2048;
            }
        });
        const downloadOnlyConflictRun: SyncRunRecord = createSampleRun({
            events: [keepBothConflictEvent],
            id: "run-download-only-conflict",
            summary: {
                ...createEmptyRunSummary(),
                bytesDownloaded: 1024,
                bytesUploaded: 0,
                conflictsKeepBoth: 1,
                conflictsResolved: 1,
                downloaded: 1
            }
        });

        expect(calculateTotalTransferBytes([downloadOnlyConflictRun])).toEqual({
            downloaded: 1024,
            uploaded: 0
        });
        expect(sizeReads).toBe(0);

        const uploadOnlyConflictRun: SyncRunRecord = createSampleRun({
            events: [
                {
                    isDirectory: false,
                    kind: "conflict",
                    path: "Notes/RemoteWin.md",
                    resolution: "newest_wins_remote",
                    size: 4096
                }
            ],
            id: "run-upload-only-conflict",
            summary: {
                ...createEmptyRunSummary(),
                bytesDownloaded: 0,
                bytesUploaded: 512,
                conflictsNewestWins: 1,
                conflictsResolved: 1,
                uploaded: 1
            }
        });
        expect(calculateTotalTransferBytes([uploadOnlyConflictRun])).toEqual({
            downloaded: 0,
            uploaded: 512
        });
    });

    it("guards unloaded plugin state in handleClearHistory, uses ensureSyncHistoryLoaded when present, and restores focus on clear error", async () => {
        const notifySpy = vi.spyOn(log, "notify").mockImplementation(() => {});
        const warnSpy = vi.spyOn(log, "warn").mockImplementation(() => {});
        const sampleRun: SyncRunRecord = createSampleRun({
            events: [
                {
                    isDirectory: false,
                    kind: "upload",
                    path: "Notes/ClearTarget.md",
                    size: 64
                }
            ],
            id: "run-clear-guard",
            summary: { ...createEmptyRunSummary(), bytesUploaded: 64, uploaded: 1 }
        });

        let unloaded: boolean = false;
        let resolveClear: (() => void) | null = null;
        const clearSyncHistorySpy = vi.fn().mockResolvedValue(undefined);
        const ensureLoadedSpy = vi.fn().mockResolvedValue(undefined);
        const loadHistorySpy = vi.fn().mockResolvedValue([sampleRun]);
        const mockApp: App = {
            vault: {
                configDir: ".obsidian",
                getFiles: (): TFile[] => []
            },
            workspace: {
                getLeaf: vi.fn(),
                openLinkText: vi.fn()
            }
        } as unknown as App;
        const plugin = {
            clearSyncHistory: clearSyncHistorySpy,
            ensureSyncHistoryLoaded: ensureLoadedSpy,
            getSyncHistoryRuns: (): SyncRunRecord[] => [sampleRun],
            isSyncing: false,
            isUnloadedState: (): boolean => unloaded,
            loadSyncHistory: loadHistorySpy,
            triggerSync: vi.fn().mockResolvedValue(null)
        };

        const view: SyncLogView = new SyncLogView(
            new MockWorkspaceLeaf(mockApp) as unknown as WorkspaceLeaf,
            plugin as unknown as VaultDavPlugin
        );
        document.body.appendChild(view.contentEl);
        try {
            await view.onOpen();
            expect(ensureLoadedSpy).toHaveBeenCalledTimes(1);
            expect(loadHistorySpy).not.toHaveBeenCalled();

            // 1. Error recovery while Confirm clear is focused restores focus to Clear history button
            clearSyncHistorySpy.mockRejectedValueOnce(new Error("disk error"));
            const clearBtn: HTMLButtonElement | undefined = Array.from(
                view.contentEl.querySelectorAll<HTMLButtonElement>(
                    ".vaultdav-log-toolbar button"
                )
            ).find((btn: HTMLButtonElement) => btn.textContent === "Clear history");
            clearBtn?.click();
            const confirmBtn: HTMLButtonElement | undefined = Array.from(
                view.contentEl.querySelectorAll<HTMLButtonElement>(
                    ".vaultdav-log-toolbar button"
                )
            ).find((btn: HTMLButtonElement) => btn.textContent === "Confirm clear");
            expect(confirmBtn).toBeDefined();
            confirmBtn?.focus();
            expect(activeDocument.activeElement).toBe(confirmBtn);
            confirmBtn?.click();
            await Promise.resolve();
            await Promise.resolve();

            const recoveredClearBtn: HTMLButtonElement | undefined = Array.from(
                view.contentEl.querySelectorAll<HTMLButtonElement>(
                    ".vaultdav-log-toolbar button"
                )
            ).find((btn: HTMLButtonElement) => btn.textContent === "Clear history");
            expect(recoveredClearBtn).toBeDefined();
            expect(activeDocument.activeElement).toBe(recoveredClearBtn);
            expect(warnSpy).toHaveBeenCalled();

            // 1b. Error recovery while Cancel button is focused also restores focus to Clear history
            clearSyncHistorySpy.mockRejectedValueOnce(new Error("disk error 2"));
            recoveredClearBtn?.click();
            const cancelBtnForError: HTMLButtonElement | undefined = Array.from(
                view.contentEl.querySelectorAll<HTMLButtonElement>(
                    ".vaultdav-log-toolbar button"
                )
            ).find((btn: HTMLButtonElement) => btn.textContent === "Cancel");
            const confirmBtnForCancelFocus: HTMLButtonElement | undefined = Array.from(
                view.contentEl.querySelectorAll<HTMLButtonElement>(
                    ".vaultdav-log-toolbar button"
                )
            ).find((btn: HTMLButtonElement) => btn.textContent === "Confirm clear");
            expect(cancelBtnForError).toBeDefined();
            cancelBtnForError?.focus();
            expect(activeDocument.activeElement).toBe(cancelBtnForError);
            confirmBtnForCancelFocus?.click();
            await Promise.resolve();
            await Promise.resolve();
            expect(activeDocument.activeElement).toBe(recoveredClearBtn);

            // 2. Unloading mid-clear suppresses false-positive "Sync history cleared." notice and view reset
            notifySpy.mockClear();
            clearSyncHistorySpy.mockImplementationOnce(
                (): Promise<void> =>
                    new Promise<void>((resolve: () => void) => {
                        resolveClear = resolve;
                    })
            );
            recoveredClearBtn?.click();
            const confirmMidUnloadBtn: HTMLButtonElement | undefined = Array.from(
                view.contentEl.querySelectorAll<HTMLButtonElement>(
                    ".vaultdav-log-toolbar button"
                )
            ).find((btn: HTMLButtonElement) => btn.textContent === "Confirm clear");
            confirmMidUnloadBtn?.click();
            unloaded = true;
            if (resolveClear !== null) {
                (resolveClear as () => void)();
            }
            await Promise.resolve();
            await Promise.resolve();
            expect(notifySpy).not.toHaveBeenCalledWith("Sync history cleared.");

            // 3. Unloaded before clear starts aborts immediately without calling clearSyncHistory
            clearSyncHistorySpy.mockClear();
            notifySpy.mockClear();
            unloaded = false;
            view.refresh();
            const clearBeforeUnloadBtn: HTMLButtonElement | undefined = Array.from(
                view.contentEl.querySelectorAll<HTMLButtonElement>(
                    ".vaultdav-log-toolbar button"
                )
            ).find((btn: HTMLButtonElement) => btn.textContent === "Clear history");
            clearBeforeUnloadBtn?.click();
            const confirmBeforeUnloadBtn: HTMLButtonElement | undefined = Array.from(
                view.contentEl.querySelectorAll<HTMLButtonElement>(
                    ".vaultdav-log-toolbar button"
                )
            ).find((btn: HTMLButtonElement) => btn.textContent === "Confirm clear");
            unloaded = true;
            confirmBeforeUnloadBtn?.click();
            await Promise.resolve();
            expect(clearSyncHistorySpy).not.toHaveBeenCalled();
            expect(notifySpy).not.toHaveBeenCalledWith("Sync history cleared.");
        } finally {
            await view.onClose();
            view.contentEl.remove();
        }
    });

    it("skips auto-follow during refresh() when user is inspecting current run events, searching, or filtering", async () => {
        const initialRun: SyncRunRecord = createSampleRun({
            events: [
                {
                    isDirectory: false,
                    kind: "upload",
                    path: "Notes/NeedleAlpha.md",
                    size: 120
                },
                {
                    isDirectory: false,
                    kind: "error",
                    message: "HTTP 500",
                    path: "Notes/ErrorBeta.md"
                }
            ],
            finishedAt: 1_760_000_010_000,
            id: "run-inspect-1",
            status: "partial",
            summary: {
                ...createEmptyRunSummary(),
                bytesUploaded: 120,
                errors: 1,
                uploaded: 1
            }
        });
        const arrivingRun: SyncRunRecord = createSampleRun({
            events: [
                {
                    isDirectory: false,
                    kind: "download",
                    path: "Notes/FreshRemote.md",
                    size: 200
                }
            ],
            finishedAt: 1_760_000_020_000,
            id: "run-inspect-2",
            summary: {
                ...createEmptyRunSummary(),
                bytesDownloaded: 200,
                downloaded: 1
            }
        });
        const arrivingNoopRun: SyncRunRecord = createSampleRun({
            events: [],
            finishedAt: 1_760_000_030_000,
            id: "run-inspect-3",
            trigger: "auto"
        });
        let currentRuns: SyncRunRecord[] = [initialRun];
        const mockApp: App = {
            vault: {
                configDir: ".obsidian",
                getFiles: (): TFile[] => []
            },
            workspace: {
                getLeaf: vi.fn(),
                openLinkText: vi.fn()
            }
        } as unknown as App;
        const plugin: VaultDavPlugin = {
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => currentRuns,
            isSyncing: false,
            loadSyncHistory: vi.fn(async (): Promise<SyncRunRecord[]> => currentRuns),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;

        const view: SyncLogView = new SyncLogView(
            new MockWorkspaceLeaf(mockApp) as unknown as WorkspaceLeaf,
            plugin
        );
        document.body.appendChild(view.contentEl);
        try {
            await view.onOpen();

            // 1. Typing in event search input: background refresh preserves selected run, query, and caret focus
            const eventSearchBefore: HTMLInputElement | null =
                view.contentEl.querySelector(".vaultdav-log-search-input");
            expect(eventSearchBefore).not.toBeNull();
            if (eventSearchBefore !== null) {
                eventSearchBefore.value = "Needle";
                eventSearchBefore.dispatchEvent(new Event("input"));
                eventSearchBefore.focus();
                eventSearchBefore.setSelectionRange(2, 6);
            }
            currentRuns = [arrivingRun, initialRun];
            view.refresh();

            const eventSearchAfter: HTMLInputElement | null =
                view.contentEl.querySelector(".vaultdav-log-search-input");
            expect(eventSearchAfter?.value).toBe("Needle");
            expect(activeDocument.activeElement).toBe(eventSearchAfter);
            expect(eventSearchAfter?.selectionStart).toBe(2);
            expect(eventSearchAfter?.selectionEnd).toBe(6);
            expect(view.contentEl.textContent).toContain("Notes/NeedleAlpha.md");

            // 2. Non-default event filter without search focus also skips auto-follow to a new matching run
            if (eventSearchAfter !== null) {
                eventSearchAfter.value = "";
                eventSearchAfter.dispatchEvent(new Event("input"));
                eventSearchAfter.blur();
            }
            const errorsChip: HTMLButtonElement | undefined = Array.from(
                view.contentEl.querySelectorAll<HTMLButtonElement>(
                    ".vaultdav-log-details-section .vaultdav-log-chip"
                )
            ).find((btn: HTMLButtonElement) =>
                (btn.textContent ?? "").startsWith("Errors")
            );
            errorsChip?.click();
            // Select newest run first so selectedRunId === lastLatestRunId, then apply filter on it
            const newestBtn: HTMLButtonElement | null =
                view.contentEl.querySelector(".vaultdav-log-run-item");
            newestBtn?.click();
            const downloadsChip: HTMLButtonElement | undefined = Array.from(
                view.contentEl.querySelectorAll<HTMLButtonElement>(
                    ".vaultdav-log-details-section .vaultdav-log-chip"
                )
            ).find((btn: HTMLButtonElement) =>
                (btn.textContent ?? "").startsWith("Downloads")
            );
            downloadsChip?.click();

            currentRuns = [arrivingNoopRun, arrivingRun, initialRun];
            view.refresh();
            expect(view.contentEl.textContent).toContain("Notes/FreshRemote.md");
            expect(
                view.contentEl.querySelectorAll(".vaultdav-log-event-row").length
            ).toBe(1);
        } finally {
            await view.onClose();
            view.contentEl.remove();
        }
    });

    it("treats clicking an already-active event filter chip as a no-op and clamps non-finite/fractional omittedEvents and collapsedCount", async () => {
        const events: SyncLogEvent[] = Array.from(
            { length: EVENT_PAGE_SIZE + 5 },
            (_u: unknown, i: number): SyncLogEvent => ({
                isDirectory: false,
                kind: "upload",
                path: `Docs/Note-${i}.md`,
                size: 32
            })
        );
        const pagedRun: SyncRunRecord = createSampleRun({
            collapsedCount: 3.9,
            events,
            finishedAt: 1_760_000_020_000,
            firstCollapsedAt: 1_760_000_000_000,
            id: "run-fractional",
            omittedEvents: 2.7,
            summary: {
                ...createEmptyRunSummary(),
                bytesUploaded: 32 * events.length,
                uploaded: events.length
            }
        });
        const infiniteRun: SyncRunRecord = createSampleRun({
            collapsedCount: Number.POSITIVE_INFINITY,
            events: [
                {
                    isDirectory: false,
                    kind: "upload",
                    path: "Docs/Inf.md",
                    size: 16
                }
            ],
            finishedAt: 1_760_000_010_000,
            firstCollapsedAt: 1_760_000_000_000,
            id: "run-infinite",
            omittedEvents: Number.POSITIVE_INFINITY,
            summary: { ...createEmptyRunSummary(), bytesUploaded: 16, uploaded: 1 }
        });
        const mockApp: App = {
            vault: {
                configDir: ".obsidian",
                getFiles: (): TFile[] => []
            },
            workspace: {
                getLeaf: vi.fn(),
                openLinkText: vi.fn()
            }
        } as unknown as App;
        const plugin: VaultDavPlugin = {
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => [pagedRun, infiniteRun],
            isSyncing: false,
            loadSyncHistory: vi.fn().mockResolvedValue([pagedRun, infiniteRun]),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;

        const view: SyncLogView = new SyncLogView(
            new MockWorkspaceLeaf(mockApp) as unknown as WorkspaceLeaf,
            plugin
        );
        await view.onOpen();

        // Fractional counts are floored to integers
        const detailsEl: HTMLElement | null = view.contentEl.querySelector(
            ".vaultdav-log-details-section"
        );
        expect(detailsEl?.textContent).toContain("3 consecutive no-op checks folded");
        expect(detailsEl?.textContent).not.toContain("3.9");
        expect(detailsEl?.textContent).toContain("2 routine event(s) omitted");
        expect(detailsEl?.textContent).not.toContain("2.7");

        // Expand pagination and scroll, then click already-active "All" chip -> must be a no-op
        const showMoreBtn: HTMLButtonElement | null = view.contentEl.querySelector(
            ".vaultdav-log-events .vaultdav-log-pagination button"
        );
        showMoreBtn?.click();
        expect(
            view.contentEl.querySelectorAll(".vaultdav-log-event-row").length
        ).toBe(EVENT_PAGE_SIZE + 5);
        const firstRowBefore: Element | null = view.contentEl.querySelector(
            ".vaultdav-log-event-row"
        );
        const eventsListEl: HTMLElement | null =
            view.contentEl.querySelector(".vaultdav-log-events");
        if (eventsListEl !== null) {
            eventsListEl.scrollTop = 180;
        }
        const activeAllChip: HTMLButtonElement | undefined = Array.from(
            view.contentEl.querySelectorAll<HTMLButtonElement>(
                ".vaultdav-log-details-section .vaultdav-log-chip"
            )
        ).find((btn: HTMLButtonElement) =>
            (btn.textContent ?? "").startsWith("All (")
        );
        activeAllChip?.click();
        expect(
            view.contentEl.querySelectorAll(".vaultdav-log-event-row").length
        ).toBe(EVENT_PAGE_SIZE + 5);
        expect(view.contentEl.querySelector(".vaultdav-log-event-row")).toBe(
            firstRowBefore
        );
        expect(eventsListEl?.scrollTop).toBe(180);

        // Non-finite Infinity omittedEvents / collapsedCount never render "Infinity"
        const runButtons: HTMLButtonElement[] = Array.from(
            view.contentEl.querySelectorAll<HTMLButtonElement>(
                ".vaultdav-log-run-item"
            )
        );
        runButtons[1]?.click();
        expect(detailsEl?.textContent).not.toContain("Infinity");
        expect(detailsEl?.textContent).not.toContain("omitted");
        expect(detailsEl?.textContent).not.toContain("folded");

        await view.onClose();
    });

    it("clears pending conflict refresh timers when Component unloads without onClose()", async () => {
        vi.useFakeTimers();
        try {
            let createCallback: ((file: TAbstractFile) => void) | null = null;
            let vaultFiles: TFile[] = [];
            const getFilesSpy = vi.fn((): TFile[] => vaultFiles);
            const mockApp: App = {
                vault: {
                    configDir: ".obsidian",
                    getFiles: getFilesSpy,
                    on: (
                        eventName: string,
                        cb: (file: TAbstractFile) => void
                    ): EventRef => {
                        if (eventName === "create") {
                            createCallback = cb;
                        }
                        return { off: vi.fn() } as unknown as EventRef;
                    }
                },
                workspace: {
                    getLeaf: vi.fn(),
                    openLinkText: vi.fn()
                }
            } as unknown as App;
            const plugin: VaultDavPlugin = {
                clearSyncHistory: vi.fn().mockResolvedValue(undefined),
                getSyncHistoryRuns: (): SyncRunRecord[] => [],
                isSyncing: false,
                loadSyncHistory: vi.fn().mockResolvedValue([]),
                triggerSync: vi.fn().mockResolvedValue(null)
            } as unknown as VaultDavPlugin;

            const view: SyncLogView = new SyncLogView(
                new MockWorkspaceLeaf(mockApp) as unknown as WorkspaceLeaf,
                plugin
            );
            view.load();
            await view.onOpen();
            const getFilesCountAtOpen: number = getFilesSpy.mock.calls.length;

            const conflictFile: TFile = createMockTFile(
                "Notes/Late.conflict-20261219-120000.md",
                4000,
                100
            );
            vaultFiles = [conflictFile];
            (createCallback as ((file: TAbstractFile) => void) | null)?.(
                conflictFile as unknown as TAbstractFile
            );

            // Unload directly via Component lifecycle without calling onClose()
            view.unload();
            vi.advanceTimersByTime(500);

            expect(getFilesSpy.mock.calls.length).toBe(getFilesCountAtOpen);
            expect(view.contentEl.textContent).not.toContain(
                "Notes/Late.conflict-20261219-120000.md"
            );

            // Re-opening via onOpen() clears any pending timer from a prior session
            let resolveSlowLoad: (() => void) | null = null;
            (plugin.loadSyncHistory as ReturnType<typeof vi.fn>).mockResolvedValueOnce([]);
            view.load();
            await view.onOpen();
            const countAfterReopen: number = getFilesSpy.mock.calls.length;
            (createCallback as ((file: TAbstractFile) => void) | null)?.(
                conflictFile as unknown as TAbstractFile
            );
            (plugin.loadSyncHistory as ReturnType<typeof vi.fn>).mockImplementationOnce(
                (): Promise<SyncRunRecord[]> =>
                    new Promise<SyncRunRecord[]>((resolve: (runs: SyncRunRecord[]) => void) => {
                        resolveSlowLoad = (): void => resolve([]);
                    })
            );
            const reopenPromise: Promise<void> = view.onOpen();
            vi.advanceTimersByTime(500);
            expect(getFilesSpy.mock.calls.length).toBe(countAfterReopen);
            if (resolveSlowLoad !== null) {
                (resolveSlowLoad as () => void)();
            }
            await reopenPromise;
            await view.onClose();
        } finally {
            vi.useRealTimers();
        }
    });

    it("short-circuits matchesEventFilter fields and skips run haystack evaluation for runs rejected by activeRunFilter", async () => {
        // 1. matchesEventFilter short-circuits when path matches without touching later fields
        let secondaryReads: number = 0;
        const shortCircuitEvent: SyncLogEvent = {
            isDirectory: false,
            kind: "upload",
            path: "Notes/DirectHit.md"
        };
        for (const prop of ["oldPath", "conflictCopyPath", "message"] as const) {
            Object.defineProperty(shortCircuitEvent, prop, {
                enumerable: true,
                get: (): string => {
                    secondaryReads += 1;
                    return "secondary";
                }
            });
        }
        expect(matchesEventFilter(shortCircuitEvent, "all", "directhit")).toBe(
            true
        );
        expect(secondaryReads).toBe(0);

        // 1b. matchesRunFilter skips lazy haystack provider when run filter rejects or query is empty
        let lazyCalls: number = 0;
        const lazyProvider = (): string => {
            lazyCalls += 1;
            return "needle";
        };
        const noopCheckRun: SyncRunRecord = createSampleRun({ id: "run-noop-lazy" });
        expect(matchesRunFilter(noopCheckRun, "issues", "needle", lazyProvider)).toBe(false);
        expect(matchesRunFilter(noopCheckRun, "all", "", lazyProvider)).toBe(true);
        expect(lazyCalls).toBe(0);
        expect(matchesRunFilter(noopCheckRun, "all", "needle", lazyProvider)).toBe(true);
        expect(lazyCalls).toBe(1);

        // 2. SyncLogView does not evaluate run search haystacks for runs rejected by activeRunFilter ("Issues")
        let filteredOutMessageReads: number = 0;
        const filteredOutEvent: SyncLogEvent = {
            isDirectory: false,
            kind: "upload",
            path: "Notes/CleanUpload.md"
        };
        Object.defineProperty(filteredOutEvent, "message", {
            enumerable: true,
            get: (): string => {
                filteredOutMessageReads += 1;
                return "CleanUploadDetail";
            }
        });
        const cleanRun: SyncRunRecord = createSampleRun({
            events: [filteredOutEvent],
            finishedAt: 1_760_000_020_000,
            id: "run-clean",
            summary: { ...createEmptyRunSummary(), bytesUploaded: 50, uploaded: 1 }
        });
        const issueRun: SyncRunRecord = createSampleRun({
            events: [
                {
                    kind: "error",
                    message: "TargetFailureToken",
                    path: "Notes/Broken.md"
                }
            ],
            finishedAt: 1_760_000_010_000,
            id: "run-issue",
            status: "partial",
            summary: { ...createEmptyRunSummary(), errors: 1 }
        });
        const mockApp: App = {
            vault: {
                configDir: ".obsidian",
                getFiles: (): TFile[] => []
            },
            workspace: {
                getLeaf: vi.fn(),
                openLinkText: vi.fn()
            }
        } as unknown as App;
        const plugin: VaultDavPlugin = {
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => [cleanRun, issueRun],
            isSyncing: false,
            loadSyncHistory: vi.fn().mockResolvedValue([cleanRun, issueRun]),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;

        const view: SyncLogView = new SyncLogView(
            new MockWorkspaceLeaf(mockApp) as unknown as WorkspaceLeaf,
            plugin
        );
        await view.onOpen();

        // Select "Issues" run filter first so cleanRun is rejected by category before search runs
        const issuesChip: HTMLButtonElement | undefined = Array.from(
            view.contentEl.querySelectorAll<HTMLButtonElement>(
                ".vaultdav-log-history-section .vaultdav-log-chip"
            )
        ).find((btn: HTMLButtonElement) =>
            (btn.textContent ?? "").startsWith("Issues")
        );
        issuesChip?.click();
        filteredOutMessageReads = 0;

        const runSearchInput: HTMLInputElement | null =
            view.contentEl.querySelector(".vaultdav-log-run-search-input");
        expect(runSearchInput).not.toBeNull();
        if (runSearchInput !== null) {
            runSearchInput.value = "TargetFailureToken";
            runSearchInput.dispatchEvent(new Event("input"));
        }
        expect(filteredOutMessageReads).toBe(0);
        expect(
            view.contentEl.querySelectorAll(".vaultdav-log-run-item").length
        ).toBe(1);

        await view.onClose();
    });

    it("guards scrollable modal lists and conflict editor against Flexbox 0px collapse in styles.css", async () => {
        const fsModuleName: string = "node:fs";
        const fs = (await import(fsModuleName)) as {
            readFileSync: (path: string, enc: "utf-8") => string;
        };
        const cssText: string = fs.readFileSync("styles.css", "utf-8");

        expect(cssText).toMatch(
            /\.vaultdav-safety-list\s*\{[^}]*\bflex-shrink\s*:\s*0\b/
        );
        expect(cssText).toMatch(
            /\.vaultdav-safety-list\s*\{[^}]*\bmin-width\s*:\s*0\b/
        );
        expect(cssText).toMatch(
            /\.vaultdav-conflict-diff\s*\{[^}]*\bflex-shrink\s*:\s*0\b/
        );
        expect(cssText).toMatch(
            /\.vaultdav-conflict-editor\s*\{[^}]*\bflex-shrink\s*:\s*0\b/
        );
        expect(cssText).toMatch(
            /\.vaultdav-preview-list\s*\{[^}]*\bflex-shrink\s*:\s*0\b/
        );
    });

    it("prefers activeWindow.navigator.clipboard for Copy summary in popout windows and falls back cleanly", async () => {
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        const warnSpy = vi
            .spyOn(log, "warn")
            .mockImplementation((): void => undefined);

        const sampleRun: SyncRunRecord = createSampleRun({
            events: [
                {
                    isDirectory: false,
                    kind: "upload",
                    path: "Notes/Popout.md",
                    size: 64
                }
            ],
            id: "run-popout-copy",
            summary: {
                ...createEmptyRunSummary(),
                bytesUploaded: 64,
                uploaded: 1
            }
        });
        const mockApp: App = {
            vault: {
                configDir: ".obsidian",
                getFiles: (): TFile[] => []
            },
            workspace: {
                openLinkText: vi.fn().mockResolvedValue(undefined)
            }
        } as unknown as App;
        const plugin: VaultDavPlugin = {
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => [sampleRun],
            isSyncing: false,
            loadSyncHistory: vi.fn().mockResolvedValue([sampleRun]),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;

        const origClipboard: Clipboard = navigator.clipboard;
        const view: SyncLogView = new SyncLogView(
            new MockWorkspaceLeaf(mockApp) as unknown as WorkspaceLeaf,
            plugin
        );

        const clickCopyAndFlush = async (): Promise<void> => {
            const copyBtn: HTMLButtonElement | undefined = Array.from(
                view.contentEl.querySelectorAll<HTMLButtonElement>("button")
            ).find((btn: HTMLButtonElement) => btn.textContent === "Copy summary");
            expect(copyBtn).toBeDefined();
            copyBtn?.click();
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
        };

        try {
            await view.onOpen();

            // 1. Popout activeWindow clipboard succeeds even when main navigator.clipboard rejects with NotAllowedError
            const mainWriteReject = vi
                .fn()
                .mockRejectedValue(
                    new DOMException("Document is not focused.", "NotAllowedError")
                );
            const popoutWriteResolve = vi.fn().mockResolvedValue(undefined);
            Object.defineProperty(navigator, "clipboard", {
                configurable: true,
                value: { writeText: mainWriteReject }
            });
            vi.stubGlobal("activeWindow", {
                navigator: {
                    clipboard: { writeText: popoutWriteResolve }
                }
            });

            await clickCopyAndFlush();
            expect(popoutWriteResolve).toHaveBeenCalledTimes(1);
            expect(mainWriteReject).not.toHaveBeenCalled();
            expect(notifySpy).toHaveBeenCalledWith(
                "Sync summary copied to clipboard."
            );

            // 2. Falls back to navigator.clipboard when activeWindow lacks clipboard
            notifySpy.mockClear();
            warnSpy.mockClear();
            const mainWriteResolve = vi.fn().mockResolvedValue(undefined);
            Object.defineProperty(navigator, "clipboard", {
                configurable: true,
                value: { writeText: mainWriteResolve }
            });
            vi.stubGlobal("activeWindow", { navigator: {} });

            await clickCopyAndFlush();
            expect(mainWriteResolve).toHaveBeenCalledTimes(1);
            expect(notifySpy).toHaveBeenCalledWith(
                "Sync summary copied to clipboard."
            );

            // 3. Falls back to distinct navigator.clipboard when activeWindow clipboard rejects
            notifySpy.mockClear();
            warnSpy.mockClear();
            mainWriteResolve.mockClear();
            const popoutWriteReject = vi
                .fn()
                .mockRejectedValue(new Error("popout clipboard blocked"));
            vi.stubGlobal("activeWindow", {
                navigator: {
                    clipboard: { writeText: popoutWriteReject }
                }
            });

            await clickCopyAndFlush();
            expect(popoutWriteReject).toHaveBeenCalledTimes(1);
            expect(mainWriteResolve).toHaveBeenCalledTimes(1);
            expect(warnSpy).toHaveBeenCalledTimes(1);
            expect(notifySpy).toHaveBeenCalledWith(
                "Sync summary copied to clipboard."
            );

            // 4. Same clipboard reference on activeWindow and navigator is not retried twice
            notifySpy.mockClear();
            warnSpy.mockClear();
            const sharedWriteReject = vi
                .fn()
                .mockRejectedValue(new Error("shared clipboard failure"));
            const sharedClipboard = { writeText: sharedWriteReject };
            Object.defineProperty(navigator, "clipboard", {
                configurable: true,
                value: sharedClipboard
            });
            vi.stubGlobal("activeWindow", {
                navigator: { clipboard: sharedClipboard }
            });

            await clickCopyAndFlush();
            expect(sharedWriteReject).toHaveBeenCalledTimes(1);
            expect(warnSpy).toHaveBeenCalledTimes(1);
            expect(notifySpy).toHaveBeenCalledWith(
                "Clipboard is unavailable on this device."
            );

            // 5. Notifies unavailable when both distinct clipboards reject
            notifySpy.mockClear();
            warnSpy.mockClear();
            const distinctMainReject = vi
                .fn()
                .mockRejectedValue(new Error("main rejected"));
            const distinctPopoutReject = vi
                .fn()
                .mockRejectedValue(new Error("popout rejected"));
            Object.defineProperty(navigator, "clipboard", {
                configurable: true,
                value: { writeText: distinctMainReject }
            });
            vi.stubGlobal("activeWindow", {
                navigator: {
                    clipboard: { writeText: distinctPopoutReject }
                }
            });

            await clickCopyAndFlush();
            expect(distinctPopoutReject).toHaveBeenCalledTimes(1);
            expect(distinctMainReject).toHaveBeenCalledTimes(1);
            expect(warnSpy).toHaveBeenCalledTimes(2);
            expect(notifySpy).toHaveBeenCalledWith(
                "Clipboard is unavailable on this device."
            );

            // 6. Throwing activeWindow.navigator getter falls back cleanly to navigator.clipboard
            notifySpy.mockClear();
            warnSpy.mockClear();
            const fallbackResolve = vi.fn().mockResolvedValue(undefined);
            Object.defineProperty(navigator, "clipboard", {
                configurable: true,
                value: { writeText: fallbackResolve }
            });
            vi.stubGlobal("activeWindow", {
                get navigator(): Navigator {
                    throw new Error("detached popout window");
                }
            });

            await clickCopyAndFlush();
            expect(fallbackResolve).toHaveBeenCalledTimes(1);
            expect(notifySpy).toHaveBeenCalledWith(
                "Sync summary copied to clipboard."
            );
        } finally {
            vi.unstubAllGlobals();
            Object.defineProperty(navigator, "clipboard", {
                configurable: true,
                value: origClipboard
            });
            await view.onClose();
        }
    });

    it("preserves auto-follow under filtered and searched run lists across non-matching runs while honoring manual selection and event inspection", async () => {
        const makeUploadRun = (
            id: string,
            path: string,
            finishedAt: number,
            withError: boolean = false
        ): SyncRunRecord =>
            createSampleRun({
                events: withError
                    ? [
                          {
                              isDirectory: false,
                              kind: "upload",
                              path,
                              size: 128
                          },
                          {
                              isDirectory: false,
                              kind: "error",
                              message: "HTTP 500",
                              path: "Notes/Error.md"
                          }
                      ]
                    : [
                          {
                              isDirectory: false,
                              kind: "upload",
                              path,
                              size: 128
                          }
                      ],
                finishedAt,
                id,
                status: withError ? "partial" : "success",
                summary: {
                    ...createEmptyRunSummary(),
                    bytesUploaded: 128,
                    errors: withError ? 1 : 0,
                    uploaded: 1
                }
            });
        const makeNoopRun = (id: string, finishedAt: number): SyncRunRecord =>
            createSampleRun({
                events: [],
                finishedAt,
                id,
                trigger: "auto"
            });

        const mockApp: App = {
            vault: {
                configDir: ".obsidian",
                getFiles: (): TFile[] => []
            },
            workspace: {
                openLinkText: vi.fn().mockResolvedValue(undefined)
            }
        } as unknown as App;

        // Direct backward-compatible and visible-list unit checks for shouldAutoFollowLatestRun
        const unitRun1: SyncRunRecord = makeUploadRun("u-1", "Notes/One.md", 1000);
        const unitRun2Noop: SyncRunRecord = makeNoopRun("u-2", 2000);
        const unitRun3: SyncRunRecord = makeUploadRun("u-3", "Notes/Three.md", 3000);
        expect(
            shouldAutoFollowLatestRun({
                activeEventFilter: "all",
                activeRunFilter: "changes",
                eventSearchQuery: "",
                isEventSearchFocused: false,
                lastLatestRunId: "u-1",
                queryLower: "",
                runs: [unitRun2Noop, unitRun1],
                selectedRunId: "u-1"
            })
        ).toBe(false);
        expect(
            shouldAutoFollowLatestRun({
                activeEventFilter: "all",
                activeRunFilter: "changes",
                eventSearchQuery: "",
                isEventSearchFocused: false,
                lastLatestRunId: "u-1",
                queryLower: "",
                runs: [unitRun3, unitRun2Noop, unitRun1],
                selectedRunId: "u-1"
            })
        ).toBe(true);
        expect(
            shouldAutoFollowLatestRun({
                activeEventFilter: "all",
                activeRunFilter: "changes",
                eventSearchQuery: "",
                filteredRuns: [unitRun3, unitRun1],
                isEventSearchFocused: false,
                lastLatestRunId: "u-2",
                lastLatestVisibleRunId: "u-1",
                queryLower: "",
                runs: [unitRun3, unitRun2Noop, unitRun1],
                selectedRunId: "u-1"
            })
        ).toBe(true);

        // Trigger 1: [run-1 (upload)] -> filter Changes -> no-op run-2 arrives -> upload run-3 arrives -> auto-follows run-3
        const t1Run1: SyncRunRecord = makeUploadRun(
            "t1-run-1",
            "Notes/T1First.md",
            1_760_000_010_000
        );
        const t1Run2Noop: SyncRunRecord = makeNoopRun(
            "t1-run-2",
            1_760_000_020_000
        );
        const t1Run3: SyncRunRecord = makeUploadRun(
            "t1-run-3",
            "Notes/T1Third.md",
            1_760_000_030_000
        );
        const t1Run4: SyncRunRecord = makeUploadRun(
            "t1-run-4",
            "Notes/T1Fourth.md",
            1_760_000_040_000
        );
        let t1Runs: SyncRunRecord[] = [t1Run1];
        const t1Plugin: VaultDavPlugin = {
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => t1Runs,
            isSyncing: false,
            loadSyncHistory: vi.fn(async (): Promise<SyncRunRecord[]> => t1Runs),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;

        const view1: SyncLogView = new SyncLogView(
            new MockWorkspaceLeaf(mockApp) as unknown as WorkspaceLeaf,
            t1Plugin
        );
        await view1.onOpen();
        const t1ChangesChip: HTMLButtonElement | undefined = Array.from(
            view1.contentEl.querySelectorAll<HTMLButtonElement>(
                ".vaultdav-log-history-section .vaultdav-log-chip"
            )
        ).find((btn: HTMLButtonElement) =>
            (btn.textContent ?? "").startsWith("Changes")
        );
        expect(t1ChangesChip).toBeDefined();
        t1ChangesChip?.click();

        t1Runs = [t1Run2Noop, t1Run1];
        view1.refresh();
        expect(view1.contentEl.textContent).toContain("Notes/T1First.md");

        t1Runs = [t1Run3, t1Run2Noop, t1Run1];
        view1.refresh();
        expect(view1.contentEl.textContent).toContain("Notes/T1Third.md");

        // Selecting an older matching run still disables auto-follow
        const t1RunButtons: HTMLButtonElement[] = Array.from(
            view1.contentEl.querySelectorAll<HTMLButtonElement>(
                ".vaultdav-log-run-item"
            )
        );
        expect(t1RunButtons).toHaveLength(2);
        t1RunButtons[1]?.click();
        expect(view1.contentEl.textContent).toContain("Notes/T1First.md");

        t1Runs = [t1Run4, t1Run3, t1Run2Noop, t1Run1];
        view1.refresh();
        expect(view1.contentEl.textContent).toContain("Notes/T1First.md");
        await view1.onClose();

        // Trigger 2: [run-2 (noop), run-1 (upload)] -> filter Changes (selects run-1) -> run-3 (upload) arrives -> auto-follows run-3
        const t2Run1: SyncRunRecord = makeUploadRun(
            "t2-run-1",
            "Notes/T2First.md",
            1_760_000_010_000,
            true
        );
        const t2Run2Noop: SyncRunRecord = makeNoopRun(
            "t2-run-2",
            1_760_000_020_000
        );
        const t2Run3: SyncRunRecord = makeUploadRun(
            "t2-run-3",
            "Notes/T2Third.md",
            1_760_000_030_000,
            true
        );
        const t2Run4: SyncRunRecord = makeUploadRun(
            "t2-run-4",
            "Notes/T2Fourth.md",
            1_760_000_040_000
        );
        let t2Runs: SyncRunRecord[] = [t2Run2Noop, t2Run1];
        const t2Plugin: VaultDavPlugin = {
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => t2Runs,
            isSyncing: false,
            loadSyncHistory: vi.fn(async (): Promise<SyncRunRecord[]> => t2Runs),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;

        const view2: SyncLogView = new SyncLogView(
            new MockWorkspaceLeaf(mockApp) as unknown as WorkspaceLeaf,
            t2Plugin
        );
        await view2.onOpen();
        const t2ChangesChip: HTMLButtonElement | undefined = Array.from(
            view2.contentEl.querySelectorAll<HTMLButtonElement>(
                ".vaultdav-log-history-section .vaultdav-log-chip"
            )
        ).find((btn: HTMLButtonElement) =>
            (btn.textContent ?? "").startsWith("Changes")
        );
        expect(t2ChangesChip).toBeDefined();
        t2ChangesChip?.click();
        expect(view2.contentEl.textContent).toContain("Notes/T2First.md");

        t2Runs = [t2Run3, t2Run2Noop, t2Run1];
        view2.refresh();
        expect(view2.contentEl.textContent).toContain("Notes/T2Third.md");

        // Event inspection still blocks auto-follow under active run filter
        const uploadsEventChip: HTMLButtonElement | undefined = Array.from(
            view2.contentEl.querySelectorAll<HTMLButtonElement>(
                ".vaultdav-log-details-section .vaultdav-log-chip"
            )
        ).find((btn: HTMLButtonElement) =>
            (btn.textContent ?? "").startsWith("Uploads")
        );
        expect(uploadsEventChip).toBeDefined();
        uploadsEventChip?.click();

        t2Runs = [t2Run4, t2Run3, t2Run2Noop, t2Run1];
        view2.refresh();
        expect(view2.contentEl.textContent).toContain("Notes/T2Third.md");
        expect(view2.contentEl.textContent).not.toContain("Notes/T2Fourth.md");

        // Trigger 3: Run search filter auto-follows matching runs across non-matching runs
        const searchRun1: SyncRunRecord = makeUploadRun(
            "s-run-1",
            "Projects/AlphaFirst.md",
            1_760_000_050_000
        );
        const searchRun2: SyncRunRecord = makeUploadRun(
            "s-run-2",
            "Projects/BetaOther.md",
            1_760_000_060_000
        );
        const searchRun3: SyncRunRecord = makeUploadRun(
            "s-run-3",
            "Projects/GammaOther.md",
            1_760_000_070_000
        );
        const searchRun4: SyncRunRecord = makeUploadRun(
            "s-run-4",
            "Projects/AlphaLatest.md",
            1_760_000_080_000
        );
        t2Runs = [searchRun2, searchRun1];
        view2.refresh();
        const runSearchInput: HTMLInputElement | null = view2.contentEl.querySelector(
            ".vaultdav-log-run-search-input"
        );
        expect(runSearchInput).not.toBeNull();
        if (runSearchInput !== null) {
            runSearchInput.value = "Alpha";
            runSearchInput.dispatchEvent(new Event("input"));
        }
        expect(view2.contentEl.textContent).toContain("Projects/AlphaFirst.md");

        t2Runs = [searchRun3, searchRun2, searchRun1];
        view2.refresh();
        expect(view2.contentEl.textContent).toContain("Projects/AlphaFirst.md");

        t2Runs = [searchRun4, searchRun3, searchRun2, searchRun1];
        view2.refresh();
        expect(view2.contentEl.textContent).toContain("Projects/AlphaLatest.md");

        await view2.onClose();
    });

    it("disables Synchronize now, Preview, and Compare and resolve during local sync index reset and re-enables them afterward", async () => {
        const sampleRun: SyncRunRecord = createSampleRun({ id: "run-reset-lock" });
        const conflictFiles: TFile[] = [
            createMockTFile("Notes/Locked.md", 1000, 100),
            createMockTFile(
                "Notes/Locked.conflict-20261224-120000.md",
                2000,
                120
            )
        ];
        const mockApp: App = {
            vault: {
                configDir: ".obsidian",
                getAbstractFileByPath: (): TFile | null => null,
                getFiles: (): TFile[] => conflictFiles
            },
            workspace: {
                openLinkText: vi.fn().mockResolvedValue(undefined)
            }
        } as unknown as App;

        let resetting: boolean = false;
        const mockPlugin: VaultDavPlugin = {
            clearSyncHistory: vi.fn().mockResolvedValue(undefined),
            getSyncHistoryRuns: (): SyncRunRecord[] => [sampleRun],
            isAutoSyncPausedState: (): boolean => false,
            isCancellingSync: (): boolean => false,
            isPreviewingSyncState: (): boolean => false,
            isResettingSyncIndexState: (): boolean => resetting,
            isResolvingConflictState: (): boolean => false,
            isSyncing: false,
            loadSyncHistory: vi.fn().mockResolvedValue([sampleRun]),
            previewSync: vi.fn().mockResolvedValue(null),
            resolveActiveConflict: vi.fn().mockResolvedValue(true),
            setAutoSyncPaused: vi.fn(),
            triggerSync: vi.fn().mockResolvedValue(null)
        } as unknown as VaultDavPlugin;

        const view: SyncLogView = new SyncLogView(
            new MockWorkspaceLeaf(mockApp) as unknown as WorkspaceLeaf,
            mockPlugin
        );
        await view.onOpen();

        const getActionButtons = (): {
            previewBtn: HTMLButtonElement | undefined;
            resolveBtn: HTMLButtonElement | undefined;
            syncBtn: HTMLButtonElement | undefined;
        } => {
            const buttons: HTMLButtonElement[] = Array.from(
                view.contentEl.querySelectorAll<HTMLButtonElement>("button")
            );
            return {
                previewBtn: buttons.find(
                    (btn: HTMLButtonElement) => btn.textContent === "Preview"
                ),
                resolveBtn: buttons.find(
                    (btn: HTMLButtonElement) =>
                        btn.textContent === "Compare and resolve"
                ),
                syncBtn: buttons.find(
                    (btn: HTMLButtonElement) =>
                        btn.textContent === "Synchronize now"
                )
            };
        };

        const initialBtns = getActionButtons();
        expect(initialBtns.syncBtn?.disabled).toBe(false);
        expect(initialBtns.previewBtn?.disabled).toBe(false);
        expect(initialBtns.resolveBtn?.disabled).toBe(false);

        const searchBefore: HTMLInputElement | null = view.contentEl.querySelector(
            ".vaultdav-log-run-search-input"
        );
        resetting = true;
        view.refreshSyncStatus();
        expect(
            view.contentEl.querySelector(".vaultdav-log-run-search-input")
        ).toBe(searchBefore);
        expect(initialBtns.syncBtn?.disabled).toBe(true);
        expect(initialBtns.previewBtn?.disabled).toBe(true);
        expect(initialBtns.resolveBtn?.disabled).toBe(true);

        // Full re-render while resetting also keeps buttons disabled
        view.refresh();
        const renderedResetBtns = getActionButtons();
        expect(renderedResetBtns.syncBtn?.disabled).toBe(true);
        expect(renderedResetBtns.previewBtn?.disabled).toBe(true);
        expect(renderedResetBtns.resolveBtn?.disabled).toBe(true);

        // Completing reset re-enables buttons in place
        resetting = false;
        view.refreshSyncStatus();
        expect(renderedResetBtns.syncBtn?.disabled).toBe(false);
        expect(renderedResetBtns.previewBtn?.disabled).toBe(false);
        expect(renderedResetBtns.resolveBtn?.disabled).toBe(false);

        await view.onClose();
    });

    it("guards null app.workspace safely in SyncLogWorkspaceController", async () => {
        const controller: SyncLogWorkspaceController =
            new SyncLogWorkspaceController({
                app: { workspace: null } as unknown as App,
                getLifecycleVersion: (): number => 1,
                isUnloaded: (): boolean => false
            });

        expect((): void => {
            controller.refreshSyncLogViews();
            controller.refreshSyncLogViews(true);
            controller.resetSyncLogViewsAfterClear();
        }).not.toThrow();
        await expect(controller.openSyncLogView()).resolves.toBeUndefined();
    });
});
