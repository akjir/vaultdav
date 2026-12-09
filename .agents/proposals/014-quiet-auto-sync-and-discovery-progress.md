# Proposal 014: Quiet Auto-Sync Notifications and Discovery Progress

- **Status:** Draft
- **Date:** 2026-12-09
- **Scope:** `src/main.ts`, `src/sync/engine.ts`, `tests/main.test.ts`, `tests/engine.test.ts`, `tests/obsidian_linter.test.ts`

## 1. Objective
Background auto-sync currently emits two Obsidian `Notice` popups (`Starting synchronization...` and `Sync complete (...)`) on every scheduled interval even when zero files changed, and emits `"Synchronization is already in progress."` if a prior sync is still running. In addition, the desktop status bar remains empty (or shows a previous error) during the vault discovery phase (`walkLocal` and `walkRemote`) until the first file transfer starts. This proposal makes background auto-sync quiet when idle and surfaces live discovery progress in the status bar.

## 2. Technical Design

### 2.1. Quiet Auto-Sync Notification Policy (`src/main.ts`)
- Distinguish `trigger === "manual"` from `trigger === "auto"` in `VaultDavPlugin.triggerSync(trigger)`:
  - When `trigger === "auto"`:
    - If `this.isSyncing === true`, log `log.debug("Skipping scheduled auto-sync: synchronization is already in progress.")` and return `null` without creating a `Notice`.
    - Do not show `"Starting synchronization..."`.
    - On clean completion (`result.errors.length === 0`), show a `Notice` only if at least one file or conflict changed (`uploaded + downloaded + conflictsResolved + deletedLocal + deletedRemote > 0`), or stay completely silent for no-op checks (always recording the folded no-op run in `SyncHistoryStore`).
    - Always show `Notice` popups and error status bar indicators when errors occur or sync throws, and when credentials/settings are missing (rate-limited or once per failure state to avoid repeated interval popups).
  - When `trigger === "manual"`:
    - Preserve existing immediate feedback notices (`"Starting synchronization..."`, completion summary, and already-in-progress notice).

### 2.2. Discovery-Phase Status Bar Progress (`src/main.ts`, `src/sync/engine.ts`)
- At the start of `triggerSync()` (before `engine.runSync()`), call `this.reportProgress("Scanning vault...")` so any stale error indicator clears immediately and desktop users see live feedback during `ensureRemoteBaseDir()`, `walkLocal()`, and `walkRemote()`.
- In `SyncEngine.runSync()`, optionally report `"Planning sync..."` or keep `"Scanning vault..."` until file transfers emit `formatTransferProgress(...)`.
- All UI literals follow strict Obsidian Sentence case (`"Scanning vault..."`).

### 2.3. Compatibility Constraints
- Desktop status bar updates remain null-safe on Mobile (`this.statusBarItem === null`).
- Zero new settings required unless a future setting for notice verbosity is requested; all behavior is deterministic and backward-compatible with `isDesktopOnly: false`.

## 3. Verification Plan
- `tests/main.test.ts`:
  - Verifies `triggerSync("auto")` suppresses `"Starting synchronization..."` and completion `Notice` on no-op runs, suppresses already-in-progress `Notice`, and still notifies on changes, partial errors, and thrown failures.
  - Verifies `triggerSync("manual")` continues to display start and completion notices.
  - Verifies `reportProgress("Scanning vault...")` clears prior `vaultdav-status-error` styling at sync start before `runSync()` resolves.
- `tests/obsidian_linter.test.ts`:
  - Verifies all new UI strings comply with `ui/sentence-case`.

## 4. Implementation Steps
1. Update `triggerSync()` in `src/main.ts` to apply the `trigger === "auto"` notification policy and report `"Scanning vault..."` at sync start.
2. Add unit tests in `tests/main.test.ts` covering `"auto"` vs `"manual"` notice behavior and discovery status bar transitions.
3. Update `README.md` sync behavior notes if needed and run `typecheck`, `test`, and `build`.
