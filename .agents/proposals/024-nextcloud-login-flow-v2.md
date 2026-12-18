# Proposal 024: Nextcloud Login Flow v2 Authentication

- **Status:** Draft
- **Date:** 2026-12-13
- **Scope:** `src/types.ts`, `src/webdav/targets/nextcloud.ts`, `src/webdav/targets/webdav.ts`, `src/webdav/targets/nextcloud_login_flow.ts`, `src/settings.ts`, `src/main.ts`, `tests/login_flow.test.ts`, `tests/settings.test.ts`, `tests/main.test.ts`, `tests/obsidian_linter.test.ts`

## 1. Objective
Setting up VaultDAV currently requires users to manually open Nextcloud security settings, generate an app password, copy it into Obsidian SecretStorage, and enter their server URL and username separately. This proposal implements Nextcloud's native Login Flow v2 (`POST /index.php/login/v2`) using Obsidian `requestUrl` so users can enter their server URL, authenticate in their browser, and store the resulting app password directly in Obsidian SecretStorage with zero plaintext persistence.

## 2. Technical Design

### 2.1. Login Flow v2 Client (`src/types.ts`, `src/webdav/targets/nextcloud_login_flow.ts`)
- Define strict types in `src/types.ts`:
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
- Extend `WebDavTargetCapabilities` in `src/types.ts` with `readonly supportsLoginFlowV2: boolean` (`true` in `src/webdav/targets/nextcloud.ts`, `false` in `src/webdav/targets/webdav.ts`).
- Implement `src/webdav/targets/nextcloud_login_flow.ts` (Nextcloud-only target module under `src/webdav/targets/`) using Obsidian `requestUrl` exclusively (zero external dependencies):
  1. `initiateLoginFlow(serverUrl: string, signal?: AbortSignal): Promise<NextcloudLoginFlowInit>`:
     - Validate and normalize `serverUrl` with `util.normalizeServerUrl()` (`http://` or `https://` only; strip any `/remote.php/dav/...` suffix to derive the Nextcloud instance base URL).
     - Send `POST <instanceBase>/index.php/login/v2` via `requestUrl` with timeout enforcement.
     - Validate returned JSON (`login`, `poll.endpoint`, `poll.token`):
       - Reject missing/non-string values, control characters, or empty tokens.
       - Enforce same-origin (or no protocol downgrade from `https:` to `http:` and `http:`/`https:` scheme only) on both `login` and `poll.endpoint` so untrusted server responses cannot open unsafe schemes (`javascript:`, `file:`) or redirect polling tokens to third-party origins.
  2. `pollLoginFlow(init: NextcloudLoginFlowInit, signal?: AbortSignal): Promise<NextcloudLoginFlowCredentials>`:
     - Poll `POST <pollEndpoint>` (`Content-Type: application/x-www-form-urlencoded`, body `token=<encodeURIComponent(pollToken)>`) every `2000` ms using `util.delay(2000, signal)` up to a hard timeout ceiling (`300000` ms / 5 minutes).
     - Treat HTTP `404` as pending; fail cleanly on `4xx`/`5xx` other than `404` or retryable transient errors; abort immediately when `signal` fires.
     - On HTTP `200`, validate `server`, `loginName`, and `appPassword` with `sanitizeServerUrl()`, `sanitizeUsername()`, and `sanitizeAppPassword()`.
  - Never log `pollToken` or `appPassword`; sanitize error messages via `redactSensitiveText()`.

### 2.2. Settings UI and SecretStorage Integration (`src/settings.ts`, `src/main.ts`)
- Add a `"Sign in with Nextcloud"` action button in `VaultDavSettingTab` beside or under **Server URL**, gated on `getWebDavTarget(this.pluginInstance.getActiveTargetId()).capabilities.supportsLoginFlowV2` (via `VaultDavPlugin.getActiveTargetId()` and `src/webdav/targets/registry.ts`):
  - Clicking validates that a Server URL is entered, starts an `AbortController`-tracked login flow (`VaultDavPlugin.signInWithNextcloud()`), opens `init.loginUrl` in the system browser via `window.open(init.loginUrl, "_blank", "noopener,noreferrer")`, and changes the button to `"Cancel sign-in"` while polling.
  - On completion, stores `appPassword` directly in `this.app.secretStorage` (reusing existing `appPasswordSecret` ID or allocating a fresh secret ID via `DEFAULT_APP_PASSWORD_SECRET_ID`), updates `settings.url`, `settings.username`, and `settings.appPasswordSecret`, persists via `saveSettings()`, refreshes the resolved WebDAV URL preview, and notifies `"Signed in to Nextcloud."`.
  - Abort any active login flow cleanly inside `onunload()` and when the settings tab closes.

### 2.3. Compatibility Constraints
- Uses Obsidian `requestUrl`, `window.open()`, `window.setTimeout` / `window.clearTimeout`, and `SecretStorage` (`minAppVersion >= 1.13.2`, `isDesktopOnly: false`).
- Never reads `navigator.userAgent` or `navigator.platform` (`platform` linter rule).
- Keeps manual Server URL / Username / SecretStorage setup fully supported as fallback (for reverse proxies or custom auth setups).

## 3. Verification Plan
- `tests/login_flow.test.ts`:
  - Verify `initiateLoginFlow()` builds the `/index.php/login/v2` endpoint correctly from bare hosts, subpath Nextcloud URLs, and full WebDAV URLs.
  - Verify unsafe schemes (`javascript:`, `data:`), cross-origin poll endpoints, and `https:` -> `http:` downgrades are rejected.
  - Verify `pollLoginFlow()` retries across `404` responses, resolves validated credentials on `200`, aborts cleanly via `AbortSignal`, times out after the bounded ceiling, and never leaks `pollToken` or `appPassword` in errors.
- `tests/main.test.ts` and `tests/settings.test.ts`:
  - Verify `signInWithNextcloud()` writes `appPassword` to `SecretStorage` (never plaintext in `data.json`), updates settings, and cancels on `onunload()`.
- `tests/obsidian_linter.test.ts`:
  - Verify all new UI strings pass `ui/sentence-case` and `platform` rules.

## 4. Implementation Steps
1. Add `NextcloudLoginFlowInit`, `NextcloudLoginFlowCredentials`, and `WebDavTargetCapabilities.supportsLoginFlowV2` to `src/types.ts` (set `true` in `src/webdav/targets/nextcloud.ts` and `false` in `src/webdav/targets/webdav.ts`).
2. Implement `src/webdav/targets/nextcloud_login_flow.ts` with origin validation, bounded `requestUrl` polling, and `AbortSignal` support.
3. Add `signInWithNextcloud()` / `cancelSignIn()` lifecycle management (guarded by `VaultDavPlugin.getActiveTargetId()` capability lookup) and `SecretStorage` persistence in `src/main.ts`.
4. Add the capability-gated `"Sign in with Nextcloud"` / `"Cancel sign-in"` control to `VaultDavSettingTab` in `src/settings.ts`.
5. Add unit tests across `tests/login_flow.test.ts`, `tests/settings.test.ts`, `tests/main.test.ts`, and `tests/obsidian_linter.test.ts`, then run `scripts/verify.sh`.
