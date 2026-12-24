import type {
    DataAdapter,
    FileManager,
    ListedFiles,
    Stat,
    TAbstractFile,
    Vault
} from "obsidian";
import { describe, expect, it, vi } from "vitest";
import { log } from "../src/log";
import * as engineHelpersModule from "../src/sync/engine_helpers";
import {
    flushTaintedDirectoryEtags,
    isMetadataEqual
} from "../src/sync/engine_helpers";
import {
    createDirectoryPruner,
    reconcileDirectoryEtags
} from "../src/sync/etag_pruner";
import {
    createLocalDirectory,
    deleteLocalItem,
    loadCustomIgnoreMatchers,
    type LocalFsContext,
    renameLocalFile,
    walkLocal
} from "../src/sync/local_fs";
import * as localWalkModule from "../src/sync/local_walk";
import { SyncStateStore } from "../src/sync/state";
import * as syncPathsModule from "../src/sync/sync_paths";
import * as syncPolicyModule from "../src/sync/sync_policy";
import {
    type LocalItem,
    type RemoteItem,
    SyncCancelledError,
    type SyncLogEvent,
    type SyncStateRecord
} from "../src/types";
import { util } from "../src/utilities";
import { TFile as MockTFile } from "./obsidian_mock";

const TEST_CONFIG_DIR: string = ".obsidian";
const TEST_STATE_PATH: string = util.getSyncStateFilePath(TEST_CONFIG_DIR);
const TEST_TIME_MS: number = Date.UTC(2026, 9, 14, 18, 0, 0);

function createLocalFsContext(
    adapter: Partial<DataAdapter>,
    overrides?: {
        fileManager?: FileManager | null;
        getAbstractFileByPath?: (path: string) => TAbstractFile | null;
        notifyLocalMutation?: (path: string) => void;
    }
): LocalFsContext {
    const vaultObj: Partial<Vault> = {
        adapter: adapter as DataAdapter,
        configDir: TEST_CONFIG_DIR
    };
    if (overrides?.getAbstractFileByPath !== undefined) {
        vaultObj.getAbstractFileByPath = overrides.getAbstractFileByPath;
    }
    return {
        configDir: TEST_CONFIG_DIR,
        configDirLower: TEST_CONFIG_DIR.toLowerCase(),
        fileManager: overrides?.fileManager ?? null,
        notifyLocalMutation:
            overrides?.notifyLocalMutation ?? ((): void => undefined),
        vault: vaultObj as Vault
    };
}

function createMemoryStateStore(): {
    savedPayloads: string[];
    stateStore: SyncStateStore;
} {
    const savedPayloads: string[] = [];
    const adapter: Partial<DataAdapter> = {
        exists: async (): Promise<boolean> => true,
        mkdir: async (): Promise<void> => undefined,
        write: async (_path: string, data: string): Promise<void> => {
            savedPayloads.push(data);
        }
    };
    const stateStore: SyncStateStore = new SyncStateStore(
        adapter as DataAdapter,
        TEST_STATE_PATH,
        TEST_CONFIG_DIR
    );
    return { savedPayloads, stateStore };
}

function makeLocal(
    path: string,
    mtime: number,
    size: number,
    isDirectory: boolean = false
): LocalItem {
    return {
        ctime: mtime,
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
    isWeakEtag?: boolean
): RemoteItem {
    return {
        etag,
        href: `/remote.php/dav/files/alice/Vault/${path}`,
        isDirectory,
        ...(isWeakEtag === true ? { isWeakEtag: true } : {}),
        mtime,
        path,
        size: isDirectory ? 0 : size
    };
}

function makeStateRecord(
    path: string,
    etag: string,
    isDirectory: boolean,
    size: number = 0
): SyncStateRecord {
    return {
        etag,
        isDirectory,
        lastSyncTime: TEST_TIME_MS,
        localMtime: TEST_TIME_MS,
        path,
        remoteMtime: TEST_TIME_MS,
        size: isDirectory ? 0 : size
    };
}

describe("Wave 3A: etag_pruner weak ETag and allocation fixes", () => {
    it("refuses pruning in createDirectoryPruner when dir.isWeakEtag is true and avoids Object.entries", () => {
        const records: Record<string, SyncStateRecord> = {
            Docs: makeStateRecord("Docs", "etag-docs", true),
            "Docs/a.md": makeStateRecord("Docs/a.md", "etag-a", false, 12)
        };
        const entriesSpy = vi.spyOn(Object, "entries");
        try {
            const pruner = createDirectoryPruner(records, TEST_CONFIG_DIR);
            expect(entriesSpy).not.toHaveBeenCalled();

            const weakDir: RemoteItem = makeRemote(
                "Docs",
                TEST_TIME_MS,
                0,
                "etag-docs",
                true,
                true
            );
            expect(pruner(weakDir)).toBeNull();

            const strongDir: RemoteItem = makeRemote(
                "Docs",
                TEST_TIME_MS,
                0,
                "etag-docs",
                true,
                false
            );
            const pruned: RemoteItem[] | null = pruner(strongDir);
            expect(pruned).not.toBeNull();
            expect(pruned?.map((item: RemoteItem) => item.path)).toEqual([
                "Docs/a.md"
            ]);
        } finally {
            entriesSpy.mockRestore();
        }
    });

    it("taints parent and ancestor directories on weak-ETag child files and skips persisting weak directory ETags", async () => {
        const { stateStore } = createMemoryStateStore();
        stateStore.upsertRecord(
            makeStateRecord("Parent", "strong-parent-old", true)
        );
        stateStore.upsertRecord(
            makeStateRecord("Parent/Sub", "strong-sub-old", true)
        );
        stateStore.upsertRecord(
            makeStateRecord("Parent/Sub/weak.md", "weak-file-etag", false, 10)
        );
        stateStore.upsertRecord(
            makeStateRecord("WeakDir", "strong-weakdir-old", true)
        );
        stateStore.upsertRecord(
            makeStateRecord("WeakDir/ok.md", "strong-ok-etag", false, 8)
        );
        stateStore.upsertRecord(
            makeStateRecord("CleanDir", "", true)
        );
        stateStore.upsertRecord(
            makeStateRecord("CleanDir/ok.md", "strong-clean-etag", false, 8)
        );

        const remoteItems: RemoteItem[] = [
            makeRemote("Parent", TEST_TIME_MS, 0, "strong-parent-new", true),
            makeRemote("Parent/Sub", TEST_TIME_MS, 0, "strong-sub-new", true),
            makeRemote(
                "Parent/Sub/weak.md",
                TEST_TIME_MS,
                10,
                "weak-file-etag",
                false,
                true
            ),
            makeRemote(
                "WeakDir",
                TEST_TIME_MS,
                0,
                "weak-dir-etag",
                true,
                true
            ),
            makeRemote("WeakDir/ok.md", TEST_TIME_MS, 8, "strong-ok-etag"),
            makeRemote("CleanDir", TEST_TIME_MS, 0, "strong-clean-dir", true),
            makeRemote("CleanDir/ok.md", TEST_TIME_MS, 8, "strong-clean-etag")
        ];
        const localLowerMap: Map<string, LocalItem> = new Map<
            string,
            LocalItem
        >([
            ["parent", makeLocal("Parent", TEST_TIME_MS, 0, true)],
            ["parent/sub", makeLocal("Parent/Sub", TEST_TIME_MS, 0, true)],
            [
                "parent/sub/weak.md",
                makeLocal("Parent/Sub/weak.md", TEST_TIME_MS, 10, false)
            ],
            ["weakdir", makeLocal("WeakDir", TEST_TIME_MS, 0, true)],
            ["weakdir/ok.md", makeLocal("WeakDir/ok.md", TEST_TIME_MS, 8, false)],
            ["cleandir", makeLocal("CleanDir", TEST_TIME_MS, 0, true)],
            [
                "cleandir/ok.md",
                makeLocal("CleanDir/ok.md", TEST_TIME_MS, 8, false)
            ]
        ]);
        const taintedDirsLower: Set<string> = new Set<string>();

        await reconcileDirectoryEtags(
            stateStore,
            TEST_CONFIG_DIR.toLowerCase(),
            remoteItems,
            localLowerMap,
            new Set<string>(),
            taintedDirsLower,
            TEST_TIME_MS
        );

        expect(taintedDirsLower.has("parent/sub")).toBe(true);
        expect(taintedDirsLower.has("parent")).toBe(true);
        expect(stateStore.getRecord("Parent/Sub")?.etag).toBe("");
        expect(stateStore.getRecord("Parent")?.etag).toBe("");
        expect(stateStore.getRecord("WeakDir")?.etag).toBe("");
        expect(stateStore.getRecord("CleanDir")?.etag).toBe("strong-clean-dir");
    });
});

describe("Wave 3A: walkLocal NFD/NFC collision, inode stat, and allowlist fixes", () => {
    it("emits bounded collision warnings on NFD/NFC colliding files and stats rawPath first while suppressing exact duplicates", async () => {
        const warnSpy = vi
            .spyOn(log, "warn")
            .mockImplementation((): void => undefined);
        try {
            const nfdFile: string = "cafe\u0301.md";
            const nfcFile: string = "caf\u00e9.md";
            const nfdDir: string = "dir-e\u0301";
            const nfcDir: string = "dir-\u00e9";
            const statOrder: string[] = [];

            const adapter: Partial<DataAdapter> = {
                list: async (dir: string): Promise<ListedFiles> => {
                    if (dir === "") {
                        return {
                            files: [nfdFile, nfcFile, "dup.md", "dup.md"],
                            folders: [nfdDir, nfcDir, "SameDir", "SameDir"]
                        };
                    }
                    return { files: [], folders: [] };
                },
                stat: async (path: string): Promise<Stat | null> => {
                    statOrder.push(path);
                    if (path === nfdFile) {
                        return {
                            ctime: TEST_TIME_MS,
                            mtime: TEST_TIME_MS,
                            size: 111,
                            type: "file"
                        };
                    }
                    if (path === nfcFile) {
                        return {
                            ctime: TEST_TIME_MS,
                            mtime: TEST_TIME_MS,
                            size: 999,
                            type: "file"
                        };
                    }
                    if (path === "dup.md") {
                        return {
                            ctime: TEST_TIME_MS,
                            mtime: TEST_TIME_MS,
                            size: 42,
                            type: "file"
                        };
                    }
                    if (path === nfdDir || path === "SameDir") {
                        return {
                            ctime: TEST_TIME_MS,
                            mtime: TEST_TIME_MS,
                            size: 0,
                            type: "folder"
                        };
                    }
                    return null;
                }
            };

            const warnings: SyncLogEvent[] = [];
            const items: LocalItem[] = await walkLocal(
                createLocalFsContext(adapter),
                warnings
            );

            const cafeFile: LocalItem | undefined = items.find(
                (item: LocalItem) => !item.isDirectory && item.path === nfcFile
            );
            expect(cafeFile).toBeDefined();
            expect(cafeFile?.size).toBe(111);
            expect(cafeFile?.fsPath).toBe(nfdFile);
            expect(statOrder).toContain(nfdFile);
            expect(statOrder).not.toContain(nfcFile);

            const warningPaths: Array<string | undefined> = warnings.map(
                (entry: SyncLogEvent) => entry.path
            );
            expect(warningPaths).toContain(nfcFile);
            expect(warningPaths).toContain(nfcDir);
            expect(warningPaths).not.toContain("dup.md");
            expect(warningPaths).not.toContain("SameDir");
        } finally {
            warnSpy.mockRestore();
        }
    });

    it("falls back to normalizedPath when safe rawPath stat returns null and sanitizes unsafe rawPath fsPath", async () => {
        const nfdOnlyNorm: string = "re\u0301sume\u0301.md";
        const nfcOnlyNorm: string = "r\u00e9sum\u00e9.md";
        const unsafeRawFile: string = "/Notes/escape.md";
        const statCalls: string[] = [];

        const adapter: Partial<DataAdapter> = {
            list: async (dir: string): Promise<ListedFiles> => {
                if (dir === "") {
                    return {
                        files: [nfdOnlyNorm, unsafeRawFile],
                        folders: []
                    };
                }
                return { files: [], folders: [] };
            },
            stat: async (path: string): Promise<Stat | null> => {
                statCalls.push(path);
                if (path === nfdOnlyNorm) {
                    return null;
                }
                if (path === nfcOnlyNorm) {
                    return {
                        ctime: TEST_TIME_MS,
                        mtime: TEST_TIME_MS,
                        size: 55,
                        type: "file"
                    };
                }
                if (path === "Notes/escape.md") {
                    return null;
                }
                if (path === unsafeRawFile) {
                    return {
                        ctime: TEST_TIME_MS,
                        mtime: TEST_TIME_MS,
                        size: 77,
                        type: "file"
                    };
                }
                return null;
            }
        };

        const items: LocalItem[] = await walkLocal(
            createLocalFsContext(adapter)
        );
        expect(statCalls.indexOf(nfdOnlyNorm)).toBeLessThan(
            statCalls.indexOf(nfcOnlyNorm)
        );

        const fallbackItem: LocalItem | undefined = items.find(
            (item: LocalItem) => item.path === nfcOnlyNorm
        );
        expect(fallbackItem).toBeDefined();
        expect(fallbackItem?.size).toBe(55);
        expect(fallbackItem?.fsPath).toBeUndefined();

        const sanitizedItem: LocalItem | undefined = items.find(
            (item: LocalItem) => item.path === "Notes/escape.md"
        );
        expect(sanitizedItem).toBeDefined();
        expect(sanitizedItem?.fsPath).toBeUndefined();
    });

    it("enforces positive stat.type allowlists in walkLocal while keeping stat === null folder compatibility", async () => {
        const listedDirs: string[] = [];
        const adapter: Partial<DataAdapter> = {
            list: async (dir: string): Promise<ListedFiles> => {
                listedDirs.push(dir);
                if (dir === "") {
                    return {
                        files: ["good.md", "link-file.md"],
                        folders: ["null-stat-dir", "link-dir"]
                    };
                }
                return { files: [], folders: [] };
            },
            stat: async (path: string): Promise<Stat | null> => {
                if (path === "good.md") {
                    return {
                        ctime: TEST_TIME_MS,
                        mtime: TEST_TIME_MS,
                        size: 10,
                        type: "file"
                    };
                }
                if (path === "link-file.md" || path === "link-dir") {
                    return {
                        ctime: TEST_TIME_MS,
                        mtime: TEST_TIME_MS,
                        size: 0,
                        type: "symlink" as unknown as Stat["type"]
                    };
                }
                return null;
            }
        };

        const items: LocalItem[] = await walkLocal(
            createLocalFsContext(adapter)
        );
        expect(items.map((item: LocalItem) => item.path)).toEqual([
            "null-stat-dir",
            "good.md"
        ]);
        expect(listedDirs).toContain("null-stat-dir");
        expect(listedDirs).not.toContain("link-dir");
    });

    it("rejects non-file stat types and non-finite or negative stat.size in loadCustomIgnoreMatchers", async () => {
        const symlinkAdapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => true,
            read: async (): Promise<string> => "*.tmp\n",
            stat: async (): Promise<Stat | null> => ({
                ctime: TEST_TIME_MS,
                mtime: TEST_TIME_MS,
                size: 6,
                type: "symlink" as unknown as Stat["type"]
            })
        };
        await expect(
            loadCustomIgnoreMatchers(createLocalFsContext(symlinkAdapter), "")
        ).rejects.toThrow(/not a file/i);

        for (const badSize of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
            const badSizeAdapter: Partial<DataAdapter> = {
                exists: async (): Promise<boolean> => true,
                read: async (): Promise<string> => "*.tmp\n",
                stat: async (): Promise<Stat | null> => ({
                    ctime: TEST_TIME_MS,
                    mtime: TEST_TIME_MS,
                    size: badSize,
                    type: "file"
                })
            };
            await expect(
                loadCustomIgnoreMatchers(
                    createLocalFsContext(badSizeAdapter),
                    ""
                ),
                `expected badSize=${String(badSize)} to fail closed`
            ).rejects.toThrow(/size/i);
        }
    });
});

describe("Wave 3A: createLocalDirectory abort, type-check, and EEXIST race fixes", () => {
    it("aborts immediately after adapter.exists returns true when signal is aborted", async () => {
        const controller: AbortController = new AbortController();
        const statCalls: string[] = [];
        const mkdirCalls: string[] = [];
        const adapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => {
                controller.abort();
                return true;
            },
            mkdir: async (path: string): Promise<void> => {
                mkdirCalls.push(path);
            },
            stat: async (path: string): Promise<Stat | null> => {
                statCalls.push(path);
                return {
                    ctime: TEST_TIME_MS,
                    mtime: TEST_TIME_MS,
                    size: 0,
                    type: "folder"
                };
            }
        };

        await expect(
            createLocalDirectory(
                createLocalFsContext(adapter),
                "ExistingDir",
                undefined,
                controller.signal
            )
        ).rejects.toThrow(SyncCancelledError);
        expect(statCalls).toEqual([]);
        expect(mkdirCalls).toEqual([]);
    });

    it("throws when existing path is a file or symlink and allows stat === null folders", async () => {
        for (const badType of ["file", "symlink"]) {
            const badAdapter: Partial<DataAdapter> = {
                exists: async (): Promise<boolean> => true,
                mkdir: async (): Promise<void> => undefined,
                stat: async (): Promise<Stat | null> => ({
                    ctime: TEST_TIME_MS,
                    mtime: TEST_TIME_MS,
                    size: 12,
                    type: badType as unknown as Stat["type"]
                })
            };
            await expect(
                createLocalDirectory(
                    createLocalFsContext(badAdapter),
                    "Notes",
                    undefined
                ),
                `expected existing type=${badType} to throw`
            ).rejects.toThrow(/not a directory/i);
        }

        const nullStatAdapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => true,
            mkdir: async (): Promise<void> => undefined,
            stat: async (): Promise<Stat | null> => null
        };
        await expect(
            createLocalDirectory(
                createLocalFsContext(nullStatAdapter),
                "Notes"
            )
        ).resolves.toBeUndefined();
    });

    it("recovers from concurrent EEXIST directory races but rethrows non-directory or missing errors", async () => {
        let dirCreatedByRacer: boolean = false;
        const raceAdapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => dirCreatedByRacer,
            mkdir: async (): Promise<void> => {
                dirCreatedByRacer = true;
                throw new Error("EEXIST: file already exists");
            },
            stat: async (): Promise<Stat | null> => ({
                ctime: TEST_TIME_MS,
                mtime: TEST_TIME_MS,
                size: 0,
                type: "folder"
            })
        };
        await expect(
            createLocalDirectory(
                createLocalFsContext(raceAdapter),
                "ConcurrentDir"
            )
        ).resolves.toBeUndefined();

        let fileCreatedByRacer: boolean = false;
        const fileRaceAdapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => fileCreatedByRacer,
            mkdir: async (): Promise<void> => {
                fileCreatedByRacer = true;
                throw new Error("EEXIST: path occupied by file");
            },
            stat: async (): Promise<Stat | null> => ({
                ctime: TEST_TIME_MS,
                mtime: TEST_TIME_MS,
                size: 5,
                type: "file"
            })
        };
        await expect(
            createLocalDirectory(
                createLocalFsContext(fileRaceAdapter),
                "FileCollisionDir"
            )
        ).rejects.toThrow(/EEXIST: path occupied by file/);

        const eaccesAdapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => false,
            mkdir: async (): Promise<void> => {
                throw new Error("EACCES: permission denied");
            }
        };
        await expect(
            createLocalDirectory(
                createLocalFsContext(eaccesAdapter),
                "DeniedDir"
            )
        ).rejects.toThrow(/EACCES: permission denied/);

        const abortCtrl: AbortController = new AbortController();
        let existsCallsAfterAbort: number = 0;
        const abortMkdirAdapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => {
                if (abortCtrl.signal.aborted) {
                    existsCallsAfterAbort += 1;
                }
                return false;
            },
            mkdir: async (): Promise<void> => {
                abortCtrl.abort();
                throw new Error("EEXIST: aborted concurrently");
            }
        };
        await expect(
            createLocalDirectory(
                createLocalFsContext(abortMkdirAdapter),
                "AbortedDir",
                undefined,
                abortCtrl.signal
            )
        ).rejects.toThrow(SyncCancelledError);
        expect(existsCallsAfterAbort).toBe(0);
    });
});

describe("Wave 3A: deleteLocalItem and renameLocalFile hardening and NFC fallback", () => {
    it("falls back to normalizedPath in tryNativeTrashLocalItem for NFD targets", async () => {
        const nfdFile: string = "cafe\u0301.md";
        const nfcFile: string = "caf\u00e9.md";
        const trashedFiles: TAbstractFile[] = [];
        const adapterTrashCalls: string[] = [];
        const mockFile: MockTFile = new MockTFile();
        mockFile.path = nfcFile;
        mockFile.name = nfcFile;

        const adapter: Partial<DataAdapter> = {
            exists: async (path: string): Promise<boolean> => path === nfdFile,
            stat: async (): Promise<Stat | null> => ({
                ctime: TEST_TIME_MS,
                mtime: TEST_TIME_MS,
                size: 5,
                type: "file"
            }),
            trashLocal: async (path: string): Promise<void> => {
                adapterTrashCalls.push(path);
            }
        };
        const ctx: LocalFsContext = createLocalFsContext(adapter, {
            fileManager: {
                trashFile: async (file: TAbstractFile): Promise<void> => {
                    trashedFiles.push(file);
                }
            } as unknown as FileManager,
            getAbstractFileByPath: (path: string): TAbstractFile | null =>
                path === nfcFile ? (mockFile as unknown as TAbstractFile) : null
        });

        await deleteLocalItem(ctx, nfcFile, false, nfdFile);
        expect(trashedFiles).toEqual([mockFile]);
        expect(adapterTrashCalls).toEqual([]);
    });

    it("rejects symlink stat types in deleteLocalItem and renameLocalFile", async () => {
        const symlinkAdapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => true,
            remove: async (): Promise<void> => undefined,
            rename: async (): Promise<void> => undefined,
            rmdir: async (): Promise<void> => undefined,
            stat: async (): Promise<Stat | null> => ({
                ctime: TEST_TIME_MS,
                mtime: TEST_TIME_MS,
                size: 0,
                type: "symlink" as unknown as Stat["type"]
            })
        };
        const ctx: LocalFsContext = createLocalFsContext(symlinkAdapter);

        await expect(deleteLocalItem(ctx, "link.md", false)).rejects.toThrow(
            /not a file/i
        );
        await expect(deleteLocalItem(ctx, "link-dir", true)).rejects.toThrow(
            /not a directory/i
        );
        await expect(
            renameLocalFile(ctx, "link.md", "dest.md")
        ).rejects.toThrow(/not a file/i);
    });

    it("skips recursive native/adapter trash and calls rmdir(path, false) when adapter.list is unavailable for directories", async () => {
        const calls: string[] = [];
        const adapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => true,
            rmdir: async (path: string, recursive: boolean): Promise<void> => {
                calls.push(`rmdir:${path}:${String(recursive)}`);
            },
            stat: async (): Promise<Stat | null> => ({
                ctime: TEST_TIME_MS,
                mtime: TEST_TIME_MS,
                size: 0,
                type: "folder"
            }),
            trashLocal: async (path: string): Promise<void> => {
                calls.push(`trashLocal:${path}`);
            }
        };
        const ctx: LocalFsContext = createLocalFsContext(adapter, {
            fileManager: {
                trashFile: async (file: TAbstractFile): Promise<void> => {
                    calls.push(`trashFile:${file.path}`);
                }
            } as unknown as FileManager,
            getAbstractFileByPath: (): TAbstractFile | null =>
                ({
                    children: [],
                    path: "UnverifiedDir"
                }) as unknown as TAbstractFile
        });

        await deleteLocalItem(ctx, "UnverifiedDir", true);
        expect(calls).toEqual(["rmdir:UnverifiedDir:false"]);
    });

    it("aborts immediately after tryNativeTrashLocalItem when signal aborts", async () => {
        const controller: AbortController = new AbortController();
        const fallbackCalls: string[] = [];
        const mockFile: MockTFile = new MockTFile();
        mockFile.path = "abort-me.md";
        mockFile.name = "abort-me.md";
        const adapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => true,
            remove: async (path: string): Promise<void> => {
                fallbackCalls.push(`remove:${path}`);
            },
            stat: async (): Promise<Stat | null> => ({
                ctime: TEST_TIME_MS,
                mtime: TEST_TIME_MS,
                size: 5,
                type: "file"
            }),
            trashLocal: async (path: string): Promise<void> => {
                fallbackCalls.push(`trashLocal:${path}`);
            }
        };
        const ctx: LocalFsContext = createLocalFsContext(adapter, {
            fileManager: {
                trashFile: async (): Promise<void> => {
                    controller.abort();
                }
            } as unknown as FileManager,
            getAbstractFileByPath: (): TAbstractFile | null =>
                mockFile as unknown as TAbstractFile
        });

        await expect(
            deleteLocalItem(ctx, "abort-me.md", false, undefined, controller.signal)
        ).rejects.toThrow(SyncCancelledError);
        expect(fallbackCalls).toEqual([]);
    });
});

describe("Wave 3A: isMetadataEqual and flushTaintedDirectoryEtags fixes", () => {
    it("rejects mismatched directory types and non-finite or negative sizes in isMetadataEqual", () => {
        expect(
            isMetadataEqual(
                makeLocal("Notes", TEST_TIME_MS, 0, true),
                makeRemote("Notes", TEST_TIME_MS, 0, "e", false)
            )
        ).toBe(false);
        expect(
            isMetadataEqual(
                makeLocal("Notes", TEST_TIME_MS, 0, false),
                makeRemote("Notes", TEST_TIME_MS, 0, "e", true)
            )
        ).toBe(false);
        expect(
            isMetadataEqual(
                makeLocal("bad.md", TEST_TIME_MS, -1, false),
                {
                    ...makeRemote("bad.md", TEST_TIME_MS, 0, "e", false),
                    size: -1
                }
            )
        ).toBe(false);
        expect(
            isMetadataEqual(
                makeLocal("inf.md", TEST_TIME_MS, Number.POSITIVE_INFINITY, false),
                {
                    ...makeRemote("inf.md", TEST_TIME_MS, 0, "e", false),
                    size: Number.POSITIVE_INFINITY
                }
            )
        ).toBe(false);
        expect(
            isMetadataEqual(
                makeLocal("nan.md", TEST_TIME_MS, Number.NaN, false),
                {
                    ...makeRemote("nan.md", TEST_TIME_MS, 0, "e", false),
                    size: Number.NaN
                }
            )
        ).toBe(false);
    });

    it("clears each tainted directory at most once across checkpoints when flushedDirsLower is provided", () => {
        const { stateStore } = createMemoryStateStore();
        stateStore.upsertRecord(makeStateRecord("DirA", "etag-a", true));
        stateStore.upsertRecord(makeStateRecord("DirB", "etag-b", true));
        stateStore.upsertRecord(makeStateRecord("DirEmpty", "", true));

        const clearSpy = vi.spyOn(stateStore, "clearDirectoryEtag");
        const tainted: Set<string> = new Set<string>(["dira", "dirempty"]);
        const flushed: Set<string> = new Set<string>();

        const firstChanged: boolean = flushTaintedDirectoryEtags(
            stateStore,
            tainted,
            flushed
        );
        expect(firstChanged).toBe(true);
        expect(stateStore.getRecord("DirA")?.etag).toBe("");
        expect(clearSpy).toHaveBeenCalledTimes(2);
        expect(flushed.has("dira")).toBe(true);
        expect(flushed.has("dirempty")).toBe(true);

        const secondChanged: boolean = flushTaintedDirectoryEtags(
            stateStore,
            tainted,
            flushed
        );
        expect(secondChanged).toBe(false);
        expect(clearSpy).toHaveBeenCalledTimes(2);

        tainted.add("dirb");
        const thirdChanged: boolean = flushTaintedDirectoryEtags(
            stateStore,
            tainted,
            flushed
        );
        expect(thirdChanged).toBe(true);
        expect(stateStore.getRecord("DirB")?.etag).toBe("");
        expect(clearSpy).toHaveBeenCalledTimes(3);
        expect(clearSpy).toHaveBeenLastCalledWith("dirb");
    });

    it("preserves explicit named re-exports across sync_paths, sync_policy, engine_helpers, local_walk, and local_fs while demoting REMOTE_MODIFIED_DELETE_WARNING_MESSAGE", () => {
        expect(
            Object.hasOwn(
                engineHelpersModule,
                "REMOTE_MODIFIED_DELETE_WARNING_MESSAGE"
            )
        ).toBe(false);
        expect(engineHelpersModule.resolveLocalFsPath).toBe(
            syncPathsModule.resolveLocalFsPath
        );
        expect(engineHelpersModule.resolveLocalWritePath).toBe(
            syncPathsModule.resolveLocalWritePath
        );
        expect(engineHelpersModule.resolveRemotePathCasing).toBe(
            syncPathsModule.resolveRemotePathCasing
        );
        expect(engineHelpersModule.statLocalPathSafe).toBe(
            syncPathsModule.statLocalPathSafe
        );
        expect(engineHelpersModule.isMetadataEqual).toBe(
            syncPolicyModule.isMetadataEqual
        );
        expect(engineHelpersModule.FULL_WALK_CADENCE).toBe(
            syncPolicyModule.FULL_WALK_CADENCE
        );
        expect(engineHelpersModule.OversizedFileSkipError).toBe(
            syncPolicyModule.OversizedFileSkipError
        );
        expect(loadCustomIgnoreMatchers).toBe(
            localWalkModule.loadCustomIgnoreMatchers
        );
        expect(walkLocal).toBe(localWalkModule.walkLocal);
    });
});

describe("Wave 2A: local_fs SYNC-03, SYNC-08, and PERF-04 hardening", () => {
    it("aborts deleteLocalItem when local file size or mtime changed on disk (SYNC-03) and succeeds when unchanged", async () => {
        const trashFileSpy = vi.fn(async (): Promise<void> => undefined);
        const trashLocalSpy = vi.fn(async (): Promise<void> => undefined);
        const removeSpy = vi.fn(async (): Promise<void> => undefined);
        const currentStat: { value: Stat } = {
            value: { ctime: TEST_TIME_MS, mtime: TEST_TIME_MS + 500, size: 12, type: "file" }
        };
        const mockFile: MockTFile = new MockTFile();
        mockFile.path = "Note.md";
        mockFile.name = "Note.md";

        const adapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => true,
            remove: removeSpy,
            stat: async (): Promise<Stat | null> => currentStat.value,
            trashLocal: trashLocalSpy
        };
        const ctx: LocalFsContext = createLocalFsContext(adapter, {
            fileManager: {
                trashFile: trashFileSpy
            } as unknown as FileManager,
            getAbstractFileByPath: (path: string): TAbstractFile | null =>
                path === "Note.md" ? (mockFile as unknown as TAbstractFile) : null
        });

        // Size mismatch aborts before any deletion call
        await expect(
            deleteLocalItem(ctx, "Note.md", false, undefined, undefined, undefined, 99, TEST_TIME_MS)
        ).rejects.toThrow("Local file delete aborted because file changed on disk: Note.md");
        expect(trashFileSpy).not.toHaveBeenCalled();
        expect(trashLocalSpy).not.toHaveBeenCalled();
        expect(removeSpy).not.toHaveBeenCalled();

        // Second-precision mtime mismatch aborts before any deletion call
        await expect(
            deleteLocalItem(
                ctx,
                "Note.md",
                false,
                undefined,
                undefined,
                undefined,
                12,
                TEST_TIME_MS - 2000
            )
        ).rejects.toThrow("Local file delete aborted because file changed on disk: Note.md");
        expect(trashFileSpy).not.toHaveBeenCalled();

        // Matching size and second-precision mtime (ignoring ms) deletes normally
        await deleteLocalItem(
            ctx,
            "Note.md",
            false,
            undefined,
            undefined,
            undefined,
            12,
            TEST_TIME_MS + 100
        );
        expect(trashFileSpy).toHaveBeenCalledTimes(1);
    });

    it("probes safeFsPath before normalizedPath and guards native FileManager fallback against distinct NFD/NFC or case-colliding files (SYNC-08)", async () => {
        const nfdFile: string = "cafe\u0301.md";
        const nfcFile: string = "caf\u00e9.md";
        const existsOrder: string[] = [];
        const trashFileSpy = vi.fn(async (): Promise<void> => undefined);
        const renameFileSpy = vi.fn(async (): Promise<void> => undefined);
        const adapterTrashCalls: string[] = [];
        const adapterRenameCalls: Array<[string, string]> = [];
        const nfcMockFile: MockTFile = new MockTFile();
        nfcMockFile.path = nfcFile;
        nfcMockFile.name = nfcFile;

        // 1. Both NFD and NFC files exist as distinct files on disk (Linux ext4 collision)
        const collidingAdapter: Partial<DataAdapter> = {
            exists: async (path: string): Promise<boolean> => {
                existsOrder.push(path);
                return path === nfdFile || path === nfcFile;
            },
            rename: async (oldPath: string, newPath: string): Promise<void> => {
                adapterRenameCalls.push([oldPath, newPath]);
            },
            stat: async (path: string): Promise<Stat | null> => {
                if (path === nfdFile) {
                    return { ctime: TEST_TIME_MS, mtime: TEST_TIME_MS, size: 10, type: "file" };
                }
                if (path === nfcFile) {
                    return {
                        ctime: TEST_TIME_MS + 5000,
                        mtime: TEST_TIME_MS + 5000,
                        size: 999,
                        type: "file"
                    };
                }
                return null;
            },
            trashLocal: async (path: string): Promise<void> => {
                adapterTrashCalls.push(path);
            }
        };
        const collidingCtx: LocalFsContext = createLocalFsContext(collidingAdapter, {
            fileManager: {
                renameFile: renameFileSpy,
                trashFile: trashFileSpy
            } as unknown as FileManager,
            getAbstractFileByPath: (path: string): TAbstractFile | null =>
                path === nfcFile ? (nfcMockFile as unknown as TAbstractFile) : null
        });

        await deleteLocalItem(collidingCtx, nfcFile, false, nfdFile);
        expect(existsOrder[0]).toBe(nfdFile);
        expect(trashFileSpy).not.toHaveBeenCalled();
        expect(adapterTrashCalls).toEqual([nfdFile]);

        existsOrder.length = 0;
        const localNfdItem: LocalItem = {
            ...makeLocal(nfcFile, TEST_TIME_MS, 10),
            fsPath: nfdFile
        };
        await renameLocalFile(collidingCtx, nfcFile, "Moved.md", localNfdItem);
        expect(existsOrder[0]).toBe(nfdFile);
        expect(renameFileSpy).not.toHaveBeenCalled();
        expect(adapterRenameCalls).toEqual([[nfdFile, "Moved.md"]]);

        // 2. Distinct case-colliding files (note.md vs Note.md) refuse wrong FileManager target
        const upperMockFile: MockTFile = new MockTFile();
        upperMockFile.path = "Note.md";
        upperMockFile.name = "Note.md";
        const caseAdapterTrashCalls: string[] = [];
        const caseAdapter: Partial<DataAdapter> = {
            exists: async (path: string): Promise<boolean> =>
                path === "note.md" || path === "Note.md",
            stat: async (path: string): Promise<Stat | null> =>
                path === "note.md"
                    ? { ctime: TEST_TIME_MS, mtime: TEST_TIME_MS, size: 10, type: "file" }
                    : path === "Note.md"
                      ? { ctime: TEST_TIME_MS, mtime: TEST_TIME_MS, size: 25, type: "file" }
                      : null,
            trashLocal: async (path: string): Promise<void> => {
                caseAdapterTrashCalls.push(path);
            }
        };
        const caseCtx: LocalFsContext = createLocalFsContext(caseAdapter, {
            fileManager: {
                trashFile: trashFileSpy
            } as unknown as FileManager,
            getAbstractFileByPath: (path: string): TAbstractFile | null =>
                path === "Note.md" ? (upperMockFile as unknown as TAbstractFile) : null
        });
        await deleteLocalItem(caseCtx, "Note.md", false, "note.md");
        expect(trashFileSpy).not.toHaveBeenCalled();
        expect(caseAdapterTrashCalls).toEqual(["note.md"]);

        // 3. Alias filesystem (same stat for NFD and NFC, e.g. APFS) allows native FileManager fallback
        const aliasStat: Stat = { ctime: TEST_TIME_MS, mtime: TEST_TIME_MS, size: 10, type: "file" };
        const aliasAdapter: Partial<DataAdapter> = {
            exists: async (path: string): Promise<boolean> =>
                path === nfdFile || path === nfcFile,
            stat: async (): Promise<Stat | null> => aliasStat,
            trashLocal: async (path: string): Promise<void> => {
                adapterTrashCalls.push(path);
            }
        };
        const aliasCtx: LocalFsContext = createLocalFsContext(aliasAdapter, {
            fileManager: {
                renameFile: renameFileSpy,
                trashFile: trashFileSpy
            } as unknown as FileManager,
            getAbstractFileByPath: (path: string): TAbstractFile | null =>
                path === nfcFile ? (nfcMockFile as unknown as TAbstractFile) : null
        });
        await deleteLocalItem(aliasCtx, nfcFile, false, nfdFile);
        expect(trashFileSpy).toHaveBeenCalledTimes(1);
        expect(trashFileSpy).toHaveBeenCalledWith(nfcMockFile);

        await renameLocalFile(aliasCtx, nfcFile, "AliasMoved.md", localNfdItem);
        expect(renameFileSpy).toHaveBeenCalledTimes(1);
        expect(renameFileSpy).toHaveBeenCalledWith(nfcMockFile, "AliasMoved.md");
    });

    it("uses an O(1) leaf-first probe in createLocalDirectory when nested folder already exists (PERF-04)", async () => {
        const existsCalls: string[] = [];
        const statCalls: string[] = [];
        const mkdirCalls: string[] = [];

        const existingLeafAdapter: Partial<DataAdapter> = {
            exists: async (path: string): Promise<boolean> => {
                existsCalls.push(path);
                return path === "a/b/c/d";
            },
            mkdir: async (path: string): Promise<void> => {
                mkdirCalls.push(path);
            },
            stat: async (path: string): Promise<Stat | null> => {
                statCalls.push(path);
                return { ctime: TEST_TIME_MS, mtime: TEST_TIME_MS, size: 0, type: "folder" };
            }
        };

        await createLocalDirectory(createLocalFsContext(existingLeafAdapter), "a/b/c/d");
        expect(existsCalls).toEqual(["a/b/c/d"]);
        expect(statCalls).toEqual(["a/b/c/d"]);
        expect(mkdirCalls).toEqual([]);

        // Existing non-folder at leaf fails immediately without probing ancestors
        const fileLeafExistsCalls: string[] = [];
        const fileLeafAdapter: Partial<DataAdapter> = {
            exists: async (path: string): Promise<boolean> => {
                fileLeafExistsCalls.push(path);
                return path === "a/b/c";
            },
            mkdir: async (): Promise<void> => undefined,
            stat: async (): Promise<Stat | null> => ({
                ctime: TEST_TIME_MS,
                mtime: TEST_TIME_MS,
                size: 8,
                type: "file"
            })
        };
        await expect(
            createLocalDirectory(createLocalFsContext(fileLeafAdapter), "a/b/c")
        ).rejects.toThrow(/not a directory/i);
        expect(fileLeafExistsCalls).toEqual(["a/b/c"]);

        // Missing leaf falls back to top-down creation
        const createdDirs: Set<string> = new Set<string>(["x"]);
        const missingMkdirCalls: string[] = [];
        const missingLeafAdapter: Partial<DataAdapter> = {
            exists: async (path: string): Promise<boolean> => createdDirs.has(path),
            mkdir: async (path: string): Promise<void> => {
                missingMkdirCalls.push(path);
                createdDirs.add(path);
            },
            stat: async (): Promise<Stat | null> => ({
                ctime: TEST_TIME_MS,
                mtime: TEST_TIME_MS,
                size: 0,
                type: "folder"
            })
        };
        await createLocalDirectory(createLocalFsContext(missingLeafAdapter), "x/y/z");
        expect(missingMkdirCalls).toEqual(["x/y", "x/y/z"]);
    });
});
