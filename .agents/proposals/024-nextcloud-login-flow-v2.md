# Proposal 024: Nextcloud Login Flow v2 Authentication

- **Status:** Implemented
- **Date:** 2026-12-13
- **Scope:** `src/types.ts`, `src/log.ts`, `src/settings_store.ts`, `src/webdav/targets/nextcloud.ts`, `src/webdav/targets/webdav.ts`, `src/webdav/targets/nextcloud_login_flow.ts`, `src/settings.ts`, `src/main.ts`, `AGENTS.md`, `README.md`, `CHANGELOG.md`, `tests/login_flow.test.ts`, `tests/targets.test.ts`, `tests/log.test.ts`, `tests/settings.test.ts`, `tests/main.test.ts`, `tests/obsidian_linter.test.ts`

## 1. Objective
Setting up VaultDAV currently requires users to manually open Nextcloud security settings, create an app password, copy it into Obsidian SecretStorage, and enter their server URL and username separately. This proposal implements Nextcloud Login Flow v2 (`POST /index.php/login/v2`) using Obsidian `requestUrl` so users can enter their server URL, authenticate in their browser, and store the resulting app password directly in Obsidian SecretStorage with zero plaintext persistence.

## 2. Technical Design

### 2.1. Types and Capability Flag (`src/types.ts`, `src/webdav/targets/nextcloud.ts`, `src/webdav/targets/webdav.ts`)
- Add strict interfaces to `src/types.ts` (alphabetically between `NetworkInformationLike` and `ProgressReporter`, with alphabetical fields):
  ```typescript
  export interface NextcloudLoginFlowCredentials {
      appPassword: string;
      loginName: string;
      server: string;
  }

  export interface NextcloudLoginFlowInit {
      loginUrl: string;
      pollEndpoint: string;
      pollToken: string;
  }
  ```
- Extend `WebDavTargetCapabilities` in `src/types.ts` with `readonly supportsLoginFlowV2: boolean;` (alphabetically between `requiresUsernameInUrl` and `supportsMtimeHeader`).
- Set `supportsLoginFlowV2: true` in `NEXTCLOUD_CAPABILITIES` (`src/webdav/targets/nextcloud.ts`) and `supportsLoginFlowV2: false` in `STANDARD_WEBDAV_CAPABILITIES` (`src/webdav/targets/webdav.ts`), both alphabetically between `requiresUsernameInUrl` and `supportsMtimeHeader`.
- Do not add an `appPassword` property to `VaultDavSettings` (keep `appPasswordSecret: string` only).
- Keep the runtime import graph acyclic: `src/webdav/targets/nextcloud.ts`, `src/webdav/targets/webdav.ts`, and `src/webdav/targets/registry.ts` must never import `src/webdav/targets/nextcloud_login_flow.ts`.

### 2.2. Login Flow v2 Client (`src/webdav/targets/nextcloud_login_flow.ts`, `src/log.ts`)
- Implement `src/webdav/targets/nextcloud_login_flow.ts` (Nextcloud-only module under `src/webdav/targets/`) using Obsidian `requestUrl` exclusively (zero external dependencies, zero `Authorization` headers, `throw: false` on every request).
- Export explicit bounded constants (top-level `UPPER_SNAKE_CASE`, sorted alphabetically):
  - `LOGIN_FLOW_POLL_INTERVAL_MS: number = 2_000`
  - `LOGIN_FLOW_REQUEST_TIMEOUT_MS: number = 30_000`
  - `MAX_LOGIN_FLOW_PASSWORD_LENGTH: number = 4_096`
  - `MAX_LOGIN_FLOW_POLL_ATTEMPTS: number = 300`
  - `MAX_LOGIN_FLOW_POLL_DURATION_MS: number = 300_000`
  - `MAX_LOGIN_FLOW_RESPONSE_CHARS: number = 65_536`
  - `MAX_LOGIN_FLOW_TOKEN_LENGTH: number = 4_096`
  - `MAX_LOGIN_FLOW_TRANSIENT_ERRORS: number = 5`
  - `MAX_LOGIN_FLOW_URL_LENGTH: number = 4_096`
  - `MAX_LOGIN_FLOW_USERNAME_LENGTH: number = 1_024`
- Define private top-level constants (sorted alphabetically): `HTTP_OR_HTTPS_PROTOCOL_REGEX: RegExp = /^https?:\/\//i`, `LOGIN_FLOW_USER_AGENT: string = "VaultDAV"` (static label for Nextcloud's device entry; never read `navigator.userAgent`), `MOCK_REQUEST_URL_ERROR: string = "requestUrl must be mocked"`, `PLACEHOLDER_DAV_SUFFIX: string = "/remote.php/dav/files/user"`, `POLL_RETRYABLE_STATUS_CODES: ReadonlySet<number> = new Set<number>([408, 425, 429, 502, 503, 504])`, and `WHITESPACE_CHAR_REGEX: RegExp = /\s/`.
- **Shared request execution helper:**
  - Call `util.throwIfAborted(signal)` before invoking `requestUrl(param)`.
  - Attach `void reqPromise.catch(() => undefined)` before racing, and re-check `signal?.aborted === true` immediately after starting `requestUrl(param)`.
  - Race `reqPromise` against `window.setTimeout` (rejecting with `new WebDavTimeoutError("Nextcloud sign-in request timed out.")`) and `signal` `abort` listener (rejecting with `new SyncCancelledError()`). Clear the timer via `window.clearTimeout` and remove the `abort` listener in `finally`.
- **Shared JSON parsing helper:**
  - Do not read `response.json` (typed `any` in `obsidian` and throws on malformed bodies).
  - Verify `typeof response.text === "string"`, check `response.text.length <= MAX_LOGIN_FLOW_RESPONSE_CHARS` before `JSON.parse()` (throwing `new Error("Nextcloud sign-in response exceeded the maximum allowed size.")` when oversized), and parse inside `try/catch` (throwing `new Error("Nextcloud sign-in returned invalid JSON.")` without echoing raw text or parser snippets).
  - Narrow parsed objects via `typeof value === "object" && value !== null && !Array.isArray(value)`, reject own `__proto__`, `constructor`, or `prototype` keys (`Object.hasOwn`), and read expected fields strictly via `Object.hasOwn`.
- **Shared URL validation helper (`validateLoginFlowUrl`):**
  - Require `typeof raw === "string"`, `raw.length > 0`, `raw.length <= MAX_LOGIN_FLOW_URL_LENGTH`, `!util.hasControlChars(raw)`, `!raw.includes("\\")`, `!WHITESPACE_CHAR_REGEX.test(raw)`, and `HTTP_OR_HTTPS_PROTOCOL_REGEX.test(raw)` (rejects relative URLs, protocol-relative `//host`, `javascript:`, `data:`, `file:`, and `vbscript:`).
  - Parse via `new URL(raw)` without a base URL. Require `parsed.protocol === "http:" || parsed.protocol === "https:"`, `parsed.username === ""`, `parsed.password === ""`, `!hasEmbeddedUrlCredentials(raw)`, and no `@` inside the raw authority slice (blocks empty userinfo such as `https://@host`).
  - Require `parsed.hash === ""` (and no `#` in `raw`). When `allowQuery` is `false`, also require `parsed.search === ""` (and no `?` in `raw`).
  - Enforce **strict same-origin** (`parsed.origin.toLowerCase() === expectedOrigin.toLowerCase()`), which blocks cross-origin hosts, port mismatches, and `https:` to `http:` protocol downgrades. Return `raw` unchanged so encoded flow tokens are not altered.
- **Secret redaction (`src/log.ts` and `nextcloud_login_flow.ts`):**
  - Add `"polltoken"` to `SENSITIVE_LOG_KEYS_LOWER` in `src/log.ts` (alphabetically between `"password"` and `"proxy-authorization"`).
  - Because `redactSensitiveText()` only scrubs `Basic ...`, `Bearer ...`, and `scheme://userinfo@`, never interpolate `pollToken`, `appPassword`, `loginUrl`, or raw response bodies into error messages or logs.
  - When wrapping unexpected transport errors, construct a new `Error` without attaching the raw unredacted error as `cause`. Deduplicate non-empty known secrets (`pollToken`, `encodeURIComponent(pollToken)`, `appPassword`, `encodeURIComponent(appPassword)`, `loginUrl`), sort them by descending length, replace each occurrence using `text.split(secret).join("[REDACTED]")`, and then pass the string through `redactSensitiveText()`.
- **`initiateLoginFlow(serverUrl: string, signal?: AbortSignal): Promise<NextcloudLoginFlowInit>`:**
  - Call `util.throwIfAborted(signal)`.
  - Validate `typeof serverUrl === "string"` and `serverUrl.length <= MAX_LOGIN_FLOW_URL_LENGTH` (otherwise throw `new Error("Invalid Nextcloud server URL")`).
  - Derive `<instanceBase>` by calling `util.buildNextcloudWebDavBaseUrl(serverUrl, "user", "")` and stripping the trailing `PLACEHOLDER_DAV_SUFFIX` (`"/remote.php/dav/files/user"`). This reuses `util.normalizeServerUrl()` and matches `NEXTCLOUD_TARGET.resolveEndpoint()` identically (bare hosts default to `https://`; `http://` and `https://` only; rejects embedded credentials and query/hash; strips trailing slashes and `/remote.php/dav/files`, `/remote.php/dav`, or `/remote.php/webdav` on `/` or end-of-string boundaries).
  - Derive `expectedOrigin = new URL(instanceBase).origin`.
  - Send `POST ${instanceBase}/index.php/login/v2` via `requestUrl` with `headers: { Accept: "application/json", "Cache-Control": "no-cache", "User-Agent": LOGIN_FLOW_USER_AGENT }`, `throw: false`, and timeout `LOGIN_FLOW_REQUEST_TIMEOUT_MS`. If the request throws an unexpected error (not `SyncCancelledError`, `WebDavTimeoutError`, or `MOCK_REQUEST_URL_ERROR`), rethrow a new `Error` scrubbed via the secret-redaction helper without attaching raw `cause`.
  - Fail fast (no retry) when `response.status !== 200` with ``new Error(`Nextcloud sign-in initiation failed (HTTP ${response.status})`)``.
  - Parse JSON and validate `login` (`allowQuery: true`), `poll` (plain record without forbidden own keys), `poll.endpoint` (`allowQuery: false`), and `poll.token` (`typeof token === "string"`, `token.length > 0`, `token.length <= MAX_LOGIN_FLOW_TOKEN_LENGTH`, `!util.hasControlChars(token)`, `!WHITESPACE_CHAR_REGEX.test(token)`). Throw `new Error("Nextcloud sign-in returned an invalid response.")` on missing or malformed fields.
  - Return `{ loginUrl, pollEndpoint, pollToken }`.
- **`pollLoginFlow(init: NextcloudLoginFlowInit, signal?: AbortSignal): Promise<NextcloudLoginFlowCredentials>`:**
  - Call `util.throwIfAborted(signal)`.
  - Validate `init.pollEndpoint` (`allowQuery: false`, against its own parsed `origin` as `expectedOrigin`) and `init.pollToken` (same string/length/control-char/whitespace rules as initiation) so direct callers cannot bypass validation.
  - Track elapsed time monotonically from `Date.now()` (`elapsedMs += Math.max(0, now - lastNow)` when `Number.isFinite(now)`, guarding against backward clock steps) and iterate with a bounded `for (let attempt: number = 0; attempt < MAX_LOGIN_FLOW_POLL_ATTEMPTS; attempt += 1)` loop (never `while (true)`).
  - Maintain `consecutiveTransientErrors: number = 0`.
  - On each iteration:
    1. Call `util.throwIfAborted(signal)`. Refresh `elapsedMs` via the monotonic clock helper (so time elapsed during the prior `util.delay()` is counted before sending another request), then compute `remainingMs = MAX_LOGIN_FLOW_POLL_DURATION_MS - elapsedMs`. If `remainingMs <= 0`, throw `new WebDavTimeoutError("Nextcloud sign-in timed out.")`.
    2. Inside a `try/catch` scoped strictly to this network call (never wrapping steps 3–6), send `POST ${init.pollEndpoint}` with `contentType: "application/x-www-form-urlencoded"`, ``body: `token=${encodeURIComponent(init.pollToken)}` ``, `headers: { Accept: "application/json", "Cache-Control": "no-cache" }`, `throw: false`, and per-request timeout `Math.min(LOGIN_FLOW_REQUEST_TIMEOUT_MS, remainingMs)`. If this call throws `err`: rethrow `isSyncCancelledError(err) ? err : new SyncCancelledError()` when `isSyncCancelledError(err) || signal?.aborted === true`; rethrow immediately when `err instanceof Error && err.message.includes(MOCK_REQUEST_URL_ERROR)`; refresh `elapsedMs` / `remainingMs` and throw `new WebDavTimeoutError("Nextcloud sign-in timed out.")` if `remainingMs <= 0`; increment `consecutiveTransientErrors`; if `consecutiveTransientErrors > MAX_LOGIN_FLOW_TRANSIENT_ERRORS`, throw `new WebDavTimeoutError("Nextcloud sign-in timed out.")` when `isWebDavTimeoutError(err)` or ``new Error(`Nextcloud sign-in poll failed: ${sanitizedMessage}`)`` (using the explicit secret-scrubbing helper with no raw `cause`); otherwise wait `await util.delay(Math.min(LOGIN_FLOW_POLL_INTERVAL_MS, remainingMs), signal)` and `continue`.
    3. On HTTP `200` (outside the step 2 `try/catch`): parse JSON; verify `server`, `loginName`, and `appPassword` are own string properties. Validate `server` with `validateLoginFlowUrl(rawServer, expectedOrigin, false)` and `const server = sanitizeServerUrl(rawServer)` (non-empty and strict same-origin with `expectedOrigin`, preventing `https:` to `http:` downgrade or cross-origin redirect). Validate `rawLoginName.length <= MAX_LOGIN_FLOW_USERNAME_LENGTH` with `const loginName = sanitizeUsername(rawLoginName)` (non-empty). Validate `rawAppPassword.length <= MAX_LOGIN_FLOW_PASSWORD_LENGTH` with `const appPassword = sanitizeAppPassword(rawAppPassword)` (non-empty). Fail immediately (do not retry) on missing, non-string, oversized, malformed, or invalid `200` payloads with `new Error("Nextcloud sign-in returned invalid credentials.")` (or the JSON/size error from the parser). Return `{ appPassword, loginName, server }`.
    4. On HTTP `404`: set `consecutiveTransientErrors = 0`, refresh `elapsedMs` / `remainingMs`, break if `remainingMs <= 0`, and wait `await util.delay(Math.min(LOGIN_FLOW_POLL_INTERVAL_MS, remainingMs), signal)`.
    5. On a status in `POLL_RETRYABLE_STATUS_CODES` (`408`, `425`, `429`, `502`, `503`, `504`): refresh `elapsedMs` / `remainingMs`, break if `remainingMs <= 0`, increment `consecutiveTransientErrors`, throw ``new Error(`Nextcloud sign-in poll failed (HTTP ${response.status})`)`` if `consecutiveTransientErrors > MAX_LOGIN_FLOW_TRANSIENT_ERRORS`, else wait `await util.delay(Math.min(remainingMs, Math.min(MAX_RETRY_AFTER_MS, Math.max(LOGIN_FLOW_POLL_INTERVAL_MS, parseRetryAfterMs(response.headers) ?? LOGIN_FLOW_POLL_INTERVAL_MS))), signal)` (reusing `MAX_RETRY_AFTER_MS` and `parseRetryAfterMs` from `src/webdav/http.ts`).
    6. On any other HTTP status (including `3xx`, `400`, `401`, `403`, `405`, `410`, and `500`): fail immediately with ``new Error(`Nextcloud sign-in poll failed (HTTP ${response.status})`)``.
  - If the loop exits without resolving, throw `new WebDavTimeoutError("Nextcloud sign-in timed out.")`.

### 2.3. SecretStorage Persistence (`src/settings_store.ts`)
- Keep all `SecretStorage` reads, writes, and ID allocation inside `SettingsStore` (alphabetical methods):
  - `public hasSecretStorage(): boolean`: returns `this.getSecretStorage() !== null`.
  - Extract the existing `listSecrets()` + `DEFAULT_APP_PASSWORD_SECRET_ID`..`${DEFAULT_APP_PASSWORD_SECRET_ID}-${attempt}` (`attempt = 1..MAX_MIGRATION_SECRET_ATTEMPTS`, `1000`) probe from `resolveMigrationSecretId()` into a private helper shared with `storeAppPassword()`.
  - `public storeAppPassword(appPassword: string, existingSecretId: string): string | null`:
    1. Obtain `storage = this.getSecretStorage()`; return `null` if unavailable.
    2. Compute `sanitizedPassword = sanitizeAppPassword(appPassword)`; return `null` if empty.
    3. Compute `sanitizedExistingId = sanitizeSecretId(existingSecretId)`.
    4. If `sanitizedExistingId !== ""`, write `storage.setSecret(sanitizedExistingId, sanitizedPassword)` to replace the configured secret entry (reusing the existing ID).
    5. Otherwise, allocate the first unused candidate ID from `DEFAULT_APP_PASSWORD_SECRET_ID` (`vaultdav-app-password`) through `vaultdav-app-password-1000` that is absent from `listSecrets()` and returns `null`, `undefined`, or an empty sanitized string from `getSecret(candidate)` (if a candidate already holds `sanitizedPassword`, reuse it without rewriting). If all `1000` slots are occupied, log a warning without secrets and return `null`.
    6. After any `setSecret()` call, verify read-back via `storage.getSecret(secretId)` matching `sanitizeAppPassword(verified) === sanitizedPassword`. On mismatch or thrown error, log via `log.error` without leaking `sanitizedPassword` and return `null`.
    7. Return the resolved `secretId`. (Note: Obsidian's `SecretStorage` API exposes `getSecret`, `setSecret`, and `listSecrets` with no delete method, so callers cannot delete a freshly allocated slot if a later settings save fails.)

### 2.4. Plugin Lifecycle and Sign-In Orchestration (`src/main.ts`)
- Add private field `loginFlowController: AbortController | null = null` and alphabetical public methods on `VaultDavPlugin`:
  - `public cancelSignIn(): void`: grab and clear `this.loginFlowController`, and call `controller.abort()` if `!controller.signal.aborted`.
  - `public async signInWithNextcloud(externalSignal?: AbortSignal): Promise<boolean>`:
    1. Return `false` immediately if `this.isUnloaded || externalSignal?.aborted === true`.
    2. Return `false` if `!getWebDavTarget(this.getActiveTargetId()).capabilities.supportsLoginFlowV2`.
    3. If `!this.settingsStore.hasSecretStorage()`, call `log.notify("Obsidian 1.13.2 or newer is required for secure password storage.")` and return `false`.
    4. Compute `const serverUrl: string = sanitizeServerUrl(this.settings.url);`. If `serverUrl === ""`, call `log.notify("Enter a valid server URL first.")` and return `false`.
    5. Capture `const flowVersion: number = this.lifecycleVersion;` and call `this.cancelSignIn()` to abort any prior in-flight flow. Re-check `if (this.isUnloaded || this.lifecycleVersion !== flowVersion || externalSignal?.aborted === true)` and return `false` silently (guards against synchronous `abort` listeners on the prior flow). Create `const controller: AbortController = new AbortController();`, assign `this.loginFlowController = controller;`, and attach a `{ once: true }` `abort` listener on `externalSignal` (when provided) forwarding to `controller.abort()`.
    6. Await `const init: NextcloudLoginFlowInit = await initiateLoginFlow(serverUrl, controller.signal);`. Return `false` silently if `this.isUnloaded || this.lifecycleVersion !== flowVersion || controller.signal.aborted`.
    7. Open the login page via `window.open(init.loginUrl, "_blank", "noopener,noreferrer")`. Do not treat a `null` return value as failure (Electron, Android, and iOS return `null` when opening external URLs with `noopener`). If `typeof window.open !== "function"` or `window.open` throws, log the fixed message `log.error("Failed to open Nextcloud sign-in page.")` (do not log raw `err`, `init.loginUrl`, or `init.pollToken`), call `log.notify("Could not open the sign-in page in your browser.")`, and return `false`.
    8. Call `log.notify("Complete Nextcloud sign-in in your browser.")`.
    9. Await `const credentials: NextcloudLoginFlowCredentials = await pollLoginFlow(init, controller.signal);`. Return `false` silently if `this.isUnloaded || this.lifecycleVersion !== flowVersion || controller.signal.aborted || !getWebDavTarget(this.getActiveTargetId()).capabilities.supportsLoginFlowV2`.
    10. Call `const secretId: string | null = this.settingsStore.storeAppPassword(credentials.appPassword, this.settings.appPasswordSecret);`. If `secretId === null`, call `log.notify("Could not store the app password in secret storage.")` and return `false`.
    11. Snapshot `prevUrl`, `prevUsername`, and `prevSecretId`. Assign `this.settings.url = credentials.server`, `this.settings.username = credentials.loginName`, and `this.settings.appPasswordSecret = secretId` (leaving `remoteBaseDir` and all other settings unchanged). Await `this.saveSettings()`. If `saveSettings()` rejects: when `!this.isUnloaded && this.lifecycleVersion === flowVersion`, restore `prevUrl`, `prevUsername`, and `prevSecretId`, log the error, and call `log.notify("Sign-in failed: could not save settings.")`; return `false`.
    12. Return `false` silently if `this.isUnloaded || this.lifecycleVersion !== flowVersion`. Otherwise call `log.notify("Signed in to Nextcloud.")` and return `true`.
    13. In `catch (err: unknown)`: if `this.isUnloaded || this.lifecycleVersion !== flowVersion || controller.signal.aborted || isSyncCancelledError(err)`, return `false` silently. If `isWebDavTimeoutError(err)`, call `log.notify("Nextcloud sign-in timed out.")` and return `false`. Otherwise call `log.error("Nextcloud sign-in failed:", err)`, extract `const message: string = err instanceof Error ? err.message.trim() : "";`, notify `` `Sign-in failed: ${message}` `` when non-empty (or `"Sign-in failed."` when empty), and return `false`.
    14. In `finally`: clear `this.loginFlowController = null` only if `this.loginFlowController === controller`, and remove the `externalSignal` `abort` listener when attached.
- Call `this.cancelSignIn()` in both `onload()` (re-entrant reload cleanup alongside `abortActiveOperations()`) and `onunload()`.

### 2.5. Settings UI Integration (`src/settings.ts`)
- Keep all `5` setting groups intact and add no new CSS rules (`styles.css` unchanged).
- In `getSettingDefinitions()`, inside the first group's `items` array, include a dedicated `SettingDefinitionRender` row directly under **Server URL** (index `1`) only when `getWebDavTarget(this.pluginInstance.getActiveTargetId()).capabilities.supportsLoginFlowV2` is `true` (importing `getWebDavTarget` from `./webdav/targets/registry`):
  - `name: "Sign in with Nextcloud"`
  - `desc: "Authenticate in your browser to create and store a Nextcloud app password automatically."`
  - `render: (setting: Setting): (() => void) => this.attachSignInButton(setting)`
- Implement `attachSignInButton(setting: Setting): () => void` (alphabetical, mirroring `attachTestConnectionButton`):
  - Invoke `this.signInCleanup?.()` first to cancel any prior rendered row instance.
  - Track `activeController: AbortController | null = null` and `disposed: boolean = false`, plus `cleanup` that sets `disposed = true`, clears `this.signInCleanup` if equal, and aborts `activeController` if active.
  - Add a standard button (no `.setCta()`, because **Test connection** is already the primary CTA; never use deprecated `.setWarning()`) with literal label `"Sign in with Nextcloud"`.
  - When clicked while `disposed` is `true`, return immediately.
  - When clicked while `activeController !== null`, capture and clear `activeController`, abort it if not aborted, set button text back to `"Sign in with Nextcloud"` when `!disposed`, and return.
  - When clicked while idle, create `controller = new AbortController()`, set `activeController = controller`, set button text to `"Cancel sign-in"` (keep the button enabled so the user can cancel during initiation or polling), and await `this.pluginInstance.signInWithNextcloud(controller.signal)`.
  - In `finally`, if `activeController === controller`, clear `activeController = null` and restore button text to `"Sign in with Nextcloud"` when `!disposed`.
  - After `finally`, if `succeeded && !disposed`, clear `this.draftUrl = null` and `this.draftUsername = null`, synchronize tracked `this.urlInputEl.value` and `this.usernameInputEl.value` when mounted, call `this.refreshResolvedUrlPreview()`, and call `if (typeof this.update === "function") { this.update(); }` so Obsidian refreshes the declarative `type: "secret"` **App password** control.
- Track `signInCleanup: (() => void) | null = null`, `urlInputEl: HTMLInputElement | null = null`, and `usernameInputEl: HTMLInputElement | null = null` on `VaultDavSettingTab` (alphabetical), clearing `urlInputEl` and `usernameInputEl` in their render cleanup callbacks when still matching the captured element.
- In `hide()`, invoke and clear `this.signInCleanup` (matching `testConnectionCleanup`) and reset `this.urlInputEl = null` and `this.usernameInputEl = null`.
- In `setControlValue("serverTarget", ...)`, when `!getWebDavTarget(this.pluginInstance.getActiveTargetId()).capabilities.supportsLoginFlowV2`, invoke `this.signInCleanup?.()` and `this.pluginInstance.cancelSignIn()`. After `refreshResolvedUrlPreview()`, call `if (typeof this.update === "function") { this.update(); }` so the **Sign in with Nextcloud** row updates when the target changes.
- Pass literal string arguments directly to `setButtonText(...)` and `log.notify(...)` so `tests/obsidian_linter.test.ts` extracts and checks every static UI string.

### 2.6. Compatibility, Platform Constraints, and Documentation
- Uses Obsidian `requestUrl`, `window.open()`, `window.setTimeout` / `window.clearTimeout`, and `SecretStorage` (`manifest.json` pins `minAppVersion: "1.13.2"`, `isDesktopOnly: false`). Do not add `requireApiVersion`, `display()`, `SecretComponent`, or `SettingGroup` in `src/settings.ts` or `src/main.ts`.
- Never reads `navigator.userAgent` or `navigator.platform` (`platform` rule), and uses no regex lookbehinds, control-character regex literals, `while (true)`, `fetch`, `XMLHttpRequest`, or Node.js imports.
- Note that Obsidian's `requestUrl` follows HTTP redirects internally and does not expose the final URL on `RequestUrlResponse` (same platform constraint as `src/webdav/http.ts`).
- Keep manual **Server URL**, **Username**, and **App password** setup intact as a fallback for reverse proxies or custom authentication setups.
- Update `AGENTS.md` (add `nextcloud_login_flow` under `src/webdav/targets/` while staying under `24,000` bytes), `README.md` (document **Sign in with Nextcloud** in **Setup**, note the control in **Settings**, and note external browser opening in **Permissions and Privacy**), and `CHANGELOG.md` (add a bullet under `## [Unreleased]` / `### Added`).

## 3. Verification Plan
- `tests/login_flow.test.ts` (new; mock `requestUrl` populating `response.text` with JSON strings):
  - Verify `initiateLoginFlow()` builds `/index.php/login/v2` from bare hosts, subpath URLs, trailing slashes, and `/remote.php/dav/files/...`, `/remote.php/dav`, and `/remote.php/webdav` URLs (without stripping `/remote.php/dav-custom`), sends `throw: false`, static `User-Agent: "VaultDAV"`, and no `Authorization` header, and fails fast on non-`200` status codes.
  - Verify rejection of oversized `serverUrl` or responses (`> MAX_LOGIN_FLOW_RESPONSE_CHARS`), invalid JSON, own `__proto__`/`constructor`/`prototype` keys, missing or whitespace/control-char `poll.token`, unsafe schemes (`javascript:`, `data:`, `file:`), relative and protocol-relative URLs, embedded credentials (including `https://@host`), backslashes, whitespace, `#hash` fragments, `?query` on `poll.endpoint`, cross-origin `login` or `poll.endpoint`, and `https:` to `http:` downgrades. Verify same-origin `?query` on `login` is accepted.
  - Verify `pollLoginFlow()` validates `init.pollEndpoint` and `init.pollToken` when called directly, polls with `token=<encodeURIComponent(pollToken)>` and `throw: false`, retries across `404` responses (resetting `consecutiveTransientErrors`), retries transient statuses (`408`, `425`, `429`, `502`, `503`, `504` honoring bounded `Retry-After`) and transient transport/timeout errors up to `MAX_LOGIN_FLOW_TRANSIENT_ERRORS` before failing, fails immediately on non-retryable statuses (`302`, `400`, `401`, `403`, `410`, `500`), malformed `200` payloads, and `requestUrl must be mocked`, rejects cross-origin, downgraded, bare, or userinfo `credentials.server` and invalid `loginName`/`appPassword`, resolves validated credentials on `200`, aborts immediately with `SyncCancelledError` via `AbortSignal` (pre-aborted, mid-request, and mid-delay), handles backward clock steps, clamps timeout and delay to `MAX_LOGIN_FLOW_POLL_DURATION_MS` and throws `WebDavTimeoutError` on expiry, and never leaks `pollToken`, `encodeURIComponent(pollToken)`, `appPassword`, or `loginUrl` in thrown error messages or `cause`.
- `tests/targets.test.ts`:
  - Update `NEXTCLOUD_TARGET.capabilities` (`supportsLoginFlowV2: true`) and `STANDARD_WEBDAV_TARGET.capabilities` (`supportsLoginFlowV2: false`) assertions.
- `tests/log.test.ts`:
  - Verify `pollToken` keys are redacted to `"[REDACTED]"` in logged objects and maps.
- `tests/settings.test.ts`:
  - Update group-0 item-name and index assertions for `"Sign in with Nextcloud"` directly under `"Server URL"` (keeping `5` groups total) and verify the row has no CTA flag.
  - Verify `"Sign in with Nextcloud"` is omitted when `serverTarget` is `"webdav"`, and switching `serverTarget` from `"nextcloud"` to `"webdav"` cancels an active sign-in and calls `update()`.
  - Verify clicking toggles `"Sign in with Nextcloud"` <-> `"Cancel sign-in"` (staying enabled), aborts on second click, re-render, render cleanup, and `hide()` (without mutating a detached button), resets in `finally`, and on success clears drafts, updates `urlInputEl` and `usernameInputEl`, refreshes the resolved WebDAV URL preview, and calls `update()`.
- `tests/main.test.ts`:
  - Verify `SettingsStore.hasSecretStorage()` and `storeAppPassword()` (reuse/overwrite existing ID, allocate `vaultdav-app-password` or `-2` when occupied by another vault, read-back verification failure, exhausted/missing storage, empty password).
  - Verify `signInWithNextcloud()` writes `appPassword` to `SecretStorage` (never plaintext in `data.json`), updates `url`, `username`, and `appPasswordSecret` while preserving `remoteBaseDir`, tolerates `window.open` returning `null`, fails cleanly when `window.open` throws or `serverUrl`/`SecretStorage`/target capability is invalid, rolls back in-memory fields on `saveSettings()` rejection, aborts prior overlapping calls, and cancels silently on `cancelSignIn()`, `onload()`, `onunload()`, and stale `lifecycleVersion`.
- `tests/obsidian_linter.test.ts`:
  - Assert all new static UI literals (`"Sign in with Nextcloud"`, `"Authenticate in your browser to create and store a Nextcloud app password automatically."`, `"Cancel sign-in"`, `"Enter a valid server URL first."`, `"Complete Nextcloud sign-in in your browser."`, `"Could not open the sign-in page in your browser."`, `"Could not store the app password in secret storage."`, `"Sign-in failed: could not save settings."`, `"Signed in to Nextcloud."`, `"Nextcloud sign-in timed out."`, `"Sign-in failed."`) pass `ui/sentence-case` and `platform` rules.

## 4. Implementation Steps
1. Add `NextcloudLoginFlowCredentials`, `NextcloudLoginFlowInit`, and `WebDavTargetCapabilities.supportsLoginFlowV2` to `src/types.ts`; set `supportsLoginFlowV2` in `src/webdav/targets/nextcloud.ts` (`true`) and `src/webdav/targets/webdav.ts` (`false`); update `tests/targets.test.ts`.
2. Add `"polltoken"` to `SENSITIVE_LOG_KEYS_LOWER` in `src/log.ts` and add redaction coverage in `tests/log.test.ts`.
3. Implement `src/webdav/targets/nextcloud_login_flow.ts` with exported `MAX_*` bounds, instance base derivation, strict same-origin validation, bounded `response.text` JSON parsing, explicit secret scrubbing, and cancellable `requestUrl` polling; add unit tests in `tests/login_flow.test.ts`.
4. Add `hasSecretStorage()` and `storeAppPassword()` (sharing the secret-slot probe with `resolveMigrationSecretId()`) in `src/settings_store.ts`, then add `signInWithNextcloud()` and `cancelSignIn()` (with capability guard, lifecycle checks, and `onload()`/`onunload()` cancellation) in `src/main.ts`; add tests in `tests/main.test.ts`.
5. Add the capability-gated **Sign in with Nextcloud** row, `attachSignInButton()`, input-element tracking, `hide()` cleanup, and `serverTarget` refresh/cancellation handling in `src/settings.ts`; update `tests/settings.test.ts` and `tests/obsidian_linter.test.ts`.
6. Update `AGENTS.md`, `README.md`, and `CHANGELOG.md`, then run `scripts/verify.sh` (and `scripts/verify.sh --eslint` for zero-warning Obsidian ESLint verification).
