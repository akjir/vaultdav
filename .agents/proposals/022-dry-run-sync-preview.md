# Proposal 022: Dry-Run Sync Preview Modal

- **Status:** Draft
- **Date:** 2026-12-13
- **Scope:** `src/types.ts`, `src/sync/engine.ts`, `src/ui/preview_modal.ts`, `src/ui/sync_log_view.ts`, `src/main.ts`, `styles.css`, `tests/engine.test.ts`, `tests/preview_modal.test.ts`, `tests/main.test.ts`, `tests/obsidian_linter.test.ts`

## 1. Objective
Before running a first sync on a new device, after changing ignore patterns, or after editing offline for an extended period, users have no way to inspect which files will be uploaded, downloaded, flagged as conflicts, or deleted before changes are applied. This proposal adds a non-mutating dry-run sync preview command and modal that computes the sync plan read-only and lets users review planned changes before optionally executing a sync.

## 2. Technical Design

### 2.1. Read-Only Plan Computation (`src/types.ts`, `src/sync/engine.ts`)
- Define `SyncPreviewItem` and `SyncPreviewSummary` in `src/types.ts`:
  ```typescript
  export interface SyncPreviewItem {
      isDirectory: boolean;
      path: string;
      size: number;
      type: SyncActionType;
  }

  export interface SyncPreviewSummary {
      conflicts: SyncPreviewItem[];
      deleteLocal: SyncPreviewItem[];
      deleteRemote: SyncPreviewItem[];
      downloads: SyncPreviewItem[];
      estimatedDownloadBytes: number;
      estimatedUploadBytes: number;
      foldersToCreate: SyncPreviewItem[];
      remoteBaseDirExists: boolean;
      uploads: SyncPreviewItem[];
      warnings: SyncLogEvent[];
  }
  ```
- Add `public async previewSync(signal?: AbortSignal): Promise<SyncPreviewSummary>` to `SyncEngine`:
  1. Never call `ensureRemoteBaseDir()` (`MKCOL`), `stateStore.save()`, `uploadFile()`, `downloadFile()`, `deleteItem()`, or any local write/delete API.
  2. Probe the remote base directory read-only (`statRemote("", true, signal)` or `probeConnection()`). If `404`, set `remoteBaseDirExists = false` and treat `remoteItems` as `[]`.
  3. Load local state records read-only (if target changed, evaluate against an empty in-memory record map without mutating persisted `sync-state.json`).
  4. Compile active ignore rules (settings + `.vaultdavignore`), execute `walkLocal()` and `walkRemote()` with `signal` (without mutating `syncsSinceFullWalk` or cached ETags), and call `buildSyncPlan()`.
  5. Group non-`noop` / non-`prune_state` actions into `SyncPreviewSummary` along with local/remote byte sizes and warnings.

### 2.2. Sync Preview Modal (`src/ui/preview_modal.ts`, `styles.css`)
- Implement `SyncPreviewModal extends Modal` and helper `openSyncPreviewModal(app, summary, signal?): Promise<boolean>`:
  - Title: `"Sync preview"`.
  - Summary pills showing counts and estimated upload/download bytes (or `"Vault is already up to date."` when zero actions are pending).
  - Collapsible or filterable category sections (`Uploads`, `Downloads`, `Conflicts`, `Local deletions`, `Remote deletions`, `Folders`, `Warnings`), bounded to a paginated visible window (for example first 50 items per category with `"Show more"`) to prevent DOM stalls on large vaults.
  - Actions: `"Close"` (default focus) and `"Apply changes"` (`setCta()`, hidden when zero actions exist).
  - Clean `AbortSignal` and single-settlement lifecycle matching `ConflictResolutionModal` and `MassDeletionModal`.
  - Scope all CSS classes under `.vaultdav-preview-*` using Obsidian theme tokens, responsive `@container` layout, focus-visible styling, and zero inline styles.

### 2.3. Commands and Entry Points (`src/main.ts`, `src/ui/sync_log_view.ts`)
- Register command `{ id: "preview-sync", name: "Preview sync changes" }` in `VaultDavPlugin.onload()`.
- Add `public async previewSync(): Promise<SyncPreviewSummary | null>`:
  - Checks configuration and `isSyncing`, shows `"Previewing sync changes..."` in the desktop status bar, runs `engine.previewSync(controller.signal)`, and opens `SyncPreviewModal`.
  - If the user clicks `"Apply changes"`, runs `this.triggerSync("manual")` immediately afterward (which re-plans cleanly against current state and enforces mass deletion and interactive conflict guards).
- Optionally expose a `"Preview"` button in the `SyncLogView` toolbar next to `"Sync now"`.

### 2.4. Compatibility Constraints
- Zero write mutations during preview (`MKCOL`, `PUT`, `DELETE`, `writeBinary`, `mkdir`, `trashLocal`, and `sync-state.json` writes are strictly prohibited).
- Full Desktop, Android, and iOS support (`isDesktopOnly: false`), `Vault#configDir` compliance, strict `ui/sentence-case`, and zero `innerHTML`.

## 3. Verification Plan
- `tests/engine.test.ts`:
  - Verify `previewSync()` issues only read-only local and WebDAV calls, returns accurate action groupings and byte estimates, handles a missing remote base directory (`404`) without calling `MKCOL`, and leaves `SyncStateStore` untouched.
  - Verify `previewSync()` supports cooperative `AbortSignal` cancellation.
- `tests/preview_modal.test.ts`:
  - Verify modal renders empty-state text, grouped sections with pagination, default `"Close"` focus, single settlement on `"Apply changes"` vs `"Close"` / `Escape`, and clean DOM teardown.
- `tests/main.test.ts`:
  - Verify `preview-sync` command triggers `previewSync()`, does not run sync when closed, and triggers `triggerSync("manual")` when confirmed.
- `tests/obsidian_linter.test.ts`:
  - Verify command ID/name, modal strings, and CSS compliance.

## 4. Implementation Steps
1. Add `SyncPreviewItem` and `SyncPreviewSummary` to `src/types.ts`.
2. Implement read-only `previewSync(signal?)` in `src/sync/engine.ts`.
3. Create `src/ui/preview_modal.ts` and add scoped `.vaultdav-preview-*` styles in `styles.css`.
4. Wire `previewSync()`, the `"preview-sync"` command in `src/main.ts`, and the optional `"Preview"` toolbar button in `src/ui/sync_log_view.ts`.
5. Add unit tests across `tests/engine.test.ts`, `tests/preview_modal.test.ts`, `tests/main.test.ts`, and `tests/obsidian_linter.test.ts`, then run `scripts/verify.sh`.
