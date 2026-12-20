import { describe, expect, it, vi } from "vitest";
import type {
    CompiledIgnoreRule,
    ConfigSyncOptions,
    MultiStatusResult,
    RemoteItem,
    RemoteQuotaInfo,
    SkippedPathWarningTracker,
    SyncLogEvent
} from "../src/types";
import {
    type NextcloudWebDavScope,
    type PrefixWebDavScope,
    util
} from "../src/utilities";
import { NEXTCLOUD_TARGET } from "../src/webdav/targets/nextcloud";
import {
    buildPropfindBody,
    buildQuotaPropfindBody,
    inspectRemoteDirectoryEmpty,
    inspectRemoteDirectoryEmptyWithScope,
    isRemoteDirectoryEmpty,
    isRemoteDirectoryEmptyWithScope,
    MAX_XML_BODY_LENGTH,
    parseMultiStatus,
    parseMultiStatusWithScope,
    parseMultiStatusWithSelf,
    parseMultiStatusWithSelfWithScope,
    parseQuotaResponse,
    parseSingleStat,
    parseSingleStatDetailed,
    parseSingleStatDetailedWithScope,
    parseSingleStatWithScope
} from "../src/webdav/xml_parser";

describe("webdav xml_parser", () => {
    it("builds a standard WebDAV PROPFIND XML body", () => {
        const body: string = buildPropfindBody();
        expect(body).toContain("<d:propfind");
        expect(body).toContain("<d:getlastmodified/>");
        expect(body).toContain("<d:getcontentlength/>");
        expect(body).toContain("<d:getetag/>");
        expect(body).toContain("<d:resourcetype/>");
    });

    it("parses Nextcloud 207 Multi-Status XML and filters root self-entry", () => {
        const xml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Obsidian%20Vault/</d:href>
        <d:propstat>
            <d:prop>
                <d:getlastmodified>Wed, 14 Oct 2026 18:00:00 GMT</d:getlastmodified>
                <d:getetag>"root-etag"</d:getetag>
                <d:resourcetype><d:collection/></d:resourcetype>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
        <d:propstat>
            <d:prop>
                <d:getcontentlength/>
            </d:prop>
            <d:status>HTTP/1.1 404 Not Found</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Obsidian%20Vault/Notes/</d:href>
        <d:propstat>
            <d:prop>
                <d:getlastmodified>Wed, 14 Oct 2026 18:05:00 GMT</d:getlastmodified>
                <d:getetag>W/"dir-etag-1"</d:getetag>
                <d:resourcetype><d:collection/></d:resourcetype>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Obsidian%20Vault/C%23%20Note%3F.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getlastmodified>Wed, 14 Oct 2026 18:10:00 GMT</d:getlastmodified>
                <d:getcontentlength>512</d:getcontentlength>
                <d:getetag>"file-etag-abc"</d:getetag>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        const items: RemoteItem[] = parseMultiStatus(xml, "alice", "Obsidian Vault", "");
        expect(items).toHaveLength(2);

        const folderItem: RemoteItem | undefined = items.find(
            (item: RemoteItem) => item.path === "Notes"
        );
        expect(folderItem).toEqual({
            etag: "dir-etag-1",
            href: "/remote.php/dav/files/alice/Obsidian%20Vault/Notes/",
            isDirectory: true,
            isWeakEtag: true,
            mtime: Date.parse("Wed, 14 Oct 2026 18:05:00 GMT"),
            path: "Notes",
            size: 0
        });

        const fileItem: RemoteItem | undefined = items.find(
            (item: RemoteItem) => item.path === "C# Note?.md"
        );
        expect(fileItem).toEqual({
            etag: "file-etag-abc",
            href: "/remote.php/dav/files/alice/Obsidian%20Vault/C%23%20Note%3F.md",
            isDirectory: false,
            mtime: Date.parse("Wed, 14 Oct 2026 18:10:00 GMT"),
            path: "C# Note?.md",
            size: 512
        });
    });

    it("supports uppercase D: and default DAV: namespaces and filters queried subdirectory self-entry", () => {
        const xml: string = `<?xml version="1.0"?>
<D:multistatus xmlns:D="DAV:">
    <D:response>
        <D:href>/remote.php/dav/files/alice/Vault/Notes/</D:href>
        <D:propstat>
            <D:prop>
                <D:resourcetype><D:collection/></D:resourcetype>
            </D:prop>
            <D:status>HTTP/1.1 200 OK</D:status>
        </D:propstat>
    </D:response>
    <D:response>
        <D:href>/remote.php/dav/files/alice/Vault/Notes/Idea.md</D:href>
        <D:propstat>
            <D:prop>
                <D:getlastmodified>Wed, 14 Oct 2026 19:00:00 GMT</D:getlastmodified>
                <D:getcontentlength>42</D:getcontentlength>
                <D:getetag>"idea-42"</D:getetag>
                <D:resourcetype/>
            </D:prop>
            <D:status>HTTP/1.1 200 OK</D:status>
        </D:propstat>
    </D:response>
</D:multistatus>`;

        const items: RemoteItem[] = parseMultiStatus(xml, "alice", "Vault", "Notes");
        expect(items).toHaveLength(1);
        expect(items[0]?.path).toBe("Notes/Idea.md");
        expect(items[0]?.size).toBe(42);
    });

    it("parses single-item Depth: 0 stat responses via parseSingleStat", () => {
        const xml: string = `<?xml version="1.0"?>
<multistatus xmlns="DAV:">
    <response>
        <href>/remote.php/dav/files/alice/Vault/Notes/Idea.md</href>
        <propstat>
            <prop>
                <getlastmodified>Wed, 14 Oct 2026 19:00:00 GMT</getlastmodified>
                <getcontentlength>128</getcontentlength>
                <getetag>"etag-128"</getetag>
                <resourcetype/>
            </prop>
            <status>HTTP/1.1 200 OK</status>
        </propstat>
    </response>
</multistatus>`;

        const stat: RemoteItem | null = parseSingleStat(
            xml,
            "alice",
            "Vault",
            "Notes/Idea.md"
        );
        expect(stat).not.toBeNull();
        expect(stat?.etag).toBe("etag-128");
        expect(stat?.size).toBe(128);
    });

    it("throws on empty, whitespace-only, malformed, or non-multistatus XML responses", () => {
        expect(() => parseMultiStatus("", "alice", "Vault")).toThrow(
            "Invalid WebDAV XML response: empty body"
        );
        expect(() => parseMultiStatus("   \n\t  ", "alice", "Vault")).toThrow(
            "Invalid WebDAV XML response: empty body"
        );
        expect(() => parseSingleStat("", "alice", "Vault", "Note.md")).toThrow(
            "Invalid WebDAV XML response: empty body"
        );

        const invalidXml: string = "<d:multistatus><d:response><unclosed></d:multistatus>";
        expect(() => parseMultiStatus(invalidXml, "alice", "Vault")).toThrow(
            /Invalid WebDAV XML/
        );
        expect(() => parseSingleStat(invalidXml, "alice", "Vault", "Note.md")).toThrow(
            /Invalid WebDAV XML/
        );

        const htmlGatewayXml: string = "<html><body>502 Bad Gateway</body></html>";
        expect(() => parseMultiStatus(htmlGatewayXml, "alice", "Vault")).toThrow(
            "Invalid WebDAV XML response: missing multistatus root element"
        );
        expect(() =>
            parseSingleStat(htmlGatewayXml, "alice", "Vault", "Note.md")
        ).toThrow("Invalid WebDAV XML response: missing multistatus root element");

        const davErrorXml: string =
            '<?xml version="1.0"?><d:error xmlns:d="DAV:"><d:need-privileges/></d:error>';
        expect(() => parseMultiStatus(davErrorXml, "alice", "Vault")).toThrow(
            "Invalid WebDAV XML response: missing multistatus root element"
        );
    });

    it("recognizes HTTP/2 200 status lines, merges multiple 200 propstat blocks, and deduplicates repeated paths", () => {
        const xml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SplitProps.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getlastmodified>Wed, 14 Oct 2026 20:00:00 GMT</d:getlastmodified>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/2 200</d:status>
        </d:propstat>
        <d:propstat>
            <d:prop>
                <d:getcontentlength>256</d:getcontentlength>
                <d:getetag>"split-etag-256"</d:getetag>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
        <d:propstat>
            <d:prop>
                <d:getetag>"ignored-404-etag"</d:getetag>
                <d:getcontentlength>9999</d:getcontentlength>
            </d:prop>
            <d:status>HTTP/1.1 404 Not Found</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/SplitProps.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getcontentlength>512</d:getcontentlength>
                <d:getetag>"duplicate-etag"</d:getetag>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/2 200</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        const items: RemoteItem[] = parseMultiStatus(xml, "alice", "Vault", "");
        expect(items).toHaveLength(1);
        expect(items[0]).toEqual({
            etag: "split-etag-256",
            href: "/remote.php/dav/files/alice/Vault/SplitProps.md",
            isDirectory: false,
            mtime: Date.parse("Wed, 14 Oct 2026 20:00:00 GMT"),
            path: "SplitProps.md",
            size: 256
        });
    });

    it("ignores responses with prefix-colliding usernames or path traversal and sanitizes invalid numeric fields", () => {
        const xml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/maximilian/Vault/OtherUser.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getcontentlength>10</d:getcontentlength>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/max/Vault/../Traversal.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getcontentlength>10</d:getcontentlength>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/max/Vault/NegativeMetrics.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getlastmodified>not-a-valid-date</d:getlastmodified>
                <d:getcontentlength>-50</d:getcontentlength>
                <d:getetag>"neg-etag"</d:getetag>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/max/Vault/AlphanumericSize.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getcontentlength>123abc</d:getcontentlength>
                <d:getetag>"alpha-etag"</d:getetag>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/max/Vault/EmptySize.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getcontentlength>   </d:getcontentlength>
                <d:getetag>"empty-etag"</d:getetag>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        const items: RemoteItem[] = parseMultiStatus(xml, "max", "Vault", "");
        expect(items).toHaveLength(3);
        expect(items[0]?.path).toBe("NegativeMetrics.md");
        expect(items[0]?.mtime).toBe(0);
        expect(items[0]?.size).toBe(0);
        expect(items[1]?.path).toBe("AlphanumericSize.md");
        expect(items[1]?.size).toBe(0);
        expect(items[2]?.path).toBe("EmptySize.md");
        expect(items[2]?.size).toBe(0);
    });

    it("rejects non-direct children of queriedDirPath, ignores nested spoofed tags, and throws when all responses are out of scope", () => {
        const outOfScopeHierarchyXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:" xmlns:custom="http://example.com/ns">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Notes/Sub/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/RootSecret.md</d:href>
        <d:propstat>
            <d:prop><d:getcontentlength>10</d:getcontentlength><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Notes/Sub/Deep/Grandchild.md</d:href>
        <d:propstat>
            <d:prop><d:getcontentlength>10</d:getcontentlength><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:propstat>
            <d:prop>
                <custom:metadata>
                    <d:href>/remote.php/dav/files/alice/Vault/Notes/Sub/SpoofedHref.md</d:href>
                </custom:metadata>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Notes/Sub/SpoofedStatus.md</d:href>
        <d:propstat>
            <d:prop>
                <custom:metadata>
                    <d:status>HTTP/1.1 200 OK</d:status>
                </custom:metadata>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 404 Not Found</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Notes/Sub/DirectChild.md</d:href>
        <d:propstat>
            <d:prop><d:getcontentlength>25</d:getcontentlength><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        const items: RemoteItem[] = parseMultiStatus(
            outOfScopeHierarchyXml,
            "alice",
            "Vault",
            "Notes/Sub"
        );
        expect(items.map((i: RemoteItem) => i.path)).toEqual(["Notes/Sub/DirectChild.md"]);

        const allOutOfScopeXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/wronguser/Vault/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        expect(() => parseMultiStatus(allOutOfScopeXml, "alice", "Vault", "")).toThrow(
            "Invalid WebDAV XML response: no in-scope responses for queried directory"
        );
    });

    it("rejects empty multistatus without responses and non-collection self-entries in parseMultiStatus", () => {
        const emptyMultiStatusXml: string =
            '<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"/>';
        expect(() => parseMultiStatus(emptyMultiStatusXml, "alice", "Vault", "")).toThrow(
            "Invalid WebDAV XML response: no in-scope responses for queried directory"
        );

        const fileAsRootSelfEntryXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault</d:href>
        <d:propstat>
            <d:prop>
                <d:getcontentlength>10</d:getcontentlength>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        expect(() =>
            parseMultiStatus(fileAsRootSelfEntryXml, "alice", "Vault", "")
        ).toThrow("Invalid WebDAV XML response: queried path is not a directory");

        const fileAsSubdirSelfEntryXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Notes</d:href>
        <d:propstat>
            <d:prop>
                <d:getcontentlength>10</d:getcontentlength>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        expect(() =>
            parseMultiStatus(fileAsSubdirSelfEntryXml, "alice", "Vault", "Notes")
        ).toThrow("Invalid WebDAV XML response: queried path is not a directory");
    });

    it("rejects traversal or invalid queriedDirPath, targetPath, and remoteBaseDir without falling back to root", () => {
        const validRootXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/RootNote.md</d:href>
        <d:propstat>
            <d:prop><d:getcontentlength>12</d:getcontentlength><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        for (const badPath of [
            ".",
            "..",
            "../secret",
            "Notes/../../secret",
            "bad\0path",
            "\n",
            "\r/",
            "\t"
        ]) {
            expect(() =>
                parseMultiStatus(validRootXml, "alice", "Vault", badPath)
            ).toThrow("Invalid WebDAV queried directory path");
            expect(() =>
                parseMultiStatus(validRootXml, "alice", badPath, "")
            ).toThrow("Invalid WebDAV remote base directory path");
            expect(parseSingleStat(validRootXml, "alice", "Vault", badPath)).toBeNull();
            expect(parseSingleStat(validRootXml, "alice", badPath, "RootNote.md")).toBeNull();
        }
    });

    it("rejects XML payloads with DOCTYPE/ENTITY declarations or exceeding MAX_XML_BODY_LENGTH", () => {
        const billionLaughsXml: string = `<?xml version="1.0"?>
<!DOCTYPE lolz [
    <!ENTITY lol "lol">
    <!ENTITY lol2 "&lol;&lol;">
]>
<d:multistatus xmlns:d="DAV:"/>`;

        expect(() => parseMultiStatus(billionLaughsXml, "alice", "Vault", "")).toThrow(
            "Invalid WebDAV XML response: DTD and ENTITY declarations are forbidden"
        );
        expect(() =>
            parseSingleStat(billionLaughsXml, "alice", "Vault", "Note.md")
        ).toThrow("Invalid WebDAV XML response: DTD and ENTITY declarations are forbidden");

        const oversizedFakeXml: string = {
            length: 10 * 1024 * 1024 + 1,
            trim: (): string => "<d:multistatus/>"
        } as unknown as string;

        expect(() => parseMultiStatus(oversizedFakeXml, "alice", "Vault", "")).toThrow(
            /payload exceeds maximum length/
        );
    });

    it("sanitizes unsafe integer content lengths (> Number.MAX_SAFE_INTEGER) and resolves non-empty properties across multiple 200 propstat blocks", () => {
        const xml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/UnsafeIntSize.bin</d:href>
        <d:propstat>
            <d:prop>
                <d:getcontentlength>9007199254740993</d:getcontentlength>
                <d:getetag>"unsafe-int"</d:getetag>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/ShadowedDir/</d:href>
        <d:propstat>
            <d:prop>
                <d:getlastmodified/>
                <d:getetag>""</d:getetag>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
        <d:propstat>
            <d:prop>
                <d:getlastmodified>Wed, 14 Oct 2026 21:00:00 GMT</d:getlastmodified>
                <d:getetag>"shadowed-dir-etag"</d:getetag>
                <d:resourcetype><d:collection/></d:resourcetype>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/ShadowedFile.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getcontentlength/>
                <d:getetag/>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
        <d:propstat>
            <d:prop>
                <d:getcontentlength>777</d:getcontentlength>
                <d:getetag>"shadowed-file-etag"</d:getetag>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        const items: RemoteItem[] = parseMultiStatus(xml, "alice", "Vault", "");
        expect(items).toHaveLength(3);

        const unsafeItem: RemoteItem | undefined = items.find(
            (i: RemoteItem) => i.path === "UnsafeIntSize.bin"
        );
        expect(unsafeItem?.size).toBe(Number.MAX_SAFE_INTEGER);

        const dirItem: RemoteItem | undefined = items.find(
            (i: RemoteItem) => i.path === "ShadowedDir"
        );
        expect(dirItem?.isDirectory).toBe(true);
        expect(dirItem?.etag).toBe("shadowed-dir-etag");
        expect(dirItem?.mtime).toBe(Date.parse("Wed, 14 Oct 2026 21:00:00 GMT"));

        const fileItem: RemoteItem | undefined = items.find(
            (i: RemoteItem) => i.path === "ShadowedFile.md"
        );
        expect(fileItem?.isDirectory).toBe(false);
        expect(fileItem?.size).toBe(777);
        expect(fileItem?.etag).toBe("shadowed-file-etag");
    });

    it("returns false from isRemoteDirectoryEmpty() whenever any child response is unparseable, forbidden, or non-self", () => {
        const trulyEmptyDirXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Archive/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        expect(
            isRemoteDirectoryEmpty(trulyEmptyDirXml, "alice", "Vault", "Archive")
        ).toBe(true);

        const colonChildDirXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Archive/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Archive/2026:01:01-backup.tar.gz</d:href>
        <d:propstat>
            <d:prop><d:getcontentlength>1024</d:getcontentlength><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        expect(
            isRemoteDirectoryEmpty(colonChildDirXml, "alice", "Vault", "Archive")
        ).toBe(false);

        const forbiddenChildDirXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Archive/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Archive/LockedShare/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 403 Forbidden</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        expect(
            isRemoteDirectoryEmpty(forbiddenChildDirXml, "alice", "Vault", "Archive")
        ).toBe(false);

        const fileSelfXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Archive</d:href>
        <d:propstat>
            <d:prop><d:getcontentlength>12</d:getcontentlength><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        expect(() =>
            isRemoteDirectoryEmpty(fileSelfXml, "alice", "Vault", "Archive")
        ).toThrow("Invalid WebDAV XML response: queried path is not a directory");
    });

    it("extracts root and subdirectory self-entries via parseMultiStatusWithSelf while keeping parseMultiStatus identical", () => {
        const rootXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Obsidian%20Vault/</d:href>
        <d:propstat>
            <d:prop>
                <d:getlastmodified>Wed, 14 Oct 2026 18:00:00 GMT</d:getlastmodified>
                <d:getetag>W/"root-etag-v1"</d:getetag>
                <d:resourcetype><d:collection/></d:resourcetype>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Obsidian%20Vault/Notes/</d:href>
        <d:propstat>
            <d:prop>
                <d:getlastmodified>Wed, 14 Oct 2026 18:05:00 GMT</d:getlastmodified>
                <d:getetag>"notes-etag-v1"</d:getetag>
                <d:resourcetype><d:collection/></d:resourcetype>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Obsidian%20Vault/Index.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getlastmodified>Wed, 14 Oct 2026 18:06:00 GMT</d:getlastmodified>
                <d:getcontentlength>64</d:getcontentlength>
                <d:getetag>"index-64"</d:getetag>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        const rootResult: MultiStatusResult = parseMultiStatusWithSelf(
            rootXml,
            "alice",
            "Obsidian Vault",
            ""
        );
        expect(rootResult.self).toEqual({
            etag: "root-etag-v1",
            href: "/remote.php/dav/files/alice/Obsidian%20Vault/",
            isDirectory: true,
            isWeakEtag: true,
            mtime: Date.parse("Wed, 14 Oct 2026 18:00:00 GMT"),
            path: "",
            size: 0
        });
        expect(rootResult.items).toEqual(
            parseMultiStatus(rootXml, "alice", "Obsidian Vault", "")
        );
        expect(rootResult.items.map((item: RemoteItem) => item.path)).toEqual([
            "Notes",
            "Index.md"
        ]);

        const subDirXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Notes/</d:href>
        <d:propstat>
            <d:prop>
                <d:getlastmodified>Wed, 14 Oct 2026 18:15:00 GMT</d:getlastmodified>
                <d:getetag>"sub-self-first"</d:getetag>
                <d:resourcetype><d:collection/></d:resourcetype>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Notes/</d:href>
        <d:propstat>
            <d:prop>
                <d:getetag>"sub-self-second"</d:getetag>
                <d:resourcetype><d:collection/></d:resourcetype>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Notes/Idea.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getlastmodified>Wed, 14 Oct 2026 18:16:00 GMT</d:getlastmodified>
                <d:getcontentlength>16</d:getcontentlength>
                <d:getetag>"idea-16"</d:getetag>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        const subDirResult: MultiStatusResult = parseMultiStatusWithSelf(
            subDirXml,
            "alice",
            "Vault",
            "Notes"
        );
        expect(subDirResult.self).toEqual({
            etag: "sub-self-first",
            href: "/remote.php/dav/files/alice/Vault/Notes/",
            isDirectory: true,
            mtime: Date.parse("Wed, 14 Oct 2026 18:15:00 GMT"),
            path: "Notes",
            size: 0
        });
        expect(subDirResult.items).toEqual(
            parseMultiStatus(subDirXml, "alice", "Vault", "Notes")
        );
        expect(subDirResult.items.map((item: RemoteItem) => item.path)).toEqual([
            "Notes/Idea.md"
        ]);

        const missingSelfXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/OnlyChild.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getlastmodified>Wed, 14 Oct 2026 18:20:00 GMT</d:getlastmodified>
                <d:getcontentlength>8</d:getcontentlength>
                <d:getetag>"child-8"</d:getetag>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        const missingSelfResult: MultiStatusResult = parseMultiStatusWithSelf(
            missingSelfXml,
            "alice",
            "Vault",
            ""
        );
        expect(missingSelfResult.self).toBeNull();
        expect(missingSelfResult.items.map((item: RemoteItem) => item.path)).toEqual([
            "OnlyChild.md"
        ]);

        const nonDirSelfXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault</d:href>
        <d:propstat>
            <d:prop>
                <d:getcontentlength>4</d:getcontentlength>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        expect(() =>
            parseMultiStatusWithSelf(nonDirSelfXml, "alice", "Vault", "")
        ).toThrow("Invalid WebDAV XML response: queried path is not a directory");

        const emptyXml: string = '<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"/>';
        expect(() =>
            parseMultiStatusWithSelf(emptyXml, "alice", "Vault", "")
        ).toThrow(
            "Invalid WebDAV XML response: no in-scope responses for queried directory"
        );
    });

    it("fails closed by clamping overflowing getcontentlength values to Number.MAX_SAFE_INTEGER instead of zero", () => {
        const overflowXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/OverflowBomb.bin</d:href>
        <d:propstat>
            <d:prop>
                <d:getcontentlength>999999999999999999999999999999</d:getcontentlength>
                <d:getetag>"bomb-etag"</d:getetag>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/HugeDir/</d:href>
        <d:propstat>
            <d:prop>
                <d:getcontentlength>999999999999999999999999999999</d:getcontentlength>
                <d:getetag>"dir-etag"</d:getetag>
                <d:resourcetype><d:collection/></d:resourcetype>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        const items: RemoteItem[] = parseMultiStatus(overflowXml, "alice", "Vault", "");
        const bombFile: RemoteItem | undefined = items.find(
            (item: RemoteItem) => item.path === "OverflowBomb.bin"
        );
        const hugeDir: RemoteItem | undefined = items.find(
            (item: RemoteItem) => item.path === "HugeDir"
        );
        expect(bombFile?.size).toBe(Number.MAX_SAFE_INTEGER);
        expect(hugeDir?.size).toBe(0);
    });

    it("records sanitized warnings for invalid in-scope direct-child remote files and folders while staying silent for excluded, non-200, duplicate, traversal, and out-of-scope entries", () => {
        const customMatchers: ReadonlyArray<CompiledIgnoreRule> =
            util.compileIgnorePatterns(["*.tmp"]);
        const xml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Notes/</d:href>
        <d:propstat>
            <d:prop>
                <d:getetag>"notes-etag"</d:getetag>
                <d:resourcetype><d:collection/></d:resourcetype>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Notes/valid.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getcontentlength>10</d:getcontentlength>
                <d:getetag>"v1"</d:getetag>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Notes/2026%3A01.md</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Notes/2026%3a01.md</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Notes/Bad%3ADir/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Notes/trailing.</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Notes/trailing%20</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Notes/bad%07.md</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Notes/a%2Fb.md</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Notes/bad%ZZ.md</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Notes/Basic%20c2VjcmV0:1.md</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Notes/.hidden%3Afile</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Notes/ignored%3Afile.tmp</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Notes/missing%3A404.md</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 404 Not Found</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Notes/../escape%3A1.md</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/bob/Vault/Notes/wrong-user%3A1.md</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Other/out-of-scope%3A1.md</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Notes/Sub/deep%3A1.md</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>https://alice:secret@cloud.example.com/remote.php/dav/files/alice/Vault/Notes/cred%3A1.md</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/bad:mount/remote.php/dav/files/alice/Vault/Notes/valid.md</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        const warnings: SyncLogEvent[] = [];
        const result: MultiStatusResult = parseMultiStatusWithSelf(
            xml,
            "alice",
            "Vault",
            "Notes",
            {
                configDir: "custom-cfg",
                customIgnoreMatchers: customMatchers,
                warnings
            }
        );
        expect(result.self?.path).toBe("Notes");
        expect(result.items.map((item: RemoteItem) => item.path)).toEqual([
            "Notes/valid.md"
        ]);
        expect(warnings).toEqual([
            {
                isDirectory: false,
                kind: "warning",
                message: "Skipping invalid remote file path: Notes/2026:01.md"
            },
            {
                isDirectory: true,
                kind: "warning",
                message: "Skipping invalid remote folder path: Notes/Bad:Dir"
            },
            {
                isDirectory: false,
                kind: "warning",
                message: "Skipping invalid remote file path: Notes/trailing."
            },
            {
                isDirectory: false,
                kind: "warning",
                message: "Skipping invalid remote file path: Notes/trailing "
            },
            {
                isDirectory: false,
                kind: "warning",
                message: "Skipping invalid remote file path: Notes/bad\\u0007.md"
            },
            {
                isDirectory: false,
                kind: "warning",
                message: "Skipping invalid remote file path: Notes/a%2Fb.md"
            },
            {
                isDirectory: false,
                kind: "warning",
                message: "Skipping invalid remote file path: Notes/bad%ZZ.md"
            },
            {
                isDirectory: false,
                kind: "warning",
                message:
                    "Skipping invalid remote file path: Notes/Basic [REDACTED]:1.md"
            }
        ]);
        expect(warnings.every((event: SyncLogEvent) => event.path === undefined)).toBe(
            true
        );

        // configDir invalid direct child stays silent via parseMultiStatus()
        const cfgXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/custom-cfg/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/custom-cfg/bad%3Afile.json</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        const cfgWarnings: SyncLogEvent[] = [];
        expect(
            parseMultiStatus(cfgXml, "alice", "Vault", "custom-cfg", {
                configDir: "custom-cfg",
                warnings: cfgWarnings
            })
        ).toEqual([]);
        expect(cfgWarnings).toEqual([]);
    });

    it("keeps inScopeCount fail-closed, caps warnings at MAX_SKIPPED_PATH_WARNINGS + 1 summary warning, and leaves isRemoteDirectoryEmpty unchanged", () => {
        const onlyInvalidXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/only%3Ainvalid.md</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        const failClosedWarnings: SyncLogEvent[] = [];
        const failClosedTracker: SkippedPathWarningTracker =
            util.createSkippedPathWarningTracker();
        expect(() =>
            parseMultiStatusWithSelf(onlyInvalidXml, "alice", "Vault", "", {
                tracker: failClosedTracker,
                warnings: failClosedWarnings
            })
        ).toThrow(
            "Invalid WebDAV XML response: no in-scope responses for queried directory"
        );
        expect(failClosedWarnings).toEqual([]);
        expect(failClosedTracker).toEqual({
            emitted: 0,
            maxWarnings: util.MAX_SKIPPED_PATH_WARNINGS,
            omitted: 0
        });

        const nonDirSelfWithInvalidChildXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Folder/bad%3A1.md</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Folder</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        const nonDirWarnings: SyncLogEvent[] = [];
        const nonDirTracker: SkippedPathWarningTracker =
            util.createSkippedPathWarningTracker();
        expect(() =>
            parseMultiStatusWithSelf(
                nonDirSelfWithInvalidChildXml,
                "alice",
                "Vault",
                "Folder",
                {
                    tracker: nonDirTracker,
                    warnings: nonDirWarnings
                }
            )
        ).toThrow("Invalid WebDAV XML response: queried path is not a directory");
        expect(nonDirWarnings).toEqual([]);
        expect(nonDirTracker).toEqual({
            emitted: 0,
            maxWarnings: util.MAX_SKIPPED_PATH_WARNINGS,
            omitted: 0
        });

        // isRemoteDirectoryEmpty still returns false when directory contains an invalid child
        const nonEmptyWithInvalidXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Folder/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Folder/bad%3Aname.md</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        expect(
            isRemoteDirectoryEmpty(
                nonEmptyWithInvalidXml,
                "alice",
                "Vault",
                "Folder"
            )
        ).toBe(false);

        // 105 invalid direct children emit 100 individual warnings + 1 summary warning
        const manyResponses: string[] = [
            `<d:response>
                <d:href>/remote.php/dav/files/alice/Vault/</d:href>
                <d:propstat>
                    <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
                    <d:status>HTTP/1.1 200 OK</d:status>
                </d:propstat>
            </d:response>`
        ];
        for (let i: number = 0; i < util.MAX_SKIPPED_PATH_WARNINGS + 5; i += 1) {
            manyResponses.push(
                `<d:response>
                    <d:href>/remote.php/dav/files/alice/Vault/bad%3A${i}.md</d:href>
                    <d:propstat>
                        <d:prop><d:resourcetype/></d:prop>
                        <d:status>HTTP/1.1 200 OK</d:status>
                    </d:propstat>
                </d:response>`
            );
        }
        const cappedXml: string = `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${manyResponses.join("")}</d:multistatus>`;
        const cappedWarnings: SyncLogEvent[] = [];
        parseMultiStatus(cappedXml, "alice", "Vault", "", {
            warnings: cappedWarnings
        });
        expect(cappedWarnings).toHaveLength(util.MAX_SKIPPED_PATH_WARNINGS + 1);
        expect(cappedWarnings[util.MAX_SKIPPED_PATH_WARNINGS]).toEqual({
            kind: "warning",
            message:
                "Skipped 5 additional remote path(s) due to invalid path names or depth limits."
        });

        // emitSummary: false suppresses summary event while recording omitted count on tracker
        const noSummaryWarnings: SyncLogEvent[] = [];
        const tracker: SkippedPathWarningTracker =
            util.createSkippedPathWarningTracker();
        parseMultiStatusWithSelf(cappedXml, "alice", "Vault", "", {
            emitSummary: false,
            tracker,
            warnings: noSummaryWarnings
        });
        expect(noSummaryWarnings).toHaveLength(util.MAX_SKIPPED_PATH_WARNINGS);
        expect(tracker.emitted).toBe(util.MAX_SKIPPED_PATH_WARNINGS);
        expect(tracker.omitted).toBe(5);
    });

    it("redacts embedded credentials in DOMParser parsererror snippets and enforces expectedOrigin on absolute HREFs", () => {
        const leakyBrokenXml: string =
            '<d:multistatus xmlns:d="DAV:"><d:href>https://alice:topsecret@cloud.example.com/dav</d:broken>';
        expect(() =>
            parseMultiStatus(leakyBrokenXml, "alice", "Vault")
        ).toThrow();
        try {
            parseMultiStatus(leakyBrokenXml, "alice", "Vault");
        } catch (err: unknown) {
            const msg: string = err instanceof Error ? err.message : String(err);
            expect(msg).not.toContain("topsecret");
        }

        const crossOriginXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>https://evil.example.com/remote.php/dav/files/alice/Vault/spoof.md</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        const items: RemoteItem[] = parseMultiStatus(
            crossOriginXml,
            "alice",
            "Vault",
            "",
            { expectedOrigin: "https://cloud.example.com" }
        );
        expect(items).toEqual([]);
    });

    it("preserves isWeakEtag only on weak ETags and exposes selfEtag/isWeakEtag from inspectRemoteDirectoryEmpty()", () => {
        const mixedEtagsXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/</d:href>
        <d:propstat>
            <d:prop>
                <d:getetag>"strong-root"</d:getetag>
                <d:resourcetype><d:collection/></d:resourcetype>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/WeakUpper.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getcontentlength>10</d:getcontentlength>
                <d:getetag>W/"weak-upper"</d:getetag>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/WeakLower.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getcontentlength>12</d:getcontentlength>
                <d:getetag>w/"weak-lower"</d:getetag>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Strong.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getcontentlength>14</d:getcontentlength>
                <d:getetag>"strong-file"</d:getetag>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        const parsed: MultiStatusResult = parseMultiStatusWithSelf(
            mixedEtagsXml,
            "alice",
            "Vault",
            ""
        );
        expect(parsed.self?.isWeakEtag).toBeUndefined();
        expect(Object.hasOwn(parsed.self ?? {}, "isWeakEtag")).toBe(false);
        const weakUpper: RemoteItem | undefined = parsed.items.find(
            (i: RemoteItem) => i.path === "WeakUpper.md"
        );
        const weakLower: RemoteItem | undefined = parsed.items.find(
            (i: RemoteItem) => i.path === "WeakLower.md"
        );
        const strongFile: RemoteItem | undefined = parsed.items.find(
            (i: RemoteItem) => i.path === "Strong.md"
        );
        expect(weakUpper?.etag).toBe("weak-upper");
        expect(weakUpper?.isWeakEtag).toBe(true);
        expect(weakLower?.etag).toBe("weak-lower");
        expect(weakLower?.isWeakEtag).toBe(true);
        expect(strongFile?.etag).toBe("strong-file");
        expect(Object.hasOwn(strongFile ?? {}, "isWeakEtag")).toBe(false);

        const singleWeak: RemoteItem | null = parseSingleStat(
            mixedEtagsXml,
            "alice",
            "Vault",
            "WeakUpper.md"
        );
        expect(singleWeak?.isWeakEtag).toBe(true);

        const emptyStrongDirXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/EmptyStrong/</d:href>
        <d:propstat>
            <d:prop>
                <d:getetag>"dir-strong-etag"</d:getetag>
                <d:resourcetype><d:collection/></d:resourcetype>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        expect(
            inspectRemoteDirectoryEmpty(
                emptyStrongDirXml,
                "alice",
                "Vault",
                "EmptyStrong"
            )
        ).toEqual({
            isEmpty: true,
            isWeakEtag: false,
            selfEtag: "dir-strong-etag"
        });

        const emptyWeakDirXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/EmptyWeak/</d:href>
        <d:propstat>
            <d:prop>
                <d:getetag>W/"dir-weak-etag"</d:getetag>
                <d:resourcetype><d:collection/></d:resourcetype>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        expect(
            inspectRemoteDirectoryEmpty(
                emptyWeakDirXml,
                "alice",
                "Vault",
                "EmptyWeak"
            )
        ).toEqual({
            isEmpty: true,
            isWeakEtag: true,
            selfEtag: "dir-weak-etag"
        });

        const nonEmptyDirXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/FullDir/</d:href>
        <d:propstat>
            <d:prop>
                <d:getetag>"dir-full-etag"</d:getetag>
                <d:resourcetype><d:collection/></d:resourcetype>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/FullDir/Child.md</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        expect(
            inspectRemoteDirectoryEmpty(
                nonEmptyDirXml,
                "alice",
                "Vault",
                "FullDir"
            )
        ).toEqual({
            isEmpty: false,
            isWeakEtag: false,
            selfEtag: ""
        });
    });

    it("supports all six *WithScope XML parser helpers for Nextcloud and prefix scopes plus null-scope and error ordering", () => {
        const ncScope: NextcloudWebDavScope | null = util.createWebDavScope(
            "alice",
            "Vault"
        );
        const prefixScope: PrefixWebDavScope | null =
            util.createPrefixWebDavScope("https://dav.example.com/dav", "Vault");
        expect(ncScope).not.toBeNull();
        expect(prefixScope).not.toBeNull();
        if (ncScope === null || prefixScope === null) {
            return;
        }

        const ncXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Folder/</d:href>
        <d:propstat>
            <d:prop>
                <d:getetag>"nc-dir"</d:getetag>
                <d:resourcetype><d:collection/></d:resourcetype>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Folder/Note.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getcontentlength>42</d:getcontentlength>
                <d:getetag>W/"nc-file"</d:getetag>
                <d:getlastmodified>Wed, 14 Oct 2026 18:00:00 GMT</d:getlastmodified>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        const prefixXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/dav/Vault/Folder/</d:href>
        <d:propstat>
            <d:prop>
                <d:getetag>"px-dir"</d:getetag>
                <d:resourcetype><d:collection/></d:resourcetype>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/dav/Vault/Folder/Note.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getcontentlength>99</d:getcontentlength>
                <d:getetag>"px-file"</d:getetag>
                <d:getlastmodified>Wed, 14 Oct 2026 18:00:00 GMT</d:getlastmodified>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/DAV/Vault/Folder/WrongCase.md</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        const emptyPrefixXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/dav/Vault/Empty/</d:href>
        <d:propstat>
            <d:prop>
                <d:getetag>W/"empty-px"</d:getetag>
                <d:resourcetype><d:collection/></d:resourcetype>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        expect(
            parseMultiStatusWithScope(ncXml, ncScope, "Folder").map((i) => i.path)
        ).toEqual(["Folder/Note.md"]);
        expect(
            parseMultiStatusWithSelfWithScope(ncXml, ncScope, "Folder").self?.etag
        ).toBe("nc-dir");
        expect(
            parseSingleStatDetailedWithScope(ncXml, ncScope, "Folder/Note.md")
        ).toMatchObject({
            isWeakEtag: true,
            item: { etag: "nc-file", isWeakEtag: true, path: "Folder/Note.md", size: 42 }
        });
        expect(
            parseSingleStatWithScope(ncXml, ncScope, "Folder/Note.md")?.etag
        ).toBe("nc-file");
        expect(isRemoteDirectoryEmptyWithScope(ncXml, ncScope, "Folder")).toBe(false);

        const prefixWithSelf: MultiStatusResult =
            parseMultiStatusWithSelfWithScope(prefixXml, prefixScope, "Folder", {
                expectedOrigin: "https://dav.example.com"
            });
        expect(prefixWithSelf.self?.etag).toBe("px-dir");
        expect(prefixWithSelf.items.map((i) => i.path)).toEqual(["Folder/Note.md"]);
        expect(
            parseMultiStatusWithScope(prefixXml, prefixScope, "Folder").map(
                (i) => i.path
            )
        ).toEqual(["Folder/Note.md"]);
        expect(
            parseSingleStatWithScope(
                prefixXml,
                prefixScope,
                "Folder/Note.md",
                "https://dav.example.com"
            )?.size
        ).toBe(99);
        expect(
            parseSingleStatDetailedWithScope(
                prefixXml,
                prefixScope,
                "Folder/WrongCase.md"
            )
        ).toEqual({ isWeakEtag: false, item: null });
        expect(
            inspectRemoteDirectoryEmptyWithScope(
                emptyPrefixXml,
                prefixScope,
                "Empty",
                "https://dav.example.com"
            )
        ).toEqual({ isEmpty: true, isWeakEtag: true, selfEtag: "empty-px" });
        expect(
            isRemoteDirectoryEmptyWithScope(emptyPrefixXml, prefixScope, "Empty")
        ).toBe(true);
        expect(isRemoteDirectoryEmptyWithScope(prefixXml, prefixScope, "Folder")).toBe(
            false
        );

        // null scope handling matches legacy wrappers
        expect(
            parseSingleStatDetailedWithScope(prefixXml, null, "Folder/Note.md")
        ).toEqual({ isWeakEtag: false, item: null });
        expect(
            inspectRemoteDirectoryEmptyWithScope(emptyPrefixXml, null, "Empty")
        ).toEqual({ isEmpty: false, isWeakEtag: false, selfEtag: "" });
        expect(() => parseMultiStatusWithScope(prefixXml, null, "Folder")).toThrow(
            "no in-scope responses"
        );
        // Legacy wrapper error ordering preserved (XML parse before remoteBaseDir before queriedDirPath)
        expect(() => parseMultiStatus("", "alice", "../bad", "../q")).toThrow(
            "empty body"
        );
        expect(() => parseMultiStatus(ncXml, "alice", "../bad", "../q")).toThrow(
            "Invalid WebDAV remote base directory path"
        );
        expect(() =>
            inspectRemoteDirectoryEmpty(ncXml, "alice", "../bad", "../q")
        ).toThrow("Invalid WebDAV remote base directory path");
        expect(() => parseMultiStatus(ncXml, "alice", "Vault", "../q")).toThrow(
            "Invalid WebDAV queried directory path"
        );
    });

    it("extends buildPropfindBody with validated extra namespaces and properties and rejects invalid inputs", () => {
        const baseline: string = buildPropfindBody();
        const inheritedOnly: Record<string, string> = Object.create({
            oc: "http://owncloud.org/ns"
        }) as Record<string, string>;
        const entriesSpy = vi.spyOn(Object, "entries");
        let omittedResult: string = "";
        let undefinedResult: string = "";
        let emptyPropsResult: string = "";
        let entriesCallsOnOmitted: number = -1;
        try {
            omittedResult = buildPropfindBody();
            undefinedResult = buildPropfindBody(undefined, undefined);
            emptyPropsResult = buildPropfindBody(undefined, []);
            entriesCallsOnOmitted = entriesSpy.mock.calls.length;
        } finally {
            entriesSpy.mockRestore();
        }
        expect(omittedResult).toBe(baseline);
        expect(undefinedResult).toBe(baseline);
        expect(emptyPropsResult).toBe(baseline);
        expect(entriesCallsOnOmitted).toBe(0);
        expect(buildPropfindBody({}, [])).toBe(baseline);
        expect(buildPropfindBody(inheritedOnly, [])).toBe(baseline);

        const extended: string = buildPropfindBody(
            { oc: "http://owncloud.org/ns" },
            ["oc:fileid", "d:quota-available-bytes"]
        );
        expect(extended).toContain(
            '<d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">'
        );
        expect(extended).toContain("<oc:fileid/>");
        expect(extended).toContain("<d:quota-available-bytes/>");
        expect(extended).toContain("<d:resourcetype/>");

        const dOnly: string = buildPropfindBody(undefined, ["d:displayname"]);
        expect(dOnly).toContain('<d:propfind xmlns:d="DAV:">');
        expect(dOnly).toContain("<d:displayname/>");

        const invalidNamespaces: ReadonlyArray<Record<string, string>> = [
            { d: "http://example.com" },
            { xmlns: "http://example.com" },
            { "1bad": "http://example.com" },
            { "bad:prefix": "http://example.com" },
            { oc: "" },
            { oc: 'http://example.com/"' },
            { oc: "http://example.com/'" },
            { oc: "http://example.com/<x>" },
            { oc: "http://example.com/&a" },
            { oc: "http://example.com/\n" }
        ];
        for (const badNs of invalidNamespaces) {
            expect(() => buildPropfindBody(badNs, [])).toThrow();
        }

        for (const badProp of [
            "unprefixed",
            "oc:fileid",
            "d:bad name",
            "d:1bad",
            "d:a:b",
            ""
        ]) {
            expect(() => buildPropfindBody(undefined, [badProp])).toThrow();
        }
    });

    it("builds RFC 4331 quota PROPFIND body as a cached static string", () => {
        const first: string = buildQuotaPropfindBody();
        const second: string = buildQuotaPropfindBody();
        expect(first).toBe(second);
        expect(first).toContain('<d:propfind xmlns:d="DAV:">');
        expect(first).toContain("<d:resourcetype/>");
        expect(first).toContain("<d:quota-available-bytes/>");
        expect(first).toContain("<d:quota-used-bytes/>");
    });

    it("parses RFC 4331 quota responses with strict numeric validation, negative sentinels, scope/origin pinning, and XML safety guards", () => {
        // 1. Positive integers and exact 0 preserved
        const normalXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/</d:href>
        <d:propstat>
            <d:prop>
                <d:resourcetype><d:collection/></d:resourcetype>
                <d:quota-available-bytes> 45634027520 </d:quota-available-bytes>
                <d:quota-used-bytes>+1048576</d:quota-used-bytes>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        const rootScope: NextcloudWebDavScope | null = util.createWebDavScope(
            "alice",
            ""
        );
        expect(rootScope).not.toBeNull();
        const parsedNormal: RemoteQuotaInfo | null = parseQuotaResponse(
            normalXml,
            rootScope,
            "https://cloud.example.com"
        );
        expect(parsedNormal).toEqual({
            availableBytes: 45634027520,
            usedBytes: 1048576
        });
        expect(parseQuotaResponse(normalXml)).toEqual({
            availableBytes: 45634027520,
            usedBytes: 1048576
        });

        // 2. Exact 0 is preserved as 0 (not null)
        const zeroXml: string = `<?xml version="1.0"?>
<multistatus xmlns="DAV:">
    <response>
        <href>/remote.php/dav/files/alice/</href>
        <propstat>
            <prop>
                <quota-available-bytes>0</quota-available-bytes>
                <quota-used-bytes>0</quota-used-bytes>
            </prop>
            <status>HTTP/2 200</status>
        </propstat>
    </response>
</multistatus>`;
        expect(parseQuotaResponse(zeroXml, rootScope)).toEqual({
            availableBytes: 0,
            usedBytes: 0
        });

        // 3. Unsafe positive integer (> Number.MAX_SAFE_INTEGER) clamps to MAX_SAFE_INTEGER
        const hugeXml: string = `<?xml version="1.0"?>
<D:multistatus xmlns:D="DAV:">
    <D:response>
        <D:href>/remote.php/dav/files/alice/</D:href>
        <D:propstat>
            <D:prop>
                <D:quota-available-bytes>999999999999999999999999</D:quota-available-bytes>
                <D:quota-used-bytes>9007199254740993</D:quota-used-bytes>
            </D:prop>
            <D:status>HTTP/1.1 200 OK</D:status>
        </D:propstat>
    </D:response>
</D:multistatus>`;
        expect(parseQuotaResponse(hugeXml, rootScope)).toEqual({
            availableBytes: Number.MAX_SAFE_INTEGER,
            usedBytes: Number.MAX_SAFE_INTEGER
        });

        // 4. Negative sentinels (-3 unlimited, -2 unknown, -1 uncomputed) map to null while preserving sibling field
        for (const sentinel of ["-3", "-2", "-1"]) {
            const sentinelXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/</d:href>
        <d:propstat>
            <d:prop>
                <d:quota-available-bytes>${sentinel}</d:quota-available-bytes>
                <d:quota-used-bytes>8192</d:quota-used-bytes>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
            expect(
                parseQuotaResponse(sentinelXml, rootScope),
                `sentinel ${sentinel} should map availableBytes to null`
            ).toEqual({
                availableBytes: null,
                usedBytes: 8192
            });
        }

        // 5. Non-numeric values map to null; preserves availableBytes when usedBytes is invalid/absent
        for (const badNum of ["", "abc", "12.5", "1e5", "100px", "--5"]) {
            const partialXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/</d:href>
        <d:propstat>
            <d:prop>
                <d:quota-available-bytes>4096</d:quota-available-bytes>
                <d:quota-used-bytes>${badNum}</d:quota-used-bytes>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
            expect(
                parseQuotaResponse(partialXml, rootScope),
                `invalid usedBytes "${badNum}" should become null`
            ).toEqual({
                availableBytes: 4096,
                usedBytes: null
            });
        }

        // 6. Both properties absent, negative, or inside non-200 propstat returns null
        const missingQuotaXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/</d:href>
        <d:propstat>
            <d:prop>
                <d:resourcetype><d:collection/></d:resourcetype>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
        <d:propstat>
            <d:prop>
                <d:quota-available-bytes>1000</d:quota-available-bytes>
                <d:quota-used-bytes>500</d:quota-used-bytes>
            </d:prop>
            <d:status>HTTP/1.1 404 Not Found</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        expect(parseQuotaResponse(missingQuotaXml, rootScope)).toBeNull();

        const bothNegativeXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/</d:href>
        <d:propstat>
            <d:prop>
                <d:quota-available-bytes>-3</d:quota-available-bytes>
                <d:quota-used-bytes>-2</d:quota-used-bytes>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        expect(parseQuotaResponse(bothNegativeXml, rootScope)).toBeNull();

        const emptyResponsesXml: string = `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"/>`;
        expect(parseQuotaResponse(emptyResponsesXml)).toBeNull();
        expect(parseQuotaResponse(emptyResponsesXml, rootScope)).toBeNull();

        // 7. Scope and origin pinning: null scope -> null, skips non-root responses, rejects mismatched origin
        expect(parseQuotaResponse(normalXml, null)).toBeNull();

        const multiResponseXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>https://evil.example.net/remote.php/dav/files/alice/</d:href>
        <d:propstat>
            <d:prop>
                <d:quota-available-bytes>1</d:quota-available-bytes>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/SubFolder/</d:href>
        <d:propstat>
            <d:prop>
                <d:quota-available-bytes>2</d:quota-available-bytes>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>https://cloud.example.com/remote.php/dav/files/alice/</d:href>
        <d:propstat>
            <d:prop>
                <d:quota-available-bytes>999</d:quota-available-bytes>
                <d:quota-used-bytes>111</d:quota-used-bytes>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        expect(
            parseQuotaResponse(
                multiResponseXml,
                rootScope,
                "https://cloud.example.com"
            )
        ).toEqual({ availableBytes: 999, usedBytes: 111 });
        expect(
            parseQuotaResponse(
                multiResponseXml,
                rootScope,
                "https://other.example.com"
            )
        ).toBeNull();

        const prefixScope: PrefixWebDavScope | null =
            util.createPrefixWebDavScope("https://dav.example.com/dav", "");
        const prefixXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/dav/</d:href>
        <d:propstat>
            <d:prop>
                <d:quota-available-bytes>2048</d:quota-available-bytes>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        expect(
            parseQuotaResponse(
                prefixXml,
                prefixScope,
                "https://dav.example.com"
            )
        ).toEqual({ availableBytes: 2048, usedBytes: null });

        // 8. Rejects empty, oversized, malformed, non-multistatus, and DTD/ENTITY XML
        expect(() => parseQuotaResponse("")).toThrow(/empty body/);
        expect(() => parseQuotaResponse("   ")).toThrow(/empty body/);
        expect(() =>
            parseQuotaResponse("a".repeat(MAX_XML_BODY_LENGTH + 1))
        ).toThrow(/maximum length/);
        expect(() =>
            parseQuotaResponse("<d:multistatus><unclosed></d:multistatus>")
        ).toThrow(/Invalid WebDAV XML response/);
        expect(() => parseQuotaResponse("<html><body>Nope</body></html>")).toThrow(
            /missing multistatus root element/
        );
        expect(() =>
            parseQuotaResponse(
                '<!DOCTYPE foo [<!ENTITY xxe "boom">]><d:multistatus xmlns:d="DAV:"/>'
            )
        ).toThrow(/DTD and ENTITY/);
    });

    it("extracts oc:fileid strictly for files when extractTargetProps is supplied and omits it for directories, non-200 propstats, wrong namespaces, or default parser calls", () => {
        const extractor = NEXTCLOUD_TARGET.extractRemoteProps;
        expect(extractor).toBeDefined();

        const xml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:other="http://example.com/ns">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/</d:href>
        <d:propstat>
            <d:prop>
                <d:resourcetype><d:collection/></d:resourcetype>
                <d:getetag>"root-etag"</d:getetag>
                <oc:fileid>1000</oc:fileid>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Folder/</d:href>
        <d:propstat>
            <d:prop>
                <d:resourcetype><d:collection/></d:resourcetype>
                <d:getetag>"dir-etag"</d:getetag>
                <oc:fileid>2000</oc:fileid>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/note.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getlastmodified>Mon, 14 Oct 2026 10:00:00 GMT</d:getlastmodified>
                <d:getcontentlength>42</d:getcontentlength>
                <d:getetag>"etag-note"</d:getetag>
                <d:resourcetype/>
                <oc:fileid>  3001  </oc:fileid>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/wrong-ns.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getcontentlength>10</d:getcontentlength>
                <d:getetag>"etag-wrong"</d:getetag>
                <d:resourcetype/>
                <d:fileid>4001</d:fileid>
                <other:fileid>4002</other:fileid>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/non200.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getcontentlength>10</d:getcontentlength>
                <d:getetag>"etag-404"</d:getetag>
                <d:resourcetype/>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
        <d:propstat>
            <d:prop>
                <oc:fileid>5001</oc:fileid>
            </d:prop>
            <d:status>HTTP/1.1 404 Not Found</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/malformed.md</d:href>
        <d:propstat>
            <d:prop>
                <d:getcontentlength>10</d:getcontentlength>
                <d:getetag>"etag-bad"</d:getetag>
                <d:resourcetype/>
                <oc:fileid>bad/id</oc:fileid>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        // With extractor hook
        const withSelf: MultiStatusResult = parseMultiStatusWithSelf(
            xml,
            "alice",
            "Vault",
            "",
            { extractTargetProps: extractor }
        );
        expect(withSelf.self).not.toBeNull();
        expect(withSelf.self?.remoteFileId).toBeUndefined();
        expect("remoteFileId" in (withSelf.self ?? {})).toBe(false);

        const byPath: Map<string, RemoteItem> = new Map(
            withSelf.items.map((item: RemoteItem) => [item.path, item])
        );
        expect(byPath.get("Folder")?.remoteFileId).toBeUndefined();
        expect("remoteFileId" in (byPath.get("Folder") ?? {})).toBe(false);
        expect(byPath.get("note.md")?.remoteFileId).toBe("3001");
        expect(byPath.get("wrong-ns.md")?.remoteFileId).toBeUndefined();
        expect(byPath.get("non200.md")?.remoteFileId).toBeUndefined();
        expect(byPath.get("malformed.md")?.remoteFileId).toBeUndefined();

        // Without extractor hook, remoteFileId is omitted
        const withoutExtractor: RemoteItem[] = parseMultiStatus(
            xml,
            "alice",
            "Vault",
            ""
        );
        const noteNoExt: RemoteItem | undefined = withoutExtractor.find(
            (item: RemoteItem) => item.path === "note.md"
        );
        expect(noteNoExt?.remoteFileId).toBeUndefined();
        expect("remoteFileId" in (noteNoExt ?? {})).toBe(false);

        // Re-sanitizes untrusted extractor output
        const dirtyItems: RemoteItem[] = parseMultiStatus(
            xml,
            "alice",
            "Vault",
            "",
            {
                extractTargetProps: () => ({ remoteFileId: "bad/../id" })
            }
        );
        expect(
            dirtyItems.find((item: RemoteItem) => item.path === "note.md")
                ?.remoteFileId
        ).toBeUndefined();

        // parseSingleStat* variants propagate extractTargetProps
        const scope: NextcloudWebDavScope | null = util.createWebDavScope(
            "alice",
            "Vault"
        );
        const singleWithExtractor: RemoteItem | null = parseSingleStat(
            xml,
            "alice",
            "Vault",
            "note.md",
            undefined,
            extractor
        );
        expect(singleWithExtractor?.remoteFileId).toBe("3001");
        expect(
            parseSingleStatDetailed(
                xml,
                "alice",
                "Vault",
                "note.md",
                undefined,
                extractor
            ).item?.remoteFileId
        ).toBe("3001");
        expect(
            parseSingleStatWithScope(
                xml,
                scope,
                "note.md",
                undefined,
                extractor
            )?.remoteFileId
        ).toBe("3001");
        expect(
            parseSingleStatDetailedWithScope(
                xml,
                scope,
                "note.md",
                undefined,
                extractor
            ).item?.remoteFileId
        ).toBe("3001");
        expect(
            parseSingleStat(xml, "alice", "Vault", "note.md")?.remoteFileId
        ).toBeUndefined();
        expect(
            parseSingleStat(
                xml,
                "alice",
                "Vault",
                "Folder",
                undefined,
                extractor
            )?.remoteFileId
        ).toBeUndefined();
    });

    it("applies configSyncOptions when filtering invalid remote path warnings in parseMultiStatus()", () => {
        const snippetsXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/.obsidian/snippets/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/.obsidian/snippets/bad%3Aname.css</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        const pluginsXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/.obsidian/plugins/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/.obsidian/plugins/bad%3Aplugin/data.json</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;

        const appearanceEnabled: ConfigSyncOptions = {
            syncConfigAppearance: true,
            syncConfigCoreSettings: false,
            syncConfigPluginList: false
        };

        // Disabled by default: invalid snippet path stays silent
        const disabledWarnings: SyncLogEvent[] = [];
        parseMultiStatus(snippetsXml, "alice", "Vault", ".obsidian/snippets", {
            configDir: ".obsidian",
            warnings: disabledWarnings
        });
        expect(disabledWarnings).toEqual([]);

        // Appearance enabled: invalid path under allowlisted snippets/ emits bounded warning
        const enabledWarnings: SyncLogEvent[] = [];
        parseMultiStatus(snippetsXml, "alice", "Vault", ".obsidian/snippets", {
            configDir: ".obsidian",
            configSyncOptions: appearanceEnabled,
            warnings: enabledWarnings
        });
        expect(enabledWarnings).toHaveLength(1);
        expect(enabledWarnings[0]?.message).toContain(
            ".obsidian/snippets/bad:name.css"
        );

        // Hard-denied plugins/** always stays silent even with all categories enabled
        const pluginWarnings: SyncLogEvent[] = [];
        parseMultiStatus(pluginsXml, "alice", "Vault", ".obsidian/plugins", {
            configDir: ".obsidian",
            configSyncOptions: {
                syncConfigAppearance: true,
                syncConfigCoreSettings: true,
                syncConfigPluginList: true
            },
            warnings: pluginWarnings
        });
        expect(pluginWarnings).toEqual([]);
    });

    it("enforces DAV: namespace URI on RFC 4918/4331 elements, clamps overflowing quota integers, and prefers exact-case stat matches", () => {
        // 1. Non-DAV root elements are rejected
        expect(() =>
            parseMultiStatus(
                '<?xml version="1.0"?><x:multistatus xmlns:x="http://evil.example/ns"/>',
                "alice",
                "Vault"
            )
        ).toThrow("Invalid WebDAV XML response: missing multistatus root element");
        expect(() =>
            parseMultiStatus(
                '<?xml version="1.0"?><multistatus/>',
                "alice",
                "Vault"
            )
        ).toThrow("Invalid WebDAV XML response: missing multistatus root element");

        // 2. Non-DAV elements cannot shadow DAV properties or collection resourcetype
        const shadowedXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:" xmlns:x="http://evil.example/ns">
    <x:response>
        <d:href>/remote.php/dav/files/alice/Vault/EvilResp.md</d:href>
        <d:propstat>
            <d:prop><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </x:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <x:href>/remote.php/dav/files/alice/Vault/WrongHref.md</x:href>
        <d:href>/remote.php/dav/files/alice/Vault/RealFile.md</d:href>
        <d:propstat>
            <d:prop>
                <x:getetag>"spoof-etag"</x:getetag>
                <x:getcontentlength>99999</x:getcontentlength>
                <x:getlastmodified>Mon, 01 Jan 2020 00:00:00 GMT</x:getlastmodified>
                <x:resourcetype><x:collection/></x:resourcetype>
                <d:resourcetype><x:collection/></d:resourcetype>
                <d:getetag>"real-etag"</d:getetag>
                <d:getcontentlength>42</d:getcontentlength>
                <d:getlastmodified>Wed, 14 Oct 2026 18:00:00 GMT</d:getlastmodified>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        const items: RemoteItem[] = parseMultiStatus(shadowedXml, "alice", "Vault", "");
        expect(items).toHaveLength(1);
        expect(items[0]).toEqual({
            etag: "real-etag",
            href: "/remote.php/dav/files/alice/Vault/RealFile.md",
            isDirectory: false,
            mtime: Date.parse("Wed, 14 Oct 2026 18:00:00 GMT"),
            path: "RealFile.md",
            size: 42
        });

        // 3. Non-DAV quota elements cannot shadow DAV quota properties, and >=309-digit quota clamps to MAX_SAFE_INTEGER
        const hugeDigits: string = "9".repeat(320);
        const quotaXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:" xmlns:x="http://evil.example/ns">
    <d:response>
        <d:href>/remote.php/dav/files/alice/</d:href>
        <d:propstat>
            <d:prop>
                <x:quota-available-bytes>1</x:quota-available-bytes>
                <x:quota-used-bytes>2</x:quota-used-bytes>
                <d:quota-available-bytes>${hugeDigits}</d:quota-available-bytes>
                <d:quota-used-bytes>+${hugeDigits}</d:quota-used-bytes>
            </d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        const rootScope: NextcloudWebDavScope | null = util.createWebDavScope("alice", "");
        expect(parseQuotaResponse(quotaXml, rootScope)).toEqual({
            availableBytes: Number.MAX_SAFE_INTEGER,
            usedBytes: Number.MAX_SAFE_INTEGER
        });

        // 4. parseSingleStatDetailedWithScope prefers exact-case match over earlier case-insensitive match
        const mixedCaseXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/note.md</d:href>
        <d:propstat>
            <d:prop><d:getetag>"lower-etag"</d:getetag><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/Note.md</d:href>
        <d:propstat>
            <d:prop><d:getetag>"exact-etag"</d:getetag><d:resourcetype/></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
        const vaultScope: NextcloudWebDavScope | null = util.createWebDavScope("alice", "Vault");
        const exactMatch = parseSingleStatDetailedWithScope(mixedCaseXml, vaultScope, "Note.md");
        expect(exactMatch.item?.path).toBe("Note.md");
        expect(exactMatch.item?.etag).toBe("exact-etag");

        const fallbackMatch = parseSingleStatDetailedWithScope(mixedCaseXml, vaultScope, "NOTE.MD");
        expect(fallbackMatch.item?.path).toBe("note.md");
        expect(fallbackMatch.item?.etag).toBe("lower-etag");
    });

    it("skips redundant getElementsByTagNameNS scan on valid DAV:multistatus and bounds response and skipped-path counts", () => {
        // 1. Valid DAV:multistatus does not trigger second full-DOM getElementsByTagNameNS scan
        const origParse = DOMParser.prototype.parseFromString;
        let nsScanCalls: number = 0;
        const parseSpy = vi
            .spyOn(DOMParser.prototype, "parseFromString")
            .mockImplementation(function (this: DOMParser, text: string, type: DOMParserSupportedType): Document {
                const doc: Document = origParse.call(this, text, type);
                const origGetNS = doc.getElementsByTagNameNS.bind(doc);
                vi.spyOn(doc, "getElementsByTagNameNS").mockImplementation(
                    (ns: string | null, localName: string) => {
                        nsScanCalls += 1;
                        return origGetNS(ns, localName);
                    }
                );
                return doc;
            });
        try {
            const validXml: string = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
    <d:response>
        <d:href>/remote.php/dav/files/alice/Vault/</d:href>
        <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
    </d:response>
</d:multistatus>`;
            parseMultiStatus(validXml, "alice", "Vault", "");
            expect(nsScanCalls).toBe(0);
        } finally {
            parseSpy.mockRestore();
        }

        // 2. Rejects multistatus response counts exceeding MAX_WALK_ITEMS + 1
        const fakeRootEl = {
            children: {
                length: util.MAX_WALK_ITEMS + 2
            },
            localName: "multistatus",
            namespaceURI: "DAV:",
            tagName: "d:multistatus"
        } as unknown as Element;
        const fakeResponseEl = {
            localName: "response",
            namespaceURI: "DAV:",
            tagName: "d:response"
        } as unknown as Element;
        const childrenProxy = new Proxy(
            { length: util.MAX_WALK_ITEMS + 2 },
            {
                get(target, prop): unknown {
                    if (prop === "length") {
                        return target.length;
                    }
                    if (typeof prop === "string" && /^\d+$/.test(prop)) {
                        return fakeResponseEl;
                    }
                    return undefined;
                }
            }
        );
        Object.defineProperty(fakeRootEl, "children", { value: childrenProxy });
        const fakeDoc = {
            documentElement: fakeRootEl,
            getElementsByTagName: (): HTMLCollection =>
                ({ length: 0 }) as unknown as HTMLCollection
        } as unknown as Document;
        const overflowSpy = vi
            .spyOn(DOMParser.prototype, "parseFromString")
            .mockReturnValueOnce(fakeDoc);
        try {
            expect(() =>
                parseMultiStatus('<d:multistatus xmlns:d="DAV:"/>', "alice", "Vault", "")
            ).toThrow(/maximum limit/i);
        } finally {
            overflowSpy.mockRestore();
        }

        // 3. Large invalid-path count stays bounded and tallies omitted accurately
        const invalidTotal: number = 1_100;
        const responses: string[] = [
            '<d:response><d:href>/remote.php/dav/files/alice/Vault/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>'
        ];
        for (let i: number = 0; i < invalidTotal; i += 1) {
            responses.push(
                `<d:response><d:href>/remote.php/dav/files/alice/Vault/bad%3A${i}.md</d:href><d:propstat><d:prop><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
            );
        }
        const tracker: SkippedPathWarningTracker = util.createSkippedPathWarningTracker();
        const warnings: SyncLogEvent[] = [];
        parseMultiStatusWithSelf(
            `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${responses.join("")}</d:multistatus>`,
            "alice",
            "Vault",
            "",
            { emitSummary: false, tracker, warnings }
        );
        expect(warnings).toHaveLength(util.MAX_SKIPPED_PATH_WARNINGS);
        expect(tracker.emitted).toBe(util.MAX_SKIPPED_PATH_WARNINGS);
        expect(tracker.omitted).toBe(invalidTotal - util.MAX_SKIPPED_PATH_WARNINGS);
    });
});
