# Proposal 013: Cancellable Sync and Graceful Abort

- **Status:** Draft
- **Date:** 2026-12-09
- **Scope:** `src/types.ts`, `src/utilities.ts`, `src/webdav/client.ts`, `src/sync/engine.ts`, `src/ui/sync_log_view.ts`, `src/main.ts`, `tests/utilities.test.ts`, `tests/client.test.ts`, `tests/engine.test.ts`, `tests/sync_log_view.test.ts`, `tests/main.test.ts`

## 1. Objective
Once a synchronization starts, users cannot cancel a long-running transfer batch, and unloading the plugin (`onunload()`) does not stop queued WebDAV retries or remaining transfer tasks from starting. This proposal introduces cooperative cancellation via standard `AbortController` / `AbortSignal` across `util.runConcurrent()`, `WebDavClient`, `SyncEngine`, `SyncLogView`, and `VaultDavPlugin`.

## 2. Technical Design

### 2.1. Types and Concurrency Primitive (`src/types.ts`, `src/utilities.ts`)
- Extend `SyncRunStatus` with `"cancelled"` (`"cancelled" | "failed" | "partial" | "success"`), or keep `"partial"`/`"failed"` with a dedicated `cancelled: boolean` flag on `SyncResult` (extending `SyncRunStatus` with `"cancelled"` provides clear UI badges and avoids counting user cancellation as a failure).
- Extend `util.delay(ms: number, signal?: AbortSignal): Promise<void>` to settle immediately with a cancellation error when `signal` aborts and clean up its `window.setTimeout` and abort listener.
- Extend `util.runConcurrent<T>(tasks, concurrency, signal?: AbortSignal): Promise<T[]>` to stop claiming new queued tasks as soon as `signal?.aborted` is `true`, wait for in-flight workers to settle, and throw a dedicated `SyncCancelledError` (no orphaned background tasks).

### 2.2. WebDAV Client and Sync Engine (`src/webdav/client.ts`, `src/sync/engine.ts`)
- Accept an optional `signal?: AbortSignal` on `WebDavRequestOptions`, `WebDavClient` transfer methods, and `SyncEngine.runSync(signal?: AbortSignal)`.
- Check `signal?.aborted` before starting each request, before retry delays, between chunk uploads in `uploadFileChunked()`, between range chunks in `downloadFileChunked()`, and between sync phases in `executePlan()`.
- When aborted mid-chunked-upload (outside the `MOVE` phase), still invoke `cleanupTransferDir()` to avoid leaking remote staging chunks.
- Persist any already-completed state transitions via `stateStore.save()` before returning a cancelled result so completed transfers are not repeated on the next sync.

### 2.3. UI Controls and Lifecycle (`src/ui/sync_log_view.ts`, `src/main.ts`)
- In `VaultDavPlugin`, store `private activeSyncAbortController: AbortController | null = null;`.
- Add `public cancelActiveSync(): void` that aborts `this.activeSyncAbortController`.
- Call `this.cancelActiveSync()` inside `onunload()` so disabling the plugin immediately halts queued operations.
- In `SyncLogView.renderToolbar()`, when `this.plugin.isSyncing === true`, show a `"Cancel sync"` button (strict Sentence case) beside the disabled `"Syncing..."` button.
- Add a command `{ id: "cancel-sync", name: "Cancel synchronization" }` (no plugin id/name prefix, no default hotkeys).

### 2.4. Compatibility Constraints
- `AbortController` and `AbortSignal` are standard ES2022/WebView globals supported on Obsidian 1.13.2 (Desktop, Android, iOS).
- Zero external dependencies; Obsidian `requestUrl` itself does not accept `AbortSignal`, so cancellation is cooperative between requests, retries, chunks, and concurrency queue steps.

## 3. Verification Plan
- `tests/utilities.test.ts`: `delay()` and `runConcurrent()` abort cleanly, clear pending timers, and drain in-flight tasks without launching remaining tasks.
- `tests/client.test.ts`: `requestWithRetry()` aborts during retry backoff; `uploadFileChunked()` stops uploading remaining chunks and cleans up staging dir on abort.
- `tests/engine.test.ts`: `executePlan()` stops between phases and saves completed state records on abort.
- `tests/sync_log_view.test.ts`: `"Cancel sync"` button renders only while syncing, invokes `plugin.cancelActiveSync()`, and complies with `tests/obsidian_linter.test.ts` Sentence case rules.
- `tests/main.test.ts`: `onunload()` triggers abort on active sync controller; cancelled runs record status cleanly without triggering error status bar styling.

## 4. Implementation Steps
1. Update `SyncRunStatus` and add `SyncCancelledError` in `src/types.ts` (and `VALID_RUN_STATUSES` in `src/sync/history.ts`).
2. Add optional `AbortSignal` support to `util.delay()` and `util.runConcurrent()` in `src/utilities.ts`.
3. Propagate `AbortSignal` through `WebDavClient` (`src/webdav/client.ts`) and `SyncEngine` (`src/sync/engine.ts`).
4. Manage `AbortController` in `VaultDavPlugin` (`src/main.ts`) and add the `"Cancel sync"` button in `SyncLogView` (`src/ui/sync_log_view.ts`).
5. Add unit tests across all affected test files and verify with `typecheck`, `test`, and `build`.
