import { type App, Setting } from "obsidian";
import { redactSensitiveText } from "../log";
import type {
    SyncLogEvent,
    SyncPreviewActionType,
    SyncPreviewItem,
    SyncPreviewSummary
} from "../types";
import { util } from "../utilities";
import {
    AbortableModal,
    type ChipButtonEntry,
    clearElement,
    focusElementIfPossible,
    updateChipButtonStates
} from "./ui_utils";

interface PreviewBadgeSpec {
    readonly cls: string;
    readonly label: string;
}

type PreviewFilterCategory =
    | "conflicts"
    | "delete_local"
    | "delete_remote"
    | "downloads"
    | "folders"
    | "renames"
    | "uploads"
    | "warnings";

type PreviewFilterId = "all" | PreviewFilterCategory;

interface PreviewRowEntry {
    readonly badgeCls: string;
    readonly badgeLabel: string;
    readonly category: PreviewFilterCategory;
    readonly metaText: string;
    readonly primaryText: string;
}

interface SummaryPillSpec {
    readonly cls: string;
    readonly getCount: (summary: SyncPreviewSummary) => number;
    readonly plural: string;
    readonly singular: string;
}

export const PREVIEW_PAGE_SIZE: number = 50;

const ACTION_BADGE_SPECS: Readonly<
    Record<SyncPreviewActionType, PreviewBadgeSpec>
> = Object.freeze({
    conflict: {
        cls: "vaultdav-preview-badge-warning",
        label: "Conflict"
    },
    create_local_dir: {
        cls: "vaultdav-preview-badge-muted",
        label: "Local folder"
    },
    create_remote_dir: {
        cls: "vaultdav-preview-badge-muted",
        label: "Remote folder"
    },
    delete_local: {
        cls: "vaultdav-preview-badge-danger",
        label: "Delete local"
    },
    delete_remote: {
        cls: "vaultdav-preview-badge-danger",
        label: "Delete remote"
    },
    download: {
        cls: "vaultdav-preview-badge-info",
        label: "Download"
    },
    rename_local: {
        cls: "vaultdav-preview-badge-info",
        label: "Rename"
    },
    upload: {
        cls: "vaultdav-preview-badge-success",
        label: "Upload"
    }
});

const CATEGORY_CHIP_SPECS: ReadonlyArray<
    Readonly<{ id: PreviewFilterCategory; label: string }>
> = Object.freeze([
    { id: "uploads", label: "Uploads" },
    { id: "downloads", label: "Downloads" },
    { id: "renames", label: "Renames" },
    { id: "conflicts", label: "Conflicts" },
    { id: "delete_local", label: "Local deletions" },
    { id: "delete_remote", label: "Remote deletions" },
    { id: "folders", label: "Folders" },
    { id: "warnings", label: "Warnings" }
]);

const SUMMARY_PILL_SPECS: ReadonlyArray<SummaryPillSpec> = Object.freeze([
    {
        cls: "vaultdav-preview-badge-success",
        getCount: (summary: SyncPreviewSummary): number =>
            summary.uploads.length,
        plural: "uploads",
        singular: "upload"
    },
    {
        cls: "vaultdav-preview-badge-info",
        getCount: (summary: SyncPreviewSummary): number =>
            summary.downloads.length,
        plural: "downloads",
        singular: "download"
    },
    {
        cls: "vaultdav-preview-badge-info",
        getCount: (summary: SyncPreviewSummary): number =>
            summary.renames.length,
        plural: "renames",
        singular: "rename"
    },
    {
        cls: "vaultdav-preview-badge-warning",
        getCount: (summary: SyncPreviewSummary): number =>
            summary.conflicts.length,
        plural: "conflicts",
        singular: "conflict"
    },
    {
        cls: "vaultdav-preview-badge-danger",
        getCount: (summary: SyncPreviewSummary): number =>
            summary.deleteLocal.length,
        plural: "local deletions",
        singular: "local deletion"
    },
    {
        cls: "vaultdav-preview-badge-danger",
        getCount: (summary: SyncPreviewSummary): number =>
            summary.deleteRemote.length,
        plural: "remote deletions",
        singular: "remote deletion"
    },
    {
        cls: "vaultdav-preview-badge-muted",
        getCount: (summary: SyncPreviewSummary): number =>
            summary.foldersToCreate.length,
        plural: "folders",
        singular: "folder"
    },
    {
        cls: "vaultdav-preview-badge-warning",
        getCount: (summary: SyncPreviewSummary): number =>
            summary.warnings.length,
        plural: "warnings",
        singular: "warning"
    }
]);

export function openSyncPreviewModal(
    app: App,
    summary: SyncPreviewSummary,
    signal?: AbortSignal
): Promise<boolean> {
    if (signal?.aborted === true) {
        return Promise.resolve(false);
    }
    return new Promise<boolean>(
        (resolve: (shouldApply: boolean) => void): void => {
            const modal: SyncPreviewModal = new SyncPreviewModal(
                app,
                summary,
                resolve,
                signal
            );
            modal.open();
        }
    );
}

function appendCategoryRows(
    items: ReadonlyArray<SyncPreviewItem>,
    category: PreviewFilterCategory,
    allRows: PreviewRowEntry[],
    rowsByCategory: Map<PreviewFilterCategory, PreviewRowEntry[]>
): void {
    if (items.length === 0) {
        return;
    }
    const bucket: PreviewRowEntry[] = [];
    for (const item of items) {
        const entry: PreviewRowEntry = buildActionRowEntry(item, category);
        bucket.push(entry);
        allRows.push(entry);
    }
    rowsByCategory.set(category, bucket);
}

function buildActionRowEntry(
    item: SyncPreviewItem,
    category: PreviewFilterCategory
): PreviewRowEntry {
    const spec: PreviewBadgeSpec = ACTION_BADGE_SPECS[item.type];
    const primaryText: string =
        item.type === "rename_local" &&
        typeof item.oldPath === "string" &&
        item.oldPath !== ""
            ? `${redactSensitiveText(item.oldPath)} -> ${redactSensitiveText(item.path)}`
            : redactSensitiveText(item.path);
    const safeSize: number = sanitizeNonNegativeInt(item.size);
    let metaText: string = "";
    if (
        item.isDirectory &&
        (item.type === "delete_local" || item.type === "delete_remote")
    ) {
        metaText = "Folder";
    } else if (!item.isDirectory && safeSize > 0) {
        metaText = util.formatByteSize(safeSize);
    }
    return {
        badgeCls: spec.cls,
        badgeLabel: spec.label,
        category,
        metaText,
        primaryText
    };
}

function buildPreviewRowsFragment(
    rows: ReadonlyArray<PreviewRowEntry>,
    startIndex: number,
    endIndex: number
): DocumentFragment {
    return createFragment((frag: DocumentFragment): void => {
        for (let i: number = startIndex; i < endIndex; i += 1) {
            const entry: PreviewRowEntry | undefined = rows[i];
            if (entry === undefined) {
                continue;
            }
            const rowEl: HTMLDivElement = frag.createDiv({
                cls: "vaultdav-preview-row"
            });
            rowEl.createSpan({
                cls: `vaultdav-preview-badge ${entry.badgeCls}`,
                text: entry.badgeLabel
            });
            rowEl.createSpan({
                cls: "vaultdav-preview-path",
                text: entry.primaryText
            });
            if (entry.metaText !== "") {
                rowEl.createSpan({
                    cls: "vaultdav-preview-meta",
                    text: entry.metaText
                });
            }
        }
    });
}

function buildWarningRowEntry(warning: SyncLogEvent): PreviewRowEntry {
    const rawPath: string =
        typeof warning.path === "string" ? warning.path.trim() : "";
    const rawMessage: string =
        typeof warning.message === "string" ? warning.message.trim() : "";
    const safeSize: number =
        warning.size !== undefined ? sanitizeNonNegativeInt(warning.size) : 0;
    const formattedSize: string =
        safeSize > 0 ? util.formatByteSize(safeSize) : "";
    if (rawPath !== "") {
        const safeMessage: string =
            rawMessage !== "" ? redactSensitiveText(rawMessage) : "";
        let metaText: string = "";
        if (safeMessage !== "" && formattedSize !== "") {
            metaText = `${safeMessage} · ${formattedSize}`;
        } else if (safeMessage !== "") {
            metaText = safeMessage;
        } else {
            metaText = formattedSize;
        }
        return {
            badgeCls: "vaultdav-preview-badge-warning",
            badgeLabel: "Warning",
            category: "warnings",
            metaText,
            primaryText: redactSensitiveText(rawPath)
        };
    }
    return {
        badgeCls: "vaultdav-preview-badge-warning",
        badgeLabel: "Warning",
        category: "warnings",
        metaText: formattedSize,
        primaryText:
            rawMessage !== "" ? redactSensitiveText(rawMessage) : "Sync warning"
    };
}

function formatCountLabel(
    count: number,
    singular: string,
    plural: string
): string {
    return `${count} ${count === 1 ? singular : plural}`;
}

function sanitizeNonNegativeInt(value: number): number {
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export class SyncPreviewModal extends AbortableModal<boolean> {
    private actionsEl: HTMLElement | null = null;
    private activeFilter: PreviewFilterId = "all";
    private allRows: PreviewRowEntry[] = [];
    private chipButtons: ChipButtonEntry<PreviewFilterId>[] = [];
    private countEl: HTMLSpanElement | null = null;
    private listEl: HTMLDivElement | null = null;
    private moreBtnEl: HTMLButtonElement | null = null;
    private paginationEl: HTMLDivElement | null = null;
    private renderedCount: number = 0;
    private readonly rowsByCategory: Map<
        PreviewFilterCategory,
        PreviewRowEntry[]
    > = new Map<PreviewFilterCategory, PreviewRowEntry[]>();
    private readonly summary: SyncPreviewSummary;

    public constructor(
        app: App,
        summary: SyncPreviewSummary,
        onResolve: (shouldApply: boolean) => void,
        signal?: AbortSignal
    ) {
        super(app, false, onResolve, signal);
        this.summary = summary;
    }

    private appendNextRowsBatch(rows: ReadonlyArray<PreviewRowEntry>): void {
        if (this.listEl === null || this.renderedCount >= rows.length) {
            return;
        }
        const nextEnd: number = Math.min(
            rows.length,
            this.renderedCount + PREVIEW_PAGE_SIZE
        );
        const fragment: DocumentFragment = buildPreviewRowsFragment(
            rows,
            this.renderedCount,
            nextEnd
        );
        this.listEl.appendChild(fragment);
        this.renderedCount = nextEnd;
    }

    private buildRowsIndex(): void {
        this.allRows = [];
        this.rowsByCategory.clear();
        appendCategoryRows(
            this.summary.uploads,
            "uploads",
            this.allRows,
            this.rowsByCategory
        );
        appendCategoryRows(
            this.summary.downloads,
            "downloads",
            this.allRows,
            this.rowsByCategory
        );
        appendCategoryRows(
            this.summary.renames,
            "renames",
            this.allRows,
            this.rowsByCategory
        );
        appendCategoryRows(
            this.summary.conflicts,
            "conflicts",
            this.allRows,
            this.rowsByCategory
        );
        appendCategoryRows(
            this.summary.deleteLocal,
            "delete_local",
            this.allRows,
            this.rowsByCategory
        );
        appendCategoryRows(
            this.summary.deleteRemote,
            "delete_remote",
            this.allRows,
            this.rowsByCategory
        );
        appendCategoryRows(
            this.summary.foldersToCreate,
            "folders",
            this.allRows,
            this.rowsByCategory
        );
        if (this.summary.warnings.length > 0) {
            const warningRows: PreviewRowEntry[] = [];
            for (const warning of this.summary.warnings) {
                const entry: PreviewRowEntry = buildWarningRowEntry(warning);
                warningRows.push(entry);
                this.allRows.push(entry);
            }
            this.rowsByCategory.set("warnings", warningRows);
        }
    }

    protected cleanupOnClose(): void {
        this.modalEl.removeClass("vaultdav-preview-modal-shell");
        this.contentEl.removeClass("vaultdav-preview-modal");
        this.actionsEl = null;
        this.allRows = [];
        this.chipButtons = [];
        this.countEl = null;
        this.listEl = null;
        this.moreBtnEl = null;
        this.paginationEl = null;
        this.renderedCount = 0;
        this.rowsByCategory.clear();
    }

    private getActiveRows(): ReadonlyArray<PreviewRowEntry> {
        if (this.activeFilter === "all") {
            return this.allRows;
        }
        return this.rowsByCategory.get(this.activeFilter) ?? [];
    }

    private getTotalActionCount(): number {
        return (
            this.summary.uploads.length +
            this.summary.downloads.length +
            this.summary.renames.length +
            this.summary.conflicts.length +
            this.summary.deleteLocal.length +
            this.summary.deleteRemote.length +
            this.summary.foldersToCreate.length
        );
    }

    private handleSelectFilter(filter: PreviewFilterId): void {
        if (this.activeFilter === filter) {
            return;
        }
        this.activeFilter = filter;
        updateChipButtonStates(this.chipButtons, this.activeFilter);
        this.renderFilteredRows();
    }

    private handleShowMore(): void {
        const rows: ReadonlyArray<PreviewRowEntry> = this.getActiveRows();
        this.appendNextRowsBatch(rows);
        if (this.renderedCount < rows.length) {
            const remaining: number = rows.length - this.renderedCount;
            if (this.countEl !== null) {
                this.countEl.textContent = `Showing ${this.renderedCount} of ${rows.length} items`;
            }
            if (this.moreBtnEl !== null) {
                this.moreBtnEl.textContent = `Show more (${remaining} remaining)`;
            }
            return;
        }
        if (
            typeof activeDocument !== "undefined" &&
            this.moreBtnEl !== null &&
            activeDocument.activeElement === this.moreBtnEl
        ) {
            focusElementIfPossible(this.listEl);
        }
        this.removePagination();
    }

    private removePagination(): void {
        if (this.paginationEl !== null) {
            this.paginationEl.remove();
            this.paginationEl = null;
        }
        this.countEl = null;
        this.moreBtnEl = null;
    }

    private renderActions(totalActionCount: number): HTMLButtonElement | null {
        const focusTargets: HTMLButtonElement[] = [];
        const actionsSetting: Setting = new Setting(this.contentEl);
        actionsSetting.settingEl.classList.add("vaultdav-preview-actions");
        this.actionsEl = actionsSetting.settingEl;
        actionsSetting.addButton((button) => {
            focusTargets.push(button.buttonEl);
            return button.setButtonText("Close").onClick((): void => {
                this.settleAndClose(false);
            });
        });
        if (totalActionCount > 0) {
            actionsSetting.addButton((button) =>
                button
                    .setButtonText("Apply changes")
                    .setCta()
                    .onClick((): void => {
                        this.settleAndClose(true);
                    })
            );
        }
        return focusTargets[0] ?? null;
    }

    protected renderContent(): void {
        this.setTitle("Sync preview");
        this.modalEl.addClass("vaultdav-preview-modal-shell");
        this.contentEl.addClass("vaultdav-preview-modal");
        this.activeFilter = "all";
        this.chipButtons = [];
        this.renderedCount = 0;
        this.buildRowsIndex();

        const totalActionCount: number = this.getTotalActionCount();
        this.renderContextNotices();
        if (totalActionCount > 0) {
            this.renderSummaryPills();
        } else {
            this.contentEl.createDiv({
                cls: "vaultdav-preview-empty",
                text: "Vault is already up to date."
            });
        }

        if (this.allRows.length > 0) {
            this.renderFilterChips();
            const listEl: HTMLDivElement = this.contentEl.createDiv({
                cls: "vaultdav-preview-list"
            });
            listEl.setAttribute("role", "region");
            listEl.setAttribute("tabindex", "0");
            listEl.setAttribute("aria-label", "Planned sync changes");
            this.listEl = listEl;
            this.renderFilteredRows();
        }

        const closeButtonEl: HTMLButtonElement | null =
            this.renderActions(totalActionCount);
        focusElementIfPossible(closeButtonEl);
    }

    private renderContextNotices(): void {
        if (!this.summary.remoteBaseDirExists) {
            this.contentEl.createEl("p", {
                cls: "vaultdav-preview-notice",
                text: "Remote base directory does not exist yet and will be created on sync."
            });
        }
        if (this.summary.syncDirection === "download_only") {
            this.contentEl.createEl("p", {
                cls: "vaultdav-preview-notice",
                text: "Sync direction: download only (mirror remote)."
            });
        } else if (this.summary.syncDirection === "upload_only") {
            this.contentEl.createEl("p", {
                cls: "vaultdav-preview-notice",
                text: "Sync direction: upload only (push local)."
            });
        }
        if (this.summary.massDeletionRisk !== null) {
            const safeDeletions: number = sanitizeNonNegativeInt(
                this.summary.massDeletionRisk.totalDeletions
            );
            if (safeDeletions > 0) {
                const fileLabel: string =
                    safeDeletions === 1 ? "1 file" : `${safeDeletions} files`;
                this.contentEl.createEl("p", {
                    cls: "vaultdav-preview-notice vaultdav-preview-notice-warning",
                    text: `Mass deletion safety guard will require confirmation before deleting ${fileLabel}.`
                });
            }
        }
    }

    private renderFilterChips(): void {
        const filtersEl: HTMLDivElement = this.contentEl.createDiv({
            cls: "vaultdav-preview-filters"
        });
        const allBtn: HTMLButtonElement = filtersEl.createEl("button", {
            cls: "vaultdav-preview-chip is-active",
            text: `All (${this.allRows.length})`
        });
        allBtn.type = "button";
        allBtn.setAttribute("aria-pressed", "true");
        allBtn.addEventListener("click", (): void => {
            this.handleSelectFilter("all");
        });
        this.chipButtons.push({ btn: allBtn, id: "all" });

        for (const spec of CATEGORY_CHIP_SPECS) {
            const count: number = this.rowsByCategory.get(spec.id)?.length ?? 0;
            if (count === 0) {
                continue;
            }
            const chipBtn: HTMLButtonElement = filtersEl.createEl("button", {
                cls: "vaultdav-preview-chip",
                text: `${spec.label} (${count})`
            });
            chipBtn.type = "button";
            chipBtn.setAttribute("aria-pressed", "false");
            const categoryId: PreviewFilterCategory = spec.id;
            chipBtn.addEventListener("click", (): void => {
                this.handleSelectFilter(categoryId);
            });
            this.chipButtons.push({ btn: chipBtn, id: categoryId });
        }
    }

    private renderFilteredRows(): void {
        if (this.listEl === null) {
            return;
        }
        clearElement(this.listEl);
        this.listEl.scrollTop = 0;
        this.renderedCount = 0;
        this.removePagination();

        const rows: ReadonlyArray<PreviewRowEntry> = this.getActiveRows();
        this.appendNextRowsBatch(rows);

        if (rows.length <= this.renderedCount) {
            return;
        }
        const paginationEl: HTMLDivElement = this.contentEl.createDiv({
            cls: "vaultdav-preview-pagination"
        });
        if (
            this.actionsEl !== null &&
            this.actionsEl.parentElement === this.contentEl
        ) {
            this.contentEl.insertBefore(paginationEl, this.actionsEl);
        }
        const remaining: number = rows.length - this.renderedCount;
        const countEl: HTMLSpanElement = paginationEl.createSpan({
            cls: "vaultdav-preview-pagination-count",
            text: `Showing ${this.renderedCount} of ${rows.length} items`
        });
        const moreBtn: HTMLButtonElement = paginationEl.createEl("button", {
            cls: "vaultdav-preview-more-btn",
            text: `Show more (${remaining} remaining)`
        });
        moreBtn.type = "button";
        moreBtn.addEventListener("click", (): void => {
            this.handleShowMore();
        });
        this.paginationEl = paginationEl;
        this.countEl = countEl;
        this.moreBtnEl = moreBtn;
    }

    private renderSummaryPills(): void {
        const summaryEl: HTMLDivElement = this.contentEl.createDiv({
            cls: "vaultdav-preview-summary"
        });
        for (const pill of SUMMARY_PILL_SPECS) {
            const count: number = pill.getCount(this.summary);
            if (count > 0) {
                summaryEl.createSpan({
                    cls: `vaultdav-preview-badge ${pill.cls}`,
                    text: formatCountLabel(count, pill.singular, pill.plural)
                });
            }
        }
        const safeUploadBytes: number = sanitizeNonNegativeInt(
            this.summary.estimatedUploadBytes
        );
        if (safeUploadBytes > 0) {
            summaryEl.createSpan({
                cls: "vaultdav-preview-badge vaultdav-preview-badge-success",
                text: `Up ${util.formatByteSize(safeUploadBytes)}`
            });
        }
        const safeDownloadBytes: number = sanitizeNonNegativeInt(
            this.summary.estimatedDownloadBytes
        );
        if (safeDownloadBytes > 0) {
            summaryEl.createSpan({
                cls: "vaultdav-preview-badge vaultdav-preview-badge-info",
                text: `Down ${util.formatByteSize(safeDownloadBytes)}`
            });
        }
    }
}
