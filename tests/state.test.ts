import type { DataAdapter } from "obsidian";
import { describe, expect, it, vi } from "vitest";
import { log } from "../src/log";
import {
    MAX_SYNCS_SINCE_FULL_WALK,
    type SyncStateMetadata,
    SyncStateStore
} from "../src/sync/state";
import type {
    CompiledIgnoreRule,
    ConfigSyncOptions,
    SyncStateData,
    SyncStateRecord
} from "../src/types";
import { MAX_FILE_SIZE_BYTES, util } from "../src/utilities";

const TEST_CONFIG_DIR: string = ".obsidian";
const SYNC_STATE_FILE_PATH: string = util.getSyncStateFilePath(TEST_CONFIG_DIR);

function createMockAdapter(initialFiles: Record<string, string> = {}): {
    adapter: DataAdapter;
    dirs: Set<string>;
    files: Map<string, string>;
} {
    const files: Map<string, string> = new Map<string, string>(
        Object.entries(initialFiles)
    );
    const dirs: Set<string> = new Set<string>();

    const adapter: Partial<DataAdapter> = {
        exists: async (normalizedPath: string): Promise<boolean> => {
            return files.has(normalizedPath) || dirs.has(normalizedPath);
        },
        mkdir: async (normalizedPath: string): Promise<void> => {
            dirs.add(normalizedPath);
        },
        read: async (normalizedPath: string): Promise<string> => {
            const val: string | undefined = files.get(normalizedPath);
            if (val === undefined) {
                throw new Error(`ENOENT: ${normalizedPath}`);
            }
            return val;
        },
        write: async (normalizedPath: string, data: string): Promise<void> => {
            files.set(normalizedPath, data);
        }
    };

    return {
        adapter: adapter as DataAdapter,
        dirs,
        files
    };
}

describe("SyncStateStore", () => {
    it("returns an empty state and defaults to version 1 when the file does not exist or is corrupted", async () => {
        const { adapter: missingAdapter } = createMockAdapter();
        const missingStore: SyncStateStore = new SyncStateStore(
            missingAdapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR
        );
        const missingData: SyncStateData = await missingStore.load();

        expect(missingData.version).toBe(1);
        expect(missingData.records).toEqual({});
        expect(missingStore.getAll()).toEqual({});

        const { adapter: corruptedAdapter } = createMockAdapter({
            [SYNC_STATE_FILE_PATH]: "{ invalid json"
        });
        const corruptedStore: SyncStateStore = new SyncStateStore(
            corruptedAdapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR
        );
        const corruptedData: SyncStateData = await corruptedStore.load();

        expect(corruptedData.version).toBe(1);
        expect(corruptedData.records).toEqual({});
        expect(corruptedStore.getAll()).toEqual({});

        const { adapter: malformedAdapter } = createMockAdapter({
            [SYNC_STATE_FILE_PATH]: JSON.stringify({ records: null, version: 99 })
        });
        const malformedStore: SyncStateStore = new SyncStateStore(
            malformedAdapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR
        );
        const malformedData: SyncStateData = await malformedStore.load();

        expect(malformedData.version).toBe(1);
        expect(malformedData.records).toEqual({});
    });

    it("deserializes valid records, sanitizes invalid fields, normalizes ETags, and skips excluded paths in load()", async () => {
        const rawJson: string =
            '{"version":1,"records":{' +
            '"../traversal.md":{"etag":"bad","isDirectory":false,"lastSyncTime":100,"localMtime":100,"path":"../traversal.md","remoteMtime":100,"size":10},' +
            '".trash/deleted.md":{"etag":"trash","isDirectory":false,"lastSyncTime":100,"localMtime":100,"path":".trash/deleted.md","remoteMtime":100,"size":10},' +
            '".obsidian/workspace.json":{"etag":"ws","isDirectory":false,"lastSyncTime":100,"localMtime":100,"path":".obsidian/workspace.json","remoteMtime":100,"size":10},' +
            '"//Notes/Quoted.md":{"etag":"W/\\"etag-weak-123\\"","isDirectory":false,"lastSyncTime":1700000000000,"localMtime":1700000001000,"path":"Notes/Quoted.md","remoteMtime":1700000000000,"size":256},' +
            '"Notes/InvalidFields.md":{"etag":null,"isDirectory":1,"lastSyncTime":"not-a-number","localMtime":null,"path":"Notes/InvalidFields.md","remoteMtime":-20,"size":-999},' +
            '"Notes/PrimitiveEntry.md":"invalid-record"' +
            "}}";

        const { adapter } = createMockAdapter({
            [SYNC_STATE_FILE_PATH]: rawJson
        });
        const store: SyncStateStore = new SyncStateStore(adapter, SYNC_STATE_FILE_PATH, TEST_CONFIG_DIR);
        const loaded: SyncStateData = await store.load();

        expect(loaded.version).toBe(1);
        expect(store.getRecord("../traversal.md")).toBeUndefined();
        expect(store.getRecord(".trash/deleted.md")).toBeUndefined();
        expect(store.getRecord(".obsidian/workspace.json")).toBeUndefined();
        expect(store.getRecord("Notes/PrimitiveEntry.md")).toBeUndefined();

        expect(store.getRecord("Notes/Quoted.md")).toEqual({
            etag: "etag-weak-123",
            isDirectory: false,
            lastSyncTime: 1700000000000,
            localMtime: 1700000001000,
            path: "Notes/Quoted.md",
            remoteMtime: 1700000000000,
            size: 256
        });

        expect(store.getRecord("Notes/InvalidFields.md")).toEqual({
            etag: "",
            isDirectory: false,
            lastSyncTime: 0,
            localMtime: 0,
            path: "Notes/InvalidFields.md",
            remoteMtime: 0,
            size: 0
        });
    });

    it("normalizes paths, applies defensive numeric bounds, and ignores excluded paths in upsertRecord()", () => {
        const { adapter } = createMockAdapter();
        const store: SyncStateStore = new SyncStateStore(adapter, SYNC_STATE_FILE_PATH, TEST_CONFIG_DIR);

        store.upsertRecord({
            etag: "etag-norm",
            isDirectory: false,
            lastSyncTime: 1728928291000,
            localMtime: 1728928291456,
            path: "  //Notes//Daily.md/  ",
            remoteMtime: 1728928291000,
            size: 120
        });

        expect(store.getRecord("Notes/Daily.md")).toEqual({
            etag: "etag-norm",
            isDirectory: false,
            lastSyncTime: 1728928291000,
            localMtime: 1728928291456,
            path: "Notes/Daily.md",
            remoteMtime: 1728928291000,
            size: 120
        });
        expect(store.getRecord("//Notes/Daily.md/")).toEqual(
            store.getRecord("Notes/Daily.md")
        );

        store.upsertRecord({
            etag: "nan-record",
            isDirectory: false,
            lastSyncTime: Number.NaN,
            localMtime: Number.POSITIVE_INFINITY,
            path: "Notes/NaN.md",
            remoteMtime: -1,
            size: Number.NaN
        });
        expect(store.getRecord("Notes/NaN.md")).toEqual({
            etag: "nan-record",
            isDirectory: false,
            lastSyncTime: 0,
            localMtime: 0,
            path: "Notes/NaN.md",
            remoteMtime: 0,
            size: 0
        });

        store.upsertRecord({
            etag: "ignored-traversal",
            isDirectory: false,
            lastSyncTime: 1000,
            localMtime: 1000,
            path: "../outside.md",
            remoteMtime: 1000,
            size: 5
        });
        store.upsertRecord({
            etag: "ignored-trash",
            isDirectory: false,
            lastSyncTime: 1000,
            localMtime: 1000,
            path: ".trash/note.md",
            remoteMtime: 1000,
            size: 5
        });
        store.upsertRecord({
            etag: "ignored-empty",
            isDirectory: false,
            lastSyncTime: 1000,
            localMtime: 1000,
            path: "   /   ",
            remoteMtime: 1000,
            size: 5
        });

        expect(store.getRecord("../outside.md")).toBeUndefined();
        expect(store.getRecord(".trash/note.md")).toBeUndefined();
        expect(Object.keys(store.getAll())).toEqual([
            "Notes/Daily.md",
            "Notes/NaN.md"
        ]);
    });

    it("removes entries by normalized path in removeRecord() and clears all records in clear()", async () => {
        const { adapter } = createMockAdapter();
        const store: SyncStateStore = new SyncStateStore(adapter, SYNC_STATE_FILE_PATH, TEST_CONFIG_DIR);

        store.upsertRecord({
            etag: "etag-1",
            isDirectory: false,
            lastSyncTime: 1000,
            localMtime: 1000,
            path: "Folder/FileA.md",
            remoteMtime: 1000,
            size: 10
        });
        store.upsertRecord({
            etag: "etag-2",
            isDirectory: false,
            lastSyncTime: 2000,
            localMtime: 2000,
            path: "Folder/FileB.md",
            remoteMtime: 2000,
            size: 20
        });

        store.removeRecord(" //Folder//FileA.md/ ");
        expect(store.getRecord("Folder/FileA.md")).toBeUndefined();
        expect(store.getRecord("Folder/FileB.md")).toBeDefined();

        await store.clear();
        expect(store.getAll()).toEqual({});
    });

    it("checks adapter.exists() only once in ensureParentDirectory() and caches via isParentDirEnsured", async () => {
        const { adapter, dirs } = createMockAdapter();
        const existsSpy = vi.spyOn(adapter, "exists");
        const mkdirSpy = vi.spyOn(adapter, "mkdir");
        const store: SyncStateStore = new SyncStateStore(adapter, SYNC_STATE_FILE_PATH, TEST_CONFIG_DIR);

        await store.ensureParentDirectory();

        expect(existsSpy).toHaveBeenCalledTimes(3);
        expect(mkdirSpy).toHaveBeenCalledTimes(3);
        expect(dirs.has(".obsidian")).toBe(true);
        expect(dirs.has(".obsidian/plugins")).toBe(true);
        expect(dirs.has(".obsidian/plugins/vaultdav")).toBe(true);

        await store.ensureParentDirectory();
        await store.save();
        await store.save();

        expect(existsSpy).toHaveBeenCalledTimes(3);
        expect(mkdirSpy).toHaveBeenCalledTimes(3);
    });

    it("serializes concurrent save() calls sequentially without race conditions and writes compact JSON", async () => {
        const { adapter, files } = createMockAdapter();
        const store: SyncStateStore = new SyncStateStore(adapter, SYNC_STATE_FILE_PATH, TEST_CONFIG_DIR);

        let activeWrites: number = 0;
        let maxConcurrentWrites: number = 0;
        const writeOrder: number[] = [];
        const writtenPayloads: string[] = [];

        let callIndex: number = 0;
        vi.spyOn(adapter, "write").mockImplementation(
            async (normalizedPath: string, data: string): Promise<void> => {
                callIndex += 1;
                const currentCall: number = callIndex;
                activeWrites += 1;
                if (activeWrites > maxConcurrentWrites) {
                    maxConcurrentWrites = activeWrites;
                }

                const delayMs: number = (6 - currentCall) * 5;
                await new Promise<void>((resolve: () => void) => {
                    setTimeout(resolve, delayMs);
                });

                writeOrder.push(currentCall);
                writtenPayloads.push(data);
                files.set(normalizedPath, data);
                activeWrites -= 1;
            }
        );

        const savePromises: Promise<void>[] = [];
        for (let i: number = 1; i <= 5; i += 1) {
            store.upsertRecord({
                etag: `etag-${i}`,
                isDirectory: false,
                lastSyncTime: i * 1000,
                localMtime: i * 1000,
                path: `Notes/File${i}.md`,
                remoteMtime: i * 1000,
                size: i * 10
            });
            savePromises.push(store.save());
        }

        await Promise.all(savePromises);

        expect(maxConcurrentWrites).toBe(1);
        expect(writeOrder).toEqual([1, 2, 3, 4, 5]);
        expect(writtenPayloads).toHaveLength(5);

        const finalSerialized: string = files.get(SYNC_STATE_FILE_PATH) ?? "";
        expect(finalSerialized.includes("\n")).toBe(false);

        const reloadedStore: SyncStateStore = new SyncStateStore(adapter, SYNC_STATE_FILE_PATH, TEST_CONFIG_DIR);
        await reloadedStore.load();
        expect(Object.keys(reloadedStore.getAll())).toHaveLength(5);
    });

    it("returns undefined for Object.prototype keys, strips null-byte padding in load(), and rethrows adapter.read() I/O errors", async () => {
        const paddedJson: string =
            '\0\0{"version":1,"records":{"Notes/Padded.md":{"etag":"e1","isDirectory":false,"lastSyncTime":1000,"localMtime":1000,"path":"Notes/Padded.md","remoteMtime":1000,"size":12}}}\0\0';
        const { adapter } = createMockAdapter({
            [SYNC_STATE_FILE_PATH]: paddedJson
        });
        const store: SyncStateStore = new SyncStateStore(adapter, SYNC_STATE_FILE_PATH, TEST_CONFIG_DIR);

        expect(store.getRecord("constructor")).toBeUndefined();
        expect(store.getRecord("toString")).toBeUndefined();
        expect(store.getRecord("valueOf")).toBeUndefined();
        expect(store.getRecord("hasOwnProperty")).toBeUndefined();
        expect(store.getRecord("__proto__")).toBeUndefined();

        const loaded: SyncStateData = await store.load();
        expect(loaded.records["Notes/Padded.md"]?.etag).toBe("e1");
        expect(store.getRecord("toString")).toBeUndefined();

        vi.spyOn(adapter, "read").mockRejectedValueOnce(
            new Error("EIO: i/o error reading sync-state.json")
        );
        await expect(store.load()).rejects.toThrow(/EIO/);
        expect(store.getRecord("Notes/Padded.md")?.etag).toBe("e1");
    });

    it("enforces strict stateFilePath allowlist rejecting root, traversal, config files, plugin code, .git, .trash, and vault paths in constructor", () => {
        const { adapter } = createMockAdapter();

        expect(() => new SyncStateStore(adapter, "")).toThrow(
            /Invalid sync state file path/
        );
        expect(() => new SyncStateStore(adapter, "/")).toThrow(
            /Invalid sync state file path/
        );
        expect(() => new SyncStateStore(adapter, "../escape.json")).toThrow(
            /Invalid sync state file path/
        );
        expect(
            () =>
                new SyncStateStore(
                    adapter,
                    ".obsidian/plugins/vaultdav/data.json"
                )
        ).toThrow(/Invalid sync state file path/);
        expect(
            () =>
                new SyncStateStore(
                    adapter,
                    "  //.OBSIDIAN/plugins/other-plugin/DATA.JSON "
                )
        ).toThrow(/Invalid sync state file path/);
        expect(
            () => new SyncStateStore(adapter, ".obsidian/app.json", ".obsidian")
        ).toThrow(/Invalid sync state file path/);
        expect(
            () =>
                new SyncStateStore(
                    adapter,
                    ".obsidian/workspace.json",
                    ".obsidian"
                )
        ).toThrow(/Invalid sync state file path/);
        expect(
            () =>
                new SyncStateStore(
                    adapter,
                    ".obsidian/plugins/vaultdav/main.js",
                    ".obsidian"
                )
        ).toThrow(/Invalid sync state file path/);
        expect(
            () =>
                new SyncStateStore(
                    adapter,
                    ".obsidian/plugins/other-plugin/sync-state.json",
                    ".obsidian"
                )
        ).toThrow(/Invalid sync state file path/);
        expect(
            () => new SyncStateStore(adapter, ".git/config", ".obsidian")
        ).toThrow(/Invalid sync state file path/);
        expect(
            () =>
                new SyncStateStore(
                    adapter,
                    ".git/plugins/vaultdav/sync-state.json",
                    ".git"
                )
        ).toThrow(/Invalid sync state file path/);
        expect(
            () =>
                new SyncStateStore(
                    adapter,
                    ".git/plugins/vaultdav/sync-state.json"
                )
        ).toThrow(/Invalid sync state file path/);
        expect(
            () =>
                new SyncStateStore(
                    adapter,
                    ".obsidian/plugins/vaultdav/sync-state.json",
                    "../escape"
                )
        ).toThrow(/Invalid sync state file path/);
        expect(() => new SyncStateStore(adapter, "Notes/UserNote.md")).toThrow(
            /Invalid sync state file path/
        );
        expect(
            () =>
                new SyncStateStore(
                    adapter,
                    ".obsidian/plugins/vaultdav/sync-state.json"
                )
        ).not.toThrow();
    });

    it("neutralizes interior null-byte ReDoS payloads in O(N) time and rejects oversized state files in load()", async () => {
        const interiorNullPayload: string = `{"version":1,"records":${"\0".repeat(60000)}}`;
        const { adapter: redosAdapter } = createMockAdapter({
            [SYNC_STATE_FILE_PATH]: interiorNullPayload
        });
        const redosStore: SyncStateStore = new SyncStateStore(
            redosAdapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR
        );

        const startMs: number = performance.now();
        const result: SyncStateData = await redosStore.load();
        const elapsedMs: number = performance.now() - startMs;

        expect(elapsedMs).toBeLessThan(100);
        expect(result.records).toEqual({});

        const { adapter: oversizedAdapter, files: oversizedFiles } =
            createMockAdapter();
        oversizedFiles.set(
            SYNC_STATE_FILE_PATH,
            "x".repeat(50 * 1024 * 1024 + 1)
        );
        const oversizedStore: SyncStateStore = new SyncStateStore(
            oversizedAdapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR
        );
        const oversizedData: SyncStateData = await oversizedStore.load();
        expect(oversizedData.records).toEqual({});
    });

    it("returns defensive clones from getRecord(), getAll(), and load() to prevent external mutation of internal state", async () => {
        const { adapter } = createMockAdapter();
        const store: SyncStateStore = new SyncStateStore(adapter, SYNC_STATE_FILE_PATH, TEST_CONFIG_DIR);

        store.upsertRecord({
            etag: "immutable-etag",
            isDirectory: false,
            lastSyncTime: 5000,
            localMtime: 5000,
            path: "Notes/Safe.md",
            remoteMtime: 5000,
            size: 42
        });

        const single: SyncStateRecord | undefined =
            store.getRecord("Notes/Safe.md");
        expect(single).toBeDefined();
        if (single !== undefined) {
            single.etag = "mutated-etag";
            single.path = "../evil.md";
            single.localMtime = Number.NaN;
        }

        expect(store.getRecord("Notes/Safe.md")).toEqual({
            etag: "immutable-etag",
            isDirectory: false,
            lastSyncTime: 5000,
            localMtime: 5000,
            path: "Notes/Safe.md",
            remoteMtime: 5000,
            size: 42
        });

        const allRecords: Record<string, SyncStateRecord> = store.getAll();
        if (allRecords["Notes/Safe.md"] !== undefined) {
            allRecords["Notes/Safe.md"].size = 999999;
        }
        expect(store.getRecord("Notes/Safe.md")?.size).toBe(42);

        await store.save();
        const loaded: SyncStateData = await store.load();
        if (loaded.records["Notes/Safe.md"] !== undefined) {
            loaded.records["Notes/Safe.md"].etag = "corrupted-after-load";
        }
        expect(store.getRecord("Notes/Safe.md")?.etag).toBe("immutable-etag");
    });

    it("rejects JSON array type confusion, clamps unsafe integers/timestamps, and deduplicates concurrent ensureParentDirectory() calls", async () => {
        const arrayRecordsJson: string = JSON.stringify({
            records: ["not", "a", "record", "map"],
            version: 1
        });
        const { adapter: arrayAdapter } = createMockAdapter({
            [SYNC_STATE_FILE_PATH]: arrayRecordsJson
        });
        const arrayStore: SyncStateStore = new SyncStateStore(
            arrayAdapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR
        );
        const arrayData: SyncStateData = await arrayStore.load();
        expect(arrayData.records).toEqual({});

        const extremeJson: string = JSON.stringify({
            records: {
                "Notes/ArrayVal.md": [1, 2, 3],
                "Notes/Extreme.md": {
                    etag: "ext",
                    isDirectory: false,
                    lastSyncTime: 1e308,
                    localMtime: 9_000_000_000_000_000,
                    path: "Notes/Extreme.md",
                    remoteMtime: 1700000000999.8,
                    size: 123.45
                }
            },
            version: 1
        });
        const { adapter: extremeAdapter } = createMockAdapter({
            [SYNC_STATE_FILE_PATH]: extremeJson
        });
        const extremeStore: SyncStateStore = new SyncStateStore(
            extremeAdapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR
        );
        await extremeStore.load();

        expect(extremeStore.getRecord("Notes/ArrayVal.md")).toBeUndefined();
        expect(extremeStore.getRecord("Notes/Extreme.md")).toEqual({
            etag: "ext",
            isDirectory: false,
            lastSyncTime: 0,
            localMtime: 0,
            path: "Notes/Extreme.md",
            remoteMtime: 1700000000999,
            size: 0
        });

        extremeStore.upsertRecord({
            etag: "ext-upsert",
            isDirectory: false,
            lastSyncTime: 1e308,
            localMtime: 8_640_000_000_000_001,
            path: "Notes/ExtremeUpsert.md",
            remoteMtime: 2500.9,
            size: Number.MAX_SAFE_INTEGER + 10
        });
        expect(extremeStore.getRecord("Notes/ExtremeUpsert.md")).toEqual({
            etag: "ext-upsert",
            isDirectory: false,
            lastSyncTime: 0,
            localMtime: 0,
            path: "Notes/ExtremeUpsert.md",
            remoteMtime: 2500,
            size: 0
        });

        const { adapter: concurrentAdapter } = createMockAdapter();
        const mkdirSpy = vi.spyOn(concurrentAdapter, "mkdir");
        const concurrentStore: SyncStateStore = new SyncStateStore(
            concurrentAdapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR
        );
        await Promise.all([
            concurrentStore.ensureParentDirectory(),
            concurrentStore.ensureParentDirectory(),
            concurrentStore.ensureParentDirectory()
        ]);
        expect(mkdirSpy).toHaveBeenCalledTimes(3);
    });

    it("supports custom non-dot Obsidian configDir for sync state persistence and exclusions", async () => {
        const customConfigDir: string = "custom-config";
        const customStatePath: string = util.getSyncStateFilePath(customConfigDir);
        const { adapter, files } = createMockAdapter();
        const store: SyncStateStore = new SyncStateStore(
            adapter,
            customStatePath,
            customConfigDir
        );

        store.upsertRecord({
            etag: "custom-etag",
            isDirectory: false,
            lastSyncTime: 1000,
            localMtime: 1000,
            path: "Notes/Custom.md",
            remoteMtime: 1000,
            size: 12
        });
        store.upsertRecord({
            etag: "excluded-ws",
            isDirectory: false,
            lastSyncTime: 1000,
            localMtime: 1000,
            path: "custom-config/workspace.json",
            remoteMtime: 1000,
            size: 12
        });
        store.upsertRecord({
            etag: "excluded-app",
            isDirectory: false,
            lastSyncTime: 1000,
            localMtime: 1000,
            path: "custom-config/app.json",
            remoteMtime: 1000,
            size: 12
        });
        store.upsertRecord({
            etag: "excluded-hidden",
            isDirectory: false,
            lastSyncTime: 1000,
            localMtime: 1000,
            path: "Notes/.hidden.md",
            remoteMtime: 1000,
            size: 12
        });

        await store.save();
        expect(files.has("custom-config/plugins/vaultdav/sync-state.json")).toBe(true);
        expect(store.getRecord("Notes/Custom.md")?.etag).toBe("custom-etag");
        expect(store.getRecord("custom-config/workspace.json")).toBeUndefined();
        expect(store.getRecord("custom-config/app.json")).toBeUndefined();
        expect(store.getRecord("Notes/.hidden.md")).toBeUndefined();
        expect(
            () =>
                new SyncStateStore(
                    adapter,
                    util.getPluginDataFilePath(customConfigDir),
                    customConfigDir
                )
        ).toThrow(/Invalid sync state file path/);
    });

    it("maintains O(1) case-insensitive index consistency across load, upsert, get, remove, and clear", async () => {
        const { adapter } = createMockAdapter();
        const store: SyncStateStore = new SyncStateStore(
            adapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR
        );

        store.upsertRecord({
            etag: "e-upper",
            isDirectory: false,
            lastSyncTime: 1000,
            localMtime: 1000,
            path: "Notes/CaseFile.md",
            remoteMtime: 1000,
            size: 10
        });
        expect(store.getRecord("notes/casefile.md")?.etag).toBe("e-upper");

        store.upsertRecord({
            etag: "e-lower",
            isDirectory: false,
            lastSyncTime: 2000,
            localMtime: 2000,
            path: "notes/casefile.md",
            remoteMtime: 2000,
            size: 20
        });
        expect(Object.keys(store.getAll())).toEqual(["notes/casefile.md"]);
        expect(store.getRecord("NOTES/CASEFILE.MD")?.etag).toBe("e-lower");

        await store.save();
        const reloaded: SyncStateStore = new SyncStateStore(
            adapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR
        );
        await reloaded.load();
        expect(reloaded.getRecord("Notes/CaseFile.md")?.etag).toBe("e-lower");

        reloaded.removeRecord("NOTES/CASEFILE.MD");
        expect(reloaded.getRecord("notes/casefile.md")).toBeUndefined();
        expect(reloaded.getAll()).toEqual({});

        reloaded.upsertRecord({
            etag: "e-clear",
            isDirectory: false,
            lastSyncTime: 3000,
            localMtime: 3000,
            path: "Notes/AfterClear.md",
            remoteMtime: 3000,
            size: 5
        });
        await reloaded.clear();
        expect(reloaded.getRecord("notes/afterclear.md")).toBeUndefined();
    });

    it("persists and validates credential-free remoteTarget and resets records safely on target switch", async () => {
        const { adapter, files } = createMockAdapter();
        const store: SyncStateStore = new SyncStateStore(
            adapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR
        );

        store.setRemoteTarget(
            "https://cloud.example.com/remote.php/dav/files/alice/VaultA/"
        );
        expect(store.getRemoteTarget()).toBe(
            "https://cloud.example.com/remote.php/dav/files/alice/VaultA"
        );
        store.upsertRecord({
            etag: "e-a",
            isDirectory: false,
            lastSyncTime: 1000,
            localMtime: 1000,
            path: "Notes/A.md",
            remoteMtime: 1000,
            size: 10
        });
        await store.save();

        const persistedRaw: string = files.get(SYNC_STATE_FILE_PATH) ?? "";
        expect(persistedRaw).toContain(
            "https://cloud.example.com/remote.php/dav/files/alice/VaultA"
        );

        const reloaded: SyncStateStore = new SyncStateStore(
            adapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR
        );
        const loaded: SyncStateData = await reloaded.load();
        expect(loaded.remoteTarget).toBe(
            "https://cloud.example.com/remote.php/dav/files/alice/VaultA"
        );
        expect(reloaded.getRemoteTarget()).toBe(
            "https://cloud.example.com/remote.php/dav/files/alice/VaultA"
        );

        // Switching remoteTarget must drop stale records to prevent mass deletions
        reloaded.resetForRemoteTarget(
            "https://cloud.example.com/remote.php/dav/files/alice/VaultB"
        );
        expect(reloaded.getRemoteTarget()).toBe(
            "https://cloud.example.com/remote.php/dav/files/alice/VaultB"
        );
        expect(reloaded.getAll()).toEqual({});

        // Malicious remoteTarget values with credentials, query/hash, or forbidden schemes must be rejected
        for (const badTarget of [
            "https://alice:secret@cloud.example.com/remote.php/dav/files/alice/Vault",
            "https://cloud.example.com/remote.php/dav/files/alice/Vault?token=secret",
            "ftp://cloud.example.com/Vault",
            "not-a-url"
        ]) {
            reloaded.setRemoteTarget(badTarget);
            expect(reloaded.getRemoteTarget()).toBe("");
        }

        // Tampered remoteTarget in persisted JSON must be ignored safely on load()
        files.set(
            SYNC_STATE_FILE_PATH,
            JSON.stringify({
                records: {},
                remoteTarget:
                    "https://alice:secret@cloud.example.com/remote.php/dav/files/alice/Vault",
                version: 1
            })
        );
        const tamperedData: SyncStateData = await reloaded.load();
        expect(tamperedData.remoteTarget).toBeUndefined();
        expect(reloaded.getRemoteTarget()).toBe("");
    });

    it("rejects oversized sync state files via adapter.stat() before calling adapter.read()", async () => {
        let readCalled: boolean = false;
        const adapter: DataAdapter = {
            exists: async (): Promise<boolean> => true,
            mkdir: async (): Promise<void> => undefined,
            read: async (): Promise<string> => {
                readCalled = true;
                return "{}";
            },
            stat: async (): Promise<{ ctime: number; mtime: number; size: number; type: "file" }> => ({
                ctime: 1000,
                mtime: 1000,
                size: 50 * 1024 * 1024 + 1,
                type: "file"
            }),
            write: async (): Promise<void> => undefined
        } as unknown as DataAdapter;

        const store: SyncStateStore = new SyncStateStore(
            adapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR
        );
        store.setSyncsSinceFullWalk(4);
        const loaded: SyncStateData = await store.load();
        expect(readCalled).toBe(false);
        expect(loaded.records).toEqual({});
        expect(store.getRemoteTarget()).toBe("");
        expect(store.getSyncsSinceFullWalk()).toBeUndefined();
    });

    it("persists, reloads, clamps, and resets syncsSinceFullWalk while omitting undefined values from JSON", async () => {
        const { adapter, files } = createMockAdapter();
        const store: SyncStateStore = new SyncStateStore(
            adapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR
        );

        expect(store.getSyncsSinceFullWalk()).toBeUndefined();
        await store.save();
        const initialJson: Record<string, unknown> = JSON.parse(
            files.get(SYNC_STATE_FILE_PATH) ?? "{}"
        ) as Record<string, unknown>;
        expect(initialJson.version).toBe(1);
        expect(Object.hasOwn(initialJson, "syncsSinceFullWalk")).toBe(false);

        store.setSyncsSinceFullWalk(0);
        expect(store.getSyncsSinceFullWalk()).toBe(0);
        await store.save();

        const reloadedZero: SyncStateStore = new SyncStateStore(
            adapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR
        );
        const zeroData: SyncStateData = await reloadedZero.load();
        expect(zeroData.version).toBe(1);
        expect(zeroData.syncsSinceFullWalk).toBe(0);
        expect(reloadedZero.getSyncsSinceFullWalk()).toBe(0);

        store.setSyncsSinceFullWalk(MAX_SYNCS_SINCE_FULL_WALK + 500);
        expect(store.getSyncsSinceFullWalk()).toBe(MAX_SYNCS_SINCE_FULL_WALK);
        await store.save();

        const reloadedClamped: SyncStateStore = new SyncStateStore(
            adapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR
        );
        const clampedData: SyncStateData = await reloadedClamped.load();
        expect(clampedData.syncsSinceFullWalk).toBe(MAX_SYNCS_SINCE_FULL_WALK);
        expect(reloadedClamped.getSyncsSinceFullWalk()).toBe(
            MAX_SYNCS_SINCE_FULL_WALK
        );

        for (const invalidCount of [
            -1,
            -100,
            1.5,
            Number.NaN,
            Number.POSITIVE_INFINITY,
            Number.NEGATIVE_INFINITY,
            Number.MAX_SAFE_INTEGER + 10,
            undefined
        ]) {
            store.setSyncsSinceFullWalk(5);
            store.setSyncsSinceFullWalk(invalidCount);
            expect(
                store.getSyncsSinceFullWalk(),
                `invalid setter value ${String(invalidCount)} must reset to undefined`
            ).toBeUndefined();
        }

        for (const rawInvalid of [
            -1,
            2.25,
            "3",
            null,
            true,
            {},
            [],
            Number.MAX_SAFE_INTEGER + 10
        ]) {
            store.setSyncsSinceFullWalk(4);
            files.set(
                SYNC_STATE_FILE_PATH,
                JSON.stringify({
                    records: {},
                    syncsSinceFullWalk: rawInvalid,
                    version: 1
                })
            );
            const invalidLoaded: SyncStateData = await store.load();
            expect(
                invalidLoaded.syncsSinceFullWalk,
                `invalid JSON syncsSinceFullWalk ${JSON.stringify(rawInvalid)} must load as undefined`
            ).toBeUndefined();
            expect(store.getSyncsSinceFullWalk()).toBeUndefined();
            expect(
                Object.hasOwn(invalidLoaded, "syncsSinceFullWalk"),
                `invalid JSON syncsSinceFullWalk ${JSON.stringify(rawInvalid)} must be omitted from loaded object`
            ).toBe(false);
        }

        // Valid oversized integer in persisted JSON clamps to MAX_SYNCS_SINCE_FULL_WALK
        files.set(
            SYNC_STATE_FILE_PATH,
            JSON.stringify({
                records: {},
                syncsSinceFullWalk: MAX_SYNCS_SINCE_FULL_WALK + 999,
                version: 1
            })
        );
        const clampedLoaded: SyncStateData = await store.load();
        expect(clampedLoaded.syncsSinceFullWalk).toBe(MAX_SYNCS_SINCE_FULL_WALK);
        expect(store.getSyncsSinceFullWalk()).toBe(MAX_SYNCS_SINCE_FULL_WALK);

        // clear() and resetForRemoteTarget() reset syncsSinceFullWalk to undefined
        await store.clear();
        expect(store.getSyncsSinceFullWalk()).toBeUndefined();
        const clearedJson: Record<string, unknown> = JSON.parse(
            files.get(SYNC_STATE_FILE_PATH) ?? "{}"
        ) as Record<string, unknown>;
        expect(Object.hasOwn(clearedJson, "syncsSinceFullWalk")).toBe(false);

        store.setSyncsSinceFullWalk(7);
        store.resetForRemoteTarget(
            "https://cloud.example.com/remote.php/dav/files/alice/VaultNew"
        );
        expect(store.getSyncsSinceFullWalk()).toBeUndefined();

        // Missing, corrupted, malformed, and oversized files reset syncsSinceFullWalk to undefined
        store.setSyncsSinceFullWalk(6);
        files.set(SYNC_STATE_FILE_PATH, "{ corrupted");
        await store.load();
        expect(store.getSyncsSinceFullWalk()).toBeUndefined();

        store.setSyncsSinceFullWalk(6);
        files.set(
            SYNC_STATE_FILE_PATH,
            JSON.stringify({ records: null, syncsSinceFullWalk: 3, version: 1 })
        );
        await store.load();
        expect(store.getSyncsSinceFullWalk()).toBeUndefined();

        store.setSyncsSinceFullWalk(6);
        files.delete(SYNC_STATE_FILE_PATH);
        await store.load();
        expect(store.getSyncsSinceFullWalk()).toBeUndefined();

        store.setSyncsSinceFullWalk(6);
        files.set(SYNC_STATE_FILE_PATH, "x".repeat(50 * 1024 * 1024 + 1));
        await store.load();
        expect(store.getSyncsSinceFullWalk()).toBeUndefined();
    });

    it("persists, validates, omits empty, and resets ignoreRulesSignature safely", async () => {
        const { adapter, files } = createMockAdapter();
        const store: SyncStateStore = new SyncStateStore(
            adapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR
        );

        expect(store.getIgnoreRulesSignature()).toBe("");
        await store.save();
        const emptyJson: Record<string, unknown> = JSON.parse(
            files.get(SYNC_STATE_FILE_PATH) ?? "{}"
        ) as Record<string, unknown>;
        expect(Object.hasOwn(emptyJson, "ignoreRulesSignature")).toBe(false);

        const validSig: string = "v1:2:0123456789abcdef";
        store.setIgnoreRulesSignature(validSig);
        expect(store.getIgnoreRulesSignature()).toBe(validSig);
        await store.save();

        const reloaded: SyncStateStore = new SyncStateStore(
            adapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR
        );
        const loaded: SyncStateData = await reloaded.load();
        expect(loaded.ignoreRulesSignature).toBe(validSig);
        expect(reloaded.getIgnoreRulesSignature()).toBe(validSig);

        // Invalid signatures rejected on setter and load()
        for (const badSig of [
            "",
            "UPPERCASE:1:abc",
            "has spaces",
            "v1:1:abc/def",
            "v1:1:abc\ndef",
            "a".repeat(65)
        ]) {
            reloaded.setIgnoreRulesSignature(validSig);
            reloaded.setIgnoreRulesSignature(badSig);
            expect(
                reloaded.getIgnoreRulesSignature(),
                `bad signature ${JSON.stringify(badSig)} must sanitize to empty`
            ).toBe("");
        }

        for (const badRaw of [
            "",
            "BAD_SIG",
            "v1:1:a/b",
            "a".repeat(65),
            123,
            null,
            {}
        ]) {
            files.set(
                SYNC_STATE_FILE_PATH,
                JSON.stringify({
                    ignoreRulesSignature: badRaw,
                    records: {},
                    version: 1
                })
            );
            const loadedBad: SyncStateData = await reloaded.load();
            expect(loadedBad.ignoreRulesSignature).toBeUndefined();
            expect(Object.hasOwn(loadedBad, "ignoreRulesSignature")).toBe(false);
            expect(reloaded.getIgnoreRulesSignature()).toBe("");
        }

        // clear() and resetForRemoteTarget() clear ignoreRulesSignature
        reloaded.setIgnoreRulesSignature(validSig);
        await reloaded.clear();
        expect(reloaded.getIgnoreRulesSignature()).toBe("");
        const clearedJson: Record<string, unknown> = JSON.parse(
            files.get(SYNC_STATE_FILE_PATH) ?? "{}"
        ) as Record<string, unknown>;
        expect(Object.hasOwn(clearedJson, "ignoreRulesSignature")).toBe(false);

        reloaded.setIgnoreRulesSignature(validSig);
        reloaded.resetForRemoteTarget(
            "https://cloud.example.com/remote.php/dav/files/alice/VaultB"
        );
        expect(reloaded.getIgnoreRulesSignature()).toBe("");
    });

    it("prunes excluded records via pruneExcludedRecords() and cleans up case-insensitive index", () => {
        const { adapter } = createMockAdapter();
        const store: SyncStateStore = new SyncStateStore(
            adapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR
        );

        const recordsToSeed: SyncStateRecord[] = [
            {
                etag: "e-dir",
                isDirectory: true,
                lastSyncTime: 1000,
                localMtime: 1000,
                path: "Assets",
                remoteMtime: 1000,
                size: 0
            },
            {
                etag: "e-img",
                isDirectory: false,
                lastSyncTime: 1000,
                localMtime: 1000,
                path: "Assets/Photo.png",
                remoteMtime: 1000,
                size: 500
            },
            {
                etag: "e-pdf",
                isDirectory: false,
                lastSyncTime: 1000,
                localMtime: 1000,
                path: "Docs/Report.PDF",
                remoteMtime: 1000,
                size: 1200
            },
            {
                etag: "e-note",
                isDirectory: false,
                lastSyncTime: 1000,
                localMtime: 1000,
                path: "Notes/Keep.md",
                remoteMtime: 1000,
                size: 50
            }
        ];
        for (const rec of recordsToSeed) {
            store.upsertRecord(rec);
        }

        // With no custom matchers, none of the valid records are pruned
        expect(store.pruneExcludedRecords()).toBe(0);
        expect(store.pruneExcludedRecords([])).toBe(0);
        expect(Object.keys(store.getAll())).toHaveLength(4);

        const matchers: ReadonlyArray<CompiledIgnoreRule> =
            util.compileIgnorePatterns(["Assets/**\n*.pdf"]);
        const removed: number = store.pruneExcludedRecords(matchers);
        expect(removed).toBe(3);

        // Case-insensitive lookup and getAll() must reflect pruned state cleanly
        expect(store.getRecord("assets")).toBeUndefined();
        expect(store.getRecord("assets/photo.png")).toBeUndefined();
        expect(store.getRecord("docs/report.pdf")).toBeUndefined();
        expect(store.getRecord("notes/keep.md")?.etag).toBe("e-note");
        expect(Object.keys(store.getAll())).toEqual(["Notes/Keep.md"]);

        // Second call is idempotent
        expect(store.pruneExcludedRecords(matchers)).toBe(0);
    });

    it("persists, validates, omits zero, and resets maxFileSizeMB safely", async () => {
        const { adapter, files } = createMockAdapter();
        const store: SyncStateStore = new SyncStateStore(
            adapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR
        );

        expect(store.getMaxFileSizeMB()).toBe(0);
        await store.save();
        const emptyJson: Record<string, unknown> = JSON.parse(
            files.get(SYNC_STATE_FILE_PATH) ?? "{}"
        ) as Record<string, unknown>;
        expect(Object.hasOwn(emptyJson, "maxFileSizeMB")).toBe(false);

        store.setMaxFileSizeMB(25);
        expect(store.getMaxFileSizeMB()).toBe(25);
        await store.save();

        const savedJson: Record<string, unknown> = JSON.parse(
            files.get(SYNC_STATE_FILE_PATH) ?? "{}"
        ) as Record<string, unknown>;
        expect(savedJson.maxFileSizeMB).toBe(25);

        const reloaded: SyncStateStore = new SyncStateStore(
            adapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR
        );
        const loaded: SyncStateData = await reloaded.load();
        expect(loaded.maxFileSizeMB).toBe(25);
        expect(reloaded.getMaxFileSizeMB()).toBe(25);

        // Boundary values 1 and 1024 persist cleanly
        for (const validLimit of [1, 1024]) {
            reloaded.setMaxFileSizeMB(validLimit);
            expect(reloaded.getMaxFileSizeMB()).toBe(validLimit);
            await reloaded.save();
            const verifyStore: SyncStateStore = new SyncStateStore(
                adapter,
                SYNC_STATE_FILE_PATH,
                TEST_CONFIG_DIR
            );
            const verifiedData: SyncStateData = await verifyStore.load();
            expect(verifiedData.maxFileSizeMB).toBe(validLimit);
            expect(verifyStore.getMaxFileSizeMB()).toBe(validLimit);
        }

        // Setting 0 omits maxFileSizeMB from saved JSON and loaded SyncStateData
        reloaded.setMaxFileSizeMB(0);
        expect(reloaded.getMaxFileSizeMB()).toBe(0);
        await reloaded.save();
        const zeroJson: Record<string, unknown> = JSON.parse(
            files.get(SYNC_STATE_FILE_PATH) ?? "{}"
        ) as Record<string, unknown>;
        expect(Object.hasOwn(zeroJson, "maxFileSizeMB")).toBe(false);
        const loadedZero: SyncStateData = await reloaded.load();
        expect(loadedZero.maxFileSizeMB).toBeUndefined();
        expect(Object.hasOwn(loadedZero, "maxFileSizeMB")).toBe(false);
        expect(reloaded.getMaxFileSizeMB()).toBe(0);

        // Invalid or out-of-range values sanitize to 0 on setter
        for (const badVal of [
            0,
            -1,
            12.5,
            1025,
            Number.NaN,
            Number.POSITIVE_INFINITY,
            "10" as unknown as number,
            null as unknown as number
        ]) {
            reloaded.setMaxFileSizeMB(50);
            reloaded.setMaxFileSizeMB(badVal);
            expect(
                reloaded.getMaxFileSizeMB(),
                `bad maxFileSizeMB ${String(badVal)} must sanitize to 0`
            ).toBe(0);
        }

        // Invalid or out-of-range values sanitize to 0 and omit property on load()
        for (const badRaw of [0, -1, 12.5, 1025, "10", null, {}]) {
            files.set(
                SYNC_STATE_FILE_PATH,
                JSON.stringify({
                    maxFileSizeMB: badRaw,
                    records: {},
                    version: 1
                })
            );
            const loadedBad: SyncStateData = await reloaded.load();
            expect(loadedBad.maxFileSizeMB).toBeUndefined();
            expect(Object.hasOwn(loadedBad, "maxFileSizeMB")).toBe(false);
            expect(reloaded.getMaxFileSizeMB()).toBe(0);
        }

        // clear() and resetForRemoteTarget() reset maxFileSizeMB to 0
        reloaded.setMaxFileSizeMB(100);
        await reloaded.clear();
        expect(reloaded.getMaxFileSizeMB()).toBe(0);
        const clearedJson: Record<string, unknown> = JSON.parse(
            files.get(SYNC_STATE_FILE_PATH) ?? "{}"
        ) as Record<string, unknown>;
        expect(Object.hasOwn(clearedJson, "maxFileSizeMB")).toBe(false);

        reloaded.setMaxFileSizeMB(100);
        reloaded.resetForRemoteTarget(
            "https://cloud.example.com/remote.php/dav/files/alice/VaultB"
        );
        expect(reloaded.getMaxFileSizeMB()).toBe(0);
    });

    it("serializes load()/clear()/save(), recovers from parent-dir deletion, rejects future schema versions, and exposes non-cloning queries", async () => {
        const { adapter, dirs, files } = createMockAdapter();
        const readGate: { release: (() => void) | null } = { release: null };
        const originalRead = adapter.read.bind(adapter);
        let pauseNextRead: boolean = false;
        adapter.read = vi.fn(async (targetPath: string): Promise<string> => {
            if (pauseNextRead) {
                pauseNextRead = false;
                await new Promise<void>((resolve) => {
                    readGate.release = resolve;
                });
            }
            return originalRead(targetPath);
        });

        const store: SyncStateStore = new SyncStateStore(
            adapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR
        );
        store.upsertRecord({
            etag: "e1",
            isDirectory: false,
            lastSyncTime: 1000,
            localMtime: 1000,
            path: "Notes/A.md",
            remoteMtime: 1000,
            size: 10
        });
        await store.save();

        // 1. Overlapping load() then clear() executes FIFO so stale load never clobbers clear
        pauseNextRead = true;
        const loadPromise: Promise<SyncStateData> = store.load();
        await Promise.resolve();
        await Promise.resolve();
        const clearPromise: Promise<void> = store.clear();
        await Promise.resolve();
        readGate.release?.();
        await Promise.all([loadPromise, clearPromise]);
        expect(store.getAll()).toEqual({});

        // 2. External removal of plugin dir resets parentDir cache on write failure so next save recreates dir
        const originalWrite = adapter.write.bind(adapter);
        let failOnceOnMissingDir: boolean = true;
        adapter.write = vi.fn(
            async (targetPath: string, data: string): Promise<void> => {
                if (
                    failOnceOnMissingDir &&
                    !dirs.has(`${TEST_CONFIG_DIR}/plugins/vaultdav`)
                ) {
                    failOnceOnMissingDir = false;
                    throw new Error("ENOENT: parent dir missing");
                }
                return originalWrite(targetPath, data);
            }
        );
        dirs.delete(`${TEST_CONFIG_DIR}/plugins/vaultdav`);
        store.upsertRecord({
            etag: "dir-e1",
            isDirectory: true,
            lastSyncTime: 2000,
            localMtime: 2000,
            path: "Notes",
            remoteMtime: 2000,
            size: 0
        });
        store.upsertRecord({
            etag: "e2",
            isDirectory: false,
            lastSyncTime: 2000,
            localMtime: 2000,
            path: "Notes/B.md",
            remoteMtime: 2000,
            size: 20
        });
        await expect(store.save()).rejects.toThrow(/ENOENT/);
        await store.save();
        expect(dirs.has(`${TEST_CONFIG_DIR}/plugins/vaultdav`)).toBe(true);

        // 3. Non-cloning query helpers
        expect(store.hasDescendants("Notes")).toBe(true);
        expect(store.hasDescendants("Other")).toBe(false);
        expect(store.clearDirectoryEtag("Notes")).toBe(true);
        expect(store.getRecord("Notes")?.etag).toBe("");
        expect(store.clearDirectoryEtag("Notes")).toBe(false);

        // 4. Future incompatible schema version resets cleanly
        const warnSpy = vi
            .spyOn(log, "warn")
            .mockImplementation((): void => undefined);
        try {
            files.set(
                SYNC_STATE_FILE_PATH,
                JSON.stringify({
                    records: {
                        "Notes/Future.md": {
                            etag: "f1",
                            isDirectory: false,
                            lastSyncTime: 1000,
                            localMtime: 1000,
                            path: "Notes/Future.md",
                            remoteMtime: 1000,
                            size: 1
                        }
                    },
                    version: 99
                })
            );
            const futureLoaded: SyncStateData = await store.load();
            expect(futureLoaded.records).toEqual({});
        } finally {
            warnSpy.mockRestore();
        }
    });

    it("enforces atomic write-before-mutate in clear(), strict schema version & boolean/ETag hardening, O(1) hasDescendants(), and loadMetadata()", async () => {
        const { adapter, files } = createMockAdapter();
        const store: SyncStateStore = new SyncStateStore(
            adapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR
        );

        // 1. Atomic write-before-mutate on clear()
        store.setRemoteTarget(
            "https://cloud.example.com/remote.php/dav/files/alice/Vault"
        );
        store.setIgnoreRulesSignature("v1:1:abcdef");
        store.setMaxFileSizeMB(20);
        store.setSyncsSinceFullWalk(3);
        store.upsertRecord({
            etag: "etag-keep",
            isDirectory: false,
            lastSyncTime: 1000,
            localMtime: 1000,
            path: "Notes/Sub/Keep.md",
            remoteMtime: 1000,
            size: 42
        });
        await store.save();

        vi.spyOn(adapter, "write").mockRejectedValueOnce(
            new Error("EIO: clear write failed")
        );
        await expect(store.clear()).rejects.toThrow("EIO: clear write failed");
        expect(store.getRecord("Notes/Sub/Keep.md")?.etag).toBe("etag-keep");
        expect(store.getRemoteTarget()).toBe(
            "https://cloud.example.com/remote.php/dav/files/alice/Vault"
        );
        expect(store.getIgnoreRulesSignature()).toBe("v1:1:abcdef");
        expect(store.getMaxFileSizeMB()).toBe(20);
        expect(store.getSyncsSinceFullWalk()).toBe(3);
        expect(store.hasDescendants("Notes")).toBe(true);
        expect(store.hasDescendants("Notes/Sub")).toBe(true);

        // 2. loadMetadata() loads internal records and returns metadata envelope without records property
        const metaStore: SyncStateStore = new SyncStateStore(
            adapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR
        );
        const metadata: SyncStateMetadata = await metaStore.loadMetadata();
        expect(metadata).toEqual({
            ignoreRulesSignature: "v1:1:abcdef",
            maxFileSizeMB: 20,
            remoteTarget:
                "https://cloud.example.com/remote.php/dav/files/alice/Vault",
            syncsSinceFullWalk: 3,
            version: 1
        });
        expect(Object.hasOwn(metadata, "records")).toBe(false);
        expect(metaStore.getRecord("Notes/Sub/Keep.md")?.etag).toBe("etag-keep");
        expect(metaStore.hasDescendants("Notes")).toBe(true);
        expect(metaStore.hasDescendants("Notes/Sub")).toBe(true);
        expect(metaStore.hasDescendants("Note")).toBe(false);

        // 3. Strict schema version validation rejects 0, -1, 1.5, "1", null, 2
        const warnSpy = vi
            .spyOn(log, "warn")
            .mockImplementation((): void => undefined);
        try {
            for (const badVersion of [0, -1, 1.5, "1", null, 2]) {
                files.set(
                    SYNC_STATE_FILE_PATH,
                    JSON.stringify({
                        records: {
                            "Notes/Valid.md": {
                                etag: "v1",
                                isDirectory: false,
                                lastSyncTime: 1000,
                                localMtime: 1000,
                                path: "Notes/Valid.md",
                                remoteMtime: 1000,
                                size: 5
                            }
                        },
                        version: badVersion
                    })
                );
                const badLoaded: SyncStateData = await metaStore.load();
                expect(
                    badLoaded.records,
                    `version ${JSON.stringify(badVersion)} must reset state`
                ).toEqual({});
            }

            // Omitted version (undefined) remains supported
            files.set(
                SYNC_STATE_FILE_PATH,
                JSON.stringify({
                    records: {
                        "Notes/Legacy.md": {
                            etag: "legacy-e1",
                            isDirectory: false,
                            lastSyncTime: 1000,
                            localMtime: 1000,
                            path: "Notes/Legacy.md",
                            remoteMtime: 1000,
                            size: 5
                        }
                    }
                })
            );
            const legacyLoaded: SyncStateData = await metaStore.load();
            expect(legacyLoaded.records["Notes/Legacy.md"]?.etag).toBe(
                "legacy-e1"
            );
        } finally {
            warnSpy.mockRestore();
        }

        // 4. Strict boolean isDirectory and ETag control-char / >512-char rejection
        const valid512Etag: string = "e".repeat(512);
        const oversized513Etag: string = "e".repeat(513);
        files.set(
            SYNC_STATE_FILE_PATH,
            JSON.stringify({
                records: {
                    "Notes/BoolStr.md": {
                        etag: "ok",
                        isDirectory: "false",
                        lastSyncTime: 1000,
                        localMtime: 1000,
                        path: "Notes/BoolStr.md",
                        remoteMtime: 1000,
                        size: 1
                    },
                    "Notes/CtrlEtag.md": {
                        etag: "bad\netag",
                        isDirectory: true,
                        lastSyncTime: 1000,
                        localMtime: 1000,
                        path: "Notes/CtrlEtag.md",
                        remoteMtime: 1000,
                        size: 0
                    },
                    "Notes/LongEtag.md": {
                        etag: oversized513Etag,
                        isDirectory: false,
                        lastSyncTime: 1000,
                        localMtime: 1000,
                        path: "Notes/LongEtag.md",
                        remoteMtime: 1000,
                        size: 1
                    },
                    "Notes/MaxEtag.md": {
                        etag: valid512Etag,
                        isDirectory: false,
                        lastSyncTime: 1000,
                        localMtime: 1000,
                        path: "Notes/MaxEtag.md",
                        remoteMtime: 1000,
                        size: 1
                    }
                },
                version: 1
            })
        );
        await metaStore.load();
        expect(metaStore.getRecord("Notes/BoolStr.md")?.isDirectory).toBe(false);
        expect(metaStore.getRecord("Notes/CtrlEtag.md")?.isDirectory).toBe(true);
        expect(metaStore.getRecord("Notes/CtrlEtag.md")?.etag).toBe("");
        expect(metaStore.getRecord("Notes/LongEtag.md")?.etag).toBe("");
        expect(metaStore.getRecord("Notes/MaxEtag.md")?.etag).toBe(valid512Etag);

        // 5. O(1) hasDescendants accuracy across case-only overwrite, removeRecord, pruneExcludedRecords, and reset
        await metaStore.clear();
        expect(metaStore.hasDescendants("Notes")).toBe(false);
        metaStore.upsertRecord({
            etag: "e1",
            isDirectory: false,
            lastSyncTime: 1000,
            localMtime: 1000,
            path: "Deep/Nested/File.md",
            remoteMtime: 1000,
            size: 10
        });
        metaStore.upsertRecord({
            etag: "e2",
            isDirectory: false,
            lastSyncTime: 1000,
            localMtime: 1000,
            path: "deep/nested/file.md",
            remoteMtime: 1000,
            size: 10
        });
        expect(metaStore.hasDescendants("Deep")).toBe(true);
        expect(metaStore.hasDescendants("Deep/Nested")).toBe(true);
        metaStore.removeRecord("DEEP/NESTED/FILE.MD");
        expect(metaStore.hasDescendants("Deep/Nested")).toBe(false);
        expect(metaStore.hasDescendants("Deep")).toBe(false);

        metaStore.upsertRecord({
            etag: "e3",
            isDirectory: false,
            lastSyncTime: 1000,
            localMtime: 1000,
            path: "Assets/Img/Pic.png",
            remoteMtime: 1000,
            size: 10
        });
        expect(metaStore.hasDescendants("Assets")).toBe(true);
        expect(metaStore.hasDescendants("Assets/Img")).toBe(true);
        metaStore.pruneExcludedRecords(util.compileIgnorePatterns(["Assets/**"]));
        expect(metaStore.hasDescendants("Assets")).toBe(false);
        expect(metaStore.hasDescendants("Assets/Img")).toBe(false);
    });

    it("tracks remoteTargetId while omitting default nextcloud in JSON and resetting cleanly", async () => {
        const { adapter, files } = createMockAdapter();
        const store: SyncStateStore = new SyncStateStore(
            adapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR
        );

        expect(store.getRemoteTargetId()).toBe("nextcloud");
        store.setRemoteTarget("https://cloud.example.com/remote.php/dav/files/alice/Vault");
        store.setRemoteTargetId("nextcloud");
        await store.save();

        const rawDefault: string = files.get(SYNC_STATE_FILE_PATH) ?? "{}";
        const parsedDefault: Record<string, unknown> = JSON.parse(rawDefault) as Record<
            string,
            unknown
        >;
        expect(Object.hasOwn(parsedDefault, "remoteTargetId")).toBe(false);

        // Persist "webdav" and reload
        store.setRemoteTargetId("webdav");
        await store.save();
        const parsedWebDav: Record<string, unknown> = JSON.parse(
            files.get(SYNC_STATE_FILE_PATH) ?? "{}"
        ) as Record<string, unknown>;
        expect(parsedWebDav.remoteTargetId).toBe("webdav");

        const reloaded: SyncStateStore = new SyncStateStore(
            adapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR
        );
        const loadedData: SyncStateData = await reloaded.load();
        expect(loadedData.remoteTargetId).toBe("webdav");
        expect(reloaded.getRemoteTargetId()).toBe("webdav");
        const metadata: SyncStateMetadata = await reloaded.loadMetadata();
        expect(metadata.remoteTargetId).toBe("webdav");

        // Invalid persisted remoteTargetId sanitizes to "nextcloud"
        files.set(
            SYNC_STATE_FILE_PATH,
            JSON.stringify({
                records: {},
                remoteTarget: "https://dav.example.com/Vault",
                remoteTargetId: "unknown-target",
                version: 1
            })
        );
        const sanitizedLoad: SyncStateData = await reloaded.load();
        expect(reloaded.getRemoteTargetId()).toBe("nextcloud");
        expect("remoteTargetId" in sanitizedLoad).toBe(false);

        // resetForRemoteTarget sets targetId when target is valid and resets to default when empty/invalid
        reloaded.resetForRemoteTarget("https://dav.example.com/Vault", "webdav");
        expect(reloaded.getRemoteTarget()).toBe("https://dav.example.com/Vault");
        expect(reloaded.getRemoteTargetId()).toBe("webdav");

        reloaded.resetForRemoteTarget("", "webdav");
        expect(reloaded.getRemoteTarget()).toBe("");
        expect(reloaded.getRemoteTargetId()).toBe("nextcloud");

        reloaded.resetForRemoteTarget("https://dav.example.com/Vault", "webdav");
        reloaded.resetForRemoteTarget("ftp://invalid.example.com", "webdav");
        expect(reloaded.getRemoteTarget()).toBe("");
        expect(reloaded.getRemoteTargetId()).toBe("nextcloud");

        // clear() resets remoteTargetId
        reloaded.setRemoteTarget("https://dav.example.com/Vault");
        reloaded.setRemoteTargetId("webdav");
        await reloaded.clear();
        expect(reloaded.getRemoteTargetId()).toBe("nextcloud");

        // Failed load() resets remoteTargetId
        reloaded.setRemoteTarget("https://dav.example.com/Vault");
        reloaded.setRemoteTargetId("webdav");
        files.set(SYNC_STATE_FILE_PATH, "{invalid-json");
        const warnSpy = vi.spyOn(log, "warn").mockImplementation((): void => undefined);
        try {
            await reloaded.load();
        } finally {
            warnSpy.mockRestore();
        }
        expect(reloaded.getRemoteTargetId()).toBe("nextcloud");
    });

    it("persists, clones, and reloads valid remoteFileId on files while omitting invalid, oversized, control-char, or directory IDs and supporting legacy state", async () => {
        const { adapter, files } = createMockAdapter();
        const store: SyncStateStore = new SyncStateStore(
            adapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR
        );

        store.upsertRecord({
            etag: "e-file",
            isDirectory: false,
            lastSyncTime: 1000,
            localMtime: 1000,
            path: "Notes/Alpha.md",
            remoteFileId: "  12345_abc-9  ",
            remoteMtime: 1000,
            size: 42
        });
        store.upsertRecord({
            etag: "e-dir",
            isDirectory: true,
            lastSyncTime: 1000,
            localMtime: 1000,
            path: "Notes",
            remoteFileId: "dir-id-must-omit",
            remoteMtime: 1000,
            size: 0
        });
        store.upsertRecord({
            etag: "e-empty",
            isDirectory: false,
            lastSyncTime: 1000,
            localMtime: 1000,
            path: "Notes/NoId.md",
            remoteFileId: "",
            remoteMtime: 1000,
            size: 10
        });
        store.upsertRecord({
            etag: "e-bad-ctrl",
            isDirectory: false,
            lastSyncTime: 1000,
            localMtime: 1000,
            path: "Notes/CtrlId.md",
            remoteFileId: "123\n",
            remoteMtime: 1000,
            size: 10
        });
        store.upsertRecord({
            etag: "e-too-long",
            isDirectory: false,
            lastSyncTime: 1000,
            localMtime: 1000,
            path: "Notes/LongId.md",
            remoteFileId: "a".repeat(65),
            remoteMtime: 1000,
            size: 10
        });
        store.upsertRecord({
            etag: "e-slash",
            isDirectory: false,
            lastSyncTime: 1000,
            localMtime: 1000,
            path: "Notes/SlashId.md",
            remoteFileId: "bad/id",
            remoteMtime: 1000,
            size: 10
        });

        const fileRec: SyncStateRecord | undefined =
            store.getRecord("Notes/Alpha.md");
        expect(fileRec?.remoteFileId).toBe("12345_abc-9");
        // Mutating cloned return value must not mutate internal store
        if (fileRec !== undefined) {
            fileRec.remoteFileId = "mutated";
        }
        expect(store.getRecord("Notes/Alpha.md")?.remoteFileId).toBe(
            "12345_abc-9"
        );

        const dirRec: SyncStateRecord | undefined = store.getRecord("Notes");
        expect(dirRec?.remoteFileId).toBeUndefined();
        expect(Object.hasOwn(dirRec ?? {}, "remoteFileId")).toBe(false);

        for (const omittedPath of [
            "Notes/NoId.md",
            "Notes/CtrlId.md",
            "Notes/LongId.md",
            "Notes/SlashId.md"
        ]) {
            const rec: SyncStateRecord | undefined = store.getRecord(omittedPath);
            expect(rec?.remoteFileId, omittedPath).toBeUndefined();
            expect(Object.hasOwn(rec ?? {}, "remoteFileId"), omittedPath).toBe(
                false
            );
        }

        await store.save();
        const savedJson: { records: Record<string, Record<string, unknown>> } =
            JSON.parse(files.get(SYNC_STATE_FILE_PATH) ?? "{}") as {
                records: Record<string, Record<string, unknown>>;
            };
        expect(savedJson.records["Notes/Alpha.md"]?.remoteFileId).toBe(
            "12345_abc-9"
        );
        expect(Object.hasOwn(savedJson.records["Notes"] ?? {}, "remoteFileId")).toBe(
            false
        );
        expect(
            Object.hasOwn(savedJson.records["Notes/NoId.md"] ?? {}, "remoteFileId")
        ).toBe(false);

        // Reload from disk preserves valid remoteFileId and strips tampered/legacy values
        files.set(
            SYNC_STATE_FILE_PATH,
            JSON.stringify({
                records: {
                    "Notes/Alpha.md": {
                        etag: "e-file",
                        isDirectory: false,
                        lastSyncTime: 1000,
                        localMtime: 1000,
                        path: "Notes/Alpha.md",
                        remoteFileId: "998877",
                        remoteMtime: 1000,
                        size: 42
                    },
                    "Notes/Legacy.md": {
                        etag: "e-legacy",
                        isDirectory: false,
                        lastSyncTime: 1000,
                        localMtime: 1000,
                        path: "Notes/Legacy.md",
                        remoteMtime: 1000,
                        size: 12
                    },
                    "Notes/Tampered.md": {
                        etag: "e-tampered",
                        isDirectory: false,
                        lastSyncTime: 1000,
                        localMtime: 1000,
                        path: "Notes/Tampered.md",
                        remoteFileId: "bad\x00id",
                        remoteMtime: 1000,
                        size: 12
                    },
                    "Notes/Dir": {
                        etag: "e-dir",
                        isDirectory: true,
                        lastSyncTime: 1000,
                        localMtime: 1000,
                        path: "Notes/Dir",
                        remoteFileId: "777",
                        remoteMtime: 1000,
                        size: 0
                    }
                },
                version: 1
            })
        );
        const reloaded: SyncStateStore = new SyncStateStore(
            adapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR
        );
        const loaded: SyncStateData = await reloaded.load();
        expect(loaded.records["Notes/Alpha.md"]?.remoteFileId).toBe("998877");
        expect(loaded.records["Notes/Legacy.md"]?.remoteFileId).toBeUndefined();
        expect(
            Object.hasOwn(loaded.records["Notes/Legacy.md"] ?? {}, "remoteFileId")
        ).toBe(false);
        expect(
            loaded.records["Notes/Tampered.md"]?.remoteFileId
        ).toBeUndefined();
        expect(loaded.records["Notes/Dir"]?.remoteFileId).toBeUndefined();
    });

    it("persists allowlisted config records and v2 ignoreRulesSignature, updates live via setConfigSyncOptions(), and prunes disabled categories non-destructively", async () => {
        const { adapter } = createMockAdapter();
        const appearanceEnabled: ConfigSyncOptions = {
            syncConfigAppearance: true,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false
        };
        const store: SyncStateStore = new SyncStateStore(
            adapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR,
            appearanceEnabled
        );
        const sig: string = util.computeIgnoreRulesSignature(
            [],
            appearanceEnabled
        );
        store.setIgnoreRulesSignature(sig);
        store.upsertRecord({
            etag: "e-app",
            isDirectory: false,
            lastSyncTime: 1000,
            localMtime: 1000,
            path: ".obsidian/appearance.json",
            remoteMtime: 1000,
            size: 16
        });
        store.upsertRecord({
            etag: "e-snip",
            isDirectory: false,
            lastSyncTime: 1000,
            localMtime: 1000,
            path: ".obsidian/snippets/custom.css",
            remoteMtime: 1000,
            size: 32
        });
        // Hard-denied and disabled-category paths must be ignored on upsert
        store.upsertRecord({
            etag: "e-secret",
            isDirectory: false,
            lastSyncTime: 1000,
            localMtime: 1000,
            path: ".obsidian/plugins/vaultdav/data.json",
            remoteMtime: 1000,
            size: 50
        });
        store.upsertRecord({
            etag: "e-hotkeys",
            isDirectory: false,
            lastSyncTime: 1000,
            localMtime: 1000,
            path: ".obsidian/hotkeys.json",
            remoteMtime: 1000,
            size: 20
        });
        store.upsertRecord({
            etag: "e-note",
            isDirectory: false,
            lastSyncTime: 1000,
            localMtime: 1000,
            path: "Notes/a.md",
            remoteMtime: 1000,
            size: 10
        });
        await store.save();

        // Reloading with appearanceEnabled restores allowlisted config records and v2 signature
        const reloadedEnabled: SyncStateStore = new SyncStateStore(
            adapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR,
            appearanceEnabled
        );
        const loadedEnabled: SyncStateData = await reloadedEnabled.load();
        expect(loadedEnabled.ignoreRulesSignature).toBe(sig);
        expect(loadedEnabled.records[".obsidian/appearance.json"]?.etag).toBe(
            "e-app"
        );
        expect(
            loadedEnabled.records[".obsidian/snippets/custom.css"]?.etag
        ).toBe("e-snip");
        expect(
            loadedEnabled.records[".obsidian/plugins/vaultdav/data.json"]
        ).toBeUndefined();
        expect(loadedEnabled.records[".obsidian/hotkeys.json"]).toBeUndefined();
        expect(reloadedEnabled.getRecord(".obsidian/appearance.json")?.etag).toBe(
            "e-app"
        );

        // Live setConfigSyncOptions(disabled) hides records from getRecord and prunes them via pruneExcludedRecords()
        reloadedEnabled.setConfigSyncOptions(util.DEFAULT_CONFIG_SYNC_OPTIONS);
        expect(
            reloadedEnabled.getRecord(".obsidian/appearance.json")
        ).toBeUndefined();
        const prunedCount: number = reloadedEnabled.pruneExcludedRecords();
        expect(prunedCount).toBe(2);
        expect(Object.keys(reloadedEnabled.getAll())).toEqual(["Notes/a.md"]);

        // Reloading from disk after disabling category drops disabled config records cleanly on load()
        const reloadedDisabled: SyncStateStore = new SyncStateStore(
            adapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR
        );
        const loadedDisabled: SyncStateData = await reloadedDisabled.load();
        expect(Object.keys(loadedDisabled.records)).toEqual(["Notes/a.md"]);
    });

    it("guards new inserts against MAX_STATE_RECORDS while allowing updates and serializes ensureParentDirectory() through queue", async () => {
        const { adapter, dirs } = createMockAdapter();
        const store: SyncStateStore = new SyncStateStore(
            adapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR
        );

        // 1. ensureParentDirectory() must serialize with save() through this.queue
        const writeGate: { release: (() => void) | null } = { release: null };
        const originalWrite = adapter.write.bind(adapter);
        const eventsOrder: string[] = [];
        await store.ensureParentDirectory();
        dirs.delete(`${TEST_CONFIG_DIR}/plugins/vaultdav`);
        adapter.write = vi.fn(async (): Promise<void> => {
            eventsOrder.push("write-start");
            await new Promise<void>((resolve) => {
                writeGate.release = resolve;
            });
            eventsOrder.push("write-fail");
            throw new Error("ENOENT: parent missing");
        });
        const originalMkdir = adapter.mkdir.bind(adapter);
        adapter.mkdir = vi.fn(async (targetPath: string): Promise<void> => {
            eventsOrder.push(`mkdir:${targetPath}`);
            await originalMkdir(targetPath);
        });

        const failingSave: Promise<void> = store.save();
        await Promise.resolve();
        await Promise.resolve();
        // Queue ensureParentDirectory() while save() is in-flight; must wait for save() failure + reset
        const queuedEnsure: Promise<void> = store.ensureParentDirectory();
        await Promise.resolve();
        expect(eventsOrder).toEqual(["write-start"]);

        writeGate.release?.();
        await expect(failingSave).rejects.toThrow("ENOENT: parent missing");
        await queuedEnsure;
        expect(eventsOrder).toEqual([
            "write-start",
            "write-fail",
            `mkdir:${TEST_CONFIG_DIR}/plugins/vaultdav`
        ]);
        adapter.write = originalWrite;

        // 2. Guard new inserts at MAX_STATE_RECORDS (200_000) without blocking updates
        const warnSpy = vi
            .spyOn(log, "warn")
            .mockImplementation((): void => undefined);
        try {
            const limit: number = util.MAX_WALK_ITEMS * 2;
            const cappedStore: SyncStateStore = new SyncStateStore(
                adapter,
                SYNC_STATE_FILE_PATH,
                TEST_CONFIG_DIR
            );
            for (let i: number = 0; i < limit; i += 1) {
                cappedStore.upsertRecord({
                    etag: "e",
                    isDirectory: false,
                    lastSyncTime: 1000,
                    localMtime: 1000,
                    path: `d/${i}`,
                    remoteMtime: 1000,
                    size: 1
                });
            }
            expect(warnSpy).not.toHaveBeenCalled();

            // 200_001st new insert must be refused and log a warning
            cappedStore.upsertRecord({
                etag: "overflow",
                isDirectory: false,
                lastSyncTime: 2000,
                localMtime: 2000,
                path: "Overflow/Extra.md",
                remoteMtime: 2000,
                size: 5
            });
            expect(warnSpy).toHaveBeenCalledTimes(1);
            expect(cappedStore.getRecord("Overflow/Extra.md")).toBeUndefined();
            expect(cappedStore.hasDescendants("Overflow")).toBe(false);

            // Existing record update (including case-only change) must still succeed
            cappedStore.upsertRecord({
                etag: "updated-0",
                isDirectory: false,
                lastSyncTime: 3000,
                localMtime: 3000,
                path: "D/0",
                remoteMtime: 3000,
                size: 9
            });
            expect(cappedStore.getRecord("d/0")?.etag).toBe("updated-0");
            expect(cappedStore.getRecord("d/0")?.path).toBe("D/0");
            expect(warnSpy).toHaveBeenCalledTimes(1);
        } finally {
            warnSpy.mockRestore();
        }
    });

    it("rejects oversized save() payloads exceeding MAX_FILE_SIZE_BYTES without overwriting disk or double-stringifying (BUG-11)", async () => {
        const { adapter, files } = createMockAdapter();
        const store: SyncStateStore = new SyncStateStore(
            adapter,
            SYNC_STATE_FILE_PATH,
            TEST_CONFIG_DIR
        );

        store.upsertRecord({
            etag: "etag-initial",
            isDirectory: false,
            lastSyncTime: 1000,
            localMtime: 1000,
            path: "Notes/Initial.md",
            remoteMtime: 1000,
            size: 42
        });
        await store.save();
        const initialOnDisk: string = files.get(SYNC_STATE_FILE_PATH) ?? "";
        expect(initialOnDisk).toContain("etag-initial");

        const writeSpy = vi.spyOn(adapter, "write");

        // 1. Oversized ASCII payload (> MAX_FILE_SIZE_BYTES) fails fast before adapter.write()
        const oversizedAscii: string = "x".repeat(MAX_FILE_SIZE_BYTES + 1);
        const stringifySpy = vi
            .spyOn(JSON, "stringify")
            .mockReturnValueOnce(oversizedAscii);
        try {
            await expect(store.save()).rejects.toThrow(
                `Sync state size (${MAX_FILE_SIZE_BYTES + 1} bytes) exceeds maximum allowed file size (${MAX_FILE_SIZE_BYTES} bytes)`
            );
            expect(writeSpy).not.toHaveBeenCalled();
            expect(stringifySpy).toHaveBeenCalledTimes(1);
            expect(files.get(SYNC_STATE_FILE_PATH)).toBe(initialOnDisk);
        } finally {
            stringifySpy.mockRestore();
        }

        // 2. Oversized multibyte UTF-8 payload (char length < MAX_FILE_SIZE_BYTES, UTF-8 bytes > MAX_FILE_SIZE_BYTES) fails fast
        const multibyteCount: number = Math.floor(MAX_FILE_SIZE_BYTES / 3) + 1;
        const oversizedUtf8: string = "€".repeat(multibyteCount);
        const expectedUtf8Bytes: number = multibyteCount * 3;
        expect(oversizedUtf8.length).toBeLessThan(MAX_FILE_SIZE_BYTES);
        expect(expectedUtf8Bytes).toBeGreaterThan(MAX_FILE_SIZE_BYTES);

        const utf8StringifySpy = vi
            .spyOn(JSON, "stringify")
            .mockReturnValueOnce(oversizedUtf8);
        try {
            await expect(store.save()).rejects.toThrow(
                `Sync state size (${expectedUtf8Bytes} bytes) exceeds maximum allowed file size (${MAX_FILE_SIZE_BYTES} bytes)`
            );
            expect(writeSpy).not.toHaveBeenCalled();
            expect(utf8StringifySpy).toHaveBeenCalledTimes(1);
            expect(files.get(SYNC_STATE_FILE_PATH)).toBe(initialOnDisk);
        } finally {
            utf8StringifySpy.mockRestore();
        }

        // 3. Subsequent normal save succeeds (queue not poisoned) and stringifies exactly once
        store.upsertRecord({
            etag: "etag-after-reject",
            isDirectory: false,
            lastSyncTime: 2000,
            localMtime: 2000,
            path: "Notes/AfterReject.md",
            remoteMtime: 2000,
            size: 99
        });
        const normalStringifySpy = vi.spyOn(JSON, "stringify");
        try {
            await store.save();
            expect(writeSpy).toHaveBeenCalledTimes(1);
            expect(normalStringifySpy).toHaveBeenCalledTimes(1);
            expect(files.get(SYNC_STATE_FILE_PATH)).toContain(
                "etag-after-reject"
            );
        } finally {
            normalStringifySpy.mockRestore();
        }
    });
});
