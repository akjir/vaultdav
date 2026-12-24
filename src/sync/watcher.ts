import { log } from "../log";
import {
    DEFAULT_SETTINGS,
    MAX_REALTIME_DEBOUNCE_SECONDS,
    MIN_REALTIME_DEBOUNCE_SECONDS
} from "../settings_schema";
import type {
    CompiledIgnoreRule,
    ConfigSyncOptions,
    QueuedVaultEvent,
    WatcherEventType
} from "../types";
import { util } from "../utilities";
import { MAX_SAFE_TIMESTAMP_MS } from "./storage";
import {
    MAX_PENDING_WATCHER_EVENTS,
    WatcherEventCoalescer
} from "./watcher_coalescer";

export { MAX_PENDING_WATCHER_EVENTS };

interface VaultWatcherOptions {
    configDir: string;
    configSyncOptions?: ConfigSyncOptions;
    customIgnoreMatchers?: ReadonlyArray<CompiledIgnoreRule>;
    debounceSeconds: number;
    isFlushDeferred?: () => boolean;
    isSyncing: () => boolean;
    onFlush: (events: QueuedVaultEvent[]) => void | Promise<void>;
    onOverflow?: () => void | Promise<void>;
}

export const LOCAL_MUTATION_SUPPRESSION_MS: number = 2000;
export const MAX_IGNORED_MUTATION_PATHS: number = 2000;

function clampDebounceSeconds(seconds: number): number {
    if (
        typeof seconds === "number" &&
        Number.isFinite(seconds) &&
        seconds >= MIN_REALTIME_DEBOUNCE_SECONDS
    ) {
        return Math.min(MAX_REALTIME_DEBOUNCE_SECONDS, Math.floor(seconds));
    }
    return DEFAULT_SETTINGS.realtimeDebounceSeconds;
}

function invokeAsyncCallback(
    callback: () => void | Promise<void>,
    errorMessage: string
): void {
    try {
        void Promise.resolve(callback()).catch((err: unknown): void => {
            log.error(errorMessage, err);
        });
    } catch (err: unknown) {
        log.error(errorMessage, err);
    }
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
    private readonly coalescer: WatcherEventCoalescer =
        new WatcherEventCoalescer();
    private readonly configDirLower: string;
    private configSyncOptions: Readonly<ConfigSyncOptions>;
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
        this.configSyncOptions = util.sanitizeConfigSyncOptions(
            options.configSyncOptions
        );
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

    private cancelTimer(): void {
        if (this.timerId !== null) {
            window.clearTimeout(this.timerId);
            this.timerId = null;
        }
    }

    public clearPendingWork(): void {
        this.cancelTimer();
        this.coalescer.clear();
    }

    public dispose(): void {
        this.active = false;
        this.cancelTimer();
        this.coalescer.clear();
        this.ignoredLocalMutationExpiryByLower.clear();
        this.lastSuppressionNow = 0;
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
                this.coalescer.applyCreate(normalizedPath, isDirectory, safeNow);
                break;
            case "modify":
                this.coalescer.applyModify(normalizedPath, safeNow);
                break;
            case "delete":
                this.coalescer.applyDelete(normalizedPath, isDirectory, safeNow);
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
            this.coalescer.applyCreate(normalizedNew, isDirectory, safeNow);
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
            this.coalescer.applyDelete(normalizedOld, isDirectory, safeNow);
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
        this.coalescer.applyRename(
            normalizedOld,
            normalizedNew,
            isDirectory,
            safeNow
        );
        this.updateTimerAfterMutation();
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
        if (this.coalescer.consumeOverflow()) {
            if (this.onOverflow !== undefined) {
                const overflowHandler: () => void | Promise<void> =
                    this.onOverflow;
                invokeAsyncCallback(
                    overflowHandler,
                    "Real-time sync overflow handler failed:"
                );
            }
            return;
        }
        if (this.coalescer.getPendingCount() === 0) {
            return;
        }
        const batch: QueuedVaultEvent[] = this.coalescer.drainEvents();
        invokeAsyncCallback(
            (): void | Promise<void> => this.onFlush(batch),
            "Real-time sync flush handler failed:"
        );
    }

    public flushNow(): void {
        if (!this.active || !this.coalescer.hasPendingWork()) {
            return;
        }
        this.cancelTimer();
        this.flush();
    }

    public getPendingCount(): number {
        return this.coalescer.getPendingCount();
    }

    public hasPendingWork(): boolean {
        return this.active && this.coalescer.hasPendingWork();
    }

    public isActive(): boolean {
        return this.active;
    }

    private isExcluded(normalizedPath: string): boolean {
        return util.isExcludedNormalizedPath(
            normalizedPath,
            this.configDirLower,
            this.customIgnoreMatchers,
            this.configSyncOptions
        );
    }

    private isPathSuppressed(normalizedPath: string, now: number): boolean {
        const lowerPath: string = normalizedPath.toLowerCase();
        const expiry: number | undefined =
            this.ignoredLocalMutationExpiryByLower.get(lowerPath);
        if (expiry === undefined) {
            return false;
        }
        if (expiry >= now && expiry <= now + LOCAL_MUTATION_SUPPRESSION_MS) {
            return true;
        }
        this.ignoredLocalMutationExpiryByLower.delete(lowerPath);
        return false;
    }

    private pruneExpiredSuppressions(now: number, monotonic: boolean): void {
        const maxValidExpiry: number = now + LOCAL_MUTATION_SUPPRESSION_MS;
        for (const [
            lowerPath,
            expiry
        ] of this.ignoredLocalMutationExpiryByLower.entries()) {
            if (expiry < now || expiry > maxValidExpiry) {
                this.ignoredLocalMutationExpiryByLower.delete(lowerPath);
            } else if (monotonic) {
                break;
            }
        }
    }

    private rearmIfOverflowed(): boolean {
        if (!this.coalescer.isOverflowed()) {
            return false;
        }
        this.scheduleFlush();
        return true;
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

    public setConfigSyncOptions(options?: ConfigSyncOptions): void {
        this.configSyncOptions = util.sanitizeConfigSyncOptions(options);
        if (!this.active || this.coalescer.isOverflowed()) {
            return;
        }
        this.coalescer.rebuildForExcludedPredicate((normalizedPath: string) =>
            this.isExcluded(normalizedPath)
        );
        this.updateTimerAfterMutation();
    }

    public setCustomIgnoreMatchers(
        matchers: ReadonlyArray<CompiledIgnoreRule>
    ): void {
        this.customIgnoreMatchers = [...matchers];
        if (!this.active || this.coalescer.isOverflowed()) {
            return;
        }
        this.coalescer.rebuildForExcludedPredicate((normalizedPath: string) =>
            this.isExcluded(normalizedPath)
        );
        this.updateTimerAfterMutation();
    }

    public setDebounceSeconds(seconds: number): void {
        this.debounceSeconds = clampDebounceSeconds(seconds);
        if (this.active && this.timerId !== null) {
            this.scheduleFlush();
        }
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
        this.lastSuppressionNow = safeNow;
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
        if (this.coalescer.hasPendingWork()) {
            this.scheduleFlush();
        } else {
            this.cancelTimer();
        }
    }
}
