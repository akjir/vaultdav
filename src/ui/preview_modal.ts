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
    openAbortableModal,
    type PagerClassNames,
    type PagerRefs,
    renderPager,
    updateChipButtonStates,
    updateOrExhaustPager
} from "./ui_utils";

interface PreviewBadgeSpec {
    readonly cls: string;
    readonly label: string;
}

type PreviewCategoryBucket =
    | {
          readonly items: ReadonlyArray<SyncPreviewItem>;
          readonly kind: "action";
      }
    | {
          readonly items: ReadonlyArray<SyncLogEvent>;
          readonly kind: "warning";
      };

interface PreviewCumulativeSlot {
    readonly bucket: PreviewCategoryBucket;
    readonly endOffset: number;
    readonly startOffset: number;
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

const PREVIEW_PAGER_CLASSES: Readonly<PagerClassNames> = Object.freeze({
    buttonCls: "vaultdav-preview-more-btn",
    countCls: "vaultdav-preview-pagination-count",
    pagerCls: "vaultdav-preview-pagination"
});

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
    return openAbortableModal<boolean>(
        (resolve: (shouldApply: boolean) => void) =>
            new SyncPreviewModal(app, summary, resolve, signal),
        false,
        signal
    );
}

function appendBucketSliceToFragment(
    frag: DocumentFragment,
    bucket: PreviewCategoryBucket,
    startIndex: number,
    endIndex: number
): void {
    if (bucket.kind === "warning") {
        for (let i: number = startIndex; i < endIndex; i += 1) {
            const warning: SyncLogEvent | undefined = bucket.items[i];
            if (warning !== undefined) {
                appendPreviewRowToFragment(frag, buildWarningRowEntry(warning));
            }
        }
        return;
    }
    for (let i: number = startIndex; i < endIndex; i += 1) {
        const item: SyncPreviewItem | undefined = bucket.items[i];
        if (item !== undefined) {
            appendPreviewRowToFragment(frag, buildActionRowEntry(item));
        }
    }
}

function appendPreviewRowToFragment(
    frag: DocumentFragment,
    entry: PreviewRowEntry
): void {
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

function buildActionRowEntry(item: SyncPreviewItem): PreviewRowEntry {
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
        metaText,
        primaryText
    };
}

function buildAllRowsFragment(
    slots: ReadonlyArray<PreviewCumulativeSlot>,
    startIndex: number,
    endIndex: number
): DocumentFragment {
    return createFragment((frag: DocumentFragment): void => {
        for (const slot of slots) {
            if (slot.endOffset <= startIndex) {
                continue;
            }
            if (slot.startOffset >= endIndex) {
                break;
            }
            const localStart: number = Math.max(
                0,
                startIndex - slot.startOffset
            );
            const localEnd: number = Math.min(
                slot.bucket.items.length,
                endIndex - slot.startOffset
            );
            appendBucketSliceToFragment(frag, slot.bucket, localStart, localEnd);
        }
    });
}

function buildCategoryRowsFragment(
    bucket: PreviewCategoryBucket,
    startIndex: number,
    endIndex: number
): DocumentFragment {
    return createFragment((frag: DocumentFragment): void => {
        appendBucketSliceToFragment(frag, bucket, startIndex, endIndex);
    });
}

function buildCumulativeSlots(
    buckets: Readonly<Record<PreviewFilterCategory, PreviewCategoryBucket>>
): { slots: PreviewCumulativeSlot[]; totalCount: number } {
    const slots: PreviewCumulativeSlot[] = [];
    let offset: number = 0;
    for (const spec of CATEGORY_CHIP_SPECS) {
        const bucket: PreviewCategoryBucket = buckets[spec.id];
        const count: number = bucket.items.length;
        if (count === 0) {
            continue;
        }
        const endOffset: number = offset + count;
        slots.push({ bucket, endOffset, startOffset: offset });
        offset = endOffset;
    }
    return { slots, totalCount: offset };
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
            metaText,
            primaryText: redactSensitiveText(rawPath)
        };
    }
    return {
        badgeCls: "vaultdav-preview-badge-warning",
        badgeLabel: "Warning",
        metaText: formattedSize,
        primaryText:
            rawMessage !== "" ? redactSensitiveText(rawMessage) : "Sync warning"
    };
}

function createCategoryBuckets(
    summary: SyncPreviewSummary
): Readonly<Record<PreviewFilterCategory, PreviewCategoryBucket>> {
    return Object.freeze({
        conflicts: {
            items: summary.conflicts,
            kind: "action"
        },
        delete_local: {
            items: summary.deleteLocal,
            kind: "action"
        },
        delete_remote: {
            items: summary.deleteRemote,
            kind: "action"
        },
        downloads: {
            items: summary.downloads,
            kind: "action"
        },
        folders: {
            items: summary.foldersToCreate,
            kind: "action"
        },
        renames: {
            items: summary.renames,
            kind: "action"
        },
        uploads: {
            items: summary.uploads,
            kind: "action"
        },
        warnings: {
            items: summary.warnings,
            kind: "warning"
        }
    });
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
    private allRowCount: number = 0;
    private buckets: Readonly<
        Record<PreviewFilterCategory, PreviewCategoryBucket>
    > | null = null;
    private chipButtons: ChipButtonEntry<PreviewFilterId>[] = [];
    private cumulativeSlots: PreviewCumulativeSlot[] = [];
    private listEl: HTMLDivElement | null = null;
    private pager: PagerRefs | null = null;
    private renderedCount: number = 0;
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

    private appendNextRowsBatch(totalCount: number): void {
        if (
            this.listEl === null ||
            this.buckets === null ||
            this.renderedCount >= totalCount
        ) {
            return;
        }
        const nextEnd: number = Math.min(
            totalCount,
            this.renderedCount + PREVIEW_PAGE_SIZE
        );
        const fragment: DocumentFragment =
            this.activeFilter === "all"
                ? buildAllRowsFragment(
                      this.cumulativeSlots,
                      this.renderedCount,
                      nextEnd
                  )
                : buildCategoryRowsFragment(
                      this.buckets[this.activeFilter],
                      this.renderedCount,
                      nextEnd
                  );
        this.listEl.appendChild(fragment);
        this.renderedCount = nextEnd;
    }

    private buildCategoryIndex(): void {
        const buckets: Readonly<
            Record<PreviewFilterCategory, PreviewCategoryBucket>
        > = createCategoryBuckets(this.summary);
        const cumulative: {
            slots: PreviewCumulativeSlot[];
            totalCount: number;
        } = buildCumulativeSlots(buckets);
        this.buckets = buckets;
        this.cumulativeSlots = cumulative.slots;
        this.allRowCount = cumulative.totalCount;
    }

    protected cleanupOnClose(): void {
        this.modalEl.removeClass("vaultdav-preview-modal-shell");
        this.contentEl.removeClass("vaultdav-preview-modal");
        this.actionsEl = null;
        this.allRowCount = 0;
        this.buckets = null;
        this.chipButtons = [];
        this.cumulativeSlots = [];
        this.listEl = null;
        this.pager = null;
        this.renderedCount = 0;
    }

    private getActiveRowCount(): number {
        if (this.activeFilter === "all") {
            return this.allRowCount;
        }
        return this.buckets !== null
            ? this.buckets[this.activeFilter].items.length
            : 0;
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
        const totalCount: number = this.getActiveRowCount();
        this.appendNextRowsBatch(totalCount);
        if (this.pager === null || this.listEl === null) {
            return;
        }
        const remaining: number = totalCount - this.renderedCount;
        this.pager = updateOrExhaustPager(
            this.pager,
            this.renderedCount,
            totalCount,
            `Showing ${this.renderedCount} of ${totalCount} items`,
            `Show more (${remaining} remaining)`,
            null,
            this.listEl
        );
    }

    private removePagination(): void {
        if (this.pager !== null) {
            this.pager.pagerEl.remove();
            this.pager = null;
        }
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
        this.buildCategoryIndex();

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

        if (this.allRowCount > 0) {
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
            text: `All (${this.allRowCount})`
        });
        allBtn.type = "button";
        allBtn.setAttribute("aria-pressed", "true");
        allBtn.addEventListener("click", (): void => {
            this.handleSelectFilter("all");
        });
        this.chipButtons.push({ btn: allBtn, id: "all" });

        for (const spec of CATEGORY_CHIP_SPECS) {
            const count: number =
                this.buckets !== null ? this.buckets[spec.id].items.length : 0;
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

        const totalCount: number = this.getActiveRowCount();
        this.appendNextRowsBatch(totalCount);

        if (totalCount <= this.renderedCount) {
            return;
        }
        const remaining: number = totalCount - this.renderedCount;
        const pager: PagerRefs = renderPager(
            this.contentEl,
            `Showing ${this.renderedCount} of ${totalCount} items`,
            `Show more (${remaining} remaining)`,
            (): void => {
                this.handleShowMore();
            },
            PREVIEW_PAGER_CLASSES
        );
        if (
            this.actionsEl !== null &&
            this.actionsEl.parentElement === this.contentEl
        ) {
            this.contentEl.insertBefore(pager.pagerEl, this.actionsEl);
        }
        this.pager = pager;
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
