#!/usr/bin/env node

/**
 * Automated VaultDAV hygiene, dependency boundary, acyclic import DAG,
 * CSS scoping, and proposal structure checker.
 *
 * Uses Node.js built-ins only (zero external dependencies).
 */

import fs from "node:fs";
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

export function runRuleChecks(rootDir = DEFAULT_ROOT, options = {}) {
    const resolvedRoot = path.resolve(rootDir);
    const files = iterWorkspaceFiles(resolvedRoot);
    const errors = [];
    const advisories = [];

    checkAgentsBudget(resolvedRoot, errors);
    checkFileHygiene(resolvedRoot, files, errors);
    checkMjsRules(resolvedRoot, files, errors, advisories);
    checkProposalHygiene(resolvedRoot, files, errors);
    checkTypeScriptRules(resolvedRoot, files, errors, advisories);
    checkCssRules(resolvedRoot, errors);

    return {
        advisories,
        errors,
        exitCode: errors.length > 0 ? 1 : 0,
        filesScanned: files.length,
        showAdvisories: options.showAdvisories === true
    };
}

function isDirectExecution() {
    const argvPath = process.argv[1];
    if (argvPath === undefined || argvPath === "") {
        return false;
    }
    const selfPath = fileURLToPath(import.meta.url);
    const invokedPath = path.resolve(argvPath);
    try {
        return fs.realpathSync(selfPath) === fs.realpathSync(invokedPath);
    } catch {
        return path.resolve(selfPath) === invokedPath;
    }
}

function main() {
    let options = { rootDir: DEFAULT_ROOT, showAdvisories: false };
    try {
        options = parseCliArgs(process.argv.slice(2));
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(message);
        return 2;
    }

    const result = runRuleChecks(options.rootDir, {
        showAdvisories: options.showAdvisories
    });

    if (options.showAdvisories && result.advisories.length > 0) {
        console.log(`Advisories (${result.advisories.length}):`);
        for (const item of result.advisories) {
            console.log(`  [advisory] ${item}`);
        }
    }

    if (result.errors.length > 0) {
        console.error(
            `Rule check failed with ${result.errors.length} error(s):`
        );
        for (const item of result.errors) {
            console.error(`  [error] ${item}`);
        }
        return 1;
    }

    console.log(
        `Rule check passed (${result.filesScanned} files scanned, ${result.advisories.length} size advisories).`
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

if (isDirectExecution()) {
    process.exit(main());
}
