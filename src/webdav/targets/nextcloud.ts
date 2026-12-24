import type { RequestUrlResponse } from "obsidian";
import { log } from "../../log";
import {
    type ExtractedTargetRemoteProps,
    isSyncCancelledError,
    isWebDavTimeoutError,
    type RemoteItem,
    type WebDavTargetCapabilities
} from "../../types";
import { type NextcloudWebDavScope, util } from "../../utilities";
import { formatStatusError } from "../http";
import {
    getChunkSizeBytes,
    MAX_CHUNKED_FILE_SIZE_BYTES,
    OCTET_STREAM_CONTENT_TYPE,
    reconcileUploadedRemoteItem,
    resolveContextTransferTimeoutMs,
    resolveUploadMtime,
    type WebDavTransferContext
} from "../transfers";
import { buildPropfindBody, getElementLocalName } from "../xml_dom";
import type {
    ResolvedWebDavEndpoint,
    WebDavTarget,
    WebDavTargetEndpointInput
} from "./types";

const CHUNK_ASSEMBLY_TIMEOUT_MS: number = 300000;
const CHUNK_CLEANUP_TIMEOUT_MS: number = 10000;
const CHUNK_INDEX_PAD_LENGTH: number = 16;
const FILES_DAV_MARKER: string = "/remote.php/dav/files/";
const MAX_MKCOL_COLLISION_ATTEMPTS: number = 2;
const MAX_WEB_UI_URL_INPUT_LENGTH: number = 4_096;
const NEXTCLOUD_CAPABILITIES: Readonly<WebDavTargetCapabilities> =
    Object.freeze<WebDavTargetCapabilities>({
        chunkedUpload: "oc_chunking_v1",
        etagFallbackHeaders: Object.freeze<string[]>(["oc-etag"]),
        fallbackOnMoveNotAllowed: false,
        fallbackProbeBaseDirOnRootForbidden: false,
        requiresUsernameInUrl: true,
        supportsLoginFlowV2: true,
        supportsMtimeHeader: true,
        supportsQuota: true,
        supportsRangeDownload: true,
        supportsRecursiveCollectionEtag: true,
        supportsRemoteFileId: true,
        supportsWebUiUrl: true
    });
const NEXTCLOUD_PROPFIND_XML_BODY: string = buildPropfindBody(
    { oc: "http://owncloud.org/ns" },
    ["oc:fileid"]
);
const NUMERIC_REMOTE_FILE_ID_REGEX: RegExp = /^[1-9]\d{0,31}$/;
const OWNCLOUD_NAMESPACE_URI: string = "http://owncloud.org/ns";
const PLACEHOLDER_DAV_SUFFIX: string = "/remote.php/dav/files/user";
const UPLOADS_DAV_MARKER: string = "/remote.php/dav/uploads/";

function assertValidWebFileUrl(
    candidate: string,
    expectedOrigin: string
): string {
    if (util.hasControlChars(candidate)) {
        throw new Error("Invalid Nextcloud file URL");
    }
    let parsed: URL | null = null;
    try {
        parsed = new URL(candidate);
    } catch {
        throw new Error("Invalid Nextcloud file URL");
    }
    if (
        (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
        parsed.origin !== expectedOrigin ||
        parsed.username !== "" ||
        parsed.password !== "" ||
        parsed.hash !== ""
    ) {
        throw new Error("Invalid Nextcloud file URL");
    }
    return candidate;
}

function buildNextcloudPropfindBody(): string {
    return NEXTCLOUD_PROPFIND_XML_BODY;
}

function buildNextcloudSingleUploadHeaders(
    mtimeSeconds: number
): Record<string, string> {
    return { "X-OC-Mtime": String(mtimeSeconds) };
}

function buildNextcloudWebFileUrl(
    serverUrl: string,
    remoteBaseDir: string,
    vaultPath: string,
    isDirectory: boolean,
    remoteFileId?: string
): string {
    if (
        typeof serverUrl !== "string" ||
        serverUrl.length > MAX_WEB_UI_URL_INPUT_LENGTH ||
        util.hasControlChars(serverUrl)
    ) {
        throw new Error("Invalid Nextcloud server URL");
    }
    const normalizedServer: string = util.normalizeServerUrl(
        serverUrl,
        "Nextcloud server"
    );
    util.assertSafeRawServerPathname(normalizedServer, "Nextcloud server");
    const davRootUrl: string = util.buildNextcloudWebDavBaseUrl(
        normalizedServer,
        "user",
        ""
    );
    if (!davRootUrl.endsWith(PLACEHOLDER_DAV_SUFFIX)) {
        throw new Error("Invalid Nextcloud server URL");
    }
    const instanceBase: string = davRootUrl.slice(
        0,
        -PLACEHOLDER_DAV_SUFFIX.length
    );
    const expectedOrigin: string = new URL(instanceBase).origin;
    if (typeof remoteBaseDir !== "string") {
        throw new Error("Invalid Nextcloud remoteBaseDir");
    }
    const normalizedBaseDir: string = util.normalizeVaultPath(remoteBaseDir);
    if (
        normalizedBaseDir === "" &&
        !util.isExplicitRootPath(remoteBaseDir)
    ) {
        throw new Error("Invalid Nextcloud remoteBaseDir");
    }
    if (typeof vaultPath !== "string") {
        throw new Error("Invalid Nextcloud vault path");
    }
    const normalizedVaultPath: string = util.normalizeVaultPath(vaultPath);
    if (normalizedVaultPath === "") {
        throw new Error("Invalid Nextcloud vault path");
    }
    if (!isDirectory) {
        const normalizedId: string | undefined =
            util.normalizeRemoteFileId(remoteFileId);
        if (
            normalizedId !== undefined &&
            NUMERIC_REMOTE_FILE_ID_REGEX.test(normalizedId)
        ) {
            return assertValidWebFileUrl(
                `${instanceBase}/apps/files/files/${normalizedId}`,
                expectedOrigin
            );
        }
    }
    const targetDir: string = isDirectory
        ? normalizedVaultPath
        : util.getParentPathNormalized(normalizedVaultPath);
    let fullRemoteDir: string = targetDir;
    if (normalizedBaseDir !== "") {
        fullRemoteDir =
            targetDir !== ""
                ? `${normalizedBaseDir}/${targetDir}`
                : normalizedBaseDir;
    }
    const encodedDir: string = util.encodeWebDavPath(fullRemoteDir);
    return assertValidWebFileUrl(
        `${instanceBase}/apps/files/?dir=/${encodedDir}`,
        expectedOrigin
    );
}

async function cleanupTransferDir(
    ctx: WebDavTransferContext,
    transferDirUrl: string,
    normalizedPath: string
): Promise<void> {
    const cleanupTimeoutMs: number = Math.min(
        CHUNK_CLEANUP_TIMEOUT_MS,
        resolveContextTransferTimeoutMs(ctx)
    );
    try {
        await ctx.requestWithRetry(
            {
                maxRetries: 0,
                method: "DELETE",
                path: normalizedPath,
                timeoutMs: cleanupTimeoutMs
            },
            true,
            transferDirUrl
        );
    } catch (cleanupErr: unknown) {
        log.warn(
            `Failed to clean up aborted chunked upload directory for ${normalizedPath}`,
            cleanupErr
        );
    }
}

async function createTransferDir(
    ctx: WebDavTransferContext,
    uploadsRootUrl: string,
    normalizedPath: string,
    totalLengthHeaders: Record<string, string>,
    signal?: AbortSignal
): Promise<string> {
    const uploadTimeoutMs: number = resolveContextTransferTimeoutMs(ctx);
    for (
        let mkcolAttempt: number = 0;
        mkcolAttempt < MAX_MKCOL_COLLISION_ATTEMPTS;
        mkcolAttempt += 1
    ) {
        util.throwIfAborted(signal);
        const transferId: string = generateTransferId();
        const transferDirUrl: string = `${uploadsRootUrl}/${transferId}`;
        const mkcolResp: RequestUrlResponse = await ctx.requestWithRetry(
            {
                headers: totalLengthHeaders,
                method: "MKCOL",
                path: normalizedPath,
                signal,
                timeoutMs: uploadTimeoutMs
            },
            true,
            transferDirUrl
        );
        if (mkcolResp.status === 201) {
            return transferDirUrl;
        }
        if (
            mkcolResp.status === 405 &&
            mkcolAttempt + 1 < MAX_MKCOL_COLLISION_ATTEMPTS
        ) {
            continue;
        }
        throw formatStatusError("MKCOL", normalizedPath, mkcolResp.status);
    }
    throw formatStatusError("MKCOL", normalizedPath, 405);
}

function extractNextcloudRemoteProps(
    propElements: ReadonlyArray<Element>
): ExtractedTargetRemoteProps | undefined {
    for (const propEl of propElements) {
        const children: HTMLCollection = propEl.children;
        for (let i: number = 0; i < children.length; i += 1) {
            const child: Element | undefined = children[i];
            if (
                child === undefined ||
                child.namespaceURI !== OWNCLOUD_NAMESPACE_URI ||
                getElementLocalName(child) !== "fileid"
            ) {
                continue;
            }
            const normalized: string | undefined = util.normalizeRemoteFileId(
                child.textContent ?? ""
            );
            if (normalized !== undefined) {
                return { remoteFileId: normalized };
            }
        }
    }
    return undefined;
}

function generateTransferId(): string {
    if (typeof crypto !== "undefined") {
        if (typeof crypto.randomUUID === "function") {
            return crypto.randomUUID();
        }
        if (typeof crypto.getRandomValues === "function") {
            const bytes: Uint8Array = new Uint8Array(16);
            crypto.getRandomValues(bytes);
            let hex: string = "";
            for (let i: number = 0; i < bytes.length; i += 1) {
                hex += (bytes[i] ?? 0).toString(16).padStart(2, "0");
            }
            return hex;
        }
    }
    const randomSuffix: string = Math.floor(Math.random() * 1e9).toString(36);
    return `${Date.now()}-${randomSuffix}`;
}

function resolveNextcloudEndpoint(
    input: WebDavTargetEndpointInput
): ResolvedWebDavEndpoint {
    const normalizedServer: string = util.normalizeServerUrl(
        input.url,
        "Nextcloud server"
    );
    util.assertSafeRawServerPathname(normalizedServer, "Nextcloud server");
    const rootUrl: string = util.buildNextcloudWebDavBaseUrl(
        normalizedServer,
        input.username,
        ""
    );
    const baseUrl: string = util.buildNextcloudWebDavBaseUrl(
        normalizedServer,
        input.username,
        input.remoteBaseDir
    );
    const markerIndex: number = rootUrl.lastIndexOf(FILES_DAV_MARKER);
    if (markerIndex === -1) {
        throw new Error("Invalid Nextcloud server URL");
    }
    const instanceBaseUrl: string = rootUrl.slice(0, markerIndex);
    const prefixSegments: string[] = util.assertSafeRawServerPathname(
        instanceBaseUrl,
        "Nextcloud server"
    );
    const uploadsRootUrl: string = `${instanceBaseUrl}${UPLOADS_DAV_MARKER}${rootUrl.slice(markerIndex + FILES_DAV_MARKER.length)}`;
    const expectedOrigin: string = new URL(rootUrl).origin;
    const rootScope: NextcloudWebDavScope | null = util.createWebDavScope(
        input.username,
        "",
        prefixSegments
    );
    const baseScope: NextcloudWebDavScope | null = util.createWebDavScope(
        input.username,
        input.remoteBaseDir,
        prefixSegments
    );
    if (rootScope === null || baseScope === null) {
        throw new Error("Invalid Nextcloud server URL");
    }
    return Object.freeze<ResolvedWebDavEndpoint>({
        baseScope,
        baseUrl,
        expectedOrigin,
        rootScope,
        rootUrl,
        uploadsRootUrl
    });
}

async function uploadNextcloudFileChunked(
    ctx: WebDavTransferContext,
    path: string,
    content: ArrayBuffer,
    localMtime: number,
    onProgress?: (completedChunks: number, totalChunks: number) => void,
    signal?: AbortSignal
): Promise<RemoteItem> {
    const uploadsRootUrl: string = ctx.uploadsRootUrl ?? "";
    if (uploadsRootUrl === "") {
        throw new Error("Nextcloud chunked upload requires uploadsRootUrl");
    }
    const normalizedPath: string = ctx.resolveScopedPath(path, false, "PUT");
    const totalBytes: number = content.byteLength;
    if (totalBytes > MAX_CHUNKED_FILE_SIZE_BYTES) {
        throw new Error(
            `WebDAV PUT refused on oversized chunked file (${totalBytes} bytes exceeds ${MAX_CHUNKED_FILE_SIZE_BYTES} bytes): ${normalizedPath}`
        );
    }

    const safeMtime: number = resolveUploadMtime(localMtime);
    const mtimeSeconds: number = Math.floor(safeMtime / 1000);
    const totalLengthHeader: string = String(totalBytes);
    const totalLengthHeaders: Record<string, string> = {
        "OC-Total-Length": totalLengthHeader
    };

    const transferDirUrl: string = await createTransferDir(
        ctx,
        uploadsRootUrl,
        normalizedPath,
        totalLengthHeaders,
        signal
    );

    const chunkSizeBytes: number = getChunkSizeBytes(ctx.chunkSizeMB);
    const totalChunks: number =
        totalBytes === 0 ? 1 : Math.ceil(totalBytes / chunkSizeBytes);
    const chunkUploadTimeoutMs: number = resolveContextTransferTimeoutMs(ctx);
    const chunkAssemblyTimeoutMs: number = Math.max(
        CHUNK_ASSEMBLY_TIMEOUT_MS,
        chunkUploadTimeoutMs
    );
    const destinationUrl: string = ctx.buildResourceUrl(normalizedPath, false);
    let inMovePhase: boolean = false;
    let moveResp: RequestUrlResponse | null = null;

    try {
        for (
            let chunkIndex: number = 0;
            chunkIndex < totalChunks;
            chunkIndex += 1
        ) {
            util.throwIfAborted(signal);
            const start: number = chunkIndex * chunkSizeBytes;
            const end: number = Math.min(start + chunkSizeBytes, totalBytes);
            const chunkBuffer: ArrayBuffer =
                start === 0 && end === totalBytes
                    ? content
                    : content.slice(start, end);
            const paddedIndex: string = String(chunkIndex + 1).padStart(
                CHUNK_INDEX_PAD_LENGTH,
                "0"
            );
            const chunkUrl: string = `${transferDirUrl}/${paddedIndex}`;
            const putResp: RequestUrlResponse = await ctx.requestWithRetry(
                {
                    body: chunkBuffer,
                    contentType: OCTET_STREAM_CONTENT_TYPE,
                    headers: totalLengthHeaders,
                    method: "PUT",
                    path: normalizedPath,
                    signal,
                    timeoutMs: chunkUploadTimeoutMs
                },
                false,
                chunkUrl
            );
            if (
                putResp.status !== 200 &&
                putResp.status !== 201 &&
                putResp.status !== 204
            ) {
                throw formatStatusError("PUT", normalizedPath, putResp.status);
            }
            if (!signal?.aborted) {
                onProgress?.(chunkIndex + 1, totalChunks);
            }
        }

        util.throwIfAborted(signal);
        const assembleUrl: string = `${transferDirUrl}/.file`;
        inMovePhase = true;
        moveResp = await ctx.requestWithRetry(
            {
                headers: {
                    Destination: destinationUrl,
                    "OC-Total-Length": totalLengthHeader,
                    Overwrite: "T",
                    "X-OC-Mtime": String(mtimeSeconds)
                },
                method: "MOVE",
                path: normalizedPath,
                retryOnNetworkError: false,
                retryOnTimeout: false,
                signal,
                timeoutMs: chunkAssemblyTimeoutMs
            },
            false,
            assembleUrl
        );
        if (
            moveResp.status !== 200 &&
            moveResp.status !== 201 &&
            moveResp.status !== 204
        ) {
            throw formatStatusError("MOVE", normalizedPath, moveResp.status);
        }
    } catch (err: unknown) {
        const isMoveTransportOrTimeout: boolean =
            (inMovePhase &&
                moveResp === null &&
                (isWebDavTimeoutError(err) || err instanceof Error)) ||
            moveResp?.status === 502 ||
            moveResp?.status === 504;
        const skipCleanup: boolean =
            isMoveTransportOrTimeout ||
            (inMovePhase && isSyncCancelledError(err));
        if (!skipCleanup) {
            await cleanupTransferDir(ctx, transferDirUrl, normalizedPath);
        }
        throw err;
    }

    return await reconcileUploadedRemoteItem(
        ctx,
        normalizedPath,
        destinationUrl,
        moveResp.headers,
        safeMtime,
        totalBytes,
        signal
    );
}

export const NEXTCLOUD_TARGET: Readonly<WebDavTarget> =
    Object.freeze<WebDavTarget>({
        buildPropfindBody: buildNextcloudPropfindBody,
        buildSingleUploadHeaders: buildNextcloudSingleUploadHeaders,
        buildWebFileUrl: buildNextcloudWebFileUrl,
        capabilities: NEXTCLOUD_CAPABILITIES,
        displayName: "Nextcloud",
        emptyPasswordError:
            "Nextcloud app password must not be empty or invalid",
        extractRemoteProps: extractNextcloudRemoteProps,
        id: "nextcloud",
        resolveEndpoint: resolveNextcloudEndpoint,
        rootVerificationErrorReason:
            "Nextcloud user files root could not be verified.",
        uploadFileChunked: uploadNextcloudFileChunked
    });
