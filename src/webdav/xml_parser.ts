import { redactSensitiveText } from "../log";
import type {
    ExtractedTargetRemoteProps,
    MultiStatusParseOptions,
    MultiStatusResult,
    RemoteItem,
    SkippedPathWarningTracker,
    SyncLogEvent,
    TargetRemotePropsExtractor
} from "../types";
import { type ParsedWebDavScope, util } from "../utilities";
import {
    buildPropfindBody,
    collectOkPropElements,
    findChildDavElement,
    getElementLocalName,
    getMultistatusResponses,
    hasCollectionResourceType,
    isCollectionResourceTypeElement,
    isDavElement,
    MAX_MULTISTATUS_RESPONSES,
    MAX_XML_BODY_LENGTH,
    parseXmlDocument
} from "./xml_dom";
import { buildQuotaPropfindBody, parseQuotaResponse } from "./xml_quota";

export {
    buildPropfindBody,
    buildQuotaPropfindBody,
    MAX_MULTISTATUS_RESPONSES,
    MAX_XML_BODY_LENGTH,
    parseQuotaResponse
};

export interface ParsedSingleStatResult {
    isWeakEtag: boolean;
    item: RemoteItem | null;
}

export interface RemoteDirectoryEmptyCheck {
    isEmpty: boolean;
    isWeakEtag: boolean;
    selfEtag: string;
}

interface ExtractedPropValues {
    etag: string;
    isDirectory: boolean;
    isWeakEtag: boolean;
    rawLastModified: string;
    rawSize: string;
}

interface PreparedDirectoryMultiStatus {
    lowerQueriedDir: string;
    normalizedQueriedDir: string;
    responses: Element[];
    scope: ParsedWebDavScope | null;
}

const DIGITS_ONLY_REGEX: RegExp = /^\d+$/;
const MAX_SEEN_SKIPPED_PATHS: number = 1_024;

function applyDavPropChild(child: Element, values: ExtractedPropValues): void {
    const name: string = getElementLocalName(child);
    if (name === "resourcetype") {
        if (!values.isDirectory && isCollectionResourceTypeElement(child)) {
            values.isDirectory = true;
        }
        return;
    }
    if (name === "getetag") {
        if (values.etag !== "") {
            return;
        }
        const rawEtagText: string = (child.textContent ?? "").trim();
        const normalized: string = util.normalizeEtag(rawEtagText);
        if (normalized !== "") {
            values.etag = normalized;
            values.isWeakEtag =
                rawEtagText.startsWith("W/") || rawEtagText.startsWith("w/");
        }
        return;
    }
    if (name === "getlastmodified" && values.rawLastModified === "") {
        const text: string = (child.textContent ?? "").trim();
        if (text !== "") {
            values.rawLastModified = text;
        }
        return;
    }
    if (name === "getcontentlength" && values.rawSize === "") {
        const text: string = (child.textContent ?? "").trim();
        if (text !== "") {
            values.rawSize = text;
        }
    }
}

function extractPropValues(
    propElements: ReadonlyArray<Element>
): ExtractedPropValues {
    const values: ExtractedPropValues = {
        etag: "",
        isDirectory: false,
        isWeakEtag: false,
        rawLastModified: "",
        rawSize: ""
    };
    for (const propEl of propElements) {
        const children: HTMLCollection = propEl.children;
        for (let i: number = 0; i < children.length; i += 1) {
            const child: Element | undefined = children[i];
            if (child !== undefined && isDavElement(child)) {
                applyDavPropChild(child, values);
            }
        }
    }
    return values;
}

function finalizeDirectoryMultiStatus(
    doc: Document,
    scope: ParsedWebDavScope | null,
    queriedDirPath: string
): PreparedDirectoryMultiStatus {
    const normalizedQueriedDir: string = util.normalizeVaultPath(queriedDirPath);
    if (normalizedQueriedDir === "" && !util.isExplicitRootPath(queriedDirPath)) {
        throw new Error("Invalid WebDAV queried directory path");
    }
    return {
        lowerQueriedDir: normalizedQueriedDir.toLowerCase(),
        normalizedQueriedDir,
        responses: getMultistatusResponses(doc),
        scope
    };
}

export function inspectRemoteDirectoryEmpty(
    xmlText: string,
    username: string,
    remoteBaseDir: string,
    queriedDirPath: string,
    expectedOrigin?: string
): RemoteDirectoryEmptyCheck {
    const prepared: PreparedDirectoryMultiStatus = prepareDirectoryMultiStatus(
        xmlText, username, remoteBaseDir, queriedDirPath
    );
    return inspectRemoteDirectoryEmptyPrepared(prepared, expectedOrigin);
}

function inspectRemoteDirectoryEmptyPrepared(
    prepared: PreparedDirectoryMultiStatus,
    expectedOrigin?: string
): RemoteDirectoryEmptyCheck {
    let selfCount: number = 0;
    let selfEtag: string = "";
    let isWeakEtag: boolean = false;

    for (const responseEl of prepared.responses) {
        const parsed: ParsedSingleStatResult | null =
            prepared.scope !== null
                ? parseResponseElementDetailed(responseEl, prepared.scope, expectedOrigin)
                : null;
        if (parsed === null || parsed.item === null) {
            return { isEmpty: false, isWeakEtag: false, selfEtag: "" };
        }
        const item: RemoteItem = parsed.item;
        if (
            item.path === prepared.normalizedQueriedDir ||
            item.path.toLowerCase() === prepared.lowerQueriedDir
        ) {
            if (!item.isDirectory) {
                throw new Error(
                    "Invalid WebDAV XML response: queried path is not a directory"
                );
            }
            if (selfCount === 0) {
                selfEtag = item.etag;
                isWeakEtag = parsed.isWeakEtag;
            }
            selfCount += 1;
            continue;
        }
        return { isEmpty: false, isWeakEtag: false, selfEtag: "" };
    }

    if (selfCount === 0) {
        throw new Error(
            "Invalid WebDAV XML response: no in-scope responses for queried directory"
        );
    }
    return { isEmpty: true, isWeakEtag, selfEtag };
}

export function inspectRemoteDirectoryEmptyWithScope(
    xmlText: string,
    scope: ParsedWebDavScope | null,
    queriedDirPath: string,
    expectedOrigin?: string
): RemoteDirectoryEmptyCheck {
    const prepared: PreparedDirectoryMultiStatus =
        prepareDirectoryMultiStatusWithScope(xmlText, scope, queriedDirPath);
    return inspectRemoteDirectoryEmptyPrepared(prepared, expectedOrigin);
}

export function isRemoteDirectoryEmpty(
    xmlText: string,
    username: string,
    remoteBaseDir: string,
    queriedDirPath: string,
    expectedOrigin?: string
): boolean {
    return inspectRemoteDirectoryEmpty(
        xmlText, username, remoteBaseDir, queriedDirPath, expectedOrigin
    ).isEmpty;
}

export function isRemoteDirectoryEmptyWithScope(
    xmlText: string,
    scope: ParsedWebDavScope | null,
    queriedDirPath: string,
    expectedOrigin?: string
): boolean {
    return inspectRemoteDirectoryEmptyWithScope(
        xmlText, scope, queriedDirPath, expectedOrigin
    ).isEmpty;
}

export function parseMultiStatus(
    xmlText: string,
    username: string,
    remoteBaseDir: string,
    queriedDirPath: string = "",
    options?: MultiStatusParseOptions
): RemoteItem[] {
    return parseMultiStatusWithSelf(
        xmlText, username, remoteBaseDir, queriedDirPath, options
    ).items;
}

export function parseMultiStatusWithScope(
    xmlText: string,
    scope: ParsedWebDavScope | null,
    queriedDirPath: string = "",
    options?: MultiStatusParseOptions
): RemoteItem[] {
    return parseMultiStatusWithSelfWithScope(
        xmlText, scope, queriedDirPath, options
    ).items;
}

export function parseMultiStatusWithSelf(
    xmlText: string,
    username: string,
    remoteBaseDir: string,
    queriedDirPath: string = "",
    options?: MultiStatusParseOptions
): MultiStatusResult {
    const prepared: PreparedDirectoryMultiStatus = prepareDirectoryMultiStatus(
        xmlText, username, remoteBaseDir, queriedDirPath
    );
    return parseMultiStatusWithSelfPrepared(prepared, options);
}

function parseMultiStatusWithSelfPrepared(
    prepared: PreparedDirectoryMultiStatus,
    options?: MultiStatusParseOptions
): MultiStatusResult {
    const { lowerQueriedDir, normalizedQueriedDir, responses, scope } = prepared;
    const seenPaths: Set<string> = new Set<string>();
    const trackWarnings: boolean =
        options?.warnings !== undefined || options?.tracker !== undefined;
    const callerTracker: SkippedPathWarningTracker | null = trackWarnings
        ? (options?.tracker ?? util.createSkippedPathWarningTracker())
        : null;
    const stagedTracker: SkippedPathWarningTracker | null =
        callerTracker !== null
            ? {
                  emitted: callerTracker.emitted,
                  maxWarnings: callerTracker.maxWarnings,
                  omitted: callerTracker.omitted
              }
            : null;
    const stagedWarnings: SyncLogEvent[] | undefined =
        options?.warnings !== undefined ? [] : undefined;
    const seenSkippedLower: Set<string> | null = trackWarnings
        ? new Set<string>()
        : null;
    const items: RemoteItem[] = [];
    let self: RemoteItem | null = null;
    let inScopeCount: number = 0;

    for (const responseEl of responses) {
        const parsed: RemoteItem | null =
            scope !== null
                ? parseResponseElementWithScope(
                      responseEl, scope, options?.expectedOrigin, options?.extractTargetProps
                  )
                : null;
        if (parsed === null) {
            if (scope !== null && stagedTracker !== null && seenSkippedLower !== null) {
                recordInvalidResponseWarning(
                    responseEl, scope, normalizedQueriedDir,
                    stagedTracker, seenSkippedLower, stagedWarnings, options
                );
            }
            continue;
        }
        const lowerParsedPath: string = parsed.path.toLowerCase();
        if (parsed.path === normalizedQueriedDir || lowerParsedPath === lowerQueriedDir) {
            if (!parsed.isDirectory) {
                throw new Error(
                    "Invalid WebDAV XML response: queried path is not a directory"
                );
            }
            if (self === null) {
                self = parsed;
            }
            inScopeCount += 1;
            continue;
        }
        const parentPath: string = util.getParentPathNormalized(parsed.path);
        if (
            parsed.path === "" ||
            (parentPath !== normalizedQueriedDir &&
                parentPath.toLowerCase() !== lowerQueriedDir) ||
            seenPaths.has(parsed.path)
        ) {
            continue;
        }
        inScopeCount += 1;
        seenPaths.add(parsed.path);
        items.push(parsed);
    }

    if (inScopeCount === 0) {
        throw new Error(
            "Invalid WebDAV XML response: no in-scope responses for queried directory"
        );
    }

    if (callerTracker !== null && stagedTracker !== null) {
        callerTracker.emitted = stagedTracker.emitted;
        callerTracker.omitted = stagedTracker.omitted;
        if (options?.warnings !== undefined && stagedWarnings !== undefined) {
            options.warnings.push(...stagedWarnings);
            if (options.emitSummary !== false && callerTracker.omitted > 0) {
                options.warnings.push({
                    kind: "warning",
                    message: `Skipped ${callerTracker.omitted} additional remote path(s) due to invalid path names or depth limits.`
                });
            }
        }
    }

    return { items, self };
}

export function parseMultiStatusWithSelfWithScope(
    xmlText: string,
    scope: ParsedWebDavScope | null,
    queriedDirPath: string = "",
    options?: MultiStatusParseOptions
): MultiStatusResult {
    const prepared: PreparedDirectoryMultiStatus =
        prepareDirectoryMultiStatusWithScope(xmlText, scope, queriedDirPath);
    return parseMultiStatusWithSelfPrepared(prepared, options);
}

function parseResponseElementDetailed(
    responseEl: Element,
    scope: ParsedWebDavScope,
    expectedOrigin?: string,
    extractTargetProps?: TargetRemotePropsExtractor
): ParsedSingleStatResult | null {
    const hrefEl: Element | null = findChildDavElement(responseEl, "href");
    if (hrefEl === null || hrefEl.textContent === null) {
        return null;
    }

    const href: string = hrefEl.textContent.trim();
    const decodedPath: string | null = util.decodeWebDavHrefWithScope(
        href, scope, expectedOrigin
    );
    if (decodedPath === null) {
        return null;
    }

    const okPropEls: Element[] = collectOkPropElements(responseEl);
    if (okPropEls.length === 0) {
        return null;
    }

    const props: ExtractedPropValues = extractPropValues(okPropEls);
    const parsedTime: number =
        props.rawLastModified !== "" ? Date.parse(props.rawLastModified) : 0;
    const mtime: number =
        Number.isFinite(parsedTime) && parsedTime > 0
            ? util.toSecondPrecision(parsedTime)
            : 0;

    const hasDigitsSize: boolean = DIGITS_ONLY_REGEX.test(props.rawSize);
    const parsedSize: number = hasDigitsSize
        ? Number.parseInt(props.rawSize, 10)
        : 0;
    let size: number = 0;
    if (!props.isDirectory && hasDigitsSize) {
        size =
            Number.isSafeInteger(parsedSize) && parsedSize >= 0
                ? parsedSize
                : Number.MAX_SAFE_INTEGER;
    }

    const extractedTargetProps: ExtractedTargetRemoteProps | undefined =
        !props.isDirectory && extractTargetProps !== undefined
            ? extractTargetProps(okPropEls)
            : undefined;
    const remoteFileId: string | undefined =
        extractedTargetProps !== undefined
            ? util.normalizeRemoteFileId(extractedTargetProps.remoteFileId)
            : undefined;

    return {
        isWeakEtag: props.isWeakEtag,
        item: {
            etag: props.etag,
            href,
            isDirectory: props.isDirectory,
            ...(props.isWeakEtag ? { isWeakEtag: true } : {}),
            mtime,
            path: decodedPath,
            ...(remoteFileId !== undefined ? { remoteFileId } : {}),
            size
        }
    };
}

function parseResponseElementWithScope(
    responseEl: Element,
    scope: ParsedWebDavScope,
    expectedOrigin?: string,
    extractTargetProps?: TargetRemotePropsExtractor
): RemoteItem | null {
    return (
        parseResponseElementDetailed(
            responseEl, scope, expectedOrigin, extractTargetProps
        )?.item ?? null
    );
}

export function parseSingleStat(
    xmlText: string,
    username: string,
    remoteBaseDir: string,
    targetPath: string,
    expectedOrigin?: string,
    extractTargetProps?: TargetRemotePropsExtractor
): RemoteItem | null {
    return parseSingleStatDetailed(
        xmlText, username, remoteBaseDir, targetPath, expectedOrigin, extractTargetProps
    ).item;
}

export function parseSingleStatDetailed(
    xmlText: string,
    username: string,
    remoteBaseDir: string,
    targetPath: string,
    expectedOrigin?: string,
    extractTargetProps?: TargetRemotePropsExtractor
): ParsedSingleStatResult {
    return parseSingleStatDetailedWithScope(
        xmlText,
        util.createWebDavScope(username, remoteBaseDir),
        targetPath,
        expectedOrigin,
        extractTargetProps
    );
}

export function parseSingleStatDetailedWithScope(
    xmlText: string,
    scope: ParsedWebDavScope | null,
    targetPath: string,
    expectedOrigin?: string,
    extractTargetProps?: TargetRemotePropsExtractor
): ParsedSingleStatResult {
    const doc: Document = parseXmlDocument(xmlText);
    if (scope === null) {
        return { isWeakEtag: false, item: null };
    }
    const normalizedTarget: string = util.normalizeVaultPath(targetPath);
    if (normalizedTarget === "" && !util.isExplicitRootPath(targetPath)) {
        return { isWeakEtag: false, item: null };
    }
    const lowerTarget: string = normalizedTarget.toLowerCase();
    const responses: Element[] = getMultistatusResponses(doc);
    let caseInsensitiveMatch: ParsedSingleStatResult | null = null;

    for (const responseEl of responses) {
        const parsed: ParsedSingleStatResult | null = parseResponseElementDetailed(
            responseEl, scope, expectedOrigin, extractTargetProps
        );
        if (parsed === null || parsed.item === null) {
            continue;
        }
        if (parsed.item.path === normalizedTarget) {
            return parsed;
        }
        if (
            caseInsensitiveMatch === null &&
            parsed.item.path.toLowerCase() === lowerTarget
        ) {
            caseInsensitiveMatch = parsed;
        }
    }
    return caseInsensitiveMatch ?? { isWeakEtag: false, item: null };
}

export function parseSingleStatWithScope(
    xmlText: string,
    scope: ParsedWebDavScope | null,
    targetPath: string,
    expectedOrigin?: string,
    extractTargetProps?: TargetRemotePropsExtractor
): RemoteItem | null {
    return parseSingleStatDetailedWithScope(
        xmlText, scope, targetPath, expectedOrigin, extractTargetProps
    ).item;
}

function prepareDirectoryMultiStatus(
    xmlText: string,
    username: string,
    remoteBaseDir: string,
    queriedDirPath: string
): PreparedDirectoryMultiStatus {
    const doc: Document = parseXmlDocument(xmlText);
    const normalizedBase: string = util.normalizeVaultPath(remoteBaseDir);
    if (normalizedBase === "" && !util.isExplicitRootPath(remoteBaseDir)) {
        throw new Error("Invalid WebDAV remote base directory path");
    }
    const scope: ParsedWebDavScope | null = util.createWebDavScope(
        username, remoteBaseDir
    );
    return finalizeDirectoryMultiStatus(doc, scope, queriedDirPath);
}

function prepareDirectoryMultiStatusWithScope(
    xmlText: string,
    scope: ParsedWebDavScope | null,
    queriedDirPath: string
): PreparedDirectoryMultiStatus {
    return finalizeDirectoryMultiStatus(
        parseXmlDocument(xmlText), scope, queriedDirPath
    );
}

function recordInvalidResponseWarning(
    responseEl: Element,
    scope: ParsedWebDavScope,
    normalizedQueriedDir: string,
    tracker: SkippedPathWarningTracker,
    seenSkippedLower: Set<string>,
    stagedWarnings?: SyncLogEvent[],
    options?: MultiStatusParseOptions
): void {
    const hrefEl: Element | null = findChildDavElement(responseEl, "href");
    if (hrefEl === null || hrefEl.textContent === null) {
        return;
    }
    const okPropEls: Element[] = collectOkPropElements(responseEl);
    if (okPropEls.length === 0) {
        return;
    }
    const href: string = hrefEl.textContent.trim();
    const rawRelPath: string | null = util.inspectInvalidWebDavHrefWithScope(
        href, scope, normalizedQueriedDir, options?.expectedOrigin
    );
    if (rawRelPath === null) {
        return;
    }
    const lowerSkipped: string = rawRelPath.toLowerCase();
    if (
        util.isRawPathExcluded(
            rawRelPath,
            options?.configDir,
            options?.customIgnoreMatchers,
            options?.configSyncOptions
        ) ||
        seenSkippedLower.has(lowerSkipped)
    ) {
        return;
    }
    if (seenSkippedLower.size < MAX_SEEN_SKIPPED_PATHS) {
        seenSkippedLower.add(lowerSkipped);
    }
    if (tracker.emitted >= tracker.maxWarnings) {
        tracker.omitted += 1;
        return;
    }
    const isDirectory: boolean = hasCollectionResourceType(okPropEls);
    const safeDisplay: string = redactSensitiveText(
        util.formatSkippedPathForLog(rawRelPath)
    );
    const msg: string = `Skipping invalid remote ${isDirectory ? "folder" : "file"} path: ${safeDisplay}`;
    tracker.emitted += 1;
    stagedWarnings?.push({ isDirectory, kind: "warning", message: msg });
}
