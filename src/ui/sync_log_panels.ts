import { redactSensitiveText } from "../log";
import type { ActiveConflictItem, SyncLogEvent, SyncRunRecord } from "../types";
import { util } from "../utilities";
import {
    buildSummaryPills,
    calculateTotalTransferBytes,
    computeRunEventStats,
    computeRunFilterCounts,
    FILTER_CHIPS,
    formatDateGroupLabel,
    formatDuration,
    formatTimeOfDay,
    getCompactRunSummaryText,
    getConflictResolutionLabel,
    getEventKindBadgeClass,
    getEventKindLabel,
    getRunStatusMeta,
    matchesEventFilter,
    type RunEventStats,
    RUN_FILTER_CHIPS,
    type RunFilterCounts,
    type RunStatusMeta,
    type SummaryPillSpec,
    type SyncLogFilter,
    type SyncRunFilter,
    type TransferByteTotals
} from "./sync_log_model";
import { clearElement, formatTimestamp } from "./ui_utils";

export interface ActiveConflictsPanelOptions {
    getVisibleLimit: () => number;
    isResolveDisabled: () => boolean;
    onOpenPath: (path: string) => void;
    onResolveConflict: (item: ActiveConflictItem) => void;
    onShowMore: () => void;
    onUpdateResolveButtons: (buttons: HTMLButtonElement[]) => void;
}

export interface ChipButtonEntry<T extends string> {
    btn: HTMLButtonElement;
    id: T;
}

export interface RunDetailsPanelOptions {
    getActiveFilter: () => SyncLogFilter;
    getSearchQuery: () => string;
    getVisibleEventLimit: () => number;
    initialEventsScrollTop?: number;
    isOpenableVaultPath: (path: string) => boolean;
    onCopySummary: (run: SyncRunRecord) => void;
    onFilterChange: (filter: SyncLogFilter) => void;
    onOpenPath: (path: string) => void;
    onSearchChange: (query: string) => void;
    onShowMoreEvents: () => void;
    onVisibleEventsChange: (visibleCount: number) => void;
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
    initialScrollTop?: number;
    onSelectRun: (runId: string) => void;
    onShowMoreRuns: () => void;
    preserveScroll: boolean;
    runButtonMap: Map<string, HTMLButtonElement>;
    selectedRunId: string | null;
    totalRunsCount: number;
    visibleRunLimit: number;
}

export interface ToolbarCallbacks {
    onCancelClear: () => void;
    onCancelSync: () => void;
    onConfirmClear: () => void;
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
    refreshBtn: HTMLButtonElement;
    syncBtn: HTMLButtonElement;
}

export interface ToolbarState {
    confirmingClear: boolean;
    hasHistory: boolean;
    isCancellingSync: boolean;
    isClearingHistory: boolean;
    isPaused: boolean;
    isSyncDisabled: boolean;
    isSyncing: boolean;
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
    const runSearchInputEl: HTMLInputElement = searchWrap.createEl("input", {
        cls: "vaultdav-log-run-search-input"
    });
    configureSearchInput(
        runSearchInputEl,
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
        refreshBtn,
        syncBtn
    };
}

export function renderActiveConflictsSection(
    sectionEl: HTMLElement,
    activeConflicts: ReadonlyArray<ActiveConflictItem>,
    options: ActiveConflictsPanelOptions
): void {
    clearElement(sectionEl);
    if (activeConflicts.length === 0) {
        sectionEl.classList.remove("vaultdav-log-conflicts-active");
        sectionEl.classList.add("vaultdav-log-conflicts-empty");
        const headerRow: HTMLElement = sectionEl.createDiv({ cls: "vaultdav-log-section-header" });
        headerRow.createDiv({ cls: "vaultdav-log-section-title", text: "Active conflict copies" });
        headerRow.createSpan({ cls: "vaultdav-log-badge vaultdav-log-badge-muted", text: "None" });
        options.onUpdateResolveButtons([]);
        return;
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

    const populateConflicts = (): void => {
        const prevScrollTop: number = list.scrollTop;
        const resolveButtons: HTMLButtonElement[] = [];
        clearElement(list);
        clearElement(footer);

        const visibleCount: number = Math.min(activeConflicts.length, options.getVisibleLimit());
        for (let i: number = 0; i < visibleCount; i += 1) {
            const item: ActiveConflictItem | undefined = activeConflicts[i];
            if (item !== undefined) {
                resolveButtons.push(renderConflictRow(list, item, options));
            }
        }
        options.onUpdateResolveButtons(resolveButtons);

        if (activeConflicts.length > visibleCount) {
            const remaining: number = activeConflicts.length - visibleCount;
            renderPager(
                footer,
                `Showing ${visibleCount} of ${activeConflicts.length} conflict copies`,
                `Show more conflicts (${remaining} remaining)`,
                (): void => {
                    options.onShowMore();
                    populateConflicts();
                }
            );
        }
        list.scrollTop = prevScrollTop;
    };

    populateConflicts();
}

export function renderRunDetails(
    section: HTMLElement,
    selectedRun: SyncRunRecord | null,
    options: RunDetailsPanelOptions
): HTMLElement | null {
    clearElement(section);
    const headerRow: HTMLElement = section.createDiv({ cls: "vaultdav-log-section-header" });
    headerRow.createDiv({ cls: "vaultdav-log-section-title", text: "Run details" });

    if (selectedRun === null) {
        section.createDiv({
            cls: "vaultdav-log-empty",
            text: "Select a sync run to inspect detailed events."
        });
        options.onVisibleEventsChange(0);
        return null;
    }

    const copyBtn: HTMLButtonElement = headerRow.createEl("button", {
        cls: "vaultdav-log-mini-btn",
        text: "Copy summary"
    });
    copyBtn.type = "button";
    copyBtn.addEventListener("click", (): void => {
        options.onCopySummary(selectedRun);
    });

    renderRunDetailsMeta(section, selectedRun);
    if (selectedRun.events.length === 0) {
        renderEmptyRunEventsNotice(section, selectedRun);
        options.onVisibleEventsChange(0);
        return null;
    }

    const eventStats: RunEventStats = computeRunEventStats(selectedRun);
    const chipButtons: ChipButtonEntry<SyncLogFilter>[] = renderEventFilterChips(
        section,
        eventStats,
        options.getActiveFilter()
    );

    const searchWrap: HTMLElement = section.createDiv({ cls: "vaultdav-log-search-wrap" });
    const searchInput: HTMLInputElement = searchWrap.createEl("input", {
        cls: "vaultdav-log-search-input"
    });
    configureSearchInput(searchInput, "Filter by file path", options.getSearchQuery());

    const eventsList: HTMLElement = section.createDiv({ cls: "vaultdav-log-events" });
    const populateEvents = (preserveScroll: boolean, initialScrollTop?: number): void => {
        populateRunEventsList(
            eventsList,
            selectedRun,
            eventStats,
            options,
            preserveScroll,
            initialScrollTop,
            (): void => {
                options.onShowMoreEvents();
                populateEvents(true);
            }
        );
    };

    for (const entry of chipButtons) {
        entry.btn.addEventListener("click", (): void => {
            options.onFilterChange(entry.id);
            updateChipButtonStates(chipButtons, options.getActiveFilter());
            populateEvents(false);
        });
    }
    searchInput.addEventListener("input", (): void => {
        options.onSearchChange(searchInput.value);
        populateEvents(false);
    });
    populateEvents(
        options.initialEventsScrollTop !== undefined,
        options.initialEventsScrollTop
    );
    return eventsList;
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
        refs.sectionEl.classList.toggle("is-has-runs", false);
        refs.sectionEl.classList.toggle("is-has-multi-runs", false);
        refs.sectionEl.classList.toggle("is-has-pagination", false);
        return {
            hasMultiRuns: false,
            hasPagination: false,
            hasRuns: false
        };
    }

    const visibleCount: number = Math.min(options.filteredRuns.length, options.visibleRunLimit);
    const nowMs: number = Date.now();
    let currentDateGroup: string = "";
    let renderedCount: number = 0;

    for (let i: number = 0; i < visibleCount; i += 1) {
        const run: SyncRunRecord | undefined = options.filteredRuns[i];
        if (run === undefined) {
            continue;
        }
        const dateGroup: string = formatDateGroupLabel(run.finishedAt, nowMs);
        if (dateGroup !== currentDateGroup) {
            currentDateGroup = dateGroup;
            refs.runListEl.createDiv({ cls: "vaultdav-log-date-group", text: dateGroup });
        }
        renderRunListItem(refs.runListEl, run, options);
        renderedCount += 1;
    }

    const hasRuns: boolean = renderedCount >= 1;
    const hasMultiRuns: boolean = renderedCount >= 2;
    const hasPagination: boolean = hasRuns && options.filteredRuns.length > visibleCount;

    if (options.filteredRuns.length > visibleCount) {
        const remaining: number = options.filteredRuns.length - visibleCount;
        renderPager(
            refs.runFooterEl,
            `Showing ${visibleCount} of ${options.filteredRuns.length} runs`,
            `Show more (${remaining} remaining)`,
            options.onShowMoreRuns
        );
    }

    refs.sectionEl.classList.toggle("is-has-runs", hasRuns);
    refs.sectionEl.classList.toggle("is-has-multi-runs", hasMultiRuns);
    refs.sectionEl.classList.toggle("is-has-pagination", hasPagination);
    refs.runListEl.scrollTop = prevScrollTop;
    return {
        hasMultiRuns,
        hasPagination,
        hasRuns
    };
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
    setChildAttachment(refs.containerEl, refs.cancelSyncBtn, state.isSyncing, refs.pauseToggleBtn);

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

function populateRunEventsList(
    eventsList: HTMLElement,
    selectedRun: SyncRunRecord,
    eventStats: RunEventStats,
    options: RunDetailsPanelOptions,
    preserveScroll: boolean,
    initialScrollTop: number | undefined,
    onShowMore: () => void
): void {
    const prevScrollTop: number = preserveScroll
        ? (initialScrollTop ?? eventsList.scrollTop)
        : 0;
    clearElement(eventsList);

    if (selectedRun.detailsPruned) {
        eventsList.createDiv({
            cls: "vaultdav-log-notice-box",
            text: "Detailed events for this older run were compacted to stay within storage limits. Summary totals remain complete."
        });
    }

    const queryLower: string = options.getSearchQuery().trim().toLowerCase();
    const activeFilter: SyncLogFilter = options.getActiveFilter();
    const filtered: SyncLogEvent[] = selectedRun.events.filter(
        (event: SyncLogEvent): boolean =>
            matchesEventFilter(event, activeFilter, queryLower)
    );
    let renderedEventCount: number = 0;
    if (filtered.length === 0) {
        eventsList.createDiv({
            cls: "vaultdav-log-empty",
            text: "No events match the current filter."
        });
    } else {
        const visibleCount: number = Math.min(filtered.length, options.getVisibleEventLimit());
        for (let i: number = 0; i < visibleCount; i += 1) {
            const event: SyncLogEvent | undefined = filtered[i];
            if (event !== undefined) {
                renderEventRow(eventsList, event, options);
                renderedEventCount += 1;
            }
        }
        if (filtered.length > visibleCount) {
            const remaining: number = filtered.length - visibleCount;
            renderPager(
                eventsList,
                `Showing ${visibleCount} of ${filtered.length} events`,
                `Show more events (${remaining} remaining)`,
                onShowMore
            );
        }
    }
    options.onVisibleEventsChange(renderedEventCount);

    if (!selectedRun.detailsPruned && selectedRun.omittedEvents > 0) {
        const omissionText: string = eventStats.hasOmittedCritical
            ? `${selectedRun.omittedEvents} event(s) omitted to stay within per-run storage limits. Summary totals remain complete.`
            : `${selectedRun.omittedEvents} routine event(s) omitted to stay within per-run storage limits. Conflicts, errors, and totals remain complete.`;
        eventsList.createDiv({ cls: "vaultdav-log-notice-box", text: omissionText });
    }
    eventsList.scrollTop = prevScrollTop;
}

function renderConflictRow(
    list: HTMLElement,
    item: ActiveConflictItem,
    options: ActiveConflictsPanelOptions
): HTMLButtonElement {
    const row: HTMLElement = list.createDiv({ cls: "vaultdav-log-conflict-item" });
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

    return resolveBtn;
}

function renderEmptyRunEventsNotice(
    section: HTMLElement,
    selectedRun: SyncRunRecord
): void {
    if (selectedRun.detailsPruned) {
        section.createDiv({
            cls: "vaultdav-log-notice-box",
            text: "Detailed events for this older run were compacted to stay within storage limits. Summary totals remain complete."
        });
        return;
    }
    section.createDiv({
        cls: "vaultdav-log-empty",
        text:
            selectedRun.status === "cancelled"
                ? "Synchronization was cancelled before any changes completed."
                : "No changes were needed during this sync."
    });
}

function renderEventConflictDetail(
    row: HTMLElement,
    event: SyncLogEvent,
    options: RunDetailsPanelOptions
): void {
    const resText: string | null =
        event.resolution !== undefined ? getConflictResolutionLabel(event.resolution) : null;
    const hasConflictCopy: boolean =
        event.conflictCopyPath !== undefined && event.conflictCopyPath !== "";
    if (resText === null && !hasConflictCopy) {
        return;
    }
    const detail: HTMLElement = row.createDiv({ cls: "vaultdav-log-event-detail" });
    if (resText !== null) {
        detail.createSpan({ text: resText });
    }
    if (hasConflictCopy && event.conflictCopyPath !== undefined) {
        if (resText !== null) {
            detail.createSpan({ text: ": " });
        }
        const canOpenCopy: boolean =
            event.isDirectory !== true && options.isOpenableVaultPath(event.conflictCopyPath);
        renderEventPath(detail, event.conflictCopyPath, canOpenCopy, options.onOpenPath);
    }
}

function renderEventFilterChips(
    section: HTMLElement,
    eventStats: RunEventStats,
    activeFilter: SyncLogFilter
): ChipButtonEntry<SyncLogFilter>[] {
    const filterBar: HTMLElement = section.createDiv({ cls: "vaultdav-log-filters" });
    const chipButtons: ChipButtonEntry<SyncLogFilter>[] = [];
    for (const chip of FILTER_CHIPS) {
        const count: number = eventStats.counts[chip.id];
        if (chip.id !== "all" && count === 0 && activeFilter !== chip.id) {
            continue;
        }
        const isActive: boolean = activeFilter === chip.id;
        const btn: HTMLButtonElement = filterBar.createEl("button", {
            cls: isActive ? "vaultdav-log-chip is-active" : "vaultdav-log-chip",
            text: `${chip.label} (${count})`
        });
        btn.type = "button";
        btn.setAttribute("aria-pressed", isActive ? "true" : "false");
        chipButtons.push({ btn, id: chip.id });
    }
    return chipButtons;
}

function renderEventPath(
    container: HTMLElement,
    rawPath: string,
    canOpen: boolean,
    onOpenPath: (path: string) => void
): void {
    const displayPath: string = redactSensitiveText(rawPath);
    if (canOpen) {
        const pathBtn: HTMLButtonElement = container.createEl("button", {
            cls: "vaultdav-log-path-link",
            text: displayPath
        });
        pathBtn.type = "button";
        pathBtn.addEventListener("click", (): void => {
            onOpenPath(rawPath);
        });
        return;
    }
    container.createSpan({ cls: "vaultdav-log-path-text", text: displayPath });
}

function renderEventRow(
    container: HTMLElement,
    event: SyncLogEvent,
    options: RunDetailsPanelOptions
): void {
    const row: HTMLElement = container.createDiv({ cls: "vaultdav-log-event-row" });
    const header: HTMLElement = row.createDiv({ cls: "vaultdav-log-event-header" });
    header.createSpan({
        cls: `vaultdav-log-badge ${getEventKindBadgeClass(event.kind)}`,
        text: getEventKindLabel(event.kind)
    });

    if (event.path !== undefined && event.path !== "") {
        const canOpen: boolean =
            event.isDirectory !== true &&
            event.kind !== "create_local_dir" &&
            event.kind !== "create_remote_dir" &&
            event.kind !== "delete_local" &&
            event.kind !== "delete_remote" &&
            options.isOpenableVaultPath(event.path);
        renderEventPath(header, event.path, canOpen, options.onOpenPath);
    }
    if (event.size !== undefined) {
        header.createSpan({ cls: "vaultdav-log-size", text: util.formatByteSize(event.size) });
    }

    renderEventConflictDetail(row, event, options);

    if (event.message !== undefined && event.message !== "") {
        row.createDiv({
            cls: "vaultdav-log-event-message",
            text: redactSensitiveText(event.message)
        });
    }
}

function renderPager(
    container: HTMLElement,
    summaryText: string,
    buttonText: string,
    onMore: () => void
): void {
    const pager: HTMLElement = container.createDiv({ cls: "vaultdav-log-pagination" });
    pager.createSpan({ cls: "vaultdav-log-meta", text: summaryText });
    const moreBtn: HTMLButtonElement = pager.createEl("button", {
        cls: "vaultdav-log-mini-btn",
        text: buttonText
    });
    moreBtn.type = "button";
    moreBtn.addEventListener("click", onMore);
}

function renderRunDetailsMeta(
    section: HTMLElement,
    selectedRun: SyncRunRecord
): void {
    const metaRow: HTMLElement = section.createDiv({ cls: "vaultdav-log-detail-meta" });
    const statusMeta: RunStatusMeta = getRunStatusMeta(selectedRun);
    metaRow.createSpan({ cls: `vaultdav-log-badge ${statusMeta.badgeCls}`, text: statusMeta.label });
    metaRow.createSpan({
        cls: "vaultdav-log-meta",
        text: `${formatTimestamp(selectedRun.finishedAt)} · ${formatDuration(selectedRun.durationMs)} · ${selectedRun.trigger}`
    });

    const summaryPills: SummaryPillSpec[] = buildSummaryPills(selectedRun);
    if (summaryPills.length > 0) {
        const pillsRow: HTMLElement = section.createDiv({ cls: "vaultdav-log-summary-pills" });
        for (const pill of summaryPills) {
            pillsRow.createSpan({ cls: `vaultdav-log-badge ${pill.badgeCls}`, text: pill.label });
        }
    }

    if (selectedRun.collapsedCount > 1 && selectedRun.firstCollapsedAt !== undefined) {
        section.createDiv({
            cls: "vaultdav-log-notice-box",
            text: `${selectedRun.collapsedCount} consecutive no-op checks folded (${formatTimestamp(selectedRun.firstCollapsedAt)} to ${formatTimestamp(selectedRun.finishedAt)}).`
        });
    }
}

function renderRunListItem(
    runListEl: HTMLElement,
    run: SyncRunRecord,
    options: RunListRenderOptions
): void {
    const isSelected: boolean = options.selectedRunId === run.id;
    const itemBtn: HTMLButtonElement = runListEl.createEl("button", {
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
