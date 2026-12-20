# Proposal 027: File Explorer Context Menu Actions

- **Status:** Implemented
- **Date:** 2026-12-13
- **Scope:** `src/types.ts`, `src/util/ignore.ts`, `src/utilities.ts`, `src/webdav/targets/types.ts`, `src/webdav/targets/nextcloud.ts`, `src/webdav/targets/webdav.ts`, `src/sync/coordinator.ts`, `src/sync/coordinator_results.ts`, `src/main.ts`, `AGENTS.md`, `README.md`, `CHANGELOG.md`, `tests/utilities.test.ts`, `tests/targets.test.ts`, `tests/main.test.ts`, `tests/obsidian_linter.test.ts`

## 1. Objective
Users frequently want to sync a single note immediately, exclude a specific file or folder without hand-editing glob syntax in settings, or inspect a file or folder in the Nextcloud web UI. This proposal registers contextual actions in Obsidian's `file-menu` for non-excluded files and folders to streamline these workflows safely across Desktop, Android, and iOS.

## 2. Technical Design

### 2.1. Target Capability and Utility Helpers (`src/types.ts`, `src/util/ignore.ts`, `src/utilities.ts`, `src/webdav/targets/`)
- **Target capability & contract (`src/types.ts`, `src/webdav/targets/types.ts`, `nextcloud.ts`, `webdav.ts`):**
  - Extend `WebDavTargetCapabilities` in `src/types.ts` with `readonly supportsWebUiUrl: boolean` (alphabetical position after `supportsRemoteFileId`): `true` in `NEXTCLOUD_CAPABILITIES` (`src/webdav/targets/nextcloud.ts`) and `false` in `STANDARD_WEBDAV_CAPABILITIES` (`src/webdav/targets/webdav.ts`).
  - Add optional `buildWebFileUrl` to `WebDavTarget` in `src/webdav/targets/types.ts` (alphabetical position between `buildSingleUploadHeaders` and `capabilities`):
    ```typescript
    readonly buildWebFileUrl?: (
        serverUrl: string,
        remoteBaseDir: string,
        vaultPath: string,
        isDirectory: boolean,
        remoteFileId?: string
    ) => string;
    ```
  - Leave `buildWebFileUrl` omitted (`undefined`) on `STANDARD_WEBDAV_TARGET`.
- **Ignore pattern builder (`src/util/ignore.ts`, re-exported and exposed on `util` in `src/utilities.ts`):**
  - Add `buildIgnorePatternForPath(path: string, isDirectory: boolean, configDir: string = "", configSyncOptions?: ConfigSyncOptions): string` (alphabetical order in `src/util/ignore.ts`, named export and `util.buildIgnorePatternForPath` in `src/utilities.ts`):
    - Reject control characters or paths failing `normalizeVaultPath(path)` (`normalized === ""`), and reject paths where `isExcludedPath(path, configDir, undefined, configSyncOptions)` is `true` (throwing an `Error`).
    - Reject paths containing `*` or `?` glob metacharacters (throwing an `Error`) because `src/util/ignore.ts` has no wildcard escape syntax and allowing them would risk over-excluding unrelated sibling files.
    - Return `/${normalized}` for files and `/${normalized}/**` for directories. The leading `/` guarantees root-anchored matching (`anchored: true` in `compileSingleIgnoreLine()`) for root-level files and prevents filenames or folders starting with `#` from being discarded as `#` comments by `compileIgnoreInputChunk()`.
    - Enforce `pattern.length <= MAX_IGNORE_PATTERN_LENGTH` (`256`), throwing an `Error` if exceeded so generated rules are always accepted by `compileIgnorePatterns()`.
- **Nextcloud Files web UI URL builder (`src/webdav/targets/nextcloud.ts`):**
  - Define module-level constants `MAX_WEB_UI_URL_INPUT_LENGTH = 4_096` and `NUMERIC_REMOTE_FILE_ID_REGEX = /^[1-9]\d{0,31}$/`.
  - Implement `buildNextcloudWebFileUrl(serverUrl: string, remoteBaseDir: string, vaultPath: string, isDirectory: boolean, remoteFileId?: string): string` (alphabetical order, wired as `NEXTCLOUD_TARGET.buildWebFileUrl`):
    - Reject non-string, oversized (`serverUrl.length > MAX_WEB_UI_URL_INPUT_LENGTH`), or control-character `serverUrl` inputs.
    - Normalize `serverUrl` via `util.normalizeServerUrl(serverUrl, "Nextcloud server")` (enforcing `http://` or `https://` and rejecting embedded credentials, query/hash, whitespace, and backslashes). Before `new URL()` collapses dot segments, inspect raw pathname segments after the authority and reject any `.` or `..` traversal segment, invalid percent-encoding, control character, or decoded `/` or `\`.
    - Derive `instanceBase` by calling `util.buildNextcloudWebDavBaseUrl(normalizedServer, "user", "")` and stripping the trailing `/remote.php/dav/files/user` suffix (preserving subpath Nextcloud installations and handling pasted WebDAV URLs), and capture `expectedOrigin = new URL(instanceBase).origin`.
    - Validate `remoteBaseDir` via `util.normalizeVaultPath(remoteBaseDir)` and `util.isExplicitRootPath(remoteBaseDir)` (throwing `"Invalid Nextcloud remoteBaseDir"` on invalid non-root input).
    - Validate `vaultPath` via `util.normalizeVaultPath(vaultPath)` (throwing `"Invalid Nextcloud vault path"` when empty or invalid).
    - Compute the candidate URL:
      - When `!isDirectory`, normalize `remoteFileId` via `util.normalizeRemoteFileId(remoteFileId)`. If defined and matching `NUMERIC_REMOTE_FILE_ID_REGEX`, build `${instanceBase}/apps/files/files/${normalizedId}`.
      - Otherwise (for directories, missing `remoteFileId`, or non-numeric/malformed `remoteFileId`), resolve the target remote directory: use `normalizedVaultPath` when `isDirectory` is `true` or `util.getParentPathNormalized(normalizedVaultPath)` when `isDirectory` is `false`; join with `normalizedBaseDir` when non-empty; encode each segment via `util.encodeWebDavPath(fullRemoteDir)`; and build `${instanceBase}/apps/files/?dir=/${encodedDir}`.
    - Validate the constructed URL with `new URL(candidate)` before returning, asserting `protocol` is `"https:"` or `"http:"`, `origin === expectedOrigin`, `username === ""`, `password === ""`, `hash === ""`, and `!util.hasControlChars(candidate)`.

### 2.2. Coordinator Support for Manual Targeted Sync and Cached File ID Lookup (`src/sync/coordinator.ts`, `src/sync/coordinator_results.ts`)
- **`SyncCoordinator` (`src/sync/coordinator.ts`):**
  - Track a lifecycle-scoped boolean `hasLoadedStateStore` (reset to `false` in `initializeStores()`).
  - Add `public isResettingSyncIndexState(): boolean` returning `this.isResettingSyncIndex`.
  - Add `public async getCachedRemoteFileId(normalizedPath: string, expectedRemoteTarget: string, expectedTargetId: WebDavTargetId): Promise<string | undefined>`:
    - Return `undefined` if `this.host.isUnloaded()` or `normalizedPath === ""`.
    - Obtain `const store = this.getStateStore()` and `const loadVersion = this.host.getLifecycleVersion()`.
    - Only if `!this.hasLoadedStateStore && store.getRemoteTarget() === "" && !this.host.isSyncing() && !this.isResettingSyncIndex`, lazily call `await store.loadMetadata()` inside `try/catch` (preserving `SyncStateStore`'s `AsyncOperationQueue` serialization while never overwriting in-flight sync or index-reset mutations; on I/O failure return `undefined` without setting `hasLoadedStateStore`). After `await`, return `undefined` if `this.isStale(loadVersion)` or `this.stateStore !== store`, and otherwise set `this.hasLoadedStateStore = true`.
    - Verify `store.getRemoteTarget() !== ""`, `normalizeRemoteTargetKey(store.getRemoteTarget()) === normalizeRemoteTargetKey(expectedRemoteTarget)`, and `store.getRemoteTargetId() === expectedTargetId` so stale or cross-server `remoteFileId` values are never reused after settings drift.
    - Return `record !== undefined && !record.isDirectory ? record.remoteFileId : undefined` from `store.getRecord(normalizedPath)`.
  - Add `public async triggerManualTargetedSync(events: ReadonlyArray<QueuedVaultEvent>): Promise<SyncResult | null>`:
    - Return `null` when `this.host.isUnloaded()` or `events.length === 0`.
    - Enforce the same manual busy, active-conflict, and index-reset guards and notices as `triggerSync("manual")` (`isSyncing()`, `isResolvingConflict()`, `isResettingSyncIndex`).
    - If `sanitizeSyncDirection(this.host.getSettings().syncDirection) === "download_only"`, delegate to `await this.triggerSync("manual")` so `runTargetedSync()`'s zero-I/O `download_only` invariant remains intact while still syncing read-only devices safely.
    - Resolve credentials via `this.host.resolveActiveCredentials()` and notify via `this.notifyConfigFailure("manual", creds.failureState)` on failure; clear `this.lastAutoConfigFailureState = null` on success. Do NOT require `enableRealtimeSync`, and do NOT apply `isAutoSyncPaused` or auto-sync network/battery eligibility gates.
    - Execute via `executeSyncRun({ allowInteractiveModals: true, appPassword: creds.appPassword, execute: (engine, signal) => engine.runTargetedSync(events, signal), isTargeted: true, syncVersion, trigger: "manual" })`.
    - In `executeSyncRun()`, show desktop status bar progress `"Syncing file..."` when `isTargeted && trigger === "manual"` (avoiding the extra `"Starting synchronization..."` toast for single-file syncs). Keep `finalizeSyncRun()`'s `!isTargeted` guard unchanged so single-file sync never consumes the full-sync resume cooldown.
- **Manual targeted result reporting (`src/sync/coordinator_results.ts`):**
  - Thread `trigger` into `notifyCancelledSyncResult(result, isTargeted, trigger)` so `isTargeted && trigger !== "manual"` stays quiet while manual targeted cancellations notify the user (`"Sync cancelled."` or transfer counts).
  - In `handleCompletedSyncResult()`, treat mass-deletion aborts as background-blocked only when `(isTargeted && trigger !== "manual") || result.errors.length > 0` (so manual targeted sync aborts show `"Synchronization aborted by mass deletion safety guard."`), and emit the standard completion notice when `trigger === "manual" || (!isTargeted && hasVisibleSyncChanges(result))`.
  - In `handleSyncRunError()`, notify `"Sync cancelled."` when `!isTargeted || trigger === "manual"` and log `"Synchronization failed:"` (instead of `"Real-time synchronization failed:"`) when `trigger === "manual"`.

### 2.3. Workspace `file-menu` Registration and Actions (`src/main.ts`)
- Keep `src/main.ts` cohesive without introducing an out-of-scope module (`1,060` lines from the `772`-line baseline, advisory `> 900`) by introducing an internal `openExternalUrl(url: string, logMessage: string, noticeMessage: string): boolean` helper (keeping `openLoginFlowPage()` intact as a thin delegate for existing callers and tests, and sharing it with `openPathInNextcloud()`), and caching compiled `this.settings.ignorePatterns` keyed on the raw string for synchronous menu evaluation.
- In `VaultDavPlugin.onload()`, call `this.registerFileMenu()`, which guards `this.app.workspace !== undefined && typeof this.app.workspace.on === "function"` (preserving compatibility with minimal test apps lacking `workspace`) and registers `this.registerEvent(this.app.workspace.on("file-menu", (menu: Menu, file: TAbstractFile) => { this.handleFileMenu(menu, file); }))`.
- In `handleFileMenu(menu: Menu, file: TAbstractFile): void`:
  - Immediately return if `this.isUnloaded` or `!(file instanceof TFile) && !(file instanceof TFolder)` (using `instanceof`, never `as TFile` or `as TFolder`).
  - Normalize `file.path` via `util.normalizeVaultPath(file.path)` and immediately return if `normalized === ""` or `util.isExcludedPath(normalized, this.app.vault.configDir)` (built-in exclusions such as `<config-dir>`, vault root, and hidden entries never show sync menu items).
  - Evaluate `isDirectory = file instanceof TFolder` and `isCustomIgnored = util.isExcludedPath(normalized, this.app.vault.configDir, this.getCompiledIgnoreMatchers())`.
  - Add contextual actions using strict Obsidian Sentence case titles and built-in Lucide icons:
    1. **`"Sync with Nextcloud"`** (icon `"refresh-cw"`; target-agnostic; shown when `this.isConfigured()`, `!this.isSyncing`, `!this.isResolvingConflictState()`, `!this.coordinator.isResettingSyncIndexState()`, and `!isCustomIgnored`):
       - Calls `void this.syncSinglePath(file.path, isDirectory)`.
       - `public async syncSinglePath(path: string, isDirectory: boolean): Promise<SyncResult | null>`: returns `null` when unloaded, invalid, built-in excluded, or matched by `settings.ignorePatterns`. For folders (`isDirectory === true`) or when `sanitizeSyncDirection(this.settings.syncDirection) === "download_only"`, runs `await this.triggerSync("manual")` (synchronizing folder contents with ETag pruning and honoring zero-write `download_only` semantics). For single files in `bidirectional` or `upload_only` mode, runs `await this.coordinator.triggerManualTargetedSync([{ isDirectory: false, path, timestamp: Date.now(), type: "modify" }])` (passing raw `path` to preserve macOS/iOS NFD `fsPath`).
    2. **`"Exclude from sync"`** (icon `"eye-off"`; target-agnostic; shown when `!isCustomIgnored`):
       - Calls `void this.excludePathFromSync(normalized, isDirectory)`.
       - `public async excludePathFromSync(path: string, isDirectory: boolean): Promise<boolean>`: returns `false` when unloaded. Builds the pattern via `util.buildIgnorePatternForPath(path, isDirectory, this.app.vault.configDir)` (notifying `"Could not add ignore pattern for this path."` and returning `false` on error). Re-checks compiled `settings.ignorePatterns` (TOCTOU dedupe; returns `false` silently if already matched). Rejects before mutating if compiled rule count is already `>= util.MAX_IGNORE_PATTERNS` (`500`, notifying `"Ignore pattern limit reached."`). Computes `base = sanitizeIgnorePatterns(this.settings.ignorePatterns)` and `candidate = base.trim() === "" ? pattern : base.endsWith("\n") ? base + pattern : base + "\n" + pattern`, rejecting before mutating if `candidate.length > util.MAX_IGNORE_FILE_BYTES` (`65536`, notifying `"Ignore pattern size limit reached."`). Saves via `await this.saveSettings()` (updating `VaultWatcher` automatically), rolling back `this.settings.ignorePatterns` (if still current, equal to `candidate`, and not unloaded), refreshing `this.configureRealtimeSync()` so `VaultWatcher` does not retain the failed patterns from `saveSettings()`'s `finally` block, and notifying `"Could not save ignore patterns."` on error. On success (and still current lifecycle), notifies `"Added to ignore patterns."` and returns `true`.
    3. **`"Open in Nextcloud"`** (icon `"external-link"`; shown only when `target.capabilities.supportsWebUiUrl` is `true`, `typeof target.buildWebFileUrl === "function"`, `sanitizeServerUrl(this.settings.url) !== ""`, and `!target.capabilities.requiresUsernameInUrl || sanitizeUsername(this.settings.username) !== ""`, using `getWebDavTarget(this.getActiveTargetId())`):
       - Calls `void this.openPathInNextcloud(normalized, isDirectory)`.
       - `public async openPathInNextcloud(path: string, isDirectory: boolean): Promise<boolean>`: guards unload, validates non-excluded `normalized`, verifies active target capability and resolved settings via `this.settingsStore.getResolvedSettings(this.settings)` (so blank `remoteBaseDir` resolves to the vault-name fallback). For non-directory files when `target.capabilities.supportsRemoteFileId` is `true`, resolves `expectedTargetUrl = target.resolveEndpoint(...).baseUrl` and awaits `this.coordinator.getCachedRemoteFileId(normalized, expectedTargetUrl, targetId)`, re-checking lifecycle staleness afterward. Builds the URL via `target.buildWebFileUrl(resolved.url, resolved.remoteBaseDir, normalized, isDirectory, remoteFileId)` inside `try/catch` and opens it with `openExternalUrl(url, "Failed to open Nextcloud file page.", "Could not open the Nextcloud page in your browser.")` (`window.open(url, "_blank", "noopener,noreferrer")`).

### 2.4. Compatibility and Documentation Alignment (`AGENTS.md`, `README.md`, `CHANGELOG.md`)
- Uses Obsidian's standard `workspace.on("file-menu", ...)` event wrapped in `this.registerEvent(...)` (supported on Desktop, Android, and iOS; `isDesktopOnly: false`), zero CSS changes, zero hardcoded `.obsidian` paths, zero `as TFile`/`as TFolder` casts, strict `ui/sentence-case`, and zero external dependencies.
- Update `README.md` (documenting File Explorer context menu actions and updating the **External Browser** row in `## Permissions and Privacy` to cover both **Sign in with Nextcloud** and **Open in Nextcloud**), `CHANGELOG.md` (`## [Unreleased]` -> `### Added`), and `AGENTS.md` (mentioning `file-menu` context actions under `src/main.ts` while keeping `AGENTS.md` under `24,000` bytes).

## 3. Verification Plan
- `tests/utilities.test.ts`:
  - Verify `util.buildIgnorePatternForPath()` returns leading-slash anchored patterns (`/${path}` for files, `/${path}/**` for directories) for root files, nested files, folders, and `#`-prefixed names, verify compiled patterns match only the intended root/nested target (never matching a root filename inside nested folders or skipping `#`-prefixed paths as comments), and verify rejection of empty/invalid/control-char paths, traversal segments, built-in excluded paths, custom non-dot `configDir` paths, `*`/`?` wildcards, and patterns exceeding `MAX_IGNORE_PATTERN_LENGTH`.
- `tests/targets.test.ts`:
  - Verify `NEXTCLOUD_TARGET.capabilities.supportsWebUiUrl === true` and `STANDARD_WEBDAV_TARGET.capabilities.supportsWebUiUrl === false` with `STANDARD_WEBDAV_TARGET.buildWebFileUrl === undefined`.
  - Verify `NEXTCLOUD_TARGET.buildWebFileUrl()` produces properly encoded `https://` and `http://` URLs for root files, nested files (parent directory `?dir=`), nested folders, empty `remoteBaseDir`, spaces/Unicode/query-special characters (`&`, `#`, `?`, `+`, `%`), subpath Nextcloud servers, pasted WebDAV URLs, and valid numeric `remoteFileId` (file-only, falling back to `?dir=` for directories or non-numeric/malformed file IDs), while rejecting invalid schemes, embedded credentials, query/hash, control chars, oversized inputs, raw `serverUrl` dot/traversal segments, invalid `remoteBaseDir`, and empty/traversal `vaultPath`.
- `tests/main.test.ts`:
  - Verify `onload()` tolerates missing `app.workspace` cleanly and registers `file-menu` via `registerEvent()` when `workspace.on` exists.
  - Verify `file-menu` shows expected items and icons for regular `TFile` and `TFolder`, hides all items for vault root, `<config-dir>` (including custom non-dot `configDir`), dot-files, invalid paths, unloaded plugin, or non-`TFile`/`TFolder` objects, hides `"Sync with Nextcloud"` when unconfigured, syncing, resolving conflicts, resetting the sync index, or custom-ignored, hides `"Exclude from sync"` when already matched by `settings.ignorePatterns`, and hides `"Open in Nextcloud"` when `serverTarget === "webdav"` or URL/username is missing.
  - Verify `"Sync with Nextcloud"` triggers manual targeted sync for single files without requiring `enableRealtimeSync` or auto-sync eligibility (with interactive conflict/mass-deletion modals enabled, completion/cancel/abort notices, sync history recording, NFD path preservation, and without resetting full-sync resume cooldown), falls back to full manual sync for folders and in `download_only` mode, and enforces click-time busy/conflict/reset guards.
  - Verify `"Exclude from sync"` appends non-duplicate anchored patterns, saves settings, notifies `"Added to ignore patterns."`, enforces `MAX_IGNORE_PATTERNS` and `MAX_IGNORE_FILE_BYTES` bounds without silent truncation, and rolls back `settings.ignorePatterns` with a notice if `saveSettings()` fails.
  - Verify `"Open in Nextcloud"` uses resolved `remoteBaseDir` fallback, lazily loads `sync-state.json` on cold start to resolve `remoteFileId` when target/targetId match, skips disk reload while a sync or index reset is active so in-flight state is never overwritten, ignores stale `remoteFileId` after target drift, opens validated URLs with `window.open(url, "_blank", "noopener,noreferrer")`, guards unload staleness after `await`, and handles missing or throwing `window.open` safely.
- `tests/obsidian_linter.test.ts`:
  - Verify all new menu titles (`"Sync with Nextcloud"`, `"Exclude from sync"`, `"Open in Nextcloud"`), progress text (`"Syncing file..."`), and notices comply with `ui/sentence-case`, and assert `extractedLiterals` includes the new menu titles and `"Added to ignore patterns."`.

## 4. Implementation Steps
1. Extend `WebDavTargetCapabilities` with `supportsWebUiUrl` in `src/types.ts` and `WebDavTarget` with optional `buildWebFileUrl` in `src/webdav/targets/types.ts`; add `buildIgnorePatternForPath()` in `src/util/ignore.ts` and re-export/expose it on `util` in `src/utilities.ts`; implement `buildNextcloudWebFileUrl()` and `supportsWebUiUrl: true` in `src/webdav/targets/nextcloud.ts`, and set `supportsWebUiUrl: false` in `src/webdav/targets/webdav.ts`.
2. Add `isResettingSyncIndexState()`, `getCachedRemoteFileId()`, and `triggerManualTargetedSync()` to `src/sync/coordinator.ts` and update manual targeted progress/result/cancel/abort handling in `src/sync/coordinator.ts` and `src/sync/coordinator_results.ts`.
3. Register `file-menu` (`registerFileMenu()`, `handleFileMenu()`) and implement `syncSinglePath()`, `excludePathFromSync()`, `openPathInNextcloud()`, and shared `openExternalUrl()` in `src/main.ts` without introducing an out-of-scope module.
4. Add comprehensive unit and linter tests across `tests/utilities.test.ts`, `tests/targets.test.ts`, `tests/main.test.ts`, and `tests/obsidian_linter.test.ts`, update `README.md`, `CHANGELOG.md`, and `AGENTS.md`, and run `scripts/verify.sh`.
