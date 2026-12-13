# Proposal 019: Temporary Pause for Automatic and Real-Time Sync

- **Status:** Implemented
- **Date:** 2026-12-13
- **Scope:** `src/main.ts`, `src/ui/sync_log_view.ts`, `styles.css`, `tests/main.test.ts`, `tests/sync_log_view.test.ts`, `tests/obsidian_linter.test.ts`

## 1. Objective
Users performing bulk vault refactoring, running local scripts, or editing on unstable connections currently have to disable **Sync interval**, **Real-time sync**, and lifecycle sync triggers (**Sync on startup**, **Sync on app resume**, **Sync when back online**) in plugin settings and later restore their values. This proposal adds a non-destructive session pause state that suspends automatic background, lifecycle, and real-time synchronization while preserving saved settings and keeping manual synchronization available.

## 2. Technical Design

### 2.1. Session Pause State, Commands, and Status Bar (`src/main.ts`)
- Add a session-scoped `private isAutoSyncPaused: boolean = false;` property to `VaultDavPlugin` in alphabetical property order (between `historyStore` and `isCheckingAutoSyncEligibility`). Do not persist this state to `data.json`, so restarting Obsidian resumes normal configured behavior.
- Reset `this.isAutoSyncPaused = false;` at the start of `onload()` and inside `onunload()` **before** `this.reportProgress("")`, so disabling, reloading, or unloading the plugin clears both the pause state and any paused status bar indicator.
- Add public methods in alphabetical order:
  - `public isAutoSyncPausedState(): boolean`: returns `this.isAutoSyncPaused`.
  - `public setAutoSyncPaused(paused: boolean): void`: coerces `const nextPaused: boolean = paused === true;`, returns early when `this.isUnloaded || this.isAutoSyncPaused === nextPaused` (idempotent; no duplicate notice or post-unload mutation), updates `this.isAutoSyncPaused = nextPaused`, updates the desktop status bar when idle and without error (`!this.isSyncing && !this.hasStatusBarError()`), refreshes open `SyncLogView` toolbars via `this.refreshSyncLogViews(true)`, and emits an explicit Sentence case notice via separate calls (`log.notify("Automatic sync paused.")` or `log.notify("Automatic sync resumed.")`) so static `ui/sentence-case` extraction inspects both literals.
- Register a fifth command in `onload()` (after `cancel-sync`):
  - `{ callback: () => { this.setAutoSyncPaused(!this.isAutoSyncPaused); }, id: "toggle-pause-auto-sync", name: "Pause or resume automatic sync" }` (keys sorted alphabetically; no plugin ID/name prefix; no default `hotkeys`).
- Gate all automatic and real-time sync paths quietly while keeping manual sync unaffected:
  - In `triggerSync("auto")`: immediately after `this.isUnloaded` and `this.isSyncing` guards (and **before** `util.checkAutoSyncEligibilitySync`, `awaitAutoSyncEligibility`, and configuration checks so paused runs do not probe battery/network state, mutate `sawOfflineState`, or emit configuration notices), if `this.isAutoSyncPaused` is `true`, log `log.debug("Skipping auto-sync: automatic sync is paused.")` and return `null` without notices, status bar changes, or history writes. This covers interval auto-sync, startup sync, reconnect sync, and real-time watcher overflow sync.
  - In `handleResumeEvent()`: if `this.isAutoSyncPaused` is `true`, log `log.debug("Skipping auto-sync: automatic sync is paused.")` and return early **before** updating `this.lastResumeTriggerAt`, so focus or visibility events during a pause do not consume the resume cooldown window.
  - In `configureRealtimeSync()` vault event listeners (`create`, `modify`, `delete`, `rename`): return early when `this.isAutoSyncPaused` is `true` before calling `watcher.enqueueEvent(...)` so bulk refactors while paused do not churn timers or queue stale post-resume events.
  - In `triggerTargetedSync(events)`: immediately after the initial guard (`this.isUnloaded || !this.settings.enableRealtimeSync || events.length === 0 || this.isSyncing`) and **before** eligibility checks, if `this.isAutoSyncPaused` is `true`, log `log.debug("Skipping real-time sync: automatic sync is paused.")` and return `null` (covering any pre-pause queued debounce flush or direct invocation).
  - Post-await race guard: in `awaitAutoSyncEligibility(skipLogPrefix)` (after `await util.checkAutoSyncEligibility(...)` and before checking `eligibility.allowed`), if `this.isAutoSyncPaused` became `true` while awaiting an async battery probe, log ``log.debug(`${skipLogPrefix}: automatic sync is paused.`)`` and return `false`. Also include `this.isAutoSyncPaused` in the post-await early return guards of `triggerSync()` and `triggerTargetedSync()`.
  - Manual sync (`triggerSync("manual")`) remains unaffected and executes normally while paused.
- Desktop status bar state machine (null-safe when `this.statusBarItem === null` on mobile, preserving the existing click-to-open Sync Log listener):
  - Add private helpers in alphabetical order:
    - `clearIdleStatusBar()`: removes `.vaultdav-status-error` and `.vaultdav-status-paused`, removes `title`, and writes `""`.
    - `hasStatusBarError(): boolean`: returns `this.statusBarItem !== null && this.statusBarItem !== undefined && this.statusBarItem.classList.contains("vaultdav-status-error")`.
    - `setStatusBarPaused()`: removes `.vaultdav-status-error`, adds `.vaultdav-status-paused`, sets `title="Open sync log"`, and writes `"VaultDAV: paused"`.
    - `writeStatusBarText(text: string)`: writes `text` via `setText()` when available, falling back to `textContent`.
  - Update `setStatusBarError(message)`: remove `.vaultdav-status-paused` before adding `.vaultdav-status-error`, setting `title="Open sync log"`, and writing the redacted error text so error styling always takes precedence cleanly.
  - Update `reportProgress(message)`:
    - When `safeText === ""` (including `triggerSync()` and `triggerTargetedSync()` `finally` blocks when `!hasErrorStatus && !this.isUnloaded`, and `clearSyncHistory()` when idle): call `setStatusBarPaused()` if `!this.isUnloaded && this.isAutoSyncPaused`; otherwise call `clearIdleStatusBar()`.
    - When `safeText !== ""`: remove both `.vaultdav-status-error` and `.vaultdav-status-paused`, set `title="Open sync log"`, and write `safeText`.
  - Calling `setAutoSyncPaused(...)` while `this.isSyncing` is `true` leaves live progress text untouched (idle state applies on sync finish); calling it while `hasStatusBarError()` is `true` preserves the error indicator until a subsequent sync clears it or `clearSyncHistory()` resets the idle status bar.

### 2.2. Sync Log Toolbar Control (`src/ui/sync_log_view.ts`, `styles.css`)
- In `SyncLogView.renderToolbar()`, add a secondary button (`type = "button"`, no `mod-cta` or `mod-warning` class, remaining enabled even while `this.plugin.isSyncing` is `true`) placed directly **after** `"Synchronize now"` (and **after** the conditional `"Cancel sync"` button when syncing, preserving existing button indices) and **before** `"Refresh"`:
  - Read paused state safely for partial mocks: `const isPaused: boolean = typeof this.plugin.isAutoSyncPausedState === "function" && this.plugin.isAutoSyncPausedState();`.
  - Label: `"Resume auto-sync"` when `isPaused` is `true`, `"Pause auto-sync"` when `isPaused` is `false`.
  - Click handler: `if (typeof this.plugin.setAutoSyncPaused === "function") { this.plugin.setAutoSyncPaused(!isPaused); }`.
- In `styles.css` (adjacent to `.vaultdav-status-error`), add scoped `.vaultdav-status-paused` styling using Obsidian theme variables, zero `!important`, zero hardcoded colors, and zero inline styles:
  - `.vaultdav-status-paused { color: var(--text-muted); cursor: pointer; }`
  - `.vaultdav-status-paused:hover { text-decoration: underline; }`

### 2.3. Compatibility Constraints
- Zero external dependencies and zero Node.js imports (`AGENTS.md`).
- Works on Desktop, Android, and iOS (`isDesktopOnly: false`); mobile handles `statusBarItem === null` safely and accesses pause/resume via the command palette and Sync Log toolbar.
- Strict compliance with `ui/sentence-case`, `commands/*`, `.vaultdav-*` CSS scoping, and alphabetical member/method ordering.

## 3. Verification Plan
- `tests/main.test.ts`:
  - Update the `onload()` command registration assertion from 4 to 5 commands (including `id: "toggle-pause-auto-sync"`, `name: "Pause or resume automatic sync"`), and verify invoking the command toggles `isAutoSyncPausedState()`, calls `refreshSyncLogViews(true)`, and emits `"Automatic sync paused."` / `"Automatic sync resumed."`.
  - Verify `setAutoSyncPaused()` idempotency (repeated same-value calls emit no duplicate notice), early no-op when `isUnloaded` is `true`, and `isAutoSyncPaused` reset on `onunload()` and `onload()` (clearing `"VaultDAV: paused"` and `.vaultdav-status-paused`).
  - Verify `triggerSync("auto")`, interval/startup/reconnect auto-sync, `handleResumeEvent()` (without consuming `lastResumeTriggerAt` cooldown), real-time vault events (not enqueued while paused), and direct `triggerTargetedSync()` calls (including pre-pause queued batches) skip quietly while paused with zero WebDAV calls, zero history writes, zero eligibility probes, and zero notices.
  - Verify post-await race safety: pausing while `awaitAutoSyncEligibility()` (async battery probe) is pending aborts both `triggerSync("auto")` and `triggerTargetedSync()` before starting sync.
  - Verify `triggerSync("manual")` still executes while paused: replaces `"VaultDAV: paused"` with `"Scanning vault..."` (removing `.vaultdav-status-paused`), restores `"VaultDAV: paused"` with `.vaultdav-status-paused` and `title="Open sync log"` on clean completion or clean cancel, and keeps `.vaultdav-status-error` (without `.vaultdav-status-paused`) on sync error or failure.
  - Verify status bar error precedence and transitions: `setAutoSyncPaused(true/false)` preserves `.vaultdav-status-error` while an error is shown, leaves live progress intact while `isSyncing` is `true` (transitioning to `"VaultDAV: paused"` after clean finish), restores `"VaultDAV: paused"` after `clearSyncHistory()` when paused and idle, and remains null-safe on mobile when `statusBarItem === null`.
- `tests/sync_log_view.test.ts`:
  - Verify `renderToolbar()` renders `"Pause auto-sync"` when active and `"Resume auto-sync"` when paused after `"Synchronize now"` (and after `"Cancel sync"` when syncing, keeping `"Cancel sync"` at index 1), remains enabled while syncing, updates in place via `refreshSyncStatus()`, and invokes `setAutoSyncPaused(!isPaused)` on click.
  - Verify partial plugin mocks omitting `isAutoSyncPausedState` and `setAutoSyncPaused` render `"Pause auto-sync"` safely without throwing on click.
- `tests/obsidian_linter.test.ts`:
  - Verify `.vaultdav-status-paused` is present in `styles.css` (synchronized with `src/`), `toggle-pause-auto-sync` passes `commands/*` rules, and `extractedLiterals` includes `"Pause or resume automatic sync"`, `"Automatic sync paused."`, and `"Automatic sync resumed."` with updated minimum counts.

## 4. Implementation Steps
1. Add `isAutoSyncPaused`, `isAutoSyncPausedState()`, `setAutoSyncPaused()`, `toggle-pause-auto-sync` command registration, `onload()`/`onunload()` reset, automatic/real-time/resume/post-await pause gates, and status bar helper updates in `src/main.ts` (alphabetical member and method order).
2. Add the toolbar pause/resume button in `src/ui/sync_log_view.ts` (after `"Cancel sync"` and before `"Refresh"`) and `.vaultdav-status-paused` / `.vaultdav-status-paused:hover` rules in `styles.css`.
3. Update existing assertions and add unit tests in `tests/main.test.ts`, `tests/sync_log_view.test.ts`, and `tests/obsidian_linter.test.ts`.
4. Update `README.md`, `AGENTS.md`, and `CHANGELOG.md` per `update-documentation` and `vaultdav-dev-workflow`, then verify via `scripts/verify.sh` and `scripts/verify.sh --eslint`.
