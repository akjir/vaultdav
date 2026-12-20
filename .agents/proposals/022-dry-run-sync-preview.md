# Proposal 022: Dry-Run Sync Preview Modal

- **Status:** Implemented
- **Date:** 2026-12-13
- **Scope:** `src/types.ts`, `src/sync/preview.ts`, `src/sync/engine.ts`, `src/sync/coordinator.ts`, `src/sync/scheduler.ts`, `src/sync/active_conflict_io.ts`, `src/sync/active_conflicts.ts`, `src/ui/preview_modal.ts`, `src/ui/sync_log_panels.ts`, `src/ui/sync_log_view.ts`, `src/main.ts`, `styles.css`, `tests/engine.test.ts`, `tests/preview_modal.test.ts`, `tests/main.test.ts`, `tests/sync_log_view.test.ts`, `tests/obsidian_linter.test.ts`, `AGENTS.md`, `README.md`, `CHANGELOG.md`

## 1. Objective
Before running a first sync on a new device, changing ignore patterns or sync direction, or syncing after offline edits, users cannot inspect which files will be uploaded, downloaded, renamed locally, flagged as conflicts, or deleted before VaultDAV modifies local or remote data. This proposal adds a strictly non-mutating dry-run sync preview command, toolbar action, and modal that computes the sync plan read-only and lets users review planned actions and warnings before optionally starting a manual sync.

## 2. Technical Design

### 2.1. Preview Types and Read-Only Plan Computation (`src/types.ts`, `src/sync/preview.ts`, `src/sync/engine.ts`)
- Extend `src/types.ts` (strict alphabetical declaration and property order):
  ```typescript
  export type SyncPreviewActionType = Exclude<
      SyncActionType,
      "noop" | "prune_state"
  >;

  export interface SyncPreviewItem {
      isDirectory: boolean;
      oldPath?: string;
      path: string;
      size: number;
      type: SyncPreviewActionType;
  }

  export interface SyncPreviewSummary {
      conflicts: SyncPreviewItem[];
      deleteLocal: SyncPreviewItem[];
      deleteRemote: SyncPreviewItem[];
      downloads: SyncPreviewItem[];
      estimatedDownloadBytes: number;
      estimatedUploadBytes: number;
      foldersToCreate: SyncPreviewItem[];
      massDeletionRisk: MassDeletionSummary | null;
      remoteBaseDirExists: boolean;
      renames: SyncPreviewItem[];
      syncDirection: SyncDirection;
      uploads: SyncPreviewItem[];
      warnings: SyncLogEvent[];
  }
  ```
- Extract preview execution and aggregation into `src/sync/preview.ts` (`SyncPreviewRuntime`, `buildSyncPreviewSummary()`, `runSyncPreview()`) and delegate from `SyncEngine.previewSync(signal?: AbortSignal): Promise<SyncPreviewSummary>` in `src/sync/engine.ts` (re-exporting `buildSyncPreviewSummary` from `src/sync/engine.ts` for direct unit testing).
- Read-only execution contract for `runSyncPreview(runtime, signal?)`:
  1. Check `util.throwIfAborted(signal)` before and after every `await`. Never call `ensureRemoteBaseDir()`, `createDirectory()`, `uploadFile()`, `downloadFile()`, `deleteItem()`, `moveItem()`, `stateStore.save()`, `stateStore.clear()`, `stateStore.resetForRemoteTarget()`, `stateStore.upsertRecord()`, `stateStore.removeRecord()`, `stateStore.clearDirectoryEtag()`, `stateStore.pruneExcludedRecords()`, or any `stateStore.set*` target/counter setter, and never invoke local write, mkdir, rename, or trash APIs.
  2. Sanitize `syncDirection = sanitizeSyncDirection(runtime.settings.syncDirection)` and load active custom ignore rules via `runtime.loadCustomIgnoreMatchers(walkWarnings, signal)`.
  3. Probe the remote base directory read-only via `const probeResult = await runtime.client.probeConnection(signal)`.
     - If `!probeResult.ok`, throw `new Error(probeResult.reason?.trim() || "Remote folder could not be verified.")`.
     - Set `remoteBaseDirExists = probeResult.baseDirExists`.
     - If `!remoteBaseDirExists && syncDirection === "download_only"`, throw `new Error("Remote base directory does not exist (cannot preview download-only sync).")` to match `runSync()`'s fail-closed `download_only` behavior and avoid reporting false local deletions.
  4. Load persisted state read-only via `const stateData = await runtime.stateStore.load()` (with `configSyncOptions` already applied by `SyncEngine` construction).
     - Compute `hasMatchingTarget`, `hasMatchingIgnoreRules`, `hasMatchingMaxFileSize`, and `shouldAttemptPruning` using the same read-only predicates as `runSync()` (`FULL_WALK_CADENCE` and `resolveClientCapabilities(runtime.client).supportsRecursiveCollectionEtag`).
     - Detect remote target drift purely in memory using `currentTargetId = resolveClientTargetId(runtime.client)`, `previousTargetId = sanitizeWebDavTargetId(stateData.remoteTargetId)`, and `normalizeRemoteTargetKey()` (`currentTarget !== "" && previousTarget !== "" && (normalizeRemoteTargetKey(previousTarget) !== normalizeRemoteTargetKey(currentTarget) || previousTargetId !== currentTargetId)`). When target drift occurs, evaluate against an empty in-memory record map (`effectiveRecords = {}`) and push a warning (`"Remote WebDAV target changed; previewing against an empty sync index to prevent unintended deletions."`) without mutating `runtime.stateStore`.
  5. Discover local and remote items:
     - When `remoteBaseDirExists` is `true`, run `runtime.client.walkRemote(walkOptions)` (passing read-only `createDirectoryPruner(stateData.records, ...)` when `shouldAttemptPruning` is `true`) and `runtime.walkLocal(localWalkWarnings, walkSignal, customMatchers)` concurrently under a linked `walkController` with `Promise.allSettled()`, matching `runSync()` sibling-abort propagation and error precedence.
     - When `remoteBaseDirExists` is `false` (`bidirectional` or `upload_only`), skip `walkRemote()`, set `remoteItems = []`, and run `runtime.walkLocal(localWalkWarnings, signal, customMatchers)` only.
     - Append `localWalkWarnings` and `remoteWalkWarnings` to `walkWarnings`.
  6. Compute `plan = buildSyncPlan(localItems, remoteItems, effectiveRecords, Date.now(), runtime.configDir, customMatchers, resolveMaxFileSizeBytes(runtime.settings.maxFileSizeMB), syncDirection, runtime.configSyncOptions)`.
  7. Evaluate read-only `massDeletionRisk = evaluateMassDeletionRisk(plan, trackedFileCount, runtime.settings, runtime.configDir, customMatchers, runtime.configSyncOptions)`, counting non-directory, non-excluded, within-size-limit records from `effectiveRecords` (so target drift yields `0` tracked files rather than reading unreset `stateStore` records).
  8. Build `SyncPreviewSummary` via `buildSyncPreviewSummary(plan, localItems, remoteItems, walkWarnings, remoteBaseDirExists, syncDirection, massDeletionRisk)`:
     - Index normalized `localItems` and `remoteItems` by canonical path (case-insensitive fallback map) for O(1) size lookups, sanitizing every byte size to a safe non-negative integer (`Number.isFinite(size) && size > 0 ? Math.floor(size) : 0`).
     - Exhaustively switch on every `SyncActionType` (with a `never` default):
       - `"noop"` and `"prune_state"`: omit from action lists.
       - `"upload"`: push to `uploads` with `size = localSize`; add to `estimatedUploadBytes` via `addSafeNonNegativeInt()`.
       - `"download"`: push to `downloads` with `size = remoteSize`; add to `estimatedDownloadBytes` via `addSafeNonNegativeInt()`.
       - `"rename_local"`: push to `renames` with `...(action.oldPath !== undefined ? { oldPath: action.oldPath } : {})` and sanitized `size` from `action.oldPath !== undefined ? (localLookup(action.oldPath)?.size ?? remoteLookup(path)?.size) : remoteLookup(path)?.size`.
       - `"conflict"`: push to `conflicts` with `size = Math.max(localSize, remoteSize)` (excluded from deterministic upload/download byte totals because resolution direction is undecided).
       - `"delete_local"`: push to `deleteLocal` with `size = action.isDirectory ? 0 : localSize`.
       - `"delete_remote"`: push to `deleteRemote` with `size = action.isDirectory ? 0 : remoteSize`.
       - `"create_local_dir"` and `"create_remote_dir"`: push to `foldersToCreate` with `isDirectory: true` and `size: 0` (preserving `type` so local and remote folders render distinct badges).
     - Sort every item array ascending by ASCII `path` (tie-breaking by `type`, then `oldPath ?? ""`) for deterministic display and testing.
     - Combine `walkWarnings` and `plan.warnings` into `summary.warnings`.
  9. If `summary.estimatedUploadBytes > 0`, `resolveClientCapabilities(runtime.client).supportsQuota` is `true`, and `typeof runtime.client.getQuota === "function"`, run a non-blocking read-only `runtime.client.getQuota(signal)` probe: rethrow cancellation/abort, ignore non-abort probe failures with `log.debug()`, and append the existing low-space warning (`"Planned upload size exceeds reported Nextcloud available quota (<planned> planned, <available> available)."`) to `summary.warnings` when `summary.estimatedUploadBytes > quota.availableBytes`.

### 2.2. Sync Preview Modal (`src/ui/preview_modal.ts`, `styles.css`)
- Export `PREVIEW_PAGE_SIZE: number = 50`, `SyncPreviewModal extends AbortableModal<boolean>`, and `openSyncPreviewModal(app: App, summary: SyncPreviewSummary, signal?: AbortSignal): Promise<boolean>` (returning `Promise.resolve(false)` immediately when `signal?.aborted === true`).
- Modal lifecycle and layout:
  - Set title via `this.setTitle("Sync preview")`, add `vaultdav-preview-modal-shell` to `this.modalEl` and `vaultdav-preview-modal` to `this.contentEl`, and remove both classes in `cleanupOnClose()` while releasing DOM references.
  - Compute `totalActionCount = uploads + downloads + renames + conflicts + deleteLocal + deleteRemote + foldersToCreate`.
  - **Context notices (rendered only when applicable):**
    - Missing base directory (`!summary.remoteBaseDirExists`): `"Remote base directory does not exist yet and will be created on sync."` (`vaultdav-preview-notice`).
    - One-way mode (`summary.syncDirection === "download_only"` or `"upload_only"`): `"Sync direction: download only (mirror remote)."` or `"Sync direction: upload only (push local)."` (`vaultdav-preview-notice`).
    - Mass deletion guard (`summary.massDeletionRisk !== null` with sanitized `totalDeletions > 0`): `"Mass deletion safety guard will require confirmation before deleting <N> files."` (or `"1 file"`, `vaultdav-preview-notice vaultdav-preview-notice-warning`).
  - **Summary pills (`vaultdav-preview-summary`):**
    - When `totalActionCount > 0`, render compact semantic pills (`vaultdav-preview-badge` + semantic modifier `vaultdav-preview-badge-success | info | warning | danger | muted`) for non-zero action counts, warning count, and formatted estimated upload/download transfer sizes (`util.formatByteSize()`).
    - When `totalActionCount === 0`, render empty-state notice `"Vault is already up to date."` (`vaultdav-preview-empty`). If `summary.warnings.length > 0`, still render the warnings list below so users see skipped oversized files, path warnings, or target-drift warnings.
  - **Filter chips and paginated list:**
    - When at least one action or warning exists, render a native `<button type="button">` filter bar (`vaultdav-preview-filters`) using `ChipButtonEntry` and `updateChipButtonStates()` from `src/ui/ui_utils.ts`: `"All (<total>)"` (default active) plus one chip per non-empty category (`Uploads`, `Downloads`, `Renames`, `Conflicts`, `Local deletions`, `Remote deletions`, `Folders`, `Warnings`) with exact counts and `aria-pressed`.
    - Render a single scrollable list region (`vaultdav-preview-list`, `role="region"`, `tabindex="0"`, `aria-label="Planned sync changes"`) populated in `DocumentFragment` batches (`createFragment()`) of `PREVIEW_PAGE_SIZE` (`50`) rows.
    - Each row (`vaultdav-preview-row`) renders a semantic badge (`Upload`, `Download`, `Rename`, `Conflict`, `Delete local`, `Delete remote`, `Local folder`, `Remote folder`, `Warning`), primary text in `vaultdav-preview-path`, and optional metadata in `vaultdav-preview-meta`:
      - For action items: display `redactSensitiveText(item.path)` (or `${redactSensitiveText(item.oldPath)} -> ${redactSensitiveText(item.path)}` for `rename_local` when `item.oldPath` is non-empty) in `vaultdav-preview-path`, and show `util.formatByteSize(item.size)` for non-directory items with `size > 0` or `"Folder"` for deleted directories in `vaultdav-preview-meta`.
      - For warning items: when `warning.path` is non-empty, display `redactSensitiveText(warning.path)` in `vaultdav-preview-path` and `redactSensitiveText(warning.message)` (plus `util.formatByteSize(warning.size)` when `size > 0`) in `vaultdav-preview-meta`; when `warning.path` is absent, display `redactSensitiveText(warning.message || "Sync warning")` in `vaultdav-preview-path`.
    - When filtered items exceed the visible window, render pagination footer (`vaultdav-preview-pagination`) showing `"Showing <rendered> of <total> items"` and a `<button type="button" class="vaultdav-preview-more-btn">` labeled `"Show more (<remaining> remaining)"` that appends the next `PREVIEW_PAGE_SIZE` items; when exhausted and `typeof activeDocument !== "undefined" && activeDocument.activeElement === moreBtn`, move focus cleanly to `listEl` (`focusElementIfPossible()`). Switching filter chips resets the visible window to `PREVIEW_PAGE_SIZE`.
  - **Action buttons (`vaultdav-preview-actions` via Obsidian `Setting`):**
    - `"Close"` (default focus via `focusElementIfPossible()`, settles `false`).
    - `"Apply changes"` (`button.setCta()`, settles `true`, omitted when `totalActionCount === 0`).
- CSS rules in `styles.css`:
  - Scope all new selectors under `.vaultdav-preview-*` with selector depth `<= 3`, Obsidian theme variables only (zero hardcoded colors, zero `!important`, zero `:has()`), logical RTL properties (`border-inline-start`, `padding-inline-*`, `text-align: start`), `flex-shrink: 0` on `.vaultdav-preview-row`, `height: auto` at `>= (0,2,0)` specificity on `.vaultdav-preview-chip[type="button"]` and `.vaultdav-preview-more-btn[type="button"]`, `:focus-visible` outlines for `.vaultdav-preview-list` and every `.vaultdav-preview-*` button class that sets `box-shadow: none`, `@container (min-width: 520px)` wide-row alignment, `@media (pointer: coarse)` `min-height: 36px` touch targets, and zero dead `.vaultdav-preview-*` selectors.

### 2.3. Orchestration, Concurrency Guards, Commands, and Sync Log Toolbar (`src/sync/coordinator.ts`, `src/sync/scheduler.ts`, `src/sync/active_conflict_io.ts`, `src/sync/active_conflicts.ts`, `src/main.ts`, `src/ui/sync_log_panels.ts`, `src/ui/sync_log_view.ts`)
- **Coordinator orchestration (`src/sync/coordinator.ts`):**
  - Track `activePreviewController: AbortController | null = null` and `isPreviewingSync: boolean = false`, exposing `public isPreviewingSyncState(): boolean`.
  - Abort `activePreviewController` and reset `isPreviewingSync = false` inside `abortActiveOperations()` so plugin unload/reload immediately cancels any in-flight preview scan and closes an open `SyncPreviewModal`.
  - Add `public async previewSync(): Promise<SyncPreviewSummary | null>`:
    1. Return `null` immediately if `this.host.isUnloaded()`.
    2. Guard mutual exclusion in order:
       - `this.host.isSyncing()` -> notify `"Wait for synchronization to finish before previewing changes."` and return `null`.
       - `this.host.isResolvingConflict()` -> notify `"Finish resolving conflicts before previewing changes."` and return `null`.
       - `this.isResettingSyncIndex` -> notify `"Local sync index reset is in progress."` and return `null`.
       - `this.isPreviewingSync || this.activePreviewController !== null` -> notify `"Sync preview is already in progress."` and return `null`.
    3. Resolve credentials via `this.host.resolveActiveCredentials()`; on `creds.failureState !== null`, call `this.notifyConfigFailure("manual", creds.failureState)` and return `null`.
    4. Capture `previewVersion = this.host.getLifecycleVersion()`, create `controller = new AbortController()`, set `this.activePreviewController = controller` and `this.isPreviewingSync = true`, call `this.host.reportProgress("Previewing sync changes...")`, and refresh toolbars via `this.host.refreshSyncLogViews(true)`.
    5. Run `const summary = await engine.previewSync(controller.signal)` using `this.createSyncEngine(creds.appPassword, false)`. Never record a run in `SyncHistoryStore` and never call `noteFullSyncFinished()`.
    6. If `this.isStale(previewVersion) || controller.signal.aborted`, return `null` without opening the modal; otherwise clear status bar progress via `this.host.reportProgress("")` before awaiting `const shouldApply = await openSyncPreviewModal(this.host.app, summary, controller.signal)` while keeping `isPreviewingSync = true` so background syncs cannot mutate vault state behind the open modal.
    7. In `catch (err)`: if `this.isStale(previewVersion) || controller.signal.aborted || isSyncCancelledError(err)`, return `null` quietly; otherwise log `log.error("Sync preview failed:", err)` and notify `msg !== "" ? \`Sync preview failed: ${msg}\` : "Sync preview failed."` and return `null`.
    8. In `finally`: clear `this.activePreviewController` when it matches `controller`; if `this.host.getLifecycleVersion() === previewVersion`, reset `this.isPreviewingSync = false`, and if `!this.host.isUnloaded()`, restore idle/paused status bar (`this.host.reportProgress("")`) and call `this.host.refreshSyncLogViews(true)` (matching `finalizeSyncRun()` staleness guards).
    9. After `finally` releases the preview lock: if `this.isStale(previewVersion) || controller.signal.aborted`, return `null`; if `shouldApply`, await `this.triggerSync("manual")` (which re-plans cleanly against current state and enforces mass deletion and interactive conflict guards); then return `summary`.
  - **Mutual exclusion while `isPreviewingSync` is `true`:**
    - `SyncCoordinator.triggerSync()` / `triggerManualTargetedSync()` / `triggerTargetedSync()` / `isPostEligibilitySyncAllowed()`: skip quietly with `log.debug(...)` for `"auto"`/real-time triggers; notify `"Finish or close the sync preview before syncing."` for manual triggers.
    - `SyncCoordinator.resetSyncIndex()` (both before and after confirmation modal): notify `"Close the sync preview before resetting the local sync index."` and return `false`.
    - `SyncCoordinator.getCachedRemoteFileId()`: skip metadata disk reload while `this.isPreviewingSync` is `true`.
    - `SyncScheduler` (`src/sync/scheduler.ts`): add optional `isPreviewingSync?: () => boolean` to `SyncSchedulerHost` (wired in `src/main.ts`), deferring watcher flushes (`isFlushDeferred`), blocking `awaitAutoSyncEligibility()`, and skipping `handleResumeEvent()` (without consuming cooldown) while previewing.
    - `ActiveConflictResolver` (`src/sync/active_conflict_io.ts`, `src/sync/active_conflicts.ts`): add optional `isPreviewingSync?: () => boolean` to `ActiveConflictHost` (wired in `src/main.ts`); notify `"Close the sync preview before resolving conflicts."` and return `false` in `canStartResolution()`.
- **Plugin facade (`src/main.ts`):**
  - Expose `public isPreviewingSyncState(): boolean` and `public async previewSync(): Promise<SyncPreviewSummary | null>` delegating to `this.coordinator`.
  - Register command #9 (appended after `"reset-sync-index"` to preserve existing command indices) in `registerRibbonAndCommands()`: `{ callback: () => { void this.previewSync(); }, id: "preview-sync", name: "Preview sync changes" }`.
  - Guard File Explorer `"Sync with Nextcloud"` menu item in `handleFileMenu()` with `!this.isPreviewingSyncState()`.
- **Sync Log Toolbar (`src/ui/sync_log_panels.ts`, `src/ui/sync_log_view.ts`):**
  - Add `onPreviewSync: () => void` to `ToolbarCallbacks`, `previewBtn: HTMLButtonElement` to `ToolbarRefs`, and `isPreviewing: boolean` to `ToolbarState`.
  - In `createToolbar()`, create a secondary `<button type="button">` labeled `"Preview"` immediately after `"Synchronize now"`. In `updateToolbar()`, attach `cancelSyncBtn` before `previewBtn` when `state.isSyncing` is `true` (so syncing order stays `"Syncing..."`, `"Cancel sync"`, `"Preview"`, `"Pause auto-sync"`, `"Refresh"`, `"Clear history"`, and idle order is `"Synchronize now"`, `"Preview"`, `"Pause auto-sync"`, `"Refresh"`, `"Clear history"`). Set `previewBtn.textContent = state.isPreviewing ? "Previewing..." : "Preview"` and `previewBtn.disabled = state.isSyncDisabled`.
  - In `SyncLogView`, include `typeof this.plugin.isPreviewingSyncState === "function" && this.plugin.isPreviewingSyncState()` in `isConflictResolutionDisabled()` and `getToolbarState().isPreviewing`, and guard `handlePreviewSync()` with `typeof this.plugin.previewSync === "function"` and `try`/`catch` (`log.warn`) so partial plugin mocks remain safe.

### 2.4. Compatibility Constraints and Documentation Alignment
- Zero write mutations during preview (`MKCOL`, `PUT`, `DELETE`, `MOVE`, `writeBinary`, `mkdir`, `rename`, `trashFile`, `trashLocal`, `remove`, `rmdir`, `sync-state.json` writes, and `sync-history.json` writes are strictly prohibited).
- Full Desktop, Android, and iOS support (`isDesktopOnly: false`), dynamic `Vault#configDir` compliance, strict `ui/sentence-case`, zero `innerHTML`/native DOM creation/inline styles, and zero new dependencies.
- Update `AGENTS.md` (add `preview` to `src/sync/` and `preview_modal` to `src/ui/`, staying under `24,000` bytes), `README.md` (document **Preview sync changes** in `## Commands`, the **Preview** toolbar button in `Open sync log`, and dry-run preview in `## Sync Behavior`), and `CHANGELOG.md` (add entry under `## [Unreleased]` -> `### Added`).

## 3. Verification Plan
- `tests/engine.test.ts`:
  - Verify `previewSync()` issues only read-only local and WebDAV calls (zero `ensureRemoteBaseDir`, `createDirectory`, `uploadFile`, `downloadFile`, `deleteItem`, `moveItem`, local writes, or `stateStore.save`/state mutations).
  - Verify `buildSyncPreviewSummary()` and `previewSync()` accurately group all actionable types (`uploads`, `downloads`, `renames` with `oldPath`, `conflicts`, `deleteLocal`, `deleteRemote`, `foldersToCreate`), sort items deterministically, compute safe upload/download byte estimates, honor `syncDirection` (`download_only`, `upload_only`), `maxFileSizeMB`, and `configSyncOptions`, surface `massDeletionRisk`, and emit optional non-blocking quota warnings when planned uploads exceed available space.
  - Verify missing remote base directory (`404` via `probeConnection`) sets `remoteBaseDirExists = false` without calling `MKCOL` in `bidirectional`/`upload_only`, and throws fail-closed in `download_only`.
  - Verify remote target drift evaluates against an empty in-memory baseline with a warning while leaving `SyncStateStore` untouched in memory and on disk, ETag pruning reuse leaves `syncsSinceFullWalk` untouched, and cooperative `AbortSignal` cancellation aborts cleanly.
- `tests/preview_modal.test.ts`:
  - Verify empty state (`"Vault is already up to date."`, hidden `"Apply changes"`), warnings-only state (empty message + visible warnings + hidden `"Apply changes"`), and populated state across all 8 categories including `Renames` (`oldPath -> path`) and local vs remote folder badges.
  - Verify category filter chips (`aria-pressed`, counts, switching filters), `PREVIEW_PAGE_SIZE = 50` pagination and `"Show more"` focus handling, contextual banners (missing base dir, one-way direction, mass deletion warning), path/warning redaction (`redactSensitiveText`), default `"Close"` focus, single settlement (`Apply changes` -> `true`, `Close`/Escape/abort -> `false`), pre-aborted and mid-open `AbortSignal`, and clean DOM/shell-class teardown.
- `tests/main.test.ts`:
  - Verify 9 registered commands including `preview-sync` (`"Preview sync changes"`), `previewSync()` credential/concurrency guards, desktop status bar progress and pre-modal clearing, zero writes to `sync-state.json` or `sync-history.json`, `Close` not invoking `triggerSync`, `Apply changes` invoking `triggerSync("manual")` after releasing preview lock, mutual exclusion blocking concurrent manual/auto/real-time sync, reset, conflict resolution, and File Explorer sync while previewing, plugin unload aborting active preview/modal, and redacted error notices on preview failure.
- `tests/sync_log_view.test.ts`:
  - Verify `"Preview"` toolbar button placement in idle and syncing states, `"Previewing..."` text and disabled states during preview/sync/conflict resolution, click delegation to `plugin.previewSync()`, and partial-mock resilience.
- `tests/obsidian_linter.test.ts`:
  - Verify `src/sync/preview.ts` and `src/ui/preview_modal.ts` are scanned, `preview-sync` command ID/name compliance, all new UI literals satisfy `ui/sentence-case`, all `.vaultdav-preview-*` classes are active with `:focus-visible` parity and zero dead CSS classes.

## 4. Implementation Steps
1. Add `SyncPreviewActionType`, `SyncPreviewItem`, and `SyncPreviewSummary` to `src/types.ts`.
2. Implement `src/sync/preview.ts` (`buildSyncPreviewSummary()`, `runSyncPreview()`) and expose `SyncEngine.previewSync(signal?)` in `src/sync/engine.ts`.
3. Implement `src/ui/preview_modal.ts` (`PREVIEW_PAGE_SIZE`, `SyncPreviewModal`, `openSyncPreviewModal()`) and add scoped `.vaultdav-preview-*` styles in `styles.css`.
4. Wire `previewSync()`, `isPreviewingSyncState()`, and concurrency/lifecycle guards across `src/sync/coordinator.ts`, `src/sync/scheduler.ts`, `src/sync/active_conflict_io.ts`, `src/sync/active_conflicts.ts`, and `src/main.ts` (including the `"preview-sync"` command and `file-menu` guard).
5. Add the `"Preview"` toolbar control in `src/ui/sync_log_panels.ts` and `src/ui/sync_log_view.ts`.
6. Add and update unit tests across `tests/engine.test.ts`, `tests/preview_modal.test.ts`, `tests/main.test.ts`, `tests/sync_log_view.test.ts`, and `tests/obsidian_linter.test.ts`.
7. Update `AGENTS.md`, `README.md`, and `CHANGELOG.md`, then run `scripts/verify.sh` and `scripts/verify.sh --eslint`.
