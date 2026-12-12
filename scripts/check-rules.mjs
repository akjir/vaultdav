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
const BOARD_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const BOARD_ID_REGEX = /^\d{3}$/;
const BOARD_LINK_REGEX = /^\[`?([^\]`]+)`?\]\(([^)\s]+)\)$/;
const BOARD_RELATIVE_PATH = ".agents/proposals/BOARD.md";
const BOARD_REQUIRED_SECTIONS = [
    "### Active Proposals",
    "### Completed Proposals"
];
const BOARD_SECTION_STATUSES = new Map([
    ["### Active Proposals", new Set(["Approved", "Draft"])],
    ["### Completed Proposals", new Set(["Implemented"])],
    ["### Rejected Proposals", new Set(["Rejected"])]
]);
const BOARD_TABLE_SEPARATOR_REGEX = /^\|(?:\s*:?-+:?\s*\|)+$/;
const CSS_ATTR_CLASS_SUBSTRING_REGEX = /\[\s*class\s*\*\s*=/i;
const CSS_AT_WRAPPER_REGEX =
    /^@(?:container|media|supports|layer|scope|starting-style)\b/i;
const CSS_COLOR_FUNC_REGEX =
    /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\s*\(/i;
const CSS_COLOR_HEX_REGEX = /#[0-9a-fA-F]{3,8}\b/;
const CSS_COLOR_PROPERTY_REGEX =
    /^(?:color|background(?:-color)?|border(?:-(?:top|right|bottom|left|inline|block|inline-start|inline-end|block-start|block-end))?(?:-color)?|outline(?:-color)?|fill|stroke|caret-color|accent-color|text-decoration-color|box-shadow|text-shadow)$/i;
const CSS_CUSTOM_PROP_REF_REGEX = /--[a-zA-Z0-9_-]+/g;
const CSS_CUSTOM_PROP_VALID_REGEX = /^--vaultdav-[a-z0-9-]+$/i;
const CSS_EXTERNAL_URL_REGEX = /\burl\(\s*["']?(?:https?:|\/\/)/i;
const CSS_ID_SELECTOR_REGEX = /#[a-zA-Z_-]/;
const CSS_IMPORTANT_REGEX = /!important\b/i;
const CSS_IMPORT_RULE_REGEX = /^@import\b/i;
const CSS_KEYFRAMES_REGEX = /^@(?:-[a-z]+-)?keyframes\s+["']?([^\s{"']+)["']?/i;
const CSS_NAMED_COLORS = new Set([
    "aliceblue",
    "antiquewhite",
    "aqua",
    "aquamarine",
    "azure",
    "beige",
    "bisque",
    "black",
    "blanchedalmond",
    "blue",
    "blueviolet",
    "brown",
    "burlywood",
    "cadetblue",
    "chartreuse",
    "chocolate",
    "coral",
    "cornflowerblue",
    "cornsilk",
    "crimson",
    "cyan",
    "darkblue",
    "darkcyan",
    "darkgoldenrod",
    "darkgray",
    "darkgreen",
    "darkgrey",
    "darkkhaki",
    "darkmagenta",
    "darkolivegreen",
    "darkorange",
    "darkorchid",
    "darkred",
    "darksalmon",
    "darkseagreen",
    "darkslateblue",
    "darkslategray",
    "darkslategrey",
    "darkturquoise",
    "darkviolet",
    "deeppink",
    "deepskyblue",
    "dimgray",
    "dimgrey",
    "dodgerblue",
    "firebrick",
    "floralwhite",
    "forestgreen",
    "fuchsia",
    "gainsboro",
    "ghostwhite",
    "gold",
    "goldenrod",
    "gray",
    "green",
    "greenyellow",
    "grey",
    "honeydew",
    "hotpink",
    "indianred",
    "indigo",
    "ivory",
    "khaki",
    "lavender",
    "lavenderblush",
    "lawngreen",
    "lemonchiffon",
    "lightblue",
    "lightcoral",
    "lightcyan",
    "lightgoldenrodyellow",
    "lightgray",
    "lightgreen",
    "lightgrey",
    "lightpink",
    "lightsalmon",
    "lightseagreen",
    "lightskyblue",
    "lightslategray",
    "lightslategrey",
    "lightsteelblue",
    "lightyellow",
    "lime",
    "limegreen",
    "linen",
    "magenta",
    "maroon",
    "mediumaquamarine",
    "mediumblue",
    "mediumorchid",
    "mediumpurple",
    "mediumseagreen",
    "mediumslateblue",
    "mediumspringgreen",
    "mediumturquoise",
    "mediumvioletred",
    "midnightblue",
    "mintcream",
    "mistyrose",
    "moccasin",
    "navajowhite",
    "navy",
    "oldlace",
    "olive",
    "olivedrab",
    "orange",
    "orangered",
    "orchid",
    "palegoldenrod",
    "palegreen",
    "paleturquoise",
    "palevioletred",
    "papayawhip",
    "peachpuff",
    "peru",
    "pink",
    "plum",
    "powderblue",
    "purple",
    "rebeccapurple",
    "red",
    "rosybrown",
    "royalblue",
    "saddlebrown",
    "salmon",
    "sandybrown",
    "seagreen",
    "seashell",
    "sienna",
    "silver",
    "skyblue",
    "slateblue",
    "slategray",
    "slategrey",
    "snow",
    "springgreen",
    "steelblue",
    "tan",
    "teal",
    "thistle",
    "tomato",
    "turquoise",
    "violet",
    "wheat",
    "white",
    "whitesmoke",
    "yellow",
    "yellowgreen"
]);
const CSS_OUTLINE_NONE_REGEX = /^(?:none|0(?:[a-z%]+)?)$/i;
const CSS_PROPERTY_AT_RULE_REGEX = /^@property\s+([^\s{]+)/i;
const CSS_SCOPED_KEYFRAME_REGEX = /^vaultdav-[a-z0-9-]+$/i;
const CSS_SCOPED_SELECTOR_REGEX = /^\.vaultdav-[a-z0-9-]+/;
const CSS_UNIVERSAL_SELECTOR_REGEX = /(?:^|[\s>+~,(])\*(?!\s*=)/;
const CSS_WORD_BREAK_DEPRECATED_REGEX = /\bbreak-word\b/i;
const CSS_WORD_TOKEN_REGEX = /[a-zA-Z-]+/g;
const CSS_Z_INDEX_INT_REGEX = /^-?\d+$/;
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
const MAX_CSS_NUMERIC_Z_INDEX = 9;
const MAX_CSS_SELECTOR_DEPTH = 3;
const PROPOSAL_DATE_REGEX = /^-\s+\*\*Date:\*\*\s*(\d{4}-\d{2}-\d{2})\s*$/;
const PROPOSAL_FILENAME_REGEX = /^(\d{3})-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/;
const PROPOSAL_REQUIRED_SECTIONS = [
    "## 1. Objective",
    "## 2. Technical Design",
    "## 3. Verification Plan",
    "## 4. Implementation Steps"
];
const PROPOSAL_SCOPE_REGEX = /^-\s+\*\*Scope:\*\*\s*\S+/;
const PROPOSAL_STATUS_REGEX =
    /^[-*]\s+\*\*Status:\*\*\s*(Draft|Approved|Implemented|Rejected)\s*$/;
const PROPOSAL_STATUS_VALUES = new Set([
    "Approved",
    "Draft",
    "Implemented",
    "Rejected"
]);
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
        pattern:
            /\.style(?:\.[a-zA-Z_$][a-zA-Z0-9_$]*\s*=|\.(?:setProperty|cssText)\b)|\.setAttr(?:ibute)?\(\s*["']style["']|\.setCssStyles\s*\(/,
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

function checkCssAtRuleHeader(relativePath, lineNumber, header, errors) {
    if (CSS_AT_WRAPPER_REGEX.test(header)) {
        return "at-wrapper";
    }
    const keyframeMatch = CSS_KEYFRAMES_REGEX.exec(header);
    if (keyframeMatch !== null) {
        const keyframeName = keyframeMatch[1] ?? "";
        if (!CSS_SCOPED_KEYFRAME_REGEX.test(keyframeName)) {
            errors.push(
                `${relativePath}:${lineNumber}: unscoped @keyframes name '${keyframeName}' (must start with vaultdav-)`
            );
        }
        return "at-keyframes";
    }
    const propertyMatch = CSS_PROPERTY_AT_RULE_REGEX.exec(header);
    if (propertyMatch !== null) {
        const propName = propertyMatch[1] ?? "";
        if (!CSS_CUSTOM_PROP_VALID_REGEX.test(propName)) {
            errors.push(
                `${relativePath}:${lineNumber}: unscoped @property name '${propName}' (must start with --vaultdav-)`
            );
        }
    }
    return "at-other";
}

function checkCssDeclaration(relativePath, lineNumber, rawDecl, errors) {
    const colonIndex = rawDecl.indexOf(":");
    if (colonIndex === -1) {
        return;
    }
    const prop = rawDecl.slice(0, colonIndex).trim().toLowerCase();
    const value = rawDecl.slice(colonIndex + 1).trim();
    if (prop === "" || value === "") {
        return;
    }
    if (prop.startsWith("--") && !CSS_CUSTOM_PROP_VALID_REGEX.test(prop)) {
        errors.push(
            `${relativePath}:${lineNumber}: unscoped CSS custom property '${prop}' (must start with --vaultdav-)`
        );
    }
    if (
        (prop === "outline" || prop === "outline-style") &&
        CSS_OUTLINE_NONE_REGEX.test(value)
    ) {
        errors.push(
            `${relativePath}:${lineNumber}: forbidden focus outline suppression ('${prop}: ${value}')`
        );
    }
    if (
        prop === "word-break" &&
        CSS_WORD_BREAK_DEPRECATED_REGEX.test(value)
    ) {
        errors.push(
            `${relativePath}:${lineNumber}: deprecated word-break: break-word (use overflow-wrap: break-word or word-break: break-all)`
        );
    }
    if (prop === "z-index" && CSS_Z_INDEX_INT_REGEX.test(value)) {
        const numericZ = Number.parseInt(value, 10);
        if (numericZ > MAX_CSS_NUMERIC_Z_INDEX) {
            errors.push(
                `${relativePath}:${lineNumber}: hardcoded high z-index '${value}' (use Obsidian --layer-* CSS variables)`
            );
        }
    }
    if (CSS_COLOR_PROPERTY_REGEX.test(prop)) {
        const cleanedValue = value.replace(CSS_CUSTOM_PROP_REF_REGEX, "");
        CSS_WORD_TOKEN_REGEX.lastIndex = 0;
        let tokenMatch = CSS_WORD_TOKEN_REGEX.exec(cleanedValue);
        while (tokenMatch !== null) {
            const token = (tokenMatch[0] ?? "").toLowerCase();
            if (CSS_NAMED_COLORS.has(token)) {
                errors.push(
                    `${relativePath}:${lineNumber}: hardcoded CSS named color '${token}' (use Obsidian CSS variables)`
                );
            }
            tokenMatch = CSS_WORD_TOKEN_REGEX.exec(cleanedValue);
        }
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
    const declarations = line.split(";");
    for (const rawDecl of declarations) {
        const trimmed = rawDecl.trim();
        if (trimmed !== "") {
            checkCssDeclaration(relativePath, lineNumber, trimmed, errors);
        }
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
                blockStack.push(
                    checkCssAtRuleHeader(
                        relativePath,
                        bufferStartLine,
                        header,
                        errors
                    )
                );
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
            if (
                closedContext === "rule" ||
                closedContext === "nested" ||
                closedContext === "at-other"
            ) {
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

function checkProposalBoard(boardFilePath, existingFiles, proposals, errors) {
    const text = fs.readFileSync(boardFilePath, "utf8");
    const lines = text.split("\n");
    const foundSections = new Set();
    const state = {
        existingFiles,
        proposals,
        seenIds: new Set(),
        seenTargets: new Set()
    };
    let currentSection = "";

    for (let i = 0; i < lines.length; i += 1) {
        const trimmed = lines[i].trim();
        if (trimmed.startsWith("## ") || trimmed.startsWith("### ")) {
            if (BOARD_SECTION_STATUSES.has(trimmed)) {
                currentSection = trimmed;
                foundSections.add(trimmed);
            } else {
                currentSection = "";
            }
            continue;
        }
        if (currentSection === "" || !trimmed.startsWith("|")) {
            continue;
        }
        if (BOARD_TABLE_SEPARATOR_REGEX.test(trimmed)) {
            continue;
        }
        const cells = parseBoardRowCells(trimmed);
        if (cells === null) {
            errors.push(`${BOARD_RELATIVE_PATH}:${i + 1}: malformed proposal board table row`);
            continue;
        }
        if (cells[0] === "ID" && cells[4] === "Specification") {
            continue;
        }
        checkProposalBoardRow(i + 1, currentSection, cells, state, errors);
    }

    for (const section of BOARD_REQUIRED_SECTIONS) {
        if (!foundSections.has(section)) {
            errors.push(`${BOARD_RELATIVE_PATH}: missing required section '${section}'`);
        }
    }

    for (const fileName of existingFiles) {
        if (!state.seenTargets.has(fileName)) {
            errors.push(
                `.agents/proposals/${fileName}: missing from ${BOARD_RELATIVE_PATH}`
            );
        }
    }
}

function checkProposalBoardRow(lineNumber, sectionHeading, cells, state, errors) {
    const id = stripWrappingBackticks(cells[0]);
    const title = cells[1];
    const date = stripWrappingBackticks(cells[2]);
    const status = stripWrappingBackticks(cells[3]);
    const specCell = cells[4];

    if (!BOARD_ID_REGEX.test(id)) {
        errors.push(`${BOARD_RELATIVE_PATH}:${lineNumber}: invalid proposal ID '${id}'`);
    }
    if (title === "") {
        errors.push(`${BOARD_RELATIVE_PATH}:${lineNumber}: missing proposal title`);
    }
    if (!BOARD_DATE_REGEX.test(date)) {
        errors.push(
            `${BOARD_RELATIVE_PATH}:${lineNumber}: invalid proposal date '${date}' (expected YYYY-MM-DD)`
        );
    }
    const allowedStatuses = BOARD_SECTION_STATUSES.get(sectionHeading);
    if (!PROPOSAL_STATUS_VALUES.has(status)) {
        errors.push(
            `${BOARD_RELATIVE_PATH}:${lineNumber}: invalid proposal status '${status}'`
        );
    } else if (allowedStatuses !== undefined && !allowedStatuses.has(status)) {
        errors.push(
            `${BOARD_RELATIVE_PATH}:${lineNumber}: status '${status}' does not belong under '${sectionHeading}'`
        );
    }

    const linkMatch = BOARD_LINK_REGEX.exec(specCell);
    if (linkMatch === null) {
        errors.push(
            `${BOARD_RELATIVE_PATH}:${lineNumber}: invalid specification link '${specCell}'`
        );
        return;
    }

    const target = linkMatch[2];
    const targetMatch = PROPOSAL_FILENAME_REGEX.exec(target);
    if (targetMatch === null) {
        errors.push(
            `${BOARD_RELATIVE_PATH}:${lineNumber}: invalid proposal link target '${target}'`
        );
        return;
    }
    if (BOARD_ID_REGEX.test(id) && targetMatch[1] !== id) {
        errors.push(
            `${BOARD_RELATIVE_PATH}:${lineNumber}: proposal ID '${id}' does not match target file ID '${targetMatch[1]}'`
        );
    }
    if (state.seenTargets.has(target) || (BOARD_ID_REGEX.test(id) && state.seenIds.has(id))) {
        errors.push(
            `${BOARD_RELATIVE_PATH}:${lineNumber}: duplicate proposal entry '${target}' (ID '${id}')`
        );
        return;
    }
    state.seenTargets.add(target);
    if (BOARD_ID_REGEX.test(id)) {
        state.seenIds.add(id);
    }

    if (!state.existingFiles.has(target)) {
        errors.push(
            `${BOARD_RELATIVE_PATH}:${lineNumber}: target '${target}' does not exist in .agents/proposals/`
        );
        return;
    }

    const proposal = state.proposals.get(target);
    if (proposal === undefined) {
        return;
    }
    if (PROPOSAL_STATUS_VALUES.has(status) && proposal.status !== status) {
        errors.push(
            `${BOARD_RELATIVE_PATH}:${lineNumber}: status mismatch for '${target}' (board: '${status}', proposal: '${proposal.status}')`
        );
    }
    if (BOARD_DATE_REGEX.test(date) && proposal.date !== "" && proposal.date !== date) {
        errors.push(
            `${BOARD_RELATIVE_PATH}:${lineNumber}: date mismatch for '${target}' (board: '${date}', proposal: '${proposal.date}')`
        );
    }
}

function checkProposalFile(relativePath, filePath, errors) {
    const relativeName = relativePath.slice(".agents/proposals/".length);
    const fileMatch = PROPOSAL_FILENAME_REGEX.exec(relativeName);
    if (fileMatch === null) {
        errors.push(
            `${relativePath}: invalid proposal filename (expected NNN-short-kebab-title.md)`
        );
        return null;
    }
    const fileName = relativeName;
    const text = fs.readFileSync(filePath, "utf8");
    const lines = text.split("\n");
    const headerLines = lines.slice(0, 12);
    let status = "";
    let date = "";
    let hasScope = false;

    for (const line of headerLines) {
        const statusMatch = PROPOSAL_STATUS_REGEX.exec(line);
        if (statusMatch !== null && status === "") {
            status = statusMatch[1];
        }
        const dateMatch = PROPOSAL_DATE_REGEX.exec(line);
        if (dateMatch !== null && date === "") {
            date = dateMatch[1];
        }
        if (PROPOSAL_SCOPE_REGEX.test(line)) {
            hasScope = true;
        }
    }

    if (status === "") {
        errors.push(
            `${relativePath}: missing valid Status header (Draft | Approved | Implemented | Rejected)`
        );
        return { date, fileName, id: fileMatch[1], status };
    }
    if (status !== "Draft") {
        return { date, fileName, id: fileMatch[1], status };
    }
    if (date === "") {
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
    return { date, fileName, id: fileMatch[1], status };
}

function checkProposalHygiene(rootDir, files, errors) {
    const proposalsPrefix = ".agents/proposals/";
    const existingFiles = new Set();
    const proposals = new Map();
    let boardFilePath = null;

    for (const filePath of files) {
        const relativePath = toPosixPath(path.relative(rootDir, filePath));
        if (!relativePath.startsWith(proposalsPrefix)) {
            continue;
        }
        if (path.extname(filePath) !== ".md") {
            continue;
        }
        if (relativePath === BOARD_RELATIVE_PATH) {
            boardFilePath = filePath;
            continue;
        }
        const parsed = checkProposalFile(relativePath, filePath, errors);
        if (parsed === null) {
            continue;
        }
        existingFiles.add(parsed.fileName);
        if (parsed.status !== "") {
            proposals.set(parsed.fileName, parsed);
        }
    }

    if (boardFilePath === null) {
        if (existingFiles.size > 0) {
            errors.push(`${BOARD_RELATIVE_PATH}: missing proposal board file`);
        }
        return;
    }
    checkProposalBoard(boardFilePath, existingFiles, proposals, errors);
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

function countCssSelectorDepth(selector) {
    let parenDepth = 0;
    let bracketDepth = 0;
    let inSingleQuote = false;
    let inDoubleQuote = false;
    let escaped = false;
    let inSegment = false;
    let segments = 0;

    for (let i = 0; i < selector.length; i += 1) {
        const ch = selector[i];
        if (escaped) {
            escaped = false;
            continue;
        }
        if ((inSingleQuote || inDoubleQuote) && ch === "\\") {
            escaped = true;
            continue;
        }
        if (!inDoubleQuote && ch === "'") {
            inSingleQuote = !inSingleQuote;
            continue;
        }
        if (!inSingleQuote && ch === '"') {
            inDoubleQuote = !inDoubleQuote;
            continue;
        }
        if (inSingleQuote || inDoubleQuote) {
            continue;
        }
        if (ch === "(") {
            parenDepth += 1;
            continue;
        }
        if (ch === ")" && parenDepth > 0) {
            parenDepth -= 1;
            continue;
        }
        if (ch === "[") {
            bracketDepth += 1;
            continue;
        }
        if (ch === "]" && bracketDepth > 0) {
            bracketDepth -= 1;
            continue;
        }
        if (parenDepth === 0 && bracketDepth === 0) {
            const isCombinator =
                ch === " " ||
                ch === "\t" ||
                ch === "\n" ||
                ch === ">" ||
                ch === "+" ||
                ch === "~";
            if (isCombinator) {
                inSegment = false;
            } else if (!inSegment) {
                inSegment = true;
                segments += 1;
            }
        }
    }
    return segments;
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

function parseBoardRowCells(trimmedLine) {
    if (!trimmedLine.startsWith("|") || !trimmedLine.endsWith("|")) {
        return null;
    }
    const inner = trimmedLine.slice(1, -1);
    const cells = inner.split("|").map((cell) => cell.trim());
    if (cells.length !== 5) {
        return null;
    }
    return cells;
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

function splitTopLevelCssSelectors(rawHeader) {
    const selectors = [];
    let current = "";
    let parenDepth = 0;
    let bracketDepth = 0;
    let inSingleQuote = false;
    let inDoubleQuote = false;
    let escaped = false;

    for (let i = 0; i < rawHeader.length; i += 1) {
        const ch = rawHeader[i];
        if (escaped) {
            current += ch;
            escaped = false;
            continue;
        }
        if ((inSingleQuote || inDoubleQuote) && ch === "\\") {
            current += ch;
            escaped = true;
            continue;
        }
        if (!inDoubleQuote && ch === "'") {
            inSingleQuote = !inSingleQuote;
            current += ch;
            continue;
        }
        if (!inSingleQuote && ch === '"') {
            inDoubleQuote = !inDoubleQuote;
            current += ch;
            continue;
        }
        if (!inSingleQuote && !inDoubleQuote) {
            if (ch === "(") {
                parenDepth += 1;
            } else if (ch === ")" && parenDepth > 0) {
                parenDepth -= 1;
            } else if (ch === "[") {
                bracketDepth += 1;
            } else if (ch === "]" && bracketDepth > 0) {
                bracketDepth -= 1;
            } else if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
                selectors.push(current);
                current = "";
                continue;
            }
        }
        current += ch;
    }
    if (current !== "") {
        selectors.push(current);
    }
    return selectors;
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

function stripWrappingBackticks(value) {
    if (value.length >= 2 && value.startsWith("`") && value.endsWith("`")) {
        return value.slice(1, -1).trim();
    }
    return value;
}

function toPosixPath(filePath) {
    return filePath.split(path.sep).join("/");
}

function validateCssSelectors(relativePath, lineNumber, rawHeader, errors) {
    const selectors = splitTopLevelCssSelectors(rawHeader);
    for (const rawSelector of selectors) {
        const selector = rawSelector.trim();
        if (selector === "") {
            continue;
        }
        if (!CSS_SCOPED_SELECTOR_REGEX.test(selector)) {
            errors.push(
                `${relativePath}:${lineNumber}: unscoped CSS selector '${selector}' (must start with .vaultdav-)`
            );
        }
        if (CSS_UNIVERSAL_SELECTOR_REGEX.test(selector)) {
            errors.push(
                `${relativePath}:${lineNumber}: forbidden universal '*' selector in '${selector}'`
            );
        }
        if (CSS_ID_SELECTOR_REGEX.test(selector)) {
            errors.push(
                `${relativePath}:${lineNumber}: forbidden ID selector in '${selector}'`
            );
        }
        if (CSS_ATTR_CLASS_SUBSTRING_REGEX.test(selector)) {
            errors.push(
                `${relativePath}:${lineNumber}: forbidden attribute-substring [class*=] selector in '${selector}'`
            );
        }
        const depth = countCssSelectorDepth(selector);
        if (depth > MAX_CSS_SELECTOR_DEPTH) {
            errors.push(
                `${relativePath}:${lineNumber}: excessive CSS selector depth (${depth} > ${MAX_CSS_SELECTOR_DEPTH}) in '${selector}'`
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
