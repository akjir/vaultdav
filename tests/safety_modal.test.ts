import type { App } from "obsidian";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { log } from "../src/log";
import type { MassDeletionSummary } from "../src/types";
import {
    confirmMassDeletionModal,
    confirmResetSyncIndexModal,
    MassDeletionModal,
    MAX_PREVIEW_PATHS,
    ResetSyncIndexModal
} from "../src/ui/safety_modal";
import { Modal as MockModal, Setting as MockSetting } from "./obsidian_mock";

function createMockApp(): App {
    return {} as unknown as App;
}

function createSummary(
    overrides: Partial<MassDeletionSummary> = {}
): MassDeletionSummary {
    return {
        affectedPaths: ["notes/a.md", "notes/b.md", "notes/c.md"],
        deleteLocalCount: 2,
        deleteRemoteCount: 1,
        deletionPercentage: 15,
        totalDeletions: 3,
        totalTrackedFiles: 20,
        ...overrides
    };
}

describe("MassDeletionModal and confirmMassDeletionModal", () => {
    beforeEach(() => {
        MockModal.instances.length = 0;
        MockSetting.instances.length = 0;
        vi.restoreAllMocks();
    });

    it("exports MAX_PREVIEW_PATHS as 20", () => {
        expect(MAX_PREVIEW_PATHS).toBe(20);
    });

    it("renders title via setTitle, summary prose, escaped path list, focus on Cancel, and mod-destructive on Delete files without inline styles or headings", () => {
        const app: App = createMockApp();
        const summary: MassDeletionSummary = createSummary({
            affectedPaths: [
                "notes/<script>alert(1)</script>.md",
                "notes/second.md"
            ],
            deleteLocalCount: 1,
            deleteRemoteCount: 1,
            deletionPercentage: 13.333,
            totalDeletions: 2,
            totalTrackedFiles: 15
        });
        const onResolve = vi.fn();
        const modal: MassDeletionModal = new MassDeletionModal(
            app,
            summary,
            onResolve
        );

        const focusSpy = vi.spyOn(HTMLElement.prototype, "focus");
        modal.open();

        const mockModal: MockModal | undefined = MockModal.instances[0];
        expect(mockModal?.isOpen).toBe(true);
        expect(mockModal?.title).toBe("Confirm mass deletion");
        expect(modal.titleEl.textContent).toBe("Confirm mass deletion");
        expect(modal.contentEl.querySelectorAll("h1, h2, h3, h4, h5, h6").length).toBe(
            0
        );
        expect(modal.contentEl.classList.contains("vaultdav-safety-modal")).toBe(
            true
        );

        const summaryEl: Element | null = modal.contentEl.querySelector(
            "p.vaultdav-safety-summary"
        );
        expect(summaryEl?.textContent).toBe(
            "Synchronization plans to delete 2 files (1 local, 1 on Nextcloud, 13.3% of tracked files). Do you want to proceed?"
        );

        const listRegionEl: Element | null = modal.contentEl.querySelector(
            "div.vaultdav-safety-list"
        );
        expect(listRegionEl).not.toBeNull();
        expect(listRegionEl?.getAttribute("role")).toBe("region");
        expect(listRegionEl?.getAttribute("tabindex")).toBe("0");
        expect(listRegionEl?.getAttribute("aria-label")).toBe(
            "Files scheduled for deletion"
        );
        const listEl: Element | null = listRegionEl?.querySelector(
            "ul.vaultdav-safety-list-items"
        ) ?? null;
        expect(listEl).not.toBeNull();
        expect(listEl?.getAttribute("role")).toBeNull();
        const pathItems: NodeListOf<Element> = listEl
            ? listEl.querySelectorAll("li.vaultdav-safety-path")
            : modal.contentEl.querySelectorAll("li.vaultdav-safety-path");
        expect(pathItems.length).toBe(2);
        expect(pathItems[0]?.textContent).toBe(
            "notes/<script>alert(1)</script>.md"
        );
        expect(modal.contentEl.querySelector("script")).toBeNull();
        expect(modal.contentEl.querySelector(".vaultdav-safety-more")).toBeNull();

        const actionsSetting: MockSetting | undefined = MockSetting.instances[0];
        expect(actionsSetting).toBeDefined();
        expect(
            actionsSetting?.settingEl.classList.contains("vaultdav-safety-actions")
        ).toBe(true);
        expect(actionsSetting?.buttons.length).toBe(2);

        const cancelBtn = actionsSetting?.buttons[0];
        const deleteBtn = actionsSetting?.buttons[1];
        expect(cancelBtn?.buttonEl.textContent).toBe("Cancel");
        expect(cancelBtn?.destructive).toBe(false);
        expect(cancelBtn?.warning).toBe(false);
        expect(cancelBtn?.buttonEl.classList.contains("mod-destructive")).toBe(
            false
        );
        expect(deleteBtn?.buttonEl.textContent).toBe("Delete files");
        expect(deleteBtn?.destructive).toBe(true);
        expect(deleteBtn?.warning).toBe(false);
        expect(deleteBtn?.buttonEl.classList.contains("mod-destructive")).toBe(
            true
        );
        expect(focusSpy).toHaveBeenCalledTimes(1);
        expect(focusSpy.mock.instances[0]).toBe(cancelBtn?.buttonEl);

        const allElements: NodeListOf<Element> = modal.contentEl.querySelectorAll("*");
        for (const el of Array.from(allElements)) {
            expect(el.getAttribute("style")).toBeNull();
        }
    });

    it("formats singular count, whole/non-finite percentages, totalTrackedFiles === 0, and truncates paths beyond MAX_PREVIEW_PATHS", () => {
        const app: App = createMockApp();

        // Singular + whole percentage
        const singularModal: MassDeletionModal = new MassDeletionModal(
            app,
            createSummary({
                affectedPaths: ["only.md"],
                deleteLocalCount: 0,
                deleteRemoteCount: 1,
                deletionPercentage: 10.0,
                totalDeletions: 1,
                totalTrackedFiles: 10
            }),
            vi.fn()
        );
        singularModal.open();
        expect(
            singularModal.contentEl.querySelector(".vaultdav-safety-summary")
                ?.textContent
        ).toBe(
            "Synchronization plans to delete 1 file (0 local, 1 on Nextcloud, 10% of tracked files). Do you want to proceed?"
        );

        // Non-finite percentage falls back to 0%
        const nanPctModal: MassDeletionModal = new MassDeletionModal(
            app,
            createSummary({
                affectedPaths: ["a.md"],
                deleteLocalCount: 1,
                deleteRemoteCount: 0,
                deletionPercentage: Number.NaN,
                totalDeletions: 1,
                totalTrackedFiles: 10
            }),
            vi.fn()
        );
        nanPctModal.open();
        expect(
            nanPctModal.contentEl.querySelector(".vaultdav-safety-summary")
                ?.textContent
        ).toBe(
            "Synchronization plans to delete 1 file (1 local, 0 on Nextcloud, 0% of tracked files). Do you want to proceed?"
        );

        // totalTrackedFiles === 0 omits percentage clause
        const zeroTrackedModal: MassDeletionModal = new MassDeletionModal(
            app,
            createSummary({
                affectedPaths: ["a.md", "b.md"],
                deleteLocalCount: 1,
                deleteRemoteCount: 1,
                deletionPercentage: 0,
                totalDeletions: 2,
                totalTrackedFiles: 0
            }),
            vi.fn()
        );
        zeroTrackedModal.open();
        expect(
            zeroTrackedModal.contentEl.querySelector(".vaultdav-safety-summary")
                ?.textContent
        ).toBe(
            "Synchronization plans to delete 2 files (1 local, 1 on Nextcloud). Do you want to proceed?"
        );

        // Preview truncation at MAX_PREVIEW_PATHS (25 paths -> 20 items + "And 5 more...")
        const twentyFivePaths: string[] = Array.from(
            { length: 25 },
            (_unused: unknown, index: number): string =>
                `folder/file-${String(index + 1).padStart(2, "0")}.md`
        );
        const truncatedModal: MassDeletionModal = new MassDeletionModal(
            app,
            createSummary({
                affectedPaths: twentyFivePaths,
                deleteLocalCount: 25,
                deleteRemoteCount: 0,
                deletionPercentage: 50,
                totalDeletions: 25,
                totalTrackedFiles: 50
            }),
            vi.fn()
        );
        truncatedModal.open();
        const renderedItems: NodeListOf<Element> =
            truncatedModal.contentEl.querySelectorAll("li.vaultdav-safety-path");
        expect(renderedItems.length).toBe(MAX_PREVIEW_PATHS);
        expect(renderedItems[0]?.textContent).toBe("folder/file-01.md");
        expect(renderedItems[19]?.textContent).toBe("folder/file-20.md");
        expect(
            truncatedModal.contentEl.querySelector("p.vaultdav-safety-more")
                ?.textContent
        ).toBe("And 5 more...");

        // Exact boundary (MAX_PREVIEW_PATHS === 20) renders no overflow text, and 99.96% rounds to 100%
        const exactTwentyPaths: string[] = twentyFivePaths.slice(
            0,
            MAX_PREVIEW_PATHS
        );
        const exactBoundaryModal: MassDeletionModal = new MassDeletionModal(
            app,
            createSummary({
                affectedPaths: exactTwentyPaths,
                deleteLocalCount: -3,
                deleteRemoteCount: Number.POSITIVE_INFINITY,
                deletionPercentage: 99.96,
                totalDeletions: 20,
                totalTrackedFiles: 20
            }),
            vi.fn()
        );
        exactBoundaryModal.open();
        expect(
            exactBoundaryModal.contentEl.querySelectorAll("li.vaultdav-safety-path")
                .length
        ).toBe(MAX_PREVIEW_PATHS);
        expect(
            exactBoundaryModal.contentEl.querySelector("p.vaultdav-safety-more")
        ).toBeNull();
        expect(
            exactBoundaryModal.contentEl.querySelector(".vaultdav-safety-summary")
                ?.textContent
        ).toBe(
            "Synchronization plans to delete 20 files (0 local, 0 on Nextcloud, 100% of tracked files). Do you want to proceed?"
        );
    });

    it("resolves true when Delete files is clicked, cleans up DOM and classes, and settles only once", async () => {
        const app: App = createMockApp();
        const controller: AbortController = new AbortController();
        const promise: Promise<boolean> = confirmMassDeletionModal(
            app,
            createSummary(),
            controller.signal
        );

        expect(MockModal.instances.length).toBe(1);
        const modal: MockModal | undefined = MockModal.instances[0];
        expect(modal?.isOpen).toBe(true);

        const actionsSetting: MockSetting | undefined = MockSetting.instances[0];
        const deleteBtn = actionsSetting?.buttons[1];
        expect(deleteBtn?.buttonEl.textContent).toBe("Delete files");

        deleteBtn?.buttonEl.click();
        modal?.close();
        modal?.onClose();
        controller.abort();

        await expect(promise).resolves.toBe(true);
        expect(modal?.isOpen).toBe(false);
        expect(modal?.contentEl.classList.contains("vaultdav-safety-modal")).toBe(
            false
        );
        expect(modal?.contentEl.childElementCount).toBe(0);
    });

    it("resolves false when Cancel is clicked or when closed externally (Escape/backdrop)", async () => {
        const app: App = createMockApp();

        // Cancel click
        const cancelPromise: Promise<boolean> = confirmMassDeletionModal(
            app,
            createSummary()
        );
        const cancelModal: MockModal | undefined = MockModal.instances[0];
        const cancelSetting: MockSetting | undefined = MockSetting.instances[0];
        cancelSetting?.buttons[0]?.buttonEl.click();
        await expect(cancelPromise).resolves.toBe(false);
        expect(cancelModal?.isOpen).toBe(false);

        // External close (Escape / backdrop)
        const closePromise: Promise<boolean> = confirmMassDeletionModal(
            app,
            createSummary()
        );
        const closeModal: MockModal | undefined = MockModal.instances[1];
        expect(closeModal?.isOpen).toBe(true);
        closeModal?.close();
        await expect(closePromise).resolves.toBe(false);
        expect(closeModal?.isOpen).toBe(false);
    });

    it("enforces single-settlement when onResolve is passed directly to MassDeletionModal", () => {
        const app: App = createMockApp();
        const onResolve = vi.fn();
        const modal: MassDeletionModal = new MassDeletionModal(
            app,
            createSummary(),
            onResolve
        );
        modal.open();
        const deleteBtn = MockSetting.instances[0]?.buttons[1];
        deleteBtn?.buttonEl.click();
        modal.onClose();
        modal.close();

        expect(onResolve).toHaveBeenCalledTimes(1);
        expect(onResolve).toHaveBeenCalledWith(true);
    });

    it("resolves false immediately without opening when AbortSignal is already aborted", async () => {
        const app: App = createMockApp();
        const controller: AbortController = new AbortController();
        controller.abort();

        const result: boolean = await confirmMassDeletionModal(
            app,
            createSummary(),
            controller.signal
        );
        expect(result).toBe(false);
        expect(MockModal.instances.length).toBe(0);
    });

    it("guards direct onOpen() against pre-aborted AbortSignal and stale DOM", () => {
        const app: App = createMockApp();
        const abortedController: AbortController = new AbortController();
        abortedController.abort();
        const addListenerSpy = vi.spyOn(
            abortedController.signal,
            "addEventListener"
        );
        const onResolveAborted = vi.fn();
        const abortedModal: MassDeletionModal = new MassDeletionModal(
            app,
            createSummary(),
            onResolveAborted,
            abortedController.signal
        );
        const closeSpy = vi.spyOn(abortedModal, "close");

        abortedModal.onOpen();
        expect(closeSpy).toHaveBeenCalledTimes(1);
        expect(addListenerSpy).not.toHaveBeenCalled();
        expect(abortedModal.contentEl.childElementCount).toBe(0);
        expect(onResolveAborted).toHaveBeenCalledTimes(1);
        expect(onResolveAborted).toHaveBeenCalledWith(false);

        // Stale DOM check on direct onOpen()
        const staleModal: MassDeletionModal = new MassDeletionModal(
            app,
            createSummary(),
            vi.fn()
        );
        staleModal.contentEl.createDiv({ cls: "stale-marker", text: "stale" });
        staleModal.onOpen();
        expect(staleModal.contentEl.querySelector(".stale-marker")).toBeNull();
        expect(
            staleModal.contentEl.querySelector(".vaultdav-safety-summary")
        ).not.toBeNull();
    });

    it("closes modal, resolves false, and detaches AbortSignal listener when aborted while open", async () => {
        const app: App = createMockApp();
        const controller: AbortController = new AbortController();
        const removeListenerSpy = vi.spyOn(
            controller.signal,
            "removeEventListener"
        );

        const promise: Promise<boolean> = confirmMassDeletionModal(
            app,
            createSummary(),
            controller.signal
        );
        const modal: MockModal | undefined = MockModal.instances[0];
        expect(modal?.isOpen).toBe(true);

        controller.abort();
        await expect(promise).resolves.toBe(false);
        expect(modal?.isOpen).toBe(false);
        expect(modal?.contentEl.classList.contains("vaultdav-safety-modal")).toBe(
            false
        );
        expect(modal?.contentEl.childElementCount).toBe(0);
        expect(removeListenerSpy).toHaveBeenCalledWith(
            "abort",
            expect.any(Function)
        );
    });

    it("detaches AbortSignal listener on normal close so subsequent aborts do not re-close", async () => {
        const app: App = createMockApp();
        const controller: AbortController = new AbortController();
        const removeListenerSpy = vi.spyOn(
            controller.signal,
            "removeEventListener"
        );

        const promise: Promise<boolean> = confirmMassDeletionModal(
            app,
            createSummary(),
            controller.signal
        );
        const modal: MockModal | undefined = MockModal.instances[0];
        expect(modal).toBeDefined();
        const closeSpy = vi.spyOn(modal as MockModal, "close");

        MockSetting.instances[0]?.buttons[0]?.buttonEl.click();
        await expect(promise).resolves.toBe(false);
        expect(removeListenerSpy).toHaveBeenCalledTimes(1);
        expect(closeSpy).toHaveBeenCalledTimes(1);

        controller.abort();
        expect(closeSpy).toHaveBeenCalledTimes(1);
    });

    it("omits empty path list, redacts displayed paths, clamps extreme percentages, adds ARIA attributes, and settles on abort even if close() is a no-op", async () => {
        const app: App = createMockApp();

        const emptyModal: MassDeletionModal = new MassDeletionModal(
            app,
            createSummary({
                affectedPaths: [],
                deletionPercentage: 1e308
            }),
            vi.fn()
        );
        emptyModal.open();
        expect(
            emptyModal.contentEl.querySelector(".vaultdav-safety-list")
        ).toBeNull();
        expect(
            emptyModal.contentEl.querySelector(".vaultdav-safety-summary")
                ?.textContent
        ).toContain("100% of tracked files");

        const redactedModal: MassDeletionModal = new MassDeletionModal(
            app,
            createSummary({
                affectedPaths: [
                    "https://alice:topsecret@cloud.example.com/a.md"
                ]
            }),
            vi.fn()
        );
        redactedModal.open();
        const listEl: HTMLElement | null = redactedModal.contentEl.querySelector(
            ".vaultdav-safety-list"
        );
        expect(listEl?.getAttribute("tabindex")).toBe("0");
        expect(listEl?.getAttribute("role")).toBe("region");
        expect(listEl?.getAttribute("aria-label")).toBe(
            "Files scheduled for deletion"
        );
        expect(listEl?.textContent).not.toContain("topsecret");

        const controller: AbortController = new AbortController();
        const promise: Promise<boolean> = confirmMassDeletionModal(
            app,
            createSummary(),
            controller.signal
        );
        const modalInstance: MockModal | undefined =
            MockModal.instances[MockModal.instances.length - 1];
        vi.spyOn(modalInstance as MockModal, "close").mockImplementation(
            (): void => undefined
        );
        controller.abort();
        await expect(promise).resolves.toBe(false);
    });

    it("detaches AbortSignal listener immediately in settleAndClose even when modal.close() throws or skips onClose()", async () => {
        const warnSpy = vi
            .spyOn(log, "warn")
            .mockImplementation((): void => undefined);
        const app: App = createMockApp();
        const controller: AbortController = new AbortController();
        const removeListenerSpy = vi.spyOn(
            controller.signal,
            "removeEventListener"
        );

        const promise: Promise<boolean> = confirmMassDeletionModal(
            app,
            createSummary(),
            controller.signal
        );
        const modalInstance: MockModal | undefined =
            MockModal.instances[MockModal.instances.length - 1];
        expect(modalInstance).toBeDefined();
        const closeSpy = vi
            .spyOn(modalInstance as MockModal, "close")
            .mockImplementation((): void => {
                throw new Error("Simulated close failure");
            });

        MockSetting.instances[0]?.buttons[0]?.buttonEl.click();
        await expect(promise).resolves.toBe(false);
        expect(removeListenerSpy).toHaveBeenCalledTimes(1);
        expect(closeSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledTimes(1);

        controller.abort();
        expect(closeSpy).toHaveBeenCalledTimes(1);
    });
});

describe("ResetSyncIndexModal and confirmResetSyncIndexModal", () => {
    beforeEach(() => {
        MockModal.instances.length = 0;
        MockSetting.instances.length = 0;
        vi.restoreAllMocks();
    });

    it("renders title via setTitle, both summary paragraphs, Cancel with default focus, and Reset index with mod-destructive without headings or inline styles", () => {
        const app: App = createMockApp();
        const onResolve = vi.fn();
        const modal: ResetSyncIndexModal = new ResetSyncIndexModal(
            app,
            onResolve
        );

        const focusSpy = vi.spyOn(HTMLElement.prototype, "focus");
        modal.open();

        const mockModal: MockModal | undefined = MockModal.instances[0];
        expect(mockModal?.isOpen).toBe(true);
        expect(mockModal?.title).toBe("Reset local sync index");
        expect(modal.titleEl.textContent).toBe("Reset local sync index");
        expect(
            modal.contentEl.querySelectorAll("h1, h2, h3, h4, h5, h6").length
        ).toBe(0);
        expect(
            modal.contentEl.classList.contains("vaultdav-safety-modal")
        ).toBe(true);

        const summaryEls: NodeListOf<Element> =
            modal.contentEl.querySelectorAll("p.vaultdav-safety-summary");
        expect(summaryEls.length).toBe(2);
        expect(summaryEls[0]?.textContent).toBe(
            "Resetting clears the local sync index (sync-state.json) on this device without deleting any vault or Nextcloud files."
        );
        expect(summaryEls[1]?.textContent).toBe(
            "The next sync will run a full scan and reconcile existing files."
        );

        const actionsSetting: MockSetting | undefined =
            MockSetting.instances[0];
        expect(actionsSetting).toBeDefined();
        expect(
            actionsSetting?.settingEl.classList.contains(
                "vaultdav-safety-actions"
            )
        ).toBe(true);
        expect(actionsSetting?.buttons.length).toBe(2);

        const cancelBtn = actionsSetting?.buttons[0];
        const resetBtn = actionsSetting?.buttons[1];
        expect(cancelBtn?.buttonEl.textContent).toBe("Cancel");
        expect(cancelBtn?.destructive).toBe(false);
        expect(cancelBtn?.warning).toBe(false);
        expect(cancelBtn?.buttonEl.classList.contains("mod-destructive")).toBe(
            false
        );
        expect(resetBtn?.buttonEl.textContent).toBe("Reset index");
        expect(resetBtn?.destructive).toBe(true);
        expect(resetBtn?.warning).toBe(false);
        expect(resetBtn?.buttonEl.classList.contains("mod-destructive")).toBe(
            true
        );
        expect(focusSpy).toHaveBeenCalledTimes(1);
        expect(focusSpy.mock.instances[0]).toBe(cancelBtn?.buttonEl);

        for (const el of Array.from(modal.contentEl.querySelectorAll("*"))) {
            expect(el.getAttribute("style")).toBeNull();
        }
    });

    it("settles once on confirm, cancel, and external close with clean DOM teardown", async () => {
        const app: App = createMockApp();

        // Confirm
        const confirmPromise: Promise<boolean> =
            confirmResetSyncIndexModal(app);
        const confirmModal: MockModal | undefined = MockModal.instances[0];
        MockSetting.instances[0]?.buttons[1]?.buttonEl.click();
        confirmModal?.close();
        confirmModal?.onClose();
        await expect(confirmPromise).resolves.toBe(true);
        expect(confirmModal?.isOpen).toBe(false);
        expect(
            confirmModal?.contentEl.classList.contains("vaultdav-safety-modal")
        ).toBe(false);
        expect(confirmModal?.contentEl.childElementCount).toBe(0);

        // Cancel
        const cancelPromise: Promise<boolean> = confirmResetSyncIndexModal(app);
        const cancelModal: MockModal | undefined = MockModal.instances[1];
        MockSetting.instances[1]?.buttons[0]?.buttonEl.click();
        await expect(cancelPromise).resolves.toBe(false);
        expect(cancelModal?.isOpen).toBe(false);

        // External close (Escape / backdrop)
        const closePromise: Promise<boolean> = confirmResetSyncIndexModal(app);
        const closeModal: MockModal | undefined = MockModal.instances[2];
        closeModal?.close();
        await expect(closePromise).resolves.toBe(false);
        expect(closeModal?.isOpen).toBe(false);
    });

    it("handles pre-aborted and mid-open AbortSignal with listener cleanup and DOM teardown", async () => {
        const app: App = createMockApp();

        // Pre-aborted
        const preAborted: AbortController = new AbortController();
        preAborted.abort();
        await expect(
            confirmResetSyncIndexModal(app, preAborted.signal)
        ).resolves.toBe(false);
        expect(MockModal.instances.length).toBe(0);

        // Mid-open abort
        const controller: AbortController = new AbortController();
        const removeListenerSpy = vi.spyOn(
            controller.signal,
            "removeEventListener"
        );
        const promise: Promise<boolean> = confirmResetSyncIndexModal(
            app,
            controller.signal
        );
        const modal: MockModal | undefined = MockModal.instances[0];
        expect(modal?.isOpen).toBe(true);

        controller.abort();
        await expect(promise).resolves.toBe(false);
        expect(modal?.isOpen).toBe(false);
        expect(
            modal?.contentEl.classList.contains("vaultdav-safety-modal")
        ).toBe(false);
        expect(modal?.contentEl.childElementCount).toBe(0);
        expect(removeListenerSpy).toHaveBeenCalledWith(
            "abort",
            expect.any(Function)
        );
    });
});

describe("AbortableModal resilience, openAbortableModal, and openExternalUrl", () => {
    beforeEach(() => {
        MockModal.instances.length = 0;
        MockSetting.instances.length = 0;
        vi.restoreAllMocks();
    });

    it("settles modal even when cleanupOnClose() or contentEl.empty() throws, keeps cleanup idempotent, and closes modal in finally when onResolve throws", async () => {
        const warnSpy = vi
            .spyOn(log, "warn")
            .mockImplementation((): void => undefined);
        const app: App = createMockApp();

        // 1. cleanupOnClose() throwing during onClose() still clears DOM and settles promise
        class ThrowingCleanupModal extends MassDeletionModal {
            public cleanupCalls: number = 0;

            protected override cleanupOnClose(): void {
                this.cleanupCalls += 1;
                throw new Error("Simulated cleanup error");
            }
        }
        const onResolve1 = vi.fn();
        const modal1: ThrowingCleanupModal = new ThrowingCleanupModal(
            app,
            createSummary(),
            onResolve1
        );
        modal1.open();
        modal1.close();
        expect(onResolve1).toHaveBeenCalledTimes(1);
        expect(onResolve1).toHaveBeenCalledWith(false);
        expect(modal1.contentEl.childElementCount).toBe(0);
        expect(modal1.cleanupCalls).toBe(1);
        expect(warnSpy).toHaveBeenCalled();

        // Subsequent onClose() does not double-run cleanup
        modal1.onClose();
        expect(modal1.cleanupCalls).toBe(1);

        // 2. contentEl.empty() throwing during onClose() still settles promise
        const promise2: Promise<boolean> = confirmResetSyncIndexModal(app);
        const modal2: MockModal | undefined = MockModal.instances[1];
        expect(modal2).toBeDefined();
        if (modal2 !== undefined) {
            (modal2.contentEl as HTMLElement & { empty: () => void }).empty =
                (): void => {
                    throw new Error("Simulated DOM clear error");
                };
        }
        modal2?.close();
        await expect(promise2).resolves.toBe(false);

        // 3. Direct throwing onResolve in settleAndClose() still closes and cleans up modal via finally
        const throwingModal: ResetSyncIndexModal = new ResetSyncIndexModal(
            app,
            (): void => {
                throw new Error("Caller callback failed");
            }
        );
        throwingModal.open();
        const throwingMock: MockModal | undefined =
            MockModal.instances[MockModal.instances.length - 1];
        const closeSpy = vi.spyOn(throwingModal, "close");
        const lastSetting: MockSetting | undefined =
            MockSetting.instances[MockSetting.instances.length - 1];
        expect((): void => {
            lastSetting?.buttons[1]?.buttonEl.click();
        }).toThrow("Caller callback failed");
        expect(closeSpy).toHaveBeenCalledTimes(1);
        expect(throwingMock?.isOpen).toBe(false);
        expect(throwingModal.contentEl.childElementCount).toBe(0);

        // 4. Direct throwing onResolve on abort still closes modal via finally
        const abortCtrl: AbortController = new AbortController();
        const abortThrowingModal: ResetSyncIndexModal = new ResetSyncIndexModal(
            app,
            (): void => {
                throw new Error("Abort callback failed");
            },
            abortCtrl.signal
        );
        abortThrowingModal.open();
        const abortThrowingMock: MockModal | undefined =
            MockModal.instances[MockModal.instances.length - 1];
        expect((): void => {
            abortCtrl.abort();
        }).toThrow("Abort callback failed");
        expect(abortThrowingMock?.isOpen).toBe(false);
        expect(abortThrowingModal.contentEl.childElementCount).toBe(0);
    });

    it("guards openAbortableModal against pre-onOpen aborts, synchronous open() throws, and post-settlement onOpen() calls", async () => {
        const errorSpy = vi
            .spyOn(log, "error")
            .mockImplementation((): void => undefined);
        const app: App = createMockApp();

        // 1. Pre-onOpen abort when open() defers onOpen()
        const deferredCtrl: AbortController = new AbortController();
        const deferredOpenSpy = vi
            .spyOn(MockModal.prototype, "open")
            .mockImplementation(function (this: MockModal): void {
                this.isOpen = true;
            });
        const p1: Promise<boolean> = confirmMassDeletionModal(
            app,
            createSummary(),
            deferredCtrl.signal
        );
        const m1: MockModal | undefined = MockModal.instances[0];
        deferredCtrl.abort();
        await expect(p1).resolves.toBe(false);
        m1?.onOpen();
        expect(m1?.contentEl.childElementCount).toBe(0);
        deferredOpenSpy.mockRestore();

        // 2. Synchronous open() throw logs, detaches listener, and resolves fallback false
        const throwCtrl: AbortController = new AbortController();
        const removeSpy = vi.spyOn(throwCtrl.signal, "removeEventListener");
        const throwOpenSpy = vi
            .spyOn(MockModal.prototype, "open")
            .mockImplementation((): void => {
                throw new Error("open() failed");
            });
        const p2: Promise<boolean> = confirmResetSyncIndexModal(
            app,
            throwCtrl.signal
        );
        await expect(p2).resolves.toBe(false);
        expect(errorSpy).toHaveBeenCalled();
        expect(removeSpy).toHaveBeenCalledTimes(1);
        throwOpenSpy.mockRestore();

        // 3. Post-settlement direct onOpen() never renders a dead modal
        const onResolve = vi.fn();
        const settledModal: ResetSyncIndexModal = new ResetSyncIndexModal(
            app,
            onResolve
        );
        settledModal.open();
        settledModal.close();
        expect(onResolve).toHaveBeenCalledTimes(1);
        settledModal.onOpen();
        expect(settledModal.contentEl.childElementCount).toBe(0);
    });

    it("opens valid http/https URLs safely in openExternalUrl() and rejects unsafe schemes or throwing/missing window.open", async () => {
        const uiUtils = await import("../src/ui/ui_utils");
        expect(typeof uiUtils.openExternalUrl).toBe("function");

        const openSpy = vi
            .spyOn(window, "open")
            .mockImplementation((): Window | null => null);

        expect(uiUtils.openExternalUrl("https://cloud.example.com/apps/files")).toBe(
            true
        );
        expect(openSpy).toHaveBeenCalledWith(
            "https://cloud.example.com/apps/files",
            "_blank",
            "noopener,noreferrer"
        );
        expect(uiUtils.openExternalUrl("http://localhost:8080/dav")).toBe(true);

        openSpy.mockClear();
        for (const badUrl of [
            "",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "data:text/html,<script>alert(1)</script>",
            "//evil.example.com/path",
            "https://cloud.example.com/\nheader",
            "not a url"
        ]) {
            expect(
                uiUtils.openExternalUrl(badUrl),
                `expected openExternalUrl(${JSON.stringify(badUrl)}) to return false`
            ).toBe(false);
        }
        expect(openSpy).not.toHaveBeenCalled();

        openSpy.mockImplementationOnce((): never => {
            throw new Error("Blocked popup");
        });
        expect(uiUtils.openExternalUrl("https://cloud.example.com/ok")).toBe(
            false
        );

        const savedOpen = window.open;
        Object.defineProperty(window, "open", {
            configurable: true,
            value: undefined,
            writable: true
        });
        try {
            expect(uiUtils.openExternalUrl("https://cloud.example.com/ok")).toBe(
                false
            );
        } finally {
            Object.defineProperty(window, "open", {
                configurable: true,
                value: savedOpen,
                writable: true
            });
        }
    });
});
