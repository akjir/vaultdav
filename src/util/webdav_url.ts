import {
    DOTS_ONLY_REGEX,
    FORBIDDEN_OBJECT_KEYS,
    hasControlChars,
    isExplicitRootPath,
    isInvalidPathSegment,
    normalizeVaultPath,
    TRAILING_DOT_OR_SPACE_REGEX,
    TRAILING_SLASHES_REGEX
} from "./paths";

export interface NextcloudWebDavScope {
    readonly baseSegments: ReadonlyArray<string>;
    readonly baseSegmentsLower: ReadonlyArray<string>;
    readonly kind: "nextcloud";
    readonly normalizedBase: string;
    readonly normalizedUser: string;
    readonly normalizedUserLower: string;
}

export type ParsedWebDavScope = NextcloudWebDavScope | PrefixWebDavScope;

export interface PrefixWebDavScope {
    readonly baseSegments: ReadonlyArray<string>;
    readonly baseSegmentsLower: ReadonlyArray<string>;
    readonly kind: "prefix";
    readonly normalizedBase: string;
    readonly rootSegments: ReadonlyArray<string>;
}

const BASE64_CHARS: string =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const EXPLICIT_SCHEME_REGEX: RegExp = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//;
const FORBIDDEN_BARE_SCHEMES_LOWER: ReadonlySet<string> = new Set<string>([
    "about",
    "blob",
    "data",
    "dav",
    "davs",
    "file",
    "ftp",
    "ftps",
    "http",
    "https",
    "javascript",
    "mailto",
    "smb",
    "ssh",
    "tel",
    "vbscript",
    "ws",
    "wss"
]);
const HTTP_OR_HTTPS_PROTOCOL_REGEX: RegExp = /^https?:\/\//i;
const NEXTCLOUD_ALT_ENDPOINTS_LOWER: ReadonlySet<string> = new Set<string>([
    "index.php",
    "public.php",
    "status.php"
]);
const PORT_DIGITS_REGEX: RegExp = /^\d{1,5}$/;
const QUERY_OR_HASH_REGEX: RegExp = /[?#]/;
const SCHEME_NAME_REGEX: RegExp = /^[a-zA-Z][a-zA-Z0-9+.-]*$/;
const URI_SCHEME_REGEX: RegExp = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const UTF8_ENCODER: TextEncoder = new TextEncoder();
const WHITESPACE_CHAR_REGEX: RegExp = /\s/;

function assertValidParsedServerUrl(
    parsedUrl: URL,
    serverLabel: string
): void {
    if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
        throw new Error(`${serverLabel} URL must use HTTP or HTTPS`);
    }
    if (parsedUrl.username !== "" || parsedUrl.password !== "") {
        throw new Error(
            `${serverLabel} URL must not contain embedded credentials`
        );
    }
    if (parsedUrl.search !== "" || parsedUrl.hash !== "") {
        throw new Error(
            `${serverLabel} URL must not contain query or hash parameters`
        );
    }
}

export function buildNextcloudWebDavBaseUrl(
    url: string,
    username: string,
    remoteBaseDir: string
): string {
    const normalizedUrl: string = normalizeServerUrl(url);
    const parsedUrl: URL = parseServerUrl(normalizedUrl);
    assertValidParsedServerUrl(parsedUrl, "Nextcloud server");
    const normalizedUser: string | null = normalizeUsername(username);
    if (normalizedUser === null) {
        throw new Error("Nextcloud username must not be empty or invalid");
    }
    const normalizedBaseDir: string = normalizeVaultPath(remoteBaseDir);
    if (normalizedBaseDir === "" && !isExplicitRootPath(remoteBaseDir)) {
        throw new Error("Invalid Nextcloud remoteBaseDir");
    }
    const encodedUser: string = encodeURIComponent(normalizedUser);
    const trimmedPathname: string = parsedUrl.pathname.replace(
        TRAILING_SLASHES_REGEX,
        ""
    );
    const lowerPathname: string = trimmedPathname.toLowerCase();
    const encodedBaseDir: string = encodeWebDavPath(normalizedBaseDir);
    const davFilesMarker: string = "/remote.php/dav/files";
    const davFilesWithSlash: string = `${davFilesMarker}/`;
    const davMarker: string = "/remote.php/dav";
    const davWithSlash: string = `${davMarker}/`;
    const webdavMarker: string = "/remote.php/webdav";
    const webdavWithSlash: string = `${webdavMarker}/`;
    const davFilesIndex: number = lowerPathname.indexOf(davFilesWithSlash);
    const davSlashIndex: number = lowerPathname.indexOf(davWithSlash);
    const webdavIndex: number = lowerPathname.indexOf(webdavWithSlash);

    let prefixPath: string = trimmedPathname;
    if (davFilesIndex !== -1) {
        prefixPath = trimmedPathname.slice(0, davFilesIndex);
    } else if (lowerPathname.endsWith(davFilesMarker)) {
        prefixPath = trimmedPathname.slice(0, -davFilesMarker.length);
    } else if (davSlashIndex !== -1) {
        prefixPath = trimmedPathname.slice(0, davSlashIndex);
    } else if (lowerPathname.endsWith(davMarker)) {
        prefixPath = trimmedPathname.slice(0, -davMarker.length);
    } else if (webdavIndex !== -1) {
        prefixPath = trimmedPathname.slice(0, webdavIndex);
    } else if (lowerPathname.endsWith(webdavMarker)) {
        prefixPath = trimmedPathname.slice(0, -webdavMarker.length);
    }

    const userRootUrl: string = `${parsedUrl.origin}${prefixPath}${davFilesWithSlash}${encodedUser}`;
    return encodedBaseDir === ""
        ? userRootUrl
        : `${userRootUrl}/${encodedBaseDir}`;
}

export function buildStandardWebDavBaseUrl(
    url: string,
    remoteBaseDir: string
): string {
    const serverLabel: string = "WebDAV server";
    const normalizedUrl: string = normalizeServerUrl(url, serverLabel);
    if (parsePrefixRootSegments(extractRawUrlPathname(normalizedUrl)) === null) {
        throw new Error(`Invalid ${serverLabel} URL`);
    }
    const parsedUrl: URL = parseServerUrl(normalizedUrl, serverLabel);
    assertValidParsedServerUrl(parsedUrl, serverLabel);
    const normalizedBaseDir: string = normalizeVaultPath(remoteBaseDir);
    if (normalizedBaseDir === "" && !isExplicitRootPath(remoteBaseDir)) {
        throw new Error("Invalid WebDAV remoteBaseDir");
    }
    const trimmedPathname: string = parsedUrl.pathname.replace(TRAILING_SLASHES_REGEX, "");
    const rootUrl: string = `${parsedUrl.origin}${trimmedPathname}`;
    const encodedBaseDir: string = encodeWebDavPath(normalizedBaseDir);
    return encodedBaseDir === "" ? rootUrl : `${rootUrl}/${encodedBaseDir}`;
}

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
    const parsedBase = rootSegments !== null ? parseScopeBase(remoteBaseDir) : null;
    if (rootSegments === null || parsedBase === null) {
        return null;
    }
    return { ...parsedBase, kind: "prefix", rootSegments };
}

export function createWebDavScope(
    username: string,
    remoteBaseDir: string
): NextcloudWebDavScope | null {
    const normalizedUser: string | null = normalizeUsername(username);
    const parsedBase = normalizedUser !== null ? parseScopeBase(remoteBaseDir) : null;
    if (normalizedUser === null || parsedBase === null) {
        return null;
    }
    return {
        ...parsedBase,
        kind: "nextcloud",
        normalizedUser,
        normalizedUserLower: normalizedUser.toLowerCase()
    };
}

function decodeUriSegment(part: string): string | null {
    try {
        return decodeURIComponent(part);
    } catch {
        return null;
    }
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

    const decodedSegments: string[] = [];
    for (const part of rawPathname.split("/")) {
        if (part === "") {
            continue;
        }
        if (DOTS_ONLY_REGEX.test(part.trim())) {
            return null;
        }
        const normalizedSegment: string | null = decodeWebDavPrefixSegment(part);
        if (normalizedSegment === null) {
            return null;
        }
        decodedSegments.push(normalizedSegment);
    }

    const baseStart: number = locateScopeBaseStart(
        decodedSegments,
        scope,
        (segment: string) => segment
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

function decodeWebDavPrefixSegment(part: string): string | null {
    const decoded: string | null = decodeUriSegment(part);
    if (
        decoded === null ||
        hasControlChars(decoded) ||
        decoded.includes("/") ||
        decoded.includes("\\")
    ) {
        return null;
    }
    const normalized: string = decoded.normalize("NFC");
    if (isInvalidPathSegment(normalized)) {
        return null;
    }
    return normalized;
}

export function encodeBasicAuth(username: string, appPassword: string): string {
    if (
        hasControlChars(username) ||
        hasControlChars(appPassword) ||
        username.includes(":")
    ) {
        throw new Error("Invalid HTTP Basic Auth credentials");
    }
    const bytes: Uint8Array = UTF8_ENCODER.encode(`${username}:${appPassword}`);
    let result: string = "";
    const len: number = bytes.length;

    for (let i: number = 0; i < len; i += 3) {
        const b0: number = bytes[i] ?? 0;
        const b1: number = i + 1 < len ? (bytes[i + 1] ?? 0) : 0;
        const b2: number = i + 2 < len ? (bytes[i + 2] ?? 0) : 0;

        const triplet: number = (b0 << 16) | (b1 << 8) | b2;
        result += BASE64_CHARS[(triplet >> 18) & 0x3f] ?? "";
        result += BASE64_CHARS[(triplet >> 12) & 0x3f] ?? "";
        result +=
            i + 1 < len ? (BASE64_CHARS[(triplet >> 6) & 0x3f] ?? "") : "=";
        result += i + 2 < len ? (BASE64_CHARS[triplet & 0x3f] ?? "") : "=";
    }

    return `Basic ${result}`;
}

export function encodeWebDavPath(path: string): string {
    const normalized: string = normalizeVaultPath(path);
    if (normalized === "") {
        return "";
    }
    return normalized
        .split("/")
        .map((segment: string) => encodeURIComponent(segment))
        .join("/");
}

function extractRawUrlPathname(normalizedUrl: string): string {
    const schemeSeparatorIndex: number = normalizedUrl.indexOf("://");
    const afterScheme: string =
        schemeSeparatorIndex !== -1
            ? normalizedUrl.slice(schemeSeparatorIndex + 3)
            : normalizedUrl;
    const slashIndex: number = afterScheme.indexOf("/");
    return slashIndex === -1 ? "" : afterScheme.slice(slashIndex);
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
            if (slashIdx <= 0) {
                return null;
            }
            const rawAuthority: string = afterScheme.slice(0, slashIdx);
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
            rawPathname = afterScheme.slice(slashIdx);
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

function findAuthorityEnd(value: string): number {
    let end: number = value.length;
    for (let i: number = 0; i < value.length; i += 1) {
        const ch: string = value.charAt(i);
        if (ch === "/" || ch === "?" || ch === "#") {
            end = i;
            break;
        }
    }
    return end;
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
    let davIndex: number = -1;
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
            davIndex = i;
            break;
        }
    }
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

export function normalizeEtag(rawEtag: string | null | undefined): string {
    if (rawEtag === undefined || rawEtag === null) {
        return "";
    }
    let cleaned: string = rawEtag.trim();
    if (cleaned.startsWith("W/") || cleaned.startsWith("w/")) {
        cleaned = cleaned.slice(2).trim();
    }
    if (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) {
        cleaned = cleaned.slice(1, -1);
    }
    return cleaned;
}

export function normalizeServerUrl(
    rawUrl: string,
    serverLabel: string = "Nextcloud server"
): string {
    if (hasControlChars(rawUrl)) {
        throw new Error(`Invalid ${serverLabel} URL`);
    }
    const trimmed: string = rawUrl.trim();
    if (
        trimmed === "" ||
        trimmed.includes("\\") ||
        trimmed.startsWith("/") ||
        trimmed.startsWith(":") ||
        WHITESPACE_CHAR_REGEX.test(trimmed)
    ) {
        throw new Error(`Invalid ${serverLabel} URL`);
    }

    const schemeMatch: RegExpExecArray | null =
        EXPLICIT_SCHEME_REGEX.exec(trimmed);
    let candidateUrl: string = "";
    let hadExplicitScheme: boolean = false;
    let hasExplicitPort: boolean = false;
    let rawBareHost: string = "";

    if (schemeMatch !== null) {
        const scheme: string = (schemeMatch[1] ?? "").toLowerCase();
        if (scheme !== "http" && scheme !== "https") {
            throw new Error(`${serverLabel} URL must use HTTP or HTTPS`);
        }
        const afterScheme: string = trimmed.slice(schemeMatch[0].length);
        if (
            afterScheme === "" ||
            afterScheme.startsWith("/") ||
            afterScheme.startsWith("?") ||
            afterScheme.startsWith("#")
        ) {
            throw new Error(`Invalid ${serverLabel} URL`);
        }
        candidateUrl = `${scheme}://${afterScheme}`;
        hadExplicitScheme = true;
    } else {
        const bareResult: {
            candidateUrl: string;
            hasExplicitPort: boolean;
            rawBareHost: string;
        } = resolveBareServerUrl(trimmed, serverLabel);
        candidateUrl = bareResult.candidateUrl;
        hasExplicitPort = bareResult.hasExplicitPort;
        rawBareHost = bareResult.rawBareHost;
    }

    const parsedUrl: URL = parseServerUrl(candidateUrl, serverLabel);
    if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
        throw new Error(`${serverLabel} URL must use HTTP or HTTPS`);
    }
    const schemeSeparatorIndex: number = candidateUrl.indexOf("://");
    const afterCandidateScheme: string =
        schemeSeparatorIndex !== -1
            ? candidateUrl.slice(schemeSeparatorIndex + 3)
            : candidateUrl;
    const candidateAuthority: string = afterCandidateScheme.slice(
        0,
        findAuthorityEnd(afterCandidateScheme)
    );
    if (
        parsedUrl.username !== "" ||
        parsedUrl.password !== "" ||
        candidateAuthority.includes("@")
    ) {
        throw new Error(
            `${serverLabel} URL must not contain embedded credentials`
        );
    }
    if (
        parsedUrl.search !== "" ||
        parsedUrl.hash !== "" ||
        QUERY_OR_HASH_REGEX.test(candidateUrl)
    ) {
        throw new Error(
            `${serverLabel} URL must not contain query or hash parameters`
        );
    }
    if (parsedUrl.port === "0" || candidateAuthority.endsWith(":")) {
        throw new Error(`Invalid ${serverLabel} URL`);
    }
    const hostname: string = parsedUrl.hostname.toLowerCase();
    if (
        hostname === "" ||
        hostname.startsWith(".") ||
        hostname.endsWith(".") ||
        hostname.includes("..")
    ) {
        throw new Error(`Invalid ${serverLabel} URL`);
    }
    if (!hadExplicitScheme && !rawBareHost.startsWith("[")) {
        const lowerBareHost: string = rawBareHost.toLowerCase();
        if (
            lowerBareHost === "" ||
            lowerBareHost.startsWith(".") ||
            lowerBareHost.endsWith(".") ||
            lowerBareHost.includes("..")
        ) {
            throw new Error(`Invalid ${serverLabel} URL`);
        }
        if (
            !hasExplicitPort &&
            lowerBareHost !== "localhost" &&
            !lowerBareHost.includes(".")
        ) {
            throw new Error(`Invalid ${serverLabel} URL`);
        }
    }
    return candidateUrl;
}

export function normalizeUsername(username: string): string | null {
    if (hasControlChars(username)) {
        return null;
    }
    const trimmed: string = username.normalize("NFC").trim();
    if (
        trimmed === "" ||
        DOTS_ONLY_REGEX.test(trimmed) ||
        TRAILING_DOT_OR_SPACE_REGEX.test(trimmed) ||
        trimmed.includes(":") ||
        trimmed.includes("/") ||
        trimmed.includes("\\") ||
        FORBIDDEN_OBJECT_KEYS.has(trimmed.toLowerCase())
    ) {
        return null;
    }
    return trimmed;
}

function parsePrefixRootSegments(rawPathname: string): string[] | null {
    if (hasControlChars(rawPathname) || rawPathname.includes("\\")) {
        return null;
    }
    const segments: string[] = [];
    for (const part of rawPathname.split("/")) {
        if (part === "") {
            continue;
        }
        if (DOTS_ONLY_REGEX.test(part.trim())) {
            return null;
        }
        const normalizedSegment: string | null =
            decodeWebDavPrefixSegment(part);
        if (normalizedSegment === null) {
            return null;
        }
        segments.push(normalizedSegment);
    }
    return segments;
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

function parseServerUrl(
    rawUrl: string,
    serverLabel: string = "Nextcloud server"
): URL {
    try {
        return new URL(rawUrl);
    } catch {
        throw new Error(`Invalid ${serverLabel} URL`);
    }
}

function resolveBareServerUrl(
    trimmed: string,
    serverLabel: string = "Nextcloud server"
): {
    candidateUrl: string;
    hasExplicitPort: boolean;
    rawBareHost: string;
} {
    const authorityEnd: number = findAuthorityEnd(trimmed);
    const authority: string = trimmed.slice(0, authorityEnd);
    if (authority === "") {
        throw new Error(`Invalid ${serverLabel} URL`);
    }
    if (authority.startsWith("[")) {
        return {
            candidateUrl: `https://${trimmed}`,
            hasExplicitPort: false,
            rawBareHost: authority
        };
    }
    const colonIndex: number = authority.indexOf(":");
    if (colonIndex === -1) {
        return {
            candidateUrl: `https://${trimmed}`,
            hasExplicitPort: false,
            rawBareHost: authority
        };
    }
    const beforeColon: string = authority.slice(0, colonIndex);
    const afterColon: string = authority.slice(colonIndex + 1);
    const beforeColonLower: string = beforeColon.toLowerCase();
    if (
        beforeColon === "" ||
        beforeColonLower === "http" ||
        beforeColonLower === "https"
    ) {
        throw new Error(`Invalid ${serverLabel} URL`);
    }
    if (FORBIDDEN_BARE_SCHEMES_LOWER.has(beforeColonLower)) {
        throw new Error(`${serverLabel} URL must use HTTP or HTTPS`);
    }
    if (PORT_DIGITS_REGEX.test(afterColon)) {
        const portNumber: number = Number.parseInt(afterColon, 10);
        if (portNumber < 1 || portNumber > 65535) {
            throw new Error(`Invalid ${serverLabel} URL`);
        }
        return {
            candidateUrl: `https://${trimmed}`,
            hasExplicitPort: true,
            rawBareHost: beforeColon
        };
    }
    if (afterColon.includes("@")) {
        throw new Error(
            `${serverLabel} URL must not contain embedded credentials`
        );
    }
    if (SCHEME_NAME_REGEX.test(beforeColon) && !beforeColon.includes(".")) {
        throw new Error(`${serverLabel} URL must use HTTP or HTTPS`);
    }
    throw new Error(`Invalid ${serverLabel} URL`);
}
