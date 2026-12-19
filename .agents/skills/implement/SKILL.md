---
name: implement
description: Runs the 3-phase isolated proposal pipeline (verify, implement, review) with per-phase commits (`/implement <proposal> [push]`).
---

# Three-Phase Proposal Implementation Pipeline (`/implement`)

Execute autonomously on `/implement <proposal> [push]`. Invoking `/implement` explicitly authorizes one verified local commit per phase. Never run `git push` unless `push` is explicitly passed (and only after Phase 3 passes).

Load [references/phase-contracts.md](references/phase-contracts.md) on demand for subagent prompts, handoff schemas, the Phase 3 audit matrix, and the Final Report template. Compose existing VaultDAV skills (`proposal-verification-loop`, `vaultdav-dev-workflow`, `typescript-standards`, `css-standards`, `red`, `update-documentation`, `commit`) without duplicating their rules.

## 1. Architecture & Hard Invariants
1. **Thin Coordinator:** Never read full `src/` or `tests/` modules into coordinator context and never edit application code directly. Own only Pre-Flight, `update_steps`, Zero-Trust Gates, `Draft -> Approved` promotion (plus user-authorized `Approved -> Draft` unlocks), git staging/commits/push, user clarifications (`ask_question`), and the Final Report.
2. **Isolated Single-Agent Context Per Phase:** Launch each phase in a fresh subagent via `invoke_subagent(TypeName="self", Workspace="inherit", ...)`: Phase 1 (`Proposal Verifier`), Phase 2 (`Proposal Implementer`), Phase 3 (`Implementation Reviewer`). Resume an active phase subagent via `send_message` on clarification or gate retry; never spawn duplicate contexts for the same phase. Subagents MUST execute directly and MUST NEVER call `invoke_subagent`, `update_steps`, or `ask_question`.
3. **Mandatory Phase Plan:** Every phase subagent MUST create an explicit, scoped plan before editing any file and include it in its handoff packet.
4. **Strict Git & Workspace Ownership:** Subagents may run read-only git commands only (`status`, `diff`, `log`, `show`, `ls-files`) and MUST NEVER run mutating git commands (`add`, `commit`, `push`, `reset`, `checkout`, `restore`, `stash`, `clean`, `tag`) or leave scratch files in the workspace. Only the coordinator stages, commits, and pushes after each Zero-Trust Gate, verifying `HEAD` matches the expected commit anchor, checking `git status --short` BEFORE staging for untracked scratch files or forbidden build/runtime files (`main.js`, `main.js.map`, `data.json`, `sync-history.json`, `sync-state.json`, `release-notes.md`), and checking `git diff --cached --stat` before committing (if any forbidden or scratch file is staged, run `git reset` to unstage before aborting).
5. **Proposal Status State Machine & Structure Check:**
    - **Structure Check (`PROPOSAL_STRUCT_RG`):** `rg -n "^- \*\*(Status|Date|Scope):\*\*|^## (1\. Objective|2\. Technical Design|3\. Verification Plan|4\. Implementation Steps)$" <proposal>` must match all 7 exact lines, with `Status`, `Date` (`YYYY-MM-DD`), and non-empty `Scope` inside lines 1-12.
    - **Transitions:** Pre-Flight accepts only `Draft` or `Approved` -> Phase 1 verifies without altering `Status` or `.agents/proposals/BOARD.md` -> Gate 1 promotes `Draft -> Approved` after baseline verification -> Phase 2 implements while leaving `<proposal>` and `BOARD.md` untouched -> Phase 3 reconciles `<proposal>` only for proven technical constraints (never weakening `AGENTS.md` invariants, reopening `LOCKED` decisions, or excusing missing scope), updates `Scope` if affected, sets `Status: Implemented`, and moves the row in `BOARD.md` from `### Active Proposals` to `### Completed Proposals`.
6. **Token Discipline & Parallel Read-Only Batching:** Pass only compact handoff packets, `LOCKED` decisions, and git SHA anchors (`ORIGINAL_HEAD`, `P1_SHA`, `P2_SHA`) across phases. Batch independent read-only commands and file reads in parallel. Subagents use chunked diff-first inspection, batched `rg -n`, range-reads (`StartLine`/`EndLine`) on large files, and `scripts/verify.sh --fast` + `npx vitest run --silent=passed-only --reporter=dot` in inner loops and final self-checks.
7. **Fail-Closed Control (`MAX_GATE_RETRIES = 1` per gate):** Never commit a failing gate and never discard uncommitted work silently. On a retryable gate failure, send ONE concise defect message to the active phase subagent via `send_message` (shared across all retryable checks of that gate) and re-run all checks of that gate. If it still fails — or on any hard blocker, pre-existing baseline failure, unexpected `HEAD` change, or forbidden file edit — mark the active `update_steps` item `failed`, abort immediately, and report root cause, created commits, `git status --short`, and next action.

## 2. Phase 0: Pre-Flight & Baseline Capture
1. **Parse Arguments & Resolve Proposal:** Parse `<proposal>` (full path, `@[path]`, filename, or number `N`/`NNN` zero-padded to 3 digits) and optional `push` flag (reject unknown extra tokens). Resolve to one unique `.agents/proposals/NNN-*.md` file; abort if missing or ambiguous.
2. **Batched Read-Only Pre-Flight:** Run ONE batched git command (`git status --porcelain`, `git rev-parse --short HEAD` as `ORIGINAL_HEAD`, `git ls-files --error-unmatch -- <proposal>`, plus `git rev-parse --abbrev-ref HEAD` when `push` is set) in parallel with reading lines 1-12 of `<proposal>` and [references/phase-contracts.md](references/phase-contracts.md). Abort immediately if any path other than `<proposal>` or `.agents/proposals/BOARD.md` appears in `git status --porcelain` (including staged deletions or renames), if `push` is set on a detached `HEAD`, or unless `- **Status:**` in lines 1-12 is `Draft` or `Approved`. Record `PROPOSAL_WAS_CLEAN_TRACKED` (`true` only if tracked in git and absent from `git status --porcelain`), `BOARD_WAS_DIRTY` (`true` if `.agents/proposals/BOARD.md` appears in `git status --porcelain`), and `EXPECTED_P1_STATUS` (`Draft` or `Approved`).
3. **Register Checklist:** Call `update_steps` with: `Run pre-flight checks` (`done`), `Verify and approve proposal` (`in_progress`), `Implement proposal changes` (`pending`), `Review and harden implementation` (`pending`), `Run final gate and report` (`pending`) in parallel with Phase 1 dispatch.

## 3. Phase 1: Proposal Verification Loop & Commit 1
1. **Dispatch:** Launch `Proposal Verifier` using Template 1 in [references/phase-contracts.md](references/phase-contracts.md). Wait without polling.
2. **Interactive Blockers:** On `NEEDS_USER_INPUT` or `HARD_ABORT` (including `READ_ONLY_IMMUTABLE_PROPOSAL` on an `Approved` proposal with defects), ask the user via `ask_question`. If the user answers (or authorizes unlocking `Approved -> Draft`), apply any authorized `Approved -> Draft` edit to both `<proposal>` and `.agents/proposals/BOARD.md`, set `EXPECTED_P1_STATUS = Draft` and `BOARD_WAS_DIRTY = true`, and resume the SAME Phase 1 subagent via `send_message`, instructing it to seed the decision as `LOCKED` and restart at `iteration = 1` (`previous_defect_count = infinity`). Otherwise mark the step `failed` and abort with zero commits.
3. **Zero-Trust Gate 1:**
    - Batch `git rev-parse --short HEAD`, `git status --porcelain`, and `PROPOSAL_STRUCT_RG`:
        - Abort immediately if `HEAD != ORIGINAL_HEAD` or if any path outside `<proposal>` changed (allowing `.agents/proposals/BOARD.md` dirty ONLY if `BOARD_WAS_DIRTY` is `true`).
        - Confirm `PROPOSAL_STRUCT_RG` matches all 7 exact lines (`Status`, `Date`, non-empty `Scope` in lines 1-12) with `Status == EXPECTED_P1_STATUS`. On failure: if `EXPECTED_P1_STATUS` is `Draft`, allow Gate 1's single retry via `send_message` and re-run all Gate 1 checks; if `Approved`, follow Section 3.2 to unlock `Approved -> Draft` or abort.
    - Run `scripts/verify.sh` directly in the coordinator (checks repo hygiene, board consistency, and baseline `typecheck`/`test`/`build` BEFORE promotion). If `check-rules.mjs` fails on `<proposal>` (`Draft`), allow Gate 1's single retry (if unused) via `send_message` and re-run all Gate 1 checks; if `scripts/verify.sh` fails on pre-existing code outside `<proposal>`, abort immediately without promoting `Status`.
    - If `EXPECTED_P1_STATUS` is `Draft`: edit ONLY `- **Status:** Draft` -> `- **Status:** Approved` in `<proposal>` and update `<proposal>`'s row in `.agents/proposals/BOARD.md` (`Draft` -> `Approved`), then run `node scripts/check-rules.mjs`.
4. **Commit 1:**
    - If `git status --porcelain` is empty: set `P1_SHA = ORIGINAL_HEAD` and skip Commit 1 (baseline already verified green; note in Final Report).
    - Else: run `git add -- <proposal> .agents/proposals/BOARD.md`, verify `git diff --cached --stat` contains ONLY `<proposal>` and (if modified) `.agents/proposals/BOARD.md`, commit `Verify and approve proposal NNN: <short title>`, and capture `P1_SHA`.
5. Update `update_steps` (`Verify and approve proposal` `done`, `Implement proposal changes` `in_progress`) and announce Phase 1 completion concisely.

## 4. Phase 2: TDD Implementation & Commit 2
1. **Dispatch:** Launch `Proposal Implementer` using Template 2 with `<proposal>`, `P1_SHA`, and the compact Phase 1 Handoff Packet. Wait without polling.
2. **Clarifications & Blockers:**
    - On `NEEDS_USER_INPUT`: ask via `ask_question`; if answered, resume the SAME Phase 2 subagent via `send_message` and append the decision to the locked decisions for Phase 3. If declined, mark the step `failed` and abort with `P1_SHA` preserved.
    - On `BLOCKED`: mark the step `failed` and abort before committing, preserving `P1_SHA`.
3. **Zero-Trust Gate 2:**
    - Batch `git rev-parse --short HEAD` and `git status --porcelain`: abort fail-closed if `HEAD != P1_SHA`, if `git status --porcelain` is empty, if any forbidden/scratch file appears, or if `<proposal>` or `.agents/proposals/BOARD.md` appears in `git status --porcelain` (inspect `git diff HEAD -- <proposal> .agents/proposals/BOARD.md` before aborting).
    - Run full `scripts/verify.sh` directly in the coordinator. On failure, allow at most 1 retry via `send_message` to the Phase 2 subagent and re-run all Gate 2 checks.
4. **Commit 2:** Stage via `git add -A` with Invariant 4 forbidden-file guards, commit `Implement <short feature summary>`, and capture `P2_SHA`.
5. Update `update_steps` (`Implement proposal changes` `done`, `Review and harden implementation` `in_progress`) and announce Phase 2 completion concisely.

## 5. Phase 3: Independent Review, Hardening, Reconciliation & Commit 3
1. **Dispatch:** Launch `Implementation Reviewer` using Template 3 with `<proposal>`, `P1_SHA`, `P2_SHA`, all Phase 1/2 `LOCKED` decisions, and the compact Phase 2 Handoff Packet. Wait without polling.
2. **Clarifications & Blockers:**
    - On `NEEDS_USER_INPUT`: ask via `ask_question`; if answered, resume the SAME Phase 3 subagent via `send_message`. If declined, mark the step `failed` and abort with `P1_SHA` and `P2_SHA` preserved.
    - On `BLOCKED`: mark the step `failed` and abort before committing, preserving `P1_SHA` and `P2_SHA`.
3. **Zero-Trust Gate 3 (Final Control):**
    - Update `update_steps` (`Review and harden implementation` `done`, `Run final gate and report` `in_progress`).
    - Batch `git rev-parse --short HEAD`, `git status --porcelain`, `PROPOSAL_STRUCT_RG`, `git diff <P1_SHA> -- <proposal>`, `git diff --name-only <P1_SHA>`, and `git ls-files --others --exclude-standard`:
        - Abort immediately if `HEAD != P2_SHA`, if `git status --porcelain` is empty, or if any forbidden/scratch file appears.
        - Confirm `PROPOSAL_STRUCT_RG` matches all 7 exact lines with `- **Status:** Implemented` in lines 1-12, and verify `git diff <P1_SHA> -- <proposal>` preserves `Date`, matches Phase 3's reported reconciliations, and never weakens `AGENTS.md` invariants, reopens `LOCKED` decisions, or excuses missing scope (reuse this diff in Section 6).
    - Run the verification gate based on all changed/untracked paths since `<P1_SHA>`:
        - If any path touches `src/`, `vitest.config.ts`, `tsconfig.json`, `manifest.json`, `package.json`, or `LICENSE`: run `scripts/verify.sh --eslint`. If and only if output confirms steps `[1/5]`–`[4/5]` passed and step `[5/5]`'s isolated ESLint `npm install` failed solely due to npm registry network unavailability, report `Skipped (offline)` without re-running steps 1-4 (re-run `scripts/verify.sh` only if steps 1-4 completion was not confirmed); NEVER ignore ESLint warnings/errors or step 1-4 failures.
        - Otherwise: run `scripts/verify.sh`.
    - On any real verification, proposal-structure, or unauthorized spec-weakening failure, allow at most 1 retry via `send_message` to the Phase 3 subagent and re-run all Gate 3 checks.
4. **Commit 3:** Stage via `git add -A` with Invariant 4 forbidden-file guards, commit `Harden and finalize <short feature summary>` (or `Finalize proposal NNN after clean implementation review` if only `<proposal>`/`BOARD.md`/docs changed), and capture `P3_SHA`.
5. **Optional Push:** Only if `push` was explicitly passed, run `git push origin HEAD` and capture `git status -sb`. If `git push` fails, preserve all 3 verified local commits, mark `Run final gate and report` `failed`, and emit the Final Report with the exact push error.

## 6. Final Report
Run ONE batched command for `git diff --stat <ORIGINAL_HEAD>..<P3_SHA>` (plus `git diff --shortstat <ORIGINAL_HEAD>..<P1_SHA> -- <proposal>` when `PROPOSAL_WAS_CLEAN_TRACKED` is `true` and `P1_SHA != ORIGINAL_HEAD`; cross-check against Phase 1's `original_vs_verified_changes` and inspect `git diff <ORIGINAL_HEAD>..<P1_SHA> -- <proposal>` only if they conflict) and reuse Gate 3's `git diff <P1_SHA> -- <proposal>`. Mark all `update_steps` items `done` (unless optional push failed) and emit the Final Report from [references/phase-contracts.md](references/phase-contracts.md).
