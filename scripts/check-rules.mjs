#!/usr/bin/env node

/**
 * Automated VaultDAV hygiene, dependency boundary, acyclic import DAG,
 * CSS scoping, and proposal structure checker.
 *
 * Uses Node.js built-ins only (zero external dependencies).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ADVISORY_PROD_LINE_LIMIT = 900;
const CSS_AT_WRAPPER_REGEX = /^@(?:container|media|supports)\b/i;
const CSS_COLOR_HEX_REGEX = /#[0-9a-fA-F]{3,8}\b/;
const CSS_COLOR_FUNC_REGEX = /\b(?:rgba?|hsla?)\s*\(/i;
const CSS_EXTERNAL_URL_REGEX = /\burl\(\s*["']?(?:https?:|\/\/)/i;
const CSS_IMPORTANT_REGEX = /!important\b/i;
const CSS_IMPORT_RULE_REGEX = /^@import\b/i;
const DEFAULT_ROOT = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    ".."
);
const DYNAMIC_IMPORT_REGEX = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
const GENERATED_FILES = new Set([
    "main.js",
    "main.js.map",
    "release-notes.md"
]);
const MAX_AGENTS_MD_BYTES = 24_000;
const PROPOSAL_DATE_REGEX = /^-\s+\*\*Date:\*\*\s*\d{4}-\d{2}-\d{2}\s*$/;
const PROPOSAL_FILENAME_REGEX = /^\d{3}-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/;
const PROPOSAL_REQUIRED_SECTIONS = [
    "## 1. Objective",
    "## 2. Technical Design",
    "## 3. Verification Plan",
    "## 4. Implementation Steps"
];
const PROPOSAL_SCOPE_REGEX = /^-\s+\*\*Scope:\*\*\s*\S+/;
const PROPOSAL_STATUS_REGEX =
    /^[-*]\s+\*\*Status:\*\*\s*(Draft|Approved|Implemented|Rejected)\s*$/;
const SKIP_DIRS = new Set([
    ".git",
    "build",
    "coverage",
    "dist",
    "node_modules"
]);
const STATIC_IMPORT_EXPORT_REGEX =
    /^\s*(?:import|export)\s+(?:(type)\s+)?(?:(\{[\s\S]*?\}|[^;]*?)\s+from\s+)?["']([^"']+)["']/gm;
const TEXT_EXTENSIONS = new Set([
    ".css",
    ".js",
    ".json",
    ".md",
    ".mjs",
    ".sh",
    ".ts",
    ".yaml",
    ".yml"
]);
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
        pattern: /:\s*any\b|\bas\s+any\b|<any>/,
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

function addResolvedTarget(sourceFilePath, specifier, targets, seen) {
    const resolved = resolveTsTarget(sourceFilePath, specifier);
    if (resolved !== null && !seen.has(resolved)) {
        seen.add(resolved);
        targets.push(resolved);
    }
}

function checkAgentsBudget(rootDir, errors) {
    const agentsPath = path.join(rootDir, "AGENTS.md");
    if (!fs.existsSync(agentsPath)) {
        errors.push("AGENTS.md: missing root agent rules file");
        return;
    }
    const size = fs.statSync(agentsPath).size;
    if (size >= MAX_AGENTS_MD_BYTES) {
        errors.push(
            `AGENTS.md: ${size} bytes exceeds limit (${MAX_AGENTS_MD_BYTES} bytes)`
        );
    }
}

function checkCssDeclarationLine(relativePath, lineNumber, line, errors) {
    if (CSS_IMPORTANT_REGEX.test(line)) {
        errors.push(`${relativePath}:${lineNumber}: forbidden !important override`);
    }
    if (CSS_COLOR_HEX_REGEX.test(line) || CSS_COLOR_FUNC_REGEX.test(line)) {
        errors.push(
            `${relativePath}:${lineNumber}: hardcoded color literal (use Obsidian CSS variables)`
        );
    }
    if (CSS_EXTERNAL_URL_REGEX.test(line)) {
        errors.push(
            `${relativePath}:${lineNumber}: forbidden external CSS url() resource`
        );
    }
}

function checkCssRuleBody(relativePath, startLine, body, errors) {
    const lines = body.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
        checkCssDeclarationLine(relativePath, startLine + i, lines[i], errors);
    }
}

function checkCssRules(rootDir, errors) {
    const cssPath = path.join(rootDir, "styles.css");
    if (!fs.existsSync(cssPath)) {
        return;
    }
    const relativePath = toPosixPath(path.relative(rootDir, cssPath));
    const text = stripBlockCommentsPreservingNewlines(
        fs.readFileSync(cssPath, "utf8")
    );
    const blockStack = [];
    let buffer = "";
    let bufferStartLine = 1;
    let lineNumber = 1;

    for (let i = 0; i < text.length; i += 1) {
        const ch = text[i];
        if (ch === "\n") {
            lineNumber += 1;
        }
        if (ch === "{") {
            const header = buffer.trim();
            const currentContext =
                blockStack.length > 0 ? blockStack[blockStack.length - 1] : "root";
            if (header.startsWith("@")) {
                if (CSS_AT_WRAPPER_REGEX.test(header)) {
                    blockStack.push("at-wrapper");
                } else {
                    blockStack.push("at-other");
                }
            } else if (currentContext === "root" || currentContext === "at-wrapper") {
                validateCssSelectors(relativePath, bufferStartLine, header, errors);
                blockStack.push("rule");
            } else {
                blockStack.push("nested");
            }
            buffer = "";
            bufferStartLine = lineNumber;
            continue;
        }
        if (ch === "}") {
            const closedContext = blockStack.pop();
            if (closedContext === "rule" || closedContext === "nested") {
                checkCssRuleBody(relativePath, bufferStartLine, buffer, errors);
            }
            buffer = "";
            bufferStartLine = lineNumber;
            continue;
        }
        if (ch === ";" && blockStack.length === 0) {
            const statement = buffer.trim();
            if (CSS_IMPORT_RULE_REGEX.test(statement)) {
                errors.push(
                    `${relativePath}:${bufferStartLine}: forbidden @import rule`
                );
            }
            buffer = "";
            bufferStartLine = lineNumber;
            continue;
        }
        if (buffer === "" && /\s/.test(ch)) {
            bufferStartLine = lineNumber;
            continue;
        }
        buffer += ch;
    }
}

function checkFileHygiene(rootDir, files, errors) {
    for (const filePath of files) {
        const relativePath = toPosixPath(path.relative(rootDir, filePath));
        const baseName = path.basename(filePath);
        if (GENERATED_FILES.has(baseName)) {
            continue;
        }
        if (!TEXT_EXTENSIONS.has(path.extname(filePath))) {
            continue;
        }
        const raw = fs.readFileSync(filePath);
        if (raw.length === 0) {
            continue;
        }
        if (raw.includes(Buffer.from("\r\n"))) {
            errors.push(`${relativePath}: contains CRLF line endings`);
        }
        if (raw[raw.length - 1] !== 0x0a) {
            errors.push(`${relativePath}: missing trailing EOF newline`);
        }
        const lines = raw.toString("utf8").split("\n");
        for (let i = 0; i < lines.length; i += 1) {
            const rawLine = lines[i];
            const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
            if (line.endsWith(" ") || line.endsWith("\t")) {
                errors.push(`${relativePath}:${i + 1}: trailing whitespace`);
            }
        }
    }
}

function checkLinePatterns(relativePath, lineNumber, line, patterns, errors) {
    for (const entry of patterns) {
        if (entry.pattern.test(line)) {
            errors.push(`${relativePath}:${lineNumber}: ${entry.reason}`);
        }
    }
}

function checkProposalFile(relativePath, filePath, errors) {
    const fileName = path.basename(filePath);
    if (!PROPOSAL_FILENAME_REGEX.test(fileName)) {
        errors.push(
            `${relativePath}: invalid proposal filename (expected NNN-short-kebab-title.md)`
        );
        return;
    }
    const text = fs.readFileSync(filePath, "utf8");
    const lines = text.split("\n");
    const headerLines = lines.slice(0, 12);
    let status = "";
    let hasDate = false;
    let hasScope = false;

    for (const line of headerLines) {
        const statusMatch = PROPOSAL_STATUS_REGEX.exec(line);
        if (statusMatch !== null && status === "") {
            status = statusMatch[1];
        }
        if (PROPOSAL_DATE_REGEX.test(line)) {
            hasDate = true;
        }
        if (PROPOSAL_SCOPE_REGEX.test(line)) {
            hasScope = true;
        }
    }

    if (status === "") {
        errors.push(
            `${relativePath}: missing valid Status header (Draft | Approved | Implemented | Rejected)`
        );
        return;
    }
    if (status !== "Draft") {
        return;
    }
    if (!hasDate) {
        errors.push(`${relativePath}: Draft proposal missing '- **Date:** YYYY-MM-DD' header`);
    }
    if (!hasScope) {
        errors.push(`${relativePath}: Draft proposal missing '- **Scope:** ...' header`);
    }
    for (const heading of PROPOSAL_REQUIRED_SECTIONS) {
        if (!lines.includes(heading)) {
            errors.push(`${relativePath}: Draft proposal missing required section '${heading}'`);
        }
    }
}

function checkProposalHygiene(rootDir, files, errors) {
    const proposalsPrefix = ".agents/proposals/";
    for (const filePath of files) {
        const relativePath = toPosixPath(path.relative(rootDir, filePath));
        if (!relativePath.startsWith(proposalsPrefix)) {
            continue;
        }
        if (path.extname(filePath) !== ".md") {
            continue;
        }
        checkProposalFile(relativePath, filePath, errors);
    }
}

function checkTypeScriptFileLines(relativePath, rawText, errors) {
    const rawLines = rawText.split("\n");
    const strippedText = stripBlockCommentsPreservingNewlines(rawText);
    const strippedLines = strippedText.split("\n");

    for (let i = 0; i < rawLines.length; i += 1) {
        const lineNumber = i + 1;
        const rawLine = rawLines[i];
        checkLinePatterns(
            relativePath,
            lineNumber,
            rawLine,
            TS_FORBIDDEN_SUPPRESSION_PATTERNS,
            errors
        );
        const codeLine = stripSingleLineComment(strippedLines[i] ?? "");
        checkLinePatterns(
            relativePath,
            lineNumber,
            codeLine,
            TS_FORBIDDEN_CODE_PATTERNS,
            errors
        );
    }
}

function checkTypeScriptRules(rootDir, files, errors, advisories) {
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
            addResolvedTarget(filePath, specifier, targets, seen);
        }
        match = STATIC_IMPORT_EXPORT_REGEX.exec(stripped);
    }

    DYNAMIC_IMPORT_REGEX.lastIndex = 0;
    let dynamicMatch = DYNAMIC_IMPORT_REGEX.exec(stripped);
    while (dynamicMatch !== null) {
        const specifier = dynamicMatch[1] ?? "";
        validateImportSpecifier(relativePath, specifier, errors);
        if (isRelativeSpecifier(specifier)) {
            addResolvedTarget(filePath, specifier, targets, seen);
        }
        dynamicMatch = DYNAMIC_IMPORT_REGEX.exec(stripped);
    }

    return targets;
}

function countLines(text) {
    if (text === "") {
        return 0;
    }
    const normalized = text.endsWith("\n") ? text.slice(0, -1) : text;
    return normalized.split("\n").length;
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

function iterWorkspaceFiles(rootDir) {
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

function main() {
    let options = { rootDir: DEFAULT_ROOT, showAdvisories: false };
    try {
        options = parseCliArgs(process.argv.slice(2));
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(message);
        return 2;
    }

    const files = iterWorkspaceFiles(options.rootDir);
    const errors = [];
    const advisories = [];

    checkAgentsBudget(options.rootDir, errors);
    checkFileHygiene(options.rootDir, files, errors);
    checkProposalHygiene(options.rootDir, files, errors);
    checkTypeScriptRules(options.rootDir, files, errors, advisories);
    checkCssRules(options.rootDir, errors);

    if (options.showAdvisories && advisories.length > 0) {
        console.log(`Advisories (${advisories.length}):`);
        for (const item of advisories) {
            console.log(`  [advisory] ${item}`);
        }
    }

    if (errors.length > 0) {
        console.error(`Rule check failed with ${errors.length} error(s):`);
        for (const item of errors) {
            console.error(`  [error] ${item}`);
        }
        return 1;
    }

    console.log(
        `Rule check passed (${files.length} files scanned, ${advisories.length} size advisories).`
    );
    return 0;
}

function parseCliArgs(argv) {
    let rootDir = DEFAULT_ROOT;
    let showAdvisories = false;

    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === "--show-advisories") {
            showAdvisories = true;
        } else if (arg === "--root") {
            const value = argv[i + 1];
            if (value === undefined || value.trim() === "") {
                throw new Error("Missing path argument for --root");
            }
            rootDir = path.resolve(value);
            i += 1;
        } else {
            throw new Error(`Unknown argument: ${arg}`);
        }
    }

    return { rootDir, showAdvisories };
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

function stripBlockCommentsPreservingNewlines(text) {
    return text.replace(/\/\*[\s\S]*?\*\//g, (segment) =>
        segment.replace(/[^\n]/g, " ")
    );
}

function stripCommentsPreservingNewlines(text) {
    const withoutBlocks = stripBlockCommentsPreservingNewlines(text);
    return withoutBlocks
        .split("\n")
        .map((line) => stripSingleLineComment(line))
        .join("\n");
}

function stripSingleLineComment(line) {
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

function toPosixPath(filePath) {
    return filePath.split(path.sep).join("/");
}

function validateCssSelectors(relativePath, lineNumber, rawHeader, errors) {
    const selectors = rawHeader.split(",");
    for (const rawSelector of selectors) {
        const selector = rawSelector.trim();
        if (selector === "") {
            continue;
        }
        if (!selector.startsWith(".vaultdav-")) {
            errors.push(
                `${relativePath}:${lineNumber}: unscoped CSS selector '${selector}' (must start with .vaultdav-)`
            );
        }
    }
}

function validateImportSpecifier(relativePath, specifier, errors) {
    if (specifier === "obsidian" || isRelativeSpecifier(specifier)) {
        return;
    }
    errors.push(
        `${relativePath}: prohibited external or Node import '${specifier}' (only 'obsidian' and relative imports allowed)`
    );
}

process.exit(main());
