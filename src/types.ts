export interface ActiveConflictItem {
    conflictPath: string;
    mtime: number;
    originalPath: string;
    size: number;
    timestampUtc: string;
}

export interface AutoSyncEligibility {
    allowed: boolean;
    reason: string;
}

export type AutoSyncEligibilitySettings = Pick<
    VaultDavSettings,
    "pauseAutoSyncOnLowBattery" | "syncOnlyOnWifi"
>;

export interface BatteryManagerLike {
    readonly charging: boolean;
    readonly level: number;
}

export type ChunkedUploadProtocol = "none" | "oc_chunking_v1";

export interface CompiledIgnoreRule {
    readonly anchored: boolean;
    readonly hasWildcard?: ReadonlyArray<boolean>;
    readonly segments: ReadonlyArray<string>;
}

export type ConfigSyncOptions = Pick<
    VaultDavSettings,
    | "syncConfigAppearance"
    | "syncConfigCoreSettings"
    | "syncConfigPluginList"
>;

export interface ConflictModalContext {
    keepBothLabel?: string;
    keepLocalLabel?: string;
    keepRemoteLabel?: string;
    localContent?: ArrayBuffer;
    localLabel?: string;
    localMtime: number;
    localSize: number;
    path: string;
    remoteContent?: ArrayBuffer;
    remoteLabel?: string;
    remoteMtime: number;
    remoteSize: number;
    title?: string;
}

export interface ConflictOutcome {
    bytesDownloaded: number;
    bytesUploaded: number;
    conflictCopyPath?: string;
    resolution: ConflictResolutionMode;
    size: number;
}

export type ConflictResolutionChoice =
    | "keep_both"
    | "keep_local"
    | "keep_remote"
    | "merge";

export interface ConflictResolutionDecision {
    choice: ConflictResolutionChoice;
    mergedContent?: ArrayBuffer;
}

export type ConflictResolutionHandler = (
    context: ConflictModalContext,
    signal?: AbortSignal
) => Promise<ConflictResolutionDecision>;

export type ConflictResolutionMode =
    | "identical"
    | "interactive_local"
    | "interactive_merged"
    | "interactive_remote"
    | "keep_both"
    | "newest_wins_local"
    | "newest_wins_remote";

export type ConflictStrategy = "interactive" | "keep_both" | "newest_wins";

export interface ConnectionCheckResult {
    baseDirExists: boolean;
    ok: boolean;
    reason?: string;
}

export interface DownloadedFile {
    content: ArrayBuffer;
    etag: string;
    isWeakEtag?: boolean;
    mtime: number;
}

export interface ExtractedTargetRemoteProps {
    remoteFileId?: string;
}

export interface LocalItem {
    ctime: number;
    fsPath?: string;
    isDirectory: boolean;
    mtime: number;
    path: string;
    size: number;
}

export type MassDeletionConfirmHandler = (
    summary: MassDeletionSummary,
    signal?: AbortSignal
) => Promise<boolean>;

export interface MassDeletionSummary {
    affectedPaths: ReadonlyArray<string>;
    deleteLocalCount: number;
    deleteRemoteCount: number;
    deletionPercentage: number;
    totalDeletions: number;
    totalTrackedFiles: number;
}

export interface MultiStatusParseOptions {
    configDir?: string;
    configSyncOptions?: ConfigSyncOptions;
    customIgnoreMatchers?: ReadonlyArray<CompiledIgnoreRule>;
    emitSummary?: boolean;
    expectedOrigin?: string;
    extractTargetProps?: TargetRemotePropsExtractor;
    tracker?: SkippedPathWarningTracker;
    warnings?: SyncLogEvent[];
}

export interface MultiStatusResult {
    items: RemoteItem[];
    self: RemoteItem | null;
}

export interface NavigatorEnvironmentLike {
    readonly connection?: NetworkInformationLike;
    getBattery?: () => Promise<BatteryManagerLike>;
    readonly onLine?: boolean;
}

export interface NetworkInformationLike {
    readonly saveData?: boolean;
    readonly type?: string;
}

export interface NextcloudLoginFlowCredentials {
    appPassword: string;
    loginName: string;
    server: string;
}

export interface NextcloudLoginFlowInit {
    loginUrl: string;
    pollEndpoint: string;
    pollToken: string;
}

export interface ProgressReporter {
    reportProgress: (message: string) => void;
}

export interface QueuedVaultEvent {
    hasLocalModification?: boolean;
    isDirectory: boolean;
    oldPath?: string;
    path: string;
    timestamp: number;
    type: WatcherEventType;
}

export interface RemoteItem {
    etag: string;
    href: string;
    isDirectory: boolean;
    isWeakEtag?: boolean;
    mtime: number;
    path: string;
    remoteFileId?: string;
    size: number;
}

export interface RemoteQuotaInfo {
    availableBytes: number | null;
    usedBytes: number | null;
}

export interface RemoteWalkOptions {
    canPruneDirectory?: (dir: RemoteItem) => RemoteItem[] | null;
    configSyncOptions?: ConfigSyncOptions;
    customIgnoreMatchers?: ReadonlyArray<CompiledIgnoreRule>;
    maxItems?: number;
    onFullWalkFallback?: () => void;
    signal?: AbortSignal;
    warnings?: SyncLogEvent[];
}

export interface SkippedPathWarningTracker {
    emitted: number;
    maxWarnings: number;
    omitted: number;
}

export interface SyncAction {
    conflictCopyPath?: string;
    depth: number;
    isDirectory: boolean;
    oldPath?: string;
    path: string;
    type: SyncActionType;
}

export type SyncActionType =
    | "conflict"
    | "create_local_dir"
    | "create_remote_dir"
    | "delete_local"
    | "delete_remote"
    | "download"
    | "noop"
    | "prune_state"
    | "rename_local"
    | "upload";

export type SyncDirection = "bidirectional" | "download_only" | "upload_only";

export type SyncEventKind =
    | "conflict"
    | "create_local_dir"
    | "create_remote_dir"
    | "delete_local"
    | "delete_remote"
    | "download"
    | "error"
    | "rename_local"
    | "upload"
    | "warning";

export interface SyncHistoryData {
    runs: SyncRunRecord[];
    version: number;
}

export interface SyncLogEvent {
    conflictCopyPath?: string;
    isDirectory?: boolean;
    kind: SyncEventKind;
    message?: string;
    oldPath?: string;
    path?: string;
    resolution?: ConflictResolutionMode;
    size?: number;
}

export interface SyncPlan {
    actions: SyncAction[];
    timestamp: number;
    warnings: SyncLogEvent[];
}

export type SyncPreviewActionType = Exclude<
    SyncActionType,
    "noop" | "prune_state"
>;

export interface SyncPreviewItem {
    isDirectory: boolean;
    oldPath?: string;
    path: string;
    size: number;
    type: SyncPreviewActionType;
}

export interface SyncPreviewSummary {
    conflicts: SyncPreviewItem[];
    deleteLocal: SyncPreviewItem[];
    deleteRemote: SyncPreviewItem[];
    downloads: SyncPreviewItem[];
    estimatedDownloadBytes: number;
    estimatedUploadBytes: number;
    foldersToCreate: SyncPreviewItem[];
    massDeletionRisk: MassDeletionSummary | null;
    remoteBaseDirExists: boolean;
    renames: SyncPreviewItem[];
    syncDirection: SyncDirection;
    uploads: SyncPreviewItem[];
    warnings: SyncLogEvent[];
}

export interface SyncResult {
    aborted?: boolean;
    cancelled?: boolean;
    conflictsResolved: number;
    deletedLocal: number;
    deletedRemote: number;
    downloaded: number;
    errors: string[];
    events: SyncLogEvent[];
    renamedLocal?: number;
    summary: SyncRunSummary;
    timestamp: number;
    uploaded: number;
}

export interface SyncRunOptions {
    forceFullWalk?: boolean;
}

export interface SyncRunRecord {
    collapsedCount: number;
    detailsPruned: boolean;
    durationMs: number;
    events: SyncLogEvent[];
    finishedAt: number;
    firstCollapsedAt?: number;
    id: string;
    omittedEvents: number;
    startedAt: number;
    status: SyncRunStatus;
    summary: SyncRunSummary;
    trigger: SyncRunTrigger;
}

export type SyncRunStatus = "cancelled" | "failed" | "partial" | "success";

export interface SyncRunSummary {
    bytesDownloaded: number;
    bytesUploaded: number;
    conflictsIdentical: number;
    conflictsInteractive: number;
    conflictsKeepBoth: number;
    conflictsNewestWins: number;
    conflictsResolved: number;
    deletedLocal: number;
    deletedLocalDirs: number;
    deletedRemote: number;
    deletedRemoteDirs: number;
    dirsCreatedLocal: number;
    dirsCreatedRemote: number;
    downloaded: number;
    errors: number;
    renamedLocal: number;
    uploaded: number;
    warnings: number;
}

export type SyncRunTrigger = "auto" | "manual";

export interface SyncStateData {
    ignoreRulesSignature?: string;
    maxFileSizeMB?: number;
    records: Record<string, SyncStateRecord>;
    remoteTarget?: string;
    remoteTargetId?: WebDavTargetId;
    syncsSinceFullWalk?: number;
    version: number;
}

export interface SyncStateRecord {
    etag: string;
    isDirectory: boolean;
    lastSyncTime: number;
    localMtime: number;
    path: string;
    remoteFileId?: string;
    remoteMtime: number;
    size: number;
}

export type TargetRemotePropsExtractor = (
    propElements: ReadonlyArray<Element>
) => ExtractedTargetRemoteProps | undefined;

export interface VaultDavSettings {
    appPasswordSecret: string;
    chunkingThresholdMB: number;
    chunkSizeMB: number;
    conflictStrategy: ConflictStrategy;
    debugLogging: boolean;
    enableRealtimeSync: boolean;
    ignorePatterns: string;
    massDeleteFileThreshold: number;
    massDeletePercentThreshold: number;
    maxConcurrency: number;
    maxFileSizeMB: number;
    pauseAutoSyncOnLowBattery: boolean;
    realtimeDebounceSeconds: number;
    remoteBaseDir: string;
    requestTimeoutSeconds: number;
    resumeSyncCooldownSeconds: number;
    serverTarget: WebDavTargetId;
    startupSyncDelaySeconds: number;
    syncConfigAppearance: boolean;
    syncConfigCoreSettings: boolean;
    syncConfigPluginList: boolean;
    syncDirection: SyncDirection;
    syncInterval: number;
    syncLogRetentionDays: number;
    syncOnlyOnWifi: boolean;
    syncOnReconnect: boolean;
    syncOnResume: boolean;
    syncOnStartup: boolean;
    url: string;
    username: string;
}

export type WatcherEventType = "create" | "delete" | "modify" | "rename";

export interface WebDavClientConfig {
    appPassword: string;
    chunkingThresholdMB: number;
    chunkSizeMB: number;
    maxConcurrency?: number;
    remoteBaseDir: string;
    requestTimeoutSeconds?: number;
    target?: WebDavTargetId;
    url: string;
    username: string;
}

export type WebDavMethod =
    | "DELETE"
    | "GET"
    | "MKCOL"
    | "MOVE"
    | "OPTIONS"
    | "PROPFIND"
    | "PUT";

export interface WebDavRequestOptions {
    body?: ArrayBuffer | string;
    contentType?: string;
    depth?: "0" | "1";
    headers?: Record<string, string>;
    maxRetries?: number;
    method: WebDavMethod;
    path: string;
    retryOnNetworkError?: boolean;
    retryOnTimeout?: boolean;
    signal?: AbortSignal;
    timeoutMs?: number;
}

export interface WebDavTargetCapabilities {
    readonly chunkedUpload: ChunkedUploadProtocol;
    readonly etagFallbackHeaders: ReadonlyArray<string>;
    readonly fallbackOnMoveNotAllowed: boolean;
    readonly fallbackProbeBaseDirOnRootForbidden: boolean;
    readonly requiresUsernameInUrl: boolean;
    readonly supportsLoginFlowV2: boolean;
    readonly supportsMtimeHeader: boolean;
    readonly supportsQuota: boolean;
    readonly supportsRangeDownload: boolean;
    readonly supportsRecursiveCollectionEtag: boolean;
    readonly supportsRemoteFileId: boolean;
    readonly supportsWebUiUrl: boolean;
}

export type WebDavTargetId = "nextcloud" | "webdav";

export class SyncCancelledError extends Error {
    public constructor(message: string = "Synchronization cancelled.") {
        super(message);
        this.name = "SyncCancelledError";
        Object.setPrototypeOf(this, new.target.prototype);
    }
}

export class WebDavTimeoutError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = "WebDavTimeoutError";
        Object.setPrototypeOf(this, new.target.prototype);
    }
}

export function isSyncCancelledError(err: unknown): err is SyncCancelledError {
    return (
        err instanceof SyncCancelledError ||
        (err instanceof Error && err.name === "SyncCancelledError")
    );
}

export function isWebDavTimeoutError(err: unknown): err is WebDavTimeoutError {
    return (
        err instanceof WebDavTimeoutError ||
        (err instanceof Error && err.name === "WebDavTimeoutError")
    );
}
