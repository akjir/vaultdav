import { normalizePath } from "obsidian";
import { afterEach, describe, expect, it, vi } from "vitest";
import { log } from "../src/log";
import {
    type AutoSyncEligibility,
    type AutoSyncEligibilitySettings,
    type BatteryManagerLike,
    type CompiledIgnoreRule,
    type ConfigSyncOptions,
    isSyncCancelledError,
    type NavigatorEnvironmentLike,
    type SkippedPathWarningTracker,
    SyncCancelledError
} from "../src/types";
import { isInvalidPathSegment } from "../src/util/paths";
import {
    assertSafeRawServerPathname,
    buildIgnorePatternForPath,
    buildStandardWebDavBaseUrl,
    checkAutoSyncEligibility,
    checkAutoSyncEligibilitySync,
    compileIgnorePatterns,
    computeIgnoreRulesSignature,
    createPrefixWebDavScope,
    createSkippedPathWarningTracker,
    createWebDavScope,
    DEFAULT_CONFIG_SYNC_OPTIONS,
    formatSkippedPathForLog,
    hasEnabledConfigSync,
    inspectInvalidWebDavHref,
    isConfigDirProtectedRootPath,
    isExcludedNormalizedPath,
    isExcludedPath,
    isRawPathExcluded,
    LOW_BATTERY_THRESHOLD,
    MAX_BATTERY_PROBE_TIMEOUT_MS,
    MAX_FILE_SIZE_BYTES,
    MAX_IGNORE_COMPILE_WARNINGS,
    MAX_IGNORE_FILE_BYTES,
    MAX_IGNORE_PATTERN_LENGTH,
    MAX_IGNORE_PATTERNS,
    MAX_REMOTE_FILE_ID_LENGTH,
    MAX_SKIPPED_PATH_DISPLAY_LENGTH,
    MAX_SKIPPED_PATH_WARNINGS,
    MAX_WALK_DEPTH,
    type NextcloudWebDavScope,
    normalizeRemoteFileId,
    parseConflictCopyPath,
    PLUGIN_DATA_RELATIVE_PATH,
    type PrefixWebDavScope,
    sanitizeConfigSyncOptions,
    SYNC_STATE_RELATIVE_PATH,
    util,
    VAULTDAV_IGNORE_FILE_PATH
} from "../src/utilities";

describe("utilities and logging", () => {
    it("exports top-level file path helpers and size constants", () => {
        expect(MAX_FILE_SIZE_BYTES).toBe(50 * 1024 * 1024);
        expect(MAX_WALK_DEPTH).toBe(64);
        expect(PLUGIN_DATA_RELATIVE_PATH).toBe("plugins/vaultdav/data.json");
        expect(SYNC_STATE_RELATIVE_PATH).toBe("plugins/vaultdav/sync-state.json");
        expect(util.MAX_FILE_SIZE_BYTES).toBe(MAX_FILE_SIZE_BYTES);
        expect(util.MAX_WALK_DEPTH).toBe(MAX_WALK_DEPTH);
        expect(util.getPluginDataFilePath(".obsidian")).toBe(
            ".obsidian/plugins/vaultdav/data.json"
        );
        expect(util.getSyncStateFilePath(".obsidian")).toBe(
            ".obsidian/plugins/vaultdav/sync-state.json"
        );
        expect(util.getSyncStateFilePath("custom-config")).toBe(
            "custom-config/plugins/vaultdav/sync-state.json"
        );
        expect(() => util.getSyncStateFilePath("")).toThrow(/configDir/i);
        expect(() => util.getPluginDataFilePath("../escape")).toThrow(/configDir/i);
        expect(util.hasControlChars("normal text")).toBe(false);
        expect(util.hasControlChars("bad\x00text")).toBe(true);
        expect(util.hasControlChars("bad\ntext")).toBe(true);
        expect(util.hasControlChars("bad\x7ftext")).toBe(true);
    });

    it("encodes ASCII and UTF-8 credentials for HTTP Basic Auth", () => {
        expect(util.encodeBasicAuth("alice", "secret123")).toBe("Basic YWxpY2U6c2VjcmV0MTIz");
        expect(util.encodeBasicAuth("müller", "pässwörd-你好")).toBe(
            "Basic bcO8bGxlcjpww6Rzc3fDtnJkLeS9oOWlvQ=="
        );
    });

    it("normalizes vault paths and rejects traversal, control characters, drive prefixes, and prototype keys", () => {
        expect(util.normalizeVaultPath("/notes//daily/2026-10-14.md/")).toBe(
            "notes/daily/2026-10-14.md"
        );
        expect(util.normalizeVaultPath("/")).toBe("");
        expect(util.normalizeVaultPath("")).toBe("");
        expect(util.normalizeVaultPath(".")).toBe("");
        expect(util.normalizeVaultPath("..")).toBe("");
        expect(util.normalizeVaultPath("../secret.md")).toBe("");
        expect(util.normalizeVaultPath("a/../../b")).toBe("");
        expect(util.normalizeVaultPath("a/../b")).toBe("");
        expect(util.normalizeVaultPath("..\\secret.md")).toBe("");
        expect(util.normalizeVaultPath("note\0.md")).toBe("");
        expect(util.normalizeVaultPath("note\n.md")).toBe("");
        expect(util.normalizeVaultPath("C:/Windows/System32")).toBe("");
        expect(util.normalizeVaultPath("__proto__")).toBe("");
        expect(util.normalizeVaultPath("Notes/__proto__/file.md")).toBe("");
        expect(util.normalizeVaultPath("constructor")).toBe("");
        expect(util.normalizeVaultPath("prototype")).toBe("");

        expect(util.encodeWebDavPath("Notes/C# Programming & Q?.md")).toBe(
            "Notes/C%23%20Programming%20%26%20Q%3F.md"
        );
        expect(util.encodeWebDavPath("..")).toBe("");
        expect(util.encodeWebDavPath("../OtherFolder")).toBe("");
    });

    it("builds Nextcloud WebDAV base URLs, defaults bare hosts to HTTPS, allows HTTP and HTTPS only, and rejects invalid URLs, embedded credentials, and empty usernames", () => {
        expect(util.normalizeServerUrl("example.com")).toBe("https://example.com");
        expect(util.normalizeServerUrl("  example.com/nextcloud  ")).toBe(
            "https://example.com/nextcloud"
        );
        expect(util.normalizeServerUrl("example.com:8443/nextcloud")).toBe(
            "https://example.com:8443/nextcloud"
        );
        expect(util.normalizeServerUrl("localhost:8080")).toBe(
            "https://localhost:8080"
        );
        expect(util.normalizeServerUrl("192.168.1.50")).toBe(
            "https://192.168.1.50"
        );
        expect(util.normalizeServerUrl("[::1]:8443")).toBe(
            "https://[::1]:8443"
        );
        expect(util.normalizeServerUrl("HTTP://192.168.1.50:8080/nextcloud")).toBe(
            "http://192.168.1.50:8080/nextcloud"
        );
        expect(util.normalizeServerUrl("HTTPS://cloud.example.com/")).toBe(
            "https://cloud.example.com/"
        );
        expect(util.normalizeServerUrl("http://nextcloud")).toBe(
            "http://nextcloud"
        );

        expect(
            util.buildNextcloudWebDavBaseUrl(
                "example.com",
                "stefan",
                "Vault"
            )
        ).toBe("https://example.com/remote.php/dav/files/stefan/Vault");

        expect(
            util.buildNextcloudWebDavBaseUrl(
                "example.com/nextcloud",
                "stefan",
                "Vault"
            )
        ).toBe("https://example.com/nextcloud/remote.php/dav/files/stefan/Vault");

        expect(
            util.buildNextcloudWebDavBaseUrl(
                "http://cloud.example.com",
                "alice",
                "Notes"
            )
        ).toBe("http://cloud.example.com/remote.php/dav/files/alice/Notes");

        expect(
            util.buildNextcloudWebDavBaseUrl(
                "http://192.168.1.50:8080/nextcloud/",
                "stefan",
                "Vault"
            )
        ).toBe("http://192.168.1.50:8080/nextcloud/remote.php/dav/files/stefan/Vault");

        expect(
            util.buildNextcloudWebDavBaseUrl(
                "https://cloud.example.com/",
                "alice",
                "/Obsidian Vault/"
            )
        ).toBe("https://cloud.example.com/remote.php/dav/files/alice/Obsidian%20Vault");

        expect(
            util.buildNextcloudWebDavBaseUrl(
                "https://cloud.example.com/nextcloud/remote.php/dav/files/alice/",
                "alice",
                "Notes"
            )
        ).toBe("https://cloud.example.com/nextcloud/remote.php/dav/files/alice/Notes");

        expect(
            util.buildNextcloudWebDavBaseUrl(
                "https://cloud.example.com/remote.php/dav/files",
                "alice",
                "Notes"
            )
        ).toBe("https://cloud.example.com/remote.php/dav/files/alice/Notes");

        expect(
            util.buildNextcloudWebDavBaseUrl(
                "https://cloud.example.com/remote.php/dav/files/",
                "alice",
                "Notes"
            )
        ).toBe("https://cloud.example.com/remote.php/dav/files/alice/Notes");

        expect(
            util.buildNextcloudWebDavBaseUrl(
                "https://cloud.example.com/remote.php/dav/files/m%C3%BCller/IgnoredBase",
                "müller",
                "Notes"
            )
        ).toBe("https://cloud.example.com/remote.php/dav/files/m%C3%BCller/Notes");

        expect(
            util.buildNextcloudWebDavBaseUrl(
                "https://cloud.example.com/remote.php/dav",
                "alice",
                "Notes"
            )
        ).toBe("https://cloud.example.com/remote.php/dav/files/alice/Notes");

        expect(
            util.buildNextcloudWebDavBaseUrl(
                "https://cloud.example.com/nextcloud/remote.php/dav/",
                "alice",
                "Notes"
            )
        ).toBe("https://cloud.example.com/nextcloud/remote.php/dav/files/alice/Notes");

        expect(
            util.buildNextcloudWebDavBaseUrl(
                "https://cloud.example.com/remote.php/webdav/",
                "alice",
                "Notes"
            )
        ).toBe("https://cloud.example.com/remote.php/dav/files/alice/Notes");

        expect(
            util.buildNextcloudWebDavBaseUrl(
                "https://cloud.example.com/nextcloud/remote.php/webdav/OldDir",
                "alice",
                "Notes"
            )
        ).toBe("https://cloud.example.com/nextcloud/remote.php/dav/files/alice/Notes");

        for (const forbiddenSchemeUrl of [
            "ftp://cloud.example.com",
            "ftps://cloud.example.com",
            "file:///etc/passwd",
            "file:/etc/passwd",
            "davs://cloud.example.com",
            "ws://cloud.example.com",
            "wss://cloud.example.com",
            "javascript:alert(1)",
            "data:text/html,hi",
            "mailto:user@example.com",
            "ftp:21"
        ]) {
            expect(() =>
                util.buildNextcloudWebDavBaseUrl(
                    forbiddenSchemeUrl,
                    "alice",
                    "Notes"
                )
            ).toThrow(/HTTP or HTTPS/i);
        }

        expect(() =>
            util.buildNextcloudWebDavBaseUrl(
                "https://alice:secret@cloud.example.com",
                "alice",
                "Notes"
            )
        ).toThrow(/credentials/i);

        expect(() =>
            util.buildNextcloudWebDavBaseUrl(
                "http://alice:secret@cloud.example.com",
                "alice",
                "Notes"
            )
        ).toThrow(/credentials/i);

        expect(() =>
            util.buildNextcloudWebDavBaseUrl(
                "alice:secret@cloud.example.com",
                "alice",
                "Notes"
            )
        ).toThrow(/credentials/i);

        expect(() =>
            util.buildNextcloudWebDavBaseUrl(
                "https://cloud.example.com",
                "   ",
                "Notes"
            )
        ).toThrow(/username/i);

        for (const invalidUrl of [
            "",
            "   ",
            "not-a-valid-url",
            "12345",
            "0x7f000001",
            "http:example.com",
            "https:example.com",
            "http:/example.com",
            "http://",
            "https://",
            "https:///example.com",
            "//example.com",
            "/remote.php/dav",
            "example.",
            ".example.com",
            "example..com",
            "example.com\\dav",
            "example.com:0",
            "example.com:70000",
            "example com"
        ]) {
            expect(() =>
                util.buildNextcloudWebDavBaseUrl(invalidUrl, "alice", "Notes")
            ).toThrow(/Invalid/i);
        }
    });

    it("decodes WebDAV href values and enforces username boundaries, traversal, null-byte, and URIError safety", () => {
        expect(
            util.decodeWebDavHref(
                "/remote.php/dav/files/alice/Obsidian%20Vault/",
                "alice",
                "Obsidian Vault"
            )
        ).toBe("");

        expect(
            util.decodeWebDavHref(
                "/nextcloud/remote.php/dav/files/alice/Obsidian%20Vault/Folder/C%23%20Note%3F.md",
                "alice",
                "Obsidian Vault"
            )
        ).toBe("Folder/C# Note?.md");

        expect(
            util.decodeWebDavHref(
                "HTTPS://cloud.example.com/remote.php/dav/files/Alice/Obsidian%20Vault/Note.md",
                "alice",
                "Obsidian Vault"
            )
        ).toBe("Note.md");

        expect(
            util.decodeWebDavHref(
                "https://cloud.example.com/remote.php/dav/files/alice/OtherFolder/file.md",
                "alice",
                "Obsidian Vault"
            )
        ).toBeNull();

        expect(
            util.decodeWebDavHref(
                "/remote.php/dav/files/maximilian/Obsidian%20Vault/Note.md",
                "max",
                "Obsidian Vault"
            )
        ).toBeNull();

        expect(
            util.decodeWebDavHref(
                "/remote.php/dav/files/alice/Obsidian%20Vault/../secret.md",
                "alice",
                "Obsidian Vault"
            )
        ).toBeNull();

        expect(
            util.decodeWebDavHref(
                "/remote.php/dav/files/alice/Obsidian%20Vault/%2e%2e/secret.md",
                "alice",
                "Obsidian Vault"
            )
        ).toBeNull();

        expect(
            util.decodeWebDavHref(
                "https://cloud.example.com/remote.php/dav/files/alice/Obsidian%20Vault/Notes/../secret.md",
                "alice",
                "Obsidian Vault"
            )
        ).toBeNull();

        expect(
            util.decodeWebDavHref(
                "HTTPS://cloud.example.com/remote.php/dav/files/alice/Obsidian%20Vault/Notes/../secret.md",
                "alice",
                "Obsidian Vault"
            )
        ).toBeNull();

        expect(
            util.decodeWebDavHref(
                "/remote.php/dav/files/alice/Obsidian%20Vault/note%00.md",
                "alice",
                "Obsidian Vault"
            )
        ).toBeNull();

        expect(
            util.decodeWebDavHref(
                "/remote.php/dav/files/alice/Obsidian%20Vault/%E0%A4%A",
                "alice",
                "Obsidian Vault"
            )
        ).toBeNull();
    });

    it("computes folder levels, parent paths, and path depth", () => {
        expect(util.getFolderLevels("a/b/c.md", false)).toEqual(["a", "a/b"]);
        expect(util.getFolderLevels("a/b/c", true)).toEqual(["a", "a/b", "a/b/c"]);
        expect(util.getFolderLevels("root.md", false)).toEqual([]);

        expect(util.getParentPath("a/b/c.md")).toBe("a/b");
        expect(util.getParentPath("root.md")).toBe("");
        expect(util.getParentPath("")).toBe("");

        expect(util.getPathDepth("root.md")).toBe(1);
        expect(util.getPathDepth("a/b/c.md")).toBe(3);
    });

    it("normalizes ETags and timestamps to second precision", () => {
        expect(util.normalizeEtag('"652a1b3c4d"')).toBe("652a1b3c4d");
        expect(util.normalizeEtag('W/"weak-etag-1"')).toBe("weak-etag-1");
        expect(util.normalizeEtag(undefined)).toBe("");

        expect(util.toSecondPrecision(1728928291987)).toBe(1728928291000);
        expect(util.toSecondPrecision(Number.NaN)).toBe(0);
        expect(util.toSecondPrecision(-500)).toBe(0);
    });

    it("generates deterministic conflict copy paths and guards against invalid timestamps", () => {
        const ts: number = Date.UTC(2026, 9, 14, 19, 51, 31);
        const firstConflict: string = util.getConflictPath("folder/note.md", ts);
        expect(firstConflict).toBe("folder/note.conflict-20261014-195131.md");

        const existing: Set<string> = new Set<string>([firstConflict]);
        const secondConflict: string = util.getConflictPath("folder/note.md", ts, existing);
        expect(secondConflict).toBe("folder/note.conflict-20261014-195131-2.md");

        expect(util.getConflictPath(".hidden", ts)).toBe(".hidden.conflict-20261014-195131");
        expect(util.getConflictPath("README", ts)).toBe("README.conflict-20261014-195131");
        expect(util.getConflictPath("folder/note.md", Number.NaN)).toBe(
            "folder/note.conflict-19700101-000000.md"
        );
        expect(util.getConflictPath("folder/note.md", -100)).toBe(
            "folder/note.conflict-19700101-000000.md"
        );
    });

    it("excludes Obsidian config directories, hidden dot-paths, ignored system/tool segments, traversal segments, and null-byte paths while allowing regular vault content", () => {
        expect(util.isExcludedPath(".obsidian")).toBe(true);
        expect(util.isExcludedPath(".obsidian", ".obsidian")).toBe(true);
        expect(util.isExcludedPath(".obsidian/app.json")).toBe(true);
        expect(util.isExcludedPath(".obsidian/app.json", ".obsidian")).toBe(true);
        expect(util.isExcludedPath(".obsidian/appearance.json", ".obsidian")).toBe(true);
        expect(util.isExcludedPath(".obsidian/themes/Minimal/theme.css", ".obsidian")).toBe(
            true
        );
        expect(util.isExcludedPath(".obsidian/snippets/custom.css", ".obsidian")).toBe(true);
        expect(util.isExcludedPath(".obsidian/plugins/other/main.js", ".obsidian")).toBe(
            true
        );
        expect(util.isExcludedPath(".obsidian/plugins/vaultdav/sync-state.json")).toBe(true);
        expect(util.isExcludedPath(".obsidian/plugins/vaultdav/data.json")).toBe(true);
        expect(util.isExcludedPath(".obsidian/plugins/VaultDAV/data.json")).toBe(true);
        expect(util.isExcludedPath(".obsidian/plugins/vaultdav/DATA.JSON")).toBe(true);
        expect(util.isExcludedPath(".obsidian/plugins/vaultdav/main.js")).toBe(true);
        expect(util.isExcludedPath(".obsidian/plugins/vaultdav/data.json.bak")).toBe(true);
        expect(util.isExcludedPath(".obsidian/plugins/vaultdav")).toBe(true);
        expect(util.isExcludedPath(".obsidian/plugins/other/data.json")).toBe(true);
        expect(util.isExcludedPath(".obsidian/plugins/other/sync-state.json")).toBe(true);
        expect(util.isExcludedPath(".obsidian/workspace.json")).toBe(true);
        expect(util.isExcludedPath(".OBSIDIAN/workspace.json")).toBe(true);
        expect(util.isExcludedPath(".OBSIDIAN/app.json", ".obsidian")).toBe(true);
        expect(util.isExcludedPath(".obsidian/workspace-mobile.json")).toBe(true);
        expect(util.isExcludedPath(".obsidian-mobile/plugins/vaultdav/data.json")).toBe(
            true
        );
        expect(util.isExcludedPath(".obsidian-mobile/workspace.json")).toBe(true);
        expect(util.isExcludedPath(".obsidian-mobile/app.json", ".obsidian")).toBe(true);

        // Custom non-dot vault.configDir excludes the entire directory with strict / boundary
        expect(util.isExcludedPath("custom-config", "custom-config")).toBe(true);
        expect(util.isExcludedPath("CUSTOM-CONFIG/app.json", "custom-config")).toBe(true);
        expect(
            util.isExcludedPath("custom-config/plugins/vaultdav/data.json", "custom-config")
        ).toBe(true);
        expect(
            util.isExcludedPath("custom-config/plugins/vaultdav", "custom-config")
        ).toBe(true);
        expect(
            util.isExcludedPath("custom-config/workspace.json", "custom-config")
        ).toBe(true);
        expect(
            util.isExcludedPath("custom-config/plugins/other/sync-state.json", "custom-config")
        ).toBe(true);
        expect(
            util.isExcludedPath("custom-config/app.json", "custom-config")
        ).toBe(true);
        expect(
            util.isExcludedPath("custom-config/themes/Dark/theme.css", "custom-config")
        ).toBe(true);
        expect(
            util.isExcludedPath("custom-config-notes/Daily.md", "custom-config")
        ).toBe(false);
        expect(
            util.isExcludedPath("Notes/custom-config/Daily.md", "custom-config")
        ).toBe(false);

        // Hidden dotfiles/dotfolders and non-dot ignored system/tool segments
        expect(util.isExcludedPath(".trash/note.md")).toBe(true);
        expect(util.isExcludedPath(".TRASH/note.md")).toBe(true);
        expect(util.isExcludedPath("sub/.DS_Store")).toBe(true);
        expect(util.isExcludedPath(".git/config")).toBe(true);
        expect(util.isExcludedPath(".GIT/config")).toBe(true);
        expect(util.isExcludedPath(".svn/entries")).toBe(true);
        expect(util.isExcludedPath(".github/workflows/ci.yml")).toBe(true);
        expect(util.isExcludedPath(".gitlab/issue_templates/bug.md")).toBe(true);
        expect(util.isExcludedPath(".smart-env/embeddings.json")).toBe(true);
        expect(util.isExcludedPath("Notes/.hidden.md")).toBe(true);
        expect(util.isExcludedPath("node_modules/pkg/index.js")).toBe(true);
        expect(util.isExcludedPath("sub/Thumbs.db")).toBe(true);
        expect(util.isExcludedPath("desktop.ini")).toBe(true);
        expect(util.isExcludedPath("../outside.md")).toBe(true);
        expect(util.isExcludedPath("Notes/../outside.md")).toBe(true);
        expect(util.isExcludedPath("./note.md")).toBe(true);
        expect(util.isExcludedPath("note\0.md")).toBe(true);

        // Regular vault notes, attachments, and folders (including internal dots) remain synced
        expect(util.isExcludedPath("Notes/Daily.md")).toBe(false);
        expect(util.isExcludedPath("Notes/Daily.md", ".obsidian")).toBe(false);
        expect(util.isExcludedPath("Assets/photo.png", ".obsidian")).toBe(false);
        expect(util.isExcludedPath("Archive/2026.11/v1.2.3-notes.md", ".obsidian")).toBe(
            false
        );
        expect(
            util.isExcludedPath("Notes/Daily.conflict-20261124-120000.md", ".obsidian")
        ).toBe(false);

        // Custom dot vault.configDir support (e.g. .obsidian-mobile)
        expect(
            util.isExcludedPath(
                ".obsidian-mobile/plugins/vaultdav/data.json",
                ".obsidian-mobile"
            )
        ).toBe(true);
        expect(
            util.isExcludedPath(
                ".obsidian-mobile/plugins/vaultdav/sync-state.json",
                ".obsidian-mobile"
            )
        ).toBe(true);
        expect(
            util.isExcludedPath(
                ".obsidian-mobile/plugins/other/data.json",
                ".obsidian-mobile"
            )
        ).toBe(true);
        expect(
            util.isExcludedPath(
                ".obsidian-mobile/workspace-mobile.json",
                ".obsidian-mobile"
            )
        ).toBe(true);
        expect(
            util.isExcludedPath(
                ".obsidian-mobile/app.json",
                ".obsidian-mobile"
            )
        ).toBe(true);
        expect(util.getSyncStateFilePath(".obsidian-mobile")).toBe(
            ".obsidian-mobile/plugins/vaultdav/sync-state.json"
        );
        expect(util.isExplicitRootPath("")).toBe(true);
        expect(util.isExplicitRootPath("/")).toBe(true);
        expect(util.isExplicitRootPath("\n")).toBe(false);
        expect(util.isExplicitRootPath("\r/")).toBe(false);
        expect(util.isExplicitRootPath("\t")).toBe(false);
    });

    it("compares ArrayBuffers and limits concurrency in runConcurrent including NaN guard", async () => {
        const bufA: ArrayBuffer = new Uint8Array([1, 2, 3]).buffer;
        const bufB: ArrayBuffer = new Uint8Array([1, 2, 3]).buffer;
        const bufC: ArrayBuffer = new Uint8Array([1, 2, 4]).buffer;

        expect(util.areArrayBuffersEqual(bufA, bufA)).toBe(true);
        expect(util.areArrayBuffersEqual(bufA, bufB)).toBe(true);
        expect(util.areArrayBuffersEqual(bufA, bufC)).toBe(false);

        let active: number = 0;
        let maxActive: number = 0;
        const tasks: Array<() => Promise<number>> = [1, 2, 3, 4, 5, 6].map(
            (n: number) => async (): Promise<number> => {
                active += 1;
                if (active > maxActive) {
                    maxActive = active;
                }
                await util.delay(10);
                active -= 1;
                return n * 2;
            }
        );

        const results: number[] = await util.runConcurrent(tasks, 2);
        expect(results).toEqual([2, 4, 6, 8, 10, 12]);
        expect(maxActive).toBeLessThanOrEqual(2);

        const nanResults: number[] = await util.runConcurrent(
            [async (): Promise<number> => 42],
            Number.NaN
        );
        expect(nanResults).toEqual([42]);
    });

    it("supports debug logging toggle and Notice notifications", () => {
        const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => undefined);
        log.debugEnabled = false;
        log.debug("hidden message");
        expect(debugSpy).not.toHaveBeenCalled();

        log.debugEnabled = true;
        log.debug("visible message");
        expect(debugSpy).toHaveBeenCalledOnce();
        log.debugEnabled = false;
        debugSpy.mockRestore();
    });

    it("handles cross-platform case variations in decodeWebDavHref, prototype keys, getConflictPath, and NFC normalization", () => {
        // NFD decomposed 'u\u0308' normalized to NFC '\u00fc'
        const nfdPath: string = "Notes/Mu\u0308ller.md";
        const nfcPath: string = "Notes/M\u00fcller.md";
        expect(util.normalizeVaultPath(nfdPath)).toBe(nfcPath);

        // Case-variant prototype keys rejected
        expect(util.normalizeVaultPath("__PROTO__/file.md")).toBe("");
        expect(util.normalizeVaultPath("Notes/CONSTRUCTOR/file.md")).toBe("");
        expect(util.normalizeVaultPath("Notes/Prototype/file.md")).toBe("");

        // Case-insensitive remoteBaseDir matching in decodeWebDavHref
        expect(
            util.decodeWebDavHref(
                "/remote.php/dav/files/alice/Obsidian%20Vault/Notes/Daily.md",
                "alice",
                "obsidian vault"
            )
        ).toBe("Notes/Daily.md");
        expect(
            util.decodeWebDavHref(
                "/remote.php/dav/files/alice/Obsidian%20Vault/",
                "alice",
                "obsidian vault"
            )
        ).toBe("");

        // Case-insensitive collision avoidance in getConflictPath
        const ts: number = Date.UTC(2026, 9, 14, 19, 51, 31);
        const existingUpper: Set<string> = new Set<string>([
            "FOLDER/NOTE.CONFLICT-20261014-195131.MD"
        ]);
        expect(util.getConflictPath("folder/note.md", ts, existingUpper)).toBe(
            "folder/note.conflict-20261014-195131-2.md"
        );
    });

    it("neutralizes red team exploits: cross-user/cross-endpoint href spoofing, invalid remoteBaseDir/username traversal, Windows trailing dot/space smuggling, and out-of-range Date timestamps", () => {
        // 1. Cross-user and cross-endpoint WebDAV href spoofing must return null
        expect(
            util.decodeWebDavHref(
                "/remote.php/dav/files/eve/shared/remote.php/dav/files/alice/Obsidian%20Vault/pwned.md",
                "alice",
                "Obsidian Vault"
            )
        ).toBeNull();
        expect(
            util.decodeWebDavHref(
                "/remote.php/dav/uploads/alice/remote.php/dav/files/alice/Obsidian%20Vault/pwned.md",
                "alice",
                "Obsidian Vault"
            )
        ).toBeNull();
        expect(
            util.decodeWebDavHref(
                "file:///remote.php/dav/files/alice/Obsidian%20Vault/pwned.md",
                "alice",
                "Obsidian Vault"
            )
        ).toBeNull();
        expect(
            util.decodeWebDavHref(
                "ftp://cloud.example.com/remote.php/dav/files/alice/Obsidian%20Vault/pwned.md",
                "alice",
                "Obsidian Vault"
            )
        ).toBeNull();
        expect(
            util.decodeWebDavHref(
                "javascript://cloud.example.com/remote.php/dav/files/alice/Obsidian%20Vault/pwned.md",
                "alice",
                "Obsidian Vault"
            )
        ).toBeNull();
        expect(
            util.decodeWebDavHref(
                "http://cloud.example.com/remote.php/dav/files/alice/Obsidian%20Vault/Note.md",
                "alice",
                "Obsidian Vault"
            )
        ).toBe("Note.md");
        expect(
            util.decodeWebDavHref(
                "//evil.example.com/remote.php/dav/files/alice/Obsidian%20Vault/pwned.md",
                "alice",
                "Obsidian Vault"
            )
        ).toBeNull();
        expect(
            util.decodeWebDavHref(
                "/remote.php/dav/files/alice/Obsidian%20Vault/note.md?download=1",
                "alice",
                "Obsidian Vault"
            )
        ).toBeNull();

        // 2. Traversal or malformed remoteBaseDir must not silently fall back to user root
        for (const badBase of [".", "..", "../secret", "Vault/\0", "__proto__"]) {
            expect(
                util.decodeWebDavHref(
                    "/remote.php/dav/files/alice/SecretPhoto.jpg",
                    "alice",
                    badBase
                )
            ).toBeNull();
            expect(() =>
                util.buildNextcloudWebDavBaseUrl(
                    "https://cloud.example.com",
                    "alice",
                    badBase
                )
            ).toThrow(/remoteBaseDir/i);
        }

        // 3. Username traversal, colons, slashes, control chars, and prototype keys must be rejected; NFD username must match NFC href
        for (const badUser of [
            ".",
            "..",
            "alice:injected",
            "alice/bob",
            "alice\\bob",
            "alice\0",
            "__proto__"
        ]) {
            expect(() =>
                util.buildNextcloudWebDavBaseUrl(
                    "https://cloud.example.com",
                    badUser,
                    "Vault"
                )
            ).toThrow(/username/i);
            expect(
                util.decodeWebDavHref(
                    "/remote.php/dav/files/alice/Vault/Note.md",
                    badUser,
                    "Vault"
                )
            ).toBeNull();
        }
        expect(
            util.decodeWebDavHref(
                "/remote.php/dav/files/m%C3%BCller/Vault/Note.md",
                "mu\u0308ller",
                "Vault"
            )
        ).toBe("Note.md");

        // 4. Windows trailing dot / space segment smuggling & plugin exclusion bypass
        for (const smuggledPath of [
            "Notes/.. /secret.md",
            "Notes/ .../secret.md",
            ".obsidian/plugins/vaultdav./main.js",
            ".obsidian/plugins/vaultdav./data.json",
            ".obsidian/plugins/vaultdav /data.json",
            ".obsidian/plugins/other/data.json.",
            ".git./config"
        ]) {
            expect(util.normalizeVaultPath(smuggledPath)).toBe("");
            expect(util.isExcludedPath(smuggledPath)).toBe(true);
        }
        expect(
            util.decodeWebDavHref(
                "/remote.php/dav/files/alice/Vault/.obsidian/plugins/vaultdav./main.js",
                "alice",
                "Vault"
            )
        ).toBeNull();
        expect(
            util.decodeWebDavHref(
                "/remote.php/dav/files/alice/Vault/Notes/..%20/secret.md",
                "alice",
                "Vault"
            )
        ).toBeNull();

        // 5. Out-of-range finite timestamps (> 8.64e15) and empty/invalid paths in getConflictPath
        expect(util.getConflictPath("folder/note.md", 9e15)).toBe(
            "folder/note.conflict-19700101-000000.md"
        );
        expect(util.getConflictPath("folder/note.md", Number.MAX_VALUE)).toBe(
            "folder/note.conflict-19700101-000000.md"
        );
        expect(() => util.getConflictPath("", 1000)).toThrow(/Conflict path/i);
        expect(() => util.getConflictPath("../secret.md", 1000)).toThrow(
            /Conflict path/i
        );
    });

    it("aborts remaining queued tasks in runConcurrent when a worker rejects and supports O(1) existingLowerPaths in getConflictPath", async () => {
        const started: number[] = [];
        const tasks: Array<() => Promise<number>> = Array.from(
            { length: 12 },
            (_unused: unknown, index: number) => async (): Promise<number> => {
                started.push(index);
                await Promise.resolve();
                if (index === 0) {
                    throw new Error("boom");
                }
                await new Promise<void>((resolve) => setTimeout(resolve, 10));
                return index;
            }
        );

        await expect(util.runConcurrent(tasks, 3)).rejects.toThrow("boom");
        // Allow the other in-flight workers (indices 1 and 2) to settle; no queued tasks (3..11) may start
        await new Promise<void>((resolve) => setTimeout(resolve, 30));
        expect(started).toEqual([0, 1, 2]);

        const stamp: number = Date.UTC(2026, 9, 14, 18, 30, 0);
        const existingLower: Set<string> = new Set<string>([
            "notes/doc.conflict-20261014-183000.md",
            "notes/doc.conflict-20261014-183000-2.md"
        ]);
        expect(
            util.getConflictPath("Notes/Doc.md", stamp, undefined, existingLower)
        ).toBe("Notes/Doc.conflict-20261014-183000-3.md");
    });

    it("neutralizes backslash/triple-slash URL bypasses, NTFS ADS exclusion bypasses, cross-endpoint/encoded-separator href spoofing, and drains in-flight workers on runConcurrent abort", async () => {
        // 1. Backslash and triple-slash https:// URL parsing bypasses in decodeWebDavHref
        for (const maliciousUrlHref of [
            "https://cloud.example.com\\remote.php\\dav\\files\\alice\\Obsidian%20Vault\\Notes\\..\\secret.md",
            "https://cloud.example.com\\remote.php\\dav\\files\\eve\\..\\alice\\Obsidian%20Vault\\pwned.md",
            "https://cloud.example.com\\remote.php\\dav\\uploads\\alice\\..\\..\\files\\alice\\Obsidian%20Vault\\pwned.md",
            "https://cloud.example.com\\remote.php\\dav\\files\\alice\\Obsidian%20Vault\\Notes\\..\\",
            "https://cloud.example.com\\remote.php\\dav\\files\\alice\\Obsidian%20Vault\\note.md?",
            "https://cloud.example.com\\remote.php\\dav\\files\\eve\\shared/remote.php/dav/files/alice/Obsidian%20Vault/pwned.md",
            "https:///remote.php/dav/files/alice/Obsidian%20Vault/pwned.md",
            "https://:@cloud.example.com/remote.php/dav/files/alice/Obsidian%20Vault/pwned.md"
        ]) {
            expect(
                util.decodeWebDavHref(
                    maliciousUrlHref,
                    "alice",
                    "Obsidian Vault"
                )
            ).toBeNull();
        }

        // 2. Windows NTFS Alternate Data Stream (ADS) bypasses across normalizeVaultPath, isExcludedPath, and decodeWebDavHref
        for (const adsPath of [
            ".obsidian/plugins/vaultdav::$INDEX_ALLOCATION/main.js",
            ".obsidian/plugins::$INDEX_ALLOCATION/vaultdav/main.js",
            ".obsidian/plugins/vaultdav::$INDEX_ALLOCATION/data.json",
            ".obsidian/plugins/other/data.json::$DATA",
            ".obsidian/workspace.json::$DATA",
            ".git::$INDEX_ALLOCATION/config",
            ".trash::$INDEX_ALLOCATION/note.md",
            "custom-config::$INDEX_ALLOCATION/plugins/vaultdav/data.json",
            "..::$INDEX_ALLOCATION/secret.md",
            "Notes/file.md:hidden"
        ]) {
            expect(util.normalizeVaultPath(adsPath)).toBe("");
            expect(util.isExcludedPath(adsPath, "custom-config")).toBe(true);
            expect(
                util.decodeWebDavHref(
                    `/remote.php/dav/files/alice/Vault/${adsPath}`,
                    "alice",
                    "Vault"
                )
            ).toBeNull();
        }

        // 3. Cross-endpoint spoofing (/remote.php/webdav, /public.php) and encoded path separator (%2F/%5C) or relative/backslash hrefs
        for (const spoofedHref of [
            "/remote.php/webdav/remote.php/dav/files/alice/Obsidian%20Vault/pwned.md",
            "/remote.php/carddav/calendars/remote.php/dav/files/alice/Obsidian%20Vault/pwned.md",
            "/public.php/dav/files/token/remote.php/dav/files/alice/Obsidian%20Vault/pwned.md",
            "/remote.php/dav/files/alice/Obsidian%20Vault/Notes%2fpwned.md",
            "/remote.php/dav/files/alice/Obsidian%20Vault/Notes%5cpwned.md",
            "/remote.php%2fdav%2ffiles%2falice%2fObsidian%20Vault%2fpwned.md",
            "evil.example.com/remote.php/dav/files/alice/Obsidian%20Vault/pwned.md",
            "/evil.example.com\\remote.php\\dav\\files\\alice\\Obsidian%20Vault\\pwned.md"
        ]) {
            expect(
                util.decodeWebDavHref(
                    spoofedHref,
                    "alice",
                    "Obsidian Vault"
                )
            ).toBeNull();
        }

        // Legitimate nested directory named remote.php inside the user's vault must still decode normally
        expect(
            util.decodeWebDavHref(
                "/remote.php/dav/files/alice/Obsidian%20Vault/remote.php/dav/files/note.md",
                "alice",
                "Obsidian Vault"
            )
        ).toBe("remote.php/dav/files/note.md");

        // 4. runConcurrent must wait for all in-flight workers to settle before rejecting (no orphaned background tasks)
        let activeWorkers: number = 0;
        let activeAtReject: number = -1;
        const started: number[] = [];
        const drainTasks: Array<() => Promise<number>> = Array.from(
            { length: 8 },
            (_unused: unknown, index: number) => async (): Promise<number> => {
                started.push(index);
                activeWorkers += 1;
                try {
                    if (index === 0) {
                        await new Promise<void>((resolve) => setTimeout(resolve, 5));
                        throw new Error("chunk failed");
                    }
                    await new Promise<void>((resolve) => setTimeout(resolve, 25));
                    return index;
                } finally {
                    activeWorkers -= 1;
                }
            }
        );

        let caughtErr: unknown = null;
        try {
            await util.runConcurrent(drainTasks, 3);
        } catch (err: unknown) {
            caughtErr = err;
            activeAtReject = activeWorkers;
        }
        expect(caughtErr).toBeInstanceOf(Error);
        expect((caughtErr as Error).message).toBe("chunk failed");
        expect(activeAtReject).toBe(0);
        expect(started).toEqual([0, 1, 2]);
    });

    it("resolves and excludes sync-history.json, parses conflict copy paths, and formats byte sizes", () => {
        expect(util.getSyncHistoryFilePath(".obsidian")).toBe(
            ".obsidian/plugins/vaultdav/sync-history.json"
        );
        expect(util.getSyncHistoryFilePath(".custom-cfg")).toBe(
            ".custom-cfg/plugins/vaultdav/sync-history.json"
        );
        expect(() => util.getSyncHistoryFilePath("..")).toThrow(
            "Invalid Obsidian configDir"
        );

        expect(
            util.isExcludedPath(
                ".obsidian/plugins/vaultdav/sync-history.json",
                ".obsidian"
            )
        ).toBe(true);
        expect(
            util.isExcludedPath(
                "custom-cfg/plugins/vaultdav/sync-history.json",
                "custom-cfg"
            )
        ).toBe(true);
        expect(
            util.isExcludedPath(
                ".custom/plugins/other/sync-history.json",
                ".custom"
            )
        ).toBe(true);

        expect(
            util.parseConflictCopyPath("Notes/Daily.conflict-20261124-173500.md")
        ).toEqual({
            originalPath: "Notes/Daily.md",
            timestampUtc: "2026-11-24 17:35:00 UTC"
        });
        expect(
            util.parseConflictCopyPath(
                "Notes/Daily.conflict-20261124-173500-2.md"
            )
        ).toEqual({
            originalPath: "Notes/Daily.md",
            timestampUtc: "2026-11-24 17:35:00 UTC"
        });
        expect(
            util.parseConflictCopyPath("archive.tar.conflict-20261124-010203.gz")
        ).toEqual({
            originalPath: "archive.tar.gz",
            timestampUtc: "2026-11-24 01:02:03 UTC"
        });
        expect(
            util.parseConflictCopyPath("README.conflict-20261124-000000")
        ).toEqual({
            originalPath: "README",
            timestampUtc: "2026-11-24 00:00:00 UTC"
        });
        expect(
            util.parseConflictCopyPath(".env.conflict-20261124-000000")
        ).toEqual({
            originalPath: ".env",
            timestampUtc: "2026-11-24 00:00:00 UTC"
        });
        expect(util.parseConflictCopyPath("Notes/Daily.md")).toBeNull();
        expect(util.parseConflictCopyPath("../bad.conflict-20261124-000000.md")).toBeNull();

        expect(util.formatByteSize(0)).toBe("0 B");
        expect(util.formatByteSize(-10)).toBe("0 B");
        expect(util.formatByteSize(Number.NaN)).toBe("0 B");
        expect(util.formatByteSize(512)).toBe("512 B");
        expect(util.formatByteSize(1536)).toBe("1.5 KB");
        expect(util.formatByteSize(1024 * 1024 - 1)).toBe("1.0 MB");
        expect(util.formatByteSize(2 * 1024 * 1024)).toBe("2.0 MB");
        expect(util.formatByteSize(1024 * 1024 * 1024 - 1)).toBe("1.00 GB");
        expect(util.formatByteSize(1.5 * 1024 * 1024 * 1024)).toBe("1.50 GB");
    });

    it("neutralizes leading-slash whitespace exclusion bypasses, href whitespace aliasing, fail-open configDir, and empty-userinfo @ authority bypasses", () => {
        // 1. Leading slash + leading whitespace must not bypass isExcludedPath or break normalizeVaultPath idempotency
        for (const smuggledPath of [
            "/ .obsidian/plugins/vaultdav/data.json",
            "\\ .obsidian\\plugins\\vaultdav\\data.json",
            "/\u00a0.obsidian/plugins/vaultdav/data.json",
            "/\ufeff.obsidian/plugins/vaultdav/data.json",
            "/ custom-config/plugins/vaultdav/data.json",
            "/ .git/config",
            "/ node_modules/pkg/index.js",
            "/ desktop.ini",
            "Notes/ .hidden.md",
            "Notes/vaultdav\u00a0/main.js",
            "Notes/vaultdav\u202f/main.js",
            "Notes/vaultdav\ufeff/main.js"
        ]) {
            expect(util.normalizeVaultPath(smuggledPath)).toBe("");
            expect(util.isExcludedPath(smuggledPath, ".obsidian")).toBe(true);
            expect(util.isExcludedPath(smuggledPath, "custom-config")).toBe(true);
        }
        expect(() =>
            util.getConflictPath(
                "/ .obsidian/plugins/vaultdav/data.json",
                Date.UTC(2026, 9, 14, 19, 51, 31)
            )
        ).toThrow(/Conflict path/i);
        expect(() =>
            util.buildNextcloudWebDavBaseUrl(
                "https://cloud.example.com",
                "alice",
                "/ .obsidian"
            )
        ).toThrow(/remoteBaseDir/i);

        // Outer user-input padding around slashes remains supported and idempotent
        expect(util.normalizeVaultPath("  /Notes//Subfolder/  ")).toBe(
            "Notes/Subfolder"
        );
        expect(
            util.normalizeVaultPath(
                util.normalizeVaultPath("  /Notes//Subfolder/  ")
            )
        ).toBe("Notes/Subfolder");

        // 2. WebDAV href segments with leading/trailing ASCII or Unicode whitespace must return null (no silent aliasing)
        for (const aliasedHref of [
            "/remote.php/dav/files/alice/Vault/%20note.md",
            "/remote.php/dav/files/alice/Vault/%20Folder/note.md",
            "/remote.php/dav/files/alice/Vault/Notes/note.md%20",
            "/remote.php/dav/files/alice/Vault/Notes/note.md%C2%A0",
            "/remote.php/dav/files/alice/Vault/Notes/note.md%E2%80%AF",
            "/remote.php/dav/files/alice/Vault/Notes/note.md%EF%BB%BF",
            "/remote.php/dav/files/alice/Vault/Notes/note.md%E3%80%80",
            "/remote.php/dav/files/alice/Vault/.obsidian/plugins/vaultdav%C2%A0/main.js",
            "/remote.php/dav/files/alice/Vault/.obsidian/plugins/vaultdav%E2%80%AF/main.js",
            "/remote.php/dav/files/alice/Vault/.obsidian/plugins/vaultdav.%EF%BB%BF/main.js",
            "/remote.php/dav/files/alice/Vault/%EF%BB%BF.obsidian/plugins/vaultdav/data.json"
        ]) {
            expect(
                util.decodeWebDavHref(aliasedHref, "alice", "Vault")
            ).toBeNull();
        }

        // 3. Non-empty malformed configDir in isExcludedPath must fail closed
        for (const invalidConfigDir of [
            "../custom-config",
            "custom-config.",
            "custom-config\0",
            "/",
            "   ",
            "/ custom-config"
        ]) {
            expect(
                util.isExcludedPath(
                    "custom-config/plugins/vaultdav/data.json",
                    invalidConfigDir
                )
            ).toBe(true);
            expect(util.isExcludedPath("Notes/Daily.md", invalidConfigDir)).toBe(
                true
            );
        }

        // 4. Empty-userinfo @ authorities must be rejected in normalizeServerUrl while @ in path remains allowed
        for (const atAuthorityUrl of [
            "https://:@cloud.example.com",
            "https://@cloud.example.com",
            "http://@cloud.example.com/nextcloud",
            "@cloud.example.com"
        ]) {
            expect(() => util.normalizeServerUrl(atAuthorityUrl)).toThrow(
                /credentials/i
            );
            expect(() =>
                util.buildNextcloudWebDavBaseUrl(atAuthorityUrl, "alice", "Vault")
            ).toThrow(/credentials/i);
        }
        expect(
            util.normalizeServerUrl("https://cloud.example.com/users/alice@example.com")
        ).toBe("https://cloud.example.com/users/alice@example.com");

        // 5. Query/hash parameters and explicit port 0 must be rejected directly by normalizeServerUrl
        for (const queryOrHashUrl of [
            "https://cloud.example.com?token=secret",
            "https://cloud.example.com/nextcloud?foo=bar",
            "https://cloud.example.com#secret",
            "cloud.example.com?token=secret",
            "cloud.example.com#frag"
        ]) {
            expect(() => util.normalizeServerUrl(queryOrHashUrl)).toThrow(
                /query or hash/i
            );
        }
        for (const zeroPortUrl of [
            "https://cloud.example.com:0",
            "http://192.168.1.50:0/nextcloud",
            "[::1]:0",
            "https://[::1]:0"
        ]) {
            expect(() => util.normalizeServerUrl(zeroPortUrl)).toThrow(/Invalid/i);
        }
    });

    it("implements SyncCancelledError, isSyncCancelledError, and util.throwIfAborted()", () => {
        const defaultErr: SyncCancelledError = new SyncCancelledError();
        expect(defaultErr).toBeInstanceOf(Error);
        expect(defaultErr).toBeInstanceOf(SyncCancelledError);
        expect(defaultErr.name).toBe("SyncCancelledError");
        expect(defaultErr.message).toBe("Synchronization cancelled.");
        expect(isSyncCancelledError(defaultErr)).toBe(true);

        const renamedErr: Error = new Error("Custom cancel");
        renamedErr.name = "SyncCancelledError";
        expect(isSyncCancelledError(renamedErr)).toBe(true);
        expect(isSyncCancelledError(new Error("Normal failure"))).toBe(false);
        expect(isSyncCancelledError("SyncCancelledError")).toBe(false);
        expect(isSyncCancelledError(null)).toBe(false);

        const controller: AbortController = new AbortController();
        expect(() => util.throwIfAborted(undefined)).not.toThrow();
        expect(() => util.throwIfAborted(controller.signal)).not.toThrow();

        controller.abort("untrusted-secret-reason");
        let caught: unknown = null;
        try {
            util.throwIfAborted(controller.signal);
        } catch (err: unknown) {
            caught = err;
        }
        expect(isSyncCancelledError(caught)).toBe(true);
        expect((caught as Error).message).toBe("Synchronization cancelled.");
    });

    it("supports cooperative AbortSignal cancellation and listener cleanup in util.delay()", async () => {
        vi.useFakeTimers();
        try {
            const setTimeoutSpy = vi.spyOn(window, "setTimeout");
            const clearTimeoutSpy = vi.spyOn(window, "clearTimeout");

            // 1. Pre-aborted signal rejects immediately for positive, zero, negative, and NaN ms without scheduling timers or listeners
            const preAborted: AbortController = new AbortController();
            preAborted.abort("secret-token");
            const preAddSpy = vi.spyOn(preAborted.signal, "addEventListener");
            for (const ms of [500, 0, -10, Number.NaN]) {
                await expect(
                    util.delay(ms, preAborted.signal)
                ).rejects.toThrow(SyncCancelledError);
            }
            expect(setTimeoutSpy).not.toHaveBeenCalled();
            expect(preAddSpy).not.toHaveBeenCalled();

            // 2. Mid-delay abort cancels timeout with window.clearTimeout and removes listener
            const midController: AbortController = new AbortController();
            const midAddSpy = vi.spyOn(midController.signal, "addEventListener");
            const midRemoveSpy = vi.spyOn(
                midController.signal,
                "removeEventListener"
            );
            const midDelayPromise: Promise<void> = util.delay(
                5000,
                midController.signal
            );
            expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
            expect(midAddSpy).toHaveBeenCalledWith(
                "abort",
                expect.any(Function),
                { once: true }
            );
            midController.abort();
            await expect(midDelayPromise).rejects.toThrow(SyncCancelledError);
            expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
            expect(midRemoveSpy).toHaveBeenCalledWith(
                "abort",
                expect.any(Function)
            );

            // 3. Normal timeout completion removes the abort listener to avoid leaks
            const normalController: AbortController = new AbortController();
            const normalRemoveSpy = vi.spyOn(
                normalController.signal,
                "removeEventListener"
            );
            const normalPromise: Promise<void> = util.delay(
                250,
                normalController.signal
            );
            await vi.advanceTimersByTimeAsync(250);
            await expect(normalPromise).resolves.toBeUndefined();
            expect(normalRemoveSpy).toHaveBeenCalledWith(
                "abort",
                expect.any(Function)
            );
        } finally {
            vi.useRealTimers();
            vi.restoreAllMocks();
        }
    });

    it("supports cooperative AbortSignal cancellation and worker settlement in util.runConcurrent()", async () => {
        // 1. Already-aborted signal rejects immediately even when tasks is empty
        const preAborted: AbortController = new AbortController();
        preAborted.abort();
        await expect(
            util.runConcurrent([], 4, preAborted.signal)
        ).rejects.toThrow(SyncCancelledError);

        let ranPreAbortedTask: boolean = false;
        await expect(
            util.runConcurrent(
                [
                    async (): Promise<number> => {
                        ranPreAbortedTask = true;
                        return 1;
                    }
                ],
                4,
                preAborted.signal
            )
        ).rejects.toThrow(SyncCancelledError);
        expect(ranPreAbortedTask).toBe(false);

        // 2. Mid-queue abort stops claiming queued tasks and waits for all in-flight workers to settle
        const controller: AbortController = new AbortController();
        const started: number[] = [];
        const settled: number[] = [];
        let releaseFirst!: () => void;
        let releaseSecond!: () => void;

        const tasks: Array<() => Promise<number>> = [
            async (): Promise<number> => {
                started.push(0);
                await new Promise<void>((resolve) => {
                    releaseFirst = resolve;
                });
                settled.push(0);
                return 0;
            },
            async (): Promise<number> => {
                started.push(1);
                await new Promise<void>((resolve) => {
                    releaseSecond = resolve;
                });
                settled.push(1);
                return 1;
            },
            async (): Promise<number> => {
                started.push(2);
                return 2;
            },
            async (): Promise<number> => {
                started.push(3);
                return 3;
            }
        ];

        let runDone: boolean = false;
        const runPromise: Promise<number[]> = util
            .runConcurrent(tasks, 2, controller.signal)
            .finally(() => {
                runDone = true;
            });

        await Promise.resolve();
        expect(started).toEqual([0, 1]);

        controller.abort();
        releaseFirst();
        await Promise.resolve();
        await Promise.resolve();
        expect(runDone).toBe(false);
        expect(started).toEqual([0, 1]);

        releaseSecond();
        await expect(runPromise).rejects.toThrow(SyncCancelledError);
        expect(settled).toEqual([0, 1]);
        expect(started).toEqual([0, 1]);

        // 3. Normal non-aborted error propagation remains intact
        const activeController: AbortController = new AbortController();
        await expect(
            util.runConcurrent(
                [
                    async (): Promise<number> => {
                        throw new Error("boom");
                    }
                ],
                2,
                activeController.signal
            )
        ).rejects.toThrow("boom");

        // 4. When a worker throws a non-cancel error and signal aborts before remaining workers settle, SyncCancelledError wins
        const raceController: AbortController = new AbortController();
        let releaseSlowWorker!: () => void;
        const racePromise: Promise<number[]> = util.runConcurrent(
            [
                async (): Promise<number> => {
                    throw new Error("transient network error");
                },
                async (): Promise<number> => {
                    await new Promise<void>((resolve) => {
                        releaseSlowWorker = resolve;
                    });
                    return 2;
                }
            ],
            2,
            raceController.signal
        );
        await Promise.resolve();
        await Promise.resolve();
        raceController.abort("untrusted-reason");
        releaseSlowWorker();
        await expect(racePromise).rejects.toThrow(SyncCancelledError);

        // 5. When firstError is already a SyncCancelledError and signal is aborted, that instance is preserved
        const customController: AbortController = new AbortController();
        const customCancel: SyncCancelledError = new SyncCancelledError(
            "Custom abort message."
        );
        await expect(
            util.runConcurrent(
                [
                    async (): Promise<number> => {
                        customController.abort();
                        throw customCancel;
                    }
                ],
                2,
                customController.signal
            )
        ).rejects.toBe(customCancel);
    });

    it("exports selective sync ignore constants on module and util facade", () => {
        expect(MAX_IGNORE_COMPILE_WARNINGS).toBe(10);
        expect(MAX_IGNORE_FILE_BYTES).toBe(64 * 1024);
        expect(MAX_IGNORE_PATTERN_LENGTH).toBe(256);
        expect(MAX_IGNORE_PATTERNS).toBe(500);
        expect(VAULTDAV_IGNORE_FILE_PATH).toBe(".vaultdavignore");

        expect(util.MAX_IGNORE_COMPILE_WARNINGS).toBe(10);
        expect(util.MAX_IGNORE_FILE_BYTES).toBe(64 * 1024);
        expect(util.MAX_IGNORE_PATTERN_LENGTH).toBe(256);
        expect(util.MAX_IGNORE_PATTERNS).toBe(500);
        expect(util.VAULTDAV_IGNORE_FILE_PATH).toBe(".vaultdavignore");
    });

    it("compiles ignore patterns with comments, BOM, CRLF/LF, backslashes, NFC, literal !, globs, and regex metacharacters", () => {
        const warnings: string[] = [];
        const matchers: ReadonlyArray<CompiledIgnoreRule> = compileIgnorePatterns(
            [
                "\uFEFF# Leading comment\r\n" +
                    "   \r\n" +
                    "*.pdf\n" +
                    "Assets/\r\n" +
                    "/notes.md\n" +
                    "!Inbox/\n" +
                    "Archive\\2024\\*.zip\n" +
                    "**/temp/**\n" +
                    "a/**/**/b/**\n" +
                    "draft-?.md\n" +
                    "file (1)[draft]+.md\n" +
                    "cafe\u0301/**\n" +
                    "foo***bar.log\n"
            ],
            warnings
        );

        expect(warnings).toEqual([]);
        expect(matchers).toHaveLength(11);
        expect(Object.isFrozen(matchers)).toBe(true);
        for (const rule of matchers) {
            expect(Object.isFrozen(rule)).toBe(true);
            expect(Object.isFrozen(rule.segments)).toBe(true);
        }

        // Unanchored extension wildcard (*.pdf)
        expect(util.isExcludedPath("doc.pdf", ".obsidian", matchers)).toBe(true);
        expect(util.isExcludedPath("a/b/DOC.PDF", ".obsidian", matchers)).toBe(true);
        expect(util.isExcludedPath("dir.pdf/note.md", ".obsidian", matchers)).toBe(true);
        expect(util.isExcludedPath("doc.pdfx", ".obsidian", matchers)).toBe(false);

        // Root-anchored folder rule (Assets/) and prefix-closure
        expect(util.isExcludedPath("Assets", ".obsidian", matchers)).toBe(true);
        expect(util.isExcludedPath("assets/img/a.png", ".obsidian", matchers)).toBe(true);
        expect(util.isExcludedPath("nested/Assets/img.png", ".obsidian", matchers)).toBe(false);

        // Root-anchored file rule (/notes.md)
        expect(util.isExcludedPath("notes.md", ".obsidian", matchers)).toBe(true);
        expect(util.isExcludedPath("sub/notes.md", ".obsidian", matchers)).toBe(false);

        // Literal leading ! (negation is unsupported; supports !Inbox/ convention)
        expect(util.isExcludedPath("!Inbox", ".obsidian", matchers)).toBe(true);
        expect(util.isExcludedPath("!Inbox/todo.md", ".obsidian", matchers)).toBe(true);
        expect(util.isExcludedPath("Inbox/todo.md", ".obsidian", matchers)).toBe(false);

        // Backslash-normalized anchored wildcard (Archive/2024/*.zip)
        expect(util.isExcludedPath("Archive/2024/a.zip", ".obsidian", matchers)).toBe(true);
        expect(util.isExcludedPath("Archive/2024/dir.zip/nested.txt", ".obsidian", matchers)).toBe(true);
        expect(util.isExcludedPath("sub/Archive/2024/a.zip", ".obsidian", matchers)).toBe(false);
        expect(util.isExcludedPath("Archive/2024", ".obsidian", matchers)).toBe(false);

        // Nested double-star globs (**/temp/** and a/**/**/b/**)
        expect(util.isExcludedPath("temp", ".obsidian", matchers)).toBe(true);
        expect(util.isExcludedPath("a/temp", ".obsidian", matchers)).toBe(true);
        expect(util.isExcludedPath("a/temp/x/y", ".obsidian", matchers)).toBe(true);
        expect(util.isExcludedPath("a/b", ".obsidian", matchers)).toBe(true);
        expect(util.isExcludedPath("a/x/y/b", ".obsidian", matchers)).toBe(true);
        expect(util.isExcludedPath("a/x/y/b/z.md", ".obsidian", matchers)).toBe(true);
        expect(util.isExcludedPath("other/a/b", ".obsidian", matchers)).toBe(false);

        // Single-character wildcard (?)
        expect(util.isExcludedPath("draft-1.md", ".obsidian", matchers)).toBe(true);
        expect(util.isExcludedPath("sub/draft-a.md", ".obsidian", matchers)).toBe(true);
        expect(util.isExcludedPath("draft-12.md", ".obsidian", matchers)).toBe(false);
        expect(util.isExcludedPath("draft-.md", ".obsidian", matchers)).toBe(false);

        // Literal regex metacharacters
        expect(util.isExcludedPath("file (1)[draft]+.md", ".obsidian", matchers)).toBe(true);
        expect(util.isExcludedPath("file 1draft+.md", ".obsidian", matchers)).toBe(false);

        // Unicode NFD pattern normalized to NFC matches NFC path
        expect(util.isExcludedPath("caf\u00e9/menu.md", ".obsidian", matchers)).toBe(true);

        // Collapsed consecutive stars inside a segment (foo***bar.log -> foo*bar.log)
        expect(util.isExcludedPath("foo123bar.log", ".obsidian", matchers)).toBe(true);
        expect(util.isExcludedPath("foobar.log", ".obsidian", matchers)).toBe(true);
        expect(util.isExcludedPath("foobaz.log", ".obsidian", matchers)).toBe(false);
    });

    it("enforces prefix-closure across folder and wildcard rules", () => {
        const cases: ReadonlyArray<{
            ancestor: string;
            descendant: string;
            nonMatch: string;
            rule: string;
        }> = [
            {
                ancestor: "Assets",
                descendant: "Assets/sub/pic.png",
                nonMatch: "Assets2/pic.png",
                rule: "Assets"
            },
            {
                ancestor: "Assets",
                descendant: "Assets/sub/pic.png",
                nonMatch: "other/Assets/pic.png",
                rule: "Assets/"
            },
            {
                ancestor: "Assets/sub",
                descendant: "Assets/sub/pic.png",
                nonMatch: "Assets",
                rule: "Assets/*"
            },
            {
                ancestor: "backup.tmp",
                descendant: "backup.tmp/inner.md",
                nonMatch: "backup.tmpx/inner.md",
                rule: "*.tmp"
            },
            {
                ancestor: "deep/backup.tmp",
                descendant: "deep/backup.tmp/sub/inner.md",
                nonMatch: "deep/backup.md",
                rule: "*.tmp"
            }
        ];

        for (const testCase of cases) {
            const matchers: ReadonlyArray<CompiledIgnoreRule> =
                compileIgnorePatterns([testCase.rule]);
            expect(
                util.isExcludedPath(testCase.ancestor, "", matchers),
                `rule=${testCase.rule} ancestor=${testCase.ancestor}`
            ).toBe(true);
            expect(
                util.isExcludedPath(testCase.descendant, "", matchers),
                `rule=${testCase.rule} descendant=${testCase.descendant}`
            ).toBe(true);
            expect(
                util.isExcludedPath(testCase.nonMatch, "", matchers),
                `rule=${testCase.rule} nonMatch=${testCase.nonMatch}`
            ).toBe(false);
        }
    });

    it("enforces rule length, count, warning caps, and rejects control chars, empty slashes, and dots-only traversal", () => {
        const rejectionWarnings: string[] = [];
        const invalidLines: string[] = [
            "/",
            "///",
            "\\\\",
            ".",
            "..",
            "...",
            "safe/../escape.md",
            "safe/./stay.md",
            "safe/.../dots.md",
            "bad\0null.md",
            "bad\tembedded-tab.md",
            "bad\x1fctrl.md",
            "bad\x7fdel.md",
            "a".repeat(MAX_IGNORE_PATTERN_LENGTH + 1),
            "\u0958".repeat(200)
        ];
        // Leading/trailing tabs trim away cleanly, while embedded tabs fail after trimming
        const compiled: ReadonlyArray<CompiledIgnoreRule> = compileIgnorePatterns(
            [invalidLines.join("\n") + "\n\tvalid-trimmed.md\t\n" + "a".repeat(MAX_IGNORE_PATTERN_LENGTH)],
            rejectionWarnings
        );

        expect(compiled).toHaveLength(2);
        expect(util.isExcludedPath("valid-trimmed.md", "", compiled)).toBe(true);
        expect(
            util.isExcludedPath("a".repeat(MAX_IGNORE_PATTERN_LENGTH), "", compiled)
        ).toBe(true);
        expect(rejectionWarnings).toHaveLength(MAX_IGNORE_COMPILE_WARNINGS);

        // Exact 500 rules plus trailing comments/blanks must emit zero truncation warning
        const exactLines: string[] = [];
        for (let i: number = 0; i < MAX_IGNORE_PATTERNS; i += 1) {
            exactLines.push(`rule-${i}.txt`);
        }
        exactLines.push("# trailing comment", "   ");
        const exactWarnings: string[] = [];
        const exactMatchers: ReadonlyArray<CompiledIgnoreRule> =
            compileIgnorePatterns([exactLines.join("\n")], exactWarnings);
        expect(exactMatchers).toHaveLength(MAX_IGNORE_PATTERNS);
        expect(exactWarnings).toEqual([]);

        // Exceeding 500 rules caps at 500 and adds at most one truncation warning beyond rejection warnings
        const overflowLines: string[] = [];
        for (let i: number = 0; i < 15; i += 1) {
            overflowLines.push(`../invalid-${i}`);
        }
        for (let i: number = 0; i < MAX_IGNORE_PATTERNS + 25; i += 1) {
            overflowLines.push(`valid-${i}.bin`);
        }
        const overflowWarnings: string[] = [];
        const overflowMatchers: ReadonlyArray<CompiledIgnoreRule> =
            compileIgnorePatterns([overflowLines.join("\n")], overflowWarnings);
        expect(overflowMatchers).toHaveLength(MAX_IGNORE_PATTERNS);
        expect(overflowWarnings).toHaveLength(MAX_IGNORE_COMPILE_WARNINGS + 1);
        expect(util.isExcludedPath("valid-0.bin", "", overflowMatchers)).toBe(true);
        expect(util.isExcludedPath("valid-499.bin", "", overflowMatchers)).toBe(true);
        expect(util.isExcludedPath("valid-500.bin", "", overflowMatchers)).toBe(false);

        // Cross-chunk 500-rule cap across settings + .vaultdavignore emits at most one truncation warning
        const chunk1Lines: string[] = [];
        for (let i: number = 0; i < MAX_IGNORE_PATTERNS - 2; i += 1) {
            chunk1Lines.push(`settings-${i}.dat`);
        }
        const chunk2Lines: string[] = [
            "file-0.dat",
            "file-1.dat",
            "file-2.dat",
            "file-3.dat"
        ];
        const crossChunkWarnings: string[] = [];
        const crossChunkMatchers: ReadonlyArray<CompiledIgnoreRule> =
            compileIgnorePatterns(
                [chunk1Lines.join("\n"), chunk2Lines.join("\n")],
                crossChunkWarnings
            );
        expect(crossChunkMatchers).toHaveLength(MAX_IGNORE_PATTERNS);
        expect(crossChunkWarnings).toHaveLength(1);
        expect(util.isExcludedPath("file-1.dat", "", crossChunkMatchers)).toBe(true);
        expect(util.isExcludedPath("file-2.dat", "", crossChunkMatchers)).toBe(false);

        // Standalone double-star forms (**, /**, **/**) match every non-empty vault path
        for (const wildcardAll of ["**", "/**", "**/**"]) {
            const allMatchers: ReadonlyArray<CompiledIgnoreRule> =
                compileIgnorePatterns([wildcardAll]);
            expect(allMatchers, `rule=${wildcardAll}`).toHaveLength(1);
            expect(
                util.isExcludedPath("Notes/deep/file.md", "", allMatchers),
                `rule=${wildcardAll}`
            ).toBe(true);
        }
    });

    it("executes wildcard and double-star matching in linear/polynomial time without ReDoS", () => {
        const pathologicalSegmentPattern: string = `${"*a".repeat(40)}*b`;
        const pathologicalPath: string = `${"a".repeat(120)}c`;
        const pathologicalMultiStar: string = `${"**/a/".repeat(20)}**/z`;
        const deepPath: string = `${"a/".repeat(40)}y`;

        const matchers: ReadonlyArray<CompiledIgnoreRule> = compileIgnorePatterns([
            pathologicalSegmentPattern,
            pathologicalMultiStar,
            "**/**/**/**/**/**/target.bin"
        ]);
        expect(matchers).toHaveLength(3);

        const startMs: number = Date.now();
        expect(util.isExcludedPath(pathologicalPath, "", matchers)).toBe(false);
        expect(util.isExcludedPath(deepPath, "", matchers)).toBe(false);
        expect(util.isExcludedPath("x/y/target.bin", "", matchers)).toBe(true);
        const elapsedMs: number = Date.now() - startMs;
        expect(elapsedMs).toBeLessThan(500);
    });

    it("computes deterministic compact ignore rule signatures without exposing user path names", () => {
        expect(computeIgnoreRulesSignature([])).toBe("");

        const rulesA1: ReadonlyArray<CompiledIgnoreRule> = compileIgnorePatterns([
            "PrivateVaultFolder/**\n*.pdf"
        ]);
        const rulesA2: ReadonlyArray<CompiledIgnoreRule> = compileIgnorePatterns([
            "privatevaultfolder/\n*.PDF"
        ]);
        const rulesB: ReadonlyArray<CompiledIgnoreRule> = compileIgnorePatterns([
            "PrivateVaultFolder/**\n*.png"
        ]);
        const rulesUnanchored: ReadonlyArray<CompiledIgnoreRule> =
            compileIgnorePatterns(["PrivateVaultFolder\n*.pdf"]);

        const sigA1: string = computeIgnoreRulesSignature(rulesA1);
        const sigA2: string = computeIgnoreRulesSignature(rulesA2);
        const sigB: string = computeIgnoreRulesSignature(rulesB);
        const sigUnanchored: string =
            computeIgnoreRulesSignature(rulesUnanchored);

        expect(sigA1).toBe(sigA2);
        expect(sigA1).toMatch(/^v1:2:[0-9a-f]{16}$/);
        expect(sigA1.length).toBeLessThanOrEqual(32);
        expect(sigA1.toLowerCase()).not.toContain("private");
        expect(sigA1).not.toBe(sigB);
        expect(sigA1).not.toBe(sigUnanchored);
        expect(util.computeIgnoreRulesSignature(rulesA1)).toBe(sigA1);
    });

    it("preserves mandatory exclusions across custom configDir and empty customMatchers", () => {
        const emptyMatchers: ReadonlyArray<CompiledIgnoreRule> = [];
        expect(util.isExcludedPath(".vaultdavignore", "custom-config", emptyMatchers)).toBe(true);
        expect(util.isExcludedPath(".git/config", "custom-config", emptyMatchers)).toBe(true);
        expect(util.isExcludedPath(".trash/deleted.md", "custom-config", emptyMatchers)).toBe(true);
        expect(util.isExcludedPath("custom-config/workspace.json", "custom-config", emptyMatchers)).toBe(true);
        expect(util.isExcludedPath("custom-config-notes/a.md", "custom-config", emptyMatchers)).toBe(false);
        expect(util.isExcludedPath("node_modules/pkg/index.js", "custom-config", emptyMatchers)).toBe(true);
        expect(util.isExcludedPath("Thumbs.db", "custom-config", emptyMatchers)).toBe(true);
        expect(util.isExcludedPath("desktop.ini", "custom-config", emptyMatchers)).toBe(true);
        expect(util.isExcludedPath("Notes/hello.md", "custom-config", emptyMatchers)).toBe(false);
    });

    it("matches built-in exclusions without splitting when customMatchers is empty and keeps isExcludedNormalizedPath aligned with isExcludedPath", () => {
        const splitSpy = vi.spyOn(String.prototype, "split");
        try {
            expect(
                util.isExcludedNormalizedPath("Notes/Archive/Daily.md", "custom-config")
            ).toBe(false);
            expect(
                util.isExcludedNormalizedPath(
                    "Notes/thumbs.dx/desktop.inx/node_modulex/file.md",
                    "custom-config"
                )
            ).toBe(false);
            expect(
                util.isExcludedNormalizedPath("Notes/THUMBS.DB", "custom-config")
            ).toBe(true);
            expect(
                util.isExcludedNormalizedPath("Sub/Desktop.ini", "custom-config")
            ).toBe(true);
            expect(
                util.isExcludedNormalizedPath("Pkg/NODE_MODULES/a.js", "custom-config")
            ).toBe(true);
            expect(
                util.isExcludedNormalizedPath("Notes/.secret/file.md", "custom-config")
            ).toBe(true);
            expect(
                util.isExcludedNormalizedPath("custom-config/app.json", "custom-config")
            ).toBe(true);
            expect(
                util.isExcludedNormalizedPath(
                    "custom-config-notes/app.json",
                    "custom-config"
                )
            ).toBe(false);
            expect(
                util.isExcludedNormalizedPath("Notes/Daily.md", "custom-config", [])
            ).toBe(false);
            expect(splitSpy).not.toHaveBeenCalled();
        } finally {
            splitSpy.mockRestore();
        }

        const customMatchers: ReadonlyArray<CompiledIgnoreRule> =
            compileIgnorePatterns(["*.pdf"]);
        expect(
            util.isExcludedNormalizedPath(
                "Notes/file.pdf",
                "custom-config",
                customMatchers
            )
        ).toBe(true);
        expect(
            util.isExcludedPath("Notes/file.pdf", "../bad-config", customMatchers)
        ).toBe(true);
    });
});

describe("auto-sync network and battery eligibility probes", () => {
    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it("exports thresholds and eligibility helpers directly and on the util facade", () => {
        expect(LOW_BATTERY_THRESHOLD).toBe(0.15);
        expect(MAX_BATTERY_PROBE_TIMEOUT_MS).toBe(2000);
        expect(util.LOW_BATTERY_THRESHOLD).toBe(LOW_BATTERY_THRESHOLD);
        expect(util.MAX_BATTERY_PROBE_TIMEOUT_MS).toBe(
            MAX_BATTERY_PROBE_TIMEOUT_MS
        );
        expect(util.checkAutoSyncEligibility).toBe(checkAutoSyncEligibility);
        expect(util.checkAutoSyncEligibilitySync).toBe(
            checkAutoSyncEligibilitySync
        );
    });

    it("blocks automatic sync when offline even when both toggles are disabled", async () => {
        const disabledSettings: AutoSyncEligibilitySettings = {
            pauseAutoSyncOnLowBattery: false,
            syncOnlyOnWifi: false
        };
        const offlineNav: NavigatorEnvironmentLike = { onLine: false };
        const expected: AutoSyncEligibility = {
            allowed: false,
            reason: "Device is offline"
        };

        expect(
            checkAutoSyncEligibilitySync(disabledSettings, offlineNav)
        ).toEqual(expected);
        expect(
            await checkAutoSyncEligibility(disabledSettings, offlineNav)
        ).toEqual(expected);
    });

    it("allows automatic sync synchronously when both toggles are disabled and device is not offline", async () => {
        const disabledSettings: AutoSyncEligibilitySettings = {
            pauseAutoSyncOnLowBattery: false,
            syncOnlyOnWifi: false
        };
        const getBatterySpy = vi.fn(
            async (): Promise<BatteryManagerLike> => ({
                charging: false,
                level: 0.02
            })
        );
        const nav: NavigatorEnvironmentLike = {
            connection: { saveData: true, type: "cellular" },
            getBattery: getBatterySpy,
            onLine: true
        };
        const expected: AutoSyncEligibility = { allowed: true, reason: "" };

        expect(checkAutoSyncEligibilitySync(disabledSettings, nav)).toEqual(
            expected
        );
        expect(await checkAutoSyncEligibility(disabledSettings, nav)).toEqual(
            expected
        );
        expect(getBatterySpy).not.toHaveBeenCalled();

        const unknownOnlineNav: NavigatorEnvironmentLike = {};
        expect(
            checkAutoSyncEligibilitySync(disabledSettings, unknownOnlineNav)
        ).toEqual(expected);
    });

    it("enforces syncOnlyOnWifi across metered types, whitespace/case variants, saveData, and iOS/WebKit fallback", async () => {
        const wifiOnlySettings: AutoSyncEligibilitySettings = {
            pauseAutoSyncOnLowBattery: false,
            syncOnlyOnWifi: true
        };

        for (const meteredType of ["bluetooth", "cellular", "none", "wimax"]) {
            const nav: NavigatorEnvironmentLike = {
                connection: { type: meteredType },
                onLine: true
            };
            const expected: AutoSyncEligibility = {
                allowed: false,
                reason: `Network connection is ${meteredType}`
            };
            expect(
                checkAutoSyncEligibilitySync(wifiOnlySettings, nav),
                `sync meteredType=${meteredType}`
            ).toEqual(expected);
            expect(
                await checkAutoSyncEligibility(wifiOnlySettings, nav),
                `async meteredType=${meteredType}`
            ).toEqual(expected);
        }

        expect(
            checkAutoSyncEligibilitySync(wifiOnlySettings, {
                connection: { type: " CELLULAR " },
                onLine: true
            })
        ).toEqual({
            allowed: false,
            reason: "Network connection is cellular"
        });
        expect(
            checkAutoSyncEligibilitySync(wifiOnlySettings, {
                connection: { type: "\tWiMax\n" },
                onLine: true
            })
        ).toEqual({
            allowed: false,
            reason: "Network connection is wimax"
        });

        expect(
            checkAutoSyncEligibilitySync(wifiOnlySettings, {
                connection: { saveData: true, type: "wifi" },
                onLine: true
            })
        ).toEqual({
            allowed: false,
            reason: "Data saver mode is active"
        });
        expect(
            checkAutoSyncEligibilitySync(wifiOnlySettings, {
                connection: { saveData: true },
                onLine: true
            })
        ).toEqual({
            allowed: false,
            reason: "Data saver mode is active"
        });

        for (const allowedType of [
            "wifi",
            "WIFI",
            "ethernet",
            "unknown",
            "other",
            "",
            undefined
        ]) {
            const nav: NavigatorEnvironmentLike = {
                connection:
                    allowedType === undefined ? {} : { type: allowedType },
                onLine: true
            };
            expect(
                checkAutoSyncEligibilitySync(wifiOnlySettings, nav),
                `allowedType=${String(allowedType)}`
            ).toEqual({ allowed: true, reason: "" });
        }

        // iOS / WebKit fallback when navigator.connection is absent
        const webkitNav: NavigatorEnvironmentLike = { onLine: true };
        expect(checkAutoSyncEligibilitySync(wifiOnlySettings, webkitNav)).toEqual(
            { allowed: true, reason: "" }
        );
        expect(
            await checkAutoSyncEligibility(wifiOnlySettings, webkitNav)
        ).toEqual({ allowed: true, reason: "" });
    });

    it("enforces pauseAutoSyncOnLowBattery for data saver, discharging thresholds, charging, and this-binding", async () => {
        const batterySettings: AutoSyncEligibilitySettings = {
            pauseAutoSyncOnLowBattery: true,
            syncOnlyOnWifi: false
        };

        // saveData blocks synchronously without invoking getBattery
        const getBatteryUnused = vi.fn(
            async (): Promise<BatteryManagerLike> => ({
                charging: true,
                level: 1
            })
        );
        expect(
            checkAutoSyncEligibilitySync(batterySettings, {
                connection: { saveData: true },
                getBattery: getBatteryUnused,
                onLine: true
            })
        ).toEqual({
            allowed: false,
            reason: "Data saver mode is active"
        });
        expect(getBatteryUnused).not.toHaveBeenCalled();

        // Missing getBattery resolves synchronously (iOS / WebKit fallback)
        expect(
            checkAutoSyncEligibilitySync(batterySettings, { onLine: true })
        ).toEqual({ allowed: true, reason: "" });
        expect(
            await checkAutoSyncEligibility(batterySettings, { onLine: true })
        ).toEqual({ allowed: true, reason: "" });

        // Present getBattery returns null from sync fast path to request async probe
        const thisCheckingNav: NavigatorEnvironmentLike = {
            getBattery: function (
                this: NavigatorEnvironmentLike
            ): Promise<BatteryManagerLike> {
                if (this !== thisCheckingNav) {
                    throw new TypeError("Illegal invocation");
                }
                return Promise.resolve({
                    charging: false,
                    level: LOW_BATTERY_THRESHOLD
                });
            },
            onLine: true
        };
        expect(
            checkAutoSyncEligibilitySync(batterySettings, thisCheckingNav)
        ).toBeNull();
        expect(
            await checkAutoSyncEligibility(batterySettings, thisCheckingNav)
        ).toEqual({
            allowed: false,
            reason: "Battery level is low"
        });

        // Discharging at 0 blocks; discharging at 0.16 allows; charging at 0.05 allows
        expect(
            await checkAutoSyncEligibility(batterySettings, {
                getBattery: async (): Promise<BatteryManagerLike> => ({
                    charging: false,
                    level: 0
                }),
                onLine: true
            })
        ).toEqual({ allowed: false, reason: "Battery level is low" });

        expect(
            await checkAutoSyncEligibility(batterySettings, {
                getBattery: async (): Promise<BatteryManagerLike> => ({
                    charging: false,
                    level: 0.16
                }),
                onLine: true
            })
        ).toEqual({ allowed: true, reason: "" });

        expect(
            await checkAutoSyncEligibility(batterySettings, {
                getBattery: async (): Promise<BatteryManagerLike> => ({
                    charging: true,
                    level: 0.05
                }),
                onLine: true
            })
        ).toEqual({ allowed: true, reason: "" });

        // Non-Promise synchronous return value from getBattery is wrapped safely
        const nonPromiseNav: NavigatorEnvironmentLike = {
            getBattery: (() => ({
                charging: false,
                level: 0.1
            })) as unknown as () => Promise<BatteryManagerLike>,
            onLine: true
        };
        expect(
            await checkAutoSyncEligibility(batterySettings, nonPromiseNav)
        ).toEqual({ allowed: false, reason: "Battery level is low" });
    });

    it("fails open safely on invalid battery payloads, throws, rejections, getter errors, and probe timeouts with timer cleanup", async () => {
        const bothSettings: AutoSyncEligibilitySettings = {
            pauseAutoSyncOnLowBattery: true,
            syncOnlyOnWifi: true
        };

        const invalidPayloads: unknown[] = [
            null,
            undefined,
            "not-an-object",
            42,
            { charging: false, level: -0.1 },
            { charging: false, level: Number.NaN },
            { charging: false, level: Number.POSITIVE_INFINITY },
            { charging: false, level: Number.NEGATIVE_INFINITY },
            { charging: false, level: "0.05" },
            { charging: "false", level: 0.05 }
        ];
        for (const payload of invalidPayloads) {
            const nav: NavigatorEnvironmentLike = {
                getBattery: async (): Promise<BatteryManagerLike> =>
                    payload as BatteryManagerLike,
                onLine: true
            };
            expect(
                await checkAutoSyncEligibility(bothSettings, nav),
                `payload=${String(payload)}`
            ).toEqual({ allowed: true, reason: "" });
        }

        // Synchronous throw and rejected promise from getBattery
        expect(
            await checkAutoSyncEligibility(bothSettings, {
                getBattery: (): Promise<BatteryManagerLike> => {
                    throw new Error("Battery API blocked");
                },
                onLine: true
            })
        ).toEqual({ allowed: true, reason: "" });

        expect(
            await checkAutoSyncEligibility(bothSettings, {
                getBattery: async (): Promise<BatteryManagerLike> => {
                    throw new Error("Permission denied");
                },
                onLine: true
            })
        ).toEqual({ allowed: true, reason: "" });

        // Throwing property getters on navigator, connection, and battery
        const throwingNav: NavigatorEnvironmentLike = {};
        Object.defineProperty(throwingNav, "onLine", {
            get(): boolean {
                throw new Error("onLine blocked");
            }
        });
        Object.defineProperty(throwingNav, "connection", {
            get(): never {
                throw new Error("connection blocked");
            }
        });
        Object.defineProperty(throwingNav, "getBattery", {
            get(): never {
                throw new Error("getBattery blocked");
            }
        });
        expect(checkAutoSyncEligibilitySync(bothSettings, throwingNav)).toEqual(
            { allowed: true, reason: "" }
        );
        expect(
            await checkAutoSyncEligibility(bothSettings, throwingNav)
        ).toEqual({ allowed: true, reason: "" });

        const throwingConnection: Record<string, unknown> = {};
        Object.defineProperty(throwingConnection, "type", {
            get(): string {
                throw new Error("type blocked");
            }
        });
        Object.defineProperty(throwingConnection, "saveData", {
            get(): boolean {
                throw new Error("saveData blocked");
            }
        });
        expect(
            checkAutoSyncEligibilitySync(bothSettings, {
                connection: throwingConnection,
                onLine: true
            })
        ).toEqual({ allowed: true, reason: "" });

        const throwingBattery: Record<string, unknown> = {};
        Object.defineProperty(throwingBattery, "charging", {
            get(): boolean {
                throw new Error("charging blocked");
            }
        });
        expect(
            await checkAutoSyncEligibility(bothSettings, {
                getBattery: async (): Promise<BatteryManagerLike> =>
                    throwingBattery as unknown as BatteryManagerLike,
                onLine: true
            })
        ).toEqual({ allowed: true, reason: "" });

        const throwingBatteryLevel: Record<string, unknown> = {
            charging: false
        };
        Object.defineProperty(throwingBatteryLevel, "level", {
            get(): number {
                throw new Error("level blocked");
            }
        });
        expect(
            await checkAutoSyncEligibility(bothSettings, {
                getBattery: async (): Promise<BatteryManagerLike> =>
                    throwingBatteryLevel as unknown as BatteryManagerLike,
                onLine: true
            })
        ).toEqual({ allowed: true, reason: "" });

        // Malformed primitive navigator properties fail open safely
        const malformedNav: NavigatorEnvironmentLike = {
            connection: "cellular" as unknown as NavigatorEnvironmentLike["connection"],
            getBattery: "not-a-function" as unknown as NavigatorEnvironmentLike["getBattery"],
            onLine: "false" as unknown as boolean
        };
        expect(checkAutoSyncEligibilitySync(bothSettings, malformedNav)).toEqual({
            allowed: true,
            reason: ""
        });

        // Combined toggles: metered cellular short-circuits synchronously without invoking getBattery;
        // Wi-Fi with prototype-inherited WebIDL getters defers to async battery probe
        const skippedBatterySpy = vi.fn(
            async (): Promise<BatteryManagerLike> => ({
                charging: false,
                level: 0.05
            })
        );
        expect(
            await checkAutoSyncEligibility(bothSettings, {
                connection: { type: "cellular" },
                getBattery: skippedBatterySpy,
                onLine: true
            })
        ).toEqual({
            allowed: false,
            reason: "Network connection is cellular"
        });
        expect(skippedBatterySpy).not.toHaveBeenCalled();

        const webIdlConnectionProto: object = Object.defineProperties(
            {},
            {
                saveData: { get: (): boolean => false },
                type: { get: (): string => "wifi" }
            }
        );
        const webIdlBatteryProto: object = Object.defineProperties(
            {},
            {
                charging: { get: (): boolean => false },
                level: { get: (): number => 0.1 }
            }
        );
        const webIdlNavProto: object = Object.defineProperties(
            {},
            {
                connection: {
                    get: (): unknown => Object.create(webIdlConnectionProto)
                },
                getBattery: {
                    value: async (): Promise<BatteryManagerLike> =>
                        Object.create(webIdlBatteryProto) as BatteryManagerLike
                },
                onLine: { get: (): boolean => true }
            }
        );
        const webIdlNav: NavigatorEnvironmentLike = Object.create(
            webIdlNavProto
        ) as NavigatorEnvironmentLike;
        expect(Object.hasOwn(webIdlNav, "onLine")).toBe(false);
        expect(checkAutoSyncEligibilitySync(bothSettings, webIdlNav)).toBeNull();
        expect(await checkAutoSyncEligibility(bothSettings, webIdlNav)).toEqual({
            allowed: false,
            reason: "Battery level is low"
        });

        // Timeout bounds hung getBattery probes and absorbs late rejections/resolutions cleanly
        vi.useFakeTimers();
        const clearTimeoutSpy = vi.spyOn(window, "clearTimeout");
        let rejectHungBattery: (err: Error) => void = (): void => undefined;
        const hungPromise: Promise<BatteryManagerLike> = new Promise<BatteryManagerLike>(
            (
                _resolve: (value: BatteryManagerLike) => void,
                reject: (reason: Error) => void
            ): void => {
                rejectHungBattery = reject;
            }
        );
        const timeoutCheck: Promise<AutoSyncEligibility> =
            checkAutoSyncEligibility(bothSettings, {
                getBattery: (): Promise<BatteryManagerLike> => hungPromise,
                onLine: true
            });
        await vi.advanceTimersByTimeAsync(MAX_BATTERY_PROBE_TIMEOUT_MS);
        expect(await timeoutCheck).toEqual({ allowed: true, reason: "" });
        expect(clearTimeoutSpy).toHaveBeenCalled();

        // Trigger late rejection after timeout to confirm it is safely caught
        rejectHungBattery(new Error("late battery rejection"));
        await Promise.resolve();

        // Trigger late low-battery resolution after timeout to confirm single settlement
        let resolveLateLowBattery: (battery: BatteryManagerLike) => void =
            (): void => undefined;
        const lateResolveCheck: Promise<AutoSyncEligibility> =
            checkAutoSyncEligibility(bothSettings, {
                getBattery: (): Promise<BatteryManagerLike> =>
                    new Promise<BatteryManagerLike>((resolve) => {
                        resolveLateLowBattery = resolve;
                    }),
                onLine: true
            });
        await vi.advanceTimersByTimeAsync(MAX_BATTERY_PROBE_TIMEOUT_MS);
        expect(await lateResolveCheck).toEqual({ allowed: true, reason: "" });
        resolveLateLowBattery({ charging: false, level: 0.01 });
        await Promise.resolve();

        // Fast settlement clears the timeout immediately
        clearTimeoutSpy.mockClear();
        const fastCheck: Promise<AutoSyncEligibility> =
            checkAutoSyncEligibility(bothSettings, {
                getBattery: async (): Promise<BatteryManagerLike> => ({
                    charging: false,
                    level: 0.1
                }),
                onLine: true
            });
        expect(await fastCheck).toEqual({
            allowed: false,
            reason: "Battery level is low"
        });
        expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
    });

    it("resolves default global navigator safely when nav is omitted or navigator is undefined", async () => {
        const settings: AutoSyncEligibilitySettings = {
            pauseAutoSyncOnLowBattery: false,
            syncOnlyOnWifi: false
        };
        expect(checkAutoSyncEligibilitySync(settings)).toEqual({
            allowed: true,
            reason: ""
        });
        expect(await checkAutoSyncEligibility(settings)).toEqual({
            allowed: true,
            reason: ""
        });

        vi.stubGlobal("navigator", { onLine: false });
        expect(checkAutoSyncEligibilitySync(settings)).toEqual({
            allowed: false,
            reason: "Device is offline"
        });

        vi.stubGlobal("navigator", undefined);
        expect(checkAutoSyncEligibilitySync(settings)).toEqual({
            allowed: true,
            reason: ""
        });
        expect(await checkAutoSyncEligibility(settings)).toEqual({
            allowed: true,
            reason: ""
        });
    });
});

describe("skipped-path diagnostic helpers", () => {
    it("exports constants and helper functions directly and on util, and clamps tracker bounds defensively", () => {
        expect(MAX_SKIPPED_PATH_DISPLAY_LENGTH).toBe(256);
        expect(MAX_SKIPPED_PATH_WARNINGS).toBe(100);
        expect(util.MAX_SKIPPED_PATH_DISPLAY_LENGTH).toBe(
            MAX_SKIPPED_PATH_DISPLAY_LENGTH
        );
        expect(util.MAX_SKIPPED_PATH_WARNINGS).toBe(MAX_SKIPPED_PATH_WARNINGS);
        expect(util.createSkippedPathWarningTracker).toBe(
            createSkippedPathWarningTracker
        );
        expect(util.formatSkippedPathForLog).toBe(formatSkippedPathForLog);
        expect(util.inspectInvalidWebDavHref).toBe(inspectInvalidWebDavHref);
        expect(util.isRawPathExcluded).toBe(isRawPathExcluded);

        const defaultTracker: SkippedPathWarningTracker =
            createSkippedPathWarningTracker();
        expect(defaultTracker).toEqual({
            emitted: 0,
            maxWarnings: MAX_SKIPPED_PATH_WARNINGS,
            omitted: 0
        });
        expect(createSkippedPathWarningTracker(1)).toEqual({
            emitted: 0,
            maxWarnings: 1,
            omitted: 0
        });
        expect(createSkippedPathWarningTracker(25.9)).toEqual({
            emitted: 0,
            maxWarnings: 25,
            omitted: 0
        });
        expect(createSkippedPathWarningTracker(500)).toEqual({
            emitted: 0,
            maxWarnings: MAX_SKIPPED_PATH_WARNINGS,
            omitted: 0
        });
        for (const badMax of [0, 0.5, -1, -100, Number.NaN, Infinity, -Infinity]) {
            expect(
                createSkippedPathWarningTracker(badMax),
                `badMax=${String(badMax)}`
            ).toEqual({
                emitted: 0,
                maxWarnings: MAX_SKIPPED_PATH_WARNINGS,
                omitted: 0
            });
        }
    });

    it("escapes control characters via UTF-16 code units and truncates long paths in formatSkippedPathForLog()", () => {
        expect(formatSkippedPathForLog("")).toBe("");
        expect(formatSkippedPathForLog("Notes/2026:01-café.md")).toBe(
            "Notes/2026:01-café.md"
        );
        expect(
            formatSkippedPathForLog("Notes/a\x00b\x07c\nd\re\tf\x1fg\x7fh.md")
        ).toBe(
            "Notes/a\\u0000b\\u0007c\\u000ad\\u000de\\u0009f\\u001fg\\u007fh.md"
        );

        const exactLimit: string = "a".repeat(MAX_SKIPPED_PATH_DISPLAY_LENGTH);
        expect(formatSkippedPathForLog(exactLimit)).toBe(exactLimit);

        const overLimit: string = `${exactLimit}Z`;
        expect(formatSkippedPathForLog(overLimit)).toBe(`${exactLimit}...`);

        const exactWithEscape: string = `${"x".repeat(MAX_SKIPPED_PATH_DISPLAY_LENGTH - 6)}\x07`;
        expect(formatSkippedPathForLog(exactWithEscape)).toBe(
            `${"x".repeat(MAX_SKIPPED_PATH_DISPLAY_LENGTH - 6)}\\u0007`
        );

        const overAfterEscape: string = `${"x".repeat(MAX_SKIPPED_PATH_DISPLAY_LENGTH - 1)}\x07`;
        expect(formatSkippedPathForLog(overAfterEscape)).toBe(
            `${"x".repeat(MAX_SKIPPED_PATH_DISPLAY_LENGTH - 1)}\\...`
        );
    });

    it("distinguishes excluded raw paths from regular invalid paths in isRawPathExcluded()", () => {
        const matchers: ReadonlyArray<CompiledIgnoreRule> = compileIgnorePatterns([
            "assets/**",
            "*.tmp",
            "café/**"
        ]);

        // Empty or separator-only paths are excluded
        for (const emptyPath of ["", "/", "///", "\\\\"]) {
            expect(isRawPathExcluded(emptyPath), `empty=${emptyPath}`).toBe(true);
        }

        // Default and custom non-dot configDir with strict boundary & fail-closed invalid configDir
        expect(isRawPathExcluded(".obsidian/bad:file.json", ".obsidian")).toBe(true);
        expect(isRawPathExcluded("custom-cfg", "custom-cfg")).toBe(true);
        expect(
            isRawPathExcluded("custom-cfg/nested/bad:file.json", "custom-cfg")
        ).toBe(true);
        expect(
            isRawPathExcluded("CUSTOM-CFG\\nested\\bad:file.json", "custom-cfg")
        ).toBe(true);
        expect(
            isRawPathExcluded("custom-cfg-notes/bad:file.md", "custom-cfg")
        ).toBe(false);
        expect(isRawPathExcluded("Notes/2026:01.md", "../escape")).toBe(true);
        expect(isRawPathExcluded("Notes/2026:01.md", "bad:cfg")).toBe(true);

        // Dot segments (including invalid dot-files) and IGNORED_SEGMENTS_LOWER
        for (const excludedPath of [
            ".",
            "..",
            "...",
            ".git/2026:01",
            ".trash/bad:file.md",
            ".DS_Store",
            ".vaultdavignore",
            "Notes/.hidden:file",
            "node_modules/pkg/bad:name.js",
            "Notes/Thumbs.db",
            "Sub/DESKTOP.INI"
        ]) {
            expect(
                isRawPathExcluded(excludedPath, "custom-cfg", matchers),
                `excluded=${excludedPath}`
            ).toBe(true);
        }

        // Custom ignore rules match raw invalid paths (including NFD -> NFC normalization)
        expect(
            isRawPathExcluded("Assets/2026:01.png", "custom-cfg", matchers)
        ).toBe(true);
        expect(
            isRawPathExcluded("Notes/bad:file.tmp", "custom-cfg", matchers)
        ).toBe(true);
        expect(
            isRawPathExcluded("cafe\u0301/2026:01.md", "custom-cfg", matchers)
        ).toBe(true);

        // Regular invalid paths are NOT intentionally excluded
        for (const invalidUserPath of [
            "Notes/2026:01.md",
            "Notes/trailing.",
            "Folder /note.md",
            " leading.md",
            "Notes/bad\x07.md",
            "Notes/constructor",
            "Notes/__proto__",
            "Notes/prototype"
        ]) {
            expect(
                isRawPathExcluded(invalidUserPath, "custom-cfg", matchers),
                `invalidUserPath=${invalidUserPath}`
            ).toBe(false);
        }
    });

    it("inspects only in-scope direct-child invalid WebDAV hrefs and stays silent for valid, out-of-scope, credentialed, or traversal hrefs", () => {
        // Valid hrefs return null immediately
        expect(
            inspectInvalidWebDavHref(
                "/remote.php/dav/files/alice/Vault/Notes/ok.md",
                "alice",
                "Vault",
                "Notes"
            )
        ).toBeNull();
        expect(
            inspectInvalidWebDavHref(
                "/remote.php/dav/files/alice/Vault/Notes/",
                "alice",
                "Vault",
                "Notes"
            )
        ).toBeNull();

        // In-scope direct-child invalid paths inside remoteBaseDir
        expect(
            inspectInvalidWebDavHref(
                "/remote.php/dav/files/alice/Vault/2026%3A01.md",
                "alice",
                "Vault",
                ""
            )
        ).toBe("2026:01.md");
        expect(
            inspectInvalidWebDavHref(
                "/remote.php/dav/files/alice/Vault/Notes/trailing.",
                "alice",
                "Vault",
                "Notes"
            )
        ).toBe("Notes/trailing.");
        expect(
            inspectInvalidWebDavHref(
                "/remote.php/dav/files/alice/Vault/Notes/bad%07.md",
                "alice",
                "Vault",
                "Notes"
            )
        ).toBe("Notes/bad\x07.md");
        expect(
            inspectInvalidWebDavHref(
                "/remote.php/dav/files/alice/Vault/Notes/raw\x07.md",
                "alice",
                "Vault",
                "Notes"
            )
        ).toBe("Notes/raw\x07.md");
        expect(
            inspectInvalidWebDavHref(
                "/remote.php/dav/files/alice/Vault/Notes/a%2Fb.md",
                "alice",
                "Vault",
                "Notes"
            )
        ).toBe("Notes/a%2Fb.md");
        expect(
            inspectInvalidWebDavHref(
                "/remote.php/dav/files/alice/Vault/Notes/bad%ZZ.md",
                "alice",
                "Vault",
                "Notes"
            )
        ).toBe("Notes/bad%ZZ.md");
        expect(
            inspectInvalidWebDavHref(
                "/remote.php/dav/files/alice/Vault/Notes/constructor",
                "alice",
                "Vault",
                "Notes"
            )
        ).toBe("Notes/constructor");

        // Explicit root remoteBaseDir ("", "/") and subpath Nextcloud URL + case-insensitive parent + NFD->NFC
        expect(
            inspectInvalidWebDavHref(
                "/remote.php/dav/files/alice/2026%3A01.md",
                "alice",
                "",
                ""
            )
        ).toBe("2026:01.md");
        expect(
            inspectInvalidWebDavHref(
                "/remote.php/dav/files/alice/Notes/2026%3A01.md",
                "alice",
                "/",
                "Notes"
            )
        ).toBe("Notes/2026:01.md");
        expect(
            inspectInvalidWebDavHref(
                "https://cloud.example.com/nextcloud/remote.php/dav/files/Alice/vault/cafe%CC%81/2026%3A01.md",
                "alice",
                "Vault",
                "Café"
            )
        ).toBe("café/2026:01.md");

        // Out-of-scope, wrong user, wrong endpoint, credentialed, query/hash, backslash, traversal, non-direct child, invalid inputs
        const rejectedCases: Array<[string, string, string, string]> = [
            ["/remote.php/dav/files/bob/Vault/2026%3A01.md", "alice", "Vault", ""],
            ["/index.php/remote.php/dav/files/alice/Vault/2026%3A01.md", "alice", "Vault", ""],
            ["/public.php/dav/files/alice/Vault/2026%3A01.md", "alice", "Vault", ""],
            ["/status.php/remote.php/dav/files/alice/Vault/2026%3A01.md", "alice", "Vault", ""],
            ["https://alice:secret@cloud.example.com/remote.php/dav/files/alice/Vault/2026%3A01.md", "alice", "Vault", ""],
            ["https://cloud.example.com\x07/remote.php/dav/files/alice/Vault/2026%3A01.md", "alice", "Vault", ""],
            ["ftp://cloud.example.com/remote.php/dav/files/alice/Vault/2026%3A01.md", "alice", "Vault", ""],
            ["//cloud.example.com/remote.php/dav/files/alice/Vault/2026%3A01.md", "alice", "Vault", ""],
            ["remote.php/dav/files/alice/Vault/2026%3A01.md", "alice", "Vault", ""],
            ["/remote.php/dav/files/alice/Vault/2026%3A01.md?download=1", "alice", "Vault", ""],
            ["/remote.php/dav/files/alice/Vault/2026%3A01.md#frag", "alice", "Vault", ""],
            ["/remote.php/dav/files/alice/Vault\\2026%3A01.md", "alice", "Vault", ""],
            ["/remote.php/dav/files/alice/Vault/../2026%3A01.md", "alice", "Vault", ""],
            ["/remote.php/dav/files/alice/Vault/%2e%2e/2026%3A01.md", "alice", "Vault", ""],
            ["/remote.php/dav/files/alice/Vault/Notes/.", "alice", "Vault", "Notes"],
            ["/remote.php/dav/files/alice/Vault/Notes/%20..%20", "alice", "Vault", "Notes"],
            ["/remote.php/dav/files/alice/OtherVault/2026%3A01.md", "alice", "Vault", ""],
            ["/remote.php/dav/files/alice/Vault2/2026%3A01.md", "alice", "Vault", ""],
            ["/remote.php/dav/files/alice/Vault/Notes/Sub/2026%3A01.md", "alice", "Vault", ""],
            ["/remote.php/dav/files/alice/Vault/Other/2026%3A01.md", "alice", "Vault", "Notes"],
            ["/remote.php/dav/files/alice/Vault/Notes%07/2026%3A01.md", "alice", "Vault", "Notes"],
            ["/remote.php/dav/files/alice/Vault/Notes/2026%3A01.md", "", "Vault", "Notes"],
            ["/remote.php/dav/files/alice/Vault/Notes/2026%3A01.md", "alice", "../Vault", "Notes"],
            ["/remote.php/dav/files/alice/Vault/Notes/2026%3A01.md", "alice", "Vault", "../Notes"],
            ["/bad:mount/remote.php/dav/files/alice/Vault/Notes/valid.md", "alice", "Vault", "Notes"],
            ["https://cloud.example.com/bad:mount/remote.php/dav/files/alice/Vault/Notes/valid.md", "alice", "Vault", "Notes"],
            ["\n/remote.php/dav/files/alice/Vault/Notes/valid.md", "alice", "Vault", "Notes"],
            ["/remote.php/dav/files/alice/Vault/Notes/valid.md\n", "alice", "Vault", "Notes"]
        ];
        for (const [href, user, baseDir, queriedDir] of rejectedCases) {
            expect(
                inspectInvalidWebDavHref(href, user, baseDir, queriedDir),
                `href=${href} user=${user} baseDir=${baseDir} queriedDir=${queriedDir}`
            ).toBeNull();
        }
    });

    it("handles non-files /remote.php/dav/ subpaths, empty ports, CR ignore lines, year-9999 conflict round-trips, mtime clamps, Basic auth validation, BiDi escaping, and origin-checked HREFs", () => {
        // Non-files /remote.php/dav/* URL stripping
        expect(
            util.buildNextcloudWebDavBaseUrl(
                "https://cloud.example.com/remote.php/dav/uploads/alice",
                "alice",
                "Vault"
            )
        ).toBe("https://cloud.example.com/remote.php/dav/files/alice/Vault");
        expect(
            util.buildNextcloudWebDavBaseUrl(
                "https://cloud.example.com/nc/remote.php/dav/calendars/alice/",
                "alice",
                "Vault"
            )
        ).toBe("https://cloud.example.com/nc/remote.php/dav/files/alice/Vault");

        // Reject trailing empty port
        expect(() => util.normalizeServerUrl("https://cloud.example.com:")).toThrow(
            /Invalid Nextcloud server URL/i
        );
        expect(() =>
            util.normalizeServerUrl("https://cloud.example.com:/nextcloud")
        ).toThrow(/Invalid Nextcloud server URL/i);

        // Classic CR line endings in .vaultdavignore
        const crWarnings: string[] = [];
        const crRules: ReadonlyArray<CompiledIgnoreRule> = compileIgnorePatterns(
            ["*.pdf\rAssets/"],
            crWarnings
        );
        expect(crWarnings).toEqual([]);
        expect(crRules).toHaveLength(2);
        expect(util.isExcludedPath("report.pdf", "", crRules)).toBe(true);
        expect(util.isExcludedPath("Assets/img.png", "", crRules)).toBe(true);

        // Year > 9999 conflict path falls back cleanly and round-trips; invalid calendar dates rejected
        const extremeConflict: string = util.getConflictPath(
            "Note.md",
            8_640_000_000_000_000
        );
        expect(extremeConflict).toBe("Note.conflict-19700101-000000.md");
        expect(util.parseConflictCopyPath(extremeConflict)).toEqual({
            originalPath: "Note.md",
            timestampUtc: "1970-01-01 00:00:00 UTC"
        });
        expect(
            util.parseConflictCopyPath("Note.conflict-20269999-999999.md")
        ).toBeNull();
        expect(
            util.parseConflictCopyPath("Note.conflict-20260230-120000.md")
        ).toBeNull();
        expect(
            util.parseConflictCopyPath("Note.conflict-20261231-240000.md")
        ).toBeNull();

        // Extreme finite mtimes clamped to avoid scientific notation
        expect(util.toSecondPrecision(1e24)).toBe(0);
        expect(util.toSecondPrecision(1_700_000_000_999)).toBe(
            1_700_000_000_000
        );

        // encodeBasicAuth rejects ':' in username and control characters
        expect(() => util.encodeBasicAuth("ali:ce", "pw")).toThrow();
        expect(() => util.encodeBasicAuth("alice\n", "pw")).toThrow();
        expect(() => util.encodeBasicAuth("alice", "pw\r")).toThrow();

        // BiDi override escaping in formatSkippedPathForLog
        expect(formatSkippedPathForLog("Notes/\u202edoc.md")).toBe(
            "Notes/\\u202edoc.md"
        );
        expect(formatSkippedPathForLog("Notes/\u2066doc.md")).toBe(
            "Notes/\\u2066doc.md"
        );

        // Optional expectedOrigin check on absolute WebDAV hrefs
        expect(
            util.decodeWebDavHref(
                "https://cloud.example.com/remote.php/dav/files/alice/Vault/note.md",
                "alice",
                "Vault",
                "https://cloud.example.com"
            )
        ).toBe("note.md");
        expect(
            util.decodeWebDavHref(
                "https://evil.example.com/remote.php/dav/files/alice/Vault/note.md",
                "alice",
                "Vault",
                "https://cloud.example.com"
            )
        ).toBeNull();
    });

    it("builds standard WebDAV URLs, validates prefix scopes with exact NFC rootSegments, and propagates serverLabel", () => {
        expect(util.buildStandardWebDavBaseUrl).toBe(buildStandardWebDavBaseUrl);
        expect(util.createPrefixWebDavScope).toBe(createPrefixWebDavScope);

        // Nextcloud scope retains discriminated kind: "nextcloud"
        const ncScope: NextcloudWebDavScope | null = createWebDavScope(
            "alice",
            "Notes/Sub"
        );
        expect(ncScope).toEqual({
            baseSegments: ["Notes", "Sub"],
            baseSegmentsLower: ["notes", "sub"],
            kind: "nextcloud",
            normalizedBase: "Notes/Sub",
            normalizedUser: "alice",
            normalizedUserLower: "alice"
        });

        // Bare origin, root-mounted, subpath, and preserved Nextcloud-like paths
        expect(buildStandardWebDavBaseUrl("dav.example.com", "")).toBe(
            "https://dav.example.com"
        );
        expect(buildStandardWebDavBaseUrl("https://dav.example.com/", "")).toBe(
            "https://dav.example.com"
        );
        expect(buildStandardWebDavBaseUrl("https://dav.example.com/", "Vault")).toBe(
            "https://dav.example.com/Vault"
        );
        expect(
            buildStandardWebDavBaseUrl(
                "http://dav.example.com:8080/webdav/team///",
                "My Vault/Notes"
            )
        ).toBe("http://dav.example.com:8080/webdav/team/My%20Vault/Notes");
        expect(
            buildStandardWebDavBaseUrl(
                "https://dav.example.com/remote.php/dav/files/raw/",
                "Vault"
            )
        ).toBe("https://dav.example.com/remote.php/dav/files/raw/Vault");
        expect(
            buildStandardWebDavBaseUrl("https://dav.example.com/my%20dav", "caf\u00e9")
        ).toBe("https://dav.example.com/my%20dav/caf%C3%A9");

        // Pre-URL raw pathname traversal and invalid segment rejections
        for (const badUrl of [
            "https://dav.example.com/.",
            "https://dav.example.com/..",
            "https://dav.example.com/dav/../secret",
            "https://dav.example.com/dav/./secret",
            "https://dav.example.com/dav/%2e%2e/secret",
            "https://dav.example.com/dav/%2f/secret",
            "https://dav.example.com/dav/%5c/secret",
            "https://dav.example.com/dav/%ZZ/secret",
            "https://dav.example.com/dav/%00/secret",
            "https://dav.example.com/dav/bad:seg",
            "https://dav.example.com/dav/trailing.",
            "https://dav.example.com/dav\\secret"
        ]) {
            expect(
                () => buildStandardWebDavBaseUrl(badUrl, "Vault"),
                `badUrl ${badUrl}`
            ).toThrow("Invalid WebDAV server URL");
        }
        expect(() => buildStandardWebDavBaseUrl("https://dav.example.com", "..")).toThrow(
            "Invalid WebDAV remoteBaseDir"
        );
        expect(() =>
            buildStandardWebDavBaseUrl("https://dav.example.com", "a/../b")
        ).toThrow("Invalid WebDAV remoteBaseDir");

        // serverLabel propagates through normalizeServerUrl, parseServerUrl, and resolveBareServerUrl
        expect(() => util.normalizeServerUrl("", "WebDAV server")).toThrow(
            "Invalid WebDAV server URL"
        );
        expect(() =>
            util.normalizeServerUrl("ftp://dav.example.com", "WebDAV server")
        ).toThrow("WebDAV server URL must use HTTP or HTTPS");
        expect(() => util.normalizeServerUrl("ftp:dav.example.com", "WebDAV server")).toThrow(
            "WebDAV server URL must use HTTP or HTTPS"
        );
        expect(() =>
            util.normalizeServerUrl("https://user:pw@dav.example.com", "WebDAV server")
        ).toThrow("WebDAV server URL must not contain embedded credentials");
        expect(() =>
            util.normalizeServerUrl("user:pw@dav.example.com", "WebDAV server")
        ).toThrow("WebDAV server URL must not contain embedded credentials");
        expect(() =>
            util.normalizeServerUrl("https://dav.example.com?a=1", "WebDAV server")
        ).toThrow("WebDAV server URL must not contain query or hash parameters");
        expect(() => util.normalizeServerUrl("dav.example.com:99999", "WebDAV server")).toThrow(
            "Invalid WebDAV server URL"
        );
        expect(() => util.normalizeServerUrl("dav.example.com:0", "WebDAV server")).toThrow(
            "Invalid WebDAV server URL"
        );
        expect(() => util.normalizeServerUrl("singlehost", "WebDAV server")).toThrow(
            "Invalid WebDAV server URL"
        );
        expect(() => util.normalizeServerUrl("https://[invalid", "WebDAV server")).toThrow(
            "Invalid WebDAV server URL"
        );
        expect(() => util.normalizeServerUrl("https://[invalid")).toThrow(
            "Invalid Nextcloud server URL"
        );

        // Prefix scopes: bare origin, root-mounted, subpath, NFC rootSegments
        const bareScope: PrefixWebDavScope | null = createPrefixWebDavScope(
            "https://dav.example.com",
            "Vault"
        );
        expect(bareScope).toEqual({
            baseSegments: ["Vault"],
            baseSegmentsLower: ["vault"],
            kind: "prefix",
            normalizedBase: "Vault",
            rootSegments: []
        });
        const rootOnlyScope: PrefixWebDavScope | null = createPrefixWebDavScope(
            "https://dav.example.com/",
            ""
        );
        expect(rootOnlyScope?.rootSegments).toEqual([]);
        expect(rootOnlyScope?.baseSegments).toEqual([]);

        const nfdRootUrl: string = "https://dav.example.com/Cafe%CC%81/Team";
        const subpathScope: PrefixWebDavScope | null = createPrefixWebDavScope(
            nfdRootUrl,
            "MyVault/Notes"
        );
        expect(subpathScope).toEqual({
            baseSegments: ["MyVault", "Notes"],
            baseSegmentsLower: ["myvault", "notes"],
            kind: "prefix",
            normalizedBase: "MyVault/Notes",
            rootSegments: ["Caf\u00e9", "Team"]
        });

        expect(createPrefixWebDavScope("dav.example.com", "Vault")).toBeNull();
        expect(createPrefixWebDavScope("ftp://dav.example.com/dav", "Vault")).toBeNull();
        expect(createPrefixWebDavScope("https://u:p@dav.example.com/dav", "Vault")).toBeNull();
        expect(createPrefixWebDavScope("https://dav.example.com/dav?x=1", "Vault")).toBeNull();
        expect(createPrefixWebDavScope("https://dav.example.com/dav#h", "Vault")).toBeNull();
        expect(createPrefixWebDavScope("https://dav.example.com/dav\x00", "Vault")).toBeNull();
        expect(createPrefixWebDavScope("https://dav.example.com/dav\\a", "Vault")).toBeNull();
        expect(createPrefixWebDavScope("https://dav.example.com/dav/../x", "Vault")).toBeNull();
        expect(createPrefixWebDavScope("https://dav.example.com/dav", "..")).toBeNull();

        if (bareScope !== null && rootOnlyScope !== null && subpathScope !== null) {
            expect(util.decodeWebDavHrefWithScope("/", rootOnlyScope)).toBe("");
            expect(
                util.decodeWebDavHrefWithScope(
                    "https://dav.example.com/",
                    rootOnlyScope,
                    "https://dav.example.com"
                )
            ).toBe("");
            expect(util.decodeWebDavHrefWithScope("/Vault/", bareScope)).toBe("");
            expect(util.decodeWebDavHrefWithScope("/vault/doc.md", bareScope)).toBe("doc.md");
            expect(
                util.decodeWebDavHrefWithScope(
                    "/Caf%C3%A9/Team/myvault/notes/Page.md",
                    subpathScope
                )
            ).toBe("Page.md");
            expect(
                util.decodeWebDavHrefWithScope(
                    "/Caf%C3%A9/Team/MyVault/Notes/",
                    subpathScope
                )
            ).toBe("");
            // Exact case-sensitive rootSegments enforcement
            expect(
                util.decodeWebDavHrefWithScope(
                    "/Caf%C3%A9/team/MyVault/Notes/Page.md",
                    subpathScope
                )
            ).toBeNull();
            // Index-0 anchoring (cannot appear after an extra leading prefix)
            expect(
                util.decodeWebDavHrefWithScope(
                    "/extra/Caf%C3%A9/Team/MyVault/Notes/Page.md",
                    subpathScope
                )
            ).toBeNull();
            // Out-of-scope prefix, origin mismatch, raw and percent-encoded traversal
            expect(
                util.decodeWebDavHrefWithScope("/Other/MyVault/Notes/Page.md", subpathScope)
            ).toBeNull();
            expect(
                util.decodeWebDavHrefWithScope(
                    "https://evil.example.com/Caf%C3%A9/Team/MyVault/Notes/Page.md",
                    subpathScope,
                    "https://dav.example.com"
                )
            ).toBeNull();
            expect(
                util.decodeWebDavHrefWithScope(
                    "/Caf%C3%A9/Team/MyVault/Notes/../secret.md",
                    subpathScope
                )
            ).toBeNull();
            expect(
                util.decodeWebDavHrefWithScope(
                    "/Caf%C3%A9/Team/MyVault/Notes/%2e%2e/secret.md",
                    subpathScope
                )
            ).toBeNull();
            // Invalid child inspection with prefix scope
            expect(
                util.inspectInvalidWebDavHrefWithScope(
                    "/Caf%C3%A9/Team/MyVault/Notes/bad:name.md",
                    subpathScope,
                    ""
                )
            ).toBe("bad:name.md");
            expect(
                util.inspectInvalidWebDavHrefWithScope(
                    "/Caf%C3%A9/team/MyVault/Notes/bad:name.md",
                    subpathScope,
                    ""
                )
            ).toBeNull();
        }
    });

    it("exports MAX_REMOTE_FILE_ID_LENGTH and validates remote file IDs via normalizeRemoteFileId()", () => {
        expect(MAX_REMOTE_FILE_ID_LENGTH).toBe(64);
        expect(util.MAX_REMOTE_FILE_ID_LENGTH).toBe(64);
        expect(util.normalizeRemoteFileId).toBe(normalizeRemoteFileId);

        expect(normalizeRemoteFileId("12345")).toBe("12345");
        expect(normalizeRemoteFileId("  00012345oc1234567890  ")).toBe(
            "00012345oc1234567890"
        );
        expect(normalizeRemoteFileId("\n\tFile_ID-09AZ\r\n")).toBe(
            "File_ID-09AZ"
        );
        expect(normalizeRemoteFileId("a".repeat(64))).toBe("a".repeat(64));

        for (const invalid of [
            "",
            "   ",
            "a".repeat(65),
            "123 456",
            "123\t456",
            "123\n456",
            "123\x00456",
            "\x07123",
            "123\x1f456",
            "123\x7f456",
            "abc.def",
            "abc/def",
            "abc\\def",
            "../123",
            "123:456",
            "123?foo=1",
            null,
            undefined,
            12345,
            {},
            ["12345"]
        ]) {
            expect(
                normalizeRemoteFileId(invalid),
                `expected invalid file id ${JSON.stringify(invalid)} to return undefined`
            ).toBeUndefined();
        }
    });

    it("sanitizes ConfigSyncOptions strictly via own boolean properties and freezes defaults", () => {
        expect(DEFAULT_CONFIG_SYNC_OPTIONS).toEqual({
            syncConfigAppearance: false,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false
        });
        expect(Object.isFrozen(DEFAULT_CONFIG_SYNC_OPTIONS)).toBe(true);
        expect(util.DEFAULT_CONFIG_SYNC_OPTIONS).toBe(
            DEFAULT_CONFIG_SYNC_OPTIONS
        );
        expect(util.sanitizeConfigSyncOptions).toBe(sanitizeConfigSyncOptions);
        expect(util.hasEnabledConfigSync).toBe(hasEnabledConfigSync);
        expect(util.isConfigDirProtectedRootPath).toBe(
            isConfigDirProtectedRootPath
        );
        expect(util.parseConflictCopyPath).toBe(parseConflictCopyPath);

        for (const malformed of [
            undefined,
            null,
            false,
            true,
            42,
            "true",
            [],
            {},
            {
                syncConfigAppearance: "true",
                syncConfigCoreSettings: 1,
                syncConfigPluginList: {}
            }
        ]) {
            const sanitized: Readonly<ConfigSyncOptions> =
                sanitizeConfigSyncOptions(malformed);
            expect(
                sanitized,
                `expected malformed input ${JSON.stringify(malformed)} to return DEFAULT_CONFIG_SYNC_OPTIONS`
            ).toBe(DEFAULT_CONFIG_SYNC_OPTIONS);
            expect(hasEnabledConfigSync(sanitized)).toBe(false);
        }

        const inherited: Record<string, unknown> = Object.create({
            syncConfigAppearance: true,
            syncConfigCoreSettings: true,
            syncConfigPluginList: true
        }) as Record<string, unknown>;
        expect(sanitizeConfigSyncOptions(inherited)).toBe(
            DEFAULT_CONFIG_SYNC_OPTIONS
        );
        expect(
            hasEnabledConfigSync(inherited as unknown as ConfigSyncOptions)
        ).toBe(false);

        const partial: Readonly<ConfigSyncOptions> = sanitizeConfigSyncOptions({
            syncConfigAppearance: true,
            syncConfigCoreSettings: "yes",
            syncConfigPluginList: false
        });
        expect(partial).toEqual({
            syncConfigAppearance: true,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false
        });
        expect(Object.isFrozen(partial)).toBe(true);
        expect(hasEnabledConfigSync(partial)).toBe(true);
    });

    it("preserves full <configDir> exclusion when config sync is omitted, disabled, malformed, or prototype-polluted", () => {
        const inheritedEnabled: ConfigSyncOptions = Object.create({
            syncConfigAppearance: true,
            syncConfigCoreSettings: true,
            syncConfigPluginList: true
        }) as ConfigSyncOptions;
        const disabledVariants: ReadonlyArray<ConfigSyncOptions | undefined> = [
            undefined,
            DEFAULT_CONFIG_SYNC_OPTIONS,
            {
                syncConfigAppearance: false,
                syncConfigCoreSettings: false,
                syncConfigPluginList: false
            },
            {
                syncConfigAppearance: "true" as unknown as boolean,
                syncConfigCoreSettings: 1 as unknown as boolean,
                syncConfigPluginList: {} as unknown as boolean
            },
            inheritedEnabled
        ];
        const sampleConfigPaths: ReadonlyArray<string> = [
            ".obsidian",
            ".obsidian/appearance.json",
            ".obsidian/themes",
            ".obsidian/themes/Minimal/theme.css",
            ".obsidian/snippets/custom.css",
            ".obsidian/app.json",
            ".obsidian/core-plugins.json",
            ".obsidian/hotkeys.json",
            ".obsidian/community-plugins.json",
            ".obsidian/appearance.conflict-20261219-120000.json"
        ];
        for (const variant of disabledVariants) {
            for (const candidate of sampleConfigPaths) {
                expect(
                    isExcludedPath(candidate, ".obsidian", undefined, variant),
                    `isExcludedPath(${candidate}) must exclude when disabled`
                ).toBe(true);
                expect(
                    isExcludedNormalizedPath(
                        candidate,
                        ".obsidian",
                        undefined,
                        variant
                    ),
                    `isExcludedNormalizedPath(${candidate}) must exclude when disabled`
                ).toBe(true);
                expect(
                    isRawPathExcluded(
                        candidate,
                        ".obsidian",
                        undefined,
                        variant
                    ),
                    `isRawPathExcluded(${candidate}) must exclude when disabled`
                ).toBe(true);
            }
        }
    });

    it("allowlists only enabled opt-in config categories, dynamic/nested configDir, root conflict copies, and respects customMatchers", () => {
        const appearanceOnly: ConfigSyncOptions = {
            syncConfigAppearance: true,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false
        };
        const coreOnly: ConfigSyncOptions = {
            syncConfigAppearance: false,
            syncConfigCoreSettings: true,
            syncConfigPluginList: false
        };
        const pluginListOnly: ConfigSyncOptions = {
            syncConfigAppearance: false,
            syncConfigCoreSettings: false,
            syncConfigPluginList: true
        };
        const allEnabled: ConfigSyncOptions = {
            syncConfigAppearance: true,
            syncConfigCoreSettings: true,
            syncConfigPluginList: true
        };

        for (const configDir of [
            ".obsidian",
            ".obsidian-mobile",
            "configs/obsidian"
        ]) {
            const configDirLower: string = configDir.toLowerCase();
            // Appearance allowlist
            for (const rel of [
                "",
                "appearance.json",
                "APPEARANCE.JSON",
                "appearance.conflict-20261219-120000.json",
                "appearance.conflict-20261219-120000-2.json",
                "themes",
                "themes/Minimal/theme.css",
                "themes/Minimal/theme.conflict-20261219-120000.css",
                "snippets",
                "snippets/custom.css",
                "snippets/nested/a.css"
            ]) {
                const fullPath: string = rel === "" ? configDir : `${configDir}/${rel}`;
                expect(
                    isExcludedPath(fullPath, configDir, undefined, appearanceOnly),
                    `appearanceOnly should allow ${fullPath}`
                ).toBe(false);
                expect(
                    isExcludedNormalizedPath(
                        fullPath,
                        configDirLower,
                        undefined,
                        appearanceOnly
                    ),
                    `normalized appearanceOnly should allow ${fullPath}`
                ).toBe(false);
                expect(
                    isRawPathExcluded(fullPath, configDir, undefined, appearanceOnly),
                    `raw appearanceOnly should allow ${fullPath}`
                ).toBe(false);
            }
            // Appearance-only must still exclude core and plugin-list files
            for (const rel of [
                "app.json",
                "core-plugins.json",
                "hotkeys.json",
                "hotkeys.conflict-20261219-120000.json",
                "community-plugins.json",
                "community-plugins.conflict-20261219-120000.json"
            ]) {
                expect(
                    isExcludedPath(
                        `${configDir}/${rel}`,
                        configDir,
                        undefined,
                        appearanceOnly
                    ),
                    `appearanceOnly must exclude ${configDir}/${rel}`
                ).toBe(true);
            }

            // Core settings allowlist
            for (const rel of [
                "",
                "app.json",
                "app.conflict-20261219-120000.json",
                "core-plugins.json",
                "core-plugins.conflict-20261219-120000.json",
                "hotkeys.json",
                "hotkeys.conflict-20261219-120000.json"
            ]) {
                const fullPath: string = rel === "" ? configDir : `${configDir}/${rel}`;
                expect(
                    isExcludedPath(fullPath, configDir, undefined, coreOnly),
                    `coreOnly should allow ${fullPath}`
                ).toBe(false);
            }
            expect(
                isExcludedPath(
                    `${configDir}/appearance.json`,
                    configDir,
                    undefined,
                    coreOnly
                )
            ).toBe(true);
            expect(
                isExcludedPath(
                    `${configDir}/community-plugins.json`,
                    configDir,
                    undefined,
                    coreOnly
                )
            ).toBe(true);

            // Community plugin list allowlist
            for (const rel of [
                "",
                "community-plugins.json",
                "community-plugins.conflict-20261219-120000.json"
            ]) {
                const fullPath: string = rel === "" ? configDir : `${configDir}/${rel}`;
                expect(
                    isExcludedPath(
                        fullPath,
                        configDir,
                        undefined,
                        pluginListOnly
                    ),
                    `pluginListOnly should allow ${fullPath}`
                ).toBe(false);
            }
            expect(
                isExcludedPath(
                    `${configDir}/appearance.json`,
                    configDir,
                    undefined,
                    pluginListOnly
                )
            ).toBe(true);
            expect(
                isExcludedPath(
                    `${configDir}/app.json`,
                    configDir,
                    undefined,
                    pluginListOnly
                )
            ).toBe(true);

            // Custom ignore rules override opt-in allowlist
            const customRules: ReadonlyArray<CompiledIgnoreRule> =
                compileIgnorePatterns([
                    `${configDir}/snippets/local-only.css`,
                    `${configDir}/hotkeys.json`
                ]);
            expect(
                isExcludedPath(
                    `${configDir}/snippets/local-only.css`,
                    configDir,
                    customRules,
                    allEnabled
                )
            ).toBe(true);
            expect(
                isExcludedPath(
                    `${configDir}/snippets/shared.css`,
                    configDir,
                    customRules,
                    allEnabled
                )
            ).toBe(false);
            expect(
                isExcludedPath(
                    `${configDir}/hotkeys.json`,
                    configDir,
                    customRules,
                    allEnabled
                )
            ).toBe(true);
            const blockWholeConfigDir: ReadonlyArray<CompiledIgnoreRule> =
                compileIgnorePatterns([`${configDir}/**`]);
            expect(
                isExcludedPath(configDir, configDir, blockWholeConfigDir, allEnabled)
            ).toBe(true);
            expect(
                isExcludedPath(
                    `${configDir}/appearance.json`,
                    configDir,
                    blockWholeConfigDir,
                    allEnabled
                )
            ).toBe(true);
        }

        // Nested non-dot parent directory remains visible alongside nested configDir
        expect(
            isExcludedPath("configs", "configs/obsidian", undefined, allEnabled)
        ).toBe(false);
        expect(
            isExcludedPath(
                "configs/notes.md",
                "configs/obsidian",
                undefined,
                allEnabled
            )
        ).toBe(false);
    });

    it("enforces immutable hard-denylist, conflict-copy bounds, and safe configDir checks even when all toggles are enabled", () => {
        const allEnabled: ConfigSyncOptions = {
            syncConfigAppearance: true,
            syncConfigCoreSettings: true,
            syncConfigPluginList: true
        };
        const hardDeniedPaths: ReadonlyArray<string> = [
            ".obsidian/plugins",
            ".obsidian/PLUGINS",
            ".obsidian/plugins/vaultdav/data.json",
            ".obsidian/plugins/vaultdav/sync-state.json",
            ".obsidian/plugins/vaultdav/sync-history.json",
            ".obsidian/plugins/other-plugin/data.json",
            ".obsidian/plugins/other-plugin/main.js",
            ".obsidian/workspace.json",
            ".obsidian/WORKSPACE.JSON",
            ".obsidian/workspace-mobile.json",
            ".obsidian/workspaces.json",
            ".obsidian/workspace.conflict-20261219-120000.json",
            ".obsidian/workspace-mobile.conflict-20261219-120000.json",
            ".obsidian/workspaces.conflict-20261219-120000.json",
            ".obsidian/appearance.conflict-20261219-120000.conflict-20261219-120001.json",
            ".obsidian/appearance.conflict-20260230-120000.json",
            ".obsidian/appearance.conflict-notadate.json",
            ".obsidian/plugins.conflict-20261219-120000.json",
            ".obsidian/appearance.json.bak",
            ".obsidian/appearance.json/nested.json",
            ".obsidian/themes2/x.css",
            ".obsidian/snippets2/x.css",
            ".obsidian/graph.json",
            ".obsidian/daily-notes.json",
            ".obsidian/.DS_Store",
            ".obsidian/.git/config",
            ".obsidian/.trash/appearance.json",
            ".obsidian/snippets/.hidden.css",
            ".obsidian/themes/.git/config",
            ".obsidian/themes/MyTheme/node_modules/a.js",
            ".obsidian/themes/MyTheme/Thumbs.db",
            ".obsidian/snippets/desktop.ini",
            ".obsidian-backup/appearance.json",
            ".obsidian/snippets/../plugins/vaultdav/data.json",
            ".obsidian/themes/../../secret.md"
        ];
        for (const denied of hardDeniedPaths) {
            expect(
                isExcludedPath(denied, ".obsidian", undefined, allEnabled),
                `isExcludedPath(${denied}) must stay excluded`
            ).toBe(true);
            expect(
                isRawPathExcluded(denied, ".obsidian", undefined, allEnabled),
                `isRawPathExcluded(${denied}) must stay excluded`
            ).toBe(true);
        }

        // Invalid/unsafe configDir values fail closed even when all flags are true
        for (const unsafeConfigDir of [
            ".git",
            ".svn",
            ".trash",
            ".ds_store",
            "node_modules",
            "Thumbs.db",
            "desktop.ini",
            "configs/.git",
            ".hidden/obsidian",
            ".hidden/nested/obsidian",
            "..",
            "."
        ]) {
            expect(
                isExcludedNormalizedPath(
                    `${unsafeConfigDir.toLowerCase()}/appearance.json`,
                    unsafeConfigDir.toLowerCase(),
                    undefined,
                    allEnabled
                ),
                `unsafe configDir ${unsafeConfigDir} must fail closed`
            ).toBe(true);
            expect(
                isExcludedPath(
                    `${unsafeConfigDir}/appearance.json`,
                    unsafeConfigDir,
                    undefined,
                    allEnabled
                ),
                `isExcludedPath with unsafe configDir ${unsafeConfigDir} must fail closed`
            ).toBe(true);
        }

        // Raw-path check emits warnings on invalid paths under allowlisted folders but stays silent under plugins/
        expect(
            isRawPathExcluded(
                ".obsidian/snippets/bad:name.css",
                ".obsidian",
                undefined,
                allEnabled
            )
        ).toBe(false);
        expect(
            isRawPathExcluded(
                ".obsidian/themes/MyTheme/bad:name.css",
                ".obsidian",
                undefined,
                allEnabled
            )
        ).toBe(false);
        expect(
            isRawPathExcluded(
                ".obsidian/plugins/bad:plugin/data.json",
                ".obsidian",
                undefined,
                allEnabled
            )
        ).toBe(true);
        expect(
            isRawPathExcluded(
                ".obsidian/snippets/.bad:hidden.css",
                ".obsidian",
                undefined,
                allEnabled
            )
        ).toBe(true);
    });

    it("computes distinct regex-compliant ignore signatures for ConfigSyncOptions and guards protected config roots", () => {
        const signatureRegex: RegExp = /^[a-z0-9:_-]{1,64}$/;
        const customRules: ReadonlyArray<CompiledIgnoreRule> =
            compileIgnorePatterns(["Assets/**", "*.pdf"]);

        // Disabled options preserve exact legacy "" / v1: format
        expect(computeIgnoreRulesSignature([])).toBe("");
        expect(
            computeIgnoreRulesSignature([], DEFAULT_CONFIG_SYNC_OPTIONS)
        ).toBe("");
        const v1Sig: string = computeIgnoreRulesSignature(customRules);
        expect(v1Sig.startsWith("v1:2:")).toBe(true);
        expect(
            computeIgnoreRulesSignature(
                customRules,
                DEFAULT_CONFIG_SYNC_OPTIONS
            )
        ).toBe(v1Sig);

        // Every non-zero bitmask produces a unique regex-valid v2:c<mask> signature
        const seenEmptySigs: Set<string> = new Set<string>();
        const seenCustomSigs: Set<string> = new Set<string>();
        for (let mask: number = 1; mask <= 7; mask += 1) {
            const opts: ConfigSyncOptions = {
                syncConfigAppearance: (mask & 1) !== 0,
                syncConfigCoreSettings: (mask & 2) !== 0,
                syncConfigPluginList: (mask & 4) !== 0
            };
            const emptySig: string = computeIgnoreRulesSignature([], opts);
            const customSig: string = computeIgnoreRulesSignature(
                customRules,
                opts
            );
            expect(emptySig.startsWith(`v2:c${mask}:0:`)).toBe(true);
            expect(customSig.startsWith(`v2:c${mask}:2:`)).toBe(true);
            expect(signatureRegex.test(emptySig)).toBe(true);
            expect(signatureRegex.test(customSig)).toBe(true);
            expect(emptySig).not.toBe(customSig);
            seenEmptySigs.add(emptySig);
            seenCustomSigs.add(customSig);
        }
        expect(seenEmptySigs.size).toBe(7);
        expect(seenCustomSigs.size).toBe(7);

        // Protected config root checks
        const enabled: ConfigSyncOptions = {
            syncConfigAppearance: true,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false
        };
        expect(
            isConfigDirProtectedRootPath(".obsidian", ".obsidian", enabled)
        ).toBe(true);
        expect(
            isConfigDirProtectedRootPath(".OBSIDIAN", ".obsidian", enabled)
        ).toBe(true);
        expect(
            isConfigDirProtectedRootPath(
                ".obsidian/themes",
                ".obsidian",
                enabled
            )
        ).toBe(false);
        expect(
            isConfigDirProtectedRootPath(
                ".obsidian",
                ".obsidian",
                DEFAULT_CONFIG_SYNC_OPTIONS
            )
        ).toBe(false);
        expect(
            isConfigDirProtectedRootPath("", ".obsidian", enabled)
        ).toBe(false);
        expect(
            isConfigDirProtectedRootPath(".obsidian", "", enabled)
        ).toBe(false);
        expect(
            isConfigDirProtectedRootPath(
                "configs",
                "configs/obsidian",
                enabled
            )
        ).toBe(true);
        expect(
            isConfigDirProtectedRootPath(
                "configs/obsidian",
                "configs/obsidian",
                enabled
            )
        ).toBe(true);
        expect(
            isConfigDirProtectedRootPath("config", "configs/obsidian", enabled)
        ).toBe(false);
        expect(
            isConfigDirProtectedRootPath(
                "configs/obsidian/snippets",
                "configs/obsidian",
                enabled
            )
        ).toBe(false);
    });

    it("builds root-anchored ignore patterns with buildIgnorePatternForPath() and rejects invalid, excluded, wildcard, or oversized paths", () => {
        expect(util.buildIgnorePatternForPath).toBe(buildIgnorePatternForPath);

        // Root files, nested files, folders, and #-prefixed names
        expect(util.buildIgnorePatternForPath("note.md", false, ".obsidian")).toBe(
            "/note.md"
        );
        expect(
            util.buildIgnorePatternForPath("Projects/Plan.md", false, ".obsidian")
        ).toBe("/Projects/Plan.md");
        expect(util.buildIgnorePatternForPath("Projects", true, ".obsidian")).toBe(
            "/Projects/**"
        );
        expect(
            util.buildIgnorePatternForPath("Projects/Archive", true, ".obsidian")
        ).toBe("/Projects/Archive/**");
        expect(
            util.buildIgnorePatternForPath("#inbox.md", false, ".obsidian")
        ).toBe("/#inbox.md");
        expect(
            util.buildIgnorePatternForPath("#Archive", true, ".obsidian")
        ).toBe("/#Archive/**");
        expect(
            util.buildIgnorePatternForPath("Cafe\u0301/note.md", false, ".obsidian")
        ).toBe("/Caf\u00e9/note.md");

        // Compiled patterns anchor at vault root and do not treat #-prefixed paths as comments
        const rootFileWarnings: string[] = [];
        const rootFileMatchers: ReadonlyArray<CompiledIgnoreRule> =
            compileIgnorePatterns(
                [util.buildIgnorePatternForPath("note.md", false, ".obsidian")],
                rootFileWarnings
            );
        expect(rootFileWarnings).toEqual([]);
        expect(rootFileMatchers).toHaveLength(1);
        expect(rootFileMatchers[0]?.anchored).toBe(true);
        expect(isExcludedPath("note.md", ".obsidian", rootFileMatchers)).toBe(true);
        expect(isExcludedPath("sub/note.md", ".obsidian", rootFileMatchers)).toBe(
            false
        );

        const hashWarnings: string[] = [];
        const hashMatchers: ReadonlyArray<CompiledIgnoreRule> =
            compileIgnorePatterns(
                [
                    util.buildIgnorePatternForPath("#inbox.md", false, ".obsidian"),
                    util.buildIgnorePatternForPath("#Archive", true, ".obsidian")
                ],
                hashWarnings
            );
        expect(hashWarnings).toEqual([]);
        expect(hashMatchers).toHaveLength(2);
        expect(isExcludedPath("#inbox.md", ".obsidian", hashMatchers)).toBe(true);
        expect(isExcludedPath("nested/#inbox.md", ".obsidian", hashMatchers)).toBe(
            false
        );
        expect(isExcludedPath("#Archive", ".obsidian", hashMatchers)).toBe(true);
        expect(
            isExcludedPath("#Archive/sub/file.md", ".obsidian", hashMatchers)
        ).toBe(true);
        expect(
            isExcludedPath("nested/#Archive/file.md", ".obsidian", hashMatchers)
        ).toBe(false);

        const folderMatchers: ReadonlyArray<CompiledIgnoreRule> =
            compileIgnorePatterns([
                util.buildIgnorePatternForPath("Projects/Sub", true, ".obsidian")
            ]);
        expect(isExcludedPath("Projects/Sub", ".obsidian", folderMatchers)).toBe(
            true
        );
        expect(
            isExcludedPath("Projects/Sub/a.md", ".obsidian", folderMatchers)
        ).toBe(true);
        expect(
            isExcludedPath("Other/Projects/Sub/a.md", ".obsidian", folderMatchers)
        ).toBe(false);
        expect(
            isExcludedPath("Projects/Sub2/a.md", ".obsidian", folderMatchers)
        ).toBe(false);

        // Opt-in configSyncOptions allows allowlisted config files while still rejecting denied ones
        const appearanceSync: ConfigSyncOptions = {
            syncConfigAppearance: true,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false
        };
        expect(
            util.buildIgnorePatternForPath(
                ".obsidian/appearance.json",
                false,
                ".obsidian",
                appearanceSync
            )
        ).toBe("/.obsidian/appearance.json");
        expect(() =>
            util.buildIgnorePatternForPath(
                ".obsidian/plugins/vaultdav/data.json",
                false,
                ".obsidian",
                appearanceSync
            )
        ).toThrow();

        // Boundary length checks: 256 allowed, 257 rejected
        const exactFile: string = "a".repeat(MAX_IGNORE_PATTERN_LENGTH - 1);
        expect(
            util.buildIgnorePatternForPath(exactFile, false, ".obsidian")
        ).toBe(`/${exactFile}`);
        const exactDir: string = "a".repeat(MAX_IGNORE_PATTERN_LENGTH - 4);
        expect(
            util.buildIgnorePatternForPath(exactDir, true, ".obsidian")
        ).toBe(`/${exactDir}/**`);
        expect(() =>
            util.buildIgnorePatternForPath(
                "a".repeat(MAX_IGNORE_PATTERN_LENGTH),
                false,
                ".obsidian"
            )
        ).toThrow();
        expect(() =>
            util.buildIgnorePatternForPath(
                "a".repeat(MAX_IGNORE_PATTERN_LENGTH - 3),
                true,
                ".obsidian"
            )
        ).toThrow();

        // Rejects empty, invalid, control-char, traversal, excluded, custom configDir, and wildcard paths
        for (const badPath of [
            "",
            "/",
            "   ",
            ".",
            "..",
            "../secret.md",
            "folder/../secret.md",
            "bad\0name.md",
            "bad\nname.md",
            "bad:name.md",
            ".obsidian",
            ".obsidian/app.json",
            ".git/config",
            ".hidden.md",
            "node_modules/pkg.js",
            "Thumbs.db",
            "desktop.ini",
            "notes/*.md",
            "notes/file?.md",
            "star*/sub"
        ]) {
            expect(
                () => util.buildIgnorePatternForPath(badPath, false, ".obsidian"),
                `expected rejection for file path "${badPath}"`
            ).toThrow();
            expect(
                () => util.buildIgnorePatternForPath(badPath, true, ".obsidian"),
                `expected rejection for directory path "${badPath}"`
            ).toThrow();
        }
        expect(() =>
            util.buildIgnorePatternForPath("custom-cfg/app.json", false, "custom-cfg")
        ).toThrow();
        expect(() =>
            util.buildIgnorePatternForPath("custom-cfg", true, "custom-cfg")
        ).toThrow();
        expect(() =>
            util.buildIgnorePatternForPath("note.md", false, "../bad-config")
        ).toThrow();
    });

    it("validates raw Nextcloud server pathnames pre-parse, exposes assertSafeRawServerPathname, and collapses duplicate slashes", () => {
        expect(util.assertSafeRawServerPathname).toBe(assertSafeRawServerPathname);

        expect(
            assertSafeRawServerPathname("https://cloud.example.com//nextcloud//sub/")
        ).toEqual(["nextcloud", "sub"]);
        expect(
            assertSafeRawServerPathname("https://cloud.example.com")
        ).toEqual([]);
        expect(() => assertSafeRawServerPathname("not-a-url")).toThrow(
            "Invalid Nextcloud server URL"
        );

        for (const badUrl of [
            "https://cloud.example.com/.",
            "https://cloud.example.com/..",
            "https://cloud.example.com/nc/../secret",
            "https://cloud.example.com/nc/./secret",
            "https://cloud.example.com/nc/%2e%2e/secret",
            "https://cloud.example.com/nc/%2f/secret",
            "https://cloud.example.com/nc/%5c/secret",
            "https://cloud.example.com/nc/%ZZ/secret",
            "https://cloud.example.com/nc/%00/secret",
            "https://cloud.example.com/nc/bad:seg",
            "https://cloud.example.com/nc/trailing.",
            "https://cloud.example.com/nc/__proto__"
        ]) {
            expect(
                () => util.buildNextcloudWebDavBaseUrl(badUrl, "alice", "Vault"),
                `Nextcloud badUrl ${badUrl}`
            ).toThrow("Invalid Nextcloud server URL");
        }

        expect(
            util.buildNextcloudWebDavBaseUrl(
                "https://cloud.example.com//nextcloud///sub//",
                "alice",
                "Vault"
            )
        ).toBe(
            "https://cloud.example.com/nextcloud/sub/remote.php/dav/files/alice/Vault"
        );
        expect(
            util.buildNextcloudWebDavBaseUrl(
                "https://cloud.example.com//nc//remote.php//dav//files//alice//",
                "alice",
                "Vault"
            )
        ).toBe("https://cloud.example.com/nc/remote.php/dav/files/alice/Vault");
        expect(
            buildStandardWebDavBaseUrl(
                "https://dav.example.com//webdav///team///",
                "Vault"
            )
        ).toBe("https://dav.example.com/webdav/team/Vault");
    });

    it("always protects strict ancestors of a nested configDir in isConfigDirProtectedRootPath regardless of configSyncOptions", () => {
        expect(
            isConfigDirProtectedRootPath(
                "configs",
                "configs/obsidian",
                DEFAULT_CONFIG_SYNC_OPTIONS
            )
        ).toBe(true);
        expect(
            isConfigDirProtectedRootPath("CONFIGS", "configs/obsidian")
        ).toBe(true);
        expect(
            isConfigDirProtectedRootPath(
                "configs/sub",
                "configs/sub/obsidian",
                DEFAULT_CONFIG_SYNC_OPTIONS
            )
        ).toBe(true);
        expect(
            isConfigDirProtectedRootPath(
                "configs/obsidian",
                "configs/obsidian",
                DEFAULT_CONFIG_SYNC_OPTIONS
            )
        ).toBe(false);
        expect(
            isConfigDirProtectedRootPath(
                "config",
                "configs/obsidian",
                DEFAULT_CONFIG_SYNC_OPTIONS
            )
        ).toBe(false);
    });

    it("prioritizes SyncCancelledError over earlier worker errors in runConcurrent", async () => {
        const customCancel: SyncCancelledError = new SyncCancelledError(
            "Worker cancelled."
        );
        let releaseSecond!: () => void;
        const noSignalPromise: Promise<number[]> = util.runConcurrent(
            [
                async (): Promise<number> => {
                    throw new Error("earlier network error");
                },
                async (): Promise<number> => {
                    await new Promise<void>((resolve) => {
                        releaseSecond = resolve;
                    });
                    throw customCancel;
                }
            ],
            2
        );
        await Promise.resolve();
        await Promise.resolve();
        releaseSecond();
        await expect(noSignalPromise).rejects.toBe(customCancel);

        const controller: AbortController = new AbortController();
        const signalCancel: SyncCancelledError = new SyncCancelledError(
            "Specific cancel instance."
        );
        let releaseSignalWorker!: () => void;
        const withSignalPromise: Promise<number[]> = util.runConcurrent(
            [
                async (): Promise<number> => {
                    throw new Error("earlier error");
                },
                async (): Promise<number> => {
                    await new Promise<void>((resolve) => {
                        releaseSignalWorker = resolve;
                    });
                    throw signalCancel;
                }
            ],
            2,
            controller.signal
        );
        await Promise.resolve();
        await Promise.resolve();
        controller.abort();
        releaseSignalWorker();
        await expect(withSignalPromise).rejects.toBe(signalCancel);
    });

    it("supports root-mounted absolute WebDAV hrefs without trailing slash and optional NextcloudWebDavScope.prefixSegments", () => {
        const rootOnlyScope: PrefixWebDavScope | null = createPrefixWebDavScope(
            "https://dav.example.com",
            ""
        );
        expect(rootOnlyScope).not.toBeNull();
        if (rootOnlyScope !== null) {
            expect(
                util.decodeWebDavHrefWithScope(
                    "https://dav.example.com",
                    rootOnlyScope,
                    "https://dav.example.com"
                )
            ).toBe("");
            expect(
                util.decodeWebDavHrefWithScope(
                    "https://dav.example.com:8443",
                    rootOnlyScope,
                    "https://dav.example.com:8443"
                )
            ).toBe("");
            expect(
                util.decodeWebDavHrefWithScope(
                    "https://evil.example.com",
                    rootOnlyScope,
                    "https://dav.example.com"
                )
            ).toBeNull();
            expect(
                util.decodeWebDavHrefWithScope(
                    "https://user:pw@dav.example.com",
                    rootOnlyScope,
                    "https://dav.example.com"
                )
            ).toBeNull();
            expect(
                util.decodeWebDavHrefWithScope(
                    "https://dav.example.com?a=1",
                    rootOnlyScope,
                    "https://dav.example.com"
                )
            ).toBeNull();
            expect(
                util.decodeWebDavHrefWithScope(
                    "https://dav.example.com#frag",
                    rootOnlyScope,
                    "https://dav.example.com"
                )
            ).toBeNull();
            expect(
                util.decodeWebDavHrefWithScope("https://", rootOnlyScope)
            ).toBeNull();
            expect(
                util.decodeWebDavHrefWithScope("https:///root", rootOnlyScope)
            ).toBeNull();
        }

        const prefixedScope: NextcloudWebDavScope | null = createWebDavScope(
            "alice",
            "Vault",
            ["Cafe\u0301", "nextcloud"]
        );
        expect(prefixedScope).not.toBeNull();
        expect(prefixedScope?.prefixSegments).toEqual(["Caf\u00e9", "nextcloud"]);
        if (prefixedScope !== null) {
            expect(
                util.decodeWebDavHrefWithScope(
                    "/Caf%C3%A9/nextcloud/remote.php/dav/files/alice/Vault/note.md",
                    prefixedScope
                )
            ).toBe("note.md");
            expect(
                util.decodeWebDavHrefWithScope(
                    "/remote.php/dav/files/alice/Vault/note.md",
                    prefixedScope
                )
            ).toBeNull();
            expect(
                util.decodeWebDavHrefWithScope(
                    "/extra/Caf%C3%A9/nextcloud/remote.php/dav/files/alice/Vault/note.md",
                    prefixedScope
                )
            ).toBeNull();
            expect(
                util.decodeWebDavHrefWithScope(
                    "/Caf%C3%A9/Nextcloud/remote.php/dav/files/alice/Vault/note.md",
                    prefixedScope
                )
            ).toBeNull();
            expect(
                util.decodeWebDavHrefWithScope(
                    "/Caf%C3%A9/nextcloud/extra/remote.php/dav/files/alice/Vault/note.md",
                    prefixedScope
                )
            ).toBeNull();
            expect(
                util.inspectInvalidWebDavHrefWithScope(
                    "/Caf%C3%A9/nextcloud/remote.php/dav/files/alice/Vault/bad:name.md",
                    prefixedScope,
                    ""
                )
            ).toBe("bad:name.md");
            expect(
                util.inspectInvalidWebDavHrefWithScope(
                    "/other/remote.php/dav/files/alice/Vault/bad:name.md",
                    prefixedScope,
                    ""
                )
            ).toBeNull();
        }
        expect(createWebDavScope("alice", "Vault", [".."])).toBeNull();
        expect(createWebDavScope("alice", "Vault", ["a/b"])).toBeNull();
        expect(createWebDavScope("alice", "Vault", ["bad:seg"])).toBeNull();
        expect(createWebDavScope("alice", "Vault", [""])).toBeNull();
    });

    it("cancels hung battery probes via optional AbortSignal and cleans up listeners in checkAutoSyncEligibility", async () => {
        const batterySettings: AutoSyncEligibilitySettings = {
            pauseAutoSyncOnLowBattery: true,
            syncOnlyOnWifi: false
        };

        // Pre-aborted signal skips getBattery and timers
        const preAborted: AbortController = new AbortController();
        preAborted.abort();
        const skippedGetBattery = vi.fn(
            async (): Promise<BatteryManagerLike> => ({
                charging: false,
                level: 0.05
            })
        );
        expect(
            await checkAutoSyncEligibility(
                batterySettings,
                { getBattery: skippedGetBattery, onLine: true },
                preAborted.signal
            )
        ).toEqual({ allowed: true, reason: "" });
        expect(skippedGetBattery).not.toHaveBeenCalled();

        // Mid-probe abort cancels timeout and settles immediately
        vi.useFakeTimers();
        const clearTimeoutSpy = vi.spyOn(window, "clearTimeout");
        const controller: AbortController = new AbortController();
        const removeListenerSpy = vi.spyOn(
            controller.signal,
            "removeEventListener"
        );
        let resolveLate: (value: BatteryManagerLike) => void = (): void => undefined;
        const pendingCheck: Promise<AutoSyncEligibility> =
            checkAutoSyncEligibility(
                batterySettings,
                {
                    getBattery: (): Promise<BatteryManagerLike> =>
                        new Promise<BatteryManagerLike>((resolve) => {
                            resolveLate = resolve;
                        }),
                    onLine: true
                },
                controller.signal
            );
        controller.abort();
        expect(await pendingCheck).toEqual({ allowed: true, reason: "" });
        expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
        expect(removeListenerSpy).toHaveBeenCalledWith(
            "abort",
            expect.any(Function)
        );
        resolveLate({ charging: false, level: 0.01 });
        await Promise.resolve();

        // Normal fast settlement removes the abort listener cleanly
        const normalController: AbortController = new AbortController();
        const normalRemoveSpy = vi.spyOn(
            normalController.signal,
            "removeEventListener"
        );
        expect(
            await checkAutoSyncEligibility(
                batterySettings,
                {
                    getBattery: async (): Promise<BatteryManagerLike> => ({
                        charging: false,
                        level: 0.1
                    }),
                    onLine: true
                },
                normalController.signal
            )
        ).toEqual({ allowed: false, reason: "Battery level is low" });
        expect(normalRemoveSpy).toHaveBeenCalledWith(
            "abort",
            expect.any(Function)
        );
        vi.useRealTimers();
    });

    it("caches exact ignore rules for frozen matchers and preserves soundness for non-frozen mutable rule arrays", () => {
        const patterns: string[] = [];
        for (let i: number = 0; i < 200; i += 1) {
            patterns.push(`/Archive/Folder${i}/**`);
            patterns.push(`ignored-file-${i}.tmp`);
        }
        patterns.push("*.pdf", "docs/**/draft.md");
        const compiled: ReadonlyArray<CompiledIgnoreRule> =
            compileIgnorePatterns(patterns);
        expect(Object.isFrozen(compiled)).toBe(true);

        const startMs: number = performance.now();
        for (let i: number = 0; i < 1000; i += 1) {
            expect(
                isExcludedNormalizedPath(`notes/regular-${i}.md`, "", compiled)
            ).toBe(false);
        }
        const elapsedMs: number = performance.now() - startMs;
        expect(elapsedMs).toBeLessThan(200);

        expect(
            isExcludedNormalizedPath("archive/folder42", "", compiled)
        ).toBe(true);
        expect(
            isExcludedNormalizedPath("archive/folder42/deep/a.md", "", compiled)
        ).toBe(true);
        expect(
            isExcludedNormalizedPath("archive/folder420/a.md", "", compiled)
        ).toBe(false);
        expect(
            isExcludedNormalizedPath("nested/ignored-file-99.tmp", "", compiled)
        ).toBe(true);
        expect(
            isExcludedNormalizedPath("nested/report.pdf", "", compiled)
        ).toBe(true);
        expect(
            isExcludedNormalizedPath("docs/sub/a/draft.md", "", compiled)
        ).toBe(true);

        // Non-frozen array mutated after initial match must not serve stale cached index
        const mutableRules: CompiledIgnoreRule[] = [
            { anchored: true, hasWildcard: [false], segments: ["first"] }
        ];
        expect(isExcludedNormalizedPath("first/a.md", "", mutableRules)).toBe(
            true
        );
        expect(isExcludedNormalizedPath("second/a.md", "", mutableRules)).toBe(
            false
        );
        mutableRules.push({
            anchored: true,
            hasWildcard: [false],
            segments: ["second"]
        });
        expect(isExcludedNormalizedPath("second/a.md", "", mutableRules)).toBe(
            true
        );
    });

    it("rejects interior non-breaking spaces (\\u00A0 and \\u202F) consistently across path and WebDAV helpers", () => {
        const macScreenshot: string =
            "Screenshot 2026-01-01 at 10.00.00\u202fAM.png";
        const nbspFolderFile: string = "My\u00a0Folder/secret.md";

        // Confirm mock normalizePath mirrors Obsidian's NBSP/NNBSP -> space + NFC behavior
        expect(normalizePath(macScreenshot)).toBe(
            "Screenshot 2026-01-01 at 10.00.00 AM.png"
        );
        expect(normalizePath(nbspFolderFile)).toBe("My Folder/secret.md");
        expect(normalizePath("Cafe\u0301/note.md")).toBe("Caf\u00e9/note.md");

        expect(isInvalidPathSegment(macScreenshot)).toBe(true);
        expect(isInvalidPathSegment("My\u00a0Folder")).toBe(true);
        expect(isInvalidPathSegment("My Folder")).toBe(false);

        for (const badPath of [macScreenshot, nbspFolderFile]) {
            expect(util.normalizeVaultPath(badPath)).toBe("");
            expect(util.encodeWebDavPath(badPath)).toBe("");
            expect(util.isExcludedPath(badPath)).toBe(true);
        }

        const scope: NextcloudWebDavScope | null = createWebDavScope(
            "alice",
            "Vault",
            []
        );
        expect(scope).not.toBeNull();
        if (scope !== null) {
            const encodedScreenshotHref: string =
                "/remote.php/dav/files/alice/Vault/Screenshot%202026-01-01%20at%2010.00.00%E2%80%AFAM.png";
            const encodedNbspFolderHref: string =
                "/remote.php/dav/files/alice/Vault/My%C2%A0Folder";
            const encodedNbspFileHref: string =
                "/remote.php/dav/files/alice/Vault/My%C2%A0Folder/secret.md";

            expect(
                util.decodeWebDavHrefWithScope(encodedScreenshotHref, scope)
            ).toBeNull();
            expect(
                util.decodeWebDavHrefWithScope(encodedNbspFolderHref, scope)
            ).toBeNull();
            expect(
                util.decodeWebDavHrefWithScope(encodedNbspFileHref, scope)
            ).toBeNull();

            expect(
                util.inspectInvalidWebDavHrefWithScope(
                    encodedScreenshotHref,
                    scope,
                    ""
                )
            ).toBe(macScreenshot);
            expect(
                util.inspectInvalidWebDavHrefWithScope(
                    encodedNbspFolderHref,
                    scope,
                    ""
                )
            ).toBe("My\u00a0Folder");
        }

        expect(createWebDavScope("alice", "Vault", ["My\u00a0Prefix"])).toBeNull();
        expect(
            createWebDavScope("alice", "Vault", ["My\u202fPrefix"])
        ).toBeNull();
    });

    it("pins root-mounted Nextcloud scopes when prefixSegments is [] while preserving legacy unpinned decoding", () => {
        const rootPinnedScope: NextcloudWebDavScope | null = createWebDavScope(
            "alice",
            "Vault",
            []
        );
        expect(rootPinnedScope).not.toBeNull();
        expect(rootPinnedScope?.prefixSegments).toEqual([]);
        expect(Object.isFrozen(rootPinnedScope?.prefixSegments)).toBe(true);
        if (rootPinnedScope !== null) {
            expect(
                util.decodeWebDavHrefWithScope(
                    "/remote.php/dav/files/alice/Vault/note.md",
                    rootPinnedScope
                )
            ).toBe("note.md");
            expect(
                util.decodeWebDavHrefWithScope(
                    "/remote.php/dav/files/alice/Vault/",
                    rootPinnedScope
                )
            ).toBe("");
            expect(
                util.decodeWebDavHrefWithScope(
                    "/other-tenant/remote.php/dav/files/alice/Vault/injected.md",
                    rootPinnedScope
                )
            ).toBeNull();
            expect(
                util.decodeWebDavHrefWithScope(
                    "/other-tenant/remote.php/dav/files/alice/Vault/",
                    rootPinnedScope
                )
            ).toBeNull();
            expect(
                util.inspectInvalidWebDavHrefWithScope(
                    "/other-tenant/remote.php/dav/files/alice/Vault/bad:name.md",
                    rootPinnedScope,
                    ""
                )
            ).toBeNull();
            expect(
                util.inspectInvalidWebDavHrefWithScope(
                    "/remote.php/dav/files/alice/Vault/bad:name.md",
                    rootPinnedScope,
                    ""
                )
            ).toBe("bad:name.md");
        }

        const rootDirPinnedScope: NextcloudWebDavScope | null =
            createWebDavScope("alice", "", []);
        expect(rootDirPinnedScope).not.toBeNull();
        if (rootDirPinnedScope !== null) {
            expect(
                util.decodeWebDavHrefWithScope(
                    "/remote.php/dav/files/alice/",
                    rootDirPinnedScope
                )
            ).toBe("");
            expect(
                util.decodeWebDavHrefWithScope(
                    "/other-tenant/remote.php/dav/files/alice/",
                    rootDirPinnedScope
                )
            ).toBeNull();
        }

        // Legacy 2-arg createWebDavScope and 3-arg decodeWebDavHref remain unpinned
        const legacyUnpinnedScope: NextcloudWebDavScope | null =
            createWebDavScope("alice", "Vault");
        expect(legacyUnpinnedScope?.prefixSegments).toBeUndefined();
        if (legacyUnpinnedScope !== null) {
            expect(
                util.decodeWebDavHrefWithScope(
                    "/other-tenant/remote.php/dav/files/alice/Vault/note.md",
                    legacyUnpinnedScope
                )
            ).toBe("note.md");
        }
        expect(
            util.decodeWebDavHref(
                "/other-tenant/remote.php/dav/files/alice/Vault/note.md",
                "alice",
                "Vault"
            )
        ).toBe("note.md");
    });
});
