import type { DataAdapter } from "obsidian";
import { describe, expect, it, vi } from "vitest";
import {
    ensureStoreParentDirectory,
    MAX_SAFE_TIMESTAMP_MS,
    resolvePluginStoreFilePath,
    sanitizePositiveTimestamp,
    stripNullPadding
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
});
