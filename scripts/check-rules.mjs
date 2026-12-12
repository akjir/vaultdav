#!/usr/bin/env node

/**
 * Automated VaultDAV hygiene, dependency boundary, acyclic import DAG,
 * CSS scoping, and proposal structure checker.
 *
 * Uses Node.js built-ins only (zero external dependencies).
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkCssRules } from "./rules/css.mjs";
import { checkAgentsBudget, checkFileHygiene } from "./rules/hygiene.mjs";
import { checkProposalHygiene } from "./rules/proposals.mjs";
import { checkMjsRules, checkTypeScriptRules } from "./rules/typescript.mjs";
import { iterWorkspaceFiles } from "./rules/utils.mjs";

const DEFAULT_ROOT = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    ".."
);

function main() {
    let options = { rootDir: DEFAULT_ROOT, showAdvisories: false };
    try {
        options = parseCliArgs(process.argv.slice(2));
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(message);
        return 2;
    }

    const files = iterWorkspaceFiles(options.rootDir);
    const errors = [];
    const advisories = [];

    checkAgentsBudget(options.rootDir, errors);
    checkFileHygiene(options.rootDir, files, errors);
    checkMjsRules(options.rootDir, files, errors, advisories);
    checkProposalHygiene(options.rootDir, files, errors);
    checkTypeScriptRules(options.rootDir, files, errors, advisories);
    checkCssRules(options.rootDir, errors);

    if (options.showAdvisories && advisories.length > 0) {
        console.log(`Advisories (${advisories.length}):`);
        for (const item of advisories) {
            console.log(`  [advisory] ${item}`);
        }
    }

    if (errors.length > 0) {
        console.error(`Rule check failed with ${errors.length} error(s):`);
        for (const item of errors) {
            console.error(`  [error] ${item}`);
        }
        return 1;
    }

    console.log(
        `Rule check passed (${files.length} files scanned, ${advisories.length} size advisories).`
    );
    return 0;
}

function parseCliArgs(argv) {
    let rootDir = DEFAULT_ROOT;
    let showAdvisories = false;

    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === "--show-advisories") {
            showAdvisories = true;
        } else if (arg === "--root") {
            const value = argv[i + 1];
            if (value === undefined || value.trim() === "") {
                throw new Error("Missing path argument for --root");
            }
            rootDir = path.resolve(value);
            i += 1;
        } else {
            throw new Error(`Unknown argument: ${arg}`);
        }
    }

    return { rootDir, showAdvisories };
}

process.exit(main());
