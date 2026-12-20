import type { WebDavTargetCapabilities } from "../../types";
import { type PrefixWebDavScope, util } from "../../utilities";
import { buildPropfindBody } from "../xml_parser";
import type {
    ResolvedWebDavEndpoint,
    WebDavTarget,
    WebDavTargetEndpointInput
} from "./types";

const STANDARD_WEBDAV_CAPABILITIES: Readonly<WebDavTargetCapabilities> =
    Object.freeze<WebDavTargetCapabilities>({
        chunkedUpload: "none",
        etagFallbackHeaders: Object.freeze<string[]>([]),
        fallbackOnMoveNotAllowed: true,
        fallbackProbeBaseDirOnRootForbidden: true,
        requiresUsernameInUrl: false,
        supportsLoginFlowV2: false,
        supportsMtimeHeader: false,
        supportsQuota: false,
        supportsRangeDownload: true,
        supportsRecursiveCollectionEtag: false,
        supportsRemoteFileId: false,
        supportsWebUiUrl: false
    });

function buildStandardPropfindBody(): string {
    return buildPropfindBody();
}

function buildStandardSingleUploadHeaders(): Record<string, string> {
    return {};
}

function resolveStandardEndpoint(
    input: WebDavTargetEndpointInput
): ResolvedWebDavEndpoint {
    const rootUrl: string = util.buildStandardWebDavBaseUrl(input.url, "");
    const baseUrl: string = util.buildStandardWebDavBaseUrl(
        input.url,
        input.remoteBaseDir
    );
    const expectedOrigin: string = new URL(rootUrl).origin;
    const rootScope: PrefixWebDavScope | null = util.createPrefixWebDavScope(
        rootUrl,
        ""
    );
    const baseScope: PrefixWebDavScope | null = util.createPrefixWebDavScope(
        rootUrl,
        input.remoteBaseDir
    );
    if (rootScope === null || baseScope === null) {
        throw new Error("Invalid WebDAV server URL");
    }
    return Object.freeze<ResolvedWebDavEndpoint>({
        baseScope,
        baseUrl,
        expectedOrigin,
        rootScope,
        rootUrl
    });
}

export const STANDARD_WEBDAV_TARGET: Readonly<WebDavTarget> =
    Object.freeze<WebDavTarget>({
        buildPropfindBody: buildStandardPropfindBody,
        buildSingleUploadHeaders: buildStandardSingleUploadHeaders,
        capabilities: STANDARD_WEBDAV_CAPABILITIES,
        displayName: "WebDAV",
        emptyPasswordError: "WebDAV password must not be empty or invalid",
        id: "webdav",
        resolveEndpoint: resolveStandardEndpoint,
        rootVerificationErrorReason:
            "WebDAV root directory could not be verified."
    });
