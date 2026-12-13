import type { DataAdapter, Stat } from "obsidian";
import { log } from "../log";
import type {
    CompiledIgnoreRule,
    SyncStateData,
    SyncStateRecord
} from "../types";
import { MAX_FILE_SIZE_BYTES, util } from "../utilities";
import {
    ensureStoreParentDirectory,
    resolvePluginStoreFilePath,
    sanitizePositiveTimestamp,
    stripNullPadding
} from "./storage";

export const MAX_SYNCS_SINCE_FULL_WALK: number = 1000;

const CURRENT_STATE_VERSION: number = 1;
const IGNORE_RULES_SIGNATURE_REGEX: RegExp = /^[a-z0-9:_-]{1,64}$/;
const MAX_USER_FILE_SIZE_MB: number = 1024;
const TRAILING_SLASHES_REGEX: RegExp = /\/+$/;

function cloneRecord(record: SyncStateRecord): SyncStateRecord {
    return {
        etag: record.etag,
        isDirectory: record.isDirectory,
        lastSyncTime: record.lastSyncTime,
        localMtime: record.localMtime,
        path: record.path,
        remoteMtime: record.remoteMtime,
        size: record.size
    };
}

function cloneRecordMap(
    source: ReadonlyMap<string, SyncStateRecord>
): Record<string, SyncStateRecord> {
    const copy: Record<string, SyncStateRecord> = {};
    for (const [key, record] of source.entries()) {
        copy[key] = cloneRecord(record);
    }
    return copy;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStateRecords(
    rawRecords: Readonly<Record<string, unknown>>,
    configDir: string
): {
    lowerKeyMap: Map<string, string>;
    records: Map<string, SyncStateRecord>;
} {
    const records: Map<string, SyncStateRecord> = new Map<
        string,
        SyncStateRecord
    >();
    const lowerKeyMap: Map<string, string> = new Map<string, string>();

    for (const [key, val] of Object.entries(rawRecords)) {
        if (!isPlainRecord(val)) {
            continue;
        }
        const normalizedKey: string = util.normalizeVaultPath(key);
        if (
            normalizedKey === "" ||
            util.isExcludedPath(normalizedKey, configDir)
        ) {
            continue;
        }
        const lowerKey: string = normalizedKey.toLowerCase();
        const existingKey: string | undefined = lowerKeyMap.get(lowerKey);
        if (existingKey !== undefined && existingKey !== normalizedKey) {
            records.delete(existingKey);
        }
        lowerKeyMap.set(lowerKey, normalizedKey);
        records.set(normalizedKey, {
            etag: util.normalizeEtag(
                typeof val.etag === "string" ? val.etag : ""
            ),
            isDirectory: Boolean(val.isDirectory),
            lastSyncTime: sanitizePositiveTimestamp(val.lastSyncTime),
            localMtime: sanitizePositiveTimestamp(val.localMtime),
            path: normalizedKey,
            remoteMtime: sanitizePositiveTimestamp(val.remoteMtime),
            size: sanitizeRecordSize(val.size)
        });
    }

    return { lowerKeyMap, records };
}

function sanitizeIgnoreRulesSignature(value: unknown): string {
    if (typeof value !== "string" || !IGNORE_RULES_SIGNATURE_REGEX.test(value)) {
        return "";
    }
    return value;
}

function sanitizeRecordSize(value: unknown): number {
    if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        !Number.isSafeInteger(value) ||
        value < 0
    ) {
        return 0;
    }
    return value;
}

function sanitizeRemoteTarget(value: unknown): string {
    if (typeof value !== "string" || util.hasControlChars(value)) {
        return "";
    }
    const trimmed: string = value.trim();
    if (trimmed === "") {
        return "";
    }
    try {
        const normalized: string = util.normalizeServerUrl(trimmed);
        const parsed: URL = new URL(normalized);
        if (
            (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
            parsed.username !== "" ||
            parsed.password !== "" ||
            parsed.search !== "" ||
            parsed.hash !== ""
        ) {
            return "";
        }
        const cleanPath: string = parsed.pathname.replace(
            TRAILING_SLASHES_REGEX,
            ""
        );
        return `${parsed.origin}${cleanPath}`;
    } catch {
        return "";
    }
}

function sanitizeStateMaxFileSizeMB(value: unknown): number {
    if (
        typeof value === "number" &&
        Number.isFinite(value) &&
        Number.isSafeInteger(value) &&
        value >= 1 &&
        value <= MAX_USER_FILE_SIZE_MB
    ) {
        return value;
    }
    return 0;
}

function sanitizeSyncsSinceFullWalk(value: unknown): number | undefined {
    if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        !Number.isSafeInteger(value) ||
        value < 0
    ) {
        return undefined;
    }
    return Math.min(MAX_SYNCS_SINCE_FULL_WALK, value);
}

export class SyncStateStore {
    private readonly adapter: DataAdapter;
    private readonly configDir: string;
    private ensureParentDirPromise: Promise<void> | null = null;
    private ignoreRulesSignature: string = "";
    private isParentDirEnsured: boolean = false;
    private lowerKeyMap: Map<string, string> = new Map<string, string>();
    private maxFileSizeMB: number = 0;
    private records: Map<string, SyncStateRecord> = new Map<
        string,
        SyncStateRecord
    >();
    private remoteTarget: string = "";
    private savePromise: Promise<void> = Promise.resolve();
    private readonly stateFilePath: string;
    private syncsSinceFullWalk: number | undefined = undefined;

    public constructor(
        adapter: DataAdapter,
        stateFilePath: string,
        configDir: string = ""
    ) {
        this.adapter = adapter;
        this.stateFilePath = resolvePluginStoreFilePath(
            stateFilePath,
            configDir,
            util.SYNC_STATE_RELATIVE_PATH,
            util.getSyncStateFilePath,
            "sync state"
        );
        this.configDir =
            configDir !== "" ? util.normalizeVaultPath(configDir) : "";
    }

    public async clear(): Promise<void> {
        this.records.clear();
        this.lowerKeyMap.clear();
        this.ignoreRulesSignature = "";
        this.maxFileSizeMB = 0;
        this.remoteTarget = "";
        this.syncsSinceFullWalk = undefined;
        await this.save();
    }

    public async ensureParentDirectory(): Promise<void> {
        if (this.isParentDirEnsured === true) {
            return;
        }
        if (this.ensureParentDirPromise !== null) {
            await this.ensureParentDirPromise;
            return;
        }
        const task = async (): Promise<void> => {
            await ensureStoreParentDirectory(this.adapter, this.stateFilePath);
            this.isParentDirEnsured = true;
        };
        const promise: Promise<void> = task();
        this.ensureParentDirPromise = promise;
        try {
            await promise;
        } finally {
            if (this.ensureParentDirPromise === promise) {
                this.ensureParentDirPromise = null;
            }
        }
    }

    public getAll(): Record<string, SyncStateRecord> {
        return cloneRecordMap(this.records);
    }

    public getIgnoreRulesSignature(): string {
        return this.ignoreRulesSignature;
    }

    public getMaxFileSizeMB(): number {
        return this.maxFileSizeMB;
    }

    public getRecord(path: string): SyncStateRecord | undefined {
        const normalized: string = util.normalizeVaultPath(path);
        if (normalized === "" || util.isExcludedPath(normalized, this.configDir)) {
            return undefined;
        }
        const direct: SyncStateRecord | undefined = this.records.get(normalized);
        if (direct !== undefined) {
            return cloneRecord(direct);
        }
        const matchedKey: string | undefined = this.lowerKeyMap.get(
            normalized.toLowerCase()
        );
        if (matchedKey !== undefined) {
            const matched: SyncStateRecord | undefined =
                this.records.get(matchedKey);
            return matched !== undefined ? cloneRecord(matched) : undefined;
        }
        return undefined;
    }

    public getRemoteTarget(): string {
        return this.remoteTarget;
    }

    public getSyncsSinceFullWalk(): number | undefined {
        return this.syncsSinceFullWalk;
    }

    public async load(): Promise<SyncStateData> {
        await this.savePromise;
        const exists: boolean = await this.adapter.exists(this.stateFilePath);
        if (!exists) {
            return this.resetInMemoryState();
        }

        if (typeof this.adapter.stat === "function") {
            const fileStat: Stat | null = await this.adapter.stat(
                this.stateFilePath
            );
            if (
                fileStat !== null &&
                Number.isFinite(fileStat.size) &&
                fileStat.size > MAX_FILE_SIZE_BYTES
            ) {
                log.warn(
                    "Sync state file exceeds maximum allowed size; resetting state."
                );
                return this.resetInMemoryState();
            }
        }

        const raw: string = await this.adapter
            .read(this.stateFilePath)
            .catch((err: unknown): never => {
                log.error("Failed to read sync state file:", err);
                throw err;
            });

        if (raw.length > MAX_FILE_SIZE_BYTES) {
            log.warn(
                "Sync state file exceeds maximum allowed size; resetting state."
            );
            return this.resetInMemoryState();
        }

        try {
            const sanitizedRaw: string = stripNullPadding(raw).trim();
            const parsed: unknown = JSON.parse(sanitizedRaw);
            if (
                isPlainRecord(parsed) &&
                Object.hasOwn(parsed, "records") &&
                isPlainRecord(parsed.records)
            ) {
                const validatedIgnoreRulesSignature: string =
                    sanitizeIgnoreRulesSignature(parsed.ignoreRulesSignature);
                const validatedMaxFileSizeMB: number =
                    sanitizeStateMaxFileSizeMB(parsed.maxFileSizeMB);
                const validatedTarget: string = sanitizeRemoteTarget(
                    parsed.remoteTarget
                );
                const validatedSyncsSinceFullWalk: number | undefined =
                    sanitizeSyncsSinceFullWalk(parsed.syncsSinceFullWalk);
                const parsedState = parseStateRecords(
                    parsed.records,
                    this.configDir
                );
                this.records = parsedState.records;
                this.lowerKeyMap = parsedState.lowerKeyMap;
                this.ignoreRulesSignature = validatedIgnoreRulesSignature;
                this.maxFileSizeMB = validatedMaxFileSizeMB;
                this.remoteTarget = validatedTarget;
                this.syncsSinceFullWalk = validatedSyncsSinceFullWalk;
                const result: SyncStateData = {
                    records: cloneRecordMap(this.records),
                    version: CURRENT_STATE_VERSION
                };
                if (this.ignoreRulesSignature !== "") {
                    result.ignoreRulesSignature = this.ignoreRulesSignature;
                }
                if (this.maxFileSizeMB > 0) {
                    result.maxFileSizeMB = this.maxFileSizeMB;
                }
                if (this.remoteTarget !== "") {
                    result.remoteTarget = this.remoteTarget;
                }
                if (this.syncsSinceFullWalk !== undefined) {
                    result.syncsSinceFullWalk = this.syncsSinceFullWalk;
                }
                return result;
            }
        } catch (err: unknown) {
            log.warn("Failed to parse sync state file; resetting state.", err);
        }

        return this.resetInMemoryState();
    }

    public pruneExcludedRecords(
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>
    ): number {
        let removed: number = 0;
        for (const path of Array.from(this.records.keys())) {
            if (util.isExcludedPath(path, this.configDir, customMatchers)) {
                this.removeRecord(path);
                removed += 1;
            }
        }
        return removed;
    }

    public removeRecord(path: string): void {
        const normalized: string = util.normalizeVaultPath(path);
        if (normalized === "") {
            return;
        }
        this.records.delete(normalized);
        const lower: string = normalized.toLowerCase();
        const existingKey: string | undefined = this.lowerKeyMap.get(lower);
        if (existingKey !== undefined) {
            this.records.delete(existingKey);
            this.lowerKeyMap.delete(lower);
        }
    }

    public resetForRemoteTarget(target: string): void {
        this.records.clear();
        this.lowerKeyMap.clear();
        this.ignoreRulesSignature = "";
        this.maxFileSizeMB = 0;
        this.remoteTarget = sanitizeRemoteTarget(target);
        this.syncsSinceFullWalk = undefined;
    }

    private resetInMemoryState(): SyncStateData {
        this.records.clear();
        this.lowerKeyMap.clear();
        this.ignoreRulesSignature = "";
        this.maxFileSizeMB = 0;
        this.remoteTarget = "";
        this.syncsSinceFullWalk = undefined;
        return {
            records: {},
            version: CURRENT_STATE_VERSION
        };
    }

    public save(): Promise<void> {
        const writeTask = async (): Promise<void> => {
            await this.ensureParentDirectory();
            const payload: SyncStateData = {
                records: cloneRecordMap(this.records),
                version: CURRENT_STATE_VERSION
            };
            if (this.ignoreRulesSignature !== "") {
                payload.ignoreRulesSignature = this.ignoreRulesSignature;
            }
            if (this.maxFileSizeMB > 0) {
                payload.maxFileSizeMB = this.maxFileSizeMB;
            }
            if (this.remoteTarget !== "") {
                payload.remoteTarget = this.remoteTarget;
            }
            if (this.syncsSinceFullWalk !== undefined) {
                payload.syncsSinceFullWalk = this.syncsSinceFullWalk;
            }
            // Use unformatted JSON to save space and I/O time on mobile
            const serialized: string = JSON.stringify(payload);
            await this.adapter.write(this.stateFilePath, serialized);
        };
        const nextPromise: Promise<void> = this.savePromise.then(
            writeTask,
            writeTask
        );
        this.savePromise = nextPromise.catch(() => undefined);
        return nextPromise;
    }

    public setIgnoreRulesSignature(signature: string): void {
        this.ignoreRulesSignature = sanitizeIgnoreRulesSignature(signature);
    }

    public setMaxFileSizeMB(maxFileSizeMB: number): void {
        this.maxFileSizeMB = sanitizeStateMaxFileSizeMB(maxFileSizeMB);
    }

    public setRemoteTarget(target: string): void {
        this.remoteTarget = sanitizeRemoteTarget(target);
    }

    public setSyncsSinceFullWalk(count: number | undefined): void {
        this.syncsSinceFullWalk = sanitizeSyncsSinceFullWalk(count);
    }

    public upsertRecord(record: SyncStateRecord): void {
        if (
            typeof record !== "object" ||
            record === null ||
            typeof record.path !== "string"
        ) {
            return;
        }
        const normalized: string = util.normalizeVaultPath(record.path);
        if (normalized === "" || util.isExcludedPath(normalized, this.configDir)) {
            return;
        }
        const lower: string = normalized.toLowerCase();
        const existingKey: string | undefined = this.lowerKeyMap.get(lower);
        if (existingKey !== undefined && existingKey !== normalized) {
            this.records.delete(existingKey);
        }
        this.lowerKeyMap.set(lower, normalized);
        this.records.set(normalized, {
            etag: util.normalizeEtag(
                typeof record.etag === "string" ? record.etag : ""
            ),
            isDirectory: Boolean(record.isDirectory),
            lastSyncTime: sanitizePositiveTimestamp(record.lastSyncTime),
            localMtime: sanitizePositiveTimestamp(record.localMtime),
            path: normalized,
            remoteMtime: sanitizePositiveTimestamp(record.remoteMtime),
            size: sanitizeRecordSize(record.size)
        });
    }
}
