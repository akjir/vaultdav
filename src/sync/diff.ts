export type ConflictDiffResult =
    | {
          isTextDiff: true;
          lines: DiffLine[];
          mergeDraft: string;
      }
    | {
          isTextDiff: false;
          reason: ConflictDiffSkipReason;
      };

export type ConflictDiffSkipReason = "binary" | "too_large" | "too_many_lines";

export interface DiffLine {
    localLineNumber: number | null;
    remoteLineNumber: number | null;
    text: string;
    type: DiffLineType;
}

export type DiffLineType = "add" | "context" | "remove";

interface MyersPoint {
    x: number;
    y: number;
}

interface MyersStepResult {
    reachedEnd: boolean;
    vector: Int32Array;
}

export const BINARY_CHECK_BYTES: number = 8192;
export const MAX_DIFF_EDIT_DISTANCE: number = 1500;
export const MAX_DIFF_LINES: number = 5000;
export const MAX_DIFF_TEXT_BYTES: number = 1024 * 1024;

const UTF8_DECODER: TextDecoder = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true
});

function advanceMyersSnake(
    localMid: ReadonlyArray<string>,
    remoteMid: ReadonlyArray<string>,
    startX: number,
    startY: number
): number {
    let x: number = startX;
    let y: number = startY;
    while (
        x >= 0 &&
        y >= 0 &&
        x < localMid.length &&
        y < remoteMid.length &&
        localMid[x] === remoteMid[y]
    ) {
        x += 1;
        y += 1;
    }
    return x;
}

export function analyzeConflictBuffers(
    localContent: ArrayBuffer,
    remoteContent: ArrayBuffer
): ConflictDiffResult {
    if (
        localContent.byteLength > MAX_DIFF_TEXT_BYTES ||
        remoteContent.byteLength > MAX_DIFF_TEXT_BYTES
    ) {
        return { isTextDiff: false, reason: "too_large" };
    }
    const localText: string | null = decodeTextIfValid(localContent);
    if (localText === null) {
        return { isTextDiff: false, reason: "binary" };
    }
    const localLines: string[] | null = splitTextLinesBounded(
        localText,
        MAX_DIFF_LINES
    );
    if (localLines === null) {
        return { isTextDiff: false, reason: "too_many_lines" };
    }
    const remoteText: string | null = decodeTextIfValid(remoteContent);
    if (remoteText === null) {
        return { isTextDiff: false, reason: "binary" };
    }
    const remoteLines: string[] | null = splitTextLinesBounded(
        remoteText,
        MAX_DIFF_LINES
    );
    if (remoteLines === null) {
        return { isTextDiff: false, reason: "too_many_lines" };
    }
    const lines: DiffLine[] = computeLineDiffFromLines(localLines, remoteLines);
    return {
        isTextDiff: true,
        lines,
        mergeDraft: buildMergeDraft(lines)
    };
}

function appendContextLines(
    output: DiffLine[],
    lines: ReadonlyArray<string>,
    localStart: number,
    remoteStart: number,
    count: number
): void {
    for (let i: number = 0; i < count; i += 1) {
        output.push({
            localLineNumber: localStart + i + 1,
            remoteLineNumber: remoteStart + i + 1,
            text: lines[localStart + i] ?? "",
            type: "context"
        });
    }
}

function appendFallbackMiddleLines(
    output: DiffLine[],
    localMid: ReadonlyArray<string>,
    remoteMid: ReadonlyArray<string>,
    prefixLen: number
): void {
    for (let i: number = 0; i < localMid.length; i += 1) {
        output.push({
            localLineNumber: prefixLen + i + 1,
            remoteLineNumber: null,
            text: localMid[i] ?? "",
            type: "remove"
        });
    }
    for (let i: number = 0; i < remoteMid.length; i += 1) {
        output.push({
            localLineNumber: null,
            remoteLineNumber: prefixLen + i + 1,
            text: remoteMid[i] ?? "",
            type: "add"
        });
    }
}

function appendMyersBacktrackLines(
    output: DiffLine[],
    localMid: ReadonlyArray<string>,
    remoteMid: ReadonlyArray<string>,
    trace: ReadonlyArray<Int32Array>,
    prefixLen: number
): void {
    let x: number = localMid.length;
    let y: number = remoteMid.length;
    const reversed: DiffLine[] = [];

    for (let editDist: number = trace.length - 1; editDist >= 1; editDist -= 1) {
        const prevV: Int32Array | undefined = trace[editDist - 1];
        if (prevV === undefined) {
            break;
        }
        const diag: number = x - y;
        const rightPrevIdx: number = (diag + editDist) >> 1;
        const leftPrevIdx: number = rightPrevIdx - 1;
        const cameFromInsert: boolean =
            diag === -editDist ||
            (diag !== editDist &&
                (prevV[leftPrevIdx] ?? 0) < (prevV[rightPrevIdx] ?? 0));
        const prevDiag: number = cameFromInsert ? diag + 1 : diag - 1;
        const prevX: number =
            prevV[cameFromInsert ? rightPrevIdx : leftPrevIdx] ?? 0;
        const prevY: number = prevX - prevDiag;
        const afterSnake: MyersPoint = pushReverseSnake(
            reversed,
            localMid,
            x,
            y,
            prevX,
            prevY,
            prefixLen
        );
        x = afterSnake.x;
        y = afterSnake.y;
        if (cameFromInsert) {
            y -= 1;
            reversed.push({
                localLineNumber: null,
                remoteLineNumber: prefixLen + y + 1,
                text: remoteMid[y] ?? "",
                type: "add"
            });
        } else {
            x -= 1;
            reversed.push({
                localLineNumber: prefixLen + x + 1,
                remoteLineNumber: null,
                text: localMid[x] ?? "",
                type: "remove"
            });
        }
    }

    pushReverseSnake(reversed, localMid, x, y, 0, 0, prefixLen);
    for (let i: number = reversed.length - 1; i >= 0; i -= 1) {
        const line: DiffLine | undefined = reversed[i];
        if (line !== undefined) {
            output.push(line);
        }
    }
}

export function buildMergeDraft(lines: ReadonlyArray<DiffLine>): string {
    const output: string[] = [];
    let localRun: string[] = [];
    let remoteRun: string[] = [];

    for (const line of lines) {
        if (line.type === "context") {
            flushConflictRun(output, localRun, remoteRun);
            localRun = [];
            remoteRun = [];
            output.push(line.text);
        } else if (line.type === "remove") {
            localRun.push(line.text);
        } else {
            remoteRun.push(line.text);
        }
    }

    flushConflictRun(output, localRun, remoteRun);
    return output.join("\n");
}

export function computeLineDiff(
    localText: string,
    remoteText: string
): DiffLine[] | null {
    const localLines: string[] | null = splitTextLinesBounded(
        localText,
        MAX_DIFF_LINES
    );
    if (localLines === null) {
        return null;
    }
    const remoteLines: string[] | null = splitTextLinesBounded(
        remoteText,
        MAX_DIFF_LINES
    );
    if (remoteLines === null) {
        return null;
    }
    return computeLineDiffFromLines(localLines, remoteLines);
}

function computeLineDiffFromLines(
    localLines: ReadonlyArray<string>,
    remoteLines: ReadonlyArray<string>
): DiffLine[] {

    const minLen: number = Math.min(localLines.length, remoteLines.length);
    let prefixLen: number = 0;
    while (
        prefixLen < minLen &&
        localLines[prefixLen] === remoteLines[prefixLen]
    ) {
        prefixLen += 1;
    }

    const maxSuffix: number = minLen - prefixLen;
    let suffixLen: number = 0;
    while (
        suffixLen < maxSuffix &&
        localLines[localLines.length - 1 - suffixLen] ===
            remoteLines[remoteLines.length - 1 - suffixLen]
    ) {
        suffixLen += 1;
    }

    const output: DiffLine[] = [];
    appendContextLines(output, localLines, 0, 0, prefixLen);

    const localMid: string[] = localLines.slice(
        prefixLen,
        localLines.length - suffixLen
    );
    const remoteMid: string[] = remoteLines.slice(
        prefixLen,
        remoteLines.length - suffixLen
    );

    const maxEditDistance: number = Math.min(
        MAX_DIFF_EDIT_DISTANCE,
        localMid.length + remoteMid.length
    );
    if (
        localMid.length === 0 ||
        remoteMid.length === 0 ||
        Math.abs(localMid.length - remoteMid.length) > maxEditDistance
    ) {
        appendFallbackMiddleLines(output, localMid, remoteMid, prefixLen);
    } else {
        const trace: Int32Array[] | null = findMyersTrace(
            localMid,
            remoteMid,
            maxEditDistance
        );
        if (trace === null) {
            appendFallbackMiddleLines(output, localMid, remoteMid, prefixLen);
        } else {
            appendMyersBacktrackLines(
                output,
                localMid,
                remoteMid,
                trace,
                prefixLen
            );
        }
    }

    appendContextLines(
        output,
        localLines,
        localLines.length - suffixLen,
        remoteLines.length - suffixLen,
        suffixLen
    );
    return output;
}

function computeMyersStep(
    localMid: ReadonlyArray<string>,
    remoteMid: ReadonlyArray<string>,
    prevV: Int32Array,
    editDist: number
): MyersStepResult {
    const localLen: number = localMid.length;
    const remoteLen: number = remoteMid.length;
    const vector: Int32Array = new Int32Array(editDist + 1);

    for (let slot: number = 0; slot <= editDist; slot += 1) {
        const diag: number = slot * 2 - editDist;
        const moveDown: boolean =
            slot === 0 ||
            (slot !== editDist &&
                (prevV[slot - 1] ?? 0) < (prevV[slot] ?? 0));
        const startX: number = moveDown
            ? (prevV[slot] ?? 0)
            : (prevV[slot - 1] ?? 0) + 1;
        const startY: number = startX - diag;
        const endX: number = advanceMyersSnake(
            localMid,
            remoteMid,
            startX,
            startY
        );
        vector[slot] = endX;
        if (endX === localLen && endX - diag === remoteLen) {
            return { reachedEnd: true, vector };
        }
    }
    return { reachedEnd: false, vector };
}

export function decodeTextIfValid(
    buffer: ArrayBuffer,
    maxBytes: number = MAX_DIFF_TEXT_BYTES
): string | null {
    const safeMaxBytes: number =
        Number.isFinite(maxBytes) && maxBytes >= 0
            ? Math.floor(maxBytes)
            : MAX_DIFF_TEXT_BYTES;
    if (buffer.byteLength > safeMaxBytes) {
        return null;
    }
    const view: Uint8Array = new Uint8Array(buffer);
    if (view.indexOf(0) !== -1) {
        return null;
    }
    try {
        return UTF8_DECODER.decode(view);
    } catch {
        return null;
    }
}

function findMyersTrace(
    localMid: ReadonlyArray<string>,
    remoteMid: ReadonlyArray<string>,
    maxEditDistance: number
): Int32Array[] | null {
    const localLen: number = localMid.length;
    const remoteLen: number = remoteMid.length;
    const initialX: number = advanceMyersSnake(localMid, remoteMid, 0, 0);
    const v0: Int32Array = new Int32Array(1);
    v0[0] = initialX;
    const trace: Int32Array[] = [v0];
    if (initialX === localLen && initialX === remoteLen) {
        return trace;
    }

    for (let editDist: number = 1; editDist <= maxEditDistance; editDist += 1) {
        const prevV: Int32Array = trace[editDist - 1] ?? v0;
        const step: MyersStepResult = computeMyersStep(
            localMid,
            remoteMid,
            prevV,
            editDist
        );
        trace.push(step.vector);
        if (step.reachedEnd) {
            return trace;
        }
    }
    return null;
}

function flushConflictRun(
    output: string[],
    localRun: ReadonlyArray<string>,
    remoteRun: ReadonlyArray<string>
): void {
    if (localRun.length === 0 && remoteRun.length === 0) {
        return;
    }
    output.push("<<<<<<< Local");
    for (const line of localRun) {
        output.push(line);
    }
    output.push("=======");
    for (const line of remoteRun) {
        output.push(line);
    }
    output.push(">>>>>>> Remote");
}

function pushReverseSnake(
    reversed: DiffLine[],
    localMid: ReadonlyArray<string>,
    startX: number,
    startY: number,
    stopX: number,
    stopY: number,
    prefixLen: number
): MyersPoint {
    let x: number = startX;
    let y: number = startY;
    while (x > stopX && y > stopY) {
        x -= 1;
        y -= 1;
        reversed.push({
            localLineNumber: prefixLen + x + 1,
            remoteLineNumber: prefixLen + y + 1,
            text: localMid[x] ?? "",
            type: "context"
        });
    }
    return { x, y };
}

export function splitTextLines(text: string): string[] {
    return splitTextLinesBounded(text, Number.POSITIVE_INFINITY) ?? [];
}

function splitTextLinesBounded(
    text: string,
    maxLines: number
): string[] | null {
    if (text === "") {
        return [];
    }
    if (maxLines < 1) {
        return null;
    }
    const lines: string[] = [];
    const len: number = text.length;
    let lineStart: number = 0;
    for (let i: number = 0; i < len; i += 1) {
        const code: number = text.charCodeAt(i);
        if (code === 10 || code === 13) {
            lines.push(text.slice(lineStart, i));
            if (lines.length >= maxLines) {
                return null;
            }
            if (code === 13 && i + 1 < len && text.charCodeAt(i + 1) === 10) {
                i += 1;
            }
            lineStart = i + 1;
        }
    }
    lines.push(text.slice(lineStart));
    return lines;
}
