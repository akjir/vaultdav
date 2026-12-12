---
name: typescript-standards
description: TypeScript 5.x strict-mode and Obsidian plugin engineering standards (also covering .mjs tooling): DOM/WebDAV/path/prototype/ReDoS security, Obsidian linter compliance, zero hot-path allocations, binary safety, lifecycle disposal, flat loops, layout, and Vitest testing. Activate for any .ts or .mjs work.
---

# TypeScript Engineering Standards

Load on demand:
- [references/security-and-obsidian.md](references/security-and-obsidian.md): DOM XSS, Obsidian DOM builders, prototype pollution, ReDoS, path traversal, WebDAV XML/URL/secret hygiene, and `eslint-plugin-obsidianmd` compliance matrix.
- [references/performance-and-testing.md](references/performance-and-testing.md): zero hot-path allocations, monomorphic shapes, binary `ArrayBuffer` transfers, DOM batching, `Component`/`ItemView` disposal, flat loops, error boundaries, and the Vitest `M-*` test catalog.

## 1. Core and Hygiene
- `P-TDD-FIRST`: Red-Green-Refactor (failing Vitest test -> minimal production code -> refactor, gates green).
- `P-LANG-RULES`: Concise, factual English (ASD-STE100 80%), zero emojis, filler, or greetings; 4-space indent, LF line endings, single EOF newline, zero trailing whitespace; `/** ... */` JSDoc for public contracts and `//` for non-obvious quirks only.
- `P-VERTICAL-CLARITY`, `P-FILE-SIZE`, `P-CLASS-COHESION`: Flat flow (`<= 3` indent levels), focused helpers, cohesive modules; split `.ts` files strictly by domain responsibility (never arbitrarily for line count; no line caps on `tests/*.test.ts`); no `export * from` barrels; range-read large files.
- `P-NO-ABBREV-VARS`: Avoid cryptic variable abbreviations (`i`, `j`, `x`, `y`, `id`, `url`, `xml` ok).
- `P-NO-DEAD-CODE`, `P-NO-IGNORE`, `P-ACYCLIC-DAG`: Delete orphaned code, unused parameters, and commented blocks in the same edit; zero `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, or `eslint-disable` in `src/`; `0` circular runtime ES/TS import SCCs (use `import type` for type-only cross-references).

## 2. Module Layout and Strict Typing (`P-DIRECTIVES-ORDER`, `P-STRICT-TYPES`)
Strict TypeScript 5.x (`strict: true`, `noImplicitAny: true`, `strictNullChecks: true`, `isolatedModules: true`, target `ES2022`). Five-part module order:
1. Sorted `import` statements: `"obsidian"` first, then ASCII-sorted relative `./` and `../` modules (`import type` for type-only imports; zero Node.js builtins or third-party packages in `src/`; zero `export * from`).
2. Sorted `type` aliases and `interface` declarations (`export` first; sort fields alphabetically).
3. Sorted module-top-level `UPPER_SNAKE_CASE` constants and hoisted static `ReadonlySet`, `ReadonlyMap`, and `RegExp` instances (`export` first).
4. Sorted classes (`export` first): explicitly initialized properties (sorted), constructor, and methods sorted alphabetically.
5. Sorted module functions (`export` first, sorted alphabetically).

Typing idioms:
- Prohibit `any` (`: any`, `as any`, `<any>`); narrow `unknown` via explicit type guards (`typeof`, `Array.isArray`, `instanceof`, `Object.hasOwn`).
- Use `const` by default and `let` only when reassigned (zero `var`); initialize every variable explicitly (never leave implicit `undefined`); use `===` and `!==`.
- Prefer `readonly`, `Readonly<T>`, `ReadonlyArray<T>`, `ReadonlySet<T>`, `ReadonlyMap<K, V>`, and `Object.freeze(...)` for static tables and default settings; treat caller objects and arrays as read-only unless mutation is part of the contract.
- Model finite states as discriminated unions or string literal unions with exhaustive `never` checks; use `Map` and `Set` for dynamic string keys.
- Validate numeric inputs (`timestamp`, `mtime`, `size`, `concurrency`, offsets, limits) with `Number.isFinite()` (and `Number.isSafeInteger()` for integer indices/counts) before arithmetic, slicing, or `new Date(...)`; always pass radix `10` to `Number.parseInt(value, 10)`.

## 3. Security and Obsidian Platform Compliance
Load [references/security-and-obsidian.md](references/security-and-obsidian.md) for full checklists and linter rules.
- `P-NO-INNER-HTML`, `P-NO-DYNAMIC-CODE`: Zero HTML sinks (`innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `srcdoc`, `createContextualFragment`), zero inline `on*` handlers, zero static inline style mutations (`.style.*`, `setAttribute("style")`, `setAttr("style")`, `setCssStyles`); build UI via Obsidian DOM helpers (`empty()`, `createEl()`, `createDiv()`, `setText()`) with `classList` (or `addClass()`/`toggleClass()`) and CSS classes in `styles.css`. Zero `eval()`, `new Function()`, or string timers.
- `P-PROTO-SAFE`, `P-PATH-SAFETY`, `P-BOUND-ALLOC`, `P-NO-REDOS`: Use `Map`/`Set`/`Object.create(null)` for untrusted keys; reject `__proto__`/`constructor`/`prototype` and guard plain-object reads with `Object.hasOwn`. Enforce `/` or end-of-string boundaries when stripping URL or path prefixes; reject `.`, `..`, `\0`, `%2e%2e`, `%2f`, and root-deletion targets; exclude dynamic `Vault#configDir`. Check `MAX_*` size/record bounds before regexes, JSON/XML parsing, or allocations; avoid backtracking regexes and control-char regex literals (use linear `util.hasControlChars()`).
- `P-TRANSPORT-SECURITY`, `P-SECRET-HYGIENE`, `P-OBSIDIAN-API`: Execute all HTTP/WebDAV calls exclusively via Obsidian `requestUrl` (zero `fetch`/`XMLHttpRequest`), all vault file I/O via `app.vault` and `app.vault.adapter`, and all credentials via `app.secretStorage` (never plaintext in `data.json`, logs, notices, sync history, or Markdown exports). Enforce `http://`/`https://` only, reject embedded URL credentials/query/hash, preserve `isDesktopOnly: false` (Desktop/Android/iOS: zero regex lookbehinds, zero `navigator.platform`/`userAgent`, `window.*` timers), use declarative `getSettingDefinitions()` (`minAppVersion: 1.13.2`), strict Sentence case UI literals, zero `console.log`/`console.info`, and zero `eslint-plugin-obsidianmd` warnings.

## 4. Performance, Binary Safety, Disposal, Loops and Errors
Load [references/performance-and-testing.md](references/performance-and-testing.md) for detailed rules and the Pragmatic Boundary.
- `P-ZERO-ALLOC`, `P-BINARY-SAFE`, `P-MONOMORPHIC-SHAPES`, `P-NO-QUADRATIC`, `P-BATCH-DOM`, `P-DISPOSE-RESOURCES`: Hoist static `Set`/`Map`/`RegExp` at module top-level; use `Map`/`Set` for `O(1)` lookups inside sync loops; keep hot objects monomorphic (never `delete` hot keys). Transfer all file payloads as `ArrayBuffer` (`application/octet-stream`), route large files through threshold-based Nextcloud chunking and range downloads, and cap parallel WebDAV requests (`3` to `5`) to avoid `423 Locked` and mobile OOM. Batch DOM reads before writes, paginate large log/conflict lists, register timers and events with `registerInterval`/`registerEvent`/`registerDomEvent`/`addChild`, guard post-`await` writes against unload or stale render epochs, and never call `detachLeavesOfType` in `onunload()`.
- `P-NO-NESTED-LOOPS`, `P-FLAT-CONTROL-FLOW`, `P-ERR-PRESERVE`: Avoid nested loops (extract helpers + `Map`/`Set`); keep indentation `<= 3` via early returns; forbid `while (true)` (`no-constant-condition`); keep builders and dispatchers concise; never leave empty `catch {}` blocks or unhandled `Promise` rejections; preserve or wrap error causes cleanly with redacted user diagnostics.

## 5. Testing and Verification Gates
Load [references/performance-and-testing.md](references/performance-and-testing.md) for the full `M-*` Vitest catalog.
- `P-TEST-MIRROR`, `M-EXHAUSTIVE-STATE-TESTS`, `M-FALLBACK-TESTS`, `M-EXTREME-BOUND-TESTS`, `M-PATH-TRAVERSAL-TESTS`, `M-XML-WEBDAV-TESTS`, `M-XSS-PROTO-INJECT-TESTS`, `M-LIFECYCLE-ASYNC-TESTS`, `M-OBSIDIAN-LINTER-TESTS`: Deterministic, parallel-safe mirrored Vitest suites (`happy-dom`, `tests/obsidian_mock.ts`) with semantic assertions and context strings.
- **Gates:** `scripts/verify.sh --fast` (inner loop), `scripts/verify.sh` (full rules, typecheck, tests, build), and `scripts/verify.sh --eslint` (pre-release zero-warning `eslint-plugin-obsidianmd` scan).
