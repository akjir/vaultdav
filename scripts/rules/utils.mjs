/**
 * Shared filesystem, comment-stripping, and line-counting utilities for rule checks.
 */

import fs from "node:fs";
import path from "node:path";

export const ADVISORY_PROD_LINE_LIMIT = 900;
export const WHITESPACE_CHAR_REGEX = /\s/;

const BLOCK_COMMENT_REGEX = /\/\*[\s\S]*?\*\//g;
const NON_NEWLINE_CHAR_REGEX = /[^\n]/g;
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
            if (entry.isDirectory()) {
                if (!SKIP_DIRS.has(entry.name)) {
                    stack.push(fullPath);
                }
            } else if (entry.isFile()) {
                collected.push(fullPath);
            }
        }
    }

    collected.sort((left, right) => left.localeCompare(right));
    return collected;
}

export function stripBlockCommentsPreservingNewlines(text) {
    return text.replace(BLOCK_COMMENT_REGEX, (segment) =>
        segment.replace(NON_NEWLINE_CHAR_REGEX, " ")
    );
}

export function stripCommentsPreservingNewlines(text) {
    const withoutBlocks = stripBlockCommentsPreservingNewlines(text);
    return withoutBlocks
        .split("\n")
        .map((line) => stripSingleLineComment(line))
        .join("\n");
}

export function stripSingleLineComment(line) {
    let inSingleQuote = false;
    let inDoubleQuote = false;
    let inBacktick = false;
    let escaped = false;

    for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        if (escaped) {
            escaped = false;
            continue;
        }
        if ((inSingleQuote || inDoubleQuote || inBacktick) && ch === "\\") {
            escaped = true;
            continue;
        }
        if (!inDoubleQuote && !inBacktick && ch === "'") {
            inSingleQuote = !inSingleQuote;
            continue;
        }
        if (!inSingleQuote && !inBacktick && ch === '"') {
            inDoubleQuote = !inDoubleQuote;
            continue;
        }
        if (!inSingleQuote && !inDoubleQuote && ch === "`") {
            inBacktick = !inBacktick;
            continue;
        }
        if (
            !inSingleQuote &&
            !inDoubleQuote &&
            !inBacktick &&
            ch === "/" &&
            line[i + 1] === "/" &&
            line[i - 1] !== "\\" &&
            line[i - 1] !== ":"
        ) {
            return line.slice(0, i);
        }
    }
    return line;
}

export function toPosixPath(filePath) {
    return filePath.split(path.sep).join("/");
}
