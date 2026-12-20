import type { DataAdapter } from "obsidian";
import { log } from "../log";
import { MAX_USER_FILE_SIZE_MB } from "../settings_schema";
import type {
    CompiledIgnoreRule,
    ConfigSyncOptions,
    SyncStateData,
    SyncStateRecord,
    WebDavTargetId
} from "../types";
import { MAX_FILE_SIZE_BYTES, util } from "../utilities";
import {
    DEFAULT_WEBDAV_TARGET_ID,
    sanitizeWebDavTargetId
} from "../webdav/targets/registry";
import {
    AsyncOperationQueue,
    defineOwnProperty,
    isPlainRecord,
    ParentDirEnsurer,
    readBoundedJsonStoreFile,
    readOwn,
    resolvePluginStoreFilePath,
    sanitizePositiveTimestamp,
    writeJsonStoreFile
} from "./storage";

export type SyncStateMetadata = Omit<SyncStateData, "records">;

interface ParsedStateRecords {
    descendantCounts: Map<string, number>;
    lowerKeyMap: Map<string, string>;
    records: Map<string, SyncStateRecord>;
}

export const MAX_SYNCS_SINCE_FULL_WALK: number = 1000;

const CURRENT_STATE_VERSION: number = 1;
const IGNORE_RULES_SIGNATURE_REGEX: RegExp = /^[a-z0-9:_-]{1,64}$/;
const MAX_RECORD_ETAG_LENGTH: number = 512;
const MAX_STATE_RECORDS: number = util.MAX_WALK_ITEMS * 2;
const TRAILING_SLASHES_REGEX: RegExp = /\/+$/;

function adjustAncestorCounts(
    descendantCounts: Map<string, number>,
    lowerKey: string,
    delta: 1 | -1
): void {
    let slashIndex: number = lowerKey.indexOf("/");
    while (slashIndex !== -1) {
        const ancestorLower: string = lowerKey.slice(0, slashIndex);
        const nextCount: number =
            (descendantCounts.get(ancestorLower) ?? 0) + delta;
        if (nextCount <= 0) {
            descendantCounts.delete(ancestorLower);
        } else {
            descendantCounts.set(ancestorLower, nextCount);
        }
        slashIndex = lowerKey.indexOf("/", slashIndex + 1);
    }
}

function buildRecordObject(
    source: ReadonlyMap<string, SyncStateRecord>,
    cloneEntries: boolean
): Record<string, SyncStateRecord> {
    const out: Record<string, SyncStateRecord> = {};
    for (const [key, record] of source.entries()) {
        defineOwnProperty(out, key, cloneEntries ? cloneRecord(record) : record);
    }
    return out;
}

function buildSanitizedRecord(
    normalizedPath: string,
    raw: Readonly<Record<string, unknown>>
): SyncStateRecord {
    const isDirectory: boolean = readOwn(raw, "isDirectory") === true;
    const remoteFileId: string | undefined = !isDirectory
        ? sanitizeRecordRemoteFileId(readOwn(raw, "remoteFileId"))
        : undefined;
    return {
        etag: sanitizeRecordEtag(readOwn(raw, "etag")),
        isDirectory,
        lastSyncTime: sanitizePositiveTimestamp(readOwn(raw, "lastSyncTime")),
        localMtime: sanitizePositiveTimestamp(readOwn(raw, "localMtime")),
        path: normalizedPath,
        ...(remoteFileId !== undefined ? { remoteFileId } : {}),
        remoteMtime: sanitizePositiveTimestamp(readOwn(raw, "remoteMtime")),
        size: sanitizeRecordSize(readOwn(raw, "size"))
    };
}

function cloneRecord(record: SyncStateRecord): SyncStateRecord {
    return {
        etag: record.etag,
        isDirectory: record.isDirectory,
        lastSyncTime: record.lastSyncTime,
        localMtime: record.localMtime,
        path: record.path,
        ...(!record.isDirectory && record.remoteFileId !== undefined
            ? { remoteFileId: record.remoteFileId }
            : {}),
        remoteMtime: record.remoteMtime,
        size: record.size
    };
}

function isSupportedStateVersion(rawVersion: unknown): boolean {
    return (
        rawVersion === undefined ||
        (typeof rawVersion === "number" &&
            Number.isSafeInteger(rawVersion) &&
            rawVersion >= 1 &&
            rawVersion <= CURRENT_STATE_VERSION)
    );
}

function parseStateRecords(
    rawRecords: Readonly<Record<string, unknown>>,
    configDirLower: string,
    configSyncOptions?: ConfigSyncOptions
): ParsedStateRecords | null {
    const records: Map<string, SyncStateRecord> = new Map<
        string,
        SyncStateRecord
    >();
    const lowerKeyMap: Map<string, string> = new Map<string, string>();
    const descendantCounts: Map<string, number> = new Map<string, number>();

    for (const key of Object.keys(rawRecords)) {
        const val: unknown = rawRecords[key];
        if (!isPlainRecord(val)) {
            continue;
        }
        const normalizedKey: string = util.normalizeVaultPath(key);
        if (
            normalizedKey === "" ||
            util.isExcludedNormalizedPath(
                normalizedKey,
                configDirLower,
                undefined,
                configSyncOptions
            )
        ) {
            continue;
        }
        const lowerKey: string = normalizedKey.toLowerCase();
        const existingKey: string | undefined = lowerKeyMap.get(lowerKey);
        if (existingKey !== undefined && existingKey !== normalizedKey) {
            records.delete(existingKey);
        }
        if (!records.has(normalizedKey) && records.size >= MAX_STATE_RECORDS) {
            log.warn(
                `Sync state exceeded maximum record count (${MAX_STATE_RECORDS}); resetting state.`
            );
            return null;
        }
        if (existingKey === undefined) {
            adjustAncestorCounts(descendantCounts, lowerKey, 1);
        }
        lowerKeyMap.set(lowerKey, normalizedKey);
        records.set(normalizedKey, buildSanitizedRecord(normalizedKey, val));
    }

    return { descendantCounts, lowerKeyMap, records };
}

function sanitizeIgnoreRulesSignature(value: unknown): string {
    if (
        typeof value !== "string" ||
        !IGNORE_RULES_SIGNATURE_REGEX.test(value)
    ) {
        return "";
    }
    return value;
}

function sanitizeRecordEtag(value: unknown): string {
    if (
        typeof value !== "string" ||
        value.length > MAX_RECORD_ETAG_LENGTH ||
        util.hasControlChars(value)
    ) {
        return "";
    }
    return util.normalizeEtag(value);
}

function sanitizeRecordRemoteFileId(value: unknown): string | undefined {
    if (
        typeof value !== "string" ||
        value.length > util.MAX_REMOTE_FILE_ID_LENGTH ||
        util.hasControlChars(value)
    ) {
        return undefined;
    }
    return util.normalizeRemoteFileId(value);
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
    private readonly configDirLower: string;
    private configSyncOptions: Readonly<ConfigSyncOptions>;
    private descendantCounts: Map<string, number> = new Map<string, number>();
    private ignoreRulesSignature: string = "";
    private lowerKeyMap: Map<string, string> = new Map<string, string>();
    private maxFileSizeMB: number = 0;
    private readonly parentDirEnsurer: ParentDirEnsurer;
    private readonly queue: AsyncOperationQueue = new AsyncOperationQueue();
    private records: Map<string, SyncStateRecord> = new Map<
        string,
        SyncStateRecord
    >();
    private remoteTarget: string = "";
    private remoteTargetId: WebDavTargetId = DEFAULT_WEBDAV_TARGET_ID;
    private readonly stateFilePath: string;
    private syncsSinceFullWalk: number | undefined = undefined;

    public constructor(
        adapter: DataAdapter,
        stateFilePath: string,
        configDir: string = "",
        configSyncOptions?: ConfigSyncOptions
    ) {
        this.adapter = adapter;
        this.stateFilePath = resolvePluginStoreFilePath(
            stateFilePath,
            configDir,
            util.SYNC_STATE_RELATIVE_PATH,
            util.getSyncStateFilePath,
            "sync state"
        );
        const normalizedConfigDir: string =
            configDir !== "" ? util.normalizeVaultPath(configDir) : "";
        this.configDirLower = normalizedConfigDir.toLowerCase();
        this.configSyncOptions =
            util.sanitizeConfigSyncOptions(configSyncOptions);
        this.parentDirEnsurer = new ParentDirEnsurer(
            this.adapter,
            this.stateFilePath
        );
    }

    private buildStateMetadata(): SyncStateMetadata {
        const metadata: SyncStateMetadata = {
            version: CURRENT_STATE_VERSION
        };
        if (this.ignoreRulesSignature !== "") {
            metadata.ignoreRulesSignature = this.ignoreRulesSignature;
        }
        if (this.maxFileSizeMB > 0) {
            metadata.maxFileSizeMB = this.maxFileSizeMB;
        }
        if (this.remoteTarget !== "") {
            metadata.remoteTarget = this.remoteTarget;
        }
        if (this.remoteTargetId !== DEFAULT_WEBDAV_TARGET_ID) {
            metadata.remoteTargetId = this.remoteTargetId;
        }
        if (this.syncsSinceFullWalk !== undefined) {
            metadata.syncsSinceFullWalk = this.syncsSinceFullWalk;
        }
        return metadata;
    }

    private buildStatePayload(cloneEntries: boolean): SyncStateData {
        return {
            ...this.buildStateMetadata(),
            records: buildRecordObject(this.records, cloneEntries)
        };
    }

    public clear(): Promise<void> {
        return this.queue.enqueue(async (): Promise<void> => {
            const emptyPayload: SyncStateData = {
                records: {},
                version: CURRENT_STATE_VERSION
            };
            await writeJsonStoreFile(
                this.adapter,
                this.parentDirEnsurer,
                this.stateFilePath,
                emptyPayload
            );
            this.resetFields("");
        });
    }

    public clearDirectoryEtag(path: string): boolean {
        const normalized: string = util.normalizeVaultPath(path);
        if (normalized === "") {
            return false;
        }
        const matchedKey: string | undefined = this.records.has(normalized)
            ? normalized
            : this.lowerKeyMap.get(normalized.toLowerCase());
        if (matchedKey === undefined) {
            return false;
        }
        const record: SyncStateRecord | undefined =
            this.records.get(matchedKey);
        if (record === undefined || !record.isDirectory || record.etag === "") {
            return false;
        }
        record.etag = "";
        return true;
    }

    public ensureParentDirectory(): Promise<void> {
        return this.parentDirEnsurer.ensure();
    }

    public forEachRecord(
        visitor: (record: Readonly<SyncStateRecord>, key: string) => void
    ): void {
        for (const [key, record] of this.records.entries()) {
            visitor(record, key);
        }
    }

    public getAll(): Record<string, SyncStateRecord> {
        return buildRecordObject(this.records, true);
    }

    public getIgnoreRulesSignature(): string {
        return this.ignoreRulesSignature;
    }

    public getMaxFileSizeMB(): number {
        return this.maxFileSizeMB;
    }

    public getRecord(path: string): SyncStateRecord | undefined {
        const normalized: string = util.normalizeVaultPath(path);
        if (
            normalized === "" ||
            util.isExcludedNormalizedPath(
                normalized,
                this.configDirLower,
                undefined,
                this.configSyncOptions
            )
        ) {
            return undefined;
        }
        const direct: SyncStateRecord | undefined =
            this.records.get(normalized);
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

    public getRemoteTargetId(): WebDavTargetId {
        return this.remoteTargetId;
    }

    public getSyncsSinceFullWalk(): number | undefined {
        return this.syncsSinceFullWalk;
    }

    public hasDescendants(dirPath: string): boolean {
        const normalized: string = util.normalizeVaultPath(dirPath);
        if (normalized === "") {
            return false;
        }
        return (this.descendantCounts.get(normalized.toLowerCase()) ?? 0) > 0;
    }

    public load(): Promise<SyncStateData> {
        return this.queue.enqueue(async (): Promise<SyncStateData> => {
            await this.loadIntoMemoryInternal();
            return this.buildStatePayload(true);
        });
    }

    private async loadIntoMemoryInternal(): Promise<void> {
        const sanitizedRaw: string | null = await readBoundedJsonStoreFile(
            this.adapter,
            this.stateFilePath,
            MAX_FILE_SIZE_BYTES,
            "sync state"
        );
        if (sanitizedRaw === null) {
            this.resetFields("");
            return;
        }

        let parsed: unknown = null;
        try {
            parsed = JSON.parse(sanitizedRaw);
        } catch (err: unknown) {
            log.warn("Failed to parse sync state file; resetting state.", err);
            this.resetFields("");
            return;
        }

        if (!isPlainRecord(parsed)) {
            this.resetFields("");
            return;
        }
        const rawVersion: unknown = readOwn(parsed, "version");
        if (!isSupportedStateVersion(rawVersion)) {
            const versionLabel: string =
                typeof rawVersion === "number"
                    ? String(rawVersion)
                    : typeof rawVersion;
            log.warn(
                `Unsupported sync state schema version (${versionLabel}); resetting state.`
            );
            this.resetFields("");
            return;
        }
        const rawRecords: unknown = readOwn(parsed, "records");
        if (!isPlainRecord(rawRecords)) {
            this.resetFields("");
            return;
        }
        const parsedState: ParsedStateRecords | null = parseStateRecords(
            rawRecords,
            this.configDirLower,
            this.configSyncOptions
        );
        if (parsedState === null) {
            this.resetFields("");
            return;
        }
        this.records = parsedState.records;
        this.lowerKeyMap = parsedState.lowerKeyMap;
        this.descendantCounts = parsedState.descendantCounts;
        this.ignoreRulesSignature = sanitizeIgnoreRulesSignature(
            readOwn(parsed, "ignoreRulesSignature")
        );
        this.maxFileSizeMB = sanitizeStateMaxFileSizeMB(
            readOwn(parsed, "maxFileSizeMB")
        );
        this.remoteTarget = sanitizeRemoteTarget(readOwn(parsed, "remoteTarget"));
        this.remoteTargetId = sanitizeWebDavTargetId(
            readOwn(parsed, "remoteTargetId")
        );
        this.syncsSinceFullWalk = sanitizeSyncsSinceFullWalk(
            readOwn(parsed, "syncsSinceFullWalk")
        );
    }

    public async loadMetadata(): Promise<SyncStateMetadata> {
        return this.queue.enqueue(async (): Promise<SyncStateMetadata> => {
            await this.loadIntoMemoryInternal();
            return this.buildStateMetadata();
        });
    }

    public pruneExcludedRecords(
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
        configSyncOptions?: ConfigSyncOptions
    ): number {
        const effectiveConfigSyncOptions: Readonly<ConfigSyncOptions> =
            configSyncOptions !== undefined
                ? util.sanitizeConfigSyncOptions(configSyncOptions)
                : this.configSyncOptions;
        let removed: number = 0;
        for (const path of this.records.keys()) {
            if (
                util.isExcludedNormalizedPath(
                    path,
                    this.configDirLower,
                    customMatchers,
                    effectiveConfigSyncOptions
                )
            ) {
                this.records.delete(path);
                const lower: string = path.toLowerCase();
                if (this.lowerKeyMap.delete(lower)) {
                    adjustAncestorCounts(this.descendantCounts, lower, -1);
                }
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
        const lower: string = normalized.toLowerCase();
        const existingKey: string | undefined = this.lowerKeyMap.get(lower);
        if (existingKey !== undefined) {
            this.records.delete(existingKey);
            this.lowerKeyMap.delete(lower);
            adjustAncestorCounts(this.descendantCounts, lower, -1);
        } else {
            this.records.delete(normalized);
        }
    }

    private resetFields(
        target: string,
        targetId: WebDavTargetId = DEFAULT_WEBDAV_TARGET_ID
    ): void {
        this.records.clear();
        this.lowerKeyMap.clear();
        this.descendantCounts.clear();
        this.ignoreRulesSignature = "";
        this.maxFileSizeMB = 0;
        this.remoteTarget = target;
        this.remoteTargetId =
            target === ""
                ? DEFAULT_WEBDAV_TARGET_ID
                : sanitizeWebDavTargetId(targetId);
        this.syncsSinceFullWalk = undefined;
    }

    public resetForRemoteTarget(
        target: string,
        targetId: WebDavTargetId = DEFAULT_WEBDAV_TARGET_ID
    ): void {
        this.resetFields(sanitizeRemoteTarget(target), targetId);
    }

    public save(): Promise<void> {
        return this.queue.enqueue((): Promise<void> =>
            this.writeCurrentStateInternal()
        );
    }

    public setConfigSyncOptions(configSyncOptions?: ConfigSyncOptions): void {
        this.configSyncOptions =
            util.sanitizeConfigSyncOptions(configSyncOptions);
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

    public setRemoteTargetId(targetId: WebDavTargetId): void {
        this.remoteTargetId = sanitizeWebDavTargetId(targetId);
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
        if (
            normalized === "" ||
            util.isExcludedNormalizedPath(
                normalized,
                this.configDirLower,
                undefined,
                this.configSyncOptions
            )
        ) {
            return;
        }
        const lower: string = normalized.toLowerCase();
        const existingKey: string | undefined = this.lowerKeyMap.get(lower);
        if (existingKey !== undefined && existingKey !== normalized) {
            this.records.delete(existingKey);
        }
        if (existingKey === undefined) {
            adjustAncestorCounts(this.descendantCounts, lower, 1);
        }
        this.lowerKeyMap.set(lower, normalized);
        this.records.set(
            normalized,
            buildSanitizedRecord(
                normalized,
                record as unknown as Record<string, unknown>
            )
        );
    }

    private writeCurrentStateInternal(): Promise<void> {
        // Use unformatted JSON to save space and I/O time on mobile
        return writeJsonStoreFile(
            this.adapter,
            this.parentDirEnsurer,
            this.stateFilePath,
            this.buildStatePayload(false)
        );
    }
}
