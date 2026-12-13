# Code Audit, Hardening, and Optimization Playbooks

Companion reference for [SKILL.md](../SKILL.md). Load on demand during Phases 1, 2, 4, and 6.

---

## 1. Domain Partition Matrix (Phase 1 Parallel Reconnaissance)

Partition large audits into 3 to 5 non-overlapping `research` subagents so no single context exceeds ~25k source tokens:

| Domain Auditor | Default Scope | Core Audit Focus |
| :--- | :--- | :--- |
| **Core & Protocol** | `src/log.ts`, `src/sync/diff.ts`, `src/utilities.ts`, `src/util/`, `src/webdav/` | WebDAV RFC compliance, retry/non-idempotent `MOVE`, `AbortSignal` racing, XML/XXE/origin checks, URL/path/glob/ReDoS safety, redaction leaks, hot-path allocations. |
| **Persistence & Watcher** | `src/sync/{storage,state,history*,watcher}.ts` | FIFO async queues, schema/prototype safety, TOCTOU `stat`/`read`/`mkdir`, retention/folding clock skew, event coalescing, case-collision, quadratic suppression pruning. |
| **Sync Engine** | `src/sync/{engine*,planner,local_fs,transfers,targeted*}.ts` | Planning correctness, custom ignore & `maxFileSizeMB` invariants, ETag pruning/taint checkpoints, moved-dir path remapping, mobile OOM buffers, `O(N^2)` state clones. |
| **Lifecycle & Settings** | `src/main.ts`, `src/settings*.ts`, `src/sync/{active_conflicts,scheduler,coordinator}.ts`, `src/types.ts` | Unload/reload `lifecycleVersion` races, legacy credential migration, conflict TOCTOU & fail-closed trash, timer/listener disposal, duplicate keychain/vault scans. |
| **UI, CSS & Governance** | `src/ui/`, `styles.css`, `scripts/rules/`, `tests/obsidian_linter.test.ts`, `AGENTS.md`, `.agents/skills/` | UI state/focus/scroll/ARIA bugs, live DOM thrashing, CSS scoping/RTL/touch targets, linter false-negatives, always-loaded prompt token bloat and cross-skill duplication. |

---

## 2. Five-Tier Triage & Acceptance Rubric (Phase 2)

| Tier | Category | Mandatory Proof to Accept | Reject Immediately If... |
| :--- | :--- | :--- | :--- |
| **T1** | Verifiable Bug | Exact `[file:line]` + concrete input/sequence causing wrong behavior, crash, race, or data loss. | Behavior is explicitly required by a test or approved/implemented proposal. |
| **T2** | Hardening | Exact `[file:line]` + exploitable security, traversal, OOM, abort-hang, TOCTOU, or leak vector. | Already guarded upstream/downstream with tests covering the boundary. |
| **T3** | Verifiable Efficiency | Exact `[file:line]` + algorithmic (`O(N^2)->O(N)`), allocation, memory peak, I/O, or DOM batch proof. | Micro-optimization with negligible measurable impact that harms clarity. |
| **T4** | Token & Maintenance | Monolith `> 900` LOC with acyclic DAG seam, `>= 15` LOC copy-paste, or verified 0-caller dead code. | Arbitrary file splitting without domain cohesion or introducing circular imports. |
| **T5** | Governance & Ratchet | Exact byte waste in always-loaded prompt files (`AGENTS.md` + skill descriptions) or missing linter check. | Removing normative safety constraints or duplicating checks without stronger semantics. |

---

## 3. Subagent Prompt Templates

### Template A: Read-Only Domain Auditor (`TypeName: "research"`)
```text
Perform an exhaustive, evidence-only technical audit of: <EXPLICIT FILE LIST>.
Read every assigned file completely (range-read files > 800 lines). Enforce `AGENTS.md`, `typescript-standards`, and `css-standards`.

Return ONLY concise, line-cited findings (NO guesses, NO style nitpicks):
1. VERIFIABLE BUGS: `[file:lines]`, concrete trigger/reproduction, root cause, fix.
2. HARDENING OPPORTUNITIES: `[file:lines]`, attack/failure vector, concrete hardening.
3. VERIFIABLE RUNTIME EFFICIENCY: `[file:lines]`, complexity/allocation/memory proof, optimization.
4. TOKEN EFFICIENCY & MAINTAINABILITY: exact cohesive acyclic split seams for files > 900 LOC (with symbol groups and line ranges), duplicated code blocks (both line ranges), dead code, and (if auditing docs/skills) exact byte-level prompt duplication.
```

### Template B: Disjoint-Ownership Refactorer (`TypeName: "self"`)
```text
Execute Wave <N> (<Domain>) with strict ownership.
TOUCH ONLY: <EXPLICIT SOURCE AND TEST FILE LIST>. NEVER run mutating git commands.
Standards: `AGENTS.md`, `typescript-standards` (and `css-standards` if UI/CSS).

Contracts:
- Preserve 100% public API exports (explicit named re-exports only; zero `export * from`).
- Keep every created/edited `.ts` file <= 900 lines with 0 circular runtime imports.
- Honor all verified spec contracts listed below: <EXISTING TEST CONTRACTS>.

Tasks (strict Red -> Green -> Refactor):
1. Verified Bugs & Hardenings: <NUMBERED LIST WITH FILE:LINE + FIX>.
2. Efficiency & Deduplication: <NUMBERED LIST>.
3. Acyclic Split Plan: <TOPOLOGICAL MODULE LIST>.

Verify via: `node scripts/check-rules.mjs --show-advisories && npm run typecheck && npx vitest run <OWNED SUITES>`.
Return: files changed with exact LOC, implemented items, and test summary.
```

---

## 4. Acyclic Decomposition & Mechanical Ratchet Checklist

### Acyclic Module Split Rules (`P-ACYCLIC-DAG`)
1. Extract bottom-up in strict topological order:
   `types/constants` -> `pure domain logic (zero I/O)` -> `focused adapters (I/O, DOM)` -> `thin public facade`.
2. Pass narrow dependency interfaces (`*Deps` / `*Context`) instead of importing the parent facade class.
3. Use `import type` for any upward reference (`verbatimModuleSyntax` erases type imports cleanly).
4. Verify zero runtime cycles with `node scripts/check-rules.mjs --show-advisories` after every split.

### Mechanical Ratchet Candidates (`scripts/rules/` & `tests/obsidian_linter.test.ts`)
Whenever a defect class appears more than once in an audit, encode a permanent automated guard:
- Missing Obsidian linter rules (`commands/*` plugin-name checks, `ui/sentence-case`, `detachLeavesOfType`).
- Substring false-negatives in dead-CSS or banned-API scanners (switch to token-boundary regexes on comment-stripped source).
- Missing mobile `@media (pointer: coarse)` touch-target parity for newly added interactive button classes.
- Unbounded `AGENTS.md` growth or monolith regressions (`ADVISORY_PROD_LINE_LIMIT = 900`).

---

## 5. Before/After Impact Scorecard Template (Phase 6)

```markdown
## Audit & Optimization Impact Scorecard

### 1. Telemetry Delta (`metrics.mjs --compare`)
<PASTE MARKDOWN COMPARISON TABLE>

### 2. Verifiable Bugs Fixed (T1)
- `[file:line]` <Bug summary> -> <Root-cause fix + regression test>

### 3. Security & Reliability Hardenings (T2)
- `[file:line]` <Vector neutralized + test>

### 4. Runtime & Memory Efficiency Wins (T3)
- `[file:line]` <Algorithmic / allocation / peak-heap / DOM improvement>

### 5. Structural, Token & Mechanical Ratchet Wins (T4–T5)
- Monolith splits (`<before>` -> `<after>` advisories, `0` circular imports).
- Governance token reduction (`AGENTS.md` + skill frontmatter fixed per-turn savings).
- New automated guards added to `tests/obsidian_linter.test.ts` / `scripts/rules/`.

### 6. Verification Gate
- `scripts/verify.sh --show-advisories`: <PASS, files scanned, 0 advisories, tests passed/total, bundle size>
- `scripts/verify.sh --eslint`: <0 warnings / 0 errors | Skipped (offline)>
```
