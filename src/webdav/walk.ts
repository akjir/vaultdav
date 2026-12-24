import { log, redactSensitiveText } from "../log";
import {
    type CompiledIgnoreRule,
    type ConfigSyncOptions,
    isSyncCancelledError,
    type MultiStatusParseOptions,
    type MultiStatusResult,
    type RemoteItem,
    type RemoteWalkOptions,
    type SkippedPathWarningTracker,
    SyncCancelledError,
    type SyncLogEvent
} from "../types";
import { util } from "../utilities";
import { resolveWebDavConcurrency } from "./http";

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
    readonly maxConcurrency?: number;
}

interface AdmittedWalkCandidate {
    readonly depth: number;
    readonly lowerPath: string;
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

const WALK_WAVE_MULTIPLIER: number = 4;

function admitWalkCandidate(
    ctx: WebDavWalkContext,
    itemPath: string,
    isDirectory: boolean,
    state: WalkLoopState
): AdmittedWalkCandidate | null {
    if (
        itemPath === "" ||
        util.isExcludedNormalizedPath(
            itemPath,
            ctx.configDirLower,
            state.customIgnoreMatchers,
            state.configSyncOptions
        )
    ) {
        return null;
    }
    const depth: number = util.countNormalizedPathDepth(itemPath);
    if (depth > util.MAX_WALK_DEPTH) {
        recordDepthLimitWarning(itemPath, isDirectory, "exceeded", state);
        return null;
    }
    const lowerPath: string = itemPath.toLowerCase();
    if (!tryRegisterWalkPath(itemPath, lowerPath, isDirectory, state)) {
        return null;
    }
    return { depth, lowerPath };
}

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

async function fetchWalkWave(
    ctx: WebDavWalkContext,
    wave: ReadonlyArray<string>,
    state: WalkLoopState,
    runController: AbortController,
    walkConcurrency: number,
    signal?: AbortSignal
): Promise<WalkDirectoryFetchResult[]> {
    let waveFailed: boolean = false;
    let hasWaveError: boolean = false;
    let waveRootError: unknown = undefined;

    const tasks: Array<() => Promise<WalkDirectoryFetchResult | null>> =
        wave.map(
            (dirPath: string) =>
                async (): Promise<WalkDirectoryFetchResult | null> => {
                    util.throwIfAborted(signal);
                    if (waveFailed) {
                        return null;
                    }
                    try {
                        return await fetchWalkDirectory(
                            ctx,
                            dirPath,
                            state.walkTracker,
                            state.customIgnoreMatchers,
                            state.configSyncOptions,
                            runController.signal
                        );
                    } catch (err: unknown) {
                        if (signal?.aborted === true) {
                            throw isSyncCancelledError(err)
                                ? err
                                : new SyncCancelledError();
                        }
                        if (waveFailed) {
                            return null;
                        }
                        waveFailed = true;
                        hasWaveError = true;
                        waveRootError = err;
                        runController.abort();
                        throw err;
                    }
                }
        );

    const rawResults: Array<WalkDirectoryFetchResult | null> =
        await util.runConcurrent(tasks, walkConcurrency, signal);
    util.throwIfAborted(signal);
    if (hasWaveError) {
        throw waveRootError;
    }
    const waveResults: WalkDirectoryFetchResult[] = [];
    for (const entry of rawResults) {
        if (entry !== null) {
            waveResults.push(entry);
        }
    }
    return waveResults;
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
        if (!normDescPath.startsWith(requiredPrefix)) {
            continue;
        }
        const isDescDir: boolean = Boolean(descendant.isDirectory);
        const admitted: AdmittedWalkCandidate | null = admitWalkCandidate(
            ctx,
            normDescPath,
            isDescDir,
            state
        );
        if (admitted === null) {
            continue;
        }
        if (isDescDir) {
            recordWalkDirectoryVisit(
                normDescPath,
                admitted.lowerPath,
                admitted.depth,
                state
            );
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
        const admitted: AdmittedWalkCandidate | null = admitWalkCandidate(
            ctx,
            item.path,
            item.isDirectory,
            state
        );
        if (admitted === null) {
            continue;
        }
        state.discovered.push(item);
        if (
            !item.isDirectory ||
            !recordWalkDirectoryVisit(
                item.path,
                admitted.lowerPath,
                admitted.depth,
                state
            )
        ) {
            continue;
        }
        if (
            state.activePruneFn !== undefined &&
            item.isWeakEtag !== true &&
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

function processWalkWaveResults(
    ctx: WebDavWalkContext,
    waveResults: ReadonlyArray<WalkDirectoryFetchResult>,
    nextQueue: string[],
    state: WalkLoopState
): void {
    for (const entry of waveResults) {
        mergeSkippedWalkWarnings(
            entry.warnings,
            entry.omitted,
            state.walkTracker,
            state.targetWarnings
        );
        processWalkDirectoryChildren(ctx, entry.items, nextQueue, state);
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

function recordWalkDirectoryVisit(
    itemPath: string,
    lowerPath: string,
    depth: number,
    state: WalkLoopState
): boolean {
    if (state.visitedLowerDirs.has(lowerPath)) {
        return false;
    }
    state.visitedLowerDirs.add(lowerPath);
    if (depth >= util.MAX_WALK_DEPTH) {
        recordDepthLimitWarning(itemPath, true, "at_max", state);
        return false;
    }
    return true;
}

function resolveMaxWalkItems(rawLimit?: number): number {
    if (rawLimit !== undefined && Number.isFinite(rawLimit) && rawLimit >= 1) {
        return Math.min(util.MAX_WALK_ITEMS, Math.floor(rawLimit));
    }
    return util.MAX_WALK_ITEMS;
}

async function runWalkLoop(
    ctx: WebDavWalkContext,
    options: RemoteWalkOptions | undefined,
    state: WalkLoopState,
    runController: AbortController,
    signal?: AbortSignal
): Promise<void> {
    const walkConcurrency: number = resolveWebDavConcurrency(ctx.maxConcurrency);
    const walkWaveSize: number = walkConcurrency * WALK_WAVE_MULTIPLIER;
    let currentQueue: string[] = [""];
    let isRootBatch: boolean = true;

    while (currentQueue.length > 0) {
        util.throwIfAborted(signal);
        const batch: string[] = currentQueue;
        currentQueue = [];

        if (isRootBatch && state.activePruneFn !== undefined) {
            const rootFetch: WalkDirectoryFetchResult =
                await fetchWalkDirectory(
                    ctx,
                    "",
                    state.walkTracker,
                    state.customIgnoreMatchers,
                    state.configSyncOptions,
                    runController.signal
                );
            util.throwIfAborted(signal);
            assertRootEntryIsDirectory(rootFetch);
            if (
                rootFetch.self === null ||
                rootFetch.self.isWeakEtag === true ||
                util.normalizeEtag(rootFetch.self.etag) === ""
            ) {
                state.activePruneFn = undefined;
                options?.onFullWalkFallback?.();
            }
            processWalkWaveResults(ctx, [rootFetch], currentQueue, state);
            isRootBatch = false;
            continue;
        }

        for (
            let offset: number = 0;
            offset < batch.length;
            offset += walkWaveSize
        ) {
            util.throwIfAborted(signal);
            const wave: string[] = batch.slice(offset, offset + walkWaveSize);
            const waveResults: WalkDirectoryFetchResult[] = await fetchWalkWave(
                ctx,
                wave,
                state,
                runController,
                walkConcurrency,
                signal
            );
            if (isRootBatch && offset === 0) {
                assertRootEntryIsDirectory(waveResults[0]);
            }
            processWalkWaveResults(ctx, waveResults, currentQueue, state);
        }
        isRootBatch = false;
    }
}

function tryRegisterWalkPath(
    itemPath: string,
    lowerPath: string,
    isDirectory: boolean,
    state: WalkLoopState
): boolean {
    const existingPath: string | undefined = state.seenLowerPaths.get(lowerPath);
    if (existingPath !== undefined) {
        if (existingPath !== itemPath) {
            if (state.walkTracker.emitted >= state.walkTracker.maxWarnings) {
                state.walkTracker.omitted += 1;
            } else {
                const safeItemPath: string = redactSensitiveText(
                    util.formatSkippedPathForLog(itemPath)
                );
                const safeExistingPath: string = redactSensitiveText(
                    util.formatSkippedPathForLog(existingPath)
                );
                recordSkippedWalkWarning(
                    isDirectory,
                    `Skipping case-colliding remote path: ${safeItemPath} (collides with ${safeExistingPath})`,
                    state.walkTracker,
                    state.targetWarnings
                );
            }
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
    const runController: AbortController = new AbortController();
    const handleParentAbort = (): void => {
        runController.abort();
    };
    if (signal !== undefined) {
        if (signal.aborted) {
            throw new SyncCancelledError();
        }
        signal.addEventListener("abort", handleParentAbort, { once: true });
    }

    try {
        await runWalkLoop(ctx, options, state, runController, signal);
    } finally {
        if (signal !== undefined) {
            signal.removeEventListener("abort", handleParentAbort);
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
