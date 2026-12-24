import type { QueuedVaultEvent } from "../types";

interface OverwrittenTarget {
    isDirectory: boolean;
    path: string;
}

export const MAX_PENDING_WATCHER_EVENTS: number = 100;

export class WatcherEventCoalescer {
    private overflowed: boolean = false;
    private readonly overwrittenTargetByKey: Map<string, OverwrittenTarget> =
        new Map<string, OverwrittenTarget>();
    private readonly pendingEvents: Map<string, QueuedVaultEvent> = new Map<
        string,
        QueuedVaultEvent
    >();

    public applyCreate(
        path: string,
        isDirectory: boolean,
        timestamp: number
    ): void {
        const key: string = path.toLowerCase();
        const existing: QueuedVaultEvent | undefined =
            this.pendingEvents.get(key);
        if (existing === undefined) {
            this.setPendingEvent(key, {
                isDirectory,
                path,
                timestamp,
                type: "create"
            });
            return;
        }
        switch (existing.type) {
            case "delete":
                this.coalesceDeleteThenCreate(
                    key,
                    existing.path,
                    existing.isDirectory,
                    path,
                    isDirectory,
                    timestamp
                );
                return;
            case "create":
            case "modify":
                if (existing.type === "modify" && isDirectory) {
                    this.recordOverwrittenTargetIfAbsent(
                        key,
                        existing.path,
                        existing.isDirectory
                    );
                }
                this.setPendingEvent(key, {
                    isDirectory,
                    path,
                    timestamp,
                    type: isDirectory ? "create" : existing.type
                });
                return;
            case "rename":
                this.applyCreateOverRename(key, existing, path, isDirectory, timestamp);
                return;
            default: {
                const exhaustive: never = existing.type;
                return exhaustive;
            }
        }
    }

    private applyCreateOverRename(
        key: string,
        existing: QueuedVaultEvent,
        path: string,
        isDirectory: boolean,
        timestamp: number
    ): void {
        if (existing.isDirectory !== isDirectory) {
            this.pendingEvents.delete(key);
            this.restoreOverwrittenTarget(key, timestamp);
            if (
                existing.oldPath !== undefined &&
                existing.oldPath.toLowerCase() !== key
            ) {
                this.applyDeleteBeforeExisting(
                    existing.oldPath,
                    existing.isDirectory,
                    timestamp
                );
            } else if (
                existing.oldPath !== undefined &&
                !this.pendingEvents.has(key)
            ) {
                this.setPendingEvent(key, {
                    isDirectory: existing.isDirectory,
                    path: existing.oldPath,
                    timestamp,
                    type: "delete"
                });
            }
            this.applyCreate(path, isDirectory, timestamp);
            return;
        }
        if (existing.oldPath === path) {
            if (!isDirectory) {
                this.overwrittenTargetByKey.delete(key);
            } else {
                this.recordOverwrittenTargetIfAbsent(
                    key,
                    existing.oldPath,
                    existing.isDirectory
                );
            }
            this.setPendingEvent(key, {
                isDirectory,
                path,
                timestamp,
                type: isDirectory ? "create" : "modify"
            });
            return;
        }
        this.setPendingRename(
            key,
            existing.oldPath,
            path,
            isDirectory,
            timestamp,
            !isDirectory
        );
    }

    public applyDelete(
        path: string,
        isDirectory: boolean,
        timestamp: number
    ): void {
        const key: string = path.toLowerCase();
        const existing: QueuedVaultEvent | undefined =
            this.pendingEvents.get(key);
        if (existing === undefined) {
            this.setPendingEvent(key, {
                isDirectory,
                path,
                timestamp,
                type: "delete"
            });
            return;
        }
        switch (existing.type) {
            case "create":
                if (
                    this.tryCoalesceCaseRename(
                        key,
                        path,
                        existing.path,
                        isDirectory,
                        existing.isDirectory,
                        timestamp
                    )
                ) {
                    return;
                }
                this.pendingEvents.delete(key);
                this.restoreOverwrittenTarget(key, timestamp);
                return;
            case "modify":
            case "delete":
                this.setPendingEvent(key, {
                    isDirectory,
                    path,
                    timestamp,
                    type: "delete"
                });
                return;
            case "rename": {
                this.pendingEvents.delete(key);
                this.restoreOverwrittenTarget(key, timestamp);
                const origPath: string | undefined = existing.oldPath;
                if (origPath !== undefined) {
                    this.applyDeleteBeforeExisting(origPath, existing.isDirectory, timestamp);
                }
                return;
            }
            default: {
                const exhaustive: never = existing.type;
                return exhaustive;
            }
        }
    }

    private applyDeleteBeforeExisting(
        oldPath: string,
        isDirectory: boolean,
        timestamp: number
    ): void {
        const oldKey: string = oldPath.toLowerCase();
        const existing: QueuedVaultEvent | undefined =
            this.pendingEvents.get(oldKey);
        if (existing === undefined) {
            this.setPendingEvent(oldKey, {
                isDirectory,
                path: oldPath,
                timestamp,
                type: "delete"
            });
            return;
        }
        switch (existing.type) {
            case "create":
                this.coalesceDeleteThenCreate(
                    oldKey,
                    oldPath,
                    isDirectory,
                    existing.path,
                    existing.isDirectory,
                    Math.max(existing.timestamp, timestamp)
                );
                return;
            case "rename":
                this.recordOverwrittenTargetIfAbsent(oldKey, oldPath, isDirectory);
                return;
            case "modify":
                if (isDirectory) {
                    this.recordOverwrittenTargetIfAbsent(oldKey, oldPath, true);
                    this.setPendingEvent(oldKey, {
                        isDirectory: false,
                        path: existing.path,
                        timestamp: Math.max(existing.timestamp, timestamp),
                        type: "create"
                    });
                }
                return;
            case "delete":
                if (!existing.isDirectory && isDirectory) {
                    this.setPendingEvent(oldKey, {
                        isDirectory: true,
                        path: oldPath,
                        timestamp: Math.max(existing.timestamp, timestamp),
                        type: "delete"
                    });
                }
                return;
            default: {
                const exhaustive: never = existing.type;
                return exhaustive;
            }
        }
    }

    public applyModify(path: string, timestamp: number): void {
        const key: string = path.toLowerCase();
        const existing: QueuedVaultEvent | undefined =
            this.pendingEvents.get(key);
        if (existing === undefined) {
            this.setPendingEvent(key, {
                isDirectory: false,
                path,
                timestamp,
                type: "modify"
            });
            return;
        }
        switch (existing.type) {
            case "create":
            case "modify":
                if (existing.isDirectory) {
                    return;
                }
                this.setPendingEvent(key, {
                    isDirectory: false,
                    path,
                    timestamp,
                    type: existing.type
                });
                return;
            case "delete":
                if (existing.isDirectory) {
                    this.recordOverwrittenTargetIfAbsent(key, existing.path, true);
                    this.setPendingEvent(key, {
                        isDirectory: false,
                        path,
                        timestamp,
                        type: "create"
                    });
                    return;
                }
                this.setPendingEvent(key, {
                    isDirectory: false,
                    path,
                    timestamp,
                    type: "modify"
                });
                return;
            case "rename":
                if (existing.isDirectory) {
                    return;
                }
                if (existing.oldPath === path) {
                    this.overwrittenTargetByKey.delete(key);
                    this.setPendingEvent(key, {
                        isDirectory: false,
                        path,
                        timestamp,
                        type: "modify"
                    });
                    return;
                }
                this.setPendingRename(key, existing.oldPath, path, false, timestamp, true);
                return;
            default: {
                const exhaustive: never = existing.type;
                return exhaustive;
            }
        }
    }

    public applyRename(
        oldPath: string,
        newPath: string,
        isDirectory: boolean,
        timestamp: number
    ): void {
        const oldKey: string = oldPath.toLowerCase();
        const newKey: string = newPath.toLowerCase();
        if (oldKey === newKey) {
            this.applyRenameCaseOnly(
                oldKey,
                oldPath,
                newPath,
                isDirectory,
                timestamp
            );
            return;
        }
        this.applyRenameDistinct(
            oldKey,
            newKey,
            oldPath,
            newPath,
            isDirectory,
            timestamp
        );
    }

    private applyRenameCaseOnly(
        key: string,
        oldPath: string,
        newPath: string,
        isDirectory: boolean,
        timestamp: number
    ): void {
        const existing: QueuedVaultEvent | undefined =
            this.pendingEvents.get(key);
        if (existing === undefined || existing.type === "delete") {
            this.setPendingRename(key, oldPath, newPath, isDirectory, timestamp, false);
            return;
        }
        if (existing.type === "create") {
            this.setPendingEvent(key, {
                isDirectory,
                path: newPath,
                timestamp,
                type: "create"
            });
            return;
        }
        if (existing.type === "modify") {
            this.setPendingRename(key, oldPath, newPath, isDirectory, timestamp, !isDirectory);
            return;
        }
        const orig: string = existing.oldPath ?? oldPath;
        const modified: boolean =
            existing.hasLocalModification === true && !isDirectory;
        if (orig === newPath) {
            this.overwrittenTargetByKey.delete(key);
            if (modified) {
                this.setPendingEvent(key, {
                    isDirectory,
                    path: newPath,
                    timestamp,
                    type: "modify"
                });
            } else {
                this.pendingEvents.delete(key);
            }
            return;
        }
        this.setPendingRename(key, orig, newPath, isDirectory, timestamp, modified);
    }

    private applyRenameDistinct(
        oldKey: string,
        newKey: string,
        oldPath: string,
        newPath: string,
        isDirectory: boolean,
        timestamp: number
    ): void {
        const priorAtOld: QueuedVaultEvent | undefined =
            this.pendingEvents.get(oldKey);
        if (priorAtOld !== undefined) {
            this.pendingEvents.delete(oldKey);
        }
        const overwrittenAtOld: OverwrittenTarget | undefined =
            this.overwrittenTargetByKey.get(oldKey);
        if (overwrittenAtOld !== undefined) {
            this.overwrittenTargetByKey.delete(oldKey);
        }

        let resolvedOldPath: string = oldPath;
        let resolvedHasLocalMod: boolean = false;
        if (priorAtOld?.type === "create") {
            this.applyCreate(newPath, isDirectory, timestamp);
            this.emitOverwrittenTarget(overwrittenAtOld, timestamp);
            return;
        }
        if (priorAtOld?.type === "modify") {
            resolvedHasLocalMod = !isDirectory;
        } else if (priorAtOld?.type === "rename") {
            const orig: string = priorAtOld.oldPath ?? oldPath;
            const modified: boolean =
                priorAtOld.hasLocalModification === true && !isDirectory;
            if (orig === newPath) {
                this.evictOverwrittenRenameSource(
                    newKey,
                    orig.toLowerCase(),
                    timestamp
                );
                this.overwrittenTargetByKey.delete(newKey);
                if (modified) {
                    this.setPendingEvent(newKey, {
                        isDirectory,
                        path: newPath,
                        timestamp,
                        type: "modify"
                    });
                } else {
                    this.pendingEvents.delete(newKey);
                }
                this.emitOverwrittenTarget(overwrittenAtOld, timestamp);
                return;
            }
            resolvedOldPath = orig;
            resolvedHasLocalMod = modified;
        }

        const resolvedOldLower: string = resolvedOldPath.toLowerCase();
        this.evictOverwrittenRenameSource(newKey, resolvedOldLower, timestamp);
        const priorAtNew: QueuedVaultEvent | undefined =
            this.pendingEvents.get(newKey);
        if (resolvedOldLower === newKey) {
            this.overwrittenTargetByKey.delete(newKey);
        } else if (
            priorAtNew !== undefined &&
            (priorAtNew.type === "delete" || priorAtNew.type === "modify")
        ) {
            this.overwrittenTargetByKey.set(newKey, {
                isDirectory: priorAtNew.isDirectory,
                path: priorAtNew.path
            });
        } else if (
            priorAtNew?.type === "rename" &&
            priorAtNew.oldPath !== undefined &&
            priorAtNew.oldPath.toLowerCase() === newKey
        ) {
            this.recordOverwrittenTargetIfAbsent(
                newKey,
                priorAtNew.oldPath,
                priorAtNew.isDirectory
            );
        }

        this.setPendingRename(
            newKey,
            resolvedOldPath,
            newPath,
            isDirectory,
            timestamp,
            resolvedHasLocalMod
        );
        this.emitOverwrittenTarget(overwrittenAtOld, timestamp);
    }

    public clear(): void {
        this.pendingEvents.clear();
        this.overwrittenTargetByKey.clear();
        this.overflowed = false;
    }

    private coalesceDeleteThenCreate(
        key: string,
        deletedPath: string,
        deletedIsDirectory: boolean,
        createdPath: string,
        createdIsDirectory: boolean,
        timestamp: number
    ): void {
        if (
            this.tryCoalesceCaseRename(
                key,
                deletedPath,
                createdPath,
                deletedIsDirectory,
                createdIsDirectory,
                timestamp
            )
        ) {
            return;
        }
        if (deletedIsDirectory || createdIsDirectory) {
            this.recordOverwrittenTargetIfAbsent(
                key,
                deletedPath,
                deletedIsDirectory
            );
            this.setPendingEvent(key, {
                isDirectory: createdIsDirectory,
                path: createdPath,
                timestamp,
                type: "create"
            });
            return;
        }
        this.setPendingEvent(key, {
            isDirectory: false,
            path: createdPath,
            timestamp,
            type: "modify"
        });
    }

    public consumeOverflow(): boolean {
        if (!this.overflowed) {
            return false;
        }
        this.overflowed = false;
        this.pendingEvents.clear();
        this.overwrittenTargetByKey.clear();
        return true;
    }

    public drainEvents(): QueuedVaultEvent[] {
        const batch: QueuedVaultEvent[] = Array.from(
            this.pendingEvents.values()
        );
        this.pendingEvents.clear();
        this.overwrittenTargetByKey.clear();
        return batch;
    }

    private emitOverwrittenTarget(
        target: OverwrittenTarget | undefined,
        timestamp: number
    ): void {
        if (target !== undefined) {
            this.applyDeleteBeforeExisting(
                target.path,
                target.isDirectory,
                timestamp
            );
        }
    }

    private evictOverwrittenRenameSource(
        newKey: string,
        excludedSourceLower: string,
        timestamp: number
    ): void {
        const priorAtNew: QueuedVaultEvent | undefined =
            this.pendingEvents.get(newKey);
        if (
            priorAtNew === undefined ||
            priorAtNew.type !== "rename" ||
            priorAtNew.oldPath === undefined
        ) {
            return;
        }
        const prevSource: string = priorAtNew.oldPath;
        const prevSourceLower: string = prevSource.toLowerCase();
        if (
            prevSourceLower !== newKey &&
            prevSourceLower !== excludedSourceLower
        ) {
            this.applyDeleteBeforeExisting(
                prevSource,
                priorAtNew.isDirectory,
                timestamp
            );
        }
    }

    public getPendingCount(): number {
        return this.pendingEvents.size;
    }

    public hasPendingWork(): boolean {
        return this.overflowed || this.pendingEvents.size > 0;
    }

    public isOverflowed(): boolean {
        return this.overflowed;
    }

    public rebuildForExcludedPredicate(
        isExcluded: (normalizedPath: string) => boolean
    ): void {
        const snapshot: QueuedVaultEvent[] = Array.from(
            this.pendingEvents.values()
        );
        const previousOverwritten: Array<[string, OverwrittenTarget]> =
            Array.from(this.overwrittenTargetByKey.entries());
        this.pendingEvents.clear();
        this.overwrittenTargetByKey.clear();
        for (const event of snapshot) {
            this.rebuildPendingEventForNewMatchers(event, isExcluded);
        }
        for (const [key, target] of previousOverwritten) {
            if (isExcluded(target.path)) {
                continue;
            }
            const rebuilt: QueuedVaultEvent | undefined =
                this.pendingEvents.get(key);
            if (rebuilt === undefined) {
                continue;
            }
            if (rebuilt.type === "rename") {
                this.recordOverwrittenTargetIfAbsent(key, target.path, target.isDirectory);
            } else if (rebuilt.type === "create") {
                this.applyDeleteBeforeExisting(target.path, target.isDirectory, rebuilt.timestamp);
            }
        }
    }

    private rebuildPendingEventForNewMatchers(
        event: QueuedVaultEvent,
        isExcluded: (normalizedPath: string) => boolean
    ): void {
        if (event.type === "rename" && event.oldPath !== undefined) {
            const oldExcluded: boolean = isExcluded(event.oldPath);
            const newExcluded: boolean = isExcluded(event.path);
            if (oldExcluded && newExcluded) {
                return;
            }
            if (oldExcluded) {
                this.applyCreate(event.path, event.isDirectory, event.timestamp);
                return;
            }
            if (newExcluded) {
                this.applyDeleteBeforeExisting(event.oldPath, event.isDirectory, event.timestamp);
                return;
            }
            const key: string = event.path.toLowerCase();
            const existingAtKey: QueuedVaultEvent | undefined =
                this.pendingEvents.get(key);
            if (
                existingAtKey !== undefined &&
                (existingAtKey.type === "delete" ||
                    existingAtKey.type === "modify")
            ) {
                this.recordOverwrittenTargetIfAbsent(
                    key,
                    existingAtKey.path,
                    existingAtKey.isDirectory
                );
            }
            this.setPendingEvent(key, event);
            return;
        }
        if (isExcluded(event.path)) {
            return;
        }
        if (event.type === "create") {
            this.applyCreate(event.path, event.isDirectory, event.timestamp);
        } else if (event.type === "modify") {
            this.applyModify(event.path, event.timestamp);
        } else {
            const key: string = event.path.toLowerCase();
            if (!this.pendingEvents.has(key)) {
                this.setPendingEvent(key, event);
            }
        }
    }

    private recordOverwrittenTargetIfAbsent(
        key: string,
        path: string,
        isDirectory: boolean
    ): void {
        if (!this.overwrittenTargetByKey.has(key)) {
            this.overwrittenTargetByKey.set(key, { isDirectory, path });
        }
    }

    private restoreOverwrittenTarget(key: string, timestamp: number): void {
        const overwritten: OverwrittenTarget | undefined =
            this.overwrittenTargetByKey.get(key);
        if (overwritten !== undefined) {
            this.overwrittenTargetByKey.delete(key);
            this.applyDelete(
                overwritten.path,
                overwritten.isDirectory,
                timestamp
            );
        }
    }

    private setPendingEvent(key: string, event: QueuedVaultEvent): void {
        if (this.overflowed) {
            return;
        }
        if (
            !this.pendingEvents.has(key) &&
            this.pendingEvents.size >= MAX_PENDING_WATCHER_EVENTS
        ) {
            this.overflowed = true;
            this.pendingEvents.clear();
            this.overwrittenTargetByKey.clear();
            return;
        }
        this.pendingEvents.set(key, event);
    }

    private setPendingRename(
        key: string,
        oldPath: string | undefined,
        path: string,
        isDirectory: boolean,
        timestamp: number,
        hasLocalModification: boolean
    ): void {
        const event: QueuedVaultEvent = {
            isDirectory,
            oldPath,
            path,
            timestamp,
            type: "rename"
        };
        if (hasLocalModification && !isDirectory) {
            event.hasLocalModification = true;
        }
        this.setPendingEvent(key, event);
    }

    private tryCoalesceCaseRename(
        key: string,
        oldPath: string,
        newPath: string,
        oldIsDirectory: boolean,
        newIsDirectory: boolean,
        timestamp: number
    ): boolean {
        if (oldPath === newPath || oldIsDirectory !== newIsDirectory) {
            return false;
        }
        this.setPendingRename(
            key,
            oldPath,
            newPath,
            newIsDirectory,
            timestamp,
            !newIsDirectory
        );
        return true;
    }
}
