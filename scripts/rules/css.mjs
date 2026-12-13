/**
 * CSS scoping, theme-token, RTL, accessibility, and selector-hygiene checks for styles.css.
 */

import fs from "node:fs";
import path from "node:path";
import {
    stripCssCommentsPreservingNewlines,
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
    /^(?:color|background(?:-(?:color|image))?|border(?:-(?:top|right|bottom|left|inline|block|inline-start|inline-end|block-start|block-end))?(?:-color)?|outline(?:-color)?|fill|stroke|caret-color|accent-color|text-decoration-color|box-shadow|text-shadow|scrollbar-color|column-rule(?:-color)?|text-emphasis(?:-color)?)$/i;
const CSS_CUSTOM_PROP_REF_REGEX = /--[a-zA-Z0-9_-]+/g;
const CSS_CUSTOM_PROP_VALID_REGEX = /^--vaultdav-[a-z0-9-]+$/i;
const CSS_EXTERNAL_URL_REGEX = /\burl\(\s*["']?(?:https?:|\/\/)/i;
const CSS_HAS_PSEUDO_CLASS_REGEX = /:has\s*\(/i;
const CSS_ID_SELECTOR_REGEX = /#[a-zA-Z_-]/;
const CSS_IMPORTANT_REGEX = /!\s*important\b/i;
const CSS_IMPORT_RULE_REGEX = /^@import\b/i;
const CSS_INERT_MOTION_VALUE_REGEX = /^(?:none|0(?:m?s)?)$/i;
const CSS_KEYFRAMES_REGEX = /^@(?:-[a-z]+-)?keyframes\s+["']?([^\s{"']+)["']?/i;
const CSS_MOTION_PROPERTY_REGEX = /^(?:animation(?:-name)?|transition(?:-property)?)$/i;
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
const CSS_PHYSICAL_PROP_REGEX =
    /^(?:(?:margin|padding)-(?:left|right)|border-(?:left|right)(?:-[a-z]+)?)$/i;
const CSS_PHYSICAL_TEXT_ALIGN_REGEX = /^(?:left|right)\b/i;
const CSS_PROPERTY_AT_RULE_REGEX = /^@property\s+([^\s{]+)/i;
const CSS_REDUCED_MOTION_MEDIA_REGEX =
    /^@media\b[\s\S]*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/i;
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
    const text = stripCssCommentsPreservingNewlines(
        fs.readFileSync(cssPath, "utf8")
    );
    const blockStack = [];
    const fileState = {
        firstMotionLine: 0,
        firstMotionProp: "",
        hasReducedMotionMedia: false
    };
    const quoteState = createCssScanState();
    let buffer = "";
    let bufferStartLine = 1;
    let lineNumber = 1;

    for (let i = 0; i < text.length; i += 1) {
        const ch = text[i];
        const inQuotes = advanceCssQuoteState(quoteState, ch);
        if (ch === "\n") {
            lineNumber += 1;
        }
        if (!inQuotes && ch === "{") {
            checkCssRuleBlockOpen(
                relativePath,
                blockStack,
                bufferStartLine,
                buffer,
                fileState,
                errors
            );
            buffer = "";
            bufferStartLine = lineNumber;
            continue;
        }
        if (!inQuotes && ch === "}") {
            const closedFrame = blockStack.pop();
            if (closedFrame !== undefined) {
                checkCssRuleBlockClose(
                    relativePath,
                    closedFrame,
                    bufferStartLine,
                    buffer,
                    fileState,
                    errors
                );
            }
            buffer = "";
            bufferStartLine = lineNumber;
            continue;
        }
        if (!inQuotes && ch === ";" && blockStack.length === 0) {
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

    if (fileState.firstMotionLine > 0 && !fileState.hasReducedMotionMedia) {
        errors.push(
            `${relativePath}:${fileState.firstMotionLine}: '${fileState.firstMotionProp}' requires a @media (prefers-reduced-motion: reduce) rule`
        );
    }
}

function advanceCssQuoteState(state, ch) {
    if (state.escaped) {
        state.escaped = false;
        return true;
    }
    if ((state.inSingleQuote || state.inDoubleQuote) && ch === "\\") {
        state.escaped = true;
        return true;
    }
    if ((state.inSingleQuote || state.inDoubleQuote) && ch === "\n") {
        state.inSingleQuote = false;
        state.inDoubleQuote = false;
        return true;
    }
    if (!state.inDoubleQuote && ch === "'") {
        state.inSingleQuote = !state.inSingleQuote;
        return true;
    }
    if (!state.inSingleQuote && ch === '"') {
        state.inDoubleQuote = !state.inDoubleQuote;
        return true;
    }
    return state.inSingleQuote || state.inDoubleQuote;
}

function advanceCssScanState(state, ch) {
    if (advanceCssQuoteState(state, ch)) {
        return false;
    }
    if (ch === "(") {
        state.parenDepth += 1;
        return false;
    }
    if (ch === ")" && state.parenDepth > 0) {
        state.parenDepth -= 1;
        return false;
    }
    if (ch === "[") {
        state.bracketDepth += 1;
        return false;
    }
    if (ch === "]" && state.bracketDepth > 0) {
        state.bracketDepth -= 1;
        return false;
    }
    return state.parenDepth === 0 && state.bracketDepth === 0;
}

function checkCssAtRuleHeader(relativePath, lineNumber, header, fileState, errors) {
    if (CSS_REDUCED_MOTION_MEDIA_REGEX.test(header)) {
        fileState.hasReducedMotionMedia = true;
    }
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

function checkCssDeclaration(
    relativePath,
    lineNumber,
    rawDecl,
    ruleFrame,
    fileState,
    errors
) {
    if (CSS_IMPORTANT_REGEX.test(rawDecl)) {
        errors.push(`${relativePath}:${lineNumber}: forbidden !important override`);
    }
    if (CSS_COLOR_HEX_REGEX.test(rawDecl) || CSS_COLOR_FUNC_REGEX.test(rawDecl)) {
        errors.push(
            `${relativePath}:${lineNumber}: hardcoded color literal (use Obsidian CSS variables)`
        );
    }
    if (CSS_EXTERNAL_URL_REGEX.test(rawDecl)) {
        errors.push(
            `${relativePath}:${lineNumber}: forbidden external CSS url() resource`
        );
    }
    const colonIndex = rawDecl.indexOf(":");
    if (colonIndex === -1) {
        return;
    }
    const prop = rawDecl.slice(0, colonIndex).trim().toLowerCase();
    const value = rawDecl.slice(colonIndex + 1).trim();
    if (prop === "" || value === "") {
        return;
    }
    const normalizedValue = value.replace(CSS_IMPORTANT_REGEX, "").trim();

    if (prop.startsWith("--") && !CSS_CUSTOM_PROP_VALID_REGEX.test(prop)) {
        errors.push(
            `${relativePath}:${lineNumber}: unscoped CSS custom property '${prop}' (must start with --vaultdav-)`
        );
    }
    if (CSS_PHYSICAL_PROP_REGEX.test(prop)) {
        errors.push(
            `${relativePath}:${lineNumber}: physical RTL-unsafe CSS property '${prop}' (use logical inline-start/inline-end)`
        );
    }
    if (
        prop === "text-align" &&
        CSS_PHYSICAL_TEXT_ALIGN_REGEX.test(normalizedValue)
    ) {
        errors.push(
            `${relativePath}:${lineNumber}: physical RTL-unsafe declaration 'text-align: ${normalizedValue.toLowerCase()}' (use start/end)`
        );
    }
    if (prop === "user-select") {
        ruleFrame.hasUserSelect = true;
        if (ruleFrame.userSelectLine === 0) {
            ruleFrame.userSelectLine = lineNumber;
        }
    } else if (prop === "-webkit-user-select") {
        ruleFrame.hasWebkitUserSelect = true;
    }
    if (
        CSS_MOTION_PROPERTY_REGEX.test(prop) &&
        !CSS_INERT_MOTION_VALUE_REGEX.test(normalizedValue) &&
        fileState.firstMotionLine === 0
    ) {
        fileState.firstMotionLine = lineNumber;
        fileState.firstMotionProp = prop;
    }
    if (
        (prop === "outline" || prop === "outline-style") &&
        CSS_OUTLINE_NONE_REGEX.test(normalizedValue)
    ) {
        errors.push(
            `${relativePath}:${lineNumber}: forbidden focus outline suppression ('${prop}: ${normalizedValue}')`
        );
    }
    if (
        prop === "word-break" &&
        CSS_WORD_BREAK_DEPRECATED_REGEX.test(normalizedValue)
    ) {
        errors.push(
            `${relativePath}:${lineNumber}: deprecated word-break: break-word (use overflow-wrap: break-word or word-break: break-all)`
        );
    }
    if (prop === "z-index" && CSS_Z_INDEX_INT_REGEX.test(normalizedValue)) {
        const numericZ = Number.parseInt(normalizedValue, 10);
        if (numericZ > MAX_CSS_NUMERIC_Z_INDEX) {
            errors.push(
                `${relativePath}:${lineNumber}: hardcoded high z-index '${normalizedValue}' (use Obsidian --layer-* CSS variables)`
            );
        }
    }
    if (CSS_COLOR_PROPERTY_REGEX.test(prop)) {
        const cleanedValue = normalizedValue.replace(CSS_CUSTOM_PROP_REF_REGEX, "");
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

function checkCssRuleBlockClose(
    relativePath,
    closedFrame,
    bufferStartLine,
    buffer,
    fileState,
    errors
) {
    const hasDeclarations =
        closedFrame.kind === "rule" ||
        closedFrame.kind === "nested" ||
        closedFrame.kind === "at-other" ||
        closedFrame.kind === "keyframe-step" ||
        (closedFrame.kind === "at-wrapper" && closedFrame.insideRule);
    if (hasDeclarations && buffer.trim() !== "") {
        checkCssRuleBody(
            relativePath,
            bufferStartLine,
            buffer,
            closedFrame,
            fileState,
            errors
        );
    }
    if (closedFrame.hasUserSelect && !closedFrame.hasWebkitUserSelect) {
        errors.push(
            `${relativePath}:${closedFrame.userSelectLine}: user-select requires -webkit-user-select in the same rule block`
        );
    }
}

function checkCssRuleBlockOpen(
    relativePath,
    blockStack,
    bufferStartLine,
    buffer,
    fileState,
    errors
) {
    const currentFrame =
        blockStack.length > 0 ? blockStack[blockStack.length - 1] : null;
    if (
        currentFrame === null ||
        (currentFrame.kind === "at-wrapper" && !currentFrame.insideRule)
    ) {
        const header = buffer.trim();
        if (header.startsWith("@")) {
            const atKind = checkCssAtRuleHeader(
                relativePath,
                bufferStartLine,
                header,
                fileState,
                errors
            );
            blockStack.push(createCssBlockFrame(atKind, false));
            return;
        }
        validateCssSelectors(relativePath, bufferStartLine, header, errors, false);
        blockStack.push(createCssBlockFrame("rule", true));
        return;
    }
    if (currentFrame.kind === "at-keyframes") {
        blockStack.push(createCssBlockFrame("keyframe-step", false));
        return;
    }
    if (
        currentFrame.kind === "rule" ||
        currentFrame.kind === "nested" ||
        (currentFrame.kind === "at-wrapper" && currentFrame.insideRule)
    ) {
        const parts = splitTopLevelCss(buffer, ";", bufferStartLine, true);
        for (let i = 0; i < parts.length - 1; i += 1) {
            const declText = parts[i].text.trim();
            if (declText !== "") {
                checkCssDeclaration(
                    relativePath,
                    parts[i].lineNumber,
                    declText,
                    currentFrame,
                    fileState,
                    errors
                );
            }
        }
        const headerPart = parts[parts.length - 1];
        const header = headerPart.text.trim();
        if (header.startsWith("@")) {
            const atKind = checkCssAtRuleHeader(
                relativePath,
                headerPart.lineNumber,
                header,
                fileState,
                errors
            );
            blockStack.push(createCssBlockFrame(atKind, true));
            return;
        }
        validateCssSelectors(
            relativePath,
            headerPart.lineNumber,
            header,
            errors,
            true
        );
        blockStack.push(createCssBlockFrame("nested", true));
        return;
    }
    blockStack.push(createCssBlockFrame("nested", false));
}

function checkCssRuleBody(
    relativePath,
    startLine,
    body,
    ruleFrame,
    fileState,
    errors
) {
    const declarations = splitTopLevelCss(body, ";", startLine, false);
    for (const decl of declarations) {
        const trimmed = decl.text.trim();
        if (trimmed !== "") {
            checkCssDeclaration(
                relativePath,
                decl.lineNumber,
                trimmed,
                ruleFrame,
                fileState,
                errors
            );
        }
    }
}

function countCssSelectorDepth(selector) {
    const state = createCssScanState();
    let inSegment = false;
    let segments = 0;

    for (let i = 0; i < selector.length; i += 1) {
        const ch = selector[i];
        if (!advanceCssScanState(state, ch)) {
            continue;
        }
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
    return segments;
}

function createCssBlockFrame(kind, insideRule) {
    return {
        hasUserSelect: false,
        hasWebkitUserSelect: false,
        insideRule,
        kind,
        userSelectLine: 0
    };
}

function createCssScanState() {
    return {
        bracketDepth: 0,
        escaped: false,
        inDoubleQuote: false,
        inSingleQuote: false,
        parenDepth: 0
    };
}

function splitTopLevelCss(text, delimiter, startLine, keepEmptyTrailing) {
    const state = createCssScanState();
    const parts = [];
    let current = "";
    let currentLine = startLine;
    let lineNumber = startLine;

    for (let i = 0; i < text.length; i += 1) {
        const ch = text[i];
        const isTopLevel = advanceCssScanState(state, ch);
        if (isTopLevel && ch === delimiter) {
            parts.push({ lineNumber: currentLine, text: current });
            current = "";
            currentLine = lineNumber;
            continue;
        }
        if (current === "" && WHITESPACE_CHAR_REGEX.test(ch)) {
            if (ch === "\n") {
                lineNumber += 1;
            }
            currentLine = lineNumber;
            continue;
        }
        if (ch === "\n") {
            lineNumber += 1;
        }
        current += ch;
    }

    if (keepEmptyTrailing || current !== "") {
        parts.push({ lineNumber: currentLine, text: current });
    }
    return parts;
}

function validateCssSelectors(relativePath, lineNumber, rawHeader, errors, isNested) {
    const selectors = splitTopLevelCss(rawHeader, ",", lineNumber, false);
    for (const part of selectors) {
        const selector = part.text.trim();
        if (selector === "") {
            continue;
        }
        const selectorLine = part.lineNumber;
        const isScoped = isNested
            ? CSS_SCOPED_SELECTOR_REGEX.test(selector) || selector.startsWith("&")
            : CSS_SCOPED_SELECTOR_REGEX.test(selector);
        if (!isScoped) {
            const expectedPrefix = isNested ? ".vaultdav- or &" : ".vaultdav-";
            errors.push(
                `${relativePath}:${selectorLine}: unscoped CSS selector '${selector}' (must start with ${expectedPrefix})`
            );
        }
        if (CSS_UNIVERSAL_SELECTOR_REGEX.test(selector)) {
            errors.push(
                `${relativePath}:${selectorLine}: forbidden universal '*' selector in '${selector}'`
            );
        }
        if (CSS_ID_SELECTOR_REGEX.test(selector)) {
            errors.push(
                `${relativePath}:${selectorLine}: forbidden ID selector in '${selector}'`
            );
        }
        if (CSS_ATTR_CLASS_SUBSTRING_REGEX.test(selector)) {
            errors.push(
                `${relativePath}:${selectorLine}: forbidden attribute-substring [class*=] selector in '${selector}'`
            );
        }
        if (CSS_HAS_PSEUDO_CLASS_REGEX.test(selector)) {
            errors.push(
                `${relativePath}:${selectorLine}: forbidden :has() pseudo-class selector in '${selector}' (toggle explicit state classes instead)`
            );
        }
        const depth = countCssSelectorDepth(selector);
        if (depth > MAX_CSS_SELECTOR_DEPTH) {
            errors.push(
                `${relativePath}:${selectorLine}: excessive CSS selector depth (${depth} > ${MAX_CSS_SELECTOR_DEPTH}) in '${selector}'`
            );
        }
    }
}
