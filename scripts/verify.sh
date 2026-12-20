#!/usr/bin/env bash

set -euo pipefail

# Unified verification gate runner for VaultDAV.
# Usage:
#   scripts/verify.sh                     Run all workspace verification gates.
#   scripts/verify.sh --fast              Run fast inner-loop checks (rules, typecheck).
#   scripts/verify.sh --eslint            Run full gates plus isolated obsidianmd ESLint scan.
#   scripts/verify.sh --show-advisories   Print informational monolith-size advisories.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

FAST_MODE=false
RUN_ESLINT=false
RULE_ARGS=()

for arg in "$@"; do
    case "$arg" in
        --fast)
            FAST_MODE=true
            ;;
        --eslint)
            RUN_ESLINT=true
            ;;
        --show-advisories)
            RULE_ARGS+=("--show-advisories")
            ;;
        *)
            echo "Unknown argument: $arg" >&2
            echo "Usage: scripts/verify.sh [--fast] [--eslint] [--show-advisories]" >&2
            exit 2
            ;;
    esac
done

TMP_REPO=""
TMP_TOOLS=""

cleanup_temp_dirs() {
    if [[ -n "$TMP_REPO" && -d "$TMP_REPO" ]]; then
        rm -rf "$TMP_REPO"
    fi
    if [[ -n "$TMP_TOOLS" && -d "$TMP_TOOLS" ]]; then
        rm -rf "$TMP_TOOLS"
    fi
}

trap cleanup_temp_dirs EXIT

run_obsidian_eslint_scan() {
    TMP_REPO="$(mktemp -d "${TMPDIR:-/tmp}/vaultdav-repo-XXXXXX")"
    TMP_TOOLS="$(mktemp -d "${TMPDIR:-/tmp}/vaultdav-eslint-XXXXXX")"

    tar \
        --exclude='./.git' \
        --exclude='./node_modules' \
        --exclude='./main.js' \
        --exclude='./dist' \
        --exclude='./build' \
        --exclude='./coverage' \
        -cf - . | tar -xf - -C "$TMP_REPO"
    if [[ -d "$ROOT_DIR/node_modules" ]]; then
        ln -s "$ROOT_DIR/node_modules" "$TMP_REPO/node_modules"
    fi
    npm --prefix "$TMP_TOOLS" install --no-save --no-audit --no-fund \
        eslint@9 \
        typescript@5.9 \
        typescript-eslint \
        eslint-plugin-obsidianmd@latest

    cat <<'EOF' > "$TMP_TOOLS/run-scan.mjs"
import path from "node:path";
import { ESLint } from "eslint";
import obsidianmd from "eslint-plugin-obsidianmd";

const tmpRepo = process.argv[2];
const eslint = new ESLint({
    cwd: tmpRepo,
    overrideConfigFile: true,
    overrideConfig: [
        {
            ignores: [
                "node_modules/**",
                "dist/**",
                "build/**",
                "main.js",
                "esbuild.config.mjs",
                "**/tests/**",
                "**/*.test.*"
            ]
        },
        ...obsidianmd.configs.recommended,
        {
            languageOptions: {
                parserOptions: {
                    projectService: true,
                    tsconfigRootDir: tmpRepo
                }
            }
        }
    ]
});

const results = await eslint.lintFiles([
    "src",
    "vitest.config.ts",
    "manifest.json",
    "package.json",
    "LICENSE"
]);

let fatal = 0;
let errors = 0;
let warnings = 0;
for (const result of results) {
    fatal += result.fatalErrorCount;
    errors += result.errorCount;
    warnings += result.warningCount;
    for (const msg of result.messages) {
        const rel = path.relative(tmpRepo, result.filePath);
        const level = msg.fatal ? "fatal" : msg.severity === 2 ? "error" : "warn";
        console.log(`${rel}:${msg.line}:${msg.column} [${level}] ${msg.ruleId ?? "parse"}: ${msg.message}`);
    }
}

console.log(`Obsidian ESLint scan summary: files=${results.length}, fatal=${fatal}, errors=${errors}, warnings=${warnings}`);
if (results.length === 0 || fatal > 0 || errors > 0 || warnings > 0) {
    process.exit(1);
}
EOF

    node "$TMP_TOOLS/run-scan.mjs" "$TMP_REPO"
}

if [[ "$FAST_MODE" == "true" && "$RUN_ESLINT" == "true" ]]; then
    echo "Cannot combine --fast and --eslint." >&2
    echo "Usage: scripts/verify.sh [--fast] [--eslint] [--show-advisories]" >&2
    exit 2
fi

if [[ "$FAST_MODE" == "true" ]]; then
    echo "[1/2] Checking repository rules and hygiene..."
    node scripts/check-rules.mjs ${RULE_ARGS[@]+"${RULE_ARGS[@]}"}

    echo "[2/2] Running TypeScript typecheck..."
    npm run typecheck

    echo "Fast verification passed."
    exit 0
fi

TOTAL_STEPS=4
if [[ "$RUN_ESLINT" == "true" ]]; then
    TOTAL_STEPS=5
fi

echo "[1/${TOTAL_STEPS}] Checking repository rules and hygiene..."
node scripts/check-rules.mjs ${RULE_ARGS[@]+"${RULE_ARGS[@]}"}

echo "[2/${TOTAL_STEPS}] Running TypeScript typecheck..."
npm run typecheck

echo "[3/${TOTAL_STEPS}] Running test suite..."
npm test

echo "[4/${TOTAL_STEPS}] Building production bundle..."
npm run build

if [[ "$RUN_ESLINT" == "true" ]]; then
    echo "[5/${TOTAL_STEPS}] Running isolated Obsidian ESLint scanner (zero warnings)..."
    run_obsidian_eslint_scan
fi

echo "All verification gates passed."
