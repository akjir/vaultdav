# TypeScript Performance, Binary Safety, Disposal and Testing Reference

Details for Sections 4 and 5 of [SKILL.md](../SKILL.md).

## 1. Hot-Path Allocations, V8 Shapes and Binary Safety (`P-ZERO-ALLOC`, `P-MONOMORPHIC-SHAPES`, `P-NO-QUADRATIC`, `P-BINARY-SAFE`)
- Hoist every static `ReadonlySet`, `ReadonlyMap`, `RegExp`, and lookup table to module top-level (`UPPER_SNAKE_CASE`). Never construct `new RegExp(...)`, `new Set(...)`, or `new Map(...)` inside per-file, per-chunk, per-XML-node, or per-render loops.
- Reset `lastIndex = 0` before reusing any stateful `/g` or `/y` `RegExp` (or prefer non-global patterns and linear string methods).
- Replace nested `Array.includes()`, `Array.find()`, and repeated linear scans inside sync planning or delta loops with `Map` or `Set` indexes (`O(N)` total instead of `O(N^2)`).
- Keep hot data records (`RemoteItem`, `LocalItem`, `SyncStateRecord`, `SyncLogEvent`, `SyncAction`) monomorphic: initialize fields in a consistent order with explicit defaults, and never use `delete` on hot object properties (use `Map` or recreate cleanly).
- Keep all WebDAV transfers binary-safe: pass `ArrayBuffer` payloads with `Content-Type: application/octet-stream` and never decode arbitrary vault files through UTF-8 strings.
- Respect mobile memory budgets (`isDesktopOnly: false`): slice chunks cleanly from `Uint8Array` views, enforce `chunkingThresholdMB` and `chunkSizeMB` bounds, cap concurrent WebDAV transfers to `3` to `5` via the concurrency queue (preventing Nextcloud rate limits and `423 Locked`), and preserve the 1 MB compaction ceiling on `sync-history.json`.

## 2. DOM Batching, UI Responsiveness and Lifecycle Disposal (`P-BATCH-DOM`, `P-EVENT-PERF`, `P-DISPOSE-RESOURCES`)
- Batch layout reads (`offsetWidth`, `clientWidth`, `getBoundingClientRect()`, `scrollTop`) before DOM or class writes; never interleave reads and writes inside a render loop.
- Render large lists (sync runs, run events, active conflicts) with pagination (`CONFLICT_PAGE_SIZE`, `EVENT_PAGE_SIZE`), bounded Markdown export caps (`MAX_MARKDOWN_CONFLICTS`, `MAX_MARKDOWN_EVENTS`), and CSS classes instead of per-row inline styles.
- Register DOM listeners via `Component#registerDomEvent`, vault/workspace listeners via `registerEvent`, and timers via `registerInterval(window.setInterval(...))` or child `Component` instances (`addChild` / `removeChild`) so teardown is automatic and leak-free.
- Guard all post-`await` state mutations and UI renders against `this.isUnloaded`, stale render generation counters, or detached `ItemView` state so late async completions never write to a closed plugin or stale view.
- Never call `workspace.detachLeavesOfType(...)` in `onunload()` so user pane layouts survive plugin reloads and updates.

## 3. Pragmatic Boundary
Never trade data integrity, `P-PATH-SAFETY`, `P-SECRET-HYGIENE`, or `P-VERTICAL-CLARITY` for micro-obfuscation. Prioritize preventing data loss, root deletion, XSS, prototype pollution, mobile OOM, `O(N^2)` vault scans, Nextcloud `423 Locked` storms, and timer/listener leaks.

## 4. Loops, Strict TypeScript Idioms and Errors (`P-NO-NESTED-LOOPS`, `P-FLAT-CONTROL-FLOW`, `P-ERR-PRESERVE`)
- Avoid nested loops (`for`, `while`, `.forEach`, `.map` containing inner loops); extract stateless helpers and pre-index with `Map`/`Set`.
- Keep control flow flat (`<= 3` indent levels) using early returns and `continue` guards; keep single-level loops concise and builders/dispatchers readable.
- Never use `while (true)` (`no-constant-condition`); bind loops with an explicit termination condition or safety counter (for example `MAX_MIGRATION_SECRET_ATTEMPTS`).
- Use exhaustive `switch` statements over string literal / discriminated unions (`SyncActionType`, `ConflictStrategy`, `SyncEventKind`) with a `never` helper or explicit fallback so newly added variants fail `tsc --noEmit` immediately.
- Guard every numeric input (`timestamp`, `mtime`, `size`, `concurrency`, `chunkSizeMB`, `syncInterval`, `syncLogRetentionDays`) with `Number.isFinite()` before arithmetic, clamping, or `new Date(...)`; clamp timestamps against `MAX_SAFE_TIMESTAMP_MS`.
- Never leave empty `catch {}` blocks or fire-and-forget unhandled `Promise` chains (`void promise.catch(...)` or `await` inside `try/catch`). Surface actionable, redacted errors to `SyncResult.errors`, `SyncLogEvent`, `log.error`, and user `Notice`s while preserving unexpected I/O errors instead of masking corruption.

## 5. Vitest and `happy-dom` Testing Catalog (`P-TEST-MIRROR`, `M-*`)
Mirror every `src/` module with a dedicated `tests/<module>.test.ts` suite (no line-count caps). Keep tests deterministic, parallel-safe, offline (mock `requestUrl` and `app.vault.adapter` via `tests/obsidian_mock.ts`), and free of `Date.now()` flakiness. Include descriptive assertion context strings inside loops and tables.

Required test categories where applicable:
- `M-EXHAUSTIVE-STATE-TESTS`: Every sync action (`upload`, `download`, `delete_local`, `delete_remote`, `create_local_dir`, `create_remote_dir`, `conflict`, `noop`, `prune_state`), conflict resolution (`identical`, `keep_both`, `newest_wins_local`, `newest_wins_remote`), and retention/compaction branch.
- `M-FALLBACK-TESTS`: Unknown HTTP status codes, missing headers/ETags, malformed JSON/XML reset paths, missing `SecretStorage` entries, and default union fallbacks.
- `M-EXTREME-BOUND-TESTS`: `0`, negative numbers, `NaN`, `Infinity`, `-Infinity`, `Number.MAX_SAFE_INTEGER`, `MAX_SAFE_TIMESTAMP_MS`, empty strings/buffers, zero-byte files, oversized state/history files, and chunk boundary sizes (`threshold`, `threshold + 1`, exact multiples of `chunkSizeMB`).
- `M-PATH-TRAVERSAL-TESTS`: `""`, `"/"`, `.`, `..`, `%2e%2e`, `%2f`, `\0`, backslashes, URL prefix collisions (`/vault` vs `/vault-backup`), custom `Vault#configDir` names (for example `.obsidian-mobile`), excluded dot-folders, and case-collision paths.
- `M-XML-WEBDAV-TESTS`: Malformed XML, XML namespaces (`d:` vs `D:` vs default), weak ETags (`W/"..."`), encoded UTF-8/space/reserved-character `d:href` paths, HTTP `207`, `401`, `403`, `404`, `409`, `412`, `423`, `429`, `502`, `503`, `507`, chunked `MKCOL`/`PUT`/`MOVE`/`DELETE`, and `Range` download mismatches.
- `M-XSS-PROTO-INJECT-TESTS`: Malicious filenames and error strings (`<img src=x onerror=...>`, `<svg onload=...>`, `javascript:alert(1)`), `__proto__`/`constructor`/`prototype` JSON keys, ReDoS/interior null-byte payloads, and secret/Basic-auth redaction in logs, history, and Markdown export.
- `M-LIFECYCLE-ASYNC-TESTS`: Concurrent sync re-entrancy guards, post-`onunload()` async completions, auto-sync timer teardown and rescheduling, view re-render races, and target-change state resets.
- `M-OBSIDIAN-LINTER-TESTS`: Keep `tests/obsidian_linter.test.ts` and `tests/setup.test.ts` updated whenever new UI literals, settings controls, commands, Obsidian APIs, or manifest/package metadata rules are introduced.
