#!/usr/bin/env node

/**
 * Deterministic codebase telemetry and before/after delta reporter for
 * the code-audit-optimize workflow. Uses Node.js built-ins only.
 *
 * Usage:
 *   node .agents/skills/code-audit-optimize/scripts/metrics.mjs
 *   node .agents/skills/code-audit-optimize/scripts/metrics.mjs --json
 *   node .agents/skills/code-audit-optimize/scripts/metrics.mjs --save <file.json>
 *   node .agents/skills/code-audit-optimize/scripts/metrics.mjs --compare <baseline.json>
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ADVISORY_LINE_LIMIT = 900;
const CLIFF_LINE_THRESHOLD = 820;
const DEFAULT_ROOT = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../../.."
);
const DESCRIPTION_LINE_REGEX = /^description:\s*(.*)$/;
const FRONTMATTER_REGEX = /^---\n([\s\S]*?)\n---/;
const SKIP_DIRS = new Set([
    ".git",
    "build",
    "coverage",
    "dist",
    "node_modules"
]);

function collectFiles(rootDir, relativeSubdir, extFilter) {
    const startDir = path.join(rootDir, relativeSubdir);
    if (!fs.existsSync(startDir)) {
        return [];
    }
    const results = [];
    const stack = [startDir];

    while (stack.length > 0) {
        const currentDir = stack.pop();
        const entries = fs.readdirSync(currentDir, { withFileTypes: true });
        entries.sort((left, right) => left.name.localeCompare(right.name));
        for (const entry of entries) {
            if (entry.isSymbolicLink()) {
                continue;
            }
            const fullPath = path.join(currentDir, entry.name);
            if (entry.isDirectory()) {
                if (!SKIP_DIRS.has(entry.name)) {
                    stack.push(fullPath);
                }
            } else if (
                entry.isFile() &&
                (extFilter === "" || path.extname(entry.name) === extFilter)
            ) {
                results.push(fullPath);
            }
        }
    }

    results.sort((left, right) => left.localeCompare(right));
    return results;
}

function collectMetrics(rootDir) {
    const srcFiles = collectFiles(rootDir, "src", ".ts").map((filePath) => {
        const raw = fs.readFileSync(filePath, "utf8");
        const bytes = Buffer.byteLength(raw, "utf8");
        const lines = countLines(raw);
        return {
            bytes,
            lines,
            path: toPosixPath(path.relative(rootDir, filePath)),
            tokens: estimateTokens(bytes)
        };
    });

    const srcTotalBytes = srcFiles.reduce((acc, item) => acc + item.bytes, 0);
    const srcTotalLines = srcFiles.reduce((acc, item) => acc + item.lines, 0);
    const advisories = srcFiles.filter(
        (item) => item.lines > ADVISORY_LINE_LIMIT
    );
    const sortedByLines = [...srcFiles].sort(
        (left, right) => right.lines - left.lines
    );
    const cliffFiles = sortedByLines.filter(
        (item) =>
            item.lines >= CLIFF_LINE_THRESHOLD &&
            item.lines <= ADVISORY_LINE_LIMIT
    );
    const ascLines = srcFiles
        .map((item) => item.lines)
        .sort((left, right) => left - right);
    const srcMedianLines = computePercentile(ascLines, 50);
    const srcP90Lines = computePercentile(ascLines, 90);
    const maxSrcFile = sortedByLines[0] ?? {
        bytes: 0,
        lines: 0,
        path: "",
        tokens: 0
    };

    const stylesStats = readOptionalFileStats(rootDir, "styles.css");
    const bundleStats = readOptionalFileStats(rootDir, "main.js");
    const agentsStats = readOptionalFileStats(rootDir, "AGENTS.md");

    const skillMdFiles = collectFiles(rootDir, ".agents/skills", ".md");
    let skillsTotalBytes = 0;
    let skillFrontmatterDescBytes = 0;
    let skillCount = 0;
    for (const filePath of skillMdFiles) {
        const raw = fs.readFileSync(filePath, "utf8");
        skillsTotalBytes += Buffer.byteLength(raw, "utf8");
        if (path.basename(filePath) === "SKILL.md") {
            skillCount += 1;
            skillFrontmatterDescBytes += extractFrontmatterDescriptionBytes(raw);
        }
    }

    const fixedPromptBytes = agentsStats.bytes + skillFrontmatterDescBytes;

    return {
        agentsBytes: agentsStats.bytes,
        agentsTokens: estimateTokens(agentsStats.bytes),
        bundleBytes: bundleStats.bytes,
        cliffFileCount: cliffFiles.length,
        cliffFiles: cliffFiles.map((item) => ({
            lines: item.lines,
            path: item.path
        })),
        fixedPromptBytes,
        fixedPromptTokens: estimateTokens(fixedPromptBytes),
        maxSrcFile,
        monolithAdvisoryCount: advisories.length,
        monolithAdvisories: advisories.map((item) => ({
            lines: item.lines,
            path: item.path
        })),
        skillCount,
        skillFrontmatterDescBytes,
        skillsTotalBytes,
        srcFileCount: srcFiles.length,
        srcMedianLines,
        srcP90Lines,
        srcTotalBytes,
        srcTotalLines,
        srcTotalTokens: estimateTokens(srcTotalBytes),
        stylesBytes: stylesStats.bytes,
        stylesLines: stylesStats.lines,
        topSrcFiles: sortedByLines.slice(0, 5)
    };
}

function computePercentile(sortedAsc, percentile) {
    if (sortedAsc.length === 0) {
        return 0;
    }
    const rank = Math.ceil((percentile / 100) * sortedAsc.length) - 1;
    const clampedIndex = Math.max(0, Math.min(sortedAsc.length - 1, rank));
    return sortedAsc[clampedIndex] ?? 0;
}

function countLines(text) {
    if (text === "") {
        return 0;
    }
    const normalized = text.endsWith("\n") ? text.slice(0, -1) : text;
    return normalized.split("\n").length;
}

function estimateTokens(bytes) {
    return Math.ceil(bytes / 4);
}

function extractFrontmatterDescriptionBytes(raw) {
    const match = FRONTMATTER_REGEX.exec(raw);
    if (match === null) {
        return 0;
    }
    const block = match[1] ?? "";
    const lines = block.split("\n");
    let collecting = false;
    const collected = [];

    for (const line of lines) {
        if (!collecting) {
            const descMatch = DESCRIPTION_LINE_REGEX.exec(line);
            if (descMatch !== null) {
                const value = (descMatch[1] ?? "").trim();
                if (value === ">" || value === ">-" || value === "|") {
                    collecting = true;
                } else {
                    return Buffer.byteLength(value, "utf8");
                }
            }
        } else if (line.startsWith("  ") || line.startsWith("\t")) {
            collected.push(line.trim());
        } else {
            break;
        }
    }

    return Buffer.byteLength(collected.join(" "), "utf8");
}

function formatComparison(baseline, current) {
    const rows = [
        formatNumericRow("src/ files", baseline.srcFileCount, current.srcFileCount),
        formatNumericRow("src/ total LOC", baseline.srcTotalLines, current.srcTotalLines),
        formatNumericRow("src/ total bytes", baseline.srcTotalBytes, current.srcTotalBytes),
        formatNumericRow(
            "src/ median LOC",
            baseline.srcMedianLines,
            current.srcMedianLines
        ),
        formatNumericRow("src/ p90 LOC", baseline.srcP90Lines, current.srcP90Lines),
        [
            "Max src/ file LOC",
            `${baseline.maxSrcFile.lines} (${baseline.maxSrcFile.path})`,
            `${current.maxSrcFile.lines} (${current.maxSrcFile.path})`,
            formatDelta(baseline.maxSrcFile.lines, current.maxSrcFile.lines)
        ],
        formatNumericRow(
            `Cliff files (${CLIFF_LINE_THRESHOLD}-${ADVISORY_LINE_LIMIT} LOC)`,
            baseline.cliffFileCount,
            current.cliffFileCount
        ),
        formatNumericRow(
            `Monolith advisories (>${ADVISORY_LINE_LIMIT} LOC)`,
            baseline.monolithAdvisoryCount,
            current.monolithAdvisoryCount
        ),
        formatNumericRow("styles.css bytes", baseline.stylesBytes, current.stylesBytes),
        formatNumericRow("main.js bundle bytes", baseline.bundleBytes, current.bundleBytes),
        formatNumericRow("AGENTS.md bytes", baseline.agentsBytes, current.agentsBytes),
        formatNumericRow(
            "Skill frontmatter desc bytes",
            baseline.skillFrontmatterDescBytes,
            current.skillFrontmatterDescBytes
        ),
        formatNumericRow(
            "Fixed per-turn prompt bytes",
            baseline.fixedPromptBytes,
            current.fixedPromptBytes
        ),
        formatNumericRow(
            "Total .agents/skills/ bytes",
            baseline.skillsTotalBytes,
            current.skillsTotalBytes
        )
    ];

    const out = [
        "| Metric | Before | After | Delta |",
        "| :--- | ---: | ---: | ---: |"
    ];
    for (const [label, beforeVal, afterVal, deltaVal] of rows) {
        out.push(`| ${label} | ${beforeVal} | ${afterVal} | ${deltaVal} |`);
    }
    return out.join("\n");
}

function formatDelta(beforeVal, afterVal) {
    const diff = afterVal - beforeVal;
    const sign = diff > 0 ? "+" : "";
    if (beforeVal === 0) {
        return `${sign}${diff}`;
    }
    const pct = ((diff / beforeVal) * 100).toFixed(1);
    return `${sign}${diff} (${sign}${pct}%)`;
}

function formatNumericRow(label, beforeVal, afterVal) {
    if (typeof beforeVal !== "number" || !Number.isFinite(beforeVal)) {
        return [label, "n/a", String(afterVal), "n/a"];
    }
    return [
        label,
        String(beforeVal),
        String(afterVal),
        formatDelta(beforeVal, afterVal)
    ];
}

function formatSummary(metrics) {
    const lines = [
        "| Metric | Value |",
        "| :--- | ---: |",
        `| src/ files | ${metrics.srcFileCount} |`,
        `| src/ total LOC | ${metrics.srcTotalLines} |`,
        `| src/ total bytes (~tokens) | ${metrics.srcTotalBytes} (~${metrics.srcTotalTokens}) |`,
        `| src/ median / p90 LOC | ${metrics.srcMedianLines} / ${metrics.srcP90Lines} |`,
        `| Max src/ file | ${metrics.maxSrcFile.path} (${metrics.maxSrcFile.lines} LOC, ~${metrics.maxSrcFile.tokens} tokens) |`,
        `| Cliff files (${CLIFF_LINE_THRESHOLD}-${ADVISORY_LINE_LIMIT} LOC) | ${metrics.cliffFileCount} |`,
        `| Monolith advisories (> ${ADVISORY_LINE_LIMIT} LOC) | ${metrics.monolithAdvisoryCount} |`,
        `| styles.css | ${metrics.stylesLines} LOC (${metrics.stylesBytes} B) |`,
        `| main.js bundle | ${metrics.bundleBytes} B |`,
        `| AGENTS.md | ${metrics.agentsBytes} B (~${metrics.agentsTokens} tokens) |`,
        `| Skill descriptions (${metrics.skillCount} skills) | ${metrics.skillFrontmatterDescBytes} B |`,
        `| Fixed per-turn prompt overhead | ${metrics.fixedPromptBytes} B (~${metrics.fixedPromptTokens} tokens) |`,
        `| Total .agents/skills/ | ${metrics.skillsTotalBytes} B |`
    ];
    if (metrics.cliffFiles.length > 0) {
        lines.push(
            "",
            `Cliff files (${CLIFF_LINE_THRESHOLD}-${ADVISORY_LINE_LIMIT} LOC):`
        );
        for (const item of metrics.cliffFiles) {
            lines.push(`- ${item.path}: ${item.lines} LOC`);
        }
    }
    if (metrics.topSrcFiles.length > 0) {
        lines.push("", "Top 5 src/ files by LOC:");
        for (const item of metrics.topSrcFiles) {
            lines.push(
                `- ${item.path}: ${item.lines} LOC (${item.bytes} B, ~${item.tokens} tokens)`
            );
        }
    }
    return lines.join("\n");
}

function main() {
    let options = {
        comparePath: "",
        jsonOutput: false,
        rootDir: DEFAULT_ROOT,
        savePath: ""
    };
    try {
        options = parseCliArgs(process.argv.slice(2));
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        return 2;
    }

    const metrics = collectMetrics(options.rootDir);

    if (options.savePath !== "") {
        fs.mkdirSync(path.dirname(options.savePath), { recursive: true });
        fs.writeFileSync(
            options.savePath,
            `${JSON.stringify(metrics, null, 4)}\n`,
            "utf8"
        );
    }

    if (options.comparePath !== "") {
        const baseline = JSON.parse(fs.readFileSync(options.comparePath, "utf8"));
        console.log(formatComparison(baseline, metrics));
        return 0;
    }

    if (options.jsonOutput) {
        console.log(JSON.stringify(metrics, null, 4));
    } else {
        console.log(formatSummary(metrics));
    }
    return 0;
}

function parseCliArgs(argv) {
    let comparePath = "";
    let jsonOutput = false;
    let rootDir = DEFAULT_ROOT;
    let savePath = "";

    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === "--json") {
            jsonOutput = true;
        } else if (arg === "--root") {
            const val = argv[i + 1];
            if (val === undefined || val.trim() === "") {
                throw new Error("Missing path for --root");
            }
            rootDir = path.resolve(val);
            i += 1;
        } else if (arg === "--save") {
            const val = argv[i + 1];
            if (val === undefined || val.trim() === "") {
                throw new Error("Missing path for --save");
            }
            savePath = path.resolve(val);
            i += 1;
        } else if (arg === "--compare") {
            const val = argv[i + 1];
            if (val === undefined || val.trim() === "") {
                throw new Error("Missing path for --compare");
            }
            comparePath = path.resolve(val);
            i += 1;
        } else {
            throw new Error(`Unknown argument: ${arg}`);
        }
    }

    return { comparePath, jsonOutput, rootDir, savePath };
}

function readOptionalFileStats(rootDir, relativePath) {
    const fullPath = path.join(rootDir, relativePath);
    if (!fs.existsSync(fullPath)) {
        return { bytes: 0, lines: 0 };
    }
    const raw = fs.readFileSync(fullPath, "utf8");
    return {
        bytes: Buffer.byteLength(raw, "utf8"),
        lines: countLines(raw)
    };
}

function toPosixPath(filePath) {
    return filePath.split(path.sep).join("/");
}

process.exit(main());
