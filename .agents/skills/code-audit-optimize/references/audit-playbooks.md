# Code Audit, Hardening, and Optimization Playbooks

Companion reference for [SKILL.md](../SKILL.md). Load on demand during Phases 1, 2, 4, and 6.

---

## 1. Domain Partition Matrix (Phase 1 Parallel Reconnaissance)

Partition large audits into 3 to 6 non-overlapping `research` subagents so no single context exceeds ~25k source tokens (split any domain over ~4,000 LOC or 8 source files):

| Domain Auditor | Default Scope | Core Audit Focus |
| :--- | :--- | :--- |
| **Core & Protocol** | `src/log.ts`, `src/sync/diff.ts`, `src/utilities.ts`, `src/util/`, `src/webdav/` | WebDAV RFC compliance, weak ETags, retry/non-idempotent `MOVE`, `AbortSignal` racing, XML/XXE/origin checks, URL/path/glob/ReDoS safety, redaction leaks, hot-path allocations. |
| **Persistence & Watcher** | `src/sync/{storage,state,history*,watcher*}.ts` | FIFO async queues, atomic write-before-mutate, schema/prototype safety, TOCTOU `stat`/`read`/`mkdir`, retention/folding clock skew, event coalescing, case-collision, suppression pruning. |
| **Sync Engine Core & Planning** | `src/sync/{engine*,etag_pruner,planner,local_fs,transfers,conflicts}.ts` | 3-way planning, custom ignore & `maxFileSizeMB`, ETag pruning/taint checkpoints, local walker/NFD/trash, concurrency budget & mobile OOM buffers, conflict TOCTOU & collision probing. |
| **Sync Engine Execution & Targeted** | `src/sync/{plan_*,targeted*}.ts` | Phased execution, local/remote casing resolution, moved-dir path remapping, case-only & degraded directory renames, `If-Match` weak-ETag handling, `O(N^2)` state scans. |
| **Lifecycle & Settings** | `src/main.ts`, `src/settings*.ts`, `src/sync/{active_conflict*,scheduler,coordinator*}.ts`, `src/types.ts` | Unload/reload `lifecycleVersion` races, legacy credential migration, active-conflict TOCTOU & fail-closed trash, timer/listener disposal, duplicate keychain/vault scans. |
| **UI, CSS & Governance** | `src/ui/`, `styles.css`, `scripts/rules/`, `tests/obsidian_linter.test.ts`, `AGENTS.md`, `.agents/skills/` | UI state/focus/scroll/ARIA bugs, live DOM thrashing, CSS scoping/RTL/touch targets, linter/rule false negatives, always-loaded prompt token bloat and cross-skill duplication. |

---

## 2. Five-Tier Triage & Mock/Test-Contract Checklist (Phase 2)

| Tier | Category | Mandatory Proof to Accept | Reject Immediately If... |
| :--- | :--- | :--- | :--- |
| **T1** | Verifiable Bug | Exact `[file:line]` + concrete input/sequence causing wrong behavior, crash, race, or data loss. | Behavior is explicitly required by a test or approved/implemented proposal. |
| **T2** | Hardening | Exact `[file:line]` + exploitable security, traversal, OOM, abort-hang, TOCTOU, or leak vector. | Already guarded upstream/downstream with tests covering the boundary. |
| **T3** | Verifiable Efficiency | Exact `[file:line]` + algorithmic (`O(N^2)->O(N)`), allocation, memory peak, I/O, or DOM batch proof. | Micro-optimization with negligible measurable impact that harms clarity. |
| **T4** | Token & Maintenance | Monolith `> 900` LOC (or cliff file `820–900` LOC receiving `T1`/`T2` edits) with acyclic DAG seam, `>= 15` LOC copy-paste, or verified 0-caller dead code. | Arbitrary file splitting without domain cohesion or introducing circular imports. |
| **T5** | Governance & Ratchet | Exact byte waste in always-loaded prompt files (`AGENTS.md` + skill descriptions) or missing linter check. | Removing normative safety constraints or duplicating checks without stronger semantics. |

### Mock & Test-Contract Pre-Flight Checklist (Before Dispatching Waves)
1. **Strict shape assertions (`toEqual`):** When adding optional fields to shared types (`RemoteItem`, `DownloadedFile`), attach them conditionally only when non-default so existing `toEqual` fixtures stay intact.
2. **Spy argument counts (`toHaveBeenCalledWith`):** When adding optional trailing parameters to public/mocked methods, omit trailing default arguments at call sites so existing N-arg spy assertions do not break.
3. **Permissive test mocks:** Check mock `adapter.stat`, `adapter.exists`, and HTTP `206` fixtures before adding new pre-write/header guards (`assertParentFolderNotFile`, disk collision probes, required `Content-Range`).
4. **`tests/obsidian_mock.ts` lifecycle:** `Component.addChild(child)` only calls `child.load()` when the parent is loaded; call `child.load()` before `addChild(child)` when tests invoke `onOpen()` without `load()`.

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
4. TOKEN EFFICIENCY & MAINTAINABILITY: exact cohesive acyclic split seams for files > 900 LOC (or cliff files >= 820 LOC receiving edits, with symbol groups and line ranges), duplicated code blocks (both line ranges), dead code, and (if auditing docs/skills) exact byte-level prompt duplication.
```

### Template B: Disjoint-Ownership Refactorer (`TypeName: "self"`)
```text
Execute Wave <N> (<Domain>) with strict ownership.
TOUCH ONLY: <EXPLICIT SOURCE AND TEST FILE LIST>. NEVER run mutating git commands.
Standards: `AGENTS.md`, `typescript-standards` (and `css-standards` if UI/CSS).

Upstream Exported API Delta (verified from completed waves):
- <EXACT EXPORTED SIGNATURES AND MODULE PATHS>

Contracts:
- Preserve 100% public API exports (explicit named re-exports only; zero `export * from`).
- Keep every created/edited `.ts` file <= 900 lines (prefer <= 820 for edited cliff files) with 0 circular runtime imports.
- Honor all verified spec contracts listed below: <EXISTING TEST CONTRACTS>.

Tasks (strict Red -> Green -> Refactor):
1. Verified Bugs & Hardenings: <NUMBERED LIST WITH FILE:LINE + FIX>.
2. Efficiency & Deduplication: <NUMBERED LIST>.
3. Acyclic Split Plan: <TOPOLOGICAL MODULE LIST>.

Verify via: `node scripts/check-rules.mjs --show-advisories && npx vitest run <OWNED SUITES>` (and `npm run typecheck`, ignoring transient diagnostics outside owned files if a sibling wave is running in parallel; coordinator runs repo-wide `npm run typecheck` at wave boundaries).
Return: files changed with exact LOC, **Exported API Delta** (exact new/changed exported signatures for downstream waves), implemented items, and test summary.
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
- Missing Obsidian linter rules (`commands/*` plugin-name checks, `ui/sentence-case`, `detachLeavesOfType`, `prefer-active-doc`, `no-tfile-tfolder-cast`).
- Lexer or regex false negatives in comment stripping, multiline sinks, nested CSS, or dead-CSS scanners.
- Missing mobile `@media (pointer: coarse)` touch-target parity, RTL logical properties, `-webkit-user-select` pairing, or `prefers-reduced-motion` guards.
- Unbounded `AGENTS.md` growth or monolith regressions (`ADVISORY_PROD_LINE_LIMIT = 900`).
- **Self-hosting rule for `scripts/rules/*.mjs`:** `checkMjsRules` scans `scripts/rules/*.mjs` itself, so new `.mjs` syntax bans (such as lookbehind checks) must avoid self-matching literals inside rule files; centralize static checks in `scripts/rules/` paired with negative fixture tests in `tests/check_rules.test.ts` rather than drifting duplicates in `tests/obsidian_linter.test.ts`.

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
- Monolith / cliff splits (`<before>` -> `<after>` advisories and cliff files, `0` circular imports).
- Governance token reduction (`AGENTS.md` + skill frontmatter fixed per-turn savings + total `.agents/skills/` delta).
- New automated guards added to `scripts/rules/` / `tests/obsidian_linter.test.ts`.

### 6. Verification Gate
- `scripts/verify.sh --show-advisories`: <PASS, files scanned, 0 advisories, tests passed/total, bundle size>
- `scripts/verify.sh --eslint`: <0 warnings / 0 errors | Skipped (offline)>
```
