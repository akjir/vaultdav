import type {
    DataAdapter,
    FileManager,
    ListedFiles,
    RequestUrlParam,
    RequestUrlResponse,
    RequestUrlResponsePromise,
    Stat,
    TAbstractFile,
    Vault
} from "obsidian";
import * as obsidian from "obsidian";
import { describe, expect, it, vi } from "vitest";
import { log } from "../src/log";
import { DEFAULT_SETTINGS } from "../src/settings_schema";
import {
    FULL_WALK_CADENCE,
    MIN_TRACKED_FILES_FOR_PERCENT_GUARD,
    SyncEngine,
    buildSyncPlan,
    buildSyncPreviewSummary,
    createDirectoryPruner,
    evaluateMassDeletionRisk,
    isLocalModified,
    isMetadataEqual,
    isRemoteModified
} from "../src/sync/engine";
import {
    handleRemoteTargetDrift,
    resolveLocalFsPath,
    resolveLocalWritePath,
    resolveRemotePathCasing,
    statLocalPathSafe
} from "../src/sync/engine_helpers";
import { SyncStateStore } from "../src/sync/state";
import {
    filterTargetedEvents,
    partitionPhase2FileWaves
} from "../src/sync/targeted_order";
import { VaultWatcher } from "../src/sync/watcher";
import {
    type CompiledIgnoreRule,
    type ConfigSyncOptions,
    type ConflictModalContext,
    type ConflictResolutionDecision,
    type ConflictResolutionHandler,
    type ConnectionCheckResult,
    type DownloadedFile,
    type LocalItem,
    type MassDeletionSummary,
    type ProgressReporter,
    type QueuedVaultEvent,
    type RemoteItem,
    type RemoteQuotaInfo,
    type RemoteWalkOptions,
    type SyncAction,
    SyncCancelledError,
    type SyncLogEvent,
    type SyncPlan,
    type SyncPreviewSummary,
    type SyncResult,
    type SyncStateRecord,
    type VaultDavSettings,
    type WebDavTargetCapabilities,
    type WebDavTargetId
} from "../src/types";
import { util } from "../src/utilities";
import { WebDavClient } from "../src/webdav/client";
import { NEXTCLOUD_TARGET } from "../src/webdav/targets/nextcloud";
import { STANDARD_WEBDAV_TARGET } from "../src/webdav/targets/webdav";
import { TFile as MockTFile, TFolder as MockTFolder } from "./obsidian_mock";

const TEST_CONFIG_DIR: string = ".obsidian";
const TEST_STATE_PATH: string = util.getSyncStateFilePath(TEST_CONFIG_DIR);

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
        size: isDirectory ? 0 : size
    };
}

function makeRemote(
    path: string,
    mtime: number,
    size: number,
    etag: string,
    isDirectory: boolean = false
): RemoteItem {
    return {
        etag,
        href: `/remote.php/dav/files/alice/Vault/${path}`,
        isDirectory,
        mtime,
        path,
        size: isDirectory ? 0 : size
    };
}

function makeState(
    path: string,
    localMtime: number,
    remoteMtime: number,
    size: number,
    etag: string,
    isDirectory: boolean = false
): SyncStateRecord {
    return {
        etag,
        isDirectory,
        lastSyncTime: 1728920000000,
        localMtime,
        path,
        remoteMtime,
        size: isDirectory ? 0 : size
    };
}

describe("SyncEngine delta calculation and execution", () => {
    it("normalizes millisecond local mtime vs second remote mtime and ETag", () => {
        const local: LocalItem = makeLocal("a.md", 1728928291789, 100);
        const remote: RemoteItem = makeRemote("a.md", 1728928291000, 100, "etag-1");
        const state: SyncStateRecord = makeState(
            "a.md",
            1728928291123,
            1728928291000,
            100,
            "etag-1"
        );

        expect(isMetadataEqual(local, remote)).toBe(true);
        expect(isLocalModified(local, state)).toBe(false);
        expect(isRemoteModified(remote, state)).toBe(false);

        const modifiedRemoteEtag: RemoteItem = makeRemote(
            "a.md",
            1728928291000,
            100,
            "etag-2"
        );
        expect(isRemoteModified(modifiedRemoteEtag, state)).toBe(true);
    });

    it("evaluates all 14 file decision matrix branches (F1-F14)", () => {
        const t0: number = 1728928000000;
        const t1: number = 1728929000000;

        const localItems: LocalItem[] = [
            makeLocal("f2-unchanged.md", t0 + 400, 10),
            makeLocal("f3-local-mod.md", t1, 12),
            makeLocal("f4-remote-mod.md", t0, 10),
            makeLocal("f5-both-mod-equal.md", t1 + 250, 20),
            makeLocal("f6-both-mod-conflict.md", t1, 25),
            makeLocal("f7-new-both-equal.md", t0 + 999, 30),
            makeLocal("f8-new-both-conflict.md", t0, 31),
            makeLocal("f9-local-new.md", t0, 40),
            makeLocal("f10-remote-deleted.md", t0, 50),
            makeLocal("f11-remote-del-local-mod.md", t1, 55)
        ];

        const remoteItems: RemoteItem[] = [
            makeRemote("f2-unchanged.md", t0, 10, "e2"),
            makeRemote("f3-local-mod.md", t0, 10, "e3"),
            makeRemote("f4-remote-mod.md", t1, 15, "e4-new"),
            makeRemote("f5-both-mod-equal.md", t1, 20, "e5-new"),
            makeRemote("f6-both-mod-conflict.md", t1, 28, "e6-new"),
            makeRemote("f7-new-both-equal.md", t0, 30, "e7"),
            makeRemote("f8-new-both-conflict.md", t1, 35, "e8"),
            makeRemote("f12-remote-new.md", t0, 60, "e12"),
            makeRemote("f13-local-deleted.md", t0, 70, "e13"),
            makeRemote("f14-local-del-remote-mod.md", t1, 75, "e14-new")
        ];

        const stateRecords: Record<string, SyncStateRecord> = {
            "f1-both-deleted.md": makeState("f1-both-deleted.md", t0, t0, 10, "e1"),
            "f2-unchanged.md": makeState("f2-unchanged.md", t0, t0, 10, "e2"),
            "f3-local-mod.md": makeState("f3-local-mod.md", t0, t0, 10, "e3"),
            "f4-remote-mod.md": makeState("f4-remote-mod.md", t0, t0, 10, "e4"),
            "f5-both-mod-equal.md": makeState("f5-both-mod-equal.md", t0, t0, 10, "e5"),
            "f6-both-mod-conflict.md": makeState(
                "f6-both-mod-conflict.md",
                t0,
                t0,
                10,
                "e6"
            ),
            "f10-remote-deleted.md": makeState("f10-remote-deleted.md", t0, t0, 50, "e10"),
            "f11-remote-del-local-mod.md": makeState(
                "f11-remote-del-local-mod.md",
                t0,
                t0,
                50,
                "e11"
            ),
            "f13-local-deleted.md": makeState("f13-local-deleted.md", t0, t0, 70, "e13"),
            "f14-local-del-remote-mod.md": makeState(
                "f14-local-del-remote-mod.md",
                t0,
                t0,
                70,
                "e14"
            )
        };

        const plan: SyncPlan = buildSyncPlan(localItems, remoteItems, stateRecords, t1);
        const byPath: Map<string, SyncAction> = new Map<string, SyncAction>(
            plan.actions.map((a: SyncAction) => [a.path, a])
        );

        expect(byPath.get("f1-both-deleted.md")?.type).toBe("prune_state");
        expect(byPath.get("f2-unchanged.md")?.type).toBe("noop");
        expect(byPath.get("f3-local-mod.md")?.type).toBe("upload");
        expect(byPath.get("f4-remote-mod.md")?.type).toBe("download");
        expect(byPath.get("f5-both-mod-equal.md")?.type).toBe("conflict");
        expect(byPath.get("f6-both-mod-conflict.md")?.type).toBe("conflict");
        expect(byPath.get("f7-new-both-equal.md")?.type).toBe("noop");
        expect(byPath.get("f8-new-both-conflict.md")?.type).toBe("conflict");
        expect(byPath.get("f9-local-new.md")?.type).toBe("upload");
        expect(byPath.get("f10-remote-deleted.md")?.type).toBe("delete_local");
        expect(byPath.get("f11-remote-del-local-mod.md")?.type).toBe("upload");
        expect(byPath.get("f12-remote-new.md")?.type).toBe("download");
        expect(byPath.get("f13-local-deleted.md")?.type).toBe("delete_remote");
        expect(byPath.get("f14-local-del-remote-mod.md")?.type).toBe("download");
    });

    it("propagates keptFolders so parent folders with new children are recreated instead of deleted", () => {
        const t0: number = 1728928000000;
        const localItems: LocalItem[] = [
            makeLocal("Archive", t0, 0, true),
            makeLocal("Archive/Sub", t0, 0, true),
            makeLocal("Archive/Sub/NewLocalNote.md", t0, 25, false),
            makeLocal("EmptyDeletedOnRemote", t0, 0, true)
        ];
        const remoteItems: RemoteItem[] = [];
        const stateRecords: Record<string, SyncStateRecord> = {
            Archive: makeState("Archive", t0, t0, 0, "dir-1", true),
            "Archive/Sub": makeState("Archive/Sub", t0, t0, 0, "dir-2", true),
            EmptyDeletedOnRemote: makeState(
                "EmptyDeletedOnRemote",
                t0,
                t0,
                0,
                "dir-3",
                true
            )
        };

        const plan: SyncPlan = buildSyncPlan(localItems, remoteItems, stateRecords, t0);
        const byPath: Map<string, SyncAction> = new Map<string, SyncAction>(
            plan.actions.map((a: SyncAction) => [a.path, a])
        );

        expect(byPath.get("Archive/Sub/NewLocalNote.md")?.type).toBe("upload");
        expect(byPath.get("Archive/Sub")?.type).toBe("create_remote_dir");
        expect(byPath.get("Archive")?.type).toBe("create_remote_dir");
        expect(byPath.get("EmptyDeletedOnRemote")?.type).toBe("delete_local");
    });

    it("executes 4 phases in order (top-down mkdir, bottom-up delete, conflict keep_both & newest_wins)", async () => {
        const t0: number = Date.UTC(2026, 9, 14, 18, 0, 0);
        const t1: number = Date.UTC(2026, 9, 14, 19, 0, 0);

        const operationLog: string[] = [];
        const localFiles: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>([
            ["ConflictDiff.md", new TextEncoder().encode("local-version").buffer],
            ["ConflictSameBytes.md", new TextEncoder().encode("identical").buffer],
            ["DirA/DirB/UploadMe.md", new TextEncoder().encode("upload-payload").buffer],
            ["OldDir/OldSub/DeleteLocalFile.md", new TextEncoder().encode("old").buffer]
        ]);
        const localDirs: Set<string> = new Set<string>([
            "DirA",
            "DirA/DirB",
            "OldDir",
            "OldDir/OldSub"
        ]);
        const textFiles: Map<string, string> = new Map<string, string>();

        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> => {
                return localFiles.has(p) || localDirs.has(p) || textFiles.has(p);
            },
            list: async (_p: string): Promise<ListedFiles> => {
                return { files: [], folders: [] };
            },
            mkdir: async (p: string): Promise<void> => {
                operationLog.push(`local:mkdir:${p}`);
                localDirs.add(p);
            },
            read: async (p: string): Promise<string> => {
                return textFiles.get(p) ?? "";
            },
            readBinary: async (p: string): Promise<ArrayBuffer> => {
                const buf: ArrayBuffer | undefined = localFiles.get(p);
                if (buf === undefined) {
                    throw new Error(`Missing local binary ${p}`);
                }
                return buf;
            },
            stat: async (p: string): Promise<Stat | null> => {
                const buf: ArrayBuffer | undefined = localFiles.get(p);
                if (buf !== undefined) {
                    return {
                        ctime: t1,
                        mtime: t1,
                        size: buf.byteLength,
                        type: "file"
                    };
                }
                if (localDirs.has(p)) {
                    return {
                        ctime: t1,
                        mtime: t1,
                        size: 0,
                        type: "folder"
                    };
                }
                return null;
            },
            trashLocal: async (p: string): Promise<void> => {
                operationLog.push(`local:delete:${p}`);
                localFiles.delete(p);
                localDirs.delete(p);
            },
            write: async (p: string, data: string): Promise<void> => {
                textFiles.set(p, data);
            },
            writeBinary: async (p: string, data: ArrayBuffer): Promise<void> => {
                operationLog.push(`local:write:${p}`);
                localFiles.set(p, data);
            }
        };

        const mockClient: Partial<WebDavClient> = {
            createDirectory: async (p: string): Promise<void> => {
                operationLog.push(`remote:mkdir:${p}`);
            },
            deleteItem: async (p: string): Promise<void> => {
                operationLog.push(`remote:delete:${p}`);
            },
            downloadFile: async (p: string): Promise<ArrayBuffer> => {
                operationLog.push(`remote:download:${p}`);
                if (p === "ConflictSameBytes.md") {
                    return new TextEncoder().encode("identical").buffer;
                }
                return new TextEncoder().encode(`remote-content:${p}`).buffer;
            },
            uploadFile: async (
                p: string,
                content: ArrayBuffer,
                mtime: number
            ): Promise<RemoteItem> => {
                operationLog.push(`remote:upload:${p}`);
                return makeRemote(p, mtime, content.byteLength, `etag-${p}`);
            }
        };

        const settings: VaultDavSettings = {
            appPasswordSecret: "vaultdav-app-password",
            chunkSizeMB: 10,
            chunkingThresholdMB: 90,
            conflictStrategy: "keep_both",
            enableRealtimeSync: false,
            ignorePatterns: "",
            massDeleteFileThreshold: 50,
            massDeletePercentThreshold: 10,
            maxFileSizeMB: 0,
            pauseAutoSyncOnLowBattery: false,
            realtimeDebounceSeconds: 5,
            remoteBaseDir: "Vault",
            resumeSyncCooldownSeconds: 60,
            serverTarget: "nextcloud",
            startupSyncDelaySeconds: 5,
            syncConfigAppearance: false,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false,
            syncDirection: "bidirectional",
            syncInterval: 0,
            syncLogRetentionDays: 30,
            syncOnReconnect: false,
            syncOnResume: false,
            syncOnStartup: false,
            syncOnlyOnWifi: false,
            url: "https://cloud.example.com",
            username: "alice"
        };

        const vault: Vault = { adapter: adapter as DataAdapter } as Vault;
        const stateStore: SyncStateStore = new SyncStateStore(adapter as DataAdapter, TEST_STATE_PATH, TEST_CONFIG_DIR);
        await stateStore.load();

        const localItems: LocalItem[] = [
            makeLocal("DirA", t1, 0, true),
            makeLocal("DirA/DirB", t1, 0, true),
            makeLocal("DirA/DirB/UploadMe.md", t1, 14, false),
            makeLocal("OldDir", t0, 0, true),
            makeLocal("OldDir/OldSub", t0, 0, true),
            makeLocal("OldDir/OldSub/DeleteLocalFile.md", t0, 3, false),
            makeLocal("ConflictDiff.md", t1, 13, false),
            makeLocal("ConflictSameBytes.md", t1, 9, false)
        ];

        const remoteItems: RemoteItem[] = [
            makeRemote("ConflictDiff.md", t1 + 1000, 29, "etag-diff", false),
            makeRemote("ConflictSameBytes.md", t1 + 1000, 9, "etag-same", false)
        ];

        const stateRecords: Record<string, SyncStateRecord> = {
            OldDir: makeState("OldDir", t0, t0, 0, "d1", true),
            "OldDir/OldSub": makeState("OldDir/OldSub", t0, t0, 0, "d2", true),
            "OldDir/OldSub/DeleteLocalFile.md": makeState(
                "OldDir/OldSub/DeleteLocalFile.md",
                t0,
                t0,
                3,
                "f1",
                false
            )
        };

        for (const rec of Object.values(stateRecords)) {
            stateStore.upsertRecord(rec);
        }

        const plan: SyncPlan = buildSyncPlan(localItems, remoteItems, stateRecords, t1);
        const engine: SyncEngine = new SyncEngine(
            vault,
            mockClient as WebDavClient,
            stateStore,
            settings
        );

        const result = await engine.executePlan(plan, localItems, remoteItems);

        expect(result.errors).toEqual([]);
        expect(result.uploaded).toBe(1);
        expect(result.conflictsResolved).toBe(2);
        expect(result.deletedLocal).toBe(1);

        const mkdirDirAIndex: number = operationLog.indexOf("remote:mkdir:DirA");
        const mkdirDirBIndex: number = operationLog.indexOf("remote:mkdir:DirA/DirB");
        const uploadIndex: number = operationLog.indexOf(
            "remote:upload:DirA/DirB/UploadMe.md"
        );
        expect(mkdirDirAIndex).toBeGreaterThanOrEqual(0);
        expect(mkdirDirBIndex).toBeGreaterThan(mkdirDirAIndex);
        expect(uploadIndex).toBeGreaterThan(mkdirDirBIndex);

        const delFileIdx: number = operationLog.indexOf(
            "local:delete:OldDir/OldSub/DeleteLocalFile.md"
        );
        const delSubIdx: number = operationLog.indexOf("local:delete:OldDir/OldSub");
        const delRootIdx: number = operationLog.indexOf("local:delete:OldDir");
        expect(delFileIdx).toBeGreaterThanOrEqual(0);
        expect(delSubIdx).toBeGreaterThan(delFileIdx);
        expect(delRootIdx).toBeGreaterThan(delSubIdx);

        expect(
            operationLog.some((entry: string) =>
                entry.startsWith("remote:upload:ConflictDiff.conflict-")
            )
        ).toBe(true);
        expect(
            operationLog.some((entry: string) =>
                entry.startsWith("remote:upload:ConflictSameBytes.conflict-")
            )
        ).toBe(false);
    });

    it("resolves conflicts using newest_wins strategy and walks local vault via runSync", async () => {
        const t0: number = Date.UTC(2026, 9, 14, 18, 0, 0);
        const tNewer: number = Date.UTC(2026, 9, 14, 19, 0, 0);

        const uploadedPaths: string[] = [];
        const downloadedPaths: string[] = [];
        const textFiles: Map<string, string> = new Map<string, string>();

        const adapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => true,
            list: async (dir: string): Promise<ListedFiles> => {
                if (dir === "") {
                    return {
                        files: [
                            "LocalWins.md",
                            "RemoteWins.md",
                            ".obsidian/workspace.json"
                        ],
                        folders: [".git"]
                    };
                }
                return { files: [], folders: [] };
            },
            mkdir: async (): Promise<void> => undefined,
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "",
            readBinary: async (): Promise<ArrayBuffer> => new Uint8Array([1, 2]).buffer,
            stat: async (p: string): Promise<Stat | null> => {
                if (p === "LocalWins.md") {
                    return { ctime: tNewer, mtime: tNewer, size: 10, type: "file" };
                }
                if (p === "RemoteWins.md") {
                    return { ctime: t0, mtime: t0, size: 10, type: "file" };
                }
                return null;
            },
            write: async (p: string, d: string): Promise<void> => {
                textFiles.set(p, d);
            },
            writeBinary: async (p: string): Promise<void> => {
                downloadedPaths.push(p);
            }
        };

        const mockClient: Partial<WebDavClient> = {
            downloadFile: async (): Promise<ArrayBuffer> => new Uint8Array([3, 4, 5]).buffer,
            ensureRemoteBaseDir: async (): Promise<void> => undefined,
            uploadFile: async (
                p: string,
                content: ArrayBuffer,
                mtime: number
            ): Promise<RemoteItem> => {
                uploadedPaths.push(p);
                return makeRemote(p, mtime, content.byteLength, `etag-${p}`);
            },
            walkRemote: async (): Promise<RemoteItem[]> => [
                makeRemote("LocalWins.md", t0, 20, "r1", false),
                makeRemote("RemoteWins.md", tNewer, 20, "r2", false)
            ]
        };

        const settings: VaultDavSettings = {
            appPasswordSecret: "vaultdav-app-password",
            chunkSizeMB: 10,
            chunkingThresholdMB: 90,
            conflictStrategy: "newest_wins",
            enableRealtimeSync: false,
            ignorePatterns: "",
            massDeleteFileThreshold: 50,
            massDeletePercentThreshold: 10,
            maxFileSizeMB: 0,
            pauseAutoSyncOnLowBattery: false,
            realtimeDebounceSeconds: 5,
            remoteBaseDir: "Vault",
            resumeSyncCooldownSeconds: 60,
            serverTarget: "nextcloud",
            startupSyncDelaySeconds: 5,
            syncConfigAppearance: false,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false,
            syncDirection: "bidirectional",
            syncInterval: 0,
            syncLogRetentionDays: 30,
            syncOnReconnect: false,
            syncOnResume: false,
            syncOnStartup: false,
            syncOnlyOnWifi: false,
            url: "https://cloud.example.com",
            username: "alice"
        };

        const vault: Vault = { adapter: adapter as DataAdapter } as Vault;
        const stateStore: SyncStateStore = new SyncStateStore(adapter as DataAdapter, TEST_STATE_PATH, TEST_CONFIG_DIR);
        const engine: SyncEngine = new SyncEngine(
            vault,
            mockClient as WebDavClient,
            stateStore,
            settings
        );

        const result = await engine.runSync();
        expect(result.conflictsResolved).toBe(2);
        expect(uploadedPaths).toEqual(["LocalWins.md"]);
        expect(downloadedPaths).toEqual(["RemoteWins.md"]);
    });

    it("excludes .trash, hidden dot-folders, and path traversal while syncing vault notes and guarding NaN timestamps and stats", async () => {
        const plan: SyncPlan = buildSyncPlan(
            [
                makeLocal(".trash/deleted.md", 1000, 10),
                makeLocal("../outside.md", 1000, 10),
                makeLocal(".github/workflows/ci.yml", 1000, 20),
                makeLocal("Archive/2026.11/note.md", 1000, 20),
                makeLocal("ConflictNaN.md", 1000, 15)
            ],
            [makeRemote("ConflictNaN.md", 2000, 25, "e-nan")],
            {},
            Number.NaN
        );

        expect(plan.timestamp).toBe(0);
        const paths: string[] = plan.actions.map((a: SyncAction) => a.path);
        expect(paths).not.toContain(".trash/deleted.md");
        expect(paths).not.toContain("../outside.md");
        expect(paths).not.toContain(".github/workflows/ci.yml");
        expect(paths).toContain("Archive/2026.11/note.md");

        const conflictAction: SyncAction | undefined = plan.actions.find(
            (a: SyncAction) => a.path === "ConflictNaN.md"
        );
        expect(conflictAction?.conflictCopyPath).toBe(
            "ConflictNaN.conflict-19700101-000000.md"
        );

        const adapter: Partial<DataAdapter> = {
            list: async (dir: string): Promise<ListedFiles> => {
                if (dir === "") {
                    return {
                        files: ["NaNStat.md", ".trash/trashed.md"],
                        folders: [".trash"]
                    };
                }
                return { files: [], folders: [] };
            },
            stat: async (p: string): Promise<Stat | null> => {
                if (p === "NaNStat.md") {
                    return {
                        ctime: Number.NaN,
                        mtime: Number.NaN,
                        size: Number.NaN,
                        type: "file"
                    };
                }
                return null;
            }
        };

        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter } as Vault,
            {} as WebDavClient,
            new SyncStateStore(adapter as DataAdapter, TEST_STATE_PATH, TEST_CONFIG_DIR),
            {
                appPasswordSecret: "vaultdav-app-password",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                conflictStrategy: "keep_both",
                enableRealtimeSync: false,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "Vault",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "alice"
            }
        );

        const walked: LocalItem[] = await engine.walkLocal();
        expect(walked).toEqual([
            {
                ctime: 0,
                isDirectory: false,
                mtime: 0,
                path: "NaNStat.md",
                size: 0
            }
        ]);
    });

    it("batches stateStore.save calls once per depth-level phase and once after 10 concurrent transfers", async () => {
        const t0: number = Date.UTC(2026, 9, 14, 20, 0, 0);
        const textFiles: Map<string, string> = new Map<string, string>();

        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                textFiles.has(p) || !p.endsWith("sync-state.json"),
            mkdir: async (): Promise<void> => undefined,
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "",
            readBinary: async (): Promise<ArrayBuffer> => new Uint8Array([1, 2, 3]).buffer,
            stat: async (p: string): Promise<Stat | null> => {
                const isFile: boolean = p.endsWith(".md") || p.endsWith(".json");
                return {
                    ctime: t0,
                    mtime: t0,
                    size: isFile ? 3 : 0,
                    type: isFile ? "file" : "folder"
                };
            },
            write: async (p: string, d: string): Promise<void> => {
                textFiles.set(p, d);
            },
            writeBinary: async (): Promise<void> => undefined
        };

        const mockClient: Partial<WebDavClient> = {
            createDirectory: async (): Promise<void> => undefined,
            downloadFile: async (): Promise<ArrayBuffer> => new Uint8Array([4, 5, 6]).buffer,
            uploadFile: async (
                p: string,
                content: ArrayBuffer,
                mtime: number
            ): Promise<RemoteItem> => makeRemote(p, mtime, content.byteLength, `etag-${p}`)
        };

        const stateStore: SyncStateStore = new SyncStateStore(adapter as DataAdapter, TEST_STATE_PATH, TEST_CONFIG_DIR);
        await stateStore.load();
        const saveSpy = vi.spyOn(stateStore, "save");

        const localItems: LocalItem[] = [
            makeLocal("DirA", t0, 0, true),
            makeLocal("DirA/Sub1", t0, 0, true),
            makeLocal("DirB", t0, 0, true),
            makeLocal("DirB/Sub2", t0, 0, true)
        ];
        const remoteItems: RemoteItem[] = [];

        for (let i: number = 0; i < 5; i += 1) {
            localItems.push(makeLocal(`DirA/Sub1/up-${i}.md`, t0, 3, false));
            remoteItems.push(
                makeRemote(`DirB/Sub2/down-${i}.md`, t0, 3, `etag-down-${i}`, false)
            );
        }

        const plan: SyncPlan = buildSyncPlan(localItems, remoteItems, {}, t0);
        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter } as Vault,
            mockClient as WebDavClient,
            stateStore,
            {
                appPasswordSecret: "vaultdav-app-password",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                conflictStrategy: "keep_both",
                enableRealtimeSync: false,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "Vault",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "alice"
            }
        );

        const result = await engine.executePlan(plan, localItems, remoteItems);
        expect(result.uploaded).toBe(5);
        expect(result.downloaded).toBe(5);
        expect(result.errors).toEqual([]);
        // 2 directory creation depth levels (depth 0 and depth 1) + 1 save after 10 concurrent transfers = 3 saves total
        expect(saveSpy).toHaveBeenCalledTimes(3);

        saveSpy.mockClear();
        const transferOnlyActions: SyncAction[] = plan.actions.filter(
            (a: SyncAction) => a.type === "upload" || a.type === "download"
        );
        expect(transferOnlyActions.length).toBe(10);

        await engine.executePlan(
            { actions: transferOnlyActions, timestamp: t0, warnings: [] },
            localItems,
            remoteItems
        );
        expect(saveSpy).toHaveBeenCalledTimes(1);
    });

    it("rethrows adapter.list OS errors in walkLocal so runSync aborts instead of deleting remote files", async () => {
        const errorSpy = vi.spyOn(log, "error").mockImplementation((): void => undefined);
        const permissionError: Error = new Error("EACCES: permission denied");
        const remoteDeletedPaths: string[] = [];

        const adapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => false,
            list: async (dir: string): Promise<ListedFiles> => {
                if (dir === "") {
                    return {
                        files: ["root.md"],
                        folders: ["RestrictedDir", "SiblingDir"]
                    };
                }
                if (dir === "RestrictedDir") {
                    throw permissionError;
                }
                return { files: [], folders: [] };
            },
            stat: async (p: string): Promise<Stat | null> => ({
                ctime: 1000,
                mtime: 1000,
                size: p.endsWith(".md") ? 42 : 0,
                type: p.endsWith(".md") ? "file" : "folder"
            })
        };

        const mockClient: Partial<WebDavClient> = {
            deleteItem: async (p: string): Promise<void> => {
                remoteDeletedPaths.push(p);
            },
            ensureRemoteBaseDir: async (): Promise<void> => undefined,
            walkRemote: async (): Promise<RemoteItem[]> => [
                makeRemote("RestrictedDir/secret.md", 1000, 42, "etag-secret", false)
            ]
        };

        const stateStore: SyncStateStore = new SyncStateStore(adapter as DataAdapter, TEST_STATE_PATH, TEST_CONFIG_DIR);
        stateStore.upsertRecord(
            makeState("RestrictedDir/secret.md", 1000, 1000, 42, "etag-secret", false)
        );

        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter } as Vault,
            mockClient as WebDavClient,
            stateStore,
            {
                appPasswordSecret: "vaultdav-app-password",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                conflictStrategy: "keep_both",
                enableRealtimeSync: false,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "Vault",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "alice"
            }
        );

        try {
            await expect(engine.walkLocal()).rejects.toThrow("EACCES: permission denied");
            await expect(engine.runSync()).rejects.toThrow("EACCES: permission denied");
            expect(remoteDeletedPaths).toEqual([]);
            expect(errorSpy).toHaveBeenCalledWith(
                "Failed to list directory RestrictedDir",
                permissionError
            );
        } finally {
            errorSpy.mockRestore();
        }
    });

    it("deduplicates cyclic folders via visitedLowerDirs and enforces MAX_WALK_DEPTH in walkLocal", async () => {
        const warnSpy = vi.spyOn(log, "warn").mockImplementation((): void => undefined);
        let listCalls: number = 0;
        const cyclicAdapter: Partial<DataAdapter> = {
            list: async (dir: string): Promise<ListedFiles> => {
                listCalls += 1;
                if (dir === "") {
                    return { files: [], folders: ["Cycle", "Cycle", "cycle"] };
                }
                if (dir === "Cycle") {
                    return {
                        files: ["Cycle/note.md", "Cycle/note.md", "Cycle/NOTE.md"],
                        folders: ["Cycle", "cycle"]
                    };
                }
                return { files: [], folders: [] };
            },
            stat: async (p: string): Promise<Stat | null> => ({
                ctime: 1000,
                mtime: 1000,
                size: p.endsWith(".md") ? 10 : 0,
                type: p.endsWith(".md") ? "file" : "folder"
            })
        };

        const cyclicEngine: SyncEngine = new SyncEngine(
            { adapter: cyclicAdapter as DataAdapter } as Vault,
            {} as WebDavClient,
            new SyncStateStore(cyclicAdapter as DataAdapter, TEST_STATE_PATH, TEST_CONFIG_DIR),
            {
                appPasswordSecret: "vaultdav-app-password",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                conflictStrategy: "keep_both",
                enableRealtimeSync: false,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "Vault",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "alice"
            }
        );

        try {
            const cyclicItems: LocalItem[] = await cyclicEngine.walkLocal();
            expect(listCalls).toBe(2);
            expect(cyclicItems.map((i: LocalItem) => i.path)).toEqual([
                "Cycle",
                "Cycle/note.md"
            ]);
            expect(warnSpy).toHaveBeenCalledWith(
                "Skipping case-colliding local folder: cycle (collides with Cycle)"
            );
            expect(warnSpy).toHaveBeenCalledWith(
                "Skipping case-colliding local file: Cycle/NOTE.md (collides with Cycle/note.md)"
            );
        } finally {
            warnSpy.mockRestore();
        }

        const deepAdapter: Partial<DataAdapter> = {
            list: async (dir: string): Promise<ListedFiles> => {
                const child: string = dir === "" ? "d" : `${dir}/d`;
                return { files: [], folders: [child] };
            },
            stat: async (): Promise<Stat | null> => ({
                ctime: 1000,
                mtime: 1000,
                size: 0,
                type: "folder"
            })
        };

        const deepEngine: SyncEngine = new SyncEngine(
            { adapter: deepAdapter as DataAdapter } as Vault,
            {} as WebDavClient,
            new SyncStateStore(deepAdapter as DataAdapter, TEST_STATE_PATH, TEST_CONFIG_DIR),
            {
                appPasswordSecret: "vaultdav-app-password",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                conflictStrategy: "keep_both",
                enableRealtimeSync: false,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "Vault",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "alice"
            }
        );

        const deepItems: LocalItem[] = await deepEngine.walkLocal();
        expect(deepItems.length).toBe(64);
    });

    it("calls adapter.rmdir(path, false) in deleteLocalItem, refuses to trash directories containing excluded children, and rejects excluded paths", async () => {
        const rmdirCalls: Array<{ path: string; recursive: boolean }> = [];
        const trashCalls: string[] = [];

        const adapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => true,
            rmdir: async (path: string, recursive: boolean): Promise<void> => {
                rmdirCalls.push({ path, recursive });
                if (path === "NonEmptyDir" && !recursive) {
                    throw new Error("ENOTEMPTY: Directory not empty");
                }
            }
        };

        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter } as Vault,
            {} as WebDavClient,
            new SyncStateStore(adapter as DataAdapter, TEST_STATE_PATH, TEST_CONFIG_DIR),
            {
                appPasswordSecret: "vaultdav-app-password",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                conflictStrategy: "keep_both",
                enableRealtimeSync: false,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "Vault",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "alice"
            }
        );

        await engine.deleteLocalItem("EmptyDir", true);
        expect(rmdirCalls).toEqual([{ path: "EmptyDir", recursive: false }]);

        await expect(engine.deleteLocalItem("NonEmptyDir", true)).rejects.toThrow(
            "Directory not empty"
        );
        expect(rmdirCalls).toEqual([
            { path: "EmptyDir", recursive: false },
            { path: "NonEmptyDir", recursive: false }
        ]);

        await expect(engine.deleteLocalItem("..", true)).rejects.toThrow(
            /refused on invalid or excluded path/
        );
        await expect(
            engine.deleteLocalItem(".obsidian/plugins/vaultdav/data.json", false)
        ).rejects.toThrow(/refused on invalid or excluded path/);

        const trashAdapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => true,
            list: async (dir: string): Promise<ListedFiles> => {
                if (dir === "Subproject") {
                    return { files: [], folders: ["Subproject/.git"] };
                }
                if (dir === "HiddenFilesDir") {
                    return { files: ["HiddenFilesDir/.DS_Store"], folders: [] };
                }
                return { files: [], folders: [] };
            },
            trashLocal: async (path: string): Promise<void> => {
                trashCalls.push(path);
            }
        };

        const trashEngine: SyncEngine = new SyncEngine(
            { adapter: trashAdapter as DataAdapter } as Vault,
            {} as WebDavClient,
            new SyncStateStore(trashAdapter as DataAdapter, TEST_STATE_PATH, TEST_CONFIG_DIR),
            {
                appPasswordSecret: "vaultdav-app-password",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                conflictStrategy: "keep_both",
                enableRealtimeSync: false,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "Vault",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "alice"
            }
        );

        await expect(trashEngine.deleteLocalItem("Subproject", true)).rejects.toThrow(
            /ENOTEMPTY/
        );
        await expect(trashEngine.deleteLocalItem("HiddenFilesDir", true)).rejects.toThrow(
            /ENOTEMPTY/
        );
        expect(trashCalls).toEqual([]);

        await trashEngine.deleteLocalItem("TrulyEmptyDir", true);
        expect(trashCalls).toEqual(["TrulyEmptyDir"]);
    });

    it("guards against file/directory type confusion in buildSyncPlan", () => {
        const warnSpy = vi.spyOn(log, "warn").mockImplementation((): void => undefined);
        const t0: number = 1728928000000;

        try {
            const plan: SyncPlan = buildSyncPlan(
                [
                    makeLocal("ReplacedDirWithFile", t0, 0, false),
                    makeLocal("TypeConflict", t0, 20, false)
                ],
                [makeRemote("TypeConflict", t0, 0, "dir-etag", true)],
                {
                    ReplacedDirWithFile: makeState(
                        "ReplacedDirWithFile",
                        t0,
                        t0,
                        0,
                        "old-dir-etag",
                        true
                    )
                },
                t0
            );

            const byPath: Map<string, SyncAction> = new Map<string, SyncAction>(
                plan.actions.map((a: SyncAction) => [a.path, a])
            );

            expect(byPath.get("ReplacedDirWithFile")?.type).toBe("upload");
            expect(byPath.get("ReplacedDirWithFile")?.isDirectory).toBe(false);
            expect(byPath.get("TypeConflict")?.type).toBe("noop");
            expect(warnSpy).toHaveBeenCalledWith(
                "Skipping path with file/directory type conflict: TypeConflict"
            );
        } finally {
            warnSpy.mockRestore();
        }
    });

    it("registers planned conflictCopyPath in existingPaths so concurrent transfers cannot overwrite it while allowing the planned conflict to use it", async () => {
        const t1: number = Date.UTC(2026, 9, 14, 19, 0, 0);
        const textFiles: Map<string, string> = new Map<string, string>();
        const uploadedConflictPaths: string[] = [];

        const localItems: LocalItem[] = [makeLocal("Note.md", t1, 10, false)];
        const remoteItems: RemoteItem[] = [
            makeRemote("Note.md", t1 + 1000, 20, "etag-remote", false)
        ];

        const plan: SyncPlan = buildSyncPlan(localItems, remoteItems, {}, t1);
        const plannedAction: SyncAction | undefined = plan.actions.find(
            (a: SyncAction) => a.path === "Note.md" && a.type === "conflict"
        );
        const reservedConflictPath: string = "Note.conflict-20261014-190000.md";
        expect(plannedAction?.conflictCopyPath).toBe(reservedConflictPath);

        // Prepend an unreserved concurrent conflict action for the same base file
        plan.actions.unshift({
            depth: 0,
            isDirectory: false,
            path: "Note.md",
            type: "conflict"
        });

        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                textFiles.has(p) ||
                p === "Note.md" ||
                (p.startsWith(TEST_CONFIG_DIR) && !p.endsWith("sync-state.json")),
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "",
            readBinary: async (): Promise<ArrayBuffer> =>
                new TextEncoder().encode("local-data").buffer,
            stat: async (p: string): Promise<Stat | null> => ({
                ctime: t1,
                mtime: t1,
                size: p.startsWith(TEST_CONFIG_DIR) && !p.endsWith(".json") ? 0 : 10,
                type: p.startsWith(TEST_CONFIG_DIR) && !p.endsWith(".json") ? "folder" : "file"
            }),
            write: async (p: string, d: string): Promise<void> => {
                textFiles.set(p, d);
            },
            writeBinary: async (): Promise<void> => undefined
        };

        const mockClient: Partial<WebDavClient> = {
            downloadFile: async (): Promise<ArrayBuffer> =>
                new TextEncoder().encode("remote-data").buffer,
            uploadFile: async (
                p: string,
                content: ArrayBuffer,
                mtime: number
            ): Promise<RemoteItem> => {
                uploadedConflictPaths.push(p);
                return makeRemote(p, mtime, content.byteLength, `etag-${p}`);
            }
        };

        const stateStore: SyncStateStore = new SyncStateStore(adapter as DataAdapter, TEST_STATE_PATH, TEST_CONFIG_DIR);
        await stateStore.load();
        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter } as Vault,
            mockClient as WebDavClient,
            stateStore,
            {
                appPasswordSecret: "vaultdav-app-password",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                conflictStrategy: "keep_both",
                enableRealtimeSync: false,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "Vault",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "alice"
            }
        );

        let initialHasReservedPath: boolean = false;
        const originalExecuteConflict = engine.executeConflict.bind(engine);
        vi.spyOn(engine, "executeConflict").mockImplementation(
            async (
                action: SyncAction,
                localMap: ReadonlyMap<string, LocalItem>,
                remoteMap: ReadonlyMap<string, RemoteItem>,
                existingPaths: Set<string>,
                now: number
            ) => {
                if (existingPaths.has(reservedConflictPath)) {
                    initialHasReservedPath = true;
                }
                return await originalExecuteConflict(
                    action,
                    localMap,
                    remoteMap,
                    existingPaths,
                    now
                );
            }
        );

        await engine.executePlan(plan, localItems, remoteItems);

        expect(initialHasReservedPath).toBe(true);
        expect(uploadedConflictPaths).toContain(reservedConflictPath);
        expect(uploadedConflictPaths).toContain("Note.conflict-20261014-190000-2.md");
    });

    it("selects standard vs chunked upload/download based on file size thresholds and reports real-time progress", async () => {
        const t0: number = Date.UTC(2026, 9, 14, 18, 0, 0);
        const hundredMb: number = 100 * 1024 * 1024;
        const eightMb: number = 8 * 1024 * 1024;
        const fakeLargeUploadBuffer: ArrayBuffer = Object.defineProperty(
            new ArrayBuffer(0),
            "byteLength",
            { value: hundredMb }
        );
        const fakeLargeDownloadBuffer: ArrayBuffer = Object.defineProperty(
            new ArrayBuffer(0),
            "byteLength",
            { value: eightMb }
        );

        const standardUploads: string[] = [];
        const chunkedUploads: string[] = [];
        const standardDownloads: string[] = [];
        const chunkedDownloads: Array<{ path: string; size: number }> = [];
        const reportedMessages: string[] = [];
        const textFiles: Map<string, string> = new Map<string, string>();

        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> => textFiles.has(p),
            mkdir: async (): Promise<void> => undefined,
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "",
            readBinary: async (p: string): Promise<ArrayBuffer> => {
                if (p === "HugeLocal.zip") {
                    return fakeLargeUploadBuffer;
                }
                return new Uint8Array([1, 2, 3]).buffer;
            },
            stat: async (p: string): Promise<Stat | null> => ({
                ctime: t0,
                mtime: t0,
                size:
                    p === "HugeLocal.zip"
                        ? hundredMb
                        : p === "LargeRemote.mov"
                          ? eightMb
                          : 3,
                type: "file"
            }),
            write: async (p: string, d: string): Promise<void> => {
                textFiles.set(p, d);
            },
            writeBinary: async (): Promise<void> => undefined
        };

        const mockClient: Partial<WebDavClient> = {
            downloadFile: async (p: string): Promise<ArrayBuffer> => {
                standardDownloads.push(p);
                return new Uint8Array([4, 5, 6]).buffer;
            },
            downloadFileChunked: async (
                p: string,
                totalSize: number,
                onProgress?: (completed: number, total: number) => void
            ): Promise<ArrayBuffer> => {
                chunkedDownloads.push({ path: p, size: totalSize });
                onProgress?.(1, 2);
                onProgress?.(2, 2);
                return fakeLargeDownloadBuffer;
            },
            uploadFile: async (
                p: string,
                content: ArrayBuffer,
                mtime: number
            ): Promise<RemoteItem> => {
                standardUploads.push(p);
                return makeRemote(p, mtime, content.byteLength, `etag-${p}`);
            },
            uploadFileChunked: async (
                p: string,
                content: ArrayBuffer,
                mtime: number,
                onProgress?: (completed: number, total: number) => void
            ): Promise<RemoteItem> => {
                chunkedUploads.push(p);
                onProgress?.(1, 10);
                onProgress?.(5, 10);
                onProgress?.(10, 10);
                return makeRemote(p, mtime, content.byteLength, `etag-chunked-${p}`);
            }
        };

        const stateStore: SyncStateStore = new SyncStateStore(adapter as DataAdapter, TEST_STATE_PATH, TEST_CONFIG_DIR);
        await stateStore.load();

        const localItems: LocalItem[] = [
            makeLocal("HugeLocal.zip", t0, hundredMb, false),
            makeLocal("SmallLocal.md", t0, 3, false)
        ];
        const remoteItems: RemoteItem[] = [
            makeRemote("LargeRemote.mov", t0, eightMb, "etag-large-remote", false),
            makeRemote("SmallRemote.md", t0, 3, "etag-small-remote", false)
        ];

        const plan: SyncPlan = buildSyncPlan(localItems, remoteItems, {}, t0);
        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter } as Vault,
            mockClient as WebDavClient,
            stateStore,
            {
                appPasswordSecret: "vaultdav-app-password",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                conflictStrategy: "keep_both",
                enableRealtimeSync: false,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "Vault",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "alice"
            },
            {
                reportProgress: (msg: string): void => {
                    reportedMessages.push(msg);
                }
            }
        );

        const result = await engine.executePlan(plan, localItems, remoteItems);
        expect(result.errors).toEqual([]);
        expect(result.uploaded).toBe(2);
        expect(result.downloaded).toBe(2);
        expect(standardUploads).toEqual(["SmallLocal.md"]);
        expect(chunkedUploads).toEqual(["HugeLocal.zip"]);
        expect(standardDownloads).toEqual(["SmallRemote.md"]);
        expect(chunkedDownloads).toEqual([{ path: "LargeRemote.mov", size: eightMb }]);
        expect(
            reportedMessages.some((m: string) =>
                /^Uploading HugeLocal\.zip \(5\/10 · file \d+\/4\)$/.test(m)
            )
        ).toBe(true);
        expect(
            reportedMessages.some((m: string) =>
                /^Downloading LargeRemote\.mov \(2\/2 · file \d+\/4\)$/.test(m)
            )
        ).toBe(true);
    });

    it("prevents infinite PUT upload loops by persisting normalized ETag and second-precision mtime after upload", async () => {
        const subSecondLocalMtime: number = 1728928291789;
        const serverSecondMtime: number = 1728928291000;
        const textFiles: Map<string, string> = new Map<string, string>();
        let putCount: number = 0;

        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> => textFiles.has(p),
            mkdir: async (): Promise<void> => undefined,
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "",
            readBinary: async (): Promise<ArrayBuffer> => new Uint8Array([1, 2, 3, 4]).buffer,
            write: async (p: string, d: string): Promise<void> => {
                textFiles.set(p, d);
            }
        };

        const mockClient: Partial<WebDavClient> = {
            createDirectory: async (): Promise<void> => undefined,
            uploadFile: async (
                p: string,
                content: ArrayBuffer,
                _mtime: number
            ): Promise<RemoteItem> => {
                putCount += 1;
                return makeRemote(
                    p,
                    serverSecondMtime,
                    content.byteLength,
                    'W/"server-etag-1"'
                );
            }
        };

        const stateStore: SyncStateStore = new SyncStateStore(adapter as DataAdapter, TEST_STATE_PATH, TEST_CONFIG_DIR);
        await stateStore.load();

        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter } as Vault,
            mockClient as WebDavClient,
            stateStore,
            {
                appPasswordSecret: "vaultdav-app-password",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                conflictStrategy: "keep_both",
                enableRealtimeSync: false,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "Vault",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "alice"
            }
        );

        const localItems: LocalItem[] = [
            makeLocal("Notes", subSecondLocalMtime, 0, true),
            makeLocal("Notes/LoopCheck.md", subSecondLocalMtime, 4, false)
        ];
        const firstPlan: SyncPlan = buildSyncPlan(
            localItems,
            [],
            stateStore.getAll(),
            subSecondLocalMtime
        );
        const firstResult = await engine.executePlan(firstPlan, localItems, []);
        expect(firstResult.uploaded).toBe(1);
        expect(putCount).toBe(1);

        const savedRecord: SyncStateRecord | undefined =
            stateStore.getRecord("Notes/LoopCheck.md");
        expect(savedRecord?.etag).toBe("server-etag-1");
        expect(savedRecord?.localMtime).toBe(serverSecondMtime);
        expect(savedRecord?.remoteMtime).toBe(serverSecondMtime);

        // Next sync cycle: local still has sub-second mtime (1728928291789), remote has second-precision mtime and normalized ETag
        const remoteItemsAfterUpload: RemoteItem[] = [
            makeRemote("Notes", serverSecondMtime, 0, "dir-etag", true),
            makeRemote("Notes/LoopCheck.md", serverSecondMtime, 4, "server-etag-1", false)
        ];
        const secondPlan: SyncPlan = buildSyncPlan(
            localItems,
            remoteItemsAfterUpload,
            stateStore.getAll(),
            subSecondLocalMtime + 5000
        );
        expect(secondPlan.actions).toEqual([
            {
                depth: 2,
                isDirectory: false,
                path: "Notes/LoopCheck.md",
                type: "noop"
            },
            {
                depth: 1,
                isDirectory: true,
                path: "Notes",
                type: "noop"
            }
        ]);

        const secondResult = await engine.executePlan(
            secondPlan,
            localItems,
            remoteItemsAfterUpload
        );
        expect(secondResult.uploaded).toBe(0);
        expect(putCount).toBe(1);
    });

    it("handles cross-platform case-sensitivity mismatches and case-colliding duplicates without ENOENT or false deletions", async () => {
        const warnSpy = vi.spyOn(log, "warn").mockImplementation((): void => undefined);
        const t0: number = Date.UTC(2026, 9, 14, 18, 0, 0);
        const t1: number = Date.UTC(2026, 9, 14, 19, 0, 0);

        try {
            // 1. Cross-source capitalization difference (local: "notes/daily.md", remote: "Notes/Daily.md", state: "NOTES/DAILY.MD")
            const localItems: LocalItem[] = [
                makeLocal("notes/daily.md", t0 + 500, 10, false),
                makeLocal("notes/modified-local.md", t1, 15, false),
                makeLocal("notes/LocalDup.md", t0, 12, false),
                makeLocal("notes/localdup.md", t0, 14, false)
            ];
            const remoteItems: RemoteItem[] = [
                makeRemote("Notes/Daily.md", t0, 10, "etag-daily", false),
                makeRemote("Notes/Modified-Local.md", t0, 10, "etag-mod", false),
                // Case-colliding sibling on remote (Linux server has both CaseCollide.md and casecollide.md)
                makeRemote("Notes/CaseCollide.md", t0, 20, "etag-cc-1", false),
                makeRemote("Notes/casecollide.md", t0, 25, "etag-cc-2", false)
            ];
            const stateRecords: Record<string, SyncStateRecord> = {
                "NOTES/DAILY.MD": makeState("NOTES/DAILY.MD", t0, t0, 10, "etag-daily", false),
                "NOTES/MODIFIED-LOCAL.MD": makeState(
                    "NOTES/MODIFIED-LOCAL.MD",
                    t0,
                    t0,
                    10,
                    "etag-mod",
                    false
                )
            };

            const plan: SyncPlan = buildSyncPlan(
                localItems,
                remoteItems,
                stateRecords,
                t1
            );

            // Should NOT produce delete_local or delete_remote for daily.md or modified-local.md
            const deleteActions: SyncAction[] = plan.actions.filter(
                (a: SyncAction) =>
                    a.type === "delete_local" || a.type === "delete_remote"
            );
            expect(deleteActions).toEqual([]);

            // Only one of CaseCollide.md / casecollide.md should be planned for download
            const collideActions: SyncAction[] = plan.actions.filter(
                (a: SyncAction) => a.path.toLowerCase() === "notes/casecollide.md"
            );
            expect(collideActions).toHaveLength(1);
            expect(collideActions[0]?.type).toBe("download");

            // Only one of LocalDup.md / localdup.md should be planned for upload
            const localCollideActions: SyncAction[] = plan.actions.filter(
                (a: SyncAction) => a.path.toLowerCase() === "notes/localdup.md"
            );
            expect(localCollideActions).toHaveLength(1);
            expect(localCollideActions[0]?.type).toBe("upload");
            expect(warnSpy).toHaveBeenCalledWith(
                "Skipping case-colliding local path: notes/localdup.md (collides with notes/LocalDup.md)"
            );
            expect(warnSpy).toHaveBeenCalledWith(
                "Skipping case-colliding remote path: Notes/casecollide.md (collides with Notes/CaseCollide.md)"
            );

            // 2. Execute plan with case-mismatched local/remote maps without ENOENT
            const textFiles: Map<string, string> = new Map<string, string>();
            const downloadedRemotePaths: string[] = [];
            const uploadedRemotePaths: string[] = [];

            const adapter: Partial<DataAdapter> = {
                exists: async (p: string): Promise<boolean> => textFiles.has(p),
                mkdir: async (): Promise<void> => undefined,
                read: async (p: string): Promise<string> => textFiles.get(p) ?? "",
                readBinary: async (p: string): Promise<ArrayBuffer> => {
                    if (
                        p === "notes/modified-local.md" ||
                        p === "notes/LocalDup.md"
                    ) {
                        return new Uint8Array([1, 2, 3, 4]).buffer;
                    }
                    throw new Error(`ENOENT: ${p}`);
                },
                stat: async (): Promise<Stat | null> => ({
                    ctime: t1,
                    mtime: t1,
                    size: 20,
                    type: "file"
                }),
                write: async (p: string, d: string): Promise<void> => {
                    textFiles.set(p, d);
                },
                writeBinary: async (): Promise<void> => undefined
            };

            const mockClient: Partial<WebDavClient> = {
                createDirectory: async (): Promise<void> => undefined,
                downloadFile: async (p: string): Promise<ArrayBuffer> => {
                    downloadedRemotePaths.push(p);
                    if (p === "Notes/CaseCollide.md") {
                        return new Uint8Array([9, 9]).buffer;
                    }
                    throw new Error(`404 Not Found: ${p}`);
                },
                uploadFile: async (
                    p: string,
                    content: ArrayBuffer,
                    mtime: number
                ): Promise<RemoteItem> => {
                    uploadedRemotePaths.push(p);
                    return makeRemote(p, mtime, content.byteLength, `etag-${p}`);
                }
            };

            const stateStore: SyncStateStore = new SyncStateStore(adapter as DataAdapter, TEST_STATE_PATH, TEST_CONFIG_DIR);
            await stateStore.load();
            for (const rec of Object.values(stateRecords)) {
                stateStore.upsertRecord(rec);
            }

            const engine: SyncEngine = new SyncEngine(
                { adapter: adapter as DataAdapter } as Vault,
                mockClient as WebDavClient,
                stateStore,
                {
                    appPasswordSecret: "vaultdav-app-password",
                    chunkSizeMB: 10,
                    chunkingThresholdMB: 90,
                    conflictStrategy: "keep_both",
                    enableRealtimeSync: false,
                    ignorePatterns: "",
                    massDeleteFileThreshold: 50,
                    massDeletePercentThreshold: 10,
                    maxFileSizeMB: 0,
                    pauseAutoSyncOnLowBattery: false,
                    realtimeDebounceSeconds: 5,
                    remoteBaseDir: "Vault",
                    resumeSyncCooldownSeconds: 60,
                    serverTarget: "nextcloud",
                    startupSyncDelaySeconds: 5,
                    syncConfigAppearance: false,
                    syncConfigCoreSettings: false,
                    syncConfigPluginList: false,
                    syncDirection: "bidirectional",
                    syncInterval: 0,
                    syncLogRetentionDays: 30,
                    syncOnReconnect: false,
                    syncOnResume: false,
                    syncOnStartup: false,
                    syncOnlyOnWifi: false,
                    url: "https://cloud.example.com",
                    username: "alice"
                }
            );

            const result = await engine.executePlan(plan, localItems, remoteItems);
            expect(result.errors).toEqual([]);
            expect(result.uploaded).toBe(2);
            expect(result.downloaded).toBe(1);
            expect(downloadedRemotePaths).toEqual(["Notes/CaseCollide.md"]);
            expect(uploadedRemotePaths).toContain("Notes/Modified-Local.md");
            expect(uploadedRemotePaths).toContain("Notes/LocalDup.md");

            // State store must not contain duplicate case variants for modified-local.md
            const allStateKeys: string[] = Object.keys(stateStore.getAll()).filter(
                (k: string) => k.toLowerCase() === "notes/modified-local.md"
            );
            expect(allStateKeys).toHaveLength(1);
        } finally {
            warnSpy.mockRestore();
        }
    });

    it("normalizes conflictCopyPath and blocks case-insensitive or self-overwriting conflict copy collisions", async () => {
        const t1: number = Date.UTC(2026, 9, 14, 19, 0, 0);
        const writtenLocalPaths: string[] = [];
        const uploadedRemotePaths: string[] = [];
        const textFiles: Map<string, string> = new Map<string, string>();

        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> => textFiles.has(p),
            mkdir: async (): Promise<void> => undefined,
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "",
            readBinary: async (): Promise<ArrayBuffer> =>
                new TextEncoder().encode("local-conflict-data").buffer,
            stat: async (): Promise<Stat | null> => ({
                ctime: t1,
                mtime: t1,
                size: 19,
                type: "file"
            }),
            write: async (p: string, d: string): Promise<void> => {
                textFiles.set(p, d);
            },
            writeBinary: async (p: string): Promise<void> => {
                writtenLocalPaths.push(p);
            }
        };

        const mockClient: Partial<WebDavClient> = {
            downloadFile: async (): Promise<ArrayBuffer> =>
                new TextEncoder().encode("remote-conflict-data").buffer,
            uploadFile: async (
                p: string,
                content: ArrayBuffer,
                mtime: number
            ): Promise<RemoteItem> => {
                uploadedRemotePaths.push(p);
                return makeRemote(p, mtime, content.byteLength, `etag-${p}`);
            }
        };

        const stateStore: SyncStateStore = new SyncStateStore(adapter as DataAdapter, TEST_STATE_PATH, TEST_CONFIG_DIR);
        await stateStore.load();
        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter } as Vault,
            mockClient as WebDavClient,
            stateStore,
            {
                appPasswordSecret: "vaultdav-app-password",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                conflictStrategy: "keep_both",
                enableRealtimeSync: false,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "Vault",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "alice"
            }
        );

        const localItems: LocalItem[] = [
            makeLocal("Notes/Doc.md", t1, 19, false),
            makeLocal("notes/existing.md", t1, 10, false)
        ];
        const remoteItems: RemoteItem[] = [
            makeRemote("Notes/Doc.md", t1 + 1000, 20, "etag-doc", false),
            makeRemote("notes/existing.md", t1, 10, "etag-existing", false)
        ];

        const localMap: Map<string, LocalItem> = new Map<string, LocalItem>(
            localItems.map((item: LocalItem) => [item.path, item])
        );
        const remoteMap: Map<string, RemoteItem> = new Map<string, RemoteItem>(
            remoteItems.map((item: RemoteItem) => [item.path, item])
        );

        // 1. Direct executeConflict with unnormalized leading-slash path that case-collides with "notes/existing.md"
        const existingSet: Set<string> = new Set<string>(["notes/existing.md"]);
        await engine.executeConflict(
            {
                conflictCopyPath: "/Notes/Existing.md",
                depth: 2,
                isDirectory: false,
                path: "Notes/Doc.md",
                type: "conflict"
            },
            localMap,
            remoteMap,
            existingSet,
            t1
        );

        expect(writtenLocalPaths).not.toContain("/Notes/Existing.md");
        expect(writtenLocalPaths).not.toContain("Notes/Existing.md");
        expect(writtenLocalPaths).toContain("Notes/Doc.conflict-20261014-190000.md");

        // 2. Direct executeConflict with self-overwriting conflictCopyPath ("notes/doc.md") and empty existingPaths
        writtenLocalPaths.length = 0;
        uploadedRemotePaths.length = 0;
        await engine.executeConflict(
            {
                conflictCopyPath: "notes/doc.md",
                depth: 2,
                isDirectory: false,
                path: "Notes/Doc.md",
                type: "conflict"
            },
            localMap,
            remoteMap,
            new Set<string>(),
            t1
        );
        expect(uploadedRemotePaths).toEqual(["Notes/Doc.conflict-20261014-190000.md"]);

        // 3. executePlan with unnormalized conflictCopyPath ("/Notes\\CustomConflict.md") and duplicate case-colliding conflictCopyPath
        writtenLocalPaths.length = 0;
        uploadedRemotePaths.length = 0;
        const customPlan: SyncPlan = {
            actions: [
                {
                    conflictCopyPath: "  /Notes\\CustomConflict.md  ",
                    depth: 2,
                    isDirectory: false,
                    path: "Notes/Doc.md",
                    type: "conflict"
                },
                {
                    conflictCopyPath: "notes/customconflict.md",
                    depth: 2,
                    isDirectory: false,
                    path: "Notes/Doc.md",
                    type: "conflict"
                }
            ],
            timestamp: t1,
            warnings: []
        };

        await engine.executePlan(customPlan, localItems, remoteItems);
        expect(writtenLocalPaths).not.toContain("  /Notes\\CustomConflict.md  ");
        expect(uploadedRemotePaths).toContain("Notes/CustomConflict.md");
        expect(uploadedRemotePaths).toContain("Notes/Doc.conflict-20261014-190000.md");
        expect(uploadedRemotePaths).not.toContain("notes/customconflict.md");
    });

    it("enforces pre-flight 1 GB file size limits before readBinary/downloadContent and clamps chunkingThresholdMB", async () => {
        const t0: number = Date.UTC(2026, 9, 14, 18, 0, 0);
        const overOneGb: number = 1024 * 1024 * 1024 + 1;
        let readBinaryCalled: boolean = false;
        let writeBinaryCalled: boolean = false;
        let downloadCalled: boolean = false;
        const chunkedUploadPaths: string[] = [];

        const adapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => false,
            mkdir: async (): Promise<void> => undefined,
            read: async (): Promise<string> => "",
            readBinary: async (p: string): Promise<ArrayBuffer> => {
                if (p === "950MB.bin") {
                    return Object.defineProperty(new ArrayBuffer(0), "byteLength", {
                        value: 950 * 1024 * 1024
                    });
                }
                readBinaryCalled = true;
                return Object.defineProperty(new ArrayBuffer(0), "byteLength", {
                    value: overOneGb
                });
            },
            stat: async (): Promise<Stat | null> => null,
            write: async (): Promise<void> => undefined,
            writeBinary: async (): Promise<void> => {
                writeBinaryCalled = true;
            }
        };

        const mockClient: Partial<WebDavClient> = {
            downloadFileChunked: async (): Promise<ArrayBuffer> => {
                downloadCalled = true;
                return new ArrayBuffer(0);
            },
            uploadFile: async (): Promise<RemoteItem> => {
                throw new Error("Should not route 950MB file to unchunked uploadFile");
            },
            uploadFileChunked: async (
                p: string,
                content: ArrayBuffer,
                mtime: number
            ): Promise<RemoteItem> => {
                chunkedUploadPaths.push(p);
                return makeRemote(p, mtime, content.byteLength, "etag-chunked");
            }
        };

        const stateStore: SyncStateStore = new SyncStateStore(adapter as DataAdapter, TEST_STATE_PATH, TEST_CONFIG_DIR);
        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter } as Vault,
            mockClient as WebDavClient,
            stateStore,
            {
                appPasswordSecret: "vaultdav-app-password",
                chunkSizeMB: 10,
                chunkingThresholdMB: 5000,
                conflictStrategy: "keep_both",
                enableRealtimeSync: false,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "Vault",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "alice"
            }
        );

        const oversizedLocalMap: Map<string, LocalItem> = new Map<string, LocalItem>([
            ["Huge.iso", makeLocal("Huge.iso", t0, overOneGb, false)]
        ]);
        const oversizedRemoteMap: Map<string, RemoteItem> = new Map<string, RemoteItem>([
            ["Huge.iso", makeRemote("Huge.iso", t0 + 1000, overOneGb, "etag-huge", false)]
        ]);

        await expect(
            engine.executeUpload("Huge.iso", oversizedLocalMap, t0)
        ).rejects.toThrow(/oversized/i);
        expect(readBinaryCalled).toBe(false);

        await expect(
            engine.executeDownload("Huge.iso", oversizedRemoteMap, t0)
        ).rejects.toThrow(/oversized/i);
        expect(downloadCalled).toBe(false);
        expect(writeBinaryCalled).toBe(false);

        await expect(
            engine.executeConflict(
                {
                    depth: 1,
                    isDirectory: false,
                    path: "Huge.iso",
                    type: "conflict"
                },
                oversizedLocalMap,
                oversizedRemoteMap,
                new Set<string>(),
                t0
            )
        ).rejects.toThrow(/oversized/i);
        expect(readBinaryCalled).toBe(false);
        expect(downloadCalled).toBe(false);

        // Even if localMap reports 0 bytes, post-readBinary guard blocks oversized buffer
        const spoofedLocalMap: Map<string, LocalItem> = new Map<string, LocalItem>([
            ["Spoofed.iso", makeLocal("Spoofed.iso", t0, 10, false)]
        ]);
        await expect(
            engine.executeUpload("Spoofed.iso", spoofedLocalMap, t0)
        ).rejects.toThrow(/oversized/i);
        expect(readBinaryCalled).toBe(true);

        // Oversized chunkingThresholdMB (5000) must clamp to 512 MB so 950MB.bin routes to uploadFileChunked
        const largeLocalMap: Map<string, LocalItem> = new Map<string, LocalItem>([
            ["950MB.bin", makeLocal("950MB.bin", t0, 950 * 1024 * 1024, false)]
        ]);
        await engine.executeUpload("950MB.bin", largeLocalMap, t0);
        expect(chunkedUploadPaths).toEqual(["950MB.bin"]);
    });

    it("hardens executePlan against NaN/inverted depth, child deletion failure before parent rmdir, and excluded remote actions", async () => {
        const errorSpy = vi.spyOn(log, "error").mockImplementation((): void => undefined);
        const t0: number = Date.UTC(2026, 9, 14, 18, 0, 0);
        const operationLog: string[] = [];
        const textFiles: Map<string, string> = new Map<string, string>();

        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> => textFiles.has(p),
            mkdir: async (p: string): Promise<void> => {
                operationLog.push(`local:mkdir:${p}`);
            },
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "",
            write: async (p: string, d: string): Promise<void> => {
                textFiles.set(p, d);
            }
        };

        const mockClient: Partial<WebDavClient> = {
            createDirectory: async (p: string): Promise<void> => {
                operationLog.push(`remote:mkdir:${p}`);
            },
            deleteItem: async (p: string, isDir: boolean): Promise<void> => {
                if (p === "KeepParentOnFail/Sub/Locked.md") {
                    throw new Error("423 Locked");
                }
                operationLog.push(`remote:delete:${isDir ? "dir" : "file"}:${p}`);
            }
        };

        const stateStore: SyncStateStore = new SyncStateStore(adapter as DataAdapter, TEST_STATE_PATH, TEST_CONFIG_DIR);
        await stateStore.load();
        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter } as Vault,
            mockClient as WebDavClient,
            stateStore,
            {
                appPasswordSecret: "vaultdav-app-password",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                conflictStrategy: "keep_both",
                enableRealtimeSync: false,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "Vault",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "alice"
            }
        );

        try {
            const malformedPlan: SyncPlan = {
                actions: [
                    // 1. Unnormalized noop action should still match localMap/remoteMap and seed state
                    {
                        depth: Number.NaN,
                        isDirectory: false,
                        path: "  /SeededNoop.md  ",
                        type: "noop"
                    },
                    // 2. NaN and inverted depths on directory creations (child listed first with smaller depth)
                    {
                        depth: 1,
                        isDirectory: true,
                        path: "ParentDir/ChildDir",
                        type: "create_remote_dir"
                    },
                    {
                        depth: Number.NaN,
                        isDirectory: true,
                        path: "ParentDir",
                        type: "create_remote_dir"
                    },
                    // 3. Inverted depths on directory deletions + child file deletion failure
                    {
                        depth: 10,
                        isDirectory: true,
                        path: "CleanDelete",
                        type: "delete_remote"
                    },
                    {
                        depth: Number.NaN,
                        isDirectory: true,
                        path: "CleanDelete/Sub",
                        type: "delete_remote"
                    },
                    {
                        depth: 2,
                        isDirectory: false,
                        path: "KeepParentOnFail/Sub/Locked.md",
                        type: "delete_remote"
                    },
                    {
                        depth: 2,
                        isDirectory: true,
                        path: "KeepParentOnFail/Sub",
                        type: "delete_remote"
                    },
                    {
                        depth: 1,
                        isDirectory: true,
                        path: "KeepParentOnFail",
                        type: "delete_remote"
                    },
                    // 4. Excluded or root paths on remote operations must be refused at engine boundary
                    {
                        depth: 1,
                        isDirectory: true,
                        path: "/",
                        type: "delete_remote"
                    },
                    {
                        depth: 3,
                        isDirectory: false,
                        path: ".obsidian/plugins/vaultdav/data.json",
                        type: "delete_remote"
                    }
                ],
                timestamp: Number.NaN,
                warnings: []
            };

            const result = await engine.executePlan(
                malformedPlan,
                [makeLocal("SeededNoop.md", t0, 12, false)],
                [makeRemote("SeededNoop.md", t0, 12, "etag-seed", false)]
            );

            expect(result.timestamp).toBe(0);
            expect(stateStore.getRecord("SeededNoop.md")?.etag).toBe("etag-seed");

            // ParentDir must be created before ParentDir/ChildDir despite NaN/inverted depth
            const createParentIdx: number = operationLog.indexOf("remote:mkdir:ParentDir");
            const createChildIdx: number = operationLog.indexOf(
                "remote:mkdir:ParentDir/ChildDir"
            );
            expect(createParentIdx).toBeGreaterThanOrEqual(0);
            expect(createChildIdx).toBeGreaterThan(createParentIdx);

            // CleanDelete/Sub must be deleted before CleanDelete despite NaN/inverted depth
            const delSubIdx: number = operationLog.indexOf(
                "remote:delete:dir:CleanDelete/Sub"
            );
            const delParentIdx: number = operationLog.indexOf(
                "remote:delete:dir:CleanDelete"
            );
            expect(delSubIdx).toBeGreaterThanOrEqual(0);
            expect(delParentIdx).toBeGreaterThan(delSubIdx);

            // KeepParentOnFail and KeepParentOnFail/Sub must NOT be deleted because child Locked.md failed
            expect(operationLog).not.toContain("remote:delete:dir:KeepParentOnFail/Sub");
            expect(operationLog).not.toContain("remote:delete:dir:KeepParentOnFail");

            // Root and excluded paths must never reach mockClient.deleteItem
            expect(operationLog).not.toContain("remote:delete:dir:/");
            expect(operationLog).not.toContain("remote:delete:dir:");
            expect(operationLog).not.toContain(
                "remote:delete:file:.obsidian/plugins/vaultdav/data.json"
            );
            expect(result.errors.length).toBeGreaterThanOrEqual(3);
        } finally {
            errorSpy.mockRestore();
        }
    });

    it("refreshes sync state on F5 equal-metadata noop so subsequent deletions do not resurrect files or trigger false conflicts", async () => {
        const t0: number = Date.UTC(2026, 9, 14, 18, 0, 0);
        const t1: number = Date.UTC(2026, 9, 14, 19, 0, 0);
        const textFiles: Map<string, string> = new Map<string, string>();
        const sameBytes: ArrayBuffer = new TextEncoder().encode("01234567890123456789").buffer;
        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> => textFiles.has(p),
            mkdir: async (): Promise<void> => undefined,
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "",
            readBinary: async (): Promise<ArrayBuffer> => sameBytes,
            stat: async (): Promise<Stat> => ({
                ctime: t1,
                mtime: t1,
                size: 20,
                type: "file"
            }),
            write: async (p: string, d: string): Promise<void> => {
                textFiles.set(p, d);
            }
        };
        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        stateStore.upsertRecord(makeState("Shared.md", t0, t0, 10, "etag-v1", false));

        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            {
                downloadFile: async (): Promise<ArrayBuffer> => sameBytes
            } as unknown as WebDavClient,
            stateStore,
            {
                appPasswordSecret: "vaultdav-app-password",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                conflictStrategy: "keep_both",
                enableRealtimeSync: false,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "Vault",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "alice"
            }
        );

        const localV2: LocalItem[] = [makeLocal("Shared.md", t1, 20, false)];
        const remoteV2: RemoteItem[] = [makeRemote("Shared.md", t1, 20, "etag-v2", false)];

        const planF5: SyncPlan = buildSyncPlan(localV2, remoteV2, stateStore.getAll(), t1);
        expect(planF5.actions.length).toBe(1);
        expect(planF5.actions[0]?.type).toBe("conflict");
        const resultF5: SyncResult = await engine.executePlan(planF5, localV2, remoteV2);
        expect(resultF5.summary.conflictsIdentical).toBe(1);
        expect(resultF5.summary.conflictsKeepBoth).toBe(0);

        expect(stateStore.getRecord("Shared.md")).toEqual({
            etag: "etag-v2",
            isDirectory: false,
            lastSyncTime: t1,
            localMtime: t1,
            path: "Shared.md",
            remoteMtime: t1,
            size: 20
        });

        // Next sync after deleting Shared.md locally must emit delete_remote, not download (resurrection)
        const planAfterLocalDelete: SyncPlan = buildSyncPlan(
            [],
            remoteV2,
            stateStore.getAll(),
            t1 + 5000
        );
        expect(planAfterLocalDelete.actions).toEqual([
            { depth: 1, isDirectory: false, path: "Shared.md", type: "delete_remote" }
        ]);
    });

    it("omits mtime: 0 and invalid ctime in writeBinary options, passes expectedEtag to downloadFileChunked, and handles Linux NFD local paths", async () => {
        const t1: number = Date.UTC(2026, 9, 14, 19, 0, 0);
        const writeCalls: Array<{
            options: { ctime?: number; mtime?: number } | undefined;
            path: string;
        }> = [];
        const capturedChunkedEtags: Array<string | undefined> = [];
        const textFiles: Map<string, string> = new Map<string, string>();
        const sixMb: number = 6 * 1024 * 1024;

        const nfdFolder: string = "Mu\u0308ller";
        const nfdFile: string = "Mu\u0308ller/No\u0308te.md";
        const nfcFile: string = "M\u00fcller/N\u00f6te.md";
        const deletedRawPaths: string[] = [];

        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                textFiles.has(p) || p === nfdFolder || p === nfdFile,
            list: async (dir: string): Promise<ListedFiles> => {
                if (dir === "") {
                    return { files: [], folders: [nfdFolder] };
                }
                if (dir === nfdFolder) {
                    return { files: [nfdFile], folders: [] };
                }
                throw new Error(`ENOENT: ${dir}`);
            },
            mkdir: async (): Promise<void> => undefined,
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "",
            readBinary: async (p: string): Promise<ArrayBuffer> => {
                if (p === nfdFile) {
                    return new Uint8Array([1, 2, 3]).buffer;
                }
                throw new Error(`ENOENT: ${p}`);
            },
            stat: async (p: string): Promise<Stat | null> => {
                if (p === nfdFolder) {
                    return { ctime: t1, mtime: t1, size: 0, type: "folder" };
                }
                if (p === nfdFile) {
                    return { ctime: t1, mtime: t1, size: 3, type: "file" };
                }
                if (p === "ZeroMtime.md") {
                    return { ctime: t1, mtime: t1, size: 4, type: "file" };
                }
                return null;
            },
            trashLocal: async (p: string): Promise<void> => {
                deletedRawPaths.push(p);
            },
            write: async (p: string, d: string): Promise<void> => {
                textFiles.set(p, d);
            },
            writeBinary: async (
                p: string,
                _data: ArrayBuffer,
                options?: { ctime?: number; mtime?: number }
            ): Promise<void> => {
                writeCalls.push({ options, path: p });
            }
        };

        const uploadedNfdTargets: string[] = [];
        const mockClient: Partial<WebDavClient> = {
            downloadFile: async (): Promise<ArrayBuffer> =>
                new Uint8Array([1, 2, 3, 4]).buffer,
            downloadFileChunked: async (
                _p: string,
                _size: number,
                _onProgress?: (done: number, total: number) => void,
                expectedEtag?: string
            ): Promise<ArrayBuffer> => {
                capturedChunkedEtags.push(expectedEtag);
                return Object.defineProperty(new ArrayBuffer(0), "byteLength", {
                    value: sixMb
                });
            },
            uploadFile: async (
                p: string,
                content: ArrayBuffer,
                mtime: number
            ): Promise<RemoteItem> => {
                uploadedNfdTargets.push(p);
                return makeRemote(p, mtime, content.byteLength, "etag-nfd");
            }
        };

        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            mockClient as WebDavClient,
            stateStore,
            {
                appPasswordSecret: "vaultdav-app-password",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                conflictStrategy: "keep_both",
                enableRealtimeSync: false,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "Vault",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "alice"
            }
        );

        // 1. Download with remote mtime === 0 must not pass mtime: 0 to writeBinary
        const zeroMtimeRemoteMap: Map<string, RemoteItem> = new Map<
            string,
            RemoteItem
        >([
            ["ZeroMtime.md", makeRemote("ZeroMtime.md", 0, 4, "etag-zero", false)],
            ["BigChunked.bin", makeRemote("BigChunked.bin", t1, sixMb, "etag-big", false)]
        ]);
        await engine.executeDownload("ZeroMtime.md", zeroMtimeRemoteMap, t1);
        expect(writeCalls[0]).toEqual({ options: undefined, path: "ZeroMtime.md" });
        expect(stateStore.getRecord("ZeroMtime.md")?.localMtime).toBe(t1);
        expect(stateStore.getRecord("ZeroMtime.md")?.remoteMtime).toBe(0);

        // 2. Chunked download passes expectedEtag to WebDavClient.downloadFileChunked
        await engine.executeDownload("BigChunked.bin", zeroMtimeRemoteMap, t1);
        expect(capturedChunkedEtags).toEqual(["etag-big"]);

        // 3. Linux NFD folder & file walkLocal + upload + deleteLocalItem
        const walked: LocalItem[] = await engine.walkLocal();
        expect(walked.map((i: LocalItem) => i.path)).toEqual([
            "M\u00fcller",
            nfcFile
        ]);

        const nfdLocalMap: Map<string, LocalItem> = new Map<string, LocalItem>(
            walked.map((i: LocalItem) => [i.path, i])
        );
        await engine.executeUpload(nfcFile, nfdLocalMap, t1);
        expect(uploadedNfdTargets).toEqual([nfcFile]);

        await engine.deleteLocalItem(nfcFile, false, nfdLocalMap.get(nfcFile)?.fsPath);
        expect(deletedRawPaths).toEqual([nfdFile]);
    });

    it("canonicalizes remote child paths under existing local folder casing on case-sensitive filesystems without creating duplicate folders or deleting remote files on sync 2", async () => {
        const t1: number = Date.UTC(2026, 9, 14, 19, 0, 0);
        const localFolders: Set<string> = new Set<string>(["Notes"]);
        const localFiles: Map<string, { content: Uint8Array; mtime: number }> =
            new Map<string, { content: Uint8Array; mtime: number }>([
                ["Notes/a.md", { content: new Uint8Array([65]), mtime: t1 }]
            ]);
        const textFiles: Map<string, string> = new Map<string, string>();

        const remoteFolders: Set<string> = new Set<string>(["notes", "notes/sub"]);
        const remoteFiles: Map<
            string,
            { content: Uint8Array; etag: string; mtime: number }
        > = new Map<string, { content: Uint8Array; etag: string; mtime: number }>([
            [
                "notes/b.md",
                { content: new Uint8Array([66, 66]), etag: "etag-b", mtime: t1 }
            ],
            [
                "notes/sub/c.md",
                { content: new Uint8Array([67, 67, 67]), etag: "etag-c", mtime: t1 }
            ]
        ]);
        const deletedRemotePaths: string[] = [];

        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                localFolders.has(p) || localFiles.has(p) || textFiles.has(p),
            list: async (dir: string): Promise<ListedFiles> => {
                const prefix: string = dir === "" ? "" : `${dir}/`;
                const folders: string[] = [];
                const files: string[] = [];
                for (const folder of localFolders) {
                    if (
                        folder.startsWith(prefix) &&
                        !folder.slice(prefix.length).includes("/")
                    ) {
                        folders.push(folder);
                    }
                }
                for (const file of localFiles.keys()) {
                    if (
                        file.startsWith(prefix) &&
                        !file.slice(prefix.length).includes("/")
                    ) {
                        files.push(file);
                    }
                }
                folders.sort();
                files.sort();
                return { files, folders };
            },
            mkdir: async (p: string): Promise<void> => {
                localFolders.add(p);
            },
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "",
            readBinary: async (p: string): Promise<ArrayBuffer> => {
                const entry = localFiles.get(p);
                if (entry === undefined) {
                    throw new Error(`ENOENT: ${p}`);
                }
                return entry.content.slice().buffer;
            },
            stat: async (p: string): Promise<Stat | null> => {
                if (localFolders.has(p)) {
                    return { ctime: t1, mtime: t1, size: 0, type: "folder" };
                }
                const entry = localFiles.get(p);
                if (entry !== undefined) {
                    return {
                        ctime: entry.mtime,
                        mtime: entry.mtime,
                        size: entry.content.byteLength,
                        type: "file"
                    };
                }
                return null;
            },
            write: async (p: string, d: string): Promise<void> => {
                textFiles.set(p, d);
            },
            writeBinary: async (
                p: string,
                data: ArrayBuffer,
                options?: { mtime?: number }
            ): Promise<void> => {
                localFiles.set(p, {
                    content: new Uint8Array(data.slice(0)),
                    mtime: options?.mtime ?? t1
                });
            }
        };

        const mockClient: Partial<WebDavClient> = {
            createDirectory: async (p: string): Promise<void> => {
                remoteFolders.add(p);
            },
            deleteItem: async (p: string): Promise<void> => {
                deletedRemotePaths.push(p);
                remoteFiles.delete(p);
                remoteFolders.delete(p);
            },
            downloadFile: async (p: string): Promise<ArrayBuffer> => {
                const entry = remoteFiles.get(p);
                if (entry === undefined) {
                    throw new Error(`404 Not Found: ${p}`);
                }
                return entry.content.slice().buffer;
            },
            ensureRemoteBaseDir: async (): Promise<void> => undefined,
            uploadFile: async (
                p: string,
                content: ArrayBuffer,
                mtime: number
            ): Promise<RemoteItem> => {
                const etag: string = `etag-${p}`;
                remoteFiles.set(p, {
                    content: new Uint8Array(content.slice(0)),
                    etag,
                    mtime
                });
                return makeRemote(p, mtime, content.byteLength, etag, false);
            },
            walkRemote: async (): Promise<RemoteItem[]> => {
                const items: RemoteItem[] = [];
                for (const folder of remoteFolders) {
                    items.push(makeRemote(folder, t1, 0, "", true));
                }
                for (const [p, entry] of remoteFiles.entries()) {
                    items.push(
                        makeRemote(
                            p,
                            entry.mtime,
                            entry.content.byteLength,
                            entry.etag,
                            false
                        )
                    );
                }
                return items;
            }
        };

        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            mockClient as WebDavClient,
            stateStore,
            {
                appPasswordSecret: "vaultdav-app-password",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                conflictStrategy: "keep_both",
                enableRealtimeSync: false,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "Vault",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "alice"
            }
        );

        const sync1: SyncResult = await engine.runSync();
        expect(sync1.errors).toEqual([]);
        expect(sync1.uploaded).toBe(1);
        expect(sync1.downloaded).toBe(2);
        // Must reuse local "Notes" folder rather than creating duplicate lowercase "notes"
        expect(localFolders.has("notes")).toBe(false);
        expect(localFolders.has("Notes/sub")).toBe(true);
        expect(localFiles.has("Notes/b.md")).toBe(true);
        expect(localFiles.has("Notes/sub/c.md")).toBe(true);
        expect(remoteFiles.has("notes/a.md")).toBe(true);

        // Sync 2 must be a clean no-op with zero remote deletions
        const sync2: SyncResult = await engine.runSync();
        expect(sync2.errors).toEqual([]);
        expect(sync2.deletedRemote).toBe(0);
        expect(sync2.deletedLocal).toBe(0);
        expect(deletedRemotePaths).toEqual([]);
        expect(remoteFiles.has("notes/b.md")).toBe(true);
        expect(remoteFiles.has("notes/sub/c.md")).toBe(true);
    });

    it("writes updates, new downloads, and conflict resolutions into existing Linux NFD local paths without creating duplicate NFC files or folders", async () => {
        const t1: number = Date.UTC(2026, 9, 14, 19, 0, 0);
        const t2: number = Date.UTC(2026, 9, 14, 20, 0, 0);
        const nfdFolder: string = "Mu\u0308ller";
        const nfcFolder: string = "M\u00fcller";
        const nfdFile: string = `${nfdFolder}/No\u0308te.md`;
        const nfcFile: string = `${nfcFolder}/N\u00f6te.md`;

        const localFolders: Set<string> = new Set<string>([nfdFolder]);
        const localFiles: Map<string, { content: Uint8Array; mtime: number }> =
            new Map<string, { content: Uint8Array; mtime: number }>([
                [nfdFile, { content: new Uint8Array([1, 2, 3]), mtime: t1 }]
            ]);
        const textFiles: Map<string, string> = new Map<string, string>();
        const uploadedPaths: string[] = [];

        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                localFolders.has(p) || localFiles.has(p) || textFiles.has(p),
            list: async (dir: string): Promise<ListedFiles> => {
                const prefix: string = dir === "" ? "" : `${dir}/`;
                return {
                    files: Array.from(localFiles.keys()).filter(
                        (f: string) =>
                            f.startsWith(prefix) &&
                            !f.slice(prefix.length).includes("/")
                    ),
                    folders: Array.from(localFolders).filter(
                        (f: string) =>
                            f.startsWith(prefix) &&
                            !f.slice(prefix.length).includes("/")
                    )
                };
            },
            mkdir: async (p: string): Promise<void> => {
                localFolders.add(p);
            },
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "",
            readBinary: async (p: string): Promise<ArrayBuffer> => {
                const entry = localFiles.get(p);
                if (entry === undefined) {
                    throw new Error(`ENOENT: ${p}`);
                }
                return entry.content.slice().buffer;
            },
            stat: async (p: string): Promise<Stat | null> => {
                if (localFolders.has(p)) {
                    return { ctime: t1, mtime: t1, size: 0, type: "folder" };
                }
                const entry = localFiles.get(p);
                if (entry !== undefined) {
                    return {
                        ctime: entry.mtime,
                        mtime: entry.mtime,
                        size: entry.content.byteLength,
                        type: "file"
                    };
                }
                return null;
            },
            write: async (p: string, d: string): Promise<void> => {
                textFiles.set(p, d);
            },
            writeBinary: async (
                p: string,
                data: ArrayBuffer,
                options?: { mtime?: number }
            ): Promise<void> => {
                localFiles.set(p, {
                    content: new Uint8Array(data.slice(0)),
                    mtime: options?.mtime ?? t2
                });
            }
        };

        const mockClient: Partial<WebDavClient> = {
            createDirectory: async (): Promise<void> => undefined,
            downloadFile: async (p: string): Promise<ArrayBuffer> => {
                if (p === nfcFile) {
                    return new Uint8Array([9, 8, 7, 6]).buffer;
                }
                if (p === `${nfcFolder}/Sub/Added.md`) {
                    return new Uint8Array([5, 5]).buffer;
                }
                throw new Error(`404 Not Found: ${p}`);
            },
            uploadFile: async (
                p: string,
                content: ArrayBuffer,
                mtime: number
            ): Promise<RemoteItem> => {
                uploadedPaths.push(p);
                return makeRemote(p, mtime, content.byteLength, `etag-${p}`, false);
            }
        };

        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            mockClient as WebDavClient,
            stateStore,
            {
                appPasswordSecret: "vaultdav-app-password",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                conflictStrategy: "keep_both",
                enableRealtimeSync: false,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "Vault",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "alice"
            }
        );

        const walked: LocalItem[] = await engine.walkLocal();
        const remoteItems: RemoteItem[] = [
            makeRemote(nfcFolder, t1, 0, "", true),
            makeRemote(`${nfcFolder}/Sub`, t2, 0, "", true),
            makeRemote(nfcFile, t2, 4, "etag-remote-v2", false),
            makeRemote(`${nfcFolder}/Sub/Added.md`, t2, 2, "etag-added", false)
        ];

        // 1. Conflict (keep_both) + new nested subdir/file download into existing NFD folder
        const plan: SyncPlan = buildSyncPlan(
            walked,
            remoteItems,
            {},
            t2,
            TEST_CONFIG_DIR
        );
        const result: SyncResult = await engine.executePlan(
            plan,
            walked,
            remoteItems
        );
        expect(result.errors).toEqual([]);
        expect(result.conflictsResolved).toBe(1);
        expect(result.downloaded).toBe(1);

        // Must NOT create duplicate NFC folder or NFC main file
        expect(localFolders.has(nfcFolder)).toBe(false);
        expect(localFolders.has(`${nfdFolder}/Sub`)).toBe(true);
        expect(localFiles.has(nfcFile)).toBe(false);
        expect(Array.from(localFiles.get(nfdFile)?.content ?? [])).toEqual([
            9, 8, 7, 6
        ]);
        expect(localFiles.has(`${nfdFolder}/Sub/Added.md`)).toBe(true);
        expect(
            localFiles.has(`${nfdFolder}/N\u00f6te.conflict-20261014-200000.md`)
        ).toBe(true);
        expect(uploadedPaths).toContain(
            `${nfcFolder}/N\u00f6te.conflict-20261014-200000.md`
        );

        // 2. Subsequent remote-only update (plain download) must overwrite existing NFD file in place
        const t3: number = Date.UTC(2026, 9, 14, 21, 0, 0);
        const updatedWalked: LocalItem[] = await engine.walkLocal();
        const remoteItemsV3: RemoteItem[] = [
            makeRemote(nfcFolder, t1, 0, "", true),
            makeRemote(`${nfcFolder}/Sub`, t2, 0, "", true),
            makeRemote(nfcFile, t3, 4, "etag-remote-v3", false),
            makeRemote(`${nfcFolder}/Sub/Added.md`, t2, 2, "etag-added", false),
            makeRemote(
                `${nfcFolder}/N\u00f6te.conflict-20261014-200000.md`,
                t1,
                3,
                `etag-${nfcFolder}/N\u00f6te.conflict-20261014-200000.md`,
                false
            )
        ];
        const stateSnapshot: Record<string, SyncStateRecord> = stateStore.getAll();
        const downloadPlan: SyncPlan = buildSyncPlan(
            updatedWalked,
            remoteItemsV3,
            stateSnapshot,
            t3,
            TEST_CONFIG_DIR
        );
        expect(
            downloadPlan.actions.some(
                (a: SyncAction) => a.path === nfcFile && a.type === "download"
            )
        ).toBe(true);
        const downloadResult: SyncResult = await engine.executePlan(
            downloadPlan,
            updatedWalked,
            remoteItemsV3
        );
        expect(downloadResult.errors).toEqual([]);
        expect(downloadResult.downloaded).toBe(1);
        expect(localFiles.has(nfcFile)).toBe(false);
        expect(localFolders.has(nfcFolder)).toBe(false);
    });

    it("stats local entries concurrently in walkLocal() while preserving deterministic order", async () => {
        const t1: number = Date.UTC(2026, 9, 14, 19, 0, 0);
        const fileNames: string[] = Array.from(
            { length: 10 },
            (_unused: unknown, i: number) => `Note-${String(i).padStart(2, "0")}.md`
        );
        let activeStats: number = 0;
        let maxActiveStats: number = 0;

        const adapter: Partial<DataAdapter> = {
            list: async (dir: string): Promise<ListedFiles> => {
                if (dir === "") {
                    return { files: fileNames, folders: [] };
                }
                return { files: [], folders: [] };
            },
            stat: async (): Promise<Stat | null> => {
                activeStats += 1;
                if (activeStats > maxActiveStats) {
                    maxActiveStats = activeStats;
                }
                await new Promise<void>((resolve) => setTimeout(resolve, 10));
                activeStats -= 1;
                return { ctime: t1, mtime: t1, size: 12, type: "file" };
            }
        };

        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            {} as WebDavClient,
            stateStore,
            {
                appPasswordSecret: "vaultdav-app-password",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                conflictStrategy: "keep_both",
                enableRealtimeSync: false,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "Vault",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "alice"
            }
        );

        const walked: LocalItem[] = await engine.walkLocal();
        expect(maxActiveStats).toBeGreaterThan(1);
        expect(walked.map((item: LocalItem) => item.path)).toEqual(fileNames);
    });

    it("captures structured SyncResult events, conflict resolution outcomes, directory counts, and plan warnings", async () => {
        const t1: number = Date.UTC(2026, 10, 24, 12, 0, 0);
        const t2: number = Date.UTC(2026, 10, 24, 13, 0, 0);
        const warnSpy = vi.spyOn(log, "warn").mockImplementation((): void => undefined);
        const errorSpy = vi.spyOn(log, "error").mockImplementation((): void => undefined);

        const localData: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>([
            ["KeepBoth.md", new Uint8Array([1, 2, 3]).buffer],
            ["Identical.md", new Uint8Array([7, 7]).buffer],
            ["NewUpload.md", new Uint8Array([9, 8, 7, 6]).buffer],
            ["UploadFail.md", new Uint8Array([5]).buffer]
        ]);
        const remoteData: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>([
            ["KeepBoth.md", new Uint8Array([4, 5, 6, 7]).buffer],
            ["Identical.md", new Uint8Array([7, 7]).buffer],
            ["NewDownload.md", new Uint8Array([1, 1, 1]).buffer]
        ]);

        const adapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => false,
            mkdir: async (): Promise<void> => undefined,
            read: async (): Promise<string> => "{}",
            readBinary: async (path: string): Promise<ArrayBuffer> => {
                const buf: ArrayBuffer | undefined = localData.get(path);
                if (buf === undefined) {
                    throw new Error(`Missing local file: ${path}`);
                }
                return buf;
            },
            stat: async (path: string) => ({
                ctime: t2,
                mtime: t2,
                size: localData.get(path)?.byteLength ?? 0,
                type: "file" as const
            }),
            write: async (): Promise<void> => undefined,
            writeBinary: async (path: string, data: ArrayBuffer): Promise<void> => {
                localData.set(path, data);
            }
        };

        const client: Partial<WebDavClient> = {
            createDirectory: async (): Promise<void> => undefined,
            downloadFile: async (path: string): Promise<ArrayBuffer> => {
                const buf: ArrayBuffer | undefined = remoteData.get(path);
                if (buf === undefined) {
                    throw new Error(`Missing remote file: ${path}`);
                }
                return buf;
            },
            uploadFile: async (path: string, data: ArrayBuffer): Promise<RemoteItem> => {
                if (path === "UploadFail.md") {
                    throw new Error("HTTP 503 with Basic dXNlcjpwYXNz");
                }
                remoteData.set(path, data);
                return makeRemote(path, t2, data.byteLength, `etag-${path}`, false);
            }
        };

        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            `${TEST_CONFIG_DIR}/plugins/vaultdav/sync-state.json`,
            TEST_CONFIG_DIR
        );

        const localItems: LocalItem[] = [
            makeLocal("KeepBoth.md", t2, 3, false),
            makeLocal("Identical.md", t2, 2, false),
            makeLocal("NewUpload.md", t2, 4, false),
            makeLocal("UploadFail.md", t2, 1, false),
            makeLocal("TypeConflict", t2, 5, false),
            makeLocal("LocalOnlyDir", t2, 0, true)
        ];
        const remoteItems: RemoteItem[] = [
            makeRemote("KeepBoth.md", t1, 4, "etag-kb-r", false),
            makeRemote("Identical.md", t1, 2, "etag-id-r", false),
            makeRemote("NewDownload.md", t2, 3, "etag-dl-r", false),
            makeRemote("TypeConflict", t2, 0, "etag-tc-dir", true)
        ];

        const plan: SyncPlan = buildSyncPlan(
            localItems,
            remoteItems,
            {},
            t2,
            TEST_CONFIG_DIR
        );
        expect(plan.warnings.length).toBe(1);
        expect(plan.warnings[0]?.path).toBe("TypeConflict");

        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            client as WebDavClient,
            stateStore,
            {
                appPasswordSecret: "vaultdav-app-password",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                conflictStrategy: "keep_both",
                enableRealtimeSync: false,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "Vault",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "alice"
            }
        );

        const result: SyncResult = await engine.executePlan(
            plan,
            localItems,
            remoteItems
        );

        expect(result.summary.uploaded).toBe(1);
        expect(result.summary.downloaded).toBe(1);
        expect(result.summary.bytesUploaded).toBe(7);
        expect(result.summary.bytesDownloaded).toBe(9);
        expect(result.summary.conflictsResolved).toBe(2);
        expect(result.summary.conflictsKeepBoth).toBe(1);
        expect(result.summary.conflictsIdentical).toBe(1);
        expect(result.summary.dirsCreatedRemote).toBe(1);
        expect(result.summary.warnings).toBe(1);
        expect(result.summary.errors).toBe(1);

        const kbEvent = result.events.find(
            (e) => e.kind === "conflict" && e.path === "KeepBoth.md"
        );
        expect(kbEvent?.resolution).toBe("keep_both");
        expect(kbEvent?.conflictCopyPath).toBe(
            "KeepBoth.conflict-20261124-130000.md"
        );

        const identicalEvent = result.events.find(
            (e) => e.kind === "conflict" && e.path === "Identical.md"
        );
        expect(identicalEvent?.resolution).toBe("identical");
        expect(identicalEvent?.conflictCopyPath).toBeUndefined();

        const failEvent = result.events.find(
            (e) => e.kind === "error" && e.path === "UploadFail.md"
        );
        expect(failEvent?.message).toContain("Basic [REDACTED]");
        expect(failEvent?.message).not.toContain("dXNlcjpwYXNz");

        warnSpy.mockRestore();
        errorSpy.mockRestore();
    });

    it("syncs vault content only, skips configDir and hidden dot-paths during walkLocal, and leaves previously tracked config files untouched on upgrade", async () => {
        const t0: number = Date.UTC(2026, 10, 24, 18, 0, 0);
        const customConfigDir: string = "custom-config";
        const customStatePath: string = util.getSyncStateFilePath(customConfigDir);
        const listedDirs: string[] = [];
        const uploadedPaths: string[] = [];
        const deletedLocalPaths: string[] = [];
        const deletedRemotePaths: string[] = [];

        const initialStateJson: string = JSON.stringify({
            records: {
                ".obsidian": {
                    etag: "",
                    isDirectory: true,
                    lastSyncTime: t0,
                    localMtime: t0,
                    path: ".obsidian",
                    remoteMtime: t0,
                    size: 0
                },
                ".obsidian/app.json": {
                    etag: "etag-obs-app",
                    isDirectory: false,
                    lastSyncTime: t0,
                    localMtime: t0,
                    path: ".obsidian/app.json",
                    remoteMtime: t0,
                    size: 40
                },
                "Notes/Existing.md": {
                    etag: "etag-existing",
                    isDirectory: false,
                    lastSyncTime: t0,
                    localMtime: t0,
                    path: "Notes/Existing.md",
                    remoteMtime: t0,
                    size: 16
                },
                "custom-config/app.json": {
                    etag: "etag-custom-app",
                    isDirectory: false,
                    lastSyncTime: t0,
                    localMtime: t0,
                    path: "custom-config/app.json",
                    remoteMtime: t0,
                    size: 40
                }
            },
            version: 1
        });
        const textFiles: Map<string, string> = new Map<string, string>([
            [customStatePath, initialStateJson]
        ]);

        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> => textFiles.has(p),
            list: async (dir: string): Promise<ListedFiles> => {
                listedDirs.push(dir);
                if (dir === "") {
                    return {
                        files: [".hidden-root.md", "v1.2-root.md"],
                        folders: [
                            ".obsidian",
                            ".obsidian-mobile",
                            ".github",
                            "custom-config",
                            "custom-config-notes",
                            "Notes"
                        ]
                    };
                }
                if (dir === "Notes") {
                    return {
                        files: ["Notes/Existing.md", "Notes/.hidden-note.md"],
                        folders: []
                    };
                }
                if (dir === "custom-config-notes") {
                    return {
                        files: ["custom-config-notes/Allowed.md"],
                        folders: []
                    };
                }
                throw new Error(`walkLocal must not descend into excluded directory: ${dir}`);
            },
            mkdir: async (): Promise<void> => undefined,
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "",
            readBinary: async (): Promise<ArrayBuffer> => new Uint8Array([1, 2, 3, 4]).buffer,
            remove: async (p: string): Promise<void> => {
                deletedLocalPaths.push(p);
            },
            rmdir: async (p: string): Promise<void> => {
                deletedLocalPaths.push(p);
            },
            stat: async (p: string): Promise<Stat | null> => {
                if (p === "Notes" || p === "custom-config-notes") {
                    return { ctime: t0, mtime: t0, size: 0, type: "folder" };
                }
                if (p === "Notes/Existing.md") {
                    return { ctime: t0, mtime: t0, size: 16, type: "file" };
                }
                if (p === "v1.2-root.md" || p === "custom-config-notes/Allowed.md") {
                    return { ctime: t0, mtime: t0, size: 4, type: "file" };
                }
                return null;
            },
            write: async (p: string, d: string): Promise<void> => {
                textFiles.set(p, d);
            }
        };

        const mockClient: Partial<WebDavClient> = {
            createDirectory: async (): Promise<void> => undefined,
            deleteItem: async (p: string): Promise<void> => {
                deletedRemotePaths.push(p);
            },
            ensureRemoteBaseDir: async (): Promise<void> => undefined,
            uploadFile: async (
                p: string,
                content: ArrayBuffer,
                mtime: number
            ): Promise<RemoteItem> => {
                uploadedPaths.push(p);
                return makeRemote(p, mtime, content.byteLength, `etag-${p}`);
            },
            walkRemote: async (): Promise<RemoteItem[]> => [
                makeRemote("Notes", t0, 0, "", true),
                makeRemote("Notes/Existing.md", t0, 16, "etag-existing", false),
                makeRemote(".obsidian/app.json", t0, 40, "etag-obs-app", false),
                makeRemote("custom-config/app.json", t0, 40, "etag-custom-app", false)
            ]
        };

        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            customStatePath,
            customConfigDir
        );
        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: customConfigDir } as Vault,
            mockClient as WebDavClient,
            stateStore,
            {
                appPasswordSecret: "vaultdav-app-password",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                conflictStrategy: "keep_both",
                enableRealtimeSync: false,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "Vault",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "alice"
            }
        );

        const result: SyncResult = await engine.runSync();

        expect(result.errors).toEqual([]);
        expect(listedDirs.sort()).toEqual(["", "Notes", "custom-config-notes"]);
        expect(uploadedPaths.sort()).toEqual([
            "custom-config-notes/Allowed.md",
            "v1.2-root.md"
        ]);
        expect(deletedLocalPaths).toEqual([]);
        expect(deletedRemotePaths).toEqual([]);
        expect(stateStore.getRecord(".obsidian/app.json")).toBeUndefined();
        expect(stateStore.getRecord("custom-config/app.json")).toBeUndefined();
        expect(stateStore.getRecord("Notes/Existing.md")?.etag).toBe("etag-existing");
    });

    it("resets local sync state instead of deleting local files when the remote WebDAV target changes", async () => {
        const t0: number = 1728928291000;
        const warnSpy = vi.spyOn(log, "warn").mockImplementation((): void => undefined);
        const textFiles: Map<string, string> = new Map<string, string>([
            [
                TEST_STATE_PATH,
                JSON.stringify({
                    records: {
                        "Notes/Important.md": {
                            etag: "etag-old",
                            isDirectory: false,
                            lastSyncTime: t0,
                            localMtime: t0,
                            path: "Notes/Important.md",
                            remoteMtime: t0,
                            size: 11
                        }
                    },
                    remoteTarget:
                        "https://cloud.example.com/remote.php/dav/files/alice/VaultA",
                    version: 1
                })
            ]
        ]);
        const binaryFiles: Map<string, { content: ArrayBuffer; mtime: number }> = new Map([
            [
                "Notes/Important.md",
                { content: new TextEncoder().encode("vital notes").buffer, mtime: t0 }
            ]
        ]);
        const deletedLocalPaths: string[] = [];
        const uploadedPaths: string[] = [];

        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                textFiles.has(p) || binaryFiles.has(p) || p === "Notes",
            list: async (dir: string): Promise<ListedFiles> => {
                if (dir === "") {
                    return { files: [], folders: ["Notes"] };
                }
                if (dir === "Notes") {
                    return { files: ["Notes/Important.md"], folders: [] };
                }
                return { files: [], folders: [] };
            },
            mkdir: async (): Promise<void> => undefined,
            read: async (p: string): Promise<string> => {
                const raw: string | undefined = textFiles.get(p);
                if (raw === undefined) {
                    throw new Error(`ENOENT: ${p}`);
                }
                return raw;
            },
            readBinary: async (p: string): Promise<ArrayBuffer> => {
                const entry = binaryFiles.get(p);
                if (entry === undefined) {
                    throw new Error(`ENOENT: ${p}`);
                }
                return entry.content;
            },
            remove: async (p: string): Promise<void> => {
                deletedLocalPaths.push(p);
            },
            stat: async (p: string) => {
                if (p === "Notes") {
                    return { ctime: t0, mtime: t0, size: 0, type: "folder" as const };
                }
                const entry = binaryFiles.get(p);
                if (entry !== undefined) {
                    return {
                        ctime: entry.mtime,
                        mtime: entry.mtime,
                        size: entry.content.byteLength,
                        type: "file" as const
                    };
                }
                return null;
            },
            trashLocal: async (p: string): Promise<void> => {
                deletedLocalPaths.push(p);
            },
            write: async (p: string, d: string): Promise<void> => {
                textFiles.set(p, d);
            }
        };

        const mockClient: Partial<WebDavClient> = {
            createDirectory: async (): Promise<void> => undefined,
            ensureRemoteBaseDir: async (): Promise<void> => undefined,
            getRemoteTarget: (): string =>
                "https://cloud.example.com/remote.php/dav/files/alice/VaultB",
            uploadFile: async (
                p: string,
                content: ArrayBuffer,
                mtime: number
            ): Promise<RemoteItem> => {
                uploadedPaths.push(p);
                return makeRemote(p, mtime, content.byteLength, `etag-new-${p}`);
            },
            walkRemote: async (): Promise<RemoteItem[]> => []
        };

        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            mockClient as WebDavClient,
            stateStore,
            {
                appPasswordSecret: "vaultdav-app-password",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                conflictStrategy: "keep_both",
                enableRealtimeSync: false,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "VaultB",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "alice"
            }
        );

        const result: SyncResult = await engine.runSync();

        expect(deletedLocalPaths).toEqual([]);
        expect(result.deletedLocal).toBe(0);
        expect(uploadedPaths).toEqual(["Notes/Important.md"]);
        expect(result.uploaded).toBe(1);
        expect(result.summary.warnings).toBe(1);
        expect(
            result.events.some(
                (evt) =>
                    evt.kind === "warning" &&
                    (evt.message ?? "").includes("Remote WebDAV target changed")
            )
        ).toBe(true);
        expect(stateStore.getRemoteTarget()).toBe(
            "https://cloud.example.com/remote.php/dav/files/alice/VaultB"
        );
        warnSpy.mockRestore();
    });

    it("blocks local file/directory type confusion in deleteLocalItem, rejects leading-slash fsPath escapes, avoids phantom conflict counts, and redacts result.errors", async () => {
        const trashCalls: string[] = [];
        const readBinaryPaths: string[] = [];
        const adapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => true,
            list: async (): Promise<ListedFiles> => ({ files: [], folders: [] }),
            mkdir: async (): Promise<void> => undefined,
            read: async (): Promise<string> => '{"version":1,"records":{}}',
            readBinary: async (p: string): Promise<ArrayBuffer> => {
                readBinaryPaths.push(p);
                return new Uint8Array([1, 2, 3]).buffer;
            },
            stat: async (p: string) => {
                if (p === "ActuallyFolder") {
                    return { ctime: 1000, mtime: 1000, size: 0, type: "folder" as const };
                }
                if (p === "ActuallyFile.md") {
                    return { ctime: 1000, mtime: 1000, size: 12, type: "file" as const };
                }
                return null;
            },
            trashLocal: async (p: string): Promise<void> => {
                trashCalls.push(p);
            },
            write: async (): Promise<void> => undefined
        };

        const mockClient: Partial<WebDavClient> = {
            uploadFile: async (
                p: string,
                content: ArrayBuffer,
                mtime: number
            ): Promise<RemoteItem> => {
                if (p === "SecretErr.md") {
                    throw new Error(
                        "Failed https://alice:supersecret@cloud.example.com/dav Basic YWxpY2U6c2VjcmV0"
                    );
                }
                return makeRemote(p, mtime, content.byteLength, `etag-${p}`);
            }
        };

        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            mockClient as WebDavClient,
            stateStore,
            {
                appPasswordSecret: "vaultdav-app-password",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                conflictStrategy: "keep_both",
                enableRealtimeSync: false,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "Vault",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "alice"
            }
        );

        // 1. File delete on an actual directory must NOT recursively trash it
        await expect(engine.deleteLocalItem("ActuallyFolder", false)).rejects.toThrow(
            /target is a directory/
        );
        // 2. Directory delete on an actual file must NOT delete it
        await expect(engine.deleteLocalItem("ActuallyFile.md", true)).rejects.toThrow(
            /target is a file/
        );
        expect(trashCalls).toEqual([]);

        // 3. Leading-slash / backslash fsPath must NOT escape to raw absolute/backslash paths
        const craftedLocalMap: Map<string, LocalItem> = new Map<string, LocalItem>([
            [
                "etc/passwd",
                {
                    ctime: 1000,
                    fsPath: "/etc/passwd",
                    isDirectory: false,
                    mtime: 1000,
                    path: "etc/passwd",
                    size: 3
                }
            ]
        ]);
        await engine.executeUpload("etc/passwd", craftedLocalMap, 2000);
        expect(readBinaryPaths).toEqual(["etc/passwd"]);

        // 4. executePlan must not count null conflict outcomes and must redact credentials in result.errors
        const errorSpy = vi.spyOn(log, "error").mockImplementation((): void => undefined);
        const plan: SyncPlan = {
            actions: [
                {
                    depth: 1,
                    isDirectory: false,
                    path: "MissingConflict.md",
                    type: "conflict"
                },
                {
                    depth: 1,
                    isDirectory: false,
                    path: "SecretErr.md",
                    type: "upload"
                }
            ],
            timestamp: 2000,
            warnings: []
        };
        const planResult: SyncResult = await engine.executePlan(
            plan,
            [makeLocal("SecretErr.md", 2000, 3, false)],
            []
        );
        expect(planResult.conflictsResolved).toBe(0);
        expect(planResult.summary.conflictsResolved).toBe(0);
        expect(planResult.errors.length).toBe(1);
        expect(planResult.errors[0]).not.toContain("supersecret");
        expect(planResult.errors[0]).not.toContain("YWxpY2U6c2VjcmV0");
        expect(planResult.errors[0]).toContain("https://[REDACTED]@cloud.example.com/dav");
        expect(planResult.errors[0]).toContain("Basic [REDACTED]");
        errorSpy.mockRestore();
    });

    it("protects descendants of file/directory type conflicts, preserves new empty folders replacing deleted files, resets state on case-only remoteBaseDir switch, and skips outer-whitespace local paths", async () => {
        const t0: number = 1728928000000;
        const t1: number = 1728929000000;
        const warnSpy = vi.spyOn(log, "warn").mockImplementation((): void => undefined);

        try {
            // 1. Type conflict must not delete or download/upload children under conflicting ancestor (both directions)
            const localDirVsRemoteFilePlan: SyncPlan = buildSyncPlan(
                [
                    makeLocal("Project", t0, 0, true),
                    makeLocal("Project/note.md", t0, 10, false),
                    makeLocal("Project/sub", t0, 0, true),
                    makeLocal("Project/sub/deep.md", t1, 12, false)
                ],
                [makeRemote("Project", t1, 9, "e-file", false)],
                {
                    Project: makeState("Project", t0, t0, 0, "", true),
                    "Project/note.md": makeState("Project/note.md", t0, t0, 10, "e1", false)
                },
                t1,
                TEST_CONFIG_DIR
            );
            expect(
                localDirVsRemoteFilePlan.actions.every(
                    (a: SyncAction): boolean => a.type === "noop"
                )
            ).toBe(true);
            expect(localDirVsRemoteFilePlan.warnings.length).toBe(1);

            const localFileVsRemoteDirPlan: SyncPlan = buildSyncPlan(
                [makeLocal("Project", t1, 9, false)],
                [
                    makeRemote("Project", t0, 0, "", true),
                    makeRemote("Project/note.md", t0, 10, "e1", false),
                    makeRemote("Project/new.md", t1, 14, "e2", false)
                ],
                {
                    Project: makeState("Project", t0, t0, 0, "", true),
                    "Project/note.md": makeState("Project/note.md", t0, t0, 10, "e1", false)
                },
                t1,
                TEST_CONFIG_DIR
            );
            expect(
                localFileVsRemoteDirPlan.actions.every(
                    (a: SyncAction): boolean => a.type === "noop"
                )
            ).toBe(true);

            // 2. Empty folder replacing a previously synced deleted file must be created on the other side, not deleted
            const localFolderReplacesFile: SyncPlan = buildSyncPlan(
                [makeLocal("Notes/foo", t1, 0, true)],
                [],
                {
                    "Notes/foo": makeState("Notes/foo", t0, t0, 42, "e1", false)
                },
                t1,
                TEST_CONFIG_DIR
            );
            expect(localFolderReplacesFile.actions).toEqual([
                { depth: 2, isDirectory: true, path: "Notes/foo", type: "create_remote_dir" },
                { depth: 1, isDirectory: true, path: "Notes", type: "create_local_dir" },
                { depth: 1, isDirectory: true, path: "Notes", type: "create_remote_dir" }
            ]);

            const remoteFolderReplacesFile: SyncPlan = buildSyncPlan(
                [],
                [makeRemote("Notes/bar", t1, 0, "", true)],
                {
                    "Notes/bar": makeState("Notes/bar", t0, t0, 42, "e1", false)
                },
                t1,
                TEST_CONFIG_DIR
            );
            expect(remoteFolderReplacesFile.actions).toEqual([
                { depth: 2, isDirectory: true, path: "Notes/bar", type: "create_local_dir" },
                { depth: 1, isDirectory: true, path: "Notes", type: "create_local_dir" },
                { depth: 1, isDirectory: true, path: "Notes", type: "create_remote_dir" }
            ]);

            // 3. Case-only remoteBaseDir switch (/Vault -> /vault) resets state instead of deleting local files
            const deletedLocal: string[] = [];
            const uploadedRemote: string[] = [];
            const stateJson: string = JSON.stringify({
                records: {
                    "Notes/Important.md": makeState(
                        "Notes/Important.md",
                        t0,
                        t0,
                        5,
                        "e1",
                        false
                    )
                },
                remoteTarget: "https://cloud.example.com/remote.php/dav/files/alice/Vault",
                version: 1
            });
            const caseSwitchAdapter: Partial<DataAdapter> = {
                exists: async (p: string): Promise<boolean> =>
                    p === TEST_STATE_PATH || p === "Notes/Important.md",
                list: async (dir: string): Promise<ListedFiles> =>
                    dir === ""
                        ? { files: [], folders: ["Notes"] }
                        : { files: ["Notes/Important.md"], folders: [] },
                mkdir: async (): Promise<void> => undefined,
                read: async (): Promise<string> => stateJson,
                readBinary: async (): Promise<ArrayBuffer> =>
                    new TextEncoder().encode("hello").buffer,
                stat: async (p: string): Promise<Stat | null> => {
                    if (p === TEST_STATE_PATH) {
                        return {
                            ctime: t0,
                            mtime: t0,
                            size: stateJson.length,
                            type: "file"
                        };
                    }
                    return p === "Notes/Important.md"
                        ? { ctime: t0, mtime: t0, size: 5, type: "file" }
                        : { ctime: t0, mtime: t0, size: 0, type: "folder" };
                },
                trashLocal: async (p: string): Promise<void> => {
                    deletedLocal.push(p);
                },
                write: async (): Promise<void> => undefined
            };
            const caseSwitchStore: SyncStateStore = new SyncStateStore(
                caseSwitchAdapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const caseSwitchClient: Partial<WebDavClient> = {
                createDirectory: async (): Promise<void> => undefined,
                ensureRemoteBaseDir: async (): Promise<void> => undefined,
                getRemoteTarget: (): string =>
                    "https://cloud.example.com/remote.php/dav/files/alice/vault",
                uploadFile: async (p: string): Promise<RemoteItem> => {
                    uploadedRemote.push(p);
                    return makeRemote(p, t0, 5, "e-new", false);
                },
                walkRemote: async (): Promise<RemoteItem[]> => []
            };
            const caseSwitchEngine: SyncEngine = new SyncEngine(
                {
                    adapter: caseSwitchAdapter as DataAdapter,
                    configDir: TEST_CONFIG_DIR
                } as Vault,
                caseSwitchClient as WebDavClient,
                caseSwitchStore,
                {
                    appPasswordSecret: "vaultdav-app-password",
                    chunkSizeMB: 10,
                    chunkingThresholdMB: 90,
                    conflictStrategy: "keep_both",
                    enableRealtimeSync: false,
                    ignorePatterns: "",
                    massDeleteFileThreshold: 50,
                    massDeletePercentThreshold: 10,
                    maxFileSizeMB: 0,
                    pauseAutoSyncOnLowBattery: false,
                    realtimeDebounceSeconds: 5,
                    remoteBaseDir: "vault",
                    resumeSyncCooldownSeconds: 60,
                    serverTarget: "nextcloud",
                    startupSyncDelaySeconds: 5,
                    syncConfigAppearance: false,
                    syncConfigCoreSettings: false,
                    syncConfigPluginList: false,
                    syncDirection: "bidirectional",
                    syncInterval: 0,
                    syncLogRetentionDays: 30,
                    syncOnReconnect: false,
                    syncOnResume: false,
                    syncOnStartup: false,
                    syncOnlyOnWifi: false,
                    url: "https://cloud.example.com",
                    username: "alice"
                }
            );
            const caseSwitchResult: SyncResult = await caseSwitchEngine.runSync();
            expect(deletedLocal).toEqual([]);
            expect(uploadedRemote).toEqual(["Notes/Important.md"]);
            expect(caseSwitchResult.summary.warnings).toBeGreaterThanOrEqual(1);

            // 4. walkLocal skips leading/trailing whitespace local paths with warnings instead of aliasing to ENOENT
            const wsWarnings: SyncLogEvent[] = [];
            const wsAdapter: Partial<DataAdapter> = {
                list: async (dir: string): Promise<ListedFiles> =>
                    dir === ""
                        ? {
                              files: ["Notes/ok.md", " trailing.md", "end.md "],
                              folders: ["Drafts "]
                          }
                        : { files: [], folders: [] },
                stat: async (p: string): Promise<Stat | null> =>
                    p === "Notes/ok.md"
                        ? { ctime: t0, mtime: t0, size: 3, type: "file" }
                        : null
            };
            const wsEngine: SyncEngine = new SyncEngine(
                {
                    adapter: wsAdapter as DataAdapter,
                    configDir: TEST_CONFIG_DIR
                } as Vault,
                {} as WebDavClient,
                caseSwitchStore,
                {
                    appPasswordSecret: "vaultdav-app-password",
                    chunkSizeMB: 10,
                    chunkingThresholdMB: 90,
                    conflictStrategy: "keep_both",
                    enableRealtimeSync: false,
                    ignorePatterns: "",
                    massDeleteFileThreshold: 50,
                    massDeletePercentThreshold: 10,
                    maxFileSizeMB: 0,
                    pauseAutoSyncOnLowBattery: false,
                    realtimeDebounceSeconds: 5,
                    remoteBaseDir: "Vault",
                    resumeSyncCooldownSeconds: 60,
                    serverTarget: "nextcloud",
                    startupSyncDelaySeconds: 5,
                    syncConfigAppearance: false,
                    syncConfigCoreSettings: false,
                    syncConfigPluginList: false,
                    syncDirection: "bidirectional",
                    syncInterval: 0,
                    syncLogRetentionDays: 30,
                    syncOnReconnect: false,
                    syncOnResume: false,
                    syncOnStartup: false,
                    syncOnlyOnWifi: false,
                    url: "https://cloud.example.com",
                    username: "alice"
                }
            );
            const walkedWs: LocalItem[] = await wsEngine.walkLocal(wsWarnings);
            expect(walkedWs.map((item: LocalItem) => item.path)).toEqual(["Notes/ok.md"]);
            expect(wsWarnings.length).toBe(3);
            expect(wsWarnings.every((w: SyncLogEvent) => w.kind === "warning")).toBe(
                true
            );
        } finally {
            warnSpy.mockRestore();
        }
    });

    it("resolves same-second same-size concurrent edits without silent divergence, persists actual GET ETag/mtime, refreshes pre-read upload mtime, and checkpoints state during large transfer batches", async () => {
        const t0: number = 1728928000000;
        const t1: number = 1728929000000;
        const t2: number = 1728930000000;

        // 1. Same-second, same-size differing concurrent edits must create a conflict copy (not silent noop)
        const writtenFiles: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>([
            ["note.md", new TextEncoder().encode("2026-10-09").buffer]
        ]);
        const uploadedFiles: Map<string, { content: ArrayBuffer; mtime: number }> = new Map();
        const adapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => false,
            mkdir: async (): Promise<void> => undefined,
            readBinary: async (p: string): Promise<ArrayBuffer> => {
                const buf: ArrayBuffer | undefined = writtenFiles.get(p);
                if (buf === undefined) {
                    throw new Error(`Missing file: ${p}`);
                }
                return buf;
            },
            stat: async (p: string): Promise<Stat | null> => {
                if (p === "fresh-upload.md") {
                    return { ctime: t0, mtime: t2, size: 7, type: "file" };
                }
                const buf: ArrayBuffer | undefined = writtenFiles.get(p);
                return buf !== undefined
                    ? { ctime: t1, mtime: t1, size: buf.byteLength, type: "file" }
                    : null;
            },
            write: async (): Promise<void> => undefined,
            writeBinary: async (p: string, data: ArrayBuffer): Promise<void> => {
                writtenFiles.set(p, data);
            }
        };
        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        stateStore.upsertRecord(makeState("note.md", t0, t0, 10, "etag-1", false));

        const mockClient: Partial<WebDavClient> = {
            downloadFileWithMetadata: async (p: string) => {
                if (p === "note.md") {
                    return {
                        content: new TextEncoder().encode("2026-10-02").buffer,
                        etag: "etag-2",
                        mtime: t1
                    };
                }
                return {
                    content: new TextEncoder().encode("newer-remote").buffer,
                    etag: "etag-live-get",
                    mtime: t2
                };
            },
            uploadFile: async (
                p: string,
                content: ArrayBuffer,
                localMtime: number
            ): Promise<RemoteItem> => {
                uploadedFiles.set(p, { content, mtime: localMtime });
                return makeRemote(p, localMtime, content.byteLength, `etag-${p}`, false);
            }
        };

        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            mockClient as WebDavClient,
            stateStore,
            {
                appPasswordSecret: "vaultdav-app-password",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                conflictStrategy: "keep_both",
                enableRealtimeSync: false,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "Vault",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "alice"
            }
        );

        const concurrentLocal: LocalItem[] = [makeLocal("note.md", t1, 10, false)];
        const concurrentRemote: RemoteItem[] = [
            makeRemote("note.md", t1, 10, "etag-2", false)
        ];
        const concurrentPlan: SyncPlan = buildSyncPlan(
            concurrentLocal,
            concurrentRemote,
            stateStore.getAll(),
            t1,
            TEST_CONFIG_DIR
        );
        expect(concurrentPlan.actions[0]?.type).toBe("conflict");
        const conflictRes: SyncResult = await engine.executePlan(
            concurrentPlan,
            concurrentLocal,
            concurrentRemote
        );
        expect(conflictRes.summary.conflictsKeepBoth).toBe(1);
        expect(new TextDecoder().decode(writtenFiles.get("note.md"))).toBe("2026-10-02");
        expect(
            Array.from(uploadedFiles.keys()).some((k: string) =>
                k.startsWith("note.conflict-")
            )
        ).toBe(true);

        // 2. executeDownload persists actual GET ETag and Last-Modified instead of stale PROPFIND values
        await engine.executeDownload(
            "changed-mid-sync.md",
            new Map<string, RemoteItem>([
                [
                    "changed-mid-sync.md",
                    makeRemote("changed-mid-sync.md", t0, 5, "etag-stale-propfind", false)
                ]
            ]),
            t2
        );
        const downloadedRecord: SyncStateRecord | undefined = stateStore.getRecord(
            "changed-mid-sync.md"
        );
        expect(downloadedRecord?.etag).toBe("etag-live-get");
        expect(downloadedRecord?.remoteMtime).toBe(t2);

        // 3. executeUpload refreshes local mtime via pre-read stat() before uploading
        writtenFiles.set("fresh-upload.md", new TextEncoder().encode("updated").buffer);
        await engine.executeUpload(
            "fresh-upload.md",
            new Map<string, LocalItem>([
                ["fresh-upload.md", makeLocal("fresh-upload.md", t0, 4, false)]
            ]),
            t2
        );
        expect(uploadedFiles.get("fresh-upload.md")?.mtime).toBe(t2);
        expect(stateStore.getRecord("fresh-upload.md")?.localMtime).toBe(t2);

        // 4. executePlan checkpoints stateStore.save() during batches exceeding 25 transfers
        const saveSpy = vi.spyOn(stateStore, "save");
        const bulkLocal: LocalItem[] = [];
        for (let i: number = 0; i < 30; i += 1) {
            const p: string = `bulk/file-${i}.md`;
            writtenFiles.set(p, new TextEncoder().encode(`body-${i}`).buffer);
            bulkLocal.push(makeLocal(p, t1, 6, false));
        }
        const bulkPlan: SyncPlan = {
            actions: bulkLocal.map((item: LocalItem) => ({
                depth: 2,
                isDirectory: false,
                path: item.path,
                type: "upload" as const
            })),
            timestamp: t2,
            warnings: []
        };
        const bulkRes: SyncResult = await engine.executePlan(bulkPlan, bulkLocal, []);
        expect(bulkRes.uploaded).toBe(30);
        expect(saveSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    });

    it("builds an O(N*depth) createDirectoryPruner enforcing exact-case lookup, boundary isolation, empty dir pruning, and mixed-case rejection", () => {
        const t0: number = 1728928000456;
        const records: Record<string, SyncStateRecord> = {
            EmptyDir: makeState("EmptyDir", t0, t0, 0, 'W/"empty-etag"', true),
            NoEtagDir: makeState("NoEtagDir", t0, t0, 0, "", true),
            Notes: makeState("Notes", t0, t0, 0, '"notes-etag"', true),
            "Notes/Sub": makeState("Notes/Sub", t0, t0, 0, '"sub-etag"', true),
            "Notes/Sub/A.md": makeState("Notes/Sub/A.md", t0, t0, 42, '"a-etag"', false),
            NotesArchive: makeState("NotesArchive", t0, t0, 0, '"archive-etag"', true),
            "NotesArchive/B.md": makeState(
                "NotesArchive/B.md",
                t0,
                t0,
                18,
                '"b-etag"',
                false
            ),
            "custom-cfg/app.json": makeState(
                "custom-cfg/app.json",
                t0,
                t0,
                10,
                '"cfg-etag"',
                false
            )
        };

        const pruner = createDirectoryPruner(records, "custom-cfg");

        // Exact-case matching directory returns only strict "/" descendants, never sibling prefix NotesArchive
        const notesDescendants: RemoteItem[] | null = pruner(
            makeRemote("Notes", t0, 0, "notes-etag", true)
        );
        expect(notesDescendants).toEqual([
            {
                etag: "sub-etag",
                href: "",
                isDirectory: true,
                mtime: 1728928000000,
                path: "Notes/Sub",
                size: 0
            },
            {
                etag: "a-etag",
                href: "",
                isDirectory: false,
                mtime: 1728928000000,
                path: "Notes/Sub/A.md",
                size: 42
            }
        ]);

        // Unchanged empty directory returns [] (prunable)
        expect(pruner(makeRemote("EmptyDir", t0, 0, "empty-etag", true))).toEqual([]);

        // Mismatched ETag, empty remote/state ETag, wrong case, non-directory, non-normalized path, or excluded path return null
        expect(pruner(makeRemote("Notes", t0, 0, "different-etag", true))).toBeNull();
        expect(pruner(makeRemote("Notes", t0, 0, "", true))).toBeNull();
        expect(pruner(makeRemote("NoEtagDir", t0, 0, "some-etag", true))).toBeNull();
        expect(pruner(makeRemote("notes", t0, 0, "notes-etag", true))).toBeNull();
        expect(pruner(makeRemote("Notes", t0, 0, "notes-etag", false))).toBeNull();
        expect(
            pruner({
                etag: "notes-etag",
                href: "",
                isDirectory: true,
                mtime: t0,
                path: "//Notes/",
                size: 0
            })
        ).toBeNull();
        expect(
            pruner(makeRemote("custom-cfg", t0, 0, "cfg-etag", true))
        ).toBeNull();

        // Mixed-case prefix or record.path key mismatch disables pruning for the affected subtree and its ancestors
        const mixedCasePruner = createDirectoryPruner({
            Parent: makeState("Parent", t0, t0, 0, "p-etag", true),
            "Parent/Mixed": makeState("Parent/Mixed", t0, t0, 0, "m-etag", true),
            "Parent/mixed/Child.md": makeState(
                "Parent/mixed/Child.md",
                t0,
                t0,
                5,
                "c-etag",
                false
            ),
            Clean: makeState("Clean", t0, t0, 0, "clean-etag", true),
            "Clean/Ok.md": makeState("Clean/Ok.md", t0, t0, 5, "ok-etag", false),
            MismatchKey: makeState("MismatchKey", t0, t0, 0, "mk-etag", true),
            "MismatchKey/File.md": {
                ...makeState("mismatchkey/File.md", t0, t0, 5, "f-etag", false)
            }
        });
        expect(
            mixedCasePruner(makeRemote("Parent", t0, 0, "p-etag", true))
        ).toBeNull();
        expect(
            mixedCasePruner(makeRemote("Parent/Mixed", t0, 0, "m-etag", true))
        ).toBeNull();
        expect(
            mixedCasePruner(makeRemote("MismatchKey", t0, 0, "mk-etag", true))
        ).toBeNull();
        expect(
            mixedCasePruner(makeRemote("Clean", t0, 0, "clean-etag", true))?.map(
                (item: RemoteItem) => item.path
            )
        ).toEqual(["Clean/Ok.md"]);
    });

    it("activates pruning after clean full walk or v1 upgrade, propagates local changes under pruned subtrees, and refreshes tainted ETags", async () => {
        const t0: number = 1728928000000;
        const t1: number = 1728929000000;
        const t2: number = 1728930000000;
        const remoteTarget: string =
            "https://cloud.example.com/remote.php/dav/files/alice/Vault";

        const textFiles: Map<string, string> = new Map<string, string>();
        const localFiles: Map<string, { content: ArrayBuffer; mtime: number }> =
            new Map<string, { content: ArrayBuffer; mtime: number }>([
                [
                    "Existing/Keep.md",
                    { content: new TextEncoder().encode("keep").buffer, mtime: t0 }
                ]
            ]);
        const localDirs: Set<string> = new Set<string>(["Existing"]);

        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                textFiles.has(p) || localFiles.has(p) || localDirs.has(p),
            list: async (dir: string): Promise<ListedFiles> => {
                const prefix: string = dir === "" ? "" : `${dir}/`;
                const files: string[] = [];
                const folders: string[] = [];
                for (const folder of localDirs) {
                    if (
                        folder.startsWith(prefix) &&
                        !folder.slice(prefix.length).includes("/")
                    ) {
                        folders.push(folder);
                    }
                }
                for (const file of localFiles.keys()) {
                    if (
                        file.startsWith(prefix) &&
                        !file.slice(prefix.length).includes("/")
                    ) {
                        files.push(file);
                    }
                }
                return { files, folders };
            },
            mkdir: async (p: string): Promise<void> => {
                localDirs.add(p);
            },
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "",
            readBinary: async (p: string): Promise<ArrayBuffer> => {
                const entry = localFiles.get(p);
                if (entry === undefined) {
                    throw new Error(`Missing local file: ${p}`);
                }
                return entry.content;
            },
            stat: async (p: string): Promise<Stat | null> => {
                const file = localFiles.get(p);
                if (file !== undefined) {
                    return {
                        ctime: file.mtime,
                        mtime: file.mtime,
                        size: file.content.byteLength,
                        type: "file"
                    };
                }
                if (localDirs.has(p)) {
                    return { ctime: t0, mtime: t0, size: 0, type: "folder" };
                }
                return null;
            },
            trashLocal: async (p: string): Promise<void> => {
                localFiles.delete(p);
                localDirs.delete(p);
            },
            write: async (p: string, data: string): Promise<void> => {
                textFiles.set(p, data);
            },
            writeBinary: async (
                p: string,
                data: ArrayBuffer,
                opts?: { mtime?: number }
            ): Promise<void> => {
                localFiles.set(p, { content: data, mtime: opts?.mtime ?? t0 });
            }
        };

        const remoteTree: Map<string, RemoteItem> = new Map<string, RemoteItem>([
            ["Existing", makeRemote("Existing", t0, 0, "etag-existing-v1", true)],
            [
                "Existing/Keep.md",
                makeRemote("Existing/Keep.md", t0, 4, "etag-keep-v1", false)
            ],
            ["RemoteOnly", makeRemote("RemoteOnly", t0, 0, "etag-remote-dir-v1", true)],
            [
                "RemoteOnly/Doc.md",
                makeRemote("RemoteOnly/Doc.md", t0, 3, "etag-doc-v1", false)
            ]
        ]);
        const remoteContent: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>([
            ["Existing/Keep.md", new TextEncoder().encode("keep").buffer],
            ["RemoteOnly/Doc.md", new TextEncoder().encode("doc").buffer]
        ]);

        const walkCalls: Array<{
            prunedDirs: string[];
            usedOptions: boolean;
        }> = [];
        const mockClient: Partial<WebDavClient> = {
            createDirectory: async (p: string): Promise<void> => {
                remoteTree.set(p, makeRemote(p, t1, 0, `etag-dir-${p}`, true));
            },
            deleteItem: async (p: string): Promise<void> => {
                remoteTree.delete(p);
                remoteContent.delete(p);
                const parent: string = util.getParentPath(p);
                if (parent !== "" && remoteTree.has(parent)) {
                    const prev = remoteTree.get(parent);
                    if (prev !== undefined) {
                        remoteTree.set(parent, {
                            ...prev,
                            etag: `${prev.etag}-del`
                        });
                    }
                }
            },
            downloadFileWithMetadata: async (p: string) => {
                const item = remoteTree.get(p);
                return {
                    content: remoteContent.get(p) ?? new ArrayBuffer(0),
                    etag: item?.etag ?? "",
                    mtime: item?.mtime ?? t0
                };
            },
            ensureRemoteBaseDir: async (): Promise<void> => undefined,
            getRemoteTarget: (): string => remoteTarget,
            uploadFile: async (
                p: string,
                content: ArrayBuffer,
                mtime: number
            ): Promise<RemoteItem> => {
                const uploaded: RemoteItem = makeRemote(
                    p,
                    mtime,
                    content.byteLength,
                    `etag-up-${mtime}`,
                    false
                );
                remoteTree.set(p, uploaded);
                remoteContent.set(p, content);
                const parent: string = util.getParentPath(p);
                if (parent !== "" && remoteTree.has(parent)) {
                    const prev = remoteTree.get(parent);
                    if (prev !== undefined) {
                        remoteTree.set(parent, {
                            ...prev,
                            etag: `etag-dir-updated-${mtime}`
                        });
                    }
                }
                return uploaded;
            },
            walkRemote: async (
                options?: RemoteWalkOptions
            ): Promise<RemoteItem[]> => {
                const prunedDirs: string[] = [];
                const result: RemoteItem[] = [];
                const prunedPrefixes: string[] = [];
                for (const item of remoteTree.values()) {
                    if (
                        prunedPrefixes.some((prefix: string) =>
                            item.path.startsWith(prefix)
                        )
                    ) {
                        continue;
                    }
                    result.push(item);
                    if (item.isDirectory && options?.canPruneDirectory !== undefined) {
                        const cached = options.canPruneDirectory(item);
                        if (cached !== null) {
                            prunedDirs.push(item.path);
                            prunedPrefixes.push(`${item.path}/`);
                            result.push(...cached);
                        }
                    }
                }
                walkCalls.push({
                    prunedDirs,
                    usedOptions: options?.canPruneDirectory !== undefined
                });
                return result;
            }
        };

        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            mockClient as WebDavClient,
            stateStore,
            {
                appPasswordSecret: "vaultdav-app-password",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                conflictStrategy: "keep_both",
                enableRealtimeSync: false,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "Vault",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "alice"
            }
        );

        // Sync 1: fresh state -> full walk, commits untainted ETags for both Existing (noop) and RemoteOnly (create_local_dir + download), sets counter to 0
        const sync1: SyncResult = await engine.runSync();
        expect(sync1.errors).toEqual([]);
        expect(walkCalls[0]).toEqual({ prunedDirs: [], usedOptions: false });
        expect(stateStore.getSyncsSinceFullWalk()).toBe(0);
        expect(stateStore.getRecord("Existing")?.etag).toBe("etag-existing-v1");
        expect(stateStore.getRecord("RemoteOnly")?.etag).toBe("etag-remote-dir-v1");

        // Sync 2: unchanged remote -> prunes both Existing and RemoteOnly, counter increments to 1
        const sync2: SyncResult = await engine.runSync();
        expect(sync2.errors).toEqual([]);
        expect(walkCalls[1]).toEqual({
            prunedDirs: ["Existing", "RemoteOnly"],
            usedOptions: true
        });
        expect(stateStore.getSyncsSinceFullWalk()).toBe(1);

        // Sync 3: local edit, local addition, and local deletion inside pruned subtrees still sync and taint ancestor directory ETags to ""
        localFiles.set("Existing/Keep.md", {
            content: new TextEncoder().encode("keep-edited").buffer,
            mtime: t1
        });
        localFiles.set("Existing/Added.md", {
            content: new TextEncoder().encode("added").buffer,
            mtime: t1
        });
        localFiles.delete("RemoteOnly/Doc.md");

        const sync3: SyncResult = await engine.runSync();
        expect(sync3.errors).toEqual([]);
        expect(sync3.uploaded).toBe(2);
        expect(sync3.deletedRemote).toBe(1);
        expect(walkCalls[2]).toEqual({
            prunedDirs: ["Existing", "RemoteOnly"],
            usedOptions: true
        });
        expect(stateStore.getRecord("Existing")?.etag).toBe("");
        expect(stateStore.getRecord("RemoteOnly")?.etag).toBe("");
        expect(remoteTree.has("Existing/Added.md")).toBe(true);
        expect(remoteTree.has("RemoteOnly/Doc.md")).toBe(false);

        // Sync 4: tainted directories cannot be pruned so their refreshed remote ETags are discovered and committed
        const sync4: SyncResult = await engine.runSync();
        expect(sync4.errors).toEqual([]);
        expect(walkCalls[3]).toEqual({ prunedDirs: [], usedOptions: true });
        expect(stateStore.getRecord("Existing")?.etag).toBe(
            `etag-dir-updated-${t1}`
        );
        expect(stateStore.getRecord("RemoteOnly")?.etag).toBe(
            "etag-remote-dir-v1-del"
        );

        // Upgrade from legacy v1 state without syncsSinceFullWalk runs one clean full walk before pruning activates
        const persistedWithoutCounter: Record<string, unknown> = JSON.parse(
            textFiles.get(TEST_STATE_PATH) ?? "{}"
        ) as Record<string, unknown>;
        delete persistedWithoutCounter.syncsSinceFullWalk;
        textFiles.set(TEST_STATE_PATH, JSON.stringify(persistedWithoutCounter));

        const syncUpgrade: SyncResult = await engine.runSync();
        expect(syncUpgrade.errors).toEqual([]);
        expect(walkCalls[4]).toEqual({ prunedDirs: [], usedOptions: false });
        expect(stateStore.getSyncsSinceFullWalk()).toBe(0);

        const syncAfterUpgrade: SyncResult = await engine.runSync();
        expect(syncAfterUpgrade.errors).toEqual([]);
        expect(walkCalls[5]).toEqual({
            prunedDirs: ["Existing", "RemoteOnly"],
            usedOptions: true
        });
        expect(stateStore.getSyncsSinceFullWalk()).toBe(1);

        // If server stops returning a directory ETag on a clean walk, stale cached ETag is cleared to ""
        remoteTree.set("Existing", makeRemote("Existing", t2, 0, "", true));
        const syncCleared: SyncResult = await engine.runSync();
        expect(syncCleared.errors).toEqual([]);
        expect(stateStore.getRecord("Existing")?.etag).toBe("");
    });

    it("taints directories on partial-sync errors, type conflicts, case mismatches, and concurrent GET edits; keeps full-walk counter unset on failed full walks", async () => {
        const warnSpy = vi.spyOn(log, "warn").mockImplementation((): void => undefined);
        const errorSpy = vi.spyOn(log, "error").mockImplementation((): void => undefined);
        try {
            const t0: number = 1728928000000;
            const t1: number = 1728929000000;
            const remoteTarget: string =
                "https://cloud.example.com/remote.php/dav/files/alice/Vault";
            const textFiles: Map<string, string> = new Map<string, string>();
            const localFiles: Map<string, { content: ArrayBuffer; mtime: number }> =
                new Map<string, { content: ArrayBuffer; mtime: number }>([
                    [
                        "UploadFail/New.md",
                        { content: new TextEncoder().encode("up").buffer, mtime: t1 }
                    ],
                    [
                        "DelFail/GoneRemote.md",
                        { content: new TextEncoder().encode("old").buffer, mtime: t0 }
                    ],
                    [
                        "case-dir/Note.md",
                        { content: new TextEncoder().encode("case").buffer, mtime: t0 }
                    ],
                    [
                        "Healthy/Ok.md",
                        { content: new TextEncoder().encode("ok").buffer, mtime: t0 }
                    ]
                ]);
            const localDirs: Set<string> = new Set<string>([
                "DownloadFail",
                "UploadFail",
                "DelFail",
                "TypeDir",
                "TypeDir/Conflict",
                "case-dir",
                "MidEdit",
                "Healthy"
            ]);

            const adapter: Partial<DataAdapter> = {
                exists: async (p: string): Promise<boolean> =>
                    textFiles.has(p) || localFiles.has(p) || localDirs.has(p),
                list: async (dir: string): Promise<ListedFiles> => {
                    const prefix: string = dir === "" ? "" : `${dir}/`;
                    const files: string[] = [];
                    const folders: string[] = [];
                    for (const folder of localDirs) {
                        if (
                            folder.startsWith(prefix) &&
                            !folder.slice(prefix.length).includes("/")
                        ) {
                            folders.push(folder);
                        }
                    }
                    for (const file of localFiles.keys()) {
                        if (
                            file.startsWith(prefix) &&
                            !file.slice(prefix.length).includes("/")
                        ) {
                            files.push(file);
                        }
                    }
                    return { files, folders };
                },
                mkdir: async (p: string): Promise<void> => {
                    localDirs.add(p);
                },
                read: async (p: string): Promise<string> => textFiles.get(p) ?? "",
                readBinary: async (p: string): Promise<ArrayBuffer> =>
                    localFiles.get(p)?.content ?? new ArrayBuffer(0),
                stat: async (p: string): Promise<Stat | null> => {
                    const f = localFiles.get(p);
                    if (f !== undefined) {
                        return {
                            ctime: f.mtime,
                            mtime: f.mtime,
                            size: f.content.byteLength,
                            type: "file"
                        };
                    }
                    if (localDirs.has(p)) {
                        return { ctime: t0, mtime: t0, size: 0, type: "folder" };
                    }
                    return null;
                },
                trashLocal: async (p: string): Promise<void> => {
                    if (p === "DelFail/GoneRemote.md") {
                        throw new Error("EACCES: locked local file");
                    }
                    localFiles.delete(p);
                    localDirs.delete(p);
                },
                write: async (p: string, data: string): Promise<void> => {
                    textFiles.set(p, data);
                },
                writeBinary: async (
                    p: string,
                    data: ArrayBuffer,
                    opts?: { mtime?: number }
                ): Promise<void> => {
                    localFiles.set(p, { content: data, mtime: opts?.mtime ?? t0 });
                }
            };

            const stateStore: SyncStateStore = new SyncStateStore(
                adapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            stateStore.setRemoteTarget(remoteTarget);
            stateStore.upsertRecord(
                makeState("DownloadFail", t0, t0, 0, "stale-dl-etag", true)
            );
            stateStore.upsertRecord(
                makeState("UploadFail", t0, t0, 0, "stale-up-etag", true)
            );
            stateStore.upsertRecord(
                makeState("DelFail", t0, t0, 0, "stale-del-etag", true)
            );
            stateStore.upsertRecord(
                makeState("DelFail/GoneRemote.md", t0, t0, 3, "etag-gone", false)
            );
            stateStore.upsertRecord(
                makeState("TypeDir", t0, t0, 0, "stale-type-etag", true)
            );
            stateStore.upsertRecord(
                makeState("TypeDir/Conflict", t0, t0, 4, "etag-conflict-file", false)
            );
            await stateStore.save();

            const remoteItems: RemoteItem[] = [
                makeRemote("DownloadFail", t0, 0, "etag-dl-dir", true),
                makeRemote("DownloadFail/Broken.md", t1, 5, "etag-broken", false),
                makeRemote("UploadFail", t0, 0, "etag-up-dir", true),
                makeRemote("DelFail", t0, 0, "etag-del-dir", true),
                makeRemote("TypeDir", t0, 0, "etag-type-dir", true),
                makeRemote("TypeDir/Conflict", t0, 4, "etag-conflict-file", false),
                makeRemote("Case-Dir", t0, 0, "etag-case-dir", true),
                makeRemote("Case-Dir/Note.md", t0, 4, "etag-case-note", false),
                makeRemote("MidEdit", t0, 0, "etag-mid-dir", true),
                makeRemote("MidEdit/Live.md", t0, 4, "etag-propfind-v1", false),
                makeRemote("Healthy", t0, 0, "etag-healthy-dir", true),
                makeRemote("Healthy/Ok.md", t0, 2, "etag-ok", false)
            ];

            const mockClient: Partial<WebDavClient> = {
                downloadFileWithMetadata: async (p: string) => {
                    if (p === "DownloadFail/Broken.md") {
                        throw new Error("HTTP 500 download failed");
                    }
                    if (p === "MidEdit/Live.md") {
                        return {
                            content: new TextEncoder().encode("live-v2").buffer,
                            etag: "etag-get-v2-changed",
                            mtime: t1
                        };
                    }
                    return {
                        content: new ArrayBuffer(0),
                        etag: "",
                        mtime: t0
                    };
                },
                ensureRemoteBaseDir: async (): Promise<void> => undefined,
                getRemoteTarget: (): string => remoteTarget,
                uploadFile: async (p: string): Promise<RemoteItem> => {
                    if (p === "UploadFail/New.md") {
                        throw new Error("HTTP 507 storage full");
                    }
                    return makeRemote(p, t1, 0, "etag-up", false);
                },
                walkRemote: async (): Promise<RemoteItem[]> => remoteItems
            };

            const engine: SyncEngine = new SyncEngine(
                { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
                mockClient as WebDavClient,
                stateStore,
                {
                    appPasswordSecret: "vaultdav-app-password",
                    chunkSizeMB: 10,
                    chunkingThresholdMB: 90,
                    conflictStrategy: "keep_both",
                    enableRealtimeSync: false,
                    ignorePatterns: "",
                    massDeleteFileThreshold: 50,
                    massDeletePercentThreshold: 10,
                    maxFileSizeMB: 0,
                    pauseAutoSyncOnLowBattery: false,
                    realtimeDebounceSeconds: 5,
                    remoteBaseDir: "Vault",
                    resumeSyncCooldownSeconds: 60,
                    serverTarget: "nextcloud",
                    startupSyncDelaySeconds: 5,
                    syncConfigAppearance: false,
                    syncConfigCoreSettings: false,
                    syncConfigPluginList: false,
                    syncDirection: "bidirectional",
                    syncInterval: 0,
                    syncLogRetentionDays: 30,
                    syncOnReconnect: false,
                    syncOnResume: false,
                    syncOnStartup: false,
                    syncOnlyOnWifi: false,
                    url: "https://cloud.example.com",
                    username: "alice"
                }
            );

            const result: SyncResult = await engine.runSync();
            expect(result.errors.length).toBe(3);

            // Failed full walk must NOT set syncsSinceFullWalk = 0
            expect(stateStore.getSyncsSinceFullWalk()).toBeUndefined();

            // Errored, type-conflicted, case-mismatched, and mid-sync-edited directories must have empty ETag
            expect(stateStore.getRecord("DownloadFail")?.etag).toBe("");
            expect(stateStore.getRecord("UploadFail")?.etag).toBe("");
            expect(stateStore.getRecord("DelFail")?.etag).toBe("");
            expect(stateStore.getRecord("TypeDir")?.etag).toBe("");
            expect(stateStore.getRecord("case-dir")?.etag).toBe("");
            expect(stateStore.getRecord("MidEdit")?.etag).toBe("");

            // Unrelated clean directory still commits its verified ETag
            expect(stateStore.getRecord("Healthy")?.etag).toBe("etag-healthy-dir");
        } finally {
            warnSpy.mockRestore();
            errorSpy.mockRestore();
        }
    });

    it("enforces periodic full-walk cadence, root empty-ETag fallback counter reset, target-switch reset, and unmutated state on discovery failures", async () => {
        const warnSpy = vi.spyOn(log, "warn").mockImplementation((): void => undefined);
        const errorSpy = vi.spyOn(log, "error").mockImplementation((): void => undefined);
        try {
            const t0: number = 1728928000000;
            let activeTarget: string =
                "https://cloud.example.com/remote.php/dav/files/alice/VaultA";
            let failWalkRemote: boolean = false;
            let failWalkLocal: boolean = false;
            let triggerFallback: boolean = false;

            const textFiles: Map<string, string> = new Map<string, string>();
            const adapter: Partial<DataAdapter> = {
                exists: async (p: string): Promise<boolean> => textFiles.has(p),
                list: async (): Promise<ListedFiles> => {
                    if (failWalkLocal) {
                        throw new Error("EACCES: local walk failed");
                    }
                    return { files: [], folders: ["Notes"] };
                },
                mkdir: async (): Promise<void> => undefined,
                read: async (p: string): Promise<string> => textFiles.get(p) ?? "",
                stat: async (p: string): Promise<Stat | null> =>
                    p === "Notes"
                        ? { ctime: t0, mtime: t0, size: 0, type: "folder" }
                        : null,
                write: async (p: string, data: string): Promise<void> => {
                    textFiles.set(p, data);
                }
            };

            const walkUsedOptions: boolean[] = [];
            const mockClient: Partial<WebDavClient> = {
                ensureRemoteBaseDir: async (): Promise<void> => undefined,
                getRemoteTarget: (): string => activeTarget,
                walkRemote: async (
                    options?: RemoteWalkOptions
                ): Promise<RemoteItem[]> => {
                    if (failWalkRemote) {
                        throw new Error("WebDAV PROPFIND failed (503)");
                    }
                    walkUsedOptions.push(
                        options?.canPruneDirectory !== undefined
                    );
                    if (triggerFallback && options?.onFullWalkFallback !== undefined) {
                        options.onFullWalkFallback();
                    }
                    return [makeRemote("Notes", t0, 0, "etag-notes-1", true)];
                }
            };

            const stateStore: SyncStateStore = new SyncStateStore(
                adapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const engine: SyncEngine = new SyncEngine(
                { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
                mockClient as WebDavClient,
                stateStore,
                {
                    appPasswordSecret: "vaultdav-app-password",
                    chunkSizeMB: 10,
                    chunkingThresholdMB: 90,
                    conflictStrategy: "keep_both",
                    enableRealtimeSync: false,
                    ignorePatterns: "",
                    massDeleteFileThreshold: 50,
                    massDeletePercentThreshold: 10,
                    maxFileSizeMB: 0,
                    pauseAutoSyncOnLowBattery: false,
                    realtimeDebounceSeconds: 5,
                    remoteBaseDir: "VaultA",
                    resumeSyncCooldownSeconds: 60,
                    serverTarget: "nextcloud",
                    startupSyncDelaySeconds: 5,
                    syncConfigAppearance: false,
                    syncConfigCoreSettings: false,
                    syncConfigPluginList: false,
                    syncDirection: "bidirectional",
                    syncInterval: 0,
                    syncLogRetentionDays: 30,
                    syncOnReconnect: false,
                    syncOnResume: false,
                    syncOnStartup: false,
                    syncOnlyOnWifi: false,
                    url: "https://cloud.example.com",
                    username: "alice"
                }
            );

            // Sync 1: initial full walk -> counter 0
            await engine.runSync();
            expect(walkUsedOptions[0]).toBe(false);
            expect(stateStore.getSyncsSinceFullWalk()).toBe(0);

            // Next FULL_WALK_CADENCE - 1 syncs use pruning -> counter 1..9
            for (let step: number = 1; step < FULL_WALK_CADENCE; step += 1) {
                await engine.runSync();
                expect(
                    walkUsedOptions[step],
                    `sync ${step + 1} should attempt pruning`
                ).toBe(true);
                expect(
                    stateStore.getSyncsSinceFullWalk(),
                    `sync ${step + 1} counter`
                ).toBe(step);
            }

            // Next sync (counter === FULL_WALK_CADENCE - 1) triggers full walk and resets counter to 0
            await engine.runSync();
            expect(walkUsedOptions[FULL_WALK_CADENCE]).toBe(false);
            expect(stateStore.getSyncsSinceFullWalk()).toBe(0);

            // Advance counter to 2, then simulate root empty-ETag fallback -> clean fallback resets counter to 0
            await engine.runSync();
            await engine.runSync();
            expect(stateStore.getSyncsSinceFullWalk()).toBe(2);

            triggerFallback = true;
            await engine.runSync();
            expect(stateStore.getSyncsSinceFullWalk()).toBe(0);

            // Clean fallback when counter is already 0 avoids redundant stateStore.save()
            const saveSpy = vi.spyOn(stateStore, "save");
            await engine.runSync();
            expect(stateStore.getSyncsSinceFullWalk()).toBe(0);
            expect(saveSpy).toHaveBeenCalledTimes(0);
            saveSpy.mockRestore();
            triggerFallback = false;

            // Advance counter to 1 so state has records and counter, then verify discovery failures leave stateStore unmutated
            await engine.runSync();
            expect(stateStore.getSyncsSinceFullWalk()).toBe(1);
            const snapshotBeforeFailure: string =
                textFiles.get(TEST_STATE_PATH) ?? "";

            activeTarget =
                "https://cloud.example.com/remote.php/dav/files/alice/VaultB";
            failWalkRemote = true;
            await expect(engine.runSync()).rejects.toThrow(/503/);
            expect(textFiles.get(TEST_STATE_PATH)).toBe(snapshotBeforeFailure);
            expect(stateStore.getRemoteTarget()).toBe(
                "https://cloud.example.com/remote.php/dav/files/alice/VaultA"
            );
            expect(stateStore.getSyncsSinceFullWalk()).toBe(1);
            failWalkRemote = false;

            failWalkLocal = true;
            await expect(engine.runSync()).rejects.toThrow(/EACCES/);
            expect(textFiles.get(TEST_STATE_PATH)).toBe(snapshotBeforeFailure);
            expect(stateStore.getRemoteTarget()).toBe(
                "https://cloud.example.com/remote.php/dav/files/alice/VaultA"
            );
            expect(stateStore.getSyncsSinceFullWalk()).toBe(1);
            failWalkLocal = false;

            // Now allow target switch to VaultB -> disables pruning, resets state, runs full walk, persists VaultB with counter 0
            const usedLenBeforeSwitch: number = walkUsedOptions.length;
            const switchResult: SyncResult = await engine.runSync();
            expect(switchResult.errors).toEqual([]);
            expect(walkUsedOptions[usedLenBeforeSwitch]).toBe(false);
            expect(stateStore.getRemoteTarget()).toBe(
                "https://cloud.example.com/remote.php/dav/files/alice/VaultB"
            );
            expect(stateStore.getSyncsSinceFullWalk()).toBe(0);
        } finally {
            warnSpy.mockRestore();
            errorSpy.mockRestore();
        }
    });

    it("taints ancestor directories only for mutating conflict resolutions and integrates end-to-end with WebDavClient.walkRemote()", async () => {
        const t0: number = 1728928000000;
        const t1: number = 1728929000000;
        const t2: number = 1728930000000;

        // 1. Conflict resolution tainting: keep_both, newest_wins_local, and null taint; identical and newest_wins_remote do not taint
        const textFiles: Map<string, string> = new Map<string, string>();
        const localFiles: Map<string, { content: ArrayBuffer; mtime: number }> =
            new Map<string, { content: ArrayBuffer; mtime: number }>([
                [
                    "KeepBoth/A.md",
                    { content: new TextEncoder().encode("local-a").buffer, mtime: t1 }
                ],
                [
                    "Identical/B.md",
                    { content: new TextEncoder().encode("same-b").buffer, mtime: t1 }
                ],
                [
                    "LocalWins/C.md",
                    { content: new TextEncoder().encode("local-c").buffer, mtime: t2 }
                ],
                [
                    "RemoteWins/D.md",
                    { content: new TextEncoder().encode("local-d").buffer, mtime: t1 }
                ]
            ]);
        const localDirs: Set<string> = new Set<string>([
            "KeepBoth",
            "Identical",
            "LocalWins",
            "RemoteWins",
            "NullConflict"
        ]);
        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                textFiles.has(p) || localFiles.has(p) || localDirs.has(p),
            mkdir: async (p: string): Promise<void> => {
                localDirs.add(p);
            },
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "",
            readBinary: async (p: string): Promise<ArrayBuffer> =>
                localFiles.get(p)?.content ?? new ArrayBuffer(0),
            stat: async (p: string): Promise<Stat | null> => {
                const file = localFiles.get(p);
                if (file !== undefined) {
                    return {
                        ctime: file.mtime,
                        mtime: file.mtime,
                        size: file.content.byteLength,
                        type: "file"
                    };
                }
                if (localDirs.has(p)) {
                    return { ctime: t0, mtime: t0, size: 0, type: "folder" };
                }
                return null;
            },
            write: async (p: string, data: string): Promise<void> => {
                textFiles.set(p, data);
            },
            writeBinary: async (
                p: string,
                data: ArrayBuffer,
                opts?: { mtime?: number }
            ): Promise<void> => {
                localFiles.set(p, { content: data, mtime: opts?.mtime ?? t1 });
            }
        };

        const mockClient: Partial<WebDavClient> = {
            downloadFileWithMetadata: async (p: string) => {
                if (p === "KeepBoth/A.md") {
                    return {
                        content: new TextEncoder().encode("remote-a").buffer,
                        etag: "etag-a-r",
                        mtime: t1
                    };
                }
                if (p === "Identical/B.md") {
                    return {
                        content: new TextEncoder().encode("same-b").buffer,
                        etag: "etag-b-r",
                        mtime: t1
                    };
                }
                return {
                    content: new TextEncoder().encode("remote-d").buffer,
                    etag: "etag-d-r",
                    mtime: t2
                };
            },
            uploadFile: async (
                p: string,
                content: ArrayBuffer,
                mtime: number
            ): Promise<RemoteItem> =>
                makeRemote(p, mtime, content.byteLength, `etag-up-${p}`, false)
        };

        const keepBothStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        keepBothStore.upsertRecord(
            makeState("KeepBoth", t0, t0, 0, "old-kb", true)
        );
        keepBothStore.upsertRecord(
            makeState("Identical", t0, t0, 0, "", true)
        );
        keepBothStore.upsertRecord(
            makeState("NullConflict", t0, t0, 0, "old-null", true)
        );
        const keepBothEngine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            mockClient as WebDavClient,
            keepBothStore,
            {
                appPasswordSecret: "vaultdav-app-password",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                conflictStrategy: "keep_both",
                enableRealtimeSync: false,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "Vault",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "alice"
            }
        );

        const kbLocal: LocalItem[] = [
            makeLocal("KeepBoth", t0, 0, true),
            makeLocal("KeepBoth/A.md", t1, 7, false),
            makeLocal("Identical", t0, 0, true),
            makeLocal("Identical/B.md", t1, 6, false),
            makeLocal("NullConflict", t0, 0, true)
        ];
        const kbRemote: RemoteItem[] = [
            makeRemote("KeepBoth", t0, 0, "etag-kb-dir", true),
            makeRemote("KeepBoth/A.md", t1, 8, "etag-a-r", false),
            makeRemote("Identical", t0, 0, "etag-ident-dir", true),
            makeRemote("Identical/B.md", t1, 6, "etag-b-r", false),
            makeRemote("NullConflict", t0, 0, "etag-null-dir", true)
        ];
        const kbPlan: SyncPlan = {
            actions: [
                { depth: 1, isDirectory: true, path: "KeepBoth", type: "noop" },
                { depth: 2, isDirectory: false, path: "KeepBoth/A.md", type: "conflict" },
                { depth: 1, isDirectory: true, path: "Identical", type: "noop" },
                { depth: 2, isDirectory: false, path: "Identical/B.md", type: "conflict" },
                { depth: 1, isDirectory: true, path: "NullConflict", type: "noop" },
                { depth: 2, isDirectory: false, path: "NullConflict/Missing.md", type: "conflict" }
            ],
            timestamp: t2,
            warnings: []
        };
        await keepBothEngine.executePlan(kbPlan, kbLocal, kbRemote);
        expect(keepBothStore.getRecord("KeepBoth")?.etag).toBe("");
        expect(keepBothStore.getRecord("Identical")?.etag).toBe("etag-ident-dir");
        expect(keepBothStore.getRecord("NullConflict")?.etag).toBe("");

        const newestWinsStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        newestWinsStore.upsertRecord(
            makeState("LocalWins", t0, t0, 0, "old-lw", true)
        );
        newestWinsStore.upsertRecord(
            makeState("RemoteWins", t0, t0, 0, "", true)
        );
        const newestWinsEngine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            mockClient as WebDavClient,
            newestWinsStore,
            {
                appPasswordSecret: "vaultdav-app-password",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                conflictStrategy: "newest_wins",
                enableRealtimeSync: false,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "Vault",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "alice"
            }
        );
        const nwLocal: LocalItem[] = [
            makeLocal("LocalWins", t0, 0, true),
            makeLocal("LocalWins/C.md", t2, 7, false),
            makeLocal("RemoteWins", t0, 0, true),
            makeLocal("RemoteWins/D.md", t1, 7, false)
        ];
        const nwRemote: RemoteItem[] = [
            makeRemote("LocalWins", t0, 0, "etag-lw-dir", true),
            makeRemote("LocalWins/C.md", t1, 7, "etag-c-r", false),
            makeRemote("RemoteWins", t0, 0, "etag-rw-dir", true),
            makeRemote("RemoteWins/D.md", t2, 8, "etag-d-r", false)
        ];
        const nwPlan: SyncPlan = {
            actions: [
                { depth: 1, isDirectory: true, path: "LocalWins", type: "noop" },
                { depth: 2, isDirectory: false, path: "LocalWins/C.md", type: "conflict" },
                { depth: 1, isDirectory: true, path: "RemoteWins", type: "noop" },
                { depth: 2, isDirectory: false, path: "RemoteWins/D.md", type: "conflict" }
            ],
            timestamp: t2,
            warnings: []
        };
        await newestWinsEngine.executePlan(nwPlan, nwLocal, nwRemote);
        expect(newestWinsStore.getRecord("LocalWins")?.etag).toBe("");
        expect(newestWinsStore.getRecord("RemoteWins")?.etag).toBe("etag-rw-dir");

        // 2. End-to-end integration with real WebDavClient + XML parser + SyncStateStore
        const makeResp = (
            status: number,
            text: string = "",
            headers: Record<string, string> = {},
            arrayBuffer: ArrayBuffer = new ArrayBuffer(0)
        ): RequestUrlResponsePromise => {
            const response: RequestUrlResponse = {
                arrayBuffer,
                headers,
                json: {},
                status,
                text
            };
            return Object.assign(Promise.resolve(response), {
                arrayBuffer: Promise.resolve(arrayBuffer),
                json: Promise.resolve({}),
                text: Promise.resolve(text)
            });
        };

        const e2eTextFiles: Map<string, string> = new Map<string, string>();
        const e2eLocalFiles: Map<string, { content: ArrayBuffer; mtime: number }> =
            new Map<string, { content: ArrayBuffer; mtime: number }>([
                [
                    "Notes/Hello.md",
                    {
                        content: new TextEncoder().encode("hello").buffer,
                        mtime: Date.parse("Wed, 14 Oct 2026 18:00:00 GMT")
                    }
                ]
            ]);
        const e2eLocalDirs: Set<string> = new Set<string>(["Notes"]);
        const e2eAdapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                e2eTextFiles.has(p) || e2eLocalFiles.has(p) || e2eLocalDirs.has(p),
            list: async (dir: string): Promise<ListedFiles> => {
                if (dir === "") {
                    return { files: [], folders: ["Notes"] };
                }
                if (dir === "Notes") {
                    return { files: ["Notes/Hello.md"], folders: [] };
                }
                return { files: [], folders: [] };
            },
            mkdir: async (p: string): Promise<void> => {
                e2eLocalDirs.add(p);
            },
            read: async (p: string): Promise<string> => e2eTextFiles.get(p) ?? "",
            stat: async (p: string): Promise<Stat | null> => {
                const file = e2eLocalFiles.get(p);
                if (file !== undefined) {
                    return {
                        ctime: file.mtime,
                        mtime: file.mtime,
                        size: file.content.byteLength,
                        type: "file"
                    };
                }
                if (e2eLocalDirs.has(p)) {
                    return { ctime: t0, mtime: t0, size: 0, type: "folder" };
                }
                return null;
            },
            write: async (p: string, data: string): Promise<void> => {
                e2eTextFiles.set(p, data);
            }
        };

        let rootSelfEtag: string = '"root-e2e-v1"';
        const depth1Propfinds: string[] = [];
        const requestSpy = vi
            .spyOn(obsidian, "requestUrl")
            .mockImplementation(
                (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                    const param: RequestUrlParam =
                        typeof req === "string" ? { url: req } : req;
                    const depth: string = param.headers?.["Depth"] ?? "";
                    if (param.method === "PROPFIND" && depth === "0") {
                        return makeResp(
                            207,
                            `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/remote.php/dav/files/alice/Vault/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`
                        );
                    }
                    if (param.method === "PROPFIND" && depth === "1") {
                        depth1Propfinds.push(param.url);
                        if (param.url.endsWith("/Vault/")) {
                            return makeResp(
                                207,
                                `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/</d:href>
        <d:propstat>
            <d:prop>
                ${rootSelfEtag !== "" ? `<d:getetag>${rootSelfEtag}</d:getetag>` : ""}
                <d:resourcetype><d:collection/></d:resourcetype>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Notes/</d:href>
        <d:propstat>
            <d:prop>
                <d:getlastmodified>Wed, 14 Oct 2026 18:00:00 GMT</d:getlastmodified>
                <d:getetag>"notes-e2e-v1"</d:getetag>
                <d:resourcetype><d:collection/></d:resourcetype>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`
                            );
                        }
                        if (param.url.endsWith("/Vault/Notes/")) {
                            return makeResp(
                                207,
                                `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Notes/</d:href>
        <d:propstat>
            <d:prop>
                <d:getetag>"notes-e2e-v1"</d:getetag>
                <d:resourcetype><d:collection/></d:resourcetype>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Notes/Hello.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getlastmodified>Wed, 14 Oct 2026 18:00:00 GMT</d:getlastmodified>
                <d:getcontentlength>5</d:getcontentlength>
                <d:getetag>"hello-v1"</d:getetag>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`
                            );
                        }
                    }
                    return makeResp(500);
                }
            );

        try {
            const realClient: WebDavClient = new WebDavClient(
                {
                    appPassword: "app-password-123",
                    chunkSizeMB: 10,
                    chunkingThresholdMB: 90,
                    remoteBaseDir: "Vault",
                    url: "https://cloud.example.com",
                    username: "alice"
                },
                0,
                TEST_CONFIG_DIR
            );
            const e2eStore: SyncStateStore = new SyncStateStore(
                e2eAdapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const e2eEngine: SyncEngine = new SyncEngine(
                {
                    adapter: e2eAdapter as DataAdapter,
                    configDir: TEST_CONFIG_DIR
                } as Vault,
                realClient,
                e2eStore,
                {
                    appPasswordSecret: "vaultdav-app-password",
                    chunkSizeMB: 10,
                    chunkingThresholdMB: 90,
                    conflictStrategy: "keep_both",
                    enableRealtimeSync: false,
                    ignorePatterns: "",
                    massDeleteFileThreshold: 50,
                    massDeletePercentThreshold: 10,
                    maxFileSizeMB: 0,
                    pauseAutoSyncOnLowBattery: false,
                    realtimeDebounceSeconds: 5,
                    remoteBaseDir: "Vault",
                    resumeSyncCooldownSeconds: 60,
                    serverTarget: "nextcloud",
                    startupSyncDelaySeconds: 5,
                    syncConfigAppearance: false,
                    syncConfigCoreSettings: false,
                    syncConfigPluginList: false,
                    syncDirection: "bidirectional",
                    syncInterval: 0,
                    syncLogRetentionDays: 30,
                    syncOnReconnect: false,
                    syncOnResume: false,
                    syncOnStartup: false,
                    syncOnlyOnWifi: false,
                    url: "https://cloud.example.com",
                    username: "alice"
                }
            );

            // Sync 1: full walk issues root + Notes/ PROPFIND
            const r1: SyncResult = await e2eEngine.runSync();
            expect(r1.errors).toEqual([]);
            expect(depth1Propfinds).toEqual([
                "https://cloud.example.com/remote.php/dav/files/alice/Vault/",
                "https://cloud.example.com/remote.php/dav/files/alice/Vault/Notes/"
            ]);
            expect(e2eStore.getSyncsSinceFullWalk()).toBe(0);
            expect(e2eStore.getRecord("Notes")?.etag).toBe("notes-e2e-v1");

            // Sync 2: pruned walk issues ONLY root PROPFIND and skips Notes/
            depth1Propfinds.length = 0;
            const r2: SyncResult = await e2eEngine.runSync();
            expect(r2.errors).toEqual([]);
            expect(r2.deletedLocal).toBe(0);
            expect(r2.uploaded).toBe(0);
            expect(depth1Propfinds).toEqual([
                "https://cloud.example.com/remote.php/dav/files/alice/Vault/"
            ]);
            expect(e2eStore.getSyncsSinceFullWalk()).toBe(1);

            // Sync 3: server omits root ETag -> automatic full-walk fallback issues both PROPFINDs and resets counter to 0
            depth1Propfinds.length = 0;
            rootSelfEtag = "";
            const r3: SyncResult = await e2eEngine.runSync();
            expect(r3.errors).toEqual([]);
            expect(depth1Propfinds).toEqual([
                "https://cloud.example.com/remote.php/dav/files/alice/Vault/",
                "https://cloud.example.com/remote.php/dav/files/alice/Vault/Notes/"
            ]);
            expect(e2eStore.getSyncsSinceFullWalk()).toBe(0);
        } finally {
            requestSpy.mockRestore();
        }
    });

    it("aborts walkLocal() cooperatively across BFS list() and stat() batches", async () => {
        const listedDirs: string[] = [];
        const statPaths: string[] = [];
        const controller: AbortController = new AbortController();

        const adapter: Partial<DataAdapter> = {
            list: async (path: string): Promise<ListedFiles> => {
                listedDirs.push(path);
                if (path === "") {
                    return { files: ["Root.md"], folders: ["DirA", "DirB"] };
                }
                if (path === "DirA") {
                    controller.abort();
                    return { files: ["DirA/One.md"], folders: ["DirA/SubA"] };
                }
                return { files: ["DirB/Two.md"], folders: ["DirB/SubB"] };
            },
            stat: async (path: string): Promise<Stat | null> => {
                statPaths.push(path);
                return {
                    ctime: 1000,
                    mtime: 1000,
                    size: path.endsWith(".md") ? 10 : 0,
                    type: path.endsWith(".md") ? "file" : "folder"
                };
            }
        };

        const engine: SyncEngine = new SyncEngine(
            {
                adapter: adapter as DataAdapter,
                configDir: TEST_CONFIG_DIR
            } as Vault,
            {} as WebDavClient,
            new SyncStateStore(
                adapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            ),
            {
                appPasswordSecret: "vaultdav-app-password",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                conflictStrategy: "keep_both",
                enableRealtimeSync: false,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "Vault",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "alice"
            }
        );

        // 1. Pre-aborted signal throws immediately without calling adapter.list
        const preAborted: AbortController = new AbortController();
        preAborted.abort();
        await expect(
            engine.walkLocal(undefined, preAborted.signal)
        ).rejects.toThrow(SyncCancelledError);
        expect(listedDirs).toEqual([]);

        // 2. Abort during second BFS batch stops before stat() or descending into SubA/SubB
        await expect(
            engine.walkLocal(undefined, controller.signal)
        ).rejects.toThrow(SyncCancelledError);
        expect(listedDirs.includes("DirA/SubA")).toBe(false);
        expect(listedDirs.includes("DirB/SubB")).toBe(false);
        expect(statPaths.includes("DirA/One.md")).toBe(false);

        // 3. Abort mid-stat wave stops remaining queued stat() calls
        const statController: AbortController = new AbortController();
        const waveStats: string[] = [];
        const statAdapter: Partial<DataAdapter> = {
            list: async (): Promise<ListedFiles> => ({
                files: [
                    "f1.md",
                    "f2.md",
                    "f3.md",
                    "f4.md",
                    "f5.md",
                    "f6.md",
                    "f7.md"
                ],
                folders: []
            }),
            stat: async (path: string): Promise<Stat | null> => {
                waveStats.push(path);
                if (waveStats.length === 1) {
                    statController.abort();
                }
                await Promise.resolve();
                return { ctime: 1000, mtime: 1000, size: 10, type: "file" };
            }
        };
        const statEngine: SyncEngine = new SyncEngine(
            {
                adapter: statAdapter as DataAdapter,
                configDir: TEST_CONFIG_DIR
            } as Vault,
            {} as WebDavClient,
            new SyncStateStore(
                statAdapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            ),
            {
                appPasswordSecret: "vaultdav-app-password",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                conflictStrategy: "keep_both",
                enableRealtimeSync: false,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "Vault",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "alice"
            }
        );
        await expect(
            statEngine.walkLocal(undefined, statController.signal)
        ).rejects.toThrow(SyncCancelledError);
        expect(waveStats.length).toBeLessThan(7);
    });

    it("drains both walks via Promise.allSettled in runSync(), forwards remote walk warnings via walkRemote(options), avoids pre-plan state mutations, and preserves syncsSinceFullWalk on cancel", async () => {
        const textFiles: Map<string, string> = new Map<string, string>();
        let writeCount: number = 0;
        let releaseLocalList!: () => void;
        let resolveLocalListStarted!: () => void;
        const localListStarted: Promise<void> = new Promise<void>((resolve) => {
            resolveLocalListStarted = resolve;
        });
        let localListFinished: boolean = false;
        let delayLocalList: boolean = false;

        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> => textFiles.has(p),
            list: async (): Promise<ListedFiles> => {
                if (delayLocalList) {
                    resolveLocalListStarted();
                    await new Promise<void>((resolve) => {
                        releaseLocalList = resolve;
                    });
                    localListFinished = true;
                }
                return { files: [], folders: [] };
            },
            mkdir: async (): Promise<void> => undefined,
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "{}",
            stat: async (): Promise<Stat | null> => null,
            write: async (p: string, data: string): Promise<void> => {
                writeCount += 1;
                textFiles.set(p, data);
            }
        };

        const walkRemoteArgCounts: number[] = [];
        const walkRemoteOptionsSeen: Array<RemoteWalkOptions | undefined> = [];
        let failWalkRemoteWithCancel: boolean = false;
        const targetUrl: string =
            "https://cloud.example.com/remote.php/dav/files/alice/Vault";

        const mockClient: Partial<WebDavClient> = {
            ensureRemoteBaseDir: async (signal?: AbortSignal): Promise<void> => {
                util.throwIfAborted(signal);
            },
            getRemoteTarget: (): string => targetUrl,
            walkRemote: async function (
                options?: RemoteWalkOptions
            ): Promise<RemoteItem[]> {
                walkRemoteArgCounts.push(arguments.length);
                walkRemoteOptionsSeen.push(options);
                if (failWalkRemoteWithCancel) {
                    throw new SyncCancelledError();
                }
                return [];
            }
        };

        const baseSettings: VaultDavSettings = {
            appPasswordSecret: "vaultdav-app-password",
            chunkSizeMB: 10,
            chunkingThresholdMB: 90,
            conflictStrategy: "keep_both",
            enableRealtimeSync: false,
            ignorePatterns: "",
            massDeleteFileThreshold: 50,
            massDeletePercentThreshold: 10,
            maxFileSizeMB: 0,
            pauseAutoSyncOnLowBattery: false,
            realtimeDebounceSeconds: 5,
            remoteBaseDir: "Vault",
            resumeSyncCooldownSeconds: 60,
            serverTarget: "nextcloud",
            startupSyncDelaySeconds: 5,
            syncConfigAppearance: false,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false,
            syncDirection: "bidirectional",
            syncInterval: 0,
            syncLogRetentionDays: 30,
            syncOnReconnect: false,
            syncOnResume: false,
            syncOnStartup: false,
            syncOnlyOnWifi: false,
            url: "https://cloud.example.com",
            username: "alice"
        };

        // 1. Pre-plan abort waits for slower walkLocal via Promise.allSettled and does not mutate stateStore
        const store1: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        textFiles.set(
            TEST_STATE_PATH,
            JSON.stringify({
                records: {
                    "Existing.md": makeState("Existing.md", 1000, 1000, 10, "e1")
                },
                remoteTarget: "https://old.example.com/remote.php/dav/files/alice/Vault",
                syncsSinceFullWalk: 3,
                version: 1
            })
        );
        const engine1: SyncEngine = new SyncEngine(
            {
                adapter: adapter as DataAdapter,
                configDir: TEST_CONFIG_DIR
            } as Vault,
            mockClient as WebDavClient,
            store1,
            baseSettings
        );
        delayLocalList = true;
        failWalkRemoteWithCancel = true;
        const controller1: AbortController = new AbortController();
        let runDone: boolean = false;
        const syncPromise1: Promise<SyncResult> = engine1
            .runSync(controller1.signal)
            .finally(() => {
                runDone = true;
            });

        await localListStarted;
        await Promise.resolve();
        // walkRemote already rejected with SyncCancelledError, but runSync must wait for walkLocal to drain
        expect(runDone).toBe(false);
        expect(localListFinished).toBe(false);
        controller1.abort();
        releaseLocalList();
        await expect(syncPromise1).rejects.toThrow(SyncCancelledError);
        expect(localListFinished).toBe(true);
        // Must not reset target or write stateStore when cancelled pre-plan
        expect(writeCount).toBe(0);
        expect(store1.getRecord("Existing.md")).toBeDefined();
        expect(store1.getRemoteTarget()).toBe(
            "https://old.example.com/remote.php/dav/files/alice/Vault"
        );
        expect(walkRemoteArgCounts[0]).toBe(1);
        expect(walkRemoteOptionsSeen[0]?.signal).toBeInstanceOf(AbortSignal);
        expect(walkRemoteOptionsSeen[0]?.signal?.aborted).toBe(true);
        expect(walkRemoteOptionsSeen[0]?.warnings).toEqual([]);

        // 2. No signal & no pruning still passes { warnings } to walkRemote()
        delayLocalList = false;
        failWalkRemoteWithCancel = false;
        walkRemoteArgCounts.length = 0;
        walkRemoteOptionsSeen.length = 0;
        textFiles.clear();
        const store2: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const engine2: SyncEngine = new SyncEngine(
            {
                adapter: adapter as DataAdapter,
                configDir: TEST_CONFIG_DIR
            } as Vault,
            mockClient as WebDavClient,
            store2,
            baseSettings
        );
        await engine2.runSync();
        expect(walkRemoteArgCounts[0]).toBe(1);
        expect(walkRemoteOptionsSeen[0]?.warnings).toEqual([]);
        expect(walkRemoteOptionsSeen[0]?.signal).toBeInstanceOf(AbortSignal);

        // 3. Cancelled executePlan() leaves syncsSinceFullWalk unchanged (both on full-walk cadence and pruned-walk cadence)
        for (const initialCadence of [FULL_WALK_CADENCE - 1, 2]) {
            textFiles.set(
                TEST_STATE_PATH,
                JSON.stringify({
                    records: {},
                    remoteTarget: targetUrl,
                    syncsSinceFullWalk: initialCadence,
                    version: 1
                })
            );
            const cadenceStore: SyncStateStore = new SyncStateStore(
                adapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const cadenceEngine: SyncEngine = new SyncEngine(
                {
                    adapter: adapter as DataAdapter,
                    configDir: TEST_CONFIG_DIR
                } as Vault,
                mockClient as WebDavClient,
                cadenceStore,
                baseSettings
            );
            const controller: AbortController = new AbortController();
            vi.spyOn(cadenceEngine, "executePlan").mockResolvedValueOnce({
                cancelled: true,
                conflictsResolved: 0,
                deletedLocal: 0,
                deletedRemote: 0,
                downloaded: 0,
                errors: [],
                events: [],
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
                timestamp: 1000,
                uploaded: 0
            });
            const res: SyncResult = await cadenceEngine.runSync(controller.signal);
            expect(res.cancelled).toBe(true);
            expect(cadenceStore.getSyncsSinceFullWalk()).toBe(initialCadence);
        }
    });

    it("handles executePlan() pre-abort, mid-wave cancellation, state persistence, tainted ETag clearing, and post-abort write suppression", async () => {
        const t0: number = Date.UTC(2026, 9, 14, 18, 0, 0);
        const t1: number = Date.UTC(2026, 9, 14, 19, 0, 0);
        const errorSpy = vi
            .spyOn(log, "error")
            .mockImplementation((): void => undefined);

        try {
            const textFiles: Map<string, string> = new Map<string, string>();
            const binaryFiles: Map<string, ArrayBuffer> = new Map<
                string,
                ArrayBuffer
            >([
                ["FolderA/File1.md", new TextEncoder().encode("one").buffer],
                ["FolderA/File2.md", new TextEncoder().encode("two").buffer],
                ["FolderA/File3.md", new TextEncoder().encode("three").buffer],
                ["FolderA/File4.md", new TextEncoder().encode("four").buffer],
                ["FolderA/File5.md", new TextEncoder().encode("five").buffer],
                [
                    "FolderA/Conflict.md",
                    new TextEncoder().encode("local-edit").buffer
                ]
            ]);
            const writtenBinaryPaths: string[] = [];
            const mkdirPaths: string[] = [];
            let stateSaveCalls: number = 0;

            const adapter: Partial<DataAdapter> = {
                exists: async (p: string): Promise<boolean> =>
                    textFiles.has(p) || binaryFiles.has(p),
                mkdir: async (p: string): Promise<void> => {
                    mkdirPaths.push(p);
                },
                read: async (p: string): Promise<string> =>
                    textFiles.get(p) ?? "{}",
                readBinary: async (p: string): Promise<ArrayBuffer> => {
                    const buf: ArrayBuffer | undefined = binaryFiles.get(p);
                    if (buf === undefined) {
                        throw new Error(`ENOENT: ${p}`);
                    }
                    return buf;
                },
                stat: async (p: string): Promise<Stat | null> => {
                    const buf: ArrayBuffer | undefined = binaryFiles.get(p);
                    if (buf === undefined) {
                        return null;
                    }
                    return {
                        ctime: t1,
                        mtime: t1,
                        size: buf.byteLength,
                        type: "file"
                    };
                },
                write: async (p: string, data: string): Promise<void> => {
                    if (p === TEST_STATE_PATH) {
                        stateSaveCalls += 1;
                    }
                    textFiles.set(p, data);
                },
                writeBinary: async (
                    p: string,
                    data: ArrayBuffer
                ): Promise<void> => {
                    writtenBinaryPaths.push(p);
                    binaryFiles.set(p, data);
                }
            };

            const progressMessages: string[] = [];
            const reporter: ProgressReporter = {
                reportProgress: (message: string): void => {
                    progressMessages.push(message);
                }
            };

            const baseSettings: VaultDavSettings = {
                appPasswordSecret: "vaultdav-app-password",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                conflictStrategy: "keep_both",
                enableRealtimeSync: false,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "Vault",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "alice"
            };

            // 1. Pre-aborted executePlan() returns cancelled: true with zero state mutations or saves
            const storePre: SyncStateStore = new SyncStateStore(
                adapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            storePre.upsertRecord(makeState("Stale.md", t0, t0, 5, "e-stale"));
            const enginePre: SyncEngine = new SyncEngine(
                {
                    adapter: adapter as DataAdapter,
                    configDir: TEST_CONFIG_DIR
                } as Vault,
                {} as WebDavClient,
                storePre,
                baseSettings,
                reporter
            );
            const preController: AbortController = new AbortController();
            preController.abort();
            const preResult: SyncResult = await enginePre.executePlan(
                {
                    actions: [
                        {
                            depth: 1,
                            isDirectory: false,
                            path: "Stale.md",
                            type: "prune_state"
                        }
                    ],
                    timestamp: t1,
                    warnings: [{ kind: "warning", message: "test warn" }]
                },
                [],
                [],
                [],
                preController.signal
            );
            expect(preResult.cancelled).toBe(true);
            expect(preResult.summary.warnings).toBe(1);
            expect(storePre.getRecord("Stale.md")).toBeDefined();
            expect(stateSaveCalls).toBe(0);
            expect(progressMessages).toEqual([]);

            // 2. Mid-wave upload abort: persists completed upload, clears tainted FolderA ETag, does NOT commit FolderB new ETag, records zero errors
            const storeMid: SyncStateStore = new SyncStateStore(
                adapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            storeMid.upsertRecord(
                makeState("FolderA", t0, t0, 0, "etag-folder-a-old", true)
            );
            storeMid.upsertRecord(
                makeState("FolderB", t0, t0, 0, "etag-folder-b-old", true)
            );
            const midController: AbortController = new AbortController();
            const uploadedPaths: string[] = [];
            const midClient: Partial<WebDavClient> = {
                uploadFile: async (
                    p: string,
                    content: ArrayBuffer,
                    mtime: number,
                    signal?: AbortSignal
                ): Promise<RemoteItem> => {
                    util.throwIfAborted(signal);
                    uploadedPaths.push(p);
                    if (p === "FolderA/File1.md") {
                        midController.abort();
                        return makeRemote(p, mtime, content.byteLength, "etag-f1");
                    }
                    util.throwIfAborted(signal);
                    return makeRemote(p, mtime, content.byteLength, `etag-${p}`);
                }
            };
            const engineMid: SyncEngine = new SyncEngine(
                {
                    adapter: adapter as DataAdapter,
                    configDir: TEST_CONFIG_DIR
                } as Vault,
                midClient as WebDavClient,
                storeMid,
                baseSettings,
                reporter
            );
            const midLocalItems: LocalItem[] = [
                makeLocal("FolderA", t0, 0, true),
                makeLocal("FolderB", t0, 0, true),
                makeLocal("FolderA/File1.md", t1, 3),
                makeLocal("FolderA/File2.md", t1, 3),
                makeLocal("FolderA/File3.md", t1, 5),
                makeLocal("FolderA/File4.md", t1, 4),
                makeLocal("FolderA/File5.md", t1, 4)
            ];
            const midRemoteItems: RemoteItem[] = [
                makeRemote("FolderA", t0, 0, "etag-folder-a-new", true),
                makeRemote("FolderB", t0, 0, "etag-folder-b-new", true)
            ];
            const midPlan: SyncPlan = {
                actions: [
                    { depth: 2, isDirectory: false, path: "FolderA/File1.md", type: "upload" },
                    { depth: 2, isDirectory: false, path: "FolderA/File2.md", type: "upload" },
                    { depth: 2, isDirectory: false, path: "FolderA/File3.md", type: "upload" },
                    { depth: 2, isDirectory: false, path: "FolderA/File4.md", type: "upload" },
                    { depth: 2, isDirectory: false, path: "FolderA/File5.md", type: "upload" }
                ],
                timestamp: t1,
                warnings: []
            };
            stateSaveCalls = 0;
            const midResult: SyncResult = await engineMid.executePlan(
                midPlan,
                midLocalItems,
                midRemoteItems,
                [],
                midController.signal
            );
            expect(midResult.cancelled).toBe(true);
            expect(midResult.uploaded).toBe(1);
            expect(midResult.errors).toEqual([]);
            expect(midResult.summary.errors).toBe(0);
            expect(
                midResult.events.some((e: SyncLogEvent) => e.kind === "error")
            ).toBe(false);
            expect(errorSpy).not.toHaveBeenCalled();
            expect(uploadedPaths.includes("FolderA/File5.md")).toBe(false);
            // Completed upload persisted in stateStore
            expect(storeMid.getRecord("FolderA/File1.md")?.etag).toBe("etag-f1");
            // Tainted FolderA ETag cleared to "" so next sync re-walks it
            expect(storeMid.getRecord("FolderA")?.etag).toBe("");
            // FolderB ETag NOT upgraded to "etag-folder-b-new" (reconcileDirectoryEtags skipped on cancel)
            expect(storeMid.getRecord("FolderB")?.etag).toBe("etag-folder-b-old");
            expect(stateSaveCalls).toBeGreaterThanOrEqual(1);

            // 3. executeDownload() suppresses local directory/file writes if aborted while download was in flight
            writtenBinaryPaths.length = 0;
            mkdirPaths.length = 0;
            const dlController: AbortController = new AbortController();
            const dlClient: Partial<WebDavClient> = {
                downloadFileWithMetadata: async (): Promise<{
                    content: ArrayBuffer;
                    etag: string;
                    mtime: number;
                }> => {
                    dlController.abort();
                    return {
                        content: new TextEncoder().encode("remote-bytes").buffer,
                        etag: "etag-dl",
                        mtime: t1
                    };
                }
            };
            const dlStore: SyncStateStore = new SyncStateStore(
                adapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const dlEngine: SyncEngine = new SyncEngine(
                {
                    adapter: adapter as DataAdapter,
                    configDir: TEST_CONFIG_DIR
                } as Vault,
                dlClient as WebDavClient,
                dlStore,
                baseSettings,
                reporter
            );
            await expect(
                dlEngine.executeDownload(
                    "NewDir/RemoteOnly.md",
                    new Map<string, RemoteItem>([
                        [
                            "NewDir/RemoteOnly.md",
                            makeRemote("NewDir/RemoteOnly.md", t1, 12, "etag-dl")
                        ]
                    ]),
                    t1,
                    1,
                    1,
                    undefined,
                    undefined,
                    dlController.signal
                )
            ).rejects.toThrow(SyncCancelledError);
            expect(writtenBinaryPaths).toEqual([]);
            expect(mkdirPaths).toEqual([]);
            expect(dlStore.getRecord("NewDir/RemoteOnly.md")).toBeUndefined();

            // 4. executeConflict(keep_both) suppresses local conflict writes and state upserts when aborted during download
            writtenBinaryPaths.length = 0;
            const conflictController: AbortController = new AbortController();
            const conflictClient: Partial<WebDavClient> = {
                downloadFileWithMetadata: async (): Promise<{
                    content: ArrayBuffer;
                    etag: string;
                    mtime: number;
                }> => {
                    conflictController.abort();
                    return {
                        content: new TextEncoder().encode("remote-edit").buffer,
                        etag: "etag-conflict",
                        mtime: t1
                    };
                }
            };
            const conflictStore: SyncStateStore = new SyncStateStore(
                adapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const conflictEngine: SyncEngine = new SyncEngine(
                {
                    adapter: adapter as DataAdapter,
                    configDir: TEST_CONFIG_DIR
                } as Vault,
                conflictClient as WebDavClient,
                conflictStore,
                baseSettings,
                reporter
            );
            await expect(
                conflictEngine.executeConflict(
                    {
                        depth: 2,
                        isDirectory: false,
                        path: "FolderA/Conflict.md",
                        type: "conflict"
                    },
                    new Map<string, LocalItem>([
                        ["FolderA/Conflict.md", makeLocal("FolderA/Conflict.md", t1, 10)]
                    ]),
                    new Map<string, RemoteItem>([
                        [
                            "FolderA/Conflict.md",
                            makeRemote("FolderA/Conflict.md", t1, 11, "etag-conflict")
                        ]
                    ]),
                    new Set<string>(["FolderA/Conflict.md"]),
                    t1,
                    1,
                    1,
                    undefined,
                    undefined,
                    undefined,
                    conflictController.signal
                )
            ).rejects.toThrow(SyncCancelledError);
            expect(writtenBinaryPaths).toEqual([]);
            expect(conflictStore.getRecord("FolderA/Conflict.md")).toBeUndefined();

            // 5. executePlan() stops between phases (abort in Phase 2 skips Phase 3 file deletions and Phase 5 transfers)
            const phaseController: AbortController = new AbortController();
            const phaseCalls: string[] = [];
            const phaseStore: SyncStateStore = new SyncStateStore(
                adapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const phaseClient: Partial<WebDavClient> = {
                createDirectory: async (
                    dirPath: string,
                    signal?: AbortSignal
                ): Promise<void> => {
                    util.throwIfAborted(signal);
                    phaseCalls.push(`mkdir:${dirPath}`);
                    phaseController.abort();
                    throw new SyncCancelledError();
                },
                deleteItem: async (p: string): Promise<void> => {
                    phaseCalls.push(`delete:${p}`);
                },
                uploadFile: async (p: string): Promise<RemoteItem> => {
                    phaseCalls.push(`upload:${p}`);
                    return makeRemote(p, t1, 3, "e-up");
                }
            };
            const phaseEngine: SyncEngine = new SyncEngine(
                {
                    adapter: adapter as DataAdapter,
                    configDir: TEST_CONFIG_DIR
                } as Vault,
                phaseClient as WebDavClient,
                phaseStore,
                baseSettings,
                reporter
            );
            const phaseResult: SyncResult = await phaseEngine.executePlan(
                {
                    actions: [
                        { depth: 1, isDirectory: true, path: "NewDir", type: "create_remote_dir" },
                        { depth: 1, isDirectory: false, path: "Old.md", type: "delete_remote" },
                        { depth: 2, isDirectory: false, path: "FolderA/File1.md", type: "upload" }
                    ],
                    timestamp: t1,
                    warnings: []
                },
                [makeLocal("FolderA/File1.md", t1, 3)],
                [makeRemote("Old.md", t0, 5, "e-old")],
                [],
                phaseController.signal
            );
            expect(phaseResult.cancelled).toBe(true);
            expect(phaseResult.errors).toEqual([]);
            expect(phaseCalls).toEqual(["mkdir:NewDir"]);

            // 6. executeConflict(keep_both) leaves original untouched if conflict copy upload aborts after writing local conflict copy
            writtenBinaryPaths.length = 0;
            const copyAbortController: AbortController = new AbortController();
            const copyAbortClient: Partial<WebDavClient> = {
                downloadFileWithMetadata: async (): Promise<{
                    content: ArrayBuffer;
                    etag: string;
                    mtime: number;
                }> => ({
                    content: new TextEncoder().encode("remote-edit").buffer,
                    etag: "etag-remote",
                    mtime: t1
                }),
                uploadFile: async (): Promise<RemoteItem> => {
                    copyAbortController.abort();
                    throw new SyncCancelledError();
                }
            };
            const copyAbortStore: SyncStateStore = new SyncStateStore(
                adapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const copyAbortEngine: SyncEngine = new SyncEngine(
                {
                    adapter: adapter as DataAdapter,
                    configDir: TEST_CONFIG_DIR
                } as Vault,
                copyAbortClient as WebDavClient,
                copyAbortStore,
                baseSettings,
                reporter
            );
            await expect(
                copyAbortEngine.executeConflict(
                    {
                        depth: 2,
                        isDirectory: false,
                        path: "FolderA/Conflict.md",
                        type: "conflict"
                    },
                    new Map<string, LocalItem>([
                        ["FolderA/Conflict.md", makeLocal("FolderA/Conflict.md", t1, 10)]
                    ]),
                    new Map<string, RemoteItem>([
                        [
                            "FolderA/Conflict.md",
                            makeRemote("FolderA/Conflict.md", t1, 11, "etag-remote")
                        ]
                    ]),
                    new Set<string>(["FolderA/Conflict.md"]),
                    t1,
                    1,
                    1,
                    undefined,
                    undefined,
                    undefined,
                    copyAbortController.signal
                )
            ).rejects.toThrow(SyncCancelledError);
            expect(writtenBinaryPaths.length).toBe(1);
            expect(writtenBinaryPaths[0]).toContain(".conflict-");
            expect(writtenBinaryPaths.includes("FolderA/Conflict.md")).toBe(false);

            // 7. executePlan() Phase 3 (file deletions) and Phase 4 (dir deletions) stop cleanly on cancel without recording errors and clear tainted directory ETags
            const phase3Controller: AbortController = new AbortController();
            const phase3Store: SyncStateStore = new SyncStateStore(
                adapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            phase3Store.upsertRecord(
                makeState("FolderA", t0, t0, 0, "etag-folder-a-old", true)
            );
            phase3Store.upsertRecord(
                makeState("FolderA/Del1.md", t0, t0, 4, "e-d1")
            );
            phase3Store.upsertRecord(
                makeState("FolderA/Del2.md", t0, t0, 4, "e-d2")
            );
            const phase3Calls: string[] = [];
            const phase3Client: Partial<WebDavClient> = {
                deleteItem: async (
                    p: string,
                    _isDir: boolean,
                    signal?: AbortSignal
                ): Promise<void> => {
                    util.throwIfAborted(signal);
                    phase3Calls.push(`delete:${p}`);
                    if (p === "FolderA/Del1.md") {
                        phase3Controller.abort();
                        return;
                    }
                    util.throwIfAborted(signal);
                },
                uploadFile: async (p: string): Promise<RemoteItem> => {
                    phase3Calls.push(`upload:${p}`);
                    return makeRemote(p, t1, 3, "e-up");
                }
            };
            const phase3Engine: SyncEngine = new SyncEngine(
                {
                    adapter: adapter as DataAdapter,
                    configDir: TEST_CONFIG_DIR
                } as Vault,
                phase3Client as WebDavClient,
                phase3Store,
                baseSettings,
                reporter
            );
            const phase3Result: SyncResult = await phase3Engine.executePlan(
                {
                    actions: [
                        { depth: 2, isDirectory: false, path: "FolderA/Del1.md", type: "delete_remote" },
                        { depth: 2, isDirectory: false, path: "FolderA/Del2.md", type: "delete_remote" },
                        { depth: 1, isDirectory: true, path: "FolderA", type: "delete_remote" },
                        { depth: 2, isDirectory: false, path: "FolderA/File1.md", type: "upload" }
                    ],
                    timestamp: t1,
                    warnings: []
                },
                [makeLocal("FolderA/File1.md", t1, 3)],
                [
                    makeRemote("FolderA", t0, 0, "etag-folder-a-old", true),
                    makeRemote("FolderA/Del1.md", t0, 4, "e-d1"),
                    makeRemote("FolderA/Del2.md", t0, 4, "e-d2")
                ],
                [],
                phase3Controller.signal
            );
            expect(phase3Result.cancelled).toBe(true);
            expect(phase3Result.deletedRemote).toBe(1);
            expect(phase3Result.errors).toEqual([]);
            expect(errorSpy).not.toHaveBeenCalled();
            expect(phase3Calls).toEqual(["delete:FolderA/Del1.md"]);
            expect(phase3Store.getRecord("FolderA/Del1.md")).toBeUndefined();
            expect(phase3Store.getRecord("FolderA/Del2.md")).toBeDefined();
            expect(phase3Store.getRecord("FolderA")?.etag).toBe("");

            const phase4Controller: AbortController = new AbortController();
            const phase4Store: SyncStateStore = new SyncStateStore(
                adapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            phase4Store.upsertRecord(
                makeState("FolderA", t0, t0, 0, "etag-folder-a-old", true)
            );
            phase4Store.upsertRecord(
                makeState("FolderA/ChildDir", t0, t0, 0, "etag-child-old", true)
            );
            const phase4Calls: string[] = [];
            const phase4Client: Partial<WebDavClient> = {
                deleteItem: async (
                    p: string,
                    _isDir: boolean,
                    signal?: AbortSignal
                ): Promise<void> => {
                    util.throwIfAborted(signal);
                    phase4Calls.push(`rmdir:${p}`);
                    phase4Controller.abort();
                    throw new SyncCancelledError();
                },
                uploadFile: async (p: string): Promise<RemoteItem> => {
                    phase4Calls.push(`upload:${p}`);
                    return makeRemote(p, t1, 3, "e-up");
                }
            };
            const phase4Engine: SyncEngine = new SyncEngine(
                {
                    adapter: adapter as DataAdapter,
                    configDir: TEST_CONFIG_DIR
                } as Vault,
                phase4Client as WebDavClient,
                phase4Store,
                baseSettings,
                reporter
            );
            const phase4Result: SyncResult = await phase4Engine.executePlan(
                {
                    actions: [
                        { depth: 2, isDirectory: true, path: "FolderA/ChildDir", type: "delete_remote" },
                        { depth: 1, isDirectory: true, path: "FolderA", type: "delete_remote" },
                        { depth: 2, isDirectory: false, path: "FolderA/File1.md", type: "upload" }
                    ],
                    timestamp: t1,
                    warnings: []
                },
                [makeLocal("FolderA/File1.md", t1, 3)],
                [
                    makeRemote("FolderA", t0, 0, "etag-folder-a-old", true),
                    makeRemote("FolderA/ChildDir", t0, 0, "etag-child-old", true)
                ],
                [],
                phase4Controller.signal
            );
            expect(phase4Result.cancelled).toBe(true);
            expect(phase4Result.errors).toEqual([]);
            expect(errorSpy).not.toHaveBeenCalled();
            expect(phase4Calls).toEqual(["rmdir:FolderA/ChildDir"]);
            expect(phase4Store.getRecord("FolderA")?.etag).toBe("");
            expect(phase4Store.getRecord("FolderA/ChildDir")?.etag).toBe("");
        } finally {
            errorSpy.mockRestore();
        }
    });

    it("prevents post-abort local mkdir/delete, guards chunk progress callbacks, drains keep_both reads, forwards newest_wins signal, and preserves pruning/target state in runSync()", async () => {
        const t0: number = Date.UTC(2026, 9, 14, 18, 0, 0);
        const t1: number = Date.UTC(2026, 9, 14, 19, 0, 0);
        const baseSettings: VaultDavSettings = {
            appPasswordSecret: "vaultdav-app-password",
            chunkSizeMB: 1,
            chunkingThresholdMB: 1,
            conflictStrategy: "keep_both",
            enableRealtimeSync: false,
            ignorePatterns: "",
            massDeleteFileThreshold: 50,
            massDeletePercentThreshold: 10,
            maxFileSizeMB: 0,
            pauseAutoSyncOnLowBattery: false,
            realtimeDebounceSeconds: 5,
            remoteBaseDir: "Vault",
            resumeSyncCooldownSeconds: 60,
            serverTarget: "nextcloud",
            startupSyncDelaySeconds: 5,
            syncConfigAppearance: false,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false,
            syncDirection: "bidirectional",
            syncInterval: 0,
            syncLogRetentionDays: 30,
            syncOnReconnect: false,
            syncOnResume: false,
            syncOnStartup: false,
            syncOnlyOnWifi: false,
            url: "https://cloud.example.com",
            username: "alice"
        };

        // 1. createLocalDirectory() and deleteLocalItem() must not mutate the vault if signal aborts during exists/stat/list
        const mkdirAbortController: AbortController = new AbortController();
        const mkdirCalls: string[] = [];
        const mkdirAdapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => {
                mkdirAbortController.abort();
                return false;
            },
            mkdir: async (p: string): Promise<void> => {
                mkdirCalls.push(p);
            }
        };
        const mkdirEngine: SyncEngine = new SyncEngine(
            {
                adapter: mkdirAdapter as DataAdapter,
                configDir: TEST_CONFIG_DIR
            } as Vault,
            {} as WebDavClient,
            new SyncStateStore(
                mkdirAdapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            ),
            baseSettings
        );
        await expect(
            mkdirEngine.createLocalDirectory(
                "DirA/SubB",
                undefined,
                mkdirAbortController.signal
            )
        ).rejects.toThrow(SyncCancelledError);
        expect(mkdirCalls).toEqual([]);

        const delFileController: AbortController = new AbortController();
        const delMutations: string[] = [];
        const delFileAdapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => true,
            remove: async (p: string): Promise<void> => {
                delMutations.push(`remove:${p}`);
            },
            stat: async (): Promise<Stat | null> => {
                delFileController.abort();
                return { ctime: t0, mtime: t0, size: 10, type: "file" };
            },
            trashLocal: async (p: string): Promise<void> => {
                delMutations.push(`trash:${p}`);
            }
        };
        const delFileEngine: SyncEngine = new SyncEngine(
            {
                adapter: delFileAdapter as DataAdapter,
                configDir: TEST_CONFIG_DIR
            } as Vault,
            {} as WebDavClient,
            new SyncStateStore(
                delFileAdapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            ),
            baseSettings
        );
        await expect(
            delFileEngine.deleteLocalItem(
                "Notes/Doc.md",
                false,
                undefined,
                delFileController.signal
            )
        ).rejects.toThrow(SyncCancelledError);
        expect(delMutations).toEqual([]);

        const delDirController: AbortController = new AbortController();
        const delDirAdapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => true,
            list: async (): Promise<ListedFiles> => {
                delDirController.abort();
                return { files: ["OldDir/Leftover.md"], folders: [] };
            },
            rmdir: async (p: string): Promise<void> => {
                delMutations.push(`rmdir:${p}`);
            },
            stat: async (): Promise<Stat | null> => ({
                ctime: t0,
                mtime: t0,
                size: 0,
                type: "folder"
            }),
            trashLocal: async (p: string): Promise<void> => {
                delMutations.push(`trash:${p}`);
            }
        };
        const delDirEngine: SyncEngine = new SyncEngine(
            {
                adapter: delDirAdapter as DataAdapter,
                configDir: TEST_CONFIG_DIR
            } as Vault,
            {} as WebDavClient,
            new SyncStateStore(
                delDirAdapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            ),
            baseSettings
        );
        await expect(
            delDirEngine.deleteLocalItem(
                "OldDir",
                true,
                undefined,
                delDirController.signal
            )
        ).rejects.toThrow(SyncCancelledError);
        expect(delMutations).toEqual([]);

        // 2. executeUpload() aborts after stat() and after readBinary() without calling uploadFile()
        const uploadMock = vi.fn();
        for (const abortStage of ["stat", "read"] as const) {
            const upController: AbortController = new AbortController();
            const upAdapter: Partial<DataAdapter> = {
                readBinary: async (): Promise<ArrayBuffer> => {
                    if (abortStage === "read") {
                        upController.abort();
                    }
                    return new Uint8Array([1, 2, 3]).buffer;
                },
                stat: async (): Promise<Stat | null> => {
                    if (abortStage === "stat") {
                        upController.abort();
                    }
                    return { ctime: t1, mtime: t1, size: 3, type: "file" };
                }
            };
            const upEngine: SyncEngine = new SyncEngine(
                {
                    adapter: upAdapter as DataAdapter,
                    configDir: TEST_CONFIG_DIR
                } as Vault,
                { uploadFile: uploadMock } as unknown as WebDavClient,
                new SyncStateStore(
                    upAdapter as DataAdapter,
                    TEST_STATE_PATH,
                    TEST_CONFIG_DIR
                ),
                baseSettings
            );
            await expect(
                upEngine.executeUpload(
                    "Notes/A.md",
                    new Map<string, LocalItem>([
                        ["Notes/A.md", makeLocal("Notes/A.md", t1, 3)]
                    ]),
                    t1,
                    1,
                    1,
                    undefined,
                    undefined,
                    upController.signal
                )
            ).rejects.toThrow(SyncCancelledError);
        }
        expect(uploadMock).not.toHaveBeenCalled();

        // 3. Late chunk onProgress callbacks in uploadContent() and downloadContent() are suppressed once signal aborts
        const progressMessages: string[] = [];
        const chunkReporter: ProgressReporter = {
            reportProgress: (msg: string): void => {
                progressMessages.push(msg);
            }
        };
        const largeBytes: ArrayBuffer = new Uint8Array(
            6 * 1024 * 1024
        ).buffer;
        const chunkProgressAdapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => true,
            readBinary: async (): Promise<ArrayBuffer> => largeBytes,
            stat: async (): Promise<Stat | null> => ({
                ctime: t1,
                mtime: t1,
                size: largeBytes.byteLength,
                type: "file"
            }),
            writeBinary: async (): Promise<void> => undefined
        };
        const upChunkController: AbortController = new AbortController();
        const dlChunkController: AbortController = new AbortController();
        const chunkProgressClient: Partial<WebDavClient> = {
            downloadFileChunked: async (
                _p: string,
                _size: number,
                onProgress?: (c: number, t: number) => void
            ): Promise<ArrayBuffer> => {
                onProgress?.(1, 6);
                dlChunkController.abort();
                onProgress?.(2, 6);
                throw new SyncCancelledError();
            },
            uploadFileChunked: async (
                _p: string,
                _content: ArrayBuffer,
                _mtime: number,
                onProgress?: (c: number, t: number) => void
            ): Promise<RemoteItem> => {
                onProgress?.(1, 6);
                upChunkController.abort();
                onProgress?.(2, 6);
                throw new SyncCancelledError();
            }
        };
        const chunkProgressEngine: SyncEngine = new SyncEngine(
            {
                adapter: chunkProgressAdapter as DataAdapter,
                configDir: TEST_CONFIG_DIR
            } as Vault,
            chunkProgressClient as WebDavClient,
            new SyncStateStore(
                chunkProgressAdapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            ),
            baseSettings,
            chunkReporter
        );
        await expect(
            chunkProgressEngine.executeUpload(
                "Large/Up.bin",
                new Map<string, LocalItem>([
                    ["Large/Up.bin", makeLocal("Large/Up.bin", t1, largeBytes.byteLength)]
                ]),
                t1,
                1,
                1,
                undefined,
                undefined,
                upChunkController.signal
            )
        ).rejects.toThrow(SyncCancelledError);
        await expect(
            chunkProgressEngine.executeDownload(
                "Large/Down.bin",
                new Map<string, RemoteItem>([
                    [
                        "Large/Down.bin",
                        makeRemote(
                            "Large/Down.bin",
                            t1,
                            largeBytes.byteLength,
                            "e-big"
                        )
                    ]
                ]),
                t1,
                1,
                1,
                undefined,
                undefined,
                dlChunkController.signal
            )
        ).rejects.toThrow(SyncCancelledError);
        expect(progressMessages.length).toBe(2);
        expect(progressMessages[0]).toContain("(1/6");
        expect(progressMessages[1]).toContain("(1/6");
        expect(progressMessages.some((m: string) => m.includes("(2/6"))).toBe(
            false
        );

        // 4. executeConflict(newest_wins) forwards signal to upload/download; executeConflict(keep_both) drains slow readBinary and skips identical-buffer upsert on abort
        const newestSettings: VaultDavSettings = {
            ...baseSettings,
            conflictStrategy: "newest_wins"
        };
        const nwPreAborted: AbortController = new AbortController();
        nwPreAborted.abort();
        const nwUploadSpy = vi.fn();
        const nwDownloadSpy = vi.fn();
        const nwEngine: SyncEngine = new SyncEngine(
            {
                adapter: chunkProgressAdapter as DataAdapter,
                configDir: TEST_CONFIG_DIR
            } as Vault,
            {
                downloadFileWithMetadata: nwDownloadSpy,
                uploadFile: nwUploadSpy
            } as unknown as WebDavClient,
            new SyncStateStore(
                chunkProgressAdapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            ),
            newestSettings
        );
        await expect(
            nwEngine.executeConflict(
                { depth: 1, isDirectory: false, path: "Note.md", type: "conflict" },
                new Map<string, LocalItem>([["Note.md", makeLocal("Note.md", t1, 5)]]),
                new Map<string, RemoteItem>([
                    ["Note.md", makeRemote("Note.md", t0, 5, "e-old")]
                ]),
                new Set<string>(["Note.md"]),
                t1,
                1,
                1,
                undefined,
                undefined,
                undefined,
                nwPreAborted.signal
            )
        ).rejects.toThrow(SyncCancelledError);
        await expect(
            nwEngine.executeConflict(
                { depth: 1, isDirectory: false, path: "Note.md", type: "conflict" },
                new Map<string, LocalItem>([["Note.md", makeLocal("Note.md", t0, 5)]]),
                new Map<string, RemoteItem>([
                    ["Note.md", makeRemote("Note.md", t1, 5, "e-new")]
                ]),
                new Set<string>(["Note.md"]),
                t1,
                1,
                1,
                undefined,
                undefined,
                undefined,
                nwPreAborted.signal
            )
        ).rejects.toThrow(SyncCancelledError);
        expect(nwUploadSpy).not.toHaveBeenCalled();
        expect(nwDownloadSpy).not.toHaveBeenCalled();

        // keep_both: drains slow readBinary via Promise.allSettled before throwing SyncCancelledError, and skips identical-buffer state upsert
        let releaseRead!: () => void;
        let readSettled: boolean = false;
        const identicalBytes: ArrayBuffer = new TextEncoder().encode("same").buffer;
        const kbController: AbortController = new AbortController();
        const kbStore: SyncStateStore = new SyncStateStore(
            { exists: async () => false } as unknown as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const kbAdapter: Partial<DataAdapter> = {
            readBinary: async (): Promise<ArrayBuffer> => {
                await new Promise<void>((resolve) => {
                    releaseRead = resolve;
                });
                readSettled = true;
                return identicalBytes;
            }
        };
        const kbEngine: SyncEngine = new SyncEngine(
            {
                adapter: kbAdapter as DataAdapter,
                configDir: TEST_CONFIG_DIR
            } as Vault,
            {
                downloadFileWithMetadata: async (): Promise<{
                    content: ArrayBuffer;
                    etag: string;
                    mtime: number;
                }> => {
                    kbController.abort();
                    return { content: identicalBytes, etag: "e-same", mtime: t1 };
                }
            } as unknown as WebDavClient,
            kbStore,
            baseSettings
        );
        let kbDone: boolean = false;
        const kbPromise: Promise<unknown> = kbEngine
            .executeConflict(
                { depth: 1, isDirectory: false, path: "Same.md", type: "conflict" },
                new Map<string, LocalItem>([["Same.md", makeLocal("Same.md", t1, 4)]]),
                new Map<string, RemoteItem>([
                    ["Same.md", makeRemote("Same.md", t1, 4, "e-same")]
                ]),
                new Set<string>(["Same.md"]),
                t1,
                1,
                1,
                undefined,
                undefined,
                undefined,
                kbController.signal
            )
            .finally(() => {
                kbDone = true;
            });
        await Promise.resolve();
        await Promise.resolve();
        expect(kbDone).toBe(false);
        expect(readSettled).toBe(false);
        releaseRead();
        await expect(kbPromise).rejects.toThrow(SyncCancelledError);
        expect(readSettled).toBe(true);
        expect(kbStore.getRecord("Same.md")).toBeUndefined();

        // 5. runSync() passes signal alongside canPruneDirectory when pruning is active, flushes target change on cancelled executePlan, and stops after aborted ensureRemoteBaseDir/load
        const targetUrl: string =
            "https://cloud.example.com/remote.php/dav/files/alice/Vault";
        const stateTextFiles: Map<string, string> = new Map<string, string>([
            [
                TEST_STATE_PATH,
                JSON.stringify({
                    records: {},
                    remoteTarget: targetUrl,
                    syncsSinceFullWalk: 2,
                    version: 1
                })
            ]
        ]);
        let stateWrites: number = 0;
        const rsAdapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> => stateTextFiles.has(p),
            list: async (): Promise<ListedFiles> => ({ files: [], folders: [] }),
            mkdir: async (): Promise<void> => undefined,
            read: async (p: string): Promise<string> => stateTextFiles.get(p) ?? "{}",
            stat: async (): Promise<Stat | null> => null,
            write: async (p: string, data: string): Promise<void> => {
                stateWrites += 1;
                stateTextFiles.set(p, data);
            }
        };
        const seenWalkOpts: Array<RemoteWalkOptions | undefined> = [];
        const rsStore: SyncStateStore = new SyncStateStore(
            rsAdapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const rsController: AbortController = new AbortController();
        const rsEngine: SyncEngine = new SyncEngine(
            {
                adapter: rsAdapter as DataAdapter,
                configDir: TEST_CONFIG_DIR
            } as Vault,
            {
                ensureRemoteBaseDir: async (): Promise<void> => undefined,
                getRemoteTarget: (): string => targetUrl,
                walkRemote: async (
                    opts?: RemoteWalkOptions
                ): Promise<RemoteItem[]> => {
                    seenWalkOpts.push(opts);
                    return [];
                }
            } as unknown as WebDavClient,
            rsStore,
            baseSettings
        );
        await rsEngine.runSync(rsController.signal);
        expect(seenWalkOpts[0]?.signal).toBeInstanceOf(AbortSignal);
        expect(seenWalkOpts[0]?.signal?.aborted).toBe(false);
        expect(typeof seenWalkOpts[0]?.canPruneDirectory).toBe("function");
        expect(typeof seenWalkOpts[0]?.onFullWalkFallback).toBe("function");

        // Target change + cancelled executePlan still flushes the new remoteTarget while leaving syncsSinceFullWalk undefined
        stateWrites = 0;
        stateTextFiles.set(
            TEST_STATE_PATH,
            JSON.stringify({
                records: {},
                remoteTarget:
                    "https://old.example.com/remote.php/dav/files/alice/Vault",
                syncsSinceFullWalk: 4,
                version: 1
            })
        );
        const targetStore: SyncStateStore = new SyncStateStore(
            rsAdapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const targetEngine: SyncEngine = new SyncEngine(
            {
                adapter: rsAdapter as DataAdapter,
                configDir: TEST_CONFIG_DIR
            } as Vault,
            {
                ensureRemoteBaseDir: async (): Promise<void> => undefined,
                getRemoteTarget: (): string => targetUrl,
                walkRemote: async (): Promise<RemoteItem[]> => []
            } as unknown as WebDavClient,
            targetStore,
            baseSettings
        );
        vi.spyOn(targetEngine, "executePlan").mockResolvedValueOnce({
            cancelled: true,
            conflictsResolved: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            downloaded: 0,
            errors: [],
            events: [],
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
            timestamp: t1,
            uploaded: 0
        });
        const targetRes: SyncResult = await targetEngine.runSync(
            new AbortController().signal
        );
        expect(targetRes.cancelled).toBe(true);
        expect(stateWrites).toBe(1);
        expect(targetStore.getRemoteTarget()).toBe(targetUrl);
        expect(targetStore.getSyncsSinceFullWalk()).toBeUndefined();

        // Pre-plan abort during ensureRemoteBaseDir or stateStore.load skips later discovery stages
        const ensureAbortController: AbortController = new AbortController();
        const walkSpy = vi.fn().mockResolvedValue([]);
        const loadSpy = vi.fn().mockResolvedValue({ records: {}, version: 1 });
        const ensureAbortEngine: SyncEngine = new SyncEngine(
            {
                adapter: rsAdapter as DataAdapter,
                configDir: TEST_CONFIG_DIR
            } as Vault,
            {
                ensureRemoteBaseDir: async (): Promise<void> => {
                    ensureAbortController.abort();
                },
                getRemoteTarget: (): string => targetUrl,
                walkRemote: walkSpy
            } as unknown as WebDavClient,
            { load: loadSpy } as unknown as SyncStateStore,
            baseSettings
        );
        await expect(
            ensureAbortEngine.runSync(ensureAbortController.signal)
        ).rejects.toThrow(SyncCancelledError);
        expect(loadSpy).not.toHaveBeenCalled();
        expect(walkSpy).not.toHaveBeenCalled();

        const loadAbortController: AbortController = new AbortController();
        const loadAbortEngine: SyncEngine = new SyncEngine(
            {
                adapter: rsAdapter as DataAdapter,
                configDir: TEST_CONFIG_DIR
            } as Vault,
            {
                ensureRemoteBaseDir: async (): Promise<void> => undefined,
                getRemoteTarget: (): string => targetUrl,
                walkRemote: walkSpy
            } as unknown as WebDavClient,
            {
                load: async (): Promise<{
                    records: Record<string, SyncStateRecord>;
                    version: number;
                }> => {
                    loadAbortController.abort();
                    return { records: {}, version: 1 };
                }
            } as unknown as SyncStateStore,
            baseSettings
        );
        await expect(
            loadAbortEngine.runSync(loadAbortController.signal)
        ).rejects.toThrow(SyncCancelledError);
        expect(walkSpy).not.toHaveBeenCalled();
    });

    it("invokes onLocalMutation on local directory creation, downloads, deletions, and conflict writes", async () => {
        const t0: number = 1_728_928_000_000;
        const files: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>([
            ["Notes/conflict.md", new TextEncoder().encode("local-v").buffer],
            ["Notes/to-delete.md", new TextEncoder().encode("del").buffer]
        ]);
        const dirs: Set<string> = new Set<string>(["Notes"]);
        const mutations: string[] = [];
        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                files.has(p) || dirs.has(p),
            list: async (): Promise<ListedFiles> => ({ files: [], folders: [] }),
            mkdir: async (p: string): Promise<void> => {
                dirs.add(p);
            },
            read: async (): Promise<string> => "{}",
            readBinary: async (p: string): Promise<ArrayBuffer> =>
                files.get(p) ?? new ArrayBuffer(0),
            remove: async (p: string): Promise<void> => {
                files.delete(p);
            },
            rmdir: async (p: string): Promise<void> => {
                dirs.delete(p);
            },
            stat: async (p: string): Promise<Stat | null> => {
                if (dirs.has(p)) {
                    return { ctime: t0, mtime: t0, size: 0, type: "folder" };
                }
                const buf: ArrayBuffer | undefined = files.get(p);
                if (buf !== undefined) {
                    return {
                        ctime: t0,
                        mtime: t0,
                        size: buf.byteLength,
                        type: "file"
                    };
                }
                return null;
            },
            write: async (): Promise<void> => undefined,
            writeBinary: async (p: string, data: ArrayBuffer): Promise<void> => {
                files.set(p, data);
            }
        };
        const settings: VaultDavSettings = {
            appPasswordSecret: "vaultdav-app-password",
            chunkSizeMB: 10,
            chunkingThresholdMB: 90,
            conflictStrategy: "keep_both",
            enableRealtimeSync: false,
            ignorePatterns: "",
            massDeleteFileThreshold: 50,
            massDeletePercentThreshold: 10,
            maxFileSizeMB: 0,
            pauseAutoSyncOnLowBattery: false,
            realtimeDebounceSeconds: 5,
            remoteBaseDir: "Vault",
            resumeSyncCooldownSeconds: 60,
            serverTarget: "nextcloud",
            startupSyncDelaySeconds: 5,
            syncConfigAppearance: false,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false,
            syncDirection: "bidirectional",
            syncInterval: 0,
            syncLogRetentionDays: 30,
            syncOnReconnect: false,
            syncOnResume: false,
            syncOnStartup: false,
            syncOnlyOnWifi: false,
            url: "https://cloud.example.com",
            username: "alice"
        };
        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const engine: SyncEngine = new SyncEngine(
            {
                adapter: adapter as DataAdapter,
                configDir: TEST_CONFIG_DIR
            } as Vault,
            {
                downloadFileWithMetadata: async (): Promise<{
                    content: ArrayBuffer;
                    etag: string;
                    mtime: number;
                }> => ({
                    content: new TextEncoder().encode("remote-v").buffer,
                    etag: "etag-r",
                    mtime: t0 + 2000
                }),
                uploadFile: async (
                    path: string,
                    content: ArrayBuffer,
                    mtime: number
                ): Promise<RemoteItem> =>
                    makeRemote(path, mtime, content.byteLength, "etag-c")
            } as unknown as WebDavClient,
            stateStore,
            settings,
            null,
            (mutatedPath: string): void => {
                mutations.push(mutatedPath);
            }
        );

        await engine.createLocalDirectory("NewDir/SubDir");
        await engine.executeDownload(
            "Notes/fresh.md",
            new Map<string, RemoteItem>([
                ["Notes/fresh.md", makeRemote("Notes/fresh.md", t0, 8, "etag-r")]
            ]),
            t0
        );
        await engine.deleteLocalItem("Notes/to-delete.md", false);
        const outcome = await engine.executeConflict(
            {
                depth: 2,
                isDirectory: false,
                path: "Notes/conflict.md",
                type: "conflict"
            },
            new Map<string, LocalItem>([
                ["Notes/conflict.md", makeLocal("Notes/conflict.md", t0, 7)]
            ]),
            new Map<string, RemoteItem>([
                [
                    "Notes/conflict.md",
                    makeRemote("Notes/conflict.md", t0 + 2000, 8, "etag-r")
                ]
            ]),
            new Set<string>(["Notes/conflict.md"]),
            t0
        );

        expect(mutations).toContain("NewDir");
        expect(mutations).toContain("NewDir/SubDir");
        expect(mutations).toContain("Notes/fresh.md");
        expect(mutations).toContain("Notes/to-delete.md");
        expect(outcome?.conflictCopyPath).toBeDefined();
        expect(mutations).toContain(outcome?.conflictCopyPath);
        expect(mutations).toContain("Notes/conflict.md");
    });

    it("executes runTargetedSync for uploads, deduplicated ancestor MKCOL, skips, downloads, conflicts, and folder ETag tainting", async () => {
        const t0: number = 1_728_928_000_000;
        const t1: number = 1_728_929_000_000;
        const targetUrl: string =
            "https://cloud.example.com/remote.php/dav/files/alice/Vault";
        const files: Map<string, { buf: ArrayBuffer; mtime: number }> = new Map([
            [
                "Deep/Sub/a.md",
                { buf: new TextEncoder().encode("file-a").buffer, mtime: t1 }
            ],
            [
                "Deep/Sub/b.md",
                { buf: new TextEncoder().encode("file-b").buffer, mtime: t1 }
            ],
            [
                "Synced/unchanged.md",
                { buf: new TextEncoder().encode("same").buffer, mtime: t0 }
            ],
            [
                "Synced/remote-newer.md",
                { buf: new TextEncoder().encode("old").buffer, mtime: t0 }
            ],
            [
                "Synced/tracked-conflict.md",
                { buf: new TextEncoder().encode("local-edit").buffer, mtime: t1 }
            ],
            [
                "Synced/untracked-equal.md",
                { buf: new TextEncoder().encode("match").buffer, mtime: t0 }
            ],
            [
                "Synced/untracked-diff.md",
                { buf: new TextEncoder().encode("local-untracked").buffer, mtime: t1 }
            ]
        ]);
        const dirs: Set<string> = new Set<string>([
            "Deep",
            "Deep/Sub",
            "Synced"
        ]);
        const textFiles: Map<string, string> = new Map<string, string>([
            [
                TEST_STATE_PATH,
                JSON.stringify({
                    records: {
                        Synced: makeState("Synced", t0, t0, 0, "dir-etag-1", true),
                        "Synced/remote-newer.md": makeState(
                            "Synced/remote-newer.md",
                            t0,
                            t0,
                            3,
                            "etag-old"
                        ),
                        "Synced/tracked-conflict.md": makeState(
                            "Synced/tracked-conflict.md",
                            t0,
                            t0,
                            4,
                            "etag-base"
                        ),
                        "Synced/unchanged.md": makeState(
                            "Synced/unchanged.md",
                            t0,
                            t0,
                            4,
                            "etag-same"
                        )
                    },
                    remoteTarget: targetUrl,
                    syncsSinceFullWalk: 3,
                    version: 1
                })
            ]
        ]);
        const existingConflictSibling: string = util.getConflictPath(
            "Synced/untracked-diff.md",
            t1
        );
        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                textFiles.has(p) || files.has(p) || dirs.has(p),
            list: async (dir: string): Promise<ListedFiles> => {
                if (dir === "Synced") {
                    return {
                        files: [existingConflictSibling],
                        folders: []
                    };
                }
                return { files: [], folders: [] };
            },
            mkdir: async (p: string): Promise<void> => {
                dirs.add(p);
            },
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "{}",
            readBinary: async (p: string): Promise<ArrayBuffer> =>
                files.get(p)?.buf ?? new ArrayBuffer(0),
            stat: async (p: string): Promise<Stat | null> => {
                if (dirs.has(p)) {
                    return { ctime: t0, mtime: t0, size: 0, type: "folder" };
                }
                const entry = files.get(p);
                if (entry !== undefined) {
                    return {
                        ctime: entry.mtime,
                        mtime: entry.mtime,
                        size: entry.buf.byteLength,
                        type: "file"
                    };
                }
                return null;
            },
            write: async (p: string, data: string): Promise<void> => {
                textFiles.set(p, data);
            },
            writeBinary: async (p: string, data: ArrayBuffer): Promise<void> => {
                files.set(p, { buf: data, mtime: t1 });
            }
        };

        const mkcolCalls: string[] = [];
        const uploadedPaths: string[] = [];
        const downloadedPaths: string[] = [];
        const remoteMap: Map<string, RemoteItem> = new Map<string, RemoteItem>([
            [
                "Synced/unchanged.md",
                makeRemote("Synced/unchanged.md", t0, 4, "etag-same")
            ],
            [
                "Synced/remote-newer.md",
                makeRemote("Synced/remote-newer.md", t1, 10, "etag-new")
            ],
            [
                "Synced/tracked-conflict.md",
                makeRemote("Synced/tracked-conflict.md", t1, 11, "etag-remote-edit")
            ],
            [
                "Synced/untracked-equal.md",
                makeRemote("Synced/untracked-equal.md", t0, 5, "etag-eq")
            ],
            [
                "Synced/untracked-diff.md",
                makeRemote("Synced/untracked-diff.md", t1, 12, "etag-remote-diff")
            ]
        ]);
        const mutations: string[] = [];
        const settings: VaultDavSettings = {
            appPasswordSecret: "vaultdav-app-password",
            chunkSizeMB: 10,
            chunkingThresholdMB: 90,
            conflictStrategy: "keep_both",
            enableRealtimeSync: true,
            ignorePatterns: "",
            massDeleteFileThreshold: 50,
            massDeletePercentThreshold: 10,
            maxFileSizeMB: 0,
            pauseAutoSyncOnLowBattery: false,
            realtimeDebounceSeconds: 5,
            remoteBaseDir: "Vault",
            resumeSyncCooldownSeconds: 60,
            serverTarget: "nextcloud",
            startupSyncDelaySeconds: 5,
            syncConfigAppearance: false,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false,
            syncDirection: "bidirectional",
            syncInterval: 0,
            syncLogRetentionDays: 30,
            syncOnReconnect: false,
            syncOnResume: false,
            syncOnStartup: false,
            syncOnlyOnWifi: false,
            url: "https://cloud.example.com",
            username: "alice"
        };
        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const engine: SyncEngine = new SyncEngine(
            {
                adapter: adapter as DataAdapter,
                configDir: TEST_CONFIG_DIR
            } as Vault,
            {
                createDirectory: async (path: string): Promise<void> => {
                    mkcolCalls.push(path);
                },
                downloadFileWithMetadata: async (
                    path: string
                ): Promise<{
                    content: ArrayBuffer;
                    etag: string;
                    mtime: number;
                }> => {
                    downloadedPaths.push(path);
                    return {
                        content: new TextEncoder().encode(`remote-${path}`).buffer,
                        etag: remoteMap.get(path)?.etag ?? "etag-dl",
                        mtime: t1
                    };
                },
                ensureRemoteBaseDir: async (): Promise<void> => undefined,
                getRemoteTarget: (): string => targetUrl,
                statRemote: async (path: string): Promise<RemoteItem | null> =>
                    remoteMap.get(path) ?? null,
                uploadFile: async (
                    path: string,
                    content: ArrayBuffer,
                    mtime: number
                ): Promise<RemoteItem> => {
                    uploadedPaths.push(path);
                    return makeRemote(path, mtime, content.byteLength, `etag-up-${path}`);
                }
            } as unknown as WebDavClient,
            stateStore,
            settings,
            null,
            (mutatedPath: string): void => {
                mutations.push(mutatedPath);
            }
        );

        const nowSpy = vi.spyOn(Date, "now").mockReturnValue(t1);
        try {
            const batch: QueuedVaultEvent[] = [
                { isDirectory: false, path: "Deep/Sub/a.md", timestamp: t1, type: "create" },
                { isDirectory: false, path: "Deep/Sub/b.md", timestamp: t1, type: "create" },
                { isDirectory: false, path: "Synced/unchanged.md", timestamp: t1, type: "modify" },
                { isDirectory: false, path: "Synced/remote-newer.md", timestamp: t1, type: "modify" },
                { isDirectory: false, path: "Synced/tracked-conflict.md", timestamp: t1, type: "modify" },
                { isDirectory: false, path: "Synced/untracked-equal.md", timestamp: t1, type: "create" },
                { isDirectory: false, path: "Synced/untracked-diff.md", timestamp: t1, type: "create" }
            ];
            const res: SyncResult = await engine.runTargetedSync(batch);
            expect(res.errors).toEqual([]);
            expect(res.uploaded).toBe(2);
            expect(res.downloaded).toBe(1);
            expect(res.conflictsResolved).toBe(2);
            expect(res.summary.dirsCreatedRemote).toBe(2);
            // Concurrent ancestor MKCOL calls for Deep and Deep/Sub happen exactly once each
            expect(mkcolCalls.filter((p: string) => p === "Deep")).toHaveLength(1);
            expect(mkcolCalls.filter((p: string) => p === "Deep/Sub")).toHaveLength(1);
            expect(uploadedPaths).toContain("Deep/Sub/a.md");
            expect(uploadedPaths).toContain("Deep/Sub/b.md");
            expect(uploadedPaths).not.toContain("Synced/unchanged.md");
            expect(downloadedPaths).toContain("Synced/remote-newer.md");

            // Untracked metadata-equal refreshed state without uploading/downloading
            expect(stateStore.getRecord("Synced/untracked-equal.md")?.etag).toBe("etag-eq");
            // Sibling conflict copy avoided colliding with existingConflictSibling
            const untrackedConflictEvent = res.events.find(
                (evt: SyncLogEvent) =>
                    evt.kind === "conflict" && evt.path === "Synced/untracked-diff.md"
            );
            expect(untrackedConflictEvent?.conflictCopyPath).toBeDefined();
            expect(untrackedConflictEvent?.conflictCopyPath).not.toBe(
                existingConflictSibling
            );
            // Folder ETag on Synced was tainted (cleared to "") after conflict upload
            expect(stateStore.getRecord("Synced")?.etag).toBe("");
            // syncsSinceFullWalk must remain untouched
            expect(stateStore.getSyncsSinceFullWalk()).toBe(3);
            // onLocalMutation fired for downloaded and conflict-written files
            expect(mutations).toContain("Synced/remote-newer.md");
            expect(mutations).toContain("Synced/tracked-conflict.md");
        } finally {
            nowSpy.mockRestore();
        }
    });

    it("protects deletes, non-empty remote directories, type mismatches, and resets on remoteTarget drift in runTargetedSync", async () => {
        const t0: number = 1_728_928_000_000;
        const t1: number = 1_728_929_000_000;
        const targetUrl: string =
            "https://cloud.example.com/remote.php/dav/files/alice/Vault";
        const localFiles: Set<string> = new Set<string>(["still-here.md", "type-flip.md"]);
        const textFiles: Map<string, string> = new Map<string, string>([
            [
                TEST_STATE_PATH,
                JSON.stringify({
                    records: {
                        "DirNonEmpty": makeState("DirNonEmpty", t0, t0, 0, "etag-d1", true),
                        "DirPruneHasChild": makeState("DirPruneHasChild", t0, t0, 0, "etag-d2", true),
                        "DirPruneHasChild/child.md": makeState("DirPruneHasChild/child.md", t0, t0, 5, "etag-c"),
                        "deleted-clean.md": makeState("deleted-clean.md", t0, t0, 5, "etag-1"),
                        "deleted-remote-mod.md": makeState("deleted-remote-mod.md", t0, t0, 5, "etag-old"),
                        "still-here.md": makeState("still-here.md", t0, t0, 5, "etag-keep")
                    },
                    remoteTarget: targetUrl,
                    syncsSinceFullWalk: 4,
                    version: 1
                })
            ]
        ]);
        const downloadedFiles: string[] = [];
        const deletedRemoteCalls: Array<{ isDir: boolean; path: string }> = [];
        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                textFiles.has(p) || localFiles.has(p),
            mkdir: async (): Promise<void> => undefined,
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "{}",
            stat: async (p: string): Promise<Stat | null> =>
                localFiles.has(p)
                    ? { ctime: t1, mtime: t1, size: 10, type: "file" }
                    : null,
            write: async (p: string, data: string): Promise<void> => {
                textFiles.set(p, data);
            },
            writeBinary: async (p: string): Promise<void> => {
                localFiles.add(p);
            }
        };
        const settings: VaultDavSettings = {
            appPasswordSecret: "vaultdav-app-password",
            chunkSizeMB: 10,
            chunkingThresholdMB: 90,
            conflictStrategy: "keep_both",
            enableRealtimeSync: true,
            ignorePatterns: "",
            massDeleteFileThreshold: 50,
            massDeletePercentThreshold: 10,
            maxFileSizeMB: 0,
            pauseAutoSyncOnLowBattery: false,
            realtimeDebounceSeconds: 5,
            remoteBaseDir: "Vault",
            resumeSyncCooldownSeconds: 60,
            serverTarget: "nextcloud",
            startupSyncDelaySeconds: 5,
            syncConfigAppearance: false,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false,
            syncDirection: "bidirectional",
            syncInterval: 0,
            syncLogRetentionDays: 30,
            syncOnReconnect: false,
            syncOnResume: false,
            syncOnStartup: false,
            syncOnlyOnWifi: false,
            url: "https://cloud.example.com",
            username: "alice"
        };
        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const engine: SyncEngine = new SyncEngine(
            {
                adapter: adapter as DataAdapter,
                configDir: TEST_CONFIG_DIR
            } as Vault,
            {
                deleteItem: async (path: string, isDir: boolean): Promise<void> => {
                    deletedRemoteCalls.push({ isDir, path });
                    if (path === "DirNonEmpty") {
                        throw new Error("ENOTEMPTY: Remote directory not empty: DirNonEmpty");
                    }
                },
                downloadFileWithMetadata: async (path: string) => {
                    downloadedFiles.push(path);
                    return {
                        content: new TextEncoder().encode("remote-edited").buffer,
                        etag: "etag-remote-edited",
                        mtime: t1
                    };
                },
                ensureRemoteBaseDir: async (): Promise<void> => undefined,
                getRemoteTarget: (): string => targetUrl,
                statRemote: async (path: string): Promise<RemoteItem | null> => {
                    if (path === "deleted-clean.md") {
                        return makeRemote(path, t0, 5, "etag-1");
                    }
                    if (path === "deleted-remote-mod.md") {
                        return makeRemote(path, t1, 13, "etag-remote-edited");
                    }
                    if (path === "DirNonEmpty") {
                        return makeRemote(path, t0, 0, "etag-d1", true);
                    }
                    if (path === "type-flip.md") {
                        return makeRemote(path, t0, 0, "etag-dir", true);
                    }
                    return null;
                }
            } as unknown as WebDavClient,
            stateStore,
            settings
        );

        const res: SyncResult = await engine.runTargetedSync([
            { isDirectory: false, path: "still-here.md", timestamp: t1, type: "delete" },
            { isDirectory: false, path: "untracked.md", timestamp: t1, type: "delete" },
            { isDirectory: false, path: "deleted-clean.md", timestamp: t1, type: "delete" },
            { isDirectory: false, path: "deleted-remote-mod.md", timestamp: t1, type: "delete" },
            { isDirectory: true, path: "DirNonEmpty", timestamp: t1, type: "delete" },
            { isDirectory: true, path: "DirPruneHasChild", timestamp: t1, type: "delete" },
            { isDirectory: false, path: "type-flip.md", timestamp: t1, type: "modify" }
        ]);

        expect(res.deletedRemote).toBe(1);
        expect(res.downloaded).toBe(1);
        expect(downloadedFiles).toEqual(["deleted-remote-mod.md"]);
        expect(deletedRemoteCalls).toEqual([
            { isDir: false, path: "deleted-clean.md" },
            { isDir: true, path: "DirNonEmpty" }
        ]);
        expect(res.errors).toHaveLength(1);
        expect(res.errors[0]).toContain("ENOTEMPTY");
        expect(res.summary.warnings).toBe(1);
        expect(stateStore.getRecord("deleted-clean.md")).toBeUndefined();
        // DirPruneHasChild retained because tracked child remains
        expect(stateStore.getRecord("DirPruneHasChild")).toBeDefined();

        // Remote target drift resets state before processing events, preventing stale remote deletes
        const driftDeleteSpy = vi.fn();
        const driftStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const driftEngine: SyncEngine = new SyncEngine(
            {
                adapter: adapter as DataAdapter,
                configDir: TEST_CONFIG_DIR
            } as Vault,
            {
                deleteItem: driftDeleteSpy,
                ensureRemoteBaseDir: async (): Promise<void> => undefined,
                getRemoteTarget: (): string =>
                    "https://new-server.example.com/remote.php/dav/files/alice/Vault",
                statRemote: async (): Promise<RemoteItem | null> =>
                    makeRemote("still-here.md", t0, 5, "etag-keep")
            } as unknown as WebDavClient,
            driftStore,
            settings
        );
        localFiles.delete("still-here.md");
        const driftRes: SyncResult = await driftEngine.runTargetedSync([
            { isDirectory: false, path: "still-here.md", timestamp: t1, type: "delete" }
        ]);
        expect(driftDeleteSpy).not.toHaveBeenCalled();
        expect(driftRes.summary.warnings).toBe(1);
        expect(driftStore.getRemoteTarget()).toBe(
            "https://new-server.example.com/remote.php/dav/files/alice/Vault"
        );
        expect(driftStore.getSyncsSinceFullWalk()).toBeUndefined();
    });

    it("handles atomic MOVE, directory prefix migration, safe rename fallbacks, case-only renames, and AbortSignal cancellation", async () => {
        const t0: number = 1_728_928_000_000;
        const t1: number = 1_728_929_000_000;
        const targetUrl: string =
            "https://cloud.example.com/remote.php/dav/files/alice/Vault";
        const files: Map<string, { buf: ArrayBuffer; mtime: number }> = new Map([
            ["NewDir/child.md", { buf: new TextEncoder().encode("c1").buffer, mtime: t0 }],
            ["NewDir/edited.md", { buf: new TextEncoder().encode("c2-mod").buffer, mtime: t1 }],
            ["Archive/moved.md", { buf: new TextEncoder().encode("orig").buffer, mtime: t0 }],
            ["fallback-new.md", { buf: new TextEncoder().encode("local-new").buffer, mtime: t1 }],
            ["CaseNote.md", { buf: new TextEncoder().encode("case-edit").buffer, mtime: t1 }]
        ]);
        const dirs: Set<string> = new Set<string>(["NewDir", "Archive"]);
        const textFiles: Map<string, string> = new Map<string, string>([
            [
                TEST_STATE_PATH,
                JSON.stringify({
                    records: {
                        OldDir: makeState("OldDir", t0, t0, 0, "etag-olddir", true),
                        "OldDir/child.md": makeState("OldDir/child.md", t0, t0, 2, "etag-c1"),
                        "OldDir/edited.md": makeState("OldDir/edited.md", t0, t0, 2, "etag-c2"),
                        "casenote.md": makeState("casenote.md", t0, t0, 4, "etag-case"),
                        "fallback-old.md": makeState("fallback-old.md", t0, t0, 4, "etag-fb"),
                        "orig.md": makeState("orig.md", t0, t0, 4, "etag-orig")
                    },
                    remoteTarget: targetUrl,
                    version: 1
                })
            ]
        ]);
        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                textFiles.has(p) || files.has(p) || dirs.has(p),
            mkdir: async (p: string): Promise<void> => {
                dirs.add(p);
            },
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "{}",
            readBinary: async (p: string): Promise<ArrayBuffer> =>
                files.get(p)?.buf ?? new ArrayBuffer(0),
            stat: async (p: string): Promise<Stat | null> => {
                if (dirs.has(p)) {
                    return { ctime: t0, mtime: t0, size: 0, type: "folder" };
                }
                const entry = files.get(p);
                return entry !== undefined
                    ? {
                          ctime: entry.mtime,
                          mtime: entry.mtime,
                          size: entry.buf.byteLength,
                          type: "file"
                      }
                    : null;
            },
            write: async (p: string, data: string): Promise<void> => {
                textFiles.set(p, data);
            },
            writeBinary: async (p: string, data: ArrayBuffer): Promise<void> => {
                files.set(p, { buf: data, mtime: t1 });
            }
        };
        const moveCalls: Array<{ dest: string; isDir: boolean; src: string }> = [];
        const deleteCalls: string[] = [];
        const uploadCalls: string[] = [];
        const downloadCalls: string[] = [];
        const settings: VaultDavSettings = {
            appPasswordSecret: "vaultdav-app-password",
            chunkSizeMB: 10,
            chunkingThresholdMB: 90,
            conflictStrategy: "keep_both",
            enableRealtimeSync: true,
            ignorePatterns: "",
            massDeleteFileThreshold: 50,
            massDeletePercentThreshold: 10,
            maxFileSizeMB: 0,
            pauseAutoSyncOnLowBattery: false,
            realtimeDebounceSeconds: 5,
            remoteBaseDir: "Vault",
            resumeSyncCooldownSeconds: 60,
            serverTarget: "nextcloud",
            startupSyncDelaySeconds: 5,
            syncConfigAppearance: false,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false,
            syncDirection: "bidirectional",
            syncInterval: 0,
            syncLogRetentionDays: 30,
            syncOnReconnect: false,
            syncOnResume: false,
            syncOnStartup: false,
            syncOnlyOnWifi: false,
            url: "https://cloud.example.com",
            username: "alice"
        };
        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const engine: SyncEngine = new SyncEngine(
            {
                adapter: adapter as DataAdapter,
                configDir: TEST_CONFIG_DIR
            } as Vault,
            {
                createDirectory: async (): Promise<void> => undefined,
                deleteItem: async (path: string): Promise<void> => {
                    deleteCalls.push(path);
                },
                downloadFileWithMetadata: async (path: string) => {
                    downloadCalls.push(path);
                    return {
                        content: new TextEncoder().encode("remote-saved").buffer,
                        etag: "etag-remote-saved",
                        mtime: t1
                    };
                },
                ensureRemoteBaseDir: async (): Promise<void> => undefined,
                getRemoteTarget: (): string => targetUrl,
                moveItem: async (
                    src: string,
                    dest: string,
                    isDir: boolean
                ): Promise<boolean> => {
                    moveCalls.push({ dest, isDir, src });
                    return true;
                },
                statRemote: async (path: string): Promise<RemoteItem | null> => {
                    if (path === "OldDir") {
                        return makeRemote("OldDir", t0, 0, "etag-olddir", true);
                    }
                    if (path === "NewDir/edited.md") {
                        return makeRemote("NewDir/edited.md", t0, 2, "etag-c2");
                    }
                    if (path === "orig.md") {
                        return makeRemote("orig.md", t0, 4, "etag-orig");
                    }
                    if (path === "Archive/moved.md") {
                        return moveCalls.some((c) => c.dest === "Archive/moved.md")
                            ? makeRemote("Archive/moved.md", t0, 4, "etag-moved")
                            : null;
                    }
                    if (path === "fallback-old.md") {
                        // Remotely modified -> MOVE unsafe -> fallback uploads new and downloads old!
                        return makeRemote("fallback-old.md", t1, 12, "etag-remote-saved");
                    }
                    if (path === "casenote.md") {
                        return makeRemote("casenote.md", t0, 4, "etag-case");
                    }
                    return null;
                },
                uploadFile: async (
                    path: string,
                    content: ArrayBuffer,
                    mtime: number
                ): Promise<RemoteItem> => {
                    uploadCalls.push(path);
                    return makeRemote(path, mtime, content.byteLength, `etag-up-${path}`);
                }
            } as unknown as WebDavClient,
            stateStore,
            settings
        );

        const res: SyncResult = await engine.runTargetedSync([
            {
                isDirectory: true,
                oldPath: "OldDir",
                path: "NewDir",
                timestamp: t1,
                type: "rename"
            },
            {
                isDirectory: false,
                oldPath: "OldDir/child.md",
                path: "NewDir/child.md",
                timestamp: t1,
                type: "rename"
            },
            {
                hasLocalModification: true,
                isDirectory: false,
                oldPath: "OldDir/edited.md",
                path: "NewDir/edited.md",
                timestamp: t1,
                type: "rename"
            },
            {
                isDirectory: false,
                oldPath: "orig.md",
                path: "Archive/moved.md",
                timestamp: t1,
                type: "rename"
            },
            {
                isDirectory: false,
                oldPath: "fallback-old.md",
                path: "fallback-new.md",
                timestamp: t1,
                type: "rename"
            },
            {
                hasLocalModification: true,
                isDirectory: false,
                oldPath: "casenote.md",
                path: "CaseNote.md",
                timestamp: t1,
                type: "rename"
            }
        ]);

        expect(res.errors).toEqual([]);
        // Directory MOVE happened once; child rename was deduplicated; modified child was uploaded
        expect(moveCalls).toEqual([
            { dest: "NewDir", isDir: true, src: "OldDir" },
            { dest: "Archive/moved.md", isDir: false, src: "orig.md" }
        ]);
        expect(stateStore.getRecord("OldDir")).toBeUndefined();
        expect(stateStore.getRecord("NewDir")?.isDirectory).toBe(true);
        expect(stateStore.getRecord("NewDir/child.md")?.etag).toBe("etag-c1");
        expect(stateStore.getRecord("Archive/moved.md")?.etag).toBe("etag-moved");
        expect(uploadCalls).toContain("NewDir/edited.md");
        expect(uploadCalls).toContain("fallback-new.md");
        expect(uploadCalls).toContain("CaseNote.md");
        // fallback-old.md was remotely modified so it was downloaded instead of deleted
        expect(downloadCalls).toEqual(["fallback-old.md"]);
        // Case-only fallback rename cleans up stale old case on case-sensitive remote without self-deleting new case or removing state
        expect(deleteCalls).toContain("casenote.md");
        expect(deleteCalls).not.toContain("CaseNote.md");
        expect(stateStore.getRecord("CaseNote.md")?.etag).toBe("etag-up-CaseNote.md");

        // Post-MOVE cancellation commits stateStore move before returning cancelled: true
        const cancelController: AbortController = new AbortController();
        const cancelStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        textFiles.set(
            TEST_STATE_PATH,
            JSON.stringify({
                records: {
                    "post-move-old.md": makeState("post-move-old.md", t0, t0, 4, "etag-pm")
                },
                remoteTarget: targetUrl,
                version: 1
            })
        );
        files.set("post-move-new.md", {
            buf: new TextEncoder().encode("data").buffer,
            mtime: t0
        });
        const cancelEngine: SyncEngine = new SyncEngine(
            {
                adapter: adapter as DataAdapter,
                configDir: TEST_CONFIG_DIR
            } as Vault,
            {
                ensureRemoteBaseDir: async (): Promise<void> => undefined,
                getRemoteTarget: (): string => targetUrl,
                moveItem: async (): Promise<boolean> => true,
                statRemote: async (path: string): Promise<RemoteItem | null> => {
                    if (path === "post-move-old.md") {
                        return makeRemote("post-move-old.md", t0, 4, "etag-pm");
                    }
                    if (path === "post-move-new.md" && !cancelController.signal.aborted) {
                        // First probe before MOVE -> null; second probe after MOVE -> abort!
                        if (postMoveProbeCount === 0) {
                            postMoveProbeCount += 1;
                            return null;
                        }
                        cancelController.abort();
                        throw new SyncCancelledError();
                    }
                    return null;
                }
            } as unknown as WebDavClient,
            cancelStore,
            settings
        );
        let postMoveProbeCount: number = 0;
        const cancelRes: SyncResult = await cancelEngine.runTargetedSync(
            [
                {
                    isDirectory: false,
                    oldPath: "post-move-old.md",
                    path: "post-move-new.md",
                    timestamp: t1,
                    type: "rename"
                }
            ],
            cancelController.signal
        );
        expect(cancelRes.cancelled).toBe(true);
        expect(cancelStore.getRecord("post-move-old.md")).toBeUndefined();
        expect(cancelStore.getRecord("post-move-new.md")?.etag).toBe("etag-pm");
    });

    it("enforces 4-phase directory ordering, fallback directory rename deletes, empty/pre-aborted early returns, and Stat numeric clamping in runTargetedSync", async () => {
        const t0: number = 1_728_928_000_000;
        const t1: number = 1_728_929_000_000;
        const targetUrl: string =
            "https://cloud.example.com/remote.php/dav/files/alice/Vault";
        const operationLog: string[] = [];
        const files: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>([
            ["NewParent/Sub/item.md", new TextEncoder().encode("item").buffer],
            ["nan-stat.md", new TextEncoder().encode("abc").buffer]
        ]);
        const dirs: Set<string> = new Set<string>([
            "NewParent",
            "NewParent/Sub",
            "MovedDest"
        ]);
        const textFiles: Map<string, string> = new Map<string, string>([
            [
                TEST_STATE_PATH,
                JSON.stringify({
                    records: {
                        MovedSrc: makeState("MovedSrc", t0, t0, 0, "etag-ms", true),
                        "MovedSrc/f.md": makeState("MovedSrc/f.md", t0, t0, 2, "etag-mf"),
                        "OldTree": makeState("OldTree", t0, t0, 0, "etag-ot", true),
                        "OldTree/Nested": makeState("OldTree/Nested", t0, t0, 0, "etag-on", true),
                        "OldTree/Nested/gone.md": makeState("OldTree/Nested/gone.md", t0, t0, 3, "etag-og"),
                        "vanished-old.md": makeState("vanished-old.md", t0, t0, 3, "etag-vo")
                    },
                    remoteTarget: targetUrl,
                    version: 1
                })
            ]
        ]);
        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                textFiles.has(p) || files.has(p) || dirs.has(p),
            mkdir: async (p: string): Promise<void> => {
                dirs.add(p);
            },
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "{}",
            readBinary: async (p: string): Promise<ArrayBuffer> =>
                files.get(p) ?? new ArrayBuffer(0),
            stat: async (p: string): Promise<Stat | null> => {
                if (dirs.has(p)) {
                    return { ctime: t0, mtime: t0, size: 0, type: "folder" };
                }
                if (p === "nan-stat.md") {
                    return {
                        ctime: Number.NaN,
                        mtime: Number.NaN,
                        size: Number.NaN,
                        type: "file"
                    };
                }
                const buf: ArrayBuffer | undefined = files.get(p);
                return buf !== undefined
                    ? {
                          ctime: t1,
                          mtime: t1,
                          size: buf.byteLength,
                          type: "file"
                      }
                    : null;
            },
            write: async (p: string, data: string): Promise<void> => {
                textFiles.set(p, data);
            }
        };
        const settings: VaultDavSettings = {
            appPasswordSecret: "vaultdav-app-password",
            chunkSizeMB: 10,
            chunkingThresholdMB: 90,
            conflictStrategy: "newest_wins",
            enableRealtimeSync: true,
            ignorePatterns: "",
            massDeleteFileThreshold: 50,
            massDeletePercentThreshold: 10,
            maxFileSizeMB: 0,
            pauseAutoSyncOnLowBattery: false,
            realtimeDebounceSeconds: 5,
            remoteBaseDir: "Vault",
            resumeSyncCooldownSeconds: 60,
            serverTarget: "nextcloud",
            startupSyncDelaySeconds: 5,
            syncConfigAppearance: false,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false,
            syncDirection: "bidirectional",
            syncInterval: 0,
            syncLogRetentionDays: 30,
            syncOnReconnect: false,
            syncOnResume: false,
            syncOnStartup: false,
            syncOnlyOnWifi: false,
            url: "https://cloud.example.com",
            username: "alice"
        };
        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const engine: SyncEngine = new SyncEngine(
            {
                adapter: adapter as DataAdapter,
                configDir: TEST_CONFIG_DIR
            } as Vault,
            {
                createDirectory: async (path: string): Promise<void> => {
                    operationLog.push(`mkcol:${path}`);
                },
                deleteItem: async (path: string, isDir: boolean): Promise<void> => {
                    operationLog.push(`delete:${isDir ? "dir" : "file"}:${path}`);
                },
                ensureRemoteBaseDir: async (): Promise<void> => undefined,
                getRemoteTarget: (): string => targetUrl,
                moveItem: async (src: string, dest: string): Promise<boolean> => {
                    operationLog.push(`move:${src}->${dest}`);
                    // Force fallback for directory rename MovedSrc -> MovedDest
                    return false;
                },
                statRemote: async (
                    path: string,
                    isDir: boolean
                ): Promise<RemoteItem | null> => {
                    if (
                        path === "MovedSrc" ||
                        path === "OldTree" ||
                        path === "OldTree/Nested"
                    ) {
                        return makeRemote(path, t0, 0, "etag-dir", true);
                    }
                    if (path === "OldTree/Nested/gone.md") {
                        return makeRemote(path, t0, 3, "etag-og", false);
                    }
                    if (path === "vanished-old.md") {
                        return makeRemote(path, t0, 3, "etag-vo", false);
                    }
                    if (isDir) {
                        return null;
                    }
                    return null;
                },
                uploadFile: async (
                    path: string,
                    content: ArrayBuffer,
                    mtime: number
                ): Promise<RemoteItem> => {
                    operationLog.push(`upload:${path}`);
                    return makeRemote(path, mtime, content.byteLength, `etag-${path}`);
                }
            } as unknown as WebDavClient,
            stateStore,
            settings
        );

        // Empty batch returns immediately with zero operations
        const emptyRes: SyncResult = await engine.runTargetedSync([]);
        expect(emptyRes.uploaded).toBe(0);
        expect(emptyRes.cancelled).toBeUndefined();
        expect(operationLog).toHaveLength(0);

        // Pre-aborted signal returns cancelled immediately
        const preAbort: AbortController = new AbortController();
        preAbort.abort();
        const abortedRes: SyncResult = await engine.runTargetedSync(
            [{ isDirectory: false, path: "nan-stat.md", timestamp: t1, type: "create" }],
            preAbort.signal
        );
        expect(abortedRes.cancelled).toBe(true);
        expect(operationLog).toHaveLength(0);

        // Full 4-phase batch (intentionally supplied out of order)
        const res: SyncResult = await engine.runTargetedSync([
            { isDirectory: true, path: "OldTree", timestamp: t1, type: "delete" },
            { isDirectory: true, path: "OldTree/Nested", timestamp: t1, type: "delete" },
            { isDirectory: false, path: "OldTree/Nested/gone.md", timestamp: t1, type: "delete" },
            { isDirectory: true, path: "NewParent/Sub", timestamp: t1, type: "create" },
            { isDirectory: true, path: "NewParent", timestamp: t1, type: "create" },
            {
                isDirectory: true,
                oldPath: "MovedSrc",
                path: "MovedDest",
                timestamp: t1,
                type: "rename"
            },
            { isDirectory: false, path: "NewParent/Sub/item.md", timestamp: t1, type: "create" },
            { isDirectory: false, path: "nan-stat.md", timestamp: t1, type: "create" },
            {
                isDirectory: false,
                oldPath: "vanished-old.md",
                path: "vanished-new.md",
                timestamp: t1,
                type: "rename"
            }
        ]);

        expect(res.errors).toEqual([]);
        // Phase 1: NewParent created before NewParent/Sub
        expect(operationLog.indexOf("mkcol:NewParent")).toBeLessThan(
            operationLog.indexOf("mkcol:NewParent/Sub")
        );
        // Phase 1 fallback dir rename created MovedDest and queued MovedSrc for Phase 4
        expect(operationLog).toContain("move:MovedSrc->MovedDest");
        expect(operationLog).toContain("mkcol:MovedDest");
        // Phase 2 files ran before Phase 3/4 deletes; vanished-new.md missing locally triggered delete on vanished-old.md
        expect(operationLog).toContain("upload:NewParent/Sub/item.md");
        expect(operationLog).toContain("upload:nan-stat.md");
        expect(operationLog).toContain("delete:file:vanished-old.md");
        expect(operationLog).toContain("delete:file:OldTree/Nested/gone.md");
        // Phase 4: deepest-first directory deletion (OldTree/Nested before OldTree, and fallback MovedSrc deleted in Phase 4)
        expect(operationLog.indexOf("delete:file:OldTree/Nested/gone.md")).toBeLessThan(
            operationLog.indexOf("delete:dir:OldTree/Nested")
        );
        expect(operationLog.indexOf("delete:dir:OldTree/Nested")).toBeLessThan(
            operationLog.indexOf("delete:dir:OldTree")
        );
        expect(operationLog).toContain("delete:dir:MovedSrc");
        // NaN Stat was clamped safely (no NaN persisted in stateStore)
        expect(Number.isFinite(stateStore.getRecord("nan-stat.md")?.localMtime)).toBe(true);
        expect(Number.isFinite(stateStore.getRecord("nan-stat.md")?.size)).toBe(true);
    });

    it("orders dependent rename-and-recreate and chained rename batches safely across Phase 1 and Phase 2 without data corruption", async () => {
        const t0: number = 1_728_928_000_000;
        const t1: number = 1_728_929_000_000;
        const targetUrl: string =
            "https://cloud.example.com/remote.php/dav/files/alice/Vault";
        const opLog: string[] = [];

        // Local state after: rename Daily.md -> Daily-Archive.md + create Daily.md,
        // rename B.md -> C.md + rename A.md -> B.md,
        // rename Alpha -> Zeta + create Alpha, rename DirB -> DirC + rename DirA -> DirB
        const localFiles: Map<string, { buf: ArrayBuffer; mtime: number }> = new Map([
            ["Daily-Archive.md", { buf: new TextEncoder().encode("old-daily").buffer, mtime: t0 }],
            ["Daily.md", { buf: new TextEncoder().encode("fresh-daily").buffer, mtime: t1 }],
            ["C.md", { buf: new TextEncoder().encode("file-b").buffer, mtime: t0 }],
            ["B.md", { buf: new TextEncoder().encode("file-a").buffer, mtime: t0 }]
        ]);
        const localDirs: Set<string> = new Set<string>(["Alpha", "Zeta", "DirB", "DirC"]);
        const remoteFiles: Map<string, { body: string; etag: string; mtime: number }> = new Map([
            ["Daily.md", { body: "old-daily", etag: "etag-daily-old", mtime: t0 }],
            ["A.md", { body: "file-a", etag: "etag-a", mtime: t0 }],
            ["B.md", { body: "file-b", etag: "etag-b", mtime: t0 }]
        ]);
        const remoteDirs: Set<string> = new Set<string>(["Alpha", "DirA", "DirB"]);
        const textFiles: Map<string, string> = new Map<string, string>([
            [
                TEST_STATE_PATH,
                JSON.stringify({
                    records: {
                        "A.md": makeState("A.md", t0, t0, 6, "etag-a"),
                        Alpha: makeState("Alpha", t0, t0, 0, "etag-alpha", true),
                        "B.md": makeState("B.md", t0, t0, 6, "etag-b"),
                        "Daily.md": makeState("Daily.md", t0, t0, 9, "etag-daily-old"),
                        DirA: makeState("DirA", t0, t0, 0, "etag-dira", true),
                        DirB: makeState("DirB", t0, t0, 0, "etag-dirb", true)
                    },
                    remoteTarget: targetUrl,
                    version: 1
                })
            ]
        ]);
        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                textFiles.has(p) || localFiles.has(p) || localDirs.has(p),
            mkdir: async (p: string): Promise<void> => {
                localDirs.add(p);
            },
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "{}",
            readBinary: async (p: string): Promise<ArrayBuffer> =>
                localFiles.get(p)?.buf ?? new ArrayBuffer(0),
            stat: async (p: string): Promise<Stat | null> => {
                if (localDirs.has(p)) {
                    return { ctime: t0, mtime: t0, size: 0, type: "folder" };
                }
                const entry = localFiles.get(p);
                return entry !== undefined
                    ? {
                          ctime: entry.mtime,
                          mtime: entry.mtime,
                          size: entry.buf.byteLength,
                          type: "file"
                      }
                    : null;
            },
            write: async (p: string, data: string): Promise<void> => {
                textFiles.set(p, data);
            }
        };
        const settings: VaultDavSettings = {
            appPasswordSecret: "vaultdav-app-password",
            chunkSizeMB: 10,
            chunkingThresholdMB: 90,
            conflictStrategy: "keep_both",
            enableRealtimeSync: true,
            ignorePatterns: "",
            massDeleteFileThreshold: 50,
            massDeletePercentThreshold: 10,
            maxFileSizeMB: 0,
            pauseAutoSyncOnLowBattery: false,
            realtimeDebounceSeconds: 5,
            remoteBaseDir: "Vault",
            resumeSyncCooldownSeconds: 60,
            serverTarget: "nextcloud",
            startupSyncDelaySeconds: 5,
            syncConfigAppearance: false,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false,
            syncDirection: "bidirectional",
            syncInterval: 0,
            syncLogRetentionDays: 30,
            syncOnReconnect: false,
            syncOnResume: false,
            syncOnStartup: false,
            syncOnlyOnWifi: false,
            url: "https://cloud.example.com",
            username: "alice"
        };
        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            {
                createDirectory: async (path: string): Promise<void> => {
                    opLog.push(`mkcol:${path}`);
                    remoteDirs.add(path);
                },
                ensureRemoteBaseDir: async (): Promise<void> => undefined,
                getRemoteTarget: (): string => targetUrl,
                moveItem: async (
                    src: string,
                    dest: string,
                    isDir: boolean
                ): Promise<boolean> => {
                    opLog.push(`move:${src}->${dest}`);
                    if (isDir) {
                        if (!remoteDirs.has(src) || remoteDirs.has(dest)) {
                            return false;
                        }
                        remoteDirs.delete(src);
                        remoteDirs.add(dest);
                        return true;
                    }
                    const existing = remoteFiles.get(src);
                    if (existing === undefined || remoteFiles.has(dest)) {
                        return false;
                    }
                    remoteFiles.delete(src);
                    remoteFiles.set(dest, existing);
                    return true;
                },
                statRemote: async (
                    path: string,
                    isDir: boolean
                ): Promise<RemoteItem | null> => {
                    // Add an extra microtask delay to simulate real network ordering races
                    await Promise.resolve();
                    if (isDir) {
                        return remoteDirs.has(path)
                            ? makeRemote(path, t0, 0, `etag-${path}`, true)
                            : null;
                    }
                    const entry = remoteFiles.get(path);
                    return entry !== undefined
                        ? makeRemote(path, entry.mtime, entry.body.length, entry.etag, false)
                        : null;
                },
                uploadFile: async (
                    path: string,
                    content: ArrayBuffer,
                    mtime: number
                ): Promise<RemoteItem> => {
                    const body: string = new TextDecoder().decode(content);
                    opLog.push(`upload:${path}:${body}`);
                    remoteFiles.set(path, { body, etag: `etag-up-${path}`, mtime });
                    return makeRemote(path, mtime, content.byteLength, `etag-up-${path}`);
                }
            } as unknown as WebDavClient,
            stateStore,
            settings
        );

        // Deliberately pass colliding events in adversarial order
        const res: SyncResult = await engine.runTargetedSync([
            { isDirectory: true, path: "Alpha", timestamp: t1, type: "create" },
            { isDirectory: true, oldPath: "Alpha", path: "Zeta", timestamp: t1, type: "rename" },
            { isDirectory: true, oldPath: "DirA", path: "DirB", timestamp: t1, type: "rename" },
            { isDirectory: true, oldPath: "DirB", path: "DirC", timestamp: t1, type: "rename" },
            { isDirectory: false, path: "Daily.md", timestamp: t1, type: "create" },
            {
                isDirectory: false,
                oldPath: "Daily.md",
                path: "Daily-Archive.md",
                timestamp: t1,
                type: "rename"
            },
            { isDirectory: false, oldPath: "A.md", path: "B.md", timestamp: t1, type: "rename" },
            { isDirectory: false, oldPath: "B.md", path: "C.md", timestamp: t1, type: "rename" }
        ]);

        expect(res.errors).toEqual([]);
        expect(res.conflictsResolved).toBe(0);
        // Phase 1: Alpha -> Zeta ran BEFORE create Alpha; DirB -> DirC ran BEFORE DirA -> DirB
        expect(opLog.indexOf("move:Alpha->Zeta")).toBeLessThan(opLog.indexOf("mkcol:Alpha"));
        expect(opLog.indexOf("move:DirB->DirC")).toBeLessThan(opLog.indexOf("move:DirA->DirB"));
        expect(remoteDirs.has("Alpha")).toBe(true);
        expect(remoteDirs.has("Zeta")).toBe(true);
        expect(remoteDirs.has("DirB")).toBe(true);
        expect(remoteDirs.has("DirC")).toBe(true);
        expect(remoteDirs.has("DirA")).toBe(false);
        expect(stateStore.getRecord("Alpha")?.isDirectory).toBe(true);
        expect(stateStore.getRecord("Zeta")?.isDirectory).toBe(true);

        // Phase 2: Daily.md -> Daily-Archive.md moved old content BEFORE uploading fresh Daily.md
        expect(opLog.indexOf("move:Daily.md->Daily-Archive.md")).toBeLessThan(
            opLog.indexOf("upload:Daily.md:fresh-daily")
        );
        expect(remoteFiles.get("Daily-Archive.md")?.body).toBe("old-daily");
        expect(remoteFiles.get("Daily.md")?.body).toBe("fresh-daily");
        expect(stateStore.getRecord("Daily-Archive.md")).toBeDefined();
        expect(stateStore.getRecord("Daily.md")?.etag).toBe("etag-up-Daily.md");

        // Chained file renames B -> C then A -> B preserved both files cleanly
        expect(opLog.indexOf("move:B.md->C.md")).toBeLessThan(opLog.indexOf("move:A.md->B.md"));
        expect(remoteFiles.get("C.md")?.body).toBe("file-b");
        expect(remoteFiles.get("B.md")?.body).toBe("file-a");
        expect(remoteFiles.has("A.md")).toBe(false);
    });

    it("handles Unicode case-folding length shifts, deduplicates nested directory renames, protects directory state on mismatched delete, and supports newest_wins + mid-batch abort", async () => {
        const t0: number = 1_728_928_000_000;
        const t1: number = 1_728_929_000_000;
        const targetUrl: string =
            "https://cloud.example.com/remote.php/dav/files/alice/Vault";
        const statCalls: string[] = [];
        const moveCalls: Array<{ dest: string; isDir: boolean; src: string }> = [];
        const uploaded: string[] = [];
        const files: Map<string, { buf: ArrayBuffer; mtime: number }> = new Map([
            ["Archive/Sub/note.md", { buf: new TextEncoder().encode("u1").buffer, mtime: t0 }],
            ["nw.md", { buf: new TextEncoder().encode("newer-local").buffer, mtime: t1 + 5000 }]
        ]);
        const dirs: Set<string> = new Set<string>(["Archive", "Archive/Sub"]);
        const textFiles: Map<string, string> = new Map<string, string>([
            [
                TEST_STATE_PATH,
                JSON.stringify({
                    records: {
                        "KeepParent": makeState("KeepParent", t0, t0, 0, "etag-kp", true),
                        "KeepParent/child.md": makeState("KeepParent/child.md", t0, t0, 2, "etag-kpc"),
                        "nw.md": makeState("nw.md", t0, t0, 4, "etag-nw-old"),
                        "İstanbul": makeState("İstanbul", t0, t0, 0, "etag-ist", true),
                        "İstanbul/Sub": makeState("İstanbul/Sub", t0, t0, 0, "etag-istsub", true),
                        "İstanbul/Sub/note.md": makeState("İstanbul/Sub/note.md", t0, t0, 2, "etag-istnote")
                    },
                    remoteTarget: targetUrl,
                    version: 1
                })
            ]
        ]);
        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                textFiles.has(p) || files.has(p) || dirs.has(p),
            mkdir: async (p: string): Promise<void> => {
                dirs.add(p);
            },
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "{}",
            readBinary: async (p: string): Promise<ArrayBuffer> =>
                files.get(p)?.buf ?? new ArrayBuffer(0),
            stat: async (p: string): Promise<Stat | null> => {
                if (dirs.has(p)) {
                    return { ctime: t0, mtime: t0, size: 0, type: "folder" };
                }
                const entry = files.get(p);
                return entry !== undefined
                    ? {
                          ctime: entry.mtime,
                          mtime: entry.mtime,
                          size: entry.buf.byteLength,
                          type: "file"
                      }
                    : null;
            },
            write: async (p: string, data: string): Promise<void> => {
                textFiles.set(p, data);
            }
        };
        const settings: VaultDavSettings = {
            appPasswordSecret: "vaultdav-app-password",
            chunkSizeMB: 10,
            chunkingThresholdMB: 90,
            conflictStrategy: "newest_wins",
            enableRealtimeSync: true,
            ignorePatterns: "",
            massDeleteFileThreshold: 50,
            massDeletePercentThreshold: 10,
            maxFileSizeMB: 0,
            pauseAutoSyncOnLowBattery: false,
            realtimeDebounceSeconds: 5,
            remoteBaseDir: "Vault",
            resumeSyncCooldownSeconds: 60,
            serverTarget: "nextcloud",
            startupSyncDelaySeconds: 5,
            syncConfigAppearance: false,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false,
            syncDirection: "bidirectional",
            syncInterval: 0,
            syncLogRetentionDays: 30,
            syncOnReconnect: false,
            syncOnResume: false,
            syncOnStartup: false,
            syncOnlyOnWifi: false,
            url: "https://cloud.example.com",
            username: "alice"
        };
        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            {
                ensureRemoteBaseDir: async (): Promise<void> => undefined,
                getRemoteTarget: (): string => targetUrl,
                moveItem: async (
                    src: string,
                    dest: string,
                    isDir: boolean
                ): Promise<boolean> => {
                    moveCalls.push({ dest, isDir, src });
                    return true;
                },
                statRemote: async (
                    path: string,
                    isDir: boolean
                ): Promise<RemoteItem | null> => {
                    statCalls.push(path);
                    if (path === "İstanbul" && isDir) {
                        return makeRemote("İstanbul", t0, 0, "etag-ist", true);
                    }
                    if (path === "nw.md" && !isDir) {
                        return makeRemote("nw.md", t1, 10, "etag-nw-remote", false);
                    }
                    return null;
                },
                uploadFile: async (
                    path: string,
                    content: ArrayBuffer,
                    mtime: number
                ): Promise<RemoteItem> => {
                    uploaded.push(path);
                    return makeRemote(path, mtime, content.byteLength, `etag-up-${path}`);
                }
            } as unknown as WebDavClient,
            stateStore,
            settings
        );

        const res: SyncResult = await engine.runTargetedSync([
            {
                isDirectory: true,
                oldPath: "İstanbul",
                path: "Archive",
                timestamp: t1,
                type: "rename"
            },
            {
                isDirectory: true,
                oldPath: "İstanbul/Sub",
                path: "Archive/Sub",
                timestamp: t1,
                type: "rename"
            },
            {
                isDirectory: false,
                oldPath: "İstanbul/Sub/note.md",
                path: "Archive/Sub/note.md",
                timestamp: t1,
                type: "rename"
            },
            { isDirectory: false, path: "nw.md", timestamp: t1, type: "modify" },
            // Mismatched isDirectory: false delete for a tracked directory with children
            { isDirectory: false, path: "KeepParent", timestamp: t1, type: "delete" }
        ]);

        expect(res.errors).toEqual([]);
        // Unicode "İstanbul" (length 8 -> lower length 9) migrated cleanly to "Archive/Sub/note.md" (not "Archive/ub/note.md")
        expect(moveCalls).toEqual([{ dest: "Archive", isDir: true, src: "İstanbul" }]);
        expect(stateStore.getRecord("Archive/Sub")?.isDirectory).toBe(true);
        expect(stateStore.getRecord("Archive/Sub/note.md")?.etag).toBe("etag-istnote");
        expect(stateStore.getRecord("Archive/ub")).toBeUndefined();
        // Nested subfolder rename covered by parent MOVE did NOT issue redundant statRemote("Archive/Sub")
        expect(statCalls).not.toContain("Archive/Sub");
        expect(statCalls).not.toContain("Archive/Sub/note.md");
        // newest_wins uploaded newer local file
        expect(uploaded).toEqual(["nw.md"]);
        expect(res.summary.conflictsNewestWins).toBe(1);
        // Tracked directory with tracked descendants was NOT pruned by mismatched file delete
        expect(stateStore.getRecord("KeepParent")?.isDirectory).toBe(true);

        // Mid-batch AbortSignal cancellation during Phase 2 stops Phase 3 deletes and persists completed state
        const abortCtrl: AbortController = new AbortController();
        const phase3DeleteSpy = vi.fn();
        files.set("ok.md", { buf: new TextEncoder().encode("ok").buffer, mtime: t1 });
        files.set("cancel.md", { buf: new TextEncoder().encode("no").buffer, mtime: t1 });
        const abortEngine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            {
                deleteItem: phase3DeleteSpy,
                ensureRemoteBaseDir: async (): Promise<void> => undefined,
                getRemoteTarget: (): string => targetUrl,
                statRemote: async (path: string): Promise<RemoteItem | null> => {
                    if (path === "cancel.md") {
                        abortCtrl.abort();
                        throw new SyncCancelledError();
                    }
                    return null;
                },
                uploadFile: async (
                    path: string,
                    content: ArrayBuffer,
                    mtime: number
                ): Promise<RemoteItem> =>
                    makeRemote(path, mtime, content.byteLength, `etag-${path}`)
            } as unknown as WebDavClient,
            stateStore,
            settings
        );
        const abortRes: SyncResult = await abortEngine.runTargetedSync(
            [
                { isDirectory: false, path: "ok.md", timestamp: t1, type: "create" },
                { isDirectory: false, path: "cancel.md", timestamp: t1, type: "create" },
                { isDirectory: false, path: "KeepParent/child.md", timestamp: t1, type: "delete" }
            ],
            abortCtrl.signal
        );
        expect(abortRes.cancelled).toBe(true);
        expect(phase3DeleteSpy).not.toHaveBeenCalled();
    });

    it("skips excluded folders and files in walkLocal() without descending or calling stat(), and filters createDirectoryPruner() via customMatchers", async () => {
        const listedDirs: string[] = [];
        const statCalls: string[] = [];
        const t1: number = 1728928291000;
        const adapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => false,
            list: async (path: string): Promise<ListedFiles> => {
                listedDirs.push(path);
                if (path === "") {
                    return {
                        files: ["keep.md", "skip.pdf"],
                        folders: ["Assets", "Notes"]
                    };
                }
                if (path === "Notes") {
                    return {
                        files: ["Notes/ok.md", "Notes/manual.pdf"],
                        folders: []
                    };
                }
                throw new Error(`Should not descend into excluded dir: ${path}`);
            },
            stat: async (path: string): Promise<Stat | null> => {
                statCalls.push(path);
                if (path === "Notes") {
                    return { ctime: t1, mtime: t1, size: 0, type: "folder" };
                }
                return { ctime: t1, mtime: t1, size: 100, type: "file" };
            }
        };
        const settings: VaultDavSettings = {
            appPasswordSecret: "vaultdav-app-password",
            chunkSizeMB: 10,
            chunkingThresholdMB: 90,
            conflictStrategy: "keep_both",
            enableRealtimeSync: false,
            ignorePatterns: "Assets/**\n*.pdf",
            massDeleteFileThreshold: 50,
            massDeletePercentThreshold: 10,
            maxFileSizeMB: 0,
            pauseAutoSyncOnLowBattery: false,
            realtimeDebounceSeconds: 5,
            remoteBaseDir: "Vault",
            resumeSyncCooldownSeconds: 60,
            serverTarget: "nextcloud",
            startupSyncDelaySeconds: 5,
            syncConfigAppearance: false,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false,
            syncDirection: "bidirectional",
            syncInterval: 0,
            syncLogRetentionDays: 30,
            syncOnReconnect: false,
            syncOnResume: false,
            syncOnStartup: false,
            syncOnlyOnWifi: false,
            url: "https://cloud.example.com",
            username: "alice"
        };
        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            {} as WebDavClient,
            stateStore,
            settings
        );

        const matchers: ReadonlyArray<CompiledIgnoreRule> =
            util.compileIgnorePatterns(["Assets/**\n*.pdf"]);
        const localItems: LocalItem[] = await engine.walkLocal(
            undefined,
            undefined,
            matchers
        );
        expect(localItems.map((item: LocalItem) => item.path).sort()).toEqual([
            "Notes",
            "Notes/ok.md",
            "keep.md"
        ]);
        expect(listedDirs).not.toContain("Assets");
        expect(statCalls).not.toContain("Assets");
        expect(statCalls).not.toContain("skip.pdf");
        expect(statCalls).not.toContain("Notes/manual.pdf");

        // createDirectoryPruner filters excluded directories and descendants via customMatchers
        const pruner = createDirectoryPruner(
            {
                Assets: makeState("Assets", t1, t1, 0, "etag-assets", true),
                "Assets/img.png": makeState("Assets/img.png", t1, t1, 50, "etag-img"),
                Notes: makeState("Notes", t1, t1, 0, "etag-notes", true),
                "Notes/manual.pdf": makeState("Notes/manual.pdf", t1, t1, 80, "etag-pdf"),
                "Notes/ok.md": makeState("Notes/ok.md", t1, t1, 20, "etag-ok")
            },
            TEST_CONFIG_DIR,
            matchers
        );
        expect(pruner(makeRemote("Assets", t1, 0, "etag-assets", true))).toBeNull();
        const prunedNotes: RemoteItem[] | null = pruner(
            makeRemote("Notes", t1, 0, "etag-notes", true)
        );
        expect(prunedNotes).not.toBeNull();
        expect(prunedNotes?.map((item: RemoteItem) => item.path)).toEqual([
            "Notes/ok.md"
        ]);
    });

    it("transitions newly ignored paths non-destructively, skips state pruning on pre-aborted executePlan(), enforces helper guards, and keeps conflict copy creation working when *.conflict-* is ignored", async () => {
        const t1: number = 1728928291000;
        const t2: number = t1 + 5000;
        const textFiles: Map<string, string> = new Map<string, string>();
        const binaryFiles: Map<string, { buf: ArrayBuffer; mtime: number }> =
            new Map<string, { buf: ArrayBuffer; mtime: number }>([
                [
                    "Notes/conflict.md",
                    { buf: new TextEncoder().encode("local-v2").buffer, mtime: t2 }
                ]
            ]);
        const adapter: Partial<DataAdapter> = {
            exists: async (path: string): Promise<boolean> =>
                textFiles.has(path) || binaryFiles.has(path),
            mkdir: async (): Promise<void> => undefined,
            read: async (path: string): Promise<string> =>
                textFiles.get(path) ?? "",
            readBinary: async (path: string): Promise<ArrayBuffer> => {
                const entry = binaryFiles.get(path);
                if (entry === undefined) {
                    throw new Error(`Missing ${path}`);
                }
                return entry.buf;
            },
            stat: async (path: string): Promise<Stat | null> => {
                const entry = binaryFiles.get(path);
                if (entry !== undefined) {
                    return {
                        ctime: entry.mtime,
                        mtime: entry.mtime,
                        size: entry.buf.byteLength,
                        type: "file"
                    };
                }
                return null;
            },
            write: async (path: string, data: string): Promise<void> => {
                textFiles.set(path, data);
            },
            writeBinary: async (
                path: string,
                data: ArrayBuffer
            ): Promise<void> => {
                binaryFiles.set(path, { buf: data, mtime: t2 });
            }
        };

        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        stateStore.upsertRecord(makeState("Assets", t1, t1, 0, "etag-assets", true));
        stateStore.upsertRecord(makeState("Assets/pic.png", t1, t1, 100, "etag-pic"));
        stateStore.upsertRecord(makeState("Notes/keep.md", t1, t1, 10, "etag-keep"));
        await stateStore.save();

        const matchers: ReadonlyArray<CompiledIgnoreRule> =
            util.compileIgnorePatterns(["Assets/**\n*.conflict-*"]);

        // 1. buildSyncPlan skips Assets and Assets/pic.png across local, remote, and state -> zero deletes
        const plan: SyncPlan = buildSyncPlan(
            [
                makeLocal("Assets", t1, 0, true),
                makeLocal("Assets/pic.png", t1, 100),
                makeLocal("Notes/keep.md", t1, 10)
            ],
            [
                makeRemote("Assets", t1, 0, "etag-assets", true),
                makeRemote("Assets/pic.png", t1, 100, "etag-pic"),
                makeRemote("Notes/keep.md", t1, 10, "etag-keep")
            ],
            stateStore.getAll(),
            t2,
            TEST_CONFIG_DIR,
            matchers
        );
        expect(plan.actions.map((a: SyncAction) => a.path)).not.toContain("Assets");
        expect(plan.actions.map((a: SyncAction) => a.path)).not.toContain(
            "Assets/pic.png"
        );
        expect(
            plan.actions.some(
                (a: SyncAction) =>
                    a.type === "delete_local" || a.type === "delete_remote"
            )
        ).toBe(false);

        const settings: VaultDavSettings = {
            appPasswordSecret: "vaultdav-app-password",
            chunkSizeMB: 10,
            chunkingThresholdMB: 90,
            conflictStrategy: "keep_both",
            enableRealtimeSync: false,
            ignorePatterns: "Assets/**\n*.conflict-*",
            massDeleteFileThreshold: 50,
            massDeletePercentThreshold: 10,
            maxFileSizeMB: 0,
            pauseAutoSyncOnLowBattery: false,
            realtimeDebounceSeconds: 5,
            remoteBaseDir: "Vault",
            resumeSyncCooldownSeconds: 60,
            serverTarget: "nextcloud",
            startupSyncDelaySeconds: 5,
            syncConfigAppearance: false,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false,
            syncDirection: "bidirectional",
            syncInterval: 0,
            syncLogRetentionDays: 30,
            syncOnReconnect: false,
            syncOnResume: false,
            syncOnStartup: false,
            syncOnlyOnWifi: false,
            url: "https://cloud.example.com",
            username: "alice"
        };
        const deleteRemoteSpy = vi.fn();
        const uploadedPaths: string[] = [];
        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            {
                createDirectory: async (): Promise<void> => undefined,
                deleteItem: deleteRemoteSpy,
                downloadFileWithMetadata: async (): Promise<{
                    content: ArrayBuffer;
                    etag: string;
                    mtime: number;
                }> => ({
                    content: new TextEncoder().encode("remote-v2").buffer,
                    etag: "etag-remote-v2",
                    mtime: t2
                }),
                uploadFile: async (
                    path: string,
                    content: ArrayBuffer,
                    mtime: number
                ): Promise<RemoteItem> => {
                    uploadedPaths.push(path);
                    return makeRemote(path, mtime, content.byteLength, `etag-${path}`);
                }
            } as unknown as WebDavClient,
            stateStore,
            settings
        );

        // 2. Pre-aborted executePlan() performs zero state mutations or saves
        const saveSpy = vi.spyOn(stateStore, "save");
        const preAborted: AbortController = new AbortController();
        preAborted.abort();
        const abortedRes: SyncResult = await engine.executePlan(
            plan,
            [makeLocal("Notes/keep.md", t1, 10)],
            [makeRemote("Notes/keep.md", t1, 10, "etag-keep")],
            [],
            preAborted.signal,
            matchers
        );
        expect(abortedRes.cancelled).toBe(true);
        expect(saveSpy).not.toHaveBeenCalled();
        expect(stateStore.getRecord("Assets/pic.png")).toBeDefined();

        // 3. Normal executePlan() prunes ignored state records without emitting deletions
        const res: SyncResult = await engine.executePlan(
            plan,
            [makeLocal("Notes/keep.md", t1, 10)],
            [makeRemote("Notes/keep.md", t1, 10, "etag-keep")],
            [],
            undefined,
            matchers
        );
        expect(res.errors).toEqual([]);
        expect(deleteRemoteSpy).not.toHaveBeenCalled();
        expect(stateStore.getRecord("Assets")).toBeUndefined();
        expect(stateStore.getRecord("Assets/pic.png")).toBeUndefined();
        expect(stateStore.getRecord("Notes/keep.md")).toBeDefined();
        expect(saveSpy).toHaveBeenCalled();

        // 4. Direct helper guards refuse excluded paths under customMatchers
        await expect(
            engine.createLocalDirectory("Assets/Sub", undefined, undefined, matchers)
        ).rejects.toThrow(/excluded/i);
        await expect(
            engine.deleteLocalItem("Assets/pic.png", false, undefined, undefined, matchers)
        ).rejects.toThrow(/excluded/i);
        await expect(
            engine.executeUpload(
                "Assets/pic.png",
                new Map(),
                t2,
                1,
                1,
                undefined,
                undefined,
                undefined,
                matchers
            )
        ).rejects.toThrow(/excluded/i);
        await expect(
            engine.executeDownload(
                "Assets/pic.png",
                new Map(),
                t2,
                1,
                1,
                undefined,
                undefined,
                undefined,
                matchers
            )
        ).rejects.toThrow(/excluded/i);
        await expect(
            engine.executeConflict(
                {
                    depth: 2,
                    isDirectory: false,
                    path: "Assets/pic.png",
                    type: "conflict"
                },
                new Map(),
                new Map(),
                new Set(),
                t2,
                1,
                1,
                undefined,
                undefined,
                undefined,
                undefined,
                matchers
            )
        ).rejects.toThrow(/excluded/i);

        // 5. Ignoring *.conflict-* saves conflict copy locally (non-destructive), skips remote upload & state tracking, and emits a warning
        const conflictPlan: SyncPlan = buildSyncPlan(
            [makeLocal("Notes/conflict.md", t2, 8)],
            [makeRemote("Notes/conflict.md", t2, 9, "etag-remote-v2")],
            { "Notes/conflict.md": makeState("Notes/conflict.md", t1, t1, 5, "etag-old") },
            t2,
            TEST_CONFIG_DIR,
            matchers
        );
        const conflictRes: SyncResult = await engine.executePlan(
            conflictPlan,
            [makeLocal("Notes/conflict.md", t2, 8)],
            [makeRemote("Notes/conflict.md", t2, 9, "etag-remote-v2")],
            [],
            undefined,
            matchers
        );
        expect(conflictRes.errors).toEqual([]);
        expect(conflictRes.conflictsResolved).toBe(1);
        const localConflictCopyPath: string | undefined = Array.from(
            binaryFiles.keys()
        ).find((p: string) => p.includes(".conflict-"));
        expect(localConflictCopyPath).toBeDefined();
        expect(
            uploadedPaths.some((p: string) => p.includes(".conflict-"))
        ).toBe(false);
        expect(
            stateStore.getRecord(localConflictCopyPath ?? "")
        ).toBeUndefined();
        expect(conflictRes.summary.warnings).toBeGreaterThanOrEqual(1);
        expect(
            conflictRes.events.some(
                (evt: SyncLogEvent) =>
                    evt.kind === "warning" &&
                    evt.path === localConflictCopyPath
            )
        ).toBe(true);
    });

    it("loads .vaultdavignore fail-closed (oversized stat/UTF-8, directory, read error, concurrent ENOENT, abort) and invalidates folder ETag pruning via ignoreRulesSignature in runSync()", async () => {
        const t1: number = 1728928291000;
        const targetUrl: string =
            "https://cloud.example.com/remote.php/dav/files/alice/Vault";
        const textFiles: Map<string, string> = new Map<string, string>();
        let ignoreStatOverride: Stat | null | undefined = undefined;
        let ignoreReadError: Error | null = null;
        let removeOnReadError: boolean = false;
        const ensureCalls: number[] = [];
        const walkRemoteOptionsLog: Array<RemoteWalkOptions | undefined> = [];

        const downloadedLocalFiles: Set<string> = new Set<string>();
        const adapter: Partial<DataAdapter> = {
            exists: async (path: string): Promise<boolean> =>
                textFiles.has(path) || downloadedLocalFiles.has(path),
            list: async (path: string): Promise<ListedFiles> => {
                if (path === "") {
                    return { files: [], folders: ["Docs"] };
                }
                if (path === "Docs") {
                    const docsFiles: string[] = ["Docs/keep.md"];
                    if (downloadedLocalFiles.has("Docs/report.pdf")) {
                        docsFiles.push("Docs/report.pdf");
                    }
                    return { files: docsFiles, folders: [] };
                }
                return { files: [], folders: [] };
            },
            mkdir: async (): Promise<void> => undefined,
            read: async (path: string): Promise<string> => {
                if (path === util.VAULTDAV_IGNORE_FILE_PATH && ignoreReadError !== null) {
                    const err: Error = ignoreReadError;
                    ignoreReadError = null;
                    if (removeOnReadError) {
                        textFiles.delete(util.VAULTDAV_IGNORE_FILE_PATH);
                    }
                    throw err;
                }
                const data: string | undefined = textFiles.get(path);
                if (data === undefined) {
                    throw new Error(`ENOENT: ${path}`);
                }
                return data;
            },
            readBinary: async (): Promise<ArrayBuffer> =>
                new TextEncoder().encode("keep").buffer,
            stat: async (path: string): Promise<Stat | null> => {
                if (path === util.VAULTDAV_IGNORE_FILE_PATH) {
                    if (ignoreStatOverride !== undefined) {
                        return ignoreStatOverride;
                    }
                    const content: string | undefined = textFiles.get(path);
                    return content !== undefined
                        ? {
                              ctime: t1,
                              mtime: t1,
                              size: new TextEncoder().encode(content).byteLength,
                              type: "file"
                          }
                        : null;
                }
                if (path === "Docs") {
                    return { ctime: t1, mtime: t1, size: 0, type: "folder" };
                }
                if (path === "Docs/keep.md") {
                    return { ctime: t1, mtime: t1, size: 4, type: "file" };
                }
                if (
                    path === "Docs/report.pdf" &&
                    downloadedLocalFiles.has("Docs/report.pdf")
                ) {
                    return { ctime: t1, mtime: t1, size: 8, type: "file" };
                }
                return null;
            },
            write: async (path: string, data: string): Promise<void> => {
                textFiles.set(path, data);
            },
            writeBinary: async (path: string): Promise<void> => {
                downloadedLocalFiles.add(path);
            }
        };

        const settings: VaultDavSettings = {
            appPasswordSecret: "vaultdav-app-password",
            chunkSizeMB: 10,
            chunkingThresholdMB: 90,
            conflictStrategy: "keep_both",
            enableRealtimeSync: false,
            ignorePatterns: "*.tmp",
            massDeleteFileThreshold: 50,
            massDeletePercentThreshold: 10,
            maxFileSizeMB: 0,
            pauseAutoSyncOnLowBattery: false,
            realtimeDebounceSeconds: 5,
            remoteBaseDir: "Vault",
            resumeSyncCooldownSeconds: 60,
            serverTarget: "nextcloud",
            startupSyncDelaySeconds: 5,
            syncConfigAppearance: false,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false,
            syncDirection: "bidirectional",
            syncInterval: 0,
            syncLogRetentionDays: 30,
            syncOnReconnect: false,
            syncOnResume: false,
            syncOnStartup: false,
            syncOnlyOnWifi: false,
            url: "https://cloud.example.com",
            username: "alice"
        };

        const createEngine = (stateStore: SyncStateStore): SyncEngine =>
            new SyncEngine(
                { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
                {
                    downloadFileWithMetadata: async (): Promise<{
                        content: ArrayBuffer;
                        etag: string;
                        mtime: number;
                    }> => ({
                        content: new TextEncoder().encode("pdf-data").buffer,
                        etag: "etag-pdf",
                        mtime: t1
                    }),
                    ensureRemoteBaseDir: async (): Promise<void> => {
                        ensureCalls.push(1);
                    },
                    getRemoteTarget: (): string => targetUrl,
                    walkRemote: async (
                        options?: RemoteWalkOptions
                    ): Promise<RemoteItem[]> => {
                        walkRemoteOptionsLog.push(options);
                        const allRemote: RemoteItem[] = [
                            makeRemote("Docs", t1, 0, "etag-docs-dir", true),
                            makeRemote("Docs/keep.md", t1, 4, "etag-keep"),
                            makeRemote("Docs/report.pdf", t1, 8, "etag-pdf")
                        ];
                        return allRemote.filter(
                            (item: RemoteItem) =>
                                !util.isExcludedPath(
                                    item.path,
                                    TEST_CONFIG_DIR,
                                    options?.customIgnoreMatchers
                                )
                        );
                    }
                } as unknown as WebDavClient,
                stateStore,
                settings
            );

        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const engine: SyncEngine = createEngine(stateStore);

        // 1. Fail-closed before ensureRemoteBaseDir: directory at .vaultdavignore
        textFiles.set(util.VAULTDAV_IGNORE_FILE_PATH, "");
        ignoreStatOverride = { ctime: t1, mtime: t1, size: 0, type: "folder" };
        await expect(engine.runSync()).rejects.toThrow(/directory/i);
        expect(ensureCalls).toHaveLength(0);

        // 2. Fail-closed before ensureRemoteBaseDir: oversized stat.size
        ignoreStatOverride = {
            ctime: t1,
            mtime: t1,
            size: util.MAX_IGNORE_FILE_BYTES + 1,
            type: "file"
        };
        await expect(engine.runSync()).rejects.toThrow(/size/i);
        expect(ensureCalls).toHaveLength(0);

        // 3. Fail-closed on multi-byte UTF-8 exceeding MAX_IGNORE_FILE_BYTES even when UTF-16 length <= MAX_IGNORE_FILE_BYTES
        ignoreStatOverride = { ctime: t1, mtime: t1, size: 10, type: "file" };
        textFiles.set(util.VAULTDAV_IGNORE_FILE_PATH, "\u20AC".repeat(22000));
        await expect(engine.runSync()).rejects.toThrow(/size/i);
        expect(ensureCalls).toHaveLength(0);
        ignoreStatOverride = undefined;

        // 4. Fail-closed on unreadable .vaultdavignore when file still exists
        textFiles.set(util.VAULTDAV_IGNORE_FILE_PATH, "*.pdf\n");
        ignoreReadError = new Error("EACCES: permission denied");
        removeOnReadError = false;
        await expect(engine.runSync()).rejects.toThrow(/EACCES/);
        expect(ensureCalls).toHaveLength(0);

        // 5. Concurrent ENOENT deletion (read throws, re-check exists === false) succeeds cleanly
        ignoreReadError = new Error("ENOENT: deleted concurrently");
        removeOnReadError = true;
        const concurrentMatchers: ReadonlyArray<CompiledIgnoreRule> =
            await engine.loadCustomIgnoreMatchers();
        expect(concurrentMatchers).toHaveLength(1);
        expect(util.isExcludedPath("a.tmp", TEST_CONFIG_DIR, concurrentMatchers)).toBe(
            true
        );

        // 6. AbortSignal cancellation in loadCustomIgnoreMatchers
        const abortCtrl: AbortController = new AbortController();
        abortCtrl.abort();
        await expect(
            engine.loadCustomIgnoreMatchers(undefined, abortCtrl.signal)
        ).rejects.toThrow(SyncCancelledError);

        // 7. Run 1 with .vaultdavignore = "*.pdf\n../bad" -> full walk skips Docs/report.pdf, records warning, persists ignoreRulesSignature + syncsSinceFullWalk=0
        textFiles.set(util.VAULTDAV_IGNORE_FILE_PATH, "*.pdf\n../bad\n");
        const run1: SyncResult = await engine.runSync();
        expect(run1.errors).toEqual([]);
        expect(run1.downloaded).toBe(0);
        expect(run1.summary.warnings).toBeGreaterThanOrEqual(1);
        expect(walkRemoteOptionsLog[0]?.canPruneDirectory).toBeUndefined();
        const sigWithPdf: string = stateStore.getIgnoreRulesSignature();
        expect(sigWithPdf).toMatch(/^v1:2:[0-9a-f]{16}$/);
        expect(stateStore.getSyncsSinceFullWalk()).toBe(0);

        // 8. Run 2 with identical rules -> ETag pruning is ENABLED (canPruneDirectory provided)
        const run2: SyncResult = await engine.runSync();
        expect(run2.errors).toEqual([]);
        expect(walkRemoteOptionsLog[1]?.canPruneDirectory).toBeDefined();
        expect(stateStore.getSyncsSinceFullWalk()).toBe(1);

        // 9. Run 3 removes *.pdf from .vaultdavignore -> signature mismatch INVALIDATES ETag pruning, forces full walk, discovers & downloads Docs/report.pdf, and persists new signature!
        textFiles.delete(util.VAULTDAV_IGNORE_FILE_PATH);
        const run3: SyncResult = await engine.runSync();
        expect(run3.errors).toEqual([]);
        expect(walkRemoteOptionsLog[2]?.canPruneDirectory).toBeUndefined();
        expect(run3.downloaded).toBe(1);
        const sigAfterRemove: string = stateStore.getIgnoreRulesSignature();
        expect(sigAfterRemove).toMatch(/^v1:1:[0-9a-f]{16}$/);
        expect(sigAfterRemove).not.toBe(sigWithPdf);
        expect(stateStore.getSyncsSinceFullWalk()).toBe(0);

        // 10. Run 4 edits ignorePatterns while syncsSinceFullWalk is ALREADY 0 -> must still persist new ignoreRulesSignature!
        settings.ignorePatterns = "";
        const saveSpy = vi.spyOn(stateStore, "save");
        const run4: SyncResult = await engine.runSync();
        expect(run4.errors).toEqual([]);
        expect(walkRemoteOptionsLog[3]?.canPruneDirectory).toBeUndefined();
        expect(stateStore.getSyncsSinceFullWalk()).toBe(0);
        expect(stateStore.getIgnoreRulesSignature()).toBe("");
        expect(saveSpy).toHaveBeenCalled();

        // Reload state from disk to prove empty ignoreRulesSignature was persisted
        const verifyStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        await verifyStore.load();
        expect(verifyStore.getIgnoreRulesSignature()).toBe("");
    });

    it("enforces .vaultdavignore and settings.ignorePatterns in runTargetedSync(), returns early with zero network calls when all events excluded, guards malformed renames, and skips migrating excluded descendants", async () => {
        const t1: number = 1728928291000;
        const targetUrl: string =
            "https://cloud.example.com/remote.php/dav/files/alice/Vault";
        const textFiles: Map<string, string> = new Map<string, string>([
            [util.VAULTDAV_IGNORE_FILE_PATH, "*.pdf\n../bad-rule\n"]
        ]);
        const localBinaries: Map<string, { buf: ArrayBuffer; mtime: number }> =
            new Map<string, { buf: ArrayBuffer; mtime: number }>([
                [
                    "Notes/from-ignored.md",
                    { buf: new TextEncoder().encode("imported").buffer, mtime: t1 }
                ]
            ]);
        const localDirs: Set<string> = new Set<string>(["DestDir"]);
        const networkOps: string[] = [];

        const adapter: Partial<DataAdapter> = {
            exists: async (path: string): Promise<boolean> =>
                textFiles.has(path) ||
                localBinaries.has(path) ||
                localDirs.has(path),
            mkdir: async (): Promise<void> => undefined,
            read: async (path: string): Promise<string> => {
                const val: string | undefined = textFiles.get(path);
                if (val === undefined) {
                    throw new Error(`ENOENT: ${path}`);
                }
                return val;
            },
            readBinary: async (path: string): Promise<ArrayBuffer> => {
                const entry = localBinaries.get(path);
                if (entry === undefined) {
                    throw new Error(`Missing ${path}`);
                }
                return entry.buf;
            },
            stat: async (path: string): Promise<Stat | null> => {
                if (path === util.VAULTDAV_IGNORE_FILE_PATH) {
                    const val: string | undefined = textFiles.get(path);
                    return val !== undefined
                        ? { ctime: t1, mtime: t1, size: val.length, type: "file" }
                        : null;
                }
                if (localDirs.has(path)) {
                    return { ctime: t1, mtime: t1, size: 0, type: "folder" };
                }
                const bin = localBinaries.get(path);
                if (bin !== undefined) {
                    return {
                        ctime: bin.mtime,
                        mtime: bin.mtime,
                        size: bin.buf.byteLength,
                        type: "file"
                    };
                }
                return null;
            },
            write: async (path: string, data: string): Promise<void> => {
                textFiles.set(path, data);
            }
        };

        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        stateStore.setRemoteTarget(targetUrl);
        stateStore.upsertRecord(makeState("Notes/to-ignored.md", t1, t1, 5, "etag-old"));
        stateStore.upsertRecord(makeState("SrcDir", t1, t1, 0, "etag-src", true));
        stateStore.upsertRecord(makeState("SrcDir/keep.md", t1, t1, 10, "etag-k"));
        stateStore.upsertRecord(makeState("SrcDir/skip.bin", t1, t1, 10, "etag-s"));
        await stateStore.save();

        const settings: VaultDavSettings = {
            appPasswordSecret: "vaultdav-app-password",
            chunkSizeMB: 10,
            chunkingThresholdMB: 90,
            conflictStrategy: "keep_both",
            enableRealtimeSync: true,
            ignorePatterns: "Ignored/**\nDestDir/*.bin",
            massDeleteFileThreshold: 50,
            massDeletePercentThreshold: 10,
            maxFileSizeMB: 0,
            pauseAutoSyncOnLowBattery: false,
            realtimeDebounceSeconds: 5,
            remoteBaseDir: "Vault",
            resumeSyncCooldownSeconds: 60,
            serverTarget: "nextcloud",
            startupSyncDelaySeconds: 5,
            syncConfigAppearance: false,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false,
            syncDirection: "bidirectional",
            syncInterval: 0,
            syncLogRetentionDays: 30,
            syncOnReconnect: false,
            syncOnResume: false,
            syncOnStartup: false,
            syncOnlyOnWifi: false,
            url: "https://cloud.example.com",
            username: "alice"
        };

        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            {
                createDirectory: async (path: string): Promise<void> => {
                    networkOps.push(`mkcol:${path}`);
                },
                deleteItem: async (path: string): Promise<void> => {
                    networkOps.push(`delete:${path}`);
                },
                ensureRemoteBaseDir: async (): Promise<void> => {
                    networkOps.push("ensureBase");
                },
                getRemoteTarget: (): string => targetUrl,
                moveItem: async (src: string, dest: string): Promise<boolean> => {
                    networkOps.push(`move:${src}->${dest}`);
                    return true;
                },
                statRemote: async (path: string): Promise<RemoteItem | null> => {
                    networkOps.push(`stat:${path}`);
                    if (path === "Notes/to-ignored.md") {
                        return makeRemote(path, t1, 5, "etag-old");
                    }
                    if (path === "SrcDir") {
                        return makeRemote(path, t1, 0, "etag-src", true);
                    }
                    return null;
                },
                uploadFile: async (
                    path: string,
                    content: ArrayBuffer,
                    mtime: number
                ): Promise<RemoteItem> => {
                    networkOps.push(`upload:${path}`);
                    return makeRemote(path, mtime, content.byteLength, `etag-${path}`);
                }
            } as unknown as WebDavClient,
            stateStore,
            settings
        );

        // 1. All events excluded (plus malformed renames) -> early return with ZERO network calls & preserved compiler warning
        const allExcludedRes: SyncResult = await engine.runTargetedSync([
            { isDirectory: false, path: "Ignored/a.md", timestamp: t1, type: "create" },
            { isDirectory: false, path: "Docs/book.pdf", timestamp: t1, type: "modify" },
            {
                isDirectory: false,
                oldPath: "Ignored/x.md",
                path: "Docs/y.pdf",
                timestamp: t1,
                type: "rename"
            },
            // Malformed renames MUST NOT convert to create or delete
            {
                isDirectory: false,
                oldPath: "../escape.md",
                path: "Notes/from-ignored.md",
                timestamp: t1,
                type: "rename"
            },
            {
                isDirectory: false,
                oldPath: "Notes/to-ignored.md",
                path: "../escape.md",
                timestamp: t1,
                type: "rename"
            },
            {
                isDirectory: false,
                path: "Notes/from-ignored.md",
                timestamp: t1,
                type: "rename"
            }
        ]);
        expect(networkOps).toEqual([]);
        expect(allExcludedRes.errors).toEqual([]);
        expect(allExcludedRes.summary.warnings).toBe(1);
        expect(allExcludedRes.events[0]?.kind).toBe("warning");

        // 2. Boundary-crossing renames + moved directory with descendant matching customMatchers
        const mixedRes: SyncResult = await engine.runTargetedSync([
            // Ignored -> Synced becomes create/upload of Notes/from-ignored.md
            {
                isDirectory: false,
                oldPath: "Ignored/from-ignored.md",
                path: "Notes/from-ignored.md",
                timestamp: t1,
                type: "rename"
            },
            // Synced -> Ignored becomes delete of Notes/to-ignored.md
            {
                isDirectory: false,
                oldPath: "Notes/to-ignored.md",
                path: "Ignored/to-ignored.md",
                timestamp: t1,
                type: "rename"
            },
            // Directory MOVE SrcDir -> DestDir migrates SrcDir/keep.md -> DestDir/keep.md,
            // removes SrcDir/skip.bin WITHOUT upserting excluded DestDir/skip.bin!
            {
                isDirectory: true,
                oldPath: "SrcDir",
                path: "DestDir",
                timestamp: t1,
                type: "rename"
            }
        ]);
        expect(mixedRes.errors).toEqual([]);
        expect(networkOps).toContain("ensureBase");
        expect(networkOps).toContain("upload:Notes/from-ignored.md");
        expect(networkOps).toContain("delete:Notes/to-ignored.md");
        expect(networkOps).toContain("move:SrcDir->DestDir");
        expect(stateStore.getRecord("DestDir/keep.md")?.etag).toBe("etag-k");
        expect(stateStore.getRecord("SrcDir/skip.bin")).toBeUndefined();
        expect(stateStore.getRecord("DestDir/skip.bin")).toBeUndefined();

        // 3. Fail-closed .vaultdavignore error and mid-flight AbortSignal in runTargetedSync() before ensureRemoteBaseDir()
        networkOps.length = 0;
        textFiles.set(
            util.VAULTDAV_IGNORE_FILE_PATH,
            "a".repeat(util.MAX_IGNORE_FILE_BYTES + 10)
        );
        await expect(
            engine.runTargetedSync([
                { isDirectory: false, path: "Notes/a.md", timestamp: t1, type: "create" }
            ])
        ).rejects.toThrow(/size/i);
        expect(networkOps).toEqual([]);

        const midAbort: AbortController = new AbortController();
        textFiles.set(util.VAULTDAV_IGNORE_FILE_PATH, "*.pdf\n");
        const originalExists = adapter.exists;
        adapter.exists = async (path: string): Promise<boolean> => {
            const found: boolean = await originalExists!(path);
            if (path === util.VAULTDAV_IGNORE_FILE_PATH) {
                midAbort.abort();
            }
            return found;
        };
        const abortedTargeted: SyncResult = await engine.runTargetedSync(
            [{ isDirectory: false, path: "Notes/a.md", timestamp: t1, type: "create" }],
            midAbort.signal
        );
        adapter.exists = originalExists;
        expect(abortedTargeted.cancelled).toBe(true);
        expect(networkOps).toEqual([]);
    });

    it("does not advance ignoreRulesSignature when a full walk finishes with transfer errors, forcing full walk retry on the next run", async () => {
        const t1: number = 1728928291000;
        const targetUrl: string =
            "https://cloud.example.com/remote.php/dav/files/alice/Vault";
        const textFiles: Map<string, string> = new Map<string, string>();
        let failPdfDownload: boolean = true;
        const walkOptionsLog: Array<RemoteWalkOptions | undefined> = [];

        const adapter: Partial<DataAdapter> = {
            exists: async (path: string): Promise<boolean> => textFiles.has(path),
            list: async (path: string): Promise<ListedFiles> => {
                if (path === "") {
                    return { files: [], folders: ["Docs"] };
                }
                if (path === "Docs") {
                    return { files: ["Docs/keep.md"], folders: [] };
                }
                return { files: [], folders: [] };
            },
            mkdir: async (): Promise<void> => undefined,
            read: async (path: string): Promise<string> => textFiles.get(path) ?? "",
            readBinary: async (): Promise<ArrayBuffer> =>
                new TextEncoder().encode("keep").buffer,
            stat: async (path: string): Promise<Stat | null> => {
                if (path === "Docs") {
                    return { ctime: t1, mtime: t1, size: 0, type: "folder" };
                }
                if (path === "Docs/keep.md") {
                    return { ctime: t1, mtime: t1, size: 4, type: "file" };
                }
                return null;
            },
            write: async (path: string, data: string): Promise<void> => {
                textFiles.set(path, data);
            },
            writeBinary: async (): Promise<void> => undefined
        };

        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const initialSig: string = util.computeIgnoreRulesSignature(
            util.compileIgnorePatterns(["*.pdf"])
        );
        stateStore.setRemoteTarget(targetUrl);
        stateStore.setSyncsSinceFullWalk(0);
        stateStore.setIgnoreRulesSignature(initialSig);
        stateStore.upsertRecord(makeState("Docs", t1, t1, 0, "etag-docs", true));
        stateStore.upsertRecord(makeState("Docs/keep.md", t1, t1, 4, "etag-keep"));
        await stateStore.save();

        const settings: VaultDavSettings = {
            appPasswordSecret: "vaultdav-app-password",
            chunkSizeMB: 10,
            chunkingThresholdMB: 90,
            conflictStrategy: "keep_both",
            enableRealtimeSync: false,
            ignorePatterns: "",
            massDeleteFileThreshold: 50,
            massDeletePercentThreshold: 10,
            maxFileSizeMB: 0,
            pauseAutoSyncOnLowBattery: false,
            realtimeDebounceSeconds: 5,
            remoteBaseDir: "Vault",
            resumeSyncCooldownSeconds: 60,
            serverTarget: "nextcloud",
            startupSyncDelaySeconds: 5,
            syncConfigAppearance: false,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false,
            syncDirection: "bidirectional",
            syncInterval: 0,
            syncLogRetentionDays: 30,
            syncOnReconnect: false,
            syncOnResume: false,
            syncOnStartup: false,
            syncOnlyOnWifi: false,
            url: "https://cloud.example.com",
            username: "alice"
        };

        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            {
                downloadFileWithMetadata: async (): Promise<{
                    content: ArrayBuffer;
                    etag: string;
                    mtime: number;
                }> => {
                    if (failPdfDownload) {
                        throw new Error("HTTP 503 temporary outage");
                    }
                    return {
                        content: new TextEncoder().encode("pdf-ok").buffer,
                        etag: "etag-pdf",
                        mtime: t1
                    };
                },
                ensureRemoteBaseDir: async (): Promise<void> => undefined,
                getRemoteTarget: (): string => targetUrl,
                walkRemote: async (
                    options?: RemoteWalkOptions
                ): Promise<RemoteItem[]> => {
                    walkOptionsLog.push(options);
                    return [
                        makeRemote("Docs", t1, 0, "etag-docs", true),
                        makeRemote("Docs/keep.md", t1, 4, "etag-keep"),
                        makeRemote("Docs/report.pdf", t1, 6, "etag-pdf")
                    ];
                }
            } as unknown as WebDavClient,
            stateStore,
            settings
        );

        // Run 1: un-ignoring *.pdf forces full walk, but Docs/report.pdf fails -> signature MUST remain initialSig
        const failedRun: SyncResult = await engine.runSync();
        expect(failedRun.errors).toHaveLength(1);
        expect(walkOptionsLog[0]?.canPruneDirectory).toBeUndefined();
        expect(stateStore.getIgnoreRulesSignature()).toBe(initialSig);

        // Run 2: stale signature forces another full walk, succeeds, and updates signature to ""
        failPdfDownload = false;
        const retryRun: SyncResult = await engine.runSync();
        expect(retryRun.errors).toEqual([]);
        expect(retryRun.downloaded).toBe(1);
        expect(walkOptionsLog[1]?.canPruneDirectory).toBeUndefined();
        expect(stateStore.getIgnoreRulesSignature()).toBe("");
    });
});

describe("Mass deletion safety guard (evaluateMassDeletionRisk, executePlan, runSync, runTargetedSync)", () => {
    function createGuardSettings(
        overrides: Partial<VaultDavSettings> = {}
    ): VaultDavSettings {
        return {
            appPasswordSecret: "vaultdav-app-password",
            chunkSizeMB: 10,
            chunkingThresholdMB: 90,
            conflictStrategy: "keep_both",
            enableRealtimeSync: false,
            ignorePatterns: "",
            massDeleteFileThreshold: 50,
            massDeletePercentThreshold: 10,
            maxFileSizeMB: 0,
            pauseAutoSyncOnLowBattery: false,
            realtimeDebounceSeconds: 5,
            remoteBaseDir: "Vault",
            resumeSyncCooldownSeconds: 60,
            serverTarget: "nextcloud",
            startupSyncDelaySeconds: 5,
            syncConfigAppearance: false,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false,
            syncDirection: "bidirectional",
            syncInterval: 0,
            syncLogRetentionDays: 30,
            syncOnReconnect: false,
            syncOnResume: false,
            syncOnStartup: false,
            syncOnlyOnWifi: false,
            url: "https://cloud.example.com",
            username: "alice",
            ...overrides
        };
    }

    function makeDeletePlan(
        actions: SyncAction[],
        timestamp: number = 1700000000000
    ): SyncPlan {
        return {
            actions,
            timestamp,
            warnings: []
        };
    }

    it("exports MIN_TRACKED_FILES_FOR_PERCENT_GUARD as 10 and evaluates thresholds, exclusions, deduplication, sorting, and non-finite guards", () => {
        expect(MIN_TRACKED_FILES_FOR_PERCENT_GUARD).toBe(10);

        // Zero deletions returns null
        expect(
            evaluateMassDeletionRisk(
                makeDeletePlan([
                    { depth: 1, isDirectory: false, path: "a.md", type: "upload" }
                ]),
                100,
                createGuardSettings()
            )
        ).toBeNull();

        // Both thresholds 0 disables guard
        const fiftyDeletes: SyncAction[] = Array.from(
            { length: 50 },
            (_unused: unknown, index: number): SyncAction => ({
                depth: 1,
                isDirectory: false,
                path: `note-${index}.md`,
                type: "delete_remote"
            })
        );
        expect(
            evaluateMassDeletionRisk(
                makeDeletePlan(fiftyDeletes),
                100,
                createGuardSettings({
                    massDeleteFileThreshold: 0,
                    massDeletePercentThreshold: 0
                })
            )
        ).toBeNull();

        // Below both thresholds returns null
        expect(
            evaluateMassDeletionRisk(
                makeDeletePlan([
                    { depth: 1, isDirectory: false, path: "a.md", type: "delete_local" }
                ]),
                20,
                createGuardSettings({
                    massDeleteFileThreshold: 50,
                    massDeletePercentThreshold: 10
                })
            )
        ).toBeNull();

        // Percentage guard requires safeTrackedFiles >= 10 (9 tracked with 1 delete = 11.1% -> null)
        expect(
            evaluateMassDeletionRisk(
                makeDeletePlan([
                    { depth: 1, isDirectory: false, path: "a.md", type: "delete_local" }
                ]),
                9,
                createGuardSettings({
                    massDeleteFileThreshold: 50,
                    massDeletePercentThreshold: 10
                })
            )
        ).toBeNull();

        // Percentage guard triggers at exactly 10 tracked files with 1 delete (10%)
        const pctRisk: MassDeletionSummary | null = evaluateMassDeletionRisk(
            makeDeletePlan([
                { depth: 1, isDirectory: false, path: "a.md", type: "delete_remote" }
            ]),
            10,
            createGuardSettings({
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10
            })
        );
        expect(pctRisk).toEqual({
            affectedPaths: ["a.md"],
            deleteLocalCount: 0,
            deleteRemoteCount: 1,
            deletionPercentage: 10,
            totalDeletions: 1,
            totalTrackedFiles: 10
        });

        // File threshold triggers even when totalTrackedFiles < 10
        const fileRisk: MassDeletionSummary | null = evaluateMassDeletionRisk(
            makeDeletePlan([
                { depth: 1, isDirectory: false, path: "z.md", type: "delete_local" },
                { depth: 1, isDirectory: false, path: "a.md", type: "delete_remote" }
            ]),
            2,
            createGuardSettings({
                massDeleteFileThreshold: 2,
                massDeletePercentThreshold: 10
            })
        );
        expect(fileRisk).toEqual({
            affectedPaths: ["a.md", "z.md"],
            deleteLocalCount: 1,
            deleteRemoteCount: 1,
            deletionPercentage: 100,
            totalDeletions: 2,
            totalTrackedFiles: 2
        });

        // Ignores directories, empty paths, built-in/custom excluded paths; deduplicates case-insensitively and sorts lexicographically
        const customMatchers: ReadonlyArray<CompiledIgnoreRule> =
            util.compileIgnorePatterns(["Ignored/**"]);
        const filteredRisk: MassDeletionSummary | null = evaluateMassDeletionRisk(
            makeDeletePlan([
                { depth: 1, isDirectory: true, path: "Folder", type: "delete_local" },
                { depth: 1, isDirectory: true, path: "Folder2", type: "delete_remote" },
                { depth: 1, isDirectory: false, path: "", type: "delete_local" },
                {
                    depth: 2,
                    isDirectory: false,
                    path: "custom-cfg/data.json",
                    type: "delete_local"
                },
                {
                    depth: 2,
                    isDirectory: false,
                    path: ".git/HEAD",
                    type: "delete_remote"
                },
                {
                    depth: 2,
                    isDirectory: false,
                    path: "Ignored/secret.md",
                    type: "delete_remote"
                },
                { depth: 1, isDirectory: false, path: "B.md", type: "delete_local" },
                { depth: 1, isDirectory: false, path: "b.md", type: "delete_remote" },
                { depth: 1, isDirectory: false, path: "A.md", type: "delete_remote" }
            ]),
            10,
            createGuardSettings({
                massDeleteFileThreshold: 2,
                massDeletePercentThreshold: 0
            }),
            "custom-cfg",
            customMatchers
        );
        expect(filteredRisk).toEqual({
            affectedPaths: ["A.md", "B.md"],
            deleteLocalCount: 1,
            deleteRemoteCount: 1,
            deletionPercentage: 20,
            totalDeletions: 2,
            totalTrackedFiles: 10
        });

        // Non-finite and negative inputs fail closed to defaults (50 / 10), and non-finite totalTrackedFiles sanitizes to 0
        const corruptedThresholdsRisk: MassDeletionSummary | null =
            evaluateMassDeletionRisk(
                makeDeletePlan(fiftyDeletes),
                Number.NaN,
                createGuardSettings({
                    massDeleteFileThreshold: Number.NaN,
                    massDeletePercentThreshold: -10
                })
            );
        expect(corruptedThresholdsRisk).not.toBeNull();
        expect(corruptedThresholdsRisk?.totalDeletions).toBe(50);
        expect(corruptedThresholdsRisk?.totalTrackedFiles).toBe(0);
        expect(corruptedThresholdsRisk?.deletionPercentage).toBe(0);

        // File threshold boundary: 49 < 50 -> null, 50 >= 50 -> triggers; Infinity fails closed to default 50
        expect(
            evaluateMassDeletionRisk(
                makeDeletePlan(fiftyDeletes.slice(0, 49)),
                1000,
                createGuardSettings({
                    massDeleteFileThreshold: Number.POSITIVE_INFINITY,
                    massDeletePercentThreshold: 0
                })
            )
        ).toBeNull();
        expect(
            evaluateMassDeletionRisk(
                makeDeletePlan(fiftyDeletes),
                1000,
                createGuardSettings({
                    massDeleteFileThreshold: Number.POSITIVE_INFINITY,
                    massDeletePercentThreshold: 0
                })
            )?.totalDeletions
        ).toBe(50);

        // Exact integer percentage boundaries must not be bypassed by IEEE-754 double rounding
        // (for example (29 / 100) * 100 === 28.999999999999996 < 29)
        const makeNDeletes = (count: number): SyncAction[] =>
            Array.from(
                { length: count },
                (_unused: unknown, index: number): SyncAction => ({
                    depth: 1,
                    isDirectory: false,
                    path: `pct-${index}.md`,
                    type: "delete_remote"
                })
            );
        const exact29Risk: MassDeletionSummary | null = evaluateMassDeletionRisk(
            makeDeletePlan(makeNDeletes(29)),
            100,
            createGuardSettings({
                massDeleteFileThreshold: 0,
                massDeletePercentThreshold: 29
            })
        );
        expect(exact29Risk).not.toBeNull();
        expect(exact29Risk?.deletionPercentage).toBe(29);

        const exact57Risk: MassDeletionSummary | null = evaluateMassDeletionRisk(
            makeDeletePlan(makeNDeletes(57)),
            100,
            createGuardSettings({
                massDeleteFileThreshold: 0,
                massDeletePercentThreshold: 57
            })
        );
        expect(exact57Risk).not.toBeNull();
        expect(exact57Risk?.deletionPercentage).toBe(57);

        const exact58Risk: MassDeletionSummary | null = evaluateMassDeletionRisk(
            makeDeletePlan(makeNDeletes(29)),
            50,
            createGuardSettings({
                massDeleteFileThreshold: 0,
                massDeletePercentThreshold: 58
            })
        );
        expect(exact58Risk).not.toBeNull();
        expect(exact58Risk?.deletionPercentage).toBe(58);

        expect(
            evaluateMassDeletionRisk(
                makeDeletePlan(makeNDeletes(28)),
                100,
                createGuardSettings({
                    massDeleteFileThreshold: 0,
                    massDeletePercentThreshold: 29
                })
            )
        ).toBeNull();
        expect(
            evaluateMassDeletionRisk(
                makeDeletePlan(makeNDeletes(1)),
                Number.MAX_SAFE_INTEGER,
                createGuardSettings({
                    massDeleteFileThreshold: 0,
                    massDeletePercentThreshold: 1
                })
            )
        ).toBeNull();
    });

    it("aborts executePlan before any state, local, or remote mutation when confirmMassDeletion is null, declined, throws, or signal aborts", async () => {
        const t1: number = 1700000000000;
        const makeState = (
            path: string,
            isDirectory: boolean = false
        ): SyncStateRecord => ({
            etag: `etag-${path}`,
            isDirectory,
            lastSyncTime: t1,
            localMtime: t1,
            path,
            remoteMtime: t1,
            size: isDirectory ? 0 : 5
        });

        const createFixture = () => {
            const stateStore: SyncStateStore = new SyncStateStore(
                {
                    exists: async (): Promise<boolean> => false,
                    mkdir: async (): Promise<void> => undefined,
                    read: async (): Promise<string> => "{}",
                    write: async (): Promise<void> => undefined
                } as unknown as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            // 10 tracked non-excluded files + 1 directory + 1 excluded custom-ignored file
            for (let i: number = 1; i <= 10; i += 1) {
                stateStore.upsertRecord(makeState(`note-${i}.md`));
            }
            stateStore.upsertRecord(makeState("Folder", true));
            stateStore.upsertRecord(makeState("Ignored/skip.md"));
            stateStore.upsertRecord(makeState("stale-prune.md"));

            const pruneSpy = vi.spyOn(stateStore, "pruneExcludedRecords");
            const removeRecordSpy = vi.spyOn(stateStore, "removeRecord");
            const saveSpy = vi.spyOn(stateStore, "save");

            const adapter = {
                exists: vi.fn(async (): Promise<boolean> => true),
                mkdir: vi.fn(async (): Promise<void> => undefined),
                remove: vi.fn(async (): Promise<void> => undefined),
                rmdir: vi.fn(async (): Promise<void> => undefined),
                trashLocal: vi.fn(async (): Promise<void> => undefined),
                writeBinary: vi.fn(async (): Promise<void> => undefined)
            };
            const client = {
                createDirectory: vi.fn(async (): Promise<void> => undefined),
                deleteItem: vi.fn(async (): Promise<void> => undefined),
                statRemote: vi.fn(async () => null),
                uploadFile: vi.fn(async (): Promise<void> => undefined)
            };
            const plan: SyncPlan = makeDeletePlan(
                [
                    {
                        depth: 1,
                        isDirectory: false,
                        path: "stale-prune.md",
                        type: "prune_state"
                    },
                    {
                        depth: 1,
                        isDirectory: true,
                        path: "NewDir",
                        type: "create_local_dir"
                    },
                    {
                        depth: 1,
                        isDirectory: false,
                        path: "note-1.md",
                        type: "delete_local"
                    },
                    {
                        depth: 1,
                        isDirectory: false,
                        path: "note-2.md",
                        type: "delete_remote"
                    }
                ],
                t1
            );
            const customMatchers: ReadonlyArray<CompiledIgnoreRule> =
                util.compileIgnorePatterns(["Ignored/**"]);
            return {
                adapter,
                client,
                customMatchers,
                plan,
                pruneSpy,
                removeRecordSpy,
                saveSpy,
                stateStore
            };
        };

        // 1. Fail-closed when confirmMassDeletion is null (default)
        {
            const fx = createFixture();
            const engine: SyncEngine = new SyncEngine(
                { adapter: fx.adapter, configDir: TEST_CONFIG_DIR } as unknown as Vault,
                fx.client as unknown as WebDavClient,
                fx.stateStore,
                createGuardSettings({
                    massDeleteFileThreshold: 50,
                    massDeletePercentThreshold: 10
                })
            );
            const result: SyncResult = await engine.executePlan(
                fx.plan,
                [makeLocal("note-1.md", t1, 5)],
                [makeRemote("note-2.md", t1, 5, "etag-note-2.md")],
                [],
                undefined,
                fx.customMatchers
            );
            expect(result.aborted).toBe(true);
            expect(result.cancelled).toBeUndefined();
            expect(result.errors).toEqual([
                "Mass deletion aborted by safety guard."
            ]);
            expect(result.summary.errors).toBe(1);
            expect(result.events).toContainEqual({
                kind: "error",
                message: "Mass deletion aborted by safety guard."
            });
            expect(fx.pruneSpy).not.toHaveBeenCalled();
            expect(fx.removeRecordSpy).not.toHaveBeenCalled();
            expect(fx.saveSpy).not.toHaveBeenCalled();
            expect(fx.adapter.mkdir).not.toHaveBeenCalled();
            expect(fx.adapter.trashLocal).not.toHaveBeenCalled();
            expect(fx.client.createDirectory).not.toHaveBeenCalled();
            expect(fx.client.deleteItem).not.toHaveBeenCalled();
            expect(fx.client.statRemote).not.toHaveBeenCalled();
            expect(fx.client.uploadFile).not.toHaveBeenCalled();
        }

        // 2. User declines confirmation modal (resolves false)
        {
            const fx = createFixture();
            const confirmSpy = vi.fn(
                async (risk: MassDeletionSummary): Promise<boolean> => {
                    // 10 note-*.md + 1 stale-prune.md = 11 non-dir non-excluded tracked files
                    expect(risk.totalTrackedFiles).toBe(11);
                    expect(risk.totalDeletions).toBe(2);
                    expect(risk.affectedPaths).toEqual(["note-1.md", "note-2.md"]);
                    return false;
                }
            );
            const engine: SyncEngine = new SyncEngine(
                { adapter: fx.adapter, configDir: TEST_CONFIG_DIR } as unknown as Vault,
                fx.client as unknown as WebDavClient,
                fx.stateStore,
                createGuardSettings(),
                null,
                null,
                confirmSpy
            );
            const result: SyncResult = await engine.executePlan(
                fx.plan,
                [makeLocal("note-1.md", t1, 5)],
                [makeRemote("note-2.md", t1, 5, "etag-note-2.md")],
                [],
                undefined,
                fx.customMatchers
            );
            expect(confirmSpy).toHaveBeenCalledTimes(1);
            expect(result.aborted).toBe(true);
            expect(result.cancelled).toBeUndefined();
            expect(result.errors).toEqual([]);
            expect(result.summary.warnings).toBe(1);
            expect(result.events).toContainEqual({
                kind: "warning",
                message: "Mass deletion aborted by user."
            });
            expect(fx.pruneSpy).not.toHaveBeenCalled();
            expect(fx.adapter.trashLocal).not.toHaveBeenCalled();
            expect(fx.client.deleteItem).not.toHaveBeenCalled();
        }

        // 3. Callback throws regular error -> fails closed with redacted message
        {
            const fx = createFixture();
            const engine: SyncEngine = new SyncEngine(
                { adapter: fx.adapter, configDir: TEST_CONFIG_DIR } as unknown as Vault,
                fx.client as unknown as WebDavClient,
                fx.stateStore,
                createGuardSettings(),
                null,
                null,
                async (): Promise<boolean> => {
                    throw new Error(
                        "Modal crashed at https://alice:super-secret@cloud.example.com"
                    );
                }
            );
            const result: SyncResult = await engine.executePlan(
                fx.plan,
                [makeLocal("note-1.md", t1, 5)],
                [makeRemote("note-2.md", t1, 5, "etag-note-2.md")],
                [],
                undefined,
                fx.customMatchers
            );
            expect(result.aborted).toBe(true);
            expect(result.errors).toHaveLength(1);
            expect(result.errors[0]).toContain(
                "Mass deletion confirmation failed:"
            );
            expect(result.errors[0]).not.toContain("super-secret");
            expect(result.summary.errors).toBe(1);
            expect(fx.pruneSpy).not.toHaveBeenCalled();
        }

        // 4. Signal aborts while confirmation is pending (even if callback resolves true or throws SyncCancelledError)
        {
            const fx = createFixture();
            const controller: AbortController = new AbortController();
            const engine: SyncEngine = new SyncEngine(
                { adapter: fx.adapter, configDir: TEST_CONFIG_DIR } as unknown as Vault,
                fx.client as unknown as WebDavClient,
                fx.stateStore,
                createGuardSettings(),
                null,
                null,
                async (): Promise<boolean> => {
                    controller.abort();
                    return true;
                }
            );
            const result: SyncResult = await engine.executePlan(
                fx.plan,
                [makeLocal("note-1.md", t1, 5)],
                [makeRemote("note-2.md", t1, 5, "etag-note-2.md")],
                [],
                controller.signal,
                fx.customMatchers
            );
            expect(result.cancelled).toBe(true);
            expect(result.aborted).toBeUndefined();
            expect(result.errors).toEqual([]);
            expect(fx.pruneSpy).not.toHaveBeenCalled();
        }

        {
            const fx = createFixture();
            const engine: SyncEngine = new SyncEngine(
                { adapter: fx.adapter, configDir: TEST_CONFIG_DIR } as unknown as Vault,
                fx.client as unknown as WebDavClient,
                fx.stateStore,
                createGuardSettings(),
                null,
                null,
                async (): Promise<boolean> => {
                    throw new SyncCancelledError();
                }
            );
            const result: SyncResult = await engine.executePlan(
                fx.plan,
                [makeLocal("note-1.md", t1, 5)],
                [makeRemote("note-2.md", t1, 5, "etag-note-2.md")],
                [],
                undefined,
                fx.customMatchers
            );
            expect(result.cancelled).toBe(true);
            expect(result.aborted).toBeUndefined();
            expect(result.errors).toEqual([]);
        }

        // 5. User confirms (resolves true) -> proceeds normally and omits aborted
        {
            const fx = createFixture();
            const engine: SyncEngine = new SyncEngine(
                { adapter: fx.adapter, configDir: TEST_CONFIG_DIR } as unknown as Vault,
                fx.client as unknown as WebDavClient,
                fx.stateStore,
                createGuardSettings(),
                null,
                null,
                async (): Promise<boolean> => true
            );
            const result: SyncResult = await engine.executePlan(
                fx.plan,
                [makeLocal("note-1.md", t1, 5)],
                [makeRemote("note-2.md", t1, 5, "etag-note-2.md")],
                [],
                undefined,
                fx.customMatchers
            );
            expect(result.aborted).toBeUndefined();
            expect(result.cancelled).toBeUndefined();
            expect(result.deletedLocal).toBe(1);
            expect(result.deletedRemote).toBe(1);
            expect(fx.adapter.trashLocal).toHaveBeenCalledWith("note-1.md");
            expect(fx.client.deleteItem).toHaveBeenCalledWith(
                "note-2.md",
                false,
                undefined,
                "etag-note-2.md"
            );
        }
    });

    it("skips stateStore.save(), cadence/ignore-signature updates, and restores empty remoteTarget in runSync() when aborted", async () => {
        const t1: number = 1700000000000;
        const targetUrl: string =
            "https://cloud.example.com/remote.php/dav/files/alice/Vault";
        const initialRecords: Record<string, SyncStateRecord> = {};
        for (let i: number = 1; i <= 10; i += 1) {
            initialRecords[`note-${i}.md`] = {
                etag: `etag-${i}`,
                isDirectory: false,
                lastSyncTime: t1,
                localMtime: t1,
                path: `note-${i}.md`,
                remoteMtime: t1,
                size: 4
            };
        }
        const persistedStateJson: string = JSON.stringify({
            ignoreRulesSignature: "old-sig",
            records: initialRecords,
            remoteTarget: "",
            syncsSinceFullWalk: 3,
            version: 1
        });
        const writeSpy = vi.fn(async (): Promise<void> => undefined);
        const adapter = {
            exists: async (path: string): Promise<boolean> =>
                path === TEST_STATE_PATH,
            list: async (): Promise<ListedFiles> => ({
                files: Array.from(
                    { length: 8 },
                    (_unused: unknown, index: number): string =>
                        `note-${index + 3}.md`
                ),
                folders: []
            }),
            mkdir: async (): Promise<void> => undefined,
            read: async (): Promise<string> => persistedStateJson,
            stat: async (): Promise<Stat> => ({
                ctime: t1,
                mtime: t1,
                size: 4,
                type: "file"
            }),
            write: writeSpy
        };
        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as unknown as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const saveSpy = vi.spyOn(stateStore, "save");
        const deleteItemSpy = vi.fn(async (): Promise<void> => undefined);

        const engine: SyncEngine = new SyncEngine(
            { adapter, configDir: TEST_CONFIG_DIR } as unknown as Vault,
            {
                deleteItem: deleteItemSpy,
                ensureRemoteBaseDir: async (): Promise<void> => undefined,
                getRemoteTarget: (): string => targetUrl,
                walkRemote: async (): Promise<RemoteItem[]> =>
                    Array.from(
                        { length: 10 },
                        (_unused: unknown, index: number): RemoteItem =>
                            makeRemote(
                                `note-${index + 1}.md`,
                                t1,
                                4,
                                `etag-${index + 1}`
                            )
                    )
            } as unknown as WebDavClient,
            stateStore,
            createGuardSettings({
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10
            }),
            null,
            null,
            async (): Promise<boolean> => false
        );

        const result: SyncResult = await engine.runSync();
        expect(result.aborted).toBe(true);
        expect(result.summary.warnings).toBe(1);
        expect(deleteItemSpy).not.toHaveBeenCalled();
        expect(saveSpy).not.toHaveBeenCalled();
        expect(writeSpy).not.toHaveBeenCalled();
        expect(stateStore.getRemoteTarget()).toBe("");
        expect(stateStore.getSyncsSinceFullWalk()).toBe(3);
        expect(stateStore.getIgnoreRulesSignature()).toBe("old-sig");
    });

    it("enforces mass deletion guard in runTargetedSync() before Phase 1-4 mutations and ignores untracked, directory, and excluded deletes", async () => {
        const t1: number = 1700000000000;
        const targetUrl: string =
            "https://cloud.example.com/remote.php/dav/files/alice/Vault";

        const buildTargetedSetup = (
            confirmHandler:
                | ((
                      summary: MassDeletionSummary,
                      signal?: AbortSignal
                  ) => Promise<boolean>)
                | null,
            settingsOverrides: Partial<VaultDavSettings> = {}
        ) => {
            const records: Record<string, SyncStateRecord> = {};
            for (let i: number = 1; i <= 10; i += 1) {
                records[`note-${i}.md`] = {
                    etag: `etag-${i}`,
                    isDirectory: false,
                    lastSyncTime: t1,
                    localMtime: t1,
                    path: `note-${i}.md`,
                    remoteMtime: t1,
                    size: 4
                };
            }
            records.EmptyDir = {
                etag: "etag-dir",
                isDirectory: true,
                lastSyncTime: t1,
                localMtime: t1,
                path: "EmptyDir",
                remoteMtime: t1,
                size: 0
            };
            const stateJson: string = JSON.stringify({
                records,
                remoteTarget: "",
                version: 1
            });
            const writeSpy = vi.fn(async (): Promise<void> => undefined);
            const adapter = {
                exists: vi.fn(async (path: string): Promise<boolean> =>
                    path === TEST_STATE_PATH || path === "new-file.md"
                ),
                mkdir: vi.fn(async (): Promise<void> => undefined),
                read: vi.fn(async (): Promise<string> => stateJson),
                readBinary: vi.fn(
                    async (): Promise<ArrayBuffer> =>
                        new TextEncoder().encode("hello").buffer
                ),
                stat: vi.fn(async (path: string): Promise<Stat | null> => {
                    if (path === "new-file.md") {
                        return { ctime: t1, mtime: t1, size: 5, type: "file" };
                    }
                    return null;
                }),
                write: writeSpy
            };
            const stateStore: SyncStateStore = new SyncStateStore(
                adapter as unknown as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const saveSpy = vi.spyOn(stateStore, "save");
            const client = {
                createDirectory: vi.fn(async (): Promise<void> => undefined),
                deleteItem: vi.fn(async (): Promise<void> => undefined),
                ensureRemoteBaseDir: vi.fn(async (): Promise<void> => undefined),
                getRemoteTarget: (): string => targetUrl,
                listDirectory: vi.fn(async () => ({ items: [], self: null })),
                statRemote: vi.fn(async (path: string) =>
                    path === "note-1.md"
                        ? makeRemote("note-1.md", t1, 4, "etag-1")
                        : null
                ),
                uploadFile: vi.fn(async (): Promise<void> => undefined)
            };
            const engine: SyncEngine = new SyncEngine(
                { adapter, configDir: TEST_CONFIG_DIR } as unknown as Vault,
                client as unknown as WebDavClient,
                stateStore,
                createGuardSettings(settingsOverrides),
                null,
                null,
                confirmHandler
            );
            return { adapter, client, engine, saveSpy, stateStore, writeSpy };
        };

        const mixedEvents: QueuedVaultEvent[] = [
            { isDirectory: true, path: "NewDir", timestamp: t1, type: "create" },
            { isDirectory: false, path: "new-file.md", timestamp: t1, type: "create" },
            { isDirectory: false, path: "note-1.md", timestamp: t1, type: "delete" },
            { isDirectory: false, path: "NOTE-1.md", timestamp: t1, type: "delete" },
            { isDirectory: false, path: "note-2.md", timestamp: t1, type: "delete" },
            { isDirectory: false, path: "untracked.md", timestamp: t1, type: "delete" },
            { isDirectory: true, path: "EmptyDir", timestamp: t1, type: "delete" },
            { isDirectory: false, path: ".git/HEAD", timestamp: t1, type: "delete" }
        ];

        // 1. Fail-closed when confirmMassDeletion is null -> blocks BEFORE Phase 1/2/3/4 and stateStore.save()
        {
            const fx = buildTargetedSetup(null);
            const result: SyncResult = await fx.engine.runTargetedSync(mixedEvents);
            expect(result.aborted).toBe(true);
            expect(result.errors).toEqual([
                "Mass deletion aborted by safety guard."
            ]);
            expect(fx.client.createDirectory).not.toHaveBeenCalled();
            expect(fx.client.uploadFile).not.toHaveBeenCalled();
            expect(fx.client.deleteItem).not.toHaveBeenCalled();
            expect(fx.saveSpy).not.toHaveBeenCalled();
            expect(fx.stateStore.getRemoteTarget()).toBe("");
        }

        // 2. Declined callback -> aborts with warning and exact deduplicated tracked summary
        {
            const confirmSpy = vi.fn(
                async (risk: MassDeletionSummary): Promise<boolean> => {
                    expect(risk).toEqual({
                        affectedPaths: ["note-1.md", "note-2.md"],
                        deleteLocalCount: 0,
                        deleteRemoteCount: 2,
                        deletionPercentage: 20,
                        totalDeletions: 2,
                        totalTrackedFiles: 10
                    });
                    return false;
                }
            );
            const fx = buildTargetedSetup(confirmSpy);
            const result: SyncResult = await fx.engine.runTargetedSync(mixedEvents);
            expect(confirmSpy).toHaveBeenCalledTimes(1);
            expect(result.aborted).toBe(true);
            expect(result.summary.warnings).toBe(1);
            expect(fx.client.createDirectory).not.toHaveBeenCalled();
            expect(fx.client.uploadFile).not.toHaveBeenCalled();
            expect(fx.client.deleteItem).not.toHaveBeenCalled();
            expect(fx.saveSpy).not.toHaveBeenCalled();
        }

        // 3. AbortSignal cancels cleanly during targeted confirmation
        {
            const controller: AbortController = new AbortController();
            const fx = buildTargetedSetup(async (): Promise<boolean> => {
                controller.abort();
                return true;
            });
            const result: SyncResult = await fx.engine.runTargetedSync(
                mixedEvents,
                controller.signal
            );
            expect(result.cancelled).toBe(true);
            expect(result.aborted).toBeUndefined();
            expect(fx.client.createDirectory).not.toHaveBeenCalled();
            expect(fx.saveSpy).not.toHaveBeenCalled();
        }

        // 4. Untracked, directory, and excluded deletes alone do NOT trigger guard
        {
            const confirmSpy = vi.fn(async (): Promise<boolean> => false);
            const fx = buildTargetedSetup(confirmSpy, {
                massDeleteFileThreshold: 1,
                massDeletePercentThreshold: 1
            });
            const nonTrackedDeletes: QueuedVaultEvent[] = [
                {
                    isDirectory: false,
                    path: "never-synced.md",
                    timestamp: t1,
                    type: "delete"
                },
                {
                    isDirectory: true,
                    path: "EmptyDir",
                    timestamp: t1,
                    type: "delete"
                },
                {
                    isDirectory: false,
                    path: ".obsidian/workspace.json",
                    timestamp: t1,
                    type: "delete"
                }
            ];
            const result: SyncResult =
                await fx.engine.runTargetedSync(nonTrackedDeletes);
            expect(confirmSpy).not.toHaveBeenCalled();
            expect(result.aborted).toBeUndefined();
        }

        // 5. Confirmed callback -> proceeds through targeted sync normally
        {
            const confirmSpy = vi.fn(async (): Promise<boolean> => true);
            const fx = buildTargetedSetup(confirmSpy);
            const result: SyncResult = await fx.engine.runTargetedSync([
                { isDirectory: false, path: "note-1.md", timestamp: t1, type: "delete" }
            ]);
            expect(confirmSpy).toHaveBeenCalledTimes(1);
            expect(result.aborted).toBeUndefined();
            expect(result.deletedRemote).toBe(1);
            expect(fx.client.deleteItem).toHaveBeenCalledWith(
                "note-1.md",
                false,
                undefined,
                "etag-1"
            );
        }

        // 6. Below threshold -> deletes without invoking confirmation callback
        {
            const confirmSpy = vi.fn(async (): Promise<boolean> => false);
            const fx = buildTargetedSetup(confirmSpy, {
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 20
            });
            const result: SyncResult = await fx.engine.runTargetedSync([
                { isDirectory: false, path: "note-1.md", timestamp: t1, type: "delete" }
            ]);
            expect(confirmSpy).not.toHaveBeenCalled();
            expect(result.aborted).toBeUndefined();
            expect(result.deletedRemote).toBe(1);
            expect(fx.client.deleteItem).toHaveBeenCalledTimes(1);
        }

        // 7. Renaming tracked files into an ignored folder routes to phase3FileDeletes and triggers guard
        {
            const fx = buildTargetedSetup(null, {
                ignorePatterns: "Ignored/**"
            });
            const result: SyncResult = await fx.engine.runTargetedSync([
                {
                    isDirectory: false,
                    oldPath: "note-1.md",
                    path: "Ignored/note-1.md",
                    timestamp: t1,
                    type: "rename"
                }
            ]);
            expect(result.aborted).toBe(true);
            expect(fx.client.deleteItem).not.toHaveBeenCalled();
            expect(fx.saveSpy).not.toHaveBeenCalled();
        }
    });
});

describe("Interactive conflict resolution (SyncEngine)", () => {
    it("routes interactive conflicts through serialized handler with keep_local, keep_remote, merge, keep_both, fallback, validation, tainting, and abort guards", async () => {
        const t1: number = 1700000000000;
        const t2: number = 1700000060000;
        const encode = (text: string): ArrayBuffer => {
            const bytes: Uint8Array = new TextEncoder().encode(text);
            const buf: ArrayBuffer = new ArrayBuffer(bytes.byteLength);
            new Uint8Array(buf).set(bytes);
            return buf;
        };
        const decode = (buf: ArrayBuffer): string =>
            new TextDecoder("utf-8").decode(new Uint8Array(buf));

        const buildFixture = (
            resolver: ConflictResolutionHandler | null,
            options: {
                localFiles?: Record<string, string>;
                remoteFiles?: Record<string, string>;
                uploadError?: Error;
            } = {}
        ) => {
            const localFiles: Map<string, ArrayBuffer> = new Map<
                string,
                ArrayBuffer
            >();
            for (const [k, v] of Object.entries(
                options.localFiles ?? { "Dir/note.md": "local text" }
            )) {
                localFiles.set(k, encode(v));
            }
            const remoteFiles: Map<string, ArrayBuffer> = new Map<
                string,
                ArrayBuffer
            >();
            for (const [k, v] of Object.entries(
                options.remoteFiles ?? { "Dir/note.md": "remote text" }
            )) {
                remoteFiles.set(k, encode(v));
            }
            const mutatedPaths: string[] = [];
            const uploadedCalls: Array<{ content: string; path: string }> = [];
            const statMtimes: Map<string, number> = new Map<string, number>();
            let storedStateJson: string = "";

            const adapter: DataAdapter = {
                exists: vi.fn(async (path: string): Promise<boolean> =>
                    path === TEST_STATE_PATH
                        ? storedStateJson !== ""
                        : localFiles.has(path)
                ),
                list: vi.fn(async (): Promise<ListedFiles> => ({
                    files: Array.from(localFiles.keys()),
                    folders: ["Dir"]
                })),
                mkdir: vi.fn().mockResolvedValue(undefined),
                read: vi.fn(async (path: string): Promise<string> =>
                    path === TEST_STATE_PATH ? storedStateJson : "{}"
                ),
                readBinary: vi.fn(async (path: string): Promise<ArrayBuffer> => {
                    const found: ArrayBuffer | undefined = localFiles.get(path);
                    if (found === undefined) {
                        throw new Error(`Missing local file: ${path}`);
                    }
                    return found;
                }),
                stat: vi.fn(async (path: string): Promise<Stat | null> => {
                    const found: ArrayBuffer | undefined = localFiles.get(path);
                    if (found === undefined) {
                        return null;
                    }
                    return {
                        ctime: t1,
                        mtime: statMtimes.get(path) ?? t2,
                        size: found.byteLength,
                        type: "file"
                    };
                }),
                write: vi.fn(async (path: string, data: string): Promise<void> => {
                    if (path === TEST_STATE_PATH) {
                        storedStateJson = data;
                    }
                }),
                writeBinary: vi.fn(
                    async (
                        path: string,
                        content: ArrayBuffer,
                        opts?: { mtime?: number }
                    ): Promise<void> => {
                        localFiles.set(path, content);
                        if (opts?.mtime !== undefined) {
                            statMtimes.set(path, opts.mtime);
                        }
                    }
                )
            } as unknown as DataAdapter;

            const vault: Vault = {
                adapter,
                configDir: TEST_CONFIG_DIR
            } as unknown as Vault;
            const stateStore: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            stateStore.upsertRecord({
                etag: "dir-etag-old",
                isDirectory: true,
                lastSyncTime: t1,
                localMtime: t1,
                path: "Dir",
                remoteMtime: t1,
                size: 0
            });
            for (const path of localFiles.keys()) {
                stateStore.upsertRecord({
                    etag: "base-etag",
                    isDirectory: false,
                    lastSyncTime: t1,
                    localMtime: t1,
                    path,
                    remoteMtime: t1,
                    size: 4
                });
            }

            stateStore.setRemoteTarget("https://c/dav/V");
            storedStateJson = JSON.stringify({
                records: stateStore.getAll(),
                remoteTarget: "https://c/dav/V",
                version: 1
            });

            const statRemoteSpy = vi.fn(
                async (path: string): Promise<RemoteItem | null> => {
                    if (path === "Dir") {
                        return {
                            etag: "dir-etag-fresh",
                            href: "/remote.php/dav/files/u/V/Dir/",
                            isDirectory: true,
                            mtime: t2,
                            path: "Dir",
                            size: 0
                        };
                    }
                    const buf: ArrayBuffer | undefined = remoteFiles.get(path);
                    if (buf === undefined) {
                        return null;
                    }
                    return {
                        etag: "remote-etag",
                        href: `/remote.php/dav/files/u/V/${path}`,
                        isDirectory: false,
                        mtime: t2,
                        path,
                        size: buf.byteLength
                    };
                }
            );
            const client: WebDavClient = {
                downloadFileWithMetadata: vi.fn(
                    async (path: string) => {
                        const buf: ArrayBuffer | undefined =
                            remoteFiles.get(path);
                        if (buf === undefined) {
                            throw new Error(`Missing remote file: ${path}`);
                        }
                        return {
                            content: buf,
                            etag: "remote-etag",
                            mtime: t2
                        };
                    }
                ),
                ensureDirectoryPath: vi.fn().mockResolvedValue(undefined),
                ensureRemoteBaseDir: vi.fn().mockResolvedValue(undefined),
                getRemoteTarget: vi.fn().mockReturnValue("https://c/dav/V"),
                getRemoteTargetKey: vi.fn().mockReturnValue("https://c/dav/V"),
                statRemote: statRemoteSpy,
                uploadFile: vi.fn(
                    async (path: string, content: ArrayBuffer) => {
                        if (options.uploadError !== undefined) {
                            throw options.uploadError;
                        }
                        uploadedCalls.push({
                            content: decode(content),
                            path
                        });
                        remoteFiles.set(path, content);
                        return {
                            etag: "uploaded-etag",
                            href: `/remote.php/dav/files/u/V/${path}`,
                            isDirectory: false,
                            mtime: t2 + 5000,
                            path,
                            size: content.byteLength
                        };
                    }
                )
            } as unknown as WebDavClient;

            const settings: VaultDavSettings = {
                appPasswordSecret: "s",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                conflictStrategy: "interactive",
                enableRealtimeSync: false,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "V",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "u"
            };

            const engine: SyncEngine = new SyncEngine(
                vault,
                client,
                stateStore,
                settings,
                null,
                (p: string): void => {
                    mutatedPaths.push(p);
                },
                null,
                resolver
            );
            const localItems: LocalItem[] = [
                makeLocal("Dir", t1, 0, true),
                ...Array.from(localFiles.entries()).map(
                    ([path, buf]): LocalItem => makeLocal(path, t2, buf.byteLength)
                )
            ];
            const remoteItems: RemoteItem[] = [
                makeRemote("Dir", t1, 0, "dir-etag-new", true),
                ...Array.from(remoteFiles.entries()).map(
                    ([path, buf]): RemoteItem =>
                        makeRemote(path, t2, buf.byteLength, "remote-etag")
                )
            ];
            const plan: SyncPlan = {
                actions: Array.from(localFiles.keys()).map(
                    (path): SyncAction => ({
                        depth: util.getPathDepth(path),
                        isDirectory: false,
                        path,
                        type: "conflict"
                    })
                ),
                timestamp: t2 + 1000,
                warnings: []
            };
            return {
                adapter,
                client,
                engine,
                localFiles,
                localItems,
                mutatedPaths,
                plan,
                remoteFiles,
                remoteItems,
                statRemoteSpy,
                stateStore,
                uploadedCalls
            };
        };

        // 1. Identical content skips interactive handler
        {
            const resolver = vi.fn(
                async (): Promise<ConflictResolutionDecision> => ({
                    choice: "keep_local"
                })
            );
            const fx = buildFixture(resolver, {
                localFiles: { "Dir/note.md": "same content" },
                remoteFiles: { "Dir/note.md": "same content" }
            });
            const res: SyncResult = await fx.engine.executePlan(
                fx.plan,
                fx.localItems,
                fx.remoteItems
            );
            expect(resolver).not.toHaveBeenCalled();
            expect(res.summary.conflictsIdentical).toBe(1);
            expect(res.summary.conflictsInteractive).toBe(0);
        }

        // 2. Null handler falls back losslessly to keep_both
        {
            const fx = buildFixture(null);
            const res: SyncResult = await fx.engine.executePlan(
                fx.plan,
                fx.localItems,
                fx.remoteItems
            );
            expect(res.summary.conflictsKeepBoth).toBe(1);
            expect(res.summary.conflictsInteractive).toBe(0);
            expect(res.events[0]?.resolution).toBe("keep_both");
            expect(res.events[0]?.conflictCopyPath).toBeDefined();
        }

        // 3. keep_local uploads local, updates state, taints Dir, increments conflictsInteractive
        {
            const resolver = vi.fn(
                async (
                    ctx: ConflictModalContext
                ): Promise<ConflictResolutionDecision> => {
                    expect(ctx.path).toBe("Dir/note.md");
                    expect(decode(ctx.localContent ?? new ArrayBuffer(0))).toBe("local text");
                    expect(decode(ctx.remoteContent ?? new ArrayBuffer(0))).toBe("remote text");
                    return { choice: "keep_local" };
                }
            );
            const fx = buildFixture(resolver);
            const res: SyncResult = await fx.engine.executePlan(
                fx.plan,
                fx.localItems,
                fx.remoteItems
            );
            expect(resolver).toHaveBeenCalledTimes(1);
            expect(res.summary.conflictsInteractive).toBe(1);
            expect(res.events[0]?.resolution).toBe("interactive_local");
            expect(fx.uploadedCalls).toEqual([
                { content: "local text", path: "Dir/note.md" }
            ]);
            expect(fx.stateStore.getRecord("Dir/note.md")?.etag).toBe(
                "uploaded-etag"
            );
            // Dir was tainted -> stored folder ETag cleared for next walk refresh
            expect(fx.stateStore.getRecord("Dir")?.etag).toBe("");
        }

        // 4. keep_remote writes remote locally, notifies echo suppression, does NOT taint Dir
        {
            const fx = buildFixture(async () => ({ choice: "keep_remote" }));
            const res: SyncResult = await fx.engine.executePlan(
                fx.plan,
                fx.localItems,
                fx.remoteItems
            );
            expect(res.summary.conflictsInteractive).toBe(1);
            expect(res.summary.bytesUploaded).toBe(0);
            expect(res.events[0]?.resolution).toBe("interactive_remote");
            expect(decode(fx.localFiles.get("Dir/note.md") as ArrayBuffer)).toBe(
                "remote text"
            );
            expect(fx.mutatedPaths).toContain("Dir/note.md");
            expect(fx.uploadedCalls).toHaveLength(0);
            expect(fx.stateStore.getRecord("Dir")?.etag).toBe("dir-etag-new");
        }

        // 5. merge writes locally FIRST, notifies echo suppression, uploads merged, taints Dir
        {
            const mergedBuf: ArrayBuffer = encode("merged final content");
            const fx = buildFixture(async () => ({
                choice: "merge",
                mergedContent: mergedBuf
            }));
            const res: SyncResult = await fx.engine.executePlan(
                fx.plan,
                fx.localItems,
                fx.remoteItems
            );
            expect(res.summary.conflictsInteractive).toBe(1);
            expect(res.events[0]?.resolution).toBe("interactive_merged");
            expect(decode(fx.localFiles.get("Dir/note.md") as ArrayBuffer)).toBe(
                "merged final content"
            );
            expect(fx.mutatedPaths).toContain("Dir/note.md");
            expect(fx.uploadedCalls).toEqual([
                { content: "merged final content", path: "Dir/note.md" }
            ]);
            expect(fx.stateStore.getRecord("Dir")?.etag).toBe("");
            expect(fx.stateStore.getRecord("Dir/note.md")?.size).toBe(
                mergedBuf.byteLength
            );
        }

        // 5b. merge preserves local merged file if upload fails
        {
            const mergedBuf: ArrayBuffer = encode("saved before upload fail");
            const fx = buildFixture(
                async () => ({ choice: "merge", mergedContent: mergedBuf }),
                { uploadError: new Error("HTTP 503") }
            );
            const res: SyncResult = await fx.engine.executePlan(
                fx.plan,
                fx.localItems,
                fx.remoteItems
            );
            expect(res.errors).toHaveLength(1);
            expect(decode(fx.localFiles.get("Dir/note.md") as ArrayBuffer)).toBe(
                "saved before upload fail"
            );
            expect(fx.mutatedPaths).toContain("Dir/note.md");
        }

        // 6. keep_both falls through to conflict copy flow
        {
            const fx = buildFixture(async () => ({ choice: "keep_both" }));
            const res: SyncResult = await fx.engine.executePlan(
                fx.plan,
                fx.localItems,
                fx.remoteItems
            );
            expect(res.summary.conflictsKeepBoth).toBe(1);
            expect(res.summary.conflictsInteractive).toBe(0);
            expect(res.events[0]?.resolution).toBe("keep_both");
        }

        // 7. Rejects missing/invalid mergedContent, oversized mergedContent, and malformed choice
        {
            const missingFx = buildFixture(async () => ({ choice: "merge" }));
            const missingRes: SyncResult = await missingFx.engine.executePlan(
                missingFx.plan,
                missingFx.localItems,
                missingFx.remoteItems
            );
            expect(missingRes.errors[0]).toContain("ArrayBuffer");

            const hugeBuf: ArrayBuffer = new ArrayBuffer(1);
            Object.defineProperty(hugeBuf, "byteLength", {
                value: 1024 * 1024 * 1024 + 1
            });
            const hugeFx = buildFixture(async () => ({
                choice: "merge",
                mergedContent: hugeBuf
            }));
            const hugeRes: SyncResult = await hugeFx.engine.executePlan(
                hugeFx.plan,
                hugeFx.localItems,
                hugeFx.remoteItems
            );
            expect(hugeRes.errors[0]).toContain("exceeds");

            const badChoiceFx = buildFixture(
                async () =>
                    ({
                        choice: "bogus"
                    }) as unknown as ConflictResolutionDecision
            );
            const badChoiceRes: SyncResult = await badChoiceFx.engine.executePlan(
                badChoiceFx.plan,
                badChoiceFx.localItems,
                badChoiceFx.remoteItems
            );
            expect(badChoiceRes.errors[0]).toContain("Unsupported");
        }

        // 8. Serializes concurrent prompts (max 1 active at once) and does not poison queue on error
        {
            let activePrompts: number = 0;
            let maxActivePrompts: number = 0;
            let callCount: number = 0;
            const fx = buildFixture(
                async (
                    ctx: ConflictModalContext
                ): Promise<ConflictResolutionDecision> => {
                    activePrompts += 1;
                    maxActivePrompts = Math.max(maxActivePrompts, activePrompts);
                    callCount += 1;
                    await new Promise<void>((resolve) =>
                        window.setTimeout(resolve, 10)
                    );
                    activePrompts -= 1;
                    if (ctx.path === "Dir/a.md") {
                        throw new Error("Modal error");
                    }
                    return { choice: "keep_local" };
                },
                {
                    localFiles: {
                        "Dir/a.md": "local-a",
                        "Dir/b.md": "local-b",
                        "Dir/c.md": "local-c"
                    },
                    remoteFiles: {
                        "Dir/a.md": "remote-a",
                        "Dir/b.md": "remote-b",
                        "Dir/c.md": "remote-c"
                    }
                }
            );
            const res: SyncResult = await fx.engine.executePlan(
                fx.plan,
                fx.localItems,
                fx.remoteItems
            );
            expect(callCount).toBe(3);
            expect(maxActivePrompts).toBe(1);
            expect(res.errors).toHaveLength(1);
            expect(res.summary.conflictsInteractive).toBe(2);
        }

        // 9. AbortSignal mid-prompt cancels cleanly without writing files or invoking queued prompts
        {
            const controller: AbortController = new AbortController();
            const promptedPaths: string[] = [];
            const fx = buildFixture(
                async (
                    ctx: ConflictModalContext
                ): Promise<ConflictResolutionDecision> => {
                    promptedPaths.push(ctx.path);
                    controller.abort();
                    return { choice: "keep_remote" };
                },
                {
                    localFiles: {
                        "Dir/a.md": "local-a",
                        "Dir/b.md": "local-b"
                    },
                    remoteFiles: {
                        "Dir/a.md": "remote-a",
                        "Dir/b.md": "remote-b"
                    }
                }
            );
            const res: SyncResult = await fx.engine.executePlan(
                fx.plan,
                fx.localItems,
                fx.remoteItems,
                [],
                controller.signal
            );
            expect(res.cancelled).toBe(true);
            expect(promptedPaths).toHaveLength(1);
            expect(fx.mutatedPaths).toHaveLength(0);
            expect(fx.uploadedCalls).toHaveLength(0);
        }

        // 10. Targeted sync interactive conflict accounting and tainting
        {
            const fx = buildFixture(async () => ({ choice: "keep_local" }));
            const res: SyncResult = await fx.engine.runTargetedSync([
                {
                    isDirectory: false,
                    path: "Dir/note.md",
                    timestamp: t2,
                    type: "modify"
                }
            ]);
            expect(res.summary.conflictsInteractive).toBe(1);
            expect(res.events[0]?.resolution).toBe("interactive_local");
            expect(fx.stateStore.getRecord("Dir")?.etag).toBe("");
        }

        {
            const fx = buildFixture(async () => ({ choice: "keep_remote" }));
            const res: SyncResult = await fx.engine.runTargetedSync([
                {
                    isDirectory: false,
                    path: "Dir/note.md",
                    timestamp: t2,
                    type: "modify"
                }
            ]);
            expect(res.summary.conflictsInteractive).toBe(1);
            expect(res.events[0]?.resolution).toBe("interactive_remote");
            expect(fx.stateStore.getRecord("Dir")?.etag).toBe("dir-etag-old");
        }

        {
            const mergedBuf: ArrayBuffer = encode("targeted merged");
            const fx = buildFixture(async () => ({
                choice: "merge",
                mergedContent: mergedBuf
            }));
            const res: SyncResult = await fx.engine.runTargetedSync([
                {
                    isDirectory: false,
                    path: "Dir/note.md",
                    timestamp: t2,
                    type: "modify"
                }
            ]);
            expect(res.summary.conflictsInteractive).toBe(1);
            expect(res.events[0]?.resolution).toBe("interactive_merged");
            expect(decode(fx.localFiles.get("Dir/note.md") as ArrayBuffer)).toBe(
                "targeted merged"
            );
            expect(fx.mutatedPaths).toContain("Dir/note.md");
            expect(fx.uploadedCalls).toEqual([
                { content: "targeted merged", path: "Dir/note.md" }
            ]);
            expect(fx.stateStore.getRecord("Dir")?.etag).toBe("");
        }

        // 11. Deterministically queued prompt aborted before entering resolver + resolver rejection racing abort
        {
            const controller: AbortController = new AbortController();
            const promptedPaths: string[] = [];
            let firstEnteredResolve: () => void = (): void => undefined;
            const firstEntered: Promise<void> = new Promise<void>((resolve) => {
                firstEnteredResolve = resolve;
            });
            let releaseFirstPrompt: () => void = (): void => undefined;
            const firstGate: Promise<void> = new Promise<void>((resolve) => {
                releaseFirstPrompt = resolve;
            });
            let downloadsCompleted: number = 0;
            const fx = buildFixture(
                async (
                    ctx: ConflictModalContext
                ): Promise<ConflictResolutionDecision> => {
                    promptedPaths.push(ctx.path);
                    firstEnteredResolve();
                    await firstGate;
                    throw new Error("Modal closed during abort");
                },
                {
                    localFiles: {
                        "Dir/a.md": "local-a",
                        "Dir/b.md": "local-b"
                    },
                    remoteFiles: {
                        "Dir/a.md": "remote-a",
                        "Dir/b.md": "remote-b"
                    }
                }
            );
            const origDownload = fx.client.downloadFileWithMetadata;
            fx.client.downloadFileWithMetadata = vi.fn(async (path: string) => {
                const downloaded = await origDownload(path);
                downloadsCompleted += 1;
                return downloaded;
            });

            const planPromise: Promise<SyncResult> = fx.engine.executePlan(
                fx.plan,
                fx.localItems,
                fx.remoteItems,
                [],
                controller.signal
            );
            await firstEntered;
            // Flush microtasks so the second conflict is parked on conflictPromptQueue before downloading
            await Promise.resolve();
            await Promise.resolve();
            expect(downloadsCompleted).toBe(1);
            controller.abort();
            releaseFirstPrompt();

            const res: SyncResult = await planPromise;
            expect(res.cancelled).toBe(true);
            expect(res.errors).toHaveLength(0);
            expect(promptedPaths).toEqual(["Dir/a.md"]);
            expect(downloadsCompleted).toBe(1);
            expect(fx.mutatedPaths).toHaveLength(0);
            expect(fx.uploadedCalls).toHaveLength(0);
        }

        // 12. Merge with plan.timestamp = 0 falls back to finite mtime and preserves local write when aborted before upload
        {
            const controller: AbortController = new AbortController();
            const mergedBuf: ArrayBuffer = encode("merged before cancel");
            const fx = buildFixture(async () => ({
                choice: "merge",
                mergedContent: mergedBuf
            }));
            const origWriteBinary = fx.adapter.writeBinary;
            let capturedMtime: number | undefined = undefined;
            fx.adapter.writeBinary = vi.fn(
                async (
                    path: string,
                    content: ArrayBuffer,
                    opts?: { mtime?: number }
                ): Promise<void> => {
                    capturedMtime = opts?.mtime;
                    await origWriteBinary(path, content, opts);
                    controller.abort();
                }
            );
            const zeroTimestampPlan: SyncPlan = {
                ...fx.plan,
                timestamp: 0
            };
            const res: SyncResult = await fx.engine.executePlan(
                zeroTimestampPlan,
                fx.localItems,
                fx.remoteItems,
                [],
                controller.signal
            );
            expect(res.cancelled).toBe(true);
            expect(capturedMtime).toBeDefined();
            expect(Number.isFinite(capturedMtime) && (capturedMtime ?? 0) > 0).toBe(
                true
            );
            expect(decode(fx.localFiles.get("Dir/note.md") as ArrayBuffer)).toBe(
                "merged before cancel"
            );
            expect(fx.mutatedPaths).toContain("Dir/note.md");
            expect(fx.uploadedCalls).toHaveLength(0);
            expect(fx.stateStore.getRecord("Dir/note.md")?.etag).toBe(
                "base-etag"
            );
        }
    });

    it("enforces Red Team hardening across targeted rename fallback, degraded rename mass-delete guard, walkLocal bounds, pre-read size checks, and configDir", async () => {
        const t1: number = 1700000000000;
        const targetUrl: string =
            "https://cloud.example.com/remote.php/dav/files/alice/Vault";
        const baseSettings: VaultDavSettings = {
            appPasswordSecret: "test-secret",
            chunkSizeMB: 10,
            chunkingThresholdMB: 90,
            conflictStrategy: "keep_both",
            enableRealtimeSync: true,
            ignorePatterns: "",
            massDeleteFileThreshold: 5,
            massDeletePercentThreshold: 10,
            maxFileSizeMB: 0,
            pauseAutoSyncOnLowBattery: false,
            realtimeDebounceSeconds: 5,
            remoteBaseDir: "Vault",
            resumeSyncCooldownSeconds: 60,
            serverTarget: "nextcloud",
            startupSyncDelaySeconds: 5,
            syncConfigAppearance: false,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false,
            syncDirection: "bidirectional",
            syncInterval: 0,
            syncLogRetentionDays: 30,
            syncOnReconnect: false,
            syncOnResume: false,
            syncOnStartup: false,
            syncOnlyOnWifi: false,
            url: "https://cloud.example.com",
            username: "alice"
        };

        // 1. Finding 6: SyncEngine constructor throws on invalid non-empty vault.configDir
        {
            const dummyAdapter = {
                exists: vi.fn(async (): Promise<boolean> => false),
                mkdir: vi.fn(async (): Promise<void> => undefined),
                read: vi.fn(async (): Promise<string> => ""),
                write: vi.fn(async (): Promise<void> => undefined)
            };
            const store: SyncStateStore = new SyncStateStore(
                dummyAdapter as unknown as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            for (const badConfigDir of ["/", ".", "..", "../cfg", "cfg:bad", "cfg\0"]) {
                expect(
                    () =>
                        new SyncEngine(
                            {
                                adapter: dummyAdapter,
                                configDir: badConfigDir
                            } as unknown as Vault,
                            {} as unknown as WebDavClient,
                            store,
                            baseSettings
                        ),
                    `SyncEngine must reject invalid configDir "${badConfigDir}"`
                ).toThrow(/Invalid Obsidian configDir/);
            }
        }

        // 2. Finding 2: Targeted rename fallback MUST NOT delete oldPath when newPath hits a remote type conflict or disappears before upload
        {
            const stateJson: string = JSON.stringify({
                records: {
                    "important.md": {
                        etag: "etag-imp",
                        isDirectory: false,
                        lastSyncTime: t1,
                        localMtime: t1,
                        path: "important.md",
                        remoteMtime: t1,
                        size: 12
                    },
                    "vanished.md": {
                        etag: "etag-van",
                        isDirectory: false,
                        lastSyncTime: t1,
                        localMtime: t1,
                        path: "vanished.md",
                        remoteMtime: t1,
                        size: 12
                    }
                },
                remoteTarget: targetUrl,
                version: 1
            });
            let vanishedStatCount: number = 0;
            const adapter = {
                exists: vi.fn(async (path: string): Promise<boolean> =>
                    path === TEST_STATE_PATH ||
                    path === "Archive" ||
                    path === "vanished-new.md"
                ),
                mkdir: vi.fn(async (): Promise<void> => undefined),
                read: vi.fn(async (): Promise<string> => stateJson),
                readBinary: vi.fn(async (): Promise<ArrayBuffer> => new ArrayBuffer(12)),
                stat: vi.fn(async (path: string): Promise<Stat | null> => {
                    if (path === "Archive") {
                        return { ctime: t1, mtime: t1, size: 12, type: "file" };
                    }
                    if (path === "vanished-new.md") {
                        vanishedStatCount += 1;
                        // Exists at executeTargetedRename entry, disappears before executeTargetedCreateOrModify
                        return vanishedStatCount === 1
                            ? { ctime: t1, mtime: t1, size: 12, type: "file" }
                            : null;
                    }
                    return null;
                }),
                write: vi.fn(async (): Promise<void> => undefined)
            };
            const store: SyncStateStore = new SyncStateStore(
                adapter as unknown as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const deleteSpy = vi.fn(async (): Promise<void> => undefined);
            const client = {
                createDirectory: vi.fn(async (): Promise<void> => undefined),
                deleteItem: deleteSpy,
                ensureRemoteBaseDir: vi.fn(async (): Promise<void> => undefined),
                getRemoteTarget: (): string => targetUrl,
                moveItem: vi.fn(async (): Promise<boolean> => false),
                statRemote: vi.fn(async (path: string): Promise<RemoteItem | null> => {
                    if (path === "important.md") {
                        return makeRemote("important.md", t1, 12, "etag-imp");
                    }
                    if (path === "Archive") {
                        return makeRemote("Archive", t1, 0, "dir-etag", true);
                    }
                    if (path === "vanished.md") {
                        return makeRemote("vanished.md", t1, 12, "etag-van");
                    }
                    return null;
                }),
                uploadFile: vi.fn(async (): Promise<RemoteItem> =>
                    makeRemote("unused", t1, 12, "e-new")
                )
            };
            const engine: SyncEngine = new SyncEngine(
                { adapter, configDir: TEST_CONFIG_DIR } as unknown as Vault,
                client as unknown as WebDavClient,
                store,
                baseSettings
            );

            const result: SyncResult = await engine.runTargetedSync([
                {
                    isDirectory: false,
                    oldPath: "important.md",
                    path: "Archive",
                    timestamp: t1 + 1000,
                    type: "rename"
                },
                {
                    isDirectory: false,
                    oldPath: "vanished.md",
                    path: "vanished-new.md",
                    timestamp: t1 + 2000,
                    type: "rename"
                }
            ]);

            expect(deleteSpy).not.toHaveBeenCalled();
            expect(result.deletedRemote).toBe(0);
            expect(store.getRecord("important.md")?.etag).toBe("etag-imp");
            expect(store.getRecord("vanished.md")?.etag).toBe("etag-van");
        }

        // 3. Finding 3: Targeted sync mass deletion guard catches degraded renames (pre-flight missing AND mid-flight vanishing)
        {
            const records: Record<string, SyncStateRecord> = {};
            const renameEvents: QueuedVaultEvent[] = [];
            for (let i: number = 1; i <= 6; i += 1) {
                records[`doc-${i}.md`] = {
                    etag: `etag-${i}`,
                    isDirectory: false,
                    lastSyncTime: t1,
                    localMtime: t1,
                    path: `doc-${i}.md`,
                    remoteMtime: t1,
                    size: 10
                };
                renameEvents.push({
                    isDirectory: false,
                    oldPath: `doc-${i}.md`,
                    path: `moved-${i}.md`,
                    timestamp: t1 + 1000,
                    type: "rename"
                });
            }
            const stateJson: string = JSON.stringify({
                records,
                remoteTarget: targetUrl,
                version: 1
            });

            // 3a. Pre-flight: all 6 rename targets are missing locally -> fail-closed abort BEFORE any DELETE
            const adapterPre = {
                exists: vi.fn(async (path: string): Promise<boolean> => path === TEST_STATE_PATH),
                mkdir: vi.fn(async (): Promise<void> => undefined),
                read: vi.fn(async (): Promise<string> => stateJson),
                stat: vi.fn(async (): Promise<Stat | null> => null),
                write: vi.fn(async (): Promise<void> => undefined)
            };
            const storePre: SyncStateStore = new SyncStateStore(
                adapterPre as unknown as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const deleteSpyPre = vi.fn(async (): Promise<void> => undefined);
            const clientPre = {
                deleteItem: deleteSpyPre,
                ensureRemoteBaseDir: vi.fn(async (): Promise<void> => undefined),
                getRemoteTarget: (): string => targetUrl,
                statRemote: vi.fn(async (path: string): Promise<RemoteItem | null> =>
                    makeRemote(path, t1, 10, `etag-${path}`)
                )
            };
            const enginePre: SyncEngine = new SyncEngine(
                { adapter: adapterPre, configDir: TEST_CONFIG_DIR } as unknown as Vault,
                clientPre as unknown as WebDavClient,
                storePre,
                baseSettings,
                null,
                null,
                null
            );

            const preResult: SyncResult = await enginePre.runTargetedSync(renameEvents);
            expect(preResult.aborted).toBe(true);
            expect(preResult.deletedRemote).toBe(0);
            expect(deleteSpyPre).not.toHaveBeenCalled();

            // 3b. Mid-flight TOCTOU: targets exist at pre-flight exists() check, then vanish when Phase 2 calls stat()
            const adapterMid = {
                exists: vi.fn(async (path: string): Promise<boolean> =>
                    path === TEST_STATE_PATH || path.startsWith("moved-")
                ),
                mkdir: vi.fn(async (): Promise<void> => undefined),
                read: vi.fn(async (): Promise<string> => stateJson),
                stat: vi.fn(async (): Promise<Stat | null> => null),
                write: vi.fn(async (): Promise<void> => undefined)
            };
            const storeMid: SyncStateStore = new SyncStateStore(
                adapterMid as unknown as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const deleteSpyMid = vi.fn(async (): Promise<void> => undefined);
            const clientMid = {
                deleteItem: deleteSpyMid,
                ensureRemoteBaseDir: vi.fn(async (): Promise<void> => undefined),
                getRemoteTarget: (): string => targetUrl,
                statRemote: vi.fn(async (path: string): Promise<RemoteItem | null> =>
                    makeRemote(path, t1, 10, records[path]?.etag ?? "e")
                )
            };
            const engineMid: SyncEngine = new SyncEngine(
                { adapter: adapterMid, configDir: TEST_CONFIG_DIR } as unknown as Vault,
                clientMid as unknown as WebDavClient,
                storeMid,
                baseSettings,
                null,
                null,
                null
            );

            const midResult: SyncResult = await engineMid.runTargetedSync(renameEvents);
            expect(midResult.aborted).toBe(true);
            expect(deleteSpyMid.mock.calls.length).toBeLessThan(5);
        }

        // 4. Finding 4: walkLocal() aborts fail-closed on cyclic symlink expansion before OOM
        {
            let listCalls: number = 0;
            const cyclicAdapter = {
                exists: vi.fn(async (): Promise<boolean> => false),
                list: vi.fn(async (dir: string): Promise<ListedFiles> => {
                    listCalls += 1;
                    if (listCalls > 200) {
                        return { files: [], folders: [] };
                    }
                    const prefix: string = dir === "" ? "" : `${dir}/`;
                    return {
                        files: [],
                        folders: [`${prefix}a`, `${prefix}b`]
                    };
                }),
                mkdir: vi.fn(async (): Promise<void> => undefined),
                read: vi.fn(async (): Promise<string> => ""),
                stat: vi.fn(async (): Promise<Stat> => ({
                    ctime: t1,
                    mtime: t1,
                    size: 0,
                    type: "folder"
                })),
                write: vi.fn(async (): Promise<void> => undefined)
            };
            const store: SyncStateStore = new SyncStateStore(
                cyclicAdapter as unknown as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const engine: SyncEngine = new SyncEngine(
                { adapter: cyclicAdapter, configDir: TEST_CONFIG_DIR } as unknown as Vault,
                {} as unknown as WebDavClient,
                store,
                baseSettings
            );

            await expect(
                engine.walkLocal([], undefined, undefined, 12)
            ).rejects.toThrow(/exceeded maximum limit/i);
            expect(listCalls).toBeLessThan(20);
        }

        // 5. Finding 5: Pre-read local stat size/type checks block readBinary() in executeUpload() and executeConflict(), and overflowing remote size blocks GET
        {
            const oversizedBytes: number = 1024 * 1024 * 1024 + 1;
            const readBinarySpy = vi.fn(async (): Promise<ArrayBuffer> => new ArrayBuffer(10));
            const downloadMetaSpy = vi.fn(async () => ({
                content: new ArrayBuffer(0),
                etag: "e",
                mtime: t1
            }));
            const downloadChunkedSpy = vi.fn(async () => new ArrayBuffer(0));
            const adapter = {
                exists: vi.fn(async (): Promise<boolean> => false),
                mkdir: vi.fn(async (): Promise<void> => undefined),
                read: vi.fn(async (): Promise<string> => ""),
                readBinary: readBinarySpy,
                stat: vi.fn(async (path: string): Promise<Stat | null> => {
                    if (path === "grew.bin") {
                        return {
                            ctime: t1,
                            mtime: t1,
                            size: oversizedBytes,
                            type: "file"
                        };
                    }
                    if (path === "became-dir") {
                        return { ctime: t1, mtime: t1, size: 0, type: "folder" };
                    }
                    return { ctime: t1, mtime: t1, size: 10, type: "file" };
                }),
                write: vi.fn(async (): Promise<void> => undefined)
            };
            const store: SyncStateStore = new SyncStateStore(
                adapter as unknown as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const client = {
                downloadFile: downloadChunkedSpy,
                downloadFileChunked: downloadChunkedSpy,
                downloadFileWithMetadata: downloadMetaSpy,
                uploadFile: vi.fn(),
                uploadFileChunked: vi.fn()
            };
            const engine: SyncEngine = new SyncEngine(
                { adapter, configDir: TEST_CONFIG_DIR } as unknown as Vault,
                client as unknown as WebDavClient,
                store,
                baseSettings
            );

            // 5a. executeUpload refuses when fresh preReadStat.size exceeds 1 GB even if localMap had small size
            await expect(
                engine.executeUpload(
                    "grew.bin",
                    new Map<string, LocalItem>([["grew.bin", makeLocal("grew.bin", t1, 10)]]),
                    t1
                )
            ).rejects.toThrow(/oversized file/i);
            expect(readBinarySpy).not.toHaveBeenCalled();

            // 5b. executeUpload refuses when fresh preReadStat.type is folder
            await expect(
                engine.executeUpload(
                    "became-dir",
                    new Map<string, LocalItem>([["became-dir", makeLocal("became-dir", t1, 10)]]),
                    t1
                )
            ).rejects.toThrow(/directory path/i);
            expect(readBinarySpy).not.toHaveBeenCalled();

            // 5c. executeConflict refuses when fresh preReadStat.size exceeds 1 GB without reading binary or downloading remote
            await expect(
                engine.executeConflict(
                    { depth: 1, isDirectory: false, path: "grew.bin", type: "conflict" },
                    new Map<string, LocalItem>([["grew.bin", makeLocal("grew.bin", t1, 10)]]),
                    new Map<string, RemoteItem>([["grew.bin", makeRemote("grew.bin", t1, 10, "e1")]]),
                    new Set<string>(),
                    t1
                )
            ).rejects.toThrow(/oversized local file/i);
            expect(readBinarySpy).not.toHaveBeenCalled();
            expect(downloadMetaSpy).not.toHaveBeenCalled();

            // 5d. executeDownload refuses clamped MAX_SAFE_INTEGER remote size without issuing GET
            await expect(
                engine.executeDownload(
                    "bomb.bin",
                    new Map<string, RemoteItem>([
                        [
                            "bomb.bin",
                            makeRemote("bomb.bin", t1, Number.MAX_SAFE_INTEGER, "e-bomb")
                        ]
                    ]),
                    t1
                )
            ).rejects.toThrow(/oversized file/i);
            expect(downloadMetaSpy).not.toHaveBeenCalled();
            expect(downloadChunkedSpy).not.toHaveBeenCalled();
        }
    });

    it("uses FileManager.trashFile() in deleteLocalItem() with fail-closed type/children/identity guards, pre-trash echo suppression, error propagation, and adapter fallback", async () => {
        const baseSettings: VaultDavSettings = {
            appPasswordSecret: "vaultdav-app-password",
            chunkSizeMB: 10,
            chunkingThresholdMB: 90,
            conflictStrategy: "keep_both",
            enableRealtimeSync: false,
            ignorePatterns: "",
            massDeleteFileThreshold: 50,
            massDeletePercentThreshold: 10,
            maxFileSizeMB: 0,
            pauseAutoSyncOnLowBattery: false,
            realtimeDebounceSeconds: 5,
            remoteBaseDir: "Vault",
            resumeSyncCooldownSeconds: 60,
            serverTarget: "nextcloud",
            startupSyncDelaySeconds: 5,
            syncConfigAppearance: false,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false,
            syncDirection: "bidirectional",
            syncInterval: 0,
            syncLogRetentionDays: 30,
            syncOnReconnect: false,
            syncOnResume: false,
            syncOnStartup: false,
            syncOnlyOnWifi: false,
            url: "https://cloud.example.com",
            username: "alice"
        };

        const makeMockFile = (path: string): TAbstractFile => {
            const file: MockTFile = new MockTFile();
            file.path = path;
            file.name = path.split("/").pop() ?? path;
            return file as unknown as TAbstractFile;
        };
        const makeMockFolder = (
            path: string,
            children: TAbstractFile[] = []
        ): TAbstractFile => {
            const folder: MockTFolder = new MockTFolder();
            folder.path = path;
            folder.name = path.split("/").pop() ?? path;
            folder.children = children as unknown as typeof folder.children;
            return folder as unknown as TAbstractFile;
        };

        // 1. Indexed TFile and empty TFolder use fileManager.trashFile() with pre-trash echo suppression
        const callOrder: string[] = [];
        const flushedEvents: QueuedVaultEvent[][] = [];
        const watcher: VaultWatcher = new VaultWatcher({
            configDir: TEST_CONFIG_DIR,
            debounceSeconds: 1,
            isSyncing: (): boolean => false,
            onFlush: (events: QueuedVaultEvent[]): void => {
                flushedEvents.push(events);
            },
            onOverflow: (): void => undefined
        });

        const indexedFile: TAbstractFile = makeMockFile("Notes/doc.md");
        const emptyFolder: TAbstractFile = makeMockFolder("EmptyDir", []);
        const abstractMap: Map<string, TAbstractFile> = new Map<
            string,
            TAbstractFile
        >([
            ["Notes/doc.md", indexedFile],
            ["EmptyDir", emptyFolder]
        ]);
        const adapterTrashLocal = vi.fn(async (): Promise<void> => undefined);
        const adapterRemove = vi.fn(async (): Promise<void> => undefined);
        const adapterRmdir = vi.fn(async (): Promise<void> => undefined);
        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> => abstractMap.has(p),
            list: async (): Promise<ListedFiles> => ({ files: [], folders: [] }),
            remove: adapterRemove,
            rmdir: adapterRmdir,
            stat: async (p: string): Promise<Stat | null> =>
                p === "EmptyDir"
                    ? { ctime: 1000, mtime: 1000, size: 0, type: "folder" }
                    : { ctime: 1000, mtime: 1000, size: 10, type: "file" },
            trashLocal: adapterTrashLocal
        };
        const trashFileSpy = vi.fn(async (file: TAbstractFile): Promise<void> => {
            callOrder.push(`trashFile:${file.path}`);
            // Simulate synchronous Obsidian vault.on("delete") fired inside trashFile()
            watcher.enqueueEvent("delete", file.path, file instanceof MockTFolder);
        });
        const fileManager: FileManager = {
            trashFile: trashFileSpy
        } as unknown as FileManager;

        const engine: SyncEngine = new SyncEngine(
            {
                adapter: adapter as DataAdapter,
                configDir: TEST_CONFIG_DIR,
                getAbstractFileByPath: (p: string): TAbstractFile | null =>
                    abstractMap.get(p) ?? null
            } as unknown as Vault,
            {} as WebDavClient,
            new SyncStateStore(
                adapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            ),
            baseSettings,
            null,
            (mutatedPath: string): void => {
                callOrder.push(`notify:${mutatedPath}`);
                watcher.suppressLocalMutation(mutatedPath);
            },
            null,
            null,
            fileManager
        );

        await engine.deleteLocalItem("Notes/doc.md", false);
        expect(trashFileSpy).toHaveBeenCalledTimes(1);
        expect(trashFileSpy).toHaveBeenCalledWith(indexedFile);
        expect(callOrder).toEqual([
            "notify:Notes/doc.md",
            "trashFile:Notes/doc.md",
            "notify:Notes/doc.md"
        ]);
        expect(watcher.getPendingCount()).toBe(0);
        expect(adapterTrashLocal).not.toHaveBeenCalled();
        expect(adapterRemove).not.toHaveBeenCalled();

        callOrder.length = 0;
        await engine.deleteLocalItem("EmptyDir", true);
        expect(trashFileSpy).toHaveBeenCalledTimes(2);
        expect(trashFileSpy).toHaveBeenLastCalledWith(emptyFolder);
        expect(callOrder).toEqual([
            "notify:EmptyDir",
            "trashFile:EmptyDir",
            "notify:EmptyDir"
        ]);
        expect(watcher.getPendingCount()).toBe(0);
        expect(adapterTrashLocal).not.toHaveBeenCalled();
        expect(adapterRmdir).not.toHaveBeenCalled();
        watcher.dispose();

        // 2. trashFile() errors propagate fail-closed without falling back to adapter.remove()/trashLocal()
        const failTrashFile = vi.fn(async (): Promise<void> => {
            throw new Error("System trash unavailable");
        });
        const failEngine: SyncEngine = new SyncEngine(
            {
                adapter: adapter as DataAdapter,
                configDir: TEST_CONFIG_DIR,
                getAbstractFileByPath: (): TAbstractFile => indexedFile
            } as unknown as Vault,
            {} as WebDavClient,
            new SyncStateStore(
                adapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            ),
            baseSettings,
            null,
            null,
            null,
            null,
            { trashFile: failTrashFile } as unknown as FileManager
        );
        await expect(
            failEngine.deleteLocalItem("Notes/doc.md", false)
        ).rejects.toThrow("System trash unavailable");
        expect(adapterTrashLocal).not.toHaveBeenCalled();
        expect(adapterRemove).not.toHaveBeenCalled();

        // 3. Type mismatches and non-empty TFolder.children fail closed before calling trashFile()
        const guardedTrashFile = vi.fn(async (): Promise<void> => undefined);
        const nonEmptyFolder: TAbstractFile = makeMockFolder("NonEmpty", [
            makeMockFile("NonEmpty/child.md")
        ]);
        const folderLikeChildren = {
            children: [],
            name: "FolderLike",
            path: "FolderLike"
        } as unknown as TAbstractFile;
        const folderLikeNonEmpty = {
            children: [makeMockFile("FolderLikeNonEmpty/child.md")],
            name: "FolderLikeNonEmpty",
            path: "FolderLikeNonEmpty"
        } as unknown as TAbstractFile;
        const folderLikeIsRoot = {
            isRoot: (): boolean => false,
            name: "FolderRootMethod",
            path: "FolderRootMethod"
        } as unknown as TAbstractFile;
        const mismatchMap: Map<string, TAbstractFile> = new Map<
            string,
            TAbstractFile
        >([
            ["NonEmpty", nonEmptyFolder],
            ["FolderLike", folderLikeChildren],
            ["FolderLikeNonEmpty", folderLikeNonEmpty],
            ["FolderRootMethod", folderLikeIsRoot],
            ["ActuallyFile", makeMockFile("ActuallyFile")],
            ["ActuallyFolder", makeMockFolder("ActuallyFolder", [])]
        ]);
        const guardAdapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => true,
            list: async (p: string): Promise<ListedFiles> =>
                p === "AdapterNonEmpty"
                    ? { files: ["AdapterNonEmpty/child.md"], folders: [] }
                    : { files: [], folders: [] },
            remove: adapterRemove,
            rmdir: adapterRmdir,
            stat: async (): Promise<Stat | null> => null,
            trashLocal: adapterTrashLocal
        };
        const guardEngine: SyncEngine = new SyncEngine(
            {
                adapter: guardAdapter as DataAdapter,
                configDir: TEST_CONFIG_DIR,
                getAbstractFileByPath: (p: string): TAbstractFile | null =>
                    mismatchMap.get(p) ?? null
            } as unknown as Vault,
            {} as WebDavClient,
            new SyncStateStore(
                guardAdapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            ),
            baseSettings,
            null,
            null,
            null,
            null,
            { trashFile: guardedTrashFile } as unknown as FileManager
        );
        await expect(
            guardEngine.deleteLocalItem("ActuallyFolder", false)
        ).rejects.toThrow(
            "Local file delete refused because target is a directory: ActuallyFolder"
        );
        await expect(
            guardEngine.deleteLocalItem("FolderLike", false)
        ).rejects.toThrow(
            "Local file delete refused because target is a directory: FolderLike"
        );
        await expect(
            guardEngine.deleteLocalItem("FolderRootMethod", false)
        ).rejects.toThrow(
            "Local file delete refused because target is a directory: FolderRootMethod"
        );
        await expect(
            guardEngine.deleteLocalItem("ActuallyFile", true)
        ).rejects.toThrow(
            "Local directory delete refused because target is a file: ActuallyFile"
        );
        await expect(
            guardEngine.deleteLocalItem("NonEmpty", true)
        ).rejects.toThrow("ENOTEMPTY: Local directory not empty: NonEmpty");
        await expect(
            guardEngine.deleteLocalItem("FolderLikeNonEmpty", true)
        ).rejects.toThrow(
            "ENOTEMPTY: Local directory not empty: FolderLikeNonEmpty"
        );
        await expect(
            guardEngine.deleteLocalItem("AdapterNonEmpty", true)
        ).rejects.toThrow(
            "ENOTEMPTY: Local directory not empty: AdapterNonEmpty"
        );
        expect(guardedTrashFile).not.toHaveBeenCalled();

        // 4. Fallback to adapter.trashLocal() / remove() / rmdir() when unindexed, unknown type, path/excluded mismatch, or fileManager absent
        const fallbackMap: Map<string, TAbstractFile | null> = new Map<
            string,
            TAbstractFile | null
        >([
            ["Unindexed.md", null],
            [
                "UnknownObj.md",
                { name: "UnknownObj.md", path: "UnknownObj.md" } as TAbstractFile
            ],
            ["Mismatched.md", makeMockFile("OtherFile.md")],
            ["ExcludedRedirect.md", makeMockFile(".obsidian/data.json")],
            ["RootRedirectDir", makeMockFolder("", [])]
        ]);
        const fallbackTrashCalls: string[] = [];
        const fallbackMutations: string[] = [];
        const fallbackAdapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => true,
            list: async (): Promise<ListedFiles> => ({ files: [], folders: [] }),
            stat: async (p: string): Promise<Stat | null> =>
                p === "RootRedirectDir"
                    ? { ctime: 1000, mtime: 1000, size: 0, type: "folder" }
                    : { ctime: 1000, mtime: 1000, size: 5, type: "file" },
            trashLocal: async (p: string): Promise<void> => {
                fallbackTrashCalls.push(p);
            }
        };
        const fallbackEngine: SyncEngine = new SyncEngine(
            {
                adapter: fallbackAdapter as DataAdapter,
                configDir: TEST_CONFIG_DIR,
                getAbstractFileByPath: (p: string): TAbstractFile | null =>
                    fallbackMap.get(p) ?? null
            } as unknown as Vault,
            {} as WebDavClient,
            new SyncStateStore(
                fallbackAdapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            ),
            baseSettings,
            null,
            (p: string): void => {
                fallbackMutations.push(p);
            },
            null,
            null,
            { trashFile: guardedTrashFile } as unknown as FileManager
        );
        await fallbackEngine.deleteLocalItem("Unindexed.md", false);
        await fallbackEngine.deleteLocalItem("UnknownObj.md", false);
        await fallbackEngine.deleteLocalItem("Mismatched.md", false);
        await fallbackEngine.deleteLocalItem("ExcludedRedirect.md", false);
        await fallbackEngine.deleteLocalItem("RootRedirectDir", true);
        expect(guardedTrashFile).not.toHaveBeenCalled();
        expect(fallbackTrashCalls).toEqual([
            "Unindexed.md",
            "UnknownObj.md",
            "Mismatched.md",
            "ExcludedRedirect.md",
            "RootRedirectDir"
        ]);
        expect(fallbackMutations).toEqual([
            "Unindexed.md",
            "UnknownObj.md",
            "Mismatched.md",
            "ExcludedRedirect.md",
            "RootRedirectDir"
        ]);

        // 4b. Absent fileManager and absent adapter.trashLocal fall back to adapter.remove() and adapter.rmdir()
        const rawRemoveCalls: string[] = [];
        const rawRmdirCalls: Array<[string, boolean]> = [];
        const rawMutations: string[] = [];
        const rawFallbackAdapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => true,
            list: async (): Promise<ListedFiles> => ({ files: [], folders: [] }),
            remove: async (p: string): Promise<void> => {
                rawRemoveCalls.push(p);
            },
            rmdir: async (p: string, recursive: boolean): Promise<void> => {
                rawRmdirCalls.push([p, recursive]);
            },
            stat: async (p: string): Promise<Stat | null> =>
                p === "LegacyDir"
                    ? { ctime: 1000, mtime: 1000, size: 0, type: "folder" }
                    : { ctime: 1000, mtime: 1000, size: 5, type: "file" }
        };
        const noFmEngine: SyncEngine = new SyncEngine(
            {
                adapter: rawFallbackAdapter as DataAdapter,
                configDir: TEST_CONFIG_DIR
            } as Vault,
            {} as WebDavClient,
            new SyncStateStore(
                rawFallbackAdapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            ),
            baseSettings,
            null,
            (p: string): void => {
                rawMutations.push(p);
            }
        );
        await noFmEngine.deleteLocalItem("Legacy.md", false);
        await noFmEngine.deleteLocalItem("LegacyDir", true);
        expect(rawRemoveCalls).toEqual(["Legacy.md"]);
        expect(rawRmdirCalls).toEqual([["LegacyDir", false]]);
        expect(rawMutations).toEqual(["Legacy.md", "LegacyDir"]);

        // 4c. NFD fsPath resolves via normalized identity when indexed under NFC, and falls back when unindexed
        const nfdPath: string = "cafe\u0301.md";
        const nfcPath: string = "caf\u00e9.md";
        const nfcFile: TAbstractFile = makeMockFile(nfcPath);
        const nfdTrashFileSpy = vi.fn(async (): Promise<void> => undefined);
        const nfdAdapterTrashSpy = vi.fn(async (): Promise<void> => undefined);
        const nfdAdapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> => p === nfdPath,
            stat: async (p: string): Promise<Stat | null> =>
                p === nfdPath
                    ? { ctime: 1000, mtime: 1000, size: 8, type: "file" }
                    : null,
            trashLocal: nfdAdapterTrashSpy
        };
        const nfdIndexedEngine: SyncEngine = new SyncEngine(
            {
                adapter: nfdAdapter as DataAdapter,
                configDir: TEST_CONFIG_DIR,
                getAbstractFileByPath: (p: string): TAbstractFile | null =>
                    p === nfdPath ? nfcFile : null
            } as unknown as Vault,
            {} as WebDavClient,
            new SyncStateStore(
                nfdAdapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            ),
            baseSettings,
            null,
            null,
            null,
            null,
            { trashFile: nfdTrashFileSpy } as unknown as FileManager
        );
        await nfdIndexedEngine.deleteLocalItem(nfcPath, false, nfdPath);
        expect(nfdTrashFileSpy).toHaveBeenCalledTimes(1);
        expect(nfdTrashFileSpy).toHaveBeenCalledWith(nfcFile);
        expect(nfdAdapterTrashSpy).not.toHaveBeenCalled();

        const nfdUnindexedEngine: SyncEngine = new SyncEngine(
            {
                adapter: nfdAdapter as DataAdapter,
                configDir: TEST_CONFIG_DIR,
                getAbstractFileByPath: (): TAbstractFile | null => null
            } as unknown as Vault,
            {} as WebDavClient,
            new SyncStateStore(
                nfdAdapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            ),
            baseSettings,
            null,
            null,
            null,
            null,
            { trashFile: nfdTrashFileSpy } as unknown as FileManager
        );
        await nfdUnindexedEngine.deleteLocalItem(nfcPath, false, nfdPath);
        expect(nfdTrashFileSpy).toHaveBeenCalledTimes(1);
        expect(nfdAdapterTrashSpy).toHaveBeenCalledTimes(1);
        expect(nfdAdapterTrashSpy).toHaveBeenCalledWith(nfdPath);

        // 5. AbortSignal aborts before calling fileManager.trashFile()
        const abortController: AbortController = new AbortController();
        const abortTrashFile = vi.fn(async (): Promise<void> => undefined);
        const abortAdapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => true,
            stat: async (): Promise<Stat | null> => {
                abortController.abort();
                return { ctime: 1000, mtime: 1000, size: 5, type: "file" };
            }
        };
        const abortEngine: SyncEngine = new SyncEngine(
            {
                adapter: abortAdapter as DataAdapter,
                configDir: TEST_CONFIG_DIR,
                getAbstractFileByPath: (): TAbstractFile => indexedFile
            } as unknown as Vault,
            {} as WebDavClient,
            new SyncStateStore(
                abortAdapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            ),
            baseSettings,
            null,
            null,
            null,
            null,
            { trashFile: abortTrashFile } as unknown as FileManager
        );
        await expect(
            abortEngine.deleteLocalItem(
                "Notes/doc.md",
                false,
                undefined,
                abortController.signal
            )
        ).rejects.toThrow(SyncCancelledError);
        expect(abortTrashFile).not.toHaveBeenCalled();
    });

    it("emits bounded sanitized skipped-path warnings in walkLocal() and surfaces local and remote warnings deterministically in runSync()", async () => {
        const customConfigDir: string = "custom-cfg";
        const customStatePath: string =
            util.getSyncStateFilePath(customConfigDir);
        const baseSettings: VaultDavSettings = {
            appPasswordSecret: "vaultdav-app-password",
            chunkSizeMB: 10,
            chunkingThresholdMB: 90,
            conflictStrategy: "keep_both",
            enableRealtimeSync: false,
            ignorePatterns: "*.tmp\nignored-dir/**",
            massDeleteFileThreshold: 50,
            massDeletePercentThreshold: 10,
            maxFileSizeMB: 0,
            pauseAutoSyncOnLowBattery: false,
            realtimeDebounceSeconds: 5,
            remoteBaseDir: "Vault",
            resumeSyncCooldownSeconds: 60,
            serverTarget: "nextcloud",
            startupSyncDelaySeconds: 5,
            syncConfigAppearance: false,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false,
            syncDirection: "bidirectional",
            syncInterval: 0,
            syncLogRetentionDays: 30,
            syncOnReconnect: false,
            syncOnResume: false,
            syncOnStartup: false,
            syncOnlyOnWifi: false,
            url: "https://cloud.example.com",
            username: "alice"
        };
        const customMatchers: ReadonlyArray<CompiledIgnoreRule> =
            util.compileIgnorePatterns([baseSettings.ignorePatterns]);
        const warnSpy = vi.spyOn(log, "warn").mockImplementation(() => undefined);

        try {
            // 1. Invalid local paths emit sanitized/redacted warnings without event.path; excluded paths stay silent
            const depth65File: string = `${new Array<string>(util.MAX_WALK_DEPTH).fill("z").join("/")}/deep.md`;
            const depth65Folder: string = `${new Array<string>(util.MAX_WALK_DEPTH).fill("z").join("/")}/deep-dir`;
            const adapter1: Partial<DataAdapter> = {
                list: async (dir: string): Promise<ListedFiles> =>
                    dir === ""
                        ? {
                              files: [
                                  "ok.md",
                                  "2026:01.md",
                                  "trailing.",
                                  "Folder /note.md",
                                  " leading.md",
                                  "bad\x07.md",
                                  "constructor",
                                  "Basic dXNlcjpwYXNz:1.md",
                                  depth65File,
                                  "custom-cfg/bad:file.json",
                                  ".git/bad:ref",
                                  ".trash/2026:01.md",
                                  ".DS_Store",
                                  ".vaultdavignore",
                                  ".hidden:file",
                                  "node_modules/pkg/bad:1.js",
                                  "Thumbs.db",
                                  "ignored:1.tmp",
                                  "ignored-dir/2026:01.md",
                                  ".git/trailing "
                              ],
                              folders: [
                                  "Bad:Folder",
                                  "trailing-dir ",
                                  depth65Folder,
                                  "custom-cfg",
                                  ".git",
                                  ".trash",
                                  "ignored-dir"
                              ]
                          }
                        : { files: [], folders: [] },
                stat: async (p: string): Promise<Stat | null> =>
                    p === "ok.md"
                        ? { ctime: 1000, mtime: 1000, size: 4, type: "file" }
                        : null
            };
            const engine1: SyncEngine = new SyncEngine(
                {
                    adapter: adapter1 as DataAdapter,
                    configDir: customConfigDir
                } as Vault,
                {} as WebDavClient,
                new SyncStateStore(
                    adapter1 as DataAdapter,
                    customStatePath,
                    customConfigDir
                ),
                baseSettings
            );
            const localWarnings: SyncLogEvent[] = [];
            const items1: LocalItem[] = await engine1.walkLocal(
                localWarnings,
                undefined,
                customMatchers
            );
            expect(items1.map((item: LocalItem) => item.path)).toEqual(["ok.md"]);
            expect(localWarnings).toEqual([
                {
                    isDirectory: true,
                    kind: "warning",
                    message: "Skipping invalid local folder path: Bad:Folder"
                },
                {
                    isDirectory: true,
                    kind: "warning",
                    message:
                        "Skipping local folder with leading or trailing whitespace: trailing-dir "
                },
                {
                    isDirectory: true,
                    kind: "warning",
                    message: `Skipping local folder exceeding maximum depth (${util.MAX_WALK_DEPTH}): ${depth65Folder}`
                },
                {
                    isDirectory: false,
                    kind: "warning",
                    message: "Skipping invalid local file path: 2026:01.md"
                },
                {
                    isDirectory: false,
                    kind: "warning",
                    message: "Skipping invalid local file path: trailing."
                },
                {
                    isDirectory: false,
                    kind: "warning",
                    message: "Skipping invalid local file path: Folder /note.md"
                },
                {
                    isDirectory: false,
                    kind: "warning",
                    message:
                        "Skipping local file with leading or trailing whitespace:  leading.md"
                },
                {
                    isDirectory: false,
                    kind: "warning",
                    message: "Skipping invalid local file path: bad\\u0007.md"
                },
                {
                    isDirectory: false,
                    kind: "warning",
                    message: "Skipping invalid local file path: constructor"
                },
                {
                    isDirectory: false,
                    kind: "warning",
                    message:
                        "Skipping invalid local file path: Basic [REDACTED]:1.md"
                },
                {
                    isDirectory: false,
                    kind: "warning",
                    message: `Skipping local file exceeding maximum depth (${util.MAX_WALK_DEPTH}): ${depth65File}`
                }
            ]);
            expect(
                localWarnings.every((event: SyncLogEvent) => event.path === undefined)
            ).toBe(true);

            // 2. Local descent stop at MAX_WALK_DEPTH emits warning without extra adapter.list() calls
            let listCalls: number = 0;
            const deepAdapter: Partial<DataAdapter> = {
                list: async (dir: string): Promise<ListedFiles> => {
                    listCalls += 1;
                    const child: string = dir === "" ? "d" : `${dir}/d`;
                    return { files: [], folders: [child] };
                },
                stat: async (): Promise<Stat | null> => ({
                    ctime: 1000,
                    mtime: 1000,
                    size: 0,
                    type: "folder"
                })
            };
            const deepEngine: SyncEngine = new SyncEngine(
                {
                    adapter: deepAdapter as DataAdapter,
                    configDir: customConfigDir
                } as Vault,
                {} as WebDavClient,
                new SyncStateStore(
                    deepAdapter as DataAdapter,
                    customStatePath,
                    customConfigDir
                ),
                baseSettings
            );
            const depthWarnings: SyncLogEvent[] = [];
            const deepItems: LocalItem[] = await deepEngine.walkLocal(
                depthWarnings
            );
            const depth64Dir: string = new Array<string>(util.MAX_WALK_DEPTH)
                .fill("d")
                .join("/");
            expect(deepItems).toHaveLength(util.MAX_WALK_DEPTH);
            expect(listCalls).toBe(util.MAX_WALK_DEPTH);
            expect(depthWarnings).toEqual([
                {
                    isDirectory: true,
                    kind: "warning",
                    message: `Skipping descendants of local folder at maximum depth (${util.MAX_WALK_DEPTH}): ${depth64Dir}`
                }
            ]);

            // 3. walkLocal() caps skipped-path warnings at MAX_SKIPPED_PATH_WARNINGS + 1 summary warning
            warnSpy.mockClear();
            const manyInvalidFiles: string[] = [];
            for (let i: number = 0; i < util.MAX_SKIPPED_PATH_WARNINGS + 5; i += 1) {
                manyInvalidFiles.push(`bad:${i}.md`);
            }
            const capAdapter: Partial<DataAdapter> = {
                list: async (): Promise<ListedFiles> => ({
                    files: manyInvalidFiles,
                    folders: []
                }),
                stat: async (): Promise<Stat | null> => null
            };
            const capEngine: SyncEngine = new SyncEngine(
                {
                    adapter: capAdapter as DataAdapter,
                    configDir: customConfigDir
                } as Vault,
                {} as WebDavClient,
                new SyncStateStore(
                    capAdapter as DataAdapter,
                    customStatePath,
                    customConfigDir
                ),
                baseSettings
            );
            const capWarnings: SyncLogEvent[] = [];
            await capEngine.walkLocal(capWarnings);
            expect(capWarnings).toHaveLength(util.MAX_SKIPPED_PATH_WARNINGS + 1);
            expect(capWarnings[util.MAX_SKIPPED_PATH_WARNINGS]).toEqual({
                kind: "warning",
                message:
                    "Skipped 5 additional local path(s) due to invalid path names or depth limits."
            });
            expect(warnSpy).toHaveBeenCalledTimes(
                util.MAX_SKIPPED_PATH_WARNINGS + 1
            );

            // 4. runSync() forwards RemoteWalkOptions.warnings and merges local then remote warnings deterministically
            let releaseLocalList: (() => void) | null = null;
            const localListGate: Promise<void> = new Promise<void>((resolve) => {
                releaseLocalList = resolve;
            });
            const syncAdapter: Partial<DataAdapter> = {
                exists: async (): Promise<boolean> => false,
                list: async (): Promise<ListedFiles> => {
                    await localListGate;
                    return { files: ["local:bad.md"], folders: [] };
                },
                mkdir: async (): Promise<void> => undefined,
                read: async (): Promise<string> => "{}",
                stat: async (): Promise<Stat | null> => null,
                write: async (): Promise<void> => undefined
            };
            const mockClient: Partial<WebDavClient> = {
                ensureRemoteBaseDir: async (): Promise<void> => undefined,
                getRemoteTarget: (): string =>
                    "https://cloud.example.com/remote.php/dav/files/alice/Vault",
                walkRemote: async (
                    options?: RemoteWalkOptions
                ): Promise<RemoteItem[]> => {
                    options?.warnings?.push({
                        isDirectory: false,
                        kind: "warning",
                        message: "Skipping invalid remote file path: remote:bad.md"
                    });
                    releaseLocalList?.();
                    return [];
                }
            };
            const syncEngine: SyncEngine = new SyncEngine(
                {
                    adapter: syncAdapter as DataAdapter,
                    configDir: customConfigDir
                } as Vault,
                mockClient as WebDavClient,
                new SyncStateStore(
                    syncAdapter as DataAdapter,
                    customStatePath,
                    customConfigDir
                ),
                { ...baseSettings, ignorePatterns: "" }
            );
            const syncResult: SyncResult = await syncEngine.runSync();
            expect(syncResult.summary.warnings).toBe(2);
            expect(syncResult.events).toEqual([
                {
                    isDirectory: false,
                    kind: "warning",
                    message: "Skipping invalid local file path: local:bad.md"
                },
                {
                    isDirectory: false,
                    kind: "warning",
                    message: "Skipping invalid remote file path: remote:bad.md"
                }
            ]);
        } finally {
            warnSpy.mockRestore();
        }
    });
});

describe("Per-device maximum file size filter (maxFileSizeMB)", () => {
    const ONE_MB: number = 1024 * 1024;
    const TWO_MB: number = 2 * ONE_MB;
    const T1: number = 1700000000000;
    const T2: number = 1700000010000;
    const TARGET_URL: string =
        "https://cloud.example.com/remote.php/dav/files/alice/Vault";

    function createSizeSettings(
        overrides: Partial<VaultDavSettings> = {}
    ): VaultDavSettings {
        return {
            appPasswordSecret: "vaultdav-app-password",
            chunkSizeMB: 10,
            chunkingThresholdMB: 90,
            conflictStrategy: "keep_both",
            enableRealtimeSync: true,
            ignorePatterns: "",
            massDeleteFileThreshold: 50,
            massDeletePercentThreshold: 10,
            maxFileSizeMB: 0,
            pauseAutoSyncOnLowBattery: false,
            realtimeDebounceSeconds: 5,
            remoteBaseDir: "Vault",
            resumeSyncCooldownSeconds: 60,
            serverTarget: "nextcloud",
            startupSyncDelaySeconds: 5,
            syncConfigAppearance: false,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false,
            syncDirection: "bidirectional",
            syncInterval: 0,
            syncLogRetentionDays: 30,
            syncOnReconnect: false,
            syncOnResume: false,
            syncOnStartup: false,
            syncOnlyOnWifi: false,
            url: "https://cloud.example.com",
            username: "alice",
            ...overrides
        };
    }

    it("enforces boundary, prune_state, type-conflict precedence, ancestor directory protection, and 100+1 bounded warnings in buildSyncPlan()", () => {
        const localItems: LocalItem[] = [
            { ctime: T1, isDirectory: false, mtime: T1, path: "Exact.bin", size: ONE_MB },
            { ctime: T1, isDirectory: false, mtime: T1, path: "OverLocal.bin", size: ONE_MB + 1 },
            { ctime: T1, isDirectory: true, mtime: T1, path: "NewLocalOnly", size: 0 },
            { ctime: T1, isDirectory: true, mtime: T1, path: "NewLocalOnly/Sub", size: 0 },
            { ctime: T1, isDirectory: false, mtime: T1, path: "NewLocalOnly/Sub/Big.pdf", size: TWO_MB },
            { ctime: T1, isDirectory: true, mtime: T1, path: "TrackedLocal", size: 0 },
            { ctime: T1, isDirectory: true, mtime: T1, path: "TrackedLocal/Nested", size: 0 },
            { ctime: T1, isDirectory: false, mtime: T1, path: "TrackedLocal/Nested/KeptBig.pdf", size: TWO_MB },
            { ctime: T1, isDirectory: true, mtime: T1, path: "Mixed", size: 0 },
            { ctime: T1, isDirectory: false, mtime: T1, path: "Mixed/Big.pdf", size: TWO_MB },
            { ctime: T1, isDirectory: false, mtime: T1, path: "Mixed/Small.md", size: 64 },
            { ctime: T1, isDirectory: false, mtime: T2, path: "BothSmallLocalBigRemote.pdf", size: 512 },
            { ctime: T1, isDirectory: false, mtime: T2, path: "TypeConflict", size: TWO_MB }
        ];
        const remoteItems: RemoteItem[] = [
            { etag: "e-rem-exact", href: "/ExactRemote.bin", isDirectory: false, mtime: T1, path: "ExactRemote.bin", size: ONE_MB },
            { etag: "e-rem-new-dir", href: "/NewRemoteOnly/", isDirectory: true, mtime: T1, path: "NewRemoteOnly", size: 0 },
            { etag: "e-rem-new-big", href: "/NewRemoteOnly/Big.mp4", isDirectory: false, mtime: T1, path: "NewRemoteOnly/Big.mp4", size: TWO_MB },
            { etag: "e-tr-dir", href: "/TrackedRemote/", isDirectory: true, mtime: T1, path: "TrackedRemote", size: 0 },
            { etag: "e-tr-sub", href: "/TrackedRemote/Sub/", isDirectory: true, mtime: T1, path: "TrackedRemote/Sub", size: 0 },
            { etag: "e-tr-big", href: "/TrackedRemote/Sub/Big.mov", isDirectory: false, mtime: T1, path: "TrackedRemote/Sub/Big.mov", size: TWO_MB },
            { etag: "e-both", href: "/BothSmallLocalBigRemote.pdf", isDirectory: false, mtime: T1, path: "BothSmallLocalBigRemote.pdf", size: TWO_MB },
            { etag: "e-tc", href: "/TypeConflict/", isDirectory: true, mtime: T1, path: "TypeConflict", size: 0 }
        ];
        const stateRecords: Record<string, SyncStateRecord> = {
            "BothSmallLocalBigRemote.pdf": {
                etag: "e-both-old",
                isDirectory: false,
                lastSyncTime: T1,
                localMtime: T1,
                path: "BothSmallLocalBigRemote.pdf",
                remoteMtime: T1,
                size: TWO_MB
            },
            TrackedLocal: {
                etag: "e-tl",
                isDirectory: true,
                lastSyncTime: T1,
                localMtime: T1,
                path: "TrackedLocal",
                remoteMtime: T1,
                size: 0
            },
            "TrackedLocal/Nested": {
                etag: "e-tln",
                isDirectory: true,
                lastSyncTime: T1,
                localMtime: T1,
                path: "TrackedLocal/Nested",
                remoteMtime: T1,
                size: 0
            },
            "TrackedLocal/Nested/KeptBig.pdf": {
                etag: "e-tl-big",
                isDirectory: false,
                lastSyncTime: T1,
                localMtime: T1,
                path: "TrackedLocal/Nested/KeptBig.pdf",
                remoteMtime: T1,
                size: TWO_MB
            },
            TrackedRemote: {
                etag: "e-tr-dir",
                isDirectory: true,
                lastSyncTime: T1,
                localMtime: T1,
                path: "TrackedRemote",
                remoteMtime: T1,
                size: 0
            },
            "TrackedRemote/Sub": {
                etag: "e-tr-sub",
                isDirectory: true,
                lastSyncTime: T1,
                localMtime: T1,
                path: "TrackedRemote/Sub",
                remoteMtime: T1,
                size: 0
            },
            "TrackedRemote/Sub/Big.mov": {
                etag: "e-tr-big",
                isDirectory: false,
                lastSyncTime: T1,
                localMtime: T1,
                path: "TrackedRemote/Sub/Big.mov",
                remoteMtime: T1,
                size: TWO_MB
            }
        };

        const plan: SyncPlan = buildSyncPlan(
            localItems,
            remoteItems,
            stateRecords,
            T2,
            TEST_CONFIG_DIR,
            undefined,
            ONE_MB
        );
        const byPath: Map<string, SyncAction["type"]> = new Map<
            string,
            SyncAction["type"]
        >(plan.actions.map((action: SyncAction) => [action.path, action.type]));

        // Exact boundary syncs; +1 byte skips
        expect(byPath.get("Exact.bin")).toBe("upload");
        expect(byPath.get("ExactRemote.bin")).toBe("download");
        expect(byPath.has("OverLocal.bin")).toBe(false);

        // Untracked local/remote folders solely containing skipped files emit noop (never create empty dirs)
        expect(byPath.get("NewLocalOnly")).toBe("noop");
        expect(byPath.get("NewLocalOnly/Sub")).toBe("noop");
        expect(byPath.has("NewLocalOnly/Sub/Big.pdf")).toBe(false);
        expect(byPath.get("NewRemoteOnly")).toBe("noop");
        expect(byPath.has("NewRemoteOnly/Big.mp4")).toBe(false);

        // Tracked oversized files emit prune_state and protect canonical ancestor dirs from deletion
        expect(byPath.get("TrackedLocal/Nested/KeptBig.pdf")).toBe("prune_state");
        expect(byPath.get("TrackedLocal/Nested")).toBe("noop");
        expect(byPath.get("TrackedLocal")).toBe("noop");
        expect(byPath.get("TrackedRemote/Sub/Big.mov")).toBe("prune_state");
        expect(byPath.get("TrackedRemote/Sub")).toBe("noop");
        expect(byPath.get("TrackedRemote")).toBe("noop");

        // Two-side oversized emits prune_state without upload/download/conflict
        expect(byPath.get("BothSmallLocalBigRemote.pdf")).toBe("prune_state");

        // Mixed folder still creates remote dir for the normal file
        expect(byPath.get("Mixed")).toBe("create_remote_dir");
        expect(byPath.get("Mixed/Small.md")).toBe("upload");
        expect(byPath.has("Mixed/Big.pdf")).toBe(false);

        // Type conflict wins ahead of size check
        expect(byPath.get("TypeConflict")).toBe("noop");
        expect(
            plan.warnings.some(
                (w: SyncLogEvent) =>
                    w.path === "TypeConflict" &&
                    (w.message ?? "").includes("type conflict")
            )
        ).toBe(true);
        expect(
            plan.warnings.some(
                (w: SyncLogEvent) =>
                    w.path === "TypeConflict" &&
                    w.message === "Skipped file exceeding maximum file size limit."
            )
        ).toBe(false);

        const oversizedWarnings: SyncLogEvent[] = plan.warnings.filter(
            (w: SyncLogEvent) =>
                w.message === "Skipped file exceeding maximum file size limit."
        );
        expect(oversizedWarnings).toHaveLength(7);
        const bothWarning: SyncLogEvent | undefined = oversizedWarnings.find(
            (w: SyncLogEvent) => w.path === "BothSmallLocalBigRemote.pdf"
        );
        expect(bothWarning).toEqual({
            isDirectory: false,
            kind: "warning",
            message: "Skipped file exceeding maximum file size limit.",
            path: "BothSmallLocalBigRemote.pdf",
            size: TWO_MB
        });

        // Disabling limit (0, -1, NaN) allows large files to plan normally
        for (const disabledLimit of [0, -1, Number.NaN]) {
            const unlimitedPlan: SyncPlan = buildSyncPlan(
                [{ ctime: T1, isDirectory: false, mtime: T1, path: "Big.pdf", size: TWO_MB }],
                [],
                {},
                T2,
                TEST_CONFIG_DIR,
                undefined,
                disabledLimit
            );
            expect(unlimitedPlan.actions).toEqual([
                { depth: 1, isDirectory: false, path: "Big.pdf", type: "upload" }
            ]);
            expect(unlimitedPlan.warnings).toHaveLength(0);
        }

        // Bounded warning cap: 105 oversized files emit 100 per-file warnings + 1 summary warning
        const warnSpy = vi.spyOn(log, "warn").mockImplementation(() => undefined);
        try {
            const manyLocal: LocalItem[] = Array.from(
                { length: 105 },
                (_unused: unknown, index: number): LocalItem => ({
                    ctime: T1,
                    isDirectory: false,
                    mtime: T1,
                    path: `Batch/big-${String(index).padStart(3, "0")}.bin`,
                    size: TWO_MB
                })
            );
            const cappedPlan: SyncPlan = buildSyncPlan(
                manyLocal,
                [],
                {},
                T2,
                TEST_CONFIG_DIR,
                undefined,
                ONE_MB
            );
            expect(cappedPlan.warnings).toHaveLength(
                util.MAX_SKIPPED_PATH_WARNINGS + 1
            );
            expect(
                cappedPlan.warnings[util.MAX_SKIPPED_PATH_WARNINGS]
            ).toEqual({
                kind: "warning",
                message:
                    "Skipped 5 additional file(s) exceeding maximum file size limit."
            });
        } finally {
            warnSpy.mockRestore();
        }
    });

    it("enforces non-destructive state pruning, ETag invalidation, error-free advancement, folder tainting, and countTrackedFiles() in runSync()", async () => {
        const localFiles: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>();
        const localMtimes: Map<string, number> = new Map<string, number>();
        const localSizes: Map<string, number> = new Map<string, number>();
        const localDirs: Set<string> = new Set<string>(["Docs", "Other"]);
        const stateTextFiles: Map<string, string> = new Map<string, string>();
        const remoteFiles: Map<
            string,
            { content: ArrayBuffer; etag: string; mtime: number; size: number }
        > = new Map();
        const remoteDirs: Map<string, { etag: string; mtime: number }> = new Map([
            ["Docs", { etag: "dir-docs-etag", mtime: T1 }],
            ["Other", { etag: "dir-other-etag", mtime: T1 }]
        ]);

        const smallBuf: ArrayBuffer = new TextEncoder().encode("small").buffer;
        const largeBuf: ArrayBuffer = new Uint8Array(16).buffer;
        localFiles.set("Docs/Small.md", smallBuf);
        localMtimes.set("Docs/Small.md", T1);
        localSizes.set("Docs/Small.md", 5);
        localFiles.set("Docs/Large.pdf", largeBuf);
        localMtimes.set("Docs/Large.pdf", T1);
        localSizes.set("Docs/Large.pdf", TWO_MB);
        localFiles.set("Other/Note.md", smallBuf);
        localMtimes.set("Other/Note.md", T1);
        localSizes.set("Other/Note.md", 5);

        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                stateTextFiles.has(p) || localFiles.has(p) || localDirs.has(p),
            list: async (dir: string): Promise<ListedFiles> => {
                const prefix: string = dir === "" ? "" : `${dir}/`;
                const files: string[] = [];
                const folders: string[] = [];
                for (const filePath of localFiles.keys()) {
                    if (
                        filePath.startsWith(prefix) &&
                        !filePath.slice(prefix.length).includes("/")
                    ) {
                        files.push(filePath);
                    }
                }
                for (const dirPath of localDirs) {
                    if (
                        dirPath.startsWith(prefix) &&
                        !dirPath.slice(prefix.length).includes("/")
                    ) {
                        folders.push(dirPath);
                    }
                }
                return { files, folders };
            },
            mkdir: async (p: string): Promise<void> => {
                if (!p.startsWith(TEST_CONFIG_DIR)) {
                    localDirs.add(p);
                }
            },
            read: async (p: string): Promise<string> =>
                stateTextFiles.get(p) ?? "{}",
            readBinary: async (p: string): Promise<ArrayBuffer> => {
                const buf: ArrayBuffer | undefined = localFiles.get(p);
                if (buf === undefined) {
                    throw new Error(`ENOENT: ${p}`);
                }
                return buf;
            },
            remove: async (p: string): Promise<void> => {
                localFiles.delete(p);
                localSizes.delete(p);
                localMtimes.delete(p);
            },
            rmdir: async (p: string): Promise<void> => {
                localDirs.delete(p);
            },
            stat: async (p: string): Promise<Stat | null> => {
                if (localFiles.has(p)) {
                    return {
                        ctime: localMtimes.get(p) ?? T1,
                        mtime: localMtimes.get(p) ?? T1,
                        size: localSizes.get(p) ?? 0,
                        type: "file"
                    };
                }
                if (localDirs.has(p)) {
                    return { ctime: T1, mtime: T1, size: 0, type: "folder" };
                }
                return null;
            },
            write: async (p: string, data: string): Promise<void> => {
                stateTextFiles.set(p, data);
            },
            writeBinary: async (p: string, data: ArrayBuffer): Promise<void> => {
                localFiles.set(p, data);
                localSizes.set(p, data.byteLength);
                localMtimes.set(p, T2);
            }
        };

        const walkPrunerInvocations: boolean[] = [];
        const prunedDirsObserved: string[] = [];
        let failNextUploadPath: string | null = null;
        const client: Partial<WebDavClient> = {
            createDirectory: async (p: string): Promise<void> => {
                if (!remoteDirs.has(p)) {
                    remoteDirs.set(p, { etag: `dir-${p}`, mtime: T1 });
                }
            },
            deleteItem: async (p: string): Promise<void> => {
                remoteFiles.delete(p);
                remoteDirs.delete(p);
            },
            downloadFileWithMetadata: async (p: string): Promise<DownloadedFile> => {
                const entry = remoteFiles.get(p);
                if (entry === undefined) {
                    throw new Error(`404: ${p}`);
                }
                return {
                    content: entry.content,
                    etag: entry.etag,
                    mtime: entry.mtime
                };
            },
            ensureRemoteBaseDir: async (): Promise<void> => undefined,
            getRemoteTarget: (): string => TARGET_URL,
            uploadFile: async (
                p: string,
                content: ArrayBuffer,
                mtime?: number
            ): Promise<RemoteItem> => {
                if (failNextUploadPath === p) {
                    throw new Error("Simulated transient 503 upload failure");
                }
                const storedSize: number = localSizes.get(p) ?? content.byteLength;
                const etag: string = `etag-${p}-${storedSize}`;
                remoteFiles.set(p, {
                    content,
                    etag,
                    mtime: mtime ?? T1,
                    size: storedSize
                });
                return {
                    etag,
                    href: `/${p}`,
                    isDirectory: false,
                    mtime: mtime ?? T1,
                    path: p,
                    size: storedSize
                };
            },
            walkRemote: async (
                options?: RemoteWalkOptions
            ): Promise<RemoteItem[]> => {
                walkPrunerInvocations.push(options?.canPruneDirectory !== undefined);
                const items: RemoteItem[] = [];
                for (const [dirPath, meta] of remoteDirs.entries()) {
                    const dirItem: RemoteItem = {
                        etag: meta.etag,
                        href: `/${dirPath}/`,
                        isDirectory: true,
                        mtime: meta.mtime,
                        path: dirPath,
                        size: 0
                    };
                    items.push(dirItem);
                    const pruned: RemoteItem[] | null =
                        options?.canPruneDirectory?.(dirItem) ?? null;
                    if (pruned !== null) {
                        prunedDirsObserved.push(dirPath);
                        items.push(...pruned);
                        continue;
                    }
                    const prefix: string = `${dirPath}/`;
                    for (const [filePath, fMeta] of remoteFiles.entries()) {
                        if (filePath.startsWith(prefix)) {
                            items.push({
                                etag: fMeta.etag,
                                href: `/${filePath}`,
                                isDirectory: false,
                                mtime: fMeta.mtime,
                                path: filePath,
                                size: fMeta.size
                            });
                        }
                    }
                }
                return items;
            }
        };

        const vault: Vault = {
            adapter: adapter as DataAdapter,
            configDir: TEST_CONFIG_DIR
        } as Vault;
        const makeEngine = (maxFileSizeMB: number): {
            engine: SyncEngine;
            stateStore: SyncStateStore;
        } => {
            const stateStore: SyncStateStore = new SyncStateStore(
                adapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const engine: SyncEngine = new SyncEngine(
                vault,
                client as WebDavClient,
                stateStore,
                createSizeSettings({ maxFileSizeMB })
            );
            return { engine, stateStore };
        };

        // Run 1: maxFileSizeMB = 0 -> uploads all 3 files (including 2 MB Large.pdf)
        const run1 = makeEngine(0);
        const res1: SyncResult = await run1.engine.runSync();
        expect(res1.errors).toEqual([]);
        expect(res1.uploaded).toBe(3);
        expect(run1.stateStore.getMaxFileSizeMB()).toBe(0);

        // Ensure state record for Docs/Large.pdf reflects its 2 MB logical size, then run clean sync to cache folder ETags
        const largeRec: SyncStateRecord | undefined =
            run1.stateStore.getRecord("Docs/Large.pdf");
        expect(largeRec).toBeDefined();
        if (largeRec !== undefined) {
            run1.stateStore.upsertRecord({ ...largeRec, size: TWO_MB });
            await run1.stateStore.save();
        }
        const run1b = makeEngine(0);
        const res1b: SyncResult = await run1b.engine.runSync();
        expect(res1b.errors).toEqual([]);
        expect(run1b.stateStore.getRecord("Docs")?.etag).toBe("dir-docs-etag");
        expect(run1b.stateStore.getRecord("Other")?.etag).toBe("dir-other-etag");

        // Run 2: lower maxFileSizeMB to 1 -> invalidates ETag pruning, prunes Docs/Large.pdf non-destructively, taints Docs ETag, keeps Other ETag
        const run2 = makeEngine(1);
        const res2: SyncResult = await run2.engine.runSync();
        expect(walkPrunerInvocations[2]).toBe(false);
        expect(res2.errors).toEqual([]);
        expect(res2.deletedLocal).toBe(0);
        expect(res2.deletedRemote).toBe(0);
        expect(localFiles.has("Docs/Large.pdf")).toBe(true);
        expect(remoteFiles.has("Docs/Large.pdf")).toBe(true);
        expect(run2.stateStore.getRecord("Docs/Large.pdf")).toBeUndefined();
        expect(run2.stateStore.getMaxFileSizeMB()).toBe(1);
        expect(run2.stateStore.getRecord("Docs")?.etag).toBe("");
        expect(run2.stateStore.getRecord("Other")?.etag).toBe("dir-other-etag");
        expect(res2.summary.warnings).toBe(1);
        expect(res2.events).toContainEqual({
            isDirectory: false,
            kind: "warning",
            message: "Skipped file exceeding maximum file size limit.",
            path: "Docs/Large.pdf",
            size: TWO_MB
        });

        // Run 3: same maxFileSizeMB = 1; replace local Docs/Large.pdf with a tiny 5-byte file -> Other prunes, Docs does NOT prune so tiny local file cannot overwrite 2 MB remote file!
        localFiles.set("Docs/Large.pdf", smallBuf);
        localSizes.set("Docs/Large.pdf", 5);
        localMtimes.set("Docs/Large.pdf", T2);
        prunedDirsObserved.length = 0;
        const run3 = makeEngine(1);
        const res3: SyncResult = await run3.engine.runSync();
        expect(walkPrunerInvocations[3]).toBe(true);
        expect(prunedDirsObserved).toEqual(["Other"]);
        expect(res3.uploaded).toBe(0);
        expect(res3.errors).toEqual([]);
        expect(remoteFiles.get("Docs/Large.pdf")?.size).toBe(TWO_MB);
        expect(res3.summary.warnings).toBe(1);

        // Run 4: delete local Docs/Large.pdf and raise limit to 5 MB with a transient error on another file -> full walk runs, error prevents advancing stored maxFileSizeMB from 1 to 5
        localFiles.delete("Docs/Large.pdf");
        localSizes.delete("Docs/Large.pdf");
        localFiles.set("Other/Fail.md", smallBuf);
        localSizes.set("Other/Fail.md", 5);
        localMtimes.set("Other/Fail.md", T2);
        failNextUploadPath = "Other/Fail.md";
        const run4 = makeEngine(5);
        const res4: SyncResult = await run4.engine.runSync();
        expect(walkPrunerInvocations[4]).toBe(false);
        expect(res4.errors.length).toBe(1);
        expect(run4.stateStore.getMaxFileSizeMB()).toBe(1);

        // Run 5: retry with maxFileSizeMB = 5 (no errors) -> still forces full walk because stored limit stayed 1, downloads Docs/Large.pdf (now <= 5 MB) and advances stored limit to 5
        failNextUploadPath = null;
        localFiles.delete("Docs/Large.pdf");
        localSizes.delete("Docs/Large.pdf");
        const run5 = makeEngine(5);
        const res5: SyncResult = await run5.engine.runSync();
        expect(walkPrunerInvocations[5]).toBe(false);
        expect(res5.errors).toEqual([]);
        expect(res5.downloaded).toBe(1);
        expect(localFiles.has("Docs/Large.pdf")).toBe(true);
        expect(run5.stateStore.getMaxFileSizeMB()).toBe(5);

        // Run 6: clear maxFileSizeMB back to 0 -> forces full walk and resets persisted maxFileSizeMB to 0 (omitted in JSON)
        const run6 = makeEngine(0);
        const res6: SyncResult = await run6.engine.runSync();
        expect(walkPrunerInvocations[6]).toBe(false);
        expect(res6.errors).toEqual([]);
        expect(run6.stateStore.getMaxFileSizeMB()).toBe(0);
        const persistedJson: Record<string, unknown> = JSON.parse(
            stateTextFiles.get(TEST_STATE_PATH) ?? "{}"
        ) as Record<string, unknown>;
        expect(Object.hasOwn(persistedJson, "maxFileSizeMB")).toBe(false);

        // countTrackedFiles() consistency: 9 small tracked + 2 oversized tracked -> deleting 1 small file must NOT trigger 10% guard because only 9 tracked files are in scope (< MIN_TRACKED_FILES_FOR_PERCENT_GUARD = 10)
        const guardStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        for (let i: number = 1; i <= 9; i += 1) {
            guardStore.upsertRecord({
                etag: `e-${i}`,
                isDirectory: false,
                lastSyncTime: T1,
                localMtime: T1,
                path: `Small-${i}.md`,
                remoteMtime: T1,
                size: 100
            });
        }
        for (let i: number = 1; i <= 2; i += 1) {
            guardStore.upsertRecord({
                etag: `e-big-${i}`,
                isDirectory: false,
                lastSyncTime: T1,
                localMtime: T1,
                path: `Big-${i}.bin`,
                remoteMtime: T1,
                size: TWO_MB
            });
        }
        const guardEngine: SyncEngine = new SyncEngine(
            vault,
            client as WebDavClient,
            guardStore,
            createSizeSettings({
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 1
            })
        );
        const smallDeletePlan: SyncPlan = {
            actions: [
                { depth: 1, isDirectory: false, path: "Small-1.md", type: "delete_remote" }
            ],
            timestamp: T2,
            warnings: []
        };
        const guardRes: SyncResult = await guardEngine.executePlan(
            smallDeletePlan,
            [],
            []
        );
        expect(guardRes.aborted).not.toBe(true);
        expect(guardRes.deletedRemote).toBe(1);
    });

    it("enforces TOCTOU transfer guards across executePlan(), executeUpload(), executeDownload(), executeConflict(), warning caps, and 1 GiB precedence", async () => {
        const stateTextFiles: Map<string, string> = new Map<string, string>();
        const writtenFiles: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>();
        const uploadedPaths: string[] = [];
        const oversizedBuf: ArrayBuffer = new Uint8Array(ONE_MB + 1).buffer;
        const smallBuf: ArrayBuffer = new Uint8Array(32).buffer;
        const statOverrides: Map<string, number> = new Map<string, number>();
        const readOverrides: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>();
        const downloadOverrides: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>();

        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                stateTextFiles.has(p) || writtenFiles.has(p),
            mkdir: async (): Promise<void> => undefined,
            read: async (p: string): Promise<string> => stateTextFiles.get(p) ?? "{}",
            readBinary: async (p: string): Promise<ArrayBuffer> =>
                readOverrides.get(p) ?? smallBuf,
            stat: async (p: string): Promise<Stat | null> => ({
                ctime: T1,
                mtime: T1,
                size: statOverrides.get(p) ?? smallBuf.byteLength,
                type: "file"
            }),
            write: async (p: string, data: string): Promise<void> => {
                stateTextFiles.set(p, data);
            },
            writeBinary: async (p: string, data: ArrayBuffer): Promise<void> => {
                writtenFiles.set(p, data);
            }
        };
        const client: Partial<WebDavClient> = {
            downloadFileWithMetadata: async (p: string): Promise<DownloadedFile> => ({
                content: downloadOverrides.get(p) ?? smallBuf,
                etag: `etag-${p}`,
                mtime: T2
            }),
            uploadFile: async (p: string, content: ArrayBuffer): Promise<RemoteItem> => {
                uploadedPaths.push(p);
                return {
                    etag: `etag-${p}`,
                    href: `/${p}`,
                    isDirectory: false,
                    mtime: T2,
                    path: p,
                    size: content.byteLength
                };
            }
        };
        const vault: Vault = {
            adapter: adapter as DataAdapter,
            configDir: TEST_CONFIG_DIR
        } as Vault;

        // 1. Upload TOCTOU (preReadStat growth + readBinary growth) & Download TOCTOU (PROPFIND size:0, GET body > limit)
        const store1: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        store1.upsertRecord({
            etag: "dir-etag",
            isDirectory: true,
            lastSyncTime: T1,
            localMtime: T1,
            path: "Folder",
            remoteMtime: T1,
            size: 0
        });
        for (const p of [
            "Folder/GrewStat.bin",
            "Folder/GrewRead.bin",
            "Folder/HiddenBigRemote.bin"
        ]) {
            store1.upsertRecord({
                etag: "old-etag",
                isDirectory: false,
                lastSyncTime: T1,
                localMtime: T1,
                path: p,
                remoteMtime: T1,
                size: 32
            });
        }
        statOverrides.set("Folder/GrewStat.bin", ONE_MB + 1);
        readOverrides.set("Folder/GrewRead.bin", oversizedBuf);
        downloadOverrides.set("Folder/HiddenBigRemote.bin", oversizedBuf);

        const engine1: SyncEngine = new SyncEngine(
            vault,
            client as WebDavClient,
            store1,
            createSizeSettings({ maxFileSizeMB: 1 })
        );
        const plan1: SyncPlan = {
            actions: [
                { depth: 2, isDirectory: false, path: "Folder/GrewStat.bin", type: "upload" },
                { depth: 2, isDirectory: false, path: "Folder/GrewRead.bin", type: "upload" },
                { depth: 2, isDirectory: false, path: "Folder/HiddenBigRemote.bin", type: "download" }
            ],
            timestamp: T2,
            warnings: []
        };
        const res1: SyncResult = await engine1.executePlan(
            plan1,
            [
                { ctime: T1, isDirectory: false, mtime: T2, path: "Folder/GrewStat.bin", size: 32 },
                { ctime: T1, isDirectory: false, mtime: T2, path: "Folder/GrewRead.bin", size: 32 }
            ],
            [
                { etag: "dir-etag", href: "/Folder/", isDirectory: true, mtime: T1, path: "Folder", size: 0 },
                { etag: "rem-etag", href: "/Folder/HiddenBigRemote.bin", isDirectory: false, mtime: T2, path: "Folder/HiddenBigRemote.bin", size: 0 }
            ]
        );
        expect(res1.errors).toEqual([]);
        expect(res1.uploaded).toBe(0);
        expect(res1.downloaded).toBe(0);
        expect(uploadedPaths).toEqual([]);
        expect(writtenFiles.size).toBe(0);
        expect(res1.summary.warnings).toBe(3);
        expect(store1.getRecord("Folder/GrewStat.bin")).toBeUndefined();
        expect(store1.getRecord("Folder/GrewRead.bin")).toBeUndefined();
        expect(store1.getRecord("Folder/HiddenBigRemote.bin")).toBeUndefined();
        expect(store1.getRecord("Folder")?.etag).toBe("");

        // 2. Conflict TOCTOU: newest_wins must check maxFileSizeBytes BEFORE newest_wins overwrites oversized remote counterpart
        const newestStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        newestStore.upsertRecord({
            etag: "old-c",
            isDirectory: false,
            lastSyncTime: T1,
            localMtime: T1,
            path: "NewestConflict.pdf",
            remoteMtime: T1,
            size: 32
        });
        const newestEngine: SyncEngine = new SyncEngine(
            vault,
            client as WebDavClient,
            newestStore,
            createSizeSettings({
                conflictStrategy: "newest_wins",
                maxFileSizeMB: 1
            })
        );
        const newestRes: SyncResult = await newestEngine.executePlan(
            {
                actions: [
                    { depth: 1, isDirectory: false, path: "NewestConflict.pdf", type: "conflict" }
                ],
                timestamp: T2,
                warnings: []
            },
            [{ ctime: T1, isDirectory: false, mtime: T2, path: "NewestConflict.pdf", size: 32 }],
            [{ etag: "rem-big", href: "/NewestConflict.pdf", isDirectory: false, mtime: T1, path: "NewestConflict.pdf", size: TWO_MB }]
        );
        expect(newestRes.errors).toEqual([]);
        expect(newestRes.conflictsResolved).toBe(0);
        expect(uploadedPaths).toEqual([]);
        expect(newestStore.getRecord("NewestConflict.pdf")).toBeUndefined();
        expect(newestRes.summary.warnings).toBe(1);
        expect(newestRes.events[0]).toEqual({
            isDirectory: false,
            kind: "warning",
            message: "Skipped file exceeding maximum file size limit.",
            path: "NewestConflict.pdf",
            size: TWO_MB
        });

        // 3. Conflict TOCTOU: keep_both buffer growth & interactive merge producing mergedContent > maxFileSizeBytes skip non-destructively before disk write or upload
        const keepBothStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        keepBothStore.upsertRecord({
            etag: "old-kb",
            isDirectory: false,
            lastSyncTime: T1,
            localMtime: T1,
            path: "KeepBothConflict.bin",
            remoteMtime: T1,
            size: 32
        });
        const keepBothEngine: SyncEngine = new SyncEngine(
            vault,
            client as WebDavClient,
            keepBothStore,
            createSizeSettings({
                conflictStrategy: "keep_both",
                maxFileSizeMB: 1
            })
        );
        readOverrides.set("KeepBothConflict.bin", smallBuf);
        downloadOverrides.set("KeepBothConflict.bin", oversizedBuf);
        const kbRes: SyncResult = await keepBothEngine.executePlan(
            {
                actions: [
                    { depth: 1, isDirectory: false, path: "KeepBothConflict.bin", type: "conflict" }
                ],
                timestamp: T2,
                warnings: []
            },
            [{ ctime: T1, isDirectory: false, mtime: T2, path: "KeepBothConflict.bin", size: 32 }],
            [{ etag: "rem-kb", href: "/KeepBothConflict.bin", isDirectory: false, mtime: T2, path: "KeepBothConflict.bin", size: 0 }]
        );
        expect(kbRes.errors).toEqual([]);
        expect(kbRes.conflictsResolved).toBe(0);
        expect(writtenFiles.size).toBe(0);
        expect(uploadedPaths).toEqual([]);
        expect(keepBothStore.getRecord("KeepBothConflict.bin")).toBeUndefined();
        expect(kbRes.summary.warnings).toBe(1);

        const interactiveStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const interactiveEngine: SyncEngine = new SyncEngine(
            vault,
            client as WebDavClient,
            interactiveStore,
            createSizeSettings({
                conflictStrategy: "interactive",
                maxFileSizeMB: 1
            }),
            null,
            null,
            null,
            async (): Promise<ConflictResolutionDecision> => ({
                choice: "merge",
                mergedContent: oversizedBuf
            })
        );
        readOverrides.set("MergeConflict.md", new TextEncoder().encode("local").buffer);
        downloadOverrides.set("MergeConflict.md", new TextEncoder().encode("remote").buffer);
        const mergeRes: SyncResult = await interactiveEngine.executePlan(
            {
                actions: [
                    { depth: 1, isDirectory: false, path: "MergeConflict.md", type: "conflict" }
                ],
                timestamp: T2,
                warnings: []
            },
            [{ ctime: T1, isDirectory: false, mtime: T2, path: "MergeConflict.md", size: 5 }],
            [{ etag: "rem-m", href: "/MergeConflict.md", isDirectory: false, mtime: T2, path: "MergeConflict.md", size: 6 }]
        );
        expect(mergeRes.errors).toEqual([]);
        expect(mergeRes.conflictsResolved).toBe(0);
        expect(writtenFiles.has("MergeConflict.md")).toBe(false);
        expect(uploadedPaths).toEqual([]);
        expect(mergeRes.summary.warnings).toBe(1);

        // 4. Precedence vs 1 GiB hard limit: maxFileSizeMB === 0 errors, maxFileSizeMB === 1024 skips non-destructively
        const oneGiBPlusOne: number = 1024 * 1024 * 1024 + 1;
        statOverrides.set("Huge.bin", oneGiBPlusOne);
        const zeroLimitEngine: SyncEngine = new SyncEngine(
            vault,
            client as WebDavClient,
            new SyncStateStore(adapter as DataAdapter, TEST_STATE_PATH, TEST_CONFIG_DIR),
            createSizeSettings({ maxFileSizeMB: 0 })
        );
        const zeroRes: SyncResult = await zeroLimitEngine.executePlan(
            {
                actions: [{ depth: 1, isDirectory: false, path: "Huge.bin", type: "upload" }],
                timestamp: T2,
                warnings: []
            },
            [{ ctime: T1, isDirectory: false, mtime: T2, path: "Huge.bin", size: oneGiBPlusOne }],
            []
        );
        expect(zeroRes.errors.length).toBe(1);
        expect(zeroRes.errors[0]).toContain("Upload refused on oversized file");

        const maxUserLimitEngine: SyncEngine = new SyncEngine(
            vault,
            client as WebDavClient,
            new SyncStateStore(adapter as DataAdapter, TEST_STATE_PATH, TEST_CONFIG_DIR),
            createSizeSettings({ maxFileSizeMB: 1024 })
        );
        const maxUserRes: SyncResult = await maxUserLimitEngine.executePlan(
            {
                actions: [{ depth: 1, isDirectory: false, path: "Huge.bin", type: "upload" }],
                timestamp: T2,
                warnings: []
            },
            [{ ctime: T1, isDirectory: false, mtime: T2, path: "Huge.bin", size: oneGiBPlusOne }],
            []
        );
        expect(maxUserRes.errors).toEqual([]);
        expect(maxUserRes.summary.warnings).toBe(1);
        expect(maxUserRes.events[0]).toEqual({
            isDirectory: false,
            kind: "warning",
            message: "Skipped file exceeding maximum file size limit.",
            path: "Huge.bin",
            size: oneGiBPlusOne
        });

        // 5. Dedicated bounded warning tracker in executePlan() caps 103 TOCTOU skips to 100 + 1 summary
        const warnSpy = vi.spyOn(log, "warn").mockImplementation(() => undefined);
        try {
            const capActions: SyncAction[] = [];
            const capLocal: LocalItem[] = [];
            for (let i: number = 0; i < 103; i += 1) {
                const p: string = `Toctou/file-${i}.bin`;
                statOverrides.set(p, ONE_MB + 1);
                capActions.push({ depth: 2, isDirectory: false, path: p, type: "upload" });
                capLocal.push({ ctime: T1, isDirectory: false, mtime: T2, path: p, size: 16 });
            }
            const capEngine: SyncEngine = new SyncEngine(
                vault,
                client as WebDavClient,
                new SyncStateStore(adapter as DataAdapter, TEST_STATE_PATH, TEST_CONFIG_DIR),
                createSizeSettings({ maxFileSizeMB: 1 })
            );
            const capRes: SyncResult = await capEngine.executePlan(
                { actions: capActions, timestamp: T2, warnings: [] },
                capLocal,
                []
            );
            expect(capRes.errors).toEqual([]);
            expect(capRes.summary.warnings).toBe(
                util.MAX_SKIPPED_PATH_WARNINGS + 1
            );
            expect(capRes.events[util.MAX_SKIPPED_PATH_WARNINGS]).toEqual({
                kind: "warning",
                message:
                    "Skipped 3 additional file(s) exceeding maximum file size limit."
            });
        } finally {
            warnSpy.mockRestore();
        }
    });

    it("enforces maxFileSizeMB across runTargetedSync() create, modify, delete, directory protection, file rename, directory rename, mass-deletion filter, and bounded deduplication", async () => {
        const localSizes: Map<string, number> = new Map<string, number>();
        const localDirs: Set<string> = new Set<string>();
        const localBuffers: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>();
        const writtenFiles: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>();
        const stateTextFiles: Map<string, string> = new Map<string, string>();
        const remoteItems: Map<string, RemoteItem> = new Map<string, RemoteItem>();
        const remoteBodies: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>();

        const smallBuf: ArrayBuffer = new Uint8Array(24).buffer;
        const oversizedBuf: ArrayBuffer = new Uint8Array(ONE_MB + 1).buffer;

        const statRemoteSpy = vi.fn(
            async (p: string): Promise<RemoteItem | null> =>
                remoteItems.get(p) ?? null
        );
        const deleteItemSpy = vi.fn(async (p: string): Promise<void> => {
            remoteItems.delete(p);
        });
        const moveItemSpy = vi.fn(async (): Promise<boolean> => true);
        const uploadFileSpy = vi.fn(
            async (p: string, content: ArrayBuffer): Promise<RemoteItem> => ({
                etag: `etag-up-${p}`,
                href: `/${p}`,
                isDirectory: false,
                mtime: T2,
                path: p,
                size: content.byteLength
            })
        );

        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                stateTextFiles.has(p) || localSizes.has(p) || localDirs.has(p),
            mkdir: async (): Promise<void> => undefined,
            read: async (p: string): Promise<string> => stateTextFiles.get(p) ?? "{}",
            readBinary: async (p: string): Promise<ArrayBuffer> =>
                localBuffers.get(p) ?? smallBuf,
            stat: async (p: string): Promise<Stat | null> => {
                if (localSizes.has(p)) {
                    return {
                        ctime: T1,
                        mtime: T2,
                        size: localSizes.get(p) ?? 0,
                        type: "file"
                    };
                }
                if (localDirs.has(p)) {
                    return { ctime: T1, mtime: T1, size: 0, type: "folder" };
                }
                return null;
            },
            write: async (p: string, data: string): Promise<void> => {
                stateTextFiles.set(p, data);
            },
            writeBinary: async (p: string, data: ArrayBuffer): Promise<void> => {
                writtenFiles.set(p, data);
            }
        };
        const client: Partial<WebDavClient> = {
            createDirectory: async (): Promise<void> => undefined,
            deleteItem: deleteItemSpy,
            downloadFileWithMetadata: async (p: string): Promise<DownloadedFile> => ({
                content: remoteBodies.get(p) ?? smallBuf,
                etag: remoteItems.get(p)?.etag ?? "etag-dl",
                mtime: T2
            }),
            ensureRemoteBaseDir: async (): Promise<void> => undefined,
            getRemoteTarget: (): string => TARGET_URL,
            moveItem: moveItemSpy,
            statRemote: statRemoteSpy,
            uploadFile: uploadFileSpy
        };
        const vault: Vault = {
            adapter: adapter as DataAdapter,
            configDir: TEST_CONFIG_DIR
        } as Vault;

        const seedStore = async (records: SyncStateRecord[]): Promise<SyncStateStore> => {
            const store: SyncStateStore = new SyncStateStore(
                adapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            store.setRemoteTarget(TARGET_URL);
            for (const rec of records) {
                store.upsertRecord(rec);
            }
            await store.save();
            return store;
        };

        // 1. Create/modify local oversized file: skips BEFORE statRemote(), prunes state, taints ancestor
        localSizes.set("Media/Video.mp4", TWO_MB);
        const store1: SyncStateStore = await seedStore([
            { etag: "dir-m", isDirectory: true, lastSyncTime: T1, localMtime: T1, path: "Media", remoteMtime: T1, size: 0 },
            { etag: "old-v", isDirectory: false, lastSyncTime: T1, localMtime: T1, path: "Media/Video.mp4", remoteMtime: T1, size: TWO_MB }
        ]);
        const engine1: SyncEngine = new SyncEngine(
            vault,
            client as WebDavClient,
            store1,
            createSizeSettings({ maxFileSizeMB: 1 })
        );
        const res1: SyncResult = await engine1.runTargetedSync([
            { isDirectory: false, path: "Media/Video.mp4", timestamp: T2, type: "modify" }
        ]);
        expect(statRemoteSpy).not.toHaveBeenCalled();
        expect(uploadFileSpy).not.toHaveBeenCalled();
        expect(res1.errors).toEqual([]);
        expect(store1.getRecord("Media/Video.mp4")).toBeUndefined();
        expect(store1.getRecord("Media")?.etag).toBe("");
        expect(res1.summary.warnings).toBe(1);

        // 2. Modify small local file when remote is oversized -> skips after statRemote(), prunes state, no upload/conflict
        statRemoteSpy.mockClear();
        localSizes.clear();
        localSizes.set("Docs/Replaced.pdf", 24);
        remoteItems.set("Docs/Replaced.pdf", {
            etag: "rem-big",
            href: "/Docs/Replaced.pdf",
            isDirectory: false,
            mtime: T1,
            path: "Docs/Replaced.pdf",
            size: TWO_MB
        });
        const store2: SyncStateStore = await seedStore([
            { etag: "old-r", isDirectory: false, lastSyncTime: T1, localMtime: T1, path: "Docs/Replaced.pdf", remoteMtime: T1, size: 24 }
        ]);
        const engine2: SyncEngine = new SyncEngine(
            vault,
            client as WebDavClient,
            store2,
            createSizeSettings({ maxFileSizeMB: 1 })
        );
        const res2: SyncResult = await engine2.runTargetedSync([
            { isDirectory: false, path: "Docs/Replaced.pdf", timestamp: T2, type: "modify" }
        ]);
        expect(statRemoteSpy).toHaveBeenCalledTimes(1);
        expect(uploadFileSpy).not.toHaveBeenCalled();
        expect(res2.errors).toEqual([]);
        expect(store2.getRecord("Docs/Replaced.pdf")).toBeUndefined();
        expect(res2.events[0]).toEqual({
            isDirectory: false,
            kind: "warning",
            message: "Skipped file exceeding maximum file size limit.",
            path: "Docs/Replaced.pdf",
            size: TWO_MB
        });

        // 2b. Modify TOCTOU in executeTargetedCreateOrModify() (readBinary grows mid-flight): returns false, prunes state, zero errors, and blocks rename fallback old-path delete
        statRemoteSpy.mockClear();
        uploadFileSpy.mockClear();
        deleteItemSpy.mockClear();
        localSizes.clear();
        localBuffers.clear();
        remoteItems.clear();
        localSizes.set("Docs/ToctouNew.bin", 24);
        localBuffers.set("Docs/ToctouNew.bin", oversizedBuf);
        remoteItems.set("Docs/ToctouOld.bin", {
            etag: "e-toctou-old",
            href: "/Docs/ToctouOld.bin",
            isDirectory: false,
            mtime: T1,
            path: "Docs/ToctouOld.bin",
            size: 24
        });
        const store2b: SyncStateStore = await seedStore([
            { etag: "dir-docs", isDirectory: true, lastSyncTime: T1, localMtime: T1, path: "Docs", remoteMtime: T1, size: 0 },
            { etag: "e-toctou-old", isDirectory: false, lastSyncTime: T1, localMtime: T1, path: "Docs/ToctouOld.bin", remoteMtime: T1, size: 24 }
        ]);
        const engine2b: SyncEngine = new SyncEngine(
            vault,
            client as WebDavClient,
            store2b,
            createSizeSettings({ maxFileSizeMB: 1 })
        );
        const res2b: SyncResult = await engine2b.runTargetedSync([
            {
                hasLocalModification: true,
                isDirectory: false,
                oldPath: "Docs/ToctouOld.bin",
                path: "Docs/ToctouNew.bin",
                timestamp: T2,
                type: "rename"
            }
        ]);
        expect(res2b.errors).toEqual([]);
        expect(uploadFileSpy).not.toHaveBeenCalled();
        expect(deleteItemSpy).not.toHaveBeenCalled();
        expect(res2b.summary.warnings).toBe(1);
        expect(res2b.events[0]).toEqual({
            isDirectory: false,
            kind: "warning",
            message: "Skipped file exceeding maximum file size limit.",
            path: "Docs/ToctouNew.bin",
            size: ONE_MB + 1
        });
        localBuffers.clear();

        // 3. Delete tracked oversized file + parent dir in same batch: skips before statRemote(), protects parent dir from ENOTEMPTY remote delete, and excludes oversized deletes from mass-deletion guard
        statRemoteSpy.mockClear();
        deleteItemSpy.mockClear();
        localSizes.clear();
        localDirs.clear();
        remoteItems.clear();
        remoteItems.set("Archive", { etag: "dir-a", href: "/Archive/", isDirectory: true, mtime: T1, path: "Archive", size: 0 });
        remoteItems.set("Archive/Small.md", { etag: "e-s", href: "/Archive/Small.md", isDirectory: false, mtime: T1, path: "Archive/Small.md", size: 24 });
        remoteItems.set("Archive/RemoteGrew.bin", { etag: "e-rg-new", href: "/Archive/RemoteGrew.bin", isDirectory: false, mtime: T2, path: "Archive/RemoteGrew.bin", size: TWO_MB });
        remoteItems.set("Archive/RemoteToctou.bin", { etag: "e-rt-new", href: "/Archive/RemoteToctou.bin", isDirectory: false, mtime: T2, path: "Archive/RemoteToctou.bin", size: 0 });
        remoteBodies.set("Archive/RemoteToctou.bin", oversizedBuf);

        const store3: SyncStateStore = await seedStore([
            { etag: "dir-a", isDirectory: true, lastSyncTime: T1, localMtime: T1, path: "Archive", remoteMtime: T1, size: 0 },
            { etag: "e-b1", isDirectory: false, lastSyncTime: T1, localMtime: T1, path: "Archive/Big1.bin", remoteMtime: T1, size: TWO_MB },
            { etag: "e-b2", isDirectory: false, lastSyncTime: T1, localMtime: T1, path: "Archive/Big2.bin", remoteMtime: T1, size: TWO_MB },
            { etag: "e-s", isDirectory: false, lastSyncTime: T1, localMtime: T1, path: "Archive/Small.md", remoteMtime: T1, size: 24 },
            { etag: "e-rg-old", isDirectory: false, lastSyncTime: T1, localMtime: T1, path: "Archive/RemoteGrew.bin", remoteMtime: T1, size: 24 },
            { etag: "e-rt-old", isDirectory: false, lastSyncTime: T1, localMtime: T1, path: "Archive/RemoteToctou.bin", remoteMtime: T1, size: 24 }
        ]);
        const engine3: SyncEngine = new SyncEngine(
            vault,
            client as WebDavClient,
            store3,
            createSizeSettings({
                massDeleteFileThreshold: 4,
                massDeletePercentThreshold: 0,
                maxFileSizeMB: 1
            })
        );
        const res3: SyncResult = await engine3.runTargetedSync([
            { isDirectory: false, path: "Archive/Big1.bin", timestamp: T2, type: "delete" },
            { isDirectory: false, path: "Archive/Big2.bin", timestamp: T2, type: "delete" },
            { isDirectory: false, path: "Archive/Small.md", timestamp: T2, type: "delete" },
            { isDirectory: false, path: "Archive/RemoteGrew.bin", timestamp: T2, type: "delete" },
            { isDirectory: false, path: "Archive/RemoteToctou.bin", timestamp: T2, type: "delete" },
            { isDirectory: true, path: "Archive", timestamp: T2, type: "delete" }
        ]);
        expect(res3.aborted).not.toBe(true);
        expect(res3.errors).toEqual([]);
        expect(res3.deletedRemote).toBe(1);
        expect(res3.downloaded).toBe(0);
        expect(deleteItemSpy).toHaveBeenCalledTimes(1);
        expect(deleteItemSpy).toHaveBeenCalledWith("Archive/Small.md", false, undefined, "e-s");
        expect(writtenFiles.has("Archive/RemoteToctou.bin")).toBe(false);
        expect(store3.getRecord("Archive/Big1.bin")).toBeUndefined();
        expect(store3.getRecord("Archive/Big2.bin")).toBeUndefined();
        expect(store3.getRecord("Archive/RemoteGrew.bin")).toBeUndefined();
        expect(store3.getRecord("Archive/RemoteToctou.bin")).toBeUndefined();
        expect(store3.getRecord("Archive")?.etag).toBe("");
        expect(res3.summary.warnings).toBe(4);

        // 4. File renames: oversized localNewStat / oldState / oldRemote / newRemote all block MOVE, upload, conflict, and old-path delete
        moveItemSpy.mockClear();
        uploadFileSpy.mockClear();
        deleteItemSpy.mockClear();
        localSizes.clear();
        remoteItems.clear();
        localSizes.set("DirA/new-local-big.bin", TWO_MB);
        localSizes.set("DirB/new-oldremote-big.bin", 24);
        localSizes.set("DirC/new-newremote-big.bin", 24);
        localSizes.set("DirD/new-oldstate-big.bin", 24);
        remoteItems.set("DirB/old-oldremote-big.bin", {
            etag: "e-ob",
            href: "/DirB/old-oldremote-big.bin",
            isDirectory: false,
            mtime: T1,
            path: "DirB/old-oldremote-big.bin",
            size: TWO_MB
        });
        remoteItems.set("DirC/old-newremote-big.bin", {
            etag: "e-on",
            href: "/DirC/old-newremote-big.bin",
            isDirectory: false,
            mtime: T1,
            path: "DirC/old-newremote-big.bin",
            size: 24
        });
        remoteItems.set("DirC/new-newremote-big.bin", {
            etag: "e-nn",
            href: "/DirC/new-newremote-big.bin",
            isDirectory: false,
            mtime: T1,
            path: "DirC/new-newremote-big.bin",
            size: TWO_MB
        });
        const store4: SyncStateStore = await seedStore([
            { etag: "e-1", isDirectory: false, lastSyncTime: T1, localMtime: T1, path: "DirA/old-local-big.bin", remoteMtime: T1, size: TWO_MB },
            { etag: "e-2", isDirectory: false, lastSyncTime: T1, localMtime: T1, path: "DirB/old-oldremote-big.bin", remoteMtime: T1, size: 24 },
            { etag: "e-3", isDirectory: false, lastSyncTime: T1, localMtime: T1, path: "DirC/old-newremote-big.bin", remoteMtime: T1, size: 24 },
            { etag: "e-4", isDirectory: false, lastSyncTime: T1, localMtime: T1, path: "DirD/old-oldstate-big.bin", remoteMtime: T1, size: TWO_MB }
        ]);
        const engine4: SyncEngine = new SyncEngine(
            vault,
            client as WebDavClient,
            store4,
            createSizeSettings({ maxFileSizeMB: 1 })
        );
        const res4: SyncResult = await engine4.runTargetedSync([
            { isDirectory: false, oldPath: "DirA/old-local-big.bin", path: "DirA/new-local-big.bin", timestamp: T2, type: "rename" },
            { isDirectory: false, oldPath: "DirB/old-oldremote-big.bin", path: "DirB/new-oldremote-big.bin", timestamp: T2, type: "rename" },
            { isDirectory: false, oldPath: "DirC/old-newremote-big.bin", path: "DirC/new-newremote-big.bin", timestamp: T2, type: "rename" },
            { isDirectory: false, oldPath: "DirD/old-oldstate-big.bin", path: "DirD/new-oldstate-big.bin", timestamp: T2, type: "rename" }
        ]);
        expect(res4.errors).toEqual([]);
        expect(moveItemSpy).not.toHaveBeenCalled();
        expect(uploadFileSpy).not.toHaveBeenCalled();
        expect(deleteItemSpy).not.toHaveBeenCalled();
        expect(store4.getRecord("DirA/old-local-big.bin")).toBeUndefined();
        expect(store4.getRecord("DirB/old-oldremote-big.bin")).toBeUndefined();
        expect(store4.getRecord("DirC/old-newremote-big.bin")).toBeUndefined();
        expect(store4.getRecord("DirD/old-oldstate-big.bin")).toBeUndefined();
        const renameWarningPaths: Array<string | undefined> = res4.events
            .filter((ev: SyncLogEvent) => ev.kind === "warning")
            .map((ev: SyncLogEvent) => ev.path)
            .sort();
        expect(renameWarningPaths).toEqual([
            "DirA/new-local-big.bin",
            "DirB/old-oldremote-big.bin",
            "DirC/new-newremote-big.bin",
            "DirD/old-oldstate-big.bin"
        ]);

        // 5. Directory rename (migrateMovedDirectoryState): prunes oversized descendant file records while migrating normal descendants
        moveItemSpy.mockClear();
        localDirs.clear();
        localDirs.add("NewFolder");
        remoteItems.clear();
        remoteItems.set("OldFolder", {
            etag: "dir-old",
            href: "/OldFolder/",
            isDirectory: true,
            mtime: T1,
            path: "OldFolder",
            size: 0
        });
        const store5: SyncStateStore = await seedStore([
            { etag: "dir-old", isDirectory: true, lastSyncTime: T1, localMtime: T1, path: "OldFolder", remoteMtime: T1, size: 0 },
            { etag: "e-keep", isDirectory: false, lastSyncTime: T1, localMtime: T1, path: "OldFolder/keep.md", remoteMtime: T1, size: 100 },
            { etag: "e-big", isDirectory: false, lastSyncTime: T1, localMtime: T1, path: "OldFolder/big.pdf", remoteMtime: T1, size: TWO_MB }
        ]);
        const engine5: SyncEngine = new SyncEngine(
            vault,
            client as WebDavClient,
            store5,
            createSizeSettings({ maxFileSizeMB: 1 })
        );
        const res5: SyncResult = await engine5.runTargetedSync([
            { isDirectory: true, oldPath: "OldFolder", path: "NewFolder", timestamp: T2, type: "rename" }
        ]);
        expect(res5.errors).toEqual([]);
        expect(moveItemSpy).toHaveBeenCalledTimes(1);
        expect(store5.getRecord("NewFolder/keep.md")?.size).toBe(100);
        expect(store5.getRecord("NewFolder/big.pdf")).toBeUndefined();
        expect(store5.getRecord("OldFolder/big.pdf")).toBeUndefined();

        // 6. Bounded warning deduplication in runTargetedSync(): duplicate paths warn once, 103 distinct paths cap at 100 + 1 summary
        const warnSpy = vi.spyOn(log, "warn").mockImplementation(() => undefined);
        try {
            localSizes.clear();
            const capEvents: QueuedVaultEvent[] = [];
            for (let i: number = 0; i < 103; i += 1) {
                const p: string = `Cap/big-${i}.bin`;
                localSizes.set(p, TWO_MB);
                capEvents.push({ isDirectory: false, path: p, timestamp: T2, type: "modify" });
            }
            // Add duplicate event for Cap/big-0.bin
            capEvents.push({ isDirectory: false, path: "Cap/big-0.bin", timestamp: T2, type: "modify" });
            const store6: SyncStateStore = await seedStore([]);
            const engine6: SyncEngine = new SyncEngine(
                vault,
                client as WebDavClient,
                store6,
                createSizeSettings({ maxFileSizeMB: 1 })
            );
            const res6: SyncResult = await engine6.runTargetedSync(capEvents);
            expect(res6.errors).toEqual([]);
            expect(res6.summary.warnings).toBe(
                util.MAX_SKIPPED_PATH_WARNINGS + 1
            );
            expect(res6.events[util.MAX_SKIPPED_PATH_WARNINGS]).toEqual({
                kind: "warning",
                message:
                    "Skipped 3 additional file(s) exceeding maximum file size limit."
            });
        } finally {
            warnSpy.mockRestore();
        }
    });

    it("enforces AbortSignal precedence over oversized TOCTOU skips in downloadContent(), executeUpload(), and executeConflict(), and handles chunked download TOCTOU", async () => {
        const SIX_MB: number = 6 * ONE_MB;
        const stateTextFiles: Map<string, string> = new Map<string, string>();
        const writtenFiles: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>();
        const smallBuf: ArrayBuffer = new Uint8Array(16).buffer;
        const oversizedBuf: ArrayBuffer = new Uint8Array(ONE_MB + 1).buffer;
        const chunkedOversizedBuf: ArrayBuffer = new Uint8Array(SIX_MB + 1).buffer;

        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> => stateTextFiles.has(p),
            mkdir: async (): Promise<void> => undefined,
            read: async (p: string): Promise<string> => stateTextFiles.get(p) ?? "{}",
            readBinary: async (): Promise<ArrayBuffer> => smallBuf,
            stat: async (): Promise<Stat | null> => ({
                ctime: T1,
                mtime: T1,
                size: smallBuf.byteLength,
                type: "file"
            }),
            write: async (p: string, data: string): Promise<void> => {
                stateTextFiles.set(p, data);
            },
            writeBinary: async (p: string, data: ArrayBuffer): Promise<void> => {
                writtenFiles.set(p, data);
            }
        };
        const vault: Vault = {
            adapter: adapter as DataAdapter,
            configDir: TEST_CONFIG_DIR
        } as Vault;

        // 1. Abort during downloadFileWithMetadata resolving with oversized buffer must cancel cleanly without pruning state or emitting warnings
        const controller1: AbortController = new AbortController();
        const store1: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        store1.upsertRecord({
            etag: "old-etag",
            isDirectory: false,
            lastSyncTime: T1,
            localMtime: T1,
            path: "Docs/Race.bin",
            remoteMtime: T1,
            size: 16
        });
        const client1: Partial<WebDavClient> = {
            downloadFileWithMetadata: async (): Promise<DownloadedFile> => {
                controller1.abort();
                return { content: oversizedBuf, etag: "new-etag", mtime: T2 };
            }
        };
        const engine1: SyncEngine = new SyncEngine(
            vault,
            client1 as WebDavClient,
            store1,
            createSizeSettings({ maxFileSizeMB: 1 })
        );
        const res1: SyncResult = await engine1.executePlan(
            {
                actions: [
                    { depth: 2, isDirectory: false, path: "Docs/Race.bin", type: "download" }
                ],
                timestamp: T2,
                warnings: []
            },
            [],
            [
                {
                    etag: "new-etag",
                    href: "/Docs/Race.bin",
                    isDirectory: false,
                    mtime: T2,
                    path: "Docs/Race.bin",
                    size: 0
                }
            ],
            [],
            controller1.signal
        );
        expect(res1.cancelled).toBe(true);
        expect(res1.errors).toEqual([]);
        expect(res1.summary.warnings).toBe(0);
        expect(res1.events).toEqual([]);
        expect(writtenFiles.size).toBe(0);
        expect(store1.getRecord("Docs/Race.bin")).toBeDefined();

        // 2. Abort during downloadFileChunked resolving with oversized buffer must also cancel cleanly without pruning state or emitting warnings
        const controller2: AbortController = new AbortController();
        const store2: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        store2.upsertRecord({
            etag: "old-chunked",
            isDirectory: false,
            lastSyncTime: T1,
            localMtime: T1,
            path: "Docs/ChunkedRace.bin",
            remoteMtime: T1,
            size: 16
        });
        const client2: Partial<WebDavClient> = {
            downloadFileChunked: async (): Promise<ArrayBuffer> => {
                controller2.abort();
                return chunkedOversizedBuf;
            }
        };
        const engine2: SyncEngine = new SyncEngine(
            vault,
            client2 as WebDavClient,
            store2,
            createSizeSettings({ maxFileSizeMB: 6 })
        );
        const res2: SyncResult = await engine2.executePlan(
            {
                actions: [
                    { depth: 2, isDirectory: false, path: "Docs/ChunkedRace.bin", type: "download" }
                ],
                timestamp: T2,
                warnings: []
            },
            [],
            [
                {
                    etag: "new-chunked",
                    href: "/Docs/ChunkedRace.bin",
                    isDirectory: false,
                    mtime: T2,
                    path: "Docs/ChunkedRace.bin",
                    size: 5 * ONE_MB + 1024
                }
            ],
            [],
            controller2.signal
        );
        expect(res2.cancelled).toBe(true);
        expect(res2.summary.warnings).toBe(0);
        expect(writtenFiles.size).toBe(0);
        expect(store2.getRecord("Docs/ChunkedRace.bin")).toBeDefined();

        // 3. Non-aborted chunked download TOCTOU (remoteSize > 5 MB, body > 6 MB limit) skips non-destructively with warning and zero writes
        const store3: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        store3.upsertRecord({
            etag: "old-chunked-ok",
            isDirectory: false,
            lastSyncTime: T1,
            localMtime: T1,
            path: "Docs/ChunkedGrew.bin",
            remoteMtime: T1,
            size: 16
        });
        const client3: Partial<WebDavClient> = {
            downloadFileChunked: async (): Promise<ArrayBuffer> =>
                chunkedOversizedBuf
        };
        const engine3: SyncEngine = new SyncEngine(
            vault,
            client3 as WebDavClient,
            store3,
            createSizeSettings({ maxFileSizeMB: 6 })
        );
        const res3: SyncResult = await engine3.executePlan(
            {
                actions: [
                    { depth: 2, isDirectory: false, path: "Docs/ChunkedGrew.bin", type: "download" }
                ],
                timestamp: T2,
                warnings: []
            },
            [],
            [
                {
                    etag: "new-chunked-grew",
                    href: "/Docs/ChunkedGrew.bin",
                    isDirectory: false,
                    mtime: T2,
                    path: "Docs/ChunkedGrew.bin",
                    size: 5 * ONE_MB + 1024
                }
            ]
        );
        expect(res3.errors).toEqual([]);
        expect(res3.downloaded).toBe(0);
        expect(writtenFiles.size).toBe(0);
        expect(store3.getRecord("Docs/ChunkedGrew.bin")).toBeUndefined();
        expect(res3.summary.warnings).toBe(1);
        expect(res3.events[0]).toEqual({
            isDirectory: false,
            kind: "warning",
            message: "Skipped file exceeding maximum file size limit.",
            path: "Docs/ChunkedGrew.bin",
            size: SIX_MB + 1
        });

        // 4. Direct executeUpload() and executeConflict() reject with SyncCancelledError when signal is already aborted even for oversized items
        const preAborted: AbortController = new AbortController();
        preAborted.abort();
        await expect(
            engine1.executeUpload(
                "Oversized.bin",
                new Map<string, LocalItem>([
                    [
                        "Oversized.bin",
                        {
                            ctime: T1,
                            isDirectory: false,
                            mtime: T2,
                            path: "Oversized.bin",
                            size: TWO_MB
                        }
                    ]
                ]),
                T2,
                1,
                1,
                undefined,
                undefined,
                preAborted.signal
            )
        ).rejects.toThrow("Synchronization cancelled.");
        await expect(
            engine1.executeConflict(
                { depth: 1, isDirectory: false, path: "Oversized.bin", type: "conflict" },
                new Map<string, LocalItem>([
                    [
                        "Oversized.bin",
                        {
                            ctime: T1,
                            isDirectory: false,
                            mtime: T2,
                            path: "Oversized.bin",
                            size: TWO_MB
                        }
                    ]
                ]),
                new Map<string, RemoteItem>([
                    [
                        "Oversized.bin",
                        {
                            etag: "e-big",
                            href: "/Oversized.bin",
                            isDirectory: false,
                            mtime: T2,
                            path: "Oversized.bin",
                            size: TWO_MB
                        }
                    ]
                ]),
                new Set<string>(),
                T2,
                1,
                1,
                undefined,
                undefined,
                undefined,
                preAborted.signal
            )
        ).rejects.toThrow("Synchronization cancelled.");
    });

    it("protects old parent dir and prunes oldPath tracking state on cross-directory TOCTOU rename skip in runTargetedSync()", async () => {
        const stateTextFiles: Map<string, string> = new Map<string, string>();
        const localFiles: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>();
        const localSizes: Map<string, number> = new Map<string, number>();
        const localDirs: Set<string> = new Set<string>(["NewDir"]);
        const remoteItems: Map<string, RemoteItem> = new Map<string, RemoteItem>([
            [
                "OldDir",
                {
                    etag: "dir-old-etag",
                    href: "/OldDir/",
                    isDirectory: true,
                    mtime: T1,
                    path: "OldDir",
                    size: 0
                }
            ],
            [
                "OldDir/File.bin",
                {
                    etag: "file-old-etag",
                    href: "/OldDir/File.bin",
                    isDirectory: false,
                    mtime: T1,
                    path: "OldDir/File.bin",
                    size: 24
                }
            ],
            [
                "NewDir",
                {
                    etag: "dir-new-etag",
                    href: "/NewDir/",
                    isDirectory: true,
                    mtime: T1,
                    path: "NewDir",
                    size: 0
                }
            ]
        ]);
        const oversizedBuf: ArrayBuffer = new Uint8Array(ONE_MB + 1).buffer;
        localFiles.set("NewDir/File.bin", oversizedBuf);
        localSizes.set("NewDir/File.bin", 24);

        const deleteItemSpy = vi.fn(
            async (p: string, isDir: boolean): Promise<void> => {
                if (isDir) {
                    const prefix: string = `${p}/`;
                    for (const key of remoteItems.keys()) {
                        if (key.startsWith(prefix)) {
                            throw new Error(
                                `ENOTEMPTY: Remote directory not empty: ${p}`
                            );
                        }
                    }
                }
                remoteItems.delete(p);
            }
        );
        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                stateTextFiles.has(p) || localFiles.has(p) || localDirs.has(p),
            mkdir: async (): Promise<void> => undefined,
            read: async (p: string): Promise<string> => stateTextFiles.get(p) ?? "{}",
            readBinary: async (p: string): Promise<ArrayBuffer> => {
                const buf: ArrayBuffer | undefined = localFiles.get(p);
                if (buf === undefined) {
                    throw new Error(`ENOENT: ${p}`);
                }
                return buf;
            },
            stat: async (p: string): Promise<Stat | null> => {
                if (localSizes.has(p)) {
                    return {
                        ctime: T1,
                        mtime: T2,
                        size: localSizes.get(p) ?? 0,
                        type: "file"
                    };
                }
                if (localDirs.has(p)) {
                    return { ctime: T1, mtime: T1, size: 0, type: "folder" };
                }
                return null;
            },
            write: async (p: string, data: string): Promise<void> => {
                stateTextFiles.set(p, data);
            }
        };
        const client: Partial<WebDavClient> = {
            createDirectory: async (): Promise<void> => undefined,
            deleteItem: deleteItemSpy,
            ensureRemoteBaseDir: async (): Promise<void> => undefined,
            getRemoteTarget: (): string => TARGET_URL,
            statRemote: async (p: string): Promise<RemoteItem | null> =>
                remoteItems.get(p) ?? null,
            uploadFile: async (): Promise<RemoteItem> => {
                throw new Error("uploadFile must not be called on TOCTOU skip");
            }
        };
        const vault: Vault = {
            adapter: adapter as DataAdapter,
            configDir: TEST_CONFIG_DIR
        } as Vault;
        const store: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        store.setRemoteTarget(TARGET_URL);
        store.upsertRecord({
            etag: "dir-old-etag",
            isDirectory: true,
            lastSyncTime: T1,
            localMtime: T1,
            path: "OldDir",
            remoteMtime: T1,
            size: 0
        });
        store.upsertRecord({
            etag: "file-old-etag",
            isDirectory: false,
            lastSyncTime: T1,
            localMtime: T1,
            path: "OldDir/File.bin",
            remoteMtime: T1,
            size: 24
        });
        store.upsertRecord({
            etag: "dir-new-etag",
            isDirectory: true,
            lastSyncTime: T1,
            localMtime: T1,
            path: "NewDir",
            remoteMtime: T1,
            size: 0
        });
        await store.save();

        const engine: SyncEngine = new SyncEngine(
            vault,
            client as WebDavClient,
            store,
            createSizeSettings({ maxFileSizeMB: 1 })
        );
        const res: SyncResult = await engine.runTargetedSync([
            {
                hasLocalModification: true,
                isDirectory: false,
                oldPath: "OldDir/File.bin",
                path: "NewDir/File.bin",
                timestamp: T2,
                type: "rename"
            },
            {
                isDirectory: true,
                path: "OldDir",
                timestamp: T2,
                type: "delete"
            }
        ]);

        expect(res.errors).toEqual([]);
        expect(deleteItemSpy).not.toHaveBeenCalled();
        expect(remoteItems.has("OldDir/File.bin")).toBe(true);
        expect(store.getRecord("OldDir/File.bin")).toBeUndefined();
        expect(store.getRecord("OldDir")?.etag).toBe("");
        expect(store.getRecord("NewDir")?.etag).toBe("");
        expect(res.summary.warnings).toBe(1);
        expect(res.events[0]).toEqual({
            isDirectory: false,
            kind: "warning",
            message: "Skipped file exceeding maximum file size limit.",
            path: "NewDir/File.bin",
            size: ONE_MB + 1
        });
    });

    it("preserves ETag pruning on legacy state upgrades (maxFileSizeMB === 0) and skips fresh single-side oversized uploads and downloads in runSync()", async () => {
        const stateTextFiles: Map<string, string> = new Map<string, string>();
        const localFiles: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>([
            ["Synced/Note.md", new TextEncoder().encode("ok").buffer],
            ["LocalBig/Film.mov", new Uint8Array(16).buffer]
        ]);
        const localSizes: Map<string, number> = new Map<string, number>([
            ["Synced/Note.md", 2],
            ["LocalBig/Film.mov", TWO_MB]
        ]);
        const localDirs: Set<string> = new Set<string>(["Synced", "LocalBig"]);

        stateTextFiles.set(
            TEST_STATE_PATH,
            JSON.stringify({
                records: {
                    Synced: {
                        etag: "dir-synced",
                        isDirectory: true,
                        lastSyncTime: T1,
                        localMtime: T1,
                        path: "Synced",
                        remoteMtime: T1,
                        size: 0
                    },
                    "Synced/Note.md": {
                        etag: "e-note",
                        isDirectory: false,
                        lastSyncTime: T1,
                        localMtime: T1,
                        path: "Synced/Note.md",
                        remoteMtime: T1,
                        size: 2
                    }
                },
                remoteTarget: TARGET_URL,
                syncsSinceFullWalk: 0,
                version: 1
            })
        );

        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                stateTextFiles.has(p) || localFiles.has(p) || localDirs.has(p),
            list: async (dir: string): Promise<ListedFiles> => {
                const prefix: string = dir === "" ? "" : `${dir}/`;
                const files: string[] = [];
                const folders: string[] = [];
                for (const fp of localFiles.keys()) {
                    if (fp.startsWith(prefix) && !fp.slice(prefix.length).includes("/")) {
                        files.push(fp);
                    }
                }
                for (const dp of localDirs) {
                    if (dp.startsWith(prefix) && !dp.slice(prefix.length).includes("/")) {
                        folders.push(dp);
                    }
                }
                return { files, folders };
            },
            mkdir: async (p: string): Promise<void> => {
                if (!p.startsWith(TEST_CONFIG_DIR)) {
                    localDirs.add(p);
                }
            },
            read: async (p: string): Promise<string> => stateTextFiles.get(p) ?? "{}",
            readBinary: async (p: string): Promise<ArrayBuffer> => {
                const buf: ArrayBuffer | undefined = localFiles.get(p);
                if (buf === undefined) {
                    throw new Error(`ENOENT: ${p}`);
                }
                return buf;
            },
            stat: async (p: string): Promise<Stat | null> => {
                if (localFiles.has(p)) {
                    return {
                        ctime: T1,
                        mtime: T1,
                        size: localSizes.get(p) ?? 0,
                        type: "file"
                    };
                }
                if (localDirs.has(p)) {
                    return { ctime: T1, mtime: T1, size: 0, type: "folder" };
                }
                return null;
            },
            write: async (p: string, data: string): Promise<void> => {
                stateTextFiles.set(p, data);
            },
            writeBinary: async (): Promise<void> => {
                throw new Error("writeBinary must not be called for skipped oversized remote file");
            }
        };

        const uploadSpy = vi.fn(async (): Promise<RemoteItem> => ({
            etag: "e-up",
            href: "/LocalBig/Film.mov",
            isDirectory: false,
            mtime: T1,
            path: "LocalBig/Film.mov",
            size: TWO_MB
        }));
        const downloadSpy = vi.fn(async (): Promise<DownloadedFile> => ({
            content: new Uint8Array(16).buffer,
            etag: "e-rem-big",
            mtime: T1
        }));
        const prunerSeen: boolean[] = [];
        let includeRemoteBig: boolean = false;
        const client: Partial<WebDavClient> = {
            createDirectory: async (): Promise<void> => undefined,
            downloadFileWithMetadata: downloadSpy,
            ensureRemoteBaseDir: async (): Promise<void> => undefined,
            getRemoteTarget: (): string => TARGET_URL,
            uploadFile: uploadSpy,
            walkRemote: async (options?: RemoteWalkOptions): Promise<RemoteItem[]> => {
                prunerSeen.push(options?.canPruneDirectory !== undefined);
                const syncedDir: RemoteItem = {
                    etag: "dir-synced",
                    href: "/Synced/",
                    isDirectory: true,
                    mtime: T1,
                    path: "Synced",
                    size: 0
                };
                const pruned: RemoteItem[] | null =
                    options?.canPruneDirectory?.(syncedDir) ?? null;
                const items: RemoteItem[] = [syncedDir];
                if (pruned !== null) {
                    items.push(...pruned);
                } else {
                    items.push({
                        etag: "e-note",
                        href: "/Synced/Note.md",
                        isDirectory: false,
                        mtime: T1,
                        path: "Synced/Note.md",
                        size: 2
                    });
                }
                if (includeRemoteBig) {
                    items.push(
                        {
                            etag: "dir-rem-big",
                            href: "/RemoteBig/",
                            isDirectory: true,
                            mtime: T1,
                            path: "RemoteBig",
                            size: 0
                        },
                        {
                            etag: "e-rem-big",
                            href: "/RemoteBig/Archive.zip",
                            isDirectory: false,
                            mtime: T1,
                            path: "RemoteBig/Archive.zip",
                            size: TWO_MB
                        }
                    );
                }
                return items;
            }
        };
        const vault: Vault = {
            adapter: adapter as DataAdapter,
            configDir: TEST_CONFIG_DIR
        } as Vault;

        // 1. Legacy state (no maxFileSizeMB field) + maxFileSizeMB = 0 keeps ETag pruning enabled (zero spurious full walks)
        const legacyStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const legacyEngine: SyncEngine = new SyncEngine(
            vault,
            client as WebDavClient,
            legacyStore,
            createSizeSettings({ maxFileSizeMB: 0 })
        );
        localFiles.delete("LocalBig/Film.mov");
        localSizes.delete("LocalBig/Film.mov");
        localDirs.delete("LocalBig");
        const legacyRes: SyncResult = await legacyEngine.runSync();
        expect(legacyRes.errors).toEqual([]);
        expect(prunerSeen[0]).toBe(true);

        // 2. Fresh local-only oversized upload & fresh remote-only oversized download both skip non-destructively in runSync()
        includeRemoteBig = true;
        localFiles.set("LocalBig/Film.mov", new Uint8Array(16).buffer);
        localSizes.set("LocalBig/Film.mov", TWO_MB);
        localDirs.add("LocalBig");
        uploadSpy.mockClear();
        downloadSpy.mockClear();
        const cappedStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const cappedEngine: SyncEngine = new SyncEngine(
            vault,
            client as WebDavClient,
            cappedStore,
            createSizeSettings({ maxFileSizeMB: 1 })
        );
        const cappedRes: SyncResult = await cappedEngine.runSync();
        expect(prunerSeen[1]).toBe(false);
        expect(cappedRes.errors).toEqual([]);
        expect(cappedRes.uploaded).toBe(0);
        expect(cappedRes.downloaded).toBe(0);
        expect(uploadSpy).not.toHaveBeenCalled();
        expect(downloadSpy).not.toHaveBeenCalled();
        expect(localDirs.has("RemoteBig")).toBe(false);
        expect(cappedRes.summary.warnings).toBe(2);
        expect(cappedRes.events).toContainEqual({
            isDirectory: false,
            kind: "warning",
            message: "Skipped file exceeding maximum file size limit.",
            path: "LocalBig/Film.mov",
            size: TWO_MB
        });
        expect(cappedRes.events).toContainEqual({
            isDirectory: false,
            kind: "warning",
            message: "Skipped file exceeding maximum file size limit.",
            path: "RemoteBig/Archive.zip",
            size: TWO_MB
        });
    });
});

describe("Wave 4 engine bug fixes, hardenings, and efficiency regressions", () => {
    const createWave4Settings = (
        overrides: Partial<VaultDavSettings> = {}
    ): VaultDavSettings => ({
        appPasswordSecret: "vaultdav-app-password",
        chunkSizeMB: 10,
        chunkingThresholdMB: 90,
        conflictStrategy: "keep_both",
        enableRealtimeSync: true,
        ignorePatterns: "",
        massDeleteFileThreshold: 50,
        massDeletePercentThreshold: 10,
        maxFileSizeMB: 0,
        pauseAutoSyncOnLowBattery: false,
        realtimeDebounceSeconds: 5,
        remoteBaseDir: "Vault",
        resumeSyncCooldownSeconds: 60,
        serverTarget: "nextcloud",
        startupSyncDelaySeconds: 5,
        syncConfigAppearance: false,
        syncConfigCoreSettings: false,
        syncConfigPluginList: false,
        syncDirection: "bidirectional",
        syncInterval: 0,
        syncLogRetentionDays: 30,
        syncOnReconnect: false,
        syncOnResume: false,
        syncOnStartup: false,
        syncOnlyOnWifi: false,
        url: "https://cloud.example.com",
        username: "alice",
        ...overrides
    });

    it("enforces custom ignore matchers for planned and generated conflict copy paths across executePlan() and runTargetedSync() (Bug 1)", async () => {
        const t1: number = 1_728_928_000_000;
        const t2: number = 1_728_928_060_000;
        const targetUrl: string =
            "https://cloud.example.com/remote.php/dav/files/alice/Vault";
        const encode = (s: string): ArrayBuffer => {
            const bytes: Uint8Array = new TextEncoder().encode(s);
            const buf: ArrayBuffer = new ArrayBuffer(bytes.byteLength);
            new Uint8Array(buf).set(bytes);
            return buf;
        };

        const localFiles: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>([
            ["Notes/doc.md", encode("local-edit")]
        ]);
        const textFiles: Map<string, string> = new Map<string, string>();
        const uploadedPaths: string[] = [];

        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                textFiles.has(p) || localFiles.has(p),
            list: async (): Promise<ListedFiles> => ({ files: [], folders: [] }),
            mkdir: async (): Promise<void> => undefined,
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "{}",
            readBinary: async (p: string): Promise<ArrayBuffer> =>
                localFiles.get(p) ?? new ArrayBuffer(0),
            stat: async (p: string): Promise<Stat | null> => {
                if (textFiles.has(p)) {
                    return {
                        ctime: t1,
                        mtime: t1,
                        size: (textFiles.get(p) ?? "").length,
                        type: "file"
                    };
                }
                const buf: ArrayBuffer | undefined = localFiles.get(p);
                return buf !== undefined
                    ? { ctime: t2, mtime: t2, size: buf.byteLength, type: "file" }
                    : null;
            },
            write: async (p: string, data: string): Promise<void> => {
                textFiles.set(p, data);
            },
            writeBinary: async (p: string, data: ArrayBuffer): Promise<void> => {
                localFiles.set(p, data);
            }
        };

        const client: Partial<WebDavClient> = {
            createDirectory: async (): Promise<void> => undefined,
            downloadFileWithMetadata: async (): Promise<DownloadedFile> => ({
                content: encode("remote-edit"),
                etag: "etag-rem-v2",
                mtime: t2
            }),
            ensureRemoteBaseDir: async (): Promise<void> => undefined,
            getRemoteTarget: (): string => targetUrl,
            statRemote: async (p: string): Promise<RemoteItem | null> =>
                p === "Notes/doc.md"
                    ? makeRemote("Notes/doc.md", t2, 11, "etag-rem-v2")
                    : null,
            uploadFile: async (
                p: string,
                content: ArrayBuffer,
                mtime: number
            ): Promise<RemoteItem> => {
                uploadedPaths.push(p);
                return makeRemote(p, mtime, content.byteLength, `etag-up-${p}`);
            }
        };

        // 1. Planned conflictCopyPath in custom-ignored folder is rejected in favor of non-ignored conflict path
        const dirIgnoreMatchers: ReadonlyArray<CompiledIgnoreRule> =
            util.compileIgnorePatterns(["Ignored/**"]);
        const store1: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const engine1: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            client as WebDavClient,
            store1,
            createWave4Settings({ ignorePatterns: "Ignored/**" })
        );
        const customPlan: SyncPlan = {
            actions: [
                {
                    conflictCopyPath: "Ignored/doc.conflict-20241014-174740.md",
                    depth: 2,
                    isDirectory: false,
                    path: "Notes/doc.md",
                    type: "conflict"
                }
            ],
            timestamp: t2,
            warnings: []
        };
        const res1: SyncResult = await engine1.executePlan(
            customPlan,
            [makeLocal("Notes/doc.md", t2, 10)],
            [makeRemote("Notes/doc.md", t2, 11, "etag-rem-v2")],
            [],
            undefined,
            dirIgnoreMatchers
        );
        expect(res1.errors).toEqual([]);
        expect(uploadedPaths.some((p: string) => p.startsWith("Ignored/"))).toBe(false);
        expect(
            uploadedPaths.some((p: string) => p.startsWith("Notes/doc.conflict-"))
        ).toBe(true);

        // 2. Targeted sync when *.conflict-* is ignored writes conflict copy locally, skips remote upload & state, and records warning
        uploadedPaths.length = 0;
        localFiles.clear();
        localFiles.set("Notes/doc.md", encode("local-targeted"));
        const store2: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        store2.setRemoteTarget(targetUrl);
        store2.upsertRecord(makeState("Notes/doc.md", t1, t1, 5, "etag-old"));
        await store2.save();
        const engine2: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            client as WebDavClient,
            store2,
            createWave4Settings({ ignorePatterns: "*.conflict-*" })
        );
        const res2: SyncResult = await engine2.runTargetedSync([
            {
                isDirectory: false,
                path: "Notes/doc.md",
                timestamp: t2,
                type: "modify"
            }
        ]);
        expect(res2.errors).toEqual([]);
        expect(res2.conflictsResolved).toBe(1);
        expect(res2.summary.bytesUploaded).toBe(0);
        expect(uploadedPaths).toEqual([]);
        const conflictLocalPath: string | undefined = Array.from(
            localFiles.keys()
        ).find((p: string) => p.includes(".conflict-"));
        expect(conflictLocalPath).toBeDefined();
        expect(store2.getRecord(conflictLocalPath ?? "")).toBeUndefined();
        expect(res2.summary.warnings).toBeGreaterThanOrEqual(1);
        expect(
            res2.events.some(
                (evt: SyncLogEvent) =>
                    evt.kind === "warning" && evt.path === conflictLocalPath
            )
        ).toBe(true);
    });

    it("remaps child renames and deletes across Phases 1-4 after Phase 1 atomic directory MOVE (Bug 2)", async () => {
        const t0: number = 1_728_928_000_000;
        const t1: number = 1_728_928_060_000;
        const targetUrl: string =
            "https://cloud.example.com/remote.php/dav/files/alice/Vault";
        const buf: ArrayBuffer = new TextEncoder().encode("body").buffer;
        const localFiles: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>([
            ["NewDir/renamed.md", buf],
            ["Other/moved-out.md", buf]
        ]);
        const localDirs: Set<string> = new Set<string>([
            "NewDir",
            "NewDir/SubRenamed",
            "Other"
        ]);
        const textFiles: Map<string, string> = new Map<string, string>([
            [
                TEST_STATE_PATH,
                JSON.stringify({
                    records: {
                        OldDir: makeState("OldDir", t0, t0, 0, "e-dir", true),
                        "OldDir/EmptySub": makeState("OldDir/EmptySub", t0, t0, 0, "e-es", true),
                        "OldDir/Sub": makeState("OldDir/Sub", t0, t0, 0, "e-sub", true),
                        "OldDir/a.md": makeState("OldDir/a.md", t0, t0, 4, "e-a"),
                        "OldDir/b.md": makeState("OldDir/b.md", t0, t0, 4, "e-b"),
                        "OldDir/deleted.md": makeState("OldDir/deleted.md", t0, t0, 4, "e-del")
                    },
                    remoteTarget: targetUrl,
                    version: 1
                })
            ]
        ]);

        const remoteItems: Map<string, RemoteItem> = new Map<string, RemoteItem>([
            ["OldDir", makeRemote("OldDir", t0, 0, "e-dir", true)],
            ["OldDir/EmptySub", makeRemote("OldDir/EmptySub", t0, 0, "e-es", true)],
            ["OldDir/Sub", makeRemote("OldDir/Sub", t0, 0, "e-sub", true)],
            ["OldDir/a.md", makeRemote("OldDir/a.md", t0, 4, "e-a")],
            ["OldDir/b.md", makeRemote("OldDir/b.md", t0, 4, "e-b")],
            ["OldDir/deleted.md", makeRemote("OldDir/deleted.md", t0, 4, "e-del")]
        ]);
        const moveLog: string[] = [];
        const deleteLog: string[] = [];

        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                textFiles.has(p) || localFiles.has(p) || localDirs.has(p),
            mkdir: async (): Promise<void> => undefined,
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "{}",
            readBinary: async (p: string): Promise<ArrayBuffer> =>
                localFiles.get(p) ?? new ArrayBuffer(0),
            stat: async (p: string): Promise<Stat | null> => {
                if (textFiles.has(p)) {
                    return {
                        ctime: t0,
                        mtime: t0,
                        size: (textFiles.get(p) ?? "").length,
                        type: "file"
                    };
                }
                if (localDirs.has(p)) {
                    return { ctime: t0, mtime: t0, size: 0, type: "folder" };
                }
                const f: ArrayBuffer | undefined = localFiles.get(p);
                return f !== undefined
                    ? { ctime: t0, mtime: t0, size: f.byteLength, type: "file" }
                    : null;
            },
            write: async (p: string, data: string): Promise<void> => {
                textFiles.set(p, data);
            }
        };

        const client: Partial<WebDavClient> = {
            createDirectory: async (p: string): Promise<void> => {
                remoteItems.set(p, makeRemote(p, t1, 0, `e-${p}`, true));
            },
            deleteItem: async (p: string): Promise<void> => {
                deleteLog.push(p);
                remoteItems.delete(p);
            },
            ensureRemoteBaseDir: async (): Promise<void> => undefined,
            getRemoteTarget: (): string => targetUrl,
            moveItem: async (
                src: string,
                dest: string,
                isDir: boolean
            ): Promise<boolean> => {
                moveLog.push(`${src}->${dest}`);
                const existing: RemoteItem | undefined = remoteItems.get(src);
                if (existing === undefined) {
                    return false;
                }
                remoteItems.delete(src);
                remoteItems.set(dest, { ...existing, path: dest });
                if (isDir) {
                    const prefix: string = `${src}/`;
                    const children: Array<[string, RemoteItem]> = Array.from(
                        remoteItems.entries()
                    ).filter(([k]: [string, RemoteItem]) => k.startsWith(prefix));
                    for (const [k, item] of children) {
                        remoteItems.delete(k);
                        const nextPath: string = `${dest}/${k.slice(prefix.length)}`;
                        remoteItems.set(nextPath, { ...item, path: nextPath });
                    }
                }
                return true;
            },
            statRemote: async (p: string): Promise<RemoteItem | null> =>
                remoteItems.get(p) ?? null
        };

        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            client as WebDavClient,
            stateStore,
            createWave4Settings()
        );

        const res: SyncResult = await engine.runTargetedSync([
            { isDirectory: true, oldPath: "OldDir", path: "NewDir", timestamp: t1, type: "rename" },
            { isDirectory: true, oldPath: "OldDir/Sub", path: "NewDir/SubRenamed", timestamp: t1, type: "rename" },
            { isDirectory: false, oldPath: "OldDir/a.md", path: "NewDir/renamed.md", timestamp: t1, type: "rename" },
            { isDirectory: false, oldPath: "OldDir/b.md", path: "Other/moved-out.md", timestamp: t1, type: "rename" },
            { isDirectory: false, path: "OldDir/deleted.md", timestamp: t1, type: "delete" },
            { isDirectory: true, path: "OldDir/EmptySub", timestamp: t1, type: "delete" }
        ]);

        expect(res.errors).toEqual([]);
        expect(moveLog).toEqual([
            "OldDir->NewDir",
            "NewDir/Sub->NewDir/SubRenamed",
            "NewDir/a.md->NewDir/renamed.md",
            "NewDir/b.md->Other/moved-out.md"
        ]);
        expect(deleteLog).toEqual(["NewDir/deleted.md", "NewDir/EmptySub"]);
        expect(remoteItems.has("NewDir/deleted.md")).toBe(false);
        expect(remoteItems.has("NewDir/EmptySub")).toBe(false);
        expect(remoteItems.has("NewDir/a.md")).toBe(false);
        expect(remoteItems.has("NewDir/b.md")).toBe(false);
        expect(remoteItems.has("NewDir/renamed.md")).toBe(true);
        expect(remoteItems.has("Other/moved-out.md")).toBe(true);
        expect(remoteItems.has("NewDir/SubRenamed")).toBe(true);
        expect(stateStore.getRecord("NewDir/deleted.md")).toBeUndefined();
        expect(stateStore.getRecord("NewDir/EmptySub")).toBeUndefined();
    });

    it("cleans up colliding orphans on modified case-only file rename and fallback case-only directory rename without local exists or state loss (Bug 3)", async () => {
        const t0: number = 1_728_928_000_000;
        const t1: number = 1_728_928_060_000;
        const targetUrl: string =
            "https://cloud.example.com/remote.php/dav/files/alice/Vault";
        const newBuf: ArrayBuffer = new TextEncoder().encode("updated").buffer;
        const textFiles: Map<string, string> = new Map<string, string>([
            [
                TEST_STATE_PATH,
                JSON.stringify({
                    records: {
                        "note.md": makeState("note.md", t0, t0, 4, "etag-note-1"),
                        "remote-mod.md": makeState("remote-mod.md", t0, t0, 4, "etag-rm-1"),
                        notes: makeState("notes", t0, t0, 0, "etag-dir-1", true)
                    },
                    remoteTarget: targetUrl,
                    version: 1
                })
            ]
        ]);
        const remoteItems: Map<string, RemoteItem> = new Map<string, RemoteItem>([
            ["note.md", makeRemote("note.md", t0, 4, "etag-note-1")],
            ["remote-mod.md", makeRemote("remote-mod.md", t1, 9, "etag-rm-2")],
            ["notes", makeRemote("notes", t0, 0, "etag-dir-1", true)]
        ]);
        const deletedCalls: Array<{
            expectedEtag?: string;
            isDir: boolean;
            path: string;
        }> = [];

        // Simulate case-insensitive local OS (macOS/Windows): exists("note.md") and exists("notes") return TRUE!
        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> => {
                const lower: string = p.toLowerCase();
                return (
                    textFiles.has(p) ||
                    lower === "note.md" ||
                    lower === "remote-mod.md" ||
                    lower === "notes"
                );
            },
            mkdir: async (): Promise<void> => undefined,
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "{}",
            readBinary: async (): Promise<ArrayBuffer> => newBuf,
            stat: async (p: string): Promise<Stat | null> => {
                if (textFiles.has(p)) {
                    return {
                        ctime: t0,
                        mtime: t0,
                        size: (textFiles.get(p) ?? "").length,
                        type: "file"
                    };
                }
                const lower: string = p.toLowerCase();
                if (lower === "notes") {
                    return { ctime: t0, mtime: t0, size: 0, type: "folder" };
                }
                if (lower === "note.md" || lower === "remote-mod.md") {
                    return {
                        ctime: t1,
                        mtime: t1,
                        size: newBuf.byteLength,
                        type: "file"
                    };
                }
                return null;
            },
            write: async (p: string, data: string): Promise<void> => {
                textFiles.set(p, data);
            },
            writeBinary: async (): Promise<void> => undefined
        };

        const client: Partial<WebDavClient> = {
            createDirectory: async (p: string): Promise<void> => {
                remoteItems.set(p, makeRemote(p, t1, 0, `etag-dir-${p}`, true));
            },
            deleteItem: async (
                p: string,
                isDir: boolean,
                _signal?: AbortSignal,
                expectedEtag?: string
            ): Promise<void> => {
                deletedCalls.push({ expectedEtag, isDir, path: p });
                remoteItems.delete(p);
            },
            downloadFileWithMetadata: async () => ({
                content: new TextEncoder().encode("remote-v2").buffer,
                etag: "etag-rm-2",
                mtime: t1
            }),
            ensureRemoteBaseDir: async (): Promise<void> => undefined,
            getRemoteTarget: (): string => targetUrl,
            moveItem: async (): Promise<boolean> => false,
            statRemote: async (p: string): Promise<RemoteItem | null> =>
                remoteItems.get(p) ?? null,
            uploadFile: async (
                p: string,
                content: ArrayBuffer,
                mtime: number
            ): Promise<RemoteItem> => {
                const item: RemoteItem = makeRemote(
                    p,
                    mtime,
                    content.byteLength,
                    `etag-up-${p}`
                );
                remoteItems.set(p, item);
                return item;
            }
        };

        const store: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            client as WebDavClient,
            store,
            createWave4Settings()
        );

        const res: SyncResult = await engine.runTargetedSync([
            { isDirectory: true, oldPath: "notes", path: "Notes", timestamp: t1, type: "rename" },
            {
                hasLocalModification: true,
                isDirectory: false,
                oldPath: "note.md",
                path: "Note.md",
                timestamp: t1,
                type: "rename"
            },
            {
                hasLocalModification: true,
                isDirectory: false,
                oldPath: "remote-mod.md",
                path: "Remote-Mod.md",
                timestamp: t1,
                type: "rename"
            }
        ]);

        expect(res.errors).toEqual([]);
        expect(deletedCalls).toContainEqual({
            expectedEtag: "etag-note-1",
            isDir: false,
            path: "note.md"
        });
        expect(deletedCalls).toContainEqual({
            expectedEtag: undefined,
            isDir: true,
            path: "notes"
        });
        // Remotely modified case-only source is resolved via conflict (zero data loss) and cleaned up with If-Match
        expect(res.conflictsResolved).toBe(1);
        expect(
            Array.from(remoteItems.keys()).some((key: string) =>
                key.includes(".conflict-")
            )
        ).toBe(true);
        expect(deletedCalls).toContainEqual({
            expectedEtag: "etag-rm-2",
            isDir: false,
            path: "remote-mod.md"
        });
        expect(remoteItems.has("Remote-Mod.md")).toBe(true);
        expect(remoteItems.has("remote-mod.md")).toBe(false);
        expect(remoteItems.has("Note.md")).toBe(true);
        expect(remoteItems.has("note.md")).toBe(false);
        expect(remoteItems.has("Notes")).toBe(true);
        expect(remoteItems.has("notes")).toBe(false);
        expect(store.getRecord("Note.md")?.etag).toBe("etag-up-Note.md");
        expect(store.getRecord("Notes")?.isDirectory).toBe(true);
    });

    it("heals noop state type drift and empty file ETags (Bug 4) and validates createLocalDirectory fsPath strictly (Bug 5)", async () => {
        const t1: number = 1_728_928_000_000;
        const createdDirs: string[] = [];
        const textFiles: Map<string, string> = new Map<string, string>();
        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> => textFiles.has(p),
            mkdir: async (p: string): Promise<void> => {
                createdDirs.push(p);
            },
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "{}",
            stat: async (): Promise<Stat | null> => null,
            write: async (p: string, data: string): Promise<void> => {
                textFiles.set(p, data);
            }
        };
        const store: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        store.upsertRecord(makeState("EmptyEtag.md", t1, t1, 10, ""));
        store.upsertRecord(makeState("TypeHealed", t1, t1, 10, "old-file-etag", false));

        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            {} as WebDavClient,
            store,
            createWave4Settings()
        );

        const plan: SyncPlan = {
            actions: [
                { depth: 1, isDirectory: false, path: "EmptyEtag.md", type: "noop" },
                { depth: 1, isDirectory: true, path: "TypeHealed", type: "noop" }
            ],
            timestamp: t1,
            warnings: []
        };
        const res: SyncResult = await engine.executePlan(
            plan,
            [makeLocal("EmptyEtag.md", t1, 10), makeLocal("TypeHealed", t1, 0, true)],
            [
                makeRemote("EmptyEtag.md", t1, 10, "etag-healed"),
                makeRemote("TypeHealed", t1, 0, "etag-dir", true)
            ]
        );
        expect(res.errors).toEqual([]);
        expect(store.getRecord("EmptyEtag.md")?.etag).toBe("etag-healed");
        expect(store.getRecord("TypeHealed")?.isDirectory).toBe(true);

        // Bug 5: malformed fsPath variants fall back to normalizedPath; valid NFD fsPath is preserved
        createdDirs.length = 0;
        await engine.createLocalDirectory("Notes/Sub", " /Notes//Sub/ ");
        expect(createdDirs).toEqual(["Notes", "Notes/Sub"]);
        createdDirs.length = 0;
        await engine.createLocalDirectory("Café/Sub", "Cafe\u0301/Sub");
        expect(createdDirs).toEqual(["Cafe\u0301", "Cafe\u0301/Sub"]);
    });

    it("uses preReadStat.mtime across conflict modes (Bug 6) and aborts keep_both after conflict copy upload before overwriting main file (Bug 7)", async () => {
        const tStale: number = 1_728_928_000_000;
        const tFresh: number = 1_728_928_120_000;
        const tRemote: number = 1_728_928_060_000;
        const encode = (s: string): ArrayBuffer => {
            const bytes: Uint8Array = new TextEncoder().encode(s);
            const buf: ArrayBuffer = new ArrayBuffer(bytes.byteLength);
            new Uint8Array(buf).set(bytes);
            return buf;
        };

        const writtenPaths: string[] = [];
        const uploadedMtimes: number[] = [];
        let localBody: ArrayBuffer = encode("same-content");
        let remoteBody: ArrayBuffer = encode("same-content");
        const abortCtrl: AbortController = new AbortController();
        let abortOnUpload: boolean = false;

        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> => p === "Doc.md",
            mkdir: async (): Promise<void> => undefined,
            readBinary: async (): Promise<ArrayBuffer> => localBody,
            stat: async (): Promise<Stat | null> => ({
                ctime: tStale,
                mtime: tFresh,
                size: localBody.byteLength,
                type: "file"
            }),
            write: async (): Promise<void> => undefined,
            writeBinary: async (p: string): Promise<void> => {
                writtenPaths.push(p);
            }
        };
        const client: Partial<WebDavClient> = {
            downloadFileWithMetadata: async (): Promise<DownloadedFile> => ({
                content: remoteBody,
                etag: "etag-rem",
                mtime: tRemote
            }),
            uploadFile: async (
                p: string,
                content: ArrayBuffer,
                mtime: number
            ): Promise<RemoteItem> => {
                uploadedMtimes.push(mtime);
                if (abortOnUpload) {
                    abortCtrl.abort();
                }
                return makeRemote(p, mtime, content.byteLength, "etag-up");
            }
        };

        // 1. Identical conflict uses preReadStat.mtime (tFresh), not stale local.mtime (tStale)
        const storeIdentical: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const engineIdentical: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            client as WebDavClient,
            storeIdentical,
            createWave4Settings()
        );
        await engineIdentical.executeConflict(
            { depth: 1, isDirectory: false, path: "Doc.md", type: "conflict" },
            new Map([["Doc.md", makeLocal("Doc.md", tStale, localBody.byteLength)]]),
            new Map([["Doc.md", makeRemote("Doc.md", tRemote, remoteBody.byteLength, "etag-rem")]]),
            new Set(["Doc.md"]),
            tFresh
        );
        expect(storeIdentical.getRecord("Doc.md")?.localMtime).toBe(tFresh);

        // 2. Interactive conflict passes preReadStat.mtime to modal and saves it on keep_local
        localBody = encode("local-v2");
        remoteBody = encode("remote-v2");
        let seenModalLocalMtime: number = 0;
        const storeInteractive: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const engineInteractive: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            client as WebDavClient,
            storeInteractive,
            createWave4Settings({ conflictStrategy: "interactive" }),
            null,
            null,
            null,
            async (ctx: ConflictModalContext): Promise<ConflictResolutionDecision> => {
                seenModalLocalMtime = ctx.localMtime;
                return { choice: "keep_local" };
            }
        );
        await engineInteractive.executeConflict(
            { depth: 1, isDirectory: false, path: "Doc.md", type: "conflict" },
            new Map([["Doc.md", makeLocal("Doc.md", tStale, localBody.byteLength)]]),
            new Map([["Doc.md", makeRemote("Doc.md", tRemote, remoteBody.byteLength, "etag-rem")]]),
            new Set(["Doc.md"]),
            tFresh
        );
        expect(seenModalLocalMtime).toBe(tFresh);
        expect(storeInteractive.getRecord("Doc.md")?.localMtime).toBe(tFresh);

        // 3. keep_both uses preReadStat.mtime and aborts post-upload BEFORE overwriting main local file
        writtenPaths.length = 0;
        uploadedMtimes.length = 0;
        abortOnUpload = true;
        const storeKeepBoth: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const engineKeepBoth: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            client as WebDavClient,
            storeKeepBoth,
            createWave4Settings({ conflictStrategy: "keep_both" })
        );
        await expect(
            engineKeepBoth.executeConflict(
                { depth: 1, isDirectory: false, path: "Doc.md", type: "conflict" },
                new Map([["Doc.md", makeLocal("Doc.md", tStale, localBody.byteLength)]]),
                new Map([["Doc.md", makeRemote("Doc.md", tRemote, remoteBody.byteLength, "etag-rem")]]),
                new Set(["Doc.md"]),
                tFresh,
                1,
                1,
                undefined,
                undefined,
                undefined,
                abortCtrl.signal
            )
        ).rejects.toThrow(SyncCancelledError);
        expect(uploadedMtimes).toEqual([tFresh]);
        expect(writtenPaths).toHaveLength(1);
        expect(writtenPaths[0]).toContain(".conflict-");
        expect(writtenPaths).not.toContain("Doc.md");
        expect(storeKeepBoth.getRecord(writtenPaths[0] ?? "")?.etag).toBe("etag-up");
    });

    it("flushes tainted directory ETags before checkpoints and guards OversizedFileSkipError checkpoint save failures (Bug 8)", async () => {
        const t1: number = 1_728_928_000_000;
        const savedSnapshots: string[] = [];
        let failFirstCheckpointWrite: boolean = true;
        const smallBuf: ArrayBuffer = new Uint8Array(8).buffer;
        const hugeBuf: ArrayBuffer = new ArrayBuffer(1);
        Object.defineProperty(hugeBuf, "byteLength", { value: 2 * 1024 * 1024 });

        const adapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => false,
            mkdir: async (): Promise<void> => undefined,
            read: async (): Promise<string> => "{}",
            readBinary: async (p: string): Promise<ArrayBuffer> =>
                p.endsWith("24.md") ? hugeBuf : smallBuf,
            stat: async (): Promise<Stat | null> => ({
                ctime: t1,
                mtime: t1,
                size: 8,
                type: "file"
            }),
            write: async (_p: string, data: string): Promise<void> => {
                if (failFirstCheckpointWrite) {
                    failFirstCheckpointWrite = false;
                    throw new Error("Transient EBUSY on checkpoint");
                }
                savedSnapshots.push(data);
            }
        };
        const client: Partial<WebDavClient> = {
            uploadFile: async (
                p: string,
                content: ArrayBuffer,
                mtime: number
            ): Promise<RemoteItem> =>
                makeRemote(p, mtime, content.byteLength, `etag-${p}`)
        };
        const store: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        store.upsertRecord(makeState("Folder", t1, t1, 0, "stale-dir-etag", true));

        const localItems: LocalItem[] = [];
        const actions: SyncAction[] = [];
        for (let i: number = 0; i < 27; i += 1) {
            const p: string = `Folder/f-${i}.md`;
            localItems.push(makeLocal(p, t1, 8));
            actions.push({ depth: 2, isDirectory: false, path: p, type: "upload" });
        }

        const warnSpy = vi.spyOn(log, "warn").mockImplementation(() => undefined);
        try {
            const engine: SyncEngine = new SyncEngine(
                { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
                client as WebDavClient,
                store,
                createWave4Settings({ maxFileSizeMB: 1 })
            );
            const res: SyncResult = await engine.executePlan(
                { actions, timestamp: t1, warnings: [] },
                localItems,
                []
            );
            expect(res.errors).toEqual([]);
            expect(res.uploaded).toBe(26);
            expect(res.summary.warnings).toBe(1);
            expect(savedSnapshots.length).toBeGreaterThanOrEqual(1);
            const persisted = JSON.parse(savedSnapshots[0] ?? "{}") as {
                records?: Record<string, SyncStateRecord>;
            };
            expect(persisted.records?.Folder?.etag).toBe("");
        } finally {
            warnSpy.mockRestore();
        }
    });

    it("protects parent directories on recordTargetedError and remote-modified delete resurrection (Bug 9)", async () => {
        const t0: number = 1_728_928_000_000;
        const t1: number = 1_728_928_060_000;
        const targetUrl: string =
            "https://cloud.example.com/remote.php/dav/files/alice/Vault";
        const deletedRemoteDirs: string[] = [];
        const textFiles: Map<string, string> = new Map<string, string>([
            [
                TEST_STATE_PATH,
                JSON.stringify({
                    records: {
                        ErrDir: makeState("ErrDir", t0, t0, 0, "e-ed", true),
                        "ErrDir/fail.md": makeState("ErrDir/fail.md", t0, t0, 4, "e-f"),
                        ResDir: makeState("ResDir", t0, t0, 0, "e-rd", true),
                        "ResDir/mod.md": makeState("ResDir/mod.md", t0, t0, 4, "e-m1")
                    },
                    remoteTarget: targetUrl,
                    version: 1
                })
            ]
        ]);
        const writtenLocal: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>();

        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                textFiles.has(p) || writtenLocal.has(p),
            mkdir: async (): Promise<void> => undefined,
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "{}",
            stat: async (p: string): Promise<Stat | null> => {
                if (textFiles.has(p)) {
                    return {
                        ctime: t0,
                        mtime: t0,
                        size: (textFiles.get(p) ?? "").length,
                        type: "file"
                    };
                }
                const buf: ArrayBuffer | undefined = writtenLocal.get(p);
                return buf !== undefined
                    ? { ctime: t1, mtime: t1, size: buf.byteLength, type: "file" }
                    : null;
            },
            write: async (p: string, data: string): Promise<void> => {
                textFiles.set(p, data);
            },
            writeBinary: async (p: string, data: ArrayBuffer): Promise<void> => {
                writtenLocal.set(p, data);
            }
        };
        const client: Partial<WebDavClient> = {
            deleteItem: async (p: string, isDir: boolean): Promise<void> => {
                if (isDir) {
                    deletedRemoteDirs.push(p);
                    return;
                }
                if (p === "ErrDir/fail.md") {
                    throw new Error("HTTP 503");
                }
            },
            downloadFileWithMetadata: async (): Promise<DownloadedFile> => ({
                content: new TextEncoder().encode("resurrected").buffer,
                etag: "e-m2",
                mtime: t1
            }),
            ensureRemoteBaseDir: async (): Promise<void> => undefined,
            getRemoteTarget: (): string => targetUrl,
            statRemote: async (p: string): Promise<RemoteItem | null> => {
                if (p === "ErrDir" || p === "ResDir") {
                    return makeRemote(p, t0, 0, `e-${p}`, true);
                }
                if (p === "ErrDir/fail.md") {
                    return makeRemote(p, t0, 4, "e-f");
                }
                if (p === "ResDir/mod.md") {
                    return makeRemote(p, t1, 11, "e-m2");
                }
                return null;
            }
        };

        const errorSpy = vi.spyOn(log, "error").mockImplementation(() => undefined);
        try {
            const store: SyncStateStore = new SyncStateStore(
                adapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const engine: SyncEngine = new SyncEngine(
                { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
                client as WebDavClient,
                store,
                createWave4Settings()
            );
            const res: SyncResult = await engine.runTargetedSync([
                { isDirectory: false, path: "ErrDir/fail.md", timestamp: t1, type: "delete" },
                { isDirectory: true, path: "ErrDir", timestamp: t1, type: "delete" },
                { isDirectory: false, path: "ResDir/mod.md", timestamp: t1, type: "delete" },
                { isDirectory: true, path: "ResDir", timestamp: t1, type: "delete" }
            ]);
            expect(res.errors).toHaveLength(1);
            expect(res.downloaded).toBe(1);
            expect(deletedRemoteDirs).toEqual([]);
            expect(store.getRecord("ErrDir")?.etag).toBe("");
            expect(store.getRecord("ResDir")?.etag).toBe("");
        } finally {
            errorSpy.mockRestore();
        }
    });

    it("enforces Wave 4 hardenings: sibling walk abort, walkLocal ENOENT/type guards, bounded warnings, Phase 1 ancestor-vacate order, null state records, and NFD targeted sync", async () => {
        const t1: number = 1_728_928_000_000;
        const targetUrl: string =
            "https://cloud.example.com/remote.php/dav/files/alice/Vault";

        // 1. Sibling walk AbortController in runSync(): fatal walkRemote error aborts walkLocal signal and preserves original error
        {
            let localSignalAborted: boolean = false;
            const adapter: Partial<DataAdapter> = {
                exists: async (): Promise<boolean> => false,
                list: async (): Promise<ListedFiles> => ({ files: [], folders: ["Slow"] }),
                stat: async (): Promise<Stat | null> => ({
                    ctime: t1,
                    mtime: t1,
                    size: 0,
                    type: "folder"
                })
            };
            const store: SyncStateStore = new SyncStateStore(
                adapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const engine: SyncEngine = new SyncEngine(
                { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
                {
                    ensureRemoteBaseDir: async (): Promise<void> => undefined,
                    getRemoteTarget: (): string => targetUrl,
                    walkRemote: async (): Promise<RemoteItem[]> => {
                        throw new Error("HTTP 500 Remote Boom");
                    }
                } as unknown as WebDavClient,
                store,
                createWave4Settings()
            );
            vi.spyOn(engine, "walkLocal").mockImplementation(
                async (_warnings, sig): Promise<LocalItem[]> => {
                    await new Promise<void>((resolve) => window.setTimeout(resolve, 15));
                    localSignalAborted = sig?.aborted === true;
                    util.throwIfAborted(sig);
                    return [];
                }
            );
            await expect(engine.runSync()).rejects.toThrow("HTTP 500 Remote Boom");
            expect(localSignalAborted).toBe(true);
        }

        // 2. walkLocal() skips type-contradicting stats and vanished non-root ENOENT folders without swallowing EACCES
        {
            const warnSpy = vi.spyOn(log, "warn").mockImplementation(() => undefined);
            try {
                const adapter: Partial<DataAdapter> = {
                    list: async (dir: string): Promise<ListedFiles> => {
                        if (dir === "") {
                            return {
                                files: ["FileBecameDir.md", "Good.md"],
                                folders: ["DirBecameFile", "VanishedDir"]
                            };
                        }
                        if (dir === "VanishedDir") {
                            const err: Error & { code?: string } = new Error(
                                "ENOENT: no such file or directory"
                            );
                            err.code = "ENOENT";
                            throw err;
                        }
                        return { files: [], folders: [] };
                    },
                    stat: async (p: string): Promise<Stat | null> => {
                        if (p === "DirBecameFile") {
                            return { ctime: t1, mtime: t1, size: 12, type: "file" };
                        }
                        if (p === "FileBecameDir.md") {
                            return { ctime: t1, mtime: t1, size: 0, type: "folder" };
                        }
                        if (p === "VanishedDir") {
                            return { ctime: t1, mtime: t1, size: 0, type: "folder" };
                        }
                        return { ctime: t1, mtime: t1, size: 5, type: "file" };
                    }
                };
                const engine: SyncEngine = new SyncEngine(
                    { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
                    {} as WebDavClient,
                    new SyncStateStore(adapter as DataAdapter, TEST_STATE_PATH, TEST_CONFIG_DIR),
                    createWave4Settings()
                );
                const items: LocalItem[] = await engine.walkLocal();
                expect(items.map((item: LocalItem) => item.path)).toEqual(["Good.md"]);
            } finally {
                warnSpy.mockRestore();
            }
        }

        // 3. Bounded case-mismatch warnings in buildSyncPlan() (120 mismatches -> 100 + 1 summary) and malformed null state record guard
        {
            const warnSpy = vi.spyOn(log, "warn").mockImplementation(() => undefined);
            try {
                const localItems: LocalItem[] = [];
                const remoteItems: RemoteItem[] = [];
                for (let i: number = 0; i < 120; i += 1) {
                    localItems.push(makeLocal(`CaseFile${i}.md`, t1, 5));
                    remoteItems.push(makeRemote(`casefile${i}.md`, t1, 5, `e-${i}`));
                }
                const malformedState: Record<string, SyncStateRecord> = {
                    "Broken.md": null as unknown as SyncStateRecord
                };
                const plan: SyncPlan = buildSyncPlan(
                    localItems,
                    remoteItems,
                    malformedState,
                    t1,
                    TEST_CONFIG_DIR
                );
                expect(plan.warnings).toHaveLength(util.MAX_SKIPPED_PATH_WARNINGS + 1);
                expect(plan.warnings[util.MAX_SKIPPED_PATH_WARNINGS]?.message).toContain(
                    "20 additional"
                );
            } finally {
                warnSpy.mockRestore();
            }
        }

        // 4. Phase 1 ancestor-vacate dependency edge (A -> X/Y/B runs BEFORE create A/NewSub) + NFD fsPath targeted upload
        {
            const opOrder: string[] = [];
            const nfdPath: string = "Cafe\u0301/note.md";
            const nfcPath: string = "Café/note.md";
            const nfdBuf: ArrayBuffer = new TextEncoder().encode("nfd-body").buffer;
            const textFiles: Map<string, string> = new Map<string, string>([
                [
                    TEST_STATE_PATH,
                    JSON.stringify({
                        records: {
                            A: makeState("A", t1 - 60_000, t1 - 60_000, 0, "e-a", true)
                        },
                        remoteTarget: targetUrl,
                        version: 1
                    })
                ]
            ]);
            const adapter: Partial<DataAdapter> = {
                exists: async (p: string): Promise<boolean> =>
                    textFiles.has(p) || p === nfdPath,
                mkdir: async (): Promise<void> => undefined,
                read: async (p: string): Promise<string> => textFiles.get(p) ?? "{}",
                readBinary: async (p: string): Promise<ArrayBuffer> => {
                    if (p === nfdPath) {
                        return nfdBuf;
                    }
                    throw new Error(`Unexpected readBinary path: ${p}`);
                },
                stat: async (p: string): Promise<Stat | null> => {
                    if (textFiles.has(p)) {
                        return {
                            ctime: t1,
                            mtime: t1,
                            size: (textFiles.get(p) ?? "").length,
                            type: "file"
                        };
                    }
                    if (p === "X/Y/B" || p === "A/NewSub") {
                        return { ctime: t1, mtime: t1, size: 0, type: "folder" };
                    }
                    if (p === nfdPath) {
                        return {
                            ctime: t1,
                            mtime: t1,
                            size: nfdBuf.byteLength,
                            type: "file"
                        };
                    }
                    return null;
                },
                write: async (p: string, data: string): Promise<void> => {
                    textFiles.set(p, data);
                }
            };
            const client: Partial<WebDavClient> = {
                createDirectory: async (p: string): Promise<void> => {
                    opOrder.push(`mkdir:${p}`);
                },
                ensureRemoteBaseDir: async (): Promise<void> => undefined,
                getRemoteTarget: (): string => targetUrl,
                moveItem: async (src: string, dest: string): Promise<boolean> => {
                    opOrder.push(`move:${src}->${dest}`);
                    return true;
                },
                statRemote: async (p: string): Promise<RemoteItem | null> =>
                    p === "A" ? makeRemote("A", t1 - 60_000, 0, "e-a", true) : null,
                uploadFile: async (
                    p: string,
                    content: ArrayBuffer,
                    mtime: number
                ): Promise<RemoteItem> => {
                    opOrder.push(`upload:${p}`);
                    return makeRemote(p, mtime, content.byteLength, `etag-${p}`);
                }
            };
            const store: SyncStateStore = new SyncStateStore(
                adapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const engine: SyncEngine = new SyncEngine(
                { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
                client as WebDavClient,
                store,
                createWave4Settings()
            );
            const res: SyncResult = await engine.runTargetedSync([
                { isDirectory: true, path: "A/NewSub", timestamp: t1, type: "create" },
                { isDirectory: true, oldPath: "A", path: "X/Y/B", timestamp: t1, type: "rename" },
                { isDirectory: false, path: nfdPath, timestamp: t1, type: "create" }
            ]);
            expect(res.errors).toEqual([]);
            const moveIdx: number = opOrder.indexOf("move:A->X/Y/B");
            const createSubIdx: number = opOrder.indexOf("mkdir:A/NewSub");
            expect(moveIdx).toBeGreaterThanOrEqual(0);
            expect(createSubIdx).toBeGreaterThan(moveIdx);
            expect(opOrder).toContain(`upload:${nfcPath}`);
            expect(store.getRecord(nfcPath)?.etag).toBe(`etag-${nfcPath}`);
        }

        // 5. Minimal adapter without stat() works in executeDownload(), and executeTargetedConflict rethrows SyncCancelledError from adapter.list
        {
            const writtenNoStat: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>();
            const minimalAdapter: Partial<DataAdapter> = {
                exists: async (): Promise<boolean> => true,
                mkdir: async (): Promise<void> => undefined,
                writeBinary: async (p: string, data: ArrayBuffer): Promise<void> => {
                    writtenNoStat.set(p, data);
                }
            };
            const minStore: SyncStateStore = new SyncStateStore(
                minimalAdapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const minEngine: SyncEngine = new SyncEngine(
                { adapter: minimalAdapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
                {
                    downloadFileWithMetadata: async (): Promise<DownloadedFile> => ({
                        content: new TextEncoder().encode("dl-ok").buffer,
                        etag: "e-dl",
                        mtime: t1
                    })
                } as unknown as WebDavClient,
                minStore,
                createWave4Settings()
            );
            const dlBytes: number = await minEngine.executeDownload(
                "NoStat.md",
                new Map([["NoStat.md", makeRemote("NoStat.md", t1, 5, "e-dl")]]),
                t1
            );
            expect(dlBytes).toBe(5);
            expect(writtenNoStat.has("NoStat.md")).toBe(true);
            expect(minStore.getRecord("NoStat.md")?.localMtime).toBe(t1);

            const cancelListCtrl: AbortController = new AbortController();
            const cancelListText: Map<string, string> = new Map<string, string>([
                [
                    TEST_STATE_PATH,
                    JSON.stringify({
                        records: {
                            "Conflict.md": makeState("Conflict.md", t1 - 60_000, t1 - 60_000, 3, "e0")
                        },
                        remoteTarget: targetUrl,
                        version: 1
                    })
                ]
            ]);
            const cancelListAdapter: Partial<DataAdapter> = {
                exists: async (p: string): Promise<boolean> => cancelListText.has(p),
                list: async (): Promise<ListedFiles> => {
                    cancelListCtrl.abort();
                    throw new SyncCancelledError();
                },
                mkdir: async (): Promise<void> => undefined,
                read: async (p: string): Promise<string> => cancelListText.get(p) ?? "{}",
                stat: async (p: string): Promise<Stat | null> =>
                    cancelListText.has(p)
                        ? { ctime: t1, mtime: t1, size: (cancelListText.get(p) ?? "").length, type: "file" }
                        : { ctime: t1, mtime: t1, size: 10, type: "file" },
                write: async (p: string, data: string): Promise<void> => {
                    cancelListText.set(p, data);
                }
            };
            const cancelListStore: SyncStateStore = new SyncStateStore(
                cancelListAdapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const cancelListEngine: SyncEngine = new SyncEngine(
                { adapter: cancelListAdapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
                {
                    ensureRemoteBaseDir: async (): Promise<void> => undefined,
                    getRemoteTarget: (): string => targetUrl,
                    statRemote: async (): Promise<RemoteItem | null> =>
                        makeRemote("Conflict.md", t1, 12, "e1")
                } as unknown as WebDavClient,
                cancelListStore,
                createWave4Settings()
            );
            const cancelListRes: SyncResult = await cancelListEngine.runTargetedSync(
                [{ isDirectory: false, path: "Conflict.md", timestamp: t1, type: "modify" }],
                cancelListCtrl.signal
            );
            expect(cancelListRes.cancelled).toBe(true);
            expect(cancelListRes.errors).toEqual([]);
        }
    });
});

describe("Wave 2 sync engine bug fixes, hardenings, and efficiency", () => {
    const t1: number = Date.UTC(2026, 9, 14, 19, 0, 0);
    const t2: number = Date.UTC(2026, 9, 14, 19, 5, 0);
    const targetUrl: string = "https://cloud.example.com/remote.php/dav/files/alice/Vault";

    function createWave2Settings(
        overrides: Partial<VaultDavSettings> = {}
    ): VaultDavSettings {
        return {
            appPasswordSecret: "vaultdav-app-password",
            chunkSizeMB: 10,
            chunkingThresholdMB: 90,
            conflictStrategy: "keep_both",
            enableRealtimeSync: false,
            ignorePatterns: "",
            massDeleteFileThreshold: 50,
            massDeletePercentThreshold: 10,
            maxFileSizeMB: 0,
            pauseAutoSyncOnLowBattery: false,
            realtimeDebounceSeconds: 5,
            remoteBaseDir: "Vault",
            resumeSyncCooldownSeconds: 60,
            serverTarget: "nextcloud",
            startupSyncDelaySeconds: 5,
            syncConfigAppearance: false,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false,
            syncDirection: "bidirectional",
            syncInterval: 0,
            syncLogRetentionDays: 30,
            syncOnReconnect: false,
            syncOnResume: false,
            syncOnStartup: false,
            syncOnlyOnWifi: false,
            url: "https://cloud.example.com",
            username: "alice",
            ...overrides
        };
    }

    it("guards interactive conflict resolution against local TOCTOU mutations for keep_remote, merge, and keep_both (T1a)", async () => {
        const encoder: TextEncoder = new TextEncoder();
        const cases: Array<{
            choice: ConflictResolutionDecision;
            mutate: (state: { stat: Stat | null }) => void;
        }> = [
            {
                choice: { choice: "keep_remote" },
                mutate: (s): void => {
                    s.stat = { ctime: t1, mtime: t2 + 1000, size: 5, type: "file" };
                }
            },
            {
                choice: {
                    choice: "merge",
                    mergedContent: encoder.encode("merged").buffer
                },
                mutate: (s): void => {
                    s.stat = { ctime: t1, mtime: t1, size: 99, type: "file" };
                }
            },
            {
                choice: { choice: "keep_both" },
                mutate: (s): void => {
                    s.stat = null;
                }
            },
            {
                choice: { choice: "keep_remote" },
                mutate: (s): void => {
                    s.stat = { ctime: t1, mtime: t1, size: 5, type: "folder" };
                }
            }
        ];

        for (const testCase of cases) {
            const diskState: { stat: Stat | null } = {
                stat: { ctime: t1, mtime: t1, size: 5, type: "file" }
            };
            const writeBinarySpy = vi.fn(async (): Promise<void> => undefined);
            const uploadFileSpy = vi.fn(
                async (path: string, content: ArrayBuffer, mtime: number): Promise<RemoteItem> =>
                    makeRemote(path, mtime, content.byteLength, "e-up")
            );
            const adapter: Partial<DataAdapter> = {
                exists: async (p: string): Promise<boolean> =>
                    p === "Note.md" && diskState.stat !== null,
                mkdir: async (): Promise<void> => undefined,
                read: async (): Promise<string> => "",
                readBinary: async (): Promise<ArrayBuffer> => encoder.encode("local").buffer,
                stat: async (p: string): Promise<Stat | null> =>
                    p === "Note.md" ? diskState.stat : null,
                write: async (): Promise<void> => undefined,
                writeBinary: writeBinarySpy
            };
            const stateStore: SyncStateStore = new SyncStateStore(
                adapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const engine: SyncEngine = new SyncEngine(
                { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
                {
                    downloadFileWithMetadata: async (): Promise<DownloadedFile> => ({
                        content: encoder.encode("remote").buffer,
                        etag: "e-rem",
                        mtime: t2
                    }),
                    uploadFile: uploadFileSpy
                } as unknown as WebDavClient,
                stateStore,
                createWave2Settings({ conflictStrategy: "interactive" }),
                null,
                null,
                null,
                async (): Promise<ConflictResolutionDecision> => {
                    testCase.mutate(diskState);
                    return testCase.choice;
                }
            );
            const localMap: Map<string, LocalItem> = new Map([
                ["Note.md", makeLocal("Note.md", t1, 5)]
            ]);
            const remoteMap: Map<string, RemoteItem> = new Map([
                ["Note.md", makeRemote("Note.md", t2, 6, "e-rem")]
            ]);
            await expect(
                engine.executeConflict(
                    { depth: 1, isDirectory: false, path: "Note.md", type: "conflict" },
                    localMap,
                    remoteMap,
                    new Set<string>(["Note.md"]),
                    t2
                ),
                `TOCTOU must abort interactive ${testCase.choice.choice}`
            ).rejects.toThrow(/changed on disk/i);
            expect(writeBinarySpy).not.toHaveBeenCalled();
            expect(uploadFileSpy).not.toHaveBeenCalled();
        }
    });

    it("probes disk and parent directory in executeKeepBothConflict to avoid overwriting custom-ignored or post-walk conflict copies (T1b)", async () => {
        const encoder: TextEncoder = new TextEncoder();
        const diskFiles: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>([
            ["Notes/doc.md", encoder.encode("local-new").buffer],
            ["Notes/doc.conflict-20261014-190000.md", encoder.encode("existing-copy-1").buffer],
            ["Notes/doc.conflict-20261014-190000-2.md", encoder.encode("existing-copy-2").buffer]
        ]);
        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                diskFiles.has(p) || p === "Notes",
            list: async (dir: string): Promise<ListedFiles> => ({
                files: Array.from(diskFiles.keys()).filter((k: string) =>
                    k.startsWith(dir === "" ? "" : `${dir}/`)
                ),
                folders: dir === "" ? ["Notes"] : []
            }),
            mkdir: async (): Promise<void> => undefined,
            read: async (): Promise<string> => "",
            readBinary: async (p: string): Promise<ArrayBuffer> =>
                diskFiles.get(p) ?? new ArrayBuffer(0),
            stat: async (p: string): Promise<Stat | null> => {
                const buf: ArrayBuffer | undefined = diskFiles.get(p);
                if (buf !== undefined) {
                    return { ctime: t1, mtime: t1, size: buf.byteLength, type: "file" };
                }
                if (p === "Notes") {
                    return { ctime: t1, mtime: t1, size: 0, type: "folder" };
                }
                return null;
            },
            write: async (): Promise<void> => undefined,
            writeBinary: async (p: string, data: ArrayBuffer): Promise<void> => {
                diskFiles.set(p, data);
            }
        };
        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const uploadedPaths: string[] = [];
        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            {
                downloadFileWithMetadata: async (): Promise<DownloadedFile> => ({
                    content: encoder.encode("remote-new").buffer,
                    etag: "e-rem",
                    mtime: t2
                }),
                uploadFile: async (
                    p: string,
                    content: ArrayBuffer,
                    mtime: number
                ): Promise<RemoteItem> => {
                    uploadedPaths.push(p);
                    return makeRemote(p, mtime, content.byteLength, `etag-${p}`);
                }
            } as unknown as WebDavClient,
            stateStore,
            createWave2Settings({ ignorePatterns: "*.conflict-*" })
        );
        const matchers: ReadonlyArray<CompiledIgnoreRule> =
            util.compileIgnorePatterns(["*.conflict-*"]);
        const localMap: Map<string, LocalItem> = new Map([
            ["Notes/doc.md", makeLocal("Notes/doc.md", t1, 9)]
        ]);
        const remoteMap: Map<string, RemoteItem> = new Map([
            ["Notes/doc.md", makeRemote("Notes/doc.md", t2, 10, "e-rem")]
        ]);
        const existingPaths: Set<string> = new Set<string>(["Notes/doc.md"]);
        const existingLower: Set<string> = new Set<string>(["notes/doc.md"]);

        // 1. Custom-ignored conflict copy must not overwrite existing -1 or -2 copies
        const ignoredOutcome = await engine.executeConflict(
            { depth: 2, isDirectory: false, path: "Notes/doc.md", type: "conflict" },
            localMap,
            remoteMap,
            existingPaths,
            t1,
            1,
            1,
            undefined,
            undefined,
            existingLower,
            undefined,
            matchers
        );
        expect(ignoredOutcome?.conflictCopyPath).toBe("Notes/doc.conflict-20261014-190000-3.md");
        expect(new TextDecoder().decode(diskFiles.get("Notes/doc.conflict-20261014-190000.md"))).toBe(
            "existing-copy-1"
        );
        expect(new TextDecoder().decode(diskFiles.get("Notes/doc.conflict-20261014-190000-2.md"))).toBe(
            "existing-copy-2"
        );
        expect(new TextDecoder().decode(diskFiles.get("Notes/doc.conflict-20261014-190000-3.md"))).toBe(
            "local-new"
        );
        expect(uploadedPaths).toEqual([]);

        // 2. Non-ignored post-walk collision on planned conflictCopyPath probes exists() and advances
        diskFiles.set("Notes/doc.md", encoder.encode("local-v2").buffer);
        diskFiles.set(
            "Notes/doc.conflict-20261014-190500.md",
            encoder.encode("post-walk-file").buffer
        );
        const postWalkOutcome = await engine.executeConflict(
            {
                conflictCopyPath: "Notes/doc.conflict-20261014-190500.md",
                depth: 2,
                isDirectory: false,
                path: "Notes/doc.md",
                type: "conflict"
            },
            localMap,
            remoteMap,
            new Set<string>(["Notes/doc.md"]),
            t2,
            1,
            1,
            undefined,
            undefined,
            new Set<string>(["notes/doc.md"])
        );
        expect(postWalkOutcome?.conflictCopyPath).toBe("Notes/doc.conflict-20261014-190500-2.md");
        expect(new TextDecoder().decode(diskFiles.get("Notes/doc.conflict-20261014-190500.md"))).toBe(
            "post-walk-file"
        );
        expect(uploadedPaths).toEqual(["Notes/doc.conflict-20261014-190500-2.md"]);
    });

    it("serializes chunked transfers and large keep_both buffer conflicts while staying abort-responsive while queued (T1c)", async () => {
        const sixMb: number = 6 * 1024 * 1024;
        const makeFakeBuf = (byteLength: number): ArrayBuffer =>
            Object.defineProperty(new ArrayBuffer(1), "byteLength", {
                value: byteLength
            });

        let activeChunkedDownloads: number = 0;
        let maxChunkedDownloads: number = 0;
        const resolvers: Array<() => void> = [];

        const adapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => false,
            mkdir: async (): Promise<void> => undefined,
            read: async (): Promise<string> => "",
            readBinary: async (): Promise<ArrayBuffer> => makeFakeBuf(sixMb),
            stat: async (): Promise<Stat | null> => ({
                ctime: t1,
                mtime: t1,
                size: sixMb,
                type: "file"
            }),
            write: async (): Promise<void> => undefined,
            writeBinary: async (): Promise<void> => undefined
        };
        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            {
                downloadFileChunked: async (): Promise<ArrayBuffer> => {
                    activeChunkedDownloads += 1;
                    maxChunkedDownloads = Math.max(
                        maxChunkedDownloads,
                        activeChunkedDownloads
                    );
                    await new Promise<void>((resolve: () => void): void => {
                        resolvers.push(resolve);
                    });
                    activeChunkedDownloads -= 1;
                    return makeFakeBuf(sixMb);
                },
                uploadFile: async (
                    p: string,
                    _c: ArrayBuffer,
                    mtime: number
                ): Promise<RemoteItem> => makeRemote(p, mtime, sixMb, `e-${p}`)
            } as unknown as WebDavClient,
            stateStore,
            createWave2Settings()
        );

        const remoteMap: Map<string, RemoteItem> = new Map([
            ["a.bin", makeRemote("a.bin", t2, sixMb, "ea")],
            ["b.bin", makeRemote("b.bin", t2, sixMb, "eb")],
            ["c.bin", makeRemote("c.bin", t2, sixMb, "ec")]
        ]);
        const abortB: AbortController = new AbortController();

        const pA: Promise<number> = engine.executeDownload("a.bin", remoteMap, t2);
        const pB: Promise<number> = engine.executeDownload(
            "b.bin",
            remoteMap,
            t2,
            2,
            3,
            undefined,
            undefined,
            abortB.signal
        );
        const pC: Promise<number> = engine.executeDownload("c.bin", remoteMap, t2);

        // Flush microtasks so pA enters downloadFileChunked and pB/pC queue behind it
        await Promise.resolve();
        await Promise.resolve();
        expect(activeChunkedDownloads).toBe(1);
        expect(maxChunkedDownloads).toBe(1);

        // Aborting queued pB must reject immediately without waiting for pA
        abortB.abort();
        await expect(pB).rejects.toBeInstanceOf(SyncCancelledError);

        // Release pA, then release pC
        resolvers.shift()?.();
        await pA;
        await Promise.resolve();
        await Promise.resolve();
        expect(activeChunkedDownloads).toBe(1);
        expect(maxChunkedDownloads).toBe(1);
        resolvers.shift()?.();
        await pC;
        expect(maxChunkedDownloads).toBe(1);

        // Large keep_both conflicts must also serialize buffer pairs (at most 1 active read+download pair)
        let activeReadPairs: number = 0;
        let maxReadPairs: number = 0;
        const readGateResolvers: Array<() => void> = [];
        const conflictAdapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => false,
            mkdir: async (): Promise<void> => undefined,
            read: async (): Promise<string> => "",
            readBinary: async (): Promise<ArrayBuffer> => {
                activeReadPairs += 1;
                maxReadPairs = Math.max(maxReadPairs, activeReadPairs);
                await new Promise<void>((resolve: () => void): void => {
                    readGateResolvers.push(resolve);
                });
                activeReadPairs -= 1;
                return Object.defineProperty(new Uint8Array([1]).buffer, "byteLength", {
                    value: sixMb
                });
            },
            stat: async (): Promise<Stat | null> => ({
                ctime: t1,
                mtime: t1,
                size: sixMb,
                type: "file"
            }),
            write: async (): Promise<void> => undefined,
            writeBinary: async (): Promise<void> => undefined
        };
        const conflictStore: SyncStateStore = new SyncStateStore(
            conflictAdapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const conflictEngine: SyncEngine = new SyncEngine(
            { adapter: conflictAdapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            {
                downloadFileChunked: async (): Promise<ArrayBuffer> =>
                    Object.defineProperty(new Uint8Array([2, 3]).buffer, "byteLength", {
                        value: sixMb + 1
                    }),
                uploadFile: async (
                    p: string,
                    _c: ArrayBuffer,
                    mtime: number
                ): Promise<RemoteItem> => makeRemote(p, mtime, sixMb, `e-${p}`)
            } as unknown as WebDavClient,
            conflictStore,
            createWave2Settings()
        );
        const localConflictMap: Map<string, LocalItem> = new Map([
            ["big1.bin", makeLocal("big1.bin", t1, sixMb)],
            ["big2.bin", makeLocal("big2.bin", t1, sixMb)]
        ]);
        const remoteConflictMap: Map<string, RemoteItem> = new Map([
            ["big1.bin", makeRemote("big1.bin", t2, sixMb, "e1")],
            ["big2.bin", makeRemote("big2.bin", t2, sixMb, "e2")]
        ]);
        const sharedExisting: Set<string> = new Set<string>(["big1.bin", "big2.bin"]);
        const c1 = conflictEngine.executeConflict(
            { depth: 1, isDirectory: false, path: "big1.bin", type: "conflict" },
            localConflictMap,
            remoteConflictMap,
            sharedExisting,
            t2
        );
        const c2 = conflictEngine.executeConflict(
            { depth: 1, isDirectory: false, path: "big2.bin", type: "conflict" },
            localConflictMap,
            remoteConflictMap,
            sharedExisting,
            t2
        );
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        expect(maxReadPairs).toBe(1);
        readGateResolvers.shift()?.();
        await c1;
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        expect(maxReadPairs).toBe(1);
        readGateResolvers.shift()?.();
        await c2;
        expect(maxReadPairs).toBe(1);
    });

    it("preserves NFD directory fsPath in walkLocal when adapter.stat returns null or is absent (T1d)", async () => {
        const nfdDir: string = "cafe\u0301";
        const nfcDir: string = "caf\u00e9";
        const nfdFile: string = `${nfdDir}/note.md`;
        const listedDirs: string[] = [];

        const adapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => false,
            list: async (dir: string): Promise<ListedFiles> => {
                listedDirs.push(dir);
                if (dir === "") {
                    return { files: [], folders: [nfdDir] };
                }
                if (dir === nfdDir) {
                    return { files: [nfdFile], folders: [] };
                }
                return { files: [], folders: [] };
            },
            stat: async (p: string): Promise<Stat | null> =>
                p === nfdFile
                    ? { ctime: t1, mtime: t1, size: 4, type: "file" }
                    : null
        };
        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            {} as WebDavClient,
            stateStore,
            createWave2Settings()
        );

        const items: LocalItem[] = await engine.walkLocal();
        expect(listedDirs).toContain(nfdDir);
        expect(listedDirs).not.toContain(nfcDir);
        const dirItem: LocalItem | undefined = items.find(
            (i: LocalItem): boolean => i.isDirectory && i.path === nfcDir
        );
        expect(dirItem?.fsPath).toBe(nfdDir);
        expect(items.some((i: LocalItem): boolean => !i.isDirectory && i.path === `${nfcDir}/note.md`)).toBe(
            true
        );
    });

    it("tracks staleCaseOnlyRemoteDirCasingByLower across fallback case-only directory rename children and deletes (T1e)", async () => {
        const textFiles: Map<string, string> = new Map<string, string>([
            [
                TEST_STATE_PATH,
                JSON.stringify({
                    records: {
                        Notes: makeState("Notes", t1, t1, 0, "e-dir", true),
                        "Notes/a.md": makeState("Notes/a.md", t1, t1, 5, "e-a"),
                        "Notes/old.md": makeState("Notes/old.md", t1, t1, 5, "e-old")
                    },
                    remoteTarget: targetUrl,
                    version: 1
                })
            ]
        ]);
        const remoteFiles: Map<string, RemoteItem> = new Map<string, RemoteItem>([
            ["Notes", makeRemote("Notes", t1, 0, "e-dir", true)],
            ["Notes/a.md", makeRemote("Notes/a.md", t1, 5, "e-a")],
            ["Notes/old.md", makeRemote("Notes/old.md", t1, 5, "e-old")]
        ]);
        const ops: string[] = [];

        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                textFiles.has(p) || p === "notes" || p === "notes/a.md",
            mkdir: async (): Promise<void> => undefined,
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "",
            readBinary: async (): Promise<ArrayBuffer> => new Uint8Array(5).buffer,
            stat: async (p: string): Promise<Stat | null> => {
                if (p === "notes") {
                    return { ctime: t1, mtime: t1, size: 0, type: "folder" };
                }
                if (p === "notes/a.md") {
                    return { ctime: t1, mtime: t1, size: 5, type: "file" };
                }
                return null;
            },
            write: async (p: string, data: string): Promise<void> => {
                textFiles.set(p, data);
            }
        };
        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            {
                createDirectory: async (p: string): Promise<void> => {
                    ops.push(`mkcol:${p}`);
                    remoteFiles.set(p, makeRemote(p, t2, 0, "e-new-dir", true));
                },
                deleteItem: async (p: string, isDir: boolean): Promise<void> => {
                    ops.push(`delete:${isDir ? "dir" : "file"}:${p}`);
                    remoteFiles.delete(p);
                },
                ensureRemoteBaseDir: async (): Promise<void> => undefined,
                getRemoteTarget: (): string => targetUrl,
                moveItem: async (src: string, dest: string, isDir: boolean): Promise<boolean> => {
                    ops.push(`move:${src}->${dest}`);
                    if (isDir) {
                        return false;
                    }
                    const existing: RemoteItem | undefined = remoteFiles.get(src);
                    if (existing === undefined) {
                        return false;
                    }
                    remoteFiles.delete(src);
                    remoteFiles.set(dest, { ...existing, path: dest });
                    return true;
                },
                statRemote: async (p: string): Promise<RemoteItem | null> =>
                    remoteFiles.get(p) ?? null,
                uploadFile: async (p: string, c: ArrayBuffer, m: number): Promise<RemoteItem> => {
                    ops.push(`upload:${p}`);
                    const item: RemoteItem = makeRemote(p, m, c.byteLength, `e-${p}`);
                    remoteFiles.set(p, item);
                    return item;
                }
            } as unknown as WebDavClient,
            stateStore,
            createWave2Settings()
        );

        const res: SyncResult = await engine.runTargetedSync([
            { isDirectory: true, oldPath: "Notes", path: "notes", timestamp: t2, type: "rename" },
            { isDirectory: false, oldPath: "Notes/a.md", path: "notes/a.md", timestamp: t2, type: "rename" },
            { isDirectory: false, path: "Notes/old.md", timestamp: t2, type: "delete" }
        ]);
        expect(res.errors).toEqual([]);
        expect(ops).toContain("mkcol:notes");
        expect(ops).toContain("move:Notes/a.md->notes/a.md");
        expect(ops).toContain("delete:file:Notes/old.md");
        expect(ops).toContain("delete:dir:Notes");
        expect(remoteFiles.has("notes/a.md")).toBe(true);
        expect(remoteFiles.has("Notes/old.md")).toBe(false);
        expect(remoteFiles.has("Notes")).toBe(false);
    });

    it("remaps Phase 2 wave dependencies through movedDirPrefixes and skips covered renames (T1f)", () => {
        const waves = partitionPhase2FileWaves(
            [
                {
                    isDirectory: false,
                    oldPath: "DirA/a.md",
                    path: "DirB/b.md",
                    timestamp: t1,
                    type: "rename"
                },
                {
                    isDirectory: false,
                    path: "DirB/a.md",
                    timestamp: t1,
                    type: "create"
                },
                {
                    isDirectory: false,
                    oldPath: "DirA/covered.md",
                    path: "DirB/covered.md",
                    timestamp: t1,
                    type: "rename"
                }
            ],
            [{ newPrefix: "DirB/", oldPathLower: "dira", oldSegmentCount: 1 }]
        );
        expect(waves).toHaveLength(2);
        expect(waves[0]?.map((e) => e.path)).toEqual(["DirB/b.md", "DirB/covered.md"]);
        expect(waves[1]?.map((e) => e.path)).toEqual(["DirB/a.md"]);
    });

    it("defers degraded directory renames to Phase 4 so Phase 3 child file deletes finish first (T1g)", async () => {
        const textFiles: Map<string, string> = new Map<string, string>([
            [
                TEST_STATE_PATH,
                JSON.stringify({
                    records: {
                        DirA: makeState("DirA", t1, t1, 0, "e-dir", true),
                        "DirA/child.md": makeState("DirA/child.md", t1, t1, 5, "e-c")
                    },
                    remoteTarget: targetUrl,
                    version: 1
                })
            ]
        ]);
        const remoteFiles: Set<string> = new Set<string>(["DirA", "DirA/child.md"]);
        const deleteOrder: string[] = [];

        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> => textFiles.has(p),
            mkdir: async (): Promise<void> => undefined,
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "",
            stat: async (): Promise<Stat | null> => null,
            write: async (p: string, data: string): Promise<void> => {
                textFiles.set(p, data);
            }
        };
        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            {
                deleteItem: async (p: string, isDir: boolean): Promise<void> => {
                    if (isDir && remoteFiles.has(`${p}/child.md`)) {
                        throw new Error(`ENOTEMPTY: Remote directory not empty: ${p}`);
                    }
                    deleteOrder.push(`${isDir ? "dir" : "file"}:${p}`);
                    remoteFiles.delete(p);
                },
                ensureRemoteBaseDir: async (): Promise<void> => undefined,
                getRemoteTarget: (): string => targetUrl,
                statRemote: async (p: string, isDir: boolean): Promise<RemoteItem | null> =>
                    remoteFiles.has(p)
                        ? makeRemote(p, t1, isDir ? 0 : 5, isDir ? "e-dir" : "e-c", isDir)
                        : null
            } as unknown as WebDavClient,
            stateStore,
            createWave2Settings()
        );

        const res: SyncResult = await engine.runTargetedSync([
            { isDirectory: true, oldPath: "DirA", path: "DirB", timestamp: t2, type: "rename" },
            { isDirectory: false, path: "DirA/child.md", timestamp: t2, type: "delete" }
        ]);
        expect(res.errors).toEqual([]);
        expect(deleteOrder).toEqual(["file:DirA/child.md", "dir:DirA"]);
    });

    it("normalizes expectedDeleteEtag fallback with || and forwards isWeakEtag to deleteItem across full and targeted sync (T1h)", async () => {
        const deleteCalls: Array<unknown[]> = [];
        const textFiles: Map<string, string> = new Map<string, string>();
        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                textFiles.has(p) || p === "Case.md",
            mkdir: async (): Promise<void> => undefined,
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "",
            readBinary: async (): Promise<ArrayBuffer> => new Uint8Array(6).buffer,
            stat: async (p: string): Promise<Stat | null> =>
                p === "Case.md"
                    ? { ctime: t2, mtime: t2, size: 6, type: "file" }
                    : null,
            write: async (p: string, data: string): Promise<void> => {
                textFiles.set(p, data);
            }
        };
        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        stateStore.upsertRecord(makeState("empty-etag.md", t1, t1, 5, "state-fallback-etag"));
        stateStore.upsertRecord(makeState("weak-etag.md", t1, t1, 5, "weak-1"));
        await stateStore.save();

        const client = {
            deleteItem: vi.fn(async (...args: unknown[]): Promise<void> => {
                deleteCalls.push(args);
            }),
            ensureRemoteBaseDir: async (): Promise<void> => undefined,
            getRemoteTarget: (): string => targetUrl,
            moveItem: async (): Promise<boolean> => false,
            statRemote: async (p: string): Promise<RemoteItem | null> => {
                if (p === "targeted-empty.md") {
                    return { ...makeRemote(p, t1, 5, '""'), isWeakEtag: false };
                }
                if (p === "targeted-weak.md") {
                    return { ...makeRemote(p, t1, 5, "w-targeted"), isWeakEtag: true };
                }
                if (p === "case.md") {
                    return { ...makeRemote(p, t1, 5, "w-case"), isWeakEtag: true };
                }
                return null;
            },
            uploadFile: async (p: string, c: ArrayBuffer, m: number): Promise<RemoteItem> =>
                makeRemote(p, m, c.byteLength, "e-up")
        } as unknown as WebDavClient;

        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            client,
            stateStore,
            createWave2Settings()
        );

        // 1. executePlan: empty remote etag falls back to state etag; weak remote etag forwards expectedEtagIsWeak=true
        const remoteItems: RemoteItem[] = [
            makeRemote("empty-etag.md", t1, 5, ""),
            { ...makeRemote("weak-etag.md", t1, 5, "weak-1"), isWeakEtag: true }
        ];
        const plan: SyncPlan = {
            actions: [
                { depth: 1, isDirectory: false, path: "empty-etag.md", type: "delete_remote" },
                { depth: 1, isDirectory: false, path: "weak-etag.md", type: "delete_remote" }
            ],
            timestamp: t2,
            warnings: []
        };
        const planRes: SyncResult = await engine.executePlan(plan, [], remoteItems);
        expect(planRes.errors).toEqual([]);
        expect(deleteCalls).toContainEqual([
            "empty-etag.md",
            false,
            undefined,
            "state-fallback-etag"
        ]);
        expect(deleteCalls).toContainEqual([
            "weak-etag.md",
            false,
            undefined,
            "weak-1",
            true
        ]);

        // 2. Targeted delete & fallback case-only file rename
        deleteCalls.length = 0;
        textFiles.set(
            TEST_STATE_PATH,
            JSON.stringify({
                records: {
                    "case.md": makeState("case.md", t1, t1, 5, "w-case"),
                    "targeted-empty.md": makeState("targeted-empty.md", t1, t1, 5, "state-t-etag"),
                    "targeted-weak.md": makeState("targeted-weak.md", t1, t1, 5, "w-targeted")
                },
                remoteTarget: targetUrl,
                version: 1
            })
        );
        const targetedRes: SyncResult = await engine.runTargetedSync([
            { isDirectory: false, path: "targeted-empty.md", timestamp: t2, type: "delete" },
            { isDirectory: false, path: "targeted-weak.md", timestamp: t2, type: "delete" },
            {
                hasLocalModification: true,
                isDirectory: false,
                oldPath: "case.md",
                path: "Case.md",
                timestamp: t2,
                type: "rename"
            }
        ]);
        expect(targetedRes.errors).toEqual([]);
        expect(deleteCalls).toContainEqual([
            "targeted-empty.md",
            false,
            undefined,
            "state-t-etag"
        ]);
        expect(deleteCalls).toContainEqual([
            "targeted-weak.md",
            false,
            undefined,
            "w-targeted",
            true
        ]);
        expect(deleteCalls).toContainEqual([
            "case.md",
            false,
            undefined,
            "w-case",
            true
        ]);
    });

    it("uses resolveLocalFsPath for local deletions in executePlan (T1i) and heals aligned case changes in refreshNoopStateRecord (T1j)", async () => {
        const localPaths: Set<string> = new Set<string>(["Notes", "Notes/Del.md", "aligned", "aligned/keep.md"]);
        const deletedPaths: string[] = [];
        const textFiles: Map<string, string> = new Map<string, string>();
        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                textFiles.has(p) || localPaths.has(p),
            list: async (): Promise<ListedFiles> => ({ files: [], folders: [] }),
            mkdir: async (): Promise<void> => undefined,
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "",
            remove: async (p: string): Promise<void> => {
                deletedPaths.push(p);
                localPaths.delete(p);
            },
            rmdir: async (p: string): Promise<void> => {
                deletedPaths.push(p);
                localPaths.delete(p);
            },
            stat: async (p: string): Promise<Stat | null> => {
                if (!localPaths.has(p)) {
                    return null;
                }
                const isDir: boolean = p === "Notes" || p === "aligned";
                return { ctime: t1, mtime: t1, size: isDir ? 0 : 5, type: isDir ? "folder" : "file" };
            },
            write: async (p: string, data: string): Promise<void> => {
                textFiles.set(p, data);
            }
        };
        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        stateStore.upsertRecord(makeState("notes", t1, t1, 0, "ed", true));
        stateStore.upsertRecord(makeState("notes/del.md", t1, t1, 5, "ef"));
        stateStore.upsertRecord(makeState("Aligned", t1, t1, 0, "ea-dir", true));
        stateStore.upsertRecord(makeState("Aligned/Keep.md", t1, t1, 5, "ea-file"));

        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            {} as WebDavClient,
            stateStore,
            createWave2Settings()
        );
        const plan: SyncPlan = {
            actions: [
                { depth: 2, isDirectory: false, path: "notes/del.md", type: "delete_local" },
                { depth: 1, isDirectory: true, path: "notes", type: "delete_local" },
                { depth: 1, isDirectory: true, path: "aligned", type: "noop" },
                { depth: 2, isDirectory: false, path: "aligned/keep.md", type: "noop" }
            ],
            timestamp: t2,
            warnings: []
        };
        const localItems: LocalItem[] = [
            makeLocal("Notes", t1, 0, true),
            makeLocal("Notes/Del.md", t1, 5),
            makeLocal("aligned", t1, 0, true),
            makeLocal("aligned/keep.md", t1, 5)
        ];
        const remoteItems: RemoteItem[] = [
            makeRemote("aligned", t1, 0, "ea-dir", true),
            makeRemote("aligned/keep.md", t1, 5, "ea-file")
        ];

        const res: SyncResult = await engine.executePlan(plan, localItems, remoteItems);
        expect(res.errors).toEqual([]);
        expect(deletedPaths).toEqual(["Notes/Del.md", "Notes"]);
        expect(stateStore.getRecord("aligned")?.path).toBe("aligned");
        expect(stateStore.getRecord("aligned/keep.md")?.path).toBe("aligned/keep.md");
    });

    it("syncs covered file renames when state record is missing or is a directory (T1k)", async () => {
        const textFiles: Map<string, string> = new Map<string, string>([
            [
                TEST_STATE_PATH,
                JSON.stringify({
                    records: {
                        DirA: makeState("DirA", t1, t1, 0, "e-dir", true),
                        "DirA/was-dir.md": makeState("DirA/was-dir.md", t1, t1, 0, "e-wd", true)
                    },
                    remoteTarget: targetUrl,
                    version: 1
                })
            ]
        ]);
        const uploaded: string[] = [];
        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                textFiles.has(p) ||
                p === "DirB" ||
                p === "DirB/untracked.md" ||
                p === "DirB/was-dir.md",
            mkdir: async (): Promise<void> => undefined,
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "",
            readBinary: async (): Promise<ArrayBuffer> => new Uint8Array(4).buffer,
            stat: async (p: string): Promise<Stat | null> => {
                if (p === "DirB") {
                    return { ctime: t1, mtime: t1, size: 0, type: "folder" };
                }
                if (p === "DirB/untracked.md" || p === "DirB/was-dir.md") {
                    return { ctime: t2, mtime: t2, size: 4, type: "file" };
                }
                return null;
            },
            write: async (p: string, data: string): Promise<void> => {
                textFiles.set(p, data);
            }
        };
        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            {
                ensureRemoteBaseDir: async (): Promise<void> => undefined,
                getRemoteTarget: (): string => targetUrl,
                moveItem: async (): Promise<boolean> => true,
                statRemote: async (p: string): Promise<RemoteItem | null> =>
                    p === "DirA" ? makeRemote("DirA", t1, 0, "e-dir", true) : null,
                uploadFile: async (p: string, c: ArrayBuffer, m: number): Promise<RemoteItem> => {
                    uploaded.push(p);
                    return makeRemote(p, m, c.byteLength, `e-${p}`);
                }
            } as unknown as WebDavClient,
            stateStore,
            createWave2Settings()
        );

        const res: SyncResult = await engine.runTargetedSync([
            { isDirectory: true, oldPath: "DirA", path: "DirB", timestamp: t2, type: "rename" },
            {
                isDirectory: false,
                oldPath: "DirA/untracked.md",
                path: "DirB/untracked.md",
                timestamp: t2,
                type: "rename"
            },
            {
                isDirectory: false,
                oldPath: "DirA/was-dir.md",
                path: "DirB/was-dir.md",
                timestamp: t2,
                type: "rename"
            }
        ]);
        expect(res.errors).toEqual([]);
        expect(uploaded.sort()).toEqual(["DirB/untracked.md", "DirB/was-dir.md"]);
    });

    it("enforces Wave 2 hardenings: isMetadataEqual zero-mtime, statLocalPathSafe undefined, path identity, conflict sibling abort, evaluateMassDeletionRisk configDir, filterTargetedEvents self/unnormalizable renames, and Phase 4 dedup (T2a-T2f)", async () => {
        // T2a: isMetadataEqual rejects mtime===0 when size>0, allows when size===0
        expect(
            isMetadataEqual(makeLocal("a.md", 0, 10), makeRemote("a.md", 0, 10, "e"))
        ).toBe(false);
        expect(
            isMetadataEqual(makeLocal("empty.md", 0, 0), makeRemote("empty.md", 0, 0, "e"))
        ).toBe(true);
        expect(
            isMetadataEqual(makeLocal("ok.md", t1, 10), makeRemote("ok.md", t1, 10, "e"))
        ).toBe(true);

        // T2a: statLocalPathSafe coalesces undefined to null
        expect(
            await statLocalPathSafe(
                { stat: async () => undefined } as unknown as DataAdapter,
                "a.md"
            )
        ).toBeNull();

        // T2a: path identity checks across resolveLocalFsPath, resolveLocalWritePath, resolveRemotePathCasing
        expect(
            resolveLocalFsPath("Notes/a.md", makeLocal("Other/b.md", t1, 5))
        ).toBe("Notes/a.md");
        expect(
            resolveLocalWritePath(
                "Notes/a.md",
                undefined,
                new Map<string, string>([["notes", "Hijacked"]])
            )
        ).toBe("Notes/a.md");
        expect(
            resolveRemotePathCasing(
                "Notes/a.md",
                new Map<string, RemoteItem>([
                    ["Notes/a.md", makeRemote("Other/b.md", t1, 5, "e")]
                ]),
                new Map<string, string>([["notes", "Hijacked"]])
            )
        ).toBe("Notes/a.md");
        expect(
            resolveRemotePathCasing(
                "Notes/a.md",
                new Map<string, RemoteItem>([
                    ["Notes", makeRemote("Other", t1, 0, "e", true)]
                ])
            )
        ).toBe("Notes/a.md");

        // T2b: sibling downloadContent is aborted when readBinary rejects, preserving original read error
        let downloadSignalAborted: boolean = false;
        let rejectReadBinary: ((err: Error) => void) | null = null;
        const failReadAdapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => true,
            readBinary: async (): Promise<ArrayBuffer> =>
                await new Promise<ArrayBuffer>((_resolve, reject): void => {
                    rejectReadBinary = reject;
                }),
            stat: async (): Promise<Stat | null> => ({
                ctime: t1,
                mtime: t1,
                size: 5,
                type: "file"
            })
        };
        const failReadStore: SyncStateStore = new SyncStateStore(
            failReadAdapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const failReadEngine: SyncEngine = new SyncEngine(
            { adapter: failReadAdapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            {
                downloadFileWithMetadata: async (
                    _p: string,
                    sig?: AbortSignal
                ): Promise<DownloadedFile> =>
                    await new Promise<DownloadedFile>(
                        (_resolve, reject): void => {
                            if (sig?.aborted) {
                                downloadSignalAborted = true;
                                reject(new SyncCancelledError());
                                return;
                            }
                            sig?.addEventListener(
                                "abort",
                                (): void => {
                                    downloadSignalAborted = true;
                                    reject(new SyncCancelledError());
                                },
                                { once: true }
                            );
                            rejectReadBinary?.(new Error("EACCES: read failed"));
                        }
                    )
            } as unknown as WebDavClient,
            failReadStore,
            createWave2Settings()
        );
        await expect(
            failReadEngine.executeConflict(
                { depth: 1, isDirectory: false, path: "a.md", type: "conflict" },
                new Map([["a.md", makeLocal("a.md", t1, 5)]]),
                new Map([["a.md", makeRemote("a.md", t2, 5, "e")]]),
                new Set(["a.md"]),
                t2
            )
        ).rejects.toThrow(/EACCES: read failed/);
        expect(downloadSignalAborted).toBe(true);

        // T2c: evaluateMassDeletionRisk throws on invalid non-empty configDir
        expect(() =>
            evaluateMassDeletionRisk(
                { actions: [], timestamp: t1, warnings: [] },
                100,
                createWave2Settings(),
                "../bad-config"
            )
        ).toThrow(/Invalid Obsidian configDir/);

        // T2d: filterTargetedEvents self-renames and non-malformed un-normalizable renames
        const filtered = filterTargetedEvents(
            [
                { isDirectory: true, oldPath: "Dir", path: "Dir", timestamp: t1, type: "rename" },
                { isDirectory: false, oldPath: "a.md", path: "a.md", timestamp: t1, type: "rename" },
                {
                    hasLocalModification: true,
                    isDirectory: false,
                    oldPath: "b.md",
                    path: "b.md",
                    timestamp: t1,
                    type: "rename"
                },
                {
                    isDirectory: false,
                    oldPath: "Notes/good.md",
                    path: "Notes/bad:name.md",
                    timestamp: t1,
                    type: "rename"
                },
                {
                    isDirectory: false,
                    oldPath: "Notes/bad:old.md",
                    path: "Notes/restored.md",
                    timestamp: t1,
                    type: "rename"
                }
            ],
            ".obsidian",
            []
        );
        expect(filtered.phase1DirEvents).toEqual([]);
        expect(filtered.phase2FileEvents).toEqual([
            { isDirectory: false, path: "b.md", timestamp: t1, type: "modify" },
            { isDirectory: false, path: "Notes/restored.md", timestamp: t1, type: "create" }
        ]);
        expect(filtered.phase3FileDeletes).toEqual([
            { isDirectory: false, path: "Notes/good.md", timestamp: t1, type: "delete" }
        ]);

        // T2f: Phase 4 skips dedupedCaseOnly when dedupedRegular already deletes the directory
        const p4Text: Map<string, string> = new Map<string, string>([
            [
                TEST_STATE_PATH,
                JSON.stringify({
                    records: {
                        Notes: makeState("Notes", t1, t1, 0, "e-dir", true)
                    },
                    remoteTarget: targetUrl,
                    version: 1
                })
            ]
        ]);
        const p4Deletes: string[] = [];
        const p4Adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                p4Text.has(p) || p === "notes",
            mkdir: async (): Promise<void> => undefined,
            read: async (p: string): Promise<string> => p4Text.get(p) ?? "",
            stat: async (p: string): Promise<Stat | null> =>
                p === "notes"
                    ? { ctime: t1, mtime: t1, size: 0, type: "folder" }
                    : null,
            write: async (p: string, data: string): Promise<void> => {
                p4Text.set(p, data);
            }
        };
        const p4Store: SyncStateStore = new SyncStateStore(
            p4Adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const p4Engine: SyncEngine = new SyncEngine(
            { adapter: p4Adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            {
                createDirectory: async (): Promise<void> => undefined,
                deleteItem: async (p: string): Promise<void> => {
                    p4Deletes.push(p);
                },
                ensureRemoteBaseDir: async (): Promise<void> => undefined,
                getRemoteTarget: (): string => targetUrl,
                moveItem: async (): Promise<boolean> => false,
                statRemote: async (p: string): Promise<RemoteItem | null> =>
                    p === "Notes" ? makeRemote("Notes", t1, 0, "e-dir", true) : null
            } as unknown as WebDavClient,
            p4Store,
            createWave2Settings()
        );
        const p4Res: SyncResult = await p4Engine.runTargetedSync([
            { isDirectory: true, oldPath: "Notes", path: "notes", timestamp: t2, type: "rename" },
            { isDirectory: true, path: "Notes", timestamp: t2, type: "delete" }
        ]);
        expect(p4Res.errors).toEqual([]);
        expect(p4Deletes).toHaveLength(1);

        // T2e: ensureRemoteAncestors aborts cleanly after createDirectory and evicts finished promise
        const ancestorAbort: AbortController = new AbortController();
        const ancestorText: Map<string, string> = new Map<string, string>([
            [
                TEST_STATE_PATH,
                JSON.stringify({ records: {}, remoteTarget: targetUrl, version: 1 })
            ]
        ]);
        const ancestorAdapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                ancestorText.has(p) || p === "NewParent/child.md",
            mkdir: async (): Promise<void> => undefined,
            read: async (p: string): Promise<string> => ancestorText.get(p) ?? "",
            readBinary: async (): Promise<ArrayBuffer> => new Uint8Array(4).buffer,
            stat: async (p: string): Promise<Stat | null> =>
                p === "NewParent/child.md"
                    ? { ctime: t2, mtime: t2, size: 4, type: "file" }
                    : null,
            write: async (p: string, data: string): Promise<void> => {
                ancestorText.set(p, data);
            }
        };
        const ancestorStore: SyncStateStore = new SyncStateStore(
            ancestorAdapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const uploadAfterAbortSpy = vi.fn(
            async (p: string, c: ArrayBuffer, m: number): Promise<RemoteItem> =>
                makeRemote(p, m, c.byteLength, "e")
        );
        const ancestorEngine: SyncEngine = new SyncEngine(
            { adapter: ancestorAdapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            {
                createDirectory: async (): Promise<void> => {
                    ancestorAbort.abort();
                },
                ensureRemoteBaseDir: async (): Promise<void> => undefined,
                getRemoteTarget: (): string => targetUrl,
                statRemote: async (): Promise<RemoteItem | null> => null,
                uploadFile: uploadAfterAbortSpy
            } as unknown as WebDavClient,
            ancestorStore,
            createWave2Settings()
        );
        const abortAncRes: SyncResult = await ancestorEngine.runTargetedSync(
            [{ isDirectory: false, path: "NewParent/child.md", timestamp: t2, type: "create" }],
            ancestorAbort.signal
        );
        expect(abortAncRes.cancelled).toBe(true);
        expect(uploadAfterAbortSpy).not.toHaveBeenCalled();
        expect(ancestorStore.getRecord("NewParent")?.isDirectory).toBe(true);
    });

    it("preserves pruner intermediate-dir traversal, Unicode canonicalization, loadMetadata, conflict parent caching, and multi-dir rename state migration (T3)", async () => {
        // T3a: createDirectoryPruner collects descendants even when intermediate folder has no state record
        const pruner = createDirectoryPruner(
            {
                Root: makeState("Root", t1, t1, 0, "etag-root", true),
                "Root/MissingMid/Deep/note.md": makeState(
                    "Root/MissingMid/Deep/note.md",
                    t1,
                    t1,
                    12,
                    "etag-note"
                )
            },
            TEST_CONFIG_DIR
        );
        const pruned: RemoteItem[] | null = pruner(
            makeRemote("Root", t1, 0, "etag-root", true)
        );
        expect(pruned?.map((r: RemoteItem) => r.path)).toEqual([
            "Root/MissingMid/Deep/note.md"
        ]);

        // T3b: buildSyncPlan handles Turkish dotted capital I in O(1) parent canonicalization fast-path
        const turkishPlan: SyncPlan = buildSyncPlan(
            [
                makeLocal("\u0130Dir", t1, 0, true),
                makeLocal("\u0130Dir/note.md", t1, 5)
            ],
            [],
            {},
            t1
        );
        expect(
            turkishPlan.actions.find((a: SyncAction) => a.path === "\u0130Dir/note.md")?.type
        ).toBe("upload");

        // T3e/T3f/T3g: runTargetedSync uses loadMetadata(), caches parent list across conflicts, and migrates >= 2 dir renames including nested/missing-mid records
        const textFiles: Map<string, string> = new Map<string, string>([
            [
                TEST_STATE_PATH,
                JSON.stringify({
                    records: {
                        "Conf/c1.md": makeState("Conf/c1.md", t1 - 60_000, t1 - 60_000, 3, "e0"),
                        "Conf/c2.md": makeState("Conf/c2.md", t1 - 60_000, t1 - 60_000, 3, "e0"),
                        Dir1: makeState("Dir1", t1, t1, 0, "ed1", true),
                        "Dir1/Mid/leaf.md": makeState("Dir1/Mid/leaf.md", t1, t1, 4, "el1"),
                        Dir2: makeState("Dir2", t1, t1, 0, "ed2", true),
                        "Dir2/sub.md": makeState("Dir2/sub.md", t1, t1, 4, "el2")
                    },
                    remoteTarget: targetUrl,
                    version: 1
                })
            ]
        ]);
        const encoder: TextEncoder = new TextEncoder();
        const diskFiles: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>([
            ["Conf/c1.md", encoder.encode("local-1").buffer],
            ["Conf/c2.md", encoder.encode("local-2").buffer]
        ]);
        const listCalls: string[] = [];
        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                textFiles.has(p) ||
                diskFiles.has(p) ||
                p === "Dir1New" ||
                p === "Dir2New" ||
                p === "Conf",
            list: async (dir: string): Promise<ListedFiles> => {
                listCalls.push(dir);
                return { files: ["Conf/c1.md", "Conf/c2.md"], folders: [] };
            },
            mkdir: async (): Promise<void> => undefined,
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "",
            readBinary: async (p: string): Promise<ArrayBuffer> =>
                diskFiles.get(p) ?? new ArrayBuffer(0),
            stat: async (p: string): Promise<Stat | null> => {
                if (p === "Dir1New" || p === "Dir2New" || p === "Conf") {
                    return { ctime: t1, mtime: t1, size: 0, type: "folder" };
                }
                const buf: ArrayBuffer | undefined = diskFiles.get(p);
                if (buf !== undefined) {
                    return { ctime: t2, mtime: t2, size: buf.byteLength, type: "file" };
                }
                return null;
            },
            write: async (p: string, data: string): Promise<void> => {
                textFiles.set(p, data);
            },
            writeBinary: async (p: string, data: ArrayBuffer): Promise<void> => {
                diskFiles.set(p, data);
            }
        };
        const stateStore: SyncStateStore = new SyncStateStore(
            adapter as DataAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const loadSpy = vi.spyOn(stateStore, "load");
        const loadMetadataSpy = vi.spyOn(stateStore, "loadMetadata");

        const engine: SyncEngine = new SyncEngine(
            { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            {
                downloadFileWithMetadata: async (): Promise<DownloadedFile> => ({
                    content: encoder.encode("remote-diff").buffer,
                    etag: "e-rem-new",
                    mtime: t2
                }),
                ensureRemoteBaseDir: async (): Promise<void> => undefined,
                getRemoteTarget: (): string => targetUrl,
                moveItem: async (): Promise<boolean> => true,
                statRemote: async (p: string): Promise<RemoteItem | null> => {
                    if (p === "Dir1" || p === "Dir2") {
                        return makeRemote(p, t1, 0, `e-${p}`, true);
                    }
                    if (p === "Conf/c1.md" || p === "Conf/c2.md") {
                        return makeRemote(p, t2, 11, "e-rem-new");
                    }
                    return null;
                },
                uploadFile: async (p: string, c: ArrayBuffer, m: number): Promise<RemoteItem> =>
                    makeRemote(p, m, c.byteLength, `e-${p}`)
            } as unknown as WebDavClient,
            stateStore,
            createWave2Settings()
        );

        const res: SyncResult = await engine.runTargetedSync([
            { isDirectory: true, oldPath: "Dir1", path: "Dir1New", timestamp: t2, type: "rename" },
            { isDirectory: true, oldPath: "Dir2", path: "Dir2New", timestamp: t2, type: "rename" },
            { isDirectory: false, path: "Conf/c1.md", timestamp: t2, type: "modify" },
            { isDirectory: false, path: "Conf/c2.md", timestamp: t2, type: "modify" }
        ]);
        expect(res.errors).toEqual([]);
        expect(loadMetadataSpy).toHaveBeenCalledTimes(1);
        expect(loadSpy).not.toHaveBeenCalled();
        expect(listCalls.filter((d: string) => d === "Conf")).toHaveLength(1);
        expect(stateStore.getRecord("Dir1New/Mid/leaf.md")?.etag).toBe("el1");
        expect(stateStore.getRecord("Dir2New/sub.md")?.etag).toBe("el2");
        expect(stateStore.getRecord("Dir1/Mid/leaf.md")).toBeUndefined();
        expect(stateStore.getRecord("Dir2/sub.md")).toBeUndefined();

        // T3d: walkLocal compacts multiple vanished folders in one O(N) pass while keeping surviving items
        const vanishAdapter: Partial<DataAdapter> = {
            exists: async (): Promise<boolean> => false,
            list: async (dir: string): Promise<ListedFiles> => {
                if (dir === "") {
                    return {
                        files: ["root.md"],
                        folders: ["Gone1", "Keep", "Gone2"]
                    };
                }
                if (dir === "Gone1" || dir === "Gone2") {
                    const enoent: Error & { code?: string } = new Error(`ENOENT: ${dir}`);
                    enoent.code = "ENOENT";
                    throw enoent;
                }
                if (dir === "Keep") {
                    return { files: ["Keep/ok.md"], folders: [] };
                }
                return { files: [], folders: [] };
            },
            stat: async (p: string): Promise<Stat | null> =>
                p.endsWith(".md")
                    ? { ctime: t1, mtime: t1, size: 3, type: "file" }
                    : { ctime: t1, mtime: t1, size: 0, type: "folder" }
        };
        const vanishEngine: SyncEngine = new SyncEngine(
            { adapter: vanishAdapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault,
            {} as WebDavClient,
            new SyncStateStore(vanishAdapter as DataAdapter, TEST_STATE_PATH, TEST_CONFIG_DIR),
            createWave2Settings()
        );
        const walkedAfterVanish: LocalItem[] = await vanishEngine.walkLocal();
        expect(walkedAfterVanish.map((i: LocalItem) => i.path).sort()).toEqual([
            "Keep",
            "Keep/ok.md",
            "root.md"
        ]);
    });

    it("tracks remoteTargetId drift and gates ETag pruning, chunked uploads, and range downloads by target capabilities", async () => {
        const stateFiles: Map<string, string> = new Map<string, string>();
        const localBinaries: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>();
        const localDirs: Set<string> = new Set<string>();
        const adapter: Partial<DataAdapter> = {
            exists: async (p: string): Promise<boolean> =>
                stateFiles.has(p) || localBinaries.has(p) || localDirs.has(p),
            list: async (dir: string): Promise<ListedFiles> => {
                if (dir === "" || dir === "/") {
                    return {
                        files: [...localBinaries.keys()].filter((k) => !k.includes("/")),
                        folders: [...localDirs]
                    };
                }
                return { files: [], folders: [] };
            },
            mkdir: async (p: string): Promise<void> => {
                if (p !== "" && !p.startsWith(TEST_CONFIG_DIR)) {
                    localDirs.add(p);
                }
            },
            read: async (p: string): Promise<string> => stateFiles.get(p) ?? "",
            readBinary: async (p: string): Promise<ArrayBuffer> =>
                localBinaries.get(p) ?? new ArrayBuffer(0),
            stat: async (p: string): Promise<Stat | null> => {
                const bin: ArrayBuffer | undefined = localBinaries.get(p);
                if (bin !== undefined) {
                    return { ctime: 1000, mtime: 2000, size: bin.byteLength, type: "file" };
                }
                const txt: string | undefined = stateFiles.get(p);
                if (txt !== undefined) {
                    return { ctime: 1000, mtime: 2000, size: txt.length, type: "file" };
                }
                return null;
            },
            write: async (p: string, data: string): Promise<void> => {
                stateFiles.set(p, data);
            },
            writeBinary: async (p: string, data: ArrayBuffer): Promise<void> => {
                localBinaries.set(p, data);
            }
        };
        const vault: Vault = { adapter: adapter as DataAdapter, configDir: TEST_CONFIG_DIR } as Vault;
        const sharedUrl: string = "https://shared.example.com/dav/Vault";
        const warnSpy = vi.spyOn(log, "warn").mockImplementation((): void => undefined);

        try {
            // 1. handleRemoteTargetDrift triggers on targetId change even when URL matches
            const driftStore: SyncStateStore = new SyncStateStore(
                adapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            driftStore.setRemoteTarget(sharedUrl);
            driftStore.setRemoteTargetId("webdav");
            driftStore.upsertRecord({
                etag: "e1",
                isDirectory: false,
                lastSyncTime: 1000,
                localMtime: 1000,
                path: "keep.md",
                remoteMtime: 1000,
                size: 4
            });
            const warnings: SyncLogEvent[] = [];
            expect(
                handleRemoteTargetDrift(driftStore, "", sharedUrl, warnings, "webdav", "nextcloud")
            ).toBe(false);
            expect(
                handleRemoteTargetDrift(
                    driftStore,
                    sharedUrl,
                    sharedUrl,
                    warnings,
                    "webdav",
                    "webdav"
                )
            ).toBe(false);
            expect(
                handleRemoteTargetDrift(
                    driftStore,
                    sharedUrl,
                    sharedUrl,
                    warnings,
                    "webdav",
                    "nextcloud"
                )
            ).toBe(true);
            expect(driftStore.getRecord("keep.md")).toBeUndefined();
            expect(driftStore.getRemoteTargetId()).toBe("nextcloud");

            // 2. Aborted initial runSync on "webdav" restores remoteTargetId to "nextcloud"
            stateFiles.clear();
            const abortStore: SyncStateStore = new SyncStateStore(
                adapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const abortDavClient: Partial<WebDavClient> = {
                ensureRemoteBaseDir: async (): Promise<void> => undefined,
                getCapabilities: (): Readonly<WebDavTargetCapabilities> =>
                    STANDARD_WEBDAV_TARGET.capabilities,
                getRemoteTarget: (): string => sharedUrl,
                getTargetId: (): WebDavTargetId => "webdav",
                walkRemote: async (): Promise<RemoteItem[]> => []
            };
            const abortEngine: SyncEngine = new SyncEngine(
                vault,
                abortDavClient as WebDavClient,
                abortStore,
                createWave2Settings({ serverTarget: "webdav" })
            );
            vi.spyOn(abortEngine, "executePlan").mockResolvedValueOnce({
                aborted: true,
                conflictsResolved: 0,
                deletedLocal: 0,
                deletedRemote: 0,
                downloaded: 0,
                errors: [],
                events: [],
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
                timestamp: 1000,
                uploaded: 0
            });
            const abortedResult: SyncResult = await abortEngine.runSync();
            expect(abortedResult.aborted).toBe(true);
            expect(abortStore.getRemoteTarget()).toBe("");
            expect(abortStore.getRemoteTargetId()).toBe("nextcloud");

            // 3. Initial runSync on "webdav" persists remoteTargetId: "webdav" and skips ETag pruning & reconcileDirectoryEtags
            stateFiles.clear();
            const davStore: SyncStateStore = new SyncStateStore(
                adapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const observedWalkOptions: RemoteWalkOptions[] = [];
            const davClient: Partial<WebDavClient> = {
                createDirectory: async (): Promise<void> => undefined,
                ensureRemoteBaseDir: async (): Promise<void> => undefined,
                getCapabilities: (): Readonly<WebDavTargetCapabilities> =>
                    STANDARD_WEBDAV_TARGET.capabilities,
                getRemoteTarget: (): string => sharedUrl,
                getTargetId: (): WebDavTargetId => "webdav",
                walkRemote: async (options?: RemoteWalkOptions): Promise<RemoteItem[]> => {
                    observedWalkOptions.push(options ?? {});
                    return [
                        {
                            etag: "dir-etag-1",
                            href: "/dav/Vault/Docs/",
                            isDirectory: true,
                            mtime: 1000,
                            path: "Docs",
                            size: 0
                        }
                    ];
                }
            };
            const davEngine: SyncEngine = new SyncEngine(
                vault,
                davClient as WebDavClient,
                davStore,
                createWave2Settings({ serverTarget: "webdav" })
            );
            const run1: SyncResult = await davEngine.runSync();
            expect(run1.errors).toEqual([]);
            expect(davStore.getRemoteTargetId()).toBe("webdav");
            expect(
                JSON.parse(stateFiles.get(TEST_STATE_PATH) ?? "{}") as Record<string, unknown>
            ).toMatchObject({ remoteTargetId: "webdav" });
            expect(davStore.getSyncsSinceFullWalk()).toBe(0);
            expect(observedWalkOptions[0]?.canPruneDirectory).toBeUndefined();
            // reconcileDirectoryEtags skipped -> directory record ETag remains empty
            expect(davStore.getRecord("Docs")?.etag ?? "").toBe("");

            // Second run on "webdav" still disables pruning even when syncsSinceFullWalk === 0
            const run2: SyncResult = await davEngine.runSync();
            expect(run2.errors).toEqual([]);
            expect(observedWalkOptions[1]?.canPruneDirectory).toBeUndefined();

            // 4. Switching "webdav" -> "nextcloud" on identical URL disables ETag pruning and resets state
            davStore.upsertRecord({
                etag: "stale-etag",
                isDirectory: false,
                lastSyncTime: 500,
                localMtime: 500,
                path: "stale.md",
                remoteMtime: 500,
                size: 1
            });
            await davStore.save();
            const ncWalkOptions: RemoteWalkOptions[] = [];
            const ncClient: Partial<WebDavClient> = {
                createDirectory: async (): Promise<void> => undefined,
                ensureRemoteBaseDir: async (): Promise<void> => undefined,
                getCapabilities: (): Readonly<WebDavTargetCapabilities> =>
                    NEXTCLOUD_TARGET.capabilities,
                getRemoteTarget: (): string => sharedUrl,
                getTargetId: (): WebDavTargetId => "nextcloud",
                walkRemote: async (options?: RemoteWalkOptions): Promise<RemoteItem[]> => {
                    ncWalkOptions.push(options ?? {});
                    return [
                        {
                            etag: "dir-etag-1",
                            href: "/remote.php/dav/files/alice/Vault/Docs/",
                            isDirectory: true,
                            mtime: 1000,
                            path: "Docs",
                            size: 0
                        }
                    ];
                }
            };
            const ncEngine: SyncEngine = new SyncEngine(
                vault,
                ncClient as WebDavClient,
                davStore,
                createWave2Settings({ serverTarget: "nextcloud" })
            );
            const switchRes: SyncResult = await ncEngine.runSync();
            expect(switchRes.errors).toEqual([]);
            expect(ncWalkOptions[0]?.canPruneDirectory).toBeUndefined();
            expect(switchRes.events.some((ev) => ev.message?.includes("target changed"))).toBe(
                true
            );
            expect(davStore.getRemoteTargetId()).toBe("nextcloud");
            expect(davStore.getRecord("stale.md")).toBeUndefined();
            expect(
                Object.hasOwn(
                    JSON.parse(stateFiles.get(TEST_STATE_PATH) ?? "{}") as Record<string, unknown>,
                    "remoteTargetId"
                )
            ).toBe(false);
            expect(davStore.getRecord("Docs")?.etag).toBe("dir-etag-1");

            // Next run on "nextcloud" with matching target enables pruning
            await ncEngine.runSync();
            expect(typeof ncWalkOptions[1]?.canPruneDirectory).toBe("function");

            // 5. runTargetedSync persists initial remoteTargetId and triggers drift reset on targetId switch
            stateFiles.clear();
            const targetedStore: SyncStateStore = new SyncStateStore(
                adapter as DataAdapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            localBinaries.set("hello.md", new Uint8Array([1, 2]).buffer);
            const targetedDavClient: Partial<WebDavClient> = {
                ensureRemoteBaseDir: async (): Promise<void> => undefined,
                getCapabilities: (): Readonly<WebDavTargetCapabilities> =>
                    STANDARD_WEBDAV_TARGET.capabilities,
                getRemoteTarget: (): string => sharedUrl,
                getTargetId: (): WebDavTargetId => "webdav",
                statRemote: async (): Promise<RemoteItem | null> => null,
                uploadFile: async (p: string): Promise<RemoteItem> => ({
                    etag: "u1",
                    href: `/dav/Vault/${p}`,
                    isDirectory: false,
                    mtime: 2000,
                    path: p,
                    size: 2
                })
            };
            const targetedDavEngine: SyncEngine = new SyncEngine(
                vault,
                targetedDavClient as WebDavClient,
                targetedStore,
                createWave2Settings({ serverTarget: "webdav" })
            );
            await targetedDavEngine.runTargetedSync([
                { isDirectory: false, path: "hello.md", timestamp: 2000, type: "create" }
            ]);
            expect(targetedStore.getRemoteTargetId()).toBe("webdav");
            expect(targetedStore.getRecord("hello.md")).toBeDefined();

            const targetedNcClient: Partial<WebDavClient> = {
                ...targetedDavClient,
                getCapabilities: (): Readonly<WebDavTargetCapabilities> =>
                    NEXTCLOUD_TARGET.capabilities,
                getTargetId: (): WebDavTargetId => "nextcloud"
            };
            const targetedNcEngine: SyncEngine = new SyncEngine(
                vault,
                targetedNcClient as WebDavClient,
                targetedStore,
                createWave2Settings({ serverTarget: "nextcloud" })
            );
            localBinaries.set("second.md", new Uint8Array([3]).buffer);
            const targetedSwitch: SyncResult = await targetedNcEngine.runTargetedSync([
                { isDirectory: false, path: "second.md", timestamp: 3000, type: "create" }
            ]);
            expect(
                targetedSwitch.events.some((ev) => ev.message?.includes("target changed"))
            ).toBe(true);
            expect(targetedStore.getRemoteTargetId()).toBe("nextcloud");
            expect(targetedStore.getRecord("hello.md")).toBeUndefined();

            // 6. Transfer routing: "webdav" uses uploadFile above chunkingThresholdMB; "nextcloud" uses uploadFileChunked;
            // supportsRangeDownload: false skips downloadFileChunked; large-upload transfer gate still serializes on "webdav"
            const largeBuf: ArrayBuffer = new Uint8Array(1024 * 1024 + 32).buffer;
            localBinaries.set("big.bin", largeBuf);
            const localMap: Map<string, LocalItem> = new Map<string, LocalItem>([
                ["big.bin", { ctime: 1000, isDirectory: false, mtime: 2000, path: "big.bin", size: largeBuf.byteLength }]
            ]);

            const davUploadSpy = vi.fn(
                async (p: string): Promise<RemoteItem> => ({
                    etag: "big-dav",
                    href: `/dav/Vault/${p}`,
                    isDirectory: false,
                    mtime: 2000,
                    path: p,
                    size: largeBuf.byteLength
                })
            );
            const davChunkedSpy = vi.fn();
            const transferDavEngine: SyncEngine = new SyncEngine(
                vault,
                {
                    getCapabilities: (): Readonly<WebDavTargetCapabilities> =>
                        STANDARD_WEBDAV_TARGET.capabilities,
                    getTargetId: (): WebDavTargetId => "webdav",
                    uploadFile: davUploadSpy,
                    uploadFileChunked: davChunkedSpy
                } as unknown as WebDavClient,
                targetedStore,
                createWave2Settings({ chunkingThresholdMB: 1, serverTarget: "webdav" })
            );
            await transferDavEngine.executeUpload("big.bin", localMap, 2000);
            expect(davUploadSpy).toHaveBeenCalledTimes(1);
            expect(davChunkedSpy).not.toHaveBeenCalled();

            // Verify large direct PUT on "webdav" still serializes against another upload via transferGate
            localBinaries.set("small.bin", new Uint8Array([9]).buffer);
            const gateEvents: string[] = [];
            let markLargeStarted: () => void = (): void => undefined;
            const largeStarted: Promise<void> = new Promise<void>((resolve) => {
                markLargeStarted = resolve;
            });
            let releaseLarge: () => void = (): void => undefined;
            const gatedUploadSpy = vi.fn(
                async (p: string, content: ArrayBuffer): Promise<RemoteItem> => {
                    gateEvents.push(`start:${p}`);
                    if (p === "big.bin") {
                        markLargeStarted();
                        await new Promise<void>((resolve) => {
                            releaseLarge = resolve;
                        });
                    }
                    gateEvents.push(`end:${p}`);
                    return {
                        etag: `e-${p}`,
                        href: `/dav/Vault/${p}`,
                        isDirectory: false,
                        mtime: 2000,
                        path: p,
                        size: content.byteLength
                    };
                }
            );
            const gatedEngine: SyncEngine = new SyncEngine(
                vault,
                {
                    getCapabilities: (): Readonly<WebDavTargetCapabilities> =>
                        STANDARD_WEBDAV_TARGET.capabilities,
                    getTargetId: (): WebDavTargetId => "webdav",
                    uploadFile: gatedUploadSpy
                } as unknown as WebDavClient,
                targetedStore,
                createWave2Settings({ chunkingThresholdMB: 1, serverTarget: "webdav" })
            );
            const bothMap: Map<string, LocalItem> = new Map<string, LocalItem>([
                ["big.bin", { ctime: 1000, isDirectory: false, mtime: 2000, path: "big.bin", size: largeBuf.byteLength }],
                ["small.bin", { ctime: 1000, isDirectory: false, mtime: 2000, path: "small.bin", size: 1 }]
            ]);
            const pLarge: Promise<number> = gatedEngine.executeUpload("big.bin", bothMap, 2000);
            await largeStarted;
            const pSmall: Promise<number> = gatedEngine.executeUpload("small.bin", bothMap, 2000);
            await Promise.resolve();
            await Promise.resolve();
            expect(gateEvents).toEqual(["start:big.bin"]);
            releaseLarge();
            await Promise.all([pLarge, pSmall]);
            expect(gateEvents).toEqual([
                "start:big.bin",
                "end:big.bin",
                "start:small.bin",
                "end:small.bin"
            ]);

            // Nextcloud still routes large uploads through uploadFileChunked
            const ncUploadSpy = vi.fn();
            const ncChunkedSpy = vi.fn(
                async (p: string): Promise<RemoteItem> => ({
                    etag: "big-nc",
                    href: `/remote.php/dav/files/alice/Vault/${p}`,
                    isDirectory: false,
                    mtime: 2000,
                    path: p,
                    size: largeBuf.byteLength
                })
            );
            const transferNcEngine: SyncEngine = new SyncEngine(
                vault,
                {
                    getCapabilities: (): Readonly<WebDavTargetCapabilities> =>
                        NEXTCLOUD_TARGET.capabilities,
                    getTargetId: (): WebDavTargetId => "nextcloud",
                    uploadFile: ncUploadSpy,
                    uploadFileChunked: ncChunkedSpy
                } as unknown as WebDavClient,
                targetedStore,
                createWave2Settings({ chunkingThresholdMB: 1, serverTarget: "nextcloud" })
            );
            await transferNcEngine.executeUpload("big.bin", localMap, 2000);
            expect(ncChunkedSpy).toHaveBeenCalledTimes(1);
            expect(ncUploadSpy).not.toHaveBeenCalled();

            // supportsRangeDownload: false skips downloadFileChunked
            const noRangeDlSpy = vi.fn(
                async (): Promise<DownloadedFile> => ({
                    content: new Uint8Array([1, 2, 3]).buffer,
                    etag: "nr-1",
                    mtime: 2000
                })
            );
            const noRangeChunkedDlSpy = vi.fn();
            const noRangeEngine: SyncEngine = new SyncEngine(
                vault,
                {
                    downloadFileChunked: noRangeChunkedDlSpy,
                    downloadFileWithMetadata: noRangeDlSpy,
                    getCapabilities: (): Readonly<WebDavTargetCapabilities> => ({
                        ...STANDARD_WEBDAV_TARGET.capabilities,
                        supportsRangeDownload: false
                    }),
                    getTargetId: (): WebDavTargetId => "webdav"
                } as unknown as WebDavClient,
                targetedStore,
                createWave2Settings({ serverTarget: "webdav" })
            );
            const bigRemoteMap: Map<string, RemoteItem> = new Map<string, RemoteItem>([
                [
                    "huge.bin",
                    {
                        etag: "nr-1",
                        href: "/dav/Vault/huge.bin",
                        isDirectory: false,
                        mtime: 2000,
                        path: "huge.bin",
                        size: 6 * 1024 * 1024
                    }
                ]
            ]);
            await noRangeEngine.executeDownload("huge.bin", bigRemoteMap, 2000);
            expect(noRangeDlSpy).toHaveBeenCalledTimes(1);
            expect(noRangeChunkedDlSpy).not.toHaveBeenCalled();
        } finally {
            warnSpy.mockRestore();
        }
    });

    it("emits non-blocking pre-upload quota warning in executePlan() and handles capability, bounds, errors, and abort cleanly", async () => {
        const warnSpy = vi
            .spyOn(log, "warn")
            .mockImplementation((): void => undefined);
        const debugSpy = vi
            .spyOn(log, "debug")
            .mockImplementation((): void => undefined);

        try {
            const createQuotaTestEngine = (
                clientOverrides: Partial<WebDavClient>,
                settingsOverrides: Partial<VaultDavSettings> = {}
            ): {
                engine: SyncEngine;
                localBinaries: Map<string, ArrayBuffer>;
                stateStore: SyncStateStore;
            } => {
                const stateFiles: Map<string, string> = new Map<string, string>();
                const localBinaries: Map<string, ArrayBuffer> = new Map<
                    string,
                    ArrayBuffer
                >();
                const adapter: Partial<DataAdapter> = {
                    exists: async (p: string): Promise<boolean> =>
                        stateFiles.has(p) || localBinaries.has(p),
                    list: async (): Promise<ListedFiles> => ({
                        files: Array.from(localBinaries.keys()),
                        folders: []
                    }),
                    mkdir: async (): Promise<void> => undefined,
                    read: async (p: string): Promise<string> =>
                        stateFiles.get(p) ?? "",
                    readBinary: async (p: string): Promise<ArrayBuffer> =>
                        localBinaries.get(p) ?? new ArrayBuffer(0),
                    stat: async (p: string): Promise<Stat | null> => {
                        const buf: ArrayBuffer | undefined =
                            localBinaries.get(p);
                        if (buf !== undefined) {
                            return {
                                ctime: 1000,
                                mtime: 2000,
                                size: buf.byteLength,
                                type: "file"
                            };
                        }
                        if (stateFiles.has(p)) {
                            return {
                                ctime: 1000,
                                mtime: 2000,
                                size: stateFiles.get(p)?.length ?? 0,
                                type: "file"
                            };
                        }
                        return null;
                    },
                    write: async (p: string, data: string): Promise<void> => {
                        stateFiles.set(p, data);
                    }
                };
                const vault: Vault = {
                    adapter: adapter as DataAdapter,
                    configDir: ".obsidian"
                } as unknown as Vault;
                const stateStore: SyncStateStore = new SyncStateStore(
                    adapter as DataAdapter,
                    ".obsidian/plugins/vaultdav/sync-state.json",
                    ".obsidian"
                );
                const settings: VaultDavSettings = {
                    appPasswordSecret: "vaultdav-app-password",
                    chunkSizeMB: 10,
                    chunkingThresholdMB: 90,
                    conflictStrategy: "keep_both",
                    enableRealtimeSync: false,
                    ignorePatterns: "",
                    massDeleteFileThreshold: 50,
                    massDeletePercentThreshold: 10,
                    maxFileSizeMB: 0,
                    pauseAutoSyncOnLowBattery: false,
                    realtimeDebounceSeconds: 5,
                    remoteBaseDir: "Vault",
                    resumeSyncCooldownSeconds: 60,
                    serverTarget: "nextcloud",
                    startupSyncDelaySeconds: 5,
                    syncConfigAppearance: false,
                    syncConfigCoreSettings: false,
                    syncConfigPluginList: false,
                    syncDirection: "bidirectional",
                    syncInterval: 0,
                    syncLogRetentionDays: 30,
                    syncOnReconnect: false,
                    syncOnResume: false,
                    syncOnStartup: false,
                    syncOnlyOnWifi: false,
                    url: "https://cloud.example.com",
                    username: "alice",
                    ...settingsOverrides
                };
                const baseClient: Partial<WebDavClient> = {
                    getCapabilities: (): Readonly<WebDavTargetCapabilities> =>
                        NEXTCLOUD_TARGET.capabilities,
                    getTargetId: (): WebDavTargetId => "nextcloud",
                    uploadFile: async (
                        p: string,
                        content: ArrayBuffer
                    ): Promise<RemoteItem> => ({
                        etag: `etag-${p}`,
                        href: `/remote.php/dav/files/alice/Vault/${p}`,
                        isDirectory: false,
                        mtime: 2000,
                        path: p,
                        size: content.byteLength
                    }),
                    ...clientOverrides
                };
                const engine: SyncEngine = new SyncEngine(
                    vault,
                    baseClient as WebDavClient,
                    stateStore,
                    settings
                );
                return { engine, localBinaries, stateStore };
            };

            // 1. Warns non-blockingly when plannedUploadBytes > availableBytes, increments summary.warnings, and still uploads
            const quotaSpy = vi.fn(
                async (): Promise<RemoteQuotaInfo | null> => ({
                    availableBytes: 1024,
                    usedBytes: 2048
                })
            );
            const fx1 = createQuotaTestEngine({ getQuota: quotaSpy });
            fx1.localBinaries.set("a.bin", new Uint8Array(1000).buffer);
            fx1.localBinaries.set("b.bin", new Uint8Array(500).buffer);
            const localItems1: LocalItem[] = [
                {
                    ctime: 1000,
                    isDirectory: false,
                    mtime: 2000,
                    path: "a.bin",
                    size: 1000
                },
                {
                    ctime: 1000,
                    isDirectory: false,
                    mtime: 2000,
                    path: "b.bin",
                    size: 500
                }
            ];
            const plan1: SyncPlan = {
                actions: [
                    { depth: 1, isDirectory: false, path: "a.bin", type: "upload" },
                    { depth: 1, isDirectory: false, path: "b.bin", type: "upload" }
                ],
                timestamp: 3000,
                warnings: []
            };
            const res1: SyncResult = await fx1.engine.executePlan(
                plan1,
                localItems1,
                []
            );
            expect(quotaSpy).toHaveBeenCalledTimes(1);
            expect(res1.uploaded).toBe(2);
            expect(res1.errors).toEqual([]);
            expect(res1.summary.warnings).toBe(1);
            const expectedWarning: string =
                "Planned upload size exceeds reported Nextcloud available quota (1.5 KB planned, 1.0 KB available).";
            expect(res1.events[0]).toEqual({
                kind: "warning",
                message: expectedWarning
            });
            expect(warnSpy).toHaveBeenCalledWith(expectedWarning);

            // 2. Exact 0 availableBytes warns cleanly; equal size (planned === available) and unlimited (null) do not warn
            const fxZero = createQuotaTestEngine({
                getQuota: async (): Promise<RemoteQuotaInfo | null> => ({
                    availableBytes: 0,
                    usedBytes: 500
                })
            });
            fxZero.localBinaries.set("tiny.md", new Uint8Array(10).buffer);
            const resZero: SyncResult = await fxZero.engine.executePlan(
                {
                    actions: [
                        {
                            depth: 1,
                            isDirectory: false,
                            path: "tiny.md",
                            type: "upload"
                        }
                    ],
                    timestamp: 3000,
                    warnings: []
                },
                [
                    {
                        ctime: 1000,
                        isDirectory: false,
                        mtime: 2000,
                        path: "tiny.md",
                        size: 10
                    }
                ],
                []
            );
            expect(resZero.summary.warnings).toBe(1);
            expect(resZero.events[0]?.message).toBe(
                "Planned upload size exceeds reported Nextcloud available quota (10 B planned, 0 B available)."
            );

            for (const okQuota of [
                { availableBytes: 10, usedBytes: 0 },
                { availableBytes: null, usedBytes: 9999 },
                null
            ]) {
                const fxOk = createQuotaTestEngine({
                    getQuota: async (): Promise<RemoteQuotaInfo | null> =>
                        okQuota
                });
                fxOk.localBinaries.set("tiny.md", new Uint8Array(10).buffer);
                const resOk: SyncResult = await fxOk.engine.executePlan(
                    {
                        actions: [
                            {
                                depth: 1,
                                isDirectory: false,
                                path: "tiny.md",
                                type: "upload"
                            }
                        ],
                        timestamp: 3000,
                        warnings: []
                    },
                    [
                        {
                            ctime: 1000,
                            isDirectory: false,
                            mtime: 2000,
                            path: "tiny.md",
                            size: 10
                        }
                    ],
                    []
                );
                expect(resOk.uploaded).toBe(1);
                expect(resOk.summary.warnings).toBe(0);
            }

            // 3. Skips getQuota when no uploads, when all uploads exceed maxFileSizeMB, on webdav (supportsQuota: false), or when getQuota is absent on partial mock
            const skipSpy = vi.fn(
                async (): Promise<RemoteQuotaInfo | null> => ({
                    availableBytes: 0,
                    usedBytes: 0
                })
            );
            const fxNoUploads = createQuotaTestEngine({ getQuota: skipSpy });
            await fxNoUploads.engine.executePlan(
                { actions: [], timestamp: 3000, warnings: [] },
                [],
                []
            );
            expect(skipSpy).not.toHaveBeenCalled();

            const fxOversized = createQuotaTestEngine(
                { getQuota: skipSpy },
                { maxFileSizeMB: 1 }
            );
            const bigSize: number = 2 * 1024 * 1024;
            fxOversized.localBinaries.set("huge.bin", new Uint8Array(4).buffer);
            await fxOversized.engine.executePlan(
                {
                    actions: [
                        {
                            depth: 1,
                            isDirectory: false,
                            path: "huge.bin",
                            type: "upload"
                        }
                    ],
                    timestamp: 3000,
                    warnings: []
                },
                [
                    {
                        ctime: 1000,
                        isDirectory: false,
                        mtime: 2000,
                        path: "huge.bin",
                        size: bigSize
                    }
                ],
                []
            );
            expect(skipSpy).not.toHaveBeenCalled();

            const fxDav = createQuotaTestEngine(
                {
                    getCapabilities: (): Readonly<WebDavTargetCapabilities> =>
                        STANDARD_WEBDAV_TARGET.capabilities,
                    getQuota: skipSpy,
                    getTargetId: (): WebDavTargetId => "webdav"
                },
                { serverTarget: "webdav" }
            );
            fxDav.localBinaries.set("a.md", new Uint8Array(10).buffer);
            const resDav: SyncResult = await fxDav.engine.executePlan(
                {
                    actions: [
                        {
                            depth: 1,
                            isDirectory: false,
                            path: "a.md",
                            type: "upload"
                        }
                    ],
                    timestamp: 3000,
                    warnings: []
                },
                [
                    {
                        ctime: 1000,
                        isDirectory: false,
                        mtime: 2000,
                        path: "a.md",
                        size: 10
                    }
                ],
                []
            );
            expect(skipSpy).not.toHaveBeenCalled();
            expect(resDav.uploaded).toBe(1);

            const fxPartial = createQuotaTestEngine({});
            fxPartial.localBinaries.set("a.md", new Uint8Array(10).buffer);
            const resPartial: SyncResult = await fxPartial.engine.executePlan(
                {
                    actions: [
                        {
                            depth: 1,
                            isDirectory: false,
                            path: "a.md",
                            type: "upload"
                        }
                    ],
                    timestamp: 3000,
                    warnings: []
                },
                [
                    {
                        ctime: 1000,
                        isDirectory: false,
                        mtime: 2000,
                        path: "a.md",
                        size: 10
                    }
                ],
                []
            );
            expect(resPartial.uploaded).toBe(1);
            expect(resPartial.summary.warnings).toBe(0);

            // 4. Non-cancel getQuota error logs debug and continues uploads
            debugSpy.mockClear();
            const fxErr = createQuotaTestEngine({
                getQuota: async (): Promise<RemoteQuotaInfo | null> => {
                    throw new Error("Quota HTTP 500");
                }
            });
            fxErr.localBinaries.set("a.md", new Uint8Array(10).buffer);
            const resErr: SyncResult = await fxErr.engine.executePlan(
                {
                    actions: [
                        {
                            depth: 1,
                            isDirectory: false,
                            path: "a.md",
                            type: "upload"
                        }
                    ],
                    timestamp: 3000,
                    warnings: []
                },
                [
                    {
                        ctime: 1000,
                        isDirectory: false,
                        mtime: 2000,
                        path: "a.md",
                        size: 10
                    }
                ],
                []
            );
            expect(debugSpy).toHaveBeenCalledWith(
                "Pre-upload quota check failed:",
                expect.any(Error)
            );
            expect(resErr.uploaded).toBe(1);
            expect(resErr.summary.warnings).toBe(0);
            expect(resErr.errors).toEqual([]);

            // 5. Abort / SyncCancelledError during getQuota cancels cleanly before transfers and saves checkpoint
            const abortController: AbortController = new AbortController();
            const uploadAfterAbort = vi.fn();
            const fxAbort = createQuotaTestEngine({
                getQuota: async (): Promise<RemoteQuotaInfo | null> => {
                    abortController.abort();
                    throw new SyncCancelledError();
                },
                uploadFile: uploadAfterAbort
            });
            fxAbort.localBinaries.set("a.md", new Uint8Array(10).buffer);
            const saveSpy = vi.spyOn(fxAbort.stateStore, "save");
            const resAbort: SyncResult = await fxAbort.engine.executePlan(
                {
                    actions: [
                        {
                            depth: 1,
                            isDirectory: false,
                            path: "a.md",
                            type: "upload"
                        }
                    ],
                    timestamp: 3000,
                    warnings: []
                },
                [
                    {
                        ctime: 1000,
                        isDirectory: false,
                        mtime: 2000,
                        path: "a.md",
                        size: 10
                    }
                ],
                [],
                [],
                abortController.signal
            );
            expect(resAbort.cancelled).toBe(true);
            expect(uploadAfterAbort).not.toHaveBeenCalled();
            expect(saveSpy).toHaveBeenCalled();
        } finally {
            warnSpy.mockRestore();
            debugSpy.mockRestore();
        }
    });

    it("propagates remoteFileId across ETag pruner, noop backfill, transfers, conflicts, and targeted sync without triggering false remote modifications", async () => {
        const encoder: TextEncoder = new TextEncoder();
        const t1: number = 1728928291000;
        const t2: number = t1 + 5000;

        // 1. isRemoteModified() ignores remoteFileId-only changes (Nextcloud occ files:scan)
        const scannedRemote: RemoteItem = {
            ...makeRemote("Notes/Scan.md", t1, 10, "etag-1"),
            remoteFileId: "new-id-999"
        };
        const priorState: SyncStateRecord = {
            etag: "etag-1",
            isDirectory: false,
            lastSyncTime: t1,
            localMtime: t1,
            path: "Notes/Scan.md",
            remoteFileId: "old-id-111",
            remoteMtime: t1,
            size: 10
        };
        expect(isRemoteModified(scannedRemote, priorState)).toBe(false);

        // 2. createDirectoryPruner preserves sanitized remoteFileId on non-directory pruned items
        const pruner = createDirectoryPruner(
            {
                Notes: {
                    etag: "dir-etag-1",
                    isDirectory: true,
                    lastSyncTime: t1,
                    localMtime: t1,
                    path: "Notes",
                    remoteMtime: t1,
                    size: 0
                },
                "Notes/Sub": {
                    etag: "sub-etag-1",
                    isDirectory: true,
                    lastSyncTime: t1,
                    localMtime: t1,
                    path: "Notes/Sub",
                    remoteFileId: "dir-ignored",
                    remoteMtime: t1,
                    size: 0
                },
                "Notes/Sub/A.md": {
                    etag: "file-etag-1",
                    isDirectory: false,
                    lastSyncTime: t1,
                    localMtime: t1,
                    path: "Notes/Sub/A.md",
                    remoteFileId: "id-555",
                    remoteMtime: t1,
                    size: 20
                }
            },
            TEST_CONFIG_DIR
        );
        const pruned: RemoteItem[] | null = pruner(
            makeRemote("Notes", t1, 0, "dir-etag-1", true)
        );
        expect(pruned).not.toBeNull();
        expect(
            pruned?.find((item: RemoteItem) => item.path === "Notes/Sub/A.md")
                ?.remoteFileId
        ).toBe("id-555");
        expect(
            pruned?.find((item: RemoteItem) => item.path === "Notes/Sub")
                ?.remoteFileId
        ).toBeUndefined();

        // 3. noop refresh backfills remoteFileId on legacy records and updates changed IDs without transferring bytes
        const localBinaries: Map<string, ArrayBuffer> = new Map<
            string,
            ArrayBuffer
        >();
        const localMtimes: Map<string, number> = new Map<string, number>();
        const textFiles: Map<string, string> = new Map<string, string>();
        const adapter: DataAdapter = {
            exists: async (p: string): Promise<boolean> =>
                localBinaries.has(p) || textFiles.has(p),
            list: async (): Promise<ListedFiles> => ({ files: [], folders: [] }),
            mkdir: async (): Promise<void> => undefined,
            read: async (p: string): Promise<string> => textFiles.get(p) ?? "",
            readBinary: async (p: string): Promise<ArrayBuffer> => {
                const buf: ArrayBuffer | undefined = localBinaries.get(p);
                if (buf === undefined) {
                    throw new Error(`Missing local binary: ${p}`);
                }
                return buf;
            },
            remove: async (p: string): Promise<void> => {
                localBinaries.delete(p);
                localMtimes.delete(p);
            },
            rename: async (src: string, dst: string): Promise<void> => {
                const buf: ArrayBuffer | undefined = localBinaries.get(src);
                if (buf !== undefined) {
                    localBinaries.set(dst, buf);
                    localBinaries.delete(src);
                    localMtimes.set(dst, localMtimes.get(src) ?? t1);
                    localMtimes.delete(src);
                }
            },
            rmdir: async (): Promise<void> => undefined,
            stat: async (p: string): Promise<Stat | null> => {
                const buf: ArrayBuffer | undefined = localBinaries.get(p);
                if (buf !== undefined) {
                    const mtime: number = localMtimes.get(p) ?? t1;
                    return {
                        ctime: mtime,
                        mtime,
                        size: buf.byteLength,
                        type: "file"
                    };
                }
                const txt: string | undefined = textFiles.get(p);
                if (txt !== undefined) {
                    return { ctime: t1, mtime: t1, size: txt.length, type: "file" };
                }
                return null;
            },
            write: async (p: string, data: string): Promise<void> => {
                textFiles.set(p, data);
            },
            writeBinary: async (
                p: string,
                data: ArrayBuffer,
                opts?: { mtime?: number }
            ): Promise<void> => {
                localBinaries.set(p, data);
                localMtimes.set(p, opts?.mtime ?? t2);
            }
        } as unknown as DataAdapter;
        const vault: Vault = {
            adapter,
            configDir: TEST_CONFIG_DIR
        } as unknown as Vault;
        const stateStore: SyncStateStore = new SyncStateStore(
            adapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        stateStore.upsertRecord({
            etag: "etag-legacy",
            isDirectory: false,
            lastSyncTime: t1,
            localMtime: t1,
            path: "Legacy.md",
            remoteMtime: t1,
            size: 5
        });
        const downloadMock = vi.fn(
            async (): Promise<DownloadedFile> => ({
                content: encoder.encode("remote-bytes").buffer,
                etag: "etag-dl",
                mtime: t2
            })
        );
        const uploadMock = vi.fn(
            async (p: string, content: ArrayBuffer): Promise<RemoteItem> => ({
                etag: "etag-up",
                href: `/remote.php/dav/files/alice/Vault/${p}`,
                isDirectory: false,
                mtime: t2,
                path: p,
                size: content.byteLength
            })
        );
        const statRemoteMock = vi.fn(async (): Promise<RemoteItem | null> => null);
        const moveItemMock = vi.fn(async (): Promise<boolean> => true);
        const mockClient: WebDavClient = {
            createDirectory: vi.fn(async (): Promise<void> => undefined),
            deleteItem: vi.fn(async (): Promise<void> => undefined),
            downloadFile: vi.fn(async (): Promise<ArrayBuffer> => new ArrayBuffer(0)),
            downloadFileChunked: vi.fn(
                async (): Promise<ArrayBuffer> => new ArrayBuffer(0)
            ),
            downloadFileWithMetadata: downloadMock,
            ensureRemoteBaseDir: vi.fn(async (): Promise<void> => undefined),
            getCapabilities: (): Readonly<WebDavTargetCapabilities> =>
                NEXTCLOUD_TARGET.capabilities,
            getRemoteTarget: (): string =>
                "https://cloud.example.com/remote.php/dav/files/alice/Vault",
            getTargetId: (): WebDavTargetId => "nextcloud",
            moveItem: moveItemMock,
            statRemote: statRemoteMock,
            uploadFile: uploadMock,
            uploadFileChunked: uploadMock,
            walkRemote: vi.fn(async (): Promise<RemoteItem[]> => [])
        } as unknown as WebDavClient;
        const settings: VaultDavSettings = {
            appPasswordSecret: "vaultdav-secret",
            chunkSizeMB: 10,
            chunkingThresholdMB: 90,
            conflictStrategy: "keep_both",
            enableRealtimeSync: false,
            ignorePatterns: "",
            massDeleteFileThreshold: 50,
            massDeletePercentThreshold: 10,
            maxFileSizeMB: 0,
            pauseAutoSyncOnLowBattery: false,
            realtimeDebounceSeconds: 5,
            remoteBaseDir: "Vault",
            resumeSyncCooldownSeconds: 60,
            serverTarget: "nextcloud",
            startupSyncDelaySeconds: 5,
            syncConfigAppearance: false,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false,
            syncDirection: "bidirectional",
            syncInterval: 0,
            syncLogRetentionDays: 30,
            syncOnReconnect: false,
            syncOnResume: false,
            syncOnStartup: false,
            syncOnlyOnWifi: false,
            url: "https://cloud.example.com",
            username: "alice"
        };
        const engine: SyncEngine = new SyncEngine(
            vault,
            mockClient,
            stateStore,
            settings
        );

        const noopPlan: SyncPlan = {
            actions: [
                { depth: 1, isDirectory: false, path: "Legacy.md", type: "noop" }
            ],
            timestamp: t2,
            warnings: []
        };
        await engine.executePlan(
            noopPlan,
            [makeLocal("Legacy.md", t1, 5)],
            [
                {
                    ...makeRemote("Legacy.md", t1, 5, "etag-legacy"),
                    remoteFileId: "backfilled-42"
                }
            ]
        );
        expect(stateStore.getRecord("Legacy.md")?.remoteFileId).toBe(
            "backfilled-42"
        );
        // Subsequent noop refresh updates changed remoteFileId (occ files:scan) with zero transfers
        await engine.executePlan(
            noopPlan,
            [makeLocal("Legacy.md", t1, 5)],
            [
                {
                    ...makeRemote("Legacy.md", t1, 5, "etag-legacy"),
                    remoteFileId: "rescanned-99"
                }
            ]
        );
        expect(stateStore.getRecord("Legacy.md")?.remoteFileId).toBe(
            "rescanned-99"
        );
        expect(downloadMock).not.toHaveBeenCalled();
        expect(uploadMock).not.toHaveBeenCalled();

        // 4. executeDownload persists remoteFileId
        const dlRemoteMap: Map<string, RemoteItem> = new Map<string, RemoteItem>([
            [
                "Down.md",
                {
                    ...makeRemote("Down.md", t2, 12, "etag-dl"),
                    remoteFileId: "dl-id-77"
                }
            ]
        ]);
        await engine.executeDownload("Down.md", dlRemoteMap, t2);
        expect(stateStore.getRecord("Down.md")?.remoteFileId).toBe("dl-id-77");

        // 5. executeUpload preserves existing remoteMap remoteFileId when upload response omits it, and prefers uploadItem.remoteFileId when present
        localBinaries.set("Up.md", encoder.encode("local-v2").buffer);
        localMtimes.set("Up.md", t2);
        const upLocalMap: Map<string, LocalItem> = new Map<string, LocalItem>([
            ["Up.md", makeLocal("Up.md", t2, 8)]
        ]);
        const upRemoteMap: Map<string, RemoteItem> = new Map<string, RemoteItem>([
            [
                "Up.md",
                {
                    ...makeRemote("Up.md", t1, 5, "etag-old"),
                    remoteFileId: "existing-up-88"
                }
            ]
        ]);
        await engine.executeUpload("Up.md", upLocalMap, t2, 1, 1, upRemoteMap);
        expect(stateStore.getRecord("Up.md")?.remoteFileId).toBe("existing-up-88");

        // Real WebDavClient uploadFile with HTTP OC-FileId header does NOT mix composite oc:id header into remoteFileId
        const reqSpy = vi.spyOn(obsidian, "requestUrl");
        try {
            const realClient: WebDavClient = new WebDavClient(
                {
                    appPassword: "pass",
                    chunkSizeMB: 10,
                    chunkingThresholdMB: 90,
                    remoteBaseDir: "Vault",
                    url: "https://cloud.example.com",
                    username: "alice"
                },
                0
            );
            reqSpy.mockReturnValueOnce(
                Object.assign(
                    Promise.resolve({
                        arrayBuffer: new ArrayBuffer(0),
                        headers: {
                            ETag: '"put-etag-1"',
                            "OC-FileId": "00000123oc99999999"
                        },
                        json: {},
                        status: 201,
                        text: ""
                    }),
                    {
                        arrayBuffer: Promise.resolve(new ArrayBuffer(0)),
                        json: Promise.resolve({}),
                        text: Promise.resolve("")
                    }
                ) as RequestUrlResponsePromise
            );
            const putResult: RemoteItem = await realClient.uploadFile(
                "Fresh.md",
                encoder.encode("hello").buffer,
                t2
            );
            expect(putResult.remoteFileId).toBeUndefined();
        } finally {
            reqSpy.mockRestore();
        }

        // 6. Conflict resolutions preserve remoteFileId (identical, keep_both main file, interactive keep_remote/keep_local/merge)
        const sameBytes: ArrayBuffer = encoder.encode("same-body").buffer;
        localBinaries.set("Identical.md", sameBytes);
        localMtimes.set("Identical.md", t2);
        downloadMock.mockResolvedValueOnce({
            content: sameBytes,
            etag: "etag-same",
            mtime: t2
        });
        await engine.executeConflict(
            { depth: 1, isDirectory: false, path: "Identical.md", type: "conflict" },
            new Map([["Identical.md", makeLocal("Identical.md", t2, sameBytes.byteLength)]]),
            new Map([
                [
                    "Identical.md",
                    {
                        ...makeRemote("Identical.md", t2, sameBytes.byteLength, "etag-same"),
                        remoteFileId: "conf-same-1"
                    }
                ]
            ]),
            new Set(["Identical.md"]),
            t2
        );
        expect(stateStore.getRecord("Identical.md")?.remoteFileId).toBe("conf-same-1");

        const localDiff: ArrayBuffer = encoder.encode("local-diff").buffer;
        const remoteDiff: ArrayBuffer = encoder.encode("remote-diff").buffer;
        localBinaries.set("Both.md", localDiff);
        localMtimes.set("Both.md", t2);
        downloadMock.mockResolvedValueOnce({
            content: remoteDiff,
            etag: "etag-both",
            mtime: t2
        });
        const bothOutcome = await engine.executeConflict(
            { depth: 1, isDirectory: false, path: "Both.md", type: "conflict" },
            new Map([["Both.md", makeLocal("Both.md", t2, localDiff.byteLength)]]),
            new Map([
                [
                    "Both.md",
                    {
                        ...makeRemote("Both.md", t2, remoteDiff.byteLength, "etag-both"),
                        remoteFileId: "conf-main-2"
                    }
                ]
            ]),
            new Set(["Both.md"]),
            t2
        );
        expect(stateStore.getRecord("Both.md")?.remoteFileId).toBe("conf-main-2");
        expect(bothOutcome?.conflictCopyPath).toBeDefined();
        if (bothOutcome?.conflictCopyPath !== undefined) {
            expect(
                stateStore.getRecord(bothOutcome.conflictCopyPath)?.remoteFileId
            ).toBeUndefined();
        }

        // Interactive keep_remote and keep_local preserve main file remoteFileId
        const interactiveDecisions: ConflictResolutionDecision[] = [
            { choice: "keep_remote" },
            { choice: "keep_local" }
        ];
        const interactiveEngine: SyncEngine = new SyncEngine(
            vault,
            mockClient,
            stateStore,
            { ...settings, conflictStrategy: "interactive" },
            null,
            null,
            null,
            async (): Promise<ConflictResolutionDecision> =>
                interactiveDecisions.shift() ?? { choice: "keep_both" }
        );
        for (const [fileName, expectedId] of [
            ["KeepRemote.md", "conf-kr-3"],
            ["KeepLocal.md", "conf-kl-4"]
        ] as const) {
            localBinaries.set(fileName, localDiff);
            localMtimes.set(fileName, t2);
            downloadMock.mockResolvedValueOnce({
                content: remoteDiff,
                etag: "etag-int",
                mtime: t2
            });
            await interactiveEngine.executeConflict(
                { depth: 1, isDirectory: false, path: fileName, type: "conflict" },
                new Map([[fileName, makeLocal(fileName, t2, localDiff.byteLength)]]),
                new Map([
                    [
                        fileName,
                        {
                            ...makeRemote(fileName, t2, remoteDiff.byteLength, "etag-int"),
                            remoteFileId: expectedId
                        }
                    ]
                ]),
                new Set([fileName]),
                t2
            );
            expect(stateStore.getRecord(fileName)?.remoteFileId).toBe(expectedId);
        }

        // 7. Targeted sync preserves remoteFileId in isMetadataEqual branch and atomic MOVE
        const metaBytes: ArrayBuffer = encoder.encode("equal").buffer;
        localBinaries.set("Equal.md", metaBytes);
        localMtimes.set("Equal.md", t2);
        statRemoteMock.mockResolvedValueOnce({
            ...makeRemote("Equal.md", t2, metaBytes.byteLength, "etag-eq"),
            remoteFileId: "targeted-eq-5"
        });
        await stateStore.save();
        await engine.runTargetedSync([
            { isDirectory: false, path: "Equal.md", timestamp: t2, type: "create" }
        ]);
        expect(stateStore.getRecord("Equal.md")?.remoteFileId).toBe("targeted-eq-5");

        const movedBytes: ArrayBuffer = encoder.encode("moved-note").buffer;
        localBinaries.set("MovedNew.md", movedBytes);
        localMtimes.set("MovedNew.md", t1);
        stateStore.upsertRecord({
            etag: "etag-mv",
            isDirectory: false,
            lastSyncTime: t1,
            localMtime: t1,
            path: "MovedOld.md",
            remoteFileId: "mv-id-6",
            remoteMtime: t1,
            size: movedBytes.byteLength
        });
        await stateStore.save();
        statRemoteMock
            .mockResolvedValueOnce({
                ...makeRemote("MovedOld.md", t1, movedBytes.byteLength, "etag-mv"),
                remoteFileId: "mv-id-6"
            })
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce({
                ...makeRemote("MovedNew.md", t1, movedBytes.byteLength, "etag-mv"),
                remoteFileId: "mv-id-6"
            });
        await engine.runTargetedSync([
            {
                isDirectory: false,
                oldPath: "MovedOld.md",
                path: "MovedNew.md",
                timestamp: t2,
                type: "rename"
            }
        ]);
        expect(moveItemMock).toHaveBeenCalledWith(
            "MovedOld.md",
            "MovedNew.md",
            false,
            undefined,
            "etag-mv",
            undefined
        );
        expect(stateStore.getRecord("MovedNew.md")?.remoteFileId).toBe("mv-id-6");
    });

    it("detects unambiguous 1-to-1 remote file renames in buildSyncPlan() (pure and rename+edit) while falling back conservatively on ambiguity, local edits, collisions, or missing IDs", () => {
        const t1: number = 1728928291000;
        const t2: number = t1 + 10_000;

        // 1. Pure same-folder and cross-folder remote rename + empty OldDir deletion + mass deletion exclusion
        const purePlan: SyncPlan = buildSyncPlan(
            [
                makeLocal("Notes", t1, 0, true),
                makeLocal("Notes/same-old.md", t1, 100),
                makeLocal("OldDir", t1, 0, true),
                makeLocal("OldDir/moved.md", t1, 200)
            ],
            [
                makeRemote("Notes", t1, 0, "e-notes", true),
                {
                    ...makeRemote("Notes/same-new.md", t1, 100, "e-same"),
                    remoteFileId: "fid-same"
                },
                makeRemote("NewDir", t1, 0, "e-newdir", true),
                {
                    ...makeRemote("NewDir/renamed.md", t1, 200, "e-moved"),
                    remoteFileId: "fid-moved"
                }
            ],
            {
                Notes: {
                    etag: "e-notes",
                    isDirectory: true,
                    lastSyncTime: t1,
                    localMtime: t1,
                    path: "Notes",
                    remoteMtime: t1,
                    size: 0
                },
                "Notes/same-old.md": {
                    etag: "e-same",
                    isDirectory: false,
                    lastSyncTime: t1,
                    localMtime: t1,
                    path: "Notes/same-old.md",
                    remoteFileId: "fid-same",
                    remoteMtime: t1,
                    size: 100
                },
                OldDir: {
                    etag: "e-olddir",
                    isDirectory: true,
                    lastSyncTime: t1,
                    localMtime: t1,
                    path: "OldDir",
                    remoteMtime: t1,
                    size: 0
                },
                "OldDir/moved.md": {
                    etag: "e-moved",
                    isDirectory: false,
                    lastSyncTime: t1,
                    localMtime: t1,
                    path: "OldDir/moved.md",
                    remoteFileId: "fid-moved",
                    remoteMtime: t1,
                    size: 200
                }
            },
            t2,
            TEST_CONFIG_DIR
        );

        expect(purePlan.actions).toContainEqual({
            depth: 2,
            isDirectory: false,
            oldPath: "Notes/same-old.md",
            path: "Notes/same-new.md",
            type: "rename_local"
        });
        expect(purePlan.actions).toContainEqual({
            depth: 2,
            isDirectory: false,
            oldPath: "OldDir/moved.md",
            path: "NewDir/renamed.md",
            type: "rename_local"
        });
        expect(purePlan.actions).toContainEqual({
            depth: 1,
            isDirectory: true,
            path: "NewDir",
            type: "create_local_dir"
        });
        expect(purePlan.actions).toContainEqual({
            depth: 1,
            isDirectory: true,
            path: "OldDir",
            type: "delete_local"
        });
        expect(
            purePlan.actions.some(
                (a: SyncAction) => !a.isDirectory && a.type === "delete_local"
            )
        ).toBe(false);
        expect(
            purePlan.actions.some((a: SyncAction) => a.type === "download")
        ).toBe(false);
        expect(
            evaluateMassDeletionRisk(
                purePlan,
                2,
                { massDeleteFileThreshold: 1, massDeletePercentThreshold: 1 },
                TEST_CONFIG_DIR
            )
        ).toBeNull();

        // 2. Simultaneous remote rename + remote content modification emits rename_local AND retains download
        const renameEditPlan: SyncPlan = buildSyncPlan(
            [makeLocal("a.md", t1, 100)],
            [
                {
                    ...makeRemote("b.md", t2, 150, "e-b-updated"),
                    remoteFileId: "fid-edit"
                }
            ],
            {
                "a.md": {
                    etag: "e-a-orig",
                    isDirectory: false,
                    lastSyncTime: t1,
                    localMtime: t1,
                    path: "a.md",
                    remoteFileId: "fid-edit",
                    remoteMtime: t1,
                    size: 100
                }
            },
            t2,
            TEST_CONFIG_DIR
        );
        expect(renameEditPlan.actions).toEqual([
            {
                depth: 1,
                isDirectory: false,
                oldPath: "a.md",
                path: "b.md",
                type: "rename_local"
            },
            {
                depth: 1,
                isDirectory: false,
                path: "b.md",
                type: "download"
            }
        ]);

        // 3. Conservative fallback cases must NOT emit rename_local
        // 3a. Local file modified -> upload old + download new
        const localModPlan: SyncPlan = buildSyncPlan(
            [makeLocal("a.md", t2, 120)],
            [{ ...makeRemote("b.md", t1, 100, "e-1"), remoteFileId: "fid-1" }],
            {
                "a.md": {
                    etag: "e-1",
                    isDirectory: false,
                    lastSyncTime: t1,
                    localMtime: t1,
                    path: "a.md",
                    remoteFileId: "fid-1",
                    remoteMtime: t1,
                    size: 100
                }
            },
            t2,
            TEST_CONFIG_DIR
        );
        expect(
            localModPlan.actions.some((a: SyncAction) => a.type === "rename_local")
        ).toBe(false);

        // 3b. Duplicate remoteFileId in stateMap (including untouched noop file in pruned subtree)
        const dupStatePlan: SyncPlan = buildSyncPlan(
            [makeLocal("a.md", t1, 10), makeLocal("Pruned/keep.md", t1, 10)],
            [
                { ...makeRemote("b.md", t1, 10, "e-1"), remoteFileId: "dup-id" },
                {
                    ...makeRemote("Pruned/keep.md", t1, 10, "e-k"),
                    remoteFileId: "other-id"
                }
            ],
            {
                "a.md": {
                    etag: "e-1",
                    isDirectory: false,
                    lastSyncTime: t1,
                    localMtime: t1,
                    path: "a.md",
                    remoteFileId: "dup-id",
                    remoteMtime: t1,
                    size: 10
                },
                "Pruned/keep.md": {
                    etag: "e-k",
                    isDirectory: false,
                    lastSyncTime: t1,
                    localMtime: t1,
                    path: "Pruned/keep.md",
                    remoteFileId: "dup-id",
                    remoteMtime: t1,
                    size: 10
                }
            },
            t2,
            TEST_CONFIG_DIR
        );
        expect(
            dupStatePlan.actions.some((a: SyncAction) => a.type === "rename_local")
        ).toBe(false);

        // 3c. Duplicate remoteFileId in remoteMap (including untouched file in pruned subtree)
        const dupRemotePlan: SyncPlan = buildSyncPlan(
            [makeLocal("a.md", t1, 10), makeLocal("Pruned/keep.md", t1, 10)],
            [
                { ...makeRemote("b.md", t1, 10, "e-1"), remoteFileId: "dup-r" },
                {
                    ...makeRemote("Pruned/keep.md", t1, 10, "e-k"),
                    remoteFileId: "dup-r"
                }
            ],
            {
                "a.md": {
                    etag: "e-1",
                    isDirectory: false,
                    lastSyncTime: t1,
                    localMtime: t1,
                    path: "a.md",
                    remoteFileId: "dup-r",
                    remoteMtime: t1,
                    size: 10
                },
                "Pruned/keep.md": {
                    etag: "e-k",
                    isDirectory: false,
                    lastSyncTime: t1,
                    localMtime: t1,
                    path: "Pruned/keep.md",
                    remoteFileId: "unique-k",
                    remoteMtime: t1,
                    size: 10
                }
            },
            t2,
            TEST_CONFIG_DIR
        );
        expect(
            dupRemotePlan.actions.some((a: SyncAction) => a.type === "rename_local")
        ).toBe(false);

        // 3d. Existing destination file (case-insensitive) or destination is a directory or case-only rename or missing ID
        const existingDestPlan: SyncPlan = buildSyncPlan(
            [makeLocal("a.md", t1, 10), makeLocal("B.MD", t1, 50)],
            [{ ...makeRemote("b.md", t1, 10, "e-1"), remoteFileId: "fid-dest" }],
            {
                "a.md": {
                    etag: "e-1",
                    isDirectory: false,
                    lastSyncTime: t1,
                    localMtime: t1,
                    path: "a.md",
                    remoteFileId: "fid-dest",
                    remoteMtime: t1,
                    size: 10
                }
            },
            t2,
            TEST_CONFIG_DIR
        );
        expect(
            existingDestPlan.actions.some(
                (a: SyncAction) => a.type === "rename_local"
            )
        ).toBe(false);

        const caseOnlyPlan: SyncPlan = buildSyncPlan(
            [makeLocal("note.md", t1, 10)],
            [{ ...makeRemote("Note.md", t1, 10, "e-1"), remoteFileId: "fid-case" }],
            {
                "note.md": {
                    etag: "e-1",
                    isDirectory: false,
                    lastSyncTime: t1,
                    localMtime: t1,
                    path: "note.md",
                    remoteFileId: "fid-case",
                    remoteMtime: t1,
                    size: 10
                }
            },
            t2,
            TEST_CONFIG_DIR
        );
        expect(
            caseOnlyPlan.actions.some((a: SyncAction) => a.type === "rename_local")
        ).toBe(false);

        // 3e. Destination is a directory in directoryPaths or oversized file falls back safely
        const destDirPlan: SyncPlan = buildSyncPlan(
            [makeLocal("a.md", t1, 10), makeLocal("TargetDir", t1, 0, true), makeLocal("TargetDir/child.md", t1, 5)],
            [
                { ...makeRemote("TargetDir", t1, 10, "e-1"), remoteFileId: "fid-dir" },
                makeRemote("TargetDir/child.md", t1, 5, "e-child")
            ],
            {
                "a.md": {
                    etag: "e-1",
                    isDirectory: false,
                    lastSyncTime: t1,
                    localMtime: t1,
                    path: "a.md",
                    remoteFileId: "fid-dir",
                    remoteMtime: t1,
                    size: 10
                }
            },
            t2,
            TEST_CONFIG_DIR
        );
        expect(
            destDirPlan.actions.some((a: SyncAction) => a.type === "rename_local")
        ).toBe(false);

        const oversizedRenamePlan: SyncPlan = buildSyncPlan(
            [makeLocal("huge-old.bin", t1, 2048)],
            [{ ...makeRemote("huge-new.bin", t1, 2048, "e-huge"), remoteFileId: "fid-huge" }],
            {
                "huge-old.bin": {
                    etag: "e-huge",
                    isDirectory: false,
                    lastSyncTime: t1,
                    localMtime: t1,
                    path: "huge-old.bin",
                    remoteFileId: "fid-huge",
                    remoteMtime: t1,
                    size: 2048
                }
            },
            t2,
            TEST_CONFIG_DIR,
            undefined,
            1024
        );
        expect(
            oversizedRenamePlan.actions.some(
                (a: SyncAction) => a.type === "rename_local"
            )
        ).toBe(false);

        const missingIdPlan: SyncPlan = buildSyncPlan(
            [makeLocal("a.md", t1, 10)],
            [makeRemote("b.md", t1, 10, "e-1")],
            {
                "a.md": {
                    etag: "e-1",
                    isDirectory: false,
                    lastSyncTime: t1,
                    localMtime: t1,
                    path: "a.md",
                    remoteMtime: t1,
                    size: 10
                }
            },
            t2,
            TEST_CONFIG_DIR
        );
        expect(
            missingIdPlan.actions.some((a: SyncAction) => a.type === "rename_local")
        ).toBe(false);

        // 3f. Excluded destination (configDir or custom ignore rule) must NOT emit rename_local
        const excludedConfigDirPlan: SyncPlan = buildSyncPlan(
            [makeLocal("a.md", t1, 10)],
            [
                {
                    ...makeRemote(`${TEST_CONFIG_DIR}/b.md`, t1, 10, "e-1"),
                    remoteFileId: "fid-excl-cfg"
                }
            ],
            {
                "a.md": {
                    etag: "e-1",
                    isDirectory: false,
                    lastSyncTime: t1,
                    localMtime: t1,
                    path: "a.md",
                    remoteFileId: "fid-excl-cfg",
                    remoteMtime: t1,
                    size: 10
                }
            },
            t2,
            TEST_CONFIG_DIR
        );
        expect(
            excludedConfigDirPlan.actions.some(
                (a: SyncAction) => a.type === "rename_local"
            )
        ).toBe(false);

        const customIgnoreMatchers = util.compileIgnorePatterns(["Private/**"]);
        const excludedCustomPlan: SyncPlan = buildSyncPlan(
            [makeLocal("a.md", t1, 10)],
            [
                {
                    ...makeRemote("Private/b.md", t1, 10, "e-1"),
                    remoteFileId: "fid-excl-custom"
                }
            ],
            {
                "a.md": {
                    etag: "e-1",
                    isDirectory: false,
                    lastSyncTime: t1,
                    localMtime: t1,
                    path: "a.md",
                    remoteFileId: "fid-excl-custom",
                    remoteMtime: t1,
                    size: 10
                }
            },
            t2,
            TEST_CONFIG_DIR,
            customIgnoreMatchers
        );
        expect(
            excludedCustomPlan.actions.some(
                (a: SyncAction) => a.type === "rename_local"
            )
        ).toBe(false);
    });

    it("executes Phase 2 local renames sequentially with FileManager preference, clean-disk adapter fallback, TOCTOU/overwrite/error guards, rename+edit pre-download state commit, and watcher echo suppression", async () => {
        const encoder: TextEncoder = new TextEncoder();
        const t1: number = 1728928291000;
        const t2: number = t1 + 10_000;

        interface RenameFixture {
            adapter: DataAdapter;
            callOrder: string[];
            dirs: Set<string>;
            downloadSpy: ReturnType<typeof vi.fn>;
            engine: SyncEngine;
            fileManagerRenameSpy: ReturnType<typeof vi.fn>;
            indexedFiles: Map<string, TAbstractFile>;
            localFiles: Map<string, ArrayBuffer>;
            localMtimes: Map<string, number>;
            mutations: string[];
            renameSpy: ReturnType<typeof vi.fn>;
            stateStore: SyncStateStore;
            watcher: VaultWatcher;
        }

        const createRenameFixture = (opts?: {
            fileManagerRenameImpl?: (
                file: TAbstractFile,
                newPath: string
            ) => Promise<void>;
            omitFileManager?: boolean;
        }): RenameFixture => {
            const localFiles: Map<string, ArrayBuffer> = new Map<
                string,
                ArrayBuffer
            >();
            const localMtimes: Map<string, number> = new Map<string, number>();
            const textFiles: Map<string, string> = new Map<string, string>();
            const dirs: Set<string> = new Set<string>();
            const indexedFiles: Map<string, TAbstractFile> = new Map<
                string,
                TAbstractFile
            >();
            const callOrder: string[] = [];
            const mutations: string[] = [];

            const makeAbstractFile = (filePath: string): TAbstractFile =>
                Object.assign(new MockTFile(), {
                    name: filePath.split("/").pop() ?? filePath,
                    path: filePath
                }) as unknown as TAbstractFile;

            const moveInMaps = (src: string, dst: string): void => {
                const buf: ArrayBuffer | undefined = localFiles.get(src);
                if (buf === undefined) {
                    throw new Error(`ENOENT: ${src}`);
                }
                localFiles.set(dst, buf);
                localFiles.delete(src);
                const mtime: number = localMtimes.get(src) ?? t1;
                localMtimes.set(dst, mtime);
                localMtimes.delete(src);
                const abs: TAbstractFile | undefined = indexedFiles.get(src);
                if (abs !== undefined) {
                    indexedFiles.delete(src);
                    indexedFiles.set(dst, makeAbstractFile(dst));
                }
            };

            const renameSpy = vi.fn(
                async (src: string, dst: string): Promise<void> => {
                    callOrder.push(`adapter.rename:${src}->${dst}`);
                    moveInMaps(src, dst);
                }
            );
            const adapter: DataAdapter = {
                exists: async (p: string): Promise<boolean> =>
                    localFiles.has(p) || textFiles.has(p) || dirs.has(p),
                list: async (dirPath: string): Promise<ListedFiles> => {
                    const prefix: string = dirPath === "" ? "" : `${dirPath}/`;
                    const files: string[] = [];
                    const folders: string[] = [];
                    for (const fp of localFiles.keys()) {
                        if (fp.startsWith(prefix)) {
                            const rest: string = fp.slice(prefix.length);
                            if (!rest.includes("/")) {
                                files.push(fp);
                            }
                        }
                    }
                    for (const dp of dirs) {
                        if (dp.startsWith(prefix)) {
                            const rest: string = dp.slice(prefix.length);
                            if (rest !== "" && !rest.includes("/")) {
                                folders.push(dp);
                            }
                        }
                    }
                    return { files, folders };
                },
                mkdir: async (dirPath: string): Promise<void> => {
                    if (!dirPath.startsWith(TEST_CONFIG_DIR)) {
                        callOrder.push(`mkdir:${dirPath}`);
                    }
                    dirs.add(dirPath);
                },
                read: async (p: string): Promise<string> =>
                    textFiles.get(p) ?? "",
                readBinary: async (p: string): Promise<ArrayBuffer> => {
                    const buf: ArrayBuffer | undefined = localFiles.get(p);
                    if (buf === undefined) {
                        throw new Error(`Missing: ${p}`);
                    }
                    return buf;
                },
                remove: async (p: string): Promise<void> => {
                    callOrder.push(`remove:${p}`);
                    localFiles.delete(p);
                    localMtimes.delete(p);
                    indexedFiles.delete(p);
                },
                rename: renameSpy,
                rmdir: async (p: string): Promise<void> => {
                    callOrder.push(`rmdir:${p}`);
                    dirs.delete(p);
                },
                stat: async (p: string): Promise<Stat | null> => {
                    const buf: ArrayBuffer | undefined = localFiles.get(p);
                    if (buf !== undefined) {
                        const mtime: number = localMtimes.get(p) ?? t1;
                        return {
                            ctime: mtime,
                            mtime,
                            size: buf.byteLength,
                            type: "file"
                        };
                    }
                    if (dirs.has(p)) {
                        return { ctime: t1, mtime: t1, size: 0, type: "folder" };
                    }
                    const txt: string | undefined = textFiles.get(p);
                    if (txt !== undefined) {
                        return {
                            ctime: t1,
                            mtime: t1,
                            size: txt.length,
                            type: "file"
                        };
                    }
                    return null;
                },
                write: async (p: string, data: string): Promise<void> => {
                    textFiles.set(p, data);
                },
                writeBinary: async (
                    p: string,
                    data: ArrayBuffer,
                    wOpts?: { mtime?: number }
                ): Promise<void> => {
                    callOrder.push(`writeBinary:${p}`);
                    localFiles.set(p, data);
                    localMtimes.set(p, wOpts?.mtime ?? t2);
                }
            } as unknown as DataAdapter;

            const vault: Vault = {
                adapter,
                configDir: TEST_CONFIG_DIR,
                getAbstractFileByPath: (p: string): TAbstractFile | null =>
                    indexedFiles.get(p) ?? null
            } as unknown as Vault;

            const fileManagerRenameSpy = vi.fn(
                async (file: TAbstractFile, newPath: string): Promise<void> => {
                    callOrder.push(`fileManager.renameFile:${file.path}->${newPath}`);
                    if (opts?.fileManagerRenameImpl !== undefined) {
                        await opts.fileManagerRenameImpl(file, newPath);
                        return;
                    }
                    moveInMaps(file.path, newPath);
                }
            );
            const fileManager: FileManager | null = opts?.omitFileManager
                ? null
                : ({
                      renameFile: fileManagerRenameSpy,
                      trashFile: vi.fn(async (file: TAbstractFile): Promise<void> => {
                          callOrder.push(`fileManager.trashFile:${file.path}`);
                          dirs.delete(file.path);
                          localFiles.delete(file.path);
                          indexedFiles.delete(file.path);
                      })
                  } as unknown as FileManager);

            const downloadSpy = vi.fn(
                async (p: string): Promise<DownloadedFile> => {
                    callOrder.push(`download:${p}`);
                    return {
                        content: encoder.encode("updated-remote-bytes").buffer,
                        etag: "e-updated",
                        mtime: t2
                    };
                }
            );
            const mockClient: WebDavClient = {
                createDirectory: vi.fn(async (): Promise<void> => undefined),
                deleteItem: vi.fn(async (): Promise<void> => undefined),
                downloadFile: vi.fn(
                    async (): Promise<ArrayBuffer> => new ArrayBuffer(0)
                ),
                downloadFileChunked: vi.fn(
                    async (): Promise<ArrayBuffer> => new ArrayBuffer(0)
                ),
                downloadFileWithMetadata: downloadSpy,
                ensureRemoteBaseDir: vi.fn(async (): Promise<void> => undefined),
                getCapabilities: (): Readonly<WebDavTargetCapabilities> =>
                    NEXTCLOUD_TARGET.capabilities,
                getRemoteTarget: (): string =>
                    "https://cloud.example.com/remote.php/dav/files/alice/Vault",
                getTargetId: (): WebDavTargetId => "nextcloud",
                statRemote: vi.fn(async (): Promise<RemoteItem | null> => null),
                uploadFile: vi.fn(),
                uploadFileChunked: vi.fn(),
                walkRemote: vi.fn(async (): Promise<RemoteItem[]> => [])
            } as unknown as WebDavClient;

            const watcher: VaultWatcher = new VaultWatcher({
                configDir: TEST_CONFIG_DIR,
                debounceSeconds: 5,
                isSyncing: (): boolean => false,
                onFlush: (): void => undefined
            });
            const stateStore: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const settings: VaultDavSettings = {
                appPasswordSecret: "vaultdav-secret",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                conflictStrategy: "keep_both",
                enableRealtimeSync: true,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "Vault",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "alice"
            };
            const engine: SyncEngine = new SyncEngine(
                vault,
                mockClient,
                stateStore,
                settings,
                null,
                (mutatedPath: string): void => {
                    mutations.push(mutatedPath);
                    watcher.suppressLocalMutation(mutatedPath, t2);
                },
                null,
                null,
                fileManager
            );
            return {
                adapter,
                callOrder,
                dirs,
                downloadSpy,
                engine,
                fileManagerRenameSpy,
                indexedFiles,
                localFiles,
                localMtimes,
                mutations,
                renameSpy,
                stateStore,
                watcher
            };
        };

        const makeIndexedFile = (filePath: string): TAbstractFile =>
            Object.assign(new MockTFile(), {
                name: filePath.split("/").pop() ?? filePath,
                path: filePath
            }) as unknown as TAbstractFile;

        // 1. Cross-folder rename: Phase 1 mkdir(NewDir) -> Phase 2 rename_local -> Phase 4 rmdir(OldDir) without ENOTEMPTY, zero downloads, watcher echo suppressed
        const fx1: RenameFixture = createRenameFixture();
        const noteBytes: ArrayBuffer = encoder.encode("# Hello [[Link]]").buffer;
        fx1.dirs.add("OldDir");
        fx1.localFiles.set("OldDir/a.md", noteBytes);
        fx1.localMtimes.set("OldDir/a.md", t1);
        fx1.indexedFiles.set("OldDir/a.md", makeIndexedFile("OldDir/a.md"));
        fx1.stateStore.upsertRecord({
            etag: "e-olddir",
            isDirectory: true,
            lastSyncTime: t1,
            localMtime: t1,
            path: "OldDir",
            remoteMtime: t1,
            size: 0
        });
        fx1.stateStore.upsertRecord({
            etag: "e-a",
            isDirectory: false,
            lastSyncTime: t1,
            localMtime: t1,
            path: "OldDir/a.md",
            remoteFileId: "fid-100",
            remoteMtime: t1,
            size: noteBytes.byteLength
        });
        const localItems1: LocalItem[] = [
            makeLocal("OldDir", t1, 0, true),
            makeLocal("OldDir/a.md", t1, noteBytes.byteLength)
        ];
        const remoteItems1: RemoteItem[] = [
            makeRemote("NewDir", t1, 0, "e-newdir", true),
            {
                ...makeRemote("NewDir/b.md", t1, noteBytes.byteLength, "e-a"),
                remoteFileId: "fid-100"
            }
        ];
        const plan1: SyncPlan = buildSyncPlan(
            localItems1,
            remoteItems1,
            fx1.stateStore.getAll(),
            t2,
            TEST_CONFIG_DIR
        );
        const res1: SyncResult = await fx1.engine.executePlan(
            plan1,
            localItems1,
            remoteItems1
        );
        expect(res1.errors).toEqual([]);
        expect(res1.downloaded).toBe(0);
        expect(res1.deletedLocal).toBe(0);
        expect(res1.renamedLocal).toBe(1);
        expect(res1.summary.renamedLocal).toBe(1);
        expect(res1.summary.dirsCreatedLocal).toBe(1);
        expect(res1.summary.deletedLocalDirs).toBe(1);
        expect(res1.events).toContainEqual({
            isDirectory: false,
            kind: "rename_local",
            oldPath: "OldDir/a.md",
            path: "NewDir/b.md",
            size: noteBytes.byteLength
        });
        expect(fx1.callOrder).toEqual([
            "mkdir:NewDir",
            "fileManager.renameFile:OldDir/a.md->NewDir/b.md",
            "rmdir:OldDir"
        ]);
        expect(fx1.downloadSpy).not.toHaveBeenCalled();
        expect(fx1.localFiles.has("OldDir/a.md")).toBe(false);
        expect(fx1.localFiles.has("NewDir/b.md")).toBe(true);
        expect(fx1.dirs.has("OldDir")).toBe(false);
        expect(fx1.stateStore.getRecord("OldDir/a.md")).toBeUndefined();
        expect(fx1.stateStore.getRecord("NewDir/b.md")?.remoteFileId).toBe("fid-100");
        // Dual-path VaultWatcher suppression suppresses the rename echo cleanly
        fx1.watcher.enqueueEvent("rename", "NewDir/b.md", false, "OldDir/a.md", t2 + 100);
        expect(fx1.watcher.getPendingCount()).toBe(0);
        fx1.watcher.dispose();

        // 2. Sequential execution guarantee: multiple rename_local actions never overlap
        let activeRenames: number = 0;
        let maxConcurrentRenames: number = 0;
        const fxSeq: RenameFixture = createRenameFixture({
            fileManagerRenameImpl: async (
                file: TAbstractFile,
                newPath: string
            ): Promise<void> => {
                activeRenames += 1;
                maxConcurrentRenames = Math.max(maxConcurrentRenames, activeRenames);
                await new Promise<void>((resolve) => setTimeout(resolve, 10));
                const buf: ArrayBuffer = fxSeq.localFiles.get(file.path) as ArrayBuffer;
                fxSeq.localFiles.set(newPath, buf);
                fxSeq.localFiles.delete(file.path);
                fxSeq.localMtimes.set(newPath, t1);
                fxSeq.localMtimes.delete(file.path);
                activeRenames -= 1;
            }
        });
        for (const n of ["1", "2", "3"]) {
            const b: ArrayBuffer = encoder.encode(`file-${n}`).buffer;
            fxSeq.localFiles.set(`old-${n}.md`, b);
            fxSeq.localMtimes.set(`old-${n}.md`, t1);
            fxSeq.indexedFiles.set(`old-${n}.md`, makeIndexedFile(`old-${n}.md`));
            fxSeq.stateStore.upsertRecord({
                etag: `e-${n}`,
                isDirectory: false,
                lastSyncTime: t1,
                localMtime: t1,
                path: `old-${n}.md`,
                remoteFileId: `seq-${n}`,
                remoteMtime: t1,
                size: b.byteLength
            });
        }
        const seqLocals: LocalItem[] = ["1", "2", "3"].map((n: string) =>
            makeLocal(`old-${n}.md`, t1, 6)
        );
        const seqRemotes: RemoteItem[] = ["1", "2", "3"].map((n: string) => ({
            ...makeRemote(`new-${n}.md`, t1, 6, `e-${n}`),
            remoteFileId: `seq-${n}`
        }));
        const seqPlan: SyncPlan = buildSyncPlan(
            seqLocals,
            seqRemotes,
            fxSeq.stateStore.getAll(),
            t2,
            TEST_CONFIG_DIR
        );
        const seqRes: SyncResult = await fxSeq.engine.executePlan(
            seqPlan,
            seqLocals,
            seqRemotes
        );
        expect(seqRes.renamedLocal).toBe(3);
        expect(maxConcurrentRenames).toBe(1);
        fxSeq.watcher.dispose();

        // 3. Rename + simultaneous remote edit: Phase 2 renames first, Phase 5 downloads; if download fails, pre-download state is committed at newPath so next sync downloads cleanly without conflict
        const fxEditFail: RenameFixture = createRenameFixture();
        const origBytes: ArrayBuffer = encoder.encode("orig-body").buffer;
        fxEditFail.localFiles.set("old.md", origBytes);
        fxEditFail.localMtimes.set("old.md", t1);
        fxEditFail.indexedFiles.set("old.md", makeIndexedFile("old.md"));
        fxEditFail.stateStore.upsertRecord({
            etag: "e-orig",
            isDirectory: false,
            lastSyncTime: t1,
            localMtime: t1,
            path: "old.md",
            remoteFileId: "fid-edit",
            remoteMtime: t1,
            size: origBytes.byteLength
        });
        fxEditFail.downloadSpy.mockRejectedValueOnce(new Error("Network 503"));
        const editLocals: LocalItem[] = [makeLocal("old.md", t1, origBytes.byteLength)];
        const editRemotes: RemoteItem[] = [
            {
                ...makeRemote("new.md", t2, 20, "e-updated"),
                remoteFileId: "fid-edit"
            }
        ];
        const editPlan: SyncPlan = buildSyncPlan(
            editLocals,
            editRemotes,
            fxEditFail.stateStore.getAll(),
            t2,
            TEST_CONFIG_DIR
        );
        const editFailRes: SyncResult = await fxEditFail.engine.executePlan(
            editPlan,
            editLocals,
            editRemotes
        );
        expect(editFailRes.renamedLocal).toBe(1);
        expect(editFailRes.downloaded).toBe(0);
        expect(editFailRes.errors).toHaveLength(1);
        expect(fxEditFail.stateStore.getRecord("old.md")).toBeUndefined();
        // Pre-download state committed at new.md (original etag/size/mtime)
        expect(fxEditFail.stateStore.getRecord("new.md")).toEqual({
            etag: "e-orig",
            isDirectory: false,
            lastSyncTime: t2,
            localMtime: t1,
            path: "new.md",
            remoteFileId: "fid-edit",
            remoteMtime: t1,
            size: origBytes.byteLength
        });
        // Next sync plans a clean download (no conflict!)
        const retryPlan: SyncPlan = buildSyncPlan(
            [makeLocal("new.md", t1, origBytes.byteLength)],
            editRemotes,
            fxEditFail.stateStore.getAll(),
            t2 + 5000,
            TEST_CONFIG_DIR
        );
        expect(retryPlan.actions).toEqual([
            { depth: 1, isDirectory: false, path: "new.md", type: "download" }
        ]);
        fxEditFail.watcher.dispose();

        // 3a. Rename + simultaneous remote edit happy path: Phase 2 renames before Phase 5 downloads updated bytes
        const fxEditOk: RenameFixture = createRenameFixture();
        fxEditOk.localFiles.set("old.md", origBytes);
        fxEditOk.localMtimes.set("old.md", t1);
        fxEditOk.indexedFiles.set("old.md", makeIndexedFile("old.md"));
        fxEditOk.stateStore.upsertRecord({
            etag: "e-orig",
            isDirectory: false,
            lastSyncTime: t1,
            localMtime: t1,
            path: "old.md",
            remoteFileId: "fid-edit-ok",
            remoteMtime: t1,
            size: origBytes.byteLength
        });
        const editOkRemotes: RemoteItem[] = [
            {
                ...makeRemote("new.md", t2, 20, "e-updated"),
                remoteFileId: "fid-edit-ok"
            }
        ];
        const editOkPlan: SyncPlan = buildSyncPlan(
            [makeLocal("old.md", t1, origBytes.byteLength)],
            editOkRemotes,
            fxEditOk.stateStore.getAll(),
            t2,
            TEST_CONFIG_DIR
        );
        const editOkRes: SyncResult = await fxEditOk.engine.executePlan(
            editOkPlan,
            [makeLocal("old.md", t1, origBytes.byteLength)],
            editOkRemotes
        );
        expect(editOkRes.errors).toEqual([]);
        expect(editOkRes.renamedLocal).toBe(1);
        expect(editOkRes.downloaded).toBe(1);
        expect(fxEditOk.callOrder).toEqual([
            "fileManager.renameFile:old.md->new.md",
            "download:new.md",
            "writeBinary:new.md"
        ]);
        expect(fxEditOk.stateStore.getRecord("new.md")).toEqual({
            etag: "e-updated",
            isDirectory: false,
            lastSyncTime: t2,
            localMtime: t2,
            path: "new.md",
            remoteFileId: "fid-edit-ok",
            remoteMtime: t2,
            size: 20
        });
        fxEditOk.watcher.dispose();

        // 3a-cancel. Rename + edit mid-sync cancellation during Phase 5 download commits pre-download state at newPath so next sync downloads cleanly without conflict
        const fxEditCancel: RenameFixture = createRenameFixture();
        fxEditCancel.localFiles.set("old.md", origBytes);
        fxEditCancel.localMtimes.set("old.md", t1);
        fxEditCancel.indexedFiles.set("old.md", makeIndexedFile("old.md"));
        fxEditCancel.stateStore.upsertRecord({
            etag: "e-orig",
            isDirectory: false,
            lastSyncTime: t1,
            localMtime: t1,
            path: "old.md",
            remoteFileId: "fid-edit-cancel",
            remoteMtime: t1,
            size: origBytes.byteLength
        });
        const cancelDuringDownload: AbortController = new AbortController();
        fxEditCancel.downloadSpy.mockImplementationOnce(
            async (): Promise<DownloadedFile> => {
                cancelDuringDownload.abort();
                throw new SyncCancelledError();
            }
        );
        const editCancelRemotes: RemoteItem[] = [
            {
                ...makeRemote("new.md", t2, 20, "e-updated"),
                remoteFileId: "fid-edit-cancel"
            }
        ];
        const editCancelPlan: SyncPlan = buildSyncPlan(
            [makeLocal("old.md", t1, origBytes.byteLength)],
            editCancelRemotes,
            fxEditCancel.stateStore.getAll(),
            t2,
            TEST_CONFIG_DIR
        );
        const editCancelRes: SyncResult = await fxEditCancel.engine.executePlan(
            editCancelPlan,
            [makeLocal("old.md", t1, origBytes.byteLength)],
            editCancelRemotes,
            [],
            cancelDuringDownload.signal
        );
        expect(editCancelRes.cancelled).toBe(true);
        expect(editCancelRes.renamedLocal).toBe(1);
        expect(editCancelRes.downloaded).toBe(0);
        expect(fxEditCancel.localFiles.has("new.md")).toBe(true);
        expect(fxEditCancel.stateStore.getRecord("old.md")).toBeUndefined();
        expect(fxEditCancel.stateStore.getRecord("new.md")).toEqual({
            etag: "e-orig",
            isDirectory: false,
            lastSyncTime: t2,
            localMtime: t1,
            path: "new.md",
            remoteFileId: "fid-edit-cancel",
            remoteMtime: t1,
            size: origBytes.byteLength
        });
        const retryAfterCancelPlan: SyncPlan = buildSyncPlan(
            [makeLocal("new.md", t1, origBytes.byteLength)],
            editCancelRemotes,
            fxEditCancel.stateStore.getAll(),
            t2 + 5000,
            TEST_CONFIG_DIR
        );
        expect(retryAfterCancelPlan.actions).toEqual([
            { depth: 1, isDirectory: false, path: "new.md", type: "download" }
        ]);
        fxEditCancel.watcher.dispose();

        // 3b. Rename+edit with oldState === undefined leaves normNew unset if download fails
        const fxNoOldState: RenameFixture = createRenameFixture();
        fxNoOldState.localFiles.set("orphan-old.md", origBytes);
        fxNoOldState.localMtimes.set("orphan-old.md", t1);
        fxNoOldState.downloadSpy.mockRejectedValueOnce(new Error("Offline"));
        await fxNoOldState.engine.executePlan(
            {
                actions: [
                    {
                        depth: 1,
                        isDirectory: false,
                        oldPath: "orphan-old.md",
                        path: "orphan-new.md",
                        type: "rename_local"
                    },
                    {
                        depth: 1,
                        isDirectory: false,
                        path: "orphan-new.md",
                        type: "download"
                    }
                ],
                timestamp: t2,
                warnings: []
            },
            [makeLocal("orphan-old.md", t1, origBytes.byteLength)],
            [{ ...makeRemote("orphan-new.md", t2, 20, "e-new"), remoteFileId: "fid-orphan" }]
        );
        expect(fxNoOldState.stateStore.getRecord("orphan-new.md")).toBeUndefined();
        fxNoOldState.watcher.dispose();

        // 4. Fallback to adapter.rename() ONLY when unindexed or when fileManager.renameFile() throws cleanly without mutating disk; rethrows when disk was mutated
        const fxCleanFallback: RenameFixture = createRenameFixture({
            fileManagerRenameImpl: async (): Promise<void> => {
                throw new Error("Folder not yet indexed");
            }
        });
        fxCleanFallback.localFiles.set("a.md", origBytes);
        fxCleanFallback.localMtimes.set("a.md", t1);
        fxCleanFallback.indexedFiles.set("a.md", makeIndexedFile("a.md"));
        const fallbackRenamed = await fxCleanFallback.engine.renameLocalFile(
            "a.md",
            "b.md",
            makeLocal("a.md", t1, origBytes.byteLength),
            origBytes.byteLength,
            t1
        );
        expect(fallbackRenamed.fsPath).toBe("b.md");
        expect(fxCleanFallback.fileManagerRenameSpy).toHaveBeenCalledTimes(1);
        expect(fxCleanFallback.renameSpy).toHaveBeenCalledWith("a.md", "b.md");
        expect(fxCleanFallback.localFiles.has("b.md")).toBe(true);
        fxCleanFallback.watcher.dispose();

        const fxMutatedErr: RenameFixture = createRenameFixture({
            fileManagerRenameImpl: async (
                file: TAbstractFile,
                newPath: string
            ): Promise<void> => {
                // Simulate file moved on disk before post-hook error
                fxMutatedErr.localFiles.set(newPath, origBytes);
                fxMutatedErr.localFiles.delete(file.path);
                throw new Error("Post-rename link update failed");
            }
        });
        fxMutatedErr.localFiles.set("a.md", origBytes);
        fxMutatedErr.localMtimes.set("a.md", t1);
        fxMutatedErr.indexedFiles.set("a.md", makeIndexedFile("a.md"));
        await expect(
            fxMutatedErr.engine.renameLocalFile(
                "a.md",
                "b.md",
                makeLocal("a.md", t1, origBytes.byteLength),
                origBytes.byteLength,
                t1
            )
        ).rejects.toThrow("Post-rename link update failed");
        expect(fxMutatedErr.renameSpy).not.toHaveBeenCalled();
        fxMutatedErr.watcher.dispose();

        // 5. TOCTOU guard, destination overwrite guard, and Phase 4 OldDir protection on rename failure
        const fxGuards: RenameFixture = createRenameFixture();
        fxGuards.dirs.add("OldDir");
        fxGuards.localFiles.set("OldDir/edited.md", encoder.encode("edited-on-disk-longer").buffer);
        fxGuards.localMtimes.set("OldDir/edited.md", t2);
        fxGuards.stateStore.upsertRecord({
            etag: "e-olddir",
            isDirectory: true,
            lastSyncTime: t1,
            localMtime: t1,
            path: "OldDir",
            remoteMtime: t1,
            size: 0
        });
        fxGuards.stateStore.upsertRecord({
            etag: "e-orig",
            isDirectory: false,
            lastSyncTime: t1,
            localMtime: t1,
            path: "OldDir/edited.md",
            remoteFileId: "fid-toctou",
            remoteMtime: t1,
            size: origBytes.byteLength
        });
        const warnSpy = vi
            .spyOn(log, "error")
            .mockImplementation((): void => undefined);
        try {
            const toctouRes: SyncResult = await fxGuards.engine.executePlan(
                {
                    actions: [
                        {
                            depth: 2,
                            isDirectory: false,
                            oldPath: "OldDir/edited.md",
                            path: "NewDir/edited.md",
                            type: "rename_local"
                        },
                        {
                            depth: 1,
                            isDirectory: true,
                            path: "OldDir",
                            type: "delete_local"
                        }
                    ],
                    timestamp: t2,
                    warnings: []
                },
                [
                    makeLocal("OldDir", t1, 0, true),
                    makeLocal("OldDir/edited.md", t1, origBytes.byteLength)
                ],
                [
                    {
                        ...makeRemote("NewDir/edited.md", t1, origBytes.byteLength, "e-orig"),
                        remoteFileId: "fid-toctou"
                    }
                ]
            );
            expect(toctouRes.renamedLocal).toBe(0);
            expect(toctouRes.errors.length).toBeGreaterThanOrEqual(1);
            expect(toctouRes.errors[0]).toContain(
                "Local file rename aborted because source file changed on disk: OldDir/edited.md"
            );
            // OldDir must NOT have been deleted because Phase 2 failure protected OldDir ancestors
            expect(fxGuards.dirs.has("OldDir")).toBe(true);
            expect(fxGuards.stateStore.getRecord("OldDir")?.etag).toBe("");
        } finally {
            warnSpy.mockRestore();
        }

        // Refuse overwriting existing destination (on disk or in Obsidian index) and refuse directory source; unindexed file falls back cleanly to adapter.rename()
        fxGuards.localFiles.set("unindexed.md", origBytes);
        fxGuards.localMtimes.set("unindexed.md", t1);
        await fxGuards.engine.renameLocalFile(
            "unindexed.md",
            "unindexed-moved.md",
            undefined,
            origBytes.byteLength,
            t1
        );
        expect(fxGuards.fileManagerRenameSpy).not.toHaveBeenCalled();
        expect(fxGuards.renameSpy).toHaveBeenCalledWith(
            "unindexed.md",
            "unindexed-moved.md"
        );

        fxGuards.localFiles.set("src.md", origBytes);
        fxGuards.localMtimes.set("src.md", t1);
        fxGuards.localFiles.set("dst.md", origBytes);
        fxGuards.localMtimes.set("dst.md", t1);
        await expect(
            fxGuards.engine.renameLocalFile("src.md", "dst.md", undefined, origBytes.byteLength, t1)
        ).rejects.toThrow(/destination already exists/i);
        fxGuards.indexedFiles.set("indexed-dst.md", makeIndexedFile("indexed-dst.md"));
        await expect(
            fxGuards.engine.renameLocalFile("src.md", "indexed-dst.md", undefined, origBytes.byteLength, t1)
        ).rejects.toThrow(/destination already exists/i);
        fxGuards.dirs.add("FolderSource");
        await expect(
            fxGuards.engine.renameLocalFile("FolderSource", "FolderDest")
        ).rejects.toThrow(/source is a directory/i);

        // Refuse excluded (configDir, custom ignore) and path-traversal destinations/sources
        await expect(
            fxGuards.engine.renameLocalFile("src.md", `${TEST_CONFIG_DIR}/escape.md`)
        ).rejects.toThrow(/invalid or excluded path/i);
        await expect(
            fxGuards.engine.renameLocalFile("src.md", "../escape.md")
        ).rejects.toThrow(/invalid or excluded path/i);
        await expect(
            fxGuards.engine.renameLocalFile(
                "src.md",
                "Private/secret.md",
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                util.compileIgnorePatterns(["Private/**"])
            )
        ).rejects.toThrow(/invalid or excluded path/i);

        // AbortSignal pre-abort rejects with SyncCancelledError
        const abortedController: AbortController = new AbortController();
        abortedController.abort();
        const cancelRes: SyncResult = await fxGuards.engine.executePlan(
            {
                actions: [
                    {
                        depth: 1,
                        isDirectory: false,
                        oldPath: "src.md",
                        path: "unused.md",
                        type: "rename_local"
                    }
                ],
                timestamp: t2,
                warnings: []
            },
            [makeLocal("src.md", t1, origBytes.byteLength)],
            [{ ...makeRemote("unused.md", t1, origBytes.byteLength, "e-1"), remoteFileId: "fid-c" }],
            [],
            abortedController.signal
        );
        expect(cancelRes.cancelled).toBe(true);
        expect(fxGuards.localFiles.has("src.md")).toBe(true);
        fxGuards.watcher.dispose();
    });

    it("aborts immediately between post-error exists() probes in renameLocalFile() when destWritePath differs from normNew", async () => {
        const encoder: TextEncoder = new TextEncoder();
        const t1: number = 1728928291000;
        const origBytes: ArrayBuffer = encoder.encode("content").buffer;
        const controller: AbortController = new AbortController();
        const existsCallsAfterRenameError: string[] = [];
        let renameErrored: boolean = false;

        const adapter: DataAdapter = {
            exists: async (p: string): Promise<boolean> => {
                if (renameErrored) {
                    existsCallsAfterRenameError.push(p);
                    if (p === "notes/moved.md") {
                        controller.abort();
                    }
                }
                return p === "a.md" || p === "notes";
            },
            list: async (): Promise<ListedFiles> => ({ files: [], folders: [] }),
            mkdir: async (): Promise<void> => undefined,
            read: async (): Promise<string> => "",
            readBinary: async (): Promise<ArrayBuffer> => origBytes,
            remove: async (): Promise<void> => undefined,
            rename: vi.fn(async (): Promise<void> => undefined),
            rmdir: async (): Promise<void> => undefined,
            stat: async (p: string): Promise<Stat | null> =>
                p === "a.md"
                    ? { ctime: t1, mtime: t1, size: origBytes.byteLength, type: "file" }
                    : null,
            write: async (): Promise<void> => undefined,
            writeBinary: async (): Promise<void> => undefined
        } as unknown as DataAdapter;

        const indexedFile: TAbstractFile = Object.assign(new MockTFile(), {
            name: "a.md",
            path: "a.md"
        }) as unknown as TAbstractFile;
        const vault: Vault = {
            adapter,
            configDir: TEST_CONFIG_DIR,
            getAbstractFileByPath: (p: string): TAbstractFile | null =>
                p === "a.md" ? indexedFile : null
        } as unknown as Vault;
        const fileManager: FileManager = {
            renameFile: vi.fn(async (): Promise<void> => {
                renameErrored = true;
                throw new Error("Folder not indexed yet");
            }),
            trashFile: vi.fn(async (): Promise<void> => undefined)
        } as unknown as FileManager;
        const stateStore: SyncStateStore = new SyncStateStore(
            adapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const engine: SyncEngine = new SyncEngine(
            vault,
            {} as WebDavClient,
            stateStore,
            {
                appPasswordSecret: "vaultdav-secret",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                conflictStrategy: "keep_both",
                enableRealtimeSync: false,
                ignorePatterns: "",
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 10,
                maxFileSizeMB: 0,
                pauseAutoSyncOnLowBattery: false,
                realtimeDebounceSeconds: 5,
                remoteBaseDir: "Vault",
                resumeSyncCooldownSeconds: 60,
                serverTarget: "nextcloud",
                startupSyncDelaySeconds: 5,
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false,
                syncDirection: "bidirectional",
                syncInterval: 0,
                syncLogRetentionDays: 30,
                syncOnReconnect: false,
                syncOnResume: false,
                syncOnStartup: false,
                syncOnlyOnWifi: false,
                url: "https://cloud.example.com",
                username: "alice"
            },
            null,
            null,
            null,
            null,
            fileManager
        );

        await expect(
            engine.renameLocalFile(
                "a.md",
                "Notes/moved.md",
                makeLocal("a.md", t1, origBytes.byteLength),
                origBytes.byteLength,
                t1,
                new Map<string, LocalItem>([["a.md", makeLocal("a.md", t1, origBytes.byteLength)]]),
                new Map<string, string>([["notes", "notes"]]),
                controller.signal
            )
        ).rejects.toBeInstanceOf(SyncCancelledError);

        expect(existsCallsAfterRenameError).toEqual(["a.md", "notes/moved.md"]);
    });

    it("plans file, directory, rename_local, ancestor protection, and bounded remote-modified-delete warnings accurately in download_only and upload_only modes", () => {
        const t0: number = 1728928000000;
        const t1: number = 1728929000000;

        // 1. Full file decision matrix (F1-F14)
        const localItems: LocalItem[] = [
            makeLocal("f2-unchanged.md", t0, 10),
            makeLocal("f3-local-mod.md", t1, 12),
            makeLocal("f4-remote-mod.md", t0, 10),
            makeLocal("f6-both-mod-conflict.md", t1, 25),
            makeLocal("f7-new-both-equal.md", t0, 30),
            makeLocal("f8-new-both-conflict.md", t0, 31),
            makeLocal("f9-local-new.md", t0, 40),
            makeLocal("f10-remote-deleted.md", t0, 50),
            makeLocal("f11-remote-del-local-mod.md", t1, 55)
        ];
        const remoteItems: RemoteItem[] = [
            makeRemote("f2-unchanged.md", t0, 10, "e2"),
            makeRemote("f3-local-mod.md", t0, 10, "e3"),
            makeRemote("f4-remote-mod.md", t1, 15, "e4-new"),
            makeRemote("f6-both-mod-conflict.md", t1, 28, "e6-new"),
            makeRemote("f7-new-both-equal.md", t0, 30, "e7"),
            makeRemote("f8-new-both-conflict.md", t1, 35, "e8"),
            makeRemote("f12-remote-new.md", t0, 60, "e12"),
            makeRemote("f13-local-deleted.md", t0, 70, "e13"),
            makeRemote("f14-local-del-remote-mod.md", t1, 75, "e14-new")
        ];
        const stateRecords: Record<string, SyncStateRecord> = {
            "f1-both-deleted.md": makeState("f1-both-deleted.md", t0, t0, 10, "e1"),
            "f2-unchanged.md": makeState("f2-unchanged.md", t0, t0, 10, "e2"),
            "f3-local-mod.md": makeState("f3-local-mod.md", t0, t0, 10, "e3"),
            "f4-remote-mod.md": makeState("f4-remote-mod.md", t0, t0, 10, "e4"),
            "f6-both-mod-conflict.md": makeState("f6-both-mod-conflict.md", t0, t0, 10, "e6"),
            "f10-remote-deleted.md": makeState("f10-remote-deleted.md", t0, t0, 50, "e10"),
            "f11-remote-del-local-mod.md": makeState("f11-remote-del-local-mod.md", t0, t0, 50, "e11"),
            "f13-local-deleted.md": makeState("f13-local-deleted.md", t0, t0, 70, "e13"),
            "f14-local-del-remote-mod.md": makeState("f14-local-del-remote-mod.md", t0, t0, 70, "e14")
        };

        const dlPlan: SyncPlan = buildSyncPlan(
            localItems,
            remoteItems,
            stateRecords,
            t1,
            TEST_CONFIG_DIR,
            undefined,
            0,
            "download_only"
        );
        const dlByPath: Map<string, SyncAction> = new Map<string, SyncAction>(
            dlPlan.actions.map((a: SyncAction) => [a.path, a])
        );
        expect(dlByPath.get("f1-both-deleted.md")?.type).toBe("prune_state");
        expect(dlByPath.get("f2-unchanged.md")?.type).toBe("noop");
        expect(dlByPath.get("f3-local-mod.md")?.type).toBe("noop");
        expect(dlByPath.get("f4-remote-mod.md")?.type).toBe("download");
        expect(dlByPath.get("f6-both-mod-conflict.md")?.type).toBe("conflict");
        expect(dlByPath.get("f6-both-mod-conflict.md")?.conflictCopyPath).toBeDefined();
        expect(dlByPath.get("f7-new-both-equal.md")?.type).toBe("noop");
        expect(dlByPath.get("f8-new-both-conflict.md")?.type).toBe("conflict");
        expect(dlByPath.get("f9-local-new.md")?.type).toBe("noop");
        expect(dlByPath.get("f10-remote-deleted.md")?.type).toBe("delete_local");
        expect(dlByPath.get("f11-remote-del-local-mod.md")?.type).toBe("prune_state");
        expect(dlByPath.get("f12-remote-new.md")?.type).toBe("download");
        expect(dlByPath.get("f13-local-deleted.md")?.type).toBe("download");
        expect(dlByPath.get("f14-local-del-remote-mod.md")?.type).toBe("download");

        const ulPlan: SyncPlan = buildSyncPlan(
            localItems,
            remoteItems,
            stateRecords,
            t1,
            TEST_CONFIG_DIR,
            undefined,
            0,
            "upload_only"
        );
        const ulByPath: Map<string, SyncAction> = new Map<string, SyncAction>(
            ulPlan.actions.map((a: SyncAction) => [a.path, a])
        );
        expect(ulByPath.get("f1-both-deleted.md")?.type).toBe("prune_state");
        expect(ulByPath.get("f2-unchanged.md")?.type).toBe("noop");
        expect(ulByPath.get("f3-local-mod.md")?.type).toBe("upload");
        expect(ulByPath.get("f4-remote-mod.md")?.type).toBe("noop");
        expect(ulByPath.get("f6-both-mod-conflict.md")?.type).toBe("upload");
        expect(ulByPath.get("f7-new-both-equal.md")?.type).toBe("noop");
        expect(ulByPath.get("f8-new-both-conflict.md")?.type).toBe("upload");
        expect(ulByPath.get("f9-local-new.md")?.type).toBe("upload");
        expect(ulByPath.get("f10-remote-deleted.md")?.type).toBe("upload");
        expect(ulByPath.get("f11-remote-del-local-mod.md")?.type).toBe("upload");
        expect(ulByPath.get("f12-remote-new.md")?.type).toBe("noop");
        expect(ulByPath.get("f13-local-deleted.md")?.type).toBe("delete_remote");
        expect(ulByPath.get("f14-local-del-remote-mod.md")?.type).toBe("prune_state");
        expect(ulPlan.warnings).toContainEqual({
            isDirectory: false,
            kind: "warning",
            message: "Skipped remote deletion because the remote file was modified.",
            path: "f14-local-del-remote-mod.md"
        });

        // 2. Directory truth table and directionProtected*Dirs ancestor guards
        const dirLocal: LocalItem[] = [
            makeLocal("BothDir", t0, 0, true),
            makeLocal("LocalUntrackedDir", t0, 0, true),
            makeLocal("LocalTrackedEmptyDir", t0, 0, true),
            makeLocal("LocalProtectedParent", t0, 0, true),
            makeLocal("LocalProtectedParent/Child", t0, 0, true),
            makeLocal("LocalProtectedParent/Child/draft.md", t0, 15, false),
            makeLocal("LocalOversizedParent", t0, 0, true),
            makeLocal("LocalOversizedParent/huge.bin", t0, 2 * 1024 * 1024, false)
        ];
        const dirRemote: RemoteItem[] = [
            makeRemote("BothDir", t0, 0, "de-both", true),
            makeRemote("RemoteUntrackedDir", t0, 0, "de-ru", true),
            makeRemote("RemoteTrackedEmptyDir", t0, 0, "de-re", true),
            makeRemote("RemoteProtectedParent", t0, 0, "de-rp", true),
            makeRemote("RemoteProtectedParent/Child", t0, 0, "de-rc", true),
            makeRemote("RemoteProtectedParent/Child/changed.md", t1, 30, "e-chg", false),
            makeRemote("RemoteOversizedParent", t0, 0, "de-ro", true),
            makeRemote("RemoteOversizedParent/huge.bin", t0, 2 * 1024 * 1024, "e-huge", false)
        ];
        const dirState: Record<string, SyncStateRecord> = {
            BothDir: makeState("BothDir", t0, t0, 0, "de-both", true),
            GhostDir: makeState("GhostDir", t0, t0, 0, "de-ghost", true),
            LocalOversizedParent: makeState("LocalOversizedParent", t0, t0, 0, "de-lo", true),
            LocalProtectedParent: makeState("LocalProtectedParent", t0, t0, 0, "de-lp", true),
            "LocalProtectedParent/Child": makeState("LocalProtectedParent/Child", t0, t0, 0, "de-lpc", true),
            LocalTrackedEmptyDir: makeState("LocalTrackedEmptyDir", t0, t0, 0, "de-lte", true),
            RemoteOversizedParent: makeState("RemoteOversizedParent", t0, t0, 0, "de-ro", true),
            RemoteProtectedParent: makeState("RemoteProtectedParent", t0, t0, 0, "de-rp", true),
            "RemoteProtectedParent/Child": makeState("RemoteProtectedParent/Child", t0, t0, 0, "de-rc", true),
            "RemoteProtectedParent/Child/changed.md": makeState("RemoteProtectedParent/Child/changed.md", t0, t0, 10, "e-old", false),
            RemoteTrackedEmptyDir: makeState("RemoteTrackedEmptyDir", t0, t0, 0, "de-re", true)
        };

        const dlDirPlan: SyncPlan = buildSyncPlan(
            dirLocal,
            dirRemote,
            dirState,
            t1,
            TEST_CONFIG_DIR,
            undefined,
            1024 * 1024,
            "download_only"
        );
        const dlDirByPath: Map<string, SyncAction> = new Map<string, SyncAction>(
            dlDirPlan.actions.map((a: SyncAction) => [a.path, a])
        );
        expect(dlDirByPath.get("BothDir")?.type).toBe("noop");
        expect(dlDirByPath.get("GhostDir")?.type).toBe("prune_state");
        expect(dlDirByPath.get("LocalUntrackedDir")?.type).toBe("noop");
        expect(dlDirByPath.get("LocalTrackedEmptyDir")?.type).toBe("delete_local");
        expect(dlDirByPath.get("LocalProtectedParent/Child")?.type).toBe("noop");
        expect(dlDirByPath.get("LocalProtectedParent")?.type).toBe("noop");
        expect(dlDirByPath.get("LocalOversizedParent")?.type).toBe("noop");
        expect(dlDirByPath.get("RemoteUntrackedDir")?.type).toBe("create_local_dir");
        expect(dlDirByPath.get("RemoteTrackedEmptyDir")?.type).toBe("create_local_dir");
        expect(dlDirByPath.get("RemoteOversizedParent")?.type).toBe("noop");
        expect(
            dlDirPlan.actions.some(
                (a: SyncAction) =>
                    a.type === "create_remote_dir" ||
                    a.type === "delete_remote" ||
                    a.type === "upload"
            )
        ).toBe(false);

        const ulDirPlan: SyncPlan = buildSyncPlan(
            dirLocal,
            dirRemote,
            dirState,
            t1,
            TEST_CONFIG_DIR,
            undefined,
            1024 * 1024,
            "upload_only"
        );
        const ulDirByPath: Map<string, SyncAction> = new Map<string, SyncAction>(
            ulDirPlan.actions.map((a: SyncAction) => [a.path, a])
        );
        expect(ulDirByPath.get("BothDir")?.type).toBe("noop");
        expect(ulDirByPath.get("GhostDir")?.type).toBe("prune_state");
        expect(ulDirByPath.get("LocalUntrackedDir")?.type).toBe("create_remote_dir");
        expect(ulDirByPath.get("LocalTrackedEmptyDir")?.type).toBe("create_remote_dir");
        expect(ulDirByPath.get("LocalOversizedParent")?.type).toBe("noop");
        expect(ulDirByPath.get("RemoteUntrackedDir")?.type).toBe("noop");
        expect(ulDirByPath.get("RemoteTrackedEmptyDir")?.type).toBe("delete_remote");
        expect(ulDirByPath.get("RemoteProtectedParent/Child")?.type).toBe("noop");
        expect(ulDirByPath.get("RemoteProtectedParent")?.type).toBe("noop");
        expect(ulDirByPath.get("RemoteOversizedParent")?.type).toBe("noop");
        expect(
            ulDirPlan.actions.some(
                (a: SyncAction) =>
                    a.type === "create_local_dir" ||
                    a.type === "delete_local" ||
                    a.type === "download" ||
                    a.type === "conflict" ||
                    a.type === "rename_local"
            )
        ).toBe(false);

        // 3. Synthetic kept parent directory (neither local nor remote dir item explicitly listed)
        const synthLocal: LocalItem[] = [makeLocal("NewParent/local.md", t0, 10)];
        const synthRemote: RemoteItem[] = [makeRemote("NewRemoteParent/remote.md", t0, 10, "e-r")];
        const dlSynth: SyncPlan = buildSyncPlan(
            synthLocal,
            synthRemote,
            {},
            t1,
            TEST_CONFIG_DIR,
            undefined,
            0,
            "download_only"
        );
        expect(
            dlSynth.actions.filter((a: SyncAction) => a.path === "NewRemoteParent").map((a) => a.type)
        ).toEqual(["create_local_dir"]);
        const ulSynth: SyncPlan = buildSyncPlan(
            synthLocal,
            synthRemote,
            {},
            t1,
            TEST_CONFIG_DIR,
            undefined,
            0,
            "upload_only"
        );
        expect(
            ulSynth.actions.filter((a: SyncAction) => a.path === "NewParent").map((a) => a.type)
        ).toEqual(["create_remote_dir"]);

        // 4. Remote file rename detection: enabled in download_only, disabled in upload_only
        const renameLocal: LocalItem[] = [makeLocal("old.md", t0, 10)];
        const renameRemote: RemoteItem[] = [
            { ...makeRemote("moved.md", t0, 10, "e-same"), remoteFileId: "fid-42" }
        ];
        const renameState: Record<string, SyncStateRecord> = {
            "old.md": { ...makeState("old.md", t0, t0, 10, "e-same"), remoteFileId: "fid-42" }
        };
        const dlRenamePlan: SyncPlan = buildSyncPlan(
            renameLocal,
            renameRemote,
            renameState,
            t1,
            TEST_CONFIG_DIR,
            undefined,
            0,
            "download_only"
        );
        expect(dlRenamePlan.actions).toContainEqual({
            depth: 1,
            isDirectory: false,
            oldPath: "old.md",
            path: "moved.md",
            type: "rename_local"
        });
        const ulRenamePlan: SyncPlan = buildSyncPlan(
            renameLocal,
            renameRemote,
            renameState,
            t1,
            TEST_CONFIG_DIR,
            undefined,
            0,
            "upload_only"
        );
        expect(ulRenamePlan.actions.some((a: SyncAction) => a.type === "rename_local")).toBe(false);
        expect(ulRenamePlan.actions.find((a: SyncAction) => a.path === "old.md")?.type).toBe("upload");
        expect(ulRenamePlan.actions.find((a: SyncAction) => a.path === "moved.md")?.type).toBe("noop");

        // 5. Bounded remote-modified-delete warnings cap at util.MAX_SKIPPED_PATH_WARNINGS + summary
        const manyRemote: RemoteItem[] = [];
        const manyState: Record<string, SyncStateRecord> = {};
        const totalFiles: number = util.MAX_SKIPPED_PATH_WARNINGS + 3;
        for (let i: number = 0; i < totalFiles; i += 1) {
            const p: string = `bulk/file-${i}.md`;
            manyRemote.push(makeRemote(p, t1, 20, `etag-new-${i}`));
            manyState[p] = makeState(p, t0, t0, 10, `etag-old-${i}`);
        }
        const boundedPlan: SyncPlan = buildSyncPlan(
            [],
            manyRemote,
            manyState,
            t1,
            TEST_CONFIG_DIR,
            undefined,
            0,
            "upload_only"
        );
        const perFileWarnings: SyncLogEvent[] = boundedPlan.warnings.filter(
            (w: SyncLogEvent) =>
                w.message ===
                "Skipped remote deletion because the remote file was modified."
        );
        expect(perFileWarnings.length).toBe(util.MAX_SKIPPED_PATH_WARNINGS);
        expect(boundedPlan.warnings).toContainEqual({
            kind: "warning",
            message:
                "Skipped 3 additional remote deletion(s) because remote files were modified."
        });

        // 6. Mass-deletion accounting counts permitted deletions in one-way modes
        const dlRisk: MassDeletionSummary | null = evaluateMassDeletionRisk(
            dlPlan,
            10,
            { massDeleteFileThreshold: 1, massDeletePercentThreshold: 0 },
            TEST_CONFIG_DIR
        );
        expect(dlRisk?.deleteLocalCount).toBe(1);
        expect(dlRisk?.deleteRemoteCount).toBe(0);
        const ulRisk: MassDeletionSummary | null = evaluateMassDeletionRisk(
            ulPlan,
            10,
            { massDeleteFileThreshold: 1, massDeletePercentThreshold: 0 },
            TEST_CONFIG_DIR
        );
        expect(ulRisk?.deleteLocalCount).toBe(0);
        expect(ulRisk?.deleteRemoteCount).toBe(1);
    });

    it("enforces read-only remote guarantees, local-only conflict copies, 404 handling, noop state integrity, and mass-deletion guard in download_only runSync()", async () => {
        const t0: number = 1728928000000;
        const t1: number = 1728929000000;
        const enc = (s: string): ArrayBuffer => new TextEncoder().encode(s).buffer;
        const dec = (b: ArrayBuffer): string => new TextDecoder().decode(b);

        for (const strategy of ["keep_both", "newest_wins", "interactive"] as const) {
            const localFiles: Map<string, { content: ArrayBuffer; mtime: number }> = new Map([
                ["identical.md", { content: enc("same-bytes"), mtime: t1 }],
                ["conflict.md", { content: enc("local-version"), mtime: t1 }],
                ["local-edited.md", { content: enc("local-only-edit"), mtime: t1 }],
                ["remote-deleted.md", { content: enc("gone-on-remote"), mtime: t0 }]
            ]);
            const removedLocal: string[] = [];
            let stateJson: string = JSON.stringify({
                records: {
                    "conflict.md": makeState("conflict.md", t0, t0, 5, "e-c0"),
                    "identical.md": makeState("identical.md", t0, t0, 5, "e-i0"),
                    "local-edited.md": makeState("local-edited.md", t0, t0, 10, "e-le0"),
                    "remote-deleted.md": makeState("remote-deleted.md", t0, t0, 14, "e-rd0")
                },
                remoteTarget: "https://cloud.example.com/remote.php/dav/files/alice/Vault",
                version: 1
            });

            const adapter: DataAdapter = {
                exists: vi.fn(async (p: string): Promise<boolean> =>
                    p === TEST_STATE_PATH || localFiles.has(p)
                ),
                list: vi.fn(async (dir: string): Promise<ListedFiles> => ({
                    files: dir === "" ? Array.from(localFiles.keys()) : [],
                    folders: []
                })),
                mkdir: vi.fn(async (): Promise<void> => undefined),
                read: vi.fn(async (p: string): Promise<string> =>
                    p === TEST_STATE_PATH ? stateJson : ""
                ),
                readBinary: vi.fn(async (p: string): Promise<ArrayBuffer> => {
                    const entry = localFiles.get(p);
                    if (entry === undefined) {
                        throw new Error(`Missing local file: ${p}`);
                    }
                    return entry.content;
                }),
                remove: vi.fn(async (p: string): Promise<void> => {
                    removedLocal.push(p);
                    localFiles.delete(p);
                }),
                rmdir: vi.fn(async (): Promise<void> => undefined),
                stat: vi.fn(async (p: string): Promise<Stat | null> => {
                    if (p === TEST_STATE_PATH) {
                        return { ctime: t0, mtime: t0, size: stateJson.length, type: "file" };
                    }
                    const entry = localFiles.get(p);
                    if (entry === undefined) {
                        return null;
                    }
                    return {
                        ctime: entry.mtime,
                        mtime: entry.mtime,
                        size: entry.content.byteLength,
                        type: "file"
                    };
                }),
                trashLocal: vi.fn(async (p: string): Promise<void> => {
                    removedLocal.push(p);
                    localFiles.delete(p);
                }),
                write: vi.fn(async (p: string, data: string): Promise<void> => {
                    if (p === TEST_STATE_PATH) {
                        stateJson = data;
                    }
                }),
                writeBinary: vi.fn(
                    async (p: string, data: ArrayBuffer, opts?: { mtime?: number }): Promise<void> => {
                        localFiles.set(p, { content: data, mtime: opts?.mtime ?? t1 });
                    }
                )
            } as unknown as DataAdapter;

            const vault: Vault = {
                adapter,
                configDir: TEST_CONFIG_DIR
            } as unknown as Vault;
            const stateStore: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const ensureRemoteBaseDir = vi.fn(async (): Promise<void> => undefined);
            const uploadFile = vi.fn(async (): Promise<RemoteItem> => {
                throw new Error("uploadFile must not be called in download_only");
            });
            const uploadFileChunked = vi.fn(async (): Promise<RemoteItem> => {
                throw new Error("uploadFileChunked must not be called in download_only");
            });
            const createDirectory = vi.fn(async (): Promise<void> => {
                throw new Error("createDirectory must not be called in download_only");
            });
            const deleteItem = vi.fn(async (): Promise<void> => {
                throw new Error("deleteItem must not be called in download_only");
            });
            const moveItem = vi.fn(async (): Promise<void> => {
                throw new Error("moveItem must not be called in download_only");
            });
            const remoteBytes: Map<string, { buf: ArrayBuffer; etag: string; mtime: number }> =
                new Map([
                    ["identical.md", { buf: enc("same-bytes"), etag: "e-i1", mtime: t1 }],
                    ["conflict.md", { buf: enc("remote-version"), etag: "e-c1", mtime: t1 - 2000 }],
                    ["local-edited.md", { buf: enc("orig-bytes"), etag: "e-le0", mtime: t0 }]
                ]);
            const client: WebDavClient = {
                createDirectory,
                deleteItem,
                downloadFile: vi.fn(async (p: string): Promise<ArrayBuffer> => {
                    const entry = remoteBytes.get(p);
                    if (entry === undefined) {
                        throw new Error(`Missing remote file: ${p}`);
                    }
                    return entry.buf;
                }),
                downloadFileWithMetadata: vi.fn(async (p: string): Promise<DownloadedFile> => {
                    const entry = remoteBytes.get(p);
                    if (entry === undefined) {
                        throw new Error(`Missing remote file: ${p}`);
                    }
                    return { content: entry.buf, etag: entry.etag, mtime: entry.mtime };
                }),
                ensureRemoteBaseDir,
                getRemoteTarget: (): string =>
                    "https://cloud.example.com/remote.php/dav/files/alice/Vault",
                moveItem,
                uploadFile,
                uploadFileChunked,
                walkRemote: vi.fn(async (): Promise<RemoteItem[]> => [
                    makeRemote("identical.md", t1, 10, "e-i1"),
                    makeRemote("conflict.md", t1 - 2000, 14, "e-c1"),
                    makeRemote("local-edited.md", t0, 10, "e-le0")
                ])
            } as unknown as WebDavClient;

            const interactiveSpy = vi.fn(async (): Promise<ConflictResolutionDecision> => ({
                choice: "keep_local"
            }));
            const settings: VaultDavSettings = {
                ...DEFAULT_SETTINGS,
                conflictStrategy: strategy,
                ignorePatterns: "*.conflict-*",
                remoteBaseDir: "Vault",
                syncDirection: "download_only",
                url: "https://cloud.example.com",
                username: "alice"
            };
            const engine: SyncEngine = new SyncEngine(
                vault,
                client,
                stateStore,
                settings,
                null,
                null,
                null,
                interactiveSpy
            );

            const result: SyncResult = await engine.runSync();
            expect(result.errors, `strategy=${strategy}`).toEqual([]);
            expect(ensureRemoteBaseDir, `strategy=${strategy}`).not.toHaveBeenCalled();
            expect(uploadFile, `strategy=${strategy}`).not.toHaveBeenCalled();
            expect(uploadFileChunked, `strategy=${strategy}`).not.toHaveBeenCalled();
            expect(createDirectory, `strategy=${strategy}`).not.toHaveBeenCalled();
            expect(deleteItem, `strategy=${strategy}`).not.toHaveBeenCalled();
            expect(moveItem, `strategy=${strategy}`).not.toHaveBeenCalled();
            expect(interactiveSpy, `strategy=${strategy}`).not.toHaveBeenCalled();

            // Identical resolved without conflict copy; differing resolved with local-only untracked conflict copy
            expect(result.summary.conflictsIdentical, `strategy=${strategy}`).toBe(1);
            expect(result.summary.conflictsKeepBoth, `strategy=${strategy}`).toBe(1);
            expect(result.summary.bytesUploaded, `strategy=${strategy}`).toBe(0);
            expect(
                result.events.some(
                    (e: SyncLogEvent) =>
                        e.kind === "warning" &&
                        (e.message ?? "").includes("ignore rules")
                ),
                `strategy=${strategy} must emit no ignore-rule upload warning in download_only`
            ).toBe(false);
            expect(dec(localFiles.get("conflict.md")?.content ?? new ArrayBuffer(0))).toBe(
                "remote-version"
            );
            const conflictCopyKey: string | undefined = Array.from(localFiles.keys()).find((k) =>
                k.startsWith("conflict.conflict-")
            );
            expect(conflictCopyKey, `strategy=${strategy}`).toBeDefined();
            expect(
                dec(localFiles.get(conflictCopyKey ?? "")?.content ?? new ArrayBuffer(0))
            ).toBe("local-version");
            expect(stateStore.getRecord(conflictCopyKey ?? "")).toBeUndefined();
            expect(stateStore.getRecord("conflict.md")?.etag).toBe("e-c1");

            // Local-only edit is preserved untouched and its state record is NOT overwritten by refreshNoopStateRecord
            expect(dec(localFiles.get("local-edited.md")?.content ?? new ArrayBuffer(0))).toBe(
                "local-only-edit"
            );
            expect(stateStore.getRecord("local-edited.md")?.localMtime).toBe(t0);
            expect(stateStore.getRecord("local-edited.md")?.size).toBe(10);

            // Remotely deleted unchanged local file is removed
            expect(removedLocal).toContain("remote-deleted.md");
        }

        // 2. 404 base directory during walkRemote throws without deleting local files or calling MKCOL
        const localFiles404: Map<string, ArrayBuffer> = new Map([["keep.md", enc("precious")]]);
        const removeSpy404 = vi.fn(async (): Promise<void> => undefined);
        const adapter404: DataAdapter = {
            exists: vi.fn(async (p: string): Promise<boolean> => localFiles404.has(p)),
            list: vi.fn(async (): Promise<ListedFiles> => ({ files: ["keep.md"], folders: [] })),
            read: vi.fn(async (): Promise<string> => "{}"),
            remove: removeSpy404,
            stat: vi.fn(async (): Promise<Stat | null> => ({
                ctime: t0,
                mtime: t0,
                size: 8,
                type: "file"
            })),
            trashLocal: removeSpy404,
            write: vi.fn(async (): Promise<void> => undefined)
        } as unknown as DataAdapter;
        const ensure404 = vi.fn(async (): Promise<void> => undefined);
        const engine404: SyncEngine = new SyncEngine(
            { adapter: adapter404, configDir: TEST_CONFIG_DIR } as unknown as Vault,
            {
                ensureRemoteBaseDir: ensure404,
                getRemoteTarget: (): string =>
                    "https://cloud.example.com/remote.php/dav/files/alice/Missing",
                walkRemote: vi.fn(async (): Promise<RemoteItem[]> => {
                    throw new Error('WebDAV PROPFIND "" failed with HTTP 404');
                })
            } as unknown as WebDavClient,
            new SyncStateStore(adapter404, TEST_STATE_PATH, TEST_CONFIG_DIR),
            { ...DEFAULT_SETTINGS, syncDirection: "download_only" }
        );
        await expect(engine404.runSync()).rejects.toThrow("HTTP 404");
        expect(ensure404).not.toHaveBeenCalled();
        expect(removeSpy404).not.toHaveBeenCalled();

        // 3. Mass-deletion threshold aborts download_only delete_local fail-closed
        const massAdapter: DataAdapter = {
            exists: vi.fn(async (p: string): Promise<boolean> =>
                p === TEST_STATE_PATH || p === "a.md" || p === "b.md"
            ),
            list: vi.fn(async (): Promise<ListedFiles> => ({
                files: ["a.md", "b.md"],
                folders: []
            })),
            read: vi.fn(async (): Promise<string> =>
                JSON.stringify({
                    records: {
                        "a.md": makeState("a.md", t0, t0, 4, "e-a"),
                        "b.md": makeState("b.md", t0, t0, 4, "e-b")
                    },
                    remoteTarget: "https://cloud.example.com/remote.php/dav/files/alice/Vault",
                    version: 1
                })
            ),
            remove: vi.fn(async (): Promise<void> => undefined),
            stat: vi.fn(async (): Promise<Stat | null> => ({
                ctime: t0,
                mtime: t0,
                size: 4,
                type: "file"
            })),
            trashLocal: vi.fn(async (): Promise<void> => undefined),
            write: vi.fn(async (): Promise<void> => undefined)
        } as unknown as DataAdapter;
        const massEngine: SyncEngine = new SyncEngine(
            { adapter: massAdapter, configDir: TEST_CONFIG_DIR } as unknown as Vault,
            {
                ensureRemoteBaseDir: vi.fn(async (): Promise<void> => undefined),
                getRemoteTarget: (): string =>
                    "https://cloud.example.com/remote.php/dav/files/alice/Vault",
                walkRemote: vi.fn(async (): Promise<RemoteItem[]> => [])
            } as unknown as WebDavClient,
            new SyncStateStore(massAdapter, TEST_STATE_PATH, TEST_CONFIG_DIR),
            {
                ...DEFAULT_SETTINGS,
                massDeleteFileThreshold: 2,
                massDeletePercentThreshold: 0,
                syncDirection: "download_only"
            },
            null,
            null,
            null
        );
        const massResult: SyncResult = await massEngine.runSync();
        expect(massResult.aborted).toBe(true);
        expect(massAdapter.remove).not.toHaveBeenCalled();
        expect(massAdapter.trashLocal).not.toHaveBeenCalled();
    });

    it("enforces zero local mutations, conflict overwrite, remote-modified-delete warning, noop state integrity, and mass-deletion guard in upload_only runSync()", async () => {
        const t0: number = 1728928000000;
        const t1: number = 1728929000000;
        const enc = (s: string): ArrayBuffer => new TextEncoder().encode(s).buffer;

        const localFiles: Map<string, { content: ArrayBuffer; mtime: number }> = new Map([
            ["Sub/conflict.md", { content: enc("local-wins"), mtime: t1 }],
            ["Sub/remote-edited.md", { content: enc("local-stale"), mtime: t0 }]
        ]);
        let stateJson: string = JSON.stringify({
            records: {
                Sub: makeState("Sub", t0, t0, 0, "dir-etag-0", true),
                "Sub/conflict.md": makeState("Sub/conflict.md", t0, t0, 4, "e-c0"),
                "Sub/deleted-clean.md": makeState("Sub/deleted-clean.md", t0, t0, 4, "e-dc0"),
                "Sub/deleted-modified.md": makeState("Sub/deleted-modified.md", t0, t0, 4, "e-dm0"),
                "Sub/remote-edited.md": makeState("Sub/remote-edited.md", t0, t0, 11, "e-re0")
            },
            remoteTarget: "https://cloud.example.com/remote.php/dav/files/alice/Vault",
            version: 1
        });
        const writeBinary = vi.fn(async (): Promise<void> => {
            throw new Error("writeBinary must not be called in upload_only");
        });
        const mkdir = vi.fn(async (p: string): Promise<void> => {
            if (!p.startsWith(TEST_CONFIG_DIR)) {
                throw new Error(`vault mkdir must not be called in upload_only: ${p}`);
            }
        });
        const remove = vi.fn(async (): Promise<void> => {
            throw new Error("remove must not be called in upload_only");
        });
        const rmdir = vi.fn(async (): Promise<void> => {
            throw new Error("rmdir must not be called in upload_only");
        });
        const trashLocal = vi.fn(async (): Promise<void> => {
            throw new Error("trashLocal must not be called in upload_only");
        });
        const rename = vi.fn(async (): Promise<void> => {
            throw new Error("rename must not be called in upload_only");
        });
        const adapter: DataAdapter = {
            exists: vi.fn(async (p: string): Promise<boolean> =>
                p === TEST_STATE_PATH || p === "Sub" || localFiles.has(p)
            ),
            list: vi.fn(async (dir: string): Promise<ListedFiles> => {
                if (dir === "") {
                    return { files: [], folders: ["Sub"] };
                }
                if (dir === "Sub") {
                    return {
                        files: ["Sub/conflict.md", "Sub/remote-edited.md"],
                        folders: []
                    };
                }
                return { files: [], folders: [] };
            }),
            mkdir,
            read: vi.fn(async (p: string): Promise<string> =>
                p === TEST_STATE_PATH ? stateJson : ""
            ),
            readBinary: vi.fn(async (p: string): Promise<ArrayBuffer> => {
                const entry = localFiles.get(p);
                if (entry === undefined) {
                    throw new Error(`Missing local file: ${p}`);
                }
                return entry.content;
            }),
            remove,
            rename,
            rmdir,
            stat: vi.fn(async (p: string): Promise<Stat | null> => {
                if (p === TEST_STATE_PATH) {
                    return { ctime: t0, mtime: t0, size: stateJson.length, type: "file" };
                }
                if (p === "Sub") {
                    return { ctime: t0, mtime: t0, size: 0, type: "folder" };
                }
                const entry = localFiles.get(p);
                if (entry === undefined) {
                    return null;
                }
                return {
                    ctime: entry.mtime,
                    mtime: entry.mtime,
                    size: entry.content.byteLength,
                    type: "file"
                };
            }),
            trashLocal,
            write: vi.fn(async (p: string, data: string): Promise<void> => {
                if (p === TEST_STATE_PATH) {
                    stateJson = data;
                }
            }),
            writeBinary
        } as unknown as DataAdapter;
        const fileManager: FileManager = {
            renameFile: vi.fn(async (): Promise<void> => {
                throw new Error("renameFile must not be called in upload_only");
            }),
            trashFile: vi.fn(async (): Promise<void> => {
                throw new Error("trashFile must not be called in upload_only");
            })
        } as unknown as FileManager;
        const uploadedPaths: string[] = [];
        const deletedRemotePaths: string[] = [];
        const client: WebDavClient = {
            createDirectory: vi.fn(async (): Promise<void> => undefined),
            deleteItem: vi.fn(async (p: string): Promise<void> => {
                deletedRemotePaths.push(p);
            }),
            downloadFile: vi.fn(async (): Promise<ArrayBuffer> => {
                throw new Error("downloadFile must not be called in upload_only");
            }),
            downloadFileWithMetadata: vi.fn(async (): Promise<DownloadedFile> => {
                throw new Error("downloadFileWithMetadata must not be called in upload_only");
            }),
            ensureRemoteBaseDir: vi.fn(async (): Promise<void> => undefined),
            getRemoteTarget: (): string =>
                "https://cloud.example.com/remote.php/dav/files/alice/Vault",
            uploadFile: vi.fn(async (p: string, buf: ArrayBuffer): Promise<RemoteItem> => {
                uploadedPaths.push(p);
                return makeRemote(p, t1, buf.byteLength, "e-uploaded");
            }),
            walkRemote: vi.fn(async (): Promise<RemoteItem[]> => [
                makeRemote("Sub", t1, 0, "dir-etag-1", true),
                makeRemote("Sub/conflict.md", t1, 15, "e-c1"),
                makeRemote("Sub/deleted-clean.md", t0, 4, "e-dc0"),
                makeRemote("Sub/deleted-modified.md", t1, 18, "e-dm1"),
                makeRemote("Sub/remote-edited.md", t1, 20, "e-re1")
            ])
        } as unknown as WebDavClient;

        const stateStore: SyncStateStore = new SyncStateStore(
            adapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const engine: SyncEngine = new SyncEngine(
            { adapter, configDir: TEST_CONFIG_DIR } as unknown as Vault,
            client,
            stateStore,
            {
                ...DEFAULT_SETTINGS,
                massDeleteFileThreshold: 50,
                massDeletePercentThreshold: 0,
                syncDirection: "upload_only"
            },
            null,
            null,
            null,
            null,
            fileManager
        );
        const result: SyncResult = await engine.runSync();
        expect(result.errors).toEqual([]);
        expect(writeBinary).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
        expect(rmdir).not.toHaveBeenCalled();
        expect(trashLocal).not.toHaveBeenCalled();
        expect(rename).not.toHaveBeenCalled();
        expect(fileManager.renameFile).not.toHaveBeenCalled();
        expect(fileManager.trashFile).not.toHaveBeenCalled();

        expect(uploadedPaths).toEqual(["Sub/conflict.md"]);
        expect(deletedRemotePaths).toEqual(["Sub/deleted-clean.md"]);
        expect(stateStore.getRecord("Sub/deleted-modified.md")).toBeUndefined();
        expect(result.events).toContainEqual({
            isDirectory: false,
            kind: "warning",
            message: "Skipped remote deletion because the remote file was modified.",
            path: "Sub/deleted-modified.md"
        });
        // Ignored remote edit does not corrupt stateStore and taints parent directory ETag
        expect(stateStore.getRecord("Sub/remote-edited.md")?.etag).toBe("e-re0");
        expect(stateStore.getRecord("Sub")?.etag).toBe("");

        // Mass-deletion threshold aborts upload_only delete_remote fail-closed
        const massClient: WebDavClient = {
            deleteItem: vi.fn(async (): Promise<void> => undefined),
            ensureRemoteBaseDir: vi.fn(async (): Promise<void> => undefined),
            getRemoteTarget: (): string =>
                "https://cloud.example.com/remote.php/dav/files/alice/Vault",
            walkRemote: vi.fn(async (): Promise<RemoteItem[]> => [
                makeRemote("x.md", t0, 4, "e-x"),
                makeRemote("y.md", t0, 4, "e-y")
            ])
        } as unknown as WebDavClient;
        const massAdapter: DataAdapter = {
            exists: vi.fn(async (p: string): Promise<boolean> => p === TEST_STATE_PATH),
            list: vi.fn(async (): Promise<ListedFiles> => ({ files: [], folders: [] })),
            read: vi.fn(async (): Promise<string> =>
                JSON.stringify({
                    records: {
                        "x.md": makeState("x.md", t0, t0, 4, "e-x"),
                        "y.md": makeState("y.md", t0, t0, 4, "e-y")
                    },
                    remoteTarget: "https://cloud.example.com/remote.php/dav/files/alice/Vault",
                    version: 1
                })
            ),
            stat: vi.fn(async (): Promise<Stat | null> => null),
            write: vi.fn(async (): Promise<void> => undefined)
        } as unknown as DataAdapter;
        const massEngine: SyncEngine = new SyncEngine(
            { adapter: massAdapter, configDir: TEST_CONFIG_DIR } as unknown as Vault,
            massClient,
            new SyncStateStore(massAdapter, TEST_STATE_PATH, TEST_CONFIG_DIR),
            {
                ...DEFAULT_SETTINGS,
                massDeleteFileThreshold: 2,
                massDeletePercentThreshold: 0,
                syncDirection: "upload_only"
            }
        );
        const massRes: SyncResult = await massEngine.runSync();
        expect(massRes.aborted).toBe(true);
        expect(massClient.deleteItem).not.toHaveBeenCalled();
    });

    it("enforces defense-in-depth direction guards when executePlan(), executeConflict(), executeUpload(), and executeDownload() are invoked directly", async () => {
        const t0: number = 1728928000000;
        const t1: number = 1728929000000;
        const enc = (s: string): ArrayBuffer => new TextEncoder().encode(s).buffer;

        const createFixture = (direction: "download_only" | "upload_only") => {
            const adapter: DataAdapter = {
                exists: vi.fn(async (): Promise<boolean> => true),
                list: vi.fn(async (): Promise<ListedFiles> => ({ files: [], folders: [] })),
                mkdir: vi.fn(async (): Promise<void> => undefined),
                read: vi.fn(async (): Promise<string> => "{}"),
                readBinary: vi.fn(async (): Promise<ArrayBuffer> => enc("payload")),
                remove: vi.fn(async (): Promise<void> => undefined),
                rename: vi.fn(async (): Promise<void> => undefined),
                rmdir: vi.fn(async (): Promise<void> => undefined),
                stat: vi.fn(async (p: string): Promise<Stat | null> => {
                    if (
                        p === TEST_CONFIG_DIR ||
                        (p.startsWith(`${TEST_CONFIG_DIR}/`) &&
                            p !== TEST_STATE_PATH)
                    ) {
                        return { ctime: t1, mtime: t1, size: 0, type: "folder" };
                    }
                    return {
                        ctime: t1,
                        mtime: t1,
                        size: 7,
                        type: "file"
                    };
                }),
                trashLocal: vi.fn(async (): Promise<void> => undefined),
                write: vi.fn(async (): Promise<void> => undefined),
                writeBinary: vi.fn(async (): Promise<void> => undefined)
            } as unknown as DataAdapter;
            const client: WebDavClient = {
                createDirectory: vi.fn(async (): Promise<void> => undefined),
                deleteItem: vi.fn(async (): Promise<void> => undefined),
                downloadFile: vi.fn(async (): Promise<ArrayBuffer> => enc("remote")),
                downloadFileWithMetadata: vi.fn(async (): Promise<DownloadedFile> => ({
                    content: enc("remote"),
                    etag: "e-rem",
                    mtime: t1
                })),
                uploadFile: vi.fn(async (p: string, b: ArrayBuffer): Promise<RemoteItem> =>
                    makeRemote(p, t1, b.byteLength, "e-up")
                )
            } as unknown as WebDavClient;
            const stateStore: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const settings: VaultDavSettings = {
                ...DEFAULT_SETTINGS,
                massDeleteFileThreshold: 1,
                massDeletePercentThreshold: 0,
                maxFileSizeMB: 1,
                syncDirection: direction
            };
            const engine: SyncEngine = new SyncEngine(
                { adapter, configDir: TEST_CONFIG_DIR } as unknown as Vault,
                client,
                stateStore,
                settings
            );
            return { adapter, client, engine, stateStore };
        };

        // 1. Direct executeUpload / executeDownload direction refusals
        const dl = createFixture("download_only");
        await expect(
            dl.engine.executeUpload(
                "note.md",
                new Map([["note.md", makeLocal("note.md", t1, 7)]]),
                t1
            )
        ).rejects.toThrow("Upload refused in download-only mode: note.md");
        expect(dl.client.uploadFile).not.toHaveBeenCalled();

        const ul = createFixture("upload_only");
        await expect(
            ul.engine.executeDownload(
                "note.md",
                new Map([["note.md", makeRemote("note.md", t1, 7, "e-1")]]),
                t1
            )
        ).rejects.toThrow("Download refused in upload-only mode: note.md");
        expect(ul.client.downloadFileWithMetadata).not.toHaveBeenCalled();

        // 2. Direct executeConflict in upload_only: oversized rejected before upload, normal uploads directly
        await expect(
            ul.engine.executeConflict(
                { depth: 1, isDirectory: false, path: "big.bin", type: "conflict" },
                new Map([["big.bin", makeLocal("big.bin", t1, 2 * 1024 * 1024)]]),
                new Map([["big.bin", makeRemote("big.bin", t1, 2 * 1024 * 1024, "e-big")]]),
                new Set(["big.bin"]),
                t1
            )
        ).rejects.toThrow("Skipped file exceeding maximum file size limit.");
        expect(ul.client.uploadFile).not.toHaveBeenCalled();

        const conflictOutcome = await ul.engine.executeConflict(
            { depth: 1, isDirectory: false, path: "note.md", type: "conflict" },
            new Map([["note.md", makeLocal("note.md", t1, 7)]]),
            new Map([["note.md", makeRemote("note.md", t1, 5, "e-old")]]),
            new Set(["note.md"]),
            t1
        );
        expect(conflictOutcome).toEqual({
            bytesDownloaded: 0,
            bytesUploaded: 7,
            resolution: "newest_wins_local",
            size: 7
        });
        expect(ul.adapter.writeBinary).not.toHaveBeenCalled();
        expect(ul.client.uploadFile).toHaveBeenCalledTimes(1);

        // 3. Direct executePlan normalization in download_only preserves ancestor protection & skips dropped mass-deletes
        const dlPlanRes: SyncResult = await dl.engine.executePlan(
            {
                actions: [
                    { depth: 1, isDirectory: false, path: "gone.md", type: "delete_remote" },
                    { depth: 1, isDirectory: true, path: "KeepParent", type: "delete_local" },
                    { depth: 2, isDirectory: false, path: "KeepParent/local.md", type: "upload" },
                    { depth: 2, isDirectory: true, path: "KeepParent/Sub", type: "create_remote_dir" }
                ],
                timestamp: t1,
                warnings: []
            },
            [
                makeLocal("KeepParent", t0, 0, true),
                makeLocal("KeepParent/local.md", t1, 7)
            ],
            [makeRemote("gone.md", t0, 5, "e-g")]
        );
        expect(dlPlanRes.aborted).toBeUndefined();
        expect(dlPlanRes.errors).toEqual([
            "KeepParent: Directory deletion aborted because child item remains in KeepParent"
        ]);
        expect(dl.client.deleteItem).not.toHaveBeenCalled();
        expect(dl.client.uploadFile).not.toHaveBeenCalled();
        expect(dl.client.createDirectory).not.toHaveBeenCalled();
        expect(dl.adapter.rmdir).not.toHaveBeenCalled();
        expect(dl.adapter.trashLocal).not.toHaveBeenCalled();

        // 4. Direct executePlan normalization in upload_only preserves ancestor protection, skips dropped mass-deletes, rewrites stray conflict to upload
        const ul2 = createFixture("upload_only");
        const ulPlanRes: SyncResult = await ul2.engine.executePlan(
            {
                actions: [
                    { depth: 1, isDirectory: false, path: "gone.md", type: "delete_local" },
                    { depth: 1, isDirectory: true, path: "KeepRemote", type: "delete_remote" },
                    { depth: 2, isDirectory: false, path: "KeepRemote/rem.md", type: "download" },
                    { depth: 2, isDirectory: true, path: "KeepRemote/Sub", type: "create_local_dir" },
                    {
                        depth: 2,
                        isDirectory: false,
                        oldPath: "KeepRemote/old.md",
                        path: "KeepRemote/new.md",
                        type: "rename_local"
                    },
                    {
                        conflictCopyPath: "stray.conflict-1.md",
                        depth: 1,
                        isDirectory: false,
                        path: "stray.md",
                        type: "conflict"
                    }
                ],
                timestamp: t1,
                warnings: []
            },
            [makeLocal("stray.md", t1, 7)],
            [
                makeRemote("KeepRemote", t0, 0, "e-kr", true),
                makeRemote("KeepRemote/rem.md", t1, 6, "e-rem"),
                makeRemote("stray.md", t1, 6, "e-stray")
            ]
        );
        expect(ulPlanRes.aborted).toBeUndefined();
        expect(ulPlanRes.errors).toEqual([
            "KeepRemote: Directory deletion aborted because child item remains in KeepRemote"
        ]);
        expect(ulPlanRes.uploaded).toBe(1);
        expect(ul2.client.deleteItem).not.toHaveBeenCalled();
        expect(ul2.client.downloadFileWithMetadata).not.toHaveBeenCalled();
        expect(ul2.adapter.writeBinary).not.toHaveBeenCalled();
        expect(ul2.adapter.mkdir).not.toHaveBeenCalledWith("KeepRemote/Sub");
        expect(ul2.adapter.rename).not.toHaveBeenCalled();
        expect(ul2.adapter.trashLocal).not.toHaveBeenCalled();
    });

    it("enforces download_only early return and upload_only conflict/ignore/remote-modified-delete semantics in runTargetedSync()", async () => {
        const t0: number = 1728928000000;
        const t1: number = 1728929000000;
        const enc = (s: string): ArrayBuffer => new TextEncoder().encode(s).buffer;

        // 1. download_only returns empty SyncResult with zero network or ignore-file I/O
        const dlAdapter: DataAdapter = {
            exists: vi.fn(async (): Promise<boolean> => {
                throw new Error("exists must not be called in download_only runTargetedSync");
            }),
            read: vi.fn(async (): Promise<string> => {
                throw new Error("read must not be called in download_only runTargetedSync");
            }),
            stat: vi.fn(async (): Promise<Stat | null> => {
                throw new Error("stat must not be called in download_only runTargetedSync");
            })
        } as unknown as DataAdapter;
        const dlClient: WebDavClient = {
            ensureRemoteBaseDir: vi.fn(async (): Promise<void> => {
                throw new Error("ensureRemoteBaseDir must not be called");
            }),
            statRemote: vi.fn(async (): Promise<RemoteItem | null> => {
                throw new Error("statRemote must not be called");
            })
        } as unknown as WebDavClient;
        const dlEngine: SyncEngine = new SyncEngine(
            { adapter: dlAdapter, configDir: TEST_CONFIG_DIR } as unknown as Vault,
            dlClient,
            new SyncStateStore(dlAdapter, TEST_STATE_PATH, TEST_CONFIG_DIR),
            { ...DEFAULT_SETTINGS, syncDirection: "download_only" }
        );
        const dlTargetedRes: SyncResult = await dlEngine.runTargetedSync([
            { isDirectory: false, path: "note.md", timestamp: t1, type: "modify" }
        ]);
        expect(dlTargetedRes.errors).toEqual([]);
        expect(dlTargetedRes.uploaded).toBe(0);
        expect(dlTargetedRes.downloaded).toBe(0);
        expect(dlAdapter.exists).not.toHaveBeenCalled();
        expect(dlClient.ensureRemoteBaseDir).not.toHaveBeenCalled();

        // 2. upload_only targeted sync: conflict overwrites remote, remote-only mod ignored & dir tainted, remote-modified delete skipped with bounded warnings + ancestor dir protected
        const localFiles: Map<string, { content: ArrayBuffer; mtime: number }> = new Map([
            ["Dir/conflict.md", { content: enc("local-conflict"), mtime: t1 }],
            ["Dir/untracked-conflict.md", { content: enc("local-new"), mtime: t1 }],
            ["Dir/remote-only-mod.md", { content: enc("unchanged-loc"), mtime: t0 }]
        ]);
        const initialRecords: Record<string, SyncStateRecord> = {
            Dir: makeState("Dir", t0, t0, 0, "dir-etag-0", true),
            "Dir/conflict.md": makeState("Dir/conflict.md", t0, t0, 5, "e-c0"),
            "Dir/remote-only-mod.md": makeState("Dir/remote-only-mod.md", t0, t0, 13, "e-rm0"),
            ProtectedDir: makeState("ProtectedDir", t0, t0, 0, "pdir-etag-0", true)
        };
        const remoteStatMap: Map<string, RemoteItem> = new Map([
            ["Dir", makeRemote("Dir", t0, 0, "dir-etag-0", true)],
            ["Dir/conflict.md", makeRemote("Dir/conflict.md", t1, 20, "e-c1")],
            ["Dir/untracked-conflict.md", makeRemote("Dir/untracked-conflict.md", t1, 20, "e-uc1")],
            ["Dir/remote-only-mod.md", makeRemote("Dir/remote-only-mod.md", t1, 30, "e-rm1")],
            ["ProtectedDir", makeRemote("ProtectedDir", t0, 0, "pdir-etag-0", true)]
        ]);
        const deleteEvents: QueuedVaultEvent[] = [];
        const totalModDeletes: number = util.MAX_SKIPPED_PATH_WARNINGS + 2;
        for (let i: number = 0; i < totalModDeletes; i += 1) {
            const p: string = `ProtectedDir/del-${i}.md`;
            initialRecords[p] = makeState(p, t0, t0, 5, `e-d0-${i}`);
            remoteStatMap.set(p, makeRemote(p, t1, 9, `e-d1-${i}`));
            deleteEvents.push({
                isDirectory: false,
                path: p,
                timestamp: t1,
                type: "delete"
            });
        }
        deleteEvents.push({
            isDirectory: true,
            path: "ProtectedDir",
            timestamp: t1,
            type: "delete"
        });

        let stateJson: string = JSON.stringify({
            records: initialRecords,
            remoteTarget: "https://cloud.example.com/remote.php/dav/files/alice/Vault",
            version: 1
        });
        const ulAdapter: DataAdapter = {
            exists: vi.fn(async (p: string): Promise<boolean> =>
                p === TEST_STATE_PATH || p === "Dir" || localFiles.has(p)
            ),
            mkdir: vi.fn(async (): Promise<void> => undefined),
            read: vi.fn(async (p: string): Promise<string> =>
                p === TEST_STATE_PATH ? stateJson : ""
            ),
            readBinary: vi.fn(async (p: string): Promise<ArrayBuffer> => {
                const entry = localFiles.get(p);
                if (entry === undefined) {
                    throw new Error(`Missing local file: ${p}`);
                }
                return entry.content;
            }),
            stat: vi.fn(async (p: string): Promise<Stat | null> => {
                if (p === TEST_STATE_PATH) {
                    return { ctime: t0, mtime: t0, size: stateJson.length, type: "file" };
                }
                const entry = localFiles.get(p);
                if (entry === undefined) {
                    return null;
                }
                return {
                    ctime: entry.mtime,
                    mtime: entry.mtime,
                    size: entry.content.byteLength,
                    type: "file"
                };
            }),
            write: vi.fn(async (p: string, data: string): Promise<void> => {
                if (p === TEST_STATE_PATH) {
                    stateJson = data;
                }
            }),
            writeBinary: vi.fn(async (): Promise<void> => {
                throw new Error("writeBinary must not be called in upload_only targeted sync");
            })
        } as unknown as DataAdapter;
        const uploadedPaths: string[] = [];
        const deletedRemotePaths: string[] = [];
        const ulClient: WebDavClient = {
            createDirectory: vi.fn(async (): Promise<void> => undefined),
            deleteItem: vi.fn(async (p: string): Promise<void> => {
                deletedRemotePaths.push(p);
            }),
            downloadFileWithMetadata: vi.fn(async (): Promise<DownloadedFile> => {
                throw new Error("download must not be called in upload_only targeted sync");
            }),
            ensureRemoteBaseDir: vi.fn(async (): Promise<void> => undefined),
            getRemoteTarget: (): string =>
                "https://cloud.example.com/remote.php/dav/files/alice/Vault",
            statRemote: vi.fn(async (p: string): Promise<RemoteItem | null> =>
                remoteStatMap.get(p) ?? null
            ),
            uploadFile: vi.fn(async (p: string, b: ArrayBuffer): Promise<RemoteItem> => {
                uploadedPaths.push(p);
                return makeRemote(p, t1, b.byteLength, "e-up");
            })
        } as unknown as WebDavClient;
        const ulStateStore: SyncStateStore = new SyncStateStore(
            ulAdapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const ulEngine: SyncEngine = new SyncEngine(
            { adapter: ulAdapter, configDir: TEST_CONFIG_DIR } as unknown as Vault,
            ulClient,
            ulStateStore,
            {
                ...DEFAULT_SETTINGS,
                massDeleteFileThreshold: 0,
                massDeletePercentThreshold: 0,
                syncDirection: "upload_only"
            }
        );

        const ulTargetedRes: SyncResult = await ulEngine.runTargetedSync([
            { isDirectory: false, path: "Dir/conflict.md", timestamp: t1, type: "modify" },
            { isDirectory: false, path: "Dir/untracked-conflict.md", timestamp: t1, type: "create" },
            { isDirectory: false, path: "Dir/remote-only-mod.md", timestamp: t1, type: "modify" },
            ...deleteEvents
        ]);
        expect(ulTargetedRes.errors).toEqual([]);
        expect(ulTargetedRes.downloaded).toBe(0);
        expect(ulTargetedRes.deletedRemote).toBe(0);
        expect(uploadedPaths.sort()).toEqual([
            "Dir/conflict.md",
            "Dir/untracked-conflict.md"
        ]);
        expect(deletedRemotePaths).toEqual([]);
        expect(ulAdapter.writeBinary).not.toHaveBeenCalled();
        // Remote-only mod left state intact and tainted Dir's ETag
        expect(ulStateStore.getRecord("Dir/remote-only-mod.md")?.etag).toBe("e-rm0");
        expect(ulStateStore.getRecord("Dir")?.etag).toBe("");
        // Remote-modified deletes pruned state, protected ProtectedDir, tainted ProtectedDir, and emitted bounded warnings + summary
        expect(ulStateStore.getRecord("ProtectedDir/del-0.md")).toBeUndefined();
        expect(ulStateStore.getRecord("ProtectedDir")?.etag).toBe("");
        const targetedModWarnings: SyncLogEvent[] = ulTargetedRes.events.filter(
            (e: SyncLogEvent) =>
                e.kind === "warning" &&
                e.message ===
                    "Skipped remote deletion because the remote file was modified."
        );
        expect(targetedModWarnings.length).toBe(util.MAX_SKIPPED_PATH_WARNINGS);
        expect(ulTargetedRes.events).toContainEqual({
            kind: "warning",
            message:
                "Skipped 2 additional remote deletion(s) because remote files were modified."
        });
        expect(ulTargetedRes.summary.warnings).toBe(util.MAX_SKIPPED_PATH_WARNINGS + 1);
    });

    it("bypasses directory ETag pruning on runSync(signal, { forceFullWalk: true }), avoids pre-walk state writes, resets syncsSinceFullWalk on clean run, and preserves it on error, abort, or cancel", async () => {
        const t0: number = 1728928000000;
        const target: string =
            "https://cloud.example.com/remote.php/dav/files/alice/Vault";
        const emptyIgnoreSig: string = util.computeIgnoreRulesSignature([]);

        const runScenario = async (
            mode: "abort" | "cancel" | "clean" | "error",
            forceFullWalk: boolean = true
        ) => {
            const callOrder: string[] = [];
            let stateJson: string = JSON.stringify({
                ignoreRulesSignature: emptyIgnoreSig,
                maxFileSizeMB: 0,
                records: {
                    Notes: makeState("Notes", t0, t0, 0, "etag-dir-1", true),
                    "Notes/a.md": makeState("Notes/a.md", t0, t0, 5, "etag-a")
                },
                remoteTarget: target,
                syncsSinceFullWalk: 4,
                version: 1
            });
            const adapter: DataAdapter = {
                exists: vi.fn(async (p: string): Promise<boolean> =>
                    p === TEST_STATE_PATH || p === "Notes" || (mode !== "abort" && p === "Notes/a.md")
                ),
                list: vi.fn(async (dir: string): Promise<ListedFiles> => {
                    if (dir === "") {
                        return { files: [], folders: ["Notes"] };
                    }
                    if (dir === "Notes") {
                        return {
                            files: mode === "abort" ? [] : ["Notes/a.md"],
                            folders: []
                        };
                    }
                    return { files: [], folders: [] };
                }),
                mkdir: vi.fn(async (): Promise<void> => undefined),
                read: vi.fn(async (p: string): Promise<string> =>
                    p === TEST_STATE_PATH ? stateJson : ""
                ),
                readBinary: vi.fn(async (): Promise<ArrayBuffer> => new Uint8Array([1, 2, 3, 4, 5]).buffer),
                stat: vi.fn(async (p: string): Promise<Stat | null> => {
                    if (p === TEST_STATE_PATH) {
                        return { ctime: t0, mtime: t0, size: stateJson.length, type: "file" };
                    }
                    if (p === "Notes") {
                        return { ctime: t0, mtime: t0, size: 0, type: "folder" };
                    }
                    if (p === "Notes/a.md" && mode !== "abort") {
                        return {
                            ctime: t0,
                            mtime: mode === "error" || mode === "cancel" ? t0 + 5000 : t0,
                            size: 5,
                            type: "file"
                        };
                    }
                    return null;
                }),
                write: vi.fn(async (p: string, data: string): Promise<void> => {
                    if (p === TEST_STATE_PATH) {
                        callOrder.push("saveState");
                        stateJson = data;
                    }
                })
            } as unknown as DataAdapter;

            const controller: AbortController = new AbortController();
            const walkOptionsSeen: Array<RemoteWalkOptions | undefined> = [];
            const client: WebDavClient = {
                ensureRemoteBaseDir: vi.fn(async (): Promise<void> => undefined),
                getRemoteTarget: (): string => target,
                uploadFile: vi.fn(async (): Promise<RemoteItem> => {
                    if (mode === "cancel") {
                        controller.abort();
                        throw new SyncCancelledError();
                    }
                    if (mode === "error") {
                        throw new Error("Simulated upload failure");
                    }
                    return makeRemote("Notes/a.md", t0, 5, "etag-a");
                }),
                walkRemote: vi.fn(async (opts?: RemoteWalkOptions): Promise<RemoteItem[]> => {
                    callOrder.push("walkRemote");
                    walkOptionsSeen.push(opts);
                    return [
                        makeRemote("Notes", t0, 0, "etag-dir-1", true),
                        makeRemote("Notes/a.md", t0, 5, "etag-a")
                    ];
                })
            } as unknown as WebDavClient;

            const stateStore: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const engine: SyncEngine = new SyncEngine(
                { adapter, configDir: TEST_CONFIG_DIR } as unknown as Vault,
                client,
                stateStore,
                {
                    ...DEFAULT_SETTINGS,
                    massDeleteFileThreshold: mode === "abort" ? 1 : 50,
                    massDeletePercentThreshold: 0
                }
            );
            const result: SyncResult = forceFullWalk
                ? await engine.runSync(controller.signal, {
                      forceFullWalk: true
                  })
                : await engine.runSync(controller.signal);
            return { callOrder, result, stateStore, walkOptionsSeen };
        };

        // 0. Baseline without forceFullWalk: pruning is enabled on this fixture
        const baselinePruned = await runScenario("clean", false);
        expect(baselinePruned.result.errors).toEqual([]);
        expect(baselinePruned.walkOptionsSeen[0]?.canPruneDirectory).toBeTypeOf(
            "function"
        );
        expect(baselinePruned.stateStore.getSyncsSinceFullWalk()).toBe(5);

        // 1. Clean run: bypasses pruning, zero pre-walk state writes, resets syncsSinceFullWalk to 0
        const clean = await runScenario("clean");
        expect(clean.result.errors).toEqual([]);
        expect(clean.walkOptionsSeen[0]?.canPruneDirectory).toBeUndefined();
        expect(clean.callOrder[0]).toBe("walkRemote");
        expect(clean.stateStore.getSyncsSinceFullWalk()).toBe(0);

        // 2. Error run: bypasses pruning and preserves syncsSinceFullWalk === 4
        const errored = await runScenario("error");
        expect(errored.result.errors.length).toBe(1);
        expect(errored.walkOptionsSeen[0]?.canPruneDirectory).toBeUndefined();
        expect(errored.stateStore.getSyncsSinceFullWalk()).toBe(4);

        // 3. Mass-deletion abort: bypasses pruning and preserves syncsSinceFullWalk === 4
        const aborted = await runScenario("abort");
        expect(aborted.result.aborted).toBe(true);
        expect(aborted.walkOptionsSeen[0]?.canPruneDirectory).toBeUndefined();
        expect(aborted.stateStore.getSyncsSinceFullWalk()).toBe(4);

        // 4. Cancelled run: bypasses pruning and preserves syncsSinceFullWalk === 4
        const cancelled = await runScenario("cancel");
        expect(cancelled.result.cancelled).toBe(true);
        expect(cancelled.walkOptionsSeen[0]?.canPruneDirectory).toBeUndefined();
        expect(cancelled.stateStore.getSyncsSinceFullWalk()).toBe(4);
    });

    it("does not overwrite tracked sync-state records in refreshNoopStateRecord() when equal (mtime, size) masks a remote ETag change in upload_only or a local mtime drift in download_only", async () => {
        const t0: number = 1728928000000;
        const t1: number = 1728929000000;

        const createNoopFixture = (
            direction: "download_only" | "upload_only",
            initialRecords: Record<string, SyncStateRecord>
        ) => {
            let stateJson: string = JSON.stringify({
                records: initialRecords,
                remoteTarget:
                    "https://cloud.example.com/remote.php/dav/files/alice/Vault",
                version: 1
            });
            const adapter: DataAdapter = {
                exists: vi.fn(
                    async (p: string): Promise<boolean> => p === TEST_STATE_PATH
                ),
                mkdir: vi.fn(async (): Promise<void> => undefined),
                read: vi.fn(async (): Promise<string> => stateJson),
                stat: vi.fn(async (p: string): Promise<Stat | null> =>
                    p === TEST_STATE_PATH
                        ? {
                              ctime: t0,
                              mtime: t0,
                              size: stateJson.length,
                              type: "file"
                          }
                        : null
                ),
                write: vi.fn(async (p: string, data: string): Promise<void> => {
                    if (p === TEST_STATE_PATH) {
                        stateJson = data;
                    }
                })
            } as unknown as DataAdapter;
            const stateStore: SyncStateStore = new SyncStateStore(
                adapter,
                TEST_STATE_PATH,
                TEST_CONFIG_DIR
            );
            const engine: SyncEngine = new SyncEngine(
                { adapter, configDir: TEST_CONFIG_DIR } as unknown as Vault,
                {} as unknown as WebDavClient,
                stateStore,
                {
                    ...DEFAULT_SETTINGS,
                    syncDirection: direction
                }
            );
            return { engine, stateStore };
        };

        // 1. upload_only: remote changed within the same second with the same byte size (different ETag)
        const ul = createNoopFixture("upload_only", {
            Sub: makeState("Sub", t0, t0, 0, "dir-etag-0", true),
            "Sub/same-meta.md": makeState("Sub/same-meta.md", t0, t0, 10, "e-old")
        });
        await ul.stateStore.load();
        const ulLocal: LocalItem[] = [
            makeLocal("Sub", t0, 0, true),
            makeLocal("Sub/same-meta.md", t0, 10)
        ];
        const ulRemote: RemoteItem[] = [
            makeRemote("Sub", t0, 0, "dir-etag-1", true),
            makeRemote("Sub/same-meta.md", t0, 10, "e-new")
        ];
        const ulPlan: SyncPlan = buildSyncPlan(
            ulLocal,
            ulRemote,
            ul.stateStore.getAll(),
            t1,
            TEST_CONFIG_DIR,
            undefined,
            0,
            "upload_only"
        );
        expect(
            ulPlan.actions.find((a: SyncAction) => a.path === "Sub/same-meta.md")
                ?.type
        ).toBe("noop");
        const ulRes: SyncResult = await ul.engine.executePlan(
            ulPlan,
            ulLocal,
            ulRemote
        );
        expect(ulRes.errors).toEqual([]);
        expect(ul.stateStore.getRecord("Sub/same-meta.md")?.etag).toBe("e-old");
        expect(ul.stateStore.getRecord("Sub")?.etag).toBe("");

        // 2. download_only: local edit coincides with remote mtime & size while differing from tracked localMtime
        const dl = createNoopFixture("download_only", {
            "local-drift.md": makeState("local-drift.md", t0, t1, 10, "e-same")
        });
        await dl.stateStore.load();
        const dlLocal: LocalItem[] = [makeLocal("local-drift.md", t1, 10)];
        const dlRemote: RemoteItem[] = [
            makeRemote("local-drift.md", t1, 10, "e-same")
        ];
        const dlPlan: SyncPlan = buildSyncPlan(
            dlLocal,
            dlRemote,
            dl.stateStore.getAll(),
            t1,
            TEST_CONFIG_DIR,
            undefined,
            0,
            "download_only"
        );
        expect(
            dlPlan.actions.find((a: SyncAction) => a.path === "local-drift.md")
                ?.type
        ).toBe("noop");
        const dlRes: SyncResult = await dl.engine.executePlan(
            dlPlan,
            dlLocal,
            dlRemote
        );
        expect(dlRes.errors).toEqual([]);
        expect(dl.stateStore.getRecord("local-drift.md")?.localMtime).toBe(t0);
    });

    it("invalidates ETag pruning on config sync toggle, syncs allowlisted custom configDir files and conflicts, protects hard-denied paths, and prunes non-destructively when disabled", async () => {
        const customConfigDir: string = ".obsidian-custom";
        const customStatePath: string =
            util.getSyncStateFilePath(customConfigDir);
        const t0: number = 1_700_000_000_000;
        const t1: number = 1_700_000_060_000;
        const encoder: TextEncoder = new TextEncoder();
        const localFiles: Map<string, { content: ArrayBuffer; mtime: number }> =
            new Map([
                [
                    `${customConfigDir}/appearance.json`,
                    { content: encoder.encode('{"theme":"local"}').buffer, mtime: t1 }
                ],
                [
                    `${customConfigDir}/snippets/custom.css`,
                    { content: encoder.encode("body { color: red; }").buffer, mtime: t1 }
                ],
                [
                    `${customConfigDir}/plugins/vaultdav/data.json`,
                    { content: encoder.encode('{"secret":"nope"}').buffer, mtime: t1 }
                ],
                [
                    `${customConfigDir}/workspace.json`,
                    { content: encoder.encode('{"main":{}}').buffer, mtime: t1 }
                ]
            ]);
        const localDirs: Set<string> = new Set([
            customConfigDir,
            `${customConfigDir}/snippets`,
            `${customConfigDir}/plugins`,
            `${customConfigDir}/plugins/vaultdav`
        ]);
        let stateJson: string = JSON.stringify({
            ignoreRulesSignature: "",
            records: {
                "Notes": makeState("Notes", t0, t0, 0, "notes-etag", true),
                "Notes/a.md": makeState("Notes/a.md", t0, t0, 5, "a-etag")
            },
            remoteTarget:
                "https://cloud.example.com/remote.php/dav/files/alice/Vault",
            remoteTargetId: "nextcloud",
            syncsSinceFullWalk: 1,
            version: 1
        });
        localFiles.set("Notes/a.md", {
            content: encoder.encode("hello").buffer,
            mtime: t0
        });
        localDirs.add("Notes");

        const adapter: DataAdapter = {
            exists: vi.fn(async (p: string): Promise<boolean> => {
                if (p === customStatePath) {
                    return true;
                }
                return localFiles.has(p) || localDirs.has(p);
            }),
            list: vi.fn(async (dir: string): Promise<ListedFiles> => {
                const prefix: string = dir === "" ? "" : `${dir}/`;
                const files: string[] = [];
                const folders: string[] = [];
                for (const filePath of localFiles.keys()) {
                    if (
                        filePath.startsWith(prefix) &&
                        !filePath.slice(prefix.length).includes("/")
                    ) {
                        files.push(filePath);
                    }
                }
                for (const dirPath of localDirs) {
                    if (
                        dirPath.startsWith(prefix) &&
                        !dirPath.slice(prefix.length).includes("/")
                    ) {
                        folders.push(dirPath);
                    }
                }
                return { files, folders };
            }),
            mkdir: vi.fn(async (p: string): Promise<void> => {
                localDirs.add(p);
            }),
            read: vi.fn(async (p: string): Promise<string> => {
                if (p === customStatePath) {
                    return stateJson;
                }
                throw new Error(`ENOENT: ${p}`);
            }),
            readBinary: vi.fn(async (p: string): Promise<ArrayBuffer> => {
                const entry = localFiles.get(p);
                if (entry === undefined) {
                    throw new Error(`ENOENT: ${p}`);
                }
                return entry.content;
            }),
            remove: vi.fn(async (p: string): Promise<void> => {
                localFiles.delete(p);
            }),
            rmdir: vi.fn(async (p: string): Promise<void> => {
                localDirs.delete(p);
            }),
            stat: vi.fn(async (p: string): Promise<Stat | null> => {
                if (p === customStatePath) {
                    return {
                        ctime: t0,
                        mtime: t0,
                        size: stateJson.length,
                        type: "file"
                    };
                }
                const file = localFiles.get(p);
                if (file !== undefined) {
                    return {
                        ctime: file.mtime,
                        mtime: file.mtime,
                        size: file.content.byteLength,
                        type: "file"
                    };
                }
                if (localDirs.has(p)) {
                    return { ctime: t0, mtime: t0, size: 0, type: "folder" };
                }
                return null;
            }),
            write: vi.fn(async (p: string, data: string): Promise<void> => {
                if (p === customStatePath) {
                    stateJson = data;
                }
            }),
            writeBinary: vi.fn(
                async (p: string, data: ArrayBuffer): Promise<void> => {
                    localFiles.set(p, { content: data, mtime: t1 });
                }
            )
        } as unknown as DataAdapter;

        const remoteFiles: Map<
            string,
            { content: ArrayBuffer; etag: string; mtime: number }
        > = new Map([
            [
                "Notes/a.md",
                {
                    content: encoder.encode("hello").buffer,
                    etag: "a-etag",
                    mtime: t0
                }
            ],
            [
                `${customConfigDir}/appearance.json`,
                {
                    content: encoder.encode('{"theme":"remote"}').buffer,
                    etag: "app-remote",
                    mtime: t1 + 1000
                }
            ],
            [
                `${customConfigDir}/plugins/vaultdav/data.json`,
                {
                    content: encoder.encode('{"secret":"remote"}').buffer,
                    etag: "sec-remote",
                    mtime: t1
                }
            ]
        ]);
        const remoteDirs: Set<string> = new Set([
            "Notes",
            customConfigDir,
            `${customConfigDir}/plugins`,
            `${customConfigDir}/plugins/vaultdav`
        ]);
        const walkOptionsSeen: RemoteWalkOptions[] = [];
        const uploadedPaths: string[] = [];
        const deletedRemotePaths: string[] = [];
        const mockClient: WebDavClient = {
            createDirectory: vi.fn(async (p: string): Promise<void> => {
                remoteDirs.add(p);
            }),
            deleteItem: vi.fn(async (p: string): Promise<void> => {
                deletedRemotePaths.push(p);
                remoteFiles.delete(p);
                remoteDirs.delete(p);
            }),
            downloadFileWithMetadata: vi.fn(
                async (p: string): Promise<DownloadedFile> => {
                    const entry = remoteFiles.get(p);
                    if (entry === undefined) {
                        throw new Error(`404: ${p}`);
                    }
                    return {
                        content: entry.content,
                        etag: entry.etag,
                        mtime: entry.mtime
                    };
                }
            ),
            ensureRemoteBaseDir: vi.fn(async (): Promise<void> => undefined),
            getCapabilities: vi.fn(
                (): Readonly<WebDavTargetCapabilities> =>
                    NEXTCLOUD_TARGET.capabilities
            ),
            getRemoteTarget: vi.fn(
                (): string =>
                    "https://cloud.example.com/remote.php/dav/files/alice/Vault"
            ),
            getTargetId: vi.fn((): WebDavTargetId => "nextcloud"),
            uploadFile: vi.fn(
                async (
                    p: string,
                    content: ArrayBuffer,
                    mtime: number
                ): Promise<RemoteItem> => {
                    uploadedPaths.push(p);
                    const etag: string = `etag-${uploadedPaths.length}`;
                    remoteFiles.set(p, { content, etag, mtime });
                    return makeRemote(p, mtime, content.byteLength, etag);
                }
            ),
            walkRemote: vi.fn(
                async (opts?: RemoteWalkOptions): Promise<RemoteItem[]> => {
                    walkOptionsSeen.push(opts ?? {});
                    const items: RemoteItem[] = [];
                    for (const d of remoteDirs) {
                        if (
                            !util.isExcludedNormalizedPath(
                                d,
                                customConfigDir.toLowerCase(),
                                opts?.customIgnoreMatchers,
                                opts?.configSyncOptions
                            )
                        ) {
                            items.push(makeRemote(d, t0, 0, "dir-etag", true));
                        }
                    }
                    for (const [p, f] of remoteFiles.entries()) {
                        if (
                            !util.isExcludedNormalizedPath(
                                p,
                                customConfigDir.toLowerCase(),
                                opts?.customIgnoreMatchers,
                                opts?.configSyncOptions
                            )
                        ) {
                            items.push(
                                makeRemote(
                                    p,
                                    f.mtime,
                                    f.content.byteLength,
                                    f.etag
                                )
                            );
                        }
                    }
                    return items;
                }
            )
        } as unknown as WebDavClient;

        const stateStore: SyncStateStore = new SyncStateStore(
            adapter,
            customStatePath,
            customConfigDir
        );
        const appearanceSettings: VaultDavSettings = {
            ...DEFAULT_SETTINGS,
            conflictStrategy: "keep_both",
            syncConfigAppearance: true
        };
        const engineEnabled: SyncEngine = new SyncEngine(
            { adapter, configDir: customConfigDir } as unknown as Vault,
            mockClient,
            stateStore,
            appearanceSettings
        );

        // 1. Toggling appearance ON bypasses ETag pruning (canPruneDirectory undefined), resolves appearance.json keep_both conflict cleanly, uploads snippets/custom.css, and never touches plugins/ or workspace.json
        const enableRes: SyncResult = await engineEnabled.runSync();
        expect(enableRes.errors).toEqual([]);
        expect(walkOptionsSeen[0]?.canPruneDirectory).toBeUndefined();
        expect(walkOptionsSeen[0]?.configSyncOptions).toEqual({
            syncConfigAppearance: true,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false
        });
        expect(enableRes.conflictsResolved).toBe(1);
        expect(uploadedPaths).toContain(`${customConfigDir}/snippets/custom.css`);
        const conflictUpload: string | undefined = uploadedPaths.find(
            (p: string) =>
                p.startsWith(`${customConfigDir}/appearance.conflict-`) &&
                p.endsWith(".json")
        );
        expect(conflictUpload).toBeDefined();
        expect(
            uploadedPaths.some(
                (p: string) =>
                    p.includes("/plugins/") || p.endsWith("/workspace.json")
            )
        ).toBe(false);
        expect(stateStore.getIgnoreRulesSignature().startsWith("v2:c1:0:")).toBe(
            true
        );
        expect(
            stateStore.getRecord(`${customConfigDir}/snippets/custom.css`)
        ).toBeDefined();

        // 2. Toggling appearance OFF bypasses ETag pruning and prunes config state non-destructively without deleting local or remote copies
        const engineDisabled: SyncEngine = new SyncEngine(
            { adapter, configDir: customConfigDir } as unknown as Vault,
            mockClient,
            stateStore,
            {
                ...DEFAULT_SETTINGS,
                syncConfigAppearance: false
            }
        );
        const disableRes: SyncResult = await engineDisabled.runSync();
        expect(disableRes.errors).toEqual([]);
        expect(walkOptionsSeen[1]?.canPruneDirectory).toBeUndefined();
        expect(disableRes.deletedLocal).toBe(0);
        expect(disableRes.deletedRemote).toBe(0);
        expect(deletedRemotePaths).toEqual([]);
        expect(
            localFiles.has(`${customConfigDir}/snippets/custom.css`)
        ).toBe(true);
        expect(
            remoteFiles.has(`${customConfigDir}/snippets/custom.css`)
        ).toBe(true);
        expect(
            stateStore.getRecord(`${customConfigDir}/snippets/custom.css`)
        ).toBeUndefined();
        expect(stateStore.getIgnoreRulesSignature()).toBe("");

        // 3. Interactive conflict resolution on allowlisted appearance.json (keep_both) and snippets/custom.css (merge)
        const interactiveCalls: string[] = [];
        const interactiveEngine: SyncEngine = new SyncEngine(
            { adapter, configDir: customConfigDir } as unknown as Vault,
            mockClient,
            stateStore,
            {
                ...DEFAULT_SETTINGS,
                conflictStrategy: "interactive",
                syncConfigAppearance: true
            },
            null,
            null,
            null,
            async (
                ctx: ConflictModalContext
            ): Promise<ConflictResolutionDecision> => {
                interactiveCalls.push(ctx.path);
                if (ctx.path.endsWith("snippets/custom.css")) {
                    return {
                        choice: "merge",
                        mergedContent: encoder.encode("body { color: green; }")
                            .buffer
                    };
                }
                return { choice: "keep_both" };
            }
        );
        localFiles.set(`${customConfigDir}/appearance.json`, {
            content: encoder.encode('{"theme":"interactive-local"}').buffer,
            mtime: t1 + 5000
        });
        remoteFiles.set(`${customConfigDir}/appearance.json`, {
            content: encoder.encode('{"theme":"interactive-remote"}').buffer,
            etag: "app-remote-2",
            mtime: t1 + 6000
        });
        localFiles.set(`${customConfigDir}/snippets/custom.css`, {
            content: encoder.encode("body { color: blue; }").buffer,
            mtime: t1 + 5000
        });
        remoteFiles.set(`${customConfigDir}/snippets/custom.css`, {
            content: encoder.encode("body { color: purple; }").buffer,
            etag: "css-remote-2",
            mtime: t1 + 6000
        });
        const interactiveRes: SyncResult = await interactiveEngine.runSync();
        expect(interactiveRes.errors).toEqual([]);
        expect(interactiveCalls.sort()).toEqual([
            `${customConfigDir}/appearance.json`,
            `${customConfigDir}/snippets/custom.css`
        ]);
        expect(interactiveRes.conflictsResolved).toBe(2);
    });

    it("protects <configDir> and nested ancestors against deletion and move across planner, local_fs, plan_phases, and targeted sync", async () => {
        const t0: number = 1_700_000_000_000;
        const appearanceOpts: ConfigSyncOptions = {
            syncConfigAppearance: true,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false
        };

        // 1. Planner: remote removal of <configDir> (or nested ancestor) never emits delete_local or delete_remote
        const planLocalOnly: SyncPlan = buildSyncPlan(
            [makeLocal(".obsidian", t0, 0, true)],
            [],
            {
                ".obsidian": makeState(".obsidian", t0, t0, 0, "etag-cfg", true)
            },
            t0,
            ".obsidian",
            undefined,
            0,
            "bidirectional",
            appearanceOpts
        );
        expect(
            planLocalOnly.actions.some(
                (a: SyncAction) =>
                    a.type === "delete_local" || a.type === "delete_remote"
            )
        ).toBe(false);
        expect(
            planLocalOnly.actions.find(
                (a: SyncAction) => a.path === ".obsidian"
            )?.type
        ).toBe("prune_state");

        // Nested configDir: local-only ancestor "configs" and "configs/obsidian" are also protected
        const planNestedLocalOnly: SyncPlan = buildSyncPlan(
            [
                makeLocal("configs", t0, 0, true),
                makeLocal("configs/obsidian", t0, 0, true)
            ],
            [],
            {
                configs: makeState("configs", t0, t0, 0, "etag-root", true),
                "configs/obsidian": makeState(
                    "configs/obsidian",
                    t0,
                    t0,
                    0,
                    "etag-obs",
                    true
                )
            },
            t0,
            "configs/obsidian",
            undefined,
            0,
            "bidirectional",
            appearanceOpts
        );
        expect(
            planNestedLocalOnly.actions.some(
                (a: SyncAction) => a.type === "delete_local"
            )
        ).toBe(false);

        // Remote-only <configDir> tracked in state never emits delete_remote
        const planRemoteOnly: SyncPlan = buildSyncPlan(
            [],
            [makeRemote(".obsidian", t0, 0, "etag-cfg", true)],
            {
                ".obsidian": makeState(".obsidian", t0, t0, 0, "etag-cfg", true)
            },
            t0,
            ".obsidian",
            undefined,
            0,
            "bidirectional",
            appearanceOpts
        );
        expect(
            planRemoteOnly.actions.some(
                (a: SyncAction) => a.type === "delete_remote"
            )
        ).toBe(false);
        expect(
            planRemoteOnly.actions.find(
                (a: SyncAction) => a.path === ".obsidian"
            )?.type
        ).toBe("prune_state");

        // Local-only <configDir> WITH allowlisted descendant emits create_remote_dir in bidirectional, noop in download_only
        const planWithChild: SyncPlan = buildSyncPlan(
            [
                makeLocal(".obsidian", t0, 0, true),
                makeLocal(".obsidian/appearance.json", t0, 12)
            ],
            [],
            {},
            t0,
            ".obsidian",
            undefined,
            0,
            "bidirectional",
            appearanceOpts
        );
        expect(
            planWithChild.actions.find(
                (a: SyncAction) => a.path === ".obsidian"
            )?.type
        ).toBe("create_remote_dir");
        const planWithChildDl: SyncPlan = buildSyncPlan(
            [
                makeLocal(".obsidian", t0, 0, true),
                makeLocal(".obsidian/appearance.json", t0, 12)
            ],
            [],
            {
                ".obsidian": makeState(".obsidian", t0, t0, 0, "etag-cfg", true)
            },
            t0,
            ".obsidian",
            undefined,
            0,
            "download_only",
            appearanceOpts
        );
        expect(
            planWithChildDl.actions.some(
                (a: SyncAction) =>
                    a.type === "create_remote_dir" || a.type === "delete_local"
            )
        ).toBe(false);

        // 2. Defense-in-depth refusals in deleteLocalItem, executePlan, and targeted sync
        const removeSpy = vi.fn(async (): Promise<void> => undefined);
        const rmdirSpy = vi.fn(async (): Promise<void> => undefined);
        const clientDeleteSpy = vi.fn(async (): Promise<void> => undefined);
        const clientMoveSpy = vi.fn(async (): Promise<boolean> => true);
        const adapter: DataAdapter = {
            exists: vi.fn(async (): Promise<boolean> => false),
            list: vi.fn(
                async (): Promise<ListedFiles> => ({ files: [], folders: [] })
            ),
            mkdir: vi.fn(async (): Promise<void> => undefined),
            read: vi.fn(async (): Promise<string> => "{}"),
            remove: removeSpy,
            rmdir: rmdirSpy,
            stat: vi.fn(async (): Promise<Stat | null> => null),
            write: vi.fn(async (): Promise<void> => undefined)
        } as unknown as DataAdapter;
        const stateStore: SyncStateStore = new SyncStateStore(
            adapter,
            TEST_STATE_PATH,
            ".obsidian",
            appearanceOpts
        );
        stateStore.upsertRecord(
            makeState(".obsidian", t0, t0, 0, "etag-cfg", true)
        );
        const client: WebDavClient = {
            deleteItem: clientDeleteSpy,
            ensureRemoteBaseDir: vi.fn(async (): Promise<void> => undefined),
            getCapabilities: vi.fn(
                (): Readonly<WebDavTargetCapabilities> =>
                    NEXTCLOUD_TARGET.capabilities
            ),
            getRemoteTarget: vi.fn(
                (): string =>
                    "https://cloud.example.com/remote.php/dav/files/alice/Vault"
            ),
            getTargetId: vi.fn((): WebDavTargetId => "nextcloud"),
            moveItem: clientMoveSpy,
            statRemote: vi.fn(
                async (p: string): Promise<RemoteItem | null> =>
                    p === ".obsidian"
                        ? makeRemote(".obsidian", t0, 0, "etag-cfg", true)
                        : null
            )
        } as unknown as WebDavClient;
        const engine: SyncEngine = new SyncEngine(
            { adapter, configDir: ".obsidian" } as unknown as Vault,
            client,
            stateStore,
            {
                ...DEFAULT_SETTINGS,
                syncConfigAppearance: true
            }
        );

        await expect(
            engine.deleteLocalItem(".obsidian", true)
        ).rejects.toThrow("protected configuration directory");
        expect(rmdirSpy).not.toHaveBeenCalled();

        // Forced delete plan on .obsidian is refused by executeDirDeletionPhase
        const forcedPlanRes: SyncResult = await engine.executePlan(
            {
                actions: [
                    {
                        depth: 1,
                        isDirectory: true,
                        path: ".obsidian",
                        type: "delete_remote"
                    }
                ],
                timestamp: t0,
                warnings: []
            },
            [],
            [makeRemote(".obsidian", t0, 0, "etag-cfg", true)]
        );
        expect(forcedPlanRes.errors).toHaveLength(1);
        expect(forcedPlanRes.errors[0]).toContain(
            "protected configuration directory"
        );
        expect(clientDeleteSpy).not.toHaveBeenCalled();

        // Targeted delete and rename events targeting <configDir> or hard-denied paths never issue remote DELETE/MOVE
        const targetedRes: SyncResult = await engine.runTargetedSync([
            {
                isDirectory: true,
                path: ".obsidian",
                timestamp: t0,
                type: "delete"
            },
            {
                isDirectory: true,
                oldPath: ".obsidian",
                path: ".Obsidian",
                timestamp: t0 + 1,
                type: "rename"
            },
            {
                isDirectory: true,
                oldPath: ".obsidian",
                path: "MovedConfig",
                timestamp: t0 + 2,
                type: "rename"
            },
            {
                isDirectory: false,
                path: ".obsidian/plugins/vaultdav/data.json",
                timestamp: t0 + 3,
                type: "modify"
            },
            {
                isDirectory: false,
                path: ".obsidian/workspace.json",
                timestamp: t0 + 4,
                type: "delete"
            }
        ]);
        expect(targetedRes.errors).toEqual([]);
        expect(clientDeleteSpy).not.toHaveBeenCalled();
        expect(clientMoveSpy).not.toHaveBeenCalled();
        expect(removeSpy).not.toHaveBeenCalled();
    });

    it("refuses file-typed operations against protected <configDir> roots across planner, local_fs, plan_phases, transfers, conflicts, and targeted sync", async () => {
        const t0: number = 1_700_000_000_000;
        const appearanceOpts: ConfigSyncOptions = {
            syncConfigAppearance: true,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false
        };

        // 1. Planner: malicious non-directory remote entry for <configDir> (including fileId rename hijack) must emit noop + warning, never download/delete/rename
        const remoteFileSpoof: RemoteItem = {
            ...makeRemote(".obsidian", t0, 16, "etag-spoof", false),
            remoteFileId: "file-id-hijack"
        };
        const spoofPlan: SyncPlan = buildSyncPlan(
            [makeLocal("Notes/a.md", t0, 16)],
            [remoteFileSpoof],
            {
                "Notes/a.md": {
                    ...makeState("Notes/a.md", t0, t0, 16, "etag-spoof", false),
                    remoteFileId: "file-id-hijack"
                }
            },
            t0,
            ".obsidian",
            undefined,
            0,
            "bidirectional",
            appearanceOpts
        );
        expect(
            spoofPlan.actions.some(
                (a: SyncAction) =>
                    a.path === ".obsidian" && a.type !== "noop"
            )
        ).toBe(false);
        expect(
            spoofPlan.actions.some(
                (a: SyncAction) => a.type === "rename_local"
            )
        ).toBe(false);
        expect(
            spoofPlan.warnings.some((w: SyncLogEvent) =>
                w.message?.includes(".obsidian")
            )
        ).toBe(true);

        // Nested configDir ancestor spoofed as file in upload_only must never emit delete_remote
        const nestedSpoofPlan: SyncPlan = buildSyncPlan(
            [],
            [makeRemote("configs", t0, 16, "etag-nested", false)],
            {
                configs: makeState("configs", t0, t0, 16, "etag-nested", false)
            },
            t0,
            "configs/obsidian",
            undefined,
            0,
            "upload_only",
            appearanceOpts
        );
        expect(
            nestedSpoofPlan.actions.some(
                (a: SyncAction) =>
                    a.type === "delete_remote" || a.type === "delete_local"
            )
        ).toBe(false);

        // 2. Defense-in-depth refusals on file-typed local_fs, transfers, conflicts, plan phases, and targeted sync
        const removeSpy = vi.fn(async (): Promise<void> => undefined);
        const renameSpy = vi.fn(async (): Promise<void> => undefined);
        const writeBinarySpy = vi.fn(async (): Promise<void> => undefined);
        const clientDeleteSpy = vi.fn(async (): Promise<void> => undefined);
        const clientMoveSpy = vi.fn(async (): Promise<boolean> => true);
        const clientUploadSpy = vi.fn(
            async (): Promise<RemoteItem> =>
                makeRemote(".obsidian", t0, 1, "e-up", false)
        );
        const clientDownloadSpy = vi.fn(
            async (): Promise<DownloadedFile> => ({
                content: new ArrayBuffer(1),
                etag: "e-dl",
                mtime: t0
            })
        );
        const adapter: DataAdapter = {
            exists: vi.fn(
                async (p: string): Promise<boolean> => p === "Notes/a.md"
            ),
            list: vi.fn(
                async (): Promise<ListedFiles> => ({ files: [], folders: [] })
            ),
            mkdir: vi.fn(async (): Promise<void> => undefined),
            read: vi.fn(async (): Promise<string> => "{}"),
            readBinary: vi.fn(
                async (): Promise<ArrayBuffer> => new ArrayBuffer(1)
            ),
            remove: removeSpy,
            rename: renameSpy,
            rmdir: vi.fn(async (): Promise<void> => undefined),
            stat: vi.fn(async (p: string): Promise<Stat | null> => {
                if (p === ".obsidian") {
                    return { ctime: t0, mtime: t0, size: 1, type: "file" };
                }
                if (p === "Notes/a.md") {
                    return { ctime: t0, mtime: t0, size: 1, type: "file" };
                }
                return null;
            }),
            write: vi.fn(async (): Promise<void> => undefined),
            writeBinary: writeBinarySpy
        } as unknown as DataAdapter;
        const stateStore: SyncStateStore = new SyncStateStore(
            adapter,
            TEST_STATE_PATH,
            ".obsidian",
            appearanceOpts
        );
        stateStore.upsertRecord(
            makeState(".obsidian", t0, t0, 1, "etag-cfg", false)
        );
        const client: WebDavClient = {
            deleteItem: clientDeleteSpy,
            downloadFileWithMetadata: clientDownloadSpy,
            ensureRemoteBaseDir: vi.fn(async (): Promise<void> => undefined),
            getCapabilities: vi.fn(
                (): Readonly<WebDavTargetCapabilities> =>
                    NEXTCLOUD_TARGET.capabilities
            ),
            getRemoteTarget: vi.fn(
                (): string =>
                    "https://cloud.example.com/remote.php/dav/files/alice/Vault"
            ),
            getTargetId: vi.fn((): WebDavTargetId => "nextcloud"),
            moveItem: clientMoveSpy,
            statRemote: vi.fn(
                async (p: string): Promise<RemoteItem | null> =>
                    p === ".obsidian"
                        ? makeRemote(".obsidian", t0, 1, "etag-cfg", false)
                        : null
            ),
            uploadFile: clientUploadSpy
        } as unknown as WebDavClient;
        const engine: SyncEngine = new SyncEngine(
            { adapter, configDir: ".obsidian" } as unknown as Vault,
            client,
            stateStore,
            {
                ...DEFAULT_SETTINGS,
                syncConfigAppearance: true
            }
        );

        await expect(
            engine.deleteLocalItem(".obsidian", false)
        ).rejects.toThrow("protected configuration directory");
        await expect(
            engine.renameLocalFile("Notes/a.md", ".obsidian")
        ).rejects.toThrow("protected configuration directory");
        await expect(
            engine.renameLocalFile(".obsidian", "Notes/b.md")
        ).rejects.toThrow("protected configuration directory");
        await expect(
            engine.executeDownload(
                ".obsidian",
                new Map([[".obsidian", makeRemote(".obsidian", t0, 1, "e", false)]]),
                t0
            )
        ).rejects.toThrow("protected configuration directory");
        await expect(
            engine.executeUpload(
                ".obsidian",
                new Map([[".obsidian", makeLocal(".obsidian", t0, 1, false)]]),
                t0
            )
        ).rejects.toThrow("protected configuration directory");
        await expect(
            engine.executeConflict(
                {
                    depth: 1,
                    isDirectory: false,
                    path: ".obsidian",
                    type: "conflict"
                },
                new Map([[".obsidian", makeLocal(".obsidian", t0, 1, false)]]),
                new Map([[".obsidian", makeRemote(".obsidian", t0, 1, "e", false)]]),
                new Set<string>([".obsidian"]),
                t0
            )
        ).rejects.toThrow("protected configuration directory");

        // Forced file-typed delete_remote and rename_local actions in executePlan must be refused
        const forcedFilePlanRes: SyncResult = await engine.executePlan(
            {
                actions: [
                    {
                        depth: 1,
                        isDirectory: false,
                        path: ".obsidian",
                        type: "delete_remote"
                    },
                    {
                        depth: 1,
                        isDirectory: false,
                        oldPath: "Notes/a.md",
                        path: ".obsidian",
                        type: "rename_local"
                    }
                ],
                timestamp: t0,
                warnings: []
            },
            [makeLocal("Notes/a.md", t0, 1)],
            [makeRemote(".obsidian", t0, 1, "etag-cfg", false)]
        );
        expect(forcedFilePlanRes.errors).toHaveLength(2);
        expect(
            forcedFilePlanRes.errors.every((msg: string) =>
                msg.includes("protected configuration directory")
            )
        ).toBe(true);

        // Targeted sync with file-typed delete, rename, rename-to-excluded, and modify on .obsidian never triggers remote DELETE/MOVE/PUT
        const targetedFileRes: SyncResult = await engine.runTargetedSync([
            {
                isDirectory: false,
                path: ".obsidian",
                timestamp: t0,
                type: "delete"
            },
            {
                isDirectory: false,
                oldPath: ".obsidian",
                path: ".obsidian-backup",
                timestamp: t0 + 1,
                type: "rename"
            },
            {
                isDirectory: false,
                oldPath: ".obsidian",
                path: "MovedConfig",
                timestamp: t0 + 2,
                type: "rename"
            },
            {
                isDirectory: false,
                path: ".obsidian",
                timestamp: t0 + 3,
                type: "modify"
            }
        ]);
        expect(targetedFileRes.errors).toEqual([]);
        expect(clientDeleteSpy).not.toHaveBeenCalled();
        expect(clientMoveSpy).not.toHaveBeenCalled();
        expect(clientUploadSpy).not.toHaveBeenCalled();
        expect(clientDownloadSpy).not.toHaveBeenCalled();
        expect(removeSpy).not.toHaveBeenCalled();
        expect(renameSpy).not.toHaveBeenCalled();
        expect(writeBinarySpy).not.toHaveBeenCalled();
    });
});

describe("SyncEngine dry-run preview (buildSyncPreviewSummary and previewSync)", () => {
    it("groups all actionable SyncAction types, omits noop/prune_state, sorts deterministically, computes safe byte estimates, and resolves rename_local size via nullish lookup", () => {
        const t0: number = 1728928000000;
        const plan: SyncPlan = {
            actions: [
                { depth: 1, isDirectory: false, path: "noop.md", type: "noop" },
                { depth: 1, isDirectory: false, path: "stale.md", type: "prune_state" },
                { depth: 1, isDirectory: false, path: "z-upload.md", type: "upload" },
                { depth: 1, isDirectory: false, path: "a-upload.md", type: "upload" },
                { depth: 1, isDirectory: false, path: "z-down.md", type: "download" },
                { depth: 1, isDirectory: false, path: "a-down.md", type: "download" },
                {
                    depth: 1,
                    isDirectory: false,
                    oldPath: "old-zero.md",
                    path: "renamed-zero.md",
                    type: "rename_local"
                },
                {
                    depth: 1,
                    isDirectory: false,
                    oldPath: "missing-local.md",
                    path: "renamed-fallback.md",
                    type: "rename_local"
                },
                {
                    depth: 1,
                    isDirectory: false,
                    oldPath: "old-a.md",
                    path: "renamed-a.md",
                    type: "rename_local"
                },
                { depth: 1, isDirectory: false, path: "conflict-b.md", type: "conflict" },
                { depth: 1, isDirectory: false, path: "conflict-a.md", type: "conflict" },
                { depth: 1, isDirectory: false, path: "del-local-file.md", type: "delete_local" },
                { depth: 1, isDirectory: true, path: "del-local-dir", type: "delete_local" },
                { depth: 1, isDirectory: false, path: "del-remote-file.md", type: "delete_remote" },
                { depth: 1, isDirectory: true, path: "del-remote-dir", type: "delete_remote" },
                { depth: 1, isDirectory: true, path: "FolderB", type: "create_remote_dir" },
                { depth: 1, isDirectory: true, path: "FolderA", type: "create_local_dir" },
                { depth: 1, isDirectory: true, path: "FolderA", type: "create_remote_dir" }
            ],
            timestamp: t0,
            warnings: [{ kind: "warning", message: "Plan warning", path: "big.bin" }]
        };
        const localItems: LocalItem[] = [
            makeLocal("a-upload.md", t0, 120.9),
            makeLocal("Z-UPLOAD.MD", t0, 300),
            makeLocal("old-zero.md", t0, 0),
            makeLocal("old-a.md", t0, 450),
            makeLocal("conflict-a.md", t0, 800),
            makeLocal("conflict-b.md", t0, Number.NaN),
            makeLocal("del-local-file.md", t0, 512),
            makeLocal("del-local-dir", t0, 999, true)
        ];
        const remoteItems: RemoteItem[] = [
            makeRemote("a-down.md", t0, 1024, "e1"),
            makeRemote("z-down.md", t0, Number.POSITIVE_INFINITY, "e2"),
            makeRemote("renamed-zero.md", t0, 777, "e3"),
            makeRemote("renamed-fallback.md", t0, 640, "e4"),
            makeRemote("renamed-a.md", t0, 200, "e5"),
            makeRemote("conflict-a.md", t0, 1500, "e6"),
            makeRemote("conflict-b.md", t0, 320, "e7"),
            makeRemote("del-remote-file.md", t0, 256, "e8"),
            makeRemote("del-remote-dir", t0, 999, "e9", true)
        ];
        const walkWarnings: SyncLogEvent[] = [
            { kind: "warning", message: "Walk warning", path: "bad:name.md" }
        ];
        const risk: MassDeletionSummary = {
            affectedPaths: ["del-local-file.md", "del-remote-file.md"],
            deleteLocalCount: 1,
            deleteRemoteCount: 1,
            deletionPercentage: 25,
            totalDeletions: 2,
            totalTrackedFiles: 8
        };

        const summary: SyncPreviewSummary = buildSyncPreviewSummary(
            plan,
            localItems,
            remoteItems,
            walkWarnings,
            false,
            "bidirectional",
            risk
        );

        expect(summary.remoteBaseDirExists).toBe(false);
        expect(summary.syncDirection).toBe("bidirectional");
        expect(summary.massDeletionRisk).toEqual(risk);
        expect(summary.uploads).toEqual([
            { isDirectory: false, path: "a-upload.md", size: 120, type: "upload" },
            { isDirectory: false, path: "z-upload.md", size: 300, type: "upload" }
        ]);
        expect(summary.estimatedUploadBytes).toBe(420);
        expect(summary.downloads).toEqual([
            { isDirectory: false, path: "a-down.md", size: 1024, type: "download" },
            { isDirectory: false, path: "z-down.md", size: 0, type: "download" }
        ]);
        expect(summary.estimatedDownloadBytes).toBe(1024);
        // old-zero.md has local size 0 (non-nullish), so nullish lookup keeps 0 instead of falling back to remote 777
        expect(summary.renames).toEqual([
            {
                isDirectory: false,
                oldPath: "old-a.md",
                path: "renamed-a.md",
                size: 450,
                type: "rename_local"
            },
            {
                isDirectory: false,
                oldPath: "missing-local.md",
                path: "renamed-fallback.md",
                size: 640,
                type: "rename_local"
            },
            {
                isDirectory: false,
                oldPath: "old-zero.md",
                path: "renamed-zero.md",
                size: 0,
                type: "rename_local"
            }
        ]);
        expect(summary.conflicts).toEqual([
            { isDirectory: false, path: "conflict-a.md", size: 1500, type: "conflict" },
            { isDirectory: false, path: "conflict-b.md", size: 320, type: "conflict" }
        ]);
        expect(summary.deleteLocal).toEqual([
            { isDirectory: true, path: "del-local-dir", size: 0, type: "delete_local" },
            { isDirectory: false, path: "del-local-file.md", size: 512, type: "delete_local" }
        ]);
        expect(summary.deleteRemote).toEqual([
            { isDirectory: true, path: "del-remote-dir", size: 0, type: "delete_remote" },
            { isDirectory: false, path: "del-remote-file.md", size: 256, type: "delete_remote" }
        ]);
        expect(summary.foldersToCreate).toEqual([
            { isDirectory: true, path: "FolderA", size: 0, type: "create_local_dir" },
            { isDirectory: true, path: "FolderA", size: 0, type: "create_remote_dir" },
            { isDirectory: true, path: "FolderB", size: 0, type: "create_remote_dir" }
        ]);
        expect(summary.warnings).toEqual([
            { kind: "warning", message: "Walk warning", path: "bad:name.md" },
            { kind: "warning", message: "Plan warning", path: "big.bin" }
        ]);

        // Overflow saturation check on byte sums
        const hugeSummary: SyncPreviewSummary = buildSyncPreviewSummary(
            {
                actions: [
                    { depth: 1, isDirectory: false, path: "h1.bin", type: "upload" },
                    { depth: 1, isDirectory: false, path: "h2.bin", type: "upload" }
                ],
                timestamp: t0,
                warnings: []
            },
            [
                makeLocal("h1.bin", t0, Number.MAX_SAFE_INTEGER),
                makeLocal("h2.bin", t0, 1024)
            ],
            []
        );
        expect(hugeSummary.estimatedUploadBytes).toBe(Number.MAX_SAFE_INTEGER);
    });

    it("executes previewSync() strictly read-only, computes massDeletionRisk, respects maxFileSizeMB and configSyncOptions, and appends non-blocking quota warning", async () => {
        const t0: number = 1728928000000;
        const filesMap: Map<string, { mtime: number; size: number }> = new Map([
            ["local-new.md", { mtime: t0, size: 4096 }],
            ["huge.bin", { mtime: t0, size: 5 * 1024 * 1024 }],
            [".obsidian/appearance.json", { mtime: t0, size: 128 }]
        ]);
        const writeSpy = vi.fn(async (): Promise<void> => undefined);
        const writeBinarySpy = vi.fn(async (): Promise<void> => undefined);
        const mkdirSpy = vi.fn(async (): Promise<void> => undefined);
        const removeSpy = vi.fn(async (): Promise<void> => undefined);
        const renameSpy = vi.fn(async (): Promise<void> => undefined);
        const trashLocalSpy = vi.fn(async (): Promise<void> => undefined);

        const initialStateJson: string = JSON.stringify({
            maxFileSizeMB: 2,
            records: {
                "deleted-a.md": makeState("deleted-a.md", t0, t0, 100, "e-a"),
                "deleted-b.md": makeState("deleted-b.md", t0, t0, 100, "e-b")
            },
            remoteTarget: "https://cloud.example.com/remote.php/dav/files/alice/Vault/",
            remoteTargetId: "nextcloud",
            syncsSinceFullWalk: 3,
            version: 1
        });

        const adapter: DataAdapter = {
            exists: vi.fn(async (p: string): Promise<boolean> => p === TEST_STATE_PATH),
            list: vi.fn(async (dir: string): Promise<ListedFiles> => {
                if (dir === "" || dir === "/") {
                    return {
                        files: ["local-new.md", "huge.bin"],
                        folders: [".obsidian"]
                    };
                }
                if (dir === ".obsidian") {
                    return {
                        files: [".obsidian/appearance.json"],
                        folders: []
                    };
                }
                return { files: [], folders: [] };
            }),
            mkdir: mkdirSpy,
            read: vi.fn(async (p: string): Promise<string> =>
                p === TEST_STATE_PATH ? initialStateJson : ""
            ),
            readBinary: vi.fn(async (): Promise<ArrayBuffer> => new ArrayBuffer(0)),
            remove: removeSpy,
            rename: renameSpy,
            rmdir: vi.fn(async (): Promise<void> => undefined),
            stat: vi.fn(async (p: string): Promise<Stat | null> => {
                if (p === TEST_STATE_PATH) {
                    return { ctime: t0, mtime: t0, size: initialStateJson.length, type: "file" };
                }
                const entry = filesMap.get(p);
                if (entry !== undefined) {
                    return { ctime: entry.mtime, mtime: entry.mtime, size: entry.size, type: "file" };
                }
                if (p === ".obsidian") {
                    return { ctime: t0, mtime: t0, size: 0, type: "folder" };
                }
                return null;
            }),
            trashLocal: trashLocalSpy,
            write: writeSpy,
            writeBinary: writeBinarySpy
        } as unknown as DataAdapter;

        const stateStore: SyncStateStore = new SyncStateStore(
            adapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const stateSaveSpy = vi.spyOn(stateStore, "save");
        const stateResetSpy = vi.spyOn(stateStore, "resetForRemoteTarget");
        const stateUpsertSpy = vi.spyOn(stateStore, "upsertRecord");
        const stateRemoveSpy = vi.spyOn(stateStore, "removeRecord");
        const stateSetCountSpy = vi.spyOn(stateStore, "setSyncsSinceFullWalk");

        const ensureBaseDirSpy = vi.fn(async (): Promise<void> => undefined);
        const createDirSpy = vi.fn(async (): Promise<void> => undefined);
        const uploadSpy = vi.fn();
        const downloadSpy = vi.fn();
        const deleteSpy = vi.fn();
        const moveSpy = vi.fn();
        const probeSpy = vi.fn(async () => ({ baseDirExists: true, ok: true }));
        const getQuotaSpy = vi.fn(
            async (): Promise<RemoteQuotaInfo | null> => ({
                availableBytes: 1024,
                usedBytes: 9999
            })
        );
        const walkRemoteSpy = vi.fn(
            async (): Promise<RemoteItem[]> => [
                makeRemote("deleted-a.md", t0, 100, "e-a"),
                makeRemote("deleted-b.md", t0, 100, "e-b"),
                makeRemote("remote-new.md", t0, 2048, "e-new")
            ]
        );

        const client: WebDavClient = {
            createDirectory: createDirSpy,
            deleteItem: deleteSpy,
            downloadFile: downloadSpy,
            ensureRemoteBaseDir: ensureBaseDirSpy,
            getCapabilities: (): WebDavTargetCapabilities => NEXTCLOUD_TARGET.capabilities,
            getQuota: getQuotaSpy,
            getRemoteTarget: (): string =>
                "https://cloud.example.com/remote.php/dav/files/alice/Vault/",
            getTargetId: (): WebDavTargetId => "nextcloud",
            moveItem: moveSpy,
            probeConnection: probeSpy,
            uploadFile: uploadSpy,
            walkRemote: walkRemoteSpy
        } as unknown as WebDavClient;

        const engine: SyncEngine = new SyncEngine(
            { adapter, configDir: TEST_CONFIG_DIR } as unknown as Vault,
            client,
            stateStore,
            {
                ...DEFAULT_SETTINGS,
                massDeleteFileThreshold: 2,
                maxFileSizeMB: 2,
                syncConfigAppearance: true
            }
        );

        const summary: SyncPreviewSummary = await engine.previewSync();

        expect(probeSpy).toHaveBeenCalledTimes(1);
        expect(walkRemoteSpy).toHaveBeenCalledTimes(1);
        expect(getQuotaSpy).toHaveBeenCalledTimes(1);
        expect(ensureBaseDirSpy).not.toHaveBeenCalled();
        expect(createDirSpy).not.toHaveBeenCalled();
        expect(uploadSpy).not.toHaveBeenCalled();
        expect(downloadSpy).not.toHaveBeenCalled();
        expect(deleteSpy).not.toHaveBeenCalled();
        expect(moveSpy).not.toHaveBeenCalled();
        expect(writeSpy).not.toHaveBeenCalled();
        expect(writeBinarySpy).not.toHaveBeenCalled();
        expect(mkdirSpy).not.toHaveBeenCalled();
        expect(removeSpy).not.toHaveBeenCalled();
        expect(renameSpy).not.toHaveBeenCalled();
        expect(trashLocalSpy).not.toHaveBeenCalled();
        expect(stateSaveSpy).not.toHaveBeenCalled();
        expect(stateResetSpy).not.toHaveBeenCalled();
        expect(stateUpsertSpy).not.toHaveBeenCalled();
        expect(stateRemoveSpy).not.toHaveBeenCalled();
        expect(stateSetCountSpy).not.toHaveBeenCalled();
        expect(stateStore.getSyncsSinceFullWalk()).toBe(3);

        expect(summary.remoteBaseDirExists).toBe(true);
        expect(summary.uploads.map((item) => item.path)).toEqual([
            ".obsidian/appearance.json",
            "local-new.md"
        ]);
        expect(summary.estimatedUploadBytes).toBe(4224);
        expect(summary.downloads.map((item) => item.path)).toEqual(["remote-new.md"]);
        expect(summary.estimatedDownloadBytes).toBe(2048);
        expect(summary.deleteRemote.map((item) => item.path)).toEqual([
            "deleted-a.md",
            "deleted-b.md"
        ]);
        expect(summary.massDeletionRisk).toEqual({
            affectedPaths: ["deleted-a.md", "deleted-b.md"],
            deleteLocalCount: 0,
            deleteRemoteCount: 2,
            deletionPercentage: 100,
            totalDeletions: 2,
            totalTrackedFiles: 2
        });
        expect(
            summary.warnings.some((w: SyncLogEvent) =>
                (w.message ?? "").includes("exceeding maximum file size limit")
            )
        ).toBe(true);
        expect(
            summary.warnings.some((w: SyncLogEvent) =>
                (w.message ?? "").includes(
                    "Planned upload size exceeds reported Nextcloud available quota"
                )
            )
        ).toBe(true);

        // Non-abort quota error is silently ignored (non-blocking)
        getQuotaSpy.mockRejectedValueOnce(new Error("HTTP 503"));
        const summaryAfterQuotaErr: SyncPreviewSummary = await engine.previewSync();
        expect(summaryAfterQuotaErr.uploads.length).toBe(2);
        expect(
            summaryAfterQuotaErr.warnings.some((w: SyncLogEvent) =>
                (w.message ?? "").includes("available quota")
            )
        ).toBe(false);
    });

    it("handles missing remote base directory read-only in bidirectional/upload_only, fails closed in download_only, and throws when probeConnection fails", async () => {
        const t0: number = 1728928000000;
        const adapter: DataAdapter = {
            exists: vi.fn(async (): Promise<boolean> => false),
            list: vi.fn(async (): Promise<ListedFiles> => ({
                files: ["note.md"],
                folders: []
            })),
            read: vi.fn(async (): Promise<string> => "{}"),
            stat: vi.fn(async (p: string): Promise<Stat | null> =>
                p === "note.md"
                    ? { ctime: t0, mtime: t0, size: 50, type: "file" }
                    : null
            )
        } as unknown as DataAdapter;
        const walkRemoteSpy = vi.fn(async (): Promise<RemoteItem[]> => []);
        const ensureBaseDirSpy = vi.fn(async (): Promise<void> => undefined);
        const probeSpy = vi.fn(
            async (): Promise<ConnectionCheckResult> => ({
                baseDirExists: false,
                ok: true
            })
        );
        const client: WebDavClient = {
            ensureRemoteBaseDir: ensureBaseDirSpy,
            getCapabilities: (): WebDavTargetCapabilities => NEXTCLOUD_TARGET.capabilities,
            getRemoteTarget: (): string =>
                "https://cloud.example.com/remote.php/dav/files/alice/NewVault/",
            getTargetId: (): WebDavTargetId => "nextcloud",
            probeConnection: probeSpy,
            walkRemote: walkRemoteSpy
        } as unknown as WebDavClient;

        const biEngine: SyncEngine = new SyncEngine(
            { adapter, configDir: TEST_CONFIG_DIR } as unknown as Vault,
            client,
            new SyncStateStore(adapter, TEST_STATE_PATH, TEST_CONFIG_DIR),
            { ...DEFAULT_SETTINGS, syncDirection: "bidirectional" }
        );
        const biSummary: SyncPreviewSummary = await biEngine.previewSync();
        expect(biSummary.remoteBaseDirExists).toBe(false);
        expect(biSummary.syncDirection).toBe("bidirectional");
        expect(biSummary.uploads).toEqual([
            { isDirectory: false, path: "note.md", size: 50, type: "upload" }
        ]);
        expect(walkRemoteSpy).not.toHaveBeenCalled();
        expect(ensureBaseDirSpy).not.toHaveBeenCalled();

        const uploadOnlyEngine: SyncEngine = new SyncEngine(
            { adapter, configDir: TEST_CONFIG_DIR } as unknown as Vault,
            client,
            new SyncStateStore(adapter, TEST_STATE_PATH, TEST_CONFIG_DIR),
            { ...DEFAULT_SETTINGS, syncDirection: "upload_only" }
        );
        const uploadSummary: SyncPreviewSummary = await uploadOnlyEngine.previewSync();
        expect(uploadSummary.remoteBaseDirExists).toBe(false);
        expect(uploadSummary.syncDirection).toBe("upload_only");
        expect(uploadSummary.uploads.length).toBe(1);

        const downloadOnlyEngine: SyncEngine = new SyncEngine(
            { adapter, configDir: TEST_CONFIG_DIR } as unknown as Vault,
            client,
            new SyncStateStore(adapter, TEST_STATE_PATH, TEST_CONFIG_DIR),
            { ...DEFAULT_SETTINGS, syncDirection: "download_only" }
        );
        await expect(downloadOnlyEngine.previewSync()).rejects.toThrow(
            "Remote base directory does not exist (cannot preview download-only sync)."
        );

        probeSpy.mockResolvedValueOnce({
            baseDirExists: false,
            ok: false,
            reason: "  Authentication failed (HTTP 401)  "
        });
        await expect(biEngine.previewSync()).rejects.toThrow(
            "Authentication failed (HTTP 401)"
        );

        probeSpy.mockResolvedValueOnce({
            baseDirExists: false,
            ok: false,
            reason: "   "
        });
        await expect(biEngine.previewSync()).rejects.toThrow(
            "Remote folder could not be verified."
        );
    });

    it("detects remote target drift (URL and target ID) purely in memory without mutating stateStore, reuses read-only ETag pruner, and honors AbortSignal cancellation", async () => {
        const t0: number = 1728928000000;
        const storedStateJson: string = JSON.stringify({
            ignoreRulesSignature: util.computeIgnoreRulesSignature([], undefined),
            maxFileSizeMB: 0,
            records: {
                Sub: makeState("Sub", t0, t0, 0, "etag-dir", true),
                "Sub/child.md": makeState("Sub/child.md", t0, t0, 300, "etag-child"),
                "only-in-old-target.md": makeState(
                    "only-in-old-target.md",
                    t0,
                    t0,
                    120,
                    "etag-old"
                )
            },
            remoteTarget: "https://cloud.example.com/remote.php/dav/files/alice/VaultA/",
            remoteTargetId: "nextcloud",
            syncsSinceFullWalk: 2,
            version: 1
        });
        const writeSpy = vi.fn(async (): Promise<void> => undefined);
        const adapter: DataAdapter = {
            exists: vi.fn(async (p: string): Promise<boolean> => p === TEST_STATE_PATH),
            list: vi.fn(async (dir: string): Promise<ListedFiles> => {
                if (dir === "" || dir === "/") {
                    return { files: [], folders: ["Sub"] };
                }
                if (dir === "Sub") {
                    return { files: ["Sub/child.md"], folders: [] };
                }
                return { files: [], folders: [] };
            }),
            read: vi.fn(async (): Promise<string> => storedStateJson),
            stat: vi.fn(async (p: string): Promise<Stat | null> => {
                if (p === TEST_STATE_PATH) {
                    return {
                        ctime: t0,
                        mtime: t0,
                        size: storedStateJson.length,
                        type: "file"
                    };
                }
                if (p === "Sub/child.md") {
                    return { ctime: t0, mtime: t0, size: 300, type: "file" };
                }
                if (p === "Sub") {
                    return { ctime: t0, mtime: t0, size: 0, type: "folder" };
                }
                return null;
            }),
            write: writeSpy
        } as unknown as DataAdapter;

        // 1. Target URL drift: evaluates against empty records (no deletions) and leaves stateStore intact
        const driftStore: SyncStateStore = new SyncStateStore(
            adapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const driftResetSpy = vi.spyOn(driftStore, "resetForRemoteTarget");
        let observedPruner: ((dir: RemoteItem) => RemoteItem[] | null) | undefined =
            undefined;
        const driftClient: WebDavClient = {
            getCapabilities: (): WebDavTargetCapabilities => NEXTCLOUD_TARGET.capabilities,
            getRemoteTarget: (): string =>
                "https://cloud.example.com/remote.php/dav/files/alice/VaultB/",
            getTargetId: (): WebDavTargetId => "nextcloud",
            probeConnection: vi.fn(async () => ({ baseDirExists: true, ok: true })),
            walkRemote: vi.fn(async (opts?: RemoteWalkOptions): Promise<RemoteItem[]> => {
                observedPruner = opts?.canPruneDirectory;
                return [];
            })
        } as unknown as WebDavClient;
        const driftEngine: SyncEngine = new SyncEngine(
            { adapter, configDir: TEST_CONFIG_DIR } as unknown as Vault,
            driftClient,
            driftStore,
            { ...DEFAULT_SETTINGS, massDeleteFileThreshold: 1 }
        );
        const driftSummary: SyncPreviewSummary = await driftEngine.previewSync();
        expect(observedPruner).toBeUndefined();
        expect(driftSummary.deleteLocal).toEqual([]);
        expect(driftSummary.deleteRemote).toEqual([]);
        expect(driftSummary.massDeletionRisk).toBeNull();
        expect(driftSummary.uploads.map((item) => item.path)).toEqual(["Sub/child.md"]);
        expect(
            driftSummary.warnings.some((w: SyncLogEvent) =>
                (w.message ?? "").includes(
                    "Remote WebDAV target changed; previewing against an empty sync index to prevent unintended deletions."
                )
            )
        ).toBe(true);
        expect(driftResetSpy).not.toHaveBeenCalled();
        expect(writeSpy).not.toHaveBeenCalled();
        expect(driftStore.getRecord("only-in-old-target.md")).toBeDefined();

        // 2. Target ID drift (same URL, different remoteTargetId: nextcloud -> webdav)
        const idDriftStore: SyncStateStore = new SyncStateStore(
            adapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        const idDriftClient: WebDavClient = {
            getCapabilities: (): WebDavTargetCapabilities => STANDARD_WEBDAV_TARGET.capabilities,
            getRemoteTarget: (): string =>
                "https://cloud.example.com/remote.php/dav/files/alice/VaultA/",
            getTargetId: (): WebDavTargetId => "webdav",
            probeConnection: vi.fn(async () => ({ baseDirExists: true, ok: true })),
            walkRemote: vi.fn(async (): Promise<RemoteItem[]> => [])
        } as unknown as WebDavClient;
        const idDriftEngine: SyncEngine = new SyncEngine(
            { adapter, configDir: TEST_CONFIG_DIR } as unknown as Vault,
            idDriftClient,
            idDriftStore,
            { ...DEFAULT_SETTINGS }
        );
        const idDriftSummary: SyncPreviewSummary = await idDriftEngine.previewSync();
        expect(
            idDriftSummary.warnings.some((w: SyncLogEvent) =>
                (w.message ?? "").includes("Remote WebDAV target changed")
            )
        ).toBe(true);
        expect(idDriftStore.getRecord("only-in-old-target.md")).toBeDefined();

        // 3. Matching target reuses read-only directory ETag pruner and keeps syncsSinceFullWalk unchanged
        const pruneStore: SyncStateStore = new SyncStateStore(
            adapter,
            TEST_STATE_PATH,
            TEST_CONFIG_DIR
        );
        let prunedChildResult: RemoteItem[] | null = null;
        const pruneClient: WebDavClient = {
            getCapabilities: (): WebDavTargetCapabilities => NEXTCLOUD_TARGET.capabilities,
            getRemoteTarget: (): string =>
                "https://cloud.example.com/remote.php/dav/files/alice/VaultA/",
            getTargetId: (): WebDavTargetId => "nextcloud",
            probeConnection: vi.fn(async () => ({ baseDirExists: true, ok: true })),
            walkRemote: vi.fn(async (opts?: RemoteWalkOptions): Promise<RemoteItem[]> => {
                const subDir: RemoteItem = makeRemote("Sub", t0, 0, "etag-dir", true);
                prunedChildResult = opts?.canPruneDirectory?.(subDir) ?? null;
                return [subDir, ...(prunedChildResult ?? [])];
            })
        } as unknown as WebDavClient;
        const pruneEngine: SyncEngine = new SyncEngine(
            { adapter, configDir: TEST_CONFIG_DIR } as unknown as Vault,
            pruneClient,
            pruneStore,
            { ...DEFAULT_SETTINGS }
        );
        const pruneSummary: SyncPreviewSummary = await pruneEngine.previewSync();
        expect(prunedChildResult).not.toBeNull();
        expect(pruneSummary.uploads).toEqual([]);
        expect(pruneSummary.downloads).toEqual([]);
        expect(pruneStore.getSyncsSinceFullWalk()).toBe(2);

        // 4. Pre-aborted AbortSignal throws SyncCancelledError before touching remote
        const abortedController: AbortController = new AbortController();
        abortedController.abort();
        await expect(
            pruneEngine.previewSync(abortedController.signal)
        ).rejects.toThrow(SyncCancelledError);

        // 5. Sibling walk error aborts local walk signal and surfaces remote error
        const midAbortController: AbortController = new AbortController();
        let sawSiblingAbort: boolean = false;
        const failWalkClient: WebDavClient = {
            getCapabilities: (): WebDavTargetCapabilities => NEXTCLOUD_TARGET.capabilities,
            getRemoteTarget: (): string =>
                "https://cloud.example.com/remote.php/dav/files/alice/VaultA/",
            getTargetId: (): WebDavTargetId => "nextcloud",
            probeConnection: vi.fn(async () => ({ baseDirExists: true, ok: true })),
            walkRemote: vi.fn(async (): Promise<RemoteItem[]> => {
                throw new Error("Remote walk boom");
            })
        } as unknown as WebDavClient;
        const slowEngine: SyncEngine = new SyncEngine(
            { adapter, configDir: TEST_CONFIG_DIR } as unknown as Vault,
            failWalkClient,
            new SyncStateStore(adapter, TEST_STATE_PATH, TEST_CONFIG_DIR),
            { ...DEFAULT_SETTINGS }
        );
        vi.spyOn(slowEngine, "walkLocal").mockImplementation(
            async (_w, sig?: AbortSignal): Promise<LocalItem[]> =>
                await new Promise<LocalItem[]>((_resolve, reject) => {
                    if (sig?.aborted === true) {
                        sawSiblingAbort = true;
                        reject(new SyncCancelledError());
                        return;
                    }
                    sig?.addEventListener(
                        "abort",
                        (): void => {
                            sawSiblingAbort = true;
                            reject(new SyncCancelledError());
                        },
                        { once: true }
                    );
                })
        );
        await expect(
            slowEngine.previewSync(midAbortController.signal)
        ).rejects.toThrow("Remote walk boom");
        expect(sawSiblingAbort).toBe(true);

        // 6. Quota probe cancellation rethrows SyncCancelledError, and download_only skips uploads/quota
        const emptyStateAdapter: DataAdapter = {
            ...adapter,
            exists: vi.fn(async (): Promise<boolean> => false)
        } as unknown as DataAdapter;
        const quotaAbortController: AbortController = new AbortController();
        const quotaAbortClient: WebDavClient = {
            getCapabilities: (): WebDavTargetCapabilities => NEXTCLOUD_TARGET.capabilities,
            getQuota: vi.fn(async (): Promise<RemoteQuotaInfo | null> => {
                quotaAbortController.abort();
                throw new Error("aborted during quota");
            }),
            getRemoteTarget: (): string =>
                "https://cloud.example.com/remote.php/dav/files/alice/VaultA/",
            getTargetId: (): WebDavTargetId => "nextcloud",
            probeConnection: vi.fn(
                async (): Promise<ConnectionCheckResult> => ({
                    baseDirExists: true,
                    ok: true
                })
            ),
            walkRemote: vi.fn(async (): Promise<RemoteItem[]> => [])
        } as unknown as WebDavClient;
        const quotaAbortEngine: SyncEngine = new SyncEngine(
            { adapter: emptyStateAdapter, configDir: TEST_CONFIG_DIR } as unknown as Vault,
            quotaAbortClient,
            new SyncStateStore(emptyStateAdapter, TEST_STATE_PATH, TEST_CONFIG_DIR),
            { ...DEFAULT_SETTINGS }
        );
        await expect(
            quotaAbortEngine.previewSync(quotaAbortController.signal)
        ).rejects.toThrow(SyncCancelledError);

        const downloadOnlyQuotaSpy = vi.fn(
            async (): Promise<RemoteQuotaInfo | null> => ({
                availableBytes: 1,
                usedBytes: 10
            })
        );
        const downloadOnlyClient: WebDavClient = {
            getCapabilities: (): WebDavTargetCapabilities => NEXTCLOUD_TARGET.capabilities,
            getQuota: downloadOnlyQuotaSpy,
            getRemoteTarget: (): string =>
                "https://cloud.example.com/remote.php/dav/files/alice/VaultA/",
            getTargetId: (): WebDavTargetId => "nextcloud",
            probeConnection: vi.fn(
                async (): Promise<ConnectionCheckResult> => ({
                    baseDirExists: true,
                    ok: true
                })
            ),
            walkRemote: vi.fn(async (): Promise<RemoteItem[]> => [
                makeRemote("from-remote.md", t0, 512, "e-r")
            ])
        } as unknown as WebDavClient;
        const downloadOnlyPresentEngine: SyncEngine = new SyncEngine(
            { adapter, configDir: TEST_CONFIG_DIR } as unknown as Vault,
            downloadOnlyClient,
            new SyncStateStore(adapter, TEST_STATE_PATH, TEST_CONFIG_DIR),
            { ...DEFAULT_SETTINGS, syncDirection: "download_only" }
        );
        const dlSummary: SyncPreviewSummary =
            await downloadOnlyPresentEngine.previewSync();
        expect(dlSummary.syncDirection).toBe("download_only");
        expect(dlSummary.uploads).toEqual([]);
        expect(dlSummary.downloads.map((item) => item.path)).toEqual([
            "from-remote.md"
        ]);
        expect(dlSummary.estimatedDownloadBytes).toBe(512);
        expect(dlSummary.estimatedUploadBytes).toBe(0);
        expect(downloadOnlyQuotaSpy).not.toHaveBeenCalled();
    });
});
