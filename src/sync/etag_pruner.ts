import type {
    CompiledIgnoreRule,
    LocalItem,
    RemoteItem,
    SyncStateRecord
} from "../types";
import { util } from "../utilities";
import {
    addTaintedDirectoryChain,
    flushTaintedDirectoryEtags,
    isRemoteModified,
    normalizeConfigDirLower
} from "./engine_helpers";
import type { SyncStateStore } from "./state";

export function createDirectoryPruner(
    records: Readonly<Record<string, SyncStateRecord>>,
    configDir: string = "",
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
): (dir: RemoteItem) => RemoteItem[] | null {
    const configDirLower: string = normalizeConfigDirLower(configDir);
    if (configDir !== "" && configDirLower === "") {
        return (): RemoteItem[] | null => null;
    }
    const dirRecordByExactPath: Map<string, SyncStateRecord> = new Map<
        string,
        SyncStateRecord
    >();
    const descendantsByDir: Map<string, SyncStateRecord[]> = new Map<
        string,
        SyncStateRecord[]
    >();
    const seenPathCasingByLower: Map<string, string> = new Map<
        string,
        string
    >();
    const ancestorCaseMismatchLower: Set<string> = new Set<string>();

    for (const [rawKey, record] of Object.entries(records)) {
        indexStateRecordForPruner(
            rawKey,
            record,
            configDirLower,
            dirRecordByExactPath,
            descendantsByDir,
            seenPathCasingByLower,
            ancestorCaseMismatchLower,
            customMatchers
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
                customMatchers
            )
        ) {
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
        const descendants: ReadonlyArray<SyncStateRecord> =
            descendantsByDir.get(normDir) ?? [];
        const mapped: RemoteItem[] = [];
        for (const rec of descendants) {
            const safeSize: number =
                !rec.isDirectory &&
                Number.isSafeInteger(rec.size) &&
                rec.size >= 0
                    ? rec.size
                    : 0;
            mapped.push({
                etag: util.normalizeEtag(rec.etag),
                href: "",
                isDirectory: rec.isDirectory,
                mtime: util.toSecondPrecision(rec.remoteMtime),
                path: rec.path,
                size: safeSize
            });
        }
        return mapped;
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
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
): Promise<void> {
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
                customMatchers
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
            (!item.isDirectory && isRemoteModified(item, record)) ||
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

function indexStateRecordForPruner(
    rawKey: string,
    record: SyncStateRecord,
    configDirLower: string,
    dirRecordByExactPath: Map<string, SyncStateRecord>,
    descendantsByDir: Map<string, SyncStateRecord[]>,
    seenPathCasingByLower: Map<string, string>,
    ancestorCaseMismatchLower: Set<string>,
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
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
            customMatchers
        ) ||
        util.countNormalizedPathDepth(normPath) > util.MAX_WALK_DEPTH
    ) {
        return;
    }
    const allLevels: string[] = util.getNormalizedFolderLevels(normPath, true);
    for (const level of allLevels) {
        const lowerLevel: string = level.toLowerCase();
        const existingCasing: string | undefined =
            seenPathCasingByLower.get(lowerLevel);
        if (existingCasing === undefined) {
            seenPathCasingByLower.set(lowerLevel, level);
        } else if (existingCasing !== level) {
            markAncestorMismatchChain(ancestorCaseMismatchLower, level);
        }
    }
    const hasRawRecordPath: boolean =
        typeof record.path === "string" && record.path !== "";
    const normRecordPath: string = hasRawRecordPath
        ? util.normalizeVaultPath(record.path)
        : "";
    if (hasRawRecordPath && normRecordPath !== normPath) {
        markAncestorMismatchChain(ancestorCaseMismatchLower, normPath);
        if (normRecordPath !== "") {
            markAncestorMismatchChain(
                ancestorCaseMismatchLower,
                normRecordPath
            );
        }
    }
    const clonedRecord: SyncStateRecord = { ...record, path: normPath };
    if (record.isDirectory === true && normRecordPath === normPath) {
        dirRecordByExactPath.set(normPath, clonedRecord);
    }
    for (let i: number = 0; i < allLevels.length - 1; i += 1) {
        const ancestor: string | undefined = allLevels[i];
        if (ancestor === undefined) {
            continue;
        }
        const bucket: SyncStateRecord[] | undefined =
            descendantsByDir.get(ancestor);
        if (bucket !== undefined) {
            bucket.push(clonedRecord);
        } else {
            descendantsByDir.set(ancestor, [clonedRecord]);
        }
    }
}

function markAncestorMismatchChain(
    ancestorCaseMismatchLower: Set<string>,
    normalizedPath: string
): void {
    let cursor: string = normalizedPath.toLowerCase();
    while (cursor !== "") {
        if (ancestorCaseMismatchLower.has(cursor)) {
            return;
        }
        ancestorCaseMismatchLower.add(cursor);
        const lastSlash: number = cursor.lastIndexOf("/");
        cursor = lastSlash === -1 ? "" : cursor.slice(0, lastSlash);
    }
}
