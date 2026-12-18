# Proposal 026: Remote Rename Detection via Nextcloud File IDs

- **Status:** Draft
- **Date:** 2026-12-13
- **Scope:** `src/types.ts`, `src/webdav/targets/nextcloud.ts`, `src/webdav/targets/webdav.ts`, `src/webdav/xml_parser.ts`, `src/sync/state.ts`, `src/sync/engine.ts`, `tests/xml_parser.test.ts`, `tests/state.test.ts`, `tests/engine.test.ts`

## 1. Objective
While real-time sync preserves local renames remotely via WebDAV `MOVE`, renaming or moving files on another device or in the Nextcloud web UI currently causes full sync to delete the old local file and re-download the entire file at the new path. For large attachments this wastes mobile bandwidth, and for Markdown notes it breaks Obsidian's automatic internal wikilink updates. This proposal tracks Nextcloud's immutable `oc:fileid` WebDAV property so full sync detects unambiguous remote file renames and applies them locally via Obsidian's rename API.

## 2. Technical Design

### 2.1. Parsing and Persisting `oc:fileid` (`src/types.ts`, `src/webdav/targets/`, `src/webdav/xml_parser.ts`, `src/sync/state.ts`)
- Extend `RemoteItem` and `SyncStateRecord` in `src/types.ts` with optional `remoteFileId?: string` (alphabetical property order; omitted when empty for full backward compatibility with existing `sync-state.json` files).
- Extend `SyncActionType` with `"rename_local"` and add optional `oldPath?: string` to `SyncAction`.
- Extend `SyncEventKind` with `"rename_local"` (or reuse structured `SyncLogEvent` metadata with `oldPath`) and update `SyncRunSummary` / `SyncLogView` display badges if a dedicated event kind is added.
- Extend `WebDavTargetCapabilities` in `src/types.ts` with `readonly supportsRemoteFileId: boolean` (`true` in `src/webdav/targets/nextcloud.ts`, `false` in `src/webdav/targets/webdav.ts`); any plugin-level UI or diagnostic hooks check `getWebDavTarget(this.getActiveTargetId()).capabilities.supportsRemoteFileId` via `VaultDavPlugin.getActiveTargetId()`.
- Pass `{ oc: "http://owncloud.org/ns" }` and `["oc:fileid"]` to `buildPropfindBody()` strictly inside `src/webdav/targets/nextcloud.ts` (never mutating the standard `DAV:` baseline in `src/webdav/xml_parser.ts` or emitting `oc:` namespaces to standard WebDAV targets).
- Add an optional target property extraction hook in `src/webdav/xml_parser.ts` used by `src/webdav/targets/nextcloud.ts` to parse `fileid` strictly (trimmed non-empty ASCII alphanumeric/numeric token matching a module-level `SAFE_FILE_ID_REGEX`, max 64 chars, zero control chars; treat missing or malformed values as `undefined`).
- Persist and sanitize `remoteFileId` in `SyncStateStore` (`src/sync/state.ts`).

### 2.2. Conservative 1-to-1 Rename Matching (`src/sync/engine.ts`)
- In `buildSyncPlan()`, after computing standard per-path decisions, run a deterministic post-pass to detect unambiguous remote file renames:
  1. Collect candidate `delete_local` file actions whose `state.remoteFileId` is non-empty AND whose local file exists and has NOT been modified locally (`!isLocalModified(local, state)`).
  2. Collect candidate `download` file actions whose `remote.remoteFileId` is non-empty AND where no local file exists at the destination path (case-insensitive check).
  3. Match a `(oldPath, newPath)` pair ONLY when the `remoteFileId` appears **exactly once** among `state` records and **exactly once** among `remoteItems` (rejecting duplicates, copies, or ambiguous collisions).
  4. Replace the matched `delete_local` + `download` pair with a single `rename_local` action (`oldPath`, `path: newPath`).
  5. Note: if the remote file's content also changed (`remote.etag !== state.etag` or `remote.size !== state.size`), execute the local rename first and then download the updated remote content to `newPath` (or fall back to `delete_local` + `download` when bytes also changed, keeping initial scope strictly lossless).
- **Local Rename Execution (`executeRenameLocal`):**
  - Ensure destination parent directory exists locally.
  - Suppress `VaultWatcher` echo for both `oldPath` and `newPath`.
  - Prefer `app.fileManager.renameFile(abstractFile, newPath)` when the source resolves to an indexed `TFile` (allowing Obsidian to update internal links automatically), falling back to `vault.adapter.rename(oldPath, newPath)` when unindexed.
  - Remove the old state record and upsert the new state record preserving `remoteFileId`, `etag`, `localMtime`, `remoteMtime`, and `size`.
  - Count `rename_local` carefully outside `delete_local` so legitimate remote renames do not trigger false Mass Deletion Safety Guard alarms.

### 2.3. Compatibility Constraints
- Gracefully degrades on WebDAV servers or mocks that omit `oc:fileid` (falls back seamlessly to standard `delete_local` + `download`).
- Zero external dependencies; `FileManager#renameFile` is available across Desktop, Android, and iOS (`minAppVersion >= 1.13.2`, `isDesktopOnly: false`).

## 3. Verification Plan
- `tests/xml_parser.test.ts`:
  - Verify `NEXTCLOUD_TARGET.buildPropfindBody()` includes `xmlns:oc="http://owncloud.org/ns"` and `<oc:fileid/>`, while `STANDARD_WEBDAV_TARGET.buildPropfindBody()` omits `oc:` declarations and properties.
  - Verify valid `oc:fileid` values parse into `RemoteItem.remoteFileId`, while missing, empty, or invalid values are omitted cleanly.
- `tests/state.test.ts`:
  - Verify `remoteFileId` persists and reloads safely in `SyncStateStore` and legacy state files without `remoteFileId` load unchanged.
- `tests/engine.test.ts`:
  - Verify an unmodified local file moved remotely produces a `rename_local` action, executes without downloading bytes, updates `SyncStateStore`, and does not trigger mass deletion warnings.
  - Verify local modifications, duplicate `remoteFileId`s, existing destination files, excluded destinations, or missing `remoteFileId`s fall back safely to normal sync actions.
  - Verify `rename_local` works with `fileManager.renameFile()` and falls back safely to `adapter.rename()`.

## 4. Implementation Steps
1. Extend `RemoteItem`, `SyncStateRecord`, `SyncAction`, `SyncActionType`, and `WebDavTargetCapabilities.supportsRemoteFileId` in `src/types.ts` (set `true` in `src/webdav/targets/nextcloud.ts`, `false` in `src/webdav/targets/webdav.ts`).
2. Request `oc:fileid` strictly in `src/webdav/targets/nextcloud.ts` via `buildPropfindBody()` and extract it through an optional target property hook in `src/webdav/xml_parser.ts`.
3. Persist and sanitize `remoteFileId` in `SyncStateStore` (`src/sync/state.ts`).
4. Implement the conservative 1-to-1 rename matcher and `executeRenameLocal()` in `src/sync/engine.ts` (wiring `app.fileManager` from `src/main.ts`).
5. Add unit tests across `tests/xml_parser.test.ts`, `tests/state.test.ts`, and `tests/engine.test.ts`, then run `scripts/verify.sh`.
