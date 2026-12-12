# Proposal 028: Opt-In Safe Obsidian Configuration Sync

- **Status:** Draft
- **Date:** 2026-12-13
- **Scope:** `AGENTS.md`, `README.md`, `src/types.ts`, `src/settings.ts`, `src/utilities.ts`, `src/sync/state.ts`, `src/sync/engine.ts`, `src/sync/watcher.ts`, `src/main.ts`, `tests/utilities.test.ts`, `tests/settings.test.ts`, `tests/engine.test.ts`, `tests/watcher.test.ts`, `tests/obsidian_linter.test.ts`

## 1. Objective
VaultDAV currently excludes the entire Obsidian configuration directory (`Vault#configDir`) to prevent leaking plugin credentials and syncing conflicting workspace layouts. Many multi-device users still want to synchronize safe visual and behavioral customizations—such as CSS snippets, themes, appearance settings, and hotkeys—without copying sensitive plugin data. This proposal defines a strictly opt-in, disabled-by-default allowlist for safe `<config-dir>` categories paired with an immutable hard-denylist.

*(Policy prerequisite: Approving this proposal requires explicitly updating the vault-content-only exclusion rule in `AGENTS.md` and the Permissions and Privacy section of `README.md`.)*

## 2. Technical Design

### 2.1. Opt-In Category Settings (`src/types.ts`, `src/settings.ts`)
- Extend `VaultDavSettings` with strictly opt-in boolean toggles (all `false` by default):
  - `syncConfigAppearance: boolean`: allowlists `<configDir>/appearance.json`, `<configDir>/themes/**`, and `<configDir>/snippets/**`.
  - `syncConfigCoreSettings: boolean`: allowlists `<configDir>/app.json`, `<configDir>/core-plugins.json`, and `<configDir>/hotkeys.json`.
  - `syncConfigPluginList: boolean`: allowlists `<configDir>/community-plugins.json` (enabled plugin IDs only; never syncs plugin binaries or plugin `data.json`).
- Define `export type ConfigSyncOptions = Pick<VaultDavSettings, "syncConfigAppearance" | "syncConfigCoreSettings" | "syncConfigPluginList">;`.
- Add strict boolean sanitizers and a declarative settings group (`heading: "Configuration sync"`) in `VaultDavSettingTab.getSettingDefinitions()` using strict Sentence case, clearly stating that credentials, workspaces, and plugin data remain permanently excluded.

### 2.2. Immutable Hard-Denylist and Dynamic `Vault#configDir` Allowlist (`src/utilities.ts`)
- Never hardcode `.obsidian`; compute every check relative to `Vault#configDir` (normalized via `normalizeVaultPath(configDir)`).
- Define an **immutable hard-denylist** evaluated BEFORE any allowlist rule:
  - `<configDir>/plugins/**` (permanently protects `<configDir>/plugins/vaultdav/data.json`, `sync-state.json`, `sync-history.json`, and all third-party `plugins/*/data.json` secrets).
  - `<configDir>/workspace.json`, `<configDir>/workspace-mobile.json`, `<configDir>/workspaces.json`.
  - Any dot-file or hidden segment inside `<configDir>` (for example `<configDir>/.DS_Store`), traversal segments, `node_modules/`, `Thumbs.db`, and `desktop.ini`.
- Update `isExcludedPath(path, configDir, customMatchers?, configSyncOptions?)`:
  - When `configSyncOptions` is omitted or all flags are `false`, preserve exact existing behavior (exclude entire `<configDir>`).
  - When a path starts with `<configDir>/` (case-insensitive boundary match):
    1. Immediately return `true` if it matches the immutable hard-denylist.
    2. Return `false` ONLY if the path (or an ancestor folder required to reach it, such as `<configDir>`, `<configDir>/snippets`, `<configDir>/themes`) matches an enabled allowlist category and is not excluded by user `customMatchers`.
    3. Return `true` for everything else inside `<configDir>` (fail-closed default).

### 2.3. Sync Engine, State, and Watcher Integration (`src/sync/state.ts`, `src/sync/engine.ts`, `src/sync/watcher.ts`, `src/main.ts`)
- Fold enabled `ConfigSyncOptions` flags into `ignoreRulesSignature` so turning a category on automatically forces a full remote scan to download existing remote config files, and turning a category off stops syncing it non-destructively without deleting local or remote copies.
- Propagate `configSyncOptions` to `SyncStateStore`, `WebDavClient.walkRemote()`, `SyncEngine`, and `VaultWatcher` so allowlisted config paths are handled consistently without exposing any hard-denied paths.
- Keep `SyncLogView` path opening guarded so non-note JSON/CSS config files under `<configDir>` never open unexpectedly or expose excluded paths.

### 2.4. Compatibility Constraints
- Zero external dependencies; full Desktop, Android, and iOS compatibility (`isDesktopOnly: false`).
- Strict compliance with `hardcoded-config-path` (zero `.obsidian` literals in `src/`), `ui/sentence-case`, and declarative `getSettingDefinitions()`.
- Explicit security boundary: VaultDAV never uploads, downloads, or deletes `<configDir>/plugins/vaultdav/**` or any plugin `data.json` file under any configuration.

## 3. Verification Plan
- `tests/utilities.test.ts`:
  - Verify default behavior (`configSyncOptions` omitted or all `false`) excludes all `<configDir>` paths identically to current behavior.
  - Verify each opt-in flag allowlists only its exact files/folders (including custom non-`.obsidian` `configDir` values).
  - Verify hard-denied paths (`plugins/vaultdav/data.json`, `plugins/other/data.json`, `workspace.json`, `workspace-mobile.json`, `.DS_Store`, traversal attempts, mixed casing) remain excluded even when all toggles are `true`.
- `tests/engine.test.ts` and `tests/watcher.test.ts`:
  - Verify toggling a category on invalidates ETag pruning and syncs allowlisted files, and toggling it off does not delete existing local or remote files.
  - Verify hard-denied paths are never uploaded, downloaded, or deleted during full or targeted sync.
- `tests/settings.test.ts` and `tests/obsidian_linter.test.ts`:
  - Verify defaults, sanitizers, declarative controls, zero hardcoded `.obsidian` strings, and `ui/sentence-case` compliance.

## 4. Implementation Steps
1. Upon explicit user approval, update the exclusions policy in `AGENTS.md` and `README.md` to document opt-in safe configuration sync and the immutable hard-denylist.
2. Add `ConfigSyncOptions` and the three opt-in boolean flags to `VaultDavSettings` in `src/types.ts`, with defaults, sanitizers, and declarative settings in `src/settings.ts` and `src/main.ts`.
3. Update `isExcludedPath()` and `computeIgnoreRulesSignature()` in `src/utilities.ts` with the immutable hard-denylist and dynamic `Vault#configDir` allowlist.
4. Propagate `configSyncOptions` through `SyncStateStore`, `WebDavClient`, `SyncEngine`, and `VaultWatcher`.
5. Add comprehensive security and sync tests across all files in Scope, then run `scripts/verify.sh` and `scripts/verify.sh --eslint`.
