/**
 * Repository file hygiene and AGENTS.md size-budget checks.
 */

import fs from "node:fs";
import path from "node:path";
import { toPosixPath } from "./utils.mjs";

const CRLF_BUFFER = Buffer.from("\r\n");
const GENERATED_FILES = new Set([
    "main.js",
    "main.js.map",
    "release-notes.md"
]);
const MAX_AGENTS_MD_BYTES = 24_000;
const TEXT_EXTENSIONS = new Set([
    ".css",
    ".js",
    ".json",
    ".md",
    ".mjs",
    ".sh",
    ".ts",
    ".yaml",
    ".yml"
]);

export function checkAgentsBudget(rootDir, errors) {
    const agentsPath = path.join(rootDir, "AGENTS.md");
    if (!fs.existsSync(agentsPath)) {
        errors.push("AGENTS.md: missing root agent rules file");
        return;
    }
    const size = fs.statSync(agentsPath).size;
    if (size >= MAX_AGENTS_MD_BYTES) {
        errors.push(
            `AGENTS.md: ${size} bytes exceeds limit (${MAX_AGENTS_MD_BYTES} bytes)`
        );
    }
}

export function checkFileHygiene(rootDir, files, errors) {
    for (const filePath of files) {
        const relativePath = toPosixPath(path.relative(rootDir, filePath));
        const baseName = path.basename(filePath);
        if (GENERATED_FILES.has(baseName)) {
            continue;
        }
        if (!TEXT_EXTENSIONS.has(path.extname(filePath))) {
            continue;
        }
        const raw = fs.readFileSync(filePath);
        if (raw.length === 0) {
            continue;
        }
        if (raw.includes(0x0d)) {
            const label = raw.includes(CRLF_BUFFER) ? "CRLF" : "CR";
            errors.push(`${relativePath}: contains ${label} line endings`);
        }
        if (raw[raw.length - 1] !== 0x0a) {
            errors.push(`${relativePath}: missing trailing EOF newline`);
        } else if (raw.length >= 2 && raw[raw.length - 2] === 0x0a) {
            errors.push(`${relativePath}: multiple trailing EOF newlines`);
        }
        const lines = raw.toString("utf8").split("\n");
        for (let i = 0; i < lines.length; i += 1) {
            const rawLine = lines[i];
            const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
            if (line.endsWith(" ") || line.endsWith("\t")) {
                errors.push(`${relativePath}:${i + 1}: trailing whitespace`);
            }
        }
    }
}
