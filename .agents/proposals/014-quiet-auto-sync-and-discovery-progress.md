# Proposal 014: Quiet Auto-Sync Notifications and Discovery Progress

- **Status:** Implemented
- **Date:** 2026-12-09
- **Scope:** `src/main.ts`, `tests/main.test.ts`, `tests/obsidian_linter.test.ts`, `README.md`

## 1. Objective
Background auto-sync (`VaultDavPlugin.triggerSync("auto")`) currently emits two Obsidian `Notice` popups (`"Starting synchronization..."` and `"Sync complete (...)"`) on every scheduled interval even when zero files or conflicts changed, emits `"Synchronization is already in progress."` if a prior sync is running, and repeats missing-configuration notices on every interval. In addition, the desktop status bar remains empty (or keeps a stale error indicator) during full-sync vault discovery (`loadCustomIgnoreMatchers()`, `ensureRemoteBaseDir()`, `stateStore.load()`, `walkLocal()`, and `walkRemote()`) until the first file transfer starts. This proposal makes background auto-sync quiet when idle or overlapping, deduplicates repeated auto-sync configuration notices per failure state, and surfaces live discovery progress in the status bar.

## 2. Technical Design

### 2.1. Quiet Auto-Sync Notification Policy (`src/main.ts`)
- Define a module-local union type and pure helper in `src/main.ts` (alphabetically sorted with zero implicit `undefined` and defensive `Number.isFinite()` checks):
  ```typescript
  type AutoConfigFailureState =
      | "missing_app_password"
      | "missing_secret_storage"
      | "unconfigured";

  function hasVisibleSyncChanges(result: SyncResult): boolean {
      return (
          (Number.isFinite(result.uploaded) && result.uploaded > 0) ||
          (Number.isFinite(result.downloaded) && result.downloaded > 0) ||
          (Number.isFinite(result.conflictsResolved) &&
              result.conflictsResolved > 0) ||
          (Number.isFinite(result.deletedLocal) && result.deletedLocal > 0) ||
          (Number.isFinite(result.deletedRemote) && result.deletedRemote > 0)
      );
  }
  ```
  Reuse `hasVisibleSyncChanges(result)` in both the mid-plan cancellation notice check and the clean completion notice check.
- Track deduplicated auto-sync pre-flight configuration failures on `VaultDavPlugin` via a private field `private lastAutoConfigFailureState: AutoConfigFailureState | null = null;` and an alphabetically sorted private helper `shouldNotifyConfigFailure(trigger: SyncRunTrigger, state: AutoConfigFailureState, debugMessage: string): boolean`:
  - When `trigger === "manual"`: return `true` immediately without mutating `this.lastAutoConfigFailureState`, so the caller emits `log.notify(...)`.
  - When `trigger === "auto"`:
    - If `this.lastAutoConfigFailureState !== state`, set `this.lastAutoConfigFailureState = state` and return `true`, so the caller emits `log.notify(...)` once.
    - If `this.lastAutoConfigFailureState === state`, emit `log.debug(debugMessage)` and return `false` without creating a `Notice`.
  - Keeping all three `log.notify("...")` string literals directly at their call sites in `triggerSync()` preserves static `LOG_NOTIFY_REGEX` (`tests/obsidian_linter.test.ts`) and `eslint-plugin-obsidianmd` `ui/sentence-case` coverage.
  - Pre-flight configuration failures do not modify `statusBarItem` and do not write a `SyncRunRecord` to `SyncHistoryStore` (matching existing pre-flight behavior because clicking the status bar opens the sync log).
  - Reset `this.lastAutoConfigFailureState = null` in `onload()`, `onunload()`, synchronously at the start of `saveSettings()` (before `await this.persistSettingsData()`), and in `triggerSync()` immediately after all three pre-flight configuration checks pass (for both `"manual"` and `"auto"`).
- Distinguish `trigger === "auto"` from `trigger === "manual"` across every branch of `VaultDavPlugin.triggerSync(trigger)`:
  - **Already syncing (`this.isSyncing === true`):**
    - `trigger === "auto"`: log `log.debug("Skipping scheduled auto-sync: synchronization is already in progress.")` and return `null` with zero `Notice`, zero history writes, and zero status bar changes.
    - `trigger === "manual"`: emit `log.notify("Synchronization is already in progress.")` and return `null`.
  - **Auto-sync network and battery eligibility (`trigger === "auto"`):**
    - Preserve existing quiet skip behavior (`util.checkAutoSyncEligibilitySync` and `awaitAutoSyncEligibility`) with zero `Notice`, zero history writes, and zero status bar changes.
  - **Pre-flight configuration checks:**
    - `!this.hasSecretStorage()` -> state `"missing_secret_storage"`, notice `"Obsidian 1.13.2 or newer is required for secure password storage."`, debug `"Skipping auto-sync: secret storage is unavailable."`.
    - `this.settings.url.trim() === "" || this.settings.username.trim() === "" || secretId === ""` -> state `"unconfigured"`, notice `"Configure Nextcloud WebDAV settings before syncing."`, debug `"Skipping auto-sync: plugin is not configured."`.
    - `appPassword === ""` -> state `"missing_app_password"`, notice `"App password secret was not found in secret storage."`, debug `"Skipping auto-sync: app password secret is missing."`.
  - **Sync start:**
    - `trigger === "manual"`: emit `log.notify("Starting synchronization...")` immediately before `await engine.runSync(controller.signal)`.
    - `trigger === "auto"`: omit `"Starting synchronization..."`.
  - **Clean completion (`result.errors.length === 0`, not cancelled, not aborted):**
    - Always persist the run via `await this.recordSyncRunSafely(runRecord)` so `SyncHistoryStore` records the check and folds consecutive no-op runs per `isNoopRun()`.
    - `trigger === "manual"`: always emit ``log.notify(`Sync complete (up: ${result.uploaded}, down: ${result.downloaded}, conflicts: ${result.conflictsResolved}, del: ${result.deletedLocal + result.deletedRemote}).`)``.
    - `trigger === "auto"`: emit the same `Sync complete (...)` notice only when `hasVisibleSyncChanges(result)` is `true`; stay completely silent when zero files or conflicts changed (including no-op and folder-only runs so an all-zero popup is never shown).
  - **User-initiated cancellation (`result.cancelled === true` or `catch` with `isSyncCancelledError(err)`):**
    - Preserve existing cancellation notices for both `"manual"` and `"auto"` triggers while loaded (cancellation while loaded is initiated by the user via `cancel-sync` or the Sync Log toolbar; `onunload()` returns early via `this.isUnloaded` without notifying).
  - **Mass deletion aborts (`result.aborted === true`), partial errors (`result.errors.length > 0`), and thrown non-cancellation errors (`catch`):**
    - Preserve existing `Notice` popups and `setStatusBarError(...)` indicators (`vaultdav-status-error`) for both `"manual"` and `"auto"` triggers.
- Preserve `VaultDavPlugin.triggerTargetedSync(events)` unchanged: real-time sync continues to skip quietly with `log.debug(...)` and zero notices when unconfigured, missing a password, offline, or ineligible, stays quiet on start and clean completion, and notifies only on errors, mass deletion blocks, and thrown failures.

### 2.2. Discovery-Phase Status Bar Progress (`src/main.ts`)
- In `VaultDavPlugin.triggerSync(trigger)`, call `this.reportProgress("Scanning vault...")` synchronously immediately after setting `this.isSyncing = true` (after all pre-flight checks pass and `this.lastAutoConfigFailureState = null`, and before `this.refreshSyncLogViews(true)` and `engine.runSync(controller.signal)`):
  - Applies to both `trigger === "manual"` and `trigger === "auto"` runs that start execution.
  - Because `reportProgress()` removes `vaultdav-status-error` and sets `title="Open sync log"`, any stale error indicator clears immediately on sync start before `engine.runSync()` resolves.
  - Skipped, ineligible, already-syncing, or unconfigured runs return before `this.isSyncing = true` and therefore never call `reportProgress("Scanning vault...")` and never clear an existing `vaultdav-status-error` indicator.
- Keep `"Scanning vault..."` active throughout `loadCustomIgnoreMatchers()`, `ensureRemoteBaseDir()`, `stateStore.load()`, `walkLocal()`, and `walkRemote()` until one of the following occurs:
  - File transfers emit `formatTransferProgress(...)` via `SyncEngine`'s `ProgressReporter`.
  - User cancellation calls `cancelActiveSync()`, which sets `"Cancelling synchronization..."`.
  - Errors, mass deletion blocks, or thrown failures call `this.setStatusBarError(...)` (`hasErrorStatus = true`).
  - Clean or cancelled completion reaches `finally` and clears the status bar via `this.reportProgress("")` (when `!hasErrorStatus && !this.isUnloaded`).
- Do not emit `"Planning sync..."` in `SyncEngine.runSync()`: `buildSyncPlan()` is synchronous in-memory computation, so an intermediate label would either fail to paint or remain stale during non-transfer directory or deletion phases.
- Do not emit `"Scanning vault..."` in `triggerTargetedSync()`, which operates on explicit `VaultWatcher` paths without running full vault discovery.
- Keep all UI strings in strict Obsidian Sentence case (`"Scanning vault..."`).

### 2.3. Compatibility Constraints
- Desktop status bar updates remain null-safe on Mobile (`this.statusBarItem === null` or `undefined` in `reportProgress()`).
- Zero new runtime or dev dependencies, zero new `VaultDavSettings` fields, zero `manifest.json` / `minAppVersion` (`1.13.2`) changes, and full `isDesktopOnly: false` compatibility.
- Keep all log messages credential-safe (zero URLs, usernames, or passwords in new `log.debug()` strings).

## 3. Verification Plan
- `tests/main.test.ts`:
  - Verify `triggerSync("auto")` while `isSyncing === true` returns `null` with zero `Notice`, logs `Skipping scheduled auto-sync: synchronization is already in progress.`, and preserves any existing status bar state.
  - Verify `triggerSync("auto")` suppresses `"Starting synchronization..."` on start, suppresses `"Sync complete (...)"` on clean no-op and folder-only runs (still recording and folding no-op runs in `SyncHistoryStore`), and emits `"Sync complete (...)"` when at least one file or conflict changed (`uploaded`, `downloaded`, `conflictsResolved`, `deletedLocal`, or `deletedRemote` > 0).
  - Verify `triggerSync("auto")` still sets `vaultdav-status-error` and emits `Notice` popups on partial errors, mass deletion blocks, and thrown failures, and preserves user-initiated cancellation notices while loaded (and silence after `onunload()`).
  - Verify `triggerSync("auto")` deduplicates pre-flight configuration notices (`missing_secret_storage`, `unconfigured`, `missing_app_password`) to once per failure state without setting `vaultdav-status-error` or writing history, notifies again on state transition, resets deduplication on `saveSettings()`, `onload()`, `onunload()`, and after pre-flight checks pass, while `triggerSync("manual")` always notifies immediately and `triggerTargetedSync()` stays completely silent when unconfigured.
  - Verify `triggerSync("manual")` preserves `"Starting synchronization..."`, `"Synchronization is already in progress."`, and `"Sync complete (...)"` notices (including on no-op runs).
  - Verify `triggerSync()` (both `"manual"` and `"auto"`) calls `reportProgress("Scanning vault...")` synchronously before `engine.runSync()` resolves, clearing prior `vaultdav-status-error` styling and text immediately, transitioning to transfer progress or `"Cancelling synchronization..."` and clearing to `""` on clean/cancelled exit, while leaving pre-existing `vaultdav-status-error` untouched when an auto-sync skips pre-flight checks and staying null-safe when `statusBarItem` is `null` (Mobile).
- `tests/obsidian_linter.test.ts`:
  - Add top-level `REPORT_PROGRESS_REGEX = /\.reportProgress\(\s*["']([^"']+)["']\s*\)/g` (alphabetical order) to `uiLiteralRegexes` in the `ui/sentence-case` guard so non-empty string literals passed to `.reportProgress(...)` are statically checked.
  - Assert `extractedLiterals` contains `"Scanning vault..."` and `"Cancelling synchronization..."`.

## 4. Implementation Steps
1. Update `src/main.ts`: add `AutoConfigFailureState`, `hasVisibleSyncChanges()`, `lastAutoConfigFailureState`, and `shouldNotifyConfigFailure()`; update `onload()`, `onunload()`, `saveSettings()`, and `triggerSync()` for quiet auto-sync notifications, per-state config notice deduplication, and synchronous `this.reportProgress("Scanning vault...")` at sync start.
2. Add and update unit tests in `tests/main.test.ts` covering `"auto"` vs `"manual"` notifications, pre-flight config notice deduplication and resets, discovery progress clearing stale `vaultdav-status-error`, and mobile null-safety.
3. Add `REPORT_PROGRESS_REGEX` and `"Scanning vault..."` / `"Cancelling synchronization..."` assertions in `tests/obsidian_linter.test.ts`.
4. Update `README.md` (desktop status bar discovery/transfer progress note and quiet scheduled auto-sync summary under `## Sync Behavior`) and `CHANGELOG.md` (`[Unreleased]` per `vaultdav-dev-workflow`), then verify via `scripts/verify.sh` and `scripts/verify.sh --eslint`.
