import type { RequestUrlResponse } from "obsidian";
import type {
    ConfigSyncOptions,
    ConnectionCheckResult,
    DownloadedFile,
    MultiStatusParseOptions,
    MultiStatusResult,
    RemoteItem,
    RemoteQuotaInfo,
    RemoteWalkOptions,
    WebDavClientConfig,
    WebDavRequestOptions,
    WebDavTargetCapabilities,
    WebDavTargetId
} from "../types";
import { util } from "../utilities";
import {
    ensureRemoteBaseDir as runEnsureRemoteBaseDir,
    getQuota as runGetQuota,
    listDirectories as runListDirectories,
    listDirectoryWithSelf as runListDirectoryWithSelf,
    probeConnection as runProbeConnection,
    QUOTA_PROBE_TIMEOUT_MS,
    statRemoteDetailed as runStatRemoteDetailed,
    type WebDavDiscoveryContext
} from "./discovery";
import {
    computeRetryDelayMs,
    DEFAULT_RETRY_BASE_MS,
    extractHeaderEtag,
    formatStatusError,
    type HttpRetryContext,
    parseRetryAfterMs,
    requestWithRetry as executeRequestWithRetry,
    resolveRequestTimeoutMs,
    resolveTransferTimeoutMs,
    resolveWebDavConcurrency
} from "./http";
import {
    createDirectory as runCreateDirectory,
    deleteItem as runDeleteItem,
    moveItem as runMoveItem,
    type WebDavMutationContext
} from "./mutations";
import { getWebDavTarget } from "./targets/registry";
import type { ResolvedWebDavEndpoint, WebDavTarget } from "./targets/types";
import {
    downloadFileChunked as runDownloadFileChunked,
    downloadFileWithMetadata as runDownloadFileWithMetadata,
    MAX_CHUNKED_FILE_SIZE_BYTES,
    uploadFile as runUploadFile,
    type WebDavTransferContext
} from "./transfers";
import { walkRemote as runWalkRemote, type WebDavWalkContext } from "./walk";
import type { ParsedSingleStatResult } from "./xml_parser";

export { MAX_CHUNKED_FILE_SIZE_BYTES };

interface SanitizedClientSettings {
    chunkingThresholdMB: number;
    chunkSizeMB: number;
    maxConcurrency: number;
    remoteBaseDir: string;
    requestTimeoutMs: number;
    transferTimeoutMs: number;
    username: string;
}

const XML_CONTENT_TYPE: string = "application/xml; charset=utf-8";

export class WebDavClient {
    private readonly authHeader: string;
    private readonly configDir: string;
    private readonly configDirLower: string;
    private readonly configSyncOptions: Readonly<ConfigSyncOptions>;
    private readonly discoveryContext: WebDavDiscoveryContext;
    private readonly endpoint: ResolvedWebDavEndpoint;
    private readonly httpContext: HttpRetryContext;
    private readonly mutationContext: WebDavMutationContext;
    private readonly retryBaseMs: number;
    private readonly settings: Readonly<SanitizedClientSettings>;
    private readonly target: WebDavTarget;
    private readonly transferContext: WebDavTransferContext;
    private readonly walkContext: WebDavWalkContext;

    public constructor(
        config: WebDavClientConfig,
        retryBaseMs: number = DEFAULT_RETRY_BASE_MS,
        configDir: string = "",
        configSyncOptions?: ConfigSyncOptions
    ) {
        this.target = getWebDavTarget(config.target);
        if (
            typeof config.appPassword !== "string" ||
            util.hasControlChars(config.appPassword) ||
            config.appPassword.trim() === ""
        ) {
            throw new Error(this.target.emptyPasswordError);
        }
        const safeAppPassword: string = config.appPassword.trim();
        const safeUsername: string =
            typeof config.username === "string"
                ? config.username.normalize("NFC").trim()
                : "";
        const requestTimeoutMs: number = resolveRequestTimeoutMs(
            config.requestTimeoutSeconds
        );
        const transferTimeoutMs: number = resolveTransferTimeoutMs(
            config.requestTimeoutSeconds
        );
        const maxConcurrency: number = resolveWebDavConcurrency(
            config.maxConcurrency
        );
        const frozenSettings: Readonly<SanitizedClientSettings> = Object.freeze(
            {
                chunkSizeMB: config.chunkSizeMB,
                chunkingThresholdMB: config.chunkingThresholdMB,
                maxConcurrency,
                remoteBaseDir: config.remoteBaseDir,
                requestTimeoutMs,
                transferTimeoutMs,
                username: safeUsername
            }
        );
        this.settings = frozenSettings;
        if (configDir !== "") {
            const normalizedConfigDir: string =
                util.normalizeVaultPath(configDir);
            if (normalizedConfigDir === "") {
                throw new Error(`Invalid Obsidian configDir: ${configDir}`);
            }
            this.configDir = normalizedConfigDir;
            this.configDirLower = normalizedConfigDir.toLowerCase();
        } else {
            this.configDir = "";
            this.configDirLower = "";
        }
        this.configSyncOptions =
            util.sanitizeConfigSyncOptions(configSyncOptions);
        this.retryBaseMs =
            Number.isFinite(retryBaseMs) && retryBaseMs >= 0
                ? retryBaseMs
                : DEFAULT_RETRY_BASE_MS;
        this.endpoint = this.target.resolveEndpoint({
            remoteBaseDir: util.normalizeVaultPath(frozenSettings.remoteBaseDir),
            url: config.url,
            username: frozenSettings.username
        });
        if (util.normalizeUsername(frozenSettings.username) === null) {
            throw new Error(
                `${this.target.displayName} username must not be empty or invalid`
            );
        }
        this.authHeader = util.encodeBasicAuth(
            frozenSettings.username,
            safeAppPassword
        );
        const buildResourceUrl = (path: string, isDirectory: boolean): string =>
            this.buildResourceUrl(path, isDirectory);
        const requestWithRetry = (
            options: WebDavRequestOptions,
            isDirectory: boolean,
            urlOverride?: string
        ): Promise<RequestUrlResponse> =>
            this.requestWithRetry(options, isDirectory, urlOverride);
        const resolveScopedPath = (
            path: string,
            allowRoot: boolean,
            method: string,
            configSyncOptionsOverride?: ConfigSyncOptions
        ): string =>
            this.resolveScopedPath(
                path,
                allowRoot,
                method,
                configSyncOptionsOverride
            );
        const sendPropfind = (
            path: string,
            depth: "0" | "1",
            isDirectory: boolean,
            signal?: AbortSignal,
            urlOverride?: string
        ): Promise<RequestUrlResponse> =>
            this.sendPropfind(path, depth, isDirectory, signal, urlOverride);
        const { capabilities } = this.target;
        this.httpContext = {
            authHeader: this.authHeader,
            buildResourceUrl,
            defaultTimeoutMs: this.settings.requestTimeoutMs,
            expectedOrigin: this.endpoint.expectedOrigin,
            retryBaseMs: this.retryBaseMs
        };
        this.discoveryContext = {
            assertValidRemoteBaseDir: () => this.assertValidRemoteBaseDir(),
            buildResourceUrl,
            configDirLower: this.configDirLower,
            configSyncOptions: this.configSyncOptions,
            endpoint: this.endpoint,
            ...(this.target.extractRemoteProps !== undefined
                ? { extractRemoteProps: this.target.extractRemoteProps }
                : {}),
            fallbackProbeBaseDirOnRootForbidden:
                capabilities.fallbackProbeBaseDirOnRootForbidden,
            quotaProbeTimeoutMs: Math.min(
                QUOTA_PROBE_TIMEOUT_MS,
                this.settings.requestTimeoutMs
            ),
            requestWithRetry,
            resolveScopedPath,
            rootVerificationErrorReason:
                this.target.rootVerificationErrorReason,
            sendPropfind,
            supportsQuota: capabilities.supportsQuota
        };
        this.mutationContext = {
            baseScope: this.endpoint.baseScope,
            buildResourceUrl,
            configDirLower: this.configDirLower,
            configSyncOptions: this.configSyncOptions,
            expectedOrigin: this.endpoint.expectedOrigin,
            fallbackOnMoveNotAllowed: capabilities.fallbackOnMoveNotAllowed,
            requestWithRetry,
            resolveScopedPath,
            sendPropfind,
            statRemote: (path, isDirectory, signal) =>
                this.statRemote(path, isDirectory, signal),
            statRemoteDetailed: (path, isDirectory, signal) =>
                this.statRemoteDetailed(path, isDirectory, signal)
        };
        this.transferContext = {
            buildResourceUrl,
            buildSingleUploadHeaders: this.target.buildSingleUploadHeaders,
            chunkSizeMB: this.settings.chunkSizeMB,
            chunkingThresholdMB: this.settings.chunkingThresholdMB,
            enforceChunkingThresholdOnSinglePut:
                capabilities.chunkedUpload !== "none",
            etagFallbackHeaders: capabilities.etagFallbackHeaders,
            maxConcurrency: this.settings.maxConcurrency,
            requestWithRetry,
            resolveScopedPath,
            statRemote: (path, isDirectory, signal) =>
                this.statRemote(path, isDirectory, signal),
            supportsMtimeHeader: capabilities.supportsMtimeHeader,
            transferTimeoutMs: this.settings.transferTimeoutMs,
            ...(this.endpoint.uploadsRootUrl !== undefined
                ? { uploadsRootUrl: this.endpoint.uploadsRootUrl }
                : {})
        };
        this.walkContext = {
            buildResourceUrl,
            configDir: this.configDir,
            configDirLower: this.configDirLower,
            configSyncOptions: this.configSyncOptions,
            expectedOrigin: this.endpoint.expectedOrigin,
            listDirectoryWithSelf: (dirPath, signal, parseOptions) =>
                this.listDirectoryWithSelf(dirPath, signal, parseOptions),
            maxConcurrency: this.settings.maxConcurrency
        };
    }

    private assertValidRemoteBaseDir(): string {
        const normalizedBase: string = util.normalizeVaultPath(
            this.settings.remoteBaseDir
        );
        if (normalizedBase === "") {
            throw new Error("WebDAV remoteBaseDir must not be empty");
        }
        if (
            util.isExcludedNormalizedPath(normalizedBase, this.configDirLower)
        ) {
            throw new Error(
                `WebDAV remoteBaseDir refused on excluded path: ${normalizedBase}`
            );
        }
        return normalizedBase;
    }

    public buildResourceUrl(path: string, isDirectory: boolean): string {
        this.assertValidRemoteBaseDir();
        const encodedRel: string = util.encodeWebDavPath(path);
        if (encodedRel === "" && !util.isExplicitRootPath(path)) {
            throw new Error(`Invalid WebDAV resource path: ${path}`);
        }
        const rawUrl: string =
            encodedRel === ""
                ? this.endpoint.baseUrl
                : `${this.endpoint.baseUrl}/${encodedRel}`;
        return isDirectory && !rawUrl.endsWith("/") ? `${rawUrl}/` : rawUrl;
    }

    public async checkConnection(signal?: AbortSignal): Promise<boolean> {
        return (await this.probeConnection(signal)).ok;
    }

    public computeRetryDelayMs(
        attempt: number,
        headers?: Record<string, string> | null,
        nowMs: number = Date.now()
    ): number {
        return computeRetryDelayMs(this.retryBaseMs, attempt, headers, nowMs);
    }

    public createDirectory(path: string, signal?: AbortSignal): Promise<void> {
        return runCreateDirectory(this.mutationContext, path, signal);
    }

    public deleteItem(
        path: string,
        isDirectory: boolean = false,
        signal?: AbortSignal,
        expectedEtag?: string,
        expectedEtagIsWeak?: boolean
    ): Promise<void> {
        return runDeleteItem(
            this.mutationContext,
            path,
            isDirectory,
            signal,
            expectedEtag,
            expectedEtagIsWeak
        );
    }

    public async downloadFile(
        path: string,
        signal?: AbortSignal
    ): Promise<ArrayBuffer> {
        return (await this.downloadFileWithMetadata(path, signal)).content;
    }

    public downloadFileChunked(
        path: string,
        totalSize: number,
        onProgress?: (completedChunks: number, totalChunks: number) => void,
        expectedEtag?: string,
        signal?: AbortSignal
    ): Promise<ArrayBuffer> {
        return runDownloadFileChunked(
            this.transferContext,
            path,
            totalSize,
            onProgress,
            expectedEtag,
            signal
        );
    }

    public downloadFileWithMetadata(
        path: string,
        signal?: AbortSignal
    ): Promise<DownloadedFile> {
        return runDownloadFileWithMetadata(this.transferContext, path, signal);
    }

    public ensureRemoteBaseDir(signal?: AbortSignal): Promise<void> {
        return runEnsureRemoteBaseDir(this.discoveryContext, signal);
    }

    public extractHeaderEtag(
        headers: Record<string, string> | null | undefined
    ): string {
        return extractHeaderEtag(
            headers,
            this.target.capabilities.etagFallbackHeaders
        );
    }

    public formatStatusError(
        method: string,
        path: string,
        status: number
    ): Error {
        return formatStatusError(method, path, status);
    }

    public getCapabilities(): Readonly<WebDavTargetCapabilities> {
        return this.target.capabilities;
    }

    public getQuota(signal?: AbortSignal): Promise<RemoteQuotaInfo | null> {
        return runGetQuota(this.discoveryContext, signal);
    }

    public getRemoteTarget(): string {
        this.assertValidRemoteBaseDir();
        return this.endpoint.baseUrl;
    }

    public getTargetId(): WebDavTargetId {
        return this.target.id;
    }

    public listDirectories(
        relativeDirPath: string = "",
        signal?: AbortSignal
    ): Promise<RemoteItem[]> {
        return runListDirectories(
            this.discoveryContext,
            relativeDirPath,
            signal
        );
    }

    public async listDirectory(
        dirPath: string,
        signal?: AbortSignal
    ): Promise<RemoteItem[]> {
        return (await this.listDirectoryWithSelf(dirPath, signal)).items;
    }

    private listDirectoryWithSelf(
        dirPath: string,
        signal?: AbortSignal,
        parseOptions?: MultiStatusParseOptions
    ): Promise<MultiStatusResult> {
        return runListDirectoryWithSelf(
            this.discoveryContext,
            dirPath,
            signal,
            parseOptions
        );
    }

    public moveItem(
        sourcePath: string,
        destinationPath: string,
        isDirectory: boolean,
        signal?: AbortSignal,
        expectedEtag?: string,
        expectedEtagIsWeak?: boolean
    ): Promise<boolean> {
        return runMoveItem(
            this.mutationContext,
            sourcePath,
            destinationPath,
            isDirectory,
            signal,
            expectedEtag,
            expectedEtagIsWeak
        );
    }

    public parseRetryAfterMs(
        headers: Record<string, string> | null | undefined,
        nowMs: number = Date.now()
    ): number | null {
        return parseRetryAfterMs(headers, nowMs);
    }

    public probeConnection(
        signal?: AbortSignal
    ): Promise<ConnectionCheckResult> {
        return runProbeConnection(this.discoveryContext, signal);
    }

    public requestWithRetry(
        options: WebDavRequestOptions,
        isDirectory: boolean,
        urlOverride?: string
    ): Promise<RequestUrlResponse> {
        return executeRequestWithRetry(
            this.httpContext,
            options,
            isDirectory,
            urlOverride
        );
    }

    private resolveScopedPath(
        path: string,
        allowRoot: boolean,
        method: string,
        configSyncOptionsOverride?: ConfigSyncOptions
    ): string {
        this.assertValidRemoteBaseDir();
        const isExplicitRoot: boolean = util.isExplicitRootPath(path);
        const normalizedPath: string = util.normalizeVaultPath(path);
        if (normalizedPath === "") {
            if (allowRoot && isExplicitRoot) {
                return "";
            }
            throw new Error(`WebDAV ${method} refused on empty root path`);
        }
        const effectiveConfigSyncOptions: ConfigSyncOptions =
            configSyncOptionsOverride ?? this.configSyncOptions;
        if (
            util.isExcludedNormalizedPath(
                normalizedPath,
                this.configDirLower,
                undefined,
                effectiveConfigSyncOptions
            )
        ) {
            throw new Error(
                `WebDAV ${method} refused on excluded path: ${normalizedPath}`
            );
        }
        if (
            (method === "GET" || method === "PUT") &&
            util.isConfigDirProtectedRootPath(
                normalizedPath,
                this.configDirLower,
                effectiveConfigSyncOptions
            )
        ) {
            throw new Error(
                `WebDAV ${method} refused on protected configuration directory: ${normalizedPath}`
            );
        }
        return normalizedPath;
    }

    private sendPropfind(
        path: string,
        depth: "0" | "1",
        isDirectory: boolean,
        signal?: AbortSignal,
        urlOverride?: string
    ): Promise<RequestUrlResponse> {
        return this.requestWithRetry(
            {
                body: this.target.buildPropfindBody(),
                contentType: XML_CONTENT_TYPE,
                depth,
                method: "PROPFIND",
                path,
                signal
            },
            isDirectory,
            urlOverride
        );
    }

    public async statRemote(
        path: string,
        isDirectory: boolean = false,
        signal?: AbortSignal
    ): Promise<RemoteItem | null> {
        return (await this.statRemoteDetailed(path, isDirectory, signal)).item;
    }

    private statRemoteDetailed(
        path: string,
        isDirectory: boolean = false,
        signal?: AbortSignal
    ): Promise<ParsedSingleStatResult> {
        return runStatRemoteDetailed(
            this.discoveryContext,
            path,
            isDirectory,
            signal
        );
    }

    public uploadFile(
        path: string,
        content: ArrayBuffer,
        localMtime: number,
        signal?: AbortSignal,
        expectedEtag?: string
    ): Promise<RemoteItem> {
        return runUploadFile(
            this.transferContext,
            path,
            content,
            localMtime,
            signal,
            expectedEtag
        );
    }

    public async uploadFileChunked(
        path: string,
        content: ArrayBuffer,
        localMtime: number,
        onProgress?: (completedChunks: number, totalChunks: number) => void,
        signal?: AbortSignal
    ): Promise<RemoteItem> {
        if (
            this.target.capabilities.chunkedUpload === "none" ||
            this.target.uploadFileChunked === undefined
        ) {
            throw new Error(
                `Chunked upload is not supported for target "${this.target.id}"`
            );
        }
        return await this.target.uploadFileChunked(
            this.transferContext,
            path,
            content,
            localMtime,
            onProgress,
            signal
        );
    }

    public walkRemote(options?: RemoteWalkOptions): Promise<RemoteItem[]> {
        return runWalkRemote(this.walkContext, options);
    }
}
