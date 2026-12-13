import { afterEach, beforeAll, describe, expect, it } from "vitest";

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

function runCheckRules(args: string[]): ChildProcessResult {
    if (childProcess === null) {
        throw new Error("child_process module was not initialized.");
    }
    return childProcess.spawnSync("node", ["scripts/check-rules.mjs", ...args], {
        encoding: "utf8"
    });
}

describe("scripts/check-rules.mjs automated rule checker", () => {
    beforeAll(async () => {
        const cpName: string = "node:child_process";
        const fsName: string = "node:fs";
        const osName: string = "node:os";
        const pathName: string = "node:path";
        const utilsPath: string = "../scripts/rules/utils.mjs";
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

    it("passes on the live VaultDAV repository", () => {
        const result: ChildProcessResult = runCheckRules([]);
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain("Rule check passed");
    });

    it("passes on a valid synthetic workspace including type-only mutual imports", () => {
        const root: string = createFixtureWorkspace({
            ".agents/proposals/001-example-feature.md": VALID_DRAFT_PROPOSAL,
            ".agents/proposals/BOARD.md": VALID_BOARD_MD,
            "AGENTS.md": VALID_AGENTS_MD,
            "src/a.ts":
                'import type { TypeB } from "./b";\nexport interface TypeA {\n    b?: TypeB;\n}\nexport const VALUE_A: number = 1;\n',
            "src/b.ts":
                'import { VALUE_A, type TypeA } from "./a";\nexport interface TypeB {\n    a?: TypeA;\n}\nexport const VALUE_B: number = VALUE_A + 1;\n',
            "styles.css": VALID_CSS
        });

        const result: ChildProcessResult = runCheckRules(["--root", root]);
        expect(result.status, result.stderr).toBe(0);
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

        const result: ChildProcessResult = runCheckRules(["--root", root]);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("circular import");
    });

    it("checks scripts/*.mjs for size advisories, barrel exports, suppressions, and circular imports", () => {
        const oversizedBody: string = Array.from(
            { length: 905 },
            (_unused: unknown, index: number): string =>
                `export const LINE_${index} = ${index};`
        ).join("\n") + "\n";
        const advisoryRoot: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "scripts/large.mjs": oversizedBody,
            "styles.css": VALID_CSS
        });

        const advisoryResult: ChildProcessResult = runCheckRules([
            "--root",
            advisoryRoot,
            "--show-advisories"
        ]);
        expect(advisoryResult.status, advisoryResult.stderr).toBe(0);
        expect(advisoryResult.stdout).toContain("scripts/large.mjs: 905 lines (> 900)");

        const badScriptsRoot: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "scripts/a.mjs":
                'import { B } from "./b.mjs";\nexport * from "./b.mjs";\nexport const A = B;\n',
            "scripts/b.mjs":
                'import { A } from "./a.mjs";\n// eslint-disable-next-line\nexport const B = A;\n',
            "styles.css": VALID_CSS
        });

        const badScriptsResult: ChildProcessResult = runCheckRules([
            "--root",
            badScriptsRoot
        ]);
        expect(badScriptsResult.status).toBe(1);
        expect(badScriptsResult.stderr).toContain("Script module circular import");
        expect(badScriptsResult.stderr).toContain("forbidden barrel export");
        expect(badScriptsResult.stderr).toContain("forbidden eslint-disable directive");
    });

    it("rejects external imports, barrel exports, suppressions, and forbidden sinks in src/", () => {
        const root: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "src/bad.ts": [
                'import fs from "node:fs";',
                'export * from "./other";',
                "// @ts-expect-error bypass",
                'const unsafe: any = eval("1");',
                'console.log(fs, unsafe);',
                ""
            ].join("\n"),
            "styles.css": VALID_CSS
        });

        const result: ChildProcessResult = runCheckRules(["--root", root]);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("prohibited external or Node import");
        expect(result.stderr).toContain("forbidden barrel export");
        expect(result.stderr).toContain("forbidden TypeScript suppression");
        expect(result.stderr).toContain("forbidden explicit any type");
        expect(result.stderr).toContain("forbidden dynamic code execution");
        expect(result.stderr).toContain("forbidden console.log or console.info");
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
                ".vaultdav-panel [class*=\"bad\"] {",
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
                "    src: url(\"https://example.com/font.woff2\");",
                "}",
                ""
            ].join("\n")
        });

        const result: ChildProcessResult = runCheckRules(["--root", root]);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("unscoped CSS selector '.setting-item'");
        expect(result.stderr).toContain("unscoped CSS selector '.vaultdav-'");
        expect(result.stderr).toContain("forbidden universal '*' selector");
        expect(result.stderr).toContain("forbidden ID selector");
        expect(result.stderr).toContain("forbidden attribute-substring [class*=] selector");
        expect(result.stderr).toContain("forbidden :has() pseudo-class selector");
        expect(result.stderr).toContain("excessive CSS selector depth");
        expect(result.stderr).toContain("unscoped CSS custom property '--local-gap'");
        expect(result.stderr).toContain("forbidden !important override");
        expect(result.stderr).toContain("hardcoded color literal");
        expect(result.stderr).toContain("hardcoded CSS named color");
        expect(result.stderr).toContain("forbidden focus outline suppression");
        expect(result.stderr).toContain("deprecated word-break: break-word");
        expect(result.stderr).toContain("hardcoded high z-index");
        expect(result.stderr).toContain("unscoped CSS selector '.unscoped-in-layer'");
        expect(result.stderr).toContain("unscoped @keyframes name 'spin'");
        expect(result.stderr).toContain("forbidden external CSS url() resource");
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

        const result: ChildProcessResult = runCheckRules(["--root", root]);
        expect(result.status, result.stderr).toBe(0);
    });

    it("rejects inline style mutations in src/ TypeScript files", () => {
        const root: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "src/inline_bad.ts": [
                "export function mutate(el: HTMLElement): void {",
                "    el.style.color = 'red';",
                "    el.style.setProperty('--x', '1');",
                "    el.setAttribute('style', 'margin: 0');",
                "    el.setCssStyles({ display: 'none' });",
                "    el.createEl('div', { attr: { style: 'color: red' } });",
                "}",
                ""
            ].join("\n"),
            "styles.css": VALID_CSS
        });

        const result: ChildProcessResult = runCheckRules(["--root", root]);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("forbidden inline style mutation");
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

        const result: ChildProcessResult = runCheckRules(["--root", root]);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("forbidden explicit any type");
        expect(result.stderr).toContain("forbidden var declaration");
        expect(result.stderr).toContain("forbidden control-character regex literal");
        expect(result.stderr).toContain("forbidden bare timer call");
        expect(result.stderr).toContain("forbidden native DOM creation call");
        expect(result.stderr).toContain("legacy Object.prototype.hasOwnProperty");
        expect(result.stderr).toContain("forbidden delete operator");
        expect(result.stderr).toContain("forbidden for...in loop");
        expect(result.stderr).toContain("forbidden debugger statement");
        expect(result.stderr).toContain("esbuild.config.mjs:1: forbidden TypeScript suppression");
        expect(result.stderr).toContain("esbuild.config.mjs:2: forbidden var declaration");
        expect(result.stderr).toContain("esbuild.config.mjs:3: forbidden dynamic code execution");
    });

    it("does not trigger false positives on syntax keywords inside string literals or property names", () => {
        const root: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "src/safe_strings.ts": [
                "export function buildMessages(map: Map<string, string>): string[] {",
                "    map.delete('key');",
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

        const result: ChildProcessResult = runCheckRules(["--root", root]);
        expect(result.status, result.stderr).toBe(0);
    });

    it("rejects CRLF, missing EOF newline, trailing whitespace, and oversized AGENTS.md", () => {
        const root: string = createFixtureWorkspace({
            "AGENTS.md": "a".repeat(24_001) + "\n",
            "src/hygiene.ts": "export const X: number = 1;  \r\nexport const Y: number = 2;"
        });

        const result: ChildProcessResult = runCheckRules(["--root", root]);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("AGENTS.md:");
        expect(result.stderr).toContain("exceeds limit");
        expect(result.stderr).toContain("contains CRLF line endings");
        expect(result.stderr).toContain("missing trailing EOF newline");
        expect(result.stderr).toContain("trailing whitespace");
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

        const result: ChildProcessResult = runCheckRules(["--root", root]);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("invalid proposal filename");
        expect(result.stderr).toContain("missing '- **Date:** YYYY-MM-DD' header");
        expect(result.stderr).toContain("missing '- **Scope:** ...' header");
        expect(result.stderr).toContain("missing required section '## 1. Objective'");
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

        const result: ChildProcessResult = runCheckRules(["--root", root]);
        expect(result.status, result.stderr).toBe(0);
    });

    it("rejects missing BOARD.md when proposal files exist", () => {
        const root: string = createFixtureWorkspace({
            ".agents/proposals/001-example-feature.md": VALID_DRAFT_PROPOSAL,
            "AGENTS.md": VALID_AGENTS_MD
        });

        const result: ChildProcessResult = runCheckRules(["--root", root]);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(".agents/proposals/BOARD.md: missing proposal board file");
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

        const result: ChildProcessResult = runCheckRules(["--root", root]);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("duplicate proposal entry");
        expect(result.stderr).toContain("status 'Implemented' does not belong under '### Active Proposals'");
        expect(result.stderr).toContain("target '099-missing.md' does not exist");
        expect(result.stderr).toContain("date mismatch");
        expect(result.stderr).toContain("status mismatch");
        expect(result.stderr).toContain("003-unlisted-feature.md");
        expect(result.stderr).toContain("missing from .agents/proposals/BOARD.md");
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

        const result: ChildProcessResult = runCheckRules(["--root", root]);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("does not match target file ID");
        expect(result.stderr).toContain("missing required section '### Completed Proposals'");
    });

    it("exits with code 2 on unknown CLI arguments", () => {
        const result: ChildProcessResult = runCheckRules(["--invalid-flag"]);
        expect(result.status).toBe(2);
        expect(result.stderr).toContain("Unknown argument");
    });

    it("strips CSS and JS/TS comments accurately with a single-pass lexer preserving strings, regexes, templates, and newlines", () => {
        expect(rulesUtils).not.toBeNull();
        if (rulesUtils === null) {
            return;
        }
        const cssInput: string = [
            '.vaultdav-a { content: "/*"; }',
            "/* block \"quote\" \n comment */",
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

        const result: ChildProcessResult = runCheckRules(["--root", root]);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("src/comment_bypass.ts:2: forbidden fetch or XMLHttpRequest");
        expect(result.stderr).toContain("src/comment_bypass.ts:5: forbidden dynamic code execution");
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

        const badResult: ChildProcessResult = runCheckRules(["--root", badRoot]);
        expect(badResult.status).toBe(1);
        expect(badResult.stderr).toContain("styles.css:5: hardcoded CSS named color 'red'");
        expect(badResult.stderr).toContain("styles.css:7: forbidden focus outline suppression");
        expect(badResult.stderr).toContain("styles.css:9: hardcoded high z-index '999'");
        expect(badResult.stderr).toContain("styles.css:11: deprecated word-break: break-word");
        expect(badResult.stderr).toContain("styles.css:15: physical RTL-unsafe CSS property 'margin-left'");
        expect(badResult.stderr).toContain("styles.css:16: physical RTL-unsafe CSS property 'padding-right'");
        expect(badResult.stderr).toContain("styles.css:17: physical RTL-unsafe CSS property 'border-left'");
        expect(badResult.stderr).toContain("styles.css:18: physical RTL-unsafe CSS property 'border-right-width'");
        expect(badResult.stderr).toContain("styles.css:19: physical RTL-unsafe declaration 'text-align: left'");
        expect(badResult.stderr).toContain("styles.css:20: user-select requires -webkit-user-select");
        expect(badResult.stderr).toContain("styles.css:21: unscoped CSS selector '.unscoped-child'");
        expect(badResult.stderr).toContain("hardcoded CSS named color 'blue'");
        expect(badResult.stderr).toContain("hardcoded CSS named color 'gray'");
        expect(badResult.stderr).toContain("hardcoded CSS named color 'navy'");
        expect(badResult.stderr).toContain("hardcoded CSS named color 'orange'");
        expect(badResult.stderr).toContain("styles.css:27: forbidden ID selector");
        expect(badResult.stderr).toContain("styles.css:28: physical RTL-unsafe declaration 'text-align: right'");
        expect(badResult.stderr).toContain("styles.css:30: forbidden :has() pseudo-class selector");
        expect(badResult.stderr).toContain("prefers-reduced-motion: reduce");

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

        const goodResult: ChildProcessResult = runCheckRules(["--root", goodRoot]);
        expect(goodResult.status, goodResult.stderr).toBe(0);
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

        const result: ChildProcessResult = runCheckRules(["--root", badRoot]);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("scripts/bad_imports.mjs: prohibited script import 'fs'");
        expect(result.stderr).toContain("scripts/bad_imports.mjs: prohibited script import 'lodash'");
        expect(result.stderr).toContain("scripts/bad_imports.mjs:3: forbidden regex lookbehind");
        expect(result.stderr).toContain("scripts/bad_imports.mjs:4: forbidden while (true) loop");
        expect(result.stderr).toContain("src/hardened_bad.ts:2: forbidden fetch or XMLHttpRequest");
        expect(result.stderr).toContain("src/hardened_bad.ts:3: forbidden fetch or XMLHttpRequest");
        expect(result.stderr).toContain("src/hardened_bad.ts:4: forbidden explicit any type");
        expect(result.stderr).toContain("src/hardened_bad.ts:5: forbidden explicit any type");
        expect(result.stderr).toContain("src/hardened_bad.ts:6: forbidden explicit any type");
        expect(result.stderr).toContain("src/hardened_bad.ts:7: forbidden bare timer call");
        expect(result.stderr).toContain("src/hardened_bad.ts:9: forbidden delete operator");
        expect(result.stderr).toContain("src/hardened_bad.ts:10: forbidden inline style mutation");
        expect(result.stderr).toContain("src/hardened_bad.ts:15: forbidden inline style mutation");
        expect(result.stderr).toContain("src/hardened_bad.ts:19: forbidden string timer execution");
        expect(result.stderr).toContain("src/hardened_bad.ts:23: forbidden while (true) loop");
        expect(result.stderr).toContain("src/hardened_bad.ts:26: forbidden global document reference");
        expect(result.stderr).toContain("src/hardened_bad.ts:27: forbidden global document reference");
        expect(result.stderr).toContain("src/hardened_bad.ts:28: forbidden TFile or TFolder type cast");
        expect(result.stderr).toContain("src/hardened_bad.ts:29: forbidden detachLeavesOfType call");
        expect(result.stderr).toContain("src/hardened_bad.ts:30: deprecated ButtonComponent.setWarning()");
        expect(result.stderr).toContain("src/hardened_bad.ts:31: forbidden CommonJS require() call");
        expect(result.stderr).toContain("src/hardened_bad.ts:32: forbidden dynamic import()");
        expect(result.stderr).toContain("src/hardened_bad.ts:33: forbidden dynamic import()");
        expect(result.stderr).toContain("src/hardened_bad.ts:34: forbidden dynamic import() with non-relative specifier 'obsidian'");
        expect(result.stderr).toContain("src/hardened_bad.ts: prohibited external or Node import 'node:fs'");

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

        const goodResult: ChildProcessResult = runCheckRules(["--root", goodRoot]);
        expect(goodResult.status, goodResult.stderr).toBe(0);
    });

    it("rejects standalone CR line endings and multiple trailing EOF newlines", () => {
        const root: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "src/cr_only.ts": "export const A: number = 1;\rexport const B: number = 2;\n",
            "src/double_eof.ts": "export const C: number = 3;\n\n",
            "styles.css": VALID_CSS
        });

        const result: ChildProcessResult = runCheckRules(["--root", root]);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("src/cr_only.ts: contains CR");
        expect(result.stderr).toContain("src/double_eof.ts: multiple trailing EOF newlines");
    });
});
