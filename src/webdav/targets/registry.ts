import type { WebDavTargetCapabilities, WebDavTargetId } from "../../types";
import { NEXTCLOUD_TARGET } from "./nextcloud";
import type { WebDavTarget } from "./types";
import { STANDARD_WEBDAV_TARGET } from "./webdav";

export interface CapabilityAwareClient {
    readonly getCapabilities?: () => Readonly<WebDavTargetCapabilities>;
}

export interface TargetAwareClient {
    readonly getTargetId?: () => WebDavTargetId;
}

export const DEFAULT_WEBDAV_TARGET_ID: WebDavTargetId = "nextcloud";

const WEBDAV_TARGET_LIST: ReadonlyArray<WebDavTarget> = Object.freeze<
    WebDavTarget[]
>([NEXTCLOUD_TARGET, STANDARD_WEBDAV_TARGET]);
const WEBDAV_TARGET_MAP: ReadonlyMap<WebDavTargetId, WebDavTarget> = new Map<
    WebDavTargetId,
    WebDavTarget
>([
    ["nextcloud", NEXTCLOUD_TARGET],
    ["webdav", STANDARD_WEBDAV_TARGET]
]);

export function getWebDavTarget(id?: WebDavTargetId): WebDavTarget {
    return WEBDAV_TARGET_MAP.get(sanitizeWebDavTargetId(id)) ?? NEXTCLOUD_TARGET;
}

function isWebDavTargetId(value: string): value is WebDavTargetId {
    return WEBDAV_TARGET_MAP.has(value as WebDavTargetId);
}

export function listWebDavTargets(): ReadonlyArray<WebDavTarget> {
    return WEBDAV_TARGET_LIST;
}

export function resolveClientCapabilities(
    client: CapabilityAwareClient | null | undefined
): Readonly<WebDavTargetCapabilities> {
    if (typeof client?.getCapabilities === "function") {
        return client.getCapabilities();
    }
    return getWebDavTarget(DEFAULT_WEBDAV_TARGET_ID).capabilities;
}

export function resolveClientTargetId(
    client: TargetAwareClient | null | undefined
): WebDavTargetId {
    if (typeof client?.getTargetId === "function") {
        return sanitizeWebDavTargetId(client.getTargetId());
    }
    return DEFAULT_WEBDAV_TARGET_ID;
}

export function sanitizeWebDavTargetId(value: unknown): WebDavTargetId {
    if (typeof value === "string" && isWebDavTargetId(value)) {
        return value;
    }
    return DEFAULT_WEBDAV_TARGET_ID;
}
