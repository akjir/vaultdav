# Proposal 004: Event-Based Real-Time Synchronization

- **Status:** Implemented
- **Date:** 2026-10-15
- **Scope:** `src/types.ts`, `src/settings.ts`, `src/webdav/client.ts`, `src/sync/watcher.ts`, `src/sync/engine.ts`, `src/main.ts`, `tests/obsidian_mock.ts`, `tests/obsidian_linter.test.ts`, `tests/client.test.ts`, `tests/settings.test.ts`, `tests/watcher.test.ts`, `tests/engine.test.ts`, `tests/main.test.ts`, `AGENTS.md`, `README.md`

## 1. Objective
Periodic full-vault `PROPFIND` traversal (`syncInterval`) introduces latency after local edits and generates high HTTP request volume on the Nextcloud server. This proposal adds an optional, opt-in event-based file watcher that is disabled by default (`enableRealtimeSync: false`). When explicitly enabled by the user, it subscribes to Obsidian `Vault` events (`create`, `modify`, `delete`, `rename`), coalesces rapid edits with a zero-dependency debouncer, and executes targeted single-path WebDAV operations (`PROPFIND` Depth `0`, `PUT`, `MKCOL`, `MOVE`, `DELETE`) while keeping `SyncStateStore` and `SyncHistoryStore` consistent. When disabled, VaultDAV registers no `Vault` event listeners, schedules no debounce timers, and preserves existing manual and periodic synchronization behavior unchanged.

## 2. Technical Design

### 2.1. Settings and Types (`src/types.ts`, `src/settings.ts`, `src/main.ts`)
Extend `VaultDavSettings` in `src/types.ts` with two properties (maintaining alphabetical property order):
```typescript
export interface VaultDavSettings {
    appPasswordSecret: string;
    chunkSizeMB: number;
    chunkingThresholdMB: number;
    conflictStrategy: ConflictStrategy;
    enableRealtimeSync: boolean;
    realtimeDebounceSeconds: number;
    remoteBaseDir: string;
    syncInterval: number;
    syncLogRetentionDays: number;
    url: string;
    username: string;
}
```
Also export watcher event types from `src/types.ts` so `src/sync/watcher.ts`, `src/sync/engine.ts`, and `src/main.ts` share a single acyclic type contract:
```typescript
export type WatcherEventType = "create" | "delete" | "modify" | "rename";

export interface QueuedVaultEvent {
    hasLocalModification?: boolean;
    isDirectory: boolean;
    oldPath?: string;
    path: string;
    timestamp: number;
    type: WatcherEventType;
}
```
- **Opt-In Defaults (`DEFAULT_SETTINGS`):** `enableRealtimeSync: false` (disabled by default) and `realtimeDebounceSeconds: 5`.
- **Bounds & Sanitization (`src/settings.ts`, `src/main.ts`):**
  - Export constants: `MAX_REALTIME_DEBOUNCE_SECONDS: number = 300`, `MIN_REALTIME_DEBOUNCE_SECONDS: number = 1`.
  - `sanitizeEnableRealtimeSync(value: unknown): boolean`: returns `value === true` so missing fields (legacy `data.json` from older versions) and non-boolean values strictly default to `false`.
  - `sanitizeRealtimeDebounceSeconds(value: unknown): number`: matches existing numeric sanitizers in `src/settings.ts` (`sanitizeChunkSizeMB`, `sanitizeSyncLogRetentionDays`); when `typeof value === "number" && Number.isFinite(value) && value >= MIN_REALTIME_DEBOUNCE_SECONDS`, returns `Math.min(MAX_REALTIME_DEBOUNCE_SECONDS, Math.floor(value))`, otherwise returns `DEFAULT_SETTINGS.realtimeDebounceSeconds`.
  - `loadSettings()` and `persistSettingsData()` in `src/main.ts` load, sanitize, and persist both fields, guaranteeing real-time sync stays disabled for existing and new vaults unless explicitly enabled.
- **Declarative Settings Controls (`VaultDavSettingTab`):** Add two controls to Group 1 of `getSettingDefinitions()` directly after `"Sync interval"` and before `"Conflict strategy"` (plus corresponding branches in `getControlValue()` and `setControlValue()`), complying with Obsidian `>=1.13.2` and `ui/sentence-case`:
  - `"Real-time sync"`: declarative `toggle` control (`key: "enableRealtimeSync"`, `defaultValue: DEFAULT_SETTINGS.enableRealtimeSync`) with description `"Automatically sync local file changes shortly after editing (disabled by default)."`.
  - `"Real-time debounce delay"`: declarative `number` control (`key: "realtimeDebounceSeconds"`, `defaultValue: DEFAULT_SETTINGS.realtimeDebounceSeconds`, `disabled: (): boolean => !this.pluginInstance.settings.enableRealtimeSync`, `max: MAX_REALTIME_DEBOUNCE_SECONDS`, `min: MIN_REALTIME_DEBOUNCE_SECONDS`, `placeholder: "5"`, `step: 1`) with description `"Seconds to wait after the last local edit before syncing changes (1 to 300)."`.
  - In `setControlValue()`:
    - `"enableRealtimeSync"`: assigns `sanitizeEnableRealtimeSync(value)`, calls `this.refreshDomState()` (guarded with `typeof this.refreshDomState === "function"`) so the dependent `disabled` predicate on `"Real-time debounce delay"` updates in place without rebuilding the tab, and awaits `this.pluginInstance.saveSettings()` (which invokes `configureRealtimeSync()`).
    - `"realtimeDebounceSeconds"`: assigns `sanitizeRealtimeDebounceSeconds(parseNumericInput(value))` and awaits `this.pluginInstance.saveSettings()` (which updates the active watcher delay when enabled).

### 2.2. Event Coalescing and Debouncer (`src/sync/watcher.ts`)
Define a zero-dependency `VaultWatcher` class with injected callbacks (zero runtime import of `src/main.ts` to preserve an acyclic module graph):
```typescript
export const LOCAL_MUTATION_SUPPRESSION_MS: number = 2000;
export const MAX_IGNORED_MUTATION_PATHS: number = 2000;
export const MAX_PENDING_WATCHER_EVENTS: number = 100;

export interface VaultWatcherOptions {
    configDir: string;
    debounceSeconds: number;
    isSyncing: () => boolean;
    onFlush: (events: QueuedVaultEvent[]) => void | Promise<void>;
    onOverflow?: () => void | Promise<void>;
}
```
- **Opt-In Active Guard & Public API:** Track `private active: boolean = true` (set to `false` on `dispose()`). Clamp `debounceSeconds` in both the constructor and `setDebounceSeconds(seconds: number): void` using local numeric bounds (`MIN_REALTIME_DEBOUNCE_SECONDS = 1`, `MAX_REALTIME_DEBOUNCE_SECONDS = 300`, `DEFAULT_REALTIME_DEBOUNCE_SECONDS = 5`, `Number.isFinite` + `Math.floor`), keeping `src/sync/watcher.ts` independent of `src/settings.ts` UI code (matching `src/sync/engine.ts` and `src/sync/history.ts`). Expose:
  - `enqueueEvent(type: WatcherEventType, path: string, isDirectory: boolean, oldPath?: string, now: number = Date.now()): void`: ingests a `Vault` event while `active === true`, clamping `now` via `Number.isFinite(now) && now > 0 ? now : Date.now()`.
  - `suppressLocalMutation(path: string, now: number = Date.now()): void`: records a bounded post-sync suppression expiry.
  - `setDebounceSeconds(seconds: number): void`: updates the debounce delay and re-arms any currently active timer with the new delay.
  - `getPendingCount(): number` and `isActive(): boolean`: read-only state accessors for diagnostics and tests.
  - `dispose(): void`: sets `active = false`, clears any active timer via `window.clearTimeout`, empties `pendingEvents`, resets `overflowed = false`, and clears `ignoredLocalMutationExpiryByLower`.
- **Path Normalization & `Vault#configDir` Exclusion Check:**
  - Normalize `this.configDir = configDir !== "" ? util.normalizeVaultPath(configDir) : ""` in the constructor.
  - Normalize incoming `rawPath` (and `rawOldPath` for `rename`) with `util.normalizeVaultPath(...)`.
  - Check exclusions with `util.isExcludedPath(normalizedPath, this.configDir)` so custom non-dot `Vault#configDir` paths, dot-files/dot-folders, `node_modules/`, `Thumbs.db`, and `desktop.ini` are excluded.
  - Handle `rename` crossing the exclusion boundary before coalescing:
    - Excluded/invalid `oldPath` -> valid included `newPath`: enqueue as `create` at `newPath`.
    - Valid included `oldPath` -> excluded/invalid `newPath`: enqueue as `delete` at `oldPath`.
    - Both excluded/invalid, or exact identical normalized paths (`oldPath === newPath`): discard.
- **Feedback-Loop Suppression Guard:**
  - Ignore incoming vault events whenever `this.isSyncing()` returns `true`.
  - Maintain `ignoredLocalMutationExpiryByLower: Map<string, number>` storing expiry timestamps (`now + LOCAL_MUTATION_SUPPRESSION_MS`) keyed by lowercase normalized vault path.
  - In `suppressLocalMutation(path, now)`: normalizes `path`, skips empty/excluded paths, resolves `safeNow = Number.isFinite(now) && now > 0 ? now : Date.now()`, prunes expired entries, enforces `MAX_IGNORED_MUTATION_PATHS` by evicting the oldest entry when full, and records `safeNow + LOCAL_MUTATION_SUPPRESSION_MS`.
  - On incoming `create`, `modify`, or `delete`, ignore the event if `ignoredLocalMutationExpiryByLower.get(lowerPath) >= now` (do not delete the entry early because a single local write can emit both `create` and `modify`). On incoming `rename`, ignore only if both `oldPath` and `newPath` are suppressed.
- **Deterministic Event Coalescing Rules:** Maintain `pendingEvents: Map<string, QueuedVaultEvent>` keyed by lowercase normalized path (`path.toLowerCase()`), preserving canonical normalized casing on `event.path` and `event.oldPath`:
  - **`create(P)` incoming:**
    - No prior entry -> insert `create(P)`.
    - Prior `delete(P)` -> replace with `modify(P)` (atomic save or delete-then-recreate; preserves conflict check against remote state).
    - Prior `create(P)` or `modify(P)` -> keep existing type, update `path: P`, `isDirectory`, `timestamp`.
    - Prior `rename(X -> P)` -> keep `rename(X -> P)`, set `hasLocalModification: true`, update `path: P`, `isDirectory`, `timestamp`.
  - **`modify(P)` incoming:**
    - Ignore when `isDirectory === true`.
    - No prior entry -> insert `modify(P)`.
    - Prior `create(P)` or `modify(P)` -> keep existing type, update `path: P`, `timestamp`.
    - Prior `delete(P)` -> replace with `modify(P)`, update `path: P`, `timestamp`.
    - Prior `rename(X -> P)` -> keep `rename(X -> P)`, set `hasLocalModification: true`, update `path: P`, `timestamp`.
  - **`delete(P)` incoming:**
    - No prior entry -> insert `delete(P)`.
    - Prior `create(P)` -> remove `P` from `pendingEvents` (net no-op).
    - Prior `modify(P)` or `delete(P)` -> set `delete(P)`.
    - Prior `rename(X -> P)` -> remove `P` and apply `delete(X)` (if prior entry at `X` is `create`, remove `X`; otherwise set `delete(X)`).
  - **`rename(oldPath -> newPath)` incoming:**
    - Case-only rename (`oldKey === newKey` and `oldPath !== newPath`):
      - Prior `create` -> update `path: newPath` (remain `create`).
      - Prior `modify` -> replace with `rename(oldPath -> newPath, hasLocalModification: true)`.
      - Prior `rename(orig -> oldPath, hasLocalModification: m)`: if `orig === newPath`, convert to `modify(newPath)` when `m === true` else remove (round-trip no-op); otherwise keep `rename(orig -> newPath, hasLocalModification: m)`.
      - No prior entry -> insert `rename(oldPath -> newPath)`.
    - Distinct keys (`oldKey !== newKey`):
      - Consume any prior entry at `oldKey`:
        - Prior `create` -> apply `create(newPath)` (coalescing with any existing `newKey` entry, e.g. `delete(newPath)` -> `modify(newPath)`).
        - Prior `modify` -> resolve incoming as `rename(oldPath -> newPath, hasLocalModification: true)`.
        - Prior `rename(orig -> oldPath, hasLocalModification: m)`: if `orig === newPath`, remove if `!m` else set `modify(newPath)` at `newKey`; otherwise resolve incoming as `rename(orig -> newPath, hasLocalModification: m)` (chained rename `A -> B -> C` collapses to `A -> C`).
        - No prior entry -> resolve incoming as `rename(oldPath -> newPath)`.
      - Store the resolved `rename` entry at `newKey`. If `newKey` previously held a `rename(Z -> newPath)` with `Z.toLowerCase() !== newKey`, first apply `delete(Z)` so `Z` is not orphaned remotely; any prior `delete(newPath)` at `newKey` is replaced (`runTargetedSync` checks `statRemote(newPath)` before attempting `MOVE`).
- **Queue Cap and Overflow Fallback:** Before inserting a new distinct key into `pendingEvents`, if `this.overflowed === true` or `pendingEvents.size >= MAX_PENDING_WATCHER_EVENTS`, set `this.overflowed = true`, clear `pendingEvents`, and reset the debounce timer. When the timer fires in overflow mode, reset `this.overflowed = false` and invoke `onOverflow()` instead of flooding Nextcloud with 100+ individual targeted requests.
- **Timer Lifecycle and Busy Re-Arming:**
  - Use `window.setTimeout` and `window.clearTimeout` exclusively (enforced by `prefer-window-timers`).
  - Each accepted event resets a single timer for `this.debounceSeconds * 1000` ms. If coalescing leaves `pendingEvents.size === 0` and `!this.overflowed`, cancel the active timer via `window.clearTimeout`.
  - On timer fire (`flush()`):
    - If `!this.active`, return immediately.
    - If `this.isSyncing()` is `true`, re-arm the debounce timer WITHOUT draining `pendingEvents` or clearing `overflowed` so queued events are never dropped during an active sync.
    - Otherwise, if `this.overflowed` is `true`, reset `this.overflowed = false`, clear `pendingEvents`, and invoke `this.onOverflow?.()`.
    - Otherwise, if `pendingEvents.size === 0`, return.
    - Snapshot `const batch: QueuedVaultEvent[] = Array.from(pendingEvents.values())`, clear `pendingEvents`, and invoke `this.onFlush(batch)`.

### 2.3. Targeted Single-Path Execution (`src/webdav/client.ts`, `src/sync/engine.ts`)

#### WebDAV `MOVE` Support (`src/webdav/client.ts`)
Add `public async moveItem(sourcePath: string, destinationPath: string, isDirectory: boolean, signal?: AbortSignal): Promise<boolean>`:
- Call `util.throwIfAborted(signal)` before network work.
- Validate both paths via `this.resolveScopedPath(sourcePath, false, "MOVE")` and `this.resolveScopedPath(destinationPath, false, "MOVE")` (enforces non-empty root, traversal rejection, `this.configDir` and exclusion rules, and valid `remoteBaseDir`).
- Reject identical normalized paths (`normalizedSource === normalizedDest`) with an `Error`.
- When `isDirectory === true`, reject moving a directory into its own descendant (`` normalizedDest.toLowerCase().startsWith(normalizedSource.toLowerCase() + "/") ``) with an `Error`.
- Execute `this.requestWithRetry({ headers: { Destination: this.buildResourceUrl(normalizedDest, isDirectory), Overwrite: "F" }, method: "MOVE", path: normalizedSource, retryOnTimeout: false, signal }, isDirectory)`.
- Call `util.throwIfAborted(signal)` after response.
- Status handling:
  - `200`, `201`, `204`: return `true` (move succeeded).
  - `404`, `409`, `412`: return `false` (source missing, parent missing, or destination exists under `Overwrite: "F"`; caller falls back safely).
  - All other statuses (including `401`, `403`, exhausted `423`/`429`/`502`/`503`/`504`, `500`, `507`): throw `this.formatStatusError("MOVE", normalizedSource, response.status)` (also add `412` -> `412 Precondition Failed` to `formatStatusError`).

#### Local Mutation Callback on `SyncEngine` (`src/sync/engine.ts`)
Extend `SyncEngine` constructor with an optional 6th parameter `onLocalMutation: ((path: string) => void) | null = null`. Call `this.notifyLocalMutation(path)` immediately after every local filesystem mutation performed by `SyncEngine` (`createLocalDirectory`, `deleteLocalItem`, `executeDownload`, and both conflict-copy and main writes in `executeConflict`), preserving 100% backward compatibility with existing callers.

#### Targeted Sync Execution (`src/sync/engine.ts`)
Add `public async runTargetedSync(events: ReadonlyArray<QueuedVaultEvent>, signal?: AbortSignal): Promise<SyncResult>`:
1. **Preflight, State Load, and `remoteTarget` Guard:**
   - Initialize `SyncResult` with `createEmptyRunSummary()`, empty `events`, `errors`, and `timestamp: Date.now()`. Clear `this.planReservedConflictPaths.clear()` so prior `executePlan()` reservations cannot leak into targeted conflict resolution.
   - Return immediately if `events.length === 0`. If `signal?.aborted === true`, set `result.cancelled = true` and return.
   - Call `await this.client.ensureRemoteBaseDir(signal)` and `const stateData: SyncStateData = await this.stateStore.load()`.
   - Compare `client.getRemoteTarget()` against `stateData.remoteTarget` using `normalizeRemoteTargetKey` (matching `runSync()`):
     - If changed, emit a `"warning"` `SyncLogEvent`, call `this.stateStore.resetForRemoteTarget(currentTarget)`, and persist immediately before processing events so stale records from a previous server never trigger remote deletions or blind moves.
     - If previously empty and `currentTarget !== ""`, call `this.stateStore.setRemoteTarget(currentTarget)`.
   - Never alter `syncsSinceFullWalk` during targeted sync (full-walk pruning cadence applies only to `runSync()`).
   - Maintain `taintedDirsLower: Set<string>`, `ensuredRemoteDirPromisesLower: Map<string, Promise<void>>`, and `movedDirPrefixes: Array<{ newPrefix: string; oldPathLower: string; oldSegmentCount: number }>`.
   - Seed `remoteDirCasingByLower: Map<string, string>` from directory paths in `this.stateStore.getAll()`.
2. **Deterministic 4-Phase Batch Ordering:**
   - Filter out invalid or excluded event paths (`util.normalizeVaultPath` + `util.isExcludedPath(..., this.configDir)`).
   - **Phase 1 (Shallowest-First Directories):** Process directory `create` and directory `rename` events sequentially, sorted by `util.getPathDepth(event.path)` ascending (lexicographical tie-breaker) with topological rename-source-before-target ordering so parent directories and rename sources complete before child or recreated targets; skip descendant directory renames already migrated by `movedDirPrefixes`.
   - **Phase 2 (Concurrent File Renames, Creates, and Modifies):** Run file `rename`, `create`, and `modify` events via `util.runConcurrent(..., TRANSFER_CONCURRENCY, signal)`, partitioned into topological waves when a file `rename`'s `oldPath` collides with another event's `path` (preventing rename+recreate or chained-rename races). If a file `rename` matches an entry in `movedDirPrefixes` (segment-based case-insensitive prefix match, safe under Unicode case-folding length shifts, and remapped destination equals `newPath`), skip the redundant `MOVE` (and if `event.hasLocalModification === true`, execute targeted file `modify` on `newPath` instead).
   - **Phase 3 (Concurrent File Deletes):** Run file `delete` events via `util.runConcurrent(..., TRANSFER_CONCURRENCY, signal)`.
   - **Phase 4 (Deepest-First Directory Deletes):** Process directory `delete` events (plus fallback `oldDir` deletions queued by non-`MOVE` directory renames) sequentially, sorted by `util.getPathDepth(path)` descending (lexicographical tie-breaker), so nested directories delete before their parents.
3. **Helper: Ensure Remote Ancestors (`ensureRemoteAncestors`):**
   - For each ancestor folder in `util.getFolderLevels(normalizedPath, false)` (shallowest-first):
     - Skip if `this.stateStore.getRecord(ancestor)?.isDirectory === true`.
     - Deduplicate concurrent calls via `ensuredRemoteDirPromisesLower.get(lower)`: if an in-flight/completed promise exists, await it; otherwise store a promise that calls `await this.client.createDirectory(ancestor, signal)`, taints the ancestor chain, upserts directory `SyncStateRecord` (`etag: ""`, `isDirectory: true`), increments `summary.dirsCreatedRemote`, and pushes `{ isDirectory: true, kind: "create_remote_dir", path: ancestor }` (removing the entry from `ensuredRemoteDirPromisesLower` on rejection so later events can retry).
4. **Create / Modify Execution:**
   - Inspect local filesystem via `await this.vault.adapter.stat(normalizedPath)`. If `null`, skip (disappeared locally). Derive actual `isDir = localStat.type === "folder"`.
   - Call `const remoteItem: RemoteItem | null = await this.client.statRemote(normalizedPath, isDir, signal)` and `const state: SyncStateRecord | undefined = this.stateStore.getRecord(normalizedPath)`.
   - **Type mismatch guard:** If `remoteItem !== null && remoteItem.isDirectory !== isDir`, emit a `"warning"` `SyncLogEvent`, taint ancestors, and skip (never overwrite a directory with a file or vice versa).
   - **Directory path (`isDir === true`):**
     - Ensure missing remote ancestors, call `client.createDirectory(normalizedPath, signal)` when `remoteItem === null`, upsert directory `SyncStateRecord` (`etag: ""`, `isDirectory: true`), taint directory chain, and if newly created increment `summary.dirsCreatedRemote` and push `"create_remote_dir"`.
   - **File path (`isDir === false`):**
     - Build `localItem: LocalItem` from `localStat` (clamping non-finite `ctime`/`mtime`/`size` to `0`) and single-item `localMap` / `remoteMap` (when `remoteItem !== null`).
     - If `remoteItem !== null`:
       - When `state === undefined`: if `isMetadataEqual(localItem, remoteItem)`, refresh `SyncStateStore` with `remoteItem` metadata (no-op); otherwise route to `executeConflict()` (prevents overwriting an untracked remote file).
       - When `state !== undefined`:
         - If `!isLocalModified(localItem, state) && !isRemoteModified(remoteItem, state)`: skip (already in sync).
         - If `!isLocalModified(localItem, state) && isRemoteModified(remoteItem, state)`: download remote edit via `executeDownload()`, update download metrics/events.
         - If `isLocalModified(localItem, state) && isRemoteModified(remoteItem, state)`: route to `executeConflict()`, update conflict metrics/events, taint ancestors when local/conflict uploaded.
         - Otherwise (`isLocalModified && !isRemoteModified`): proceed to upload.
     - For `executeConflict()` in targeted sync: construct `{ depth: util.getPathDepth(normalizedPath), isDirectory: false, path: normalizedPath, type: "conflict" }`, and seed `existingPaths` and `existingPathsLower` from `Object.keys(this.stateStore.getAll())`, all batch event paths, and (when available) sibling filenames from `await this.vault.adapter.list(parentDir)` to avoid local conflict-copy filename collisions without a full vault walk.
     - For upload: ensure remote ancestors exist, call `executeUpload()`, increment `result.uploaded`, `summary.uploaded`, `summary.bytesUploaded`, push `"upload"` event, and taint ancestor chain.
5. **Delete Execution:**
   - Verify the item no longer exists locally via `await this.vault.adapter.exists(normalizedPath)`. If it still exists locally, skip.
   - Retrieve `state = this.stateStore.getRecord(normalizedPath)`. If `state === undefined`, take no remote action.
   - Call `remoteItem = await this.client.statRemote(normalizedPath, event.isDirectory, signal)`.
   - If `remoteItem === null`: remove `normalizedPath` from `stateStore` (for directories, remove only when no tracked descendants remain) and return.
   - If `remoteItem.isDirectory !== event.isDirectory`: emit `"warning"` `SyncLogEvent` and skip.
   - **Directory delete (`event.isDirectory === true`):**
     - Never call `executeDownload()` on a directory.
     - Call `await this.client.deleteItem(normalizedPath, true, signal)` (`deleteItem` performs `PROPFIND Depth: 1` emptiness verification and throws `ENOTEMPTY` if any remote child remains, protecting concurrent remote additions).
     - On success, `stateStore.removeRecord(normalizedPath)`, increment `summary.deletedRemoteDirs`, push `{ isDirectory: true, kind: "delete_remote", path: normalizedPath }`, and taint directory chain.
   - **File delete (`event.isDirectory === false`):**
     - If `isRemoteModified(remoteItem, state)` is `true`, download the modified remote file via `executeDownload()` instead of deleting it, updating download counters/events.
     - Otherwise, call `await this.client.deleteItem(normalizedPath, false, signal)`, `stateStore.removeRecord(normalizedPath)`, increment `result.deletedRemote` and `summary.deletedRemote`, push `{ isDirectory: false, kind: "delete_remote", path: normalizedPath }`, and taint ancestor chain.
6. **Rename (`MOVE`) Execution:**
   - Normalize `oldPath` and `newPath`. Verify `newPath` exists locally via `vault.adapter.stat(newPath)`. If missing locally, run targeted delete on `oldPath` and return.
   - Derive `isDir = localNewStat.type === "folder"`. Retrieve `oldState = this.stateStore.getRecord(oldPath)`.
   - Check remote state: `oldRemote = oldState !== undefined ? await this.client.statRemote(oldPath, isDir, signal) : null`, and `newRemote = await this.client.statRemote(newPath, isDir, signal)`.
   - Determine whether atomic WebDAV `MOVE` is safe:
     - Requires `oldState !== undefined`, `oldState.isDirectory === isDir`, `oldRemote !== null`, `oldRemote.isDirectory === isDir`, `newRemote === null`.
     - For files (`!isDir`), also requires `!isRemoteModified(oldRemote, oldState)` AND `event.hasLocalModification !== true` AND `!isLocalModified(localNewItem, oldState)` (with `localNewItem` numeric fields validated via `Number.isFinite`).
   - **Fast path (atomic `MOVE`):**
     - Ensure missing remote ancestors of `newPath` exist.
     - Call `const moved: boolean = await this.client.moveItem(oldPath, newPath, isDir, signal)`.
     - If `moved === true`:
       - **File:** attempt `statRemote(newPath, false, signal)` to fetch fresh remote metadata (if cancelled or unavailable after the committed `MOVE`, catch `SyncCancelledError` to still commit the `stateStore` move with `oldState` metadata before marking the batch cancelled, matching `uploadFile`/`uploadFileChunked` post-commit semantics); remove `oldPath` from `stateStore`, upsert `newPath`, taint ancestor chains of both `oldPath` and `newPath`, increment `result.uploaded`, `summary.uploaded`, `result.deletedRemote`, `summary.deletedRemote` (leaving `bytesUploaded` unchanged for zero-payload server-side move), and emit `{ isDirectory: false, kind: "upload", path: newPath, size: 0 }` and `{ isDirectory: false, kind: "delete_remote", path: oldPath }`.
       - **Directory:** remove `oldPath` from `stateStore`, upsert `newPath` (`etag: ""`, `isDirectory: true`), migrate all `stateStore` records matching `oldPath` by segment-based case-insensitive prefix to `newPath + "/"` (preserving file metadata and clearing directory `etag: ""`), append `{ newPrefix: newPath + "/", oldPathLower: oldPath.toLowerCase(), oldSegmentCount }` to `movedDirPrefixes`, taint ancestor chains of both `oldPath` and `newPath`, increment `summary.dirsCreatedRemote` and `summary.deletedRemoteDirs`, and emit `{ isDirectory: true, kind: "create_remote_dir", path: newPath }` and `{ isDirectory: true, kind: "delete_remote", path: oldPath }`.
       - Return.
   - **Safe fallback (when `MOVE` is unsafe or returns `false`):**
     - **File:** execute targeted create/modify on `newPath` (preserving full conflict detection if `newRemote !== null`). Then, if `oldPath.toLowerCase() !== newPath.toLowerCase()` (never self-delete on a case-only rename), execute targeted delete on `oldPath` (which automatically downloads `oldPath` if `isRemoteModified(oldRemote, oldState)` is `true`, or deletes `oldPath` if unmodified, or prunes `stateStore` if `oldRemote === null`).
     - **Directory:** execute targeted directory create on `newPath`, do not add to `movedDirPrefixes` so child `rename` events execute normally, and queue `oldPath` (when `oldPath.toLowerCase() !== newPath.toLowerCase()`) into Phase 4 deepest-first directory deletion (protected by `ENOTEMPTY`).
7. **Error Isolation, Cancellation, and Folder ETag Invalidation:**
   - Wrap each item in `try/catch`: rethrow `SyncCancelledError` to halt remaining phases; for non-cancellation errors, redact via `redactSensitiveText(msg)`, log via `log.error(...)`, record in `result.errors`, increment `summary.errors`, push `"error"` event, taint ancestors, and continue remaining items.
   - Before returning (including on cancellation), clear `etag: ""` on all directory records in `stateStore` whose lowercase path is in `taintedDirsLower` (preventing false subtree pruning in subsequent `runSync()` runs per Proposal 012), call `await this.stateStore.save()`, and set `result.cancelled = true` if cancelled.

### 2.4. Plugin Lifecycle Integration (`src/main.ts`)
- **Disabled by Default on Startup:** In `onload()`, do not register any `Vault` event listeners while `this.settings.enableRealtimeSync` is `false`. If `this.app.workspace !== undefined && typeof this.app.workspace.onLayoutReady === "function"`, register a layout-ready callback that returns immediately when `this.isUnloaded === true`, otherwise sets `this.isLayoutReady = true` and invokes `this.configureRealtimeSync()`. When `enableRealtimeSync` is `false`, `configureRealtimeSync()` returns immediately with zero `Vault` listeners, zero timers, and zero background activity.
- **Dynamic Enable/Disable Lifecycle (`configureRealtimeSync()` and `clearRealtimeSync()`):** Manage `Vault` subscriptions through a dedicated child `Component` (`realtimeSyncComponent: Component | null`) and `realtimeWatcher: VaultWatcher | null`, mirroring `configureAutoSync()`:
  - **Disabling (`enableRealtimeSync === false` or `this.isUnloaded`):** Call `clearRealtimeSync()` to detach `realtimeSyncComponent` via `this.removeChild()` (unregistering all `Vault` listeners) and call `realtimeWatcher.dispose()` to cancel any pending debounce timer and discard queued events.
  - **Enabling (`enableRealtimeSync === true`):**
    - If `!this.isLayoutReady`, return without attaching listeners (they will attach once `onLayoutReady` fires, preventing startup file-discovery storms).
    - If `this.realtimeWatcher !== null && this.realtimeSyncComponent !== null`, update `this.realtimeWatcher.setDebounceSeconds(this.settings.realtimeDebounceSeconds)` without re-registering listeners.
    - Otherwise, guard `typeof this.app.vault.on === "function"`, instantiate `VaultWatcher` with `configDir: this.app.vault.configDir`, `debounceSeconds: this.settings.realtimeDebounceSeconds`, `isSyncing: (): boolean => this.isSyncing`, `onFlush: (events: QueuedVaultEvent[]): void => { void this.triggerTargetedSync(events); }`, and `onOverflow: (): void => { if (!this.isUnloaded && this.settings.enableRealtimeSync) { void this.triggerSync("auto"); } }`.
    - Create `const child: Component = new Component(); child.load(); this.addChild(child);` and register `create`, `modify`, `delete`, and `rename` handlers via `child.registerEvent(this.app.vault.on(...))`, forwarding each event to `watcher.enqueueEvent(type, file.path, file instanceof TFolder, oldPath)`.
  - Invoke `this.configureRealtimeSync()` from both `onLayoutReady()` and `saveSettings()`.
- **Targeted Sync Execution (`triggerTargetedSync(events: ReadonlyArray<QueuedVaultEvent>): Promise<SyncResult | null>`):**
  - Return `null` silently (zero `Notice` popups) when `this.isUnloaded`, `!this.settings.enableRealtimeSync`, `events.length === 0`, `this.isSyncing`, `!this.hasSecretStorage()`, or `!this.isConfigured()` (logging `log.debug(...)` when unconfigured).
  - Acquire `this.isSyncing = true`, allocate `controller: AbortController` in `this.activeSyncAbortController` (integrating with `cancel-sync` command, Sync Log View cancel button, and `onunload()`), call `this.refreshSyncLogViews(true)`, and construct `SyncEngine` with `onLocalMutation: (path: string): void => { this.realtimeWatcher?.suppressLocalMutation(path); }`. Wire the same `onLocalMutation` callback into `triggerSync()` so full/auto sync local writes also populate post-sync echo suppression.
  - Record completed, cancelled, and failed targeted runs in `SyncHistoryStore` via `this.recordSyncRunSafely(runRecord)` with `trigger: "auto"` (preserving `SyncRunTrigger = "auto" | "manual"` and existing no-op folding).
  - **Quiet Notification Policy:** Suppress `"Starting synchronization..."` and routine success `Notice` popups during real-time sync to avoid toast spam while typing. Report transfer progress in the desktop status bar (`ProgressReporter`, null-safe on mobile `isDesktopOnly: false`), and emit `setStatusBarError(...)` plus `log.notify(...)` only when `result.errors.length > 0` or an uncaught non-cancellation failure occurs. Always clean up `activeSyncAbortController`, status bar, `isSyncing = false`, and `refreshSyncLogViews(false)` in `finally`.
- **Independence from Existing Sync Modes:** Real-time sync is optional and independent of manual sync and periodic `syncInterval` auto-sync; both automatic modes remain disabled by default (`syncInterval: 0`, `enableRealtimeSync: false`).
- **Unload Cleanup:** `onunload()` sets `this.isUnloaded = true` and `this.isLayoutReady = false`, calls `this.cancelActiveSync()`, `this.clearAutoSyncTimer()`, and `this.clearRealtimeSync()` so zero listeners or timers survive plugin unload.

### 2.5. Test Harness & Compatibility Constraints (`tests/obsidian_mock.ts`, `isDesktopOnly: false`)
- Extend `tests/obsidian_mock.ts`:
  - Add `registerEvent(eventRef: EventRef): void` to `Component` so `removeChild()` / `unload()` detaches mock `Vault` listeners deterministically.
  - Add `refreshDomState(): void` and `update(): void` to `PluginSettingTab`.
- Compatibility invariants:
  - Mobile/iOS (`isDesktopOnly: false`): zero Node.js builtins, zero regex lookbehinds, `window.`-prefixed timers only, null-safe `statusBarItem` and `workspace`, and `requestUrl`-only networking.
  - Obsidian `>=1.13.2`: declarative settings controls only (no `display()` override, no `requireApiVersion` guards), strict `ui/sentence-case`, and dynamic `Vault#configDir` isolation.

## 3. Verification Plan
- `tests/client.test.ts`:
  - `moveItem` sends `MOVE` with `Destination` URL (with trailing `/` for directories), `Overwrite: "F"`, and `retryOnTimeout: false`; returns `true` on `200`/`201`/`204`, `false` on `404`/`409`/`412`, and throws `formatStatusError` on `401`/`403`/`500`/exhausted `423`/`502`/`503`/`504`.
  - `moveItem` rejects traversal, excluded (`configDir`), empty root, identical source/destination, directory-into-descendant paths, and pre-aborted `AbortSignal`.
- `tests/watcher.test.ts`:
  - Coalesces `create + modify` into `create`, cancels `create + delete` as net no-op, converts `delete + create` into `modify`, converts `modify + delete` into `delete`, marks `rename + modify` with `hasLocalModification: true`, converts `rename(A -> B) + delete(B)` into `delete(A)`, collapses chained renames (`A -> B -> C` -> `A -> C`), collapses round-trip renames (`A -> B -> A`), and handles case-only renames (`note.md -> Note.md`).
  - Translates boundary-crossing renames (excluded -> included becomes `create`; included -> excluded becomes `delete`).
  - Ignores excluded paths including `.obsidian/workspace.json`, `.git/HEAD`, and custom non-dot `Vault#configDir` paths (`custom-config/plugins/vaultdav/sync-state.json`).
  - Suppresses events while `isSyncing()` is `true` and during `suppressLocalMutation()` TTL (`LOCAL_MUTATION_SUPPRESSION_MS`), enforcing `MAX_IGNORED_MUTATION_PATHS`.
  - Re-arms the debounce timer without dropping queued events when `flush()` fires while `isSyncing()` is `true`.
  - Triggers `onOverflow()` when distinct pending paths reach `MAX_PENDING_WATCHER_EVENTS`.
  - Updates debounce delay via `setDebounceSeconds()` and clears pending timers and queues cleanly on `dispose()`.
- `tests/engine.test.ts`:
  - `runTargetedSync` uploads modified files when `statRemote` (`Depth: "0"`) matches `SyncStateRecord.etag`, skips unchanged files, and creates missing remote ancestor directories once.
  - `runTargetedSync` routes both tracked concurrent edits (`state !== undefined && isRemoteModified`) and untracked remote collisions (`state === undefined && remoteItem !== null && !isMetadataEqual`) to `executeConflict()` with local sibling collision checks, and refreshes state as no-op when `state === undefined && isMetadataEqual`.
  - `runTargetedSync` skips remote `deleteItem` and downloads the file when `isRemoteModified` is `true`, skips delete when the file still exists locally, protects non-empty remote directories (`ENOTEMPTY`) without calling `executeDownload`, and warns on file/directory type mismatches.
  - `runTargetedSync` executes `MOVE` for unmodified tracked renames (including ancestor `MKCOL` and directory state-prefix migration + child-rename deduplication), falls back safely when `MOVE` is unsafe or returns `false` (preserving remote edits on `oldPath`, uploading local edits on `newPath`, and never self-deleting on case-only renames).
  - `runTargetedSync` resets state on `remoteTarget` drift without mutating `syncsSinceFullWalk`, taints modified ancestor directory ETags (`etag: ""`), invokes `onLocalMutation` on local writes/deletes, and stops cleanly on `AbortSignal` cancellation (`result.cancelled === true`) while persisting completed state.
- `tests/settings.test.ts`:
  - Verifies `DEFAULT_SETTINGS.enableRealtimeSync === false` and `DEFAULT_SETTINGS.realtimeDebounceSeconds === 5`.
  - Verifies `sanitizeEnableRealtimeSync` returns `true` only for boolean `true` and `false` for `undefined`, `null`, `"true"`, `1`, and `false`.
  - Verifies `sanitizeRealtimeDebounceSeconds` floors and clamps `1..300`, falls back to `5` for `< 1` / `0` / non-finite / invalid strings.
  - Validates Group 1 declarative controls (`"Real-time sync"` toggle, `"Real-time debounce delay"` number with `disabled` predicate) and confirms `setControlValue("enableRealtimeSync", ...)` calls `refreshDomState()` and `saveSettings()`.
- `tests/main.test.ts`:
  - Startup with default settings or legacy `data.json` (missing `enableRealtimeSync`) keeps `enableRealtimeSync === false`, registers zero `Vault` listeners in `onLayoutReady()`, and produces zero timers and zero WebDAV requests on local edits.
  - Enabling `enableRealtimeSync` at runtime attaches `Vault` listeners (after `onLayoutReady`), runs quiet targeted sync after the debounce window, records history with `trigger: "auto"`, supports `cancelActiveSync()`, and triggers `triggerSync("auto")` on overflow; disabling detaches all listeners, cancels timers, and discards queued events.
  - Updating `realtimeDebounceSeconds` while enabled updates watcher delay without re-registering `Vault` listeners.
  - `onunload()` cancels active sync, detaches watcher listeners, clears timers, and prevents late `onLayoutReady()` attachment.
- `tests/obsidian_linter.test.ts`:
  - Verifies all new UI labels/descriptions comply with `ui/sentence-case`, timers use `window.` prefix (`prefer-window-timers`), zero hardcoded `.obsidian` paths exist in `src/`, and declarative settings constraints hold.

## 4. Implementation Steps
1. Update `tests/obsidian_mock.ts` to add `Component.registerEvent()` and `PluginSettingTab.refreshDomState()` / `PluginSettingTab.update()`.
2. Extend `VaultDavSettings` and add `WatcherEventType` and `QueuedVaultEvent` in `src/types.ts`; add `DEFAULT_SETTINGS` fields, bounds constants, `sanitizeEnableRealtimeSync`, `sanitizeRealtimeDebounceSeconds`, and Group 1 declarative controls in `src/settings.ts`; wire `loadSettings()` and `persistSettingsData()` in `src/main.ts`.
3. Add `moveItem` (and `412` status formatting) to `src/webdav/client.ts` with unit tests in `tests/client.test.ts`.
4. Implement `VaultWatcher` in `src/sync/watcher.ts` with opt-in active guard, `Vault#configDir` exclusion, TTL-bounded local mutation suppression, full coalescing matrix, overflow cap, and `window.`-prefixed debounce timer management, plus unit tests in `tests/watcher.test.ts`.
5. Add optional `onLocalMutation` callback and `runTargetedSync` (with `AbortSignal`, `remoteTarget` guard, 4-phase ordering, conflict/delete/rename safety, and ancestor ETag tainting) to `src/sync/engine.ts`, plus unit tests in `tests/engine.test.ts`.
6. Wire `configureRealtimeSync()`, `clearRealtimeSync()`, `onLayoutReady` gating, `triggerTargetedSync()`, overflow fallback, `onLocalMutation` forwarding in both `triggerSync()` and `triggerTargetedSync()`, and `onunload()` cleanup into `src/main.ts`, plus unit tests in `tests/main.test.ts`, `tests/settings.test.ts`, and `tests/obsidian_linter.test.ts`.
7. Update `AGENTS.md` and `README.md` (`update-documentation`) for `src/sync/watcher.ts` and the new real-time sync settings, then run `scripts/verify.sh`.
