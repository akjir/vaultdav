# Proposal 004: Event-Based Real-Time Synchronization

- **Status:** Draft
- **Date:** 2026-10-15
- **Scope:** `src/types.ts`, `src/settings.ts`, `src/main.ts`, `src/sync/engine.ts`, `src/sync/watcher.ts`, `tests/obsidian_mock.ts`, `tests/settings.test.ts`, `tests/main.test.ts`, `tests/watcher.test.ts`, `tests/engine.test.ts`

## 1. Objective
Periodic full-vault `PROPFIND` traversal (`syncInterval`) introduces latency after local edits and generates high HTTP request volume on the Nextcloud server. This proposal adds an optional, opt-in event-based file watcher that is disabled by default (`enableRealtimeSync: false`). When explicitly enabled by the user, it subscribes to Obsidian `Vault` events (`create`, `modify`, `delete`, `rename`), coalesces rapid edits with a zero-dependency debouncer, and executes targeted single-path WebDAV operations (`PROPFIND` Depth `0`, `PUT`, `MKCOL`, `MOVE`, `DELETE`) while updating `SyncStateStore`. When disabled, VaultDAV registers no `Vault` event listeners, schedules no debounce timers, and preserves existing manual and periodic synchronization behavior unchanged.

## 2. Technical Design

### 2.1. Settings and Types (`src/types.ts`, `src/settings.ts`, `src/main.ts`)
Extend `VaultDavSettings` with two properties:
```typescript
export interface VaultDavSettings {
    // Existing properties...
    enableRealtimeSync: boolean;
    realtimeDebounceSeconds: number;
}
```
- **Opt-In Defaults (`DEFAULT_SETTINGS`):** `enableRealtimeSync: false` (disabled by default) and `realtimeDebounceSeconds: 5`.
- **Bounds & Sanitization (`src/settings.ts`, `src/main.ts`):**
  - Bounds constants: `MIN_REALTIME_DEBOUNCE_SECONDS: number = 1`, `MAX_REALTIME_DEBOUNCE_SECONDS: number = 300`.
  - `sanitizeEnableRealtimeSync(value: unknown): boolean`: returns `value === true` so missing fields (upgraded `data.json` from older versions) and non-boolean values strictly default to `false` (disabled).
  - `sanitizeRealtimeDebounceSeconds(value: unknown): number`: clamps finite numbers to `MIN_REALTIME_DEBOUNCE_SECONDS..MAX_REALTIME_DEBOUNCE_SECONDS` and falls back to `DEFAULT_SETTINGS.realtimeDebounceSeconds`.
  - `loadSettings()` and `persistSettingsData()` in `src/main.ts` load, sanitize, and persist both fields, guaranteeing real-time sync remains disabled for existing and new vaults unless explicitly enabled.
- **Declarative Settings Controls (`VaultDavSettingTab`):** Add two controls in `getSettingDefinitions()` (plus `getControlValue()` and `setControlValue()`) using strict Sentence case (Obsidian `>=1.13.2`):
  - `"Real-time sync"`: declarative `toggle` control (`key: "enableRealtimeSync"`, `defaultValue: DEFAULT_SETTINGS.enableRealtimeSync`) with description `"Automatically upload local file changes shortly after editing (disabled by default)."`. Updating this control persists settings, invokes `configureRealtimeSync()`, and calls `this.update()` so dependent controls refresh immediately.
  - `"Real-time debounce delay"`: declarative `number` control (`key: "realtimeDebounceSeconds"`, `defaultValue: DEFAULT_SETTINGS.realtimeDebounceSeconds`, `min: MIN_REALTIME_DEBOUNCE_SECONDS`, `max: MAX_REALTIME_DEBOUNCE_SECONDS`, `placeholder: "5"`, `step: 1`, `disabled: (): boolean => !this.pluginInstance.settings.enableRealtimeSync`) with description `"Seconds to wait after the last local edit before syncing the changed file (1 to 300)."`. Disabled whenever real-time sync is turned off.

### 2.2. Event Coalescing and Debouncer (`src/sync/watcher.ts`)
Define a dedicated `VaultWatcher` class with zero external dependencies:
```typescript
export type WatcherEventType = "create" | "delete" | "modify" | "rename";

export interface QueuedVaultEvent {
    isDirectory: boolean;
    oldPath?: string;
    path: string;
    timestamp: number;
    type: WatcherEventType;
}
```
- **Opt-In Inactive Guard:** `VaultWatcher` only queues events and schedules debounce timers while active (`enableRealtimeSync === true`). Calling `dispose()` immediately cancels any active debounce timer and clears `pendingEvents`.
- **Suppression Guard:** Ignore events when `plugin.isSyncing === true` or when the normalized path is in `ignoredLocalMutationPaths: Set<string>` (populated when `SyncEngine` writes or deletes local files during sync) to prevent infinite feedback loops.
- **Exclusion Check:** Immediately discard any event where `util.isExcludedPath(path)` is `true`.
- **Event Coalescing Rules:** Maintain `pendingEvents: Map<string, QueuedVaultEvent>` keyed by normalized vault path:
  - `create` followed by `modify` -> keep as `create` (or `modify`; both resolve to single-path upload).
  - `create` followed by `delete` within the same debounce window -> remove from `pendingEvents` (net no-op).
  - `modify` followed by `delete` -> replace with `delete`.
  - `rename(file, oldPath)` -> if `oldPath` was queued as `create`, re-key as `create` at `file.path`; otherwise record a `rename` entry from `oldPath` to `file.path`.
- **Timer Lifecycle:** Each incoming event resets a single `window.setTimeout` handle for `realtimeDebounceSeconds * 1000` milliseconds. Calling `dispose()` clears the active timer and empties `pendingEvents`.

### 2.3. Targeted Single-Path Execution (`src/sync/engine.ts`, `src/webdav/client.ts`)
Add `runTargetedSync(events: ReadonlyArray<QueuedVaultEvent>): Promise<SyncResult>` to `SyncEngine` and `moveItem(sourcePath: string, destinationPath: string, isDirectory: boolean): Promise<void>` to `WebDavClient`:
1. **Remote Safety Check (`PROPFIND` Depth `0`):** Before mutating a remote path, call `client.statRemote(path, event.isDirectory)` and retrieve `stateStore.getRecord(path)`.
2. **Create / Modify (`upload`):**
   - Verify the item still exists locally via `vault.adapter.stat(path)`.
   - If `event.isDirectory` is `true`, ensure remote directory creation via `client.createDirectory(path)` and upsert the directory `SyncStateRecord`.
   - For files, if `remoteItem !== null` and `state !== undefined && isRemoteModified(remoteItem, state)`, route the path to `executeConflict()` instead of overwriting the concurrent remote edit.
   - Ensure missing ancestor directories exist remotely (checking `stateStore.getRecord(ancestor)` first to avoid redundant `MKCOL` calls), upload the file via `executeUpload()`, and persist `SyncStateStore`.
3. **Delete (`delete_remote`):**
   - If `state === undefined`, take no remote action.
   - If `remoteItem !== null && isRemoteModified(remoteItem, state)` is `true`, download the modified remote file via `executeDownload()` instead of deleting it.
   - Otherwise, call `client.deleteItem(path, event.isDirectory)` and `stateStore.removeRecord(path)`.
4. **Rename (`MOVE`):**
   - If `stateStore.getRecord(oldPath)` exists and `statRemote(newPath)` returns `null`, issue WebDAV `MOVE` (`Overwrite: "F"`) from `oldPath` to `newPath`, remove `oldPath` from `SyncStateStore`, and upsert `newPath` with fresh `statRemote(newPath)` metadata. If `MOVE` is not possible, fall back to targeted upload of `newPath` and targeted delete of `oldPath`.

### 2.4. Plugin Lifecycle Integration (`src/main.ts`)
- **Disabled by Default on Startup:** On `onload()`, do not register any `Vault` event listeners when `this.settings.enableRealtimeSync` is `false`. Register a layout-ready callback via `this.app.workspace.onLayoutReady()` that records layout readiness and invokes `this.configureRealtimeSync()`. When `enableRealtimeSync` is `false`, `configureRealtimeSync()` returns immediately with zero `Vault` listeners, zero timers, and zero background activity.
- **Dynamic Enable/Disable Lifecycle (`configureRealtimeSync()`):** Manage `Vault` event subscriptions through a dedicated child `Component` (mirroring `configureAutoSync()` / `autoSyncComponent`) and invoke `configureRealtimeSync()` from both `onLayoutReady()` and `saveSettings()`:
  - **Enabling (`false` -> `true`):** Once layout is ready, attach a child `Component` via `this.addChild()`, register `create`, `modify`, `delete`, and `rename` handlers via `child.registerEvent(this.app.vault.on(...))`, and instantiate/start `VaultWatcher`. Deferring attachment until `onLayoutReady()` ensures Obsidian's startup file discovery never queues full-vault `create` events.
  - **Disabling (`true` -> `false`):** Immediately detach the child `Component` via `this.removeChild()` (unregistering all `Vault` listeners) and call `watcher.dispose()` to cancel any pending debounce timer and discard queued events so no targeted sync executes after opt-out.
  - **Debounce Delay Update:** When `realtimeDebounceSeconds` changes while enabled, update the active watcher's debounce delay without re-registering listeners.
- **Callback & Re-Entry Guards:** Before executing a debounced batch, re-verify `!this.isUnloaded && this.settings.enableRealtimeSync === true`. If a debounced batch fires while `this.isSyncing === true`, re-arm the debounce timer so the batch runs after the active sync completes (and abort if disabled before it fires).
- **Independence from Existing Sync Modes:** Real-time sync is optional and independent of manual sync and periodic `syncInterval` auto-sync; both automatic modes remain disabled by default (`syncInterval: 0`, `enableRealtimeSync: false`).
- **Unload Cleanup:** `onunload()` detaches the watcher child `Component` and disposes `VaultWatcher` so no listeners or timers survive plugin unload.

## 3. Verification Plan
- `tests/watcher.test.ts`:
  - Coalesces rapid `create` + `modify` events into a single upload operation after the debounce delay.
  - Cancels `create` + `delete` pairs occurring within the same debounce window without network calls.
  - Translates `rename` events and coalesces chained renames (`A -> B -> C` becomes `A -> C`).
  - Ignores excluded paths (`.obsidian/workspace.json`, `.git/`, `sync-state.json`) and events emitted while `isSyncing === true`.
  - Clears pending timers cleanly on `onunload()`.
- `tests/engine.test.ts`:
  - `runTargetedSync` uploads a modified file after verifying `statRemote` (`Depth: "0"`) matches `SyncStateRecord.etag`.
  - `runTargetedSync` triggers `executeConflict` instead of overwriting when `statRemote` reveals a changed remote ETag.
  - `runTargetedSync` skips `deleteItem` and downloads the remote file if the remote file was modified since `lastSyncTime`.
- `tests/settings.test.ts`:
  - Verifies `DEFAULT_SETTINGS.enableRealtimeSync === false` (disabled by default) and `DEFAULT_SETTINGS.realtimeDebounceSeconds === 5`.
  - Verifies `sanitizeEnableRealtimeSync` returns `false` for `undefined`, `null`, `"true"`, `1`, and `false`, and returns `true` only for boolean `true`.
  - Validates the declarative `enableRealtimeSync` toggle (`defaultValue: false`), `realtimeDebounceSeconds` clamping (`1..300`), and that `"Real-time debounce delay"` is disabled while `enableRealtimeSync` is `false`.
- `tests/main.test.ts`:
  - Startup with default settings or legacy `data.json` (missing `enableRealtimeSync`) keeps `enableRealtimeSync === false`, registers zero `Vault` listeners in `onLayoutReady()`, and ignores local file edits with zero timers and zero WebDAV requests.
  - Enabling `enableRealtimeSync` at runtime via settings attaches `Vault` listeners and runs targeted sync after the debounce window; disabling it at runtime detaches all listeners, cancels pending timers, discards queued events, and prevents subsequent targeted syncs.
  - `onunload()` detaches active watcher listeners and clears pending timers cleanly.

## 4. Implementation Steps
1. Extend `VaultDavSettings` in `src/types.ts`, add `DEFAULT_SETTINGS` (`enableRealtimeSync: false`, `realtimeDebounceSeconds: 5`), sanitizers, and declarative `VaultDavSettingTab` controls in `src/settings.ts`, and wire settings loading/persistence in `src/main.ts`.
2. Add `moveItem` to `src/webdav/client.ts` and unit tests in `tests/client.test.ts`.
3. Implement `VaultWatcher` in `src/sync/watcher.ts` with opt-in active guard, event coalescing, and debounce timer management.
4. Implement `runTargetedSync` in `src/sync/engine.ts` with single-path `statRemote` conflict detection.
5. Wire `configureRealtimeSync()` (child `Component` lifecycle, `onLayoutReady` gating, zero listeners while disabled, live enable/disable cleanup, and `onunload()` disposal) into `src/main.ts`.
6. Add comprehensive unit tests in `tests/watcher.test.ts`, `tests/engine.test.ts`, `tests/main.test.ts`, and `tests/settings.test.ts` covering disabled-by-default behavior, legacy settings loading, live enable/disable transitions, and targeted sync edge cases.
