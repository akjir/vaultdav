import path from "node:path";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";

const ALL_IMPORTS_REGEX = /.*/;
const SRC_DIR = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "src"
);
const ZERO_EXTERNAL_DEPENDENCIES_PLUGIN = Object.freeze({
    name: "zero-external-dependencies",
    setup(build) {
        build.onResolve({ filter: ALL_IMPORTS_REGEX }, (args) => {
            if (args.kind === "entry-point") {
                return null;
            }
            if (args.path === "obsidian") {
                return { external: true, path: "obsidian" };
            }
            if (args.path.startsWith("./") || args.path.startsWith("../")) {
                const resolvedTarget = path.resolve(args.resolveDir, args.path);
                if (isPathInsideDir(resolvedTarget, SRC_DIR)) {
                    return null;
                }
                return {
                    errors: [
                        {
                            text: `Relative import "${args.path}" escapes src/. Only "obsidian" and relative imports within src/ are allowed.`
                        }
                    ]
                };
            }
            return {
                errors: [
                    {
                        text: `External dependency "${args.path}" is prohibited. Only "obsidian" and relative imports within src/ are allowed.`
                    }
                ]
            };
        });
    }
});

function isPathInsideDir(targetPath, baseDir) {
    const relative = path.relative(baseDir, targetPath);
    return (
        relative !== ".." &&
        !relative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relative)
    );
}

async function runBuild() {
    const isProduction = process.argv[2] === "production";
    const context = await esbuild.context({
        bundle: true,
        entryPoints: ["src/main.ts"],
        external: ["obsidian"],
        format: "cjs",
        logLevel: "info",
        minify: isProduction,
        outfile: "main.js",
        platform: "browser",
        plugins: [ZERO_EXTERNAL_DEPENDENCIES_PLUGIN],
        sourcemap: isProduction ? false : "inline",
        target: "es2022",
        treeShaking: true
    });

    if (isProduction) {
        await context.rebuild();
        await context.dispose();
    } else {
        await context.watch();
    }
}

runBuild().catch((error) => {
    console.error(error);
    process.exit(1);
});
