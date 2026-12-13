# Proposal 016: Native Obsidian Trash Preference and Skipped-Path Diagnostics

- **Status:** Implemented
- **Date:** 2026-12-09
- **Scope:** `src/types.ts`, `src/utilities.ts`, `src/webdav/xml_parser.ts`, `src/webdav/client.ts`, `src/sync/engine.ts`, `src/main.ts`, `tests/utilities.test.ts`, `tests/xml_parser.test.ts`, `tests/client.test.ts`, `tests/engine.test.ts`, `tests/main.test.ts`, `tests/obsidian_linter.test.ts`, `README.md`, `AGENTS.md`

## 1. Objective
Two usability gaps affect daily vault operations:
1. `SyncEngine.deleteLocalItem()` unconditionally calls `vault.adapter.trashLocal()` (`.trash/`) instead of honoring the user's configured Obsidian deletion preference (system trash, `.trash`, or permanent delete) via `app.fileManager.trashFile()`.
2. Local and remote files or folders with invalid cross-platform path names (such as `:`, trailing dots, internal segment whitespace, forbidden object keys, or control characters) or paths beyond `MAX_WALK_DEPTH` are silently skipped during `walkLocal()` and `walkRemote()` without emitting a warning in the Sync Log, leaving users unaware that specific items are not synced.

This proposal integrates Obsidian's native trash manager with fail-closed safety guards and adapter fallbacks, and adds bounded, sanitized Sync Log warnings for skipped invalid or overly deep paths.

## 2. Technical Design

### 2.1. Native Trash Integration (`src/sync/engine.ts`, `src/main.ts`)
- Extend `SyncEngine` constructor with an optional 9th parameter `fileManager: FileManager | null = null`, stored as `private readonly fileManager: FileManager | null` (preserving alphabetical field order and backward compatibility with existing callers).
- Wire `this.app.fileManager ?? null` at both `new SyncEngine(...)` callsites in `src/main.ts` (`triggerSync()` and `triggerTargetedSync()`).
- Add a module-local helper `classifyAbstractFile(candidate: TAbstractFile | null): "file" | "folder" | "unknown"` in `src/sync/engine.ts`:
  - Returns `"folder"` when `candidate instanceof TFolder`, `"children" in candidate && Array.isArray((candidate as { children?: unknown }).children)`, or `typeof (candidate as { isRoot?: unknown }).isRoot === "function"`.
  - Returns `"file"` when `candidate instanceof TFile`.
  - Returns `"unknown"` otherwise.
- In `SyncEngine.deleteLocalItem(path, isDirectory, fsPath, signal, customMatchers)`:
  1. Keep all existing pre-deletion safety guards unchanged: `util.throwIfAborted(signal)`, `normalizeVaultPath` + `isExcludedPath` validation, `resolveLocalFsPath` and `exists()` resolution of `targetPath`, `adapter.stat()` file-vs-folder mismatch rejection, and `adapter.list()` `ENOTEMPTY` directory check.
  2. After `util.throwIfAborted(signal)`, when `typeof this.vault.getAbstractFileByPath === "function"` and `typeof this.fileManager?.trashFile === "function"`:
     - Resolve `const abstractFile: TAbstractFile | null = this.vault.getAbstractFileByPath(targetPath)`.
     - When `abstractFile !== null`, classify `const abstractKind = classifyAbstractFile(abstractFile)`:
       - Reject type mismatches fail-closed: throw `Local file delete refused because target is a directory: ${normalizedPath}` if `!isDirectory && abstractKind === "folder"`, and throw `Local directory delete refused because target is a file: ${normalizedPath}` if `isDirectory && abstractKind === "file"`.
       - For folders (`isDirectory && abstractKind === "folder"`), inspect `children` without casting to `TFolder` (using `instanceof TFolder` or `"children" in candidate` narrowing per `obsidianmd/no-tfile-tfolder-cast`): if `Array.isArray(children) && children.length > 0`, throw `ENOTEMPTY: Local directory not empty: ${normalizedPath}`.
       - Validate identity and exclusion safety: compute `const abstractNormPath: string = util.normalizeVaultPath(abstractFile.path)`. Proceed with native trash only when `abstractNormPath !== ""`, `!util.isExcludedPath(abstractNormPath, this.configDir, customMatchers)`, `(abstractFile.path === targetPath || abstractNormPath === normalizedPath)`, and `((isDirectory && abstractKind === "folder") || (!isDirectory && abstractKind === "file"))`.
       - Call `util.throwIfAborted(signal)`.
       - Call `this.notifyLocalMutation(targetPath)` immediately before `await this.fileManager.trashFile(abstractFile)` so synchronous or in-flight `vault.on("delete")` events emitted by `trashFile()` are suppressed by `VaultWatcher`, then await `this.fileManager.trashFile(abstractFile)` (propagating any error fail-closed without silently falling back to `adapter.remove()`), then refresh `this.notifyLocalMutation(targetPath)` and return.
  3. When `abstractFile === null` (for example unindexed NFD paths), `abstractKind === "unknown"`, path identity does not match, `vault.getAbstractFileByPath` is absent, or `fileManager.trashFile` is unavailable, execute the existing fallback (`adapter.trashLocal(targetPath)` -> `adapter.rmdir(targetPath, false)` / `adapter.remove(targetPath)`) and `this.notifyLocalMutation(targetPath)`.

### 2.2. Skipped-Path Diagnostics (`src/types.ts`, `src/utilities.ts`, `src/webdav/xml_parser.ts`, `src/webdav/client.ts`, `src/sync/engine.ts`)

#### Types and Constants (`src/types.ts`, `src/utilities.ts`)
- Add to `src/types.ts` (alphabetical declaration and property order):
  - `MultiStatusParseOptions`:
    ```typescript
    export interface MultiStatusParseOptions {
        configDir?: string;
        customIgnoreMatchers?: ReadonlyArray<CompiledIgnoreRule>;
        emitSummary?: boolean;
        tracker?: SkippedPathWarningTracker;
        warnings?: SyncLogEvent[];
    }
    ```
  - `SkippedPathWarningTracker`:
    ```typescript
    export interface SkippedPathWarningTracker {
        emitted: number;
        maxWarnings: number;
        omitted: number;
    }
    ```
  - Extend `RemoteWalkOptions` with `warnings?: SyncLogEvent[];` (alphabetical property order).
- Add exported constants and pure helpers to `src/utilities.ts` (and re-export each on the `util` namespace object in alphabetical order; top-level static regex/set constants, zero hot-path allocations, zero control-character regex literals):
  - `export const MAX_SKIPPED_PATH_DISPLAY_LENGTH: number = 256;`
  - `export const MAX_SKIPPED_PATH_WARNINGS: number = 100;`
  - `createSkippedPathWarningTracker(maxWarnings: number = MAX_SKIPPED_PATH_WARNINGS): SkippedPathWarningTracker`: clamps finite positive integers to `[1, MAX_SKIPPED_PATH_WARNINGS]` (defaulting to `MAX_SKIPPED_PATH_WARNINGS`) and returns `{ emitted: 0, maxWarnings: safeMax, omitted: 0 }`.
  - `formatSkippedPathForLog(rawPath: string): string`: iterates UTF-16 code units (no control-character regex literals) replacing ASCII control characters (`code <= 0x1f || code === 0x7f`) with `\uXXXX` escapes, then truncates to `MAX_SKIPPED_PATH_DISPLAY_LENGTH` characters (appending `"..."` when truncated). Callers also pass messages through `redactSensitiveText()` from `src/log.ts`.
  - `inspectInvalidWebDavHref(href: string, username: string, remoteBaseDir: string, queriedDirPath: string): string | null`: inspects a WebDAV `<d:href>` and returns the raw relative vault path only when `decodeWebDavHref(href, username, remoteBaseDir)` returns `null` AND the href represents an in-scope direct child of `queriedDirPath` inside `remoteBaseDir`:
    - Returns `null` immediately if `decodeWebDavHref(href, username, remoteBaseDir) !== null`, if `normalizeUsername(username) === null`, or if `remoteBaseDir` or `queriedDirPath` is neither valid nor an explicit root path.
    - Applies the same scheme, origin, credential-free, query/hash-free, and backslash-free URL parsing checks as `decodeWebDavHref()` (returning `null` on failure so out-of-scope or credential-bearing hrefs stay silent).
    - Splits `rawPathname` on `"/"` (skipping empty parts). Returns `null` if any raw or decoded segment trims to `"."` or `".."` (path traversal stays silent).
    - Decodes prefix segments using `decodeUriSegment()` (rejecting control characters, `/`, or `\` in prefix segments), locates `/remote.php/dav/files/<username>` (case-insensitive, rejecting `NEXTCLOUD_ALT_ENDPOINTS_LOWER`), and verifies `<remoteBaseDir>` segments (case-insensitive, supporting explicit root `""` / `"/"`); if any prefix segment fails URI decoding or does not match, returns `null`.
    - Extracts `relativeSegments` after `<remoteBaseDir>` (keeping the raw percent-encoded segment whenever `decodeUriSegment()` returns `null` or the decoded value contains `/` or `\`, and normalizing valid decoded segments to NFC; control characters in the direct-child segment are preserved here so `formatSkippedPathForLog()` can sanitize them for diagnostics).
    - Verifies direct-child scoping against `queriedDirPath`: let `queriedSegments` be `[]` when `normalizedQueriedDir === ""` else `normalizedQueriedDir.split("/")`. Requires `relativeSegments.length === queriedSegments.length + 1` and case-insensitive NFC equality on every parent segment `0 .. queriedSegments.length - 1` (with zero control characters on parent segments); otherwise returns `null`.
    - Returns `relativeSegments.join("/")`.
  - `isRawPathExcluded(rawPath: string, configDir: string = "", customMatchers?: ReadonlyArray<CompiledIgnoreRule>): boolean`: determines whether an unnormalized path is intentionally excluded without calling `normalizeVaultPath()` (because `isExcludedPath()` fails closed and returns `true` for all invalid paths):
    - Splits `rawPath` on `/` and `\`, filters out empty segments (`segment !== ""`), and normalizes each segment via `.normalize("NFC").toLowerCase()`.
    - Returns `true` when `segments.length === 0`.
    - When `configDir !== ""`, computes `normalizedConfigDir = normalizeVaultPath(configDir).toLowerCase()`; returns `true` if `normalizedConfigDir === ""` or if `segments.join("/")` equals `normalizedConfigDir` or starts with `${normalizedConfigDir}/`.
    - Returns `true` if any segment starts with `"."` (covering `.`, `..`, `...`, hidden dot-files, dot-folders such as `.git/`, `.trash/`, `.DS_Store`, `.vaultdavignore`, and invalid dot-files such as `.hidden:file`) or is in `IGNORED_SEGMENTS_LOWER` (`node_modules`, `thumbs.db`, `desktop.ini`).
    - Returns `true` if `customMatchers` is non-empty and any rule matches `segments` via `matchesCompiledIgnoreRule()`.
    - Returns `false` otherwise.

#### Local Walk Diagnostics (`src/sync/engine.ts`)
- In `SyncEngine.walkLocal(warnings, signal, customMatchers, maxItems)`:
  - Create one `SkippedPathWarningTracker` per walk (`util.createSkippedPathWarningTracker()`), and route skipped-path warnings through a local helper `recordSkippedWarning(isDirectory, message)` that:
    - Formats `<safeDisplay>` as `redactSensitiveText(util.formatSkippedPathForLog(rawOrNormalizedPath))`.
    - When `tracker.emitted < tracker.maxWarnings`: increments `tracker.emitted`, calls `log.warn(safeMessage)`, and pushes `{ isDirectory, kind: "warning", message: safeMessage }` into `warnings` (when provided).
    - Otherwise: increments `tracker.omitted` without logging or pushing.
  - Omit `SyncLogEvent.path` on skipped-path warnings because `history.ts#sanitizeLogEvent()` strips non-normalizable `path` values and keeping the sanitized bounded path inside `message` guarantees persistence, searchability in `SyncLogView`, and bounded history record sizes.
  - For each listed `folderRaw` and `fileRaw`:
    1. Keep the outer-whitespace guard (`raw.trim() !== raw`) before `normalizeVaultPath()` (preventing `.trim()` aliasing): if `!util.isRawPathExcluded(raw, this.configDir, customMatchers)`, emit `Skipping local <folder|file> with leading or trailing whitespace: <safeDisplay>` via `recordSkippedWarning` and `continue` (excluded paths stay silent).
    2. Compute `normalized = util.normalizeVaultPath(raw)`. If `normalized === ""`: when `!util.isRawPathExcluded(raw, this.configDir, customMatchers)`, emit `Skipping invalid local <folder|file> path: <safeDisplay>` via `recordSkippedWarning`; `continue`.
    3. If `util.isExcludedPath(normalized, this.configDir, customMatchers)`: `continue` silently.
    4. Compute `depth = countNormalizedPathDepth(normalized)`. If `depth > util.MAX_WALK_DEPTH`: emit `Skipping local <folder|file> exceeding maximum depth (${util.MAX_WALK_DEPTH}): <safeDisplay>` via `recordSkippedWarning` and `continue`.
  - When processing resolved folder candidates, if `!visitedLowerDirs.has(candidate.lowerPath)` and `candidate.depth >= util.MAX_WALK_DEPTH`: keep the folder in `discovered` (preserving the 64-item bound and zero extra `adapter.list()` calls) and emit `Skipping descendants of local folder at maximum depth (${util.MAX_WALK_DEPTH}): <safeDisplay>` via `recordSkippedWarning`.
  - At the end of `walkLocal()`, if `tracker.omitted > 0`, log `log.warn(summaryMsg)` and push `{ kind: "warning", message: summaryMsg }` into `warnings` where `summaryMsg = "Skipped ${tracker.omitted} additional local path(s) due to invalid path names or depth limits."`.

#### Remote XML Parser and Walk Diagnostics (`src/webdav/xml_parser.ts`, `src/webdav/client.ts`, `src/sync/engine.ts`)
- Extend `parseMultiStatus(xmlText, username, remoteBaseDir, queriedDirPath = "", options?: MultiStatusParseOptions)` and `parseMultiStatusWithSelf(..., options?: MultiStatusParseOptions)` in `src/webdav/xml_parser.ts` (`isRemoteDirectoryEmpty()` and `parseSingleStat()` remain unchanged):
  - When `options?.warnings !== undefined || options?.tracker !== undefined`, use `options.tracker ?? util.createSkippedPathWarningTracker()` and track `seenSkippedLower: Set<string>` per response to deduplicate repeated invalid `<d:response>` blocks.
  - Whenever `parseResponseElement()` returns `null`, inspect the `<d:response>` element only if it contains at least one `HTTP/x.y 200` `propstat` (`okPropEls.length > 0`) and `util.inspectInvalidWebDavHref(href, username, remoteBaseDir, normalizedQueriedDir)` returns a non-null `rawRelPath`:
    - Compute `lowerSkipped = rawRelPath.toLowerCase()`; skip silently if `util.isRawPathExcluded(rawRelPath, options.configDir, options.customIgnoreMatchers)` is `true` or `seenSkippedLower.has(lowerSkipped)`.
    - Record `seenSkippedLower.add(lowerSkipped)` and determine `isDirectory = hasCollectionResourceType(okPropEls)`.
    - Format `safeDisplay = redactSensitiveText(util.formatSkippedPathForLog(rawRelPath))` and `msg = "Skipping invalid remote ${isDirectory ? "folder" : "file"} path: ${safeDisplay}"`.
    - If `tracker.emitted < tracker.maxWarnings`, increment `tracker.emitted` and call `options.warnings?.push({ isDirectory, kind: "warning", message: msg })`; otherwise increment `tracker.omitted`.
  - Keep `inScopeCount` strictly restricted to valid parsed self/child items (invalid responses never bypass the `no in-scope responses` fail-closed error).
  - When `options?.warnings !== undefined && options.emitSummary !== false && tracker.omitted > 0`, append one summary warning (`Skipped ${tracker.omitted} additional remote path(s) due to invalid path names or depth limits.`).
- Update `WebDavClient` (`listDirectoryWithSelf()` and `walkRemote(options?: RemoteWalkOptions)`) in `src/webdav/client.ts` (importing `redactSensitiveText` from `../log`):
  - Extend private `listDirectoryWithSelf(dirPath: string, signal?: AbortSignal, parseOptions?: MultiStatusParseOptions)` to forward `parseOptions` into `parseMultiStatusWithSelf()`, leaving public `listDirectory(dirPath, signal)` unchanged.
  - Create one `walkTracker = util.createSkippedPathWarningTracker()` per walk in `walkRemote()`, and call `this.listDirectoryWithSelf(dirPath, signal, { configDir: this.configDir, customIgnoreMatchers, emitSummary: false, tracker: dirTracker, warnings: dirWarnings })` in both the root pruned batch and non-root concurrent batches so concurrent fetches never race on warning counters or ordering and each single XML response is memory-bounded to at most `MAX_SKIPPED_PATH_WARNINGS` event objects.
  - After each `util.runConcurrent(...)` batch completes, process directories in deterministic batch order: merge each directory's `dirWarnings` and `dirTracker.omitted` through `walkTracker` (calling `log.warn()` and pushing into `options?.warnings` up to `MAX_SKIPPED_PATH_WARNINGS`, adding overflow to `walkTracker.omitted`).
  - In `processWalkDirectoryChildren()` and `ingestPrunedDescendants()` (computing `safeDisplay = redactSensitiveText(util.formatSkippedPathForLog(path))`):
    - For non-excluded items with `depth > util.MAX_WALK_DEPTH`, emit `Skipping remote <folder|file> exceeding maximum depth (${util.MAX_WALK_DEPTH}): <safeDisplay>` via `walkTracker`.
    - For non-excluded directories where `!visitedLowerDirs.has(lowerPath) && depth >= util.MAX_WALK_DEPTH` stops descent (preserving the 64-item bound and zero extra `PROPFIND` calls), emit `Skipping descendants of remote folder at maximum depth (${util.MAX_WALK_DEPTH}): <safeDisplay>` via `walkTracker`.
  - At the end of `walkRemote()`, if `walkTracker.omitted > 0`, log `log.warn(summaryMsg)` and push `{ kind: "warning", message: summaryMsg }` into `options?.warnings` where `summaryMsg = "Skipped ${walkTracker.omitted} additional remote path(s) due to invalid path names or depth limits."`.
  - Note: ETag pruning continues to skip unchanged remote folders without storing invalid paths in `sync-state.json`; invalid remote paths inside pruned folders are surfaced on full walks (initial sync, folder ETag change, ignore-rule change, or every `FULL_WALK_CADENCE` syncs).
- Update `SyncEngine.runSync()` in `src/sync/engine.ts`:
  - Allocate separate `localWalkWarnings: SyncLogEvent[] = []` and `remoteWalkWarnings: SyncLogEvent[] = []`.
  - Always pass `warnings: remoteWalkWarnings` in `walkOptions` to `this.client.walkRemote(walkOptions)` (preserving `canPruneDirectory`, `customIgnoreMatchers`, `onFullWalkFallback`, and `signal` behavior) and pass `localWalkWarnings` to `this.walkLocal(...)`.
  - After `Promise.allSettled([remoteWalkPromise, localWalkPromise])` succeeds, append `walkWarnings.push(...localWalkWarnings, ...remoteWalkWarnings)` in deterministic order before calling `executePlan()`.

### 2.3. Compatibility and Security Constraints
- `FileManager#trashFile` has been available in the public Obsidian API since `1.6.6` (below `minAppVersion: "1.13.2"`, so no `requireApiVersion` guard is required).
- Preserves Desktop, Android, and iOS compatibility (`isDesktopOnly: false`), zero external runtime dependencies, `requestUrl`-only networking, dynamic `Vault#configDir` handling (never hardcoding `.obsidian` in `src/`), and `eslint-plugin-obsidianmd` compliance (no control-character regex literals, no `any`, alphabetical member sorting, acyclic imports).
- Sanitized and redacted warning messages prevent control-character log injection, credential leakage, and unbounded memory or history growth.

## 3. Verification Plan
- `tests/utilities.test.ts`:
  - Verifies `isRawPathExcluded()` distinguishes `configDir` (including custom non-dot `configDir`), dot-segments (including `.hidden:file`), `IGNORED_SEGMENTS_LOWER`, and `customMatchers` from regular invalid paths (`Notes/2026:01.md`, `Notes/trailing.`, `Folder /note.md`, `Notes/bad\x07.md`, `Notes/constructor`).
  - Verifies `inspectInvalidWebDavHref()` returns raw relative paths only for in-scope direct children inside `remoteBaseDir` (including explicit root `""`, colon, trailing dot, percent-encoded control chars, `%2F`, and malformed `%ZZ`), and returns `null` for wrong user, wrong endpoint, credentialed URLs, `..` traversals, outside `remoteBaseDir`, and non-direct descendants.
  - Verifies `formatSkippedPathForLog()` escapes control characters without control-char regexes and truncates paths beyond `MAX_SKIPPED_PATH_DISPLAY_LENGTH`, and `createSkippedPathWarningTracker()` clamps bounds defensively.
- `tests/xml_parser.test.ts`:
  - Verifies `parseMultiStatus()` and `parseMultiStatusWithSelf()` record warnings for invalid in-scope direct-child remote filenames (`:`, trailing dots/spaces, control chars, `%2F`, malformed `%ZZ`) while staying silent for excluded dot-paths, `configDir`, `customIgnoreMatchers`, non-200 `propstat` entries, duplicates, traversal hrefs, and out-of-scope hrefs.
  - Verifies `parseMultiStatusWithSelf()` still throws `no in-scope responses` when only invalid/out-of-scope responses exist, caps warnings at `MAX_SKIPPED_PATH_WARNINGS` plus 1 summary warning, and leaves `isRemoteDirectoryEmpty()` behavior unchanged.
- `tests/client.test.ts`:
  - Verifies `walkRemote({ warnings })` emits bounded warnings (up to `MAX_SKIPPED_PATH_WARNINGS` + 1 summary warning) for invalid remote filenames and depth limits (`depth > MAX_WALK_DEPTH` and descent stop at `depth === MAX_WALK_DEPTH`) while staying silent for excluded dot-paths, `configDir`, custom ignore rules, and out-of-scope hrefs.
- `tests/engine.test.ts`:
  - Verifies `deleteLocalItem()` uses `fileManager.trashFile()` when an indexed `TFile` or `TFolder` matches the expected type and path, calls `onLocalMutation` before `trashFile()` executes (suppressing in-flight `vault.on("delete")` echoes), propagates `trashFile()` errors without falling back to `adapter.remove()`, and falls back to `adapter.trashLocal()` / `rmdir()` / `remove()` when unindexed (`null`), path-mismatched, or when `fileManager` is absent.
  - Verifies `deleteLocalItem()` rejects `TFolder` when `isDirectory === false`, rejects `TFile` when `isDirectory === true`, rejects non-empty `TFolder.children` and `adapter.list()` directories with `ENOTEMPTY`, and respects `AbortSignal`.
  - Verifies `walkLocal()` emits bounded warnings (up to `MAX_SKIPPED_PATH_WARNINGS` + 1 summary warning) for files/folders containing `:`, trailing dots, internal/outer whitespace, control chars, forbidden keys, `depth > MAX_WALK_DEPTH`, and descent stop at `depth === MAX_WALK_DEPTH`, while staying silent for `configDir`, `.git/`, `.trash/`, dot-files (including `.hidden:file`), and custom ignore rules.
  - Verifies `runSync()` forwards `remoteWalkWarnings` via `RemoteWalkOptions.warnings` and surfaces both local and remote skipped-path warnings in `SyncResult.events` and `SyncResult.summary.warnings`.
- `tests/main.test.ts`:
  - Verifies `triggerSync()` wires `this.app.fileManager` into `SyncEngine` so remote-deleted files are trashed via `app.fileManager.trashFile()`.
- `tests/obsidian_linter.test.ts`:
  - Verifies zero hardcoded `.obsidian` paths, zero control-character regex literals, zero `any`, and full `eslint-plugin-obsidianmd` compliance across all modified `src/` files.

## 4. Implementation Steps
1. Add `MultiStatusParseOptions`, `SkippedPathWarningTracker`, and `RemoteWalkOptions.warnings` to `src/types.ts` (alphabetical order).
2. Add `MAX_SKIPPED_PATH_DISPLAY_LENGTH`, `MAX_SKIPPED_PATH_WARNINGS`, `createSkippedPathWarningTracker()`, `formatSkippedPathForLog()`, `inspectInvalidWebDavHref()`, and `isRawPathExcluded()` to `src/utilities.ts` (and re-export on `util`) with unit tests in `tests/utilities.test.ts`.
3. Update `parseMultiStatus()` and `parseMultiStatusWithSelf()` in `src/webdav/xml_parser.ts` and `walkRemote()` in `src/webdav/client.ts` to emit bounded skipped-path warnings, with unit tests in `tests/xml_parser.test.ts` and `tests/client.test.ts`.
4. Extend `SyncEngine` in `src/sync/engine.ts` (`fileManager` constructor parameter, `classifyAbstractFile()`, native `fileManager.trashFile()` integration with safety guards and pre-trash echo suppression, bounded skipped-path warnings in `walkLocal()`, and `runSync()` remote/local warning wiring) and wire `this.app.fileManager ?? null` in `src/main.ts`, with unit tests in `tests/engine.test.ts` and `tests/main.test.ts`.
5. Update `README.md` (Vault Write trash behavior and Sync Log diagnostics), `AGENTS.md` (architecture summary), and `CHANGELOG.md` (`[Unreleased]`), then run `bash scripts/verify.sh` and `bash scripts/verify.sh --eslint`.
