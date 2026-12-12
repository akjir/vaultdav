import { describe, expect, it } from "vitest";
import type { MultiStatusResult, RemoteItem } from "../src/types";
import {
    buildPropfindBody,
    isRemoteDirectoryEmpty,
    parseMultiStatus,
    parseMultiStatusWithSelf,
    parseSingleStat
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
});

