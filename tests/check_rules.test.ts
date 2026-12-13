import { afterEach, beforeAll, describe, expect, it } from "vitest";

interface ChildProcessResult {
    status: number | null;
    stderr: string;
    stdout: string;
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
        childProcess = (await import(cpName)) as NodeChildProcessModule;
        fsModule = (await import(fsName)) as NodeFsModule;
        osModule = (await import(osName)) as NodeOsModule;
        pathModule = (await import(pathName)) as NodePathModule;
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
});
