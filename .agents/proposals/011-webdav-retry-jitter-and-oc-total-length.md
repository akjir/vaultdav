# Proposal 011: WebDAV Retry Jitter, Retry-After, 502 Handling, and OC-Total-Length

- **Status:** Implemented
- **Date:** 2026-12-09
- **Scope:** `src/webdav/client.ts`, `tests/client.test.ts`

## 1. Objective
Reverse proxies in front of Nextcloud frequently emit `502 Bad Gateway` during brief upstream restarts and include `Retry-After` headers on `429 Too Many Requests` and `503 Service Unavailable`. Fixed exponential backoff across concurrent transfer workers can trigger synchronized retry bursts, and chunked uploads currently omit Nextcloud's `OC-Total-Length` integrity and quota header. This proposal hardens `WebDavClient` retry scheduling and Nextcloud chunked upload validation with zero external dependencies.

## 2. Technical Design

### 2.1. Retryable Status Codes, `Retry-After` Parsing, and Backoff Jitter (`src/webdav/client.ts`)
- Define sorted module-top-level constants in `src/webdav/client.ts`:
  - `MAX_RETRY_AFTER_HEADER_LENGTH: number = 128`
  - `MAX_RETRY_AFTER_MS: number = 60000`
  - `RETRY_AFTER_HTTP_DATE_REGEX: RegExp = /^(?:[A-Za-z]{3,9}, +\d{1,2}[- ][A-Za-z]{3}[- ]\d{2,4} +\d{2}:\d{2}:\d{2} +(?:GMT|UTC)|[A-Za-z]{3} +[A-Za-z]{3} +\d{1,2} +\d{2}:\d{2}:\d{2} +\d{4})$/i`
  - `RETRY_AFTER_SECONDS_REGEX: RegExp = /^\d+$/`
  - `RETRY_JITTER_MIN: number = 0.75`
  - `RETRY_JITTER_SPAN: number = 0.5`
- Add `502` to the module-top-level `RETRYABLE_STATUS_CODES` set (`423`, `425`, `429`, `502`, `503`, `504`).
  - Add a `502` branch in `WebDavClient.formatStatusError()` returning ``new Error(`WebDAV ${method} ${displayPath} failed (502 Bad Gateway)`)``.
  - Keep `options.retryOnTimeout === false` (used on `uploadFileChunked()` `MOVE /.file`) scoped strictly to client timeouts (`timed out after`) and `504 Gateway Timeout`, so `502` follows standard `RETRYABLE_STATUS_CODES` retry limits (`DEFAULT_MAX_RETRIES = 3`, i.e., `4` total attempts) and never resolves to `null` in `statRemote()`.
- Add `public parseRetryAfterMs(headers: Record<string, string> | null | undefined, nowMs: number = Date.now()): number | null` on `WebDavClient` (placed alphabetically):
  - Read the `retry-after` header case-insensitively via `this.extractHeaderValue(headers, "retry-after")`.
  - Return `null` immediately when the trimmed value from `extractHeaderValue()` is empty, exceeds `MAX_RETRY_AFTER_HEADER_LENGTH` (`128`), or contains embedded control characters (`util.hasControlChars(raw)`, for example `"5\0"` or `"5\r\nX-Injected: 1"`).
  - Integer seconds branch: when `RETRY_AFTER_SECONDS_REGEX.test(raw)` matches, compute `const seconds: number = Number(raw)` and `const delayMs: number = seconds * 1000`. If `!Number.isFinite(seconds)` or `!Number.isFinite(delayMs)`, return `MAX_RETRY_AFTER_MS`; otherwise return `Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.round(delayMs)))`.
  - HTTP-date branch: only when `RETRY_AFTER_HTTP_DATE_REGEX.test(raw)` matches (preventing V8 `Date.parse()` from misparsing malformed numeric strings such as `"-5"`, `"12.5"`, or `"2030.1"`), normalize ANSI C `asctime()` timestamps to UTC by appending `" GMT"` when `raw.toUpperCase()` ends with neither `" GMT"` nor `" UTC"`, then parse with `Date.parse(dateInput)`.
    - If `!Number.isFinite(parsedDateMs)`, return `null`.
    - Compute `const safeNowMs: number = Number.isFinite(nowMs) ? nowMs : Date.now()` and `const deltaMs: number = parsedDateMs - safeNowMs`.
    - If `!Number.isFinite(deltaMs)`, return `null`; otherwise return `Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.round(deltaMs)))` (past timestamps clamp to `0`).
  - Return `null` for all other unparseable values.
- Add `public computeRetryDelayMs(attempt: number, headers?: Record<string, string> | null, nowMs: number = Date.now()): number` on `WebDavClient` (placed alphabetically):
  - Validate `attempt`: `const safeAttempt: number = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0`.
  - Base exponential delay: `const rawBaseDelay: number = this.retryBaseMs > 0 ? this.retryBaseMs * Math.pow(2, safeAttempt) : 0`.
  - Bounded multiplicative jitter (`[0.75, 1.25)`): when `rawBaseDelay > 0`, compute `const multiplier: number = RETRY_JITTER_MIN + Math.random() * RETRY_JITTER_SPAN` and `const rawJittered: number = rawBaseDelay * multiplier`. Guard with `Number.isFinite(rawJittered)`, rounding to integer milliseconds and clamping to `[0, MAX_RETRY_AFTER_MS]` (overflow falls back to `MAX_RETRY_AFTER_MS`). When `this.retryBaseMs === 0`, `jitteredDelay` is `0`.
  - Parse `const retryAfterMs: number | null = this.parseRetryAfterMs(headers, nowMs)`.
  - Return `retryAfterMs !== null ? Math.min(MAX_RETRY_AFTER_MS, Math.max(jitteredDelay, retryAfterMs)) : jitteredDelay`.
    - Thus `retryBaseMs = 0` stays instantaneous (`0` ms) when no valid `Retry-After` header is present, while an explicit `Retry-After` header is still honored cleanly for deterministic tests and runtime backoff.
- Integrate `computeRetryDelayMs()` into both retry branches of `WebDavClient.requestWithRetry()`:
  - HTTP retryable status branch: `const waitMs: number = this.computeRetryDelayMs(attempt, response.headers);` followed by `log.debug(...)` and `await util.delay(waitMs)`.
  - Caught request error branch: `const waitMs: number = this.computeRetryDelayMs(attempt);` followed by `log.debug(...)` and `await util.delay(waitMs)`.

### 2.2. `OC-Total-Length` Header on Chunked Uploads (`src/webdav/client.ts`)
- In `WebDavClient.uploadFileChunked()`, move `const totalBytes: number = content.byteLength;` above the `MKCOL` call (it is currently declared after `MKCOL`), and derive `const totalLengthHeader: string = String(totalBytes);` (including `"0"` for zero-byte payloads).
- Include `"OC-Total-Length": totalLengthHeader` in the request headers for all three chunked upload phases:
  - Staging collection creation (`MKCOL` on `transferDirUrl`).
  - Each chunk upload (`PUT` on `${transferDirUrl}/${paddedIndex}`).
  - Final assembly (`MOVE` on `${transferDirUrl}/.file`, alongside `Destination`, `Overwrite: "T"`, and `"X-OC-Mtime"`).
- Error-path invariant: Nextcloud checks user storage quota immediately on `MKCOL` (returning `507 Insufficient Storage` before any chunk bytes are transmitted) and validates assembled size on `MOVE`. Because `MKCOL` executes before the cleanup `try/catch` block, a `507` (or any non-`201`/non-`405` status) on `MKCOL` throws `this.formatStatusError("MKCOL", normalizedPath, mkcolResp.status)` immediately without issuing any chunk `PUT`, `MOVE`, or `DELETE` cleanup requests.

### 2.3. Compatibility, Security, and Scope Constraints
- Uses Obsidian `requestUrl` exclusively (`isDesktopOnly: false`, Desktop/Android/iOS compatible) with zero external dependencies and no `src/types.ts`, `VaultDavSettings`, UI string, or `Vault#configDir` changes (no `ui/sentence-case`, `minAppVersion`, or `tests/obsidian_linter.test.ts` impact).
- Uses only module-top-level `RegExp`/`Set` constants with strictly linear regexes and zero regex lookbehinds (iOS WebKit compatible), plus `MAX_RETRY_AFTER_HEADER_LENGTH` and `Number.isFinite()` numeric guards.
- Preserves secret-redaction and log hygiene: never logs raw `Retry-After` header text or credentials (logs only integer `waitMs`), and preserves all `resolveScopedPath()`, `MAX_CHUNKED_FILE_SIZE_BYTES`, and `Vault#configDir` exclusion checks before `MKCOL`.

## 3. Verification Plan
- `tests/client.test.ts`:
  - Retries transient `502 Bad Gateway` responses up to `DEFAULT_MAX_RETRIES` (`4` total attempts), formats `WebDAV <METHOD> <path> failed (502 Bad Gateway)` when retries are exhausted, and verifies persistent `502` throws in `statRemote()` and `walkRemote()` rather than returning `null`.
  - Unit-tests `parseRetryAfterMs()` directly for: case-insensitive `Retry-After` headers, integer seconds (`"0"`, `"12"`, oversized `"120"` clamped to `60000`), RFC 9110 HTTP-date formats (IMF-fixdate, RFC 850, and `asctime()` normalized to GMT), past HTTP-dates clamped to `0`, future HTTP-dates clamped to `60000`, non-finite `nowMs` fallback, and `null` returns for absent, empty, negative (`"-5"`), fractional (`"12.5"`, `"2030.1"`), embedded control-character (`"5\0"`, `"5\r\nX-Injected: 1"`), oversized (`> 128` chars), and unparseable values.
  - Verifies `requestWithRetry()` honors integer and HTTP-date `Retry-After` values on `429`/`503` responses (spying on `util.delay`) and clamps oversized delays to `MAX_RETRY_AFTER_MS`.
  - Verifies `computeRetryDelayMs()` applies bounded multiplicative jitter in `[0.75, 1.25)` (deterministic via `Math.random` spy), rounds to integer milliseconds, caps extreme `attempt`/`retryBaseMs` values at `MAX_RETRY_AFTER_MS`, keeps `retryBaseMs = 0` at `0` ms when no `Retry-After` header is present, and applies jittered delays on both HTTP-status retries and caught request-error retries.
  - Verifies `uploadFileChunked()` sends `"OC-Total-Length": String(content.byteLength)` on `MKCOL`, every chunk `PUT`, and assembly `MOVE` (including zero-byte payloads), and aborts immediately on `507 Insufficient Storage` during `MKCOL` with zero `PUT`, `MOVE`, or `DELETE` requests.

## 4. Implementation Steps
1. Add `502` to `RETRYABLE_STATUS_CODES`, add the `502 Bad Gateway` branch to `formatStatusError()`, and add the sorted top-level constants (`MAX_RETRY_AFTER_HEADER_LENGTH`, `MAX_RETRY_AFTER_MS`, `RETRY_AFTER_HTTP_DATE_REGEX`, `RETRY_AFTER_SECONDS_REGEX`, `RETRY_JITTER_MIN`, `RETRY_JITTER_SPAN`) in `src/webdav/client.ts`.
2. Add alphabetically sorted `public computeRetryDelayMs()` and `public parseRetryAfterMs()` methods to `WebDavClient` and integrate `this.computeRetryDelayMs()` into both the HTTP-status and caught-error retry branches of `requestWithRetry()`.
3. Move `totalBytes` declaration before `MKCOL` in `uploadFileChunked()` and add `"OC-Total-Length": String(totalBytes)` to the `MKCOL`, chunk `PUT`, and assembly `MOVE` request headers.
4. Add unit tests in `tests/client.test.ts` covering all Section 3 cases and run `scripts/verify.sh` (mechanical rules, `typecheck`, `test`, and `build`).
