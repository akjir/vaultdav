import { type App, Modal, Setting } from "obsidian";
import type { MassDeletionSummary } from "../types";

export const MAX_PREVIEW_PATHS: number = 20;

function buildSummaryText(summary: MassDeletionSummary): string {
    const safeTotal: number = sanitizeNonNegativeInt(summary.totalDeletions);
    const safeLocal: number = sanitizeNonNegativeInt(summary.deleteLocalCount);
    const safeRemote: number = sanitizeNonNegativeInt(summary.deleteRemoteCount);
    const safeTracked: number = sanitizeNonNegativeInt(summary.totalTrackedFiles);
    const fileLabel: string =
        safeTotal === 1 ? "1 file" : `${safeTotal} files`;
    if (safeTracked > 0) {
        const formattedPct: string = formatDeletionPercentage(
            summary.deletionPercentage
        );
        return `Synchronization plans to delete ${fileLabel} (${safeLocal} local, ${safeRemote} on Nextcloud, ${formattedPct}% of tracked files). Do you want to proceed?`;
    }
    return `Synchronization plans to delete ${fileLabel} (${safeLocal} local, ${safeRemote} on Nextcloud). Do you want to proceed?`;
}

export function confirmMassDeletionModal(
    app: App,
    summary: MassDeletionSummary,
    signal?: AbortSignal
): Promise<boolean> {
    if (signal?.aborted === true) {
        return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve: (confirmed: boolean) => void): void => {
        const modal: MassDeletionModal = new MassDeletionModal(
            app,
            summary,
            resolve,
            signal
        );
        modal.open();
    });
}

function formatDeletionPercentage(percentage: number): string {
    if (!Number.isFinite(percentage) || percentage <= 0) {
        return "0";
    }
    const rounded: number = Math.round(percentage * 10) / 10;
    return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function sanitizeNonNegativeInt(value: number): number {
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export class MassDeletionModal extends Modal {
    private abortHandler: (() => void) | null = null;
    private readonly onResolve: (confirmed: boolean) => void;
    private settled: boolean = false;
    private readonly signal: AbortSignal | undefined;
    private readonly summary: MassDeletionSummary;

    public constructor(
        app: App,
        summary: MassDeletionSummary,
        onResolve: (confirmed: boolean) => void,
        signal?: AbortSignal
    ) {
        super(app);
        this.summary = summary;
        this.onResolve = onResolve;
        this.signal = signal;
    }

    private detachAbortListener(): void {
        if (this.signal !== undefined && this.abortHandler !== null) {
            this.signal.removeEventListener("abort", this.abortHandler);
            this.abortHandler = null;
        }
    }

    public onClose(): void {
        this.detachAbortListener();
        this.contentEl.removeClass("vaultdav-safety-modal");
        this.contentEl.empty();
        this.settle(false);
    }

    public onOpen(): void {
        this.detachAbortListener();
        if (this.signal?.aborted === true) {
            this.settle(false);
            this.close();
            return;
        }
        if (this.signal !== undefined) {
            const handleAbort = (): void => {
                this.close();
            };
            this.abortHandler = handleAbort;
            this.signal.addEventListener("abort", handleAbort, { once: true });
        }

        this.setTitle("Confirm mass deletion");
        this.contentEl.empty();
        this.contentEl.addClass("vaultdav-safety-modal");

        this.contentEl.createEl("p", {
            cls: "vaultdav-safety-summary",
            text: buildSummaryText(this.summary)
        });

        const previewPaths: ReadonlyArray<string> =
            this.summary.affectedPaths.slice(0, MAX_PREVIEW_PATHS);
        const listEl: HTMLUListElement = this.contentEl.createEl("ul", {
            cls: "vaultdav-safety-list"
        });
        for (const path of previewPaths) {
            listEl.createEl("li", {
                cls: "vaultdav-safety-path",
                text: path
            });
        }

        const remainingCount: number =
            this.summary.affectedPaths.length - previewPaths.length;
        if (remainingCount > 0) {
            this.contentEl.createEl("p", {
                cls: "vaultdav-safety-more",
                text: `And ${remainingCount} more...`
            });
        }

        const focusTargets: HTMLButtonElement[] = [];
        const actionsSetting: Setting = new Setting(this.contentEl);
        actionsSetting.settingEl.classList.add("vaultdav-safety-actions");
        actionsSetting.addButton((button) => {
            focusTargets.push(button.buttonEl);
            return button.setButtonText("Cancel").onClick((): void => {
                this.settle(false);
                this.close();
            });
        });
        actionsSetting.addButton((button) =>
            button
                .setButtonText("Delete files")
                .setDestructive()
                .onClick((): void => {
                    this.settle(true);
                    this.close();
                })
        );

        const cancelButtonEl: HTMLButtonElement | undefined = focusTargets[0];
        if (
            cancelButtonEl !== undefined &&
            typeof cancelButtonEl.focus === "function"
        ) {
            cancelButtonEl.focus();
        }
    }

    private settle(confirmed: boolean): void {
        if (this.settled) {
            return;
        }
        this.settled = true;
        this.onResolve(confirmed);
    }
}
