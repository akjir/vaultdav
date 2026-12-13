import { type App, Modal } from "obsidian";
import { log } from "../log";
import { MAX_SAFE_TIMESTAMP_MS } from "../sync/storage";

export function clearElement(el: HTMLElement): void {
    if (typeof el.empty === "function") {
        el.empty();
    } else {
        el.replaceChildren();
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
        this.settle(result);
        this.safeClose();
    }
}
