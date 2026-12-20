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
                if (
                    this.tryCoalesceCaseRename(
                        key,
                        existing.path,
                        path,
                        existing.isDirectory,
                        isDirectory,
                        timestamp
                    )
                ) {
                    return;
                }
                if (isDirectory && !this.overwrittenTargetByKey.has(key)) {
                    this.overwrittenTargetByKey.set(key, {
                        isDirectory: existing.isDirectory,
                        path: existing.path
                    });
                }
                this.setPendingEvent(key, {
                    isDirectory,
                    path,
                    timestamp,
                    type: isDirectory ? "create" : "modify"
                });
                return;
            case "create":
            case "modify":
                if (
                    existing.type === "modify" &&
                    isDirectory &&
                    !this.overwrittenTargetByKey.has(key)
                ) {
                    this.overwrittenTargetByKey.set(key, {
                        isDirectory: existing.isDirectory,
                        path: existing.path
                    });
                }
                this.setPendingEvent(key, {
                    isDirectory,
                    path,
                    timestamp,
                    type: isDirectory ? "create" : existing.type
                });
                return;
            case "rename":
                this.applyCreateOverRename(
                    key,
                    existing,
                    path,
                    isDirectory,
                    timestamp
                );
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
                this.applyDelete(
                    existing.oldPath,
                    existing.isDirectory,
                    timestamp
                );
            }
            this.applyCreate(path, isDirectory, timestamp);
            return;
        }
        if (existing.oldPath === path) {
            if (!isDirectory) {
                this.overwrittenTargetByKey.delete(key);
            } else if (!this.overwrittenTargetByKey.has(key)) {
                this.overwrittenTargetByKey.set(key, {
                    isDirectory: existing.isDirectory,
                    path: existing.oldPath
                });
            }
            this.setPendingEvent(key, {
                isDirectory,
                path,
                timestamp,
                type: isDirectory ? "create" : "modify"
            });
            return;
        }
        const nextEvent: QueuedVaultEvent = {
            isDirectory,
            oldPath: existing.oldPath,
            path,
            timestamp,
            type: "rename"
        };
        if (!isDirectory) {
            nextEvent.hasLocalModification = true;
        }
        this.setPendingEvent(key, nextEvent);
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
                    this.applyDelete(origPath, existing.isDirectory, timestamp);
                }
                return;
            }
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
                this.setPendingEvent(key, {
                    hasLocalModification: true,
                    isDirectory: false,
                    oldPath: existing.oldPath,
                    path,
                    timestamp,
                    type: "rename"
                });
                return;
            default: {
                const exhaustive: never = existing.type;
                return exhaustive;
            }
        }
    }

    private applyRebuildRenameToDelete(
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
        if (existing.type === "create") {
            const mergedTimestamp: number = Math.max(
                existing.timestamp,
                timestamp
            );
            if (
                this.tryCoalesceCaseRename(
                    oldKey,
                    oldPath,
                    existing.path,
                    isDirectory,
                    existing.isDirectory,
                    mergedTimestamp
                )
            ) {
                return;
            }
            if (
                existing.isDirectory &&
                !this.overwrittenTargetByKey.has(oldKey)
            ) {
                this.overwrittenTargetByKey.set(oldKey, {
                    isDirectory,
                    path: oldPath
                });
            }
            this.setPendingEvent(oldKey, {
                isDirectory: existing.isDirectory,
                path: existing.path,
                timestamp: mergedTimestamp,
                type: existing.isDirectory ? "create" : "modify"
            });
            return;
        }
        if (
            existing.type === "rename" &&
            !this.overwrittenTargetByKey.has(oldKey)
        ) {
            this.overwrittenTargetByKey.set(oldKey, {
                isDirectory,
                path: oldPath
            });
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
            this.setPendingEvent(key, {
                isDirectory,
                oldPath,
                path: newPath,
                timestamp,
                type: "rename"
            });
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
            const renameEvent: QueuedVaultEvent = {
                isDirectory,
                oldPath,
                path: newPath,
                timestamp,
                type: "rename"
            };
            if (!isDirectory) {
                renameEvent.hasLocalModification = true;
            }
            this.setPendingEvent(key, renameEvent);
            return;
        }
        const orig: string = existing.oldPath ?? oldPath;
        const modified: boolean =
            existing.hasLocalModification === true && !isDirectory;
        if (orig === newPath) {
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
        const nextEvent: QueuedVaultEvent = {
            isDirectory,
            oldPath: orig,
            path: newPath,
            timestamp,
            type: "rename"
        };
        if (modified) {
            nextEvent.hasLocalModification = true;
        }
        this.setPendingEvent(key, nextEvent);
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

        this.evictOverwrittenRenameSource(
            newKey,
            resolvedOldPath.toLowerCase(),
            timestamp
        );
        const priorAtNew: QueuedVaultEvent | undefined =
            this.pendingEvents.get(newKey);
        if (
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
            priorAtNew.oldPath.toLowerCase() === newKey &&
            !this.overwrittenTargetByKey.has(newKey)
        ) {
            this.overwrittenTargetByKey.set(newKey, {
                isDirectory: priorAtNew.isDirectory,
                path: priorAtNew.oldPath
            });
        }

        const resolvedEvent: QueuedVaultEvent = {
            isDirectory,
            oldPath: resolvedOldPath,
            path: newPath,
            timestamp,
            type: "rename"
        };
        if (resolvedHasLocalMod) {
            resolvedEvent.hasLocalModification = true;
        }
        this.setPendingEvent(newKey, resolvedEvent);
        this.emitOverwrittenTarget(overwrittenAtOld, timestamp);
    }

    public clear(): void {
        this.pendingEvents.clear();
        this.overwrittenTargetByKey.clear();
        this.overflowed = false;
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
            this.applyDelete(target.path, target.isDirectory, timestamp);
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
            this.applyDelete(prevSource, priorAtNew.isDirectory, timestamp);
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
            if (
                rebuilt.type === "rename" &&
                !this.overwrittenTargetByKey.has(key)
            ) {
                this.overwrittenTargetByKey.set(key, target);
            } else if (rebuilt.type === "create") {
                this.applyRebuildRenameToDelete(
                    target.path,
                    target.isDirectory,
                    rebuilt.timestamp
                );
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
                this.applyCreate(
                    event.path,
                    event.isDirectory,
                    event.timestamp
                );
                return;
            }
            if (newExcluded) {
                this.applyRebuildRenameToDelete(
                    event.oldPath,
                    event.isDirectory,
                    event.timestamp
                );
                return;
            }
            const key: string = event.path.toLowerCase();
            const existingAtKey: QueuedVaultEvent | undefined =
                this.pendingEvents.get(key);
            if (
                existingAtKey !== undefined &&
                (existingAtKey.type === "delete" ||
                    existingAtKey.type === "modify") &&
                !this.overwrittenTargetByKey.has(key)
            ) {
                this.overwrittenTargetByKey.set(key, {
                    isDirectory: existingAtKey.isDirectory,
                    path: existingAtKey.path
                });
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
        const renameEvent: QueuedVaultEvent = {
            isDirectory: newIsDirectory,
            oldPath,
            path: newPath,
            timestamp,
            type: "rename"
        };
        if (!newIsDirectory) {
            renameEvent.hasLocalModification = true;
        }
        this.setPendingEvent(key, renameEvent);
        return true;
    }
}
