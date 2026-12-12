---
name: vaultdav-dev-workflow
description: Executes the test-driven development (TDD), build, verification loop, and CHANGELOG.md updates for VaultDAV. Use when implementing features, fixing bugs, writing tests, refactoring code in src/, or updating CHANGELOG.md.
---

# VaultDAV Development Workflow

Execute this closed-loop workflow for all code changes in `src/`, `styles.css`, `scripts/`, and `tests/`. Always activate and enforce **`typescript-standards`** (`.agents/skills/typescript-standards/SKILL.md`) for `.ts`/`.mjs` work and **`css-standards`** (`.agents/skills/css-standards/SKILL.md`) for `styles.css` and UI class work.

## 1. Pre-Flight Check
1. Verify all target files against `AGENTS.md`, `typescript-standards`, and `css-standards`.
2. If the task changes architecture or adds complex logic, check `.agents/proposals/BOARD.md` for an approved proposal (run `/verify-proposal <filepath>` on `Draft` proposals before requesting approval).
3. Whenever introducing or expanding an engineering standard in `.agents/skills/`, pair every automatable rule with a mechanical check and negative fixture test in `scripts/check-rules.mjs` (`scripts/rules/`) or `tests/obsidian_linter.test.ts`, and sweep existing target files in the same change.

## 2. Test-Driven Development (TDD) Loop
Execute changes autonomously in this strict sequence until all checks pass with zero regressions:
1. **Write or Update Tests First:** Add unit tests in `tests/` covering happy paths, error status codes (`401`, `403`, `404`, `409`, `423`, `507`), XML edge cases, sync conflict states, custom `Vault#configDir` paths, path boundary/traversal safety (`.`, `..`, prefix collisions), and `NaN`/non-finite numeric inputs. Update `tests/obsidian_linter.test.ts` if new UI or Obsidian API patterns are introduced.
2. **Implement Minimal Modular Code:** Edit files in `src/`. Ensure:
   - Zero external dependencies (import only from `"obsidian"` or relative `./` and `../` modules; never add npm packages).
   - 4-space indentation, alphabetical function/method sorting, explicit variable initialization, and zero `any` types.
   - **Zero Hot-Path Allocations:** Define static `Set`, `Map`, and `RegExp` instances at module top-level (`UPPER_SNAKE_CASE`), never inside functions called per-file or per-request.
   - **Strict Path Boundary & Traversal Safety:** Always verify `/` or end-of-string boundaries when stripping URL/path prefixes. Reject any path containing `.` or `..` segments.
   - **Defensive Numeric Guards:** Validate numeric inputs (`timestamp`, `mtime`, `size`, `concurrency`) with `Number.isFinite()` before arithmetic or `Date` construction.
   - **Obsidian Linter Compliance (`eslint-plugin-obsidianmd`):** Enforce all rules in `AGENTS.md`: `validate-manifest`, `hardcoded-config-path` (derive config paths from `Vault#configDir`, never hardcode `.obsidian`), `no-unsupported-api` (guard APIs newer than `minAppVersion` behind `requireApiVersion("X.Y.Z")`), `no-inner-html`, `no-console` (allow only `warn`, `error`, `debug`), `no-control-regex` (use `util.hasControlChars()`), `no-constant-condition` (no `while (true)`), `regex-lookbehind`, `platform`, `ui/sentence-case` (all labels, descriptions, buttons, placeholders, dropdown options, headings, commands, tooltips, and notices), command naming (`no-plugin-id-in-command-id`, `no-plugin-name-in-command-name`, `no-default-hotkeys`), settings headings, and lifecycle registration (`registerInterval`, `registerEvent`, no `detachLeavesOfType` in `onunload`).
3. **Run Closed-Loop Verification:**
   - Inner TDD loop: run `scripts/verify.sh --fast` (rule checks + TypeScript strict typecheck) and targeted `npx vitest run <suite>`.
   - Full gate: run `scripts/verify.sh` (`node scripts/check-rules.mjs`, `npm run typecheck`, `npm test`, and `npm run build` with ESBuild `zero-external-dependencies` guard).
   - For changes introducing new Obsidian APIs, settings, UI strings, or manifest metadata, also run `scripts/verify.sh --eslint` when network access is available.
4. **Self-Correction:** If any check fails, analyze the output, fix the root cause in `src/`, `styles.css`, `scripts/`, or `tests/`, and re-run `scripts/verify.sh` until all gates pass.

## 3. Changelog Maintenance (`CHANGELOG.md`)
Update `CHANGELOG.md` under `## [Unreleased]` (create it above the latest release heading if absent) for notable user-facing, security, or release changes:
- Use Keep a Changelog categories: `### Added`, `### Changed`, `### Fixed`, `### Removed`.
- Write one concise, high-level sentence per entry in the imperative mood (ASD-STE100), starting with a verb.
- Focus on observable outcomes and general impact rather than how the code works.
- Omit internal code details: no class, function, method, or variable names, no source/config file paths, and no algorithmic, regex, or linter-rule minutiae.
- Group related internal hardening, refactoring, or compliance fixes into a single summary bullet instead of listing each code change separately.

## 4. Post-Execution Sync
- Run `update-documentation` if settings, commands, file names, or architecture changed.
- Stop and report verification results. Do not run `git commit` unless explicitly instructed.
