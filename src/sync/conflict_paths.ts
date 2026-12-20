import type { DataAdapter, ListedFiles } from "obsidian";
import {
    type CompiledIgnoreRule,
    type ConfigSyncOptions,
    isSyncCancelledError,
    type LocalItem,
    type SyncAction,
    SyncCancelledError
} from "../types";
import { util } from "../utilities";
import {
    hasCaseInsensitivePath,
    isSignalAborted,
    resolveLocalWritePath
} from "./engine_helpers";

export interface ConflictPathContext {
    readonly configDirLower: string;
    readonly configSyncOptions?: Readonly<ConfigSyncOptions>;
    readonly vault: { readonly adapter: DataAdapter };
}

export interface ConflictPathParams {
    readonly action: SyncAction;
    readonly customMatchers: ReadonlyArray<CompiledIgnoreRule> | undefined;
    readonly existingLowerPaths: Set<string> | undefined;
    readonly existingPaths: Set<string>;
    readonly localDirFsPathByLower: ReadonlyMap<string, string> | undefined;
    readonly localMap: ReadonlyMap<string, LocalItem>;
    readonly normalizedPath: string;
    readonly now: number;
    readonly reservedConflictPaths: Set<string> | undefined;
    readonly signal: AbortSignal | undefined;
}

export interface ResolvedConflictCopyPath {
    conflictPath: string;
    isConflictCopyCustomIgnored: boolean;
    localConflictWritePath: string;
}

const MAX_CONFLICT_PATH_PROBES: number = 64;
const RESERVED_CONFLICT_PATHS_BY_EXISTING_SET: WeakMap<
    Set<string>,
    Set<string>
> = new WeakMap<Set<string>, Set<string>>();

export function bindPlanReservedConflictPaths(
    existingPaths: Set<string>,
    reservedPaths: Set<string>
): void {
    RESERVED_CONFLICT_PATHS_BY_EXISTING_SET.set(existingPaths, reservedPaths);
}

export function getPlanReservedConflictPaths(
    existingPaths: Set<string>
): Set<string> | undefined {
    return RESERVED_CONFLICT_PATHS_BY_EXISTING_SET.get(existingPaths);
}

export async function resolveAvailableConflictCopyPath(
    ctx: ConflictPathContext,
    params: ConflictPathParams
): Promise<ResolvedConflictCopyPath> {
    const {
        action,
        customMatchers,
        existingLowerPaths,
        existingPaths,
        localDirFsPathByLower,
        localMap,
        normalizedPath,
        now,
        reservedConflictPaths,
        signal
    } = params;
    existingPaths.add(normalizedPath);
    existingLowerPaths?.add(normalizedPath.toLowerCase());

    let effectiveLowerPaths: Set<string> | undefined = existingLowerPaths;
    const ensureEffectiveLowerPaths = (): Set<string> => {
        if (effectiveLowerPaths === undefined) {
            effectiveLowerPaths = new Set<string>();
            for (const existing of existingPaths) {
                effectiveLowerPaths.add(existing.toLowerCase());
            }
        }
        return effectiveLowerPaths;
    };

    const normalizedPlanned: string =
        action.conflictCopyPath !== undefined
            ? util.normalizeVaultPath(action.conflictCopyPath)
            : "";
    const plannedLower: string = normalizedPlanned.toLowerCase();
    const isPlannedEligible: boolean =
        normalizedPlanned !== "" &&
        plannedLower !== normalizedPath.toLowerCase() &&
        !util.isExcludedNormalizedPath(
            normalizedPlanned,
            ctx.configDirLower,
            customMatchers,
            ctx.configSyncOptions
        ) &&
        !util.isConfigDirProtectedRootPath(
            normalizedPlanned,
            ctx.configDirLower,
            ctx.configSyncOptions
        );
    const isPlannedAvailable: boolean =
        isPlannedEligible &&
        ((reservedConflictPaths?.delete(normalizedPlanned) ?? false) ||
            !(effectiveLowerPaths !== undefined
                ? effectiveLowerPaths.has(plannedLower)
                : hasCaseInsensitivePath(existingPaths, normalizedPlanned)));

    const conflictSourcePath: string = resolveConflictCopySourcePath(
        normalizedPath,
        ctx.configDirLower,
        ctx.configSyncOptions
    );
    const nextConflictPath = (): string =>
        util.getConflictPath(
            conflictSourcePath,
            now,
            existingPaths,
            ensureEffectiveLowerPaths()
        );
    const reserveCandidate = (candidate: string): ResolvedConflictCopyPath => {
        if (
            util.isConfigDirProtectedRootPath(
                candidate,
                ctx.configDirLower,
                ctx.configSyncOptions
            )
        ) {
            throw new Error(
                `Conflict copy refused on protected configuration directory: ${candidate}`
            );
        }
        if (
            util.isExcludedNormalizedPath(
                candidate,
                ctx.configDirLower,
                undefined,
                ctx.configSyncOptions
            )
        ) {
            throw new Error(
                `Conflict copy refused on excluded path: ${candidate}`
            );
        }
        existingPaths.add(candidate);
        effectiveLowerPaths?.add(candidate.toLowerCase());
        return {
            conflictPath: candidate,
            isConflictCopyCustomIgnored: util.isExcludedNormalizedPath(
                candidate,
                ctx.configDirLower,
                customMatchers,
                ctx.configSyncOptions
            ),
            localConflictWritePath: resolveLocalWritePath(
                candidate,
                localMap,
                localDirFsPathByLower
            )
        };
    };

    let current: ResolvedConflictCopyPath = reserveCandidate(
        isPlannedAvailable ? normalizedPlanned : nextConflictPath()
    );
    let listedParent: boolean = false;
    const ensureParentListed = async (): Promise<Set<string>> => {
        if (listedParent) {
            return new Set<string>();
        }
        listedParent = true;
        return await listConflictParentSiblings(
            ctx,
            util.getParentPathNormalized(current.localConflictWritePath),
            existingPaths,
            ensureEffectiveLowerPaths(),
            signal
        );
    };

    if (current.isConflictCopyCustomIgnored) {
        const diskLower: Set<string> = await ensureParentListed();
        if (diskLower.has(current.conflictPath.toLowerCase())) {
            current = reserveCandidate(nextConflictPath());
        }
    }

    if (typeof ctx.vault.adapter.exists !== "function") {
        return current;
    }
    for (let probe: number = 0; probe < MAX_CONFLICT_PATH_PROBES; probe += 1) {
        util.throwIfAborted(signal);
        const existsOnDisk: boolean = await ctx.vault.adapter.exists(
            current.localConflictWritePath
        );
        util.throwIfAborted(signal);
        if (!existsOnDisk) {
            return current;
        }
        await ensureParentListed();
        if (probe === MAX_CONFLICT_PATH_PROBES - 1) {
            throw new Error(
                `Conflict copy path collision limit exceeded for ${normalizedPath}`
            );
        }
        current = reserveCandidate(nextConflictPath());
    }
    return current;
}

export function resolveConflictCopySourcePath(
    targetPath: string,
    configDirLower: string,
    configSyncOptions?: Readonly<ConfigSyncOptions>
): string {
    if (configDirLower === "") {
        return targetPath;
    }
    const parent: string = util.getParentPathNormalized(targetPath);
    if (parent.toLowerCase() !== configDirLower) {
        return targetPath;
    }
    const parsed: { originalPath: string; timestampUtc: string } | null =
        util.parseConflictCopyPath(targetPath);
    if (parsed === null) {
        return targetPath;
    }
    if (
        !util.isExcludedNormalizedPath(
            parsed.originalPath,
            configDirLower,
            undefined,
            configSyncOptions
        )
    ) {
        return parsed.originalPath;
    }
    return targetPath;
}

async function listConflictParentSiblings(
    ctx: ConflictPathContext,
    parentFsDir: string,
    existingPaths: Set<string>,
    existingLowerPaths: Set<string> | undefined,
    signal: AbortSignal | undefined
): Promise<Set<string>> {
    const diskLower: Set<string> = new Set<string>();
    if (typeof ctx.vault.adapter.list !== "function") {
        return diskLower;
    }
    try {
        util.throwIfAborted(signal);
        const listed: ListedFiles = await ctx.vault.adapter.list(parentFsDir);
        util.throwIfAborted(signal);
        for (const entry of [...listed.files, ...listed.folders]) {
            const norm: string = util.normalizeVaultPath(entry);
            if (norm !== "") {
                const lower: string = norm.toLowerCase();
                existingPaths.add(norm);
                existingLowerPaths?.add(lower);
                diskLower.add(lower);
            }
        }
    } catch (listErr: unknown) {
        if (isSyncCancelledError(listErr) || isSignalAborted(signal)) {
            throw isSyncCancelledError(listErr)
                ? listErr
                : new SyncCancelledError();
        }
    }
    return diskLower;
}
