import { redactSensitiveText } from "../log";
import type { ActiveConflictItem, SyncRunRecord } from "../types";
import { util } from "../utilities";
import {
    calculateTotalTransferBytes,
    formatDateGroupLabel,
    formatDuration,
    formatTimeOfDay,
    getCompactRunSummaryText,
    getRunStatusMeta,
    type RunStatusMeta,
    type TransferByteTotals
} from "./sync_log_format";
import {
    computeRunFilterCounts,
    RUN_FILTER_CHIPS,
    type RunFilterCounts,
    type SyncRunFilter
} from "./sync_log_model";
import {
    type ChipButtonEntry,
    clearElement,
    createSearchInput,
    formatTimestamp,
    type InputSelectionSnapshot,
    type PagerRefs,
    renderPager,
    restoreInputFocusAndSelection,
    updateOrExhaustPager
} from "./ui_utils";

export interface ActiveConflictsPanelOptions {
    getVisibleLimit: () => number;
    initialScrollTop?: number;
    isResolveDisabled: () => boolean;
    onOpenPath: (path: string) => void;
    onResolveConflict: (item: ActiveConflictItem) => void;
    onShowMore: () => void;
    onUpdateResolveButtons: (buttons: HTMLButtonElement[]) => void;
}

export interface RunHistorySectionRefs {
    historyCountEl: HTMLElement;
    runFilterBarEl: HTMLElement;
    runFooterEl: HTMLElement;
    runListEl: HTMLElement;
    runSearchInputEl: HTMLInputElement;
    sectionEl: HTMLElement;
    totalsBarEl: HTMLElement;
}

export interface RunListLayoutState {
    hasMultiRuns: boolean;
    hasPagination: boolean;
    hasRuns: boolean;
}

export interface RunListRenderOptions {
    filteredRuns: ReadonlyArray<SyncRunRecord>;
    getSelectedRunId: () => string | null;
    getVisibleRunLimit: () => number;
    initialScrollTop?: number;
    onLayoutChange?: (layoutState: RunListLayoutState) => void;
    onSelectRun: (runId: string) => void;
    onShowMoreRuns: () => void;
    preserveScroll: boolean;
    runButtonMap: Map<string, HTMLButtonElement>;
    totalRunsCount: number;
}

export interface SearchFocusSnapshot extends InputSelectionSnapshot {
    target: "event" | "run";
}

export interface ToolbarCallbacks {
    onCancelClear: () => void;
    onCancelSync: () => void;
    onConfirmClear: () => void;
    onPreviewSync: () => void;
    onRefresh: () => void;
    onStartClear: () => void;
    onTogglePause: () => void;
    onTriggerSync: () => void;
}

export type ToolbarFocusTarget = "cancel_clear" | "clear_history";

export interface ToolbarRefs {
    cancelClearBtn: HTMLButtonElement;
    cancelSyncBtn: HTMLButtonElement;
    clearBtn: HTMLButtonElement;
    confirmClearBtn: HTMLButtonElement;
    containerEl: HTMLElement;
    pauseToggleBtn: HTMLButtonElement;
    previewBtn: HTMLButtonElement;
    refreshBtn: HTMLButtonElement;
    syncBtn: HTMLButtonElement;
}

export interface ToolbarState {
    confirmingClear: boolean;
    hasHistory: boolean;
    isCancellingSync: boolean;
    isClearingHistory: boolean;
    isPaused: boolean;
    isPreviewing: boolean;
    isSyncDisabled: boolean;
    isSyncing: boolean;
}

interface ConflictRowButtons {
    focusTarget: HTMLButtonElement;
    resolveBtn: HTMLButtonElement;
}

interface ConflictRowsBatch {
    firstFocusableEl: HTMLButtonElement | null;
    fragment: DocumentFragment;
    renderedCount: number;
    resolveButtons: HTMLButtonElement[];
}

interface RunRowsBatch {
    currentDateGroup: string;
    firstFocusableEl: HTMLButtonElement | null;
    fragment: DocumentFragment;
    renderedCount: number;
}

export function captureSearchFocusSnapshot(
    runSearchEl: HTMLInputElement | null,
    eventSearchEl: HTMLInputElement | null
): SearchFocusSnapshot | null {
    if (
        typeof activeDocument === "undefined" ||
        activeDocument.activeElement === null
    ) {
        return null;
    }
    const activeEl: Element = activeDocument.activeElement;
    if (runSearchEl !== null && activeEl === runSearchEl) {
        return {
            selectionEnd: runSearchEl.selectionEnd,
            selectionStart: runSearchEl.selectionStart,
            target: "run"
        };
    }
    if (eventSearchEl !== null && activeEl === eventSearchEl) {
        return {
            selectionEnd: eventSearchEl.selectionEnd,
            selectionStart: eventSearchEl.selectionStart,
            target: "event"
        };
    }
    return null;
}

export function createRunHistorySection(
    container: HTMLElement,
    initialSearchQuery: string,
    onSearchChange: (query: string) => void
): RunHistorySectionRefs {
    const section: HTMLElement = container.createDiv({
        cls: "vaultdav-log-section vaultdav-log-history-section"
    });
    const headerRow: HTMLElement = section.createDiv({ cls: "vaultdav-log-section-header" });
    headerRow.createDiv({ cls: "vaultdav-log-section-title", text: "Sync history" });
    const historyCountEl: HTMLElement = headerRow.createSpan({ cls: "vaultdav-log-meta" });
    historyCountEl.setAttribute("aria-live", "polite");

    const totalsBarEl: HTMLElement = section.createDiv({ cls: "vaultdav-log-totals-bar" });
    const runFilterBarEl: HTMLElement = section.createDiv({ cls: "vaultdav-log-filters" });

    const searchWrap: HTMLElement = section.createDiv({ cls: "vaultdav-log-search-wrap" });
    const runSearchInputEl: HTMLInputElement = createSearchInput(
        searchWrap,
        "vaultdav-log-run-search-input",
        "Search runs by path, error, or date",
        initialSearchQuery
    );
    runSearchInputEl.addEventListener("input", (): void => {
        onSearchChange(runSearchInputEl.value);
    });

    const runListEl: HTMLElement = section.createDiv({ cls: "vaultdav-log-run-list" });
    const runFooterEl: HTMLElement = section.createDiv({ cls: "vaultdav-log-run-footer" });

    return {
        historyCountEl,
        runFilterBarEl,
        runFooterEl,
        runListEl,
        runSearchInputEl,
        sectionEl: section,
        totalsBarEl
    };
}

export function createToolbar(
    containerEl: HTMLElement,
    callbacks: ToolbarCallbacks
): ToolbarRefs {
    clearElement(containerEl);

    const syncBtn: HTMLButtonElement = containerEl.createEl("button", {
        cls: "mod-cta",
        text: "Synchronize now"
    });
    syncBtn.type = "button";
    syncBtn.addEventListener("click", callbacks.onTriggerSync);

    const cancelSyncBtn: HTMLButtonElement = containerEl.createEl("button", {
        cls: "mod-warning",
        text: "Cancel sync"
    });
    cancelSyncBtn.type = "button";
    cancelSyncBtn.addEventListener("click", callbacks.onCancelSync);
    cancelSyncBtn.remove();

    const previewBtn: HTMLButtonElement = containerEl.createEl("button", {
        text: "Preview"
    });
    previewBtn.type = "button";
    previewBtn.addEventListener("click", callbacks.onPreviewSync);

    const pauseToggleBtn: HTMLButtonElement = containerEl.createEl("button", {
        text: "Pause auto-sync"
    });
    pauseToggleBtn.type = "button";
    pauseToggleBtn.addEventListener("click", callbacks.onTogglePause);

    const refreshBtn: HTMLButtonElement = containerEl.createEl("button", {
        text: "Refresh"
    });
    refreshBtn.type = "button";
    refreshBtn.addEventListener("click", callbacks.onRefresh);

    const clearBtn: HTMLButtonElement = containerEl.createEl("button", {
        text: "Clear history"
    });
    clearBtn.type = "button";
    clearBtn.addEventListener("click", callbacks.onStartClear);
    clearBtn.remove();

    const confirmClearBtn: HTMLButtonElement = containerEl.createEl("button", {
        cls: "mod-warning",
        text: "Confirm clear"
    });
    confirmClearBtn.type = "button";
    confirmClearBtn.addEventListener("click", callbacks.onConfirmClear);
    confirmClearBtn.remove();

    const cancelClearBtn: HTMLButtonElement = containerEl.createEl("button", {
        text: "Cancel"
    });
    cancelClearBtn.type = "button";
    cancelClearBtn.addEventListener("click", callbacks.onCancelClear);
    cancelClearBtn.remove();

    return {
        cancelClearBtn,
        cancelSyncBtn,
        clearBtn,
        confirmClearBtn,
        containerEl,
        pauseToggleBtn,
        previewBtn,
        refreshBtn,
        syncBtn
    };
}

export function isToolbarClearConfirmFocused(refs: ToolbarRefs | null): boolean {
    if (typeof activeDocument === "undefined" || refs === null) {
        return false;
    }
    const activeEl: Element | null = activeDocument.activeElement;
    return activeEl === refs.confirmClearBtn || activeEl === refs.cancelClearBtn;
}

export function renderActiveConflictsSection(
    sectionEl: HTMLElement,
    activeConflicts: ReadonlyArray<ActiveConflictItem>,
    options: ActiveConflictsPanelOptions
): HTMLElement | null {
    clearElement(sectionEl);
    if (activeConflicts.length === 0) {
        sectionEl.classList.remove("vaultdav-log-conflicts-active");
        sectionEl.classList.add("vaultdav-log-conflicts-empty");
        const headerRow: HTMLElement = sectionEl.createDiv({ cls: "vaultdav-log-section-header" });
        headerRow.createDiv({ cls: "vaultdav-log-section-title", text: "Active conflict copies" });
        headerRow.createSpan({ cls: "vaultdav-log-badge vaultdav-log-badge-muted", text: "None" });
        options.onUpdateResolveButtons([]);
        return null;
    }

    sectionEl.classList.remove("vaultdav-log-conflicts-empty");
    sectionEl.classList.add("vaultdav-log-conflicts-active");
    const headerRow: HTMLElement = sectionEl.createDiv({ cls: "vaultdav-log-section-header" });
    headerRow.createDiv({
        cls: "vaultdav-log-section-title",
        text: `Active conflict copies (${activeConflicts.length})`
    });

    const list: HTMLElement = sectionEl.createDiv({ cls: "vaultdav-log-conflict-list" });
    const footer: HTMLElement = sectionEl.createDiv({ cls: "vaultdav-log-conflict-footer" });
    const resolveButtons: HTMLButtonElement[] = [];
    let renderedCount: number = 0;
    let pager: PagerRefs | null = null;

    const appendSlice = (startIndex: number, endIndex: number): HTMLButtonElement | null => {
        const batch: ConflictRowsBatch = buildConflictRowsFragment(
            activeConflicts,
            startIndex,
            endIndex,
            options
        );
        list.appendChild(batch.fragment);
        for (const btn of batch.resolveButtons) {
            resolveButtons.push(btn);
        }
        renderedCount += batch.renderedCount;
        options.onUpdateResolveButtons(resolveButtons);
        return batch.firstFocusableEl;
    };

    appendSlice(0, Math.min(activeConflicts.length, options.getVisibleLimit()));

    if (activeConflicts.length > renderedCount) {
        const remaining: number = activeConflicts.length - renderedCount;
        pager = renderPager(
            footer,
            `Showing ${renderedCount} of ${activeConflicts.length} conflict copies`,
            `Show more conflicts (${remaining} remaining)`,
            (): void => {
                options.onShowMore();
                const nextCount: number = Math.min(activeConflicts.length, options.getVisibleLimit());
                const firstNewFocus: HTMLButtonElement | null =
                    nextCount > renderedCount ? appendSlice(renderedCount, nextCount) : null;
                if (pager !== null) {
                    const nextRemaining: number = activeConflicts.length - renderedCount;
                    pager = updateOrExhaustPager(
                        pager,
                        renderedCount,
                        activeConflicts.length,
                        `Showing ${renderedCount} of ${activeConflicts.length} conflict copies`,
                        `Show more conflicts (${nextRemaining} remaining)`,
                        firstNewFocus,
                        list
                    );
                }
            }
        );
    }

    if (options.initialScrollTop !== undefined) {
        list.scrollTop = options.initialScrollTop;
    }
    return list;
}

export function renderEmptyHistorySection(container: HTMLElement): void {
    const emptySection: HTMLElement = container.createDiv({
        cls: "vaultdav-log-section"
    });
    emptySection.createDiv({
        cls: "vaultdav-log-section-title",
        text: "Sync history"
    });
    emptySection.createDiv({
        cls: "vaultdav-log-empty",
        text: "No sync runs recorded yet."
    });
}

export function renderRunFilterBar(
    filterBarEl: HTMLElement,
    runs: ReadonlyArray<SyncRunRecord>,
    activeFilter: SyncRunFilter,
    onSelectFilter: (filter: SyncRunFilter) => void
): ChipButtonEntry<SyncRunFilter>[] {
    clearElement(filterBarEl);
    const counts: RunFilterCounts = computeRunFilterCounts(runs);
    const entries: ChipButtonEntry<SyncRunFilter>[] = [];
    for (const chip of RUN_FILTER_CHIPS) {
        const isActive: boolean = activeFilter === chip.id;
        const btn: HTMLButtonElement = filterBarEl.createEl("button", {
            cls: isActive ? "vaultdav-log-chip is-active" : "vaultdav-log-chip",
            text: `${chip.label} (${counts[chip.id]})`
        });
        btn.type = "button";
        btn.setAttribute("aria-pressed", isActive ? "true" : "false");
        btn.addEventListener("click", (): void => {
            onSelectFilter(chip.id);
        });
        entries.push({ btn, id: chip.id });
    }
    return entries;
}

export function renderRunList(
    refs: RunHistorySectionRefs,
    options: RunListRenderOptions
): RunListLayoutState {
    const prevScrollTop: number = options.preserveScroll
        ? (options.initialScrollTop ?? refs.runListEl.scrollTop)
        : 0;
    clearElement(refs.runListEl);
    clearElement(refs.runFooterEl);
    options.runButtonMap.clear();

    refs.historyCountEl.textContent =
        options.filteredRuns.length === options.totalRunsCount
            ? `${options.totalRunsCount}`
            : `${options.filteredRuns.length} of ${options.totalRunsCount}`;

    renderTransferTotalsBar(refs.totalsBarEl, options.filteredRuns);

    if (options.filteredRuns.length === 0) {
        refs.runListEl.createDiv({
            cls: "vaultdav-log-empty",
            text: "No sync runs match the current filter."
        });
        refs.runListEl.scrollTop = 0;
        return applyRunSectionLayoutClasses(refs.sectionEl, 0, 0);
    }

    const nowMs: number = Date.now();
    let currentDateGroup: string = "";
    let renderedCount: number = 0;
    let pager: PagerRefs | null = null;

    const appendSlice = (startIndex: number, endIndex: number): HTMLButtonElement | null => {
        const batch: RunRowsBatch = buildRunRowsFragment(
            options.filteredRuns,
            startIndex,
            endIndex,
            nowMs,
            currentDateGroup,
            options
        );
        refs.runListEl.appendChild(batch.fragment);
        currentDateGroup = batch.currentDateGroup;
        renderedCount += batch.renderedCount;
        return batch.firstFocusableEl;
    };

    appendSlice(0, Math.min(options.filteredRuns.length, options.getVisibleRunLimit()));
    const initialLayout: RunListLayoutState = applyRunSectionLayoutClasses(
        refs.sectionEl,
        renderedCount,
        options.filteredRuns.length
    );

    if (options.filteredRuns.length > renderedCount) {
        const remaining: number = options.filteredRuns.length - renderedCount;
        pager = renderPager(
            refs.runFooterEl,
            `Showing ${renderedCount} of ${options.filteredRuns.length} runs`,
            `Show more (${remaining} remaining)`,
            (): void => {
                options.onShowMoreRuns();
                const nextCount: number = Math.min(
                    options.filteredRuns.length,
                    options.getVisibleRunLimit()
                );
                const firstNewBtn: HTMLButtonElement | null =
                    nextCount > renderedCount ? appendSlice(renderedCount, nextCount) : null;
                const nextLayout: RunListLayoutState = applyRunSectionLayoutClasses(
                    refs.sectionEl,
                    renderedCount,
                    options.filteredRuns.length
                );
                options.onLayoutChange?.(nextLayout);

                if (pager !== null) {
                    const nextRemaining: number = options.filteredRuns.length - renderedCount;
                    pager = updateOrExhaustPager(
                        pager,
                        renderedCount,
                        options.filteredRuns.length,
                        `Showing ${renderedCount} of ${options.filteredRuns.length} runs`,
                        `Show more (${nextRemaining} remaining)`,
                        firstNewBtn,
                        refs.runListEl
                    );
                }
            }
        );
    }

    refs.runListEl.scrollTop = prevScrollTop;
    return initialLayout;
}

export function restoreSearchFocusSnapshot(
    snapshot: SearchFocusSnapshot | null,
    runSearchEl: HTMLInputElement | null,
    eventSearchEl: HTMLInputElement | null
): void {
    if (snapshot === null) {
        return;
    }
    const targetInput: HTMLInputElement | null =
        snapshot.target === "run" ? runSearchEl : eventSearchEl;
    restoreInputFocusAndSelection(targetInput, snapshot);
}

export function updateToolbar(
    refs: ToolbarRefs,
    state: ToolbarState,
    focusTarget?: ToolbarFocusTarget
): void {
    refs.syncBtn.textContent = state.isSyncing ? "Syncing..." : "Synchronize now";
    refs.syncBtn.disabled = state.isSyncDisabled;

    if (state.isSyncing) {
        refs.cancelSyncBtn.textContent = state.isCancellingSync ? "Cancelling..." : "Cancel sync";
        refs.cancelSyncBtn.disabled = state.isCancellingSync;
    }
    setChildAttachment(refs.containerEl, refs.cancelSyncBtn, state.isSyncing, refs.previewBtn);

    refs.previewBtn.textContent = state.isPreviewing ? "Previewing..." : "Preview";
    refs.previewBtn.disabled = state.isSyncDisabled;

    refs.pauseToggleBtn.textContent = state.isPaused ? "Resume auto-sync" : "Pause auto-sync";

    const showConfirm: boolean = state.hasHistory && state.confirmingClear;
    const showClear: boolean = state.hasHistory && !state.confirmingClear;
    if (showConfirm) {
        refs.confirmClearBtn.textContent = state.isClearingHistory ? "Clearing..." : "Confirm clear";
        refs.confirmClearBtn.disabled = state.isClearingHistory;
        refs.cancelClearBtn.disabled = state.isClearingHistory;
    } else if (showClear) {
        refs.clearBtn.disabled = state.isClearingHistory;
    }
    setChildAttachment(refs.containerEl, refs.clearBtn, showClear);
    setChildAttachment(refs.containerEl, refs.confirmClearBtn, showConfirm);
    setChildAttachment(refs.containerEl, refs.cancelClearBtn, showConfirm);

    if (
        focusTarget === "cancel_clear" &&
        refs.cancelClearBtn.parentElement === refs.containerEl &&
        typeof refs.cancelClearBtn.focus === "function"
    ) {
        refs.cancelClearBtn.focus();
    } else if (
        focusTarget === "clear_history" &&
        refs.clearBtn.parentElement === refs.containerEl &&
        typeof refs.clearBtn.focus === "function"
    ) {
        refs.clearBtn.focus();
    }
}

function applyRunSectionLayoutClasses(
    sectionEl: HTMLElement,
    renderedCount: number,
    filteredTotal: number
): RunListLayoutState {
    const hasRuns: boolean = renderedCount >= 1;
    const hasMultiRuns: boolean = renderedCount >= 2;
    const hasPagination: boolean = hasRuns && filteredTotal > renderedCount;
    sectionEl.classList.toggle("is-has-runs", hasRuns);
    sectionEl.classList.toggle("is-has-multi-runs", hasMultiRuns);
    sectionEl.classList.toggle("is-has-pagination", hasPagination);
    return { hasMultiRuns, hasPagination, hasRuns };
}

function buildConflictRowsFragment(
    activeConflicts: ReadonlyArray<ActiveConflictItem>,
    startIndex: number,
    endIndex: number,
    options: ActiveConflictsPanelOptions
): ConflictRowsBatch {
    let firstFocusableEl: HTMLButtonElement | null = null;
    let renderedCount: number = 0;
    const resolveButtons: HTMLButtonElement[] = [];
    const fragment: DocumentFragment = createFragment((frag: DocumentFragment): void => {
        for (let i: number = startIndex; i < endIndex; i += 1) {
            const item: ActiveConflictItem | undefined = activeConflicts[i];
            if (item === undefined) {
                continue;
            }
            const rowButtons: ConflictRowButtons = renderConflictRow(frag, item, options);
            resolveButtons.push(rowButtons.resolveBtn);
            if (firstFocusableEl === null) {
                firstFocusableEl = rowButtons.focusTarget;
            }
            renderedCount += 1;
        }
    });
    return { firstFocusableEl, fragment, renderedCount, resolveButtons };
}

function buildRunRowsFragment(
    filteredRuns: ReadonlyArray<SyncRunRecord>,
    startIndex: number,
    endIndex: number,
    nowMs: number,
    initialDateGroup: string,
    options: RunListRenderOptions
): RunRowsBatch {
    let currentDateGroup: string = initialDateGroup;
    let firstFocusableEl: HTMLButtonElement | null = null;
    let renderedCount: number = 0;
    const fragment: DocumentFragment = createFragment((frag: DocumentFragment): void => {
        for (let i: number = startIndex; i < endIndex; i += 1) {
            const run: SyncRunRecord | undefined = filteredRuns[i];
            if (run === undefined) {
                continue;
            }
            const dateGroup: string = formatDateGroupLabel(run.finishedAt, nowMs);
            if (dateGroup !== currentDateGroup) {
                currentDateGroup = dateGroup;
                frag.createDiv({ cls: "vaultdav-log-date-group", text: dateGroup });
            }
            const itemBtn: HTMLButtonElement = renderRunListItem(frag, run, options);
            if (firstFocusableEl === null) {
                firstFocusableEl = itemBtn;
            }
            renderedCount += 1;
        }
    });
    return { currentDateGroup, firstFocusableEl, fragment, renderedCount };
}

function renderConflictRow(
    container: DocumentFragment | HTMLElement,
    item: ActiveConflictItem,
    options: ActiveConflictsPanelOptions
): ConflictRowButtons {
    const row: HTMLElement = container.createDiv({ cls: "vaultdav-log-conflict-item" });
    const info: HTMLElement = row.createDiv({ cls: "vaultdav-log-conflict-info" });
    const displayConflictPath: string = redactSensitiveText(item.conflictPath);
    const displayOriginalPath: string = redactSensitiveText(item.originalPath);
    const conflictLink: HTMLButtonElement = info.createEl("button", {
        cls: "vaultdav-log-path-link",
        text: displayConflictPath
    });
    conflictLink.type = "button";
    conflictLink.addEventListener("click", (): void => {
        options.onOpenPath(item.conflictPath);
    });

    const meta: HTMLElement = info.createDiv({ cls: "vaultdav-log-meta" });
    meta.createSpan({ text: `Original: ${displayOriginalPath} · ${item.timestampUtc}` });
    if (item.size > 0) {
        meta.createSpan({ text: ` · ${util.formatByteSize(item.size)}` });
    }

    const actions: HTMLElement = row.createDiv({ cls: "vaultdav-log-conflict-actions" });
    const resolveBtn: HTMLButtonElement = actions.createEl("button", {
        cls: "vaultdav-log-mini-btn mod-cta",
        text: "Compare and resolve"
    });
    resolveBtn.type = "button";
    resolveBtn.disabled = options.isResolveDisabled();
    resolveBtn.setAttribute("aria-label", `Compare and resolve ${displayConflictPath}`);
    resolveBtn.addEventListener("click", (): void => {
        options.onResolveConflict(item);
    });

    const openCopyBtn: HTMLButtonElement = actions.createEl("button", {
        cls: "vaultdav-log-mini-btn",
        text: "Open copy"
    });
    openCopyBtn.type = "button";
    openCopyBtn.setAttribute("aria-label", `Open copy ${displayConflictPath}`);
    openCopyBtn.addEventListener("click", (): void => {
        options.onOpenPath(item.conflictPath);
    });

    const openOriginalBtn: HTMLButtonElement = actions.createEl("button", {
        cls: "vaultdav-log-mini-btn",
        text: "Open original"
    });
    openOriginalBtn.type = "button";
    openOriginalBtn.setAttribute("aria-label", `Open original ${displayOriginalPath}`);
    openOriginalBtn.addEventListener("click", (): void => {
        options.onOpenPath(item.originalPath);
    });

    return { focusTarget: conflictLink, resolveBtn };
}

function renderRunListItem(
    container: DocumentFragment | HTMLElement,
    run: SyncRunRecord,
    options: RunListRenderOptions
): HTMLButtonElement {
    const isSelected: boolean = options.getSelectedRunId() === run.id;
    const itemBtn: HTMLButtonElement = container.createEl("button", {
        cls: isSelected ? "vaultdav-log-run-item is-selected" : "vaultdav-log-run-item"
    });
    itemBtn.type = "button";
    itemBtn.setAttribute("aria-pressed", isSelected ? "true" : "false");
    itemBtn.title = `${formatTimestamp(run.finishedAt)} · ${formatDuration(run.durationMs)} · ${run.trigger}`;
    const runId: string = run.id;
    itemBtn.addEventListener("click", (): void => {
        options.onSelectRun(runId);
    });
    options.runButtonMap.set(runId, itemBtn);

    const topRow: HTMLElement = itemBtn.createDiv({ cls: "vaultdav-log-run-top" });
    const meta: RunStatusMeta = getRunStatusMeta(run);
    topRow.createSpan({ cls: `vaultdav-log-badge ${meta.badgeCls}`, text: meta.label });
    topRow.createSpan({ cls: "vaultdav-log-run-time", text: formatTimeOfDay(run.finishedAt) });

    const bottomRow: HTMLElement = itemBtn.createDiv({ cls: "vaultdav-log-run-summary" });
    bottomRow.createSpan({ text: getCompactRunSummaryText(run) });
    return itemBtn;
}

function renderTransferTotalsBar(
    totalsBarEl: HTMLElement,
    filteredRuns: ReadonlyArray<SyncRunRecord>
): void {
    clearElement(totalsBarEl);
    const totals: TransferByteTotals = calculateTotalTransferBytes(filteredRuns);
    totalsBarEl.createSpan({ cls: "vaultdav-log-meta", text: "Total" });
    totalsBarEl.createSpan({
        cls: "vaultdav-log-badge vaultdav-log-badge-success",
        text: `Up ${util.formatByteSize(totals.uploaded)}`
    });
    totalsBarEl.createSpan({
        cls: "vaultdav-log-badge vaultdav-log-badge-info",
        text: `Down ${util.formatByteSize(totals.downloaded)}`
    });
}

function setChildAttachment(
    parent: HTMLElement,
    child: HTMLElement,
    shouldAttach: boolean,
    insertBeforeEl?: HTMLElement
): void {
    if (shouldAttach) {
        if (child.parentElement !== parent) {
            if (insertBeforeEl !== undefined && insertBeforeEl.parentElement === parent) {
                parent.insertBefore(child, insertBeforeEl);
            } else {
                parent.appendChild(child);
            }
        }
        return;
    }
    if (child.parentElement === parent) {
        child.remove();
    }
}
