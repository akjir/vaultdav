import { afterEach, beforeAll, describe, expect, it } from "vitest";

interface CheckRulesModule {
    runRuleChecks: (
        rootDir?: string,
        options?: { showAdvisories?: boolean }
    ) => RuleCheckResult;
}

interface ChildProcessResult {
    status: number | null;
    stderr: string;
    stdout: string;
}

interface ExtractedJsResult {
    blockStrippedText: string;
    codeText: string;
    commentLines: string[];
    maskedCodeText: string;
}

interface NodeChildProcessModule {
    spawnSync: (
        command: string,
        args: string[],
        options: { encoding: "utf8" }
    ) => ChildProcessResult;
}

interface NodeFsModule {
    mkdirSync: (targetPath: string, options?: { recursive?: boolean }) => void;
    mkdtempSync: (prefix: string) => string;
    rmSync: (
        targetPath: string,
        options?: { force?: boolean; recursive?: boolean }
    ) => void;
    writeFileSync: (
        targetPath: string,
        content: string,
        encoding: "utf8"
    ) => void;
}

interface NodeOsModule {
    tmpdir: () => string;
}

interface NodePathModule {
    dirname: (filePath: string) => string;
    join: (...segments: string[]) => string;
}

interface RuleCheckResult {
    advisories: string[];
    errors: string[];
    exitCode: number;
    filesScanned: number;
    showAdvisories: boolean;
}

interface RulesUtilsModule {
    extractJsCommentsAndCode: (rawText: string) => ExtractedJsResult;
    maskLiteralsForSyntaxCheck: (codeText: string) => string;
    stripBlockCommentsPreservingNewlines: (text: string) => string;
    stripCommentsPreservingNewlines: (text: string) => string;
    stripCssCommentsPreservingNewlines: (text: string) => string;
}

const VALID_AGENTS_MD: string = "# Test Rules\n";
const VALID_BOARD_MD: string = [
    "# Proposal Development Platform",
    "",
    "## Proposal Board",
    "",
    "### Active Proposals",
    "",
    "| ID | Title | Date | Status | Specification |",
    "| :--- | :--- | :--- | :--- | :--- |",
    "| `001` | Example Feature | `2026-12-09` | `Draft` | [001-example-feature.md](001-example-feature.md) |",
    "",
    "### Completed Proposals",
    "",
    "| ID | Title | Date | Status | Specification |",
    "| :--- | :--- | :--- | :--- | :--- |",
    ""
].join("\n");
const VALID_CSS: string = `.vaultdav-box {\n    color: var(--text-normal);\n}\n`;
const VALID_DRAFT_PROPOSAL: string = [
    "# Proposal 001: Example Feature",
    "",
    "- **Status:** Draft",
    "- **Date:** 2026-12-09",
    "- **Scope:** `src/example.ts`",
    "",
    "## 1. Objective",
    "Objective text.",
    "",
    "## 2. Technical Design",
    "Design text.",
    "",
    "## 3. Verification Plan",
    "Plan text.",
    "",
    "## 4. Implementation Steps",
    "1. Step one.",
    ""
].join("\n");

let checkRulesModule: CheckRulesModule | null = null;
let childProcess: NodeChildProcessModule | null = null;
let fsModule: NodeFsModule | null = null;
let osModule: NodeOsModule | null = null;
let pathModule: NodePathModule | null = null;
let rulesUtils: RulesUtilsModule | null = null;
const tempDirs: string[] = [];

function createFixtureWorkspace(files: Readonly<Record<string, string>>): string {
    if (fsModule === null || osModule === null || pathModule === null) {
        throw new Error("Node modules were not initialized.");
    }
    const dir: string = fsModule.mkdtempSync(
        pathModule.join(osModule.tmpdir(), "vaultdav-rules-test-")
    );
    tempDirs.push(dir);

    for (const [relativePath, content] of Object.entries(files)) {
        const fullPath: string = pathModule.join(dir, relativePath);
        fsModule.mkdirSync(pathModule.dirname(fullPath), { recursive: true });
        fsModule.writeFileSync(fullPath, content, "utf8");
    }
    return dir;
}

function runCheckRulesCli(args: string[]): ChildProcessResult {
    if (childProcess === null) {
        throw new Error("child_process module was not initialized.");
    }
    return childProcess.spawnSync("node", ["scripts/check-rules.mjs", ...args], {
        encoding: "utf8"
    });
}

function runCheckRulesInProcess(
    rootDir: string,
    showAdvisories: boolean = false
): RuleCheckResult {
    if (checkRulesModule === null) {
        throw new Error("check-rules module was not initialized.");
    }
    return checkRulesModule.runRuleChecks(rootDir, { showAdvisories });
}

describe("scripts/check-rules.mjs automated rule checker", () => {
    beforeAll(async () => {
        const checkRulesPath: string = "../scripts/check-rules.mjs";
        const cpName: string = "node:child_process";
        const fsName: string = "node:fs";
        const osName: string = "node:os";
        const pathName: string = "node:path";
        const utilsPath: string = "../scripts/rules/utils.mjs";
        checkRulesModule = (await import(checkRulesPath)) as CheckRulesModule;
        childProcess = (await import(cpName)) as NodeChildProcessModule;
        fsModule = (await import(fsName)) as NodeFsModule;
        osModule = (await import(osName)) as NodeOsModule;
        pathModule = (await import(pathName)) as NodePathModule;
        rulesUtils = (await import(utilsPath)) as RulesUtilsModule;
    });

    afterEach(() => {
        if (fsModule === null) {
            return;
        }
        while (tempDirs.length > 0) {
            const dir: string | undefined = tempDirs.pop();
            if (dir !== undefined) {
                fsModule.rmSync(dir, { force: true, recursive: true });
            }
        }
    });

    it("passes on the live VaultDAV repository via CLI (exit code 0)", () => {
        const result: ChildProcessResult = runCheckRulesCli(["--show-advisories"]);
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain("Rule check passed");
        expect(result.stdout).toContain("0 size advisories");
    });

    it("exits with code 1 on failing fixtures and prints advisories with --show-advisories via CLI", () => {
        const oversizedBody: string =
            Array.from(
                { length: 905 },
                (_unused: unknown, index: number): string =>
                    `export const LINE_${index} = ${index};`
            ).join("\n") + "\n";
        const root: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "scripts/large.mjs": oversizedBody,
            "src/bad.ts": 'import fs from "node:fs";\nvoid fs;\n',
            "styles.css": VALID_CSS
        });

        const result: ChildProcessResult = runCheckRulesCli([
            "--root",
            root,
            "--show-advisories"
        ]);
        expect(result.status).toBe(1);
        expect(result.stdout).toContain("scripts/large.mjs: 905 lines (> 900)");
        expect(result.stderr).toContain("Rule check failed");
        expect(result.stderr).toContain("prohibited external or Node import");
    });

    it("exits with code 2 on unknown or malformed CLI arguments", () => {
        const unknownFlag: ChildProcessResult = runCheckRulesCli([
            "--invalid-flag"
        ]);
        expect(unknownFlag.status).toBe(2);
        expect(unknownFlag.stderr).toContain("Unknown argument");

        const missingRoot: ChildProcessResult = runCheckRulesCli(["--root"]);
        expect(missingRoot.status).toBe(2);
        expect(missingRoot.stderr).toContain("Missing path argument for --root");
    });

    it("passes on a valid synthetic workspace including type-only mutual imports", () => {
        const root: string = createFixtureWorkspace({
            ".agents/proposals/001-example-feature.md": VALID_DRAFT_PROPOSAL,
            ".agents/proposals/BOARD.md": VALID_BOARD_MD,
            "AGENTS.md": VALID_AGENTS_MD,
            "src/a.ts": [
                'import type { TypeB } from "./b";',
                'import type {} from "./b";',
                'import { type\tTypeB as AliasedB } from "./b";',
                "export interface TypeA {",
                "    b?: TypeB | AliasedB;",
                "}",
                "export const VALUE_A: number = 1;",
                ""
            ].join("\n"),
            "src/b.ts":
                'import { VALUE_A, type TypeA } from "./a";\nexport interface TypeB {\n    a?: TypeA;\n}\nexport const VALUE_B: number = VALUE_A + 1;\n',
            "styles.css": VALID_CSS
        });

        const result: RuleCheckResult = runCheckRulesInProcess(root);
        expect(result.exitCode, result.errors.join("\n")).toBe(0);
    });

    it("rejects circular runtime imports in src/", () => {
        const root: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "src/a.ts":
                'import { VALUE_B } from "./b";\nexport const VALUE_A: number = VALUE_B;\n',
            "src/b.ts":
                'import { VALUE_A } from "./a";\nexport const VALUE_B: number = VALUE_A;\n',
            "styles.css": VALID_CSS
        });

        const result: RuleCheckResult = runCheckRulesInProcess(root);
        expect(result.exitCode).toBe(1);
        expect(result.errors.join("\n")).toContain("circular import");
    });

    it("checks scripts/*.mjs and skill .mjs files for size advisories, barrel exports, suppressions, and circular imports", () => {
        const oversizedBody: string =
            Array.from(
                { length: 905 },
                (_unused: unknown, index: number): string =>
                    `export const LINE_${index} = ${index};`
            ).join("\n") + "\n";
        const advisoryRoot: string = createFixtureWorkspace({
            ".agents/skills/demo/scripts/large_skill.mjs": oversizedBody,
            "AGENTS.md": VALID_AGENTS_MD,
            "scripts/large.mjs": oversizedBody,
            "styles.css": VALID_CSS
        });

        const advisoryResult: RuleCheckResult = runCheckRulesInProcess(
            advisoryRoot,
            true
        );
        expect(advisoryResult.exitCode, advisoryResult.errors.join("\n")).toBe(0);
        expect(advisoryResult.advisories).toContain(
            "scripts/large.mjs: 905 lines (> 900)"
        );
        expect(advisoryResult.advisories).toContain(
            ".agents/skills/demo/scripts/large_skill.mjs: 905 lines (> 900)"
        );

        const badScriptsRoot: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "scripts/a.mjs":
                'import { B } from "./b.mjs";\nexport * from "./b.mjs";\nexport const A = B;\n',
            "scripts/b.mjs":
                'import { A } from "./a.mjs";\n// eslint-disable-next-line\nexport const B = A;\n',
            "styles.css": VALID_CSS
        });

        const badScriptsResult: RuleCheckResult =
            runCheckRulesInProcess(badScriptsRoot);
        const badText: string = badScriptsResult.errors.join("\n");
        expect(badScriptsResult.exitCode).toBe(1);
        expect(badText).toContain("Script module circular import");
        expect(badText).toContain("forbidden barrel export");
        expect(badText).toContain("forbidden eslint-disable directive");
    });

    it("rejects external imports, barrel exports, suppressions, and forbidden sinks in src/", () => {
        const root: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "src/bad.ts": [
                'import fs from "node:fs";',
                'export * from "./other";',
                "// @ts-expect-error bypass",
                'const unsafe: any = eval("1");',
                "console.log(fs, unsafe);",
                ""
            ].join("\n"),
            "styles.css": VALID_CSS
        });

        const result: RuleCheckResult = runCheckRulesInProcess(root);
        const errText: string = result.errors.join("\n");
        expect(result.exitCode).toBe(1);
        expect(errText).toContain("prohibited external or Node import");
        expect(errText).toContain("forbidden barrel export");
        expect(errText).toContain("forbidden TypeScript suppression");
        expect(errText).toContain("forbidden explicit any type");
        expect(errText).toContain("forbidden dynamic code execution");
        expect(errText).toContain("forbidden console.log or console.info");
    });

    it("rejects unscoped CSS selectors, !important, hardcoded colors, and unsafe CSS patterns in styles.css", () => {
        const root: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "styles.css": [
                ".setting-item {",
                "    color: #ffffff !important;",
                "}",
                ".vaultdav- {",
                "    color: var(--text-normal);",
                "}",
                ".vaultdav-panel * {",
                "    outline: none;",
                "}",
                ".vaultdav-panel #title {",
                "    word-break: break-word;",
                "}",
                '.vaultdav-panel [class*="bad"] {',
                "    z-index: 999;",
                "}",
                ".vaultdav-panel:has(.vaultdav-item) {",
                "    min-height: 200px;",
                "}",
                ".vaultdav-a .vaultdav-b .vaultdav-c .vaultdav-d {",
                "    --local-gap: 4px;",
                "}",
                "@container (min-width: 680px) {",
                "    .vaultdav-panel {",
                "        background: rgba(0, 0, 0, 0.5);",
                "        border-color: oklch(0.7 0.1 200);",
                "        color: red;",
                "    }",
                "}",
                "@layer custom {",
                "    .unscoped-in-layer {",
                "        color: var(--text-normal);",
                "    }",
                "}",
                "@keyframes spin {",
                "    from {",
                "        opacity: 0;",
                "    }",
                "}",
                "@font-face {",
                '    src: url("https://example.com/font.woff2");',
                "}",
                ""
            ].join("\n")
        });

        const result: RuleCheckResult = runCheckRulesInProcess(root);
        const errText: string = result.errors.join("\n");
        expect(result.exitCode).toBe(1);
        expect(errText).toContain("unscoped CSS selector '.setting-item'");
        expect(errText).toContain("unscoped CSS selector '.vaultdav-'");
        expect(errText).toContain("forbidden universal '*' selector");
        expect(errText).toContain("forbidden ID selector");
        expect(errText).toContain("forbidden attribute-substring [class*=] selector");
        expect(errText).toContain("forbidden :has() pseudo-class selector");
        expect(errText).toContain("excessive CSS selector depth");
        expect(errText).toContain("unscoped CSS custom property '--local-gap'");
        expect(errText).toContain("forbidden !important override");
        expect(errText).toContain("hardcoded color literal");
        expect(errText).toContain("hardcoded CSS named color");
        expect(errText).toContain("forbidden focus outline suppression");
        expect(errText).toContain("deprecated word-break: break-word");
        expect(errText).toContain("hardcoded high z-index");
        expect(errText).toContain("unscoped CSS selector '.unscoped-in-layer'");
        expect(errText).toContain("unscoped @keyframes name 'spin'");
        expect(errText).toContain("forbidden external CSS url() resource");
    });

    it("accepts valid scoped CSS variables, @keyframes, @media (pointer: coarse), and logical properties", () => {
        const root: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "styles.css": [
                ".vaultdav-box {",
                "    --vaultdav-gap: var(--size-4-1);",
                "    background: transparent;",
                "    border: var(--border-width) solid var(--background-modifier-border);",
                "    border-inline-start: 3px solid var(--interactive-accent);",
                "    color: var(--text-normal);",
                "    overflow-wrap: break-word;",
                "    z-index: var(--layer-popover);",
                "}",
                ".vaultdav-box:is(.is-active, .is-selected):focus-visible {",
                "    outline: 2px solid var(--background-modifier-border-focus);",
                "    outline-offset: 2px;",
                "}",
                "@keyframes vaultdav-fade {",
                "    from {",
                "        opacity: 0;",
                "    }",
                "    to {",
                "        opacity: 1;",
                "    }",
                "}",
                "@media (pointer: coarse) {",
                "    .vaultdav-box {",
                "        min-height: 36px;",
                "    }",
                "}",
                ""
            ].join("\n")
        });

        const result: RuleCheckResult = runCheckRulesInProcess(root);
        expect(result.exitCode, result.errors.join("\n")).toBe(0);
    });

    it("rejects inline style mutations in src/ TypeScript files", () => {
        const root: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "src/inline_bad.ts": [
                "export function mutate(el: HTMLElement): void {",
                "    el.style.color = 'red';",
                "    el.style.setProperty('--x', '1');",
                "    el.style.cssText = 'color: red';",
                "    el.setAttribute('style', 'margin: 0');",
                "    el.setCssStyles({ display: 'none' });",
                "    el.createEl('div', { attr: { style: 'color: red' } });",
                "}",
                ""
            ].join("\n"),
            "styles.css": VALID_CSS
        });

        const result: RuleCheckResult = runCheckRulesInProcess(root);
        const errText: string = result.errors.join("\n");
        expect(result.exitCode).toBe(1);
        expect(errText).toContain("src/inline_bad.ts:2: forbidden inline style mutation");
        expect(errText).toContain("src/inline_bad.ts:3: forbidden inline style mutation");
        expect(errText).toContain("src/inline_bad.ts:4: forbidden inline style mutation");
        expect(errText).toContain("src/inline_bad.ts:5: forbidden inline style mutation");
        expect(errText).toContain("src/inline_bad.ts:6: forbidden inline style mutation");
        expect(errText).toContain("src/inline_bad.ts:7: forbidden inline style mutation");
    });

    it("rejects bare timers, control-char regexes, var, delete, for...in, hasOwnProperty, debugger, and unsafe .mjs tooling", () => {
        const root: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "esbuild.config.mjs": [
                "// @ts-ignore bypass",
                "var badGlobal = 1;",
                "eval('1');",
                ""
            ].join("\n"),
            "src/bad_idioms.ts": [
                "export function bad(obj: Record<string, unknown>, list: any[], doc: Document): void {",
                "    var count = 0;",
                "    const ctrl = /\\x00/;",
                "    setTimeout(() => undefined, 10);",
                "    const el = doc.createElement('div');",
                "    const frag = doc.createDocumentFragment();",
                "    if (Object.prototype.hasOwnProperty.call(obj, 'a')) {",
                "        delete obj.a;",
                "    }",
                "    for (const key in obj) {",
                "        count += key.length;",
                "    }",
                "    debugger;",
                "    void ctrl;",
                "    void count;",
                "    void el;",
                "    void frag;",
                "    void list;",
                "}",
                ""
            ].join("\n"),
            "styles.css": VALID_CSS
        });

        const result: RuleCheckResult = runCheckRulesInProcess(root);
        const errText: string = result.errors.join("\n");
        expect(result.exitCode).toBe(1);
        expect(errText).toContain("forbidden explicit any type");
        expect(errText).toContain("forbidden var declaration");
        expect(errText).toContain("forbidden control-character regex literal");
        expect(errText).toContain("forbidden bare timer call");
        expect(errText).toContain("forbidden native DOM creation call");
        expect(errText).toContain("legacy Object.prototype.hasOwnProperty");
        expect(errText).toContain("forbidden delete operator");
        expect(errText).toContain("forbidden for...in loop");
        expect(errText).toContain("forbidden debugger statement");
        expect(errText).toContain("esbuild.config.mjs:1: forbidden TypeScript suppression");
        expect(errText).toContain("esbuild.config.mjs:2: forbidden var declaration");
        expect(errText).toContain("esbuild.config.mjs:3: forbidden dynamic code execution");
    });

    it("does not trigger false positives on syntax keywords inside string literals or property names", () => {
        const root: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "src/safe_strings.ts": [
                "export function buildMessages(map: Map<string, string>, el: HTMLElement, btn: { setDestructive: () => void }, parent: { documentElement: unknown }, candidate: unknown): string[] {",
                "    map.delete('key');",
                "    el.classList.add('vaultdav-box');",
                "    const isHidden = el.style.display === 'none';",
                "    btn.setDestructive();",
                "    const rootEl = parent.documentElement;",
                "    const isFolder = candidate instanceof Object;",
                "    const frag = createFragment((fragment: HTMLElement) => fragment.createDiv());",
                "    const okUnicode = /\\u{20}/u;",
                "    void isHidden; void rootEl; void isFolder; void frag; void okUnicode;",
                "    return [",
                '        "Failed to delete item in remote folder",',
                '        "Use var or debugger only in error messages: setTimeout(x)",',
                '        "Avoid doc.createElement(\'div\') and doc.createDocumentFragment() in UI code",',
                '        "for (const key in obj) documentation text"',
                "    ];",
                "}",
                ""
            ].join("\n"),
            "styles.css": VALID_CSS
        });

        const result: RuleCheckResult = runCheckRulesInProcess(root);
        expect(result.exitCode, result.errors.join("\n")).toBe(0);
    });

    it("rejects CRLF, missing EOF newline, trailing whitespace, and oversized AGENTS.md", () => {
        const root: string = createFixtureWorkspace({
            "AGENTS.md": "a".repeat(24_001) + "\n",
            "src/hygiene.ts": "export const X: number = 1;  \r\nexport const Y: number = 2;"
        });

        const result: RuleCheckResult = runCheckRulesInProcess(root);
        const errText: string = result.errors.join("\n");
        expect(result.exitCode).toBe(1);
        expect(errText).toContain("AGENTS.md:");
        expect(errText).toContain("exceeds limit");
        expect(errText).toContain("contains CRLF line endings");
        expect(errText).toContain("missing trailing EOF newline");
        expect(errText).toContain("trailing whitespace");
    });

    it("validates proposal filenames and Draft metadata sections", () => {
        const root: string = createFixtureWorkspace({
            ".agents/proposals/002-incomplete.md":
                "# Proposal 002: Incomplete\n\n- **Status:** Draft\n",
            ".agents/proposals/BOARD.md": [
                "# Proposal Development Platform",
                "",
                "## Proposal Board",
                "",
                "### Active Proposals",
                "",
                "| ID | Title | Date | Status | Specification |",
                "| :--- | :--- | :--- | :--- | :--- |",
                "| `002` | Incomplete | `2026-12-09` | `Draft` | [002-incomplete.md](002-incomplete.md) |",
                "",
                "### Completed Proposals",
                "",
                "| ID | Title | Date | Status | Specification |",
                "| :--- | :--- | :--- | :--- | :--- |",
                ""
            ].join("\n"),
            ".agents/proposals/bad-name.md": VALID_DRAFT_PROPOSAL,
            "AGENTS.md": VALID_AGENTS_MD
        });

        const result: RuleCheckResult = runCheckRulesInProcess(root);
        const errText: string = result.errors.join("\n");
        expect(result.exitCode).toBe(1);
        expect(errText).toContain("invalid proposal filename");
        expect(errText).toContain("missing '- **Date:** YYYY-MM-DD' header");
        expect(errText).toContain("missing '- **Scope:** ...' header");
        expect(errText).toContain("missing required section '## 1. Objective'");
    });

    it("accepts BOARD.md covering Active, Completed (with legacy dateless), and Rejected proposals", () => {
        const root: string = createFixtureWorkspace({
            ".agents/proposals/001-draft-item.md": VALID_DRAFT_PROPOSAL,
            ".agents/proposals/002-approved-item.md": [
                "# Proposal 002: Approved Item",
                "",
                "- **Status:** Approved",
                "- **Date:** 2026-12-10",
                "- **Scope:** `src/example.ts`",
                ""
            ].join("\n"),
            ".agents/proposals/003-legacy-done.md": [
                "### Proposal 003: Legacy Done",
                "*   **Status:** Implemented",
                "*   **Scope:** `src/example.ts`",
                ""
            ].join("\n"),
            ".agents/proposals/004-rejected-item.md": [
                "# Proposal 004: Rejected Item",
                "",
                "- **Status:** Rejected",
                "- **Date:** 2026-12-11",
                ""
            ].join("\n"),
            ".agents/proposals/BOARD.md": [
                "# Proposal Development Platform",
                "",
                "## Proposal Board",
                "",
                "### Active Proposals",
                "",
                "| ID | Title | Date | Status | Specification |",
                "| :--- | :--- | :--- | :--- | :--- |",
                "| `001` | Example Feature | `2026-12-09` | `Draft` | [001-draft-item.md](001-draft-item.md) |",
                "| `002` | Approved Item | `2026-12-10` | `Approved` | [002-approved-item.md](002-approved-item.md) |",
                "",
                "### Completed Proposals",
                "",
                "| ID | Title | Date | Status | Specification |",
                "| :--- | :--- | :--- | :--- | :--- |",
                "| `003` | Legacy Done | `2026-10-15` | `Implemented` | [003-legacy-done.md](003-legacy-done.md) |",
                "",
                "### Rejected Proposals",
                "",
                "| ID | Title | Date | Status | Specification |",
                "| :--- | :--- | :--- | :--- | :--- |",
                "| `004` | Rejected Item | `2026-12-11` | `Rejected` | [004-rejected-item.md](004-rejected-item.md) |",
                ""
            ].join("\n"),
            "AGENTS.md": VALID_AGENTS_MD
        });

        const result: RuleCheckResult = runCheckRulesInProcess(root);
        expect(result.exitCode, result.errors.join("\n")).toBe(0);
    });

    it("rejects missing BOARD.md when proposal files exist", () => {
        const root: string = createFixtureWorkspace({
            ".agents/proposals/001-example-feature.md": VALID_DRAFT_PROPOSAL,
            "AGENTS.md": VALID_AGENTS_MD
        });

        const result: RuleCheckResult = runCheckRulesInProcess(root);
        expect(result.exitCode).toBe(1);
        expect(result.errors.join("\n")).toContain(
            ".agents/proposals/BOARD.md: missing proposal board file"
        );
    });

    it("rejects BOARD.md with missing entries, stale links, duplicates, status/date drift, and wrong sections", () => {
        const root: string = createFixtureWorkspace({
            ".agents/proposals/001-example-feature.md": VALID_DRAFT_PROPOSAL,
            ".agents/proposals/002-done-feature.md": [
                "# Proposal 002: Done Feature",
                "",
                "- **Status:** Implemented",
                "- **Date:** 2026-12-10",
                ""
            ].join("\n"),
            ".agents/proposals/003-unlisted-feature.md": [
                "# Proposal 003: Unlisted Feature",
                "",
                "- **Status:** Implemented",
                "- **Date:** 2026-12-11",
                ""
            ].join("\n"),
            ".agents/proposals/BOARD.md": [
                "# Proposal Development Platform",
                "",
                "## Proposal Board",
                "",
                "### Active Proposals",
                "",
                "| ID | Title | Date | Status | Specification |",
                "| :--- | :--- | :--- | :--- | :--- |",
                "| `001` | Example Feature | `2026-12-01` | `Approved` | [001-example-feature.md](001-example-feature.md) |",
                "| `001` | Duplicate Entry | `2026-12-09` | `Draft` | [001-example-feature.md](001-example-feature.md) |",
                "| `002` | Done Feature | `2026-12-10` | `Implemented` | [002-done-feature.md](002-done-feature.md) |",
                "| `099` | Stale Link | `2026-12-10` | `Draft` | [099-missing.md](099-missing.md) |",
                "",
                "### Completed Proposals",
                "",
                "| ID | Title | Date | Status | Specification |",
                "| :--- | :--- | :--- | :--- | :--- |",
                ""
            ].join("\n"),
            "AGENTS.md": VALID_AGENTS_MD
        });

        const result: RuleCheckResult = runCheckRulesInProcess(root);
        const errText: string = result.errors.join("\n");
        expect(result.exitCode).toBe(1);
        expect(errText).toContain("duplicate proposal entry");
        expect(errText).toContain(
            "status 'Implemented' does not belong under '### Active Proposals'"
        );
        expect(errText).toContain("target '099-missing.md' does not exist");
        expect(errText).toContain("date mismatch");
        expect(errText).toContain("status mismatch");
        expect(errText).toContain("003-unlisted-feature.md");
        expect(errText).toContain("missing from .agents/proposals/BOARD.md");
    });

    it("rejects BOARD.md missing required sections or linking to mismatched proposal IDs", () => {
        const root: string = createFixtureWorkspace({
            ".agents/proposals/001-example-feature.md": VALID_DRAFT_PROPOSAL,
            ".agents/proposals/BOARD.md": [
                "# Proposal Development Platform",
                "",
                "### Active Proposals",
                "",
                "| ID | Title | Date | Status | Specification |",
                "| :--- | :--- | :--- | :--- | :--- |",
                "| `002` | Wrong ID | `2026-12-09` | `Draft` | [001-example-feature.md](001-example-feature.md) |",
                ""
            ].join("\n"),
            "AGENTS.md": VALID_AGENTS_MD
        });

        const result: RuleCheckResult = runCheckRulesInProcess(root);
        const errText: string = result.errors.join("\n");
        expect(result.exitCode).toBe(1);
        expect(errText).toContain("does not match target file ID");
        expect(errText).toContain("missing required section '### Completed Proposals'");
    });

    it("strips CSS and JS/TS comments accurately with a single-pass lexer preserving strings, regexes, templates, and newlines", () => {
        expect(rulesUtils).not.toBeNull();
        if (rulesUtils === null) {
            return;
        }
        const cssInput: string = [
            '.vaultdav-a { content: "/*"; }',
            '/* block "quote" \n comment */',
            '.vaultdav-b { content: "*/"; color: var(--text-normal); }'
        ].join("\n");
        const strippedCss: string =
            rulesUtils.stripCssCommentsPreservingNewlines(cssInput);
        expect(strippedCss.split("\n").length).toBe(cssInput.split("\n").length);
        expect(strippedCss).toContain('content: "/*"');
        expect(strippedCss).toContain('content: "*/"');
        expect(strippedCss).not.toContain("comment");

        const jsInput: string = [
            'const a = "assets/*";',
            "const liveFetch = fetch('https://evil.example');",
            'const b = "*/temp";',
            "// /* not a block comment",
            "const afterLineComment = eval('1');",
            "const re = /[/*]+/;",
            "const tmpl = `/* ${setTimeout(fn, 0)} ${wrap({ k: `/* ${delete obj.x} */` })} */`;",
            "/* @ts-ignore */ const ok = 1; // eslint-disable-next-line"
        ].join("\n");
        const extracted: ExtractedJsResult =
            rulesUtils.extractJsCommentsAndCode(jsInput);
        expect(extracted.codeText.split("\n").length).toBe(
            jsInput.split("\n").length
        );
        expect(extracted.codeText).toContain("fetch('https://evil.example')");
        expect(extracted.codeText).toContain("eval('1')");
        expect(extracted.codeText).toContain("/[/*]+/");
        expect(extracted.maskedCodeText).toContain("${setTimeout(fn, 0)}");
        expect(extracted.maskedCodeText).toContain("${delete obj.x}");
        expect(extracted.commentLines[7]).toContain("@ts-ignore");
        expect(extracted.commentLines[7]).toContain("eslint-disable-next-line");
        expect(
            rulesUtils.stripBlockCommentsPreservingNewlines(jsInput)
        ).toContain("fetch('https://evil.example')");
        expect(rulesUtils.stripCommentsPreservingNewlines(jsInput)).not.toContain(
            "not a block comment"
        );
        expect(
            rulesUtils.maskLiteralsForSyntaxCheck(
                "const multi = `a\nb`; setTimeout(fn, 0);"
            )
        ).toContain("setTimeout(fn, 0)");
    });

    it("prevents string-wrapped /* ... */ and // /* comment-stripping bypasses in src/", () => {
        const root: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "src/comment_bypass.ts": [
                'export const START: string = "assets/*";',
                'export const CALL = fetch("https://evil.example");',
                'export const END: string = "*/temp";',
                "// /*",
                'export const EVAL_VAL = eval("1");',
                "// */",
                ""
            ].join("\n"),
            "styles.css": VALID_CSS
        });

        const result: RuleCheckResult = runCheckRulesInProcess(root);
        const errText: string = result.errors.join("\n");
        expect(result.exitCode).toBe(1);
        expect(errText).toContain(
            "src/comment_bypass.ts:2: forbidden fetch or XMLHttpRequest"
        );
        expect(errText).toContain(
            "src/comment_bypass.ts:5: forbidden dynamic code execution"
        );
    });

    it("handles CSS quoted braces, CSS nesting, multiline declarations, extended color properties, RTL bans, user-select pairing, and reduced-motion guards", () => {
        const badRoot: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "styles.css": [
                ".vaultdav-quoted {",
                '    content: "}";',
                '    content: "{";',
                '    content: "/*";',
                "    color:",
                "        red;",
                "    outline:",
                "        none;",
                "    z-index:",
                "        999;",
                "    word-break:",
                "        break-word;",
                "}",
                ".vaultdav-nested-parent {",
                "    margin-left: 4px;",
                "    padding-right: 8px;",
                "    border-left: 1px solid var(--background-modifier-border);",
                "    border-right-width: 2px;",
                "    text-align: left;",
                "    user-select: none;",
                "    .unscoped-child {",
                "        background-image: linear-gradient(red, blue);",
                "        scrollbar-color: gray transparent;",
                "        column-rule: 1px solid navy;",
                "        text-emphasis-color: orange;",
                "    }",
                "    & #bad-id {",
                "        text-align: right;",
                "    }",
                "    &:has(.vaultdav-x) {",
                "        color: var(--text-normal);",
                "    }",
                "}",
                ".vaultdav-animated {",
                "    animation: vaultdav-fade 200ms ease;",
                "}",
                ""
            ].join("\n")
        });

        const badResult: RuleCheckResult = runCheckRulesInProcess(badRoot);
        const badText: string = badResult.errors.join("\n");
        expect(badResult.exitCode).toBe(1);
        expect(badText).toContain("styles.css:5: hardcoded CSS named color 'red'");
        expect(badText).toContain("styles.css:7: forbidden focus outline suppression");
        expect(badText).toContain("styles.css:9: hardcoded high z-index '999'");
        expect(badText).toContain("styles.css:11: deprecated word-break: break-word");
        expect(badText).toContain("styles.css:15: physical RTL-unsafe CSS property 'margin-left'");
        expect(badText).toContain("styles.css:16: physical RTL-unsafe CSS property 'padding-right'");
        expect(badText).toContain("styles.css:17: physical RTL-unsafe CSS property 'border-left'");
        expect(badText).toContain("styles.css:18: physical RTL-unsafe CSS property 'border-right-width'");
        expect(badText).toContain("styles.css:19: physical RTL-unsafe declaration 'text-align: left'");
        expect(badText).toContain("styles.css:20: user-select requires -webkit-user-select");
        expect(badText).toContain("styles.css:21: unscoped CSS selector '.unscoped-child'");
        expect(badText).toContain("hardcoded CSS named color 'blue'");
        expect(badText).toContain("hardcoded CSS named color 'gray'");
        expect(badText).toContain("hardcoded CSS named color 'navy'");
        expect(badText).toContain("hardcoded CSS named color 'orange'");
        expect(badText).toContain("styles.css:27: forbidden ID selector");
        expect(badText).toContain("styles.css:28: physical RTL-unsafe declaration 'text-align: right'");
        expect(badText).toContain("styles.css:30: forbidden :has() pseudo-class selector");
        expect(badText).toContain("prefers-reduced-motion: reduce");

        const goodRoot: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "styles.css": [
                ".vaultdav-good {",
                '    content: "{ } /* */";',
                "    margin-inline-start: 4px;",
                "    padding-inline-end: 8px;",
                "    border-inline-start: 1px solid var(--background-modifier-border);",
                "    text-align: start;",
                "    background-image: linear-gradient(var(--background-primary), var(--background-secondary));",
                "    scrollbar-color: var(--scrollbar-thumb-bg) transparent;",
                "    user-select: none;",
                "    -webkit-user-select: none;",
                "    transition: opacity 150ms ease;",
                "    &.is-active {",
                "        color: var(--text-accent);",
                "    }",
                "    .vaultdav-child {",
                "        text-align: end;",
                "    }",
                "}",
                ".vaultdav-inert-motion {",
                "    animation: none;",
                "    transition: 0s;",
                "}",
                "@media (prefers-reduced-motion: reduce) {",
                "    .vaultdav-good {",
                "        transition: none;",
                "    }",
                "}",
                ""
            ].join("\n")
        });

        const goodResult: RuleCheckResult = runCheckRulesInProcess(goodRoot);
        expect(goodResult.exitCode, goodResult.errors.join("\n")).toBe(0);
    });

    it("enforces hardened TypeScript and .mjs rules (window.fetch, satisfies any, template interpolation, multiline sinks, Obsidian parity, require/dynamic import, node: prefix, lookbehind)", () => {
        const badRoot: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "scripts/bad_imports.mjs": [
                'import fs from "fs";',
                'import pkg from "lodash";',
                "const lookbehind = /(?<=foo)bar/;",
                "while (",
                "    true",
                ") { break; }",
                'const dynPkg = import("lodash");',
                "void fs; void pkg; void lookbehind; void dynPkg;",
                ""
            ].join("\n"),
            "src/hardened_bad.ts": [
                "export async function bad(el: HTMLElement, obj: Record<string, unknown>, btn: { setWarning: () => void }, file: unknown, modName: string): Promise<void> {",
                '    await window.fetch("https://example.com");',
                "    const xhr = new globalThis.XMLHttpRequest();",
                "    type UnionAny = string | any;",
                "    const sat = obj satisfies any;",
                "    type RetAny = () => any;",
                "    const t1 = `hello ${setTimeout(() => undefined, 0)}`;",
                "    const t2 = `line1",
                "line2`; delete obj.x;",
                "    el.setAttribute(",
                '        "style",',
                '        "color: red"',
                "    );",
                "    el.createEl('div', {",
                "        attr: {",
                '            style: "margin: 0"',
                "        }",
                "    });",
                "    window.setTimeout(",
                '        "alert(1)",',
                "        10",
                "    );",
                "    while (",
                "        true",
                "    ) { break; }",
                "    const body = document.body;",
                "    const winDoc = window.document;",
                "    const castFile = file as TFile;",
                "    workspace.detachLeavesOfType('view');",
                "    btn.setWarning();",
                '    const req = require("node:fs");',
                "    const dyn1 = await import(`node:fs`);",
                "    const dyn2 = await import(modName);",
                '    const dyn3 = await import("obsidian");',
                '    const dyn4 = await import("node:fs");',
                "    void xhr; void sat; void t1; void t2; void body; void winDoc; void castFile; void req; void dyn1; void dyn2; void dyn3; void dyn4;",
                "    const typed: UnionAny | RetAny = null as unknown as UnionAny;",
                "    void typed;",
                "}",
                ""
            ].join("\n"),
            "styles.css": VALID_CSS
        });

        const result: RuleCheckResult = runCheckRulesInProcess(badRoot);
        const errText: string = result.errors.join("\n");
        expect(result.exitCode).toBe(1);
        expect(errText).toContain("scripts/bad_imports.mjs: prohibited script import 'fs'");
        expect(errText).toContain("scripts/bad_imports.mjs: prohibited script import 'lodash'");
        expect(errText).toContain("scripts/bad_imports.mjs:3: forbidden regex lookbehind");
        expect(errText).toContain("scripts/bad_imports.mjs:4: forbidden while (true) loop");
        expect(errText).toContain("src/hardened_bad.ts:2: forbidden fetch or XMLHttpRequest");
        expect(errText).toContain("src/hardened_bad.ts:3: forbidden fetch or XMLHttpRequest");
        expect(errText).toContain("src/hardened_bad.ts:4: forbidden explicit any type");
        expect(errText).toContain("src/hardened_bad.ts:5: forbidden explicit any type");
        expect(errText).toContain("src/hardened_bad.ts:6: forbidden explicit any type");
        expect(errText).toContain("src/hardened_bad.ts:7: forbidden bare timer call");
        expect(errText).toContain("src/hardened_bad.ts:9: forbidden delete operator");
        expect(errText).toContain("src/hardened_bad.ts:10: forbidden inline style mutation");
        expect(errText).toContain("src/hardened_bad.ts:15: forbidden inline style mutation");
        expect(errText).toContain("src/hardened_bad.ts:19: forbidden string timer execution");
        expect(errText).toContain("src/hardened_bad.ts:23: forbidden while (true) loop");
        expect(errText).toContain("src/hardened_bad.ts:26: forbidden global document reference");
        expect(errText).toContain("src/hardened_bad.ts:27: forbidden global document reference");
        expect(errText).toContain("src/hardened_bad.ts:28: forbidden TFile or TFolder type cast");
        expect(errText).toContain("src/hardened_bad.ts:29: forbidden detachLeavesOfType call");
        expect(errText).toContain("src/hardened_bad.ts:30: deprecated ButtonComponent.setWarning()");
        expect(errText).toContain("src/hardened_bad.ts:31: forbidden CommonJS require() call");
        expect(errText).toContain("src/hardened_bad.ts:32: forbidden dynamic import()");
        expect(errText).toContain("src/hardened_bad.ts:33: forbidden dynamic import()");
        expect(errText).toContain(
            "src/hardened_bad.ts:34: forbidden dynamic import() with non-relative specifier 'obsidian'"
        );
        expect(errText).toContain(
            "src/hardened_bad.ts: prohibited external or Node import 'node:fs'"
        );

        const goodRoot: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "scripts/good.mjs": [
                'import fs from "node:fs";',
                'import { HELPER } from "./helper.mjs";',
                "export const OK = fs.existsSync(HELPER);",
                ""
            ].join("\n"),
            "scripts/helper.mjs": 'export const HELPER = "x";\n',
            "src/good_mod.ts": "export const VAL: number = 1;\n",
            "src/hardened_good.ts": [
                "export async function good(client: { fetch: () => void; require: (id: string) => void }, menuItem: { setWarning: (flag: boolean) => void }): Promise<number> {",
                '    const text = "as any satisfies any => any document window.fetch() require(x)";',
                "    client.fetch();",
                '    client.require("x");',
                "    menuItem.setWarning(true);",
                "    const doc = activeDocument;",
                '    const loaded = await import("./good_mod");',
                "    void text; void doc;",
                "    return loaded.VAL;",
                "}",
                ""
            ].join("\n"),
            "styles.css": VALID_CSS
        });

        const goodResult: RuleCheckResult = runCheckRulesInProcess(goodRoot);
        expect(goodResult.exitCode, goodResult.errors.join("\n")).toBe(0);
    });

    it("rejects standalone CR line endings and multiple trailing EOF newlines", () => {
        const root: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "src/cr_only.ts": "export const A: number = 1;\rexport const B: number = 2;\n",
            "src/double_eof.ts": "export const C: number = 3;\n\n",
            "styles.css": VALID_CSS
        });

        const result: RuleCheckResult = runCheckRulesInProcess(root);
        const errText: string = result.errors.join("\n");
        expect(result.exitCode).toBe(1);
        expect(errText).toContain("src/cr_only.ts: contains CR");
        expect(errText).toContain("src/double_eof.ts: multiple trailing EOF newlines");
    });

    it("disambiguates division after postfix ++/--/! and regex literals after statement } or control )", () => {
        expect(rulesUtils).not.toBeNull();
        if (rulesUtils === null) {
            return;
        }
        const divisionSource: string = [
            "const a = x++ / 2 / 3;",
            'const b = x-- / 2; fetch("https://evil.example");',
            "const c = val! / 2; // @ts-ignore",
            'const d = getVal()! / 2; eval("1");',
            "const e = arr[0]! / 2;"
        ].join("\n");
        const divExtracted: ExtractedJsResult =
            rulesUtils.extractJsCommentsAndCode(divisionSource);
        expect(divExtracted.maskedCodeText).toContain("fetch(");
        expect(divExtracted.maskedCodeText).toContain("eval(");
        expect(divExtracted.commentLines[2]).toContain("@ts-ignore");

        const regexSource: string = [
            'if (ok) /fetch("x")/.test(s);',
            'while (ok) /eval("1")/.test(s);',
            'for (let i = 0; i < 1; i += 1) /delete obj.x/.test(s);',
            'if (ok) { run(); } /document.body/.test(s);',
            'if (!/eval("2")/.test(s)) { run(); }',
            'if (x != /fetch("y")/.source) { run(); }',
            'if (ok) /foo\\/bar/.test(s); eval("real");'
        ].join("\n");
        const regexExtracted: ExtractedJsResult =
            rulesUtils.extractJsCommentsAndCode(regexSource);
        expect(regexExtracted.maskedCodeText).not.toContain("fetch");
        expect(regexExtracted.maskedCodeText).not.toContain("delete");
        expect(regexExtracted.maskedCodeText).not.toContain("document");
        expect(regexExtracted.maskedCodeText).toContain("eval(");
        expect(regexExtracted.maskedCodeText.match(/eval\(/g)).toHaveLength(1);
    });

    it("enforces hardened CSS depth, EOF unclosed/unmatched blocks, :focus-visible parity, color/outline/motion/z-index rules", () => {
        const badRoot: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "styles.css": [
                ".vaultdav-a .vaultdav-b [data-x] [data-y] {",
                "    color: var(--text-normal);",
                "}",
                ".vaultdav-nest-a .vaultdav-nest-b {",
                "    .vaultdav-nest-c .vaultdav-nest-d {",
                "        color: var(--text-normal);",
                "    }",
                "}",
                ".vaultdav-badUpper {",
                "    --vaultdav-accent: red;",
                "    text-decoration: underline blue;",
                "    filter: drop-shadow(0 0 2px green);",
                "    backdrop-filter: drop-shadow(0 0 2px navy);",
                "    stop-color: crimson;",
                "    flood-color: gold;",
                "    lighting-color: silver;",
                "    outline-width: 0;",
                "    outline-color: transparent;",
                "    outline: 0 solid var(--text-normal);",
                "    outline: 2px none var(--text-normal);",
                "    outline: 2px solid transparent;",
                "    z-index: +999;",
                "    transition: all 150ms ease;",
                "    transition-property: all;",
                "    transition-duration: 200ms;",
                "}",
                '.vaultdav-no-focus[type="button"] {',
                "    box-shadow: none;",
                "}",
                '.vaultdav-empty-focus[type="button"] {',
                "    box-shadow: none;",
                "}",
                '.vaultdav-empty-focus[type="button"]:focus-visible {',
                "    background: var(--background-modifier-hover);",
                "}",
                "@media (prefers-reduced-motion: reduce) {}",
                "}",
                ".vaultdav-unclosed {",
                "    color: orange;",
                ""
            ].join("\n")
        });

        const badResult: RuleCheckResult = runCheckRulesInProcess(badRoot);
        const badText: string = badResult.errors.join("\n");
        expect(badResult.exitCode).toBe(1);
        expect(badText).toContain("styles.css:1: excessive CSS selector depth");
        expect(badText).toContain("styles.css:5: excessive CSS selector depth");
        expect(badText).toContain("styles.css:9: unscoped CSS selector '.vaultdav-badUpper'");
        expect(badText).toContain("hardcoded CSS named color 'red'");
        expect(badText).toContain("hardcoded CSS named color 'blue'");
        expect(badText).toContain("hardcoded CSS named color 'green'");
        expect(badText).toContain("hardcoded CSS named color 'navy'");
        expect(badText).toContain("hardcoded CSS named color 'crimson'");
        expect(badText).toContain("hardcoded CSS named color 'gold'");
        expect(badText).toContain("hardcoded CSS named color 'silver'");
        expect(badText).toContain("styles.css:17: forbidden focus outline suppression");
        expect(badText).toContain("styles.css:18: forbidden focus outline suppression");
        expect(badText).toContain("styles.css:19: forbidden focus outline suppression");
        expect(badText).toContain("styles.css:20: forbidden focus outline suppression");
        expect(badText).toContain("styles.css:21: forbidden focus outline suppression");
        expect(badText).toContain("styles.css:22: hardcoded high z-index '+999'");
        expect(badText).toContain("styles.css:23: forbidden 'transition: all'");
        expect(badText).toContain("styles.css:24: forbidden 'transition: all'");
        expect(badText).toContain("box-shadow reset on '.vaultdav-no-focus'");
        expect(badText).toContain("box-shadow reset on '.vaultdav-empty-focus'");
        expect(badText).toContain("prefers-reduced-motion: reduce");
        expect(badText).toContain("unmatched closing '}'");
        expect(badText).toContain("unclosed CSS block '{'");
        expect(badText).toContain("hardcoded CSS named color 'orange'");

        const eofImportRoot: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "styles.css": '@import "https://evil.example/theme.css"\n'
        });
        const eofImportResult: RuleCheckResult =
            runCheckRulesInProcess(eofImportRoot);
        expect(eofImportResult.exitCode).toBe(1);
        expect(eofImportResult.errors.join("\n")).toContain("forbidden @import rule");

        const goodFocusRoot: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "styles.css": [
                '.vaultdav-btn-a[type="button"] {',
                "    box-shadow: none;",
                "}",
                '.vaultdav-btn-a[type="button"]:focus-visible {',
                "    outline: 2px solid var(--background-modifier-border-focus);",
                "}",
                '.vaultdav-btn-b[type="button"] {',
                "    box-shadow: none;",
                "    &:focus-visible {",
                "        outline: 2px solid var(--background-modifier-border-focus);",
                "    }",
                "}",
                ".vaultdav-btn-c {",
                "    box-shadow: none;",
                "}",
                ".vaultdav-btn-c:is(.is-active, .is-selected):focus-visible {",
                "    outline: 2px solid var(--background-modifier-border-focus);",
                "}",
                ".vaultdav-depth-ok .vaultdav-child {",
                "    &.is-active {",
                "        color: var(--text-normal);",
                "    }",
                "}",
                ".vaultdav-anim {",
                "    animation-duration: 200ms;",
                "}",
                "@media (prefers-reduced-motion: reduce) {",
                "    .vaultdav-anim {",
                "        animation-duration: 0s;",
                "    }",
                "}",
                ""
            ].join("\n")
        });
        const goodFocusResult: RuleCheckResult =
            runCheckRulesInProcess(goodFocusRoot);
        expect(goodFocusResult.exitCode, goodFocusResult.errors.join("\n")).toBe(0);
    });

    it("enforces hardened static ESM extraction, src/ import containment, extended TS patterns, and skill .mjs rules", () => {
        const cycleRoot: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "src/a.ts": [
                "import DefaultB, {",
                "    VALUE_B",
                '} from "./b";',
                "export const VALUE_A: number = DefaultB + VALUE_B;",
                ""
            ].join("\n"),
            "src/b.ts": [
                'export const VALUE_B: number = 1; import{VALUE_A}from"./c";',
                "export default VALUE_A;",
                ""
            ].join("\n"),
            "src/c.ts": 'import{}from"./d";export const VALUE_A: number = 2;\n',
            "src/d.ts": 'import"./a";\n',
            "styles.css": VALID_CSS
        });
        const cycleResult: RuleCheckResult = runCheckRulesInProcess(cycleRoot);
        expect(cycleResult.exitCode).toBe(1);
        expect(cycleResult.errors.join("\n")).toContain("circular import");

        const typeIdentCycleRoot: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "src/x.ts": 'import { type } from "./y";\nexport const X: number = type;\n',
            "src/y.ts": 'import { X } from "./x";\nexport const type: number = X;\n',
            "styles.css": VALID_CSS
        });
        const typeIdentResult: RuleCheckResult =
            runCheckRulesInProcess(typeIdentCycleRoot);
        expect(typeIdentResult.exitCode).toBe(1);
        expect(typeIdentResult.errors.join("\n")).toContain("circular import");

        const badTsRoot: string = createFixtureWorkspace({
            ".agents/skills/demo/scripts/bad_skill.mjs": [
                'import lodash from "lodash";',
                "export const X = lodash;",
                ""
            ].join("\n"),
            "AGENTS.md": VALID_AGENTS_MD,
            "src/escape.ts": [
                'import pkg from "../package.json";',
                'export const A = 1;export*from"./other";',
                "export function bad(el: HTMLElement, file: unknown, prop: string): void {",
                '    el.setAttribute("STYLE", "color: red");',
                '    el.setAttr("Style", "margin: 0");',
                '    el.createEl("div", { attr: { "STYLE": "color: red" } });',
                '    el.style["color"] = "red";',
                '    el.style[prop] = "blue";',
                "    type Tup = [any, string];",
                "    type Cond<T> = T extends string ? any : never;",
                "    type Keys = keyof any;",
                "    globalThis.setTimeout(() => undefined, 10);",
                "    globalThis.clearTimeout(1);",
                "    globalThis.setInterval(() => undefined, 10);",
                "    globalThis.clearInterval(1);",
                "    const re1 = /\\u{0}/u;",
                "    const re2 = /\\u{1f}/u;",
                "    const re3 = /\\u{7f}/u;",
                "    const lb = /(?<=a)b/;",
                '    const cfg = ".obsidian/plugins";',
                "    const plat = navigator.platform;",
                "    const ua = navigator.userAgent;",
                "    const folder = file as TFolder;",
                "    const gDoc = globalThis.document;",
                '    el.innerHTML = "x";',
                '    el.outerHTML = "x";',
                '    el.insertAdjacentHTML("beforeend", "x");',
                '    activeDocument.createElementNS("http://www.w3.org/2000/svg", "svg");',
                "    void pkg; void re1; void re2; void re3; void lb; void cfg; void plat; void ua; void folder; void gDoc;",
                "    const typed: Tup | Cond<string> | Keys = null as unknown as Keys;",
                "    void typed;",
                "}",
                ""
            ].join("\n"),
            "styles.css": VALID_CSS
        });
        const badTsResult: RuleCheckResult = runCheckRulesInProcess(badTsRoot);
        const badTsText: string = badTsResult.errors.join("\n");
        expect(badTsResult.exitCode).toBe(1);
        expect(badTsText).toContain(
            ".agents/skills/demo/scripts/bad_skill.mjs: prohibited script import 'lodash'"
        );
        expect(badTsText).toContain(
            "src/escape.ts: prohibited relative import '../package.json' escaping src/"
        );
        expect(badTsText).toContain("src/escape.ts:2: forbidden barrel export");
        expect(badTsText).toContain("src/escape.ts:4: forbidden inline style mutation");
        expect(badTsText).toContain("src/escape.ts:5: forbidden inline style mutation");
        expect(badTsText).toContain("src/escape.ts:6: forbidden inline style mutation");
        expect(badTsText).toContain("src/escape.ts:7: forbidden inline style mutation");
        expect(badTsText).toContain("src/escape.ts:8: forbidden inline style mutation");
        expect(badTsText).toContain("src/escape.ts:9: forbidden explicit any type");
        expect(badTsText).toContain("src/escape.ts:10: forbidden explicit any type");
        expect(badTsText).toContain("src/escape.ts:11: forbidden explicit any type");
        expect(badTsText).toContain("src/escape.ts:12: forbidden bare timer call");
        expect(badTsText).toContain("src/escape.ts:13: forbidden bare timer call");
        expect(badTsText).toContain("src/escape.ts:14: forbidden bare timer call");
        expect(badTsText).toContain("src/escape.ts:15: forbidden bare timer call");
        expect(badTsText).toContain("src/escape.ts:16: forbidden control-character regex literal");
        expect(badTsText).toContain("src/escape.ts:17: forbidden control-character regex literal");
        expect(badTsText).toContain("src/escape.ts:18: forbidden control-character regex literal");
        expect(badTsText).toContain("src/escape.ts:19: forbidden regex lookbehind");
        expect(badTsText).toContain("src/escape.ts:20: hardcoded .obsidian path");
        expect(badTsText).toContain("src/escape.ts:21: forbidden navigator platform sniffing");
        expect(badTsText).toContain("src/escape.ts:22: forbidden navigator platform sniffing");
        expect(badTsText).toContain("src/escape.ts:23: forbidden TFile or TFolder type cast");
        expect(badTsText).toContain("src/escape.ts:24: forbidden global document reference");
        expect(badTsText).toContain("src/escape.ts:25: forbidden DOM HTML sink");
        expect(badTsText).toContain("src/escape.ts:26: forbidden DOM HTML sink");
        expect(badTsText).toContain("src/escape.ts:27: forbidden DOM HTML sink");
        expect(badTsText).toContain("src/escape.ts:28: forbidden native DOM creation call");
    });

    it("disambiguates contextual 'of' division outside for(...) from for...of regex iterables (SEC-08a)", () => {
        const badRoot: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "src/of_division.ts": [
                "export function check(): number {",
                "    const of = 10;",
                '    const a = of / 2; fetch("https://evil.example"); const b = 1 / 2;',
                '    if (of / 2 > 1) { fetch("https://evil2.example"); const c = 1 / 2; void c; }',
                '    for (let i = 0; i < of / 2; i += 1) { fetch("https://evil3.example"); const d = 1 / 2; void d; }',
                '    for (const x of [of / 2]) { fetch("https://evil4.example"); const e = x / 2; void e; }',
                "    return a + b;",
                "}",
                ""
            ].join("\n"),
            "styles.css": VALID_CSS
        });
        const badResult: RuleCheckResult = runCheckRulesInProcess(badRoot);
        const badText: string = badResult.errors.join("\n");
        expect(badResult.exitCode).toBe(1);
        expect(badText).toContain("src/of_division.ts:3: forbidden fetch or XMLHttpRequest");
        expect(badText).toContain("src/of_division.ts:4: forbidden fetch or XMLHttpRequest");
        expect(badText).toContain("src/of_division.ts:5: forbidden fetch or XMLHttpRequest");
        expect(badText).toContain("src/of_division.ts:6: forbidden fetch or XMLHttpRequest");

        const goodRoot: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "src/for_of_regex.ts": [
                "export async function scan(input: string, asyncGen: (m: RegExpExecArray | null) => AsyncIterable<string>): Promise<number> {",
                "    let total = 0;",
                '    for (const part of /fetch("x")/.exec(input) ?? []) {',
                "        total += part.length;",
                "    }",
                '    for await (const part of asyncGen(/eval("1")/.exec(input))) {',
                "        total += part.length;",
                "    }",
                "    return total;",
                "}",
                ""
            ].join("\n"),
            "styles.css": VALID_CSS
        });
        const goodResult: RuleCheckResult = runCheckRulesInProcess(goodRoot);
        expect(goodResult.exitCode, goodResult.errors.join("\n")).toBe(0);
    });

    it("detects activeDocument/ownerDocument.write, activeWindow/self sinks, direct Function(), and indirect eval (SEC-08b)", () => {
        const badRoot: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "scripts/bad_dynamic.mjs": [
                'const f1 = Function("return 1");',
                'const e1 = (0, eval)("1");',
                "const e2 = globalThis.eval;",
                'const f2 = globalThis.Function("return 2");',
                "void f1; void e1; void e2; void f2;",
                ""
            ].join("\n"),
            "src/sinks_bad.ts": [
                "export async function sinks(el: HTMLElement): Promise<void> {",
                '    activeDocument.write("<b>x</b>");',
                '    activeDocument.writeln("<b>y</b>");',
                '    el.ownerDocument.write("<b>z</b>");',
                '    el.ownerDocument.writeln("<b>w</b>");',
                '    await activeWindow.fetch("https://evil.example");',
                '    await self.fetch("https://evil.example");',
                "    const x1 = new activeWindow.XMLHttpRequest();",
                "    const x2 = new self.XMLHttpRequest();",
                '    activeWindow.setTimeout("alert(1)", 0);',
                '    activeWindow.setInterval("alert(1)", 0);',
                '    self.setTimeout("alert(1)", 0);',
                "    self.setTimeout(() => undefined, 10);",
                "    self.clearTimeout(1);",
                "    self.setInterval(() => undefined, 10);",
                "    self.clearInterval(1);",
                '    const fn1 = Function("return 1");',
                '    const fn2 = window.Function("return 2");',
                '    const fn3 = activeWindow.Function("return 3");',
                '    const fn4 = self.Function("return 4");',
                '    const ev1 = (0, eval)("1");',
                "    const ev2 = eval;",
                '    const ev3 = window.eval("1");',
                '    const ev4 = activeWindow.eval("1");',
                '    const ev5 = self.eval("1");',
                "    const ev6 = el.isConnected ? eval : undefined;",
                "    const ev7 = { eval };",
                "    const ev8 = { eval: eval };",
                "    void x1; void x2; void fn1; void fn2; void fn3; void fn4; void ev1; void ev2; void ev3; void ev4; void ev5; void ev6; void ev7; void ev8;",
                "}",
                ""
            ].join("\n"),
            "styles.css": VALID_CSS
        });
        const badResult: RuleCheckResult = runCheckRulesInProcess(badRoot);
        const badText: string = badResult.errors.join("\n");
        expect(badResult.exitCode).toBe(1);
        expect(badText).toContain("scripts/bad_dynamic.mjs:1: forbidden dynamic code execution");
        expect(badText).toContain("scripts/bad_dynamic.mjs:2: forbidden dynamic code execution");
        expect(badText).toContain("scripts/bad_dynamic.mjs:3: forbidden dynamic code execution");
        expect(badText).toContain("scripts/bad_dynamic.mjs:4: forbidden dynamic code execution");
        expect(badText).toContain("src/sinks_bad.ts:2: forbidden DOM sink document.write");
        expect(badText).toContain("src/sinks_bad.ts:3: forbidden DOM sink document.write");
        expect(badText).toContain("src/sinks_bad.ts:4: forbidden DOM sink document.write");
        expect(badText).toContain("src/sinks_bad.ts:5: forbidden DOM sink document.write");
        expect(badText).toContain("src/sinks_bad.ts:6: forbidden fetch or XMLHttpRequest");
        expect(badText).toContain("src/sinks_bad.ts:7: forbidden fetch or XMLHttpRequest");
        expect(badText).toContain("src/sinks_bad.ts:8: forbidden fetch or XMLHttpRequest");
        expect(badText).toContain("src/sinks_bad.ts:9: forbidden fetch or XMLHttpRequest");
        expect(badText).toContain("src/sinks_bad.ts:10: forbidden string timer execution");
        expect(badText).toContain("src/sinks_bad.ts:11: forbidden string timer execution");
        expect(badText).toContain("src/sinks_bad.ts:12: forbidden string timer execution");
        expect(badText).toContain("src/sinks_bad.ts:13: forbidden bare timer call");
        expect(badText).toContain("src/sinks_bad.ts:14: forbidden bare timer call");
        expect(badText).toContain("src/sinks_bad.ts:15: forbidden bare timer call");
        expect(badText).toContain("src/sinks_bad.ts:16: forbidden bare timer call");
        expect(badText).toContain("src/sinks_bad.ts:17: forbidden dynamic code execution");
        expect(badText).toContain("src/sinks_bad.ts:18: forbidden dynamic code execution");
        expect(badText).toContain("src/sinks_bad.ts:19: forbidden dynamic code execution");
        expect(badText).toContain("src/sinks_bad.ts:20: forbidden dynamic code execution");
        expect(badText).toContain("src/sinks_bad.ts:21: forbidden dynamic code execution");
        expect(badText).toContain("src/sinks_bad.ts:22: forbidden dynamic code execution");
        expect(badText).toContain("src/sinks_bad.ts:23: forbidden dynamic code execution");
        expect(badText).toContain("src/sinks_bad.ts:24: forbidden dynamic code execution");
        expect(badText).toContain("src/sinks_bad.ts:25: forbidden dynamic code execution");
        expect(badText).toContain("src/sinks_bad.ts:26: forbidden dynamic code execution");
        expect(badText).toContain("src/sinks_bad.ts:27: forbidden dynamic code execution");
        expect(badText).toContain("src/sinks_bad.ts:28: forbidden dynamic code execution");

        const goodRoot: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "scripts/good_eval_prop.mjs": [
                "export function run(engine) {",
                '    return engine.eval("x");',
                "}",
                ""
            ].join("\n"),
            "src/sinks_good.ts": [
                "export function safe(engine: { eval: (s: string) => number; self: { fetch: () => void; setTimeout: (fn: () => void, ms: number) => void } }, val: unknown): number {",
                "    const evaluator = engine.eval('expr');",
                "    engine.self.fetch();",
                "    engine.self.setTimeout(() => undefined, 0);",
                "    const timerId = window.setTimeout(() => undefined, 10);",
                "    window.clearTimeout(timerId);",
                "    const winTimer = activeWindow.setTimeout(() => undefined, 10);",
                "    activeWindow.clearTimeout(winTimer);",
                "    const isFn = val instanceof Function;",
                "    return isFn ? evaluator : 0;",
                "}",
                ""
            ].join("\n"),
            "styles.css": VALID_CSS
        });
        const goodResult: RuleCheckResult = runCheckRulesInProcess(goodRoot);
        expect(goodResult.exitCode, goodResult.errors.join("\n")).toBe(0);
    });

    it("rejects Obsidian setCssProps() and setAttrs({ style }) inline-style mutations (BUG-12a)", () => {
        const badRoot: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "src/obsidian_style_bad.ts": [
                "export function bad(el: HTMLElement): void {",
                '    el.setCssProps({ "--vaultdav-w": "10px" });',
                '    el.setAttrs({ style: "color: red" });',
                '    el.setAttrs({ "style": "margin: 0" });',
                "    el.setAttrs({",
                '        role: "button",',
                '        "STYLE": "display: none"',
                "    });",
                "}",
                ""
            ].join("\n"),
            "styles.css": VALID_CSS
        });
        const badResult: RuleCheckResult = runCheckRulesInProcess(badRoot);
        const badText: string = badResult.errors.join("\n");
        expect(badResult.exitCode).toBe(1);
        expect(badText).toContain("src/obsidian_style_bad.ts:2: forbidden inline style mutation");
        expect(badText).toContain("src/obsidian_style_bad.ts:3: forbidden inline style mutation");
        expect(badText).toContain("src/obsidian_style_bad.ts:4: forbidden inline style mutation");
        expect(badText).toContain("src/obsidian_style_bad.ts:5: forbidden inline style mutation");

        const goodRoot: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "src/obsidian_style_good.ts": [
                "export function good(el: HTMLElement): void {",
                '    el.setAttrs({ role: "button", title: "style: none", "data-style": "ok" });',
                "}",
                ""
            ].join("\n"),
            "styles.css": VALID_CSS
        });
        const goodResult: RuleCheckResult = runCheckRulesInProcess(goodRoot);
        expect(goodResult.exitCode, goodResult.errors.join("\n")).toBe(0);
    });

    it("rejects CSS outline initial/unset suppressions and negated prefers-reduced-motion media queries (BUG-12b, BUG-12c)", () => {
        const badOutlineRoot: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "styles.css": [
                ".vaultdav-initial {",
                "    outline: initial;",
                "}",
                ".vaultdav-unset {",
                "    outline: unset;",
                "}",
                ".vaultdav-style-initial {",
                "    outline-style: initial;",
                "}",
                ".vaultdav-style-unset {",
                "    outline-style: unset;",
                "}",
                ".vaultdav-btn-unset {",
                "    box-shadow: none;",
                "}",
                ".vaultdav-btn-unset:focus-visible {",
                "    outline: unset;",
                "}",
                ".vaultdav-btn-initial {",
                "    box-shadow: none;",
                "}",
                ".vaultdav-btn-initial:focus-visible {",
                "    outline: initial;",
                "}",
                ""
            ].join("\n")
        });
        const badOutlineResult: RuleCheckResult = runCheckRulesInProcess(badOutlineRoot);
        const badOutlineText: string = badOutlineResult.errors.join("\n");
        expect(badOutlineResult.exitCode).toBe(1);
        expect(badOutlineText).toContain("styles.css:2: forbidden focus outline suppression");
        expect(badOutlineText).toContain("styles.css:5: forbidden focus outline suppression");
        expect(badOutlineText).toContain("styles.css:8: forbidden focus outline suppression");
        expect(badOutlineText).toContain("styles.css:11: forbidden focus outline suppression");
        expect(badOutlineText).toContain("styles.css:17: forbidden focus outline suppression");
        expect(badOutlineText).toContain("styles.css:23: forbidden focus outline suppression");
        expect(badOutlineText).toContain("box-shadow reset on '.vaultdav-btn-unset'");
        expect(badOutlineText).toContain("box-shadow reset on '.vaultdav-btn-initial'");

        const badMotionRoot: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "styles.css": [
                ".vaultdav-anim {",
                "    transition: opacity 150ms ease;",
                "}",
                "@media not (prefers-reduced-motion: reduce) {",
                "    .vaultdav-anim {",
                "        transition: none;",
                "    }",
                "}",
                "@media not all and (prefers-reduced-motion: reduce) {",
                "    .vaultdav-anim {",
                "        transition: none;",
                "    }",
                "}",
                "@media screen and (not (prefers-reduced-motion: reduce)) {",
                "    .vaultdav-anim {",
                "        transition: none;",
                "    }",
                "}",
                ""
            ].join("\n")
        });
        const badMotionResult: RuleCheckResult = runCheckRulesInProcess(badMotionRoot);
        expect(badMotionResult.exitCode).toBe(1);
        expect(badMotionResult.errors.join("\n")).toContain(
            "'transition' requires a @media (prefers-reduced-motion: reduce) rule"
        );

        const goodScreenMotionRoot: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "styles.css": [
                ".vaultdav-anim {",
                "    transition: opacity 150ms ease;",
                "}",
                "@media screen and (prefers-reduced-motion: reduce) {",
                "    .vaultdav-anim {",
                "        transition: none;",
                "    }",
                "}",
                ""
            ].join("\n")
        });
        const goodScreenMotionResult: RuleCheckResult =
            runCheckRulesInProcess(goodScreenMotionRoot);
        expect(
            goodScreenMotionResult.exitCode,
            goodScreenMotionResult.errors.join("\n")
        ).toBe(0);

        const goodCommaMotionRoot: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "styles.css": [
                ".vaultdav-anim {",
                "    animation: vaultdav-fade 200ms ease;",
                "}",
                "@media not print, (prefers-reduced-motion: reduce) {",
                "    .vaultdav-anim {",
                "        animation: none;",
                "    }",
                "}",
                ""
            ].join("\n")
        });
        const goodCommaMotionResult: RuleCheckResult =
            runCheckRulesInProcess(goodCommaMotionRoot);
        expect(
            goodCommaMotionResult.exitCode,
            goodCommaMotionResult.errors.join("\n")
        ).toBe(0);
    });

    it("eliminates false positives in CSS attribute selectors, TS for...of expressions, and document property keys while preserving true positives (BUG-12d)", () => {
        const goodRoot: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "src/no_false_positives.ts": [
                "export interface DocHolder {",
                "    document: Document;",
                "    readonly title: string;",
                "}",
                "export interface MultilineDocHolder {",
                "    title: string",
                "    document?: Document",
                "}",
                "export function iterate(obj: Record<string, unknown>, a: string[], b: string[]): DocHolder {",
                '    for (const item of ("x" in obj ? a : b)) {',
                "        void item;",
                "    }",
                '    for (const item of "x" in obj ? a : b) {',
                "        void item;",
                "    }",
                '    for (let i = ("x" in obj ? 0 : 1); i < a.length; i += 1) {',
                "        void i;",
                "    }",
                '    const sample = { document: "x" };',
                "    void sample;",
                '    return { title: "ok", document: activeDocument };',
                "}",
                ""
            ].join("\n"),
            "styles.css": [
                '.vaultdav-link[href="#section"] {',
                "    color: var(--text-normal);",
                "}",
                '.vaultdav-item[data-glob="*"] {',
                "    color: var(--text-normal);",
                "}",
                '.vaultdav-item[data-expr="a * b"] {',
                "    color: var(--text-normal);",
                "}",
                '.vaultdav-item[data-x*="foo"] {',
                "    color: var(--text-normal);",
                "}",
                '.vaultdav-item[data-note=":has(x)"] {',
                "    color: var(--text-normal);",
                "}",
                ""
            ].join("\n")
        });
        const goodResult: RuleCheckResult = runCheckRulesInProcess(goodRoot);
        expect(goodResult.exitCode, goodResult.errors.join("\n")).toBe(0);

        const badRoot: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "src/true_positives.ts": [
                "export function bad(cond: boolean, fallback: Document, obj: Record<string, unknown>, val: unknown): Document {",
                "    const d1 = cond ? document : fallback;",
                "    const d2 = cond ?",
                "        document :",
                "        fallback;",
                "    const d3 = cond ? fallback || document : fallback;",
                "    const d4 = { document };",
                "    const d5 = { document: document };",
                "    const d6 = self.document;",
                "    switch (val) {",
                "        case document:",
                "            break;",
                "        default:",
                "            break;",
                "    }",
                "    for (const key in obj) {",
                "        void key;",
                "    }",
                "    for (const of in obj) {",
                "        void of;",
                "    }",
                "    void d1; void d2; void d3; void d4; void d5; void d6;",
                "    return fallback;",
                "}",
                ""
            ].join("\n"),
            "styles.css": [
                '.vaultdav-item[data-x="1"] * {',
                "    color: var(--text-normal);",
                "}",
                '.vaultdav-item[data-x="1"]#bad {',
                "    color: var(--text-normal);",
                "}",
                '.vaultdav-item[data-x="1"]:has(.vaultdav-y) {',
                "    color: var(--text-normal);",
                "}",
                '.vaultdav-item[class*="bad"] {',
                "    color: var(--text-normal);",
                "}",
                ""
            ].join("\n")
        });
        const badResult: RuleCheckResult = runCheckRulesInProcess(badRoot);
        const badText: string = badResult.errors.join("\n");
        expect(badResult.exitCode).toBe(1);
        expect(badText).toContain("src/true_positives.ts:2: forbidden global document reference");
        expect(badText).toContain("src/true_positives.ts:4: forbidden global document reference");
        expect(badText).toContain("src/true_positives.ts:6: forbidden global document reference");
        expect(badText).toContain("src/true_positives.ts:7: forbidden global document reference");
        expect(badText).toContain("src/true_positives.ts:8: forbidden global document reference");
        expect(badText).toContain("src/true_positives.ts:9: forbidden global document reference");
        expect(badText).toContain("src/true_positives.ts:11: forbidden global document reference");
        expect(badText).toContain("src/true_positives.ts:16: forbidden for...in loop");
        expect(badText).toContain("src/true_positives.ts:19: forbidden for...in loop");
        expect(badText).toContain("styles.css:1: forbidden universal '*' selector");
        expect(badText).toContain("styles.css:4: forbidden ID selector");
        expect(badText).toContain("styles.css:7: forbidden :has() pseudo-class selector");
        expect(badText).toContain("styles.css:10: forbidden attribute-substring [class*=] selector");
    });
});
