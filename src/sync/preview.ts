import { log } from "../log";
import { sanitizeSyncDirection } from "../settings_schema";
import {
    type CompiledIgnoreRule,
    type ConfigSyncOptions,
    type ConnectionCheckResult,
    isSyncCancelledError,
    type LocalItem,
    type MassDeletionSummary,
    type RemoteItem,
    type RemoteQuotaInfo,
    type RemoteWalkOptions,
    SyncCancelledError,
    type SyncDirection,
    type SyncLogEvent,
    type SyncPlan,
    type SyncPreviewItem,
    type SyncPreviewSummary,
    type SyncStateData,
    type SyncStateRecord,
    type VaultDavSettings,
    type WebDavTargetId
} from "../types";
import { util } from "../utilities";
import type { WebDavClient } from "../webdav/client";
import {
    resolveClientCapabilities,
    resolveClientTargetId,
    sanitizeWebDavTargetId
} from "../webdav/targets/registry";
import {
    countTrackedFilesInStore,
    FULL_WALK_CADENCE,
    isSignalAborted,
    normalizeRemoteTargetKey,
    resolveMaxFileSizeBytes,
    resolveMaxFileSizeMB
} from "./engine_helpers";
import { createDirectoryPruner } from "./etag_pruner";
import { buildSyncPlan, evaluateMassDeletionRisk } from "./planner";
import type { SyncStateStore } from "./state";
import { addSafeNonNegativeInt } from "./storage";

export interface ParallelWalkOptions {
    readonly client: WebDavClient;
    readonly configDir: string;
    readonly configSyncOptions: Readonly<ConfigSyncOptions>;
    readonly customMatchers: ReadonlyArray<CompiledIgnoreRule>;
    readonly shouldAttemptPruning: boolean;
    readonly signal?: AbortSignal;
    readonly stateRecords: Readonly<Record<string, SyncStateRecord>>;
    readonly walkLocal: (
        warnings?: SyncLogEvent[],
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
        maxItems?: number
    ) => Promise<LocalItem[]>;
}

export interface ParallelWalkResult {
    readonly fellBackToFullWalk: boolean;
    readonly localItems: LocalItem[];
    readonly localWalkWarnings: SyncLogEvent[];
    readonly remoteItems: RemoteItem[];
    readonly remoteWalkWarnings: SyncLogEvent[];
}

export interface QuotaWarningCheckResult {
    readonly cancelled: boolean;
    readonly warning: SyncLogEvent | null;
}

export interface SyncPreviewRuntime {
    readonly client: WebDavClient;
    readonly configDir: string;
    readonly configDirLower: string;
    readonly configSyncOptions: Readonly<ConfigSyncOptions>;
    readonly loadCustomIgnoreMatchers: (
        warnings?: SyncLogEvent[],
        signal?: AbortSignal
    ) => Promise<ReadonlyArray<CompiledIgnoreRule>>;
    readonly settings: VaultDavSettings;
    readonly stateStore: SyncStateStore;
    readonly walkLocal: (
        warnings?: SyncLogEvent[],
        signal?: AbortSignal,
        customMatchers?: ReadonlyArray<CompiledIgnoreRule>,
        maxItems?: number
    ) => Promise<LocalItem[]>;
}

export interface WalkPruningEligibility {
    readonly currentIgnoreSig: string;
    readonly currentMaxFileSizeMB: number;
    readonly currentTarget: string;
    readonly currentTargetId: WebDavTargetId;
    readonly hasTargetDrift: boolean;
    readonly previousTarget: string;
    readonly previousTargetId: WebDavTargetId;
    readonly shouldAttemptPruning: boolean;
}

interface PreviewItemIndex<T extends { path: string }> {
    readonly byExact: ReadonlyMap<string, T>;
    readonly byLower: ReadonlyMap<string, T>;
}

const PREVIEW_TARGET_DRIFT_WARNING_MESSAGE: string =
    "Remote WebDAV target changed; previewing against an empty sync index to prevent unintended deletions.";

export function buildSyncPreviewSummary(
    plan: SyncPlan,
    localItems: ReadonlyArray<LocalItem>,
    remoteItems: ReadonlyArray<RemoteItem>,
    walkWarnings: ReadonlyArray<SyncLogEvent> = [],
    remoteBaseDirExists: boolean = true,
    syncDirection: SyncDirection = "bidirectional",
    massDeletionRisk: MassDeletionSummary | null = null
): SyncPreviewSummary {
    const localIndex: PreviewItemIndex<LocalItem> =
        buildPreviewItemIndex(localItems);
    const remoteIndex: PreviewItemIndex<RemoteItem> =
        buildPreviewItemIndex(remoteItems);

    const conflicts: SyncPreviewItem[] = [];
    const deleteLocal: SyncPreviewItem[] = [];
    const deleteRemote: SyncPreviewItem[] = [];
    const downloads: SyncPreviewItem[] = [];
    const foldersToCreate: SyncPreviewItem[] = [];
    const renames: SyncPreviewItem[] = [];
    const uploads: SyncPreviewItem[] = [];
    let estimatedDownloadBytes: number = 0;
    let estimatedUploadBytes: number = 0;

    for (const action of plan.actions) {
        switch (action.type) {
            case "noop":
            case "prune_state":
                break;
            case "upload": {
                const size: number = sanitizePreviewByteSize(
                    lookupIndexedItem(localIndex, action.path)?.size
                );
                uploads.push({
                    isDirectory: false,
                    path: action.path,
                    size,
                    type: "upload"
                });
                estimatedUploadBytes = addSafeNonNegativeInt(
                    estimatedUploadBytes,
                    size
                );
                break;
            }
            case "download": {
                const size: number = sanitizePreviewByteSize(
                    lookupIndexedItem(remoteIndex, action.path)?.size
                );
                downloads.push({
                    isDirectory: false,
                    path: action.path,
                    size,
                    type: "download"
                });
                estimatedDownloadBytes = addSafeNonNegativeInt(
                    estimatedDownloadBytes,
                    size
                );
                break;
            }
            case "rename_local": {
                renames.push({
                    isDirectory: false,
                    ...(action.oldPath !== undefined
                        ? { oldPath: action.oldPath }
                        : {}),
                    path: action.path,
                    size: resolveRenamePreviewSize(
                        action.path,
                        action.oldPath,
                        localIndex,
                        remoteIndex
                    ),
                    type: "rename_local"
                });
                break;
            }
            case "conflict": {
                const localSize: number = sanitizePreviewByteSize(
                    lookupIndexedItem(localIndex, action.path)?.size
                );
                const remoteSize: number = sanitizePreviewByteSize(
                    lookupIndexedItem(remoteIndex, action.path)?.size
                );
                conflicts.push({
                    isDirectory: false,
                    path: action.path,
                    size: Math.max(localSize, remoteSize),
                    type: "conflict"
                });
                break;
            }
            case "delete_local": {
                const size: number = action.isDirectory
                    ? 0
                    : sanitizePreviewByteSize(
                          lookupIndexedItem(localIndex, action.path)?.size
                      );
                deleteLocal.push({
                    isDirectory: action.isDirectory,
                    path: action.path,
                    size,
                    type: "delete_local"
                });
                break;
            }
            case "delete_remote": {
                const size: number = action.isDirectory
                    ? 0
                    : sanitizePreviewByteSize(
                          lookupIndexedItem(remoteIndex, action.path)?.size
                      );
                deleteRemote.push({
                    isDirectory: action.isDirectory,
                    path: action.path,
                    size,
                    type: "delete_remote"
                });
                break;
            }
            case "create_local_dir":
            case "create_remote_dir": {
                foldersToCreate.push({
                    isDirectory: true,
                    path: action.path,
                    size: 0,
                    type: action.type
                });
                break;
            }
            default: {
                const exhaustive: never = action.type;
                throw new Error(
                    `Unhandled sync action type: ${String(exhaustive)}`
                );
            }
        }
    }

    conflicts.sort(comparePreviewItems);
    deleteLocal.sort(comparePreviewItems);
    deleteRemote.sort(comparePreviewItems);
    downloads.sort(comparePreviewItems);
    foldersToCreate.sort(comparePreviewItems);
    renames.sort(comparePreviewItems);
    uploads.sort(comparePreviewItems);

    const warnings: SyncLogEvent[] = [];
    for (const warning of walkWarnings) {
        warnings.push({ ...warning });
    }
    if (Array.isArray(plan.warnings)) {
        for (const warning of plan.warnings) {
            warnings.push({ ...warning });
        }
    }

    return {
        conflicts,
        deleteLocal,
        deleteRemote,
        downloads,
        estimatedDownloadBytes,
        estimatedUploadBytes,
        foldersToCreate,
        massDeletionRisk,
        remoteBaseDirExists,
        renames,
        syncDirection: sanitizeSyncDirection(syncDirection),
        uploads,
        warnings
    };
}

export async function checkUploadQuotaWarning(
    client: WebDavClient,
    plannedUploadBytes: number,
    debugLabel: string,
    signal?: AbortSignal
): Promise<QuotaWarningCheckResult> {
    if (
        plannedUploadBytes <= 0 ||
        !resolveClientCapabilities(client).supportsQuota ||
        typeof client.getQuota !== "function"
    ) {
        return { cancelled: false, warning: null };
    }
    if (isSignalAborted(signal)) {
        return { cancelled: true, warning: null };
    }
    let quota: RemoteQuotaInfo | null = null;
    try {
        quota = await client.getQuota(signal);
    } catch (err: unknown) {
        if (isSyncCancelledError(err) || isSignalAborted(signal)) {
            return { cancelled: true, warning: null };
        }
        log.debug(`${debugLabel} quota check failed:`, err);
        return { cancelled: false, warning: null };
    }
    if (isSignalAborted(signal)) {
        return { cancelled: true, warning: null };
    }
    if (
        quota !== null &&
        quota.availableBytes !== null &&
        Number.isFinite(quota.availableBytes) &&
        quota.availableBytes >= 0 &&
        plannedUploadBytes > quota.availableBytes
    ) {
        const message: string = `Planned upload size exceeds reported Nextcloud available quota (${util.formatByteSize(plannedUploadBytes)} planned, ${util.formatByteSize(quota.availableBytes)} available).`;
        log.warn(message);
        return {
            cancelled: false,
            warning: { kind: "warning", message }
        };
    }
    return { cancelled: false, warning: null };
}

export function evaluateWalkPruningEligibility(
    client: WebDavClient,
    stateData: SyncStateData,
    customMatchers: ReadonlyArray<CompiledIgnoreRule>,
    configSyncOptions: Readonly<ConfigSyncOptions>,
    maxFileSizeMB: number,
    forceFullWalk: boolean
): WalkPruningEligibility {
    const currentTarget: string =
        typeof client.getRemoteTarget === "function"
            ? client.getRemoteTarget()
            : "";
    const previousTarget: string =
        typeof stateData.remoteTarget === "string"
            ? stateData.remoteTarget
            : "";
    const currentTargetId: WebDavTargetId = resolveClientTargetId(client);
    const previousTargetId: WebDavTargetId = sanitizeWebDavTargetId(
        stateData.remoteTargetId
    );
    const hasTargetDrift: boolean =
        currentTarget !== "" &&
        previousTarget !== "" &&
        (normalizeRemoteTargetKey(previousTarget) !==
            normalizeRemoteTargetKey(currentTarget) ||
            previousTargetId !== currentTargetId);
    const hasMatchingTarget: boolean =
        currentTarget !== "" && previousTarget !== "" && !hasTargetDrift;
    const currentIgnoreSig: string = util.computeIgnoreRulesSignature(
        customMatchers,
        configSyncOptions
    );
    const previousIgnoreSig: string =
        typeof stateData.ignoreRulesSignature === "string"
            ? stateData.ignoreRulesSignature
            : "";
    const hasMatchingIgnoreRules: boolean =
        previousIgnoreSig === currentIgnoreSig;
    const currentMaxFileSizeMB: number = resolveMaxFileSizeMB(maxFileSizeMB);
    const previousMaxFileSizeMB: number =
        typeof stateData.maxFileSizeMB === "number"
            ? stateData.maxFileSizeMB
            : 0;
    const hasMatchingMaxFileSize: boolean =
        previousMaxFileSizeMB === currentMaxFileSizeMB;
    const shouldAttemptPruning: boolean =
        !forceFullWalk &&
        resolveClientCapabilities(client).supportsRecursiveCollectionEtag &&
        hasMatchingTarget &&
        hasMatchingIgnoreRules &&
        hasMatchingMaxFileSize &&
        stateData.syncsSinceFullWalk !== undefined &&
        stateData.syncsSinceFullWalk < FULL_WALK_CADENCE - 1;

    return {
        currentIgnoreSig,
        currentMaxFileSizeMB,
        currentTarget,
        currentTargetId,
        hasTargetDrift,
        previousTarget,
        previousTargetId,
        shouldAttemptPruning
    };
}

export async function runParallelWalks(
    options: ParallelWalkOptions
): Promise<ParallelWalkResult> {
    const {
        client,
        configDir,
        configSyncOptions,
        customMatchers,
        shouldAttemptPruning,
        signal,
        stateRecords,
        walkLocal
    } = options;
    const walkController: AbortController = new AbortController();
    const onParentAbort = (): void => {
        walkController.abort();
    };
    if (signal !== undefined) {
        if (signal.aborted) {
            walkController.abort();
        } else {
            signal.addEventListener("abort", onParentAbort, { once: true });
        }
    }
    const walkSignal: AbortSignal = walkController.signal;
    const localWalkWarnings: SyncLogEvent[] = [];
    const remoteWalkWarnings: SyncLogEvent[] = [];
    let fellBackToFullWalk: boolean = false;
    const walkOptions: RemoteWalkOptions = {
        configSyncOptions,
        ...(customMatchers.length > 0
            ? { customIgnoreMatchers: customMatchers }
            : {}),
        ...(shouldAttemptPruning
            ? {
                  canPruneDirectory: createDirectoryPruner(
                      stateRecords,
                      configDir,
                      customMatchers,
                      configSyncOptions
                  ),
                  onFullWalkFallback: (): void => {
                      fellBackToFullWalk = true;
                  }
              }
            : {}),
        signal: walkSignal,
        warnings: remoteWalkWarnings
    };

    let remoteResult: PromiseSettledResult<RemoteItem[]> = {
        reason: undefined,
        status: "rejected"
    };
    let localResult: PromiseSettledResult<LocalItem[]> = {
        reason: undefined,
        status: "rejected"
    };
    try {
        const remoteWalkPromise: Promise<RemoteItem[]> = client
            .walkRemote(walkOptions)
            .catch((err: unknown): never => {
                walkController.abort();
                throw err;
            });
        const localWalkPromise: Promise<LocalItem[]> = walkLocal(
            localWalkWarnings,
            walkSignal,
            customMatchers
        ).catch((err: unknown): never => {
            walkController.abort();
            throw err;
        });
        [remoteResult, localResult] = await Promise.allSettled([
            remoteWalkPromise,
            localWalkPromise
        ]);
    } finally {
        signal?.removeEventListener("abort", onParentAbort);
    }

    if (signal?.aborted === true) {
        throw new SyncCancelledError();
    }
    if (
        remoteResult.status === "rejected" &&
        !isSyncCancelledError(remoteResult.reason)
    ) {
        throw remoteResult.reason;
    }
    if (
        localResult.status === "rejected" &&
        !isSyncCancelledError(localResult.reason)
    ) {
        throw localResult.reason;
    }
    if (
        remoteResult.status === "rejected" ||
        localResult.status === "rejected"
    ) {
        throw new SyncCancelledError();
    }

    return {
        fellBackToFullWalk,
        localItems: localResult.value,
        localWalkWarnings,
        remoteItems: remoteResult.value,
        remoteWalkWarnings
    };
}

export async function runSyncPreview(
    runtime: SyncPreviewRuntime,
    signal?: AbortSignal
): Promise<SyncPreviewSummary> {
    util.throwIfAborted(signal);
    const syncDirection: SyncDirection = sanitizeSyncDirection(
        runtime.settings.syncDirection
    );
    const walkWarnings: SyncLogEvent[] = [];
    const customMatchers: ReadonlyArray<CompiledIgnoreRule> =
        await runtime.loadCustomIgnoreMatchers(walkWarnings, signal);
    util.throwIfAborted(signal);

    const probeResult: ConnectionCheckResult =
        await runtime.client.probeConnection(signal);
    util.throwIfAborted(signal);
    if (!probeResult.ok) {
        const reason: string =
            typeof probeResult.reason === "string"
                ? probeResult.reason.trim()
                : "";
        throw new Error(reason || "Remote folder could not be verified.");
    }
    const remoteBaseDirExists: boolean = probeResult.baseDirExists === true;
    if (!remoteBaseDirExists && syncDirection === "download_only") {
        throw new Error(
            "Remote base directory does not exist (cannot preview download-only sync)."
        );
    }

    const stateData: SyncStateData = await runtime.stateStore.load();
    util.throwIfAborted(signal);

    const eligibility: WalkPruningEligibility = evaluateWalkPruningEligibility(
        runtime.client,
        stateData,
        customMatchers,
        runtime.configSyncOptions,
        runtime.settings.maxFileSizeMB,
        false
    );

    let effectiveRecords: Readonly<Record<string, SyncStateRecord>> =
        stateData.records;
    if (eligibility.hasTargetDrift) {
        effectiveRecords = {};
        walkWarnings.push({
            kind: "warning",
            message: PREVIEW_TARGET_DRIFT_WARNING_MESSAGE
        });
    }

    const discovered: ParallelWalkResult = await discoverPreviewItems(
        runtime,
        remoteBaseDirExists,
        eligibility.shouldAttemptPruning,
        stateData.records,
        customMatchers,
        signal
    );
    util.throwIfAborted(signal);
    walkWarnings.push(
        ...discovered.localWalkWarnings,
        ...discovered.remoteWalkWarnings
    );

    const maxFileSizeBytes: number = resolveMaxFileSizeBytes(
        runtime.settings.maxFileSizeMB
    );
    const plan: SyncPlan = buildSyncPlan(
        discovered.localItems,
        discovered.remoteItems,
        effectiveRecords,
        Date.now(),
        runtime.configDir,
        customMatchers,
        maxFileSizeBytes,
        syncDirection,
        runtime.configSyncOptions
    );
    const trackedFileCount: number = eligibility.hasTargetDrift
        ? 0
        : countTrackedFilesInStore(
              runtime.stateStore,
              runtime.configDirLower,
              customMatchers,
              maxFileSizeBytes,
              runtime.configSyncOptions
          );
    const massDeletionRisk: MassDeletionSummary | null =
        evaluateMassDeletionRisk(
            plan,
            trackedFileCount,
            runtime.settings,
            runtime.configDir,
            customMatchers,
            runtime.configSyncOptions
        );
    const summary: SyncPreviewSummary = buildSyncPreviewSummary(
        plan,
        discovered.localItems,
        discovered.remoteItems,
        walkWarnings,
        remoteBaseDirExists,
        syncDirection,
        massDeletionRisk
    );

    const quotaCheck: QuotaWarningCheckResult = await checkUploadQuotaWarning(
        runtime.client,
        summary.estimatedUploadBytes,
        "Preview",
        signal
    );
    if (quotaCheck.cancelled) {
        throw new SyncCancelledError();
    }
    if (quotaCheck.warning !== null) {
        summary.warnings.push(quotaCheck.warning);
    }

    return summary;
}

function buildPreviewItemIndex<T extends { path: string }>(
    items: ReadonlyArray<T>
): PreviewItemIndex<T> {
    const byExact: Map<string, T> = new Map<string, T>();
    const byLower: Map<string, T> = new Map<string, T>();
    for (const item of items) {
        const normalized: string = util.normalizeVaultPath(item.path);
        if (normalized === "") {
            continue;
        }
        byExact.set(normalized, item);
        const lower: string = normalized.toLowerCase();
        if (!byLower.has(lower)) {
            byLower.set(lower, item);
        }
    }
    return { byExact, byLower };
}

function comparePreviewItems(
    left: SyncPreviewItem,
    right: SyncPreviewItem
): number {
    if (left.path < right.path) {
        return -1;
    }
    if (left.path > right.path) {
        return 1;
    }
    if (left.type < right.type) {
        return -1;
    }
    if (left.type > right.type) {
        return 1;
    }
    const leftOld: string = left.oldPath ?? "";
    const rightOld: string = right.oldPath ?? "";
    if (leftOld < rightOld) {
        return -1;
    }
    if (leftOld > rightOld) {
        return 1;
    }
    return 0;
}

async function discoverPreviewItems(
    runtime: SyncPreviewRuntime,
    remoteBaseDirExists: boolean,
    shouldAttemptPruning: boolean,
    stateRecords: Readonly<Record<string, SyncStateRecord>>,
    customMatchers: ReadonlyArray<CompiledIgnoreRule>,
    signal?: AbortSignal
): Promise<ParallelWalkResult> {
    if (!remoteBaseDirExists) {
        const localWalkWarnings: SyncLogEvent[] = [];
        const localItems: LocalItem[] = await runtime.walkLocal(
            localWalkWarnings,
            signal,
            customMatchers
        );
        util.throwIfAborted(signal);
        return {
            fellBackToFullWalk: false,
            localItems,
            localWalkWarnings,
            remoteItems: [],
            remoteWalkWarnings: []
        };
    }

    return await runParallelWalks({
        client: runtime.client,
        configDir: runtime.configDir,
        configSyncOptions: runtime.configSyncOptions,
        customMatchers,
        shouldAttemptPruning,
        signal,
        stateRecords,
        walkLocal: runtime.walkLocal
    });
}

function lookupIndexedItem<T extends { path: string }>(
    index: PreviewItemIndex<T>,
    rawPath: string
): T | undefined {
    const normalized: string = util.normalizeVaultPath(rawPath);
    if (normalized === "") {
        return undefined;
    }
    return (
        index.byExact.get(normalized) ??
        index.byLower.get(normalized.toLowerCase())
    );
}

function resolveRenamePreviewSize(
    targetPath: string,
    oldPath: string | undefined,
    localIndex: PreviewItemIndex<LocalItem>,
    remoteIndex: PreviewItemIndex<RemoteItem>
): number {
    const rawSize: number | undefined =
        oldPath !== undefined
            ? (lookupIndexedItem(localIndex, oldPath)?.size ??
              lookupIndexedItem(remoteIndex, targetPath)?.size)
            : lookupIndexedItem(remoteIndex, targetPath)?.size;
    return sanitizePreviewByteSize(rawSize);
}

function sanitizePreviewByteSize(value: number | undefined): number {
    return value !== undefined && Number.isFinite(value) && value > 0
        ? Math.floor(value)
        : 0;
}
