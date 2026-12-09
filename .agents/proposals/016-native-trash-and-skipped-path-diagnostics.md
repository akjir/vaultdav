# Proposal 016: Native Obsidian Trash Preference and Skipped-Path Diagnostics

- **Status:** Draft
- **Date:** 2026-12-09
- **Scope:** `src/sync/engine.ts`, `src/webdav/client.ts`, `src/webdav/xml_parser.ts`, `tests/engine.test.ts`, `tests/client.test.ts`, `tests/xml_parser.test.ts`

## 1. Objective
Two usability gaps affect daily vault operations:
1. `SyncEngine.deleteLocalItem()` unconditionally calls `vault.adapter.trashLocal()` (`.trash/`) instead of honoring the user's configured Obsidian deletion preference (system trash, `.trash`, or permanent delete) via `app.fileManager.trashFile()`.
2. Local and remote files with invalid cross-platform characters (such as `:`, trailing dots, or control characters) are silently skipped during `walkLocal()` and `walkRemote()` without emitting a warning in the Sync Log, leaving users unaware that specific files are not synced.

This proposal integrates Obsidian's native trash manager with safe adapter fallbacks and adds structured Sync Log warnings for skipped invalid paths.

## 2. Technical Design

### 2.1. Native Trash Integration (`src/sync/engine.ts`)
- Pass `FileManager` (or `App`) optionally into `SyncEngine` (or resolve `fileManager` alongside `vault`).
- In `deleteLocalItem(path, isDirectory, fsPath)`:
  - Keep all existing pre-deletion safety guards (exclusion check, `stat()` type check preventing file-vs-folder mismatch, `adapter.list()` `ENOTEMPTY` check for directories).
  - For files (and empty folders), resolve `const abstractFile = this.vault.getAbstractFileByPath(targetPath)`.
  - If `abstractFile !== null` and `typeof this.fileManager?.trashFile === "function"`, verify the resolved `abstractFile` type matches `isDirectory` (`TFolder` vs `TFile`) and normalized path matches `normalizedPath`, then call `await this.fileManager.trashFile(abstractFile)`.
  - If `abstractFile === null` (for example on unindexed NFD paths) or `fileManager` is unavailable, keep the existing fallback (`adapter.trashLocal` -> `adapter.rmdir(targetPath, false)` / `adapter.remove(targetPath)`).

### 2.2. Skipped Invalid Path Diagnostics (`src/sync/engine.ts`, `src/webdav/xml_parser.ts`, `src/webdav/client.ts`)
- In `walkLocal(warnings)`:
  - Distinguish intentionally excluded paths (`.obsidian`, `.git`, `.trash`, `node_modules`, `Thumbs.db`, `desktop.ini`, dot-files) from regular vault paths rejected by `normalizeVaultPath()` (such as filenames containing `:` or ending in `.`, or paths exceeding `MAX_WALK_DEPTH`).
  - For rejected non-excluded local files and folders, log `log.warn(...)` and push a structured `SyncLogEvent` (`kind: "warning"`) into `warnings` so it appears in the Sync Log view.
- In `parseMultiStatus()` / `walkRemote(warnings)`:
  - Allow an optional `warnings?: SyncLogEvent[]` array to record remote items inside the active `remoteBaseDir` that were skipped due to invalid filename segments (`:`, trailing dots/spaces) or depth > `MAX_WALK_DEPTH`, while continuing to ignore intentionally excluded paths silently.
- Cap warning emission per walk (for example up to 100 skipped-path warnings plus a summary warning) to prevent log flooding in pathological vaults.

### 2.3. Compatibility Constraints
- `FileManager#trashFile` is available since Obsidian `1.8.0` (well below `minAppVersion: "1.13.2"`, no `requireApiVersion` guard needed).
- Preserves Desktop, Android, and iOS compatibility (`isDesktopOnly: false`) and never hardcodes `.obsidian`.

## 3. Verification Plan
- `tests/engine.test.ts`:
  - Verifies `deleteLocalItem()` uses `fileManager.trashFile()` when an indexed `TFile`/`TFolder` matches the expected type and path, and falls back to `adapter.trashLocal()` / `remove()` when unindexed or when `fileManager` is absent.
  - Verifies `deleteLocalItem()` still rejects `TFolder` when `isDirectory === false` and rejects non-empty folders with `ENOTEMPTY`.
  - Verifies `walkLocal()` emits warnings for files containing `:` or trailing dots and for paths deeper than `MAX_WALK_DEPTH`, while remaining silent for `.git/`, `.trash/`, and `configDir`.
- `tests/client.test.ts` and `tests/xml_parser.test.ts`:
  - Verifies `walkRemote()` emits warnings for invalid remote filenames inside `remoteBaseDir` and stays silent for excluded dot-paths and out-of-scope hrefs.

## 4. Implementation Steps
1. Extend `SyncEngine` constructor to accept optional `fileManager?: FileManager` and wire `this.app.fileManager` from `src/main.ts`.
2. Update `SyncEngine.deleteLocalItem()` to prefer `fileManager.trashFile()` after existing type and non-empty guards.
3. Add bounded skipped-path warning collection to `walkLocal()` (`src/sync/engine.ts`) and `walkRemote()` (`src/webdav/client.ts` / `src/webdav/xml_parser.ts`).
4. Add unit tests across `tests/engine.test.ts`, `tests/client.test.ts`, and `tests/xml_parser.test.ts` and run full verification.
