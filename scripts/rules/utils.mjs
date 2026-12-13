/**
 * Shared filesystem, single-pass comment-stripping lexers, and line-counting utilities.
 */

import fs from "node:fs";
import path from "node:path";

export const ADVISORY_PROD_LINE_LIMIT = 900;
export const WHITESPACE_CHAR_REGEX = /\s/;

const REGEX_PREFIX_CHARS = new Set([
    "",
    "(",
    ",",
    ":",
    ";",
    "=",
    "[",
    "{",
    "!",
    "&",
    "|",
    "?",
    "+",
    "-",
    "*",
    "%",
    "<",
    ">",
    "^",
    "~"
]);
const REGEX_PREFIX_KEYWORDS = new Set([
    "await",
    "case",
    "delete",
    "do",
    "else",
    "in",
    "instanceof",
    "of",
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

export function countLines(text) {
    if (text === "") {
        return 0;
    }
    const normalized = text.endsWith("\n") ? text.slice(0, -1) : text;
    return normalized.split("\n").length;
}

export function extractJsCommentsAndCode(rawText) {
    return scanJsSource(rawText);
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
    return scanJsSource(codeText).maskedCodeText;
}

export function stripBlockCommentsPreservingNewlines(text) {
    return scanJsSource(text).blockStrippedText;
}

export function stripCommentsPreservingNewlines(text) {
    return scanJsSource(text).codeText;
}

export function stripCssCommentsPreservingNewlines(text) {
    let result = "";
    let inSingleQuote = false;
    let inDoubleQuote = false;
    let inBlockComment = false;
    let escaped = false;

    for (let i = 0; i < text.length; i += 1) {
        const ch = text[i];
        if (inBlockComment) {
            if (ch === "*" && text[i + 1] === "/") {
                inBlockComment = false;
                result += "  ";
                i += 1;
            } else {
                result += ch === "\n" ? "\n" : " ";
            }
            continue;
        }
        if (inSingleQuote || inDoubleQuote) {
            result += ch;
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
            inBlockComment = true;
            result += "  ";
            i += 1;
            continue;
        }
        if (ch === "'") {
            inSingleQuote = true;
        } else if (ch === '"') {
            inDoubleQuote = true;
        }
        result += ch;
    }

    return result;
}

export function toPosixPath(filePath) {
    return filePath.split(path.sep).join("/");
}

function advanceJsBlockComment(state, text, index) {
    const ch = text[index];
    if (ch === "*" && text[index + 1] === "/") {
        state.mode = "code";
        state.blockStripped += "  ";
        state.code += "  ";
        state.masked += "  ";
        state.commentLines[state.lineIndex] += "*/";
        return index + 1;
    }
    if (ch === "\n") {
        pushNewline(state);
        return index;
    }
    state.blockStripped += " ";
    state.code += " ";
    state.masked += " ";
    state.commentLines[state.lineIndex] += ch;
    return index;
}

function advanceJsCode(state, text, index) {
    const ch = text[index];
    const next = text[index + 1];

    if (ch === "/" && next === "/") {
        flushWord(state);
        state.mode = "line_comment";
        state.blockStripped += "//";
        state.code += "  ";
        state.masked += "  ";
        appendCommentPrefix(state, "//");
        return index + 1;
    }
    if (ch === "/" && next === "*") {
        flushWord(state);
        state.mode = "block_comment";
        state.blockStripped += "  ";
        state.code += "  ";
        state.masked += "  ";
        appendCommentPrefix(state, "/*");
        return index + 1;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
        state.mode = ch === "'" ? "single" : ch === '"' ? "double" : "template";
        state.currentWord = "";
        state.lastWord = "";
        state.inProp = false;
        state.blockStripped += ch;
        state.code += ch;
        state.masked += ch;
        return index;
    }
    if (ch === "/" && canStartRegexLiteral(state)) {
        state.mode = "regex";
        state.inRegexCharClass = false;
        state.currentWord = "";
        state.lastWord = "";
        state.inProp = false;
        state.blockStripped += "/";
        state.code += "/";
        state.masked += "/";
        return index;
    }
    if (ch === "}" && state.templateBraceStack.length > 0) {
        const topDepth =
            state.templateBraceStack[state.templateBraceStack.length - 1];
        if (topDepth === 0) {
            state.templateBraceStack.pop();
            state.mode = "template";
            state.currentWord = "";
            state.lastWord = "";
            state.inProp = false;
            state.blockStripped += "}";
            state.code += "}";
            state.masked += "}";
            return index;
        }
        state.templateBraceStack[state.templateBraceStack.length - 1] =
            topDepth - 1;
    } else if (ch === "{" && state.templateBraceStack.length > 0) {
        state.templateBraceStack[state.templateBraceStack.length - 1] += 1;
    }

    if (ch === "\n") {
        flushWord(state);
        pushNewline(state);
        return index;
    }
    state.blockStripped += ch;
    state.code += ch;
    state.masked += ch;

    if (WHITESPACE_CHAR_REGEX.test(ch)) {
        flushWord(state);
    } else if (isIdentChar(ch)) {
        state.currentWord += ch;
        state.lastNonSpace = ch;
    } else {
        state.currentWord = "";
        state.lastWord = "";
        state.lastNonSpace = ch;
        state.inProp = ch === ".";
    }
    return index;
}

function advanceJsLineComment(state, ch) {
    if (ch === "\n") {
        state.mode = "code";
        pushNewline(state);
        return;
    }
    state.blockStripped += ch;
    state.code += " ";
    state.masked += " ";
    state.commentLines[state.lineIndex] += ch;
}

function advanceJsQuoted(state, ch) {
    if (ch === "\n") {
        pushNewline(state);
        if (state.escaped) {
            state.escaped = false;
        } else {
            state.mode = "code";
            state.lastNonSpace = "";
            state.lastWord = "";
        }
        return;
    }
    state.blockStripped += ch;
    state.code += ch;
    if (state.escaped) {
        state.escaped = false;
        state.masked += " ";
        return;
    }
    if (ch === "\\") {
        state.escaped = true;
        state.masked += " ";
        return;
    }
    if (
        (state.mode === "single" && ch === "'") ||
        (state.mode === "double" && ch === '"')
    ) {
        state.mode = "code";
        state.masked += ch;
        state.lastNonSpace = ch;
        state.lastWord = "";
        return;
    }
    state.masked += " ";
}

function advanceJsRegex(state, ch) {
    if (ch === "\n") {
        state.mode = "code";
        state.inRegexCharClass = false;
        state.escaped = false;
        pushNewline(state);
        return;
    }
    state.blockStripped += ch;
    state.code += ch;
    if (state.escaped) {
        state.escaped = false;
        state.masked += " ";
        return;
    }
    if (ch === "\\") {
        state.escaped = true;
        state.masked += " ";
        return;
    }
    if (ch === "[") {
        state.inRegexCharClass = true;
        state.masked += " ";
        return;
    }
    if (ch === "]" && state.inRegexCharClass) {
        state.inRegexCharClass = false;
        state.masked += " ";
        return;
    }
    if (ch === "/" && !state.inRegexCharClass) {
        state.mode = "code";
        state.masked += "/";
        state.lastNonSpace = "/";
        state.lastWord = "";
        return;
    }
    state.masked += " ";
}

function advanceJsTemplate(state, text, index) {
    const ch = text[index];
    if (state.escaped) {
        state.escaped = false;
        if (ch === "\n") {
            pushNewline(state);
            return index;
        }
        state.blockStripped += ch;
        state.code += ch;
        state.masked += " ";
        return index;
    }
    if (ch === "\\") {
        state.escaped = true;
        state.blockStripped += ch;
        state.code += ch;
        state.masked += " ";
        return index;
    }
    if (ch === "`") {
        state.mode = "code";
        state.blockStripped += "`";
        state.code += "`";
        state.masked += "`";
        state.lastNonSpace = "`";
        state.lastWord = "";
        return index;
    }
    if (ch === "$" && text[index + 1] === "{") {
        state.templateBraceStack.push(0);
        state.mode = "code";
        state.blockStripped += "${";
        state.code += "${";
        state.masked += "${";
        state.lastNonSpace = "{";
        state.lastWord = "";
        state.currentWord = "";
        state.inProp = false;
        return index + 1;
    }
    if (ch === "\n") {
        pushNewline(state);
        return index;
    }
    state.blockStripped += ch;
    state.code += ch;
    state.masked += " ";
    return index;
}

function appendCommentPrefix(state, token) {
    if (state.commentLines[state.lineIndex] !== "") {
        state.commentLines[state.lineIndex] += " ";
    }
    state.commentLines[state.lineIndex] += token;
}

function canStartRegexLiteral(state) {
    const effectiveWord =
        state.currentWord !== ""
            ? state.inProp
                ? ""
                : state.currentWord
            : state.lastWord;
    return (
        REGEX_PREFIX_CHARS.has(state.lastNonSpace) ||
        REGEX_PREFIX_KEYWORDS.has(effectiveWord)
    );
}

function createJsScanState() {
    return {
        blockStripped: "",
        code: "",
        commentLines: [""],
        currentWord: "",
        escaped: false,
        inProp: false,
        inRegexCharClass: false,
        lastNonSpace: "",
        lastWord: "",
        lineIndex: 0,
        masked: "",
        mode: "code",
        templateBraceStack: []
    };
}

function flushWord(state) {
    if (state.currentWord === "") {
        return;
    }
    state.lastWord = state.inProp ? "" : state.currentWord;
    state.currentWord = "";
    state.inProp = false;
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

function pushNewline(state) {
    state.blockStripped += "\n";
    state.code += "\n";
    state.masked += "\n";
    state.lineIndex += 1;
    state.commentLines.push("");
}

function scanJsSource(text) {
    const state = createJsScanState();

    for (let i = 0; i < text.length; i += 1) {
        if (state.mode === "code") {
            i = advanceJsCode(state, text, i);
        } else if (state.mode === "line_comment") {
            advanceJsLineComment(state, text[i]);
        } else if (state.mode === "block_comment") {
            i = advanceJsBlockComment(state, text, i);
        } else if (state.mode === "single" || state.mode === "double") {
            advanceJsQuoted(state, text[i]);
        } else if (state.mode === "template") {
            i = advanceJsTemplate(state, text, i);
        } else {
            advanceJsRegex(state, text[i]);
        }
    }

    return {
        blockStrippedText: state.blockStripped,
        codeText: state.code,
        commentLines: state.commentLines,
        maskedCodeText: state.masked
    };
}
