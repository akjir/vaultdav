# Proposal 027: File Explorer Context Menu Actions

- **Status:** Draft
- **Date:** 2026-12-13
- **Scope:** `src/utilities.ts`, `src/main.ts`, `tests/utilities.test.ts`, `tests/main.test.ts`, `tests/obsidian_linter.test.ts`

## 1. Objective
Users frequently want to sync a single note immediately, exclude a specific file or folder without hand-editing glob syntax in settings, or inspect a file's Nextcloud version history in the browser. This proposal registers contextual actions in Obsidian's File Explorer (`file-menu`) for non-excluded files and folders to streamline these workflows.

## 2. Technical Design

### 2.1. Utility Helpers (`src/utilities.ts`)
- Add module-level helpers (alphabetical order, exposed on `util`):
  - `buildIgnorePatternForPath(path: string, isDirectory: boolean): string`: normalizes a vault path via `normalizeVaultPath()` and returns an anchored ignore pattern (`path` for files, `${path}/**` for directories), rejecting excluded or empty paths.
  - `buildNextcloudWebFileUrl(serverUrl: string, remoteBaseDir: string, vaultPath: string, isDirectory: boolean, remoteFileId?: string): string`: builds a safe `http://` or `https://` Nextcloud Files web UI URL pointing either directly to `<instanceBase>/apps/files/files/<fileId>` (when a validated numeric `remoteFileId` is available) or `<instanceBase>/apps/files/?dir=/<encodedDir>` (validated against protocol smuggling, control chars, and traversal).

### 2.2. Workspace `file-menu` Registration (`src/main.ts`)
- In `VaultDavPlugin.onload()`, register `this.registerEvent(this.app.workspace.on("file-menu", (menu, file) => { ... }))`:
  - Normalize `file.path` and immediately return if `normalized === ""` or `util.isExcludedPath(normalized, this.app.vault.configDir)` (built-in exclusions such as `<config-dir>` and hidden files never show sync menu items).
  - Add actions with strict Obsidian Sentence case titles:
    1. **`"Sync with Nextcloud"`** (shown when configured, `!this.isSyncing`, and not already matched by custom ignore patterns):
       - Runs a manual targeted sync for that single file (using `engine.runTargetedSync()` with interactive conflict resolution and mass deletion safety enabled, without requiring `enableRealtimeSync` to be turned on), or triggers a targeted/full sync for folders.
    2. **`"Exclude from sync"`** (shown when the path is not yet matched by `settings.ignorePatterns`):
       - Appends `util.buildIgnorePatternForPath(normalized, file instanceof TFolder)` to `this.settings.ignorePatterns`, saves via `this.saveSettings()`, and notifies `"Added to ignore patterns."`.
    3. **`"Open in Nextcloud"`** (shown when `settings.url` and `settings.username` are configured):
       - Resolves `remoteFileId` from `stateStore.getRecord(normalized)` if available, builds the safe web URL via `util.buildNextcloudWebFileUrl(...)`, and opens it with `window.open(url, "_blank", "noopener,noreferrer")`.

### 2.3. Compatibility Constraints
- Uses Obsidian's standard `workspace.on("file-menu", ...)` event wrapped in `this.registerEvent(...)` (supported on Desktop, Android, and iOS; `isDesktopOnly: false`).
- Zero hardcoded `.obsidian` paths; strict `ui/sentence-case` on menu item labels and notices; zero external dependencies.

## 3. Verification Plan
- `tests/utilities.test.ts`:
  - Verify `buildIgnorePatternForPath()` formats file and folder patterns cleanly and rejects excluded/invalid paths.
  - Verify `buildNextcloudWebFileUrl()` produces properly encoded `https://` URLs for root files, nested folders, spaces/Unicode paths, subpath Nextcloud servers, and optional `remoteFileId`, while rejecting invalid schemes or traversal.
- `tests/main.test.ts`:
  - Verify `file-menu` adds expected menu items for regular files/folders, hides them for excluded paths, triggers single-file sync on `"Sync with Nextcloud"`, appends non-duplicate patterns on `"Exclude from sync"`, and opens the validated URL on `"Open in Nextcloud"`.
- `tests/obsidian_linter.test.ts`:
  - Verify all menu titles and notices comply with `ui/sentence-case`.

## 4. Implementation Steps
1. Add `buildIgnorePatternForPath()` and `buildNextcloudWebFileUrl()` to `src/utilities.ts`.
2. Register the `file-menu` listener and helper handlers (`syncSinglePath()`, `excludePathFromSync()`, `openPathInNextcloud()`) in `src/main.ts`.
3. Add unit tests across `tests/utilities.test.ts`, `tests/main.test.ts`, and `tests/obsidian_linter.test.ts`, then run `scripts/verify.sh`.
