import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { log } from "../src/log";
import {
    LOCAL_MUTATION_SUPPRESSION_MS,
    MAX_IGNORED_MUTATION_PATHS,
    MAX_PENDING_WATCHER_EVENTS,
    VaultWatcher
} from "../src/sync/watcher";
import type {
    CompiledIgnoreRule,
    ConfigSyncOptions,
    QueuedVaultEvent
} from "../src/types";
import { util } from "../src/utilities";

describe("VaultWatcher event coalescing, suppression, and debounce", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it("coalesces create, modify, delete, and rename sequences deterministically", () => {
        const flushedBatches: QueuedVaultEvent[][] = [];
        const watcher: VaultWatcher = new VaultWatcher({
            configDir: ".obsidian",
            debounceSeconds: 5,
            isSyncing: (): boolean => false,
            onFlush: (events: QueuedVaultEvent[]): void => {
                flushedBatches.push(events);
            }
        });

        const t0: number = 1_700_000_000_000;

        // 1. create + modify -> create
        watcher.enqueueEvent("create", "Notes/new.md", false, undefined, t0);
        watcher.enqueueEvent("modify", "Notes/new.md", false, undefined, t0 + 100);
        // 2. create + delete -> net no-op
        watcher.enqueueEvent("create", "Notes/temp.md", false, undefined, t0);
        watcher.enqueueEvent("delete", "Notes/temp.md", false, undefined, t0 + 50);
        // 3. delete + create -> modify (atomic save)
        watcher.enqueueEvent("delete", "Notes/atomic.md", false, undefined, t0);
        watcher.enqueueEvent("create", "Notes/atomic.md", false, undefined, t0 + 20);
        // 4. modify + delete -> delete
        watcher.enqueueEvent("modify", "Notes/gone.md", false, undefined, t0);
        watcher.enqueueEvent("delete", "Notes/gone.md", false, undefined, t0 + 20);
        // 5. rename + modify -> rename with hasLocalModification: true
        watcher.enqueueEvent("rename", "Notes/renamed.md", false, "Notes/orig.md", t0);
        watcher.enqueueEvent("modify", "Notes/renamed.md", false, undefined, t0 + 30);
        // 6. rename(A -> B) + delete(B) -> delete(A)
        watcher.enqueueEvent("rename", "Notes/b.md", false, "Notes/a.md", t0);
        watcher.enqueueEvent("delete", "Notes/b.md", false, undefined, t0 + 40);
        // 7. create(A) + rename(A -> B) + delete(B) -> net no-op
        watcher.enqueueEvent("create", "Notes/ephemeral-a.md", false, undefined, t0);
        watcher.enqueueEvent(
            "rename",
            "Notes/ephemeral-b.md",
            false,
            "Notes/ephemeral-a.md",
            t0 + 10
        );
        watcher.enqueueEvent(
            "delete",
            "Notes/ephemeral-b.md",
            false,
            undefined,
            t0 + 20
        );
        // 8. Chained rename A -> B -> C collapses to A -> C
        watcher.enqueueEvent("rename", "Notes/chain-b.md", false, "Notes/chain-a.md", t0);
        watcher.enqueueEvent(
            "rename",
            "Notes/chain-c.md",
            false,
            "Notes/chain-b.md",
            t0 + 10
        );
        // 9. Round-trip rename A -> B -> A without modification cancels out
        watcher.enqueueEvent("rename", "Notes/rt-b.md", false, "Notes/rt-a.md", t0);
        watcher.enqueueEvent("rename", "Notes/rt-a.md", false, "Notes/rt-b.md", t0 + 10);
        // 10. Round-trip rename A -> B -> A WITH modification becomes modify(A)
        watcher.enqueueEvent("rename", "Notes/rtm-b.md", false, "Notes/rtm-a.md", t0);
        watcher.enqueueEvent("modify", "Notes/rtm-b.md", false, undefined, t0 + 10);
        watcher.enqueueEvent("rename", "Notes/rtm-a.md", false, "Notes/rtm-b.md", t0 + 20);
        // 11. Case-only rename note.md -> Note.md
        watcher.enqueueEvent("rename", "Notes/Note.md", false, "Notes/note.md", t0);
        // 12. Case-only rename after create stays create with updated casing
        watcher.enqueueEvent("create", "Notes/case-new.md", false, undefined, t0);
        watcher.enqueueEvent(
            "rename",
            "Notes/Case-New.md",
            false,
            "Notes/case-new.md",
            t0 + 10
        );
        // 13. Case-only rename after modify preserves hasLocalModification
        watcher.enqueueEvent("modify", "Notes/case-mod.md", false, undefined, t0);
        watcher.enqueueEvent(
            "rename",
            "Notes/Case-Mod.md",
            false,
            "Notes/case-mod.md",
            t0 + 10
        );
        // 14. Overwriting a pending rename target rename(Z -> Target) then rename(X -> Target) emits delete(Z)
        watcher.enqueueEvent("rename", "Notes/target.md", false, "Notes/z.md", t0);
        watcher.enqueueEvent("rename", "Notes/target.md", false, "Notes/x.md", t0 + 10);
        // 15. Directory modify is ignored
        watcher.enqueueEvent("modify", "FolderOnly", true, undefined, t0);

        expect(watcher.getPendingCount()).toBe(12);
        vi.advanceTimersByTime(4999);
        expect(flushedBatches).toHaveLength(0);

        vi.advanceTimersByTime(1);
        expect(flushedBatches).toHaveLength(1);
        expect(watcher.getPendingCount()).toBe(0);

        const byLowerPath: Map<string, QueuedVaultEvent> = new Map<
            string,
            QueuedVaultEvent
        >(
            (flushedBatches[0] ?? []).map((event: QueuedVaultEvent) => [
                event.path.toLowerCase(),
                event
            ])
        );

        expect(byLowerPath.get("notes/new.md")).toMatchObject({
            isDirectory: false,
            path: "Notes/new.md",
            type: "create"
        });
        expect(byLowerPath.has("notes/temp.md")).toBe(false);
        expect(byLowerPath.get("notes/atomic.md")).toMatchObject({
            isDirectory: false,
            path: "Notes/atomic.md",
            type: "modify"
        });
        expect(byLowerPath.get("notes/gone.md")).toMatchObject({
            isDirectory: false,
            path: "Notes/gone.md",
            type: "delete"
        });
        expect(byLowerPath.get("notes/renamed.md")).toMatchObject({
            hasLocalModification: true,
            isDirectory: false,
            oldPath: "Notes/orig.md",
            path: "Notes/renamed.md",
            type: "rename"
        });
        expect(byLowerPath.has("notes/b.md")).toBe(false);
        expect(byLowerPath.get("notes/a.md")).toMatchObject({
            isDirectory: false,
            path: "Notes/a.md",
            type: "delete"
        });
        expect(byLowerPath.has("notes/ephemeral-a.md")).toBe(false);
        expect(byLowerPath.has("notes/ephemeral-b.md")).toBe(false);
        expect(byLowerPath.get("notes/chain-c.md")).toMatchObject({
            isDirectory: false,
            oldPath: "Notes/chain-a.md",
            path: "Notes/chain-c.md",
            type: "rename"
        });
        expect(byLowerPath.has("notes/rt-a.md")).toBe(false);
        expect(byLowerPath.has("notes/rt-b.md")).toBe(false);
        expect(byLowerPath.get("notes/rtm-a.md")).toMatchObject({
            isDirectory: false,
            path: "Notes/rtm-a.md",
            type: "modify"
        });
        expect(byLowerPath.get("notes/note.md")).toMatchObject({
            isDirectory: false,
            oldPath: "Notes/note.md",
            path: "Notes/Note.md",
            type: "rename"
        });
        expect(byLowerPath.get("notes/case-new.md")).toMatchObject({
            isDirectory: false,
            path: "Notes/Case-New.md",
            type: "create"
        });
        expect(byLowerPath.get("notes/case-mod.md")).toMatchObject({
            hasLocalModification: true,
            isDirectory: false,
            oldPath: "Notes/case-mod.md",
            path: "Notes/Case-Mod.md",
            type: "rename"
        });
        expect(byLowerPath.get("notes/z.md")).toMatchObject({
            isDirectory: false,
            path: "Notes/z.md",
            type: "delete"
        });
        expect(byLowerPath.get("notes/target.md")).toMatchObject({
            isDirectory: false,
            oldPath: "Notes/x.md",
            path: "Notes/target.md",
            type: "rename"
        });
        expect(byLowerPath.has("folderonly")).toBe(false);
    });

    it("cancels active timer when coalescing leaves queue empty and handles case-only round-trip and boundary-crossing renames", () => {
        const onFlush = vi.fn();
        const watcher: VaultWatcher = new VaultWatcher({
            configDir: "custom-config",
            debounceSeconds: 2,
            isSyncing: (): boolean => false,
            onFlush
        });

        const t0: number = 1_700_000_000_000;
        // create + delete empties queue and cancels pending timer
        watcher.enqueueEvent("create", "scratch.md", false, undefined, t0);
        watcher.enqueueEvent("delete", "scratch.md", false, undefined, t0 + 10);
        expect(watcher.getPendingCount()).toBe(0);
        vi.advanceTimersByTime(5000);
        expect(onFlush).not.toHaveBeenCalled();

        // Case-only round-trip note.md -> Note.md -> note.md cancels out
        watcher.enqueueEvent("rename", "Note.md", false, "note.md", t0);
        watcher.enqueueEvent("rename", "note.md", false, "Note.md", t0 + 10);
        expect(watcher.getPendingCount()).toBe(0);

        // Excluded -> included rename translates to create
        watcher.enqueueEvent("rename", "Notes/restored.md", false, ".trash/restored.md", t0);
        // Included -> excluded rename translates to delete
        watcher.enqueueEvent(
            "rename",
            "custom-config/plugins/vaultdav/moved.md",
            false,
            "Notes/trashed.md",
            t0
        );
        // Both excluded or identical paths are discarded
        watcher.enqueueEvent("rename", ".git/b", false, ".git/a", t0);
        watcher.enqueueEvent("rename", "Notes/same.md", false, "Notes/same.md", t0);
        // create(A) + rename(A -> B) coalesces with delete(B) into modify(B)
        watcher.enqueueEvent("delete", "Notes/replaced.md", false, undefined, t0);
        watcher.enqueueEvent("create", "Notes/staging.md", false, undefined, t0 + 5);
        watcher.enqueueEvent(
            "rename",
            "Notes/replaced.md",
            false,
            "Notes/staging.md",
            t0 + 10
        );

        vi.advanceTimersByTime(2000);
        expect(onFlush).toHaveBeenCalledTimes(1);
        const events: QueuedVaultEvent[] = onFlush.mock.calls[0]?.[0] ?? [];
        expect(events).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ path: "Notes/restored.md", type: "create" }),
                expect.objectContaining({ path: "Notes/trashed.md", type: "delete" }),
                expect.objectContaining({ path: "Notes/replaced.md", type: "modify" })
            ])
        );
        expect(events).toHaveLength(3);
    });

    it("excludes dot-files, traversal paths, ignored system files, and custom non-dot Vault#configDir", () => {
        const onFlush = vi.fn();
        const watcher: VaultWatcher = new VaultWatcher({
            configDir: "custom-config",
            debounceSeconds: 1,
            isSyncing: (): boolean => false,
            onFlush
        });

        const excludedPaths: string[] = [
            ".obsidian/workspace.json",
            ".git/HEAD",
            ".trash/old.md",
            "custom-config/plugins/vaultdav/sync-state.json",
            "CUSTOM-CONFIG/app.json",
            "node_modules/pkg/index.js",
            "Notes/Thumbs.db",
            "desktop.ini",
            "../outside.md",
            ""
        ];
        for (const path of excludedPaths) {
            watcher.enqueueEvent("modify", path, false, undefined, 1_700_000_000_000);
        }

        expect(watcher.getPendingCount()).toBe(0);
        vi.advanceTimersByTime(5000);
        expect(onFlush).not.toHaveBeenCalled();
    });

    it("suppresses events during isSyncing and local mutation TTL while enforcing MAX_IGNORED_MUTATION_PATHS", () => {
        let syncing: boolean = true;
        const onFlush = vi.fn();
        const watcher: VaultWatcher = new VaultWatcher({
            configDir: ".obsidian",
            debounceSeconds: 1,
            isSyncing: (): boolean => syncing,
            onFlush
        });

        const t0: number = 1_700_000_000_000;
        // Ignored while syncing
        watcher.enqueueEvent("modify", "Notes/during-sync.md", false, undefined, t0);
        expect(watcher.getPendingCount()).toBe(0);

        syncing = false;
        // Suppress local mutation: create + modify within TTL are both ignored (entry not deleted early)
        watcher.suppressLocalMutation("Notes/downloaded.md", t0);
        watcher.enqueueEvent("create", "Notes/downloaded.md", false, undefined, t0 + 100);
        watcher.enqueueEvent(
            "modify",
            "notes/DOWNLOADED.md",
            false,
            undefined,
            t0 + LOCAL_MUTATION_SUPPRESSION_MS
        );
        expect(watcher.getPendingCount()).toBe(0);

        // Rename is ignored only when BOTH oldPath and newPath are suppressed
        watcher.suppressLocalMutation("Notes/pair-a.md", t0);
        watcher.suppressLocalMutation("Notes/pair-b.md", t0);
        watcher.enqueueEvent(
            "rename",
            "Notes/pair-b.md",
            false,
            "Notes/pair-a.md",
            t0 + 500
        );
        expect(watcher.getPendingCount()).toBe(0);

        watcher.enqueueEvent(
            "rename",
            "Notes/unsuppressed.md",
            false,
            "Notes/pair-a.md",
            t0 + 500
        );
        expect(watcher.getPendingCount()).toBe(1);

        // After TTL expires, events are accepted again
        watcher.enqueueEvent(
            "modify",
            "Notes/downloaded.md",
            false,
            undefined,
            t0 + LOCAL_MUTATION_SUPPRESSION_MS + 1
        );
        expect(watcher.getPendingCount()).toBe(2);

        // Evicts oldest suppression entry when MAX_IGNORED_MUTATION_PATHS is exceeded
        const t1: number = t0 + 10_000;
        watcher.suppressLocalMutation("Notes/oldest.md", t1);
        for (let i: number = 0; i < MAX_IGNORED_MUTATION_PATHS; i += 1) {
            watcher.suppressLocalMutation(`Notes/suppressed-${i}.md`, t1);
        }
        // Oldest entry was evicted so an event for it is accepted
        watcher.enqueueEvent("modify", "Notes/oldest.md", false, undefined, t1 + 10);
        expect(watcher.getPendingCount()).toBe(3);
        // Latest entry is still suppressed
        watcher.enqueueEvent(
            "modify",
            `Notes/suppressed-${MAX_IGNORED_MUTATION_PATHS - 1}.md`,
            false,
            undefined,
            t1 + 10
        );
        expect(watcher.getPendingCount()).toBe(3);

        // Non-finite timestamps are clamped safely to Date.now()
        watcher.suppressLocalMutation("Notes/nan-ts.md", Number.NaN);
        watcher.enqueueEvent("modify", "Notes/nan-ts.md", false, undefined, Number.NaN);
        expect(watcher.getPendingCount()).toBe(3);
    });

    it("re-arms debounce timer without dropping queued events when flush fires during active sync", () => {
        let syncing: boolean = false;
        const onFlush = vi.fn();
        const watcher: VaultWatcher = new VaultWatcher({
            configDir: ".obsidian",
            debounceSeconds: 2,
            isSyncing: (): boolean => syncing,
            onFlush
        });

        watcher.enqueueEvent("modify", "Notes/pending.md", false, undefined, 1_700_000_000_000);
        expect(watcher.getPendingCount()).toBe(1);

        // Sync begins before debounce timer fires
        syncing = true;
        vi.advanceTimersByTime(2000);
        expect(onFlush).not.toHaveBeenCalled();
        expect(watcher.getPendingCount()).toBe(1);

        // Sync finishes before re-armed timer fires
        syncing = false;
        vi.advanceTimersByTime(2000);
        expect(onFlush).toHaveBeenCalledTimes(1);
        expect(onFlush.mock.calls[0]?.[0]).toEqual([
            expect.objectContaining({ path: "Notes/pending.md", type: "modify" })
        ]);
        expect(watcher.getPendingCount()).toBe(0);
    });

    it("triggers onOverflow instead of onFlush when distinct paths exceed MAX_PENDING_WATCHER_EVENTS", () => {
        const onFlush = vi.fn();
        const onOverflow = vi.fn();
        let syncing: boolean = false;
        const watcher: VaultWatcher = new VaultWatcher({
            configDir: ".obsidian",
            debounceSeconds: 3,
            isSyncing: (): boolean => syncing,
            onFlush,
            onOverflow
        });

        const t0: number = 1_700_000_000_000;
        for (let i: number = 0; i < MAX_PENDING_WATCHER_EVENTS; i += 1) {
            watcher.enqueueEvent("modify", `Notes/file-${i}.md`, false, undefined, t0 + i);
        }
        expect(watcher.getPendingCount()).toBe(MAX_PENDING_WATCHER_EVENTS);

        // 101st distinct path triggers overflow mode and clears pendingEvents
        watcher.enqueueEvent("modify", "Notes/overflow-trigger.md", false, undefined, t0 + 500);
        expect(watcher.getPendingCount()).toBe(0);

        // Overflow flag survives busy re-arm
        syncing = true;
        vi.advanceTimersByTime(3000);
        expect(onOverflow).not.toHaveBeenCalled();
        expect(onFlush).not.toHaveBeenCalled();

        syncing = false;
        vi.advanceTimersByTime(3000);
        expect(onOverflow).toHaveBeenCalledTimes(1);
        expect(onFlush).not.toHaveBeenCalled();

        // Subsequent events resume normal targeted batching
        watcher.enqueueEvent("modify", "Notes/after-overflow.md", false, undefined, t0 + 10_000);
        vi.advanceTimersByTime(3000);
        expect(onFlush).toHaveBeenCalledTimes(1);
        expect(onOverflow).toHaveBeenCalledTimes(1);
    });

    it("clamps debounceSeconds, re-arms active timer on setDebounceSeconds, and cleans up completely on dispose", () => {
        const onFlush = vi.fn();
        const watcher: VaultWatcher = new VaultWatcher({
            configDir: ".obsidian",
            debounceSeconds: Number.NaN,
            isSyncing: (): boolean => false,
            onFlush
        });

        expect(watcher.isActive()).toBe(true);
        // NaN defaults to 5s
        watcher.enqueueEvent("modify", "Notes/a.md", false, undefined, 1_700_000_000_000);
        vi.advanceTimersByTime(4000);
        expect(onFlush).not.toHaveBeenCalled();

        // Lowering debounce to 1s re-arms active timer
        watcher.setDebounceSeconds(1.9);
        vi.advanceTimersByTime(999);
        expect(onFlush).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(onFlush).toHaveBeenCalledTimes(1);

        // Upper clamping to 300s
        watcher.setDebounceSeconds(999);
        watcher.enqueueEvent("modify", "Notes/b.md", false, undefined, 1_700_000_010_000);
        vi.advanceTimersByTime(299_999);
        expect(onFlush).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(1);
        expect(onFlush).toHaveBeenCalledTimes(2);

        // dispose cancels timers, empties queue, and rejects further events
        watcher.enqueueEvent("modify", "Notes/c.md", false, undefined, 1_700_000_020_000);
        expect(watcher.getPendingCount()).toBe(1);
        watcher.dispose();
        expect(watcher.isActive()).toBe(false);
        expect(watcher.getPendingCount()).toBe(0);

        watcher.enqueueEvent("modify", "Notes/d.md", false, undefined, 1_700_000_020_100);
        expect(watcher.getPendingCount()).toBe(0);
        vi.advanceTimersByTime(500_000);
        expect(onFlush).toHaveBeenCalledTimes(2);
    });

    it("evicts overwritten rename sources on round-trip rename, handles rename+create and case-only modified round-trip, and catches async callback rejections", async () => {
        const flushedBatches: QueuedVaultEvent[][] = [];
        const watcher: VaultWatcher = new VaultWatcher({
            configDir: ".obsidian",
            debounceSeconds: 1,
            isSyncing: (): boolean => false,
            onFlush: (events: QueuedVaultEvent[]): void => {
                flushedBatches.push(events);
            }
        });
        const t0: number = 1_700_000_000_000;

        // Round-trip overwrite: rename(A -> B), rename(Z -> A), rename(B -> A) must delete Z
        watcher.enqueueEvent("rename", "Notes/b.md", false, "Notes/a.md", t0);
        watcher.enqueueEvent("rename", "Notes/a.md", false, "Notes/z.md", t0 + 10);
        watcher.enqueueEvent("rename", "Notes/a.md", false, "Notes/b.md", t0 + 20);

        // Round-trip overwrite WITH local modification on B must keep modify(A) AND delete(Z2)
        watcher.enqueueEvent("rename", "Notes/b2.md", false, "Notes/a2.md", t0);
        watcher.enqueueEvent("modify", "Notes/b2.md", false, undefined, t0 + 5);
        watcher.enqueueEvent("rename", "Notes/a2.md", false, "Notes/z2.md", t0 + 10);
        watcher.enqueueEvent("rename", "Notes/a2.md", false, "Notes/b2.md", t0 + 20);

        // rename + create marks hasLocalModification: true
        watcher.enqueueEvent("rename", "Notes/rc-new.md", false, "Notes/rc-old.md", t0);
        watcher.enqueueEvent("create", "Notes/rc-new.md", false, undefined, t0 + 10);

        // Case-only round-trip WITH modification becomes modify(original)
        watcher.enqueueEvent("rename", "Notes/CaseRT.md", false, "Notes/casert.md", t0);
        watcher.enqueueEvent("modify", "Notes/CaseRT.md", false, undefined, t0 + 5);
        watcher.enqueueEvent("rename", "Notes/casert.md", false, "Notes/CaseRT.md", t0 + 10);

        vi.advanceTimersByTime(1000);
        expect(flushedBatches).toHaveLength(1);
        const byLower: Map<string, QueuedVaultEvent> = new Map<string, QueuedVaultEvent>(
            (flushedBatches[0] ?? []).map((evt: QueuedVaultEvent) => [
                evt.path.toLowerCase(),
                evt
            ])
        );
        expect(byLower.has("notes/a.md")).toBe(false);
        expect(byLower.get("notes/z.md")).toMatchObject({
            isDirectory: false,
            path: "Notes/z.md",
            type: "delete"
        });
        expect(byLower.get("notes/a2.md")).toMatchObject({
            isDirectory: false,
            path: "Notes/a2.md",
            type: "modify"
        });
        expect(byLower.get("notes/z2.md")).toMatchObject({
            isDirectory: false,
            path: "Notes/z2.md",
            type: "delete"
        });
        expect(byLower.get("notes/rc-new.md")).toMatchObject({
            hasLocalModification: true,
            isDirectory: false,
            oldPath: "Notes/rc-old.md",
            path: "Notes/rc-new.md",
            type: "rename"
        });
        expect(byLower.get("notes/casert.md")).toMatchObject({
            isDirectory: false,
            path: "Notes/casert.md",
            type: "modify"
        });

        // Async onFlush and onOverflow rejections are caught and logged without unhandled rejections
        const errorSpy = vi.spyOn(log, "error").mockImplementation((): void => undefined);
        const rejectingWatcher: VaultWatcher = new VaultWatcher({
            configDir: ".obsidian",
            debounceSeconds: 1,
            isSyncing: (): boolean => false,
            onFlush: async (): Promise<void> => {
                throw new Error("flush-boom");
            },
            onOverflow: async (): Promise<void> => {
                throw new Error("overflow-boom");
            }
        });
        rejectingWatcher.enqueueEvent("modify", "Notes/err.md", false, undefined, t0);
        await vi.advanceTimersByTimeAsync(1000);
        expect(errorSpy).toHaveBeenCalledTimes(1);

        for (let i: number = 0; i <= MAX_PENDING_WATCHER_EVENTS; i += 1) {
            rejectingWatcher.enqueueEvent("modify", `Notes/ov-${i}.md`, false, undefined, t0 + i);
        }
        await vi.advanceTimersByTimeAsync(1000);
        expect(errorSpy).toHaveBeenCalledTimes(2);
    });

    it("enforces customIgnoreMatchers on events, boundary-crossing renames, and prevents overflow on ignored bursts", () => {
        const flushedBatches: QueuedVaultEvent[][] = [];
        const onOverflow = vi.fn();
        const matchers: ReadonlyArray<CompiledIgnoreRule> =
            util.compileIgnorePatterns(["Assets/**\n*.pdf"]);
        const watcher: VaultWatcher = new VaultWatcher({
            configDir: ".obsidian",
            customIgnoreMatchers: matchers,
            debounceSeconds: 2,
            isSyncing: (): boolean => false,
            onFlush: (events: QueuedVaultEvent[]): void => {
                flushedBatches.push(events);
            },
            onOverflow
        });

        const t0: number = 1_700_000_000_000;
        // Ignored burst exceeding MAX_PENDING_WATCHER_EVENTS must not queue or trigger overflow
        for (let i: number = 0; i < MAX_PENDING_WATCHER_EVENTS + 50; i += 1) {
            watcher.enqueueEvent("create", `Assets/img-${i}.png`, false, undefined, t0 + i);
            watcher.enqueueEvent("modify", `Docs/report-${i}.pdf`, false, undefined, t0 + i);
        }
        expect(watcher.getPendingCount()).toBe(0);
        vi.advanceTimersByTime(5000);
        expect(flushedBatches).toHaveLength(0);
        expect(onOverflow).not.toHaveBeenCalled();

        // Ignored suppressLocalMutation calls do not interfere with active paths
        watcher.suppressLocalMutation("Assets/ignored.png", t0);

        // Boundary-crossing renames
        // 1. Both ignored -> dropped
        watcher.enqueueEvent("rename", "Assets/b.png", false, "Assets/a.png", t0);
        // 2. Ignored -> synced -> create
        watcher.enqueueEvent("rename", "Notes/imported.png", false, "Assets/imported.png", t0);
        // 3. Synced -> ignored -> delete
        watcher.enqueueEvent("rename", "Assets/archived.md", false, "Notes/archived.md", t0);
        // 4. Synced -> *.pdf -> delete
        watcher.enqueueEvent("rename", "Notes/book.pdf", false, "Notes/book.md", t0);

        expect(watcher.getPendingCount()).toBe(3);
        vi.advanceTimersByTime(2000);
        expect(flushedBatches).toHaveLength(1);
        expect(flushedBatches[0]).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ path: "Notes/imported.png", type: "create" }),
                expect.objectContaining({ path: "Notes/archived.md", type: "delete" }),
                expect.objectContaining({ path: "Notes/book.md", type: "delete" })
            ])
        );
        expect(flushedBatches[0]).toHaveLength(3);
    });

    it("rebuilds pendingEvents safely on setCustomIgnoreMatchers(), handles create collision -> modify, cancels emptied timers, and preserves overflow state", () => {
        const flushedBatches: QueuedVaultEvent[][] = [];
        const onOverflow = vi.fn();
        const watcher: VaultWatcher = new VaultWatcher({
            configDir: ".obsidian",
            debounceSeconds: 2,
            isSyncing: (): boolean => false,
            onFlush: (events: QueuedVaultEvent[]): void => {
                flushedBatches.push(events);
            },
            onOverflow
        });

        const t0: number = 1_700_000_000_000;
        // 1. All pending events become excluded -> queue empties and timer cancels
        watcher.enqueueEvent("modify", "Assets/a.png", false, undefined, t0);
        watcher.enqueueEvent("create", "Docs/file.pdf", false, undefined, t0);
        expect(watcher.getPendingCount()).toBe(2);
        watcher.setCustomIgnoreMatchers(
            util.compileIgnorePatterns(["Assets/**\n*.pdf"])
        );
        expect(watcher.getPendingCount()).toBe(0);
        vi.advanceTimersByTime(5000);
        expect(flushedBatches).toHaveLength(0);

        // 2. Pending rename conversions & colliding create -> modify (both Map insertion orders)
        watcher.setCustomIgnoreMatchers([]);
        // create(orderA) + rename(orderA -> Ignored) coalesces to create(Ignored), then drops on rebuild
        watcher.enqueueEvent("create", "Notes/orderA.md", false, undefined, t0);
        watcher.enqueueEvent("rename", "Ignored/orderA-moved.md", false, "Notes/orderA.md", t0 + 10);
        // rename(b -> Ignored) followed by create(b): rename key precedes create key in Map order
        watcher.enqueueEvent("rename", "Ignored/b-old.md", false, "Notes/b.md", t0 + 20);
        watcher.enqueueEvent("create", "Notes/b.md", false, undefined, t0 + 30);
        // Standalone renames across boundaries and an unaffected modify
        watcher.enqueueEvent("rename", "Ignored/d-moved.md", false, "Notes/d.md", t0 + 40);
        watcher.enqueueEvent("rename", "Notes/e.md", false, "Ignored/e-src.md", t0 + 50);
        watcher.enqueueEvent("rename", "Ignored/y.md", false, "Ignored/x.md", t0 + 60);
        watcher.enqueueEvent("modify", "Notes/keep.md", false, undefined, t0 + 70);
        // Chained rename Ignored/in -> Notes/swap -> Ignored/swap-out coalesces to both excluded
        watcher.enqueueEvent("rename", "Notes/swap.md", false, "Ignored/in.md", t0 + 80);
        watcher.enqueueEvent("rename", "Ignored/swap-out.md", false, "Notes/swap.md", t0 + 90);
        // Rename target collision: f -> Ignored followed by g -> f keeps rename(g -> f)
        watcher.enqueueEvent("rename", "Ignored/f-old.md", false, "Notes/f.md", t0 + 100);
        watcher.enqueueEvent("rename", "Notes/f.md", false, "Notes/g.md", t0 + 110);
        // Reverse Map insertion order: create(Notes/rev.md) appears BEFORE rename(Notes/rev.md -> Ignored/rev-2.md)
        watcher.enqueueEvent("rename", "Ignored/rev-1.md", false, "Notes/rev.md", t0 + 120);
        watcher.enqueueEvent("create", "Notes/rev.md", false, undefined, t0 + 130);
        watcher.enqueueEvent("rename", "Ignored/rev-2.md", false, "Ignored/rev-1.md", t0 + 140);
        // Directory replacement collisions in BOTH Map insertion orders must keep type "create" (never directory "modify")
        watcher.enqueueEvent("rename", "Ignored/dirA-old", false, "Notes/dirA", t0 + 150);
        watcher.enqueueEvent("create", "Notes/dirA", true, undefined, t0 + 160);
        watcher.enqueueEvent("rename", "Ignored/dirB-1", false, "Notes/dirB", t0 + 170);
        watcher.enqueueEvent("create", "Notes/dirB", true, undefined, t0 + 180);
        watcher.enqueueEvent("rename", "Ignored/dirB-2", false, "Ignored/dirB-1", t0 + 190);

        watcher.setCustomIgnoreMatchers(
            util.compileIgnorePatterns(["Ignored/**"])
        );
        vi.advanceTimersByTime(2000);
        expect(flushedBatches).toHaveLength(1);
        expect(flushedBatches[0]).toHaveLength(8);

        const byLower: Map<string, QueuedVaultEvent> = new Map<
            string,
            QueuedVaultEvent
        >(
            (flushedBatches[0] ?? []).map((evt: QueuedVaultEvent) => [
                evt.path.toLowerCase(),
                evt
            ])
        );
        // orderA became create(Ignored/orderA-moved.md) -> dropped
        expect(byLower.has("ignored/ordera-moved.md")).toBe(false);
        expect(byLower.has("notes/ordera.md")).toBe(false);
        // Chained swap Ignored/in -> Notes/swap -> Ignored/swap-out -> dropped
        expect(byLower.has("ignored/swap-out.md")).toBe(false);
        expect(byLower.has("notes/swap.md")).toBe(false);
        // b.md: rename(Notes/b.md -> Ignored/b-old.md) + create(Notes/b.md) -> modify(Notes/b.md)
        expect(byLower.get("notes/b.md")).toMatchObject({
            isDirectory: false,
            path: "Notes/b.md",
            type: "modify"
        });
        // rev.md (reverse Map order: create BEFORE rename -> Ignored) also upgrades to modify(Notes/rev.md)
        expect(byLower.get("notes/rev.md")).toMatchObject({
            isDirectory: false,
            path: "Notes/rev.md",
            type: "modify"
        });
        // dirA and dirB (both Map orders): directory create collision preserves type "create"
        expect(byLower.get("notes/dira")).toMatchObject({
            isDirectory: true,
            path: "Notes/dirA",
            type: "create"
        });
        expect(byLower.get("notes/dirb")).toMatchObject({
            isDirectory: true,
            path: "Notes/dirB",
            type: "create"
        });
        // d.md: rename(Notes/d.md -> Ignored/d-moved.md) -> delete(Notes/d.md)
        expect(byLower.get("notes/d.md")).toMatchObject({
            path: "Notes/d.md",
            type: "delete"
        });
        // e.md: rename(Ignored/e-src.md -> Notes/e.md) -> create(Notes/e.md)
        expect(byLower.get("notes/e.md")).toMatchObject({
            path: "Notes/e.md",
            type: "create"
        });
        // Ignored/x -> Ignored/y dropped
        expect(byLower.has("ignored/y.md")).toBe(false);
        // Notes/keep.md preserved
        expect(byLower.get("notes/keep.md")).toMatchObject({
            path: "Notes/keep.md",
            type: "modify"
        });
        // Notes/f.md keeps rename(Notes/g.md -> Notes/f.md)
        expect(byLower.get("notes/f.md")).toMatchObject({
            oldPath: "Notes/g.md",
            path: "Notes/f.md",
            type: "rename"
        });

        // 3. Preserves overflowed state when setCustomIgnoreMatchers() is called while already overflowed
        watcher.setCustomIgnoreMatchers([]);
        for (let i: number = 0; i <= MAX_PENDING_WATCHER_EVENTS; i += 1) {
            watcher.enqueueEvent("modify", `Bulk/file-${i}.md`, false, undefined, t0 + i);
        }
        watcher.setCustomIgnoreMatchers(util.compileIgnorePatterns(["Bulk/**"]));
        vi.advanceTimersByTime(2000);
        expect(onOverflow).toHaveBeenCalledTimes(1);

        // 4. Direct delete + create of a directory keeps type "create" (never directory "modify")
        watcher.setCustomIgnoreMatchers([]);
        watcher.enqueueEvent("delete", "Notes/ReplacedDir", true, undefined, t0 + 500);
        watcher.enqueueEvent("create", "Notes/ReplacedDir", true, undefined, t0 + 510);
        vi.advanceTimersByTime(2000);
        expect(flushedBatches).toHaveLength(2);
        expect(flushedBatches[1]).toEqual([
            expect.objectContaining({
                isDirectory: true,
                path: "Notes/ReplacedDir",
                type: "create"
            })
        ]);

        // 5. Disposed watcher ignores setCustomIgnoreMatchers() timer rescheduling
        watcher.dispose();
        watcher.setCustomIgnoreMatchers(util.compileIgnorePatterns(["*.pdf"]));
        vi.advanceTimersByTime(5000);
        expect(flushedBatches).toHaveLength(2);
    });

    it("throws on invalid non-empty configDir instead of failing open to empty string", () => {
        for (const badConfigDir of ["/", ".", "..", "../cfg", "cfg:bad", "cfg\0"]) {
            expect(
                () =>
                    new VaultWatcher({
                        configDir: badConfigDir,
                        debounceSeconds: 2,
                        isSyncing: (): boolean => false,
                        onFlush: (): void => undefined
                    }),
                `VaultWatcher must reject invalid configDir "${badConfigDir}"`
            ).toThrow(/Invalid Obsidian configDir/);
        }
    });

    it("preserves overwritten delete targets on rename, coalesces case-different delete+create into rename, keeps directory round-trips valid, and supports flush-only deferral", () => {
        const flushed: QueuedVaultEvent[][] = [];
        let deferred: boolean = false;
        const watcher: VaultWatcher = new VaultWatcher({
            configDir: ".obsidian",
            debounceSeconds: 2,
            isFlushDeferred: (): boolean => deferred,
            isSyncing: (): boolean => false,
            onFlush: (events: QueuedVaultEvent[]): void => {
                flushed.push(events);
            }
        });

        // 1. delete(B) -> rename(A -> B) -> delete(B) preserves both delete(A) and delete(B)
        watcher.enqueueEvent("delete", "Notes/b.md", false, undefined, 1000);
        watcher.enqueueEvent("rename", "Notes/b.md", false, "Notes/a.md", 1100);
        watcher.enqueueEvent("delete", "Notes/b.md", false, undefined, 1200);
        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(1);
        expect(
            flushed[0]
                ?.map((evt: QueuedVaultEvent) => `${evt.type}:${evt.path}`)
                .sort()
        ).toEqual(["delete:Notes/a.md", "delete:Notes/b.md"]);

        // 2. delete(B) -> rename(A -> B) -> rename(B -> A) still emits delete(B)
        watcher.enqueueEvent("delete", "Notes/b.md", false, undefined, 2000);
        watcher.enqueueEvent("rename", "Notes/b.md", false, "Notes/a.md", 2100);
        watcher.enqueueEvent("rename", "Notes/a.md", false, "Notes/b.md", 2200);
        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(2);
        expect(flushed[1]).toEqual([
            expect.objectContaining({
                isDirectory: false,
                path: "Notes/b.md",
                type: "delete"
            })
        ]);

        // 3. Case-different delete(note.md) -> create(NOTE.md) coalesces to rename with modification
        watcher.enqueueEvent("delete", "note.md", false, undefined, 3000);
        watcher.enqueueEvent("create", "NOTE.md", false, undefined, 3100);
        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(3);
        expect(flushed[2]).toEqual([
            expect.objectContaining({
                hasLocalModification: true,
                isDirectory: false,
                oldPath: "note.md",
                path: "NOTE.md",
                type: "rename"
            })
        ]);

        // 4. Directory round-trip after create never emits directory modify
        watcher.enqueueEvent("rename", "DirB", true, "DirA", 4000);
        watcher.enqueueEvent("create", "DirB", true, undefined, 4100);
        watcher.enqueueEvent("rename", "DirA", true, "DirB", 4200);
        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(3);

        // 5. Flush-only deferral keeps queuing events while delaying flush until cleared
        deferred = true;
        watcher.enqueueEvent("modify", "Notes/Deferred.md", false, undefined, 5000);
        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(3);
        expect(watcher.getPendingCount()).toBe(1);
        deferred = false;
        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(4);
        expect(flushed[3]?.[0]?.path).toBe("Notes/Deferred.md");

        watcher.dispose();
    });

    it("prevents illegal directory modify, self-renames, and file/dir type corruption during create/modify coalescing", () => {
        const flushed: QueuedVaultEvent[][] = [];
        const watcher: VaultWatcher = new VaultWatcher({
            configDir: ".obsidian",
            debounceSeconds: 2,
            isSyncing: (): boolean => false,
            onFlush: (events: QueuedVaultEvent[]): void => {
                flushed.push(events);
            }
        });
        const t0: number = 1_700_000_000_000;

        // 1. file modify + dir create -> dir create (never illegal dir modify)
        watcher.enqueueEvent("modify", "Notes/SwapDir", false, undefined, t0);
        watcher.enqueueEvent("create", "Notes/SwapDir", true, undefined, t0 + 10);

        // 2. rename(file A -> X) + create(dir X) -> delete(file A) + create(dir X)
        watcher.enqueueEvent("rename", "Notes/TypeX", false, "Notes/FileA.md", t0);
        watcher.enqueueEvent("create", "Notes/TypeX", true, undefined, t0 + 10);

        // 3. rename(dir B -> Y) + create(file Y) -> delete(dir B) + create(file Y)
        watcher.enqueueEvent("rename", "Notes/TypeY", true, "Notes/DirB", t0);
        watcher.enqueueEvent("create", "Notes/TypeY", false, undefined, t0 + 10);

        // 4. Case-only rename(note.md -> Note.md) + create(note.md) -> modify(note.md) (never self-rename)
        watcher.enqueueEvent("rename", "Notes/Note.md", false, "Notes/note.md", t0);
        watcher.enqueueEvent("create", "Notes/note.md", false, undefined, t0 + 10);

        // 5. Case-only rename(dir -> Dir) + create(dir) -> create(dir) (never self-rename)
        watcher.enqueueEvent("rename", "Notes/DirCase", true, "Notes/dircase", t0);
        watcher.enqueueEvent("create", "Notes/dircase", true, undefined, t0 + 10);

        // 6. Directory rename + stray file modify -> preserves directory rename untouched
        watcher.enqueueEvent("rename", "Notes/DirDest", true, "Notes/DirSrc", t0);
        watcher.enqueueEvent("modify", "Notes/DirDest", false, undefined, t0 + 10);

        // 7. Case-only rename(mod.md -> Mod.md) + modify(mod.md) -> modify(mod.md) (never self-rename)
        watcher.enqueueEvent("rename", "Notes/Mod.md", false, "Notes/mod.md", t0);
        watcher.enqueueEvent("modify", "Notes/mod.md", false, undefined, t0 + 10);

        // 8. delete(Z, file) -> rename(DirZ -> Z, dir) -> create(Z, file) evicts DirZ and coalesces restored delete(Z) + create(Z) -> modify(Z)
        watcher.enqueueEvent("delete", "Notes/TypeZ", false, undefined, t0);
        watcher.enqueueEvent("rename", "Notes/TypeZ", true, "Notes/DirZ", t0 + 10);
        watcher.enqueueEvent("create", "Notes/TypeZ", false, undefined, t0 + 20);

        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(1);
        const byLower: Map<string, QueuedVaultEvent> = new Map<
            string,
            QueuedVaultEvent
        >(
            (flushed[0] ?? []).map((evt: QueuedVaultEvent) => [
                evt.path.toLowerCase(),
                evt
            ])
        );

        expect(byLower.get("notes/swapdir")).toMatchObject({
            isDirectory: true,
            path: "Notes/SwapDir",
            type: "create"
        });
        expect(byLower.get("notes/filea.md")).toMatchObject({
            isDirectory: false,
            path: "Notes/FileA.md",
            type: "delete"
        });
        expect(byLower.get("notes/typex")).toMatchObject({
            isDirectory: true,
            path: "Notes/TypeX",
            type: "create"
        });
        expect(byLower.get("notes/dirb")).toMatchObject({
            isDirectory: true,
            path: "Notes/DirB",
            type: "delete"
        });
        expect(byLower.get("notes/typey")).toMatchObject({
            isDirectory: false,
            path: "Notes/TypeY",
            type: "create"
        });
        expect(byLower.get("notes/note.md")).toMatchObject({
            isDirectory: false,
            path: "Notes/note.md",
            type: "modify"
        });
        expect(byLower.get("notes/note.md")?.oldPath).toBeUndefined();
        expect(byLower.get("notes/dircase")).toMatchObject({
            isDirectory: true,
            path: "Notes/dircase",
            type: "create"
        });
        expect(byLower.get("notes/dircase")?.oldPath).toBeUndefined();
        expect(byLower.get("notes/dirdest")).toMatchObject({
            isDirectory: true,
            oldPath: "Notes/DirSrc",
            path: "Notes/DirDest",
            type: "rename"
        });
        expect(byLower.get("notes/dirdest")?.hasLocalModification).toBeUndefined();
        expect(byLower.get("notes/mod.md")).toMatchObject({
            isDirectory: false,
            path: "Notes/mod.md",
            type: "modify"
        });
        expect(byLower.get("notes/mod.md")?.oldPath).toBeUndefined();
        expect(byLower.get("notes/dirz")).toMatchObject({
            isDirectory: true,
            path: "Notes/DirZ",
            type: "delete"
        });
        expect(byLower.get("notes/typez")).toMatchObject({
            isDirectory: false,
            path: "Notes/TypeZ",
            type: "modify"
        });

        watcher.dispose();
    });

    it("preserves overwritten targets and case-only renames across setCustomIgnoreMatchers() rebuilds in all Map orders", () => {
        const flushed: QueuedVaultEvent[][] = [];
        const watcher: VaultWatcher = new VaultWatcher({
            configDir: ".obsidian",
            debounceSeconds: 2,
            isSyncing: (): boolean => false,
            onFlush: (events: QueuedVaultEvent[]): void => {
                flushed.push(events);
            }
        });
        const t0: number = 1_700_000_000_000;

        // 1. Surviving rename preserves pre-existing overwrittenTargetByKey across setCustomIgnoreMatchers()
        watcher.enqueueEvent("delete", "Notes/b.md", false, undefined, t0);
        watcher.enqueueEvent("rename", "Notes/b.md", false, "Notes/a.md", t0 + 10);
        watcher.setCustomIgnoreMatchers(util.compileIgnorePatterns(["Ignored/**"]));
        watcher.enqueueEvent("delete", "Notes/b.md", false, undefined, t0 + 20);
        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(1);
        expect(
            flushed[0]
                ?.map((evt: QueuedVaultEvent) => `${evt.type}:${evt.path}`)
                .sort()
        ).toEqual(["delete:Notes/a.md", "delete:Notes/b.md"]);

        // 2. Case-only collision during rebuild in reverse Map order (create BEFORE rename -> Ignored)
        watcher.setCustomIgnoreMatchers([]);
        watcher.enqueueEvent("rename", "Ignored/case-1.md", false, "Notes/case.md", t0);
        watcher.enqueueEvent("create", "Notes/CASE.md", false, undefined, t0 + 10);
        watcher.enqueueEvent("rename", "Ignored/case-2.md", false, "Ignored/case-1.md", t0 + 20);
        watcher.setCustomIgnoreMatchers(util.compileIgnorePatterns(["Ignored/**"]));
        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(2);
        expect(flushed[1]).toEqual([
            expect.objectContaining({
                hasLocalModification: true,
                isDirectory: false,
                oldPath: "Notes/case.md",
                path: "Notes/CASE.md",
                type: "rename"
            })
        ]);

        // 3. Rebuild rename-to-delete colliding with surviving rename in BOTH Map orders preserves overwritten delete(f)
        // Order A: rename(f -> Ignored) precedes rename(g -> f)
        watcher.setCustomIgnoreMatchers([]);
        watcher.enqueueEvent("rename", "Ignored/f-old.md", false, "Notes/f.md", t0);
        watcher.enqueueEvent("rename", "Notes/f.md", false, "Notes/g.md", t0 + 10);
        watcher.setCustomIgnoreMatchers(util.compileIgnorePatterns(["Ignored/**"]));
        watcher.enqueueEvent("delete", "Notes/f.md", false, undefined, t0 + 20);
        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(3);
        expect(
            flushed[2]
                ?.map((evt: QueuedVaultEvent) => `${evt.type}:${evt.path}`)
                .sort()
        ).toEqual(["delete:Notes/f.md", "delete:Notes/g.md"]);

        // Order B: rename(g -> f) precedes rename(f -> Ignored/f-2.md)
        watcher.setCustomIgnoreMatchers([]);
        watcher.enqueueEvent("rename", "Ignored/f-1.md", false, "Notes/f.md", t0);
        watcher.enqueueEvent("rename", "Notes/f.md", false, "Notes/g.md", t0 + 10);
        watcher.enqueueEvent("rename", "Ignored/f-2.md", false, "Ignored/f-1.md", t0 + 20);
        watcher.setCustomIgnoreMatchers(util.compileIgnorePatterns(["Ignored/**"]));
        watcher.enqueueEvent("delete", "Notes/f.md", false, undefined, t0 + 30);
        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(4);
        expect(
            flushed[3]
                ?.map((evt: QueuedVaultEvent) => `${evt.type}:${evt.path}`)
                .sort()
        ).toEqual(["delete:Notes/f.md", "delete:Notes/g.md"]);

        watcher.dispose();
    });

    it("unblocks suppressed paths and resets monotonic watermark on backward clock steps", () => {
        const flushed: QueuedVaultEvent[][] = [];
        const watcher: VaultWatcher = new VaultWatcher({
            configDir: ".obsidian",
            debounceSeconds: 2,
            isSyncing: (): boolean => false,
            onFlush: (events: QueuedVaultEvent[]): void => {
                flushed.push(events);
            }
        });

        const t0: number = 1_700_000_000_000;
        watcher.suppressLocalMutation("Notes/a.md", t0);
        for (let i: number = 0; i < 50; i += 1) {
            watcher.suppressLocalMutation(`Notes/batch-${i}.md`, t0);
        }

        // Clock steps backward by 1 hour
        const tBack: number = t0 - 3_600_000;
        // Direct event at backward time must NOT be frozen for 1 hour
        watcher.enqueueEvent("modify", "Notes/a.md", false, undefined, tBack);
        expect(watcher.getPendingCount()).toBe(1);

        // New suppression at backward time purges future-expiry entries and resets watermark
        watcher.suppressLocalMutation("Notes/fresh.md", tBack);
        watcher.enqueueEvent("modify", "Notes/fresh.md", false, undefined, tBack + 100);
        expect(watcher.getPendingCount()).toBe(1);

        // Previously suppressed batch item is no longer stuck
        watcher.enqueueEvent("modify", "Notes/batch-0.md", false, undefined, tBack + 100);
        expect(watcher.getPendingCount()).toBe(2);

        // Small backward step (500ms) keeps older still-valid entry while dropping future-expiry entry
        const t1: number = tBack + 10_000;
        watcher.suppressLocalMutation("Notes/older.md", t1 - 1000);
        watcher.suppressLocalMutation("Notes/newer.md", t1);
        watcher.suppressLocalMutation("Notes/trigger.md", t1 - 500);
        // older.md expiry = t1 + 1000 <= (t1 - 500) + 2000 = t1 + 1500 -> still suppressed
        watcher.enqueueEvent("modify", "Notes/older.md", false, undefined, t1 - 500);
        expect(watcher.getPendingCount()).toBe(2);
        // newer.md expiry = t1 + 2000 > t1 + 1500 -> purged, event accepted
        watcher.enqueueEvent("modify", "Notes/newer.md", false, undefined, t1 - 500);
        expect(watcher.getPendingCount()).toBe(3);

        watcher.dispose();
    });

    it("respects opt-in configSyncOptions and drops newly excluded queued events on live setConfigSyncOptions()", () => {
        const flushed: QueuedVaultEvent[][] = [];
        const appearanceOnly: ConfigSyncOptions = {
            syncConfigAppearance: true,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false
        };
        const watcher: VaultWatcher = new VaultWatcher({
            configDir: ".obsidian",
            configSyncOptions: appearanceOnly,
            debounceSeconds: 2,
            isSyncing: (): boolean => false,
            onFlush: (events: QueuedVaultEvent[]): void => {
                flushed.push(events);
            }
        });
        const t0: number = 1_700_000_000_000;

        // Allowlisted config paths enqueue, while hard-denied and disabled categories are ignored
        watcher.enqueueEvent(
            "modify",
            ".obsidian/appearance.json",
            false,
            undefined,
            t0
        );
        watcher.enqueueEvent(
            "create",
            ".obsidian/snippets/theme.css",
            false,
            undefined,
            t0 + 10
        );
        watcher.enqueueEvent(
            "modify",
            ".obsidian/plugins/vaultdav/data.json",
            false,
            undefined,
            t0 + 20
        );
        watcher.enqueueEvent(
            "modify",
            ".obsidian/workspace.json",
            false,
            undefined,
            t0 + 30
        );
        watcher.enqueueEvent(
            "modify",
            ".obsidian/hotkeys.json",
            false,
            undefined,
            t0 + 40
        );
        expect(watcher.getPendingCount()).toBe(2);

        // Disabling appearance live immediately drops pending config events and cancels timer
        watcher.setConfigSyncOptions(util.DEFAULT_CONFIG_SYNC_OPTIONS);
        expect(watcher.getPendingCount()).toBe(0);
        vi.advanceTimersByTime(5000);
        expect(flushed).toHaveLength(0);

        // Enabling core settings live allows hotkeys.json while keeping appearance.json excluded
        watcher.setConfigSyncOptions({
            syncConfigAppearance: false,
            syncConfigCoreSettings: true,
            syncConfigPluginList: false
        });
        watcher.enqueueEvent(
            "modify",
            ".obsidian/appearance.json",
            false,
            undefined,
            t0 + 6000
        );
        watcher.enqueueEvent(
            "modify",
            ".obsidian/hotkeys.json",
            false,
            undefined,
            t0 + 6010
        );
        expect(watcher.getPendingCount()).toBe(1);
        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(1);
        expect(flushed[0]?.map((evt: QueuedVaultEvent) => evt.path)).toEqual([
            ".obsidian/hotkeys.json"
        ]);

        watcher.dispose();
    });

    it("fixes round-trip overwritten target leaks, directory recreation deletions, case-only rename overwrites, rebuild degradations, and directory hardening", () => {
        const flushed: QueuedVaultEvent[][] = [];
        const watcher: VaultWatcher = new VaultWatcher({
            configDir: ".obsidian",
            debounceSeconds: 2,
            isSyncing: (): boolean => false,
            onFlush: (events: QueuedVaultEvent[]): void => {
                flushed.push(events);
            }
        });
        const t0: number = 1_700_000_000_000;

        // 1. Round-trip rename clears stale overwrittenTargetByKey so subsequent rename(A -> D) never emits delete(A)
        watcher.enqueueEvent("rename", "Notes/rt-b.md", false, "Notes/rt-a.md", t0);
        watcher.enqueueEvent("delete", "Notes/rt-a.md", false, undefined, t0 + 10);
        watcher.enqueueEvent("rename", "Notes/rt-a.md", false, "Notes/rt-c.md", t0 + 20);
        watcher.enqueueEvent("rename", "Notes/rt-a.md", false, "Notes/rt-b.md", t0 + 30);
        watcher.enqueueEvent("rename", "Notes/rt-d.md", false, "Notes/rt-a.md", t0 + 40);
        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(1);
        expect(
            flushed[0]
                ?.map((evt: QueuedVaultEvent) =>
                    evt.type === "rename"
                        ? `rename:${evt.oldPath}->${evt.path}`
                        : `${evt.type}:${evt.path}`
                )
                .sort()
        ).toEqual([
            "delete:Notes/rt-c.md",
            "rename:Notes/rt-a.md->Notes/rt-d.md"
        ]);

        // 2. Directory recreation over pre-existing delete/modify/round-trip-rename preserves deletion on subsequent delete or rename
        // 2a. delete(Dir) -> create(Dir) -> delete(Dir) -> delete(Dir)
        watcher.enqueueEvent("delete", "Notes/RecDel", true, undefined, t0 + 100);
        watcher.enqueueEvent("create", "Notes/RecDel", true, undefined, t0 + 110);
        watcher.enqueueEvent("delete", "Notes/RecDel", true, undefined, t0 + 120);
        // 2b. delete(Dir) -> create(Dir) -> rename(Dir -> Dir2) -> delete(Dir) + create(Dir2)
        watcher.enqueueEvent("delete", "Notes/RecRen", true, undefined, t0 + 130);
        watcher.enqueueEvent("create", "Notes/RecRen", true, undefined, t0 + 140);
        watcher.enqueueEvent("rename", "Notes/RecRen2", true, "Notes/RecRen", t0 + 150);
        // 2c. delete(File) -> create(Dir) -> delete(Dir) -> delete(File, isDirectory: false)
        watcher.enqueueEvent("delete", "Notes/FileToDir", false, undefined, t0 + 160);
        watcher.enqueueEvent("create", "Notes/FileToDir", true, undefined, t0 + 170);
        watcher.enqueueEvent("delete", "Notes/FileToDir", true, undefined, t0 + 180);
        // 2d. modify(File) -> create(Dir) -> delete(Dir) -> delete(File, isDirectory: false)
        watcher.enqueueEvent("modify", "Notes/ModToDir", false, undefined, t0 + 190);
        watcher.enqueueEvent("create", "Notes/ModToDir", true, undefined, t0 + 200);
        watcher.enqueueEvent("delete", "Notes/ModToDir", true, undefined, t0 + 210);
        // 2e. case-only rename(dir -> Dir) -> create(dir) -> delete(dir) -> delete(dir, true)
        watcher.enqueueEvent("rename", "Notes/CaseDir", true, "Notes/casedir", t0 + 220);
        watcher.enqueueEvent("create", "Notes/casedir", true, undefined, t0 + 230);
        watcher.enqueueEvent("delete", "Notes/casedir", true, undefined, t0 + 240);

        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(2);
        const batch2ByLower: Map<string, QueuedVaultEvent> = new Map<
            string,
            QueuedVaultEvent
        >(
            (flushed[1] ?? []).map((evt: QueuedVaultEvent) => [
                evt.path.toLowerCase(),
                evt
            ])
        );
        expect(batch2ByLower.get("notes/recdel")).toMatchObject({
            isDirectory: true,
            path: "Notes/RecDel",
            type: "delete"
        });
        expect(batch2ByLower.get("notes/recren")).toMatchObject({
            isDirectory: true,
            path: "Notes/RecRen",
            type: "delete"
        });
        expect(batch2ByLower.get("notes/recren2")).toMatchObject({
            isDirectory: true,
            path: "Notes/RecRen2",
            type: "create"
        });
        expect(batch2ByLower.get("notes/filetodir")).toMatchObject({
            isDirectory: false,
            path: "Notes/FileToDir",
            type: "delete"
        });
        expect(batch2ByLower.get("notes/modtodir")).toMatchObject({
            isDirectory: false,
            path: "Notes/ModToDir",
            type: "delete"
        });
        expect(batch2ByLower.get("notes/casedir")).toMatchObject({
            isDirectory: true,
            path: "Notes/casedir",
            type: "delete"
        });

        // 3. Overwriting a pending case-only rename with a distinct rename preserves original tracked path
        watcher.enqueueEvent("rename", "Notes/OLD.md", false, "Notes/old.md", t0 + 300);
        watcher.enqueueEvent("rename", "Notes/OLD.md", false, "Notes/src.md", t0 + 310);
        watcher.enqueueEvent("delete", "Notes/OLD.md", false, undefined, t0 + 320);
        // Also round-trip after overwriting case-only rename
        watcher.enqueueEvent("rename", "Notes/OLD2.md", false, "Notes/old2.md", t0 + 330);
        watcher.enqueueEvent("rename", "Notes/OLD2.md", false, "Notes/src2.md", t0 + 340);
        watcher.enqueueEvent("rename", "Notes/src2.md", false, "Notes/OLD2.md", t0 + 350);

        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(3);
        expect(
            flushed[2]
                ?.map((evt: QueuedVaultEvent) => `${evt.type}:${evt.path}`)
                .sort()
        ).toEqual([
            "delete:Notes/old.md",
            "delete:Notes/old2.md",
            "delete:Notes/src.md"
        ]);

        // 4. rebuildForExcludedPredicate() merges previousOverwritten when excluded-source rename degrades to create, and preserves dir create targets
        // 4a. File: delete(target) + rename(Ignored/src -> target) + ignore(Ignored/**) -> modify(target)
        watcher.enqueueEvent("delete", "Notes/reb-file.md", false, undefined, t0 + 400);
        watcher.enqueueEvent("rename", "Notes/reb-file.md", false, "Ignored/src.md", t0 + 410);
        // 4b. Case-different file: delete(reb-case.md) + rename(Ignored/src2 -> REB-CASE.md) + ignore -> rename(reb-case.md -> REB-CASE.md, hasLocalModification: true)
        watcher.enqueueEvent("delete", "Notes/reb-case.md", false, undefined, t0 + 420);
        watcher.enqueueEvent("rename", "Notes/REB-CASE.md", false, "Ignored/src2.md", t0 + 430);
        // 4c. Directory: delete(RebDir) + rename(Ignored/DirSrc -> RebDir) + ignore -> delete(RebDir) after later delete
        watcher.enqueueEvent("delete", "Notes/RebDir", true, undefined, t0 + 440);
        watcher.enqueueEvent("rename", "Notes/RebDir", true, "Ignored/DirSrc", t0 + 450);
        // 4d. Directory create after delete survives rebuild + subsequent delete
        watcher.enqueueEvent("delete", "Notes/RebCreateDir", true, undefined, t0 + 460);
        watcher.enqueueEvent("create", "Notes/RebCreateDir", true, undefined, t0 + 470);
        // 4e. Reverse Map order rebuild collision: rename(Notes/RevDir -> Ignored/1) + create(Notes/RevDir, true) + rename(Ignored/1 -> Ignored/2)
        watcher.enqueueEvent("rename", "Ignored/rev-1", true, "Notes/RevDir", t0 + 480);
        watcher.enqueueEvent("create", "Notes/RevDir", true, undefined, t0 + 490);
        watcher.enqueueEvent("rename", "Ignored/rev-2", true, "Ignored/rev-1", t0 + 500);

        watcher.setCustomIgnoreMatchers(util.compileIgnorePatterns(["Ignored/**"]));
        // Now delete the rebuilt directories before flush
        watcher.enqueueEvent("delete", "Notes/RebDir", true, undefined, t0 + 510);
        watcher.enqueueEvent("delete", "Notes/RebCreateDir", true, undefined, t0 + 520);
        watcher.enqueueEvent("delete", "Notes/RevDir", true, undefined, t0 + 530);

        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(4);
        const batch4ByLower: Map<string, QueuedVaultEvent> = new Map<
            string,
            QueuedVaultEvent
        >(
            (flushed[3] ?? []).map((evt: QueuedVaultEvent) => [
                evt.path.toLowerCase(),
                evt
            ])
        );
        expect(batch4ByLower.get("notes/reb-file.md")).toMatchObject({
            isDirectory: false,
            path: "Notes/reb-file.md",
            type: "modify"
        });
        expect(batch4ByLower.get("notes/reb-case.md")).toMatchObject({
            hasLocalModification: true,
            isDirectory: false,
            oldPath: "Notes/reb-case.md",
            path: "Notes/REB-CASE.md",
            type: "rename"
        });
        expect(batch4ByLower.get("notes/rebdir")).toMatchObject({
            isDirectory: true,
            path: "Notes/RebDir",
            type: "delete"
        });
        expect(batch4ByLower.get("notes/rebcreatedir")).toMatchObject({
            isDirectory: true,
            path: "Notes/RebCreateDir",
            type: "delete"
        });
        expect(batch4ByLower.get("notes/revdir")).toMatchObject({
            isDirectory: true,
            path: "Notes/RevDir",
            type: "delete"
        });

        // 5. Hardening: directory case-only rename over modify never sets hasLocalModification, and stray file modify ignores directory create
        watcher.setCustomIgnoreMatchers([]);
        watcher.enqueueEvent("modify", "Notes/moddir", false, undefined, t0 + 600);
        watcher.enqueueEvent("rename", "Notes/MODDIR", true, "Notes/moddir", t0 + 610);
        watcher.enqueueEvent("create", "Notes/KeepDirCase", true, undefined, t0 + 620);
        watcher.enqueueEvent("modify", "Notes/keepdircase", false, undefined, t0 + 630);

        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(5);
        const batch5ByLower: Map<string, QueuedVaultEvent> = new Map<
            string,
            QueuedVaultEvent
        >(
            (flushed[4] ?? []).map((evt: QueuedVaultEvent) => [
                evt.path.toLowerCase(),
                evt
            ])
        );
        expect(batch5ByLower.get("notes/moddir")).toMatchObject({
            isDirectory: true,
            oldPath: "Notes/moddir",
            path: "Notes/MODDIR",
            type: "rename"
        });
        expect(
            batch5ByLower.get("notes/moddir")?.hasLocalModification
        ).toBeUndefined();
        expect(batch5ByLower.get("notes/keepdircase")).toEqual({
            isDirectory: true,
            path: "Notes/KeepDirCase",
            timestamp: t0 + 620,
            type: "create"
        });

        watcher.dispose();
    });

    it("preserves surviving events at vacated rename sources during eviction (SYNC-09)", () => {
        const flushed: QueuedVaultEvent[][] = [];
        const watcher: VaultWatcher = new VaultWatcher({
            configDir: ".obsidian",
            debounceSeconds: 2,
            isSyncing: (): boolean => false,
            onFlush: (events: QueuedVaultEvent[]): void => {
                flushed.push(events);
            }
        });
        const t0: number = 1_700_000_000_000;

        const formatBatch = (batch: QueuedVaultEvent[] | undefined): string[] =>
            (batch ?? [])
                .map((evt: QueuedVaultEvent) =>
                    evt.type === "rename"
                        ? `rename:${evt.oldPath}->${evt.path}:${evt.isDirectory ? "dir" : "file"}`
                        : `${evt.type}:${evt.path}:${evt.isDirectory ? "dir" : "file"}`
                )
                .sort();

        // 1. mv a.md b.md -> create a.md -> rm b.md emits modify(a.md) instead of emptying queue
        watcher.enqueueEvent("rename", "Notes/b.md", false, "Notes/a.md", t0);
        watcher.enqueueEvent("create", "Notes/a.md", false, undefined, t0 + 10);
        watcher.enqueueEvent("delete", "Notes/b.md", false, undefined, t0 + 20);
        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(1);
        expect(formatBatch(flushed[0])).toEqual(["modify:Notes/a.md:file"]);

        // 2a. Chained rename rotation: mv ch2.md ch3.md -> mv ch1.md ch2.md -> rm ch3.md preserves rename(ch1 -> ch2)
        watcher.enqueueEvent("rename", "Notes/ch3.md", false, "Notes/ch2.md", t0 + 100);
        watcher.enqueueEvent("rename", "Notes/ch2.md", false, "Notes/ch1.md", t0 + 110);
        watcher.enqueueEvent("delete", "Notes/ch3.md", false, undefined, t0 + 120);
        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(2);
        expect(formatBatch(flushed[1])).toEqual([
            "rename:Notes/ch1.md->Notes/ch2.md:file"
        ]);

        // 2b. Chained rename rotation followed by rm ch2.md also restores overwritten delete(ch2.md)
        watcher.enqueueEvent("rename", "Notes/rot3.md", false, "Notes/rot2.md", t0 + 200);
        watcher.enqueueEvent("rename", "Notes/rot2.md", false, "Notes/rot1.md", t0 + 210);
        watcher.enqueueEvent("delete", "Notes/rot3.md", false, undefined, t0 + 220);
        watcher.enqueueEvent("delete", "Notes/rot2.md", false, undefined, t0 + 230);
        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(3);
        expect(formatBatch(flushed[2])).toEqual([
            "delete:Notes/rot1.md:file",
            "delete:Notes/rot2.md:file"
        ]);

        // 3a. 2-file swap then delete: mv a tmp -> mv b a -> mv tmp b -> rm a preserves rename(a -> b)
        watcher.enqueueEvent("rename", "Notes/tmp.md", false, "Notes/swap-a.md", t0 + 300);
        watcher.enqueueEvent("rename", "Notes/swap-a.md", false, "Notes/swap-b.md", t0 + 310);
        watcher.enqueueEvent("rename", "Notes/swap-b.md", false, "Notes/tmp.md", t0 + 320);
        watcher.enqueueEvent("delete", "Notes/swap-a.md", false, undefined, t0 + 330);
        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(4);
        expect(formatBatch(flushed[3])).toEqual([
            "rename:Notes/swap-a.md->Notes/swap-b.md:file"
        ]);

        // 3b. 2-file swap then delete both ends emits delete for both original files
        watcher.enqueueEvent("rename", "Notes/tmp2.md", false, "Notes/sw2-a.md", t0 + 400);
        watcher.enqueueEvent("rename", "Notes/sw2-a.md", false, "Notes/sw2-b.md", t0 + 410);
        watcher.enqueueEvent("rename", "Notes/sw2-b.md", false, "Notes/tmp2.md", t0 + 420);
        watcher.enqueueEvent("delete", "Notes/sw2-a.md", false, undefined, t0 + 430);
        watcher.enqueueEvent("delete", "Notes/sw2-b.md", false, undefined, t0 + 440);
        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(5);
        expect(formatBatch(flushed[4])).toEqual([
            "delete:Notes/sw2-a.md:file",
            "delete:Notes/sw2-b.md:file"
        ]);

        // 4. Overwriting rename: mv a b -> mv c a -> mv d b preserves rename(c -> a) and rename(d -> b)
        watcher.enqueueEvent("rename", "Notes/ow-b.md", false, "Notes/ow-a.md", t0 + 500);
        watcher.enqueueEvent("rename", "Notes/ow-a.md", false, "Notes/ow-c.md", t0 + 510);
        watcher.enqueueEvent("rename", "Notes/ow-b.md", false, "Notes/ow-d.md", t0 + 520);
        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(6);
        expect(formatBatch(flushed[5])).toEqual([
            "rename:Notes/ow-c.md->Notes/ow-a.md:file",
            "rename:Notes/ow-d.md->Notes/ow-b.md:file"
        ]);

        // 5. Type-flip create over rename with surviving create at vacated source:
        // mv a.md b (file) -> create a.md -> create b (dir) -> modify(a.md) + create(b, dir)
        watcher.enqueueEvent("rename", "Notes/flip-b", false, "Notes/flip-a.md", t0 + 600);
        watcher.enqueueEvent("create", "Notes/flip-a.md", false, undefined, t0 + 610);
        watcher.enqueueEvent("create", "Notes/flip-b", true, undefined, t0 + 620);
        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(7);
        expect(formatBatch(flushed[6])).toEqual([
            "create:Notes/flip-b:dir",
            "modify:Notes/flip-a.md:file"
        ]);

        // 6. Vacated directory rename source colliding with later file modify preserves directory deletion on delete
        watcher.enqueueEvent("rename", "Notes/mvdir-b", true, "Notes/mvdir-a", t0 + 700);
        watcher.enqueueEvent("modify", "Notes/mvdir-a", false, undefined, t0 + 710);
        watcher.enqueueEvent("delete", "Notes/mvdir-b", true, undefined, t0 + 720);
        watcher.enqueueEvent("delete", "Notes/mvdir-a", false, undefined, t0 + 730);
        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(8);
        expect(formatBatch(flushed[7])).toEqual([
            "delete:Notes/mvdir-a:dir"
        ]);

        watcher.dispose();
    });

    it("preserves directory deletion across dir-to-file type flips in create, modify, rename, and ignore rebuilds (SYNC-17)", () => {
        const flushed: QueuedVaultEvent[][] = [];
        const watcher: VaultWatcher = new VaultWatcher({
            configDir: ".obsidian",
            debounceSeconds: 2,
            isSyncing: (): boolean => false,
            onFlush: (events: QueuedVaultEvent[]): void => {
                flushed.push(events);
            }
        });
        const t0: number = 1_700_000_000_000;

        // 1. delete(dir) -> create(file) -> delete(file) restores delete(dir, isDirectory: true)
        watcher.enqueueEvent("delete", "Notes/DirFlip1", true, undefined, t0);
        watcher.enqueueEvent("create", "Notes/DirFlip1", false, undefined, t0 + 10);
        watcher.enqueueEvent("delete", "Notes/DirFlip1", false, undefined, t0 + 20);

        // 2. delete(dir) -> create(file) -> rename(file -> Other.md) -> delete(Other.md) restores delete(dir, isDirectory: true)
        watcher.enqueueEvent("delete", "Notes/DirFlip2", true, undefined, t0 + 30);
        watcher.enqueueEvent("create", "Notes/DirFlip2", false, undefined, t0 + 40);
        watcher.enqueueEvent("rename", "Notes/Other.md", false, "Notes/DirFlip2", t0 + 50);
        watcher.enqueueEvent("delete", "Notes/Other.md", false, undefined, t0 + 60);

        // 3. delete(dir) -> modify(file) -> delete(file) restores delete(dir, isDirectory: true)
        watcher.enqueueEvent("delete", "Notes/DirFlip3", true, undefined, t0 + 70);
        watcher.enqueueEvent("modify", "Notes/DirFlip3", false, undefined, t0 + 80);
        watcher.enqueueEvent("delete", "Notes/DirFlip3", false, undefined, t0 + 90);

        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(1);
        const batch1ByLower: Map<string, QueuedVaultEvent> = new Map<
            string,
            QueuedVaultEvent
        >(
            (flushed[0] ?? []).map((evt: QueuedVaultEvent) => [
                evt.path.toLowerCase(),
                evt
            ])
        );
        expect(batch1ByLower.size).toBe(3);
        expect(batch1ByLower.get("notes/dirflip1")).toMatchObject({
            isDirectory: true,
            path: "Notes/DirFlip1",
            type: "delete"
        });
        expect(batch1ByLower.get("notes/dirflip2")).toMatchObject({
            isDirectory: true,
            path: "Notes/DirFlip2",
            type: "delete"
        });
        expect(batch1ByLower.get("notes/dirflip3")).toMatchObject({
            isDirectory: true,
            path: "Notes/DirFlip3",
            type: "delete"
        });

        // 4. rebuildForExcludedPredicate with delete(dir) -> rename(Ignored/f.md -> DirToFile, file) -> delete(file)
        watcher.enqueueEvent("delete", "Notes/DirToFile", true, undefined, t0 + 200);
        watcher.enqueueEvent(
            "rename",
            "Notes/DirToFile",
            false,
            "Ignored/f.md",
            t0 + 210
        );
        watcher.setCustomIgnoreMatchers(
            util.compileIgnorePatterns(["Ignored/**"])
        );
        watcher.enqueueEvent("delete", "Notes/DirToFile", false, undefined, t0 + 220);

        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(2);
        expect(flushed[1]).toEqual([
            expect.objectContaining({
                isDirectory: true,
                path: "Notes/DirToFile",
                type: "delete"
            })
        ]);

        watcher.dispose();
    });

    it("clears overwrittenTargetByKey on case-variant round-trips and case-only cancellations (SYNC-18)", () => {
        const flushed: QueuedVaultEvent[][] = [];
        const watcher: VaultWatcher = new VaultWatcher({
            configDir: ".obsidian",
            debounceSeconds: 2,
            isSyncing: (): boolean => false,
            onFlush: (events: QueuedVaultEvent[]): void => {
                flushed.push(events);
            }
        });
        const t0: number = 1_700_000_000_000;

        const formatBatch = (batch: QueuedVaultEvent[] | undefined): string[] =>
            (batch ?? [])
                .map((evt: QueuedVaultEvent) =>
                    evt.type === "rename"
                        ? `rename:${evt.oldPath}->${evt.path}`
                        : `${evt.type}:${evt.path}`
                )
                .sort();

        // 1. rt-a.md -> rt-b.md -> delete rt-a.md -> rt-b.md -> RT-A.md -> rt-d.md must NOT emit spurious delete(rt-a.md)
        watcher.enqueueEvent("rename", "Notes/rt-b.md", false, "Notes/rt-a.md", t0);
        watcher.enqueueEvent("delete", "Notes/rt-a.md", false, undefined, t0 + 10);
        watcher.enqueueEvent("rename", "Notes/RT-A.md", false, "Notes/rt-b.md", t0 + 20);
        watcher.enqueueEvent("rename", "Notes/rt-d.md", false, "Notes/RT-A.md", t0 + 30);
        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(1);
        expect(formatBatch(flushed[0])).toEqual([
            "rename:Notes/rt-a.md->Notes/rt-d.md"
        ]);

        // 2. Case-variant round-trip with intervening rename + case-only return -> create + delete leaves no phantom delete
        watcher.enqueueEvent("rename", "Notes/rt2-b.md", false, "Notes/rt2-a.md", t0 + 100);
        watcher.enqueueEvent("delete", "Notes/rt2-a.md", false, undefined, t0 + 110);
        watcher.enqueueEvent("rename", "Notes/RT2-A.md", false, "Notes/rt2-b.md", t0 + 120);
        watcher.enqueueEvent("rename", "Notes/rt2-a.md", false, "Notes/RT2-A.md", t0 + 130);
        watcher.enqueueEvent("create", "Notes/rt2-a.md", false, undefined, t0 + 140);
        watcher.enqueueEvent("delete", "Notes/rt2-a.md", false, undefined, t0 + 150);
        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(1);

        // 3. Direct applyRenameCaseOnly cancellation clears overwrittenTargetByKey left by vacated-source eviction
        watcher.enqueueEvent("rename", "Notes/co-b.md", false, "Notes/co-a.md", t0 + 200);
        watcher.enqueueEvent("rename", "Notes/CO-A.md", false, "Notes/co-a.md", t0 + 210);
        watcher.enqueueEvent("delete", "Notes/co-b.md", false, undefined, t0 + 220);
        watcher.enqueueEvent("rename", "Notes/co-a.md", false, "Notes/CO-A.md", t0 + 230);
        watcher.enqueueEvent("create", "Notes/co-a.md", false, undefined, t0 + 240);
        watcher.enqueueEvent("delete", "Notes/co-a.md", false, undefined, t0 + 250);
        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(1);

        watcher.dispose();
    });

    it("preserves original delete across case-only rename followed by type-flip create and delete (SYNC-19)", () => {
        const flushed: QueuedVaultEvent[][] = [];
        const watcher: VaultWatcher = new VaultWatcher({
            configDir: ".obsidian",
            debounceSeconds: 2,
            isSyncing: (): boolean => false,
            onFlush: (events: QueuedVaultEvent[]): void => {
                flushed.push(events);
            }
        });
        const t0: number = 1_700_000_000_000;

        // 1. File -> Dir: case-only rename(file -> FILE) -> create(FILE, dir) -> delete(FILE, dir) emits delete(file, false)
        watcher.enqueueEvent("rename", "Notes/ITEM", false, "Notes/item", t0);
        watcher.enqueueEvent("create", "Notes/ITEM", true, undefined, t0 + 10);
        watcher.enqueueEvent("delete", "Notes/ITEM", true, undefined, t0 + 20);

        // 2. Dir -> File: case-only rename(folder -> FOLDER) -> create(FOLDER, file) -> delete(FOLDER, file) emits delete(folder, true)
        watcher.enqueueEvent("rename", "Notes/FOLDER", true, "Notes/folder", t0 + 30);
        watcher.enqueueEvent("create", "Notes/FOLDER", false, undefined, t0 + 40);
        watcher.enqueueEvent("delete", "Notes/FOLDER", false, undefined, t0 + 50);

        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(1);
        const byLower: Map<string, QueuedVaultEvent> = new Map<
            string,
            QueuedVaultEvent
        >(
            (flushed[0] ?? []).map((evt: QueuedVaultEvent) => [
                evt.path.toLowerCase(),
                evt
            ])
        );
        expect(byLower.size).toBe(2);
        expect(byLower.get("notes/item")).toMatchObject({
            isDirectory: false,
            path: "Notes/item",
            type: "delete"
        });
        expect(byLower.get("notes/folder")).toMatchObject({
            isDirectory: true,
            path: "Notes/folder",
            type: "delete"
        });

        watcher.dispose();
    });
});
