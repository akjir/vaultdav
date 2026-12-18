# Proposal 029: Modular WebDAV Target Architecture

- **Status:** Implemented
- **Date:** 2026-12-13
- **Scope:** `src/types.ts`, `src/util/webdav_url.ts`, `src/utilities.ts`, `src/webdav/http.ts`, `src/webdav/xml_parser.ts`, `src/webdav/transfers.ts`, `src/webdav/targets/types.ts`, `src/webdav/targets/webdav.ts`, `src/webdav/targets/nextcloud.ts`, `src/webdav/targets/registry.ts`, `src/webdav/client.ts`, `src/settings_schema.ts`, `src/settings_store.ts`, `src/settings.ts`, `src/sync/state.ts`, `src/sync/engine_helpers.ts`, `src/sync/transfers.ts`, `src/sync/plan_executor.ts`, `src/sync/targeted.ts`, `src/sync/engine.ts`, `src/main.ts`, `AGENTS.md`, `CHANGELOG.md`, `.agents/proposals/024-nextcloud-login-flow-v2.md`, `.agents/proposals/025-remote-folder-browser-and-quota.md`, `.agents/proposals/026-remote-rename-detection-oc-fileid.md`, `.agents/proposals/027-file-explorer-context-actions.md`, `tests/targets.test.ts`, `tests/utilities.test.ts`, `tests/xml_parser.test.ts`, `tests/client.test.ts`, `tests/state.test.ts`, `tests/engine.test.ts`, `tests/settings.test.ts`, `tests/main.test.ts`, `tests/obsidian_linter.test.ts`

## 1. Objective
VaultDAV currently embeds Nextcloud-specific URL layouts, headers, chunked upload endpoints, and recursive folder ETag assumptions directly inside generic WebDAV and sync modules, while several upcoming proposals add more Nextcloud-specific extensions. This proposal introduces a code-internal modular target architecture that separates standard RFC 4918 WebDAV behavior (`"webdav"`) from Nextcloud extensions (`"nextcloud"`) behind a typed capability and strategy registry. Internals behave as if `"nextcloud"` is the selected target (persisting `serverTarget: "nextcloud"` in `VaultDavSettings` on save with seamless legacy `data.json` hydration and zero user-facing UI changes), establishing a clean parallel pattern for standard WebDAV and any future WebDAV server target.

## 2. Technical Design

### 2.1. Core Target Types and Capability Model (`src/types.ts`, `src/webdav/targets/types.ts`)
- Add target identifiers and readonly capability types to `src/types.ts` (alphabetical order, zero external dependencies):
  ```typescript
  export type ChunkedUploadProtocol = "none" | "oc_chunking_v1";

  export type WebDavTargetId = "nextcloud" | "webdav";

  export interface WebDavTargetCapabilities {
      readonly chunkedUpload: ChunkedUploadProtocol;
      readonly etagFallbackHeaders: ReadonlyArray<string>;
      readonly fallbackOnMoveNotAllowed: boolean;
      readonly fallbackProbeBaseDirOnRootForbidden: boolean;
      readonly requiresUsernameInUrl: boolean;
      readonly supportsMtimeHeader: boolean;
      readonly supportsRangeDownload: boolean;
      readonly supportsRecursiveCollectionEtag: boolean;
  }
  ```
- Extend `VaultDavSettings` in `src/types.ts` with `serverTarget: WebDavTargetId` (alphabetical position between `resumeSyncCooldownSeconds` and `startupSyncDelaySeconds`, defaulting to `"nextcloud"`).
- Extend `WebDavClientConfig` in `src/types.ts` with optional `target?: WebDavTargetId` (defaults to `"nextcloud"` when omitted for full backward compatibility).
- Extend `SyncStateData` in `src/types.ts` with optional `remoteTargetId?: WebDavTargetId` (omitted from serialized JSON when equal to `"nextcloud"` so existing `v1` `sync-state.json` files stay byte-for-byte compatible).
- Define the internal target contract in `src/webdav/targets/types.ts` (type-only imports to preserve an acyclic DAG):
  ```typescript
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
      readonly capabilities: Readonly<WebDavTargetCapabilities>;
      readonly displayName: string;
      readonly emptyPasswordError: string;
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
  ```

### 2.2. Generalized URL Scope and Endpoint Resolution (`src/util/webdav_url.ts`, `src/utilities.ts`)
- Generalize `ParsedWebDavScope` into a strict discriminated union so `decodeWebDavHrefWithScope()` and `inspectInvalidWebDavHrefWithScope()` enforce identical security invariants across all targets without duplicating parser code:
  ```typescript
  export interface NextcloudWebDavScope {
      readonly baseSegments: ReadonlyArray<string>;
      readonly baseSegmentsLower: ReadonlyArray<string>;
      readonly kind: "nextcloud";
      readonly normalizedBase: string;
      readonly normalizedUser: string;
      readonly normalizedUserLower: string;
  }

  export interface PrefixWebDavScope {
      readonly baseSegments: ReadonlyArray<string>;
      readonly baseSegmentsLower: ReadonlyArray<string>;
      readonly kind: "prefix";
      readonly normalizedBase: string;
      readonly rootSegments: ReadonlyArray<string>;
  }

  export type ParsedWebDavScope = NextcloudWebDavScope | PrefixWebDavScope;
  ```
- Keep `buildNextcloudWebDavBaseUrl()` and `createWebDavScope()` exported with unchanged parameter signatures for backward compatibility (`createWebDavScope()` returns `NextcloudWebDavScope | null`).
- Add `buildStandardWebDavBaseUrl(url: string, remoteBaseDir: string): string` and `createPrefixWebDavScope(rootUrl: string, remoteBaseDir: string): PrefixWebDavScope | null`, and export both functions plus `type NextcloudWebDavScope` and `type PrefixWebDavScope` from `src/util/webdav_url.ts` and `src/utilities.ts` (exposing the two functions on `util` in alphabetical order):
  - `buildStandardWebDavBaseUrl()` validates `http://` or `https://` via `normalizeServerUrl(url, "WebDAV server")` (rejecting embedded credentials, query/hash, backslashes, and control characters). Before `new URL()` can collapse dot segments, it inspects the raw pathname slice after the authority (allowing a bare origin with no `/` as empty pathname) and rejects dot-only segments (`.`, `..`), invalid percent-encoding, control characters, decoded `/` or `\`, and segments failing `decodeWebDavPrefixSegment()` (throwing `"Invalid WebDAV server URL"`). It preserves the configured root pathname without stripping `/remote.php/dav/...`, trims trailing slashes (so bare origins and root URLs never end with `/`), validates `remoteBaseDir` via `normalizeVaultPath()` and `isExplicitRootPath()` (throwing `"Invalid WebDAV remoteBaseDir"` when invalid), and appends `/${encodeWebDavPath(normalizedBaseDir)}` when non-empty.
  - `createPrefixWebDavScope()` validates `rootUrl` (`http:` or `https:`, no embedded credentials, query/hash, control characters, or backslashes), treats a bare origin without a trailing slash as `rootSegments: []`, validates raw pathname segments with `DOTS_ONLY_REGEX` and `decodeWebDavPrefixSegment()` (producing decoded, NFC-normalized `rootSegments`), and validates `remoteBaseDir` via `normalizeVaultPath()` and `isExplicitRootPath()` (returning `null` on any invalid `rootUrl` or `remoteBaseDir`).
- Update `locateScopeBaseStart()` to dispatch on `scope.kind`:
  - `"nextcloud"`: preserves exact existing `/remote.php/dav/files/<user>/<baseSegments>` scan and `NEXTCLOUD_ALT_ENDPOINTS_LOWER` (`index.php`, `public.php`, `status.php`) rejection.
  - `"prefix"`: anchors strictly at segment index `0`, requires `parts.length >= scope.rootSegments.length + scope.baseSegments.length`, matches `rootSegments` with exact NFC equality (preventing multi-tenant case confusion on case-sensitive WebDAV servers), then matches `baseSegments` case-insensitively to match vault path semantics, returning `scope.rootSegments.length`.
- Parameterize `normalizeServerUrl(rawUrl: string, serverLabel: string = "Nextcloud server")` and propagate `serverLabel` through private helpers `parseServerUrl()` and `resolveBareServerUrl()` so existing Nextcloud error messages remain unchanged while standard WebDAV errors report `"WebDAV server URL"` across all branches.

### 2.3. Target Registry and Parallel Target Modules (`src/webdav/targets/`)
- **`src/webdav/targets/webdav.ts` (`STANDARD_WEBDAV_TARGET`, `id: "webdav"`):**
  - Export `STANDARD_WEBDAV_TARGET` wrapped in `Object.freeze(...)` with `capabilities` wrapped in `Object.freeze(...)`.
  - `displayName: "WebDAV"`, `emptyPasswordError: "WebDAV password must not be empty or invalid"`, `rootVerificationErrorReason: "WebDAV root directory could not be verified."`.
  - Capabilities:
    - `chunkedUpload: "none"` (no proprietary upload staging directory; large uploads use direct single `PUT` up to `MAX_CHUNKED_FILE_SIZE_BYTES` and user `maxFileSizeMB`).
    - `etagFallbackHeaders: Object.freeze([])` (RFC 9110 `ETag` only; ignores `OC-ETag`).
    - `fallbackOnMoveNotAllowed: true` (`MOVE` HTTP `405` or `501` returns `false`, enabling graceful upload + delete fallback in targeted sync).
    - `fallbackProbeBaseDirOnRootForbidden: true` (if `rootUrl` returns `403`, read-only probe checks `baseUrl` directly; succeeds only if `baseUrl` already exists as a verified directory, never false-positives on `404`).
    - `requiresUsernameInUrl: false` (HTTP Basic Auth uses `username` + password, but `username` is not embedded in URL paths).
    - `supportsMtimeHeader: false` (omits `X-OC-Mtime`; reconciles `remoteMtime` from `Last-Modified` response header or fallback `statRemote()`).
    - `supportsRangeDownload: true` (uses RFC 9110 `Range` + `206 Partial Content` with existing `200 OK` full-body fallback).
    - `supportsRecursiveCollectionEtag: false` (RFC 4918 does not guarantee descendant-to-ancestor collection ETag propagation; disables subtree ETag pruning so remote edits in nested folders are never missed).
  - `buildPropfindBody()`: calls `buildPropfindBody()` from `../xml_parser` (returning the standard 4-property `DAV:` `PROPFIND` XML: `getlastmodified`, `getcontentlength`, `getetag`, `resourcetype`).
  - `buildSingleUploadHeaders()`: returns `{}` (zero proprietary headers).
  - `resolveEndpoint()`: builds `rootUrl = util.buildStandardWebDavBaseUrl(input.url, "")` (no trailing slash), `baseUrl = util.buildStandardWebDavBaseUrl(input.url, input.remoteBaseDir)` (no trailing slash), `expectedOrigin = new URL(rootUrl).origin`, `rootScope = util.createPrefixWebDavScope(rootUrl, "")`, and `baseScope = util.createPrefixWebDavScope(rootUrl, input.remoteBaseDir)` (throwing if either scope is `null`), returning `Object.freeze({ baseScope, baseUrl, expectedOrigin, rootScope, rootUrl })` with `uploadsRootUrl` omitted.
- **`src/webdav/targets/nextcloud.ts` (`NEXTCLOUD_TARGET`, `id: "nextcloud"`):**
  - Export `NEXTCLOUD_TARGET` wrapped in `Object.freeze(...)` with `capabilities` wrapped in `Object.freeze(...)`.
  - `displayName: "Nextcloud"`, `emptyPasswordError: "Nextcloud app password must not be empty or invalid"`, `rootVerificationErrorReason: "Nextcloud user files root could not be verified."`.
  - Capabilities:
    - `chunkedUpload: "oc_chunking_v1"`
    - `etagFallbackHeaders: Object.freeze(["oc-etag"])`
    - `fallbackOnMoveNotAllowed: false`
    - `fallbackProbeBaseDirOnRootForbidden: false`
    - `requiresUsernameInUrl: true`
    - `supportsMtimeHeader: true`
    - `supportsRangeDownload: true`
    - `supportsRecursiveCollectionEtag: true`
  - `buildPropfindBody()`: calls `buildPropfindBody()` from `../xml_parser` (returning `PROPFIND_XML_BODY` with zero wire change in Proposal `029`; extended in Proposal `026` to pass `{ oc: "http://owncloud.org/ns" }` and `["oc:fileid"]`).
  - `buildSingleUploadHeaders(mtimeSeconds)`: returns `{ "X-OC-Mtime": String(mtimeSeconds) }`.
  - `resolveEndpoint()`: builds `rootUrl = util.buildNextcloudWebDavBaseUrl(input.url, input.username, "")` (no trailing slash), `baseUrl = util.buildNextcloudWebDavBaseUrl(input.url, input.username, input.remoteBaseDir)` (no trailing slash), `uploadsRootUrl` (replacing `FILES_DAV_MARKER` `/remote.php/dav/files/` with `UPLOADS_DAV_MARKER` `/remote.php/dav/uploads/` via `lastIndexOf`, matching existing `client.ts` logic), `expectedOrigin = new URL(rootUrl).origin`, `rootScope = util.createWebDavScope(input.username, "")`, and `baseScope = util.createWebDavScope(input.username, input.remoteBaseDir)` (throwing if either scope is `null`), returning a frozen `ResolvedWebDavEndpoint`.
  - `uploadFileChunked()`: houses the complete Nextcloud OC-Chunked v1 implementation (`MKCOL` / `PUT` / `MOVE /.file` with `OC-Total-Length`, `X-OC-Mtime`, and aborted transfer directory `DELETE` cleanup, plus `cleanupTransferDir` and `generateTransferId`), moved out of generic `src/webdav/transfers.ts`. Rejects immediately with `new Error("Nextcloud chunked upload requires uploadsRootUrl")` if `ctx.uploadsRootUrl` is `undefined` or `""`.
- **`src/webdav/targets/registry.ts`:**
  - Exports `DEFAULT_WEBDAV_TARGET_ID: WebDavTargetId = "nextcloud"`, `getWebDavTarget(id?: WebDavTargetId): WebDavTarget` (sanitizing `id` via `sanitizeWebDavTargetId()`), `listWebDavTargets(): ReadonlyArray<WebDavTarget>` (returning a module-level frozen array `[NEXTCLOUD_TARGET, STANDARD_WEBDAV_TARGET]`), `resolveClientCapabilities(client)` (structural type `{ readonly getCapabilities?: () => Readonly<WebDavTargetCapabilities> }`, falling back to `DEFAULT_WEBDAV_TARGET_ID` capabilities for partial mock clients in unit tests), `resolveClientTargetId(client)` (structural type `{ readonly getTargetId?: () => WebDavTargetId }`, sanitizing the result and falling back to `DEFAULT_WEBDAV_TARGET_ID`), and `sanitizeWebDavTargetId(value: unknown): WebDavTargetId` backed by a module-top-level `ReadonlyMap<WebDavTargetId, WebDavTarget>`. Hosting `resolveClientCapabilities()` and `resolveClientTargetId()` here keeps `src/sync/engine_helpers.ts` (883 lines) under the 900-line advisory limit without importing `WebDavClient`.
- **Acyclic Module DAG Guarantee:**
  - `src/util/webdav_url.ts` -> `src/utilities.ts` -> `src/webdav/{http,xml_parser,transfers}.ts` -> `src/webdav/targets/{types,webdav,nextcloud,registry}.ts` -> `src/webdav/client.ts` -> `src/sync/*` and `src/settings_*`.
  - Break the existing runtime edge `src/webdav/transfers.ts -> src/settings_schema.ts` (which would otherwise form a cycle `settings_schema.ts -> targets/registry.ts -> targets/nextcloud.ts -> transfers.ts -> settings_schema.ts`) by moving the canonical `MAX_CHUNKING_THRESHOLD_MB = 512` and `MAX_CHUNK_SIZE_MB = 512` constant definitions into `src/webdav/transfers.ts` and importing/re-exporting them from `src/settings_schema.ts` (preserving all public exports of `src/settings_schema.ts` and `src/settings.ts`).
  - Export shared transfer primitives (`getChunkSizeBytes`, `getChunkingThresholdBytes`, `reconcileUploadedRemoteItem`, `resolveUploadMtime`, `MAX_CHUNKED_FILE_SIZE_BYTES`, `MAX_CHUNKING_THRESHOLD_MB`, `MAX_CHUNK_SIZE_MB`, `OCTET_STREAM_CONTENT_TYPE`, `WebDavTransferContext`) from `src/webdav/transfers.ts`, which never imports `src/webdav/targets/*` or `src/settings_schema.ts`.

### 2.4. Transport, XML Parser, Client, Settings, and Sync Engine Integration
- **`src/webdav/http.ts`:**
  - Update both `extractHeaderEtagInfo(headers, fallbackHeaderNames: ReadonlyArray<string> = [])` and `extractHeaderEtag(headers, fallbackHeaderNames: ReadonlyArray<string> = [])` (which delegates to `extractHeaderEtagInfo()`). Prefer RFC 9110 `etag` first regardless of header insertion order (skipping empty normalized values such as `""`), then check `fallbackHeaderNames` (matched case-insensitively) in the supplied order only when `etag` is absent or empty, preserving `isWeak`.
- **`src/webdav/xml_parser.ts`:**
  - Add scope-based functions (`inspectRemoteDirectoryEmptyWithScope`, `isRemoteDirectoryEmptyWithScope`, `parseMultiStatusWithScope`, `parseMultiStatusWithSelfWithScope`, `parseSingleStatDetailedWithScope`, `parseSingleStatWithScope`) alongside existing signature-compatible wrappers (which keep identical XML-parse and validation error ordering, including `null`-scope behavior).
  - Extend `buildPropfindBody(extraNamespaces?: Readonly<Record<string, string>>, extraProps?: ReadonlyArray<string>): string` with a zero-allocation fast path returning `PROPFIND_XML_BODY` when both arguments are omitted or empty. Validate each namespace prefix against `XML_PREFIX_REGEX` (`/^[a-zA-Z_][a-zA-Z0-9._-]*$/`, rejecting `"d"` and `"xmlns"`), each namespace URI as a non-empty string with zero control characters and none of `"`, `'`, `<`, `>`, `&`, and each property entry against `XML_QNAME_REGEX` (`/^[a-zA-Z_][a-zA-Z0-9._-]*:[a-zA-Z_][a-zA-Z0-9._-]*$/`) whose prefix is `"d"` or declared in `extraNamespaces` (emitting `<${prop}/>`), throwing on invalid input.
- **`src/webdav/transfers.ts`:**
  - Retain shared standard transfer operations: `downloadFileWithMetadata()`, `downloadFileChunked()` (RFC 9110 `Range`), `uploadFile()`, and `reconcileUploadedRemoteItem()`. Remove `../settings_schema` import by defining and exporting `MAX_CHUNKING_THRESHOLD_MB = 512` and `MAX_CHUNK_SIZE_MB = 512` here.
  - Extend `WebDavTransferContext` with `buildSingleUploadHeaders`, `enforceChunkingThresholdOnSinglePut`, `etagFallbackHeaders`, `supportsMtimeHeader`, and optional `uploadsRootUrl?: string`.
  - Pass `ctx.etagFallbackHeaders` to `extractHeaderEtag()` in `downloadFileChunked()` and to `extractHeaderEtagInfo()` in `downloadFileWithMetadata()` (preserving `isWeakEtag`) and `reconcileUploadedRemoteItem()` (preserving `isWeakEtag`).
  - In `uploadFile()`: enforce `getChunkingThresholdBytes(ctx.chunkingThresholdMB)` when `enforceChunkingThresholdOnSinglePut` is `true` (Nextcloud) and `MAX_CHUNKED_FILE_SIZE_BYTES` when `false` (Standard WebDAV); omit `headers` when `buildSingleUploadHeaders(mtimeSeconds)` returns an empty object.
  - In `reconcileUploadedRemoteItem()`: call `extractHeaderEtagInfo(responseHeaders, ctx.etagFallbackHeaders)` so `isWeakEtag` is preserved; when `headerEtagInfo.etag !== ""` and `ctx.supportsMtimeHeader` is `false`, parse `last-modified` from `responseHeaders` via a shared helper (using `Date.parse()` and `util.toSecondPrecision()` when finite and `> 0`, falling back to `safeMtime` if omitted or invalid); still fall back to `statRemote()` whenever `headerEtagInfo.etag === ""`.
- **`src/webdav/client.ts`:**
  - Resolve `this.target = getWebDavTarget(config.target)` first, validate `config.appPassword` with `this.target.emptyPasswordError`, then resolve `this.endpoint = this.target.resolveEndpoint({ remoteBaseDir: util.normalizeVaultPath(frozenSettings.remoteBaseDir), url: config.url, username: frozenSettings.username })` (passing normalized `remoteBaseDir` preserves deferred `assertValidRemoteBaseDir()` rejection for empty or traversal `remoteBaseDir` on operation calls, and eliminates hardcoded `FILES_DAV_MARKER` / `UPLOADS_DAV_MARKER` and `buildNextcloudWebDavBaseUrl` calls). After `resolveEndpoint()`, validate `util.normalizeUsername(frozenSettings.username) !== null` and throw `` `${this.target.displayName} username must not be empty or invalid` `` if invalid (preserving Nextcloud's URL-before-username error order while rejecting invalid Basic Auth usernames on `"webdav"`).
  - Expose `getCapabilities(): Readonly<WebDavTargetCapabilities>` and `getTargetId(): WebDavTargetId`. Forward `this.target.capabilities.etagFallbackHeaders` inside `extractHeaderEtag()`.
  - Populate `this.transferContext` with `buildSingleUploadHeaders: this.target.buildSingleUploadHeaders`, `enforceChunkingThresholdOnSinglePut: this.target.capabilities.chunkedUpload !== "none"`, `etagFallbackHeaders: this.target.capabilities.etagFallbackHeaders`, `supportsMtimeHeader: this.target.capabilities.supportsMtimeHeader`, and `uploadsRootUrl` only when `this.endpoint.uploadsRootUrl !== undefined`.
  - Use `this.target.buildPropfindBody()` in `sendPropfind()`, `this.endpoint.baseUrl` in `buildResourceUrl()` and `getRemoteTarget()`, `this.endpoint.rootUrl` in `ensureRemoteBaseDir()` and `probeConnection()`, `this.endpoint.baseScope` in `resolveDirectoryDeleteIfMatch()` (`inspectRemoteDirectoryEmptyWithScope`), `listDirectoryWithSelf()` (`parseMultiStatusWithSelfWithScope`), and `statRemoteDetailed()` (`parseSingleStatDetailedWithScope`), and `this.endpoint.rootScope` in `ensureRemoteBaseDir()`, `probeConnection()`, and `verifyRemoteBaseDirLevel()` (`parseSingleStatWithScope`).
  - In `probeConnection()`: probe `${this.endpoint.rootUrl}/` using `rootScope`. If `rootResp.status === 403 && this.target.capabilities.fallbackProbeBaseDirOnRootForbidden`, set `rootForbiddenFallback = true` and skip the `rootResp` status throw and `rootStat` check; otherwise return `{ baseDirExists: false, ok: false, reason: this.target.rootVerificationErrorReason }` when `rootStat === null || !rootStat.isDirectory`. Then probe `${this.endpoint.baseUrl}/` (`this.buildResourceUrl("", true)`): on `404`, return `{ baseDirExists: false, ok: false, reason: this.target.rootVerificationErrorReason }` when `rootForbiddenFallback` is `true` (instead of `{ baseDirExists: false, ok: true }`); on `207`/`200`, validate `baseStat` as a directory as before; on any other status (including `403`), throw `formatStatusError("PROPFIND", normalizedBaseDir, baseResp.status)`.
  - In `ensureRemoteBaseDir()`: if `propfindResp.status === 403 && this.target.capabilities.fallbackProbeBaseDirOnRootForbidden && levelPath !== normalizedBaseDir`, issue `PROPFIND` (`Depth: 0`) against `this.buildResourceUrl("", true)` and parse with `parseSingleStatWithScope(..., this.endpoint.rootScope, normalizedBaseDir, this.expectedOrigin)`. If it returns `207`/`200` with a non-empty body and a non-null `item`, return immediately when `item.isDirectory` or throw `WebDAV PROPFIND ${normalizedBaseDir} failed (remote path is not a directory)` when not a directory; otherwise (including `404`, `403`, empty body, or `item === null`) throw `formatStatusError("PROPFIND", levelPath, 403)`.
  - Keep `src/webdav/client.ts` (currently 886 lines) at or below the 900-line advisory limit by replacing the verbose multi-argument parser calls with `*WithScope` calls and keeping the `403` fallback helper concise.
  - In `moveItem()`: treat `405` and `501` as `false` fallback when `this.target.capabilities.fallbackOnMoveNotAllowed` is `true`.
  - Make `uploadFileChunked()` `async` and delegate to `this.target.uploadFileChunked(...)`, throwing (rejecting with) `` `Chunked upload is not supported for target "${this.target.id}"` `` if `this.target.uploadFileChunked === undefined` or `this.target.capabilities.chunkedUpload === "none"`.
- **`src/sync/transfers.ts`, `src/sync/engine.ts`, `src/sync/plan_executor.ts`, `src/sync/targeted.ts`, `src/sync/state.ts`, `src/sync/engine_helpers.ts`:**
  - Use `resolveClientCapabilities()` and `resolveClientTargetId()` from `../webdav/targets/registry` across sync modules.
  - In `src/sync/transfers.ts`: gate `ctx.client.uploadFileChunked()` inside `uploadContentUnlocked()` on `resolveClientCapabilities(ctx.client).chunkedUpload !== "none"`, while keeping `executeUpload()` (`serializeBeforeRead`) and `uploadContent()` transfer-gate serialization (`TRANSFER_CONCURRENCY` permits above `getChunkingThresholdBytes(ctx.settings)`) intact to bound mobile RAM for large direct `PUT` uploads. Gate `downloadContent()` chunked download selection on `resolveClientCapabilities(ctx.client).supportsRangeDownload` (note `downloadFileWithMetadata()` remains capped at `MAX_FILE_SIZE_BYTES` when `supportsRangeDownload` is `false`).
  - In `src/sync/engine.ts` and `src/sync/plan_executor.ts`: gate `shouldAttemptPruning` (`src/sync/engine.ts`) and `reconcileDirectoryEtags()` (`src/sync/plan_executor.ts`) on `resolveClientCapabilities(client).supportsRecursiveCollectionEtag` (forcing safe full BFS walks on Standard WebDAV).
  - In `src/sync/state.ts`: store private `remoteTargetId: WebDavTargetId = DEFAULT_WEBDAV_TARGET_ID`, add `getRemoteTargetId(): WebDavTargetId` and `setRemoteTargetId(targetId: WebDavTargetId): void` (sanitizing via `sanitizeWebDavTargetId()`), populate `remoteTargetId` in `loadIntoMemoryInternal()`, include `metadata.remoteTargetId` in `buildStateMetadata()` only when `this.remoteTargetId !== DEFAULT_WEBDAV_TARGET_ID` (keeping `v1` `sync-state.json` omitted/compatible for `"nextcloud"`), and extend `resetForRemoteTarget(target: string, targetId: WebDavTargetId = DEFAULT_WEBDAV_TARGET_ID)` (and private `resetFields()`) to set `remoteTargetId` to `DEFAULT_WEBDAV_TARGET_ID` when the sanitized target is `""` (and on `clear()` / failed `load()`).
  - In `src/sync/engine_helpers.ts`: extend `handleRemoteTargetDrift()` with optional trailing parameters `previousTargetId: WebDavTargetId = DEFAULT_WEBDAV_TARGET_ID` and `currentTargetId: WebDavTargetId = DEFAULT_WEBDAV_TARGET_ID`. When `previousTarget === ""` or `currentTarget === ""`, return `false`. Otherwise reset via `stateStore.resetForRemoteTarget(currentTarget, currentTargetId)` when either `normalizeRemoteTargetKey(previousTarget) !== normalizeRemoteTargetKey(currentTarget)` or `sanitizeWebDavTargetId(previousTargetId) !== sanitizeWebDavTargetId(currentTargetId)`.
  - In `src/sync/engine.ts` and `src/sync/targeted.ts`: derive `currentTargetId = resolveClientTargetId(client)` and `previousTargetId = sanitizeWebDavTargetId(state.remoteTargetId)`. In `runSync()`, include `previousTargetId === currentTargetId` inside `hasMatchingTarget` (preventing stale ETag pruning when switching `"webdav"` to `"nextcloud"` on the same URL), pass both target IDs to `handleRemoteTargetDrift()`, set both `setRemoteTarget(currentTarget)` and `setRemoteTargetId(currentTargetId)` when `previousTarget === ""`, and restore `setRemoteTargetId(DEFAULT_WEBDAV_TARGET_ID)` alongside `setRemoteTarget("")` when `result.aborted === true` and `previousTarget === ""`. In `runTargetedSync()`, pass both target IDs to `handleRemoteTargetDrift()` and call `setRemoteTargetId(currentTargetId)` alongside `setRemoteTarget(currentTarget)` when `currentTarget !== "" && previousTarget === ""`.
- **`src/settings_schema.ts`, `src/settings_store.ts`, `src/settings.ts`, `src/main.ts`:**
  - Import and re-export `MAX_CHUNKING_THRESHOLD_MB` and `MAX_CHUNK_SIZE_MB` from `./webdav/transfers`. Add `serverTarget: DEFAULT_WEBDAV_TARGET_ID` (`"nextcloud"`) to `DEFAULT_SETTINGS`, add `sanitizeServerTarget(value: unknown): WebDavTargetId` delegating to `sanitizeWebDavTargetId()`, and populate `serverTarget` inside `sanitizeSettings()`.
  - Legacy `data.json` files that omit `serverTarget` hydrate to `serverTarget: "nextcloud"` on load via `sanitizeSettings()` without triggering unnecessary startup writes, and persist `serverTarget: "nextcloud"` automatically on the next settings save (`persistSettingsData()` / `saveSettings()`). Unknown or non-string values sanitize safely back to `"nextcloud"`.
  - Pass `target: sanitizeServerTarget(resolvedSettings.serverTarget)` inside `SettingsStore.getResolvedClientConfig()` so `settings.serverTarget` flows end-to-end into `WebDavClient` and `SyncEngine`.
  - Update `resolveWebDavUrlPreview(..., targetId: WebDavTargetId = DEFAULT_WEBDAV_TARGET_ID)` to resolve `target = getWebDavTarget(targetId)`, return `"Enter server URL and username to preview the WebDAV URL."` when `trimmedUrl === ""` and `target.capabilities.requiresUsernameInUrl` is `true` or `"Enter server URL to preview the WebDAV URL."` when `false`, pass `` `${target.displayName} server` `` to `util.normalizeServerUrl()`, omit the username-required guard when `!target.capabilities.requiresUsernameInUrl`, and compute the preview URL via `target.resolveEndpoint({ remoteBaseDir: effectiveBaseDir, url: normalizedUrl, username: safeUsername }).baseUrl`.
  - In `VaultDavSettingTab` (`src/settings.ts`): keep the visible settings UI unchanged in Proposal `029` (no target selector control yet), re-export `sanitizeServerTarget`, pass `this.pluginInstance.settings.serverTarget` in `refreshResolvedUrlPreview()`, and handle `case "serverTarget":` in `setControlValue()` (alphabetical order, assigning `sanitizeServerTarget(value)` and setting `shouldRefreshPreview = true`; `getControlValue("serverTarget")` works automatically via `isSettingsKey()` checking `DEFAULT_SETTINGS`).
  - Add `public getActiveTargetId(): WebDavTargetId` on `VaultDavPlugin` (`src/main.ts`, alphabetically between `forEachSyncLogView()` and `getAppPassword()`, returning `sanitizeServerTarget(this.settings.serverTarget)`) as the single target entry point for upcoming target-gated UI and command hooks (`024`, `025`, `027`).

### 2.5. Cross-Reference to Past and Upcoming Proposals
- **Past (`Implemented`) proposals modularized by Proposal `029`:**
  - **Proposal `001` (Core Sync and WebDAV Architecture):** Moves `/remote.php/dav/files/<user>`, `X-OC-Mtime`, and `OC-ETag` fallback into `nextcloud.ts`; adds RFC 4918 URL resolution and `Last-Modified`/`ETag` upload reconciliation in `webdav.ts`.
  - **Proposal `002` (Security Audit and Hardening):** Preserves origin pinning, traversal checks, weak-ETag `If-Match` suppression, and Nextcloud alt-endpoint rejection (`index.php`, `public.php`, `status.php`) while adding index-0 anchored prefix scope validation for `"webdav"`.
  - **Proposal `003` (Large File Handling & Chunked Transfers):** Moves OC-Chunked v1 (`/remote.php/dav/uploads/`) into `nextcloud.ts` (`chunkedUpload: "oc_chunking_v1"`); keeps RFC 9110 parallel `Range` downloads shared (`supportsRangeDownload: true`); routes `"webdav"` large uploads to direct `PUT`.
  - **Proposal `004` (Event-Based Real-Time Synchronization):** Keeps RFC 4918 `MOVE` shared across targets and adds `405`/`501` graceful upload+delete fallback for `"webdav"`.
  - **Proposal `011` (WebDAV Retry Jitter, Retry-After, 502 Handling, and OC-Total-Length):** Keeps generic HTTP retry/jitter/`Retry-After`/`502` logic in `http.ts` and isolates `OC-Total-Length` inside `nextcloud.ts`.
  - **Proposal `012` (Incremental Folder ETag Pruning):** Gates subtree ETag pruning and `reconcileDirectoryEtags()` on `capabilities.supportsRecursiveCollectionEtag` so standard WebDAV servers never suffer silent missed remote updates.
  - **Proposal `015` (Non-Mutating Connection Test Probe):** Generalizes `userRootUrl` to target-provided `rootUrl`/`rootScope` and `rootVerificationErrorReason`, adding safe `403` root fallback on `"webdav"`.
  - **Proposals `013` and `016` (Cancellable Sync, Native Trash, Skipped-Path Diagnostics):** Propagate `AbortSignal` and `inspectInvalidWebDavHrefWithScope()` seamlessly across all targets via `ParsedWebDavScope`.
- **Upcoming (`Draft`) proposals aligned with Proposal `029`:** (The extra capability flags below are introduced by each respective future proposal, not added in Proposal `029`.)
  - **Proposal `024` (Nextcloud Login Flow v2 Authentication):** Nextcloud-only; place module in `src/webdav/targets/nextcloud_login_flow.ts`, add `supportsLoginFlowV2: boolean` to `WebDavTargetCapabilities` (`true` on `"nextcloud"`, `false` on `"webdav"`), and gate the settings sign-in button on `getWebDavTarget(activeTargetId).capabilities.supportsLoginFlowV2`.
  - **Proposal `025` (Remote Folder Browser and Nextcloud Storage Quota Indicator):** Split into target-agnostic folder browsing (`listDirectories()` against `endpoint.rootUrl` and `endpoint.rootScope` for both `"nextcloud"` and `"webdav"`) and capability-gated quota reporting (`supportsQuota: boolean`). Keep the RFC 4331 XML builder/parser shared in `src/webdav/xml_parser.ts` (including negative-sentinel normalization `< 0` -> `null`), set `supportsQuota: true` on `"nextcloud"`, and set `supportsQuota: false` on generic `"webdav"`. This is demonstrably more efficient and modular: minimal WebDAV servers avoid wasted `PROPFIND` round-trips during connection tests and pre-upload checks, while any future RFC 4331-capable target opts in with one capability flag and zero duplicated XML code.
  - **Proposal `026` (Remote Rename Detection via Nextcloud File IDs):** Add `supportsRemoteFileId: boolean` (`true` on `"nextcloud"`, `false` on `"webdav"`). Add `xmlns:oc="http://owncloud.org/ns"` and `<oc:fileid/>` strictly in `nextcloud.ts` (`buildPropfindBody()` and optional target property extraction hook in `xml_parser.ts`), never emitting `oc:` namespaces to standard WebDAV servers.
  - **Proposal `027` (File Explorer Context Menu Actions):** Keep `"Sync ..."` and `"Exclude from sync"` target-agnostic; move `buildNextcloudWebFileUrl()` into `nextcloud.ts` behind optional `WebDavTarget.buildWebFileUrl?()` and `capabilities.supportsWebUiUrl` (`true` on `"nextcloud"`, `false` on `"webdav"`).
  - **Proposal `007` (Client-Side E2EE):** Target-agnostic crypto pipeline; relies automatically on `uploadContent()`/`downloadContent()` target transfer routing (`oc_chunking_v1` vs direct `PUT`).
  - **Proposals `022` (Dry-Run Preview), `023` (Sync Direction & Recovery), and `028` (Opt-In Safe Config Sync):** Target-agnostic; automatically respect `capabilities.supportsRecursiveCollectionEtag` during dry-run walks, full scans, and ETag invalidation.
- **Parallel Pattern for Any Future Target (for example ownCloud/oCIS or Synology WebDAV):**
  1. Add the target literal to `WebDavTargetId` in `src/types.ts`.
  2. Implement a self-contained sibling module `src/webdav/targets/<id>.ts` conforming to `WebDavTarget`.
  3. Register it in `src/webdav/targets/registry.ts`.
  4. Add unit tests in `tests/targets.test.ts` without modifying core HTTP, walker, XML parser, or sync engine control flow.

### 2.6. Compatibility and Policy Constraints
- **Zero External Dependencies & Platform Support:** Pure TypeScript using Obsidian `requestUrl` and `DOMParser` (`isDesktopOnly: false`, `minAppVersion >= 1.13.2`, no regex lookbehinds, no `fetch`/`XMLHttpRequest`, no Node built-ins in `src/`).
- **Internal-Only UI Scope and `AGENTS.md` Policy Alignment:** User-facing VaultDAV support remains Nextcloud WebDAV only in Proposal `029` (`VaultDavSettingTab` displays no target selector control; user-facing target selection and dynamic WebDAV UI strings belong to a separate future proposal). Because `src/webdav/targets/webdav.ts` and `serverTarget: "webdav"` establish a code-internal RFC 4918 WebDAV target, explicit user approval of Proposal `029` authorizes updating `AGENTS.md` (`Architecture & Naming` plus a brief scoping note in `Core Rules` and `File System & Auth` stating that user-facing support remains Nextcloud WebDAV only while `src/webdav/targets/` isolates the internal RFC 4918 target). `VaultDavSettings` persists `serverTarget: "nextcloud"` cleanly without breaking existing `data.json` files or secret storage migrations.
- **Obsidian Linter Compliance:** All existing `ui/sentence-case`, `Vault#configDir`, and `settings-tab/*` invariants remain untouched and verified.

## 3. Verification Plan
- `tests/targets.test.ts` (new):
  - Verify `getWebDavTarget()` / `sanitizeWebDavTargetId()` / `listWebDavTargets()` / `resolveClientCapabilities()` / `resolveClientTargetId()` return frozen, immutable target descriptors (including frozen `capabilities` and list) and fall back to `"nextcloud"` for unknown inputs or partial client mocks.
  - Verify `NEXTCLOUD_TARGET` and `STANDARD_WEBDAV_TARGET` capability matrices, `PROPFIND` bodies, single upload headers (`X-OC-Mtime` vs `{}`), `resolveEndpoint()` outputs (including bare hosts, subpaths, trailing slashes, `%20`/Unicode, omitted `uploadsRootUrl` on `"webdav"`, and rejection of credentials/query/hash/traversal in both `url` and `remoteBaseDir`), and `NEXTCLOUD_TARGET.uploadFileChunked()` rejection when `uploadsRootUrl` is omitted or empty.
- `tests/utilities.test.ts`:
  - Verify `buildStandardWebDavBaseUrl()`, `createPrefixWebDavScope()`, `decodeWebDavHrefWithScope()`, and `inspectInvalidWebDavHrefWithScope()` for bare-origin, root-mounted, and subpath standard WebDAV URLs, exact case-sensitive `rootSegments` enforcement, out-of-scope prefix rejection, origin mismatch rejection, raw and percent-encoded `..` traversal rejection, and `"WebDAV server URL"` error labels across `normalizeServerUrl()` (including bare hosts and invalid ports).
- `tests/xml_parser.test.ts`:
  - Verify `inspectRemoteDirectoryEmptyWithScope()`, `isRemoteDirectoryEmptyWithScope()`, `parseMultiStatusWithScope()`, `parseMultiStatusWithSelfWithScope()`, `parseSingleStatWithScope()`, and `parseSingleStatDetailedWithScope()` with both `NextcloudWebDavScope` and `PrefixWebDavScope`, plus `buildPropfindBody()` with empty/optional extra namespaces/properties and rejection of invalid prefixes, URIs, or undeclared qualified names.
- `tests/client.test.ts`:
  - Update the direct `extractHeaderEtagInfo({ "OC-ETag": ... })` assertion to pass `["oc-etag"]`, and verify default `fallbackHeaderNames = []` ignores `OC-ETag` while `ETag` takes precedence even when `OC-ETag` precedes it in the header object.
  - Verify `WebDavClient` with `target: "nextcloud"` (default) preserves all existing behavior (`OC-ETag` via `client.extractHeaderEtag()`, `X-OC-Mtime`, `OC-Total-Length`, `/remote.php/dav/uploads/`, strict root probe, URL-before-username error order, and deferred `remoteBaseDir` rejection).
  - Verify `WebDavClient` with `target: "webdav"`:
    - Rejects empty/invalid Basic Auth usernames (`"WebDAV username must not be empty or invalid"`) and empty/invalid passwords (`"WebDAV password must not be empty or invalid"`), and preserves deferred `remoteBaseDir` rejection on operation calls.
    - Sends zero `X-OC-Mtime`, `OC-Total-Length`, or `/remote.php/dav/` paths.
    - Ignores `OC-ETag` and reads standard `ETag` only across `extractHeaderEtag()`, `downloadFileWithMetadata()`, `downloadFileChunked()`, and `uploadFile()`, while preserving `isWeakEtag` on weak `ETag` responses.
    - Reconciles `remoteMtime` from `Last-Modified` or fallback `statRemote()` on `PUT` (falling back to `safeMtime` when `ETag` is present and `Last-Modified` is omitted), and allows single `PUT` above `chunkingThresholdMB` up to `MAX_CHUNKED_FILE_SIZE_BYTES`.
    - Rejects direct `uploadFileChunked()` calls with a rejected Promise.
    - Handles `probeConnection()` normal root verification, `403`-root fallback to existing `baseUrl` (`ok: true`), `403`-root + `404`-baseUrl (`ok: false`, `reason: STANDARD_WEBDAV_TARGET.rootVerificationErrorReason`), and `403`-root + `403`-baseUrl (throws).
    - Handles `ensureRemoteBaseDir()` `403`-ancestor fallback when `baseUrl` already exists as a directory, throws on non-directory `baseUrl`, throws `403` when `baseUrl` returns `404`/`403`, and does not re-probe when the final `baseUrl` level itself returns `403`.
    - Returns `false` on `MOVE` `405` and `501` for `"webdav"`, while keeping existing error throws on `"nextcloud"`.
    - Performs RFC 9110 `Range` chunked downloads with `200 OK` fallback.
- `tests/state.test.ts` and `tests/engine.test.ts`:
  - Update existing `VaultDavSettings` test fixture literals in `tests/engine.test.ts` (and `tests/main.test.ts` if any) to include `serverTarget: "nextcloud"`.
  - Verify `SyncStateStore` omits `remoteTargetId` for `"nextcloud"`, persists `"webdav"`, resets `remoteTargetId` on `clear()`, failed `load()`, and `resetForRemoteTarget("")`, and triggers clean target drift reset in both `runSync()` and `runTargetedSync()` when switching target IDs even on identical URLs (including disabling ETag pruning when switching `"webdav"` to `"nextcloud"`, persisting `remoteTargetId: "webdav"` on initial sync, and restoring `remoteTargetId` on aborted initial `runSync()`).
  - Verify `SyncEngine` with a `"webdav"` client disables folder ETag pruning (always runs full BFS walk and skips `reconcileDirectoryEtags()`), routes files larger than `chunkingThresholdMB` through `uploadFile()` instead of `uploadFileChunked()`, skips `downloadFileChunked()` when `supportsRangeDownload` is `false`, and keeps full ETag pruning + OC-Chunked v1 active on `"nextcloud"`.
- `tests/settings.test.ts` and `tests/main.test.ts`:
  - Update `DEFAULT_SETTINGS` key/value assertions to include `serverTarget: "nextcloud"`. Verify legacy `data.json` without `serverTarget` hydrates to `"nextcloud"` on load without an extra write and writes `serverTarget: "nextcloud"` on save, invalid `serverTarget` values fall back to `"nextcloud"`, valid `"webdav"` persists cleanly, and `VaultDavSettingTab.getControlValue("serverTarget")` / `setControlValue("serverTarget", ...)` sanitize, persist, and refresh the URL preview.
  - Verify `resolveWebDavUrlPreview()` for `"webdav"` shows `"Enter server URL to preview the WebDAV URL."` when empty and previews URLs without requiring `username`, while `"nextcloud"` preview behavior remains identical.
  - Verify `VaultDavPlugin.getActiveTargetId()` and `SettingsStore.getResolvedClientConfig()` propagate and sanitize `settings.serverTarget` end-to-end.
- `tests/obsidian_linter.test.ts` and `scripts/verify.sh --show-advisories`:
  - Verify zero circular imports (`scripts/check-rules.mjs`), zero size advisories (`<= 900` lines per module), TypeScript strict checks, and full Vitest suite pass.

## 4. Implementation Steps
1. Add `ChunkedUploadProtocol`, `WebDavTargetId`, `WebDavTargetCapabilities`, `VaultDavSettings.serverTarget`, `WebDavClientConfig.target`, and `SyncStateData.remoteTargetId` to `src/types.ts`.
2. Generalize `ParsedWebDavScope` (`NextcloudWebDavScope | PrefixWebDavScope`) and add `buildStandardWebDavBaseUrl()`, `createPrefixWebDavScope()`, and optional `serverLabel` in `src/util/webdav_url.ts` and `src/utilities.ts`.
3. Update `extractHeaderEtagInfo()` and `extractHeaderEtag()` in `src/webdav/http.ts` to prefer `etag` first and accept `fallbackHeaderNames`, and add scope-based parser entry points (`inspectRemoteDirectoryEmptyWithScope`, `isRemoteDirectoryEmptyWithScope`, `parseMultiStatusWithScope`, `parseMultiStatusWithSelfWithScope`, `parseSingleStatDetailedWithScope`, `parseSingleStatWithScope`) plus validated extensible `buildPropfindBody()` in `src/webdav/xml_parser.ts`.
4. Move `MAX_CHUNKING_THRESHOLD_MB` and `MAX_CHUNK_SIZE_MB` definitions into `src/webdav/transfers.ts` (removing its `../settings_schema` import), extract Nextcloud OC-Chunked v1 upload out of `src/webdav/transfers.ts`, export shared transfer helpers, and generalize `WebDavTransferContext`, `downloadFileChunked()`, `downloadFileWithMetadata()`, `uploadFile()`, and `reconcileUploadedRemoteItem()` to honor target capabilities (`supportsMtimeHeader`, `etagFallbackHeaders`, `enforceChunkingThresholdOnSinglePut`) while preserving `isWeakEtag`.
5. Create `src/webdav/targets/types.ts`, `src/webdav/targets/webdav.ts`, `src/webdav/targets/nextcloud.ts`, and `src/webdav/targets/registry.ts` (including `resolveClientCapabilities()` and `resolveClientTargetId()`) implementing both targets as frozen descriptors with a strictly acyclic import graph.
6. Refactor `src/webdav/client.ts` (keeping `<= 900` lines) to resolve its `WebDavTarget` via the registry, preserve deferred `remoteBaseDir` validation and URL-before-username error order, expose `getCapabilities()` and `getTargetId()`, forward `etagFallbackHeaders` in `extractHeaderEtag()`, use `endpoint.baseScope` / `endpoint.rootScope`, and apply target-driven probe, `ensureRemoteBaseDir`, `MOVE`, and `async` chunked upload dispatch.
7. Wire `serverTarget`, re-exported chunk-size constants, target capabilities, and target-ID drift tracking into `src/sync/state.ts`, `src/sync/engine_helpers.ts`, `src/sync/transfers.ts`, `src/sync/plan_executor.ts`, `src/sync/targeted.ts`, `src/sync/engine.ts`, `src/settings_schema.ts`, `src/settings_store.ts`, `src/settings.ts`, and `src/main.ts` so legacy configs hydrate and persist `serverTarget: "nextcloud"` cleanly while keeping the UI unchanged.
8. Add comprehensive unit tests in `tests/targets.test.ts` and update/extend `tests/utilities.test.ts`, `tests/xml_parser.test.ts`, `tests/client.test.ts`, `tests/state.test.ts`, `tests/engine.test.ts`, `tests/settings.test.ts`, and `tests/main.test.ts` (including existing `DEFAULT_SETTINGS`, `VaultDavSettings` fixtures, and `extractHeaderEtagInfo` assertions).
9. Update `AGENTS.md` architecture entries (plus the internal-only RFC 4918 target scoping note in `Core Rules` and `File System & Auth`, preserving Nextcloud-only user-facing support and `< 24,000` bytes) and align active draft proposals (`024`, `025`, `026`, `027`, leaving each `- **Status:** Draft` unchanged) to reference `src/webdav/targets/`, `WebDavTargetCapabilities`, and `VaultDavPlugin.getActiveTargetId()`, then run `scripts/verify.sh --show-advisories`.
