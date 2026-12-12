# TypeScript Security and Obsidian Compliance Reference

Details for Section 3 of [SKILL.md](../SKILL.md).

## 1. DOM XSS, Dynamic Code and Obsidian DOM Builders (`P-NO-INNER-HTML`, `P-NO-DYNAMIC-CODE`)
- Forbid `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `document.writeln`, `iframe.srcdoc`, and `Range.createContextualFragment` everywhere in `src/`.
- Build UI exclusively with Obsidian helpers (`containerEl.empty()`, `createEl()`, `createDiv()`, `createSpan()`, `setText()`), `classList` (or `addClass()`/`toggleClass()`), and `addEventListener` / `registerDomEvent` (zero inline `on*` attributes).
- Never assign static inline styles (`el.style.* = ...`, `el.style.setProperty(...)`, `el.style.cssText`, `setAttribute("style", ...)`, `setAttr("style", ...)`, `setCssStyles(...)`); toggle classes declared in `styles.css` instead (`no-static-styles-assignment`).
- Forbid `eval()`, `new Function()`, and string arguments to `window.setTimeout()` / `window.setInterval()`. Validate every `JSON.parse()` payload for object shape, field types, and numeric/string bounds before trusting it.
- Treat untrusted XML and SVG as hostile: parse WebDAV `207 Multi-Status` XML strictly via native `DOMParser` (`"application/xml"`), inspect parser errors, and never attach parsed XML nodes directly into the active HTML DOM.

## 2. Prototype Pollution, Untrusted Keys and ReDoS (`P-PROTO-SAFE`, `P-BOUND-ALLOC`, `P-NO-REDOS`)
- Use `Map`, `Set`, or `Object.create(null)` for untrusted keys (remote paths, file names, headers, persisted JSON records).
- On plain objects from `JSON.parse()`, reject `__proto__`, `constructor`, and `prototype` keys explicitly and guard reads with `Object.hasOwn(obj, key)` (never unguarded `for...in` or `key in obj`).
- Enforce explicit `MAX_*` byte, file-size, record-count, event-count, and depth limits BEFORE calling `adapter.read()`, `JSON.parse()`, `DOMParser.parseFromString()`, regex matching, or allocating buffers (check `adapter.stat()` size before reading `sync-state.json` or `sync-history.json`).
- Forbid nested quantifiers (`(a+)+`), overlapping alternations (`(a|a)+`), and unbounded greedy spans on untrusted input. Prefer linear `indexOf`, `startsWith`, `endsWith`, `slice`, and single-pass character-code loops (`util.hasControlChars()`, `O(N)` null-byte stripping).

## 3. Path Traversal, Case Collisions and Exclusion Safety (`P-PATH-SAFETY`)
- Route every local and remote path through `util.normalizeVaultPath` (backed by Obsidian `normalizePath`).
- Verify `/` or end-of-string boundaries whenever stripping URL or remote-base-dir prefixes so `/vault` never matches `/vault-backup`.
- Reject any path containing `.` or `..` segments, null bytes (`\0`), encoded traversal (`%2e%2e`, `%2f`, `%5c`), backslashes, or control characters.
- Never issue `DELETE` (local or remote) on an empty path (`""`), `"/"`, the remote base directory root, or `<config-dir>`. Guard against mass deletion when the remote target (`url`, `username`, or `remoteBaseDir`) changes by resetting local sync state first.
- Exclude `<config-dir>` dynamically using `app.vault.configDir` (never hardcode `.obsidian`), all hidden dot-files and dot-folders (`.trash/`, `.git/`, `.svn/`, `.DS_Store`), `node_modules/`, `Thumbs.db`, and `desktop.ini`.
- Canonicalize remote child paths against existing local folder casing to prevent case-collision duplicates or accidental deletions across case-sensitive (Linux/Nextcloud) and case-insensitive (Windows/macOS/iOS) filesystems.

## 4. WebDAV Transport and Credential Hygiene (`P-TRANSPORT-SECURITY`, `P-SECRET-HYGIENE`)
- Execute all HTTP and WebDAV operations exclusively through Obsidian `requestUrl` (never `fetch`, `XMLHttpRequest`, or Node `http`/`https`).
- Allow only `http://` and `https://` server URLs (bare hosts default to `https://`). Reject `javascript:`, `file:`, `data:`, `vbscript:`, protocol-relative `//host`, embedded URL credentials (`user:pass@host`), and server URL query or hash fragments.
- Retrieve the Nextcloud App Password on demand from `app.secretStorage` (`appPasswordSecret` ID stored in `data.json`, never the plaintext password).
- Redact credentials, `Authorization` headers, Basic auth Base64 tokens, and embedded URL userinfo via `redactSensitiveText` before writing console warnings/errors, Obsidian `Notice` messages, `sync-history.json`, or exported Markdown summaries.
- Prohibit `console.log` and `console.info` in `src/` (allow only `console.warn`, `console.error`, and gated `console.debug`).

## 5. Obsidian Plugin API and `eslint-plugin-obsidianmd` Matrix (`P-OBSIDIAN-API`)
- **Manifest (`validate-manifest`):** Keep `id`, `name`, `version`, `minAppVersion` (`1.13.2`), `description`, `author`, and `isDesktopOnly: false` synchronized across `manifest.json`, `package.json`, `package-lock.json`, and `versions.json`. `description` must be `<= 250` ASCII chars, start with an action verb, end with `.`, and omit `"Obsidian"`, `"plugin"`, and emojis; omit `fundingUrl` when unused; `authorUrl` must use `https://` and never point to `obsidian.md`.
- **Settings (`settings-tab/*`):** Implement declarative `getSettingDefinitions()` directly (no deprecated `display()` fallback, `SettingGroup`, or `SecretComponent` since `minAppVersion >= 1.13.2`). Use `type: "secret"` for the App Password. Never create manual `<h1>` to `<h6>` elements, never chain `.setHeading()` directly on a function call, and never include `"VaultDAV"`, `"general"`, `"options"`, or `"settings"` in setting headings.
- **Commands (`commands/*`):** Never include `vaultdav` in command `id`, never include `VaultDAV` in command `name`, and never register default `hotkeys`.
- **Sentence Case (`ui/sentence-case`):** Use strict Sentence case on all UI strings (`name`, `desc`, `heading`, `setName`, `setDesc`, `setButtonText`, `setPlaceholder`, `addOption`, `addCommand`, `addRibbonIcon`, `Notice`). Capitalize only the first word and approved proper nouns/acronyms (`HTTP`, `MB`, `Nextcloud`, `URL`, `VaultDAV`, `WebDAV`).
- **Mobile & iOS Compatibility (`isDesktopOnly: false`):** Prohibit regex lookbehinds (`(?<=`, `(?<!`) for Safari/WebView compatibility, control-character regex literals (`no-control-regex`), `while (true)` (`no-constant-condition`), bare timers (`prefer-window-timers`: always use `window.setTimeout` / `window.clearTimeout` / `window.setInterval` / `window.clearInterval`), `navigator.platform` / `navigator.userAgent` (`platform`), and Node.js imports.
- **Lifecycle (`detach-leaves`, `no-unsupported-api`):** Never call `detachLeavesOfType` inside `onunload()`. Wrap intervals in `this.registerInterval(window.setInterval(...))` and events in `this.registerEvent(...)`. Guard any Obsidian API newer than `minAppVersion` (`1.13.2`) behind `requireApiVersion("X.Y.Z")`.
