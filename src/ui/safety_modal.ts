import { type App, Setting } from "obsidian";
import { redactSensitiveText } from "../log";
import type { MassDeletionSummary } from "../types";
import { AbortableModal } from "./ui_utils";

export const MAX_PREVIEW_PATHS: number = 20;

export function confirmMassDeletionModal(
    app: App,
    summary: MassDeletionSummary,
    signal?: AbortSignal
): Promise<boolean> {
    if (signal?.aborted === true) {
        return Promise.resolve(false);
    }
    return new Promise<boolean>(
        (resolve: (confirmed: boolean) => void): void => {
            const modal: MassDeletionModal = new MassDeletionModal(
                app,
                summary,
                resolve,
                signal
            );
            modal.open();
        }
    );
}

function buildSummaryText(summary: MassDeletionSummary): string {
    const safeTotal: number = sanitizeNonNegativeInt(summary.totalDeletions);
    const safeLocal: number = sanitizeNonNegativeInt(summary.deleteLocalCount);
    const safeRemote: number = sanitizeNonNegativeInt(
        summary.deleteRemoteCount
    );
    const safeTracked: number = sanitizeNonNegativeInt(
        summary.totalTrackedFiles
    );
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

function formatDeletionPercentage(percentage: number): string {
    if (!Number.isFinite(percentage) || percentage <= 0) {
        return "0";
    }
    const clamped: number = Math.min(100, percentage);
    const rounded: number = Math.round(clamped * 10) / 10;
    if (!Number.isFinite(rounded) || rounded <= 0) {
        return "0";
    }
    return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function sanitizeNonNegativeInt(value: number): number {
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export class MassDeletionModal extends AbortableModal<boolean> {
    private readonly summary: MassDeletionSummary;

    public constructor(
        app: App,
        summary: MassDeletionSummary,
        onResolve: (confirmed: boolean) => void,
        signal?: AbortSignal
    ) {
        super(app, false, onResolve, signal);
        this.summary = summary;
    }

    protected cleanupOnClose(): void {
        this.contentEl.removeClass("vaultdav-safety-modal");
    }

    protected renderContent(): void {
        this.setTitle("Confirm mass deletion");
        this.contentEl.addClass("vaultdav-safety-modal");

        this.contentEl.createEl("p", {
            cls: "vaultdav-safety-summary",
            text: buildSummaryText(this.summary)
        });

        const previewPaths: ReadonlyArray<string> =
            this.summary.affectedPaths.slice(0, MAX_PREVIEW_PATHS);
        if (previewPaths.length > 0) {
            const listEl: HTMLUListElement = this.contentEl.createEl("ul", {
                cls: "vaultdav-safety-list"
            });
            listEl.setAttribute("tabindex", "0");
            listEl.setAttribute("role", "region");
            listEl.setAttribute("aria-label", "Files scheduled for deletion");
            for (const path of previewPaths) {
                listEl.createEl("li", {
                    cls: "vaultdav-safety-path",
                    text: redactSensitiveText(path)
                });
            }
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
                this.settleAndClose(false);
            });
        });
        actionsSetting.addButton((button) =>
            button
                .setButtonText("Delete files")
                .setDestructive()
                .onClick((): void => {
                    this.settleAndClose(true);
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
}
