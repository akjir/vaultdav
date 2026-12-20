import type {
    ConfigSyncOptions,
    LocalItem,
    RemoteItem,
    SkippedPathWarningTracker,
    SyncAction,
    SyncActionType,
    SyncDirection,
    SyncLogEvent,
    SyncStateRecord
} from "../types";
import { util } from "../utilities";
import {
    getOversizedFileSize,
    isLocalModified,
    isMetadataEqual,
    isRemoteModified,
    recordOversizedFileWarning,
    recordRemoteModifiedDeleteWarning
} from "./engine_helpers";

export interface PlanBuildContext {
    actions: SyncAction[];
    canonicalPathByLower: ReadonlyMap<string, string>;
    configDirLower: string;
    configSyncOptions: Readonly<ConfigSyncOptions>;
    directionProtectedLocalDirs: Set<string>;
    directionProtectedRemoteDirs: Set<string>;
    effectiveMaxFileSizeBytes: number;
    effectiveSyncDirection: SyncDirection;
    keptFolders: Set<string>;
    oversizedTracker: SkippedPathWarningTracker;
    remoteModifiedDeleteTracker: SkippedPathWarningTracker;
    reserveConflictPath: (conflictTargetPath: string) => string;
    sizeProtectedLocalDirs: Set<string>;
    sizeProtectedRemoteDirs: Set<string>;
    warnings: SyncLogEvent[];
}

export function markParentKept(
    path: string,
    canonicalPathByLower: ReadonlyMap<string, string>,
    keptFolders: Set<string>
): void {
    const parent: string = util.getParentPathNormalized(path);
    if (parent !== "") {
        const canonicalParent: string =
            canonicalPathByLower.get(parent.toLowerCase()) ?? parent;
        keptFolders.add(canonicalParent);
    }
}

export function planDirectoryAction(
    path: string,
    depth: number,
    local: LocalItem | undefined,
    remote: RemoteItem | undefined,
    stateRec: SyncStateRecord | undefined,
    ctx: PlanBuildContext
): void {
    if (local !== undefined && remote !== undefined) {
        markParentKept(path, ctx.canonicalPathByLower, ctx.keptFolders);
        pushAction(ctx, path, depth, true, "noop");
        return;
    }
    if (local !== undefined && remote === undefined) {
        planOneSidedDirectoryAction(path, depth, stateRec, "local_only", ctx);
        return;
    }
    if (local === undefined && remote !== undefined) {
        planOneSidedDirectoryAction(path, depth, stateRec, "remote_only", ctx);
        return;
    }
    if (ctx.keptFolders.has(path)) {
        markParentKept(path, ctx.canonicalPathByLower, ctx.keptFolders);
        if (ctx.effectiveSyncDirection !== "upload_only") {
            pushAction(ctx, path, depth, true, "create_local_dir");
        }
        if (ctx.effectiveSyncDirection !== "download_only") {
            pushAction(ctx, path, depth, true, "create_remote_dir");
        }
        return;
    }
    if (stateRec !== undefined) {
        pushAction(ctx, path, depth, true, "prune_state");
    }
}

export function planFileAction(
    path: string,
    depth: number,
    local: LocalItem | undefined,
    remote: RemoteItem | undefined,
    stateRec: SyncStateRecord | undefined,
    ctx: PlanBuildContext
): void {
    if (local === undefined && remote === undefined) {
        if (stateRec !== undefined) {
            pushAction(ctx, path, depth, false, "prune_state");
        }
        return;
    }

    const oversizedSize: number | null = getOversizedFileSize(
        local,
        remote,
        ctx.effectiveMaxFileSizeBytes
    );
    if (oversizedSize !== null) {
        if (stateRec !== undefined) {
            pushAction(ctx, path, depth, false, "prune_state");
        }
        if (local !== undefined) {
            markProtectedAncestors(path, ctx.canonicalPathByLower, ctx.sizeProtectedLocalDirs);
        }
        if (remote !== undefined) {
            markProtectedAncestors(path, ctx.canonicalPathByLower, ctx.sizeProtectedRemoteDirs);
        }
        recordOversizedFileWarning(path, oversizedSize, ctx.oversizedTracker, ctx.warnings);
        return;
    }

    if (local !== undefined && remote !== undefined) {
        planBothPresentFileAction(path, depth, local, remote, stateRec, ctx);
        return;
    }
    if (local !== undefined && remote === undefined) {
        planLocalOnlyFileAction(path, depth, local, stateRec, ctx);
        return;
    }
    if (local === undefined && remote !== undefined) {
        planRemoteOnlyFileAction(path, depth, remote, stateRec, ctx);
    }
}

function markProtectedAncestors(
    targetPath: string,
    canonicalPathByLower: ReadonlyMap<string, string>,
    protectedDirs: Set<string>
): void {
    let parent: string = util.getParentPathNormalized(targetPath);
    while (parent !== "") {
        const canonicalParent: string =
            canonicalPathByLower.get(parent.toLowerCase()) ?? parent;
        if (protectedDirs.has(canonicalParent)) {
            return;
        }
        protectedDirs.add(canonicalParent);
        parent = util.getParentPathNormalized(canonicalParent);
    }
}

function planBothPresentFileAction(
    path: string,
    depth: number,
    local: LocalItem,
    remote: RemoteItem,
    stateRec: SyncStateRecord | undefined,
    ctx: PlanBuildContext
): void {
    markParentKept(path, ctx.canonicalPathByLower, ctx.keptFolders);
    if (stateRec === undefined) {
        if (isMetadataEqual(local, remote)) {
            pushAction(ctx, path, depth, false, "noop");
            return;
        }
        if (ctx.effectiveSyncDirection === "upload_only") {
            pushAction(ctx, path, depth, false, "upload");
            return;
        }
        pushAction(ctx, path, depth, false, "conflict", ctx.reserveConflictPath(path));
        return;
    }
    const localMod: boolean = isLocalModified(local, stateRec);
    const remoteMod: boolean = isRemoteModified(remote, stateRec);
    if (!localMod && !remoteMod) {
        pushAction(ctx, path, depth, false, "noop");
        return;
    }
    if (localMod && !remoteMod) {
        pushAction(
            ctx,
            path,
            depth,
            false,
            ctx.effectiveSyncDirection === "download_only" ? "noop" : "upload"
        );
        return;
    }
    if (!localMod && remoteMod) {
        pushAction(
            ctx,
            path,
            depth,
            false,
            ctx.effectiveSyncDirection === "upload_only" ? "noop" : "download"
        );
        return;
    }
    if (ctx.effectiveSyncDirection === "upload_only") {
        pushAction(ctx, path, depth, false, "upload");
        return;
    }
    pushAction(ctx, path, depth, false, "conflict", ctx.reserveConflictPath(path));
}

function planLocalOnlyFileAction(
    path: string,
    depth: number,
    local: LocalItem,
    stateRec: SyncStateRecord | undefined,
    ctx: PlanBuildContext
): void {
    switch (ctx.effectiveSyncDirection) {
        case "download_only":
            if (stateRec !== undefined && !isLocalModified(local, stateRec)) {
                pushAction(ctx, path, depth, false, "delete_local");
                return;
            }
            markProtectedAncestors(path, ctx.canonicalPathByLower, ctx.directionProtectedLocalDirs);
            pushAction(ctx, path, depth, false, stateRec !== undefined ? "prune_state" : "noop");
            return;
        case "upload_only":
            markParentKept(path, ctx.canonicalPathByLower, ctx.keptFolders);
            pushAction(ctx, path, depth, false, "upload");
            return;
        case "bidirectional":
            if (stateRec === undefined || isLocalModified(local, stateRec)) {
                markParentKept(path, ctx.canonicalPathByLower, ctx.keptFolders);
                pushAction(ctx, path, depth, false, "upload");
                return;
            }
            pushAction(ctx, path, depth, false, "delete_local");
            return;
        default: {
            const exhaustive: never = ctx.effectiveSyncDirection;
            throw new Error(`Unhandled sync direction: ${String(exhaustive)}`);
        }
    }
}

function planOneSidedDirectoryAction(
    path: string,
    depth: number,
    stateRec: SyncStateRecord | undefined,
    side: "local_only" | "remote_only",
    ctx: PlanBuildContext
): void {
    const isKept: boolean = ctx.keptFolders.has(path);
    const isLocalOnly: boolean = side === "local_only";
    const createActionType: "create_local_dir" | "create_remote_dir" =
        isLocalOnly ? "create_remote_dir" : "create_local_dir";
    const deleteActionType: "delete_local" | "delete_remote" =
        isLocalOnly ? "delete_local" : "delete_remote";
    const sizeProtectedDirs: Set<string> = isLocalOnly
        ? ctx.sizeProtectedLocalDirs
        : ctx.sizeProtectedRemoteDirs;
    const directionProtectedDirs: Set<string> = isLocalOnly
        ? ctx.directionProtectedLocalDirs
        : ctx.directionProtectedRemoteDirs;

    if (util.isConfigDirProtectedRootPath(path, ctx.configDirLower, ctx.configSyncOptions)) {
        planProtectedConfigRootAction(
            path,
            depth,
            stateRec,
            isKept,
            side,
            createActionType,
            directionProtectedDirs,
            ctx
        );
        return;
    }

    const mode: "bidirectional" | "create_only" | "delete_only" =
        resolveOneSidedDirectoryMode(ctx.effectiveSyncDirection, side);
    if (mode === "delete_only") {
        if (
            isKept ||
            sizeProtectedDirs.has(path) ||
            directionProtectedDirs.has(path) ||
            stateRec === undefined ||
            !stateRec.isDirectory
        ) {
            markProtectedAncestors(path, ctx.canonicalPathByLower, directionProtectedDirs);
            pushAction(ctx, path, depth, true, "noop");
            return;
        }
        pushAction(ctx, path, depth, true, deleteActionType);
        return;
    }
    if (mode === "create_only") {
        if (sizeProtectedDirs.has(path) && !isKept) {
            pushAction(ctx, path, depth, true, "noop");
            return;
        }
        markParentKept(path, ctx.canonicalPathByLower, ctx.keptFolders);
        pushAction(ctx, path, depth, true, createActionType);
        return;
    }
    if (isKept) {
        markParentKept(path, ctx.canonicalPathByLower, ctx.keptFolders);
        pushAction(ctx, path, depth, true, createActionType);
        return;
    }
    if (sizeProtectedDirs.has(path)) {
        pushAction(ctx, path, depth, true, "noop");
        return;
    }
    if (stateRec === undefined || !stateRec.isDirectory) {
        markParentKept(path, ctx.canonicalPathByLower, ctx.keptFolders);
        pushAction(ctx, path, depth, true, createActionType);
        return;
    }
    pushAction(ctx, path, depth, true, deleteActionType);
}

function planProtectedConfigRootAction(
    path: string,
    depth: number,
    stateRec: SyncStateRecord | undefined,
    isKept: boolean,
    side: "local_only" | "remote_only",
    createActionType: "create_local_dir" | "create_remote_dir",
    directionProtectedDirs: Set<string>,
    ctx: PlanBuildContext
): void {
    if (!isKept) {
        pushAction(ctx, path, depth, true, stateRec !== undefined ? "prune_state" : "noop");
        return;
    }
    const blockedDirection: SyncDirection =
        side === "local_only" ? "download_only" : "upload_only";
    if (ctx.effectiveSyncDirection === blockedDirection) {
        markProtectedAncestors(path, ctx.canonicalPathByLower, directionProtectedDirs);
        pushAction(ctx, path, depth, true, "noop");
        return;
    }
    markParentKept(path, ctx.canonicalPathByLower, ctx.keptFolders);
    pushAction(ctx, path, depth, true, createActionType);
}

function planRemoteOnlyFileAction(
    path: string,
    depth: number,
    remote: RemoteItem,
    stateRec: SyncStateRecord | undefined,
    ctx: PlanBuildContext
): void {
    switch (ctx.effectiveSyncDirection) {
        case "download_only":
            markParentKept(path, ctx.canonicalPathByLower, ctx.keptFolders);
            pushAction(ctx, path, depth, false, "download");
            return;
        case "upload_only":
            if (stateRec === undefined) {
                markProtectedAncestors(
                    path,
                    ctx.canonicalPathByLower,
                    ctx.directionProtectedRemoteDirs
                );
                pushAction(ctx, path, depth, false, "noop");
                return;
            }
            if (isRemoteModified(remote, stateRec)) {
                markProtectedAncestors(
                    path,
                    ctx.canonicalPathByLower,
                    ctx.directionProtectedRemoteDirs
                );
                pushAction(ctx, path, depth, false, "prune_state");
                recordRemoteModifiedDeleteWarning(
                    path,
                    ctx.remoteModifiedDeleteTracker,
                    ctx.warnings
                );
                return;
            }
            pushAction(ctx, path, depth, false, "delete_remote");
            return;
        case "bidirectional":
            if (stateRec === undefined || isRemoteModified(remote, stateRec)) {
                markParentKept(path, ctx.canonicalPathByLower, ctx.keptFolders);
                pushAction(ctx, path, depth, false, "download");
                return;
            }
            pushAction(ctx, path, depth, false, "delete_remote");
            return;
        default: {
            const exhaustive: never = ctx.effectiveSyncDirection;
            throw new Error(`Unhandled sync direction: ${String(exhaustive)}`);
        }
    }
}

function pushAction(
    ctx: PlanBuildContext,
    path: string,
    depth: number,
    isDirectory: boolean,
    type: SyncActionType,
    conflictCopyPath?: string
): void {
    ctx.actions.push(
        conflictCopyPath !== undefined
            ? { conflictCopyPath, depth, isDirectory, path, type }
            : { depth, isDirectory, path, type }
    );
}

function resolveOneSidedDirectoryMode(
    direction: SyncDirection,
    side: "local_only" | "remote_only"
): "bidirectional" | "create_only" | "delete_only" {
    switch (direction) {
        case "download_only":
            return side === "local_only" ? "delete_only" : "create_only";
        case "upload_only":
            return side === "local_only" ? "create_only" : "delete_only";
        case "bidirectional":
            return "bidirectional";
        default: {
            const exhaustive: never = direction;
            throw new Error(`Unhandled sync direction: ${String(exhaustive)}`);
        }
    }
}
