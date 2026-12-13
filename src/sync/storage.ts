import type { DataAdapter, Stat } from "obsidian";
import { log } from "../log";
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

export function defineOwnProperty<T>(
    target: Record<string, T>,
    key: string,
    value: T
): void {
    Object.defineProperty(target, key, {
        configurable: true,
        enumerable: true,
        value,
        writable: true
    });
}

export async function ensureStoreParentDirectory(
    adapter: DataAdapter,
    filePath: string
): Promise<void> {
    const levels: string[] = util.getFolderLevels(filePath, false);
    for (const folder of levels) {
        const exists: boolean = await adapter.exists(folder);
        if (!exists) {
            try {
                await adapter.mkdir(folder);
            } catch (err: unknown) {
                const existsAfterError: boolean = await adapter
                    .exists(folder)
                    .catch(() => false);
                if (!existsAfterError) {
                    throw err;
                }
            }
        }
    }
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function measureUtf8ByteLength(text: string): number {
    let bytes: number = 0;
    for (let i: number = 0; i < text.length; i += 1) {
        const code: number = text.charCodeAt(i);
        if (code < 0x80) {
            bytes += 1;
        } else if (code < 0x800) {
            bytes += 2;
        } else if (code >= 0xd800 && code <= 0xdbff) {
            const next: number =
                i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
            if (next >= 0xdc00 && next <= 0xdfff) {
                bytes += 4;
                i += 1;
            } else {
                bytes += 3;
            }
        } else {
            bytes += 3;
        }
    }
    return bytes;
}

export async function readBoundedJsonStoreFile(
    adapter: DataAdapter,
    filePath: string,
    maxBytes: number,
    storeLabel: string
): Promise<string | null> {
    const exists: boolean = await adapter.exists(filePath);
    if (!exists) {
        return null;
    }

    if (typeof adapter.stat === "function") {
        let fileStat: Stat | null = null;
        try {
            fileStat = await adapter.stat(filePath);
        } catch (err: unknown) {
            log.error(`Failed to read ${storeLabel} file:`, err);
            throw err;
        }
        if (fileStat !== null) {
            if (fileStat.type !== undefined && fileStat.type !== "file") {
                log.warn(
                    `Expected file for ${storeLabel} store; resetting ${storeLabel}.`
                );
                return null;
            }
            if (Number.isFinite(fileStat.size) && fileStat.size > maxBytes) {
                log.warn(
                    `${capitalizeFirst(storeLabel)} file exceeds maximum allowed size; resetting ${storeLabel}.`
                );
                return null;
            }
        }
    }

    const raw: string = await adapter
        .read(filePath)
        .catch((err: unknown): never => {
            log.error(`Failed to read ${storeLabel} file:`, err);
            throw err;
        });

    if (raw.length > maxBytes || measureUtf8ByteLength(raw) > maxBytes) {
        log.warn(
            `${capitalizeFirst(storeLabel)} file exceeds maximum allowed size; resetting ${storeLabel}.`
        );
        return null;
    }

    return stripNullPadding(raw).trim();
}

export function readOwn(
    record: Readonly<Record<string, unknown>>,
    key: string
): unknown {
    return Object.hasOwn(record, key) ? record[key] : undefined;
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
    const expectedSuffix: string = `/${relativePath.toLowerCase()}`;

    if (rawConfigDir !== "") {
        const normalizedConfigDir: string =
            util.normalizeVaultPath(rawConfigDir);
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
        const expectedPath: string = buildExpectedPath(normalizedConfigDir);
        if (
            lower !== expectedPath.toLowerCase() ||
            !util.isExcludedPath(normalized, normalizedConfigDir)
        ) {
            throw new Error(`Invalid ${storeLabel} file path: ${filePath}`);
        }
        return expectedPath;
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

function capitalizeFirst(value: string): string {
    if (value === "") {
        return value;
    }
    return `${value.charAt(0).toUpperCase()}${value.slice(1)}`;
}

export class AsyncOperationQueue {
    private tail: Promise<void> = Promise.resolve();

    public enqueue<T>(task: () => Promise<T>): Promise<T> {
        const nextPromise: Promise<T> = this.tail.then(task, task);
        this.tail = nextPromise.then(
            () => undefined,
            () => undefined
        );
        return nextPromise;
    }
}

export class ParentDirEnsurer {
    private readonly adapter: DataAdapter;
    private ensured: boolean = false;
    private readonly filePath: string;
    private inFlight: Promise<void> | null = null;

    public constructor(adapter: DataAdapter, filePath: string) {
        this.adapter = adapter;
        this.filePath = filePath;
    }

    public async ensure(): Promise<void> {
        if (this.ensured) {
            return;
        }
        if (this.inFlight !== null) {
            await this.inFlight;
            return;
        }
        const task = async (): Promise<void> => {
            await ensureStoreParentDirectory(this.adapter, this.filePath);
            this.ensured = true;
        };
        const promise: Promise<void> = task();
        this.inFlight = promise;
        try {
            await promise;
        } finally {
            if (this.inFlight === promise) {
                this.inFlight = null;
            }
        }
    }

    public reset(): void {
        this.ensured = false;
    }
}
