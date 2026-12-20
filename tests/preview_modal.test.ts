import type { App } from "obsidian";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { log } from "../src/log";
import type { SyncPreviewItem, SyncPreviewSummary } from "../src/types";
import {
    openSyncPreviewModal,
    PREVIEW_PAGE_SIZE,
    SyncPreviewModal
} from "../src/ui/preview_modal";
import { Modal as MockModal, Setting as MockSetting } from "./obsidian_mock";

function createMockApp(): App {
    return {} as unknown as App;
}

function createPreviewSummary(
    overrides: Partial<SyncPreviewSummary> = {}
): SyncPreviewSummary {
    return {
        conflicts: [],
        deleteLocal: [],
        deleteRemote: [],
        downloads: [],
        estimatedDownloadBytes: 0,
        estimatedUploadBytes: 0,
        foldersToCreate: [],
        massDeletionRisk: null,
        remoteBaseDirExists: true,
        renames: [],
        syncDirection: "bidirectional",
        uploads: [],
        warnings: [],
        ...overrides
    };
}

describe("SyncPreviewModal and openSyncPreviewModal", () => {
    beforeEach(() => {
        MockModal.instances.length = 0;
        MockSetting.instances.length = 0;
        vi.restoreAllMocks();
    });

    it("exports PREVIEW_PAGE_SIZE as 50", () => {
        expect(PREVIEW_PAGE_SIZE).toBe(50);
    });

    it("renders empty up-to-date state with hidden Apply changes button and default focus on Close", () => {
        const app: App = createMockApp();
        const focusSpy = vi.spyOn(HTMLElement.prototype, "focus");
        const modal: SyncPreviewModal = new SyncPreviewModal(
            app,
            createPreviewSummary(),
            vi.fn()
        );
        modal.open();

        const mockModal: MockModal | undefined = MockModal.instances[0];
        expect(mockModal?.title).toBe("Sync preview");
        expect(
            modal.modalEl.classList.contains("vaultdav-preview-modal-shell")
        ).toBe(true);
        expect(
            modal.contentEl.classList.contains("vaultdav-preview-modal")
        ).toBe(true);
        expect(
            modal.contentEl.querySelectorAll("h1, h2, h3, h4, h5, h6").length
        ).toBe(0);
        expect(
            modal.contentEl.querySelector(".vaultdav-preview-empty")
                ?.textContent
        ).toBe("Vault is already up to date.");
        expect(
            modal.contentEl.querySelector(".vaultdav-preview-summary")
        ).toBeNull();
        expect(
            modal.contentEl.querySelector(".vaultdav-preview-filters")
        ).toBeNull();
        expect(
            modal.contentEl.querySelector(".vaultdav-preview-list")
        ).toBeNull();

        const actionsSetting: MockSetting | undefined = MockSetting.instances[0];
        expect(actionsSetting?.buttons.length).toBe(1);
        expect(actionsSetting?.buttons[0]?.buttonEl.textContent).toBe("Close");
        expect(focusSpy).toHaveBeenCalledTimes(1);
        expect(focusSpy.mock.instances[0]).toBe(
            actionsSetting?.buttons[0]?.buttonEl
        );

        for (const el of Array.from(modal.contentEl.querySelectorAll("*"))) {
            expect(el.getAttribute("style")).toBeNull();
        }
    });

    it("renders warnings-only state with up-to-date message, visible redacted warnings, and hidden Apply changes button", () => {
        const app: App = createMockApp();
        const modal: SyncPreviewModal = new SyncPreviewModal(
            app,
            createPreviewSummary({
                warnings: [
                    {
                        kind: "warning",
                        message:
                            "Skipped https://alice:topsecret@cloud.example.com/big.bin",
                        path: "https://alice:secret2@cloud.example.com/big.bin",
                        size: 2048
                    },
                    {
                        kind: "warning",
                        message:
                            "Remote WebDAV target changed; previewing against an empty sync index."
                    },
                    {
                        kind: "warning",
                        message: "   "
                    }
                ]
            }),
            vi.fn()
        );
        modal.open();

        expect(
            modal.contentEl.querySelector(".vaultdav-preview-empty")
                ?.textContent
        ).toBe("Vault is already up to date.");
        expect(MockSetting.instances[0]?.buttons.length).toBe(1);
        expect(MockSetting.instances[0]?.buttons[0]?.buttonEl.textContent).toBe(
            "Close"
        );

        const chips: HTMLButtonElement[] = Array.from(
            modal.contentEl.querySelectorAll(".vaultdav-preview-chip")
        );
        expect(chips.map((btn: HTMLButtonElement) => btn.textContent)).toEqual([
            "All (3)",
            "Warnings (3)"
        ]);

        const rows: HTMLElement[] = Array.from(
            modal.contentEl.querySelectorAll(".vaultdav-preview-row")
        );
        expect(rows.length).toBe(3);

        // Warning with path displays both redacted path and redacted message + formatted size
        const firstPath: string =
            rows[0]?.querySelector(".vaultdav-preview-path")?.textContent ?? "";
        const firstMeta: string =
            rows[0]?.querySelector(".vaultdav-preview-meta")?.textContent ?? "";
        expect(firstPath).not.toContain("secret2");
        expect(firstPath).toContain("big.bin");
        expect(firstMeta).not.toContain("topsecret");
        expect(firstMeta).toContain("Skipped");
        expect(firstMeta).toContain("2.0 KB");

        // Warning without path displays message in primary text
        expect(
            rows[1]?.querySelector(".vaultdav-preview-path")?.textContent
        ).toBe(
            "Remote WebDAV target changed; previewing against an empty sync index."
        );
        expect(rows[1]?.querySelector(".vaultdav-preview-meta")).toBeNull();

        // Blank warning falls back to "Sync warning"
        expect(
            rows[2]?.querySelector(".vaultdav-preview-path")?.textContent
        ).toBe("Sync warning");
    });

    it("renders all 8 categories, rename oldPath -> path, local/remote folder badges, contextual notices, XSS-safe text, and filter chips", () => {
        const app: App = createMockApp();
        const modal: SyncPreviewModal = new SyncPreviewModal(
            app,
            createPreviewSummary({
                conflicts: [
                    {
                        isDirectory: false,
                        path: "notes/<script>alert(1)</script>.md",
                        size: 512,
                        type: "conflict"
                    }
                ],
                deleteLocal: [
                    {
                        isDirectory: false,
                        path: "old-local.md",
                        size: 128,
                        type: "delete_local"
                    },
                    {
                        isDirectory: true,
                        path: "empty-local-dir",
                        size: 0,
                        type: "delete_local"
                    }
                ],
                deleteRemote: [
                    {
                        isDirectory: false,
                        path: "old-remote.md",
                        size: 256,
                        type: "delete_remote"
                    },
                    {
                        isDirectory: true,
                        path: "empty-remote-dir",
                        size: 0,
                        type: "delete_remote"
                    }
                ],
                downloads: [
                    {
                        isDirectory: false,
                        path: "remote.md",
                        size: 1024,
                        type: "download"
                    }
                ],
                estimatedDownloadBytes: 1024,
                estimatedUploadBytes: 2048,
                foldersToCreate: [
                    {
                        isDirectory: true,
                        path: "LocalNew",
                        size: 0,
                        type: "create_local_dir"
                    },
                    {
                        isDirectory: true,
                        path: "RemoteNew",
                        size: 0,
                        type: "create_remote_dir"
                    }
                ],
                massDeletionRisk: {
                    affectedPaths: ["old-local.md", "old-remote.md"],
                    deleteLocalCount: 1,
                    deleteRemoteCount: 1,
                    deletionPercentage: 50,
                    totalDeletions: 2,
                    totalTrackedFiles: 4
                },
                remoteBaseDirExists: false,
                renames: [
                    {
                        isDirectory: false,
                        oldPath: "https://u:pw@host/a.md",
                        path: "b.md",
                        size: 300,
                        type: "rename_local"
                    }
                ],
                syncDirection: "upload_only",
                uploads: [
                    {
                        isDirectory: false,
                        path: "local.md",
                        size: 2048,
                        type: "upload"
                    }
                ],
                warnings: [{ kind: "warning", message: "Quota low" }]
            }),
            vi.fn()
        );
        modal.open();

        // Contextual banners
        const notices: string[] = Array.from(
            modal.contentEl.querySelectorAll(".vaultdav-preview-notice")
        ).map((el: Element) => el.textContent ?? "");
        expect(notices).toEqual([
            "Remote base directory does not exist yet and will be created on sync.",
            "Sync direction: upload only (push local).",
            "Mass deletion safety guard will require confirmation before deleting 2 files."
        ]);
        expect(
            modal.contentEl.querySelector(".vaultdav-preview-notice-warning")
                ?.textContent
        ).toContain("deleting 2 files");

        // Summary pills
        const summaryBadges: string[] = Array.from(
            modal.contentEl.querySelectorAll(
                ".vaultdav-preview-summary .vaultdav-preview-badge"
            )
        ).map((el: Element) => el.textContent ?? "");
        expect(summaryBadges).toContain("1 upload");
        expect(summaryBadges).toContain("1 download");
        expect(summaryBadges).toContain("1 rename");
        expect(summaryBadges).toContain("1 conflict");
        expect(summaryBadges).toContain("2 local deletions");
        expect(summaryBadges).toContain("2 remote deletions");
        expect(summaryBadges).toContain("2 folders");
        expect(summaryBadges).toContain("1 warning");
        expect(summaryBadges).toContain("Up 2.0 KB");
        expect(summaryBadges).toContain("Down 1.0 KB");

        // List region ARIA attributes & zero script tags
        const listEl: HTMLElement | null = modal.contentEl.querySelector(
            ".vaultdav-preview-list"
        );
        expect(listEl?.getAttribute("role")).toBe("region");
        expect(listEl?.getAttribute("tabindex")).toBe("0");
        expect(listEl?.getAttribute("aria-label")).toBe("Planned sync changes");
        expect(modal.contentEl.querySelector("script")).toBeNull();

        // Filter chips (All + 8 categories)
        const chips: HTMLButtonElement[] = Array.from(
            modal.contentEl.querySelectorAll(".vaultdav-preview-chip")
        );
        expect(chips.map((btn: HTMLButtonElement) => btn.textContent)).toEqual([
            "All (11)",
            "Uploads (1)",
            "Downloads (1)",
            "Renames (1)",
            "Conflicts (1)",
            "Local deletions (2)",
            "Remote deletions (2)",
            "Folders (2)",
            "Warnings (1)"
        ]);
        expect(chips[0]?.getAttribute("aria-pressed")).toBe("true");
        expect(chips[0]?.classList.contains("is-active")).toBe(true);
        expect(chips[1]?.getAttribute("aria-pressed")).toBe("false");

        // Switch to Renames chip -> redacted oldPath -> path
        chips[3]?.click();
        expect(chips[0]?.getAttribute("aria-pressed")).toBe("false");
        expect(chips[3]?.getAttribute("aria-pressed")).toBe("true");
        expect(chips[3]?.classList.contains("is-active")).toBe(true);
        const renameRows: HTMLElement[] = Array.from(
            modal.contentEl.querySelectorAll(".vaultdav-preview-row")
        );
        expect(renameRows.length).toBe(1);
        expect(
            renameRows[0]?.querySelector(".vaultdav-preview-badge")?.textContent
        ).toBe("Rename");
        const renamePathText: string =
            renameRows[0]?.querySelector(".vaultdav-preview-path")
                ?.textContent ?? "";
        expect(renamePathText).toContain(" -> b.md");
        expect(renamePathText).not.toContain("u:pw");
        expect(
            renameRows[0]?.querySelector(".vaultdav-preview-meta")?.textContent
        ).toBe("300 B");

        // Switch to Folders chip -> distinct Local folder vs Remote folder badges
        chips[7]?.click();
        const folderBadges: string[] = Array.from(
            modal.contentEl.querySelectorAll(
                ".vaultdav-preview-row .vaultdav-preview-badge"
            )
        ).map((el: Element) => el.textContent ?? "");
        expect(folderBadges).toEqual(["Local folder", "Remote folder"]);

        // Switch to Local deletions chip -> file size and "Folder" label for deleted dir
        chips[5]?.click();
        const localDelMetas: string[] = Array.from(
            modal.contentEl.querySelectorAll(
                ".vaultdav-preview-row .vaultdav-preview-meta"
            )
        ).map((el: Element) => el.textContent ?? "");
        expect(localDelMetas).toEqual(["128 B", "Folder"]);

        // Buttons: Close + CTA Apply changes
        const actionsSetting: MockSetting | undefined = MockSetting.instances[0];
        expect(actionsSetting?.buttons.length).toBe(2);
        expect(actionsSetting?.buttons[0]?.buttonEl.textContent).toBe("Close");
        expect(actionsSetting?.buttons[1]?.buttonEl.textContent).toBe(
            "Apply changes"
        );
        expect(actionsSetting?.buttons[1]?.cta).toBe(true);

        // Singular mass deletion + download_only notice + sanitized non-finite totalDeletions (omitted)
        const dlModal: SyncPreviewModal = new SyncPreviewModal(
            app,
            createPreviewSummary({
                massDeletionRisk: {
                    affectedPaths: ["one.md"],
                    deleteLocalCount: 1,
                    deleteRemoteCount: 0,
                    deletionPercentage: 100,
                    totalDeletions: 1,
                    totalTrackedFiles: 1
                },
                syncDirection: "download_only"
            }),
            vi.fn()
        );
        dlModal.open();
        const dlNotices: string[] = Array.from(
            dlModal.contentEl.querySelectorAll(".vaultdav-preview-notice")
        ).map((el: Element) => el.textContent ?? "");
        expect(dlNotices).toEqual([
            "Sync direction: download only (mirror remote).",
            "Mass deletion safety guard will require confirmation before deleting 1 file."
        ]);

        const nanRiskModal: SyncPreviewModal = new SyncPreviewModal(
            app,
            createPreviewSummary({
                massDeletionRisk: {
                    affectedPaths: [],
                    deleteLocalCount: 0,
                    deleteRemoteCount: 0,
                    deletionPercentage: 0,
                    totalDeletions: Number.NaN,
                    totalTrackedFiles: 0
                }
            }),
            vi.fn()
        );
        nanRiskModal.open();
        expect(
            nanRiskModal.contentEl.querySelector(
                ".vaultdav-preview-notice-warning"
            )
        ).toBeNull();
    });

    it("paginates rows in PREVIEW_PAGE_SIZE batches, preserves focus on exhaustion only when moreBtn was focused, and resets window on filter switch", () => {
        const app: App = createMockApp();
        const uploads: SyncPreviewItem[] = Array.from(
            { length: PREVIEW_PAGE_SIZE * 2 + 12 },
            (_unused: unknown, idx: number): SyncPreviewItem => ({
                isDirectory: false,
                path: `notes/file-${String(idx + 1).padStart(3, "0")}.md`,
                size: 100,
                type: "upload"
            })
        );
        const modal: SyncPreviewModal = new SyncPreviewModal(
            app,
            createPreviewSummary({
                downloads: [
                    {
                        isDirectory: false,
                        path: "remote-only.md",
                        size: 50,
                        type: "download"
                    }
                ],
                estimatedDownloadBytes: 50,
                estimatedUploadBytes: uploads.length * 100,
                uploads
            }),
            vi.fn()
        );
        modal.open();

        // Total is 113 items (112 uploads + 1 download) -> first page renders 50, pagination shows 63 remaining
        expect(
            modal.contentEl.querySelectorAll(".vaultdav-preview-row").length
        ).toBe(PREVIEW_PAGE_SIZE);
        expect(
            modal.contentEl.querySelector(".vaultdav-preview-pagination-count")
                ?.textContent
        ).toBe(`Showing ${PREVIEW_PAGE_SIZE} of ${PREVIEW_PAGE_SIZE * 2 + 13} items`);
        const moreBtn: HTMLButtonElement | null = modal.contentEl.querySelector(
            ".vaultdav-preview-more-btn"
        );
        expect(moreBtn?.textContent).toBe(`Show more (${PREVIEW_PAGE_SIZE + 13} remaining)`);

        // First click advances to second page without exhausting pagination
        const listEl: HTMLElement | null = modal.contentEl.querySelector(
            ".vaultdav-preview-list"
        );
        expect(listEl).not.toBeNull();
        document.body.appendChild(modal.containerEl);
        const listFocusSpy = vi.spyOn(listEl as HTMLElement, "focus");
        moreBtn?.focus();
        expect(activeDocument.activeElement).toBe(moreBtn);
        moreBtn?.click();

        expect(
            modal.contentEl.querySelectorAll(".vaultdav-preview-row").length
        ).toBe(PREVIEW_PAGE_SIZE * 2);
        expect(
            modal.contentEl.querySelector(".vaultdav-preview-pagination-count")
                ?.textContent
        ).toBe(
            `Showing ${PREVIEW_PAGE_SIZE * 2} of ${PREVIEW_PAGE_SIZE * 2 + 13} items`
        );
        expect(moreBtn?.textContent).toBe("Show more (13 remaining)");
        expect(listFocusSpy).not.toHaveBeenCalled();

        // Second click exhausts pagination while moreBtn is focused -> focus moves to listEl
        moreBtn?.focus();
        expect(activeDocument.activeElement).toBe(moreBtn);
        moreBtn?.click();

        expect(
            modal.contentEl.querySelectorAll(".vaultdav-preview-row").length
        ).toBe(PREVIEW_PAGE_SIZE * 2 + 13);
        expect(
            modal.contentEl.querySelector(".vaultdav-preview-pagination")
        ).toBeNull();
        expect(listFocusSpy).toHaveBeenCalledTimes(1);

        // Switching filter resets visible window back to PREVIEW_PAGE_SIZE and keeps pagination before actions
        const chips: HTMLButtonElement[] = Array.from(
            modal.contentEl.querySelectorAll(".vaultdav-preview-chip")
        );
        chips[1]?.click(); // Uploads (112)
        expect(
            modal.contentEl.querySelectorAll(".vaultdav-preview-row").length
        ).toBe(PREVIEW_PAGE_SIZE);
        const paginationAfterSwitch: HTMLElement | null =
            modal.contentEl.querySelector(".vaultdav-preview-pagination");
        const actionsEl: HTMLElement | null = modal.contentEl.querySelector(
            ".vaultdav-preview-actions"
        );
        expect(paginationAfterSwitch).not.toBeNull();
        expect(actionsEl).not.toBeNull();
        expect(paginationAfterSwitch?.nextElementSibling).toBe(actionsEl);
        const uploadsMoreBtn: HTMLButtonElement | null =
            modal.contentEl.querySelector(".vaultdav-preview-more-btn");
        expect(uploadsMoreBtn?.textContent).toBe(
            `Show more (${PREVIEW_PAGE_SIZE + 12} remaining)`
        );

        // Clicking moreBtn when NOT focused does not steal focus to listEl upon exhaustion
        listFocusSpy.mockClear();
        chips[1]?.focus();
        expect(activeDocument.activeElement).toBe(chips[1]);
        uploadsMoreBtn?.click();
        uploadsMoreBtn?.click();
        expect(
            modal.contentEl.querySelectorAll(".vaultdav-preview-row").length
        ).toBe(PREVIEW_PAGE_SIZE * 2 + 12);
        expect(listFocusSpy).not.toHaveBeenCalled();

        modal.containerEl.remove();
    });

    it("settles once on Apply changes, Close, external close, and pre-aborted/mid-open AbortSignal with clean class and DOM teardown", async () => {
        const app: App = createMockApp();
        const populatedSummary: SyncPreviewSummary = createPreviewSummary({
            estimatedUploadBytes: 100,
            uploads: [
                {
                    isDirectory: false,
                    path: "note.md",
                    size: 100,
                    type: "upload"
                }
            ]
        });

        // Pre-aborted signal resolves false immediately without opening modal
        const preAborted: AbortController = new AbortController();
        preAborted.abort();
        await expect(
            openSyncPreviewModal(app, populatedSummary, preAborted.signal)
        ).resolves.toBe(false);
        expect(MockModal.instances.length).toBe(0);

        // Apply changes resolves true, cleans up shell & content classes, and settles once
        const applyController: AbortController = new AbortController();
        const applyPromise: Promise<boolean> = openSyncPreviewModal(
            app,
            populatedSummary,
            applyController.signal
        );
        const applyModal: MockModal | undefined = MockModal.instances[0];
        MockSetting.instances[0]?.buttons[1]?.buttonEl.click();
        applyModal?.close();
        applyModal?.onClose();
        applyController.abort();
        await expect(applyPromise).resolves.toBe(true);
        expect(
            applyModal?.modalEl.classList.contains("vaultdav-preview-modal-shell")
        ).toBe(false);
        expect(
            applyModal?.contentEl.classList.contains("vaultdav-preview-modal")
        ).toBe(false);
        expect(applyModal?.contentEl.childElementCount).toBe(0);

        // Close button resolves false
        const closePromise: Promise<boolean> = openSyncPreviewModal(
            app,
            populatedSummary
        );
        MockSetting.instances[1]?.buttons[0]?.buttonEl.click();
        await expect(closePromise).resolves.toBe(false);

        // External close (Escape/backdrop) resolves false
        const escPromise: Promise<boolean> = openSyncPreviewModal(
            app,
            populatedSummary
        );
        MockModal.instances[2]?.close();
        await expect(escPromise).resolves.toBe(false);

        // Mid-open abort closes modal, resolves false, and detaches signal listener
        const midController: AbortController = new AbortController();
        const removeListenerSpy = vi.spyOn(
            midController.signal,
            "removeEventListener"
        );
        const midPromise: Promise<boolean> = openSyncPreviewModal(
            app,
            populatedSummary,
            midController.signal
        );
        const midModal: MockModal | undefined = MockModal.instances[3];
        expect(midModal?.isOpen).toBe(true);
        midController.abort();
        await expect(midPromise).resolves.toBe(false);
        expect(midModal?.isOpen).toBe(false);
        expect(
            midModal?.modalEl.classList.contains("vaultdav-preview-modal-shell")
        ).toBe(false);
        expect(removeListenerSpy).toHaveBeenCalledWith(
            "abort",
            expect.any(Function)
        );
    });

    it("materializes rows lazily per page across category boundaries, preserves listEl tabindex=0 on pager exhaustion, and guards openSyncPreviewModal against deferred abort and throwing open()", async () => {
        const { util } = await import("../src/utilities");
        const app: App = createMockApp();

        const uploads: SyncPreviewItem[] = Array.from(
            { length: 80 },
            (_u: unknown, idx: number): SyncPreviewItem => ({
                isDirectory: false,
                path: `up-${idx + 1}.md`,
                size: 100 + idx,
                type: "upload"
            })
        );
        const downloads: SyncPreviewItem[] = Array.from(
            { length: 70 },
            (_u: unknown, idx: number): SyncPreviewItem => ({
                isDirectory: false,
                path: `down-${idx + 1}.md`,
                size: 200 + idx,
                type: "download"
            })
        );

        const formatSizeSpy = vi.spyOn(util, "formatByteSize");
        const modal: SyncPreviewModal = new SyncPreviewModal(
            app,
            createPreviewSummary({
                downloads,
                estimatedDownloadBytes: 0,
                estimatedUploadBytes: 0,
                uploads
            }),
            vi.fn()
        );
        document.body.appendChild(modal.containerEl);
        try {
            modal.open();
            // Lazy open: only the first page (50 items) should format byte sizes, not all 150
            expect(formatSizeSpy).toHaveBeenCalledTimes(PREVIEW_PAGE_SIZE);

            const moreBtn: HTMLButtonElement | null =
                modal.contentEl.querySelector(".vaultdav-preview-more-btn");
            expect(moreBtn).not.toBeNull();

            // Page 2 spans uploads [50..79] (30 items) + downloads [0..19] (20 items)
            moreBtn?.click();
            expect(formatSizeSpy).toHaveBeenCalledTimes(PREVIEW_PAGE_SIZE * 2);
            const rowsAfterPage2: HTMLElement[] = Array.from(
                modal.contentEl.querySelectorAll(".vaultdav-preview-row")
            );
            expect(rowsAfterPage2.length).toBe(100);
            expect(
                rowsAfterPage2[79]?.querySelector(".vaultdav-preview-path")
                    ?.textContent
            ).toBe("up-80.md");
            expect(
                rowsAfterPage2[80]?.querySelector(".vaultdav-preview-path")
                    ?.textContent
            ).toBe("down-1.md");
            expect(
                rowsAfterPage2[99]?.querySelector(".vaultdav-preview-path")
                    ?.textContent
            ).toBe("down-20.md");

            // Page 3 exhausts remaining 50 downloads and preserves listEl tabindex="0"
            moreBtn?.focus();
            moreBtn?.click();
            expect(formatSizeSpy).toHaveBeenCalledTimes(150);
            const listEl: HTMLElement | null = modal.contentEl.querySelector(
                ".vaultdav-preview-list"
            );
            expect(listEl?.getAttribute("tabindex")).toBe("0");
            expect(activeDocument.activeElement).toBe(listEl);
        } finally {
            modal.close();
            modal.containerEl.remove();
        }

        // openSyncPreviewModal handles synchronous open() throw cleanly
        const errorSpy = vi
            .spyOn(log, "error")
            .mockImplementation((): void => undefined);
        const throwCtrl: AbortController = new AbortController();
        const removeSpy = vi.spyOn(throwCtrl.signal, "removeEventListener");
        const throwOpenSpy = vi
            .spyOn(MockModal.prototype, "open")
            .mockImplementation((): void => {
                throw new Error("preview open failed");
            });
        await expect(
            openSyncPreviewModal(app, createPreviewSummary(), throwCtrl.signal)
        ).resolves.toBe(false);
        expect(errorSpy).toHaveBeenCalled();
        expect(removeSpy).toHaveBeenCalledTimes(1);
        throwOpenSpy.mockRestore();

        // Verify flexbox horizontal-overflow CSS guards in styles.css
        const fsModuleName: string = "node:fs";
        const fs = (await import(fsModuleName)) as {
            readFileSync: (p: string, enc: "utf-8") => string;
        };
        const cssText: string = fs.readFileSync("styles.css", "utf-8");
        expect(cssText).toMatch(
            /\.vaultdav-folder-browser-error\s*\{[^}]*\bmin-width\s*:\s*0\b/
        );
        expect(cssText).toMatch(
            /\.vaultdav-folder-browser-error-text\s*\{[^}]*\bmax-width\s*:\s*100%/
        );
        expect(cssText).toMatch(
            /\.vaultdav-preview-meta\s*\{[^}]*\bmax-width\s*:\s*100%/
        );
    });
});
