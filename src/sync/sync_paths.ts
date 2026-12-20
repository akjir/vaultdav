import type { DataAdapter, DataWriteOptions, Stat } from "obsidian";
import type { LocalItem, RemoteItem } from "../types";
import { util } from "../utilities";

export function buildLocalFileItemFromStat(
    normalizedPath: string,
    stat: Stat,
    fsPath?: string
): LocalItem {
    const safeMtime: number =
        Number.isFinite(stat.mtime) && stat.mtime > 0 ? stat.mtime : 0;
    const safeCtime: number =
        Number.isFinite(stat.ctime) && stat.ctime > 0 ? stat.ctime : 0;
    const mtime: number = safeMtime > 0 ? safeMtime : safeCtime;
    const size: number =
        Number.isFinite(stat.size) && stat.size > 0 ? stat.size : 0;
    const item: LocalItem = {
        ctime: safeCtime > 0 ? safeCtime : mtime,
        isDirectory: false,
        mtime,
        path: normalizedPath,
        size
    };
    if (fsPath !== undefined && fsPath !== normalizedPath) {
        item.fsPath = fsPath;
    }
    return item;
}

export function buildWriteOptions(
    mtime: number,
    ctime?: number
): DataWriteOptions | undefined {
    const safeMtime: number = util.toSecondPrecision(mtime);
    const safeCtime: number =
        ctime !== undefined && Number.isFinite(ctime) && ctime > 0
            ? Math.floor(ctime)
            : 0;
    if (safeMtime <= 0 && safeCtime <= 0) {
        return undefined;
    }
    const options: DataWriteOptions = {};
    if (safeMtime > 0) {
        options.mtime = safeMtime;
    }
    if (safeCtime > 0) {
        options.ctime = safeCtime;
    }
    return options;
}

export function extractDescendantSuffix(
    path: string,
    ancestorPathLower: string,
    ancestorSegmentCount: number
): string | null {
    const lowerPath: string = path.toLowerCase();
    if (
        lowerPath.length <= ancestorPathLower.length + 1 ||
        lowerPath.charCodeAt(ancestorPathLower.length) !== 47 ||
        !lowerPath.startsWith(ancestorPathLower)
    ) {
        return null;
    }
    if (
        path.length > ancestorPathLower.length + 1 &&
        path.charCodeAt(ancestorPathLower.length) === 47 &&
        path.slice(0, ancestorPathLower.length).toLowerCase() ===
            ancestorPathLower
    ) {
        return path.slice(ancestorPathLower.length + 1);
    }
    const segments: string[] = path.split("/");
    if (segments.length <= ancestorSegmentCount) {
        return null;
    }
    return segments.slice(ancestorSegmentCount).join("/");
}

export function hasCaseInsensitivePath(
    paths: ReadonlySet<string>,
    candidatePath: string
): boolean {
    if (paths.has(candidatePath)) {
        return true;
    }
    const lowerCandidate: string = candidatePath.toLowerCase();
    for (const existing of paths) {
        if (existing.toLowerCase() === lowerCandidate) {
            return true;
        }
    }
    return false;
}

export function normalizeConfigDirLower(configDir: string): string {
    if (configDir === "") {
        return "";
    }
    return util.normalizeVaultPath(configDir).toLowerCase();
}

export function resolveLocalFsPath(
    normalizedPath: string,
    local?: LocalItem,
    explicitFsPath?: string
): string {
    const candidate: string | undefined = explicitFsPath ?? local?.fsPath;
    if (
        candidate !== undefined &&
        candidate !== "" &&
        !util.hasControlChars(candidate) &&
        !candidate.startsWith("/") &&
        !candidate.endsWith("/") &&
        !candidate.includes("//") &&
        !candidate.includes("\\") &&
        candidate.trim() === candidate
    ) {
        const normCandidate: string = util.normalizeVaultPath(candidate);
        if (
            normCandidate !== "" &&
            (normCandidate === normalizedPath ||
                normCandidate.toLowerCase() === normalizedPath.toLowerCase())
        ) {
            return candidate;
        }
    }
    if (local !== undefined) {
        const normLocal: string = resolveNormalizedIdentity(
            local.path,
            normalizedPath.toLowerCase()
        );
        if (normLocal !== "") {
            return normLocal;
        }
    }
    return normalizedPath;
}

export function resolveLocalWritePath(
    normalizedPath: string,
    localMap?: ReadonlyMap<string, LocalItem>,
    localDirFsPathByLower?: ReadonlyMap<string, string>
): string {
    if (localMap !== undefined) {
        const directLocal: LocalItem | undefined = localMap.get(normalizedPath);
        if (directLocal !== undefined) {
            return resolveLocalFsPath(normalizedPath, directLocal);
        }
    }
    const ancestors: string[] = util.getNormalizedFolderLevels(
        normalizedPath,
        false
    );
    for (let i: number = ancestors.length - 1; i >= 0; i -= 1) {
        const ancestor: string | undefined = ancestors[i];
        if (ancestor === undefined) {
            continue;
        }
        let localDirPath: string = "";
        if (localMap !== undefined) {
            const localDir: LocalItem | undefined = localMap.get(ancestor);
            if (localDir !== undefined && localDir.isDirectory) {
                localDirPath = resolveLocalFsPath(ancestor, localDir);
            }
        }
        if (localDirPath === "" && localDirFsPathByLower !== undefined) {
            const candidateDirPath: string | undefined =
                localDirFsPathByLower.get(ancestor.toLowerCase());
            if (
                candidateDirPath !== undefined &&
                resolveLocalFsPath(ancestor, undefined, candidateDirPath) ===
                    candidateDirPath
            ) {
                localDirPath = candidateDirPath;
            }
        }
        if (localDirPath !== "") {
            return `${localDirPath}${normalizedPath.slice(ancestor.length)}`;
        }
    }
    return normalizedPath;
}

export function resolveRemotePathCasing(
    normalizedPath: string,
    remoteMap?: ReadonlyMap<string, RemoteItem>,
    remoteDirCasingByLower?: ReadonlyMap<string, string>
): string {
    if (remoteMap !== undefined) {
        const directRemote: RemoteItem | undefined =
            remoteMap.get(normalizedPath);
        if (directRemote !== undefined) {
            const normDirect: string = resolveNormalizedIdentity(
                directRemote.path,
                normalizedPath.toLowerCase()
            );
            if (normDirect !== "") {
                return normDirect;
            }
        }
    }
    const ancestors: string[] = util.getNormalizedFolderLevels(
        normalizedPath,
        false
    );
    for (let i: number = ancestors.length - 1; i >= 0; i -= 1) {
        const ancestor: string | undefined = ancestors[i];
        if (ancestor === undefined) {
            continue;
        }
        const ancestorLower: string = ancestor.toLowerCase();
        let remoteDirPath: string = "";
        if (remoteMap !== undefined) {
            const remoteDir: RemoteItem | undefined = remoteMap.get(ancestor);
            if (remoteDir !== undefined && remoteDir.isDirectory) {
                remoteDirPath = resolveNormalizedIdentity(
                    remoteDir.path,
                    ancestorLower
                );
            }
        }
        if (remoteDirPath === "" && remoteDirCasingByLower !== undefined) {
            const cachedDir: string | undefined =
                remoteDirCasingByLower.get(ancestorLower);
            if (cachedDir !== undefined) {
                remoteDirPath = resolveNormalizedIdentity(
                    cachedDir,
                    ancestorLower
                );
            }
        }
        if (remoteDirPath !== "") {
            return `${remoteDirPath}${normalizedPath.slice(ancestor.length)}`;
        }
    }
    return normalizedPath;
}

export async function statLocalPathSafe(
    adapter: DataAdapter,
    path: string
): Promise<Stat | null> {
    if (typeof adapter.stat !== "function") {
        return null;
    }
    return (await adapter.stat(path)) ?? null;
}

function resolveNormalizedIdentity(
    rawPath: string,
    expectedLower: string
): string {
    const normalized: string = util.normalizeVaultPath(rawPath);
    return normalized !== "" && normalized.toLowerCase() === expectedLower
        ? normalized
        : "";
}
