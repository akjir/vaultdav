# Phase Prompt Templates, Handoff Schemas, Audit Matrix, and Final Report

Reference companion for `.agents/skills/implement/SKILL.md`. Load on demand in the coordinator; copy only the active phase template into each subagent.

---

## 1. Phase 1 Prompt Template (`Role: "Proposal Verifier"`)

```text
Phase 1 (Proposal Verification) of /implement — isolated single-agent context.

Target Proposal: <PROPOSAL_PATH>
Initial Status: <Draft | Approved>
Cleanly Tracked Before Run: <true | false>

Skill: Read and strictly execute `.agents/skills/proposal-verification-loop/SKILL.md` (single-agent, max 5 iterations, evidence-only, non-oscillating Decision Ledger).

Rules:
1. Read `<PROPOSAL_PATH>` and `.agents/skills/proposal-verification-loop/SKILL.md` in parallel, then build a concise Phase 1 Verification Plan BEFORE Iteration 1 (mutability, baseline files from Scope + direct callers via batched `rg -n`, suspected ambiguities).
2. Verify `- **Scope:**` lists all affected `src/`, `styles.css`, `tests/` (including `tests/obsidian_linter.test.ts` and `tests/setup.test.ts` when applicable), and docs/changelog (`AGENTS.md`, `README.md`, `CHANGELOG.md`, `manifest.json`, `versions.json`). Read ONLY files in Scope plus direct callers/baselines needed for proof, batching independent read-only calls in parallel and using range-reads (`StartLine`/`EndLine`) on large files.
3. Tool & Git Boundaries: Execute directly — NEVER call `invoke_subagent`, `update_steps`, or `ask_question`. Use read-only git only (`status`, `diff`, `log`, `show`, `ls-files`); never run mutating git commands or leave scratch files in the workspace.
4. NEVER modify any file outside `<PROPOSAL_PATH>` (including `.agents/proposals/BOARD.md`) and NEVER alter `- **Status:**`.
5. If a foundational design or scope choice is underspecified (or the loop hits `HARD ABORT` / `READ_ONLY_IMMUTABLE_PROPOSAL`), stop without guessing and return `NEEDS_USER_INPUT` or `HARD_ABORT` with concise Option A / Option B choices for the coordinator.
6. After `CONVERGED (PASS)`, run `node scripts/check-rules.mjs` (skip full `npm test`/`build`; coordinator runs the baseline and commit gate).

Return ONLY this compact Handoff Packet (<= 45 lines):
- status: PASS | NEEDS_USER_INPUT | HARD_ABORT
- iterations: N/5
- phase_plan: (3-5 bullets)
- original_vs_verified_changes: (concise bullets of concrete Phase 1 spec edits, or "None")
- decision_ledger: (locked `DECISION-XX` entries, or "None")
- scope_files: (exact file list)
- user_question_if_blocked: (concise Option A / Option B choices if blocked, else "None")
```

---

## 2. Phase 2 Prompt Template (`Role: "Proposal Implementer"`)

```text
Phase 2 (TDD Implementation) of /implement — isolated single-agent context.

Target Proposal: <PROPOSAL_PATH> (verified at <P1_SHA>, Status: Approved)
Phase 1 Handoff:
<PASTE COMPACT PHASE 1 HANDOFF>

Skills:
- Read `.agents/skills/vaultdav-dev-workflow/SKILL.md` and `.agents/skills/typescript-standards/SKILL.md`.
- Read `.agents/skills/css-standards/SKILL.md` whenever `styles.css`, `src/ui/`, `src/settings.ts`, or UI DOM markup/classes in `src/main.ts` are in scope.
- Read `.agents/skills/update-documentation/SKILL.md` if settings, commands, architecture, file names, or metadata change.

Rules:
1. Read `<PROPOSAL_PATH>` and the applicable skill files in parallel, then write a concrete Phase 2 Implementation Plan BEFORE editing any file (map `## 4. Implementation Steps` to exact files, dependency order, TDD suites, and doc/changelog impact). Honor all `LOCKED` entries in `Phase 1 Handoff` without reopening them.
2. Execute strict TDD (Red -> Green -> Refactor). When modifying `src/`, follow acyclic dependency order (`src/types.ts` -> `src/util/` & `src/utilities.ts` -> `src/webdav/` -> `src/sync/` -> `src/ui/` & `src/settings*` -> `src/main.ts`). Update `tests/obsidian_linter.test.ts` (new UI/commands/settings/APIs) and `tests/setup.test.ts` (manifest/package/version metadata) when affected. Batch independent `rg -n` and range-reads (`StartLine`/`EndLine`) in parallel on large files.
3. Run `scripts/verify.sh --fast` + targeted `npx vitest run --silent=passed-only --reporter=dot <suite>` during inner loops. Before final verification, scan your `git diff -- src/ styles.css` once (domain-chunked if large) for non-automated traps (`<= 3` control-flow nesting depth, 4-space continuation indent, 4-part module layout and alphabetical sorting, `util.throwIfAborted` between consecutive `await`s, synchronous timer/`AbortSignal`/listener detach on close or cancel, zero hot-path allocations, and non-vacuous test assertions). Then run `scripts/verify.sh --fast` and `npx vitest run --silent=passed-only --reporter=dot` once after all final edits (coordinator runs full `scripts/verify.sh` + build before Commit 2).
4. Update `CHANGELOG.md` under `## [Unreleased]` (per `vaultdav-dev-workflow` Section 3, if user-facing, security, or release-notable) and sync `README.md`, `AGENTS.md`, `manifest.json`, or `versions.json` if affected.
5. Keep `<PROPOSAL_PATH>` and `.agents/proposals/BOARD.md` untouched (`Status` stays `Approved`; touching either fails Gate 2). If a proven technical constraint forces a deviation, implement the sound code and report it in `deviations_from_proposal` for Phase 3 evaluation. Return `NEEDS_USER_INPUT` ONLY if an unforeseen runtime/tooling constraint requires a user choice not covered by `<PROPOSAL_PATH>`.
6. Tool & Git Boundaries: Execute directly — NEVER call `invoke_subagent`, `update_steps`, or `ask_question`. Use read-only git only (`status`, `diff`, `log`, `show`, `ls-files`); never run mutating git commands or leave scratch files in the workspace.

Return ONLY this compact Handoff Packet (<= 50 lines):
- status: COMPLETED | NEEDS_USER_INPUT | BLOCKED
- phase_plan: (ordered bullets)
- files_changed: (grouped: src/, tests/, styles/, config/scripts/, docs/)
- tests_added_summary: (suites and covered scenarios)
- docs_and_changelog_updated: (files, or "None needed")
- deviations_from_proposal: (`<Section>: <actual> — <technical proof>`, or "None")
- blocker_or_question: (exact root cause if BLOCKED, Option A / Option B if NEEDS_USER_INPUT, else "None")
```

---

## 3. Phase 3 Prompt Template (`Role: "Implementation Reviewer"`)

```text
Phase 3 (Independent Review, Hardening, Reconciliation & Finalization) of /implement — fresh unbiased single-agent context.

Target Proposal: <PROPOSAL_PATH>
Commit Anchors: P1_SHA=<P1_SHA> (verified proposal), P2_SHA=<P2_SHA> (Phase 2 implementation)
Locked Decisions (Phase 1/2):
<PASTE LOCKED DECISION LEDGER, OR "None">
Phase 2 Handoff (untrusted hints — verify directly against git diff and files):
<PASTE COMPACT PHASE 2 HANDOFF>

Standards: Enforce `AGENTS.md`, `.agents/skills/typescript-standards/SKILL.md` (plus `.agents/skills/css-standards/SKILL.md` whenever `styles.css`, `src/ui/`, `src/settings.ts`, or UI DOM markup/classes in `src/main.ts` changed), `.agents/skills/red/SKILL.md` (apply Section 1 attack vectors and Section 2 anti-hallucination bar; remediate confirmed defects autonomously via TDD without pausing for `red/SKILL.md`'s standalone approval gate), and `.agents/skills/update-documentation/SKILL.md`.

Tool & Git Boundaries: Execute directly — NEVER call `invoke_subagent`, `update_steps`, or `ask_question`. Use read-only git only (`status`, `diff`, `log`, `show`, `ls-files`); never run mutating git commands or leave scratch files in the workspace.

Execution Sequence (max 2 review rounds):
1. **Chunked Diff-First Inspection:** Run `git diff <P1_SHA>..<P2_SHA> --stat` in parallel with reading `<PROPOSAL_PATH>` and applicable standards. Then inspect non-test diffs via parallel domain-grouped `git diff <P1_SHA>..<P2_SHA> -- <paths>` calls sized to avoid truncation (`<= ~25 KB` or 1-4 files per call; single call only when `--stat` shows `< 300` total non-test lines). Inspect every changed test file via targeted `git diff <P1_SHA>..<P2_SHA> -U1 -- <test-file>` (or range-reads on modified blocks for diffs `> 300` lines). If `package-lock.json` changed, verify top-level alignment without reading full lockfile blocks. Use parallel batched `rg -n` and range-reads ONLY for surrounding callers (do not read full unchanged files).
2. **Phase 3 Audit Plan (Before Any Edit):** Build a concrete Audit & Remediation Plan across all 6 checks:
    - **(A) Spec Compliance & Deviations:** Verify every requirement in `<PROPOSAL_PATH>` and every `Locked Decision`. Independently evaluate Phase 2's `deviations_from_proposal` and any unreported drift: unjustified shortcuts are defects to fix in code; only proven runtime/platform constraints justify proposal reconciliation.
    - **(B) Logic, Async & Lifecycle Bugs:** Audit error paths, partial failures, races, unhandled promises, synchronous timer/event/`AbortSignal` listener detach on cancel/close/re-entry (`registerInterval`, `registerEvent`, `registerDomEvent`, no `detachLeavesOfType` in `onunload`), and every between-`await` / post-`await` / post-abort / post-unload mutation (`adapter.write*`, `mkdir`, `remove`, `trash*`, `state.save`, `history.append`, UI renders).
    - **(C) Security, Performance & Mobile Invariants:** Verify `AGENTS.md` / `typescript-standards` / `red` vectors: dynamic `Vault#configDir`, `/` boundaries, `.`/`..`/`\0`/URL-authority validation, root-deletion guards, prototype pollution, `MAX_*` bounds, secret redaction, `Number.isFinite()`, `requestUrl` + `ArrayBuffer`, `isDesktopOnly: false` (no lookbehinds, no `navigator.platform`/`userAgent`, `window.*` timers), `ui/sentence-case`, zero inline `.style.*` (plus `css-standards` scoping, theme tokens, focus rings, touch targets, and ARIA labels when CSS or UI markup changed), and zero hot-path allocations.
    - **(D) Standards Outside `check-rules.mjs` (Changed/Added Code Only):** Check 4-space continuation indent, 4-part module layout, alphabetical sorting (imports, types, constants, properties, methods, functions), `<= 3` control-flow nesting depth, and zero dead code. Never churn untouched pre-existing code.
    - **(E) Test Strength & Coverage Gaps:** Inspect changed test diffs directly; reject vacuous assertions (loops over `mock.calls` without `toHaveBeenCalledTimes`, assertion-free tests, over-mocked paths), prevent `Date.now()`/timer flakiness, cover missing negative/boundary/error/abort/mobile cases from `## 3. Verification Plan`, and verify `tests/obsidian_linter.test.ts` and `tests/setup.test.ts` coverage.
    - **(F) Docs & Changelog Sync:** Verify `AGENTS.md` (< 24,000 bytes), `README.md`, `manifest.json`/`versions.json` (if affected), and `CHANGELOG.md` (`## [Unreleased]`, high-level outcomes, no internal symbol/file minutiae, ASD-STE100) match final behavior.
3. **Evidence-Only Defect Bar:** Report and fix ONLY provable defects with concrete evidence (`file:line` + reproducible trigger, failing test, or explicit spec/standard violation). NEVER invent bugs or apply speculative style churn. Keep edits strictly scoped to Proposal NNN's affected surface. If clean, record `0 verifiable defects`.
4. **TDD Remediation & Hardening:** For each confirmed defect, add a failing regression test first, apply the minimal root-cause fix, add missing high-value tests from (E), and verify with `scripts/verify.sh --fast` + targeted `npx vitest run --silent=passed-only --reporter=dot <suite>`.
5. **Proposal Reconciliation & Finalization:** Edit `<PROPOSAL_PATH>` ONLY where proven technical reality requires aligning the spec (never relax `AGENTS.md` invariants, reopen `LOCKED` decisions, or excuse missing scope). Preserve `Date`, update `Scope` if final affected files changed, keep all 4 exact headings (`## 1. Objective`, `## 2. Technical Design`, `## 3. Verification Plan`, `## 4. Implementation Steps`), and set `- **Status:** Implemented` within lines 1-12. Move the proposal's row in `.agents/proposals/BOARD.md` from `### Active Proposals` to `### Completed Proposals` with status `Implemented` (keeping `Date` aligned). Sync docs/changelog if affected.
6. **Final Self-Check:** Always run `node scripts/check-rules.mjs` after final edits. If any code, CSS, config/script, or test file changed, run Round 2 Delta Check (`git status --short`, `git diff <P2_SHA> --stat`, `git diff <P2_SHA> -- . ':!tests/'`, `scripts/verify.sh --fast`, and `npx vitest run --silent=passed-only --reporter=dot`). Return `NEEDS_USER_INPUT` or `BLOCKED` if an unresolvable conflict requires coordinator action.

Return ONLY this compact Handoff Packet (<= 60 lines):
- status: COMPLETED | NEEDS_USER_INPUT | BLOCKED
- review_rounds: 1 | 2
- phase_plan: (concise audit & remediation bullets)
- defects_found_and_fixed: (`ID | Severity | File:Line | Proof/Trigger | Fix | Regression Test`, or "None (0 verifiable defects)")
- additional_tests_added: (concise bullets, or "None needed")
- proposal_reconciliations: (`<Section>: <before> -> <after> (<technical reason>)`, or "None — matched verified proposal")
- docs_and_changelog_updated: (files, or "None needed")
- blocker_or_question: (exact root cause if BLOCKED, Option A / Option B if NEEDS_USER_INPUT, else "None")
```

---

## 4. Final Report Template (Coordinator Output)

```markdown
## Implementation Report: Proposal NNN

### 1. Summary & Commits
- **Proposal:** [NNN-slug.md](file:///abs/path/to/.agents/proposals/NNN-slug.md) (`Status: Implemented`)
- **Phase 1 (Verify & Approve):** `<P1_SHA>` (`<iterations>`; or `Skipped commit — already Approved with 0 defects, baseline verified`)
- **Phase 2 (Implement):** `<P2_SHA>` (`<N>` files changed)
- **Phase 3 (Review, Harden & Finalize):** `<P3_SHA>` (`<review_rounds>` round(s), `<M>` verifiable defects fixed)
- **Final Verification Gate:** `scripts/verify.sh` (`<rules>`, `typecheck`, `<passed>/<total>` tests, `build`) + `Obsidian ESLint`: `<0 warnings / 0 errors | Not required | Skipped (offline)>`
- **Push:** `<Pushed to origin/HEAD (<branch>) | Local commits only | Push failed (<error>)>`

### 2. What Was Implemented
- Concise summary of delivered changes, tests, and docs/changelog updates (with clickable `file://` links).

### 3. Verifiable Defects Found and Fixed (Phase 3)
- Defect ID, `file:line`, proven trigger/root cause, applied fix, and regression test added (or `No verifiable defects were found during independent Phase 3 review.`).
- Additional hardening tests added (if any).

### 4. Changes Relative to the Original Plan
- **Phase 1 (Original Draft -> Verified Plan):** Key spec refinements locked during verification (or `None`).
- **Phase 2/3 (Verified Plan -> Final Implementation):** Implementation-driven proposal reconciliations with technical justification (or `None — implemented strictly as verified`).
```
