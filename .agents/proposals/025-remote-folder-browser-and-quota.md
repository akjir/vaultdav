# Proposal 025: Remote Folder Browser and Nextcloud Storage Quota Indicator

- **Status:** Draft
- **Date:** 2026-12-13
- **Scope:** `src/types.ts`, `src/webdav/targets/nextcloud.ts`, `src/webdav/targets/webdav.ts`, `src/webdav/xml_parser.ts`, `src/webdav/client.ts`, `src/ui/folder_browser_modal.ts`, `src/settings.ts`, `src/sync/engine.ts`, `src/main.ts`, `styles.css`, `tests/xml_parser.test.ts`, `tests/client.test.ts`, `tests/folder_browser_modal.test.ts`, `tests/settings.test.ts`, `tests/obsidian_linter.test.ts`

## 1. Objective
Users currently enter **Remote base directory** manually without seeing existing Nextcloud folders, which leads to path typos and duplicate folders. In addition, VaultDAV does not surface available Nextcloud storage quota, so large uploads can fail late with HTTP `507 Insufficient Storage`. This proposal adds a read-only remote folder browser modal in plugin settings and RFC 4331 WebDAV storage quota parsing with proactive low-space warnings.

## 2. Technical Design

### 2.1. WebDAV Quota Parsing and Root Listing (`src/types.ts`, `src/webdav/xml_parser.ts`, `src/webdav/client.ts`)
- Define `RemoteQuotaInfo` in `src/types.ts`:
  ```typescript
  export interface RemoteQuotaInfo {
      availableBytes: number | null;
      usedBytes: number | null;
  }
  ```
- Extend `WebDavTargetCapabilities` in `src/types.ts` with `readonly supportsQuota: boolean` (`true` in `src/webdav/targets/nextcloud.ts`, `false` in `src/webdav/targets/webdav.ts`) so quota probes stay capability-gated while folder browsing remains target-agnostic across `src/webdav/targets/`.
- Add a shared RFC 4331 `buildQuotaPropfindBody()` and `parseQuotaResponse(xmlText: string)` in `src/webdav/xml_parser.ts`:
  - Requests `<d:quota-available-bytes/>` and `<d:quota-used-bytes/>` alongside `<d:resourcetype/>`.
  - Handles Nextcloud/SabreDAV negative sentinel values (such as `-3` for unlimited quota or `-2` for unknown) by mapping negative or non-finite values to `null` (never treating them as zero free bytes).
- Extend `WebDavClient` in `src/webdav/client.ts`:
  - `public async listDirectories(relativeDirPath: string = "", signal?: AbortSignal): Promise<RemoteItem[]>`: target-agnostic read-only `PROPFIND` (`Depth: 1`) against `this.endpoint.rootUrl` + validated `relativeDirPath` parsed with `this.endpoint.rootScope` (for both `"nextcloud"` and `"webdav"`), returning only non-excluded child directories sorted alphabetically. Never mutates remote folders.
  - `public async getQuota(signal?: AbortSignal): Promise<RemoteQuotaInfo | null>`: returns `null` immediately when `!this.target.capabilities.supportsQuota`; otherwise issues `PROPFIND` (`Depth: 0`) on `${this.endpoint.rootUrl}/` and returns parsed `RemoteQuotaInfo` (returning `null` gracefully if the server omits quota properties).

### 2.2. Remote Folder Browser Modal (`src/ui/folder_browser_modal.ts`, `src/settings.ts`, `styles.css`)
- Implement `RemoteFolderBrowserModal extends Modal`:
  - Displays current Nextcloud path breadcrumbs, a `"Parent folder"` navigation row when inside a subfolder, a scrollable list of child folders, loading/error states, `"Cancel"` button (default focus), and `"Select current folder"` (`setCta()`, disabled at user root `""` so a vault never targets the entire Nextcloud user root).
  - Enforces path traversal rejection and `util.isExcludedPath(..., configDir)` before allowing selection.
  - Cancels any in-flight `PROPFIND` request via `AbortController` on modal close.
- In `VaultDavSettingTab` (`src/settings.ts`):
  - Add a `"Browse..."` button on the **Remote base directory** setting row that opens `RemoteFolderBrowserModal` using the current configured credentials and writes the chosen folder path into `remoteBaseDir`, refreshing the resolved WebDAV URL preview.
  - Scope modal styles under `.vaultdav-folder-browser-*` in `styles.css` using Obsidian CSS variables and accessible focus-visible rules.

### 2.3. Storage Quota Feedback (`src/main.ts`, `src/sync/engine.ts`)
- During `testConnection()`, optionally fetch `client.getQuota()` (only when `getWebDavTarget(this.getActiveTargetId()).capabilities.supportsQuota` is `true`, via `VaultDavPlugin.getActiveTargetId()`) and include available space in the success notice or settings feedback when present (for example `"Connection to Nextcloud WebDAV succeeded (42.5 GB available)."`).
- During `SyncEngine.executePlan()`, if quota info is available and total planned upload bytes exceed `availableBytes`, log a structured `warning` event (`"Planned upload size exceeds reported Nextcloud available quota."`) in the Sync Log before transfers start (without blocking if the server reports `null`/unlimited).

### 2.4. Compatibility Constraints
- Executes exclusively via Obsidian `requestUrl` (`isDesktopOnly: false`), zero external dependencies, zero `innerHTML`, strict `ui/sentence-case`, and full `Vault#configDir` exclusion safety.

## 3. Verification Plan
- `tests/xml_parser.test.ts`:
  - Verify `parseQuotaResponse()` parses positive integer byte counts, maps Nextcloud `-3`/`-2` unlimited/unknown sentinels to `null`, rejects malformed/DTD XML, and ignores non-200 propstats.
- `tests/client.test.ts`:
  - Verify `listDirectories()` queries `endpoint.rootUrl` with `endpoint.rootScope` read-only across both targets, filters out files and excluded paths, rejects traversal segments (`..`), and supports `AbortSignal`.
  - Verify `getQuota()` skips network requests when `supportsQuota` is `false` and returns parsed quota or `null` when properties are absent.
- `tests/folder_browser_modal.test.ts` and `tests/settings.test.ts`:
  - Verify folder navigation, parent traversal, root-selection disable guard, abort on close, and writing selected path back to `remoteBaseDir`.
- `tests/obsidian_linter.test.ts`:
  - Verify all new labels, notices, and CSS classes pass static linter checks.

## 4. Implementation Steps
1. Add `RemoteQuotaInfo` and `WebDavTargetCapabilities.supportsQuota` to `src/types.ts` (set `true` in `src/webdav/targets/nextcloud.ts`, `false` in `src/webdav/targets/webdav.ts`), and add shared `buildQuotaPropfindBody()` / `parseQuotaResponse()` in `src/webdav/xml_parser.ts`.
2. Add target-agnostic `listDirectories()` and capability-gated `getQuota()` methods to `WebDavClient` (`src/webdav/client.ts`).
3. Create `src/ui/folder_browser_modal.ts`, add `.vaultdav-folder-browser-*` rules to `styles.css`, and wire the `"Browse..."` button in `src/settings.ts`.
4. Surface quota details in `testConnection()` (`src/main.ts`) and optional pre-upload quota warnings in `SyncEngine` (`src/sync/engine.ts`).
5. Add unit tests across all files in Scope and run `scripts/verify.sh`.
