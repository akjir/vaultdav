---
name: proposal-verification-loop
description: Bounded (max 5 iterations), single-agent, non-oscillating verification loop on VaultDAV proposals and docs until 0 defects or hard abort. Triggered by /verify-proposal <filepath> or /verify-spec <filepath>.
---

# Bounded Proposal and Documentation Verification Loop

Run on any VaultDAV proposal (`.agents/proposals/NNN-<slug>.md`, editable only while `Status: Draft`; read-only audit on `Approved`, `Implemented`, or `Rejected` proposals) or project documentation and shared standards (`AGENTS.md`, `.agents/skills/*/SKILL.md`, `README.md`, `SECURITY.md`, `CONTRIBUTING.md`).

## 1. Hard Invariants
1. **Cap (`MAX_ITERATIONS = 5`):** Max 4 resolution passes + Audit Pass 5 (`defect_count > 0` on Pass 5 -> `ERR_CONVERGENCE_FAILED`). No background polling.
2. **Single-Agent:** Execute all reads, audits, and edits directly; NEVER call `invoke_subagent`.
3. **Evidence-Only:** Cite `[Target <file>:<lines>]` (+ `[Conflicting Source <file>:<lines>]` for drift or contradictions against `AGENTS.md`, `manifest.json`, `src/`, `tests/`, `README.md`, or sibling proposals). Discard uncited claims, nitpicks, stylistic preferences, and out-of-scope hypotheticals.
4. **Validity and `Decision Ledger`:** Keep coherent, defect-free choices. Log every resolution and user answer append-only:
   `[DECISION-XX | Iter N | LOCKED | <Target Section/Lines>]: <Committed rule and rationale>`
   Later iterations MUST NOT question, reopen, or reverse any `LOCKED` entry.
5. **Circuit Breaker (`ERR_OSCILLATION_DETECTED`):** Abort immediately at any `iteration >= 2` if a `LOCKED` decision is modified or reopened, a prior defect reappears, or `defect_count >= previous_defect_count`.
6. **Architectural Boundaries (`AGENTS.md`):** Never silently relax VaultDAV hard constraints (zero external runtime dependencies, restricted `devDependencies`, `isDesktopOnly: false`, Nextcloud WebDAV only, `requestUrl`-only networking, `SecretStorage`-only credentials, dynamic `Vault#configDir` isolation, `minAppVersion: 1.13.2`, `eslint-plugin-obsidianmd` compliance) or change a proposal `Status` (`Draft` -> `Approved`/`Implemented`/`Rejected`) without explicit user confirmation.
7. **Draft-Only Proposal Edits:** Under `.agents/proposals/`, edit ONLY `- **Status:** Draft` proposals (`NNN-<short-kebab-title>.md`), never `BOARD.md` or `Approved`/`Implemented`/`Rejected` proposals. If invoked on an `Approved`, `Implemented`, or `Rejected` proposal, NEVER edit it in place: run Pass 1 read-only and report findings (Format A if `0` defects, or Format B with `READ_ONLY_IMMUTABLE_PROPOSAL` instructing the user to create a new `NNN-<slug>.md` `Draft` proposal before applying fixes).

## 2. Pre-Loop Alignment and Pillars
1. **Inspect:** Range-read the target (`read_file`) to establish scope, proposal mutability (`Draft` vs. immutable), and baselines (`AGENTS.md`, `manifest.json`, affected `src/` and `tests/` modules, `README.md`, and `.agents/proposals/BOARD.md` to locate only relevant sibling proposals).
2. **Clarify:** If scope, baseline, foundational premise, or an architectural boundary is underspecified, ask FIRST (`ask_question` or concise text) and seed answers as `LOCKED` before `Iteration 1`.
3. **Pillars:**
   - **Coherence:** Internal consistency (interfaces, `VaultDavSettings` fields, WebDAV methods and headers, sync state transitions, event kinds, CSS classes) and alignment with `AGENTS.md`, `src/`, `manifest.json`, `README.md`, and sibling proposals.
   - **Defect-Freedom:** Logical, technical, and grammatical accuracy (concise factual English, ASD-STE100 80%, zero emojis); zero broken file or symbol references, unreachable states, invalid `proposal-workflow` headers or sections, or `AGENTS.md` / `eslint-plugin-obsidianmd` / mobile-iOS (`isDesktopOnly: false`) violations.
   - **Completeness:** Deterministic specification of interfaces, data structures, WebDAV and sync error paths, `MAX_*` size and numeric bounds, path traversal and secret-redaction invariants, `Vault#configDir` and `ui/sentence-case` constraints, verification test plans, and atomic implementation steps; zero `TBD`/`TODO` or competing ambiguities.

## 3. Loop (`Iteration 1` to `5`)
Initialize `iteration = 1`, `previous_defect_count = infinity`, and `Decision Ledger`. Run automatically without intermediate pauses:
1. **Audit and Filter:** Audit against the 3 pillars; drop items failing Invariants 3, 4, or 6 -> `defect_count`.
2. **Gate:**
   - `defect_count == 0` -> **Format A**.
   - Immutable `.agents/proposals/*.md` target (`Approved`, `Implemented`, or `Rejected`) with `defect_count > 0` (Invariant 7) -> **Format B** (`READ_ONLY_IMMUTABLE_PROPOSAL`, zero edits).
   - Invariant 5 tripped (`iteration >= 2`) -> **Format B** (`ERR_OSCILLATION_DETECTED`, no partial edits).
   - `iteration == 5` and `defect_count > 0` -> **Format B** (`ERR_CONVERGENCE_FAILED`, no partial edits).
   - Otherwise -> Step 3.
3. **Resolve and Lock:** Apply one definitive edit per defect by precedence: (1) user + `LOCKED`, (2) `AGENTS.md`, `manifest.json`, `src/`, `tests/`, sibling `Approved`/`Implemented` proposals, (3) target document goals, (4) simplest deterministic closure. Zero `TBD` or competing options. Append to `Decision Ledger`, set `previous_defect_count = defect_count`, increment `iteration`, and repeat Step 1.

## 4. Output Formats
- **A (`CONVERGED (PASS)`):** (1) `CONVERGED (PASS)` in `N / 5` iterations, (2) Evaluated Scope, (3) Iteration Log (`Iter 1: 4 defects fixed -> Iter 2: 0 defects (Clean)`), (4) Locked Decision Ledger (`DECISION-XX`).
- **B (`HARD ABORT`):** (1) `HARD ABORT: ERR_CONVERGENCE_FAILED (Limit 5/5 reached)`, `HARD ABORT: ERR_OSCILLATION_DETECTED`, or `HARD ABORT: READ_ONLY_IMMUTABLE_PROPOSAL (Finalized proposal cannot be edited in place; create a new NNN-<slug>.md Draft proposal)`, (2) Unresolved Defects (section, lines, pillar, description), (3) Root-Cause Analysis (*Conflicting Axioms*, *Missing Domain Premise*, *Cascade Effect*), (4) Locked Decisions Preserved, (5) Required User Decision (`Option A` vs. `Option B`).
