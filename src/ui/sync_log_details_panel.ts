import { redactSensitiveText } from "../log";
import type { SyncLogEvent, SyncRunRecord } from "../types";
import { util } from "../utilities";
import {
    buildSummaryPills,
    formatDuration,
    getConflictResolutionLabel,
    getEventKindBadgeClass,
    getEventKindLabel,
    getRunStatusMeta,
    type RunStatusMeta,
    type SummaryPillSpec,
    toSafeCount
} from "./sync_log_format";
import {
    computeRunEventStats,
    FILTER_CHIPS,
    matchesEventFilter,
    type RunEventStats,
    type SyncLogFilter
} from "./sync_log_model";
import {
    type ChipButtonEntry,
    clearElement,
    createSearchInput,
    formatTimestamp,
    type PagerRefs,
    renderPager,
    updateChipButtonStates,
    updateOrExhaustPager
} from "./ui_utils";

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

export interface RunDetailsRefs {
    eventsListEl: HTMLElement | null;
    searchInputEl: HTMLInputElement | null;
}

interface EventRowsBatch {
    firstFocusableEl: HTMLButtonElement | null;
    fragment: DocumentFragment;
    renderedCount: number;
}

interface RunEventsPaginationState {
    activeFilter: SyncLogFilter;
    filteredEvents: SyncLogEvent[];
    hasFiltered: boolean;
    pager: PagerRefs | null;
    queryLower: string;
    renderedCount: number;
}

export function renderRunDetails(
    section: HTMLElement,
    selectedRun: SyncRunRecord | null,
    options: RunDetailsPanelOptions
): RunDetailsRefs {
    clearElement(section);
    const headerRow: HTMLElement = section.createDiv({ cls: "vaultdav-log-section-header" });
    headerRow.createDiv({ cls: "vaultdav-log-section-title", text: "Run details" });

    if (selectedRun === null) {
        section.createDiv({
            cls: "vaultdav-log-empty",
            text: "Select a sync run to inspect detailed events."
        });
        options.onVisibleEventsChange(0);
        return { eventsListEl: null, searchInputEl: null };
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
        return { eventsListEl: null, searchInputEl: null };
    }

    const eventStats: RunEventStats = computeRunEventStats(selectedRun);
    const chipButtons: ChipButtonEntry<SyncLogFilter>[] = renderEventFilterChips(
        section,
        eventStats,
        options.getActiveFilter()
    );

    const searchWrap: HTMLElement = section.createDiv({ cls: "vaultdav-log-search-wrap" });
    const searchInput: HTMLInputElement = createSearchInput(
        searchWrap,
        "vaultdav-log-search-input",
        "Filter by file path",
        options.getSearchQuery()
    );

    const eventsList: HTMLElement = section.createDiv({ cls: "vaultdav-log-events" });
    const paginationState: RunEventsPaginationState = {
        activeFilter: options.getActiveFilter(),
        filteredEvents: [],
        hasFiltered: false,
        pager: null,
        queryLower: "",
        renderedCount: 0
    };

    const populateEvents = (preserveScroll: boolean, initialScrollTop?: number): void => {
        populateRunEventsList(
            eventsList,
            selectedRun,
            eventStats,
            options,
            paginationState,
            preserveScroll,
            initialScrollTop,
            (): void => {
                options.onShowMoreEvents();
                appendMoreRunEvents(eventsList, options, paginationState, (): void => {
                    populateEvents(true);
                });
            }
        );
    };

    for (const entry of chipButtons) {
        entry.btn.addEventListener("click", (): void => {
            if (options.getActiveFilter() === entry.id) {
                return;
            }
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
    return { eventsListEl: eventsList, searchInputEl: searchInput };
}

function appendMoreRunEvents(
    eventsList: HTMLElement,
    options: RunDetailsPanelOptions,
    state: RunEventsPaginationState,
    onFallbackRepopulate: () => void
): void {
    const activeFilter: SyncLogFilter = options.getActiveFilter();
    const queryLower: string = options.getSearchQuery().trim().toLowerCase();
    if (
        !state.hasFiltered ||
        state.pager === null ||
        state.activeFilter !== activeFilter ||
        state.queryLower !== queryLower
    ) {
        onFallbackRepopulate();
        return;
    }

    const nextCount: number = Math.min(
        state.filteredEvents.length,
        options.getVisibleEventLimit()
    );
    let firstNewFocusable: HTMLButtonElement | null = null;
    if (nextCount > state.renderedCount) {
        const batch: EventRowsBatch = buildEventRowsFragment(
            state.filteredEvents,
            state.renderedCount,
            nextCount,
            options
        );
        firstNewFocusable = batch.firstFocusableEl;
        eventsList.insertBefore(batch.fragment, state.pager.pagerEl);
        state.renderedCount += batch.renderedCount;
        options.onVisibleEventsChange(state.renderedCount);
    }

    const remaining: number = state.filteredEvents.length - state.renderedCount;
    state.pager = updateOrExhaustPager(
        state.pager,
        state.renderedCount,
        state.filteredEvents.length,
        `Showing ${state.renderedCount} of ${state.filteredEvents.length} events`,
        `Show more events (${remaining} remaining)`,
        firstNewFocusable,
        eventsList
    );
}

function buildEventRowsFragment(
    events: ReadonlyArray<SyncLogEvent>,
    startIndex: number,
    endIndex: number,
    options: RunDetailsPanelOptions
): EventRowsBatch {
    let firstFocusableEl: HTMLButtonElement | null = null;
    let renderedCount: number = 0;
    const fragment: DocumentFragment = createFragment((frag: DocumentFragment): void => {
        for (let i: number = startIndex; i < endIndex; i += 1) {
            const event: SyncLogEvent | undefined = events[i];
            if (event === undefined) {
                continue;
            }
            const rowFocusTarget: HTMLButtonElement | null = renderEventRow(frag, event, options);
            if (firstFocusableEl === null && rowFocusTarget !== null) {
                firstFocusableEl = rowFocusTarget;
            }
            renderedCount += 1;
        }
    });
    return { firstFocusableEl, fragment, renderedCount };
}

function populateRunEventsList(
    eventsList: HTMLElement,
    selectedRun: SyncRunRecord,
    eventStats: RunEventStats,
    options: RunDetailsPanelOptions,
    state: RunEventsPaginationState,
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
        (event: SyncLogEvent): boolean => matchesEventFilter(event, activeFilter, queryLower)
    );
    state.activeFilter = activeFilter;
    state.filteredEvents = filtered;
    state.hasFiltered = true;
    state.pager = null;
    state.queryLower = queryLower;
    state.renderedCount = 0;

    if (filtered.length === 0) {
        eventsList.createDiv({
            cls: "vaultdav-log-empty",
            text: "No events match the current filter."
        });
    } else {
        const visibleCount: number = Math.min(filtered.length, options.getVisibleEventLimit());
        const batch: EventRowsBatch = buildEventRowsFragment(filtered, 0, visibleCount, options);
        eventsList.appendChild(batch.fragment);
        state.renderedCount = batch.renderedCount;
        if (filtered.length > state.renderedCount) {
            const remaining: number = filtered.length - state.renderedCount;
            state.pager = renderPager(
                eventsList,
                `Showing ${state.renderedCount} of ${filtered.length} events`,
                `Show more events (${remaining} remaining)`,
                onShowMore
            );
        }
    }
    options.onVisibleEventsChange(state.renderedCount);

    const omittedEvents: number = toSafeCount(selectedRun.omittedEvents);
    if (!selectedRun.detailsPruned && omittedEvents > 0) {
        const omissionText: string = eventStats.hasOmittedCritical
            ? `${omittedEvents} event(s) omitted to stay within per-run storage limits. Summary totals remain complete.`
            : `${omittedEvents} routine event(s) omitted to stay within per-run storage limits. Conflicts, errors, and totals remain complete.`;
        eventsList.createDiv({ cls: "vaultdav-log-notice-box", text: omissionText });
    }
    eventsList.scrollTop = prevScrollTop;
}

function renderEmptyRunEventsNotice(section: HTMLElement, selectedRun: SyncRunRecord): void {
    if (selectedRun.detailsPruned) {
        section.createDiv({
            cls: "vaultdav-log-notice-box",
            text: "Detailed events for this older run were compacted to stay within storage limits. Summary totals remain complete."
        });
        return;
    }
    const omittedEvents: number = toSafeCount(selectedRun.omittedEvents);
    if (omittedEvents > 0) {
        section.createDiv({
            cls: "vaultdav-log-notice-box",
            text: `${omittedEvents} additional event${omittedEvents === 1 ? "" : "s"} omitted to stay within history limits.`
        });
        return;
    }
    if (selectedRun.status === "failed") {
        section.createDiv({
            cls: "vaultdav-log-empty",
            text: "Synchronization failed before any detailed events were recorded."
        });
        return;
    }
    if (selectedRun.status === "cancelled") {
        section.createDiv({
            cls: "vaultdav-log-empty",
            text: "Synchronization was cancelled before any changes completed."
        });
        return;
    }
    section.createDiv({
        cls: "vaultdav-log-empty",
        text: "No changes were needed during this sync."
    });
}

function renderEventConflictDetail(
    row: HTMLElement,
    event: SyncLogEvent,
    options: RunDetailsPanelOptions
): HTMLButtonElement | null {
    const resText: string | null =
        event.resolution !== undefined ? getConflictResolutionLabel(event.resolution) : null;
    const hasConflictCopy: boolean =
        event.conflictCopyPath !== undefined && event.conflictCopyPath !== "";
    if (resText === null && !hasConflictCopy) {
        return null;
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
        return renderEventPath(detail, event.conflictCopyPath, canOpenCopy, options.onOpenPath);
    }
    return null;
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
): HTMLButtonElement | null {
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
        return pathBtn;
    }
    container.createSpan({ cls: "vaultdav-log-path-text", text: displayPath });
    return null;
}

function renderEventRow(
    container: DocumentFragment | HTMLElement,
    event: SyncLogEvent,
    options: RunDetailsPanelOptions
): HTMLButtonElement | null {
    const row: HTMLElement = container.createDiv({ cls: "vaultdav-log-event-row" });
    const header: HTMLElement = row.createDiv({ cls: "vaultdav-log-event-header" });
    header.createSpan({
        cls: `vaultdav-log-badge ${getEventKindBadgeClass(event.kind)}`,
        text: getEventKindLabel(event.kind)
    });

    let pathButton: HTMLButtonElement | null = null;
    if (event.path !== undefined && event.path !== "") {
        const canOpen: boolean =
            event.isDirectory !== true &&
            event.kind !== "create_local_dir" &&
            event.kind !== "create_remote_dir" &&
            event.kind !== "delete_local" &&
            event.kind !== "delete_remote" &&
            options.isOpenableVaultPath(event.path);
        pathButton = renderEventPath(header, event.path, canOpen, options.onOpenPath);
    }
    if (event.size !== undefined) {
        header.createSpan({ cls: "vaultdav-log-size", text: util.formatByteSize(event.size) });
    }

    const conflictButton: HTMLButtonElement | null = renderEventConflictDetail(row, event, options);
    if (
        event.kind === "rename_local" &&
        event.oldPath !== undefined &&
        event.oldPath !== ""
    ) {
        row.createDiv({
            cls: "vaultdav-log-event-detail",
            text: `From: ${redactSensitiveText(event.oldPath)}`
        });
    }
    if (event.message !== undefined && event.message !== "") {
        row.createDiv({
            cls: "vaultdav-log-event-message",
            text: redactSensitiveText(event.message)
        });
    }
    return pathButton ?? conflictButton;
}

function renderRunDetailsMeta(section: HTMLElement, selectedRun: SyncRunRecord): void {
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

    const collapsedCount: number = toSafeCount(selectedRun.collapsedCount);
    if (collapsedCount > 1 && selectedRun.firstCollapsedAt !== undefined) {
        section.createDiv({
            cls: "vaultdav-log-notice-box",
            text: `${collapsedCount} consecutive no-op checks folded (${formatTimestamp(selectedRun.firstCollapsedAt)} to ${formatTimestamp(selectedRun.finishedAt)}).`
        });
    }
}
