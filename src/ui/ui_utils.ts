import { type App, Modal } from "obsidian";
import { log } from "../log";
import { MAX_SAFE_TIMESTAMP_MS } from "../sync/storage";

export interface ChipButtonEntry<T extends string> {
    btn: HTMLButtonElement;
    id: T;
}

export interface InputSelectionSnapshot {
    selectionEnd: number | null;
    selectionStart: number | null;
}

export interface PagerRefs {
    countEl: HTMLSpanElement;
    moreBtn: HTMLButtonElement;
    pagerEl: HTMLElement;
}

export function clearElement(el: HTMLElement): void {
    if (typeof el.empty === "function") {
        el.empty();
    } else {
        el.replaceChildren();
    }
}

export function configureSearchInput(
    inputEl: HTMLInputElement,
    label: string,
    value: string
): void {
    inputEl.type = "search";
    inputEl.autocapitalize = "none";
    inputEl.setAttribute("autocapitalize", "none");
    inputEl.setAttribute("autocorrect", "off");
    inputEl.autocomplete = "off";
    inputEl.spellcheck = false;
    inputEl.placeholder = label;
    inputEl.setAttribute("aria-label", label);
    inputEl.value = value;
}

export function createSearchInput(
    container: HTMLElement,
    cls: string,
    label: string,
    value: string
): HTMLInputElement {
    const inputEl: HTMLInputElement = container.createEl("input", { cls });
    configureSearchInput(inputEl, label, value);
    return inputEl;
}

export function focusElementIfPossible(el: HTMLElement | null): void {
    if (el !== null && typeof el.focus === "function") {
        el.focus();
    }
}

export function formatTimestamp(timestampMs: number): string {
    const date: Date | null = parseSafeDate(timestampMs);
    if (date === null) {
        return "Unknown time";
    }
    const yyyy: string = String(date.getFullYear()).padStart(4, "0");
    const mm: string = String(date.getMonth() + 1).padStart(2, "0");
    const dd: string = String(date.getDate()).padStart(2, "0");
    const hh: string = String(date.getHours()).padStart(2, "0");
    const min: string = String(date.getMinutes()).padStart(2, "0");
    const ss: string = String(date.getSeconds()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd} ${hh}:${min}:${ss}`;
}

export function parseSafeDate(timestampMs: number): Date | null {
    if (
        !Number.isFinite(timestampMs) ||
        timestampMs <= 0 ||
        timestampMs > MAX_SAFE_TIMESTAMP_MS
    ) {
        return null;
    }
    const date: Date = new Date(Math.floor(timestampMs));
    if (!Number.isFinite(date.getTime())) {
        return null;
    }
    return date;
}

export function removePagerPreservingFocus(
    pager: PagerRefs,
    fallbackTarget: HTMLElement | null
): void {
    if (
        typeof activeDocument !== "undefined" &&
        activeDocument.activeElement === pager.moreBtn
    ) {
        focusElementIfPossible(fallbackTarget);
    }
    pager.pagerEl.remove();
}

export function renderPager(
    container: HTMLElement,
    summaryText: string,
    buttonText: string,
    onMore: () => void
): PagerRefs {
    const pagerEl: HTMLElement = container.createDiv({ cls: "vaultdav-log-pagination" });
    const countEl: HTMLSpanElement = pagerEl.createSpan({
        cls: "vaultdav-log-meta",
        text: summaryText
    });
    const moreBtn: HTMLButtonElement = pagerEl.createEl("button", {
        cls: "vaultdav-log-mini-btn",
        text: buttonText
    });
    moreBtn.type = "button";
    moreBtn.addEventListener("click", onMore);
    return { countEl, moreBtn, pagerEl };
}

export function restoreInputFocusAndSelection(
    inputEl: HTMLInputElement | null,
    snapshot: InputSelectionSnapshot
): void {
    if (inputEl === null) {
        return;
    }
    focusElementIfPossible(inputEl);
    if (
        snapshot.selectionStart === null ||
        snapshot.selectionEnd === null ||
        typeof inputEl.setSelectionRange !== "function"
    ) {
        return;
    }
    const maxLen: number = inputEl.value.length;
    const start: number = Math.max(0, Math.min(maxLen, snapshot.selectionStart));
    const end: number = Math.max(start, Math.min(maxLen, snapshot.selectionEnd));
    try {
        inputEl.setSelectionRange(start, end);
    } catch (err: unknown) {
        log.debug("Could not restore search input selection:", err);
    }
}

export function updateChipButtonStates<T extends string>(
    chipButtons: ReadonlyArray<ChipButtonEntry<T>>,
    activeId: T
): void {
    for (const item of chipButtons) {
        const active: boolean = item.id === activeId;
        item.btn.classList.toggle("is-active", active);
        item.btn.setAttribute("aria-pressed", active ? "true" : "false");
    }
}

export function updateOrExhaustPager(
    pager: PagerRefs,
    renderedCount: number,
    totalCount: number,
    summaryText: string,
    buttonText: string,
    firstNewFocusable: HTMLElement | null,
    fallbackContainer: HTMLElement
): PagerRefs | null {
    if (totalCount > renderedCount) {
        pager.countEl.textContent = summaryText;
        pager.moreBtn.textContent = buttonText;
        return pager;
    }
    if (firstNewFocusable === null) {
        fallbackContainer.setAttribute("tabindex", "-1");
    }
    removePagerPreservingFocus(pager, firstNewFocusable ?? fallbackContainer);
    return null;
}

export abstract class AbortableModal<T> extends Modal {
    private abortHandler: (() => void) | null = null;
    private readonly fallbackValue: T;
    private readonly onResolve: (result: T) => void;
    private settled: boolean = false;
    private readonly signal: AbortSignal | undefined;

    protected constructor(
        app: App,
        fallbackValue: T,
        onResolve: (result: T) => void,
        signal?: AbortSignal
    ) {
        super(app);
        this.fallbackValue = fallbackValue;
        this.onResolve = onResolve;
        this.signal = signal;
    }

    protected abstract cleanupOnClose(): void;

    protected detachAbortListener(): void {
        if (this.signal !== undefined && this.abortHandler !== null) {
            this.signal.removeEventListener("abort", this.abortHandler);
            this.abortHandler = null;
        }
    }

    public onClose(): void {
        this.detachAbortListener();
        this.cleanupOnClose();
        clearElement(this.contentEl);
        this.settle(this.fallbackValue);
    }

    public onOpen(): void {
        this.detachAbortListener();
        if (this.signal?.aborted === true) {
            this.settle(this.fallbackValue);
            this.safeClose();
            return;
        }
        if (this.signal !== undefined) {
            const handleAbort = (): void => {
                this.detachAbortListener();
                this.settle(this.fallbackValue);
                this.safeClose();
            };
            this.abortHandler = handleAbort;
            this.signal.addEventListener("abort", handleAbort, { once: true });
        }
        try {
            clearElement(this.contentEl);
            this.renderContent();
        } catch (err: unknown) {
            log.error("Failed to render modal:", err);
            this.detachAbortListener();
            this.cleanupOnClose();
            clearElement(this.contentEl);
            this.settle(this.fallbackValue);
            this.safeClose();
        }
    }

    protected abstract renderContent(): void;

    private safeClose(): void {
        try {
            this.close();
        } catch (err: unknown) {
            log.warn("Failed to close modal:", err);
        }
    }

    protected settle(result: T): void {
        if (this.settled) {
            return;
        }
        this.settled = true;
        this.onResolve(result);
    }

    protected settleAndClose(result: T): void {
        this.detachAbortListener();
        this.settle(result);
        this.safeClose();
    }
}
