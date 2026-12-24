import type {
    CompiledIgnoreRule,
    ConfigSyncOptions,
    LocalItem,
    RemoteItem,
    SyncStateRecord
} from "../types";
import { util } from "../utilities";
import {
    addTaintedDirectoryChain,
    flushTaintedDirectoryEtags
} from "./engine_helpers";
import type { SyncStateStore } from "./state";
import { normalizeConfigDirLower } from "./sync_paths";
import { isRemoteModified } from "./sync_policy";

export function createDirectoryPruner(
    records: Readonly<Record<string, SyncStateRecord>>,
    configDir: string = "",
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
    configSyncOptions?: ConfigSyncOptions
): (dir: RemoteItem) => RemoteItem[] | null {
    const configDirLower: string = normalizeConfigDirLower(configDir);
    if (configDir !== "" && configDirLower === "") {
        return (): RemoteItem[] | null => null;
    }
    const safeConfigSyncOptions: Readonly<ConfigSyncOptions> =
        util.sanitizeConfigSyncOptions(configSyncOptions);
    const dirRecordByExactPath: Map<string, SyncStateRecord> = new Map<
        string,
        SyncStateRecord
    >();
    const directRecordsByParent: Map<string, SyncStateRecord[]> = new Map<
        string,
        SyncStateRecord[]
    >();
    const childDirsByParent: Map<string, Set<string>> = new Map<
        string,
        Set<string>
    >();
    const seenPathCasingByLower: Map<string, string> = new Map<
        string,
        string
    >();
    const ancestorCaseMismatchLower: Set<string> = new Set<string>();

    for (const rawKey of Object.keys(records)) {
        const record: SyncStateRecord | undefined = records[rawKey];
        if (record === undefined) {
            continue;
        }
        indexStateRecordForPruner(
            rawKey,
            record,
            configDirLower,
            dirRecordByExactPath,
            directRecordsByParent,
            childDirsByParent,
            seenPathCasingByLower,
            ancestorCaseMismatchLower,
            customMatchers,
            safeConfigSyncOptions
        );
    }

    return (dir: RemoteItem): RemoteItem[] | null => {
        if (!dir.isDirectory) {
            return null;
        }
        const normDir: string = util.normalizeVaultPath(dir.path);
        if (
            normDir === "" ||
            normDir !== dir.path ||
            util.isExcludedNormalizedPath(
                normDir,
                configDirLower,
                customMatchers,
                safeConfigSyncOptions
            )
        ) {
            return null;
        }
        if (dir.isWeakEtag === true) {
            return null;
        }
        const remoteEtag: string = util.normalizeEtag(dir.etag);
        if (
            remoteEtag === "" ||
            ancestorCaseMismatchLower.has(normDir.toLowerCase())
        ) {
            return null;
        }
        const stateRecord: SyncStateRecord | undefined =
            dirRecordByExactPath.get(normDir);
        if (
            stateRecord === undefined ||
            stateRecord.isDirectory !== true ||
            stateRecord.path !== normDir
        ) {
            return null;
        }
        const stateEtag: string = util.normalizeEtag(stateRecord.etag);
        if (stateEtag === "" || stateEtag !== remoteEtag) {
            return null;
        }
        return collectPrunedDescendants(
            normDir,
            directRecordsByParent,
            childDirsByParent
        );
    };
}

export async function reconcileDirectoryEtags(
    stateStore: SyncStateStore,
    configDirLower: string,
    remoteItems: ReadonlyArray<RemoteItem>,
    localLowerMap: ReadonlyMap<string, LocalItem>,
    deletedRemotePathsLower: ReadonlySet<string>,
    taintedDirsLower: Set<string>,
    now: number,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
    configSyncOptions?: ConfigSyncOptions
): Promise<void> {
    const safeConfigSyncOptions: Readonly<ConfigSyncOptions> =
        util.sanitizeConfigSyncOptions(configSyncOptions);
    const survivingRemoteExactPaths: Set<string> = new Set<string>();
    const remoteDirsByExactPath: Map<string, RemoteItem> = new Map<
        string,
        RemoteItem
    >();
    const seenRemoteDirsByLower: Map<string, string> = new Map<
        string,
        string
    >();

    for (const item of remoteItems) {
        const normRemotePath: string = util.normalizeVaultPath(item.path);
        if (
            normRemotePath === "" ||
            util.isExcludedNormalizedPath(
                normRemotePath,
                configDirLower,
                customMatchers,
                safeConfigSyncOptions
            )
        ) {
            continue;
        }
        const lowerRemotePath: string = normRemotePath.toLowerCase();
        if (deletedRemotePathsLower.has(lowerRemotePath)) {
            continue;
        }
        survivingRemoteExactPaths.add(normRemotePath);
        if (item.isDirectory) {
            const existingRemoteDir: string | undefined =
                seenRemoteDirsByLower.get(lowerRemotePath);
            if (
                existingRemoteDir !== undefined &&
                existingRemoteDir !== normRemotePath
            ) {
                addTaintedDirectoryChain(
                    taintedDirsLower,
                    normRemotePath,
                    true
                );
                addTaintedDirectoryChain(
                    taintedDirsLower,
                    existingRemoteDir,
                    true
                );
            } else {
                seenRemoteDirsByLower.set(lowerRemotePath, normRemotePath);
                remoteDirsByExactPath.set(normRemotePath, item);
            }
        }
        const localMatch: LocalItem | undefined =
            localLowerMap.get(lowerRemotePath);
        const record: SyncStateRecord | undefined =
            stateStore.getRecord(normRemotePath);
        if (
            record === undefined ||
            record.path !== normRemotePath ||
            record.isDirectory !== item.isDirectory ||
            item.isWeakEtag === true ||
            (item.isDirectory
                ? util.normalizeEtag(item.etag) === ""
                : isRemoteModified(item, record)) ||
            (localMatch !== undefined &&
                (localMatch.isDirectory !== item.isDirectory ||
                    util.normalizeVaultPath(localMatch.path) !==
                        normRemotePath))
        ) {
            addTaintedDirectoryChain(
                taintedDirsLower,
                normRemotePath,
                item.isDirectory
            );
        }
    }

    stateStore.forEachRecord((record: Readonly<SyncStateRecord>): void => {
        if (!survivingRemoteExactPaths.has(record.path)) {
            addTaintedDirectoryChain(
                taintedDirsLower,
                record.path,
                record.isDirectory
            );
        }
    });

    let reconciledDirty: boolean = flushTaintedDirectoryEtags(
        stateStore,
        taintedDirsLower
    );
    for (const [exactDirPath, remoteDir] of remoteDirsByExactPath.entries()) {
        if (taintedDirsLower.has(exactDirPath.toLowerCase())) {
            continue;
        }
        const existing: SyncStateRecord | undefined =
            stateStore.getRecord(exactDirPath);
        if (
            existing === undefined ||
            !existing.isDirectory ||
            existing.path !== exactDirPath
        ) {
            continue;
        }
        if (remoteDir.isWeakEtag === true) {
            if (existing.etag !== "") {
                stateStore.clearDirectoryEtag(exactDirPath);
                reconciledDirty = true;
            }
            continue;
        }
        const normalizedRemoteEtag: string = util.normalizeEtag(remoteDir.etag);
        const remoteMtime: number = util.toSecondPrecision(remoteDir.mtime);
        if (
            existing.etag !== normalizedRemoteEtag ||
            existing.remoteMtime !== remoteMtime
        ) {
            stateStore.upsertRecord({
                ...existing,
                etag: normalizedRemoteEtag,
                lastSyncTime: now,
                remoteMtime
            });
            reconciledDirty = true;
        }
    }
    if (reconciledDirty) {
        await stateStore.save();
    }
}

function collectPrunedDescendants(
    rootDir: string,
    directRecordsByParent: ReadonlyMap<string, ReadonlyArray<SyncStateRecord>>,
    childDirsByParent: ReadonlyMap<string, ReadonlySet<string>>
): RemoteItem[] {
    const mapped: RemoteItem[] = [];
    const stack: string[] = [rootDir];
    while (stack.length > 0) {
        const currentDir: string | undefined = stack.pop();
        if (currentDir === undefined) {
            continue;
        }
        const directRecords: ReadonlyArray<SyncStateRecord> | undefined =
            directRecordsByParent.get(currentDir);
        if (directRecords !== undefined) {
            for (const rec of directRecords) {
                const safeSize: number =
                    !rec.isDirectory &&
                    Number.isSafeInteger(rec.size) &&
                    rec.size >= 0
                        ? rec.size
                        : 0;
                const safeRemoteFileId: string | undefined = !rec.isDirectory
                    ? util.normalizeRemoteFileId(rec.remoteFileId)
                    : undefined;
                mapped.push({
                    etag: util.normalizeEtag(rec.etag),
                    href: "",
                    isDirectory: rec.isDirectory,
                    mtime: util.toSecondPrecision(rec.remoteMtime),
                    path: rec.path,
                    ...(safeRemoteFileId !== undefined
                        ? { remoteFileId: safeRemoteFileId }
                        : {}),
                    size: safeSize
                });
            }
        }
        const childDirs: ReadonlySet<string> | undefined =
            childDirsByParent.get(currentDir);
        if (childDirs !== undefined) {
            for (const childDir of childDirs) {
                stack.push(childDir);
            }
        }
    }
    return mapped;
}

function indexStateRecordForPruner(
    rawKey: string,
    record: SyncStateRecord,
    configDirLower: string,
    dirRecordByExactPath: Map<string, SyncStateRecord>,
    directRecordsByParent: Map<string, SyncStateRecord[]>,
    childDirsByParent: Map<string, Set<string>>,
    seenPathCasingByLower: Map<string, string>,
    ancestorCaseMismatchLower: Set<string>,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
    configSyncOptions?: ConfigSyncOptions
): void {
    if (typeof record !== "object" || record === null) {
        return;
    }
    const normPath: string = util.normalizeVaultPath(rawKey);
    if (
        normPath === "" ||
        util.isExcludedNormalizedPath(
            normPath,
            configDirLower,
            customMatchers,
            configSyncOptions
        ) ||
        util.countNormalizedPathDepth(normPath) > util.MAX_WALK_DEPTH
    ) {
        return;
    }
    let casingCursor: string = normPath;
    while (casingCursor !== "") {
        const lowerCursor: string = casingCursor.toLowerCase();
        const existingCasing: string | undefined =
            seenPathCasingByLower.get(lowerCursor);
        if (existingCasing === casingCursor) {
            break;
        }
        if (existingCasing === undefined) {
            seenPathCasingByLower.set(lowerCursor, casingCursor);
        } else {
            addTaintedDirectoryChain(
                ancestorCaseMismatchLower,
                casingCursor,
                true
            );
        }
        casingCursor = util.getParentPathNormalized(casingCursor);
    }
    const hasRawRecordPath: boolean =
        typeof record.path === "string" && record.path !== "";
    const normRecordPath: string = hasRawRecordPath
        ? util.normalizeVaultPath(record.path)
        : "";
    if (hasRawRecordPath && normRecordPath !== normPath) {
        addTaintedDirectoryChain(ancestorCaseMismatchLower, normPath, true);
        if (normRecordPath !== "") {
            addTaintedDirectoryChain(
                ancestorCaseMismatchLower,
                normRecordPath,
                true
            );
        }
    }
    const effectiveRecord: SyncStateRecord =
        record.path === normPath ? record : { ...record, path: normPath };
    if (record.isDirectory === true && normRecordPath === normPath) {
        dirRecordByExactPath.set(normPath, effectiveRecord);
    }
    const directParent: string = util.getParentPathNormalized(normPath);
    if (directParent !== "") {
        const directBucket: SyncStateRecord[] | undefined =
            directRecordsByParent.get(directParent);
        if (directBucket !== undefined) {
            directBucket.push(effectiveRecord);
        } else {
            directRecordsByParent.set(directParent, [effectiveRecord]);
        }
    }
    let childDir: string =
        record.isDirectory === true ? normPath : directParent;
    while (childDir !== "") {
        const parentDir: string = util.getParentPathNormalized(childDir);
        if (parentDir === "") {
            break;
        }
        let childSet: Set<string> | undefined =
            childDirsByParent.get(parentDir);
        if (childSet === undefined) {
            childSet = new Set<string>();
            childDirsByParent.set(parentDir, childSet);
        }
        if (childSet.has(childDir)) {
            break;
        }
        childSet.add(childDir);
        childDir = parentDir;
    }
}
