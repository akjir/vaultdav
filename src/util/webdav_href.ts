import {
    DOTS_ONLY_REGEX,
    hasControlChars,
    isExplicitRootPath,
    isInvalidPathSegment,
    normalizeVaultPath
} from "./paths";
import {
    decodeUriSegment,
    decodeWebDavPrefixSegment,
    extractRawUrlPathname,
    HTTP_OR_HTTPS_PROTOCOL_REGEX,
    normalizeServerUrl,
    normalizeUsername,
    parsePrefixRootSegments,
    QUERY_OR_HASH_REGEX
} from "./webdav_url";

export interface NextcloudWebDavScope {
    readonly baseSegments: ReadonlyArray<string>;
    readonly baseSegmentsLower: ReadonlyArray<string>;
    readonly kind: "nextcloud";
    readonly normalizedBase: string;
    readonly normalizedUser: string;
    readonly normalizedUserLower: string;
    readonly prefixSegments?: ReadonlyArray<string>;
}

export type ParsedWebDavScope = NextcloudWebDavScope | PrefixWebDavScope;

export interface PrefixWebDavScope {
    readonly baseSegments: ReadonlyArray<string>;
    readonly baseSegmentsLower: ReadonlyArray<string>;
    readonly kind: "prefix";
    readonly normalizedBase: string;
    readonly rootSegments: ReadonlyArray<string>;
}

const NEXTCLOUD_ALT_ENDPOINTS_LOWER: ReadonlySet<string> = new Set<string>([
    "index.php",
    "public.php",
    "status.php"
]);
const URI_SCHEME_REGEX: RegExp = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

export function createPrefixWebDavScope(
    rootUrl: string,
    remoteBaseDir: string
): PrefixWebDavScope | null {
    const trimmedRoot: string = hasControlChars(rootUrl) ? "" : rootUrl.trim();
    if (
        trimmedRoot === "" ||
        trimmedRoot.includes("\\") ||
        !HTTP_OR_HTTPS_PROTOCOL_REGEX.test(trimmedRoot)
    ) {
        return null;
    }
    let normalizedRoot: string = "";
    try {
        normalizedRoot = normalizeServerUrl(trimmedRoot, "WebDAV server");
    } catch {
        return null;
    }
    const rootSegments: string[] | null = parsePrefixRootSegments(
        extractRawUrlPathname(normalizedRoot)
    );
    const parsedBase =
        rootSegments !== null ? parseScopeBase(remoteBaseDir) : null;
    if (rootSegments === null || parsedBase === null) {
        return null;
    }
    return { ...parsedBase, kind: "prefix", rootSegments };
}

export function createWebDavScope(
    username: string,
    remoteBaseDir: string,
    prefixSegments?: ReadonlyArray<string>
): NextcloudWebDavScope | null {
    const normalizedUser: string | null = normalizeUsername(username);
    const parsedBase =
        normalizedUser !== null ? parseScopeBase(remoteBaseDir) : null;
    if (normalizedUser === null || parsedBase === null) {
        return null;
    }
    if (prefixSegments === undefined) {
        return {
            ...parsedBase,
            kind: "nextcloud",
            normalizedUser,
            normalizedUserLower: normalizedUser.toLowerCase()
        };
    }
    const normalizedPrefix: ReadonlyArray<string> | null =
        normalizePrefixSegments(prefixSegments);
    if (normalizedPrefix === null) {
        return null;
    }
    return {
        ...parsedBase,
        kind: "nextcloud",
        normalizedUser,
        normalizedUserLower: normalizedUser.toLowerCase(),
        prefixSegments: normalizedPrefix
    };
}

export function decodeWebDavHref(
    href: string,
    username: string,
    remoteBaseDir: string,
    expectedOrigin?: string
): string | null {
    const scope: ParsedWebDavScope | null = createWebDavScope(
        username,
        remoteBaseDir
    );
    if (scope === null) {
        return null;
    }
    return decodeWebDavHrefWithScope(href, scope, expectedOrigin);
}

export function decodeWebDavHrefWithScope(
    href: string,
    scope: ParsedWebDavScope,
    expectedOrigin?: string
): string | null {
    const rawPathname: string | null = extractWebDavHrefPathname(
        href,
        true,
        expectedOrigin
    );
    if (rawPathname === null) {
        return null;
    }
    const decodedSegments: string[] | null =
        parsePrefixRootSegments(rawPathname);
    if (decodedSegments === null) {
        return null;
    }
    const baseStart: number = locateScopeBaseStart(
        decodedSegments,
        scope,
        identitySegment
    );
    if (baseStart === -1) {
        return null;
    }
    const relStart: number = baseStart + scope.baseSegments.length;
    if (decodedSegments.length === relStart) {
        return "";
    }
    return decodedSegments.slice(relStart).join("/");
}

function extractWebDavHrefPathname(
    href: string,
    rejectControlChars: boolean,
    expectedOrigin?: string
): string | null {
    if (rejectControlChars && hasControlChars(href)) {
        return null;
    }
    let rawPathname: string = href.trim();
    if (
        rawPathname === "" ||
        rawPathname.startsWith("//") ||
        rawPathname.includes("\\")
    ) {
        return null;
    }
    if (URI_SCHEME_REGEX.test(rawPathname)) {
        if (!HTTP_OR_HTTPS_PROTOCOL_REGEX.test(rawPathname)) {
            return null;
        }
        try {
            const schemeIdx: number = rawPathname.indexOf("://");
            if (schemeIdx === -1) {
                return null;
            }
            const afterScheme: string = rawPathname.slice(schemeIdx + 3);
            const slashIdx: number = afterScheme.indexOf("/");
            if (slashIdx === 0 || afterScheme === "") {
                return null;
            }
            const rawAuthority: string =
                slashIdx === -1 ? afterScheme : afterScheme.slice(0, slashIdx);
            if (
                hasControlChars(rawAuthority) ||
                rawAuthority.includes("@") ||
                QUERY_OR_HASH_REGEX.test(rawAuthority)
            ) {
                return null;
            }
            const parsedUrl: URL = new URL(rawPathname);
            if (
                parsedUrl.username !== "" ||
                parsedUrl.password !== "" ||
                parsedUrl.search !== "" ||
                parsedUrl.hash !== "" ||
                (expectedOrigin !== undefined &&
                    expectedOrigin !== "" &&
                    parsedUrl.origin.toLowerCase() !==
                        expectedOrigin.toLowerCase())
            ) {
                return null;
            }
            rawPathname = slashIdx === -1 ? "/" : afterScheme.slice(slashIdx);
        } catch {
            return null;
        }
    } else if (!rawPathname.startsWith("/")) {
        return null;
    }
    if (QUERY_OR_HASH_REGEX.test(rawPathname)) {
        return null;
    }
    return rawPathname;
}

function identitySegment(segment: string): string {
    return segment;
}

export function inspectInvalidWebDavHref(
    href: string,
    username: string,
    remoteBaseDir: string,
    queriedDirPath: string,
    expectedOrigin?: string
): string | null {
    const scope: ParsedWebDavScope | null = createWebDavScope(
        username,
        remoteBaseDir
    );
    if (scope === null) {
        return null;
    }
    return inspectInvalidWebDavHrefWithScope(
        href,
        scope,
        queriedDirPath,
        expectedOrigin
    );
}

export function inspectInvalidWebDavHrefWithScope(
    href: string,
    scope: ParsedWebDavScope,
    queriedDirPath: string,
    expectedOrigin?: string
): string | null {
    if (decodeWebDavHrefWithScope(href, scope, expectedOrigin) !== null) {
        return null;
    }
    const normalizedQueriedDir: string = normalizeVaultPath(queriedDirPath);
    if (normalizedQueriedDir === "" && !isExplicitRootPath(queriedDirPath)) {
        return null;
    }
    const rawPathname: string | null = extractWebDavHrefPathname(
        href,
        false,
        expectedOrigin
    );
    if (rawPathname === null) {
        return null;
    }

    const rawParts: string[] = [];
    for (const part of rawPathname.split("/")) {
        if (part === "") {
            continue;
        }
        const trimmedPart: string = part.trim();
        if (trimmedPart === "." || trimmedPart === "..") {
            return null;
        }
        const decodedCheck: string | null = decodeUriSegment(part);
        if (decodedCheck !== null) {
            const trimmedDecoded: string = decodedCheck.trim();
            if (trimmedDecoded === "." || trimmedDecoded === "..") {
                return null;
            }
        }
        rawParts.push(part);
    }

    const baseStart: number = locateScopeBaseStart(
        rawParts,
        scope,
        decodeWebDavPrefixSegment
    );
    if (baseStart === -1) {
        return null;
    }

    const queriedSegments: string[] =
        normalizedQueriedDir === "" ? [] : normalizedQueriedDir.split("/");
    const rawRelativeParts: string[] = rawParts.slice(
        baseStart + scope.baseSegments.length
    );
    if (rawRelativeParts.length !== queriedSegments.length + 1) {
        return null;
    }

    const relativeSegments: string[] = [];
    for (let i: number = 0; i < queriedSegments.length; i += 1) {
        const decodedParent: string | null = decodeWebDavPrefixSegment(
            rawRelativeParts[i] ?? ""
        );
        const expectedParent: string = queriedSegments[i] ?? "";
        if (
            decodedParent === null ||
            (decodedParent !== expectedParent &&
                decodedParent.toLowerCase() !== expectedParent.toLowerCase())
        ) {
            return null;
        }
        relativeSegments.push(decodedParent);
    }

    const childRaw: string = rawRelativeParts[queriedSegments.length] ?? "";
    const decodedChild: string | null = decodeUriSegment(childRaw);
    const hasRawSeparator: boolean =
        decodedChild !== null &&
        (decodedChild.includes("/") || decodedChild.includes("\\"));
    const childSegment: string =
        decodedChild === null || hasRawSeparator
            ? childRaw
            : decodedChild.normalize("NFC");
    const isChildInvalid: boolean =
        decodedChild === null ||
        hasRawSeparator ||
        hasControlChars(decodedChild) ||
        DOTS_ONLY_REGEX.test(childRaw.trim()) ||
        isInvalidPathSegment(childSegment);
    if (!isChildInvalid) {
        return null;
    }
    relativeSegments.push(childSegment);
    return relativeSegments.join("/");
}

function locateNextcloudDavIndex(
    parts: ReadonlyArray<string>,
    scope: NextcloudWebDavScope,
    resolvePart: (part: string) => string | null
): number {
    if (
        scope.prefixSegments !== undefined &&
        scope.prefixSegments.length > 0
    ) {
        const prefixLen: number = scope.prefixSegments.length;
        if (parts.length < prefixLen + 4 + scope.baseSegments.length) {
            return -1;
        }
        for (let i: number = 0; i < prefixLen; i += 1) {
            const decodedPrefix: string | null = resolvePart(parts[i] ?? "");
            if (
                decodedPrefix === null ||
                decodedPrefix !== scope.prefixSegments[i]
            ) {
                return -1;
            }
        }
        const endpointSeg: string | null = resolvePart(parts[prefixLen] ?? "");
        return endpointSeg?.toLowerCase() === "remote.php" ? prefixLen : -1;
    }

    for (let i: number = 0; i < parts.length; i += 1) {
        const decoded: string | null = resolvePart(parts[i] ?? "");
        if (decoded === null) {
            return -1;
        }
        const lower: string = decoded.toLowerCase();
        if (NEXTCLOUD_ALT_ENDPOINTS_LOWER.has(lower)) {
            return -1;
        }
        if (lower === "remote.php") {
            return i;
        }
    }
    return -1;
}

function locateScopeBaseStart(
    parts: ReadonlyArray<string>,
    scope: ParsedWebDavScope,
    resolvePart: (part: string) => string | null
): number {
    if (scope.kind === "prefix") {
        if (
            parts.length <
            scope.rootSegments.length + scope.baseSegments.length
        ) {
            return -1;
        }
        for (let i: number = 0; i < scope.rootSegments.length; i += 1) {
            const decodedRoot: string | null = resolvePart(parts[i] ?? "");
            if (decodedRoot === null || decodedRoot !== scope.rootSegments[i]) {
                return -1;
            }
        }
        const baseStart: number = scope.rootSegments.length;
        return matchesScopeBaseSegments(parts, baseStart, scope, resolvePart)
            ? baseStart
            : -1;
    }

    const davIndex: number = locateNextcloudDavIndex(parts, scope, resolvePart);
    if (davIndex === -1 || parts.length < davIndex + 4) {
        return -1;
    }
    const davSeg: string | null = resolvePart(parts[davIndex + 1] ?? "");
    const filesSeg: string | null = resolvePart(parts[davIndex + 2] ?? "");
    const userSeg: string | null = resolvePart(parts[davIndex + 3] ?? "");
    if (
        davSeg?.toLowerCase() !== "dav" ||
        filesSeg?.toLowerCase() !== "files" ||
        userSeg === null ||
        (userSeg !== scope.normalizedUser &&
            userSeg.toLowerCase() !== scope.normalizedUserLower)
    ) {
        return -1;
    }

    const baseStart: number = davIndex + 4;
    if (parts.length < baseStart + scope.baseSegments.length) {
        return -1;
    }
    return matchesScopeBaseSegments(parts, baseStart, scope, resolvePart)
        ? baseStart
        : -1;
}

function matchesScopeBaseSegments(
    parts: ReadonlyArray<string>,
    baseStart: number,
    scope: ParsedWebDavScope,
    resolvePart: (part: string) => string | null
): boolean {
    for (let i: number = 0; i < scope.baseSegments.length; i += 1) {
        const decodedBase: string | null = resolvePart(
            parts[baseStart + i] ?? ""
        );
        const expectedBase: string = scope.baseSegments[i] ?? "";
        const expectedBaseLower: string = scope.baseSegmentsLower[i] ?? "";
        if (
            decodedBase === null ||
            (decodedBase !== expectedBase &&
                decodedBase.toLowerCase() !== expectedBaseLower)
        ) {
            return false;
        }
    }
    return true;
}

function normalizePrefixSegments(
    prefixSegments: ReadonlyArray<string>
): ReadonlyArray<string> | null {
    const normalized: string[] = [];
    for (const segment of prefixSegments) {
        if (
            typeof segment !== "string" ||
            segment.includes("/") ||
            segment.includes("\\")
        ) {
            return null;
        }
        let isAsciiOnly: boolean = true;
        for (let i: number = 0; i < segment.length; i += 1) {
            const code: number = segment.charCodeAt(i);
            if (code <= 0x1f || code === 0x7f) {
                return null;
            }
            if (code > 0x7e) {
                isAsciiOnly = false;
            }
        }
        const nfcSegment: string = isAsciiOnly
            ? segment
            : segment.normalize("NFC");
        if (isInvalidPathSegment(nfcSegment)) {
            return null;
        }
        normalized.push(nfcSegment);
    }
    return Object.freeze(normalized);
}

function parseScopeBase(remoteBaseDir: string): {
    baseSegments: string[];
    baseSegmentsLower: string[];
    normalizedBase: string;
} | null {
    const normalizedBase: string = normalizeVaultPath(remoteBaseDir);
    if (normalizedBase === "" && !isExplicitRootPath(remoteBaseDir)) {
        return null;
    }
    const baseSegments: string[] =
        normalizedBase === "" ? [] : normalizedBase.split("/");
    const baseSegmentsLower: string[] = baseSegments.map((seg: string) =>
        seg.toLowerCase()
    );
    return { baseSegments, baseSegmentsLower, normalizedBase };
}
