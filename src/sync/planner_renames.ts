import type {
    LocalItem,
    RemoteItem,
    SyncAction,
    SyncDirection,
    SyncStateRecord
} from "../types";
import { util } from "../utilities";
import { isLocalModified, isRemoteModified } from "./engine_helpers";
import type { PlanIndexState } from "./planner_index";

interface PendingRenameRewrite {
    keepDownload: boolean;
    renameAction: SyncAction;
}

export function applyRemoteFileRenameMatches(
    actions: SyncAction[],
    state: PlanIndexState,
    effectiveSyncDirection: SyncDirection
): SyncAction[] {
    if (effectiveSyncDirection === "upload_only" || actions.length < 2) {
        return actions;
    }
    const stateIdCounts: Map<string, number> = countRemoteFileIds(
        state.stateMap.values()
    );
    if (stateIdCounts.size === 0) {
        return actions;
    }
    const remoteIdCounts: Map<string, number> = countRemoteFileIds(
        state.remoteMap.values()
    );
    if (remoteIdCounts.size === 0) {
        return actions;
    }

    const deleteIndexById: Map<string, number> = new Map<string, number>();
    const downloadIndexById: Map<string, number> = new Map<string, number>();
    for (let i: number = 0; i < actions.length; i += 1) {
        const action: SyncAction | undefined = actions[i];
        if (action === undefined || action.isDirectory) {
            continue;
        }
        if (action.type === "delete_local") {
            const local: LocalItem | undefined = state.localMap.get(
                action.path
            );
            const stateRec: SyncStateRecord | undefined = state.stateMap.get(
                action.path
            );
            if (
                local === undefined ||
                local.isDirectory ||
                stateRec === undefined ||
                stateRec.isDirectory ||
                isLocalModified(local, stateRec)
            ) {
                continue;
            }
            const stateId: string | undefined = util.normalizeRemoteFileId(
                stateRec.remoteFileId
            );
            if (
                stateId !== undefined &&
                stateIdCounts.get(stateId) === 1 &&
                remoteIdCounts.get(stateId) === 1
            ) {
                deleteIndexById.set(stateId, i);
            }
        } else if (action.type === "download") {
            const remote: RemoteItem | undefined = state.remoteMap.get(
                action.path
            );
            if (
                remote === undefined ||
                remote.isDirectory ||
                state.localLowerMap.has(action.path.toLowerCase()) ||
                state.directoryPaths.has(action.path)
            ) {
                continue;
            }
            const remoteId: string | undefined = util.normalizeRemoteFileId(
                remote.remoteFileId
            );
            if (
                remoteId !== undefined &&
                stateIdCounts.get(remoteId) === 1 &&
                remoteIdCounts.get(remoteId) === 1
            ) {
                downloadIndexById.set(remoteId, i);
            }
        }
    }
    if (deleteIndexById.size === 0 || downloadIndexById.size === 0) {
        return actions;
    }

    const removedIndices: Set<number> = new Set<number>();
    const renameByDownloadIndex: Map<number, PendingRenameRewrite> = new Map<
        number,
        PendingRenameRewrite
    >();
    for (const [fileId, deleteIndex] of deleteIndexById.entries()) {
        const downloadIndex: number | undefined = downloadIndexById.get(fileId);
        if (downloadIndex === undefined) {
            continue;
        }
        const deleteAction: SyncAction | undefined = actions[deleteIndex];
        const downloadAction: SyncAction | undefined = actions[downloadIndex];
        if (
            deleteAction === undefined ||
            downloadAction === undefined ||
            deleteAction.path.toLowerCase() ===
                downloadAction.path.toLowerCase()
        ) {
            continue;
        }
        const stateRec: SyncStateRecord | undefined = state.stateMap.get(
            deleteAction.path
        );
        const remote: RemoteItem | undefined = state.remoteMap.get(
            downloadAction.path
        );
        if (stateRec === undefined || remote === undefined) {
            continue;
        }
        removedIndices.add(deleteIndex);
        renameByDownloadIndex.set(downloadIndex, {
            keepDownload: isRemoteModified(remote, stateRec),
            renameAction: {
                depth: downloadAction.depth,
                isDirectory: false,
                oldPath: deleteAction.path,
                path: downloadAction.path,
                type: "rename_local"
            }
        });
    }
    if (removedIndices.size === 0) {
        return actions;
    }

    const rewritten: SyncAction[] = [];
    for (let i: number = 0; i < actions.length; i += 1) {
        if (removedIndices.has(i)) {
            continue;
        }
        const action: SyncAction | undefined = actions[i];
        if (action === undefined) {
            continue;
        }
        const matched: PendingRenameRewrite | undefined =
            renameByDownloadIndex.get(i);
        if (matched !== undefined) {
            rewritten.push(matched.renameAction);
            if (matched.keepDownload) {
                rewritten.push(action);
            }
            continue;
        }
        rewritten.push(action);
    }
    return rewritten;
}

function countRemoteFileIds(
    records: Iterable<{ readonly remoteFileId?: string }>
): Map<string, number> {
    const counts: Map<string, number> = new Map<string, number>();
    for (const record of records) {
        const id: string | undefined = util.normalizeRemoteFileId(
            record.remoteFileId
        );
        if (id !== undefined) {
            counts.set(id, (counts.get(id) ?? 0) + 1);
        }
    }
    return counts;
}
