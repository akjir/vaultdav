---
name: proposal-workflow
description: Creates, reviews, updates, and archives architectural and feature proposals in .agents/proposals/. Use when the user asks to plan a complex feature, draft a proposal, evaluate architectural changes, or change the status of an existing proposal.
---

# Proposal Workflow

Follow these steps to manage technical proposals in `.agents/proposals/` without duplicating rules from `AGENTS.md`.

## 1. File Naming and Location
- **Board:** `.agents/proposals/BOARD.md` (index of all proposals with ID, title, date, status, and specification link, split into `### Active Proposals`, `### Completed Proposals`, and `### Rejected Proposals` when applicable).
- **Proposals:** Store all proposals in `.agents/proposals/NNN-<short-kebab-title>.md` (use a 3-digit sequential number, for example `001-initial-scaffolding.md`). Keep filenames lowercase and concise.
- **Token Efficiency:** Read `.agents/proposals/BOARD.md` first to discover proposal IDs, titles, and statuses. Open only the specific `NNN-<slug>.md` file required for the active task; never batch-read all proposals at once.

## 2. Proposal Structure
Every proposal file must use this exact structure:

```markdown
# Proposal NNN: <Title>

- **Status:** Draft | Approved | Implemented | Rejected
- **Date:** YYYY-MM-DD
- **Scope:** <Affected files in src/ and tests/>

## 1. Objective
State the problem and the required outcome in 2-4 sentences.

## 2. Technical Design
List exact interface changes, data structures, WebDAV protocol interactions, or sync state transitions. Explicitly account for Obsidian plugin constraints when applicable (`minAppVersion` / `requireApiVersion` guards, `Vault#configDir` paths, `ui/sentence-case`, and `isDesktopOnly: false` mobile/iOS compatibility).

## 3. Verification Plan
List the unit tests and edge cases required in `tests/` to verify the change (including `tests/obsidian_linter.test.ts` rules for new UI, config-path, or Obsidian API usage).

## 4. Implementation Steps
1. Ordered, atomic tasks for autonomous execution.
```

## 3. Execution Lifecycle (Argon Alignment)
- **Pre-Flight Check:** Read `AGENTS.md`, `.agents/proposals/BOARD.md`, and relevant files in `src/` to verify technical constraints before drafting.
- **Drafting:** Pick the next 3-digit sequential ID from `BOARD.md`, create `.agents/proposals/NNN-<slug>.md` with `Status: Draft`, and register its row under `### Active Proposals` in `BOARD.md`. Surface any ambiguous edge cases to the user immediately. Verify mechanical structure and board consistency via `node scripts/check-rules.mjs`.
- **Verification Loop:** Run `/verify-proposal <filepath>` (`proposal-verification-loop`) on `Draft` proposals to resolve coherence, defect, and completeness gaps before requesting approval. Never edit `Implemented` or `Rejected` proposals in place; edit `Approved` proposals only during authorized Phase 3 reconciliation in `/implement`.
- **Approval Gate:** Pause and wait for explicit user approval before writing application code. When approved, update `Status: Approved` in both the proposal and `BOARD.md`.
- **End-to-End Execution:** Run `/implement <filepath> [push]` (`implement`) to execute verification, approval, implementation, independent review/hardening, optional reconciliation, `Status: Implemented` and `BOARD.md` finalization, and per-phase commits across isolated phase contexts.
- **Completion:** After all implementation steps and tests pass via `vaultdav-dev-workflow` (`scripts/verify.sh`), update `Status: Implemented` in the proposal and move its row from `### Active Proposals` to `### Completed Proposals` in `BOARD.md`.
- **Rejection:** Document the rejection reason, update `Status: Rejected` in the proposal, and move its row to `### Rejected Proposals` in `BOARD.md`.
