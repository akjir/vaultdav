import type { App } from "obsidian";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { log } from "../src/log";
import { type RemoteItem, SyncCancelledError } from "../src/types";
import {
    browseRemoteFolderModal,
    MAX_BROWSE_RENDERED_DIRECTORIES,
    type RemoteDirectoryBrowserClient,
    RemoteFolderBrowserModal
} from "../src/ui/folder_browser_modal";
import { util } from "../src/utilities";
import { Modal as MockModal, Setting as MockSetting } from "./obsidian_mock";

function createDirItem(path: string): RemoteItem {
    return {
        etag: "",
        href: `/remote.php/dav/files/alice/${path}/`,
        isDirectory: true,
        mtime: 0,
        path,
        size: 0
    };
}

function createMockApp(): App {
    return {} as unknown as App;
}

async function flushMicrotasks(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
}

describe("RemoteFolderBrowserModal and browseRemoteFolderModal", () => {
    beforeEach(() => {
        MockModal.instances.length = 0;
        MockSetting.instances.length = 0;
        vi.restoreAllMocks();
    });

    it("exports MAX_BROWSE_RENDERED_DIRECTORIES as 500", () => {
        expect(MAX_BROWSE_RENDERED_DIRECTORIES).toBe(500);
    });

    it("renders breadcrumbs, child folders, Parent folder, native buttons, default Cancel focus, and selects a normalized subfolder", async () => {
        const app: App = createMockApp();
        const listingByPath: ReadonlyMap<string, RemoteItem[]> = new Map<
            string,
            RemoteItem[]
        >([
            [
                "",
                [
                    createDirItem("Documents"),
                    createDirItem("<img src=x onerror=alert(1)>")
                ]
            ],
            ["Documents", [createDirItem("Documents/Obsidian Vault")]],
            ["Documents/Obsidian Vault", []]
        ]);
        const listDirectories = vi.fn(
            async (relativeDirPath: string = ""): Promise<RemoteItem[]> =>
                listingByPath.get(relativeDirPath) ?? []
        );
        const client: RemoteDirectoryBrowserClient = { listDirectories };
        const focusSpy = vi.spyOn(HTMLElement.prototype, "focus");

        const resultPromise: Promise<string | null> = browseRemoteFolderModal(
            app,
            client,
            "",
            ".obsidian"
        );
        await flushMicrotasks();

        const modal: MockModal | undefined = MockModal.instances[0];
        expect(modal?.isOpen).toBe(true);
        expect(modal?.title).toBe("Browse remote folders");
        expect(
            modal?.contentEl.classList.contains("vaultdav-folder-browser-modal")
        ).toBe(true);
        expect(
            modal?.contentEl.querySelectorAll("h1, h2, h3, h4, h5, h6").length
        ).toBe(0);

        const navEl: Element | null =
            modal?.contentEl.querySelector(
                ".vaultdav-folder-browser-breadcrumbs"
            ) ?? null;
        expect(navEl?.getAttribute("role")).toBe("navigation");
        expect(navEl?.getAttribute("aria-label")).toBe("Remote folder path");

        const rootCrumbs: NodeListOf<HTMLButtonElement> =
            modal?.contentEl.querySelectorAll(
                "button.vaultdav-folder-browser-crumb"
            ) as NodeListOf<HTMLButtonElement>;
        expect(rootCrumbs.length).toBe(1);
        expect(rootCrumbs[0]?.textContent).toBe("Root");
        expect(rootCrumbs[0]?.disabled).toBe(true);
        expect(rootCrumbs[0]?.getAttribute("aria-current")).toBe("location");

        const listRegionEl: Element | null =
            modal?.contentEl.querySelector(".vaultdav-folder-browser-list") ??
            null;
        expect(listRegionEl?.getAttribute("role")).toBe("region");
        expect(listRegionEl?.getAttribute("aria-label")).toBe("Remote folders");
        expect(listRegionEl?.getAttribute("tabindex")).toBe("0");

        // No Parent folder button at root
        expect(
            modal?.contentEl.querySelector(".vaultdav-folder-browser-parent")
        ).toBeNull();

        // Child rows are native <button type="button"> with escaped textContent
        const childButtons: HTMLButtonElement[] = Array.from(
            modal?.contentEl.querySelectorAll(
                "button.vaultdav-folder-browser-item"
            ) ?? []
        );
        expect(childButtons.map((btn) => btn.textContent)).toEqual([
            "Documents",
            "<img src=x onerror=alert(1)>"
        ]);
        expect(childButtons.every((btn) => btn.type === "button")).toBe(true);
        expect(modal?.contentEl.querySelector("img")).toBeNull();

        // Actions bar: Cancel focused, Select current folder disabled at root
        const actionsSetting: MockSetting | undefined = MockSetting.instances[0];
        expect(
            actionsSetting?.settingEl.classList.contains(
                "vaultdav-folder-browser-actions"
            )
        ).toBe(true);
        const cancelBtn = actionsSetting?.buttons[0];
        const selectBtn = actionsSetting?.buttons[1];
        expect(cancelBtn?.buttonEl.textContent).toBe("Cancel");
        expect(selectBtn?.buttonEl.textContent).toBe("Select current folder");
        expect(selectBtn?.cta).toBe(true);
        expect(selectBtn?.disabled).toBe(true);
        expect(focusSpy).toHaveBeenCalledTimes(1);
        expect(focusSpy.mock.instances[0]).toBe(cancelBtn?.buttonEl);

        // Zero inline styles
        for (const el of Array.from(
            modal?.contentEl.querySelectorAll("*") ?? []
        )) {
            expect(el.getAttribute("style")).toBeNull();
        }

        // Navigate into Documents -> Obsidian Vault -> empty state -> Parent folder -> breadcrumb Root -> back to Documents
        childButtons[0]?.click();
        await flushMicrotasks();
        expect(selectBtn?.disabled).toBe(false);
        expect(
            modal?.contentEl.querySelector(
                "button.vaultdav-folder-browser-parent"
            )?.textContent
        ).toBe("Parent folder");

        const nestedChildBtns: HTMLButtonElement[] = Array.from(
            modal?.contentEl.querySelectorAll(
                "button.vaultdav-folder-browser-item:not(.vaultdav-folder-browser-parent)"
            ) ?? []
        );
        expect(nestedChildBtns.map((btn) => btn.textContent)).toEqual([
            "Obsidian Vault"
        ]);
        nestedChildBtns[0]?.click();
        await flushMicrotasks();

        const deepCrumbs: HTMLButtonElement[] = Array.from(
            modal?.contentEl.querySelectorAll(
                "button.vaultdav-folder-browser-crumb"
            ) ?? []
        );
        expect(deepCrumbs.map((btn) => btn.textContent)).toEqual([
            "Root",
            "Documents",
            "Obsidian Vault"
        ]);
        expect(deepCrumbs[0]?.disabled).toBe(false);
        expect(deepCrumbs[1]?.disabled).toBe(false);
        expect(deepCrumbs[2]?.disabled).toBe(true);
        expect(deepCrumbs[2]?.getAttribute("aria-current")).toBe("location");
        expect(
            modal?.contentEl.querySelector(".vaultdav-folder-browser-empty")
                ?.textContent
        ).toBe("No subfolders found.");

        // Navigate up via Parent folder
        (
            modal?.contentEl.querySelector(
                "button.vaultdav-folder-browser-parent"
            ) as HTMLButtonElement | null
        )?.click();
        await flushMicrotasks();
        expect(listDirectories).toHaveBeenLastCalledWith(
            "Documents",
            expect.any(AbortSignal)
        );

        // Navigate to Root via breadcrumb, then back into Documents and select it
        const docsCrumbs: HTMLButtonElement[] = Array.from(
            modal?.contentEl.querySelectorAll(
                "button.vaultdav-folder-browser-crumb"
            ) ?? []
        );
        docsCrumbs[0]?.click();
        await flushMicrotasks();
        expect(selectBtn?.disabled).toBe(true);

        const rootButtonsAgain: HTMLButtonElement[] = Array.from(
            modal?.contentEl.querySelectorAll(
                "button.vaultdav-folder-browser-item"
            ) ?? []
        );
        rootButtonsAgain[0]?.click();
        await flushMicrotasks();
        expect(selectBtn?.disabled).toBe(false);
        selectBtn?.buttonEl.click();

        await expect(resultPromise).resolves.toBe("Documents");
        expect(modal?.isOpen).toBe(false);
        expect(
            modal?.contentEl.classList.contains("vaultdav-folder-browser-modal")
        ).toBe(false);
        expect(modal?.contentEl.childElementCount).toBe(0);
    });

    it("falls back once to root on initial 404 without false-matching folder names containing 404, and sanitizes invalid/excluded/over-depth initial paths", async () => {
        const app: App = createMockApp();

        // 1. Initial non-empty path 404 falls back once to root
        const fallbackClient: RemoteDirectoryBrowserClient = {
            listDirectories: vi.fn(
                async (dir: string = ""): Promise<RemoteItem[]> => {
                    if (dir === "Missing/Folder") {
                        throw new Error(
                            "WebDAV PROPFIND Missing/Folder failed (404 Not Found)"
                        );
                    }
                    return [createDirItem("ExistingVault")];
                }
            )
        };
        const p1: Promise<string | null> = browseRemoteFolderModal(
            app,
            fallbackClient,
            "/Missing/Folder/",
            ".obsidian"
        );
        await flushMicrotasks();
        expect(fallbackClient.listDirectories).toHaveBeenNthCalledWith(
            1,
            "Missing/Folder",
            expect.any(AbortSignal)
        );
        expect(fallbackClient.listDirectories).toHaveBeenNthCalledWith(
            2,
            "",
            expect.any(AbortSignal)
        );
        const modal1: MockModal | undefined = MockModal.instances[0];
        expect(
            modal1?.contentEl.querySelector(
                "button.vaultdav-folder-browser-item"
            )?.textContent
        ).toBe("ExistingVault");
        modal1?.close();
        await expect(p1).resolves.toBeNull();

        // 2. Non-404 error on a folder whose name contains "404" does NOT fall back to root
        const non404Client: RemoteDirectoryBrowserClient = {
            listDirectories: vi.fn(async (): Promise<RemoteItem[]> => {
                throw new Error(
                    "WebDAV PROPFIND Folder 404 Notes failed (500 Internal Server Error)"
                );
            })
        };
        const p2: Promise<string | null> = browseRemoteFolderModal(
            app,
            non404Client,
            "Folder 404 Notes",
            ".obsidian"
        );
        await flushMicrotasks();
        expect(non404Client.listDirectories).toHaveBeenCalledTimes(1);
        const modal2: MockModal | undefined = MockModal.instances[1];
        expect(
            modal2?.contentEl.querySelector(".vaultdav-folder-browser-error-text")
                ?.textContent
        ).toContain("500 Internal Server Error");
        expect(MockSetting.instances[1]?.buttons[1]?.disabled).toBe(true);
        modal2?.close();
        await expect(p2).resolves.toBeNull();

        // 3. Root 404 shows error state cleanly without looping
        const root404Client: RemoteDirectoryBrowserClient = {
            listDirectories: vi.fn(async (): Promise<RemoteItem[]> => {
                throw new Error("WebDAV PROPFIND / failed (404 Not Found)");
            })
        };
        const p3: Promise<string | null> = browseRemoteFolderModal(
            app,
            root404Client,
            "Nonexistent",
            ".obsidian"
        );
        await flushMicrotasks();
        expect(root404Client.listDirectories).toHaveBeenCalledTimes(2);
        expect(
            MockModal.instances[2]?.contentEl.querySelector(
                ".vaultdav-folder-browser-error-text"
            )?.textContent
        ).toContain("404 Not Found");
        MockModal.instances[2]?.close();
        await expect(p3).resolves.toBeNull();

        // 4. Invalid, excluded (including custom configDir), or over-depth initialPath starts at root
        const tooDeep: string = Array.from(
            { length: util.MAX_WALK_DEPTH + 1 },
            (_unused: unknown, index: number): string => `d${index}`
        ).join("/");
        for (const badInitial of [
            "../escape",
            ".git",
            ".custom-cfg/sub",
            "node_modules",
            tooDeep
        ]) {
            const sanitizeClient: RemoteDirectoryBrowserClient = {
                listDirectories: vi.fn(async (): Promise<RemoteItem[]> => [])
            };
            const pSanitize: Promise<string | null> = browseRemoteFolderModal(
                app,
                sanitizeClient,
                badInitial,
                ".custom-cfg"
            );
            await flushMicrotasks();
            expect(
                sanitizeClient.listDirectories,
                `initialPath "${badInitial}" should fall back to root`
            ).toHaveBeenCalledWith("", expect.any(AbortSignal));
            MockModal.instances[MockModal.instances.length - 1]?.close();
            await expect(pSanitize).resolves.toBeNull();
        }
    });

    it("redacts error text, supports Retry, guards selection during loading/errors, and ignores stale rapid-navigation responses", async () => {
        const app: App = createMockApp();
        const signals: AbortSignal[] = [];
        const deferred: Array<{
            reject: (err: unknown) => void;
            resolve: (items: RemoteItem[]) => void;
        }> = [];
        let failFirstRoot: boolean = true;

        const client: RemoteDirectoryBrowserClient = {
            listDirectories: vi.fn(
                (
                    dir: string = "",
                    signal?: AbortSignal
                ): Promise<RemoteItem[]> => {
                    if (signal !== undefined) {
                        signals.push(signal);
                    }
                    if (dir === "" && failFirstRoot) {
                        failFirstRoot = false;
                        return Promise.reject(
                            new Error(
                                "Failed at https://alice:super-secret@cloud.example.com/dav"
                            )
                        );
                    }
                    return new Promise<RemoteItem[]>((resolve, reject) => {
                        deferred.push({ reject, resolve });
                    });
                }
            )
        };

        const promise: Promise<string | null> = browseRemoteFolderModal(
            app,
            client,
            "",
            ".obsidian"
        );
        await flushMicrotasks();

        const modal: MockModal | undefined = MockModal.instances[0];
        const selectBtn = MockSetting.instances[0]?.buttons[1];

        // Redacted error + Retry button
        const errorText: string =
            modal?.contentEl.querySelector(
                ".vaultdav-folder-browser-error-text"
            )?.textContent ?? "";
        expect(errorText).not.toContain("super-secret");
        expect(selectBtn?.disabled).toBe(true);

        const retryBtn: HTMLButtonElement | null =
            modal?.contentEl.querySelector(
                "button.vaultdav-folder-browser-retry"
            ) ?? null;
        expect(retryBtn?.textContent).toBe("Retry");
        retryBtn?.click();

        // Loading state disables select button and exposes role="status"
        const statusEl: Element | null =
            modal?.contentEl.querySelector(".vaultdav-folder-browser-status") ??
            null;
        expect(statusEl?.textContent).toBe("Loading folders...");
        expect(statusEl?.getAttribute("role")).toBe("status");
        expect(selectBtn?.disabled).toBe(true);

        // Resolve root listing with two folders A and B
        deferred[0]?.resolve([createDirItem("FolderA"), createDirItem("FolderB")]);
        await flushMicrotasks();

        const rootItems: HTMLButtonElement[] = Array.from(
            modal?.contentEl.querySelectorAll(
                "button.vaultdav-folder-browser-item"
            ) ?? []
        );
        // Rapidly click FolderA, then before FolderA resolves click Root crumb -> FolderB (via Parent folder)
        rootItems[0]?.click();
        expect(signals[2]?.aborted).toBe(false);
        expect(selectBtn?.disabled).toBe(true);

        // Click Parent folder while FolderA is still loading
        const parentBtn: HTMLButtonElement | null =
            modal?.contentEl.querySelector(
                "button.vaultdav-folder-browser-parent"
            ) ?? null;
        parentBtn?.click();
        expect(signals[2]?.aborted).toBe(true);

        // Stale resolution of FolderA is ignored
        deferred[1]?.resolve([createDirItem("FolderA/StaleChild")]);
        await flushMicrotasks();
        expect(
            modal?.contentEl.querySelector(".vaultdav-folder-browser-status")
                ?.textContent
        ).toBe("Loading folders...");

        // Resolve second root listing and verify FolderA/StaleChild never appeared
        deferred[2]?.resolve([createDirItem("FolderB")]);
        await flushMicrotasks();
        const visibleAfter: HTMLButtonElement[] = Array.from(
            modal?.contentEl.querySelectorAll(
                "button.vaultdav-folder-browser-item"
            ) ?? []
        );
        expect(visibleAfter.map((btn) => btn.textContent)).toEqual(["FolderB"]);

        // Cancel closes and resolves null
        MockSetting.instances[0]?.buttons[0]?.buttonEl.click();
        await expect(promise).resolves.toBeNull();
    });

    it("caps rendered directories at MAX_BROWSE_RENDERED_DIRECTORIES (500) with truncation note", async () => {
        const app: App = createMockApp();
        const manyDirs: RemoteItem[] = Array.from(
            { length: MAX_BROWSE_RENDERED_DIRECTORIES + 5 },
            (_unused: unknown, index: number): RemoteItem =>
                createDirItem(`Folder-${String(index + 1).padStart(3, "0")}`)
        );
        const exactDirs: RemoteItem[] = manyDirs.slice(
            0,
            MAX_BROWSE_RENDERED_DIRECTORIES
        );

        // Over limit: 505 -> 500 rendered + note
        const overPromise: Promise<string | null> = browseRemoteFolderModal(
            app,
            { listDirectories: async (): Promise<RemoteItem[]> => manyDirs },
            "",
            ".obsidian"
        );
        await flushMicrotasks();
        const overModal: MockModal | undefined = MockModal.instances[0];
        expect(
            overModal?.contentEl.querySelectorAll(
                "button.vaultdav-folder-browser-item"
            ).length
        ).toBe(MAX_BROWSE_RENDERED_DIRECTORIES);
        expect(
            overModal?.contentEl.querySelector(".vaultdav-folder-browser-more")
                ?.textContent
        ).toBe("Showing first 500 folders.");
        overModal?.close();
        await expect(overPromise).resolves.toBeNull();

        // Exact limit: 500 -> 500 rendered, no note
        const exactPromise: Promise<string | null> = browseRemoteFolderModal(
            app,
            { listDirectories: async (): Promise<RemoteItem[]> => exactDirs },
            "",
            ".obsidian"
        );
        await flushMicrotasks();
        const exactModal: MockModal | undefined = MockModal.instances[1];
        expect(
            exactModal?.contentEl.querySelectorAll(
                "button.vaultdav-folder-browser-item"
            ).length
        ).toBe(MAX_BROWSE_RENDERED_DIRECTORIES);
        expect(
            exactModal?.contentEl.querySelector(".vaultdav-folder-browser-more")
        ).toBeNull();
        exactModal?.close();
        await expect(exactPromise).resolves.toBeNull();
    });

    it("handles pre-aborted AbortSignal, external abort while open, and close during in-flight listing cleanly", async () => {
        const app: App = createMockApp();

        // 1. Pre-aborted resolves null immediately without opening modal
        const preAborted: AbortController = new AbortController();
        preAborted.abort();
        const preList = vi.fn(async (): Promise<RemoteItem[]> => []);
        await expect(
            browseRemoteFolderModal(
                app,
                { listDirectories: preList },
                "Vault",
                ".obsidian",
                preAborted.signal
            )
        ).resolves.toBeNull();
        expect(MockModal.instances.length).toBe(0);
        expect(preList).not.toHaveBeenCalled();

        // 2. External abort while in-flight aborts navigation signal, closes modal, detaches listener, and resolves null
        const extController: AbortController = new AbortController();
        const removeSpy = vi.spyOn(extController.signal, "removeEventListener");
        const capturedNavSignals: AbortSignal[] = [];
        const abortClient: RemoteDirectoryBrowserClient = {
            listDirectories: vi.fn(
                (
                    _dir: string = "",
                    signal?: AbortSignal
                ): Promise<RemoteItem[]> => {
                    if (signal !== undefined) {
                        capturedNavSignals.push(signal);
                    }
                    return new Promise<RemoteItem[]>((_resolve, reject) => {
                        signal?.addEventListener(
                            "abort",
                            () => reject(new SyncCancelledError()),
                            { once: true }
                        );
                    });
                }
            )
        };
        const openPromise: Promise<string | null> = browseRemoteFolderModal(
            app,
            abortClient,
            "Vault",
            ".obsidian",
            extController.signal
        );
        await flushMicrotasks();
        const modal: MockModal | undefined = MockModal.instances[0];
        expect(modal?.isOpen).toBe(true);
        expect(capturedNavSignals[0]?.aborted).toBe(false);

        extController.abort();
        await expect(openPromise).resolves.toBeNull();
        expect(capturedNavSignals[0]?.aborted).toBe(true);
        expect(modal?.isOpen).toBe(false);
        expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));

        // 3. Direct RemoteFolderBrowserModal instantiation prevents selecting excluded path
        const directResolve = vi.fn();
        const directModal: RemoteFolderBrowserModal =
            new RemoteFolderBrowserModal(
                app,
                { listDirectories: async (): Promise<RemoteItem[]> => [] },
                ".obsidian",
                ".obsidian",
                directResolve
            );
        directModal.open();
        await flushMicrotasks();
        expect(
            MockSetting.instances[MockSetting.instances.length - 1]?.buttons[1]
                ?.disabled
        ).toBe(true);
        directModal.close();
        expect(directResolve).toHaveBeenCalledTimes(1);
        expect(directResolve).toHaveBeenCalledWith(null);
    });

    it("detaches external AbortSignal listeners synchronously on close and rapid navigation even when listDirectories never settles, and normalizes/filters returned item paths", async () => {
        const app: App = createMockApp();

        // 1. Synchronous externalSignal listener detachment on close while listing hangs (DEF-01)
        const closeExtController: AbortController = new AbortController();
        const addCloseSpy = vi.spyOn(
            closeExtController.signal,
            "addEventListener"
        );
        const removeCloseSpy = vi.spyOn(
            closeExtController.signal,
            "removeEventListener"
        );
        const hangingClient: RemoteDirectoryBrowserClient = {
            listDirectories: vi.fn(
                (): Promise<RemoteItem[]> =>
                    new Promise<RemoteItem[]>(() => undefined)
            )
        };
        const closePromise: Promise<string | null> = browseRemoteFolderModal(
            app,
            hangingClient,
            "Vault",
            ".obsidian",
            closeExtController.signal
        );
        expect(addCloseSpy).toHaveBeenCalledTimes(2);
        MockModal.instances[0]?.close();
        await expect(closePromise).resolves.toBeNull();
        expect(removeCloseSpy).toHaveBeenCalledTimes(2);

        // 2. Synchronous externalSignal listener detachment on rapid navigation while prior listing hangs (DEF-01)
        const navExtController: AbortController = new AbortController();
        const addNavSpy = vi.spyOn(navExtController.signal, "addEventListener");
        const removeNavSpy = vi.spyOn(
            navExtController.signal,
            "removeEventListener"
        );
        let navCallCount: number = 0;
        const rapidClient: RemoteDirectoryBrowserClient = {
            listDirectories: vi.fn((): Promise<RemoteItem[]> => {
                navCallCount += 1;
                if (navCallCount === 1) {
                    return new Promise<RemoteItem[]>(() => undefined);
                }
                return Promise.resolve([]);
            })
        };
        const navPromise: Promise<string | null> = browseRemoteFolderModal(
            app,
            rapidClient,
            "Vault",
            ".obsidian",
            navExtController.signal
        );
        expect(addNavSpy).toHaveBeenCalledTimes(2);
        // Click Parent folder while initial Vault load never settles
        (
            MockModal.instances[1]?.contentEl.querySelector(
                "button.vaultdav-folder-browser-parent"
            ) as HTMLButtonElement | null
        )?.click();
        expect(removeNavSpy).toHaveBeenCalledTimes(1);
        await flushMicrotasks();
        MockModal.instances[1]?.close();
        await expect(navPromise).resolves.toBeNull();
        expect(removeNavSpy).toHaveBeenCalledTimes(addNavSpy.mock.calls.length);

        // 3. Normalizes unnormalized item paths for display labels and filters non-directory, excluded, and over-depth items (DEF-02)
        const tooDeepPath: string = Array.from(
            { length: util.MAX_WALK_DEPTH + 1 },
            (_unused: unknown, index: number): string => `d${index}`
        ).join("/");
        const mixedClient: RemoteDirectoryBrowserClient = {
            listDirectories: vi.fn(
                async (dir: string = ""): Promise<RemoteItem[]> => {
                    if (dir === "") {
                        return [
                            createDirItem("Documents/Vault/"),
                            createDirItem("Documents\\Sub"),
                            {
                                ...createDirItem("Documents/note.md"),
                                isDirectory: false
                            },
                            createDirItem(".custom-cfg"),
                            createDirItem(".git"),
                            createDirItem(tooDeepPath)
                        ];
                    }
                    return [];
                }
            )
        };
        const mixPromise: Promise<string | null> = browseRemoteFolderModal(
            app,
            mixedClient,
            "",
            ".custom-cfg"
        );
        await flushMicrotasks();
        const mixModal: MockModal | undefined = MockModal.instances[2];
        const renderedButtons: HTMLButtonElement[] = Array.from(
            mixModal?.contentEl.querySelectorAll(
                "button.vaultdav-folder-browser-item"
            ) ?? []
        );
        expect(renderedButtons.map((btn) => btn.textContent)).toEqual([
            "Vault",
            "Sub"
        ]);
        renderedButtons[0]?.click();
        await flushMicrotasks();
        const mixSelectBtn =
            MockSetting.instances[MockSetting.instances.length - 1]?.buttons[1];
        expect(mixSelectBtn?.disabled).toBe(false);
        mixSelectBtn?.buttonEl.click();
        await expect(mixPromise).resolves.toBe("Documents/Vault");
    });

    it("clears loading state and renders Retry UI on unexpected SyncCancelledError and safely handles null-prototype rejections without unhandled rejections", async () => {
        const app: App = createMockApp();
        let attempt: number = 0;
        const client: RemoteDirectoryBrowserClient = {
            listDirectories: vi.fn(async (): Promise<RemoteItem[]> => {
                attempt += 1;
                if (attempt === 1) {
                    throw new SyncCancelledError("Unexpected server cancel");
                }
                if (attempt === 2) {
                    const nullProto: Record<string, unknown> = Object.create(
                        null
                    ) as Record<string, unknown>;
                    throw nullProto;
                }
                if (attempt === 3) {
                    throw { toString: null };
                }
                return [createDirItem("Recovered")];
            })
        };

        const promise: Promise<string | null> = browseRemoteFolderModal(
            app,
            client,
            "",
            ".obsidian"
        );
        await flushMicrotasks();

        const modal: MockModal | undefined = MockModal.instances[0];
        // 1. Unexpected SyncCancelledError when not closed/aborted must render error + Retry, not stick loading
        expect(
            modal?.contentEl.querySelector(".vaultdav-folder-browser-status")
        ).toBeNull();
        expect(
            modal?.contentEl.querySelector(".vaultdav-folder-browser-error-text")
                ?.textContent
        ).toContain("Unexpected server cancel");
        const retryBtn1: HTMLButtonElement | null =
            modal?.contentEl.querySelector(
                "button.vaultdav-folder-browser-retry"
            ) ?? null;
        expect(retryBtn1).not.toBeNull();

        // 2. Object.create(null) rejection must not throw TypeError on String(err)
        retryBtn1?.click();
        await flushMicrotasks();
        expect(
            modal?.contentEl.querySelector(".vaultdav-folder-browser-error-text")
                ?.textContent
        ).toBe("Could not load remote folders.");

        // 3. { toString: null } rejection must not throw TypeError on String(err)
        const retryBtn2: HTMLButtonElement | null =
            modal?.contentEl.querySelector(
                "button.vaultdav-folder-browser-retry"
            ) ?? null;
        retryBtn2?.click();
        await flushMicrotasks();
        expect(
            modal?.contentEl.querySelector(".vaultdav-folder-browser-error-text")
                ?.textContent
        ).toBe("Could not load remote folders.");

        // 4. Retry succeeds cleanly
        const retryBtn3: HTMLButtonElement | null =
            modal?.contentEl.querySelector(
                "button.vaultdav-folder-browser-retry"
            ) ?? null;
        retryBtn3?.click();
        await flushMicrotasks();
        expect(
            modal?.contentEl.querySelector("button.vaultdav-folder-browser-item")
                ?.textContent
        ).toBe("Recovered");

        modal?.close();
        await expect(promise).resolves.toBeNull();
    });

    it("cleans up navigation and external abort listener when close() skips onClose(), re-checks close/abort after abortActiveNavigation(), and handles deferred/throwing open()", async () => {
        const app: App = createMockApp();

        // 1. close() skipping onClose() on Cancel still runs cleanupOnClose() and aborts in-flight listing
        const extCtrl1: AbortController = new AbortController();
        const removeSpy1 = vi.spyOn(extCtrl1.signal, "removeEventListener");
        const navSignals1: AbortSignal[] = [];
        const hangingClient: RemoteDirectoryBrowserClient = {
            listDirectories: vi.fn(
                (_dir: string = "", signal?: AbortSignal): Promise<RemoteItem[]> => {
                    if (signal !== undefined) {
                        navSignals1.push(signal);
                    }
                    return new Promise<RemoteItem[]>(() => undefined);
                }
            )
        };
        const p1: Promise<string | null> = browseRemoteFolderModal(
            app,
            hangingClient,
            "Vault",
            ".obsidian",
            extCtrl1.signal
        );
        const modal1: MockModal | undefined = MockModal.instances[0];
        vi.spyOn(modal1 as MockModal, "close").mockImplementation(
            (): void => undefined
        );
        MockSetting.instances[0]?.buttons[0]?.buttonEl.click();
        await expect(p1).resolves.toBeNull();
        expect(navSignals1[0]?.aborted).toBe(true);
        expect(removeSpy1).toHaveBeenCalledTimes(2);
        expect(
            modal1?.contentEl.classList.contains("vaultdav-folder-browser-modal")
        ).toBe(false);
        expect(modal1?.contentEl.childElementCount).toBe(0);

        // 2. Re-checks isClosed/isExternalAborted immediately after abortActiveNavigation()
        const extCtrl2: AbortController = new AbortController();
        let listCalls2: number = 0;
        const abortingClient: RemoteDirectoryBrowserClient = {
            listDirectories: vi.fn(
                (_dir: string = "", signal?: AbortSignal): Promise<RemoteItem[]> => {
                    listCalls2 += 1;
                    if (listCalls2 === 1) {
                        signal?.addEventListener(
                            "abort",
                            (): void => {
                                extCtrl2.abort();
                            },
                            { once: true }
                        );
                    }
                    return new Promise<RemoteItem[]>(() => undefined);
                }
            )
        };
        const p2: Promise<string | null> = browseRemoteFolderModal(
            app,
            abortingClient,
            "Vault",
            ".obsidian",
            extCtrl2.signal
        );
        const modal2: MockModal | undefined = MockModal.instances[1];
        // Trigger rapid navigation while initial listing's abort listener aborts externalSignal synchronously
        (
            modal2?.contentEl.querySelector(
                "button.vaultdav-folder-browser-parent"
            ) as HTMLButtonElement | null
        )?.click();
        await expect(p2).resolves.toBeNull();
        expect(listCalls2).toBe(1);

        // 3. Abort before deferred onOpen() settles immediately and prevents delayed onOpen() from rendering/fetching
        const extCtrl3: AbortController = new AbortController();
        const deferredOpenSpy = vi
            .spyOn(MockModal.prototype, "open")
            .mockImplementation(function (this: MockModal): void {
                this.isOpen = true;
            });
        const deferredClient: RemoteDirectoryBrowserClient = {
            listDirectories: vi.fn(async (): Promise<RemoteItem[]> => [])
        };
        const p3: Promise<string | null> = browseRemoteFolderModal(
            app,
            deferredClient,
            "Vault",
            ".obsidian",
            extCtrl3.signal
        );
        const modal3: MockModal | undefined = MockModal.instances[2];
        extCtrl3.abort();
        await expect(p3).resolves.toBeNull();
        modal3?.onOpen();
        expect(deferredClient.listDirectories).not.toHaveBeenCalled();
        expect(modal3?.contentEl.childElementCount).toBe(0);
        deferredOpenSpy.mockRestore();

        // 4. Synchronous modal.open() throw cleans up and detaches abort listener while propagating error to caller
        const errorSpy = vi
            .spyOn(log, "error")
            .mockImplementation((): void => undefined);
        const extCtrl4: AbortController = new AbortController();
        const removeSpy4 = vi.spyOn(extCtrl4.signal, "removeEventListener");
        const throwOpenSpy = vi
            .spyOn(MockModal.prototype, "open")
            .mockImplementation((): void => {
                throw new Error("Simulated open crash");
            });
        const p4: Promise<string | null> = browseRemoteFolderModal(
            app,
            deferredClient,
            "Vault",
            ".obsidian",
            extCtrl4.signal
        );
        await expect(p4).rejects.toThrow("Simulated open crash");
        expect(removeSpy4).toHaveBeenCalledTimes(1);
        throwOpenSpy.mockRestore();

        // 5. Throwing renderState() inside loadDirectory() cleans up external abort listener without unhandled rejection
        errorSpy.mockClear();
        const extCtrl5: AbortController = new AbortController();
        const addSpy5 = vi.spyOn(extCtrl5.signal, "addEventListener");
        const removeSpy5 = vi.spyOn(extCtrl5.signal, "removeEventListener");
        const renderFailClient: RemoteDirectoryBrowserClient = {
            listDirectories: vi.fn(async (): Promise<RemoteItem[]> => [
                createDirItem("Alpha")
            ])
        };
        const p5: Promise<string | null> = browseRemoteFolderModal(
            app,
            renderFailClient,
            "",
            ".obsidian",
            extCtrl5.signal
        );
        await flushMicrotasks();
        const modal5: MockModal | undefined = MockModal.instances[4];
        const navEl5: HTMLElement | null =
            modal5?.contentEl.querySelector(
                ".vaultdav-folder-browser-breadcrumbs"
            ) ?? null;
        expect(navEl5).not.toBeNull();
        if (navEl5 !== null) {
            (navEl5 as HTMLElement & { empty: () => void }).empty = (): void => {
                throw new Error("Simulated breadcrumb DOM failure");
            };
        }
        (
            modal5?.contentEl.querySelector(
                "button.vaultdav-folder-browser-item"
            ) as HTMLButtonElement | null
        )?.click();
        await flushMicrotasks();
        expect(errorSpy).toHaveBeenCalled();
        modal5?.close();
        await expect(p5).resolves.toBeNull();
        expect(removeSpy5).toHaveBeenCalledTimes(addSpy5.mock.calls.length);
    });

    it("preserves keyboard focus into listEl when rebuilding breadcrumbs or directory items, resets listEl.scrollTop on directory change, and normalizes paths once per item with fail-closed invalid configDir", async () => {
        const app: App = createMockApp();
        const listingByPath: ReadonlyMap<string, RemoteItem[]> = new Map<
            string,
            RemoteItem[]
        >([
            [
                "",
                Array.from({ length: 10 }, (_u: unknown, idx: number) =>
                    createDirItem(`Folder-${idx + 1}`)
                )
            ],
            ["Folder-1", [createDirItem("Folder-1/Nested")]]
        ]);
        const client: RemoteDirectoryBrowserClient = {
            listDirectories: vi.fn(
                async (dir: string = ""): Promise<RemoteItem[]> =>
                    listingByPath.get(dir) ?? []
            )
        };

        const modal: RemoteFolderBrowserModal = new RemoteFolderBrowserModal(
            app,
            client,
            "",
            ".obsidian",
            vi.fn()
        );
        document.body.appendChild(modal.containerEl);
        try {
            const normalizeSpy = vi.spyOn(util, "normalizeVaultPath");
            modal.open();
            await flushMicrotasks();

            // 1 call for initialPath ("") + 10 calls for 10 returned items (configDir normalized in constructor before spy)
            expect(normalizeSpy.mock.calls.length).toBeLessThanOrEqual(11);

            const listEl: HTMLDivElement | null = modal.contentEl.querySelector(
                ".vaultdav-folder-browser-list"
            );
            expect(listEl).not.toBeNull();
            if (listEl !== null) {
                listEl.scrollTop = 180;
            }
            const firstFolderBtn: HTMLButtonElement | null =
                modal.contentEl.querySelector(
                    "button.vaultdav-folder-browser-item"
                );
            firstFolderBtn?.focus();
            expect(activeDocument.activeElement).toBe(firstFolderBtn);

            // Clicking focused folder item restores focus to listEl and resets scrollTop to 0
            firstFolderBtn?.click();
            expect(activeDocument.activeElement).toBe(listEl);
            expect(listEl?.scrollTop).toBe(0);
            await flushMicrotasks();
            expect(activeDocument.activeElement).toBe(listEl);
            expect(listEl?.scrollTop).toBe(0);

            // Clicking focused breadcrumb restores focus to listEl and resets scrollTop to 0
            if (listEl !== null) {
                listEl.scrollTop = 95;
            }
            const rootCrumb: HTMLButtonElement | null =
                modal.contentEl.querySelector(
                    "button.vaultdav-folder-browser-crumb"
                );
            rootCrumb?.focus();
            expect(activeDocument.activeElement).toBe(rootCrumb);
            rootCrumb?.click();
            expect(activeDocument.activeElement).toBe(listEl);
            expect(listEl?.scrollTop).toBe(0);
            await flushMicrotasks();
            expect(activeDocument.activeElement).toBe(listEl);
            expect(listEl?.scrollTop).toBe(0);
        } finally {
            modal.close();
            modal.containerEl.remove();
        }

        // Fail-closed invalid configDir filters out all items and disables selection
        const invalidCfgModal: RemoteFolderBrowserModal =
            new RemoteFolderBrowserModal(
                app,
                {
                    listDirectories: async (): Promise<RemoteItem[]> => [
                        createDirItem("Documents")
                    ]
                },
                "Documents",
                "../invalid-config",
                vi.fn()
            );
        invalidCfgModal.open();
        await flushMicrotasks();
        expect(
            invalidCfgModal.contentEl.querySelectorAll(
                "button.vaultdav-folder-browser-item"
            ).length
        ).toBe(0);
        invalidCfgModal.close();
    });
});
