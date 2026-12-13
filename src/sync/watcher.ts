import { log } from "../log";
import type {
    CompiledIgnoreRule,
    QueuedVaultEvent,
    WatcherEventType
} from "../types";
import { util } from "../utilities";
import { MAX_SAFE_TIMESTAMP_MS } from "./storage";

export interface VaultWatcherOptions {
    configDir: string;
    customIgnoreMatchers?: ReadonlyArray<CompiledIgnoreRule>;
    debounceSeconds: number;
    isFlushDeferred?: () => boolean;
    isSyncing: () => boolean;
    onFlush: (events: QueuedVaultEvent[]) => void | Promise<void>;
    onOverflow?: () => void | Promise<void>;
}

interface OverwrittenTarget {
    isDirectory: boolean;
    path: string;
}

export const LOCAL_MUTATION_SUPPRESSION_MS: number = 2000;
export const MAX_IGNORED_MUTATION_PATHS: number = 2000;
export const MAX_PENDING_WATCHER_EVENTS: number = 100;

const DEFAULT_REALTIME_DEBOUNCE_SECONDS: number = 5;
const MAX_REALTIME_DEBOUNCE_SECONDS: number = 300;
const MIN_REALTIME_DEBOUNCE_SECONDS: number = 1;

function clampDebounceSeconds(seconds: number): number {
    if (
        typeof seconds === "number" &&
        Number.isFinite(seconds) &&
        seconds >= MIN_REALTIME_DEBOUNCE_SECONDS
    ) {
        return Math.min(MAX_REALTIME_DEBOUNCE_SECONDS, Math.floor(seconds));
    }
    return DEFAULT_REALTIME_DEBOUNCE_SECONDS;
}

function resolveSafeTimestamp(timestamp: number): number {
    if (
        Number.isFinite(timestamp) &&
        timestamp > 0 &&
        timestamp <= MAX_SAFE_TIMESTAMP_MS - LOCAL_MUTATION_SUPPRESSION_MS
    ) {
        return timestamp;
    }
    return Date.now();
}

export class VaultWatcher {
    private active: boolean = true;
    private readonly configDirLower: string;
    private customIgnoreMatchers: ReadonlyArray<CompiledIgnoreRule>;
    private debounceSeconds: number;
    private readonly ignoredLocalMutationExpiryByLower: Map<string, number> =
        new Map<string, number>();
    private readonly isFlushDeferredFn: (() => boolean) | undefined;
    private readonly isSyncingFn: () => boolean;
    private lastSuppressionNow: number = 0;
    private readonly onFlush: (
        events: QueuedVaultEvent[]
    ) => void | Promise<void>;
    private readonly onOverflow: (() => void | Promise<void>) | undefined;
    private overflowed: boolean = false;
    private readonly overwrittenTargetByKey: Map<string, OverwrittenTarget> =
        new Map<string, OverwrittenTarget>();
    private readonly pendingEvents: Map<string, QueuedVaultEvent> = new Map<
        string,
        QueuedVaultEvent
    >();
    private timerId: number | null = null;

    public constructor(options: VaultWatcherOptions) {
        if (options.configDir !== "") {
            const normalizedConfigDir: string = util.normalizeVaultPath(
                options.configDir
            );
            if (normalizedConfigDir === "") {
                throw new Error(
                    `Invalid Obsidian configDir: ${options.configDir}`
                );
            }
            this.configDirLower = normalizedConfigDir.toLowerCase();
        } else {
            this.configDirLower = "";
        }
        this.customIgnoreMatchers =
            options.customIgnoreMatchers !== undefined
                ? [...options.customIgnoreMatchers]
                : [];
        this.debounceSeconds = clampDebounceSeconds(options.debounceSeconds);
        this.isFlushDeferredFn = options.isFlushDeferred;
        this.isSyncingFn = options.isSyncing;
        this.onFlush = options.onFlush;
        this.onOverflow = options.onOverflow;
    }

    private applyCreate(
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
                    existing.path !== path &&
                    existing.isDirectory === isDirectory
                ) {
                    const renameEvent: QueuedVaultEvent = {
                        isDirectory,
                        oldPath: existing.path,
                        path,
                        timestamp,
                        type: "rename"
                    };
                    if (!isDirectory) {
                        renameEvent.hasLocalModification = true;
                    }
                    this.setPendingEvent(key, renameEvent);
                    return;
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
                this.setPendingEvent(key, {
                    isDirectory,
                    path,
                    timestamp,
                    type: existing.type
                });
                return;
            case "rename": {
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
                return;
            }
            default: {
                const exhaustive: never = existing.type;
                return exhaustive;
            }
        }
    }

    private applyDelete(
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
                    existing.path !== path &&
                    existing.isDirectory === isDirectory
                ) {
                    const renameEvent: QueuedVaultEvent = {
                        isDirectory,
                        oldPath: path,
                        path: existing.path,
                        timestamp,
                        type: "rename"
                    };
                    if (!isDirectory) {
                        renameEvent.hasLocalModification = true;
                    }
                    this.setPendingEvent(key, renameEvent);
                    return;
                }
                this.pendingEvents.delete(key);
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

    private applyModify(path: string, timestamp: number): void {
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
                this.setPendingEvent(key, {
                    isDirectory: existing.isDirectory,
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
                this.setPendingEvent(key, {
                    hasLocalModification: true,
                    isDirectory: existing.isDirectory,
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
            this.setPendingEvent(oldKey, {
                isDirectory: existing.isDirectory,
                path: existing.path,
                timestamp: Math.max(existing.timestamp, timestamp),
                type: existing.isDirectory ? "create" : "modify"
            });
        }
    }

    private applyRename(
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
            this.setPendingEvent(key, {
                hasLocalModification: true,
                isDirectory,
                oldPath,
                path: newPath,
                timestamp,
                type: "rename"
            });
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

    private cancelTimer(): void {
        if (this.timerId !== null) {
            window.clearTimeout(this.timerId);
            this.timerId = null;
        }
    }

    public dispose(): void {
        this.active = false;
        this.cancelTimer();
        this.pendingEvents.clear();
        this.overwrittenTargetByKey.clear();
        this.overflowed = false;
        this.ignoredLocalMutationExpiryByLower.clear();
        this.lastSuppressionNow = 0;
    }

    private emitOverwrittenTarget(
        target: OverwrittenTarget | undefined,
        timestamp: number
    ): void {
        if (target !== undefined) {
            this.applyDelete(target.path, target.isDirectory, timestamp);
        }
    }

    public enqueueEvent(
        type: WatcherEventType,
        path: string,
        isDirectory: boolean,
        oldPath?: string,
        now: number = Date.now()
    ): void {
        if (!this.active || this.isSyncingFn()) {
            return;
        }
        const safeNow: number = resolveSafeTimestamp(now);

        if (type === "rename") {
            this.enqueueRenameEvent(path, isDirectory, oldPath, safeNow);
            return;
        }

        if (type === "modify" && isDirectory) {
            return;
        }
        const normalizedPath: string = util.normalizeVaultPath(path);
        if (normalizedPath === "" || this.isExcluded(normalizedPath)) {
            return;
        }
        if (this.isPathSuppressed(normalizedPath, safeNow)) {
            return;
        }
        if (this.rearmIfOverflowed()) {
            return;
        }
        switch (type) {
            case "create":
                this.applyCreate(normalizedPath, isDirectory, safeNow);
                break;
            case "modify":
                this.applyModify(normalizedPath, safeNow);
                break;
            case "delete":
                this.applyDelete(normalizedPath, isDirectory, safeNow);
                break;
            default: {
                const exhaustive: never = type;
                return exhaustive;
            }
        }
        this.updateTimerAfterMutation();
    }

    private enqueueRenameEvent(
        path: string,
        isDirectory: boolean,
        oldPath: string | undefined,
        safeNow: number
    ): void {
        const normalizedNew: string = util.normalizeVaultPath(path);
        const normalizedOld: string =
            typeof oldPath === "string" ? util.normalizeVaultPath(oldPath) : "";
        const newExcluded: boolean =
            normalizedNew === "" || this.isExcluded(normalizedNew);
        const oldExcluded: boolean =
            normalizedOld === "" || this.isExcluded(normalizedOld);

        if (oldExcluded && newExcluded) {
            return;
        }
        if (!oldExcluded && !newExcluded && normalizedOld === normalizedNew) {
            return;
        }
        if (oldExcluded) {
            if (this.isPathSuppressed(normalizedNew, safeNow)) {
                return;
            }
            if (this.rearmIfOverflowed()) {
                return;
            }
            this.applyCreate(normalizedNew, isDirectory, safeNow);
            this.updateTimerAfterMutation();
            return;
        }
        if (newExcluded) {
            if (this.isPathSuppressed(normalizedOld, safeNow)) {
                return;
            }
            if (this.rearmIfOverflowed()) {
                return;
            }
            this.applyDelete(normalizedOld, isDirectory, safeNow);
            this.updateTimerAfterMutation();
            return;
        }
        if (
            this.isPathSuppressed(normalizedOld, safeNow) &&
            this.isPathSuppressed(normalizedNew, safeNow)
        ) {
            return;
        }
        if (this.rearmIfOverflowed()) {
            return;
        }
        this.applyRename(normalizedOld, normalizedNew, isDirectory, safeNow);
        this.updateTimerAfterMutation();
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

    private flush(): void {
        this.timerId = null;
        if (!this.active) {
            return;
        }
        if (this.isSyncingFn() || this.isFlushDeferredFn?.() === true) {
            this.scheduleFlush();
            return;
        }
        if (this.overflowed) {
            this.overflowed = false;
            this.pendingEvents.clear();
            this.overwrittenTargetByKey.clear();
            if (this.onOverflow !== undefined) {
                try {
                    void Promise.resolve(this.onOverflow()).catch(
                        (err: unknown): void => {
                            log.error(
                                "Real-time sync overflow handler failed:",
                                err
                            );
                        }
                    );
                } catch (err: unknown) {
                    log.error("Real-time sync overflow handler failed:", err);
                }
            }
            return;
        }
        if (this.pendingEvents.size === 0) {
            return;
        }
        const batch: QueuedVaultEvent[] = Array.from(
            this.pendingEvents.values()
        );
        this.pendingEvents.clear();
        this.overwrittenTargetByKey.clear();
        try {
            void Promise.resolve(this.onFlush(batch)).catch(
                (err: unknown): void => {
                    log.error("Real-time sync flush handler failed:", err);
                }
            );
        } catch (err: unknown) {
            log.error("Real-time sync flush handler failed:", err);
        }
    }

    public getPendingCount(): number {
        return this.pendingEvents.size;
    }

    public isActive(): boolean {
        return this.active;
    }

    private isExcluded(normalizedPath: string): boolean {
        return util.isExcludedNormalizedPath(
            normalizedPath,
            this.configDirLower,
            this.customIgnoreMatchers
        );
    }

    private isPathSuppressed(normalizedPath: string, now: number): boolean {
        const lowerPath: string = normalizedPath.toLowerCase();
        const expiry: number | undefined =
            this.ignoredLocalMutationExpiryByLower.get(lowerPath);
        if (expiry === undefined) {
            return false;
        }
        if (expiry >= now) {
            return true;
        }
        this.ignoredLocalMutationExpiryByLower.delete(lowerPath);
        return false;
    }

    private pruneExpiredSuppressions(now: number, monotonic: boolean): void {
        for (const [
            lowerPath,
            expiry
        ] of this.ignoredLocalMutationExpiryByLower.entries()) {
            if (expiry < now) {
                this.ignoredLocalMutationExpiryByLower.delete(lowerPath);
            } else if (monotonic) {
                break;
            }
        }
    }

    private rearmIfOverflowed(): boolean {
        if (!this.overflowed) {
            return false;
        }
        this.scheduleFlush();
        return true;
    }

    private rebuildPendingEventForNewMatchers(event: QueuedVaultEvent): void {
        if (event.type === "rename" && event.oldPath !== undefined) {
            const oldExcluded: boolean = this.isExcluded(event.oldPath);
            const newExcluded: boolean = this.isExcluded(event.path);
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
            this.setPendingEvent(event.path.toLowerCase(), event);
            return;
        }
        if (this.isExcluded(event.path)) {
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

    private scheduleFlush(): void {
        this.cancelTimer();
        if (!this.active) {
            return;
        }
        this.timerId = window.setTimeout((): void => {
            this.flush();
        }, this.debounceSeconds * 1000);
    }

    public setCustomIgnoreMatchers(
        matchers: ReadonlyArray<CompiledIgnoreRule>
    ): void {
        this.customIgnoreMatchers = [...matchers];
        if (!this.active || this.overflowed) {
            return;
        }
        const snapshot: QueuedVaultEvent[] = Array.from(
            this.pendingEvents.values()
        );
        this.pendingEvents.clear();
        this.overwrittenTargetByKey.clear();
        for (const event of snapshot) {
            this.rebuildPendingEventForNewMatchers(event);
        }
        this.updateTimerAfterMutation();
    }

    public setDebounceSeconds(seconds: number): void {
        this.debounceSeconds = clampDebounceSeconds(seconds);
        if (this.active && this.timerId !== null) {
            this.scheduleFlush();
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

    public suppressLocalMutation(path: string, now: number = Date.now()): void {
        if (!this.active) {
            return;
        }
        const normalized: string = util.normalizeVaultPath(path);
        if (normalized === "" || this.isExcluded(normalized)) {
            return;
        }
        const safeNow: number = resolveSafeTimestamp(now);
        const monotonic: boolean = safeNow >= this.lastSuppressionNow;
        if (monotonic) {
            this.lastSuppressionNow = safeNow;
        }
        this.pruneExpiredSuppressions(safeNow, monotonic);
        const lowerPath: string = normalized.toLowerCase();
        if (this.ignoredLocalMutationExpiryByLower.has(lowerPath)) {
            this.ignoredLocalMutationExpiryByLower.delete(lowerPath);
        } else if (
            this.ignoredLocalMutationExpiryByLower.size >=
            MAX_IGNORED_MUTATION_PATHS
        ) {
            const oldestKey: string | undefined =
                this.ignoredLocalMutationExpiryByLower.keys().next().value;
            if (oldestKey !== undefined) {
                this.ignoredLocalMutationExpiryByLower.delete(oldestKey);
            }
        }
        this.ignoredLocalMutationExpiryByLower.set(
            lowerPath,
            safeNow + LOCAL_MUTATION_SUPPRESSION_MS
        );
    }

    private updateTimerAfterMutation(): void {
        if (this.overflowed || this.pendingEvents.size > 0) {
            this.scheduleFlush();
        } else {
            this.cancelTimer();
        }
    }
}
