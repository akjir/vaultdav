/**
 * TypeScript (src/*.ts) and Node ESM tooling (*.mjs) static rule and acyclic DAG checks.
 */

import fs from "node:fs";
import path from "node:path";
import {
    ADVISORY_PROD_LINE_LIMIT,
    countLines,
    extractJsCommentsAndCode,
    toPosixPath,
    WHITESPACE_CHAR_REGEX
} from "./utils.mjs";

const BARREL_EXPORT_REGEX = /(?:^|[;{}\n])\s*export\s*\*\s*from(?=\s*["'])/g;
const DYNAMIC_CODE_EXECUTION_REGEX =
    /(?:^|[^.\w$])(?:(?:window|activeWindow|globalThis|self)\s*\.\s*)?eval\b|(?:^|[^.\w$])(?:new\s+)?(?:(?:window|activeWindow|globalThis|self)\s*\.\s*)?Function\s*\(/g;
const DYNAMIC_IMPORT_CALL_REGEX = /(?:^|[^.\w$])import\s*\(/g;
const LOOKBEHIND_REGEX = new RegExp("\\(\\?<" + "[=!]", "g");
const MJS_FORBIDDEN_CODE_PATTERNS = [
    {
        pattern: LOOKBEHIND_REGEX,
        reason: "forbidden regex lookbehind (iOS compatibility)"
    }
];
const MJS_FORBIDDEN_MASKED_PATTERNS = [
    {
        pattern: BARREL_EXPORT_REGEX,
        reason: "forbidden barrel export (* from)"
    },
    {
        filter: isDynamicCodeExecutionMatch,
        pattern: DYNAMIC_CODE_EXECUTION_REGEX,
        reason: "forbidden dynamic code execution"
    },
    {
        pattern: /\bwhile\s*\(\s*true\s*\)/g,
        reason: "forbidden while (true) loop"
    },
    {
        pattern: /\bvar\s+/g,
        reason: "forbidden var declaration (use const or let)"
    },
    {
        pattern: /\bdebugger\b/g,
        reason: "forbidden debugger statement"
    }
];
const STATIC_IMPORT_EXPORT_HEAD_REGEX =
    /(?:^|[;{}\n])\s*(import|export)(?=\s|[*{"'])/g;
const STATIC_STRING_ARG_REGEX = /^(?:"([^"\\]*)"|'([^'\\]*)')$/;
const TOP_LEVEL_TYPE_BINDING_REGEX = /^type(?:\s+from\b|\s*,)/;
const TOP_LEVEL_TYPE_MODIFIER_REGEX = /^type(?=[\s{*])/;
const TS_FORBIDDEN_CODE_PATTERNS = [
    {
        pattern: /\.setAttr(?:ibute)?\s*\(\s*["'`]style["'`]/gi,
        reason: "forbidden inline style mutation (use CSS classes in styles.css)"
    },
    {
        pattern: /(?:\battr\s*:|\.setAttrs\s*\()\s*\{[^}]*["']style["']\s*:/gi,
        reason: "forbidden inline style mutation (use CSS classes in styles.css)"
    },
    {
        pattern: /\.obsidian\b/gi,
        reason: "hardcoded .obsidian path (use Vault#configDir)"
    },
    {
        pattern: LOOKBEHIND_REGEX,
        reason: "forbidden regex lookbehind (iOS compatibility)"
    },
    {
        pattern:
            /\/[^\n/]*(?:\\x(?:0[0-9a-fA-F]|1[0-9a-fA-F]|7[fF])|\\u00(?:0[0-9a-fA-F]|1[0-9a-fA-F]|7[fF])|\\u\{0*(?:[01]?[0-9a-fA-F]|7[fF])\}|\\c[A-Za-z])[^\n/]*\//g,
        reason: "forbidden control-character regex literal (use util.hasControlChars)"
    }
];
const TS_FORBIDDEN_MASKED_PATTERNS = [
    {
        pattern: BARREL_EXPORT_REGEX,
        reason: "forbidden barrel export (* from)"
    },
    {
        pattern: /\.(?:innerHTML|outerHTML|insertAdjacentHTML)\b/g,
        reason: "forbidden DOM HTML sink"
    },
    {
        pattern: /\b(?:activeDocument|document|ownerDocument)\s*\.\s*write(?:ln)?\s*\(/g,
        reason: "forbidden DOM sink document.write"
    },
    {
        pattern: /\.srcdoc\b|\bcreateContextualFragment\s*\(/g,
        reason: "forbidden HTML injection sink"
    },
    {
        pattern:
            /\.style(?:\s*\.\s*[a-zA-Z_$][a-zA-Z0-9_$]*\s*=(?!=)|\s*\[[^\]]+\]\s*=(?!=)|\s*\.\s*(?:setProperty|cssText)\b)|\.setCss(?:Styles|Props)\s*\(/g,
        reason: "forbidden inline style mutation (use CSS classes in styles.css)"
    },
    {
        pattern: /(?:\battr\s*:|\.setAttrs\s*\()\s*\{[^}]*\bstyle\s*:/gi,
        reason: "forbidden inline style mutation (use CSS classes in styles.css)"
    },
    {
        filter: isDynamicCodeExecutionMatch,
        pattern: DYNAMIC_CODE_EXECUTION_REGEX,
        reason: "forbidden dynamic code execution"
    },
    {
        pattern:
            /(?:^|[^.\w$])(?:(?:window|activeWindow|globalThis|self)\s*\.\s*)?(?:setTimeout|setInterval)\s*\(\s*["'`]/g,
        reason: "forbidden string timer execution"
    },
    {
        pattern: /\bconsole\s*\.\s*(?:log|info)\s*\(/g,
        reason: "forbidden console.log or console.info"
    },
    {
        pattern:
            /(?:^|[^.\w$])(?:(?:window|activeWindow|globalThis|self)\s*\.\s*)?(?:fetch\s*\(|XMLHttpRequest\b)/g,
        reason: "forbidden fetch or XMLHttpRequest (use requestUrl)"
    },
    {
        pattern: /\bnavigator\s*\.\s*(?:platform|userAgent)\b/g,
        reason: "forbidden navigator platform sniffing"
    },
    {
        pattern: /\bwhile\s*\(\s*true\s*\)/g,
        reason: "forbidden while (true) loop"
    },
    {
        pattern:
            /[=|:&,<([?]\s*any\b|\b(?:as|satisfies|keyof)\s+any\b|\bany\s*\[\]|=>\s*any\b/g,
        reason: "forbidden explicit any type"
    },
    {
        pattern: /\bvar\s+/g,
        reason: "forbidden var declaration (use const or let)"
    },
    {
        pattern: /(?:^|[^.\w$])delete\s+/g,
        reason: "forbidden delete operator (use Map instead of deleting object properties)"
    },
    {
        filter: isForInMatch,
        pattern: /(?:^|[^.\w$])for\s*\(/g,
        reason: "forbidden for...in loop (use Object.entries/Object.keys or Map)"
    },
    {
        pattern: /\bObject\s*\.\s*prototype\s*\.\s*hasOwnProperty\b/g,
        reason: "legacy Object.prototype.hasOwnProperty (use ES2022 Object.hasOwn)"
    },
    {
        pattern:
            /(?:^|[^.\w$])(?:(?:globalThis|self)\s*\.\s*)?(?:setTimeout|clearTimeout|setInterval|clearInterval)\s*\(/g,
        reason: "forbidden bare timer call (use window.setTimeout/clearTimeout/setInterval/clearInterval)"
    },
    {
        pattern: /\.(?:createElement(?:NS)?|createDocumentFragment)\s*\(/g,
        reason: "forbidden native DOM creation call (use Obsidian createEl/createDiv/createSpan/createSvg/createFragment helpers)"
    },
    {
        pattern: /\bdebugger\b/g,
        reason: "forbidden debugger statement"
    },
    {
        filter: isGlobalDocumentMatch,
        pattern:
            /(?:^|[^.\w$])(?:(?:window|globalThis|self)\s*\.\s*)?document\b/g,
        reason: "forbidden global document reference (use activeDocument)"
    },
    {
        pattern: /\bas\s+(?:TFile|TFolder)\b/g,
        reason: "forbidden TFile or TFolder type cast (use instanceof instead)"
    },
    {
        pattern: /\bdetachLeavesOfType\s*\(/g,
        reason: "forbidden detachLeavesOfType call"
    },
    {
        pattern: /\.setWarning\s*\(\s*\)/g,
        reason: "deprecated ButtonComponent.setWarning() (use setDestructive())"
    },
    {
        pattern: /(?:^|[^.\w$])require\s*\(/g,
        reason: "forbidden CommonJS require() call (use ES module imports)"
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
const TS_MEMBER_MODIFIERS = new Set([
    "abstract", "accessor", "declare", "get", "override",
    "private", "protected", "public", "readonly", "set", "static"
]);
const TS_NEWLINE_EXPR_KEYWORDS = new Set([
    "as", "await", "case", "delete", "in", "instanceof",
    "new", "of", "return", "satisfies", "throw", "typeof", "yield"
]);
const TYPE_SPECIFIER_PREFIX_REGEX =
    /^type\s+(?!as\s+[A-Za-z_$][A-Za-z0-9_$]*$)/;

export function checkMjsRules(rootDir, files, errors, advisories) {
    const mjsFiles = files.filter(
        (filePath) => path.extname(filePath) === ".mjs"
    );
    const scriptGraph = new Map();
    const importOptions = {
        allowTypeOnlySkip: false,
        extension: ".mjs",
        requireRelativeDynamicImport: false,
        srcDir: "",
        validateSpecifier: validateScriptImportSpecifier
    };

    for (const filePath of mjsFiles) {
        const relativePath = toPosixPath(path.relative(rootDir, filePath));
        const rawText = fs.readFileSync(filePath, "utf8");
        const scanned = extractJsCommentsAndCode(rawText);
        const lineStarts = buildLineStarts(scanned.codeText);
        const isEsbuildConfig = relativePath === "esbuild.config.mjs";
        if (!isEsbuildConfig) {
            const lineCount = countLines(rawText);
            if (lineCount > ADVISORY_PROD_LINE_LIMIT) {
                advisories.push(
                    `${relativePath}: ${lineCount} lines (> ${ADVISORY_PROD_LINE_LIMIT})`
                );
            }
        }
        checkFilePatterns(
            relativePath, scanned, lineStarts, MJS_FORBIDDEN_CODE_PATTERNS, MJS_FORBIDDEN_MASKED_PATTERNS, errors
        );
        if (!isEsbuildConfig) {
            const relativeTargets = collectImports(
                relativePath, filePath, scanned, lineStarts, importOptions, errors
            );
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
    const importOptions = {
        allowTypeOnlySkip: true,
        extension: ".ts",
        requireRelativeDynamicImport: true,
        srcDir: path.resolve(rootDir, "src"),
        validateSpecifier: validateTsImportSpecifier
    };

    for (const filePath of tsSourceFiles) {
        const relativePath = toPosixPath(path.relative(rootDir, filePath));
        const rawText = fs.readFileSync(filePath, "utf8");
        const scanned = extractJsCommentsAndCode(rawText);
        const lineStarts = buildLineStarts(scanned.codeText);
        const lineCount = countLines(rawText);
        if (lineCount > ADVISORY_PROD_LINE_LIMIT) {
            advisories.push(
                `${relativePath}: ${lineCount} lines (> ${ADVISORY_PROD_LINE_LIMIT})`
            );
        }
        checkFilePatterns(
            relativePath, scanned, lineStarts, TS_FORBIDDEN_CODE_PATTERNS, TS_FORBIDDEN_MASKED_PATTERNS, errors
        );
        const runtimeTargets = collectImports(
            relativePath, filePath, scanned, lineStarts, importOptions, errors
        );
        runtimeGraph.set(path.resolve(filePath), runtimeTargets);
    }

    findCycles(rootDir, runtimeGraph, errors, "TypeScript runtime module");
}

function addResolvedTarget(sourceFilePath, specifier, extension, targets, seen) {
    const resolved = resolveModuleTarget(sourceFilePath, specifier, extension);
    if (resolved !== null && !seen.has(resolved)) {
        seen.add(resolved);
        targets.push(resolved);
    }
}

function buildLineStarts(text) {
    const starts = [0];
    for (let i = 0; i < text.length; i += 1) {
        if (text[i] === "\n") {
            starts.push(i + 1);
        }
    }
    return starts;
}

function checkCommentPatterns(relativePath, commentLines, patterns, errors) {
    for (let i = 0; i < commentLines.length; i += 1) {
        const commentLine = commentLines[i];
        if (commentLine === "") {
            continue;
        }
        const lineNumber = i + 1;
        for (const entry of patterns) {
            if (entry.pattern.test(commentLine)) {
                errors.push(`${relativePath}:${lineNumber}: ${entry.reason}`);
            }
        }
    }
}

function checkFilePatterns(relativePath, scanned, lineStarts, codePatterns, maskedPatterns, errors) {
    checkCommentPatterns(relativePath, scanned.commentLines, TS_FORBIDDEN_SUPPRESSION_PATTERNS, errors);
    checkFullTextPatterns(relativePath, scanned.codeText, lineStarts, codePatterns, errors);
    checkFullTextPatterns(relativePath, scanned.maskedCodeText, lineStarts, maskedPatterns, errors);
}

function checkFullTextPatterns(relativePath, text, lineStarts, patterns, errors) {
    for (const entry of patterns) {
        const reportedLines = new Set();
        entry.pattern.lastIndex = 0;
        let match = entry.pattern.exec(text);
        while (match !== null) {
            recordFilteredMatch(relativePath, text, lineStarts, entry, match, reportedLines, errors);
            if (match[0].length === 0) {
                entry.pattern.lastIndex += 1;
            }
            match = entry.pattern.exec(text);
        }
    }
}

function collectDynamicImports(relativePath, filePath, scanned, lineStarts, options, targets, seen, errors) {
    const masked = scanned.maskedCodeText;
    const code = scanned.codeText;
    DYNAMIC_IMPORT_CALL_REGEX.lastIndex = 0;
    let match = DYNAMIC_IMPORT_CALL_REGEX.exec(masked);
    while (match !== null) {
        const openParenIndex = match.index + match[0].length - 1;
        const tokenOffset = skipLeadingWhitespace(masked, match.index, openParenIndex);
        const lineNumber = indexToLineNumber(lineStarts, tokenOffset);
        const closeParenIndex = findClosingParenIndex(masked, openParenIndex);
        const rawArg = closeParenIndex !== -1 ? code.slice(openParenIndex + 1, closeParenIndex).trim() : "";
        const staticMatch = STATIC_STRING_ARG_REGEX.exec(rawArg);
        if (staticMatch === null) {
            errors.push(`${relativePath}:${lineNumber}: forbidden dynamic import() with non-static specifier`);
        } else {
            const specifier = staticMatch[1] ?? staticMatch[2] ?? "";
            handleDynamicImportSpecifier(relativePath, filePath, lineNumber, specifier, options, targets, seen, errors);
        }
        match = DYNAMIC_IMPORT_CALL_REGEX.exec(masked);
    }
}

function collectImports(relativePath, filePath, scanned, lineStarts, options, errors) {
    const targets = [];
    const seen = new Set();
    collectStaticImports(relativePath, filePath, scanned, options, targets, seen, errors);
    collectDynamicImports(relativePath, filePath, scanned, lineStarts, options, targets, seen, errors);
    return targets;
}

function collectStaticImports(relativePath, filePath, scanned, options, targets, seen, errors) {
    const masked = scanned.maskedCodeText;
    const code = scanned.codeText;
    STATIC_IMPORT_EXPORT_HEAD_REGEX.lastIndex = 0;
    let match = STATIC_IMPORT_EXPORT_HEAD_REGEX.exec(masked);
    while (match !== null) {
        const keyword = match[1] ?? "";
        const afterKeywordIndex = match.index + match[0].length;
        const parsed = parseStaticImportExportAt(masked, code, keyword, afterKeywordIndex);
        if (parsed !== null) {
            options.validateSpecifier(relativePath, parsed.specifier, errors, filePath, options.srcDir);
            const isRuntime =
                !options.allowTypeOnlySkip ||
                (!parsed.isTopLevelType && !isAllTypeClause(parsed.clause));
            if (isRuntime && isRelativeSpecifier(parsed.specifier)) {
                addResolvedTarget(filePath, parsed.specifier, options.extension, targets, seen);
            }
            if (parsed.endIndex > STATIC_IMPORT_EXPORT_HEAD_REGEX.lastIndex) {
                STATIC_IMPORT_EXPORT_HEAD_REGEX.lastIndex = parsed.endIndex;
            }
        }
        match = STATIC_IMPORT_EXPORT_HEAD_REGEX.exec(masked);
    }
}

function findClosingParenIndex(maskedCodeText, openParenIndex) {
    let depth = 0;
    for (let i = openParenIndex; i < maskedCodeText.length; i += 1) {
        const ch = maskedCodeText[i];
        if (ch === "(") {
            depth += 1;
        } else if (ch === ")") {
            depth -= 1;
            if (depth === 0) {
                return i;
            }
        }
    }
    return -1;
}

function findCycles(rootDir, graph, errors, label) {
    const state = new Map();
    const reported = new Set();
    const nodes = Array.from(graph.keys()).sort();

    for (const start of nodes) {
        if ((state.get(start) ?? 0) !== 0) {
            continue;
        }
        walkCycleComponent(rootDir, graph, start, state, reported, errors, label);
    }
}

function handleDynamicImportSpecifier(relativePath, filePath, lineNumber, specifier, options, targets, seen, errors) {
    if (options.requireRelativeDynamicImport && !isRelativeSpecifier(specifier)) {
        if (specifier === "obsidian") {
            errors.push(`${relativePath}:${lineNumber}: forbidden dynamic import() with non-relative specifier '${specifier}'`);
        } else {
            options.validateSpecifier(relativePath, specifier, errors, filePath, options.srcDir);
        }
        return;
    }
    options.validateSpecifier(relativePath, specifier, errors, filePath, options.srcDir);
    if (isRelativeSpecifier(specifier)) {
        addResolvedTarget(filePath, specifier, options.extension, targets, seen);
    }
}

function indexToLineNumber(lineStarts, offset) {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
        const mid = Math.floor((low + high + 1) / 2);
        if (lineStarts[mid] <= offset) {
            low = mid;
        } else {
            high = mid - 1;
        }
    }
    return low + 1;
}

function isAllTypeClause(clause) {
    const trimmed = clause.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
        return false;
    }
    const inner = trimmed.slice(1, -1).trim();
    if (inner === "") {
        return false;
    }
    const items = inner
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item !== "");
    if (items.length === 0) {
        return false;
    }
    return items.every((item) => TYPE_SPECIFIER_PREFIX_REGEX.test(item));
}

function isDynamicCodeExecutionMatch(text, match) {
    const matched = match[0];
    if (matched.endsWith("(") || matched.includes(".")) {
        return true;
    }
    const end = match.index + matched.length;
    return !isPropertyKeyDeclaration(text, end - 4, end);
}

function isForInMatch(text, match) {
    const openParen = match.index + match[0].length - 1;
    const closeParen = findClosingParenIndex(text, openParen);
    if (closeParen === -1) {
        return false;
    }
    let depth = 0;
    let hasLhs = false;
    let prevWasDot = false;
    let prevWord = "";
    let firstOp = "";

    for (let i = openParen + 1; i < closeParen; i += 1) {
        const ch = text[i];
        if (ch === "(" || ch === "[" || ch === "{") {
            depth += 1;
            continue;
        }
        if (ch === ")" || ch === "]" || ch === "}") {
            depth = depth > 0 ? depth - 1 : 0;
            if (depth === 0) {
                hasLhs = true;
                prevWasDot = false;
                prevWord = "";
            }
            continue;
        }
        if (depth !== 0) {
            continue;
        }
        if (ch === ";") {
            return false;
        }
        if (!isIdentChar(ch)) {
            if (!WHITESPACE_CHAR_REGEX.test(ch)) {
                prevWasDot = ch === ".";
                prevWord = "";
            }
            continue;
        }
        let end = i + 1;
        while (end < closeParen && isIdentChar(text[end])) {
            end += 1;
        }
        const word = text.slice(i, end);
        const afterDecl = prevWord === "const" || prevWord === "let" || prevWord === "var";
        if (!prevWasDot && hasLhs && !afterDecl && firstOp === "" && (word === "in" || word === "of")) {
            firstOp = word;
        }
        hasLhs = hasLhs || (word !== "const" && word !== "let" && word !== "var");
        prevWord = word;
        prevWasDot = false;
        i = end - 1;
    }
    return firstOp === "in";
}

function isGlobalDocumentMatch(text, match) {
    const matched = match[0];
    if (matched.includes(".")) {
        return true;
    }
    const end = match.index + matched.length;
    return !isPropertyKeyDeclaration(text, end - 8, end);
}

function isIdentChar(ch) {
    if (ch === undefined) {
        return false;
    }
    return (
        (ch >= "a" && ch <= "z") ||
        (ch >= "A" && ch <= "Z") ||
        (ch >= "0" && ch <= "9") ||
        ch === "_" ||
        ch === "$"
    );
}

function isPathInsideDir(targetPath, baseDir) {
    const relative = path.relative(baseDir, targetPath);
    return (
        relative !== ".." &&
        !relative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relative)
    );
}

function isPropertyKeyDeclaration(text, identStart, identEnd) {
    const afterIdent = skipLeadingWhitespace(text, identEnd, text.length);
    const colonPos =
        text[afterIdent] === "?"
            ? skipLeadingWhitespace(text, afterIdent + 1, text.length)
            : afterIdent;
    if (text[colonPos] !== ":" || text[colonPos + 1] === ":") {
        return false;
    }
    let prev = identStart - 1;
    let crossedNewline = false;
    while (prev >= 0 && WHITESPACE_CHAR_REGEX.test(text[prev])) {
        crossedNewline = crossedNewline || text[prev] === "\n";
        prev -= 1;
    }
    if (prev < 0) {
        return false;
    }
    const prevChar = text[prev];
    if (prevChar === "{" || prevChar === "," || prevChar === ";" || prevChar === "(") {
        return true;
    }
    if (crossedNewline && (prevChar === ">" || prevChar === "]" || prevChar === ")" || prevChar === "}")) {
        return true;
    }
    if (!isIdentChar(prevChar)) {
        return false;
    }
    let wordStart = prev;
    while (wordStart > 0 && isIdentChar(text[wordStart - 1])) {
        wordStart -= 1;
    }
    const prevWord = text.slice(wordStart, prev + 1);
    if (TS_MEMBER_MODIFIERS.has(prevWord)) {
        return true;
    }
    return crossedNewline && !TS_NEWLINE_EXPR_KEYWORDS.has(prevWord);
}

function isRelativeSpecifier(specifier) {
    return specifier.startsWith("./") || specifier.startsWith("../");
}

function parseStaticImportExportAt(masked, code, keyword, afterKeywordIndex) {
    let pos = skipLeadingWhitespace(masked, afterKeywordIndex, masked.length);
    if (pos >= masked.length) {
        return null;
    }
    if (keyword === "import" && (masked[pos] === '"' || masked[pos] === "'")) {
        return readQuotedSpecifier(masked, code, pos, "", false);
    }

    let isTopLevelType = false;
    const rest = masked.slice(pos);
    if (
        TOP_LEVEL_TYPE_MODIFIER_REGEX.test(rest) &&
        !TOP_LEVEL_TYPE_BINDING_REGEX.test(rest)
    ) {
        isTopLevelType = true;
        pos = skipLeadingWhitespace(masked, pos + 4, masked.length);
    }
    if (keyword === "export" && masked[pos] !== "*" && masked[pos] !== "{") {
        return null;
    }

    const clauseStart = pos;
    let braceDepth = 0;
    while (pos < masked.length) {
        const ch = masked[pos];
        if (ch === "{") {
            braceDepth += 1;
            pos += 1;
            continue;
        }
        if (ch === "}") {
            braceDepth -= 1;
            if (braceDepth < 0) {
                return null;
            }
            pos += 1;
            continue;
        }
        if (braceDepth === 0) {
            if (ch === ";" || ch === "=" || ch === "(") {
                return null;
            }
            if (
                masked.startsWith("from", pos) &&
                (pos === clauseStart || !isIdentChar(masked[pos - 1])) &&
                !isIdentChar(masked[pos + 4])
            ) {
                const quotePos = skipLeadingWhitespace(
                    masked,
                    pos + 4,
                    masked.length
                );
                if (masked[quotePos] === '"' || masked[quotePos] === "'") {
                    const clause = code.slice(clauseStart, pos).trim();
                    return readQuotedSpecifier(
                        masked,
                        code,
                        quotePos,
                        clause,
                        isTopLevelType
                    );
                }
            }
        }
        pos += 1;
    }
    return null;
}

function readQuotedSpecifier(masked, code, quotePos, clause, isTopLevelType) {
    const quoteChar = masked[quotePos];
    const endQuote = masked.indexOf(quoteChar, quotePos + 1);
    if (endQuote === -1) {
        return null;
    }
    return {
        clause,
        endIndex: endQuote + 1,
        isTopLevelType,
        specifier: code.slice(quotePos + 1, endQuote)
    };
}

function recordCycle(rootDir, pathStack, nextNode, reported, errors, label) {
    const cycleStart = pathStack.indexOf(nextNode);
    const cycleNodes = pathStack.slice(cycleStart).concat(nextNode);
    const cycleKey = cycleNodes
        .map((node) => toPosixPath(path.relative(rootDir, node)))
        .join(" -> ");
    if (!reported.has(cycleKey)) {
        reported.add(cycleKey);
        errors.push(`${label} circular import: ${cycleKey}`);
    }
}

function recordFilteredMatch(relativePath, text, lineStarts, entry, match, reportedLines, errors) {
    if (entry.filter !== undefined && !entry.filter(text, match)) {
        return;
    }
    const tokenOffset = skipLeadingStatementPrefix(text, match.index, match.index + match[0].length);
    const lineNumber = indexToLineNumber(lineStarts, tokenOffset);
    if (!reportedLines.has(lineNumber)) {
        reportedLines.add(lineNumber);
        errors.push(`${relativePath}:${lineNumber}: ${entry.reason}`);
    }
}

function resolveModuleTarget(sourceFilePath, specifier, extension) {
    const baseDir = path.dirname(sourceFilePath);
    const candidates = [
        path.resolve(baseDir, `${specifier}${extension}`),
        path.resolve(baseDir, specifier),
        path.resolve(baseDir, specifier, `index${extension}`)
    ];
    for (const candidate of candidates) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return candidate;
        }
    }
    return null;
}

function skipLeadingStatementPrefix(text, start, end) {
    let offset = start;
    while (
        offset < end &&
        (WHITESPACE_CHAR_REGEX.test(text[offset]) ||
            text[offset] === ";" ||
            text[offset] === "{" ||
            text[offset] === "}")
    ) {
        offset += 1;
    }
    return offset;
}

function skipLeadingWhitespace(text, start, end) {
    let offset = start;
    while (offset < end && WHITESPACE_CHAR_REGEX.test(text[offset])) {
        offset += 1;
    }
    return offset;
}

function validateScriptImportSpecifier(relativePath, specifier, errors) {
    if (specifier.startsWith("node:") || isRelativeSpecifier(specifier)) {
        return;
    }
    errors.push(
        `${relativePath}: prohibited script import '${specifier}' (only 'node:*' built-ins and relative imports allowed)`
    );
}

function validateTsImportSpecifier(
    relativePath,
    specifier,
    errors,
    filePath,
    srcDir
) {
    if (specifier === "obsidian") {
        return;
    }
    if (isRelativeSpecifier(specifier)) {
        const resolved = path.resolve(path.dirname(filePath), specifier);
        if (srcDir !== "" && !isPathInsideDir(resolved, srcDir)) {
            errors.push(
                `${relativePath}: prohibited relative import '${specifier}' escaping src/ (only 'obsidian' and relative imports within src/ allowed)`
            );
        }
        return;
    }
    errors.push(
        `${relativePath}: prohibited external or Node import '${specifier}' (only 'obsidian' and relative imports allowed)`
    );
}

function walkCycleComponent(
    rootDir,
    graph,
    start,
    state,
    reported,
    errors,
    label
) {
    const pathStack = [start];
    const indexStack = [0];
    state.set(start, 1);

    while (pathStack.length > 0) {
        const current = pathStack[pathStack.length - 1];
        const neighbors = graph.get(current) ?? [];
        const nextIndex = indexStack[indexStack.length - 1];
        if (nextIndex >= neighbors.length) {
            state.set(current, 2);
            pathStack.pop();
            indexStack.pop();
            continue;
        }
        indexStack[indexStack.length - 1] = nextIndex + 1;
        const nextNode = neighbors[nextIndex];
        const nextState = state.get(nextNode) ?? 0;
        if (nextState === 1) {
            recordCycle(rootDir, pathStack, nextNode, reported, errors, label);
        } else if (nextState === 0) {
            state.set(nextNode, 1);
            pathStack.push(nextNode);
            indexStack.push(0);
        }
    }
}
