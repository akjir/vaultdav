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

export interface PagerClassNames {
    readonly buttonCls?: string;
    readonly countCls?: string;
    readonly pagerCls?: string;
}

export interface PagerRefs {
    countEl: HTMLSpanElement;
    moreBtn: HTMLButtonElement;
    pagerEl: HTMLElement;
}

const DEFAULT_PAGER_CLASSES: Readonly<Required<PagerClassNames>> =
    Object.freeze({
        buttonCls: "vaultdav-log-mini-btn",
        countCls: "vaultdav-log-meta",
        pagerCls: "vaultdav-log-pagination"
    });

export function clearElement(el: HTMLElement): void {
    if (typeof el.empty === "function") {
        el.empty();
    } else {
        el.replaceChildren();
    }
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

export function openAbortableModal<T>(
    createModal: (onResolve: (result: T) => void) => AbortableModal<T>,
    fallbackValue: T,
    signal?: AbortSignal,
    rethrowOpenError: boolean = false
): Promise<T> {
    if (signal?.aborted === true) {
        return Promise.resolve(fallbackValue);
    }
    return new Promise<T>(
        (
            resolve: (result: T) => void,
            reject: (reason?: unknown) => void
        ): void => {
            let modal: AbortableModal<T> | null = null;
            try {
                modal = createModal(resolve);
            } catch (err: unknown) {
                if (rethrowOpenError) {
                    reject(
                        err instanceof Error
                            ? err
                            : new Error("Failed to create modal.")
                    );
                    return;
                }
                log.error("Failed to create modal:", err);
                resolve(fallbackValue);
                return;
            }
            AbortableModal.launch(
                modal,
                rethrowOpenError
                    ? (err: unknown): void => {
                        reject(
                            err instanceof Error
                                ? err
                                : new Error("Failed to open modal.")
                        );
                    }
                    : undefined
            );
        }
    );
}

export function openExternalUrl(url: string): boolean {
    if (typeof url !== "string" || url === "" || hasUnsafeUrlChars(url)) {
        return false;
    }
    try {
        const parsed: URL = new URL(url);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
            return false;
        }
        if (
            typeof window !== "undefined" &&
            typeof window.open === "function"
        ) {
            window.open(url, "_blank", "noopener,noreferrer");
            return true;
        }
    } catch {
        return false;
    }
    return false;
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

export function renderPager(
    container: HTMLElement,
    summaryText: string,
    buttonText: string,
    onMore: () => void,
    classes?: PagerClassNames
): PagerRefs {
    const pagerCls: string =
        classes?.pagerCls ?? DEFAULT_PAGER_CLASSES.pagerCls;
    const countCls: string =
        classes?.countCls ?? DEFAULT_PAGER_CLASSES.countCls;
    const buttonCls: string =
        classes?.buttonCls ?? DEFAULT_PAGER_CLASSES.buttonCls;
    const pagerEl: HTMLElement = container.createDiv({ cls: pagerCls });
    const countEl: HTMLSpanElement =
        countCls !== ""
            ? pagerEl.createSpan({ cls: countCls, text: summaryText })
            : pagerEl.createSpan({ text: summaryText });
    const moreBtn: HTMLButtonElement = pagerEl.createEl("button", {
        cls: buttonCls,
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
    if (
        firstNewFocusable === null &&
        !fallbackContainer.hasAttribute("tabindex")
    ) {
        fallbackContainer.setAttribute("tabindex", "-1");
    }
    removePagerPreservingFocus(pager, firstNewFocusable ?? fallbackContainer);
    return null;
}

function configureSearchInput(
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

function hasUnsafeUrlChars(value: string): boolean {
    for (let i: number = 0; i < value.length; i += 1) {
        const code: number = value.charCodeAt(i);
        if (code <= 0x1f || code === 0x7f) {
            return true;
        }
    }
    return false;
}

function removePagerPreservingFocus(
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

export abstract class AbortableModal<T> extends Modal {
    private abortHandler: (() => void) | null = null;
    private cleanedUp: boolean = false;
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

    private attachAbortListener(): void {
        if (this.settled || this.signal === undefined) {
            return;
        }
        if (this.signal.aborted) {
            this.handleAbort();
            return;
        }
        if (this.abortHandler !== null) {
            return;
        }
        const onAbort = (): void => {
            this.handleAbort();
        };
        this.abortHandler = onAbort;
        this.signal.addEventListener("abort", onAbort, { once: true });
    }

    protected abstract cleanupOnClose(): void;

    protected detachAbortListener(): void {
        if (this.signal !== undefined && this.abortHandler !== null) {
            this.signal.removeEventListener("abort", this.abortHandler);
            this.abortHandler = null;
        }
    }

    private handleAbort(): void {
        this.settleAndClose(this.fallbackValue);
    }

    public static launch<T>(
        modal: AbortableModal<T>,
        onOpenError?: (err: unknown) => void
    ): void {
        modal.attachAbortListener();
        if (modal.settled || modal.signal?.aborted === true) {
            return;
        }
        try {
            modal.open();
        } catch (err: unknown) {
            if (onOpenError !== undefined) {
                modal.settled = true;
                modal.detachAbortListener();
                modal.safeClose();
                modal.runCleanup();
                onOpenError(err);
                return;
            }
            log.error("Failed to open modal:", err);
            modal.handleAbort();
        }
    }

    public onClose(): void {
        this.detachAbortListener();
        this.runCleanup();
        this.settle(this.fallbackValue);
    }

    public onOpen(): void {
        if (this.settled || this.signal?.aborted === true) {
            this.handleAbort();
            return;
        }
        this.cleanedUp = false;
        this.attachAbortListener();
        if (this.settled) {
            return;
        }
        try {
            clearElement(this.contentEl);
            this.renderContent();
        } catch (err: unknown) {
            log.error("Failed to render modal:", err);
            this.handleAbort();
        }
    }

    protected abstract renderContent(): void;

    private runCleanup(): void {
        if (this.cleanedUp) {
            return;
        }
        this.cleanedUp = true;
        try {
            this.cleanupOnClose();
        } catch (err: unknown) {
            log.warn("Failed to clean up modal:", err);
        }
        try {
            clearElement(this.contentEl);
        } catch (err: unknown) {
            log.warn("Failed to clear modal content:", err);
        }
    }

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
        try {
            this.settle(result);
        } finally {
            this.safeClose();
            this.runCleanup();
        }
    }
}
