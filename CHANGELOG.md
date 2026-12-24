# Changelog

All notable changes to this project will be documented in this file.

## [1.8.0] - 2026-12-24

### Added
- Add a troubleshooting section in plugin settings with a redacted debug logging toggle and direct actions to open the sync log, preview sync changes, force a full remote scan, or reset the local sync index.
- Add configurable parallel WebDAV request concurrency (`1` to `5`) and WebDAV request timeout (`5` to `300` seconds) settings under transfers and history.
- Add inline integer-range validation for all numeric plugin settings.

### Changed
- Reorganize plugin settings into clear domain sections with the connection test placed directly in the connection section, show trigger delay and cooldown inputs only when their corresponding trigger is enabled, and clarify `.vaultdavignore` and download-only real-time behavior in setting descriptions.

### Fixed
- Prevent path aliasing and custom-ignore bypasses on filenames containing non-breaking spaces, pin root-mounted Nextcloud WebDAV paths strictly to the server root, validate Nextcloud sign-in endpoints and HTTP header/ETag values, and close log redaction gaps for hash parameters, nested URLs, and percent-encoded credentials.
- Protect local and remote files against concurrent edit overwrites during downloads, deletions, interactive conflict resolution, and failed local renames, and restore saved credentials safely if saving Nextcloud sign-in settings fails or is interrupted.
- Fix weak ETag change detection, nested weak or empty directory ETag pruning, decomposed Unicode and case-mismatched local file targeting, atomic directory moves across custom-ignored paths, case-only rename handling, single-file bidirectional reconciliation, and real-time event coalescing edge cases.
- Prevent cross-reload sync index overwrites, lost ignore-pattern edits, dropped real-time edits during battery eligibility checks, coordinator lock deadlocks, stalled sibling scans on error, oversized sync index writes, and cleared status bar errors after quiet automatic syncs.
- Reduce peak memory usage during concurrent large downloads and large file conflict resolution, and eliminate redundant filesystem probes during uploads and downloads.
- Fix modal list collapse on compact viewports, clipboard copying from popout windows, filtered run auto-follow, and disabled action button states during sync index resets in the sync log.

## [1.7.0] - 2026-12-20

### Added
- Add a read-only dry-run sync preview command, sync log toolbar action, and interactive modal to review planned uploads, downloads, renames, conflicts, deletions, folder creations, transfer size estimates, and warnings before optionally applying changes.
- Add File Explorer context menu actions for non-excluded files and folders to sync with Nextcloud, exclude from sync, or open directly in the Nextcloud web interface.
- Add browser-based Nextcloud Login Flow v2 sign-in from plugin settings to authenticate and store an app password directly in Obsidian SecretStorage.
- Add a read-only remote folder browser in plugin settings to navigate and select the target remote base directory.
- Add a Nextcloud storage quota indicator in connection tests and a non-blocking low-space warning in the sync log when planned uploads exceed available storage.
- Detect remote file renames and moves on Nextcloud during full synchronization to rename local files directly, preserving Obsidian internal links and avoiding unnecessary re-downloads.
- Add per-device sync direction modes (bidirectional, download only, and upload only) to support read-only mirror and push-only devices.
- Add commands to force a full remote scan bypassing folder ETag pruning and to reset the local sync index safely after confirmation.
- Add opt-in configuration sync toggles for appearance and snippets, core settings and hotkeys, and the enabled community plugin list while keeping plugin files, plugin data, credentials, and workspace layouts permanently excluded.

### Changed
- Modularize WebDAV server target handling internally while preserving existing Nextcloud synchronization behavior and settings compatibility.

### Fixed
- Harden Nextcloud URL validation, browser sign-in subpath scoping, secret redaction against control-character and URL fragment leaks, credential rollback on save failures, and WebDAV response namespace and byte-range integrity checks.
- Fix real-time rename ordering and case-only, type-change, or fallback rename edge cases, protect local files, conflict copies, and nested configuration folder ancestors against concurrent or unintended changes, preserve UTF-8 BOM markers in merged diffs, and fix weak ETag pruning and folder creation races.
- Prevent dropped real-time changes, lost app-resume cooldowns, and concurrent conflict edits during sync-index resets, cancel active browser sign-in when editing the server URL, and fix unload, history-clearing, and dialog cleanup edge cases.
- Reduce peak memory use and redundant disk, keychain, and vault scans across full and real-time synchronization, large transfers, conflict resolution, dry-run preview, folder browsing, and sync log filtering while preserving keyboard focus and wrapping long file paths cleanly.

## [1.6.1] - 2026-12-13

### Fixed
- Prevent weak ETag delete failures, unsafe HTTP 502 retries during chunk assembly or remote moves, synchronous cancellation stalls, and concurrent file-versus-chunk transfer overloads.
- Protect interactive and active conflict resolution against concurrent edits to original files or conflict copies, and avoid overwriting existing custom-ignored conflict copies during synchronization.
- Fix real-time event coalescing, custom ignore rebuilds, backward clock-step suppression, case-only and degraded directory renames, and local case-mismatched or decomposed Unicode path handling.
- Harden plugin unload/reload guards, atomic history and state persistence, credential and URL redaction, and vault synchronization memory efficiency on large vaults.
- Preserve search input focus, caret selection, pagination button focus, scroll positions, live conflict updates across view reopen, accurate failed or omitted event notices, and accessible list semantics in the sync log and dialogs.
- Improve multi-window compatibility and layout rendering performance in the conflict dialog and sync log.

## [1.6.0] - 2026-12-13

### Added
- Add direct visual diff and merge resolution for existing conflict copies from the sync log pane and the command palette.
- Add a device-local maximum file size limit to skip oversized files non-destructively across full and real-time synchronization with bounded sync log warnings.
- Add a session-scoped pause toggle in the command palette and sync log toolbar to temporarily suspend scheduled, lifecycle, and real-time syncs while keeping manual sync available and showing a clickable desktop status bar indicator.
- Add opt-in automatic sync triggers on vault startup, app resume with configurable cooldown, and network reconnection.
- Record bounded, sanitized warnings in the sync log when local or remote files or folders are skipped because of invalid cross-platform path names or exceeding the maximum folder depth.

### Changed
- Honor Obsidian's configured file deletion preference (system trash, vault trash, or permanent deletion) when removing locally synced items deleted on Nextcloud.
- Keep scheduled background auto-sync quiet when already running or when no files or conflicts change, and avoid repeating identical configuration notices until settings or the condition change.
- Display live vault discovery progress in the desktop status bar while scanning before file transfers begin.

### Fixed
- Prevent connection tests from creating missing remote base directories on Nextcloud, and report when the target folder will be created on first sync.
- Prevent sync history cards from clipping or overflowing on touch devices and allow the sync history list to expand into available vertical space while sharing height and scrolling cleanly alongside run details and active conflicts.
- Harden synchronization, WebDAV transport, real-time watching, local state persistence, conflict resolution, and log redaction against race conditions, stale state, case-only rename orphans, custom-ignore bypasses, weak ETag preconditions, and memory spikes on large diffs or files.
- Preserve keyboard focus, scroll positions, active event filters, and mobile touch targets in the sync log and confirmation dialogs.

## [1.5.0] - 2026-12-12

### Added
- Add network and power state detection to skip automatic and real-time sync while offline and optionally pause them on cellular, metered, data-saver, or low-battery conditions while keeping manual sync available.
- Add an interactive conflict resolution strategy with a unified visual diff and merge dialog during manual synchronization, with metadata-only selection for binary or large files and non-interruptive conflict-copy fallback during automatic and real-time syncs.
- Add a mass deletion safety guard with configurable file-count and percentage thresholds that blocks automatic and real-time syncs fail-closed and prompts for confirmation on manual syncs before deleting files.
- Add device-local selective sync ignore rules via plugin settings and an optional vault-root ignore file, excluding matched files and folders non-destructively across full and real-time synchronization.
- Add optional real-time synchronization (disabled by default) with a configurable debounce delay to sync local edits, renames, and deletions shortly after changes occur.
- Allow cancelling an active synchronization gracefully from the command palette, the sync log toolbar, or plugin unload while preserving completed sync state, cleaning up incomplete chunked uploads, and recording cancelled runs in sync history.

### Fixed
- Improve sync log keyboard focus visibility, mobile touch target sizing, right-to-left layout alignment, numeric counter alignment, and screen-reader labels.
- Harden log sanitization against malformed object prototypes and tighten compile-time type safety across sync, state, and log components.
- Protect remote file deletions with conditional ETag preconditions and remote directory verification to prevent unintended directory wipes or concurrent edit loss.
- Prevent real-time rename fallbacks from deleting remote files when the destination cannot be synced, and enforce mass deletion safety thresholds on degraded rename batches.
- Bound local and remote directory scans against cyclic expansion, fail closed on overflowing remote file sizes and invalid configuration folders, and verify local file sizes before reading.

## [1.4.0] - 2026-12-09

### Changed
- Skip listing unchanged remote folders during sync by reusing folder ETags, with automatic periodic full scans and safe fallback on partial errors or missing server ETags.
- Retry transient 502 Bad Gateway responses with jittered backoff, honor server Retry-After headers, and send total file size metadata during chunked uploads for upfront quota and integrity checks.

### Fixed
- Prevent unintended deletions under file-versus-folder type conflicts, when replacing a deleted file with a new empty folder, and when changing only the letter case of the remote base directory.
- Resolve concurrent edits occurring within the same second with equal file size without silently diverging, and record actual server response metadata during downloads and pre-read local timestamps during uploads.
- Enforce request timeouts across all WebDAV operations, checkpoint local sync state during large transfer batches, and clean up failed chunked uploads reliably regardless of file names.
- Skip local files and folders with leading or trailing whitespace with a warning instead of failing with missing-file errors.
- Harden server URL validation, Markdown summary exports, log credential redaction, and oversized state file protection.
- Improve sync log view duration and byte-size formatting, omitted-event notices, live toolbar updates, multi-pane history clearing, and plugin unload lifecycle handling.

## [1.3.0] - 2026-11-24

### Added
- Add a dockable sync log view with run history, upload/download byte totals, file-level sync events, active conflicts, and Markdown export.
- Add device-local sync history with configurable retention and automatic storage limits.
- Show a clickable Desktop status bar indicator when a sync finishes with errors.
- Show the full resolved Nextcloud WebDAV URL live in plugin settings.

### Changed
- Require Obsidian 1.13.2 or newer and use declarative plugin settings exclusively.
- Synchronize vault content only by excluding the Obsidian configuration directory and hidden files without deleting existing files.
- Assume `https://` automatically for bare server hostnames and allow only `http://` and `https://` URLs.
- Disable mobile auto-capitalization on text and search inputs.

### Fixed
- Harden local sync state and history storage against invalid paths, concurrent writes, and oversized files.
- Harden the sync log view against unsafe file opening, excluded path exposure, unredacted clipboard exports, and view lifecycle race conditions.
- Harden vault path, WebDAV URL, and exclusion validation against whitespace smuggling, malformed configuration paths, and empty credential authorities.
- Improve credential redaction in sync logs to handle malformed URLs safely.
- Reset local sync state automatically when the remote Nextcloud WebDAV target changes to prevent unintended deletions.
- Prevent recursive remote and local folder deletions when folders contain skipped, forbidden, or mismatched-type entries.
- Harden credential redaction, server URL validation, and local path resolution against nested error leaks, query parameters, and unsafe path prefixes.

## [1.2.0] - 2026-11-24

### Added
- Support Obsidian 1.13+ settings search while maintaining compatibility with Obsidian 1.11.4 to 1.12.x.

### Changed
- Enforce zero-warning Obsidian plugin checks during releases.

### Fixed
- Harden WebDAV path parsing and exclusion checks against path traversal, spoofing, and filter bypasses.
- Prevent orphaned background transfer requests when a sync fails.

## [1.1.0] - 2026-11-24

### Added
- Add automated CI checks and attested GitHub Release publishing.

### Changed
- Store Nextcloud app passwords in Obsidian SecretStorage instead of plaintext settings (requires Obsidian 1.11.4 or newer).
- Migrate legacy plaintext passwords automatically on load and redact sensitive credentials from URLs and error logs.

### Fixed
- Fix Obsidian plugin review and build configuration issues.

## [1.0.0] - 2026-11-23

### Added
- Initial release of VaultDAV.
