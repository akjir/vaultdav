import type {
    RequestUrlParam,
    RequestUrlResponse,
    RequestUrlResponsePromise
} from "obsidian";
import * as obsidian from "obsidian";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { log } from "../src/log";
import {
    type CompiledIgnoreRule,
    type ConfigSyncOptions,
    type ConnectionCheckResult,
    type RemoteItem,
    type RemoteQuotaInfo,
    SyncCancelledError,
    type SyncLogEvent,
    type WebDavClientConfig
} from "../src/types";
import { util } from "../src/utilities";
import { MAX_CHUNKED_FILE_SIZE_BYTES, WebDavClient } from "../src/webdav/client";
import {
    extractHeaderEtag,
    extractHeaderEtagInfo,
    sanitizeIfMatchEtag
} from "../src/webdav/http";
import { STANDARD_WEBDAV_TARGET } from "../src/webdav/targets/webdav";
import { walkRemote, type WebDavWalkContext } from "../src/webdav/walk";

function createMockResponse(
    status: number,
    text: string = "",
    headers: Record<string, string> = {},
    arrayBuffer: ArrayBuffer = new ArrayBuffer(0)
): RequestUrlResponsePromise {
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
}

const DEFAULT_TEST_SETTINGS: WebDavClientConfig = {
    appPassword: "app-password-123",
    chunkSizeMB: 10,
    chunkingThresholdMB: 90,
    remoteBaseDir: "Vault/SubVault",
    url: "https://cloud.example.com",
    username: "alice"
};

describe("WebDavClient", () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });

    it("ensures remoteBaseDir exists by creating missing segments top-down via MKCOL", async () => {
        const calls: Array<{ method: string; url: string }> = [];
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                const method: string = param.method ?? "GET";
                calls.push({ method, url: param.url });

                if (
                    method === "PROPFIND" &&
                    param.url.endsWith("/remote.php/dav/files/alice/Vault/")
                ) {
                    return createMockResponse(
                        207,
                        `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/remote.php/dav/files/alice/Vault/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`
                    );
                }
                if (
                    method === "PROPFIND" &&
                    param.url.endsWith("/remote.php/dav/files/alice/Vault/SubVault/")
                ) {
                    return createMockResponse(404);
                }
                if (
                    method === "MKCOL" &&
                    param.url.endsWith("/remote.php/dav/files/alice/Vault/SubVault/")
                ) {
                    return createMockResponse(201);
                }
                return createMockResponse(500);
            }
        );

        const client: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 1);
        await client.ensureRemoteBaseDir();

        expect(calls).toEqual([
            {
                method: "PROPFIND",
                url: "https://cloud.example.com/remote.php/dav/files/alice/Vault/"
            },
            {
                method: "PROPFIND",
                url: "https://cloud.example.com/remote.php/dav/files/alice/Vault/SubVault/"
            },
            {
                method: "MKCOL",
                url: "https://cloud.example.com/remote.php/dav/files/alice/Vault/SubVault/"
            }
        ]);
    });

    it("performs BFS walkRemote with Depth: 1 and skips excluded directories", async () => {
        const rootXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/Notes/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/.git/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        const notesXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/Notes/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/Notes/Daily.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getlastmodified>Wed, 14 Oct 2026 18:00:00 GMT</d:getlastmodified>
                <d:getcontentlength>64</d:getcontentlength>
                <d:getetag>"daily-64"</d:getetag>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        const requestedUrls: string[] = [];
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                requestedUrls.push(param.url);
                if (param.url.endsWith("/SubVault/")) {
                    return createMockResponse(207, rootXml);
                }
                if (param.url.endsWith("/SubVault/Notes/")) {
                    return createMockResponse(207, notesXml);
                }
                return createMockResponse(404);
            }
        );

        const client: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 1);
        const items: RemoteItem[] = await client.walkRemote();

        expect(items.map((i: RemoteItem) => i.path)).toEqual(["Notes", "Notes/Daily.md"]);
        expect(requestedUrls.some((u: string) => u.includes(".git"))).toBe(false);
    });

    it("uploads binary files with X-OC-Mtime and extracts ETag from PUT response header", async () => {
        const capturedParams: RequestUrlParam[] = [];
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                capturedParams.push(typeof req === "string" ? { url: req } : req);
                return createMockResponse(201, "", { ETag: '"put-etag-999"' });
            }
        );

        const client: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 1);
        const payload: ArrayBuffer = new Uint8Array([10, 20, 30, 40]).buffer;
        const result: RemoteItem = await client.uploadFile(
            "Notes/C# File?.md",
            payload,
            1728928291789
        );

        const capturedParam: RequestUrlParam | undefined = capturedParams[0];
        expect(capturedParam).toBeDefined();
        expect(capturedParam?.url).toBe(
            "https://cloud.example.com/remote.php/dav/files/alice/Vault/SubVault/Notes/C%23%20File%3F.md"
        );
        expect(capturedParam?.contentType).toBe("application/octet-stream");
        expect(capturedParam?.headers?.["X-OC-Mtime"]).toBe("1728928291");
        expect(result.etag).toBe("put-etag-999");
        expect(result.mtime).toBe(1728928291000);
        expect(result.size).toBe(4);
    });

    it("falls back to statRemote (PROPFIND Depth: 0) when PUT response omits ETag header", async () => {
        const statXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/Notes/Fallback.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getlastmodified>Wed, 14 Oct 2026 17:51:31 GMT</d:getlastmodified>
                <d:getcontentlength>3</d:getcontentlength>
                <d:getetag>"fallback-etag-777"</d:getetag>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        const methods: string[] = [];
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                const method: string = param.method ?? "GET";
                methods.push(method);
                if (method === "PUT") {
                    return createMockResponse(204, "", {});
                }
                if (method === "PROPFIND") {
                    expect(param.headers?.["Depth"]).toBe("0");
                    return createMockResponse(207, statXml);
                }
                return createMockResponse(500);
            }
        );

        const client: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 1);
        const payload: ArrayBuffer = new Uint8Array([1, 2, 3]).buffer;
        const result: RemoteItem = await client.uploadFile(
            "Notes/Fallback.md",
            payload,
            1728928291000
        );

        expect(methods).toEqual(["PUT", "PROPFIND"]);
        expect(result.etag).toBe("fallback-etag-777");
        expect(result.size).toBe(3);
    });

    it("retries 423 Locked responses with backoff and succeeds", async () => {
        let attempts: number = 0;
        const payload: ArrayBuffer = new Uint8Array([7, 8, 9]).buffer;

        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (): RequestUrlResponsePromise => {
                attempts += 1;
                if (attempts < 3) {
                    return createMockResponse(423, "Sabre\\DAV\\Exception\\Locked");
                }
                return createMockResponse(200, "", {}, payload);
            }
        );

        const client: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 1);
        const downloaded: ArrayBuffer = await client.downloadFile("Notes/Locked.md");

        expect(attempts).toBe(3);
        expect(new Uint8Array(downloaded)).toEqual(new Uint8Array([7, 8, 9]));
    });

    it("handles HTTP 401, 403, 404, 409, and 507 Insufficient Storage errors deterministically", async () => {
        const client: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 1);

        for (const status of [401, 403, 404, 409, 507]) {
            let callCount: number = 0;
            vi.spyOn(obsidian, "requestUrl").mockImplementation(
                (): RequestUrlResponsePromise => {
                    callCount += 1;
                    return createMockResponse(status);
                }
            );

            await expect(
                client.uploadFile("Notes/Fail.md", new ArrayBuffer(8), 1728928291000)
            ).rejects.toThrow(new RegExp(String(status)));
            expect(callCount).toBe(1);
        }
    });

    it("handles partial /remote.php/dav/files URLs without duplication, skips hidden dot-folders, walks vault folders, and guards non-finite retry/mtime", async () => {
        const rootXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/.trash/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/.github/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Notes/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        const notesXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Notes/v1.0.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getlastmodified>Wed, 14 Oct 2026 18:00:00 GMT</d:getlastmodified>
                <d:getcontentlength>12</d:getcontentlength>
                <d:getetag>"n-12"</d:getetag>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        const requestedUrls: string[] = [];
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                requestedUrls.push(param.url);
                if (param.method === "PUT") {
                    const mtimeHeader: number = Number(param.headers?.["X-OC-Mtime"]);
                    expect(Number.isFinite(mtimeHeader)).toBe(true);
                    expect(mtimeHeader).toBeGreaterThan(0);
                    return createMockResponse(201, "", { ETag: '"nan-mtime-etag"' });
                }
                if (param.url.endsWith("/Vault/")) {
                    return createMockResponse(207, rootXml);
                }
                if (param.url.endsWith("/Vault/Notes/")) {
                    return createMockResponse(207, notesXml);
                }
                return createMockResponse(404);
            }
        );

        const client: WebDavClient = new WebDavClient(
            {
                ...DEFAULT_TEST_SETTINGS,
                remoteBaseDir: "Vault",
                url: "https://cloud.example.com/remote.php/dav/files/"
            },
            Number.NaN
        );

        const items: RemoteItem[] = await client.walkRemote();
        expect(items.map((i: RemoteItem) => i.path)).toEqual([
            "Notes",
            "Notes/v1.0.md"
        ]);
        expect(requestedUrls[0]).toBe(
            "https://cloud.example.com/remote.php/dav/files/alice/Vault/"
        );
        expect(requestedUrls.some((u: string) => u.includes(".trash"))).toBe(false);
        expect(requestedUrls.some((u: string) => u.includes(".github"))).toBe(false);

        const uploaded: RemoteItem = await client.uploadFile(
            "Notes/NaNMtime.md",
            new Uint8Array([1, 2]).buffer,
            Number.NaN
        );
        expect(uploaded.mtime).toBeGreaterThan(0);
    });

    it("rejects empty, root, traversal, or excluded paths in deleteItem, createDirectory, downloadFile, and uploadFile without sending requests", async () => {
        const requestSpy = vi.spyOn(obsidian, "requestUrl");
        const client: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 1);

        for (const rootOrTraversalPath of ["", "/", ".", "..", "../OtherFolder", "a/../.."]) {
            await expect(client.deleteItem(rootOrTraversalPath, true)).rejects.toThrow(
                /refused on empty root path/
            );
            await expect(client.createDirectory(rootOrTraversalPath)).rejects.toThrow(
                /refused on empty root path/
            );
            await expect(client.downloadFile(rootOrTraversalPath)).rejects.toThrow(
                /refused on empty root path/
            );
            await expect(
                client.uploadFile(rootOrTraversalPath, new ArrayBuffer(4), 1728928291000)
            ).rejects.toThrow(/refused on empty root path/);
        }

        for (const excludedPath of [
            ".obsidian/plugins/vaultdav/data.json",
            ".obsidian/plugins/VaultDAV/data.json",
            ".obsidian/plugins/vaultdav/sync-state.json",
            ".git/config"
        ]) {
            await expect(client.deleteItem(excludedPath, false)).rejects.toThrow(
                /refused on excluded path/
            );
            await expect(client.createDirectory(excludedPath)).rejects.toThrow(
                /refused on excluded path/
            );
            await expect(client.downloadFile(excludedPath)).rejects.toThrow(
                /refused on excluded path/
            );
            await expect(
                client.uploadFile(excludedPath, new ArrayBuffer(4), 1728928291000)
            ).rejects.toThrow(/refused on excluded path/);
        }

        expect(requestSpy).not.toHaveBeenCalled();
    });

    it("retries 423 Locked in ensureRemoteBaseDir, rejects when remoteBaseDir is empty or '..', and rejects when segment is a file", async () => {
        for (const badBaseDir of ["", "   ", ".", ".."]) {
            const badClient: WebDavClient = new WebDavClient(
                {
                    ...DEFAULT_TEST_SETTINGS,
                    remoteBaseDir: badBaseDir
                },
                1
            );
            await expect(badClient.ensureRemoteBaseDir()).rejects.toThrow(
                /remoteBaseDir must not be empty/
            );
        }

        let vaultPropfindAttempts: number = 0;
        const fileStatXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault</d:href>
        <d:propstat>
            <d:prop>
                <d:getlastmodified>Wed, 14 Oct 2026 18:00:00 GMT</d:getlastmodified>
                <d:getcontentlength>10</d:getcontentlength>
                <d:getetag>"file-etag"</d:getetag>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                if (param.url.endsWith("/remote.php/dav/files/alice/Vault/")) {
                    vaultPropfindAttempts += 1;
                    if (vaultPropfindAttempts === 1) {
                        return createMockResponse(423, "Locked");
                    }
                    return createMockResponse(
                        207,
                        `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/remote.php/dav/files/alice/Vault/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`
                    );
                }
                if (param.url.endsWith("/remote.php/dav/files/alice/Vault/SubVault/")) {
                    return createMockResponse(207, fileStatXml);
                }
                return createMockResponse(500);
            }
        );

        const client: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 1);
        await expect(client.ensureRemoteBaseDir()).rejects.toThrow(
            "WebDAV PROPFIND Vault/SubVault failed (remote path is not a directory)"
        );
        expect(vaultPropfindAttempts).toBe(2);
    });

    it("handles undefined headers and skips empty etag header in favor of oc-etag in extractHeaderEtag", () => {
        const client: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 1);

        expect(client.extractHeaderEtag(undefined)).toBe("");
        expect(client.extractHeaderEtag(null)).toBe("");
        expect(
            client.extractHeaderEtag({
                ETag: '""',
                "OC-ETag": '"valid-oc-etag"'
            })
        ).toBe("valid-oc-etag");
    });

    it("falls back to current timestamp when uploadFile localMtime is 0 and formats 507 Insufficient Storage", async () => {
        const statZeroMtimeXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/Notes/ZeroMtime.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getcontentlength>2</d:getcontentlength>
                <d:getetag>"zero-mtime-etag"</d:getetag>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                if (param.method === "PUT") {
                    const mtimeSec: number = Number(param.headers?.["X-OC-Mtime"]);
                    expect(mtimeSec).toBeGreaterThan(0);
                    return createMockResponse(204, "", {});
                }
                return createMockResponse(207, statZeroMtimeXml);
            }
        );

        const client: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 1);
        const uploaded: RemoteItem = await client.uploadFile(
            "Notes/ZeroMtime.md",
            new Uint8Array([1, 2]).buffer,
            0
        );
        expect(uploaded.etag).toBe("zero-mtime-etag");
        expect(uploaded.mtime).toBeGreaterThan(0);
        expect(
            client.formatStatusError("PUT", "Notes/ZeroMtime.md", 507).message
        ).toBe("WebDAV PUT Notes/ZeroMtime.md failed (507 Insufficient Storage)");
    });

    it("prevents infinite loops on cyclic directories and stops traversing deeper than MAX_WALK_DEPTH", async () => {
        const rootXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/Cycle/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        const cycleXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/Cycle/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/Cycle/Sub/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        const subXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/Cycle/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/Cycle/Sub/Note.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getlastmodified>Wed, 14 Oct 2026 18:00:00 GMT</d:getlastmodified>
                <d:getcontentlength>5</d:getcontentlength>
                <d:getetag>"note-5"</d:getetag>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        let requestCount: number = 0;
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                requestCount += 1;
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                if (param.url.endsWith("/SubVault/")) {
                    return createMockResponse(207, rootXml);
                }
                if (param.url.endsWith("/SubVault/Cycle/")) {
                    return createMockResponse(207, cycleXml);
                }
                if (param.url.endsWith("/SubVault/Cycle/Sub/")) {
                    return createMockResponse(207, subXml);
                }
                return createMockResponse(404);
            }
        );

        const client: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 1);
        const items: RemoteItem[] = await client.walkRemote();

        expect(requestCount).toBe(3);
        expect(items.map((i: RemoteItem) => i.path)).toEqual([
            "Cycle",
            "Cycle/Sub",
            "Cycle/Sub/Note.md"
        ]);

        const basePrefix: string = "https://cloud.example.com/remote.php/dav/files/alice/Vault/SubVault/";
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                const relDir: string = param.url
                    .slice(basePrefix.length)
                    .replace(/\/+$/, "");
                const childDir: string = relDir === "" ? "d" : `${relDir}/d`;
                const xml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/${childDir}/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
                return createMockResponse(207, xml);
            }
        );

        const deepItems: RemoteItem[] = await client.walkRemote();
        expect(deepItems.length).toBe(64);
    });

    it("rejects oversized files (> chunkingThresholdMB / MAX_FILE_SIZE_BYTES) in unchunked uploadFile and downloadFile with a warning", async () => {
        const client: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 1);
        const oversizedLength: number = 100 * 1024 * 1024;
        const fakeOversizedBuffer: ArrayBuffer = {
            byteLength: oversizedLength,
            slice: () => new ArrayBuffer(0)
        } as unknown as ArrayBuffer;

        const requestSpy = vi.spyOn(obsidian, "requestUrl");
        await expect(
            client.uploadFile("Notes/HugeVideo.mp4", fakeOversizedBuffer, 1728928291000)
        ).rejects.toThrow(/oversized file/i);
        expect(requestSpy).not.toHaveBeenCalled();

        requestSpy.mockImplementation((): RequestUrlResponsePromise => {
            return createMockResponse(
                200,
                "",
                { "Content-Length": String(oversizedLength) },
                fakeOversizedBuffer
            );
        });

        await expect(client.downloadFile("Notes/HugeVideo.mp4")).rejects.toThrow(
            /oversized file/i
        );
    });

    it("retries HTTP 425, 429, 503, and 504 with exponential backoff and never misinterprets persistent 5xx/rate-limit errors as 404 Not Found", async () => {
        const client: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 1);
        const payload: ArrayBuffer = new Uint8Array([1, 2, 3]).buffer;

        for (const retryStatus of [425, 429, 503, 504]) {
            let attempts: number = 0;
            vi.spyOn(obsidian, "requestUrl").mockImplementation(
                (): RequestUrlResponsePromise => {
                    attempts += 1;
                    if (attempts < 3) {
                        return createMockResponse(retryStatus, "Transient Overload");
                    }
                    return createMockResponse(200, "", {}, payload);
                }
            );

            const downloaded: ArrayBuffer = await client.downloadFile(
                `Notes/Retry-${retryStatus}.md`
            );
            expect(attempts).toBe(3);
            expect(downloaded.byteLength).toBe(3);
        }

        // Persistent 503 / 504 / 429 / 425 in statRemote and walkRemote must throw after max retries (4 total attempts), never return null like 404
        for (const persistentStatus of [425, 429, 503, 504]) {
            let statAttempts: number = 0;
            vi.spyOn(obsidian, "requestUrl").mockImplementation(
                (): RequestUrlResponsePromise => {
                    statAttempts += 1;
                    return createMockResponse(persistentStatus, "Server Overload");
                }
            );

            await expect(
                client.statRemote("Notes/Important.md", false)
            ).rejects.toThrow(new RegExp(String(persistentStatus)));
            expect(statAttempts).toBe(4);

            let walkAttempts: number = 0;
            vi.spyOn(obsidian, "requestUrl").mockImplementation(
                (): RequestUrlResponsePromise => {
                    walkAttempts += 1;
                    return createMockResponse(persistentStatus, "Server Overload");
                }
            );

            await expect(client.walkRemote()).rejects.toThrow(
                new RegExp(String(persistentStatus))
            );
            expect(walkAttempts).toBe(4);
        }
    });

    it("deduplicates case-colliding remote paths in walkRemote and normalizes weak ETag in uploadFile fallback stat", async () => {
        const rootXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/Note.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getlastmodified>Wed, 14 Oct 2026 18:00:00 GMT</d:getlastmodified>
                <d:getcontentlength>10</d:getcontentlength>
                <d:getetag>W/"etag-upper"</d:getetag>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/note.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getlastmodified>Wed, 14 Oct 2026 18:00:00 GMT</d:getlastmodified>
                <d:getcontentlength>12</d:getcontentlength>
                <d:getetag>"etag-lower"</d:getetag>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (): RequestUrlResponsePromise => createMockResponse(207, rootXml)
        );

        const client: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 1);
        const items: RemoteItem[] = await client.walkRemote();
        expect(items.map((i: RemoteItem) => i.path)).toEqual(["Note.md"]);
        expect(items[0]?.etag).toBe("etag-upper");
    });

    it("executes Nextcloud OC-Chunked upload (MKCOL, padded PUT chunks with retry, MOVE .file assembly with Destination & X-OC-Mtime, and ETag extraction)", async () => {
        const recordedRequests: Array<{
            bodyLength: number;
            headers: Record<string, string>;
            method: string;
            url: string;
        }> = [];
        let secondChunkAttempts: number = 0;

        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                const method: string = param.method ?? "GET";
                const bodyLength: number =
                    param.body instanceof ArrayBuffer ? param.body.byteLength : 0;
                recordedRequests.push({
                    bodyLength,
                    headers: param.headers ?? {},
                    method,
                    url: param.url
                });

                if (method === "MKCOL") {
                    return createMockResponse(201);
                }
                if (method === "PUT") {
                    if (param.url.endsWith("/0000000000000002")) {
                        secondChunkAttempts += 1;
                        if (secondChunkAttempts === 1) {
                            return createMockResponse(423, "Locked");
                        }
                    }
                    return createMockResponse(201);
                }
                if (method === "MOVE") {
                    return createMockResponse(201, "", {
                        "OC-ETag": '"chunked-etag-42"'
                    });
                }
                return createMockResponse(500);
            }
        );

        const client: WebDavClient = new WebDavClient(
            {
                ...DEFAULT_TEST_SETTINGS,
                chunkSizeMB: 4 / (1024 * 1024)
            },
            1
        );
        const payloadBytes: Uint8Array<ArrayBuffer> = new Uint8Array([
            1, 2, 3, 4, 5, 6, 7, 8, 9, 10
        ]);
        const progressEvents: Array<[number, number]> = [];

        const item: RemoteItem = await client.uploadFileChunked(
            "Notes/Large Video.mp4",
            payloadBytes.buffer,
            1728928291789,
            (done: number, total: number): void => {
                progressEvents.push([done, total]);
            }
        );

        expect(secondChunkAttempts).toBe(2);
        expect(progressEvents).toEqual([
            [1, 3],
            [2, 3],
            [3, 3]
        ]);
        expect(item.etag).toBe("chunked-etag-42");
        expect(item.mtime).toBe(1728928291000);
        expect(item.size).toBe(10);

        const mkcolReq = recordedRequests[0];
        expect(mkcolReq?.method).toBe("MKCOL");
        expect(mkcolReq?.url).toMatch(
            /^https:\/\/cloud\.example\.com\/remote\.php\/dav\/uploads\/alice\/[A-Za-z0-9-]+$/
        );

        const transferPrefix: string = mkcolReq?.url ?? "";
        const putUrls: string[] = recordedRequests
            .filter((r) => r.method === "PUT")
            .map((r) => r.url);
        expect(putUrls).toEqual([
            `${transferPrefix}/0000000000000001`,
            `${transferPrefix}/0000000000000002`,
            `${transferPrefix}/0000000000000002`,
            `${transferPrefix}/0000000000000003`
        ]);

        const moveReq = recordedRequests[recordedRequests.length - 1];
        expect(moveReq?.method).toBe("MOVE");
        expect(moveReq?.url).toBe(`${transferPrefix}/.file`);
        expect(moveReq?.headers["Destination"]).toBe(
            "https://cloud.example.com/remote.php/dav/files/alice/Vault/SubVault/Notes/Large%20Video.mp4"
        );
        expect(moveReq?.headers["X-OC-Mtime"]).toBe("1728928291");
    });

    it("downloads large files in parallel Range chunks using Uint8Array.set() with retry backoff and progress reporting", async () => {
        const fullPayload: Uint8Array<ArrayBuffer> = new Uint8Array([
            10, 11, 12, 13, 20, 21, 22, 23, 30, 31
        ]);
        const rangeHeaders: string[] = [];
        let secondRangeAttempts: number = 0;

        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                const rangeHeader: string = param.headers?.["Range"] ?? "";
                rangeHeaders.push(rangeHeader);

                if (rangeHeader === "bytes=4-7") {
                    secondRangeAttempts += 1;
                    if (secondRangeAttempts === 1) {
                        return createMockResponse(503, "Service Unavailable");
                    }
                }

                const match: RegExpExecArray | null =
                    /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
                if (match === null) {
                    return createMockResponse(400);
                }
                const start: number = Number(match[1]);
                const end: number = Number(match[2]);
                const slice: ArrayBuffer = fullPayload.buffer.slice(start, end + 1);
                return createMockResponse(
                    206,
                    "",
                    {
                        "Content-Range": `bytes ${start}-${end}/${fullPayload.byteLength}`
                    },
                    slice
                );
            }
        );

        const client: WebDavClient = new WebDavClient(
            {
                ...DEFAULT_TEST_SETTINGS,
                chunkSizeMB: 4 / (1024 * 1024)
            },
            1
        );
        const progressEvents: Array<[number, number]> = [];

        const downloaded: ArrayBuffer = await client.downloadFileChunked(
            "Notes/LargeArchive.zip",
            fullPayload.byteLength,
            (done: number, total: number): void => {
                progressEvents.push([done, total]);
            }
        );

        expect(secondRangeAttempts).toBe(2);
        expect(new Uint8Array(downloaded)).toEqual(fullPayload);
        expect(rangeHeaders).toContain("bytes=0-3");
        expect(rangeHeaders).toContain("bytes=4-7");
        expect(rangeHeaders).toContain("bytes=8-9");
        expect(progressEvents).toEqual([
            [1, 3],
            [2, 3],
            [3, 3]
        ]);

        // Defensive guards on empty / invalid paths and sizes
        await expect(
            client.downloadFileChunked("../escape.bin", 10)
        ).rejects.toThrow(/refused on empty root path/);
        await expect(
            client.downloadFileChunked(".git/config", 10)
        ).rejects.toThrow(/refused on excluded path/);
        await expect(
            client.downloadFileChunked("Notes/Valid.bin", Number.NaN)
        ).rejects.toThrow(/Invalid file size/);
        await expect(
            client.uploadFileChunked("../escape.bin", new ArrayBuffer(4), 1000)
        ).rejects.toThrow(/refused on empty root path/);
        await expect(
            client.uploadFileChunked(".git/config", new ArrayBuffer(4), 1000)
        ).rejects.toThrow(/refused on excluded path/);

        const emptyBuf: ArrayBuffer = await client.downloadFileChunked(
            "Notes/Empty.bin",
            0
        );
        expect(emptyBuf.byteLength).toBe(0);
    });

    it("prevents silent zero-fill corruption on truncated 206 chunks, slices full-body 200 fallback at chunk offset, and enforces MAX_CHUNKED_FILE_SIZE_BYTES", async () => {
        const client: WebDavClient = new WebDavClient(
            {
                ...DEFAULT_TEST_SETTINGS,
                chunkSizeMB: 4 / (1024 * 1024)
            },
            1
        );

        // 1. Truncated 206 Partial Content (returns 2 bytes instead of 4) must throw, never zero-fill
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (): RequestUrlResponsePromise => {
                return createMockResponse(
                    206,
                    "",
                    { "Content-Range": "bytes 0-3/8" },
                    new Uint8Array([10, 11]).buffer
                );
            }
        );
        await expect(
            client.downloadFileChunked("Notes/Truncated206.bin", 8)
        ).rejects.toThrow(/unexpected chunk length/i);

        // 2. Server ignores Range header and returns HTTP 200 with full 10-byte file
        const fullPayload: Uint8Array<ArrayBuffer> = new Uint8Array([
            10, 11, 12, 13, 20, 21, 22, 23, 30, 31
        ]);
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (): RequestUrlResponsePromise => {
                return createMockResponse(200, "", {}, fullPayload.buffer);
            }
        );
        const downloaded200: ArrayBuffer = await client.downloadFileChunked(
            "Notes/FullBody200.bin",
            fullPayload.byteLength
        );
        expect(new Uint8Array(downloaded200)).toEqual(fullPayload);

        // 3. Server returns HTTP 200 with truncated body must throw
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (): RequestUrlResponsePromise => {
                return createMockResponse(
                    200,
                    "",
                    {},
                    new Uint8Array([1, 2, 3]).buffer
                );
            }
        );
        await expect(
            client.downloadFileChunked("Notes/Truncated200.bin", 10)
        ).rejects.toThrow(/unexpected full body length/i);

        // 4. Oversized totalSize (> 1 GB) must be rejected before allocating memory
        await expect(
            client.downloadFileChunked("Notes/Bomb.bin", 2 * 1024 * 1024 * 1024)
        ).rejects.toThrow(/oversized chunked file/i);
    });

    it("cleans up orphaned remote chunk staging directory via DELETE when uploadFileChunked fails on PUT or MOVE", async () => {
        const client: WebDavClient = new WebDavClient(
            {
                ...DEFAULT_TEST_SETTINGS,
                chunkSizeMB: 4 / (1024 * 1024)
            },
            1
        );
        const payload: ArrayBuffer = new Uint8Array([1, 2, 3, 4, 5, 6]).buffer;

        // 1. Failure during chunk PUT triggers DELETE on transferDirUrl
        const putFailCalls: Array<{ method: string; url: string }> = [];
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                const method: string = param.method ?? "GET";
                putFailCalls.push({ method, url: param.url });
                if (method === "MKCOL") {
                    return createMockResponse(201);
                }
                if (method === "PUT") {
                    return createMockResponse(507);
                }
                if (method === "DELETE") {
                    return createMockResponse(204);
                }
                return createMockResponse(500);
            }
        );

        await expect(
            client.uploadFileChunked("Notes/AbortPut.bin", payload, 1728928291000)
        ).rejects.toThrow(/507 Insufficient Storage/);

        const mkcolUrl: string = putFailCalls[0]?.url ?? "";
        expect(putFailCalls.map((c) => c.method)).toEqual([
            "MKCOL",
            "PUT",
            "DELETE"
        ]);
        expect(putFailCalls[2]?.url).toBe(mkcolUrl);

        // 2. Failure during final MOVE triggers DELETE on transferDirUrl and preserves original error even if DELETE fails
        const moveFailCalls: Array<{ method: string; url: string }> = [];
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                const method: string = param.method ?? "GET";
                moveFailCalls.push({ method, url: param.url });
                if (method === "MKCOL" || method === "PUT") {
                    return createMockResponse(201);
                }
                if (method === "MOVE") {
                    return createMockResponse(409);
                }
                if (method === "DELETE") {
                    return createMockResponse(500);
                }
                return createMockResponse(500);
            }
        );

        await expect(
            client.uploadFileChunked("Notes/AbortMove.bin", payload, 1728928291000)
        ).rejects.toThrow(/409 Conflict/);
        expect(moveFailCalls.map((c) => c.method)).toEqual([
            "MKCOL",
            "PUT",
            "PUT",
            "MOVE",
            "DELETE"
        ]);
        expect(moveFailCalls[4]?.url).toBe(moveFailCalls[0]?.url);
    });

    it("rejects traversal and excluded paths in listDirectory and statRemote, isolates settings from external mutation, and blocks root/excluded remoteBaseDir across all methods", async () => {
        const requestSpy = vi.spyOn(obsidian, "requestUrl");
        const mutableSettings: WebDavClientConfig = { ...DEFAULT_TEST_SETTINGS };
        const client: WebDavClient = new WebDavClient(mutableSettings, 1);

        // Constructor must reject empty or control-char app passwords and never retain plaintext appPassword on the instance
        for (const badPassword of ["", "   ", "secret\r\ninjected", "pw\0null"]) {
            expect(
                () =>
                    new WebDavClient(
                        { ...DEFAULT_TEST_SETTINGS, appPassword: badPassword },
                        1
                    )
            ).toThrow(/app password/i);
        }
        expect(JSON.stringify(client)).not.toContain("app-password-123");

        // Traversal and control-char paths must throw in listDirectory and statRemote instead of normalizing to ""
        for (const badPath of [
            ".",
            "..",
            "../secret",
            "Notes/../../secret",
            "a\0b",
            "\n",
            "\r/",
            "\t"
        ]) {
            await expect(client.listDirectory(badPath)).rejects.toThrow(
                /refused on empty root path/
            );
            await expect(client.statRemote(badPath, false)).rejects.toThrow(
                /refused on empty root path/
            );
        }

        // Excluded paths must throw in listDirectory and statRemote
        for (const excludedPath of [
            ".git",
            ".trash",
            ".obsidian/plugins/vaultdav/data.json",
            ".obsidian/plugins/vaultdav/sync-state.json"
        ]) {
            await expect(client.listDirectory(excludedPath)).rejects.toThrow(
                /refused on excluded path/
            );
            await expect(client.statRemote(excludedPath, false)).rejects.toThrow(
                /refused on excluded path/
            );
        }
        expect(requestSpy).not.toHaveBeenCalled();

        // External mutation of the settings object passed to constructor must not affect client
        mutableSettings.remoteBaseDir = "";
        mutableSettings.username = "attacker";
        expect(client.buildResourceUrl("Notes/Test.md", false)).toBe(
            "https://cloud.example.com/remote.php/dav/files/alice/Vault/SubVault/Notes/Test.md"
        );

        // Client initialized with empty, traversal, or excluded remoteBaseDir must refuse all operations
        for (const badBaseDir of ["", "/", "..", ".obsidian/plugins/vaultdav", ".git"]) {
            const badClient: WebDavClient = new WebDavClient(
                {
                    ...DEFAULT_TEST_SETTINGS,
                    remoteBaseDir: badBaseDir
                },
                1
            );
            expect(() => badClient.buildResourceUrl("Notes/File.md", false)).toThrow(
                /remoteBaseDir/
            );
            await expect(badClient.deleteItem("Notes/File.md", false)).rejects.toThrow(
                /remoteBaseDir/
            );
            await expect(badClient.walkRemote()).rejects.toThrow(/remoteBaseDir/);
            await expect(badClient.statRemote("", true)).rejects.toThrow(
                /remoteBaseDir/
            );
        }
        expect(requestSpy).not.toHaveBeenCalled();
    });

    it("verifies remote directory emptiness before recursive WebDAV DELETE and returns cleanly on 404", async () => {
        const client: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 1);

        const nonEmptyXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/Project/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/Project/.git/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        const nonEmptyMethods: string[] = [];
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                nonEmptyMethods.push(param.method ?? "GET");
                return createMockResponse(207, nonEmptyXml);
            }
        );

        await expect(client.deleteItem("Project", true)).rejects.toThrow(/ENOTEMPTY/);
        expect(nonEmptyMethods).toEqual(["PROPFIND"]);

        const emptyXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/EmptyDir/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        const emptyMethods: string[] = [];
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                emptyMethods.push(param.method ?? "GET");
                if (param.method === "PROPFIND") {
                    return createMockResponse(207, emptyXml);
                }
                return createMockResponse(204);
            }
        );

        await client.deleteItem("EmptyDir", true);
        expect(emptyMethods).toEqual(["PROPFIND", "DELETE"]);

        const goneMethods: string[] = [];
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                goneMethods.push(param.method ?? "GET");
                return createMockResponse(404);
            }
        );

        await client.deleteItem("AlreadyGone", true);
        expect(goneMethods).toEqual(["PROPFIND"]);
    });

    it("enforces ETag and Content-Range integrity, single-request HTTP 200 short-circuit, clamped chunk bounds, custom configDir, and non-retried MOVE timeout", async () => {
        // 1. Single-request HTTP 200 short-circuit when server ignores Range
        const fullPayload: Uint8Array<ArrayBuffer> = new Uint8Array([
            1, 2, 3, 4, 5, 6, 7, 8, 9, 10
        ]);
        let http200Requests: number = 0;
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (): RequestUrlResponsePromise => {
                http200Requests += 1;
                return createMockResponse(
                    200,
                    "",
                    { ETag: '"same-etag"' },
                    fullPayload.buffer
                );
            }
        );

        const smallChunkClient: WebDavClient = new WebDavClient(
            {
                ...DEFAULT_TEST_SETTINGS,
                chunkSizeMB: 4 / (1024 * 1024)
            },
            1
        );
        const downloaded200: ArrayBuffer =
            await smallChunkClient.downloadFileChunked(
                "Notes/NoRange.bin",
                fullPayload.byteLength,
                undefined,
                "same-etag"
            );
        expect(new Uint8Array(downloaded200)).toEqual(fullPayload);
        expect(http200Requests).toBe(1);

        // 2. Mid-download ETag drift must reject to prevent torn reads
        let driftCall: number = 0;
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                driftCall += 1;
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                const range: string = param.headers?.["Range"] ?? "";
                const match: RegExpExecArray | null =
                    /^bytes=(\d+)-(\d+)$/.exec(range);
                const start: number = Number(match?.[1] ?? 0);
                const end: number = Number(match?.[2] ?? 0);
                return createMockResponse(
                    206,
                    "",
                    {
                        "Content-Range": `bytes ${start}-${end}/10`,
                        ETag: driftCall === 1 ? '"v1"' : '"v2"'
                    },
                    fullPayload.buffer.slice(start, end + 1)
                );
            }
        );
        await expect(
            smallChunkClient.downloadFileChunked(
                "Notes/Drifting.bin",
                10,
                undefined,
                "v1"
            )
        ).rejects.toThrow(/ETag changed/i);

        // 3. Mismatched Content-Range header must reject
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (): RequestUrlResponsePromise =>
                createMockResponse(
                    206,
                    "",
                    {
                        "Content-Range": "bytes 4-7/10",
                        ETag: '"v1"'
                    },
                    fullPayload.buffer.slice(0, 4)
                )
        );
        await expect(
            smallChunkClient.downloadFileChunked(
                "Notes/BadRange.bin",
                10,
                undefined,
                "v1"
            )
        ).rejects.toThrow(/Content-Range/i);

        // 4. Extreme chunkSizeMB (1e305) must clamp instead of overflowing to Infinity (0 chunks / zero-fill)
        let extremeRequests: number = 0;
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (): RequestUrlResponsePromise => {
                extremeRequests += 1;
                return createMockResponse(
                    206,
                    "",
                    { "Content-Range": "bytes 0-9/10" },
                    fullPayload.buffer
                );
            }
        );
        const extremeClient: WebDavClient = new WebDavClient(
            {
                ...DEFAULT_TEST_SETTINGS,
                chunkSizeMB: 1e305,
                chunkingThresholdMB: 0.5
            },
            1
        );
        const extremeDownloaded: ArrayBuffer =
            await extremeClient.downloadFileChunked("Notes/Extreme.bin", 10);
        expect(extremeRequests).toBe(1);
        expect(new Uint8Array(extremeDownloaded)).toEqual(fullPayload);

        // Fractional chunkingThresholdMB (< 1) falls back to 90 MB (matching SyncEngine) instead of rejecting 1 MB files
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (): RequestUrlResponsePromise =>
                createMockResponse(201, "", { ETag: '"ok-etag"' })
        );
        const oneMbBuffer: ArrayBuffer = new ArrayBuffer(1024 * 1024);
        const uploadedOneMb: RemoteItem = await extremeClient.uploadFile(
            "Notes/OneMb.bin",
            oneMbBuffer,
            1728928291000
        );
        expect(uploadedOneMb.etag).toBe("ok-etag");

        // 5. Custom configDir is refused by client guards
        const customConfigClient: WebDavClient = new WebDavClient(
            DEFAULT_TEST_SETTINGS,
            1,
            ".obsidian-mobile"
        );
        await expect(
            customConfigClient.uploadFile(
                ".obsidian-mobile/plugins/vaultdav/data.json",
                new ArrayBuffer(4),
                1728928291000
            )
        ).rejects.toThrow(/refused on excluded path/);

        // 6. Client timeout on MOVE /.file must not retry MOVE multiple times
        let moveCalls: number = 0;
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                if (param.method === "MKCOL" || param.method === "PUT") {
                    return createMockResponse(201);
                }
                if (param.method === "MOVE") {
                    moveCalls += 1;
                    const errPromise: Promise<RequestUrlResponse> =
                        Promise.reject(
                            new Error(
                                "WebDAV MOVE Notes/Slow.bin timed out after 300000ms"
                            )
                        );
                    const rejectedAb: Promise<ArrayBuffer> = Promise.reject(
                        new Error("timeout")
                    );
                    const rejectedJson: Promise<unknown> = Promise.reject(
                        new Error("timeout")
                    );
                    const rejectedText: Promise<string> = Promise.reject(
                        new Error("timeout")
                    );
                    void rejectedAb.catch(() => undefined);
                    void rejectedJson.catch(() => undefined);
                    void rejectedText.catch(() => undefined);
                    return Object.assign(errPromise, {
                        arrayBuffer: rejectedAb,
                        json: rejectedJson,
                        text: rejectedText
                    });
                }
                return createMockResponse(204);
            }
        );
        await expect(
            smallChunkClient.uploadFileChunked(
                "Notes/Slow.bin",
                new Uint8Array([1, 2, 3, 4]).buffer,
                1728928291000
            )
        ).rejects.toThrow(/timed out/i);
        expect(moveCalls).toBe(1);
    });

    it("avoids retrying or deleting staging dir on HTTP 504 MOVE assembly timeout, returns HTTP 200 chunked download directly without copying, and aborts remaining chunks on failure", async () => {
        const smallChunkClient: WebDavClient = new WebDavClient(
            {
                ...DEFAULT_TEST_SETTINGS,
                chunkSizeMB: 4 / (1024 * 1024)
            },
            0
        );

        // 1. HTTP 504 on MOVE /.file must neither retry MOVE nor DELETE the active staging dir
        const move504Methods: string[] = [];
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                const method: string = param.method ?? "GET";
                move504Methods.push(method);
                if (method === "MKCOL" || method === "PUT") {
                    return createMockResponse(201);
                }
                if (method === "MOVE") {
                    return createMockResponse(504, "Gateway Timeout");
                }
                return createMockResponse(204);
            }
        );

        await expect(
            smallChunkClient.uploadFileChunked(
                "Notes/GatewayTimeout.bin",
                new Uint8Array([1, 2, 3, 4, 5, 6]).buffer,
                1728928291000
            )
        ).rejects.toThrow(/504 Gateway Timeout/);
        expect(move504Methods).toEqual(["MKCOL", "PUT", "PUT", "MOVE"]);

        // 2. HTTP 200 fallback on chunk 0 returns the exact response ArrayBuffer directly without extra full-file copy
        const fullPayload: ArrayBuffer = new Uint8Array([
            10, 20, 30, 40, 50, 60, 70, 80
        ]).buffer;
        vi.spyOn(obsidian, "requestUrl").mockImplementationOnce(
            (): RequestUrlResponsePromise =>
                createMockResponse(200, "", { ETag: '"direct-200"' }, fullPayload)
        );
        const directDownloaded: ArrayBuffer =
            await smallChunkClient.downloadFileChunked(
                "Notes/Direct200.bin",
                fullPayload.byteLength
            );
        expect(directDownloaded).toBe(fullPayload);

        // 3. Failure in chunk 1 aborts remaining queued chunks (chunks 5..9) and suppresses late onProgress callbacks
        const requestedRanges: string[] = [];
        const progressEvents: Array<[number, number]> = [];
        let rejectSettled: boolean = false;
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                const range: string = param.headers?.Range ?? "";
                requestedRanges.push(range);
                if (range === "bytes=0-3") {
                    return createMockResponse(
                        206,
                        "",
                        { "Content-Range": "bytes 0-3/40", ETag: '"etag-10"' },
                        new Uint8Array([0, 1, 2, 3]).buffer
                    );
                }
                if (range === "bytes=4-7") {
                    return createMockResponse(
                        206,
                        "",
                        { "Content-Range": "bytes 4-7/40", ETag: '"etag-changed"' },
                        new Uint8Array([4, 5, 6, 7]).buffer
                    );
                }
                const delayedRangeBounds: string = range.replace("bytes=", "");
                const delayedResp: Promise<RequestUrlResponse> = new Promise(
                    (resolve) => {
                        setTimeout(() => {
                            resolve({
                                arrayBuffer: new Uint8Array([8, 9, 10, 11]).buffer,
                                headers: {
                                    "Content-Range": `bytes ${delayedRangeBounds}/40`,
                                    ETag: '"etag-10"'
                                },
                                json: {},
                                status: 206,
                                text: ""
                            });
                        }, 15);
                    }
                );
                return Object.assign(delayedResp, {
                    arrayBuffer: delayedResp.then((r) => r.arrayBuffer),
                    json: delayedResp.then((r): unknown => r.json as unknown),
                    text: delayedResp.then((r) => r.text)
                });
            }
        );

        await expect(
            smallChunkClient.downloadFileChunked(
                "Notes/AbortMidDownload.bin",
                40,
                (done: number, total: number): void => {
                    progressEvents.push([done, total]);
                    expect(rejectSettled).toBe(false);
                },
                '"etag-10"'
            )
        ).rejects.toThrow(/ETag changed/i);
        rejectSettled = true;
        await new Promise<void>((resolve) => setTimeout(resolve, 40));

        // Chunk 0 + up to 4 parallel workers (chunks 1..4) = at most 5 requests out of 10 chunks
        expect(requestedRanges.length).toBeLessThanOrEqual(5);
        expect(progressEvents).toEqual([[1, 10]]);
    });

    it("refuses configDir and hidden dot-paths in client operations and skips them during walkRemote", async () => {
        const client: WebDavClient = new WebDavClient(
            DEFAULT_TEST_SETTINGS,
            1,
            ".obsidian"
        );
        const customClient: WebDavClient = new WebDavClient(
            {
                ...DEFAULT_TEST_SETTINGS,
                remoteBaseDir: "Vault"
            },
            1,
            "custom-config"
        );

        await expect(
            client.uploadFile(".obsidian/app.json", new ArrayBuffer(4), 1728928291000)
        ).rejects.toThrow(/refused on excluded path/);
        await expect(
            client.downloadFile(".obsidian/themes/Minimal/theme.css")
        ).rejects.toThrow(/refused on excluded path/);
        await expect(
            client.uploadFile(".obsidian-mobile/app.json", new ArrayBuffer(4), 1728928291000)
        ).rejects.toThrow(/refused on excluded path/);
        await expect(
            client.uploadFile("Notes/.hidden.md", new ArrayBuffer(4), 1728928291000)
        ).rejects.toThrow(/refused on excluded path/);
        await expect(
            customClient.uploadFile("custom-config/app.json", new ArrayBuffer(4), 1728928291000)
        ).rejects.toThrow(/refused on excluded path/);

        const requestedUrls: string[] = [];
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const url: string = typeof req === "string" ? req : req.url;
                requestedUrls.push(url);
                if (url.endsWith("/Vault/")) {
                    return createMockResponse(
                        207,
                        `<?xml version="1.0" encoding="utf-8"?>
                        <d:multistatus xmlns:d="DAV:">
                            <d:response>
                                <d:href>/remote.php/dav/files/alice/Vault/</d:href>
                                <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
                            </d:response>
                            <d:response>
                                <d:href>/remote.php/dav/files/alice/Vault/.obsidian/</d:href>
                                <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
                            </d:response>
                            <d:response>
                                <d:href>/remote.php/dav/files/alice/Vault/custom-config/</d:href>
                                <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
                            </d:response>
                            <d:response>
                                <d:href>/remote.php/dav/files/alice/Vault/.github/</d:href>
                                <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
                            </d:response>
                            <d:response>
                                <d:href>/remote.php/dav/files/alice/Vault/.hidden.md</d:href>
                                <d:propstat><d:prop><d:resourcetype/><d:getcontentlength>10</d:getcontentlength><d:getetag>"e-h"</d:getetag><d:getlastmodified>Wed, 14 Oct 2026 19:51:31 GMT</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
                            </d:response>
                            <d:response>
                                <d:href>/remote.php/dav/files/alice/Vault/Notes/</d:href>
                                <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
                            </d:response>
                        </d:multistatus>`
                    );
                }
                if (url.endsWith("/Vault/Notes/")) {
                    return createMockResponse(
                        207,
                        `<?xml version="1.0" encoding="utf-8"?>
                        <d:multistatus xmlns:d="DAV:">
                            <d:response>
                                <d:href>/remote.php/dav/files/alice/Vault/Notes/</d:href>
                                <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
                            </d:response>
                            <d:response>
                                <d:href>/remote.php/dav/files/alice/Vault/Notes/v1.2.md</d:href>
                                <d:propstat><d:prop><d:resourcetype/><d:getcontentlength>12</d:getcontentlength><d:getetag>"e-v1"</d:getetag><d:getlastmodified>Wed, 14 Oct 2026 19:51:31 GMT</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
                            </d:response>
                        </d:multistatus>`
                    );
                }
                throw new Error(`Unexpected PROPFIND URL: ${url}`);
            }
        );

        const walked: RemoteItem[] = await customClient.walkRemote();
        expect(walked.map((item: RemoteItem) => item.path)).toEqual([
            "Notes",
            "Notes/v1.2.md"
        ]);
        expect(requestedUrls.some((url: string) => url.includes(".obsidian"))).toBe(false);
        expect(requestedUrls.some((url: string) => url.includes("custom-config"))).toBe(
            false
        );
        expect(requestedUrls.some((url: string) => url.includes(".github"))).toBe(false);
    });

    it("refuses recursive DELETE on remote directories containing unparseable or forbidden children, exposes getRemoteTarget(), and normalizes Basic Auth usernames", async () => {
        const client: WebDavClient = new WebDavClient(
            {
                ...DEFAULT_TEST_SETTINGS,
                remoteBaseDir: "Vault",
                username: "  alice  "
            },
            1,
            ".obsidian"
        );
        expect(client.getRemoteTarget()).toBe(
            "https://cloud.example.com/remote.php/dav/files/alice/Vault"
        );

        const methodsSent: string[] = [];
        let capturedAuthHeader: string = "";
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                const method: string = param.method ?? "GET";
                methodsSent.push(method);
                capturedAuthHeader = param.headers?.Authorization ?? "";
                if (method === "PROPFIND" && param.url.endsWith("/Vault/ColonDir/")) {
                    return createMockResponse(
                        207,
                        `<?xml version="1.0" encoding="utf-8"?>
                        <d:multistatus xmlns:d="DAV:">
                            <d:response>
                                <d:href>/remote.php/dav/files/alice/Vault/ColonDir/</d:href>
                                <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
                            </d:response>
                            <d:response>
                                <d:href>/remote.php/dav/files/alice/Vault/ColonDir/2026:01:01-backup.tar.gz</d:href>
                                <d:propstat><d:prop><d:resourcetype/><d:getcontentlength>4096</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
                            </d:response>
                        </d:multistatus>`
                    );
                }
                if (method === "PROPFIND" && param.url.endsWith("/Vault/ForbiddenDir/")) {
                    return createMockResponse(
                        207,
                        `<?xml version="1.0" encoding="utf-8"?>
                        <d:multistatus xmlns:d="DAV:">
                            <d:response>
                                <d:href>/remote.php/dav/files/alice/Vault/ForbiddenDir/</d:href>
                                <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
                            </d:response>
                            <d:response>
                                <d:href>/remote.php/dav/files/alice/Vault/ForbiddenDir/Protected/</d:href>
                                <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 403 Forbidden</d:status></d:propstat>
                            </d:response>
                        </d:multistatus>`
                    );
                }
                throw new Error(`Unexpected ${method} to ${param.url}`);
            }
        );

        await expect(client.deleteItem("ColonDir", true)).rejects.toThrow(/ENOTEMPTY/);
        await expect(client.deleteItem("ForbiddenDir", true)).rejects.toThrow(/ENOTEMPTY/);
        expect(methodsSent).toEqual(["PROPFIND", "PROPFIND"]);
        expect(capturedAuthHeader).toBe(
            util.encodeBasicAuth("alice", DEFAULT_TEST_SETTINGS.appPassword)
        );
    });

    it("extracts ETag and Last-Modified in downloadFileWithMetadata(), enforces default request timeouts, and cleans up staging dir on PUT timeout even when path contains 'WebDAV MOVE'", async () => {
        const client: WebDavClient = new WebDavClient(
            {
                ...DEFAULT_TEST_SETTINGS,
                chunkSizeMB: 0.000002
            },
            0,
            ".obsidian"
        );

        // 1. downloadFileWithMetadata extracts normalized ETag and second-precision Last-Modified
        const bodyBytes: ArrayBuffer = new TextEncoder().encode("fresh-body").buffer;
        vi.spyOn(obsidian, "requestUrl").mockImplementationOnce(
            (): RequestUrlResponsePromise =>
                createMockResponse(
                    200,
                    "",
                    {
                        ETag: 'W/"etag-fresh"',
                        "Last-Modified": "Mon, 14 Oct 2026 19:51:31 GMT"
                    },
                    bodyBytes
                )
        );
        const metaResult = await client.downloadFileWithMetadata("Notes/Fresh.md");
        expect(new TextDecoder().decode(metaResult.content)).toBe("fresh-body");
        expect(metaResult.etag).toBe("etag-fresh");
        expect(metaResult.mtime).toBe(Date.UTC(2026, 9, 14, 19, 51, 31));

        // 2. PUT chunk timeout on a path containing "WebDAV MOVE" still cleans up transfer staging directory
        let deletedStagingUrl: string = "";
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                if (param.method === "MKCOL") {
                    return createMockResponse(201);
                }
                if (param.method === "PUT") {
                    const rejected: Promise<RequestUrlResponse> = Promise.reject(
                        new Error(
                            "WebDAV PUT Notes/WebDAV MOVE.bin timed out after 60000ms"
                        )
                    );
                    const noopRej = Promise.reject(new Error("timeout"));
                    void noopRej.catch(() => undefined);
                    return Object.assign(rejected, {
                        arrayBuffer: noopRej as Promise<ArrayBuffer>,
                        json: noopRej,
                        text: noopRej as Promise<string>
                    });
                }
                if (param.method === "DELETE") {
                    deletedStagingUrl = param.url;
                    return createMockResponse(204);
                }
                return createMockResponse(204);
            }
        );
        await expect(
            client.uploadFileChunked(
                "Notes/WebDAV MOVE.bin",
                new Uint8Array([1, 2, 3, 4]).buffer,
                1728928291000
            )
        ).rejects.toThrow(/timed out after/);
        expect(deletedStagingUrl).toContain("/remote.php/dav/uploads/alice/");

        // 3. Standard PROPFIND without explicit timeoutMs still times out via default request timeout
        vi.useFakeTimers();
        try {
            vi.spyOn(obsidian, "requestUrl").mockImplementation(
                (): RequestUrlResponsePromise => {
                    const pending: Promise<RequestUrlResponse> = new Promise<RequestUrlResponse>(
                        () => undefined
                    );
                    return Object.assign(pending, {
                        arrayBuffer: new Promise<ArrayBuffer>(() => undefined),
                        json: new Promise<unknown>(() => undefined),
                        text: new Promise<string>(() => undefined)
                    });
                }
            );
            const statPromise = client.statRemote("Notes/Hanging.md", false);
            const rejectionAssertion = expect(statPromise).rejects.toThrow(
                /timed out after 30000ms/
            );
            await vi.advanceTimersByTimeAsync(150_000);
            await rejectionAssertion;
        } finally {
            vi.useRealTimers();
        }
    });

    it("retries transient 502 Bad Gateway up to max retries on idempotent requests, formats 502 errors, throws in statRemote and walkRemote on persistent 502, and suppresses 502 retry and staging cleanup on chunked MOVE", async () => {
        vi.spyOn(util, "delay").mockResolvedValue(undefined);
        const client: WebDavClient = new WebDavClient(
            {
                ...DEFAULT_TEST_SETTINGS,
                chunkSizeMB: 4 / (1024 * 1024)
            },
            0
        );

        expect(
            client.formatStatusError("GET", "Notes/Gateway.md", 502).message
        ).toBe("WebDAV GET Notes/Gateway.md failed (502 Bad Gateway)");

        // 1. Transient 502 succeeds on the 4th attempt (DEFAULT_MAX_RETRIES = 3)
        let transientAttempts: number = 0;
        const payload: ArrayBuffer = new Uint8Array([4, 5, 6]).buffer;
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (): RequestUrlResponsePromise => {
                transientAttempts += 1;
                if (transientAttempts <= 3) {
                    return createMockResponse(502, "Bad Gateway");
                }
                return createMockResponse(200, "", {}, payload);
            }
        );
        const downloaded: ArrayBuffer = await client.downloadFile("Notes/Gateway.md");
        expect(transientAttempts).toBe(4);
        expect(new Uint8Array(downloaded)).toEqual(new Uint8Array([4, 5, 6]));

        // 2. Exhausted 502 formats status error and throws in downloadFile, statRemote, and walkRemote (never null)
        let downloadAttempts: number = 0;
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (): RequestUrlResponsePromise => {
                downloadAttempts += 1;
                return createMockResponse(502, "Bad Gateway");
            }
        );
        await expect(client.downloadFile("Notes/Down.md")).rejects.toThrow(
            "WebDAV GET Notes/Down.md failed (502 Bad Gateway)"
        );
        expect(downloadAttempts).toBe(4);

        let statAttempts: number = 0;
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (): RequestUrlResponsePromise => {
                statAttempts += 1;
                return createMockResponse(502, "Bad Gateway");
            }
        );
        await expect(client.statRemote("Notes/Down.md", false)).rejects.toThrow(
            "WebDAV PROPFIND Notes/Down.md failed (502 Bad Gateway)"
        );
        expect(statAttempts).toBe(4);

        let walkAttempts: number = 0;
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (): RequestUrlResponsePromise => {
                walkAttempts += 1;
                return createMockResponse(502, "Bad Gateway");
            }
        );
        await expect(client.walkRemote()).rejects.toThrow(
            "WebDAV PROPFIND / failed (502 Bad Gateway)"
        );
        expect(walkAttempts).toBe(4);

        // 3. 502 on chunked MOVE /.file does NOT retry MOVE and does NOT delete active staging dir
        const move502Methods: string[] = [];
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                const method: string = param.method ?? "GET";
                move502Methods.push(method);
                if (method === "MKCOL" || method === "PUT") {
                    return createMockResponse(201);
                }
                if (method === "MOVE") {
                    return createMockResponse(502, "Bad Gateway");
                }
                return createMockResponse(204);
            }
        );
        await expect(
            client.uploadFileChunked(
                "Notes/Move502NoRetry.bin",
                new Uint8Array([1, 2, 3, 4]).buffer,
                1728928291000
            )
        ).rejects.toThrow(
            "WebDAV MOVE Notes/Move502NoRetry.bin failed (502 Bad Gateway)"
        );
        expect(move502Methods).toEqual(["MKCOL", "PUT", "MOVE"]);

        // 4. 502 on moveItem does NOT retry because retryOnNetworkError is false
        let renameMove502Calls: number = 0;
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (): RequestUrlResponsePromise => {
                renameMove502Calls += 1;
                return createMockResponse(502, "Bad Gateway");
            }
        );
        await expect(
            client.moveItem("Notes/Old.md", "Notes/New.md", false)
        ).rejects.toThrow(
            "WebDAV MOVE Notes/Old.md failed (502 Bad Gateway)"
        );
        expect(renameMove502Calls).toBe(1);
    });

    it("parses Retry-After integer seconds and RFC 9110 HTTP-dates with clamping and rejects invalid or control-character headers", () => {
        const client: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 0);
        const fixedNowMs: number = Date.UTC(2026, 11, 9, 12, 0, 0);

        // Case-insensitive header names and integer seconds
        expect(client.parseRetryAfterMs({ "Retry-After": "0" }, fixedNowMs)).toBe(0);
        expect(client.parseRetryAfterMs({ "retry-after": "12" }, fixedNowMs)).toBe(12000);
        expect(client.parseRetryAfterMs({ "RETRY-AFTER": " 12 " }, fixedNowMs)).toBe(12000);
        expect(client.parseRetryAfterMs({ "Retry-After": "120" }, fixedNowMs)).toBe(60000);
        expect(
            client.parseRetryAfterMs({ "Retry-After": "9".repeat(128) }, fixedNowMs)
        ).toBe(60000);

        // RFC 9110 HTTP-date formats: IMF-fixdate, RFC 850, and asctime() normalized to GMT
        expect(
            client.parseRetryAfterMs(
                { "Retry-After": "Wed, 09 Dec 2026 12:00:15 GMT" },
                fixedNowMs
            )
        ).toBe(15000);
        expect(
            client.parseRetryAfterMs(
                { "Retry-After": "Wed, 09 Dec 2026 12:00:10 UTC" },
                fixedNowMs
            )
        ).toBe(10000);
        expect(
            client.parseRetryAfterMs(
                { "Retry-After": "wed, 09 dec 2026 12:00:15 gmt" },
                fixedNowMs
            )
        ).toBe(15000);
        expect(
            client.parseRetryAfterMs(
                { "Retry-After": "Wednesday, 09-Dec-26 12:00:20 GMT" },
                fixedNowMs
            )
        ).toBe(20000);
        expect(
            client.parseRetryAfterMs(
                { "Retry-After": "Wednesday, 09-Dec-2026 12:00:20 GMT" },
                fixedNowMs
            )
        ).toBe(20000);
        expect(
            client.parseRetryAfterMs(
                { "Retry-After": "Wed Dec  9 12:00:25 2026" },
                fixedNowMs
            )
        ).toBe(25000);
        expect(
            client.parseRetryAfterMs(
                { "Retry-After": "Wed Dec 09 12:00:05 2026" },
                fixedNowMs
            )
        ).toBe(5000);

        // Past HTTP-dates clamp to 0; distant future HTTP-dates clamp to 60000
        expect(
            client.parseRetryAfterMs(
                { "Retry-After": "Wed, 09 Dec 2026 11:59:50 GMT" },
                fixedNowMs
            )
        ).toBe(0);
        expect(
            client.parseRetryAfterMs(
                { "Retry-After": "Wed, 09 Dec 2026 12:05:00 GMT" },
                fixedNowMs
            )
        ).toBe(60000);

        // Non-finite nowMs falls back to Date.now()
        vi.spyOn(Date, "now").mockReturnValue(fixedNowMs);
        expect(
            client.parseRetryAfterMs(
                { "Retry-After": "Wed, 09 Dec 2026 12:00:15 GMT" },
                Number.NaN
            )
        ).toBe(15000);
        expect(
            client.parseRetryAfterMs(
                { "Retry-After": "Wed, 09 Dec 2026 12:00:15 GMT" },
                Number.POSITIVE_INFINITY
            )
        ).toBe(15000);
        expect(
            client.parseRetryAfterMs(
                { "Retry-After": "Wed, 09 Dec 2026 12:00:15 GMT" },
                Number.NEGATIVE_INFINITY
            )
        ).toBe(15000);

        // Missing, empty, negative, fractional, control-char, oversized, and unparseable values return null
        expect(client.parseRetryAfterMs(undefined, fixedNowMs)).toBeNull();
        expect(client.parseRetryAfterMs(null, fixedNowMs)).toBeNull();
        expect(client.parseRetryAfterMs({}, fixedNowMs)).toBeNull();
        expect(
            client.parseRetryAfterMs({ "Content-Type": "text/plain" }, fixedNowMs)
        ).toBeNull();

        const invalidValues: ReadonlyArray<string> = [
            "",
            "   ",
            "-5",
            "12.5",
            "2030.1",
            "5\0",
            "5\r\nX-Injected: 1",
            "1\x1f2",
            "1\x7f",
            "1".repeat(129),
            "not-a-date",
            "Tue, 99 Xyz 2026 99:99:99 GMT",
            "Sun, 06 Nov 1994 08:49:37 EST"
        ];
        for (const badValue of invalidValues) {
            expect(
                client.parseRetryAfterMs({ "Retry-After": badValue }, fixedNowMs),
                `expected null for Retry-After=${JSON.stringify(badValue)}`
            ).toBeNull();
        }
    });

    it("computes bounded multiplicative jitter, honors Retry-After in requestWithRetry, and applies jitter to both HTTP and request-error retries", async () => {
        const fixedNowMs: number = Date.UTC(2026, 11, 9, 12, 0, 0);
        vi.spyOn(Date, "now").mockReturnValue(fixedNowMs);

        const client: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 500);
        const randomSpy = vi.spyOn(Math, "random");

        // 1. Bounded multiplicative jitter in [0.75, 1.25) with integer millisecond rounding
        randomSpy.mockReturnValue(0);
        expect(client.computeRetryDelayMs(0, undefined, fixedNowMs)).toBe(375);
        expect(client.computeRetryDelayMs(1, undefined, fixedNowMs)).toBe(750);
        expect(client.computeRetryDelayMs(-2, undefined, fixedNowMs)).toBe(375);
        expect(client.computeRetryDelayMs(Number.NaN, undefined, fixedNowMs)).toBe(375);
        expect(
            client.computeRetryDelayMs(Number.POSITIVE_INFINITY, undefined, fixedNowMs)
        ).toBe(375);

        randomSpy.mockReturnValue(0.5);
        expect(client.computeRetryDelayMs(0, undefined, fixedNowMs)).toBe(500);
        expect(client.computeRetryDelayMs(1, undefined, fixedNowMs)).toBe(1000);

        randomSpy.mockReturnValue(0.999);
        const highJitter: number = client.computeRetryDelayMs(0, undefined, fixedNowMs);
        expect(Number.isInteger(highJitter)).toBe(true);
        expect(highJitter).toBe(625);

        const oddBaseClient: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 501);
        randomSpy.mockReturnValue(0.1);
        const roundedDelay: number = oddBaseClient.computeRetryDelayMs(
            0,
            undefined,
            fixedNowMs
        );
        expect(Number.isInteger(roundedDelay)).toBe(true);
        expect(roundedDelay).toBe(401);

        // 2. Extreme attempt and retryBaseMs values clamp at MAX_RETRY_AFTER_MS (60000)
        randomSpy.mockReturnValue(0.5);
        expect(client.computeRetryDelayMs(10000, undefined, fixedNowMs)).toBe(60000);
        const extremeBaseClient: WebDavClient = new WebDavClient(
            DEFAULT_TEST_SETTINGS,
            1e308
        );
        expect(extremeBaseClient.computeRetryDelayMs(1, undefined, fixedNowMs)).toBe(
            60000
        );

        // 3. retryBaseMs = 0 stays 0ms without Retry-After, but still honors explicit Retry-After
        const zeroBaseClient: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 0);
        expect(zeroBaseClient.computeRetryDelayMs(2, undefined, fixedNowMs)).toBe(0);
        expect(
            zeroBaseClient.computeRetryDelayMs(2, { "Retry-After": "4" }, fixedNowMs)
        ).toBe(4000);
        expect(
            zeroBaseClient.computeRetryDelayMs(2, { "Retry-After": "120" }, fixedNowMs)
        ).toBe(60000);

        // 4. Retry-After acts as a floor against jittered backoff and clamps at 60000
        randomSpy.mockReturnValue(0.5);
        expect(
            client.computeRetryDelayMs(1, { "Retry-After": "0" }, fixedNowMs)
        ).toBe(1000);
        expect(
            client.computeRetryDelayMs(1, { "Retry-After": "5" }, fixedNowMs)
        ).toBe(5000);
        expect(
            client.computeRetryDelayMs(1, { "Retry-After": "300" }, fixedNowMs)
        ).toBe(60000);

        // 5. requestWithRetry honors integer and HTTP-date Retry-After on 429/503 and clamps oversized delays
        const delaySpy = vi.spyOn(util, "delay").mockResolvedValue(undefined);
        const debugSpy = vi.spyOn(log, "debug").mockImplementation(() => undefined);
        const rawDateHeader: string = "Wed, 09 Dec 2026 12:00:09 GMT";

        let retryAfterCalls: number = 0;
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (): RequestUrlResponsePromise => {
                retryAfterCalls += 1;
                if (retryAfterCalls === 1) {
                    return createMockResponse(429, "Too Many Requests", {
                        "Retry-After": "7"
                    });
                }
                if (retryAfterCalls === 2) {
                    return createMockResponse(503, "Service Unavailable", {
                        "retry-after": rawDateHeader
                    });
                }
                if (retryAfterCalls === 3) {
                    return createMockResponse(429, "Too Many Requests", {
                        "Retry-After": "300"
                    });
                }
                return createMockResponse(200, "", {}, new Uint8Array([9]).buffer);
            }
        );

        randomSpy.mockReturnValue(0);
        const retryAfterDownloaded: ArrayBuffer = await client.downloadFile(
            "Notes/RateLimited.md"
        );
        expect(retryAfterDownloaded.byteLength).toBe(1);
        expect(delaySpy.mock.calls.map((call) => call[0])).toEqual([
            7000,
            9000,
            60000
        ]);
        expect(debugSpy).toHaveBeenCalledTimes(3);
        for (const debugCall of debugSpy.mock.calls) {
            expect(String(debugCall[0])).not.toContain(rawDateHeader);
        }

        // 6. requestWithRetry applies jittered delays on HTTP status retries without Retry-After
        delaySpy.mockClear();
        let statusCalls: number = 0;
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (): RequestUrlResponsePromise => {
                statusCalls += 1;
                if (statusCalls <= 2) {
                    return createMockResponse(503, "Service Unavailable");
                }
                return createMockResponse(200, "", {}, new Uint8Array([1]).buffer);
            }
        );
        randomSpy.mockReturnValue(0);
        await client.downloadFile("Notes/JitterStatus.md");
        expect(delaySpy.mock.calls.map((call) => call[0])).toEqual([375, 750]);

        // 7. requestWithRetry applies jittered delays on caught request-error retries
        delaySpy.mockClear();
        let errorCalls: number = 0;
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (): RequestUrlResponsePromise => {
                errorCalls += 1;
                if (errorCalls <= 2) {
                    const rejected: Promise<RequestUrlResponse> = Promise.reject(
                        new Error("net::ERR_CONNECTION_RESET")
                    );
                    const noopRej: Promise<never> = Promise.reject(new Error("net"));
                    void noopRej.catch(() => undefined);
                    return Object.assign(rejected, {
                        arrayBuffer: noopRej as Promise<ArrayBuffer>,
                        json: noopRej,
                        text: noopRej as Promise<string>
                    });
                }
                return createMockResponse(200, "", {}, new Uint8Array([2]).buffer);
            }
        );
        randomSpy.mockReturnValue(0);
        await client.downloadFile("Notes/JitterError.md");
        expect(delaySpy.mock.calls.map((call) => call[0])).toEqual([375, 750]);
    });

    it("sends OC-Total-Length on MKCOL, chunk PUTs, and assembly MOVE (including zero-byte files) and aborts immediately on 507 MKCOL", async () => {
        const client: WebDavClient = new WebDavClient(
            {
                ...DEFAULT_TEST_SETTINGS,
                chunkSizeMB: 4 / (1024 * 1024)
            },
            0
        );

        // 1. Multi-chunk payload sends OC-Total-Length on MKCOL, every PUT, and MOVE
        const multiChunkCalls: Array<{
            headers: Record<string, string>;
            method: string;
        }> = [];
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                const method: string = param.method ?? "GET";
                multiChunkCalls.push({ headers: param.headers ?? {}, method });
                if (method === "MKCOL" || method === "PUT") {
                    return createMockResponse(201);
                }
                if (method === "MOVE") {
                    return createMockResponse(201, "", { ETag: '"total-len-10"' });
                }
                return createMockResponse(500);
            }
        );

        const payload: ArrayBuffer = new Uint8Array([
            1, 2, 3, 4, 5, 6, 7, 8, 9, 10
        ]).buffer;
        const multiItem: RemoteItem = await client.uploadFileChunked(
            "Notes/ChunkedWithLength.bin",
            payload,
            1728928291000
        );
        expect(multiItem.size).toBe(10);
        expect(multiChunkCalls.map((call) => call.method)).toEqual([
            "MKCOL",
            "PUT",
            "PUT",
            "PUT",
            "MOVE"
        ]);
        for (const call of multiChunkCalls) {
            expect(
                call.headers["OC-Total-Length"],
                `expected OC-Total-Length=10 on ${call.method}`
            ).toBe("10");
        }

        // 2. Zero-byte payload sends OC-Total-Length: "0" on MKCOL, PUT, and MOVE
        const zeroByteCalls: Array<{
            headers: Record<string, string>;
            method: string;
        }> = [];
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                const method: string = param.method ?? "GET";
                zeroByteCalls.push({ headers: param.headers ?? {}, method });
                if (method === "MKCOL" || method === "PUT") {
                    return createMockResponse(201);
                }
                if (method === "MOVE") {
                    return createMockResponse(201, "", { ETag: '"zero-byte-etag"' });
                }
                return createMockResponse(500);
            }
        );

        const zeroItem: RemoteItem = await client.uploadFileChunked(
            "Notes/ZeroByte.bin",
            new ArrayBuffer(0),
            1728928291000
        );
        expect(zeroItem.size).toBe(0);
        expect(zeroByteCalls.map((call) => call.method)).toEqual([
            "MKCOL",
            "PUT",
            "MOVE"
        ]);
        for (const call of zeroByteCalls) {
            expect(
                call.headers["OC-Total-Length"],
                `expected OC-Total-Length=0 on ${call.method}`
            ).toBe("0");
        }

        // 3. 507 Insufficient Storage on MKCOL aborts immediately without PUT, MOVE, or DELETE
        const quotaCalls: Array<{
            headers: Record<string, string>;
            method: string;
        }> = [];
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                const method: string = param.method ?? "GET";
                quotaCalls.push({ headers: param.headers ?? {}, method });
                return createMockResponse(507, "Insufficient Storage");
            }
        );

        await expect(
            client.uploadFileChunked(
                "Notes/QuotaExceeded.bin",
                payload,
                1728928291000
            )
        ).rejects.toThrow(
            "WebDAV MKCOL Notes/QuotaExceeded.bin failed (507 Insufficient Storage)"
        );
        expect(quotaCalls.map((call) => call.method)).toEqual(["MKCOL"]);
        expect(quotaCalls[0]?.headers["OC-Total-Length"]).toBe("10");
    });

    it("prunes unchanged subtrees in walkRemote, normalizes synthesized descendants, and skips PROPFIND on unchanged empty directories", async () => {
        const rootXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/</d:href>
        <d:propstat>
            <d:prop>
                <d:getetag>"root-etag-1"</d:getetag>
                <d:resourcetype><d:collection/></d:resourcetype>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/Notes/</d:href>
        <d:propstat>
            <d:prop>
                <d:getlastmodified>Wed, 14 Oct 2026 18:00:00 GMT</d:getlastmodified>
                <d:getetag>"notes-etag-1"</d:getetag>
                <d:resourcetype><d:collection/></d:resourcetype>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/EmptyDir/</d:href>
        <d:propstat>
            <d:prop>
                <d:getlastmodified>Wed, 14 Oct 2026 18:00:00 GMT</d:getlastmodified>
                <d:getetag>"empty-etag-1"</d:getetag>
                <d:resourcetype><d:collection/></d:resourcetype>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        const requestedUrls: string[] = [];
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                requestedUrls.push(param.url);
                if (param.url.endsWith("/SubVault/")) {
                    return createMockResponse(207, rootXml);
                }
                return createMockResponse(500);
            }
        );

        let fallbackCount: number = 0;
        const client: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 1);
        const items: RemoteItem[] = await client.walkRemote({
            canPruneDirectory: (dir: RemoteItem): RemoteItem[] | null => {
                if (dir.path === "Notes" && dir.etag === "notes-etag-1") {
                    return [
                        {
                            etag: 'W/"sub-dir-etag"',
                            href: "",
                            isDirectory: true,
                            mtime: 1728928291789,
                            path: "Notes/Sub",
                            size: 999
                        },
                        {
                            etag: '"file-etag-1"',
                            href: "   \n/bad-control-href",
                            isDirectory: false,
                            mtime: 1728928292456,
                            path: "Notes/Sub/A B.md",
                            size: 42
                        },
                        {
                            etag: '"kept-href-etag"',
                            href: " /remote.php/dav/files/alice/Vault/SubVault/Notes/Keep.md ",
                            isDirectory: false,
                            mtime: Number.NaN,
                            path: "Notes/Keep.md",
                            size: -10
                        }
                    ];
                }
                if (dir.path === "EmptyDir" && dir.etag === "empty-etag-1") {
                    return [];
                }
                return null;
            },
            onFullWalkFallback: (): void => {
                fallbackCount += 1;
            }
        });

        expect(fallbackCount).toBe(0);
        expect(requestedUrls).toEqual([
            "https://cloud.example.com/remote.php/dav/files/alice/Vault/SubVault/"
        ]);
        expect(items.map((item: RemoteItem) => item.path)).toEqual([
            "Notes",
            "Notes/Sub",
            "Notes/Sub/A B.md",
            "Notes/Keep.md",
            "EmptyDir"
        ]);
        expect(items[1]).toEqual({
            etag: "sub-dir-etag",
            href: "https://cloud.example.com/remote.php/dav/files/alice/Vault/SubVault/Notes/Sub/",
            isDirectory: true,
            mtime: 1728928291000,
            path: "Notes/Sub",
            size: 0
        });
        expect(items[2]).toEqual({
            etag: "file-etag-1",
            href: "https://cloud.example.com/remote.php/dav/files/alice/Vault/SubVault/Notes/Sub/A%20B.md",
            isDirectory: false,
            mtime: 1728928292000,
            path: "Notes/Sub/A B.md",
            size: 42
        });
        expect(items[3]).toEqual({
            etag: "kept-href-etag",
            href: "/remote.php/dav/files/alice/Vault/SubVault/Notes/Keep.md",
            isDirectory: false,
            mtime: 0,
            path: "Notes/Keep.md",
            size: 0
        });
    });

    it("falls back to full walk when root PROPFIND self-entry has empty or missing ETag, and prunes nested unchanged subtrees inside changed parents", async () => {
        const makeDirXml = (
            selfHref: string | null,
            selfEtag: string,
            children: Array<{ etag?: string; href: string; isDir: boolean }>
        ): string => {
            const selfBlock: string =
                selfHref === null
                    ? ""
                    : `<d:response>
        <d:href>${selfHref}</d:href>
        <d:propstat>
            <d:prop>
                ${selfEtag !== "" ? `<d:getetag>${selfEtag}</d:getetag>` : ""}
                <d:resourcetype><d:collection/></d:resourcetype>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>`;
            const childBlocks: string = children
                .map(
                    (child) => `<d:response>
        <d:href>${child.href}</d:href>
        <d:propstat>
            <d:prop>
                ${child.etag !== undefined && child.etag !== "" ? `<d:getetag>${child.etag}</d:getetag>` : ""}
                <d:resourcetype>${child.isDir ? "<d:collection/>" : ""}</d:resourcetype>
                ${child.isDir ? "" : "<d:getcontentlength>10</d:getcontentlength>"}
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>`
                )
                .join("\n");
            return `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${selfBlock}${childBlocks}</d:multistatus>`;
        };

        const client: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 1);

        // 1. Root self-entry with empty ETag disables pruning and invokes onFullWalkFallback
        for (const rootSelfCase of [
            {
                label: "empty root ETag",
                rootXml: makeDirXml(
                    "/remote.php/dav/files/alice/Vault/SubVault/",
                    "",
                    [
                        {
                            etag: '"notes-etag"',
                            href: "/remote.php/dav/files/alice/Vault/SubVault/Notes/",
                            isDir: true
                        }
                    ]
                )
            },
            {
                label: "missing root self-entry",
                rootXml: makeDirXml(null, "", [
                    {
                        etag: '"notes-etag"',
                        href: "/remote.php/dav/files/alice/Vault/SubVault/Notes/",
                        isDir: true
                    }
                ])
            }
        ]) {
            const notesXml: string = makeDirXml(
                "/remote.php/dav/files/alice/Vault/SubVault/Notes/",
                '"notes-etag"',
                [
                    {
                        etag: '"a-etag"',
                        href: "/remote.php/dav/files/alice/Vault/SubVault/Notes/A.md",
                        isDir: false
                    }
                ]
            );
            const requestedUrls: string[] = [];
            vi.spyOn(obsidian, "requestUrl").mockImplementation(
                (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                    const param: RequestUrlParam =
                        typeof req === "string" ? { url: req } : req;
                    requestedUrls.push(param.url);
                    if (param.url.endsWith("/SubVault/")) {
                        return createMockResponse(207, rootSelfCase.rootXml);
                    }
                    if (param.url.endsWith("/SubVault/Notes/")) {
                        return createMockResponse(207, notesXml);
                    }
                    return createMockResponse(404);
                }
            );

            let pruneCalls: number = 0;
            let fallbackCalls: number = 0;
            const walked: RemoteItem[] = await client.walkRemote({
                canPruneDirectory: (): RemoteItem[] | null => {
                    pruneCalls += 1;
                    return [];
                },
                onFullWalkFallback: (): void => {
                    fallbackCalls += 1;
                }
            });

            expect(fallbackCalls, rootSelfCase.label).toBe(1);
            expect(pruneCalls, rootSelfCase.label).toBe(0);
            expect(walked.map((item: RemoteItem) => item.path), rootSelfCase.label).toEqual([
                "Notes",
                "Notes/A.md"
            ]);
            expect(requestedUrls, rootSelfCase.label).toEqual([
                "https://cloud.example.com/remote.php/dav/files/alice/Vault/SubVault/",
                "https://cloud.example.com/remote.php/dav/files/alice/Vault/SubVault/Notes/"
            ]);
        }

        // 2. Changed parent descends (canPruneDirectory returns null or empty dir ETag), nested unchanged subdir is still pruned
        const rootChangedXml: string = makeDirXml(
            "/remote.php/dav/files/alice/Vault/SubVault/",
            '"root-v2"',
            [
                {
                    etag: '"parent-v2"',
                    href: "/remote.php/dav/files/alice/Vault/SubVault/Parent/",
                    isDir: true
                },
                {
                    etag: "",
                    href: "/remote.php/dav/files/alice/Vault/SubVault/NoEtagDir/",
                    isDir: true
                }
            ]
        );
        const parentXml: string = makeDirXml(
            "/remote.php/dav/files/alice/Vault/SubVault/Parent/",
            '"parent-v2"',
            [
                {
                    etag: '"child-unchanged"',
                    href: "/remote.php/dav/files/alice/Vault/SubVault/Parent/Unchanged/",
                    isDir: true
                },
                {
                    etag: '"new-file"',
                    href: "/remote.php/dav/files/alice/Vault/SubVault/Parent/New.md",
                    isDir: false
                }
            ]
        );
        const noEtagDirXml: string = makeDirXml(
            "/remote.php/dav/files/alice/Vault/SubVault/NoEtagDir/",
            "",
            [
                {
                    etag: '"leaf"',
                    href: "/remote.php/dav/files/alice/Vault/SubVault/NoEtagDir/Leaf.md",
                    isDir: false
                }
            ]
        );

        const nestedUrls: string[] = [];
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                nestedUrls.push(param.url);
                if (param.url.endsWith("/SubVault/")) {
                    return createMockResponse(207, rootChangedXml);
                }
                if (param.url.endsWith("/SubVault/Parent/")) {
                    return createMockResponse(207, parentXml);
                }
                if (param.url.endsWith("/SubVault/NoEtagDir/")) {
                    return createMockResponse(207, noEtagDirXml);
                }
                return createMockResponse(500);
            }
        );

        const nestedPruneArgs: string[] = [];
        const nestedWalked: RemoteItem[] = await client.walkRemote({
            canPruneDirectory: (dir: RemoteItem): RemoteItem[] | null => {
                nestedPruneArgs.push(dir.path);
                if (
                    dir.path === "Parent/Unchanged" &&
                    dir.etag === "child-unchanged"
                ) {
                    return [
                        {
                            etag: "cached-deep",
                            href: "",
                            isDirectory: false,
                            mtime: 1728928000000,
                            path: "Parent/Unchanged/Deep.md",
                            size: 12
                        }
                    ];
                }
                return null;
            }
        });

        expect(nestedPruneArgs).toEqual(["Parent", "Parent/Unchanged"]);
        expect(nestedUrls).toEqual([
            "https://cloud.example.com/remote.php/dav/files/alice/Vault/SubVault/",
            "https://cloud.example.com/remote.php/dav/files/alice/Vault/SubVault/Parent/",
            "https://cloud.example.com/remote.php/dav/files/alice/Vault/SubVault/NoEtagDir/"
        ]);
        expect(nestedWalked.map((item: RemoteItem) => item.path)).toEqual([
            "Parent",
            "NoEtagDir",
            "Parent/Unchanged",
            "Parent/Unchanged/Deep.md",
            "Parent/New.md",
            "NoEtagDir/Leaf.md"
        ]);
    });

    it("enforces exact-case prefix boundary, exclusions, custom configDir, MAX_WALK_DEPTH, and case-collision deduplication on pruned descendants", async () => {
        const warnSpy = vi.spyOn(log, "warn").mockImplementation((): void => undefined);
        const rootXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/</d:href>
        <d:propstat>
            <d:prop>
                <d:getetag>"root-v1"</d:getetag>
                <d:resourcetype><d:collection/></d:resourcetype>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/Notes/</d:href>
        <d:propstat>
            <d:prop>
                <d:getetag>"notes-v1"</d:getetag>
                <d:resourcetype><d:collection/></d:resourcetype>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/custom-cfg/</d:href>
        <d:propstat>
            <d:prop>
                <d:getetag>"cfg-v1"</d:getetag>
                <d:resourcetype><d:collection/></d:resourcetype>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                if (param.url.endsWith("/SubVault/")) {
                    return createMockResponse(207, rootXml);
                }
                return createMockResponse(500);
            }
        );

        const deepSegments: string[] = ["Notes"];
        for (let i: number = 0; i < util.MAX_WALK_DEPTH; i += 1) {
            deepSegments.push(`d${i}`);
        }
        const tooDeepPath: string = deepSegments.join("/");

        const client: WebDavClient = new WebDavClient(
            DEFAULT_TEST_SETTINGS,
            1,
            "custom-cfg"
        );
        const items: RemoteItem[] = await client.walkRemote({
            canPruneDirectory: (dir: RemoteItem): RemoteItem[] | null => {
                if (dir.path !== "Notes") {
                    return null;
                }
                return [
                    {
                        etag: "self",
                        href: "",
                        isDirectory: true,
                        mtime: 1000,
                        path: "Notes",
                        size: 0
                    },
                    {
                        etag: "sibling",
                        href: "",
                        isDirectory: false,
                        mtime: 1000,
                        path: "NotesArchive/doc.md",
                        size: 10
                    },
                    {
                        etag: "wrong-case",
                        href: "",
                        isDirectory: false,
                        mtime: 1000,
                        path: "notes/doc.md",
                        size: 10
                    },
                    {
                        etag: "traversal",
                        href: "",
                        isDirectory: false,
                        mtime: 1000,
                        path: "../escape.md",
                        size: 10
                    },
                    {
                        etag: "dot-excluded",
                        href: "",
                        isDirectory: false,
                        mtime: 1000,
                        path: "Notes/.secret.md",
                        size: 10
                    },
                    {
                        etag: "node-modules-excluded",
                        href: "",
                        isDirectory: false,
                        mtime: 1000,
                        path: "Notes/node_modules/pkg.js",
                        size: 10
                    },
                    {
                        etag: "cfg-excluded",
                        href: "",
                        isDirectory: false,
                        mtime: 1000,
                        path: "custom-cfg/app.json",
                        size: 10
                    },
                    {
                        etag: "too-deep",
                        href: "",
                        isDirectory: false,
                        mtime: 1000,
                        path: tooDeepPath,
                        size: 10
                    },
                    {
                        etag: "valid-first",
                        href: "",
                        isDirectory: false,
                        mtime: 1000,
                        path: "Notes/Doc.md",
                        size: 10
                    },
                    {
                        etag: "valid-dup-exact",
                        href: "",
                        isDirectory: false,
                        mtime: 1000,
                        path: "Notes/Doc.md",
                        size: 20
                    },
                    {
                        etag: "valid-dup-case",
                        href: "",
                        isDirectory: false,
                        mtime: 1000,
                        path: "Notes/doc.md",
                        size: 30
                    }
                ];
            }
        });

        expect(items.map((item: RemoteItem) => item.path)).toEqual([
            "Notes",
            "Notes/Doc.md"
        ]);
        expect(items[1]?.size).toBe(10);
        expect(warnSpy).toHaveBeenCalledTimes(2);
        expect(String(warnSpy.mock.calls[0]?.[0])).toContain(
            `exceeding maximum depth (${util.MAX_WALK_DEPTH})`
        );
        expect(String(warnSpy.mock.calls[1]?.[0])).toContain("Notes/doc.md");
    });

    it("supports cooperative AbortSignal cancellation in requestWithRetry() without breaking committed responses", async () => {
        const client: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 5000);

        // 1. Pre-aborted signal aborts before sending any HTTP request
        const requestSpy = vi.spyOn(obsidian, "requestUrl");
        const preAborted: AbortController = new AbortController();
        preAborted.abort();
        await expect(
            client.requestWithRetry(
                { method: "GET", path: "Notes/A.md", signal: preAborted.signal },
                false
            )
        ).rejects.toThrow(SyncCancelledError);
        expect(requestSpy).not.toHaveBeenCalled();

        // 2. Abort during HTTP 503 retry backoff wakes up immediately and never retries SyncCancelledError
        vi.useFakeTimers();
        try {
            const retryController: AbortController = new AbortController();
            let statusAttempts: number = 0;
            requestSpy.mockImplementation(
                (): RequestUrlResponsePromise => {
                    statusAttempts += 1;
                    return createMockResponse(503);
                }
            );
            const retryPromise: Promise<RequestUrlResponse> =
                client.requestWithRetry(
                    {
                        method: "GET",
                        path: "Notes/Retry.md",
                        signal: retryController.signal
                    },
                    false
                );
            await Promise.resolve();
            await Promise.resolve();
            expect(statusAttempts).toBe(1);
            retryController.abort();
            await expect(retryPromise).rejects.toThrow(SyncCancelledError);
            expect(statusAttempts).toBe(1);

            // 3. Abort during caught network error retry backoff wakes up immediately
            const errorController: AbortController = new AbortController();
            let errorAttempts: number = 0;
            requestSpy.mockImplementation((): RequestUrlResponsePromise => {
                errorAttempts += 1;
                return Promise.reject(
                    new Error("ECONNRESET")
                ) as unknown as RequestUrlResponsePromise;
            });
            const errPromise: Promise<RequestUrlResponse> =
                client.requestWithRetry(
                    {
                        method: "GET",
                        path: "Notes/NetErr.md",
                        signal: errorController.signal
                    },
                    false
                );
            await Promise.resolve();
            await Promise.resolve();
            expect(errorAttempts).toBe(1);
            errorController.abort();
            await expect(errPromise).rejects.toThrow(SyncCancelledError);
            expect(errorAttempts).toBe(1);
        } finally {
            vi.useRealTimers();
        }

        // 4. Exhausted retryable status when aborted mid-attempt throws SyncCancelledError instead of returning 503
        const exhaustedClient: WebDavClient = new WebDavClient(
            DEFAULT_TEST_SETTINGS,
            0
        );
        const exhaustedController: AbortController = new AbortController();
        let attemptCount: number = 0;
        requestSpy.mockImplementation((): RequestUrlResponsePromise => {
            attemptCount += 1;
            if (attemptCount === 4) {
                exhaustedController.abort();
            }
            return createMockResponse(503);
        });
        await expect(
            exhaustedClient.requestWithRetry(
                {
                    method: "GET",
                    path: "Notes/Exhausted.md",
                    signal: exhaustedController.signal
                },
                false
            )
        ).rejects.toThrow(SyncCancelledError);
        expect(attemptCount).toBe(4);

        // 5. Already-received non-retryable 201/204 response is still returned if aborted mid-request
        const commitController: AbortController = new AbortController();
        requestSpy.mockImplementationOnce((): RequestUrlResponsePromise => {
            commitController.abort();
            return createMockResponse(201, "", { ETag: '"committed-etag"' });
        });
        const committed: RequestUrlResponse =
            await exhaustedClient.requestWithRetry(
                {
                    method: "PUT",
                    path: "Notes/Committed.md",
                    signal: commitController.signal
                },
                false
            );
        expect(committed.status).toBe(201);
        expect(committed.headers["ETag"]).toBe('"committed-etag"');

        // 6. Non-retryable timeout error (retryOnTimeout: false) when aborted mid-request throws SyncCancelledError
        const timeoutAbortController: AbortController = new AbortController();
        requestSpy.mockImplementationOnce((): RequestUrlResponsePromise => {
            timeoutAbortController.abort();
            return Promise.reject(
                new Error("WebDAV MOVE Large/Video.bin timed out after 300000ms")
            ) as unknown as RequestUrlResponsePromise;
        });
        await expect(
            exhaustedClient.requestWithRetry(
                {
                    method: "MOVE",
                    path: "Large/Video.bin",
                    retryOnTimeout: false,
                    signal: timeoutAbortController.signal
                },
                false
            )
        ).rejects.toThrow(SyncCancelledError);
    });

    it("preserves uploadFile() post-PUT metadata on abort before or during fallbackStat", async () => {
        const client: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 5000);
        const payload: ArrayBuffer = new Uint8Array([1, 2, 3, 4]).buffer;

        // 1. Aborted while PUT is in flight -> PUT returns 204 without ETag -> skips fallback statRemote
        const controller1: AbortController = new AbortController();
        const methods1: string[] = [];
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                methods1.push(param.method ?? "GET");
                controller1.abort();
                return createMockResponse(204, "", {});
            }
        );
        const uploaded1: RemoteItem = await client.uploadFile(
            "Notes/NoEtag.md",
            payload,
            1728928291000,
            controller1.signal
        );
        expect(methods1).toEqual(["PUT"]);
        expect(uploaded1.etag).toBe("");
        expect(uploaded1.size).toBe(4);
        expect(uploaded1.path).toBe("Notes/NoEtag.md");

        // 2. Aborted while fallback statRemote is retrying 503 -> catches SyncCancelledError and still returns committed metadata
        vi.useFakeTimers();
        try {
            const controller2: AbortController = new AbortController();
            const methods2: string[] = [];
            let resolvePropfindStarted!: () => void;
            const propfindStarted: Promise<void> = new Promise<void>(
                (resolve) => {
                    resolvePropfindStarted = resolve;
                }
            );
            vi.spyOn(obsidian, "requestUrl").mockImplementation(
                (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                    const param: RequestUrlParam =
                        typeof req === "string" ? { url: req } : req;
                    const method: string = param.method ?? "GET";
                    methods2.push(method);
                    if (method === "PUT") {
                        return createMockResponse(204, "", {});
                    }
                    resolvePropfindStarted();
                    return createMockResponse(503, "", {});
                }
            );
            const uploadPromise: Promise<RemoteItem> = client.uploadFile(
                "Notes/RetryStat.md",
                payload,
                1728928291000,
                controller2.signal
            );
            await propfindStarted;
            // Let requestWithRetry receive the 503 and enter util.delay()
            for (let i: number = 0; i < 6; i += 1) {
                await Promise.resolve();
            }
            controller2.abort();
            const uploaded2: RemoteItem = await uploadPromise;
            expect(methods2).toEqual(["PUT", "PROPFIND"]);
            expect(uploaded2.etag).toBe("");
            expect(uploaded2.size).toBe(4);
        } finally {
            vi.useRealTimers();
        }
    });

    it("handles cooperative AbortSignal in uploadFileChunked() across MKCOL, chunks, MOVE, cleanup, and post-MOVE fallbackStat", async () => {
        const chunkSettings: WebDavClientConfig = {
            ...DEFAULT_TEST_SETTINGS,
            chunkSizeMB: 1,
            chunkingThresholdMB: 1
        };
        const client: WebDavClient = new WebDavClient(chunkSettings, 5000);
        const twoChunkBytes: ArrayBuffer = new Uint8Array(
            1024 * 1024 + 16
        ).buffer;

        // 1. Pre-aborted signal aborts before MKCOL with zero cleanup
        const preAborted: AbortController = new AbortController();
        preAborted.abort();
        const requestSpy = vi.spyOn(obsidian, "requestUrl");
        await expect(
            client.uploadFileChunked(
                "Large/Video.bin",
                twoChunkBytes,
                1728928291000,
                undefined,
                preAborted.signal
            )
        ).rejects.toThrow(SyncCancelledError);
        expect(requestSpy).not.toHaveBeenCalled();

        // 2. Abort between chunk PUTs invokes cleanupTransferDir (DELETE) without forwarding aborted signal
        const betweenChunksController: AbortController = new AbortController();
        const methodsBetween: string[] = [];
        const progressEvents: Array<[number, number]> = [];
        requestSpy.mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                const method: string = param.method ?? "GET";
                methodsBetween.push(method);
                if (method === "MKCOL") {
                    return createMockResponse(201);
                }
                if (method === "PUT") {
                    return createMockResponse(201);
                }
                if (method === "DELETE") {
                    return createMockResponse(204);
                }
                return createMockResponse(500);
            }
        );
        await expect(
            client.uploadFileChunked(
                "Large/Video.bin",
                twoChunkBytes,
                1728928291000,
                (completed: number, total: number): void => {
                    progressEvents.push([completed, total]);
                    betweenChunksController.abort();
                },
                betweenChunksController.signal
            )
        ).rejects.toThrow(SyncCancelledError);
        expect(methodsBetween).toEqual(["MKCOL", "PUT", "DELETE"]);
        expect(progressEvents).toEqual([[1, 2]]);

        // 3. Abort after final chunk PUT (before MOVE) skips MOVE and runs staging DELETE cleanup
        const preMoveController: AbortController = new AbortController();
        const methodsPreMove: string[] = [];
        let putCount: number = 0;
        requestSpy.mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                const method: string = param.method ?? "GET";
                methodsPreMove.push(method);
                if (method === "MKCOL") {
                    return createMockResponse(201);
                }
                if (method === "PUT") {
                    putCount += 1;
                    if (putCount === 2) {
                        preMoveController.abort();
                    }
                    return createMockResponse(201);
                }
                if (method === "DELETE") {
                    return createMockResponse(204);
                }
                return createMockResponse(500);
            }
        );
        await expect(
            client.uploadFileChunked(
                "Large/Video.bin",
                twoChunkBytes,
                1728928291000,
                undefined,
                preMoveController.signal
            )
        ).rejects.toThrow(SyncCancelledError);
        expect(methodsPreMove).toEqual(["MKCOL", "PUT", "PUT", "DELETE"]);

        // 4. Abort inside MOVE (when MOVE hits retryable 503) skips cleanupTransferDir to avoid breaking server assembly
        vi.useFakeTimers();
        try {
            const inMoveController: AbortController = new AbortController();
            const methodsInMove: string[] = [];
            requestSpy.mockImplementation(
                (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                    const param: RequestUrlParam =
                        typeof req === "string" ? { url: req } : req;
                    const method: string = param.method ?? "GET";
                    methodsInMove.push(method);
                    if (method === "MKCOL" || method === "PUT") {
                        return createMockResponse(201);
                    }
                    if (method === "MOVE") {
                        inMoveController.abort();
                        return createMockResponse(503);
                    }
                    return createMockResponse(204);
                }
            );
            await expect(
                client.uploadFileChunked(
                    "Large/Video.bin",
                    twoChunkBytes,
                    1728928291000,
                    undefined,
                    inMoveController.signal
                )
            ).rejects.toThrow(SyncCancelledError);
            expect(methodsInMove).toEqual(["MKCOL", "PUT", "PUT", "MOVE"]);
        } finally {
            vi.useRealTimers();
        }

        // 5. Abort during MOVE that still succeeds (201 without ETag) skips fallbackStat and preserves committed metadata
        const postMoveController: AbortController = new AbortController();
        const methodsPostMove: string[] = [];
        requestSpy.mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                const method: string = param.method ?? "GET";
                methodsPostMove.push(method);
                if (method === "MKCOL" || method === "PUT") {
                    return createMockResponse(201);
                }
                if (method === "MOVE") {
                    postMoveController.abort();
                    return createMockResponse(201, "", {});
                }
                return createMockResponse(500);
            }
        );
        const assembled: RemoteItem = await client.uploadFileChunked(
            "Large/Video.bin",
            twoChunkBytes,
            1728928291000,
            undefined,
            postMoveController.signal
        );
        expect(methodsPostMove).toEqual(["MKCOL", "PUT", "PUT", "MOVE"]);
        expect(assembled.etag).toBe("");
        expect(assembled.size).toBe(twoChunkBytes.byteLength);
        expect(assembled.path).toBe("Large/Video.bin");
    });

    it("aborts downloadFileChunked() on entry and between range chunks without partial buffers or late onProgress", async () => {
        const chunkSettings: WebDavClientConfig = {
            ...DEFAULT_TEST_SETTINGS,
            chunkSizeMB: 1,
            chunkingThresholdMB: 1
        };
        const client: WebDavClient = new WebDavClient(chunkSettings, 1);
        const totalSize: number = 3 * 1024 * 1024;
        const chunkPayload: ArrayBuffer = new Uint8Array(1024 * 1024).buffer;

        // 1. Pre-aborted signal aborts on entry before sending any GET
        const preAborted: AbortController = new AbortController();
        preAborted.abort();
        const requestSpy = vi.spyOn(obsidian, "requestUrl");
        await expect(
            client.downloadFileChunked(
                "Large/Archive.bin",
                totalSize,
                undefined,
                "etag-1",
                preAborted.signal
            )
        ).rejects.toThrow(SyncCancelledError);
        expect(requestSpy).not.toHaveBeenCalled();

        // 2. Abort mid-download stops queued range chunks and suppresses late onProgress
        const midController: AbortController = new AbortController();
        const totalSixChunks: number = 6 * 1024 * 1024;
        const rangesRequested: string[] = [];
        const progressCalls: Array<[number, number]> = [];
        const pendingResolvers: Array<() => void> = [];
        let resolveAllFourStarted!: () => void;
        const allFourStarted: Promise<void> = new Promise<void>((resolve) => {
            resolveAllFourStarted = resolve;
        });

        requestSpy.mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                const rangeHeader: string = param.headers?.["Range"] ?? "";
                rangesRequested.push(rangeHeader);
                if (rangeHeader === "bytes=0-1048575") {
                    return createMockResponse(
                        206,
                        "",
                        {
                            "Content-Range": `bytes 0-1048575/${totalSixChunks}`,
                            ETag: '"etag-1"'
                        },
                        chunkPayload
                    );
                }
                const rangeBounds: string = rangeHeader.replace("bytes=", "");
                const deferred: Promise<RequestUrlResponse> =
                    new Promise<RequestUrlResponse>((resolve) => {
                        pendingResolvers.push((): void => {
                            resolve({
                                arrayBuffer: chunkPayload,
                                headers: {
                                    "Content-Range": `bytes ${rangeBounds}/${totalSixChunks}`,
                                    ETag: '"etag-1"'
                                },
                                json: {},
                                status: 206,
                                text: ""
                            });
                        });
                        if (pendingResolvers.length === 4) {
                            resolveAllFourStarted();
                        }
                    });
                return Object.assign(deferred, {
                    arrayBuffer: deferred.then((r) => r.arrayBuffer),
                    json: deferred.then((r) => r.json),
                    text: deferred.then((r) => r.text)
                });
            }
        );

        const dlPromise: Promise<ArrayBuffer> = client.downloadFileChunked(
            "Large/Archive.bin",
            totalSixChunks,
            (completed: number, total: number): void => {
                progressCalls.push([completed, total]);
            },
            "etag-1",
            midController.signal
        );
        await allFourStarted;
        // Chunk 0 finished and 4 concurrent workers started chunks 1..4; chunk 5 is queued
        expect(pendingResolvers.length).toBe(4);
        midController.abort();
        for (const release of pendingResolvers) {
            release();
        }
        await expect(dlPromise).rejects.toThrow(SyncCancelledError);
        // Only chunk 0 completed before abort; queued chunk 5 was never requested and late onProgress was suppressed
        expect(progressCalls).toEqual([[1, 6]]);
        expect(rangesRequested.includes("bytes=5242880-6291455")).toBe(false);
    });

    it("aborts walkRemote() between BFS batches and inside concurrent subdirectory PROPFIND waves via RemoteWalkOptions.signal", async () => {
        const rootXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/</d:href>
        <d:propstat>
            <d:prop>
                <d:getetag>"root-etag"</d:getetag>
                <d:resourcetype><d:collection/></d:resourcetype>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/DirA/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/DirB/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        const dirXml = (dir: string, childDir: string): string => `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/${dir}/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/${dir}/${childDir}/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        const client: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 1);

        // 1. Pre-aborted signal aborts before sending root PROPFIND
        const preAborted: AbortController = new AbortController();
        preAborted.abort();
        const requestSpy = vi.spyOn(obsidian, "requestUrl");
        await expect(
            client.walkRemote({ signal: preAborted.signal })
        ).rejects.toThrow(SyncCancelledError);
        expect(requestSpy).not.toHaveBeenCalled();

        // 2. Abort after root PROPFIND stops before descending into DirA/DirB BFS batch
        const batchController: AbortController = new AbortController();
        const batchUrls: string[] = [];
        requestSpy.mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                batchUrls.push(param.url);
                batchController.abort();
                return createMockResponse(207, rootXml);
            }
        );
        await expect(
            client.walkRemote({ signal: batchController.signal })
        ).rejects.toThrow(SyncCancelledError);
        expect(batchUrls).toEqual([
            "https://cloud.example.com/remote.php/dav/files/alice/Vault/SubVault/"
        ]);

        // 3. Abort inside concurrent subdirectory PROPFIND wave prevents descending to nested children
        const waveController: AbortController = new AbortController();
        const waveUrls: string[] = [];
        requestSpy.mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                waveUrls.push(param.url);
                if (param.url.endsWith("/SubVault/")) {
                    return createMockResponse(207, rootXml);
                }
                if (param.url.endsWith("/DirA/")) {
                    waveController.abort();
                    return createMockResponse(207, dirXml("DirA", "SubA"));
                }
                if (param.url.endsWith("/DirB/")) {
                    return createMockResponse(207, dirXml("DirB", "SubB"));
                }
                return createMockResponse(207, dirXml("Sub", "Leaf"));
            }
        );
        await expect(
            client.walkRemote({ signal: waveController.signal })
        ).rejects.toThrow(SyncCancelledError);
        expect(waveUrls.some((u: string) => u.includes("SubA"))).toBe(false);
        expect(waveUrls.some((u: string) => u.includes("SubB"))).toBe(false);

        // 4. Pruned walkRemote() aborts right after root listDirectoryWithSelf without invoking callbacks or descending
        const prunedController: AbortController = new AbortController();
        const canPruneSpy = vi.fn(() => []);
        const fallbackSpy = vi.fn();
        const rootNoEtagXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/DirA/</d:href>
        <d:propstat>
            <d:prop><d:getetag>"dir-a-etag"</d:getetag><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        const prunedUrls: string[] = [];
        requestSpy.mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                prunedUrls.push(param.url);
                prunedController.abort();
                return createMockResponse(207, rootNoEtagXml);
            }
        );
        await expect(
            client.walkRemote({
                canPruneDirectory: canPruneSpy,
                onFullWalkFallback: fallbackSpy,
                signal: prunedController.signal
            })
        ).rejects.toThrow(SyncCancelledError);
        expect(prunedUrls).toEqual([
            "https://cloud.example.com/remote.php/dav/files/alice/Vault/SubVault/"
        ]);
        expect(fallbackSpy).not.toHaveBeenCalled();
        expect(canPruneSpy).not.toHaveBeenCalled();
    });

    it("cleans up staging dir when uploadFileChunked() aborts during MKCOL and preserves post-commit metadata when fallbackStat aborts mid-request", async () => {
        const chunkSettings: WebDavClientConfig = {
            ...DEFAULT_TEST_SETTINGS,
            chunkSizeMB: 1,
            chunkingThresholdMB: 1
        };
        const client: WebDavClient = new WebDavClient(chunkSettings, 5000);
        const twoChunkBytes: ArrayBuffer = new Uint8Array(
            1024 * 1024 + 16
        ).buffer;
        const smallPayload: ArrayBuffer = new Uint8Array([1, 2, 3, 4]).buffer;

        // 1. Abort during MKCOL (returns 201) skips chunk PUTs and deletes the created staging dir
        const mkcolAbortController: AbortController = new AbortController();
        const mkcolMethods: string[] = [];
        const requestSpy = vi.spyOn(obsidian, "requestUrl");
        requestSpy.mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                const method: string = param.method ?? "GET";
                mkcolMethods.push(method);
                if (method === "MKCOL") {
                    mkcolAbortController.abort();
                    return createMockResponse(201);
                }
                if (method === "DELETE") {
                    return createMockResponse(204);
                }
                return createMockResponse(500);
            }
        );
        await expect(
            client.uploadFileChunked(
                "Large/Video.bin",
                twoChunkBytes,
                1728928291000,
                undefined,
                mkcolAbortController.signal
            )
        ).rejects.toThrow(SyncCancelledError);
        expect(mkcolMethods).toEqual(["MKCOL", "DELETE"]);

        // 2. Abort during post-MOVE fallbackStat (while statRemote retries 503) catches SyncCancelledError and returns committed metadata
        vi.useFakeTimers();
        try {
            const statRetryController: AbortController = new AbortController();
            const statRetryMethods: string[] = [];
            let resolvePropfindStarted!: () => void;
            const propfindStarted: Promise<void> = new Promise<void>(
                (resolve) => {
                    resolvePropfindStarted = resolve;
                }
            );
            requestSpy.mockImplementation(
                (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                    const param: RequestUrlParam =
                        typeof req === "string" ? { url: req } : req;
                    const method: string = param.method ?? "GET";
                    statRetryMethods.push(method);
                    if (method === "MKCOL" || method === "PUT" || method === "MOVE") {
                        return createMockResponse(201, "", {});
                    }
                    resolvePropfindStarted();
                    return createMockResponse(503, "", {});
                }
            );
            const uploadPromise: Promise<RemoteItem> = client.uploadFileChunked(
                "Large/Video.bin",
                twoChunkBytes,
                1728928291000,
                undefined,
                statRetryController.signal
            );
            await propfindStarted;
            for (let i: number = 0; i < 6; i += 1) {
                await Promise.resolve();
            }
            statRetryController.abort();
            const assembled: RemoteItem = await uploadPromise;
            expect(statRetryMethods).toEqual([
                "MKCOL",
                "PUT",
                "PUT",
                "MOVE",
                "PROPFIND"
            ]);
            expect(assembled.etag).toBe("");
            expect(assembled.size).toBe(twoChunkBytes.byteLength);
        } finally {
            vi.useRealTimers();
        }

        // 3. Abort during post-PUT fallbackStat that returns non-retryable 500 still throws SyncCancelledError inside statRemote so uploadFile preserves committed metadata
        const statErrController: AbortController = new AbortController();
        const statErrMethods: string[] = [];
        requestSpy.mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                const method: string = param.method ?? "GET";
                statErrMethods.push(method);
                if (method === "PUT") {
                    return createMockResponse(204, "", {});
                }
                statErrController.abort();
                return createMockResponse(500, "", {});
            }
        );
        const uploaded: RemoteItem = await client.uploadFile(
            "Notes/Committed.md",
            smallPayload,
            1728928291000,
            statErrController.signal
        );
        expect(statErrMethods).toEqual(["PUT", "PROPFIND"]);
        expect(uploaded.etag).toBe("");
        expect(uploaded.size).toBe(4);
    });

    it("aborts read-only PROPFIND/GET WebDAV methods cleanly on mid-flight abort and propagates signal across remaining client methods", async () => {
        const singleLevelClient: WebDavClient = new WebDavClient(
            { ...DEFAULT_TEST_SETTINGS, remoteBaseDir: "Vault" },
            1
        );
        const multiLevelClient: WebDavClient = new WebDavClient(
            DEFAULT_TEST_SETTINGS,
            1
        );
        const requestSpy = vi.spyOn(obsidian, "requestUrl");

        // 1. Pre-aborted checkConnection, probeConnection, createDirectory, deleteItem(file), downloadFile, listDirectory, statRemote make zero requests
        const preAborted: AbortController = new AbortController();
        preAborted.abort();
        await expect(
            multiLevelClient.checkConnection(preAborted.signal)
        ).rejects.toThrow(SyncCancelledError);
        await expect(
            multiLevelClient.probeConnection(preAborted.signal)
        ).rejects.toThrow(SyncCancelledError);
        await expect(
            multiLevelClient.createDirectory("Notes", preAborted.signal)
        ).rejects.toThrow(SyncCancelledError);
        await expect(
            multiLevelClient.deleteItem("Notes/A.md", false, preAborted.signal)
        ).rejects.toThrow(SyncCancelledError);
        await expect(
            multiLevelClient.downloadFile("Notes/A.md", preAborted.signal)
        ).rejects.toThrow(SyncCancelledError);
        await expect(
            multiLevelClient.listDirectory("Notes", preAborted.signal)
        ).rejects.toThrow(SyncCancelledError);
        await expect(
            multiLevelClient.statRemote("Notes/A.md", false, preAborted.signal)
        ).rejects.toThrow(SyncCancelledError);
        expect(requestSpy).not.toHaveBeenCalled();

        // 2. deleteItem(dir, true, signal): mid-PROPFIND abort throws SyncCancelledError (not ENOTEMPTY on non-empty 207, not resolved on 404) without sending DELETE
        const nonEmptyDirXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/OldDir/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/OldDir/Child.md</d:href>
        <d:propstat>
            <d:prop><d:getcontentlength>10</d:getcontentlength></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        for (const propfindResp of [
            { status: 207, xml: nonEmptyDirXml },
            { status: 404, xml: "" }
        ]) {
            const delController: AbortController = new AbortController();
            const delMethods: string[] = [];
            requestSpy.mockImplementation(
                (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                    const param: RequestUrlParam =
                        typeof req === "string" ? { url: req } : req;
                    delMethods.push(param.method ?? "GET");
                    delController.abort();
                    return createMockResponse(
                        propfindResp.status,
                        propfindResp.xml
                    );
                }
            );
            await expect(
                multiLevelClient.deleteItem(
                    "OldDir",
                    true,
                    delController.signal
                )
            ).rejects.toThrow(SyncCancelledError);
            expect(delMethods).toEqual(["PROPFIND"]);
        }

        // Committed DELETE 204 still resolves if aborted while conditional DELETE is in flight
        const committedDelController: AbortController = new AbortController();
        requestSpy.mockImplementationOnce((): RequestUrlResponsePromise => {
            committedDelController.abort();
            return createMockResponse(204);
        });
        await expect(
            multiLevelClient.deleteItem(
                "Notes/Deleted.md",
                false,
                committedDelController.signal,
                "etag-deleted"
            )
        ).resolves.toBeUndefined();

        // 3. ensureRemoteBaseDir(signal): mid-PROPFIND abort on single-level base dir throws SyncCancelledError on 207 or 403; multi-level stops between levels
        const singleDirXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        for (const status of [207, 403]) {
            const baseController: AbortController = new AbortController();
            requestSpy.mockImplementationOnce((): RequestUrlResponsePromise => {
                baseController.abort();
                return createMockResponse(
                    status,
                    status === 207 ? singleDirXml : ""
                );
            });
            await expect(
                singleLevelClient.ensureRemoteBaseDir(baseController.signal)
            ).rejects.toThrow(SyncCancelledError);
        }

        const multiController: AbortController = new AbortController();
        const multiUrls: string[] = [];
        requestSpy.mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                multiUrls.push(param.url);
                multiController.abort();
                return createMockResponse(404);
            }
        );
        await expect(
            multiLevelClient.ensureRemoteBaseDir(multiController.signal)
        ).rejects.toThrow(SyncCancelledError);
        expect(multiUrls).toEqual([
            "https://cloud.example.com/remote.php/dav/files/alice/Vault/"
        ]);

        // 4. downloadFileWithMetadata / downloadFile: mid-GET abort throws SyncCancelledError on 200, 500, or oversized body without logging warning
        const warnSpy = vi
            .spyOn(log, "warn")
            .mockImplementation((): void => undefined);
        try {
            for (const status of [200, 500]) {
                const dlController: AbortController = new AbortController();
                requestSpy.mockImplementationOnce(
                    (): RequestUrlResponsePromise => {
                        dlController.abort();
                        return createMockResponse(
                            status,
                            "",
                            {},
                            new Uint8Array([1, 2, 3]).buffer
                        );
                    }
                );
                await expect(
                    multiLevelClient.downloadFileWithMetadata(
                        "Notes/A.md",
                        dlController.signal
                    )
                ).rejects.toThrow(SyncCancelledError);
            }
            expect(warnSpy).not.toHaveBeenCalled();
        } finally {
            warnSpy.mockRestore();
        }

        // 5. listDirectory / statRemote: mid-PROPFIND abort throws SyncCancelledError on 207 and 500
        for (const status of [207, 500]) {
            const listController: AbortController = new AbortController();
            requestSpy.mockImplementationOnce((): RequestUrlResponsePromise => {
                listController.abort();
                return createMockResponse(status, "");
            });
            await expect(
                multiLevelClient.listDirectory("Notes", listController.signal)
            ).rejects.toThrow(SyncCancelledError);

            const statController: AbortController = new AbortController();
            requestSpy.mockImplementationOnce((): RequestUrlResponsePromise => {
                statController.abort();
                return createMockResponse(status, "");
            });
            await expect(
                multiLevelClient.statRemote(
                    "Notes/A.md",
                    false,
                    statController.signal
                )
            ).rejects.toThrow(SyncCancelledError);
        }
    });

    it("executes moveItem with Destination, Overwrite: F, retryOnTimeout: false, and status classification", async () => {
        const requests: RequestUrlParam[] = [];
        const requestSpy = vi.spyOn(obsidian, "requestUrl");
        const client: WebDavClient = new WebDavClient(
            DEFAULT_TEST_SETTINGS,
            0,
            "custom-config"
        );

        expect(client.formatStatusError("MOVE", "Notes/a.md", 412).message).toBe(
            "WebDAV MOVE Notes/a.md failed (412 Precondition Failed)"
        );

        // 200, 201, 204 return true (files without trailing slash, directories with trailing slash)
        for (const status of [200, 201, 204]) {
            requests.length = 0;
            requestSpy.mockImplementationOnce(
                (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                    const param: RequestUrlParam =
                        typeof req === "string" ? { url: req } : req;
                    requests.push(param);
                    return createMockResponse(status);
                }
            );
            const movedFile: boolean = await client.moveItem(
                "Notes/old name.md",
                "Archive/new name.md",
                false
            );
            expect(movedFile, `status ${status} file move`).toBe(true);
            expect(requests).toHaveLength(1);
            expect(requests[0]?.method).toBe("MOVE");
            expect(requests[0]?.url).toBe(
                "https://cloud.example.com/remote.php/dav/files/alice/Vault/SubVault/Notes/old%20name.md"
            );
            expect(requests[0]?.headers?.["Destination"]).toBe(
                "https://cloud.example.com/remote.php/dav/files/alice/Vault/SubVault/Archive/new%20name.md"
            );
            expect(requests[0]?.headers?.["Overwrite"]).toBe("F");
        }

        requests.length = 0;
        requestSpy.mockImplementationOnce(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                requests.push(param);
                return createMockResponse(201);
            }
        );
        expect(await client.moveItem("FolderA", "FolderB", true)).toBe(true);
        expect(requests[0]?.url).toBe(
            "https://cloud.example.com/remote.php/dav/files/alice/Vault/SubVault/FolderA/"
        );
        expect(requests[0]?.headers?.["Destination"]).toBe(
            "https://cloud.example.com/remote.php/dav/files/alice/Vault/SubVault/FolderB/"
        );
        expect(requests[0]?.headers?.["Overwrite"]).toBe("F");

        // Case-only rename is permitted (not treated as identical or self-descendant)
        requestSpy.mockImplementationOnce((): RequestUrlResponsePromise =>
            createMockResponse(201)
        );
        expect(await client.moveItem("Notes/note.md", "Notes/Note.md", false)).toBe(
            true
        );
        requestSpy.mockImplementationOnce((): RequestUrlResponsePromise =>
            createMockResponse(201)
        );
        expect(await client.moveItem("Folder", "folder", true)).toBe(true);

        // 404, 409, 412 return false without throwing
        for (const status of [404, 409, 412]) {
            requestSpy.mockImplementationOnce((): RequestUrlResponsePromise =>
                createMockResponse(status)
            );
            expect(
                await client.moveItem("a.md", "b.md", false),
                `status ${status} returns false`
            ).toBe(false);
        }

        // 504 does not retry because retryOnTimeout is false
        requestSpy.mockClear();
        requestSpy.mockImplementation((): RequestUrlResponsePromise =>
            createMockResponse(504)
        );
        await expect(client.moveItem("a.md", "b.md", false)).rejects.toThrow(
            "WebDAV MOVE a.md failed (504 Gateway Timeout)"
        );
        expect(requestSpy).toHaveBeenCalledTimes(1);

        // Other non-fallback statuses throw formatStatusError (including exhausted retryables)
        const errorCases: Array<{ expected: string; status: number }> = [
            { expected: "401 Unauthorized", status: 401 },
            { expected: "403 Forbidden", status: 403 },
            { expected: "423 Locked", status: 423 },
            { expected: "429 Too Many Requests", status: 429 },
            { expected: "500", status: 500 },
            { expected: "502 Bad Gateway", status: 502 },
            { expected: "503 Service Unavailable", status: 503 },
            { expected: "507 Insufficient Storage", status: 507 }
        ];
        for (const entry of errorCases) {
            requestSpy.mockImplementation((): RequestUrlResponsePromise =>
                createMockResponse(entry.status)
            );
            await expect(
                client.moveItem("a.md", "b.md", false),
                `status ${entry.status} throws`
            ).rejects.toThrow(entry.expected);
        }

        // Sibling directory sharing a string prefix (Folder -> Folder2) is permitted
        requestSpy.mockImplementationOnce((): RequestUrlResponsePromise =>
            createMockResponse(201)
        );
        expect(await client.moveItem("Folder", "Folder2", true)).toBe(true);
    });

    it("rejects unsafe paths, self/descendant moves, and aborted signals in moveItem", async () => {
        const requestSpy = vi.spyOn(obsidian, "requestUrl");
        const client: WebDavClient = new WebDavClient(
            DEFAULT_TEST_SETTINGS,
            0,
            "custom-config"
        );

        const preAborted: AbortController = new AbortController();
        preAborted.abort();
        await expect(
            client.moveItem("a.md", "b.md", false, preAborted.signal)
        ).rejects.toThrow(SyncCancelledError);

        await expect(client.moveItem("../evil.md", "b.md", false)).rejects.toThrow();
        await expect(client.moveItem("a.md", "../evil.md", false)).rejects.toThrow();
        await expect(client.moveItem("", "b.md", false)).rejects.toThrow();
        await expect(client.moveItem("a.md", "/", false)).rejects.toThrow();
        await expect(
            client.moveItem(".obsidian/app.json", "b.md", false)
        ).rejects.toThrow();
        await expect(
            client.moveItem("a.md", "custom-config/plugins/vaultdav/data.json", false)
        ).rejects.toThrow();
        await expect(
            client.moveItem("Notes/a.md", "Notes/a.md", false)
        ).rejects.toThrow();
        await expect(
            client.moveItem("Folder", "Folder/Sub", true)
        ).rejects.toThrow();
        await expect(
            client.moveItem("Folder", "folder/sub/deep", true)
        ).rejects.toThrow();
        expect(requestSpy).not.toHaveBeenCalled();

        // Mid-flight abort throws SyncCancelledError after response
        const midAbort: AbortController = new AbortController();
        requestSpy.mockImplementationOnce((): RequestUrlResponsePromise => {
            midAbort.abort();
            return createMockResponse(201);
        });
        await expect(
            client.moveItem("a.md", "b.md", false, midAbort.signal)
        ).rejects.toThrow(SyncCancelledError);
    });

    it("skips excluded remote directories and files and filters pruned descendants when customIgnoreMatchers is passed to walkRemote()", async () => {
        const propfindUrls: string[] = [];
        const requestSpy = vi
            .spyOn(obsidian, "requestUrl")
            .mockImplementation(
                (request: string | RequestUrlParam): RequestUrlResponsePromise => {
                    const url: string =
                        typeof request === "string" ? request : request.url;
                    propfindUrls.push(url);
                    if (url.endsWith("/Vault/SubVault/")) {
                        return createMockResponse(
                            207,
                            `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/</d:href>
        <d:propstat>
            <d:prop>
                <d:resourcetype><d:collection/></d:resourcetype>
                <d:getetag>"root-etag"</d:getetag>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/Assets/</d:href>
        <d:propstat>
            <d:prop>
                <d:resourcetype><d:collection/></d:resourcetype>
                <d:getetag>"assets-etag"</d:getetag>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/Docs/</d:href>
        <d:propstat>
            <d:prop>
                <d:resourcetype><d:collection/></d:resourcetype>
                <d:getetag>"docs-etag"</d:getetag>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/manual.pdf</d:href>
        <d:propstat>
            <d:prop>
                <d:resourcetype/>
                <d:getcontentlength>4096</d:getcontentlength>
                <d:getetag>"pdf-etag"</d:getetag>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/note.md</d:href>
        <d:propstat>
            <d:prop>
                <d:resourcetype/>
                <d:getcontentlength>120</d:getcontentlength>
                <d:getetag>"note-etag"</d:getetag>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`
                        );
                    }
                    if (url.endsWith("/Vault/SubVault/Docs/")) {
                        return createMockResponse(
                            207,
                            `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/Docs/</d:href>
        <d:propstat>
            <d:prop>
                <d:resourcetype><d:collection/></d:resourcetype>
                <d:getetag>"docs-etag"</d:getetag>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/Docs/keep.md</d:href>
        <d:propstat>
            <d:prop>
                <d:resourcetype/>
                <d:getcontentlength>55</d:getcontentlength>
                <d:getetag>"keep-etag"</d:getetag>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/Docs/skip.pdf</d:href>
        <d:propstat>
            <d:prop>
                <d:resourcetype/>
                <d:getcontentlength>800</d:getcontentlength>
                <d:getetag>"skip-etag"</d:getetag>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`
                        );
                    }
                    throw new Error(`Unexpected PROPFIND URL: ${url}`);
                }
            );

        const client: WebDavClient = new WebDavClient(
            DEFAULT_TEST_SETTINGS,
            0,
            ".obsidian"
        );
        const matchers: ReadonlyArray<CompiledIgnoreRule> =
            util.compileIgnorePatterns(["Assets/**\n*.pdf"]);

        // 1. Full walk skips Assets/ without issuing PROPFIND on Assets/ and skips *.pdf files
        const fullItems: RemoteItem[] = await client.walkRemote({
            customIgnoreMatchers: matchers
        });
        expect(fullItems.map((item: RemoteItem) => item.path).sort()).toEqual([
            "Docs",
            "Docs/keep.md",
            "note.md"
        ]);
        expect(propfindUrls).toHaveLength(2);
        expect(propfindUrls.some((url: string) => url.includes("/Assets/"))).toBe(
            false
        );

        // 2. Pruned walk filters excluded descendants returned by canPruneDirectory inside ingestPrunedDescendants()
        propfindUrls.length = 0;
        const prunedItems: RemoteItem[] = await client.walkRemote({
            canPruneDirectory: (dir: RemoteItem): RemoteItem[] | null => {
                if (dir.path === "Docs") {
                    return [
                        {
                            etag: "keep-etag",
                            href: "",
                            isDirectory: false,
                            mtime: 1000,
                            path: "Docs/keep.md",
                            size: 55
                        },
                        {
                            etag: "cached-pdf-etag",
                            href: "",
                            isDirectory: false,
                            mtime: 1000,
                            path: "Docs/cached.pdf",
                            size: 900
                        }
                    ];
                }
                return null;
            },
            customIgnoreMatchers: matchers
        });
        expect(prunedItems.map((item: RemoteItem) => item.path).sort()).toEqual([
            "Docs",
            "Docs/keep.md",
            "note.md"
        ]);
        expect(propfindUrls).toHaveLength(1);
        expect(requestSpy).toHaveBeenCalledTimes(3);
    });

    it("guards file deleteItem() with If-Match preconditions and pre-flight directory type checks", async () => {
        const client: WebDavClient = new WebDavClient(
            DEFAULT_TEST_SETTINGS,
            0,
            ".obsidian"
        );

        // 1. Direct file delete with valid expectedEtag sends If-Match and propagates 412 without silent success
        const etagCalls: Array<{ headers?: Record<string, string>; method: string }> = [];
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                etagCalls.push({
                    headers: param.headers,
                    method: param.method ?? "GET"
                });
                return createMockResponse(412);
            }
        );

        await expect(
            client.deleteItem("Notes/Doc.md", false, undefined, '"etag-v1"')
        ).rejects.toThrow(/412 Precondition Failed/);
        expect(etagCalls).toHaveLength(1);
        expect(etagCalls[0]?.method).toBe("DELETE");
        expect(etagCalls[0]?.headers?.["If-Match"]).toBe('"etag-v1"');

        // 2. Without expectedEtag (or with wildcard/malformed ETag), pre-flight PROPFIND refuses deleting a remote directory
        const dirStatXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/Projects/archive/</d:href>
        <d:propstat>
            <d:prop>
                <d:getetag>"dir-etag"</d:getetag>
                <d:resourcetype><d:collection/></d:resourcetype>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        const dirCheckMethods: string[] = [];
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                dirCheckMethods.push(param.method ?? "GET");
                return createMockResponse(207, dirStatXml);
            }
        );

        await expect(
            client.deleteItem("Projects/archive", false)
        ).rejects.toThrow(/remote target is a directory/i);
        expect(dirCheckMethods).toEqual(["PROPFIND"]);

        dirCheckMethods.length = 0;
        await expect(
            client.deleteItem("Projects/archive", false, undefined, "*")
        ).rejects.toThrow(/remote target is a directory/i);
        expect(dirCheckMethods).toEqual(["PROPFIND"]);

        // 3. Without expectedEtag on an existing remote file, pre-flight PROPFIND verifies type and attaches fresh If-Match
        const fileStatXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/Notes/File.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getetag>"fresh-etag-42"</d:getetag>
                <d:getcontentlength>10</d:getcontentlength>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        const fileDeleteCalls: Array<{ headers?: Record<string, string>; method: string }> = [];
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                fileDeleteCalls.push({
                    headers: param.headers,
                    method: param.method ?? "GET"
                });
                if (param.method === "PROPFIND") {
                    return createMockResponse(207, fileStatXml);
                }
                return createMockResponse(204);
            }
        );

        await client.deleteItem("Notes/File.md", false);
        expect(fileDeleteCalls.map((c) => c.method)).toEqual([
            "PROPFIND",
            "DELETE"
        ]);
        expect(fileDeleteCalls[1]?.headers?.["If-Match"]).toBe('"fresh-etag-42"');

        // 4. Without expectedEtag on already-missing remote file (404), returns cleanly without DELETE
        const missingMethods: string[] = [];
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                missingMethods.push(param.method ?? "GET");
                return createMockResponse(404);
            }
        );

        await client.deleteItem("Notes/Gone.md", false);
        expect(missingMethods).toEqual(["PROPFIND"]);

        // 5. Mid-PROPFIND abort on deleteItem(file, false, signal) throws SyncCancelledError without DELETE
        const controller: AbortController = new AbortController();
        const abortMethods: string[] = [];
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                abortMethods.push(param.method ?? "GET");
                controller.abort();
                return createMockResponse(207, fileStatXml);
            }
        );
        await expect(
            client.deleteItem("Notes/File.md", false, controller.signal)
        ).rejects.toThrow(SyncCancelledError);
        expect(abortMethods).toEqual(["PROPFIND"]);
    });

    it("aborts walkRemote() fail-closed when a hostile tarpit server exceeds maxItems", async () => {
        const client: WebDavClient = new WebDavClient(
            DEFAULT_TEST_SETTINGS,
            0,
            ".obsidian"
        );
        const basePrefix: string = "/remote.php/dav/files/alice/Vault/SubVault";
        let requestCount: number = 0;

        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                requestCount += 1;
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                const parsed: URL = new URL(param.url);
                const dirHref: string = parsed.pathname.endsWith("/")
                    ? parsed.pathname
                    : `${parsed.pathname}/`;
                const childrenXml: string =
                    requestCount > 200
                        ? ""
                        : `    <d:response>
        <d:href>${dirHref}a/</d:href>
        <d:propstat>
            <d:prop><d:getetag>"etag-a-${requestCount}"</d:getetag><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>${dirHref}b/</d:href>
        <d:propstat>
            <d:prop><d:getetag>"etag-b-${requestCount}"</d:getetag><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>`;
                const xml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>${dirHref}</d:href>
        <d:propstat>
            <d:prop><d:getetag>"etag-${requestCount}"</d:getetag><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
${childrenXml}
</d:multistatus>`;
                return createMockResponse(207, xml);
            }
        );

        await expect(client.walkRemote({ maxItems: 12 })).rejects.toThrow(
            /exceeded maximum limit/i
        );
        expect(requestCount).toBeLessThan(20);

        // Also enforces maxItems when ingesting pruned descendants
        const singleDirXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>${basePrefix}/</d:href>
        <d:propstat>
            <d:prop><d:getetag>"root-etag"</d:getetag><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>${basePrefix}/BigDir/</d:href>
        <d:propstat>
            <d:prop><d:getetag>"big-etag"</d:getetag><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (): RequestUrlResponsePromise => createMockResponse(207, singleDirXml)
        );
        const oversizedCache: RemoteItem[] = [];
        for (let i: number = 0; i < 10; i += 1) {
            oversizedCache.push({
                etag: `e-${i}`,
                href: "",
                isDirectory: false,
                mtime: 1000,
                path: `BigDir/file-${i}.md`,
                size: 5
            });
        }
        await expect(
            client.walkRemote({
                canPruneDirectory: (): RemoteItem[] => oversizedCache,
                maxItems: 5
            })
        ).rejects.toThrow(/exceeded maximum limit/i);
    });

    it("throws on invalid non-empty configDir instead of failing open to empty string", () => {
        for (const badConfigDir of ["/", ".", "..", "../cfg", "cfg:bad", "cfg\0"]) {
            expect(
                () => new WebDavClient(DEFAULT_TEST_SETTINGS, 0, badConfigDir),
                `WebDavClient must reject invalid configDir "${badConfigDir}"`
            ).toThrow(/Invalid Obsidian configDir/);
        }
    });

    it("probes user root and remoteBaseDir via read-only Depth: 0 PROPFIND without MKCOL", async () => {
        const makeCollectionXml = (href: string): string => `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>${href}</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        // 1. Existing multi-level remoteBaseDir returns { baseDirExists: true, ok: true }
        const existingCalls: Array<{
            contentType: string | undefined;
            depth: string | undefined;
            hasAuth: boolean;
            method: string;
            url: string;
        }> = [];
        const requestSpy = vi
            .spyOn(obsidian, "requestUrl")
            .mockImplementation(
                (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                    const param: RequestUrlParam =
                        typeof req === "string" ? { url: req } : req;
                    const method: string = param.method ?? "GET";
                    existingCalls.push({
                        contentType: param.contentType,
                        depth: param.headers?.["Depth"],
                        hasAuth:
                            typeof param.headers?.["Authorization"] === "string" &&
                            param.headers["Authorization"].startsWith("Basic "),
                        method,
                        url: param.url
                    });
                    if (
                        method === "PROPFIND" &&
                        param.url ===
                            "https://cloud.example.com/remote.php/dav/files/alice/"
                    ) {
                        return createMockResponse(
                            207,
                            makeCollectionXml("/remote.php/dav/files/alice/")
                        );
                    }
                    if (
                        method === "PROPFIND" &&
                        param.url ===
                            "https://cloud.example.com/remote.php/dav/files/alice/Vault/SubVault/"
                    ) {
                        return createMockResponse(
                            207,
                            makeCollectionXml(
                                "/remote.php/dav/files/alice/Vault/SubVault/"
                            )
                        );
                    }
                    return createMockResponse(500);
                }
            );

        const client: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 0);
        const existingResult: ConnectionCheckResult =
            await client.probeConnection();
        expect(existingResult).toEqual({ baseDirExists: true, ok: true });
        expect(existingCalls).toEqual([
            {
                contentType: "application/xml; charset=utf-8",
                depth: "0",
                hasAuth: true,
                method: "PROPFIND",
                url: "https://cloud.example.com/remote.php/dav/files/alice/"
            },
            {
                contentType: "application/xml; charset=utf-8",
                depth: "0",
                hasAuth: true,
                method: "PROPFIND",
                url: "https://cloud.example.com/remote.php/dav/files/alice/Vault/SubVault/"
            }
        ]);

        // 2. Subpath Nextcloud URL with encoded folder segments and HTTP 200 responses
        const subpathCalls: Array<{ method: string; url: string }> = [];
        requestSpy.mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                const method: string = param.method ?? "GET";
                subpathCalls.push({ method, url: param.url });
                if (
                    param.url ===
                    "https://cloud.example.com/nextcloud/remote.php/dav/files/alice/"
                ) {
                    return createMockResponse(
                        200,
                        makeCollectionXml(
                            "/nextcloud/remote.php/dav/files/alice/"
                        )
                    );
                }
                if (
                    param.url ===
                    "https://cloud.example.com/nextcloud/remote.php/dav/files/alice/My%20Vault/Sub%20Dir/"
                ) {
                    return createMockResponse(
                        200,
                        makeCollectionXml(
                            "/nextcloud/remote.php/dav/files/alice/My%20Vault/Sub%20Dir/"
                        )
                    );
                }
                return createMockResponse(500);
            }
        );
        const subpathClient: WebDavClient = new WebDavClient(
            {
                ...DEFAULT_TEST_SETTINGS,
                remoteBaseDir: "My Vault/Sub Dir",
                url: "https://cloud.example.com/nextcloud"
            },
            0
        );
        expect(await subpathClient.probeConnection()).toEqual({
            baseDirExists: true,
            ok: true
        });
        expect(subpathCalls).toEqual([
            {
                method: "PROPFIND",
                url: "https://cloud.example.com/nextcloud/remote.php/dav/files/alice/"
            },
            {
                method: "PROPFIND",
                url: "https://cloud.example.com/nextcloud/remote.php/dav/files/alice/My%20Vault/Sub%20Dir/"
            }
        ]);

        // 3. Missing remoteBaseDir (404 on Step 2) returns { baseDirExists: false, ok: true } with zero MKCOL requests
        const missingCalls: Array<{ method: string; url: string }> = [];
        requestSpy.mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                const method: string = param.method ?? "GET";
                missingCalls.push({ method, url: param.url });
                if (
                    param.url ===
                    "https://cloud.example.com/remote.php/dav/files/alice/"
                ) {
                    return createMockResponse(
                        207,
                        makeCollectionXml("/remote.php/dav/files/alice/")
                    );
                }
                if (
                    param.url ===
                    "https://cloud.example.com/remote.php/dav/files/alice/Vault/SubVault/"
                ) {
                    return createMockResponse(404);
                }
                return createMockResponse(500);
            }
        );
        const missingResult: ConnectionCheckResult =
            await client.probeConnection();
        expect(missingResult).toEqual({ baseDirExists: false, ok: true });
        expect(missingCalls).toEqual([
            {
                method: "PROPFIND",
                url: "https://cloud.example.com/remote.php/dav/files/alice/"
            },
            {
                method: "PROPFIND",
                url: "https://cloud.example.com/remote.php/dav/files/alice/Vault/SubVault/"
            }
        ]);
        expect(
            missingCalls.some((call) => call.method === "MKCOL")
        ).toBe(false);
    });

    it("handles HTTP errors, invalid XML/HTML, missing self, and non-directory targets in probeConnection()", async () => {
        const makeCollectionXml = (href: string): string => `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>${href}</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        const makeFileXml = (href: string): string => `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>${href}</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        const emptyMultistatusXml: string =
            '<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"/>';

        const client: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 0);
        const requestSpy = vi.spyOn(obsidian, "requestUrl");

        // 1. User root non-207/200 throws formatStatusError("PROPFIND", "/", status) without issuing Step 2
        const rootErrorCases: ReadonlyArray<{ expected: string; status: number }> = [
            { expected: "WebDAV PROPFIND / failed (401 Unauthorized)", status: 401 },
            { expected: "WebDAV PROPFIND / failed (403 Forbidden)", status: 403 },
            { expected: "WebDAV PROPFIND / failed (404 Not Found)", status: 404 },
            { expected: "WebDAV PROPFIND / failed (HTTP 500)", status: 500 },
            {
                expected: "WebDAV PROPFIND / failed (503 Service Unavailable)",
                status: 503
            }
        ];
        for (const errorCase of rootErrorCases) {
            const urls: string[] = [];
            requestSpy.mockImplementation(
                (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                    const param: RequestUrlParam =
                        typeof req === "string" ? { url: req } : req;
                    urls.push(param.url);
                    return createMockResponse(errorCase.status);
                }
            );
            await expect(
                client.probeConnection(),
                `root status ${errorCase.status}`
            ).rejects.toThrow(errorCase.expected);
            expect(
                urls.length,
                `root status ${errorCase.status} request count`
            ).toBe(errorCase.status === 503 ? 4 : 1);
            expect(
                urls.every(
                    (url: string) =>
                        url ===
                        "https://cloud.example.com/remote.php/dav/files/alice/"
                ),
                `root status ${errorCase.status} must not send Step 2`
            ).toBe(true);
        }

        // 2. remoteBaseDir non-207/200/404 throws formatStatusError("PROPFIND", normalizedBaseDir, status)
        const baseErrorCases: ReadonlyArray<{ expected: string; status: number }> = [
            {
                expected: "WebDAV PROPFIND Vault/SubVault failed (401 Unauthorized)",
                status: 401
            },
            {
                expected: "WebDAV PROPFIND Vault/SubVault failed (403 Forbidden)",
                status: 403
            },
            {
                expected: "WebDAV PROPFIND Vault/SubVault failed (HTTP 500)",
                status: 500
            },
            {
                expected:
                    "WebDAV PROPFIND Vault/SubVault failed (503 Service Unavailable)",
                status: 503
            }
        ];
        for (const errorCase of baseErrorCases) {
            requestSpy.mockImplementation(
                (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                    const param: RequestUrlParam =
                        typeof req === "string" ? { url: req } : req;
                    if (
                        param.url ===
                        "https://cloud.example.com/remote.php/dav/files/alice/"
                    ) {
                        return createMockResponse(
                            207,
                            makeCollectionXml("/remote.php/dav/files/alice/")
                        );
                    }
                    return createMockResponse(errorCase.status);
                }
            );
            await expect(
                client.probeConnection(),
                `baseDir status ${errorCase.status}`
            ).rejects.toThrow(errorCase.expected);
        }

        // 3. Non-WebDAV HTML 200 OK, empty body, malformed XML, or DTD at user root throws and stops before Step 2
        const invalidBodies: ReadonlyArray<{ label: string; body: string }> = [
            {
                body: "<!DOCTYPE html><html><body>Nextcloud Login</body></html>",
                label: "HTML DOCTYPE login page"
            },
            { body: "<html><body>Portal</body></html>", label: "HTML body" },
            { body: "   ", label: "empty body" },
            {
                body: '<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response>',
                label: "malformed XML"
            },
            {
                body: '<?xml version="1.0"?><!DOCTYPE foo><d:multistatus xmlns:d="DAV:"/>',
                label: "DTD payload"
            }
        ];
        for (const invalid of invalidBodies) {
            const urls: string[] = [];
            requestSpy.mockImplementation(
                (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                    const param: RequestUrlParam =
                        typeof req === "string" ? { url: req } : req;
                    urls.push(param.url);
                    if (
                        param.url ===
                        "https://cloud.example.com/remote.php/dav/files/alice/"
                    ) {
                        return createMockResponse(200, invalid.body);
                    }
                    return createMockResponse(404);
                }
            );
            await expect(
                client.probeConnection(),
                `root ${invalid.label} must reject`
            ).rejects.toThrow(/Invalid WebDAV XML response:/);
            expect(urls).toEqual([
                "https://cloud.example.com/remote.php/dav/files/alice/"
            ]);
        }

        // 4. Invalid XML/HTML/empty/DTD at remoteBaseDir also rejects
        for (const invalid of invalidBodies) {
            requestSpy.mockImplementation(
                (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                    const param: RequestUrlParam =
                        typeof req === "string" ? { url: req } : req;
                    if (
                        param.url ===
                        "https://cloud.example.com/remote.php/dav/files/alice/"
                    ) {
                        return createMockResponse(
                            207,
                            makeCollectionXml("/remote.php/dav/files/alice/")
                        );
                    }
                    return createMockResponse(200, invalid.body);
                }
            );
            await expect(
                client.probeConnection(),
                `baseDir ${invalid.label} must reject`
            ).rejects.toThrow(/Invalid WebDAV XML response:/);
        }

        // 5. User root XML without matching self collection returns ok: false with reason and stops before Step 2
        const unverifiedRootPayloads: ReadonlyArray<{
            label: string;
            xml: string;
        }> = [
            { label: "empty multistatus", xml: emptyMultistatusXml },
            {
                label: "child-only href without self root",
                xml: makeCollectionXml(
                    "/remote.php/dav/files/alice/Vault/SubVault/"
                )
            },
            {
                label: "mismatched user href",
                xml: makeCollectionXml("/remote.php/dav/files/bob/")
            },
            {
                label: "non-collection root",
                xml: makeFileXml("/remote.php/dav/files/alice/")
            }
        ];
        for (const payload of unverifiedRootPayloads) {
            const urls: string[] = [];
            requestSpy.mockImplementation(
                (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                    const param: RequestUrlParam =
                        typeof req === "string" ? { url: req } : req;
                    urls.push(param.url);
                    return createMockResponse(207, payload.xml);
                }
            );
            expect(
                await client.probeConnection(),
                `unverified root (${payload.label})`
            ).toEqual({
                baseDirExists: false,
                ok: false,
                reason: "Nextcloud user files root could not be verified."
            });
            expect(urls).toEqual([
                "https://cloud.example.com/remote.php/dav/files/alice/"
            ]);
        }

        // 6. remoteBaseDir XML without matching entry returns ok: false with reason
        const unverifiedBasePayloads: ReadonlyArray<{
            label: string;
            xml: string;
        }> = [
            { label: "empty multistatus", xml: emptyMultistatusXml },
            {
                label: "mismatched href",
                xml: makeCollectionXml("/remote.php/dav/files/alice/OtherDir/")
            },
            {
                label: "404 propstat only",
                xml: `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 404 Not Found</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`
            }
        ];
        for (const payload of unverifiedBasePayloads) {
            requestSpy.mockImplementation(
                (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                    const param: RequestUrlParam =
                        typeof req === "string" ? { url: req } : req;
                    if (
                        param.url ===
                        "https://cloud.example.com/remote.php/dav/files/alice/"
                    ) {
                        return createMockResponse(
                            207,
                            makeCollectionXml("/remote.php/dav/files/alice/")
                        );
                    }
                    return createMockResponse(207, payload.xml);
                }
            );
            expect(
                await client.probeConnection(),
                `unverified baseDir (${payload.label})`
            ).toEqual({
                baseDirExists: false,
                ok: false,
                reason: "remote folder could not be verified."
            });
        }

        // 7. remoteBaseDir resolving to a file throws exact non-directory error matching ensureRemoteBaseDir()
        requestSpy.mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                if (
                    param.url ===
                    "https://cloud.example.com/remote.php/dav/files/alice/"
                ) {
                    return createMockResponse(
                        207,
                        makeCollectionXml("/remote.php/dav/files/alice/")
                    );
                }
                return createMockResponse(
                    207,
                    makeFileXml("/remote.php/dav/files/alice/Vault/SubVault")
                );
            }
        );
        await expect(client.probeConnection()).rejects.toThrow(
            "WebDAV PROPFIND Vault/SubVault failed (remote path is not a directory)"
        );
    });

    it("rejects invalid remoteBaseDir, propagates AbortSignal, and delegates checkConnection() to probeConnection()", async () => {
        const makeCollectionXml = (href: string): string => `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>${href}</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        const requestSpy = vi.spyOn(obsidian, "requestUrl");

        // 1. Invalid empty, traversal, or excluded remoteBaseDir rejects with zero requests
        for (const badBaseDir of ["", "   ", ".", "..", "Vault/../Other"]) {
            const badClient: WebDavClient = new WebDavClient(
                { ...DEFAULT_TEST_SETTINGS, remoteBaseDir: badBaseDir },
                0
            );
            await expect(
                badClient.probeConnection(),
                `invalid remoteBaseDir "${badBaseDir}"`
            ).rejects.toThrow("WebDAV remoteBaseDir must not be empty");
        }
        for (const excludedBaseDir of [".git", "custom-cfg/Sub"]) {
            const excludedClient: WebDavClient = new WebDavClient(
                { ...DEFAULT_TEST_SETTINGS, remoteBaseDir: excludedBaseDir },
                0,
                "custom-cfg"
            );
            await expect(
                excludedClient.probeConnection(),
                `excluded remoteBaseDir "${excludedBaseDir}"`
            ).rejects.toThrow(/WebDAV remoteBaseDir refused on excluded path:/);
        }
        expect(requestSpy).not.toHaveBeenCalled();

        const client: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 0);

        // 2. Mid-flight abort during Step 1 PROPFIND stops before Step 2 and throws SyncCancelledError
        for (const status of [207, 401, 404]) {
            const step1Controller: AbortController = new AbortController();
            const step1Urls: string[] = [];
            requestSpy.mockImplementation(
                (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                    const param: RequestUrlParam =
                        typeof req === "string" ? { url: req } : req;
                    step1Urls.push(param.url);
                    step1Controller.abort();
                    return createMockResponse(
                        status,
                        status === 207
                            ? makeCollectionXml("/remote.php/dav/files/alice/")
                            : ""
                    );
                }
            );
            await expect(
                client.probeConnection(step1Controller.signal),
                `Step 1 mid-flight abort on status ${status}`
            ).rejects.toThrow(SyncCancelledError);
            expect(step1Urls).toEqual([
                "https://cloud.example.com/remote.php/dav/files/alice/"
            ]);
        }

        // 3. Mid-flight abort during Step 2 PROPFIND throws SyncCancelledError
        for (const status of [207, 404, 500]) {
            const step2Controller: AbortController = new AbortController();
            const step2Urls: string[] = [];
            requestSpy.mockImplementation(
                (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                    const param: RequestUrlParam =
                        typeof req === "string" ? { url: req } : req;
                    step2Urls.push(param.url);
                    if (
                        param.url ===
                        "https://cloud.example.com/remote.php/dav/files/alice/"
                    ) {
                        return createMockResponse(
                            207,
                            makeCollectionXml("/remote.php/dav/files/alice/")
                        );
                    }
                    step2Controller.abort();
                    return createMockResponse(
                        status,
                        status === 207
                            ? makeCollectionXml(
                                  "/remote.php/dav/files/alice/Vault/SubVault/"
                              )
                            : ""
                    );
                }
            );
            await expect(
                client.probeConnection(step2Controller.signal),
                `Step 2 mid-flight abort on status ${status}`
            ).rejects.toThrow(SyncCancelledError);
            expect(
                step2Urls,
                `Step 2 mid-flight abort on status ${status} must reach Step 2`
            ).toEqual([
                "https://cloud.example.com/remote.php/dav/files/alice/",
                "https://cloud.example.com/remote.php/dav/files/alice/Vault/SubVault/"
            ]);
        }

        // 4. checkConnection(signal) delegates to (await probeConnection(signal)).ok without MKCOL
        const checkMethods: string[] = [];
        requestSpy.mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                checkMethods.push(param.method ?? "GET");
                if (
                    param.url ===
                    "https://cloud.example.com/remote.php/dav/files/alice/"
                ) {
                    return createMockResponse(
                        207,
                        makeCollectionXml("/remote.php/dav/files/alice/")
                    );
                }
                return createMockResponse(404);
            }
        );
        expect(await client.checkConnection()).toBe(true);
        expect(checkMethods).toEqual(["PROPFIND", "PROPFIND"]);

        requestSpy.mockImplementation(
            (): RequestUrlResponsePromise =>
                createMockResponse(
                    207,
                    '<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"/>'
                )
        );
        expect(await client.checkConnection()).toBe(false);

        const checkAbortController: AbortController = new AbortController();
        requestSpy.mockImplementationOnce((): RequestUrlResponsePromise => {
            checkAbortController.abort();
            return createMockResponse(
                207,
                makeCollectionXml("/remote.php/dav/files/alice/")
            );
        });
        await expect(
            client.checkConnection(checkAbortController.signal)
        ).rejects.toThrow(SyncCancelledError);
    });

    it("emits bounded skipped-path warnings in walkRemote() for invalid remote paths and depth limits across regular and pruned walks while staying silent for excluded paths", async () => {
        const makeResp = (href: string, isDir: boolean, etag: string = "e1"): string =>
            `<d:response>
                <d:href>${href}</d:href>
                <d:propstat>
                    <d:prop>
                        <d:getetag>"${etag}"</d:getetag>
                        <d:getcontentlength>${isDir ? "0" : "5"}</d:getcontentlength>
                        <d:resourcetype>${isDir ? "<d:collection/>" : ""}</d:resourcetype>
                    </d:prop>
                    <d:status>HTTP/1.1 200 OK</d:status>
                </d:propstat>
            </d:response>`;
        const wrapXml = (responses: string[]): string =>
            `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${responses.join("")}</d:multistatus>`;

        const basePrefix: string = "/remote.php/dav/files/alice/Vault/SubVault";
        const customMatchers: ReadonlyArray<CompiledIgnoreRule> =
            util.compileIgnorePatterns(["*.tmp"]);
        const warnSpy = vi.spyOn(log, "warn").mockImplementation(() => undefined);

        try {
            // 1. Multi-directory walk emits deterministic sanitized warnings and stays silent for excluded/out-of-scope entries
            const requestSpy = vi
                .spyOn(obsidian, "requestUrl")
                .mockImplementation(
                    (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                        const param: RequestUrlParam =
                            typeof req === "string" ? { url: req } : req;
                        if (param.url.endsWith("/SubVault/")) {
                            return createMockResponse(
                                207,
                                wrapXml([
                                    makeResp(`${basePrefix}/`, true, "root-etag"),
                                    makeResp(`${basePrefix}/ok.md`, false, "e-ok"),
                                    makeResp(`${basePrefix}/A/`, true, "e-a"),
                                    makeResp(`${basePrefix}/B/`, true, "e-b"),
                                    makeResp(`${basePrefix}/custom-cfg/`, true, "e-cfg"),
                                    makeResp(`${basePrefix}/root%3Abad.md`, false),
                                    makeResp(`${basePrefix}/Bad%3ADir/`, true),
                                    makeResp(`${basePrefix}/.hidden%3Afile`, false),
                                    makeResp(`${basePrefix}/ignored%3A1.tmp`, false),
                                    makeResp(
                                        "/remote.php/dav/files/bob/Vault/SubVault/other%3Auser.md",
                                        false
                                    )
                                ])
                            );
                        }
                        if (param.url.endsWith("/SubVault/A/")) {
                            return createMockResponse(
                                207,
                                wrapXml([
                                    makeResp(`${basePrefix}/A/`, true, "e-a"),
                                    makeResp(`${basePrefix}/A/a%3A1.md`, false),
                                    makeResp(`${basePrefix}/A/ctrl%07.md`, false)
                                ])
                            );
                        }
                        if (param.url.endsWith("/SubVault/B/")) {
                            return createMockResponse(
                                207,
                                wrapXml([
                                    makeResp(`${basePrefix}/B/`, true, "e-b"),
                                    makeResp(`${basePrefix}/B/b%3A1.md`, false)
                                ])
                            );
                        }
                        return createMockResponse(404);
                    }
                );

            const client: WebDavClient = new WebDavClient(
                DEFAULT_TEST_SETTINGS,
                0,
                "custom-cfg"
            );
            const warnings: SyncLogEvent[] = [];
            const items: RemoteItem[] = await client.walkRemote({
                customIgnoreMatchers: customMatchers,
                warnings
            });
            expect(items.map((item: RemoteItem) => item.path)).toEqual([
                "ok.md",
                "A",
                "B"
            ]);
            expect(warnings).toEqual([
                {
                    isDirectory: false,
                    kind: "warning",
                    message: "Skipping invalid remote file path: root:bad.md"
                },
                {
                    isDirectory: true,
                    kind: "warning",
                    message: "Skipping invalid remote folder path: Bad:Dir"
                },
                {
                    isDirectory: false,
                    kind: "warning",
                    message: "Skipping invalid remote file path: A/a:1.md"
                },
                {
                    isDirectory: false,
                    kind: "warning",
                    message: "Skipping invalid remote file path: A/ctrl\\u0007.md"
                },
                {
                    isDirectory: false,
                    kind: "warning",
                    message: "Skipping invalid remote file path: B/b:1.md"
                }
            ]);
            expect(warnSpy).toHaveBeenCalledTimes(5);

            // 2. Global walk warning cap & per-dir omission merging: 105 invalid files in A (slow) + 5 in B (fast) -> deterministic A-first 100 individual + 1 summary warning for 10 omitted
            warnSpy.mockClear();
            let releaseDirA: (() => void) | null = null;
            const dirAGate: Promise<void> = new Promise<void>((resolve) => {
                releaseDirA = resolve;
            });
            requestSpy.mockImplementation(
                (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                    const param: RequestUrlParam =
                        typeof req === "string" ? { url: req } : req;
                    if (param.url.endsWith("/SubVault/")) {
                        return createMockResponse(
                            207,
                            wrapXml([
                                makeResp(`${basePrefix}/`, true, "root-etag"),
                                makeResp(`${basePrefix}/A/`, true, "e-a"),
                                makeResp(`${basePrefix}/B/`, true, "e-b")
                            ])
                        );
                    }
                    if (param.url.endsWith("/SubVault/A/")) {
                        const responses: string[] = [
                            makeResp(`${basePrefix}/A/`, true, "e-a")
                        ];
                        for (
                            let i: number = 0;
                            i < util.MAX_SKIPPED_PATH_WARNINGS + 5;
                            i += 1
                        ) {
                            responses.push(
                                makeResp(`${basePrefix}/A/a%3A${i}.md`, false)
                            );
                        }
                        const body: string = wrapXml(responses);
                        return dirAGate.then(
                            () => createMockResponse(207, body)
                        ) as unknown as RequestUrlResponsePromise;
                    }
                    if (param.url.endsWith("/SubVault/B/")) {
                        const responses: string[] = [
                            makeResp(`${basePrefix}/B/`, true, "e-b")
                        ];
                        for (let i: number = 0; i < 5; i += 1) {
                            responses.push(
                                makeResp(`${basePrefix}/B/b%3A${i}.md`, false)
                            );
                        }
                        releaseDirA?.();
                        return createMockResponse(207, wrapXml(responses));
                    }
                    return createMockResponse(404);
                }
            );
            const cappedWarnings: SyncLogEvent[] = [];
            await client.walkRemote({ warnings: cappedWarnings });
            expect(cappedWarnings).toHaveLength(
                util.MAX_SKIPPED_PATH_WARNINGS + 1
            );
            expect(cappedWarnings[0]).toEqual({
                isDirectory: false,
                kind: "warning",
                message: "Skipping invalid remote file path: A/a:0.md"
            });
            expect(cappedWarnings[util.MAX_SKIPPED_PATH_WARNINGS - 1]).toEqual({
                isDirectory: false,
                kind: "warning",
                message: `Skipping invalid remote file path: A/a:${util.MAX_SKIPPED_PATH_WARNINGS - 1}.md`
            });
            expect(cappedWarnings[util.MAX_SKIPPED_PATH_WARNINGS]).toEqual({
                kind: "warning",
                message:
                    "Skipped 10 additional remote path(s) due to invalid path names or depth limits."
            });
            expect(warnSpy).toHaveBeenCalledTimes(
                util.MAX_SKIPPED_PATH_WARNINGS + 1
            );

            // 3. Depth limit warnings: stops descending at MAX_WALK_DEPTH without extra PROPFIND
            warnSpy.mockClear();
            let propfindCalls: number = 0;
            requestSpy.mockImplementation(
                (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                    propfindCalls += 1;
                    const param: RequestUrlParam =
                        typeof req === "string" ? { url: req } : req;
                    const urlObj: URL = new URL(param.url);
                    const pathname: string = urlObj.pathname.endsWith("/")
                        ? urlObj.pathname
                        : `${urlObj.pathname}/`;
                    return createMockResponse(
                        207,
                        wrapXml([
                            makeResp(pathname, true, `etag-${propfindCalls}`),
                            makeResp(
                                `${pathname}d/`,
                                true,
                                `etag-child-${propfindCalls}`
                            )
                        ])
                    );
                }
            );
            const depthWarnings: SyncLogEvent[] = [];
            const deepItems: RemoteItem[] = await client.walkRemote({
                warnings: depthWarnings
            });
            const depth64Path: string = new Array<string>(util.MAX_WALK_DEPTH)
                .fill("d")
                .join("/");
            expect(deepItems).toHaveLength(util.MAX_WALK_DEPTH);
            expect(propfindCalls).toBe(util.MAX_WALK_DEPTH);
            expect(depthWarnings).toEqual([
                {
                    isDirectory: true,
                    kind: "warning",
                    message: `Skipping descendants of remote folder at maximum depth (${util.MAX_WALK_DEPTH}): ${depth64Path}`
                }
            ]);

            // 4. Pruned walk forwards root invalid-path warnings and emits depth warnings for pruned descendants
            warnSpy.mockClear();
            requestSpy.mockImplementationOnce((): RequestUrlResponsePromise =>
                createMockResponse(
                    207,
                    wrapXml([
                        makeResp(`${basePrefix}/`, true, "root-etag"),
                        makeResp(`${basePrefix}/d/`, true, "etag-d"),
                        makeResp(`${basePrefix}/root%3Apruned.md`, false)
                    ])
                )
            );
            const depth65File: string = `${depth64Path}/too-deep.md`;
            const prunedWarnings: SyncLogEvent[] = [];
            const prunedItems: RemoteItem[] = await client.walkRemote({
                canPruneDirectory: (dir: RemoteItem): RemoteItem[] | null =>
                    dir.path === "d"
                        ? [
                              {
                                  etag: "e64",
                                  href: "",
                                  isDirectory: true,
                                  mtime: 1000,
                                  path: depth64Path,
                                  size: 0
                              },
                              {
                                  etag: "e65",
                                  href: "",
                                  isDirectory: false,
                                  mtime: 1000,
                                  path: depth65File,
                                  size: 12
                              }
                          ]
                        : null,
                warnings: prunedWarnings
            });
            expect(prunedItems.map((item: RemoteItem) => item.path)).toEqual([
                "d",
                depth64Path
            ]);
            expect(prunedWarnings).toEqual([
                {
                    isDirectory: false,
                    kind: "warning",
                    message: "Skipping invalid remote file path: root:pruned.md"
                },
                {
                    isDirectory: true,
                    kind: "warning",
                    message: `Skipping descendants of remote folder at maximum depth (${util.MAX_WALK_DEPTH}): ${depth64Path}`
                },
                {
                    isDirectory: false,
                    kind: "warning",
                    message: `Skipping remote file exceeding maximum depth (${util.MAX_WALK_DEPTH}): ${depth65File}`
                }
            ]);
        } finally {
            warnSpy.mockRestore();
        }
    });

    it("hardens MOVE non-idempotency, async abort racing, buildResourceUrl traversal, 200-OK chunk fallback, weak If-Match, MKCOL 405 file check, and urlOverride origin", async () => {
        const client: WebDavClient = new WebDavClient(
            {
                ...DEFAULT_TEST_SETTINGS,
                chunkSizeMB: 4 / (1024 * 1024)
            },
            1
        );

        // 1. buildResourceUrl rejects traversal paths instead of collapsing to baseUrl
        expect(() => client.buildResourceUrl("../escape", false)).toThrow(
            /invalid/i
        );
        expect(() => client.buildResourceUrl("..", true)).toThrow(/invalid/i);

        // 2. requestWithRetry rejects cross-origin urlOverride and prevents caller Authorization override
        const requestSpy = vi.spyOn(obsidian, "requestUrl");
        await expect(
            client.requestWithRetry(
                { method: "GET", path: "a.md" },
                false,
                "https://evil.example.com/remote.php/dav/files/alice/Vault/a.md"
            )
        ).rejects.toThrow(/origin/i);
        expect(requestSpy).not.toHaveBeenCalled();

        let capturedHeaders: Record<string, string> | undefined = undefined;
        requestSpy.mockImplementationOnce(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                capturedHeaders = param.headers;
                return createMockResponse(200);
            }
        );
        await client.requestWithRetry(
            {
                headers: {
                    authorization: "Basic ZmFrZQ==",
                    "X-Custom": "ok"
                },
                method: "GET",
                path: "a.md"
            },
            false
        );
        expect(capturedHeaders?.["authorization"]).toBeUndefined();
        expect(capturedHeaders?.["Authorization"]).toBe(
            util.encodeBasicAuth(
                DEFAULT_TEST_SETTINGS.username,
                DEFAULT_TEST_SETTINGS.appPassword
            )
        );
        expect(capturedHeaders?.["X-Custom"]).toBe("ok");

        // 3. MOVE does not retry transport errors and skips DELETE cleanup; PUT failure cleanup uses single attempt (maxRetries: 0)
        let moveAttempts: number = 0;
        let cleanupDeletes: number = 0;
        requestSpy.mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                if (param.method === "MKCOL") {
                    return createMockResponse(201);
                }
                if (param.method === "PUT") {
                    return createMockResponse(201);
                }
                if (param.method === "MOVE") {
                    moveAttempts += 1;
                    return Promise.reject(
                        new Error("net::ERR_TIMED_OUT")
                    ) as unknown as RequestUrlResponsePromise;
                }
                if (param.method === "DELETE") {
                    cleanupDeletes += 1;
                    return createMockResponse(204);
                }
                return createMockResponse(500);
            }
        );
        await expect(
            client.uploadFileChunked(
                "Notes/Big.bin",
                new Uint8Array(6).buffer,
                1000
            )
        ).rejects.toThrow(/ERR_TIMED_OUT/);
        expect(moveAttempts).toBe(1);
        expect(cleanupDeletes).toBe(0);

        cleanupDeletes = 0;
        const warnSpy = vi
            .spyOn(log, "warn")
            .mockImplementation((): void => undefined);
        try {
            requestSpy.mockImplementation(
                (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                    const param: RequestUrlParam =
                        typeof req === "string" ? { url: req } : req;
                    if (param.method === "MKCOL") {
                        return createMockResponse(201);
                    }
                    if (param.method === "PUT") {
                        return createMockResponse(500);
                    }
                    if (param.method === "DELETE") {
                        cleanupDeletes += 1;
                        return createMockResponse(503);
                    }
                    return createMockResponse(500);
                }
            );
            await expect(
                client.uploadFileChunked(
                    "Notes/CleanupOnce.bin",
                    new Uint8Array(6).buffer,
                    1000
                )
            ).rejects.toThrow(/500/);
            expect(cleanupDeletes).toBe(1);
        } finally {
            warnSpy.mockRestore();
        }

        // 4. Stalled GET aborts immediately when signal fires asynchronously
        const stalledController: AbortController = new AbortController();
        requestSpy.mockImplementationOnce(
            (): RequestUrlResponsePromise =>
                new Promise<never>(
                    () => undefined
                ) as unknown as RequestUrlResponsePromise
        );
        const stalledStart: number = performance.now();
        const stalledPromise: Promise<ArrayBuffer> = client.downloadFile(
            "Notes/Stalled.md",
            stalledController.signal
        );
        setTimeout(() => stalledController.abort(), 10);
        await expect(stalledPromise).rejects.toThrow(SyncCancelledError);
        expect(performance.now() - stalledStart).toBeLessThan(500);

        // 5. Weak ETag is not sent as strong If-Match in deleteItem() and skips redundant PROPFIND when provided
        let sawDeleteIfMatch: string | undefined = undefined;
        let statCalledForWeak: boolean = false;
        requestSpy.mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                if (param.method === "PROPFIND") {
                    statCalledForWeak = true;
                    return createMockResponse(
                        207,
                        `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/remote.php/dav/files/alice/Vault/SubVault/Weak.md</d:href><d:propstat><d:prop><d:getetag>W/"weak-etag"</d:getetag><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`
                    );
                }
                if (param.method === "DELETE") {
                    sawDeleteIfMatch = param.headers?.["If-Match"];
                    return createMockResponse(204);
                }
                return createMockResponse(500);
            }
        );
        await client.deleteItem("Weak.md", false, undefined, 'W/"weak-etag"');
        expect(statCalledForWeak).toBe(false);
        expect(sawDeleteIfMatch).toBeUndefined();

        await client.deleteItem("Weak.md", false, undefined, "weak-etag", true);
        expect(statCalledForWeak).toBe(false);
        expect(sawDeleteIfMatch).toBeUndefined();

        await client.deleteItem("Weak.md", false);
        expect(statCalledForWeak).toBe(true);
        expect(sawDeleteIfMatch).toBeUndefined();

        // 6. createDirectory rejects 405 when target is an existing file
        requestSpy.mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                if (param.method === "MKCOL") {
                    return createMockResponse(405);
                }
                if (param.method === "PROPFIND") {
                    return createMockResponse(
                        207,
                        `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/remote.php/dav/files/alice/Vault/SubVault/ExistingFile</d:href><d:propstat><d:prop><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`
                    );
                }
                return createMockResponse(500);
            }
        );
        await expect(client.createDirectory("ExistingFile")).rejects.toThrow(
            /not a directory/i
        );

        // 7. downloadFileChunked succeeds when chunk 1 returns full 200 OK even if chunk 2 rejects
        const fullDataBuffer: ArrayBuffer = new ArrayBuffer(12);
        const fullData: Uint8Array = new Uint8Array(fullDataBuffer);
        fullData.set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
        let rejectChunk2: ((err: Error) => void) | null = null;
        requestSpy.mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                const range: string = param.headers?.["Range"] ?? "";
                if (range === "bytes=0-3") {
                    return createMockResponse(
                        206,
                        "",
                        { "Content-Range": "bytes 0-3/12" },
                        fullDataBuffer.slice(0, 4)
                    );
                }
                if (range === "bytes=4-7") {
                    return new Promise<RequestUrlResponse>((resolve) => {
                        setTimeout(() => {
                            resolve({
                                arrayBuffer: fullDataBuffer.slice(0),
                                headers: {},
                                json: {},
                                status: 200,
                                text: ""
                            });
                            rejectChunk2?.(new Error("late chunk 2 error"));
                        }, 5);
                    }) as unknown as RequestUrlResponsePromise;
                }
                return new Promise<RequestUrlResponse>((_resolve, reject) => {
                    rejectChunk2 = reject;
                }) as unknown as RequestUrlResponsePromise;
            }
        );
        const downloaded: ArrayBuffer = await client.downloadFileChunked(
            "Notes/Chunk200.bin",
            fullData.byteLength
        );
        expect(new Uint8Array(downloaded)).toEqual(fullData);
    });

    it("preserves weak ETag metadata in transfers, guards directory DELETE with If-Match and conditional retries, hardens ensureRemoteBaseDir, urlOverride, timeout clamp, 206 Content-Range, sync abort, and sibling-abort preservation", async () => {
        const client: WebDavClient = new WebDavClient(
            {
                ...DEFAULT_TEST_SETTINGS,
                chunkSizeMB: 4 / (1024 * 1024)
            },
            0
        );
        const requestSpy = vi.spyOn(obsidian, "requestUrl");

        // 1. extractHeaderEtagInfo, downloadFileWithMetadata, and uploadFile preserve isWeakEtag only when weak
        expect(extractHeaderEtagInfo({ ETag: 'W/"wk-1"' })).toEqual({
            etag: "wk-1",
            isWeak: true
        });
        expect(extractHeaderEtagInfo({ "OC-ETag": 'w/"wk-2"' }, ["oc-etag"])).toEqual({
            etag: "wk-2",
            isWeak: true
        });
        expect(extractHeaderEtagInfo({ ETag: '"strong-1"' })).toEqual({
            etag: "strong-1",
            isWeak: false
        });
        requestSpy.mockImplementationOnce((): RequestUrlResponsePromise =>
            createMockResponse(
                200,
                "",
                { ETag: 'W/"dl-weak"' },
                new Uint8Array([1, 2]).buffer
            )
        );
        const weakDownload = await client.downloadFileWithMetadata("Notes/W.md");
        expect(weakDownload.etag).toBe("dl-weak");
        expect(weakDownload.isWeakEtag).toBe(true);

        requestSpy.mockImplementationOnce((): RequestUrlResponsePromise =>
            createMockResponse(
                200,
                "",
                { ETag: '"dl-strong"' },
                new Uint8Array([1, 2]).buffer
            )
        );
        const strongDownload = await client.downloadFileWithMetadata("Notes/S.md");
        expect(strongDownload.etag).toBe("dl-strong");
        expect(Object.hasOwn(strongDownload, "isWeakEtag")).toBe(false);

        requestSpy.mockImplementationOnce((): RequestUrlResponsePromise =>
            createMockResponse(201, "", { ETag: 'W/"up-weak"' })
        );
        const weakUpload: RemoteItem = await client.uploadFile(
            "Notes/UpW.md",
            new Uint8Array([1]).buffer,
            1728928291000
        );
        expect(weakUpload.etag).toBe("up-weak");
        expect(weakUpload.isWeakEtag).toBe(true);

        // 2. Directory DELETE attaches If-Match for strong selfEtag, omits for weak selfEtag, and disables transport retries when unconditional
        const strongDirXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/DirStrong/</d:href>
        <d:propstat>
            <d:prop>
                <d:getetag>"dir-strong-1"</d:getetag>
                <d:resourcetype><d:collection/></d:resourcetype>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        let strongDirDeleteAttempts: number = 0;
        let strongDirIfMatch: string | undefined = undefined;
        requestSpy.mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                if (param.method === "PROPFIND") {
                    return createMockResponse(207, strongDirXml);
                }
                strongDirDeleteAttempts += 1;
                strongDirIfMatch = param.headers?.["If-Match"];
                if (strongDirDeleteAttempts === 1) {
                    return Promise.reject(
                        new Error("ECONNRESET")
                    ) as unknown as RequestUrlResponsePromise;
                }
                return createMockResponse(204);
            }
        );
        await client.deleteItem("DirStrong", true);
        expect(strongDirIfMatch).toBe('"dir-strong-1"');
        expect(strongDirDeleteAttempts).toBe(2);

        const weakDirXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/DirWeak/</d:href>
        <d:propstat>
            <d:prop>
                <d:getetag>W/"dir-weak-1"</d:getetag>
                <d:resourcetype><d:collection/></d:resourcetype>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        let weakDirDeleteAttempts: number = 0;
        let weakDirIfMatch: string | undefined = undefined;
        requestSpy.mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                if (param.method === "PROPFIND") {
                    return createMockResponse(207, weakDirXml);
                }
                weakDirDeleteAttempts += 1;
                weakDirIfMatch = param.headers?.["If-Match"];
                return Promise.reject(
                    new Error("ECONNRESET")
                ) as unknown as RequestUrlResponsePromise;
            }
        );
        await expect(client.deleteItem("DirWeak", true)).rejects.toThrow(
            /ECONNRESET/
        );
        expect(weakDirIfMatch).toBeUndefined();
        expect(weakDirDeleteAttempts).toBe(1);

        let weakFileDeleteAttempts: number = 0;
        requestSpy.mockImplementation((): RequestUrlResponsePromise => {
            weakFileDeleteAttempts += 1;
            return createMockResponse(504);
        });
        await expect(
            client.deleteItem("WeakFile.md", false, undefined, "wk-1", true)
        ).rejects.toThrow(/504 Gateway Timeout/);
        expect(weakFileDeleteAttempts).toBe(1);

        // Conditional file DELETE with strong ETag retries transient network errors and succeeds; default isDirectory=false works
        let conditionalFileAttempts: number = 0;
        requestSpy.mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                if (param.method === "PROPFIND") {
                    return createMockResponse(
                        207,
                        `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/remote.php/dav/files/alice/Vault/SubVault/DefaultArg.md</d:href><d:propstat><d:prop><d:getetag>"strong-default"</d:getetag><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`
                    );
                }
                conditionalFileAttempts += 1;
                if (conditionalFileAttempts === 1) {
                    return Promise.reject(
                        new Error("ECONNRESET")
                    ) as unknown as RequestUrlResponsePromise;
                }
                return createMockResponse(204);
            }
        );
        await client.deleteItem("DefaultArg.md");
        expect(conditionalFileAttempts).toBe(2);

        // Empty weak ETag W/"" still performs pre-flight PROPFIND instead of skipping type check
        let emptyWeakStatCalled: boolean = false;
        requestSpy.mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                if (param.method === "PROPFIND") {
                    emptyWeakStatCalled = true;
                    return createMockResponse(404);
                }
                return createMockResponse(204);
            }
        );
        await client.deleteItem("EmptyWeak.md", false, undefined, 'W/""');
        expect(emptyWeakStatCalled).toBe(true);

        // 3. ensureRemoteBaseDir rejects empty 207 response and verifies MKCOL 405 via Depth: 0 PROPFIND
        const singleDirClient: WebDavClient = new WebDavClient(
            { ...DEFAULT_TEST_SETTINGS, remoteBaseDir: "Vault" },
            0
        );
        requestSpy.mockImplementationOnce((): RequestUrlResponsePromise =>
            createMockResponse(207, "   ")
        );
        await expect(singleDirClient.ensureRemoteBaseDir()).rejects.toThrow(
            /empty 207 response/i
        );

        const mkcol405DirCalls: string[] = [];
        let mkcol405Step: number = 0;
        requestSpy.mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                mkcol405Step += 1;
                mkcol405DirCalls.push(`${param.method ?? "GET"} ${param.url}`);
                if (mkcol405Step === 1) {
                    return createMockResponse(404);
                }
                if (mkcol405Step === 2) {
                    return createMockResponse(405);
                }
                return createMockResponse(
                    207,
                    `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/remote.php/dav/files/alice/Vault/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`
                );
            }
        );
        await expect(
            singleDirClient.ensureRemoteBaseDir()
        ).resolves.toBeUndefined();
        expect(mkcol405DirCalls).toEqual([
            "PROPFIND https://cloud.example.com/remote.php/dav/files/alice/Vault/",
            "MKCOL https://cloud.example.com/remote.php/dav/files/alice/Vault/",
            "PROPFIND https://cloud.example.com/remote.php/dav/files/alice/Vault/"
        ]);

        let mkcol405FileStep: number = 0;
        requestSpy.mockImplementation((): RequestUrlResponsePromise => {
            mkcol405FileStep += 1;
            if (mkcol405FileStep === 1) {
                return createMockResponse(404);
            }
            if (mkcol405FileStep === 2) {
                return createMockResponse(405);
            }
            return createMockResponse(
                207,
                `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/remote.php/dav/files/alice/Vault</d:href><d:propstat><d:prop><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`
            );
        });
        await expect(singleDirClient.ensureRemoteBaseDir()).rejects.toThrow(
            /not a directory/i
        );

        let mkcol405MissingStep: number = 0;
        requestSpy.mockImplementation((): RequestUrlResponsePromise => {
            mkcol405MissingStep += 1;
            if (mkcol405MissingStep === 1) {
                return createMockResponse(404);
            }
            if (mkcol405MissingStep === 2) {
                return createMockResponse(405);
            }
            return createMockResponse(404);
        });
        await expect(singleDirClient.ensureRemoteBaseDir()).rejects.toThrow(
            /405/
        );

        // 4. urlOverride rejects embedded credentials and non-HTTP(S) schemes; timeoutMs clamps to 2_147_483_647
        requestSpy.mockClear();
        await expect(
            client.requestWithRetry(
                { method: "GET", path: "a.md" },
                false,
                "https://alice:secret@cloud.example.com/remote.php/dav/files/alice/Vault/a.md"
            )
        ).rejects.toThrow(/credentials/i);
        await expect(
            client.requestWithRetry(
                { method: "GET", path: "a.md" },
                false,
                "ftp://cloud.example.com/remote.php/dav/files/alice/Vault/a.md"
            )
        ).rejects.toThrow(/HTTP or HTTPS/i);
        await expect(
            client.requestWithRetry(
                { method: "GET", path: "a.md" },
                false,
                "file:///etc/passwd"
            )
        ).rejects.toThrow(/HTTP or HTTPS/i);
        expect(requestSpy).not.toHaveBeenCalled();

        const setTimeoutSpy = vi.spyOn(window, "setTimeout");
        try {
            requestSpy.mockImplementationOnce((): RequestUrlResponsePromise =>
                createMockResponse(200)
            );
            await client.requestWithRetry(
                { method: "GET", path: "a.md", timeoutMs: 5_000_000_000 },
                false
            );
            expect(setTimeoutSpy).toHaveBeenCalledWith(
                expect.any(Function),
                2_147_483_647
            );
        } finally {
            setTimeoutSpy.mockRestore();
        }

        // 5. executeRequest synchronous abort during requestUrl does not stall on a pending promise
        const syncAbortController: AbortController = new AbortController();
        requestSpy.mockImplementationOnce((): RequestUrlResponsePromise => {
            syncAbortController.abort();
            return new Promise<never>(
                () => undefined
            ) as unknown as RequestUrlResponsePromise;
        });
        const syncAbortStart: number = performance.now();
        await expect(
            client.requestWithRetry(
                {
                    method: "GET",
                    path: "Notes/SyncAbortStall.md",
                    signal: syncAbortController.signal,
                    timeoutMs: 30000
                },
                false
            )
        ).rejects.toThrow(SyncCancelledError);
        expect(performance.now() - syncAbortStart).toBeLessThan(200);

        // 6. HTTP 206 without Content-Range header throws
        requestSpy.mockImplementationOnce((): RequestUrlResponsePromise =>
            createMockResponse(
                206,
                "",
                {},
                new Uint8Array([1, 2, 3, 4]).buffer
            )
        );
        await expect(
            client.downloadFileChunked("Notes/MissingContentRange.bin", 4)
        ).rejects.toThrow(/Content-Range/i);

        // 7. Chunked download sibling-abort guard preserves root chunk failure instead of SyncCancelledError
        let releaseChunk2Hang: () => void = (): void => undefined;
        requestSpy.mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                const range: string = param.headers?.["Range"] ?? "";
                if (range === "bytes=0-3") {
                    return createMockResponse(
                        206,
                        "",
                        { "Content-Range": "bytes 0-3/12", ETag: '"e1"' },
                        new Uint8Array([0, 1, 2, 3]).buffer
                    );
                }
                if (range === "bytes=4-7") {
                    return new Promise<RequestUrlResponse>((resolve) => {
                        setTimeout(() => {
                            resolve({
                                arrayBuffer: new ArrayBuffer(0),
                                headers: {},
                                json: {},
                                status: 500,
                                text: "Internal Server Error"
                            });
                        }, 5);
                    }) as unknown as RequestUrlResponsePromise;
                }
                return new Promise<RequestUrlResponse>((resolve) => {
                    releaseChunk2Hang = (): void => {
                        resolve({
                            arrayBuffer: new Uint8Array([8, 9, 10, 11]).buffer,
                            headers: {
                                "Content-Range": "bytes 8-11/12",
                                ETag: '"e1"'
                            },
                            json: {},
                            status: 206,
                            text: ""
                        });
                    };
                }) as unknown as RequestUrlResponsePromise;
            }
        );
        await expect(
            client.downloadFileChunked("Notes/SiblingAbort.bin", 12)
        ).rejects.toThrow(/HTTP 500/);
        releaseChunk2Hang();
    });

    it("prefers ETag over fallback headers regardless of insertion order and defaults to ignoring OC-ETag", () => {
        expect(extractHeaderEtagInfo({ "OC-ETag": '"oc-only"' })).toEqual({
            etag: "",
            isWeak: false
        });
        expect(extractHeaderEtag({ "OC-ETag": '"oc-only"' })).toBe("");
        expect(
            extractHeaderEtagInfo(
                { ETag: 'W/"std-1"', "OC-ETag": '"oc-1"' },
                ["oc-etag"]
            )
        ).toEqual({ etag: "std-1", isWeak: true });
        expect(
            extractHeaderEtagInfo(
                { "OC-ETag": '"oc-1"', etag: '"std-2"' },
                ["oc-etag"]
            )
        ).toEqual({ etag: "std-2", isWeak: false });
        expect(
            extractHeaderEtagInfo(
                { ETag: '""', "OC-ETag": 'w/"oc-fallback"' },
                ["oc-etag"]
            )
        ).toEqual({ etag: "oc-fallback", isWeak: true });
        expect(
            extractHeaderEtag(
                { "X-Second": '"b"', "X-First": '"a"' },
                ["X-First", "X-Second"]
            )
        ).toBe("a");
        expect(
            extractHeaderEtagInfo(
                { "OC-ETag": '""', "oc-etag": 'w/"ok"' },
                ["oc-etag"]
            )
        ).toEqual({ etag: "ok", isWeak: true });
        expect(
            extractHeaderEtagInfo(
                { "X-Second": '"b"', "X-First": '""', "x-first": '"a"' },
                ["x-first", "x-second"]
            )
        ).toEqual({ etag: "a", isWeak: false });
        expect(extractHeaderEtagInfo(null, ["oc-etag"])).toEqual({
            etag: "",
            isWeak: false
        });
        expect(extractHeaderEtagInfo(undefined, ["oc-etag"])).toEqual({
            etag: "",
            isWeak: false
        });

        // Must skip normalizeEtag for unrelated headers
        const normalizeSpy = vi.spyOn(util, "normalizeEtag");
        let parsedWithNoise = { etag: "", isWeak: false };
        let normalizeCalls: number = -1;
        try {
            parsedWithNoise = extractHeaderEtagInfo(
                {
                    "Cache-Control": "no-cache",
                    "Content-Type": "text/plain",
                    Date: "Wed, 14 Oct 2026 12:00:00 GMT",
                    ETag: '"only-this"'
                },
                ["oc-etag"]
            );
            normalizeCalls = normalizeSpy.mock.calls.length;
        } finally {
            normalizeSpy.mockRestore();
        }
        expect(parsedWithNoise).toEqual({ etag: "only-this", isWeak: false });
        expect(normalizeCalls).toBe(1);
    });

    it("supports target: \"webdav\" end-to-end while keeping target: \"nextcloud\" defaults intact", async () => {
        const requestSpy = vi.spyOn(obsidian, "requestUrl");

        // Nextcloud default target & URL-before-username error order
        const ncClient: WebDavClient = new WebDavClient(
            {
                appPassword: "pw",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                remoteBaseDir: "Vault",
                url: "https://cloud.example.com",
                username: "alice"
            },
            0
        );
        expect(ncClient.getTargetId()).toBe("nextcloud");
        expect(ncClient.getCapabilities().chunkedUpload).toBe("oc_chunking_v1");
        expect(ncClient.extractHeaderEtag({ "OC-ETag": '"nc-oc"' })).toBe("nc-oc");
        expect(
            () =>
                new WebDavClient({
                    appPassword: "pw",
                    chunkSizeMB: 10,
                    chunkingThresholdMB: 90,
                    remoteBaseDir: "Vault",
                    url: "ftp://bad.example.com",
                    username: ""
                })
        ).toThrow("Nextcloud server URL must use HTTP or HTTPS");

        // Standard WebDAV constructor validation and deferred remoteBaseDir rejection
        expect(
            () =>
                new WebDavClient({
                    appPassword: "   ",
                    chunkSizeMB: 10,
                    chunkingThresholdMB: 90,
                    remoteBaseDir: "Vault",
                    target: "webdav",
                    url: "https://dav.example.com/dav",
                    username: "alice"
                })
        ).toThrow("WebDAV password must not be empty or invalid");
        for (const badUsername of ["", "   ", "bad:user"]) {
            expect(
                () =>
                    new WebDavClient({
                        appPassword: "pw",
                        chunkSizeMB: 10,
                        chunkingThresholdMB: 90,
                        remoteBaseDir: "Vault",
                        target: "webdav",
                        url: "https://dav.example.com/dav",
                        username: badUsername
                    }),
                `badUsername ${JSON.stringify(badUsername)}`
            ).toThrow("WebDAV username must not be empty or invalid");
        }
        expect(
            () =>
                new WebDavClient({
                    appPassword: "pw",
                    chunkSizeMB: 10,
                    chunkingThresholdMB: 90,
                    remoteBaseDir: "Vault",
                    target: "webdav",
                    url: "ftp://bad.example.com",
                    username: ""
                })
        ).toThrow("WebDAV server URL must use HTTP or HTTPS");

        for (const badBaseDir of ["", "   ", "..", "Vault/../Other"]) {
            const deferredClient: WebDavClient = new WebDavClient(
                {
                    appPassword: "pw",
                    chunkSizeMB: 10,
                    chunkingThresholdMB: 90,
                    remoteBaseDir: badBaseDir,
                    target: "webdav",
                    url: "https://dav.example.com/dav",
                    username: "alice"
                },
                0
            );
            await expect(deferredClient.probeConnection()).rejects.toThrow(
                "WebDAV remoteBaseDir must not be empty"
            );
        }

        const davClient: WebDavClient = new WebDavClient(
            {
                appPassword: "pw",
                chunkSizeMB: 4 / (1024 * 1024),
                chunkingThresholdMB: 1,
                remoteBaseDir: "Team/Vault",
                target: "webdav",
                url: "https://dav.example.com/dav/",
                username: "alice"
            },
            0
        );
        expect(davClient.getTargetId()).toBe("webdav");
        expect(davClient.getCapabilities()).toBe(STANDARD_WEBDAV_TARGET.capabilities);
        expect(davClient.getRemoteTarget()).toBe("https://dav.example.com/dav/Team/Vault");
        expect(davClient.extractHeaderEtag({ "OC-ETag": '"ignored"' })).toBe("");
        expect(davClient.extractHeaderEtag({ ETag: '"std"' })).toBe("std");

        // Direct uploadFileChunked rejects with a Promise
        const chunkedPromise: Promise<RemoteItem> = davClient.uploadFileChunked(
            "big.bin",
            new Uint8Array(8).buffer,
            1000
        );
        expect(chunkedPromise).toBeInstanceOf(Promise);
        await expect(chunkedPromise).rejects.toThrow(
            'Chunked upload is not supported for target "webdav"'
        );

        // Single PUT allows payloads above chunkingThresholdMB, sends no Nextcloud headers,
        // ignores OC-ETag, preserves isWeakEtag, and reconciles mtime from Last-Modified / safeMtime / statRemote
        const expectedLastModMs: number = Date.parse("Wed, 14 Oct 2026 12:00:00 GMT");
        requestSpy.mockReturnValueOnce(
            createMockResponse(201, "", {
                ETag: 'W/"weak-put"',
                "Last-Modified": "Wed, 14 Oct 2026 12:00:00 GMT",
                "OC-ETag": '"ignored-oc"'
            })
        );
        const putWithLastMod: RemoteItem = await davClient.uploadFile(
            "large.bin",
            new Uint8Array(1024 * 1024 + 16).buffer,
            1700000000000
        );
        const putParam: RequestUrlParam | undefined = requestSpy.mock.calls.at(-1)?.[0] as
            | RequestUrlParam
            | undefined;
        expect(putParam?.url).toBe("https://dav.example.com/dav/Team/Vault/large.bin");
        expect(putParam?.headers?.["X-OC-Mtime"]).toBeUndefined();
        expect(putParam?.headers?.["OC-Total-Length"]).toBeUndefined();
        expect(putWithLastMod).toMatchObject({
            etag: "weak-put",
            isWeakEtag: true,
            mtime: expectedLastModMs
        });

        // ETag without Last-Modified falls back to safeMtime
        requestSpy.mockReturnValueOnce(
            createMockResponse(201, "", { ETag: '"strong-put"' })
        );
        const putNoLastMod: RemoteItem = await davClient.uploadFile(
            "note.md",
            new Uint8Array([1, 2]).buffer,
            1700000005999
        );
        expect(putNoLastMod).toMatchObject({
            etag: "strong-put",
            mtime: 1700000005000
        });
        expect(putNoLastMod.isWeakEtag).toBeUndefined();

        // Invalid Last-Modified with ETag falls back to safeMtime; oversized PUT rejected at MAX_CHUNKED_FILE_SIZE_BYTES
        requestSpy.mockReturnValueOnce(
            createMockResponse(201, "", {
                ETag: '"strong-bad-date"',
                "Last-Modified": "not-a-valid-http-date"
            })
        );
        const putBadDate: RemoteItem = await davClient.uploadFile(
            "note.md",
            new Uint8Array([1, 2]).buffer,
            1700000005999
        );
        expect(putBadDate).toMatchObject({
            etag: "strong-bad-date",
            mtime: 1700000005000
        });
        const oversizedBuf: ArrayBuffer = new ArrayBuffer(0);
        Object.defineProperty(oversizedBuf, "byteLength", {
            value: MAX_CHUNKED_FILE_SIZE_BYTES + 1
        });
        const warnSpy = vi.spyOn(log, "warn").mockImplementation((): void => undefined);
        const ncSmallThresholdClient: WebDavClient = new WebDavClient(
            {
                appPassword: "pw",
                chunkSizeMB: 1,
                chunkingThresholdMB: 1,
                remoteBaseDir: "Vault",
                url: "https://cloud.example.com",
                username: "alice"
            },
            0
        );
        try {
            await expect(
                davClient.uploadFile("huge.bin", oversizedBuf, 1000)
            ).rejects.toThrow("WebDAV PUT refused on oversized file");
            await expect(
                ncSmallThresholdClient.uploadFile(
                    "above-threshold.bin",
                    new Uint8Array(1024 * 1024 + 1).buffer,
                    1000
                )
            ).rejects.toThrow("WebDAV PUT refused on oversized file");
        } finally {
            warnSpy.mockRestore();
        }

        // OC-ETag-only PUT response triggers fallback statRemote()
        requestSpy.mockReturnValueOnce(
            createMockResponse(201, "", { "OC-ETag": '"ignored-only"' })
        );
        requestSpy.mockReturnValueOnce(
            createMockResponse(
                207,
                `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/Team/Vault/fallback.md</d:href><d:propstat><d:prop><d:getetag>"from-stat"</d:getetag><d:getlastmodified>Thu, 15 Oct 2026 00:00:00 GMT</d:getlastmodified><d:getcontentlength>2</d:getcontentlength><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`
            )
        );
        const putFallbackStat: RemoteItem = await davClient.uploadFile(
            "fallback.md",
            new Uint8Array([1, 2]).buffer,
            1700000000000
        );
        expect(putFallbackStat.etag).toBe("from-stat");
        expect(putFallbackStat.mtime).toBe(Date.parse("Thu, 15 Oct 2026 00:00:00 GMT"));

        // downloadFileWithMetadata ignores OC-ETag and preserves weak ETag
        requestSpy.mockReturnValueOnce(
            createMockResponse(
                200,
                "",
                { ETag: 'W/"dl-w"', "OC-ETag": '"dl-oc"' },
                new Uint8Array([7, 8]).buffer
            )
        );
        const dlWeak = await davClient.downloadFileWithMetadata("note.md");
        expect(dlWeak.etag).toBe("dl-w");
        expect(dlWeak.isWeakEtag).toBe(true);

        requestSpy.mockReturnValueOnce(
            createMockResponse(
                200,
                "",
                { "OC-ETag": '"dl-oc-only"' },
                new Uint8Array([7, 8]).buffer
            )
        );
        const dlOcOnly = await davClient.downloadFileWithMetadata("note.md");
        expect(dlOcOnly.etag).toBe("");

        // downloadFileChunked ignores OC-ETag mismatch and supports Range + 200 OK fallback
        const fullBytes: Uint8Array<ArrayBuffer> = new Uint8Array([1, 2, 3, 4, 5, 6]);
        requestSpy.mockReturnValueOnce(
            createMockResponse(
                206,
                "",
                {
                    "Content-Range": "bytes 0-3/6",
                    ETag: '"range-e1"',
                    "OC-ETag": '"oc-different-1"'
                },
                fullBytes.slice(0, 4).buffer
            )
        );
        requestSpy.mockReturnValueOnce(
            createMockResponse(
                206,
                "",
                {
                    "Content-Range": "bytes 4-5/6",
                    ETag: '"range-e1"',
                    "OC-ETag": '"oc-different-2"'
                },
                fullBytes.slice(4, 6).buffer
            )
        );
        const rangeResult: ArrayBuffer = await davClient.downloadFileChunked(
            "range.bin",
            6,
            undefined,
            '"range-e1"'
        );
        expect(new Uint8Array(rangeResult)).toEqual(fullBytes);

        requestSpy.mockReturnValueOnce(
            createMockResponse(200, "", { ETag: '"range-e1"' }, fullBytes.buffer)
        );
        const fullFallback: ArrayBuffer = await davClient.downloadFileChunked(
            "range.bin",
            6
        );
        expect(new Uint8Array(fullFallback)).toEqual(fullBytes);

        // downloadFileChunked ignores OC-ETag-only mismatch when ETag is absent
        requestSpy.mockReturnValueOnce(
            createMockResponse(
                206,
                "",
                {
                    "Content-Range": "bytes 0-3/6",
                    "OC-ETag": '"oc-only-1"'
                },
                fullBytes.slice(0, 4).buffer
            )
        );
        requestSpy.mockReturnValueOnce(
            createMockResponse(
                206,
                "",
                {
                    "Content-Range": "bytes 4-5/6",
                    "OC-ETag": '"oc-only-2"'
                },
                fullBytes.slice(4, 6).buffer
            )
        );
        const ocOnlyRangeResult: ArrayBuffer = await davClient.downloadFileChunked(
            "range.bin",
            6,
            undefined,
            '"expected-std-etag"'
        );
        expect(new Uint8Array(ocOnlyRangeResult)).toEqual(fullBytes);

        // probeConnection: normal root, 403-root + existing baseUrl, 403-root + 404-baseUrl, 403-root + 403-baseUrl
        const rootDirXml: string = `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`;
        const baseDirXml: string = `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/Team/Vault/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`;
        const baseFileXml: string = `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/Team/Vault</d:href><d:propstat><d:prop><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`;

        requestSpy.mockReturnValueOnce(createMockResponse(207, rootDirXml));
        requestSpy.mockReturnValueOnce(createMockResponse(404));
        expect(await davClient.probeConnection()).toEqual({
            baseDirExists: false,
            ok: true
        });

        requestSpy.mockReturnValueOnce(createMockResponse(403));
        requestSpy.mockReturnValueOnce(createMockResponse(207, baseDirXml));
        expect(await davClient.probeConnection()).toEqual({
            baseDirExists: true,
            ok: true
        });

        requestSpy.mockReturnValueOnce(createMockResponse(403));
        requestSpy.mockReturnValueOnce(createMockResponse(404));
        expect(await davClient.probeConnection()).toEqual({
            baseDirExists: false,
            ok: false,
            reason: STANDARD_WEBDAV_TARGET.rootVerificationErrorReason
        });

        requestSpy.mockReturnValueOnce(createMockResponse(403));
        requestSpy.mockReturnValueOnce(createMockResponse(403));
        await expect(davClient.probeConnection()).rejects.toThrow(
            "WebDAV PROPFIND Team/Vault failed (403 Forbidden)"
        );

        // Nextcloud keeps strict 403 root failure
        requestSpy.mockReturnValueOnce(createMockResponse(403));
        await expect(ncClient.probeConnection()).rejects.toThrow(
            "WebDAV PROPFIND / failed (403 Forbidden)"
        );

        // ensureRemoteBaseDir: 403-ancestor fallback when baseUrl exists, non-dir throws, 404/403 throws 403, final level 403 does not re-probe
        requestSpy.mockReturnValueOnce(createMockResponse(403));
        requestSpy.mockReturnValueOnce(createMockResponse(207, baseDirXml));
        await expect(davClient.ensureRemoteBaseDir()).resolves.toBeUndefined();

        requestSpy.mockReturnValueOnce(createMockResponse(403));
        requestSpy.mockReturnValueOnce(createMockResponse(207, baseFileXml));
        await expect(davClient.ensureRemoteBaseDir()).rejects.toThrow(
            "WebDAV PROPFIND Team/Vault failed (remote path is not a directory)"
        );

        for (const fallbackResp of [
            createMockResponse(404),
            createMockResponse(403),
            createMockResponse(207, "   "),
            createMockResponse(207, rootDirXml)
        ]) {
            requestSpy.mockReturnValueOnce(createMockResponse(403));
            requestSpy.mockReturnValueOnce(fallbackResp);
            await expect(davClient.ensureRemoteBaseDir()).rejects.toThrow(
                "WebDAV PROPFIND Team failed (403 Forbidden)"
            );
        }

        const ncNestedClient: WebDavClient = new WebDavClient(
            {
                appPassword: "pw",
                chunkSizeMB: 10,
                chunkingThresholdMB: 90,
                remoteBaseDir: "Team/Vault",
                url: "https://cloud.example.com",
                username: "alice"
            },
            0
        );
        const callsBeforeNc403: number = requestSpy.mock.calls.length;
        requestSpy.mockReturnValueOnce(createMockResponse(403));
        await expect(ncNestedClient.ensureRemoteBaseDir()).rejects.toThrow(
            "WebDAV PROPFIND Team failed (403 Forbidden)"
        );
        expect(requestSpy.mock.calls.length - callsBeforeNc403).toBe(1);

        const teamDirXml: string = `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/Team/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`;
        const callsBeforeFinal403: number = requestSpy.mock.calls.length;
        requestSpy.mockReturnValueOnce(createMockResponse(207, teamDirXml));
        requestSpy.mockReturnValueOnce(createMockResponse(403));
        await expect(davClient.ensureRemoteBaseDir()).rejects.toThrow(
            "WebDAV PROPFIND Team/Vault failed (403 Forbidden)"
        );
        expect(requestSpy.mock.calls.length - callsBeforeFinal403).toBe(2);

        // MOVE 405 and 501 return false on webdav, throw on nextcloud
        for (const status of [405, 501]) {
            requestSpy.mockReturnValueOnce(createMockResponse(status));
            expect(await davClient.moveItem("a.md", "b.md", false)).toBe(false);
            requestSpy.mockReturnValueOnce(createMockResponse(status));
            await expect(ncClient.moveItem("a.md", "b.md", false)).rejects.toThrow(
                `HTTP ${status}`
            );
        }

        // Prefix-scoped listDirectory filters wrong-case root prefix and returns in-scope children
        requestSpy.mockReturnValueOnce(
            createMockResponse(
                207,
                `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/Team/Vault/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response><d:response><d:href>/dav/Team/Vault/ok.md</d:href><d:propstat><d:prop><d:getetag>"e1"</d:getetag><d:getcontentlength>3</d:getcontentlength><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response><d:response><d:href>/DAV/Team/Vault/wrong-root.md</d:href><d:propstat><d:prop><d:getetag>"e2"</d:getetag><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`
            )
        );
        const listed: RemoteItem[] = await davClient.listDirectory("");
        expect(listed.map((item: RemoteItem): string => item.path)).toEqual(["ok.md"]);
    });

    it("lists non-excluded remote directories across Nextcloud and WebDAV roots via listDirectories()", async () => {
        const calls: Array<{
            depth: string | undefined;
            method: string;
            url: string;
        }> = [];
        const requestSpy = vi
            .spyOn(obsidian, "requestUrl")
            .mockImplementation(
                (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                    const param: RequestUrlParam =
                        typeof req === "string" ? { url: req } : req;
                    calls.push({
                        depth: param.headers?.["Depth"],
                        method: param.method ?? "GET",
                        url: param.url
                    });
                    if (
                        param.url ===
                        "https://cloud.example.com/remote.php/dav/files/alice/"
                    ) {
                        return createMockResponse(
                            207,
                            `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Zoo/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/alpha/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Alpha/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/beta/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/readme.md</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/><d:getcontentlength>12</d:getcontentlength></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/.git/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/.custom-cfg/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/node_modules/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`
                        );
                    }
                    if (
                        param.url ===
                        "https://cloud.example.com/remote.php/dav/files/alice/My%20Docs/Caf%C3%A9/"
                    ) {
                        return createMockResponse(
                            207,
                            `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/My%20Docs/Caf%C3%A9/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/My%20Docs/Caf%C3%A9/Vault/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`
                        );
                    }
                    if (param.url === "https://dav.example.com/dav/") {
                        return createMockResponse(
                            207,
                            `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/dav/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/dav/TeamVault/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/dav/notes.md</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/><d:getcontentlength>5</d:getcontentlength></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`
                        );
                    }
                    return createMockResponse(404);
                }
            );

        // 1. Works when remoteBaseDir is "" (no assertValidRemoteBaseDir), filters files & excluded folders, sorts deterministically
        const ncClient: WebDavClient = new WebDavClient(
            {
                ...DEFAULT_TEST_SETTINGS,
                remoteBaseDir: ""
            },
            0,
            ".custom-cfg"
        );
        const rootDirs: RemoteItem[] = await ncClient.listDirectories();
        expect(rootDirs.map((item: RemoteItem): string => item.path)).toEqual([
            "Alpha",
            "alpha",
            "beta",
            "Zoo"
        ]);
        expect(rootDirs.every((item: RemoteItem): boolean => item.isDirectory)).toBe(
            true
        );

        // Explicit "/" also targets root
        const slashRootDirs: RemoteItem[] = await ncClient.listDirectories("/");
        expect(slashRootDirs.map((item: RemoteItem): string => item.path)).toEqual([
            "Alpha",
            "alpha",
            "beta",
            "Zoo"
        ]);

        // 2. Nested path with spaces and UTF-8
        const nestedDirs: RemoteItem[] = await ncClient.listDirectories(
            "My Docs/Caf\u00e9"
        );
        expect(nestedDirs.map((item: RemoteItem): string => item.path)).toEqual([
            "My Docs/Caf\u00e9/Vault"
        ]);

        // 3. Target-agnostic across standard RFC 4918 WebDAV
        const davClient: WebDavClient = new WebDavClient(
            {
                ...DEFAULT_TEST_SETTINGS,
                remoteBaseDir: "",
                target: "webdav",
                url: "https://dav.example.com/dav"
            },
            0,
            ".custom-cfg"
        );
        const davDirs: RemoteItem[] = await davClient.listDirectories("");
        expect(davDirs.map((item: RemoteItem): string => item.path)).toEqual([
            "TeamVault"
        ]);

        expect(calls).toEqual([
            {
                depth: "1",
                method: "PROPFIND",
                url: "https://cloud.example.com/remote.php/dav/files/alice/"
            },
            {
                depth: "1",
                method: "PROPFIND",
                url: "https://cloud.example.com/remote.php/dav/files/alice/"
            },
            {
                depth: "1",
                method: "PROPFIND",
                url: "https://cloud.example.com/remote.php/dav/files/alice/My%20Docs/Caf%C3%A9/"
            },
            {
                depth: "1",
                method: "PROPFIND",
                url: "https://dav.example.com/dav/"
            }
        ]);

        // 4. Rejects traversal, invalid, excluded, and over-depth paths before any network I/O
        const callsBeforeRejects: number = requestSpy.mock.calls.length;
        const tooDeepPath: string = Array.from(
            { length: util.MAX_WALK_DEPTH + 1 },
            (_unused: unknown, index: number): string => `d${index}`
        ).join("/");
        for (const badDir of [
            "..",
            "Notes/../Secret",
            ".",
            "bad:name",
            "bad\u0000name",
            ".git",
            ".custom-cfg",
            ".custom-cfg/plugins",
            "node_modules",
            tooDeepPath
        ]) {
            await expect(
                ncClient.listDirectories(badDir),
                `expected rejection for "${badDir}"`
            ).rejects.toThrow();
        }
        expect(requestSpy.mock.calls.length).toBe(callsBeforeRejects);

        // 5. Throws formatStatusError on non-207/200 statuses
        await expect(ncClient.listDirectories("MissingFolder")).rejects.toThrow(
            "WebDAV PROPFIND MissingFolder failed (404 Not Found)"
        );
        requestSpy.mockReturnValueOnce(createMockResponse(403));
        await expect(ncClient.listDirectories("")).rejects.toThrow(
            "WebDAV PROPFIND / failed (403 Forbidden)"
        );

        // 6. Honors AbortSignal before and during request
        const preAborted: AbortController = new AbortController();
        preAborted.abort();
        const callsBeforeAbort: number = requestSpy.mock.calls.length;
        await expect(
            ncClient.listDirectories("", preAborted.signal)
        ).rejects.toBeInstanceOf(SyncCancelledError);
        expect(requestSpy.mock.calls.length).toBe(callsBeforeAbort);

        const midAbort: AbortController = new AbortController();
        requestSpy.mockImplementationOnce((): RequestUrlResponsePromise => {
            midAbort.abort();
            return createMockResponse(207, "");
        });
        await expect(
            ncClient.listDirectories("", midAbort.signal)
        ).rejects.toBeInstanceOf(SyncCancelledError);
    });

    it("probes Nextcloud storage quota via capability-gated getQuota() with zero retries and graceful fallbacks", async () => {
        const requestSpy = vi.spyOn(obsidian, "requestUrl");

        // 1. Standard WebDAV target skips network call completely
        const davClient: WebDavClient = new WebDavClient(
            {
                ...DEFAULT_TEST_SETTINGS,
                target: "webdav",
                url: "https://dav.example.com/dav"
            },
            0
        );
        const davQuota: RemoteQuotaInfo | null = await davClient.getQuota();
        expect(davQuota).toBeNull();
        expect(requestSpy).not.toHaveBeenCalled();

        // 2. Nextcloud target sends Depth: 0 PROPFIND to rootUrl with RFC 4331 properties
        const ncClient: WebDavClient = new WebDavClient(
            {
                ...DEFAULT_TEST_SETTINGS,
                remoteBaseDir: ""
            },
            0
        );
        requestSpy.mockReturnValueOnce(
            createMockResponse(
                207,
                `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/</d:href>
        <d:propstat>
            <d:prop>
                <d:resourcetype><d:collection/></d:resourcetype>
                <d:quota-available-bytes>1073741824</d:quota-available-bytes>
                <d:quota-used-bytes>52428800</d:quota-used-bytes>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`
            )
        );
        const quota: RemoteQuotaInfo | null = await ncClient.getQuota();
        expect(quota).toEqual({
            availableBytes: 1073741824,
            usedBytes: 52428800
        });
        const quotaParam: RequestUrlParam | undefined = requestSpy.mock.calls[0]?.[0] as
            | RequestUrlParam
            | undefined;
        expect(quotaParam?.method).toBe("PROPFIND");
        expect(quotaParam?.url).toBe(
            "https://cloud.example.com/remote.php/dav/files/alice/"
        );
        expect(quotaParam?.headers?.["Depth"]).toBe("0");
        expect(String(quotaParam?.body ?? "")).toContain(
            "<d:quota-available-bytes/>"
        );
        expect(String(quotaParam?.body ?? "")).toContain(
            "<d:quota-used-bytes/>"
        );

        requestSpy.mockReturnValueOnce(
            createMockResponse(
                200,
                `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/</d:href>
        <d:propstat>
            <d:prop>
                <d:quota-available-bytes>512</d:quota-available-bytes>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`
            )
        );
        expect(await ncClient.getQuota()).toEqual({
            availableBytes: 512,
            usedBytes: null
        });

        // 3. Returns null gracefully on non-207/200 without retrying (maxRetries: 0), empty body, or missing quota properties; network errors fail in 1 attempt
        const callsBefore503: number = requestSpy.mock.calls.length;
        requestSpy.mockReturnValueOnce(createMockResponse(503));
        expect(await ncClient.getQuota()).toBeNull();
        expect(requestSpy.mock.calls.length - callsBefore503).toBe(1);

        const callsBeforeNetErr: number = requestSpy.mock.calls.length;
        requestSpy.mockRejectedValueOnce(new Error("Network offline"));
        await expect(ncClient.getQuota()).rejects.toThrow("Network offline");
        expect(requestSpy.mock.calls.length - callsBeforeNetErr).toBe(1);

        requestSpy.mockReturnValueOnce(createMockResponse(404));
        expect(await ncClient.getQuota()).toBeNull();

        requestSpy.mockReturnValueOnce(createMockResponse(207, "   "));
        expect(await ncClient.getQuota()).toBeNull();

        requestSpy.mockReturnValueOnce(
            createMockResponse(
                207,
                `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`
            )
        );
        expect(await ncClient.getQuota()).toBeNull();

        // 4. Propagates SyncCancelledError on pre-aborted or mid-request abort
        const preAborted: AbortController = new AbortController();
        preAborted.abort();
        const callsBeforePreAbort: number = requestSpy.mock.calls.length;
        await expect(
            ncClient.getQuota(preAborted.signal)
        ).rejects.toBeInstanceOf(SyncCancelledError);
        expect(requestSpy.mock.calls.length).toBe(callsBeforePreAbort);

        const midAbort: AbortController = new AbortController();
        requestSpy.mockImplementationOnce((): RequestUrlResponsePromise => {
            midAbort.abort();
            return createMockResponse(207, "");
        });
        await expect(
            ncClient.getQuota(midAbort.signal)
        ).rejects.toBeInstanceOf(SyncCancelledError);
    });

    it("sends oc:fileid in PROPFIND and preserves remoteFileId on Nextcloud while omitting oc: on standard WebDAV", async () => {
        const requestSpy = vi.spyOn(obsidian, "requestUrl");

        // 1. Nextcloud client sends <oc:fileid/> and extracts remoteFileId across listDirectory, walkRemote (including pruned descendants), and statRemote
        const ncClient: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 0);
        const ncRootXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/</d:href>
        <d:propstat>
            <d:prop>
                <d:getetag>"root-etag"</d:getetag>
                <d:resourcetype><d:collection/></d:resourcetype>
                <oc:fileid>10</oc:fileid>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/Notes/</d:href>
        <d:propstat>
            <d:prop>
                <d:getetag>"notes-etag"</d:getetag>
                <d:resourcetype><d:collection/></d:resourcetype>
                <oc:fileid>11</oc:fileid>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/readme.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getlastmodified>Mon, 14 Oct 2026 10:00:00 GMT</d:getlastmodified>
                <d:getcontentlength>12</d:getcontentlength>
                <d:getetag>"etag-readme"</d:getetag>
                <d:resourcetype/>
                <oc:fileid>101</oc:fileid>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        requestSpy.mockReturnValueOnce(createMockResponse(207, ncRootXml));
        const listed: RemoteItem[] = await ncClient.listDirectory("");
        const listReq: RequestUrlParam = requestSpy.mock.calls[0]?.[0] as RequestUrlParam;
        expect(String(listReq.body ?? "")).toContain('xmlns:oc="http://owncloud.org/ns"');
        expect(String(listReq.body ?? "")).toContain("<oc:fileid/>");
        expect(listed.find((i: RemoteItem) => i.path === "readme.md")?.remoteFileId).toBe("101");
        expect(listed.find((i: RemoteItem) => i.path === "Notes")?.remoteFileId).toBeUndefined();

        // walkRemote with ETag pruning preserves sanitized remoteFileId on pruned files and omits invalid/dir IDs
        requestSpy.mockReturnValueOnce(createMockResponse(207, ncRootXml));
        const walked: RemoteItem[] = await ncClient.walkRemote({
            canPruneDirectory: (dir: RemoteItem): RemoteItem[] | null =>
                dir.path === "Notes"
                    ? [
                          {
                              etag: "etag-sub",
                              href: "",
                              isDirectory: true,
                              mtime: 1000,
                              path: "Notes/Sub",
                              remoteFileId: "dir-should-drop",
                              size: 0
                          },
                          {
                              etag: "etag-pruned",
                              href: "",
                              isDirectory: false,
                              mtime: 2000,
                              path: "Notes/pruned.md",
                              remoteFileId: "  202  ",
                              size: 30
                          },
                          {
                              etag: "etag-bad-id",
                              href: "",
                              isDirectory: false,
                              mtime: 2000,
                              path: "Notes/badid.md",
                              remoteFileId: "../invalid",
                              size: 10
                          }
                      ]
                    : null
        });
        expect(walked.find((i: RemoteItem) => i.path === "readme.md")?.remoteFileId).toBe("101");
        expect(walked.find((i: RemoteItem) => i.path === "Notes/pruned.md")?.remoteFileId).toBe("202");
        expect(walked.find((i: RemoteItem) => i.path === "Notes/Sub")?.remoteFileId).toBeUndefined();
        expect(walked.find((i: RemoteItem) => i.path === "Notes/badid.md")?.remoteFileId).toBeUndefined();

        // statRemote populates remoteFileId on Nextcloud
        const ncStatXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/readme.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getcontentlength>12</d:getcontentlength>
                <d:getetag>"etag-readme"</d:getetag>
                <d:resourcetype/>
                <oc:fileid>101</oc:fileid>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        requestSpy.mockReturnValueOnce(createMockResponse(207, ncStatXml));
        const statted: RemoteItem | null = await ncClient.statRemote("readme.md");
        expect(statted?.remoteFileId).toBe("101");

        // 2. Standard WebDAV client omits oc: from PROPFIND and never populates remoteFileId
        const davClient: WebDavClient = new WebDavClient(
            {
                ...DEFAULT_TEST_SETTINGS,
                remoteBaseDir: "Vault",
                target: "webdav",
                url: "https://dav.example.com/dav"
            },
            0
        );
        const davXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">
    <d:response>
        <d:href>/dav/Vault/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/dav/Vault/readme.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getcontentlength>12</d:getcontentlength>
                <d:getetag>"etag-dav"</d:getetag>
                <d:resourcetype/>
                <oc:fileid>999</oc:fileid>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        const callsBeforeDav: number = requestSpy.mock.calls.length;
        requestSpy.mockReturnValueOnce(createMockResponse(207, davXml));
        const davItems: RemoteItem[] = await davClient.listDirectory("");
        const davListReq: RequestUrlParam = requestSpy.mock.calls[callsBeforeDav]?.[0] as RequestUrlParam;
        expect(String(davListReq.body ?? "")).not.toContain("oc:");
        expect(davItems[0]?.remoteFileId).toBeUndefined();

        requestSpy.mockReturnValueOnce(createMockResponse(207, davXml));
        const davStat: RemoteItem | null = await davClient.statRemote("readme.md");
        expect(davStat?.remoteFileId).toBeUndefined();
    });

    it("rejects walkRemote() with zero extra requests when the root PROPFIND returns a non-directory self entry", async () => {
        const requestSpy = vi.spyOn(obsidian, "requestUrl");
        const client: WebDavClient = new WebDavClient(
            {
                ...DEFAULT_TEST_SETTINGS,
                remoteBaseDir: "Vault/NotADir"
            },
            0
        );
        const fileRootXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/NotADir</d:href>
        <d:propstat>
            <d:prop>
                <d:getcontentlength>42</d:getcontentlength>
                <d:getetag>"etag-file-root"</d:getetag>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        // 1. End-to-end WebDavClient.walkRemote() rejects non-directory root XML after single PROPFIND
        requestSpy.mockReturnValueOnce(createMockResponse(207, fileRootXml));
        await expect(client.walkRemote()).rejects.toThrow(
            "Invalid WebDAV XML response: queried path is not a directory"
        );
        expect(requestSpy).toHaveBeenCalledTimes(1);

        // 2. Direct walkRemote() defense-in-depth rejects non-directory self on root batch (unpruned & pruned)
        const listDirectoryWithSelf = vi.fn().mockResolvedValue({
            items: [],
            self: {
                etag: "etag-file-root",
                href: "https://cloud.example.com/remote.php/dav/files/alice/Vault/NotADir",
                isDirectory: false,
                mtime: 1000,
                path: "",
                size: 42
            }
        });
        const walkCtx: WebDavWalkContext = {
            buildResourceUrl: (path: string): string =>
                `https://cloud.example.com/remote.php/dav/files/alice/Vault/NotADir/${path}`,
            configDir: ".obsidian",
            configDirLower: ".obsidian",
            expectedOrigin: "https://cloud.example.com",
            listDirectoryWithSelf
        };

        await expect(walkRemote(walkCtx)).rejects.toThrow(
            'WebDAV PROPFIND "" failed (remote path is not a directory)'
        );
        expect(listDirectoryWithSelf).toHaveBeenCalledTimes(1);

        const onFullWalkFallback = vi.fn();
        await expect(
            walkRemote(walkCtx, {
                canPruneDirectory: (): RemoteItem[] | null => null,
                onFullWalkFallback
            })
        ).rejects.toThrow(
            'WebDAV PROPFIND "" failed (remote path is not a directory)'
        );
        expect(listDirectoryWithSelf).toHaveBeenCalledTimes(2);
        expect(onFullWalkFallback).not.toHaveBeenCalled();
    });

    it("supports opt-in config sync in WebDavClient and walkRemote while enforcing hard-denylist, root protection, and remoteBaseDir/listDirectories exclusions", async () => {
        const requestSpy = vi.spyOn(obsidian, "requestUrl");
        const appearanceOnly: ConfigSyncOptions = {
            syncConfigAppearance: true,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false
        };
        const allEnabled: ConfigSyncOptions = {
            syncConfigAppearance: true,
            syncConfigCoreSettings: true,
            syncConfigPluginList: true
        };
        const client: WebDavClient = new WebDavClient(
            {
                ...DEFAULT_TEST_SETTINGS,
                remoteBaseDir: "Vault"
            },
            0,
            ".obsidian",
            appearanceOnly
        );

        // 1. remoteBaseDir and listDirectories strictly exclude <configDir> even when config sync is enabled
        const badBaseClient: WebDavClient = new WebDavClient(
            {
                ...DEFAULT_TEST_SETTINGS,
                remoteBaseDir: ".obsidian"
            },
            0,
            ".obsidian",
            allEnabled
        );
        await expect(badBaseClient.probeConnection()).rejects.toThrow(
            "WebDAV remoteBaseDir refused on excluded path: .obsidian"
        );
        await expect(client.listDirectories(".obsidian")).rejects.toThrow(
            "WebDAV PROPFIND refused on excluded path: .obsidian"
        );
        const rootBrowseXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/.obsidian/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Notes/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        requestSpy.mockReturnValueOnce(createMockResponse(207, rootBrowseXml));
        const browsedDirs: RemoteItem[] = await client.listDirectories("");
        expect(browsedDirs.map((dir: RemoteItem) => dir.path)).toEqual([
            "Notes"
        ]);

        // 2. Allowlisted config paths succeed for MKCOL, PUT, GET, PROPFIND, MOVE, and DELETE
        const payload: ArrayBuffer = new TextEncoder().encode(
            '{"accentColor":"#fff"}'
        ).buffer;
        requestSpy.mockReturnValueOnce(createMockResponse(201));
        await client.createDirectory(".obsidian/snippets");
        requestSpy.mockReturnValueOnce(
            createMockResponse(201, "", { etag: '"etag-app"' })
        );
        const uploaded: RemoteItem = await client.uploadFile(
            ".obsidian/appearance.json",
            payload,
            1_700_000_000_000
        );
        expect(uploaded.path).toBe(".obsidian/appearance.json");
        requestSpy.mockReturnValueOnce(
            createMockResponse(200, "", { etag: '"etag-app"' }, payload)
        );
        const downloaded: ArrayBuffer = await client.downloadFile(
            ".obsidian/appearance.json"
        );
        expect(downloaded.byteLength).toBe(payload.byteLength);
        requestSpy.mockReturnValueOnce(createMockResponse(201));
        expect(
            await client.moveItem(
                ".obsidian/snippets/a.css",
                ".obsidian/snippets/b.css",
                false
            )
        ).toBe(true);
        requestSpy.mockReturnValueOnce(createMockResponse(204));
        await client.deleteItem(
            ".obsidian/snippets/b.css",
            false,
            undefined,
            "etag-css"
        );

        // 3. Hard-denied and disabled-category paths are refused without network requests
        const callsBeforeRefusals: number = requestSpy.mock.calls.length;
        for (const denied of [
            ".obsidian/plugins/vaultdav/data.json",
            ".obsidian/workspace.json",
            ".obsidian/hotkeys.json",
            ".obsidian/community-plugins.json"
        ]) {
            await expect(client.uploadFile(denied, payload, 1000)).rejects.toThrow(
                "refused on excluded path"
            );
            await expect(client.downloadFile(denied)).rejects.toThrow(
                "refused on excluded path"
            );
            await expect(client.deleteItem(denied, false)).rejects.toThrow(
                "refused on excluded path"
            );
        }
        // Protected <configDir> root refuses directory DELETE and MOVE
        await expect(client.deleteItem(".obsidian", true)).rejects.toThrow(
            "protected configuration directory"
        );
        await expect(
            client.moveItem(".obsidian", "MovedConfig", true)
        ).rejects.toThrow("protected configuration directory");
        await expect(
            client.moveItem("OtherDir", ".obsidian", true)
        ).rejects.toThrow("protected configuration directory");

        // Nested configDir ancestor also refuses directory DELETE and MOVE
        const nestedClient: WebDavClient = new WebDavClient(
            {
                ...DEFAULT_TEST_SETTINGS,
                remoteBaseDir: "Vault"
            },
            0,
            "configs/obsidian",
            appearanceOnly
        );
        await expect(nestedClient.deleteItem("configs", true)).rejects.toThrow(
            "protected configuration directory"
        );
        await expect(
            nestedClient.moveItem("configs", "configs-new", true)
        ).rejects.toThrow("protected configuration directory");
        expect(requestSpy).toHaveBeenCalledTimes(callsBeforeRefusals);

        // 4. walkRemote traverses allowlisted <configDir> entries, filters hard-denied entries, and warns only on invalid allowlisted paths
        const walkRootXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype><d:getetag>"root-etag"</d:getetag></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/.obsidian/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype><d:getetag>"cfg-etag"</d:getetag></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        const walkConfigXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/.obsidian/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype><d:getetag>"cfg-etag"</d:getetag></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/.obsidian/appearance.json</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/><d:getetag>"app-etag"</d:getetag><d:getcontentlength>12</d:getcontentlength></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/.obsidian/workspace.json</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/><d:getetag>"ws-etag"</d:getetag><d:getcontentlength>12</d:getcontentlength></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/.obsidian/plugins/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype><d:getetag>"plg-etag"</d:getetag></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/.obsidian/snippets/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype><d:getetag>"snip-etag"</d:getetag></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        const walkSnippetsXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/.obsidian/snippets/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype><d:getetag>"snip-etag"</d:getetag></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/.obsidian/snippets/custom.css</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/><d:getetag>"css-etag"</d:getetag><d:getcontentlength>20</d:getcontentlength></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/.obsidian/snippets/bad%3Afile.css</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        requestSpy
            .mockReturnValueOnce(createMockResponse(207, walkRootXml))
            .mockReturnValueOnce(createMockResponse(207, walkConfigXml))
            .mockReturnValueOnce(createMockResponse(207, walkSnippetsXml));
        const walkWarnings: SyncLogEvent[] = [];
        const walked: RemoteItem[] = await client.walkRemote({
            warnings: walkWarnings
        });
        expect(walked.map((item: RemoteItem) => item.path)).toEqual([
            ".obsidian",
            ".obsidian/appearance.json",
            ".obsidian/snippets",
            ".obsidian/snippets/custom.css"
        ]);
        expect(walkWarnings).toHaveLength(1);
        expect(walkWarnings[0]?.message).toContain(
            ".obsidian/snippets/bad:file.css"
        );
    });

    it("refuses file-typed DELETE, MOVE, PUT, and GET against protected <configDir> roots and nested ancestors", async () => {
        const requestSpy = vi.spyOn(obsidian, "requestUrl");
        const appearanceOnly: ConfigSyncOptions = {
            syncConfigAppearance: true,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false
        };
        const payload: ArrayBuffer = new TextEncoder().encode("x").buffer;
        const client: WebDavClient = new WebDavClient(
            {
                ...DEFAULT_TEST_SETTINGS,
                remoteBaseDir: "Vault"
            },
            0,
            ".obsidian",
            appearanceOnly
        );
        const nestedClient: WebDavClient = new WebDavClient(
            {
                ...DEFAULT_TEST_SETTINGS,
                remoteBaseDir: "Vault"
            },
            0,
            "configs/obsidian",
            appearanceOnly
        );

        await expect(
            client.deleteItem(".obsidian", false, undefined, "etag-cfg")
        ).rejects.toThrow("protected configuration directory");
        await expect(
            client.moveItem(".obsidian", "MovedConfig", false)
        ).rejects.toThrow("protected configuration directory");
        await expect(
            client.moveItem("Notes/a.md", ".obsidian", false)
        ).rejects.toThrow("protected configuration directory");
        await expect(
            client.uploadFile(".obsidian", payload, 1_700_000_000_000)
        ).rejects.toThrow("protected configuration directory");
        await expect(
            client.uploadFileChunked(".obsidian", payload, 1_700_000_000_000)
        ).rejects.toThrow("protected configuration directory");
        await expect(client.downloadFile(".obsidian")).rejects.toThrow(
            "protected configuration directory"
        );
        await expect(
            client.downloadFileChunked(".obsidian", 16)
        ).rejects.toThrow("protected configuration directory");

        await expect(
            nestedClient.deleteItem("configs", false, undefined, "etag-root")
        ).rejects.toThrow("protected configuration directory");
        await expect(
            nestedClient.moveItem("configs", "configs-new", false)
        ).rejects.toThrow("protected configuration directory");
        await expect(
            nestedClient.uploadFile("configs", payload, 1_700_000_000_000)
        ).rejects.toThrow("protected configuration directory");
        await expect(nestedClient.downloadFile("configs")).rejects.toThrow(
            "protected configuration directory"
        );
        expect(requestSpy).not.toHaveBeenCalled();
    });

    it("fails closed on createDirectory 405 missing stat, ensureRemoteBaseDir unverified folder, getRemoteTarget validation, and independent retryOnTimeout/retryOnNetworkError", async () => {
        const requestSpy = vi.spyOn(obsidian, "requestUrl");
        const client: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 0);

        // 1. createDirectory throws 405 when follow-up statRemote returns null (404)
        requestSpy
            .mockImplementationOnce((): RequestUrlResponsePromise => createMockResponse(405))
            .mockImplementationOnce((): RequestUrlResponsePromise => createMockResponse(404));
        await expect(client.createDirectory("MissingDir")).rejects.toThrow(
            "WebDAV MKCOL MissingDir failed (HTTP 405)"
        );

        // 2. ensureRemoteBaseDir fails closed when PROPFIND 207 has no matching folder entry
        requestSpy.mockImplementationOnce((): RequestUrlResponsePromise =>
            createMockResponse(207, '<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"/>')
        );
        await expect(client.ensureRemoteBaseDir()).rejects.toThrow(
            "WebDAV PROPFIND Vault failed (remote folder could not be verified)"
        );

        // 3. getRemoteTarget validates remoteBaseDir (rejects empty and excluded base dirs)
        const emptyBaseClient: WebDavClient = new WebDavClient(
            { ...DEFAULT_TEST_SETTINGS, remoteBaseDir: "" },
            0
        );
        expect(() => emptyBaseClient.getRemoteTarget()).toThrow(
            "WebDAV remoteBaseDir must not be empty"
        );
        const excludedBaseClient: WebDavClient = new WebDavClient(
            { ...DEFAULT_TEST_SETTINGS, remoteBaseDir: ".git" },
            0
        );
        expect(() => excludedBaseClient.getRemoteTarget()).toThrow(
            /excluded path/i
        );

        // 4. retryOnTimeout governs WebDavTimeoutError independently of retryOnNetworkError
        let timeoutAttempts: number = 0;
        requestSpy.mockImplementation((): RequestUrlResponsePromise => {
            timeoutAttempts += 1;
            if (timeoutAttempts === 1) {
                return Promise.reject(
                    new Error("WebDAV GET a.md timed out after 100ms")
                ) as unknown as RequestUrlResponsePromise;
            }
            return createMockResponse(200, "ok");
        });
        const timeoutResp: RequestUrlResponse = await client.requestWithRetry(
            {
                maxRetries: 1,
                method: "GET",
                path: "a.md",
                retryOnNetworkError: false,
                retryOnTimeout: true
            },
            false
        );
        expect(timeoutResp.status).toBe(200);
        expect(timeoutAttempts).toBe(2);

        let networkAttempts: number = 0;
        requestSpy.mockImplementation((): RequestUrlResponsePromise => {
            networkAttempts += 1;
            if (networkAttempts === 1) {
                return Promise.reject(
                    new Error("ECONNRESET")
                ) as unknown as RequestUrlResponsePromise;
            }
            return createMockResponse(200, "ok");
        });
        const netResp: RequestUrlResponse = await client.requestWithRetry(
            {
                maxRetries: 1,
                method: "GET",
                path: "a.md",
                retryOnNetworkError: true,
                retryOnTimeout: false
            },
            false
        );
        expect(netResp.status).toBe(200);
        expect(networkAttempts).toBe(2);
    });

    it("hardens request URL origin/query/hash/control checks, header sanitization, and conditional If-Match on moveItem", async () => {
        const requestSpy = vi.spyOn(obsidian, "requestUrl");
        const client: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 0);

        // 1. assertUrlMatchesOrigin rejects control chars, backslashes, raw @, query, and hash
        const badUrls: ReadonlyArray<string> = [
            "https://cloud.example.com/remote.php/dav/files/alice/Vault/a\n.md",
            "https://cloud.example.com/remote.php/dav/files/alice/Vault/a\\b.md",
            "https://@cloud.example.com/remote.php/dav/files/alice/Vault/a.md",
            "https://cloud.example.com/remote.php/dav/files/alice/Vault/a.md?x=1",
            "https://cloud.example.com/remote.php/dav/files/alice/Vault/a.md#frag"
        ];
        for (const badUrl of badUrls) {
            await expect(
                client.requestWithRetry({ method: "GET", path: "a.md" }, false, badUrl),
                `expected rejection for urlOverride=${badUrl}`
            ).rejects.toThrow();
        }
        expect(requestSpy).not.toHaveBeenCalled();

        // 2. buildRequestHeaders rejects control chars and strips prototype/canonical-override keys
        await expect(
            client.requestWithRetry(
                { headers: { "X-Bad": "val\r\nX-Injected: 1" }, method: "GET", path: "a.md" },
                false
            )
        ).rejects.toThrow(/header/i);
        await expect(
            client.requestWithRetry(
                { headers: { "X-Bad\nKey": "val" }, method: "GET", path: "a.md" },
                false
            )
        ).rejects.toThrow(/header/i);

        const maliciousHeaders: Record<string, string> = {};
        Object.defineProperty(maliciousHeaders, "__proto__", {
            configurable: true,
            enumerable: true,
            value: "polluted",
            writable: true
        });
        Object.defineProperty(maliciousHeaders, "constructor", {
            configurable: true,
            enumerable: true,
            value: "polluted",
            writable: true
        });
        Object.defineProperty(maliciousHeaders, "prototype", {
            configurable: true,
            enumerable: true,
            value: "polluted",
            writable: true
        });
        maliciousHeaders["cache-control"] = "public, max-age=999";
        maliciousHeaders["depth"] = "infinity";
        maliciousHeaders["authorization"] = "Basic ZmFrZQ==";
        maliciousHeaders["X-Keep"] = "ok";

        let capturedHeaders: Record<string, string> | undefined = undefined;
        requestSpy.mockImplementationOnce(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam = typeof req === "string" ? { url: req } : req;
                capturedHeaders = param.headers;
                return createMockResponse(207);
            }
        );
        await client.requestWithRetry(
            { depth: "1", headers: maliciousHeaders, method: "PROPFIND", path: "" },
            true
        );
        expect(capturedHeaders?.["Cache-Control"]).toBe("no-cache");
        expect(capturedHeaders?.["cache-control"]).toBeUndefined();
        expect(capturedHeaders?.["Depth"]).toBe("1");
        expect(capturedHeaders?.["depth"]).toBeUndefined();
        expect(capturedHeaders?.["authorization"]).toBeUndefined();
        expect(Object.hasOwn(capturedHeaders ?? {}, "__proto__")).toBe(false);
        expect(Object.hasOwn(capturedHeaders ?? {}, "constructor")).toBe(false);
        expect(Object.hasOwn(capturedHeaders ?? {}, "prototype")).toBe(false);
        expect(capturedHeaders?.["X-Keep"]).toBe("ok");

        // 3. moveItem attaches If-Match for strong file ETags only, skips weak/dir ETags, and maps 412 -> false
        const moveHeadersList: Array<Record<string, string> | undefined> = [];
        requestSpy
            .mockImplementationOnce((req: RequestUrlParam | string): RequestUrlResponsePromise => {
                moveHeadersList.push(typeof req === "string" ? undefined : req.headers);
                return createMockResponse(201);
            })
            .mockImplementationOnce((req: RequestUrlParam | string): RequestUrlResponsePromise => {
                moveHeadersList.push(typeof req === "string" ? undefined : req.headers);
                return createMockResponse(412);
            })
            .mockImplementationOnce((req: RequestUrlParam | string): RequestUrlResponsePromise => {
                moveHeadersList.push(typeof req === "string" ? undefined : req.headers);
                return createMockResponse(201);
            })
            .mockImplementationOnce((req: RequestUrlParam | string): RequestUrlResponsePromise => {
                moveHeadersList.push(typeof req === "string" ? undefined : req.headers);
                return createMockResponse(201);
            })
            .mockImplementationOnce((req: RequestUrlParam | string): RequestUrlResponsePromise => {
                moveHeadersList.push(typeof req === "string" ? undefined : req.headers);
                return createMockResponse(201);
            });

        expect(await client.moveItem("a.md", "b.md", false, undefined, "strong-1", false)).toBe(true);
        expect(await client.moveItem("a.md", "b.md", false, undefined, '"strong-2"')).toBe(false);
        expect(await client.moveItem("a.md", "b.md", false, undefined, "weak-1", true)).toBe(true);
        expect(await client.moveItem("a.md", "b.md", false, undefined, 'W/"weak-2"')).toBe(true);
        expect(await client.moveItem("DirA", "DirB", true, undefined, "strong-dir", false)).toBe(true);

        expect(moveHeadersList[0]?.["If-Match"]).toBe('"strong-1"');
        expect(moveHeadersList[1]?.["If-Match"]).toBe('"strong-2"');
        expect(moveHeadersList[2]?.["If-Match"]).toBeUndefined();
        expect(moveHeadersList[3]?.["If-Match"]).toBeUndefined();
        expect(moveHeadersList[4]?.["If-Match"]).toBeUndefined();
    });

    it("hardens downloadFileChunked with If-Range, weak-ETag multi-chunk rejection, strict Content-Range total, and MAX_DOWNLOAD_CHUNKS bound", async () => {
        const requestSpy = vi.spyOn(obsidian, "requestUrl");
        const smallChunkClient: WebDavClient = new WebDavClient(
            {
                ...DEFAULT_TEST_SETTINGS,
                chunkSizeMB: 4 / (1024 * 1024)
            },
            0
        );

        // 1. Multi-chunk download sends If-Range when strong ETag is known (either passed or learned on chunk 0)
        const capturedIfRanges: Array<string | undefined> = [];
        requestSpy.mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam = typeof req === "string" ? { url: req } : req;
                capturedIfRanges.push(param.headers?.["If-Range"]);
                const range: string = param.headers?.["Range"] ?? "";
                if (range === "bytes=0-3") {
                    return createMockResponse(
                        206,
                        "",
                        { "Content-Range": "bytes 0-3/8", ETag: '"strong-v1"' },
                        new Uint8Array([1, 2, 3, 4]).buffer
                    );
                }
                return createMockResponse(
                    206,
                    "",
                    { "Content-Range": "bytes 4-7/8", ETag: '"strong-v1"' },
                    new Uint8Array([5, 6, 7, 8]).buffer
                );
            }
        );
        const downloaded: ArrayBuffer = await smallChunkClient.downloadFileChunked(
            "Notes/IfRange.bin",
            8
        );
        expect(new Uint8Array(downloaded)).toEqual(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
        expect(capturedIfRanges).toEqual([undefined, '"strong-v1"']);

        // 1b. Strong expectedEtag sends If-Range starting from chunk 0; weak expectedEtag omits If-Range on single-chunk 206
        const passedEtagIfRanges: Array<string | undefined> = [];
        requestSpy.mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam = typeof req === "string" ? { url: req } : req;
                passedEtagIfRanges.push(param.headers?.["If-Range"]);
                const range: string = param.headers?.["Range"] ?? "";
                return range === "bytes=0-3"
                    ? createMockResponse(
                          206,
                          "",
                          { "Content-Range": "bytes 0-3/8", ETag: '"pre-known"' },
                          new Uint8Array([1, 2, 3, 4]).buffer
                      )
                    : createMockResponse(
                          206,
                          "",
                          { "Content-Range": "bytes 4-7/8", ETag: '"pre-known"' },
                          new Uint8Array([5, 6, 7, 8]).buffer
                      );
            }
        );
        await smallChunkClient.downloadFileChunked("Notes/PreKnown.bin", 8, undefined, '"pre-known"');
        expect(passedEtagIfRanges).toEqual(['"pre-known"', '"pre-known"']);

        let weakSingleIfRange: string | undefined = "sentinel";
        requestSpy.mockImplementationOnce(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam = typeof req === "string" ? { url: req } : req;
                weakSingleIfRange = param.headers?.["If-Range"];
                return createMockResponse(
                    206,
                    "",
                    { "Content-Range": "bytes 0-3/4", ETag: 'W/"weak-single"' },
                    new Uint8Array([9, 8, 7, 6]).buffer
                );
            }
        );
        const weakSingleBuf: ArrayBuffer = await smallChunkClient.downloadFileChunked(
            "Notes/WeakSingle.bin",
            4,
            undefined,
            'W/"weak-single"'
        );
        expect(weakSingleIfRange).toBeUndefined();
        expect(new Uint8Array(weakSingleBuf)).toEqual(new Uint8Array([9, 8, 7, 6]));

        // 2. Rejects multi-chunk 206 with weak ETag
        requestSpy.mockImplementationOnce((): RequestUrlResponsePromise =>
            createMockResponse(
                206,
                "",
                { "Content-Range": "bytes 0-3/8", ETag: 'W/"weak-chunk"' },
                new Uint8Array([1, 2, 3, 4]).buffer
            )
        );
        await expect(
            smallChunkClient.downloadFileChunked("Notes/WeakMulti.bin", 8)
        ).rejects.toThrow(/weak ETag/i);

        // 3. Rejects Content-Range with wildcard total ("*") on 206 chunked download
        requestSpy.mockImplementationOnce((): RequestUrlResponsePromise =>
            createMockResponse(
                206,
                "",
                { "Content-Range": "bytes 0-3/*", ETag: '"strong-star"' },
                new Uint8Array([1, 2, 3, 4]).buffer
            )
        );
        await expect(
            smallChunkClient.downloadFileChunked("Notes/WildcardTotal.bin", 8)
        ).rejects.toThrow(/Content-Range/i);

        // 4. Rejects excessive chunk count (> 4096 chunks) before making any network requests
        requestSpy.mockClear();
        await expect(
            smallChunkClient.downloadFileChunked("Notes/TooManyChunks.bin", 4 * 4097)
        ).rejects.toThrow(/chunk count/i);
        expect(requestSpy).not.toHaveBeenCalled();
    });

    it("rejects weak collection ETags in walkRemote pruning, records sanitized case-collision warnings, and halts bounded BFS waves on maxItems", async () => {
        const requestSpy = vi.spyOn(obsidian, "requestUrl");
        const client: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 0);

        // 1. Weak root collection ETag triggers onFullWalkFallback and disables pruning
        const fallbackSpy = vi.fn();
        const pruneSpy = vi.fn((): RemoteItem[] | null => []);
        requestSpy
            .mockImplementationOnce((): RequestUrlResponsePromise =>
                createMockResponse(
                    207,
                    `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/</d:href>
        <d:propstat>
            <d:prop><d:getetag>W/"weak-root"</d:getetag><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/Sub/</d:href>
        <d:propstat>
            <d:prop><d:getetag>"strong-sub"</d:getetag><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`
                )
            )
            .mockImplementationOnce((): RequestUrlResponsePromise =>
                createMockResponse(
                    207,
                    `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/Sub/</d:href>
        <d:propstat>
            <d:prop><d:getetag>"strong-sub"</d:getetag><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`
                )
            );
        await client.walkRemote({
            canPruneDirectory: pruneSpy,
            onFullWalkFallback: fallbackSpy
        });
        expect(fallbackSpy).toHaveBeenCalledTimes(1);
        expect(pruneSpy).not.toHaveBeenCalled();

        // 2. Weak subdirectory collection ETag skips canPruneDirectory and descends into that directory
        const weakDirFallback = vi.fn();
        const weakDirPrune = vi.fn((): RemoteItem[] | null => []);
        requestSpy
            .mockImplementationOnce((): RequestUrlResponsePromise =>
                createMockResponse(
                    207,
                    `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/</d:href>
        <d:propstat>
            <d:prop><d:getetag>"strong-root"</d:getetag><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/WeakDir/</d:href>
        <d:propstat>
            <d:prop><d:getetag>W/"weak-dir"</d:getetag><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`
                )
            )
            .mockImplementationOnce((): RequestUrlResponsePromise =>
                createMockResponse(
                    207,
                    `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/WeakDir/</d:href>
        <d:propstat>
            <d:prop><d:getetag>W/"weak-dir"</d:getetag><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/WeakDir/inside.md</d:href>
        <d:propstat>
            <d:prop><d:getetag>"f1"</d:getetag><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`
                )
            );
        const weakDirWalk: RemoteItem[] = await client.walkRemote({
            canPruneDirectory: weakDirPrune,
            onFullWalkFallback: weakDirFallback
        });
        expect(weakDirFallback).not.toHaveBeenCalled();
        expect(weakDirPrune).not.toHaveBeenCalled();
        expect(weakDirWalk.map((item: RemoteItem) => item.path)).toEqual([
            "WeakDir",
            "WeakDir/inside.md"
        ]);

        // 3. Case-collision skip records sanitized warning into options.warnings
        const warnSpy = vi.spyOn(log, "warn").mockImplementation((): void => undefined);
        try {
            requestSpy.mockImplementationOnce((): RequestUrlResponsePromise =>
                createMockResponse(
                    207,
                    `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/Note.md</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SubVault/note.md</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`
                )
            );
            const collisionWarnings: SyncLogEvent[] = [];
            await client.walkRemote({ warnings: collisionWarnings });
            expect(collisionWarnings).toEqual([
                {
                    isDirectory: false,
                    kind: "warning",
                    message: "Skipping case-colliding remote path: note.md (collides with Note.md)"
                }
            ]);
        } finally {
            warnSpy.mockRestore();
        }

        // 4. Bounded BFS waves halt immediately after first wave overflows maxItems
        const fetchedUrls: string[] = [];
        const rootDirEntries: string[] = [];
        for (let i: number = 0; i < 40; i += 1) {
            rootDirEntries.push(
                `<d:response><d:href>/remote.php/dav/files/alice/Vault/SubVault/Dir${i}/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
            );
        }
        requestSpy.mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam = typeof req === "string" ? { url: req } : req;
                fetchedUrls.push(param.url);
                if (param.url.endsWith("/Vault/SubVault/")) {
                    return createMockResponse(
                        207,
                        `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/remote.php/dav/files/alice/Vault/SubVault/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>${rootDirEntries.join("")}</d:multistatus>`
                    );
                }
                const dirMatch: RegExpExecArray | null = /\/(Dir\d+)\/$/.exec(param.url);
                const dirName: string = dirMatch?.[1] ?? "Dir0";
                return createMockResponse(
                    207,
                    `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/remote.php/dav/files/alice/Vault/SubVault/${dirName}/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response><d:response><d:href>/remote.php/dav/files/alice/Vault/SubVault/${dirName}/f1.md</d:href><d:propstat><d:prop><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response><d:response><d:href>/remote.php/dav/files/alice/Vault/SubVault/${dirName}/f2.md</d:href><d:propstat><d:prop><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`
                );
            }
        );
        await expect(client.walkRemote({ maxItems: 50 })).rejects.toThrow(
            /maximum limit/i
        );
        // Root (1) + first bounded wave (16) = 17 requests, NOT all 41
        expect(fetchedUrls.length).toBeLessThanOrEqual(17);
    });

    it("sanitizes If-Match ETags to RFC 9110 ASCII etagc and degrades safely in deleteItem, moveItem, and downloadFileChunked", async () => {
        // 1. Direct sanitizeIfMatchEtag RFC 9110 Section 8.8.3 ASCII etagc checks
        expect(sanitizeIfMatchEtag("abc-123!#~")).toBe("abc-123!#~");
        expect(sanitizeIfMatchEtag('"strong_1!#"')).toBe("strong_1!#");
        const invalidEtags: ReadonlyArray<string> = [
            "",
            "*",
            'W/"weak"',
            'w/"weak"',
            "etag✓",
            "etag\u0080",
            "etag\u00ff",
            '"café"',
            "etag with space",
            '"etag space"',
            'a"b',
            "etag\t1",
            "etag\u00001",
            "etag\n1",
            "etag\u007f1"
        ];
        for (const badEtag of invalidEtags) {
            expect(
                sanitizeIfMatchEtag(badEtag),
                `expected sanitizeIfMatchEtag to reject ${JSON.stringify(badEtag)}`
            ).toBe("");
        }

        const requestSpy = vi.spyOn(obsidian, "requestUrl");
        const client: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 0);

        // 2. moveItem omits If-Match and succeeds for non-ASCII and space-containing ETags
        for (const badEtag of ["etag✓", "etag\u0080", "etag with space"]) {
            let capturedIfMatch: string | undefined = "sentinel";
            requestSpy.mockImplementationOnce(
                (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                    const param: RequestUrlParam =
                        typeof req === "string" ? { url: req } : req;
                    capturedIfMatch = param.headers?.["If-Match"];
                    return createMockResponse(201);
                }
            );
            await expect(
                client.moveItem("a.md", "b.md", false, undefined, badEtag, false),
                `moveItem expected safe degrade for ${JSON.stringify(badEtag)}`
            ).resolves.toBe(true);
            expect(capturedIfMatch).toBeUndefined();
        }

        // 3. deleteItem (file and directory) omits If-Match when server returns non-ASCII or space-containing ETags
        for (const badEtag of ["etag✓", "etag with space"]) {
            const fileDeleteHeaders: Array<Record<string, string> | undefined> = [];
            requestSpy
                .mockImplementationOnce((): RequestUrlResponsePromise =>
                    createMockResponse(
                        207,
                        `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/remote.php/dav/files/alice/Vault/SubVault/note.md</d:href><d:propstat><d:prop><d:getetag>"${badEtag}"</d:getetag><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`
                    )
                )
                .mockImplementationOnce(
                    (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                        const param: RequestUrlParam =
                            typeof req === "string" ? { url: req } : req;
                        fileDeleteHeaders.push(param.headers);
                        return createMockResponse(204);
                    }
                );
            await expect(
                client.deleteItem("note.md", false, undefined, `"${badEtag}"`, false),
                `file deleteItem expected safe degrade for ${JSON.stringify(badEtag)}`
            ).resolves.toBeUndefined();
            expect(fileDeleteHeaders).toHaveLength(1);
            expect(fileDeleteHeaders[0]?.["If-Match"]).toBeUndefined();

            const dirDeleteHeaders: Array<Record<string, string> | undefined> = [];
            requestSpy
                .mockImplementationOnce((): RequestUrlResponsePromise =>
                    createMockResponse(
                        207,
                        `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/remote.php/dav/files/alice/Vault/SubVault/EmptyDir/</d:href><d:propstat><d:prop><d:getetag>"${badEtag}"</d:getetag><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`
                    )
                )
                .mockImplementationOnce(
                    (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                        const param: RequestUrlParam =
                            typeof req === "string" ? { url: req } : req;
                        dirDeleteHeaders.push(param.headers);
                        return createMockResponse(204);
                    }
                );
            await expect(
                client.deleteItem("EmptyDir", true),
                `dir deleteItem expected safe degrade for ${JSON.stringify(badEtag)}`
            ).resolves.toBeUndefined();
            expect(dirDeleteHeaders).toHaveLength(1);
            expect(dirDeleteHeaders[0]?.["If-Match"]).toBeUndefined();
        }

        // 4. downloadFileChunked omits If-Range and completes when server returns non-ASCII or space-containing ETags
        const smallChunkClient: WebDavClient = new WebDavClient(
            {
                ...DEFAULT_TEST_SETTINGS,
                chunkSizeMB: 4 / (1024 * 1024)
            },
            0
        );
        for (const badEtag of ["etag✓", "etag\u0080", "etag with space"]) {
            const capturedIfRanges: Array<string | undefined> = [];
            requestSpy.mockImplementation(
                (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                    const param: RequestUrlParam =
                        typeof req === "string" ? { url: req } : req;
                    capturedIfRanges.push(param.headers?.["If-Range"]);
                    const range: string = param.headers?.["Range"] ?? "";
                    if (range === "bytes=0-3") {
                        return createMockResponse(
                            206,
                            "",
                            { "Content-Range": "bytes 0-3/8", ETag: `"${badEtag}"` },
                            new Uint8Array([1, 2, 3, 4]).buffer
                        );
                    }
                    return createMockResponse(
                        206,
                        "",
                        { "Content-Range": "bytes 4-7/8", ETag: `"${badEtag}"` },
                        new Uint8Array([5, 6, 7, 8]).buffer
                    );
                }
            );
            const buf: ArrayBuffer = await smallChunkClient.downloadFileChunked(
                "Notes/BadEtag.bin",
                8,
                undefined,
                `"${badEtag}"`
            );
            expect(
                new Uint8Array(buf),
                `downloadFileChunked expected assembled bytes for ${JSON.stringify(badEtag)}`
            ).toEqual(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
            expect(capturedIfRanges).toEqual([undefined, undefined]);
        }
    });

    it("enforces RFC 9110 header token/value syntax and strict http(s):// trimmed URL validation in requestWithRetry", async () => {
        const requestSpy = vi.spyOn(obsidian, "requestUrl");
        const client: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 0);

        // 1. Reject invalid RFC 9110 header names (tokens only)
        const invalidHeaderKeys: ReadonlyArray<string> = [
            "",
            " ",
            " X-Leading",
            "X-Trailing ",
            "X Space",
            "X-Colon:Inject",
            "X/Slash",
            "X=Equals",
            "X(Paren)",
            "X-NonAscii✓",
            "X-Latin1\u00e9",
            "X-Tab\tKey"
        ];
        for (const badKey of invalidHeaderKeys) {
            await expect(
                client.requestWithRetry(
                    { headers: { [badKey]: "ok" }, method: "GET", path: "a.md" },
                    false
                ),
                `expected header key rejection for ${JSON.stringify(badKey)}`
            ).rejects.toThrow(/header/i);
        }

        // 2. Reject header values containing code units outside HTAB (0x09) and printable ASCII (0x20-0x7e)
        const invalidHeaderValues: ReadonlyArray<string> = [
            "val✓",
            "val\u0080",
            "val\u00ff",
            "val\u007f",
            "val\u0000",
            "val\u000b",
            "val\r\nX-Injected: 1",
            "val\nline"
        ];
        for (const badVal of invalidHeaderValues) {
            await expect(
                client.requestWithRetry(
                    { headers: { "X-Test": badVal }, method: "GET", path: "a.md" },
                    false
                ),
                `expected header value rejection for ${JSON.stringify(badVal)}`
            ).rejects.toThrow(/header/i);
        }

        // 3. Reject untrimmed whitespace URLs, scheme-without-// authority smuggling, and empty authority
        const badUrls: ReadonlyArray<string> = [
            "https:@cloud.example.com/remote.php/dav/files/alice/Vault/a.md",
            "http:@cloud.example.com/remote.php/dav/files/alice/Vault/a.md",
            "https:cloud.example.com/remote.php/dav/files/alice/Vault/a.md",
            " https://cloud.example.com/remote.php/dav/files/alice/Vault/a.md",
            "https://cloud.example.com/remote.php/dav/files/alice/Vault/a.md ",
            "\u00a0https://cloud.example.com/remote.php/dav/files/alice/Vault/a.md",
            "https:///@cloud.example.com/remote.php/dav/files/alice/Vault/a.md",
            "https:///cloud.example.com/remote.php/dav/files/alice/Vault/a.md"
        ];
        for (const badUrl of badUrls) {
            await expect(
                client.requestWithRetry({ method: "GET", path: "a.md" }, false, badUrl),
                `expected URL rejection for ${JSON.stringify(badUrl)}`
            ).rejects.toThrow();
        }
        expect(requestSpy).not.toHaveBeenCalled();

        // 4. Valid RFC 9110 token name and HTAB/printable-ASCII header value succeed
        let capturedHeaders: Record<string, string> | undefined = undefined;
        requestSpy.mockImplementationOnce(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                capturedHeaders = param.headers;
                return createMockResponse(200);
            }
        );
        const validTokenKey: string = "X-Token!#$%&'*+-.^_`|~09";
        const validTabValue: string = "part1\tpart2 !~";
        await client.requestWithRetry(
            { headers: { [validTokenKey]: validTabValue }, method: "GET", path: "a.md" },
            false
        );
        expect(capturedHeaders?.[validTokenKey]).toBe(validTabValue);
    });

    it("aborts in-flight sibling PROPFIND requests immediately on first wave failure while preserving root error and external cancellation", async () => {
        // 1. Direct walkRemote wave failure aborts sibling signals immediately and surfaces root error (not SyncCancelledError)
        const externalController: AbortController = new AbortController();
        const startedDirs: string[] = [];
        const siblingSignals: Map<string, AbortSignal> = new Map<string, AbortSignal>();
        const siblingAbortedEvents: string[] = [];

        const failDirARef: { reject: ((err: Error) => void) | null } = {
            reject: null
        };
        let resolveWaveReady: (() => void) | null = null;
        const waveReady: Promise<void> = new Promise<void>((resolve): void => {
            resolveWaveReady = resolve;
        });
        const walkCtx: WebDavWalkContext = {
            buildResourceUrl: (path: string, isDirectory: boolean): string =>
                `https://cloud.example.com/remote.php/dav/files/alice/Vault/SubVault/${path}${isDirectory ? "/" : ""}`,
            configDir: ".obsidian",
            configDirLower: ".obsidian",
            expectedOrigin: "https://cloud.example.com",
            listDirectoryWithSelf: (
                dirPath: string,
                signal?: AbortSignal
            ) => {
                startedDirs.push(dirPath);
                if (dirPath === "") {
                    const dirs: RemoteItem[] = [
                        "DirA",
                        "DirB",
                        "DirC",
                        "DirD",
                        "DirE",
                        "DirF"
                    ].map((name: string): RemoteItem => ({
                        etag: `"e-${name}"`,
                        href: `/remote.php/dav/files/alice/Vault/SubVault/${name}/`,
                        isDirectory: true,
                        mtime: 0,
                        path: name,
                        size: 0
                    }));
                    return Promise.resolve({
                        items: dirs,
                        self: {
                            etag: '"root"',
                            href: "/remote.php/dav/files/alice/Vault/SubVault/",
                            isDirectory: true,
                            mtime: 0,
                            path: "",
                            size: 0
                        }
                    });
                }
                if (signal !== undefined) {
                    siblingSignals.set(dirPath, signal);
                }
                if (startedDirs.length === 5) {
                    resolveWaveReady?.();
                }
                if (dirPath === "DirA") {
                    return new Promise((_, reject: (reason?: unknown) => void): void => {
                        failDirARef.reject = reject;
                    });
                }
                return new Promise((_resolve, reject: (reason?: unknown) => void): void => {
                    if (signal?.aborted === true) {
                        siblingAbortedEvents.push(dirPath);
                        reject(new SyncCancelledError());
                        return;
                    }
                    signal?.addEventListener(
                        "abort",
                        (): void => {
                            siblingAbortedEvents.push(dirPath);
                            reject(new SyncCancelledError());
                        },
                        { once: true }
                    );
                });
            }
        };

        const walkPromise = walkRemote(walkCtx, {
            signal: externalController.signal
        });
        await waveReady;
        expect(startedDirs).toEqual(["", "DirA", "DirB", "DirC", "DirD"]);
        expect(failDirARef.reject).not.toBeNull();

        const rootFailure: Error = new Error("WebDAV PROPFIND DirA failed (HTTP 500)");
        failDirARef.reject?.(rootFailure);

        let caught: unknown = null;
        try {
            await walkPromise;
        } catch (err: unknown) {
            caught = err;
        }
        expect(caught).toBe(rootFailure);
        expect(caught).not.toBeInstanceOf(SyncCancelledError);
        expect(externalController.signal.aborted).toBe(false);
        expect(siblingSignals.get("DirB")?.aborted).toBe(true);
        expect(siblingSignals.get("DirC")?.aborted).toBe(true);
        expect(siblingSignals.get("DirD")?.aborted).toBe(true);
        expect(siblingAbortedEvents.sort()).toEqual(["DirB", "DirC", "DirD"]);
        expect(startedDirs).not.toContain("DirE");
        expect(startedDirs).not.toContain("DirF");

        // 2. End-to-end WebDavClient.walkRemote() fails immediately without waiting for hanging sibling timeout
        const client: WebDavClient = new WebDavClient(DEFAULT_TEST_SETTINGS, 0);
        const requestSpy = vi.spyOn(obsidian, "requestUrl");
        requestSpy.mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                const param: RequestUrlParam =
                    typeof req === "string" ? { url: req } : req;
                if (param.url.endsWith("/SubVault/")) {
                    return createMockResponse(
                        207,
                        `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/remote.php/dav/files/alice/Vault/SubVault/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response><d:response><d:href>/remote.php/dav/files/alice/Vault/SubVault/DirFail/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response><d:response><d:href>/remote.php/dav/files/alice/Vault/SubVault/DirHang/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`
                    );
                }
                if (param.url.endsWith("/DirFail/")) {
                    return createMockResponse(500);
                }
                return new Promise<never>(() => undefined) as unknown as RequestUrlResponsePromise;
            }
        );
        await expect(client.walkRemote()).rejects.toThrow(
            "WebDAV PROPFIND DirFail failed (HTTP 500)"
        );

        // 3. External signal abort mid-wave still throws SyncCancelledError and aborts sibling signals
        const extAbortController: AbortController = new AbortController();
        const extSiblingSignals: AbortSignal[] = [];
        let resolveExtReady: (() => void) | null = null;
        const extReady: Promise<void> = new Promise<void>((resolve): void => {
            resolveExtReady = resolve;
        });
        const extWalkCtx: WebDavWalkContext = {
            ...walkCtx,
            listDirectoryWithSelf: (
                dirPath: string,
                signal?: AbortSignal
            ) => {
                if (dirPath === "") {
                    return Promise.resolve({
                        items: ["Dir1", "Dir2"].map(
                            (name: string): RemoteItem => ({
                                etag: `"e-${name}"`,
                                href: `/remote.php/dav/files/alice/Vault/SubVault/${name}/`,
                                isDirectory: true,
                                mtime: 0,
                                path: name,
                                size: 0
                            })
                        ),
                        self: {
                            etag: '"root"',
                            href: "/remote.php/dav/files/alice/Vault/SubVault/",
                            isDirectory: true,
                            mtime: 0,
                            path: "",
                            size: 0
                        }
                    });
                }
                if (signal !== undefined) {
                    extSiblingSignals.push(signal);
                }
                if (extSiblingSignals.length === 2) {
                    resolveExtReady?.();
                }
                return new Promise((_resolve, reject: (reason?: unknown) => void): void => {
                    signal?.addEventListener(
                        "abort",
                        (): void => reject(new SyncCancelledError()),
                        { once: true }
                    );
                });
            }
        };
        const extWalkPromise = walkRemote(extWalkCtx, {
            signal: extAbortController.signal
        });
        await extReady;
        expect(extSiblingSignals).toHaveLength(2);
        extAbortController.abort();
        await expect(extWalkPromise).rejects.toBeInstanceOf(SyncCancelledError);
        expect(extSiblingSignals.every((sig: AbortSignal) => sig.aborted)).toBe(
            true
        );
    });

    it("attaches sanitized If-Match header on uploadFile for strong ETags, omits it for weak/empty/invalid ETags, and propagates HTTP 412", async () => {
        const capturedParams: RequestUrlParam[] = [];
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (req: RequestUrlParam | string): RequestUrlResponsePromise => {
                capturedParams.push(typeof req === "string" ? { url: req } : req);
                return createMockResponse(204, "", { ETag: '"etag-v2"' });
            }
        );

        const nextcloudClient: WebDavClient = new WebDavClient(
            DEFAULT_TEST_SETTINGS,
            1
        );
        const payload: ArrayBuffer = new Uint8Array([1, 2, 3]).buffer;

        // 1. Strong ETag attaches quoted If-Match alongside X-OC-Mtime
        await nextcloudClient.uploadFile(
            "Notes/Guarded.md",
            payload,
            1728928291000,
            undefined,
            '"etag-v1"'
        );
        expect(capturedParams[0]?.headers?.["If-Match"]).toBe('"etag-v1"');
        expect(capturedParams[0]?.headers?.["X-OC-Mtime"]).toBe("1728928291");

        // 2. Standard WebDAV target (empty base headers) still attaches If-Match
        const webdavClient: WebDavClient = new WebDavClient(
            { ...DEFAULT_TEST_SETTINGS, target: "webdav" },
            1
        );
        await webdavClient.uploadFile(
            "Notes/Guarded.md",
            payload,
            1728928291000,
            undefined,
            "etag-strong"
        );
        expect(capturedParams[1]?.headers?.["If-Match"]).toBe('"etag-strong"');

        // 3. Omitted, weak, empty, wildcard, and invalid ETags omit If-Match
        const nonAttachableEtags: ReadonlyArray<string | undefined> = [
            undefined,
            "",
            '""',
            'W/"weak-1"',
            'w/"weak-2"',
            "*",
            "bad\r\netag"
        ];
        for (const rawEtag of nonAttachableEtags) {
            const indexBefore: number = capturedParams.length;
            await nextcloudClient.uploadFile(
                "Notes/NoIfMatch.md",
                payload,
                1728928291000,
                undefined,
                rawEtag
            );
            expect(
                capturedParams[indexBefore]?.headers?.["If-Match"],
                `expected If-Match omitted for ${String(rawEtag)}`
            ).toBeUndefined();
        }

        // 4. HTTP 412 Precondition Failed propagates without retries
        let attempts412: number = 0;
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (): RequestUrlResponsePromise => {
                attempts412 += 1;
                return createMockResponse(412);
            }
        );
        await expect(
            nextcloudClient.uploadFile(
                "Notes/Stale.md",
                payload,
                1728928291000,
                undefined,
                "etag-stale"
            )
        ).rejects.toThrow(/412 Precondition Failed/);
        expect(attempts412).toBe(1);
    });

    it("honors configured requestTimeoutSeconds across metadata, transfer, and quota requests and respects maxConcurrency in walks and chunked downloads", async () => {
        // 1. Custom requestTimeoutSeconds scales standard PROPFIND (5s), transfer PUT/GET (10s), and quota probe (5s)
        vi.useFakeTimers();
        try {
            vi.spyOn(obsidian, "requestUrl").mockImplementation(
                (): RequestUrlResponsePromise =>
                    new Promise(() => undefined) as RequestUrlResponsePromise
            );
            const shortTimeoutClient: WebDavClient = new WebDavClient(
                {
                    ...DEFAULT_TEST_SETTINGS,
                    requestTimeoutSeconds: 5
                },
                0
            );

            const propfindPromise: Promise<unknown> =
                shortTimeoutClient.statRemote("Notes/Slow.md", false);
            const propfindAssertion = expect(propfindPromise).rejects.toThrow(
                /timed out after 5000ms/
            );
            await vi.advanceTimersByTimeAsync(25000);
            await propfindAssertion;

            const uploadPromise: Promise<unknown> =
                shortTimeoutClient.uploadFile(
                    "Notes/Slow.md",
                    new Uint8Array([1, 2, 3]).buffer,
                    1728928291000
                );
            const uploadAssertion = expect(uploadPromise).rejects.toThrow(
                /timed out after 10000ms/
            );
            await vi.advanceTimersByTimeAsync(45000);
            await uploadAssertion;

            const quotaPromise: Promise<unknown> = shortTimeoutClient.getQuota();
            const quotaAssertion = expect(quotaPromise).rejects.toThrow(
                /timed out after 5000ms/
            );
            await vi.advanceTimersByTimeAsync(6000);
            await quotaAssertion;

            // Long requestTimeoutSeconds=300 keeps quota probe capped at 10s while scaling transfer timeout to 600s
            const longTimeoutClient: WebDavClient = new WebDavClient(
                {
                    ...DEFAULT_TEST_SETTINGS,
                    requestTimeoutSeconds: 300
                },
                0
            );
            const longQuotaPromise: Promise<unknown> =
                longTimeoutClient.getQuota();
            const longQuotaAssertion = expect(longQuotaPromise).rejects.toThrow(
                /timed out after 10000ms/
            );
            await vi.advanceTimersByTimeAsync(11000);
            await longQuotaAssertion;

            // Out-of-bounds requestTimeoutSeconds falls back cleanly (0 -> 30s, 9999 -> 300s)
            const fallbackClient: WebDavClient = new WebDavClient(
                {
                    ...DEFAULT_TEST_SETTINGS,
                    requestTimeoutSeconds: 0
                },
                0
            );
            const fallbackPromise: Promise<unknown> = fallbackClient.statRemote(
                "Notes/Default.md",
                false
            );
            const fallbackAssertion = expect(fallbackPromise).rejects.toThrow(
                /timed out after 30000ms/
            );
            await vi.advanceTimersByTimeAsync(130000);
            await fallbackAssertion;
        } finally {
            vi.useRealTimers();
        }

        // 2. maxConcurrency=1 serializes remote walk PROPFINDs across sibling directories
        let activeWalkRequests: number = 0;
        let peakWalkRequests: number = 0;
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (param: RequestUrlParam | string): RequestUrlResponsePromise => {
                const req: RequestUrlParam =
                    typeof param === "string" ? { url: param } : param;
                const url: string = req.url;
                const promise: Promise<RequestUrlResponse> = (async () => {
                    activeWalkRequests += 1;
                    peakWalkRequests = Math.max(
                        peakWalkRequests,
                        activeWalkRequests
                    );
                    await new Promise((resolve) => setTimeout(resolve, 10));
                    activeWalkRequests -= 1;
                    if (url.endsWith("/Vault/SubVault/")) {
                        return {
                            arrayBuffer: new ArrayBuffer(0),
                            headers: {},
                            json: {},
                            status: 207,
                            text: `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
    <d:response><d:href>/remote.php/dav/files/alice/Vault/SubVault/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype><d:getetag>"root"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
    <d:response><d:href>/remote.php/dav/files/alice/Vault/SubVault/DirA/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype><d:getetag>"a"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
    <d:response><d:href>/remote.php/dav/files/alice/Vault/SubVault/DirB/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype><d:getetag>"b"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
    <d:response><d:href>/remote.php/dav/files/alice/Vault/SubVault/DirC/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype><d:getetag>"c"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
</d:multistatus>`
                        };
                    }
                    const dirPath: string = url.replace(
                        "https://cloud.example.com",
                        ""
                    );
                    return {
                        arrayBuffer: new ArrayBuffer(0),
                        headers: {},
                        json: {},
                        status: 207,
                        text: `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
    <d:response><d:href>${dirPath}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype><d:getetag>"sub"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
</d:multistatus>`
                    };
                })();
                return Object.assign(promise, {
                    arrayBuffer: promise.then((r) => r.arrayBuffer),
                    json: promise.then((r) => r.json),
                    text: promise.then((r) => r.text)
                }) as RequestUrlResponsePromise;
            }
        );

        const serialWalkClient: WebDavClient = new WebDavClient(
            {
                ...DEFAULT_TEST_SETTINGS,
                maxConcurrency: 1
            },
            1
        );
        const walked = await serialWalkClient.walkRemote();
        expect(walked.map((item) => item.path).sort()).toEqual([
            "DirA",
            "DirB",
            "DirC"
        ]);
        expect(peakWalkRequests).toBe(1);

        // 3. maxConcurrency=1 serializes parallel range download chunks
        const totalSize: number = 3 * 1024 * 1024;
        let activeRangeRequests: number = 0;
        let peakRangeRequests: number = 0;
        vi.spyOn(obsidian, "requestUrl").mockImplementation(
            (param: RequestUrlParam | string): RequestUrlResponsePromise => {
                const req: RequestUrlParam =
                    typeof param === "string" ? { url: param } : param;
                const rangeHeader: string = req.headers?.Range ?? "";
                const rangeMatch: RegExpExecArray | null =
                    /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
                const start: number = Number(rangeMatch?.[1] ?? 0);
                const end: number = Number(rangeMatch?.[2] ?? 0);
                const length: number = end - start + 1;
                const promise: Promise<RequestUrlResponse> = (async () => {
                    activeRangeRequests += 1;
                    peakRangeRequests = Math.max(
                        peakRangeRequests,
                        activeRangeRequests
                    );
                    await new Promise((resolve) => setTimeout(resolve, 10));
                    activeRangeRequests -= 1;
                    return {
                        arrayBuffer: new Uint8Array(length).fill(7).buffer,
                        headers: {
                            "content-range": `bytes ${start}-${end}/${totalSize}`,
                            etag: '"chunk-etag-1"'
                        },
                        json: {},
                        status: 206,
                        text: ""
                    };
                })();
                return Object.assign(promise, {
                    arrayBuffer: promise.then((r) => r.arrayBuffer),
                    json: promise.then((r) => r.json),
                    text: promise.then((r) => r.text)
                }) as RequestUrlResponsePromise;
            }
        );

        const serialRangeClient: WebDavClient = new WebDavClient(
            {
                ...DEFAULT_TEST_SETTINGS,
                chunkSizeMB: 1,
                maxConcurrency: 1
            },
            1
        );
        const downloadedBuffer: ArrayBuffer =
            await serialRangeClient.downloadFileChunked(
                "Assets/Large.bin",
                totalSize
            );
        expect(downloadedBuffer.byteLength).toBe(totalSize);
        expect(peakRangeRequests).toBe(1);
    });
});
