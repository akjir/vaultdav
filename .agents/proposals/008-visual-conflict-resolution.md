# Proposal 008: Visual Conflict Resolution and Diff UI

- **Status:** Implemented
- **Date:** 2026-10-15
- **Scope:** `src/types.ts`, `src/settings.ts`, `src/sync/diff.ts`, `src/ui/conflict_modal.ts`, `src/sync/engine.ts`, `src/sync/history.ts`, `src/ui/sync_log_view.ts`, `src/main.ts`, `styles.css`, `README.md`, `AGENTS.md`, `tests/diff.test.ts`, `tests/conflict_modal.test.ts`, `tests/engine.test.ts`, `tests/settings.test.ts`, `tests/main.test.ts`, `tests/history.test.ts`, `tests/sync_log_view.test.ts`, `tests/obsidian_linter.test.ts`

## 1. Objective
VaultDAV currently resolves concurrent file modifications automatically via `"keep_both"` (creating a conflict copy) or `"newest_wins"` (overwriting the older file). Users have no way to inspect differences or merge concurrent text edits during manual synchronization. This proposal adds an `"interactive"` conflict resolution strategy with a zero-dependency line diff engine and a native Obsidian `Modal` (`isDesktopOnly: false`) that displays a unified visual diff and merge editor during manual syncs (`"Keep local"`, `"Keep remote"`, `"Keep both"`, or `"Save merged"`), while keeping automatic background and real-time syncs non-interruptive via lossless `"keep_both"` fallback.

## 2. Technical Design

### 2.1. Types and Settings (`src/types.ts`, `src/settings.ts`, `src/main.ts`)
- Extend `src/types.ts` (zero imports; keep all declarations and interface fields sorted alphabetically):
  ```typescript
  export interface ConflictModalContext {
      localContent: ArrayBuffer;
      localMtime: number;
      localSize: number;
      path: string;
      remoteContent: ArrayBuffer;
      remoteMtime: number;
      remoteSize: number;
  }

  export type ConflictResolutionChoice =
      | "keep_both"
      | "keep_local"
      | "keep_remote"
      | "merge";

  export interface ConflictResolutionDecision {
      choice: ConflictResolutionChoice;
      mergedContent?: ArrayBuffer;
  }

  export type ConflictResolutionHandler = (
      context: ConflictModalContext,
      signal?: AbortSignal
  ) => Promise<ConflictResolutionDecision>;

  export type ConflictResolutionMode =
      | "identical"
      | "interactive_local"
      | "interactive_merged"
      | "interactive_remote"
      | "keep_both"
      | "newest_wins_local"
      | "newest_wins_remote";

  export type ConflictStrategy = "interactive" | "keep_both" | "newest_wins";
  ```
  - Add `conflictsInteractive: number;` to `SyncRunSummary` (alphabetically between `conflictsIdentical` and `conflictsKeepBoth`).
- Extend `src/settings.ts` (sorted alphabetically across exports and class methods):
  - Export `sanitizeConflictStrategy(value: unknown): ConflictStrategy`: return `value` when it equals `"interactive"`, `"keep_both"`, or `"newest_wins"`; otherwise return `DEFAULT_SETTINGS.conflictStrategy` (`"keep_both"`).
  - Update the declarative `"Conflict strategy"` dropdown in `VaultDavSettingTab.getSettingDefinitions()` (Obsidian `>=1.13.2`, strict Sentence case):
    - `options`: `{ interactive: "Ask me (visual diff)", keep_both: "Keep both (create conflict copy)", newest_wins: "Newest wins" }`
    - `defaultValue`: `DEFAULT_SETTINGS.conflictStrategy` (`"keep_both"`)
    - `desc`: `"Resolution mode for concurrent edits (keep both, newest wins, or visual diff)."`
  - Update `VaultDavSettingTab.setControlValue("conflictStrategy", value)` to assign `sanitizeConflictStrategy(value)`.
- Extend `src/main.ts` settings lifecycle:
  - Use `sanitizeConflictStrategy()` in `VaultDavPlugin.loadSettings()`, `VaultDavPlugin.persistSettingsData()`, and `VaultDavPlugin.getResolvedSettings()`.

### 2.2. Zero-Dependency Line Diff Engine (`src/sync/diff.ts`)
Implement a pure, zero-import TypeScript UTF-8 detector, bounded Myers line diff engine, and 2-way merge draft generator:
```typescript
export type ConflictDiffResult =
    | {
          isTextDiff: true;
          lines: DiffLine[];
          mergeDraft: string;
      }
    | {
          isTextDiff: false;
          reason: ConflictDiffSkipReason;
      };

export type ConflictDiffSkipReason = "binary" | "too_large" | "too_many_lines";

export interface DiffLine {
    localLineNumber: number | null;
    remoteLineNumber: number | null;
    text: string;
    type: DiffLineType;
}

export type DiffLineType = "add" | "context" | "remove";
```
- **Module Top-Level Constants and Hoisted Instances:**
  - `export const BINARY_CHECK_BYTES: number = 8192;`
  - `export const MAX_DIFF_EDIT_DISTANCE: number = 1500;`
  - `export const MAX_DIFF_LINES: number = 5000;`
  - `export const MAX_DIFF_TEXT_BYTES: number = 1024 * 1024;` (1 MB)
  - `const CRLF_OR_CR_REGEX: RegExp = /\r\n?/g;`
  - `const UTF8_DECODER: TextDecoder = new TextDecoder("utf-8", { fatal: true });`
- **Binary vs. Text Detection (`decodeTextIfValid`):**
  - Signature: `export function decodeTextIfValid(buffer: ArrayBuffer, maxBytes: number = MAX_DIFF_TEXT_BYTES): string | null`.
  - Validate `maxBytes` with `Number.isFinite(maxBytes) && maxBytes >= 0` (falling back to `MAX_DIFF_TEXT_BYTES`).
  - If `buffer.byteLength > safeMaxBytes`, return `null`.
  - Inspect `new Uint8Array(buffer)` up to `Math.min(view.byteLength, BINARY_CHECK_BYTES)` bytes; if any byte equals `0x00`, return `null`.
  - Decode via `UTF8_DECODER.decode(view)` inside `try / catch`; return `null` if decoding throws.
- **Line Splitting (`splitTextLines`):**
  - Return `[]` for `""`; otherwise normalize `\r\n` and standalone `\r` to `\n` via `CRLF_OR_CR_REGEX` and split on `"\n"` so non-empty strings round-trip losslessly with `.join("\n")`.
- **Bounded Myers Diff (`computeLineDiff`):**
  - Signature: `export function computeLineDiff(localText: string, remoteText: string): DiffLine[] | null`.
  - Split `localText` and `remoteText` via `splitTextLines()`. If either line array exceeds `MAX_DIFF_LINES` (`5000`), return `null`.
  - Trim identical leading prefix lines and identical trailing suffix lines in `O(min(N, M))` time first.
  - On the trimmed middle slices, run exact Myers `O((N' + M') * D)` diff bounded by `MAX_DIFF_EDIT_DISTANCE` (`1500`), storing only compact `[-d..+d]` `Int32Array` trace slices per edit step (`<= ~9 MB` worst case for iOS/Android WebView safety).
  - If the middle edit distance exceeds `MAX_DIFF_EDIT_DISTANCE`, emit all trimmed local middle lines as `"remove"` followed by all trimmed remote middle lines as `"add"` between the preserved `"context"` prefix and suffix so diffing completes in linear time without freezing mobile UI or losing lines.
  - Populate 1-based `localLineNumber` (for `"context"` and `"remove"`, else `null`) and `remoteLineNumber` (for `"context"` and `"add"`, else `null`).
- **2-Way Merge Draft (`buildMergeDraft`):**
  - Signature: `export function buildMergeDraft(lines: ReadonlyArray<DiffLine>): string`.
  - Emit `"context"` lines verbatim.
  - Group each maximal contiguous run of non-`"context"` lines into `localLines` (`type === "remove"`) and `remoteLines` (`type === "add"`). Because VaultDAV does not persist a 3-way base ancestor, wrap every non-empty conflict run (including add-only or remove-only hunks) with git-style markers (`"<<<<<<< Local"`, `...localLines`, `"======="`, `...remoteLines`, `">>>>>>> Remote"`). Join output lines with `"\n"`.
- **Unified Entry Point (`analyzeConflictBuffers`):**
  - Signature: `export function analyzeConflictBuffers(localContent: ArrayBuffer, remoteContent: ArrayBuffer): ConflictDiffResult`.
  - Enforce checks in order:
    1. If `localContent.byteLength > MAX_DIFF_TEXT_BYTES || remoteContent.byteLength > MAX_DIFF_TEXT_BYTES`: return `{ isTextDiff: false, reason: "too_large" }`.
    2. Decode both buffers with `decodeTextIfValid()`. If either returns `null`: return `{ isTextDiff: false, reason: "binary" }`.
    3. Compute `lines = computeLineDiff(localText, remoteText)`. If `lines === null`: return `{ isTextDiff: false, reason: "too_many_lines" }`.
    4. Return `{ isTextDiff: true, lines, mergeDraft: buildMergeDraft(lines) }`.

### 2.3. Visual Conflict Resolution Modal and Styling (`src/ui/conflict_modal.ts`, `styles.css`)
Create `src/ui/conflict_modal.ts` (importing only `"obsidian"`, `"../sync/diff"`, `type` imports from `"../types"`, and `util` from `"../utilities"`) with these public declarations:
```typescript
export class ConflictResolutionModal extends Modal {
    public constructor(
        app: App,
        context: ConflictModalContext,
        onResolve: (decision: ConflictResolutionDecision) => void,
        signal?: AbortSignal
    );
}

export function resolveConflictModal(
    app: App,
    context: ConflictModalContext,
    signal?: AbortSignal
): Promise<ConflictResolutionDecision>;
```
- **Platform, Security, and Linter Compliance (`eslint-plugin-obsidianmd`, `isDesktopOnly: false`, `css-standards`):**
  - Set modal title exclusively via `this.setTitle("Resolve conflict")` (zero manual `h1`–`h6` elements).
  - Construct DOM exclusively via `this.contentEl.empty()`, `createDiv()`, `createEl()`, `createSpan()`, and `Setting` (`no-inner-html`, zero inline styles, zero clickable `div`/`span` handlers).
  - Use strict Sentence case for all UI strings: `"Resolve conflict"`, `"Local version"`, `"Remote version"`, `"Visual diff"`, `"Merged result"`, `"Keep local"`, `"Keep remote"`, `"Keep both"`, `"Save merged"`, `"Unknown time"`, and fallback notices.
  - Hoist `const UTF8_ENCODER: TextEncoder = new TextEncoder();` at module top level and encode merged text via `encodeUtf8ToArrayBuffer(text: string): ArrayBuffer` (copying `Uint8Array` bytes into a fresh `new ArrayBuffer(encoded.byteLength)` for strict TypeScript `ArrayBuffer` safety).
  - Validate `mtime` and `size` with `Number.isFinite()` before formatting metadata (`util.formatByteSize()` for sizes; local-time `YYYY-MM-DD HH:mm:ss` matching `SyncLogView.formatTimestamp()` for finite `mtime` in `(0, 8_640_000_000_000_000]`, else `"Unknown time"`).
- **Modal Layout (Unified Diff, Desktop and Mobile Safe):**
  1. **Header Metadata Section (`.vaultdav-conflict-meta`):**
     - Normalized path (`<div class="vaultdav-conflict-path">`, text set via `text` option).
     - Responsive 2-card metadata grid (`.vaultdav-conflict-meta-grid`) containing `.vaultdav-conflict-meta-card` cards for `"Local version"` and `"Remote version"` (`.vaultdav-conflict-meta-label` + `.vaultdav-conflict-meta-detail` showing timestamp and formatted size).
  2. **Unified Diff Viewer and Merge Editor (when `analysis.isTextDiff === true`):**
     - Section label (`<div class="vaultdav-conflict-section-label">` with `"Visual diff"`).
     - Scrollable unified diff container (`<div class="vaultdav-conflict-diff">`; never `<div>` inside `<pre>`) containing per-line `<div class="vaultdav-conflict-diff-line is-add|is-remove|is-context">` rows. Each row renders `<span class="vaultdav-conflict-line-num">` (local line number or `""`), `<span class="vaultdav-conflict-line-num">` (remote line number or `""`), `<span class="vaultdav-conflict-line-marker">` (`"+"`, `"-"`, or `" "`, ensuring changes are not conveyed by color alone), and `<span class="vaultdav-conflict-line-text">` (`textContent`).
     - Merge editor section label (`<div class="vaultdav-conflict-section-label">` with `"Merged result"`) and `<textarea class="vaultdav-conflict-editor">` with `setAttribute("aria-label", "Merged result")`, `spellcheck = false`, pre-filled with `analysis.mergeDraft`.
  3. **Metadata-Only Notice (when `analysis.isTextDiff === false`):**
     - Render `<p class="vaultdav-conflict-notice">` with strict Sentence case reason text:
       - `"binary"`: `"Binary file detected; visual diff is unavailable."`
       - `"too_large"`: `"File exceeds the 1 MB visual diff limit; compare file metadata to choose a version."`
       - `"too_many_lines"`: `"File exceeds the 5000-line visual diff limit; compare file metadata to choose a version."`
     - Omit diff container, merge editor, and `"Save merged"` button.
  4. **Action Bar (`new Setting(this.contentEl)` with `"vaultdav-conflict-actions"` on `settingEl`):**
     - `"Keep local"` -> settles `{ choice: "keep_local" }` and closes.
     - `"Keep remote"` -> settles `{ choice: "keep_remote" }` and closes.
     - `"Keep both"` -> settles `{ choice: "keep_both" }`, closes, and receives default focus in `onOpen()` (when `typeof keepBothBtn.buttonEl.focus === "function"`).
     - `"Save merged"` (shown only when `analysis.isTextDiff === true`) -> `.setCta()`, encodes `textareaEl.value` via `encodeUtf8ToArrayBuffer()`, settles `{ choice: "merge", mergedContent }`, and closes.
  5. **Safe Dismissal, Single-Settlement, and `AbortSignal` Lifecycle:**
     - Guard resolution with `private settled: boolean = false` so button clicks, `Escape`, backdrop clicks, `close()`, and `AbortSignal` aborts resolve at most once.
     - If `signal?.aborted === true`, `resolveConflictModal()` resolves `{ choice: "keep_both" }` immediately without opening a modal; `onOpen()` also checks `if (this.signal?.aborted === true) { this.settle({ choice: "keep_both" }); this.close(); return; }` before rendering DOM or attaching listeners.
     - `onOpen()` detaches any prior abort listener, registers a `{ once: true }` `"abort"` listener on `signal` calling `this.close()`, adds `"vaultdav-conflict-modal-shell"` to `this.modalEl` and `"vaultdav-conflict-modal"` to `this.contentEl`, renders content, and focuses `"Keep both"`.
     - `onClose()` detaches the abort listener, removes `"vaultdav-conflict-modal-shell"` from `this.modalEl` and `"vaultdav-conflict-modal"` from `this.contentEl`, calls `this.contentEl.empty()`, and settles `{ choice: "keep_both" }` if `!this.settled`.
- **Scoped CSS (`styles.css`):**
  - Use `.vaultdav-conflict-*` selectors exclusively (depth `<= 2`, zero `!important`, zero hardcoded colors, zero `box-shadow: none` resets, zero dead classes), Obsidian CSS variables only (`--background-primary`, `--background-secondary`, `--background-modifier-border`, `--text-normal`, `--text-muted`, `--text-success`, `--text-error`, `--font-monospace`, `--font-ui-smaller`, `--size-4-*`, `--radius-s`, `--border-width`), logical RTL properties (`border-inline-start`, `padding-inline-start`, `text-align: start`), `font-variant-numeric: tabular-nums` on metadata and line numbers, `min-width: 0`, `word-break: break-all` on `.vaultdav-conflict-path`, `overflow-wrap: break-word` on notices and diff text, `overscroll-behavior: contain` on `.vaultdav-conflict-diff` and `.vaultdav-conflict-editor`, `container-type: inline-size` on `.vaultdav-conflict-modal` with `@container (min-width: 480px)` switching `.vaultdav-conflict-meta-grid` from 1 to 2 columns, wrapping `.vaultdav-conflict-actions .setting-item-control`, and `@media (pointer: coarse)` setting `.vaultdav-conflict-actions button { min-height: 36px; }`.
  - Style diff line semantics via `.vaultdav-conflict-diff-line.is-add` (`border-inline-start: 3px solid var(--text-success)`, `background-color: var(--background-secondary)`) and `.vaultdav-conflict-diff-line.is-remove` (`border-inline-start: 3px solid var(--text-error)`, `background-color: var(--background-secondary)`), with matching `--text-success` / `--text-error` color on `.vaultdav-conflict-line-marker` and neutral transparent border on `.is-context`.

### 2.4. Execution Routing in `SyncEngine` (`src/sync/engine.ts`)
- Extend `SyncEngine` constructor with an 8th optional parameter matching existing trailing `null`-default conventions:
  `resolveConflictInteractive: ConflictResolutionHandler | null = null`
  stored as `private readonly resolveConflictInteractive: ConflictResolutionHandler | null;`, alongside `private conflictPromptQueue: Promise<void> = Promise.resolve();`.
- Add private non-poisoning promise queue helper `runSerializedConflictPrompt<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T>`:
  - Chains onto `this.conflictPromptQueue` with `.then(() => current, () => current)` so one rejection or abort never deadlocks or poisons later prompts.
  - Awaits the previous slot, checks `util.throwIfAborted(signal)` before invoking `task()`, runs `await task()`, and always invokes the explicitly initialized `release` callback in `finally`.
- Update `executeConflict()`:
  - Keep existing path validation, directory refusal, `"newest_wins"` fast path, size guards (`MAX_CHUNKED_FILE_SIZE_BYTES`), parallel local read + remote download, buffer size guard, and byte-identical (`util.areArrayBuffersEqual`) short-circuit returning `{ bytesDownloaded: remoteBuffer.byteLength, bytesUploaded: 0, resolution: "identical", size: remoteBuffer.byteLength }`.
  - When `this.settings.conflictStrategy === "interactive"` and `this.resolveConflictInteractive !== null`:
    - Build `ConflictModalContext` with `localContent: localBuffer`, `localMtime: util.toSecondPrecision(local.mtime)`, `localSize: localBuffer.byteLength`, `path: normalizedPath`, `remoteContent: remoteBuffer`, `remoteMtime: effectiveRemoteMtime`, `remoteSize: remoteBuffer.byteLength`.
    - Invoke `const decision = await this.runSerializedConflictPrompt(() => resolver(context, signal), signal)`. If awaiting throws an error where `isSyncCancelledError(err) || isSignalAborted(signal)`, throw `new SyncCancelledError()`. Immediately check `util.throwIfAborted(signal)` after resolution so cancellation racing with modal dismissal never writes files.
    - Route via an exhaustive `switch (decision.choice)` (throwing `Error` in `default` on malformed runtime choices):
      1. `"keep_local"`: resolve `remoteUploadPath = resolveRemotePathCasing(normalizedPath, remoteMap, remoteDirCasingByLower)`, call `this.uploadContent(remoteUploadPath, localBuffer, safeLocalMtime, fileIndex, totalFiles, signal)`, upsert `SyncStateStore` (`etag`, `isDirectory: false`, `lastSyncTime: now`, `localMtime: safeLocalMtime`, `path: normalizedPath`, `remoteMtime: util.toSecondPrecision(uploaded.mtime)`, `size: localBuffer.byteLength`), and return `{ bytesDownloaded: remoteBuffer.byteLength, bytesUploaded: localBuffer.byteLength, resolution: "interactive_local", size: localBuffer.byteLength }`.
      2. `"keep_remote"`: write `remoteBuffer` to `localReadPath` via `this.vault.adapter.writeBinary(localReadPath, remoteBuffer, buildWriteOptions(effectiveRemoteMtime))`, call `this.notifyLocalMutation(normalizedPath)`, re-stat `localReadPath` for `resolvedMainMtime` (falling back to `effectiveRemoteMtime`), upsert `SyncStateStore`, and return `{ bytesDownloaded: remoteBuffer.byteLength, bytesUploaded: 0, resolution: "interactive_remote", size: remoteBuffer.byteLength }`.
      3. `"merge"`: validate `decision.mergedContent instanceof ArrayBuffer` (throw `Error` if missing/invalid) and `decision.mergedContent.byteLength <= MAX_CHUNKED_FILE_SIZE_BYTES` (throw `Error` if oversized). Check `util.throwIfAborted(signal)`. Compute `mergeMtime = util.toSecondPrecision(Number.isFinite(now) && now > 0 ? now : Date.now())`, write `mergedContent` locally FIRST (`writeBinary(localReadPath, mergedContent, buildWriteOptions(mergeMtime))`) so user edits are not lost on upload failure, call `this.notifyLocalMutation(normalizedPath)`, re-stat `localReadPath` for `resolvedMergedMtime` (falling back to `mergeMtime`), upload `mergedContent` to `resolveRemotePathCasing(...)` via `this.uploadContent(...)`, upsert `SyncStateStore`, and return `{ bytesDownloaded: remoteBuffer.byteLength, bytesUploaded: mergedContent.byteLength, resolution: "interactive_merged", size: mergedContent.byteLength }`.
      4. `"keep_both"`: check `util.throwIfAborted(signal)` and fall through to the existing `"keep_both"` conflict-copy flow.
  - When `this.settings.conflictStrategy === "interactive"` and `this.resolveConflictInteractive === null` (for example automatic background sync, real-time targeted sync, or headless execution), fall through directly to the lossless `"keep_both"` conflict-copy flow without interrupting the user.
- Update `executePlan()` and `executeTargetedConflict()` accounting:
  - Add `"interactive_local"` and `"interactive_merged"` (the remote-mutating interactive resolutions) to the `addTaintedDirectoryChain(taintedDirsLower, ...)` check alongside `"keep_both"` and `"newest_wins_local"` so incremental folder ETag reconciliation refreshes modified remote folder ETags.
  - Extend the exhaustive `switch (outcome.resolution)` in both methods to increment `summary.conflictsInteractive += 1` for `"interactive_local"`, `"interactive_merged"`, and `"interactive_remote"`.

### 2.5. History, Sync Log, Plugin Integration, and Documentation (`src/sync/history.ts`, `src/ui/sync_log_view.ts`, `src/main.ts`, `README.md`, `AGENTS.md`)
- `src/sync/history.ts`:
  - Add `"interactive_local"`, `"interactive_merged"`, and `"interactive_remote"` to `VALID_RESOLUTIONS`.
  - Initialize `conflictsInteractive: 0` in `createEmptyRunSummary()`, copy it in `cloneRunSummary()`, and sanitize it via `sanitizeNonNegativeInt(raw.conflictsInteractive)` in `sanitizeRunSummary()` (preserving backward compatibility with existing `sync-history.json` files).
  - Include `"interactive_local"` and `"interactive_merged"` in legacy upload byte recovery and `"interactive_remote"` in legacy download byte recovery.
- `src/ui/sync_log_view.ts`:
  - Add strict Sentence case entries to `CONFLICT_RESOLUTION_LABELS`:
    - `interactive_local: "Kept local version"`
    - `interactive_merged: "Saved merged version"`
    - `interactive_remote: "Kept remote version"`
  - Update `formatRunMarkdownSummary()` conflict breakdown line to include `interactive: ${conflictsInteractive}` alongside `keep both`, `newest wins`, and `identical`.
  - Update `resolveRunTransferBytes()` fallback for `"interactive_local"` and `"interactive_merged"` (upload) and `"interactive_remote"` (download).
- `src/main.ts`:
  - In `VaultDavPlugin.triggerSync(trigger: SyncRunTrigger = "manual")`: pass `(context: ConflictModalContext, signal?: AbortSignal): Promise<ConflictResolutionDecision> => resolveConflictModal(this.app, context, signal)` as the 8th `SyncEngine` argument when `trigger === "manual"`, and `null` when `trigger === "auto"`.
  - In `VaultDavPlugin.triggerTargetedSync(events)`: pass `null` as the 8th `SyncEngine` argument so background real-time sync never interrupts typing with modals (falling back losslessly to `"keep_both"`).
- Update `README.md` (`Settings` table and `Sync Behavior`) and `AGENTS.md` (`Architecture & Naming` entries for `src/sync/diff.ts`, `src/ui/conflict_modal.ts`, `src/types.ts`, `src/settings.ts`, `src/sync/engine.ts`, `src/sync/history.ts`, `src/ui/sync_log_view.ts`, `src/main.ts`, and `styles.css`).

## 3. Verification Plan
- `tests/diff.test.ts`:
  - `decodeTextIfValid` distinguishes valid UTF-8 Markdown from null-byte binary headers (PNG/PDF), invalid UTF-8 byte sequences, and buffers exceeding `MAX_DIFF_TEXT_BYTES`.
  - `computeLineDiff` accurately computes `"add"`, `"remove"`, and `"context"` lines with 1-based line numbers, handles empty strings and CRLF/CR line endings cleanly, enforces `MAX_DIFF_LINES`, and degrades deterministically without losing lines when edit distance exceeds `MAX_DIFF_EDIT_DISTANCE`.
  - `buildMergeDraft` emits `<<<<<<< Local` / `=======` / `>>>>>>> Remote` blocks for two-sided, add-only, and remove-only hunks while preserving shared context lines.
  - `analyzeConflictBuffers` returns `"too_large"`, `"binary"`, `"too_many_lines"`, or `{ isTextDiff: true, lines, mergeDraft }`.
- `tests/conflict_modal.test.ts`:
  - Renders modal via `setTitle("Resolve conflict")`, metadata cards (including invalid/zero mtime fallback to `"Unknown time"`), unified diff rows with line numbers and `+`/`-`/` ` markers, accessible merge `<textarea>` (`aria-label="Merged result"`), and action buttons without `innerHTML` or inline styles.
  - Focuses `"Keep both"` by default, marks `"Save merged"` with `mod-cta`, omits diff/editor/`"Save merged"` for binary, `> 1 MB`, or `> 5000`-line files with exact Sentence case notices.
  - Resolves `"keep_local"`, `"keep_remote"`, `"keep_both"`, and `"merge"` (with UTF-8 `ArrayBuffer` payload), defaults to `"keep_both"` on modal dismissal (`close()`), enforces single-settlement, resolves immediately without opening when `signal` is pre-aborted, and closes + cleans up listeners + removes classes when `signal` aborts while open.
- `tests/settings.test.ts`:
  - Verifies `sanitizeConflictStrategy()` accepts `"interactive"`, `"keep_both"`, and `"newest_wins"` and falls back to `"keep_both"` on invalid values.
  - Verifies `getSettingDefinitions()` includes `"interactive": "Ask me (visual diff)"` and updated `desc`, and `setControlValue("conflictStrategy", "interactive")` persists cleanly.
- `tests/engine.test.ts`:
  - Updates existing inline `SyncRunSummary` fixtures with `conflictsInteractive: 0`.
  - Verifies `executeConflict` with `"interactive"` strategy: skips modal when byte-identical; falls back losslessly to `"keep_both"` when `resolveConflictInteractive === null`; executes remote upload (`"interactive_local"`), local write + `notifyLocalMutation` (`"interactive_remote"`), local write + `notifyLocalMutation` + remote upload (`"interactive_merged"`), and conflict-copy flow (`"keep_both"`); rejects missing/invalid or oversized `mergedContent`; serializes concurrent conflict prompts (max 1 active modal at a time) without poisoning subsequent prompts on error; respects `AbortSignal` mid-prompt and while queued.
  - Verifies `executePlan` and `executeTargetedConflict` taint `taintedDirsLower` for `"interactive_local"` and `"interactive_merged"` (and not `"interactive_remote"`), and increment `summary.conflictsInteractive`.
- `tests/main.test.ts`:
  - Verifies `loadSettings()` / `persistSettingsData()` sanitize and preserve `"interactive"`.
  - Verifies `triggerSync("manual")` opens `ConflictResolutionModal` for interactive conflicts, `cancelActiveSync()` / `onunload()` closes an open `ConflictResolutionModal` and cancels cleanly, and `triggerSync("auto")` and `triggerTargetedSync()` pass `null` (never opening `ConflictResolutionModal`, resolving conflicts via `"keep_both"`).
- `tests/history.test.ts` & `tests/sync_log_view.test.ts`:
  - Verifies `SyncHistoryStore` round-trips `"interactive_local"`, `"interactive_merged"`, `"interactive_remote"`, and `conflictsInteractive`, and deserializes legacy runs missing `conflictsInteractive` as `0`.
  - Verifies `SyncLogView` renders interactive resolution labels, includes `interactive:` count in copied Markdown summaries, and computes legacy transfer byte fallbacks for interactive resolutions.
- `tests/obsidian_linter.test.ts`:
  - Verifies `src/sync/diff.ts` and `src/ui/conflict_modal.ts` are loaded and pass `no-inner-html`, `no-static-styles-assignment`, `ui/sentence-case`, manual-heading, deprecated `setWarning()`, native button click, and zero dead `.vaultdav-conflict-*` CSS class synchronization checks.

## 4. Implementation Steps
1. Extend `src/types.ts` with `ConflictModalContext`, `ConflictResolutionChoice`, `ConflictResolutionDecision`, `ConflictResolutionHandler`, extended `ConflictResolutionMode` and `ConflictStrategy`, and `SyncRunSummary.conflictsInteractive`.
2. Add `sanitizeConflictStrategy()`, updated `"Conflict strategy"` dropdown definition, and `setControlValue()` handling in `src/settings.ts`, and wire `sanitizeConflictStrategy()` in `src/main.ts`.
3. Implement `src/sync/diff.ts` (`decodeTextIfValid`, `splitTextLines`, `computeLineDiff`, `buildMergeDraft`, `analyzeConflictBuffers`) and unit tests in `tests/diff.test.ts`.
4. Implement `ConflictResolutionModal` and `resolveConflictModal()` in `src/ui/conflict_modal.ts` along with scoped mobile-safe `.vaultdav-conflict-*` rules in `styles.css`, and add unit tests in `tests/conflict_modal.test.ts`.
5. Update `SyncEngine` in `src/sync/engine.ts` (`resolveConflictInteractive` constructor injection, serialized prompt queue, `"interactive"` routing in `executeConflict`, `taintedDirsLower`, and `conflictsInteractive` accounting) and update `src/sync/history.ts` and `src/ui/sync_log_view.ts`.
6. Wire manual-only `resolveConflictModal` injection and background `"keep_both"` fallback in `src/main.ts`, then add and update tests across `tests/settings.test.ts`, `tests/engine.test.ts`, `tests/main.test.ts`, `tests/history.test.ts`, `tests/sync_log_view.test.ts`, and `tests/obsidian_linter.test.ts`, and synchronize `README.md` and `AGENTS.md`.
