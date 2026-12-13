# Proposal 029: Modular WebDAV Target Architecture

- **Status:** Draft
- **Date:** 2026-12-13
- **Scope:** `src/types.ts`, `src/util/webdav_url.ts`, `src/utilities.ts`, `src/webdav/http.ts`, `src/webdav/xml_parser.ts`, `src/webdav/transfers.ts`, `src/webdav/targets/types.ts`, `src/webdav/targets/webdav.ts`, `src/webdav/targets/nextcloud.ts`, `src/webdav/targets/registry.ts`, `src/webdav/client.ts`, `src/settings_schema.ts`, `src/settings_store.ts`, `src/settings.ts`, `src/sync/state.ts`, `src/sync/engine_helpers.ts`, `src/sync/transfers.ts`, `src/sync/plan_executor.ts`, `src/sync/engine.ts`, `src/main.ts`, `AGENTS.md`, `.agents/proposals/024-nextcloud-login-flow-v2.md`, `.agents/proposals/025-remote-folder-browser-and-quota.md`, `.agents/proposals/026-remote-rename-detection-oc-fileid.md`, `.agents/proposals/027-file-explorer-context-actions.md`, `tests/targets.test.ts`, `tests/utilities.test.ts`, `tests/xml_parser.test.ts`, `tests/client.test.ts`, `tests/state.test.ts`, `tests/engine.test.ts`, `tests/settings.test.ts`, `tests/main.test.ts`, `tests/obsidian_linter.test.ts`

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
- Keep `buildNextcloudWebDavBaseUrl()` and `createWebDavScope()` exported with unchanged signatures for backward compatibility (`createWebDavScope()` returns `NextcloudWebDavScope`).
- Add `buildStandardWebDavBaseUrl(url: string, remoteBaseDir: string): string` and `createPrefixWebDavScope(rootUrl: string, remoteBaseDir: string): ParsedWebDavScope | null`:
  - `buildStandardWebDavBaseUrl()` validates `http://` or `https://` via `normalizeServerUrl(url, "WebDAV server")` (rejecting embedded credentials, query/hash, backslashes, and control characters), preserves the configured root pathname without stripping `/remote.php/dav/...`, trims trailing slashes, and appends `/${encodeWebDavPath(normalizedBaseDir)}` when non-empty.
  - `createPrefixWebDavScope()` extracts decoded, NFC-normalized `rootSegments` from `rootUrl` pathname while rejecting `.` / `..`, control chars, invalid percent-encoding, and path separators inside decoded segments.
- Update `locateScopeBaseStart()` to dispatch on `scope.kind`:
  - `"nextcloud"`: preserves exact existing `/remote.php/dav/files/<user>/<baseSegments>` scan and `NEXTCLOUD_ALT_ENDPOINTS_LOWER` (`index.php`, `public.php`, `status.php`) rejection.
  - `"prefix"`: anchors strictly at segment index `0`, matches `rootSegments` with exact NFC equality (preventing multi-tenant case confusion on case-sensitive WebDAV servers), then matches `baseSegments` case-insensitively to match vault path semantics.
- Parameterize `normalizeServerUrl(rawUrl: string, serverLabel: string = "Nextcloud server")` so existing Nextcloud error messages remain unchanged while standard WebDAV errors report `"WebDAV server URL"`.

### 2.3. Target Registry and Parallel Target Modules (`src/webdav/targets/`)
- **`src/webdav/targets/webdav.ts` (`STANDARD_WEBDAV_TARGET`, `id: "webdav"`):**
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
  - `buildPropfindBody()`: returns pre-built standard 4-property `DAV:` `PROPFIND` XML (`getlastmodified`, `getcontentlength`, `getetag`, `resourcetype`).
  - `buildSingleUploadHeaders()`: returns `{}` (zero proprietary headers).
  - `resolveEndpoint()`: builds `rootUrl`, `baseUrl`, `expectedOrigin`, `rootScope`, and `baseScope` via `buildStandardWebDavBaseUrl()` and `createPrefixWebDavScope()`, with `uploadsRootUrl: undefined`.
- **`src/webdav/targets/nextcloud.ts` (`NEXTCLOUD_TARGET`, `id: "nextcloud"`):**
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
  - `buildPropfindBody()`: returns `STANDARD_PROPFIND_XML_BODY` today (zero wire change in Proposal `029`; extended in Proposal `026` to include `xmlns:oc="http://owncloud.org/ns"` and `<oc:fileid/>`).
  - `buildSingleUploadHeaders(mtimeSeconds)`: returns `{ "X-OC-Mtime": String(mtimeSeconds) }`.
  - `resolveEndpoint()`: builds `rootUrl` (`/remote.php/dav/files/<user>`), `baseUrl`, `uploadsRootUrl` (`/remote.php/dav/uploads/<user>`), `expectedOrigin`, `rootScope`, and `baseScope`.
  - `uploadFileChunked()`: houses the complete Nextcloud OC-Chunked v1 implementation (`MKCOL` / `PUT` / `MOVE /.file` with `OC-Total-Length`, `X-OC-Mtime`, and aborted transfer directory `DELETE` cleanup), moved out of generic `src/webdav/transfers.ts`.
- **`src/webdav/targets/registry.ts`:**
  - Exports `DEFAULT_WEBDAV_TARGET_ID: WebDavTargetId = "nextcloud"`, `getWebDavTarget(id?: WebDavTargetId): WebDavTarget`, `listWebDavTargets(): ReadonlyArray<WebDavTarget>`, and `sanitizeWebDavTargetId(value: unknown): WebDavTargetId` backed by a module-top-level `ReadonlyMap<WebDavTargetId, WebDavTarget>`.
- **Acyclic Module DAG Guarantee:**
  - `src/util/webdav_url.ts` -> `src/utilities.ts` -> `src/webdav/{http,xml_parser,transfers}.ts` -> `src/webdav/targets/{types,webdav,nextcloud,registry}.ts` -> `src/webdav/client.ts` -> `src/sync/*` and `src/settings_*`.
  - Shared transfer primitives (`getChunkSizeBytes`, `getChunkingThresholdBytes`, `reconcileUploadedRemoteItem`, `resolveUploadMtime`, `MAX_CHUNKED_FILE_SIZE_BYTES`, `OCTET_STREAM_CONTENT_TYPE`, `WebDavTransferContext`) stay in `src/webdav/transfers.ts`, which never imports `src/webdav/targets/*`.

### 2.4. Transport, XML Parser, Client, Settings, and Sync Engine Integration
- **`src/webdav/http.ts`:**
  - Update `extractHeaderEtag(headers, fallbackHeaderNames: ReadonlyArray<string> = [])` to prefer RFC 9110 `etag` first and check `fallbackHeaderNames` in order only when `etag` is absent or empty.
- **`src/webdav/xml_parser.ts`:**
  - Add scope-based functions (`isRemoteDirectoryEmptyWithScope`, `parseMultiStatusWithScope`, `parseSingleStatDetailedWithScope`, `parseSingleStatWithScope`) alongside existing signature-compatible wrappers.
  - Extend `buildPropfindBody(extraNamespaces?: Readonly<Record<string, string>>, extraProps?: ReadonlyArray<string>): string` with a zero-allocation fast path returning `STANDARD_PROPFIND_XML_BODY` when called with no arguments.
- **`src/webdav/transfers.ts`:**
  - Retain shared standard transfer operations: `downloadFileWithMetadata()`, `downloadFileChunked()` (RFC 9110 `Range`), `uploadFile()`, and `reconcileUploadedRemoteItem()`.
  - Extend `WebDavTransferContext` with `buildSingleUploadHeaders`, `enforceChunkingThresholdOnSinglePut`, `etagFallbackHeaders`, `supportsMtimeHeader`, and optional `uploadsRootUrl`.
  - In `uploadFile()`: enforce `getChunkingThresholdBytes()` when `enforceChunkingThresholdOnSinglePut` is `true` (Nextcloud) and `MAX_CHUNKED_FILE_SIZE_BYTES` when `false` (Standard WebDAV); omit `headers` when `buildSingleUploadHeaders()` returns an empty object.
  - In `reconcileUploadedRemoteItem()`: pass `ctx.etagFallbackHeaders` to `extractHeaderEtag()`; when `ctx.supportsMtimeHeader` is `false` and `headerEtag !== ""`, parse `Last-Modified` from response headers (falling back to `safeMtime` if omitted) and still fall back to `statRemote()` whenever `headerEtag === ""`.
- **`src/webdav/client.ts`:**
  - Resolve `this.target = getWebDavTarget(config.target)` and `this.endpoint = this.target.resolveEndpoint(...)` in the constructor (eliminating hardcoded `FILES_DAV_MARKER` / `UPLOADS_DAV_MARKER` and `buildNextcloudWebDavBaseUrl` calls).
  - Validate Basic Auth `username` (rejecting empty/invalid usernames per `util.normalizeUsername`) and password (`this.target.emptyPasswordError`) for all targets.
  - Expose `getCapabilities(): Readonly<WebDavTargetCapabilities>` and `getTargetId(): WebDavTargetId`.
  - Use `this.target.buildPropfindBody()`, `this.endpoint.baseScope`, and `this.endpoint.rootScope` across `deleteItem()`, `ensureRemoteBaseDir()`, `listDirectoryWithSelf()`, `probeConnection()`, and `statRemoteDetailed()`.
  - In `probeConnection()`: probe `${this.endpoint.rootUrl}/` using `rootScope`; if `rootResp.status === 403 && this.target.capabilities.fallbackProbeBaseDirOnRootForbidden`, fall through to probing `${this.endpoint.baseUrl}/` and return `{ baseDirExists: false, ok: false, reason: ... }` on `404` instead of false success.
  - In `ensureRemoteBaseDir()`: if `fallbackProbeBaseDirOnRootForbidden` is `true` and an intermediate ancestor returns `403`, verify whether `this.endpoint.baseUrl` already exists as a directory before throwing `403`.
  - In `moveItem()`: treat `405` and `501` as `false` fallback when `this.target.capabilities.fallbackOnMoveNotAllowed` is `true`.
  - In `uploadFileChunked()`: delegate to `this.target.uploadFileChunked(...)`, throwing a descriptive error if the active target does not implement chunked upload.
- **`src/sync/transfers.ts`, `src/sync/engine.ts`, `src/sync/plan_executor.ts`, `src/sync/state.ts`, `src/sync/engine_helpers.ts`:**
  - Add a defensive `resolveClientCapabilities(client)` helper in `src/sync/engine_helpers.ts` (returns `client.getCapabilities()` when present, defaulting to `DEFAULT_WEBDAV_TARGET_ID` capabilities for partial mock clients in unit tests).
  - In `src/sync/transfers.ts`: gate `uploadFileChunked()` on `capabilities.chunkedUpload !== "none"` and `downloadFileChunked()` on `capabilities.supportsRangeDownload`.
  - In `src/sync/engine.ts` and `src/sync/plan_executor.ts`: gate `shouldAttemptPruning` and `reconcileDirectoryEtags()` on `capabilities.supportsRecursiveCollectionEtag` (forcing safe full BFS walks on Standard WebDAV).
  - In `src/sync/state.ts` and `src/sync/engine_helpers.ts`: store optional `remoteTargetId` in `SyncStateStore` (omitted when `"nextcloud"` for `v1` compatibility) and include target ID mismatch in `handleRemoteTargetDrift()` so switching target type resets stale target-specific metadata cleanly.
- **`src/settings_schema.ts`, `src/settings_store.ts`, `src/settings.ts`, `src/main.ts`:**
  - Add `serverTarget: DEFAULT_WEBDAV_TARGET_ID` (`"nextcloud"`) to `DEFAULT_SETTINGS`, add `sanitizeServerTarget(value: unknown): WebDavTargetId` delegating to `sanitizeWebDavTargetId()`, and populate `serverTarget` inside `sanitizeSettings()`.
  - Legacy `data.json` files that omit `serverTarget` hydrate to `serverTarget: "nextcloud"` on load via `sanitizeSettings()` without triggering unnecessary startup writes, and persist `serverTarget: "nextcloud"` automatically on the next settings save (`persistSettingsData()` / `saveSettings()`). Unknown or non-string values sanitize safely back to `"nextcloud"`.
  - Pass `target: resolvedSettings.serverTarget` inside `SettingsStore.getResolvedClientConfig()` so `settings.serverTarget` flows end-to-end into `WebDavClient` and `SyncEngine`.
  - Update `resolveWebDavUrlPreview(..., targetId: WebDavTargetId = DEFAULT_WEBDAV_TARGET_ID)` to delegate to `getWebDavTarget(targetId)` and omit the username-required guard when `!target.capabilities.requiresUsernameInUrl`.
  - In `VaultDavSettingTab` (`src/settings.ts`): keep the visible settings UI unchanged in Proposal `029` (no target selector control yet), re-export `sanitizeServerTarget`, pass `this.pluginInstance.settings.serverTarget` in `refreshResolvedUrlPreview()`, and handle `case "serverTarget":` in `setControlValue()`.
  - Add `public getActiveTargetId(): WebDavTargetId` on `VaultDavPlugin` (`src/main.ts`, returning `sanitizeServerTarget(this.settings.serverTarget)`) as the single target entry point for upcoming target-gated UI and command hooks (`024`, `025`, `027`).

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
- **Upcoming (`Draft`) proposals aligned with Proposal `029`:**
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
- **Internal-Only UI Scope:** `VaultDavSettingTab` displays no target selector control in this proposal; user-facing target selection and dynamic WebDAV UI strings belong to a separate future proposal once standard WebDAV end-to-end UI support is requested. `VaultDavSettings` persists `serverTarget: "nextcloud"` cleanly without breaking existing `data.json` files or secret storage migrations.
- **Obsidian Linter Compliance:** All existing `ui/sentence-case`, `Vault#configDir`, and `settings-tab/*` invariants remain untouched and verified.

## 3. Verification Plan
- `tests/targets.test.ts` (new):
  - Verify `getWebDavTarget()` / `sanitizeWebDavTargetId()` / `listWebDavTargets()` return frozen, immutable target descriptors and fall back to `"nextcloud"` for unknown inputs.
  - Verify `NEXTCLOUD_TARGET` and `STANDARD_WEBDAV_TARGET` capability matrices, `PROPFIND` bodies, single upload headers (`X-OC-Mtime` vs `{}`), and `resolveEndpoint()` outputs (including bare hosts, subpaths, trailing slashes, spaces/Unicode, and rejection of credentials/query/hash/traversal).
- `tests/utilities.test.ts`:
  - Verify `buildStandardWebDavBaseUrl()`, `createPrefixWebDavScope()`, `decodeWebDavHrefWithScope()`, and `inspectInvalidWebDavHrefWithScope()` for root-mounted and subpath standard WebDAV URLs, exact case-sensitive `rootSegments` enforcement, out-of-scope prefix rejection, origin mismatch rejection, and `..` traversal rejection.
- `tests/xml_parser.test.ts`:
  - Verify `parseMultiStatusWithScope()`, `parseSingleStatDetailedWithScope()`, and `isRemoteDirectoryEmptyWithScope()` with both `NextcloudWebDavScope` and `PrefixWebDavScope`, plus `buildPropfindBody()` with optional extra namespaces/properties.
- `tests/client.test.ts`:
  - Verify `WebDavClient` with `target: "nextcloud"` (default) preserves all existing behavior (`OC-ETag`, `X-OC-Mtime`, `OC-Total-Length`, `/remote.php/dav/uploads/`, strict root probe).
  - Verify `WebDavClient` with `target: "webdav"`:
    - Sends zero `X-OC-Mtime`, `OC-Total-Length`, or `/remote.php/dav/` paths.
    - Ignores `OC-ETag` and reads standard `ETag` only.
    - Reconciles `remoteMtime` from `Last-Modified` or fallback `statRemote()` on `PUT`, and allows single `PUT` above `chunkingThresholdMB` up to `MAX_CHUNKED_FILE_SIZE_BYTES`.
    - Rejects direct `uploadFileChunked()` calls cleanly.
    - Handles `probeConnection()` normal root verification, `403`-root fallback to existing `baseUrl` (`ok: true`), and `403`-root + `404`-baseUrl (`ok: false`).
    - Handles `ensureRemoteBaseDir()` `403`-ancestor fallback when `baseUrl` already exists.
    - Returns `false` on `MOVE` `405` and `501` for `"webdav"`, while keeping existing error throws on `"nextcloud"`.
    - Performs RFC 9110 `Range` chunked downloads with `200 OK` fallback.
- `tests/state.test.ts` and `tests/engine.test.ts`:
  - Verify `SyncStateStore` omits `remoteTargetId` for `"nextcloud"`, persists `"webdav"`, and triggers clean target drift reset when switching target IDs even on identical URLs.
  - Verify `SyncEngine` with a `"webdav"` client disables folder ETag pruning (always runs full BFS walk and skips `reconcileDirectoryEtags()`), routes files larger than `chunkingThresholdMB` through `uploadFile()` instead of `uploadFileChunked()`, and keeps full ETag pruning + OC-Chunked v1 active on `"nextcloud"`.
- `tests/settings.test.ts` and `tests/main.test.ts`:
  - Verify `DEFAULT_SETTINGS` includes `serverTarget: "nextcloud"`, legacy `data.json` without `serverTarget` hydrates to `"nextcloud"` on load and writes `serverTarget: "nextcloud"` on save, invalid `serverTarget` values fall back to `"nextcloud"`, and valid `"webdav"` persists cleanly.
  - Verify `resolveWebDavUrlPreview()` for `"webdav"` previews URLs without requiring `username`, while `"nextcloud"` preview behavior remains identical.
  - Verify `VaultDavPlugin.getActiveTargetId()` and `SettingsStore.getResolvedClientConfig()` propagate `settings.serverTarget` end-to-end.
- `tests/obsidian_linter.test.ts` and `scripts/verify.sh`:
  - Verify zero circular imports (`scripts/check-rules.mjs`), zero size advisories (`<= 900` lines per module), TypeScript strict checks, and full Vitest suite pass.

## 4. Implementation Steps
1. Add `ChunkedUploadProtocol`, `WebDavTargetId`, `WebDavTargetCapabilities`, `VaultDavSettings.serverTarget`, `WebDavClientConfig.target`, and `SyncStateData.remoteTargetId` to `src/types.ts`.
2. Generalize `ParsedWebDavScope` (`NextcloudWebDavScope | PrefixWebDavScope`) and add `buildStandardWebDavBaseUrl()`, `createPrefixWebDavScope()`, and optional `serverLabel` in `src/util/webdav_url.ts` and `src/utilities.ts`.
3. Update `extractHeaderEtag()` in `src/webdav/http.ts` to accept `fallbackHeaderNames` and add scope-based parser entry points plus extensible `buildPropfindBody()` in `src/webdav/xml_parser.ts`.
4. Extract Nextcloud OC-Chunked v1 upload out of `src/webdav/transfers.ts` and generalize `WebDavTransferContext`, `uploadFile()`, and `reconcileUploadedRemoteItem()` to honor target capabilities (`supportsMtimeHeader`, `etagFallbackHeaders`, `enforceChunkingThresholdOnSinglePut`).
5. Create `src/webdav/targets/types.ts`, `src/webdav/targets/webdav.ts`, `src/webdav/targets/nextcloud.ts`, and `src/webdav/targets/registry.ts` implementing both targets in parallel with a strictly acyclic import graph.
6. Refactor `src/webdav/client.ts` to resolve its `WebDavTarget` via the registry, expose `getCapabilities()` and `getTargetId()`, use `endpoint.baseScope` / `endpoint.rootScope`, and apply target-driven probe, `ensureRemoteBaseDir`, `MOVE`, and chunked upload dispatch.
7. Wire `serverTarget`, target capabilities, and target-ID drift tracking into `src/sync/state.ts`, `src/sync/engine_helpers.ts`, `src/sync/transfers.ts`, `src/sync/plan_executor.ts`, `src/sync/engine.ts`, `src/settings_schema.ts`, `src/settings_store.ts`, `src/settings.ts`, and `src/main.ts` so legacy configs hydrate and persist `serverTarget: "nextcloud"` cleanly while keeping the UI unchanged.
8. Add comprehensive unit tests in `tests/targets.test.ts` and extend `tests/utilities.test.ts`, `tests/xml_parser.test.ts`, `tests/client.test.ts`, `tests/state.test.ts`, `tests/engine.test.ts`, `tests/settings.test.ts`, and `tests/main.test.ts`.
9. Update `AGENTS.md` architecture entries and align active draft proposals (`024`, `025`, `026`, `027`) during implementation to reference `src/webdav/targets/`, `WebDavTargetCapabilities`, and `VaultDavPlugin.getActiveTargetId()`, then run `scripts/verify.sh`.
