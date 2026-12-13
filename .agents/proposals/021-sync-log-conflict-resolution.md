# Proposal 021: Resolve Active Conflict Copies from Sync Log

- **Status:** Implemented
- **Date:** 2026-12-13
- **Scope:** `src/types.ts`, `src/ui/conflict_modal.ts`, `src/ui/sync_log_view.ts`, `src/main.ts`, `tests/conflict_modal.test.ts`, `tests/sync_log_view.test.ts`, `tests/main.test.ts`, `tests/obsidian_linter.test.ts`, `README.md`, `AGENTS.md`, `CHANGELOG.md`

## 1. Objective
Automatic background syncs and real-time syncs fall back to `keep_both` and create `.conflict-*` copies so they do not interrupt editing with modals. Currently, the **Active conflict copies** section of the Sync Log only lets users open the original and conflict files separately, forcing manual side-by-side comparison and manual file deletion. This proposal adds direct visual conflict resolution for existing `.conflict-*` files from the Sync Log and the command palette by reusing `ConflictResolutionModal`.

## 2. Technical Design

### 2.1. Configurable Labels on `ConflictResolutionModal` (`src/types.ts`, `src/ui/conflict_modal.ts`)
- Extend `ConflictModalContext` in `src/types.ts` with optional presentation properties (preserving alphabetical property order and backward compatibility with in-sync conflict resolution):
  - `keepBothLabel?: string` (default `"Keep both"`)
  - `keepLocalLabel?: string` (default `"Keep local"`)
  - `keepRemoteLabel?: string` (default `"Keep remote"`)
  - `localLabel?: string` (default `"Local version"`)
  - `remoteLabel?: string` (default `"Remote version"`)
  - `title?: string` (default `"Resolve conflict"`)
- In `src/ui/conflict_modal.ts`:
  - Define module top-level `UPPER_SNAKE_CASE` default label constants (`DEFAULT_KEEP_BOTH_LABEL`, `DEFAULT_KEEP_LOCAL_LABEL`, `DEFAULT_KEEP_REMOTE_LABEL`, `DEFAULT_LOCAL_LABEL`, `DEFAULT_REMOTE_LABEL`, `DEFAULT_TITLE`).
  - Add helper `resolveLabel(value: string | undefined, fallback: string): string` that returns `value.trim()` when non-empty and `fallback` otherwise, so empty or whitespace-only overrides fall back safely.
  - Apply resolved labels to `this.setTitle(...)`, metadata card labels in `renderMetadataSection()`, and the three non-merge action buttons in `renderActions()` (`"Save merged"` remains unchanged).
  - Preserve existing default focus on the third button (`keepBothButtonEl`, labeled `"Cancel"` in active-conflict mode) and existing `Escape`/close/`AbortSignal` settlement to `{ choice: "keep_both" }`.

### 2.2. Active Conflict Resolution Workflow (`src/main.ts`)
- Import `TFile` from `"obsidian"` (alongside `TFolder`, without `TFile`/`TFolder` type casts) and `collectActiveConflicts` from `"./ui/sync_log_view"` (no circular runtime import because `src/ui/sync_log_view.ts` uses `import type VaultDavPlugin`).
- Add conflict-resolution lifecycle state and mutual exclusion to `VaultDavPlugin`:
  - `private activeConflictAbortController: AbortController | null = null`
  - `private isResolvingConflict: boolean = false`
  - `public isResolvingConflictState(): boolean` returning `this.isResolvingConflict`
  - In `onload()`: initialize `this.activeConflictAbortController = null` and `this.isResolvingConflict = false`.
  - In `onunload()`: abort `this.activeConflictAbortController` (if non-null), clear it to `null`, and reset `this.isResolvingConflict = false` so an open conflict modal closes immediately without performing post-unload mutations.
  - Mutual exclusion with sync:
    - In `triggerSync(trigger)`: if `this.isResolvingConflict === true`, skip quietly with `log.debug(...)` when `trigger === "auto"` and notify `"Finish resolving conflicts before syncing."` when `trigger === "manual"`. Re-check `this.isResolvingConflict` after `await this.awaitAutoSyncEligibility(...)`.
    - In `triggerTargetedSync(events)`: return `null` quietly when `this.isResolvingConflict === true` (both before and after `await this.awaitAutoSyncEligibility(...)`).
- Separate outer session-lock management from per-item execution so both single-item resolution (`resolveActiveConflict`) and batch resolution (`resolveActiveConflicts`) hold `this.isResolvingConflict = true` continuously without a lock gap between items:
  - Define `type ActiveConflictResolutionOutcome = "aborted" | "cancelled" | "error" | "missing" | "resolved" | "skipped"` and `interface ActiveConflictAttemptResult { needsRefresh: boolean; outcome: ActiveConflictResolutionOutcome }`.
  - Add `public async resolveActiveConflict(item: ActiveConflictItem): Promise<boolean>`:
    - Synchronously guard before any `await`: if `this.isUnloaded`, return `false` silently; if `this.isSyncing`, notify `"Wait for synchronization to finish before resolving conflicts."` and return `false`; if `this.isResolvingConflict`, notify `"Conflict resolution is already in progress."` and return `false`.
    - Set `this.isResolvingConflict = true` and call `this.refreshSyncLogViews(true)`.
    - Track `let needsFullRefresh: boolean = false;`, call `const attempt = await this.resolveActiveConflictItem(item, true);`, set `needsFullRefresh = attempt.needsRefresh`, and return `attempt.outcome === "resolved"`.
    - In `finally`: reset `this.isResolvingConflict = false`, and if `!this.isUnloaded`, call `this.refreshSyncLogViews(!needsFullRefresh)` (full refresh when files changed or vanished; status-only refresh otherwise).
  - Add private `resolveActiveConflictItem(item: ActiveConflictItem, notifyOnResolve: boolean): Promise<ActiveConflictAttemptResult>` (called only while `this.isResolvingConflict === true`):
    1. Lifecycle setup: if `this.isUnloaded`, return `{ needsRefresh: false, outcome: "aborted" }`; if `this.isSyncing`, notify `"Wait for synchronization to finish before resolving conflicts."` and return `{ needsRefresh: false, outcome: "skipped" }`. Create `controller = new AbortController()`, store `this.activeConflictAbortController = controller`, and always clear `if (this.activeConflictAbortController === controller) { this.activeConflictAbortController = null; }` in `finally`.
    2. Validate paths fail-closed using `configDir = this.app.vault.configDir`:
       - Normalize `item.originalPath` and `item.conflictPath` via `util.normalizeVaultPath()`.
       - Parse `normalizedConflict` via `util.parseConflictCopyPath()`.
       - Reject if either normalized path is empty, `normalizedOriginal === normalizedConflict`, either path fails `util.isExcludedPath(..., configDir)`, `parsed === null`, or `parsed.originalPath !== normalizedOriginal`. On failure, notify `"Cannot resolve conflict for an invalid or excluded file path."` and return `{ needsRefresh: false, outcome: "skipped" }`.
    3. Stat, validate, and read both targets inside a `try/catch` (catching `adapter.stat()` and `adapter.readBinary()` errors -> `log.warn(...)`, notify `"Failed to read conflict files."`, return `{ needsRefresh: false, outcome: "error" }`; re-checking `controller.signal.aborted || this.isUnloaded` after each `await` -> `{ needsRefresh: false, outcome: "aborted" }`):
       - Stat `normalizedConflict` and `normalizedOriginal` via `this.app.vault.adapter.stat()`.
       - If `conflictStat === null`, notify `"Conflict copy no longer exists."` and return `{ needsRefresh: true, outcome: "missing" }`.
       - If `conflictStat.type !== "file"` or (`originalStat !== null && originalStat.type !== "file"`), notify `"Conflict target must be a file."` and return `{ needsRefresh: false, outcome: "skipped" }`.
       - Validate `conflictStat.size` (and `originalStat.size` when `originalStat !== null`) with `Number.isFinite()` and `>= 0`: if invalid/non-finite/negative, notify `"Failed to read conflict files."` and return `{ needsRefresh: false, outcome: "error" }`; if either exceeds `util.MAX_FILE_SIZE_BYTES`, notify `"Conflict file exceeds the 50 MB resolution limit."` and return `{ needsRefresh: false, outcome: "skipped" }`.
       - Read `conflictContent` via `this.app.vault.adapter.readBinary(normalizedConflict)`. If `originalStat !== null`, read `localContent` via `this.app.vault.adapter.readBinary(normalizedOriginal)`; otherwise set `localContent = new ArrayBuffer(0)`.
       - Re-check `controller.signal.aborted || this.isUnloaded` and enforce a post-read TOCTOU size check (`localContent.byteLength > util.MAX_FILE_SIZE_BYTES || conflictContent.byteLength > util.MAX_FILE_SIZE_BYTES` -> notify `"Conflict file exceeds the 50 MB resolution limit."` and return `{ needsRefresh: false, outcome: "skipped" }`).
    4. Build `ConflictModalContext` and open `resolveConflictModal(this.app, context, controller.signal)`:
       - `path: normalizedOriginal`
       - `localContent`, `localMtime: originalStat !== null && Number.isFinite(originalStat.mtime) && originalStat.mtime > 0 ? Math.floor(originalStat.mtime) : 0`, `localSize: localContent.byteLength`
       - `remoteContent: conflictContent`, `remoteMtime: Number.isFinite(conflictStat.mtime) && conflictStat.mtime > 0 ? Math.floor(conflictStat.mtime) : 0`, `remoteSize: conflictContent.byteLength`
       - `title: "Resolve conflict"`
       - `localLabel: originalStat !== null ? "Original file" : "Original file (missing)"`
       - `remoteLabel: "Conflict copy"`
       - `keepLocalLabel: originalStat !== null ? "Keep original" : "Delete conflict copy"`
       - `keepRemoteLabel: "Keep conflict copy"`
       - `keepBothLabel: "Cancel"`
       - If `controller.signal.aborted || this.isUnloaded`, perform zero file mutations and return `{ needsRefresh: false, outcome: "aborted" }`.
    5. Apply the user decision safely (write-before-trash ordering so a write failure never deletes `conflictPath`):
       - `keep_both` (including `"Cancel"`, `Escape`, close button, or backdrop dismiss): perform zero file mutations and return `{ needsRefresh: false, outcome: "cancelled" }`.
       - `keep_local` (`"Keep original"` / `"Delete conflict copy"`): trash `normalizedConflict` via `trashResolvedConflictCopy(normalizedConflict, configDir)`. Do not create or modify `normalizedOriginal`.
       - `keep_remote` (`"Keep conflict copy"`): re-verify `normalizedOriginal` is not a folder via `adapter.stat()`, write `conflictContent` to `normalizedOriginal` via `this.app.vault.adapter.writeBinary()`, then trash `normalizedConflict`.
       - `merge` (`"Save merged"`): verify `decision.mergedContent instanceof ArrayBuffer` and `decision.mergedContent.byteLength <= util.MAX_FILE_SIZE_BYTES` (fail-closed without mutating if invalid), re-verify `normalizedOriginal` is not a folder via `adapter.stat()`, write `decision.mergedContent` to `normalizedOriginal` via `this.app.vault.adapter.writeBinary()`, then trash `normalizedConflict`.
       - Error handling: if `writeBinary()` fails (or target became a folder), do not trash `normalizedConflict`, `log.warn(...)`, notify `"Failed to apply conflict resolution."`, and return `{ needsRefresh: true, outcome: "error" }`. If `writeBinary()` succeeded and trashing `normalizedConflict` fails, `log.warn(...)`, notify `"Updated original file, but could not remove the conflict copy."`, and return `{ needsRefresh: true, outcome: "error" }`. If `keep_local` trash fails, `log.warn(...)`, notify `"Failed to apply conflict resolution."`, and return `{ needsRefresh: true, outcome: "error" }`.
    6. Native trash helper `trashResolvedConflictCopy(normalizedPath: string, configDir: string): Promise<void>`:
       - Verify `normalizedPath !== ""` and `!util.isExcludedPath(normalizedPath, configDir)`.
       - Check `adapter.exists(normalizedPath)`; if already absent, return cleanly.
       - Verify via `adapter.stat(normalizedPath)` (when available) that `stat.type !== "folder"`; throw fail-closed if target is a folder.
       - When `this.app.fileManager?.trashFile` is a function and `this.app.vault.getAbstractFileByPath` is a function, look up the abstract file without `TFile`/`TFolder` casts (`obsidianmd/no-tfile-tfolder-cast`): reject `TFolder` or folder-like objects fail-closed; when `candidate instanceof TFile` and `util.normalizeVaultPath(candidate.path) === normalizedPath` and `!util.isExcludedPath(..., configDir)`, call `await this.app.fileManager.trashFile(candidate)` and return. Propagate `fileManager.trashFile()` errors fail-closed without falling back to adapter deletion.
       - Otherwise (unindexed file or unavailable `fileManager.trashFile`), fall back to `this.app.vault.adapter.trashLocal(normalizedPath)` if available, else `this.app.vault.adapter.remove(normalizedPath)`.
    7. Do NOT suppress `this.realtimeWatcher` for these user-initiated mutations so the next real-time or scheduled sync propagates the updated `originalPath` and removes `conflictPath` on Nextcloud.
    8. On success, notify `"Conflict resolved."` when `notifyOnResolve === true` and return `{ needsRefresh: true, outcome: "resolved" }`.
- Add `public async resolveActiveConflicts(): Promise<void>` and register command `{ id: "resolve-active-conflicts", name: "Resolve active conflicts" }` in `onload()` (no default `hotkeys`):
  - Synchronously guard before any `await`: if `this.isUnloaded`, return; if `this.isSyncing`, notify `"Wait for synchronization to finish before resolving conflicts."` and return; if `this.isResolvingConflict`, notify `"Conflict resolution is already in progress."` and return.
  - Collect active conflicts safely via `typeof this.app.vault.getFiles === "function" ? collectActiveConflicts(this.app.vault.getFiles(), this.app.vault.configDir) : []` (newest-first).
  - If `conflicts.length === 0`, notify `"No active conflict copies found."` and return.
  - Hold the session lock continuously across the loop: set `this.isResolvingConflict = true` and call `this.refreshSyncLogViews(true)`.
  - Iterate sequentially over the collected snapshot: before each item stop if `this.isUnloaded || this.isSyncing`; call `const attempt = await this.resolveActiveConflictItem(item, false);`; if `attempt.needsRefresh`, set `needsFullRefresh = true`; increment `resolvedCount` on `"resolved"`; stop immediately on `"cancelled"` or `"aborted"`; continue remaining items on `"missing"`, `"skipped"`, or `"error"`.
  - In `finally`: reset `this.isResolvingConflict = false`, and if `!this.isUnloaded`, call `this.refreshSyncLogViews(!needsFullRefresh)`. If `!this.isUnloaded && resolvedCount > 0`, notify `` `Resolved ${resolvedCount} ${resolvedCount === 1 ? "conflict copy" : "conflict copies"}.` ``.

### 2.3. Sync Log UI Action (`src/ui/sync_log_view.ts`)
- Track rendered conflict resolution buttons in `private conflictResolveButtons: HTMLButtonElement[] = []` (cleared in `clearDomReferences()` and at the start of `populateConflicts()`).
- Add helper `private isConflictResolutionDisabled(): boolean` returning `this.plugin.isSyncing || (typeof this.plugin.isResolvingConflictState === "function" && this.plugin.isResolvingConflictState())`.
- In `renderActiveConflicts()`, render three native `<button type="button">` elements in `.vaultdav-log-conflict-actions` in order:
  1. `"Compare and resolve"` with `cls: "vaultdav-log-mini-btn mod-cta"`, `disabled = this.isConflictResolutionDisabled()`, invoking `private async handleResolveConflict(item: ActiveConflictItem): Promise<void>` (which guards `typeof this.plugin.resolveActiveConflict === "function"` and catches unexpected rejections via `log.warn(...)`).
  2. `"Open copy"` (unchanged).
  3. `"Open original"` (unchanged).
- Add `private updateConflictResolveButtons(): void` updating `.disabled` on every tracked button in `this.conflictResolveButtons`, and invoke it from `refreshSyncStatus()` alongside `this.renderToolbar()`.
- In `renderToolbar()`, disable the `"Synchronize now"` button while `this.plugin.isSyncing || (typeof this.plugin.isResolvingConflictState === "function" && this.plugin.isResolvingConflictState())` (keeping text `"Syncing..."` only when `this.plugin.isSyncing`).

### 2.4. Compatibility Constraints
- Zero new external dependencies; reuses `src/sync/diff.ts` (`analyzeConflictBuffers`), `src/ui/conflict_modal.ts`, `collectActiveConflicts` from `src/ui/sync_log_view.ts`, and existing `.vaultdav-log-mini-btn` / Obsidian `mod-cta` styles (`styles.css` needs no changes).
- Works identically on Desktop, Android, and iOS (`isDesktopOnly: false`), obeys dynamic `Vault#configDir`, `obsidianmd/no-tfile-tfolder-cast`, `ui/sentence-case`, and `commands/*` rules.

## 3. Verification Plan
- `tests/conflict_modal.test.ts`:
  - Verify custom `title`, `localLabel`, `remoteLabel`, `keepLocalLabel`, `keepRemoteLabel`, and `keepBothLabel` render when provided.
  - Verify omitted, empty, or whitespace-only optional labels fall back cleanly to existing defaults (`"Resolve conflict"`, `"Local version"`, `"Remote version"`, `"Keep local"`, `"Keep remote"`, `"Keep both"`) and `"Cancel"` receives default focus when passed as `keepBothLabel`.
- `tests/main.test.ts`:
  - Update `onload()` command registration assertion to expect 6 commands including `{ id: "resolve-active-conflicts", name: "Resolve active conflicts" }`.
  - Verify `resolveActiveConflict()` refuses execution while `isSyncing === true`, while another resolution is already in progress, when unloaded, on invalid/excluded/mismatched paths, on folder targets, and on files exceeding `util.MAX_FILE_SIZE_BYTES` (both stat-time and post-read TOCTOU).
  - Verify missing `conflictPath` notifies `"Conflict copy no longer exists."`, refreshes Sync Log views, and returns `false`.
  - Verify missing `originalPath` opens modal with empty `localContent`, `"Original file (missing)"`, and `"Delete conflict copy"`, supporting both deleting the orphaned copy (`keep_local`) and promoting it (`keep_remote` / `merge`).
  - Verify `"Keep original"`, `"Keep conflict copy"`, `"Save merged"`, and `"Cancel"` perform the exact expected writes and native `app.fileManager.trashFile()` / adapter fallback (`trashLocal` -> `remove`) deletions without watcher suppression, without data loss if write or trash fails, and fail-closed on `trashFile()` errors.
  - Verify mutual exclusion: `triggerSync("auto")`, `triggerSync("manual")`, and `triggerTargetedSync()` refuse/skip while a resolution modal is open, and `onunload()` aborts an open resolution modal with zero post-unload mutations.
  - Verify `resolve-active-conflicts` command handles zero active conflicts gracefully, resolves multiple conflicts sequentially, stops immediately on cancel/unload, and skips vanished items without aborting remaining items.
- `tests/sync_log_view.test.ts`:
  - Verify `"Compare and resolve"` renders with `.vaultdav-log-mini-btn` and `.mod-cta` on active conflict items and invokes `plugin.resolveActiveConflict(item)`.
  - Verify `"Compare and resolve"` and `"Synchronize now"` disable/re-enable live via `refreshSyncStatus()` when `plugin.isSyncing` or `plugin.isResolvingConflictState()` changes.
- `tests/obsidian_linter.test.ts`:
  - Extend `ui/sentence-case` literal extraction to cover conflict modal default constants, `ConflictModalContext` optional label properties, and the `"Compare and resolve"` button literal so existing default assertions (`"Resolve conflict"`, `"Keep local"`, `"Keep remote"`, `"Keep both"`) and all new labels, command names, and notices pass `ui/sentence-case` and `commands/*` checks (`commandIds` contains `"resolve-active-conflicts"`).

## 4. Implementation Steps
1. Extend `ConflictModalContext` alphabetically in `src/types.ts` and wire optional sanitized labels with `DEFAULT_*` constants in `src/ui/conflict_modal.ts`.
2. Implement `isResolvingConflictState()`, `resolveActiveConflict()`, `resolveActiveConflicts()`, mutual exclusion in `triggerSync()`/`triggerTargetedSync()`, `onunload()` modal abort, and the `"resolve-active-conflicts"` command in `src/main.ts`.
3. Add the `"Compare and resolve"` button, disabled-state tracking, and `refreshSyncStatus()` synchronization in `src/ui/sync_log_view.ts`.
4. Add unit tests across `tests/conflict_modal.test.ts`, `tests/sync_log_view.test.ts`, `tests/main.test.ts`, and `tests/obsidian_linter.test.ts`.
5. Update `README.md`, `AGENTS.md`, and `CHANGELOG.md` per `update-documentation` and `vaultdav-dev-workflow`, then run `scripts/verify.sh`.
