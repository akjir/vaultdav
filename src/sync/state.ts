import type { DataAdapter, Stat } from "obsidian";
import { log } from "../log";
import type { SyncStateData, SyncStateRecord } from "../types";
import { MAX_FILE_SIZE_BYTES, util } from "../utilities";
import {
    ensureStoreParentDirectory,
    resolvePluginStoreFilePath,
    sanitizePositiveTimestamp,
    stripNullPadding
} from "./storage";

export const MAX_SYNCS_SINCE_FULL_WALK: number = 1000;

const CURRENT_STATE_VERSION: number = 1;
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
    source: Record<string, SyncStateRecord>
): Record<string, SyncStateRecord> {
    const copy: Record<string, SyncStateRecord> = {};
    for (const [key, record] of Object.entries(source)) {
        copy[key] = cloneRecord(record);
    }
    return copy;
}

function createRecordMap(): Record<string, SyncStateRecord> {
    return Object.create(null) as Record<string, SyncStateRecord>;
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
    private isParentDirEnsured: boolean = false;
    private lowerKeyMap: Map<string, string> = new Map<string, string>();
    private records: Record<string, SyncStateRecord>;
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
        this.records = createRecordMap();
    }

    public async clear(): Promise<void> {
        this.records = createRecordMap();
        this.lowerKeyMap.clear();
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

    public getRecord(path: string): SyncStateRecord | undefined {
        const normalized: string = util.normalizeVaultPath(path);
        if (normalized === "" || util.isExcludedPath(normalized, this.configDir)) {
            return undefined;
        }
        if (Object.prototype.hasOwnProperty.call(this.records, normalized)) {
            const direct: SyncStateRecord | undefined =
                this.records[normalized];
            return direct !== undefined ? cloneRecord(direct) : undefined;
        }
        const matchedKey: string | undefined = this.lowerKeyMap.get(
            normalized.toLowerCase()
        );
        if (matchedKey !== undefined) {
            const matched: SyncStateRecord | undefined =
                this.records[matchedKey];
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
            this.records = createRecordMap();
            this.lowerKeyMap.clear();
            this.remoteTarget = "";
            this.syncsSinceFullWalk = undefined;
            return {
                records: {},
                version: CURRENT_STATE_VERSION
            };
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
                this.records = createRecordMap();
                this.lowerKeyMap.clear();
                this.remoteTarget = "";
                this.syncsSinceFullWalk = undefined;
                return {
                    records: {},
                    version: CURRENT_STATE_VERSION
                };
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
            this.records = createRecordMap();
            this.lowerKeyMap.clear();
            this.remoteTarget = "";
            this.syncsSinceFullWalk = undefined;
            return {
                records: {},
                version: CURRENT_STATE_VERSION
            };
        }

        try {
            const sanitizedRaw: string = stripNullPadding(raw).trim();
            const parsed: unknown = JSON.parse(sanitizedRaw);
            if (
                typeof parsed === "object" &&
                parsed !== null &&
                !Array.isArray(parsed) &&
                "records" in parsed &&
                typeof parsed.records === "object" &&
                parsed.records !== null &&
                !Array.isArray(parsed.records)
            ) {
                const parsedObj: Record<string, unknown> = parsed;
                const rawRecords: Record<string, unknown> =
                    parsedObj.records as Record<string, unknown>;
                const validatedTarget: string = sanitizeRemoteTarget(
                    parsedObj.remoteTarget
                );
                const validatedSyncsSinceFullWalk: number | undefined =
                    sanitizeSyncsSinceFullWalk(parsedObj.syncsSinceFullWalk);
                const validated: Record<string, SyncStateRecord> =
                    createRecordMap();
                const lowerKeyMap: Map<string, string> = new Map<
                    string,
                    string
                >();

                for (const [key, val] of Object.entries(rawRecords)) {
                    if (
                        typeof val === "object" &&
                        val !== null &&
                        !Array.isArray(val)
                    ) {
                        const normalizedKey: string =
                            util.normalizeVaultPath(key);
                        const candidate: Partial<SyncStateRecord> = val;
                        if (
                            normalizedKey !== "" &&
                            !util.isExcludedPath(normalizedKey, this.configDir)
                        ) {
                            const lowerKey: string =
                                normalizedKey.toLowerCase();
                            const existingKey: string | undefined =
                                lowerKeyMap.get(lowerKey);
                            if (
                                existingKey !== undefined &&
                                existingKey !== normalizedKey
                            ) {
                                delete validated[existingKey];
                            }
                            lowerKeyMap.set(lowerKey, normalizedKey);
                            validated[normalizedKey] = {
                                etag: util.normalizeEtag(
                                    typeof candidate.etag === "string"
                                        ? candidate.etag
                                        : ""
                                ),
                                isDirectory: Boolean(candidate.isDirectory),
                                lastSyncTime: sanitizePositiveTimestamp(
                                    candidate.lastSyncTime
                                ),
                                localMtime: sanitizePositiveTimestamp(
                                    candidate.localMtime
                                ),
                                path: normalizedKey,
                                remoteMtime: sanitizePositiveTimestamp(
                                    candidate.remoteMtime
                                ),
                                size: sanitizeRecordSize(candidate.size)
                            };
                        }
                    }
                }
                this.records = validated;
                this.lowerKeyMap = lowerKeyMap;
                this.remoteTarget = validatedTarget;
                this.syncsSinceFullWalk = validatedSyncsSinceFullWalk;
                const result: SyncStateData = {
                    records: cloneRecordMap(this.records),
                    version: CURRENT_STATE_VERSION
                };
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

        this.records = createRecordMap();
        this.lowerKeyMap.clear();
        this.remoteTarget = "";
        this.syncsSinceFullWalk = undefined;
        return {
            records: {},
            version: CURRENT_STATE_VERSION
        };
    }

    public removeRecord(path: string): void {
        const normalized: string = util.normalizeVaultPath(path);
        if (normalized === "") {
            return;
        }
        if (Object.prototype.hasOwnProperty.call(this.records, normalized)) {
            delete this.records[normalized];
        }
        const lower: string = normalized.toLowerCase();
        const existingKey: string | undefined = this.lowerKeyMap.get(lower);
        if (existingKey !== undefined) {
            delete this.records[existingKey];
            this.lowerKeyMap.delete(lower);
        }
    }

    public resetForRemoteTarget(target: string): void {
        this.records = createRecordMap();
        this.lowerKeyMap.clear();
        this.remoteTarget = sanitizeRemoteTarget(target);
        this.syncsSinceFullWalk = undefined;
    }

    public save(): Promise<void> {
        const writeTask = async (): Promise<void> => {
            await this.ensureParentDirectory();
            const payload: SyncStateData = {
                records: this.records,
                version: CURRENT_STATE_VERSION
            };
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
            delete this.records[existingKey];
        }
        this.lowerKeyMap.set(lower, normalized);
        this.records[normalized] = {
            etag: util.normalizeEtag(
                typeof record.etag === "string" ? record.etag : ""
            ),
            isDirectory: Boolean(record.isDirectory),
            lastSyncTime: sanitizePositiveTimestamp(record.lastSyncTime),
            localMtime: sanitizePositiveTimestamp(record.localMtime),
            path: normalized,
            remoteMtime: sanitizePositiveTimestamp(record.remoteMtime),
            size: sanitizeRecordSize(record.size)
        };
    }
}
