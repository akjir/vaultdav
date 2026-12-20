import { redactSensitiveText } from "../log";
import type {
    ExtractedTargetRemoteProps,
    MultiStatusParseOptions,
    MultiStatusResult,
    RemoteItem,
    RemoteQuotaInfo,
    SkippedPathWarningTracker,
    SyncLogEvent,
    TargetRemotePropsExtractor
} from "../types";
import { type ParsedWebDavScope, util } from "../utilities";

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

interface ExtractedQuotaValues {
    rawAvailable: string;
    rawUsed: string;
}

interface PreparedDirectoryMultiStatus {
    lowerQueriedDir: string;
    normalizedQueriedDir: string;
    responses: Element[];
    scope: ParsedWebDavScope | null;
}

export const MAX_XML_BODY_LENGTH: number = 10 * 1024 * 1024;

const DIGITS_ONLY_REGEX: RegExp = /^\d+$/;
const DTD_OR_ENTITY_REGEX: RegExp = /<!\s*(?:DOCTYPE|ENTITY)\b/i;
const MAX_PARSER_ERROR_LENGTH: number = 200;
const PROPFIND_XML_BODY: string = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<d:propfind xmlns:d="DAV:">',
    "    <d:prop>",
    "        <d:getlastmodified/>",
    "        <d:getcontentlength/>",
    "        <d:getetag/>",
    "        <d:resourcetype/>",
    "    </d:prop>",
    "</d:propfind>"
].join("\n");
const QUOTA_PROPFIND_XML_BODY: string = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<d:propfind xmlns:d="DAV:">',
    "    <d:prop>",
    "        <d:resourcetype/>",
    "        <d:quota-available-bytes/>",
    "        <d:quota-used-bytes/>",
    "    </d:prop>",
    "</d:propfind>"
].join("\n");
const SIGNED_INT_REGEX: RegExp = /^[+-]?\d+$/;
const STATUS_OK_REGEX: RegExp = /^HTTP\/\d+(?:\.\d+)?\s+200(?:\s|$)/i;
const XML_FORBIDDEN_URI_CHARS_REGEX: RegExp = /["'<>&]/;
const XML_PREFIX_REGEX: RegExp = /^[a-zA-Z_][a-zA-Z0-9._-]*$/;
const XML_QNAME_REGEX: RegExp =
    /^[a-zA-Z_][a-zA-Z0-9._-]*:[a-zA-Z_][a-zA-Z0-9._-]*$/;

export function buildPropfindBody(
    extraNamespaces?: Readonly<Record<string, string>>,
    extraProps?: ReadonlyArray<string>
): string {
    if (
        extraNamespaces === undefined &&
        (extraProps === undefined || extraProps.length === 0)
    ) {
        return PROPFIND_XML_BODY;
    }
    const namespaceEntries: Array<[string, string]> =
        extraNamespaces !== undefined ? Object.entries(extraNamespaces) : [];
    const propEntries: ReadonlyArray<string> = extraProps ?? [];
    if (namespaceEntries.length === 0 && propEntries.length === 0) {
        return PROPFIND_XML_BODY;
    }
    const declaredPrefixes: Set<string> = new Set<string>(["d"]);
    const namespaceAttrs: string[] = ['xmlns:d="DAV:"'];
    for (const [prefix, uri] of namespaceEntries) {
        if (
            !XML_PREFIX_REGEX.test(prefix) ||
            prefix === "d" ||
            prefix === "xmlns"
        ) {
            throw new Error(`Invalid PROPFIND XML namespace prefix: ${prefix}`);
        }
        if (
            typeof uri !== "string" ||
            uri === "" ||
            util.hasControlChars(uri) ||
            XML_FORBIDDEN_URI_CHARS_REGEX.test(uri)
        ) {
            throw new Error(
                `Invalid PROPFIND XML namespace URI for prefix: ${prefix}`
            );
        }
        declaredPrefixes.add(prefix);
        namespaceAttrs.push(`xmlns:${prefix}="${uri}"`);
    }
    const extraPropLines: string[] = [];
    for (const prop of propEntries) {
        if (typeof prop !== "string" || !XML_QNAME_REGEX.test(prop)) {
            throw new Error(`Invalid PROPFIND XML property name: ${prop}`);
        }
        const prefix: string = prop.slice(0, prop.indexOf(":"));
        if (!declaredPrefixes.has(prefix)) {
            throw new Error(
                `Undeclared PROPFIND XML namespace prefix: ${prefix}`
            );
        }
        extraPropLines.push(`        <${prop}/>`);
    }
    return [
        '<?xml version="1.0" encoding="utf-8"?>',
        `<d:propfind ${namespaceAttrs.join(" ")}>`,
        "    <d:prop>",
        "        <d:getlastmodified/>",
        "        <d:getcontentlength/>",
        "        <d:getetag/>",
        "        <d:resourcetype/>",
        ...extraPropLines,
        "    </d:prop>",
        "</d:propfind>"
    ].join("\n");
}

export function buildQuotaPropfindBody(): string {
    return QUOTA_PROPFIND_XML_BODY;
}

function collectOkPropElements(responseEl: Element): Element[] {
    const propstats: Element[] = findChildrenByLocalName(
        responseEl,
        "propstat"
    );
    const okPropEls: Element[] = [];
    for (const propstatEl of propstats) {
        const statusEl: Element | null = findChildByLocalName(
            propstatEl,
            "status"
        );
        const statusText: string = (statusEl?.textContent ?? "").trim();
        if (STATUS_OK_REGEX.test(statusText)) {
            const propEl: Element | null = findChildByLocalName(
                propstatEl,
                "prop"
            );
            if (propEl !== null) {
                okPropEls.push(propEl);
            }
        }
    }
    return okPropEls;
}

function extractPropValues(
    propElements: ReadonlyArray<Element>
): ExtractedPropValues {
    let etag: string = "";
    let isDirectory: boolean = false;
    let isWeakEtag: boolean = false;
    let rawLastModified: string = "";
    let rawSize: string = "";

    for (const propEl of propElements) {
        const children: HTMLCollection = propEl.children;
        for (let i: number = 0; i < children.length; i += 1) {
            const child: Element | undefined = children[i];
            if (child === undefined) {
                continue;
            }
            const name: string = getElementLocalName(child);
            if (name === "resourcetype") {
                if (
                    !isDirectory &&
                    findChildByLocalName(child, "collection") !== null
                ) {
                    isDirectory = true;
                }
            } else if (name === "getetag") {
                if (etag === "") {
                    const rawEtagText: string = (child.textContent ?? "").trim();
                    const normalized: string = util.normalizeEtag(rawEtagText);
                    if (normalized !== "") {
                        etag = normalized;
                        isWeakEtag =
                            rawEtagText.startsWith("W/") ||
                            rawEtagText.startsWith("w/");
                    }
                }
            } else if (name === "getlastmodified") {
                if (rawLastModified === "") {
                    const text: string = (child.textContent ?? "").trim();
                    if (text !== "") {
                        rawLastModified = text;
                    }
                }
            } else if (name === "getcontentlength") {
                if (rawSize === "") {
                    const text: string = (child.textContent ?? "").trim();
                    if (text !== "") {
                        rawSize = text;
                    }
                }
            }
        }
    }
    return { etag, isDirectory, isWeakEtag, rawLastModified, rawSize };
}

function extractQuotaValues(
    propElements: ReadonlyArray<Element>
): ExtractedQuotaValues {
    let rawAvailable: string = "";
    let rawUsed: string = "";

    for (const propEl of propElements) {
        const children: HTMLCollection = propEl.children;
        for (let i: number = 0; i < children.length; i += 1) {
            const child: Element | undefined = children[i];
            if (child === undefined) {
                continue;
            }
            const name: string = getElementLocalName(child);
            if (name === "quota-available-bytes" && rawAvailable === "") {
                rawAvailable = (child.textContent ?? "").trim();
            } else if (name === "quota-used-bytes" && rawUsed === "") {
                rawUsed = (child.textContent ?? "").trim();
            }
        }
    }
    return { rawAvailable, rawUsed };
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
        responses: findChildrenByLocalName(doc, "response"),
        scope
    };
}

function findChildByLocalName(
    parent: Document | Element,
    localName: string
): Element | null {
    const targetLower: string = localName.toLowerCase();
    let children: HTMLCollection = parent.children;
    if ("documentElement" in parent) {
        const root: Element | null = parent.documentElement;
        if (root === null) {
            return null;
        }
        if (getElementLocalName(root) === targetLower) {
            return root;
        }
        children = root.children;
    }

    for (let i: number = 0; i < children.length; i += 1) {
        const element: Element | undefined = children[i];
        if (
            element !== undefined &&
            getElementLocalName(element) === targetLower
        ) {
            return element;
        }
    }
    return null;
}

function findChildrenByLocalName(
    parent: Document | Element,
    localName: string
): Element[] {
    const targetLower: string = localName.toLowerCase();
    const matched: Element[] = [];
    let children: HTMLCollection = parent.children;
    if ("documentElement" in parent) {
        const root: Element | null = parent.documentElement;
        if (root === null) {
            return matched;
        }
        if (getElementLocalName(root) === targetLower) {
            matched.push(root);
            return matched;
        }
        children = root.children;
    }

    for (let i: number = 0; i < children.length; i += 1) {
        const element: Element | undefined = children[i];
        if (
            element !== undefined &&
            getElementLocalName(element) === targetLower
        ) {
            matched.push(element);
        }
    }
    return matched;
}

function findParserError(doc: Document): Element | null {
    const direct: Element | undefined =
        doc.getElementsByTagName("parsererror")[0];
    if (direct !== undefined) {
        return direct;
    }
    if (typeof doc.getElementsByTagNameNS === "function") {
        const namespaced: Element | undefined = doc.getElementsByTagNameNS(
            "*",
            "parsererror"
        )[0];
        if (namespaced !== undefined) {
            return namespaced;
        }
    }
    return null;
}

function getElementLocalName(element: Element): string {
    const rawTag: string = (element.localName || element.tagName).toLowerCase();
    const colonIndex: number = rawTag.indexOf(":");
    return colonIndex === -1 ? rawTag : rawTag.slice(colonIndex + 1);
}

function hasCollectionResourceType(
    propElements: ReadonlyArray<Element>
): boolean {
    for (const propEl of propElements) {
        const children: HTMLCollection = propEl.children;
        for (let i: number = 0; i < children.length; i += 1) {
            const child: Element | undefined = children[i];
            if (
                child !== undefined &&
                getElementLocalName(child) === "resourcetype" &&
                findChildByLocalName(child, "collection") !== null
            ) {
                return true;
            }
        }
    }
    return false;
}

export function inspectRemoteDirectoryEmpty(
    xmlText: string,
    username: string,
    remoteBaseDir: string,
    queriedDirPath: string,
    expectedOrigin?: string
): RemoteDirectoryEmptyCheck {
    const prepared: PreparedDirectoryMultiStatus = prepareDirectoryMultiStatus(
        xmlText,
        username,
        remoteBaseDir,
        queriedDirPath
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
                ? parseResponseElementDetailed(
                      responseEl,
                      prepared.scope,
                      expectedOrigin
                  )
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
        xmlText,
        username,
        remoteBaseDir,
        queriedDirPath,
        expectedOrigin
    ).isEmpty;
}

export function isRemoteDirectoryEmptyWithScope(
    xmlText: string,
    scope: ParsedWebDavScope | null,
    queriedDirPath: string,
    expectedOrigin?: string
): boolean {
    return inspectRemoteDirectoryEmptyWithScope(
        xmlText,
        scope,
        queriedDirPath,
        expectedOrigin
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
        xmlText,
        username,
        remoteBaseDir,
        queriedDirPath,
        options
    ).items;
}

export function parseMultiStatusWithScope(
    xmlText: string,
    scope: ParsedWebDavScope | null,
    queriedDirPath: string = "",
    options?: MultiStatusParseOptions
): RemoteItem[] {
    return parseMultiStatusWithSelfWithScope(
        xmlText,
        scope,
        queriedDirPath,
        options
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
        xmlText,
        username,
        remoteBaseDir,
        queriedDirPath
    );
    return parseMultiStatusWithSelfPrepared(prepared, options);
}

function parseMultiStatusWithSelfPrepared(
    prepared: PreparedDirectoryMultiStatus,
    options?: MultiStatusParseOptions
): MultiStatusResult {
    const { lowerQueriedDir, normalizedQueriedDir, responses, scope } =
        prepared;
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
                      responseEl,
                      scope,
                      options?.expectedOrigin,
                      options?.extractTargetProps
                  )
                : null;
        if (parsed === null) {
            if (
                scope !== null &&
                stagedTracker !== null &&
                seenSkippedLower !== null
            ) {
                recordInvalidResponseWarning(
                    responseEl,
                    scope,
                    normalizedQueriedDir,
                    stagedTracker,
                    seenSkippedLower,
                    stagedWarnings,
                    options
                );
            }
            continue;
        }
        const lowerParsedPath: string = parsed.path.toLowerCase();
        if (
            parsed.path === normalizedQueriedDir ||
            lowerParsedPath === lowerQueriedDir
        ) {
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

function parseQuotaInteger(raw: string): number | null {
    if (raw === "" || !SIGNED_INT_REGEX.test(raw) || raw.startsWith("-")) {
        return null;
    }
    const digits: string = raw.startsWith("+") ? raw.slice(1) : raw;
    const parsed: number = Number.parseInt(digits, 10);
    if (!Number.isFinite(parsed) || parsed < 0) {
        return null;
    }
    if (!Number.isSafeInteger(parsed)) {
        return Number.MAX_SAFE_INTEGER;
    }
    return parsed;
}

export function parseQuotaResponse(
    xmlText: string,
    scope?: ParsedWebDavScope | null,
    expectedOrigin?: string
): RemoteQuotaInfo | null {
    const doc: Document = parseXmlDocument(xmlText);
    const responses: Element[] = findChildrenByLocalName(doc, "response");
    const responseEl: Element | null = selectQuotaResponseElement(
        responses,
        scope,
        expectedOrigin
    );
    if (responseEl === null) {
        return null;
    }
    const okPropEls: Element[] = collectOkPropElements(responseEl);
    if (okPropEls.length === 0) {
        return null;
    }
    const extracted: ExtractedQuotaValues = extractQuotaValues(okPropEls);
    const availableBytes: number | null = parseQuotaInteger(
        extracted.rawAvailable
    );
    const usedBytes: number | null = parseQuotaInteger(extracted.rawUsed);
    if (availableBytes === null && usedBytes === null) {
        return null;
    }
    return { availableBytes, usedBytes };
}

function parseResponseElementDetailed(
    responseEl: Element,
    scope: ParsedWebDavScope,
    expectedOrigin?: string,
    extractTargetProps?: TargetRemotePropsExtractor
): ParsedSingleStatResult | null {
    const hrefEl: Element | null = findChildByLocalName(responseEl, "href");
    if (hrefEl === null || hrefEl.textContent === null) {
        return null;
    }

    const href: string = hrefEl.textContent.trim();
    const decodedPath: string | null = util.decodeWebDavHrefWithScope(
        href,
        scope,
        expectedOrigin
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
            responseEl,
            scope,
            expectedOrigin,
            extractTargetProps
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
        xmlText,
        username,
        remoteBaseDir,
        targetPath,
        expectedOrigin,
        extractTargetProps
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
    const responses: Element[] = findChildrenByLocalName(doc, "response");

    for (const responseEl of responses) {
        const parsed: ParsedSingleStatResult | null =
            parseResponseElementDetailed(
                responseEl,
                scope,
                expectedOrigin,
                extractTargetProps
            );
        if (
            parsed !== null &&
            parsed.item !== null &&
            (parsed.item.path === normalizedTarget ||
                parsed.item.path.toLowerCase() === lowerTarget)
        ) {
            return parsed;
        }
    }
    return { isWeakEtag: false, item: null };
}

export function parseSingleStatWithScope(
    xmlText: string,
    scope: ParsedWebDavScope | null,
    targetPath: string,
    expectedOrigin?: string,
    extractTargetProps?: TargetRemotePropsExtractor
): RemoteItem | null {
    return parseSingleStatDetailedWithScope(
        xmlText,
        scope,
        targetPath,
        expectedOrigin,
        extractTargetProps
    ).item;
}

function parseXmlDocument(xmlText: string): Document {
    if (xmlText.length > MAX_XML_BODY_LENGTH) {
        throw new Error(
            `Invalid WebDAV XML response: payload exceeds maximum length (${MAX_XML_BODY_LENGTH} characters)`
        );
    }
    if (xmlText.trim() === "") {
        throw new Error("Invalid WebDAV XML response: empty body");
    }
    if (DTD_OR_ENTITY_REGEX.test(xmlText)) {
        throw new Error(
            "Invalid WebDAV XML response: DTD and ENTITY declarations are forbidden"
        );
    }

    const parser: DOMParser = new DOMParser();
    const doc: Document = parser.parseFromString(xmlText, "application/xml");
    const parserError: Element | null = findParserError(doc);
    if (parserError !== null) {
        const rawError: string = (
            parserError.textContent ?? "parse error"
        ).trim();
        const boundedError: string =
            rawError.length > MAX_PARSER_ERROR_LENGTH
                ? `${rawError.slice(0, MAX_PARSER_ERROR_LENGTH)}...`
                : rawError;
        throw new Error(
            `Invalid WebDAV XML response: ${redactSensitiveText(boundedError)}`
        );
    }

    const rootEl: Element | null = doc.documentElement;
    if (rootEl === null || getElementLocalName(rootEl) !== "multistatus") {
        throw new Error(
            "Invalid WebDAV XML response: missing multistatus root element"
        );
    }

    return doc;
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
        username,
        remoteBaseDir
    );
    return finalizeDirectoryMultiStatus(doc, scope, queriedDirPath);
}

function prepareDirectoryMultiStatusWithScope(
    xmlText: string,
    scope: ParsedWebDavScope | null,
    queriedDirPath: string
): PreparedDirectoryMultiStatus {
    return finalizeDirectoryMultiStatus(parseXmlDocument(xmlText), scope, queriedDirPath);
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
    const hrefEl: Element | null = findChildByLocalName(responseEl, "href");
    if (hrefEl === null || hrefEl.textContent === null) {
        return;
    }
    const okPropEls: Element[] = collectOkPropElements(responseEl);
    if (okPropEls.length === 0) {
        return;
    }
    const href: string = hrefEl.textContent.trim();
    const rawRelPath: string | null = util.inspectInvalidWebDavHrefWithScope(
        href,
        scope,
        normalizedQueriedDir,
        options?.expectedOrigin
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
    seenSkippedLower.add(lowerSkipped);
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
    stagedWarnings?.push({
        isDirectory,
        kind: "warning",
        message: msg
    });
}

function selectQuotaResponseElement(
    responses: ReadonlyArray<Element>,
    scope: ParsedWebDavScope | null | undefined,
    expectedOrigin?: string
): Element | null {
    if (scope === undefined) {
        return responses[0] ?? null;
    }
    if (scope === null) {
        return null;
    }
    for (const responseEl of responses) {
        const hrefEl: Element | null = findChildByLocalName(responseEl, "href");
        if (hrefEl === null || hrefEl.textContent === null) {
            continue;
        }
        const decodedPath: string | null = util.decodeWebDavHrefWithScope(
            hrefEl.textContent.trim(),
            scope,
            expectedOrigin
        );
        if (decodedPath === "") {
            return responseEl;
        }
    }
    return null;
}
