import { normalizePath } from "obsidian";
import type { SkippedPathWarningTracker } from "../types";

export const MAX_SKIPPED_PATH_DISPLAY_LENGTH: number = 256;
export const MAX_SKIPPED_PATH_WARNINGS: number = 100;
export const MAX_WALK_DEPTH: number = 64;
export const MAX_WALK_ITEMS: number = 100_000;
export const PLUGIN_DATA_RELATIVE_PATH: string = "plugins/vaultdav/data.json";
export const SYNC_HISTORY_RELATIVE_PATH: string =
    "plugins/vaultdav/sync-history.json";
export const SYNC_STATE_RELATIVE_PATH: string =
    "plugins/vaultdav/sync-state.json";

export const BACKSLASH_REGEX: RegExp = /\\/g;
export const DOTS_ONLY_REGEX: RegExp = /^\.+$/;
export const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set<string>([
    "__proto__",
    "constructor",
    "prototype"
]);
export const LEADING_SLASHES_REGEX: RegExp = /^\/+/;
export const TRAILING_DOT_OR_SPACE_REGEX: RegExp = /[. ]$/;
export const TRAILING_SLASHES_REGEX: RegExp = /\/+$/;

const CONFLICT_COPY_FILENAME_REGEX: RegExp =
    /^(.+)\.conflict-(\d{8}-\d{6})(?:-\d+)?(\.[^./]+)?$/i;
const OBSIDIAN_MUTATED_SPACE_REGEX: RegExp = /[\u00a0\u202f]/;

function buildConfigScopedFilePath(
    configDir: string,
    relativePath: string
): string {
    const normalizedConfigDir: string = normalizeVaultPath(configDir);
    if (normalizedConfigDir === "") {
        throw new Error(`Invalid Obsidian configDir: ${configDir}`);
    }
    return `${normalizedConfigDir}/${relativePath}`;
}

export function countNormalizedPathDepth(normalizedPath: string): number {
    if (normalizedPath === "") {
        return 0;
    }
    let depth: number = 1;
    for (let i: number = 0; i < normalizedPath.length; i += 1) {
        if (normalizedPath.charCodeAt(i) === 47) {
            depth += 1;
        }
    }
    return depth;
}

export function createSkippedPathWarningTracker(
    maxWarnings: number = MAX_SKIPPED_PATH_WARNINGS
): SkippedPathWarningTracker {
    const safeMax: number =
        Number.isFinite(maxWarnings) && maxWarnings >= 1
            ? Math.min(MAX_SKIPPED_PATH_WARNINGS, Math.floor(maxWarnings))
            : MAX_SKIPPED_PATH_WARNINGS;
    return {
        emitted: 0,
        maxWarnings: safeMax,
        omitted: 0
    };
}

export function formatSkippedPathForLog(rawPath: string): string {
    const limit: number = MAX_SKIPPED_PATH_DISPLAY_LENGTH;
    let sanitized: string = "";
    let truncated: boolean = false;
    for (let i: number = 0; i < rawPath.length; i += 1) {
        const code: number = rawPath.charCodeAt(i);
        const isEscapedControl: boolean =
            code <= 0x1f ||
            code === 0x7f ||
            (code >= 0x202a && code <= 0x202e) ||
            (code >= 0x2066 && code <= 0x2069);
        const piece: string = isEscapedControl
            ? `\\u${code.toString(16).padStart(4, "0")}`
            : rawPath.charAt(i);
        if (
            !isEscapedControl &&
            code >= 0xd800 &&
            code <= 0xdbff &&
            sanitized.length + 2 > limit
        ) {
            truncated = true;
            break;
        }
        if (sanitized.length + piece.length > limit) {
            const remaining: number = limit - sanitized.length;
            if (remaining > 0) {
                sanitized += piece.slice(0, remaining);
            }
            truncated = true;
            break;
        }
        sanitized += piece;
    }
    return truncated ? `${sanitized}...` : sanitized;
}

export function getFolderLevels(
    path: string,
    isDirectory: boolean = false
): string[] {
    const normalized: string = normalizeVaultPath(path);
    if (normalized === "") {
        return [];
    }
    return getNormalizedFolderLevels(normalized, isDirectory);
}

export function getNormalizedFolderLevels(
    normalizedPath: string,
    isDirectory: boolean = false
): string[] {
    if (normalizedPath === "") {
        return [];
    }
    const levels: string[] = [];
    let slashIndex: number = normalizedPath.indexOf("/");
    while (slashIndex !== -1) {
        levels.push(normalizedPath.slice(0, slashIndex));
        slashIndex = normalizedPath.indexOf("/", slashIndex + 1);
    }
    if (isDirectory) {
        levels.push(normalizedPath);
    }
    return levels;
}

export function getParentPath(path: string): string {
    const normalized: string = normalizeVaultPath(path);
    return getParentPathNormalized(normalized);
}

export function getParentPathNormalized(normalizedPath: string): string {
    if (normalizedPath === "") {
        return "";
    }
    const lastSlash: number = normalizedPath.lastIndexOf("/");
    return lastSlash === -1 ? "" : normalizedPath.slice(0, lastSlash);
}

export function getPathDepth(path: string): number {
    return countNormalizedPathDepth(normalizeVaultPath(path));
}

export function getPluginDataFilePath(configDir: string): string {
    return buildConfigScopedFilePath(configDir, PLUGIN_DATA_RELATIVE_PATH);
}

export function getSyncHistoryFilePath(configDir: string): string {
    return buildConfigScopedFilePath(configDir, SYNC_HISTORY_RELATIVE_PATH);
}

export function getSyncStateFilePath(configDir: string): string {
    return buildConfigScopedFilePath(configDir, SYNC_STATE_RELATIVE_PATH);
}

export function hasControlChars(value: string): boolean {
    for (let i: number = 0; i < value.length; i += 1) {
        const code: number = value.charCodeAt(i);
        if (code <= 0x1f || code === 0x7f) {
            return true;
        }
    }
    return false;
}

export function isExplicitRootPath(path: string): boolean {
    if (hasControlChars(path)) {
        return false;
    }
    const trimmed: string = path.trim();
    return trimmed === "" || trimmed === "/";
}

export function isInvalidPathSegment(segment: string): boolean {
    const trimmedSegment: string = segment.trim();
    return (
        trimmedSegment === "" ||
        trimmedSegment !== segment ||
        DOTS_ONLY_REGEX.test(trimmedSegment) ||
        TRAILING_DOT_OR_SPACE_REGEX.test(segment) ||
        OBSIDIAN_MUTATED_SPACE_REGEX.test(segment) ||
        segment.includes(":") ||
        FORBIDDEN_OBJECT_KEYS.has(trimmedSegment.toLowerCase())
    );
}

function isValidConflictStamp(stamp: string): boolean {
    if (stamp.length !== 15) {
        return false;
    }
    const year: number = Number.parseInt(stamp.slice(0, 4), 10);
    const month: number = Number.parseInt(stamp.slice(4, 6), 10);
    const day: number = Number.parseInt(stamp.slice(6, 8), 10);
    const hour: number = Number.parseInt(stamp.slice(9, 11), 10);
    const minute: number = Number.parseInt(stamp.slice(11, 13), 10);
    const second: number = Number.parseInt(stamp.slice(13, 15), 10);
    if (
        month < 1 ||
        month > 12 ||
        day < 1 ||
        day > 31 ||
        hour > 23 ||
        minute > 59 ||
        second > 59
    ) {
        return false;
    }
    const checkDate: Date = new Date(Date.UTC(year, month - 1, day));
    return (
        checkDate.getUTCFullYear() === year &&
        checkDate.getUTCMonth() === month - 1 &&
        checkDate.getUTCDate() === day
    );
}

export function normalizeVaultPath(path: string): string {
    if (hasControlChars(path)) {
        return "";
    }
    const trimmed: string = path
        .normalize("NFC")
        .trim()
        .replace(BACKSLASH_REGEX, "/");
    if (trimmed === "" || trimmed === "/" || DOTS_ONLY_REGEX.test(trimmed)) {
        return "";
    }
    for (const rawSegment of trimmed.split("/")) {
        if (rawSegment === "") {
            continue;
        }
        if (isInvalidPathSegment(rawSegment)) {
            return "";
        }
    }
    const normalized: string = normalizePath(trimmed)
        .replace(BACKSLASH_REGEX, "/")
        .replace(LEADING_SLASHES_REGEX, "")
        .replace(TRAILING_SLASHES_REGEX, "");
    if (
        normalized === "" ||
        normalized === "/" ||
        DOTS_ONLY_REGEX.test(normalized)
    ) {
        return "";
    }
    if (normalized !== trimmed) {
        for (const segment of normalized.split("/")) {
            if (isInvalidPathSegment(segment)) {
                return "";
            }
        }
    }
    return normalized;
}

export function parseConflictCopyPath(
    path: string
): { originalPath: string; timestampUtc: string } | null {
    const normalized: string = normalizeVaultPath(path);
    if (normalized === "") {
        return null;
    }
    const parent: string = getParentPathNormalized(normalized);
    const lastSlash: number = normalized.lastIndexOf("/");
    const fileName: string =
        lastSlash === -1 ? normalized : normalized.slice(lastSlash + 1);
    const match: RegExpExecArray | null =
        CONFLICT_COPY_FILENAME_REGEX.exec(fileName);
    if (match === null) {
        return null;
    }
    const stem: string = match[1] ?? "";
    const stamp: string = match[2] ?? "";
    const ext: string = match[3] ?? "";
    if (stem === "" || !isValidConflictStamp(stamp)) {
        return null;
    }
    const originalFileName: string = `${stem}${ext}`;
    const originalPath: string = normalizeVaultPath(
        parent === "" ? originalFileName : `${parent}/${originalFileName}`
    );
    if (originalPath === "") {
        return null;
    }
    const timestampUtc: string =
        `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)} ` +
        `${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)} UTC`;
    return {
        originalPath,
        timestampUtc
    };
}
