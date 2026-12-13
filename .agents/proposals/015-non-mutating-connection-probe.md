# Proposal 015: Non-Mutating Connection Test Probe

- **Status:** Implemented
- **Date:** 2026-12-09
- **Scope:** `src/types.ts`, `src/webdav/client.ts`, `src/main.ts`, `tests/client.test.ts`, `tests/main.test.ts`, `tests/obsidian_linter.test.ts`

## 1. Objective
`WebDavClient.checkConnection()` currently calls `ensureRemoteBaseDir()`, which executes `MKCOL` and creates directories on Nextcloud as a side effect of clicking **Test connection** or running the **Test Nextcloud WebDAV connection** command. If a user has a typo in **Remote base directory**, testing the connection silently creates an unwanted folder on their Nextcloud server. This proposal replaces that mutating check with a read-only `PROPFIND` probe (`probeConnection()`) that verifies credentials and the Nextcloud DAV root without writing to the server, while reporting clearly whether the target folder already exists or will be created on first sync.

## 2. Technical Design

### 2.1. Structured Connection Check Result and Read-Only Probe (`src/types.ts`, `src/webdav/client.ts`)
- Define `ConnectionCheckResult` in `src/types.ts` (alphabetical declaration and field order; zero imports):
  ```typescript
  export interface ConnectionCheckResult {
      baseDirExists: boolean;
      ok: boolean;
      reason?: string;
  }
  ```
- Add `public async probeConnection(signal?: AbortSignal): Promise<ConnectionCheckResult>` to `WebDavClient` (in alphabetical method order):
  1. Call `util.throwIfAborted(signal)` at entry so pre-aborted callers fail immediately with `SyncCancelledError` and zero network requests.
  2. Validate and normalize `remoteBaseDir` via `const normalizedBaseDir: string = this.assertValidRemoteBaseDir();` (rejecting empty, traversal, and excluded paths with zero network requests).
  3. **Probe Nextcloud user files root (Step 1 HTTP request):**
     - Call ``this.requestWithRetry({ body: buildPropfindBody(), contentType: XML_CONTENT_TYPE, depth: "0", method: "PROPFIND", path: "/", signal }, true, `${this.userRootUrl}/`)``.
     - Immediately call `util.throwIfAborted(signal)` before inspecting the response or parsing XML.
     - If `rootResp.status !== 207 && rootResp.status !== 200` (including `401`, `403`, `404`, `500`, or exhausted retryable statuses), throw `this.formatStatusError("PROPFIND", "/", rootResp.status)`.
     - Parse the response via `const rootStat: RemoteItem | null = parseSingleStat(rootResp.text, this.settings.username, "", "")` so empty bodies, HTML login/captive-portal pages, malformed XML, or DTD payloads throw `Invalid WebDAV XML response: ...`.
     - If `rootStat === null || !rootStat.isDirectory`, return `{ baseDirExists: false, ok: false, reason: "Nextcloud user files root could not be verified." }` immediately without issuing the second request.
  4. **Probe resolved `remoteBaseDir` (Step 2 HTTP request):**
     - Compute `const targetUrl: string = this.buildResourceUrl("", true);` and call `this.requestWithRetry({ body: buildPropfindBody(), contentType: XML_CONTENT_TYPE, depth: "0", method: "PROPFIND", path: normalizedBaseDir, signal }, true, targetUrl)`.
     - Immediately call `util.throwIfAborted(signal)` before inspecting the response or parsing XML.
     - If `baseResp.status === 404`, return `{ baseDirExists: false, ok: true }` (server, TLS, credentials, and Nextcloud user DAV root are valid; `ensureRemoteBaseDir()` will create the target folder on first sync).
     - If `baseResp.status !== 207 && baseResp.status !== 200`, throw `this.formatStatusError("PROPFIND", normalizedBaseDir, baseResp.status)`.
     - Parse via `const baseStat: RemoteItem | null = parseSingleStat(baseResp.text, this.settings.username, "", normalizedBaseDir)` (throwing on invalid XML/HTML/empty body).
     - If `baseStat === null`, return `{ baseDirExists: false, ok: false, reason: "remote folder could not be verified." }`.
     - If `!baseStat.isDirectory`, throw ``new Error(`WebDAV PROPFIND ${normalizedBaseDir} failed (remote path is not a directory)`)`` (matching `ensureRemoteBaseDir()`).
     - Otherwise (`baseStat.isDirectory === true`), return `{ baseDirExists: true, ok: true }`.
- Keep `public async checkConnection(signal?: AbortSignal): Promise<boolean>` delegating to `return (await this.probeConnection(signal)).ok;` for backward compatibility and `AbortSignal` propagation.
- Preserve `ensureRemoteBaseDir(signal?: AbortSignal)` unchanged so `SyncEngine.runSync()` and `SyncEngine.runTargetedSync()` still create missing remote base directory levels on first sync (including multi-level ancestor validation).

### 2.2. User Notification Messages (`src/main.ts`)
- Preserve `VaultDavPlugin.testConnection(): Promise<boolean>` signature, pre-flight configuration/secret checks, and `catch` error handling (with automatic secret redaction via `log.error` and `log.notify`).
- Replace `await client.checkConnection()` with `const result: ConnectionCheckResult = await client.probeConnection();`:
  - When `result.ok && result.baseDirExists`: emit `log.notify("Connection to Nextcloud WebDAV succeeded.");` and return `true`.
  - When `result.ok && !result.baseDirExists`: emit `log.notify("Connection succeeded; remote base directory will be created on first sync.");` and return `true`.
  - When `!result.ok`: compute `const reason: string = (result.reason ?? "").trim();`; if `reason !== ""`, emit ``log.notify(`Connection failed: ${reason}`)``; otherwise emit `log.notify("Connection failed: remote folder could not be verified.");`, and return `false`.
- All static `log.notify("...")` literals and `reason` strings conform to strict Obsidian Sentence case (`ui/sentence-case` and `tests/obsidian_linter.test.ts`), avoiding mid-string capitalized words after periods.

### 2.3. Compatibility Constraints
- Executes exclusively via Obsidian `requestUrl` through `WebDavClient.requestWithRetry()` (`isDesktopOnly: false`, zero new dependencies, zero `VaultDavSettings` or `manifest.json` changes).
- Issues at most two read-only `PROPFIND` (`Depth: 0`) requests during `probeConnection()` / `testConnection()` and zero mutating calls (`MKCOL`, `PUT`, `MOVE`, or `DELETE`).
- Credentials remain sourced exclusively from Obsidian `SecretStorage`; error and reason messages never include raw passwords or `Authorization` headers (`log.notify` and `log.error` redact sensitive text).

## 3. Verification Plan
- `tests/client.test.ts`:
  - Verifies `probeConnection()` issues only `PROPFIND` (`Depth: 0`) requests to `${userRootUrl}/` and `${baseUrl}/` (never `MKCOL` or any write method).
  - Returns `{ baseDirExists: true, ok: true }` when both the user root and `remoteBaseDir` exist as collections (including multi-level and subpath/encoded URLs).
  - Returns `{ baseDirExists: false, ok: true }` when the user root returns a valid collection and `remoteBaseDir` returns `404`.
  - Throws `formatStatusError("PROPFIND", "/", status)` on non-`207`/`200` at the user root (such as `401`, `403`, or `404`) without sending a second request, and throws `formatStatusError("PROPFIND", normalizedBaseDir, status)` on non-`207`/`200`/`404` at `remoteBaseDir`.
  - Rejects non-WebDAV / HTML `200 OK` or empty XML responses at either the user root or `remoteBaseDir` (no false positive when root returns `200` HTML and `remoteBaseDir` returns `404`).
  - Returns `{ baseDirExists: false, ok: false, reason: "Nextcloud user files root could not be verified." }` when user root XML lacks a matching self collection (stopping before the second request), and `{ baseDirExists: false, ok: false, reason: "remote folder could not be verified." }` when `remoteBaseDir` XML lacks a matching entry.
  - Throws `WebDAV PROPFIND <normalizedBaseDir> failed (remote path is not a directory)` when `remoteBaseDir` resolves to a file instead of a directory.
  - Rejects empty, traversal, or excluded `remoteBaseDir` with zero requests, propagates pre-aborted and mid-flight `AbortSignal` as `SyncCancelledError` (before and after each `PROPFIND`), and verifies `checkConnection(signal)` delegates to `(await probeConnection(signal)).ok`.
- `tests/main.test.ts`:
  - Updates the existing `testConnection()` test spies from `WebDavClient.prototype.checkConnection` to `WebDavClient.prototype.probeConnection`.
  - Verifies `testConnection()` returns `true` and notifies `"Connection to Nextcloud WebDAV succeeded."` for `{ baseDirExists: true, ok: true }`, returns `true` and notifies `"Connection succeeded; remote base directory will be created on first sync."` for `{ baseDirExists: false, ok: true }`, returns `false` and notifies `"Connection failed: <reason>"` for `{ baseDirExists: false, ok: false, reason }` and `"Connection failed: remote folder could not be verified."` when `reason` is omitted, and preserves pre-flight checks, fallback `remoteBaseDir`, and caught-error handling.
- `tests/obsidian_linter.test.ts`:
  - Asserts `extractedLiterals` contains `"Connection succeeded; remote base directory will be created on first sync."` and verifies all `log.notify("...")` literals pass `isSentenceCase()` (`ui/sentence-case`).

## 4. Implementation Steps
1. Add `ConnectionCheckResult` (alphabetical order) to `src/types.ts`.
2. Implement `probeConnection(signal?: AbortSignal)` in `src/webdav/client.ts` (alphabetical order) and delegate `checkConnection(signal?: AbortSignal)` to `(await this.probeConnection(signal)).ok`.
3. Update `VaultDavPlugin.testConnection()` in `src/main.ts` to call `client.probeConnection()` and emit Sentence-case notices for existing, missing, and unverified remote folders.
4. Update and expand unit tests in `tests/client.test.ts`, `tests/main.test.ts`, and `tests/obsidian_linter.test.ts`, update `AGENTS.md` (`src/types.ts` and `src/webdav/client.ts` summaries) and `CHANGELOG.md` (`[Unreleased]`), and run `scripts/verify.sh` and `scripts/verify.sh --eslint`.
