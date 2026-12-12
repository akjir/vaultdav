# Proposal 009: Mobile Network and Power State Detection

- **Status:** Implemented
- **Date:** 2026-10-15
- **Scope:** `src/types.ts`, `src/settings.ts`, `src/utilities.ts`, `src/main.ts`, `tests/utilities.test.ts`, `tests/settings.test.ts`, `tests/main.test.ts`, `tests/obsidian_linter.test.ts`, `tests/engine.test.ts`, `tests/setup.test.ts`

## 1. Objective
VaultDAV supports Desktop, Android, and iOS (`isDesktopOnly: false`), where automatic background and real-time synchronization over cellular connections or during low-battery states can exhaust mobile data plans and battery life. This proposal adds zero-dependency network and power state detection using standard Web/Capacitor APIs (`navigator.onLine`, `navigator.connection`, and `navigator.getBattery`) to suspend automatic background and real-time sync while offline, on cellular or metered networks, or at low battery, while keeping manual sync available at all times.

## 2. Technical Design

### 2.1. Settings and Types (`src/types.ts`, `src/settings.ts`, `src/main.ts`)
- Extend `VaultDavSettings` in `src/types.ts` (maintaining alphabetical property order):
  ```typescript
  export interface VaultDavSettings {
      // Existing properties...
      pauseAutoSyncOnLowBattery: boolean;
      // Existing properties...
      syncOnlyOnWifi: boolean;
      // Existing properties...
  }
  ```
- Define strict navigator and eligibility types in `src/types.ts` without `any` (maintaining alphabetical declaration and property order, with zero unused fields):
  ```typescript
  export interface AutoSyncEligibility {
      allowed: boolean;
      reason: string;
  }

  export type AutoSyncEligibilitySettings = Pick<
      VaultDavSettings,
      "pauseAutoSyncOnLowBattery" | "syncOnlyOnWifi"
  >;

  export interface BatteryManagerLike {
      readonly charging: boolean;
      readonly level: number;
  }

  export interface NavigatorEnvironmentLike {
      readonly connection?: NetworkInformationLike;
      getBattery?: () => Promise<BatteryManagerLike>;
      readonly onLine?: boolean;
  }

  export interface NetworkInformationLike {
      readonly saveData?: boolean;
      readonly type?: string;
  }
  ```
- Update `DEFAULT_SETTINGS` in `src/settings.ts` (alphabetical order):
  - `pauseAutoSyncOnLowBattery: false`
  - `syncOnlyOnWifi: false`
- Add strict boolean sanitizers in `src/settings.ts` (alphabetical order, matching `sanitizeEnableRealtimeSync`):
  - `sanitizePauseAutoSyncOnLowBattery(value: unknown): boolean` returning `value === true`.
  - `sanitizeSyncOnlyOnWifi(value: unknown): boolean` returning `value === true`.
- Update `VaultDavSettingTab` in `src/settings.ts` using Obsidian 1.13.2 declarative settings (`getSettingDefinitions()`, `getControlValue()`, and `setControlValue()` — no deprecated `display()` or imperative `addToggle()`):
  - Append a fifth `type: "group"` entry after `"Advanced sync"` with `heading: "Mobile and network"` (preserving existing group indices `0..3` and complying with `settings-tab/*` and `ui/sentence-case`):
    - `syncOnlyOnWifi`: declarative `type: "toggle"` control (`defaultValue: DEFAULT_SETTINGS.syncOnlyOnWifi`, `key: "syncOnlyOnWifi"`), `name: "Pause auto-sync on cellular or metered networks"`, `desc: "Skip automatic background and real-time sync when connected to a cellular, metered, or data-saver network."`.
    - `pauseAutoSyncOnLowBattery`: declarative `type: "toggle"` control (`defaultValue: DEFAULT_SETTINGS.pauseAutoSyncOnLowBattery`, `key: "pauseAutoSyncOnLowBattery"`), `name: "Pause auto-sync on low battery"`, `desc: "Skip automatic background and real-time sync when the device is discharging at or below 15% battery or data saver is active."`.
  - Wire `"pauseAutoSyncOnLowBattery"` and `"syncOnlyOnWifi"` into `getControlValue()` and `setControlValue()` (sanitizing via their boolean sanitizers and persisting through `this.pluginInstance.saveSettings()`).
- Update `src/main.ts` settings persistence:
  - Sanitize and assign `pauseAutoSyncOnLowBattery` and `syncOnlyOnWifi` in `loadSettings()`.
  - Include sanitized `pauseAutoSyncOnLowBattery` and `syncOnlyOnWifi` in the explicit `snapshot` written by `persistSettingsData()`.

### 2.2. Strict TypeScript Navigator Probes (`src/utilities.ts`)
- Define module-top-level `UPPER_SNAKE_CASE` constants and hoisted collections in `src/utilities.ts` (zero hot-path allocations):
  - `export const LOW_BATTERY_THRESHOLD: number = 0.15;`
  - `export const MAX_BATTERY_PROBE_TIMEOUT_MS: number = 2000;`
  - `const METERED_CONNECTION_TYPES: ReadonlySet<string> = new Set<string>(["bluetooth", "cellular", "none", "wimax"]);`
- Resolve the default environment safely without `any`, without crashing when `navigator` is undefined, and without referencing `navigator.platform` or `navigator.userAgent` (`eslint-plugin-obsidianmd` `platform` rule):
  - `resolveNavigatorEnvironment(nav?: NavigatorEnvironmentLike): NavigatorEnvironmentLike | undefined`: returns `nav` when provided, otherwise returns global `navigator` (typed as `NavigatorEnvironmentLike`) when `typeof navigator !== "undefined"`, else `undefined`.
  - Guard reads of `onLine`, `connection`, and `getBattery` against host getter exceptions (`try / catch` returning `undefined` on error) so restricted WebViews fail open safely.
- Implement a two-stage eligibility API in `src/utilities.ts` and export `LOW_BATTERY_THRESHOLD`, `MAX_BATTERY_PROBE_TIMEOUT_MS`, `checkAutoSyncEligibility`, and `checkAutoSyncEligibilitySync` both as named exports and on the `util` facade object (alphabetical order):
  1. **`checkAutoSyncEligibilitySync(settings: AutoSyncEligibilitySettings, nav?: NavigatorEnvironmentLike): AutoSyncEligibility | null`:**
     - **Step 1 — Offline Check (always enforced for automatic sync):** If `resolvedNav` reports `onLine === false`, return `{ allowed: false, reason: "Device is offline" }`.
     - **Step 2 — Cellular and Metered Network Check (when `settings.syncOnlyOnWifi === true`):**
       - Read `connection` safely. Normalize `connectionType = typeof connection?.type === "string" ? connection.type.trim().toLowerCase() : ""`.
       - If `METERED_CONNECTION_TYPES.has(connectionType)`, return ``{ allowed: false, reason: `Network connection is ${connectionType}` }``.
       - If `connection?.saveData === true`, return `{ allowed: false, reason: "Data saver mode is active" }`.
       - **iOS / WebKit Fallback:** When `connection` is `undefined` or `type` is absent/non-metered (for example `"wifi"`, `"ethernet"`, `"unknown"`, or `"other"`), fail open so unsupported WebViews are never permanently blocked.
     - **Step 3 — Data Saver Check for Low-Battery Mode (when `settings.pauseAutoSyncOnLowBattery === true`):**
       - If `connection?.saveData === true`, return `{ allowed: false, reason: "Data saver mode is active" }`.
     - **Step 4 — Fast-Path Resolution:**
       - If `settings.pauseAutoSyncOnLowBattery === true` and `typeof getBattery === "function"`, return `null` to signal that the async battery probe is required.
       - Otherwise return `{ allowed: true, reason: "" }`.
  2. **`checkAutoSyncEligibility(settings: AutoSyncEligibilitySettings, nav?: NavigatorEnvironmentLike): Promise<AutoSyncEligibility>`:**
     - Call `checkAutoSyncEligibilitySync(settings, nav)`. If non-null, return that result immediately.
     - Invoke `Promise.resolve(getBattery.call(resolvedNav))` (preserving `this` binding to prevent `Illegal invocation` and handling non-Promise return values safely) inside a single-settlement `try / catch` wrapper bounded by `MAX_BATTERY_PROBE_TIMEOUT_MS` using `window.setTimeout` / `window.clearTimeout` (`prefer-window-timers`), attaching both fulfillment and rejection handlers so late rejections after timeout never become unhandled rejections and the timer is always cleared on settlement.
     - Validate the resolved `battery` payload defensively: if `battery !== null && typeof battery === "object" && battery.charging === false && typeof battery.level === "number" && Number.isFinite(battery.level) && battery.level >= 0 && battery.level <= LOW_BATTERY_THRESHOLD`, return `{ allowed: false, reason: "Battery level is low" }`.
     - On any other state (charging, `level > 0.15`, negative/`NaN`/`Infinity` level, null/non-object payload, synchronous throw, promise rejection, or probe timeout), fail open and return `{ allowed: true, reason: "" }`.

### 2.3. Auto-Sync, Real-Time Sync, and Manual Sync Routing (`src/main.ts`)
- Preserve the existing `VaultDavPlugin.triggerSync(trigger: SyncRunTrigger = "manual"): Promise<SyncResult | null>` signature (`src/types.ts` `SyncRunTrigger = "auto" | "manual"`) and all existing callers (`configureAutoSync()`, `configureRealtimeSync()` overflow, ribbon icon, `"sync-now"` command, and `SyncLogView` toolbar).
- Add a private `isCheckingAutoSyncEligibility: boolean = false` field on `VaultDavPlugin` (reset in `onload()` and `finally` blocks) to prevent overlapping async battery probes without blocking manual sync.
- **Manual sync (`trigger === "manual"`):**
  - Always bypasses `checkAutoSyncEligibilitySync` and `checkAutoSyncEligibility` completely (including when `navigator.onLine === false`, to avoid false-offline blocks on self-hosted LAN/VPN Nextcloud servers) and lets `requestUrl` execute and report transport errors explicitly.
- **Automatic background sync (`trigger === "auto"` in `triggerSync`) and real-time targeted sync (`triggerTargetedSync(events)`):**
  - Run eligibility checks after initial synchronous guards (`this.isUnloaded`, `this.isSyncing`, and for `triggerTargetedSync` also `!this.settings.enableRealtimeSync || events.length === 0`) and before credential/configuration lookups or `SyncEngine` construction:
    1. Call `util.checkAutoSyncEligibilitySync(this.settings)` synchronously.
       - If `{ allowed: false }`: log ``log.debug(`Skipping auto-sync: ${eligibility.reason}`)`` (or ``log.debug(`Skipping real-time sync: ${eligibility.reason}`)`` in `triggerTargetedSync`) and return `null` synchronously.
       - If `{ allowed: true }`: continue synchronously without yielding a microtask, preserving synchronous `this.isSyncing = true` and `AbortController` registration for `triggerTargetedSync` and `triggerSync("auto")`.
    2. If `checkAutoSyncEligibilitySync` returns `null` (async battery probe required):
       - If `this.isCheckingAutoSyncEligibility` is already `true`, return `null` immediately to avoid concurrent probes.
       - Set `this.isCheckingAutoSyncEligibility = true`, await `util.checkAutoSyncEligibility(this.settings)` inside `try / finally { this.isCheckingAutoSyncEligibility = false; }`.
       - After `await`, re-check `this.isUnloaded || this.isSyncing` (and `!this.settings.enableRealtimeSync` in `triggerTargetedSync`); if any guard tripped during the probe (for example unload or a manual sync started), return `null`.
       - If `!eligibility.allowed`, log via `log.debug(...)` and return `null`.
  - **Quiet Skip Contract:** Skipped automatic and real-time syncs MUST NOT emit an Obsidian `Notice`, MUST NOT call `reportProgress()` or mutate `statusBarItem` (preserving the error-only idle status bar contract and any active `vaultdav-status-error` indicator), and MUST NOT write a `SyncRunRecord` to `SyncHistoryStore`.

### 2.4. Compatibility and Platform Constraints
- Zero external dependencies and zero Node.js imports (`AGENTS.md`).
- Full Desktop, Android, and iOS compatibility (`isDesktopOnly: false`): iOS/WebKit fail-open behavior when `navigator.connection` or `navigator.getBattery` is absent, `window.setTimeout` / `window.clearTimeout` timers only, and zero `navigator.platform` / `navigator.userAgent` usage.
- Strict Obsidian 1.13.2 declarative settings (`getSettingDefinitions`) and strict `ui/sentence-case` compliance across all headings, names, and descriptions with zero custom `eslint-plugin-obsidianmd` brand overrides.

## 3. Verification Plan
- `tests/utilities.test.ts`:
  - `checkAutoSyncEligibility` and `checkAutoSyncEligibilitySync` return `{ allowed: false, reason: "Device is offline" }` when `onLine === false`, even when both toggles are `false`.
  - Return `{ allowed: true, reason: "" }` when both toggles are `false` and `onLine !== false`, even on cellular, `saveData: true`, or low battery.
  - When `syncOnlyOnWifi === true`, block all four metered types (`"bluetooth"`, `"cellular"`, `"none"`, `"wimax"`), normalize case/whitespace (`" CELLULAR "`), block `saveData === true`, and allow `"wifi"`, `"ethernet"`, `"unknown"`, `undefined`, and missing `navigator.connection` (iOS/WebKit fallback).
  - When `pauseAutoSyncOnLowBattery === true`, block `saveData === true` synchronously, block discharging battery at `level: 0.15` (`LOW_BATTERY_THRESHOLD`) and `level: 0`, allow `level: 0.16`, allow `charging: true` at `level: 0.05`, and fail open (`{ allowed: true, reason: "" }`) for negative/`NaN`/`Infinity` levels, `null`/invalid battery payloads, synchronous throws, rejected promises, getter errors, and probes exceeding `MAX_BATTERY_PROBE_TIMEOUT_MS` (verifying timer cleanup).
  - Verify `checkAutoSyncEligibilitySync` returns `null` only when `pauseAutoSyncOnLowBattery === true` and `typeof nav.getBattery === "function"`, and verify `nav === undefined` default resolution succeeds safely.
- `tests/settings.test.ts`:
  - Update `DEFAULT_SETTINGS` key and value assertions (`pauseAutoSyncOnLowBattery: false`, `syncOnlyOnWifi: false`).
  - Test `sanitizePauseAutoSyncOnLowBattery` and `sanitizeSyncOnlyOnWifi` across boolean and invalid non-boolean values.
  - Verify the 5th declarative group (`heading: "Mobile and network"`) contains both `type: "toggle"` items with exact Sentence case names/descriptions, and verify `getControlValue()` / `setControlValue()` persistence round-trips.
- `tests/main.test.ts`:
  - Verify `loadSettings()` and `persistSettingsData()` round-trip and sanitize `pauseAutoSyncOnLowBattery` and `syncOnlyOnWifi`.
  - Verify scheduled interval (`triggerSync("auto")`) and real-time sync (`triggerTargetedSync(events)` and overflow fallback) skip WebDAV requests with zero `Notice` calls, zero `SyncHistoryStore` writes, and zero mutation of an existing `vaultdav-status-error` status bar indicator when offline, on cellular (`syncOnlyOnWifi: true`), or on low battery (`pauseAutoSyncOnLowBattery: true`).
  - Verify manual invocations (`"sync-now"` command, ribbon icon, and direct `triggerSync("manual")`) bypass eligibility checks and execute sync even when `onLine === false`, on cellular, or on low battery.
  - Verify synchronous `isSyncing = true` start is preserved when no async battery probe is needed, and verify post-`await` race guards during a pending `getBattery()` probe (`onunload()`, concurrent manual sync, overlapping auto triggers, and disabling `enableRealtimeSync`).
- `tests/obsidian_linter.test.ts`:
  - Verify all new setting headings, names, and descriptions pass `ui/sentence-case`, `settings-tab/*`, `prefer-window-timers`, and `platform` static guards, and add the new literals to `extractedLiterals` assertions.

## 4. Implementation Steps
1. Add `AutoSyncEligibility`, `AutoSyncEligibilitySettings`, `BatteryManagerLike`, `NavigatorEnvironmentLike`, `NetworkInformationLike`, and the two boolean properties on `VaultDavSettings` in `src/types.ts` (alphabetical order).
2. Add `LOW_BATTERY_THRESHOLD`, `MAX_BATTERY_PROBE_TIMEOUT_MS`, hoisted `METERED_CONNECTION_TYPES`, `checkAutoSyncEligibilitySync`, and `checkAutoSyncEligibility` in `src/utilities.ts`, and expose them on the `util` facade object.
3. Update `DEFAULT_SETTINGS`, add `sanitizePauseAutoSyncOnLowBattery` and `sanitizeSyncOnlyOnWifi`, and add the declarative `"Mobile and network"` group plus `getControlValue`/`setControlValue` handlers in `src/settings.ts`.
4. Update `loadSettings()`, `persistSettingsData()`, `onload()`, `triggerSync("auto")`, and `triggerTargetedSync()` in `src/main.ts` with synchronous fast-path gating, async battery-probe race guards, and the quiet skip contract.
5. Add and update unit tests in `tests/utilities.test.ts`, `tests/settings.test.ts`, `tests/main.test.ts`, and `tests/obsidian_linter.test.ts`.
6. Update `README.md`, `AGENTS.md`, and `CHANGELOG.md` per `update-documentation` and `vaultdav-dev-workflow`, then verify via `scripts/verify.sh` (and `scripts/verify.sh --eslint`).
