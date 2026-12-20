import { type App, type ButtonComponent, Setting } from "obsidian";
import { redactSensitiveText } from "../log";
import type { MassDeletionSummary } from "../types";
import {
    AbortableModal,
    focusElementIfPossible,
    openAbortableModal
} from "./ui_utils";

export const MAX_PREVIEW_PATHS: number = 20;

export function confirmMassDeletionModal(
    app: App,
    summary: MassDeletionSummary,
    signal?: AbortSignal
): Promise<boolean> {
    return openAbortableModal<boolean>(
        (resolve: (confirmed: boolean) => void) =>
            new MassDeletionModal(app, summary, resolve, signal),
        false,
        signal
    );
}

export function confirmResetSyncIndexModal(
    app: App,
    signal?: AbortSignal
): Promise<boolean> {
    return openAbortableModal<boolean>(
        (resolve: (confirmed: boolean) => void) =>
            new ResetSyncIndexModal(app, resolve, signal),
        false,
        signal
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

function renderDestructiveActionBar(
    containerEl: HTMLElement,
    onCancel: () => void,
    onConfirm: () => void,
    configureConfirmButton: (button: ButtonComponent) => ButtonComponent
): void {
    const focusTargets: HTMLButtonElement[] = [];
    const actionsSetting: Setting = new Setting(containerEl);
    actionsSetting.settingEl.classList.add("vaultdav-safety-actions");
    actionsSetting.addButton((button: ButtonComponent): ButtonComponent => {
        focusTargets.push(button.buttonEl);
        return button.setButtonText("Cancel").onClick(onCancel);
    });
    actionsSetting.addButton((button: ButtonComponent): ButtonComponent =>
        configureConfirmButton(button).setDestructive().onClick(onConfirm)
    );
    focusElementIfPossible(focusTargets[0] ?? null);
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
            const listRegionEl: HTMLDivElement = this.contentEl.createDiv({
                cls: "vaultdav-safety-list"
            });
            listRegionEl.setAttribute("tabindex", "0");
            listRegionEl.setAttribute("role", "region");
            listRegionEl.setAttribute(
                "aria-label",
                "Files scheduled for deletion"
            );
            const listEl: HTMLUListElement = listRegionEl.createEl("ul", {
                cls: "vaultdav-safety-list-items"
            });
            const fragment: DocumentFragment = createFragment(
                (frag: DocumentFragment): void => {
                    for (const path of previewPaths) {
                        frag.createEl("li", {
                            cls: "vaultdav-safety-path",
                            text: redactSensitiveText(path)
                        });
                    }
                }
            );
            listEl.appendChild(fragment);
        }

        const remainingCount: number =
            this.summary.affectedPaths.length - previewPaths.length;
        if (remainingCount > 0) {
            this.contentEl.createEl("p", {
                cls: "vaultdav-safety-more",
                text: `And ${remainingCount} more...`
            });
        }

        renderDestructiveActionBar(
            this.contentEl,
            (): void => {
                this.settleAndClose(false);
            },
            (): void => {
                this.settleAndClose(true);
            },
            (button: ButtonComponent): ButtonComponent =>
                button.setButtonText("Delete files")
        );
    }
}

export class ResetSyncIndexModal extends AbortableModal<boolean> {
    public constructor(
        app: App,
        onResolve: (confirmed: boolean) => void,
        signal?: AbortSignal
    ) {
        super(app, false, onResolve, signal);
    }

    protected cleanupOnClose(): void {
        this.contentEl.removeClass("vaultdav-safety-modal");
    }

    protected renderContent(): void {
        this.setTitle("Reset local sync index");
        this.contentEl.addClass("vaultdav-safety-modal");

        this.contentEl.createEl("p", {
            cls: "vaultdav-safety-summary",
            text: "Resetting clears the local sync index (sync-state.json) on this device without deleting any vault or Nextcloud files."
        });
        this.contentEl.createEl("p", {
            cls: "vaultdav-safety-summary",
            text: "The next sync will run a full scan and reconcile existing files."
        });

        renderDestructiveActionBar(
            this.contentEl,
            (): void => {
                this.settleAndClose(false);
            },
            (): void => {
                this.settleAndClose(true);
            },
            (button: ButtonComponent): ButtonComponent =>
                button.setButtonText("Reset index")
        );
    }
}
