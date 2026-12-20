import { describe, expect, it, vi } from "vitest";
import {
    analyzeConflictBuffers,
    BINARY_CHECK_BYTES,
    buildMergeDraft,
    computeLineDiff,
    type ConflictDiffResult,
    decodeTextIfValid,
    type DiffLine,
    MAX_DIFF_EDIT_DISTANCE,
    MAX_DIFF_LINES,
    MAX_DIFF_TEXT_BYTES,
    splitTextLines
} from "../src/sync/diff";

function encodeUtf8(text: string): ArrayBuffer {
    const encoded: Uint8Array = new TextEncoder().encode(text);
    const buffer: ArrayBuffer = new ArrayBuffer(encoded.byteLength);
    new Uint8Array(buffer).set(encoded);
    return buffer;
}

function fromBytes(bytes: ReadonlyArray<number>): ArrayBuffer {
    const buffer: ArrayBuffer = new ArrayBuffer(bytes.length);
    const view: Uint8Array = new Uint8Array(buffer);
    for (let i: number = 0; i < bytes.length; i += 1) {
        view[i] = bytes[i] ?? 0;
    }
    return buffer;
}

describe("Zero-dependency line diff engine (src/sync/diff.ts)", () => {
    it("exports expected diff and binary guard constants", () => {
        expect(BINARY_CHECK_BYTES).toBe(8192);
        expect(MAX_DIFF_EDIT_DISTANCE).toBe(1500);
        expect(MAX_DIFF_LINES).toBe(5000);
        expect(MAX_DIFF_TEXT_BYTES).toBe(1024 * 1024);
    });

    it("decodeTextIfValid decodes valid UTF-8 and rejects null-byte binaries, invalid UTF-8, and oversized buffers", () => {
        const markdown: string = "# Heading\n\nHello UTF-8: café 日本語\n";
        expect(decodeTextIfValid(encodeUtf8(markdown))).toBe(markdown);
        expect(decodeTextIfValid(new ArrayBuffer(0))).toBe("");

        // PNG header with null bytes
        const pngHeader: ArrayBuffer = fromBytes([
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00,
            0x0d
        ]);
        expect(decodeTextIfValid(pngHeader)).toBeNull();

        // PDF with embedded null byte within BINARY_CHECK_BYTES
        const pdfBuffer: ArrayBuffer = new ArrayBuffer(128);
        const pdfWithNull: Uint8Array = new Uint8Array(pdfBuffer);
        pdfWithNull.fill(0x41);
        pdfWithNull[64] = 0x00;
        expect(decodeTextIfValid(pdfBuffer)).toBeNull();

        // Null byte at last inspected index (BINARY_CHECK_BYTES - 1)
        const boundaryBuffer: ArrayBuffer = new ArrayBuffer(BINARY_CHECK_BYTES);
        const boundaryNull: Uint8Array = new Uint8Array(boundaryBuffer);
        boundaryNull.fill(0x61);
        boundaryNull[BINARY_CHECK_BYTES - 1] = 0x00;
        expect(decodeTextIfValid(boundaryBuffer)).toBeNull();

        // Invalid UTF-8 byte sequence (0xFF 0xFE) without null bytes
        expect(decodeTextIfValid(fromBytes([0xff, 0xfe, 0xfd]))).toBeNull();
        expect(decodeTextIfValid(fromBytes([0xc3, 0x28]))).toBeNull();

        // Oversized buffer rejected against custom and default limits
        expect(decodeTextIfValid(encodeUtf8("abcdef"), 5)).toBeNull();
        expect(decodeTextIfValid(encodeUtf8("abcde"), 5)).toBe("abcde");
        expect(decodeTextIfValid(new ArrayBuffer(0), 0)).toBe("");
        expect(decodeTextIfValid(encodeUtf8("a"), 0)).toBeNull();

        // Non-finite or negative maxBytes falls back to MAX_DIFF_TEXT_BYTES
        expect(decodeTextIfValid(encodeUtf8("hello"), Number.NaN)).toBe("hello");
        expect(decodeTextIfValid(encodeUtf8("hello"), -10)).toBe("hello");
        expect(
            decodeTextIfValid(encodeUtf8("hello"), Number.POSITIVE_INFINITY)
        ).toBe("hello");

        const oversized: ArrayBuffer = new ArrayBuffer(MAX_DIFF_TEXT_BYTES + 1);
        new Uint8Array(oversized).fill(0x61);
        expect(decodeTextIfValid(oversized)).toBeNull();
    });

    it("splitTextLines normalizes CRLF and standalone CR and round-trips losslessly", () => {
        expect(splitTextLines("")).toEqual([]);
        expect(splitTextLines("single")).toEqual(["single"]);
        expect(splitTextLines("a\nb\n")).toEqual(["a", "b", ""]);
        expect(splitTextLines("a\r\nb\rc\r\n")).toEqual(["a", "b", "c", ""]);
        expect(splitTextLines("a\r\nb\rc").join("\n")).toBe("a\nb\nc");
    });

    it("computeLineDiff computes accurate context, remove, and add lines with 1-based line numbers", () => {
        expect(computeLineDiff("", "")).toEqual([]);

        const identical: DiffLine[] | null = computeLineDiff(
            "line 1\nline 2",
            "line 1\r\nline 2"
        );
        expect(identical).toEqual([
            {
                localLineNumber: 1,
                remoteLineNumber: 1,
                text: "line 1",
                type: "context"
            },
            {
                localLineNumber: 2,
                remoteLineNumber: 2,
                text: "line 2",
                type: "context"
            }
        ]);

        const addOnly: DiffLine[] | null = computeLineDiff("", "first\nsecond");
        expect(addOnly).toEqual([
            {
                localLineNumber: null,
                remoteLineNumber: 1,
                text: "first",
                type: "add"
            },
            {
                localLineNumber: null,
                remoteLineNumber: 2,
                text: "second",
                type: "add"
            }
        ]);

        const removeOnly: DiffLine[] | null = computeLineDiff(
            "first\nsecond",
            ""
        );
        expect(removeOnly).toEqual([
            {
                localLineNumber: 1,
                remoteLineNumber: null,
                text: "first",
                type: "remove"
            },
            {
                localLineNumber: 2,
                remoteLineNumber: null,
                text: "second",
                type: "remove"
            }
        ]);

        const mixed: DiffLine[] | null = computeLineDiff(
            "header\nkeep\nlocal change\nfooter",
            "header\nkeep\nremote change\nextra remote\nfooter"
        );
        expect(mixed).toEqual([
            {
                localLineNumber: 1,
                remoteLineNumber: 1,
                text: "header",
                type: "context"
            },
            {
                localLineNumber: 2,
                remoteLineNumber: 2,
                text: "keep",
                type: "context"
            },
            {
                localLineNumber: 3,
                remoteLineNumber: null,
                text: "local change",
                type: "remove"
            },
            {
                localLineNumber: null,
                remoteLineNumber: 3,
                text: "remote change",
                type: "add"
            },
            {
                localLineNumber: null,
                remoteLineNumber: 4,
                text: "extra remote",
                type: "add"
            },
            {
                localLineNumber: 4,
                remoteLineNumber: 5,
                text: "footer",
                type: "context"
            }
        ]);
    });

    it("computeLineDiff enforces MAX_DIFF_LINES and degrades losslessly beyond MAX_DIFF_EDIT_DISTANCE", () => {
        const tooManyLocal: string = Array.from(
            { length: MAX_DIFF_LINES + 1 },
            (_unused: unknown, i: number): string => `line-${i}`
        ).join("\n");
        expect(computeLineDiff(tooManyLocal, "line-0")).toBeNull();
        expect(computeLineDiff("line-0", tooManyLocal)).toBeNull();

        // Exact boundary (MAX_DIFF_LINES) succeeds via prefix/suffix trim
        const exactBoundary: string = Array.from(
            { length: MAX_DIFF_LINES },
            (_unused: unknown, i: number): string => `line-${i}`
        ).join("\n");
        const exactDiff: DiffLine[] | null = computeLineDiff(
            exactBoundary,
            exactBoundary
        );
        expect(exactDiff).not.toBeNull();
        expect(exactDiff?.length).toBe(MAX_DIFF_LINES);

        // Divergent middle exceeding MAX_DIFF_EDIT_DISTANCE (1500):
        // 800 completely different local middle lines + 800 completely different remote middle lines => D = 1600 > 1500
        const midCount: number = 800;
        const localLines: string[] = [
            "prefix-1",
            "prefix-2",
            ...Array.from(
                { length: midCount },
                (_unused: unknown, i: number): string => `local-only-${i}`
            ),
            "suffix-1"
        ];
        const remoteLines: string[] = [
            "prefix-1",
            "prefix-2",
            ...Array.from(
                { length: midCount },
                (_unused: unknown, i: number): string => `remote-only-${i}`
            ),
            "suffix-1"
        ];
        const degraded: DiffLine[] | null = computeLineDiff(
            localLines.join("\n"),
            remoteLines.join("\n")
        );
        expect(degraded).not.toBeNull();
        const safeDegraded: DiffLine[] = degraded ?? [];
        expect(safeDegraded.length).toBe(2 + midCount + midCount + 1);
        expect(safeDegraded[0]).toEqual({
            localLineNumber: 1,
            remoteLineNumber: 1,
            text: "prefix-1",
            type: "context"
        });
        expect(safeDegraded[1]).toEqual({
            localLineNumber: 2,
            remoteLineNumber: 2,
            text: "prefix-2",
            type: "context"
        });
        expect(safeDegraded[2]).toEqual({
            localLineNumber: 3,
            remoteLineNumber: null,
            text: "local-only-0",
            type: "remove"
        });
        expect(safeDegraded[2 + midCount - 1]).toEqual({
            localLineNumber: 2 + midCount,
            remoteLineNumber: null,
            text: `local-only-${midCount - 1}`,
            type: "remove"
        });
        expect(safeDegraded[2 + midCount]).toEqual({
            localLineNumber: null,
            remoteLineNumber: 3,
            text: "remote-only-0",
            type: "add"
        });
        expect(safeDegraded[2 + midCount + midCount - 1]).toEqual({
            localLineNumber: null,
            remoteLineNumber: 2 + midCount,
            text: `remote-only-${midCount - 1}`,
            type: "add"
        });
        expect(safeDegraded[safeDegraded.length - 1]).toEqual({
            localLineNumber: localLines.length,
            remoteLineNumber: remoteLines.length,
            text: "suffix-1",
            type: "context"
        });

        // Exact MAX_DIFF_EDIT_DISTANCE (1500) succeeds via Myers trace and preserves shared inner anchor
        const beforeCount: number = MAX_DIFF_EDIT_DISTANCE / 2 - 2;
        const exactDistLocal: string = [
            ...Array.from(
                { length: beforeCount },
                (_unused: unknown, i: number): string => `l-a-${i}`
            ),
            "shared-middle-anchor",
            "l-b-0",
            "l-b-1"
        ].join("\n");
        const exactDistRemote: string = [
            ...Array.from(
                { length: beforeCount },
                (_unused: unknown, i: number): string => `r-a-${i}`
            ),
            "shared-middle-anchor",
            "r-b-0",
            "r-b-1"
        ].join("\n");
        const exactDistLines: DiffLine[] | null = computeLineDiff(
            exactDistLocal,
            exactDistRemote
        );
        expect(exactDistLines).not.toBeNull();
        expect(
            (exactDistLines ?? []).some(
                (line: DiffLine): boolean =>
                    line.type === "context" &&
                    line.text === "shared-middle-anchor"
            )
        ).toBe(true);
    });

    it("computeLineDiff preserves exact local and remote line reconstruction across reordered and duplicated lines", () => {
        const cases: ReadonlyArray<readonly [string, string]> = [
            ["a\nb\nc\nb\na", "b\na\nc\na\nb"],
            ["x\ny\nz", "y\nx\nw\nz"],
            ["dup\ndup\nmid\ndup", "dup\nchanged\ndup\ndup\nend"],
            ["only-local", "only-remote"],
            ["a\nb\nc", "a\nx\nb\ny\nc\nz"],
            ["line1\n", "line1\nline2\n"],
            [
                "anchor",
                Array.from(
                    { length: 25 },
                    (_unused: unknown, i: number): string =>
                        i === 12 ? "anchor" : `remote-${i}`
                ).join("\n")
            ],
            [
                Array.from(
                    { length: 25 },
                    (_unused: unknown, i: number): string =>
                        i === 12 ? "anchor" : `local-${i}`
                ).join("\n"),
                "anchor"
            ]
        ];
        for (const [localText, remoteText] of cases) {
            const diff: DiffLine[] | null = computeLineDiff(
                localText,
                remoteText
            );
            expect(diff, `diff must succeed for ${JSON.stringify(localText)}`).not.toBeNull();
            const lines: DiffLine[] = diff ?? [];
            const reconstructedLocal: string[] = [];
            const reconstructedRemote: string[] = [];
            let expectedLocalNum: number = 1;
            let expectedRemoteNum: number = 1;
            for (const line of lines) {
                if (line.type === "context" || line.type === "remove") {
                    expect(line.localLineNumber).toBe(expectedLocalNum);
                    expectedLocalNum += 1;
                    reconstructedLocal.push(line.text);
                } else {
                    expect(line.localLineNumber).toBeNull();
                }
                if (line.type === "context" || line.type === "add") {
                    expect(line.remoteLineNumber).toBe(expectedRemoteNum);
                    expectedRemoteNum += 1;
                    reconstructedRemote.push(line.text);
                } else {
                    expect(line.remoteLineNumber).toBeNull();
                }
            }
            expect(reconstructedLocal).toEqual(splitTextLines(localText));
            expect(reconstructedRemote).toEqual(splitTextLines(remoteText));
        }
    });

    it("buildMergeDraft wraps two-sided, add-only, and remove-only conflict runs while preserving context", () => {
        expect(buildMergeDraft([])).toBe("");

        const twoSided: DiffLine[] =
            computeLineDiff("a\nlocal\nc", "a\nremote\nc") ?? [];
        expect(buildMergeDraft(twoSided)).toBe(
            [
                "a",
                "<<<<<<< Local",
                "local",
                "=======",
                "remote",
                ">>>>>>> Remote",
                "c"
            ].join("\n")
        );

        const addOnly: DiffLine[] =
            computeLineDiff("start\nend", "start\nadded-1\nadded-2\nend") ?? [];
        expect(buildMergeDraft(addOnly)).toBe(
            [
                "start",
                "<<<<<<< Local",
                "=======",
                "added-1",
                "added-2",
                ">>>>>>> Remote",
                "end"
            ].join("\n")
        );

        const removeOnly: DiffLine[] =
            computeLineDiff("start\nremoved-1\nend", "start\nend") ?? [];
        expect(buildMergeDraft(removeOnly)).toBe(
            [
                "start",
                "<<<<<<< Local",
                "removed-1",
                "=======",
                ">>>>>>> Remote",
                "end"
            ].join("\n")
        );

        const multiHunk: DiffLine[] =
            computeLineDiff("a\nL1\nmid\nL2\nz", "a\nR1\nmid\nR2\nz") ?? [];
        expect(buildMergeDraft(multiHunk)).toBe(
            [
                "a",
                "<<<<<<< Local",
                "L1",
                "=======",
                "R1",
                ">>>>>>> Remote",
                "mid",
                "<<<<<<< Local",
                "L2",
                "=======",
                "R2",
                ">>>>>>> Remote",
                "z"
            ].join("\n")
        );
    });

    it("analyzeConflictBuffers enforces size, binary, and line-count limits in order and returns diff+mergeDraft for text", () => {
        const oversizedBinary: ArrayBuffer = new ArrayBuffer(
            MAX_DIFF_TEXT_BYTES + 1
        );
        const smallText: ArrayBuffer = encodeUtf8("hello");

        // Size check precedes binary check
        const largeLocal: ConflictDiffResult = analyzeConflictBuffers(
            oversizedBinary,
            smallText
        );
        expect(largeLocal).toEqual({ isTextDiff: false, reason: "too_large" });

        const largeRemote: ConflictDiffResult = analyzeConflictBuffers(
            smallText,
            oversizedBinary
        );
        expect(largeRemote).toEqual({ isTextDiff: false, reason: "too_large" });

        // Binary detection (null byte or invalid UTF-8)
        const binaryBuf: ArrayBuffer = fromBytes([0x00, 0x01, 0x02]);
        expect(analyzeConflictBuffers(binaryBuf, smallText)).toEqual({
            isTextDiff: false,
            reason: "binary"
        });
        expect(
            analyzeConflictBuffers(smallText, fromBytes([0xff, 0xfe]))
        ).toEqual({
            isTextDiff: false,
            reason: "binary"
        });

        // Line-count limit
        const manyLines: ArrayBuffer = encodeUtf8(
            Array.from(
                { length: MAX_DIFF_LINES + 1 },
                (_unused: unknown, i: number): string => `l${i}`
            ).join("\n")
        );
        expect(analyzeConflictBuffers(manyLines, smallText)).toEqual({
            isTextDiff: false,
            reason: "too_many_lines"
        });

        // Valid text conflict
        const textResult: ConflictDiffResult = analyzeConflictBuffers(
            encodeUtf8("title\nlocal body"),
            encodeUtf8("title\nremote body")
        );
        expect(textResult.isTextDiff).toBe(true);
        if (textResult.isTextDiff) {
            expect(textResult.lines).toEqual([
                {
                    localLineNumber: 1,
                    remoteLineNumber: 1,
                    text: "title",
                    type: "context"
                },
                {
                    localLineNumber: 2,
                    remoteLineNumber: null,
                    text: "local body",
                    type: "remove"
                },
                {
                    localLineNumber: null,
                    remoteLineNumber: 2,
                    text: "remote body",
                    type: "add"
                }
            ]);
            expect(textResult.mergeDraft).toBe(
                [
                    "title",
                    "<<<<<<< Local",
                    "local body",
                    "=======",
                    "remote body",
                    ">>>>>>> Remote"
                ].join("\n")
            );
        }
    });

    it("rejects binary buffers with null bytes beyond BINARY_CHECK_BYTES and fast-falls back on length-divergent diffs", () => {
        const paddedBuffer: ArrayBuffer = new ArrayBuffer(
            BINARY_CHECK_BYTES + 64
        );
        const paddedBytes: Uint8Array = new Uint8Array(paddedBuffer);
        paddedBytes.fill(0x61); // 'a'
        paddedBytes[BINARY_CHECK_BYTES + 10] = 0x00;
        expect(decodeTextIfValid(paddedBuffer)).toBeNull();
        expect(
            analyzeConflictBuffers(paddedBuffer, encodeUtf8("plain"))
        ).toEqual({
            isTextDiff: false,
            reason: "binary"
        });

        const longLocal: string = Array.from(
            { length: 4000 },
            (_u: unknown, i: number): string => `L-${i}`
        ).join("\n");
        const shortRemote: string = Array.from(
            { length: 100 },
            (_u: unknown, i: number): string => `R-${i}`
        ).join("\n");
        const startMs: number = performance.now();
        const diff: DiffLine[] | null = computeLineDiff(longLocal, shortRemote);
        const elapsedMs: number = performance.now() - startMs;
        expect(diff).not.toBeNull();
        expect(diff?.length).toBe(4100);
        expect(elapsedMs).toBeLessThan(100);
    });

    it("short-circuits binary local buffers in analyzeConflictBuffers before decoding remoteContent", () => {
        const decodeSpy = vi.spyOn(TextDecoder.prototype, "decode");
        try {
            const nullByteLocal: ArrayBuffer = fromBytes([0x00, 0x41, 0x42]);
            const validRemote: ArrayBuffer = encodeUtf8("remote text content");

            expect(analyzeConflictBuffers(nullByteLocal, validRemote)).toEqual({
                isTextDiff: false,
                reason: "binary"
            });
            expect(decodeSpy).toHaveBeenCalledTimes(0);

            const invalidUtf8Local: ArrayBuffer = fromBytes([0xff, 0xfe, 0xfd]);
            expect(
                analyzeConflictBuffers(invalidUtf8Local, validRemote)
            ).toEqual({
                isTextDiff: false,
                reason: "binary"
            });
            expect(decodeSpy).toHaveBeenCalledTimes(1);
        } finally {
            decodeSpy.mockRestore();
        }
    });

    it("preserves UTF-8 BOM bytes in decodeTextIfValid, conflict diffs, and merge drafts", () => {
        const bomBuffer: ArrayBuffer = fromBytes([
            0xef, 0xbb, 0xbf, 0x68, 0x65, 0x6c, 0x6c, 0x6f
        ]);
        const plainBuffer: ArrayBuffer = encodeUtf8("hello");

        expect(decodeTextIfValid(bomBuffer)).toBe("\uFEFFhello");

        const bomDiff: ConflictDiffResult = analyzeConflictBuffers(
            bomBuffer,
            plainBuffer
        );
        expect(bomDiff.isTextDiff).toBe(true);
        if (bomDiff.isTextDiff) {
            expect(bomDiff.lines).toEqual([
                {
                    localLineNumber: 1,
                    remoteLineNumber: null,
                    text: "\uFEFFhello",
                    type: "remove"
                },
                {
                    localLineNumber: null,
                    remoteLineNumber: 1,
                    text: "hello",
                    type: "add"
                }
            ]);
            expect(bomDiff.mergeDraft).toContain("\uFEFFhello");
        }

        const bothBom: ConflictDiffResult = analyzeConflictBuffers(
            bomBuffer,
            fromBytes([
                0xef, 0xbb, 0xbf, 0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x0a, 0x72
            ])
        );
        expect(bothBom.isTextDiff).toBe(true);
        if (bothBom.isTextDiff) {
            expect(bothBom.mergeDraft.startsWith("\uFEFFhello\n")).toBe(true);
        }
    });

    it("short-circuits oversized local line counts before decoding remoteContent and splits lines single-pass without String.prototype.replace", () => {
        const decodeSpy = vi.spyOn(TextDecoder.prototype, "decode");
        const replaceSpy = vi.spyOn(String.prototype, "replace");
        try {
            expect(splitTextLines("\r")).toEqual(["", ""]);
            expect(splitTextLines("\n")).toEqual(["", ""]);
            expect(splitTextLines("\r\n")).toEqual(["", ""]);
            expect(splitTextLines("a\r\rb")).toEqual(["a", "", "b"]);
            expect(splitTextLines("a\n\rb")).toEqual(["a", "", "b"]);
            expect(splitTextLines("a\r")).toEqual(["a", ""]);
            expect(replaceSpy).toHaveBeenCalledTimes(0);

            const tooManyLocal: ArrayBuffer = encodeUtf8(
                "x\n".repeat(MAX_DIFF_LINES)
            );
            const validRemote: ArrayBuffer = encodeUtf8("remote text");
            expect(analyzeConflictBuffers(tooManyLocal, validRemote)).toEqual({
                isTextDiff: false,
                reason: "too_many_lines"
            });
            expect(decodeSpy).toHaveBeenCalledTimes(1);
            expect(replaceSpy).toHaveBeenCalledTimes(0);
        } finally {
            decodeSpy.mockRestore();
            replaceSpy.mockRestore();
        }
    });
});
