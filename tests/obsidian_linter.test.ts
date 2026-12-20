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
}

const ADD_COMMAND_BLOCK_NAME_REGEX: RegExp = /\bname\s*:\s*["']([^"']+)["']/;
const ADD_COMMAND_ID_REGEX: RegExp = /\bid\s*:\s*["']([^"']+)["']/;
const ADD_COMMAND_OPEN_REGEX: RegExp = /\.addCommand\s*\(\s*\{/g;
const ADD_RIBBON_ICON_REGEX: RegExp =
    /\.addRibbonIcon\(\s*["'][^"']+["']\s*,\s*["']([^"']+)["']/g;
const ALLOWED_CAPITALIZED_WORDS: ReadonlySet<string> = new Set<string>([
    "HTTP",
    "MB",
    "Nextcloud",
    "URL",
    "WebDAV"
]);
const ASCII_PRINTABLE_REGEX: RegExp = /^[\x20-\x7e]+$/;
const ASSIGNED_INPUT_VAR_REGEX: RegExp =
    /(?:(?:const|let)\s+)?(?:this\.)?([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*:\s*[^=]+)?\s*=\s*[^=]*$/;
const BARE_TIMER_CALL_REGEX: RegExp =
    /(?:^|[^.\w])(?:setTimeout|clearTimeout|setInterval|clearInterval)\s*\(/;
const CHAINED_ARIA_LABEL_REGEX: RegExp =
    /^\s*(?:\.[A-Za-z_$][A-Za-z0-9_$]*\([^;]*\))*\s*\.setAttr(?:ibute)?\s*\(\s*["']aria-label(?:ledby)?["']\s*,/;
const CHAINED_LABEL_RECEIVER_REGEX: RegExp =
    /\.createEl\s*\(\s*["']label["']\s*(?:,[\s\S]*?)?\)\s*$/;
const CLICK_LISTENER_VAR_REGEX: RegExp =
    /\b([A-Za-z_$][A-Za-z0-9_$]*)\.addEventListener\(\s*["']click["']/g;
const CONFIGURE_SEARCH_INPUT_BODY_REGEX: RegExp =
    /\bfunction\s+configureSearchInput\s*\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\b[^{]*\{/;
const CONFLICT_MODAL_CONTEXT_LABEL_EXPR_REGEX: RegExp =
    /\b(?:keepBothLabel|keepLocalLabel|keepRemoteLabel|localLabel|remoteLabel|title)\s*:\s*([^,}]+)/g;
const CONFLICT_MODAL_DEFAULT_LABEL_REGEX: RegExp =
    /\bconst\s+DEFAULT_(?:KEEP_BOTH_LABEL|KEEP_LOCAL_LABEL|KEEP_REMOTE_LABEL|LOCAL_LABEL|REMOTE_LABEL|TITLE)\s*:\s*string\s*=\s*["']([^"']+)["']/g;
const CONTROL_CHAR_REGEX_LITERAL: RegExp =
    /\/[^\n/]*(?:\\x(?:0[0-9a-fA-F]|1[0-9a-fA-F]|7[fF])|\\u00(?:0[0-9a-fA-F]|1[0-9a-fA-F]|7[fF])|\\c[A-Za-z])[^\n/]*\//;
const CREATE_BUTTON_TEXT_EXPR_REGEX: RegExp =
    /\.createEl\(\s*["']button["']\s*,\s*\{[^{}]*\btext\s*:\s*([^,}]+)/g;
const CREATE_INPUT_EL_REGEX: RegExp =
    /\.createEl\s*\(\s*["'](input|textarea)["']/g;
const CREATE_LABEL_FOR_ATTR_REGEX: RegExp =
    /\battr\s*:\s*\{[\s\S]*?(?:["']for["']|\bfor)\s*:\s*["']([^"']+)["']/;
const CREATE_LABEL_OPEN_REGEX: RegExp = /\.createEl\s*\(\s*["']label["']/g;
const CREATE_NON_BUTTON_CHAIN_CLICK_REGEX: RegExp =
    /\.(?:createDiv|createSpan|createEl\(\s*["'](?:div|span)["'])\b[^;]*\.addEventListener\(\s*["']click["']/;
const CREATE_NON_BUTTON_VAR_REGEX: RegExp =
    /\b(?:const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*:\s*[^=]+)?\s*=\s*[^;]*\.(?:createDiv\s*\(|createSpan\s*\(|createEl\(\s*["'](?:div|span)["'])/g;
const CSS_BOX_SHADOW_NONE_REGEX: RegExp = /\bbox-shadow\s*:\s*none\b/i;
const CSS_CLASS_TOKEN_REGEX: RegExp = /\.(vaultdav-[a-z0-9-]+)\b/g;
const CSS_CONFLICT_DIFF_GRID_REGEX: RegExp =
    /\.vaultdav-conflict-diff-line\s*\{[^}]*grid-template-columns\s*:\s*([0-9.]+)ch\s+([0-9.]+)ch\b/;
const CSS_FOCUS_VISIBLE_CLASS_REGEX: RegExp =
    /\.(vaultdav-[a-z0-9-]+)(?:[.:[\]a-zA-Z0-9_-]*):focus-visible\b/g;
const CSS_HAS_PSEUDO_REGEX: RegExp = /:has\s*\(/i;
const CSS_RULE_BLOCK_REGEX: RegExp = /([^{}@]+)\{([^{}]+)\}/g;
const DEPRECATED_BUTTON_SET_WARNING_REGEX: RegExp = /\.setWarning\(\s*\)/;
const DIRECT_CALL_SET_HEADING_REGEX: RegExp =
    /(?:(?:^|[;={(\n])\s*|\breturn\s+)[A-Za-z_$][A-Za-z0-9_$]*\([^)]*\)\s*\.\s*setHeading\s*\(/;
const DOLLAR_REGEX: RegExp = /\$/g;
const EXPLICIT_ANY_REGEX: RegExp =
    /(:\s*any\b|\bas\s+any\b|<any\b|,\s*any\b|\bany\s*\[\])/;
const FORBIDDEN_CONSOLE_REGEX: RegExp = /\bconsole\.(log|info)\s*\(/;
const FORBIDDEN_DETACH_LEAVES_REGEX: RegExp = /\bdetachLeavesOfType\s*\(/;
const FORBIDDEN_DOM_HTML_REGEX: RegExp = /\.(innerHTML|outerHTML|insertAdjacentHTML)\b/;
const FORBIDDEN_GLOBAL_DOCUMENT_REGEX: RegExp =
    /(?:^|[^.\w$])document\b|\b(?:window|globalThis)\.document\b/;
const FORBIDDEN_GLOBAL_NETWORK_REGEX: RegExp = /\b(fetch\s*\(|XMLHttpRequest\b)/;
const FORBIDDEN_INLINE_STYLE_REGEX: RegExp =
    /(\.style(?:\.[a-zA-Z_$][a-zA-Z0-9_$]*\s*=|\.(?:setProperty|cssText)\b)|\.setAttribute\(\s*["']style["']|\.setAttr\(\s*["']style["']|\.setCssStyles\s*\(|\battr\s*:\s*\{[^}]*\bstyle\s*:)/;
const FORBIDDEN_NATIVE_DOM_CREATE_REGEX: RegExp =
    /\.(?:createElement(?:NS)?|createDocumentFragment)\s*\(/;
const FORBIDDEN_NODE_IMPORT_REGEX: RegExp =
    /from\s+["'](node:|fs\b|path\b|http\b|https\b|crypto\b)/;
const FORBIDDEN_PLATFORM_REGEX: RegExp = /\bnavigator\.(platform|userAgent)\b/;
const GET_SETTING_DEFINITIONS_OPEN_REGEX: RegExp =
    /\bgetSettingDefinitions\s*\([^)]*\)[^{]*\{/;
const HARDCODED_CONFIG_DIR_REGEX: RegExp = /\.obsidian\b/i;
const HOTKEYS_PROP_REGEX: RegExp = /\bhotkeys\s*:/;
const INLINE_ARIA_LABEL_ATTR_REGEX: RegExp =
    /\battr\s*:\s*\{[\s\S]*?["']aria-label(?:ledby)?["']\s*:/;
const INLINE_ID_ATTR_REGEX: RegExp =
    /\battr\s*:\s*\{[\s\S]*?(?:["']id["']|\bid)\s*:\s*["']([^"']+)["']/;
const LABEL_HTML_FOR_ASSIGN_REGEX: RegExp =
    /\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\.\s*(?:htmlFor\s*=\s*|setAttr(?:ibute)?\s*\(\s*["']for["']\s*,\s*)["']([^"']+)["']/g;
const LOG_NOTIFY_REGEX: RegExp = /\blog\.notify\(\s*["']([^"']+)["']/g;
const LOOKBEHIND_REGEX: RegExp = /\(\?<[=!]/;
const MANUAL_HEADING_REGEX: RegExp = /\.createEl\(\s*["']h[1-6]["']/;
const NEW_NOTICE_LITERAL_REGEX: RegExp =
    /\bnew\s+Notice\s*\(\s*["']([^"']+)["']/g;
const NON_ALPHA_STRIP_REGEX: RegExp = /^[^A-Za-z]+|[^A-Za-z]+$/g;
const ONUNLOAD_BLOCK_REGEX: RegExp = /onunload\s*\([^)]*\)[^{]*\{([\s\S]*?)\n {4}\}/;
const OPEN_EXTERNAL_URL_NOTICE_REGEX: RegExp =
    /\.openExternalUrl\(\s*[^,]+,\s*["'][^"']+["']\s*,\s*["']([^"']+)["']\s*\)/g;
const PLACEHOLDER_SKIP_REGEX: RegExp = /^(https?:\/\/|\d+$|x+-x+)/i;
const PROBLEMATIC_HEADING_REGEX: RegExp = /\b(vaultdav|settings?|general|options?)\b/i;
const QUOTED_STRING_LITERAL_REGEX: RegExp = /["']([^"']+)["']/g;
const RECEIVER_IDENT_REGEX: RegExp = /(?:this\.)?([A-Za-z_$][A-Za-z0-9_$]*)\s*$/;
const REPORT_PROGRESS_REGEX: RegExp =
    /\.reportProgress\(\s*["']([^"']+)["']\s*\)/g;
const SET_BUTTON_TEXT_REGEX: RegExp = /\.setButtonText\(\s*["']([^"']+)["']\s*\)/g;
const SET_DESC_REGEX: RegExp = /\.setDesc\(\s*["']([^"']+)["']\s*\)/g;
const SET_HEADING_REGEX: RegExp = /\.setHeading\(\s*["']([^"']+)["']\s*\)/g;
const SET_NAME_REGEX: RegExp = /\.setName\(\s*["']([^"']+)["']\s*\)/g;
const SET_PLACEHOLDER_REGEX: RegExp = /\.setPlaceholder\(\s*["']([^"']+)["']\s*\)/g;
const SET_TITLE_REGEX: RegExp = /\.setTitle\(\s*["']([^"']+)["']\s*\)/g;
const SETTING_DEF_DESC_REGEX: RegExp = /\bdesc:\s*["']([^"']+)["']/g;
const SETTING_DEF_HEADING_REGEX: RegExp = /\bheading:\s*["']([^"']+)["']/g;
const SETTING_DEF_NAME_REGEX: RegExp = /\bname:\s*["']([^"']+)["']/g;
const SETTING_DEF_OPTIONS_OPEN_REGEX: RegExp = /\boptions\s*:\s*\{/g;
const SETTING_DEF_OPTION_VALUE_REGEX: RegExp =
    /(?:[A-Za-z0-9_$]+|["'][^"']+["'])\s*:\s*["']([^"']+)["']/g;
const SETTING_DEF_PLACEHOLDER_REGEX: RegExp =
    /\bplaceholder\s*:\s*["']([^"']+)["']/g;
const SRC_VAULTDAV_CLASS_TOKEN_REGEX: RegExp = /\b(vaultdav-[a-z0-9-]+)\b/g;
const SUPPRESSION_DIRECTIVE_REGEX: RegExp =
    /(?:@ts-(?:ignore|expect-error|nocheck)\b|\beslint-disable\b)/;
const TFILE_TFOLDER_CAST_REGEX: RegExp = /\bas\s+T(?:File|Folder)\b/;
const WHILE_TRUE_REGEX: RegExp = /\bwhile\s*\(\s*true\s*\)/;
const WHITESPACE_SPLIT_REGEX: RegExp = /\s+/;

function collectLabelReferences(scanned: ExtractedJsResult): LabelReferences {
    const labelForIds: Set<string> = new Set<string>();
    const labelVars: Set<string> = new Set<string>();
    const code: string = scanned.codeText;
    const masked: string = scanned.maskedCodeText;

    CREATE_LABEL_OPEN_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null = CREATE_LABEL_OPEN_REGEX.exec(code);
    while (match !== null) {
        if (masked.slice(match.index, match.index + 9) === ".createEl") {
            const stmtPrefix: string = getStatementPrefix(code, match.index);
            const varMatch: RegExpExecArray | null =
                ASSIGNED_INPUT_VAR_REGEX.exec(stmtPrefix);
            const labelVar: string = varMatch?.[1] ?? "";
            if (labelVar !== "") {
                labelVars.add(labelVar);
            }
            const openParen: number = masked.indexOf("(", match.index);
            const callBlock: BalancedBlockResult | null =
                openParen !== -1
                    ? extractBalancedBlock(code, masked, openParen, "(", ")")
                    : null;
            const forMatch: RegExpExecArray | null =
                callBlock !== null
                    ? CREATE_LABEL_FOR_ATTR_REGEX.exec(callBlock.codeContent)
                    : null;
            if (forMatch !== null && (forMatch[1] ?? "") !== "") {
                labelForIds.add(forMatch[1] ?? "");
            }
        }
        match = CREATE_LABEL_OPEN_REGEX.exec(code);
    }

    LABEL_HTML_FOR_ASSIGN_REGEX.lastIndex = 0;
    let forAssignMatch: RegExpExecArray | null =
        LABEL_HTML_FOR_ASSIGN_REGEX.exec(code);
    while (forAssignMatch !== null) {
        const targetVar: string = forAssignMatch[1] ?? "";
        const forId: string = forAssignMatch[2] ?? "";
        if (labelVars.has(targetVar) && forId !== "") {
            labelForIds.add(forId);
        }
        forAssignMatch = LABEL_HTML_FOR_ASSIGN_REGEX.exec(code);
    }

    return { labelForIds, labelVars };
}

function collectSourceFiles(
    fs: NodeFsModule,
    dirPath: string,
    prefix: string = ""
): SourceFileEntry[] {
    const entries: string[] = fs.readdirSync(dirPath).sort();
    const collected: SourceFileEntry[] = [];

    for (const entry of entries) {
        const fullPath: string = `${dirPath}/${entry}`;
        const relPath: string = prefix === "" ? entry : `${prefix}/${entry}`;
        if (fs.statSync(fullPath).isDirectory()) {
            collected.push(...collectSourceFiles(fs, fullPath, relPath));
        } else if (entry.endsWith(".ts")) {
            collected.push({
                content: fs.readFileSync(fullPath, "utf-8"),
                relativePath: `src/${relPath}`
            });
        }
    }
    return collected;
}

function extractAddCommandBlocks(
    source: string,
    utils: RulesUtilsModule
): CommandMetadata[] {
    const scanned: ExtractedJsResult = utils.extractJsCommentsAndCode(source);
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
                commandId: idMatch?.[1] ?? "",
                commandName: nameMatch?.[1] ?? "",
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

function extractSettingDefinitionsBody(
    source: string,
    utils: RulesUtilsModule
): BalancedBlockResult | null {
    const scanned: ExtractedJsResult = utils.extractJsCommentsAndCode(source);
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
                const label: string = valueMatch[1] ?? "";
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
        const placeholder: string = match[1] ?? "";
        if (placeholder !== "" && !PLACEHOLDER_SKIP_REGEX.test(placeholder)) {
            placeholders.push(placeholder);
        }
        match = SETTING_DEF_PLACEHOLDER_REGEX.exec(defsBody.codeContent);
    }
    return placeholders;
}

function findClickableNonButtonTargets(source: string): string[] {
    const violations: string[] = [];
    if (CREATE_NON_BUTTON_CHAIN_CLICK_REGEX.test(source)) {
        violations.push("chained div/span click listener");
    }
    const nonButtonVars: Set<string> = new Set<string>();
    CREATE_NON_BUTTON_VAR_REGEX.lastIndex = 0;
    let varMatch: RegExpExecArray | null =
        CREATE_NON_BUTTON_VAR_REGEX.exec(source);
    while (varMatch !== null) {
        const varName: string = varMatch[1] ?? "";
        if (varName !== "") {
            nonButtonVars.add(varName);
        }
        varMatch = CREATE_NON_BUTTON_VAR_REGEX.exec(source);
    }
    CLICK_LISTENER_VAR_REGEX.lastIndex = 0;
    let clickMatch: RegExpExecArray | null =
        CLICK_LISTENER_VAR_REGEX.exec(source);
    while (clickMatch !== null) {
        const targetVar: string = clickMatch[1] ?? "";
        if (nonButtonVars.has(targetVar)) {
            violations.push(targetVar);
        }
        clickMatch = CLICK_LISTENER_VAR_REGEX.exec(source);
    }
    return violations;
}

function findDeadCssClasses(
    cssText: string,
    srcContents: ReadonlyArray<string>,
    utils: RulesUtilsModule
): string[] {
    const strippedCss: string = utils.stripCssCommentsPreservingNewlines(cssText);
    const allStrippedSrc: string = srcContents
        .map((content: string): string =>
            utils.stripCommentsPreservingNewlines(content)
        )
        .join("\n");

    const cssClasses: Set<string> = new Set<string>();
    CSS_CLASS_TOKEN_REGEX.lastIndex = 0;
    let classMatch: RegExpExecArray | null = CSS_CLASS_TOKEN_REGEX.exec(strippedCss);
    while (classMatch !== null) {
        const className: string = classMatch[1] ?? "";
        if (className !== "") {
            cssClasses.add(className);
        }
        classMatch = CSS_CLASS_TOKEN_REGEX.exec(strippedCss);
    }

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

function findUnlabeledInputElements(
    source: string,
    utils: RulesUtilsModule
): string[] {
    const scanned: ExtractedJsResult = utils.extractJsCommentsAndCode(source);
    const code: string = scanned.codeText;
    const masked: string = scanned.maskedCodeText;
    const labels: LabelReferences = collectLabelReferences(scanned);
    const violations: string[] = [];

    CREATE_INPUT_EL_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null = CREATE_INPUT_EL_REGEX.exec(code);
    while (match !== null) {
        if (masked.slice(match.index, match.index + 9) === ".createEl") {
            const tag: string = match[1] ?? "input";
            const violation: string | null = inspectSingleInputCreation(
                code,
                masked,
                match.index,
                match[0].length,
                tag,
                labels
            );
            if (violation !== null) {
                violations.push(violation);
            }
        }
        match = CREATE_INPUT_EL_REGEX.exec(code);
    }
    return violations;
}

function getStatementPrefix(code: string, targetIndex: number): string {
    let start: number = targetIndex;
    while (start > 0) {
        const prev: string = code[start - 1] ?? "";
        if (prev === ";" || prev === "{" || prev === "}") {
            break;
        }
        start -= 1;
    }
    return code.slice(start, targetIndex);
}

function hasAssignedInputLabel(
    argsText: string,
    remainingScope: string,
    varName: string,
    labelForIds: ReadonlySet<string>
): boolean {
    const escapedVar: string = varName.replace(DOLLAR_REGEX, "\\$");
    const varAriaAttrRegex: RegExp = new RegExp(
        `(?:^|[^.\\w$])(?:this\\.)?${escapedVar}\\s*\\.\\s*(?:setAttr(?:ibute)?\\s*\\(\\s*["']aria-label(?:ledby)?["']\\s*,|ariaLabel\\s*=)`
    );
    if (varAriaAttrRegex.test(remainingScope)) {
        return true;
    }
    const helperCallRegex: RegExp = new RegExp(
        `\\bconfigureSearchInput\\s*\\(\\s*(?:this\\.)?${escapedVar}\\s*,`
    );
    if (helperCallRegex.test(remainingScope)) {
        return true;
    }
    if (labelForIds.size === 0) {
        return false;
    }
    const inlineIdMatch: RegExpExecArray | null =
        INLINE_ID_ATTR_REGEX.exec(argsText);
    if (inlineIdMatch !== null && labelForIds.has(inlineIdMatch[1] ?? "")) {
        return true;
    }
    const varIdRegex: RegExp = new RegExp(
        `(?:^|[^.\\w$])(?:this\\.)?${escapedVar}\\s*\\.\\s*(?:id\\s*=\\s*|setAttr(?:ibute)?\\s*\\(\\s*["']id["']\\s*,\\s*)["']([^"']+)["']`
    );
    const varIdMatch: RegExpExecArray | null = varIdRegex.exec(remainingScope);
    return varIdMatch !== null && labelForIds.has(varIdMatch[1] ?? "");
}

function inspectSingleInputCreation(
    code: string,
    masked: string,
    matchIndex: number,
    matchLength: number,
    tag: string,
    labels: LabelReferences
): string | null {
    const openParen: number = masked.indexOf("(", matchIndex);
    const callBlock: BalancedBlockResult | null =
        openParen !== -1
            ? extractBalancedBlock(code, masked, openParen, "(", ")")
            : null;
    const argsText: string = callBlock?.codeContent ?? "";
    const afterCallIndex: number =
        callBlock !== null ? callBlock.endIndex + 1 : matchIndex + matchLength;

    if (INLINE_ARIA_LABEL_ATTR_REGEX.test(argsText)) {
        return null;
    }
    const nextSemi: number = code.indexOf(";", afterCallIndex);
    const chainTail: string = code.slice(
        afterCallIndex,
        nextSemi !== -1 ? nextSemi : code.length
    );
    if (CHAINED_ARIA_LABEL_REGEX.test(chainTail)) {
        return null;
    }
    const stmtPrefix: string = getStatementPrefix(code, matchIndex);
    const receiverMatch: RegExpExecArray | null =
        RECEIVER_IDENT_REGEX.exec(stmtPrefix);
    const receiverIdent: string = receiverMatch?.[1] ?? "";
    if (
        (receiverIdent !== "" && labels.labelVars.has(receiverIdent)) ||
        CHAINED_LABEL_RECEIVER_REGEX.test(stmtPrefix)
    ) {
        return null;
    }
    const varMatch: RegExpExecArray | null =
        ASSIGNED_INPUT_VAR_REGEX.exec(stmtPrefix);
    const varName: string = varMatch?.[1] ?? "";
    if (varName === "") {
        return `unlabeled <${tag}>`;
    }
    const blockEnd: number = findEnclosingBlockEnd(masked, afterCallIndex);
    const remainingScope: string = code.slice(afterCallIndex, blockEnd);
    if (
        hasAssignedInputLabel(
            argsText,
            remainingScope,
            varName,
            labels.labelForIds
        )
    ) {
        return null;
    }
    return `unlabeled <${tag}> '${varName}'`;
}

function isSentenceCase(label: string): boolean {
    const trimmed: string = label.trim();
    if (trimmed === "") {
        return false;
    }
    const words: string[] = trimmed.split(WHITESPACE_SPLIT_REGEX);
    const firstWord: string = (words[0] ?? "").replace(NON_ALPHA_STRIP_REGEX, "");
    const firstChar: string = firstWord[0] ?? "";
    if (firstChar === "" || firstChar !== firstChar.toUpperCase()) {
        return false;
    }

    for (let i: number = 1; i < words.length; i += 1) {
        const rawWord: string = words[i] ?? "";
        const cleaned: string = rawWord.replace(NON_ALPHA_STRIP_REGEX, "");
        if (cleaned === "") {
            continue;
        }
        if (ALLOWED_CAPITALIZED_WORDS.has(cleaned)) {
            continue;
        }
        const initial: string = cleaned[0] ?? "";
        if (initial !== initial.toLowerCase()) {
            return false;
        }
    }
    return true;
}

function maskNestedBraceBlocks(codeContent: string, maskedContent: string): string {
    let result: string = "";
    let depth: number = 0;
    for (let i: number = 0; i < maskedContent.length; i += 1) {
        const ch: string = maskedContent[i] ?? "";
        if (ch === "{") {
            result += depth === 0 ? "{" : " ";
            depth += 1;
            continue;
        }
        if (ch === "}") {
            depth = Math.max(0, depth - 1);
            result += depth === 0 ? "}" : " ";
            continue;
        }
        result += depth === 0 ? (codeContent[i] ?? "") : " ";
    }
    return result;
}

describe("Obsidian Plugin Linter static guard (eslint-plugin-obsidianmd)", () => {
    let rulesUtils: RulesUtilsModule | null = null;
    let sourceFiles: SourceFileEntry[] = [];
    let stylesCssContent: string = "";

    beforeAll(async () => {
        const fsModuleName: string = "node:fs";
        const utilsModulePath: string = "../scripts/rules/utils.mjs";
        const fs: NodeFsModule = (await import(fsModuleName)) as NodeFsModule;
        rulesUtils = (await import(utilsModulePath)) as RulesUtilsModule;
        sourceFiles = collectSourceFiles(fs, "src");
        stylesCssContent = fs.readFileSync("styles.css", "utf-8");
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

    it("prohibits innerHTML, outerHTML, insertAdjacentHTML, and inline style assignments (no-inner-html, no-static-styles-assignment)", () => {
        expect(FORBIDDEN_INLINE_STYLE_REGEX.test("el.style.color = 'red';")).toBe(true);
        expect(
            FORBIDDEN_INLINE_STYLE_REGEX.test("el.style.setProperty('--x', '1');")
        ).toBe(true);
        expect(
            FORBIDDEN_INLINE_STYLE_REGEX.test("el.setCssStyles({ margin: '0' });")
        ).toBe(true);
        expect(
            FORBIDDEN_INLINE_STYLE_REGEX.test(
                "el.createEl('div', { attr: { style: 'color: red' } });"
            )
        ).toBe(true);
        expect(
            FORBIDDEN_INLINE_STYLE_REGEX.test("el.classList.add('vaultdav-box');")
        ).toBe(false);
        for (const file of sourceFiles) {
            expect(
                FORBIDDEN_DOM_HTML_REGEX.test(file.content),
                `${file.relativePath} must not use innerHTML, outerHTML, or insertAdjacentHTML`
            ).toBe(false);
            expect(
                FORBIDDEN_INLINE_STYLE_REGEX.test(file.content),
                `${file.relativePath} must not assign inline styles (use CSS classes in styles.css)`
            ).toBe(false);
        }
    });

    it("keeps styles.css classes synchronized with src/ and enforces :focus-visible parity for box-shadow resets", () => {
        expect(rulesUtils).not.toBeNull();
        if (rulesUtils === null) {
            return;
        }
        expect(
            findDeadCssClasses(
                ".vaultdav-ghost { color: var(--text-normal); }\n.vaultdav-live { color: var(--text-normal); }",
                [
                    '// .vaultdav-ghost\n/* vaultdav-ghost */\nel.addClass("vaultdav-live");'
                ],
                rulesUtils
            )
        ).toEqual(["vaultdav-ghost"]);

        const strippedCss: string =
            rulesUtils.stripCssCommentsPreservingNewlines(stylesCssContent);

        const cssClasses: Set<string> = new Set<string>();
        CSS_CLASS_TOKEN_REGEX.lastIndex = 0;
        let classMatch: RegExpExecArray | null = CSS_CLASS_TOKEN_REGEX.exec(strippedCss);
        while (classMatch !== null) {
            const className: string = classMatch[1] ?? "";
            if (className !== "") {
                cssClasses.add(className);
            }
            classMatch = CSS_CLASS_TOKEN_REGEX.exec(strippedCss);
        }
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
            stylesCssContent,
            sourceFiles.map((file: SourceFileEntry): string => file.content),
            rulesUtils
        );
        expect(
            deadClasses,
            `styles.css defines dead class(es) not referenced in non-comment src/: ${deadClasses.join(", ")}`
        ).toEqual([]);

        const focusVisibleClasses: Set<string> = new Set<string>();
        CSS_FOCUS_VISIBLE_CLASS_REGEX.lastIndex = 0;
        let focusMatch: RegExpExecArray | null =
            CSS_FOCUS_VISIBLE_CLASS_REGEX.exec(strippedCss);
        while (focusMatch !== null) {
            const className: string = focusMatch[1] ?? "";
            if (className !== "") {
                focusVisibleClasses.add(className);
            }
            focusMatch = CSS_FOCUS_VISIBLE_CLASS_REGEX.exec(strippedCss);
        }

        const resetShadowClasses: Set<string> = new Set<string>();
        CSS_RULE_BLOCK_REGEX.lastIndex = 0;
        let ruleMatch: RegExpExecArray | null = CSS_RULE_BLOCK_REGEX.exec(strippedCss);
        while (ruleMatch !== null) {
            const selectorHeader: string = ruleMatch[1] ?? "";
            const body: string = ruleMatch[2] ?? "";
            if (CSS_BOX_SHADOW_NONE_REGEX.test(body)) {
                CSS_CLASS_TOKEN_REGEX.lastIndex = 0;
                let resetClassMatch: RegExpExecArray | null =
                    CSS_CLASS_TOKEN_REGEX.exec(selectorHeader);
                while (resetClassMatch !== null) {
                    const className: string = resetClassMatch[1] ?? "";
                    if (className !== "") {
                        resetShadowClasses.add(className);
                    }
                    resetClassMatch = CSS_CLASS_TOKEN_REGEX.exec(selectorHeader);
                }
            }
            ruleMatch = CSS_RULE_BLOCK_REGEX.exec(strippedCss);
        }

        expect(resetShadowClasses.size).toBeGreaterThanOrEqual(3);
        for (const className of resetShadowClasses) {
            expect(
                focusVisibleClasses.has(className),
                `styles.css resets box-shadow on '.${className}' without a matching :focus-visible rule`
            ).toBe(true);
        }

        const minLineNumCh: number = String(MAX_DIFF_LINES).length;
        const diffGridMatch: RegExpExecArray | null =
            CSS_CONFLICT_DIFF_GRID_REGEX.exec(strippedCss);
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
        expect(
            CSS_HAS_PSEUDO_REGEX.test(strippedCss),
            "styles.css must not use :has() selectors (toggle explicit state classes instead)"
        ).toBe(false);
    });

    it("protects sync log cards against flex shrink overflow, mobile button specificity overrides, and fixed run-list height caps", () => {
        expect(rulesUtils).not.toBeNull();
        if (rulesUtils === null) {
            return;
        }
        const strippedCss: string =
            rulesUtils.stripCssCommentsPreservingNewlines(stylesCssContent);
        const rules: Array<{ body: string; selector: string }> = [];
        CSS_RULE_BLOCK_REGEX.lastIndex = 0;
        let match: RegExpExecArray | null = CSS_RULE_BLOCK_REGEX.exec(strippedCss);
        while (match !== null) {
            rules.push({
                body: match[2] ?? "",
                selector: (match[1] ?? "").trim()
            });
            match = CSS_RULE_BLOCK_REGEX.exec(strippedCss);
        }

        const hasDeclaration = (
            selectorNeedle: string,
            declarationRegex: RegExp
        ): boolean =>
            rules.some(
                (rule: { body: string; selector: string }): boolean =>
                    rule.selector.includes(selectorNeedle) &&
                    declarationRegex.test(rule.body)
            );

        expect(
            hasDeclaration(
                '.vaultdav-log-run-item[type="button"]',
                /\bflex-shrink\s*:\s*0\b/
            ),
            ".vaultdav-log-run-item[type=\"button\"] must set flex-shrink: 0 so coarse-pointer min-height never squashes cards"
        ).toBe(true);
        expect(
            hasDeclaration(
                '.vaultdav-log-run-item[type="button"]',
                /\bheight\s*:\s*auto\b/
            ),
            ".vaultdav-log-run-item[type=\"button\"] must set height: auto at >= (0,2,0) specificity to beat Obsidian mobile button rules"
        ).toBe(true);
        expect(
            hasDeclaration(
                '.vaultdav-log-chip[type="button"]',
                /\bheight\s*:\s*auto\b/
            ),
            ".vaultdav-log-chip[type=\"button\"] must set height: auto at >= (0,2,0) specificity"
        ).toBe(true);
        expect(
            hasDeclaration(
                '.vaultdav-log-mini-btn[type="button"]',
                /\bheight\s*:\s*auto\b/
            ),
            ".vaultdav-log-mini-btn[type=\"button\"] must set height: auto at >= (0,2,0) specificity"
        ).toBe(true);
        expect(
            hasDeclaration(
                '.vaultdav-log-path-link[type="button"]',
                /\bheight\s*:\s*auto\b/
            ),
            ".vaultdav-log-path-link[type=\"button\"] must set height: auto at >= (0,2,0) specificity"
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
            hasDeclaration(".vaultdav-log-conflict-item", /\bflex-shrink\s*:\s*0\b/),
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

        const coarseMediaIndex: number = strippedCss.indexOf(
            "@media (pointer: coarse)"
        );
        expect(coarseMediaIndex).toBeGreaterThan(-1);
        const coarseMediaCss: string = strippedCss.slice(coarseMediaIndex);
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

    it("enforces accessible labels on UI inputs and native button click handlers in src/ui/", () => {
        expect(rulesUtils).not.toBeNull();
        if (rulesUtils === null) {
            return;
        }
        expect(
            findClickableNonButtonTargets(
                'const row = el.createDiv({ cls: "vaultdav-x" });\nrow.addEventListener("click", fn);'
            )
        ).toEqual(["row"]);
        expect(
            findClickableNonButtonTargets(
                'el.createSpan({ cls: "vaultdav-x" }).addEventListener("click", fn);'
            )
        ).toEqual(["chained div/span click listener"]);
        expect(
            findClickableNonButtonTargets(
                'const btn = el.createEl("button", { cls: "vaultdav-x" });\nbtn.addEventListener("click", fn);'
            )
        ).toEqual([]);

        expect(
            findUnlabeledInputElements(
                [
                    'const btnA = el.createEl("button", { text: "Go" });',
                    'btnA.setAttribute("aria-label", "Go now");',
                    'const btnB = el.createEl("button", { text: "Stop" });',
                    'btnB.setAttribute("aria-label", "Stop now");',
                    'const search = el.createEl("input", { cls: "vaultdav-x" });'
                ].join("\n"),
                rulesUtils
            )
        ).toEqual(["unlabeled <input> 'search'"]);
        expect(
            findUnlabeledInputElements(
                [
                    'const btn = el.createEl("button", { text: "Go" });',
                    'btn.setAttribute("aria-label", "Go now");',
                    'el.createEl("textarea", { cls: "vaultdav-x" });'
                ].join("\n"),
                rulesUtils
            )
        ).toEqual(["unlabeled <textarea>"]);
        expect(
            findUnlabeledInputElements(
                [
                    'function first() {',
                    '    const input = el.createEl("input", { cls: "vaultdav-x" });',
                    '    input.setAttribute("aria-label", "First");',
                    "}",
                    "function second() {",
                    '    const input = el.createEl("input", { cls: "vaultdav-x" });',
                    '    // input.setAttribute("aria-label", "Commented out");',
                    "}"
                ].join("\n"),
                rulesUtils
            )
        ).toEqual(["unlabeled <input> 'input'"]);
        expect(
            findUnlabeledInputElements(
                [
                    'el.createEl("input", { attr: { "aria-label": "Inline" } });',
                    'const area = el.createEl("textarea", { cls: "vaultdav-x" });',
                    'area.setAttribute("aria-label", "Area");',
                    'const lbl = el.createEl("label", { text: "Wrap" });',
                    'lbl.createEl("input", { cls: "vaultdav-x" });',
                    'el.createEl("label", { attr: { for: "field-id" }, text: "For" });',
                    'const linked = el.createEl("input", { attr: { id: "field-id" } });',
                    "void linked;"
                ].join("\n"),
                rulesUtils
            )
        ).toEqual([]);

        const uiUtilsFile: SourceFileEntry | undefined = sourceFiles.find(
            (file: SourceFileEntry): boolean =>
                file.relativePath === "src/ui/ui_utils.ts"
        );
        expect(uiUtilsFile).toBeDefined();
        const uiUtilsScanned: ExtractedJsResult =
            rulesUtils.extractJsCommentsAndCode(uiUtilsFile?.content ?? "");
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

        const uiFiles: SourceFileEntry[] = sourceFiles.filter(
            (file: SourceFileEntry): boolean =>
                file.relativePath.startsWith("src/ui/")
        );
        expect(uiFiles.length).toBeGreaterThanOrEqual(1);
        for (const file of uiFiles) {
            expect(
                findUnlabeledInputElements(file.content, rulesUtils),
                `${file.relativePath} contains unlabeled <input> or <textarea> elements`
            ).toEqual([]);
            expect(
                findClickableNonButtonTargets(file.content),
                `${file.relativePath} must attach click listeners to native <button> elements rather than div/span`
            ).toEqual([]);
        }
    });

    it("prohibits manual HTML heading elements and problematic settings headings (settings-tab/*)", () => {
        expect(
            DIRECT_CALL_SET_HEADING_REGEX.test(
                '        createSettingGroup(containerEl)\n            .setHeading("Advanced sync")'
            )
        ).toBe(true);
        expect(
            DIRECT_CALL_SET_HEADING_REGEX.test(
                '        new Setting(containerEl).setName(text).setHeading();'
            )
        ).toBe(false);
        expect(
            DIRECT_CALL_SET_HEADING_REGEX.test(
                '        advancedGroup\n            .setHeading("Advanced sync")'
            )
        ).toBe(false);
        for (const file of sourceFiles) {
            expect(
                MANUAL_HEADING_REGEX.test(file.content),
                `${file.relativePath} must not create manual h1-h6 elements`
            ).toBe(false);
            expect(
                DIRECT_CALL_SET_HEADING_REGEX.test(file.content),
                `${file.relativePath} must not chain .setHeading() directly on a function call`
            ).toBe(false);
            for (const headingRegex of [SET_HEADING_REGEX, SETTING_DEF_HEADING_REGEX]) {
                headingRegex.lastIndex = 0;
                let match: RegExpExecArray | null = headingRegex.exec(file.content);
                while (match !== null) {
                    const heading: string = match[1] ?? "";
                    expect(
                        PROBLEMATIC_HEADING_REGEX.test(heading),
                        `${file.relativePath} contains problematic settings heading: "${heading}"`
                    ).toBe(false);
                    match = headingRegex.exec(file.content);
                }
            }
        }
    });

    it("enforces window-prefixed timers, activeDocument, and Obsidian DOM builders in src/ (prefer-window-timers, prefer-active-doc, prefer-create-el)", () => {
        expect(BARE_TIMER_CALL_REGEX.test("setTimeout(resolve, 10);")).toBe(true);
        expect(BARE_TIMER_CALL_REGEX.test("clearTimeout(timerId);")).toBe(true);
        expect(BARE_TIMER_CALL_REGEX.test("window.setTimeout(resolve, 10);")).toBe(false);
        expect(BARE_TIMER_CALL_REGEX.test("window.clearTimeout(timerId);")).toBe(false);
        expect(
            FORBIDDEN_NATIVE_DOM_CREATE_REGEX.test('doc.createElement("div")')
        ).toBe(true);
        expect(
            FORBIDDEN_NATIVE_DOM_CREATE_REGEX.test('doc.createElementNS("http://www.w3.org/2000/svg", "svg")')
        ).toBe(true);
        expect(
            FORBIDDEN_NATIVE_DOM_CREATE_REGEX.test("doc.createDocumentFragment()")
        ).toBe(true);
        expect(
            FORBIDDEN_NATIVE_DOM_CREATE_REGEX.test("createFragment((fragment) => fragment.createDiv())")
        ).toBe(false);
        expect(
            FORBIDDEN_GLOBAL_DOCUMENT_REGEX.test(
                'child.registerDomEvent(document, "visibilitychange", fn);'
            )
        ).toBe(true);
        expect(
            FORBIDDEN_GLOBAL_DOCUMENT_REGEX.test("window.document.visibilityState")
        ).toBe(true);
        expect(
            FORBIDDEN_GLOBAL_DOCUMENT_REGEX.test("globalThis.document")
        ).toBe(true);
        expect(
            FORBIDDEN_GLOBAL_DOCUMENT_REGEX.test(
                'child.registerDomEvent(activeDocument, "visibilitychange", fn);'
            )
        ).toBe(false);
        expect(
            FORBIDDEN_GLOBAL_DOCUMENT_REGEX.test("parent.documentElement")
        ).toBe(false);
        for (const file of sourceFiles) {
            expect(
                BARE_TIMER_CALL_REGEX.test(file.content),
                `${file.relativePath} must use window.setTimeout/clearTimeout/setInterval/clearInterval`
            ).toBe(false);
            expect(
                FORBIDDEN_GLOBAL_DOCUMENT_REGEX.test(file.content),
                `${file.relativePath} must use activeDocument instead of document (obsidianmd/prefer-active-doc)`
            ).toBe(false);
            expect(
                FORBIDDEN_NATIVE_DOM_CREATE_REGEX.test(file.content),
                `${file.relativePath} must use Obsidian DOM helpers instead of native createElement/createDocumentFragment (obsidianmd/prefer-create-el)`
            ).toBe(false);
        }
    });

    it("prohibits detachLeavesOfType across src/ (detach-leaves)", () => {
        expect(rulesUtils).not.toBeNull();
        if (rulesUtils === null) {
            return;
        }
        for (const file of sourceFiles) {
            const stripped: string = rulesUtils.stripCommentsPreservingNewlines(
                file.content
            );
            expect(
                FORBIDDEN_DETACH_LEAVES_REGEX.test(stripped),
                `${file.relativePath} must not call detachLeavesOfType`
            ).toBe(false);
            const match: RegExpExecArray | null =
                ONUNLOAD_BLOCK_REGEX.exec(stripped);
            if (match !== null) {
                const body: string = match[1] ?? "";
                expect(
                    body.includes("detachLeavesOfType"),
                    `${file.relativePath} must not call detachLeavesOfType in onunload`
                ).toBe(false);
            }
        }
    });

    it("prohibits Node.js builtin imports, global fetch/XMLHttpRequest, and navigator platform sniffing", () => {
        for (const file of sourceFiles) {
            expect(
                FORBIDDEN_NODE_IMPORT_REGEX.test(file.content),
                `${file.relativePath} must not import Node.js builtins`
            ).toBe(false);
            expect(
                FORBIDDEN_GLOBAL_NETWORK_REGEX.test(file.content),
                `${file.relativePath} must not use fetch or XMLHttpRequest`
            ).toBe(false);
            expect(
                FORBIDDEN_PLATFORM_REGEX.test(file.content),
                `${file.relativePath} must not use navigator.platform or navigator.userAgent`
            ).toBe(false);
        }
    });

    it("prohibits hardcoded .obsidian paths, control-char regexes, console.log/info, while(true), regex lookbehinds, and TFile/TFolder casts", () => {
        expect(TFILE_TFOLDER_CAST_REGEX.test("(file as TFolder).children")).toBe(
            true
        );
        expect(TFILE_TFOLDER_CAST_REGEX.test("candidate as TFile")).toBe(true);
        expect(TFILE_TFOLDER_CAST_REGEX.test("candidate instanceof TFolder")).toBe(
            false
        );
        for (const file of sourceFiles) {
            expect(
                HARDCODED_CONFIG_DIR_REGEX.test(file.content),
                `${file.relativePath} must not hardcode .obsidian paths (use Vault#configDir)`
            ).toBe(false);
            expect(
                CONTROL_CHAR_REGEX_LITERAL.test(file.content),
                `${file.relativePath} must not use control-char regex literals (no-control-regex)`
            ).toBe(false);
            expect(
                FORBIDDEN_CONSOLE_REGEX.test(file.content),
                `${file.relativePath} must not call console.log or console.info (no-console)`
            ).toBe(false);
            expect(
                WHILE_TRUE_REGEX.test(file.content),
                `${file.relativePath} must not use while (true) (no-constant-condition)`
            ).toBe(false);
            expect(
                LOOKBEHIND_REGEX.test(file.content),
                `${file.relativePath} must not use regex lookbehind (regex-lookbehind)`
            ).toBe(false);
            expect(
                TFILE_TFOLDER_CAST_REGEX.test(file.content),
                `${file.relativePath} must not cast to TFile or TFolder (obsidianmd/no-tfile-tfolder-cast)`
            ).toBe(false);
        }
    });

    it("enforces Obsidian 1.13.2 declarative settings without pre-1.13.2 fallbacks and stores secrets outside data.json", () => {
        const settingsFile: SourceFileEntry | undefined = sourceFiles.find(
            (file: SourceFileEntry): boolean => file.relativePath === "src/settings.ts"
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
        expect(mainFile).toBeDefined();
        expect(typesFile).toBeDefined();
        expect(engineFile).toBeDefined();
        expect(localFsFile).toBeDefined();
        expect(utilitiesFile).toBeDefined();
        const settingsContent: string = settingsFile?.content ?? "";
        const mainContent: string = mainFile?.content ?? "";
        const typesContent: string = typesFile?.content ?? "";
        const engineContent: string = engineFile?.content ?? "";
        const localFsContent: string = localFsFile?.content ?? "";
        const utilitiesContent: string = utilitiesFile?.content ?? "";

        expect(manifestJson.minAppVersion).toBe("1.13.2");
        expect(settingsContent).toContain(
            "public getSettingDefinitions(): SettingDefinitionItem[]"
        );
        expect(settingsContent).toContain('type: "secret"');
        expect(settingsContent).toContain('type: "textarea"');
        expect(settingsContent).not.toContain("public display(");
        expect(settingsContent).not.toContain("super.getSettingDefinitions");
        expect(settingsContent).not.toContain("this.display()");
        expect(settingsContent).not.toContain("SecretComponent");
        expect(settingsContent).not.toContain("SettingGroup");
        expect(settingsContent).not.toContain("requireApiVersion");
        expect(settingsContent).not.toMatch(/inputEl\.type\s*=\s*["']password["']/);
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

        expect(
            DEPRECATED_BUTTON_SET_WARNING_REGEX.test("button.setWarning()")
        ).toBe(true);
        expect(
            DEPRECATED_BUTTON_SET_WARNING_REGEX.test("menuItem.setWarning(true)")
        ).toBe(false);
        expect(
            DEPRECATED_BUTTON_SET_WARNING_REGEX.test("button.setDestructive()")
        ).toBe(false);
        for (const file of sourceFiles) {
            expect(
                DEPRECATED_BUTTON_SET_WARNING_REGEX.test(file.content),
                `${file.relativePath} must use setDestructive() instead of deprecated ButtonComponent.setWarning()`
            ).toBe(false);
        }
    });

    it("enforces command ID, command name, and no-default-hotkeys rules (commands/*)", () => {
        expect(rulesUtils).not.toBeNull();
        if (rulesUtils === null) {
            return;
        }
        const nestedSafeCommands: CommandMetadata[] = extractAddCommandBlocks(
            [
                "this.addCommand({",
                "    callback: () => {",
                '        const note = "})"; // })',
                '        helper({ a: 1, id: "vaultdav-inner", name: "VaultDAV Inner" });',
                "    },",
                '    id: "sync-now",',
                '    name: "Synchronize now"',
                "});"
            ].join("\n"),
            rulesUtils
        );
        expect(nestedSafeCommands).toEqual([
            {
                commandId: "sync-now",
                commandName: "Synchronize now",
                hasHotkeys: false
            }
        ]);
        const nestedBadCommands: CommandMetadata[] = extractAddCommandBlocks(
            [
                "this.addCommand({",
                "    callback: () => {",
                "        helper({ a: 1 });",
                "    },",
                '    hotkeys: [{ key: "S", modifiers: ["Mod"] }],',
                '    id: "vaultdav-sync",',
                '    name: "VaultDAV Sync"',
                "});"
            ].join("\n"),
            rulesUtils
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
                file.content,
                rulesUtils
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

    it("prohibits explicit any types and suppression directives in src/", () => {
        for (const file of sourceFiles) {
            expect(
                EXPLICIT_ANY_REGEX.test(file.content),
                `${file.relativePath} must not use explicit any`
            ).toBe(false);
            expect(
                SUPPRESSION_DIRECTIVE_REGEX.test(file.content),
                `${file.relativePath} must not use TypeScript or ESLint suppression directives`
            ).toBe(false);
        }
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
        expect(isSentenceCase("Nextcloud app password for HTTP basic authentication.")).toBe(
            true
        );
        expect(isSentenceCase("Configure server URL, username, and app password first.")).toBe(
            true
        );
        expect(isSentenceCase("App Password")).toBe(false);
        expect(isSentenceCase("Remote Base Directory")).toBe(false);
        expect(isSentenceCase("Sync Interval")).toBe(false);
        expect(isSentenceCase("Conflict Strategy")).toBe(false);
        expect(isSentenceCase("Test Connection")).toBe(false);
        expect(isSentenceCase("VaultDAV: Synchronize now")).toBe(false);
        expect(isSentenceCase("Open VaultDAV log")).toBe(false);
        expect(isSentenceCase("Nextcloud app password for HTTP Basic authentication.")).toBe(
            false
        );
        expect(isSentenceCase("Configure Server URL, Username, and App Password first.")).toBe(
            false
        );

        const syntheticDefsBody: BalancedBlockResult | null =
            extractSettingDefinitionsBody(
                [
                    "class DemoTab {",
                    "    public getSettingDefinitions() {",
                    "        return [{",
                    "            control: {",
                    '                options: { a: "Keep Both Now", b: "Newest wins" },',
                    '                placeholder: "Enter Server URL"',
                    "            }",
                    "        }];",
                    "    }",
                    "}"
                ].join("\n"),
                rulesUtils
            );
        expect(syntheticDefsBody).not.toBeNull();
        if (syntheticDefsBody !== null) {
            expect(extractSettingOptionLabels(syntheticDefsBody)).toEqual([
                "Keep Both Now",
                "Newest wins"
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
        expect(badNoticeMatch?.[1]).toBe("Sync Failed Now.");
        expect(isSentenceCase(badNoticeMatch?.[1] ?? "")).toBe(false);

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
            const strippedSource: string =
                rulesUtils.stripCommentsPreservingNewlines(file.content);
            for (const command of extractAddCommandBlocks(
                file.content,
                rulesUtils
            )) {
                if (command.commandName !== "") {
                    extractedLiterals.push(command.commandName);
                    expect(
                        isSentenceCase(command.commandName),
                        `${file.relativePath} contains non-Sentence-case command name: "${command.commandName}"`
                    ).toBe(true);
                }
            }
            const defsBody: BalancedBlockResult | null =
                extractSettingDefinitionsBody(file.content, rulesUtils);
            if (defsBody !== null) {
                for (const optionLabel of extractSettingOptionLabels(defsBody)) {
                    extractedLiterals.push(optionLabel);
                    expect(
                        isSentenceCase(optionLabel),
                        `${file.relativePath} contains non-Sentence-case dropdown option: "${optionLabel}"`
                    ).toBe(true);
                }
                for (const defPlaceholder of extractSettingPlaceholders(defsBody)) {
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
                    const literal: string = match[1] ?? "";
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
                let exprMatch: RegExpExecArray | null = exprRegex.exec(
                    strippedSource
                );
                while (exprMatch !== null) {
                    const expression: string = exprMatch[1] ?? "";
                    QUOTED_STRING_LITERAL_REGEX.lastIndex = 0;
                    let literalMatch: RegExpExecArray | null =
                        QUOTED_STRING_LITERAL_REGEX.exec(expression);
                    while (literalMatch !== null) {
                        const literal: string = literalMatch[1] ?? "";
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
                const placeholder: string = placeholderMatch[1] ?? "";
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
            "Automatically sync local file changes shortly after editing (disabled by default)."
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
            "Newline-separated glob patterns or folder paths to exclude from synchronization (for example, assets/** or *.pdf)."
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
        expect(extractedLiterals).toContain("Mobile and network");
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
