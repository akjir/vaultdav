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
    computeRetryDelayMs,
    DEFAULT_RETRY_BASE_MS,
    extractHeaderEtag,
    formatStatusError,
    type HttpRetryContext,
    parseRetryAfterMs,
    requestWithRetry as executeRequestWithRetry,
    sanitizeIfMatchEtag
} from "./http";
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
import {
    buildQuotaPropfindBody,
    inspectRemoteDirectoryEmptyWithScope,
    type ParsedSingleStatResult,
    parseMultiStatusWithSelfWithScope,
    parseQuotaResponse,
    parseSingleStatDetailedWithScope,
    parseSingleStatWithScope,
    type RemoteDirectoryEmptyCheck
} from "./xml_parser";

export { MAX_CHUNKED_FILE_SIZE_BYTES };

interface SanitizedClientSettings {
    chunkingThresholdMB: number;
    chunkSizeMB: number;
    remoteBaseDir: string;
    username: string;
}

const QUOTA_PROBE_TIMEOUT_MS: number = 10_000;
const XML_CONTENT_TYPE: string = "application/xml; charset=utf-8";

function compareDirectoryItems(left: RemoteItem, right: RemoteItem): number {
    const leftLower: string = left.path.toLowerCase();
    const rightLower: string = right.path.toLowerCase();
    if (leftLower < rightLower) {
        return -1;
    }
    if (leftLower > rightLower) {
        return 1;
    }
    if (left.path < right.path) {
        return -1;
    }
    if (left.path > right.path) {
        return 1;
    }
    return 0;
}

export class WebDavClient {
    private readonly authHeader: string;
    private readonly configDir: string;
    private readonly configDirLower: string;
    private readonly configSyncOptions: Readonly<ConfigSyncOptions>;
    private readonly endpoint: ResolvedWebDavEndpoint;
    private readonly httpContext: HttpRetryContext;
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
        const frozenSettings: Readonly<SanitizedClientSettings> = Object.freeze(
            {
                chunkSizeMB: config.chunkSizeMB,
                chunkingThresholdMB: config.chunkingThresholdMB,
                remoteBaseDir: config.remoteBaseDir,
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
        this.httpContext = {
            authHeader: this.authHeader,
            buildResourceUrl,
            expectedOrigin: this.endpoint.expectedOrigin,
            retryBaseMs: this.retryBaseMs
        };
        const { capabilities } = this.target;
        this.transferContext = {
            buildResourceUrl,
            buildSingleUploadHeaders: this.target.buildSingleUploadHeaders,
            chunkSizeMB: this.settings.chunkSizeMB,
            chunkingThresholdMB: this.settings.chunkingThresholdMB,
            enforceChunkingThresholdOnSinglePut:
                capabilities.chunkedUpload !== "none",
            etagFallbackHeaders: capabilities.etagFallbackHeaders,
            requestWithRetry: (options, isDirectory, urlOverride) =>
                this.requestWithRetry(options, isDirectory, urlOverride),
            resolveScopedPath: (path, allowRoot, method) =>
                this.resolveScopedPath(path, allowRoot, method),
            statRemote: (path, isDirectory, signal) =>
                this.statRemote(path, isDirectory, signal),
            supportsMtimeHeader: capabilities.supportsMtimeHeader,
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
                this.listDirectoryWithSelf(dirPath, signal, parseOptions)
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

    public async createDirectory(path: string, signal?: AbortSignal): Promise<void> {
        const normalizedPath: string = this.resolveScopedPath(path, false, "MKCOL");
        const response: RequestUrlResponse = await this.requestWithRetry(
            { method: "MKCOL", path: normalizedPath, signal },
            true
        );
        if (response.status === 201) {
            return;
        }
        if (response.status === 405) {
            const existing: RemoteItem | null = await this.statRemote(normalizedPath, true, signal);
            if (existing !== null && !existing.isDirectory) {
                throw new Error(
                    `WebDAV MKCOL ${normalizedPath} failed (remote path is not a directory)`
                );
            }
            return;
        }
        throw formatStatusError("MKCOL", normalizedPath, response.status);
    }

    public async deleteItem(
        path: string,
        isDirectory: boolean = false,
        signal?: AbortSignal,
        expectedEtag?: string,
        expectedEtagIsWeak?: boolean
    ): Promise<void> {
        util.throwIfAborted(signal);
        const normalizedPath: string = this.resolveScopedPath(
            path,
            false,
            "DELETE"
        );
        if (
            util.isConfigDirProtectedRootPath(
                normalizedPath,
                this.configDirLower,
                this.configSyncOptions
            )
        ) {
            throw new Error(
                `WebDAV DELETE refused on protected configuration directory: ${normalizedPath}`
            );
        }
        const precondition: { ifMatchEtag: string; missing: boolean } =
            isDirectory
                ? await this.resolveDirectoryDeleteIfMatch(
                      normalizedPath,
                      signal
                  )
                : await this.resolveFileDeleteIfMatch(
                      normalizedPath,
                      signal,
                      expectedEtag,
                      expectedEtagIsWeak
                  );
        if (precondition.missing) {
            return;
        }
        const deleteHeaders: Record<string, string> | undefined =
            precondition.ifMatchEtag !== ""
                ? { "If-Match": `"${precondition.ifMatchEtag}"` }
                : undefined;
        const canRetryTransport: boolean = deleteHeaders !== undefined;
        const response: RequestUrlResponse = await this.requestWithRetry(
            {
                ...(deleteHeaders !== undefined
                    ? { headers: deleteHeaders }
                    : {}),
                method: "DELETE",
                path: normalizedPath,
                retryOnNetworkError: canRetryTransport,
                retryOnTimeout: canRetryTransport,
                signal
            },
            isDirectory
        );
        if (
            response.status === 200 ||
            response.status === 204 ||
            response.status === 404
        ) {
            return;
        }
        throw formatStatusError("DELETE", normalizedPath, response.status);
    }

    public async downloadFile(path: string, signal?: AbortSignal): Promise<ArrayBuffer> {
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
            this.transferContext, path, totalSize, onProgress, expectedEtag, signal
        );
    }

    public downloadFileWithMetadata(
        path: string,
        signal?: AbortSignal
    ): Promise<DownloadedFile> {
        return runDownloadFileWithMetadata(this.transferContext, path, signal);
    }

    public async ensureRemoteBaseDir(signal?: AbortSignal): Promise<void> {
        util.throwIfAborted(signal);
        const normalizedBaseDir: string = this.assertValidRemoteBaseDir();
        const levels: string[] = util.getNormalizedFolderLevels(
            normalizedBaseDir,
            true
        );

        for (const levelPath of levels) {
            util.throwIfAborted(signal);
            const encodedLevel: string = util.encodeWebDavPath(levelPath);
            const targetUrl: string = `${this.endpoint.rootUrl}/${encodedLevel}/`;

            const propfindResp: RequestUrlResponse = await this.sendPropfind(
                levelPath,
                "0",
                true,
                signal,
                targetUrl
            );
            util.throwIfAborted(signal);

            if (propfindResp.status === 207 || propfindResp.status === 200) {
                if (propfindResp.text.trim() === "") {
                    throw new Error(
                        `WebDAV PROPFIND ${levelPath} failed (empty ${propfindResp.status} response)`
                    );
                }
                const item: RemoteItem | null = this.parseRootStat(propfindResp.text, levelPath);
                if (item !== null && !item.isDirectory) {
                    throw new Error(
                        `WebDAV PROPFIND ${levelPath} failed (remote path is not a directory)`
                    );
                }
                continue;
            }
            if (propfindResp.status === 404) {
                const mkcolResp: RequestUrlResponse = await this.requestWithRetry(
                    { method: "MKCOL", path: levelPath, signal },
                    true,
                    targetUrl
                );
                if (mkcolResp.status === 201) {
                    continue;
                }
                if (mkcolResp.status === 405) {
                    await this.verifyRemoteBaseDirLevel(levelPath, targetUrl, signal);
                    continue;
                }
                throw formatStatusError("MKCOL", levelPath, mkcolResp.status);
            }
            if (
                propfindResp.status === 403 &&
                this.target.capabilities.fallbackProbeBaseDirOnRootForbidden &&
                levelPath !== normalizedBaseDir &&
                (await this.tryVerifyExistingBaseDir(normalizedBaseDir, signal))
            ) {
                return;
            }
            throw formatStatusError("PROPFIND", levelPath, propfindResp.status);
        }
    }

    public extractHeaderEtag(headers: Record<string, string> | null | undefined): string {
        return extractHeaderEtag(headers, this.target.capabilities.etagFallbackHeaders);
    }

    public formatStatusError(method: string, path: string, status: number): Error {
        return formatStatusError(method, path, status);
    }

    public getCapabilities(): Readonly<WebDavTargetCapabilities> {
        return this.target.capabilities;
    }

    public async getQuota(signal?: AbortSignal): Promise<RemoteQuotaInfo | null> {
        if (!this.target.capabilities.supportsQuota) {
            return null;
        }
        util.throwIfAborted(signal);
        const response: RequestUrlResponse = await this.requestWithRetry(
            {
                body: buildQuotaPropfindBody(),
                contentType: XML_CONTENT_TYPE,
                depth: "0",
                maxRetries: 0,
                method: "PROPFIND",
                path: "/",
                signal,
                timeoutMs: QUOTA_PROBE_TIMEOUT_MS
            },
            true,
            `${this.endpoint.rootUrl}/`
        );
        util.throwIfAborted(signal);
        if (
            (response.status !== 207 && response.status !== 200) ||
            response.text.trim() === ""
        ) {
            return null;
        }
        return parseQuotaResponse(
            response.text,
            this.endpoint.rootScope,
            this.endpoint.expectedOrigin
        );
    }

    public getRemoteTarget(): string {
        return this.endpoint.baseUrl;
    }

    public getTargetId(): WebDavTargetId {
        return this.target.id;
    }

    public async listDirectories(
        relativeDirPath: string = "",
        signal?: AbortSignal
    ): Promise<RemoteItem[]> {
        util.throwIfAborted(signal);
        let normalizedDir: string = "";
        if (!util.isExplicitRootPath(relativeDirPath)) {
            normalizedDir = util.normalizeVaultPath(relativeDirPath);
            if (normalizedDir === "") {
                throw new Error(
                    `Invalid WebDAV directory path: ${relativeDirPath}`
                );
            }
            if (
                util.isExcludedNormalizedPath(
                    normalizedDir,
                    this.configDirLower
                )
            ) {
                throw new Error(
                    `WebDAV PROPFIND refused on excluded path: ${normalizedDir}`
                );
            }
            if (
                util.countNormalizedPathDepth(normalizedDir) >
                util.MAX_WALK_DEPTH
            ) {
                throw new Error(
                    `WebDAV PROPFIND refused on path exceeding maximum depth: ${normalizedDir}`
                );
            }
        }
        const targetUrl: string =
            normalizedDir === ""
                ? `${this.endpoint.rootUrl}/`
                : `${this.endpoint.rootUrl}/${util.encodeWebDavPath(normalizedDir)}/`;
        const response: RequestUrlResponse = await this.sendPropfind(
            normalizedDir || "/",
            "1",
            true,
            signal,
            targetUrl
        );
        util.throwIfAborted(signal);
        if (response.status !== 207 && response.status !== 200) {
            throw formatStatusError(
                "PROPFIND",
                normalizedDir || "/",
                response.status
            );
        }
        const parsed: MultiStatusResult = parseMultiStatusWithSelfWithScope(
            response.text,
            this.endpoint.rootScope,
            normalizedDir,
            { expectedOrigin: this.endpoint.expectedOrigin }
        );
        return parsed.items
            .filter(
                (item: RemoteItem): boolean =>
                    item.isDirectory &&
                    !util.isExcludedNormalizedPath(
                        item.path,
                        this.configDirLower
                    )
            )
            .sort(compareDirectoryItems);
    }

    public async listDirectory(dirPath: string, signal?: AbortSignal): Promise<RemoteItem[]> {
        return (await this.listDirectoryWithSelf(dirPath, signal)).items;
    }

    private async listDirectoryWithSelf(
        dirPath: string,
        signal?: AbortSignal,
        parseOptions?: MultiStatusParseOptions
    ): Promise<MultiStatusResult> {
        const effectiveConfigSyncOptions: Readonly<ConfigSyncOptions> =
            util.sanitizeConfigSyncOptions(
                parseOptions?.configSyncOptions ?? this.configSyncOptions
            );
        const normalizedDir: string = this.resolveScopedPath(
            dirPath,
            true,
            "PROPFIND",
            effectiveConfigSyncOptions
        );
        const response: RequestUrlResponse = await this.sendPropfind(
            normalizedDir,
            "1",
            true,
            signal
        );
        util.throwIfAborted(signal);

        if (response.status !== 207 && response.status !== 200) {
            throw formatStatusError("PROPFIND", normalizedDir, response.status);
        }

        const targetExtractProps: MultiStatusParseOptions =
            this.target.extractRemoteProps !== undefined
                ? { extractTargetProps: this.target.extractRemoteProps }
                : {};
        const mergedOptions: MultiStatusParseOptions =
            parseOptions !== undefined
                ? {
                      expectedOrigin: this.endpoint.expectedOrigin,
                      ...targetExtractProps,
                      ...parseOptions,
                      configSyncOptions: effectiveConfigSyncOptions
                  }
                : {
                      configSyncOptions: effectiveConfigSyncOptions,
                      expectedOrigin: this.endpoint.expectedOrigin,
                      ...targetExtractProps
                  };

        return parseMultiStatusWithSelfWithScope(
            response.text,
            this.endpoint.baseScope,
            normalizedDir,
            mergedOptions
        );
    }

    public async moveItem(
        sourcePath: string,
        destinationPath: string,
        isDirectory: boolean,
        signal?: AbortSignal
    ): Promise<boolean> {
        util.throwIfAborted(signal);
        const normalizedSource: string = this.resolveScopedPath(
            sourcePath,
            false,
            "MOVE"
        );
        const normalizedDest: string = this.resolveScopedPath(
            destinationPath,
            false,
            "MOVE"
        );
        if (
            util.isConfigDirProtectedRootPath(
                normalizedSource,
                this.configDirLower,
                this.configSyncOptions
            ) ||
            util.isConfigDirProtectedRootPath(
                normalizedDest,
                this.configDirLower,
                this.configSyncOptions
            )
        ) {
            throw new Error(
                `WebDAV MOVE refused on protected configuration directory: ${normalizedSource} -> ${normalizedDest}`
            );
        }
        if (normalizedSource === normalizedDest) {
            throw new Error(
                `WebDAV MOVE refused on identical paths: ${normalizedSource}`
            );
        }
        if (
            isDirectory &&
            normalizedDest
                .toLowerCase()
                .startsWith(`${normalizedSource.toLowerCase()}/`)
        ) {
            throw new Error(
                `WebDAV MOVE refused into descendant directory: ${normalizedSource} -> ${normalizedDest}`
            );
        }
        const response: RequestUrlResponse = await this.requestWithRetry(
            {
                headers: {
                    Destination: this.buildResourceUrl(
                        normalizedDest,
                        isDirectory
                    ),
                    Overwrite: "F"
                },
                method: "MOVE",
                path: normalizedSource,
                retryOnNetworkError: false,
                retryOnTimeout: false,
                signal
            },
            isDirectory
        );
        util.throwIfAborted(signal);
        if (
            response.status === 200 ||
            response.status === 201 ||
            response.status === 204
        ) {
            return true;
        }
        if (
            response.status === 404 ||
            response.status === 409 ||
            response.status === 412 ||
            (this.target.capabilities.fallbackOnMoveNotAllowed &&
                (response.status === 405 || response.status === 501))
        ) {
            return false;
        }
        throw formatStatusError("MOVE", normalizedSource, response.status);
    }

    public parseRetryAfterMs(
        headers: Record<string, string> | null | undefined,
        nowMs: number = Date.now()
    ): number | null {
        return parseRetryAfterMs(headers, nowMs);
    }

    private parseRootStat(xmlText: string, targetPath: string): RemoteItem | null {
        return parseSingleStatWithScope(
            xmlText, this.endpoint.rootScope, targetPath, this.endpoint.expectedOrigin
        );
    }

    public async probeConnection(signal?: AbortSignal): Promise<ConnectionCheckResult> {
        util.throwIfAborted(signal);
        const normalizedBaseDir: string = this.assertValidRemoteBaseDir();
        const rootResp: RequestUrlResponse = await this.sendPropfind(
            "/", "0", true, signal, `${this.endpoint.rootUrl}/`
        );
        util.throwIfAborted(signal);
        const rootForbiddenFallback: boolean =
            rootResp.status === 403 &&
            this.target.capabilities.fallbackProbeBaseDirOnRootForbidden;
        if (!rootForbiddenFallback) {
            if (rootResp.status !== 207 && rootResp.status !== 200) {
                throw formatStatusError("PROPFIND", "/", rootResp.status);
            }
            const rootStat: RemoteItem | null = this.parseRootStat(rootResp.text, "");
            if (rootStat === null || !rootStat.isDirectory) {
                return { baseDirExists: false, ok: false, reason: this.target.rootVerificationErrorReason };
            }
        }

        const baseResp: RequestUrlResponse = await this.sendPropfind(
            normalizedBaseDir, "0", true, signal, this.buildResourceUrl("", true)
        );
        util.throwIfAborted(signal);
        if (baseResp.status === 404) {
            return rootForbiddenFallback
                ? { baseDirExists: false, ok: false, reason: this.target.rootVerificationErrorReason }
                : { baseDirExists: false, ok: true };
        }
        if (baseResp.status !== 207 && baseResp.status !== 200) {
            throw formatStatusError("PROPFIND", normalizedBaseDir, baseResp.status);
        }
        const baseStat: RemoteItem | null = this.parseRootStat(baseResp.text, normalizedBaseDir);
        if (baseStat === null) {
            return {
                baseDirExists: false,
                ok: false,
                reason: "remote folder could not be verified."
            };
        }
        if (!baseStat.isDirectory) {
            throw new Error(
                `WebDAV PROPFIND ${normalizedBaseDir} failed (remote path is not a directory)`
            );
        }
        return { baseDirExists: true, ok: true };
    }

    public requestWithRetry(
        options: WebDavRequestOptions,
        isDirectory: boolean,
        urlOverride?: string
    ): Promise<RequestUrlResponse> {
        return executeRequestWithRetry(this.httpContext, options, isDirectory, urlOverride);
    }

    private async resolveDirectoryDeleteIfMatch(
        normalizedPath: string,
        signal?: AbortSignal
    ): Promise<{ ifMatchEtag: string; missing: boolean }> {
        const listResp: RequestUrlResponse = await this.sendPropfind(
            normalizedPath,
            "1",
            true,
            signal
        );
        util.throwIfAborted(signal);
        if (listResp.status === 404) {
            return { ifMatchEtag: "", missing: true };
        }
        if (listResp.status !== 207 && listResp.status !== 200) {
            throw formatStatusError("PROPFIND", normalizedPath, listResp.status);
        }
        const emptyCheck: RemoteDirectoryEmptyCheck =
            inspectRemoteDirectoryEmptyWithScope(
                listResp.text,
                this.endpoint.baseScope,
                normalizedPath,
                this.endpoint.expectedOrigin
            );
        if (!emptyCheck.isEmpty) {
            throw new Error(
                `ENOTEMPTY: Remote directory not empty: ${normalizedPath}`
            );
        }
        const ifMatchEtag: string = emptyCheck.isWeakEtag
            ? ""
            : sanitizeIfMatchEtag(emptyCheck.selfEtag);
        return { ifMatchEtag, missing: false };
    }

    private async resolveFileDeleteIfMatch(
        normalizedPath: string,
        signal?: AbortSignal,
        expectedEtag?: string,
        expectedEtagIsWeak?: boolean
    ): Promise<{ ifMatchEtag: string; missing: boolean }> {
        const trimmedExpected: string =
            typeof expectedEtag === "string" ? expectedEtag.trim() : "";
        const isWeakExpected: boolean =
            expectedEtagIsWeak === true ||
            trimmedExpected.startsWith("W/") ||
            trimmedExpected.startsWith("w/");
        const normalizedExpected: string = util.normalizeEtag(trimmedExpected);
        const hasValidWeakExpected: boolean =
            isWeakExpected &&
            normalizedExpected !== "" &&
            normalizedExpected !== "*" &&
            !util.hasControlChars(normalizedExpected);
        if (hasValidWeakExpected) {
            return { ifMatchEtag: "", missing: false };
        }
        if (!isWeakExpected) {
            const sanitized: string = sanitizeIfMatchEtag(trimmedExpected);
            if (sanitized !== "") {
                return { ifMatchEtag: sanitized, missing: false };
            }
        }
        const statResult: ParsedSingleStatResult =
            await this.statRemoteDetailed(normalizedPath, false, signal);
        util.throwIfAborted(signal);
        if (statResult.item === null) {
            return { ifMatchEtag: "", missing: true };
        }
        if (statResult.item.isDirectory) {
            throw new Error(
                `WebDAV DELETE refused because remote target is a directory: ${normalizedPath}`
            );
        }
        const ifMatchEtag: string = statResult.isWeakEtag
            ? ""
            : sanitizeIfMatchEtag(statResult.item.etag);
        return { ifMatchEtag, missing: false };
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

    private async statRemoteDetailed(
        path: string,
        isDirectory: boolean = false,
        signal?: AbortSignal
    ): Promise<ParsedSingleStatResult> {
        const normalizedPath: string = this.resolveScopedPath(
            path,
            true,
            "PROPFIND"
        );
        const response: RequestUrlResponse = await this.sendPropfind(
            normalizedPath,
            "0",
            isDirectory,
            signal
        );
        util.throwIfAborted(signal);

        if (response.status === 404) {
            return { isWeakEtag: false, item: null };
        }
        if (response.status !== 207 && response.status !== 200) {
            throw formatStatusError("PROPFIND", normalizedPath, response.status);
        }

        return parseSingleStatDetailedWithScope(
            response.text,
            this.endpoint.baseScope,
            normalizedPath,
            this.endpoint.expectedOrigin,
            this.target.extractRemoteProps
        );
    }

    private async tryVerifyExistingBaseDir(
        normalizedBaseDir: string,
        signal?: AbortSignal
    ): Promise<boolean> {
        const baseResp: RequestUrlResponse = await this.sendPropfind(
            normalizedBaseDir, "0", true, signal, this.buildResourceUrl("", true)
        );
        util.throwIfAborted(signal);
        if ((baseResp.status !== 207 && baseResp.status !== 200) || baseResp.text.trim() === "") {
            return false;
        }
        const item: RemoteItem | null = this.parseRootStat(baseResp.text, normalizedBaseDir);
        if (item === null) {
            return false;
        }
        if (!item.isDirectory) {
            throw new Error(
                `WebDAV PROPFIND ${normalizedBaseDir} failed (remote path is not a directory)`
            );
        }
        return true;
    }

    public uploadFile(
        path: string,
        content: ArrayBuffer,
        localMtime: number,
        signal?: AbortSignal
    ): Promise<RemoteItem> {
        return runUploadFile(this.transferContext, path, content, localMtime, signal);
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
            throw new Error(`Chunked upload is not supported for target "${this.target.id}"`);
        }
        return await this.target.uploadFileChunked(
            this.transferContext, path, content, localMtime, onProgress, signal
        );
    }

    private async verifyRemoteBaseDirLevel(
        levelPath: string,
        targetUrl: string,
        signal?: AbortSignal
    ): Promise<void> {
        const verifyResp: RequestUrlResponse = await this.sendPropfind(
            levelPath, "0", true, signal, targetUrl
        );
        util.throwIfAborted(signal);
        if (verifyResp.status === 404) {
            throw formatStatusError("MKCOL", levelPath, 405);
        }
        if (verifyResp.status !== 207 && verifyResp.status !== 200) {
            throw formatStatusError("PROPFIND", levelPath, verifyResp.status);
        }
        const item: RemoteItem | null = this.parseRootStat(verifyResp.text, levelPath);
        if (item === null) {
            throw formatStatusError("MKCOL", levelPath, 405);
        }
        if (!item.isDirectory) {
            throw new Error(
                `WebDAV MKCOL ${levelPath} failed (remote path is not a directory)`
            );
        }
    }

    public walkRemote(options?: RemoteWalkOptions): Promise<RemoteItem[]> {
        return runWalkRemote(this.walkContext, options);
    }
}
