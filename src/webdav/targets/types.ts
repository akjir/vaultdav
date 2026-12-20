import type {
    RemoteItem,
    TargetRemotePropsExtractor,
    WebDavTargetCapabilities,
    WebDavTargetId
} from "../../types";
import type { ParsedWebDavScope } from "../../utilities";
import type { WebDavTransferContext } from "../transfers";

export interface ResolvedWebDavEndpoint {
    readonly baseScope: ParsedWebDavScope;
    readonly baseUrl: string;
    readonly expectedOrigin: string;
    readonly rootScope: ParsedWebDavScope;
    readonly rootUrl: string;
    readonly uploadsRootUrl?: string;
}

export interface WebDavTarget {
    readonly buildPropfindBody: () => string;
    readonly buildSingleUploadHeaders: (
        mtimeSeconds: number
    ) => Record<string, string>;
    readonly buildWebFileUrl?: (
        serverUrl: string,
        remoteBaseDir: string,
        vaultPath: string,
        isDirectory: boolean,
        remoteFileId?: string
    ) => string;
    readonly capabilities: Readonly<WebDavTargetCapabilities>;
    readonly displayName: string;
    readonly emptyPasswordError: string;
    readonly extractRemoteProps?: TargetRemotePropsExtractor;
    readonly id: WebDavTargetId;
    readonly resolveEndpoint: (
        input: WebDavTargetEndpointInput
    ) => ResolvedWebDavEndpoint;
    readonly rootVerificationErrorReason: string;
    readonly uploadFileChunked?: (
        ctx: WebDavTransferContext,
        path: string,
        content: ArrayBuffer,
        localMtime: number,
        onProgress?: (completedChunks: number, totalChunks: number) => void,
        signal?: AbortSignal
    ) => Promise<RemoteItem>;
}

export interface WebDavTargetEndpointInput {
    readonly remoteBaseDir: string;
    readonly url: string;
    readonly username: string;
}
