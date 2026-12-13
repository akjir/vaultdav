/**
 * CSS scoping, theme-token, accessibility, and selector-hygiene checks for styles.css.
 */

import fs from "node:fs";
import path from "node:path";
import {
    stripBlockCommentsPreservingNewlines,
    toPosixPath,
    WHITESPACE_CHAR_REGEX
} from "./utils.mjs";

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
const CSS_HAS_PSEUDO_CLASS_REGEX = /:has\s*\(/i;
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
const MAX_CSS_NUMERIC_Z_INDEX = 9;
const MAX_CSS_SELECTOR_DEPTH = 3;

export function checkCssRules(rootDir, errors) {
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
        if (buffer === "" && WHITESPACE_CHAR_REGEX.test(ch)) {
            bufferStartLine = lineNumber;
            continue;
        }
        buffer += ch;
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
        if (CSS_HAS_PSEUDO_CLASS_REGEX.test(selector)) {
            errors.push(
                `${relativePath}:${lineNumber}: forbidden :has() pseudo-class selector in '${selector}' (toggle explicit state classes instead)`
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
