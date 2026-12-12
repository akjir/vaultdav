# Proposal 020: Per-Device Maximum File Size Filter

- **Status:** Draft
- **Date:** 2026-12-13
- **Scope:** `src/types.ts`, `src/settings.ts`, `src/sync/state.ts`, `src/sync/engine.ts`, `src/sync/watcher.ts`, `src/main.ts`, `tests/settings.test.ts`, `tests/state.test.ts`, `tests/engine.test.ts`, `tests/watcher.test.ts`, `tests/main.test.ts`, `tests/obsidian_linter.test.ts`

## 1. Objective
Mobile devices often have limited local storage and metered bandwidth, making it undesirable to download large PDFs, audio recordings, or video attachments that still need to synchronize between desktop computers. This proposal adds a device-local maximum file size limit (`maxFileSizeMB`) that skips oversized files non-destructively during full and real-time synchronization and surfaces clear Sync Log warnings.

## 2. Technical Design

### 2.1. Settings and Types (`src/types.ts`, `src/settings.ts`)
- Extend `VaultDavSettings` (alphabetical property order):
  - `maxFileSizeMB: number` (default: `0`, where `0` means no user-configured limit beyond the engine's hard safety cap; clamped `0` to `1024`).
- Add `MAX_USER_FILE_SIZE_MB: number = 1024` and `sanitizeMaxFileSizeMB(value: unknown): number` in `src/settings.ts`.
- Add a declarative `type: "number"` control in `VaultDavSettingTab.getSettingDefinitions()` under `"Advanced sync"` (or `"Mobile and network"`):
  - `name: "Maximum file size"`
  - `desc: "Skip syncing files larger than this size in MB on this device (0 for no limit)."`

### 2.2. Non-Destructive Sync Engine and State Integration (`src/sync/engine.ts`, `src/sync/state.ts`)
- Resolve `const maxFileSizeBytes: number = settings.maxFileSizeMB > 0 ? settings.maxFileSizeMB * 1024 * 1024 : 0;`.
- **Non-Destructive Exclusion Transition:**
  - During `buildSyncPlan()` and `runTargetedSync()`, if `maxFileSizeBytes > 0` and an existing local or remote file has `size > maxFileSizeBytes`:
    - Skip uploading, downloading, conflict creation, or deleting that file on either side.
    - Emit a bounded structured `SyncLogEvent` (`kind: "warning"`, `path`, `size`, `message: "Skipped file exceeding maximum file size limit."`) once per skipped file (capped to avoid log flooding).
    - Do NOT emit `delete_local` or `delete_remote` when a previously tracked file grows past `maxFileSizeBytes` or when the user lowers `maxFileSizeMB`; instead, prune its local tracking record (or leave remote/local copies intact) just like selective ignore rules.
- **ETag Pruning Invalidation:**
  - Fold `maxFileSizeMB` into the local sync state rules signature (or persist `maxFileSizeMB` alongside `ignoreRulesSignature` in `SyncStateData`) so increasing or clearing `maxFileSizeMB` automatically forces a full remote scan to rediscover previously skipped remote files.
- **Real-Time Watcher (`src/sync/watcher.ts` / `runTargetedSync`):**
  - When `runTargetedSync()` checks `adapter.stat()` or `statRemote()`, enforce `maxFileSizeBytes` before any transfer or deletion and emit the warning event.

### 2.3. Compatibility Constraints
- Device-local setting stored in `data.json` (never synced because `<config-dir>` is excluded).
- Numeric bounds validated with `Number.isFinite()` before byte multiplication (`MB * 1024 * 1024`).
- Full Desktop, Android, and iOS compatibility (`isDesktopOnly: false`) and strict `ui/sentence-case`.

## 3. Verification Plan
- `tests/settings.test.ts`:
  - Verify `DEFAULT_SETTINGS.maxFileSizeMB === 0`, `sanitizeMaxFileSizeMB()` clamping (`-1`, `NaN`, `0`, `25`, `2000`), and declarative setting rendering.
- `tests/engine.test.ts`:
  - Verify oversized local files are not uploaded and oversized remote files are not downloaded, with `warning` events recorded in `SyncResult.events`.
  - Verify lowering `maxFileSizeMB` does not delete already-synced local or remote files.
  - Verify raising or disabling `maxFileSizeMB` invalidates cached folder ETag pruning and downloads previously skipped remote files.
  - Verify `runTargetedSync()` respects `maxFileSizeMB` on create, modify, and rename events.
- `tests/obsidian_linter.test.ts`:
  - Verify new setting labels and descriptions comply with `ui/sentence-case`.

## 4. Implementation Steps
1. Add `maxFileSizeMB` to `VaultDavSettings` in `src/types.ts`, plus defaults, sanitizer, and declarative setting control in `src/settings.ts` and `src/main.ts`.
2. Include `maxFileSizeMB` in `SyncStateStore` rule-change detection (`src/sync/state.ts`) to trigger full remote scans when relaxed.
3. Enforce non-destructive size filtering and bounded warning capture in `buildSyncPlan()`, `runSync()`, and `runTargetedSync()` (`src/sync/engine.ts`).
4. Add unit tests across `tests/settings.test.ts`, `tests/state.test.ts`, `tests/engine.test.ts`, `tests/main.test.ts`, and `tests/obsidian_linter.test.ts`, then run `scripts/verify.sh`.
