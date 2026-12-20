import type { DataAdapter, Stat } from "obsidian";
import { describe, expect, it, vi } from "vitest";
import { log } from "../src/log";
import {
    addSafeNonNegativeInt,
    ensureStoreParentDirectory,
    MAX_SAFE_TIMESTAMP_MS,
    ParentDirEnsurer,
    readBoundedJsonStoreFile,
    readVersionedJsonStoreRecord,
    resolvePluginStoreFilePath,
    sanitizePositiveTimestamp,
    stripNullPadding,
    writeJsonStoreFile
} from "../src/sync/storage";
import { util } from "../src/utilities";

describe("sync/storage persistence helpers", () => {
    it("creates missing parent directory levels in order via ensureStoreParentDirectory()", async () => {
        const existingDirs: Set<string> = new Set<string>([".obsidian"]);
        const createdDirs: string[] = [];
        const adapter: DataAdapter = {
            exists: vi.fn(async (targetPath: string): Promise<boolean> =>
                existingDirs.has(targetPath)
            ),
            mkdir: vi.fn(async (targetPath: string): Promise<void> => {
                existingDirs.add(targetPath);
                createdDirs.push(targetPath);
            })
        } as unknown as DataAdapter;

        await ensureStoreParentDirectory(
            adapter,
            ".obsidian/plugins/vaultdav/sync-state.json"
        );

        expect(createdDirs).toEqual([
            ".obsidian/plugins",
            ".obsidian/plugins/vaultdav"
        ]);
    });

    it("resolves valid config-scoped and fallback dot-folder store paths while rejecting traversal or excluded roots", () => {
        expect(
            resolvePluginStoreFilePath(
                ".obsidian-mobile/plugins/vaultdav/sync-state.json",
                ".obsidian-mobile",
                util.SYNC_STATE_RELATIVE_PATH,
                util.getSyncStateFilePath,
                "sync state"
            )
        ).toBe(".obsidian-mobile/plugins/vaultdav/sync-state.json");

        expect(
            resolvePluginStoreFilePath(
                ".custom-config/plugins/vaultdav/sync-history.json",
                "",
                util.SYNC_HISTORY_RELATIVE_PATH,
                util.getSyncHistoryFilePath,
                "sync history"
            )
        ).toBe(".custom-config/plugins/vaultdav/sync-history.json");

        const invalidCases: Array<{
            configDir: string;
            filePath: string;
            label: string;
        }> = [
            {
                configDir: ".obsidian",
                filePath: "",
                label: "empty path"
            },
            {
                configDir: ".obsidian",
                filePath: "../outside/plugins/vaultdav/sync-state.json",
                label: "parent traversal"
            },
            {
                configDir: ".obsidian",
                filePath: "Notes/sync-state.json",
                label: "path outside configDir"
            },
            {
                configDir: ".git",
                filePath: ".git/plugins/vaultdav/sync-state.json",
                label: "forbidden .git configDir"
            },
            {
                configDir: "node_modules",
                filePath: "node_modules/plugins/vaultdav/sync-state.json",
                label: "forbidden node_modules configDir"
            },
            {
                configDir: "",
                filePath: ".trash/plugins/vaultdav/sync-state.json",
                label: "forbidden .trash fallback prefix"
            },
            {
                configDir: "",
                filePath: "visible/plugins/vaultdav/sync-state.json",
                label: "non-dot fallback prefix"
            },
            {
                configDir: "",
                filePath: ".nested/dir/plugins/vaultdav/sync-state.json",
                label: "nested fallback prefix"
            }
        ];

        for (const testCase of invalidCases) {
            expect(
                (): string =>
                    resolvePluginStoreFilePath(
                        testCase.filePath,
                        testCase.configDir,
                        util.SYNC_STATE_RELATIVE_PATH,
                        util.getSyncStateFilePath,
                        "sync state"
                    ),
                `expected rejection for ${testCase.label}`
            ).toThrow("Invalid sync state file path");
        }
    });

    it("clamps positive timestamps and rejects invalid numeric bounds in sanitizePositiveTimestamp()", () => {
        expect(sanitizePositiveTimestamp(1_700_000_000_123.9)).toBe(
            1_700_000_000_123
        );
        expect(sanitizePositiveTimestamp(MAX_SAFE_TIMESTAMP_MS)).toBe(
            MAX_SAFE_TIMESTAMP_MS
        );
        expect(sanitizePositiveTimestamp(MAX_SAFE_TIMESTAMP_MS + 1)).toBe(0);
        expect(sanitizePositiveTimestamp(0)).toBe(0);
        expect(sanitizePositiveTimestamp(-500)).toBe(0);
        expect(sanitizePositiveTimestamp(Number.NaN)).toBe(0);
        expect(sanitizePositiveTimestamp(Number.POSITIVE_INFINITY)).toBe(0);
        expect(sanitizePositiveTimestamp(Number.NEGATIVE_INFINITY)).toBe(0);
        expect(sanitizePositiveTimestamp("1700000000000")).toBe(0);
        expect(sanitizePositiveTimestamp(null)).toBe(0);
        expect(sanitizePositiveTimestamp(undefined)).toBe(0);
    });

    it("strips leading and trailing null-byte padding in linear time while preserving interior content", () => {
        expect(stripNullPadding('{"version":1}')).toBe('{"version":1}');
        expect(stripNullPadding('\0\0\0{"version":1}\0\0')).toBe(
            '{"version":1}'
        );
        expect(stripNullPadding("\0\0\0\0")).toBe("");
        expect(stripNullPadding("")).toBe("");
        expect(stripNullPadding('\0{"a":"\0"}\0')).toBe('{"a":"\0"}');
    });

    it("adds non-negative safe integers with saturation in addSafeNonNegativeInt()", () => {
        expect(addSafeNonNegativeInt(10, 25)).toBe(35);
        expect(addSafeNonNegativeInt(10.9, 2.7)).toBe(12);
        expect(addSafeNonNegativeInt(-5, 7)).toBe(7);
        expect(addSafeNonNegativeInt(Number.NaN, 3)).toBe(3);
        expect(addSafeNonNegativeInt(Number.POSITIVE_INFINITY, 3)).toBe(3);
        expect(addSafeNonNegativeInt(Number.MAX_SAFE_INTEGER, 1)).toBe(
            Number.MAX_SAFE_INTEGER
        );
        expect(addSafeNonNegativeInt(Number.MAX_SAFE_INTEGER - 2, 10)).toBe(
            Number.MAX_SAFE_INTEGER
        );
    });

    it("ensures parent directory, writes compact JSON, and resets ParentDirEnsurer on failure in writeJsonStoreFile()", async () => {
        const createdDirs: string[] = [];
        const written: Map<string, string> = new Map<string, string>();
        let failNextWrite: boolean = false;
        const adapter: DataAdapter = {
            exists: vi.fn(async (targetPath: string): Promise<boolean> =>
                createdDirs.includes(targetPath)
            ),
            mkdir: vi.fn(async (targetPath: string): Promise<void> => {
                createdDirs.push(targetPath);
            }),
            write: vi.fn(async (targetPath: string, data: string): Promise<void> => {
                if (failNextWrite) {
                    failNextWrite = false;
                    throw new Error("EIO: disk full");
                }
                written.set(targetPath, data);
            })
        } as unknown as DataAdapter;
        const filePath: string = ".obsidian/plugins/vaultdav/sync-state.json";
        const ensurer: ParentDirEnsurer = new ParentDirEnsurer(adapter, filePath);

        await writeJsonStoreFile(adapter, ensurer, filePath, { a: 1, version: 1 });
        expect(written.get(filePath)).toBe('{"a":1,"version":1}');
        expect(createdDirs).toHaveLength(3);

        failNextWrite = true;
        await expect(
            writeJsonStoreFile(adapter, ensurer, filePath, { a: 2, version: 1 })
        ).rejects.toThrow("EIO: disk full");

        createdDirs.length = 0;
        await writeJsonStoreFile(adapter, ensurer, filePath, { a: 3, version: 1 });
        expect(createdDirs).toHaveLength(3);
        expect(written.get(filePath)).toBe('{"a":3,"version":1}');
    });

    it("invalidates in-flight ParentDirEnsurer.ensure() calls when reset() occurs mid-flight", async () => {
        const gates: Array<() => void> = [];
        let mkdirCalls: number = 0;
        const adapter: DataAdapter = {
            exists: vi.fn(async (): Promise<boolean> => false),
            mkdir: vi.fn(async (): Promise<void> => {
                mkdirCalls += 1;
                await new Promise<void>((resolve) => {
                    gates.push(resolve);
                });
            })
        } as unknown as DataAdapter;
        const ensurer: ParentDirEnsurer = new ParentDirEnsurer(
            adapter,
            ".obsidian/sync-state.json"
        );

        const firstEnsure: Promise<void> = ensurer.ensure();
        await Promise.resolve();
        await Promise.resolve();
        expect(mkdirCalls).toBe(1);

        // Reset while first ensure() is still in-flight
        ensurer.reset();
        const secondEnsure: Promise<void> = ensurer.ensure();
        await Promise.resolve();
        await Promise.resolve();
        expect(mkdirCalls).toBe(2);

        // First ensure resolves AFTER reset: must NOT mark ensured or clobber secondEnsure
        gates[0]?.();
        await firstEnsure;

        // A third ensure while secondEnsure is in-flight joins secondEnsure instead of spawning a 3rd mkdir
        const thirdEnsure: Promise<void> = ensurer.ensure();
        await Promise.resolve();
        expect(mkdirCalls).toBe(2);

        gates[1]?.();
        await Promise.all([secondEnsure, thirdEnsure]);

        // Subsequent ensure uses cached ensured=true
        await ensurer.ensure();
        expect(mkdirCalls).toBe(2);

        // Also test reset() with no overlapping second ensure: completion must NOT cache ensured=true
        ensurer.reset();
        const fourthEnsure: Promise<void> = ensurer.ensure();
        await Promise.resolve();
        await Promise.resolve();
        expect(mkdirCalls).toBe(3);
        ensurer.reset();
        gates[2]?.();
        await fourthEnsure;

        const fifthEnsure: Promise<void> = ensurer.ensure();
        await Promise.resolve();
        await Promise.resolve();
        expect(mkdirCalls).toBe(4);
        gates[3]?.();
        await fifthEnsure;
    });

    it("throws in ensureStoreParentDirectory() when an existing parent segment is a file", async () => {
        const adapter: DataAdapter = {
            exists: vi.fn(async (targetPath: string): Promise<boolean> =>
                targetPath === ".obsidian" || targetPath === ".obsidian/plugins"
            ),
            mkdir: vi.fn(async (): Promise<void> => undefined),
            stat: vi.fn(
                async (targetPath: string): Promise<Stat | null> =>
                    targetPath === ".obsidian/plugins"
                        ? { ctime: 0, mtime: 0, size: 12, type: "file" }
                        : { ctime: 0, mtime: 0, size: 0, type: "folder" }
            )
        } as unknown as DataAdapter;

        await expect(
            ensureStoreParentDirectory(
                adapter,
                ".obsidian/plugins/vaultdav/sync-state.json"
            )
        ).rejects.toThrow(/file/i);
    });

    it("handles TOCTOU deletions between exists(), stat(), and read() while preserving real I/O errors and UTF-8 bounds", async () => {
        const errorSpy = vi
            .spyOn(log, "error")
            .mockImplementation((): void => undefined);
        const warnSpy = vi
            .spyOn(log, "warn")
            .mockImplementation((): void => undefined);
        try {
            // 1. Deleted between exists() and stat() returning null -> returns null without reading
            let existsCalls1: number = 0;
            const readSpy1 = vi.fn(async (): Promise<string> => "{}");
            const vanishedBeforeStat: DataAdapter = {
                exists: vi.fn(async (): Promise<boolean> => {
                    existsCalls1 += 1;
                    return existsCalls1 === 1;
                }),
                read: readSpy1,
                stat: vi.fn(async (): Promise<Stat | null> => null)
            } as unknown as DataAdapter;
            expect(
                await readBoundedJsonStoreFile(
                    vanishedBeforeStat,
                    ".obsidian/plugins/vaultdav/sync-state.json",
                    1024,
                    "sync state"
                )
            ).toBeNull();
            expect(readSpy1).not.toHaveBeenCalled();

            // 2. Mock adapter where stat() returns null while exists() remains true -> reads normally
            const mockNullStat: DataAdapter = {
                exists: vi.fn(async (): Promise<boolean> => true),
                read: vi.fn(async (): Promise<string> => '{"version":1}'),
                stat: vi.fn(async (): Promise<Stat | null> => null)
            } as unknown as DataAdapter;
            expect(
                await readBoundedJsonStoreFile(
                    mockNullStat,
                    ".obsidian/plugins/vaultdav/sync-state.json",
                    1024,
                    "sync state"
                )
            ).toBe('{"version":1}');

            // 3. Deleted between exists() and read() throwing ENOENT -> returns null
            let existsCalls3: number = 0;
            const vanishedBeforeRead: DataAdapter = {
                exists: vi.fn(async (): Promise<boolean> => {
                    existsCalls3 += 1;
                    return existsCalls3 === 1;
                }),
                read: vi.fn(async (): Promise<string> => {
                    throw new Error("ENOENT: vanished");
                })
            } as unknown as DataAdapter;
            expect(
                await readBoundedJsonStoreFile(
                    vanishedBeforeRead,
                    ".obsidian/plugins/vaultdav/sync-state.json",
                    1024,
                    "sync state"
                )
            ).toBeNull();

            // 4. Real I/O error while file still exists -> rethrows error
            const realIoError: DataAdapter = {
                exists: vi.fn(async (): Promise<boolean> => true),
                read: vi.fn(async (): Promise<string> => {
                    throw new Error("EIO: disk failure");
                })
            } as unknown as DataAdapter;
            await expect(
                readBoundedJsonStoreFile(
                    realIoError,
                    ".obsidian/plugins/vaultdav/sync-state.json",
                    1024,
                    "sync state"
                )
            ).rejects.toThrow("EIO: disk failure");

            // 5. Multibyte UTF-8 bound check: length <= maxBytes but UTF-8 bytes > maxBytes -> returns null
            const multibyteAdapter: DataAdapter = {
                exists: vi.fn(async (): Promise<boolean> => true),
                read: vi.fn(async (): Promise<string> => "€".repeat(5))
            } as unknown as DataAdapter;
            expect(
                await readBoundedJsonStoreFile(
                    multibyteAdapter,
                    ".obsidian/plugins/vaultdav/sync-state.json",
                    14,
                    "sync state"
                )
            ).toBeNull();
            expect(
                await readBoundedJsonStoreFile(
                    multibyteAdapter,
                    ".obsidian/plugins/vaultdav/sync-state.json",
                    15,
                    "sync state"
                )
            ).toBe("€".repeat(5));
        } finally {
            errorSpy.mockRestore();
            warnSpy.mockRestore();
        }
    });

    it("handles TOCTOU missing parent folders and non-folder stat types in ensureStoreParentDirectory()", async () => {
        // 1. Folder vanishes between exists()=true and stat()=null -> falls through to mkdir()
        const existingDirs: Set<string> = new Set<string>([".obsidian"]);
        const createdDirs: string[] = [];
        let vanishedOnce: boolean = false;
        const toctouAdapter: DataAdapter = {
            exists: vi.fn(async (targetPath: string): Promise<boolean> => {
                if (targetPath === ".obsidian/plugins" && !vanishedOnce) {
                    vanishedOnce = true;
                    return true;
                }
                return existingDirs.has(targetPath);
            }),
            mkdir: vi.fn(async (targetPath: string): Promise<void> => {
                existingDirs.add(targetPath);
                createdDirs.push(targetPath);
            }),
            stat: vi.fn(async (targetPath: string): Promise<Stat | null> => {
                if (existingDirs.has(targetPath)) {
                    return { ctime: 0, mtime: 0, size: 0, type: "folder" };
                }
                return null;
            })
        } as unknown as DataAdapter;

        await ensureStoreParentDirectory(
            toctouAdapter,
            ".obsidian/plugins/vaultdav/sync-state.json"
        );
        expect(createdDirs).toEqual([
            ".obsidian/plugins",
            ".obsidian/plugins/vaultdav"
        ]);

        // 2. Catch path after mkdir() error: exists()=true then vanishes before stat()=null -> rethrows err and does NOT cache ensured
        let catchExistsCalls: number = 0;
        const catchAdapter: DataAdapter = {
            exists: vi.fn(async (targetPath: string): Promise<boolean> => {
                if (targetPath === ".obsidian") {
                    catchExistsCalls += 1;
                    // 1st call: initial check -> false; 2nd call: catch check -> true; 3rd call: isFileMissing -> false
                    return catchExistsCalls === 2;
                }
                return false;
            }),
            mkdir: vi.fn(async (): Promise<void> => {
                throw new Error("EACCES: mkdir race");
            }),
            stat: vi.fn(async (): Promise<Stat | null> => null)
        } as unknown as DataAdapter;
        const ensurer: ParentDirEnsurer = new ParentDirEnsurer(
            catchAdapter,
            ".obsidian/sync-state.json"
        );
        await expect(ensurer.ensure()).rejects.toThrow("EACCES: mkdir race");
        // Verify ensured was NOT cached as true
        catchExistsCalls = 0;
        await expect(ensurer.ensure()).rejects.toThrow("EACCES: mkdir race");

        // 3. Rejects non-folder stat types other than "file" (for example "symlink")
        const symlinkAdapter: DataAdapter = {
            exists: vi.fn(async (): Promise<boolean> => true),
            mkdir: vi.fn(async (): Promise<void> => undefined),
            stat: vi.fn(
                async (targetPath: string): Promise<Stat | null> =>
                    targetPath === ".obsidian/plugins"
                        ? ({
                              ctime: 0,
                              mtime: 0,
                              size: 0,
                              type: "symlink"
                          } as unknown as Stat)
                        : { ctime: 0, mtime: 0, size: 0, type: "folder" }
            )
        } as unknown as DataAdapter;
        await expect(
            ensureStoreParentDirectory(
                symlinkAdapter,
                ".obsidian/plugins/vaultdav/sync-state.json"
            )
        ).rejects.toThrow(/symlink/i);
    });

    it("loads and validates versioned JSON store records via readVersionedJsonStoreRecord()", async () => {
        const warnSpy = vi
            .spyOn(log, "warn")
            .mockImplementation((): void => undefined);
        try {
            let content: string = JSON.stringify({ data: 42, version: 1 });
            const adapter: DataAdapter = {
                exists: vi.fn(async (): Promise<boolean> => true),
                read: vi.fn(async (): Promise<string> => content)
            } as unknown as DataAdapter;

            expect(
                await readVersionedJsonStoreRecord(
                    adapter,
                    ".obsidian/plugins/vaultdav/sync-state.json",
                    1024,
                    1,
                    "sync state"
                )
            ).toEqual({ data: 42, version: 1 });

            // Omitted version remains accepted
            content = JSON.stringify({ data: 7 });
            expect(
                await readVersionedJsonStoreRecord(
                    adapter,
                    ".obsidian/plugins/vaultdav/sync-state.json",
                    1024,
                    1,
                    "sync state"
                )
            ).toEqual({ data: 7 });

            // Corrupt JSON returns null and warns
            content = "{not-json";
            expect(
                await readVersionedJsonStoreRecord(
                    adapter,
                    ".obsidian/plugins/vaultdav/sync-state.json",
                    1024,
                    1,
                    "sync state"
                )
            ).toBeNull();
            expect(warnSpy).toHaveBeenCalled();

            // Non-plain-object JSON returns null
            content = "[1,2,3]";
            expect(
                await readVersionedJsonStoreRecord(
                    adapter,
                    ".obsidian/plugins/vaultdav/sync-state.json",
                    1024,
                    1,
                    "sync state"
                )
            ).toBeNull();

            // Unsupported schema version returns null and warns
            warnSpy.mockClear();
            content = JSON.stringify({ data: 1, version: 2 });
            expect(
                await readVersionedJsonStoreRecord(
                    adapter,
                    ".obsidian/plugins/vaultdav/sync-state.json",
                    1024,
                    1,
                    "sync state"
                )
            ).toBeNull();
            expect(warnSpy).toHaveBeenCalled();
        } finally {
            warnSpy.mockRestore();
        }
    });
});
