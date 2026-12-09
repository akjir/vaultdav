# Proposal 011: WebDAV Retry Jitter, Retry-After, 502 Handling, and OC-Total-Length

- **Status:** Draft
- **Date:** 2026-12-09
- **Scope:** `src/webdav/client.ts`, `tests/client.test.ts`

## 1. Objective
Reverse proxies in front of Nextcloud frequently emit `502 Bad Gateway` during brief upstream restarts and include `Retry-After` headers on `429 Too Many Requests` and `503 Service Unavailable`. In addition, fixed exponential backoff across concurrent transfer workers can trigger synchronized retry bursts, and chunked uploads currently omit Nextcloud's `OC-Total-Length` integrity and quota header. This proposal hardens `WebDavClient` retry scheduling and Nextcloud chunked upload validation with zero external dependencies.

## 2. Technical Design

### 2.1. Retryable Status Codes and `Retry-After` Parsing (`src/webdav/client.ts`)
- Add `502` to the top-level `RETRYABLE_STATUS_CODES` set (`423`, `425`, `429`, `502`, `503`, `504`) and add a `502 Bad Gateway` branch in `formatStatusError()`.
- Add a helper `parseRetryAfterMs(headers: Record<string, string> | null | undefined, nowMs: number): number | null`:
  - Read the `retry-after` header case-insensitively via `extractHeaderValue()`.
  - Support both non-negative integer seconds (`^\d+$` via top-level `RETRY_AFTER_SECONDS_REGEX`) and HTTP-date values (`Date.parse()`).
  - Clamp parsed delays to `[0, MAX_RETRY_AFTER_MS]` (`60000` ms) using `Number.isFinite()`.
- Add a helper `computeRetryDelayMs(attempt: number, headers?: Record<string, string>): number`:
  - Base delay: `this.retryBaseMs * Math.pow(2, attempt)`.
  - Apply deterministic-bound full or equal jitter (`0.75` to `1.25` multiplier when `this.retryBaseMs > 0`) so concurrent workers do not retry simultaneously.
  - When `parseRetryAfterMs()` returns a valid delay, use `Math.max(jitteredDelay, retryAfterMs)` capped at `MAX_RETRY_AFTER_MS`.

### 2.2. `OC-Total-Length` Header on Chunked Uploads (`src/webdav/client.ts`)
- In `uploadFileChunked()`, include `"OC-Total-Length": String(totalBytes)` in headers for:
  - Staging collection creation (`MKCOL` on `transferDirUrl`).
  - Each chunk upload (`PUT` on `${transferDirUrl}/${paddedIndex}`).
  - Final assembly (`MOVE` on `${transferDirUrl}/.file`).
- Nextcloud validates user storage quota immediately on `MKCOL` (returning `507 Insufficient Storage` before transmitting chunks) and verifies assembled byte length on `MOVE`.

### 2.3. Compatibility Constraints
- Uses Obsidian `requestUrl` exclusively (`isDesktopOnly: false`, Desktop/Android/iOS compatible).
- Uses only module top-level `RegExp`/`Set` constants and `Number.isFinite()` numeric guards.

## 3. Verification Plan
- `tests/client.test.ts`:
  - Retries `502 Bad Gateway` and formats `502 Bad Gateway` errors when retries are exhausted.
  - Honors numeric `Retry-After` seconds and HTTP-date `Retry-After` values on `429`/`503` responses, and clamps oversized `Retry-After` values to `MAX_RETRY_AFTER_MS`.
  - Applies bounded jitter to exponential backoff delays while keeping `retryBaseMs = 0` instantaneous for unit tests.
  - Verifies `OC-Total-Length` matches `content.byteLength` on `MKCOL`, chunk `PUT`, and assembly `MOVE` requests in `uploadFileChunked()`, and aborts cleanly on `507` during `MKCOL`.

## 4. Implementation Steps
1. Add `502` to `RETRYABLE_STATUS_CODES`, `formatStatusError()`, and define `MAX_RETRY_AFTER_MS` and `RETRY_AFTER_SECONDS_REGEX` at top level in `src/webdav/client.ts`.
2. Implement `parseRetryAfterMs()` and `computeRetryDelayMs()` and integrate them into `requestWithRetry()`.
3. Add `"OC-Total-Length": String(totalBytes)` to `MKCOL`, `PUT`, and `MOVE` requests in `uploadFileChunked()`.
4. Add unit tests in `tests/client.test.ts` and run `npm run typecheck`, `npm test`, and `npm run build`.
