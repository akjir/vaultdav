# Proposal 018: Lifecycle Sync Triggers (Startup, Resume, and Reconnect)

- **Status:** Draft
- **Date:** 2026-12-13
- **Scope:** `src/types.ts`, `src/settings.ts`, `src/main.ts`, `tests/settings.test.ts`, `tests/main.test.ts`, `tests/obsidian_linter.test.ts`

## 1. Objective
VaultDAV currently triggers automatic synchronization only via a fixed `setInterval` timer or local file edits (real-time sync). On laptops waking from sleep and on Android or iOS devices where the OS suspends background timers, users must wait for the next interval or trigger a manual sync when opening Obsidian or regaining connectivity. This proposal adds opt-in lifecycle triggers for vault startup, app resume (`focus` / `visibilitychange`), and network reconnection (`online`), bounded by cooldowns and governed by existing auto-sync eligibility checks.

## 2. Technical Design

### 2.1. Settings and Types (`src/types.ts`, `src/settings.ts`)
- Extend `VaultDavSettings` (alphabetical property order):
  - `resumeSyncCooldownSeconds: number` (default: `60`, clamped `15` to `3600`)
  - `startupSyncDelaySeconds: number` (default: `5`, clamped `0` to `300`)
  - `syncOnReconnect: boolean` (default: `false`)
  - `syncOnResume: boolean` (default: `false`)
  - `syncOnStartup: boolean` (default: `false`)
- Add strict sanitizers in `src/settings.ts` (`sanitizeResumeSyncCooldownSeconds`, `sanitizeStartupSyncDelaySeconds`, `sanitizeSyncOnReconnect`, `sanitizeSyncOnResume`, `sanitizeSyncOnStartup`) and persist them in `VaultDavPlugin.loadSettings()` and `persistSettingsData()`.
- Expose declarative controls in `VaultDavSettingTab.getSettingDefinitions()` using strict Sentence case:
  - `"Sync on startup"` (`toggle`), `"Startup sync delay"` (`number`, disabled when `syncOnStartup` is `false`).
  - `"Sync on app resume"` (`toggle`), `"Resume sync cooldown"` (`number`, disabled when `syncOnResume` is `false`).
  - `"Sync when back online"` (`toggle`).

### 2.2. Lifecycle Listeners and Cooldown Guards (`src/main.ts`)
- **Startup sync:** Inside `this.app.workspace.onLayoutReady(...)`, if `this.settings.syncOnStartup` is `true` and `!this.isUnloaded`, schedule a single `window.setTimeout` (tracked and cleared in `onunload()`) after `startupSyncDelaySeconds * 1000` ms to invoke `void this.triggerSync("auto")`.
- **App resume sync:** Register DOM listeners on a dedicated child `Component` (configured/torn down in `configureLifecycleTriggers()` and `onunload()`):
  - `document` `"visibilitychange"` (firing only when `document.visibilityState === "visible"`).
  - `window` `"focus"` (deduplicated against `"visibilitychange"` using `lastAutoOrManualSyncFinishedAt` and `resumeSyncCooldownSeconds`).
  - Ignore resume events while `this.isSyncing === true`, before `this.isLayoutReady === true`, or within `resumeSyncCooldownSeconds` of the previous completed or triggered sync.
- **Reconnect sync:** Register `window` `"offline"` and `"online"` listeners:
  - Track `sawOfflineState: boolean` (also set to `true` whenever `checkAutoSyncEligibilitySync` skips an auto or real-time sync because `Device is offline`).
  - On `"online"`, if `this.settings.syncOnReconnect` is `true` and `sawOfflineState` is `true`, reset `sawOfflineState = false` and schedule a debounced `window.setTimeout` (for example `2000` ms to let mobile interfaces settle) calling `void this.triggerSync("auto")`.
- **Eligibility and Quiet Semantics:** Every lifecycle trigger calls `triggerSync("auto")` so offline, cellular/metered, low-battery, and quiet-skip contracts apply automatically without interrupting the user.

### 2.3. Compatibility Constraints
- Zero external dependencies; uses standard DOM events (`visibilitychange`, `focus`, `online`, `offline`) and `window.setTimeout` / `window.clearTimeout` (`prefer-window-timers`).
- Full Desktop, Android, and iOS compatibility (`isDesktopOnly: false`), guarded safely when `document` or `window` events are unavailable in test environments.
- All UI strings follow `ui/sentence-case` and declarative settings (`getSettingDefinitions()`).

## 3. Verification Plan
- `tests/settings.test.ts`:
  - Verify defaults, sanitizer clamping, and declarative control definitions for all five new settings.
- `tests/main.test.ts`:
  - Verify startup sync runs once after `onLayoutReady` and `startupSyncDelaySeconds`, and cancels cleanly if `onunload()` occurs before the timer fires.
  - Verify resume sync triggers on `visibilitychange` (`visible`) and `focus`, respects `resumeSyncCooldownSeconds`, and skips when `isSyncing` is `true`.
  - Verify reconnect sync fires after an offline transition followed by `online`, skips when `sawOfflineState` is `false`, and respects network/battery eligibility checks.
- `tests/obsidian_linter.test.ts`:
  - Verify new setting names, descriptions, and window-timer usage pass all static rules.

## 4. Implementation Steps
1. Extend `VaultDavSettings` in `src/types.ts` with startup, resume, and reconnect trigger fields.
2. Add defaults, sanitizers, and declarative setting controls in `src/settings.ts`.
3. Implement `configureLifecycleTriggers()`, timer/listener cleanup in `onunload()`, and cooldown tracking in `src/main.ts`.
4. Add unit tests in `tests/settings.test.ts`, `tests/main.test.ts`, and `tests/obsidian_linter.test.ts`, then run `scripts/verify.sh`.
