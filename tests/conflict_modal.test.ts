import type { App } from "obsidian";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { log } from "../src/log";
import { MAX_DIFF_LINES, MAX_DIFF_TEXT_BYTES } from "../src/sync/diff";
import type {
    ConflictModalContext,
    ConflictResolutionDecision
} from "../src/types";
import {
    ConflictResolutionModal,
    resolveConflictModal
} from "../src/ui/conflict_modal";
import { Modal as MockModal, Setting as MockSetting } from "./obsidian_mock";

function createMockApp(): App {
    return {} as unknown as App;
}

function decodeUtf8(buffer: ArrayBuffer | undefined): string {
    if (buffer === undefined) {
        return "";
    }
    return new TextDecoder("utf-8").decode(new Uint8Array(buffer));
}

function encodeUtf8(text: string): ArrayBuffer {
    const encoded: Uint8Array = new TextEncoder().encode(text);
    const copy: ArrayBuffer = new ArrayBuffer(encoded.byteLength);
    new Uint8Array(copy).set(encoded);
    return copy;
}

function formatExpectedTimestamp(timestampMs: number): string {
    const date: Date = new Date(Math.floor(timestampMs));
    const yyyy: string = String(date.getFullYear()).padStart(4, "0");
    const mm: string = String(date.getMonth() + 1).padStart(2, "0");
    const dd: string = String(date.getDate()).padStart(2, "0");
    const hh: string = String(date.getHours()).padStart(2, "0");
    const min: string = String(date.getMinutes()).padStart(2, "0");
    const ss: string = String(date.getSeconds()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd} ${hh}:${min}:${ss}`;
}

function createTextContext(
    overrides: Partial<ConflictModalContext> = {}
): ConflictModalContext {
    const localContent: ArrayBuffer = encodeUtf8("shared\nlocal line\nend");
    const remoteContent: ArrayBuffer = encodeUtf8("shared\nremote line\nend");
    return {
        localContent,
        localMtime: 1700000000000,
        localSize: localContent.byteLength,
        path: "Notes/Daily.md",
        remoteContent,
        remoteMtime: 1700000060000,
        remoteSize: remoteContent.byteLength,
        ...overrides
    };
}

describe("ConflictResolutionModal and resolveConflictModal", () => {
    beforeEach(() => {
        MockModal.instances.length = 0;
        MockSetting.instances.length = 0;
        vi.restoreAllMocks();
    });

    it("renders title via setTitle, metadata cards, unified diff rows, accessible merge editor, and action buttons with Keep both focused and Save merged as CTA", () => {
        const app: App = createMockApp();
        const context: ConflictModalContext = createTextContext({
            localContent: encodeUtf8(
                "shared\n<img src=x onerror=alert(1)>\nend"
            ),
            path: "Notes/<script>alert(1)</script>.md",
            remoteContent: encodeUtf8("shared\n<svg onload=alert(1)>\nend")
        });
        context.localSize = context.localContent?.byteLength ?? 0;
        context.remoteSize = context.remoteContent?.byteLength ?? 0;
        const onResolve = vi.fn();
        const modal: ConflictResolutionModal = new ConflictResolutionModal(
            app,
            context,
            onResolve
        );

        const focusSpy = vi.spyOn(HTMLElement.prototype, "focus");
        modal.open();

        const mockModal: MockModal | undefined = MockModal.instances[0];
        expect(mockModal?.isOpen).toBe(true);
        expect(mockModal?.title).toBe("Resolve conflict");
        expect(modal.titleEl.textContent).toBe("Resolve conflict");
        expect(
            modal.modalEl.classList.contains("vaultdav-conflict-modal-shell")
        ).toBe(true);
        expect(
            modal.contentEl.classList.contains("vaultdav-conflict-modal")
        ).toBe(true);
        expect(
            modal.contentEl.querySelectorAll("h1, h2, h3, h4, h5, h6").length
        ).toBe(0);
        expect(modal.contentEl.querySelector("script")).toBeNull();
        expect(modal.contentEl.querySelector("img")).toBeNull();
        expect(modal.contentEl.querySelector("svg")).toBeNull();
        expect(modal.contentEl.querySelector("pre")).toBeNull();

        const pathEl: Element | null = modal.contentEl.querySelector(
            ".vaultdav-conflict-path"
        );
        expect(pathEl?.textContent).toBe("Notes/<script>alert(1)</script>.md");

        const cards: NodeListOf<Element> = modal.contentEl.querySelectorAll(
            ".vaultdav-conflict-meta-card"
        );
        expect(cards.length).toBe(2);
        expect(
            cards[0]?.querySelector(".vaultdav-conflict-meta-label")?.textContent
        ).toBe("Local version");
        expect(
            cards[0]?.querySelector(".vaultdav-conflict-meta-detail")?.textContent
        ).toBe(
            `${formatExpectedTimestamp(context.localMtime)} · ${context.localSize} B`
        );
        expect(
            cards[1]?.querySelector(".vaultdav-conflict-meta-label")?.textContent
        ).toBe("Remote version");
        expect(
            cards[1]?.querySelector(".vaultdav-conflict-meta-detail")?.textContent
        ).toBe(
            `${formatExpectedTimestamp(context.remoteMtime)} · ${context.remoteSize} B`
        );

        const sectionLabels: string[] = Array.from(
            modal.contentEl.querySelectorAll(".vaultdav-conflict-section-label")
        ).map((el: Element): string => el.textContent ?? "");
        expect(sectionLabels).toEqual(["Visual diff", "Merged result"]);

        const diffRows: NodeListOf<Element> = modal.contentEl.querySelectorAll(
            ".vaultdav-conflict-diff .vaultdav-conflict-diff-line"
        );
        expect(diffRows.length).toBe(4);
        expect(diffRows[0]?.classList.contains("is-context")).toBe(true);
        expect(
            diffRows[0]?.querySelector(".vaultdav-conflict-line-marker")
                ?.textContent
        ).toBe(" ");
        expect(
            diffRows[0]?.querySelector(".vaultdav-conflict-line-text")?.textContent
        ).toBe("shared");
        const row0NumEls: Element[] = Array.from(
            diffRows[0]?.querySelectorAll(".vaultdav-conflict-line-num") ?? []
        );
        const row0Nums: string[] = row0NumEls.map(
            (el: Element): string => el.textContent ?? ""
        );
        expect(row0Nums).toEqual(["1", "1"]);
        expect(
            row0NumEls.every(
                (el: Element): boolean => el.getAttribute("aria-hidden") === "true"
            )
        ).toBe(true);

        expect(diffRows[1]?.classList.contains("is-remove")).toBe(true);
        expect(
            diffRows[1]?.querySelector(".vaultdav-conflict-line-marker")
                ?.textContent
        ).toBe("-");
        expect(
            diffRows[1]?.querySelector(".vaultdav-conflict-line-text")?.textContent
        ).toBe("<img src=x onerror=alert(1)>");
        const row1Nums: string[] = Array.from(
            diffRows[1]?.querySelectorAll(".vaultdav-conflict-line-num") ?? []
        ).map((el: Element): string => el.textContent ?? "");
        expect(row1Nums).toEqual(["2", ""]);

        expect(diffRows[2]?.classList.contains("is-add")).toBe(true);
        expect(
            diffRows[2]?.querySelector(".vaultdav-conflict-line-marker")
                ?.textContent
        ).toBe("+");
        expect(
            diffRows[2]?.querySelector(".vaultdav-conflict-line-text")?.textContent
        ).toBe("<svg onload=alert(1)>");
        const row2Nums: string[] = Array.from(
            diffRows[2]?.querySelectorAll(".vaultdav-conflict-line-num") ?? []
        ).map((el: Element): string => el.textContent ?? "");
        expect(row2Nums).toEqual(["", "2"]);

        const editorEl: HTMLTextAreaElement | null =
            modal.contentEl.querySelector("textarea.vaultdav-conflict-editor");
        expect(editorEl).not.toBeNull();
        expect(editorEl?.getAttribute("aria-label")).toBe("Merged result");
        expect(editorEl?.spellcheck).toBe(false);
        expect(editorEl?.value).toBe(
            [
                "shared",
                "<<<<<<< Local",
                "<img src=x onerror=alert(1)>",
                "=======",
                "<svg onload=alert(1)>",
                ">>>>>>> Remote",
                "end"
            ].join("\n")
        );

        const actionsSetting: MockSetting | undefined = MockSetting.instances[0];
        expect(
            actionsSetting?.settingEl.classList.contains(
                "vaultdav-conflict-actions"
            )
        ).toBe(true);
        const buttonTexts: string[] = (actionsSetting?.buttons ?? []).map(
            (btn): string => btn.buttonEl.textContent ?? ""
        );
        expect(buttonTexts).toEqual([
            "Keep local",
            "Keep remote",
            "Keep both",
            "Save merged"
        ]);
        expect(actionsSetting?.buttons[3]?.cta).toBe(true);
        expect(
            actionsSetting?.buttons[3]?.buttonEl.classList.contains("mod-cta")
        ).toBe(true);
        expect(focusSpy).toHaveBeenCalledTimes(1);
        expect(focusSpy.mock.instances[0]).toBe(
            actionsSetting?.buttons[2]?.buttonEl
        );

        const allElements: NodeListOf<Element> =
            modal.contentEl.querySelectorAll("*");
        for (const el of Array.from(allElements)) {
            expect(el.getAttribute("style")).toBeNull();
        }
    });

    it("formats invalid, zero, negative, and out-of-range timestamps as Unknown time and sanitizes negative sizes", () => {
        const app: App = createMockApp();
        const modal: ConflictResolutionModal = new ConflictResolutionModal(
            app,
            createTextContext({
                localMtime: Number.NaN,
                localSize: -5,
                remoteMtime: 0,
                remoteSize: Number.POSITIVE_INFINITY
            }),
            vi.fn()
        );
        modal.open();

        const details: string[] = Array.from(
            modal.contentEl.querySelectorAll(".vaultdav-conflict-meta-detail")
        ).map((el: Element): string => el.textContent ?? "");
        expect(details).toEqual(["Unknown time · 0 B", "Unknown time · 0 B"]);

        const outOfRangeModal: ConflictResolutionModal =
            new ConflictResolutionModal(
                app,
                createTextContext({
                    localMtime: 9_000_000_000_000_000,
                    remoteMtime: -1000
                }),
                vi.fn()
            );
        outOfRangeModal.open();
        const outOfRangeDetails: string[] = Array.from(
            outOfRangeModal.contentEl.querySelectorAll(
                ".vaultdav-conflict-meta-detail"
            )
        ).map((el: Element): string => el.textContent ?? "");
        expect(outOfRangeDetails[0]).toMatch(/^Unknown time · /);
        expect(outOfRangeDetails[1]).toMatch(/^Unknown time · /);
    });

    it("omits diff, editor, and Save merged button with exact Sentence case notices for binary, >1 MB, and >5000-line files", () => {
        const app: App = createMockApp();

        // 1. Binary file
        const binaryContent: ArrayBuffer = new Uint8Array([0x89, 0x50, 0x00, 0x47])
            .buffer;
        const binaryModal: ConflictResolutionModal = new ConflictResolutionModal(
            app,
            createTextContext({
                localContent: binaryContent,
                localSize: binaryContent.byteLength
            }),
            vi.fn()
        );
        binaryModal.open();
        expect(
            binaryModal.contentEl.querySelector("p.vaultdav-conflict-notice")
                ?.textContent
        ).toBe("Binary file detected; visual diff is unavailable.");
        expect(
            binaryModal.contentEl.querySelector(".vaultdav-conflict-diff")
        ).toBeNull();
        expect(
            binaryModal.contentEl.querySelector(".vaultdav-conflict-editor")
        ).toBeNull();
        expect(
            MockSetting.instances[0]?.buttons.map((b) => b.buttonEl.textContent)
        ).toEqual(["Keep local", "Keep remote", "Keep both"]);

        // 2. Oversized (> 1 MB)
        const largeBuffer: ArrayBuffer = new ArrayBuffer(
            MAX_DIFF_TEXT_BYTES + 1
        );
        new Uint8Array(largeBuffer).fill(0x61);
        const largeModal: ConflictResolutionModal = new ConflictResolutionModal(
            app,
            createTextContext({
                remoteContent: largeBuffer,
                remoteSize: largeBuffer.byteLength
            }),
            vi.fn()
        );
        largeModal.open();
        expect(
            largeModal.contentEl.querySelector("p.vaultdav-conflict-notice")
                ?.textContent
        ).toBe(
            "File exceeds the 1 MB visual diff limit; compare file metadata to choose a version."
        );
        expect(
            MockSetting.instances[1]?.buttons.map((b) => b.buttonEl.textContent)
        ).toEqual(["Keep local", "Keep remote", "Keep both"]);

        // 3. Too many lines (> 5000 lines)
        const manyLinesBuf: ArrayBuffer = encodeUtf8(
            Array.from(
                { length: MAX_DIFF_LINES + 1 },
                (_unused: unknown, i: number): string => `line-${i}`
            ).join("\n")
        );
        const manyLinesModal: ConflictResolutionModal =
            new ConflictResolutionModal(
                app,
                createTextContext({
                    localContent: manyLinesBuf,
                    localSize: manyLinesBuf.byteLength
                }),
                vi.fn()
            );
        manyLinesModal.open();
        expect(
            manyLinesModal.contentEl.querySelector("p.vaultdav-conflict-notice")
                ?.textContent
        ).toBe(
            "File exceeds the 5000-line visual diff limit; compare file metadata to choose a version."
        );
        expect(
            MockSetting.instances[2]?.buttons.map((b) => b.buttonEl.textContent)
        ).toEqual(["Keep local", "Keep remote", "Keep both"]);
    });

    it("resolves keep_local, keep_remote, keep_both, and merge (with UTF-8 ArrayBuffer payload) and cleans up classes and DOM", async () => {
        const app: App = createMockApp();

        // Keep local
        const localPromise: Promise<ConflictResolutionDecision> =
            resolveConflictModal(app, createTextContext());
        MockSetting.instances[0]?.buttons[0]?.buttonEl.click();
        await expect(localPromise).resolves.toEqual({ choice: "keep_local" });
        expect(
            MockModal.instances[0]?.modalEl.classList.contains(
                "vaultdav-conflict-modal-shell"
            )
        ).toBe(false);
        expect(
            MockModal.instances[0]?.contentEl.classList.contains(
                "vaultdav-conflict-modal"
            )
        ).toBe(false);
        expect(MockModal.instances[0]?.contentEl.childElementCount).toBe(0);

        // Keep remote
        const remotePromise: Promise<ConflictResolutionDecision> =
            resolveConflictModal(app, createTextContext());
        MockSetting.instances[1]?.buttons[1]?.buttonEl.click();
        await expect(remotePromise).resolves.toEqual({ choice: "keep_remote" });

        // Keep both
        const bothPromise: Promise<ConflictResolutionDecision> =
            resolveConflictModal(app, createTextContext());
        MockSetting.instances[2]?.buttons[2]?.buttonEl.click();
        await expect(bothPromise).resolves.toEqual({ choice: "keep_both" });

        // Save merged with custom UTF-8 edit
        const mergePromise: Promise<ConflictResolutionDecision> =
            resolveConflictModal(app, createTextContext());
        const mergeModal: MockModal | undefined = MockModal.instances[3];
        const editorEl: HTMLTextAreaElement | null =
            mergeModal?.contentEl.querySelector("textarea.vaultdav-conflict-editor") ??
            null;
        expect(editorEl).not.toBeNull();
        if (editorEl !== null) {
            editorEl.value = "shared\nmerged café 日本語\nend";
        }
        MockSetting.instances[3]?.buttons[3]?.buttonEl.click();
        const mergeDecision: ConflictResolutionDecision = await mergePromise;
        expect(mergeDecision.choice).toBe("merge");
        expect(mergeDecision.mergedContent).toBeInstanceOf(ArrayBuffer);
        expect(decodeUtf8(mergeDecision.mergedContent)).toBe(
            "shared\nmerged café 日本語\nend"
        );

        // Save merged with empty text produces valid 0-byte ArrayBuffer
        const emptyMergePromise: Promise<ConflictResolutionDecision> =
            resolveConflictModal(app, createTextContext());
        const emptyMergeModal: MockModal | undefined = MockModal.instances[4];
        const emptyEditorEl: HTMLTextAreaElement | null =
            emptyMergeModal?.contentEl.querySelector(
                "textarea.vaultdav-conflict-editor"
            ) ?? null;
        expect(emptyEditorEl).not.toBeNull();
        if (emptyEditorEl !== null) {
            emptyEditorEl.value = "";
        }
        MockSetting.instances[4]?.buttons[3]?.buttonEl.click();
        const emptyMergeDecision: ConflictResolutionDecision =
            await emptyMergePromise;
        expect(emptyMergeDecision.choice).toBe("merge");
        expect(emptyMergeDecision.mergedContent).toBeInstanceOf(ArrayBuffer);
        expect(emptyMergeDecision.mergedContent?.byteLength).toBe(0);
    });

    it("defaults to keep_both on external close and enforces single-settlement", async () => {
        const app: App = createMockApp();
        const closePromise: Promise<ConflictResolutionDecision> =
            resolveConflictModal(app, createTextContext());
        const modal: MockModal | undefined = MockModal.instances[0];
        expect(modal?.isOpen).toBe(true);
        modal?.close();
        await expect(closePromise).resolves.toEqual({ choice: "keep_both" });

        // Direct instance single-settlement check
        const onResolve = vi.fn();
        const directModal: ConflictResolutionModal =
            new ConflictResolutionModal(app, createTextContext(), onResolve);
        directModal.open();
        MockSetting.instances[1]?.buttons[0]?.buttonEl.click();
        directModal.onClose();
        directModal.close();
        expect(onResolve).toHaveBeenCalledTimes(1);
        expect(onResolve).toHaveBeenCalledWith({ choice: "keep_local" });
    });

    it("handles pre-aborted AbortSignal without opening, guards direct onOpen(), and closes cleanly on mid-open abort", async () => {
        const app: App = createMockApp();

        // 1. Pre-aborted signal via resolveConflictModal
        const preAborted: AbortController = new AbortController();
        preAborted.abort();
        const immediate: ConflictResolutionDecision = await resolveConflictModal(
            app,
            createTextContext(),
            preAborted.signal
        );
        expect(immediate).toEqual({ choice: "keep_both" });
        expect(MockModal.instances.length).toBe(0);

        // 2. Direct onOpen() with pre-aborted signal and stale DOM check
        const addListenerSpy = vi.spyOn(preAborted.signal, "addEventListener");
        const directResolve = vi.fn();
        const directAbortedModal: ConflictResolutionModal =
            new ConflictResolutionModal(
                app,
                createTextContext(),
                directResolve,
                preAborted.signal
            );
        const closeSpy = vi.spyOn(directAbortedModal, "close");
        directAbortedModal.onOpen();
        expect(closeSpy).toHaveBeenCalledTimes(1);
        expect(addListenerSpy).not.toHaveBeenCalled();
        expect(directAbortedModal.contentEl.childElementCount).toBe(0);
        expect(directResolve).toHaveBeenCalledTimes(1);
        expect(directResolve).toHaveBeenCalledWith({ choice: "keep_both" });

        const staleModal: ConflictResolutionModal = new ConflictResolutionModal(
            app,
            createTextContext(),
            vi.fn()
        );
        staleModal.contentEl.createDiv({ cls: "stale-marker", text: "stale" });
        staleModal.onOpen();
        expect(staleModal.contentEl.querySelector(".stale-marker")).toBeNull();
        expect(
            staleModal.contentEl.querySelector(".vaultdav-conflict-meta")
        ).not.toBeNull();

        // 3. Abort while open
        const liveController: AbortController = new AbortController();
        const removeSpy = vi.spyOn(
            liveController.signal,
            "removeEventListener"
        );
        const openPromise: Promise<ConflictResolutionDecision> =
            resolveConflictModal(app, createTextContext(), liveController.signal);
        const liveModal: MockModal | undefined =
            MockModal.instances[MockModal.instances.length - 1];
        expect(liveModal?.isOpen).toBe(true);

        liveController.abort();
        await expect(openPromise).resolves.toEqual({ choice: "keep_both" });
        expect(liveModal?.isOpen).toBe(false);
        expect(
            liveModal?.modalEl.classList.contains(
                "vaultdav-conflict-modal-shell"
            )
        ).toBe(false);
        expect(
            liveModal?.contentEl.classList.contains("vaultdav-conflict-modal")
        ).toBe(false);
        expect(liveModal?.contentEl.childElementCount).toBe(0);
        expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));

        // 4. Normal close detaches abort listener so later aborts do not re-close
        const normalController: AbortController = new AbortController();
        const normalRemoveSpy = vi.spyOn(
            normalController.signal,
            "removeEventListener"
        );
        const normalPromise: Promise<ConflictResolutionDecision> =
            resolveConflictModal(
                app,
                createTextContext(),
                normalController.signal
            );
        const normalModal: MockModal | undefined =
            MockModal.instances[MockModal.instances.length - 1];
        const normalCloseSpy = vi.spyOn(normalModal as MockModal, "close");
        const lastSetting: MockSetting | undefined =
            MockSetting.instances[MockSetting.instances.length - 1];
        lastSetting?.buttons[2]?.buttonEl.click();
        await expect(normalPromise).resolves.toEqual({ choice: "keep_both" });
        expect(normalRemoveSpy).toHaveBeenCalledTimes(1);
        expect(normalCloseSpy).toHaveBeenCalledTimes(1);
        normalController.abort();
        expect(normalCloseSpy).toHaveBeenCalledTimes(1);
    });

    it("renders custom title, metadata labels, and action labels when provided and focuses the third button", () => {
        const app: App = createMockApp();
        const focusSpy = vi.spyOn(HTMLElement.prototype, "focus");
        const modal: ConflictResolutionModal = new ConflictResolutionModal(
            app,
            createTextContext({
                keepBothLabel: "  Cancel  ",
                keepLocalLabel: "Keep original",
                keepRemoteLabel: "Keep conflict copy",
                localLabel: "Original file",
                remoteLabel: "Conflict copy",
                title: "  Compare conflict copy  "
            }),
            vi.fn()
        );
        modal.open();

        expect(MockModal.instances[0]?.title).toBe("Compare conflict copy");
        expect(modal.titleEl.textContent).toBe("Compare conflict copy");
        const cardLabels: string[] = Array.from(
            modal.contentEl.querySelectorAll(".vaultdav-conflict-meta-label")
        ).map((el: Element): string => el.textContent ?? "");
        expect(cardLabels).toEqual(["Original file", "Conflict copy"]);

        const actionsSetting: MockSetting | undefined = MockSetting.instances[0];
        const buttonTexts: string[] = (actionsSetting?.buttons ?? []).map(
            (btn): string => btn.buttonEl.textContent ?? ""
        );
        expect(buttonTexts).toEqual([
            "Keep original",
            "Keep conflict copy",
            "Cancel",
            "Save merged"
        ]);
        expect(focusSpy).toHaveBeenCalledTimes(1);
        expect(focusSpy.mock.instances[0]).toBe(
            actionsSetting?.buttons[2]?.buttonEl
        );

        const missingOriginalModal: ConflictResolutionModal =
            new ConflictResolutionModal(
                app,
                createTextContext({
                    keepBothLabel: "Cancel",
                    keepLocalLabel: "Delete conflict copy",
                    keepRemoteLabel: "Keep conflict copy",
                    localLabel: "Original file (missing)",
                    remoteLabel: "Conflict copy",
                    title: "Resolve conflict"
                }),
                vi.fn()
            );
        missingOriginalModal.open();
        const missingLabels: string[] = Array.from(
            missingOriginalModal.contentEl.querySelectorAll(
                ".vaultdav-conflict-meta-label"
            )
        ).map((el: Element): string => el.textContent ?? "");
        expect(missingLabels).toEqual([
            "Original file (missing)",
            "Conflict copy"
        ]);
        expect(
            MockSetting.instances[1]?.buttons.map((b) => b.buttonEl.textContent)
        ).toEqual([
            "Delete conflict copy",
            "Keep conflict copy",
            "Cancel",
            "Save merged"
        ]);
    });

    it("falls back cleanly to default labels when optional overrides are omitted, empty, or whitespace-only", () => {
        const app: App = createMockApp();
        const modal: ConflictResolutionModal = new ConflictResolutionModal(
            app,
            createTextContext({
                keepBothLabel: "   ",
                keepLocalLabel: "",
                keepRemoteLabel: "\t\n ",
                localLabel: "",
                remoteLabel: "   ",
                title: "   "
            }),
            vi.fn()
        );
        modal.open();

        expect(MockModal.instances[0]?.title).toBe("Resolve conflict");
        expect(modal.titleEl.textContent).toBe("Resolve conflict");
        const cardLabels: string[] = Array.from(
            modal.contentEl.querySelectorAll(".vaultdav-conflict-meta-label")
        ).map((el: Element): string => el.textContent ?? "");
        expect(cardLabels).toEqual(["Local version", "Remote version"]);

        const buttonTexts: string[] = (MockSetting.instances[0]?.buttons ?? []).map(
            (btn): string => btn.buttonEl.textContent ?? ""
        );
        expect(buttonTexts).toEqual([
            "Keep local",
            "Keep remote",
            "Keep both",
            "Save merged"
        ]);
    });

    it("supports metadata-only omitted buffers, paginates large diffs via DocumentFragment, redacts unsafe fallback paths, adds diff ARIA attributes, and settles before close on abort", async () => {
        const app: App = createMockApp();

        // 1. Omitted buffers (lazy >1 MB conflict path) render metadata-only notice without throwing
        const lazyModal: ConflictResolutionModal = new ConflictResolutionModal(
            app,
            {
                localMtime: 1700000000000,
                localSize: 2 * 1024 * 1024,
                path: "https://alice:secret@cloud.example.com/file.bin",
                remoteMtime: 1700000060000,
                remoteSize: 2 * 1024 * 1024
            },
            vi.fn()
        );
        lazyModal.open();
        const pathEl: HTMLElement | null = lazyModal.contentEl.querySelector(
            ".vaultdav-conflict-path"
        );
        expect(pathEl?.textContent).not.toContain("secret");
        expect(
            lazyModal.contentEl.querySelector(".vaultdav-conflict-notice")
                ?.textContent
        ).toContain("1 MB visual diff limit");
        expect(
            lazyModal.contentEl.querySelector(".vaultdav-conflict-editor")
        ).toBeNull();

        // 2. Paginated diff renders initial window and appends more lines on click
        const manyLinesLocal: string = Array.from(
            { length: 400 },
            (_u: unknown, i: number): string => `line-${i}`
        ).join("\n");
        const manyLinesRemote: string = Array.from(
            { length: 400 },
            (_u: unknown, i: number): string =>
                i === 0 ? "changed-0" : `line-${i}`
        ).join("\n");
        const bigModal: ConflictResolutionModal = new ConflictResolutionModal(
            app,
            createTextContext({
                localContent: encodeUtf8(manyLinesLocal),
                remoteContent: encodeUtf8(manyLinesRemote)
            }),
            vi.fn()
        );
        bigModal.open();
        const diffEl: HTMLElement | null = bigModal.contentEl.querySelector(
            ".vaultdav-conflict-diff"
        );
        expect(diffEl?.getAttribute("tabindex")).toBe("0");
        expect(diffEl?.getAttribute("role")).toBe("region");
        expect(diffEl?.getAttribute("aria-label")).toBe("Visual diff");
        expect(
            bigModal.contentEl.querySelectorAll(".vaultdav-conflict-diff-line")
                .length
        ).toBe(300);
        const moreBtn: HTMLButtonElement | null =
            bigModal.contentEl.querySelector(
                ".vaultdav-conflict-diff-pager button"
            );
        expect(moreBtn).not.toBeNull();
        moreBtn?.click();
        expect(
            bigModal.contentEl.querySelectorAll(".vaultdav-conflict-diff-line")
                .length
        ).toBe(401);
        expect(
            bigModal.contentEl.querySelector(".vaultdav-conflict-diff-pager")
        ).toBeNull();

        // 3. Abort settles promise even if modal.close() is a no-op
        const controller: AbortController = new AbortController();
        const promise: Promise<ConflictResolutionDecision> =
            resolveConflictModal(app, createTextContext(), controller.signal);
        const modalInstance: MockModal | undefined =
            MockModal.instances[MockModal.instances.length - 1];
        expect(modalInstance).toBeDefined();
        vi.spyOn(modalInstance as MockModal, "close").mockImplementation(
            (): void => undefined
        );
        controller.abort();
        await expect(promise).resolves.toEqual({ choice: "keep_both" });
    });

    it("preserves keyboard focus across intermediate diff pagination and moves focus to diff region on final page exhaustion", () => {
        const app: App = createMockApp();
        const localLines: string = Array.from(
            { length: 700 },
            (_u: unknown, i: number): string => `line-${i}`
        ).join("\n");
        const remoteLines: string = Array.from(
            { length: 700 },
            (_u: unknown, i: number): string =>
                i === 0 ? "changed-0" : `line-${i}`
        ).join("\n");
        const modal: ConflictResolutionModal = new ConflictResolutionModal(
            app,
            createTextContext({
                localContent: encodeUtf8(localLines),
                remoteContent: encodeUtf8(remoteLines)
            }),
            vi.fn()
        );
        document.body.appendChild(modal.contentEl);
        try {
            modal.open();
            const diffEl: HTMLElement | null = modal.contentEl.querySelector(
                ".vaultdav-conflict-diff"
            );
            const moreBtn: HTMLButtonElement | null =
                modal.contentEl.querySelector(
                    ".vaultdav-conflict-diff-pager button"
                );
            expect(diffEl).not.toBeNull();
            expect(moreBtn).not.toBeNull();

            moreBtn?.focus();
            expect(activeDocument.activeElement).toBe(moreBtn);

            // Intermediate page (300 -> 600): button stays mounted and keeps focus
            moreBtn?.click();
            expect(
                modal.contentEl.querySelectorAll(".vaultdav-conflict-diff-line")
                    .length
            ).toBe(600);
            expect(
                modal.contentEl.querySelector(
                    ".vaultdav-conflict-diff-pager button"
                )
            ).toBe(moreBtn);
            expect(activeDocument.activeElement).toBe(moreBtn);

            // Final page exhaustion (600 -> 701): focus moves to diffEl before pager removal
            moreBtn?.click();
            expect(
                modal.contentEl.querySelectorAll(".vaultdav-conflict-diff-line")
                    .length
            ).toBe(701);
            expect(
                modal.contentEl.querySelector(".vaultdav-conflict-diff-pager")
            ).toBeNull();
            expect(activeDocument.activeElement).toBe(diffEl);
        } finally {
            modal.close();
            modal.contentEl.remove();
        }
    });

    it("detaches AbortSignal listener immediately in settleAndClose even when modal.close() skips onClose()", async () => {
        const app: App = createMockApp();
        const controller: AbortController = new AbortController();
        const removeListenerSpy = vi.spyOn(
            controller.signal,
            "removeEventListener"
        );
        const promise: Promise<ConflictResolutionDecision> =
            resolveConflictModal(app, createTextContext(), controller.signal);
        const modalInstance: MockModal | undefined =
            MockModal.instances[MockModal.instances.length - 1];
        expect(modalInstance).toBeDefined();
        const closeSpy = vi
            .spyOn(modalInstance as MockModal, "close")
            .mockImplementation((): void => undefined);

        MockSetting.instances[0]?.buttons[0]?.buttonEl.click();
        await expect(promise).resolves.toEqual({ choice: "keep_local" });
        expect(removeListenerSpy).toHaveBeenCalledTimes(1);
        expect(closeSpy).toHaveBeenCalledTimes(1);

        controller.abort();
        expect(closeSpy).toHaveBeenCalledTimes(1);
    });

    it("returns encoded ArrayBuffer directly without extra copy when tightly sized, falls back cleanly on subarray views, preserves diffEl tabindex=0 on pager exhaustion, and guards open() failure", async () => {
        const errorSpy = vi
            .spyOn(log, "error")
            .mockImplementation((): void => undefined);
        const app: App = createMockApp();

        // 1. Tightly-sized Uint8Array from TextEncoder is returned zero-copy
        const backing: Uint8Array<ArrayBuffer> = new Uint8Array([0x6f, 0x6b]);
        const fastPromise: Promise<ConflictResolutionDecision> =
            resolveConflictModal(app, createTextContext());
        const encodeSpy = vi
            .spyOn(TextEncoder.prototype, "encode")
            .mockReturnValueOnce(backing);
        MockSetting.instances[0]?.buttons[3]?.buttonEl.click();
        const fastDecision: ConflictResolutionDecision = await fastPromise;
        expect(fastDecision.choice).toBe("merge");
        expect(fastDecision.mergedContent).toBe(backing.buffer);

        // 2. Subarray view falls back to a tightly-sized ArrayBuffer copy
        const full: Uint8Array<ArrayBuffer> = new Uint8Array([
            0x00, 0x00, 0x61, 0x62, 0x63, 0x00
        ]);
        const sliceView: Uint8Array<ArrayBuffer> = full.subarray(2, 5);
        const slicePromise: Promise<ConflictResolutionDecision> =
            resolveConflictModal(app, createTextContext());
        encodeSpy.mockReturnValueOnce(sliceView);
        MockSetting.instances[1]?.buttons[3]?.buttonEl.click();
        const sliceDecision: ConflictResolutionDecision = await slicePromise;
        expect(sliceDecision.choice).toBe("merge");
        expect(sliceDecision.mergedContent).toBeInstanceOf(ArrayBuffer);
        expect(sliceDecision.mergedContent).not.toBe(full.buffer);
        expect(sliceDecision.mergedContent?.byteLength).toBe(3);
        expect(decodeUtf8(sliceDecision.mergedContent)).toBe("abc");
        encodeSpy.mockRestore();

        // 3. Exhausting diff pager preserves diffEl tabindex="0"
        const linesLocal: string = Array.from(
            { length: 350 },
            (_u: unknown, i: number): string => `line-${i}`
        ).join("\n");
        const linesRemote: string = Array.from(
            { length: 350 },
            (_u: unknown, i: number): string =>
                i === 0 ? "changed-0" : `line-${i}`
        ).join("\n");
        const pagedModal: ConflictResolutionModal = new ConflictResolutionModal(
            app,
            createTextContext({
                localContent: encodeUtf8(linesLocal),
                remoteContent: encodeUtf8(linesRemote)
            }),
            vi.fn()
        );
        document.body.appendChild(pagedModal.contentEl);
        try {
            pagedModal.open();
            const diffEl: HTMLElement | null =
                pagedModal.contentEl.querySelector(".vaultdav-conflict-diff");
            const moreBtn: HTMLButtonElement | null =
                pagedModal.contentEl.querySelector(
                    ".vaultdav-conflict-diff-pager button"
                );
            moreBtn?.focus();
            moreBtn?.click();
            expect(diffEl?.getAttribute("tabindex")).toBe("0");
            expect(activeDocument.activeElement).toBe(diffEl);
        } finally {
            pagedModal.close();
            pagedModal.contentEl.remove();
        }

        // 4. Synchronous open() failure resolves fallback keep_both and detaches abort listener
        const failCtrl: AbortController = new AbortController();
        const removeSpy = vi.spyOn(failCtrl.signal, "removeEventListener");
        const throwOpenSpy = vi
            .spyOn(MockModal.prototype, "open")
            .mockImplementation((): void => {
                throw new Error("conflict open failed");
            });
        await expect(
            resolveConflictModal(app, createTextContext(), failCtrl.signal)
        ).resolves.toEqual({ choice: "keep_both" });
        expect(errorSpy).toHaveBeenCalled();
        expect(removeSpy).toHaveBeenCalledTimes(1);
        throwOpenSpy.mockRestore();
    });
});
