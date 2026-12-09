# Proposal 015: Non-Mutating Connection Test Probe

- **Status:** Draft
- **Date:** 2026-12-09
- **Scope:** `src/types.ts`, `src/webdav/client.ts`, `src/main.ts`, `tests/client.test.ts`, `tests/main.test.ts`, `tests/obsidian_linter.test.ts`

## 1. Objective
`WebDavClient.checkConnection()` currently calls `ensureRemoteBaseDir()`, which executes `MKCOL` and creates directories on Nextcloud as a side effect of clicking **Test connection**. If a user has a typo in **Remote base directory**, testing the connection silently creates an unwanted folder on their Nextcloud server. This proposal makes connection testing read-only using `PROPFIND` probes and reports clearly whether the target folder already exists or will be created on first sync.

## 2. Technical Design

### 2.1. Structured Connection Check Result (`src/types.ts`, `src/webdav/client.ts`)
- Define `ConnectionCheckResult` in `src/types.ts`:
  ```typescript
  export interface ConnectionCheckResult {
      baseDirExists: boolean;
      ok: boolean;
      reason?: string;
  }
  ```
- Add `public async probeConnection(): Promise<ConnectionCheckResult>` to `WebDavClient`:
  1. Validate `remoteBaseDir` via `assertValidRemoteBaseDir()`.
  2. Send `PROPFIND` (`Depth: 0`) to `this.userRootUrl + "/"` to verify server reachability, TLS, and Nextcloud Basic Auth credentials without mutating remote state.
     - If HTTP `401`/`403` or non-207/200, throw `formatStatusError("PROPFIND", "/", response.status)`.
  3. Send `PROPFIND` (`Depth: 0`) to the resolved `remoteBaseDir` URL:
     - If HTTP `207`/`200`: parse via `parseSingleStat()`. If it is a directory, return `{ baseDirExists: true, ok: true }`. If it is a file, throw an error (`remote path is not a directory`).
     - If HTTP `404`: return `{ baseDirExists: false, ok: true }` (credentials and Nextcloud DAV root work; the target folder will be created automatically on the first sync).
     - Otherwise throw `formatStatusError(...)`.
- Keep `checkConnection(): Promise<boolean>` delegating to `(await this.probeConnection()).ok` for backward compatibility.

### 2.2. User Notification Messages (`src/main.ts`)
- In `VaultDavPlugin.testConnection()`, call `await client.probeConnection()`:
  - When `ok && baseDirExists`: `log.notify("Connection to Nextcloud WebDAV succeeded.");`
  - When `ok && !baseDirExists`: `log.notify("Connection succeeded. Remote base directory will be created on first sync.");`
  - When `!ok`: `log.notify("Connection failed: remote folder could not be verified.");`
- All notification strings use strict Obsidian Sentence case.

### 2.3. Compatibility Constraints
- Executes exclusively via Obsidian `requestUrl` (`isDesktopOnly: false`).
- Zero `MKCOL` or write calls during `testConnection()`.

## 3. Verification Plan
- `tests/client.test.ts`:
  - Verifies `probeConnection()` issues only `PROPFIND` requests (never `MKCOL`).
  - Returns `{ baseDirExists: true, ok: true }` when root and base directory exist as collections.
  - Returns `{ baseDirExists: false, ok: true }` when root succeeds and base directory returns `404`.
  - Throws on `401` at user root or when base directory resolves to a file instead of a directory.
- `tests/main.test.ts`:
  - Verifies `testConnection()` displays the appropriate Sentence case notice for existing vs missing-yet-valid remote base directory.
- `tests/obsidian_linter.test.ts`:
  - Verifies new notice text passes Sentence case validation.

## 4. Implementation Steps
1. Add `ConnectionCheckResult` to `src/types.ts`.
2. Implement `probeConnection()` in `src/webdav/client.ts` and delegate `checkConnection()` to it.
3. Update `VaultDavPlugin.testConnection()` in `src/main.ts` to report `baseDirExists` clearly.
4. Add unit tests in `tests/client.test.ts` and `tests/main.test.ts` and run full verification.
