# Proposal 019: Temporary Pause for Automatic and Real-Time Sync

- **Status:** Draft
- **Date:** 2026-12-13
- **Scope:** `src/main.ts`, `src/ui/sync_log_view.ts`, `styles.css`, `tests/main.test.ts`, `tests/sync_log_view.test.ts`, `tests/obsidian_linter.test.ts`

## 1. Objective
Users performing bulk vault refactoring, running local scripts, or editing on unstable connections currently have to disable both **Sync interval** and **Real-time sync** in plugin settings and later restore their values. This proposal adds a non-destructive session pause state that suspends automatic background and real-time synchronization while preserving saved settings and keeping manual synchronization available.

## 2. Technical Design

### 2.1. Session Pause State and Commands (`src/main.ts`)
- Add a session-scoped `private isAutoSyncPaused: boolean = false;` property to `VaultDavPlugin` (not persisted to `data.json`, so restarting Obsidian resumes normal configured behavior).
- Add public methods (alphabetical order):
  - `public isAutoSyncPausedState(): boolean`: returns `this.isAutoSyncPaused`.
  - `public setAutoSyncPaused(paused: boolean): void`: updates `this.isAutoSyncPaused`, updates the desktop status bar indicator when idle, refreshes open `SyncLogView` toolbars via `this.refreshSyncLogViews(true)`, and notifies the user with strict Sentence case (`"Automatic sync paused."` or `"Automatic sync resumed."`).
- Register a command in `onload()`:
  - `{ id: "toggle-pause-auto-sync", name: "Pause or resume automatic sync", callback: () => { this.setAutoSyncPaused(!this.isAutoSyncPaused); } }` (no plugin ID/name prefix, no default hotkeys).
- Gate automatic paths:
  - In `triggerSync("auto")`: if `this.isAutoSyncPaused` is `true`, log `log.debug("Skipping auto-sync: automatic sync is paused.")` and return `null` quietly without notices or history writes.
  - In `triggerTargetedSync(events)`: if `this.isAutoSyncPaused` is `true`, log `log.debug("Skipping real-time sync: automatic sync is paused.")` and return `null`.
  - Manual sync (`triggerSync("manual")`) remains unaffected and executes normally while paused.
- Desktop status bar indicator:
  - When idle (`!this.isSyncing`), `!hasErrorStatus`, and `this.isAutoSyncPaused === true`, display `"VaultDAV: paused"` with a scoped class `.vaultdav-status-paused` (preserving click-to-open Sync Log behavior and letting error status take precedence).

### 2.2. Sync Log Toolbar Control (`src/ui/sync_log_view.ts`, `styles.css`)
- In `SyncLogView.renderToolbar()`, add a secondary button beside **Sync now** (and **Cancel sync** when active):
  - Label: `"Resume auto-sync"` when paused, `"Pause auto-sync"` when active.
  - Clicking calls `this.plugin.setAutoSyncPaused(!isPaused)`.
  - Guard optional plugin methods safely for partial test mocks.
- Add minimal `.vaultdav-status-paused` styling in `styles.css` using Obsidian CSS variables (`var(--text-muted)`), zero `!important`, zero hardcoded colors, and zero inline styles.

### 2.3. Compatibility Constraints
- Works on Desktop, Android, and iOS (`isDesktopOnly: false`); mobile accesses pause/resume via the command palette and Sync Log toolbar.
- Strict compliance with `ui/sentence-case`, `commands/*`, and `.vaultdav-*` CSS scoping.

## 3. Verification Plan
- `tests/main.test.ts`:
  - Verify `toggle-pause-auto-sync` command toggles pause state and emits Sentence case notices.
  - Verify `triggerSync("auto")` and `triggerTargetedSync()` skip silently while paused with zero WebDAV calls and zero history writes.
  - Verify `triggerSync("manual")` still executes while paused and restores the `"VaultDAV: paused"` idle status bar afterward when no error occurred.
- `tests/sync_log_view.test.ts`:
  - Verify toolbar renders `"Pause auto-sync"` / `"Resume auto-sync"` dynamically and invokes `setAutoSyncPaused()`.
- `tests/obsidian_linter.test.ts`:
  - Verify command ID/name and UI literals pass linter rules.

## 4. Implementation Steps
1. Add `isAutoSyncPaused`, `isAutoSyncPausedState()`, `setAutoSyncPaused()`, command registration, and quiet skip gates in `src/main.ts`.
2. Add the toolbar pause/resume button in `src/ui/sync_log_view.ts` and `.vaultdav-status-paused` styling in `styles.css`.
3. Add unit tests in `tests/main.test.ts`, `tests/sync_log_view.test.ts`, and `tests/obsidian_linter.test.ts`, then run `scripts/verify.sh`.
