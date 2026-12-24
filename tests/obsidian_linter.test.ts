import { beforeAll, describe, expect, it } from "vitest";
import manifestJson from "../manifest.json";
import { MAX_DIFF_LINES } from "../src/sync/diff";

interface BalancedBlockResult {
    codeContent: string;
    endIndex: number;
    maskedContent: string;
}

interface CommandMetadata {
    commandId: string;
    commandName: string;
    hasHotkeys: boolean;
}

interface CssRuleBlock {
    body: string;
    selector: string;
}

interface CssRulesModule {
    checkCssRules: (rootDir: string, errors: string[]) => void;
    collectCssSelectorClasses: (strippedCss: string) => Set<string>;
    extractCssRuleBlocks: (strippedCss: string) => CssRuleBlock[];
}

interface ExtractedJsResult {
    blockStrippedText: string;
    codeText: string;
    commentLines: string[];
    maskedCodeText: string;
}

interface LabelReferences {
    labelForIds: Set<string>;
    labelVars: Set<string>;
}

interface NodeFsModule {
    readdirSync: (path: string) => string[];
    readFileSync: (path: string, encoding: "utf-8") => string;
    statSync: (path: string) => { isDirectory: () => boolean };
}

interface RulesUtilsModule {
    extractJsCommentsAndCode: (rawText: string) => ExtractedJsResult;
    stripCommentsPreservingNewlines: (text: string) => string;
    stripCssCommentsPreservingNewlines: (text: string) => string;
}

interface SourceFileEntry {
    content: string;
    relativePath: string;
    scanned: ExtractedJsResult;
}

interface StatementPrefixResult {
    codePrefix: string;
    maskedPrefix: string;
}

const STATIC_STRING_CAPTURE: string =
    '(?:"((?:[^"\\\\\\n]|\\\\.)+)"|\'((?:[^\'\\\\\\n]|\\\\.)+)\'|`((?:[^`\\\\$\\n]|\\\\.|\\$(?!\\{))+)`)';
const STATIC_STRING_NONCAPTURE: string =
    '(?:"(?:[^"\\\\\\n]|\\\\.)+"|\'(?:[^\'\\\\\\n]|\\\\.)+\'|`(?:[^`\\\\$\\n]|\\\\.|\\$(?!\\{))+`)';

const ADD_COMMAND_BLOCK_NAME_REGEX: RegExp = new RegExp(
    `\\bname\\s*:\\s*${STATIC_STRING_CAPTURE}`
);
const ADD_COMMAND_ID_REGEX: RegExp = new RegExp(
    `\\bid\\s*:\\s*${STATIC_STRING_CAPTURE}`
);
const ADD_COMMAND_OPEN_REGEX: RegExp = /\.addCommand\s*\(\s*\{/g;
const ADD_EVENT_LISTENER_CALL_REGEX: RegExp =
    /(?:^|[^.\w$])((?:this\.)?[A-Za-z_$][A-Za-z0-9_$]*)\s*\.\s*addEventListener\s*\(/g;
const ADD_RIBBON_ICON_REGEX: RegExp = new RegExp(
    `\\.addRibbonIcon\\(\\s*${STATIC_STRING_NONCAPTURE}\\s*,\\s*${STATIC_STRING_CAPTURE}`,
    "g"
);
const ALLOWED_CAPITALIZED_WORDS: ReadonlySet<string> = new Set<string>([
    "HTTP",
    "MB",
    "Nextcloud",
    "URL",
    "WebDAV"
]);
const ARIA_LABEL_ATTR_NAME_REGEX: RegExp = /^aria-label(?:ledby)?$/i;
const ASCII_PRINTABLE_REGEX: RegExp = /^[\x20-\x7e]+$/;
const ASSIGNED_INPUT_VAR_REGEX: RegExp =
    /(?:(?:const|let)\s+)?(?:this\.)?([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*:\s*[^=]+)?\s*=\s*[^=]*$/;
const ASSIGNED_TARGET_VAR_REGEX: RegExp =
    /(?:(?:const|let)\s+)?((?:this\.)?[A-Za-z_$][A-Za-z0-9_$]*)(?:\s*:\s*[^=]+)?\s*=\s*[^=]*$/;
const ATTR_OBJECT_OPEN_REGEX: RegExp = /\battr\s*:\s*\{/g;
const BOX_SHADOW_NONE_DECL_REGEX: RegExp = /\bbox-shadow\s*:\s*none\b/i;
const CHAINED_METHOD_CALL_REGEX: RegExp =
    /^\s*\.\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/;
const CONFIGURE_SEARCH_INPUT_BODY_REGEX: RegExp =
    /\bfunction\s+configureSearchInput\s*\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\b[^{]*\{/;
const CONFLICT_MODAL_CONTEXT_LABEL_EXPR_REGEX: RegExp =
    /\b(?:keepBothLabel|keepLocalLabel|keepRemoteLabel|localLabel|remoteLabel|title)\s*:\s*([^,}]+)/g;
const CONFLICT_MODAL_DEFAULT_LABEL_REGEX: RegExp = new RegExp(
    `\\bconst\\s+DEFAULT_(?:KEEP_BOTH_LABEL|KEEP_LOCAL_LABEL|KEEP_REMOTE_LABEL|LOCAL_LABEL|REMOTE_LABEL|TITLE)\\s*:\\s*string\\s*=\\s*${STATIC_STRING_CAPTURE}`,
    "g"
);
const CREATE_BUTTON_TEXT_EXPR_REGEX: RegExp =
    /\.createEl\(\s*["'`]button["'`]\s*,\s*\{[^{}]*\btext\s*:\s*([^,}]+)/g;
const CREATE_EL_CALL_REGEX: RegExp = /\.createEl\s*\(/g;
const CREATE_EL_SUFFIX_REGEX: RegExp = /\.createEl\s*$/;
const CSS_CONFLICT_DIFF_GRID_REGEX: RegExp =
    /\.vaultdav-conflict-diff-line\s*\{[^}]*grid-template-columns\s*:\s*([0-9.]+)ch\s+([0-9.]+)ch\b/;
const DIRECT_CALL_SET_HEADING_REGEX: RegExp =
    /(?:(?:^|[;={(\n])\s*|\breturn\s+)[A-Za-z_$][A-Za-z0-9_$]*\([^)]*\)\s*\.\s*setHeading\s*\(/;
const DOLLAR_REGEX: RegExp = /\$/g;
const GET_SETTING_DEFINITIONS_OPEN_REGEX: RegExp =
    /\b(?:build|get)SettingDefinitions\s*\([^)]*\)[^{]*\{/;
const HOTKEYS_PROP_REGEX: RegExp = /\bhotkeys\s*:/;
const INLINE_ARIA_KEY_REGEX: RegExp =
    /(?:^|[,{])\s*["'`]aria-label(?:ledby)?["'`]\s*:/i;
const INLINE_FOR_KEY_REGEX: RegExp = new RegExp(
    `(?:^|[,{])\\s*(?:["'\`]for["'\`]|\\bfor)\\s*:\\s*${STATIC_STRING_CAPTURE}`,
    "i"
);
const INLINE_ID_KEY_REGEX: RegExp = new RegExp(
    `(?:^|[,{])\\s*(?:["'\`]id["'\`]|\\bid)\\s*:\\s*${STATIC_STRING_CAPTURE}`,
    "i"
);
const LABEL_PROP_CALL_REGEX: RegExp =
    /(?:^|[^.\w$])(?:this\.)?([A-Za-z_$][A-Za-z0-9_$]*)\s*\.\s*(?:(htmlFor)\s*=|(setAttr(?:ibute)?)\s*\()/g;
const LEADING_STATIC_STRING_REGEX: RegExp = new RegExp(
    `^\\s*${STATIC_STRING_CAPTURE}`
);
const LOG_NOTIFY_REGEX: RegExp = new RegExp(
    `\\blog\\.notify\\(\\s*${STATIC_STRING_CAPTURE}`,
    "g"
);
const MANUAL_HEADING_REGEX: RegExp = /\.createEl\s*\(\s*["'`]h[1-6]["'`]/i;
const NEW_NOTICE_LITERAL_REGEX: RegExp = new RegExp(
    `\\bnew\\s+Notice\\s*\\(\\s*${STATIC_STRING_CAPTURE}`,
    "g"
);
const NON_ALPHA_STRIP_REGEX: RegExp = /^[^A-Za-z]+|[^A-Za-z]+$/g;
const NON_BUTTON_CREATE_CALL_REGEX: RegExp =
    /\.(createDiv|createSpan|createEl)\s*\(/g;
const ON_CLICK_EVENT_CALL_REGEX: RegExp =
    /(?:^|[^.\w$])((?:this\.)?[A-Za-z_$][A-Za-z0-9_$]*)\s*\.\s*onClickEvent\s*\(/g;
const OPEN_EXTERNAL_URL_NOTICE_REGEX: RegExp = new RegExp(
    `\\.openExternalUrl\\(\\s*[^,]+,\\s*${STATIC_STRING_NONCAPTURE}\\s*,\\s*${STATIC_STRING_CAPTURE}\\s*\\)`,
    "g"
);
const PLACEHOLDER_SKIP_REGEX: RegExp = /^(https?:\/\/|\d+$|x+-x+)/i;
const PROBLEMATIC_HEADING_REGEX: RegExp =
    /\b(vaultdav|settings?|general|options?)\b/i;
const QUOTED_STRING_LITERAL_REGEX: RegExp = new RegExp(
    STATIC_STRING_CAPTURE,
    "g"
);
const RECEIVER_IDENT_REGEX: RegExp = /(?:this\.)?([A-Za-z_$][A-Za-z0-9_$]*)\s*$/;
const REGISTER_DOM_EVENT_CALL_REGEX: RegExp =
    /\bregisterDomEvent\s*\(\s*((?:this\.)?[A-Za-z_$][A-Za-z0-9_$]*)\s*,/g;
const REPORT_PROGRESS_REGEX: RegExp = new RegExp(
    `\\.reportProgress\\(\\s*${STATIC_STRING_CAPTURE}\\s*\\)`,
    "g"
);
const SET_BUTTON_TEXT_REGEX: RegExp = new RegExp(
    `\\.setButtonText\\(\\s*${STATIC_STRING_CAPTURE}\\s*\\)`,
    "g"
);
const SET_DESC_REGEX: RegExp = new RegExp(
    `\\.setDesc\\(\\s*${STATIC_STRING_CAPTURE}\\s*\\)`,
    "g"
);
const SET_HEADING_REGEX: RegExp = new RegExp(
    `\\.setHeading\\(\\s*${STATIC_STRING_CAPTURE}\\s*\\)`,
    "g"
);
const SET_HEADING_ZERO_ARG_REGEX: RegExp = /\.setHeading\s*\(\s*\)/g;
const SET_NAME_REGEX: RegExp = new RegExp(
    `\\.setName\\(\\s*${STATIC_STRING_CAPTURE}\\s*\\)`,
    "g"
);
const SET_PLACEHOLDER_REGEX: RegExp = new RegExp(
    `\\.setPlaceholder\\(\\s*${STATIC_STRING_CAPTURE}\\s*\\)`,
    "g"
);
const SET_TITLE_REGEX: RegExp = new RegExp(
    `\\.setTitle\\(\\s*${STATIC_STRING_CAPTURE}\\s*\\)`,
    "g"
);
const SETTING_DEF_DESC_REGEX: RegExp = new RegExp(
    `\\bdesc\\s*:\\s*${STATIC_STRING_CAPTURE}`,
    "g"
);
const SETTING_DEF_HEADING_REGEX: RegExp = new RegExp(
    `\\bheading\\s*:\\s*${STATIC_STRING_CAPTURE}`,
    "g"
);
const SETTING_DEF_NAME_REGEX: RegExp = new RegExp(
    `\\bname\\s*:\\s*${STATIC_STRING_CAPTURE}`,
    "g"
);
const SETTING_DEF_OPTION_VALUE_REGEX: RegExp = new RegExp(
    `(?:[A-Za-z0-9_$]+|${STATIC_STRING_NONCAPTURE})\\s*:\\s*${STATIC_STRING_CAPTURE}`,
    "g"
);
const SETTING_DEF_OPTIONS_OPEN_REGEX: RegExp = /\boptions\s*:\s*\{/g;
const SETTING_DEF_PLACEHOLDER_REGEX: RegExp = new RegExp(
    `\\bplaceholder\\s*:\\s*${STATIC_STRING_CAPTURE}`,
    "g"
);
const SRC_VAULTDAV_CLASS_TOKEN_REGEX: RegExp =
    /(?:^|[^a-zA-Z0-9_-])(vaultdav-[a-z0-9-]+)(?=$|[^a-zA-Z0-9_-])/g;
const WHITESPACE_SPLIT_REGEX: RegExp = /\s+/;

function collectLabelReferences(scanned: ExtractedJsResult): LabelReferences {
    const labelForIds: Set<string> = new Set<string>();
    const labelVars: Set<string> = new Set<string>();
    const code: string = scanned.codeText;
    const masked: string = scanned.maskedCodeText;

    CREATE_EL_CALL_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null = CREATE_EL_CALL_REGEX.exec(masked);
    while (match !== null) {
        const openParen: number = match.index + match[0].length - 1;
        const callBlock: BalancedBlockResult | null = extractBalancedBlock(
            code,
            masked,
            openParen,
            "(",
            ")"
        );
        if (callBlock !== null) {
            const tag: string = readLeadingStaticString(callBlock.codeContent);
            if (tag.toLowerCase() === "label") {
                const stmtPrefix: StatementPrefixResult = getStatementPrefix(
                    code,
                    masked,
                    match.index
                );
                const varMatch: RegExpExecArray | null =
                    ASSIGNED_INPUT_VAR_REGEX.exec(stmtPrefix.maskedPrefix);
                const labelVar: string = varMatch?.[1] ?? "";
                if (labelVar !== "") {
                    labelVars.add(labelVar);
                }
                const forId: string = readAttrObjectStringValue(
                    callBlock,
                    INLINE_FOR_KEY_REGEX
                );
                if (forId !== "") {
                    labelForIds.add(forId);
                }
            }
        }
        match = CREATE_EL_CALL_REGEX.exec(masked);
    }

    LABEL_PROP_CALL_REGEX.lastIndex = 0;
    let propMatch: RegExpExecArray | null = LABEL_PROP_CALL_REGEX.exec(masked);
    while (propMatch !== null) {
        const targetVar: string = propMatch[1] ?? "";
        if (labelVars.has(targetVar)) {
            if (propMatch[2] === "htmlFor") {
                const rhsStart: number = propMatch.index + propMatch[0].length;
                const forId: string = readLeadingStaticString(
                    code.slice(rhsStart)
                );
                if (forId !== "") {
                    labelForIds.add(forId);
                }
            } else if (propMatch[3] !== undefined) {
                const openParen: number =
                    propMatch.index + propMatch[0].length - 1;
                const args: BalancedBlockResult | null = extractBalancedBlock(
                    code,
                    masked,
                    openParen,
                    "(",
                    ")"
                );
                if (args !== null) {
                    const pair: [string, string] = readTwoStaticStringArgs(args);
                    if (pair[0].toLowerCase() === "for" && pair[1] !== "") {
                        labelForIds.add(pair[1]);
                    }
                }
            }
        }
        propMatch = LABEL_PROP_CALL_REGEX.exec(masked);
    }

    return { labelForIds, labelVars };
}

function collectSourceFiles(
    fs: NodeFsModule,
    utils: RulesUtilsModule,
    dirPath: string,
    prefix: string = ""
): SourceFileEntry[] {
    const entries: string[] = fs.readdirSync(dirPath).sort();
    const collected: SourceFileEntry[] = [];

    for (const entry of entries) {
        const fullPath: string = `${dirPath}/${entry}`;
        const relPath: string = prefix === "" ? entry : `${prefix}/${entry}`;
        if (fs.statSync(fullPath).isDirectory()) {
            collected.push(...collectSourceFiles(fs, utils, fullPath, relPath));
        } else if (entry.endsWith(".ts")) {
            const content: string = fs.readFileSync(fullPath, "utf-8");
            collected.push({
                content,
                relativePath: `src/${relPath}`,
                scanned: utils.extractJsCommentsAndCode(content)
            });
        }
    }
    return collected;
}

function extractAddCommandBlocks(scanned: ExtractedJsResult): CommandMetadata[] {
    const results: CommandMetadata[] = [];
    ADD_COMMAND_OPEN_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null = ADD_COMMAND_OPEN_REGEX.exec(
        scanned.maskedCodeText
    );
    while (match !== null) {
        const openBraceIndex: number = match.index + match[0].length - 1;
        const block: BalancedBlockResult | null = extractBalancedBlock(
            scanned.codeText,
            scanned.maskedCodeText,
            openBraceIndex,
            "{",
            "}"
        );
        if (block !== null) {
            const topLevel: string = maskNestedBraceBlocks(
                block.codeContent,
                block.maskedContent
            );
            const idMatch: RegExpExecArray | null =
                ADD_COMMAND_ID_REGEX.exec(topLevel);
            const nameMatch: RegExpExecArray | null =
                ADD_COMMAND_BLOCK_NAME_REGEX.exec(topLevel);
            results.push({
                commandId: readCapturedString(idMatch),
                commandName: readCapturedString(nameMatch),
                hasHotkeys: HOTKEYS_PROP_REGEX.test(topLevel)
            });
        }
        match = ADD_COMMAND_OPEN_REGEX.exec(scanned.maskedCodeText);
    }
    return results;
}

function extractBalancedBlock(
    codeText: string,
    maskedCodeText: string,
    openIndex: number,
    openChar: string,
    closeChar: string
): BalancedBlockResult | null {
    if (maskedCodeText[openIndex] !== openChar) {
        return null;
    }
    let depth: number = 0;
    for (let i: number = openIndex; i < maskedCodeText.length; i += 1) {
        const ch: string = maskedCodeText[i] ?? "";
        if (ch === openChar) {
            depth += 1;
        } else if (ch === closeChar) {
            depth -= 1;
            if (depth === 0) {
                return {
                    codeContent: codeText.slice(openIndex + 1, i),
                    endIndex: i,
                    maskedContent: maskedCodeText.slice(openIndex + 1, i)
                };
            }
        }
    }
    return null;
}

function extractHeadingLiterals(scanned: ExtractedJsResult): string[] {
    const headings: string[] = [];
    const code: string = scanned.codeText;
    const masked: string = scanned.maskedCodeText;

    for (const headingRegex of [SET_HEADING_REGEX, SETTING_DEF_HEADING_REGEX]) {
        headingRegex.lastIndex = 0;
        let match: RegExpExecArray | null = headingRegex.exec(code);
        while (match !== null) {
            const heading: string = readCapturedString(match);
            if (heading !== "") {
                headings.push(heading);
            }
            match = headingRegex.exec(code);
        }
    }

    SET_HEADING_ZERO_ARG_REGEX.lastIndex = 0;
    let zeroArgMatch: RegExpExecArray | null =
        SET_HEADING_ZERO_ARG_REGEX.exec(masked);
    while (zeroArgMatch !== null) {
        const stmtPrefix: StatementPrefixResult = getStatementPrefix(
            code,
            masked,
            zeroArgMatch.index
        );
        const afterCall: number =
            zeroArgMatch.index + zeroArgMatch[0].length;
        const nextSemi: number = masked.indexOf(";", afterCall);
        const stmtTail: string = code.slice(
            afterCall,
            nextSemi !== -1 ? nextSemi : code.length
        );
        const fullStmtCode: string = `${stmtPrefix.codePrefix}${stmtTail}`;
        SET_NAME_REGEX.lastIndex = 0;
        let nameMatch: RegExpExecArray | null =
            SET_NAME_REGEX.exec(fullStmtCode);
        while (nameMatch !== null) {
            const heading: string = readCapturedString(nameMatch);
            if (heading !== "") {
                headings.push(heading);
            }
            nameMatch = SET_NAME_REGEX.exec(fullStmtCode);
        }
        zeroArgMatch = SET_HEADING_ZERO_ARG_REGEX.exec(masked);
    }

    return headings;
}

function extractSettingDefinitionsBody(
    scanned: ExtractedJsResult
): BalancedBlockResult | null {
    const match: RegExpExecArray | null =
        GET_SETTING_DEFINITIONS_OPEN_REGEX.exec(scanned.maskedCodeText);
    if (match === null) {
        return null;
    }
    const openBraceIndex: number = match.index + match[0].length - 1;
    return extractBalancedBlock(
        scanned.codeText,
        scanned.maskedCodeText,
        openBraceIndex,
        "{",
        "}"
    );
}

function extractSettingOptionLabels(defsBody: BalancedBlockResult): string[] {
    const labels: string[] = [];
    SETTING_DEF_OPTIONS_OPEN_REGEX.lastIndex = 0;
    let optionsMatch: RegExpExecArray | null =
        SETTING_DEF_OPTIONS_OPEN_REGEX.exec(defsBody.maskedContent);
    while (optionsMatch !== null) {
        const openBraceIndex: number =
            optionsMatch.index + optionsMatch[0].length - 1;
        const optionsBlock: BalancedBlockResult | null = extractBalancedBlock(
            defsBody.codeContent,
            defsBody.maskedContent,
            openBraceIndex,
            "{",
            "}"
        );
        if (optionsBlock !== null) {
            SETTING_DEF_OPTION_VALUE_REGEX.lastIndex = 0;
            let valueMatch: RegExpExecArray | null =
                SETTING_DEF_OPTION_VALUE_REGEX.exec(optionsBlock.codeContent);
            while (valueMatch !== null) {
                const label: string = readCapturedString(valueMatch);
                if (label !== "") {
                    labels.push(label);
                }
                valueMatch = SETTING_DEF_OPTION_VALUE_REGEX.exec(
                    optionsBlock.codeContent
                );
            }
        }
        optionsMatch = SETTING_DEF_OPTIONS_OPEN_REGEX.exec(
            defsBody.maskedContent
        );
    }
    return labels;
}

function extractSettingPlaceholders(defsBody: BalancedBlockResult): string[] {
    const placeholders: string[] = [];
    SETTING_DEF_PLACEHOLDER_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null = SETTING_DEF_PLACEHOLDER_REGEX.exec(
        defsBody.codeContent
    );
    while (match !== null) {
        const placeholder: string = readCapturedString(match);
        if (placeholder !== "" && !PLACEHOLDER_SKIP_REGEX.test(placeholder)) {
            placeholders.push(placeholder);
        }
        match = SETTING_DEF_PLACEHOLDER_REGEX.exec(defsBody.codeContent);
    }
    return placeholders;
}

function findClickableNonButtonTargets(scanned: ExtractedJsResult): string[] {
    const violations: string[] = [];
    const nonButtonTargets: Set<string> = new Set<string>();
    const code: string = scanned.codeText;
    const masked: string = scanned.maskedCodeText;

    NON_BUTTON_CREATE_CALL_REGEX.lastIndex = 0;
    let createMatch: RegExpExecArray | null =
        NON_BUTTON_CREATE_CALL_REGEX.exec(masked);
    while (createMatch !== null) {
        const methodName: string = createMatch[1] ?? "";
        const openParen: number = createMatch.index + createMatch[0].length - 1;
        const callBlock: BalancedBlockResult | null = extractBalancedBlock(
            code,
            masked,
            openParen,
            "(",
            ")"
        );
        const isNonButton: boolean =
            methodName !== "createEl" ||
            (callBlock !== null &&
                isDivOrSpanTag(readLeadingStaticString(callBlock.codeContent)));
        if (isNonButton && callBlock !== null) {
            if (hasChainedClickListener(code, masked, callBlock.endIndex + 1)) {
                violations.push("chained div/span click listener");
            }
            const stmtPrefix: StatementPrefixResult = getStatementPrefix(
                code,
                masked,
                createMatch.index
            );
            const varMatch: RegExpExecArray | null =
                ASSIGNED_TARGET_VAR_REGEX.exec(stmtPrefix.maskedPrefix);
            const targetName: string = varMatch?.[1] ?? "";
            if (targetName !== "") {
                nonButtonTargets.add(targetName);
            }
        }
        createMatch = NON_BUTTON_CREATE_CALL_REGEX.exec(masked);
    }

    ADD_EVENT_LISTENER_CALL_REGEX.lastIndex = 0;
    let addListenerMatch: RegExpExecArray | null =
        ADD_EVENT_LISTENER_CALL_REGEX.exec(masked);
    while (addListenerMatch !== null) {
        const targetName: string = addListenerMatch[1] ?? "";
        if (nonButtonTargets.has(targetName)) {
            const openParen: number =
                addListenerMatch.index + addListenerMatch[0].length - 1;
            const args: BalancedBlockResult | null = extractBalancedBlock(
                code,
                masked,
                openParen,
                "(",
                ")"
            );
            if (
                args !== null &&
                readLeadingStaticString(args.codeContent).toLowerCase() ===
                    "click"
            ) {
                violations.push(targetName);
            }
        }
        addListenerMatch = ADD_EVENT_LISTENER_CALL_REGEX.exec(masked);
    }

    ON_CLICK_EVENT_CALL_REGEX.lastIndex = 0;
    let onClickMatch: RegExpExecArray | null =
        ON_CLICK_EVENT_CALL_REGEX.exec(masked);
    while (onClickMatch !== null) {
        const targetName: string = onClickMatch[1] ?? "";
        if (nonButtonTargets.has(targetName)) {
            violations.push(targetName);
        }
        onClickMatch = ON_CLICK_EVENT_CALL_REGEX.exec(masked);
    }

    REGISTER_DOM_EVENT_CALL_REGEX.lastIndex = 0;
    let regMatch: RegExpExecArray | null =
        REGISTER_DOM_EVENT_CALL_REGEX.exec(masked);
    while (regMatch !== null) {
        const targetName: string = regMatch[1] ?? "";
        if (nonButtonTargets.has(targetName)) {
            const eventArgStart: number = regMatch.index + regMatch[0].length;
            const eventName: string = readLeadingStaticString(
                code.slice(eventArgStart)
            );
            if (eventName.toLowerCase() === "click") {
                violations.push(targetName);
            }
        }
        regMatch = REGISTER_DOM_EVENT_CALL_REGEX.exec(masked);
    }

    return violations;
}

function findDeadCssClasses(
    strippedCss: string,
    strippedSources: ReadonlyArray<string>,
    cssRules: CssRulesModule
): string[] {
    const cssClasses: Set<string> =
        cssRules.collectCssSelectorClasses(strippedCss);
    const allStrippedSrc: string = strippedSources.join("\n");
    const referencedClasses: Set<string> = new Set<string>();
    SRC_VAULTDAV_CLASS_TOKEN_REGEX.lastIndex = 0;
    let srcClassMatch: RegExpExecArray | null =
        SRC_VAULTDAV_CLASS_TOKEN_REGEX.exec(allStrippedSrc);
    while (srcClassMatch !== null) {
        const token: string = srcClassMatch[1] ?? "";
        if (token !== "") {
            referencedClasses.add(token);
        }
        srcClassMatch = SRC_VAULTDAV_CLASS_TOKEN_REGEX.exec(allStrippedSrc);
    }

    const deadClasses: string[] = [];
    for (const className of cssClasses) {
        if (!referencedClasses.has(className)) {
            deadClasses.push(className);
        }
    }
    return deadClasses.sort();
}

function findEnclosingBlockEnd(
    maskedCodeText: string,
    startIndex: number
): number {
    let depth: number = 0;
    for (let i: number = startIndex; i < maskedCodeText.length; i += 1) {
        const ch: string = maskedCodeText[i] ?? "";
        if (ch === "{") {
            depth += 1;
        } else if (ch === "}") {
            depth -= 1;
            if (depth < 0) {
                return i;
            }
        }
    }
    return maskedCodeText.length;
}

function findManualHeadingCalls(scanned: ExtractedJsResult): boolean {
    const code: string = scanned.codeText;
    const masked: string = scanned.maskedCodeText;
    CREATE_EL_CALL_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null = CREATE_EL_CALL_REGEX.exec(masked);
    while (match !== null) {
        const snippet: string = code.slice(match.index, match.index + 32);
        if (MANUAL_HEADING_REGEX.test(snippet)) {
            return true;
        }
        match = CREATE_EL_CALL_REGEX.exec(masked);
    }
    return false;
}

function findMatchingOpenParenBackward(
    masked: string,
    closeParenIndex: number
): number {
    if (masked[closeParenIndex] !== ")") {
        return -1;
    }
    let depth: number = 0;
    for (let i: number = closeParenIndex; i >= 0; i -= 1) {
        const ch: string = masked[i] ?? "";
        if (ch === ")") {
            depth += 1;
        } else if (ch === "(") {
            depth -= 1;
            if (depth === 0) {
                return i;
            }
        }
    }
    return -1;
}

function findUnlabeledInputElements(scanned: ExtractedJsResult): string[] {
    const code: string = scanned.codeText;
    const masked: string = scanned.maskedCodeText;
    const labels: LabelReferences = collectLabelReferences(scanned);
    const violations: string[] = [];

    CREATE_EL_CALL_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null = CREATE_EL_CALL_REGEX.exec(masked);
    while (match !== null) {
        const openParen: number = match.index + match[0].length - 1;
        const callBlock: BalancedBlockResult | null = extractBalancedBlock(
            code,
            masked,
            openParen,
            "(",
            ")"
        );
        if (callBlock !== null) {
            const tag: string = readLeadingStaticString(
                callBlock.codeContent
            ).toLowerCase();
            if (tag === "input" || tag === "textarea") {
                const violation: string | null = inspectSingleInputCreation(
                    code,
                    masked,
                    match.index,
                    callBlock,
                    tag,
                    labels
                );
                if (violation !== null) {
                    violations.push(violation);
                }
            }
        }
        match = CREATE_EL_CALL_REGEX.exec(masked);
    }
    return violations;
}

function getStatementPrefix(
    code: string,
    masked: string,
    targetIndex: number
): StatementPrefixResult {
    let start: number = targetIndex;
    let parenDepth: number = 0;
    let braceDepth: number = 0;

    while (start > 0) {
        const prev: string = masked[start - 1] ?? "";
        if (prev === ")") {
            parenDepth += 1;
        } else if (prev === "(") {
            if (parenDepth === 0) {
                break;
            }
            parenDepth -= 1;
        } else if (prev === "}") {
            if (parenDepth === 0 && braceDepth === 0) {
                break;
            }
            braceDepth += 1;
        } else if (prev === "{") {
            if (braceDepth === 0) {
                break;
            }
            braceDepth -= 1;
        } else if (prev === ";" && parenDepth === 0 && braceDepth === 0) {
            break;
        }
        start -= 1;
    }

    return {
        codePrefix: code.slice(start, targetIndex),
        maskedPrefix: masked.slice(start, targetIndex)
    };
}

function hasAssignedInputLabel(
    callBlock: BalancedBlockResult,
    remainingCode: string,
    remainingMasked: string,
    varName: string,
    labelForIds: ReadonlySet<string>
): boolean {
    const escapedVar: string = varName.replace(DOLLAR_REGEX, "\\$");
    const helperCallRegex: RegExp = new RegExp(
        `\\bconfigureSearchInput\\s*\\(\\s*(?:this\\.)?${escapedVar}\\s*,`
    );
    if (helperCallRegex.test(remainingMasked)) {
        return true;
    }

    if (labelForIds.size > 0) {
        const inlineId: string = readAttrObjectStringValue(
            callBlock,
            INLINE_ID_KEY_REGEX
        );
        if (inlineId !== "" && labelForIds.has(inlineId)) {
            return true;
        }
    }

    const memberRegex: RegExp = new RegExp(
        `(?:^|[^.\\w$])(?:this\\.)?${escapedVar}\\s*\\.\\s*(?:(ariaLabel)\\s*=|(setAttr(?:ibute)?)\\s*\\(|(id)\\s*=)`,
        "g"
    );
    let memberMatch: RegExpExecArray | null = memberRegex.exec(remainingMasked);
    while (memberMatch !== null) {
        if (memberMatch[1] === "ariaLabel") {
            return true;
        }
        if (memberMatch[2] !== undefined) {
            const openParen: number =
                memberMatch.index + memberMatch[0].length - 1;
            const args: BalancedBlockResult | null = extractBalancedBlock(
                remainingCode,
                remainingMasked,
                openParen,
                "(",
                ")"
            );
            if (args !== null) {
                const pair: [string, string] = readTwoStaticStringArgs(args);
                if (ARIA_LABEL_ATTR_NAME_REGEX.test(pair[0])) {
                    return true;
                }
                if (
                    pair[0].toLowerCase() === "id" &&
                    labelForIds.has(pair[1])
                ) {
                    return true;
                }
            }
        } else if (memberMatch[3] === "id" && labelForIds.size > 0) {
            const rhsStart: number = memberMatch.index + memberMatch[0].length;
            const idVal: string = readLeadingStaticString(
                remainingCode.slice(rhsStart)
            );
            if (idVal !== "" && labelForIds.has(idVal)) {
                return true;
            }
        }
        memberMatch = memberRegex.exec(remainingMasked);
    }

    return false;
}

function hasChainedAriaLabel(
    code: string,
    masked: string,
    afterCallIndex: number
): boolean {
    const nextSemi: number = masked.indexOf(";", afterCallIndex);
    const limit: number = nextSemi !== -1 ? nextSemi : masked.length;
    let pos: number = afterCallIndex;

    while (pos < limit) {
        const chainMatch: RegExpExecArray | null =
            CHAINED_METHOD_CALL_REGEX.exec(masked.slice(pos, limit));
        if (chainMatch === null) {
            break;
        }
        const methodName: string = chainMatch[1] ?? "";
        const openParen: number = pos + chainMatch[0].length - 1;
        const args: BalancedBlockResult | null = extractBalancedBlock(
            code,
            masked,
            openParen,
            "(",
            ")"
        );
        if (args === null) {
            break;
        }
        if (methodName === "setAttr" || methodName === "setAttribute") {
            const attrName: string = readLeadingStaticString(args.codeContent);
            if (ARIA_LABEL_ATTR_NAME_REGEX.test(attrName)) {
                return true;
            }
        }
        pos = args.endIndex + 1;
    }
    return false;
}

function hasChainedClickListener(
    code: string,
    masked: string,
    afterCallIndex: number
): boolean {
    const nextSemi: number = masked.indexOf(";", afterCallIndex);
    const limit: number = nextSemi !== -1 ? nextSemi : masked.length;
    let pos: number = afterCallIndex;

    while (pos < limit) {
        const chainMatch: RegExpExecArray | null =
            CHAINED_METHOD_CALL_REGEX.exec(masked.slice(pos, limit));
        if (chainMatch === null) {
            break;
        }
        const methodName: string = chainMatch[1] ?? "";
        const openParen: number = pos + chainMatch[0].length - 1;
        const args: BalancedBlockResult | null = extractBalancedBlock(
            code,
            masked,
            openParen,
            "(",
            ")"
        );
        if (args === null) {
            break;
        }
        if (methodName === "onClickEvent") {
            return true;
        }
        if (
            methodName === "addEventListener" &&
            readLeadingStaticString(args.codeContent).toLowerCase() === "click"
        ) {
            return true;
        }
        pos = args.endIndex + 1;
    }
    return false;
}

function hasInlineAriaLabelAttr(callBlock: BalancedBlockResult): boolean {
    ATTR_OBJECT_OPEN_REGEX.lastIndex = 0;
    let attrMatch: RegExpExecArray | null = ATTR_OBJECT_OPEN_REGEX.exec(
        callBlock.maskedContent
    );
    while (attrMatch !== null) {
        const openBrace: number = attrMatch.index + attrMatch[0].length - 1;
        const attrBlock: BalancedBlockResult | null = extractBalancedBlock(
            callBlock.codeContent,
            callBlock.maskedContent,
            openBrace,
            "{",
            "}"
        );
        if (attrBlock !== null) {
            const topLevel: string = maskNestedBraceBlocks(
                attrBlock.codeContent,
                attrBlock.maskedContent
            );
            if (INLINE_ARIA_KEY_REGEX.test(topLevel)) {
                return true;
            }
        }
        attrMatch = ATTR_OBJECT_OPEN_REGEX.exec(callBlock.maskedContent);
    }
    return false;
}

function inspectSingleInputCreation(
    code: string,
    masked: string,
    matchIndex: number,
    callBlock: BalancedBlockResult,
    tag: string,
    labels: LabelReferences
): string | null {
    const afterCallIndex: number = callBlock.endIndex + 1;
    if (hasInlineAriaLabelAttr(callBlock)) {
        return null;
    }
    if (hasChainedAriaLabel(code, masked, afterCallIndex)) {
        return null;
    }
    const stmtPrefix: StatementPrefixResult = getStatementPrefix(
        code,
        masked,
        matchIndex
    );
    const receiverMatch: RegExpExecArray | null = RECEIVER_IDENT_REGEX.exec(
        stmtPrefix.maskedPrefix
    );
    const receiverIdent: string = receiverMatch?.[1] ?? "";
    if (
        (receiverIdent !== "" && labels.labelVars.has(receiverIdent)) ||
        isChainedLabelReceiver(stmtPrefix)
    ) {
        return null;
    }
    const varMatch: RegExpExecArray | null = ASSIGNED_INPUT_VAR_REGEX.exec(
        stmtPrefix.maskedPrefix
    );
    const varName: string = varMatch?.[1] ?? "";
    if (varName === "") {
        return `unlabeled <${tag}>`;
    }
    const blockEnd: number = findEnclosingBlockEnd(masked, afterCallIndex);
    const remainingCode: string = code.slice(afterCallIndex, blockEnd);
    const remainingMasked: string = masked.slice(afterCallIndex, blockEnd);
    if (
        hasAssignedInputLabel(
            callBlock,
            remainingCode,
            remainingMasked,
            varName,
            labels.labelForIds
        )
    ) {
        return null;
    }
    return `unlabeled <${tag}> '${varName}'`;
}

function isChainedLabelReceiver(stmtPrefix: StatementPrefixResult): boolean {
    const trimmedMasked: string = stmtPrefix.maskedPrefix.trimEnd();
    if (!trimmedMasked.endsWith(")")) {
        return false;
    }
    const closeIdx: number = trimmedMasked.length - 1;
    const openIdx: number = findMatchingOpenParenBackward(
        trimmedMasked,
        closeIdx
    );
    if (openIdx === -1) {
        return false;
    }
    if (!CREATE_EL_SUFFIX_REGEX.test(trimmedMasked.slice(0, openIdx))) {
        return false;
    }
    const argsCode: string = stmtPrefix.codePrefix.slice(openIdx + 1, closeIdx);
    return readLeadingStaticString(argsCode).toLowerCase() === "label";
}

function isDivOrSpanTag(tag: string): boolean {
    const lower: string = tag.toLowerCase();
    return lower === "div" || lower === "span";
}

function isSentenceCase(label: string): boolean {
    const trimmed: string = label.trim();
    if (trimmed === "") {
        return false;
    }
    const words: string[] = trimmed.split(WHITESPACE_SPLIT_REGEX);
    const firstWord: string = (words[0] ?? "").replace(NON_ALPHA_STRIP_REGEX, "");
    if (firstWord === "") {
        return false;
    }
    if (!ALLOWED_CAPITALIZED_WORDS.has(firstWord)) {
        const firstSegments: string[] = firstWord.split("-");
        const leadSegment: string = (firstSegments[0] ?? "").replace(
            NON_ALPHA_STRIP_REGEX,
            ""
        );
        if (leadSegment === "") {
            return false;
        }
        if (!ALLOWED_CAPITALIZED_WORDS.has(leadSegment)) {
            const firstChar: string = leadSegment[0] ?? "";
            if (firstChar === "" || firstChar === firstChar.toLowerCase()) {
                return false;
            }
            const remainder: string = leadSegment.slice(1);
            if (remainder !== remainder.toLowerCase()) {
                return false;
            }
        }
        for (let i: number = 1; i < firstSegments.length; i += 1) {
            const segment: string = (firstSegments[i] ?? "").replace(
                NON_ALPHA_STRIP_REGEX,
                ""
            );
            if (segment === "" || ALLOWED_CAPITALIZED_WORDS.has(segment)) {
                continue;
            }
            if (segment !== segment.toLowerCase()) {
                return false;
            }
        }
    }

    for (let i: number = 1; i < words.length; i += 1) {
        const cleaned: string = (words[i] ?? "").replace(
            NON_ALPHA_STRIP_REGEX,
            ""
        );
        if (cleaned === "" || ALLOWED_CAPITALIZED_WORDS.has(cleaned)) {
            continue;
        }
        for (const rawSegment of cleaned.split("-")) {
            const segment: string = rawSegment.replace(
                NON_ALPHA_STRIP_REGEX,
                ""
            );
            if (segment === "" || ALLOWED_CAPITALIZED_WORDS.has(segment)) {
                continue;
            }
            if (segment !== segment.toLowerCase()) {
                return false;
            }
        }
    }
    return true;
}

function maskNestedBraceBlocks(codeContent: string, maskedContent: string): string {
    const chunks: string[] = [];
    let depth: number = 0;
    for (let i: number = 0; i < maskedContent.length; i += 1) {
        const ch: string = maskedContent[i] ?? "";
        if (ch === "{") {
            chunks.push(depth === 0 ? "{" : " ");
            depth += 1;
            continue;
        }
        if (ch === "}") {
            depth = Math.max(0, depth - 1);
            chunks.push(depth === 0 ? "}" : " ");
            continue;
        }
        chunks.push(depth === 0 ? (codeContent[i] ?? "") : " ");
    }
    return chunks.join("");
}

function readAttrObjectStringValue(
    callBlock: BalancedBlockResult,
    keyRegex: RegExp
): string {
    ATTR_OBJECT_OPEN_REGEX.lastIndex = 0;
    let attrMatch: RegExpExecArray | null = ATTR_OBJECT_OPEN_REGEX.exec(
        callBlock.maskedContent
    );
    while (attrMatch !== null) {
        const openBrace: number = attrMatch.index + attrMatch[0].length - 1;
        const attrBlock: BalancedBlockResult | null = extractBalancedBlock(
            callBlock.codeContent,
            callBlock.maskedContent,
            openBrace,
            "{",
            "}"
        );
        if (attrBlock !== null) {
            const topLevel: string = maskNestedBraceBlocks(
                attrBlock.codeContent,
                attrBlock.maskedContent
            );
            const valueMatch: RegExpExecArray | null = keyRegex.exec(topLevel);
            const value: string = readCapturedString(valueMatch);
            if (value !== "") {
                return value;
            }
        }
        attrMatch = ATTR_OBJECT_OPEN_REGEX.exec(callBlock.maskedContent);
    }
    return "";
}

function readCapturedString(
    match: RegExpExecArray | null,
    startGroup: number = 1
): string {
    if (match === null) {
        return "";
    }
    return (
        match[startGroup] ??
        match[startGroup + 1] ??
        match[startGroup + 2] ??
        ""
    );
}

function readLeadingStaticString(text: string): string {
    return readCapturedString(LEADING_STATIC_STRING_REGEX.exec(text));
}

function readTwoStaticStringArgs(args: BalancedBlockResult): [string, string] {
    let depth: number = 0;
    let commaIndex: number = -1;
    for (let i: number = 0; i < args.maskedContent.length; i += 1) {
        const ch: string = args.maskedContent[i] ?? "";
        if (ch === "(" || ch === "{" || ch === "[") {
            depth += 1;
        } else if (ch === ")" || ch === "}" || ch === "]") {
            depth = Math.max(0, depth - 1);
        } else if (ch === "," && depth === 0) {
            commaIndex = i;
            break;
        }
    }
    if (commaIndex === -1) {
        return [readLeadingStaticString(args.codeContent), ""];
    }
    return [
        readLeadingStaticString(args.codeContent.slice(0, commaIndex)),
        readLeadingStaticString(args.codeContent.slice(commaIndex + 1))
    ];
}

describe("Obsidian Plugin Linter static guard (eslint-plugin-obsidianmd)", () => {
    let cssRules: CssRulesModule | null = null;
    let rulesUtils: RulesUtilsModule | null = null;
    let sourceFiles: SourceFileEntry[] = [];
    let strippedStylesCss: string = "";

    beforeAll(async () => {
        const fsModuleName: string = "node:fs";
        const cssModulePath: string = "../scripts/rules/css.mjs";
        const utilsModulePath: string = "../scripts/rules/utils.mjs";
        const fs: NodeFsModule = (await import(fsModuleName)) as NodeFsModule;
        cssRules = (await import(cssModulePath)) as CssRulesModule;
        rulesUtils = (await import(utilsModulePath)) as RulesUtilsModule;
        sourceFiles = collectSourceFiles(fs, rulesUtils, "src");
        strippedStylesCss = rulesUtils.stripCssCommentsPreservingNewlines(
            fs.readFileSync("styles.css", "utf-8")
        );
    });

    it("loads all TypeScript source files from src/", () => {
        expect(sourceFiles.length).toBeGreaterThanOrEqual(16);
        expect(
            sourceFiles.some(
                (file: SourceFileEntry): boolean =>
                    file.relativePath === "src/sync/diff.ts"
            )
        ).toBe(true);
        expect(
            sourceFiles.some(
                (file: SourceFileEntry): boolean =>
                    file.relativePath === "src/sync/preview.ts"
            )
        ).toBe(true);
        expect(
            sourceFiles.some(
                (file: SourceFileEntry): boolean =>
                    file.relativePath === "src/sync/storage.ts"
            )
        ).toBe(true);
        expect(
            sourceFiles.some(
                (file: SourceFileEntry): boolean =>
                    file.relativePath === "src/sync/watcher.ts"
            )
        ).toBe(true);
        expect(
            sourceFiles.some(
                (file: SourceFileEntry): boolean =>
                    file.relativePath === "src/ui/conflict_modal.ts"
            )
        ).toBe(true);
        expect(
            sourceFiles.some(
                (file: SourceFileEntry): boolean =>
                    file.relativePath === "src/ui/folder_browser_modal.ts"
            )
        ).toBe(true);
        expect(
            sourceFiles.some(
                (file: SourceFileEntry): boolean =>
                    file.relativePath === "src/ui/preview_modal.ts"
            )
        ).toBe(true);
        expect(
            sourceFiles.some(
                (file: SourceFileEntry): boolean =>
                    file.relativePath === "src/ui/safety_modal.ts"
            )
        ).toBe(true);
        for (const targetFile of [
            "src/webdav/targets/nextcloud.ts",
            "src/webdav/targets/registry.ts",
            "src/webdav/targets/types.ts",
            "src/webdav/targets/webdav.ts"
        ]) {
            expect(
                sourceFiles.some(
                    (file: SourceFileEntry): boolean =>
                        file.relativePath === targetFile
                ),
                `expected ${targetFile} to be loaded`
            ).toBe(true);
        }
    });

    it("validates manifest.json against Obsidian Community Directory rules (validate-manifest)", () => {
        const manifestRecord: Record<string, unknown> = manifestJson;
        expect(typeof manifestRecord.id).toBe("string");
        expect(typeof manifestRecord.name).toBe("string");
        expect(typeof manifestRecord.version).toBe("string");
        expect(typeof manifestRecord.minAppVersion).toBe("string");
        expect(typeof manifestRecord.description).toBe("string");
        expect(typeof manifestRecord.author).toBe("string");
        expect(manifestRecord.isDesktopOnly).toBe(false);
        expect("fundingUrl" in manifestRecord).toBe(false);

        const id: string = String(manifestRecord.id);
        const name: string = String(manifestRecord.name);
        const author: string = String(manifestRecord.author);
        const description: string = String(manifestRecord.description);

        expect(id).not.toMatch(/obsidian|plugin/i);
        expect(name).not.toMatch(/obsidian|plugin/i);
        expect(author.trim().length).toBeGreaterThan(0);

        expect(description.length).toBeGreaterThan(0);
        expect(description.length).toBeLessThanOrEqual(250);
        expect(description.endsWith(".")).toBe(true);
        expect(description[0]).toBe(description[0]?.toUpperCase());
        expect(description).not.toMatch(/^this (is a )?plugin/i);
        expect(description).not.toMatch(/\b(obsidian|plugin)\b/i);
        expect(ASCII_PRINTABLE_REGEX.test(description)).toBe(true);

        if (typeof manifestRecord.authorUrl === "string") {
            const parsedUrl: URL = new URL(manifestRecord.authorUrl);
            expect(parsedUrl.protocol).toBe("https:");
            expect(parsedUrl.hostname).not.toMatch(/(^|\.)obsidian\.md$/i);
        }
    });

    it("keeps styles.css classes synchronized with src/ and verifies :focus-visible parity and diff grid widths", () => {
        expect(rulesUtils).not.toBeNull();
        expect(cssRules).not.toBeNull();
        if (rulesUtils === null || cssRules === null) {
            return;
        }
        expect(
            findDeadCssClasses(
                rulesUtils.stripCssCommentsPreservingNewlines(
                    '.vaultdav-ghost { color: var(--text-normal); }\n.vaultdav-live { content: ".vaultdav-in-content"; color: var(--text-normal); }'
                ),
                [
                    rulesUtils.stripCommentsPreservingNewlines(
                        '// .vaultdav-ghost\n/* vaultdav-ghost */\nconst cssVar = "--vaultdav-ghost";\nconst attr = "data-vaultdav-ghost";\nel.addClass("vaultdav-live");'
                    )
                ],
                cssRules
            )
        ).toEqual(["vaultdav-ghost"]);

        const cssClasses: Set<string> =
            cssRules.collectCssSelectorClasses(strippedStylesCss);
        expect(cssClasses.size).toBeGreaterThanOrEqual(69);
        expect(cssClasses.has("vaultdav-status-paused")).toBe(true);
        expect(cssClasses.has("vaultdav-conflict-modal-shell")).toBe(true);
        expect(cssClasses.has("vaultdav-conflict-modal")).toBe(true);
        expect(cssClasses.has("vaultdav-conflict-meta")).toBe(true);
        expect(cssClasses.has("vaultdav-conflict-path")).toBe(true);
        expect(cssClasses.has("vaultdav-conflict-meta-grid")).toBe(true);
        expect(cssClasses.has("vaultdav-conflict-meta-card")).toBe(true);
        expect(cssClasses.has("vaultdav-conflict-meta-label")).toBe(true);
        expect(cssClasses.has("vaultdav-conflict-meta-detail")).toBe(true);
        expect(cssClasses.has("vaultdav-conflict-section-label")).toBe(true);
        expect(cssClasses.has("vaultdav-conflict-diff")).toBe(true);
        expect(cssClasses.has("vaultdav-conflict-diff-line")).toBe(true);
        expect(cssClasses.has("vaultdav-conflict-line-num")).toBe(true);
        expect(cssClasses.has("vaultdav-conflict-line-marker")).toBe(true);
        expect(cssClasses.has("vaultdav-conflict-line-text")).toBe(true);
        expect(cssClasses.has("vaultdav-conflict-editor")).toBe(true);
        expect(cssClasses.has("vaultdav-conflict-notice")).toBe(true);
        expect(cssClasses.has("vaultdav-conflict-actions")).toBe(true);
        expect(cssClasses.has("vaultdav-safety-modal")).toBe(true);
        expect(cssClasses.has("vaultdav-safety-summary")).toBe(true);
        expect(cssClasses.has("vaultdav-safety-list")).toBe(true);
        expect(cssClasses.has("vaultdav-safety-path")).toBe(true);
        expect(cssClasses.has("vaultdav-safety-more")).toBe(true);
        expect(cssClasses.has("vaultdav-safety-actions")).toBe(true);
        expect(cssClasses.has("vaultdav-folder-browser-modal")).toBe(true);
        expect(cssClasses.has("vaultdav-folder-browser-breadcrumbs")).toBe(true);
        expect(cssClasses.has("vaultdav-folder-browser-crumb")).toBe(true);
        expect(cssClasses.has("vaultdav-folder-browser-crumb-sep")).toBe(true);
        expect(cssClasses.has("vaultdav-folder-browser-list")).toBe(true);
        expect(cssClasses.has("vaultdav-folder-browser-item")).toBe(true);
        expect(cssClasses.has("vaultdav-folder-browser-parent")).toBe(true);
        expect(cssClasses.has("vaultdav-folder-browser-status")).toBe(true);
        expect(cssClasses.has("vaultdav-folder-browser-empty")).toBe(true);
        expect(cssClasses.has("vaultdav-folder-browser-error")).toBe(true);
        expect(cssClasses.has("vaultdav-folder-browser-error-text")).toBe(true);
        expect(cssClasses.has("vaultdav-folder-browser-retry")).toBe(true);
        expect(cssClasses.has("vaultdav-folder-browser-more")).toBe(true);
        expect(cssClasses.has("vaultdav-folder-browser-actions")).toBe(true);
        expect(cssClasses.has("vaultdav-preview-modal-shell")).toBe(true);
        expect(cssClasses.has("vaultdav-preview-modal")).toBe(true);
        expect(cssClasses.has("vaultdav-preview-notice")).toBe(true);
        expect(cssClasses.has("vaultdav-preview-notice-warning")).toBe(true);
        expect(cssClasses.has("vaultdav-preview-summary")).toBe(true);
        expect(cssClasses.has("vaultdav-preview-badge")).toBe(true);
        expect(cssClasses.has("vaultdav-preview-badge-success")).toBe(true);
        expect(cssClasses.has("vaultdav-preview-badge-info")).toBe(true);
        expect(cssClasses.has("vaultdav-preview-badge-warning")).toBe(true);
        expect(cssClasses.has("vaultdav-preview-badge-danger")).toBe(true);
        expect(cssClasses.has("vaultdav-preview-badge-muted")).toBe(true);
        expect(cssClasses.has("vaultdav-preview-empty")).toBe(true);
        expect(cssClasses.has("vaultdav-preview-filters")).toBe(true);
        expect(cssClasses.has("vaultdav-preview-chip")).toBe(true);
        expect(cssClasses.has("vaultdav-preview-list")).toBe(true);
        expect(cssClasses.has("vaultdav-preview-row")).toBe(true);
        expect(cssClasses.has("vaultdav-preview-path")).toBe(true);
        expect(cssClasses.has("vaultdav-preview-meta")).toBe(true);
        expect(cssClasses.has("vaultdav-preview-pagination")).toBe(true);
        expect(cssClasses.has("vaultdav-preview-pagination-count")).toBe(true);
        expect(cssClasses.has("vaultdav-preview-more-btn")).toBe(true);
        expect(cssClasses.has("vaultdav-preview-actions")).toBe(true);

        const deadClasses: string[] = findDeadCssClasses(
            strippedStylesCss,
            sourceFiles.map(
                (file: SourceFileEntry): string => file.scanned.codeText
            ),
            cssRules
        );
        expect(
            deadClasses,
            `styles.css defines dead class(es) not referenced in non-comment src/: ${deadClasses.join(", ")}`
        ).toEqual([]);

        const liveCssErrors: string[] = [];
        cssRules.checkCssRules(".", liveCssErrors);
        expect(
            liveCssErrors,
            `styles.css failed CSS scoping and :focus-visible parity checks: ${liveCssErrors.join("; ")}`
        ).toEqual([]);
        const shadowResetRules: CssRuleBlock[] = cssRules
            .extractCssRuleBlocks(strippedStylesCss)
            .filter((rule: CssRuleBlock): boolean =>
                BOX_SHADOW_NONE_DECL_REGEX.test(rule.body)
            );
        expect(shadowResetRules.length).toBeGreaterThanOrEqual(3);

        const minLineNumCh: number = String(MAX_DIFF_LINES).length;
        const diffGridMatch: RegExpExecArray | null =
            CSS_CONFLICT_DIFF_GRID_REGEX.exec(strippedStylesCss);
        expect(
            diffGridMatch,
            "styles.css must define .vaultdav-conflict-diff-line line-number ch columns"
        ).not.toBeNull();
        expect(
            Number.parseFloat(diffGridMatch?.[1] ?? "0"),
            `local line-number column must fit ${MAX_DIFF_LINES} (>= ${minLineNumCh}ch)`
        ).toBeGreaterThanOrEqual(minLineNumCh);
        expect(
            Number.parseFloat(diffGridMatch?.[2] ?? "0"),
            `remote line-number column must fit ${MAX_DIFF_LINES} (>= ${minLineNumCh}ch)`
        ).toBeGreaterThanOrEqual(minLineNumCh);
    });

    it("protects sync log cards against flex shrink overflow, mobile button specificity overrides, and fixed run-list height caps", () => {
        expect(cssRules).not.toBeNull();
        if (cssRules === null) {
            return;
        }
        const rules: CssRuleBlock[] =
            cssRules.extractCssRuleBlocks(strippedStylesCss);

        const hasDeclaration = (
            selectorNeedle: string,
            declarationRegex: RegExp
        ): boolean =>
            rules.some(
                (rule: CssRuleBlock): boolean =>
                    rule.selector.includes(selectorNeedle) &&
                    declarationRegex.test(rule.body)
            );

        expect(
            hasDeclaration(
                '.vaultdav-log-run-item[type="button"]',
                /\bflex-shrink\s*:\s*0\b/
            ),
            '.vaultdav-log-run-item[type="button"] must set flex-shrink: 0 so coarse-pointer min-height never squashes cards'
        ).toBe(true);
        expect(
            hasDeclaration(
                '.vaultdav-log-run-item[type="button"]',
                /\bheight\s*:\s*auto\b/
            ),
            '.vaultdav-log-run-item[type="button"] must set height: auto at >= (0,2,0) specificity to beat Obsidian mobile button rules'
        ).toBe(true);
        expect(
            hasDeclaration(
                '.vaultdav-log-chip[type="button"]',
                /\bheight\s*:\s*auto\b/
            ),
            '.vaultdav-log-chip[type="button"] must set height: auto at >= (0,2,0) specificity'
        ).toBe(true);
        expect(
            hasDeclaration(
                '.vaultdav-log-mini-btn[type="button"]',
                /\bheight\s*:\s*auto\b/
            ),
            '.vaultdav-log-mini-btn[type="button"] must set height: auto at >= (0,2,0) specificity'
        ).toBe(true);
        expect(
            hasDeclaration(
                '.vaultdav-log-path-link[type="button"]',
                /\bheight\s*:\s*auto\b/
            ),
            '.vaultdav-log-path-link[type="button"] must set height: auto at >= (0,2,0) specificity'
        ).toBe(true);
        expect(
            hasDeclaration(".vaultdav-log-date-group", /\bflex-shrink\s*:\s*0\b/),
            ".vaultdav-log-date-group must set flex-shrink: 0"
        ).toBe(true);
        expect(
            hasDeclaration(".vaultdav-log-event-row", /\bflex-shrink\s*:\s*0\b/),
            ".vaultdav-log-event-row must set flex-shrink: 0"
        ).toBe(true);
        expect(
            hasDeclaration(
                ".vaultdav-log-conflict-item",
                /\bflex-shrink\s*:\s*0\b/
            ),
            ".vaultdav-log-conflict-item must set flex-shrink: 0"
        ).toBe(true);
        expect(
            hasDeclaration(".vaultdav-preview-row", /\bflex-shrink\s*:\s*0\b/),
            ".vaultdav-preview-row must set flex-shrink: 0"
        ).toBe(true);
        expect(
            hasDeclaration(
                '.vaultdav-preview-chip[type="button"]',
                /\bheight\s*:\s*auto\b/
            ),
            '.vaultdav-preview-chip[type="button"] must set height: auto at >= (0,2,0) specificity'
        ).toBe(true);
        expect(
            hasDeclaration(
                '.vaultdav-preview-more-btn[type="button"]',
                /\bheight\s*:\s*auto\b/
            ),
            '.vaultdav-preview-more-btn[type="button"] must set height: auto at >= (0,2,0) specificity'
        ).toBe(true);

        expect(
            hasDeclaration(".vaultdav-log-workspace", /\bflex\s*:\s*1\s+1\s+0\b/),
            ".vaultdav-log-workspace must grow to fill remaining pane height"
        ).toBe(true);
        expect(
            hasDeclaration(".vaultdav-log-run-list", /\bflex\s*:\s*1\s+1\s+auto\b/),
            ".vaultdav-log-run-list must expand flexibly within the history section"
        ).toBe(true);
        expect(
            hasDeclaration(".vaultdav-log-run-list", /\bmax-height\s*:/),
            ".vaultdav-log-run-list must not cap height with a fixed max-height"
        ).toBe(false);
        expect(
            hasDeclaration(
                ".vaultdav-log-history-section",
                /\bflex\s*:\s*0\s+1\s+auto\b/
            ),
            ".vaultdav-log-history-section must size to content and shrink smoothly when details or conflicts take space"
        ).toBe(true);
        expect(
            hasDeclaration(
                ".vaultdav-log-history-section.is-has-runs",
                /\bmin-height\s*:\s*224px\b/
            ),
            ".vaultdav-log-history-section.is-has-runs must preserve narrow-container min-height without :has()"
        ).toBe(true);
        expect(
            hasDeclaration(
                ".vaultdav-log-history-section.is-has-multi-runs",
                /\bmin-height\s*:\s*296px\b/
            ),
            ".vaultdav-log-history-section.is-has-multi-runs must preserve multi-run min-height without :has()"
        ).toBe(true);
        expect(
            hasDeclaration(
                ".vaultdav-log-history-section.is-has-pagination",
                /\bmin-height\s*:\s*344px\b/
            ),
            ".vaultdav-log-history-section.is-has-pagination must preserve paginated min-height without :has()"
        ).toBe(true);
        expect(
            hasDeclaration(
                ".vaultdav-log-workspace-grid.is-has-runs",
                /\bmin-height\s*:\s*260px\b/
            ),
            ".vaultdav-log-workspace-grid.is-has-runs must preserve wide-grid min-height without :has()"
        ).toBe(true);
        expect(
            hasDeclaration(
                ".vaultdav-log-workspace-grid.is-has-multi-events",
                /\bmin-height\s*:\s*352px\b/
            ),
            ".vaultdav-log-workspace-grid.is-has-multi-events must preserve wide-grid multi-event min-height without :has()"
        ).toBe(true);

        const coarseMediaIndex: number = strippedStylesCss.indexOf(
            "@media (pointer: coarse)"
        );
        expect(coarseMediaIndex).toBeGreaterThan(-1);
        const coarseMediaCss: string = strippedStylesCss.slice(coarseMediaIndex);
        expect(coarseMediaCss).toContain('.vaultdav-log-run-item[type="button"]');
        expect(coarseMediaCss).toContain('.vaultdav-log-chip[type="button"]');
        expect(coarseMediaCss).toContain('.vaultdav-log-mini-btn[type="button"]');
        expect(coarseMediaCss).toContain('.vaultdav-log-path-link[type="button"]');
        expect(coarseMediaCss).toContain('.vaultdav-preview-chip[type="button"]');
        expect(coarseMediaCss).toContain(
            '.vaultdav-preview-more-btn[type="button"]'
        );
        expect(coarseMediaCss).toContain(".vaultdav-preview-actions button");
    });

    it("enforces accessible labels on UI inputs and native button click handlers across src/", () => {
        expect(rulesUtils).not.toBeNull();
        if (rulesUtils === null) {
            return;
        }
        const scan = (src: string): ExtractedJsResult =>
            rulesUtils!.extractJsCommentsAndCode(src);

        expect(
            findClickableNonButtonTargets(
                scan(
                    'const row = el.createDiv({ cls: "vaultdav-x" });\nrow.addEventListener("click", fn);'
                )
            )
        ).toEqual(["row"]);
        expect(
            findClickableNonButtonTargets(
                scan(
                    'const row = el.createDiv({ cls: "vaultdav-x" });\nthis.registerDomEvent(row, "click", fn);'
                )
            )
        ).toEqual(["row"]);
        expect(
            findClickableNonButtonTargets(
                scan(
                    'const row = el.createDiv({ cls: "vaultdav-x" });\nrow.onClickEvent(fn);'
                )
            )
        ).toEqual(["row"]);
        expect(
            findClickableNonButtonTargets(
                scan(
                    'this.rowEl = el.createDiv({ cls: "vaultdav-x" });\nthis.rowEl.addEventListener("click", fn);'
                )
            )
        ).toEqual(["this.rowEl"]);
        expect(
            findClickableNonButtonTargets(
                scan(
                    'el.createSpan({ cls: "vaultdav-x" }).addEventListener("click", fn);'
                )
            )
        ).toEqual(["chained div/span click listener"]);
        expect(
            findClickableNonButtonTargets(
                scan(
                    'el.createEl(`div`, { cls: "vaultdav-x" }).onClickEvent(fn);'
                )
            )
        ).toEqual(["chained div/span click listener"]);
        expect(
            findClickableNonButtonTargets(
                scan(
                    'const row = el.createDiv({ cls: "vaultdav-x" });\n// row.addEventListener("click", fn);\nconst msg = \'row.addEventListener("click", fn)\';'
                )
            )
        ).toEqual([]);
        expect(
            findClickableNonButtonTargets(
                scan(
                    'const btn = el.createEl("button", { cls: "vaultdav-x" });\nbtn.addEventListener("click", fn);'
                )
            )
        ).toEqual([]);

        expect(
            findUnlabeledInputElements(
                scan(
                    [
                        'el.createEl("label", { text: "Name; (foo)" }).createEl("input", { cls: "vaultdav-x" });',
                        'el.createEl("input").setAttr("data-x", "a;b").setAttr("aria-label", "Search");'
                    ].join("\n")
                )
            )
        ).toEqual([]);
        expect(
            findUnlabeledInputElements(
                scan(
                    [
                        'const inp = el.createEl("input", { cls: "vaultdav-x" });',
                        'const fake = \'inp.setAttribute("aria-label", "Fake")\';',
                        "void fake;"
                    ].join("\n")
                )
            )
        ).toEqual(["unlabeled <input> 'inp'"]);
        expect(
            findUnlabeledInputElements(
                scan(
                    [
                        'const lbl = el.createEl("label", { text: "Wrap" });',
                        'const fake = \'lbl.htmlFor = "field-id"\';',
                        'const inp = el.createEl("input", { attr: { id: "field-id" } });',
                        "void lbl; void fake; void inp;"
                    ].join("\n")
                )
            )
        ).toEqual(["unlabeled <input> 'inp'"]);
        expect(
            findUnlabeledInputElements(
                scan(
                    [
                        'const btnA = el.createEl("button", { text: "Go" });',
                        'btnA.setAttribute("aria-label", "Go now");',
                        'const btnB = el.createEl("button", { text: "Stop" });',
                        'btnB.setAttribute("aria-label", "Stop now");',
                        'const search = el.createEl("input", { cls: "vaultdav-x" });'
                    ].join("\n")
                )
            )
        ).toEqual(["unlabeled <input> 'search'"]);
        expect(
            findUnlabeledInputElements(
                scan(
                    [
                        'const btn = el.createEl("button", { text: "Go" });',
                        'btn.setAttribute("aria-label", "Go now");',
                        'el.createEl("textarea", { cls: "vaultdav-x" });'
                    ].join("\n")
                )
            )
        ).toEqual(["unlabeled <textarea>"]);
        expect(
            findUnlabeledInputElements(
                scan(
                    [
                        "function first() {",
                        '    const input = el.createEl("input", { cls: "vaultdav-x" });',
                        '    input.setAttribute("aria-label", "First");',
                        "}",
                        "function second() {",
                        '    const input = el.createEl("input", { cls: "vaultdav-x" });',
                        '    // input.setAttribute("aria-label", "Commented out");',
                        "}"
                    ].join("\n")
                )
            )
        ).toEqual(["unlabeled <input> 'input'"]);
        expect(
            findUnlabeledInputElements(
                scan(
                    [
                        'el.createEl("input", { attr: { "aria-label": "Inline" } });',
                        'const area = el.createEl("textarea", { cls: "vaultdav-x" });',
                        'area.setAttribute("aria-label", "Area");',
                        'const lbl = el.createEl("label", { text: "Wrap" });',
                        'lbl.createEl("input", { cls: "vaultdav-x" });',
                        'el.createEl("label", { attr: { for: "field-id" }, text: "For" });',
                        'const linked = el.createEl("input", { attr: { id: "field-id" } });',
                        "void linked;"
                    ].join("\n")
                )
            )
        ).toEqual([]);

        const uiUtilsFile: SourceFileEntry | undefined = sourceFiles.find(
            (file: SourceFileEntry): boolean =>
                file.relativePath === "src/ui/ui_utils.ts"
        );
        expect(uiUtilsFile).toBeDefined();
        const uiUtilsScanned: ExtractedJsResult = uiUtilsFile!.scanned;
        const configureMatch: RegExpExecArray | null =
            CONFIGURE_SEARCH_INPUT_BODY_REGEX.exec(uiUtilsScanned.maskedCodeText);
        expect(configureMatch).not.toBeNull();
        const configureParam: string = configureMatch?.[1] ?? "";
        const configureBlock: BalancedBlockResult | null =
            configureMatch !== null
                ? extractBalancedBlock(
                      uiUtilsScanned.codeText,
                      uiUtilsScanned.maskedCodeText,
                      configureMatch.index + configureMatch[0].length - 1,
                      "{",
                      "}"
                  )
                : null;
        expect(configureBlock).not.toBeNull();
        expect(
            new RegExp(
                `\\b${configureParam}\\.setAttribute\\(\\s*["']aria-label["']\\s*,`
            ).test(configureBlock?.codeContent ?? ""),
            "configureSearchInput must set aria-label on its input parameter"
        ).toBe(true);

        for (const file of sourceFiles) {
            expect(
                findUnlabeledInputElements(file.scanned),
                `${file.relativePath} contains unlabeled <input> or <textarea> elements`
            ).toEqual([]);
            expect(
                findClickableNonButtonTargets(file.scanned),
                `${file.relativePath} must attach click listeners to native <button> elements rather than div/span`
            ).toEqual([]);
        }
    });

    it("prohibits manual HTML heading elements and problematic settings headings (settings-tab/*)", () => {
        expect(rulesUtils).not.toBeNull();
        if (rulesUtils === null) {
            return;
        }
        const scan = (src: string): ExtractedJsResult =>
            rulesUtils!.extractJsCommentsAndCode(src);

        expect(
            findManualHeadingCalls(scan('el.createEl("H2", { text: "Title" })'))
        ).toBe(true);
        expect(
            findManualHeadingCalls(scan("el.createEl(`h2`, { text: 'Title' })"))
        ).toBe(true);
        expect(
            findManualHeadingCalls(
                scan('// el.createEl("h2")\nconst note = \'el.createEl("H2")\';')
            )
        ).toBe(false);
        const zeroArgHeadings: string[] = extractHeadingLiterals(
            scan('new Setting(el).setName("General settings").setHeading();')
        );
        expect(zeroArgHeadings).toEqual(["General settings"]);
        expect(PROBLEMATIC_HEADING_REGEX.test(zeroArgHeadings[0] ?? "")).toBe(
            true
        );
        expect(
            extractHeadingLiterals(
                scan(
                    'new Setting(el)\n    .setName("VaultDAV options")\n    .setHeading();'
                )
            )
        ).toEqual(["VaultDAV options"]);
        expect(
            DIRECT_CALL_SET_HEADING_REGEX.test(
                '        createSettingGroup(containerEl)\n            .setHeading("Advanced sync")'
            )
        ).toBe(true);
        expect(
            DIRECT_CALL_SET_HEADING_REGEX.test(
                "        new Setting(containerEl).setName(text).setHeading();"
            )
        ).toBe(false);
        expect(
            DIRECT_CALL_SET_HEADING_REGEX.test(
                '        advancedGroup\n            .setHeading("Advanced sync")'
            )
        ).toBe(false);

        for (const file of sourceFiles) {
            expect(
                findManualHeadingCalls(file.scanned),
                `${file.relativePath} must not create manual h1-h6 elements`
            ).toBe(false);
            expect(
                DIRECT_CALL_SET_HEADING_REGEX.test(file.scanned.maskedCodeText),
                `${file.relativePath} must not chain .setHeading() directly on a function call`
            ).toBe(false);
            for (const heading of extractHeadingLiterals(file.scanned)) {
                expect(
                    PROBLEMATIC_HEADING_REGEX.test(heading),
                    `${file.relativePath} contains problematic settings heading: "${heading}"`
                ).toBe(false);
            }
        }
    });

    it("enforces Obsidian 1.13.2 declarative settings without pre-1.13.2 fallbacks and stores secrets outside data.json", () => {
        const settingsFile: SourceFileEntry | undefined = sourceFiles.find(
            (file: SourceFileEntry): boolean => file.relativePath === "src/settings.ts"
        );
        const settingsDefinitionsFile: SourceFileEntry | undefined = sourceFiles.find(
            (file: SourceFileEntry): boolean =>
                file.relativePath === "src/settings_definitions.ts"
        );
        const settingsControlsFile: SourceFileEntry | undefined = sourceFiles.find(
            (file: SourceFileEntry): boolean =>
                file.relativePath === "src/settings_controls.ts"
        );
        const mainFile: SourceFileEntry | undefined = sourceFiles.find(
            (file: SourceFileEntry): boolean => file.relativePath === "src/main.ts"
        );
        const typesFile: SourceFileEntry | undefined = sourceFiles.find(
            (file: SourceFileEntry): boolean => file.relativePath === "src/types.ts"
        );
        const engineFile: SourceFileEntry | undefined = sourceFiles.find(
            (file: SourceFileEntry): boolean =>
                file.relativePath === "src/sync/engine.ts"
        );
        const localFsFile: SourceFileEntry | undefined = sourceFiles.find(
            (file: SourceFileEntry): boolean =>
                file.relativePath === "src/sync/local_fs.ts"
        );
        const utilitiesFile: SourceFileEntry | undefined = sourceFiles.find(
            (file: SourceFileEntry): boolean =>
                file.relativePath === "src/utilities.ts"
        );
        expect(settingsFile).toBeDefined();
        expect(settingsDefinitionsFile).toBeDefined();
        expect(settingsControlsFile).toBeDefined();
        expect(mainFile).toBeDefined();
        expect(typesFile).toBeDefined();
        expect(engineFile).toBeDefined();
        expect(localFsFile).toBeDefined();
        expect(utilitiesFile).toBeDefined();
        const settingsContent: string = settingsFile?.content ?? "";
        const settingsDefinitionsContent: string =
            settingsDefinitionsFile?.content ?? "";
        const settingsControlsContent: string =
            settingsControlsFile?.content ?? "";
        const declarativeSettingsContent: string = `${settingsContent}\n${settingsDefinitionsContent}`;
        const allSettingsUiContent: string = `${declarativeSettingsContent}\n${settingsControlsContent}`;
        const mainContent: string = mainFile?.content ?? "";
        const typesContent: string = typesFile?.content ?? "";
        const engineContent: string = engineFile?.content ?? "";
        const localFsContent: string = localFsFile?.content ?? "";
        const utilitiesContent: string = utilitiesFile?.content ?? "";

        expect(manifestJson.minAppVersion).toBe("1.13.2");
        expect(settingsContent).toContain(
            "public getSettingDefinitions(): SettingDefinitionItem[]"
        );
        expect(declarativeSettingsContent).toContain('type: "secret"');
        expect(declarativeSettingsContent).toContain('type: "textarea"');
        expect(allSettingsUiContent).not.toContain("public display(");
        expect(allSettingsUiContent).not.toContain("super.getSettingDefinitions");
        expect(allSettingsUiContent).not.toContain("this.display()");
        expect(allSettingsUiContent).not.toContain("SecretComponent");
        expect(allSettingsUiContent).not.toContain("SettingGroup");
        expect(allSettingsUiContent).not.toContain("requireApiVersion");
        expect(allSettingsUiContent).not.toMatch(
            /inputEl\.type\s*=\s*["']password["']/
        );
        expect(mainContent).toContain("secretStorage");
        expect(mainContent).toContain("fileManager");
        expect(mainContent).not.toContain("requireApiVersion");
        expect(engineContent).toContain("trashFile");
        expect(engineContent).toContain("renameFile");
        expect(engineContent).not.toContain("requireApiVersion");
        expect(localFsContent).toContain("renameFile");
        expect(localFsContent).not.toContain("vault.rename(");
        expect(utilitiesContent).toContain("formatSkippedPathForLog");
        expect(utilitiesContent).toContain("inspectInvalidWebDavHref");

        const settingsInterfaceMatch: RegExpExecArray | null =
            /export interface VaultDavSettings\s*\{([\s\S]*?)\}/.exec(typesContent);
        expect(settingsInterfaceMatch).not.toBeNull();
        const settingsInterfaceBody: string = settingsInterfaceMatch?.[1] ?? "";
        expect(settingsInterfaceBody).toContain("appPasswordSecret: string;");
        expect(settingsInterfaceBody).not.toMatch(/\bappPassword\s*:/);
    });

    it("enforces command ID, command name, and no-default-hotkeys rules (commands/*)", () => {
        expect(rulesUtils).not.toBeNull();
        if (rulesUtils === null) {
            return;
        }
        const nestedSafeCommands: CommandMetadata[] = extractAddCommandBlocks(
            rulesUtils.extractJsCommentsAndCode(
                [
                    "this.addCommand({",
                    "    callback: () => {",
                    '        const note = "})"; // })',
                    '        helper({ a: 1, id: "vaultdav-inner", name: "VaultDAV Inner" });',
                    "    },",
                    '    id: "sync-now",',
                    '    name: "Synchronize now"',
                    "});"
                ].join("\n")
            )
        );
        expect(nestedSafeCommands).toEqual([
            {
                commandId: "sync-now",
                commandName: "Synchronize now",
                hasHotkeys: false
            }
        ]);
        const nestedBadCommands: CommandMetadata[] = extractAddCommandBlocks(
            rulesUtils.extractJsCommentsAndCode(
                [
                    "this.addCommand({",
                    "    callback: () => {",
                    "        helper({ a: 1 });",
                    "    },",
                    '    hotkeys: [{ key: "S", modifiers: ["Mod"] }],',
                    '    id: "vaultdav-sync",',
                    '    name: "VaultDAV Sync"',
                    "});"
                ].join("\n")
            )
        );
        expect(nestedBadCommands).toEqual([
            {
                commandId: "vaultdav-sync",
                commandName: "VaultDAV Sync",
                hasHotkeys: true
            }
        ]);

        const commandIds: string[] = [];
        for (const file of sourceFiles) {
            const commands: CommandMetadata[] = extractAddCommandBlocks(
                file.scanned
            );
            for (const command of commands) {
                commandIds.push(command.commandId);
                expect(
                    command.commandId.toLowerCase().includes("vaultdav"),
                    `${file.relativePath} command id "${command.commandId}" must not contain plugin id`
                ).toBe(false);
                expect(
                    command.commandName.toLowerCase().includes("vaultdav"),
                    `${file.relativePath} command name "${command.commandName}" must not contain plugin name`
                ).toBe(false);
                expect(
                    command.hasHotkeys,
                    `${file.relativePath} command "${command.commandId}" must not define default hotkeys`
                ).toBe(false);
            }
        }
        expect(commandIds).toContain("toggle-pause-auto-sync");
        expect(commandIds).toContain("resolve-active-conflicts");
        expect(commandIds).toContain("force-full-scan");
        expect(commandIds).toContain("reset-sync-index");
        expect(commandIds).toContain("preview-sync");
    });

    it("enforces strict Obsidian Sentence case on UI literals (ui/sentence-case)", () => {
        expect(rulesUtils).not.toBeNull();
        if (rulesUtils === null) {
            return;
        }
        expect(isSentenceCase("Server URL")).toBe(true);
        expect(isSentenceCase("App password")).toBe(true);
        expect(isSentenceCase("Remote base directory")).toBe(true);
        expect(isSentenceCase("Test connection")).toBe(true);
        expect(isSentenceCase("Testing...")).toBe(true);
        expect(isSentenceCase("Synchronize with Nextcloud")).toBe(true);
        expect(
            isSentenceCase("Nextcloud app password for HTTP basic authentication.")
        ).toBe(true);
        expect(
            isSentenceCase(
                "Configure server URL, username, and app password first."
            )
        ).toBe(true);
        expect(isSentenceCase("Can't connect to server.")).toBe(true);
        expect(isSentenceCase("Real-time sync")).toBe(true);
        expect(isSentenceCase("App Password")).toBe(false);
        expect(isSentenceCase("Remote Base Directory")).toBe(false);
        expect(isSentenceCase("Sync Interval")).toBe(false);
        expect(isSentenceCase("Conflict Strategy")).toBe(false);
        expect(isSentenceCase("Test Connection")).toBe(false);
        expect(isSentenceCase("VaultDAV: Synchronize now")).toBe(false);
        expect(isSentenceCase("Open VaultDAV log")).toBe(false);
        expect(
            isSentenceCase("Nextcloud app password for HTTP Basic authentication.")
        ).toBe(false);
        expect(
            isSentenceCase(
                "Configure Server URL, Username, and App Password first."
            )
        ).toBe(false);
        expect(isSentenceCase("SYNC now")).toBe(false);
        expect(isSentenceCase("VaultDAV sync")).toBe(false);
        expect(isSentenceCase("ALLCAPS heading")).toBe(false);
        expect(isSentenceCase("Sync with nextCloud")).toBe(false);
        expect(isSentenceCase("Enable autoSync")).toBe(false);
        expect(isSentenceCase("Enable auto-Sync")).toBe(false);
        expect(isSentenceCase("Can't Connect To Server.")).toBe(false);

        const syntheticDefsBody: BalancedBlockResult | null =
            extractSettingDefinitionsBody(
                rulesUtils.extractJsCommentsAndCode(
                    [
                        "class DemoTab {",
                        "    public getSettingDefinitions() {",
                        "        return [{",
                        "            control: {",
                        '                options: { a: "Keep Both Now", b: "Newest wins", c: `Can\'t Sync Now` },',
                        '                placeholder: "Enter Server URL"',
                        "            }",
                        "        }];",
                        "    }",
                        "}"
                    ].join("\n")
                )
            );
        expect(syntheticDefsBody).not.toBeNull();
        if (syntheticDefsBody !== null) {
            expect(extractSettingOptionLabels(syntheticDefsBody)).toEqual([
                "Keep Both Now",
                "Newest wins",
                "Can't Sync Now"
            ]);
            expect(isSentenceCase("Keep Both Now")).toBe(false);
            expect(extractSettingPlaceholders(syntheticDefsBody)).toEqual([
                "Enter Server URL"
            ]);
            expect(isSentenceCase("Enter Server URL")).toBe(false);
        }
        NEW_NOTICE_LITERAL_REGEX.lastIndex = 0;
        const badNoticeMatch: RegExpExecArray | null =
            NEW_NOTICE_LITERAL_REGEX.exec('new Notice("Sync Failed Now.");');
        expect(readCapturedString(badNoticeMatch)).toBe("Sync Failed Now.");
        expect(isSentenceCase(readCapturedString(badNoticeMatch))).toBe(false);
        NEW_NOTICE_LITERAL_REGEX.lastIndex = 0;
        const apostropheMatch: RegExpExecArray | null =
            NEW_NOTICE_LITERAL_REGEX.exec(
                'new Notice("Can\'t Connect To Server.");'
            );
        expect(readCapturedString(apostropheMatch)).toBe(
            "Can't Connect To Server."
        );
        NEW_NOTICE_LITERAL_REGEX.lastIndex = 0;
        const templateNoticeMatch: RegExpExecArray | null =
            NEW_NOTICE_LITERAL_REGEX.exec("new Notice(`Sync Failed Now.`);");
        expect(readCapturedString(templateNoticeMatch)).toBe("Sync Failed Now.");

        const uiLiteralRegexes: ReadonlyArray<RegExp> = [
            ADD_RIBBON_ICON_REGEX,
            CONFLICT_MODAL_DEFAULT_LABEL_REGEX,
            LOG_NOTIFY_REGEX,
            NEW_NOTICE_LITERAL_REGEX,
            OPEN_EXTERNAL_URL_NOTICE_REGEX,
            REPORT_PROGRESS_REGEX,
            SET_BUTTON_TEXT_REGEX,
            SET_DESC_REGEX,
            SET_HEADING_REGEX,
            SET_NAME_REGEX,
            SET_TITLE_REGEX,
            SETTING_DEF_DESC_REGEX,
            SETTING_DEF_HEADING_REGEX,
            SETTING_DEF_NAME_REGEX
        ];
        const uiExpressionRegexes: ReadonlyArray<RegExp> = [
            CONFLICT_MODAL_CONTEXT_LABEL_EXPR_REGEX,
            CREATE_BUTTON_TEXT_EXPR_REGEX
        ];
        const extractedLiterals: string[] = [];
        for (const file of sourceFiles) {
            const strippedSource: string = file.scanned.codeText;
            for (const command of extractAddCommandBlocks(file.scanned)) {
                if (command.commandName !== "") {
                    extractedLiterals.push(command.commandName);
                    expect(
                        isSentenceCase(command.commandName),
                        `${file.relativePath} contains non-Sentence-case command name: "${command.commandName}"`
                    ).toBe(true);
                }
            }
            const defsBody: BalancedBlockResult | null =
                extractSettingDefinitionsBody(file.scanned);
            if (defsBody !== null) {
                for (const optionLabel of extractSettingOptionLabels(defsBody)) {
                    extractedLiterals.push(optionLabel);
                    expect(
                        isSentenceCase(optionLabel),
                        `${file.relativePath} contains non-Sentence-case dropdown option: "${optionLabel}"`
                    ).toBe(true);
                }
                for (const defPlaceholder of extractSettingPlaceholders(
                    defsBody
                )) {
                    extractedLiterals.push(defPlaceholder);
                    expect(
                        isSentenceCase(defPlaceholder),
                        `${file.relativePath} contains non-Sentence-case setting placeholder: "${defPlaceholder}"`
                    ).toBe(true);
                }
            }
            for (const regex of uiLiteralRegexes) {
                regex.lastIndex = 0;
                let match: RegExpExecArray | null = regex.exec(strippedSource);
                while (match !== null) {
                    const literal: string = readCapturedString(match);
                    extractedLiterals.push(literal);
                    expect(
                        isSentenceCase(literal),
                        `${file.relativePath} contains non-Sentence-case UI literal: "${literal}"`
                    ).toBe(true);
                    match = regex.exec(strippedSource);
                }
            }
            for (const exprRegex of uiExpressionRegexes) {
                exprRegex.lastIndex = 0;
                let exprMatch: RegExpExecArray | null =
                    exprRegex.exec(strippedSource);
                while (exprMatch !== null) {
                    const expression: string = exprMatch[1] ?? "";
                    QUOTED_STRING_LITERAL_REGEX.lastIndex = 0;
                    let literalMatch: RegExpExecArray | null =
                        QUOTED_STRING_LITERAL_REGEX.exec(expression);
                    while (literalMatch !== null) {
                        const literal: string = readCapturedString(literalMatch);
                        extractedLiterals.push(literal);
                        expect(
                            isSentenceCase(literal),
                            `${file.relativePath} contains non-Sentence-case UI literal: "${literal}"`
                        ).toBe(true);
                        literalMatch =
                            QUOTED_STRING_LITERAL_REGEX.exec(expression);
                    }
                    exprMatch = exprRegex.exec(strippedSource);
                }
            }
            SET_PLACEHOLDER_REGEX.lastIndex = 0;
            let placeholderMatch: RegExpExecArray | null =
                SET_PLACEHOLDER_REGEX.exec(strippedSource);
            while (placeholderMatch !== null) {
                const placeholder: string =
                    readCapturedString(placeholderMatch);
                if (!PLACEHOLDER_SKIP_REGEX.test(placeholder)) {
                    extractedLiterals.push(placeholder);
                    expect(
                        isSentenceCase(placeholder),
                        `${file.relativePath} contains non-Sentence-case placeholder: "${placeholder}"`
                    ).toBe(true);
                }
                placeholderMatch = SET_PLACEHOLDER_REGEX.exec(strippedSource);
            }
        }
        expect(extractedLiterals).toContain("Ask me (visual diff)");
        expect(extractedLiterals).toContain("Keep both (create conflict copy)");
        expect(extractedLiterals).toContain("Newest wins");
        expect(extractedLiterals).toContain("Assets/**\\n*.pdf");
        expect(extractedLiterals).toContain("Synchronize with Nextcloud");
        expect(extractedLiterals).toContain("Synchronize now");
        expect(extractedLiterals).toContain("Open sync log");
        expect(extractedLiterals).toContain("Cancel synchronization");
        expect(extractedLiterals).toContain(
            "No synchronization is currently in progress."
        );
        expect(extractedLiterals).toContain("Sync cancelled.");
        expect(extractedLiterals).toContain("Sync log retention");
        expect(extractedLiterals).toContain(
            "Days to retain local sync history (1 to 365)."
        );
        expect(extractedLiterals).toContain("Test Nextcloud WebDAV connection");
        expect(extractedLiterals).toContain(
            "Configure server URL, username, and app password first."
        );
        expect(extractedLiterals).toContain(
            "Select or create a secret for your Nextcloud app password."
        );
        expect(extractedLiterals).toContain(
            "Obsidian 1.13.2 or newer is required for secure password storage."
        );
        expect(extractedLiterals).toContain(
            "App password secret was not found in secret storage."
        );
        expect(extractedLiterals).toContain("Resolved WebDAV URL");
        expect(extractedLiterals).toContain("Real-time sync");
        expect(extractedLiterals).toContain(
            "Automatically sync local file changes shortly after editing (disabled by default; paused in download-only mode)."
        );
        expect(extractedLiterals).toContain("Real-time debounce delay");
        expect(extractedLiterals).toContain(
            "Seconds to wait after the last local edit before syncing changes (1 to 300)."
        );
        expect(extractedLiterals).toContain("Sync on startup");
        expect(extractedLiterals).toContain(
            "Run an automatic sync shortly after opening the vault (disabled by default)."
        );
        expect(extractedLiterals).toContain("Startup sync delay");
        expect(extractedLiterals).toContain(
            "Seconds to wait after vault layout loads before running startup sync (0 to 300)."
        );
        expect(extractedLiterals).toContain("Sync on app resume");
        expect(extractedLiterals).toContain(
            "Run an automatic sync when returning to the app after the cooldown elapses (disabled by default)."
        );
        expect(extractedLiterals).toContain("Resume sync cooldown");
        expect(extractedLiterals).toContain(
            "Minimum seconds between the previous sync and a resume-triggered sync (15 to 3600)."
        );
        expect(extractedLiterals).toContain("Sync when back online");
        expect(extractedLiterals).toContain(
            "Run an automatic sync shortly after the device regains network connectivity (disabled by default)."
        );
        expect(extractedLiterals).toContain("Ignore patterns");
        expect(extractedLiterals).toContain(
            "Newline-separated glob patterns or folder paths to exclude from synchronization on this device (for example, assets/** or *.pdf; also reads an optional vault-root .vaultdavignore file)."
        );
        expect(extractedLiterals).toContain("Maximum file size");
        expect(extractedLiterals).toContain(
            "Skip syncing files larger than this size in MB on this device (0 for no limit)."
        );
        expect(extractedLiterals).toContain("Mass deletion file threshold");
        expect(extractedLiterals).toContain(
            "Warn before deleting at least this many files in a single sync (0 to disable)."
        );
        expect(extractedLiterals).toContain(
            "Mass deletion percentage threshold"
        );
        expect(extractedLiterals).toContain(
            "Warn before deleting at least this percentage of tracked files in a single sync (0 to disable)."
        );
        expect(extractedLiterals).toContain("Confirm mass deletion");
        expect(extractedLiterals).toContain("Cancel");
        expect(extractedLiterals).toContain("Delete files");
        expect(extractedLiterals).toContain("Resolve conflict");
        expect(extractedLiterals).toContain("Local version");
        expect(extractedLiterals).toContain("Remote version");
        expect(extractedLiterals).toContain("Keep local");
        expect(extractedLiterals).toContain("Keep remote");
        expect(extractedLiterals).toContain("Keep both");
        expect(extractedLiterals).toContain("Save merged");
        expect(extractedLiterals).toContain("Compare and resolve");
        expect(extractedLiterals).toContain("Resolve active conflicts");
        expect(extractedLiterals).toContain("Original file");
        expect(extractedLiterals).toContain("Original file (missing)");
        expect(extractedLiterals).toContain("Conflict copy");
        expect(extractedLiterals).toContain("Keep original");
        expect(extractedLiterals).toContain("Delete conflict copy");
        expect(extractedLiterals).toContain("Keep conflict copy");
        expect(extractedLiterals).toContain(
            "Finish resolving conflicts before syncing."
        );
        expect(extractedLiterals).toContain(
            "Wait for synchronization to finish before resolving conflicts."
        );
        expect(extractedLiterals).toContain(
            "Conflict resolution is already in progress."
        );
        expect(extractedLiterals).toContain(
            "Cannot resolve conflict for an invalid or excluded file path."
        );
        expect(extractedLiterals).toContain("Failed to read conflict files.");
        expect(extractedLiterals).toContain("Conflict copy no longer exists.");
        expect(extractedLiterals).toContain("Conflict target must be a file.");
        expect(extractedLiterals).toContain(
            "Conflict file exceeds the 50 MB resolution limit."
        );
        expect(extractedLiterals).toContain(
            "Failed to apply conflict resolution."
        );
        expect(extractedLiterals).toContain(
            "Updated original file, but could not remove the conflict copy."
        );
        expect(extractedLiterals).toContain("Conflict resolved.");
        expect(extractedLiterals).toContain("No active conflict copies found.");
        expect(extractedLiterals).toContain(
            "Resolution mode for concurrent edits (keep both, newest wins, or visual diff)."
        );
        expect(extractedLiterals).toContain(
            "Mass deletion blocked by safety guard; run a manual sync to review and confirm."
        );
        expect(extractedLiterals).toContain(
            "Synchronization aborted by mass deletion safety guard."
        );
        expect(extractedLiterals).toContain("Connection");
        expect(extractedLiterals).toContain("Sync behavior");
        expect(extractedLiterals).toContain("Automatic sync");
        expect(extractedLiterals).toContain("Network and battery");
        expect(extractedLiterals).toContain("Selective sync");
        expect(extractedLiterals).toContain("Deletion protection");
        expect(extractedLiterals).toContain("Transfers and history");
        expect(extractedLiterals).toContain("Troubleshooting");
        expect(extractedLiterals).toContain("Parallel requests");
        expect(extractedLiterals).toContain(
            "Maximum parallel WebDAV requests for remote scans and file transfers (1 to 5)."
        );
        expect(extractedLiterals).toContain("Request timeout");
        expect(extractedLiterals).toContain(
            "Timeout in seconds for standard WebDAV requests (5 to 300; file transfers allow twice this limit)."
        );
        expect(extractedLiterals).toContain("Debug logging");
        expect(extractedLiterals).toContain(
            "Write redacted debug messages to the developer console to help diagnose sync issues (disabled by default)."
        );
        expect(extractedLiterals).toContain(
            "Open the sync log pane to inspect run history, warnings, and active conflicts."
        );
        expect(extractedLiterals).toContain(
            "Run a read-only dry-run scan to review planned uploads, downloads, renames, conflicts, and deletions."
        );
        expect(extractedLiterals).toContain(
            "Run a manual sync that inspects every remote folder instead of reusing cached folder tags."
        );
        expect(extractedLiterals).toContain(
            "Clear the device-local sync index after confirmation without deleting vault or Nextcloud files."
        );
        expect(isSentenceCase("Preview changes")).toBe(true);
        expect(isSentenceCase("Run full scan")).toBe(true);
        expect(isSentenceCase("Opening...")).toBe(true);
        expect(isSentenceCase("Scanning...")).toBe(true);
        expect(isSentenceCase("Resetting...")).toBe(true);
        expect(
            isSentenceCase("Enter a whole number between 1 and 5.")
        ).toBe(true);
        expect(extractedLiterals).toContain(
            "Pause auto-sync on cellular or metered networks"
        );
        expect(extractedLiterals).toContain(
            "Skip automatic background and real-time sync when connected to a cellular, metered, or data-saver network."
        );
        expect(extractedLiterals).toContain("Pause auto-sync on low battery");
        expect(extractedLiterals).toContain(
            "Skip automatic background and real-time sync when the device is discharging at or below 15% battery or data saver is active."
        );
        expect(extractedLiterals).toContain("Enter username");
        expect(extractedLiterals).toContain("Scanning vault...");
        expect(extractedLiterals).toContain("Cancelling synchronization...");
        expect(extractedLiterals).toContain(
            "Connection to Nextcloud WebDAV succeeded."
        );
        expect(extractedLiterals).toContain(
            "Connection succeeded; remote base directory will be created on first sync."
        );
        expect(extractedLiterals).toContain(
            "Connection failed: remote folder could not be verified."
        );
        expect(extractedLiterals).toContain("Pause or resume automatic sync");
        expect(extractedLiterals).toContain("Automatic sync paused.");
        expect(extractedLiterals).toContain("Automatic sync resumed.");
        expect(extractedLiterals).toContain("Sign in with Nextcloud");
        expect(extractedLiterals).toContain(
            "Authenticate in your browser to create and store a Nextcloud app password automatically."
        );
        expect(extractedLiterals).toContain("Cancel sign-in");
        expect(extractedLiterals).toContain("Enter a valid server URL first.");
        expect(extractedLiterals).toContain(
            "Complete Nextcloud sign-in in your browser."
        );
        expect(extractedLiterals).toContain(
            "Could not open the sign-in page in your browser."
        );
        expect(extractedLiterals).toContain(
            "Could not store the app password in secret storage."
        );
        expect(extractedLiterals).toContain(
            "Sign-in failed: could not save settings."
        );
        expect(extractedLiterals).toContain("Signed in to Nextcloud.");
        expect(extractedLiterals).toContain("Nextcloud sign-in timed out.");
        expect(extractedLiterals).toContain("Sign-in failed.");
        expect(extractedLiterals).toContain("Browse...");
        expect(extractedLiterals).toContain("Browse remote folders");
        expect(extractedLiterals).toContain("Parent folder");
        expect(extractedLiterals).toContain("Select current folder");
        expect(extractedLiterals).toContain("Root");
        expect(extractedLiterals).toContain("Retry");
        expect(isSentenceCase("Renamed locally")).toBe(true);
        expect(isSentenceCase("Renames")).toBe(true);
        expect(extractedLiterals).toContain("Sync direction");
        expect(extractedLiterals).toContain(
            "Choose whether this device syncs both ways, downloads remote changes only, or uploads local changes only."
        );
        expect(extractedLiterals).toContain("Bidirectional (default)");
        expect(extractedLiterals).toContain("Download only (mirror remote)");
        expect(extractedLiterals).toContain("Upload only (push local)");
        expect(extractedLiterals).toContain("Force full remote scan");
        expect(extractedLiterals).toContain("Reset local sync index");
        expect(extractedLiterals).toContain("Reset index");
        expect(extractedLiterals).toContain(
            "Wait for synchronization to finish before resetting the local sync index."
        );
        expect(extractedLiterals).toContain(
            "Finish resolving conflicts before resetting the local sync index."
        );
        expect(extractedLiterals).toContain(
            "Local sync index reset is in progress."
        );
        expect(extractedLiterals).toContain("Local sync index reset.");
        expect(extractedLiterals).toContain(
            "Failed to reset local sync index."
        );
        expect(
            isSentenceCase(
                "Resetting clears the local sync index (sync-state.json) on this device without deleting any vault or Nextcloud files."
            )
        ).toBe(true);
        expect(
            isSentenceCase(
                "The next sync will run a full scan and reconcile existing files."
            )
        ).toBe(true);
        expect(extractedLiterals).toContain("Configuration sync");
        expect(extractedLiterals).toContain("Sync appearance and snippets");
        expect(extractedLiterals).toContain(
            "Sync appearance.json, themes, and snippets across devices (disabled by default; credentials, workspaces, and plugin data remain permanently excluded)."
        );
        expect(extractedLiterals).toContain("Sync core settings and hotkeys");
        expect(extractedLiterals).toContain(
            "Sync app.json, core-plugins.json, and hotkeys.json across devices (disabled by default; credentials, workspaces, and plugin data remain permanently excluded)."
        );
        expect(extractedLiterals).toContain("Sync community plugin list");
        expect(extractedLiterals).toContain(
            "Sync community-plugins.json (enabled plugin list only; disabled by default; plugin files, plugin data, credentials, and workspaces remain permanently excluded)."
        );
        expect(extractedLiterals).toContain("Sync with Nextcloud");
        expect(extractedLiterals).toContain("Exclude from sync");
        expect(extractedLiterals).toContain("Open in Nextcloud");
        expect(extractedLiterals).toContain("Syncing file...");
        expect(extractedLiterals).toContain("Added to ignore patterns.");
        expect(extractedLiterals).toContain(
            "Could not add ignore pattern for this path."
        );
        expect(extractedLiterals).toContain("Ignore pattern limit reached.");
        expect(extractedLiterals).toContain(
            "Ignore pattern size limit reached."
        );
        expect(extractedLiterals).toContain("Could not save ignore patterns.");
        expect(extractedLiterals).toContain(
            "Could not open the Nextcloud page in your browser."
        );
        expect(extractedLiterals).toContain("Preview sync changes");
        expect(extractedLiterals).toContain("Sync preview");
        expect(extractedLiterals).toContain("Close");
        expect(extractedLiterals).toContain("Apply changes");
        expect(extractedLiterals).toContain("Preview");
        expect(extractedLiterals).toContain("Previewing sync changes...");
        expect(extractedLiterals).toContain(
            "Wait for synchronization to finish before previewing changes."
        );
        expect(extractedLiterals).toContain(
            "Finish resolving conflicts before previewing changes."
        );
        expect(extractedLiterals).toContain(
            "Sync preview is already in progress."
        );
        expect(extractedLiterals).toContain(
            "Finish or close the sync preview before syncing."
        );
        expect(extractedLiterals).toContain(
            "Close the sync preview before resetting the local sync index."
        );
        expect(extractedLiterals).toContain(
            "Close the sync preview before resolving conflicts."
        );
        expect(extractedLiterals).toContain("Sync preview failed.");
        expect(isSentenceCase("Previewing...")).toBe(true);
        expect(extractedLiterals.length).toBeGreaterThanOrEqual(80);
    });
});
