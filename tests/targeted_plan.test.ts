import type { DataAdapter, ListedFiles, Stat, Vault } from "obsidian";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../src/settings_schema";
import { SyncEngine } from "../src/sync/engine";
import { executePlan } from "../src/sync/plan_executor";
import {
    executeDirCreationPhase,
    executeDirDeletionPhase,
    executeFileDeletionPhase,
    type PlanExecutionIndexes,
    type PlanExecutorRuntime
} from "../src/sync/plan_phases";
import { SyncStateStore } from "../src/sync/state";
import {
    runTargetedSync,
    type RunTargetedSyncRuntime
} from "../src/sync/targeted";
import {
    ensureRemoteAncestors,
    executeTargetedCaseOnlyDirDelete,
    executeTargetedConflict,
    executeTargetedCreateOrModify,
    executeTargetedDelete
} from "../src/sync/targeted_events";
import { tryAtomicTargetedMove } from "../src/sync/targeted_move";
import {
    orderPhase1DirectoryEvents,
    type TargetedSyncEvent
} from "../src/sync/targeted_order";
import { dispatchRemappedTargetedRename } from "../src/sync/targeted_rename";
import {
    type LocalItem,
    type RemoteItem,
    type SyncAction,
    SyncCancelledError,
    type SyncLogEvent,
    type SyncPlan,
    type SyncResult,
    type SyncStateRecord,
    type VaultDavSettings
} from "../src/types";
import { util } from "../src/utilities";
import type { WebDavClient } from "../src/webdav/client";

const TEST_CONFIG_DIR: string = ".obsidian-test";
const TEST_STATE_PATH: string = `${TEST_CONFIG_DIR}/plugins/vaultdav/sync-state.json`;
const TARGET_URL: string =
    "https://cloud.example.com/remote.php/dav/files/alice/Vault";

const BASE_SETTINGS: VaultDavSettings = {
    ...DEFAULT_SETTINGS,
    appPasswordSecret: "secret-id",
    conflictStrategy: "keep_both",
    remoteBaseDir: "Vault",
    url: "https://cloud.example.com",
    syncDirection: "bidirectional",
    username: "alice"
};

function makeEmptyResult(timestamp: number): SyncResult {
    return {
        conflictsResolved: 0,
        deletedLocal: 0,
        deletedRemote: 0,
        downloaded: 0,
        errors: [],
        events: [],
        renamedLocal: 0,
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
            renamedLocal: 0,
            uploaded: 0,
            warnings: 0
        },
        timestamp,
        uploaded: 0
    };
}

function makeLocal(
    path: string,
    mtime: number,
    size: number,
    isDirectory: boolean = false,
    fsPath?: string
): LocalItem {
    return {
        ctime: mtime,
        ...(fsPath !== undefined ? { fsPath } : {}),
        isDirectory,
        mtime,
        path,
        size
    };
}

function makeRemote(
    path: string,
    mtime: number,
    size: number,
    etag: string,
    isDirectory: boolean = false,
    extra?: Partial<RemoteItem>
): RemoteItem {
    return {
        etag,
        href: `/remote.php/dav/files/alice/Vault/${path}`,
        isDirectory,
        mtime,
        path,
        size,
        ...(extra ?? {})
    };
}

function makeMemoryVault(
    initialFiles: Record<string, { content?: Uint8Array; mtime: number }> = {},
    initialDirs: ReadonlyArray<string> = [],
    initialText: Record<string, string> = {}
): {
    adapter: DataAdapter & {
        exists: ReturnType<typeof vi.fn>;
        list: ReturnType<typeof vi.fn>;
        mkdir: ReturnType<typeof vi.fn>;
        read: ReturnType<typeof vi.fn>;
        readBinary: ReturnType<typeof vi.fn>;
        remove: ReturnType<typeof vi.fn>;
        rename: ReturnType<typeof vi.fn>;
        rmdir: ReturnType<typeof vi.fn>;
        stat: ReturnType<typeof vi.fn>;
        write: ReturnType<typeof vi.fn>;
        writeBinary: ReturnType<typeof vi.fn>;
    };
    dirs: Set<string>;
    files: Map<string, { content: Uint8Array; mtime: number }>;
    textFiles: Map<string, string>;
    vault: Vault;
} {
    const files: Map<string, { content: Uint8Array; mtime: number }> = new Map();
    for (const [filePath, entry] of Object.entries(initialFiles)) {
        files.set(filePath, {
            content: entry.content ?? new Uint8Array(0),
            mtime: entry.mtime
        });
    }
    const dirs: Set<string> = new Set<string>(initialDirs);
    const textFiles: Map<string, string> = new Map<string, string>(
        Object.entries(initialText)
    );

    const adapter = {
        exists: vi.fn(async (path: string): Promise<boolean> => {
            return files.has(path) || dirs.has(path) || textFiles.has(path);
        }),
        list: vi.fn(async (dirPath: string): Promise<ListedFiles> => {
            const prefix: string = dirPath === "" ? "" : `${dirPath}/`;
            const listedFiles: string[] = [];
            const listedFolders: string[] = [];
            for (const filePath of files.keys()) {
                if (
                    filePath.startsWith(prefix) &&
                    !filePath.slice(prefix.length).includes("/")
                ) {
                    listedFiles.push(filePath);
                }
            }
            for (const folderPath of dirs) {
                if (
                    folderPath.startsWith(prefix) &&
                    folderPath !== dirPath &&
                    !folderPath.slice(prefix.length).includes("/")
                ) {
                    listedFolders.push(folderPath);
                }
            }
            return { files: listedFiles, folders: listedFolders };
        }),
        mkdir: vi.fn(async (dirPath: string): Promise<void> => {
            dirs.add(dirPath);
        }),
        read: vi.fn(async (filePath: string): Promise<string> => {
            const text: string | undefined = textFiles.get(filePath);
            if (text === undefined) {
                throw new Error(`Missing text file: ${filePath}`);
            }
            return text;
        }),
        readBinary: vi.fn(async (filePath: string): Promise<ArrayBuffer> => {
            const entry = files.get(filePath);
            if (entry === undefined) {
                throw new Error(`Missing binary file: ${filePath}`);
            }
            return entry.content.slice().buffer;
        }),
        remove: vi.fn(async (filePath: string): Promise<void> => {
            files.delete(filePath);
            textFiles.delete(filePath);
        }),
        rename: vi.fn(
            async (oldPath: string, newPath: string): Promise<void> => {
                const entry = files.get(oldPath);
                if (entry === undefined) {
                    throw new Error(`Missing file to rename: ${oldPath}`);
                }
                files.delete(oldPath);
                files.set(newPath, entry);
            }
        ),
        rmdir: vi.fn(async (dirPath: string): Promise<void> => {
            dirs.delete(dirPath);
        }),
        stat: vi.fn(async (path: string): Promise<Stat | null> => {
            const entry = files.get(path);
            if (entry !== undefined) {
                return {
                    ctime: entry.mtime,
                    mtime: entry.mtime,
                    size: entry.content.byteLength,
                    type: "file"
                };
            }
            if (dirs.has(path)) {
                return { ctime: 0, mtime: 0, size: 0, type: "folder" };
            }
            const text: string | undefined = textFiles.get(path);
            if (text !== undefined) {
                return {
                    ctime: 0,
                    mtime: 0,
                    size: new TextEncoder().encode(text).byteLength,
                    type: "file"
                };
            }
            return null;
        }),
        write: vi.fn(
            async (filePath: string, content: string): Promise<void> => {
                textFiles.set(filePath, content);
            }
        ),
        writeBinary: vi.fn(
            async (
                filePath: string,
                data: ArrayBuffer,
                options?: { mtime?: number }
            ): Promise<void> => {
                files.set(filePath, {
                    content: new Uint8Array(data.slice(0)),
                    mtime: options?.mtime ?? 1728928000000
                });
            }
        )
    };

    const vault: Vault = {
        adapter: adapter as unknown as DataAdapter,
        configDir: TEST_CONFIG_DIR
    } as unknown as Vault;

    return {
        adapter: adapter as unknown as DataAdapter & typeof adapter,
        dirs,
        files,
        textFiles,
        vault
    };
}

function makeStateJson(
    records: ReadonlyArray<SyncStateRecord>,
    extra?: Record<string, unknown>
): string {
    const recordMap: Record<string, SyncStateRecord> = {};
    for (const record of records) {
        recordMap[record.path] = record;
    }
    return JSON.stringify({
        records: recordMap,
        remoteTarget: TARGET_URL,
        version: 1,
        ...(extra ?? {})
    });
}

describe("Wave 4B: Plan Execution, Preview, Engine, and Targeted Sync", () => {
    it("T1.1 orders post-ancestor-rename vacated directory paths before targets reusing or descending from them", () => {
        const events: TargetedSyncEvent[] = [
            {
                isDirectory: true,
                oldPath: "A",
                path: "B",
                timestamp: 1,
                type: "rename"
            },
            {
                isDirectory: true,
                oldPath: "A/Sub",
                path: "Z/MovedSub",
                timestamp: 2,
                type: "rename"
            },
            {
                isDirectory: true,
                path: "B/Sub",
                timestamp: 3,
                type: "create"
            },
            {
                isDirectory: true,
                path: "B/Sub/Child",
                timestamp: 4,
                type: "create"
            }
        ];

        const ordered: TargetedSyncEvent[] = orderPhase1DirectoryEvents(events);
        const indexOf = (type: string, path: string): number =>
            ordered.findIndex(
                (evt: TargetedSyncEvent) =>
                    evt.type === type && evt.path === path
            );

        expect(indexOf("rename", "Z/MovedSub")).toBeLessThan(
            indexOf("create", "B/Sub")
        );
        expect(indexOf("rename", "Z/MovedSub")).toBeLessThan(
            indexOf("create", "B/Sub/Child")
        );
        expect(indexOf("rename", "B")).toBeLessThan(
            indexOf("create", "B/Sub")
        );

        // Multi-hop ancestor rename chain: A -> B, B/C -> D, A/C/Leaf -> X, create D/Leaf
        const multiHop: TargetedSyncEvent[] = [
            {
                isDirectory: true,
                oldPath: "A",
                path: "B",
                timestamp: 1,
                type: "rename"
            },
            {
                isDirectory: true,
                oldPath: "B/C",
                path: "D",
                timestamp: 2,
                type: "rename"
            },
            {
                isDirectory: true,
                oldPath: "A/C/Leaf",
                path: "X/Leaf",
                timestamp: 3,
                type: "rename"
            },
            {
                isDirectory: true,
                path: "D/Leaf",
                timestamp: 4,
                type: "create"
            }
        ];
        const orderedMulti: TargetedSyncEvent[] =
            orderPhase1DirectoryEvents(multiHop);
        const leafRenameIdx: number = orderedMulti.findIndex(
            (evt: TargetedSyncEvent) => evt.path === "X/Leaf"
        );
        const leafCreateIdx: number = orderedMulti.findIndex(
            (evt: TargetedSyncEvent) => evt.path === "D/Leaf"
        );
        expect(leafRenameIdx).toBeLessThan(leafCreateIdx);

        // Adversarial self-descendant rename terminates without hanging
        const cyclicOrdered: TargetedSyncEvent[] = orderPhase1DirectoryEvents([
            {
                isDirectory: true,
                oldPath: "Loop",
                path: "Loop/Sub",
                timestamp: 1,
                type: "rename"
            },
            {
                isDirectory: true,
                oldPath: "Loop/Child",
                path: "Out/Child",
                timestamp: 2,
                type: "rename"
            },
            {
                isDirectory: true,
                path: "Loop/Sub/Child",
                timestamp: 3,
                type: "create"
            }
        ]);
        expect(cyclicOrdered.length).toBe(3);
    });

    it("T1.2 deduplicates remapped Phase 3 file deletes to avoid duplicate remote deletes and double metrics", async () => {
        const t1: number = 1728928000000;
        const stateJson: string = makeStateJson([
            {
                etag: "",
                isDirectory: true,
                lastSyncTime: t1,
                localMtime: t1,
                path: "DirA",
                remoteMtime: t1,
                size: 0
            },
            {
                etag: "e-note",
                isDirectory: false,
                lastSyncTime: t1,
                localMtime: t1,
                path: "DirA/note.md",
                remoteMtime: t1,
                size: 10
            }
        ]);
        const { adapter, vault } = makeMemoryVault(
            {},
            ["DirB"],
            { [TEST_STATE_PATH]: stateJson }
        );
        const store: SyncStateStore = new SyncStateStore(
            adapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const deleteSpy = vi.fn(async (): Promise<void> => undefined);
        const moveSpy = vi.fn(async (): Promise<boolean> => true);
        const statRemoteSpy = vi.fn(
            async (path: string): Promise<RemoteItem | null> => {
                if (path === "DirA") {
                    return makeRemote("DirA", t1, 0, "dir-a", true);
                }
                if (path === "DirB/note.md") {
                    return makeRemote("DirB/note.md", t1, 10, "e-note");
                }
                return null;
            }
        );
        const client = {
            createDirectory: vi.fn(async (): Promise<void> => undefined),
            deleteItem: deleteSpy,
            ensureRemoteBaseDir: vi.fn(async (): Promise<void> => undefined),
            getRemoteTarget: (): string => TARGET_URL,
            moveItem: moveSpy,
            statRemote: statRemoteSpy
        } as unknown as WebDavClient;

        const engine: SyncEngine = new SyncEngine(
            vault,
            client,
            store,
            BASE_SETTINGS
        );
        const result: SyncResult = await engine.runTargetedSync([
            {
                isDirectory: true,
                oldPath: "DirA",
                path: "DirB",
                timestamp: t1 + 1000,
                type: "rename"
            },
            {
                isDirectory: false,
                path: "DirA/note.md",
                timestamp: t1 + 1001,
                type: "delete"
            },
            {
                isDirectory: false,
                path: "DirB/note.md",
                timestamp: t1 + 1002,
                type: "delete"
            }
        ]);

        expect(deleteSpy).toHaveBeenCalledTimes(1);
        expect(result.deletedRemote).toBe(1);
        expect(result.summary.deletedRemote).toBe(1);
        expect(result.errors).toEqual([]);
    });

    it("T1.3 treats non-SyncCancelledError failures while signal is aborted as cancellation across plan and targeted phases", async () => {
        const t1: number = 1728928000000;
        const { adapter, vault } = makeMemoryVault(
            {
                "a.md": { content: new Uint8Array([1, 2, 3]), mtime: t1 },
                "old.md": { content: new Uint8Array([4, 5, 6]), mtime: t1 }
            },
            ["DelDir"],
            {
                [TEST_STATE_PATH]: makeStateJson([
                    {
                        etag: "e-old",
                        isDirectory: false,
                        lastSyncTime: t1,
                        localMtime: t1,
                        path: "old.md",
                        remoteMtime: t1,
                        size: 3
                    },
                    {
                        etag: "e-del",
                        isDirectory: false,
                        lastSyncTime: t1,
                        localMtime: t1,
                        path: "gone.md",
                        remoteMtime: t1,
                        size: 3
                    },
                    {
                        etag: "",
                        isDirectory: true,
                        lastSyncTime: t1,
                        localMtime: t1,
                        path: "DelDir",
                        remoteMtime: t1,
                        size: 0
                    }
                ])
            }
        );

        const scenarios: ReadonlyArray<{
            name: string;
            plan: SyncPlan;
            setupClient: (controller: AbortController) => Partial<WebDavClient>;
        }> = [
            {
                name: "dir creation",
                plan: {
                    actions: [
                        {
                            depth: 1,
                            isDirectory: true,
                            path: "NewDir",
                            type: "create_remote_dir"
                        }
                    ],
                    timestamp: t1,
                    warnings: []
                },
                setupClient: (controller: AbortController) => ({
                    createDirectory: vi.fn(async (): Promise<void> => {
                        controller.abort();
                        throw new Error("Network socket reset");
                    })
                })
            },
            {
                name: "file deletion",
                plan: {
                    actions: [
                        {
                            depth: 1,
                            isDirectory: false,
                            path: "gone.md",
                            type: "delete_remote"
                        }
                    ],
                    timestamp: t1,
                    warnings: []
                },
                setupClient: (controller: AbortController) => ({
                    deleteItem: vi.fn(async (): Promise<void> => {
                        controller.abort();
                        throw new Error("Socket closed");
                    })
                })
            },
            {
                name: "dir deletion",
                plan: {
                    actions: [
                        {
                            depth: 1,
                            isDirectory: true,
                            path: "DelDir",
                            type: "delete_remote"
                        }
                    ],
                    timestamp: t1,
                    warnings: []
                },
                setupClient: (controller: AbortController) => ({
                    deleteItem: vi.fn(async (): Promise<void> => {
                        controller.abort();
                        throw new Error("Socket closed");
                    })
                })
            },
            {
                name: "transfer upload",
                plan: {
                    actions: [
                        {
                            depth: 1,
                            isDirectory: false,
                            path: "a.md",
                            type: "upload"
                        }
                    ],
                    timestamp: t1,
                    warnings: []
                },
                setupClient: (controller: AbortController) => ({
                    uploadFile: vi.fn(async (): Promise<RemoteItem> => {
                        controller.abort();
                        throw new Error("Aborted transport");
                    })
                })
            }
        ];

        for (const scenario of scenarios) {
            const controller: AbortController = new AbortController();
            const store: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            await store.load();
            const engine: SyncEngine = new SyncEngine(
                vault,
                {
                    createDirectory: vi.fn(async (): Promise<void> => undefined),
                    deleteItem: vi.fn(async (): Promise<void> => undefined),
                    ensureRemoteBaseDir: vi.fn(
                        async (): Promise<void> => undefined
                    ),
                    getRemoteTarget: (): string => TARGET_URL,
                    ...scenario.setupClient(controller)
                } as unknown as WebDavClient,
                store,
                BASE_SETTINGS
            );
            const res: SyncResult = await engine.executePlan(
                scenario.plan,
                [makeLocal("a.md", t1, 3), makeLocal("old.md", t1, 3)],
                [
                    makeRemote("gone.md", t1, 3, "e-del"),
                    makeRemote("DelDir", t1, 0, "e-dir", true)
                ],
                [],
                controller.signal
            );
            expect(res.cancelled, `plan ${scenario.name} cancelled`).toBe(true);
            expect(res.errors, `plan ${scenario.name} errors`).toEqual([]);
        }

        // Local rename phase abort with generic error
        const renameController: AbortController = new AbortController();
        const renameStore: SyncStateStore = new SyncStateStore(
            adapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        await renameStore.load();
        const renameEngine: SyncEngine = new SyncEngine(
            vault,
            {
                getRemoteTarget: (): string => TARGET_URL
            } as unknown as WebDavClient,
            renameStore,
            BASE_SETTINGS
        );
        vi.spyOn(renameEngine, "renameLocalFile").mockImplementationOnce(
            async () => {
                renameController.abort();
                throw new Error("FS interrupted");
            }
        );
        const renameRes: SyncResult = await renameEngine.executePlan(
            {
                actions: [
                    {
                        depth: 1,
                        isDirectory: false,
                        oldPath: "old.md",
                        path: "renamed.md",
                        type: "rename_local"
                    }
                ],
                timestamp: t1,
                warnings: []
            },
            [makeLocal("old.md", t1, 3)],
            [makeRemote("renamed.md", t1, 3, "e-old")],
            [],
            renameController.signal
        );
        expect(renameRes.cancelled).toBe(true);
        expect(renameRes.errors).toEqual([]);

        // Targeted Phase 1, 3, and 4 abort with generic errors
        const targetedScenarios: ReadonlyArray<{
            events: TargetedSyncEvent[];
            name: string;
            setupClient: (controller: AbortController) => Partial<WebDavClient>;
        }> = [
            {
                events: [
                    {
                        isDirectory: true,
                        path: "DelDir",
                        timestamp: t1 + 1000,
                        type: "create"
                    }
                ],
                name: "targeted phase 1",
                setupClient: (controller: AbortController) => ({
                    statRemote: vi.fn(async (): Promise<RemoteItem | null> => {
                        controller.abort();
                        throw new Error("Transport closed");
                    })
                })
            },
            {
                events: [
                    {
                        isDirectory: false,
                        path: "gone.md",
                        timestamp: t1 + 1000,
                        type: "delete"
                    }
                ],
                name: "targeted phase 3",
                setupClient: (controller: AbortController) => ({
                    statRemote: vi.fn(async (): Promise<RemoteItem | null> => {
                        controller.abort();
                        throw new Error("Transport closed");
                    })
                })
            },
            {
                events: [
                    {
                        isDirectory: true,
                        path: "MissingDir",
                        timestamp: t1 + 1000,
                        type: "delete"
                    }
                ],
                name: "targeted phase 4",
                setupClient: (controller: AbortController) => ({
                    statRemote: vi.fn(async (): Promise<RemoteItem | null> => {
                        controller.abort();
                        throw new Error("Transport closed");
                    })
                })
            }
        ];

        for (const scenario of targetedScenarios) {
            const controller: AbortController = new AbortController();
            const store: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            await store.load();
            store.upsertRecord({
                etag: "",
                isDirectory: true,
                lastSyncTime: t1,
                localMtime: t1,
                path: "MissingDir",
                remoteMtime: t1,
                size: 0
            });
            await store.save();
            const engine: SyncEngine = new SyncEngine(
                vault,
                {
                    ensureRemoteBaseDir: vi.fn(
                        async (): Promise<void> => undefined
                    ),
                    getRemoteTarget: (): string => TARGET_URL,
                    ...scenario.setupClient(controller)
                } as unknown as WebDavClient,
                store,
                BASE_SETTINGS
            );
            const res: SyncResult = await engine.runTargetedSync(
                scenario.events,
                controller.signal
            );
            expect(res.cancelled, `${scenario.name} cancelled`).toBe(true);
            expect(res.errors, `${scenario.name} errors`).toEqual([]);
        }
    });

    it("T1.4 forces localMod on fallback non-case-only file rename landing on matching (size, mtime) remote file", async () => {
        const t1: number = 1728928000000;
        const localBytes: Uint8Array = new TextEncoder().encode("local-new!");
        const remoteBytes: Uint8Array = new TextEncoder().encode("remoteold!");
        expect(localBytes.byteLength).toBe(remoteBytes.byteLength);

        // Untracked destination in bidirectional -> must trigger conflict, NOT silent noop
        const { adapter, vault } = makeMemoryVault(
            { "target.md": { content: localBytes, mtime: t1 } },
            [],
            {
                [TEST_STATE_PATH]: makeStateJson([
                    {
                        etag: "e-src",
                        isDirectory: false,
                        lastSyncTime: t1,
                        localMtime: t1,
                        path: "source.md",
                        remoteMtime: t1,
                        size: localBytes.byteLength
                    }
                ])
            }
        );
        const store: SyncStateStore = new SyncStateStore(
            adapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const uploadSpy = vi.fn(
            async (path: string): Promise<RemoteItem> =>
                makeRemote(path, t1, localBytes.byteLength, "e-conflict-copy")
        );
        const deleteSpy = vi.fn(async (): Promise<void> => undefined);
        const client = {
            deleteItem: deleteSpy,
            downloadFileWithMetadata: vi.fn(async () => ({
                content: remoteBytes.slice().buffer,
                etag: "e-target",
                mtime: t1
            })),
            ensureRemoteBaseDir: vi.fn(async (): Promise<void> => undefined),
            getRemoteTarget: (): string => TARGET_URL,
            statRemote: vi.fn(
                async (path: string): Promise<RemoteItem | null> => {
                    if (path === "source.md") {
                        return makeRemote(
                            "source.md",
                            t1,
                            localBytes.byteLength,
                            "e-src"
                        );
                    }
                    if (path === "target.md") {
                        return makeRemote(
                            "target.md",
                            t1,
                            remoteBytes.byteLength,
                            "e-target"
                        );
                    }
                    return null;
                }
            ),
            uploadFile: uploadSpy
        } as unknown as WebDavClient;

        const engine: SyncEngine = new SyncEngine(
            vault,
            client,
            store,
            BASE_SETTINGS
        );
        const result: SyncResult = await engine.runTargetedSync([
            {
                isDirectory: false,
                oldPath: "source.md",
                path: "target.md",
                timestamp: t1 + 1000,
                type: "rename"
            }
        ]);

        expect(result.conflictsResolved).toBe(1);
        expect(result.errors).toEqual([]);
        expect(deleteSpy).toHaveBeenCalledTimes(1);

        // Tracked destination with identical (size, mtime) in upload_only -> must upload target.md
        const { adapter: upAdapter, vault: upVault } = makeMemoryVault(
            { "target.md": { content: localBytes, mtime: t1 } },
            [],
            {
                [TEST_STATE_PATH]: makeStateJson([
                    {
                        etag: "e-src",
                        isDirectory: false,
                        lastSyncTime: t1,
                        localMtime: t1,
                        path: "source.md",
                        remoteMtime: t1,
                        size: localBytes.byteLength
                    },
                    {
                        etag: "e-target",
                        isDirectory: false,
                        lastSyncTime: t1,
                        localMtime: t1,
                        path: "target.md",
                        remoteMtime: t1,
                        size: localBytes.byteLength
                    }
                ])
            }
        );
        const upStore: SyncStateStore = new SyncStateStore(
            upAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const upUploadSpy = vi.fn(
            async (path: string): Promise<RemoteItem> =>
                makeRemote(path, t1, localBytes.byteLength, "e-uploaded")
        );
        const upEngine: SyncEngine = new SyncEngine(
            upVault,
            {
                ...client,
                uploadFile: upUploadSpy
            } as unknown as WebDavClient,
            upStore,
            { ...BASE_SETTINGS, syncDirection: "upload_only" }
        );
        const upResult: SyncResult = await upEngine.runTargetedSync([
            {
                isDirectory: false,
                oldPath: "source.md",
                path: "target.md",
                timestamp: t1 + 2000,
                type: "rename"
            }
        ]);
        expect(upResult.uploaded).toBe(1);
        expect(upUploadSpy).toHaveBeenCalledTimes(1);
    });

    it("T1.5 disallows atomic MOVE for directory-into-descendant and falls back cleanly without throwing", async () => {
        const t1: number = 1728928000000;
        const { adapter, vault } = makeMemoryVault(
            {},
            ["Dir", "Dir/Sub"],
            {
                [TEST_STATE_PATH]: makeStateJson([
                    {
                        etag: "",
                        isDirectory: true,
                        lastSyncTime: t1,
                        localMtime: t1,
                        path: "Dir",
                        remoteMtime: t1,
                        size: 0
                    }
                ])
            }
        );
        const store: SyncStateStore = new SyncStateStore(
            adapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const moveSpy = vi.fn(async (): Promise<boolean> => {
            throw new Error("WebDAV MOVE refused into descendant directory");
        });
        const createDirSpy = vi.fn(async (): Promise<void> => undefined);
        const client = {
            createDirectory: createDirSpy,
            deleteItem: vi.fn(async (): Promise<void> => undefined),
            ensureRemoteBaseDir: vi.fn(async (): Promise<void> => undefined),
            getRemoteTarget: (): string => TARGET_URL,
            moveItem: moveSpy,
            statRemote: vi.fn(
                async (path: string): Promise<RemoteItem | null> => {
                    if (path === "Dir") {
                        return makeRemote("Dir", t1, 0, "e-dir", true);
                    }
                    return null;
                }
            )
        } as unknown as WebDavClient;

        const engine: SyncEngine = new SyncEngine(
            vault,
            client,
            store,
            BASE_SETTINGS
        );
        const result: SyncResult = await engine.runTargetedSync([
            {
                isDirectory: true,
                oldPath: "Dir",
                path: "Dir/Sub",
                timestamp: t1 + 1000,
                type: "rename"
            }
        ]);

        expect(moveSpy).not.toHaveBeenCalled();
        expect(createDirSpy).toHaveBeenCalledWith("Dir/Sub", undefined);
        expect(result.errors).toEqual([]);
    });

    it("T1.6 uses oldIsDir for oldPath cleanup when a fallback rename flips between file and directory", async () => {
        const t1: number = 1728928000000;
        const body: Uint8Array = new TextEncoder().encode("now-a-file");
        // Case A: oldPath was a directory, newPath is now a file
        const { adapter, vault } = makeMemoryVault(
            { "item-new.md": { content: body, mtime: t1 } },
            [],
            {
                [TEST_STATE_PATH]: makeStateJson([
                    {
                        etag: "",
                        isDirectory: true,
                        lastSyncTime: t1,
                        localMtime: t1,
                        path: "item-old",
                        remoteMtime: t1,
                        size: 0
                    }
                ])
            }
        );
        const store: SyncStateStore = new SyncStateStore(
            adapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const deleteSpy = vi.fn(async (): Promise<void> => undefined);
        const client = {
            createDirectory: vi.fn(async (): Promise<void> => undefined),
            deleteItem: deleteSpy,
            ensureRemoteBaseDir: vi.fn(async (): Promise<void> => undefined),
            getRemoteTarget: (): string => TARGET_URL,
            statRemote: vi.fn(
                async (path: string): Promise<RemoteItem | null> => {
                    if (path === "item-old") {
                        return makeRemote("item-old", t1, 0, "e-dir", true);
                    }
                    return null;
                }
            ),
            uploadFile: vi.fn(
                async (path: string): Promise<RemoteItem> =>
                    makeRemote(path, t1, body.byteLength, "e-file")
            )
        } as unknown as WebDavClient;

        const engine: SyncEngine = new SyncEngine(
            vault,
            client,
            store,
            BASE_SETTINGS
        );
        const resultA: SyncResult = await engine.runTargetedSync([
            {
                isDirectory: false,
                oldPath: "item-old",
                path: "item-new.md",
                timestamp: t1 + 1000,
                type: "rename"
            }
        ]);

        expect(resultA.uploaded).toBe(1);
        expect(deleteSpy).toHaveBeenCalledWith("item-old", true, undefined);
        expect(resultA.summary.deletedRemoteDirs).toBe(1);

        // Case B: oldPath was a file, newPath is now a directory
        const { adapter: bAdapter, vault: bVault } = makeMemoryVault(
            {},
            ["dir-new"],
            {
                [TEST_STATE_PATH]: makeStateJson([
                    {
                        etag: "e-old-file",
                        isDirectory: false,
                        lastSyncTime: t1,
                        localMtime: t1,
                        path: "file-old.md",
                        remoteMtime: t1,
                        size: 10
                    }
                ])
            }
        );
        const bStore: SyncStateStore = new SyncStateStore(
            bAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const bDeleteSpy = vi.fn(async (): Promise<void> => undefined);
        const bEngine: SyncEngine = new SyncEngine(
            bVault,
            {
                createDirectory: vi.fn(async (): Promise<void> => undefined),
                deleteItem: bDeleteSpy,
                ensureRemoteBaseDir: vi.fn(
                    async (): Promise<void> => undefined
                ),
                getRemoteTarget: (): string => TARGET_URL,
                statRemote: vi.fn(
                    async (path: string): Promise<RemoteItem | null> => {
                        if (path === "file-old.md") {
                            return makeRemote(
                                "file-old.md",
                                t1,
                                10,
                                "e-old-file"
                            );
                        }
                        return null;
                    }
                )
            } as unknown as WebDavClient,
            bStore,
            BASE_SETTINGS
        );
        const resultB: SyncResult = await bEngine.runTargetedSync([
            {
                isDirectory: true,
                oldPath: "file-old.md",
                path: "dir-new",
                timestamp: t1 + 2000,
                type: "rename"
            }
        ]);
        expect(resultB.summary.dirsCreatedRemote).toBe(1);
        expect(bDeleteSpy).toHaveBeenCalledWith(
            "file-old.md",
            false,
            undefined,
            "e-old-file"
        );
        expect(resultB.deletedRemote).toBe(1);
    });

    it("T1.7 records live destination casing on migrateMovedDirectoryState while stale case-only dir casing is active", async () => {
        const t1: number = 1728928000000;
        const { adapter, vault } = makeMemoryVault(
            {},
            ["dir", "dir/Sub"],
            {
                [TEST_STATE_PATH]: makeStateJson([
                    {
                        etag: "",
                        isDirectory: true,
                        lastSyncTime: t1,
                        localMtime: t1,
                        path: "Dir",
                        remoteMtime: t1,
                        size: 0
                    },
                    {
                        etag: "",
                        isDirectory: true,
                        lastSyncTime: t1,
                        localMtime: t1,
                        path: "Dir/sub",
                        remoteMtime: t1,
                        size: 0
                    },
                    {
                        etag: "e-in-sub",
                        isDirectory: false,
                        lastSyncTime: t1,
                        localMtime: t1,
                        path: "Dir/sub/note.md",
                        remoteMtime: t1,
                        size: 10
                    },
                    {
                        etag: "e-sibling",
                        isDirectory: false,
                        lastSyncTime: t1,
                        localMtime: t1,
                        path: "Dir/other.md",
                        remoteMtime: t1,
                        size: 10
                    }
                ])
            }
        );
        const store: SyncStateStore = new SyncStateStore(
            adapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const movedRemotePaths: string[] = [];
        const deletedRemotePaths: string[] = [];
        const client = {
            createDirectory: vi.fn(async (): Promise<void> => undefined),
            deleteItem: vi.fn(async (path: string): Promise<void> => {
                deletedRemotePaths.push(path);
            }),
            ensureRemoteBaseDir: vi.fn(async (): Promise<void> => undefined),
            getRemoteTarget: (): string => TARGET_URL,
            moveItem: vi.fn(
                async (src: string, dest: string): Promise<boolean> => {
                    movedRemotePaths.push(`${src}->${dest}`);
                    // Fail atomic MOVE on Dir -> dir to trigger staleCaseOnly fallback,
                    // then allow atomic MOVE on Dir/sub -> dir/Sub
                    return src !== "Dir";
                }
            ),
            statRemote: vi.fn(
                async (path: string): Promise<RemoteItem | null> => {
                    if (path === "Dir") {
                        return makeRemote("Dir", t1, 0, "e-d", true);
                    }
                    if (path === "Dir/sub") {
                        return makeRemote("Dir/sub", t1, 0, "e-sub", true);
                    }
                    if (path === "dir/Sub/note.md") {
                        return makeRemote(
                            "dir/Sub/note.md",
                            t1,
                            10,
                            "e-in-sub"
                        );
                    }
                    if (path === "Dir/other.md") {
                        return makeRemote(
                            "Dir/other.md",
                            t1,
                            10,
                            "e-sibling"
                        );
                    }
                    return null;
                }
            )
        } as unknown as WebDavClient;

        const engine: SyncEngine = new SyncEngine(
            vault,
            client,
            store,
            BASE_SETTINGS
        );
        const result: SyncResult = await engine.runTargetedSync([
            {
                isDirectory: true,
                oldPath: "Dir",
                path: "dir",
                timestamp: t1 + 1000,
                type: "rename"
            },
            {
                isDirectory: true,
                oldPath: "Dir/sub",
                path: "dir/Sub",
                timestamp: t1 + 1001,
                type: "rename"
            },
            {
                isDirectory: false,
                path: "dir/Sub/note.md",
                timestamp: t1 + 1002,
                type: "delete"
            },
            {
                isDirectory: false,
                path: "dir/other.md",
                timestamp: t1 + 1003,
                type: "delete"
            }
        ]);

        expect(movedRemotePaths).toContain("Dir/sub->dir/Sub");
        expect(deletedRemotePaths).toContain("dir/Sub/note.md");
        expect(deletedRemotePaths).toContain("Dir/other.md");
        expect(result.errors).toEqual([]);
    });

    it("T1.8 cleans descendant remoteDirCasingByLower entries on case-only dir fallback and checks exact casing in ensureRemoteAncestors", async () => {
        const t1: number = 1728928000000;
        const body: Uint8Array = new TextEncoder().encode("hello");
        const { adapter, vault } = makeMemoryVault(
            { "dir/Sub/note.md": { content: body, mtime: t1 } },
            ["dir", "dir/Sub"],
            {
                [TEST_STATE_PATH]: makeStateJson([
                    {
                        etag: "",
                        isDirectory: true,
                        lastSyncTime: t1,
                        localMtime: t1,
                        path: "Dir",
                        remoteMtime: t1,
                        size: 0
                    },
                    {
                        etag: "",
                        isDirectory: true,
                        lastSyncTime: t1,
                        localMtime: t1,
                        path: "Dir/Sub",
                        remoteMtime: t1,
                        size: 0
                    }
                ])
            }
        );
        const store: SyncStateStore = new SyncStateStore(
            adapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const createdDirs: string[] = [];
        const uploadedPaths: string[] = [];
        const client = {
            createDirectory: vi.fn(async (path: string): Promise<void> => {
                createdDirs.push(path);
            }),
            deleteItem: vi.fn(async (): Promise<void> => undefined),
            ensureRemoteBaseDir: vi.fn(async (): Promise<void> => undefined),
            getRemoteTarget: (): string => TARGET_URL,
            moveItem: vi.fn(async (): Promise<boolean> => false),
            statRemote: vi.fn(
                async (path: string): Promise<RemoteItem | null> => {
                    if (path === "Dir") {
                        return makeRemote("Dir", t1, 0, "e-dir", true);
                    }
                    return null;
                }
            ),
            uploadFile: vi.fn(
                async (path: string): Promise<RemoteItem> => {
                    uploadedPaths.push(path);
                    return makeRemote(path, t1, body.byteLength, "e-note");
                }
            )
        } as unknown as WebDavClient;

        const engine: SyncEngine = new SyncEngine(
            vault,
            client,
            store,
            BASE_SETTINGS
        );
        const result: SyncResult = await engine.runTargetedSync([
            {
                isDirectory: true,
                oldPath: "Dir",
                path: "dir",
                timestamp: t1 + 1000,
                type: "rename"
            },
            {
                isDirectory: false,
                path: "dir/Sub/note.md",
                timestamp: t1 + 1001,
                type: "create"
            }
        ]);

        expect(createdDirs).toContain("dir");
        expect(createdDirs).toContain("dir/Sub");
        expect(uploadedPaths).toEqual(["dir/Sub/note.md"]);
        expect(result.errors).toEqual([]);
    });

    it("T1.9 handles remote-modified oldRemote on case-only file rename fallback in upload_only and bidirectional", async () => {
        const t1: number = 1728928000000;
        const t2: number = t1 + 10_000;
        const localOldBytes: Uint8Array = new TextEncoder().encode("v1-content");
        const localEditedBytes: Uint8Array = new TextEncoder().encode(
            "local-v2-edit"
        );
        const remoteEditedBytes: Uint8Array = new TextEncoder().encode(
            "remote-v2-content!"
        );

        // 1. upload_only: uploads note.md, preserves Note.md, emits remote-modified delete warning
        {
            const { adapter, vault } = makeMemoryVault(
                { "note.md": { content: localOldBytes, mtime: t1 } },
                [],
                {
                    [TEST_STATE_PATH]: makeStateJson([
                        {
                            etag: "e1",
                            isDirectory: false,
                            lastSyncTime: t1,
                            localMtime: t1,
                            path: "Note.md",
                            remoteMtime: t1,
                            size: localOldBytes.byteLength
                        }
                    ])
                }
            );
            const store: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const deleteSpy = vi.fn(async (): Promise<void> => undefined);
            const engine: SyncEngine = new SyncEngine(
                vault,
                {
                    deleteItem: deleteSpy,
                    ensureRemoteBaseDir: vi.fn(
                        async (): Promise<void> => undefined
                    ),
                    getRemoteTarget: (): string => TARGET_URL,
                    statRemote: vi.fn(
                        async (path: string): Promise<RemoteItem | null> =>
                            path === "Note.md"
                                ? makeRemote(
                                      "Note.md",
                                      t2,
                                      remoteEditedBytes.byteLength,
                                      "e2"
                                  )
                                : null
                    ),
                    uploadFile: vi.fn(
                        async (path: string): Promise<RemoteItem> =>
                            makeRemote(
                                path,
                                t1,
                                localOldBytes.byteLength,
                                "e-up"
                            )
                    )
                } as unknown as WebDavClient,
                store,
                { ...BASE_SETTINGS, syncDirection: "upload_only" }
            );
            const res: SyncResult = await engine.runTargetedSync([
                {
                    isDirectory: false,
                    oldPath: "Note.md",
                    path: "note.md",
                    timestamp: t2,
                    type: "rename"
                }
            ]);
            expect(res.uploaded).toBe(1);
            expect(deleteSpy).not.toHaveBeenCalled();
            expect(res.summary.warnings).toBeGreaterThanOrEqual(1);
            expect(
                res.events.some(
                    (ev: SyncLogEvent) =>
                        ev.kind === "warning" &&
                        (ev.message ?? "").includes("remote file was modified")
                )
            ).toBe(true);
        }

        // 2. bidirectional with unmodified local: downloads Note.md -> note.md, uploads note.md, deletes Note.md with If-Match
        {
            const { adapter, files, vault } = makeMemoryVault(
                { "note.md": { content: localOldBytes, mtime: t1 } },
                [],
                {
                    [TEST_STATE_PATH]: makeStateJson([
                        {
                            etag: "e1",
                            isDirectory: false,
                            lastSyncTime: t1,
                            localMtime: t1,
                            path: "Note.md",
                            remoteMtime: t1,
                            size: localOldBytes.byteLength
                        }
                    ])
                }
            );
            const store: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const deleteSpy = vi.fn(async (): Promise<void> => undefined);
            const uploadSpy = vi.fn(
                async (path: string, data: ArrayBuffer): Promise<RemoteItem> =>
                    makeRemote(path, t2, data.byteLength, "e3")
            );
            const engine: SyncEngine = new SyncEngine(
                vault,
                {
                    deleteItem: deleteSpy,
                    downloadFileWithMetadata: vi.fn(async () => ({
                        content: remoteEditedBytes.slice().buffer,
                        etag: "e2",
                        mtime: t2
                    })),
                    ensureRemoteBaseDir: vi.fn(
                        async (): Promise<void> => undefined
                    ),
                    getRemoteTarget: (): string => TARGET_URL,
                    statRemote: vi.fn(
                        async (path: string): Promise<RemoteItem | null> =>
                            path === "Note.md"
                                ? makeRemote(
                                      "Note.md",
                                      t2,
                                      remoteEditedBytes.byteLength,
                                      "e2"
                                  )
                                : null
                    ),
                    uploadFile: uploadSpy
                } as unknown as WebDavClient,
                store,
                BASE_SETTINGS
            );
            const res: SyncResult = await engine.runTargetedSync([
                {
                    isDirectory: false,
                    oldPath: "Note.md",
                    path: "note.md",
                    timestamp: t2,
                    type: "rename"
                }
            ]);
            expect(res.errors).toEqual([]);
            expect(new TextDecoder().decode(files.get("note.md")?.content)).toBe(
                "remote-v2-content!"
            );
            expect(uploadSpy).toHaveBeenCalledWith(
                "note.md",
                expect.any(ArrayBuffer),
                expect.any(Number),
                undefined
            );
            expect(deleteSpy).toHaveBeenCalledWith(
                "Note.md",
                false,
                undefined,
                "e2"
            );
            expect(store.getRecord("note.md")?.path).toBe("note.md");
            expect(store.getRecord("note.md")?.etag).toBe("e3");
        }

        // 3. bidirectional with modified local: resolves conflict against Note.md, uploads note.md, deletes Note.md
        {
            const { adapter, vault } = makeMemoryVault(
                { "note.md": { content: localEditedBytes, mtime: t2 } },
                [],
                {
                    [TEST_STATE_PATH]: makeStateJson([
                        {
                            etag: "e1",
                            isDirectory: false,
                            lastSyncTime: t1,
                            localMtime: t1,
                            path: "Note.md",
                            remoteMtime: t1,
                            size: localOldBytes.byteLength
                        }
                    ])
                }
            );
            const store: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const deleteSpy = vi.fn(async (): Promise<void> => undefined);
            const uploadedPaths: string[] = [];
            const engine: SyncEngine = new SyncEngine(
                vault,
                {
                    deleteItem: deleteSpy,
                    downloadFileWithMetadata: vi.fn(async () => ({
                        content: remoteEditedBytes.slice().buffer,
                        etag: "e2",
                        mtime: t2
                    })),
                    ensureRemoteBaseDir: vi.fn(
                        async (): Promise<void> => undefined
                    ),
                    getRemoteTarget: (): string => TARGET_URL,
                    statRemote: vi.fn(
                        async (path: string): Promise<RemoteItem | null> =>
                            path === "Note.md"
                                ? makeRemote(
                                      "Note.md",
                                      t2,
                                      remoteEditedBytes.byteLength,
                                      "e2"
                                  )
                                : null
                    ),
                    uploadFile: vi.fn(
                        async (
                            path: string,
                            data: ArrayBuffer
                        ): Promise<RemoteItem> => {
                            uploadedPaths.push(path);
                            return makeRemote(path, t2, data.byteLength, "e3");
                        }
                    )
                } as unknown as WebDavClient,
                store,
                BASE_SETTINGS
            );
            const res: SyncResult = await engine.runTargetedSync([
                {
                    isDirectory: false,
                    oldPath: "Note.md",
                    path: "note.md",
                    timestamp: t2,
                    type: "rename"
                }
            ]);
            expect(res.errors).toEqual([]);
            expect(res.conflictsResolved).toBe(1);
            expect(uploadedPaths).toContain("note.md");
            expect(deleteSpy).toHaveBeenCalledWith(
                "Note.md",
                false,
                undefined,
                "e2"
            );
        }
    });

    it("T1.10 passes ETag/isWeakEtag to moveItem and guards mismatched freshRemote size after MOVE", async () => {
        const t1: number = 1728928000000;
        const t2: number = t1 + 5000;
        const body: Uint8Array = new TextEncoder().encode("1234567890");
        const { adapter, vault } = makeMemoryVault(
            { "new.md": { content: body, mtime: t1 } },
            [],
            {
                [TEST_STATE_PATH]: makeStateJson([
                    {
                        etag: "etag-old",
                        isDirectory: false,
                        lastSyncTime: t1,
                        localMtime: t1,
                        path: "old.md",
                        remoteMtime: t1,
                        size: body.byteLength
                    }
                ])
            }
        );
        const store: SyncStateStore = new SyncStateStore(
            adapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const moveSpy = vi.fn(async (): Promise<boolean> => true);
        const engine: SyncEngine = new SyncEngine(
            vault,
            {
                ensureRemoteBaseDir: vi.fn(
                    async (): Promise<void> => undefined
                ),
                getRemoteTarget: (): string => TARGET_URL,
                moveItem: moveSpy,
                statRemote: vi.fn(
                    async (path: string): Promise<RemoteItem | null> => {
                        if (path === "old.md") {
                            return makeRemote(
                                "old.md",
                                t1,
                                body.byteLength,
                                "etag-old",
                                false,
                                { isWeakEtag: true }
                            );
                        }
                        if (path === "new.md") {
                            // First call (pre-MOVE): null; second call (post-MOVE): concurrent remote overwrite with different size!
                            return moveSpy.mock.calls.length === 0
                                ? null
                                : makeRemote("new.md", t2, 999, "etag-concurrent");
                        }
                        return null;
                    }
                )
            } as unknown as WebDavClient,
            store,
            BASE_SETTINGS
        );

        await engine.runTargetedSync([
            {
                isDirectory: false,
                oldPath: "old.md",
                path: "new.md",
                timestamp: t2,
                type: "rename"
            }
        ]);

        expect(moveSpy).toHaveBeenCalledWith(
            "old.md",
            "new.md",
            false,
            undefined,
            "etag-old",
            true
        );
        const migrated: SyncStateRecord | undefined = store.getRecord("new.md");
        expect(migrated?.etag).toBe("etag-old");
        expect(migrated?.remoteMtime).toBe(t1);
        expect(migrated?.size).toBe(body.byteLength);
    });

    it("T1.11 refuses to delete a remote directory when sync state tracked a file at that path", async () => {
        const t1: number = 1728928000000;
        const { adapter, vault } = makeMemoryVault(
            {},
            [],
            {
                [TEST_STATE_PATH]: makeStateJson([
                    {
                        etag: "e-file",
                        isDirectory: false,
                        lastSyncTime: t1,
                        localMtime: t1,
                        path: "Parent/Foo",
                        remoteMtime: t1,
                        size: 20
                    }
                ])
            }
        );
        const store: SyncStateStore = new SyncStateStore(
            adapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const deleteSpy = vi.fn(async (): Promise<void> => undefined);
        const engine: SyncEngine = new SyncEngine(
            vault,
            {
                deleteItem: deleteSpy,
                ensureRemoteBaseDir: vi.fn(
                    async (): Promise<void> => undefined
                ),
                getRemoteTarget: (): string => TARGET_URL,
                statRemote: vi.fn(
                    async (path: string): Promise<RemoteItem | null> =>
                        path === "Parent/Foo"
                            ? makeRemote("Parent/Foo", t1, 0, "e-dir", true)
                            : null
                )
            } as unknown as WebDavClient,
            store,
            BASE_SETTINGS
        );

        const res: SyncResult = await engine.runTargetedSync([
            {
                isDirectory: true,
                path: "Parent/Foo",
                timestamp: t1 + 1000,
                type: "delete"
            }
        ]);

        expect(deleteSpy).not.toHaveBeenCalled();
        expect(res.summary.warnings).toBeGreaterThanOrEqual(1);
        expect(store.getRecord("Parent/Foo")).toBeDefined();
    });

    it("T2.1-T2.5 hardens plan execution: case-insensitive follow-up downloads, dir casing update, dual dir creation atomicity, explicit action.type guards, and noop ETag preservation", async () => {
        const t1: number = 1728928000000;
        const t2: number = t1 + 5000;
        const { adapter, vault } = makeMemoryVault(
            {
                "Notes/old.md": {
                    content: new TextEncoder().encode("old"),
                    mtime: t1
                },
                "KeepCase.md": {
                    content: new TextEncoder().encode("same"),
                    mtime: t1
                }
            },
            ["Notes"],
            {
                [TEST_STATE_PATH]: makeStateJson([
                    {
                        etag: "e-old",
                        isDirectory: false,
                        lastSyncTime: t1,
                        localMtime: t1,
                        path: "Notes/old.md",
                        remoteMtime: t1,
                        size: 3
                    },
                    {
                        etag: "strong-keep",
                        isDirectory: false,
                        lastSyncTime: t1,
                        localMtime: t1,
                        path: "keepcase.md",
                        remoteMtime: t1,
                        size: 4
                    }
                ])
            }
        );

        // T2.1 + T2.5: case-differing follow-up download preserves oldState ETag on rename; noop preserves strong ETag when remote.etag is ""
        const store: SyncStateStore = new SyncStateStore(
            adapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        await store.load();
        const engine: SyncEngine = new SyncEngine(
            vault,
            {
                createDirectory: vi.fn(async (): Promise<void> => undefined),
                downloadFileWithMetadata: vi.fn(async () => {
                    throw new Error("Download failed intentionally");
                }),
                getRemoteTarget: (): string => TARGET_URL
            } as unknown as WebDavClient,
            store,
            BASE_SETTINGS
        );
        const res: SyncResult = await engine.executePlan(
            {
                actions: [
                    {
                        depth: 1,
                        isDirectory: false,
                        path: "KeepCase.md",
                        type: "noop"
                    },
                    {
                        depth: 2,
                        isDirectory: false,
                        oldPath: "Notes/old.md",
                        path: "Notes/New.md",
                        type: "rename_local"
                    },
                    {
                        depth: 2,
                        isDirectory: false,
                        path: "notes/new.md",
                        type: "download"
                    }
                ],
                timestamp: t2,
                warnings: []
            },
            [
                makeLocal("Notes/old.md", t1, 3),
                makeLocal("KeepCase.md", t1, 4)
            ],
            [
                makeRemote("Notes/New.md", t2, 99, "e-new-remote"),
                makeRemote("KeepCase.md", t1, 4, "")
            ]
        );
        // T2.1: Because download failed, state at Notes/New.md must STILL have oldState ETag ("e-old"), NOT "e-new-remote"
        expect(store.getRecord("Notes/New.md")?.etag).toBe("e-old");
        expect(res.errors.length).toBe(1);
        // T2.5: KeepCase.md refreshed aligned case without wiping strong-keep ETag
        expect(store.getRecord("KeepCase.md")?.path).toBe("KeepCase.md");
        expect(store.getRecord("KeepCase.md")?.etag).toBe("strong-keep");

        // T2.2 + T2.3 + T2.4: direct phase checks
        const phaseStore: SyncStateStore = new SyncStateStore(
            adapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        await phaseStore.load();
        const indexes: PlanExecutionIndexes = {
            existingPaths: new Set<string>(),
            existingPathsLower: new Set<string>(),
            localDirFsPathByLower: new Map<string, string>(),
            localLowerMap: new Map<string, LocalItem>(),
            localMap: new Map<string, LocalItem>(),
            planReservedConflictPaths: new Set<string>(),
            remoteDirCasingByLower: new Map<string, string>(),
            remoteMap: new Map<string, RemoteItem>()
        };
        const createRemoteSpy = vi.fn(async (dirPath: string): Promise<void> => {
            if (dirPath === "DualFail") {
                throw new Error("Remote MKCOL failed");
            }
        });
        const phaseRuntime: PlanExecutorRuntime = {
            client: {
                createDirectory: createRemoteSpy,
                deleteItem: vi.fn(async (): Promise<void> => undefined)
            } as unknown as WebDavClient,
            configDir: TEST_CONFIG_DIR,
            configDirLower: TEST_CONFIG_DIR.toLowerCase(),
            confirmMassDeletion: null,
            createLocalDirectory: vi.fn(async (): Promise<void> => undefined),
            deleteLocalItem: vi.fn(async (): Promise<void> => undefined),
            executeConflict: vi.fn(async () => null),
            executeDownload: vi.fn(async () => 0),
            executeUpload: vi.fn(async () => 0),
            renameLocalFile: vi.fn(async () => ({
                fsPath: "",
                localMtime: t1
            })),
            settings: BASE_SETTINGS,
            stateStore: phaseStore
        };
        const dirResult: SyncResult = makeEmptyResult(t2);
        const tainted: Set<string> = new Set<string>();
        const dirCreations: Map<number, SyncAction[]> = new Map<
            number,
            SyncAction[]
        >([
            [
                1,
                [
                    {
                        depth: 1,
                        isDirectory: true,
                        path: "MixedCase",
                        type: "create_remote_dir"
                    },
                    {
                        depth: 1,
                        isDirectory: true,
                        path: "DualFail",
                        type: "create_local_dir"
                    },
                    {
                        depth: 1,
                        isDirectory: true,
                        path: "DualFail",
                        type: "create_remote_dir"
                    },
                    {
                        depth: 1,
                        isDirectory: true,
                        path: "BadType",
                        type: "upload"
                    }
                ]
            ]
        ]);
        await executeDirCreationPhase(
            phaseRuntime,
            dirCreations,
            indexes,
            tainted,
            dirResult,
            t2,
            async (): Promise<void> => undefined,
            false
        );
        // T2.2: remoteDirCasingByLower updated for MixedCase
        expect(indexes.remoteDirCasingByLower.get("mixedcase")).toBe(
            "MixedCase"
        );
        // T2.3: DualFail must NOT have a state record because remote creation failed
        expect(phaseStore.getRecord("DualFail")).toBeUndefined();
        // T2.4: BadType threw unexpected action error instead of silently calling createDirectory
        expect(createRemoteSpy).not.toHaveBeenCalledWith(
            "BadType",
            expect.anything()
        );
        expect(
            dirResult.errors.some((msg: string) => msg.includes("BadType"))
        ).toBe(true);

        // T2.4 on executeDirDeletionPhase & executeFileDeletionPhase
        const delResult: SyncResult = makeEmptyResult(t2);
        await executeDirDeletionPhase(
            phaseRuntime,
            new Map([
                [
                    1,
                    [
                        {
                            depth: 1,
                            isDirectory: true,
                            path: "BadDirDel",
                            type: "upload"
                        }
                    ]
                ]
            ]),
            indexes,
            new Set<string>(),
            new Set<string>(),
            new Set<string>(),
            delResult,
            async (): Promise<void> => undefined,
            false
        );
        expect(
            delResult.errors.some((msg: string) => msg.includes("BadDirDel"))
        ).toBe(true);

        const fileDelResult: SyncResult = makeEmptyResult(t2);
        await executeFileDeletionPhase(
            phaseRuntime,
            [
                {
                    depth: 1,
                    isDirectory: false,
                    path: "BadFileDel.md",
                    type: "upload"
                }
            ],
            indexes,
            new Set<string>(),
            new Set<string>(),
            new Set<string>(),
            fileDelResult,
            async (): Promise<void> => undefined,
            false
        );
        expect(
            fileDelResult.errors.some((msg: string) =>
                msg.includes("BadFileDel.md")
            )
        ).toBe(true);
    });

    it("T2.6-T2.11 hardens targeted sync: abort early exits, excluded oldPath, NFD fsPath preservation, post-MKCOL commit before abort, and download_only defense-in-depth", async () => {
        const t1: number = 1728928000000;
        const nfdDir: string = "Cafe\u0301";
        const nfdFile: string = `${nfdDir}/note.md`;
        const nfcFile: string = nfdFile.normalize("NFC");
        const localBytes: Uint8Array = new TextEncoder().encode("local-nfd");
        const remoteBytes: Uint8Array = new TextEncoder().encode("remote-nfd-v2");

        // T2.9a: NFD parent folder preserved on targeted conflict copy resolution
        {
            const { adapter, files, vault } = makeMemoryVault(
                { [nfdFile]: { content: localBytes, mtime: t1 + 1000 } },
                [nfdDir],
                {
                    [TEST_STATE_PATH]: makeStateJson([
                        {
                            etag: "e1",
                            isDirectory: false,
                            lastSyncTime: t1,
                            localMtime: t1,
                            path: nfcFile,
                            remoteMtime: t1,
                            size: 5
                        }
                    ])
                }
            );
            const store: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const engine: SyncEngine = new SyncEngine(
                vault,
                {
                    downloadFileWithMetadata: vi.fn(async () => ({
                        content: remoteBytes.slice().buffer,
                        etag: "e2",
                        mtime: t1 + 2000
                    })),
                    ensureRemoteBaseDir: vi.fn(
                        async (): Promise<void> => undefined
                    ),
                    getRemoteTarget: (): string => TARGET_URL,
                    statRemote: vi.fn(async () =>
                        makeRemote(
                            nfcFile,
                            t1 + 2000,
                            remoteBytes.byteLength,
                            "e2"
                        )
                    ),
                    uploadFile: vi.fn(
                        async (path: string, data: ArrayBuffer) =>
                            makeRemote(path, t1 + 2000, data.byteLength, "e-c")
                    )
                } as unknown as WebDavClient,
                store,
                BASE_SETTINGS
            );
            const res: SyncResult = await engine.runTargetedSync([
                {
                    isDirectory: false,
                    path: nfdFile,
                    timestamp: t1 + 3000,
                    type: "modify"
                }
            ]);
            expect(res.conflictsResolved).toBe(1);
            const conflictDiskPaths: string[] = Array.from(files.keys()).filter(
                (p: string) => p.includes(".conflict-")
            );
            expect(conflictDiskPaths.length).toBe(1);
            expect(conflictDiskPaths[0]?.startsWith(`${nfdDir}/`)).toBe(true);
        }

        // T2.9b: NFD fsPath preserved on remote-modified delete recovery
        {
            const { adapter, files, vault } = makeMemoryVault(
                {},
                [nfdDir],
                {
                    [TEST_STATE_PATH]: makeStateJson([
                        {
                            etag: "e1",
                            isDirectory: false,
                            lastSyncTime: t1,
                            localMtime: t1,
                            path: nfcFile,
                            remoteMtime: t1,
                            size: 5
                        }
                    ])
                }
            );
            const store: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const engine: SyncEngine = new SyncEngine(
                vault,
                {
                    downloadFileWithMetadata: vi.fn(async () => ({
                        content: remoteBytes.slice().buffer,
                        etag: "e2",
                        mtime: t1 + 2000
                    })),
                    ensureRemoteBaseDir: vi.fn(
                        async (): Promise<void> => undefined
                    ),
                    getRemoteTarget: (): string => TARGET_URL,
                    statRemote: vi.fn(async () =>
                        makeRemote(
                            nfcFile,
                            t1 + 2000,
                            remoteBytes.byteLength,
                            "e2"
                        )
                    )
                } as unknown as WebDavClient,
                store,
                BASE_SETTINGS
            );
            const res: SyncResult = await engine.runTargetedSync([
                {
                    isDirectory: false,
                    path: nfdFile,
                    timestamp: t1 + 3000,
                    type: "delete"
                }
            ]);
            expect(res.downloaded).toBe(1);
            expect(files.has(nfdFile)).toBe(true);
            expect(files.has(nfcFile)).toBe(false);
        }

        // T2.10: ensureRemoteAncestors commits taint/casing/state/event BEFORE throwing abort
        {
            const { adapter, vault } = makeMemoryVault({}, [], {
                [TEST_STATE_PATH]: makeStateJson([])
            });
            const store: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            await store.load();
            const controller: AbortController = new AbortController();
            const result: SyncResult = makeEmptyResult(t1);
            const remoteDirCasing: Map<string, string> = new Map();
            const tainted: Set<string> = new Set();
            await expect(
                ensureRemoteAncestors("ParentDir/file.md", {
                    allowMassDeletion: false,
                    batchPaths: new Set(["ParentDir/file.md"]),
                    conflictExistingPaths: null,
                    conflictExistingPathsLower: null,
                    customMatchers: [],
                    ensuredRemoteDirPromisesLower: new Map(),
                    fallbackCaseOnlyDeleteDirs: [],
                    fallbackDeleteDirs: [],
                    listedConflictParentsLower: new Map(),
                    maxFileSizeBytes: 0,
                    migratedDirRenameCount: 0,
                    movedDirPrefixes: [],
                    now: t1,
                    oversizedTracker: util.createSkippedPathWarningTracker(),
                    plannedFileDeletePathsLower: new Set(),
                    protectedDeleteDirsLower: new Set(),
                    remoteDirCasingByLower: remoteDirCasing,
                    remoteModifiedDeleteTracker:
                        util.createSkippedPathWarningTracker(),
                    result,
                    runtime: {
                        client: {
                            createDirectory: vi.fn(async () => {
                                controller.abort();
                            })
                        } as unknown as WebDavClient,
                        configDirLower: TEST_CONFIG_DIR.toLowerCase(),
                        executeConflict: vi.fn(async () => null),
                        executeDownload: vi.fn(async () => 0),
                        executeUpload: vi.fn(async () => 0),
                        settings: BASE_SETTINGS,
                        stateStore: store,
                        vault
                    },
                    signal: controller.signal,
                    staleCaseOnlyRemoteDirCasingByLower: new Map(),
                    stateChildrenByParentLower: null,
                    taintedDirsLower: tainted,
                    totalFiles: 1,
                    totalTrackedFiles: 0,
                    typeConflictTracker: util.createSkippedPathWarningTracker(),
                    warnedOversizedPathsLower: new Set()
                } as Parameters<typeof ensureRemoteAncestors>[1])
            ).rejects.toBeInstanceOf(SyncCancelledError);
            expect(store.getRecord("ParentDir")?.isDirectory).toBe(true);
            expect(remoteDirCasing.get("parentdir")).toBe("ParentDir");
            expect(tainted.has("parentdir")).toBe(true);
            expect(result.summary.dirsCreatedRemote).toBe(1);
        }

        // T2.11: Defense-in-depth download_only guard blocks direct targeted remote writes/deletes/moves
        {
            const { adapter, vault } = makeMemoryVault(
                { "doc.md": { content: localBytes, mtime: t1 } },
                ["Sub"],
                {
                    [TEST_STATE_PATH]: makeStateJson([
                        {
                            etag: "e1",
                            isDirectory: false,
                            lastSyncTime: t1,
                            localMtime: t1,
                            path: "old.md",
                            remoteMtime: t1,
                            size: localBytes.byteLength
                        }
                    ])
                }
            );
            const store: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            await store.load();
            const createDirSpy = vi.fn(async (): Promise<void> => undefined);
            const deleteSpy = vi.fn(async (): Promise<void> => undefined);
            const moveSpy = vi.fn(async (): Promise<boolean> => true);
            const uploadSpy = vi.fn(async () => 0);
            const downloadOnlyCtx = {
                allowMassDeletion: false,
                batchPaths: new Set(["Sub/doc.md", "old.md", "doc.md"]),
                conflictExistingPaths: null,
                conflictExistingPathsLower: null,
                customMatchers: [],
                ensuredRemoteDirPromisesLower: new Map(),
                fallbackCaseOnlyDeleteDirs: [],
                fallbackDeleteDirs: [],
                listedConflictParentsLower: new Map(),
                maxFileSizeBytes: 0,
                migratedDirRenameCount: 0,
                movedDirPrefixes: [],
                now: t1,
                oversizedTracker: util.createSkippedPathWarningTracker(),
                plannedFileDeletePathsLower: new Set(),
                protectedDeleteDirsLower: new Set(),
                remoteDirCasingByLower: new Map(),
                remoteModifiedDeleteTracker:
                    util.createSkippedPathWarningTracker(),
                result: makeEmptyResult(t1),
                runtime: {
                    client: {
                        createDirectory: createDirSpy,
                        deleteItem: deleteSpy,
                        moveItem: moveSpy,
                        statRemote: vi.fn(async () =>
                            makeRemote("old.md", t1, localBytes.byteLength, "e1")
                        )
                    } as unknown as WebDavClient,
                    configDirLower: TEST_CONFIG_DIR.toLowerCase(),
                    executeConflict: vi.fn(async () => null),
                    executeDownload: vi.fn(async () => 0),
                    executeUpload: uploadSpy,
                    settings: {
                        ...BASE_SETTINGS,
                        syncDirection: "download_only" as const
                    },
                    stateStore: store,
                    vault
                },
                staleCaseOnlyRemoteDirCasingByLower: new Map(),
                stateChildrenByParentLower: null,
                taintedDirsLower: new Set(),
                totalFiles: 1,
                totalTrackedFiles: 1,
                typeConflictTracker: util.createSkippedPathWarningTracker(),
                warnedOversizedPathsLower: new Set()
            } as Parameters<typeof ensureRemoteAncestors>[1];

            await ensureRemoteAncestors("Sub/doc.md", downloadOnlyCtx);
            await executeTargetedCaseOnlyDirDelete("Sub", downloadOnlyCtx);
            await executeTargetedCreateOrModify("doc.md", 1, downloadOnlyCtx);
            await executeTargetedDelete("old.md", false, 1, downloadOnlyCtx);
            await dispatchRemappedTargetedRename(
                {
                    isDirectory: false,
                    oldPath: "old.md",
                    path: "doc.md",
                    timestamp: t1,
                    type: "rename"
                },
                1,
                downloadOnlyCtx
            );

            expect(createDirSpy).not.toHaveBeenCalled();
            expect(deleteSpy).not.toHaveBeenCalled();
            expect(moveSpy).not.toHaveBeenCalled();
            expect(uploadSpy).not.toHaveBeenCalled();
        }
    });

    it("T3 runtime efficiency: O(D) checkpoint ETag flushing, skip mass-delete scan without deletions, zero full-vault scans on single-file targeted edit, and no duplicate fallback rename probes", async () => {
        const t1: number = 1728928000000;
        const body: Uint8Array = new TextEncoder().encode("abc");

        // T3.1 + T3.2: executePlan skips countTrackedFilesInStore when no file deletions, and clears tainted dir ETags once across multiple checkpoints
        {
            const fileCount: number = 55;
            const initialFiles: Record<
                string,
                { content: Uint8Array; mtime: number }
            > = {};
            const localItems: LocalItem[] = [];
            const actions: SyncAction[] = [];
            for (let i: number = 0; i < fileCount; i += 1) {
                const path: string = `Folder/f${i}.md`;
                initialFiles[path] = { content: body, mtime: t1 };
                localItems.push(makeLocal(path, t1, body.byteLength));
                actions.push({
                    depth: 2,
                    isDirectory: false,
                    path,
                    type: "upload"
                });
            }
            const { adapter } = makeMemoryVault(
                initialFiles,
                ["Folder"],
                {
                    [TEST_STATE_PATH]: makeStateJson([
                        {
                            etag: "folder-etag",
                            isDirectory: true,
                            lastSyncTime: t1,
                            localMtime: t1,
                            path: "Folder",
                            remoteMtime: t1,
                            size: 0
                        }
                    ])
                }
            );
            const store: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            await store.load();
            const forEachSpy = vi.spyOn(store, "forEachRecord");
            const clearEtagSpy = vi.spyOn(store, "clearDirectoryEtag");
            const saveSpy = vi.spyOn(store, "save");
            const runtime: PlanExecutorRuntime = {
                client: {
                    getCapabilities: () => ({
                        supportsChunkedUpload: false,
                        supportsQuota: false,
                        supportsRangeDownload: false,
                        supportsRecursiveCollectionEtag: false,
                        supportsRemoteFileId: false
                    }),
                    getRemoteTarget: (): string => TARGET_URL,
                    uploadFile: vi.fn(async (path: string) =>
                        makeRemote(path, t1, body.byteLength, "e-up")
                    )
                } as unknown as WebDavClient,
                configDir: TEST_CONFIG_DIR,
                configDirLower: TEST_CONFIG_DIR.toLowerCase(),
                confirmMassDeletion: null,
                createLocalDirectory: vi.fn(async () => undefined),
                deleteLocalItem: vi.fn(async () => undefined),
                executeConflict: vi.fn(async () => null),
                executeDownload: vi.fn(async () => 0),
                executeUpload: vi.fn(async () => body.byteLength),
                renameLocalFile: vi.fn(async () => ({
                    fsPath: "",
                    localMtime: t1
                })),
                settings: BASE_SETTINGS,
                stateStore: store
            };
            const res: SyncResult = await executePlan(
                runtime,
                { actions, timestamp: t1, warnings: [] },
                localItems,
                []
            );
            expect(res.uploaded).toBe(fileCount);
            // T3.2: Zero file deletions => countTrackedFilesInStore skipped completely
            expect(forEachSpy).not.toHaveBeenCalled();
            // T3.1: Across 3 checkpoints (25, 50, end-of-phase), clearDirectoryEtag("folder") called ONLY ONCE!
            expect(saveSpy).toHaveBeenCalledTimes(3);
            expect(clearEtagSpy).toHaveBeenCalledTimes(1);
        }

        // T3.5 + T3.6: Single-file edit targeted sync performs ZERO stateStore.forEachRecord scans
        {
            const { adapter, vault } = makeMemoryVault(
                { "Notes/doc.md": { content: body, mtime: t1 + 1000 } },
                ["Notes"],
                {
                    [TEST_STATE_PATH]: makeStateJson([
                        {
                            etag: "",
                            isDirectory: true,
                            lastSyncTime: t1,
                            localMtime: t1,
                            path: "Notes",
                            remoteMtime: t1,
                            size: 0
                        },
                        {
                            etag: "e1",
                            isDirectory: false,
                            lastSyncTime: t1,
                            localMtime: t1,
                            path: "Notes/doc.md",
                            remoteMtime: t1,
                            size: 1
                        }
                    ])
                }
            );
            const store: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            await store.load();
            const forEachSpy = vi.spyOn(store, "forEachRecord");
            const engine: SyncEngine = new SyncEngine(
                vault,
                {
                    ensureRemoteBaseDir: vi.fn(async () => undefined),
                    getRemoteTarget: (): string => TARGET_URL,
                    statRemote: vi.fn(async () =>
                        makeRemote("Notes/doc.md", t1, 1, "e1")
                    ),
                    uploadFile: vi.fn(async (path: string) =>
                        makeRemote(path, t1 + 1000, body.byteLength, "e2")
                    )
                } as unknown as WebDavClient,
                store,
                BASE_SETTINGS
            );
            const res: SyncResult = await engine.runTargetedSync([
                {
                    isDirectory: false,
                    path: "Notes/doc.md",
                    timestamp: t1 + 1000,
                    type: "modify"
                }
            ]);
            expect(res.uploaded).toBe(1);
            expect(forEachSpy).not.toHaveBeenCalled();
        }

        // T3.8: Fallback rename when tryAtomicTargetedMove is NOT attempted avoids duplicate statRemote + adapter.stat on newPath
        {
            const { adapter, vault } = makeMemoryVault(
                { "new-note.md": { content: body, mtime: t1 + 2000 } },
                [],
                {
                    [TEST_STATE_PATH]: makeStateJson([
                        {
                            etag: "e-old",
                            isDirectory: false,
                            lastSyncTime: t1,
                            localMtime: t1,
                            path: "old-note.md",
                            remoteMtime: t1,
                            size: 1
                        }
                    ])
                }
            );
            const store: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const statRemoteSpy = vi.fn(
                async (path: string): Promise<RemoteItem | null> =>
                    path === "old-note.md"
                        ? makeRemote("old-note.md", t1, 1, "e-old")
                        : null
            );
            const engine: SyncEngine = new SyncEngine(
                vault,
                {
                    deleteItem: vi.fn(async () => undefined),
                    ensureRemoteBaseDir: vi.fn(async () => undefined),
                    getRemoteTarget: (): string => TARGET_URL,
                    moveItem: vi.fn(async () => true),
                    statRemote: statRemoteSpy,
                    uploadFile: vi.fn(async (path: string) =>
                        makeRemote(path, t1 + 2000, body.byteLength, "e-new")
                    )
                } as unknown as WebDavClient,
                store,
                BASE_SETTINGS
            );
            vi.spyOn(engine, "executeUpload").mockResolvedValueOnce(
                body.byteLength
            );
            const res: SyncResult = await engine.runTargetedSync([
                {
                    hasLocalModification: true,
                    isDirectory: false,
                    oldPath: "old-note.md",
                    path: "new-note.md",
                    timestamp: t1 + 2000,
                    type: "rename"
                }
            ]);
            expect(res.uploaded).toBe(1);
            const newPathRemoteStats: number = statRemoteSpy.mock.calls.filter(
                (call: unknown[]) => call[0] === "new-note.md"
            ).length;
            const newPathLocalStats: number = adapter.stat.mock.calls.filter(
                (call: unknown[]) => call[0] === "new-note.md"
            ).length;
            expect(newPathRemoteStats).toBe(1);
            expect(newPathLocalStats).toBe(1);
        }
    });

    it("T2.6-T2.8, T2.11 move, T3.4, and T3.7 verify abort early exits, excluded oldPath, conflict abort after list, download_only atomic move, preview store count, and lazy 2nd dir migration index", async () => {
        const t1: number = 1728928000000;
        const body: Uint8Array = new TextEncoder().encode("payload");

        // T2.6: Phase 2/3/4 early exits return cancelled when signal aborts after Phase 1 completes
        {
            const controller: AbortController = new AbortController();
            const { adapter, vault } = makeMemoryVault(
                { "file.md": { content: body, mtime: t1 } },
                ["Dir1"],
                { [TEST_STATE_PATH]: makeStateJson([]) }
            );
            const store: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const engine: SyncEngine = new SyncEngine(
                vault,
                {
                    createDirectory: vi.fn(async () => {
                        controller.abort();
                    }),
                    ensureRemoteBaseDir: vi.fn(async () => undefined),
                    getRemoteTarget: (): string => TARGET_URL,
                    statRemote: vi.fn(async () => null)
                } as unknown as WebDavClient,
                store,
                BASE_SETTINGS
            );
            const res: SyncResult = await engine.runTargetedSync(
                [
                    {
                        isDirectory: true,
                        path: "Dir1",
                        timestamp: t1,
                        type: "create"
                    },
                    {
                        isDirectory: false,
                        path: "file.md",
                        timestamp: t1 + 1,
                        type: "create"
                    }
                ],
                controller.signal
            );
            expect(res.cancelled).toBe(true);
            expect(res.uploaded).toBe(0);
        }

        // T2.7: Excluded oldPath in targeted rename treats oldState as undefined (no atomic move/delete on excluded oldPath)
        {
            const { adapter, vault } = makeMemoryVault(
                { "visible.md": { content: body, mtime: t1 } },
                [],
                {
                    [TEST_STATE_PATH]: makeStateJson([
                        {
                            etag: "e-ignored",
                            isDirectory: false,
                            lastSyncTime: t1,
                            localMtime: t1,
                            path: "ignored/secret.md",
                            remoteMtime: t1,
                            size: body.byteLength
                        }
                    ])
                }
            );
            const store: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            await store.load();
            const moveSpy = vi.fn(async () => true);
            const deleteSpy = vi.fn(async () => undefined);
            const uploadSpy = vi.fn(async () => body.byteLength);
            const ctx = {
                allowMassDeletion: false,
                batchPaths: new Set(["ignored/secret.md", "visible.md"]),
                conflictExistingPaths: null,
                conflictExistingPathsLower: null,
                customMatchers: util.compileIgnorePatterns(["ignored/**"]),
                ensuredRemoteDirPromisesLower: new Map(),
                fallbackCaseOnlyDeleteDirs: [],
                fallbackDeleteDirs: [],
                listedConflictParentsLower: new Map(),
                maxFileSizeBytes: 0,
                migratedDirRenameCount: 0,
                movedDirPrefixes: [],
                now: t1,
                oversizedTracker: util.createSkippedPathWarningTracker(),
                plannedFileDeletePathsLower: new Set(),
                protectedDeleteDirsLower: new Set(),
                remoteDirCasingByLower: new Map(),
                remoteModifiedDeleteTracker:
                    util.createSkippedPathWarningTracker(),
                result: makeEmptyResult(t1),
                runtime: {
                    client: {
                        deleteItem: deleteSpy,
                        moveItem: moveSpy,
                        statRemote: vi.fn(async () => null)
                    } as unknown as WebDavClient,
                    configDirLower: TEST_CONFIG_DIR.toLowerCase(),
                    executeConflict: vi.fn(async () => null),
                    executeDownload: vi.fn(async () => 0),
                    executeUpload: uploadSpy,
                    settings: BASE_SETTINGS,
                    stateStore: store,
                    vault
                },
                staleCaseOnlyRemoteDirCasingByLower: new Map(),
                stateChildrenByParentLower: null,
                taintedDirsLower: new Set(),
                totalFiles: 1,
                totalTrackedFiles: null,
                typeConflictTracker: util.createSkippedPathWarningTracker(),
                warnedOversizedPathsLower: new Set()
            } as Parameters<typeof dispatchRemappedTargetedRename>[2];

            await dispatchRemappedTargetedRename(
                {
                    isDirectory: false,
                    oldPath: "ignored/secret.md",
                    path: "visible.md",
                    timestamp: t1,
                    type: "rename"
                },
                1,
                ctx
            );
            expect(moveSpy).not.toHaveBeenCalled();
            expect(deleteSpy).not.toHaveBeenCalled();
            expect(uploadSpy).toHaveBeenCalledTimes(1);
        }

        // T2.8: executeTargetedConflict returns null without invoking executeConflict if result.aborted becomes true during ensureConflictParentListed
        {
            const { adapter, vault } = makeMemoryVault(
                { "c.md": { content: body, mtime: t1 } },
                [],
                { [TEST_STATE_PATH]: makeStateJson([]) }
            );
            const store: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            await store.load();
            const result: SyncResult = makeEmptyResult(t1);
            const conflictSpy = vi.fn(async () => null);
            adapter.list.mockImplementationOnce(async (): Promise<ListedFiles> => {
                result.aborted = true;
                return { files: [], folders: [] };
            });
            const outcome = await executeTargetedConflict(
                "c.md",
                new Map([["c.md", makeLocal("c.md", t1, body.byteLength)]]),
                new Map([["c.md", makeRemote("c.md", t1, body.byteLength, "e")]]),
                1,
                {
                    allowMassDeletion: false,
                    batchPaths: new Set(["c.md"]),
                    conflictExistingPaths: null,
                    conflictExistingPathsLower: null,
                    customMatchers: [],
                    ensuredRemoteDirPromisesLower: new Map(),
                    fallbackCaseOnlyDeleteDirs: [],
                    fallbackDeleteDirs: [],
                    listedConflictParentsLower: new Map(),
                    maxFileSizeBytes: 0,
                    migratedDirRenameCount: 0,
                    movedDirPrefixes: [],
                    now: t1,
                    oversizedTracker: util.createSkippedPathWarningTracker(),
                    plannedFileDeletePathsLower: new Set(),
                    protectedDeleteDirsLower: new Set(),
                    remoteDirCasingByLower: new Map(),
                    remoteModifiedDeleteTracker:
                        util.createSkippedPathWarningTracker(),
                    result,
                    runtime: {
                        client: {} as unknown as WebDavClient,
                        configDirLower: TEST_CONFIG_DIR.toLowerCase(),
                        executeConflict: conflictSpy,
                        executeDownload: vi.fn(async () => 0),
                        executeUpload: vi.fn(async () => 0),
                        settings: BASE_SETTINGS,
                        stateStore: store,
                        vault
                    },
                    staleCaseOnlyRemoteDirCasingByLower: new Map(),
                    stateChildrenByParentLower: null,
                    taintedDirsLower: new Set(),
                    totalFiles: 1,
                    totalTrackedFiles: null,
                    typeConflictTracker: util.createSkippedPathWarningTracker(),
                    warnedOversizedPathsLower: new Set()
                } as Parameters<typeof executeTargetedConflict>[4]
            );
            expect(outcome).toBeNull();
            expect(conflictSpy).not.toHaveBeenCalled();
        }

        // T2.11 direct tryAtomicTargetedMove download_only guard
        {
            const { adapter, vault } = makeMemoryVault({}, [], {
                [TEST_STATE_PATH]: makeStateJson([])
            });
            const store: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            await store.load();
            const moveSpy = vi.fn(async () => true);
            const moved: boolean = await tryAtomicTargetedMove(
                "a.md",
                "b.md",
                "a.md",
                makeRemote("a.md", t1, 5, "e1"),
                {
                    etag: "e1",
                    isDirectory: false,
                    lastSyncTime: t1,
                    localMtime: t1,
                    path: "a.md",
                    remoteMtime: t1,
                    size: 5
                },
                { ctime: t1, mtime: t1, size: 5, type: "file" },
                undefined,
                false,
                {
                    allowMassDeletion: false,
                    batchPaths: new Set(["a.md", "b.md"]),
                    conflictExistingPaths: null,
                    conflictExistingPathsLower: null,
                    customMatchers: [],
                    ensuredRemoteDirPromisesLower: new Map(),
                    fallbackCaseOnlyDeleteDirs: [],
                    fallbackDeleteDirs: [],
                    listedConflictParentsLower: new Map(),
                    maxFileSizeBytes: 0,
                    migratedDirRenameCount: 0,
                    movedDirPrefixes: [],
                    now: t1,
                    oversizedTracker: util.createSkippedPathWarningTracker(),
                    plannedFileDeletePathsLower: new Set(),
                    protectedDeleteDirsLower: new Set(),
                    remoteDirCasingByLower: new Map(),
                    remoteModifiedDeleteTracker:
                        util.createSkippedPathWarningTracker(),
                    result: makeEmptyResult(t1),
                    runtime: {
                        client: { moveItem: moveSpy } as unknown as WebDavClient,
                        configDirLower: TEST_CONFIG_DIR.toLowerCase(),
                        executeConflict: vi.fn(async () => null),
                        executeDownload: vi.fn(async () => 0),
                        executeUpload: vi.fn(async () => 0),
                        settings: {
                            ...BASE_SETTINGS,
                            syncDirection: "download_only"
                        },
                        stateStore: store,
                        vault
                    },
                    staleCaseOnlyRemoteDirCasingByLower: new Map(),
                    stateChildrenByParentLower: null,
                    taintedDirsLower: new Set(),
                    totalFiles: 1,
                    totalTrackedFiles: null,
                    typeConflictTracker: util.createSkippedPathWarningTracker(),
                    warnedOversizedPathsLower: new Set()
                } as Parameters<typeof tryAtomicTargetedMove>[8]
            );
            expect(moved).toBe(false);
            expect(moveSpy).not.toHaveBeenCalled();
        }

        // T3.4: previewSync skips countTrackedFilesInStore on target drift and uses it otherwise
        {
            const { adapter, vault } = makeMemoryVault({}, [], {
                [TEST_STATE_PATH]: makeStateJson(
                    [
                        {
                            etag: "e1",
                            isDirectory: false,
                            lastSyncTime: t1,
                            localMtime: t1,
                            path: "tracked.md",
                            remoteMtime: t1,
                            size: 10
                        }
                    ],
                    {
                        remoteTarget:
                            "https://old.example.com/remote.php/dav/files/alice/Vault"
                    }
                )
            });
            const store: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const forEachSpy = vi.spyOn(store, "forEachRecord");
            const engine: SyncEngine = new SyncEngine(
                vault,
                {
                    getRemoteTarget: (): string => TARGET_URL,
                    probeConnection: vi.fn(async () => ({
                        baseDirExists: true,
                        ok: true
                    })),
                    walkRemote: vi.fn(async () => [])
                } as unknown as WebDavClient,
                store,
                BASE_SETTINGS
            );
            const preview = await engine.previewSync();
            expect(preview.warnings.length).toBeGreaterThanOrEqual(1);
            expect(forEachSpy).not.toHaveBeenCalled();
        }

        // T3.7: First actual dir migration avoids building stateChildrenByParentLower; second builds it once
        {
            const { adapter, vault } = makeMemoryVault(
                {},
                ["A2", "B2"],
                {
                    [TEST_STATE_PATH]: makeStateJson([
                        {
                            etag: "",
                            isDirectory: true,
                            lastSyncTime: t1,
                            localMtime: t1,
                            path: "A1",
                            remoteMtime: t1,
                            size: 0
                        },
                        {
                            etag: "ea",
                            isDirectory: false,
                            lastSyncTime: t1,
                            localMtime: t1,
                            path: "A1/file.md",
                            remoteMtime: t1,
                            size: 5
                        },
                        {
                            etag: "",
                            isDirectory: true,
                            lastSyncTime: t1,
                            localMtime: t1,
                            path: "B1",
                            remoteMtime: t1,
                            size: 0
                        },
                        {
                            etag: "eb",
                            isDirectory: false,
                            lastSyncTime: t1,
                            localMtime: t1,
                            path: "B1/file.md",
                            remoteMtime: t1,
                            size: 5
                        }
                    ])
                }
            );
            const store: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            await store.load();
            const forEachSpy = vi.spyOn(store, "forEachRecord");
            const ctx = {
                allowMassDeletion: false,
                batchPaths: new Set(["A1", "A2", "B1", "B2"]),
                conflictExistingPaths: null,
                conflictExistingPathsLower: null,
                customMatchers: [],
                ensuredRemoteDirPromisesLower: new Map(),
                fallbackCaseOnlyDeleteDirs: [],
                fallbackDeleteDirs: [],
                listedConflictParentsLower: new Map(),
                maxFileSizeBytes: 0,
                migratedDirRenameCount: 0,
                movedDirPrefixes: [],
                now: t1,
                oversizedTracker: util.createSkippedPathWarningTracker(),
                plannedFileDeletePathsLower: new Set(),
                protectedDeleteDirsLower: new Set(),
                remoteDirCasingByLower: new Map(),
                remoteModifiedDeleteTracker:
                    util.createSkippedPathWarningTracker(),
                result: makeEmptyResult(t1),
                runtime: {
                    client: {
                        moveItem: vi.fn(async () => true),
                        statRemote: vi.fn(async (p: string) =>
                            p === "A1" || p === "B1"
                                ? makeRemote(p, t1, 0, "e-dir", true)
                                : null
                        )
                    } as unknown as WebDavClient,
                    configDirLower: TEST_CONFIG_DIR.toLowerCase(),
                    executeConflict: vi.fn(async () => null),
                    executeDownload: vi.fn(async () => 0),
                    executeUpload: vi.fn(async () => 0),
                    settings: BASE_SETTINGS,
                    stateStore: store,
                    vault
                },
                staleCaseOnlyRemoteDirCasingByLower: new Map(),
                stateChildrenByParentLower: null,
                taintedDirsLower: new Set(),
                totalFiles: 1,
                totalTrackedFiles: null,
                typeConflictTracker: util.createSkippedPathWarningTracker(),
                warnedOversizedPathsLower: new Set()
            } as Parameters<typeof dispatchRemappedTargetedRename>[2];

            await dispatchRemappedTargetedRename(
                {
                    isDirectory: true,
                    oldPath: "A1",
                    path: "A2",
                    timestamp: t1,
                    type: "rename"
                },
                1,
                ctx
            );
            expect(ctx.migratedDirRenameCount).toBe(1);
            expect(ctx.stateChildrenByParentLower).toBeNull();
            expect(forEachSpy).toHaveBeenCalledTimes(1);

            await dispatchRemappedTargetedRename(
                {
                    isDirectory: true,
                    oldPath: "B1",
                    path: "B2",
                    timestamp: t1 + 1,
                    type: "rename"
                },
                1,
                ctx
            );
            expect(ctx.migratedDirRenameCount).toBe(2);
            expect(ctx.stateChildrenByParentLower).not.toBeNull();
            expect(store.getRecord("A2/file.md")).toBeDefined();
            expect(store.getRecord("B2/file.md")).toBeDefined();
        }
    });

    it("SYNC-10 resolves directory self-casing from remoteDirCasingByLower across ancestor ensure, dir create, and dir delete", async () => {
        const t1: number = 1728928000000;
        const body: Uint8Array = new TextEncoder().encode("hello-case");

        // 1. File create under case-differing tracked dirs (notes/sub/new.md with tracked Notes and Notes/Sub)
        {
            const { adapter, vault } = makeMemoryVault(
                { "notes/sub/new.md": { content: body, mtime: t1 } },
                ["notes", "notes/sub"],
                {
                    [TEST_STATE_PATH]: makeStateJson([
                        {
                            etag: "",
                            isDirectory: true,
                            lastSyncTime: t1,
                            localMtime: t1,
                            path: "Notes",
                            remoteMtime: t1,
                            size: 0
                        },
                        {
                            etag: "",
                            isDirectory: true,
                            lastSyncTime: t1,
                            localMtime: t1,
                            path: "Notes/Sub",
                            remoteMtime: t1,
                            size: 0
                        }
                    ])
                }
            );
            const store: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const createdDirs: string[] = [];
            const uploadedPaths: string[] = [];
            const engine: SyncEngine = new SyncEngine(
                vault,
                {
                    createDirectory: vi.fn(async (dirPath: string) => {
                        createdDirs.push(dirPath);
                    }),
                    ensureRemoteBaseDir: vi.fn(async () => undefined),
                    getRemoteTarget: (): string => TARGET_URL,
                    statRemote: vi.fn(async () => null),
                    uploadFile: vi.fn(
                        async (
                            uploadPath: string,
                            data: ArrayBuffer
                        ): Promise<RemoteItem> => {
                            uploadedPaths.push(uploadPath);
                            return makeRemote(
                                uploadPath,
                                t1,
                                data.byteLength,
                                "e-new"
                            );
                        }
                    )
                } as unknown as WebDavClient,
                store,
                BASE_SETTINGS
            );
            const res: SyncResult = await engine.runTargetedSync([
                {
                    isDirectory: false,
                    path: "notes/sub/new.md",
                    timestamp: t1 + 1000,
                    type: "create"
                }
            ]);
            expect(res.errors).toEqual([]);
            expect(createdDirs).toEqual([]);
            expect(uploadedPaths).toEqual(["Notes/Sub/new.md"]);
        }

        // 2. Directory delete with case-differing path (delete notes when Notes is tracked)
        {
            const { adapter, vault } = makeMemoryVault(
                {},
                [],
                {
                    [TEST_STATE_PATH]: makeStateJson([
                        {
                            etag: "",
                            isDirectory: true,
                            lastSyncTime: t1,
                            localMtime: t1,
                            path: "Notes",
                            remoteMtime: t1,
                            size: 0
                        }
                    ])
                }
            );
            const store: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const probedPaths: string[] = [];
            const deletedDirs: string[] = [];
            const engine: SyncEngine = new SyncEngine(
                vault,
                {
                    deleteItem: vi.fn(
                        async (delPath: string, isDir: boolean) => {
                            if (isDir) {
                                deletedDirs.push(delPath);
                            }
                        }
                    ),
                    ensureRemoteBaseDir: vi.fn(async () => undefined),
                    getRemoteTarget: (): string => TARGET_URL,
                    statRemote: vi.fn(
                        async (probePath: string): Promise<RemoteItem | null> => {
                            probedPaths.push(probePath);
                            return probePath === "Notes"
                                ? makeRemote("Notes", t1, 0, "e-dir", true)
                                : null;
                        }
                    )
                } as unknown as WebDavClient,
                store,
                BASE_SETTINGS
            );
            const res: SyncResult = await engine.runTargetedSync([
                {
                    isDirectory: true,
                    path: "notes",
                    timestamp: t1 + 1000,
                    type: "delete"
                }
            ]);
            expect(res.errors).toEqual([]);
            expect(probedPaths).toEqual(["Notes"]);
            expect(deletedDirs).toEqual(["Notes"]);
            expect(store.getRecord("Notes")).toBeUndefined();
        }

        // 3. Directory create under case-differing tracked ancestor records resolved remote path
        {
            const { adapter, vault } = makeMemoryVault(
                { "notes/sub/child/doc.md": { content: body, mtime: t1 } },
                ["notes", "notes/sub", "notes/sub/child"],
                {
                    [TEST_STATE_PATH]: makeStateJson([
                        {
                            etag: "",
                            isDirectory: true,
                            lastSyncTime: t1,
                            localMtime: t1,
                            path: "Notes",
                            remoteMtime: t1,
                            size: 0
                        },
                        {
                            etag: "",
                            isDirectory: true,
                            lastSyncTime: t1,
                            localMtime: t1,
                            path: "Notes/Sub",
                            remoteMtime: t1,
                            size: 0
                        }
                    ])
                }
            );
            const store: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const createdDirs: string[] = [];
            const uploadedPaths: string[] = [];
            const engine: SyncEngine = new SyncEngine(
                vault,
                {
                    createDirectory: vi.fn(async (dirPath: string) => {
                        createdDirs.push(dirPath);
                    }),
                    ensureRemoteBaseDir: vi.fn(async () => undefined),
                    getRemoteTarget: (): string => TARGET_URL,
                    statRemote: vi.fn(async () => null),
                    uploadFile: vi.fn(
                        async (
                            uploadPath: string,
                            data: ArrayBuffer
                        ): Promise<RemoteItem> => {
                            uploadedPaths.push(uploadPath);
                            return makeRemote(
                                uploadPath,
                                t1,
                                data.byteLength,
                                "e-doc"
                            );
                        }
                    )
                } as unknown as WebDavClient,
                store,
                BASE_SETTINGS
            );
            const res: SyncResult = await engine.runTargetedSync([
                {
                    isDirectory: true,
                    path: "notes/sub/child",
                    timestamp: t1 + 1000,
                    type: "create"
                },
                {
                    isDirectory: false,
                    path: "notes/sub/child/doc.md",
                    timestamp: t1 + 1001,
                    type: "create"
                }
            ]);
            expect(res.errors).toEqual([]);
            expect(createdDirs).toEqual(["Notes/Sub/child"]);
            expect(uploadedPaths).toEqual(["Notes/Sub/child/doc.md"]);
            expect(store.getRecord("notes/sub/child")?.path).toBe(
                "Notes/Sub/child"
            );
        }
    });

    it("SEC-02 declines atomic directory MOVE when tracked descendants would become custom-ignored at destination", async () => {
        const t1: number = 1728928000000;
        const publicBytes: Uint8Array = new TextEncoder().encode("public-note");
        const secretBytes: Uint8Array = new TextEncoder().encode("top-secret!");
        const { adapter, vault } = makeMemoryVault(
            {
                "archive/private/secret.md": {
                    content: secretBytes,
                    mtime: t1
                },
                "archive/public.md": { content: publicBytes, mtime: t1 }
            },
            ["archive", "archive/private"],
            {
                [TEST_STATE_PATH]: makeStateJson([
                    {
                        etag: "",
                        isDirectory: true,
                        lastSyncTime: t1,
                        localMtime: t1,
                        path: "notes",
                        remoteMtime: t1,
                        size: 0
                    },
                    {
                        etag: "",
                        isDirectory: true,
                        lastSyncTime: t1,
                        localMtime: t1,
                        path: "notes/private",
                        remoteMtime: t1,
                        size: 0
                    },
                    {
                        etag: "e-secret",
                        isDirectory: false,
                        lastSyncTime: t1,
                        localMtime: t1,
                        path: "notes/private/secret.md",
                        remoteMtime: t1,
                        size: secretBytes.byteLength
                    },
                    {
                        etag: "e-public",
                        isDirectory: false,
                        lastSyncTime: t1,
                        localMtime: t1,
                        path: "notes/public.md",
                        remoteMtime: t1,
                        size: publicBytes.byteLength
                    }
                ])
            }
        );
        const store: SyncStateStore = new SyncStateStore(
            adapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const remoteDirs: Set<string> = new Set<string>([
            "notes",
            "notes/private"
        ]);
        const remoteFiles: Map<string, RemoteItem> = new Map<string, RemoteItem>([
            [
                "notes/private/secret.md",
                makeRemote(
                    "notes/private/secret.md",
                    t1,
                    secretBytes.byteLength,
                    "e-secret"
                )
            ],
            [
                "notes/public.md",
                makeRemote(
                    "notes/public.md",
                    t1,
                    publicBytes.byteLength,
                    "e-public"
                )
            ]
        ]);
        const dirMoveCalls: string[] = [];
        const createdDirs: string[] = [];
        const deletedPaths: string[] = [];
        const uploadedPaths: string[] = [];
        const client = {
            createDirectory: vi.fn(async (dirPath: string) => {
                createdDirs.push(dirPath);
                remoteDirs.add(dirPath);
            }),
            deleteItem: vi.fn(async (delPath: string, isDir: boolean) => {
                deletedPaths.push(delPath);
                if (isDir) {
                    remoteDirs.delete(delPath);
                } else {
                    remoteFiles.delete(delPath);
                }
            }),
            ensureRemoteBaseDir: vi.fn(async () => undefined),
            getRemoteTarget: (): string => TARGET_URL,
            moveItem: vi.fn(
                async (
                    src: string,
                    dest: string,
                    isDir: boolean
                ): Promise<boolean> => {
                    if (isDir) {
                        dirMoveCalls.push(`${src}->${dest}`);
                        return true;
                    }
                    const existing: RemoteItem | undefined =
                        remoteFiles.get(src);
                    if (existing === undefined) {
                        return false;
                    }
                    remoteFiles.delete(src);
                    remoteFiles.set(dest, { ...existing, path: dest });
                    return true;
                }
            ),
            statRemote: vi.fn(
                async (probePath: string): Promise<RemoteItem | null> => {
                    const file: RemoteItem | undefined =
                        remoteFiles.get(probePath);
                    if (file !== undefined) {
                        return file;
                    }
                    if (remoteDirs.has(probePath)) {
                        return makeRemote(probePath, t1, 0, "e-dir", true);
                    }
                    return null;
                }
            ),
            uploadFile: vi.fn(
                async (
                    uploadPath: string,
                    data: ArrayBuffer
                ): Promise<RemoteItem> => {
                    uploadedPaths.push(uploadPath);
                    const item: RemoteItem = makeRemote(
                        uploadPath,
                        t1,
                        data.byteLength,
                        "e-up"
                    );
                    remoteFiles.set(uploadPath, item);
                    return item;
                }
            )
        } as unknown as WebDavClient;

        const engine: SyncEngine = new SyncEngine(vault, client, store, {
            ...BASE_SETTINGS,
            ignorePatterns: "/archive/private/**"
        });
        const res: SyncResult = await engine.runTargetedSync([
            {
                isDirectory: true,
                oldPath: "notes",
                path: "archive",
                timestamp: t1 + 1000,
                type: "rename"
            },
            {
                isDirectory: true,
                oldPath: "notes/private",
                path: "archive/private",
                timestamp: t1 + 1001,
                type: "rename"
            },
            {
                isDirectory: false,
                oldPath: "notes/private/secret.md",
                path: "archive/private/secret.md",
                timestamp: t1 + 1002,
                type: "rename"
            },
            {
                isDirectory: false,
                oldPath: "notes/public.md",
                path: "archive/public.md",
                timestamp: t1 + 1003,
                type: "rename"
            }
        ]);

        expect(res.errors).toEqual([]);
        expect(dirMoveCalls).toEqual([]);
        expect(createdDirs).toEqual(["archive"]);
        expect(uploadedPaths).not.toContain("archive/private/secret.md");
        expect(remoteFiles.has("archive/private/secret.md")).toBe(false);
        expect(remoteDirs.has("archive/private")).toBe(false);
        expect(remoteFiles.has("archive/public.md")).toBe(true);
        expect(deletedPaths).toContain("notes/private/secret.md");
        expect(deletedPaths).toContain("notes/private");
        expect(deletedPaths).toContain("notes");
        expect(remoteFiles.has("notes/private/secret.md")).toBe(false);

        // Also verify indexed-state path (stateChildrenByParentLower populated) declines atomic MOVE directly
        const { adapter: indexedAdapter, vault: indexedVault } =
            makeMemoryVault({}, ["archive", "archive/private"], {
                [TEST_STATE_PATH]: makeStateJson([
                    {
                        etag: "",
                        isDirectory: true,
                        lastSyncTime: t1,
                        localMtime: t1,
                        path: "notes",
                        remoteMtime: t1,
                        size: 0
                    },
                    {
                        etag: "",
                        isDirectory: true,
                        lastSyncTime: t1,
                        localMtime: t1,
                        path: "notes/private",
                        remoteMtime: t1,
                        size: 0
                    },
                    {
                        etag: "e-secret",
                        isDirectory: false,
                        lastSyncTime: t1,
                        localMtime: t1,
                        path: "notes/private/secret.md",
                        remoteMtime: t1,
                        size: secretBytes.byteLength
                    }
                ])
            });
        const indexedStore: SyncStateStore = new SyncStateStore(
            indexedAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        await indexedStore.load();
        const indexedMoveSpy = vi.fn(async (): Promise<boolean> => true);
        const stateChildren: Map<string, Map<string, string>> = new Map([
            ["notes", new Map([["notes/private", "notes/private"]])],
            [
                "notes/private",
                new Map([
                    ["notes/private/secret.md", "notes/private/secret.md"]
                ])
            ]
        ]);
        const indexedMoved: boolean = await tryAtomicTargetedMove(
            "notes",
            "archive",
            "notes",
            makeRemote("notes", t1, 0, "e-dir", true),
            {
                etag: "",
                isDirectory: true,
                lastSyncTime: t1,
                localMtime: t1,
                path: "notes",
                remoteMtime: t1,
                size: 0
            },
            { ctime: t1, mtime: t1, size: 0, type: "folder" },
            undefined,
            true,
            {
                allowMassDeletion: false,
                batchPaths: new Set(["notes", "archive"]),
                conflictExistingPaths: null,
                conflictExistingPathsLower: null,
                customMatchers: util.compileIgnorePatterns([
                    "/archive/private/**"
                ]),
                ensuredRemoteDirPromisesLower: new Map(),
                fallbackCaseOnlyDeleteDirs: [],
                fallbackDeleteDirs: [],
                listedConflictParentsLower: new Map(),
                maxFileSizeBytes: 0,
                migratedDirRenameCount: 2,
                movedDirPrefixes: [],
                now: t1,
                oversizedTracker: util.createSkippedPathWarningTracker(),
                plannedFileDeletePathsLower: new Set(),
                protectedDeleteDirsLower: new Set(),
                remoteDirCasingByLower: new Map(),
                remoteModifiedDeleteTracker:
                    util.createSkippedPathWarningTracker(),
                result: makeEmptyResult(t1),
                runtime: {
                    client: {
                        moveItem: indexedMoveSpy
                    } as unknown as WebDavClient,
                    configDirLower: TEST_CONFIG_DIR.toLowerCase(),
                    executeConflict: vi.fn(async () => null),
                    executeDownload: vi.fn(async () => 0),
                    executeUpload: vi.fn(async () => 0),
                    settings: BASE_SETTINGS,
                    stateStore: indexedStore,
                    vault: indexedVault
                },
                staleCaseOnlyRemoteDirCasingByLower: new Map(),
                stateChildrenByParentLower: stateChildren,
                taintedDirsLower: new Set(),
                totalFiles: 1,
                totalTrackedFiles: null,
                typeConflictTracker: util.createSkippedPathWarningTracker(),
                warnedOversizedPathsLower: new Set()
            } as Parameters<typeof tryAtomicTargetedMove>[8]
        );
        expect(indexedMoved).toBe(false);
        expect(indexedMoveSpy).not.toHaveBeenCalled();
    });

    it("SYNC-11 aborts remote-modified delete recovery without clobbering a file recreated locally while download is in flight", async () => {
        const t1: number = 1728928000000;
        const t2: number = t1 + 5000;
        const remoteBytes: Uint8Array = new TextEncoder().encode(
            "remote-recovery-v2"
        );
        const recreatedBytes: Uint8Array = new TextEncoder().encode(
            "user-recreated-local"
        );
        const { adapter, files, vault } = makeMemoryVault(
            {},
            [],
            {
                [TEST_STATE_PATH]: makeStateJson([
                    {
                        etag: "e1",
                        isDirectory: false,
                        lastSyncTime: t1,
                        localMtime: t1,
                        path: "note.md",
                        remoteMtime: t1,
                        size: 10
                    }
                ])
            }
        );
        const store: SyncStateStore = new SyncStateStore(
            adapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const engine: SyncEngine = new SyncEngine(
            vault,
            {
                downloadFileWithMetadata: vi.fn(async () => {
                    // Simulate user recreating note.md locally while recovery download is in flight
                    files.set("note.md", {
                        content: recreatedBytes,
                        mtime: t2 + 1000
                    });
                    return {
                        content: remoteBytes.slice().buffer,
                        etag: "e2",
                        mtime: t2
                    };
                }),
                ensureRemoteBaseDir: vi.fn(async () => undefined),
                getRemoteTarget: (): string => TARGET_URL,
                statRemote: vi.fn(async () =>
                    makeRemote("note.md", t2, remoteBytes.byteLength, "e2")
                )
            } as unknown as WebDavClient,
            store,
            BASE_SETTINGS
        );

        const res: SyncResult = await engine.runTargetedSync([
            {
                isDirectory: false,
                path: "note.md",
                timestamp: t2,
                type: "delete"
            }
        ]);

        expect(res.downloaded).toBe(0);
        expect(res.errors.length).toBe(1);
        expect(res.errors[0]).toContain("local file appeared on disk");
        expect(adapter.writeBinary).not.toHaveBeenCalled();
        expect(new TextDecoder().decode(files.get("note.md")?.content)).toBe(
            "user-recreated-local"
        );
    });

    it("SYNC-12 avoids overwriting oldRemote, preserves weak ETag, ensures ancestors early, and avoids double upload on case-only modified remote rename", async () => {
        const t1: number = 1728928000000;
        const t2: number = t1 + 10_000;
        const t3: number = t2 + 10_000;
        const baseBytes: Uint8Array = new TextEncoder().encode("base-v1");
        const localNewBytes: Uint8Array = new TextEncoder().encode(
            "local-winner-v3"
        );
        const remoteModBytes: Uint8Array = new TextEncoder().encode(
            "remote-edited-v2"
        );
        const mergedBytes: Uint8Array = new TextEncoder().encode(
            "merged-final-content"
        );

        // 1. newest_wins (local newer) with weak ETag: single upload to note.md, Note.md never PUT, weak ETag preserved on DELETE
        {
            const { adapter, vault } = makeMemoryVault(
                { "note.md": { content: localNewBytes, mtime: t3 } },
                [],
                {
                    [TEST_STATE_PATH]: makeStateJson([
                        {
                            etag: "e1",
                            isDirectory: false,
                            lastSyncTime: t1,
                            localMtime: t1,
                            path: "Note.md",
                            remoteMtime: t1,
                            size: baseBytes.byteLength
                        }
                    ])
                }
            );
            const store: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const uploadedPaths: string[] = [];
            const deleteSpy = vi.fn(async () => undefined);
            const engine: SyncEngine = new SyncEngine(
                vault,
                {
                    deleteItem: deleteSpy,
                    ensureRemoteBaseDir: vi.fn(async () => undefined),
                    getRemoteTarget: (): string => TARGET_URL,
                    statRemote: vi.fn(
                        async (probePath: string): Promise<RemoteItem | null> =>
                            probePath === "Note.md"
                                ? makeRemote(
                                      "Note.md",
                                      t2,
                                      remoteModBytes.byteLength,
                                      "w-e2",
                                      false,
                                      { isWeakEtag: true }
                                  )
                                : null
                    ),
                    uploadFile: vi.fn(
                        async (
                            uploadPath: string,
                            data: ArrayBuffer
                        ): Promise<RemoteItem> => {
                            uploadedPaths.push(uploadPath);
                            return makeRemote(
                                uploadPath,
                                t3,
                                data.byteLength,
                                "e-new-strong"
                            );
                        }
                    )
                } as unknown as WebDavClient,
                store,
                { ...BASE_SETTINGS, conflictStrategy: "newest_wins" }
            );
            const res: SyncResult = await engine.runTargetedSync([
                {
                    isDirectory: false,
                    oldPath: "Note.md",
                    path: "note.md",
                    timestamp: t3,
                    type: "rename"
                }
            ]);

            expect(res.errors).toEqual([]);
            expect(uploadedPaths).toEqual(["note.md"]);
            expect(res.conflictsResolved).toBe(1);
            expect(res.summary.conflictsNewestWins).toBe(1);
            expect(res.uploaded).toBe(0);
            expect(res.summary.bytesUploaded).toBe(localNewBytes.byteLength);
            expect(deleteSpy).toHaveBeenCalledWith(
                "Note.md",
                false,
                undefined,
                "w-e2",
                true
            );
            expect(store.getRecord("note.md")?.path).toBe("note.md");
            expect(store.getRecord("note.md")?.etag).toBe("e-new-strong");
        }

        // 2. interactive keep_local and merge with weak ETag: single upload to note.md, Note.md never PUT, weak ETag preserved on DELETE
        for (const mode of ["keep_local", "merge"] as const) {
            const { adapter, vault } = makeMemoryVault(
                { "note.md": { content: localNewBytes, mtime: t3 } },
                [],
                {
                    [TEST_STATE_PATH]: makeStateJson([
                        {
                            etag: "e1",
                            isDirectory: false,
                            lastSyncTime: t1,
                            localMtime: t1,
                            path: "Note.md",
                            remoteMtime: t1,
                            size: baseBytes.byteLength
                        }
                    ])
                }
            );
            const store: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const uploadedPaths: string[] = [];
            const deleteSpy = vi.fn(async () => undefined);
            const engine: SyncEngine = new SyncEngine(
                vault,
                {
                    deleteItem: deleteSpy,
                    downloadFileWithMetadata: vi.fn(async () => ({
                        content: remoteModBytes.slice().buffer,
                        etag: "w-e2",
                        isWeakEtag: true,
                        mtime: t2
                    })),
                    ensureRemoteBaseDir: vi.fn(async () => undefined),
                    getRemoteTarget: (): string => TARGET_URL,
                    statRemote: vi.fn(
                        async (probePath: string): Promise<RemoteItem | null> =>
                            probePath === "Note.md"
                                ? makeRemote(
                                      "Note.md",
                                      t2,
                                      remoteModBytes.byteLength,
                                      "w-e2",
                                      false,
                                      { isWeakEtag: true }
                                  )
                                : null
                    ),
                    uploadFile: vi.fn(
                        async (
                            uploadPath: string,
                            data: ArrayBuffer
                        ): Promise<RemoteItem> => {
                            uploadedPaths.push(uploadPath);
                            return makeRemote(
                                uploadPath,
                                t3,
                                data.byteLength,
                                `e-${mode}`
                            );
                        }
                    )
                } as unknown as WebDavClient,
                store,
                { ...BASE_SETTINGS, conflictStrategy: "interactive" },
                null,
                null,
                null,
                async () =>
                    mode === "merge"
                        ? {
                              choice: "merge",
                              mergedContent: mergedBytes.slice().buffer
                          }
                        : { choice: "keep_local" }
            );
            const res: SyncResult = await engine.runTargetedSync([
                {
                    isDirectory: false,
                    oldPath: "Note.md",
                    path: "note.md",
                    timestamp: t3,
                    type: "rename"
                }
            ]);

            const expectedBytes: number =
                mode === "merge"
                    ? mergedBytes.byteLength
                    : localNewBytes.byteLength;
            expect(res.errors, `${mode} errors`).toEqual([]);
            expect(uploadedPaths, `${mode} uploads`).toEqual(["note.md"]);
            expect(res.conflictsResolved, `${mode} conflicts`).toBe(1);
            expect(res.summary.conflictsInteractive, `${mode} interactive`).toBe(
                1
            );
            expect(res.uploaded, `${mode} uploaded count`).toBe(0);
            expect(res.summary.bytesUploaded, `${mode} bytesUploaded`).toBe(
                expectedBytes
            );
            expect(deleteSpy).toHaveBeenCalledWith(
                "Note.md",
                false,
                undefined,
                "w-e2",
                true
            );
            expect(store.getRecord("note.md")?.etag).toBe(`e-${mode}`);
        }

        // 3. ensureRemoteAncestors runs BEFORE keep_both conflict copy upload
        {
            const { adapter, vault } = makeMemoryVault(
                { "Sub/note.md": { content: localNewBytes, mtime: t3 } },
                ["Sub"],
                {
                    [TEST_STATE_PATH]: makeStateJson([
                        {
                            etag: "e1",
                            isDirectory: false,
                            lastSyncTime: t1,
                            localMtime: t1,
                            path: "Sub/Note.md",
                            remoteMtime: t1,
                            size: baseBytes.byteLength
                        }
                    ])
                }
            );
            const store: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const callOrder: string[] = [];
            const engine: SyncEngine = new SyncEngine(
                vault,
                {
                    createDirectory: vi.fn(async (dirPath: string) => {
                        callOrder.push(`mkdir:${dirPath}`);
                    }),
                    deleteItem: vi.fn(async (delPath: string) => {
                        callOrder.push(`delete:${delPath}`);
                    }),
                    downloadFileWithMetadata: vi.fn(async () => ({
                        content: remoteModBytes.slice().buffer,
                        etag: "e2",
                        mtime: t2
                    })),
                    ensureRemoteBaseDir: vi.fn(async () => undefined),
                    getRemoteTarget: (): string => TARGET_URL,
                    statRemote: vi.fn(
                        async (probePath: string): Promise<RemoteItem | null> =>
                            probePath === "Sub/Note.md"
                                ? makeRemote(
                                      "Sub/Note.md",
                                      t2,
                                      remoteModBytes.byteLength,
                                      "e2"
                                  )
                                : null
                    ),
                    uploadFile: vi.fn(
                        async (
                            uploadPath: string,
                            data: ArrayBuffer
                        ): Promise<RemoteItem> => {
                            callOrder.push(`upload:${uploadPath}`);
                            return makeRemote(
                                uploadPath,
                                t3,
                                data.byteLength,
                                "e-up"
                            );
                        }
                    )
                } as unknown as WebDavClient,
                store,
                { ...BASE_SETTINGS, conflictStrategy: "keep_both" }
            );
            const res: SyncResult = await engine.runTargetedSync([
                {
                    isDirectory: false,
                    oldPath: "Sub/Note.md",
                    path: "Sub/note.md",
                    timestamp: t3,
                    type: "rename"
                }
            ]);

            expect(res.errors).toEqual([]);
            const mkdirIdx: number = callOrder.indexOf("mkdir:Sub");
            const firstUploadIdx: number = callOrder.findIndex(
                (entry: string) => entry.startsWith("upload:")
            );
            expect(mkdirIdx).toBeGreaterThanOrEqual(0);
            expect(firstUploadIdx).toBeGreaterThan(mkdirIdx);
            expect(callOrder).not.toContain("upload:Sub/Note.md");
        }

        // 4. newest_wins (remote newer) with weak ETag: downloads Note.md, uploads note.md once, preserves weak ETag on DELETE
        {
            const { adapter, files, vault } = makeMemoryVault(
                { "note.md": { content: localNewBytes, mtime: t2 } },
                [],
                {
                    [TEST_STATE_PATH]: makeStateJson([
                        {
                            etag: "e1",
                            isDirectory: false,
                            lastSyncTime: t1,
                            localMtime: t1,
                            path: "Note.md",
                            remoteMtime: t1,
                            size: baseBytes.byteLength
                        }
                    ])
                }
            );
            const store: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const uploadedPaths: string[] = [];
            const deleteSpy = vi.fn(async () => undefined);
            const engine: SyncEngine = new SyncEngine(
                vault,
                {
                    deleteItem: deleteSpy,
                    downloadFileWithMetadata: vi.fn(async () => ({
                        content: remoteModBytes.slice().buffer,
                        etag: "w-e3",
                        isWeakEtag: true,
                        mtime: t3
                    })),
                    ensureRemoteBaseDir: vi.fn(async () => undefined),
                    getRemoteTarget: (): string => TARGET_URL,
                    statRemote: vi.fn(
                        async (probePath: string): Promise<RemoteItem | null> =>
                            probePath === "Note.md"
                                ? makeRemote(
                                      "Note.md",
                                      t3,
                                      remoteModBytes.byteLength,
                                      "w-e3",
                                      false,
                                      { isWeakEtag: true }
                                  )
                                : null
                    ),
                    uploadFile: vi.fn(
                        async (
                            uploadPath: string,
                            data: ArrayBuffer
                        ): Promise<RemoteItem> => {
                            uploadedPaths.push(uploadPath);
                            return makeRemote(
                                uploadPath,
                                t3,
                                data.byteLength,
                                "e-final"
                            );
                        }
                    )
                } as unknown as WebDavClient,
                store,
                { ...BASE_SETTINGS, conflictStrategy: "newest_wins" }
            );
            const res: SyncResult = await engine.runTargetedSync([
                {
                    isDirectory: false,
                    oldPath: "Note.md",
                    path: "note.md",
                    timestamp: t3,
                    type: "rename"
                }
            ]);

            expect(res.errors).toEqual([]);
            expect(uploadedPaths).toEqual(["note.md"]);
            expect(res.conflictsResolved).toBe(1);
            expect(res.summary.conflictsNewestWins).toBe(1);
            expect(res.uploaded).toBe(1);
            expect(res.summary.bytesUploaded).toBe(remoteModBytes.byteLength);
            expect(new TextDecoder().decode(files.get("note.md")?.content)).toBe(
                "remote-edited-v2"
            );
            expect(deleteSpy).toHaveBeenCalledWith(
                "Note.md",
                false,
                undefined,
                "w-e3",
                true
            );
        }

        // 5. interactive keep_local with strong ETag: uploads new note.md without If-Match, deletes Note.md with strong If-Match
        {
            const { adapter, vault } = makeMemoryVault(
                { "note.md": { content: localNewBytes, mtime: t3 } },
                [],
                {
                    [TEST_STATE_PATH]: makeStateJson([
                        {
                            etag: "e1",
                            isDirectory: false,
                            lastSyncTime: t1,
                            localMtime: t1,
                            path: "Note.md",
                            remoteMtime: t1,
                            size: baseBytes.byteLength
                        }
                    ])
                }
            );
            const store: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const uploadSpy = vi.fn(
                async (
                    uploadPath: string,
                    data: ArrayBuffer,
                    _mtime?: number,
                    _signal?: AbortSignal,
                    _expectedEtag?: string
                ): Promise<RemoteItem> =>
                    makeRemote(uploadPath, t3, data.byteLength, "e-new-strong")
            );
            const deleteSpy = vi.fn(async () => undefined);
            const engine: SyncEngine = new SyncEngine(
                vault,
                {
                    deleteItem: deleteSpy,
                    downloadFileWithMetadata: vi.fn(async () => ({
                        content: remoteModBytes.slice().buffer,
                        etag: "e2-strong",
                        mtime: t2
                    })),
                    ensureRemoteBaseDir: vi.fn(async () => undefined),
                    getRemoteTarget: (): string => TARGET_URL,
                    statRemote: vi.fn(
                        async (probePath: string): Promise<RemoteItem | null> =>
                            probePath === "Note.md"
                                ? makeRemote(
                                      "Note.md",
                                      t2,
                                      remoteModBytes.byteLength,
                                      "e2-strong"
                                  )
                                : null
                    ),
                    uploadFile: uploadSpy
                } as unknown as WebDavClient,
                store,
                { ...BASE_SETTINGS, conflictStrategy: "interactive" },
                null,
                null,
                null,
                async () => ({ choice: "keep_local" })
            );
            const res: SyncResult = await engine.runTargetedSync([
                {
                    isDirectory: false,
                    oldPath: "Note.md",
                    path: "note.md",
                    timestamp: t3,
                    type: "rename"
                }
            ]);

            expect(res.errors).toEqual([]);
            expect(uploadSpy).toHaveBeenCalledTimes(1);
            expect(uploadSpy.mock.calls[0]?.[0]).toBe("note.md");
            expect(uploadSpy.mock.calls[0]?.[4]).toBeUndefined();
            expect(deleteSpy).toHaveBeenCalledWith(
                "Note.md",
                false,
                undefined,
                "e2-strong"
            );
        }
    });

    it("SYNC-15 honors explicit hasLocalModification: false when remote is missing for unmodified vs modified local files", async () => {
        const t1: number = 1728928000000;
        const t2: number = t1 + 5000;
        const origBytes: Uint8Array = new TextEncoder().encode("synced-body");
        const editedBytes: Uint8Array = new TextEncoder().encode(
            "locally-edited-body"
        );

        // 1. Unmodified local + remote missing + hasLocalModification: false + deleteLocalItem wired -> deletes locally, never uploads
        {
            const { adapter, files, vault } = makeMemoryVault(
                { "tracked.md": { content: origBytes, mtime: t1 } },
                [],
                {
                    [TEST_STATE_PATH]: makeStateJson([
                        {
                            etag: "e1",
                            isDirectory: false,
                            lastSyncTime: t1,
                            localMtime: t1,
                            path: "tracked.md",
                            remoteMtime: t1,
                            size: origBytes.byteLength
                        }
                    ])
                }
            );
            const store: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const uploadSpy = vi.fn(async () => origBytes.byteLength);
            const deleteLocalSpy = vi.fn(async (delPath: string) => {
                files.delete(delPath);
            });
            const runtime: RunTargetedSyncRuntime = {
                client: {
                    ensureRemoteBaseDir: vi.fn(async () => undefined),
                    getRemoteTarget: (): string => TARGET_URL,
                    statRemote: vi.fn(async () => null)
                } as unknown as WebDavClient,
                configDir: TEST_CONFIG_DIR,
                configDirLower: TEST_CONFIG_DIR.toLowerCase(),
                confirmMassDeletion: null,
                deleteLocalItem: deleteLocalSpy,
                executeConflict: vi.fn(async () => null),
                executeDownload: vi.fn(async () => 0),
                executeUpload: uploadSpy,
                loadCustomIgnoreMatchers: vi.fn(async () => []),
                settings: BASE_SETTINGS,
                stateStore: store,
                vault
            };
            const res: SyncResult = await runTargetedSync(runtime, [
                {
                    hasLocalModification: false,
                    isDirectory: false,
                    path: "tracked.md",
                    timestamp: t2,
                    type: "modify"
                }
            ]);

            expect(res.errors).toEqual([]);
            expect(uploadSpy).not.toHaveBeenCalled();
            expect(deleteLocalSpy).toHaveBeenCalledWith(
                "tracked.md",
                false,
                "tracked.md",
                undefined,
                [],
                origBytes.byteLength,
                t1
            );
            expect(res.deletedLocal).toBe(1);
            expect(res.summary.deletedLocal).toBe(1);
            expect(res.uploaded).toBe(0);
            expect(
                res.events.some(
                    (ev: SyncLogEvent) =>
                        ev.kind === "delete_local" && ev.path === "tracked.md"
                )
            ).toBe(true);
            expect(store.getRecord("tracked.md")).toBeUndefined();
        }

        // 2. Unmodified local + remote missing + hasLocalModification: false without deleteLocalItem -> does not resurrect on remote
        {
            const { adapter, vault } = makeMemoryVault(
                { "tracked.md": { content: origBytes, mtime: t1 } },
                [],
                {
                    [TEST_STATE_PATH]: makeStateJson([
                        {
                            etag: "e1",
                            isDirectory: false,
                            lastSyncTime: t1,
                            localMtime: t1,
                            path: "tracked.md",
                            remoteMtime: t1,
                            size: origBytes.byteLength
                        }
                    ])
                }
            );
            const store: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const uploadSpy = vi.fn(
                async (uploadPath: string): Promise<RemoteItem> =>
                    makeRemote(uploadPath, t1, origBytes.byteLength, "e2")
            );
            const engine: SyncEngine = new SyncEngine(
                vault,
                {
                    ensureRemoteBaseDir: vi.fn(async () => undefined),
                    getRemoteTarget: (): string => TARGET_URL,
                    statRemote: vi.fn(async () => null),
                    uploadFile: uploadSpy
                } as unknown as WebDavClient,
                store,
                BASE_SETTINGS
            );
            const res: SyncResult = await engine.runTargetedSync([
                {
                    hasLocalModification: false,
                    isDirectory: false,
                    path: "tracked.md",
                    timestamp: t2,
                    type: "modify"
                }
            ]);

            expect(res.errors).toEqual([]);
            expect(uploadSpy).not.toHaveBeenCalled();
            expect(res.uploaded).toBe(0);
            expect(res.deletedLocal).toBe(1);
            expect(await adapter.exists("tracked.md")).toBe(false);
            expect(store.getRecord("tracked.md")).toBeUndefined();
        }

        // 3. Modified local + remote missing + hasLocalModification: false -> still uploads local edit
        {
            const { adapter, vault } = makeMemoryVault(
                { "tracked.md": { content: editedBytes, mtime: t2 } },
                [],
                {
                    [TEST_STATE_PATH]: makeStateJson([
                        {
                            etag: "e1",
                            isDirectory: false,
                            lastSyncTime: t1,
                            localMtime: t1,
                            path: "tracked.md",
                            remoteMtime: t1,
                            size: origBytes.byteLength
                        }
                    ])
                }
            );
            const store: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const uploadSpy = vi.fn(async () => editedBytes.byteLength);
            const deleteLocalSpy = vi.fn(async () => undefined);
            const runtime: RunTargetedSyncRuntime = {
                client: {
                    ensureRemoteBaseDir: vi.fn(async () => undefined),
                    getRemoteTarget: (): string => TARGET_URL,
                    statRemote: vi.fn(async () => null)
                } as unknown as WebDavClient,
                configDir: TEST_CONFIG_DIR,
                configDirLower: TEST_CONFIG_DIR.toLowerCase(),
                confirmMassDeletion: null,
                deleteLocalItem: deleteLocalSpy,
                executeConflict: vi.fn(async () => null),
                executeDownload: vi.fn(async () => 0),
                executeUpload: uploadSpy,
                loadCustomIgnoreMatchers: vi.fn(async () => []),
                settings: BASE_SETTINGS,
                stateStore: store,
                vault
            };
            const res: SyncResult = await runTargetedSync(runtime, [
                {
                    hasLocalModification: false,
                    isDirectory: false,
                    path: "tracked.md",
                    timestamp: t2,
                    type: "modify"
                }
            ]);

            expect(res.errors).toEqual([]);
            expect(deleteLocalSpy).not.toHaveBeenCalled();
            expect(uploadSpy).toHaveBeenCalledTimes(1);
            expect(res.uploaded).toBe(1);
        }

        // 4. Normal watcher modify (hasLocalModification omitted) + remote missing + unchanged metadata -> still uploads
        {
            const { adapter, vault } = makeMemoryVault(
                { "tracked.md": { content: origBytes, mtime: t1 } },
                [],
                {
                    [TEST_STATE_PATH]: makeStateJson([
                        {
                            etag: "e1",
                            isDirectory: false,
                            lastSyncTime: t1,
                            localMtime: t1,
                            path: "tracked.md",
                            remoteMtime: t1,
                            size: origBytes.byteLength
                        }
                    ])
                }
            );
            const store: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const uploadSpy = vi.fn(async () => origBytes.byteLength);
            const deleteLocalSpy = vi.fn(async () => undefined);
            const runtime: RunTargetedSyncRuntime = {
                client: {
                    ensureRemoteBaseDir: vi.fn(async () => undefined),
                    getRemoteTarget: (): string => TARGET_URL,
                    statRemote: vi.fn(async () => null)
                } as unknown as WebDavClient,
                configDir: TEST_CONFIG_DIR,
                configDirLower: TEST_CONFIG_DIR.toLowerCase(),
                confirmMassDeletion: null,
                deleteLocalItem: deleteLocalSpy,
                executeConflict: vi.fn(async () => null),
                executeDownload: vi.fn(async () => 0),
                executeUpload: uploadSpy,
                loadCustomIgnoreMatchers: vi.fn(async () => []),
                settings: BASE_SETTINGS,
                stateStore: store,
                vault
            };
            const res: SyncResult = await runTargetedSync(runtime, [
                {
                    isDirectory: false,
                    path: "tracked.md",
                    timestamp: t2,
                    type: "modify"
                }
            ]);

            expect(res.errors).toEqual([]);
            expect(deleteLocalSpy).not.toHaveBeenCalled();
            expect(uploadSpy).toHaveBeenCalledTimes(1);
            expect(res.uploaded).toBe(1);
        }
    });
});
