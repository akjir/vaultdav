import type { RequestUrlResponse } from "obsidian";
import type {
    ConfigSyncOptions,
    RemoteItem,
    WebDavRequestOptions
} from "../types";
import { type ParsedWebDavScope, util } from "../utilities";
import { formatStatusError, sanitizeIfMatchEtag } from "./http";
import {
    inspectRemoteDirectoryEmptyWithScope,
    type ParsedSingleStatResult,
    type RemoteDirectoryEmptyCheck
} from "./xml_parser";

export interface WebDavMutationContext {
    readonly baseScope: ParsedWebDavScope;
    readonly buildResourceUrl: (path: string, isDirectory: boolean) => string;
    readonly configDirLower: string;
    readonly configSyncOptions: Readonly<ConfigSyncOptions>;
    readonly expectedOrigin: string;
    readonly fallbackOnMoveNotAllowed: boolean;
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
    readonly sendPropfind: (
        path: string,
        depth: "0" | "1",
        isDirectory: boolean,
        signal?: AbortSignal,
        urlOverride?: string
    ) => Promise<RequestUrlResponse>;
    readonly statRemote: (
        path: string,
        isDirectory: boolean,
        signal?: AbortSignal
    ) => Promise<RemoteItem | null>;
    readonly statRemoteDetailed: (
        path: string,
        isDirectory: boolean,
        signal?: AbortSignal
    ) => Promise<ParsedSingleStatResult>;
}

interface DeletePrecondition {
    readonly ifMatchEtag: string;
    readonly missing: boolean;
}

export async function createDirectory(
    ctx: WebDavMutationContext,
    path: string,
    signal?: AbortSignal
): Promise<void> {
    const normalizedPath: string = ctx.resolveScopedPath(path, false, "MKCOL");
    const response: RequestUrlResponse = await ctx.requestWithRetry(
        { method: "MKCOL", path: normalizedPath, signal },
        true
    );
    if (response.status === 201) {
        return;
    }
    if (response.status === 405) {
        const existing: RemoteItem | null = await ctx.statRemote(
            normalizedPath,
            true,
            signal
        );
        if (existing === null) {
            throw formatStatusError("MKCOL", normalizedPath, 405);
        }
        if (!existing.isDirectory) {
            throw new Error(
                `WebDAV MKCOL ${normalizedPath} failed (remote path is not a directory)`
            );
        }
        return;
    }
    throw formatStatusError("MKCOL", normalizedPath, response.status);
}

export async function deleteItem(
    ctx: WebDavMutationContext,
    path: string,
    isDirectory: boolean = false,
    signal?: AbortSignal,
    expectedEtag?: string,
    expectedEtagIsWeak?: boolean
): Promise<void> {
    util.throwIfAborted(signal);
    const normalizedPath: string = ctx.resolveScopedPath(path, false, "DELETE");
    if (
        util.isConfigDirProtectedRootPath(
            normalizedPath,
            ctx.configDirLower,
            ctx.configSyncOptions
        )
    ) {
        throw new Error(
            `WebDAV DELETE refused on protected configuration directory: ${normalizedPath}`
        );
    }
    const precondition: DeletePrecondition = isDirectory
        ? await resolveDirectoryDeleteIfMatch(ctx, normalizedPath, signal)
        : await resolveFileDeleteIfMatch(
              ctx,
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
    const response: RequestUrlResponse = await ctx.requestWithRetry(
        {
            ...(deleteHeaders !== undefined ? { headers: deleteHeaders } : {}),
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

export async function moveItem(
    ctx: WebDavMutationContext,
    sourcePath: string,
    destinationPath: string,
    isDirectory: boolean,
    signal?: AbortSignal,
    expectedEtag?: string,
    expectedEtagIsWeak?: boolean
): Promise<boolean> {
    util.throwIfAborted(signal);
    const normalizedSource: string = ctx.resolveScopedPath(
        sourcePath,
        false,
        "MOVE"
    );
    const normalizedDest: string = ctx.resolveScopedPath(
        destinationPath,
        false,
        "MOVE"
    );
    if (
        util.isConfigDirProtectedRootPath(
            normalizedSource,
            ctx.configDirLower,
            ctx.configSyncOptions
        ) ||
        util.isConfigDirProtectedRootPath(
            normalizedDest,
            ctx.configDirLower,
            ctx.configSyncOptions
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
    const strongIfMatch: string =
        !isDirectory && expectedEtagIsWeak !== true
            ? sanitizeIfMatchEtag(expectedEtag)
            : "";
    const response: RequestUrlResponse = await ctx.requestWithRetry(
        {
            headers: {
                Destination: ctx.buildResourceUrl(normalizedDest, isDirectory),
                ...(strongIfMatch !== ""
                    ? { "If-Match": `"${strongIfMatch}"` }
                    : {}),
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
        (ctx.fallbackOnMoveNotAllowed &&
            (response.status === 405 || response.status === 501))
    ) {
        return false;
    }
    throw formatStatusError("MOVE", normalizedSource, response.status);
}

async function resolveDirectoryDeleteIfMatch(
    ctx: WebDavMutationContext,
    normalizedPath: string,
    signal?: AbortSignal
): Promise<DeletePrecondition> {
    const listResp: RequestUrlResponse = await ctx.sendPropfind(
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
            ctx.baseScope,
            normalizedPath,
            ctx.expectedOrigin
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

async function resolveFileDeleteIfMatch(
    ctx: WebDavMutationContext,
    normalizedPath: string,
    signal?: AbortSignal,
    expectedEtag?: string,
    expectedEtagIsWeak?: boolean
): Promise<DeletePrecondition> {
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
    const statResult: ParsedSingleStatResult = await ctx.statRemoteDetailed(
        normalizedPath,
        false,
        signal
    );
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
