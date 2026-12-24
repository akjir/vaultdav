import type { DataAdapter, ListedFiles, Stat, Vault } from "obsidian";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../src/settings_schema";
import { resolveConflictCopySourcePath } from "../src/sync/conflict_paths";
import {
    type ConflictContext,
    ConflictPromptQueue,
    executeConflict
} from "../src/sync/conflicts";
import { MAX_DIFF_TEXT_BYTES } from "../src/sync/diff";
import {
    isRemoteModified,
    OversizedFileSkipError,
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
    type TransferContext,
    uploadContent,
    validatePreReadLocalFileStat
} from "../src/sync/transfers";
import {
    type CompiledIgnoreRule,
    type ConfigSyncOptions,
    type ConflictModalContext,
    type ConflictResolutionDecision,
    type ConflictResolutionHandler,
    type DownloadedFile,
    type LocalItem,
    type RemoteItem,
    type SyncAction,
    SyncCancelledError,
    type SyncPlan,
    type SyncStateRecord,
    type VaultDavSettings,
    type WebDavTargetCapabilities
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

        it("fails closed on brand-new downloads before downloading when disk already has a file, folder, or symlink (SYNC-02)", async () => {
            const preExistingCases: ReadonlyArray<{
                expectedError: RegExp;
                label: string;
                stat: Stat;
            }> = [
                {
                    expectedError: /appeared on disk/i,
                    label: "pre-existing file",
                    stat: { ctime: T1, mtime: T1, size: 3, type: "file" }
                },
                {
                    expectedError: /Download refused on directory path/i,
                    label: "pre-existing folder",
                    stat: { ctime: T1, mtime: T1, size: 0, type: "folder" }
                },
                {
                    expectedError: /Download refused on non-file path/i,
                    label: "pre-existing symlink",
                    stat: {
                        ctime: T1,
                        mtime: T1,
                        size: 0,
                        type: "symlink" as unknown as Stat["type"]
                    }
                }
            ];

            for (const testCase of preExistingCases) {
                const downloadSpy = vi.fn(
                    async (): Promise<DownloadedFile> => ({
                        content: createBytes("remote-new"),
                        etag: "e-new",
                        mtime: T2
                    })
                );
                const writeSpy = vi.fn(async (): Promise<void> => undefined);
                const ctx: TransferContext = createTransferContext({
                    adapter: {
                        exists: async (): Promise<boolean> => true,
                        stat: async (): Promise<Stat | null> => testCase.stat,
                        writeBinary: writeSpy
                    },
                    client: {
                        downloadFileWithMetadata: downloadSpy
                    }
                });

                await expect(
                    executeDownload(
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
                    ),
                    `expected fail-closed rejection for ${testCase.label}`
                ).rejects.toThrow(testCase.expectedError);
                expect(downloadSpy).not.toHaveBeenCalled();
                expect(writeSpy).not.toHaveBeenCalled();
            }

            // Also fail closed post-download if a folder or symlink appears during download
            for (const midType of [
                { expectedError: /Download refused on directory path/i, type: "folder" },
                { expectedError: /Download refused on non-file path/i, type: "symlink" }
            ]) {
                const diskState: { stat: Stat | null } = { stat: null };
                const writeSpy = vi.fn(async (): Promise<void> => undefined);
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
                                    size: 0,
                                    type: midType.type as unknown as Stat["type"]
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
                        "MidAppear.md",
                        new Map<string, RemoteItem>([
                            [
                                "MidAppear.md",
                                makeRemote("MidAppear.md", T2, 10, "e-new")
                            ]
                        ]),
                        T2,
                        1,
                        1,
                        new Map<string, LocalItem>()
                    )
                ).rejects.toThrow(midType.expectedError);
                expect(writeSpy).not.toHaveBeenCalled();
            }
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

    describe("Wave 2A: SYNC-05 weak ETag detection, SEC-06 pre-read hardening, PERF-01/PERF-03 gate behavior, and uploadContent If-Match", () => {
        it("detects weak-ETag remote edits with same byte length and newer mtime in isRemoteModified and buildSyncPlan (SYNC-05)", () => {
            const baseState: SyncStateRecord = makeState("a.md", T0, T0, 10, "weak-1");
            const weakSameSizeNewerMtime: RemoteItem = makeRemote("a.md", T2, 10, "weak-1", {
                isWeakEtag: true
            });
            const weakSameSizeSameMtime: RemoteItem = makeRemote(
                "a.md",
                T0 + 500,
                10,
                "weak-1",
                { isWeakEtag: true }
            );
            const strongSameSizeNewerMtime: RemoteItem = makeRemote("a.md", T2, 10, "weak-1");

            expect(isRemoteModified(weakSameSizeNewerMtime, baseState)).toBe(true);
            expect(isRemoteModified(weakSameSizeSameMtime, baseState)).toBe(false);
            expect(isRemoteModified(strongSameSizeNewerMtime, baseState)).toBe(false);

            const plan: SyncPlan = buildSyncPlan(
                [
                    makeLocal("download.md", T0, 10),
                    makeLocal("conflict.md", T1, 15),
                    makeLocal("rename-old.md", T0, 10)
                ],
                [
                    makeRemote("download.md", T2, 10, "w-dl", { isWeakEtag: true }),
                    makeRemote("conflict.md", T2, 10, "w-cf", { isWeakEtag: true }),
                    makeRemote("deleted-locally.md", T2, 10, "w-del", { isWeakEtag: true }),
                    makeRemote("rename-new.md", T2, 10, "w-ren", {
                        isWeakEtag: true,
                        remoteFileId: "fid-weak-ren"
                    })
                ],
                {
                    "conflict.md": makeState("conflict.md", T0, T0, 10, "w-cf"),
                    "deleted-locally.md": makeState("deleted-locally.md", T0, T0, 10, "w-del"),
                    "download.md": makeState("download.md", T0, T0, 10, "w-dl"),
                    "rename-old.md": makeState("rename-old.md", T0, T0, 10, "w-ren", {
                        remoteFileId: "fid-weak-ren"
                    })
                },
                T2
            );

            expect(plan.actions).toContainEqual({
                depth: 1,
                isDirectory: false,
                path: "download.md",
                type: "download"
            });
            expect(plan.actions).toContainEqual(
                expect.objectContaining({
                    depth: 1,
                    isDirectory: false,
                    path: "conflict.md",
                    type: "conflict"
                })
            );
            // Must NOT emit false delete_remote when remote weak-ETag file changed mtime
            expect(plan.actions).toContainEqual({
                depth: 1,
                isDirectory: false,
                path: "deleted-locally.md",
                type: "download"
            });
            expect(
                plan.actions.some(
                    (action: SyncAction): boolean =>
                        action.path === "deleted-locally.md" &&
                        action.type === "delete_remote"
                )
            ).toBe(false);
            // Remote rename with weak ETag + same size + newer mtime triggers follow-up download
            expect(plan.actions).toContainEqual({
                depth: 1,
                isDirectory: false,
                oldPath: "rename-old.md",
                path: "rename-new.md",
                type: "rename_local"
            });
            expect(plan.actions).toContainEqual({
                depth: 1,
                isDirectory: false,
                path: "rename-new.md",
                type: "download"
            });
        });

        it("enforces strict file allowlist and finite non-negative size in validatePreReadLocalFileStat (SEC-06)", () => {
            expect(() =>
                validatePreReadLocalFileStat(
                    {
                        ctime: T1,
                        mtime: T1,
                        size: 10,
                        type: "symlink" as unknown as Stat["type"]
                    },
                    "Link.md",
                    0,
                    "Upload"
                )
            ).toThrow("Upload refused on non-file path: Link.md");

            expect(() =>
                validatePreReadLocalFileStat(
                    {
                        ctime: T1,
                        mtime: T1,
                        size: 10,
                        type: "symlink" as unknown as Stat["type"]
                    },
                    "Link.md",
                    0,
                    "Conflict resolution"
                )
            ).toThrow("Conflict resolution refused on non-file path: Link.md");

            for (const invalidSize of [
                Number.NaN,
                -1,
                Number.POSITIVE_INFINITY,
                Number.NEGATIVE_INFINITY
            ]) {
                expect(
                    () =>
                        validatePreReadLocalFileStat(
                            { ctime: T1, mtime: T1, size: invalidSize, type: "file" },
                            "BadSize.md",
                            0,
                            "Upload"
                        ),
                    `expected invalid size=${String(invalidSize)} to throw`
                ).toThrow("Upload refused on invalid file size metadata: BadSize.md");
            }
        });

        it("holds TransferConcurrencyGate across both download and writeBinary in executeDownload (PERF-01)", async () => {
            const gate: TransferConcurrencyGate = new TransferConcurrencyGate(
                TRANSFER_CONCURRENCY
            );
            const largeSize: number = PARALLEL_DOWNLOAD_THRESHOLD_BYTES + 1024;
            const order: string[] = [];
            let markWriteStarted!: () => void;
            const writeStarted: Promise<void> = new Promise<void>((resolve) => {
                markWriteStarted = resolve;
            });
            let releaseWrite!: () => void;

            const ctx: TransferContext = createTransferContext({
                adapter: {
                    stat: async (): Promise<Stat | null> => null,
                    writeBinary: async (path: string): Promise<void> => {
                        order.push(`write-start:${path}`);
                        if (path === "large1.bin") {
                            markWriteStarted();
                            await new Promise<void>((resolve) => {
                                releaseWrite = resolve;
                            });
                        }
                        order.push(`write-end:${path}`);
                    }
                },
                client: {
                    downloadFileChunked: async (path: string): Promise<ArrayBuffer> => {
                        order.push(`download:${path}`);
                        return createFakeBuffer(largeSize);
                    },
                    getCapabilities: (): Readonly<WebDavTargetCapabilities> =>
                        NEXTCLOUD_TARGET.capabilities
                },
                transferGate: gate
            });
            const remoteMap: Map<string, RemoteItem> = new Map<string, RemoteItem>([
                ["large1.bin", makeRemote("large1.bin", T2, largeSize, "e-1")],
                ["large2.bin", makeRemote("large2.bin", T2, largeSize, "e-2")]
            ]);

            const dl1: Promise<number> = executeDownload(ctx, "large1.bin", remoteMap, T2);
            await writeStarted;
            const dl2: Promise<number> = executeDownload(ctx, "large2.bin", remoteMap, T2);
            await Promise.resolve();
            await Promise.resolve();

            // large2.bin must NOT start downloading while large1.bin is still inside writeBinary
            expect(order).toEqual(["download:large1.bin", "write-start:large1.bin"]);

            releaseWrite();
            await Promise.all([dl1, dl2]);
            expect(order).toEqual([
                "download:large1.bin",
                "write-start:large1.bin",
                "write-end:large1.bin",
                "download:large2.bin",
                "write-start:large2.bin",
                "write-end:large2.bin"
            ]);
        });

        it("skips redundant post-gate stat in executeUpload when uncontended and re-stats when queued (PERF-03)", async () => {
            // 1. Direct TransferConcurrencyGate waited flag check
            const directGate: TransferConcurrencyGate = new TransferConcurrencyGate(1);
            const waitedFlags: boolean[] = [];
            let releaseFirst!: () => void;
            const firstRun: Promise<void> = directGate.run(1, async (waited: boolean) => {
                waitedFlags.push(waited);
                await new Promise<void>((resolve) => {
                    releaseFirst = resolve;
                });
            });
            const secondRun: Promise<void> = directGate.run(1, async (waited: boolean) => {
                waitedFlags.push(waited);
            });
            releaseFirst();
            await Promise.all([firstRun, secondRun]);
            expect(waitedFlags).toEqual([false, true]);

            // 2. Uncontended executeUpload calls stat once
            const uncontendedGate: TransferConcurrencyGate = new TransferConcurrencyGate(
                TRANSFER_CONCURRENCY
            );
            const uncontendedStatSpy = vi.fn(
                async (): Promise<Stat | null> => ({
                    ctime: T1,
                    mtime: T1,
                    size: 5,
                    type: "file"
                })
            );
            const uncontendedCtx: TransferContext = createTransferContext({
                adapter: {
                    readBinary: async (): Promise<ArrayBuffer> => createBytes("hello"),
                    stat: uncontendedStatSpy
                },
                client: {
                    uploadFile: async (
                        path: string,
                        content: ArrayBuffer,
                        mtime: number
                    ): Promise<RemoteItem> =>
                        makeRemote(path, mtime, content.byteLength, "e-1")
                },
                transferGate: uncontendedGate
            });
            await executeUpload(
                uncontendedCtx,
                "Fast.md",
                new Map<string, LocalItem>([["Fast.md", makeLocal("Fast.md", T1, 5)]]),
                T2
            );
            expect(uncontendedStatSpy).toHaveBeenCalledTimes(1);

            // 3. Contended executeUpload calls stat twice (pre-gate + post-wait re-stat)
            const contendedGate: TransferConcurrencyGate = new TransferConcurrencyGate(
                TRANSFER_CONCURRENCY
            );
            let releaseBlocker!: () => void;
            const blocker: Promise<void> = contendedGate.run(
                TRANSFER_CONCURRENCY,
                async (): Promise<void> => {
                    await new Promise<void>((resolve) => {
                        releaseBlocker = resolve;
                    });
                }
            );
            const contendedStatSpy = vi.fn(
                async (): Promise<Stat | null> => ({
                    ctime: T1,
                    mtime: T1,
                    size: 5,
                    type: "file"
                })
            );
            const contendedCtx: TransferContext = createTransferContext({
                adapter: {
                    readBinary: async (): Promise<ArrayBuffer> => createBytes("hello"),
                    stat: contendedStatSpy
                },
                client: {
                    uploadFile: async (
                        path: string,
                        content: ArrayBuffer,
                        mtime: number
                    ): Promise<RemoteItem> =>
                        makeRemote(path, mtime, content.byteLength, "e-2")
                },
                transferGate: contendedGate
            });
            const queuedUpload: Promise<number> = executeUpload(
                contendedCtx,
                "Queued.md",
                new Map<string, LocalItem>([["Queued.md", makeLocal("Queued.md", T1, 5)]]),
                T2
            );
            await Promise.resolve();
            await Promise.resolve();
            releaseBlocker();
            await Promise.all([blocker, queuedUpload]);
            expect(contendedStatSpy).toHaveBeenCalledTimes(2);
        });

        it("forwards expectedEtag from uploadContent to client.uploadFile only when non-empty", async () => {
            const uploadSpy = vi.fn(
                async (
                    path: string,
                    content: ArrayBuffer,
                    mtime: number
                ): Promise<RemoteItem> => makeRemote(path, mtime, content.byteLength, "e-up")
            );
            const ctx: TransferContext = createTransferContext({
                adapter: {},
                client: { uploadFile: uploadSpy }
            });
            const content: ArrayBuffer = createBytes("data");

            await uploadContent(ctx, "A.md", content, T1, 1, 1);
            expect(uploadSpy).toHaveBeenLastCalledWith("A.md", content, T1, undefined);
            expect(uploadSpy.mock.calls[0]?.length).toBe(4);

            await uploadContent(ctx, "B.md", content, T1, 1, 1, undefined, "");
            expect(uploadSpy).toHaveBeenLastCalledWith("B.md", content, T1, undefined);
            expect(uploadSpy.mock.calls[1]?.length).toBe(4);

            await uploadContent(ctx, "C.md", content, T1, 1, 1, undefined, "etag-c");
            expect(uploadSpy).toHaveBeenLastCalledWith(
                "C.md",
                content,
                T1,
                undefined,
                "etag-c"
            );
            expect(uploadSpy.mock.calls[2]?.length).toBe(5);
        });
    });

    describe("Wave 2B-1: BUG-05 post-download stat guard, SYNC-04 remote TOCTOU & If-Match, and PERF-02 lazy interactive & sequential keep_both", () => {
        it("re-stats local file after large remote download and rejects oversized, modified, or non-file mutations before readBinary (BUG-05)", async () => {
            const sixMb: number = PARALLEL_DOWNLOAD_THRESHOLD_BYTES + 1024 * 1024;
            const cases: ReadonlyArray<{
                expectedError: RegExp | typeof OversizedFileSkipError;
                label: string;
                maxFileSizeMB: number;
                mutate: (state: { stat: Stat | null }) => void;
            }> = [
                {
                    expectedError: OversizedFileSkipError,
                    label: "grew above maxFileSizeMB",
                    maxFileSizeMB: 10,
                    mutate: (state): void => {
                        state.stat = {
                            ctime: T1,
                            mtime: T2,
                            size: 12 * 1024 * 1024,
                            type: "file"
                        };
                    }
                },
                {
                    expectedError: /oversized local file/i,
                    label: "grew above 1 GiB hard limit",
                    maxFileSizeMB: 0,
                    mutate: (state): void => {
                        state.stat = {
                            ctime: T1,
                            mtime: T2,
                            size: MAX_CHUNKED_FILE_SIZE_BYTES + 1,
                            type: "file"
                        };
                    }
                },
                {
                    expectedError:
                        /Conflict resolution aborted because local file changed on disk: LargeRace\.bin/,
                    label: "mtime modified during large download",
                    maxFileSizeMB: 0,
                    mutate: (state): void => {
                        state.stat = {
                            ctime: T1,
                            mtime: T2,
                            size: sixMb,
                            type: "file"
                        };
                    }
                },
                {
                    expectedError:
                        /Conflict resolution aborted because local file changed on disk: LargeRace\.bin/,
                    label: "size modified during large download",
                    maxFileSizeMB: 0,
                    mutate: (state): void => {
                        state.stat = {
                            ctime: T1,
                            mtime: T1,
                            size: sixMb + 64,
                            type: "file"
                        };
                    }
                },
                {
                    expectedError:
                        /Conflict resolution aborted because local file changed on disk: LargeRace\.bin/,
                    label: "deleted during large download",
                    maxFileSizeMB: 0,
                    mutate: (state): void => {
                        state.stat = null;
                    }
                },
                {
                    expectedError: /refused on directory path/i,
                    label: "replaced with folder during large download",
                    maxFileSizeMB: 0,
                    mutate: (state): void => {
                        state.stat = {
                            ctime: T1,
                            mtime: T1,
                            size: 0,
                            type: "folder"
                        };
                    }
                }
            ];

            for (const testCase of cases) {
                const diskState: { stat: Stat | null } = {
                    stat: { ctime: T1, mtime: T1, size: sixMb, type: "file" }
                };
                const readSpy = vi.fn(
                    async (): Promise<ArrayBuffer> => createFakeBuffer(sixMb)
                );
                const writeSpy = vi.fn(async (): Promise<void> => undefined);
                const uploadSpy = vi.fn();
                const ctx: ConflictContext = createConflictContext({
                    adapter: {
                        exists: async (): Promise<boolean> => true,
                        readBinary: readSpy,
                        stat: async (): Promise<Stat | null> => diskState.stat,
                        writeBinary: writeSpy
                    },
                    client: {
                        downloadFileChunked: async (): Promise<ArrayBuffer> => {
                            testCase.mutate(diskState);
                            return createFakeBuffer(sixMb);
                        },
                        getCapabilities: (): Readonly<WebDavTargetCapabilities> =>
                            NEXTCLOUD_TARGET.capabilities,
                        uploadFile: uploadSpy
                    },
                    settings: {
                        conflictStrategy: "keep_both",
                        maxFileSizeMB: testCase.maxFileSizeMB
                    }
                });

                await expect(
                    executeConflict(
                        ctx,
                        {
                            depth: 1,
                            isDirectory: false,
                            path: "LargeRace.bin",
                            type: "conflict"
                        },
                        new Map<string, LocalItem>([
                            ["LargeRace.bin", makeLocal("LargeRace.bin", T1, sixMb)]
                        ]),
                        new Map<string, RemoteItem>([
                            [
                                "LargeRace.bin",
                                makeRemote("LargeRace.bin", T2, sixMb, "e-rem")
                            ]
                        ]),
                        new Set<string>(["LargeRace.bin"]),
                        T2
                    ),
                    `BUG-05 must abort before readBinary when local ${testCase.label}`
                ).rejects.toThrow(testCase.expectedError);
                expect(readSpy).not.toHaveBeenCalled();
                expect(writeSpy).not.toHaveBeenCalled();
                expect(uploadSpy).not.toHaveBeenCalled();
            }
        });

        it("aborts interactive keep_local and merge before local write or upload when remote changes during modal wait, and sends If-Match only for strong ETags (SYNC-04)", async () => {
            const localBytes: ArrayBuffer = createBytes("local-body");
            const remoteBytes: ArrayBuffer = createBytes("remote-body!");
            const mergedBytes: ArrayBuffer = createBytes("merged-body");

            // 1. Concurrent remote mutations abort keep_local and merge before writeBinary / uploadFile
            const remoteMutations: ReadonlyArray<{
                choice: ConflictResolutionDecision;
                initialRemote: RemoteItem;
                label: string;
                mutatedRemote: RemoteItem | null;
            }> = [
                {
                    choice: { choice: "keep_local" },
                    initialRemote: makeRemote(
                        "Sync04.md",
                        T1,
                        remoteBytes.byteLength,
                        "etag-v1"
                    ),
                    label: "keep_local with changed strong ETag",
                    mutatedRemote: makeRemote(
                        "Sync04.md",
                        T2,
                        remoteBytes.byteLength,
                        "etag-v2"
                    )
                },
                {
                    choice: { choice: "keep_local" },
                    initialRemote: makeRemote(
                        "Sync04.md",
                        T1,
                        remoteBytes.byteLength,
                        "weak-1",
                        { isWeakEtag: true }
                    ),
                    label: "keep_local with weak ETag same size newer mtime",
                    mutatedRemote: makeRemote(
                        "Sync04.md",
                        T2,
                        remoteBytes.byteLength,
                        "weak-1",
                        { isWeakEtag: true }
                    )
                },
                {
                    choice: { choice: "keep_local" },
                    initialRemote: makeRemote(
                        "Sync04.md",
                        T1,
                        remoteBytes.byteLength,
                        "etag-v1"
                    ),
                    label: "keep_local when remote deleted",
                    mutatedRemote: null
                },
                {
                    choice: { choice: "keep_local" },
                    initialRemote: makeRemote(
                        "Sync04.md",
                        T1,
                        remoteBytes.byteLength,
                        "etag-v1"
                    ),
                    label: "keep_local when remote replaced with directory",
                    mutatedRemote: makeRemote("Sync04.md", T2, 0, "dir-e", {
                        isDirectory: true
                    })
                },
                {
                    choice: { choice: "merge", mergedContent: mergedBytes },
                    initialRemote: makeRemote(
                        "Sync04.md",
                        T1,
                        remoteBytes.byteLength,
                        "etag-v1"
                    ),
                    label: "merge with changed strong ETag (must not clobber local file)",
                    mutatedRemote: makeRemote(
                        "Sync04.md",
                        T2,
                        remoteBytes.byteLength + 5,
                        "etag-v2"
                    )
                },
                {
                    choice: { choice: "merge", mergedContent: mergedBytes },
                    initialRemote: makeRemote(
                        "Sync04.md",
                        T1,
                        remoteBytes.byteLength,
                        ""
                    ),
                    label: "merge with empty ETag and newer mtime",
                    mutatedRemote: makeRemote(
                        "Sync04.md",
                        T2,
                        remoteBytes.byteLength,
                        ""
                    )
                }
            ];

            for (const testCase of remoteMutations) {
                let currentRemote: RemoteItem | null = testCase.initialRemote;
                const writeSpy = vi.fn(async (): Promise<void> => undefined);
                const uploadSpy = vi.fn(
                    async (
                        path: string,
                        content: ArrayBuffer,
                        mtime: number,
                        _signal?: AbortSignal,
                        _expectedEtag?: string
                    ): Promise<RemoteItem> =>
                        makeRemote(path, mtime, content.byteLength, "etag-up")
                );
                const ctx: ConflictContext = createConflictContext({
                    adapter: {
                        readBinary: async (): Promise<ArrayBuffer> => localBytes,
                        stat: async (): Promise<Stat | null> => ({
                            ctime: T1,
                            mtime: T1,
                            size: localBytes.byteLength,
                            type: "file"
                        }),
                        writeBinary: writeSpy
                    },
                    client: {
                        downloadFileWithMetadata:
                            async (): Promise<DownloadedFile> => ({
                                content: remoteBytes,
                                etag: testCase.initialRemote.etag,
                                ...(testCase.initialRemote.isWeakEtag === true
                                    ? { isWeakEtag: true }
                                    : {}),
                                mtime: testCase.initialRemote.mtime
                            }),
                        statRemote: async (): Promise<RemoteItem | null> =>
                            currentRemote,
                        uploadFile: uploadSpy
                    },
                    resolveConflictInteractive:
                        async (): Promise<ConflictResolutionDecision> => {
                            currentRemote = testCase.mutatedRemote;
                            return testCase.choice;
                        },
                    settings: { conflictStrategy: "interactive" }
                });

                await expect(
                    executeConflict(
                        ctx,
                        {
                            depth: 1,
                            isDirectory: false,
                            path: "Sync04.md",
                            type: "conflict"
                        },
                        new Map<string, LocalItem>([
                            [
                                "Sync04.md",
                                makeLocal("Sync04.md", T1, localBytes.byteLength)
                            ]
                        ]),
                        new Map<string, RemoteItem>([
                            ["Sync04.md", testCase.initialRemote]
                        ]),
                        new Set<string>(["Sync04.md"]),
                        T2
                    ),
                    `SYNC-04 must abort ${testCase.label}`
                ).rejects.toThrow(
                    "Interactive conflict resolution aborted because remote file changed: Sync04.md"
                );
                expect(writeSpy).not.toHaveBeenCalled();
                expect(uploadSpy).not.toHaveBeenCalled();
            }

            // 2. Strong ETag sends If-Match on keep_local and merge; weak ETag and keep_both conflict copy omit If-Match
            const uploadExpectations: ReadonlyArray<{
                choice: ConflictResolutionDecision;
                expectedArgCount: number;
                expectedIfMatch: string | undefined;
                isWeakEtag: boolean;
                label: string;
            }> = [
                {
                    choice: { choice: "keep_local" },
                    expectedArgCount: 5,
                    expectedIfMatch: "strong-etag",
                    isWeakEtag: false,
                    label: "keep_local strong ETag sends If-Match"
                },
                {
                    choice: { choice: "merge", mergedContent: mergedBytes },
                    expectedArgCount: 5,
                    expectedIfMatch: "strong-etag",
                    isWeakEtag: false,
                    label: "merge strong ETag sends If-Match"
                },
                {
                    choice: { choice: "keep_local" },
                    expectedArgCount: 4,
                    expectedIfMatch: undefined,
                    isWeakEtag: true,
                    label: "keep_local weak ETag omits If-Match"
                },
                {
                    choice: { choice: "keep_both" },
                    expectedArgCount: 4,
                    expectedIfMatch: undefined,
                    isWeakEtag: false,
                    label: "keep_both conflict copy omits If-Match"
                }
            ];

            for (const item of uploadExpectations) {
                const remoteItem: RemoteItem = makeRemote(
                    "IfMatch.md",
                    T1,
                    remoteBytes.byteLength,
                    "strong-etag",
                    item.isWeakEtag ? { isWeakEtag: true } : {}
                );
                const uploadSpy = vi.fn(
                    async (
                        path: string,
                        content: ArrayBuffer,
                        mtime: number,
                        _signal?: AbortSignal,
                        _expectedEtag?: string
                    ): Promise<RemoteItem> =>
                        makeRemote(path, mtime, content.byteLength, "etag-up")
                );
                const ctx: ConflictContext = createConflictContext({
                    adapter: {
                        exists: async (path: string): Promise<boolean> =>
                            path === "IfMatch.md",
                        readBinary: async (): Promise<ArrayBuffer> => localBytes,
                        stat: async (path: string): Promise<Stat | null> =>
                            path === "IfMatch.md"
                                ? {
                                      ctime: T1,
                                      mtime: T1,
                                      size: localBytes.byteLength,
                                      type: "file"
                                  }
                                : null,
                        writeBinary: async (): Promise<void> => undefined
                    },
                    client: {
                        downloadFileWithMetadata:
                            async (): Promise<DownloadedFile> => ({
                                content: remoteBytes,
                                etag: remoteItem.etag,
                                ...(item.isWeakEtag ? { isWeakEtag: true } : {}),
                                mtime: remoteItem.mtime
                            }),
                        statRemote: async (): Promise<RemoteItem | null> =>
                            remoteItem,
                        uploadFile: uploadSpy
                    },
                    resolveConflictInteractive:
                        async (): Promise<ConflictResolutionDecision> =>
                            item.choice,
                    settings: { conflictStrategy: "interactive" }
                });

                await executeConflict(
                    ctx,
                    {
                        depth: 1,
                        isDirectory: false,
                        path: "IfMatch.md",
                        type: "conflict"
                    },
                    new Map<string, LocalItem>([
                        [
                            "IfMatch.md",
                            makeLocal("IfMatch.md", T1, localBytes.byteLength)
                        ]
                    ]),
                    new Map<string, RemoteItem>([["IfMatch.md", remoteItem]]),
                    new Set<string>(["IfMatch.md"]),
                    T2
                );
                expect(uploadSpy, item.label).toHaveBeenCalledTimes(1);
                expect(uploadSpy.mock.calls[0]?.length, item.label).toBe(
                    item.expectedArgCount
                );
                expect(uploadSpy.mock.calls[0]?.[4], item.label).toBe(
                    item.expectedIfMatch
                );
            }

            // 3. Case-only rename conflict probes params.remote.path ("Note.md") and omits If-Match when uploading new casing ("note.md")
            {
                const remoteOldCase: RemoteItem = makeRemote(
                    "Note.md",
                    T1,
                    remoteBytes.byteLength,
                    "etag-old-case"
                );
                const oneShotRemoteMap: Map<string, RemoteItem> = new Map<
                    string,
                    RemoteItem
                >([["note.md", remoteOldCase]]);
                const originalGet = oneShotRemoteMap.get.bind(oneShotRemoteMap);
                oneShotRemoteMap.get = (key: string): RemoteItem | undefined => {
                    const found: RemoteItem | undefined = originalGet(key);
                    if (found !== undefined && key === "note.md") {
                        oneShotRemoteMap.delete(key);
                    }
                    return found;
                };
                const probedPaths: string[] = [];
                const caseUploadSpy = vi.fn(
                    async (
                        path: string,
                        content: ArrayBuffer,
                        mtime: number,
                        _signal?: AbortSignal,
                        _expectedEtag?: string
                    ): Promise<RemoteItem> =>
                        makeRemote(path, mtime, content.byteLength, "etag-new-case")
                );
                const ctx: ConflictContext = createConflictContext({
                    adapter: {
                        readBinary: async (): Promise<ArrayBuffer> => localBytes,
                        stat: async (): Promise<Stat | null> => ({
                            ctime: T1,
                            mtime: T1,
                            size: localBytes.byteLength,
                            type: "file"
                        })
                    },
                    client: {
                        downloadFileWithMetadata:
                            async (): Promise<DownloadedFile> => ({
                                content: remoteBytes,
                                etag: "etag-old-case",
                                mtime: T1
                            }),
                        statRemote: async (
                            probePath: string
                        ): Promise<RemoteItem | null> => {
                            probedPaths.push(probePath);
                            return probePath === "Note.md" ? remoteOldCase : null;
                        },
                        uploadFile: caseUploadSpy
                    },
                    resolveConflictInteractive:
                        async (): Promise<ConflictResolutionDecision> => ({
                            choice: "keep_local"
                        }),
                    settings: { conflictStrategy: "interactive" }
                });

                const outcome = await executeConflict(
                    ctx,
                    {
                        depth: 1,
                        isDirectory: false,
                        path: "note.md",
                        type: "conflict"
                    },
                    new Map<string, LocalItem>([
                        ["note.md", makeLocal("note.md", T1, localBytes.byteLength)]
                    ]),
                    oneShotRemoteMap,
                    new Set<string>(["note.md"]),
                    T2
                );
                expect(outcome?.resolution).toBe("interactive_local");
                expect(probedPaths).toEqual(["Note.md"]);
                expect(caseUploadSpy).toHaveBeenCalledTimes(1);
                expect(caseUploadSpy.mock.calls[0]?.[0]).toBe("note.md");
                expect(caseUploadSpy.mock.calls[0]?.length).toBe(4);
            }
        });

        it("uses lazy interactive conflict resolution for files > MAX_DIFF_TEXT_BYTES with undefined modal buffers and zero wasted I/O (PERF-02)", async () => {
            const twoMb: number = MAX_DIFF_TEXT_BYTES + 1024 * 1024;
            const threeMb: number = twoMb + 1024 * 1024;

            // 1. Cancel / abort: modal sees undefined buffers, ZERO readBinary and ZERO download
            {
                const controller: AbortController = new AbortController();
                const readSpy = vi.fn(
                    async (): Promise<ArrayBuffer> => createFakeBuffer(twoMb)
                );
                const downloadSpy = vi.fn(
                    async (): Promise<DownloadedFile> => ({
                        content: createFakeBuffer(threeMb),
                        etag: "e-rem",
                        mtime: T2
                    })
                );
                const uploadSpy = vi.fn();
                const writeSpy = vi.fn();
                let seenLocalContent: ArrayBuffer | undefined = createBytes("sentinel");
                let seenRemoteContent: ArrayBuffer | undefined = createBytes("sentinel");
                let seenLocalSize: number = -1;
                let seenRemoteSize: number = -1;
                const ctx: ConflictContext = createConflictContext({
                    adapter: {
                        readBinary: readSpy,
                        stat: async (): Promise<Stat | null> => ({
                            ctime: T1,
                            mtime: T1,
                            size: twoMb,
                            type: "file"
                        }),
                        writeBinary: writeSpy
                    },
                    client: {
                        downloadFileWithMetadata: downloadSpy,
                        uploadFile: uploadSpy
                    },
                    resolveConflictInteractive: async (
                        modal: ConflictModalContext
                    ): Promise<ConflictResolutionDecision> => {
                        seenLocalContent = modal.localContent;
                        seenRemoteContent = modal.remoteContent;
                        seenLocalSize = modal.localSize;
                        seenRemoteSize = modal.remoteSize;
                        controller.abort();
                        return { choice: "keep_both" };
                    },
                    settings: { conflictStrategy: "interactive" }
                });

                await expect(
                    executeConflict(
                        ctx,
                        {
                            depth: 1,
                            isDirectory: false,
                            path: "BigModal.bin",
                            type: "conflict"
                        },
                        new Map<string, LocalItem>([
                            ["BigModal.bin", makeLocal("BigModal.bin", T1, twoMb)]
                        ]),
                        new Map<string, RemoteItem>([
                            [
                                "BigModal.bin",
                                makeRemote("BigModal.bin", T2, threeMb, "e-rem")
                            ]
                        ]),
                        new Set<string>(["BigModal.bin"]),
                        T2,
                        1,
                        1,
                        undefined,
                        undefined,
                        undefined,
                        controller.signal
                    )
                ).rejects.toThrow(SyncCancelledError);
                expect(seenLocalContent).toBeUndefined();
                expect(seenRemoteContent).toBeUndefined();
                expect(seenLocalSize).toBe(twoMb);
                expect(seenRemoteSize).toBe(threeMb);
                expect(readSpy).not.toHaveBeenCalled();
                expect(downloadSpy).not.toHaveBeenCalled();
                expect(uploadSpy).not.toHaveBeenCalled();
                expect(writeSpy).not.toHaveBeenCalled();
            }

            // 2. keep_local: ZERO remote download, checks remote TOCTOU, forwards If-Match
            {
                const remoteItem: RemoteItem = makeRemote(
                    "BigLocal.bin",
                    T2,
                    threeMb,
                    "etag-big",
                    { remoteFileId: "fid-big-local" }
                );
                const readSpy = vi.fn(
                    async (): Promise<ArrayBuffer> => createFakeBuffer(twoMb)
                );
                const downloadSpy = vi.fn();
                const uploadSpy = vi.fn(
                    async (
                        path: string,
                        content: ArrayBuffer,
                        mtime: number,
                        _signal?: AbortSignal,
                        _expectedEtag?: string
                    ): Promise<RemoteItem> =>
                        makeRemote(path, mtime, content.byteLength, "etag-up")
                );
                const ctx: ConflictContext = createConflictContext({
                    adapter: {
                        readBinary: readSpy,
                        stat: async (): Promise<Stat | null> => ({
                            ctime: T1,
                            mtime: T1,
                            size: twoMb,
                            type: "file"
                        })
                    },
                    client: {
                        downloadFileChunked: downloadSpy,
                        downloadFileWithMetadata: downloadSpy,
                        statRemote: async (): Promise<RemoteItem | null> =>
                            remoteItem,
                        uploadFile: uploadSpy
                    },
                    resolveConflictInteractive: async (
                        modal: ConflictModalContext
                    ): Promise<ConflictResolutionDecision> => {
                        expect(modal.localContent).toBeUndefined();
                        expect(modal.remoteContent).toBeUndefined();
                        return { choice: "keep_local" };
                    },
                    settings: { conflictStrategy: "interactive" }
                });

                const outcome = await executeConflict(
                    ctx,
                    {
                        depth: 1,
                        isDirectory: false,
                        path: "BigLocal.bin",
                        type: "conflict"
                    },
                    new Map<string, LocalItem>([
                        ["BigLocal.bin", makeLocal("BigLocal.bin", T1, twoMb)]
                    ]),
                    new Map<string, RemoteItem>([["BigLocal.bin", remoteItem]]),
                    new Set<string>(["BigLocal.bin"]),
                    T2
                );
                expect(outcome).toEqual({
                    bytesDownloaded: 0,
                    bytesUploaded: twoMb,
                    resolution: "interactive_local",
                    size: twoMb
                });
                expect(downloadSpy).not.toHaveBeenCalled();
                expect(readSpy).toHaveBeenCalledTimes(1);
                expect(uploadSpy).toHaveBeenCalledTimes(1);
                expect(uploadSpy.mock.calls[0]?.[4]).toBe("etag-big");
                expect(
                    ctx.stateStore.getRecord("BigLocal.bin")?.remoteFileId
                ).toBe("fid-big-local");
            }

            // 3. keep_remote: ZERO local readBinary, downloads remote and writes locally
            {
                const readSpy = vi.fn();
                const writeSpy = vi.fn(async (): Promise<void> => undefined);
                const downloadSpy = vi.fn(
                    async (): Promise<DownloadedFile> => ({
                        content: createFakeBuffer(threeMb),
                        etag: "etag-big-rem",
                        mtime: T2
                    })
                );
                const ctx: ConflictContext = createConflictContext({
                    adapter: {
                        readBinary: readSpy,
                        stat: async (): Promise<Stat | null> => ({
                            ctime: T1,
                            mtime: T1,
                            size: twoMb,
                            type: "file"
                        }),
                        writeBinary: writeSpy
                    },
                    client: {
                        downloadFileWithMetadata: downloadSpy
                    },
                    resolveConflictInteractive: async (
                        modal: ConflictModalContext
                    ): Promise<ConflictResolutionDecision> => {
                        expect(modal.localContent).toBeUndefined();
                        expect(modal.remoteContent).toBeUndefined();
                        return { choice: "keep_remote" };
                    },
                    settings: { conflictStrategy: "interactive" }
                });

                const outcome = await executeConflict(
                    ctx,
                    {
                        depth: 1,
                        isDirectory: false,
                        path: "BigRemote.bin",
                        type: "conflict"
                    },
                    new Map<string, LocalItem>([
                        ["BigRemote.bin", makeLocal("BigRemote.bin", T1, twoMb)]
                    ]),
                    new Map<string, RemoteItem>([
                        [
                            "BigRemote.bin",
                            makeRemote("BigRemote.bin", T2, threeMb, "etag-big-rem")
                        ]
                    ]),
                    new Set<string>(["BigRemote.bin"]),
                    T2
                );
                expect(outcome).toEqual({
                    bytesDownloaded: threeMb,
                    bytesUploaded: 0,
                    resolution: "interactive_remote",
                    size: threeMb
                });
                expect(readSpy).not.toHaveBeenCalled();
                expect(downloadSpy).toHaveBeenCalledTimes(1);
                expect(writeSpy).toHaveBeenCalledTimes(1);
            }

            // 4. keep_local remote TOCTOU aborts BEFORE readBinary and uploadFile
            {
                let currentRemote: RemoteItem = makeRemote(
                    "BigRace.bin",
                    T1,
                    threeMb,
                    "etag-old"
                );
                const readSpy = vi.fn();
                const uploadSpy = vi.fn();
                const ctx: ConflictContext = createConflictContext({
                    adapter: {
                        readBinary: readSpy,
                        stat: async (): Promise<Stat | null> => ({
                            ctime: T1,
                            mtime: T1,
                            size: twoMb,
                            type: "file"
                        })
                    },
                    client: {
                        statRemote: async (): Promise<RemoteItem | null> =>
                            currentRemote,
                        uploadFile: uploadSpy
                    },
                    resolveConflictInteractive:
                        async (): Promise<ConflictResolutionDecision> => {
                            currentRemote = makeRemote(
                                "BigRace.bin",
                                T2,
                                threeMb,
                                "etag-new"
                            );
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
                            path: "BigRace.bin",
                            type: "conflict"
                        },
                        new Map<string, LocalItem>([
                            ["BigRace.bin", makeLocal("BigRace.bin", T1, twoMb)]
                        ]),
                        new Map<string, RemoteItem>([
                            [
                                "BigRace.bin",
                                makeRemote("BigRace.bin", T1, threeMb, "etag-old")
                            ]
                        ]),
                        new Set<string>(["BigRace.bin"]),
                        T2
                    )
                ).rejects.toThrow(
                    "Interactive conflict resolution aborted because remote file changed: BigRace.bin"
                );
                expect(readSpy).not.toHaveBeenCalled();
                expect(uploadSpy).not.toHaveBeenCalled();
            }

            // 5. merge in lazy mode rejects missing mergedContent and supports valid mergedContent with If-Match and zero remote download
            {
                const invalidCtx: ConflictContext = createConflictContext({
                    adapter: {
                        stat: async (): Promise<Stat | null> => ({
                            ctime: T1,
                            mtime: T1,
                            size: twoMb,
                            type: "file"
                        })
                    },
                    client: {},
                    resolveConflictInteractive:
                        async (): Promise<ConflictResolutionDecision> => ({
                            choice: "merge"
                        }),
                    settings: { conflictStrategy: "interactive" }
                });
                await expect(
                    executeConflict(
                        invalidCtx,
                        {
                            depth: 1,
                            isDirectory: false,
                            path: "BigMerge.bin",
                            type: "conflict"
                        },
                        new Map<string, LocalItem>([
                            ["BigMerge.bin", makeLocal("BigMerge.bin", T1, twoMb)]
                        ]),
                        new Map<string, RemoteItem>([
                            [
                                "BigMerge.bin",
                                makeRemote("BigMerge.bin", T2, threeMb, "e-m")
                            ]
                        ]),
                        new Set<string>(["BigMerge.bin"]),
                        T2
                    )
                ).rejects.toThrow(/missing valid ArrayBuffer/i);

                const mergedBytes: ArrayBuffer = createBytes("custom-merged");
                const downloadSpy = vi.fn();
                const readSpy = vi.fn();
                const writeSpy = vi.fn(async (): Promise<void> => undefined);
                const mergeUploadSpy = vi.fn(
                    async (
                        path: string,
                        content: ArrayBuffer,
                        mtime: number,
                        _signal?: AbortSignal,
                        _expectedEtag?: string
                    ): Promise<RemoteItem> =>
                        makeRemote(path, mtime, content.byteLength, "e-merged")
                );
                const remoteItem: RemoteItem = makeRemote(
                    "BigMerge.bin",
                    T2,
                    threeMb,
                    "etag-m"
                );
                const validCtx: ConflictContext = createConflictContext({
                    adapter: {
                        readBinary: readSpy,
                        stat: async (): Promise<Stat | null> => ({
                            ctime: T1,
                            mtime: T1,
                            size: twoMb,
                            type: "file"
                        }),
                        writeBinary: writeSpy
                    },
                    client: {
                        downloadFileWithMetadata: downloadSpy,
                        statRemote: async (): Promise<RemoteItem | null> =>
                            remoteItem,
                        uploadFile: mergeUploadSpy
                    },
                    resolveConflictInteractive:
                        async (): Promise<ConflictResolutionDecision> => ({
                            choice: "merge",
                            mergedContent: mergedBytes
                        }),
                    settings: { conflictStrategy: "interactive" }
                });

                const outcome = await executeConflict(
                    validCtx,
                    {
                        depth: 1,
                        isDirectory: false,
                        path: "BigMerge.bin",
                        type: "conflict"
                    },
                    new Map<string, LocalItem>([
                        ["BigMerge.bin", makeLocal("BigMerge.bin", T1, twoMb)]
                    ]),
                    new Map<string, RemoteItem>([["BigMerge.bin", remoteItem]]),
                    new Set<string>(["BigMerge.bin"]),
                    T2
                );
                expect(outcome).toEqual({
                    bytesDownloaded: 0,
                    bytesUploaded: mergedBytes.byteLength,
                    resolution: "interactive_merged",
                    size: mergedBytes.byteLength
                });
                expect(downloadSpy).not.toHaveBeenCalled();
                expect(readSpy).not.toHaveBeenCalled();
                expect(writeSpy).toHaveBeenCalledTimes(1);
                expect(mergeUploadSpy.mock.calls[0]?.[4]).toBe("etag-m");
            }

            // 6. lazy interactive keep_both on >5 MiB differing-size conflict runs sequential keep_both
            {
                const sixMb: number = PARALLEL_DOWNLOAD_THRESHOLD_BYTES + 1024 * 1024;
                const eightMb: number = sixMb + 2 * 1024 * 1024;
                const order: string[] = [];
                const ctx: ConflictContext = createConflictContext({
                    adapter: {
                        exists: async (path: string): Promise<boolean> =>
                            path === "BigInteractiveBoth.bin",
                        readBinary: async (path: string): Promise<ArrayBuffer> => {
                            order.push(`read:${path}`);
                            return createFakeBuffer(sixMb);
                        },
                        stat: async (path: string): Promise<Stat | null> =>
                            path === "BigInteractiveBoth.bin"
                                ? {
                                      ctime: T1,
                                      mtime: T1,
                                      size: sixMb,
                                      type: "file"
                                  }
                                : null,
                        writeBinary: async (path: string): Promise<void> => {
                            order.push(`write:${path}`);
                        }
                    },
                    client: {
                        downloadFileChunked: async (
                            path: string
                        ): Promise<ArrayBuffer> => {
                            order.push(`download:${path}`);
                            return createFakeBuffer(eightMb);
                        },
                        getCapabilities: (): Readonly<WebDavTargetCapabilities> =>
                            NEXTCLOUD_TARGET.capabilities,
                        uploadFile: async (
                            path: string,
                            content: ArrayBuffer,
                            mtime: number
                        ): Promise<RemoteItem> => {
                            order.push(`upload:${path}`);
                            return makeRemote(
                                path,
                                mtime,
                                content.byteLength,
                                "e-copy"
                            );
                        }
                    },
                    resolveConflictInteractive: async (
                        modal: ConflictModalContext
                    ): Promise<ConflictResolutionDecision> => {
                        order.push("modal");
                        expect(modal.localContent).toBeUndefined();
                        expect(modal.remoteContent).toBeUndefined();
                        return { choice: "keep_both" };
                    },
                    settings: { conflictStrategy: "interactive" }
                });

                const outcome = await executeConflict(
                    ctx,
                    {
                        depth: 1,
                        isDirectory: false,
                        path: "BigInteractiveBoth.bin",
                        type: "conflict"
                    },
                    new Map<string, LocalItem>([
                        [
                            "BigInteractiveBoth.bin",
                            makeLocal("BigInteractiveBoth.bin", T1, sixMb)
                        ]
                    ]),
                    new Map<string, RemoteItem>([
                        [
                            "BigInteractiveBoth.bin",
                            makeRemote(
                                "BigInteractiveBoth.bin",
                                T2,
                                eightMb,
                                "e-rem"
                            )
                        ]
                    ]),
                    new Set<string>(["BigInteractiveBoth.bin"]),
                    T2
                );
                expect(outcome?.resolution).toBe("keep_both");
                expect(order).toEqual([
                    "modal",
                    "read:BigInteractiveBoth.bin",
                    "write:BigInteractiveBoth.conflict-20261014-190500.bin",
                    "upload:BigInteractiveBoth.conflict-20261014-190500.bin",
                    "download:BigInteractiveBoth.bin",
                    "write:BigInteractiveBoth.bin"
                ]);
            }
        });

        it("runs sequential keep_both for large differing-size or >50 MiB conflicts while preserving <=50 MiB equal-size byte-equality optimization (PERF-02)", async () => {
            const sixMb: number = PARALLEL_DOWNLOAD_THRESHOLD_BYTES + 1024 * 1024;
            const eightMb: number = sixMb + 2 * 1024 * 1024;

            // 1. Large differing-size keep_both: reads & uploads local conflict copy BEFORE downloading remote
            {
                const order: string[] = [];
                const ctx: ConflictContext = createConflictContext({
                    adapter: {
                        exists: async (path: string): Promise<boolean> =>
                            path === "DiffLarge.bin",
                        readBinary: async (path: string): Promise<ArrayBuffer> => {
                            order.push(`read:${path}`);
                            return createFakeBuffer(sixMb);
                        },
                        stat: async (path: string): Promise<Stat | null> =>
                            path === "DiffLarge.bin"
                                ? {
                                      ctime: T1,
                                      mtime: T1,
                                      size: sixMb,
                                      type: "file"
                                  }
                                : null,
                        writeBinary: async (path: string): Promise<void> => {
                            order.push(`write:${path}`);
                        }
                    },
                    client: {
                        downloadFileChunked: async (
                            path: string
                        ): Promise<ArrayBuffer> => {
                            order.push(`download:${path}`);
                            return createFakeBuffer(eightMb);
                        },
                        getCapabilities: (): Readonly<WebDavTargetCapabilities> =>
                            NEXTCLOUD_TARGET.capabilities,
                        uploadFile: async (
                            path: string,
                            content: ArrayBuffer,
                            mtime: number
                        ): Promise<RemoteItem> => {
                            order.push(`upload:${path}`);
                            return makeRemote(
                                path,
                                mtime,
                                content.byteLength,
                                "etag-copy"
                            );
                        }
                    },
                    settings: { conflictStrategy: "keep_both" }
                });

                const outcome = await executeConflict(
                    ctx,
                    {
                        depth: 1,
                        isDirectory: false,
                        path: "DiffLarge.bin",
                        type: "conflict"
                    },
                    new Map<string, LocalItem>([
                        ["DiffLarge.bin", makeLocal("DiffLarge.bin", T1, sixMb)]
                    ]),
                    new Map<string, RemoteItem>([
                        [
                            "DiffLarge.bin",
                            makeRemote("DiffLarge.bin", T2, eightMb, "etag-rem")
                        ]
                    ]),
                    new Set<string>(["DiffLarge.bin"]),
                    T2
                );
                expect(outcome).toEqual({
                    bytesDownloaded: eightMb,
                    bytesUploaded: sixMb,
                    conflictCopyPath: "DiffLarge.conflict-20261014-190500.bin",
                    resolution: "keep_both",
                    size: sixMb
                });
                expect(order).toEqual([
                    "read:DiffLarge.bin",
                    "write:DiffLarge.conflict-20261014-190500.bin",
                    "upload:DiffLarge.conflict-20261014-190500.bin",
                    "download:DiffLarge.bin",
                    "write:DiffLarge.bin"
                ]);
            }

            // 2. Huge (> 50 MiB) equal-size keep_both also runs sequentially to avoid dual-buffer OOM
            {
                const sixtyMb: number = util.MAX_FILE_SIZE_BYTES + 10 * 1024 * 1024;
                const order: string[] = [];
                const ctx: ConflictContext = createConflictContext({
                    adapter: {
                        exists: async (path: string): Promise<boolean> =>
                            path === "HugeEqual.bin",
                        readBinary: async (path: string): Promise<ArrayBuffer> => {
                            order.push(`read:${path}`);
                            return createFakeBuffer(sixtyMb);
                        },
                        stat: async (path: string): Promise<Stat | null> =>
                            path === "HugeEqual.bin"
                                ? {
                                      ctime: T1,
                                      mtime: T1,
                                      size: sixtyMb,
                                      type: "file"
                                  }
                                : null,
                        writeBinary: async (path: string): Promise<void> => {
                            order.push(`write:${path}`);
                        }
                    },
                    client: {
                        downloadFileChunked: async (
                            path: string
                        ): Promise<ArrayBuffer> => {
                            order.push(`download:${path}`);
                            return createFakeBuffer(sixtyMb);
                        },
                        getCapabilities: (): Readonly<WebDavTargetCapabilities> =>
                            NEXTCLOUD_TARGET.capabilities,
                        uploadFile: async (
                            path: string,
                            content: ArrayBuffer,
                            mtime: number
                        ): Promise<RemoteItem> => {
                            order.push(`upload:${path}`);
                            return makeRemote(
                                path,
                                mtime,
                                content.byteLength,
                                "etag-copy"
                            );
                        }
                    },
                    settings: { conflictStrategy: "keep_both" }
                });

                const outcome = await executeConflict(
                    ctx,
                    {
                        depth: 1,
                        isDirectory: false,
                        path: "HugeEqual.bin",
                        type: "conflict"
                    },
                    new Map<string, LocalItem>([
                        ["HugeEqual.bin", makeLocal("HugeEqual.bin", T1, sixtyMb)]
                    ]),
                    new Map<string, RemoteItem>([
                        [
                            "HugeEqual.bin",
                            makeRemote("HugeEqual.bin", T2, sixtyMb, "etag-rem")
                        ]
                    ]),
                    new Set<string>(["HugeEqual.bin"]),
                    T2
                );
                expect(outcome?.resolution).toBe("keep_both");
                expect(order).toEqual([
                    "read:HugeEqual.bin",
                    "write:HugeEqual.conflict-20261014-190500.bin",
                    "upload:HugeEqual.conflict-20261014-190500.bin",
                    "download:HugeEqual.bin",
                    "write:HugeEqual.bin"
                ]);
            }

            // 3. Equal-size <= 50 MiB still runs byte-equality check and returns identical without conflict copy
            {
                const sameBuf: ArrayBuffer = createBytes("same-content-bytes");
                const uploadSpy = vi.fn();
                const writeSpy = vi.fn();
                const ctx: ConflictContext = createConflictContext({
                    adapter: {
                        readBinary: async (): Promise<ArrayBuffer> => sameBuf,
                        stat: async (): Promise<Stat | null> => ({
                            ctime: T1,
                            mtime: T1,
                            size: sixMb,
                            type: "file"
                        }),
                        writeBinary: writeSpy
                    },
                    client: {
                        downloadFileChunked: async (): Promise<ArrayBuffer> =>
                            sameBuf,
                        getCapabilities: (): Readonly<WebDavTargetCapabilities> =>
                            NEXTCLOUD_TARGET.capabilities,
                        uploadFile: uploadSpy
                    },
                    settings: { conflictStrategy: "keep_both" }
                });

                const outcome = await executeConflict(
                    ctx,
                    {
                        depth: 1,
                        isDirectory: false,
                        path: "SameLarge.bin",
                        type: "conflict"
                    },
                    new Map<string, LocalItem>([
                        ["SameLarge.bin", makeLocal("SameLarge.bin", T1, sixMb)]
                    ]),
                    new Map<string, RemoteItem>([
                        [
                            "SameLarge.bin",
                            makeRemote("SameLarge.bin", T2, sixMb, "etag-same")
                        ]
                    ]),
                    new Set<string>(["SameLarge.bin"]),
                    T2
                );
                expect(outcome?.resolution).toBe("identical");
                expect(uploadSpy).not.toHaveBeenCalled();
                expect(writeSpy).not.toHaveBeenCalled();
            }
        });
    });
});
