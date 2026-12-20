import type { CompiledIgnoreRule, ConfigSyncOptions } from "../types";
import {
    BACKSLASH_REGEX,
    DOTS_ONLY_REGEX,
    hasControlChars,
    LEADING_SLASHES_REGEX,
    normalizeVaultPath,
    parseConflictCopyPath,
    TRAILING_SLASHES_REGEX
} from "./paths";

interface CompiledIgnoreIndex {
    readonly anchoredExactPaths: ReadonlySet<string>;
    readonly unanchoredExactSegments: ReadonlySet<string>;
    readonly wildcardRules: ReadonlyArray<CompiledIgnoreRule>;
}

export const DEFAULT_CONFIG_SYNC_OPTIONS: Readonly<ConfigSyncOptions> =
    Object.freeze<ConfigSyncOptions>({
        syncConfigAppearance: false,
        syncConfigCoreSettings: false,
        syncConfigPluginList: false
    });
export const MAX_IGNORE_COMPILE_WARNINGS: number = 10;
export const MAX_IGNORE_FILE_BYTES: number = 64 * 1024;
export const MAX_IGNORE_PATTERN_LENGTH: number = 256;
export const MAX_IGNORE_PATTERNS: number = 500;
export const VAULTDAV_IGNORE_FILE_PATH: string = ".vaultdavignore";

const COMPILED_IGNORE_INDEX_CACHE: WeakMap<
    ReadonlyArray<CompiledIgnoreRule>,
    CompiledIgnoreIndex
> = new WeakMap<ReadonlyArray<CompiledIgnoreRule>, CompiledIgnoreIndex>();
const CONFIG_SYNC_OPTIONS_BY_MASK: ReadonlyArray<Readonly<ConfigSyncOptions>> =
    Object.freeze<ReadonlyArray<Readonly<ConfigSyncOptions>>>([
        DEFAULT_CONFIG_SYNC_OPTIONS,
        Object.freeze<ConfigSyncOptions>({ syncConfigAppearance: true, syncConfigCoreSettings: false, syncConfigPluginList: false }),
        Object.freeze<ConfigSyncOptions>({ syncConfigAppearance: false, syncConfigCoreSettings: true, syncConfigPluginList: false }),
        Object.freeze<ConfigSyncOptions>({ syncConfigAppearance: true, syncConfigCoreSettings: true, syncConfigPluginList: false }),
        Object.freeze<ConfigSyncOptions>({ syncConfigAppearance: false, syncConfigCoreSettings: false, syncConfigPluginList: true }),
        Object.freeze<ConfigSyncOptions>({ syncConfigAppearance: true, syncConfigCoreSettings: false, syncConfigPluginList: true }),
        Object.freeze<ConfigSyncOptions>({ syncConfigAppearance: false, syncConfigCoreSettings: true, syncConfigPluginList: true }),
        Object.freeze<ConfigSyncOptions>({ syncConfigAppearance: true, syncConfigCoreSettings: true, syncConfigPluginList: true })
    ]);
const CONSECUTIVE_SLASHES_REGEX: RegExp = /\/{2,}/g;
const FNV1A_32_OFFSET_A: number = 0x811c9dc5;
const FNV1A_32_OFFSET_B: number = 0x9e3779b9;
const FNV1A_32_PRIME: number = 0x01000193;
const FORBIDDEN_CONFIG_DIR_SEGMENTS_LOWER: ReadonlySet<string> = new Set<string>([
    ".ds_store", ".git", ".svn", ".trash", "desktop.ini", "node_modules", "thumbs.db"
]);
const HARD_DENIED_CONFIG_FILES_LOWER: ReadonlySet<string> = new Set<string>([
    "workspace-mobile.json", "workspace.json", "workspaces.json"
]);
const IGNORED_SEGMENTS_LOWER: ReadonlySet<string> = new Set<string>([
    "desktop.ini", "node_modules", "thumbs.db"
]);
const LINE_SPLIT_REGEX: RegExp = /\r\n?|\n/;
const MULTI_STAR_REGEX: RegExp = /\*{2,}/g;
const PATH_SEPARATOR_REGEX: RegExp = /[/\\]/;

function buildCompiledIgnoreIndex(customMatchers: ReadonlyArray<CompiledIgnoreRule>): CompiledIgnoreIndex | null {
    const anchoredExactPaths: Set<string> = new Set<string>();
    const unanchoredExactSegments: Set<string> = new Set<string>();
    const wildcardRules: CompiledIgnoreRule[] = [];
    for (const rule of customMatchers) {
        if (!isDeeplyFrozenIgnoreRule(rule)) {
            return null;
        }
        if (rule.segments.length === 0) {
            continue;
        }
        if (ruleHasWildcard(rule)) {
            wildcardRules.push(rule);
        } else if (rule.anchored) {
            anchoredExactPaths.add(rule.segments.join("/"));
        } else {
            unanchoredExactSegments.add(rule.segments[0] ?? "");
        }
    }
    return Object.freeze<CompiledIgnoreIndex>({
        anchoredExactPaths,
        unanchoredExactSegments,
        wildcardRules: Object.freeze(wildcardRules)
    });
}

export function buildIgnorePatternForPath(
    path: string,
    isDirectory: boolean,
    configDir: string = "",
    configSyncOptions?: ConfigSyncOptions
): string {
    if (typeof path !== "string" || hasControlChars(path)) {
        throw new Error("Invalid path for ignore pattern.");
    }
    const normalized: string = normalizeVaultPath(path);
    if (normalized === "" || isExcludedPath(path, configDir, undefined, configSyncOptions)) {
        throw new Error("Invalid or excluded path for ignore pattern.");
    }
    if (normalized.includes("*") || normalized.includes("?")) {
        throw new Error("Path contains unsupported wildcard characters for ignore pattern.");
    }
    const pattern: string = isDirectory ? `/${normalized}/**` : `/${normalized}`;
    if (pattern.length > MAX_IGNORE_PATTERN_LENGTH) {
        throw new Error(`Ignore pattern exceeds maximum length of ${MAX_IGNORE_PATTERN_LENGTH} characters.`);
    }
    return pattern;
}

function compileIgnoreInputChunk(
    rawInput: string,
    compiled: CompiledIgnoreRule[],
    warnings: string[] | undefined,
    warningState: { rejectionCount: number; truncationWarned: boolean }
): boolean {
    const withoutBom: string = rawInput.startsWith("\uFEFF")
        ? rawInput.slice(1)
        : rawInput;
    const lines: string[] = withoutBom.split(LINE_SPLIT_REGEX);
    for (const rawLine of lines) {
        const trimmed: string = rawLine.trim();
        if (trimmed === "" || trimmed.startsWith("#")) {
            continue;
        }
        if (compiled.length >= MAX_IGNORE_PATTERNS) {
            if (!warningState.truncationWarned) {
                warningState.truncationWarned = true;
                warnings?.push(
                    `Ignore rules exceeded maximum limit of ${MAX_IGNORE_PATTERNS}; remaining patterns were ignored.`
                );
            }
            return true;
        }
        const parsed: { error?: string; rule?: CompiledIgnoreRule } =
            compileSingleIgnoreLine(trimmed);
        if (parsed.rule !== undefined) {
            compiled.push(parsed.rule);
        } else if (
            parsed.error !== undefined &&
            warningState.rejectionCount < MAX_IGNORE_COMPILE_WARNINGS
        ) {
            warningState.rejectionCount += 1;
            warnings?.push(parsed.error);
        }
    }
    return false;
}

export function compileIgnorePatterns(
    rawInputs: ReadonlyArray<string>,
    warnings?: string[]
): ReadonlyArray<CompiledIgnoreRule> {
    const compiled: CompiledIgnoreRule[] = [];
    const warningState: { rejectionCount: number; truncationWarned: boolean } = {
        rejectionCount: 0,
        truncationWarned: false
    };
    for (const rawInput of rawInputs) {
        if (typeof rawInput !== "string" || rawInput === "") {
            continue;
        }
        const truncated: boolean = compileIgnoreInputChunk(
            rawInput,
            compiled,
            warnings,
            warningState
        );
        if (truncated) {
            break;
        }
    }
    return Object.freeze(compiled);
}

function compileSingleIgnoreLine(trimmed: string): { error?: string; rule?: CompiledIgnoreRule } {
    if (trimmed.length > MAX_IGNORE_PATTERN_LENGTH) {
        return { error: `Skipped ignore pattern exceeding ${MAX_IGNORE_PATTERN_LENGTH} characters.` };
    }
    const nfcLine: string = trimmed.normalize("NFC");
    if (nfcLine.length > MAX_IGNORE_PATTERN_LENGTH) {
        return { error: `Skipped ignore pattern exceeding ${MAX_IGNORE_PATTERN_LENGTH} characters.` };
    }
    if (hasControlChars(nfcLine)) {
        return { error: "Skipped ignore pattern containing control characters." };
    }
    const slashed: string = nfcLine.replace(BACKSLASH_REGEX, "/");
    const hasSlash: boolean = slashed.includes("/");
    const collapsed: string = slashed
        .replace(CONSECUTIVE_SLASHES_REGEX, "/")
        .replace(LEADING_SLASHES_REGEX, "")
        .replace(TRAILING_SLASHES_REGEX, "");
    if (collapsed === "") {
        return { error: "Skipped empty ignore pattern." };
    }
    const normalizedSegments: string[] = [];
    const wildcardFlags: boolean[] = [];
    for (const rawSegment of collapsed.split("/")) {
        const trimmedSegment: string = rawSegment.trim();
        if (rawSegment === "" || DOTS_ONLY_REGEX.test(rawSegment) || DOTS_ONLY_REGEX.test(trimmedSegment)) {
            return { error: "Skipped ignore pattern containing an invalid traversal segment." };
        }
        const lowerSegment: string = rawSegment.toLowerCase();
        const normalizedSegment: string =
            lowerSegment === "**" ? "**" : lowerSegment.replace(MULTI_STAR_REGEX, "*");
        if (normalizedSegment === "**" && normalizedSegments[normalizedSegments.length - 1] === "**") {
            continue;
        }
        normalizedSegments.push(normalizedSegment);
        wildcardFlags.push(normalizedSegment.includes("*") || normalizedSegment.includes("?"));
    }
    if (normalizedSegments.length > 1 && normalizedSegments[normalizedSegments.length - 1] === "**") {
        normalizedSegments.pop();
        wildcardFlags.pop();
    }
    return {
        rule: Object.freeze<CompiledIgnoreRule>({
            anchored: hasSlash,
            hasWildcard: Object.freeze(wildcardFlags),
            segments: Object.freeze(normalizedSegments)
        })
    };
}

export function computeIgnoreRulesSignature(
    matchers: ReadonlyArray<CompiledIgnoreRule>,
    configSyncOptions?: ConfigSyncOptions
): string {
    const safeConfig: Readonly<ConfigSyncOptions> =
        sanitizeConfigSyncOptions(configSyncOptions);
    const configMask: number =
        (safeConfig.syncConfigAppearance ? 1 : 0) |
        (safeConfig.syncConfigCoreSettings ? 2 : 0) |
        (safeConfig.syncConfigPluginList ? 4 : 0);
    if (configMask === 0 && matchers.length === 0) {
        return "";
    }
    const tuples: string[] = [];
    if (configMask > 0) {
        tuples.push(`C:${configMask}`);
    }
    for (const rule of matchers) {
        const prefix: string = rule.anchored ? "A:" : "U:";
        tuples.push(`${prefix}${rule.segments.join("/")}`);
    }
    const canonical: string = tuples.join("\n");
    const hexA: string = fnv1a32HashForward(canonical)
        .toString(16)
        .padStart(8, "0");
    const hexB: string = fnv1a32HashReverse(canonical)
        .toString(16)
        .padStart(8, "0");
    if (configMask > 0) {
        return `v2:c${configMask}:${matchers.length}:${hexA}${hexB}`;
    }
    return `v1:${matchers.length}:${hexA}${hexB}`;
}

function fnv1a32HashForward(text: string): number {
    let hash: number = FNV1A_32_OFFSET_A;
    for (let i: number = 0; i < text.length; i += 1) {
        const code: number = text.charCodeAt(i);
        hash ^= code & 0xff;
        hash = Math.imul(hash, FNV1A_32_PRIME) >>> 0;
        hash ^= (code >>> 8) & 0xff;
        hash = Math.imul(hash, FNV1A_32_PRIME) >>> 0;
    }
    return hash >>> 0;
}

function fnv1a32HashReverse(text: string): number {
    let hash: number = FNV1A_32_OFFSET_B;
    for (let i: number = text.length - 1; i >= 0; i -= 1) {
        const code: number = text.charCodeAt(i);
        hash ^= (code >>> 8) & 0xff;
        hash = Math.imul(hash, FNV1A_32_PRIME) >>> 0;
        hash ^= code & 0xff;
        hash = Math.imul(hash, FNV1A_32_PRIME) >>> 0;
    }
    return hash >>> 0;
}

function getCompiledIgnoreIndex(customMatchers: ReadonlyArray<CompiledIgnoreRule>): CompiledIgnoreIndex | null {
    if (!Object.isFrozen(customMatchers)) {
        return null;
    }
    const cached: CompiledIgnoreIndex | undefined = COMPILED_IGNORE_INDEX_CACHE.get(customMatchers);
    if (cached !== undefined) {
        return cached;
    }
    const built: CompiledIgnoreIndex | null = buildCompiledIgnoreIndex(customMatchers);
    if (built !== null) {
        COMPILED_IGNORE_INDEX_CACHE.set(customMatchers, built);
    }
    return built;
}

export function hasEnabledConfigSync(options?: ConfigSyncOptions): boolean {
    const safe: Readonly<ConfigSyncOptions> =
        sanitizeConfigSyncOptions(options);
    return (
        safe.syncConfigAppearance ||
        safe.syncConfigCoreSettings ||
        safe.syncConfigPluginList
    );
}

function hasExcludedBuiltInSegment(lowerPath: string): boolean {
    const pathLen: number = lowerPath.length;
    let segStart: number = 0;
    while (segStart <= pathLen) {
        const slashIdx: number = lowerPath.indexOf("/", segStart);
        const segEnd: number = slashIdx === -1 ? pathLen : slashIdx;
        const segLen: number = segEnd - segStart;
        if (segLen > 0) {
            if (lowerPath.charCodeAt(segStart) === 46) {
                return true;
            }
            if (
                (segLen === 9 || segLen === 11 || segLen === 12) &&
                IGNORED_SEGMENTS_LOWER.has(lowerPath.slice(segStart, segEnd))
            ) {
                return true;
            }
        }
        if (slashIdx === -1) {
            break;
        }
        segStart = slashIdx + 1;
    }
    return false;
}

function isAllowedConfigRelativePath(
    relativeLower: string,
    options: Readonly<ConfigSyncOptions>
): boolean {
    if (isEnabledRootConfigFile(relativeLower, options)) {
        return true;
    }
    if (
        options.syncConfigAppearance &&
        (relativeLower === "themes" ||
            relativeLower.startsWith("themes/") ||
            relativeLower === "snippets" ||
            relativeLower.startsWith("snippets/"))
    ) {
        return true;
    }
    if (relativeLower.includes("/")) {
        return false;
    }
    const parsedConflict: { originalPath: string; timestampUtc: string } | null =
        parseConflictCopyPath(relativeLower);
    return (
        parsedConflict !== null &&
        isEnabledRootConfigFile(
            parsedConflict.originalPath.toLowerCase(),
            options
        )
    );
}

export function isConfigDirProtectedRootPath(
    normalizedPath: string,
    normalizedConfigDirLower: string,
    configSyncOptions?: ConfigSyncOptions
): boolean {
    if (normalizedPath === "" || normalizedConfigDirLower === "") {
        return false;
    }
    const lowerPath: string = normalizedPath.toLowerCase();
    if (
        normalizedConfigDirLower.length > lowerPath.length &&
        normalizedConfigDirLower.charCodeAt(lowerPath.length) === 47 &&
        normalizedConfigDirLower.startsWith(lowerPath)
    ) {
        return true;
    }
    return (
        hasEnabledConfigSync(configSyncOptions) &&
        lowerPath === normalizedConfigDirLower
    );
}

function isDeeplyFrozenIgnoreRule(rule: CompiledIgnoreRule): boolean {
    return (
        Object.isFrozen(rule) &&
        Object.isFrozen(rule.segments) &&
        (rule.hasWildcard === undefined || Object.isFrozen(rule.hasWildcard))
    );
}

function isEnabledRootConfigFile(
    relativeLower: string,
    options: Readonly<ConfigSyncOptions>
): boolean {
    if (options.syncConfigAppearance && relativeLower === "appearance.json") {
        return true;
    }
    if (
        options.syncConfigCoreSettings &&
        (relativeLower === "app.json" ||
            relativeLower === "core-plugins.json" ||
            relativeLower === "hotkeys.json")
    ) {
        return true;
    }
    return (
        options.syncConfigPluginList &&
        relativeLower === "community-plugins.json"
    );
}

function isExcludedConfigDirPath(
    lowerPath: string,
    normalizedConfigDirLower: string,
    customMatchers: ReadonlyArray<CompiledIgnoreRule> | undefined,
    configSyncOptions: ConfigSyncOptions | undefined
): boolean {
    const safeOptions: Readonly<ConfigSyncOptions> =
        sanitizeConfigSyncOptions(configSyncOptions);
    if (
        !hasEnabledConfigSync(safeOptions) ||
        !isSafeConfigDirForSync(normalizedConfigDirLower)
    ) {
        return true;
    }
    if (lowerPath === normalizedConfigDirLower) {
        return matchesCustomIgnoreMatchers(lowerPath, customMatchers);
    }
    const relativeLower: string = lowerPath.slice(
        normalizedConfigDirLower.length + 1
    );
    if (
        relativeLower === "" ||
        hasExcludedBuiltInSegment(relativeLower) ||
        relativeLower === "plugins" ||
        relativeLower.startsWith("plugins/") ||
        HARD_DENIED_CONFIG_FILES_LOWER.has(relativeLower)
    ) {
        return true;
    }
    if (!isAllowedConfigRelativePath(relativeLower, safeOptions)) {
        return true;
    }
    return matchesCustomIgnoreMatchers(lowerPath, customMatchers);
}

export function isExcludedNormalizedPath(
    normalizedPath: string,
    normalizedConfigDirLower: string = "",
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
    configSyncOptions?: ConfigSyncOptions
): boolean {
    if (normalizedPath === "") {
        return true;
    }
    const lower: string = normalizedPath.toLowerCase();
    if (matchesConfigDirPrefix(lower, normalizedConfigDirLower)) {
        return isExcludedConfigDirPath(
            lower,
            normalizedConfigDirLower,
            customMatchers,
            configSyncOptions
        );
    }
    if (hasExcludedBuiltInSegment(lower)) {
        return true;
    }
    return matchesCustomIgnoreMatchers(lower, customMatchers);
}

export function isExcludedPath(
    path: string,
    configDir: string = "",
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
    configSyncOptions?: ConfigSyncOptions
): boolean {
    if (hasControlChars(path)) {
        return true;
    }
    const normalized: string = normalizeVaultPath(path);
    if (normalized === "") {
        return true;
    }
    const normalizedConfigDirLower: string | null =
        normalizeConfigDirForExclusion(configDir);
    if (normalizedConfigDirLower === null) {
        return true;
    }
    return isExcludedNormalizedPath(
        normalized,
        normalizedConfigDirLower,
        customMatchers,
        configSyncOptions
    );
}

export function isRawPathExcluded(
    rawPath: string,
    configDir: string = "",
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
    configSyncOptions?: ConfigSyncOptions
): boolean {
    const normalizedConfigDirLower: string | null =
        normalizeConfigDirForExclusion(configDir);
    if (normalizedConfigDirLower === null) {
        return true;
    }
    const segments: string[] = [];
    for (const part of rawPath.split(PATH_SEPARATOR_REGEX)) {
        if (part !== "") {
            segments.push(part.normalize("NFC").toLowerCase());
        }
    }
    if (segments.length === 0) {
        return true;
    }
    return isExcludedNormalizedPath(
        segments.join("/"),
        normalizedConfigDirLower,
        customMatchers,
        configSyncOptions
    );
}

function isSafeConfigDirForSync(normalizedConfigDirLower: string): boolean {
    const dirLen: number = normalizedConfigDirLower.length;
    if (dirLen === 0) {
        return false;
    }
    let segStart: number = 0;
    while (segStart <= dirLen) {
        const slashIdx: number = normalizedConfigDirLower.indexOf("/", segStart);
        const segEnd: number = slashIdx === -1 ? dirLen : slashIdx;
        const segment: string = normalizedConfigDirLower.slice(segStart, segEnd);
        if (
            segment === "" ||
            DOTS_ONLY_REGEX.test(segment) ||
            FORBIDDEN_CONFIG_DIR_SEGMENTS_LOWER.has(segment)
        ) {
            return false;
        }
        if (slashIdx !== -1 && segment.charCodeAt(0) === 46) {
            return false;
        }
        if (slashIdx === -1) {
            break;
        }
        segStart = slashIdx + 1;
    }
    return true;
}

function matchAnchoredRule(
    rule: CompiledIgnoreRule,
    pathSegments: ReadonlyArray<string>
): boolean {
    const ruleSegments: ReadonlyArray<string> = rule.segments;
    const wildcardFlags: ReadonlyArray<boolean> | undefined = rule.hasWildcard;
    const ruleLen: number = ruleSegments.length;
    const pathLen: number = pathSegments.length;
    if (ruleLen === 0) {
        return false;
    }
    let ruleIndex: number = 0;
    let pathIndex: number = 0;
    let starRuleIndex: number = -1;
    let starPathIndex: number = 0;

    while (pathIndex < pathLen) {
        if (ruleIndex === ruleLen) {
            return true;
        }
        const ruleSegment: string = ruleSegments[ruleIndex] ?? "";
        if (ruleSegment === "**") {
            starRuleIndex = ruleIndex;
            starPathIndex = pathIndex;
            ruleIndex += 1;
            if (ruleIndex === ruleLen) {
                return true;
            }
        } else if (
            matchGlobSegment(
                ruleSegment,
                pathSegments[pathIndex] ?? "",
                wildcardFlags?.[ruleIndex]
            )
        ) {
            ruleIndex += 1;
            pathIndex += 1;
            if (ruleIndex === ruleLen) {
                return true;
            }
        } else if (starRuleIndex !== -1) {
            ruleIndex = starRuleIndex + 1;
            starPathIndex += 1;
            pathIndex = starPathIndex;
        } else {
            return false;
        }
    }
    while (ruleIndex < ruleLen && ruleSegments[ruleIndex] === "**") {
        ruleIndex += 1;
    }
    return ruleIndex === ruleLen;
}

function matchesCompiledIgnoreRule(
    rule: CompiledIgnoreRule,
    pathSegments: ReadonlyArray<string>
): boolean {
    if (rule.segments.length === 0) {
        return false;
    }
    if (!rule.anchored) {
        const patternSegment: string = rule.segments[0] ?? "";
        const hasWildcard: boolean | undefined = rule.hasWildcard?.[0];
        for (const segment of pathSegments) {
            if (matchGlobSegment(patternSegment, segment, hasWildcard)) {
                return true;
            }
        }
        return false;
    }
    return matchAnchoredRule(rule, pathSegments);
}

function matchesConfigDirPrefix(
    lowerPath: string,
    normalizedConfigDirLower: string
): boolean {
    if (normalizedConfigDirLower === "") {
        return false;
    }
    return (
        lowerPath === normalizedConfigDirLower ||
        (lowerPath.length > normalizedConfigDirLower.length &&
            lowerPath.charCodeAt(normalizedConfigDirLower.length) === 47 &&
            lowerPath.startsWith(normalizedConfigDirLower))
    );
}

function matchesCustomIgnoreMatchers(
    lowerPath: string,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
): boolean {
    if (customMatchers === undefined || customMatchers.length === 0) {
        return false;
    }
    const index: CompiledIgnoreIndex | null = getCompiledIgnoreIndex(customMatchers);
    if (index !== null) {
        return matchesIndexedIgnoreRules(lowerPath, index);
    }
    const segments: string[] = lowerPath.split("/");
    for (const rule of customMatchers) {
        if (matchesCompiledIgnoreRule(rule, segments)) {
            return true;
        }
    }
    return false;
}

function matchesIndexedIgnoreRules(lowerPath: string, index: CompiledIgnoreIndex): boolean {
    const hasAnchored: boolean = index.anchoredExactPaths.size > 0;
    const hasUnanchored: boolean = index.unanchoredExactSegments.size > 0;
    if (hasAnchored && index.anchoredExactPaths.has(lowerPath)) {
        return true;
    }
    if (hasAnchored || hasUnanchored) {
        const pathLen: number = lowerPath.length;
        let segStart: number = 0;
        while (segStart <= pathLen) {
            const slashIdx: number = lowerPath.indexOf("/", segStart);
            if (hasAnchored && slashIdx !== -1 && index.anchoredExactPaths.has(lowerPath.slice(0, slashIdx))) {
                return true;
            }
            if (hasUnanchored) {
                const segEnd: number = slashIdx === -1 ? pathLen : slashIdx;
                if (index.unanchoredExactSegments.has(lowerPath.slice(segStart, segEnd))) {
                    return true;
                }
            }
            if (slashIdx === -1) {
                break;
            }
            segStart = slashIdx + 1;
        }
    }
    if (index.wildcardRules.length === 0) {
        return false;
    }
    const segments: string[] = lowerPath.split("/");
    for (const rule of index.wildcardRules) {
        if (matchesCompiledIgnoreRule(rule, segments)) {
            return true;
        }
    }
    return false;
}

function matchGlobSegment(
    pattern: string,
    text: string,
    knownWildcard?: boolean
): boolean {
    const hasWildcard: boolean =
        knownWildcard !== undefined
            ? knownWildcard
            : pattern.includes("*") || pattern.includes("?");
    if (!hasWildcard) {
        return pattern === text;
    }
    let patternIndex: number = 0;
    let textIndex: number = 0;
    let starPatternIndex: number = -1;
    let starTextIndex: number = 0;
    const patternLen: number = pattern.length;
    const textLen: number = text.length;

    while (textIndex < textLen) {
        const patternChar: string =
            patternIndex < patternLen ? pattern.charAt(patternIndex) : "";
        if (patternChar === "*") {
            starPatternIndex = patternIndex;
            starTextIndex = textIndex;
            patternIndex += 1;
        } else if (
            patternIndex < patternLen &&
            (patternChar === "?" || patternChar === text.charAt(textIndex))
        ) {
            patternIndex += 1;
            textIndex += 1;
        } else if (starPatternIndex !== -1) {
            patternIndex = starPatternIndex + 1;
            starTextIndex += 1;
            textIndex = starTextIndex;
        } else {
            return false;
        }
    }
    while (patternIndex < patternLen && pattern.charAt(patternIndex) === "*") {
        patternIndex += 1;
    }
    return patternIndex === patternLen;
}

function normalizeConfigDirForExclusion(configDir: string): string | null {
    if (configDir === "") {
        return "";
    }
    const normalized: string = normalizeVaultPath(configDir).toLowerCase();
    return normalized === "" ? null : normalized;
}

function ruleHasWildcard(rule: CompiledIgnoreRule): boolean {
    const checkCount: number = rule.anchored ? rule.segments.length : 1;
    for (let i: number = 0; i < checkCount; i += 1) {
        const seg: string = rule.segments[i] ?? "";
        const known: boolean | undefined = rule.hasWildcard?.[i];
        if (seg === "**" || known === true || (known === undefined && (seg.includes("*") || seg.includes("?")))) {
            return true;
        }
    }
    return false;
}

export function sanitizeConfigSyncOptions(value: unknown): Readonly<ConfigSyncOptions> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return DEFAULT_CONFIG_SYNC_OPTIONS;
    }
    const record: Record<string, unknown> = value as Record<string, unknown>;
    const mask: number =
        (Object.hasOwn(record, "syncConfigAppearance") && record.syncConfigAppearance === true ? 1 : 0) |
        (Object.hasOwn(record, "syncConfigCoreSettings") && record.syncConfigCoreSettings === true ? 2 : 0) |
        (Object.hasOwn(record, "syncConfigPluginList") && record.syncConfigPluginList === true ? 4 : 0);
    return CONFIG_SYNC_OPTIONS_BY_MASK[mask] ?? DEFAULT_CONFIG_SYNC_OPTIONS;
}
