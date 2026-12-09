# Proposal 017: DevDependency SemVer Pinning and Package Hygiene Guard

- **Status:** Draft
- **Date:** 2026-12-09
- **Scope:** `package.json`, `package-lock.json`, `tests/setup.test.ts`

## 1. Objective
`package.json` currently declares `"obsidian": "latest"` in `devDependencies`. Although `npm ci` honors `package-lock.json`, running `npm install` or updating dependencies can pull a newer Obsidian type definition release that introduces breaking API signatures or types newer than `manifest.json`'s `minAppVersion` (`1.13.2`). This proposal pins `obsidian` to a concrete SemVer range matching `minAppVersion` and adds a static guard in `tests/setup.test.ts` forbidding floating tags (`latest`, `*`, `next`).

## 2. Technical Design

### 2.1. Pin `obsidian` Version (`package.json`, `package-lock.json`)
- Replace `"obsidian": "latest"` with `"obsidian": "^1.13.2"` (matching `manifest.json`'s `minAppVersion`) in `package.json` and refresh `package-lock.json` via `npm install --package-lock-only`.
- Retain the strict zero-runtime-dependencies policy (`devDependencies` strictly limited to `esbuild`, `happy-dom`, `obsidian`, `typescript`, and `vitest`).

### 2.2. Automated Static Guard (`tests/setup.test.ts`)
- Add an assertion in `tests/setup.test.ts` verifying every value in `package.json` `devDependencies` matches a pinned SemVer specifier (`^\^?\d+\.\d+\.\d+$`) and never uses floating dist-tags (`latest`, `next`, `beta`, `*`).
- Verify `package.json` `devDependencies.obsidian` minimum version matches `manifest.json` `minAppVersion` (`1.13.2`).

### 2.3. Compatibility Constraints
- Build-time and test-time change only; produces zero changes to runtime behavior or bundled `main.js`.

## 3. Verification Plan
- `tests/setup.test.ts`:
  - Verifies no `devDependencies` entry uses floating tags (`latest`, `*`).
  - Verifies `devDependencies.obsidian` aligns with `manifest.json` `minAppVersion`.
- Full verification gate: `npm ci`, `npm run typecheck`, `npm test`, and `npm run build` succeed cleanly.

## 4. Implementation Steps
1. Update `devDependencies.obsidian` in `package.json` to `"^1.13.2"` and synchronize `package-lock.json`.
2. Add the pinned SemVer guard assertion to `tests/setup.test.ts`.
3. Run `npm run typecheck`, `npm test`, and `npm run build`.
