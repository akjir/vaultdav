# Proposal 012: Incremental Folder ETag Pruning for Remote Discovery

- **Status:** Implemented
- **Date:** 2026-12-09
- **Scope:** `src/types.ts`, `src/webdav/xml_parser.ts`, `src/webdav/client.ts`, `src/sync/state.ts`, `src/sync/engine.ts`, `tests/xml_parser.test.ts`, `tests/client.test.ts`, `tests/state.test.ts`, `tests/engine.test.ts`

## 1. Objective
`WebDavClient.walkRemote()` currently executes a breadth-first `PROPFIND` (`Depth: 1`) across every remote directory on every sync cycle. On large vaults with hundreds of folders, this generates high request volume and latency even when nothing changed remotely. Nextcloud propagates child modifications up to ancestor collection `d:getetag` values, allowing VaultDAV to run one root `PROPFIND` (`Depth: 1`), skip descending into unchanged remote subdirectories whose persisted `SyncStateStore` ETag matches, and fall back automatically to periodic full walks for safety.

## 2. Technical Design

### 2.1. Types and Root Collection ETag Extraction (`src/types.ts`, `src/webdav/xml_parser.ts`)
- Add alphabetically sorted interfaces in `src/types.ts` and extend `SyncStateData` (keeping `version: 1`):
  ```typescript
  export interface MultiStatusResult {
      items: RemoteItem[];
      self: RemoteItem | null;
  }

  export interface RemoteWalkOptions {
      canPruneDirectory?: (dir: RemoteItem) => RemoteItem[] | null;
      onFullWalkFallback?: () => void;
  }

  export interface SyncStateData {
      records: Record<string, SyncStateRecord>;
      remoteTarget?: string;
      syncsSinceFullWalk?: number;
      version: number;
  }
  ```
- In `src/webdav/xml_parser.ts`, add `export function parseMultiStatusWithSelf(xmlText: string, username: string, remoteBaseDir: string, queriedDirPath: string = ""): MultiStatusResult` (placed alphabetically after `parseMultiStatus`):
  - Keep all existing XML size (`MAX_XML_BODY_LENGTH`), DTD/ENTITY rejection, root `multistatus`, path boundary, and `inScopeCount === 0` error invariants unchanged.
  - When a response matches `queriedDirPath` (`parsed.path === normalizedQueriedDir || lowerParsedPath === lowerQueriedDir`), validate `parsed.isDirectory` (throwing `"Invalid WebDAV XML response: queried path is not a directory"` otherwise), record `if (self === null) { self = parsed; }`, increment `inScopeCount`, and continue without adding `self` to `items`.
  - Return `{ items, self }`.
- Delegate `export function parseMultiStatus(...)` directly to `parseMultiStatusWithSelf(...).items` so all existing callers and tests behave identically.

### 2.2. Periodic Full-Walk Counter Persistence (`src/sync/state.ts`)
- Define top-level constant `MAX_SYNCS_SINCE_FULL_WALK: number = 1000` (sorted alphabetically) and helper `sanitizeSyncsSinceFullWalk(value: unknown): number | undefined`:
  - Return `undefined` unless `typeof value === "number" && Number.isFinite(value) && Number.isSafeInteger(value) && value >= 0`.
  - Otherwise return `Math.min(MAX_SYNCS_SINCE_FULL_WALK, value)`.
- Track `private syncsSinceFullWalk: number | undefined = undefined;` on `SyncStateStore`:
  - `undefined` indicates no clean full walk has completed for the current `remoteTarget` (fresh state, `v1` state upgraded from older versions without the field, post-`clear()`, post-`resetForRemoteTarget()`, or an incomplete/failed initial full sync).
  - Add alphabetically sorted public methods `getSyncsSinceFullWalk(): number | undefined` and `setSyncsSinceFullWalk(count: number | undefined): void` (passing `count` through `sanitizeSyncsSinceFullWalk()`).
  - In `load()`, deserialize `this.syncsSinceFullWalk = sanitizeSyncsSinceFullWalk(parsedObj.syncsSinceFullWalk)` and include `result.syncsSinceFullWalk = this.syncsSinceFullWalk` only when `!== undefined`. Reset `this.syncsSinceFullWalk = undefined` on missing, oversized, corrupted, or malformed state files.
  - In `save()`, include `payload.syncsSinceFullWalk = this.syncsSinceFullWalk` only when `!== undefined` (preserving exact existing JSON layout when unset and keeping `CURRENT_STATE_VERSION = 1`).
  - In `clear()` and `resetForRemoteTarget(target)`, reset `this.syncsSinceFullWalk = undefined`.

### 2.3. Subtree Pruning in `walkRemote()` (`src/webdav/client.ts`)
- Add private helper `private async listDirectoryWithSelf(dirPath: string): Promise<MultiStatusResult>` (placed alphabetically after `listDirectory`) that sends the existing `PROPFIND` (`Depth: 1`) request and parses the response with `parseMultiStatusWithSelf()`. Delegate `listDirectory(dirPath)` to `(await this.listDirectoryWithSelf(dirPath)).items`.
- Extend `public async walkRemote(options?: RemoteWalkOptions): Promise<RemoteItem[]>`:
  - Keep `WebDavClient` decoupled from `SyncStateRecord` and `SyncStateStore`.
  - Initialize `let activePruneFn = options?.canPruneDirectory;`.
  - Always issue the root `PROPFIND` (`Depth: 1`) on `""`. When `activePruneFn !== undefined`, call `this.listDirectoryWithSelf("")` for the root batch:
    - If `rootResult.self === null || util.normalizeEtag(rootResult.self.etag) === ""`, set `activePruneFn = undefined` and invoke `options?.onFullWalkFallback?.()` so the walk falls back immediately to a full breadth-first traversal.
  - For each discovered subdirectory `item` (`item.isDirectory && !visitedLowerDirs.has(lowerPath) && depth < util.MAX_WALK_DEPTH`), mark `visitedLowerDirs.add(lowerPath)` and evaluate pruning when `activePruneFn !== undefined && util.normalizeEtag(item.etag) !== ""`:
    - Call `const cachedDescendants: RemoteItem[] | null = activePruneFn(item)`.
    - Callback contract: `null` means do not prune (push `item.path` to `currentQueue` for normal `PROPFIND` descent); `RemoteItem[]` (including `[]` for an unchanged empty directory) means prune (skip child `PROPFIND` on `item.path` and ingest the returned descendants).
    - Validate every synthesized descendant in `cachedDescendants` with defense-in-depth guards before pushing to `discovered`:
      1. `const normDescPath: string = util.normalizeVaultPath(descendant.path);`
      2. Strict exact-case `/` prefix boundary: `normDescPath !== "" && normDescPath.startsWith(`${item.path}/`)` (rejects self, traversal, wrong casing, and sibling prefixes such as `NotesArchive/doc.md` when pruning `Notes`).
      3. `!util.isExcludedPath(normDescPath, this.configDir)` and `util.getPathDepth(normDescPath) <= util.MAX_WALK_DEPTH`.
      4. `seenLowerPaths` case-collision deduplication (skip duplicates; log a warning if exact casing collides with an already seen path).
      5. Compute `const isDescDir: boolean = Boolean(descendant.isDirectory);` and mark `visitedLowerDirs.add(descLower)` when `isDescDir` is `true`.
      6. Construct a complete sanitized `RemoteItem`:
         - `etag: util.normalizeEtag(descendant.etag)`
         - `href`: use `trimmedHref` when `typeof descendant.href === "string"`, `trimmedHref !== ""`, and `!util.hasControlChars(trimmedHref)`; otherwise `this.buildResourceUrl(normDescPath, isDescDir)`
         - `isDirectory: isDescDir`
         - `mtime: util.toSecondPrecision(descendant.mtime)`
         - `path: normDescPath`
         - `size: isDescDir ? 0 : (Number.isSafeInteger(descendant.size) && descendant.size >= 0 ? descendant.size : 0)`
  - When `activePruneFn === undefined`, `util.normalizeEtag(item.etag) === ""`, or `activePruneFn(item)` returns `null`, push `item.path` onto `currentQueue` and descend normally (including pruning deeper unchanged subtrees discovered inside a changed parent directory).

### 2.4. Descendant Index, `runSync()` Ordering, and Post-Execution Directory ETag Reconciliation (`src/sync/engine.ts`)
- Define top-level constant `FULL_WALK_CADENCE: number = 10` (sorted alphabetically) in `src/sync/engine.ts`.
- Export pure helper `export function createDirectoryPruner(records: Readonly<Record<string, SyncStateRecord>>, configDir: string = ""): (dir: RemoteItem) => RemoteItem[] | null` (placed alphabetically in `src/sync/engine.ts`):
  - Single-pass O(N * depth) index build over `Object.entries(records)` using `Map`/`Set` (zero nested per-folder scans):
    - Normalize each key (`normPath = util.normalizeVaultPath(rawKey)`), skipping empty, excluded (`util.isExcludedPath(normPath, configDir)`), and depth > `util.MAX_WALK_DEPTH` entries.
    - Track `seenPathCasingByLower: Map<string, string>` and `ancestorCaseMismatchLower: Set<string>` across `util.getFolderLevels(normPath, true)` (including leaf segments so file-vs-folder case collisions inside a subtree are caught): if any two state entries disagree on any prefix's casing, or if `typeof record.path === "string" && record.path !== "" && util.normalizeVaultPath(record.path) !== normPath`, mark that lowercase prefix and all of its ancestors in `ancestorCaseMismatchLower` so mixed-case or inconsistent state subtrees are never pruned.
    - When `record.isDirectory === true` and `util.normalizeVaultPath(record.path) === normPath`, store `{ ...record, path: normPath }` in `dirRecordByExactPath: Map<string, SyncStateRecord>` under `normPath`.
    - For every strict ancestor folder in `util.getFolderLevels(normPath, false)`, verify `normPath.startsWith(`${ancestor}/`)` and append `{ ...record, path: normPath }` to `descendantsByDir.get(ancestor)`.
  - Returned `canPruneDirectory(dir: RemoteItem): RemoteItem[] | null`:
    1. Return `null` if `!dir.isDirectory`.
    2. Normalize `const normDir: string = util.normalizeVaultPath(dir.path)`; return `null` if `normDir === "" || normDir !== dir.path || util.isExcludedPath(normDir, configDir)`.
    3. Compute `const remoteEtag: string = util.normalizeEtag(dir.etag)`; return `null` if `remoteEtag === ""`.
    4. Return `null` if `ancestorCaseMismatchLower.has(normDir.toLowerCase())`.
    5. Look up `const stateRecord: SyncStateRecord | undefined = dirRecordByExactPath.get(normDir)`. Return `null` unless `stateRecord !== undefined && stateRecord.isDirectory === true && stateRecord.path === normDir`.
    6. Compute `const stateEtag: string = util.normalizeEtag(stateRecord.etag)`; return `null` if `stateEtag === "" || stateEtag !== remoteEtag`.
    7. Map `descendantsByDir.get(normDir) ?? []` to `RemoteItem[]` (`etag: util.normalizeEtag(rec.etag)`, `href: ""`, `isDirectory: rec.isDirectory`, `mtime: util.toSecondPrecision(rec.remoteMtime)`, `path: rec.path`, `size: rec.isDirectory ? 0 : rec.size`) and return the array (`[]` when the cached directory is empty).
- Reorder `SyncEngine.runSync()` so state loading precedes remote discovery without mutating `stateStore` if discovery throws:
  1. Keep `await this.client.ensureRemoteBaseDir();` first.
  2. Load state next: `const stateData: SyncStateData = await this.stateStore.load();`.
  3. Compute read-only pruning eligibility from `currentTarget`, `previousTarget`, and `stateData.syncsSinceFullWalk`:
     - `hasMatchingTarget = currentTarget !== "" && previousTarget !== "" && normalizeRemoteTargetKey(previousTarget) === normalizeRemoteTargetKey(currentTarget)`
     - `shouldAttemptPruning = hasMatchingTarget && stateData.syncsSinceFullWalk !== undefined && stateData.syncsSinceFullWalk < FULL_WALK_CADENCE - 1`
     - When `shouldAttemptPruning` is `true`, create `walkOptions: RemoteWalkOptions = { canPruneDirectory: createDirectoryPruner(stateData.records, this.configDir), onFullWalkFallback: () => { fellBackToFullWalk = true; } }`.
  4. Run discovery in parallel: `const [remoteItems, localItems] = await Promise.all([walkOptions !== undefined ? this.client.walkRemote(walkOptions) : this.client.walkRemote(), this.walkLocal(walkWarnings)]);` (if either throws, `stateStore` remains untouched).
  5. Apply existing target-mismatch reset (`resetForRemoteTarget`) or initial target assignment (`setRemoteTarget`), then run `buildSyncPlan(...)` and `executePlan(...)`.
  6. Update `syncsSinceFullWalk` after `executePlan()` returns (only when `currentTarget !== ""`, matching the existing target guard):
     - `const performedFullWalk: boolean = !shouldAttemptPruning || fellBackToFullWalk;`
     - `const previousCount: number | undefined = this.stateStore.getSyncsSinceFullWalk();`
     - If `performedFullWalk`: set `this.stateStore.setSyncsSinceFullWalk(0)` only when `result.errors.length === 0` (if a full walk finishes with errors, do not reset so the next sync performs a full walk again).
     - Else (pruned walk): set `this.stateStore.setSyncsSinceFullWalk(Math.min(FULL_WALK_CADENCE - 1, (stateData.syncsSinceFullWalk ?? 0) + 1))`.
     - Persist with `await this.stateStore.save()` when `shouldPersistTarget` is `true` or `this.stateStore.getSyncsSinceFullWalk() !== previousCount` (avoiding redundant writes when `fellBackToFullWalk` keeps `0 === 0`).
     - Cadence result: 1 clean full walk (`0`) followed by up to 9 pruned syncs (`1..9`), then sync 10 triggers a full walk (`9 >= FULL_WALK_CADENCE - 1`).
- Replace early directory ETag persistence in `SyncEngine.executePlan()` with a **post-execution directory ETag reconciliation phase** so incomplete, errored, mutated, type-conflicted, or case-mismatched subtrees never commit stale or unsafe directory ETags:
  - Phase 1 (`noop`): when `isDir === true` and `existing === undefined`, initialize the new directory record with `etag: ""` (not `remote.etag`) so a mid-sync crash never leaves an unverified ETag on disk. Do not modify existing directory records in Phase 1.
  - Phase 2 (`create_remote_dir` / `create_local_dir`): keep `etag: ""` on creation (do not issue an extra `PROPFIND` after `MKCOL`, because subsequent uploads into the new folder immediately mutate its remote ETag anyway).
  - Track `taintedDirsLower: Set<string>` and `deletedRemotePathsLower: Set<string>` across all execution phases using `taintDirectoryChain(targetPath, includeSelf)` (`util.getFolderLevels(targetPath, includeSelf)` lowercased):
    - Taint on **any error** in directory creation (`includeSelf: true`), file deletion (`includeSelf: false`), directory deletion (`includeSelf: true`), or transfer/conflict (`includeSelf: false`).
    - Taint on **any remote mutation**: `create_remote_dir` (`includeSelf: true`), `delete_remote` file (`includeSelf: false`, also record in `deletedRemotePathsLower`), `delete_remote` directory (`includeSelf: true`, also record in `deletedRemotePathsLower`), `upload` (`includeSelf: false`), `conflict` with `resolution === "keep_both"` or `"newest_wins_local"` (`includeSelf: false`, plus `outcome.conflictCopyPath` if present), and unexpected `null` conflict outcome (`includeSelf: false`).
    - Read-only remote operations (`download`, `create_local_dir`, `delete_local`, and `identical`/`newest_wins_remote` conflicts) do not taint when they succeed cleanly.
  - After Phase 5 transfers settle (before returning `result`), run post-execution reconciliation:
    1. **Surviving remote audit:** Iterate `remoteItems` (skipping empty, excluded, and `deletedRemotePathsLower` entries), recording surviving exact paths in `survivingRemoteExactPaths` and remote directories in `remoteDirsByExactPath` (tainting if two remote directories collide case-insensitively). For each surviving remote item, look up `record = this.stateStore.getRecord(normRemotePath)`. If `record === undefined`, `record.path !== normRemotePath` (local/remote case mismatch or collision), `record.isDirectory !== item.isDirectory` (type conflict), or `(!item.isDirectory && isRemoteModified(item, record))` (unsynced file delta or concurrent edit between `PROPFIND` and `GET`), call `taintDirectoryChain(normRemotePath, item.isDirectory)`.
    2. **State orphan audit:** Read `currentRecords = this.stateStore.getAll()` once. For every record whose `record.path` is not in `survivingRemoteExactPaths`, call `taintDirectoryChain(record.path, record.isDirectory)` so no directory with state entries absent from `remoteItems` commits an ETag.
    3. **Commit or clear directory ETags:**
       - For every directory record in `currentRecords` whose `record.path.toLowerCase()` is in `taintedDirsLower`: if `record.etag !== ""`, upsert `{ ...record, etag: "" }` and mark `reconciledDirty = true`.
       - For every `[exactDirPath, remoteDir]` in `remoteDirsByExactPath` not in `taintedDirsLower`: look up `existing = this.stateStore.getRecord(exactDirPath)`. Require `existing !== undefined && existing.isDirectory && existing.path === exactDirPath`. Compute `normalizedRemoteEtag = util.normalizeEtag(remoteDir.etag)` and `remoteMtime = util.toSecondPrecision(remoteDir.mtime)`. If `existing.etag !== normalizedRemoteEtag || existing.remoteMtime !== remoteMtime`, upsert `{ ...existing, etag: normalizedRemoteEtag, lastSyncTime: now, remoteMtime }` and mark `reconciledDirty = true` (including clearing stale cached ETag to `""` if the server stopped returning an ETag).
    4. If `reconciledDirty`, call `await this.stateStore.save()`.

### 2.5. Compatibility, Security, and Scope Constraints
- Zero external dependencies; uses standard `d:getetag` already requested in `PROPFIND_XML_BODY` via Obsidian `requestUrl` (`isDesktopOnly: false`, Desktop/Android/iOS compatible).
- Adds zero UI strings, commands, settings (`VaultDavSettings`), CSS rules, or Obsidian APIs newer than `minAppVersion: "1.13.2"` (no `ui/sentence-case`, `settings-tab/*`, or `tests/obsidian_linter.test.ts` impact).
- Enforces `Vault#configDir` isolation, `util.MAX_WALK_DEPTH`, strict exact-case `/` prefix boundaries, `Number.isFinite()` / `Number.isSafeInteger()` numeric bounds (`MAX_SYNCS_SINCE_FULL_WALK`, `FULL_WALK_CADENCE`), prototype-safe lookups (`Map`), and zero credential/ETag secret leaks in logs.
- Preserves an acyclic module import DAG (`types.ts` <- `xml_parser.ts` <- `client.ts`; `types.ts` <- `state.ts` <- `engine.ts`).

## 3. Verification Plan
- `tests/xml_parser.test.ts`:
  - Verifies `parseMultiStatusWithSelf()` returns both child `items` and the root or subdirectory `self` entry with normalized `etag`.
  - Returns `self: null` when the server omits the self-entry while still returning valid in-scope children, and continues to reject non-directory self-entries and zero in-scope responses.
  - Verifies `parseMultiStatus()` behavior remains identical for all existing cases.
- `tests/client.test.ts`:
  - Skips child `PROPFIND` calls when `canPruneDirectory` returns cached descendants (`RemoteItem[]`) for a directory with a non-empty ETag, populates `href` via `buildResourceUrl()`, normalizes `etag`/`mtime`/`size`, and skips `PROPFIND` cleanly for unchanged empty directories (`[]`).
  - Disables pruning and invokes `onFullWalkFallback()` when the root `PROPFIND` self-entry has an empty ETag or is absent.
  - Descends normally when a directory has an empty ETag or `canPruneDirectory` returns `null`, while still pruning unchanged nested subdirectories inside a changed parent folder.
  - Enforces strict exact-case `/` prefix boundary, `util.isExcludedPath` (including dynamic `configDir`), `util.MAX_WALK_DEPTH`, and `seenLowerPaths` deduplication on synthesized descendants (pruning `Notes` never emits `NotesArchive/doc.md`, `notes/doc.md`, `../escape.md`, or `<configDir>/x`).
- `tests/state.test.ts`:
  - Persists, reloads, and sanitizes `syncsSinceFullWalk` while keeping `version: 1` and omitting the field from JSON when `undefined`.
  - Rejects negative, fractional, non-finite, non-numeric, and oversized values (clamping valid integers to `MAX_SYNCS_SINCE_FULL_WALK` and treating invalid values as `undefined`).
  - Resets `syncsSinceFullWalk` to `undefined` in `clear()`, `resetForRemoteTarget()`, and corrupted/oversized file fallbacks.
- `tests/engine.test.ts`:
  - Unit-tests `createDirectoryPruner()` directly for exact-case lookup, `[]` empty directory pruning, `null` returns on empty/mismatched ETags, strict `/` boundary isolation, and rejection of mixed-case or key-mismatched state subtrees.
  - Verifies first clean full walk commits untainted directory ETags (including after `noop` and `create_local_dir`) and sets `syncsSinceFullWalk = 0`, enabling pruning on sync 2.
  - Verifies existing `v1` state without `syncsSinceFullWalk` performs one clean full walk on upgrade before pruning activates.
  - Verifies local edits, local additions, and local deletions inside a pruned remote subtree still upload or delete remotely, and taint ancestor directory ETags to `""` so the following sync refreshes their new remote ETags.
  - Verifies partial-sync errors (failed download, failed local delete, failed upload) taint ancestor directory ETags to `""` and prevent failed full walks from setting `syncsSinceFullWalk = 0`, ensuring missed files are never hidden on subsequent syncs.
  - Verifies directories containing file/folder type conflicts or local-vs-remote path case mismatches never persist a prunable ETag and are never pruned.
  - Verifies remote-target switch disables pruning, resets `syncsSinceFullWalk`, and performs a full walk, while discovery failures (`walkRemote` or `walkLocal` throwing) leave `stateStore` unmutated.
  - Verifies the periodic full-walk cadence triggers a full walk on every 10th sync (`syncsSinceFullWalk === FULL_WALK_CADENCE - 1`) and resets to `0` on clean completion, and verifies root empty-ETag fallback resets the counter when clean.

## 4. Implementation Steps
1. Add `MultiStatusResult`, `RemoteWalkOptions`, and optional `syncsSinceFullWalk?: number` on `SyncStateData` (sorted alphabetically) in `src/types.ts`.
2. Add `parseMultiStatusWithSelf()` in `src/webdav/xml_parser.ts` and delegate `parseMultiStatus()` to it.
3. Add `MAX_SYNCS_SINCE_FULL_WALK`, `sanitizeSyncsSinceFullWalk()`, `getSyncsSinceFullWalk()`, and `setSyncsSinceFullWalk()` in `src/sync/state.ts`, integrating `syncsSinceFullWalk` into `load()`, `save()`, `clear()`, and `resetForRemoteTarget()`.
4. Add `listDirectoryWithSelf()` and extend `walkRemote(options?: RemoteWalkOptions)` in `src/webdav/client.ts` with root ETag fallback and defense-in-depth descendant validation.
5. Add `FULL_WALK_CADENCE` and `createDirectoryPruner()` in `src/sync/engine.ts`, reorder `runSync()` to evaluate read-only pruning eligibility before discovery and update `syncsSinceFullWalk` after execution, and replace early Phase 1 directory ETag persistence in `executePlan()` with post-execution directory ETag reconciliation.
6. Add unit tests across `tests/xml_parser.test.ts`, `tests/client.test.ts`, `tests/state.test.ts`, and `tests/engine.test.ts`, then run `scripts/verify.sh` (mechanical rules, `typecheck`, `test`, and `build`).

