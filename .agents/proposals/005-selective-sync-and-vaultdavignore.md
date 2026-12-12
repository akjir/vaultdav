# Proposal 005: Selective Sync and .vaultdavignore

- **Status:** Implemented
- **Date:** 2026-10-15
- **Scope:** `src/types.ts`, `src/utilities.ts`, `src/settings.ts`, `src/sync/state.ts`, `src/webdav/client.ts`, `src/sync/watcher.ts`, `src/sync/engine.ts`, `src/main.ts`, `README.md`, `AGENTS.md`, `tests/utilities.test.ts`, `tests/settings.test.ts`, `tests/state.test.ts`, `tests/client.test.ts`, `tests/watcher.test.ts`, `tests/engine.test.ts`, `tests/main.test.ts`, `tests/obsidian_linter.test.ts`

## 1. Objective
`util.isExcludedPath()` currently blocks only mandatory system paths: invalid or control-character paths, the dynamic `Vault#configDir` directory, all hidden dot-files and dot-folders (for example `.git/`, `.trash/`, `.svn/`, `.DS_Store`, and `.vaultdavignore`), `node_modules/`, `Thumbs.db`, and `desktop.ini`. Users with large local media folders, PDFs, or backup directories cannot exclude additional vault paths from synchronization. This proposal adds device-local selective sync rules via plugin settings and an optional vault-root `.vaultdavignore` file, compiled once per run into linear-time prefix-closed matchers and enforced across full sync, remote traversal, incremental folder ETag pruning, and real-time targeted sync.

## 2. Technical Design

### 2.1. Types, Constants, and Settings (`src/types.ts`, `src/utilities.ts`, `src/settings.ts`, `src/main.ts`)
- Extend `src/types.ts` with:
  ```typescript
  export interface CompiledIgnoreRule {
      readonly anchored: boolean;
      readonly segments: ReadonlyArray<string>;
  }
  ```
  - Add `ignorePatterns: string` to `VaultDavSettings` (default: `""`).
  - Add `customIgnoreMatchers?: ReadonlyArray<CompiledIgnoreRule>` to `RemoteWalkOptions`.
  - Add `ignoreRulesSignature?: string` to `SyncStateData`.
- Define module top-level constants in `src/utilities.ts` (and expose them on `util`):
  - `MAX_IGNORE_COMPILE_WARNINGS: number = 10`
  - `MAX_IGNORE_FILE_BYTES: number = 64 * 1024`
  - `MAX_IGNORE_PATTERN_LENGTH: number = 256`
  - `MAX_IGNORE_PATTERNS: number = 500`
  - `VAULTDAV_IGNORE_FILE_PATH: string = ".vaultdavignore"`
- `.vaultdavignore` starts with `.` and remains permanently excluded by the mandatory leading-dot segment rule in `util.isExcludedPath()`. Each device maintains its own `.vaultdavignore` without syncing it across devices.
- Add `sanitizeIgnorePatterns(value: unknown): string` in `src/settings.ts`:
  - Return `DEFAULT_SETTINGS.ignorePatterns` (`""`) for non-string values.
  - Normalize `\r\n` and `\r` to `\n`, strip forbidden control characters (`<= 0x1f` except `\n` and `\t`, and `0x7f`) without control-character regex literals, and truncate to `MAX_IGNORE_FILE_BYTES` UTF-16 code units.
- Add `ignorePatterns: ""` to `DEFAULT_SETTINGS` (`src/settings.ts`), load and sanitize it in `VaultDavPlugin.loadSettings()`, and persist it in `VaultDavPlugin.persistSettingsData()` (`src/main.ts`).
- Add a declarative `SettingTextAreaControl` (`type: "textarea"`) entry in `VaultDavSettingTab.getSettingDefinitions()` under the `"Advanced sync"` group (Obsidian `>=1.13.2`, strict Sentence case) and wire `"ignorePatterns"` in `getControlValue()` and `setControlValue()`:
  - `name`: `"Ignore patterns"`
  - `desc`: `"Newline-separated glob patterns or folder paths to exclude from synchronization (for example, assets/** or *.pdf)."`
  - `control`: `{ defaultValue: DEFAULT_SETTINGS.ignorePatterns, key: "ignorePatterns", placeholder: "Assets/**\n*.pdf", rows: 4, type: "textarea" }`

### 2.2. Zero-Dependency Linear-Time Glob Compiler (`src/utilities.ts`)
To comply with Zero External Dependencies, Zero Hot-Path Allocations, `isDesktopOnly: false`, and strict ReDoS prevention (no backtracking `RegExp` built from user input), compile rules into immutable `CompiledIgnoreRule` structs once before traversal:
```typescript
export function compileIgnorePatterns(
    rawInputs: ReadonlyArray<string>,
    warnings?: string[]
): ReadonlyArray<CompiledIgnoreRule>;

export function computeIgnoreRulesSignature(
    matchers: ReadonlyArray<CompiledIgnoreRule>
): string;
```
- **Hoisted Module-Top-Level Patterns:** Define `CONSECUTIVE_SLASHES_REGEX = /\/{2,}/g`, `LINE_SPLIT_REGEX = /\r?\n/`, and `MULTI_STAR_REGEX = /\*{2,}/g` at module top-level (zero per-file or per-pattern `RegExp` allocations).
- **Rule Parsing:**
  1. Strip a leading UTF-8 BOM (`\uFEFF`) from each input string, split on `LINE_SPLIT_REGEX`, and trim each line.
  2. Discard empty lines and comment lines starting with `#`. Negation (`!`) is not supported; a leading `!` matches literally (supporting Obsidian folder conventions such as `!Inbox/`).
  3. Reject lines longer than `MAX_IGNORE_PATTERN_LENGTH` (256) before and after `.normalize("NFC")`, and reject lines where `hasControlChars(line)` is `true` (catching embedded `\t`, `\0`, and other control chars after trimming).
  4. Replace `\` with `/`, record `hasSlash = normalized.includes("/")` before stripping leading and trailing `/`, collapse consecutive `/` via `CONSECUTIVE_SLASHES_REGEX`, and reject empty results (such as `/` or `///`).
  5. Split on `/` into segments; reject the entire pattern if any segment is dots-only (`.` or `..` or `...` via `DOTS_ONLY_REGEX`).
  6. Lowercase each segment; for segments other than exact `"**"`, collapse consecutive `*` via `MULTI_STAR_REGEX`. Collapse adjacent `"**"` segments into a single `"**"`, and strip trailing `"**"` segments when at least one preceding segment remains (redundant under prefix-closure).
  7. Set `anchored = hasSlash` (patterns with any leading, internal, or trailing `/` anchor to vault root unless prefixed by `**/`; single-segment patterns without `/` match any segment at any depth).
  8. Cap total compiled rules at `MAX_IGNORE_PATTERNS` (500). Record rejected-rule diagnostics in `warnings` up to `MAX_IGNORE_COMPILE_WARNINGS` (10) plus at most one truncation warning when the 500-rule cap is reached.
- **Linear-Time Prefix-Closed Matching Semantics:**
  - `matchGlobSegment(patternSegment, pathSegment)`: exact `===` fast path when neither `*` nor `?` is present; otherwise iterative two-pointer `*` (0+ non-`/` chars) and `?` (1 non-`/` char) matcher in `O(|patternSegment| * |pathSegment|)` worst-case time with zero allocations. Regex metacharacters (`.`, `+`, `^`, `$`, `(`, `)`, `[`, `]`, `{`, `}`, `|`) compare literally.
  - **Prefix-Closure Invariant:** For every normalized path `P` and descendant `P/C`, if a compiled rule matches `P`, it MUST also match `P/C`. This guarantees consistency between directory pruning during local/remote walks and file-level checks in `buildSyncPlan()`, preventing unintended remote or local deletions when a folder matches a rule (for example `Assets`, `Assets/`, `Assets/*`, or `*.tmp` matching folder `backup.tmp/`).
  - Unanchored rules (`anchored: false`, 1 segment): match iff any segment of `path` satisfies `matchGlobSegment(rule.segments[0], segment)` (for example `*.pdf` matches `doc.pdf`, `a/b/doc.pdf`, and `dir.pdf/note.md`).
  - Anchored rules (`anchored: true`): iterative two-pointer segment matcher where exact `"**"` matches zero or more path segments, returning `true` immediately once all `rule.segments` match any prefix `pathSegments[0..k]` (for example `Assets/` and `Assets/**` match `Assets` and `Assets/img/a.png`; `Archive/2024/*.zip` matches `Archive/2024/a.zip` at root only; `**/temp/**` matches `temp`, `a/temp`, and `a/temp/x/y`).
- **Rule Signature (`computeIgnoreRulesSignature`):**
  - Return `""` when `matchers.length === 0`.
  - Otherwise compute a deterministic fixed-length fingerprint over canonical rule tuples (`(rule.anchored ? "A:" : "U:") + rule.segments.join("/")` separated by `"\n"`) using two independent 32-bit FNV-1a passes formatted as `v1:<count>:<hexA><hexB>` (ASCII only, max 32 chars, storing no user path names in `sync-state.json`).

### 2.3. Exclusion Evaluation, `.vaultdavignore` Loading, and Safe State Pruning (`src/utilities.ts`, `src/sync/state.ts`, `src/webdav/client.ts`, `src/sync/engine.ts`)
- Extend `util.isExcludedPath` while preserving the existing `configDir` second parameter:
  ```typescript
  export function isExcludedPath(
      path: string,
      configDir: string = "",
      customMatchers?: ReadonlyArray<CompiledIgnoreRule>
  ): boolean;
  ```
  - Always evaluate all mandatory exclusions first (`hasControlChars`, invalid/empty `normalizeVaultPath`, dynamic `configDir` boundary check, leading-`.` segment check, and `IGNORED_SEGMENTS_LOWER`). Mandatory exclusions cannot be overridden.
  - When `customMatchers !== undefined && customMatchers.length > 0`, test each rule against the already-split lowercase `segments` array without extra allocations.
  - Callers scoped to plugin storage, `remoteBaseDir`, or active conflict listing (`src/sync/storage.ts`, `src/settings.ts`, `src/webdav/client.ts` `remoteBaseDir` / `resolveScopedPath`, and `src/ui/sync_log_view.ts`) continue calling the 2-argument mandatory form unchanged.
- **State Store Extensions (`src/sync/state.ts`):**
  - Persist optional `ignoreRulesSignature` (validated against `/^[a-z0-9:_-]{1,64}$/` on `load()`, omitted when `""`, cleared on `clear()` and `resetForRemoteTarget()`) with `getIgnoreRulesSignature()` and `setIgnoreRulesSignature(signature: string)`.
  - Add `pruneExcludedRecords(customMatchers?: ReadonlyArray<CompiledIgnoreRule>): number` to remove every record matching `util.isExcludedPath(path, this.configDir, customMatchers)` via `this.removeRecord(path)` and return the count removed.
- **Fail-Closed `.vaultdavignore` Loading (`SyncEngine.loadCustomIgnoreMatchers`):**
  - Signature: `loadCustomIgnoreMatchers(warnings?: SyncLogEvent[], signal?: AbortSignal): Promise<ReadonlyArray<CompiledIgnoreRule>>`.
  - Check `util.throwIfAborted(signal)` before and after every `await`.
  - If `typeof this.vault.adapter.exists === "function"` and `await this.vault.adapter.exists(VAULTDAV_IGNORE_FILE_PATH)` is `true`:
    - If `typeof this.vault.adapter.stat === "function"`, stat `VAULTDAV_IGNORE_FILE_PATH`. Fail closed by throwing an `Error` if `stat !== null && stat.type === "folder"`, or if `stat !== null && Number.isFinite(stat.size) && stat.size > MAX_IGNORE_FILE_BYTES`.
    - Read text via `await this.vault.adapter.read(VAULTDAV_IGNORE_FILE_PATH)`. If reading throws (other than `SyncCancelledError`) and a re-check of `adapter.exists(VAULTDAV_IGNORE_FILE_PATH)` returns `false`, treat the file as absent; otherwise rethrow to fail closed so ignored paths are never silently uploaded or deleted on read failure.
    - Reject if `raw.length > MAX_IGNORE_FILE_BYTES` or `new TextEncoder().encode(raw).byteLength > MAX_IGNORE_FILE_BYTES` by throwing an `Error` (fail closed).
  - Compile `[this.settings.ignorePatterns, ignoreFileContent]` via `util.compileIgnorePatterns(...)`, emitting any compiler warnings via `log.warn()` and pushing `{ kind: "warning", message }` events into `warnings`.
- **Remote and Local Discovery Enforcement (`src/webdav/client.ts`, `src/sync/engine.ts`):**
  - `WebDavClient.walkRemote(options?: RemoteWalkOptions)` forwards `options?.customIgnoreMatchers` into `processWalkDirectoryChildren()` and `ingestPrunedDescendants()`, checking `util.isExcludedPath(path, this.configDir, customIgnoreMatchers)` so excluded remote directories are neither recorded nor descended into via `PROPFIND`.
  - `SyncEngine.walkLocal(warnings?, signal?, customMatchers?)` checks `util.isExcludedPath(path, this.configDir, customMatchers)` on folders and files so excluded local directories are neither stat'd nor descended into.
  - `createDirectoryPruner(records, configDir = "", customMatchers?)` passes `customMatchers` to `util.isExcludedPath(...)`.
  - In `SyncEngine.runSync(signal?)`:
    1. Load `customMatchers` via `loadCustomIgnoreMatchers(walkWarnings, signal)` before remote/local discovery (and before `ensureRemoteBaseDir`, failing fast with zero network calls on oversized/unreadable `.vaultdavignore`).
    2. Compute `currentIgnoreSig = util.computeIgnoreRulesSignature(customMatchers)` and require `hasMatchingIgnoreRules = (stateData.ignoreRulesSignature ?? "") === currentIgnoreSig` alongside `hasMatchingTarget` for `shouldAttemptPruning`. Any rule addition, edit, or removal forces one full remote walk so newly un-ignored remote files inside unchanged ETag folders are discovered immediately.
    3. Pass `customIgnoreMatchers` in `RemoteWalkOptions` (when non-empty), `createDirectoryPruner`, `walkLocal`, `buildSyncPlan`, and `executePlan`.
    4. Persist `this.stateStore.setIgnoreRulesSignature(currentIgnoreSig)` only when `currentTarget !== ""`, `result.cancelled !== true`, `performedFullWalk === true`, and `result.errors.length === 0`, setting `shouldSaveFinalState = true` whenever `this.stateStore.getIgnoreRulesSignature() !== previousIgnoreSig` (even if `syncsSinceFullWalk` remained `0`).
- **Non-Destructive Exclusion Transition (`buildSyncPlan`, `executePlan`):**
  - Extend `buildSyncPlan(localItems, remoteItems, stateRecords, timestamp = Date.now(), configDir = "", customMatchers?)` to skip paths matching `util.isExcludedPath(norm, configDir, customMatchers)` across local, remote, and state maps so neither `delete_local` nor `delete_remote` nor transfers are emitted for ignored paths.
  - Extend `executePlan(plan, localItems, remoteItems, initialWarnings = [], signal?, customMatchers?)` to:
    1. Call `this.stateStore.pruneExcludedRecords(customMatchers)` strictly after the pre-abort return (`isSignalAborted(signal)`) so pre-aborted runs make zero state mutations or saves, setting `stateDirty = true` when records are removed.
    2. Enforce `util.isExcludedPath(path, this.configDir, customMatchers)` across every phase guard, `reconcileDirectoryEtags()`, and per-item helpers (`createLocalDirectory`, `deleteLocalItem`, `executeUpload`, `executeDownload`, `executeConflict` target path). Keep conflict-copy destination validation on mandatory exclusions (`util.isExcludedPath(normalizedConflict, this.configDir)`) so ignoring `*.conflict-*` cannot break conflict copy creation.

### 2.4. Real-Time Sync Integration (`src/sync/watcher.ts`, `src/sync/engine.ts`, `src/main.ts`)
- Extend `VaultWatcherOptions` with optional `customIgnoreMatchers?: ReadonlyArray<CompiledIgnoreRule>` and add `VaultWatcher.setCustomIgnoreMatchers(matchers: ReadonlyArray<CompiledIgnoreRule>): void`.
  - Pass `this.customIgnoreMatchers` to `util.isExcludedPath(...)` in `enqueueEvent()` and `suppressLocalMutation()`, preventing ignored file bursts from triggering targeted syncs or `MAX_PENDING_WATCHER_EVENTS` full-sync overflows.
  - When `setCustomIgnoreMatchers()` updates rules and `!this.overflowed`, rebuild `pendingEvents` from a snapshot: drop excluded non-rename events; for pending renames, drop when both sides are excluded, convert `oldExcluded && !newExcluded` to `create` of `path`, and convert `!oldExcluded && newExcluded` to `delete` of `oldPath` (or upgrade a colliding pending `create` at `oldPath` to `modify`). Refresh or cancel the debounce timer via `updateTimerAfterMutation()`. When `this.overflowed` is `true`, keep overflow state so the triggered full sync applies the updated rules.
- In `VaultDavPlugin.configureRealtimeSync()` (`src/main.ts`), pass `util.compileIgnorePatterns([this.settings.ignorePatterns])` to `new VaultWatcher(...)` and call `this.realtimeWatcher.setCustomIgnoreMatchers(...)` when settings change.
- In `SyncEngine.runTargetedSync(events, signal?)`:
  - After empty-batch and pre-abort checks, load fresh combined matchers (`settings.ignorePatterns` + `.vaultdavignore`) via `loadCustomIgnoreMatchers(ignoreWarnings, signal)` before `ensureRemoteBaseDir()`.
  - Filter `events` by first normalizing `path` (and `oldPath` for `rename`) and skipping any event whose normalized `path` (or `oldPath` on `rename`) is empty (`""`, rejecting malformed or traversal inputs without conversion). For valid normalized paths, evaluate `util.isExcludedPath(..., this.configDir, customMatchers)`: skip `create`/`modify`/`delete` on excluded paths; for `rename`, skip when both `oldPath` and `path` are excluded, convert `oldExcluded && !newExcluded` to `create` of `path`, and convert `!oldExcluded && newExcluded` to `delete` of `oldPath`.
  - Return early with zero network calls if all events were excluded (preserving any compiler warning events in `result`).
  - Carry `customMatchers` in `TargetedSyncContext`, enforce it in all targeted helpers, and skip `upsertRecord` in `migrateMovedDirectoryState()` for any migrated descendant path that matches `customMatchers` (still removing the old record).

### 2.5. Documentation Synchronization (`README.md`, `AGENTS.md`)
- Update `README.md` (`Settings` table, `Sync Behavior`, and `Permissions and Privacy` `Vault Read` disclosure for vault-root `.vaultdavignore`).
- Update `AGENTS.md` architecture entries for `src/settings.ts`, `src/utilities.ts`, `src/sync/state.ts`, `src/sync/engine.ts`, `src/sync/watcher.ts`, and `src/webdav/client.ts` (keeping `AGENTS.md` well below `24,000` bytes).

## 3. Verification Plan
- `tests/utilities.test.ts`:
  - `compileIgnorePatterns` handles comments (`#`), blank lines, UTF-8 BOM, CRLF/LF, backslash normalization, Unicode NFC, literal `!` prefixes, extension wildcards (`*.pdf`), `?` wildcards, root folder rules (`Assets/`, `/notes.md`), nested globs (`**/temp/**`, `a/**/b`), and regex metacharacters (`file (1)[draft]+.md`).
  - Enforces `MAX_IGNORE_PATTERNS` (500), `MAX_IGNORE_PATTERN_LENGTH` (256), `MAX_IGNORE_COMPILE_WARNINGS` (10), and rejects control characters, empty slash-only rules (`/`), and `.` / `..` traversal segments.
  - Verifies prefix-closure (`Assets`, `Assets/`, `Assets/*`, `*.tmp` matching folder `backup.tmp/inner.md`) and linear-time ReDoS immunity on pathological wildcard inputs (`*a*a*...*b`, `**/**/**/...z`).
  - Verifies `computeIgnoreRulesSignature` determinism, empty-rule signature `""`, and change detection across rule edits.
  - Verifies mandatory exclusions (dynamic `configDir` including custom non-dot names, `.git`, `.trash`, `.vaultdavignore`) remain excluded even when `customMatchers` is empty.
- `tests/settings.test.ts`:
  - Verifies `DEFAULT_SETTINGS.ignorePatterns`, `sanitizeIgnorePatterns` (CRLF normalization, control-char stripping while preserving `\n`/`\t`, `MAX_IGNORE_FILE_BYTES` truncation), declarative `type: "textarea"` definition in `"Advanced sync"`, Sentence case name/desc/placeholder, and `getControlValue`/`setControlValue` persistence.
- `tests/state.test.ts`:
  - Verifies `ignoreRulesSignature` load/save/sanitization/reset lifecycle and `pruneExcludedRecords()` removal counts and case-insensitive index cleanup.
- `tests/client.test.ts`:
  - Verifies `walkRemote()` skips excluded remote directories without issuing child `PROPFIND` requests and filters cached descendants in `ingestPrunedDescendants()`.
- `tests/watcher.test.ts`:
  - Verifies `VaultWatcher` ignores events matching `customIgnoreMatchers`, converts boundary-crossing renames (`synced <-> ignored`), does not overflow on ignored bursts, and prunes pending events when `setCustomIgnoreMatchers()` updates rules.
- `tests/engine.test.ts`:
  - Verifies `walkLocal()` skips excluded folders and files without descending or calling `stat()`.
  - Verifies non-destructive transition: adding an ignore pattern for previously synced files or directories removes their `SyncStateRecord`s without emitting `delete_local` or `delete_remote`, while pre-aborted `executePlan()` performs zero state mutations.
  - Verifies un-ignoring a rule invalidates cached folder ETag pruning via `ignoreRulesSignature` and forces a full remote walk to rediscover previously ignored remote files.
  - Verifies fail-closed `.vaultdavignore` loading (oversized file via `stat.size` or byte length, directory at `.vaultdavignore`, unreadable file error, concurrent ENOENT deletion, and `AbortSignal` cancellation).
  - Verifies `runTargetedSync()` filters `.vaultdavignore` and `settings.ignorePatterns` before `ensureRemoteBaseDir()`, handles boundary-crossing renames, and skips migrating excluded descendants in `migrateMovedDirectoryState()`.
- `tests/main.test.ts`:
  - Verifies `loadSettings()`, `persistSettingsData()`, and `configureRealtimeSync()` propagate sanitized `ignorePatterns` and live `setCustomIgnoreMatchers()` updates to `VaultWatcher`.
- `tests/obsidian_linter.test.ts`:
  - Verifies new UI literals (`"Ignore patterns"` and description) pass strict `ui/sentence-case`, zero hardcoded `.obsidian` paths, zero control-char regex literals, and Obsidian 1.13.2 declarative settings assertions.

## 4. Implementation Steps
1. Add `CompiledIgnoreRule`, `VaultDavSettings.ignorePatterns`, `RemoteWalkOptions.customIgnoreMatchers`, and `SyncStateData.ignoreRulesSignature` in `src/types.ts`.
2. Implement `VAULTDAV_IGNORE_FILE_PATH`, `MAX_IGNORE_*` constants, `compileIgnorePatterns()`, `computeIgnoreRulesSignature()`, and extend `isExcludedPath(path, configDir, customMatchers)` in `src/utilities.ts`; add unit tests in `tests/utilities.test.ts`.
3. Add `DEFAULT_SETTINGS.ignorePatterns`, `sanitizeIgnorePatterns()`, declarative `textarea` setting definition, and `getControlValue()`/`setControlValue()` handling in `src/settings.ts`, plus `loadSettings()`/`persistSettingsData()` wiring in `src/main.ts`; update existing `VaultDavSettings` test fixtures and add tests in `tests/settings.test.ts` and `tests/obsidian_linter.test.ts`.
4. Add `ignoreRulesSignature` persistence and `pruneExcludedRecords()` to `SyncStateStore` in `src/sync/state.ts`; add unit tests in `tests/state.test.ts`.
5. Pass `customIgnoreMatchers` through `WebDavClient.walkRemote()` (`processWalkDirectoryChildren` and `ingestPrunedDescendants`) in `src/webdav/client.ts`; add unit tests in `tests/client.test.ts`.
6. Add `customIgnoreMatchers` and `setCustomIgnoreMatchers()` to `VaultWatcher` in `src/sync/watcher.ts` and wire live updates in `VaultDavPlugin.configureRealtimeSync()` (`src/main.ts`); add unit tests in `tests/watcher.test.ts` and `tests/main.test.ts`.
7. Implement `SyncEngine.loadCustomIgnoreMatchers()` and integrate `customMatchers` + `ignoreRulesSignature` ETag pruning invalidation across `walkLocal()`, `createDirectoryPruner()`, `buildSyncPlan()`, `executePlan()`, `reconcileDirectoryEtags()`, `runSync()`, and `runTargetedSync()` in `src/sync/engine.ts`; add unit tests in `tests/engine.test.ts`.
8. Update `README.md` and `AGENTS.md`, then run `scripts/verify.sh` and `scripts/verify.sh --eslint` to verify zero errors and zero warnings.
