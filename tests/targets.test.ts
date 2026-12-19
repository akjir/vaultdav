import type { RequestUrlResponse } from "obsidian";
import { describe, expect, it } from "vitest";
import type { RemoteItem, WebDavTargetCapabilities, WebDavTargetId } from "../src/types";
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
            supportsRemoteFileId: true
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
            supportsRemoteFileId: false
        });
        expect(STANDARD_WEBDAV_TARGET.buildPropfindBody()).toBe(buildPropfindBody());
        expect(STANDARD_WEBDAV_TARGET.buildPropfindBody()).not.toContain("oc:");
        expect(STANDARD_WEBDAV_TARGET.extractRemoteProps).toBeUndefined();
        expect(STANDARD_WEBDAV_TARGET.buildSingleUploadHeaders(1700000000)).toEqual({});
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
});
