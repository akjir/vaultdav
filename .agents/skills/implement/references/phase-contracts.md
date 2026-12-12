# Phase Prompt Templates, Handoff Schemas, Audit Matrix, and Final Report

Reference companion for `.agents/skills/implement/SKILL.md`. Load on demand in the coordinator; copy only the active phase template into each subagent.

---

## 1. Phase 1 Prompt Template (`Role: "Proposal Verifier"`)

```text
Phase 1 (Proposal Verification) of /implement — isolated context.

Target Proposal: <PROPOSAL_PATH>
Initial Status: <Draft | Approved>
Cleanly Tracked Before Run: <true | false>

Skill: Read and strictly execute `.agents/skills/proposal-verification-loop/SKILL.md` (single-agent, max 5 iterations, evidence-only, non-oscillating Decision Ledger).

Rules:
1. Build a concise Phase 1 Verification Plan BEFORE Iteration 1 (mutability, baseline files from Scope + direct callers via batched `rg -n`, suspected ambiguities).
2. Read ONLY files in proposal Scope plus direct callers/baselines needed for proof. Use range-reads (`StartLine`/`EndLine`) on large files.
3. NEVER modify any file outside `<PROPOSAL_PATH>`, NEVER alter `- **Status:**`, and NEVER run `git commit`, `git push`, `git reset`, or `git checkout --`.
4. If a foundational design option or scope choice is underspecified (or the loop hits `HARD ABORT` / `READ_ONLY_IMMUTABLE_PROPOSAL`), stop without guessing and return `NEEDS_USER_INPUT` or `HARD_ABORT` with concise Option A / Option B choices.
5. After `CONVERGED (PASS)`, run `node scripts/check-rules.mjs` (skip full `npm test`/`build`; coordinator runs the commit gate).

Return ONLY this compact Handoff Packet (<= 45 lines):
- status: PASS | NEEDS_USER_INPUT | HARD_ABORT
- iterations: N/5
- phase_plan: (3-5 bullets)
- original_vs_verified_changes: (concise bullets of concrete Phase 1 spec edits, or "None")
- decision_ledger: (locked `DECISION-XX` entries, or "None")
- scope_files: (exact file list)
- user_question_if_blocked: (options if blocked, else "None")
```

---

## 2. Phase 2 Prompt Template (`Role: "Proposal Implementer"`)

```text
Phase 2 (TDD Implementation) of /implement — isolated context.

Target Proposal: <PROPOSAL_PATH> (verified at <P1_SHA>, Status: Approved)
Phase 1 Handoff:
<PASTE COMPACT PHASE 1 HANDOFF>

Skills:
- Read `.agents/skills/vaultdav-dev-workflow/SKILL.md` and `.agents/skills/typescript-standards/SKILL.md`.
- Read `.agents/skills/css-standards/SKILL.md` ONLY if `styles.css` or `.vaultdav-*` classes are in scope.
- Read `.agents/skills/update-documentation/SKILL.md` if settings, commands, architecture, file names, or metadata change.

Rules:
1. Read `<PROPOSAL_PATH>` and write a concrete Phase 2 Implementation Plan BEFORE editing any file (map `## 4. Implementation Steps` to exact files, dependency order, TDD suites, and doc/changelog impact).
2. Execute strict TDD (Red -> Green -> Refactor) in acyclic dependency order (`src/types.ts` -> `src/utilities.ts` -> `src/webdav/` -> `src/sync/` -> `src/ui/` -> `src/main.ts`). Use `rg -n` and range-reads on large files.
3. Run `scripts/verify.sh --fast` + targeted `npx vitest run <suite>` during inner loops; run `npm test` once after all edits (coordinator runs full `scripts/verify.sh` + build before Commit 2).
4. Update `CHANGELOG.md` under `## [Unreleased]` (if user-facing, security, or release-notable) and sync `README.md` / `AGENTS.md` if affected.
5. Keep `<PROPOSAL_PATH>` completely untouched (`Status` stays `Approved`). If a proven technical constraint forces a deviation, implement the sound code and report it in `deviations_from_proposal` for Phase 3 independent evaluation. NEVER run `git commit`, `git push`, `git reset`, or `git checkout --`.

Return ONLY this compact Handoff Packet (<= 50 lines):
- status: COMPLETED | BLOCKED
- phase_plan: (ordered bullets)
- files_changed: (grouped: src/, tests/, styles/, docs/)
- tests_added_summary: (suites and covered scenarios)
- docs_and_changelog_updated: (files, or "None needed")
- deviations_from_proposal: (`<Section>: <actual> — <technical proof>`, or "None")
- blocker_if_blocked: (exact root cause if BLOCKED, else "None")
```

---

## 3. Phase 3 Prompt Template (`Role: "Implementation Reviewer"`)

```text
Phase 3 (Independent Review, Hardening, Reconciliation & Finalization) of /implement — fresh unbiased context.

Target Proposal: <PROPOSAL_PATH>
Commit Anchors: P1_SHA=<P1_SHA> (verified proposal), P2_SHA=<P2_SHA> (Phase 2 implementation)
Phase 2 Handoff:
<PASTE COMPACT PHASE 2 HANDOFF>

Standards: Enforce `AGENTS.md`, `.agents/skills/typescript-standards/SKILL.md` (plus `css-standards/SKILL.md` if CSS changed), `.agents/skills/red/SKILL.md` security vectors, and `.agents/skills/update-documentation/SKILL.md`.

Execution Sequence (max 2 review rounds):
1. **Diff-First Inspection:** Run `git diff <P1_SHA>..<P2_SHA> --stat` and `git diff <P1_SHA>..<P2_SHA> -- src/ styles.css README.md AGENTS.md CHANGELOG.md`. Read `<PROPOSAL_PATH>`. Use `rg -n` and range-reads ONLY for surrounding callers and changed test blocks (do not read full unchanged files).
2. **Phase 3 Audit Plan (Before Any Edit):** Build a concrete Audit & Remediation Plan across all 6 checks:
   - **(A) Spec Compliance & Deviations:** Verify every requirement in `<PROPOSAL_PATH>`. Independently evaluate Phase 2's `deviations_from_proposal` and any unreported drift: unjustified shortcuts are defects to fix in code; only proven runtime/platform constraints justify proposal reconciliation.
   - **(B) Logic, Async & Lifecycle Bugs:** Audit error paths, partial failures, races, and every post-`await` / post-abort / post-unload mutation (`adapter.write*`, `mkdir`, `remove`, `trash*`, `state.save`, `history.append`, UI renders).
   - **(C) VaultDAV Security, Performance & Mobile Invariants:** Check dynamic `Vault#configDir`, `/` prefix boundaries, `.`/`..`/`\0` traversal rejection, root-deletion guards, secret redaction, `Number.isFinite()`, `requestUrl`-only, `isDesktopOnly: false` (no regex lookbehinds, no `navigator.platform`/`userAgent`), and zero hot-path allocations inside loops.
   - **(D) Standards Outside `check-rules.mjs`:** Check 4-space continuation indent, 5-part module layout, alphabetical sorting (imports, types, constants, properties, methods, functions), `<= 3` indent depth, and zero dead code.
   - **(E) Test Strength & Coverage Gaps:** Reject vacuous assertions (e.g., loops over `mock.calls` without `toHaveBeenCalledTimes`), cover missing negative/boundary/error/abort/mobile cases from `## 3. Verification Plan`, and verify `tests/obsidian_linter.test.ts` coverage for new UI/commands/settings.
   - **(F) Docs & Changelog Sync:** Verify `AGENTS.md` (< 24,000 bytes), `README.md`, and `CHANGELOG.md` match final behavior.
3. **Evidence-Only Defect Bar:** Report and fix ONLY provable defects with concrete evidence (`file:line` + reproducible trigger, failing test, or explicit spec/standard violation). NEVER invent bugs or apply speculative style churn. If clean, record `0 verifiable defects`.
4. **TDD Remediation & Hardening:** For each confirmed defect, add a failing regression test first, apply the minimal root-cause fix, add missing high-value tests from (E), and verify with `scripts/verify.sh --fast` + targeted Vitest runs.
5. **Proposal Reconciliation & Finalization:** Edit `<PROPOSAL_PATH>` ONLY where proven technical reality requires aligning the spec (never relax `AGENTS.md` invariants or excuse missing scope). Preserve `Date`, updated `Scope`, and all 4 required sections (`## 1.` to `## 4.`). Set `- **Status:** Implemented`. Sync docs/changelog if affected.
6. **Round 2 Delta Check (Only If Code/Tests Changed):** Inspect `git diff <P2_SHA>` and run `scripts/verify.sh --fast` + `npm test`. NEVER run `git commit`, `git push`, `git reset`, or `git checkout --`.

Return ONLY this compact Handoff Packet (<= 60 lines):
- status: COMPLETED | BLOCKED
- review_rounds: 1 | 2
- phase_plan: (concise audit & remediation bullets)
- defects_found_and_fixed: (`ID | Severity | File:Line | Proof/Trigger | Fix | Regression Test`, or "None (0 verifiable defects)")
- additional_tests_added: (concise bullets, or "None needed")
- proposal_reconciliations: (`<Section>: <before> -> <after> (<technical reason>)`, or "None — matched verified proposal")
- docs_and_changelog_updated: (files, or "None needed")
- blocker_if_blocked: (exact root cause if BLOCKED, else "None")
```

---

## 4. Final Report Template (Coordinator Output)

```markdown
## Implementation Report: Proposal NNN

### 1. Summary & Commits
- **Proposal:** [NNN-slug.md](file:///abs/path/to/.agents/proposals/NNN-slug.md) (`Status: Implemented`)
- **Phase 1 (Verify & Approve):** `<P1_SHA>` (`<iterations>`; or `Skipped commit — already Approved with 0 defects`)
- **Phase 2 (Implement):** `<P2_SHA>` (`<N>` files changed)
- **Phase 3 (Review, Harden & Finalize):** `<P3_SHA>` (`<review_rounds>` round(s), `<M>` verifiable defects fixed)
- **Final Verification Gate:** `scripts/verify.sh` (`<rules>`, `typecheck`, `<passed>/<total>` tests, `build`) + `Obsidian ESLint`: `<0 warnings / 0 errors | Not required | Skipped (offline)>`
- **Push:** `<Pushed to origin/HEAD | Local commits only>`

### 2. What Was Implemented
- Concise summary of delivered changes, tests, and docs/changelog updates (with clickable `file://` links).

### 3. Verifiable Defects Found and Fixed (Phase 3)
- Defect ID, `file:line`, proven trigger/root cause, applied fix, and regression test added (or `No verifiable defects were found during independent Phase 3 review.`).
- Additional hardening tests added (if any).

### 4. Changes Relative to the Original Plan
- **Phase 1 (Original Draft -> Verified Plan):** Key spec refinements locked during verification (or `None`).
- **Phase 2/3 (Verified Plan -> Final Implementation):** Implementation-driven proposal reconciliations with technical justification (or `None — implemented strictly as verified`).
```
