# Proposal 023: Sync Direction Modes and State Recovery Commands

- **Status:** Implemented
- **Date:** 2026-12-13
- **Scope:** `src/types.ts`, `src/settings_schema.ts`, `src/settings.ts`, `src/main.ts`, `src/sync/coordinator.ts`, `src/sync/scheduler.ts`, `src/sync/engine.ts`, `src/sync/engine_helpers.ts`, `src/sync/planner.ts`, `src/sync/plan_executor.ts`, `src/sync/conflicts.ts`, `src/sync/transfers.ts`, `src/sync/targeted.ts`, `src/sync/targeted_events.ts`, `src/webdav/walk.ts`, `src/ui/safety_modal.ts`, `tests/settings.test.ts`, `tests/engine.test.ts`, `tests/main.test.ts`, `tests/safety_modal.test.ts`, `tests/client.test.ts`, `tests/obsidian_linter.test.ts`, `README.md`, `AGENTS.md`, `CHANGELOG.md`

## 1. Objective
VaultDAV currently supports only bidirectional synchronization and provides no user-facing recovery tools when local sync metadata becomes stale after external server restores or Nextcloud backup rollbacks. This proposal adds per-device sync direction modes (`Bidirectional`, `Download only`, and `Upload only`) and two explicit recovery commands: **Force full remote scan** (bypassing folder ETag pruning) and **Reset local sync index** (clearing `sync-state.json` safely with user confirmation).

## 2. Technical Design

### 2.1. Types, Settings Schema, and Declarative UI (`src/types.ts`, `src/settings_schema.ts`, `src/settings.ts`)
- Extend `src/types.ts` (alphabetical type and property order):
  - `export type SyncDirection = "bidirectional" | "download_only" | "upload_only";` (between `SyncActionType` and `SyncEventKind`).
  - `export interface SyncRunOptions { forceFullWalk?: boolean; }` (between `SyncResult` and `SyncRunRecord`).
  - Add `syncDirection: SyncDirection;` to `VaultDavSettings` (between `startupSyncDelaySeconds` and `syncInterval`).
- Extend `src/settings_schema.ts` (alphabetical order):
  - Add `syncDirection: "bidirectional"` to frozen `DEFAULT_SETTINGS`.
  - Add `export function sanitizeSyncDirection(value: unknown): SyncDirection` returning `value` when it equals `"bidirectional"`, `"download_only"`, or `"upload_only"`, else `DEFAULT_SETTINGS.syncDirection` (`"bidirectional"`).
  - Include `syncDirection: sanitizeSyncDirection(readOwnProperty(record, "syncDirection"))` in `sanitizeSettings()`. `SettingsStore` (`src/settings_store.ts`) already delegates `loadSettings()`, `persistSettingsData()`, and `getResolvedSettings()` to `sanitizeSettings()`, so legacy `data.json` files without `syncDirection` default cleanly to `"bidirectional"` and mutated in-memory settings are always sanitized before reaching `SyncEngine`.
- Extend `src/settings.ts`:
  - Import and re-export `sanitizeSyncDirection` from `./settings_schema` (alphabetical order).
  - In `VaultDavSettingTab.getSettingDefinitions()`, add a declarative `type: "dropdown"` control as the first item under `"Advanced sync"` (immediately before `"Chunking threshold"`):
    - `control`: `{ defaultValue: DEFAULT_SETTINGS.syncDirection, key: "syncDirection", options: { bidirectional: "Bidirectional (default)", download_only: "Download only (mirror remote)", upload_only: "Upload only (push local)" }, type: "dropdown" }`
    - `desc`: `"Choose whether this device syncs both ways, downloads remote changes only, or uploads local changes only."`
    - `name`: `"Sync direction"`
  - In `VaultDavSettingTab.setControlValue()`, handle `case "syncDirection":` by assigning `sanitizeSyncDirection(value)` and calling `await this.pluginInstance.saveSettings()` (which invokes `configureRealtimeSync()` so switching to or from `"download_only"` immediately suspends or restores the real-time watcher without altering `enableRealtimeSync`).

### 2.2. One-Way Sync Semantics and Full-Walk Override (`src/sync/engine.ts`, `src/sync/engine_helpers.ts`, `src/sync/planner.ts`, `src/sync/plan_executor.ts`, `src/sync/conflicts.ts`, `src/sync/transfers.ts`, `src/sync/targeted.ts`, `src/sync/targeted_events.ts`, `src/sync/scheduler.ts`, `src/sync/coordinator.ts`, `src/webdav/walk.ts`)
- **Read-Only Remote Discovery in `download_only` (`src/sync/engine.ts`, `src/webdav/walk.ts`):**
  - Sanitize `syncDirection: SyncDirection = sanitizeSyncDirection(this.settings.syncDirection)` in `SyncEngine.runSync()` and pass it as the 8th argument to `buildSyncPlan(...)`.
  - When `syncDirection === "download_only"`, skip `this.client.ensureRemoteBaseDir(signal)` so `MKCOL` is never sent. `walkRemote()` probes the remote base directory read-only (`PROPFIND Depth: 1`), throwing `HTTP 404` if missing rather than creating a remote directory or treating remote as empty.
  - Harden `walkRemote()` in `src/webdav/walk.ts` so on `isRootBatch` (`dirPath === ""`), if `entry.self !== null && !entry.self.isDirectory`, it throws `new Error('WebDAV PROPFIND "" failed (remote path is not a directory)')` with zero extra requests.
- **Deterministic Planning Truth Table (`src/sync/planner.ts`, `src/sync/engine_helpers.ts`):**
  - Extend `buildSyncPlan(...)` with backward-compatible optional parameter `syncDirection: SyncDirection = "bidirectional"`, sanitized via `sanitizeSyncDirection(syncDirection)`.
  - Centralize `REMOTE_MODIFIED_DELETE_WARNING_MESSAGE = "Skipped remote deletion because the remote file was modified."`, `recordRemoteModifiedDeleteWarning(...)`, and `appendRemoteModifiedDeleteSummaryWarning(...)` (emitting `"Skipped <N> additional remote deletion(s) because remote files were modified."` when `tracker.omitted > 0`) in `src/sync/engine_helpers.ts`, mirroring the existing oversized-file warning helper pattern and capping per-file warnings at `util.MAX_SKIPPED_PATH_WARNINGS`.
  - Track `directionProtectedLocalDirs: Set<string>` and `directionProtectedRemoteDirs: Set<string>` using the existing canonical ancestor-marking helper (alongside `sizeProtectedLocalDirs` and `sizeProtectedRemoteDirs`).
  - Keep existing type-conflict checks and `maxFileSizeBytes` checks first so those invariants hold identically in all directions.
  - **File actions (`planFileAction`):**
    - `local === undefined && remote === undefined`: emit `prune_state` if `stateRec !== undefined` (all modes).
    - `local !== undefined && remote !== undefined`: mark parent kept, then:
      - `stateRec !== undefined && !localMod && !remoteMod`: `noop` (all modes).
      - `stateRec !== undefined && localMod && !remoteMod`: `upload` in `bidirectional`/`upload_only`; `noop` in `download_only` (preserve local edit untouched without uploading).
      - `stateRec !== undefined && !localMod && remoteMod`: `download` in `bidirectional`/`download_only`; `noop` in `upload_only` (ignore remote modification without overwriting local).
      - `stateRec !== undefined && localMod && remoteMod`, or `stateRec === undefined && !isMetadataEqual(local, remote)` (conflict):
        - `bidirectional`: `conflict` (with reserved `conflictCopyPath`).
        - `download_only`: `conflict` (with reserved `conflictCopyPath`; executed locally without remote writes per Conflict Execution below).
        - `upload_only`: `upload` (local overwrites remote with zero local writes).
      - `stateRec === undefined && isMetadataEqual(local, remote)`: `noop` (all modes; refreshes state metadata).
    - `local !== undefined && remote === undefined` (local-only):
      - `bidirectional`: existing logic (`upload` if untracked or `localMod`, else `delete_local`).
      - `download_only`: if `stateRec !== undefined && !isLocalModified(local, stateRec)`, emit `delete_local` (protected by Mass Deletion Safety Guard). Otherwise (untracked local-only or locally modified file deleted on remote), keep local file untouched: mark all canonical ancestors in `directionProtectedLocalDirs`, emit `prune_state` if `stateRec !== undefined`, else emit `noop`.
      - `upload_only` (push local): mark parent kept and emit `upload` (pushes new, edited, and remotely deleted local files to restore remote).
    - `local === undefined && remote !== undefined` (remote-only):
      - `bidirectional`: existing logic (`download` if untracked or `remoteMod`, else `delete_remote`).
      - `download_only` (mirror remote): mark parent kept and emit `download` (fetches new, edited, and locally deleted remote files to mirror remote).
      - `upload_only`: if `stateRec === undefined`, emit `noop` and mark all canonical ancestors in `directionProtectedRemoteDirs`. If `stateRec !== undefined && isRemoteModified(remote, stateRec)`, do not download and do not delete the modified remote file: mark all canonical ancestors in `directionProtectedRemoteDirs`, emit `prune_state`, and record a bounded warning (`"Skipped remote deletion because the remote file was modified."` with `path`, `isDirectory: false`). If `stateRec !== undefined && !isRemoteModified(remote, stateRec)`, emit `delete_remote` (protected by Mass Deletion Safety Guard).
  - **Directory actions (`planDirectoryAction`):**
    - `local !== undefined && remote !== undefined`: mark parent kept and emit `noop` (all modes).
    - `local === undefined && remote === undefined`: if `keptFolders.has(path)`, emit `create_local_dir` + `create_remote_dir` (`bidirectional`), `create_local_dir` only (`download_only`), or `create_remote_dir` only (`upload_only`); else emit `prune_state` if `stateRec !== undefined`.
    - `local !== undefined && remote === undefined`:
      - `bidirectional`: existing logic.
      - `download_only`: never emit `create_remote_dir`. If `keptFolders.has(path)`, `sizeProtectedLocalDirs.has(path)`, `directionProtectedLocalDirs.has(path)`, or `stateRec === undefined || !stateRec.isDirectory`, mark canonical ancestors in `directionProtectedLocalDirs` and emit `noop`. Otherwise (`stateRec.isDirectory`), emit `delete_local`.
      - `upload_only`: never emit `delete_local`. If `sizeProtectedLocalDirs.has(path) && !keptFolders.has(path)`, emit `noop`; otherwise mark parent kept and emit `create_remote_dir` (restoring remotely deleted folders as well as creating new ones).
    - `local === undefined && remote !== undefined`:
      - `bidirectional`: existing logic.
      - `download_only`: never emit `delete_remote`. If `sizeProtectedRemoteDirs.has(path) && !keptFolders.has(path)`, emit `noop`; otherwise mark parent kept and emit `create_local_dir` (restoring locally deleted folders as well as creating new ones).
      - `upload_only`: never emit `create_local_dir`. If `keptFolders.has(path)`, `sizeProtectedRemoteDirs.has(path)`, `directionProtectedRemoteDirs.has(path)`, or `stateRec === undefined || !stateRec.isDirectory`, mark canonical ancestors in `directionProtectedRemoteDirs` and emit `noop`. Otherwise (`stateRec.isDirectory`), emit `delete_remote`.
  - **Remote File Rename Detection (`applyRemoteFileRenameMatches`):**
    - Enabled in `bidirectional` and `download_only` (`rename_local` mirrors remote Nextcloud `oc:fileid` renames via `FileManager#renameFile` with zero remote writes).
    - Disabled in `upload_only` (`if (effectiveSyncDirection === "upload_only") return actions;` so `rename_local` is never emitted).
- **Conflict Execution, Plan Execution Guards, and State Integrity (`src/sync/conflicts.ts`, `src/sync/plan_executor.ts`, `src/sync/transfers.ts`):**
  - **Conflict resolution (`src/sync/conflicts.ts`):**
    - Sanitize `syncDirection = sanitizeSyncDirection(ctx.settings.syncDirection)`.
    - In `download_only`: bypass `newest_wins` and `interactive` (`interactiveResolver = null`, skip `executeNewestWinsConflict`), run `executeBufferConflict()` (using `largeConflictGate` for large buffers). Byte-identical files update sync state only (`resolution: "identical"`, zero copies, zero remote writes). Differing files execute `executeKeepBothConflict()` in local-only mode: write local content to a local `.conflict-*` copy, skip `uploadAndRecordConflictFile()` (leaving `bytesUploaded = 0`, emitting no ignore-rule warning, and keeping the `.conflict-*` path untracked in `stateStore` so future `download_only` syncs never delete it), write remote content to the original path, and upsert `stateStore` for the original path with remote metadata.
    - In `upload_only` (defense-in-depth if `executeConflict()` is invoked directly): after the existing path-exclusion, existence/directory, abort, and oversized-file checks, upload local directly via `ctx.executeUpload()` without local disk writes and return `{ bytesDownloaded: 0, bytesUploaded: uploadedSize, resolution: "newest_wins_local", size: uploadedSize }`.
  - **Defense-in-depth plan and transfer guards (`src/sync/plan_executor.ts`, `src/sync/transfers.ts`):**
    - At the start of `executePlan()`, normalize `plan.actions` for the active `syncDirection` before calling `evaluateMassDeletionRisk()` and `bucketAndPreparePlanActions()`:
      - `download_only`: drop `delete_remote` actions and convert `create_remote_dir` and `upload` actions to `noop` (preserving ancestor protection in `protectedDeleteDirsLower` while executing zero remote mutations).
      - `upload_only`: drop `delete_local` actions, convert `create_local_dir`, `download`, and `rename_local` actions to `noop` (preserving ancestor protection in `protectedDeleteDirsLower` while executing zero local mutations), and rewrite any stray `conflict` action to `upload`.
    - Add direction guards in `src/sync/transfers.ts`: `executeUpload()` throws `"Upload refused in download-only mode: <path>"` when `sanitizeSyncDirection(ctx.settings.syncDirection) === "download_only"`, and `executeDownload()` throws `"Download refused in upload-only mode: <path>"` when `sanitizeSyncDirection(ctx.settings.syncDirection) === "upload_only"`.
    - Preserve existing Mass Deletion Safety Guard behavior on permitted deletions (`delete_local` in `download_only`, `delete_remote` in `upload_only`).
  - **`refreshNoopStateRecord()` integrity (`src/sync/plan_executor.ts`):**
    - For non-directory files (`!isDir`), return `false` unless local and remote are actually synchronized: when `existing === undefined`, require `isMetadataEqual(local, remote)`; when `existing !== undefined`, require `!isLocalModified(local, existing) && !isRemoteModified(remote, existing)` (removing the legacy `isMetadataEqual && (isLocalModified || isRemoteModified)` refresh clause so equal `(mtime, size)` cannot mask a remote ETag change in `upload_only` or a `localMtime` drift in `download_only`). This prevents diverged one-way `noop` pairs from corrupting `sync-state.json` and ensures `reconcileDirectoryEtags()` continues tainting directories containing unsynced remote changes.
- **Real-Time Watcher and Targeted Sync (`src/sync/scheduler.ts`, `src/sync/coordinator.ts`, `src/sync/targeted.ts`, `src/sync/targeted_events.ts`):**
  - **`download_only`:**
    - `SyncScheduler.configureRealtimeSync()` clears and suspends the watcher whenever `!settings.enableRealtimeSync || sanitizeSyncDirection(settings.syncDirection) === "download_only"`, without mutating `settings.enableRealtimeSync`.
    - `SyncScheduler` watcher `onOverflow`, `SyncCoordinator.triggerTargetedSync()`, and `SyncCoordinator.isPostEligibilitySyncAllowed()` also reject targeted runs when `sanitizeSyncDirection(settings.syncDirection) === "download_only"`.
    - `runTargetedSync()` returns an empty `SyncResult` immediately (before `loadCustomIgnoreMatchers()` or `ensureRemoteBaseDir()`) when `sanitizeSyncDirection(runtime.settings.syncDirection) === "download_only"`.
  - **`upload_only`:**
    - Real-time watcher stays active when `enableRealtimeSync === true`.
    - In `executeTargetedFileTransfer()` (`src/sync/targeted_events.ts`), when `syncDirection === "upload_only"` and `remoteItem !== null`:
      - If `state !== undefined && !localMod && remoteMod`: call `addTaintedDirectoryChain(ctx.taintedDirsLower, normalizedPath, false)` and return without downloading.
      - If `state !== undefined && localMod && remoteMod`, or `state === undefined && !isMetadataEqual(localItem, remoteItem)`: fall through to `ensureRemoteAncestors()` + `executeUpload()` so local overwrites remote with zero local writes.
    - In `executeTargetedDelete()` (`src/sync/targeted_events.ts`), when `syncDirection === "upload_only"` and `!isDirectory && isRemoteModified(remoteItem, state)`: do not call `executeTargetedDownload()` and do not delete the modified remote file; instead protect and taint ancestor directories, remove the stale state record (`stateStore.removeRecord(normalizedPath)`), and record a bounded Sync Log warning via `recordRemoteModifiedDeleteWarning()` using a dedicated `remoteModifiedDeleteTracker` on `TargetedSyncContext` (with `runTargetedSync()` calling `appendRemoteModifiedDeleteSummaryWarning()` before returning).
    - Existing fallback rename logic in `src/sync/targeted_rename.ts` delegates to `executeTargetedCreateOrModify()` and `executeTargetedDelete()` and deletes case-only stale remote files only when `!isRemoteModified(oldRemote, oldState)`, requiring no edits in `targeted_rename.ts`.
- **Full-Walk Override (`src/sync/engine.ts`, `src/sync/coordinator.ts`, `src/main.ts`):**
  - Extend signatures with backward-compatible optional `options?: SyncRunOptions`:
    - `SyncEngine.runSync(signal?: AbortSignal, options?: SyncRunOptions): Promise<SyncResult>`
    - `SyncCoordinator.triggerSync(trigger: SyncRunTrigger = "manual", options?: SyncRunOptions): Promise<SyncResult | null>`
    - `VaultDavPlugin.triggerSync(trigger: SyncRunTrigger = "manual", options?: SyncRunOptions): Promise<SyncResult | null>`
  - In `SyncEngine.runSync()`, compute `const forceFullWalk: boolean = options?.forceFullWalk === true;` and gate `shouldAttemptPruning` with `!forceFullWalk && ...`. Do not modify `sync-state.json` before scanning. Upon clean completion (`result.aborted !== true && result.cancelled !== true && result.errors.length === 0`), the existing `performedFullWalk` path resets `syncsSinceFullWalk = 0` and persists `sync-state.json` when changed; errors, abort, or cancellation preserve the prior `syncsSinceFullWalk` count.

### 2.3. Recovery Commands and Confirmation Modal (`src/main.ts`, `src/sync/coordinator.ts`, `src/ui/safety_modal.ts`)
- Register two commands in `VaultDavPlugin.registerRibbonAndCommands()` (no plugin ID/name prefix, no default hotkeys, strict Sentence case):
  1. `{ id: "force-full-scan", name: "Force full remote scan" }`: calls `void this.triggerSync("manual", { forceFullWalk: true })`. Existing `"sync-now"` command and ribbon icon continue calling `void this.triggerSync("manual")`.
  2. `{ id: "reset-sync-index", name: "Reset local sync index" }`: calls `void this.resetSyncIndex()`, delegating to `this.coordinator.resetSyncIndex()`.
- Add `ResetSyncIndexModal extends AbortableModal<boolean>` and `confirmResetSyncIndexModal(app: App, signal?: AbortSignal): Promise<boolean>` in `src/ui/safety_modal.ts` (alphabetical order):
  - Title via `this.setTitle("Reset local sync index")`.
  - Reuse existing `.vaultdav-safety-modal`, `.vaultdav-safety-summary`, and `.vaultdav-safety-actions` classes from `styles.css` (zero new CSS rules required; inherits theme tokens, RTL, and coarse-pointer touch targets).
  - Render two `<p class="vaultdav-safety-summary">` elements:
    - `"Resetting clears the local sync index (sync-state.json) on this device without deleting any vault or Nextcloud files."`
    - `"The next sync will run a full scan and reconcile existing files."`
  - Actions `Setting` with `"Cancel"` first (receives default `.focus()`, settles `false`) and `"Reset index"` second with `.setDestructive()` (never deprecated `.setWarning()`, settles `true`).
  - Inherits single-settlement, `Escape`/close -> `false`, and `AbortSignal` auto-close from `AbortableModal<boolean>`.
- Implement `public async resetSyncIndex(): Promise<boolean>` in `SyncCoordinator` (`src/sync/coordinator.ts`):
  - Track `private activeResetController: AbortController | null = null;` and `private isResettingSyncIndex: boolean = false;`, aborting and resetting both in `abortActiveOperations()` (called from `onload()` and `onunload()`).
  - Pre-modal guards:
    - Return `false` if `this.host.isUnloaded()`.
    - If `this.host.isSyncing()`, notify `"Wait for synchronization to finish before resetting the local sync index."` and return `false`.
    - If `this.host.isResolvingConflict()`, notify `"Finish resolving conflicts before resetting the local sync index."` and return `false`.
    - If `this.activeResetController !== null || this.isResettingSyncIndex`, return `false` (prevent duplicate modals or concurrent clears).
    - Do not require server credentials or network connectivity.
  - Capture `resetVersion = this.host.getLifecycleVersion()`, open `await confirmResetSyncIndexModal(this.host.app, controller.signal)`, and clear `activeResetController` in `finally` only when `this.activeResetController === controller`.
  - Post-confirmation TOCTOU guards:
    - Return `false` if `!confirmed || this.isStale(resetVersion) || controller.signal.aborted`.
    - Re-check `this.host.isSyncing()` (notify `"Wait for synchronization to finish before resetting the local sync index."` and return `false`) and `this.host.isResolvingConflict()` (notify `"Finish resolving conflicts before resetting the local sync index."` and return `false`).
  - Set `this.isResettingSyncIndex = true` across `await this.getStateStore().clear()`, resetting `this.isResettingSyncIndex = false` in `finally` only when `this.host.getLifecycleVersion() === resetVersion`. Also block `triggerSync()` (manual notifies `"Local sync index reset is in progress."`; auto skips quietly) and `triggerTargetedSync()` / `isPostEligibilitySyncAllowed()` while `this.isResettingSyncIndex === true`.
  - On success (when `!this.isStale(resetVersion)`): notify `"Local sync index reset."` and return `true`. Leave `sync-history.json` untouched.
  - On storage error (when `!this.isStale(resetVersion)`): `log.error("Failed to reset local sync index:", err)`, notify `"Failed to reset local sync index."`, and return `false`.

### 2.4. Compatibility Constraints
- Zero external runtime dependencies; full Desktop, Android, and iOS compatibility (`isDesktopOnly: false`).
- Preserves `Vault#configDir`, `requestUrl`-only networking, `ArrayBuffer` binary safety, `Number.isFinite()` checks, strict `ui/sentence-case`, declarative settings, and Mass Deletion Safety Guard enforcement across all sync directions.
- Update `README.md` (Settings table, Commands list, Sync Behavior), `AGENTS.md` (mention reset confirmation modal in `src/ui/safety_modal.ts`), and `CHANGELOG.md` (`## [Unreleased]` -> `### Added`).

## 3. Verification Plan
- `tests/settings.test.ts`:
  - Update `DEFAULT_SETTINGS` key/value snapshots (`syncDirection: "bidirectional"`) and `"Advanced sync"` group item assertions (`"Sync direction"` first).
  - Verify `sanitizeSyncDirection()` across `"bidirectional"`, `"download_only"`, `"upload_only"`, and untrusted inputs (`null`, `undefined`, numbers, invalid strings -> `"bidirectional"`).
  - Verify `getControlValue("syncDirection")` / `setControlValue("syncDirection", ...)` round-trips and triggers `saveSettings()`.
- `tests/safety_modal.test.ts`:
  - Verify `ResetSyncIndexModal` and `confirmResetSyncIndexModal()` render title via `setTitle`, both summary paragraphs, `"Cancel"` with default focus, `"Reset index"` with `.mod-destructive`, single-settlement on confirm/cancel/close, `AbortSignal` pre-aborted and mid-open abort, and clean DOM teardown.
- `tests/client.test.ts`:
  - Verify `walkRemote()` rejects when the root `PROPFIND` returns a non-directory `self` entry.
- `tests/engine.test.ts`:
  - Update explicit `VaultDavSettings` fixtures to include `syncDirection: "bidirectional"`.
  - Verify `buildSyncPlan()` full truth table for `download_only` and `upload_only`: local-only and remote-only files/folders, opposite-side deletion restoration (`download` in `download_only`, `upload` in `upload_only`), untracked/modified preservation with `directionProtected*Dirs` ancestor protection, `upload_only` remotely modified local deletion (`prune_state` + bounded warning), `rename_local` enabled in `download_only` and disabled in `upload_only`, and mass-deletion guard accounting.
  - Verify `runSync()` in `download_only`: skips `ensureRemoteBaseDir()` (`MKCOL`), never calls remote write/delete/move methods on `WebDavClient`, handles `404` base dir cleanly without local deletions, resolves byte-identical conflicts as `identical` and differing conflicts via local-only `.conflict-*` copy (untracked, zero uploads) + remote download across all `conflictStrategy` modes (`keep_both`, `newest_wins`, `interactive`), preserves local-only edits without corrupting `sync-state.json` via `refreshNoopStateRecord()`, and enforces mass-deletion thresholds on `delete_local`.
  - Verify `runSync()` in `upload_only`: never calls local write/mkdir/trash/remove/rename methods on `vault.adapter` or `fileManager`, overwrites remote on conflict, skips locally deleted files modified remotely with bounded warning and `prune_state`, does not corrupt `sync-state.json` on ignored remote modifications, and enforces mass-deletion thresholds on `delete_remote`.
  - Verify defense-in-depth guards in `executePlan()`, `executeConflict()`, `executeUpload()`, and `executeDownload()` reject or filter disallowed actions when invoked directly.
  - Verify `runTargetedSync()`: returns early with zero network calls in `download_only`; in `upload_only`, uploads conflicts without local writes, ignores remote-only modifications, and skips remote deletion with bounded warning (and `prune_state`, zero download) when a locally deleted file was modified remotely.
  - Verify `runSync(signal, { forceFullWalk: true })`: bypasses directory ETag pruning even when cached directory ETags and matching target/ignore/maxFileSize are present, leaves `sync-state.json` untouched before walking, resets `syncsSinceFullWalk = 0` on clean completion, and preserves `syncsSinceFullWalk` on error, abort, or cancellation.
- `tests/main.test.ts`:
  - Update command registration snapshot to 8 commands including `"force-full-scan"` and `"reset-sync-index"`.
  - Verify `"force-full-scan"` invokes `triggerSync("manual", { forceFullWalk: true })` and forwards `options` to `SyncEngine.runSync()`.
  - Verify `"reset-sync-index"` / `resetSyncIndex()`: blocks during active sync or conflict resolution, prevents duplicate modals, works when unconfigured, aborts modal on `onunload()`, re-checks `isSyncing` after confirmation (TOCTOU race), blocks `triggerSync()`/`triggerTargetedSync()` while `stateStore.clear()` is in flight, notifies `"Local sync index reset."` on success, leaves sync history intact, and handles storage errors gracefully.
  - Verify `SyncScheduler.configureRealtimeSync()` suspends the watcher while `syncDirection === "download_only"` without mutating `enableRealtimeSync`, restores the watcher when switching back to `"bidirectional"` or `"upload_only"`, and blocks queued `triggerTargetedSync()` while `syncDirection === "download_only"`.
- `tests/obsidian_linter.test.ts`:
  - Add `"force-full-scan"` and `"reset-sync-index"` to `commandIds` assertions and assert all new setting names, descriptions, dropdown option labels, command names, modal labels, and notice strings pass strict `ui/sentence-case`.

## 4. Implementation Steps
1. Add `SyncDirection`, `SyncRunOptions`, and `VaultDavSettings.syncDirection` in `src/types.ts`; add `DEFAULT_SETTINGS.syncDirection`, `sanitizeSyncDirection()`, and `sanitizeSettings()` wiring in `src/settings_schema.ts`; re-export `sanitizeSyncDirection` and add the `"Sync direction"` dropdown and `setControlValue()` case in `src/settings.ts`.
2. Add non-directory root validation in `src/webdav/walk.ts`.
3. Implement `syncDirection` planning, ancestor protection, and `rename_local` gating in `src/sync/planner.ts`; add shared warning helpers in `src/sync/engine_helpers.ts`; add defense-in-depth plan normalization, `refreshNoopStateRecord()` safety, local-only/upload-only conflict resolution, and transfer direction guards across `src/sync/plan_executor.ts`, `src/sync/conflicts.ts`, and `src/sync/transfers.ts`.
4. Implement `forceFullWalk` and `download_only` `ensureRemoteBaseDir()` skipping in `src/sync/engine.ts`, and enforce `download_only`/`upload_only` safety across `src/sync/targeted.ts`, `src/sync/targeted_events.ts`, and `src/sync/scheduler.ts`.
5. Add `ResetSyncIndexModal` and `confirmResetSyncIndexModal()` in `src/ui/safety_modal.ts`; wire `triggerSync(trigger, options?)`, `resetSyncIndex()`, and recovery commands (`"force-full-scan"`, `"reset-sync-index"`) across `src/sync/coordinator.ts` and `src/main.ts`.
6. Update fixtures and add TDD tests across `tests/settings.test.ts`, `tests/safety_modal.test.ts`, `tests/client.test.ts`, `tests/engine.test.ts`, `tests/main.test.ts`, and `tests/obsidian_linter.test.ts`.
7. Update `README.md`, `AGENTS.md`, and `CHANGELOG.md`, then run `scripts/verify.sh` and `scripts/verify.sh --eslint`.
