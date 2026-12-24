# VaultDAV

Bidirectional Nextcloud WebDAV sync for Obsidian on Desktop, Android, and iOS. Requires Obsidian 1.13.2 or newer.

## Installation

### Manual

1. Download `main.js`, `manifest.json`, and `styles.css` from the latest [GitHub Release](https://github.com/akjir/vaultdav/releases/latest).
2. Copy the files into `<vault>/<config-dir>/plugins/vaultdav/`.
3. Reload Obsidian and enable **VaultDAV** under **Settings > Community plugins**.

### BRAT

1. Install the [BRAT](https://github.com/TfTHacker/obsidian42-brat) community plugin.
2. Add `akjir/vaultdav` in BRAT settings.
3. Enable **VaultDAV** under **Settings > Community plugins**.

## Setup

### Sign in with Nextcloud (recommended)

1. In Obsidian, open **Settings > VaultDAV** and enter your **Server URL** (for example, `https://cloud.example.com`).
2. Click **Sign in with Nextcloud** to open your Nextcloud instance in your browser and approve access (click **Cancel sign-in** to stop waiting). VaultDAV fills in **Server URL** and **Username** and stores the generated app password in Obsidian SecretStorage automatically.
3. Optionally set **Remote base directory** (defaults to the vault name, or click **Browse...** to select an existing remote folder), check **Resolved WebDAV URL** (`https://<domain>/remote.php/dav/files/<user>/<remote-base-dir>/`), and click **Test connection** (which also reports available Nextcloud storage space when advertised by the server).

### Manual app password

Use manual setup for reverse proxies or custom authentication setups:

1. In Nextcloud, go to **Settings > Security > Devices & sessions**, enter a device name, and click **Create new app password**.
2. In Obsidian, open **Settings > VaultDAV** and set **Server URL**, **Username**, **App password** (via Obsidian SecretStorage), and optionally **Remote base directory** (defaults to the vault name, or click **Browse...** to select an existing remote folder).
3. Check **Resolved WebDAV URL** (`https://<domain>/remote.php/dav/files/<user>/<remote-base-dir>/`) and click **Test connection** (which also reports available Nextcloud storage space when advertised by the server).

## Settings

### Connection

| Setting | Description |
| :--- | :--- |
| Server URL | Nextcloud host or WebDAV URL. Uses `https://` if omitted; only `http://` and `https://` are allowed. |
| Sign in with Nextcloud | Authenticate in your browser to create and store a Nextcloud app password automatically. |
| Username | Nextcloud account username. |
| App password | Obsidian SecretStorage entry for your Nextcloud app password. |
| Remote base directory | Target folder inside your Nextcloud files root. Defaults to the vault name; use **Browse...** to navigate and choose an existing folder. |
| Resolved WebDAV URL | Live preview of the full WebDAV endpoint constructed from server URL, username, and remote base directory. |
| Test connection | Verify Nextcloud WebDAV credentials, remote directory access, and available storage space. |

### Sync behavior

| Setting | Description |
| :--- | :--- |
| Sync direction | Per-device sync mode: `Bidirectional (default)`, `Download only (mirror remote)`, or `Upload only (push local)`. |
| Conflict strategy | Concurrent edit handling: `Keep both (create conflict copy)` (default), `Newest wins`, or `Ask me (visual diff)`. |

### Automatic sync

| Setting | Description |
| :--- | :--- |
| Sync interval | Auto-sync interval in minutes (`0` to `10080`; `0` disables auto-sync). |
| Real-time sync | Automatically sync local file changes shortly after editing (disabled by default; paused in download-only mode). |
| Real-time debounce delay | Seconds to wait after the last local edit before syncing changes (`1` to `300`, default `5`; shown when **Real-time sync** is enabled). |
| Sync on startup | Run an automatic sync shortly after opening the vault (disabled by default). |
| Startup sync delay | Seconds to wait after vault layout loads before running startup sync (`0` to `300`, default `5`; shown when **Sync on startup** is enabled). |
| Sync on app resume | Run an automatic sync when returning to the app after the cooldown elapses (disabled by default). |
| Resume sync cooldown | Minimum seconds between the previous sync and a resume-triggered sync (`15` to `3600`, default `60`; shown when **Sync on app resume** is enabled). |
| Sync when back online | Run an automatic sync shortly after the device regains network connectivity (disabled by default). |

### Network and battery

| Setting | Description |
| :--- | :--- |
| Pause auto-sync on cellular or metered networks | Skip automatic background and real-time sync when connected to a cellular, metered, or data-saver network (disabled by default). |
| Pause auto-sync on low battery | Skip automatic background and real-time sync when the device is discharging at or below 15% battery or data saver is active (disabled by default). |

### Selective sync

| Setting | Description |
| :--- | :--- |
| Ignore patterns | Newline-separated glob patterns or folder paths to exclude from synchronization on this device (for example, `assets/**` or `*.pdf`; also reads an optional vault-root `.vaultdavignore` file). |
| Maximum file size | Skip syncing files larger than this size in MB on this device (`0` to `1024`, default `0` for no limit). |

### Configuration sync

| Setting | Description |
| :--- | :--- |
| Sync appearance and snippets | Sync `appearance.json`, `themes/`, and `snippets/` across devices (disabled by default; credentials, workspaces, and plugin data remain permanently excluded). |
| Sync core settings and hotkeys | Sync `app.json`, `core-plugins.json`, and `hotkeys.json` across devices (disabled by default; credentials, workspaces, and plugin data remain permanently excluded). |
| Sync community plugin list | Sync `community-plugins.json` (enabled plugin list only; disabled by default; plugin files, plugin data, credentials, and workspaces remain permanently excluded). |

### Deletion protection

| Setting | Description |
| :--- | :--- |
| Mass deletion file threshold | Warn before deleting at least this many files in a single sync (`0` to `10000`, default `50`; `0` disables). |
| Mass deletion percentage threshold | Warn before deleting at least this percentage of tracked files in a single sync (`0` to `100`, default `10`; `0` disables). |

### Transfers and history

| Setting | Description |
| :--- | :--- |
| Parallel requests | Maximum parallel WebDAV requests for remote scans and file transfers (`1` to `5`, default `4`). |
| Request timeout | Timeout in seconds for standard WebDAV requests (`5` to `300`, default `30`; file transfers allow twice this limit). |
| Chunking threshold | File size in MB (`1` to `512`, default `90`) above which uploads use Nextcloud chunked transfer. |
| Chunk size | Chunk size in MB (`1` to `512`, default `10`) for chunked uploads and parallel range downloads. |
| Sync log retention | Days to keep local sync history (`1` to `365`, default `30`). |

### Troubleshooting

| Setting | Description |
| :--- | :--- |
| Debug logging | Write redacted debug messages to the developer console to help diagnose sync issues (disabled by default). |
| Open sync log | Open the sync log pane to inspect run history, warnings, and active conflicts. |
| Preview sync changes | Run a read-only dry-run scan to review planned uploads, downloads, renames, conflicts, and deletions. |
| Force full remote scan | Run a manual sync that inspects every remote folder instead of reusing cached folder tags. |
| Reset local sync index | Clear the device-local sync index after confirmation without deleting vault or Nextcloud files. |

## Commands

- **Synchronize now**: Run a sync immediately (also available via the **Synchronize with Nextcloud** ribbon icon).
- **Test Nextcloud WebDAV connection**: Verify credentials, remote folder access, and available Nextcloud storage space when advertised by the server.
- **Open sync log**: Open the sync log pane with run history, transfer byte totals, file events, active conflict copies (with direct compare and resolve actions), dry-run preview trigger (**Preview**), and Markdown export (also available via the ribbon icon).
- **Cancel synchronization**: Cancel an active sync gracefully (also available via the **Cancel sync** button in the sync log toolbar).
- **Pause or resume automatic sync**: Pause or resume scheduled background, lifecycle, and real-time sync for the current session without changing saved settings (also available via the **Pause auto-sync** / **Resume auto-sync** button in the sync log toolbar).
- **Resolve active conflicts**: Compare and resolve active `.conflict-*` copies sequentially using the visual diff and merge modal.
- **Force full remote scan**: Run a manual sync that bypasses folder ETag pruning to inspect every remote directory without clearing the local sync index.
- **Reset local sync index**: Clear the device-local sync index (`sync-state.json`) after confirmation without deleting vault or Nextcloud files so the next sync performs a full reconciliation.
- **Preview sync changes**: Run a read-only dry-run scan to inspect planned uploads, downloads, local renames, conflicts, deletions, folder creations, estimated transfer sizes, and warnings before optionally applying changes (also available via the **Preview** button in the sync log toolbar).

On desktop, the status bar displays live vault discovery and transfer progress, shows a clickable paused indicator while automatic sync is paused, and stays clickable when a sync finishes with errors or fails.

### File Explorer Context Menu

Right-clicking or long-pressing a non-excluded file or folder in Obsidian's File Explorer provides contextual actions:

- **Sync with Nextcloud**: Synchronize the selected file immediately (or run a manual sync for a folder or in `Download only` mode). Shown when configured, idle, and the path is not ignored.
- **Exclude from sync**: Append a root-anchored rule for the selected file or folder to **Ignore patterns** without deleting existing local or remote copies. Shown when the path is not already ignored.
- **Open in Nextcloud**: Open the selected file or folder in your Nextcloud web interface in the system browser. Shown when server URL and username are configured.

## Sync Behavior

- Syncs vault content by default (notes, attachments, and regular folders). Excludes `<config-dir>` by default, all hidden dot-files and dot-folders (for example `.trash/`, `.git/`, `.svn/`, `.DS_Store`, `.vaultdavignore`), `node_modules/`, `Thumbs.db`, and `desktop.ini`.
- Supports optional, disabled-by-default **Configuration sync** toggles under `<config-dir>` for appearance (`appearance.json`, `themes/`, `snippets/`), core settings (`app.json`, `core-plugins.json`, `hotkeys.json`), and the enabled community plugin list (`community-plugins.json`). Even when enabled, `<config-dir>/plugins/**` (including all plugin code and `data.json` secrets), `workspace*.json`, and hidden entries inside `<config-dir>` remain permanently excluded, `<config-dir>` itself is never deleted or moved, custom ignore rules still apply, toggling a category triggers a full remote scan, and disabling a category stops syncing it without deleting existing local or remote copies.
- Supports device-local selective sync rules via **Ignore patterns** in settings and an optional vault-root `.vaultdavignore` file (`#` comments, `*`, `?`, `**`, and root-anchored paths containing `/`; `!` matches literally). `.vaultdavignore` is not synced across devices. Adding an ignore rule stops syncing matched paths without deleting existing local or remote copies, and editing rules automatically triggers a full remote scan to rediscover newly un-ignored remote files.
- Supports a device-local **Maximum file size** limit (`0` to `1024` MB; `0` disables) that skips oversized files non-destructively across full and real-time synchronization without deleting existing local or remote copies, records bounded warnings in the sync log, and automatically triggers a full remote scan when the limit changes.
- Tracks modification times, ETags, and Nextcloud file IDs locally to sync additions, edits, deletions, and unambiguous remote file renames (renaming local files via Obsidian's `FileManager` so internal links update automatically without re-downloading unchanged bytes). Changing the server, username, or remote base directory resets local sync state automatically so existing files are not deleted.
- Removes locally deleted vault items using Obsidian's configured deletion preference via `FileManager` (system trash, `.trash`, or permanent delete) for indexed items, falling back to adapter trash or removal when an item is unindexed.
- Records bounded, sanitized warnings in the sync log when local or remote files or folders are skipped because of invalid cross-platform path names (such as colons, trailing dots, leading or trailing segment spaces, forbidden names, or control characters) or exceeding the 64-level folder depth limit, while keeping excluded paths silent.
- Transfers files as binary data, using Nextcloud chunked uploads above the configured threshold and parallel range downloads for files larger than 5 MB. Records a non-blocking low-space warning in the sync log before transfers start when planned uploads exceed Nextcloud's reported available storage quota.
- Resolves identical concurrent edits without creating copies. For differing edits, `Keep both` creates a `.conflict-*` copy, `Newest wins` keeps the newer file, and `Ask me (visual diff)` opens a unified diff and merge modal during manual syncs (with metadata-only selection for binary, >1 MB, or >5000-line files, and non-interruptive `Keep both` fallback during automatic background and real-time syncs). Existing `.conflict-*` copies can also be compared, merged, promoted, or trashed directly from the sync log pane or via the **Resolve active conflicts** command.
- Supports optional real-time sync (disabled by default) that coalesces rapid local edits, renames, and deletions and syncs only changed paths after the configured debounce delay, falling back to a full sync on large bursts.
- Supports optional lifecycle sync triggers (all disabled by default): a once-per-load startup sync after vault layout finishes loading, an app resume sync on focus or visibility return bounded by a configurable cooldown across full syncs, and a debounced reconnect sync shortly after regaining connectivity from an offline state. All lifecycle triggers follow the same quiet and network/battery eligibility rules as scheduled background auto-sync.
- Supports temporary session-scoped pausing of scheduled background, lifecycle, and real-time sync via the command palette or sync log toolbar without modifying saved settings; pausing resets on restart or reload, skips automatic and real-time triggers quietly without consuming the resume cooldown or queuing edits, and keeps manual sync available.
- Skips scheduled background and real-time syncs quietly while offline, and optionally pauses them on cellular, metered, data-saver, or low-battery conditions (failing open on platforms such as iOS/WebKit where network-type or battery APIs are unavailable), while keeping manual sync available at all times.
- Runs scheduled background auto-syncs quietly when already syncing or when no files or conflicts change (still recording runs in sync history), avoids repeating identical configuration warnings until settings or the condition change, and notifies when files or conflicts change, a sync is cancelled, or errors occur.
- Protects against accidental bulk deletions via configurable file-count and percentage thresholds (percentage checks require at least 10 tracked files). Automatic background and real-time syncs abort fail-closed without deleting files when a threshold is reached, while manual syncs pause before applying changes and prompt for confirmation.
- Supports graceful cancellation mid-sync or on plugin unload, preserving completed transfers in sync state, cleaning up incomplete chunked upload staging folders, and recording a `Cancelled` run in sync history.
- Supports per-device **Sync direction** modes: `Bidirectional (default)` syncs changes both ways, `Download only (mirror remote)` performs zero remote writes, suspends the real-time watcher without altering its saved setting, mirrors remote additions/edits/deletions/renames, and saves local-only `.conflict-*` copies on differing edits, and `Upload only (push local)` performs zero local writes, pushes local additions/edits/deletions (overwriting remote on conflict), and warns instead of deleting remotely modified files when a tracked file was deleted locally.
- Supports explicit recovery commands: **Force full remote scan** bypasses folder ETag pruning on demand without resetting sync state, and **Reset local sync index** clears `sync-state.json` after confirmation (leaving sync history and vault/Nextcloud files intact) to recover from server restores or backup rollbacks.
- Supports a strictly read-only dry-run preview (**Preview sync changes** command or the **Preview** button in the sync log toolbar) that probes the remote target and computes the sync plan in memory without modifying local files, remote Nextcloud data, sync state, or sync history, displaying category filters, estimated transfer sizes, target-drift or low-space quota warnings, and mass deletion notices before optionally triggering a manual sync.
- Stores sync state and history per device under `<config-dir>/plugins/vaultdav/` (`sync-state.json` and `sync-history.json`). History is pruned automatically by age, run count, and a 1 MB size limit.

## Compatibility

- Supports Desktop, Android, and iOS on Obsidian 1.13.2 or newer.
- Apple iOS blocks self-signed TLS certificates in Obsidian. Use a valid CA-signed HTTPS certificate (for example, Let's Encrypt) when syncing from iOS.

## Permissions and Privacy

VaultDAV has zero runtime dependencies, collects no telemetry, and communicates exclusively with the user-configured Nextcloud WebDAV server (over HTTPS by default, or HTTP only when explicitly configured). Obsidian SecretStorage stores the Nextcloud app password per device; VaultDAV never writes it in plaintext to `<config-dir>/plugins/vaultdav/data.json`.

VaultDAV uses the following Obsidian capabilities:

| Capability | Purpose |
| :--- | :--- |
| **Vault Enumeration** | Uses `vault.adapter.list` (with `adapter.stat`) during sync to list non-excluded files and folders, verify that a folder is empty before local deletion, and prevent `.conflict-*` filename collisions during targeted conflict resolution. Uses `vault.getFiles` and `vault.getAbstractFileByPath` to list active `.conflict-*` conflict copies in the sync log pane, open synced files, and resolve indexed items for native trash. |
| **Vault Read** | Uses `vault.adapter.readBinary` to read non-excluded local files as binary data for Nextcloud uploads and conflict resolution (byte comparison and conflict copy creation). Uses `vault.adapter.read` and Obsidian `loadData` to read VaultDAV's own files in `<config-dir>/plugins/vaultdav/` (`data.json`, `sync-state.json`, and `sync-history.json`) and the optional device-local vault-root `.vaultdavignore` file. |
| **Vault Write** | Uses `vault.adapter.writeBinary` to save downloaded files, merged conflict files, and `.conflict-*` copies, `vault.adapter.mkdir` to create synced folders and parent directories, `app.fileManager.renameFile` (falling back to `vault.adapter.rename` when an item is unindexed or a newly created folder is not yet indexed) to apply remote file renames while updating internal links, and `app.fileManager.trashFile` (honoring Obsidian's configured deletion preference for indexed items, falling back to `vault.adapter.trashLocal`, `remove`, or empty-only `rmdir`) to remove non-excluded items deleted on Nextcloud and resolved `.conflict-*` copies. Uses `vault.adapter.write` and Obsidian `saveData` to store VaultDAV settings, `sync-state.json`, and `sync-history.json` in `<config-dir>/plugins/vaultdav/`. |
| **Clipboard Access** | Write-only (`navigator.clipboard.writeText`). Runs only when the user clicks **Copy summary** in the sync log pane to copy a Markdown summary of the selected sync run (with credentials redacted and excluded paths filtered). VaultDAV never reads existing clipboard contents. |
| **External Browser** | Uses `window.open` (`noopener,noreferrer`) only when the user clicks **Sign in with Nextcloud** to open the validated same-origin Nextcloud Login Flow v2 sign-in page or selects **Open in Nextcloud** from the File Explorer context menu to open the validated same-origin Nextcloud Files page in the system browser. |

All sync operations enforce `isExcludedPath` to exclude the Obsidian configuration directory (`Vault#configDir`, `.obsidian` by default) unless the user explicitly enables safe opt-in **Configuration sync** categories (appearance/themes/snippets, core settings/hotkeys, or `community-plugins.json`), and always exclude hidden dot-files and dot-folders, `node_modules/`, `Thumbs.db`, and `desktop.ini`. Under every configuration, VaultDAV never uploads, downloads, moves, or deletes `<config-dir>` itself, `<config-dir>/plugins/**` (including `<config-dir>/plugins/vaultdav/data.json`, `sync-state.json`, `sync-history.json`, and other plugins' code or `data.json`), `workspace.json`, `workspace-mobile.json`, `workspaces.json`, `.git/`, or `.trash/`.

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
npm run dev
```

## License

GNU General Public License v3.0. See [LICENSE](LICENSE).

Sync logic and WebDAV quirk handling are inspired by [remotely-save](https://github.com/remotely-save/remotely-save).
