# Proposal 025: Remote Folder Browser and Nextcloud Storage Quota Indicator

- **Status:** Implemented
- **Date:** 2026-12-13
- **Scope:** `src/types.ts`, `src/webdav/targets/nextcloud.ts`, `src/webdav/targets/webdav.ts`, `src/webdav/xml_parser.ts`, `src/webdav/client.ts`, `src/ui/folder_browser_modal.ts`, `src/sync/coordinator_results.ts`, `src/sync/coordinator.ts`, `src/sync/plan_executor.ts`, `src/main.ts`, `src/settings.ts`, `styles.css`, `AGENTS.md`, `README.md`, `CHANGELOG.md`, `tests/targets.test.ts`, `tests/xml_parser.test.ts`, `tests/client.test.ts`, `tests/folder_browser_modal.test.ts`, `tests/settings.test.ts`, `tests/main.test.ts`, `tests/engine.test.ts`, `tests/obsidian_linter.test.ts`

## 1. Objective
Users currently enter **Remote base directory** manually without seeing existing Nextcloud folders, which leads to path typos and duplicate folders. In addition, VaultDAV does not surface available Nextcloud storage quota, so large uploads can fail late with HTTP `507 Insufficient Storage`. This proposal adds a read-only remote folder browser modal in plugin settings and RFC 4331 WebDAV storage quota parsing with connection-test feedback and proactive non-blocking low-space warnings.

## 2. Technical Design

### 2.1. Core Types and Target Capabilities (`src/types.ts`, `src/webdav/targets/nextcloud.ts`, `src/webdav/targets/webdav.ts`)
- Add `RemoteQuotaInfo` in `src/types.ts` (alphabetically between `RemoteItem` and `RemoteWalkOptions`, with alphabetical fields):
  ```typescript
  export interface RemoteQuotaInfo {
      availableBytes: number | null;
      usedBytes: number | null;
  }
  ```
- Extend `WebDavTargetCapabilities` in `src/types.ts` with `readonly supportsQuota: boolean;` (alphabetically between `supportsMtimeHeader` and `supportsRangeDownload`).
- Set `supportsQuota: true` in `NEXTCLOUD_CAPABILITIES` (`src/webdav/targets/nextcloud.ts`) and `supportsQuota: false` in `STANDARD_WEBDAV_CAPABILITIES` (`src/webdav/targets/webdav.ts`), keeping quota probes capability-gated while folder browsing stays target-agnostic across `src/webdav/targets/`.

### 2.2. RFC 4331 Quota XML Builder and Parser (`src/webdav/xml_parser.ts`)
- Hoist module-level constants `QUOTA_PROPFIND_XML_BODY` (requesting `<d:resourcetype/>`, `<d:quota-available-bytes/>`, and `<d:quota-used-bytes/>` under `xmlns:d="DAV:"`) and `SIGNED_INT_REGEX: RegExp = /^[+-]?\d+$/`.
- Export `buildQuotaPropfindBody(): string` returning `QUOTA_PROPFIND_XML_BODY` (zero per-call allocation).
- Export `parseQuotaResponse(xmlText: string, scope?: ParsedWebDavScope | null, expectedOrigin?: string): RemoteQuotaInfo | null`:
  - Validates `xmlText` through `parseXmlDocument(xmlText)` (enforcing `MAX_XML_BODY_LENGTH`, non-empty body, `DTD_OR_ENTITY_REGEX` rejection, redacted `parsererror`, and `<multistatus>` root).
  - Selects the target `<response>` element:
    - When `scope !== undefined`: returns `null` if `scope === null`; otherwise selects the first `<response>` whose `<href>` decodes via `util.decodeWebDavHrefWithScope(href, scope, expectedOrigin)` to `""` (root), enforcing origin and scope pinning.
    - When `scope === undefined`: selects the first `<response>` element in `doc` (returns `null` if none exists).
  - Collects only `HTTP/x.y 200` `<prop>` blocks via `collectOkPropElements(responseEl)` (ignoring `404` or non-200 `<propstat>` entries) and reads the first non-empty trimmed text for `quota-available-bytes` and `quota-used-bytes` via `getElementLocalName()`.
  - Parses each raw quota string strictly:
    - If empty or not matching `SIGNED_INT_REGEX`, map to `null`.
    - If starting with `"-"`, map to `null` (handles Nextcloud/SabreDAV negative sentinels such as `-3` unlimited, `-2` unknown, and `-1` uncomputed without treating them as zero free bytes).
    - Strip an optional leading `"+"`, parse with `Number.parseInt(digits, 10)`: if `!Number.isFinite(parsed) || parsed < 0`, map to `null`; if `!Number.isSafeInteger(parsed)`, clamp to `Number.MAX_SAFE_INTEGER`. Preserve exact `0` as `0`.
  - Returns `null` when both `availableBytes` and `usedBytes` are `null`; otherwise returns `{ availableBytes, usedBytes }` (preserving `usedBytes` even when `availableBytes` is `null`/unlimited).

### 2.3. Client Root Listing and Capability-Gated Quota Probe (`src/webdav/client.ts`)
- Define module-level constant `QUOTA_PROBE_TIMEOUT_MS: number = 10_000`.
- Keep private `sendPropfind()` unchanged for standard `PROPFIND` requests, and send the quota `PROPFIND` directly through `this.requestWithRetry(...)` so `maxRetries: 0` and `timeoutMs: QUOTA_PROBE_TIMEOUT_MS` apply exclusively to advisory quota probes.
- Add `public async getQuota(signal?: AbortSignal): Promise<RemoteQuotaInfo | null>` (alphabetically between `getCapabilities()` and `getRemoteTarget()`):
  - Returns `null` immediately when `!this.target.capabilities.supportsQuota` (zero network calls).
  - Calls `util.throwIfAborted(signal)` before and after the request.
  - Issues `PROPFIND` via ``this.requestWithRetry({ body: buildQuotaPropfindBody(), contentType: XML_CONTENT_TYPE, depth: "0", maxRetries: 0, method: "PROPFIND", path: "/", signal, timeoutMs: QUOTA_PROBE_TIMEOUT_MS }, true, `${this.endpoint.rootUrl}/`)``.
  - If `response.status !== 207 && response.status !== 200` or `response.text.trim() === ""`, returns `null` gracefully.
  - Otherwise returns `parseQuotaResponse(response.text, this.endpoint.rootScope, this.endpoint.expectedOrigin)`.
- Add `public async listDirectories(relativeDirPath: string = "", signal?: AbortSignal): Promise<RemoteItem[]>` (alphabetically between `getTargetId()` and `listDirectory()`):
  - Does not call `assertValidRemoteBaseDir()` so users can browse folders before configuring `remoteBaseDir`.
  - Calls `util.throwIfAborted(signal)` before and after the request.
  - Validates `relativeDirPath`:
    - If `util.isExplicitRootPath(relativeDirPath)` is `true`, uses `normalizedDir = ""`.
    - Otherwise normalizes via `util.normalizeVaultPath(relativeDirPath)` and throws if empty (rejects traversal segments `.`/`..`, colons, control characters, and forbidden object keys), if `util.isExcludedNormalizedPath(normalizedDir, this.configDirLower)` is `true`, or if `util.countNormalizedPathDepth(normalizedDir) > util.MAX_WALK_DEPTH` (`64`).
  - Builds ``targetUrl = normalizedDir === "" ? `${this.endpoint.rootUrl}/` : `${this.endpoint.rootUrl}/${util.encodeWebDavPath(normalizedDir)}/` `` and issues read-only `PROPFIND` (`Depth: "1"`, `isDirectory: true`, `signal`, `targetUrl`) via `this.sendPropfind(...)` using `this.target.buildPropfindBody()`. Never mutates remote folders.
  - Throws `formatStatusError("PROPFIND", normalizedDir || "/", response.status)` when `response.status !== 207 && response.status !== 200`.
  - Parses via `parseMultiStatusWithSelfWithScope(response.text, this.endpoint.rootScope, normalizedDir, { expectedOrigin: this.endpoint.expectedOrigin })`.
  - Filters strictly to `item.isDirectory && !util.isExcludedNormalizedPath(item.path, this.configDirLower)` and sorts deterministically by `path.toLowerCase()` with exact code-unit `path` tie-breaker.

### 2.4. Remote Folder Browser Modal and Settings Integration (`src/ui/folder_browser_modal.ts`, `src/sync/coordinator.ts`, `src/main.ts`, `src/settings.ts`, `styles.css`)
- Create `src/ui/folder_browser_modal.ts` using Obsidian DOM helpers only (zero `innerHTML`, zero inline styles, zero clickable `div`/`span`, zero manual `h1`-`h6` headings):
  - Export `MAX_BROWSE_RENDERED_DIRECTORIES: number = 500`, structural interface `RemoteDirectoryBrowserClient` (`{ readonly listDirectories: (relativeDirPath?: string, signal?: AbortSignal) => Promise<RemoteItem[]> }`), helper `browseRemoteFolderModal(app: App, client: RemoteDirectoryBrowserClient, initialPath: string, configDir: string, signal?: AbortSignal): Promise<string | null>`, and `RemoteFolderBrowserModal extends AbortableModal<string | null>` (`src/ui/ui_utils.ts`).
  - Modal layout and controls (all strict `ui/sentence-case`, native `<button type="button">` for interactive elements):
    - Title via `this.setTitle("Browse remote folders")` and root class `.vaultdav-folder-browser-modal`.
    - Breadcrumb navigation container (`role="navigation"`, `aria-label="Remote folder path"`) with a `"Root"` button plus one button per normalized path segment (the active segment marked with `aria-current="location"` and disabled).
    - Scrollable folder list region (`.vaultdav-folder-browser-list`, `role="region"`, `aria-label="Remote folders"`, `tabindex="0"`):
      - Renders a `"Parent folder"` button row when `currentPath !== ""`.
      - Renders loading text (`"Loading folders..."`, `role="status"`), empty state (`"No subfolders found."`), or error state (redacted via `redactSensitiveText()` plus a `"Retry"` button).
      - Renders up to `MAX_BROWSE_RENDERED_DIRECTORIES` child folder buttons batched via `createFragment(...)` displaying the folder display name via `textContent`; when more exist, appends an informational note (`"Showing first 500 folders."`).
    - Actions `Setting` bar (`.vaultdav-folder-browser-actions`) with `"Cancel"` button (receives default focus on open) and `"Select current folder"` button (`setCta()`).
  - Navigation, race protection, and safety invariants:
    - Maintains a per-navigation `AbortController` and monotonic `requestVersion: number`. Starting a navigation aborts any previous in-flight `listDirectories()` request and ignores stale completions after close or newer navigation.
    - Sanitizes `initialPath` with `util.normalizeVaultPath()`, starting at `""` if empty, excluded (`util.isExcludedPath(initialPath, configDir)`), or deeper than `util.MAX_WALK_DEPTH`. If the initial non-empty `initialPath` fails with an `Error` whose message matches `NOT_FOUND_STATUS_REGEX` (`/\((?:HTTP\s+)?404(?:\s+[^)]*)?\)\s*$/i`, matching `formatStatusError(..., 404)` without false-matching folder names containing `"404"`), automatically falls back once to `""` (root).
    - Disables `"Select current folder"` whenever `currentPath === ""` (so a vault never targets the entire user root on either `"nextcloud"` or `"webdav"`), `isLoading === true`, `loadError !== null`, or `util.isExcludedPath(currentPath, configDir)` is `true`. Re-validates `currentPath` before calling `settleAndClose(normalizedPath)`.
    - `cleanupOnClose()` aborts the active navigation controller, marks the modal closed, and removes `.vaultdav-folder-browser-modal`.
- Wire browsing through `SyncCoordinator` (`src/sync/coordinator.ts`) and `VaultDavPlugin` (`src/main.ts`):
  - Add `public async browseRemoteFolders(initialPath?: string, externalSignal?: AbortSignal): Promise<string | null>` on `SyncCoordinator`:
    - Returns `null` immediately when `this.host.isUnloaded()` or `externalSignal?.aborted === true`.
    - Validates credentials via `this.host.resolveActiveCredentials()`; on failure, notifies with `notifyTestConnectionFailureState(creds.failureState)` and returns `null`.
    - Creates a linked `AbortController`, tracks it in `this.activeConnectionProbes` (so plugin `onunload()` and re-entrant `onload()` abort and close the modal cleanly), and runs client creation + modal execution inside `try/catch/finally`: builds a client via `this.createWebDavClient(this.host.getResolvedSettings(), creds.appPassword)`, invokes `browseRemoteFolderModal(this.host.app, client, initialPath ?? this.host.getSettings().remoteBaseDir, this.host.app.vault.configDir, controller.signal)`, returns `null` if stale (`this.isStale(browseVersion)`) or aborted, catches unexpected non-cancel errors with `log.error("Remote folder browser failed:", err)` and ``log.notify(`Could not open folder browser: ${msg}`)`` (redacted via `log.notify`), and always removes the controller from `this.activeConnectionProbes` and detaches the `externalSignal` listener in `finally`.
  - Add slim facade `public async browseRemoteFolders(initialPath?: string, signal?: AbortSignal): Promise<string | null>` on `VaultDavPlugin` (`src/main.ts`, alphabetically between `applySignedInCredentials()` and `cancelActiveSync()`) delegating to `this.coordinator.browseRemoteFolders(initialPath, signal)`.
- Wire `"Browse..."` button in `VaultDavSettingTab` (`src/settings.ts`):
  - Track `remoteBaseDirInputEl: HTMLInputElement | null = null` (populated in `attachTextSettingControl()` and cleared on dispose/`hide()`) and `browseFoldersCleanup: (() => void) | null = null` (disposed on re-render and `hide()`).
  - In `attachRemoteBaseDirControl(setting)`, attach the text input and add a `"Browse..."` button on the same `Setting` row. While the modal is open, disable the button and abort its `AbortController` if the tab disposes or hides.
  - When `browseRemoteFolders(...)` resolves to a non-empty string while the tab is still active, invoke `const pendingSave: Promise<void> = this.setControlValue("remoteBaseDir", selectedPath)` (which synchronously sanitizes into `this.pluginInstance.settings.remoteBaseDir`, clears `this.draftRemoteBaseDir`, and refreshes the resolved WebDAV URL preview), immediately synchronize `this.remoteBaseDirInputEl.value = this.pluginInstance.settings.remoteBaseDir`, and await `pendingSave` inside a `try/catch` that logs save errors via `log.error`.
- Add scoped modal styles in `styles.css`:
  - Scope all new selectors under `.vaultdav-folder-browser-*` (matching exact classes emitted by `src/ui/folder_browser_modal.ts`, zero dead classes), using Obsidian CSS variables only, logical RTL properties (`padding-inline`, `text-align: start`), selector depth `<= 3`, `overscroll-behavior: contain` on `.vaultdav-folder-browser-list`, matching `:focus-visible` outlines for any `box-shadow: none` reset, `.vaultdav-folder-browser-actions` aligned with `.vaultdav-safety-actions`, and mobile `@media (pointer: coarse)` `min-height: 36px` / `44px` touch targets.

### 2.5. Storage Quota Feedback (`src/sync/coordinator.ts`, `src/sync/coordinator_results.ts`, `src/sync/plan_executor.ts`)
- **Connection test feedback (`src/sync/coordinator.ts`, `src/sync/coordinator_results.ts`):**
  - In `SyncCoordinator.testConnection()`, after `client.probeConnection(controller.signal)` returns `result.ok === true` (and after staleness/abort checks), check `resolveClientCapabilities(client).supportsQuota`.
  - When `true`, fetch `quota = await client.getQuota(controller.signal)` inside a `try/catch`: if stale, aborted, or `isSyncCancelledError(err)`, return `false` without notice; on any other error, log via `log.debug("Storage quota probe failed:", err)` and continue with `quota = null`.
  - Update `notifyTestConnectionResult(result: ConnectionCheckResult, quota?: RemoteQuotaInfo | null): boolean` in `src/sync/coordinator_results.ts`:
    - When `quota !== null && quota !== undefined && quota.availableBytes !== null && Number.isFinite(quota.availableBytes) && quota.availableBytes >= 0`, format available space via `util.formatByteSize(quota.availableBytes)` (for example `"42.50 GB"` or `"0 B"`):
      - `result.ok && result.baseDirExists`: notify `` `Connection to Nextcloud WebDAV succeeded (${availableText} available).` ``.
      - `result.ok && !result.baseDirExists`: notify `` `Connection succeeded (${availableText} available); remote base directory will be created on first sync.` ``.
    - When quota is unavailable or unlimited (`quota === null || quota === undefined || quota.availableBytes === null || !Number.isFinite(quota.availableBytes) || quota.availableBytes < 0`), preserve the exact existing static notices (`"Connection to Nextcloud WebDAV succeeded."` and `"Connection succeeded; remote base directory will be created on first sync."`).
- **Pre-upload low-space warning (`src/sync/plan_executor.ts`):**
  - Compute `plannedUploadBytes` from `buckets.transfers` (`action.type === "upload"` only): look up each normalized path in `indexes.localMap`, skip invalid/excluded paths and files exceeding `resolveMaxFileSizeBytes(runtime.settings.maxFileSizeMB)` (when `> 0`), and sum non-negative finite `localItem.size` values using `addSafeNonNegativeInt()`.
  - Right before `executeTransferPhase()`, if `!cancelled && !isSignalAborted(signal) && plannedUploadBytes > 0 && resolveClientCapabilities(runtime.client).supportsQuota && typeof runtime.client.getQuota === "function"`:
    - Call `await runtime.client.getQuota(signal)` inside a `try/catch`.
    - If `isSyncCancelledError(err) || isSignalAborted(signal)`, set `cancelled = true` (gracefully skipping transfers and saving checkpoint). On any other error, log via `log.debug("Pre-upload quota check failed:", err)` and continue transfers without blocking.
    - When `quota !== null && quota.availableBytes !== null && Number.isFinite(quota.availableBytes) && quota.availableBytes >= 0 && plannedUploadBytes > quota.availableBytes`, build:
      ``const message: string = `Planned upload size exceeds reported Nextcloud available quota (${util.formatByteSize(plannedUploadBytes)} planned, ${util.formatByteSize(quota.availableBytes)} available).`;``
      Call `log.warn(message)`, push `{ kind: "warning", message }` onto `result.events`, and increment `result.summary.warnings += 1` before transfers start (never blocking sync, and emitting no warning when `quota` or `quota.availableBytes` is `null`).

### 2.6. Compatibility Constraints and Documentation
- Executes exclusively via Obsidian `requestUrl` and `DOMParser` (`isDesktopOnly: false`, `minAppVersion: "1.13.2"`), zero external dependencies, zero `innerHTML` or inline styles, strict `ui/sentence-case`, acyclic ES runtime import DAG, and full `Vault#configDir` exclusion safety.
- Update `AGENTS.md` (add `folder_browser_modal` to the `src/ui/` architecture entry within the `24,000`-byte budget), `README.md` (document the remote folder browser and Nextcloud storage quota indicator), and `CHANGELOG.md` (`[Unreleased]`).

## 3. Verification Plan
- `tests/targets.test.ts`:
  - Update `NEXTCLOUD_TARGET.capabilities` (`supportsQuota: true`) and `STANDARD_WEBDAV_TARGET.capabilities` (`supportsQuota: false`) matrix assertions.
- `tests/xml_parser.test.ts`:
  - Verify `buildQuotaPropfindBody()` emits RFC 4331 `quota-available-bytes`, `quota-used-bytes`, and `resourcetype` under `DAV:`.
  - Verify `parseQuotaResponse()` parses positive integers and exact `0`, clamps positive integers above `Number.MAX_SAFE_INTEGER`, maps Nextcloud `-3`/`-2`/`-1` sentinels and non-numeric values to `null`, preserves `usedBytes` when `availableBytes` is unlimited (`-3`), returns `null` when both quota properties are absent or inside non-200 `<propstat>` blocks, enforces optional `scope`/`expectedOrigin` root matching, and rejects empty, oversized, malformed, non-`multistatus`, or DTD/ENTITY XML.
- `tests/client.test.ts`:
  - Verify `listDirectories()` works when `remoteBaseDir` is `""`, queries `endpoint.rootUrl` with `endpoint.rootScope` read-only across both `"nextcloud"` and `"webdav"`, filters out files and excluded paths (including dynamic `configDir`), sorts deterministically, rejects traversal (`..`), excluded, and over-depth paths before network I/O, throws on non-207/200 statuses, and honors `AbortSignal`.
  - Verify `getQuota()` skips network calls when `supportsQuota` is `false` (`"webdav"`), queries `${endpoint.rootUrl}/` with `Depth: "0"` when `true`, returns parsed `RemoteQuotaInfo`, returns `null` on missing properties or non-207/200 status, and propagates `SyncCancelledError` on abort.
- `tests/folder_browser_modal.test.ts` (new):
  - Verify breadcrumb rendering and navigation, `"Parent folder"` navigation, child folder listing with native `<button>` rows, initial `404` fallback to root, root-selection disable guard (`""`), excluded/loading/error selection guards, error redaction and `"Retry"`, rapid-navigation stale-response cancellation, abort on close/external `AbortSignal`, and `MAX_BROWSE_RENDERED_DIRECTORIES` truncation note.
- `tests/settings.test.ts`:
  - Verify the `"Browse..."` button on **Remote base directory** invokes `plugin.browseRemoteFolders()`, disables while open, writes selected paths back to `remoteBaseDir` and the input element, refreshes the resolved WebDAV URL preview, ignores cancelled (`null`) selections, and aborts active browse modals on tab dispose/`hide()`.
- `tests/main.test.ts`:
  - Stub `WebDavClient.prototype.getQuota` in existing `probeConnection`-only mock tests (preventing unmocked `requestUrl` unhandled rejections from `tests/obsidian_mock.ts`), verify `testConnection()` appends formatted available space on Nextcloud when quota is present (including `0 B`), preserves existing notices when quota is unlimited (`null`), absent, or fails with a non-cancel error, skips the quota `PROPFIND` on `"webdav"`, respects unload/external abort during the quota probe, and updates end-to-end `requestUrl` call assertions.
  - Verify `browseRemoteFolders()` handles unconfigured/missing-secret/unsupported-API failure notices, cleans up tracked controllers on unexpected client/modal errors, and aborts open browse modals on plugin `onunload()` and re-entrant `onload()`.
- `tests/engine.test.ts`:
  - Verify `executePlan()` logs the structured `warning` event and increments `result.summary.warnings` when planned upload bytes exceed `availableBytes` (while still executing transfers), skips the quota call when there are no uploads or `supportsQuota` is `false` or `getQuota` is absent on partial mocks, emits no warning when `availableBytes` is `null` (unlimited) or sufficient, continues transfers when `getQuota()` fails with a non-cancel error, and cancels cleanly if aborted during `getQuota()`.
- `tests/obsidian_linter.test.ts`:
  - Add coverage assertions for new UI Sentence-case literals (`"Browse..."`, `"Browse remote folders"`, `"Parent folder"`, `"Select current folder"`, `"Root"`, `"Retry"`) and new `.vaultdav-folder-browser-*` CSS classes; verify all static CSS, ARIA, native-button, and linter rules pass.

## 4. Implementation Steps
1. Add `RemoteQuotaInfo` and `WebDavTargetCapabilities.supportsQuota` in `src/types.ts`, set `supportsQuota: true` in `src/webdav/targets/nextcloud.ts` and `supportsQuota: false` in `src/webdav/targets/webdav.ts`, and add `buildQuotaPropfindBody()` and `parseQuotaResponse()` in `src/webdav/xml_parser.ts`.
2. Add capability-gated `getQuota()` and target-agnostic `listDirectories()` to `WebDavClient` (`src/webdav/client.ts`).
3. Create `src/ui/folder_browser_modal.ts` extending `AbortableModal<string | null>`, add scoped `.vaultdav-folder-browser-*` rules in `styles.css`, wire `browseRemoteFolders()` in `src/sync/coordinator.ts` and `src/main.ts`, and add the `"Browse..."` button and input synchronization in `src/settings.ts`.
4. Add capability-gated quota feedback to `SyncCoordinator.testConnection()` (`src/sync/coordinator.ts`) and `notifyTestConnectionResult()` (`src/sync/coordinator_results.ts`), and add the pre-upload quota warning check in `executePlan()` (`src/sync/plan_executor.ts`).
5. Update `AGENTS.md`, `README.md`, and `CHANGELOG.md`, add/update unit tests across all test files in Scope, and run `scripts/verify.sh` and `scripts/verify.sh --eslint`.
