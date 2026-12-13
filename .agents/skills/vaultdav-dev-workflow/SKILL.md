---
name: vaultdav-dev-workflow
description: Runs VaultDAV TDD, build, verification loop, and CHANGELOG.md updates for code, style, script, or test edits.
---

# VaultDAV Development Workflow

Execute this closed-loop workflow for all code changes in `src/`, `styles.css`, `scripts/`, and `tests/`. Always activate and enforce **`typescript-standards`** (`.agents/skills/typescript-standards/SKILL.md`) for `.ts`/`.mjs` work and **`css-standards`** (`.agents/skills/css-standards/SKILL.md`) for `styles.css` and UI class work.

## 1. Pre-Flight Check
1. Verify all target files against `AGENTS.md`, `typescript-standards`, and `css-standards`.
2. If the task changes architecture or adds complex logic, check `.agents/proposals/BOARD.md` for an approved proposal (run `/verify-proposal <filepath>` on `Draft` proposals before requesting approval).
3. Whenever introducing or expanding an engineering standard in `.agents/skills/`, pair every automatable rule with a mechanical check and negative fixture test in `scripts/check-rules.mjs` (`scripts/rules/`) or `tests/obsidian_linter.test.ts`, and sweep existing target files in the same change.

## 2. Test-Driven Development (TDD) Loop
Execute changes autonomously in this strict sequence until all checks pass with zero regressions:
1. **Write or Update Tests First:** Add mirrored TDD tests in `tests/` covering happy paths, error cases, security boundaries, and `tests/obsidian_linter.test.ts` when UI or Obsidian APIs change.
2. **Implement Minimal Modular Code:** Edit files in `src/` per `AGENTS.md`, `typescript-standards`, and `css-standards`.
3. **Run Closed-Loop Verification:** Use `scripts/verify.sh --fast` + targeted Vitest in inner loops, `scripts/verify.sh` for the full gate, and `scripts/verify.sh --eslint` when online for new Obsidian APIs, settings, UI strings, or manifest changes.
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
