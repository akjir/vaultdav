import type { RequestUrlResponse } from "obsidian";
import type {
    ConfigSyncOptions,
    ConnectionCheckResult,
    MultiStatusParseOptions,
    MultiStatusResult,
    RemoteItem,
    RemoteQuotaInfo,
    TargetRemotePropsExtractor,
    WebDavRequestOptions
} from "../types";
import { util } from "../utilities";
import { formatStatusError } from "./http";
import type { ResolvedWebDavEndpoint } from "./targets/types";
import { isWhitespaceOnly } from "./xml_dom";
import {
    type ParsedSingleStatResult,
    parseMultiStatusWithSelfWithScope,
    parseSingleStatDetailedWithScope,
    parseSingleStatWithScope
} from "./xml_parser";
import { buildQuotaPropfindBody, parseQuotaResponse } from "./xml_quota";

export interface WebDavDiscoveryContext {
    readonly assertValidRemoteBaseDir: () => string;
    readonly buildResourceUrl: (path: string, isDirectory: boolean) => string;
    readonly configDirLower: string;
    readonly configSyncOptions: Readonly<ConfigSyncOptions>;
    readonly endpoint: ResolvedWebDavEndpoint;
    readonly extractRemoteProps?: TargetRemotePropsExtractor;
    readonly fallbackProbeBaseDirOnRootForbidden: boolean;
    readonly quotaProbeTimeoutMs?: number;
    readonly requestWithRetry: (
        options: WebDavRequestOptions,
        isDirectory: boolean,
        urlOverride?: string
    ) => Promise<RequestUrlResponse>;
    readonly resolveScopedPath: (
        path: string,
        allowRoot: boolean,
        method: string,
        configSyncOptionsOverride?: ConfigSyncOptions
    ) => string;
    readonly rootVerificationErrorReason: string;
    readonly sendPropfind: (
        path: string,
        depth: "0" | "1",
        isDirectory: boolean,
        signal?: AbortSignal,
        urlOverride?: string
    ) => Promise<RequestUrlResponse>;
    readonly supportsQuota: boolean;
}

type RootStatDirectoryStatus = "directory" | "missing" | "not_directory";

export const QUOTA_PROBE_TIMEOUT_MS: number = 10_000;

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

export async function ensureRemoteBaseDir(
    ctx: WebDavDiscoveryContext,
    signal?: AbortSignal
): Promise<void> {
    util.throwIfAborted(signal);
    const normalizedBaseDir: string = ctx.assertValidRemoteBaseDir();
    const levels: string[] = util.getNormalizedFolderLevels(
        normalizedBaseDir,
        true
    );

    for (const levelPath of levels) {
        util.throwIfAborted(signal);
        const encodedLevel: string = util.encodeWebDavPath(levelPath);
        const targetUrl: string = `${ctx.endpoint.rootUrl}/${encodedLevel}/`;

        const propfindResp: RequestUrlResponse = await ctx.sendPropfind(
            levelPath,
            "0",
            true,
            signal,
            targetUrl
        );
        util.throwIfAborted(signal);

        if (propfindResp.status === 207 || propfindResp.status === 200) {
            if (isWhitespaceOnly(propfindResp.text)) {
                throw new Error(
                    `WebDAV PROPFIND ${levelPath} failed (empty ${propfindResp.status} response)`
                );
            }
            const status: RootStatDirectoryStatus = inspectRootStatDirectory(
                ctx,
                propfindResp.text,
                levelPath
            );
            if (status === "missing") {
                throw new Error(
                    `WebDAV PROPFIND ${levelPath} failed (remote folder could not be verified)`
                );
            }
            if (status === "not_directory") {
                throw new Error(
                    `WebDAV PROPFIND ${levelPath} failed (remote path is not a directory)`
                );
            }
            continue;
        }
        if (propfindResp.status === 404) {
            const mkcolResp: RequestUrlResponse = await ctx.requestWithRetry(
                { method: "MKCOL", path: levelPath, signal },
                true,
                targetUrl
            );
            if (mkcolResp.status === 201) {
                continue;
            }
            if (mkcolResp.status === 405) {
                await verifyRemoteBaseDirLevel(
                    ctx,
                    levelPath,
                    targetUrl,
                    signal
                );
                continue;
            }
            throw formatStatusError("MKCOL", levelPath, mkcolResp.status);
        }
        if (
            propfindResp.status === 403 &&
            ctx.fallbackProbeBaseDirOnRootForbidden &&
            levelPath !== normalizedBaseDir &&
            (await tryVerifyExistingBaseDir(ctx, normalizedBaseDir, signal))
        ) {
            return;
        }
        throw formatStatusError("PROPFIND", levelPath, propfindResp.status);
    }
}

export async function getQuota(
    ctx: WebDavDiscoveryContext,
    signal?: AbortSignal
): Promise<RemoteQuotaInfo | null> {
    if (!ctx.supportsQuota) {
        return null;
    }
    util.throwIfAborted(signal);
    const response: RequestUrlResponse = await ctx.requestWithRetry(
        {
            body: buildQuotaPropfindBody(),
            contentType: XML_CONTENT_TYPE,
            depth: "0",
            maxRetries: 0,
            method: "PROPFIND",
            path: "/",
            signal,
            timeoutMs: ctx.quotaProbeTimeoutMs ?? QUOTA_PROBE_TIMEOUT_MS
        },
        true,
        `${ctx.endpoint.rootUrl}/`
    );
    util.throwIfAborted(signal);
    if (
        (response.status !== 207 && response.status !== 200) ||
        isWhitespaceOnly(response.text)
    ) {
        return null;
    }
    return parseQuotaResponse(
        response.text,
        ctx.endpoint.rootScope,
        ctx.endpoint.expectedOrigin
    );
}

function inspectRootStatDirectory(
    ctx: WebDavDiscoveryContext,
    xmlText: string,
    targetPath: string
): RootStatDirectoryStatus {
    const item: RemoteItem | null = parseSingleStatWithScope(
        xmlText,
        ctx.endpoint.rootScope,
        targetPath,
        ctx.endpoint.expectedOrigin
    );
    if (item === null) {
        return "missing";
    }
    return item.isDirectory ? "directory" : "not_directory";
}

export async function listDirectories(
    ctx: WebDavDiscoveryContext,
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
            util.isExcludedNormalizedPath(normalizedDir, ctx.configDirLower)
        ) {
            throw new Error(
                `WebDAV PROPFIND refused on excluded path: ${normalizedDir}`
            );
        }
        if (
            util.countNormalizedPathDepth(normalizedDir) > util.MAX_WALK_DEPTH
        ) {
            throw new Error(
                `WebDAV PROPFIND refused on path exceeding maximum depth: ${normalizedDir}`
            );
        }
    }
    const targetUrl: string =
        normalizedDir === ""
            ? `${ctx.endpoint.rootUrl}/`
            : `${ctx.endpoint.rootUrl}/${util.encodeWebDavPath(normalizedDir)}/`;
    const response: RequestUrlResponse = await ctx.sendPropfind(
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
        ctx.endpoint.rootScope,
        normalizedDir,
        { expectedOrigin: ctx.endpoint.expectedOrigin }
    );
    return parsed.items
        .filter(
            (item: RemoteItem): boolean =>
                item.isDirectory &&
                !util.isExcludedNormalizedPath(item.path, ctx.configDirLower)
        )
        .sort(compareDirectoryItems);
}

export async function listDirectoryWithSelf(
    ctx: WebDavDiscoveryContext,
    dirPath: string,
    signal?: AbortSignal,
    parseOptions?: MultiStatusParseOptions
): Promise<MultiStatusResult> {
    const effectiveConfigSyncOptions: Readonly<ConfigSyncOptions> =
        util.sanitizeConfigSyncOptions(
            parseOptions?.configSyncOptions ?? ctx.configSyncOptions
        );
    const normalizedDir: string = ctx.resolveScopedPath(
        dirPath,
        true,
        "PROPFIND",
        effectiveConfigSyncOptions
    );
    const response: RequestUrlResponse = await ctx.sendPropfind(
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
        ctx.extractRemoteProps !== undefined
            ? { extractTargetProps: ctx.extractRemoteProps }
            : {};
    const mergedOptions: MultiStatusParseOptions =
        parseOptions !== undefined
            ? {
                  expectedOrigin: ctx.endpoint.expectedOrigin,
                  ...targetExtractProps,
                  ...parseOptions,
                  configSyncOptions: effectiveConfigSyncOptions
              }
            : {
                  configSyncOptions: effectiveConfigSyncOptions,
                  expectedOrigin: ctx.endpoint.expectedOrigin,
                  ...targetExtractProps
              };

    return parseMultiStatusWithSelfWithScope(
        response.text,
        ctx.endpoint.baseScope,
        normalizedDir,
        mergedOptions
    );
}

export async function probeConnection(
    ctx: WebDavDiscoveryContext,
    signal?: AbortSignal
): Promise<ConnectionCheckResult> {
    util.throwIfAborted(signal);
    const normalizedBaseDir: string = ctx.assertValidRemoteBaseDir();
    const rootResp: RequestUrlResponse = await ctx.sendPropfind(
        "/",
        "0",
        true,
        signal,
        `${ctx.endpoint.rootUrl}/`
    );
    util.throwIfAborted(signal);
    const rootForbiddenFallback: boolean =
        rootResp.status === 403 && ctx.fallbackProbeBaseDirOnRootForbidden;
    if (!rootForbiddenFallback) {
        if (rootResp.status !== 207 && rootResp.status !== 200) {
            throw formatStatusError("PROPFIND", "/", rootResp.status);
        }
        if (inspectRootStatDirectory(ctx, rootResp.text, "") !== "directory") {
            return {
                baseDirExists: false,
                ok: false,
                reason: ctx.rootVerificationErrorReason
            };
        }
    }

    const baseResp: RequestUrlResponse = await ctx.sendPropfind(
        normalizedBaseDir,
        "0",
        true,
        signal,
        ctx.buildResourceUrl("", true)
    );
    util.throwIfAborted(signal);
    if (baseResp.status === 404) {
        return rootForbiddenFallback
            ? {
                  baseDirExists: false,
                  ok: false,
                  reason: ctx.rootVerificationErrorReason
              }
            : { baseDirExists: false, ok: true };
    }
    if (baseResp.status !== 207 && baseResp.status !== 200) {
        throw formatStatusError("PROPFIND", normalizedBaseDir, baseResp.status);
    }
    const baseStatus: RootStatDirectoryStatus = inspectRootStatDirectory(
        ctx,
        baseResp.text,
        normalizedBaseDir
    );
    if (baseStatus === "missing") {
        return {
            baseDirExists: false,
            ok: false,
            reason: "remote folder could not be verified."
        };
    }
    if (baseStatus === "not_directory") {
        throw new Error(
            `WebDAV PROPFIND ${normalizedBaseDir} failed (remote path is not a directory)`
        );
    }
    return { baseDirExists: true, ok: true };
}

export async function statRemoteDetailed(
    ctx: WebDavDiscoveryContext,
    path: string,
    isDirectory: boolean = false,
    signal?: AbortSignal
): Promise<ParsedSingleStatResult> {
    const normalizedPath: string = ctx.resolveScopedPath(
        path,
        true,
        "PROPFIND"
    );
    const response: RequestUrlResponse = await ctx.sendPropfind(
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
        ctx.endpoint.baseScope,
        normalizedPath,
        ctx.endpoint.expectedOrigin,
        ctx.extractRemoteProps
    );
}

async function tryVerifyExistingBaseDir(
    ctx: WebDavDiscoveryContext,
    normalizedBaseDir: string,
    signal?: AbortSignal
): Promise<boolean> {
    const baseResp: RequestUrlResponse = await ctx.sendPropfind(
        normalizedBaseDir,
        "0",
        true,
        signal,
        ctx.buildResourceUrl("", true)
    );
    util.throwIfAborted(signal);
    if (
        (baseResp.status !== 207 && baseResp.status !== 200) ||
        isWhitespaceOnly(baseResp.text)
    ) {
        return false;
    }
    const status: RootStatDirectoryStatus = inspectRootStatDirectory(
        ctx,
        baseResp.text,
        normalizedBaseDir
    );
    if (status === "missing") {
        return false;
    }
    if (status === "not_directory") {
        throw new Error(
            `WebDAV PROPFIND ${normalizedBaseDir} failed (remote path is not a directory)`
        );
    }
    return true;
}

async function verifyRemoteBaseDirLevel(
    ctx: WebDavDiscoveryContext,
    levelPath: string,
    targetUrl: string,
    signal?: AbortSignal
): Promise<void> {
    const verifyResp: RequestUrlResponse = await ctx.sendPropfind(
        levelPath,
        "0",
        true,
        signal,
        targetUrl
    );
    util.throwIfAborted(signal);
    if (verifyResp.status === 404) {
        throw formatStatusError("MKCOL", levelPath, 405);
    }
    if (verifyResp.status !== 207 && verifyResp.status !== 200) {
        throw formatStatusError("PROPFIND", levelPath, verifyResp.status);
    }
    const status: RootStatDirectoryStatus = inspectRootStatDirectory(
        ctx,
        verifyResp.text,
        levelPath
    );
    if (status === "missing") {
        throw formatStatusError("MKCOL", levelPath, 405);
    }
    if (status === "not_directory") {
        throw new Error(
            `WebDAV MKCOL ${levelPath} failed (remote path is not a directory)`
        );
    }
}
