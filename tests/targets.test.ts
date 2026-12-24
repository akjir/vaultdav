import type { RequestUrlResponse } from "obsidian";
import { describe, expect, it, vi } from "vitest";
import type { RemoteItem, WebDavTargetCapabilities, WebDavTargetId } from "../src/types";
import { util } from "../src/utilities";
import { NEXTCLOUD_TARGET } from "../src/webdav/targets/nextcloud";
import {
    DEFAULT_WEBDAV_TARGET_ID,
    getWebDavTarget,
    listWebDavTargets,
    resolveClientCapabilities,
    resolveClientTargetId,
    sanitizeWebDavTargetId
} from "../src/webdav/targets/registry";
import type { ResolvedWebDavEndpoint, WebDavTarget } from "../src/webdav/targets/types";
import { STANDARD_WEBDAV_TARGET } from "../src/webdav/targets/webdav";
import type { WebDavTransferContext } from "../src/webdav/transfers";
import { buildPropfindBody } from "../src/webdav/xml_parser";

function createStubTransferContext(
    overrides: Partial<WebDavTransferContext> = {}
): WebDavTransferContext {
    return {
        buildResourceUrl: (path: string): string =>
            `https://cloud.example.com/remote.php/dav/files/alice/Vault/${path}`,
        buildSingleUploadHeaders: (mtimeSeconds: number): Record<string, string> => ({
            "X-OC-Mtime": String(mtimeSeconds)
        }),
        chunkSizeMB: 10,
        chunkingThresholdMB: 90,
        enforceChunkingThresholdOnSinglePut: true,
        etagFallbackHeaders: ["oc-etag"],
        requestWithRetry: async (): Promise<RequestUrlResponse> => ({
            arrayBuffer: new ArrayBuffer(0),
            headers: {},
            json: {},
            status: 201,
            text: ""
        }),
        resolveScopedPath: (path: string): string => path,
        statRemote: async (): Promise<RemoteItem | null> => null,
        supportsMtimeHeader: true,
        ...overrides
    };
}

describe("WebDAV target registry and descriptors", () => {
    it("sanitizes target IDs, returns frozen descriptors/lists, and resolves partial client mocks to defaults", () => {
        expect(DEFAULT_WEBDAV_TARGET_ID).toBe("nextcloud");
        expect(sanitizeWebDavTargetId("nextcloud")).toBe("nextcloud");
        expect(sanitizeWebDavTargetId("webdav")).toBe("webdav");
        expect(sanitizeWebDavTargetId("NEXTCLOUD")).toBe("nextcloud");
        expect(sanitizeWebDavTargetId("owncloud")).toBe("nextcloud");
        expect(sanitizeWebDavTargetId("")).toBe("nextcloud");
        expect(sanitizeWebDavTargetId(null)).toBe("nextcloud");
        expect(sanitizeWebDavTargetId(undefined)).toBe("nextcloud");
        expect(sanitizeWebDavTargetId(42)).toBe("nextcloud");
        expect(sanitizeWebDavTargetId("__proto__")).toBe("nextcloud");
        expect(sanitizeWebDavTargetId("toString")).toBe("nextcloud");

        expect(getWebDavTarget()).toBe(NEXTCLOUD_TARGET);
        expect(getWebDavTarget("nextcloud")).toBe(NEXTCLOUD_TARGET);
        expect(getWebDavTarget("webdav")).toBe(STANDARD_WEBDAV_TARGET);
        expect(getWebDavTarget("unknown" as WebDavTargetId)).toBe(NEXTCLOUD_TARGET);

        const targets: ReadonlyArray<WebDavTarget> = listWebDavTargets();
        expect(targets).toEqual([NEXTCLOUD_TARGET, STANDARD_WEBDAV_TARGET]);
        expect(Object.isFrozen(targets)).toBe(true);
        expect(Object.isFrozen(NEXTCLOUD_TARGET)).toBe(true);
        expect(Object.isFrozen(NEXTCLOUD_TARGET.capabilities)).toBe(true);
        expect(Object.isFrozen(NEXTCLOUD_TARGET.capabilities.etagFallbackHeaders)).toBe(
            true
        );
        expect(Object.isFrozen(STANDARD_WEBDAV_TARGET)).toBe(true);
        expect(Object.isFrozen(STANDARD_WEBDAV_TARGET.capabilities)).toBe(true);
        expect(
            Object.isFrozen(STANDARD_WEBDAV_TARGET.capabilities.etagFallbackHeaders)
        ).toBe(true);

        expect(resolveClientCapabilities({})).toEqual(NEXTCLOUD_TARGET.capabilities);
        expect(resolveClientCapabilities(undefined)).toEqual(NEXTCLOUD_TARGET.capabilities);
        expect(resolveClientCapabilities(null)).toEqual(NEXTCLOUD_TARGET.capabilities);
        expect(
            resolveClientCapabilities({
                getCapabilities: (): Readonly<WebDavTargetCapabilities> =>
                    STANDARD_WEBDAV_TARGET.capabilities
            })
        ).toBe(STANDARD_WEBDAV_TARGET.capabilities);

        expect(resolveClientTargetId({})).toBe("nextcloud");
        expect(resolveClientTargetId(undefined)).toBe("nextcloud");
        expect(resolveClientTargetId({ getTargetId: (): WebDavTargetId => "webdav" })).toBe(
            "webdav"
        );
        expect(
            resolveClientTargetId({
                getTargetId: (): WebDavTargetId => "invalid" as WebDavTargetId
            })
        ).toBe("nextcloud");
    });

    it("defines expected capability matrices, PROPFIND bodies, upload headers, and metadata", () => {
        expect(NEXTCLOUD_TARGET.id).toBe("nextcloud");
        expect(NEXTCLOUD_TARGET.displayName).toBe("Nextcloud");
        expect(NEXTCLOUD_TARGET.emptyPasswordError).toBe(
            "Nextcloud app password must not be empty or invalid"
        );
        expect(NEXTCLOUD_TARGET.rootVerificationErrorReason).toBe(
            "Nextcloud user files root could not be verified."
        );
        expect(NEXTCLOUD_TARGET.capabilities).toEqual({
            chunkedUpload: "oc_chunking_v1",
            etagFallbackHeaders: ["oc-etag"],
            fallbackOnMoveNotAllowed: false,
            fallbackProbeBaseDirOnRootForbidden: false,
            requiresUsernameInUrl: true,
            supportsLoginFlowV2: true,
            supportsMtimeHeader: true,
            supportsQuota: true,
            supportsRangeDownload: true,
            supportsRecursiveCollectionEtag: true,
            supportsRemoteFileId: true,
            supportsWebUiUrl: true
        });
        const expectedNextcloudPropfind: string = buildPropfindBody(
            { oc: "http://owncloud.org/ns" },
            ["oc:fileid"]
        );
        expect(NEXTCLOUD_TARGET.buildPropfindBody()).toBe(
            expectedNextcloudPropfind
        );
        expect(NEXTCLOUD_TARGET.buildPropfindBody()).toContain(
            'xmlns:oc="http://owncloud.org/ns"'
        );
        expect(NEXTCLOUD_TARGET.buildPropfindBody()).toContain("<oc:fileid/>");
        expect(typeof NEXTCLOUD_TARGET.extractRemoteProps).toBe("function");
        expect(NEXTCLOUD_TARGET.buildSingleUploadHeaders(1700000000)).toEqual({
            "X-OC-Mtime": "1700000000"
        });
        expect(typeof NEXTCLOUD_TARGET.buildWebFileUrl).toBe("function");
        expect(typeof NEXTCLOUD_TARGET.uploadFileChunked).toBe("function");

        expect(STANDARD_WEBDAV_TARGET.id).toBe("webdav");
        expect(STANDARD_WEBDAV_TARGET.displayName).toBe("WebDAV");
        expect(STANDARD_WEBDAV_TARGET.emptyPasswordError).toBe(
            "WebDAV password must not be empty or invalid"
        );
        expect(STANDARD_WEBDAV_TARGET.rootVerificationErrorReason).toBe(
            "WebDAV root directory could not be verified."
        );
        expect(STANDARD_WEBDAV_TARGET.capabilities).toEqual({
            chunkedUpload: "none",
            etagFallbackHeaders: [],
            fallbackOnMoveNotAllowed: true,
            fallbackProbeBaseDirOnRootForbidden: true,
            requiresUsernameInUrl: false,
            supportsLoginFlowV2: false,
            supportsMtimeHeader: false,
            supportsQuota: false,
            supportsRangeDownload: true,
            supportsRecursiveCollectionEtag: false,
            supportsRemoteFileId: false,
            supportsWebUiUrl: false
        });
        expect(STANDARD_WEBDAV_TARGET.buildPropfindBody()).toBe(buildPropfindBody());
        expect(STANDARD_WEBDAV_TARGET.buildPropfindBody()).not.toContain("oc:");
        expect(STANDARD_WEBDAV_TARGET.extractRemoteProps).toBeUndefined();
        expect(STANDARD_WEBDAV_TARGET.buildSingleUploadHeaders(1700000000)).toEqual({});
        expect(STANDARD_WEBDAV_TARGET.buildWebFileUrl).toBeUndefined();
        expect(STANDARD_WEBDAV_TARGET.uploadFileChunked).toBeUndefined();
    });

    it("resolves frozen endpoints for both targets and rejects credentials, query/hash, and traversal", () => {
        const ncEndpoint: ResolvedWebDavEndpoint = NEXTCLOUD_TARGET.resolveEndpoint({
            remoteBaseDir: "My Vault/Caf\u00e9",
            url: "cloud.example.com/nextcloud/",
            username: "alice"
        });
        expect(Object.isFrozen(ncEndpoint)).toBe(true);
        expect(ncEndpoint.rootUrl).toBe(
            "https://cloud.example.com/nextcloud/remote.php/dav/files/alice"
        );
        expect(ncEndpoint.baseUrl).toBe(
            "https://cloud.example.com/nextcloud/remote.php/dav/files/alice/My%20Vault/Caf%C3%A9"
        );
        expect(ncEndpoint.uploadsRootUrl).toBe(
            "https://cloud.example.com/nextcloud/remote.php/dav/uploads/alice"
        );
        expect(ncEndpoint.expectedOrigin).toBe("https://cloud.example.com");
        expect(ncEndpoint.rootScope.kind).toBe("nextcloud");
        expect(ncEndpoint.baseScope.kind).toBe("nextcloud");

        const davBare: ResolvedWebDavEndpoint = STANDARD_WEBDAV_TARGET.resolveEndpoint({
            remoteBaseDir: "",
            url: "dav.example.com",
            username: ""
        });
        expect(Object.isFrozen(davBare)).toBe(true);
        expect(davBare.rootUrl).toBe("https://dav.example.com");
        expect(davBare.baseUrl).toBe("https://dav.example.com");
        expect(davBare.expectedOrigin).toBe("https://dav.example.com");
        expect("uploadsRootUrl" in davBare).toBe(false);
        expect(davBare.rootScope).toEqual({
            baseSegments: [],
            baseSegmentsLower: [],
            kind: "prefix",
            normalizedBase: "",
            rootSegments: []
        });

        const davSubpath: ResolvedWebDavEndpoint = STANDARD_WEBDAV_TARGET.resolveEndpoint({
            remoteBaseDir: "My Vault/Caf\u00e9",
            url: "http://dav.example.com:8080/my%20dav/Caf\u00e9///",
            username: ""
        });
        expect(davSubpath.rootUrl).toBe("http://dav.example.com:8080/my%20dav/Caf%C3%A9");
        expect(davSubpath.baseUrl).toBe(
            "http://dav.example.com:8080/my%20dav/Caf%C3%A9/My%20Vault/Caf%C3%A9"
        );
        expect(davSubpath.uploadsRootUrl).toBeUndefined();
        expect(davSubpath.baseScope).toEqual({
            baseSegments: ["My Vault", "Caf\u00e9"],
            baseSegmentsLower: ["my vault", "caf\u00e9"],
            kind: "prefix",
            normalizedBase: "My Vault/Caf\u00e9",
            rootSegments: ["my dav", "Caf\u00e9"]
        });

        for (const badUrl of [
            "https://user:pass@dav.example.com/dav",
            "https://dav.example.com/dav?x=1",
            "https://dav.example.com/dav#frag",
            "https://dav.example.com/dav/../escape",
            "ftp://dav.example.com/dav"
        ]) {
            expect(() =>
                STANDARD_WEBDAV_TARGET.resolveEndpoint({
                    remoteBaseDir: "Vault",
                    url: badUrl,
                    username: "alice"
                })
            ).toThrow(/WebDAV server URL/);
        }
        expect(() =>
            STANDARD_WEBDAV_TARGET.resolveEndpoint({
                remoteBaseDir: "../escape",
                url: "https://dav.example.com/dav",
                username: "alice"
            })
        ).toThrow("Invalid WebDAV remoteBaseDir");
        expect(() =>
            NEXTCLOUD_TARGET.resolveEndpoint({
                remoteBaseDir: "../escape",
                url: "https://cloud.example.com",
                username: "alice"
            })
        ).toThrow("Invalid Nextcloud remoteBaseDir");
    });

    it("rejects NEXTCLOUD_TARGET.uploadFileChunked immediately when uploadsRootUrl is missing or empty", async () => {
        const upload = NEXTCLOUD_TARGET.uploadFileChunked;
        expect(upload).toBeDefined();
        if (upload === undefined) {
            return;
        }
        const payload: ArrayBuffer = new Uint8Array([1, 2, 3]).buffer;
        await expect(
            upload(createStubTransferContext({ uploadsRootUrl: undefined }), "a.bin", payload, 1000)
        ).rejects.toThrow("Nextcloud chunked upload requires uploadsRootUrl");
        await expect(
            upload(createStubTransferContext({ uploadsRootUrl: "" }), "a.bin", payload, 1000)
        ).rejects.toThrow("Nextcloud chunked upload requires uploadsRootUrl");
    });

    it("extracts oc:fileid strictly under http://owncloud.org/ns in NEXTCLOUD_TARGET.extractRemoteProps", () => {
        const extractor = NEXTCLOUD_TARGET.extractRemoteProps;
        expect(extractor).toBeDefined();
        if (extractor === undefined) {
            return;
        }
        const parser: DOMParser = new DOMParser();
        const parseProp = (xml: string): Element => {
            const doc: Document = parser.parseFromString(xml, "application/xml");
            const prop: Element | null = doc.documentElement;
            expect(prop).not.toBeNull();
            return prop as Element;
        };

        // Valid oc:fileid with arbitrary prefix bound to http://owncloud.org/ns
        const validProp: Element = parseProp(
            '<d:prop xmlns:d="DAV:" xmlns:x="http://owncloud.org/ns"><x:fileid> 987654321 </x:fileid></d:prop>'
        );
        expect(extractor([validProp])).toEqual({ remoteFileId: "987654321" });

        // Rejects wrong namespace (DAV: or custom namespace) even if local name is fileid
        const wrongNsProp: Element = parseProp(
            '<d:prop xmlns:d="DAV:" xmlns:oc="https://evil.example/ns"><d:fileid>111</d:fileid><oc:fileid>222</oc:fileid></d:prop>'
        );
        expect(extractor([wrongNsProp])).toBeUndefined();

        // Skips malformed/empty values and returns first valid match across prop elements
        const malformedProp: Element = parseProp(
            '<d:prop xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><oc:fileid>   </oc:fileid><oc:fileid>bad/id</oc:fileid></d:prop>'
        );
        expect(extractor([malformedProp])).toBeUndefined();
        expect(extractor([malformedProp, validProp])).toEqual({
            remoteFileId: "987654321"
        });
    });

    it("builds validated Nextcloud Files web UI URLs in NEXTCLOUD_TARGET.buildWebFileUrl()", () => {
        const buildUrl = NEXTCLOUD_TARGET.buildWebFileUrl;
        expect(buildUrl).toBeDefined();
        if (buildUrl === undefined) {
            return;
        }

        // Root file and nested file (parent directory ?dir=)
        expect(
            buildUrl("https://cloud.example.com", "ObsidianVault", "note.md", false)
        ).toBe("https://cloud.example.com/apps/files/?dir=/ObsidianVault");
        expect(
            buildUrl(
                "https://cloud.example.com",
                "ObsidianVault",
                "Projects/Plan.md",
                false
            )
        ).toBe("https://cloud.example.com/apps/files/?dir=/ObsidianVault/Projects");

        // HTTP scheme and bare hostname normalization
        expect(
            buildUrl("http://nas.local:8080", "Vault", "Sub/a.md", false)
        ).toBe("http://nas.local:8080/apps/files/?dir=/Vault/Sub");
        expect(buildUrl("cloud.example.com", "Vault", "note.md", false)).toBe(
            "https://cloud.example.com/apps/files/?dir=/Vault"
        );

        // Nested folders (always uses ?dir= to the folder itself)
        expect(
            buildUrl("https://cloud.example.com", "ObsidianVault", "Projects/Sub", true)
        ).toBe("https://cloud.example.com/apps/files/?dir=/ObsidianVault/Projects/Sub");

        // Empty or explicit root remoteBaseDir
        expect(buildUrl("https://cloud.example.com", "", "note.md", false)).toBe(
            "https://cloud.example.com/apps/files/?dir=/"
        );
        expect(buildUrl("https://cloud.example.com", "/", "Projects/Plan.md", false)).toBe(
            "https://cloud.example.com/apps/files/?dir=/Projects"
        );
        expect(buildUrl("https://cloud.example.com", "", "Projects/Sub", true)).toBe(
            "https://cloud.example.com/apps/files/?dir=/Projects/Sub"
        );

        // Spaces, Unicode (including NFD->NFC), and query-special characters (&, #, ?, +, %)
        const specialUrl: string = buildUrl(
            "https://cloud.example.com",
            "My Vault",
            "Cafe\u0301/A&B #1?+100%",
            true
        );
        expect(specialUrl).toBe(
            "https://cloud.example.com/apps/files/?dir=/My%20Vault/Caf%C3%A9/A%26B%20%231%3F%2B100%25"
        );
        const parsedSpecial: URL = new URL(specialUrl);
        expect(parsedSpecial.hash).toBe("");
        expect(parsedSpecial.searchParams.get("dir")).toBe(
            "/My Vault/Caf\u00e9/A&B #1?+100%"
        );

        // Subpath Nextcloud servers and pasted WebDAV URLs
        expect(
            buildUrl(
                "https://cloud.example.com/nextcloud/",
                "Vault",
                "Projects/Plan.md",
                false
            )
        ).toBe(
            "https://cloud.example.com/nextcloud/apps/files/?dir=/Vault/Projects"
        );
        expect(
            buildUrl(
                "https://cloud.example.com/nextcloud/remote.php/dav/files/alice/Vault",
                "Vault",
                "Projects/Plan.md",
                false
            )
        ).toBe(
            "https://cloud.example.com/nextcloud/apps/files/?dir=/Vault/Projects"
        );
        expect(
            buildUrl(
                "https://cloud.example.com/nextcloud/remote.php/dav",
                "Vault",
                "Projects/Plan.md",
                false
            )
        ).toBe(
            "https://cloud.example.com/nextcloud/apps/files/?dir=/Vault/Projects"
        );
        expect(
            buildUrl(
                "https://cloud.example.com/nextcloud/remote.php/webdav/",
                "Vault",
                "Projects/Plan.md",
                false
            )
        ).toBe(
            "https://cloud.example.com/nextcloud/apps/files/?dir=/Vault/Projects"
        );

        // Valid numeric remoteFileId applies only to files, never directories
        expect(
            buildUrl(
                "https://cloud.example.com/nextcloud",
                "Vault",
                "Projects/Plan.md",
                false,
                " 987654321 "
            )
        ).toBe("https://cloud.example.com/nextcloud/apps/files/files/987654321");
        const max32DigitId: string = "1" + "2".repeat(31);
        expect(
            buildUrl(
                "https://cloud.example.com",
                "Vault",
                "note.md",
                false,
                max32DigitId
            )
        ).toBe(`https://cloud.example.com/apps/files/files/${max32DigitId}`);
        expect(
            buildUrl(
                "https://cloud.example.com",
                "Vault",
                "Projects",
                true,
                "987654321"
            )
        ).toBe("https://cloud.example.com/apps/files/?dir=/Vault/Projects");

        // Non-numeric, zero-prefixed, oversized (>32 digits), or malformed remoteFileId falls back to ?dir=
        for (const fallbackId of [
            "",
            "   ",
            "0",
            "0123",
            "00001234ocabcdef",
            "abc_123",
            "123/456",
            "123?evil=1",
            "1".repeat(33)
        ]) {
            expect(
                buildUrl(
                    "https://cloud.example.com",
                    "Vault",
                    "Projects/Plan.md",
                    false,
                    fallbackId
                ),
                `expected ?dir= fallback for remoteFileId "${fallbackId}"`
            ).toBe("https://cloud.example.com/apps/files/?dir=/Vault/Projects");
        }

        // Rejects invalid schemes, embedded credentials, query/hash, control chars, oversized inputs, and raw traversal/percent errors
        for (const badServerUrl of [
            "",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "ftp://cloud.example.com",
            "https://user:pass@cloud.example.com",
            "https://cloud.example.com?x=1",
            "https://cloud.example.com#frag",
            "https://cloud.example.com/next\ncloud",
            "https://cloud.example.com/nextcloud/../escape",
            "https://cloud.example.com/nextcloud/./here",
            "https://cloud.example.com/nextcloud/%2e%2e/escape",
            "https://cloud.example.com/nextcloud/%2e/here",
            "https://cloud.example.com/nextcloud/%20.%20/here",
            "https://cloud.example.com/nextcloud/%20..%20/escape",
            "https://cloud.example.com/nextcloud/%ZZ",
            "https://cloud.example.com/nextcloud/a%2fb",
            "https://cloud.example.com/nextcloud/a%5cb",
            "https://cloud.example.com/nextcloud/a%00b",
            `https://cloud.example.com/${"a".repeat(4100)}`
        ]) {
            expect(
                () => buildUrl(badServerUrl, "Vault", "note.md", false),
                `expected rejection for serverUrl "${badServerUrl.slice(0, 60)}"`
            ).toThrow();
        }
        expect(() =>
            buildUrl(123 as unknown as string, "Vault", "note.md", false)
        ).toThrow();
        expect(() =>
            buildUrl(
                "https://cloud.example.com",
                123 as unknown as string,
                "note.md",
                false
            )
        ).toThrow("Invalid Nextcloud remoteBaseDir");
        expect(() =>
            buildUrl(
                "https://cloud.example.com",
                "Vault",
                123 as unknown as string,
                false
            )
        ).toThrow("Invalid Nextcloud vault path");

        // Rejects invalid remoteBaseDir and empty/traversal/invalid vaultPath
        for (const badBaseDir of ["../escape", "bad:dir", "bad\0dir"]) {
            expect(
                () => buildUrl("https://cloud.example.com", badBaseDir, "note.md", false),
                `expected rejection for remoteBaseDir "${badBaseDir}"`
            ).toThrow("Invalid Nextcloud remoteBaseDir");
        }
        for (const badVaultPath of ["", "/", "../escape.md", "bad:note.md", "a\0b.md"]) {
            expect(
                () => buildUrl("https://cloud.example.com", "Vault", badVaultPath, false),
                `expected rejection for vaultPath "${badVaultPath}"`
            ).toThrow("Invalid Nextcloud vault path");
        }
    });

    it("enforces subpath prefixSegments and raw pathname validation in NEXTCLOUD_TARGET.resolveEndpoint()", () => {
        const subpathEndpoint: ResolvedWebDavEndpoint = NEXTCLOUD_TARGET.resolveEndpoint({
            remoteBaseDir: "Vault",
            url: "https://cloud.example.com/team/nextcloud/",
            username: "alice"
        });
        expect(subpathEndpoint.baseScope.kind).toBe("nextcloud");
        if (subpathEndpoint.baseScope.kind === "nextcloud") {
            expect(subpathEndpoint.baseScope.prefixSegments).toEqual([
                "team",
                "nextcloud"
            ]);
        }
        expect(
            util.decodeWebDavHrefWithScope(
                "/team/nextcloud/remote.php/dav/files/alice/Vault/note.md",
                subpathEndpoint.baseScope
            )
        ).toBe("note.md");
        expect(
            util.decodeWebDavHrefWithScope(
                "/other-tenant/remote.php/dav/files/alice/Vault/note.md",
                subpathEndpoint.baseScope
            )
        ).toBeNull();
        expect(
            util.decodeWebDavHrefWithScope(
                "/remote.php/dav/files/alice/Vault/note.md",
                subpathEndpoint.baseScope
            )
        ).toBeNull();

        // Root-mounted Nextcloud pins prefixSegments to [] and rejects foreign subpath prefixes
        const rootEndpoint: ResolvedWebDavEndpoint = NEXTCLOUD_TARGET.resolveEndpoint({
            remoteBaseDir: "Vault",
            url: "https://cloud.example.com",
            username: "alice"
        });
        expect(rootEndpoint.baseScope.kind).toBe("nextcloud");
        expect(rootEndpoint.rootScope.kind).toBe("nextcloud");
        if (rootEndpoint.baseScope.kind === "nextcloud") {
            expect(rootEndpoint.baseScope.prefixSegments).toEqual([]);
        }
        if (rootEndpoint.rootScope.kind === "nextcloud") {
            expect(rootEndpoint.rootScope.prefixSegments).toEqual([]);
        }
        expect(
            util.decodeWebDavHrefWithScope(
                "/remote.php/dav/files/alice/Vault/note.md",
                rootEndpoint.baseScope
            )
        ).toBe("note.md");
        expect(
            util.decodeWebDavHrefWithScope(
                "/remote.php/dav/files/alice/",
                rootEndpoint.rootScope
            )
        ).toBe("");
        expect(
            util.decodeWebDavHrefWithScope(
                "/other-tenant/remote.php/dav/files/alice/Vault/injected.md",
                rootEndpoint.baseScope
            )
        ).toBeNull();
        expect(
            util.decodeWebDavHrefWithScope(
                "/other-tenant/remote.php/dav/files/alice/",
                rootEndpoint.rootScope
            )
        ).toBeNull();

        const pastedRootDavEndpoint: ResolvedWebDavEndpoint =
            NEXTCLOUD_TARGET.resolveEndpoint({
                remoteBaseDir: "Vault",
                url: "https://cloud.example.com/remote.php/dav/files/alice/",
                username: "alice"
            });
        if (pastedRootDavEndpoint.baseScope.kind === "nextcloud") {
            expect(pastedRootDavEndpoint.baseScope.prefixSegments).toEqual([]);
        }
        expect(
            util.decodeWebDavHrefWithScope(
                "/other-tenant/remote.php/dav/files/alice/Vault/injected.md",
                pastedRootDavEndpoint.baseScope
            )
        ).toBeNull();

        for (const badUrl of [
            "https://cloud.example.com/nextcloud/../escape",
            "https://cloud.example.com/nextcloud/%2e%2e/escape",
            "https://cloud.example.com/nextcloud/a%2fb",
            "https://cloud.example.com/nextcloud/a%5cb",
            "https://cloud.example.com/nextcloud/a%00b",
            "https://cloud.example.com/nextcloud/%ZZ"
        ]) {
            expect(
                () =>
                    NEXTCLOUD_TARGET.resolveEndpoint({
                        remoteBaseDir: "Vault",
                        url: badUrl,
                        username: "alice"
                    }),
                `expected resolveEndpoint rejection for ${badUrl}`
            ).toThrow("Invalid Nextcloud server URL");
        }
    });

    it("hardens uploadFileChunked MKCOL 405 retry-once-fail-closed, uses crypto.getRandomValues fallback, and avoids single-chunk copy", async () => {
        const upload = NEXTCLOUD_TARGET.uploadFileChunked;
        expect(upload).toBeDefined();
        if (upload === undefined) {
            return;
        }

        // 1. Single-chunk upload passes original ArrayBuffer without extra copy, and retries MKCOL 405 once with fresh transfer ID
        const payload: ArrayBuffer = new Uint8Array([1, 2, 3, 4]).buffer;
        const mkcolUrls: string[] = [];
        let capturedPutBody: ArrayBuffer | string | undefined = undefined;
        let mkcolCalls: number = 0;
        const retryCtx: WebDavTransferContext = createStubTransferContext({
            requestWithRetry: async (options, _isDir, urlOverride): Promise<RequestUrlResponse> => {
                if (options.method === "MKCOL") {
                    mkcolCalls += 1;
                    mkcolUrls.push(urlOverride ?? "");
                    return {
                        arrayBuffer: new ArrayBuffer(0),
                        headers: {},
                        json: {},
                        status: mkcolCalls === 1 ? 405 : 201,
                        text: ""
                    };
                }
                if (options.method === "PUT") {
                    capturedPutBody = options.body;
                    return {
                        arrayBuffer: new ArrayBuffer(0),
                        headers: {},
                        json: {},
                        status: 201,
                        text: ""
                    };
                }
                return {
                    arrayBuffer: new ArrayBuffer(0),
                    headers: { ETag: '"ok-etag"' },
                    json: {},
                    status: 201,
                    text: ""
                };
            },
            uploadsRootUrl: "https://cloud.example.com/remote.php/dav/uploads/alice"
        });
        const uploaded: RemoteItem = await upload(retryCtx, "a.bin", payload, 1700000000000);
        expect(uploaded.etag).toBe("ok-etag");
        expect(mkcolUrls).toHaveLength(2);
        expect(mkcolUrls[0]).not.toBe(mkcolUrls[1]);
        expect(capturedPutBody).toBe(payload);

        // 2. Persistent MKCOL 405 fails closed after single retry without PUT/MOVE/DELETE
        const persistentMethods: string[] = [];
        const fail405Ctx: WebDavTransferContext = createStubTransferContext({
            requestWithRetry: async (options): Promise<RequestUrlResponse> => {
                persistentMethods.push(options.method);
                return {
                    arrayBuffer: new ArrayBuffer(0),
                    headers: {},
                    json: {},
                    status: 405,
                    text: ""
                };
            },
            uploadsRootUrl: "https://cloud.example.com/remote.php/dav/uploads/alice"
        });
        await expect(
            upload(fail405Ctx, "a.bin", payload, 1700000000000)
        ).rejects.toThrow("WebDAV MKCOL a.bin failed (HTTP 405)");
        expect(persistentMethods).toEqual(["MKCOL", "MKCOL"]);

        // 3. Falls back to crypto.getRandomValues when crypto.randomUUID is unavailable
        const origCrypto: Crypto = globalThis.crypto;
        const getRandomValuesSpy = vi.fn((arr: Uint8Array): Uint8Array => {
            arr.fill(0xab);
            return arr;
        });
        Object.defineProperty(globalThis, "crypto", {
            configurable: true,
            value: {
                getRandomValues: getRandomValuesSpy
            }
        });
        try {
            let observedMkcolUrl: string = "";
            const fallbackCtx: WebDavTransferContext = createStubTransferContext({
                requestWithRetry: async (options, _isDir, urlOverride): Promise<RequestUrlResponse> => {
                    if (options.method === "MKCOL") {
                        observedMkcolUrl = urlOverride ?? "";
                    }
                    return {
                        arrayBuffer: new ArrayBuffer(0),
                        headers: { ETag: '"fallback-etag"' },
                        json: {},
                        status: 201,
                        text: ""
                    };
                },
                uploadsRootUrl: "https://cloud.example.com/remote.php/dav/uploads/alice"
            });
            await upload(fallbackCtx, "a.bin", payload, 1700000000000);
            expect(getRandomValuesSpy).toHaveBeenCalledTimes(1);
            expect(observedMkcolUrl).toBe(
                `https://cloud.example.com/remote.php/dav/uploads/alice/${"ab".repeat(16)}`
            );
        } finally {
            Object.defineProperty(globalThis, "crypto", {
                configurable: true,
                value: origCrypto
            });
        }
    });
});
