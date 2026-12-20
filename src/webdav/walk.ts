import { log, redactSensitiveText } from "../log";
import type {
    CompiledIgnoreRule,
    ConfigSyncOptions,
    MultiStatusParseOptions,
    MultiStatusResult,
    RemoteItem,
    RemoteWalkOptions,
    SkippedPathWarningTracker,
    SyncLogEvent
} from "../types";
import { util } from "../utilities";

export interface WebDavWalkContext {
    readonly buildResourceUrl: (path: string, isDirectory: boolean) => string;
    readonly configDir: string;
    readonly configDirLower: string;
    readonly configSyncOptions?: Readonly<ConfigSyncOptions>;
    readonly expectedOrigin: string;
    readonly listDirectoryWithSelf: (
        dirPath: string,
        signal?: AbortSignal,
        parseOptions?: MultiStatusParseOptions
    ) => Promise<MultiStatusResult>;
}

interface WalkDirectoryFetchResult {
    items: RemoteItem[];
    omitted: number;
    self: RemoteItem | null;
    warnings: SyncLogEvent[];
}

interface WalkLoopState {
    activePruneFn: ((dir: RemoteItem) => RemoteItem[] | null) | undefined;
    readonly configSyncOptions: Readonly<ConfigSyncOptions>;
    readonly customIgnoreMatchers:
        | ReadonlyArray<CompiledIgnoreRule>
        | undefined;
    readonly discovered: RemoteItem[];
    readonly maxItems: number;
    readonly seenLowerPaths: Map<string, string>;
    readonly targetWarnings: SyncLogEvent[] | undefined;
    readonly visitedLowerDirs: Set<string>;
    readonly walkTracker: SkippedPathWarningTracker;
}

const WALK_CONCURRENCY: number = 4;

function assertRootEntryIsDirectory(
    entry: WalkDirectoryFetchResult | undefined
): void {
    if (entry !== undefined && entry.self !== null && !entry.self.isDirectory) {
        throw new Error(
            'WebDAV PROPFIND "" failed (remote path is not a directory)'
        );
    }
}

async function fetchWalkDirectory(
    ctx: WebDavWalkContext,
    dirPath: string,
    walkTracker: SkippedPathWarningTracker,
    customIgnoreMatchers: ReadonlyArray<CompiledIgnoreRule> | undefined,
    configSyncOptions: Readonly<ConfigSyncOptions>,
    signal?: AbortSignal
): Promise<WalkDirectoryFetchResult> {
    const dirTracker: SkippedPathWarningTracker =
        walkTracker.emitted >= walkTracker.maxWarnings
            ? {
                  emitted: walkTracker.maxWarnings,
                  maxWarnings: walkTracker.maxWarnings,
                  omitted: 0
              }
            : util.createSkippedPathWarningTracker(
                  walkTracker.maxWarnings - walkTracker.emitted
              );
    const dirWarnings: SyncLogEvent[] = [];
    const result: MultiStatusResult = await ctx.listDirectoryWithSelf(
        dirPath,
        signal,
        {
            configDir: ctx.configDir,
            configSyncOptions,
            customIgnoreMatchers,
            emitSummary: false,
            expectedOrigin: ctx.expectedOrigin,
            tracker: dirTracker,
            warnings: dirWarnings
        }
    );
    return {
        items: result.items,
        omitted: dirTracker.omitted,
        self: result.self,
        warnings: dirWarnings
    };
}

function ingestPrunedDescendants(
    ctx: WebDavWalkContext,
    parentDirPath: string,
    cachedDescendants: ReadonlyArray<RemoteItem>,
    state: WalkLoopState
): void {
    const requiredPrefix: string = `${parentDirPath}/`;
    for (const descendant of cachedDescendants) {
        if (
            typeof descendant !== "object" ||
            descendant === null ||
            typeof descendant.path !== "string"
        ) {
            continue;
        }
        const normDescPath: string = util.normalizeVaultPath(descendant.path);
        if (
            normDescPath === "" ||
            !normDescPath.startsWith(requiredPrefix) ||
            util.isExcludedNormalizedPath(
                normDescPath,
                ctx.configDirLower,
                state.customIgnoreMatchers,
                state.configSyncOptions
            )
        ) {
            continue;
        }
        const isDescDir: boolean = Boolean(descendant.isDirectory);
        const depth: number = util.countNormalizedPathDepth(normDescPath);
        if (depth > util.MAX_WALK_DEPTH) {
            recordDepthLimitWarning(
                normDescPath,
                isDescDir,
                "exceeded",
                state
            );
            continue;
        }
        const descLower: string = normDescPath.toLowerCase();
        if (!tryRegisterWalkPath(normDescPath, descLower, state)) {
            continue;
        }
        if (isDescDir) {
            if (
                !state.visitedLowerDirs.has(descLower) &&
                depth >= util.MAX_WALK_DEPTH
            ) {
                recordDepthLimitWarning(normDescPath, true, "at_max", state);
            }
            state.visitedLowerDirs.add(descLower);
        }
        const rawHref: string =
            typeof descendant.href === "string" ? descendant.href : "";
        const trimmedHref: string = rawHref.trim();
        const safeHref: string =
            trimmedHref !== "" && !util.hasControlChars(rawHref)
                ? trimmedHref
                : ctx.buildResourceUrl(normDescPath, isDescDir);
        const safeEtag: string =
            typeof descendant.etag === "string"
                ? util.normalizeEtag(descendant.etag)
                : "";
        const safeSize: number =
            !isDescDir &&
            typeof descendant.size === "number" &&
            Number.isSafeInteger(descendant.size) &&
            descendant.size >= 0
                ? descendant.size
                : 0;
        const safeRemoteFileId: string | undefined = !isDescDir
            ? util.normalizeRemoteFileId(descendant.remoteFileId)
            : undefined;
        state.discovered.push({
            etag: safeEtag,
            href: safeHref,
            isDirectory: isDescDir,
            ...(descendant.isWeakEtag === true ? { isWeakEtag: true } : {}),
            mtime: util.toSecondPrecision(descendant.mtime),
            path: normDescPath,
            ...(safeRemoteFileId !== undefined
                ? { remoteFileId: safeRemoteFileId }
                : {}),
            size: safeSize
        });
    }
}

function mergeSkippedWalkWarnings(
    dirWarnings: ReadonlyArray<SyncLogEvent>,
    dirOmitted: number,
    walkTracker: SkippedPathWarningTracker,
    targetWarnings?: SyncLogEvent[]
): void {
    for (const warningEvent of dirWarnings) {
        if (walkTracker.emitted < walkTracker.maxWarnings) {
            walkTracker.emitted += 1;
            if (warningEvent.message !== undefined) {
                log.warn(warningEvent.message);
            }
            targetWarnings?.push(warningEvent);
        } else {
            walkTracker.omitted += 1;
        }
    }
    if (dirOmitted > 0) {
        walkTracker.omitted += dirOmitted;
    }
}

function processWalkDirectoryChildren(
    ctx: WebDavWalkContext,
    children: ReadonlyArray<RemoteItem>,
    nextQueue: string[],
    state: WalkLoopState
): void {
    for (const item of children) {
        if (
            item.path === "" ||
            util.isExcludedNormalizedPath(
                item.path,
                ctx.configDirLower,
                state.customIgnoreMatchers,
                state.configSyncOptions
            )
        ) {
            continue;
        }
        const depth: number = util.countNormalizedPathDepth(item.path);
        if (depth > util.MAX_WALK_DEPTH) {
            recordDepthLimitWarning(
                item.path,
                item.isDirectory,
                "exceeded",
                state
            );
            continue;
        }
        const lowerPath: string = item.path.toLowerCase();
        if (!tryRegisterWalkPath(item.path, lowerPath, state)) {
            continue;
        }
        state.discovered.push(item);
        if (!item.isDirectory || state.visitedLowerDirs.has(lowerPath)) {
            continue;
        }
        state.visitedLowerDirs.add(lowerPath);
        if (depth >= util.MAX_WALK_DEPTH) {
            recordDepthLimitWarning(item.path, true, "at_max", state);
            continue;
        }
        if (
            state.activePruneFn !== undefined &&
            util.normalizeEtag(item.etag) !== ""
        ) {
            const cachedDescendants: RemoteItem[] | null =
                state.activePruneFn(item);
            if (cachedDescendants !== null) {
                ingestPrunedDescendants(ctx, item.path, cachedDescendants, state);
                continue;
            }
        }
        nextQueue.push(item.path);
    }
}

function recordDepthLimitWarning(
    itemPath: string,
    isDirectory: boolean,
    mode: "at_max" | "exceeded",
    state: WalkLoopState
): void {
    if (state.walkTracker.emitted >= state.walkTracker.maxWarnings) {
        state.walkTracker.omitted += 1;
        return;
    }
    const safeDisplay: string = redactSensitiveText(
        util.formatSkippedPathForLog(itemPath)
    );
    const message: string =
        mode === "at_max"
            ? `Skipping descendants of remote folder at maximum depth (${util.MAX_WALK_DEPTH}): ${safeDisplay}`
            : `Skipping remote ${isDirectory ? "folder" : "file"} exceeding maximum depth (${util.MAX_WALK_DEPTH}): ${safeDisplay}`;
    recordSkippedWalkWarning(
        isDirectory,
        message,
        state.walkTracker,
        state.targetWarnings
    );
}

function recordSkippedWalkWarning(
    isDirectory: boolean,
    message: string,
    walkTracker: SkippedPathWarningTracker,
    targetWarnings?: SyncLogEvent[]
): void {
    if (walkTracker.emitted < walkTracker.maxWarnings) {
        walkTracker.emitted += 1;
        log.warn(message);
        targetWarnings?.push({
            isDirectory,
            kind: "warning",
            message
        });
    } else {
        walkTracker.omitted += 1;
    }
}

export function resolveMaxWalkItems(rawLimit?: number): number {
    if (rawLimit !== undefined && Number.isFinite(rawLimit) && rawLimit >= 1) {
        return Math.min(util.MAX_WALK_ITEMS, Math.floor(rawLimit));
    }
    return util.MAX_WALK_ITEMS;
}

function tryRegisterWalkPath(
    itemPath: string,
    lowerPath: string,
    state: WalkLoopState
): boolean {
    const existingPath: string | undefined = state.seenLowerPaths.get(lowerPath);
    if (existingPath !== undefined) {
        if (existingPath !== itemPath) {
            log.warn(
                `Skipping case-colliding remote path: ${itemPath} (collides with ${existingPath})`
            );
        }
        return false;
    }
    if (state.discovered.length >= state.maxItems) {
        throw new Error(
            `Remote walk aborted: discovered items exceeded maximum limit (${state.maxItems})`
        );
    }
    state.seenLowerPaths.set(lowerPath, itemPath);
    return true;
}

export async function walkRemote(
    ctx: WebDavWalkContext,
    options?: RemoteWalkOptions
): Promise<RemoteItem[]> {
    const signal: AbortSignal | undefined = options?.signal;
    util.throwIfAborted(signal);
    const effectiveConfigSyncOptions: Readonly<ConfigSyncOptions> =
        util.sanitizeConfigSyncOptions(
            options?.configSyncOptions ?? ctx.configSyncOptions
        );
    const state: WalkLoopState = {
        activePruneFn: options?.canPruneDirectory,
        configSyncOptions: effectiveConfigSyncOptions,
        customIgnoreMatchers: options?.customIgnoreMatchers,
        discovered: [],
        maxItems: resolveMaxWalkItems(options?.maxItems),
        seenLowerPaths: new Map<string, string>(),
        targetWarnings: options?.warnings,
        visitedLowerDirs: new Set<string>([""]),
        walkTracker: util.createSkippedPathWarningTracker()
    };
    let currentQueue: string[] = [""];
    let isRootBatch: boolean = true;

    while (currentQueue.length > 0) {
        util.throwIfAborted(signal);
        const batch: string[] = currentQueue;
        currentQueue = [];

        let batchResults: WalkDirectoryFetchResult[] = [];
        if (isRootBatch && state.activePruneFn !== undefined) {
            const rootFetch: WalkDirectoryFetchResult =
                await fetchWalkDirectory(
                    ctx,
                    "",
                    state.walkTracker,
                    state.customIgnoreMatchers,
                    state.configSyncOptions,
                    signal
                );
            util.throwIfAborted(signal);
            assertRootEntryIsDirectory(rootFetch);
            if (
                rootFetch.self === null ||
                util.normalizeEtag(rootFetch.self.etag) === ""
            ) {
                state.activePruneFn = undefined;
                options?.onFullWalkFallback?.();
            }
            batchResults = [rootFetch];
        } else {
            const tasks: Array<() => Promise<WalkDirectoryFetchResult>> =
                batch.map(
                    (dirPath: string) =>
                        (): Promise<WalkDirectoryFetchResult> =>
                            fetchWalkDirectory(
                                ctx,
                                dirPath,
                                state.walkTracker,
                                state.customIgnoreMatchers,
                                state.configSyncOptions,
                                signal
                            )
                );
            batchResults = await util.runConcurrent(
                tasks,
                WALK_CONCURRENCY,
                signal
            );
            if (isRootBatch) {
                assertRootEntryIsDirectory(batchResults[0]);
            }
        }
        isRootBatch = false;

        for (const entry of batchResults) {
            mergeSkippedWalkWarnings(
                entry.warnings,
                entry.omitted,
                state.walkTracker,
                state.targetWarnings
            );
            processWalkDirectoryChildren(ctx, entry.items, currentQueue, state);
        }
    }

    if (state.walkTracker.omitted > 0) {
        const summaryMsg: string = `Skipped ${state.walkTracker.omitted} additional remote path(s) due to invalid path names or depth limits.`;
        log.warn(summaryMsg);
        state.targetWarnings?.push({
            kind: "warning",
            message: summaryMsg
        });
    }

    return state.discovered;
}
