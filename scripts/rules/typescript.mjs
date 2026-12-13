/**
 * TypeScript (src/*.ts) and Node ESM tooling (*.mjs) static rule and acyclic DAG checks.
 */

import fs from "node:fs";
import path from "node:path";
import {
    ADVISORY_PROD_LINE_LIMIT,
    countLines,
    stripBlockCommentsPreservingNewlines,
    stripCommentsPreservingNewlines,
    stripSingleLineComment,
    toPosixPath,
    WHITESPACE_CHAR_REGEX
} from "./utils.mjs";

const DYNAMIC_IMPORT_REGEX = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
const MJS_FORBIDDEN_SYNTAX_PATTERNS = [
    {
        pattern: /^\s*export\s+\*\s+from\b/,
        reason: "forbidden barrel export (* from)"
    },
    {
        pattern: /\beval\s*\(|\bnew\s+Function\s*\(/,
        reason: "forbidden dynamic code execution"
    },
    {
        pattern: /\bwhile\s*\(\s*true\s*\)/,
        reason: "forbidden while (true) loop"
    },
    {
        pattern: /\bvar\s+/,
        reason: "forbidden var declaration (use const or let)"
    },
    {
        pattern: /\bdebugger\b/,
        reason: "forbidden debugger statement"
    }
];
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
    "%"
]);
const REGEX_PREFIX_KEYWORDS = new Set([
    "case",
    "in",
    "instanceof",
    "of",
    "return",
    "throw",
    "typeof",
    "void"
]);
const STATIC_IMPORT_EXPORT_REGEX =
    /^\s*(?:import|export)\s+(?:(type)\s+)?(?:(\{[\s\S]*?\}|[^;]*?)\s+from\s+)?["']([^"']+)["']/gm;
const TS_FORBIDDEN_CODE_PATTERNS = [
    {
        pattern: /^\s*export\s+\*\s+from\b/,
        reason: "forbidden barrel export (* from)"
    },
    {
        pattern: /\.(?:innerHTML|outerHTML|insertAdjacentHTML)\b/,
        reason: "forbidden DOM HTML sink"
    },
    {
        pattern: /\bdocument\.write(?:ln)?\s*\(/,
        reason: "forbidden DOM sink document.write"
    },
    {
        pattern: /\.srcdoc\b|\bcreateContextualFragment\s*\(/,
        reason: "forbidden HTML injection sink"
    },
    {
        pattern:
            /\.style(?:\.[a-zA-Z_$][a-zA-Z0-9_$]*\s*=|\.(?:setProperty|cssText)\b)|\.setAttr(?:ibute)?\(\s*["']style["']|\.setCssStyles\s*\(|\battr\s*:\s*\{[^}]*\bstyle\s*:/,
        reason: "forbidden inline style mutation (use CSS classes in styles.css)"
    },
    {
        pattern: /\beval\s*\(|\bnew\s+Function\s*\(/,
        reason: "forbidden dynamic code execution"
    },
    {
        pattern: /\b(?:setTimeout|setInterval)\s*\(\s*["'`]/,
        reason: "forbidden string timer execution"
    },
    {
        pattern: /\bconsole\.(?:log|info)\s*\(/,
        reason: "forbidden console.log or console.info"
    },
    {
        pattern: /(?:^|[^.\w])(?:fetch\s*\(|XMLHttpRequest\b)/,
        reason: "forbidden fetch or XMLHttpRequest (use requestUrl)"
    },
    {
        pattern: /\bnavigator\.(?:platform|userAgent)\b/,
        reason: "forbidden navigator platform sniffing"
    },
    {
        pattern: /\.obsidian\b/i,
        reason: "hardcoded .obsidian path (use Vault#configDir)"
    },
    {
        pattern: /\bwhile\s*\(\s*true\s*\)/,
        reason: "forbidden while (true) loop"
    },
    {
        pattern: /\(\?<[=!]/,
        reason: "forbidden regex lookbehind (iOS compatibility)"
    },
    {
        pattern:
            /\/[^\n/]*(?:\\x(?:0[0-9a-fA-F]|1[0-9a-fA-F]|7[fF])|\\u00(?:0[0-9a-fA-F]|1[0-9a-fA-F]|7[fF])|\\c[A-Za-z])[^\n/]*\//,
        reason: "forbidden control-character regex literal (use util.hasControlChars)"
    },
    {
        pattern: /:\s*any\b|\bas\s+any\b|<any\b|,\s*any\b|\bany\s*\[\]/,
        reason: "forbidden explicit any type"
    }
];
const TS_FORBIDDEN_SUPPRESSION_PATTERNS = [
    {
        pattern: /@ts-(?:ignore|expect-error|nocheck)\b/,
        reason: "forbidden TypeScript suppression directive"
    },
    {
        pattern: /\beslint-disable\b/,
        reason: "forbidden eslint-disable directive"
    }
];
const TS_FORBIDDEN_SYNTAX_PATTERNS = [
    {
        pattern: /\bvar\s+/,
        reason: "forbidden var declaration (use const or let)"
    },
    {
        pattern: /(?:^|[^.\w$])delete\s+/,
        reason: "forbidden delete operator (use Map instead of deleting object properties)"
    },
    {
        pattern: /\bfor\s*\([^;)]*\bin\b/,
        reason: "forbidden for...in loop (use Object.entries/Object.keys or Map)"
    },
    {
        pattern: /\bObject\.prototype\.hasOwnProperty\b/,
        reason: "legacy Object.prototype.hasOwnProperty (use ES2022 Object.hasOwn)"
    },
    {
        pattern:
            /(?:^|[^.\w$])(?:setTimeout|clearTimeout|setInterval|clearInterval)\s*\(/,
        reason: "forbidden bare timer call (use window.setTimeout/clearTimeout/setInterval/clearInterval)"
    },
    {
        pattern: /\.(?:createElement(?:NS)?|createDocumentFragment)\s*\(/,
        reason: "forbidden native DOM creation call (use Obsidian createEl/createDiv/createSpan/createSvg/createFragment helpers)"
    },
    {
        pattern: /\bdebugger\b/,
        reason: "forbidden debugger statement"
    }
];

export function checkMjsRules(rootDir, files, errors, advisories) {
    const mjsFiles = files.filter(
        (filePath) => path.extname(filePath) === ".mjs"
    );
    const scriptGraph = new Map();

    for (const filePath of mjsFiles) {
        const relativePath = toPosixPath(path.relative(rootDir, filePath));
        const rawText = fs.readFileSync(filePath, "utf8");
        if (relativePath.startsWith("scripts/")) {
            const lineCount = countLines(rawText);
            if (lineCount > ADVISORY_PROD_LINE_LIMIT) {
                advisories.push(
                    `${relativePath}: ${lineCount} lines (> ${ADVISORY_PROD_LINE_LIMIT})`
                );
            }
        }
        checkMjsFileLines(relativePath, rawText, errors);
        if (relativePath.startsWith("scripts/")) {
            const relativeTargets = collectScriptImports(filePath, rawText);
            scriptGraph.set(path.resolve(filePath), relativeTargets);
        }
    }

    findCycles(rootDir, scriptGraph, errors, "Script module");
}

export function checkTypeScriptRules(rootDir, files, errors, advisories) {
    const tsSourceFiles = files.filter((filePath) => {
        const relativePath = toPosixPath(path.relative(rootDir, filePath));
        return relativePath.startsWith("src/") && path.extname(filePath) === ".ts";
    });
    const runtimeGraph = new Map();

    for (const filePath of tsSourceFiles) {
        const relativePath = toPosixPath(path.relative(rootDir, filePath));
        const rawText = fs.readFileSync(filePath, "utf8");
        const lineCount = countLines(rawText);
        if (lineCount > ADVISORY_PROD_LINE_LIMIT) {
            advisories.push(
                `${relativePath}: ${lineCount} lines (> ${ADVISORY_PROD_LINE_LIMIT})`
            );
        }
        checkTypeScriptFileLines(relativePath, rawText, errors);
        const runtimeTargets = collectModuleImports(
            relativePath,
            filePath,
            rawText,
            errors
        );
        runtimeGraph.set(path.resolve(filePath), runtimeTargets);
    }

    findCycles(rootDir, runtimeGraph, errors, "TypeScript runtime module");
}

function addResolvedTarget(sourceFilePath, specifier, resolver, targets, seen) {
    const resolved = resolver(sourceFilePath, specifier);
    if (resolved !== null && !seen.has(resolved)) {
        seen.add(resolved);
        targets.push(resolved);
    }
}

function checkLinePatterns(relativePath, lineNumber, line, patterns, errors) {
    for (const entry of patterns) {
        if (entry.pattern.test(line)) {
            errors.push(`${relativePath}:${lineNumber}: ${entry.reason}`);
        }
    }
}

function checkMjsFileLines(relativePath, rawText, errors) {
    const rawLines = rawText.split("\n");
    const strippedLines =
        stripBlockCommentsPreservingNewlines(rawText).split("\n");

    for (let i = 0; i < rawLines.length; i += 1) {
        const lineNumber = i + 1;
        const rawLine = rawLines[i] ?? "";
        const blockStrippedLine = strippedLines[i] ?? "";
        const codeLine = stripSingleLineComment(blockStrippedLine);
        const commentText = extractLineComments(
            rawLine,
            blockStrippedLine,
            codeLine
        );
        if (commentText !== "") {
            checkLinePatterns(
                relativePath,
                lineNumber,
                commentText,
                TS_FORBIDDEN_SUPPRESSION_PATTERNS,
                errors
            );
        }
        const syntaxLine = maskLiteralsForSyntaxCheck(codeLine);
        checkLinePatterns(
            relativePath,
            lineNumber,
            syntaxLine,
            MJS_FORBIDDEN_SYNTAX_PATTERNS,
            errors
        );
    }
}

function checkTypeScriptFileLines(relativePath, rawText, errors) {
    const rawLines = rawText.split("\n");
    const strippedText = stripBlockCommentsPreservingNewlines(rawText);
    const strippedLines = strippedText.split("\n");

    for (let i = 0; i < rawLines.length; i += 1) {
        const lineNumber = i + 1;
        const rawLine = rawLines[i] ?? "";
        const blockStrippedLine = strippedLines[i] ?? "";
        const codeLine = stripSingleLineComment(blockStrippedLine);
        const commentText = extractLineComments(
            rawLine,
            blockStrippedLine,
            codeLine
        );
        if (commentText !== "") {
            checkLinePatterns(
                relativePath,
                lineNumber,
                commentText,
                TS_FORBIDDEN_SUPPRESSION_PATTERNS,
                errors
            );
        }
        checkLinePatterns(
            relativePath,
            lineNumber,
            codeLine,
            TS_FORBIDDEN_CODE_PATTERNS,
            errors
        );
        const syntaxLine = maskLiteralsForSyntaxCheck(codeLine);
        checkLinePatterns(
            relativePath,
            lineNumber,
            syntaxLine,
            TS_FORBIDDEN_SYNTAX_PATTERNS,
            errors
        );
    }
}

function collectModuleImports(relativePath, filePath, rawText, errors) {
    const stripped = stripCommentsPreservingNewlines(rawText);
    const targets = [];
    const seen = new Set();

    STATIC_IMPORT_EXPORT_REGEX.lastIndex = 0;
    let match = STATIC_IMPORT_EXPORT_REGEX.exec(stripped);
    while (match !== null) {
        const isTopLevelType = match[1] === "type";
        const clause = match[2] ?? "";
        const specifier = match[3] ?? "";
        validateImportSpecifier(relativePath, specifier, errors);
        const isRuntime = !isTopLevelType && !isAllTypeClause(clause);
        if (isRuntime && isRelativeSpecifier(specifier)) {
            addResolvedTarget(
                filePath,
                specifier,
                resolveTsTarget,
                targets,
                seen
            );
        }
        match = STATIC_IMPORT_EXPORT_REGEX.exec(stripped);
    }

    DYNAMIC_IMPORT_REGEX.lastIndex = 0;
    let dynamicMatch = DYNAMIC_IMPORT_REGEX.exec(stripped);
    while (dynamicMatch !== null) {
        const specifier = dynamicMatch[1] ?? "";
        validateImportSpecifier(relativePath, specifier, errors);
        if (isRelativeSpecifier(specifier)) {
            addResolvedTarget(
                filePath,
                specifier,
                resolveTsTarget,
                targets,
                seen
            );
        }
        dynamicMatch = DYNAMIC_IMPORT_REGEX.exec(stripped);
    }

    return targets;
}

function collectScriptImports(filePath, rawText) {
    const stripped = stripCommentsPreservingNewlines(rawText);
    const targets = [];
    const seen = new Set();

    STATIC_IMPORT_EXPORT_REGEX.lastIndex = 0;
    let match = STATIC_IMPORT_EXPORT_REGEX.exec(stripped);
    while (match !== null) {
        const specifier = match[3] ?? "";
        if (isRelativeSpecifier(specifier)) {
            addResolvedTarget(
                filePath,
                specifier,
                resolveScriptTarget,
                targets,
                seen
            );
        }
        match = STATIC_IMPORT_EXPORT_REGEX.exec(stripped);
    }

    DYNAMIC_IMPORT_REGEX.lastIndex = 0;
    let dynamicMatch = DYNAMIC_IMPORT_REGEX.exec(stripped);
    while (dynamicMatch !== null) {
        const specifier = dynamicMatch[1] ?? "";
        if (isRelativeSpecifier(specifier)) {
            addResolvedTarget(
                filePath,
                specifier,
                resolveScriptTarget,
                targets,
                seen
            );
        }
        dynamicMatch = DYNAMIC_IMPORT_REGEX.exec(stripped);
    }

    return targets;
}

function extractLineComments(rawLine, blockStrippedLine, codeLine) {
    let blockCommentChars = "";
    const minLen = Math.min(rawLine.length, blockStrippedLine.length);
    for (let i = 0; i < minLen; i += 1) {
        if (rawLine[i] !== blockStrippedLine[i]) {
            blockCommentChars += rawLine[i];
        }
    }
    const singleLineComment =
        codeLine.length < blockStrippedLine.length
            ? blockStrippedLine.slice(codeLine.length)
            : "";
    if (blockCommentChars === "") {
        return singleLineComment;
    }
    if (singleLineComment === "") {
        return blockCommentChars;
    }
    return `${blockCommentChars} ${singleLineComment}`;
}

function findCycles(rootDir, graph, errors, label) {
    const state = new Map();
    const reported = new Set();
    const nodes = Array.from(graph.keys()).sort();

    for (const start of nodes) {
        if ((state.get(start) ?? 0) !== 0) {
            continue;
        }
        const pathStack = [start];
        const indexStack = [0];
        state.set(start, 1);

        while (pathStack.length > 0) {
            const current = pathStack[pathStack.length - 1];
            const neighbors = graph.get(current) ?? [];
            const nextIndex = indexStack[indexStack.length - 1];

            if (nextIndex < neighbors.length) {
                indexStack[indexStack.length - 1] = nextIndex + 1;
                const nextNode = neighbors[nextIndex];
                const nextState = state.get(nextNode) ?? 0;

                if (nextState === 1) {
                    const cycleStart = pathStack.indexOf(nextNode);
                    const cycleNodes = pathStack.slice(cycleStart).concat(nextNode);
                    const cycleKey = cycleNodes
                        .map((node) => toPosixPath(path.relative(rootDir, node)))
                        .join(" -> ");
                    if (!reported.has(cycleKey)) {
                        reported.add(cycleKey);
                        errors.push(`${label} circular import: ${cycleKey}`);
                    }
                } else if (nextState === 0) {
                    state.set(nextNode, 1);
                    pathStack.push(nextNode);
                    indexStack.push(0);
                }
            } else {
                state.set(current, 2);
                pathStack.pop();
                indexStack.pop();
            }
        }
    }
}

function isAllTypeClause(clause) {
    const trimmed = clause.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
        return false;
    }
    const inner = trimmed.slice(1, -1).trim();
    if (inner === "") {
        return true;
    }
    const items = inner
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item !== "");
    if (items.length === 0) {
        return true;
    }
    return items.every((item) => item.startsWith("type "));
}

function isRelativeSpecifier(specifier) {
    return specifier.startsWith("./") || specifier.startsWith("../");
}

function maskLiteralsForSyntaxCheck(codeLine) {
    let result = "";
    let inSingleQuote = false;
    let inDoubleQuote = false;
    let inBacktick = false;
    let inRegex = false;
    let inRegexCharClass = false;
    let escaped = false;
    let lastNonSpace = "";
    let lastWord = "";
    let currentWord = "";

    for (let i = 0; i < codeLine.length; i += 1) {
        const ch = codeLine[i];
        if (inSingleQuote || inDoubleQuote || inBacktick) {
            if (escaped) {
                escaped = false;
                result += " ";
                continue;
            }
            if (ch === "\\") {
                escaped = true;
                result += " ";
                continue;
            }
            if (
                (inSingleQuote && ch === "'") ||
                (inDoubleQuote && ch === '"') ||
                (inBacktick && ch === "`")
            ) {
                inSingleQuote = false;
                inDoubleQuote = false;
                inBacktick = false;
                result += ch;
                lastNonSpace = ch;
                lastWord = "";
                continue;
            }
            result += " ";
            continue;
        }
        if (inRegex) {
            if (escaped) {
                escaped = false;
                result += " ";
                continue;
            }
            if (ch === "\\") {
                escaped = true;
                result += " ";
                continue;
            }
            if (ch === "[") {
                inRegexCharClass = true;
                result += " ";
                continue;
            }
            if (ch === "]" && inRegexCharClass) {
                inRegexCharClass = false;
                result += " ";
                continue;
            }
            if (ch === "/" && !inRegexCharClass) {
                inRegex = false;
                result += "/";
                lastNonSpace = "/";
                lastWord = "";
                continue;
            }
            result += " ";
            continue;
        }

        if (ch === "'") {
            inSingleQuote = true;
            result += ch;
            currentWord = "";
            continue;
        }
        if (ch === '"') {
            inDoubleQuote = true;
            result += ch;
            currentWord = "";
            continue;
        }
        if (ch === "`") {
            inBacktick = true;
            result += ch;
            currentWord = "";
            continue;
        }
        if (
            ch === "/" &&
            codeLine[i + 1] !== "/" &&
            codeLine[i + 1] !== "*" &&
            (REGEX_PREFIX_CHARS.has(lastNonSpace) ||
                REGEX_PREFIX_KEYWORDS.has(lastWord))
        ) {
            inRegex = true;
            inRegexCharClass = false;
            result += "/";
            currentWord = "";
            continue;
        }

        result += ch;
        if (WHITESPACE_CHAR_REGEX.test(ch)) {
            if (currentWord !== "") {
                lastWord = currentWord;
                currentWord = "";
            }
        } else {
            lastNonSpace = ch;
            if (
                (ch >= "a" && ch <= "z") ||
                (ch >= "A" && ch <= "Z") ||
                (ch >= "0" && ch <= "9") ||
                ch === "_" ||
                ch === "$"
            ) {
                currentWord += ch;
            } else {
                lastWord = currentWord;
                currentWord = "";
            }
        }
    }

    return result;
}

function resolveScriptTarget(sourceFilePath, specifier) {
    const baseDir = path.dirname(sourceFilePath);
    const candidates = [
        path.resolve(baseDir, specifier),
        path.resolve(baseDir, `${specifier}.mjs`),
        path.resolve(baseDir, specifier, "index.mjs")
    ];
    for (const candidate of candidates) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return candidate;
        }
    }
    return null;
}

function resolveTsTarget(sourceFilePath, specifier) {
    const baseDir = path.dirname(sourceFilePath);
    const candidates = [
        path.resolve(baseDir, `${specifier}.ts`),
        path.resolve(baseDir, specifier),
        path.resolve(baseDir, specifier, "index.ts")
    ];
    for (const candidate of candidates) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return candidate;
        }
    }
    return null;
}

function validateImportSpecifier(relativePath, specifier, errors) {
    if (specifier === "obsidian" || isRelativeSpecifier(specifier)) {
        return;
    }
    errors.push(
        `${relativePath}: prohibited external or Node import '${specifier}' (only 'obsidian' and relative imports allowed)`
    );
}
