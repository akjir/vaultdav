# TypeScript Performance, Cancellation, Concurrency, Disposal and Testing Reference

Details for Sections 4 and 5 of [SKILL.md](../SKILL.md).

## 1. Hot-Path Allocations, V8 Shapes and Binary Safety (`P-ZERO-ALLOC`, `P-MONOMORPHIC-SHAPES`, `P-NO-QUADRATIC`, `P-BINARY-SAFE`)
- Hoist every static `ReadonlySet`, `ReadonlyMap`, `Readonly<Record<...>>`, `RegExp`, and lookup table to module top-level (`UPPER_SNAKE_CASE`) in both `src/` and `.mjs` tooling. Never construct `new RegExp(...)`, regex literals, `new Set(...)`, or `new Map(...)` inside per-file, per-chunk, per-character, per-XML-node, or per-render loops.
- Reset `lastIndex = 0` before reusing any stateful `/g` or `/y` `RegExp` with `.exec()` or `.test()` (prefer non-global patterns and linear string methods).
- Replace nested `Array.includes()`, `Array.find()`, and repeated linear scans inside sync planning or delta loops with `Map` or `Set` indexes (`O(N)` total instead of `O(N^2)`).
- Keep hot data records (`RemoteItem`, `LocalItem`, `SyncStateRecord`, `SyncLogEvent`, `SyncAction`) monomorphic: initialize fields in a consistent order with explicit defaults, and prohibit the `delete` operator in `src/` (use `Map` for mutable key-value stores instead of deleting properties from objects).
- Bound long-lived in-memory caches and queues (`MAX_PENDING_WATCHER_EVENTS`, `MAX_IGNORED_MUTATION_PATHS`) with TTL pruning and oldest-entry eviction so long-running Obsidian sessions never leak unbounded memory.
- Keep all WebDAV transfers binary-safe: pass `ArrayBuffer` payloads with `Content-Type: application/octet-stream` and never decode arbitrary vault files through UTF-8 strings.
- Respect mobile memory budgets (`isDesktopOnly: false`): slice chunks cleanly from `ArrayBuffer`/`Uint8Array` views, enforce `chunkingThresholdMB`, `chunkSizeMB`, and `MAX_CHUNKED_FILE_SIZE_BYTES` bounds, cap concurrent WebDAV transfers to `3` to `5` via `util.runConcurrent` (preventing Nextcloud rate limits and `423 Locked`), and preserve the 1 MB compaction ceiling on `sync-history.json`.

## 2. Cooperative Cancellation and Serialized Async Queues (`P-ABORT-SAFE`, `P-ASYNC-QUEUE`)
- Propagate `AbortSignal` through sync, discovery, retry, delay, and transfer pipelines. Check `util.throwIfAborted(signal)` before AND after every `await` (network call, filesystem mutation, `Promise.allSettled`).
- Never swallow `SyncCancelledError` inside per-item `catch` blocks: taint affected directories/ancestors when needed and rethrow immediately (`isSyncCancelledError(err)`).
- When awaiting `Promise.allSettled([...])`, inspect `signal?.aborted` and check settled rejections with `isSyncCancelledError(...)` before throwing non-cancellation errors so cancellation always wins cleanly.
- Remove `AbortSignal` listeners cleanly (`{ once: true }` plus explicit `removeEventListener` on normal settlement, as in `util.delay`) so long-lived signals never leak listeners.
- Guard progress callbacks against `signal?.aborted`, and skip destructive transfer-directory `DELETE` cleanup if cancellation or timeout occurs during non-idempotent post-`MOVE` assembly.
- Serialize overlapping file/settings persistence writes via a promise chain whose stored tail swallows rejection (`this.queue = nextPromise.catch(() => undefined)`) while returning `nextPromise` to the caller, so write errors propagate without poisoning subsequent writes.
- In single-flight async deduplication maps (such as `ensuredRemoteDirPromisesLower`), delete the map entry in `catch` when the entry still matches the failed promise so transient failures are retried rather than cached permanently.
- Wrap callbacks typed as `() => void | Promise<void>` in both synchronous `try/catch` and `void Promise.resolve(fn()).catch(...)` so neither synchronous throws nor async rejections go unhandled.

## 3. DOM Batching, UI Responsiveness and Lifecycle Disposal (`P-BATCH-DOM`, `P-EVENT-PERF`, `P-DISPOSE-RESOURCES`)
- Batch layout reads (`offsetWidth`, `clientWidth`, `getBoundingClientRect()`, `scrollTop`) before DOM or class writes; never interleave reads and writes inside a render loop.
- Render large lists (sync runs, run events, active conflicts) with pagination (`CONFLICT_PAGE_SIZE`, `EVENT_PAGE_SIZE`, `RUN_PAGE_SIZE`), bounded Markdown export caps (`MAX_MARKDOWN_CONFLICTS`, `MAX_MARKDOWN_EVENTS`), and CSS classes instead of per-row inline styles.
- Distinguish persistent targets from ephemeral re-rendered nodes:
  - Register listeners on persistent or external targets (`window`, `document`, `statusBarItem`, Obsidian-owned `Setting` inputs) via `Component#registerDomEvent` or an explicit cleanup callback returned from declarative `render`.
  - Register vault/workspace listeners via `registerEvent` and intervals via `registerInterval(window.setInterval(...))` (using child `Component`s via `addChild`/`removeChild` when reconfiguring dynamically).
  - Do **not** register listeners on ephemeral child elements created and destroyed on every `ItemView` re-render directly onto the parent `ItemView` via `this.registerDomEvent`: `Component` retains references until `onClose()`, which leaks detached DOM trees across re-renders. Either let `empty()` release ephemeral children for GC or scope them to a child `Component` unloaded before each re-render.
- Guard all post-`await` state mutations and UI renders against `this.isUnloaded`, `this.isViewOpen`, or monotonic `lifecycleVersion` counters so late async completions never write to a closed plugin or stale view.
- Never call `workspace.detachLeavesOfType(...)` in `onunload()` so user pane layouts survive plugin reloads and updates.

## 4. Pragmatic Boundary
Never trade data integrity, `P-PATH-SAFETY`, `P-SECRET-HYGIENE`, `P-ABORT-SAFE`, or `P-VERTICAL-CLARITY` for micro-obfuscation. Prioritize preventing data loss, root deletion, XSS, prototype pollution, mobile OOM, `O(N^2)` vault scans, Nextcloud `423 Locked` storms, and timer/listener leaks.

## 5. Loops, Strict TypeScript Idioms and Errors (`P-NO-NESTED-LOOPS`, `P-FLAT-CONTROL-FLOW`, `P-ERR-PRESERVE`)
- Avoid nested loops (`for`, `while`, `.forEach`, `.map` containing inner loops); extract stateless helpers and pre-index with `Map`/`Set`.
- Keep control-flow nesting inside a function body flat (`<= 3` levels) using early returns, `continue` guards, and focused helpers.
- Never use `while (true)` (`no-constant-condition`); bind loops with an explicit termination condition or safety counter (for example `MAX_MIGRATION_SECRET_ATTEMPTS`).
- Enforce compile-time exhaustiveness over closed string literal and discriminated unions (`SyncActionType`, `ConflictStrategy`, `ConflictResolutionMode`, `SyncEventKind`, `WatcherEventType`, `SyncLogFilter`, `SyncRunFilter`) using `switch` with a `never` helper or `Readonly<Record<UnionType, Value>>` / `satisfies` tables so adding a variant fails `tsc --noEmit` immediately.
- Guard every numeric input (`timestamp`, `mtime`, `size`, `concurrency`, `chunkSizeMB`, `syncInterval`, `syncLogRetentionDays`) with `Number.isFinite()` before arithmetic, clamping, or `new Date(...)`; clamp timestamps against `MAX_SAFE_TIMESTAMP_MS`.
- Never leave empty `catch {}` blocks or fire-and-forget unhandled `Promise` chains (`void promise.catch(...)`, `await` inside `try/catch`, or top-level `.catch(...)` in `.mjs` scripts). Surface actionable, redacted errors to `SyncResult.errors`, `SyncLogEvent`, `log.error`, and user `Notice`s while preserving unexpected I/O errors instead of masking corruption.

## 6. Vitest and `happy-dom` Testing Catalog (`P-TEST-MIRROR`, `M-*`)
Mirror every runtime `src/` module (including `src/sync/storage.ts`) with a dedicated `tests/<module>.test.ts` suite (no line-count caps). Keep tests deterministic, parallel-safe, offline (mock `requestUrl` and `app.vault.adapter` via `tests/obsidian_mock.ts`), and free of `Date.now()` flakiness. Include descriptive assertion context strings inside loops and tables.

Required test categories where applicable:
- `M-EXHAUSTIVE-STATE-TESTS`: Every sync action (`upload`, `download`, `delete_local`, `delete_remote`, `create_local_dir`, `create_remote_dir`, `conflict`, `noop`, `prune_state`), conflict resolution (`identical`, `keep_both`, `newest_wins_local`, `newest_wins_remote`), watcher event coalescing transition, and history retention/compaction branch.
- `M-FALLBACK-TESTS`: Unknown HTTP status codes, missing headers/ETags, malformed JSON/XML reset paths, missing `SecretStorage` entries, atomic `MOVE` fallback (`404`/`409`/`412`), and default union fallbacks.
- `M-EXTREME-BOUND-TESTS`: `0`, negative numbers, `NaN`, `Infinity`, `-Infinity`, `Number.MAX_SAFE_INTEGER`, `MAX_SAFE_TIMESTAMP_MS`, empty strings/buffers, zero-byte files, oversized state/history/XML files, watcher overflow (`MAX_PENDING_WATCHER_EVENTS`), and chunk boundary sizes (`threshold`, `threshold + 1`, exact multiples of `chunkSizeMB`).
- `M-PATH-TRAVERSAL-TESTS`: `""`, `"/"`, `.`, `..`, `%2e%2e`, `%2f`, `\0`, backslashes, NFD/NFC normalization, trailing dots/spaces, URL prefix collisions (`/vault` vs `/vault-backup`), custom `Vault#configDir` names (for example `.obsidian-mobile`), excluded dot-folders, and case-collision paths.
- `M-XML-WEBDAV-TESTS`: Malformed XML, DTD/ENTITY XXE rejection, XML namespaces (`d:` vs `D:` vs default), weak ETags (`W/"..."`), encoded UTF-8/space/reserved-character `d:href` paths, HTTP `207`, `401`, `403`, `404`, `409`, `412`, `423`, `425`, `429`, `502`, `503`, `504`, `507`, `Retry-After` parsing, chunked `MKCOL`/`PUT`/`MOVE`/`DELETE`, and `Range` download mismatches.
- `M-XSS-PROTO-INJECT-TESTS`: Malicious filenames and error strings (`<img src=x onerror=...>`, `<svg onload=...>`, `javascript:alert(1)`), Markdown/wikilink injection in exported summaries, `__proto__`/`constructor`/`prototype` JSON keys and Error properties, ReDoS/interior null-byte payloads, and secret/Basic-auth redaction in logs, history, and Markdown export.
- `M-LIFECYCLE-ASYNC-TESTS`: Concurrent sync re-entrancy guards, cooperative `AbortSignal` cancellation before/during/after transfers and post-`MOVE` assembly, serialized write-queue rejection recovery, post-`onunload()` async completions, `onLayoutReady` watcher gating and echo suppression, auto-sync timer teardown and rescheduling, view re-render races (`lifecycleVersion`), and target-change state resets.
- `M-OBSIDIAN-LINTER-TESTS`: Keep `tests/obsidian_linter.test.ts`, `tests/check_rules.test.ts`, and `tests/setup.test.ts` updated whenever new UI literals, settings controls, commands, Obsidian APIs, rule-checker patterns, or manifest/package metadata rules are introduced.
