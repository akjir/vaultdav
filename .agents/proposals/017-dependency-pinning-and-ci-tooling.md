# Proposal 017: DevDependency SemVer Pinning and Package Hygiene Guard

- **Status:** Implemented
- **Date:** 2026-12-09
- **Scope:** `package.json`, `package-lock.json`, `tests/setup.test.ts`

## 1. Objective
`package.json` currently declares `"obsidian": "latest"` in `devDependencies`. Using a floating dist-tag removes the major-version upper bound (`<2.0.0`) and decouples the declared minimum API floor from `manifest.json`'s `minAppVersion` (`1.13.2`), allowing `npm install` or dependency updates to resolve breaking major releases. Although `obsidian@1.13.2` was never published on npm (`package-lock.json` locks `1.14.4`, the earliest published release providing `@since 1.13.2` `SettingSecretControl` types), replacing `"latest"` with `"^1.13.2"` matches the caret-range convention of all other `devDependencies`, enforces the `>=1.13.2 <2.0.0` SemVer boundary while keeping `package-lock.json` locked at `1.14.4`, and pairs with a static guard in `tests/setup.test.ts` forbidding floating dist-tags and non-pinned specifiers.

## 2. Technical Design

### 2.1. Pin `obsidian` Version (`package.json`, `package-lock.json`)
- Replace `"obsidian": "latest"` with `"obsidian": "^1.13.2"` in `package.json` (preserving alphabetical key order and 4-space JSON indentation).
- Synchronize `package-lock.json` via `npm install --package-lock-only --no-audit --no-fund` so that:
  - `packages[""].devDependencies.obsidian` updates from `"latest"` to `"^1.13.2"`.
  - `packages["node_modules/obsidian"].version` remains locked at `"1.14.4"` (which satisfies `^1.13.2`) with zero unintended upgrades to any other locked dependency.
  - `package-lock.json` preserves 4-space indentation, LF line endings, and a single trailing EOF newline.
- Retain the strict zero-runtime-dependencies policy (`package.json` must never define `dependencies`, `peerDependencies`, or `optionalDependencies`; `devDependencies` strictly limited to `esbuild`, `happy-dom`, `obsidian`, `typescript`, and `vitest`).

### 2.2. Automated Static Guard (`tests/setup.test.ts`)
- Define `PINNED_SEMVER_SPECIFIER_REGEX: RegExp = /^\^?\d+\.\d+\.\d+$/;` at module top-level (alphabetically ordered alongside `SEMVER_REGEX`, complying with `AGENTS.md` top-level `UPPER_SNAKE_CASE` regex rules).
- Define two alphabetically sorted pure helpers at module scope in `tests/setup.test.ts` (strict TypeScript with `noUncheckedIndexedAccess` and `Number.isSafeInteger` numeric guards, zero `any`):
  - `parseSemVerTuple(version: string): readonly [number, number, number] | null`: returns `null` unless `SEMVER_REGEX.test(version)` passes and all three parsed segments are non-negative safe integers.
  - `satisfiesPinnedSpecifier(lockedVersion: string, specifier: string): boolean`: returns `false` unless `PINNED_SEMVER_SPECIFIER_REGEX.test(specifier)` and `SEMVER_REGEX.test(lockedVersion)` pass. For exact pins (`X.Y.Z`), requires `lockedVersion === specifier`. For caret ranges (`^X.Y.Z`), parses both tuples via `parseSemVerTuple` and enforces npm SemVer caret semantics:
    - `minMajor > 0`: `lockedMajor === minMajor` and `(lockedMinor > minMinor || (lockedMinor === minMinor && lockedPatch >= minPatch))`.
    - `minMajor === 0 && minMinor > 0`: `lockedMajor === 0 && lockedMinor === minMinor && lockedPatch >= minPatch`.
    - `minMajor === 0 && minMinor === 0`: `lockedMajor === 0 && lockedMinor === 0 && lockedPatch === minPatch`.
- Extend the metadata test in `tests/setup.test.ts` to assert:
  - Every `[pkg, specifier]` entry in `Object.entries(packageJson.devDependencies)` matches `PINNED_SEMVER_SPECIFIER_REGEX` (rejecting floating dist-tags such as `latest`, `next`, `beta`, `*`, range operators such as `~` or `>=`, wildcards such as `1.x`, prerelease tags such as `^1.13.2-beta.1`, and empty or whitespace-padded strings).
  - `packageLockJson.packages[""].devDependencies` deeply equals `packageJson.devDependencies`.
  - For every `pkg` in `packageJson.devDependencies`, `packageLockJson.packages["node_modules/" + pkg]?.version` is defined, matches `SEMVER_REGEX`, and satisfies `satisfiesPinnedSpecifier(lockedVersion, specifier)`.
  - The base version of `packageJson.devDependencies.obsidian` (derived without an inline regex via `specifier.startsWith("^") ? specifier.slice(1) : specifier`) equals `manifestJson.minAppVersion` (`"1.13.2"`).
- Add a unit test in `tests/setup.test.ts` exercising `PINNED_SEMVER_SPECIFIER_REGEX` and `satisfiesPinnedSpecifier` against valid pins/ranges and negative/boundary inputs.

### 2.3. Compatibility Constraints
- Build-time and test-time change only; produces zero changes to runtime code (`src/`), bundled `main.js`, `isDesktopOnly: false` mobile/iOS compatibility, `manifest.json`, `versions.json`, `README.md`, `AGENTS.md`, or `CHANGELOG.md`.
- Preserves full `eslint-plugin-obsidianmd` compliance on `package.json`.

## 3. Verification Plan
- `tests/setup.test.ts`:
  - Positive metadata checks: every `package.json` `devDependencies` entry matches `PINNED_SEMVER_SPECIFIER_REGEX`; `package-lock.json` `packages[""].devDependencies` equals `package.json` `devDependencies`; every locked `node_modules/<pkg>` version in `package-lock.json` satisfies its declared specifier; `devDependencies.obsidian` base version equals `manifest.json` `minAppVersion` (`1.13.2`) and locked `node_modules/obsidian` (`1.14.4`) satisfies `^1.13.2`.
  - Negative and boundary unit tests: verifies `PINNED_SEMVER_SPECIFIER_REGEX` and `satisfiesPinnedSpecifier` reject floating tags (`latest`, `next`, `beta`, `*`), non-pinned or prerelease specifiers (`~1.13.2`, `>=1.13.2`, `1.x`, `^1.13.2-beta.1`, `""`, `" ^1.13.2 "`), below-floor locked versions (`1.13.1` vs `^1.13.2`), major/minor-overflow locked versions (`2.0.0` vs `^1.13.2`, `0.26.0` vs `^0.25.0`, `0.0.2` vs `^0.0.1`), exact-pin mismatches (`1.14.4` vs `1.13.2`), and malformed versions (`1.13`, `NaN.0.0`), while accepting valid pins and caret ranges (`^1.13.2` with `1.14.4`, `^0.25.0` with `0.25.12`, `^0.0.1` with `0.0.1`, `1.14.4` with `1.14.4`).
- Lockfile diff and install verification: confirm `git diff package-lock.json` changes only `packages[""].devDependencies.obsidian` (keeping `node_modules/obsidian` at `1.14.4` with 4-space LF formatting), and run `npm ci` (matching `.github/workflows/ci.yml`, or `npm ci --offline` when offline with warm cache).
- Full verification gate: run `scripts/verify.sh` (`node scripts/check-rules.mjs`, `npm run typecheck`, `npm test`, and `npm run build`), plus `scripts/verify.sh --eslint` when network access is available.

## 4. Implementation Steps
1. Update `tests/setup.test.ts` to add `PINNED_SEMVER_SPECIFIER_REGEX`, the alphabetically sorted `parseSemVerTuple` and `satisfiesPinnedSpecifier` helpers, the `package.json` / `package-lock.json` / `manifest.json` SemVer pinning assertions, and the negative/boundary unit tests (confirming failure while `package.json` declares `"obsidian": "latest"`).
2. Update `devDependencies.obsidian` in `package.json` to `"^1.13.2"` and synchronize `package-lock.json` via `npm install --package-lock-only --no-audit --no-fund`, verifying that only `packages[""].devDependencies.obsidian` changes and `node_modules/obsidian` stays locked at `"1.14.4"`.
3. Run `scripts/verify.sh` (plus `npm ci` and `scripts/verify.sh --eslint` when network/cache access allows) and verify zero errors or warnings.
