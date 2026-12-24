/**
 * CSS scoping, theme-token, RTL, accessibility, focus-visible parity,
 * and selector-hygiene checks for styles.css.
 */

import fs from "node:fs";
import path from "node:path";
import {
    stripCssCommentsPreservingNewlines,
    toPosixPath,
    WHITESPACE_CHAR_REGEX
} from "./utils.mjs";

const CSS_AT_WRAPPER_REGEX =
    /^@(?:container|media|supports|layer|scope|starting-style)\b/i;
const CSS_BOX_SHADOW_NONE_REGEX = /^none$/i;
const CSS_COLOR_FUNC_REGEX =
    /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\s*\(/i;
const CSS_COLOR_HEX_REGEX = /#[0-9a-fA-F]{3,8}\b/;
const CSS_COLOR_PROPERTY_REGEX =
    /^(?:--vaultdav-[a-z0-9-]+|color|background(?:-(?:color|image))?|border(?:-(?:top|right|bottom|left|inline|block|inline-start|inline-end|block-start|block-end))?(?:-color)?|outline(?:-color)?|fill|stroke|caret-color|accent-color|text-decoration(?:-color)?|box-shadow|text-shadow|scrollbar-color|column-rule(?:-color)?|text-emphasis(?:-color)?|(?:backdrop-)?filter|stop-color|flood-color|lighting-color)$/i;
const CSS_COMBINATOR_CHARS = new Set([" ", "\t", "\n", ">", "+", "~"]);
const CSS_CUSTOM_PROP_REF_REGEX = /--[a-zA-Z0-9_-]+/g;
const CSS_CUSTOM_PROP_VALID_REGEX = /^--vaultdav-[a-z0-9-]+$/i;
const CSS_EXTERNAL_URL_REGEX = /\burl\(\s*["']?(?:https?:|\/\/)/i;
const CSS_FOCUS_VISIBLE_PSEUDO_REGEX = /:focus-visible(?=$|[^a-zA-Z0-9_-])/i;
const CSS_FORBIDDEN_SELECTOR_RULES = [
    {
        format: (sel) => `forbidden universal '*' selector in '${sel}'`,
        pattern: /(?:^|[\s>+~,(])\*(?!\s*=)/,
        raw: false
    },
    {
        format: (sel) => `forbidden ID selector in '${sel}'`,
        pattern: /#[a-zA-Z_-]/,
        raw: false
    },
    {
        format: (sel) => `forbidden attribute-substring [class*=] selector in '${sel}'`,
        pattern: /\[\s*class\s*\*\s*=/i,
        raw: true
    },
    {
        format: (sel) =>
            `forbidden :has() pseudo-class selector in '${sel}' (toggle explicit state classes instead)`,
        pattern: /:has\s*\(/i,
        raw: false
    }
];
const CSS_IMPORT_RULE_REGEX = /^@import\b/i;
const CSS_IMPORTANT_REGEX = /!\s*important\b/i;
const CSS_INERT_MOTION_VALUE_REGEX = /^(?:none|0(?:\.0+)?(?:m?s)?)$/i;
const CSS_KEYFRAMES_REGEX = /^@(?:-[a-z]+-)?keyframes\s+["']?([^\s{"']+)["']?/i;
const CSS_MEDIA_NOT_KEYWORD_REGEX = /(?:^|[\s(])not(?:$|[\s(])/i;
const CSS_MEDIA_RULE_PREFIX_REGEX = /^@media(?=\s|\()/i;
const CSS_MOTION_PROPERTY_REGEX =
    /^(?:animation(?:-(?:name|duration))?|transition(?:-(?:property|duration))?)$/i;
const CSS_NAMED_COLORS = new Set(
    [
        "aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue",
        "blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson",
        "cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen",
        "darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet",
        "deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro",
        "ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred",
        "indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan",
        "lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey",
        "lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid",
        "mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin",
        "navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen",
        "paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple",
        "red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver",
        "skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle",
        "tomato turquoise violet wheat white whitesmoke yellow yellowgreen"
    ]
        .join(" ")
        .split(" ")
);
const CSS_OUTLINE_NONE_WORD_REGEX = /^(?:none|initial|unset)$/i;
const CSS_OUTLINE_ZERO_REGEX = /^0(?:\.0+)?(?:[a-z%]+)?$/i;
const CSS_PHYSICAL_PROP_REGEX =
    /^(?:(?:margin|padding)-(?:left|right)|border-(?:left|right)(?:-[a-z]+)?)$/i;
const CSS_PHYSICAL_TEXT_ALIGN_REGEX = /^(?:left|right)\b/i;
const CSS_PROPERTY_AT_RULE_REGEX = /^@property\s+([^\s{]+)/i;
const CSS_REDUCED_MOTION_FEATURE_REGEX =
    /\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/i;
const CSS_SCOPED_KEYFRAME_REGEX = /^vaultdav-[a-z0-9-]+$/i;
const CSS_SCOPED_SELECTOR_REGEX = /^\.vaultdav-[a-z0-9-]+(?=$|[^a-zA-Z0-9_-])/;
const CSS_SELECTOR_CLASS_REGEX =
    /\.(vaultdav-[a-z0-9-]+)(?=$|[^a-zA-Z0-9_-])/g;
const CSS_TRANSITION_ALL_REGEX = /\ball\b/i;
const CSS_TRANSPARENT_WORD_REGEX = /^transparent$/i;
const CSS_WORD_BREAK_DEPRECATED_REGEX = /\bbreak-word\b/i;
const CSS_WORD_TOKEN_REGEX = /[a-zA-Z-]+/g;
const CSS_Z_INDEX_INT_REGEX = /^[+-]?\d+$/;
const MAX_CSS_NUMERIC_Z_INDEX = 9;
const MAX_CSS_SELECTOR_DEPTH = 3;

export function checkCssRules(rootDir, errors) {
    const cssPath = path.join(rootDir, "styles.css");
    if (!fs.existsSync(cssPath)) {
        return;
    }
    const text = stripCssCommentsPreservingNewlines(
        fs.readFileSync(cssPath, "utf8")
    );
    const ctx = {
        boxShadowResetClasses: new Map(),
        errors,
        firstMotionLine: 0,
        firstMotionProp: "",
        focusVisibleClasses: new Set(),
        hasReducedMotionMedia: false,
        relativePath: toPosixPath(path.relative(rootDir, cssPath))
    };

    parseCssTree(text, {
        onAtRule: (lineNumber, header) =>
            checkCssAtRuleHeader(ctx, lineNumber, header),
        onClose: (frame, blockStack) =>
            checkCssRuleBlockClose(ctx, frame, blockStack),
        onDeclaration: (lineNumber, rawDecl, frame, blockStack) =>
            checkCssDeclaration(ctx, lineNumber, rawDecl, frame, blockStack),
        onSelector: (lineNumber, header, parentRule) =>
            validateCssSelectors(ctx, lineNumber, header, parentRule),
        onTopStatement: (lineNumber, statement) =>
            reportTopLevelImport(ctx, lineNumber, statement),
        onUnclosed: (frame) =>
            pushCssError(ctx, frame.openLine, "unclosed CSS block '{'"),
        onUnmatchedClose: (lineNumber) =>
            pushCssError(ctx, lineNumber, "unmatched closing '}'")
    });

    if (ctx.firstMotionLine > 0 && !ctx.hasReducedMotionMedia) {
        pushCssError(
            ctx,
            ctx.firstMotionLine,
            `'${ctx.firstMotionProp}' requires a @media (prefers-reduced-motion: reduce) rule`
        );
    }
    for (const [className, resetLine] of ctx.boxShadowResetClasses) {
        if (!ctx.focusVisibleClasses.has(className)) {
            pushCssError(
                ctx,
                resetLine,
                `box-shadow reset on '.${className}' requires a matching :focus-visible rule with a visible outline`
            );
        }
    }
}

export function collectCssSelectorClasses(strippedCss) {
    const classes = new Set();
    for (const rule of extractCssRuleBlocks(strippedCss)) {
        collectClassesFromSelectorText(rule.selector, classes);
    }
    return classes;
}

export function extractCssRuleBlocks(strippedCss) {
    const rules = [];
    parseCssTree(strippedCss, {
        onAtRule: () => undefined,
        onClose: (frame) => {
            if (frame.kind === "rule" || frame.kind === "nested") {
                rules.push({
                    body: frame.bodyChunks.join(";"),
                    selector: frame.selector
                });
            }
        },
        onDeclaration: (_lineNumber, rawDecl, frame) => {
            if (frame.kind === "rule" || frame.kind === "nested") {
                frame.bodyChunks.push(rawDecl);
            }
        },
        onSelector: () => null,
        onTopStatement: () => undefined,
        onUnclosed: () => undefined,
        onUnmatchedClose: () => undefined
    });
    return rules;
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

function checkCssAtRuleHeader(ctx, lineNumber, header) {
    const keyframeMatch = CSS_KEYFRAMES_REGEX.exec(header);
    if (keyframeMatch !== null) {
        const keyframeName = keyframeMatch[1] ?? "";
        if (!CSS_SCOPED_KEYFRAME_REGEX.test(keyframeName)) {
            pushCssError(ctx, lineNumber, `unscoped @keyframes name '${keyframeName}' (must start with vaultdav-)`);
        }
        return;
    }
    const propertyMatch = CSS_PROPERTY_AT_RULE_REGEX.exec(header);
    if (propertyMatch !== null) {
        const propName = propertyMatch[1] ?? "";
        if (!CSS_CUSTOM_PROP_VALID_REGEX.test(propName)) {
            pushCssError(ctx, lineNumber, `unscoped @property name '${propName}' (must start with --vaultdav-)`);
        }
    }
}

function checkCssDeclaration(ctx, lineNumber, rawDecl, ruleFrame, blockStack) {
    if (CSS_IMPORTANT_REGEX.test(rawDecl)) {
        pushCssError(ctx, lineNumber, "forbidden !important override");
    }
    if (CSS_COLOR_HEX_REGEX.test(rawDecl) || CSS_COLOR_FUNC_REGEX.test(rawDecl)) {
        pushCssError(ctx, lineNumber, "hardcoded color literal (use Obsidian CSS variables)");
    }
    if (CSS_EXTERNAL_URL_REGEX.test(rawDecl)) {
        pushCssError(ctx, lineNumber, "forbidden external CSS url() resource");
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
    markReducedMotionDeclaration(ctx, ruleFrame, blockStack);
    const normalizedValue = value.replace(CSS_IMPORTANT_REGEX, "").trim();
    checkCssPropertyRules(ctx, lineNumber, prop, normalizedValue, ruleFrame);
}

function checkCssNamedColors(ctx, lineNumber, normalizedValue) {
    const cleanedValue = normalizedValue.replace(CSS_CUSTOM_PROP_REF_REGEX, "");
    CSS_WORD_TOKEN_REGEX.lastIndex = 0;
    let tokenMatch = CSS_WORD_TOKEN_REGEX.exec(cleanedValue);
    while (tokenMatch !== null) {
        const token = (tokenMatch[0] ?? "").toLowerCase();
        if (CSS_NAMED_COLORS.has(token)) {
            pushCssError(ctx, lineNumber, `hardcoded CSS named color '${token}' (use Obsidian CSS variables)`);
        }
        tokenMatch = CSS_WORD_TOKEN_REGEX.exec(cleanedValue);
    }
}

function checkCssPropertyRules(ctx, lineNumber, prop, normalizedValue, ruleFrame) {
    if (prop.startsWith("--") && !CSS_CUSTOM_PROP_VALID_REGEX.test(prop)) {
        pushCssError(ctx, lineNumber, `unscoped CSS custom property '${prop}' (must start with --vaultdav-)`);
    }
    if (CSS_PHYSICAL_PROP_REGEX.test(prop)) {
        pushCssError(ctx, lineNumber, `physical RTL-unsafe CSS property '${prop}' (use logical inline-start/inline-end)`);
    }
    if (prop === "text-align" && CSS_PHYSICAL_TEXT_ALIGN_REGEX.test(normalizedValue)) {
        pushCssError(ctx, lineNumber, `physical RTL-unsafe declaration 'text-align: ${normalizedValue.toLowerCase()}' (use start/end)`);
    }
    if (prop === "user-select") {
        ruleFrame.hasUserSelect = true;
        if (ruleFrame.userSelectLine === 0) {
            ruleFrame.userSelectLine = lineNumber;
        }
    } else if (prop === "-webkit-user-select") {
        ruleFrame.hasWebkitUserSelect = true;
    }
    if (prop === "transition" || prop === "transition-property") {
        const stripped = normalizedValue.replace(CSS_CUSTOM_PROP_REF_REGEX, "");
        if (CSS_TRANSITION_ALL_REGEX.test(stripped)) {
            pushCssError(ctx, lineNumber, "forbidden 'transition: all' (animate explicit properties instead)");
        }
    }
    if (
        CSS_MOTION_PROPERTY_REGEX.test(prop) &&
        !isInertMotionValue(normalizedValue) &&
        ctx.firstMotionLine === 0
    ) {
        ctx.firstMotionLine = lineNumber;
        ctx.firstMotionProp = prop;
    }
    if (isOutlineSuppression(prop, normalizedValue)) {
        ruleFrame.hasOutlineSuppression = true;
        pushCssError(ctx, lineNumber, `forbidden focus outline suppression ('${prop}: ${normalizedValue}')`);
    } else if (prop === "outline" || prop === "outline-style") {
        ruleFrame.hasVisibleOutline = true;
    }
    if (prop === "box-shadow" && CSS_BOX_SHADOW_NONE_REGEX.test(normalizedValue)) {
        for (const className of ruleFrame.subjectClasses) {
            if (!ctx.boxShadowResetClasses.has(className)) {
                ctx.boxShadowResetClasses.set(className, lineNumber);
            }
        }
    }
    if (prop === "word-break" && CSS_WORD_BREAK_DEPRECATED_REGEX.test(normalizedValue)) {
        pushCssError(ctx, lineNumber, "deprecated word-break: break-word (use overflow-wrap: break-word or word-break: break-all)");
    }
    if (prop === "z-index" && CSS_Z_INDEX_INT_REGEX.test(normalizedValue)) {
        if (Number.parseInt(normalizedValue, 10) > MAX_CSS_NUMERIC_Z_INDEX) {
            pushCssError(ctx, lineNumber, `hardcoded high z-index '${normalizedValue}' (use Obsidian --layer-* CSS variables)`);
        }
    }
    if (CSS_COLOR_PROPERTY_REGEX.test(prop)) {
        checkCssNamedColors(ctx, lineNumber, normalizedValue);
    }
}

function checkCssRuleBlockClose(ctx, closedFrame) {
    if (closedFrame.hasUserSelect && !closedFrame.hasWebkitUserSelect) {
        pushCssError(ctx, closedFrame.userSelectLine, "user-select requires -webkit-user-select in the same rule block");
    }
    if (
        closedFrame.focusVisibleClasses.size > 0 &&
        closedFrame.hasVisibleOutline &&
        !closedFrame.hasOutlineSuppression
    ) {
        for (const className of closedFrame.focusVisibleClasses) {
            ctx.focusVisibleClasses.add(className);
        }
    }
    if (closedFrame.isReducedMotionMedia && !closedFrame.hasEffectiveDeclaration) {
        pushCssError(ctx, closedFrame.openLine, "empty @media (prefers-reduced-motion: reduce) block");
    }
}

function classifyAtRuleKind(header) {
    if (CSS_AT_WRAPPER_REGEX.test(header)) {
        return "at-wrapper";
    }
    if (CSS_KEYFRAMES_REGEX.test(header)) {
        return "at-keyframes";
    }
    return "at-other";
}

function collectClassesFromSelectorText(selectorText, targetSet) {
    const cleaned = stripCssBracketsAndQuotes(selectorText);
    CSS_SELECTOR_CLASS_REGEX.lastIndex = 0;
    let match = CSS_SELECTOR_CLASS_REGEX.exec(cleaned);
    while (match !== null) {
        const className = match[1] ?? "";
        if (className !== "") {
            targetSet.add(className);
        }
        match = CSS_SELECTOR_CLASS_REGEX.exec(cleaned);
    }
}

function countCssSelectorDepth(selector) {
    const state = createCssScanState();
    let inSegment = false;
    let segments = 0;

    for (let i = 0; i < selector.length; i += 1) {
        const ch = selector[i];
        const wasTopLevel =
            !state.inSingleQuote &&
            !state.inDoubleQuote &&
            !state.escaped &&
            state.parenDepth === 0 &&
            state.bracketDepth === 0;
        if (!advanceCssScanState(state, ch)) {
            if (wasTopLevel && ch === "[" && !inSegment) {
                inSegment = true;
                segments += 1;
            }
            continue;
        }
        if (CSS_COMBINATOR_CHARS.has(ch)) {
            inSegment = false;
        } else if (!inSegment) {
            inSegment = true;
            segments += 1;
        }
    }
    return segments;
}

function countTopLevelAmpersands(selector) {
    const state = createCssScanState();
    let count = 0;
    for (let i = 0; i < selector.length; i += 1) {
        if (advanceCssScanState(state, selector[i]) && selector[i] === "&") {
            count += 1;
        }
    }
    return count;
}

function createCssBlockFrame(kind, insideRule, openLine, selector, isReducedMotionMedia, selectorInfo) {
    return {
        bodyChunks: [],
        focusVisibleClasses:
            selectorInfo !== null ? new Set(selectorInfo.focusVisibleClasses) : new Set(),
        hasEffectiveDeclaration: false,
        hasOutlineSuppression: false,
        hasUserSelect: false,
        hasVisibleOutline: false,
        hasWebkitUserSelect: false,
        insideRule,
        isReducedMotionMedia,
        kind,
        maxSelectorDepth: selectorInfo !== null ? selectorInfo.maxSelectorDepth : 0,
        openLine,
        selector,
        subjectClasses:
            selectorInfo !== null ? new Set(selectorInfo.subjectClasses) : new Set(),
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

function emitBlockDeclarations(frame, blockStack, bufferStartLine, buffer, handlers) {
    const acceptsDecls =
        frame.kind === "rule" ||
        frame.kind === "nested" ||
        frame.kind === "at-other" ||
        frame.kind === "keyframe-step" ||
        (frame.kind === "at-wrapper" && frame.insideRule);
    if (!acceptsDecls || buffer.trim() === "") {
        return;
    }
    for (const decl of splitTopLevelCss(buffer, ";", bufferStartLine, false)) {
        const trimmed = decl.text.trim();
        if (trimmed !== "") {
            handlers.onDeclaration(decl.lineNumber, trimmed, frame, blockStack);
        }
    }
}

function extractSubjectCompound(selector) {
    const state = createCssScanState();
    let lastStart = 0;
    for (let i = 0; i < selector.length; i += 1) {
        if (advanceCssScanState(state, selector[i]) && CSS_COMBINATOR_CHARS.has(selector[i])) {
            lastStart = i + 1;
        }
    }
    return selector.slice(lastStart).trim();
}

function findEnclosingRuleFrame(blockStack) {
    for (let i = blockStack.length - 1; i >= 0; i -= 1) {
        const frame = blockStack[i];
        if (frame.kind === "rule" || frame.kind === "nested") {
            return frame;
        }
    }
    return null;
}

function isInertMotionValue(normalizedValue) {
    return normalizedValue
        .split(",")
        .every((part) => CSS_INERT_MOTION_VALUE_REGEX.test(part.trim()));
}

function isOutlineSuppression(prop, normalizedValue) {
    if (prop === "outline-style") {
        return CSS_OUTLINE_NONE_WORD_REGEX.test(normalizedValue);
    }
    if (prop === "outline-width") {
        return CSS_OUTLINE_ZERO_REGEX.test(normalizedValue);
    }
    if (prop === "outline-color") {
        return CSS_TRANSPARENT_WORD_REGEX.test(normalizedValue);
    }
    if (prop === "outline") {
        return splitTopLevelCssWhitespace(normalizedValue).some(
            (token) =>
                CSS_OUTLINE_NONE_WORD_REGEX.test(token) ||
                CSS_OUTLINE_ZERO_REGEX.test(token) ||
                CSS_TRANSPARENT_WORD_REGEX.test(token)
        );
    }
    return false;
}

function isReducedMotionMediaHeader(header) {
    if (!CSS_MEDIA_RULE_PREFIX_REGEX.test(header)) {
        return false;
    }
    const queryList = header.slice(6).trim();
    const branches = splitTopLevelCss(queryList, ",", 1, false);
    return branches.some((branch) => {
        const match = CSS_REDUCED_MOTION_FEATURE_REGEX.exec(branch.text);
        if (match === null) {
            return false;
        }
        return !CSS_MEDIA_NOT_KEYWORD_REGEX.test(branch.text.slice(0, match.index));
    });
}

function markReducedMotionDeclaration(ctx, ruleFrame, blockStack) {
    if (ruleFrame.isReducedMotionMedia) {
        ruleFrame.hasEffectiveDeclaration = true;
        ctx.hasReducedMotionMedia = true;
    }
    for (const frame of blockStack) {
        if (frame.isReducedMotionMedia) {
            frame.hasEffectiveDeclaration = true;
            ctx.hasReducedMotionMedia = true;
        }
    }
}

function openCssBlock(blockStack, bufferStartLine, openLine, buffer, handlers) {
    const current = blockStack.length > 0 ? blockStack[blockStack.length - 1] : null;
    if (current === null || (current.kind === "at-wrapper" && !current.insideRule)) {
        const header = buffer.trim();
        if (header.startsWith("@")) {
            handlers.onAtRule(bufferStartLine, header);
            blockStack.push(
                createCssBlockFrame(
                    classifyAtRuleKind(header),
                    false,
                    openLine,
                    "",
                    isReducedMotionMediaHeader(header),
                    null
                )
            );
            return;
        }
        const info = handlers.onSelector(bufferStartLine, header, null);
        blockStack.push(createCssBlockFrame("rule", true, openLine, header, false, info));
        return;
    }
    if (current.kind === "at-keyframes") {
        blockStack.push(createCssBlockFrame("keyframe-step", false, openLine, "", false, null));
        return;
    }
    if (
        current.kind === "rule" ||
        current.kind === "nested" ||
        (current.kind === "at-wrapper" && current.insideRule)
    ) {
        const parts = splitTopLevelCss(buffer, ";", bufferStartLine, true);
        for (let i = 0; i < parts.length - 1; i += 1) {
            const declText = parts[i].text.trim();
            if (declText !== "") {
                handlers.onDeclaration(parts[i].lineNumber, declText, current, blockStack);
            }
        }
        const headerPart = parts[parts.length - 1];
        const header = headerPart.text.trim();
        const parentRule = findEnclosingRuleFrame(blockStack);
        if (header.startsWith("@")) {
            handlers.onAtRule(headerPart.lineNumber, header);
            blockStack.push(
                createCssBlockFrame(
                    classifyAtRuleKind(header),
                    true,
                    openLine,
                    "",
                    isReducedMotionMediaHeader(header),
                    parentRule
                )
            );
            return;
        }
        const info = handlers.onSelector(headerPart.lineNumber, header, parentRule);
        blockStack.push(createCssBlockFrame("nested", true, openLine, header, false, info));
        return;
    }
    blockStack.push(createCssBlockFrame("nested", false, openLine, "", false, null));
}

function parseCssTree(text, handlers) {
    const blockStack = [];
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
            openCssBlock(blockStack, bufferStartLine, lineNumber, buffer, handlers);
            buffer = "";
            bufferStartLine = lineNumber;
            continue;
        }
        if (!inQuotes && ch === "}") {
            const closedFrame = blockStack.pop();
            if (closedFrame === undefined) {
                handlers.onTopStatement(bufferStartLine, buffer);
                handlers.onUnmatchedClose(lineNumber);
            } else {
                emitBlockDeclarations(closedFrame, blockStack, bufferStartLine, buffer, handlers);
                handlers.onClose(closedFrame, blockStack);
            }
            buffer = "";
            bufferStartLine = lineNumber;
            continue;
        }
        if (!inQuotes && ch === ";" && blockStack.length === 0) {
            handlers.onTopStatement(bufferStartLine, buffer);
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

    if (blockStack.length === 0) {
        handlers.onTopStatement(bufferStartLine, buffer);
        return;
    }
    let remainingBuffer = buffer;
    while (blockStack.length > 0) {
        const unclosedFrame = blockStack.pop();
        handlers.onUnclosed(unclosedFrame);
        emitBlockDeclarations(unclosedFrame, blockStack, bufferStartLine, remainingBuffer, handlers);
        handlers.onClose(unclosedFrame, blockStack);
        remainingBuffer = "";
    }
}

function pushCssError(ctx, lineNumber, message) {
    ctx.errors.push(`${ctx.relativePath}:${lineNumber}: ${message}`);
}

function recordSelectorFocusMetadata(selector, parentRule, subjectClasses, focusVisibleClasses) {
    const compound = extractSubjectCompound(selector);
    const compoundClasses = new Set();
    collectClassesFromSelectorText(compound, compoundClasses);
    const hasParentRef =
        parentRule !== null && countTopLevelAmpersands(compound) > 0;
    if (hasParentRef) {
        for (const parentClass of parentRule.subjectClasses) {
            compoundClasses.add(parentClass);
        }
    }
    for (const className of compoundClasses) {
        subjectClasses.add(className);
    }
    const stripped = stripCssBracketsAndQuotes(compound);
    if (CSS_FOCUS_VISIBLE_PSEUDO_REGEX.test(stripped)) {
        for (const className of compoundClasses) {
            focusVisibleClasses.add(className);
        }
    } else if (hasParentRef && parentRule.focusVisibleClasses.size > 0) {
        for (const className of parentRule.focusVisibleClasses) {
            focusVisibleClasses.add(className);
        }
    }
}

function reportTopLevelImport(ctx, lineNumber, buffer) {
    if (CSS_IMPORT_RULE_REGEX.test(buffer.trim())) {
        pushCssError(ctx, lineNumber, "forbidden @import rule");
    }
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

function splitTopLevelCssWhitespace(text) {
    const state = createCssScanState();
    const tokens = [];
    let start = -1;

    for (let i = 0; i < text.length; i += 1) {
        const isTopLevel = advanceCssScanState(state, text[i]);
        if (isTopLevel && WHITESPACE_CHAR_REGEX.test(text[i])) {
            if (start !== -1) {
                tokens.push(text.slice(start, i));
                start = -1;
            }
        } else if (start === -1) {
            start = i;
        }
    }
    if (start !== -1) {
        tokens.push(text.slice(start));
    }
    return tokens;
}

function stripCssBracketsAndQuotes(text) {
    const state = createCssScanState();
    const chunks = [];
    let cursor = 0;

    for (let i = 0; i < text.length; i += 1) {
        const ch = text[i];
        const inQuotes = advanceCssQuoteState(state, ch);
        const maskChar =
            inQuotes ||
            ch === "[" ||
            (ch === "]" && state.bracketDepth > 0) ||
            state.bracketDepth > 0;
        if (!inQuotes && ch === "[") {
            state.bracketDepth += 1;
        } else if (!inQuotes && ch === "]" && state.bracketDepth > 0) {
            state.bracketDepth -= 1;
        }
        if (maskChar) {
            if (i > cursor) {
                chunks.push(text.slice(cursor, i));
            }
            chunks.push(" ");
            cursor = i + 1;
        }
    }

    if (cursor === 0) {
        return text;
    }
    if (cursor < text.length) {
        chunks.push(text.slice(cursor));
    }
    return chunks.join("");
}

function validateCssSelectors(ctx, lineNumber, rawHeader, parentRule) {
    const isNested = parentRule !== null;
    const parentDepth = isNested ? parentRule.maxSelectorDepth : 0;
    const selectors = splitTopLevelCss(rawHeader, ",", lineNumber, false);
    const subjectClasses = new Set();
    const focusVisibleClasses = new Set();
    let maxSelectorDepth = 0;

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
            pushCssError(ctx, selectorLine, `unscoped CSS selector '${selector}' (must start with ${expectedPrefix})`);
        }
        const strippedSelector = stripCssBracketsAndQuotes(selector);
        for (const rule of CSS_FORBIDDEN_SELECTOR_RULES) {
            const target = rule.raw ? selector : strippedSelector;
            if (rule.pattern.test(target)) {
                pushCssError(ctx, selectorLine, rule.format(selector));
            }
        }
        const ownDepth = countCssSelectorDepth(selector);
        const ampCount = parentDepth > 0 ? countTopLevelAmpersands(selector) : 0;
        const effectiveDepth =
            parentDepth === 0
                ? ownDepth
                : ampCount > 0
                  ? ownDepth + ampCount * (parentDepth - 1)
                  : parentDepth + ownDepth;
        if (effectiveDepth > maxSelectorDepth) {
            maxSelectorDepth = effectiveDepth;
        }
        if (effectiveDepth > MAX_CSS_SELECTOR_DEPTH) {
            pushCssError(ctx, selectorLine, `excessive CSS selector depth (${effectiveDepth} > ${MAX_CSS_SELECTOR_DEPTH}) in '${selector}'`);
        }
        recordSelectorFocusMetadata(selector, parentRule, subjectClasses, focusVisibleClasses);
    }

    return { focusVisibleClasses, maxSelectorDepth, subjectClasses };
}
