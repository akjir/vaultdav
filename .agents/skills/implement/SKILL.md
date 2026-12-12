---
name: implement
description: Runs a 3-phase, context-isolated proposal pipeline (Phase 1 verification loop + commit, Phase 2 TDD implementation + commit, Phase 3 independent evidence-only review, test hardening, bug fixes, proposal reconciliation + final commit) with per-phase plans, zero-trust coordinator gates, and a structured final report. Triggered by /implement <proposal> [push].
---

# Three-Phase Proposal Implementation Pipeline (`/implement`)

Execute autonomously on `/implement <proposal> [push]`. Invoking `/implement` explicitly authorizes one verified local commit per phase. Never run `git push` unless `push` is explicitly passed (and only after Phase 3 passes).

Load [references/phase-contracts.md](references/phase-contracts.md) on demand for subagent prompts, handoff schemas, the Phase 3 audit matrix, and the Final Report template. Compose existing VaultDAV skills (`proposal-verification-loop`, `vaultdav-dev-workflow`, `typescript-standards`, `css-standards`, `red`, `update-documentation`, `commit`) without duplicating their rules.

## 1. Architecture & Hard Invariants
1. **Thin Coordinator:** Never read full `src/` or `tests/` modules into coordinator context and never edit application code directly. Own only Pre-Flight, `update_steps`, Zero-Trust Gates, `Draft -> Approved` promotion (plus user-authorized `Approved -> Draft` unlocks), git staging/commits/push, user clarifications (`ask_question`), and the Final Report.
2. **Isolated Single-Agent Context Per Phase:** Launch each phase in a fresh subagent via `invoke_subagent(TypeName="self", Workspace="inherit", ...)`: Phase 1 (`Proposal Verifier`), Phase 2 (`Proposal Implementer`), Phase 3 (`Implementation Reviewer`). Resume an active phase subagent via `send_message` on clarification or gate retry; never spawn duplicate contexts for the same phase. Subagents MUST execute directly and MUST NEVER call `invoke_subagent`, `update_steps`, or `ask_question`.
3. **Mandatory Phase Plan:** Every phase subagent MUST create an explicit, scoped plan before editing any file and include it in its handoff packet.
4. **Strict Git & Workspace Ownership:** Subagents may run read-only git commands only (`status`, `diff`, `log`, `show`, `ls-files`) and MUST NEVER run mutating git commands (`add`, `commit`, `push`, `reset`, `checkout`, `restore`, `stash`, `clean`, `tag`) or leave scratch files in the workspace. Only the coordinator stages, commits, and pushes after each Zero-Trust Gate, enforcing `.agents/skills/commit/SKILL.md` forbidden-file guards (`git status --short` and `git diff --cached --stat`; if any forbidden or scratch file is staged, run `git reset` to unstage before aborting).
5. **Proposal Status State Machine & Structure Check:**
    - **Structure Check (`PROPOSAL_STRUCT_RG`):** `rg -n "^- \*\*(Status|Date|Scope):\*\*|^## (1\. Objective|2\. Technical Design|3\. Verification Plan|4\. Implementation Steps)$" <proposal>` must match all 7 exact lines, with `Status`, `Date` (`YYYY-MM-DD`), and non-empty `Scope` inside lines 1-12.
    - Pre-Flight accepts ONLY `Status: Draft` or `Status: Approved` within lines 1-12 (abort on `Implemented`, `Rejected`, or missing `Status`).
    - Phase 1 runs `proposal-verification-loop` without altering `Status` or `.agents/proposals/BOARD.md`. Gate 1 runs `PROPOSAL_STRUCT_RG` and full baseline `scripts/verify.sh` BEFORE promotion, promotes `Draft -> Approved` in both `<proposal>` and `.agents/proposals/BOARD.md`, re-checks `node scripts/check-rules.mjs`, and commits (`P1_SHA`).
    - Phase 2 implements code, tests, config/scripts, docs, and `CHANGELOG.md` while keeping `<proposal>` and `.agents/proposals/BOARD.md` untouched (`Status: Approved`) and logging unavoidable deviations in its handoff packet.
    - Phase 3 independently audits `<P1_SHA>..<P2_SHA>` (respecting Phase 1/2 `LOCKED` decisions), fixes verifiable defects via TDD, strengthens tests, reconciles `<proposal>` ONLY when proven technical reality requires it (never weakening `AGENTS.md` invariants, reopening `LOCKED` decisions, or excusing missing scope), updates `Scope` if affected, sets `- **Status:** Implemented`, moves its row in `.agents/proposals/BOARD.md` from `### Active Proposals` to `### Completed Proposals` (`Implemented`), and yields to Gate 3.
6. **Token Discipline:** Pass only compact handoff packets, `LOCKED` decisions, and git SHA anchors (`ORIGINAL_HEAD`, `P1_SHA`, `P2_SHA`) across phases. Subagents use diff-first inspection, batched `rg -n`, range-reads (`StartLine`/`EndLine`) on large files, and `scripts/verify.sh --fast` + targeted Vitest suites in inner loops.
7. **Fail-Closed Control (`MAX_GATE_RETRIES = 1` per gate):** Never commit a failing gate and never discard uncommitted work silently. On a retryable gate failure, send ONE concise defect message to the active phase subagent via `send_message` and re-verify. If it still fails — or on any hard blocker, pre-existing baseline failure, or forbidden file edit — mark the active `update_steps` item `failed`, abort immediately, and report root cause, created commits, `git status --short`, and next action.

## 2. Phase 0: Pre-Flight & Baseline Capture
1. **Parse Arguments & Resolve Proposal:** Parse `<proposal>` (full path, `@[path]`, filename, or number `N`/`NNN` zero-padded to 3 digits) and optional `push` flag (reject unknown extra tokens). Resolve to one unique `.agents/proposals/NNN-*.md` file; abort if missing or ambiguous.
2. **Inspect Git State:** Run `git status --porcelain`, `git rev-parse --short HEAD` (`ORIGINAL_HEAD`), and `git ls-files --error-unmatch -- <proposal>` (plus `git rev-parse --abbrev-ref HEAD` when `push` is set). Abort immediately if any path other than `<proposal>` or `.agents/proposals/BOARD.md` appears in `git status --porcelain` (including staged deletions or renames), or if `push` is set on a detached `HEAD`. Record `PROPOSAL_WAS_CLEAN_TRACKED` (`true` only if tracked in git and absent from `git status --porcelain`).
3. **Validate Status Header:** Read lines 1-12 of `<proposal>` (matching `scripts/check-rules.mjs`). Abort unless `- **Status:**` is `Draft` or `Approved`.
4. **Register Checklist:** Load [references/phase-contracts.md](references/phase-contracts.md) and call `update_steps` with: `Run pre-flight checks` (`done`), `Verify and approve proposal` (`in_progress`), `Implement proposal changes` (`pending`), `Review and harden implementation` (`pending`), `Run final gate and report` (`pending`) in parallel with Phase 1 dispatch.

## 3. Phase 1: Proposal Verification Loop & Commit 1
1. **Dispatch:** Launch `invoke_subagent(TypeName="self", Role="Proposal Verifier", Workspace="inherit", Prompt=...)` using Template 1 in [references/phase-contracts.md](references/phase-contracts.md). Wait without polling.
2. **Interactive Blockers:** On `NEEDS_USER_INPUT` or `HARD_ABORT` (including `READ_ONLY_IMMUTABLE_PROPOSAL` on an `Approved` proposal with defects), ask the user via `ask_question`. If the user answers (or authorizes unlocking `Approved -> Draft`), apply any authorized `Approved -> Draft` edit to both `<proposal>` and `.agents/proposals/BOARD.md` and resume the SAME Phase 1 subagent via `send_message`, instructing it to seed the decision as `LOCKED` and restart at `iteration = 1` (`previous_defect_count = infinity`). Otherwise mark the step `failed` and abort with zero commits.
3. **Zero-Trust Gate 1:**
    - Verify `git status --porcelain` touches ONLY `<proposal>` and/or `.agents/proposals/BOARD.md` (or is empty if already `Approved` with `0` defects). Abort immediately if any other file changed.
    - Run `PROPOSAL_STRUCT_RG` and confirm unchanged `Status` (`Draft` or `Approved`) plus all 7 required lines. On failure: if `Draft`, allow at most 1 retry via `send_message`; if pre-`Approved`, ask via `ask_question` to unlock `Approved -> Draft` or abort.
    - Run `scripts/verify.sh` directly in the coordinator (checks repo hygiene, board consistency, and baseline `typecheck`/`test`/`build` BEFORE promotion). If `check-rules.mjs` fails on `<proposal>` (`Draft`), allow at most 1 retry via `send_message` and re-run; if `scripts/verify.sh` fails on pre-existing code outside `<proposal>`, abort immediately without promoting `Status`.
    - If `Status` is `Draft`: edit ONLY `- **Status:** Draft` -> `- **Status:** Approved` in `<proposal>` and update `<proposal>`'s row in `.agents/proposals/BOARD.md` (`Draft` -> `Approved`), then run `node scripts/check-rules.mjs`.
4. **Commit 1:**
    - If `git status --porcelain` is empty: set `P1_SHA = ORIGINAL_HEAD` and skip Commit 1 (baseline already verified green; note in Final Report).
    - Else: run `git add -- <proposal> .agents/proposals/BOARD.md`, verify staged diff contains ONLY `<proposal>` and (if modified) `.agents/proposals/BOARD.md`, commit `Verify and approve proposal NNN: <short title>`, and capture `P1_SHA`.
5. Update `update_steps` (`Verify and approve proposal` `done`, `Implement proposal changes` `in_progress`) and announce Phase 1 completion concisely.

## 4. Phase 2: TDD Implementation & Commit 2
1. **Dispatch:** Launch `invoke_subagent(TypeName="self", Role="Proposal Implementer", Workspace="inherit", Prompt=...)` using Template 2 with `<proposal>`, `P1_SHA`, and the compact Phase 1 Handoff Packet. Wait without polling.
2. **Clarifications & Blockers:**
    - On `NEEDS_USER_INPUT`: ask via `ask_question`; if answered, resume the SAME Phase 2 subagent via `send_message` and append the decision to the locked decisions for Phase 3. If declined, mark the step `failed` and abort with `P1_SHA` preserved.
    - On `BLOCKED`: mark the step `failed` and abort before committing, preserving `P1_SHA`.
3. **Zero-Trust Gate 2:**
    - Verify `git status --porcelain` is non-empty and `git status --porcelain -- <proposal> .agents/proposals/BOARD.md` is empty (zero staged or unstaged edits to `<proposal>` or `BOARD.md`; `Status` remains `Approved`). If either was modified, inspect `git diff HEAD -- <proposal> .agents/proposals/BOARD.md` and abort fail-closed without committing.
    - Run full `scripts/verify.sh` directly in the coordinator. On failure, allow at most 1 retry via `send_message` to the Phase 2 subagent and re-run both checks.
4. **Commit 2:** Stage via `git add -A` with Invariant 4 forbidden-file guards, commit `Implement <short feature summary>`, and capture `P2_SHA`.
5. Update `update_steps` (`Implement proposal changes` `done`, `Review and harden implementation` `in_progress`) and announce Phase 2 completion concisely.

## 5. Phase 3: Independent Review, Hardening, Reconciliation & Commit 3
1. **Dispatch:** Launch `invoke_subagent(TypeName="self", Role="Implementation Reviewer", Workspace="inherit", Prompt=...)` using Template 3 with `<proposal>`, `P1_SHA`, `P2_SHA`, all Phase 1/2 `LOCKED` decisions, and the compact Phase 2 Handoff Packet. Wait without polling.
2. **Clarifications & Blockers:**
    - On `NEEDS_USER_INPUT`: ask via `ask_question`; if answered, resume the SAME Phase 3 subagent via `send_message`. If declined, mark the step `failed` and abort with `P1_SHA` and `P2_SHA` preserved.
    - On `BLOCKED`: mark the step `failed` and abort before committing, preserving `P1_SHA` and `P2_SHA`.
3. **Zero-Trust Gate 3 (Final Control):**
    - Update `update_steps` (`Review and harden implementation` `done`, `Run final gate and report` `in_progress`).
    - Verify `git status --porcelain` is non-empty and run `PROPOSAL_STRUCT_RG` confirming `- **Status:** Implemented` plus all 7 required lines.
    - Inspect all changed paths since `<P1_SHA>` (`git diff --name-only <P1_SHA>` plus `git ls-files --others --exclude-standard`):
        - If any path touches `src/`, `vitest.config.ts`, `tsconfig.json`, `manifest.json`, `package.json`, or `LICENSE`: run `scripts/verify.sh --eslint` (if and only if step 5's isolated ESLint `npm install` fails solely due to npm registry network unavailability, run `scripts/verify.sh` to confirm steps 1-4 pass and report `Skipped (offline)`; NEVER ignore ESLint warnings/errors or step 1-4 failures).
        - Otherwise: run `scripts/verify.sh`.
    - On any real verification or proposal-structure failure, allow at most 1 retry via `send_message` to the Phase 3 subagent and re-run Gate 3.
4. **Commit 3:** Stage via `git add -A` with Invariant 4 forbidden-file guards, commit `Harden and finalize <short feature summary>` (or `Finalize proposal NNN after clean implementation review` if only `<proposal>`/docs changed), and capture `P3_SHA`.
5. **Optional Push:** Only if `push` was explicitly passed, run `git push origin HEAD` and capture `git status -sb`. If `git push` fails, preserve all 3 verified local commits, mark `Run final gate and report` `failed`, and emit the Final Report with the exact push error.

## 6. Final Report
Run `git diff --stat <ORIGINAL_HEAD>..<P3_SHA>` and `git diff <P1_SHA>..<P3_SHA> -- <proposal>` (plus `git diff <ORIGINAL_HEAD>..<P1_SHA> -- <proposal>` when `PROPOSAL_WAS_CLEAN_TRACKED` is `true`, otherwise use Phase 1's `original_vs_verified_changes`). Mark all `update_steps` items `done` (unless optional push failed) and emit the Final Report from [references/phase-contracts.md](references/phase-contracts.md).
