# Proposal 006: Mass Deletion Safety Guard

- **Status:** Implemented
- **Date:** 2026-10-15
- **Scope:** `src/types.ts`, `src/settings.ts`, `src/ui/safety_modal.ts`, `src/sync/engine.ts`, `src/main.ts`, `styles.css`, `README.md`, `AGENTS.md`, `tests/obsidian_mock.ts`, `tests/settings.test.ts`, `tests/safety_modal.test.ts`, `tests/engine.test.ts`, `tests/main.test.ts`, `tests/obsidian_linter.test.ts`

## 1. Objective
If `sync-state.json` is stale or a user accidentally moves or deletes a large folder on a device, a single synchronization cycle (`buildSyncPlan()` in full sync or `runTargetedSync()` in real-time sync) can schedule dozens or hundreds of `delete_local` or `delete_remote` file deletions. This proposal adds configurable file-count and percentage deletion thresholds in settings, aborts automatic background syncs (`triggerSync("auto")` and `triggerTargetedSync()`) fail-closed without interrupting the user, and pauses interactive manual syncs (`triggerSync("manual")`) before executing any state, local, or remote mutations to request explicit confirmation via a native Obsidian `Modal`.

## 2. Technical Design

### 2.1. Types, Constants, and Settings (`src/types.ts`, `src/settings.ts`, `src/main.ts`)
- Extend `src/types.ts` (zero imports; keep declarations and interface fields sorted alphabetically):
  ```typescript
  export type MassDeletionConfirmHandler = (
      summary: MassDeletionSummary,
      signal?: AbortSignal
  ) => Promise<boolean>;

  export interface MassDeletionSummary {
      affectedPaths: ReadonlyArray<string>;
      deleteLocalCount: number;
      deleteRemoteCount: number;
      deletionPercentage: number;
      totalDeletions: number;
      totalTrackedFiles: number;
  }
  ```
  - Add `aborted?: boolean;` to `SyncResult` (alphabetically before `cancelled?: boolean;`). Omit `aborted` on normal and cancelled runs; set `aborted: true` only when the mass deletion safety guard aborts the run (matching the existing `cancelled?: boolean` omission pattern for backward compatibility).
  - Add to `VaultDavSettings` (sorted alphabetically):
    - `massDeleteFileThreshold: number;` (default: `50`, `0` to disable, max: `10000`)
    - `massDeletePercentThreshold: number;` (default: `10`, `0` to disable, max: `100`)
- Extend `src/settings.ts` (sorted alphabetically across constants, exported sanitizers, and class methods):
  - Export module top-level constants:
    - `MAX_MASS_DELETE_FILE_THRESHOLD: number = 10000`
    - `MAX_MASS_DELETE_PERCENT_THRESHOLD: number = 100`
  - Add `massDeleteFileThreshold: 50` and `massDeletePercentThreshold: 10` to `DEFAULT_SETTINGS`.
  - Export sanitizers using `Number.isFinite()` guards (mirroring `sanitizeSyncInterval()`):
    - `sanitizeMassDeleteFileThreshold(value: unknown): number`: when `typeof value === "number" && Number.isFinite(value) && value >= 0`, return `Math.min(MAX_MASS_DELETE_FILE_THRESHOLD, Math.floor(value))`; otherwise return `DEFAULT_SETTINGS.massDeleteFileThreshold` (`50`).
    - `sanitizeMassDeletePercentThreshold(value: unknown): number`: when `typeof value === "number" && Number.isFinite(value) && value >= 0`, return `Math.min(MAX_MASS_DELETE_PERCENT_THRESHOLD, Math.floor(value))`; otherwise return `DEFAULT_SETTINGS.massDeletePercentThreshold` (`10`).
  - Add declarative `type: "number"` definitions under the existing `"Advanced sync"` group in `VaultDavSettingTab.getSettingDefinitions()` (Obsidian `>=1.13.2`, strict Sentence case):
    - `name`: `"Mass deletion file threshold"`, `desc`: `"Warn before deleting at least this many files in a single sync (0 to disable)."`, `control`: `{ defaultValue: DEFAULT_SETTINGS.massDeleteFileThreshold, key: "massDeleteFileThreshold", max: MAX_MASS_DELETE_FILE_THRESHOLD, min: 0, placeholder: "50", step: 1, type: "number" }`
    - `name`: `"Mass deletion percentage threshold"`, `desc`: `"Warn before deleting at least this percentage of tracked files in a single sync (0 to disable)."`, `control`: `{ defaultValue: DEFAULT_SETTINGS.massDeletePercentThreshold, key: "massDeletePercentThreshold", max: MAX_MASS_DELETE_PERCENT_THRESHOLD, min: 0, placeholder: "10", step: 1, type: "number" }`
  - Wire `"massDeleteFileThreshold"` and `"massDeletePercentThreshold"` in `VaultDavSettingTab.getControlValue()` and `VaultDavSettingTab.setControlValue()` (parsing input via `parseNumericInput(value)` and sanitizing before saving).
- Extend `src/main.ts` settings lifecycle:
  - Load and sanitize `massDeleteFileThreshold` and `massDeletePercentThreshold` in `VaultDavPlugin.loadSettings()`.
  - Persist both sanitized fields in `VaultDavPlugin.persistSettingsData()` and include sanitized values in `VaultDavPlugin.getResolvedSettings()`.

### 2.2. Threshold Evaluation (`src/sync/engine.ts`)
Keep `src/sync/engine.ts` acyclic (do not import `src/settings.ts`). Define module top-level constants in `src/sync/engine.ts`:
- `export const MIN_TRACKED_FILES_FOR_PERCENT_GUARD: number = 10`
- `const DEFAULT_MASS_DELETE_FILE_THRESHOLD: number = 50`
- `const DEFAULT_MASS_DELETE_PERCENT_THRESHOLD: number = 10`
- `const MAX_MASS_DELETE_FILE_THRESHOLD: number = 10000`
- `const MAX_MASS_DELETE_PERCENT_THRESHOLD: number = 100`

Implement pure exported helper `evaluateMassDeletionRisk` and internal helper `countTrackedFiles` in `src/sync/engine.ts`:
```typescript
export function evaluateMassDeletionRisk(
    plan: SyncPlan,
    totalTrackedFiles: number,
    settings: Pick<
        VaultDavSettings,
        "massDeleteFileThreshold" | "massDeletePercentThreshold"
    >,
    configDir: string = "",
    customMatchers?: ReadonlyArray<CompiledIgnoreRule>
): MassDeletionSummary | null;
```
- Validate all numeric inputs defensively with `Number.isFinite()`:
  - `safeTrackedFiles`: `Number.isFinite(totalTrackedFiles) && totalTrackedFiles > 0 ? Math.floor(totalTrackedFiles) : 0`.
  - `fileThreshold`: `Number.isFinite(settings.massDeleteFileThreshold) && settings.massDeleteFileThreshold >= 0 ? Math.min(MAX_MASS_DELETE_FILE_THRESHOLD, Math.floor(settings.massDeleteFileThreshold)) : DEFAULT_MASS_DELETE_FILE_THRESHOLD` (fail closed to default on corrupted non-finite or negative values; `0` explicitly disables).
  - `percentThreshold`: `Number.isFinite(settings.massDeletePercentThreshold) && settings.massDeletePercentThreshold >= 0 ? Math.min(MAX_MASS_DELETE_PERCENT_THRESHOLD, Math.floor(settings.massDeletePercentThreshold)) : DEFAULT_MASS_DELETE_PERCENT_THRESHOLD`.
- Scan `plan.actions` for non-directory actions (`action.isDirectory !== true`) with `action.type === "delete_local"` or `action.type === "delete_remote"`:
  - Normalize `action.path` via `util.normalizeVaultPath(action.path)`. Skip empty paths (`""`) and excluded paths (`util.isExcludedPath(normalizedPath, configDir, customMatchers)`).
  - Deduplicate case-insensitively (`seenLower: Set<string>`) so duplicate or case-colliding entries never double-count.
  - Accumulate `deleteLocalCount`, `deleteRemoteCount`, and `affectedPaths` sorted lexicographically (`a < b ? -1 : a > b ? 1 : 0`) for deterministic modal display and test assertions.
- Compute `totalDeletions = deleteLocalCount + deleteRemoteCount` and `deletionPercentage = safeTrackedFiles > 0 ? (totalDeletions * 100) / safeTrackedFiles : 0`.
- Return a `MassDeletionSummary` (with `totalTrackedFiles: safeTrackedFiles`) when `totalDeletions > 0` and either:
  1. `fileThreshold > 0 && totalDeletions >= fileThreshold`, or
  2. `percentThreshold > 0 && safeTrackedFiles >= MIN_TRACKED_FILES_FOR_PERCENT_GUARD` and the percentage threshold is met using overflow-safe exact integer comparison (`safeTrackedFiles <= Math.floor(Number.MAX_SAFE_INTEGER / MAX_MASS_DELETE_PERCENT_THRESHOLD) ? totalDeletions * 100 >= percentThreshold * safeTrackedFiles : deletionPercentage >= percentThreshold`), avoiding IEEE-754 double-rounding bypasses on exact ratios (such as `29 / 100` at `29%`).
  Otherwise return `null`.
- Define `countTrackedFiles(records, configDir, customMatchers)` to count entries in `Object.values(this.stateStore.getAll())` where `!record.isDirectory && !util.isExcludedPath(record.path, configDir, customMatchers)`.
- For `runTargetedSync()`, collect distinct case-insensitive paths from `phase3FileDeletes` whose `this.stateStore.getRecord(event.path)` exists and has `!record.isDirectory`, map them into synthetic `{ depth: 0, isDirectory: false, path, type: "delete_remote" }` actions on a `SyncPlan`, and evaluate them through the same `evaluateMassDeletionRisk()` helper so full sync and real-time sync share identical threshold logic.

### 2.3. Obsidian Confirmation Modal and Styling (`src/ui/safety_modal.ts`, `styles.css`)
Create `src/ui/safety_modal.ts` (importing only `"obsidian"` and `type { MassDeletionSummary }` from `"../types"`) with exported constant `MAX_PREVIEW_PATHS: number = 20` and these public declarations:
```typescript
export class MassDeletionModal extends Modal {
    public constructor(
        app: App,
        summary: MassDeletionSummary,
        onResolve: (confirmed: boolean) => void,
        signal?: AbortSignal
    );
}

export function confirmMassDeletionModal(
    app: App,
    summary: MassDeletionSummary,
    signal?: AbortSignal
): Promise<boolean>;
```
- Complies with `eslint-plugin-obsidianmd`, `isDesktopOnly: false`, and `css-standards`:
  - Sets title exclusively via `this.setTitle("Confirm mass deletion")` (never creates manual `h1`–`h6` elements).
  - Builds DOM exclusively with `this.contentEl.empty()`, `createEl()`, `createDiv()`, and `Setting` (`no-inner-html`, zero inline styles).
  - Uses strict Sentence case for all text and button labels (`"Confirm mass deletion"`, `"Cancel"`, `"Delete files"`).
- Summary and preview formatting:
  - Format `deletionPercentage` deterministically with `formatDeletionPercentage(pct)`: return `"0"` if `!Number.isFinite(pct) || pct <= 0`; otherwise round to one decimal place (`Math.round(pct * 10) / 10`), omitting `.0` for whole numbers (`15%`, `13.3%`).
  - Pluralize file count (`totalDeletions === 1 ? "1 file" : "${totalDeletions} files"`).
  - Render `<p class="vaultdav-safety-summary">`:
    - When `summary.totalTrackedFiles > 0`: `"Synchronization plans to delete <count> (<deleteLocalCount> local, <deleteRemoteCount> on Nextcloud, <pct>% of tracked files). Do you want to proceed?"`
    - When `summary.totalTrackedFiles === 0`: `"Synchronization plans to delete <count> (<deleteLocalCount> local, <deleteRemoteCount> on Nextcloud). Do you want to proceed?"`
  - Render `<ul class="vaultdav-safety-list">` with `<li class="vaultdav-safety-path">` entries for the first `MAX_PREVIEW_PATHS` (`20`) items in `summary.affectedPaths`. When `summary.affectedPaths.length > MAX_PREVIEW_PATHS`, render `<p class="vaultdav-safety-more">` with text `"And <remaining> more..."`.
- Buttons, focus, single-settlement, and `AbortSignal` lifecycle:
  - Render actions via `new Setting(this.contentEl)` (adding class `"vaultdav-safety-actions"` to `settingEl`):
    - `"Cancel"` button: settles with `false`, calls `this.close()`, and receives default focus in `onOpen()` (when `typeof cancelBtn.buttonEl.focus === "function"`).
    - `"Delete files"` button: calls `.setDestructive()` (Obsidian `>=1.13.0`, replacing deprecated `.setWarning()`), settles with `true`, and calls `this.close()`.
  - Guard resolution with `private settled: boolean = false` so button clicks, `Escape`, backdrop clicks, `close()`, and `AbortSignal` aborts resolve the promise at most once.
  - `MassDeletionModal.onOpen()` and `confirmMassDeletionModal(app, summary, signal?)`:
    - If `signal?.aborted === true`, `confirmMassDeletionModal` resolves `false` immediately without opening a modal; direct `MassDeletionModal.onOpen()` also checks `if (this.signal?.aborted === true) { this.close(); return; }` before rendering DOM or attaching listeners.
    - Otherwise `onOpen()` empties `this.contentEl.empty()`, adds `"vaultdav-safety-modal"` to `this.contentEl`, attaches a `{ once: true }` `"abort"` listener on `signal` that calls `this.close()`, renders the summary, preview list, and action buttons, and focuses `"Cancel"`.
    - In `onClose()`, detach the `"abort"` listener from `signal`, remove `"vaultdav-safety-modal"` from `this.contentEl`, call `this.contentEl.empty()`, and settle with `false` if `!this.settled`.
- Add scoped CSS rules in `styles.css` using documented Obsidian tokens only (`--size-4-1`..`--size-4-4`, `--radius-s`, `--border-width`, `--background-*`, `--text-*`, `--font-*`; zero hardcoded colors, zero `!important`, zero inline styles, zero dead classes, mobile-safe touch targets):
  - `.vaultdav-safety-modal`: flex column layout with `--size-4-2` gap and `min-width: 0`.
  - `.vaultdav-safety-summary`: `margin: 0`, `overflow-wrap: break-word`, `font-variant-numeric: tabular-nums`, `color: var(--text-normal)`.
  - `.vaultdav-safety-list`: `margin: 0`, `list-style-position: inside`, bounded `max-height: 240px`, `overflow-y: auto`, `overscroll-behavior: contain`, `padding: var(--size-4-2)`, border/radius/background using `--border-width`, `--background-modifier-border`, `--radius-s`, `--background-primary`.
  - `.vaultdav-safety-path`: `font-family: var(--font-monospace)`, `font-size: var(--font-ui-smaller)`, `color: var(--text-normal)`, `word-break: break-all`.
  - `.vaultdav-safety-more`: `margin: 0`, `font-size: var(--font-ui-smaller)`, `color: var(--text-muted)`, `font-variant-numeric: tabular-nums`.
  - `.vaultdav-safety-actions`: border-top divider and spacing; inside `@media (pointer: coarse)`, set `.vaultdav-safety-actions button { min-height: 36px; }` for mobile iOS/Android touch ergonomics (without resetting `box-shadow: none`).

### 2.4. Execution Gate in `SyncEngine` (`src/sync/engine.ts`)
- Extend `SyncEngine` constructor with a 7th optional parameter matching existing trailing null-default conventions:
  `confirmMassDeletion: MassDeletionConfirmHandler | null = null`
  stored as `private readonly confirmMassDeletion: MassDeletionConfirmHandler | null;`.
- Add private helper `enforceMassDeletionGuard(risk: MassDeletionSummary, result: SyncResult, signal?: AbortSignal): Promise<"allow" | "aborted" | "cancelled">`:
  1. If `this.confirmMassDeletion === null`:
     - Set `result.aborted = true`.
     - Append `"Mass deletion aborted by safety guard."` to `result.errors`, increment `result.summary.errors += 1`, and push `{ kind: "error", message: "Mass deletion aborted by safety guard." }` to `result.events`.
     - Return `"aborted"`.
  2. Otherwise invoke `await this.confirmMassDeletion(risk, signal)` in `try / catch`:
     - On `catch (err: unknown)`:
       - If `isSyncCancelledError(err) || isSignalAborted(signal)`: set `result.cancelled = true` and return `"cancelled"`.
       - Otherwise fail closed: build `msg = "Mass deletion confirmation failed: " + redactSensitiveText(err instanceof Error ? err.message : String(err))`, set `result.aborted = true`, append `msg` to `result.errors`, increment `result.summary.errors += 1`, push `{ kind: "error", message: msg }` to `result.events`, and return `"aborted"`.
     - After resolution:
       - If `isSignalAborted(signal)`: set `result.cancelled = true` and return `"cancelled"` (never proceed if cancellation raced with confirmation).
       - If `confirmed !== true`: set `result.aborted = true`, push `{ kind: "warning", message: "Mass deletion aborted by user." }` to `result.events`, increment `result.summary.warnings += 1`, and return `"aborted"`.
       - Otherwise return `"allow"`.
- Full sync gate (`executePlan()` and `runSync()`):
  - In `executePlan()`, immediately after the pre-abort check (`if (isSignalAborted(signal))`) and strictly before `this.stateStore.pruneExcludedRecords(customMatchers)`, `prune_state`/`noop` state updates, directory creations, file deletions, directory deletions, transfers, and `reconcileDirectoryEtags()`:
    - Compute `totalTrackedFiles = countTrackedFiles(this.stateStore.getAll(), this.configDir, customMatchers)`.
    - Call `const risk = evaluateMassDeletionRisk(plan, totalTrackedFiles, this.settings, this.configDir, customMatchers)`.
    - If `risk !== null`, await `this.enforceMassDeletionGuard(risk, result, signal)`; if the outcome is `"aborted"` or `"cancelled"`, return `result` immediately with zero mutations to `SyncStateStore`, local files, or Nextcloud.
  - In `runSync()`:
    - If `result.aborted === true`, restore `remoteTarget` to `""` when `previousTarget === ""` had set it in-memory prior to `executePlan()`, skip updating `syncsSinceFullWalk` and `ignoreRulesSignature`, and skip `this.stateStore.save()`.
- Real-time targeted sync gate (`runTargetedSync()`):
  - After `this.stateStore.load()` and any remote-target mismatch reset, and strictly before setting an empty `remoteTarget`, Phase 1 directory creates/renames, Phase 2 file transfers, Phase 3 file deletes, Phase 4 directory deletes, or `this.stateStore.save()`:
    - Compute `totalTrackedFiles` and evaluate tracked non-directory `phase3FileDeletes` via `evaluateMassDeletionRisk()`.
    - If `risk !== null`, await `this.enforceMassDeletionGuard(risk, result, signal)`; if the outcome is `"aborted"` or `"cancelled"`, return `result` immediately with zero mutations to `SyncStateStore`, local files, or Nextcloud.

### 2.5. Plugin Integration and Documentation (`src/main.ts`, `README.md`, `AGENTS.md`)
- In `VaultDavPlugin.triggerSync(trigger: SyncRunTrigger = "manual")`:
  - Pass `confirmMassDeletion` to `new SyncEngine(...)`:
    - `trigger === "manual"`: `(summary: MassDeletionSummary, signal?: AbortSignal): Promise<boolean> => confirmMassDeletionModal(this.app, summary, signal)`.
    - `trigger === "auto"` (scheduled interval or watcher overflow): `null` (fail closed without modal interruption).
  - Handle `result.aborted === true` immediately after the `result.cancelled === true` check:
    - Record a `SyncRunRecord` with `status: result.errors.length > 0 ? "failed" : "cancelled"`, `trigger`, `events`, and `summary` (both `"failed"` and warning-bearing `"cancelled"` runs are preserved as critical runs in `SyncHistoryStore` without modifying `SyncRunStatus` or `SyncLogView`), then check `if (this.isUnloaded) { return null; }`.
    - When `result.errors.length > 0` (auto-sync or headless/callback error abort): set `hasErrorStatus = true`, call `this.setStatusBarError("VaultDAV: mass deletion blocked")`, and call `log.notify("Mass deletion blocked by safety guard; run a manual sync to review and confirm.")`.
    - Otherwise (user declined the modal during manual sync): call `log.notify("Synchronization aborted by mass deletion safety guard.")` without leaving an error state in the status bar.
    - Return `result`.
- In `VaultDavPlugin.triggerTargetedSync(events)` (`trigger: "auto"`):
  - Pass `null` as `confirmMassDeletion` to `new SyncEngine(...)` (fail closed without modal interruption).
  - Handle `result.aborted === true` immediately after the `result.cancelled === true` check:
    - Record a `SyncRunRecord` with `status: result.errors.length > 0 ? "failed" : "cancelled"`, `trigger: "auto"`, `events`, and `summary`, then check `if (this.isUnloaded) { return null; }`.
    - Set `hasErrorStatus = true`, call `this.setStatusBarError("VaultDAV: mass deletion blocked")`, and call `log.notify("Mass deletion blocked by safety guard; run a manual sync to review and confirm.")`.
    - Return `result`.
- Note on `ui/sentence-case`: Both `log.notify(...)` messages use single-sentence strict Sentence case (no mid-string capitalized words) so `eslint-plugin-obsidianmd` and `tests/obsidian_linter.test.ts` pass cleanly.
- Update `README.md` (`Settings` table and `Sync Behavior`) and `AGENTS.md` (`Architecture & Naming` entries for `src/types.ts`, `src/settings.ts`, `src/ui/safety_modal.ts`, `src/sync/engine.ts`, `src/main.ts`, and `styles.css`).

## 3. Verification Plan
- `tests/obsidian_mock.ts`:
  - Add `Modal` mock (`app`, `containerEl`, `modalEl`, `titleEl`, `contentEl` with DOM helpers, `static instances`, `isOpen`, `title`, `setTitle`, `open`, `close`, `onOpen`, `onClose`).
  - Extend `MockButtonComponent` with `destructive: boolean` / `setDestructive()` (adding `"mod-destructive"`) alongside `warning: boolean` / `setWarning()` (adding `"mod-warning"`), wire real DOM `"click"` events to `onClick` handlers, and record all buttons added to a `Setting` (`buttons: MockButtonComponent[]`).
- `tests/settings.test.ts`:
  - Verify `DEFAULT_SETTINGS` includes `massDeleteFileThreshold: 50` and `massDeletePercentThreshold: 10`.
  - Verify declarative `getSettingDefinitions()` includes `"Mass deletion file threshold"` and `"Mass deletion percentage threshold"` under `"Advanced sync"` with exact min/max/step/placeholder/name/desc metadata.
  - Verify `sanitizeMassDeleteFileThreshold`, `sanitizeMassDeletePercentThreshold`, `getControlValue`, and `setControlValue` handle `0` (disable), valid integers, fractional truncation, clamping (`> 10000` -> `10000`, `> 100` -> `100`), and negative/`NaN`/`Infinity`/non-numeric fallback to defaults.
- `tests/safety_modal.test.ts`:
  - Verify `MassDeletionModal` sets title via `setTitle("Confirm mass deletion")`, renders singular/plural summary text, rounds `deletionPercentage` cleanly, omits percentage clause when `totalTrackedFiles === 0`, renders up to 20 paths and `"And <N> more..."` when truncated, focuses `"Cancel"` by default, styles `"Delete files"` with `mod-destructive`, and emits all `.vaultdav-safety-*` classes without `innerHTML` or inline styles.
  - Verify `confirmMassDeletionModal()` resolves `true` on `"Delete files"`, resolves `false` on `"Cancel"` or `close()` (Escape/backdrop), resolves only once (single-settlement), resolves `false` immediately when `signal` is already aborted without opening, and closes + resolves `false` + cleans up listeners when `signal` aborts while open.
- `tests/engine.test.ts`:
  - Update existing `VaultDavSettings` fixtures with `massDeleteFileThreshold` and `massDeletePercentThreshold`.
  - `evaluateMassDeletionRisk`: returns `null` below thresholds or when both thresholds are `0`; ignores directory deletions and excluded paths; deduplicates case-insensitively and sorts `affectedPaths`; guards non-finite/negative inputs (`Number.isFinite()`); triggers on file threshold (`>= 50`); triggers on percentage threshold (`>= 10%`) only when `totalTrackedFiles >= 10` unless file threshold is met.
  - `executePlan` & `runSync`: counts `totalTrackedFiles` from non-directory non-excluded `stateStore` records; aborts before `pruneExcludedRecords`, `prune_state`, `mkdir`, `delete`, `transfer`, and `reconcileDirectoryEtags` when `confirmMassDeletion` is `null` (records error, sets `aborted: true`), throws (fails closed with redacted error), or resolves `false` (records warning, sets `aborted: true`); returns `cancelled: true` without mutations when `signal` aborts during confirmation; `runSync()` skips `stateStore.save()`, cadence/ignore-signature updates, and initial `remoteTarget` mutation when aborted; proceeds normally when confirmed `true`.
  - `runTargetedSync`: guards tracked non-directory `phase3FileDeletes` before Phase 1/2/3/4 mutations and `stateStore.save()`; ignores untracked/directory/excluded delete events; aborts fail-closed when `confirmMassDeletion === null` or declined; cancels cleanly on `AbortSignal`; proceeds normally when confirmed or below thresholds.
- `tests/main.test.ts`:
  - Verify `loadSettings()` / `persistSettingsData()` sanitize and save both threshold settings.
  - Verify `triggerSync("manual")` opens `MassDeletionModal`, records `"cancelled"` with warning and notifies `"Synchronization aborted by mass deletion safety guard."` (no status bar error) when declined, and completes sync when confirmed.
  - Verify `triggerSync("auto")` and `triggerTargetedSync()` pass `null` (never open `MassDeletionModal`), record `"failed"` in sync history, set status bar error `"VaultDAV: mass deletion blocked"`, and notify `"Mass deletion blocked by safety guard; run a manual sync to review and confirm."`.
  - Verify `cancelActiveSync()` / `onunload()` closes an open `MassDeletionModal` and settles the run as `"cancelled"`.
- `tests/obsidian_linter.test.ts`:
  - Add `SET_TITLE_REGEX` (`\.setTitle\(`) to the `ui/sentence-case` literal scan and assert all new setting names/descriptions, modal title/button labels, and notice strings pass `ui/sentence-case`.
  - Verify `src/ui/safety_modal.ts` is loaded and passes `no-inner-html`, `no-static-styles-assignment`, manual-heading bans, and deprecated zero-argument `ButtonComponent.setWarning()` bans, and all `.vaultdav-safety-*` classes in `styles.css` stay synchronized with `src/`.

## 4. Implementation Steps
1. Extend `src/types.ts` with `MassDeletionConfirmHandler`, `MassDeletionSummary`, `SyncResult.aborted`, and `VaultDavSettings` threshold fields, and add `Modal` and `setDestructive`/`setWarning`/multi-button mocks to `tests/obsidian_mock.ts`.
2. Add constants, sanitizers, `DEFAULT_SETTINGS`, declarative `"Advanced sync"` definitions, and control handlers in `src/settings.ts`, and wire settings loading/persistence in `src/main.ts`.
3. Implement `MassDeletionModal` and `confirmMassDeletionModal()` in `src/ui/safety_modal.ts` along with scoped mobile-safe `.vaultdav-safety-*` rules in `styles.css`.
4. Implement `MIN_TRACKED_FILES_FOR_PERCENT_GUARD`, `evaluateMassDeletionRisk()`, `countTrackedFiles()`, `enforceMassDeletionGuard()`, and pre-mutation gates across `executePlan()`, `runSync()`, and `runTargetedSync()` in `src/sync/engine.ts`.
5. Wire manual modal confirmation and fail-closed auto-sync / real-time abort handling (history, status bar error, notices) in `src/main.ts`.
6. Update existing settings fixtures and add comprehensive unit and linter tests in `tests/settings.test.ts`, `tests/safety_modal.test.ts`, `tests/engine.test.ts`, `tests/main.test.ts`, and `tests/obsidian_linter.test.ts`, then update `README.md` and `AGENTS.md`.
