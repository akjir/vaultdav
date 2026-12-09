# Proposal 012: Incremental Folder ETag Pruning for Remote Discovery

- **Status:** Draft
- **Date:** 2026-12-09
- **Scope:** `src/types.ts`, `src/webdav/client.ts`, `src/sync/state.ts`, `src/sync/engine.ts`, `tests/client.test.ts`, `tests/engine.test.ts`

## 1. Objective
`WebDavClient.walkRemote()` currently executes a breadth-first `PROPFIND` (`Depth: 1`) across every remote directory on every sync cycle. On large vaults with hundreds of folders, this generates high request volume and latency even when nothing changed remotely. Nextcloud propagates child modifications up to ancestor collection `d:getetag` values, allowing VaultDAV to skip descending into remote subtrees whose directory ETag matches the persisted `SyncStateStore` record.

## 2. Technical Design

### 2.1. Directory ETag Persistence (`src/sync/engine.ts`, `src/sync/state.ts`)
- Persist non-empty remote directory `etag` values in `SyncStateRecord` during:
  - `executePlan()` `noop` refresh (already captures `remote.etag` for directories).
  - `create_remote_dir` / `create_local_dir`: after `create_remote_dir`, optionally fetch or wait until the next sync's `noop` seeds the folder's ETag (empty ETag always forces full traversal).
- Keep `SyncStateData.version` at `1` since `etag: string` already exists on `SyncStateRecord`.

### 2.2. Subtree Pruning in `walkRemote()` (`src/webdav/client.ts`, `src/sync/engine.ts`)
- Add an optional `cachedRecords?: Readonly<Record<string, SyncStateRecord>>` parameter to `WebDavClient.walkRemote()` (or pass a `canPruneDirectory(item: RemoteItem): RemoteItem[] | null` callback from `SyncEngine`).
- A directory `dir` returned by a parent `PROPFIND` can be pruned only when ALL safety conditions hold:
  1. `dir.isDirectory === true` and `util.normalizeEtag(dir.etag) !== ""`.
  2. `stateRecord` exists for `dir.path` with `stateRecord.isDirectory === true` and `util.normalizeEtag(stateRecord.etag) === util.normalizeEtag(dir.etag)`.
  3. The remote target has not changed (`previousTarget` matches `currentTarget`).
  4. At least one previous full sync succeeded for that target (indicated by `remoteTarget !== ""`).
- When pruned, synthesize cached `RemoteItem` entries for all descendants of `dir.path` from `cachedRecords` (marking `mtime = record.remoteMtime`, `etag = record.etag`, `size = record.size`) without issuing child `PROPFIND` requests.
- **Safety Fallback:** If a root `PROPFIND` returns an empty ETag or a server/proxy does not propagate collection ETags (configurable or detectable via a periodic full-walk cadence, for example every 10th sync or manual force-full option), perform a full `walkRemote()` walk.

### 2.3. Compatibility Constraints
- Zero external dependencies; uses standard `d:getetag` already requested in `PROPFIND_XML_BODY`.
- Preserves strict path boundary checks (`/`) when collecting descendants of a pruned directory (`descendantPath.startsWith(\`${dirPath}/\`)`).
- Desktop and Mobile compatible (`isDesktopOnly: false`).

## 3. Verification Plan
- `tests/client.test.ts`:
  - Skips child `PROPFIND` calls when a directory's ETag matches the cached state record and emits cached descendants accurately.
  - Descends normally when the directory's ETag changed, is empty, or is absent from `stateRecords`.
  - Enforces strict `/` boundary so pruning folder `Notes` never synthesizes or skips `NotesArchive/doc.md`.
- `tests/engine.test.ts`:
  - Verifies local edits and local deletions inside a pruned remote subtree still upload or delete remotely as expected.
  - Verifies remote-target reset disables pruning and performs a full remote walk.

## 4. Implementation Steps
1. Build a descendant index helper in `src/sync/engine.ts` keyed by normalized parent folder with strict `/` boundary matching.
2. Extend `WebDavClient.walkRemote()` with an optional subtree-pruning callback in `src/webdav/client.ts`.
3. Wire `SyncEngine.runSync()` to pass the pruning callback only when `stateData.remoteTarget` matches `currentTarget`, and fall back to a full walk when directory ETags are missing.
4. Add unit tests in `tests/client.test.ts` and `tests/engine.test.ts` and run full verification.
