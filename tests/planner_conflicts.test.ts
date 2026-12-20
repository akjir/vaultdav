import type { DataAdapter, ListedFiles, Stat, Vault } from "obsidian";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../src/settings_schema";
import { resolveConflictCopySourcePath } from "../src/sync/conflict_paths";
import {
    type ConflictContext,
    ConflictPromptQueue,
    executeConflict
} from "../src/sync/conflicts";
import {
    PARALLEL_DOWNLOAD_THRESHOLD_BYTES,
    TRANSFER_CONCURRENCY
} from "../src/sync/engine_helpers";
import { createLocalDirectory } from "../src/sync/local_fs";
import { buildSyncPlan } from "../src/sync/planner";
import { SyncStateStore } from "../src/sync/state";
import {
    downloadContent,
    executeDownload,
    executeUpload,
    TransferConcurrencyGate,
    type TransferContext
} from "../src/sync/transfers";
import type {
    CompiledIgnoreRule,
    ConfigSyncOptions,
    ConflictModalContext,
    ConflictResolutionDecision,
    ConflictResolutionHandler,
    DownloadedFile,
    LocalItem,
    RemoteItem,
    SyncAction,
    SyncPlan,
    SyncStateRecord,
    VaultDavSettings,
    WebDavTargetCapabilities
} from "../src/types";
import { util } from "../src/utilities";
import type { WebDavClient } from "../src/webdav/client";
import { NEXTCLOUD_TARGET } from "../src/webdav/targets/nextcloud";
import { MAX_CHUNKED_FILE_SIZE_BYTES } from "../src/webdav/transfers";

const TEST_CONFIG_DIR: string = ".obsidian";
const T0: number = Date.UTC(2026, 9, 14, 18, 0, 0);
const T1: number = Date.UTC(2026, 9, 14, 19, 0, 0);
const T2: number = Date.UTC(2026, 9, 14, 19, 5, 0);
const ENCODER: TextEncoder = new TextEncoder();

function createBytes(text: string): ArrayBuffer {
    const encoded: Uint8Array = ENCODER.encode(text);
    const copy: Uint8Array<ArrayBuffer> = new Uint8Array(encoded.byteLength);
    copy.set(encoded);
    return copy.buffer;
}

function createFakeBuffer(byteLength: number): ArrayBuffer {
    const buffer: ArrayBuffer = new ArrayBuffer(0);
    Object.defineProperty(buffer, "byteLength", { value: byteLength });
    return buffer;
}

function createSettings(
    overrides: Partial<VaultDavSettings> = {}
): VaultDavSettings {
    return {
        ...DEFAULT_SETTINGS,
        chunkSizeMB: 10,
        chunkingThresholdMB: 90,
        conflictStrategy: "keep_both",
        maxFileSizeMB: 0,
        remoteBaseDir: "Vault",
        serverTarget: "nextcloud",
        syncDirection: "bidirectional",
        url: "https://cloud.example.com",
        username: "alice",
        ...overrides
    };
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
        size: isDirectory ? 0 : size
    };
}

function makeRemote(
    path: string,
    mtime: number,
    size: number,
    etag: string,
    options: {
        isDirectory?: boolean;
        isWeakEtag?: boolean;
        remoteFileId?: string;
    } = {}
): RemoteItem {
    const isDirectory: boolean = options.isDirectory === true;
    return {
        etag,
        href: `/remote.php/dav/files/alice/Vault/${path}`,
        isDirectory,
        ...(options.isWeakEtag === true ? { isWeakEtag: true } : {}),
        mtime,
        path,
        ...(options.remoteFileId !== undefined
            ? { remoteFileId: options.remoteFileId }
            : {}),
        size: isDirectory ? 0 : size
    };
}

function makeState(
    path: string,
    localMtime: number,
    remoteMtime: number,
    size: number,
    etag: string,
    options: {
        isDirectory?: boolean;
        remoteFileId?: string;
    } = {}
): SyncStateRecord {
    const isDirectory: boolean = options.isDirectory === true;
    return {
        etag,
        isDirectory,
        lastSyncTime: Math.max(localMtime, remoteMtime),
        localMtime,
        path,
        ...(options.remoteFileId !== undefined
            ? { remoteFileId: options.remoteFileId }
            : {}),
        remoteMtime,
        size: isDirectory ? 0 : size
    };
}

function createTransferContext(options: {
    adapter: Partial<DataAdapter>;
    client: Partial<WebDavClient>;
    configDir?: string;
    settings?: Partial<VaultDavSettings>;
    stateStore?: SyncStateStore;
    transferGate?: TransferConcurrencyGate;
}): TransferContext {
    const configDir: string = options.configDir ?? TEST_CONFIG_DIR;
    const settings: VaultDavSettings = createSettings(options.settings);
    const configSyncOptions: Readonly<ConfigSyncOptions> =
        util.sanitizeConfigSyncOptions(settings);
    const configDirLower: string = util
        .normalizeVaultPath(configDir)
        .toLowerCase();
    const adapter: DataAdapter = options.adapter as DataAdapter;
    const vault: Vault = { adapter, configDir } as Vault;
    const stateStore: SyncStateStore =
        options.stateStore ??
        new SyncStateStore(
            adapter,
            util.getSyncStateFilePath(configDir),
            configDir
        );
    const ctx: TransferContext = {
        client: options.client as WebDavClient,
        configDir,
        configDirLower,
        configSyncOptions,
        createLocalDirectory: async (
            dirPath: string,
            fsPath?: string,
            signal?: AbortSignal,
            customMatchers?: ReadonlyArray<CompiledIgnoreRule>
        ): Promise<void> => {
            await createLocalDirectory(
                ctx,
                dirPath,
                fsPath,
                signal,
                customMatchers
            );
        },
        fileManager: null,
        notifyLocalMutation: (): void => undefined,
        progressReporter: null,
        settings,
        stateStore,
        ...(options.transferGate !== undefined
            ? { transferGate: options.transferGate }
            : {}),
        vault
    };
    return ctx;
}

function createConflictContext(options: {
    adapter: Partial<DataAdapter>;
    client: Partial<WebDavClient>;
    configDir?: string;
    largeConflictGate?: TransferConcurrencyGate;
    resolveConflictInteractive?: ConflictResolutionHandler | null;
    settings?: Partial<VaultDavSettings>;
    stateStore?: SyncStateStore;
    transferGate?: TransferConcurrencyGate;
}): ConflictContext {
    const transferCtx: TransferContext = createTransferContext(options);
    const ctx: ConflictContext = {
        ...transferCtx,
        conflictPromptQueue: new ConflictPromptQueue(),
        executeDownload: (
            path: string,
            remoteMap: ReadonlyMap<string, RemoteItem>,
            now: number,
            fileIndex?: number,
            totalFiles?: number,
            localMap?: ReadonlyMap<string, LocalItem>,
            localDirFsPathByLower?: ReadonlyMap<string, string>,
            signal?: AbortSignal,
            customMatchers?: ReadonlyArray<CompiledIgnoreRule>
        ): Promise<number> =>
            executeDownload(
                transferCtx,
                path,
                remoteMap,
                now,
                fileIndex,
                totalFiles,
                localMap,
                localDirFsPathByLower,
                signal,
                customMatchers
            ),
        executeUpload: (
            path: string,
            localMap: ReadonlyMap<string, LocalItem>,
            now: number,
            fileIndex?: number,
            totalFiles?: number,
            remoteMap?: ReadonlyMap<string, RemoteItem>,
            remoteDirCasingByLower?: ReadonlyMap<string, string>,
            signal?: AbortSignal,
            customMatchers?: ReadonlyArray<CompiledIgnoreRule>
        ): Promise<number> =>
            executeUpload(
                transferCtx,
                path,
                localMap,
                now,
                fileIndex,
                totalFiles,
                remoteMap,
                remoteDirCasingByLower,
                signal,
                customMatchers
            ),
        ...(options.largeConflictGate !== undefined
            ? { largeConflictGate: options.largeConflictGate }
            : {}),
        resolveConflictInteractive: options.resolveConflictInteractive ?? null
    };
    return ctx;
}

describe("Wave 4A: planner, transfers, and conflicts", () => {
    describe("T1.1: opted-in <configDir> root conflict copy conflicts", () => {
        it("plans and executes a single-level conflict copy when an opted-in root config conflict copy conflicts again", async () => {
            const configSyncOptions: ConfigSyncOptions = {
                syncConfigAppearance: false,
                syncConfigCoreSettings: true,
                syncConfigPluginList: false
            };
            const conflictSourcePath: string =
                ".obsidian/app.conflict-20261014-190000.json";
            const localItems: LocalItem[] = [
                makeLocal(".obsidian", T1, 0, true),
                makeLocal(conflictSourcePath, T2, 12)
            ];
            const remoteItems: RemoteItem[] = [
                makeRemote(".obsidian", T1, 0, "dir-e", { isDirectory: true }),
                makeRemote(conflictSourcePath, T2, 14, "rem-e")
            ];
            const stateRecords: Record<string, SyncStateRecord> = {
                ".obsidian": makeState(".obsidian", T0, T0, 0, "dir-e", {
                    isDirectory: true
                }),
                [conflictSourcePath]: makeState(
                    conflictSourcePath,
                    T0,
                    T0,
                    10,
                    "old-e"
                )
            };

            const planNewTs: SyncPlan = buildSyncPlan(
                localItems,
                remoteItems,
                stateRecords,
                T2,
                TEST_CONFIG_DIR,
                undefined,
                0,
                "bidirectional",
                configSyncOptions
            );
            const actionNewTs: SyncAction | undefined = planNewTs.actions.find(
                (action: SyncAction): boolean =>
                    action.path === conflictSourcePath
            );
            expect(actionNewTs?.type).toBe("conflict");
            expect(actionNewTs?.conflictCopyPath).toBe(
                ".obsidian/app.conflict-20261014-190500.json"
            );

            const planSameTs: SyncPlan = buildSyncPlan(
                localItems,
                remoteItems,
                stateRecords,
                T1,
                TEST_CONFIG_DIR,
                undefined,
                0,
                "bidirectional",
                configSyncOptions
            );
            const actionSameTs: SyncAction | undefined =
                planSameTs.actions.find(
                    (action: SyncAction): boolean =>
                        action.path === conflictSourcePath
                );
            expect(actionSameTs?.type).toBe("conflict");
            expect(actionSameTs?.conflictCopyPath).toBe(
                ".obsidian/app.conflict-20261014-190000-2.json"
            );

            const writtenFiles: Map<string, ArrayBuffer> = new Map<
                string,
                ArrayBuffer
            >();
            const uploadedPaths: string[] = [];
            const diskFiles: Map<string, ArrayBuffer> = new Map<
                string,
                ArrayBuffer
            >([[conflictSourcePath, createBytes("local-v2-cfg")]]);
            const adapter: Partial<DataAdapter> = {
                exists: async (path: string): Promise<boolean> =>
                    diskFiles.has(path) || path === ".obsidian",
                list: async (): Promise<ListedFiles> => ({
                    files: Array.from(diskFiles.keys()),
                    folders: []
                }),
                mkdir: async (): Promise<void> => undefined,
                readBinary: async (path: string): Promise<ArrayBuffer> =>
                    diskFiles.get(path) ?? new ArrayBuffer(0),
                stat: async (path: string): Promise<Stat | null> => {
                    const data: ArrayBuffer | undefined = diskFiles.get(path);
                    if (data !== undefined) {
                        return {
                            ctime: T2,
                            mtime: T2,
                            size: data.byteLength,
                            type: "file"
                        };
                    }
                    return null;
                },
                writeBinary: async (
                    path: string,
                    data: ArrayBuffer
                ): Promise<void> => {
                    writtenFiles.set(path, data);
                    diskFiles.set(path, data);
                }
            };
            const client: Partial<WebDavClient> = {
                downloadFileWithMetadata: async (): Promise<DownloadedFile> => ({
                    content: createBytes("remote-v2-cfg!"),
                    etag: "rem-e",
                    mtime: T2
                }),
                uploadFile: async (
                    path: string,
                    content: ArrayBuffer,
                    mtime: number
                ): Promise<RemoteItem> => {
                    uploadedPaths.push(path);
                    return makeRemote(path, mtime, content.byteLength, "up-e");
                }
            };
            const ctx: ConflictContext = createConflictContext({
                adapter,
                client,
                settings: configSyncOptions
            });
            const localMap: Map<string, LocalItem> = new Map<string, LocalItem>([
                [conflictSourcePath, makeLocal(conflictSourcePath, T2, 12)]
            ]);
            const remoteMap: Map<string, RemoteItem> = new Map<
                string,
                RemoteItem
            >([
                [conflictSourcePath, makeRemote(conflictSourcePath, T2, 14, "rem-e")]
            ]);

            // Fallback path generation (no planned conflictCopyPath) must also produce a single-level copy
            const outcome = await executeConflict(
                ctx,
                {
                    depth: 2,
                    isDirectory: false,
                    path: conflictSourcePath,
                    type: "conflict"
                },
                localMap,
                remoteMap,
                new Set<string>([".obsidian", conflictSourcePath]),
                T1
            );
            expect(outcome?.resolution).toBe("keep_both");
            expect(outcome?.conflictCopyPath).toBe(
                ".obsidian/app.conflict-20261014-190000-2.json"
            );
            expect(uploadedPaths).toEqual([
                ".obsidian/app.conflict-20261014-190000-2.json"
            ]);
            expect(
                writtenFiles.has(".obsidian/app.conflict-20261014-190000-2.json")
            ).toBe(true);
        });

        it("supports custom nested configDir root conflict copies while keeping non-root theme conflict copies untouched", () => {
            const customConfigDir: string = "configs/.obsidian-mobile";
            const configSyncOptions: ConfigSyncOptions = {
                syncConfigAppearance: true,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false
            };
            const rootConflict: string = `${customConfigDir}/appearance.conflict-20261014-190000.json`;
            const themeConflict: string = `${customConfigDir}/themes/dark/theme.conflict-20261014-190000.css`;
            const plan: SyncPlan = buildSyncPlan(
                [
                    makeLocal(rootConflict, T2, 10),
                    makeLocal(themeConflict, T2, 10)
                ],
                [
                    makeRemote(rootConflict, T2, 12, "e1"),
                    makeRemote(themeConflict, T2, 12, "e2")
                ],
                {},
                T2,
                customConfigDir,
                undefined,
                0,
                "bidirectional",
                configSyncOptions
            );
            const rootAction: SyncAction | undefined = plan.actions.find(
                (action: SyncAction): boolean => action.path === rootConflict
            );
            const themeAction: SyncAction | undefined = plan.actions.find(
                (action: SyncAction): boolean => action.path === themeConflict
            );
            expect(rootAction?.conflictCopyPath).toBe(
                `${customConfigDir}/appearance.conflict-20261014-190500.json`
            );
            expect(themeAction?.conflictCopyPath).toBe(
                `${customConfigDir}/themes/dark/theme.conflict-20261014-190000.conflict-20261014-190500.css`
            );
            expect(
                resolveConflictCopySourcePath(
                    `${customConfigDir}/workspace.conflict-20261014-190000.json`,
                    customConfigDir.toLowerCase(),
                    configSyncOptions
                )
            ).toBe(
                `${customConfigDir}/workspace.conflict-20261014-190000.json`
            );
        });
    });

    describe("T1.2 & T1.3: local-unchanged TOCTOU guards in keep_local and keep_both", () => {
        it("aborts interactive keep_local when local file changes, vanishes, or becomes a folder while modal is open", async () => {
            const mutations: Array<{
                label: string;
                mutate: (state: { stat: Stat | null }) => void;
            }> = [
                {
                    label: "mtime modified",
                    mutate: (state: { stat: Stat | null }): void => {
                        state.stat = {
                            ctime: T1,
                            mtime: T2,
                            size: 5,
                            type: "file"
                        };
                    }
                },
                {
                    label: "size modified",
                    mutate: (state: { stat: Stat | null }): void => {
                        state.stat = {
                            ctime: T1,
                            mtime: T1,
                            size: 9,
                            type: "file"
                        };
                    }
                },
                {
                    label: "deleted",
                    mutate: (state: { stat: Stat | null }): void => {
                        state.stat = null;
                    }
                },
                {
                    label: "replaced with folder",
                    mutate: (state: { stat: Stat | null }): void => {
                        state.stat = {
                            ctime: T1,
                            mtime: T1,
                            size: 0,
                            type: "folder"
                        };
                    }
                }
            ];

            for (const testCase of mutations) {
                const diskState: { stat: Stat | null } = {
                    stat: { ctime: T1, mtime: T1, size: 5, type: "file" }
                };
                const uploadSpy = vi.fn(
                    async (
                        path: string,
                        content: ArrayBuffer,
                        mtime: number
                    ): Promise<RemoteItem> =>
                        makeRemote(path, mtime, content.byteLength, "e-up")
                );
                const writeSpy = vi.fn(async (): Promise<void> => undefined);
                const ctx: ConflictContext = createConflictContext({
                    adapter: {
                        readBinary: async (): Promise<ArrayBuffer> =>
                            createBytes("local"),
                        stat: async (): Promise<Stat | null> => diskState.stat,
                        writeBinary: writeSpy
                    },
                    client: {
                        downloadFileWithMetadata:
                            async (): Promise<DownloadedFile> => ({
                                content: createBytes("remote"),
                                etag: "e-rem",
                                mtime: T2
                            }),
                        uploadFile: uploadSpy
                    },
                    resolveConflictInteractive: async (
                        _modal: ConflictModalContext
                    ): Promise<ConflictResolutionDecision> => {
                        testCase.mutate(diskState);
                        return { choice: "keep_local" };
                    },
                    settings: { conflictStrategy: "interactive" }
                });
                await expect(
                    executeConflict(
                        ctx,
                        {
                            depth: 1,
                            isDirectory: false,
                            path: "Note.md",
                            type: "conflict"
                        },
                        new Map<string, LocalItem>([
                            ["Note.md", makeLocal("Note.md", T1, 5)]
                        ]),
                        new Map<string, RemoteItem>([
                            ["Note.md", makeRemote("Note.md", T2, 6, "e-rem")]
                        ]),
                        new Set<string>(["Note.md"]),
                        T2
                    ),
                    `interactive keep_local must abort when local file is ${testCase.label}`
                ).rejects.toThrow(/changed on disk/i);
                expect(uploadSpy).not.toHaveBeenCalled();
                expect(writeSpy).not.toHaveBeenCalled();
            }
        });

        it("aborts non-interactive keep_both when local file changes during remote download (before conflict copy write)", async () => {
            const diskState: { stat: Stat | null } = {
                stat: { ctime: T1, mtime: T1, size: 5, type: "file" }
            };
            const writeSpy = vi.fn();
            const uploadSpy = vi.fn();
            const ctx: ConflictContext = createConflictContext({
                adapter: {
                    exists: async (path: string): Promise<boolean> =>
                        path === "Note.md",
                    readBinary: async (): Promise<ArrayBuffer> =>
                        createBytes("local"),
                    stat: async (path: string): Promise<Stat | null> =>
                        path === "Note.md" ? diskState.stat : null,
                    writeBinary: writeSpy
                },
                client: {
                    downloadFileWithMetadata:
                        async (): Promise<DownloadedFile> => {
                            diskState.stat = {
                                ctime: T1,
                                mtime: T2,
                                size: 12,
                                type: "file"
                            };
                            return {
                                content: createBytes("remote"),
                                etag: "e-rem",
                                mtime: T2
                            };
                        },
                    uploadFile: uploadSpy
                },
                settings: { conflictStrategy: "keep_both" }
            });

            await expect(
                executeConflict(
                    ctx,
                    {
                        depth: 1,
                        isDirectory: false,
                        path: "Note.md",
                        type: "conflict"
                    },
                    new Map<string, LocalItem>([
                        ["Note.md", makeLocal("Note.md", T1, 5)]
                    ]),
                    new Map<string, RemoteItem>([
                        ["Note.md", makeRemote("Note.md", T2, 6, "e-rem")]
                    ]),
                    new Set<string>(["Note.md"]),
                    T2
                )
            ).rejects.toThrow(/changed on disk/i);
            expect(writeSpy).not.toHaveBeenCalled();
            expect(uploadSpy).not.toHaveBeenCalled();
        });

        it("aborts keep_both immediately before overwriting main file when local file changes during conflict-copy upload", async () => {
            const diskState: { stat: Stat | null } = {
                stat: { ctime: T1, mtime: T1, size: 5, type: "file" }
            };
            const writtenPaths: string[] = [];
            const ctx: ConflictContext = createConflictContext({
                adapter: {
                    exists: async (path: string): Promise<boolean> =>
                        path === "Note.md",
                    readBinary: async (): Promise<ArrayBuffer> =>
                        createBytes("local"),
                    stat: async (path: string): Promise<Stat | null> =>
                        path === "Note.md" ? diskState.stat : null,
                    writeBinary: async (path: string): Promise<void> => {
                        writtenPaths.push(path);
                    }
                },
                client: {
                    downloadFileWithMetadata:
                        async (): Promise<DownloadedFile> => ({
                            content: createBytes("remote"),
                            etag: "e-rem",
                            mtime: T2
                        }),
                    uploadFile: async (
                        path: string,
                        content: ArrayBuffer,
                        mtime: number
                    ): Promise<RemoteItem> => {
                        // User edits the main file while the conflict copy is uploading
                        diskState.stat = {
                            ctime: T1,
                            mtime: T2 + 5000,
                            size: 99,
                            type: "file"
                        };
                        return makeRemote(
                            path,
                            mtime,
                            content.byteLength,
                            "e-copy"
                        );
                    }
                },
                settings: { conflictStrategy: "keep_both" }
            });

            await expect(
                executeConflict(
                    ctx,
                    {
                        depth: 1,
                        isDirectory: false,
                        path: "Note.md",
                        type: "conflict"
                    },
                    new Map<string, LocalItem>([
                        ["Note.md", makeLocal("Note.md", T1, 5)]
                    ]),
                    new Map<string, RemoteItem>([
                        ["Note.md", makeRemote("Note.md", T2, 6, "e-rem")]
                    ]),
                    new Set<string>(["Note.md"]),
                    T2
                )
            ).rejects.toThrow(/changed on disk/i);
            expect(writtenPaths).toEqual([
                "Note.conflict-20261014-190500.md"
            ]);
            expect(writtenPaths).not.toContain("Note.md");
        });
    });

    describe("T1.4 & T3.1: executeUpload gate-before-read, pre-gate stat TOCTOU, and 1 GiB post-read cap", () => {
        it("acquires transferGate before readBinary for all uploads and re-stats inside gate to catch concurrent edits", async () => {
            const gate: TransferConcurrencyGate = new TransferConcurrencyGate(
                TRANSFER_CONCURRENCY
            );
            const events: string[] = [];
            let releaseBlocker!: () => void;
            const blockerPromise: Promise<void> = gate.run(
                TRANSFER_CONCURRENCY,
                async (): Promise<void> => {
                    events.push("blocker:start");
                    await new Promise<void>((resolve) => {
                        releaseBlocker = resolve;
                    });
                    events.push("blocker:end");
                }
            );

            let diskMtime: number = T1;
            let diskContent: string = "old-body";
            let uploadedMtime: number = 0;
            const ctx: TransferContext = createTransferContext({
                adapter: {
                    readBinary: async (path: string): Promise<ArrayBuffer> => {
                        events.push(`read:${path}`);
                        return createBytes(diskContent);
                    },
                    stat: async (): Promise<Stat | null> => ({
                        ctime: T1,
                        mtime: diskMtime,
                        size: diskContent.length,
                        type: "file"
                    })
                },
                client: {
                    uploadFile: async (
                        path: string,
                        content: ArrayBuffer,
                        mtime: number
                    ): Promise<RemoteItem> => {
                        events.push(`upload:${path}`);
                        uploadedMtime = mtime;
                        return makeRemote(
                            path,
                            mtime,
                            content.byteLength,
                            "e-up"
                        );
                    }
                },
                transferGate: gate
            });

            const uploadPromise: Promise<number> = executeUpload(
                ctx,
                "Note.md",
                new Map<string, LocalItem>([
                    ["Note.md", makeLocal("Note.md", T1, 8)]
                ]),
                T2
            );
            await Promise.resolve();
            await Promise.resolve();
            // readBinary must NOT have run while blocked on transferGate
            expect(events).toEqual(["blocker:start"]);

            // File changes on disk while upload is queued on transferGate
            diskMtime = T2;
            diskContent = "updated-body-v2";
            releaseBlocker();
            await blockerPromise;
            const uploadedBytes: number = await uploadPromise;

            expect(uploadedBytes).toBe("updated-body-v2".length);
            expect(uploadedMtime).toBe(T2);
            expect(ctx.stateStore.getRecord("Note.md")?.localMtime).toBe(T2);
            expect(events).toEqual([
                "blocker:start",
                "blocker:end",
                "read:Note.md",
                "upload:Note.md"
            ]);
        });

        it("aborts queued upload inside gate if file grows oversized or turns into folder while waiting, and enforces 1 GiB post-readBinary cap", async () => {
            const gate: TransferConcurrencyGate = new TransferConcurrencyGate(
                TRANSFER_CONCURRENCY
            );
            let releaseBlocker!: () => void;
            const blockerPromise: Promise<void> = gate.run(
                TRANSFER_CONCURRENCY,
                async (): Promise<void> => {
                    await new Promise<void>((resolve) => {
                        releaseBlocker = resolve;
                    });
                }
            );

            let diskStat: Stat = { ctime: T1, mtime: T1, size: 10, type: "file" };
            const readSpy = vi.fn(
                async (): Promise<ArrayBuffer> => createBytes("0123456789")
            );
            const uploadSpy = vi.fn(
                async (
                    path: string,
                    content: ArrayBuffer,
                    mtime: number
                ): Promise<RemoteItem> =>
                    makeRemote(path, mtime, content.byteLength, "e-up")
            );
            const ctx: TransferContext = createTransferContext({
                adapter: {
                    readBinary: readSpy,
                    stat: async (): Promise<Stat | null> => diskStat
                },
                client: { uploadFile: uploadSpy },
                settings: { maxFileSizeMB: 1 },
                transferGate: gate
            });

            const uploadPromise: Promise<number> = executeUpload(
                ctx,
                "Grow.bin",
                new Map<string, LocalItem>([
                    ["Grow.bin", makeLocal("Grow.bin", T1, 10)]
                ]),
                T2
            );
            await Promise.resolve();
            await Promise.resolve();
            diskStat = {
                ctime: T1,
                mtime: T2,
                size: 2 * 1024 * 1024,
                type: "file"
            };
            releaseBlocker();
            await blockerPromise;
            await expect(uploadPromise).rejects.toThrow(
                /exceeding maximum file size limit/i
            );
            expect(readSpy).not.toHaveBeenCalled();
            expect(uploadSpy).not.toHaveBeenCalled();

            // Post-readBinary > MAX_CHUNKED_FILE_SIZE_BYTES refusal
            const oversizedUploadSpy = vi.fn();
            const oversizedChunkedSpy = vi.fn();
            const ctxHardCap: TransferContext = createTransferContext({
                adapter: {
                    readBinary: async (): Promise<ArrayBuffer> =>
                        createFakeBuffer(MAX_CHUNKED_FILE_SIZE_BYTES + 1),
                    stat: async (): Promise<Stat | null> => ({
                        ctime: T1,
                        mtime: T1,
                        size: 32,
                        type: "file"
                    })
                },
                client: {
                    uploadFile: oversizedUploadSpy,
                    uploadFileChunked: oversizedChunkedSpy
                },
                settings: { maxFileSizeMB: 0 },
                transferGate: new TransferConcurrencyGate(TRANSFER_CONCURRENCY)
            });

            await expect(
                executeUpload(
                    ctxHardCap,
                    "HugeRead.bin",
                    new Map<string, LocalItem>([
                        ["HugeRead.bin", makeLocal("HugeRead.bin", T1, 32)]
                    ]),
                    T2
                )
            ).rejects.toThrow(/Upload refused on oversized file/i);
            expect(oversizedUploadSpy).not.toHaveBeenCalled();
            expect(oversizedChunkedSpy).not.toHaveBeenCalled();
        });

        it("serializes medium uploads above PARALLEL_DOWNLOAD_THRESHOLD_BYTES even when below chunkingThresholdMB", async () => {
            const gate: TransferConcurrencyGate = new TransferConcurrencyGate(
                TRANSFER_CONCURRENCY
            );
            const mediumSize: number = PARALLEL_DOWNLOAD_THRESHOLD_BYTES + 1024;
            const mediumBuffer: ArrayBuffer = createFakeBuffer(mediumSize);
            const order: string[] = [];
            let markMediumStarted!: () => void;
            const mediumStarted: Promise<void> = new Promise<void>(
                (resolve) => {
                    markMediumStarted = resolve;
                }
            );
            let releaseMedium!: () => void;

            const ctx: TransferContext = createTransferContext({
                adapter: {
                    readBinary: async (path: string): Promise<ArrayBuffer> => {
                        order.push(`read:${path}`);
                        return path === "medium.bin"
                            ? mediumBuffer
                            : createBytes("x");
                    },
                    stat: async (path: string): Promise<Stat | null> => ({
                        ctime: T1,
                        mtime: T1,
                        size: path === "medium.bin" ? mediumSize : 1,
                        type: "file"
                    })
                },
                client: {
                    uploadFile: async (
                        path: string,
                        content: ArrayBuffer,
                        mtime: number
                    ): Promise<RemoteItem> => {
                        order.push(`upload-start:${path}`);
                        if (path === "medium.bin") {
                            markMediumStarted();
                            await new Promise<void>((resolve) => {
                                releaseMedium = resolve;
                            });
                        }
                        order.push(`upload-end:${path}`);
                        return makeRemote(
                            path,
                            mtime,
                            content.byteLength,
                            `e-${path}`
                        );
                    }
                },
                settings: { chunkingThresholdMB: 90 },
                transferGate: gate
            });
            const localMap: Map<string, LocalItem> = new Map<string, LocalItem>([
                ["medium.bin", makeLocal("medium.bin", T1, mediumSize)],
                ["small.md", makeLocal("small.md", T1, 1)]
            ]);

            const mediumPromise: Promise<number> = executeUpload(
                ctx,
                "medium.bin",
                localMap,
                T2
            );
            await mediumStarted;
            const smallPromise: Promise<number> = executeUpload(
                ctx,
                "small.md",
                localMap,
                T2
            );
            await Promise.resolve();
            await Promise.resolve();
            // Small upload must not even call readBinary while medium upload holds all permits
            expect(order).toEqual([
                "read:medium.bin",
                "upload-start:medium.bin"
            ]);
            releaseMedium();
            await Promise.all([mediumPromise, smallPromise]);
            expect(order).toEqual([
                "read:medium.bin",
                "upload-start:medium.bin",
                "upload-end:medium.bin",
                "read:small.md",
                "upload-start:small.md",
                "upload-end:small.md"
            ]);
        });
    });

    describe("T2.1: TransferConcurrencyGate non-finite permit hardening", () => {
        it("normalizes NaN, Infinity, -Infinity, 0, and negative permits to 1 without poisoning the gate", async () => {
            const gate: TransferConcurrencyGate = new TransferConcurrencyGate(4);
            const invalidPermits: ReadonlyArray<number> = [
                Number.NaN,
                Number.POSITIVE_INFINITY,
                Number.NEGATIVE_INFINITY,
                0,
                -3
            ];
            for (const permits of invalidPermits) {
                const value: number = await gate.run(
                    permits,
                    async (): Promise<number> => 42
                );
                expect(value, `permits=${String(permits)}`).toBe(42);
            }
            // Gate must still have all 4 permits available and never deadlock
            const results: number[] = await Promise.all([
                gate.run(4, async (): Promise<number> => 1),
                gate.run(2, async (): Promise<number> => 2),
                gate.run(2, async (): Promise<number> => 3)
            ]);
            expect(results).toEqual([1, 2, 3]);
        });
    });

    describe("T2.2: weak ETag multi-range download disabling", () => {
        it("falls back to single-request downloadFileWithMetadata for weak ETag files <= MAX_FILE_SIZE_BYTES and refuses > MAX_FILE_SIZE_BYTES", async () => {
            const tenMb: number = 10 * 1024 * 1024;
            const sixtyMb: number = 60 * 1024 * 1024;
            const chunkedSpy = vi.fn(
                async (): Promise<ArrayBuffer> => createFakeBuffer(tenMb)
            );
            const singleSpy = vi.fn(
                async (): Promise<DownloadedFile> => ({
                    content: createFakeBuffer(tenMb),
                    etag: "weak-etag",
                    isWeakEtag: true,
                    mtime: T2
                })
            );
            const ctx: TransferContext = createTransferContext({
                adapter: {
                    writeBinary: async (): Promise<void> => undefined
                },
                client: {
                    downloadFileChunked: chunkedSpy,
                    downloadFileWithMetadata: singleSpy,
                    getCapabilities: (): Readonly<WebDavTargetCapabilities> =>
                        NEXTCLOUD_TARGET.capabilities
                }
            });

            // 1. Weak ETag <= 50 MiB falls back to single GET
            const weakDownloaded: DownloadedFile = await downloadContent(
                ctx,
                "Weak10MB.bin",
                "Weak10MB.bin",
                tenMb,
                1,
                1,
                "weak-etag",
                undefined,
                true
            );
            expect(weakDownloaded.content.byteLength).toBe(tenMb);
            expect(singleSpy).toHaveBeenCalledTimes(1);
            expect(chunkedSpy).not.toHaveBeenCalled();

            // 2. Weak ETag > 50 MiB is refused without network calls
            await expect(
                downloadContent(
                    ctx,
                    "Weak60MB.bin",
                    "Weak60MB.bin",
                    sixtyMb,
                    1,
                    1,
                    "weak-etag",
                    undefined,
                    true
                )
            ).rejects.toThrow(/weak ETag/i);
            expect(singleSpy).toHaveBeenCalledTimes(1);
            expect(chunkedSpy).not.toHaveBeenCalled();

            // 3. executeDownload forwards remote.isWeakEtag
            const weakRemoteMap: Map<string, RemoteItem> = new Map<
                string,
                RemoteItem
            >([
                [
                    "Weak10MB.bin",
                    makeRemote("Weak10MB.bin", T2, tenMb, "weak-etag", {
                        isWeakEtag: true
                    })
                ],
                [
                    "Weak60MB.bin",
                    makeRemote("Weak60MB.bin", T2, sixtyMb, "weak-etag", {
                        isWeakEtag: true
                    })
                ],
                [
                    "Strong10MB.bin",
                    makeRemote("Strong10MB.bin", T2, tenMb, "strong-etag", {
                        isWeakEtag: false
                    })
                ]
            ]);
            await executeDownload(ctx, "Weak10MB.bin", weakRemoteMap, T2);
            expect(singleSpy).toHaveBeenCalledTimes(2);
            expect(chunkedSpy).not.toHaveBeenCalled();

            await expect(
                executeDownload(ctx, "Weak60MB.bin", weakRemoteMap, T2)
            ).rejects.toThrow(/weak ETag/i);
            expect(chunkedSpy).not.toHaveBeenCalled();

            // 4. Strong ETag still uses downloadFileChunked
            await executeDownload(ctx, "Strong10MB.bin", weakRemoteMap, T2);
            expect(chunkedSpy).toHaveBeenCalledTimes(1);
        });

        it("forwards remote.isWeakEtag from conflict resolution buffer download", async () => {
            const tenMb: number = 10 * 1024 * 1024;
            const chunkedSpy = vi.fn();
            const singleSpy = vi.fn(
                async (): Promise<DownloadedFile> => ({
                    content: createFakeBuffer(tenMb),
                    etag: "weak-e",
                    isWeakEtag: true,
                    mtime: T2
                })
            );
            const ctx: ConflictContext = createConflictContext({
                adapter: {
                    exists: async (path: string): Promise<boolean> =>
                        path === "WeakConflict.bin",
                    readBinary: async (): Promise<ArrayBuffer> =>
                        createBytes("local-diff"),
                    stat: async (path: string): Promise<Stat | null> =>
                        path === "WeakConflict.bin"
                            ? { ctime: T1, mtime: T1, size: 10, type: "file" }
                            : null,
                    writeBinary: async (): Promise<void> => undefined
                },
                client: {
                    downloadFileChunked: chunkedSpy,
                    downloadFileWithMetadata: singleSpy,
                    getCapabilities: (): Readonly<WebDavTargetCapabilities> =>
                        NEXTCLOUD_TARGET.capabilities,
                    uploadFile: async (
                        path: string,
                        content: ArrayBuffer,
                        mtime: number
                    ): Promise<RemoteItem> =>
                        makeRemote(path, mtime, content.byteLength, "up-e")
                }
            });

            const outcome = await executeConflict(
                ctx,
                {
                    depth: 1,
                    isDirectory: false,
                    path: "WeakConflict.bin",
                    type: "conflict"
                },
                new Map<string, LocalItem>([
                    ["WeakConflict.bin", makeLocal("WeakConflict.bin", T1, 10)]
                ]),
                new Map<string, RemoteItem>([
                    [
                        "WeakConflict.bin",
                        makeRemote("WeakConflict.bin", T2, tenMb, "weak-e", {
                            isWeakEtag: true
                        })
                    ]
                ]),
                new Set<string>(["WeakConflict.bin"]),
                T2
            );
            expect(outcome?.resolution).toBe("keep_both");
            expect(singleSpy).toHaveBeenCalledTimes(1);
            expect(chunkedSpy).not.toHaveBeenCalled();
        });
    });

    describe("T2.3: pre-write local TOCTOU check in executeDownload", () => {
        it("aborts executeDownload if an existing local file changes, vanishes, or becomes a folder before write", async () => {
            const mutations: Array<{
                label: string;
                mutate: (state: { stat: Stat | null }) => void;
            }> = [
                {
                    label: "mtime modified",
                    mutate: (state: { stat: Stat | null }): void => {
                        state.stat = {
                            ctime: T1,
                            mtime: T2,
                            size: 5,
                            type: "file"
                        };
                    }
                },
                {
                    label: "size modified",
                    mutate: (state: { stat: Stat | null }): void => {
                        state.stat = {
                            ctime: T1,
                            mtime: T1,
                            size: 12,
                            type: "file"
                        };
                    }
                },
                {
                    label: "deleted",
                    mutate: (state: { stat: Stat | null }): void => {
                        state.stat = null;
                    }
                },
                {
                    label: "replaced with folder",
                    mutate: (state: { stat: Stat | null }): void => {
                        state.stat = {
                            ctime: T1,
                            mtime: T1,
                            size: 0,
                            type: "folder"
                        };
                    }
                }
            ];

            for (const testCase of mutations) {
                const diskState: { stat: Stat | null } = {
                    stat: { ctime: T1, mtime: T1, size: 5, type: "file" }
                };
                const writeSpy = vi.fn();
                const ctx: TransferContext = createTransferContext({
                    adapter: {
                        stat: async (): Promise<Stat | null> => diskState.stat,
                        writeBinary: writeSpy
                    },
                    client: {
                        downloadFileWithMetadata:
                            async (): Promise<DownloadedFile> => {
                                testCase.mutate(diskState);
                                return {
                                    content: createBytes("remote-new"),
                                    etag: "e-new",
                                    mtime: T2
                                };
                            }
                    }
                });
                await expect(
                    executeDownload(
                        ctx,
                        "Note.md",
                        new Map<string, RemoteItem>([
                            ["Note.md", makeRemote("Note.md", T2, 10, "e-new")]
                        ]),
                        T2,
                        1,
                        1,
                        new Map<string, LocalItem>([
                            ["Note.md", makeLocal("Note.md", T1, 5)]
                        ])
                    ),
                    `executeDownload must abort when local file is ${testCase.label}`
                ).rejects.toThrow(/changed on disk/i);
                expect(writeSpy).not.toHaveBeenCalled();
            }
        });

        it("aborts executeDownload if a new local file unexpectedly appears on disk during download", async () => {
            const diskState: { stat: Stat | null } = { stat: null };
            const writeSpy = vi.fn();
            const ctx: TransferContext = createTransferContext({
                adapter: {
                    stat: async (): Promise<Stat | null> => diskState.stat,
                    writeBinary: writeSpy
                },
                client: {
                    downloadFileWithMetadata:
                        async (): Promise<DownloadedFile> => {
                            diskState.stat = {
                                ctime: T2,
                                mtime: T2,
                                size: 20,
                                type: "file"
                            };
                            return {
                                content: createBytes("remote-new"),
                                etag: "e-new",
                                mtime: T2
                            };
                        }
                }
            });

            await expect(
                executeDownload(
                    ctx,
                    "BrandNew.md",
                    new Map<string, RemoteItem>([
                        [
                            "BrandNew.md",
                            makeRemote("BrandNew.md", T2, 10, "e-new")
                        ]
                    ]),
                    T2,
                    1,
                    1,
                    new Map<string, LocalItem>()
                )
            ).rejects.toThrow(/appeared on disk/i);
            expect(writeSpy).not.toHaveBeenCalled();
        });

        it("succeeds on brand-new downloads when a permissive mock adapter returns unchanged stat before and after download", async () => {
            const writeSpy = vi.fn(async (): Promise<void> => undefined);
            const ctx: TransferContext = createTransferContext({
                adapter: {
                    exists: async (): Promise<boolean> => true,
                    stat: async (): Promise<Stat | null> => ({
                        ctime: T1,
                        mtime: T1,
                        size: 3,
                        type: "file"
                    }),
                    writeBinary: writeSpy
                },
                client: {
                    downloadFileWithMetadata:
                        async (): Promise<DownloadedFile> => ({
                            content: createBytes("remote-new"),
                            etag: "e-new",
                            mtime: T2
                        })
                }
            });

            const downloadedBytes: number = await executeDownload(
                ctx,
                "BrandNewStub.md",
                new Map<string, RemoteItem>([
                    [
                        "BrandNewStub.md",
                        makeRemote("BrandNewStub.md", T2, 10, "e-new")
                    ]
                ]),
                T2,
                1,
                1,
                new Map<string, LocalItem>()
            );
            expect(downloadedBytes).toBe(10);
            expect(writeSpy).toHaveBeenCalledTimes(1);
        });
    });

    describe("T2.4 & T3.3: protected config root candidate rejection and lazy lower-path probing", () => {
        it("rejects planned conflictCopyPath targeting a protected configDir root or ancestor and falls back safely", async () => {
            const writtenPaths: string[] = [];
            const uploadedPaths: string[] = [];
            const customConfigDir: string = "configs/.obsidian-mobile";
            const ctx: ConflictContext = createConflictContext({
                adapter: {
                    exists: async (path: string): Promise<boolean> =>
                        path === "Note.md",
                    readBinary: async (): Promise<ArrayBuffer> =>
                        createBytes("local"),
                    stat: async (path: string): Promise<Stat | null> =>
                        path === "Note.md"
                            ? { ctime: T1, mtime: T1, size: 5, type: "file" }
                            : null,
                    writeBinary: async (path: string): Promise<void> => {
                        writtenPaths.push(path);
                    }
                },
                client: {
                    downloadFileWithMetadata:
                        async (): Promise<DownloadedFile> => ({
                            content: createBytes("remote"),
                            etag: "e-rem",
                            mtime: T2
                        }),
                    uploadFile: async (
                        path: string,
                        content: ArrayBuffer,
                        mtime: number
                    ): Promise<RemoteItem> => {
                        uploadedPaths.push(path);
                        return makeRemote(
                            path,
                            mtime,
                            content.byteLength,
                            "e-up"
                        );
                    }
                },
                configDir: customConfigDir,
                settings: { syncConfigCoreSettings: true }
            });

            const outcome = await executeConflict(
                ctx,
                {
                    conflictCopyPath: "configs",
                    depth: 1,
                    isDirectory: false,
                    path: "Note.md",
                    type: "conflict"
                },
                new Map<string, LocalItem>([
                    ["Note.md", makeLocal("Note.md", T1, 5)]
                ]),
                new Map<string, RemoteItem>([
                    ["Note.md", makeRemote("Note.md", T2, 6, "e-rem")]
                ]),
                new Set<string>(["Note.md"]),
                T2
            );
            expect(outcome?.conflictCopyPath).toBe(
                "Note.conflict-20261014-190500.md"
            );
            expect(writtenPaths).not.toContain("configs");
            expect(uploadedPaths).not.toContain("configs");
        });

        it("skips case-insensitive collisions across many probes when existingLowerPaths is omitted", async () => {
            const existingPaths: Set<string> = new Set<string>(["Note.md"]);
            for (let i: number = 0; i < 500; i += 1) {
                existingPaths.add(`Folder/Unrelated-${i}.md`);
            }
            existingPaths.add("NOTE.CONFLICT-20261014-190500.MD");
            const diskExisting: Set<string> = new Set<string>([
                "Note.md",
                "Note.conflict-20261014-190500-2.md",
                "Note.conflict-20261014-190500-3.md"
            ]);
            const ctx: ConflictContext = createConflictContext({
                adapter: {
                    exists: async (path: string): Promise<boolean> =>
                        diskExisting.has(path),
                    readBinary: async (): Promise<ArrayBuffer> =>
                        createBytes("local"),
                    stat: async (path: string): Promise<Stat | null> =>
                        path === "Note.md"
                            ? { ctime: T1, mtime: T1, size: 5, type: "file" }
                            : null,
                    writeBinary: async (): Promise<void> => undefined
                },
                client: {
                    downloadFileWithMetadata:
                        async (): Promise<DownloadedFile> => ({
                            content: createBytes("remote"),
                            etag: "e-rem",
                            mtime: T2
                        }),
                    uploadFile: async (
                        path: string,
                        content: ArrayBuffer,
                        mtime: number
                    ): Promise<RemoteItem> =>
                        makeRemote(path, mtime, content.byteLength, "e-up")
                }
            });

            const outcome = await executeConflict(
                ctx,
                {
                    depth: 1,
                    isDirectory: false,
                    path: "Note.md",
                    type: "conflict"
                },
                new Map<string, LocalItem>([
                    ["Note.md", makeLocal("Note.md", T1, 5)]
                ]),
                new Map<string, RemoteItem>([
                    ["Note.md", makeRemote("Note.md", T2, 6, "e-rem")]
                ]),
                existingPaths,
                T2
            );
            expect(outcome?.conflictCopyPath).toBe(
                "Note.conflict-20261014-190500-4.md"
            );
        });
    });

    describe("T3.2: large buffer conflict downloads before readBinary and preserves interactive outcomes", () => {
        it("completes downloadContent before invoking readBinary for large buffer conflicts", async () => {
            const sixMb: number = PARALLEL_DOWNLOAD_THRESHOLD_BYTES + 1024 * 1024;
            const order: string[] = [];
            const ctx: ConflictContext = createConflictContext({
                adapter: {
                    exists: async (path: string): Promise<boolean> =>
                        path === "Large.bin",
                    readBinary: async (): Promise<ArrayBuffer> => {
                        order.push("readBinary");
                        return createBytes("local-large-content");
                    },
                    stat: async (path: string): Promise<Stat | null> =>
                        path === "Large.bin"
                            ? {
                                  ctime: T1,
                                  mtime: T1,
                                  size: sixMb,
                                  type: "file"
                              }
                            : null,
                    writeBinary: async (): Promise<void> => undefined
                },
                client: {
                    downloadFileChunked: async (): Promise<ArrayBuffer> => {
                        order.push("download:start");
                        await Promise.resolve();
                        order.push("download:end");
                        return createBytes("remote-large-content");
                    },
                    getCapabilities: (): Readonly<WebDavTargetCapabilities> =>
                        NEXTCLOUD_TARGET.capabilities,
                    uploadFile: async (
                        path: string,
                        content: ArrayBuffer,
                        mtime: number
                    ): Promise<RemoteItem> =>
                        makeRemote(path, mtime, content.byteLength, "e-up")
                }
            });

            const outcome = await executeConflict(
                ctx,
                {
                    depth: 1,
                    isDirectory: false,
                    path: "Large.bin",
                    type: "conflict"
                },
                new Map<string, LocalItem>([
                    ["Large.bin", makeLocal("Large.bin", T1, sixMb)]
                ]),
                new Map<string, RemoteItem>([
                    ["Large.bin", makeRemote("Large.bin", T2, sixMb, "e-rem")]
                ]),
                new Set<string>(["Large.bin"]),
                T2
            );
            expect(outcome?.resolution).toBe("keep_both");
            expect(order).toEqual([
                "download:start",
                "download:end",
                "readBinary"
            ]);
        });

        it("skips readBinary completely when large conflict download fails", async () => {
            const sixMb: number = PARALLEL_DOWNLOAD_THRESHOLD_BYTES + 1024 * 1024;
            const readSpy = vi.fn(
                async (): Promise<ArrayBuffer> => createBytes("local-large")
            );
            const ctx: ConflictContext = createConflictContext({
                adapter: {
                    readBinary: readSpy,
                    stat: async (): Promise<Stat | null> => ({
                        ctime: T1,
                        mtime: T1,
                        size: sixMb,
                        type: "file"
                    })
                },
                client: {
                    downloadFileChunked: async (): Promise<ArrayBuffer> => {
                        throw new Error("Simulated network error");
                    },
                    getCapabilities: (): Readonly<WebDavTargetCapabilities> =>
                        NEXTCLOUD_TARGET.capabilities
                }
            });

            await expect(
                executeConflict(
                    ctx,
                    {
                        depth: 1,
                        isDirectory: false,
                        path: "LargeFail.bin",
                        type: "conflict"
                    },
                    new Map<string, LocalItem>([
                        ["LargeFail.bin", makeLocal("LargeFail.bin", T1, sixMb)]
                    ]),
                    new Map<string, RemoteItem>([
                        [
                            "LargeFail.bin",
                            makeRemote("LargeFail.bin", T2, sixMb, "e-rem")
                        ]
                    ]),
                    new Set<string>(["LargeFail.bin"]),
                    T2
                )
            ).rejects.toThrow("Simulated network error");
            expect(readSpy).not.toHaveBeenCalled();
        });

        it("returns accurate byte metrics across interactive keep_local, keep_remote, and merge choices", async () => {
            const localBytes: ArrayBuffer = createBytes("local-12345");
            const remoteBytes: ArrayBuffer = createBytes("remote-12345678");
            const mergedBytes: ArrayBuffer = createBytes("merged-123");
            const choices: ReadonlyArray<{
                decision: ConflictResolutionDecision;
                expectedDownloaded: number;
                expectedResolution: string;
                expectedSize: number;
                expectedUploaded: number;
            }> = [
                {
                    decision: { choice: "keep_local" },
                    expectedDownloaded: remoteBytes.byteLength,
                    expectedResolution: "interactive_local",
                    expectedSize: localBytes.byteLength,
                    expectedUploaded: localBytes.byteLength
                },
                {
                    decision: { choice: "keep_remote" },
                    expectedDownloaded: remoteBytes.byteLength,
                    expectedResolution: "interactive_remote",
                    expectedSize: remoteBytes.byteLength,
                    expectedUploaded: 0
                },
                {
                    decision: { choice: "merge", mergedContent: mergedBytes },
                    expectedDownloaded: remoteBytes.byteLength,
                    expectedResolution: "interactive_merged",
                    expectedSize: mergedBytes.byteLength,
                    expectedUploaded: mergedBytes.byteLength
                }
            ];

            for (const item of choices) {
                const ctx: ConflictContext = createConflictContext({
                    adapter: {
                        readBinary: async (): Promise<ArrayBuffer> => localBytes,
                        stat: async (): Promise<Stat | null> => ({
                            ctime: T1,
                            mtime: T1,
                            size: localBytes.byteLength,
                            type: "file"
                        }),
                        writeBinary: async (): Promise<void> => undefined
                    },
                    client: {
                        downloadFileWithMetadata:
                            async (): Promise<DownloadedFile> => ({
                                content: remoteBytes,
                                etag: "e-rem",
                                mtime: T2
                            }),
                        uploadFile: async (
                            path: string,
                            content: ArrayBuffer,
                            mtime: number
                        ): Promise<RemoteItem> =>
                            makeRemote(path, mtime, content.byteLength, "e-up")
                    },
                    resolveConflictInteractive:
                        async (): Promise<ConflictResolutionDecision> =>
                            item.decision,
                    settings: { conflictStrategy: "interactive" }
                });
                const outcome = await executeConflict(
                    ctx,
                    {
                        depth: 1,
                        isDirectory: false,
                        path: "Choice.md",
                        type: "conflict"
                    },
                    new Map<string, LocalItem>([
                        [
                            "Choice.md",
                            makeLocal("Choice.md", T1, localBytes.byteLength)
                        ]
                    ]),
                    new Map<string, RemoteItem>([
                        [
                            "Choice.md",
                            makeRemote(
                                "Choice.md",
                                T2,
                                remoteBytes.byteLength,
                                "e-rem"
                            )
                        ]
                    ]),
                    new Set<string>(["Choice.md"]),
                    T2
                );
                expect(outcome, `choice=${item.decision.choice}`).toEqual({
                    bytesDownloaded: item.expectedDownloaded,
                    bytesUploaded: item.expectedUploaded,
                    resolution: item.expectedResolution,
                    size: item.expectedSize
                });
            }
        });
    });

    describe("T4: planner parity for symmetric directory planning and remote file ID renames", () => {
        it("plans symmetric local-only and remote-only directory actions across directions and size protection", () => {
            const localOnlyNew: LocalItem[] = [makeLocal("NewLocalDir", T1, 0, true)];
            const remoteOnlyNew: RemoteItem[] = [
                makeRemote("NewRemoteDir", T1, 0, "e-r", { isDirectory: true })
            ];
            const trackedLocalDeletedRemote: Record<string, SyncStateRecord> = {
                TrackedLocalDir: makeState("TrackedLocalDir", T0, T0, 0, "e-d", {
                    isDirectory: true
                }),
                TrackedRemoteDir: makeState("TrackedRemoteDir", T0, T0, 0, "e-r", {
                    isDirectory: true
                })
            };

            const bidiPlan: SyncPlan = buildSyncPlan(
                [...localOnlyNew, makeLocal("TrackedLocalDir", T0, 0, true)],
                [
                    ...remoteOnlyNew,
                    makeRemote("TrackedRemoteDir", T0, 0, "e-r", {
                        isDirectory: true
                    })
                ],
                trackedLocalDeletedRemote,
                T2
            );
            const actionMap: Map<string, SyncAction["type"]> = new Map<
                string,
                SyncAction["type"]
            >(
                bidiPlan.actions.map((action: SyncAction) => [
                    action.path,
                    action.type
                ])
            );
            expect(actionMap.get("NewLocalDir")).toBe("create_remote_dir");
            expect(actionMap.get("NewRemoteDir")).toBe("create_local_dir");
            expect(actionMap.get("TrackedLocalDir")).toBe("delete_local");
            expect(actionMap.get("TrackedRemoteDir")).toBe("delete_remote");

            const downOnlyPlan: SyncPlan = buildSyncPlan(
                [...localOnlyNew, makeLocal("TrackedLocalDir", T0, 0, true)],
                remoteOnlyNew,
                trackedLocalDeletedRemote,
                T2,
                "",
                undefined,
                0,
                "download_only"
            );
            const downMap: Map<string, SyncAction["type"]> = new Map<
                string,
                SyncAction["type"]
            >(
                downOnlyPlan.actions.map((action: SyncAction) => [
                    action.path,
                    action.type
                ])
            );
            expect(downMap.get("NewLocalDir")).toBe("noop");
            expect(downMap.get("TrackedLocalDir")).toBe("delete_local");
            expect(downMap.get("NewRemoteDir")).toBe("create_local_dir");
        });

        it("matches unique remote file IDs to rename_local and appends download when remote content also changed", () => {
            const plan: SyncPlan = buildSyncPlan(
                [
                    makeLocal("Old.md", T0, 10),
                    makeLocal("EditedRemote.md", T0, 10),
                    makeLocal("DupA.md", T0, 10),
                    makeLocal("DupB.md", T0, 10)
                ],
                [
                    makeRemote("New.md", T0, 10, "e-1", {
                        remoteFileId: "fid-1"
                    }),
                    makeRemote("MovedAndEdited.md", T2, 20, "e-2-new", {
                        remoteFileId: "fid-2"
                    }),
                    makeRemote("DupNew1.md", T0, 10, "e-dup", {
                        remoteFileId: "fid-dup"
                    }),
                    makeRemote("DupNew2.md", T0, 10, "e-dup", {
                        remoteFileId: "fid-dup"
                    })
                ],
                {
                    "DupA.md": makeState("DupA.md", T0, T0, 10, "e-dup", {
                        remoteFileId: "fid-dup"
                    }),
                    "DupB.md": makeState("DupB.md", T0, T0, 10, "e-dup", {
                        remoteFileId: "fid-dup"
                    }),
                    "EditedRemote.md": makeState(
                        "EditedRemote.md",
                        T0,
                        T0,
                        10,
                        "e-2-old",
                        { remoteFileId: "fid-2" }
                    ),
                    "Old.md": makeState("Old.md", T0, T0, 10, "e-1", {
                        remoteFileId: "fid-1"
                    })
                },
                T2
            );
            expect(plan.actions).toContainEqual({
                depth: 1,
                isDirectory: false,
                oldPath: "Old.md",
                path: "New.md",
                type: "rename_local"
            });
            expect(plan.actions).toContainEqual({
                depth: 1,
                isDirectory: false,
                oldPath: "EditedRemote.md",
                path: "MovedAndEdited.md",
                type: "rename_local"
            });
            expect(plan.actions).toContainEqual({
                depth: 1,
                isDirectory: false,
                path: "MovedAndEdited.md",
                type: "download"
            });
            expect(
                plan.actions.some(
                    (action: SyncAction): boolean =>
                        action.type === "rename_local" &&
                        (action.oldPath === "DupA.md" ||
                            action.oldPath === "DupB.md")
                )
            ).toBe(false);
        });
    });
});
