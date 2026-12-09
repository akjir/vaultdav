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

    it("rejects unscoped CSS selectors, !important, and hardcoded color literals in styles.css", () => {
        const root: string = createFixtureWorkspace({
            "AGENTS.md": VALID_AGENTS_MD,
            "styles.css": [
                ".setting-item {",
                "    color: #ffffff !important;",
                "}",
                "@container (min-width: 680px) {",
                "    .vaultdav-panel {",
                "        background: rgba(0, 0, 0, 0.5);",
                "    }",
                "}",
                ""
            ].join("\n")
        });

        const result: ChildProcessResult = runCheckRules(["--root", root]);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("unscoped CSS selector '.setting-item'");
        expect(result.stderr).toContain("forbidden !important override");
        expect(result.stderr).toContain("hardcoded color literal");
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
            ".agents/proposals/bad-name.md": VALID_DRAFT_PROPOSAL,
            ".agents/proposals/002-incomplete.md":
                "# Proposal 002: Incomplete\n\n- **Status:** Draft\n",
            "AGENTS.md": VALID_AGENTS_MD
        });

        const result: ChildProcessResult = runCheckRules(["--root", root]);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("invalid proposal filename");
        expect(result.stderr).toContain("missing '- **Date:** YYYY-MM-DD' header");
        expect(result.stderr).toContain("missing '- **Scope:** ...' header");
        expect(result.stderr).toContain("missing required section '## 1. Objective'");
    });

    it("exits with code 2 on unknown CLI arguments", () => {
        const result: ChildProcessResult = runCheckRules(["--invalid-flag"]);
        expect(result.status).toBe(2);
        expect(result.stderr).toContain("Unknown argument");
    });
});
