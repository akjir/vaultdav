import type { App, PluginManifest } from "obsidian";
import { describe, expect, it } from "vitest";
import manifestJson from "../manifest.json";
import packageLockJson from "../package-lock.json";
import packageJson from "../package.json";
import VaultDavPlugin from "../src/main";
import { VaultDavSettingTab } from "../src/settings";
import versionsJson from "../versions.json";
import { SecretStorage as MockSecretStorage } from "./obsidian_mock";

const PINNED_SEMVER_SPECIFIER_REGEX: RegExp = /^\^?\d+\.\d+\.\d+$/;
const SEMVER_REGEX: RegExp = /^\d+\.\d+\.\d+$/;

function parseSemVerTuple(version: string): readonly [number, number, number] | null {
    if (!SEMVER_REGEX.test(version)) {
        return null;
    }
    const parts: string[] = version.split(".");
    const majorRaw: string | undefined = parts[0];
    const minorRaw: string | undefined = parts[1];
    const patchRaw: string | undefined = parts[2];
    if (majorRaw === undefined || minorRaw === undefined || patchRaw === undefined) {
        return null;
    }
    const major: number = Number.parseInt(majorRaw, 10);
    const minor: number = Number.parseInt(minorRaw, 10);
    const patch: number = Number.parseInt(patchRaw, 10);
    if (
        !Number.isSafeInteger(major)
        || !Number.isSafeInteger(minor)
        || !Number.isSafeInteger(patch)
        || major < 0
        || minor < 0
        || patch < 0
    ) {
        return null;
    }
    return [major, minor, patch];
}

function satisfiesPinnedSpecifier(lockedVersion: string, specifier: string): boolean {
    if (!PINNED_SEMVER_SPECIFIER_REGEX.test(specifier) || !SEMVER_REGEX.test(lockedVersion)) {
        return false;
    }
    const lockedTuple: readonly [number, number, number] | null = parseSemVerTuple(lockedVersion);
    if (lockedTuple === null) {
        return false;
    }
    if (!specifier.startsWith("^")) {
        return lockedVersion === specifier;
    }
    const minTuple: readonly [number, number, number] | null = parseSemVerTuple(specifier.slice(1));
    if (minTuple === null) {
        return false;
    }
    const [lockedMajor, lockedMinor, lockedPatch] = lockedTuple;
    const [minMajor, minMinor, minPatch] = minTuple;
    if (minMajor > 0) {
        return lockedMajor === minMajor
            && (lockedMinor > minMinor || (lockedMinor === minMinor && lockedPatch >= minPatch));
    }
    if (minMinor > 0) {
        return lockedMajor === 0 && lockedMinor === minMinor && lockedPatch >= minPatch;
    }
    return lockedMajor === 0 && lockedMinor === 0 && lockedPatch === minPatch;
}

describe("Test environment setup and plugin metadata", () => {
    it("enforces zero external runtime dependencies, vaultdav plugin ID, and synchronized version metadata", () => {
        const record: Record<string, unknown> = packageJson;
        const versionsRecord: Record<string, string> = versionsJson;
        const devDependencyEntries: Array<[string, string]> = Object.entries(packageJson.devDependencies);
        const devDependencyKeys: string[] = Object.keys(packageJson.devDependencies).sort();
        const lockPackages: Readonly<Record<string, { readonly version?: string } | undefined>> =
            packageLockJson.packages;

        expect(packageJson.name).toBe("vaultdav");
        expect(packageJson.author).toBe(manifestJson.author);
        expect(packageJson.description).toBe(manifestJson.description);
        expect(packageJson.license).toBe("GPL-3.0");
        expect(packageJson.repository.url).toBe("https://github.com/akjir/vaultdav.git");
        expect(manifestJson.id).toBe("vaultdav");
        expect(manifestJson.author).toBe("Stefan Stark");
        expect(manifestJson.authorUrl).toBe("https://github.com/akjir");
        expect(manifestJson.isDesktopOnly).toBe(false);
        expect(SEMVER_REGEX.test(packageJson.version)).toBe(true);
        expect(manifestJson.version).toBe(packageJson.version);
        expect(packageLockJson.version).toBe(packageJson.version);
        expect(packageLockJson.packages[""].version).toBe(packageJson.version);
        expect(packageLockJson.packages[""].license).toBe(packageJson.license);
        expect(manifestJson.minAppVersion).toBe("1.13.2");
        const versionEntries: Array<[string, string]> = Object.entries(versionsRecord);
        expect(versionEntries.length).toBeGreaterThan(0);
        for (const [pluginVersion, minAppVersion] of versionEntries) {
            expect(SEMVER_REGEX.test(pluginVersion)).toBe(true);
            expect(SEMVER_REGEX.test(minAppVersion)).toBe(true);
        }
        expect(versionsRecord[manifestJson.version]).toBeDefined();
        expect("dependencies" in record).toBe(false);
        expect("optionalDependencies" in record).toBe(false);
        expect("peerDependencies" in record).toBe(false);
        expect(devDependencyKeys).toEqual([
            "esbuild",
            "happy-dom",
            "obsidian",
            "typescript",
            "vitest"
        ]);
        expect(packageLockJson.packages[""].devDependencies).toEqual(packageJson.devDependencies);
        for (const [packageName, specifier] of devDependencyEntries) {
            expect(
                PINNED_SEMVER_SPECIFIER_REGEX.test(specifier),
                `devDependencies.${packageName} must use a pinned SemVer specifier (received ${specifier})`
            ).toBe(true);
            const lockEntryKey: string = `node_modules/${packageName}`;
            const lockEntry: { readonly version?: string } | undefined = Object.hasOwn(lockPackages, lockEntryKey)
                ? lockPackages[lockEntryKey]
                : undefined;
            const lockedVersion: string | undefined = lockEntry?.version;
            expect(lockedVersion, `package-lock.json must lock ${lockEntryKey}`).toBeDefined();
            if (lockedVersion !== undefined) {
                expect(
                    SEMVER_REGEX.test(lockedVersion),
                    `locked version for ${packageName} must be strict SemVer (received ${lockedVersion})`
                ).toBe(true);
                expect(
                    satisfiesPinnedSpecifier(lockedVersion, specifier),
                    `locked ${packageName}@${lockedVersion} must satisfy ${specifier}`
                ).toBe(true);
            }
        }
        const obsidianSpecifier: string = packageJson.devDependencies.obsidian;
        const obsidianBaseVersion: string = obsidianSpecifier.startsWith("^")
            ? obsidianSpecifier.slice(1)
            : obsidianSpecifier;
        expect(obsidianBaseVersion).toBe(manifestJson.minAppVersion);
    });

    it("validates pinned SemVer specifiers and caret range satisfaction boundaries", () => {
        const invalidSpecifiers: ReadonlyArray<string> = [
            "latest",
            "next",
            "beta",
            "*",
            "~1.13.2",
            ">=1.13.2",
            "1.x",
            "^1.13.2-beta.1",
            "",
            " ^1.13.2 "
        ];
        for (const specifier of invalidSpecifiers) {
            expect(PINNED_SEMVER_SPECIFIER_REGEX.test(specifier), `specifier ${specifier}`).toBe(false);
            expect(satisfiesPinnedSpecifier("1.14.4", specifier), `specifier ${specifier}`).toBe(false);
        }

        const validPairs: ReadonlyArray<readonly [string, string]> = [
            ["1.14.4", "^1.13.2"],
            ["1.13.2", "^1.13.2"],
            ["0.25.12", "^0.25.0"],
            ["0.25.0", "^0.25.0"],
            ["0.0.1", "^0.0.1"],
            ["1.14.4", "1.14.4"]
        ];
        for (const [lockedVersion, specifier] of validPairs) {
            expect(PINNED_SEMVER_SPECIFIER_REGEX.test(specifier), `specifier ${specifier}`).toBe(true);
            expect(
                satisfiesPinnedSpecifier(lockedVersion, specifier),
                `${lockedVersion} should satisfy ${specifier}`
            ).toBe(true);
        }

        const rejectedPairs: ReadonlyArray<readonly [string, string]> = [
            ["1.13.1", "^1.13.2"],
            ["1.12.9", "^1.13.2"],
            ["2.0.0", "^1.13.2"],
            ["0.26.0", "^0.25.0"],
            ["1.0.0", "^0.25.0"],
            ["0.25.0", "^0.25.1"],
            ["0.0.2", "^0.0.1"],
            ["0.0.0", "^0.0.1"],
            ["0.1.0", "^0.0.1"],
            ["1.14.4", "1.13.2"],
            ["1.13", "^1.13.0"],
            ["NaN.0.0", "^0.0.0"],
            ["1.13.2-beta.1", "^1.13.2"],
            ["99999999999999999999.0.0", "^1.0.0"],
            ["1.14.4", "^99999999999999999999.0.0"],
            ["99999999999999999999.0.0", "99999999999999999999.0.0"]
        ];
        for (const [lockedVersion, specifier] of rejectedPairs) {
            expect(
                satisfiesPinnedSpecifier(lockedVersion, specifier),
                `${lockedVersion} must not satisfy ${specifier}`
            ).toBe(false);
        }

        expect(parseSemVerTuple("1.13.2")).toEqual([1, 13, 2]);
        expect(parseSemVerTuple("1.13")).toBeNull();
        expect(parseSemVerTuple("NaN.0.0")).toBeNull();
        expect(parseSemVerTuple("99999999999999999999.0.0")).toBeNull();
    });

    it("provides a working DOMParser for WebDAV XML responses", () => {
        const xml: string = `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/remote.php/dav/files/user/</d:href></d:response></d:multistatus>`;
        const parser: DOMParser = new DOMParser();
        const doc: Document = parser.parseFromString(xml, "application/xml");
        const hrefElement: Element | undefined = doc.getElementsByTagName("d:href")[0];

        expect(hrefElement).toBeDefined();
        expect(hrefElement?.textContent).toBe("/remote.php/dav/files/user/");
    });

    it("initializes VaultDavPlugin lifecycle and renders VaultDavSettingTab", async () => {
        const mockApp: Partial<App> = {
            secretStorage: new MockSecretStorage() as unknown as App["secretStorage"],
            vault: {
                adapter: {
                    exists: async (): Promise<boolean> => false,
                    mkdir: async (): Promise<void> => undefined,
                    read: async (): Promise<string> => "{}",
                    write: async (): Promise<void> => undefined
                },
                configDir: ".obsidian",
                getName: (): string => "MyVault"
            } as unknown as App["vault"]
        };
        const mockManifest: PluginManifest = {
            author: "Test",
            description: "Test",
            id: "vaultdav",
            isDesktopOnly: false,
            minAppVersion: "1.13.2",
            name: "VaultDAV",
            version: "0.1.0"
        };

        const plugin: VaultDavPlugin = new VaultDavPlugin(
            mockApp as App,
            mockManifest
        );
        await plugin.onload();

        expect(plugin.isConfigured()).toBe(false);
        expect(await plugin.triggerSync()).toBeNull();

        const tab: VaultDavSettingTab = new VaultDavSettingTab(
            mockApp as App,
            plugin
        );
        expect(tab.getSettingDefinitions().length).toBe(5);

        plugin.onunload();
    });
});
