import { redactSensitiveText } from "../log";
import { util } from "../utilities";

export const DAV_NAMESPACE_URI: string = "DAV:";
export const MAX_MULTISTATUS_RESPONSES: number = util.MAX_WALK_ITEMS + 1;
export const MAX_XML_BODY_LENGTH: number = 10 * 1024 * 1024;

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
const STATUS_OK_REGEX: RegExp = /^HTTP\/\d+(?:\.\d+)?\s+200(?:\s|$)/i;
const WHITESPACE_CHAR_REGEX: RegExp = /\s/;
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

export function collectOkPropElements(responseEl: Element): Element[] {
    const propstats: Element[] = findChildrenDavElements(
        responseEl,
        "propstat"
    );
    const okPropEls: Element[] = [];
    for (const propstatEl of propstats) {
        const statusEl: Element | null = findChildDavElement(
            propstatEl,
            "status"
        );
        const statusText: string = (statusEl?.textContent ?? "").trim();
        if (STATUS_OK_REGEX.test(statusText)) {
            const propEl: Element | null = findChildDavElement(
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

export function findChildDavElement(
    parent: Element,
    localName: string
): Element | null {
    const targetLower: string = localName.toLowerCase();
    const children: HTMLCollection = parent.children;
    for (let i: number = 0; i < children.length; i += 1) {
        const element: Element | undefined = children[i];
        if (element !== undefined && isDavElement(element, targetLower)) {
            return element;
        }
    }
    return null;
}

export function findChildrenDavElements(
    parent: Element,
    localName: string,
    maxCount?: number
): Element[] {
    const targetLower: string = localName.toLowerCase();
    const matched: Element[] = [];
    const children: HTMLCollection = parent.children;
    for (let i: number = 0; i < children.length; i += 1) {
        const element: Element | undefined = children[i];
        if (element !== undefined && isDavElement(element, targetLower)) {
            if (maxCount !== undefined && matched.length >= maxCount) {
                throw new Error(
                    `Invalid WebDAV XML response: response count exceeds maximum limit (${maxCount})`
                );
            }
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
    const rootEl: Element | null = doc.documentElement;
    if (rootEl !== null && isDavElement(rootEl, "multistatus")) {
        return null;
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

export function getElementLocalName(element: Element): string {
    const rawTag: string = (element.localName || element.tagName).toLowerCase();
    const colonIndex: number = rawTag.indexOf(":");
    return colonIndex === -1 ? rawTag : rawTag.slice(colonIndex + 1);
}

export function getMultistatusResponses(doc: Document): Element[] {
    const rootEl: Element | null = doc.documentElement;
    if (rootEl === null || !isDavElement(rootEl, "multistatus")) {
        throw new Error(
            "Invalid WebDAV XML response: missing multistatus root element"
        );
    }
    return findChildrenDavElements(
        rootEl,
        "response",
        MAX_MULTISTATUS_RESPONSES
    );
}

export function hasCollectionResourceType(
    propElements: ReadonlyArray<Element>
): boolean {
    for (const propEl of propElements) {
        const children: HTMLCollection = propEl.children;
        for (let i: number = 0; i < children.length; i += 1) {
            const child: Element | undefined = children[i];
            if (child !== undefined && isCollectionResourceTypeElement(child)) {
                return true;
            }
        }
    }
    return false;
}

export function isCollectionResourceTypeElement(element: Element): boolean {
    return (
        isDavElement(element, "resourcetype") &&
        findChildDavElement(element, "collection") !== null
    );
}

export function isDavElement(element: Element, localName?: string): boolean {
    if (element.namespaceURI !== DAV_NAMESPACE_URI) {
        return false;
    }
    return (
        localName === undefined || getElementLocalName(element) === localName
    );
}

export function isWhitespaceOnly(text: string): boolean {
    for (let i: number = 0; i < text.length; i += 1) {
        const code: number = text.charCodeAt(i);
        if (
            code === 0x20 ||
            code === 0x09 ||
            code === 0x0a ||
            code === 0x0d ||
            code === 0x0b ||
            code === 0x0c
        ) {
            continue;
        }
        if (code < 0x80 || !WHITESPACE_CHAR_REGEX.test(text.charAt(i))) {
            return false;
        }
    }
    return true;
}

export function parseXmlDocument(xmlText: string): Document {
    if (xmlText.length > MAX_XML_BODY_LENGTH) {
        throw new Error(
            `Invalid WebDAV XML response: payload exceeds maximum length (${MAX_XML_BODY_LENGTH} characters)`
        );
    }
    if (isWhitespaceOnly(xmlText)) {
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
    if (rootEl === null || !isDavElement(rootEl, "multistatus")) {
        throw new Error(
            "Invalid WebDAV XML response: missing multistatus root element"
        );
    }

    return doc;
}
