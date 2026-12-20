import type { RemoteQuotaInfo } from "../types";
import { type ParsedWebDavScope, util } from "../utilities";
import {
    collectOkPropElements,
    findChildDavElement,
    getElementLocalName,
    getMultistatusResponses,
    isDavElement,
    parseXmlDocument
} from "./xml_dom";

interface ExtractedQuotaValues {
    rawAvailable: string;
    rawUsed: string;
}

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

export function buildQuotaPropfindBody(): string {
    return QUOTA_PROPFIND_XML_BODY;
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
            if (child === undefined || !isDavElement(child)) {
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

function parseQuotaInteger(raw: string): number | null {
    if (raw === "" || !SIGNED_INT_REGEX.test(raw) || raw.startsWith("-")) {
        return null;
    }
    const digits: string = raw.startsWith("+") ? raw.slice(1) : raw;
    const parsed: number = Number.parseInt(digits, 10);
    if (Number.isNaN(parsed) || parsed < 0) {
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
    const responses: Element[] = getMultistatusResponses(doc);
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
        const hrefEl: Element | null = findChildDavElement(responseEl, "href");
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
