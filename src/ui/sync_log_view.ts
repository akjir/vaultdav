import {
    type Component,
    ItemView,
    type TAbstractFile,
    type WorkspaceLeaf
} from "obsidian";
import { log } from "../log";
import type {
    ActiveConflictItem,
    SyncPreviewSummary,
    SyncResult,
    SyncRunOptions,
    SyncRunRecord,
    SyncRunTrigger,
    VaultDavSettings
} from "../types";
import { renderRunDetails, type RunDetailsRefs } from "./sync_log_details_panel";
import {
    buildRunSearchHaystack,
    CONFLICT_PAGE_SIZE,
    EVENT_PAGE_SIZE,
    findSelectedRun,
    matchesRunFilter,
    resolveNextSelectedRunId,
    RUN_PAGE_SIZE,
    shouldAutoFollowLatestRun,
    SYNC_LOG_VIEW_TYPE,
    type SyncLogFilter,
    type SyncRunFilter
} from "./sync_log_model";
import {
    captureSearchFocusSnapshot,
    createRunHistorySection,
    createToolbar,
    isToolbarClearConfirmFocused,
    renderActiveConflictsSection,
    renderEmptyHistorySection,
    renderRunFilterBar,
    renderRunList,
    restoreSearchFocusSnapshot,
    type RunHistorySectionRefs,
    type RunListLayoutState,
    type SearchFocusSnapshot,
    type ToolbarFocusTarget,
    type ToolbarRefs,
    type ToolbarState,
    updateToolbar
} from "./sync_log_panels";
import {
    copyRunSummaryToClipboard,
    createVaultConflictListenerComponent,
    getActiveVaultConflicts,
    isOpenableVaultPath,
    isTrackedConflictPath,
    openVaultPath
} from "./sync_log_vault";
import {
    type ChipButtonEntry,
    clearElement,
    updateChipButtonStates
} from "./ui_utils";

export {
    calculateTotalTransferBytes,
    formatDateGroupLabel,
    formatDuration,
    formatTimeOfDay
} from "./sync_log_format";
export { formatRunSummaryMarkdown } from "./sync_log_markdown";
export {
    collectActiveConflicts,
    CONFLICT_PAGE_SIZE,
    EVENT_PAGE_SIZE,
    matchesEventFilter,
    matchesRunFilter,
    RUN_PAGE_SIZE,
    SYNC_LOG_VIEW_TYPE
} from "./sync_log_model";
export { formatTimestamp } from "./ui_utils";

export interface SyncLogViewPluginHost {
    cancelActiveSync?: () => void;
    clearSyncHistory: () => Promise<void>;
    ensureSyncHistoryLoaded?: () => Promise<SyncRunRecord[] | void>;
    getSyncHistoryRuns: () => SyncRunRecord[];
    isAutoSyncPausedState?: () => boolean;
    isCancellingSync?: () => boolean;
    isPreviewingSyncState?: () => boolean;
    isResettingSyncIndexState?: () => boolean;
    isResolvingConflictState?: () => boolean;
    isSyncing: boolean;
    isUnloadedState?: () => boolean;
    loadSyncHistory: () => Promise<SyncRunRecord[]>;
    previewSync?: () => Promise<SyncPreviewSummary | null>;
    resolveActiveConflict?: (item: ActiveConflictItem) => Promise<boolean>;
    setAutoSyncPaused?: (paused: boolean) => void;
    settings?: VaultDavSettings;
    triggerSync: (
        trigger?: SyncRunTrigger,
        options?: SyncRunOptions
    ) => Promise<SyncResult | null>;
}

const CONFLICT_REFRESH_DEBOUNCE_MS: number = 250;

export class SyncLogView extends ItemView {
    private activeConflictsCache: ActiveConflictItem[] = [];
    private activeConflictsEl: HTMLElement | null = null;
    private activeEventFilter: SyncLogFilter = "all";
    private activeRunFilter: SyncRunFilter = "all";
    private confirmingClear: boolean = false;
    private conflictListEl: HTMLElement | null = null;
    private conflictRefreshTimerId: number | null = null;
    private conflictResolveButtons: HTMLButtonElement[] = [];
    private detailsSectionEl: HTMLElement | null = null;
    private eventSearchInputEl: HTMLInputElement | null = null;
    private eventSearchQuery: string = "";
    private eventsListEl: HTMLElement | null = null;
    private filteredRunsCache: SyncRunRecord[] = [];
    private hasLoadedInitialHistory: boolean = false;
    private hasRenderedDetails: boolean = false;
    private isClearingHistory: boolean = false;
    private isViewOpen: boolean = false;
    private lastLatestVisibleRunId: string | null = null;
    private lifecycleVersion: number = 0;
    private readonly plugin: SyncLogViewPluginHost;
    private renderedDetailsRunId: string | null = null;
    private readonly runButtonMap: Map<string, HTMLButtonElement> = new Map();
    private runFilterChipButtons: ChipButtonEntry<SyncRunFilter>[] = [];
    private runHistoryRefs: RunHistorySectionRefs | null = null;
    private runsCache: SyncRunRecord[] = [];
    private readonly runSearchHaystacks: Map<SyncRunRecord, string> = new Map();
    private runSearchQuery: string = "";
    private selectedRunId: string | null = null;
    private toolbarRefs: ToolbarRefs | null = null;
    private vaultEventsComponent: Component | null = null;
    private visibleConflictLimit: number = CONFLICT_PAGE_SIZE;
    private visibleEventLimit: number = EVENT_PAGE_SIZE;
    private visibleRunLimit: number = RUN_PAGE_SIZE;
    private workspaceGridEl: HTMLElement | null = null;

    public constructor(leaf: WorkspaceLeaf, plugin: SyncLogViewPluginHost) {
        super(leaf);
        this.plugin = plugin;
    }

    private applyWorkspaceGridRunClasses(layoutState: RunListLayoutState): void {
        if (this.workspaceGridEl !== null) {
            this.workspaceGridEl.classList.toggle("is-has-runs", layoutState.hasRuns);
            this.workspaceGridEl.classList.toggle("is-has-multi-runs", layoutState.hasMultiRuns);
        }
    }

    private clearConflictRefreshTimer(): void {
        if (this.conflictRefreshTimerId !== null) {
            window.clearTimeout(this.conflictRefreshTimerId);
            this.conflictRefreshTimerId = null;
        }
    }

    private clearDomReferences(): void {
        this.activeConflictsEl = null;
        this.conflictListEl = null;
        this.conflictResolveButtons = [];
        this.detailsSectionEl = null;
        this.eventSearchInputEl = null;
        this.eventsListEl = null;
        this.hasRenderedDetails = false;
        this.renderedDetailsRunId = null;
        this.runButtonMap.clear();
        this.runFilterChipButtons = [];
        this.runHistoryRefs = null;
        this.toolbarRefs = null;
        this.workspaceGridEl = null;
    }

    private filterRuns(queryLower: string): SyncRunRecord[] {
        const getHaystack: ((run: SyncRunRecord) => string) | undefined =
            queryLower !== ""
                ? (run: SyncRunRecord): string => this.getRunSearchHaystack(run)
                : undefined;
        return this.runsCache.filter((run: SyncRunRecord): boolean =>
            matchesRunFilter(run, this.activeRunFilter, queryLower, getHaystack)
        );
    }

    public getDisplayText(): string {
        return "Sync log";
    }

    public getIcon(): string {
        return "history";
    }

    private getRunSearchHaystack(run: SyncRunRecord): string {
        const cached: string | undefined = this.runSearchHaystacks.get(run);
        if (cached !== undefined) {
            return cached;
        }
        const built: string = buildRunSearchHaystack(run);
        this.runSearchHaystacks.set(run, built);
        return built;
    }

    private getToolbarState(): ToolbarState {
        return {
            confirmingClear: this.confirmingClear,
            hasHistory: this.runsCache.length > 0,
            isCancellingSync:
                typeof this.plugin.isCancellingSync === "function" &&
                this.plugin.isCancellingSync(),
            isClearingHistory: this.isClearingHistory,
            isPaused:
                typeof this.plugin.isAutoSyncPausedState === "function" &&
                this.plugin.isAutoSyncPausedState(),
            isPreviewing: this.isPreviewingSync(),
            isSyncDisabled: this.isConflictResolutionDisabled(),
            isSyncing: this.plugin.isSyncing
        };
    }

    public getViewType(): string {
        return SYNC_LOG_VIEW_TYPE;
    }

    private async handleClearHistory(): Promise<void> {
        if (
            this.isClearingHistory ||
            !this.isViewOpen ||
            this.plugin.isUnloadedState?.() === true
        ) {
            return;
        }
        const clearVersion: number = this.lifecycleVersion;
        this.isClearingHistory = true;
        this.syncToolbarState();
        try {
            await this.plugin.clearSyncHistory();
        } catch (err: unknown) {
            const isActiveView: boolean =
                this.isViewOpen && this.lifecycleVersion === clearVersion;
            if (this.plugin.isUnloadedState?.() === true) {
                if (isActiveView) {
                    this.isClearingHistory = false;
                    this.confirmingClear = false;
                }
                return;
            }
            log.warn("Failed to clear sync history:", err);
            log.notify("Failed to clear sync history.");
            if (isActiveView) {
                const focusTarget: ToolbarFocusTarget | undefined =
                    isToolbarClearConfirmFocused(this.toolbarRefs)
                        ? "clear_history"
                        : undefined;
                this.isClearingHistory = false;
                this.confirmingClear = false;
                this.syncToolbarState(focusTarget);
            }
            return;
        }
        if (!this.isViewOpen || this.lifecycleVersion !== clearVersion) {
            return;
        }
        if (this.plugin.isUnloadedState?.() === true) {
            this.isClearingHistory = false;
            this.confirmingClear = false;
            return;
        }
        if (this.isClearingHistory) {
            this.resetForHistoryClear();
        }
        log.notify("Sync history cleared.");
    }

    private handleSelectRun(runId: string): void {
        if (this.selectedRunId === runId) {
            return;
        }
        if (this.selectedRunId !== null) {
            const prevBtn: HTMLButtonElement | undefined = this.runButtonMap.get(this.selectedRunId);
            if (prevBtn !== undefined) {
                prevBtn.classList.remove("is-selected");
                prevBtn.setAttribute("aria-pressed", "false");
            }
        }
        this.selectedRunId = runId;
        this.resetEventInspectionState();
        const nextBtn: HTMLButtonElement | undefined = this.runButtonMap.get(runId);
        if (nextBtn !== undefined) {
            nextBtn.classList.add("is-selected");
            nextBtn.setAttribute("aria-pressed", "true");
        }
        this.renderDetailsSection();
    }

    private handleVaultConflictEvent(file: TAbstractFile, oldPath?: string): void {
        if (!this.isViewOpen || !this.hasLoadedInitialHistory) {
            return;
        }
        if (
            !isTrackedConflictPath(this.app, file?.path) &&
            !isTrackedConflictPath(this.app, oldPath)
        ) {
            return;
        }
        this.scheduleActiveConflictsRefresh();
    }

    private isConflictResolutionDisabled(): boolean {
        return (
            this.plugin.isSyncing ||
            this.isPreviewingSync() ||
            this.plugin.isResettingSyncIndexState?.() === true ||
            (typeof this.plugin.isResolvingConflictState === "function" &&
                this.plugin.isResolvingConflictState())
        );
    }

    private isPreviewingSync(): boolean {
        return (
            typeof this.plugin.isPreviewingSyncState === "function" &&
            this.plugin.isPreviewingSyncState()
        );
    }

    public async onClose(): Promise<void> {
        this.isViewOpen = false;
        this.hasLoadedInitialHistory = false;
        this.lifecycleVersion += 1;
        this.clearConflictRefreshTimer();
        if (this.vaultEventsComponent !== null) {
            const existing: Component = this.vaultEventsComponent;
            this.vaultEventsComponent = null;
            this.removeChild(existing);
        }
        this.confirmingClear = false;
        this.isClearingHistory = false;
        this.runsCache = [];
        this.runSearchHaystacks.clear();
        this.filteredRunsCache = [];
        this.activeConflictsCache = [];
        this.clearDomReferences();
        clearElement(this.contentEl);
        await Promise.resolve();
    }

    public async onOpen(): Promise<void> {
        this.clearConflictRefreshTimer();
        this.isViewOpen = true;
        this.hasLoadedInitialHistory = false;
        this.lifecycleVersion += 1;
        const openVersion: number = this.lifecycleVersion;
        this.contentEl.classList.add("vaultdav-log");
        try {
            await (this.plugin.ensureSyncHistoryLoaded !== undefined
                ? this.plugin.ensureSyncHistoryLoaded()
                : this.plugin.loadSyncHistory());
        } catch (err: unknown) {
            log.warn("Failed to load sync history:", err);
        }
        if (!this.isViewOpen || this.lifecycleVersion !== openVersion) {
            return;
        }
        this.hasLoadedInitialHistory = true;
        this.registerVaultConflictListeners();
        this.render();
    }

    public onunload(): void {
        this.isViewOpen = false;
        this.hasLoadedInitialHistory = false;
        this.lifecycleVersion += 1;
        this.vaultEventsComponent = null;
        this.clearConflictRefreshTimer();
    }

    public refresh(): void {
        if (!this.isViewOpen || !this.hasLoadedInitialHistory) {
            return;
        }
        this.render();
    }

    public refreshSyncStatus(): void {
        if (!this.isViewOpen || !this.hasLoadedInitialHistory) {
            return;
        }
        this.syncToolbarState();
        this.updateConflictResolveButtons();
    }

    private registerVaultConflictListeners(): void {
        if (this.vaultEventsComponent !== null) {
            return;
        }
        const child: Component | null = createVaultConflictListenerComponent(
            this.app,
            (file: TAbstractFile, oldPath?: string): void => {
                this.handleVaultConflictEvent(file, oldPath);
            },
            (): void => {
                this.clearConflictRefreshTimer();
            }
        );
        if (child === null) {
            return;
        }
        child.load();
        this.addChild(child);
        this.vaultEventsComponent = child;
    }

    private render(): void {
        const container: HTMLElement = this.contentEl;
        const savedSearchFocus: SearchFocusSnapshot | null = captureSearchFocusSnapshot(
            this.runHistoryRefs?.runSearchInputEl ?? null,
            this.eventSearchInputEl
        );
        const savedConflictListScrollTop: number = this.conflictListEl?.scrollTop ?? 0;
        const savedRunListScrollTop: number = this.runHistoryRefs?.runListEl.scrollTop ?? 0;
        const savedEventsScrollTop: number = this.eventsListEl?.scrollTop ?? 0;
        const savedContentScrollTop: number = container.scrollTop;
        const prevSelectedBeforeRender: string | null = this.selectedRunId;

        this.clearDomReferences();
        clearElement(container);
        container.classList.add("vaultdav-log");

        const runs: SyncRunRecord[] = this.plugin.getSyncHistoryRuns();
        this.runsCache = runs;
        this.activeConflictsCache = getActiveVaultConflicts(this.app);
        this.runSearchHaystacks.clear();
        if (runs.length === 0) {
            this.confirmingClear = false;
        }

        const queryLower: string = this.runSearchQuery.trim().toLowerCase();
        this.filteredRunsCache =
            runs.length > 0 ? this.filterRuns(queryLower) : [];
        const newestVisibleRunId: string | null =
            this.filteredRunsCache[0]?.id ?? null;
        if (
            newestVisibleRunId !== null &&
            shouldAutoFollowLatestRun({
                activeEventFilter: this.activeEventFilter,
                activeRunFilter: this.activeRunFilter,
                eventSearchQuery: this.eventSearchQuery,
                filteredRuns: this.filteredRunsCache,
                isEventSearchFocused: savedSearchFocus?.target === "event",
                lastLatestRunId: this.lastLatestVisibleRunId,
                lastLatestVisibleRunId: this.lastLatestVisibleRunId,
                queryLower,
                runs,
                selectedRunId: this.selectedRunId
            })
        ) {
            this.selectedRunId = newestVisibleRunId;
            this.resetEventInspectionState();
        }
        this.lastLatestVisibleRunId = newestVisibleRunId;

        this.renderToolbarSection(container);
        this.activeConflictsEl = container.createDiv({ cls: "vaultdav-log-section" });
        this.renderActiveConflictsPanel(savedConflictListScrollTop);

        if (runs.length === 0) {
            renderEmptyHistorySection(container);
            this.filteredRunsCache = [];
            this.selectedRunId = null;
            container.scrollTop = savedContentScrollTop;
            return;
        }

        const workspace: HTMLElement = container.createDiv({ cls: "vaultdav-log-workspace" });
        const workspaceGrid: HTMLElement = workspace.createDiv({ cls: "vaultdav-log-workspace-grid" });
        this.workspaceGridEl = workspaceGrid;
        this.runHistoryRefs = createRunHistorySection(
            workspaceGrid,
            this.runSearchQuery,
            (query: string): void => {
                this.runSearchQuery = query;
                this.visibleRunLimit = RUN_PAGE_SIZE;
                this.updateRunListView(true);
            }
        );
        this.runFilterChipButtons = renderRunFilterBar(
            this.runHistoryRefs.runFilterBarEl,
            this.runsCache,
            this.activeRunFilter,
            (filter: SyncRunFilter): void => {
                if (this.activeRunFilter === filter) {
                    return;
                }
                this.activeRunFilter = filter;
                this.visibleRunLimit = RUN_PAGE_SIZE;
                updateChipButtonStates(this.runFilterChipButtons, this.activeRunFilter);
                this.updateRunListView(true);
            }
        );
        this.detailsSectionEl = workspaceGrid.createDiv({
            cls: "vaultdav-log-section vaultdav-log-details-section"
        });

        const initialEventsScrollTop: number | undefined =
            this.selectedRunId !== null && this.selectedRunId === prevSelectedBeforeRender
                ? savedEventsScrollTop
                : undefined;
        this.updateRunListView(
            false,
            savedRunListScrollTop,
            initialEventsScrollTop,
            false
        );
        restoreSearchFocusSnapshot(
            savedSearchFocus,
            this.runHistoryRefs?.runSearchInputEl ?? null,
            this.eventSearchInputEl
        );
        container.scrollTop = savedContentScrollTop;
    }

    private renderActiveConflictsPanel(initialScrollTop?: number): void {
        if (this.activeConflictsEl === null) {
            return;
        }
        const preservedScrollTop: number = initialScrollTop ?? this.conflictListEl?.scrollTop ?? 0;
        this.conflictListEl = renderActiveConflictsSection(
            this.activeConflictsEl,
            this.activeConflictsCache,
            {
                getVisibleLimit: (): number => this.visibleConflictLimit,
                initialScrollTop: preservedScrollTop,
                isResolveDisabled: (): boolean => this.isConflictResolutionDisabled(),
                onOpenPath: (path: string): void => {
                    void openVaultPath(this.app, path);
                },
                onResolveConflict: (item: ActiveConflictItem): void => {
                    const resolveConflict = this.plugin.resolveActiveConflict;
                    if (typeof resolveConflict === "function") {
                        void this.runHostAction(
                            (): Promise<boolean> => resolveConflict.call(this.plugin, item),
                            "Failed to resolve active conflict:"
                        );
                    }
                },
                onShowMore: (): void => {
                    this.visibleConflictLimit += CONFLICT_PAGE_SIZE;
                },
                onUpdateResolveButtons: (buttons: HTMLButtonElement[]): void => {
                    this.conflictResolveButtons = buttons;
                }
            }
        );
    }

    private renderDetailsSection(initialEventsScrollTop?: number): void {
        if (this.detailsSectionEl === null) {
            return;
        }
        const selectedRun: SyncRunRecord | null = findSelectedRun(
            this.filteredRunsCache,
            this.selectedRunId
        );
        const detailsRefs: RunDetailsRefs = renderRunDetails(this.detailsSectionEl, selectedRun, {
            getActiveFilter: (): SyncLogFilter => this.activeEventFilter,
            getSearchQuery: (): string => this.eventSearchQuery,
            getVisibleEventLimit: (): number => this.visibleEventLimit,
            initialEventsScrollTop,
            isOpenableVaultPath: (path: string): boolean => isOpenableVaultPath(this.app, path),
            onCopySummary: (run: SyncRunRecord): void => {
                void copyRunSummaryToClipboard(
                    this.app,
                    run,
                    this.activeConflictsCache,
                    this.plugin?.settings
                );
            },
            onFilterChange: (filter: SyncLogFilter): void => {
                this.activeEventFilter = filter;
                this.visibleEventLimit = EVENT_PAGE_SIZE;
            },
            onOpenPath: (path: string): void => {
                void openVaultPath(this.app, path);
            },
            onSearchChange: (query: string): void => {
                this.eventSearchQuery = query;
                this.visibleEventLimit = EVENT_PAGE_SIZE;
            },
            onShowMoreEvents: (): void => {
                this.visibleEventLimit += EVENT_PAGE_SIZE;
            },
            onVisibleEventsChange: (visibleCount: number): void => {
                if (this.workspaceGridEl !== null) {
                    this.workspaceGridEl.classList.toggle("is-has-multi-events", visibleCount >= 2);
                }
            }
        });
        this.eventsListEl = detailsRefs.eventsListEl;
        this.eventSearchInputEl = detailsRefs.searchInputEl;
        this.hasRenderedDetails = true;
        this.renderedDetailsRunId = selectedRun?.id ?? null;
    }

    private renderHistoryList(preserveScroll: boolean, initialScrollTop?: number): void {
        if (this.runHistoryRefs === null) {
            return;
        }
        const layoutState: RunListLayoutState = renderRunList(this.runHistoryRefs, {
            filteredRuns: this.filteredRunsCache,
            getSelectedRunId: (): string | null => this.selectedRunId,
            getVisibleRunLimit: (): number => this.visibleRunLimit,
            initialScrollTop,
            onLayoutChange: (nextLayout: RunListLayoutState): void => {
                this.applyWorkspaceGridRunClasses(nextLayout);
            },
            onSelectRun: (runId: string): void => {
                this.handleSelectRun(runId);
            },
            onShowMoreRuns: (): void => {
                this.visibleRunLimit += RUN_PAGE_SIZE;
            },
            preserveScroll,
            runButtonMap: this.runButtonMap,
            totalRunsCount: this.runsCache.length
        });
        this.applyWorkspaceGridRunClasses(layoutState);
    }

    private renderToolbarSection(container: HTMLElement): void {
        const toolbarEl: HTMLElement = container.createDiv({ cls: "vaultdav-log-toolbar" });
        this.toolbarRefs = createToolbar(toolbarEl, {
            onCancelClear: (): void => {
                if (this.isClearingHistory) {
                    return;
                }
                this.confirmingClear = false;
                this.syncToolbarState("clear_history");
            },
            onCancelSync: (): void => {
                if (typeof this.plugin.cancelActiveSync === "function") {
                    this.plugin.cancelActiveSync();
                }
            },
            onConfirmClear: (): void => {
                void this.handleClearHistory();
            },
            onPreviewSync: (): void => {
                const previewSync = this.plugin.previewSync;
                if (typeof previewSync === "function") {
                    void this.runHostAction(
                        (): Promise<SyncPreviewSummary | null> => previewSync.call(this.plugin),
                        "Failed to preview sync changes:"
                    );
                }
            },
            onRefresh: (): void => {
                this.render();
            },
            onStartClear: (): void => {
                this.confirmingClear = true;
                this.syncToolbarState("cancel_clear");
            },
            onTogglePause: (): void => {
                if (typeof this.plugin.setAutoSyncPaused === "function") {
                    const isCurrentlyPaused: boolean =
                        typeof this.plugin.isAutoSyncPausedState === "function" &&
                        this.plugin.isAutoSyncPausedState();
                    this.plugin.setAutoSyncPaused(!isCurrentlyPaused);
                }
            },
            onTriggerSync: (): void => {
                void this.runHostAction(
                    (): Promise<SyncResult | null> => this.plugin.triggerSync("manual"),
                    "Failed to trigger manual sync:"
                );
            }
        });
        this.syncToolbarState();
    }

    private resetEventInspectionState(): void {
        this.activeEventFilter = "all";
        this.eventSearchQuery = "";
        this.visibleEventLimit = EVENT_PAGE_SIZE;
    }

    public resetForHistoryClear(): void {
        this.isClearingHistory = false;
        this.confirmingClear = false;
        this.selectedRunId = null;
        this.lastLatestVisibleRunId = null;
        this.activeRunFilter = "all";
        this.runSearchQuery = "";
        this.resetEventInspectionState();
        this.visibleConflictLimit = CONFLICT_PAGE_SIZE;
        this.visibleRunLimit = RUN_PAGE_SIZE;
        if (this.isViewOpen && this.hasLoadedInitialHistory) {
            this.render();
        }
    }

    private async runHostAction(
        action: () => Promise<unknown>,
        errorMessage: string
    ): Promise<void> {
        try {
            await action();
        } catch (err: unknown) {
            log.warn(errorMessage, err);
        }
    }

    private scheduleActiveConflictsRefresh(): void {
        this.clearConflictRefreshTimer();
        const scheduledVersion: number = this.lifecycleVersion;
        this.conflictRefreshTimerId = window.setTimeout((): void => {
            this.conflictRefreshTimerId = null;
            if (
                !this.isViewOpen ||
                !this.hasLoadedInitialHistory ||
                this.lifecycleVersion !== scheduledVersion
            ) {
                return;
            }
            this.activeConflictsCache = getActiveVaultConflicts(this.app);
            this.renderActiveConflictsPanel();
        }, CONFLICT_REFRESH_DEBOUNCE_MS);
    }

    private syncToolbarState(focusTarget?: ToolbarFocusTarget): void {
        if (this.toolbarRefs === null) {
            return;
        }
        updateToolbar(this.toolbarRefs, this.getToolbarState(), focusTarget);
    }

    private updateConflictResolveButtons(): void {
        const disabled: boolean = this.isConflictResolutionDisabled();
        for (const button of this.conflictResolveButtons) {
            button.disabled = disabled;
        }
    }

    private updateRunListView(
        resetScroll: boolean,
        initialRunListScrollTop?: number,
        initialEventsScrollTop?: number,
        recomputeFilter: boolean = true
    ): void {
        if (recomputeFilter) {
            const queryLower: string = this.runSearchQuery.trim().toLowerCase();
            this.filteredRunsCache = this.filterRuns(queryLower);
            this.lastLatestVisibleRunId = this.filteredRunsCache[0]?.id ?? null;
        }

        const prevSelectedId: string | null = this.selectedRunId;
        this.selectedRunId = resolveNextSelectedRunId(
            this.filteredRunsCache,
            this.selectedRunId,
            resetScroll,
            this.visibleRunLimit
        );
        if (this.selectedRunId !== prevSelectedId) {
            this.resetEventInspectionState();
        }

        this.renderHistoryList(!resetScroll, initialRunListScrollTop);

        const shouldSkipDetailsRebuild: boolean =
            resetScroll &&
            this.hasRenderedDetails &&
            this.selectedRunId === prevSelectedId &&
            this.renderedDetailsRunId === this.selectedRunId;
        if (!shouldSkipDetailsRebuild) {
            this.renderDetailsSection(
                this.selectedRunId === prevSelectedId ? initialEventsScrollTop : undefined
            );
        }
    }
}
