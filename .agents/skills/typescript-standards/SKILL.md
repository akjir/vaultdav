---
name: typescript-standards
description: TypeScript 5.x strict-mode, `.mjs` tooling, and Obsidian plugin standards. Activate for any `.ts` or `.mjs` work.
---

# TypeScript Engineering Standards

Load on demand:
- [references/security-and-obsidian.md](references/security-and-obsidian.md): DOM XSS, Obsidian DOM builders, inline-style guards, prototype pollution, ReDoS, path/Unicode/exclusion safety, WebDAV XML/URL/retry/secret hygiene, and the `eslint-plugin-obsidianmd` compliance matrix.
- [references/performance-and-testing.md](references/performance-and-testing.md): zero hot-path allocations, monomorphic shapes, binary `ArrayBuffer` transfers, DOM batching, `Component`/`ItemView` disposal, cooperative `AbortSignal` cancellation, serialized async queues, flat flow, error boundaries, and the Vitest `M-*` test catalog.

## 1. Core, Hygiene and Tooling Scope
- `P-TDD-FIRST`: Red-Green-Refactor (failing Vitest test -> minimal modular code -> refactor, all gates green).
- `P-LANG-RULES`: Concise, factual English (ASD-STE100 80%), zero emojis, filler, or greetings; 4-space indent, LF line endings, single EOF newline, zero trailing whitespace. Prefer self-documenting strict TypeScript signatures; use `/** ... */` only for non-obvious public contracts or script headers, and `//` for non-obvious quirks.
- `P-VERTICAL-CLARITY`, `P-FILE-SIZE`, `P-CLASS-COHESION`: Keep control-flow nesting inside a function `<= 3` levels via early returns and focused helpers (excluding declarative config literals and multi-line call continuations). Split `.ts` files strictly by domain responsibility (never arbitrarily for line count; no line caps on `tests/*.test.ts`); no `export * from` barrels; range-read large files.
- `P-NO-ABBREV-VARS`: Avoid cryptic variable abbreviations (`i`, `j`, `x`, `y`, `id`, `url`, `xml` ok; write `summary`, `path`, `event` rather than `s`, `p`, `e`).
- `P-NO-DEAD-CODE`, `P-NO-IGNORE`, `P-ACYCLIC-DAG`: Delete orphaned code, unused locals/parameters, and commented blocks in the same edit; zero `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, `eslint-disable`, or `debugger` in `src/` and `.mjs` tooling; `0` circular runtime ES/TS import SCCs (enforce `import type` for type-only imports via `verbatimModuleSyntax`).
- `P-MJS-TOOLING`: Apply strict hygiene to `.mjs` scripts (`scripts/*.mjs`, `esbuild.config.mjs`): Node built-ins only in `scripts/`, hoisted top-level `UPPER_SNAKE_CASE` constants and `RegExp` literals, zero `var`/`eval`/`new Function`/`while (true)`/lookbehinds/suppressions, and explicit rejection handling on top-level async entry points (non-zero exit code on failure).

## 2. Module Layout and Strict Typing (`P-DIRECTIVES-ORDER`, `P-STRICT-TYPES`)
Enforce strict `tsconfig.json` flags (ES2022 target). Module layout:
1. Sorted `import` statements: `"obsidian"` first, then ASCII-sorted relative `./` and `../` modules; sort named specifiers alphabetically (case-insensitive with ASCII tie-breaker); use `import type` for type-only imports; zero Node.js builtins or third-party packages in `src/`; zero `export * from`.
2. Sorted `type` aliases and `interface` declarations (`export` first; sort declarations and fields alphabetically).
3. Sorted module-top-level `UPPER_SNAKE_CASE` constants and hoisted static `ReadonlySet`, `ReadonlyMap`, `Readonly<Record<...>>`, and `RegExp` instances (`export` first; allow dependency order only when a constant derives from an earlier one).
4. Module functions and classes: sort functions alphabetically (unified alphabetical list or `export` first, consistent within the file); sort class members as explicitly initialized properties (alphabetical), constructor, then methods (alphabetical). Place exported facade objects (`export const log`, `export const util`) after the functions they aggregate.

Typing idioms:
- Prohibit explicit `any` (`: any`, `as any`, `<any>`, `any[]`) and avoid unnecessary `as` casts or non-null `!` assertions in `src/`; narrow `unknown` via explicit type predicates (`value is Record<string, unknown>`, `value is UnionType`) and runtime guards (`typeof`, `Array.isArray`, `instanceof`, `Object.hasOwn`).
- Use `const` by default and `let` only when reassigned (zero `var`); initialize every variable explicitly (never leave implicit `undefined`); use `===` and `!==`.
- Prefer `readonly`, `Readonly<T>`, `ReadonlyArray<T>`, `ReadonlySet<T>`, `ReadonlyMap<K, V>`, and `Object.freeze(...)` for static tables and default settings; treat caller objects and arrays as read-only unless mutation is part of the contract.
- Model finite states as discriminated or string literal unions and enforce compile-time exhaustiveness via `switch` with a `never` check or `Readonly<Record<UnionType, Value>>` / `satisfies` lookup tables so new variants fail `tsc --noEmit` immediately; use `Map` and `Set` for dynamic string keys.
- Validate numeric inputs (`timestamp`, `mtime`, `size`, `concurrency`, offsets, limits) with `Number.isFinite()` (and `Number.isSafeInteger()` for integer indices/counts) before arithmetic, slicing, or `new Date(...)`; always pass radix `10` to `Number.parseInt(value, 10)`.

## 3. Security, Performance, Lifecycle & Testing
Load [references/security-and-obsidian.md](references/security-and-obsidian.md) and [references/performance-and-testing.md](references/performance-and-testing.md) for detailed checklists and the Vitest `M-*` catalog:
- **Security & Obsidian API (`P-NO-INNER-HTML`, `P-PROTO-SAFE`, `P-PATH-SAFETY`, `P-TRANSPORT-SECURITY`, `P-SECRET-HYGIENE`, `P-OBSIDIAN-API`):** Use Obsidian DOM builders only (zero HTML sinks, native DOM creation, or static inline styles); guard dynamic keys with `Map`/`Set` and `Object.hasOwn`; enforce NFC/prefix/traversal/`Vault#configDir` and `MAX_*` bounds; use `requestUrl` and `app.secretStorage` only; keep `isDesktopOnly: false` and zero `eslint-plugin-obsidianmd` warnings.
- **Performance, Cancellation & Disposal (`P-ZERO-ALLOC`, `P-BINARY-SAFE`, `P-ABORT-SAFE`, `P-ASYNC-QUEUE`, `P-DISPOSE-RESOURCES`, `P-ERR-PRESERVE`):** Hoist static collections/regexes, keep hot objects monomorphic (zero `delete`), cap parallel WebDAV transfers (3–5), check `AbortSignal` across every `await`, serialize persistence writes via non-poisoning queues, dispose listeners/timers cleanly, and preserve redacted error causes.
- **Verification Gates:** Run `scripts/verify.sh --fast` in inner loops, `scripts/verify.sh` for full rules + typecheck + Vitest + zero-dependency ESBuild bundle, and `scripts/verify.sh --eslint` for zero-warning `eslint-plugin-obsidianmd` verification.
