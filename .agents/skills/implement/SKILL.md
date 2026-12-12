---
name: implement
description: Runs a 3-phase, context-isolated proposal pipeline (Phase 1 verification loop + commit, Phase 2 TDD implementation + commit, Phase 3 independent evidence-only review, test hardening, bug fixes, proposal reconciliation + final commit) with per-phase plans, zero-trust coordinator gates, and a structured final report. Triggered by /implement <proposal> [push].
---

# Three-Phase Proposal Implementation Pipeline (`/implement`)

Execute autonomously on `/implement <proposal> [push]`. Invoking `/implement` explicitly authorizes one verified local commit per phase. Never run `git push` unless `push` is explicitly passed (and only after Phase 3 passes).

Load [references/phase-contracts.md](references/phase-contracts.md) on demand for subagent prompts, handoff schemas, the Phase 3 audit matrix, and the Final Report template. Compose existing VaultDAV skills (`proposal-verification-loop`, `vaultdav-dev-workflow`, `typescript-standards`, `css-standards`, `red`, `update-documentation`, `commit`) without duplicating their rules.

## 1. Architecture & Hard Invariants
1. **Thin Coordinator:** Never read full `src/` or `tests/` modules into coordinator context and never edit application code directly. Own only Pre-Flight, `update_steps`, Zero-Trust Gates, `Draft -> Approved` promotion, git commits, user clarifications, and the Final Report.
2. **Isolated Context Per Phase:** Launch each phase in a fresh subagent via `invoke_subagent(TypeName="self", Workspace="inherit", ...)`: Phase 1 (`Proposal Verifier`), Phase 2 (`Proposal Implementer`), Phase 3 (`Implementation Reviewer`). Resume an active phase subagent via `send_message` on clarification or gate retry; never spawn duplicate contexts for the same phase.
3. **Mandatory Phase Plan:** Every phase subagent MUST create an explicit, scoped plan before editing any file and include it in its handoff packet.
4. **Strict Git Ownership:** Subagents MUST NEVER run `git commit`, `git push`, `git reset`, or `git checkout --`. Only the coordinator stages and commits after passing each Zero-Trust Gate (always enforcing `.agents/skills/commit/SKILL.md` forbidden-file staging guards).
5. **Proposal Status State Machine:**
    - Pre-Flight accepts ONLY `Status: Draft` or `Status: Approved` (abort on `Implemented` or `Rejected`).
    - Phase 1 runs `proposal-verification-loop` without altering `Status`. Gate 1 checks `Draft` hygiene via `node scripts/check-rules.mjs`, promotes `Draft -> Approved`, runs `scripts/verify.sh`, and commits (`P1_SHA`).
    - Phase 2 implements code, tests, docs, and `CHANGELOG.md` while keeping `<proposal>` untouched (`Status: Approved`) and logging any unavoidable deviations in its handoff packet.
    - Phase 3 independently audits `<P1_SHA>..<P2_SHA>`, fixes verifiable defects, adds missing tests, reconciles `<proposal>` ONLY when proven technical reality requires it (never weakening `AGENTS.md` invariants or excusing missing scope), sets `- **Status:** Implemented`, and yields to Gate 3.
6. **Token Discipline:** Pass only compact handoff packets and git SHA anchors (`ORIGINAL_HEAD`, `P1_SHA`, `P2_SHA`) across phases. Subagents use diff-first inspection, batched `rg -n`, range-reads (`StartLine`/`EndLine`) on large files, and `scripts/verify.sh --fast` + targeted Vitest suites in inner loops.
7. **Fail-Closed Control (`MAX_GATE_RETRIES = 1`):** Never commit a failing gate. On gate failure, send ONE concise defect message to the active phase subagent via `send_message` and re-verify. If it still fails, abort immediately and report created commits, uncommitted state, and exact blockers.

## 2. Phase 0: Pre-Flight & Baseline Capture
1. **Resolve Proposal:** Normalize `<proposal>` (full path, `@[path]`, or 3-digit `NNN`) to one unique `.agents/proposals/NNN-*.md` file. Abort if missing or ambiguous.
2. **Inspect Working Tree:** Run `git status --porcelain` and `git rev-parse --short HEAD` (`ORIGINAL_HEAD`). Abort immediately if any file other than `<proposal>` is modified or untracked. Record `PROPOSAL_WAS_CLEAN_TRACKED` (`true` only if tracked in git and absent from `git status --porcelain`).
3. **Validate Status Header:** Read lines 1-20 of `<proposal>`. Abort unless `- **Status:**` is `Draft` or `Approved`.
4. **Register Checklist:** Call `update_steps` with: Pre-Flight, Verify and approve proposal, Implement proposal, Review and harden implementation, Run final gate and report.

## 3. Phase 1: Proposal Verification Loop & Commit 1
1. **Dispatch:** Launch `invoke_subagent(TypeName="self", Role="Proposal Verifier", Workspace="inherit", Prompt=...)` using Template 1 in [references/phase-contracts.md](references/phase-contracts.md). Wait without polling.
2. **Interactive Blockers:** On `NEEDS_USER_INPUT` or `HARD_ABORT` (including `READ_ONLY_IMMUTABLE_PROPOSAL` on an `Approved` proposal with defects), ask the user via `ask_question`. If the user provides an answer (or authorizes unlocking `Approved -> Draft`), apply any authorized unlock and resume the SAME Phase 1 subagent via `send_message`; otherwise abort with zero commits.
3. **Zero-Trust Gate 1:**
    - Verify `git status --porcelain` touches ONLY `<proposal>` (or is empty if already `Approved` with `0` defects).
    - Read lines 1-12 of `<proposal>`. If current `Status` is `Draft`, run `node scripts/check-rules.mjs` while still `Draft`, then edit ONLY `- **Status:** Draft` -> `- **Status:** Approved`.
4. **Commit 1:**
    - If `git status --porcelain` is empty: set `P1_SHA = ORIGINAL_HEAD` and skip Commit 1 (note in Final Report).
    - Else: run `scripts/verify.sh`, run `git add -- <proposal>`, verify `git diff --cached --stat` contains only `<proposal>`, commit `Verify and approve proposal NNN: <short title>`, and capture `P1_SHA`.
5. Update `update_steps` and announce Phase 1 completion concisely.

## 4. Phase 2: TDD Implementation & Commit 2
1. **Dispatch:** Launch `invoke_subagent(TypeName="self", Role="Proposal Implementer", Workspace="inherit", Prompt=...)` using Template 2 with `<proposal>`, `P1_SHA`, and the compact Phase 1 Handoff Packet. Wait without polling.
2. **Blockers:** If Phase 2 returns `BLOCKED`, abort before committing and escalate to the user with `P1_SHA` preserved.
3. **Zero-Trust Gate 2:**
    - Verify `git status --porcelain` is non-empty and `git diff -- <proposal>` is empty (`Status` remains `Approved`).
    - Run full `scripts/verify.sh` directly in the coordinator. On failure, allow at most 1 retry via `send_message` to the Phase 2 subagent and re-run `scripts/verify.sh`.
4. **Commit 2:** Follow `.agents/skills/commit/SKILL.md` staging/forbidden-file guards (`git add -A`, verify `git status --short` and `git diff --cached --stat`), commit `Implement <short feature summary>`, and capture `P2_SHA`.
5. Update `update_steps` and announce Phase 2 completion concisely.

## 5. Phase 3: Independent Review, Hardening, Reconciliation & Commit 3
1. **Dispatch:** Launch `invoke_subagent(TypeName="self", Role="Implementation Reviewer", Workspace="inherit", Prompt=...)` using Template 3 with `<proposal>`, `P1_SHA`, `P2_SHA`, and the compact Phase 2 Handoff Packet. Wait without polling.
2. **Zero-Trust Gate 3 (Final Control):**
    - Run `rg -n "^- \*\*(Status|Date|Scope):\*\*|^## [1-4]\. " <proposal>` and confirm `- **Status:** Implemented`, `Date`, `Scope`, and all 4 required proposal sections remain intact.
    - Check `git diff --name-only <P1_SHA>` plus untracked files:
        - If any file under `src/`, `vitest.config.ts`, `manifest.json`, `package.json`, or `LICENSE` changed: run `scripts/verify.sh --eslint` (if the isolated ESLint install fails solely because npm registry network access is unavailable, run `scripts/verify.sh` and report `Obsidian ESLint scan skipped (offline)`; NEVER ignore actual ESLint errors or warnings).
        - Otherwise: run `scripts/verify.sh`.
    - On any real verification failure, allow at most 1 retry via `send_message` to the Phase 3 subagent and re-run Gate 3.
3. **Commit 3:** Follow `.agents/skills/commit/SKILL.md` staging/forbidden-file guards, commit `Harden and finalize <short feature summary>` (or `Finalize proposal NNN after clean implementation review` if only status/docs changed), and capture `P3_SHA`.
4. **Optional Push:** Only if `push` was explicitly passed, run `git push origin HEAD` and capture `git status -sb`.

## 6. Final Report
Run `git diff --stat <ORIGINAL_HEAD>..<P3_SHA>` and `git diff <P1_SHA>..<P3_SHA> -- <proposal>` (plus `git diff <ORIGINAL_HEAD>..<P1_SHA> -- <proposal>` when `PROPOSAL_WAS_CLEAN_TRACKED` is `true`, otherwise use Phase 1's `original_vs_verified_changes`). Mark all `update_steps` items `done` and emit the Final Report from [references/phase-contracts.md](references/phase-contracts.md).
