# VaultDAV AI Assistant Rules

> [!IMPORTANT]
> Update this file when the architecture or file names change.

- **Goal:** Synchronize Obsidian vaults bidirectionally with Nextcloud via WebDAV.
- **Zero External Dependencies:** Prohibit `dependencies`, `peerDependencies`, and `optionalDependencies` in `package.json`. Restrict `devDependencies` strictly to `esbuild`, `happy-dom`, `obsidian`, `typescript`, and `vitest`. In `src/`, import only `"obsidian"` and relative modules (`./`, `../`); prohibit Node.js built-ins (`node:*`, `fs`, `path`, `http`, `crypto`) and third-party packages.
- **Core Rules:** Support Desktop and Mobile (`isDesktopOnly: false`). User-facing support remains Nextcloud WebDAV only; `src/webdav/targets/` isolates the internal standard RFC 4918 WebDAV target. Edit modular files in `src/`; NEVER edit bundled `main.js`.
- **Version Control:** NEVER commit or push unless the user explicitly instructs you to do so.
- **Language & Style:** Write all responses, code, comments, docs, tests, skills, and commits in concise English (ASD-STE100 80%, no emojis). Use 4-space indent, LF endings, single EOF newline, zero trailing spaces, alphabetical functions/methods, explicit initialization, zero `any`, and top-level `UPPER_SNAKE_CASE` static `Set`/`Map`/`RegExp` instances. Activate `typescript-standards` for `.ts`/`.mjs` and `css-standards` for `styles.css`/UI classes.
- **Toolchain & Maintenance:** TypeScript 5.x (strict `tsconfig.json`), ESBuild, Obsidian API (`>=1.13.2`). Write TDD tests in `tests/` for every feature, branch, state transition, or bug fix. Keep `README.md`, `manifest.json`, `versions.json`, `CHANGELOG.md`, `vaultdav.code-workspace`, and `AGENTS.md` (< `24,000` bytes) aligned (`update-documentation`, `vaultdav-dev-workflow`).

## Architecture & Naming
- `src/main.ts`: Slim Obsidian `Plugin` facade (lifecycle, commands, ribbon, status bar, `SyncLogView`).
- `src/types.ts`: Strict TypeScript interfaces, `SyncCancelledError`, `WebDavTimeoutError`, and type guards.
- `src/log.ts`: `log.*` redacting logger, `Notice` wrapper, transfer progress formatter, and recursive secret sanitizer.
- `src/settings_schema.ts`, `src/settings.ts`, `src/settings_store.ts`: Defaults/bounds and `sanitizeSettings()`, declarative `VaultDavSettingTab` (`getSettingDefinitions()`), and `SecretStorage`-backed `SettingsStore`.
- `src/utilities.ts` & `src/util/{paths,ignore,webdav_url,eligibility}.ts`: Public `util.*` facade plus vault paths, linear-time ignore globs, WebDAV URLs/hrefs, and auto-sync eligibility probes.
- `src/webdav/{client,http,transfers,walk,xml_parser}.ts` & `src/webdav/targets/{types,webdav,nextcloud,nextcloud_login_flow,registry}.ts`: `WebDavClient` facade, origin-checked `requestUrl` retry/abort transport, shared/range transfers, ETag-pruned remote walker, `207 Multi-Status` XML parser, Nextcloud Login Flow v2 client, and internal target descriptors/registry (Nextcloud OC-Chunked v1 and standard RFC 4918 WebDAV).
- `src/sync/{storage,state,history_sanitize,history_retention,history,watcher_coalescer,watcher,diff}.ts`: Persistence queue/bounded-JSON helpers, sync state store, history sanitization/retention/store, debounced coalescing `VaultWatcher`, and UTF-8/Myers line diff engine.
- `src/sync/{engine,engine_helpers,etag_pruner,planner,local_fs,transfers,conflicts,plan_phases,plan_executor}.ts`: `SyncEngine` facade, shared helpers, directory ETag pruner, delta planner and mass-deletion evaluator, local walker/trash, concurrency-gated transfers, conflict resolver, and phased plan executor.
- `src/sync/{targeted,targeted_order,targeted_events,targeted_rename}.ts`: Real-time targeted sync orchestrator, event DAG ordering/remapping, single-path execution, and atomic `MOVE`/case-only rename handling.
- `src/sync/{coordinator,coordinator_results,scheduler,active_conflicts,active_conflict_io}.ts`: Lifecycle-guarded sync coordinator and result recorder, pause/eligibility scheduler, and TOCTOU-safe active `.conflict-*` resolver and I/O layer.
- `src/ui/{ui_utils,conflict_modal,folder_browser_modal,safety_modal,sync_log_view,sync_log_model,sync_log_markdown,sync_log_panels,sync_log_details_panel}.ts` & `styles.css`: Shared `AbortableModal`/UI controls, visual diff/merge, remote folder browser, mass-deletion, and sync-index reset modals, dockable `SyncLogView` modules, and `.vaultdav-*` theme-token CSS.
- `scripts/{verify.sh,check-rules.mjs}` & `scripts/rules/{css,hygiene,proposals,typescript,utils}.mjs`: Unified verification gate (`--fast`, default, `--eslint`, `--show-advisories`) and modular Node built-in static rules.

## Technical Constraints
- **Network & Binary Safety:** Use Obsidian `requestUrl` exclusively (no `fetch`/`XMLHttpRequest`). Transfer payloads as `ArrayBuffer` (`application/octet-stream`). Cap parallel WebDAV requests to 3–5 to avoid Nextcloud rate limits and `423 Locked`.
- **File System & Auth:** Use `app.vault.adapter`, `app.vault`, and `app.fileManager` for local I/O. Authenticate with HTTP Basic Auth and on-demand `app.secretStorage` App Passwords (never plaintext in `data.json`) against `http(s)://<domain>/remote.php/dav/files/<user>/<remote-base-dir>/` for Nextcloud (or the configured prefix URL for the internal RFC 4918 target; `http://`/`https://` only).
- **Exclusions & Safety:** Exclude dynamic `Vault#configDir` (never hardcode `.obsidian`), dot-files/folders (`.trash/`, `.git/`, `.svn/`, `.DS_Store`), `node_modules/`, `Thumbs.db`, and `desktop.ini`. Enforce `/` or end-of-string prefix boundaries, reject `.`/`..` segments, and validate numeric inputs with `Number.isFinite()`.
- **Obsidian Linter Compliance (`eslint-plugin-obsidianmd`):** Enforce strict Sentence case (approved proper nouns/acronyms: `HTTP`, `MB`, `Nextcloud`, `URL`, `WebDAV`), declarative `getSettingDefinitions()`, zero `VaultDAV` in commands/headings, no default hotkeys, no `detachLeavesOfType` in `onunload()`, Obsidian DOM helpers only (no `innerHTML`/native DOM creation/inline styles), `window.*` timers, no `console.log`/`console.info`/lookbehinds/`while (true)`/control-char regexes/`:has()`, and valid manifest metadata (details in `typescript-standards` and `css-standards`).
