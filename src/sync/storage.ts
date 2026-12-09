import type { DataAdapter } from "obsidian";
import { util } from "../utilities";

export const MAX_SAFE_TIMESTAMP_MS: number = 8_640_000_000_000_000;

const FORBIDDEN_STORE_SEGMENTS_LOWER: ReadonlySet<string> = new Set<string>([
    ".ds_store",
    ".git",
    ".svn",
    ".trash",
    "desktop.ini",
    "node_modules",
    "thumbs.db"
]);

export async function ensureStoreParentDirectory(
    adapter: DataAdapter,
    filePath: string
): Promise<void> {
    const levels: string[] = util.getFolderLevels(filePath, false);
    for (const folder of levels) {
        const exists: boolean = await adapter.exists(folder);
        if (!exists) {
            await adapter.mkdir(folder);
        }
    }
}

export function resolvePluginStoreFilePath(
    filePath: string,
    rawConfigDir: string,
    relativePath: string,
    buildExpectedPath: (configDir: string) => string,
    storeLabel: string
): string {
    const normalized: string = util.normalizeVaultPath(filePath);
    if (normalized === "") {
        throw new Error(`Invalid ${storeLabel} file path: ${filePath}`);
    }
    const lower: string = normalized.toLowerCase();
    const expectedSuffix: string = `/${relativePath}`;

    if (rawConfigDir !== "") {
        const normalizedConfigDir: string = util.normalizeVaultPath(rawConfigDir);
        if (normalizedConfigDir === "") {
            throw new Error(`Invalid ${storeLabel} file path: ${filePath}`);
        }
        const configSegments: string[] = normalizedConfigDir
            .toLowerCase()
            .split("/");
        for (const segment of configSegments) {
            if (FORBIDDEN_STORE_SEGMENTS_LOWER.has(segment)) {
                throw new Error(`Invalid ${storeLabel} file path: ${filePath}`);
            }
        }
        const expectedPathLower: string = buildExpectedPath(
            normalizedConfigDir
        ).toLowerCase();
        if (
            lower !== expectedPathLower ||
            !util.isExcludedPath(normalized, normalizedConfigDir)
        ) {
            throw new Error(`Invalid ${storeLabel} file path: ${filePath}`);
        }
        return normalized;
    }

    if (!lower.endsWith(expectedSuffix)) {
        throw new Error(`Invalid ${storeLabel} file path: ${filePath}`);
    }
    const prefixLower: string = lower.slice(
        0,
        lower.length - expectedSuffix.length
    );
    if (
        prefixLower === "" ||
        !prefixLower.startsWith(".") ||
        prefixLower.includes("/") ||
        FORBIDDEN_STORE_SEGMENTS_LOWER.has(prefixLower) ||
        !util.isExcludedPath(normalized, "")
    ) {
        throw new Error(`Invalid ${storeLabel} file path: ${filePath}`);
    }
    return normalized;
}

export function sanitizePositiveTimestamp(value: unknown): number {
    if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        value <= 0 ||
        value > MAX_SAFE_TIMESTAMP_MS
    ) {
        return 0;
    }
    return Math.floor(value);
}

export function stripNullPadding(raw: string): string {
    let start: number = 0;
    let end: number = raw.length;
    while (start < end && raw.charCodeAt(start) === 0) {
        start += 1;
    }
    while (end > start && raw.charCodeAt(end - 1) === 0) {
        end -= 1;
    }
    if (start === 0 && end === raw.length) {
        return raw;
    }
    return raw.slice(start, end);
}
