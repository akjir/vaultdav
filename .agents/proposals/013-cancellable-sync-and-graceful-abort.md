# Proposal 013: Cancellable Sync and Graceful Abort

- **Status:** Implemented
- **Date:** 2026-12-09
- **Scope:** `src/types.ts`, `src/utilities.ts`, `src/sync/history.ts`, `src/webdav/client.ts`, `src/sync/engine.ts`, `src/ui/sync_log_view.ts`, `src/main.ts`, `README.md`, `tests/utilities.test.ts`, `tests/history.test.ts`, `tests/client.test.ts`, `tests/engine.test.ts`, `tests/sync_log_view.test.ts`, `tests/main.test.ts`, `tests/obsidian_linter.test.ts`

## 1. Objective
Once synchronization starts, users cannot cancel a long-running transfer batch, and unloading the plugin (`onunload()`) does not stop queued WebDAV retries, remote or local discovery walks, or remaining transfer tasks from starting. This proposal adds cooperative cancellation via standard `AbortController` and `AbortSignal` across `util.delay()`, `util.runConcurrent()`, `WebDavClient`, `SyncEngine`, `SyncHistoryStore`, `SyncLogView`, and `VaultDavPlugin`, while preserving completed sync state and incremental folder ETag invariants.

## 2. Technical Design

### 2.1. Types, Cancellation Error, and Concurrency Primitives (`src/types.ts`, `src/utilities.ts`)
- Update `src/types.ts` (zero imports; stays at the leaf of the acyclic module DAG) using alphabetically sorted declarations and fields:
  ```typescript
  export interface RemoteWalkOptions {
      canPruneDirectory?: (dir: RemoteItem) => RemoteItem[] | null;
      onFullWalkFallback?: () => void;
      signal?: AbortSignal;
  }

  export interface SyncResult {
      cancelled?: boolean;
      conflictsResolved: number;
      deletedLocal: number;
      deletedRemote: number;
      downloaded: number;
      errors: string[];
      events: SyncLogEvent[];
      summary: SyncRunSummary;
      timestamp: number;
      uploaded: number;
  }

  export type SyncRunStatus = "cancelled" | "failed" | "partial" | "success";

  export interface WebDavRequestOptions {
      body?: ArrayBuffer | string;
      contentType?: string;
      depth?: "0" | "1";
      headers?: Record<string, string>;
      method: WebDavMethod;
      path: string;
      retryOnTimeout?: boolean;
      signal?: AbortSignal;
      timeoutMs?: number;
  }
  ```
  - Omit `cancelled` on normal (non-cancelled) `SyncResult` objects and set `cancelled: true` only when `SyncEngine.executePlan()` exits early due to cancellation. This keeps all existing `SyncResult` fixtures and callers backward-compatible.
- Add `export class SyncCancelledError extends Error` and `export function isSyncCancelledError(err: unknown): err is SyncCancelledError` in `src/types.ts` (following five-part module order: types/interfaces, classes, functions):
  - Constructor signature: `public constructor(message: string = "Synchronization cancelled.")`, calling `super(message)`, setting `this.name = "SyncCancelledError"`, and calling `Object.setPrototypeOf(this, new.target.prototype)`.
  - `isSyncCancelledError(err: unknown): err is SyncCancelledError` returns `err instanceof SyncCancelledError || (err instanceof Error && err.name === "SyncCancelledError")`.
  - Always construct a fresh `new SyncCancelledError()` on abort rather than throwing untrusted `signal.reason` values so logs, notices, and catch guards stay deterministic and redacted.
- Update `src/utilities.ts` (importing `{ isSyncCancelledError, SyncCancelledError }` from `"./types"` and exposing new helpers on `util` in alphabetical order):
  - Add `export function throwIfAborted(signal?: AbortSignal): void` (also exposed as `util.throwIfAborted`): throws `new SyncCancelledError()` when `signal?.aborted === true`.
  - Extend `export function delay(ms: number, signal?: AbortSignal): Promise<void>`:
    1. If `signal?.aborted === true`, return `Promise.reject(new SyncCancelledError())` immediately (even when `ms <= 0` or non-finite) without scheduling a timer or attaching listeners.
    2. Compute `const safeMs: number = Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0;`.
    3. Schedule the timeout with `window.setTimeout` and register an `"abort"` listener (`{ once: true }`) when `signal !== undefined`.
    4. On `"abort"`, cancel the timer with `window.clearTimeout` (never bare `clearTimeout`), remove the listener, and reject with `new SyncCancelledError()`.
    5. On normal timeout completion, call `signal?.removeEventListener("abort", onAbort)` to prevent listener leaks on reused signals and resolve.
  - Extend `export async function runConcurrent<T>(tasks: ReadonlyArray<() => Promise<T>>, concurrency: number = 4, signal?: AbortSignal): Promise<T[]>`:
    1. Call `throwIfAborted(signal)` on entry before checking `tasks.length` or spawning workers (an already-aborted signal rejects immediately even when `tasks` is empty).
    2. Guard the worker claim loop with `while (!aborted && !(signal?.aborted ?? false) && nextIndex < tasks.length)` so workers stop claiming new tasks as soon as `signal` aborts.
    3. Wait for all already-started in-flight workers to settle via `await Promise.allSettled(workers)` (zero orphaned background tasks).
    4. After settlement, if `signal?.aborted === true`, throw `isSyncCancelledError(firstError) ? firstError : new SyncCancelledError()`. Otherwise, if `hasError`, throw `firstError`. Otherwise, return `results`.

### 2.2. WebDAV Client Cooperative Cancellation (`src/webdav/client.ts`)
- Keep `executeRequest()` purely cooperative (do not race `signal` against an in-flight `requestUrl(param)` call, because Obsidian `requestUrl` cannot cancel underlying native HTTP I/O; waiting for the single in-flight request avoids detached rejections, server-side mutation drift, and cleanup races).
- Update `WebDavClient.requestWithRetry(options: WebDavRequestOptions, isDirectory: boolean, urlOverride?: string)`:
  1. At the start of each attempt (`attempt = 0..DEFAULT_MAX_RETRIES`), call `util.throwIfAborted(options.signal)`.
  2. When `executeRequest()` returns a status in `RETRYABLE_STATUS_CODES` (and not `504` with `retryOnTimeout === false`):
     - Call `util.throwIfAborted(options.signal)` before computing backoff or returning an exhausted retryable status (preventing a misleading `503`/`429` error on a cancelled sync).
     - When `attempt < DEFAULT_MAX_RETRIES`, pass `options.signal` to `await util.delay(waitMs, options.signal)` so retry sleeps wake up immediately on abort.
  3. When `executeRequest()` returns any non-retryable final response (for example `200`, `201`, `204`, `404`), return `response` even if `signal` aborted while the request was in flight so callers can record already-committed remote mutations in `SyncStateStore`.
  4. In the `catch (err: unknown)` block:
     - If `isSyncCancelledError(err)` is `true`, rethrow `err` immediately (`SyncCancelledError` is never retried, including when thrown by `util.delay()` inside the `try` block).
     - Call `util.throwIfAborted(options.signal)` before scheduling any retry on a caught network or timeout error.
     - Pass `options.signal` to `await util.delay(waitMs, options.signal)` in the error-retry branch.
- Propagate optional trailing `signal?: AbortSignal` across all `WebDavClient` request methods:
  - `checkConnection(signal?: AbortSignal)`: forwards `signal` to `ensureRemoteBaseDir(signal)` and `statRemote("", true, signal)`.
  - `createDirectory(path: string, signal?: AbortSignal)`: passes `signal` to `requestWithRetry()`.
  - `deleteItem(path: string, isDirectory: boolean, signal?: AbortSignal)`: passes `signal` to both the directory emptiness `PROPFIND` and the `DELETE` `requestWithRetry()` calls, and calls `util.throwIfAborted(signal)` immediately after the read-only `PROPFIND` resolves (preventing false `ENOTEMPTY` errors, wasted XML parsing, or post-cancel `404` deletion accounting).
  - `downloadFile(path: string, signal?: AbortSignal)` and `downloadFileWithMetadata(path: string, signal?: AbortSignal)`: forward `signal` to `requestWithRetry()`, and call `util.throwIfAborted(signal)` immediately after the read-only `GET` resolves before status, size, or header processing.
  - `downloadFileChunked(path: string, totalSize: number, onProgress?: ..., expectedEtag?: string, signal?: AbortSignal)`:
    - Call `util.throwIfAborted(signal)` on entry and at the start of `downloadChunk()`.
    - Pass `signal` to `requestWithRetry()` for every range `GET` and to `util.runConcurrent(remainingTasks, CHUNK_DOWNLOAD_CONCURRENCY, signal)`.
    - After `requestWithRetry()` resolves inside `downloadChunk()`, check `util.throwIfAborted(signal)` before copying bytes into `state.assembled` or invoking `onProgress`, and guard `onProgress` against `!signal?.aborted`.
  - `ensureRemoteBaseDir(signal?: AbortSignal)`: call `util.throwIfAborted(signal)` per folder level, pass `signal` to `PROPFIND` and `MKCOL`, and call `util.throwIfAborted(signal)` immediately after the read-only `PROPFIND` resolves.
  - `listDirectory(dirPath: string, signal?: AbortSignal)` and `listDirectoryWithSelf(dirPath: string, signal?: AbortSignal)`: forward `signal` to `requestWithRetry()`, and call `util.throwIfAborted(signal)` immediately after the read-only `PROPFIND` resolves before status checks or XML parsing.
  - `statRemote(path: string, isDirectory: boolean = false, signal?: AbortSignal)`: pass `signal` to `requestWithRetry()`, and call `util.throwIfAborted(signal)` immediately after the read-only `PROPFIND` resolves (ensuring post-commit `fallbackStat` catches `SyncCancelledError` even if a non-retryable status returns after abort).
  - `uploadFile(path: string, content: ArrayBuffer, localMtime: number, signal?: AbortSignal)`:
    - Pass `signal` to the `PUT` `requestWithRetry()`.
    - After `PUT` succeeds (`200`/`201`/`204`), if `headerEtag === ""`: skip the fallback `statRemote()` when `signal?.aborted === true` (and if `statRemote(normalizedPath, false, signal)` throws `SyncCancelledError`, catch it) and return `{ etag: "", href, isDirectory: false, mtime: safeMtime, path: normalizedPath, size: content.byteLength }` so the caller still records the committed upload in `SyncStateStore`.
  - `uploadFileChunked(path: string, content: ArrayBuffer, localMtime: number, onProgress?: ..., signal?: AbortSignal)`:
    - Call `util.throwIfAborted(signal)` before `MKCOL` and pass `signal` to `MKCOL`.
    - Inside the chunk upload loop, call `util.throwIfAborted(signal)` before slicing/uploading each chunk, pass `signal` to each chunk `PUT`, and invoke `onProgress` only when `!signal?.aborted`.
    - Call `util.throwIfAborted(signal)` after the final chunk `PUT` and BEFORE setting `inMovePhase = true` so a pre-assembly abort skips `MOVE` and runs staging cleanup.
    - Pass `signal` to the assembly `MOVE` `requestWithRetry()`.
    - In the `catch (err: unknown)` block, compute `const skipCleanup: boolean = isMoveTimeout || (inMovePhase && isSyncCancelledError(err));` and call `await this.cleanupTransferDir(transferDirUrl, normalizedPath)` only when `!skipCleanup`.
    - Keep `cleanupTransferDir()` free of the aborted `signal` so staging `DELETE` executes reliably when a chunk upload aborts outside `MOVE`.
    - After `MOVE` succeeds (`200`/`201`/`204`), apply the same post-commit `fallbackStat` guard as `uploadFile()`: skip or catch `SyncCancelledError` on `statRemote()` when `signal?.aborted === true` so the already-assembled file is recorded in `SyncStateStore`.
  - `walkRemote(options?: RemoteWalkOptions)`:
    - Extract `const signal: AbortSignal | undefined = options?.signal;`.
    - Call `util.throwIfAborted(signal)` before the BFS loop and at the start of every batch iteration.
    - Pass `signal` to `listDirectoryWithSelf("", signal)`, `listDirectory(dirPath, signal)`, and `util.runConcurrent(tasks, WALK_CONCURRENCY, signal)`.

### 2.3. Sync Engine Cancellation, State Persistence, and ETag Pruning Safety (`src/sync/engine.ts`)
- Propagate optional trailing `signal?: AbortSignal` through `runSync(signal?)`, `walkLocal(warnings?, signal?)`, `createLocalDirectory(path, fsPath?, signal?)`, `deleteLocalItem(path, isDirectory, fsPath?, signal?)`, `executePlan(plan, localItems, remoteItems, initialWarnings = [], signal?)`, `executeUpload(..., signal?)`, `executeDownload(..., signal?)`, `executeConflict(..., signal?)`, `uploadContent(..., signal?)`, and `downloadContent(..., signal?)`.
  - `createLocalDirectory()` calls `util.throwIfAborted(signal)` on entry, at each folder level, and after `adapter.exists()` before `adapter.mkdir()`.
  - `deleteLocalItem()` calls `util.throwIfAborted(signal)` on entry and after each `exists()`, `stat()`, and `list()` await before executing `trashLocal()`, `rmdir()`, or `remove()`.
- Guard `this.progressReporter.reportProgress(...)` in `uploadContent()` and `downloadContent()` with `!signal?.aborted` so late in-flight chunk callbacks never overwrite `"Cancelling synchronization..."` in the status bar.
- In `walkLocal(warnings?: SyncLogEvent[], signal?: AbortSignal)`:
  - Call `util.throwIfAborted(signal)` at entry and at the start of each BFS batch.
  - Pass `signal` to both `util.runConcurrent(..., TRANSFER_CONCURRENCY, signal)` (`adapter.list`) and `util.runConcurrent(..., WALK_STAT_CONCURRENCY, signal)` (`adapter.stat`).
- In `runSync(signal?: AbortSignal)`:
  1. Call `util.throwIfAborted(signal)` before `ensureRemoteBaseDir(signal)`, before `stateStore.load()`, and before discovery.
  2. Build `walkOptions: RemoteWalkOptions | undefined` so `walkRemote()` is called with NO options argument when `!shouldAttemptPruning && signal === undefined` (preserving existing test expectations), with `{ signal }` when `!shouldAttemptPruning && signal !== undefined`, and with `{ canPruneDirectory, onFullWalkFallback, ...(signal !== undefined ? { signal } : {}) }` when pruning is active.
  3. Run remote and local discovery with `Promise.allSettled([remoteWalkPromise, localWalkPromise])` instead of `Promise.all(...)` so both branches finish draining before `runSync()` exits (zero orphaned background walks). After settlement:
     - If `signal?.aborted === true`, or either settled result rejected with `SyncCancelledError`, throw `new SyncCancelledError()` without mutating `stateStore`.
     - Otherwise, if `remoteResult.status === "rejected"`, throw `remoteResult.reason`; if `localResult.status === "rejected"`, throw `localResult.reason`.
  4. Call `util.throwIfAborted(signal)` BEFORE applying target-change reset (`resetForRemoteTarget`) or initial target assignment (`setRemoteTarget`) and BEFORE `buildSyncPlan()`.
  5. Call `const result: SyncResult = await this.executePlan(plan, localItems, remoteItems, walkWarnings, signal);`.
  6. Proposal 012 cadence safety: when `result.cancelled === true`, do NOT update `syncsSinceFullWalk` (a cancelled full walk must never reset `syncsSinceFullWalk` to `0`, and a cancelled pruned walk leaves the counter unchanged). Flush `await this.stateStore.save()` if `shouldPersistTarget` is `true`, then return `result`.
- In `executeUpload()`, `executeDownload()`, and `executeConflict()`:
  - `executeUpload(..., signal)`: call `util.throwIfAborted(signal)` before local `stat`/`readBinary` and again after `readBinary` before `uploadContent(..., signal)`. Once `uploadContent()` resolves, always upsert `stateStore` so the committed remote upload is never lost.
  - `executeDownload(..., signal)`: call `util.throwIfAborted(signal)` before `downloadContent(..., signal)` and again after `downloadContent()` resolves BEFORE `createLocalDirectory()` or `writeBinary()` so cancellation or `onunload()` never writes new files to the local vault after abort.
  - `executeConflict(..., signal)`:
    - For `newest_wins`, forward `signal` to `executeUpload()` or `executeDownload()`.
    - For `keep_both`, call `util.throwIfAborted(signal)` before reading/downloading, execute `[readBinary, downloadContent]` via `Promise.allSettled(...)` (throwing `SyncCancelledError` if `signal?.aborted` or either rejected with `SyncCancelledError`, else rethrowing the first real error), and call `util.throwIfAborted(signal)` immediately after settlement (before identical-buffer comparison, state upsert, local conflict-copy creation/write, or main-file overwrite). Forward `signal` to `uploadContent(remoteConflictPath, ...)`; if that upload aborts after `writeBinary(localConflictWritePath)` already wrote the local conflict copy, the copy remains safely on disk with the original file untouched so the next sync uploads the copy and resolves cleanly; once that upload resolves, complete both state upserts and the local remote-buffer write cleanly.
- In `executePlan(..., signal?: AbortSignal)`:
  1. If `signal?.aborted === true` on entry (before Phase 1), set `result.cancelled = true` and return `result` immediately with zero state mutations or disk writes.
  2. Track `let cancelled: boolean = false;`. Check `cancelled || signal?.aborted === true` between Phases 1, 2 (each depth level), 3, 4 (each depth level), and 5.
  3. Pass `signal` to every `util.runConcurrent(..., TRANSFER_CONCURRENCY, signal)` call and every `WebDavClient` / transfer / deletion call. Inside each Phase 2, 3, and 4 task, call `util.throwIfAborted(signal)` before local or remote mutations.
  4. In ALL FOUR per-task `catch (err: unknown)` blocks (Phase 2 directory creation, Phase 3 file deletion, Phase 4 directory deletion, Phase 5 transfers/conflicts):
     - Handle `if (isSyncCancelledError(err))` FIRST: call `addTaintedDirectoryChain(taintedDirsLower, ...)` (and `protectAncestors(...)` in deletion phases), then rethrow `err` immediately WITHOUT logging `log.error(...)`, WITHOUT pushing to `result.errors` or `events`, and WITHOUT incrementing `summary.errors`.
  5. Wrap each phase's `util.runConcurrent(...)` call in `try/catch`: if `isSyncCancelledError(err)`, set `cancelled = true` and break out of remaining phases; rethrow any unexpected non-cancel error.
  6. Cancelled exit path (`if (cancelled || signal?.aborted === true)`):
     - Do NOT run full `reconcileDirectoryEtags()` (never commit new directory ETags on an incomplete cancelled sync).
     - Clear stale cached directory ETags: iterate `Object.values(this.stateStore.getAll())` and for any record with `record.isDirectory && taintedDirsLower.has(record.path.toLowerCase()) && record.etag !== ""`, upsert `{ ...record, etag: "" }`.
     - Call `await this.stateStore.save()` once to persist all completed state transitions and cleared tainted directory ETags atomically.
     - Set `result.cancelled = true` and return `result`.

### 2.4. History Store Retention and UI Controls (`src/sync/history.ts`, `src/ui/sync_log_view.ts`, `src/main.ts`)
- `src/sync/history.ts`:
  - Add `"cancelled"` to `VALID_RUN_STATUSES` (`"cancelled"`, `"failed"`, `"partial"`, `"success"`).
  - Update `isCriticalRun(run)` to `run.status === "failed" || run.status === "partial" || run.summary.conflictsResolved > 0 || run.summary.errors > 0 || run.summary.warnings > 0`. Clean user-cancelled runs (zero errors, conflicts, and warnings) are not classified as critical failures or shown under the Sync Log `"Issues"` filter, while cancelled runs that also recorded pre-cancel errors, conflicts, or warnings remain critical.
  - Keep `isNoopRun(run)` requiring `run.status === "success"` so cancelled runs are never folded into consecutive no-op checks.
- `src/main.ts` (`VaultDavPlugin`):
  - Add `private activeSyncAbortController: AbortController | null = null;` (sorted alphabetically before `activeSyncInterval`).
  - Add alphabetically sorted public methods:
    - `public cancelActiveSync(): void`: idempotent; if `this.activeSyncAbortController === null || this.activeSyncAbortController.signal.aborted`, return immediately. Otherwise call `this.activeSyncAbortController.abort()`; if `!this.isUnloaded`, call `this.reportProgress("Cancelling synchronization...")` and `this.refreshSyncLogViews(true)`.
    - `public isCancellingSync(): boolean`: returns `this.activeSyncAbortController !== null && this.activeSyncAbortController.signal.aborted`.
  - In `onload()`, register command `{ id: "cancel-sync", name: "Cancel synchronization", callback: () => { ... } }` after `"open-sync-log"` (preserving indices `0..2` for existing commands; no plugin id/name prefix, no default hotkeys). Its callback notifies `"No synchronization is currently in progress."` when `!this.isSyncing`, or invokes `this.cancelActiveSync()` when syncing.
  - In `onunload()`, execute `this.isUnloaded = true;` FIRST, followed immediately by `this.cancelActiveSync();`, `this.clearAutoSyncTimer();`, `this.reportProgress("");`, and `this.statusBarItem = null;`. Calling `cancelActiveSync()` after setting `isUnloaded = true` aborts the controller without mutating DOM or triggering views.
  - In `triggerSync(trigger)`:
    1. Before entering `try`, create `const controller: AbortController = new AbortController();`, assign `this.activeSyncAbortController = controller;`, then set `this.isSyncing = true;` and call `this.refreshSyncLogViews(true);` (guaranteeing `activeSyncAbortController` is never `null` while `isSyncing === true` and keeping `controller` in scope for `finally`). Pass `controller.signal` into `engine.runSync(controller.signal)`.
    2. When `engine.runSync(controller.signal)` resolves with `result.cancelled === true`:
       - If `this.isUnloaded`, return `null`.
       - Record a `SyncRunRecord` with `status: "cancelled"`, `summary: runSummary`, and `events: result.events`, then check `if (this.isUnloaded) { return null; }` again after `await this.recordSyncRunSafely(runRecord)`.
       - Leave `hasErrorStatus = false` (never apply `vaultdav-status-error` styling on a cancelled run).
       - Emit strict Sentence case `Notice`:
         - If `result.errors.length > 0`: ``log.notify(`Sync cancelled with ${result.errors.length} error(s) (up: ${result.uploaded}, down: ${result.downloaded}).`)``
         - Else if `result.uploaded + result.downloaded + result.conflictsResolved + result.deletedLocal + result.deletedRemote > 0`: ``log.notify(`Sync cancelled (up: ${result.uploaded}, down: ${result.downloaded}, conflicts: ${result.conflictsResolved}, del: ${result.deletedLocal + result.deletedRemote}).`)``
         - Else: `log.notify("Sync cancelled.")`
       - Return `result`.
    3. In `catch (err: unknown)`:
       - If `this.isUnloaded`, return `null`.
       - If `isSyncCancelledError(err)` (for example aborted during `ensureRemoteBaseDir`, `walkRemote`, or `walkLocal` before `executePlan()`):
         - Record a `SyncRunRecord` with `status: "cancelled"`, `summary: createEmptyRunSummary()` (`errors: 0`), and `events: []`, then check `if (this.isUnloaded) { return null; }` again after `await this.recordSyncRunSafely(cancelledRun)`.
         - Leave `hasErrorStatus = false`, do NOT call `setStatusBarError()` or `log.error()`, emit `log.notify("Sync cancelled.")`, and return `null`.
       - Keep existing failure handling unchanged for all non-cancel errors.
    4. In `finally`: clear `if (this.activeSyncAbortController === controller) { this.activeSyncAbortController = null; }` (identity check prevents stale runs from clobbering a later run), clear status bar if `!hasErrorStatus && !this.isUnloaded`, reset `this.isSyncing = false`, and refresh views if `!this.isUnloaded`.
- `src/ui/sync_log_view.ts` (`SyncLogView` and formatting helpers):
  - `getRunStatusMeta(run)`: handle `if (run.status === "cancelled")` (after `"failed"`, before `"partial"` / `summary.errors > 0`) returning `{ badgeCls: "vaultdav-log-badge-muted", label: "Cancelled" }`. This also drives `formatRunSummaryMarkdown()` (`- Status: Cancelled`) and run search matching (`"cancelled"`). Any pre-cancel errors remain visible via `buildSummaryPills()` and `getCompactRunSummaryText()`.
  - `getCompactRunSummaryText(run)`: when `parts.length === 0` and `run.status === "cancelled"`, return `"Sync cancelled"`.
  - `renderRunDetails()`: when `selectedRun.events.length === 0 && !selectedRun.detailsPruned && selectedRun.status === "cancelled"`, display `"Synchronization was cancelled before any changes completed."`.
  - `renderToolbar()`: when `this.plugin.isSyncing === true`, render a button immediately beside the disabled `"Syncing..."` button:
    - Guard optional methods on partial plugin mocks: `const isCancelling: boolean = typeof this.plugin.isCancellingSync === "function" && this.plugin.isCancellingSync();`.
    - `cls: "mod-warning"`, `text: isCancelling ? "Cancelling..." : "Cancel sync"`, `type = "button"`, `disabled = isCancelling`.
    - Click handler invokes `if (typeof this.plugin.cancelActiveSync === "function") { this.plugin.cancelActiveSync(); }`.
    - Reuse existing Obsidian `mod-warning` and `.vaultdav-log-badge-muted` classes (zero `styles.css` changes or inline styles).

### 2.5. Compatibility, Security, and Scope Constraints
- `AbortController` and `AbortSignal` are standard ES2022/DOM globals supported on Obsidian `>=1.13.2` (Desktop, Android, iOS; `isDesktopOnly: false`, no `requireApiVersion` guard required).
- Zero external dependencies; all HTTP I/O stays exclusively on Obsidian `requestUrl` with cooperative cancellation between requests, retries, chunks, discovery batches, and concurrency queue steps.
- Uses `window.setTimeout` and `window.clearTimeout` exclusively (`prefer-window-timers`), strict Obsidian Sentence case for all UI strings and notices (`ui/sentence-case`), zero plugin ID/name prefixes or default hotkeys on commands (`commands/*`), zero inline styles (`no-static-styles-assignment`), no `detachLeavesOfType` in `onunload()`, and zero hardcoded `.obsidian` paths (`Vault#configDir` preserved).
- Preserves an acyclic runtime module DAG (`types.ts` <- `utilities.ts` <- `client.ts` / `history.ts` / `engine.ts` <- `main.ts`) and never logs or surfaces raw untrusted `signal.reason` text.

## 3. Verification Plan
- `tests/utilities.test.ts`:
  - `throwIfAborted()` throws `SyncCancelledError` when `signal.aborted === true` and is a no-op otherwise.
  - `delay()` rejects immediately with `SyncCancelledError` for an already-aborted signal (including `ms = 0` and `ms = NaN`) without scheduling a timer, aborts mid-delay while calling `window.clearTimeout` and removing its `"abort"` listener, and removes its `"abort"` listener on normal completion.
  - `runConcurrent()` rejects immediately on an already-aborted signal (including empty `tasks`), stops claiming queued tasks once aborted, waits for all in-flight workers to settle before throwing `SyncCancelledError` (even if an earlier worker threw a non-cancel error while preserving a `SyncCancelledError` instance), and preserves normal error propagation when not aborted.
- `tests/history.test.ts`:
  - Persists, reloads, and validates `status: "cancelled"` via `VALID_RUN_STATUSES`.
  - Verifies `isNoopRun()` returns `false` for `"cancelled"` runs (never folded into no-op checks).
  - Verifies `isCriticalRun()` returns `false` for clean `"cancelled"` runs (0 errors/conflicts/warnings) and `true` when a cancelled run also has `errors > 0`, `conflictsResolved > 0`, or `warnings > 0`, and confirms `pruneHistoryRuns()` evicts clean cancelled runs before critical cancelled runs.
- `tests/client.test.ts`:
  - `requestWithRetry()` aborts before sending when pre-aborted, wakes up immediately during HTTP-status and caught-error retry backoffs without retrying `SyncCancelledError`, throws `SyncCancelledError` on exhausted retryable statuses and mid-request non-retryable timeout errors when aborted, and still returns an already-received `201`/`204` response if aborted mid-request.
  - `uploadFileChunked()` aborts before `MKCOL` (no cleanup), cleans up staging dir if aborted during `MKCOL`, stops between chunk `PUT`s and invokes `cleanupTransferDir()` without forwarding the aborted signal, aborts before `MOVE` with cleanup, skips `cleanupTransferDir()` when aborted inside `MOVE`, and preserves post-`MOVE` return metadata if aborted before or during `fallbackStat`.
  - `uploadFile()` preserves post-`PUT` return metadata if aborted before or during `fallbackStat` (including non-retryable status after mid-stat abort).
  - `downloadFileChunked()` aborts on entry and between parallel range chunks without returning partial buffers or firing late `onProgress` callbacks.
  - Read-only WebDAV methods (`deleteItem()` emptiness `PROPFIND`, `ensureRemoteBaseDir()`, `downloadFileWithMetadata()`, `downloadFile()`, `listDirectory()`, `statRemote()`) abort cleanly on mid-flight abort without false errors or wasted XML parsing, and `checkConnection()` / `createDirectory()` / `deleteItem()` respect pre-aborted and committed responses.
  - `walkRemote()` aborts between BFS batches, inside pruned root `listDirectoryWithSelf()`, and inside concurrent subdirectory `PROPFIND` waves via `RemoteWalkOptions.signal`.
- `tests/engine.test.ts`:
  - `walkLocal()` aborts across BFS `adapter.list()` and `adapter.stat()` batches.
  - `createLocalDirectory()` and `deleteLocalItem()` suppress post-abort `mkdir`, `trashLocal`, `rmdir`, and `remove` mutations when aborted during pre-flight checks.
  - `runSync()` aborts after `ensureRemoteBaseDir()` or `stateStore.load()`, forwards `signal` alongside `canPruneDirectory` when pruning is active, waits for both `walkRemote()` and `walkLocal()` via `Promise.allSettled()` on abort, throws `SyncCancelledError` without mutating `stateStore` when aborted pre-plan, preserves `walkRemote()` no-options call when `signal === undefined`, flushes target changes when `executePlan()` returns `cancelled: true`, and leaves `syncsSinceFullWalk` unchanged on cancel.
  - `executePlan()` returns `{ ..., cancelled: true }` immediately when pre-aborted (zero mutations/saves), stops between Phases 2/3/4/5 and within `runConcurrent` waves, does NOT record `SyncCancelledError` as `result.errors` / `"error"` events, prevents post-abort uploads, local vault writes, and late chunk progress callbacks in `executeUpload()`, `executeDownload()`, and `executeConflict()` (both `newest_wins` and `keep_both`, including `Promise.allSettled()` draining and identical-buffer suppression), persists completed state records via `stateStore.save()`, and clears tainted directory ETags to `""` without committing new directory ETags.
- `tests/sync_log_view.test.ts`:
  - `"Cancel sync"` button renders beside disabled `"Syncing..."` only while `plugin.isSyncing === true`, invokes `plugin.cancelActiveSync()`, transitions to disabled `"Cancelling..."` when `plugin.isCancellingSync() === true`, and degrades safely on partial plugin mocks without those methods.
  - Cancelled runs render the `"Cancelled"` badge (`vaultdav-log-badge-muted`), `"Sync cancelled"` compact summary when zero changes completed, `"Synchronization was cancelled before any changes completed."` in empty run details, inline summary pills and events when pre-cancel transfers or errors occurred, `- Status: Cancelled` in Markdown summary, and filter cleanly out of `"Issues"` unless errors/conflicts/warnings are present.
- `tests/main.test.ts`:
  - `onload()` registers all 4 commands including `{ id: "cancel-sync", name: "Cancel synchronization" }`; invoking `cancel-sync` while idle notifies `"No synchronization is currently in progress."` and while syncing calls `cancelActiveSync()`.
  - `onunload()` sets `isUnloaded` and aborts the active `AbortController` without mutating DOM or recording post-unload history/notices (including when unload occurs while awaiting `recordSyncRunSafely()`).
  - `triggerSync()` handles both mid-plan cancelled `SyncResult` (`status: "cancelled"`, completed counts preserved, no `vaultdav-status-error`) and pre-plan `SyncCancelledError` (`status: "cancelled"`, empty summary, `errors: 0`, no `vaultdav-status-error`, returns `null`), and resets `activeSyncAbortController` cleanly with identity checking.
- `tests/obsidian_linter.test.ts`:
  - Verifies `"Cancel synchronization"`, `"No synchronization is currently in progress."`, and `"Sync cancelled."` in `extractedLiterals` (matched by `ADD_COMMAND_NAME_REGEX` and `LOG_NOTIFY_REGEX`), plus `commands/*`, `ui/sentence-case`, `prefer-window-timers` (`window.clearTimeout`), and `no-static-styles-assignment` compliance (toolbar `"Cancel sync"` / `"Cancelling..."` and status `"Cancelling synchronization..."` literals are verified by `tests/sync_log_view.test.ts`, `tests/main.test.ts`, and `scripts/verify.sh --eslint`).

## 4. Implementation Steps
1. Update `src/types.ts` with `SyncRunStatus` (`"cancelled"`), optional `SyncResult.cancelled`, `RemoteWalkOptions.signal`, `WebDavRequestOptions.signal`, `SyncCancelledError`, and `isSyncCancelledError()`.
2. Add `throwIfAborted()` and optional `AbortSignal` support for `delay()` and `runConcurrent()` in `src/utilities.ts`.
3. Update `VALID_RUN_STATUSES` and `isCriticalRun()` in `src/sync/history.ts`.
4. Propagate `AbortSignal` through `WebDavClient` (`src/webdav/client.ts`), including `requestWithRetry()`, `uploadFile()`, `uploadFileChunked()` (cleanup and `MOVE`/post-commit guards), `downloadFileChunked()`, `walkRemote()`, and all remaining request methods.
5. Propagate `AbortSignal` through `SyncEngine` (`src/sync/engine.ts`), including `walkLocal()`, `Promise.allSettled()` discovery/conflict draining, per-task `SyncCancelledError` filtering, pre-local-write abort checks, cancelled state persistence, tainted directory ETag clearing, and `syncsSinceFullWalk` preservation.
6. Manage `activeSyncAbortController`, `cancelActiveSync()`, `isCancellingSync()`, `cancel-sync` command, `onunload()` abort, and cancelled `triggerSync()` outcomes in `VaultDavPlugin` (`src/main.ts`), and add `"Cancel sync"` / `"Cancelling..."` toolbar controls plus `"Cancelled"` status rendering in `SyncLogView` (`src/ui/sync_log_view.ts`).
7. Update `README.md` Commands and Sync Behavior sections to document `Cancel synchronization`, add unit tests across all test files in Scope, and verify with `scripts/verify.sh` and `scripts/verify.sh --eslint`.
