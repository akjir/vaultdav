/**
 * Shared filesystem, single-pass comment-stripping lexers, and line-counting utilities.
 */

import fs from "node:fs";
import path from "node:path";

export const ADVISORY_PROD_LINE_LIMIT = 900;
export const WHITESPACE_CHAR_REGEX = /\s/;

const CONTROL_PAREN_KEYWORDS = new Set(["if", "while", "with"]);
const EXPR_BRACE_PREDECESSORS = new Set(["keyword", "operator"]);
const REGEX_ALLOWED_TOKENS = new Set([
    "arrow",
    "block_close",
    "control_keyword",
    "keyword",
    "operator",
    "start",
    "stmt_keyword",
    "stmt_sep"
]);
const REGEX_PREFIX_KEYWORDS = new Set([
    "await",
    "case",
    "default",
    "delete",
    "in",
    "instanceof",
    "return",
    "throw",
    "typeof",
    "void",
    "yield"
]);
const SKIP_DIRS = new Set([
    ".git",
    "build",
    "coverage",
    "dist",
    "node_modules"
]);
const STMT_KEYWORDS = new Set(["do", "else", "finally", "try"]);

export function countLines(text) {
    if (text === "") {
        return 0;
    }
    const normalized = text.endsWith("\n") ? text.slice(0, -1) : text;
    return normalized.split("\n").length;
}

export function extractJsCommentsAndCode(rawText) {
    const result = scanJsSource(rawText, false);
    let cachedBlockStripped = null;
    return {
        get blockStrippedText() {
            if (cachedBlockStripped === null) {
                cachedBlockStripped = scanJsSource(rawText, true).blockStrippedText;
            }
            return cachedBlockStripped;
        },
        codeText: result.codeText,
        commentLines: result.commentLines,
        maskedCodeText: result.maskedCodeText
    };
}

export function iterWorkspaceFiles(rootDir) {
    const collected = [];
    const stack = [rootDir];

    while (stack.length > 0) {
        const currentDir = stack.pop();
        const entries = fs.readdirSync(currentDir, { withFileTypes: true });
        entries.sort((left, right) => left.name.localeCompare(right.name));

        for (const entry of entries) {
            if (entry.isSymbolicLink()) {
                continue;
            }
            const fullPath = path.join(currentDir, entry.name);
            if (entry.isDirectory() && !SKIP_DIRS.has(entry.name)) {
                stack.push(fullPath);
            } else if (entry.isFile()) {
                collected.push(fullPath);
            }
        }
    }

    collected.sort((left, right) => left.localeCompare(right));
    return collected;
}

export function maskLiteralsForSyntaxCheck(codeText) {
    return scanJsSource(codeText, false).maskedCodeText;
}

export function stripBlockCommentsPreservingNewlines(text) {
    return scanJsSource(text, true).blockStrippedText;
}

export function stripCommentsPreservingNewlines(text) {
    return scanJsSource(text, false).codeText;
}

export function stripCssCommentsPreservingNewlines(text) {
    const output = createChunkStream();
    let inSingleQuote = false;
    let inDoubleQuote = false;
    let escaped = false;

    for (let i = 0; i < text.length; i += 1) {
        const ch = text[i];
        if (inSingleQuote || inDoubleQuote) {
            if (escaped) {
                escaped = false;
            } else if (ch === "\\") {
                escaped = true;
            } else if (
                ch === "\n" ||
                (inSingleQuote && ch === "'") ||
                (inDoubleQuote && ch === '"')
            ) {
                inSingleQuote = false;
                inDoubleQuote = false;
            }
            continue;
        }
        if (ch === "/" && text[i + 1] === "*") {
            i = consumeCssBlockComment(output, text, i);
            continue;
        }
        if (ch === "'") {
            inSingleQuote = true;
        } else if (ch === '"') {
            inDoubleQuote = true;
        }
    }

    return finishChunkStream(output, text);
}

export function toPosixPath(filePath) {
    return filePath.split(path.sep).join("/");
}

function advanceJsCode(state, text, index) {
    const ch = text[index];
    if (isIdentChar(ch)) {
        if (state.wordStart === -1) {
            state.wordStart = index;
        }
        return index;
    }

    flushWord(state, text, index);

    if (ch === "\n") {
        pushNewline(state);
        return index;
    }
    if (WHITESPACE_CHAR_REGEX.test(ch)) {
        return index;
    }

    const next = text[index + 1];
    if (ch === "/" && next === "/") {
        return consumeJsLineComment(state, text, index);
    }
    if (ch === "/" && next === "*") {
        return consumeJsBlockComment(state, text, index);
    }
    if (ch === "'" || ch === '"') {
        return consumeJsQuoted(state, text, index, ch);
    }
    if (ch === "`") {
        state.inProp = false;
        state.mode = "template";
        return index;
    }
    if (ch === "/" && REGEX_ALLOWED_TOKENS.has(state.prevToken)) {
        return consumeJsRegex(state, text, index);
    }
    return advanceJsPunctuation(state, ch, next, index);
}

function advanceJsPunctuation(state, ch, next, index) {
    if (ch === "}" && state.templateBraceStack.length > 0) {
        const topDepth =
            state.templateBraceStack[state.templateBraceStack.length - 1];
        if (topDepth === 0) {
            state.templateBraceStack.pop();
            state.mode = "template";
            state.inProp = false;
            return index;
        }
        state.templateBraceStack[state.templateBraceStack.length - 1] =
            topDepth - 1;
    } else if (ch === "{" && state.templateBraceStack.length > 0) {
        state.templateBraceStack[state.templateBraceStack.length - 1] += 1;
    }

    state.inProp = ch === ".";
    if (ch === ".") {
        state.prevToken = "dot";
        return index;
    }
    if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
        state.prevToken =
            state.prevToken === "operand" ? "operand" : "operator";
        return index + 1;
    }
    if (ch === "!" && next !== "=") {
        state.prevToken =
            state.prevToken === "operand" ? "operand" : "operator";
        return index;
    }
    if (ch === "=" && next === ">") {
        state.prevToken = "arrow";
        return index + 1;
    }
    if (ch === "(") {
        let parenKind = "expr";
        if (state.prevToken === "for_keyword") {
            parenKind = "for_control";
        } else if (state.prevToken === "control_keyword") {
            parenKind = "control";
        }
        state.parenStack.push({
            braceDepth: state.braceStack.length,
            bracketDepth: state.bracketDepth,
            kind: parenKind
        });
        state.prevToken = "operator";
        return index;
    }
    if (ch === ")") {
        const parenFrame = state.parenStack.pop();
        const parenKind = parenFrame !== undefined ? parenFrame.kind : "";
        state.prevToken =
            parenKind === "control" || parenKind === "for_control"
                ? "block_close"
                : "operand";
        return index;
    }
    if (ch === "{") {
        const braceKind = EXPR_BRACE_PREDECESSORS.has(state.prevToken)
            ? "expr"
            : "block";
        state.braceStack.push(braceKind);
        state.prevToken = "stmt_sep";
        return index;
    }
    if (ch === "}") {
        const braceKind = state.braceStack.pop();
        state.prevToken = braceKind === "expr" ? "operand" : "block_close";
        return index;
    }
    if (ch === "[") {
        state.bracketDepth += 1;
        state.prevToken = "operator";
        return index;
    }
    if (ch === "]") {
        if (state.bracketDepth > 0) {
            state.bracketDepth -= 1;
        }
        state.prevToken = "operand";
        return index;
    }
    if (ch === ";" || ch === ":") {
        if (ch === ";" && isAtForControlTopLevel(state)) {
            state.parenStack[state.parenStack.length - 1].kind = "control";
        }
        state.prevToken = "stmt_sep";
        return index;
    }
    state.prevToken = "operator";
    return index;
}

function appendCommentSegment(state, segment) {
    if (segment === "") {
        return;
    }
    if (state.commentLines[state.lineIndex] !== "") {
        state.commentLines[state.lineIndex] += " ";
    }
    state.commentLines[state.lineIndex] += segment;
}

function consumeCssBlockComment(output, text, index) {
    let segStart = index;
    for (let j = index + 2; j < text.length; j += 1) {
        const ch = text[j];
        if (ch === "*" && text[j + 1] === "/") {
            const end = j + 2;
            replaceChunkRange(output, text, segStart, end, " ".repeat(end - segStart));
            return j + 1;
        }
        if (ch === "\n") {
            replaceChunkRange(output, text, segStart, j, " ".repeat(j - segStart));
            segStart = j + 1;
        }
    }
    replaceChunkRange(
        output,
        text,
        segStart,
        text.length,
        " ".repeat(text.length - segStart)
    );
    return text.length - 1;
}

function consumeJsBlockComment(state, text, index) {
    let segStart = index;
    for (let j = index + 2; j < text.length; j += 1) {
        const ch = text[j];
        if (ch === "*" && text[j + 1] === "/") {
            const end = j + 2;
            appendCommentSegment(state, text.slice(segStart, end));
            maskBlockCommentSpan(state, text, segStart, end);
            return j + 1;
        }
        if (ch === "\n") {
            appendCommentSegment(state, text.slice(segStart, j));
            maskBlockCommentSpan(state, text, segStart, j);
            pushNewline(state);
            segStart = j + 1;
        }
    }
    appendCommentSegment(state, text.slice(segStart, text.length));
    maskBlockCommentSpan(state, text, segStart, text.length);
    return text.length - 1;
}

function consumeJsLineComment(state, text, index) {
    let end = index + 2;
    while (end < text.length && text[end] !== "\n") {
        end += 1;
    }
    appendCommentSegment(state, text.slice(index, end));
    const spaces = " ".repeat(end - index);
    replaceChunkRange(state.code, text, index, end, spaces);
    replaceChunkRange(state.masked, text, index, end, spaces);
    return end - 1;
}

function consumeJsQuoted(state, text, index, quoteChar) {
    state.inProp = false;
    let maskStart = index + 1;
    let escaped = false;

    for (let j = index + 1; j < text.length; j += 1) {
        const ch = text[j];
        if (ch === "\n") {
            maskMaskedSpan(state, text, maskStart, j);
            pushNewline(state);
            if (escaped) {
                escaped = false;
                maskStart = j + 1;
                continue;
            }
            state.prevToken = "start";
            return j;
        }
        if (escaped) {
            escaped = false;
            continue;
        }
        if (ch === "\\") {
            escaped = true;
            continue;
        }
        if (ch === quoteChar) {
            maskMaskedSpan(state, text, maskStart, j);
            state.prevToken = "operand";
            return j;
        }
    }
    maskMaskedSpan(state, text, maskStart, text.length);
    state.prevToken = "operand";
    return text.length - 1;
}

function consumeJsRegex(state, text, index) {
    state.inProp = false;
    const maskStart = index + 1;
    let escaped = false;
    let inCharClass = false;

    for (let j = index + 1; j < text.length; j += 1) {
        const ch = text[j];
        if (ch === "\n") {
            maskMaskedSpan(state, text, maskStart, j);
            pushNewline(state);
            state.prevToken = "operand";
            return j;
        }
        if (escaped) {
            escaped = false;
            continue;
        }
        if (ch === "\\") {
            escaped = true;
            continue;
        }
        if (ch === "[") {
            inCharClass = true;
            continue;
        }
        if (ch === "]" && inCharClass) {
            inCharClass = false;
            continue;
        }
        if (ch === "/" && !inCharClass) {
            maskMaskedSpan(state, text, maskStart, j);
            state.prevToken = "operand";
            return j;
        }
    }
    maskMaskedSpan(state, text, maskStart, text.length);
    state.prevToken = "operand";
    return text.length - 1;
}

function consumeJsTemplateSegment(state, text, index) {
    let maskStart = index;
    let escaped = false;

    for (let j = index; j < text.length; j += 1) {
        const ch = text[j];
        if (ch === "\n") {
            maskMaskedSpan(state, text, maskStart, j);
            pushNewline(state);
            escaped = false;
            maskStart = j + 1;
            continue;
        }
        if (escaped) {
            escaped = false;
            continue;
        }
        if (ch === "\\") {
            escaped = true;
            continue;
        }
        if (ch === "`") {
            maskMaskedSpan(state, text, maskStart, j);
            state.mode = "code";
            state.prevToken = "operand";
            return j;
        }
        if (ch === "$" && text[j + 1] === "{") {
            maskMaskedSpan(state, text, maskStart, j);
            state.templateBraceStack.push(0);
            state.mode = "code";
            state.prevToken = "stmt_sep";
            state.inProp = false;
            return j + 1;
        }
    }
    maskMaskedSpan(state, text, maskStart, text.length);
    return text.length - 1;
}

function createChunkStream() {
    return { chunks: [], cursor: 0 };
}

function createJsScanState(includeBlockStripped) {
    return {
        blockStripped: includeBlockStripped ? createChunkStream() : null,
        braceStack: [],
        bracketDepth: 0,
        code: createChunkStream(),
        commentLines: [""],
        inProp: false,
        lineIndex: 0,
        masked: createChunkStream(),
        mode: "code",
        parenStack: [],
        prevToken: "start",
        templateBraceStack: [],
        wordStart: -1
    };
}

function finishChunkStream(stream, text) {
    if (stream.cursor === 0) {
        return text;
    }
    if (stream.cursor < text.length) {
        stream.chunks.push(text.slice(stream.cursor));
    }
    return stream.chunks.join("");
}

function flushWord(state, text, endIndex) {
    if (state.wordStart === -1) {
        return;
    }
    const word = text.slice(state.wordStart, endIndex);
    state.wordStart = -1;
    if (state.inProp) {
        state.inProp = false;
        state.prevToken = "operand";
        return;
    }
    if (word === "await" && state.prevToken === "for_keyword") {
        return;
    }
    if (word === "for") {
        state.prevToken = "for_keyword";
    } else if (CONTROL_PAREN_KEYWORDS.has(word)) {
        state.prevToken = "control_keyword";
    } else if (STMT_KEYWORDS.has(word)) {
        state.prevToken = "stmt_keyword";
    } else if (
        REGEX_PREFIX_KEYWORDS.has(word) ||
        (word === "of" && isAtForControlTopLevel(state))
    ) {
        state.prevToken = "keyword";
    } else {
        state.prevToken = "operand";
    }
}

function isAtForControlTopLevel(state) {
    const topParen = state.parenStack[state.parenStack.length - 1];
    return (
        topParen !== undefined &&
        topParen.kind === "for_control" &&
        topParen.braceDepth === state.braceStack.length &&
        topParen.bracketDepth === state.bracketDepth
    );
}

function isIdentChar(ch) {
    return (
        (ch >= "a" && ch <= "z") ||
        (ch >= "A" && ch <= "Z") ||
        (ch >= "0" && ch <= "9") ||
        ch === "_" ||
        ch === "$"
    );
}

function maskBlockCommentSpan(state, text, start, end) {
    if (end <= start) {
        return;
    }
    const spaces = " ".repeat(end - start);
    replaceChunkRange(state.code, text, start, end, spaces);
    replaceChunkRange(state.masked, text, start, end, spaces);
    if (state.blockStripped !== null) {
        replaceChunkRange(state.blockStripped, text, start, end, spaces);
    }
}

function maskMaskedSpan(state, text, start, end) {
    if (end <= start) {
        return;
    }
    replaceChunkRange(state.masked, text, start, end, " ".repeat(end - start));
}

function pushNewline(state) {
    state.lineIndex += 1;
    state.commentLines.push("");
}

function replaceChunkRange(stream, text, start, end, replacement) {
    if (start > stream.cursor) {
        stream.chunks.push(text.slice(stream.cursor, start));
    }
    if (replacement !== "") {
        stream.chunks.push(replacement);
    }
    stream.cursor = end;
}

function scanJsSource(text, includeBlockStripped) {
    const state = createJsScanState(includeBlockStripped);

    for (let i = 0; i < text.length; i += 1) {
        if (state.mode === "code") {
            i = advanceJsCode(state, text, i);
        } else {
            i = consumeJsTemplateSegment(state, text, i);
        }
    }

    return {
        blockStrippedText:
            state.blockStripped !== null
                ? finishChunkStream(state.blockStripped, text)
                : "",
        codeText: finishChunkStream(state.code, text),
        commentLines: state.commentLines,
        maskedCodeText: finishChunkStream(state.masked, text)
    };
}
