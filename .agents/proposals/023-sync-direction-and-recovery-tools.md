# Proposal 023: Sync Direction Modes and State Recovery Commands

- **Status:** Draft
- **Date:** 2026-12-13
- **Scope:** `src/types.ts`, `src/settings.ts`, `src/sync/engine.ts`, `src/ui/safety_modal.ts`, `src/main.ts`, `tests/settings.test.ts`, `tests/engine.test.ts`, `tests/main.test.ts`, `tests/obsidian_linter.test.ts`

## 1. Objective
VaultDAV currently supports only bidirectional synchronization and provides no user-facing recovery tools when local sync metadata becomes stale after external server restores or Nextcloud backup rollbacks. This proposal introduces per-device sync direction modes (`Bidirectional`, `Download only`, and `Upload only`) and two explicit recovery commands: **Force full remote scan** (bypassing folder ETag pruning) and **Reset local sync index** (clearing `sync-state.json` safely with user confirmation).

## 2. Technical Design

### 2.1. Sync Direction Setting (`src/types.ts`, `src/settings.ts`)
- Define `export type SyncDirection = "bidirectional" | "download_only" | "upload_only";` in `src/types.ts`.
- Extend `VaultDavSettings` with `syncDirection: SyncDirection` (default: `"bidirectional"`).
- Add `sanitizeSyncDirection(value: unknown): SyncDirection` in `src/settings.ts` and add a declarative `type: "dropdown"` control under `"Advanced sync"`:
  - `name: "Sync direction"`
  - `desc: "Choose whether this device syncs both ways, downloads remote changes only, or uploads local changes only."`
  - Options: `bidirectional: "Bidirectional (default)"`, `download_only: "Download only (mirror remote)"`, `upload_only: "Upload only (push local)"`.

### 2.2. One-Way Sync Engine Semantics (`src/sync/engine.ts`, `src/main.ts`)
- **`download_only` mode:**
  - Never executes remote mutations (`PUT`, `MKCOL`, `MOVE`, `DELETE` are strictly blocked).
  - Applies `create_local_dir`, `download`, and `delete_local` (protected by the Mass Deletion Safety Guard).
  - If a local file differs from remote on conflict, resolves locally without uploading (either saving a local `.conflict-*` copy before downloading remote or keeping local/remote per strategy without remote writes).
  - Suspends the local real-time watcher (`configureRealtimeSync()` clears the watcher while `syncDirection === "download_only"`) since local edits are not uploaded.
- **`upload_only` mode:**
  - Never executes local mutations (`writeBinary`, local `mkdir`, local `trashLocal`/`remove` are strictly blocked).
  - Applies `create_remote_dir`, `upload`, and `delete_remote` (protected by the Mass Deletion Safety Guard).
  - Remote-only additions or remote modifications are ignored without overwriting local files; local edits overwrite remote on conflict (or log a warning when configured for safety).
- **Full-Walk Override (`forceFullWalk`):**
  - Add an optional `options?: { forceFullWalk?: boolean }` parameter to `SyncEngine.runSync(signal?, options?)`.
  - When `options?.forceFullWalk === true`, bypass folder ETag pruning (`shouldAttemptPruning = false`) for that run and reset `syncsSinceFullWalk = 0` upon clean completion.

### 2.3. Recovery Commands (`src/main.ts`, `src/ui/safety_modal.ts`)
- Register two commands in `VaultDavPlugin.onload()` (no plugin ID/name prefix, no default hotkeys):
  1. `{ id: "force-full-scan", name: "Force full remote scan" }`: triggers a manual sync with `{ forceFullWalk: true }`, discovering every remote file and folder directly without modifying `sync-state.json` beforehand.
  2. `{ id: "reset-sync-index", name: "Reset local sync index" }`:
     - Refuses execution if `this.isSyncing === true`.
     - Opens a native Obsidian confirmation `Modal` explaining that resetting the local sync index deletes `sync-state.json` only (no vault or Nextcloud files are deleted) and causes the next sync to reconcile existing files safely.
     - Default focus stays on `"Cancel"`. On confirmation, calls `await this.stateStore.clear()` and notifies `"Local sync index reset."`.

### 2.4. Compatibility Constraints
- Zero external dependencies; full Desktop, Android, and iOS compatibility (`isDesktopOnly: false`).
- Preserves `Vault#configDir`, `ui/sentence-case`, declarative settings, and Mass Deletion Safety Guard enforcement in all directions.

## 3. Verification Plan
- `tests/settings.test.ts`:
  - Verify `DEFAULT_SETTINGS.syncDirection === "bidirectional"`, `sanitizeSyncDirection()`, and declarative dropdown rendering.
- `tests/engine.test.ts`:
  - Verify `download_only` never calls remote write/delete methods on `WebDavClient` and still enforces mass deletion thresholds on `delete_local`.
  - Verify `upload_only` never calls local write/mkdir/delete methods on `vault.adapter` and still enforces mass deletion thresholds on `delete_remote`.
  - Verify `runSync(signal, { forceFullWalk: true })` skips ETag pruning even when cached directory ETags are present and resets `syncsSinceFullWalk` on success.
- `tests/main.test.ts`:
  - Verify `force-full-scan` triggers a manual full scan and `reset-sync-index` requires confirmation, blocks during active sync, and clears `SyncStateStore`.
  - Verify real-time watcher stays disabled when `syncDirection === "download_only"`.
- `tests/obsidian_linter.test.ts`:
  - Verify all new setting strings, command names, modal labels, and notices pass linter checks.

## 4. Implementation Steps
1. Add `SyncDirection` and `VaultDavSettings.syncDirection` in `src/types.ts`, plus defaults, sanitizer, and declarative dropdown in `src/settings.ts`.
2. Enforce `download_only` / `upload_only` plan guards and `forceFullWalk` option in `src/sync/engine.ts`.
3. Add `"force-full-scan"` and `"reset-sync-index"` commands (with confirmation modal) and `download_only` watcher gating in `src/main.ts`.
4. Add unit tests across `tests/settings.test.ts`, `tests/engine.test.ts`, `tests/main.test.ts`, and `tests/obsidian_linter.test.ts`, then run `scripts/verify.sh`.
