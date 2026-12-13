# Proposal 018: Lifecycle Sync Triggers (Startup, Resume, and Reconnect)

- **Status:** Implemented
- **Date:** 2026-12-13
- **Scope:** `src/types.ts`, `src/settings.ts`, `src/main.ts`, `tests/obsidian_mock.ts`, `tests/settings.test.ts`, `tests/main.test.ts`, `tests/engine.test.ts`, `tests/obsidian_linter.test.ts`

## 1. Objective
VaultDAV currently triggers automatic synchronization only via a fixed `setInterval` timer or local file edits (real-time sync). On laptops waking from sleep and on Android or iOS devices where the OS suspends background timers, users must wait for the next interval or trigger a manual sync when opening Obsidian or regaining connectivity. This proposal adds opt-in lifecycle triggers for vault startup, app resume (`focus` and `visibilitychange`), and network reconnection (`online`), bounded by cooldowns and governed by existing auto-sync eligibility checks.

## 2. Technical Design

### 2.1. Settings and Types (`src/types.ts`, `src/settings.ts`, `src/main.ts`)
- Extend `VaultDavSettings` in `src/types.ts` (alphabetical property order) with five opt-in lifecycle trigger properties:
  - `resumeSyncCooldownSeconds: number` (default: `60`)
  - `startupSyncDelaySeconds: number` (default: `5`)
  - `syncOnReconnect: boolean` (default: `false`)
  - `syncOnResume: boolean` (default: `false`)
  - `syncOnStartup: boolean` (default: `false`)
- Export explicit numeric bound constants in `src/settings.ts` (module top-level, alphabetical order) and include all five defaults in frozen `DEFAULT_SETTINGS`:
  - `MAX_RESUME_SYNC_COOLDOWN_SECONDS: number = 3600`
  - `MAX_STARTUP_SYNC_DELAY_SECONDS: number = 300`
  - `MIN_RESUME_SYNC_COOLDOWN_SECONDS: number = 15`
  - `MIN_STARTUP_SYNC_DELAY_SECONDS: number = 0`
- Add strict sanitizers in `src/settings.ts` (alphabetical order), matching existing sanitizer contracts in `src/settings.ts`:
  - `sanitizeResumeSyncCooldownSeconds(value: unknown): number`: when `typeof value === "number" && Number.isFinite(value) && value >= MIN_RESUME_SYNC_COOLDOWN_SECONDS`, return `Math.min(MAX_RESUME_SYNC_COOLDOWN_SECONDS, Math.floor(value))`; otherwise return `DEFAULT_SETTINGS.resumeSyncCooldownSeconds` (`60`).
  - `sanitizeStartupSyncDelaySeconds(value: unknown): number`: when `typeof value === "number" && Number.isFinite(value) && value >= MIN_STARTUP_SYNC_DELAY_SECONDS`, return `Math.min(MAX_STARTUP_SYNC_DELAY_SECONDS, Math.floor(value))`; otherwise return `DEFAULT_SETTINGS.startupSyncDelaySeconds` (`5`).
  - `sanitizeSyncOnReconnect(value: unknown): boolean`: return `value === true`.
  - `sanitizeSyncOnResume(value: unknown): boolean`: return `value === true`.
  - `sanitizeSyncOnStartup(value: unknown): boolean`: return `value === true`.
- Update `VaultDavSettingTab` in `src/settings.ts` using Obsidian `>=1.13.2` declarative settings (`getSettingDefinitions()`, `getControlValue()`, and `setControlValue()`):
  - Insert five controls into Group 1 directly after `"Real-time debounce delay"` and before `"Conflict strategy"` (preserving the existing 5-group layout), using strict `ui/sentence-case`:
    - `"Sync on startup"`: `type: "toggle"`, `key: "syncOnStartup"`, `defaultValue: DEFAULT_SETTINGS.syncOnStartup`, `desc: "Run an automatic sync shortly after opening the vault (disabled by default)."`.
    - `"Startup sync delay"`: `type: "number"`, `key: "startupSyncDelaySeconds"`, `defaultValue: DEFAULT_SETTINGS.startupSyncDelaySeconds`, `disabled: (): boolean => !this.pluginInstance.settings.syncOnStartup`, `min: MIN_STARTUP_SYNC_DELAY_SECONDS`, `max: MAX_STARTUP_SYNC_DELAY_SECONDS`, `placeholder: "5"`, `step: 1`, `desc: "Seconds to wait after vault layout loads before running startup sync (0 to 300)."`.
    - `"Sync on app resume"`: `type: "toggle"`, `key: "syncOnResume"`, `defaultValue: DEFAULT_SETTINGS.syncOnResume`, `desc: "Run an automatic sync when returning to the app after the cooldown elapses (disabled by default)."`.
    - `"Resume sync cooldown"`: `type: "number"`, `key: "resumeSyncCooldownSeconds"`, `defaultValue: DEFAULT_SETTINGS.resumeSyncCooldownSeconds`, `disabled: (): boolean => !this.pluginInstance.settings.syncOnResume`, `min: MIN_RESUME_SYNC_COOLDOWN_SECONDS`, `max: MAX_RESUME_SYNC_COOLDOWN_SECONDS`, `placeholder: "60"`, `step: 1`, `desc: "Minimum seconds between the previous sync and a resume-triggered sync (15 to 3600)."`.
    - `"Sync when back online"`: `type: "toggle"`, `key: "syncOnReconnect"`, `defaultValue: DEFAULT_SETTINGS.syncOnReconnect`, `desc: "Run an automatic sync shortly after the device regains network connectivity (disabled by default)."`.
  - Wire all five keys into `getControlValue(key)` and `setControlValue(key, value)`, persisting each change via `await this.pluginInstance.saveSettings()`:
    - Parse `"resumeSyncCooldownSeconds"` and `"startupSyncDelaySeconds"` via `parseNumericInput(value)` before sanitizing.
    - For `"syncOnStartup"` and `"syncOnResume"`, call `this.refreshDomState()` (guarded by `typeof this.refreshDomState === "function"`) so dependent `disabled` predicates update in place without rebuilding the tab.
- Update `VaultDavPlugin.loadSettings()` and `persistSettingsData()` in `src/main.ts` to sanitize and persist all five fields (preventing invalid or out-of-range in-memory mutations from being written to `data.json`), and invoke `this.configureLifecycleTriggers()` from `saveSettings()` alongside `configureAutoSync()` and `configureRealtimeSync()`.

### 2.2. Lifecycle Listeners and Cooldown Guards (`src/main.ts`)
- Export module-top-level constant `RECONNECT_SYNC_DEBOUNCE_MS: number = 2000` in `src/main.ts`.
- Track private lifecycle state on `VaultDavPlugin` (explicitly initialized, and reset via `clearLifecycleTriggers()` at the start of `onload()` and inside `onunload()`):
  - `activeSyncOnReconnect: boolean = false`
  - `activeSyncOnResume: boolean = false`
  - `hasScheduledStartupSync: boolean = false`
  - `lastFullSyncFinishedAt: number = 0`
  - `lastResumeTriggerAt: number = 0`
  - `lifecycleTriggersComponent: Component | null = null`
  - `reconnectSyncTimerId: number | null = null`
  - `sawOfflineState: boolean = false`
  - `startupSyncTimerId: number | null = null`
- **Startup sync (`scheduleStartupSync()`):**
  - Capture `const loadVersion: number = this.lifecycleVersion;` before registering `this.app.workspace.onLayoutReady(...)` in `onload()`. Inside the callback, return early if `this.isUnloaded || this.lifecycleVersion !== loadVersion`, set `this.isLayoutReady = true`, and call `this.configureRealtimeSync()`, `this.configureLifecycleTriggers()`, and `this.scheduleStartupSync()`.
  - `scheduleStartupSync()` runs at most once per plugin load (`if (this.isUnloaded || !this.isLayoutReady || this.hasScheduledStartupSync || !this.settings.syncOnStartup) return;`), sets `this.hasScheduledStartupSync = true`, computes `delayMs = sanitizeStartupSyncDelaySeconds(this.settings.startupSyncDelaySeconds) * 1000`, and schedules a single `window.setTimeout` stored in `this.startupSyncTimerId`.
  - When the timer fires, set `this.startupSyncTimerId = null`, re-check `if (this.isUnloaded || !this.settings.syncOnStartup) return;`, and invoke `void this.triggerSync("auto")`.
  - If `syncOnStartup` is disabled via `saveSettings()` -> `configureLifecycleTriggers()` or if `onunload()` runs before the timer fires, clear `this.startupSyncTimerId` via `window.clearTimeout` and reset it to `null`.
- **Listener lifecycle (`configureLifecycleTriggers()` and `clearLifecycleTriggers()`):**
  - When `this.isUnloaded` is `true`, call `clearLifecycleTriggers()` and return.
  - When `!this.settings.syncOnStartup`, clear any pending `this.startupSyncTimerId`.
  - When `!this.settings.syncOnReconnect`, clear any pending `this.reconnectSyncTimerId` and reset `this.sawOfflineState = false`.
  - Before `this.isLayoutReady === true`, attach zero DOM listeners and create zero child components.
  - When `this.isLayoutReady === true`:
    - If `!this.settings.syncOnResume && !this.settings.syncOnReconnect`, tear down `this.lifecycleTriggersComponent` (if present), set `activeSyncOnResume = false` and `activeSyncOnReconnect = false`, and return without creating a child `Component`.
    - If `this.lifecycleTriggersComponent !== null && this.activeSyncOnResume === this.settings.syncOnResume && this.activeSyncOnReconnect === this.settings.syncOnReconnect`, return without churning existing listeners.
    - Otherwise remove any previous `lifecycleTriggersComponent`, create and load a dedicated child `Component` (`child.load(); this.addChild(child);`), register only the enabled DOM listeners via `child.registerDomEvent(...)` (guarded by `typeof activeDocument !== "undefined" && activeDocument !== null && typeof activeDocument.addEventListener === "function"` and `typeof window !== "undefined" && typeof window.addEventListener === "function"`), and store `this.lifecycleTriggersComponent = child`, `this.activeSyncOnResume = this.settings.syncOnResume`, and `this.activeSyncOnReconnect = this.settings.syncOnReconnect`:
      - When `this.settings.syncOnResume`: `activeDocument` `"visibilitychange"` (invoking `handleResumeEvent()` only when the target `activeDocument.visibilityState === "visible"`, complying with `obsidianmd/prefer-active-doc`) and `window` `"focus"` (invoking `handleResumeEvent()`).
      - When `this.settings.syncOnReconnect`: `window` `"offline"` and `window` `"online"`. When transitioning `activeSyncOnReconnect` from `false` to `true`, also probe initial offline state via `util.checkAutoSyncEligibilitySync({ pauseAutoSyncOnLowBattery: false, syncOnlyOnWifi: false })` and set `this.sawOfflineState = true` if `probe !== null && !probe.allowed` so vaults opened while offline still sync when connectivity returns.
  - `clearLifecycleTriggers()` (called from `onunload()`) cancels `startupSyncTimerId` and `reconnectSyncTimerId` via `window.clearTimeout`, removes `lifecycleTriggersComponent` via `this.removeChild(...)`, and resets all lifecycle trigger flags and timestamps.
- **App resume cooldown and deduplication (`handleResumeEvent()`):**
  - Return immediately if `this.isUnloaded || !this.isLayoutReady || !this.settings.syncOnResume || this.isSyncing || this.isCheckingAutoSyncEligibility`.
  - Compute `now = Date.now()`, `cooldownMs = sanitizeResumeSyncCooldownSeconds(this.settings.resumeSyncCooldownSeconds) * 1000`, and `lastActivityAt = Math.max(this.lastResumeTriggerAt, this.lastFullSyncFinishedAt)`.
  - If `lastActivityAt > 0 && now >= lastActivityAt && now - lastActivityAt < cooldownMs`, skip silently. (When `now < lastActivityAt` due to a backward system clock adjustment, do not lock out resume sync.)
  - Record `this.lastResumeTriggerAt = now` immediately before calling `void this.triggerSync("auto")` so simultaneous `"visibilitychange"` and `"focus"` events are deduplicated even while an async battery eligibility probe is pending or `triggerSync` is spied in tests.
  - In `triggerSync()`'s `finally` block (covering both `"manual"` and `"auto"` full sync runs, and excluding targeted single-file `triggerTargetedSync` runs), when `!this.isUnloaded`, update `this.lastFullSyncFinishedAt = Date.now()` so recent full syncs suppress redundant resume triggers for the cooldown window.
- **Reconnect sync (`handleOfflineEvent()` and `handleOnlineEvent()`):**
  - In addition to the `"offline"` DOM listener, whenever `this.settings.syncOnReconnect` is `true` and `triggerSync("auto")`, `triggerTargetedSync()`, or `awaitAutoSyncEligibility()` skips a sync because `eligibility.reason === "Device is offline"`, set `this.sawOfflineState = true`.
  - On `"offline"`: set `this.sawOfflineState = true` and clear any pending `this.reconnectSyncTimerId` via `window.clearTimeout`.
  - On `"online"`: if `this.isUnloaded || !this.isLayoutReady || !this.settings.syncOnReconnect || !this.sawOfflineState`, return. Otherwise reset `this.sawOfflineState = false`, clear any prior `this.reconnectSyncTimerId`, and schedule `this.reconnectSyncTimerId = window.setTimeout(..., RECONNECT_SYNC_DEBOUNCE_MS)`. When the timer fires, set `this.reconnectSyncTimerId = null`, re-check `if (this.isUnloaded || !this.isLayoutReady || !this.settings.syncOnReconnect) return;`, and invoke `void this.triggerSync("auto")`.
- **Eligibility and Quiet Semantics:** Every lifecycle trigger invokes `triggerSync("auto")` (preserving `SyncRunTrigger = "auto" | "manual"`), so existing offline, cellular/metered, low-battery, mass-deletion fail-closed, interactive-conflict fallback, and quiet-skip contracts apply automatically without interrupting the user.

### 2.3. Compatibility and Test Mock Constraints
- Zero external dependencies and zero Node.js imports (`AGENTS.md`); uses standard DOM events (`visibilitychange`, `focus`, `online`, `offline`) registered via `Component.registerDomEvent` and `window.setTimeout` / `window.clearTimeout` (`prefer-window-timers`).
- Full Desktop, Android, and iOS compatibility (`isDesktopOnly: false`), guarded safely when `activeDocument` or `window` event APIs are unavailable.
- All UI strings follow `ui/sentence-case` and Obsidian `>=1.13.2` declarative settings (`getSettingDefinitions()`).
- Widen `Component.registerDomEvent` in `tests/obsidian_mock.ts` from `el: HTMLElement` to `el: Document | HTMLElement | Window` (matching `obsidian.d.ts`), expose Obsidian's global `activeDocument` in `tests/obsidian_mock.ts`, and include the five new fields in explicit `VaultDavSettings` test fixtures in `tests/engine.test.ts`.

## 3. Verification Plan
- `tests/settings.test.ts`:
  - Update `DEFAULT_SETTINGS` key and value assertions for all five new properties.
  - Test `MIN_*` / `MAX_*` constants and all five sanitizers across valid values, fractional flooring, above-max clamping, below-min/negative/non-finite/non-number default fallback, and strict boolean checks.
  - Verify Group 1 declarative control definitions (names, descriptions, min/max/step/placeholder, and dynamic `disabled` predicates), `getControlValue()` / `setControlValue()` persistence round-trips, and `refreshDomState()` calls on `syncOnStartup` and `syncOnResume` toggles.
- `tests/main.test.ts`:
  - Verify `loadSettings()` and `persistSettingsData()` sanitize and round-trip all five new settings, and verify zero lifecycle child components are created when `syncOnResume` and `syncOnReconnect` are `false`.
  - Verify startup sync runs once after `onLayoutReady` and `startupSyncDelaySeconds` (including `0`s delay and sanitized in-memory overflow), does not re-arm on subsequent `saveSettings()`, ignores stale `onLayoutReady` after unload/reload, and cancels cleanly if `onunload()` or disabling `syncOnStartup` occurs before the timer fires.
  - Verify resume sync triggers on `visibilitychange` (`visible` only; ignores `hidden`) and `focus`, deduplicates simultaneous `visibilitychange` + `focus` (including during pending async battery probes), enforces `resumeSyncCooldownSeconds` after both resume triggers and completed manual/auto full syncs, recovers cleanly from backward clock steps, skips when `isSyncing` is `true` or before `onLayoutReady`, avoids listener churn on unrelated setting edits, and cleans up listeners on disable and `onunload()`.
  - Verify reconnect sync fires after `RECONNECT_SYNC_DEBOUNCE_MS` (`2000` ms) following `"offline"` -> `"online"`, initial offline boot -> `"online"`, or `"Device is offline"` eligibility skip -> `"online"`, cancels pending reconnect debounce if `"offline"` recurs, `syncOnReconnect` is disabled, or `onunload()` runs, skips when `sawOfflineState` is `false`, and respects cellular/low-battery quiet eligibility checks.
- `tests/engine.test.ts`:
  - Update explicit `VaultDavSettings` literals to include the five new default properties so strict `tsc --noEmit` passes cleanly.
- `tests/obsidian_linter.test.ts`:
  - Add the five new setting names and descriptions to `extractedLiterals` assertions and verify `ui/sentence-case`, `prefer-active-doc`, and `prefer-window-timers` static rules pass.

## 4. Implementation Steps
1. Extend `VaultDavSettings` in `src/types.ts` with `resumeSyncCooldownSeconds`, `startupSyncDelaySeconds`, `syncOnReconnect`, `syncOnResume`, and `syncOnStartup` (alphabetical order).
2. Add `MIN_*`/`MAX_*` bounds constants, `DEFAULT_SETTINGS` entries, all five sanitizers, Group 1 declarative controls, and `getControlValue`/`setControlValue` (with `refreshDomState()` on toggle) in `src/settings.ts`.
3. Implement `RECONNECT_SYNC_DEBOUNCE_MS`, `loadSettings()`/`persistSettingsData()`/`saveSettings()` wiring, `scheduleStartupSync()`, `configureLifecycleTriggers()`, `clearLifecycleTriggers()`, `handleResumeEvent()`, `handleOfflineEvent()`, `handleOnlineEvent()`, cooldown timestamp updates, offline skip tracking, and `onunload()` cleanup in `src/main.ts`.
4. Update `Component.registerDomEvent` typing in `tests/obsidian_mock.ts`, update `VaultDavSettings` fixtures in `tests/engine.test.ts`, and add comprehensive unit tests in `tests/settings.test.ts`, `tests/main.test.ts`, and `tests/obsidian_linter.test.ts`.
5. Update `README.md`, `AGENTS.md`, and `CHANGELOG.md` per `update-documentation` and `vaultdav-dev-workflow`, then verify via `scripts/verify.sh` and `scripts/verify.sh --eslint`.
