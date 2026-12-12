import esbuild from "esbuild";

const ALL_IMPORTS_REGEX = /.*/;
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
                return null;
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
