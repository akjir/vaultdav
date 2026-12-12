# Proposal 021: Resolve Active Conflict Copies from Sync Log

- **Status:** Draft
- **Date:** 2026-12-13
- **Scope:** `src/types.ts`, `src/ui/conflict_modal.ts`, `src/ui/sync_log_view.ts`, `src/main.ts`, `tests/conflict_modal.test.ts`, `tests/sync_log_view.test.ts`, `tests/main.test.ts`, `tests/obsidian_linter.test.ts`

## 1. Objective
Automatic background syncs and real-time syncs intentionally fall back to `keep_both` and create `.conflict-*` copies so they never interrupt editing with modals. Currently, the **Active conflict copies** section of the Sync Log only lets users open the original and conflict files separately, forcing manual side-by-side comparison and manual file deletion. This proposal adds direct visual conflict resolution for existing `.conflict-*` files from the Sync Log and the command palette by reusing `ConflictResolutionModal`.

## 2. Technical Design

### 2.1. Configurable Labels on `ConflictResolutionModal` (`src/types.ts`, `src/ui/conflict_modal.ts`)
- Extend `ConflictModalContext` with optional presentation properties (preserving backward compatibility with in-sync conflict resolution):
  - `keepBothLabel?: string` (default `"Keep both"`)
  - `keepLocalLabel?: string` (default `"Keep local"`)
  - `keepRemoteLabel?: string` (default `"Keep remote"`)
  - `localLabel?: string` (default `"Local version"`)
  - `remoteLabel?: string` (default `"Remote version"`)
  - `title?: string` (default `"Resolve conflict"`)
- When resolving an existing vault conflict pair (`originalPath` vs `conflictPath`):
  - Pass `localLabel: "Original file"`, `remoteLabel: "Conflict copy"`, `keepLocalLabel: "Keep original"`, `keepRemoteLabel: "Keep conflict copy"`, and `keepBothLabel: "Cancel"` (closing/cancelling returns `{ choice: "keep_both" }` and leaves both files untouched).

### 2.2. Resolution Workflow (`src/main.ts`)
- Add `public async resolveActiveConflict(item: ActiveConflictItem): Promise<boolean>` to `VaultDavPlugin`:
  1. Reject immediately with a `Notice` if `this.isSyncing === true` (`"Wait for synchronization to finish before resolving conflicts."`).
  2. Validate both `item.originalPath` and `item.conflictPath` via `util.normalizeVaultPath()`, `util.isExcludedPath(..., configDir)`, and `util.parseConflictCopyPath(item.conflictPath)` (verifying the parsed original path matches `item.originalPath`).
  3. Stat both files via `vault.adapter.stat()`. Verify neither exceeds `util.MAX_FILE_SIZE_BYTES`.
     - If `conflictPath` no longer exists, notify `"Conflict copy no longer exists."`, refresh Sync Log views, and return `false`.
     - If `originalPath` does not exist, treat local content as empty `ArrayBuffer` (or offer promoting the conflict copy to `originalPath`).
  4. Read both buffers via `vault.adapter.readBinary()` and open `resolveConflictModal(this.app, context)`.
  5. Apply the user decision safely:
     - `keep_both` (or modal closed): make zero file mutations and return `false`.
     - `keep_local` (`"Keep original"`): remove `conflictPath` via `app.fileManager.trashFile()` (falling back to `adapter.trashLocal()`).
     - `keep_remote` (`"Keep conflict copy"`): write conflict copy bytes to `originalPath` via `vault.adapter.writeBinary()`, then trash `conflictPath`.
     - `merge` (`"Save merged"`): write `decision.mergedContent` to `originalPath` via `vault.adapter.writeBinary()`, then trash `conflictPath`.
  6. Do NOT suppress the real-time watcher for these user-initiated mutations so the next real-time or scheduled sync propagates the resolved original file and removes the conflict copy on Nextcloud.
  7. Refresh open `SyncLogView` panes (`this.refreshSyncLogViews(false)`).
- Register command `{ id: "resolve-active-conflicts", name: "Resolve active conflicts" }` in `onload()`: opens the Sync Log or iterates active conflict copies sequentially until all are resolved or cancelled.

### 2.3. Sync Log UI Action (`src/ui/sync_log_view.ts`)
- In `renderActiveConflicts()`, add a `"Compare and resolve"` button (styled with `.vaultdav-log-mini-btn` / `mod-cta`) alongside `"Open copy"` and `"Open original"` on each active conflict row.
- Disable the button while `this.plugin.isSyncing === true` or while a resolution modal is open.

### 2.4. Compatibility Constraints
- Zero new external dependencies; reuses `src/sync/diff.ts` (`analyzeConflictBuffers`) and `src/ui/conflict_modal.ts`.
- Works identically on Desktop, Android, and iOS (`isDesktopOnly: false`), obeys `Vault#configDir`, `ui/sentence-case`, and `commands/*` rules.

## 3. Verification Plan
- `tests/conflict_modal.test.ts`:
  - Verify custom card labels and button labels render when provided and default to existing labels when omitted.
- `tests/main.test.ts`:
  - Verify `resolveActiveConflict()` refuses execution while `isSyncing === true` or on excluded/mismatched paths.
  - Verify `"Keep original"`, `"Keep conflict copy"`, `"Save merged"`, and `"Cancel"` perform the exact expected writes and trash operations without data loss.
  - Verify `resolve-active-conflicts` command handles zero active conflicts gracefully.
- `tests/sync_log_view.test.ts`:
  - Verify `"Compare and resolve"` renders on active conflict items and invokes `plugin.resolveActiveConflict(item)`.
- `tests/obsidian_linter.test.ts`:
  - Verify all new command names, labels, and notices pass `ui/sentence-case` and `commands/*` checks.

## 4. Implementation Steps
1. Extend `ConflictModalContext` in `src/types.ts` and wire optional labels in `src/ui/conflict_modal.ts`.
2. Implement `resolveActiveConflict()` and register the `"resolve-active-conflicts"` command in `src/main.ts`.
3. Add the `"Compare and resolve"` button to active conflict rows in `src/ui/sync_log_view.ts`.
4. Add unit tests across `tests/conflict_modal.test.ts`, `tests/sync_log_view.test.ts`, `tests/main.test.ts`, and `tests/obsidian_linter.test.ts`, then run `scripts/verify.sh`.
