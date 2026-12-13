---
name: code-audit-optimize
description: Evidence-driven multi-domain audit, hardening, efficiency, and token optimization workflow (`/audit-optimize [scope] [--report-only]`).
---

# Code Audit, Hardening, and Optimization Strategy (`/audit-optimize`)

Execute this 6-phase, telemetry-backed workflow to find and fix verifiable bugs, harden security and lifecycle boundaries, prove runtime/memory efficiency wins, decompose monoliths for token and maintenance efficiency, and prevent regressions through mechanical rules.

Load [references/audit-playbooks.md](references/audit-playbooks.md) on demand for the domain partition matrix, 5-tier triage rubric, subagent prompt templates, DAG decomposition rules, and Before/After Impact Scorecard template. Compose existing VaultDAV skills (`typescript-standards`, `css-standards`, `vaultdav-dev-workflow`, `red`, `update-documentation`) without duplicating their rules.

## 1. Hard Invariants & Anti-Oscillation Circuit Breakers
1. **Evidence-Only Bar:** Every bug, hardening, efficiency, or token finding MUST cite exact `[file:line]`, concrete trigger/input or complexity proof, and expected outcome. Reject speculative claims, unproven micro-optimizations, and style churn.
2. **Contract Verification Before Edits:** Verify every candidate finding against existing unit tests and implemented proposals BEFORE modifying code. Never "fix" intentional, test-backed specification contracts.
3. **Pragmatic Boundary:** Never trade data integrity, `P-PATH-SAFETY`, `P-SECRET-HYGIENE`, `P-ABORT-SAFE`, `isDesktopOnly: false` compatibility, public API stability, or `P-VERTICAL-CLARITY` for micro-obfuscation or token shaving.
4. **Thin Coordinator & Isolated Reconnaissance:** On multi-module scopes (`> 3` files or `> 1,500` LOC), keep coordinator context thin by fanning out parallel read-only `research` subagents by domain.
5. **Bounded Non-Oscillating Passes:** Run at most ONE structural optimization pass per module per invocation. If Phase 2 yields `0` verified actionable findings, declare the target **"CLEAN"** and stop immediately.
6. **Zero-Mutation Git Rule:** Never commit or push unless the user explicitly instructs `/commit` or asks for a commit.

## 2. Six-Phase Execution Strategy

### Phase 0: Baseline Telemetry & Green Gate
1. Run baseline telemetry via [metrics.mjs](scripts/metrics.mjs):
   `node .agents/skills/code-audit-optimize/scripts/metrics.mjs --save <scratch>/audit-baseline.json`
2. Run `scripts/verify.sh --show-advisories` to establish a passing baseline (test count, rule advisories, bundle size). Abort if pre-existing failures are unrelated unless the user asks to repair them.

### Phase 1: Parallel Read-Only Domain Reconnaissance
1. Partition the target scope into 3–6 non-overlapping domains per `references/audit-playbooks.md` Section 1 (splitting any domain over ~4,000 LOC or 8 files so each context stays under ~25k source tokens).
2. Launch parallel `invoke_subagent(TypeName="research", ...)` auditors using Template A in `references/audit-playbooks.md`. For single-file scopes, inspect directly.

### Phase 2: Zero-Trust Triage & Wave Planning
1. Directly verify each high-impact `[file:line]` citation against source, proposals, and the Mock & Test-Contract Checklist (`references/audit-playbooks.md` Section 2) to eliminate false positives or spec-contract conflicts.
2. Rank verified findings across the 5-Tier Priority Matrix (`T1` Bugs -> `T2` Hardening -> `T3` Measurable Efficiency -> `T4` Acyclic Decomposition & Deduplication -> `T5` Prompt/Token Hygiene & Mechanical Ratchet).
3. If `--report-only` is set (or `0` verified findings exist), output the prioritized report and stop cleanly.
4. Plan dependency-ordered execution waves (`types` -> leaf core -> protocol -> persistence/watcher -> engine -> lifecycle/settings -> UI/CSS -> linter/docs), including proactive splits for cliff files (`820–900` LOC) scheduled for `T1`/`T2` edits. Lock shared `src/types.ts` interface changes BEFORE fanning out disjoint-ownership remediation waves.

### Phase 3: Dependency-Ordered TDD Remediation (Bugs, Hardening & Efficiency)
1. For each wave, write failing reproduction/regression tests FIRST (`P-TDD-FIRST`), verify RED, implement minimal modular fixes/hardenings/optimizations, and verify GREEN via `node scripts/check-rules.mjs --show-advisories` + targeted `npx vitest run <suite>`.
2. Combine fixes, efficiency improvements, and domain decomposition per module wave so each file is rewritten once cleanly rather than churned across multiple passes.
3. Disjoint-ownership parallel `self` subagents are allowed ONLY across strictly non-overlapping file sets after shared interfaces are frozen. Parallel workers scope typecheck/tests to owned files (ignoring transient sibling-wave edits) and return an exact **Exported API Delta**; the coordinator runs repo-wide `npm run typecheck` at wave boundaries and pastes verified upstream signatures into downstream wave prompts.

### Phase 4: Acyclic Decomposition & Deduplication (Token + Maintenance Efficiency)
1. Decompose any production `.ts` file exceeding `900` lines (`ADVISORY_PROD_LINE_LIMIT`) — and proactively split cliff files (`820–900` LOC) receiving `T1`/`T2` additions — along cohesive domain seams (leaf helpers -> pure logic -> I/O adapters -> thin facade).
2. Enforce `0` circular runtime imports (`node scripts/check-rules.mjs`), zero `export * from` barrels, and 100% explicit named re-export preservation for external callers and test spies.
3. Unify copy-pasted blocks (`>= 15` repeated lines or duplicated parsers/formatters/sanitizers) and delete verified dead code and dead CSS selectors in the same wave.

### Phase 5: Mechanical Ratchet & Context-Token Hygiene
1. Convert every recurring defect class found in Phases 1–3 into an automated guard in `scripts/rules/*.mjs` or `tests/obsidian_linter.test.ts` (paired with negative tests in `tests/check_rules.test.ts`).
2. Optimize always-loaded governance context (`AGENTS.md` well below `24,000` bytes; concise 1-sentence skill frontmatter descriptions; zero cross-skill copy-paste; progressive disclosure via `references/`).
3. Update `AGENTS.md` Architecture & Naming (`update-documentation`) and `CHANGELOG.md` (`## [Unreleased]` per `vaultdav-dev-workflow`).

### Phase 6: Telemetry Diff, Full Gate & Impact Scorecard
1. Run full `scripts/verify.sh --show-advisories` (plus `scripts/verify.sh --eslint` when online; report `Skipped (offline)` only if isolated npm install fails due to network unavailability).
2. Run `node .agents/skills/code-audit-optimize/scripts/metrics.mjs --compare <scratch>/audit-baseline.json`.
3. Present the **Before/After Impact Scorecard** (`references/audit-playbooks.md` Section 5): verified bugs fixed, hardenings applied, runtime efficiency wins, mechanical checks added, and exact Before vs After telemetry deltas.
