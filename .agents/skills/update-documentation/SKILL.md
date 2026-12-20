---
name: update-documentation
description: Sync README.md, AGENTS.md, manifest.json, and versions.json with codebase.
---

# Update Documentation Workflow

Keep documentation and metadata files strictly aligned with `src/`. Avoid redundant prose across files.

## 1. Trigger Matrix
Check which files require updates based on the code change:
- **Architecture, file names, scripts, or module responsibilities changed:** Update `AGENTS.md` (Architecture & Naming section). Keep `AGENTS.md` well below `24,000` bytes.
- **Settings (`src/settings*.ts`), commands (`src/main.ts`), conflict strategies, or exclusions changed:** Update `README.md`.
- **Minimum Obsidian API version or plugin metadata changed:** Update `manifest.json` and `versions.json`.

## 2. Content Rules
- **`README.md`:** Include only factual setup instructions (Nextcloud App Password generation, WebDAV URL format `https://<domain>/remote.php/dav/files/<user>/<remote-base-dir>/`), available commands, settings table (using the exact Sentence case labels and bounds from `src/settings_definitions.ts` and `src/settings_schema.ts`), sync behavior (referencing dynamic `<config-dir>` exclusions, not hardcoded `.obsidian`), compatibility & privacy disclosures (Desktop/Android/iOS support, Apple iOS self-signed TLS certificate blocking, HTTPS-only communication without telemetry), and build commands.
- **`AGENTS.md`:** Keep token-efficient. Update only the affected bullet points.
- **`manifest.json` & `versions.json`:** Format with 4 spaces, enforce `AGENTS.md` `validate-manifest` rules (`isDesktopOnly: false`, HTTPS `authorUrl` not pointing to `obsidian.md`), and keep `package.json` `description` aligned.

## 3. Verification
1. Verify that every setting in `VaultDavSettings` (`src/types.ts`) and its exact Sentence case label and limits in `src/settings_definitions.ts` / `src/settings_schema.ts` match `README.md`.
2. Verify that every file in `src/` and `scripts/` is accurately listed in `AGENTS.md` and `AGENTS.md` remains below `24,000` bytes.
3. Run `/verify-proposal <filepath>` (`proposal-verification-loop`) on `Draft` proposals or normative documentation updates before finalizing.
4. Run `scripts/verify.sh` to verify hygiene, `manifest.json`, `versions.json`, `tests/setup.test.ts`, and `tests/obsidian_linter.test.ts`.
5. Do not commit changes unless explicitly instructed.
