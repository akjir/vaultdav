# Proposal 020: Per-Device Maximum File Size Filter

- **Status:** Implemented
- **Date:** 2026-12-13
- **Scope:** `src/types.ts`, `src/settings.ts`, `src/sync/state.ts`, `src/sync/engine.ts`, `src/main.ts`, `tests/settings.test.ts`, `tests/state.test.ts`, `tests/engine.test.ts`, `tests/main.test.ts`, `tests/obsidian_linter.test.ts`

## 1. Objective
Mobile devices often have limited local storage and metered bandwidth, making it undesirable to download large PDFs, audio recordings, or video attachments that still need to synchronize between desktop computers. This proposal adds a device-local maximum file size limit (`maxFileSizeMB`) that skips oversized files non-destructively during full (manual and automatic) and real-time synchronization and surfaces clear, bounded Sync Log warnings.

## 2. Technical Design

### 2.1. Settings, Types, and Plugin Wiring (`src/types.ts`, `src/settings.ts`, `src/main.ts`)
- Extend `VaultDavSettings` in `src/types.ts` (alphabetical property order, between `massDeletePercentThreshold` and `pauseAutoSyncOnLowBattery`):
  - `maxFileSizeMB: number` (default: `0`, where `0` disables the user-configured limit and keeps only the engine's hard `1024` MB `MAX_CHUNKED_FILE_SIZE_BYTES` transfer cap; clamped integer `0` to `1024`).
- Extend `SyncStateData` in `src/types.ts` (alphabetical property order, between `ignoreRulesSignature` and `records`):
  - `maxFileSizeMB?: number` (omitted when `0` to remain backward-compatible with existing `sync-state.json` files).
- Export `MAX_USER_FILE_SIZE_MB: number = 1024` in `src/settings.ts` (alphabetical order, between `MAX_SYNC_LOG_RETENTION_DAYS` and `MIN_REALTIME_DEBOUNCE_SECONDS`) and add `maxFileSizeMB: 0` to frozen `DEFAULT_SETTINGS`.
- Add `sanitizeMaxFileSizeMB(value: unknown): number` in `src/settings.ts` (alphabetical order, between `sanitizeMassDeletePercentThreshold` and `sanitizePauseAutoSyncOnLowBattery`):
  - When `typeof value === "number" && Number.isFinite(value) && value >= 0`, return `Math.min(MAX_USER_FILE_SIZE_MB, Math.floor(value))`; otherwise return `DEFAULT_SETTINGS.maxFileSizeMB` (`0`).
- Update `VaultDavSettingTab` in `src/settings.ts`:
  - Add a declarative `type: "number"` item under `"Advanced sync"` immediately after `"Ignore patterns"` (all sync-wide transfer, filter, and safety settings live under `"Advanced sync"`, while `"Mobile and network"` holds auto-sync-only pause toggles):
    - `control`: `{ defaultValue: DEFAULT_SETTINGS.maxFileSizeMB, key: "maxFileSizeMB", max: MAX_USER_FILE_SIZE_MB, min: 0, placeholder: "0", step: 1, type: "number" }`
    - `desc`: `"Skip syncing files larger than this size in MB on this device (0 for no limit)."`
    - `name`: `"Maximum file size"`
  - Wire `"maxFileSizeMB"` in `getControlValue()` (returning `this.pluginInstance.settings.maxFileSizeMB`) and `setControlValue()` (assigning `sanitizeMaxFileSizeMB(parseNumericInput(value))`).
- Wire `maxFileSizeMB` in `src/main.ts` (alphabetical order in each object literal):
  - `loadSettings()`: read `sanitizeMaxFileSizeMB(record.maxFileSizeMB)`.
  - `persistSettingsData()`: persist `sanitizeMaxFileSizeMB(this.settings.maxFileSizeMB)`.
  - `getResolvedSettings()`: include `maxFileSizeMB: sanitizeMaxFileSizeMB(this.settings.maxFileSizeMB)` so `SyncEngine` always receives a sanitized limit even if in-memory settings were mutated.

### 2.2. State Persistence and ETag Pruning Invalidation (`src/sync/state.ts`, `src/sync/engine.ts`)
- Define module-local `const MAX_USER_FILE_SIZE_MB: number = 1024;` in `src/sync/state.ts` and `src/sync/engine.ts` (do not import from `src/settings.ts`, avoiding circular imports through `src/main.ts`).
- Persist `maxFileSizeMB?: number` in `SyncStateStore` (`src/sync/state.ts`) alongside `ignoreRulesSignature`:
  - Add `private maxFileSizeMB: number = 0;` and helper `sanitizeStateMaxFileSizeMB(value: unknown): number` returning `value` when `typeof value === "number" && Number.isFinite(value) && Number.isSafeInteger(value) && value >= 1 && value <= MAX_USER_FILE_SIZE_MB`, else `0`.
  - Add `getMaxFileSizeMB(): number` and `setMaxFileSizeMB(maxFileSizeMB: number): void` (both alphabetical; setter applies `sanitizeStateMaxFileSizeMB`).
  - Omit `maxFileSizeMB` from `SyncStateData` and serialized JSON when `this.maxFileSizeMB === 0`; reset `this.maxFileSizeMB = 0` in `clear()`, `resetForRemoteTarget()`, and `resetInMemoryState()`.
- Integrate `maxFileSizeMB` into `runSync()` (`src/sync/engine.ts`):
  - Resolve `currentMaxFileSizeMB: number = resolveMaxFileSizeMB(this.settings.maxFileSizeMB)` (integer `0..1024`) and `previousMaxFileSizeMB: number = typeof stateData.maxFileSizeMB === "number" ? stateData.maxFileSizeMB : 0`.
  - Require `hasMatchingMaxFileSize = previousMaxFileSizeMB === currentMaxFileSizeMB` alongside `hasMatchingTarget` and `hasMatchingIgnoreRules` to allow `shouldAttemptPruning`. Existing `sync-state.json` files without `maxFileSizeMB` evaluate as `0`, causing zero spurious full walks on upgrade when the setting stays at default `0`.
  - Whenever `maxFileSizeMB` changes (lowered, raised, or cleared to `0`), `shouldAttemptPruning` is `false`, forcing a full remote walk to rediscover previously skipped remote files or transition newly oversized tracked files cleanly.
  - After `executePlan()` completes without abort or cancellation, advance `this.stateStore.setMaxFileSizeMB(currentMaxFileSizeMB)` only when `performedFullWalk && result.errors.length === 0` (matching `ignoreRulesSignature` retry semantics on transfer errors), and save state when `getMaxFileSizeMB()` changed.
- Preserve safety in `reconcileDirectoryEtags()` (`src/sync/engine.ts`):
  - Keep existing tainting for any remote file absent from `stateStore` (including skipped oversized remote files). Folders containing skipped oversized remote files remain unpruned on subsequent syncs so `walkRemote` continues seeing the remote file's size and a smaller or newly created same-named local file can never silently overwrite the oversized remote copy; all other folders retain full ETag caching and pruning.

### 2.3. Non-Destructive Size Filtering and Bounded Warnings (`src/sync/engine.ts`)
- Add helpers in `src/sync/engine.ts`:
  - `resolveMaxFileSizeMB(value: unknown): number`: returns `Math.min(MAX_USER_FILE_SIZE_MB, Math.floor(value))` when `typeof value === "number" && Number.isFinite(value) && value >= 1`, else `0`.
  - `resolveMaxFileSizeBytes(maxFileSizeMB: unknown): number`: multiplies `resolveMaxFileSizeMB(maxFileSizeMB) * BYTES_PER_MB` (safe integer `0` to `1073741824`; `0` disables the user filter).
  - Size comparison is strictly greater (`Number.isFinite(size) && size > effectiveMaxFileSizeBytes`), so files whose size equals `maxFileSizeMB * 1024 * 1024` bytes still sync. Directories are never size-filtered.
- **Bounded Warning Contract:**
  - Reuse `util.MAX_SKIPPED_PATH_WARNINGS` (`100`) and `util.createSkippedPathWarningTracker()`.
  - Emit at most `100` per-file `SyncLogEvent` entries per run with `{ isDirectory: false, kind: "warning", message: "Skipped file exceeding maximum file size limit.", path, size: Math.floor(oversizedSize) }` (when both local and remote exist, use `Math.max(localSize, remoteSize)`), logging a concise `log.warn` message with `redactSensitiveText(path)`.
  - If more than `100` files are skipped in a run, emit one summary event `{ kind: "warning", message: "Skipped <N> additional file(s) exceeding maximum file size limit." }` and log it via `log.warn`.
  - `SyncHistoryStore` and `SyncLogView` already preserve, filter, format, and display `warning` events with `size` and keep runs with `summary.warnings > 0` uncollapsed; scheduled and real-time auto-syncs remain non-intrusive because `hasVisibleSyncChanges()` ignores warnings.
- **Full Sync Planning (`buildSyncPlan()`):**
  - Add backward-compatible optional parameter `maxFileSizeBytes: number = 0` to `buildSyncPlan(...)`, sanitized via `Number.isFinite(maxFileSizeBytes) && maxFileSizeBytes > 0 ? Math.floor(maxFileSizeBytes) : 0` (passed `this.getMaxFileSizeBytes()` from `runSync()`).
  - Keep existing file/directory type-conflict checks before size filtering so a file/directory collision involving an oversized file still resolves as a type-conflict `noop` rather than attempting a destructive disk collision.
  - For non-directory files without type conflicts, when `effectiveMaxFileSizeBytes > 0` and `(local !== undefined && Number.isFinite(local.size) && local.size > effectiveMaxFileSizeBytes) || (remote !== undefined && Number.isFinite(remote.size) && remote.size > effectiveMaxFileSizeBytes)`:
    - Emit no `upload`, `download`, `conflict`, `delete_local`, or `delete_remote` action; both local and remote copies remain untouched.
    - If `state !== undefined`, emit `{ depth, isDirectory: false, path, type: "prune_state" }` so removing the oversized file on one device while the limit is active can never emit `delete_remote` or `delete_local` if `maxFileSizeMB` is later raised or cleared.
    - Mark all canonical ancestor folders in `sizeProtectedLocalDirs` (when `local !== undefined`) and `sizeProtectedRemoteDirs` (when `remote !== undefined`).
    - Record the bounded oversized-file warning once for `path`.
  - Protect ancestor directories during the bottom-up directory pass (when `!keptFolders.has(path)`):
    - When `local !== undefined && remote === undefined && sizeProtectedLocalDirs.has(path)`, emit `noop` (never `delete_local` on a tracked folder holding an oversized local file, and never `create_remote_dir` for an empty remote folder caused solely by a skipped local file).
    - When `local === undefined && remote !== undefined && sizeProtectedRemoteDirs.has(path)`, emit `noop` (never `delete_remote` on a tracked folder holding an oversized remote file, and never `create_local_dir` for an empty local folder caused solely by a skipped remote file).
- **Mass Deletion Accounting and TOCTOU Transfer Guards (`executePlan()`, `executeUpload()`, `executeDownload()`, `executeConflict()`):**
  - Update `countTrackedFiles()` to ignore tracked file records with `maxFileSizeBytes > 0 && Number.isFinite(record.size) && record.size > maxFileSizeBytes` so mass-deletion percentage calculations stay consistent before and after `prune_state`.
  - Enforce `maxFileSizeBytes` defensively during transfers when a file grows between discovery and transfer or a remote `PROPFIND` omits `d:getcontentlength` (`size: 0`) while `GET` returns bytes `> maxFileSizeBytes`:
    - Check `local.size`, `preReadStat.size`, and `content.byteLength` in `executeUpload()`, `remoteSize` and `downloaded.content.byteLength` (before `writeBinary`) in `executeDownload()`, and `local.size` + `remote.size` (checked **before** the `newest_wins` strategy branch so `newest_wins` cannot overwrite an oversized counterpart), `preReadStat.size`, `localBuffer.byteLength`, `remoteBuffer.byteLength`, and `mergedContent.byteLength` in `executeConflict()`.
    - Evaluate `maxFileSizeBytes > 0 && size > maxFileSizeBytes` **before** the hard `MAX_CHUNKED_FILE_SIZE_BYTES` (1 GiB) error check: when `maxFileSizeMB === 0`, the existing 1 GiB refusal error path remains unchanged; when `maxFileSizeMB` is `1..1024`, exceeding `maxFileSizeBytes` signals an internal non-destructive skip caught by `executePlan()` and `runTargetedSync()` that removes any `SyncStateRecord` for the path, taints its ancestor directory chain, records a bounded oversized-file warning (using a dedicated `util.createSkippedPathWarningTracker()` in `executePlan()` with an omitted-count summary warning if `omitted > 0`), and does not add an entry to `result.errors`.
- **Real-Time Targeted Sync (`runTargetedSync()`):**
  - Keep `src/sync/watcher.ts` unchanged (path-only coalescing) so real-time events reach `runTargetedSync()`, which has authoritative local and remote file sizes and can prune stale tracking records and emit Sync Log warnings.
  - Add `maxFileSizeBytes`, `oversizedTracker`, `protectedDeleteDirsLower`, and `warnedOversizedPathsLower` to `TargetedSyncContext`; emit at most one warning per path per targeted run and append the omitted-count summary warning (if `oversizedTracker.omitted > 0`) before returning.
  - `buildTargetedDeletePlan()`: exclude tracked records with `maxFileSizeBytes > 0 && Number.isFinite(record.size) && record.size > maxFileSizeBytes` from mass-deletion delete candidates.
  - `executeTargetedCreateOrModify()`: for files, check `localStat.size > maxFileSizeBytes` before `statRemote()` (avoiding unnecessary network calls), check `remoteItem.size > maxFileSizeBytes` after `statRemote()`, and catch TOCTOU oversized skips thrown by `executeUpload()`, `executeTargetedDownload()`, or `executeTargetedConflict()`. On skip, remove any tracking record, taint ancestor directories, add ancestors to `ctx.protectedDeleteDirsLower`, record the bounded warning, and return `false` (preventing fallback old-path deletion in `executeTargetedRename()` and preventing error recording in `executeTargetedFileEvent()`).
  - `executeTargetedDelete()`:
    - For files, check `state.size > maxFileSizeBytes` before `statRemote()`, check `remoteItem.size > maxFileSizeBytes` after `statRemote()` (blocking both `delete_remote` and the `isRemoteModified` download fallback), and catch TOCTOU oversized skips from the `isRemoteModified` `executeTargetedDownload()` path. On skip, remove the tracking record, taint ancestor directories, add ancestors to `ctx.protectedDeleteDirsLower`, record the bounded warning, and return.
    - For directories, if `ctx.protectedDeleteDirsLower.has(normalizedPath.toLowerCase())`, skip remote directory deletion cleanly (preventing spurious `ENOTEMPTY` errors) and taint its ancestor ETag chain.
  - `executeTargetedRename()`:
    - For files, if `maxFileSizeBytes > 0` and any involved size (`localNewStat.size`, `oldState.size`, `oldRemote.size`, or `newRemote.size`) exceeds `maxFileSizeBytes`, skip atomic `MOVE`, upload, conflict, and old-path deletion; prune oversized tracking record(s) (`oldPath` and/or `newPath`), taint and protect ancestor chains of `oldPath` and `newPath`, record the bounded warning (using `newPath` when `localNewStat` or `newRemote` is oversized, else `oldPath`), and return.
    - For directory renames (`migrateMovedDirectoryState()`), prune any moved descendant file record with `maxFileSizeBytes > 0 && Number.isFinite(record.size) && record.size > maxFileSizeBytes` instead of migrating it under the new path.

### 2.4. Compatibility Constraints
- Device-local setting stored in `<config-dir>/plugins/vaultdav/data.json` (never synced because `Vault#configDir` is excluded).
- Zero external runtime dependencies, `requestUrl`-only networking, `ArrayBuffer` binary safety, and defensive `Number.isFinite()` validation before byte multiplication (`MB * 1024 * 1024`).
- Full Desktop, Android, and iOS compatibility (`isDesktopOnly: false`), Obsidian `>=1.13.2` declarative settings, and strict `ui/sentence-case`.

## 3. Verification Plan
- `tests/settings.test.ts`:
  - Update `DEFAULT_SETTINGS` key and value assertions to include `maxFileSizeMB: 0`.
  - Verify `MAX_USER_FILE_SIZE_MB === 1024` and `sanitizeMaxFileSizeMB()` across valid integers, fractional flooring (`25.9` -> `25`), clamping (`2000` -> `1024`), boundary (`0`, `1024`), and fallback (`-1`, `NaN`, `Infinity`, `"25"`, `null`, `undefined` -> `0`).
  - Verify `"Maximum file size"` renders under `"Advanced sync"` right after `"Ignore patterns"` with `min: 0`, `max: 1024`, `step: 1`, `placeholder: "0"`, and verify `getControlValue("maxFileSizeMB")` / `setControlValue("maxFileSizeMB", ...)` round-trips.
- `tests/state.test.ts`:
  - Verify `SyncStateStore` defaults `getMaxFileSizeMB()` to `0`, omits `maxFileSizeMB` from saved JSON when `0`, persists and reloads valid integers (`1..1024`), rejects invalid/out-of-range values (`0`, `-1`, `12.5`, `1025`, `NaN`, `"10"`, `null`) to `0` on both `setMaxFileSizeMB()` and `load()`, and resets `maxFileSizeMB` on `clear()` and `resetForRemoteTarget()`.
- `tests/engine.test.ts`:
  - Update explicit `VaultDavSettings` fixtures to include `maxFileSizeMB: 0`.
  - Verify `buildSyncPlan()` boundary behavior (`size === maxFileSizeBytes` syncs; `size === maxFileSizeBytes + 1` skips), single-side and two-side oversized skipping with `prune_state`, type-conflict precedence over size filtering, ancestor directory protection (no `delete_local`, `delete_remote`, `create_local_dir`, or `create_remote_dir` caused solely by skipped oversized files), and warning capping (`100` per-file warnings + `1` omitted summary warning).
  - Verify `runSync()` skips oversized local uploads and remote downloads with `warning` events in `SyncResult.events`, leaves already-synced local and remote copies intact when `maxFileSizeMB` is lowered (pruning state non-destructively), invalidates cached folder ETag pruning when `maxFileSizeMB` is raised or cleared to `0` so previously skipped remote files download, does not advance stored `maxFileSizeMB` when a full walk ends with transfer errors, taints directories containing skipped remote oversized files so a smaller same-named local file cannot silently overwrite them, and skips TOCTOU mid-flight growth or oversized `GET` bodies without transfer errors or local disk writes.
  - Verify `runTargetedSync()` enforces `maxFileSizeMB` across create, modify (local or remote oversized), delete (preventing remote deletion, `isRemoteModified` download fallback, and parent directory `ENOTEMPTY` deletion), file rename (blocking atomic `MOVE` and fallback delete when source or destination is oversized), directory rename state pruning, mass-deletion candidate filtering, and bounded warning deduplication.
- `tests/main.test.ts`:
  - Update `DEFAULT_SETTINGS` snapshot assertions and verify `loadSettings()`, `persistSettingsData()`, and `getResolvedSettings()` sanitize and round-trip `maxFileSizeMB` (including negative, overflow, and in-memory mutation cases).
- `tests/obsidian_linter.test.ts`:
  - Add `"Maximum file size"` and `"Skip syncing files larger than this size in MB on this device (0 for no limit)."` to `extractedLiterals` assertions and verify `ui/sentence-case` compliance.

## 4. Implementation Steps
1. Extend `VaultDavSettings` and `SyncStateData` in `src/types.ts` with `maxFileSizeMB` (alphabetical order).
2. Add `MAX_USER_FILE_SIZE_MB`, `DEFAULT_SETTINGS.maxFileSizeMB`, `sanitizeMaxFileSizeMB()`, `"Advanced sync"` declarative setting control, and `getControlValue()`/`setControlValue()` handling in `src/settings.ts`, and wire `loadSettings()`, `persistSettingsData()`, and `getResolvedSettings()` in `src/main.ts`.
3. Add validated, backward-compatible `maxFileSizeMB` persistence (`getMaxFileSizeMB()`, `setMaxFileSizeMB()`, `load()`, `save()`, `clear()`, `resetForRemoteTarget()`) in `src/sync/state.ts`.
4. Implement non-destructive size filtering, ancestor directory protection, `countTrackedFiles()` filtering, `runSync()` ETag pruning invalidation, TOCTOU transfer guards, `runTargetedSync()` create/modify/delete/rename enforcement, and bounded warning capture in `src/sync/engine.ts`.
5. Update existing fixtures and add unit tests across `tests/settings.test.ts`, `tests/state.test.ts`, `tests/engine.test.ts`, `tests/main.test.ts`, and `tests/obsidian_linter.test.ts`.
6. Update `README.md`, `AGENTS.md`, and `CHANGELOG.md` per `update-documentation` and `vaultdav-dev-workflow`, then verify via `scripts/verify.sh` and `scripts/verify.sh --eslint`.
