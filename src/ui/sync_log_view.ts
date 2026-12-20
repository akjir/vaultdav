import {
    Component,
    ItemView,
    type TAbstractFile,
    type TFile,
    type WorkspaceLeaf
} from "obsidian";
import { log } from "../log";
import type VaultDavPlugin from "../main";
import type { ActiveConflictItem, SyncRunRecord } from "../types";
import { util } from "../utilities";
import { renderRunDetails, type RunDetailsRefs } from "./sync_log_details_panel";
import {
    formatRunSummaryMarkdown,
    MAX_MARKDOWN_CONFLICTS,
    MAX_MARKDOWN_EVENTS
} from "./sync_log_markdown";
import {
    buildRunSearchHaystack,
    buildSummaryPills,
    calculateTotalTransferBytes,
    collectActiveConflicts,
    CONFLICT_MARKER_REGEX,
    CONFLICT_PAGE_SIZE,
    EVENT_PAGE_SIZE,
    formatDateGroupLabel,
    formatDuration,
    formatTimeOfDay,
    getCompactRunSummaryText,
    isVaultFileHandle,
    matchesEventFilter,
    matchesRunFilter,
    normalizeVisibleVaultPath,
    resolveRunTransferBytes,
    RUN_PAGE_SIZE,
    type SummaryPillSpec,
    SYNC_LOG_VIEW_TYPE,
    type SyncLogFilter,
    type SyncRunFilter,
    type TransferByteTotals
} from "./sync_log_model";
import {
    createRunHistorySection,
    createToolbar,
    renderActiveConflictsSection,
    renderRunFilterBar,
    renderRunList,
    type RunHistorySectionRefs,
    type RunListLayoutState,
    type ToolbarFocusTarget,
    type ToolbarRefs,
    type ToolbarState,
    updateToolbar
} from "./sync_log_panels";
import {
    type ChipButtonEntry,
    clearElement,
    formatTimestamp,
    type InputSelectionSnapshot,
    restoreInputFocusAndSelection,
    updateChipButtonStates
} from "./ui_utils";

export {
    buildSummaryPills,
    calculateTotalTransferBytes,
    collectActiveConflicts,
    CONFLICT_PAGE_SIZE,
    EVENT_PAGE_SIZE,
    formatDateGroupLabel,
    formatDuration,
    formatRunSummaryMarkdown,
    formatTimeOfDay,
    formatTimestamp,
    getCompactRunSummaryText,
    matchesEventFilter,
    matchesRunFilter,
    MAX_MARKDOWN_CONFLICTS,
    MAX_MARKDOWN_EVENTS,
    resolveRunTransferBytes,
    RUN_PAGE_SIZE,
    type SummaryPillSpec,
    SYNC_LOG_VIEW_TYPE,
    type SyncLogFilter,
    type SyncRunFilter,
    type TransferByteTotals
};

interface SearchFocusSnapshot extends InputSelectionSnapshot {
    target: "event" | "run";
}

const CONFLICT_REFRESH_DEBOUNCE_MS: number = 250;
const LINKTEXT_META_REGEX: RegExp = /[#|[\]]/;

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
    private lastLatestRunId: string | null = null;
    private lifecycleVersion: number = 0;
    private readonly plugin: VaultDavPlugin;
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

    public constructor(leaf: WorkspaceLeaf, plugin: VaultDavPlugin) {
        super(leaf);
        this.plugin = plugin;
    }

    private applyWorkspaceGridRunClasses(layoutState: RunListLayoutState): void {
        if (this.workspaceGridEl !== null) {
            this.workspaceGridEl.classList.toggle("is-has-runs", layoutState.hasRuns);
            this.workspaceGridEl.classList.toggle("is-has-multi-runs", layoutState.hasMultiRuns);
        }
    }

    private captureSearchFocusState(): SearchFocusSnapshot | null {
        if (typeof activeDocument === "undefined" || activeDocument.activeElement === null) {
            return null;
        }
        const activeEl: Element = activeDocument.activeElement;
        const runSearchEl: HTMLInputElement | null = this.runHistoryRefs?.runSearchInputEl ?? null;
        if (runSearchEl !== null && activeEl === runSearchEl) {
            return {
                selectionEnd: runSearchEl.selectionEnd,
                selectionStart: runSearchEl.selectionStart,
                target: "run"
            };
        }
        if (this.eventSearchInputEl !== null && activeEl === this.eventSearchInputEl) {
            return {
                selectionEnd: this.eventSearchInputEl.selectionEnd,
                selectionStart: this.eventSearchInputEl.selectionStart,
                target: "event"
            };
        }
        return null;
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

    private getActiveConflicts(): ActiveConflictItem[] {
        if (typeof this.app.vault.getFiles !== "function") {
            return [];
        }
        return collectActiveConflicts(this.app.vault.getFiles(), this.getConfigDir());
    }

    private getConfigDir(): string {
        return typeof this.app.vault?.configDir === "string" ? this.app.vault.configDir : "";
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

    private getSelectedRun(runs: ReadonlyArray<SyncRunRecord>): SyncRunRecord | null {
        if (runs.length === 0) {
            return null;
        }
        if (this.selectedRunId !== null) {
            const matched: SyncRunRecord | undefined = runs.find(
                (run: SyncRunRecord) => run.id === this.selectedRunId
            );
            if (matched !== undefined) {
                return matched;
            }
        }
        return runs[0] ?? null;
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
        if (this.isClearingHistory || !this.isViewOpen) {
            return;
        }
        const clearVersion: number = this.lifecycleVersion;
        this.isClearingHistory = true;
        this.syncToolbarState();
        try {
            await this.plugin.clearSyncHistory();
        } catch (err: unknown) {
            log.warn("Failed to clear sync history:", err);
            log.notify("Failed to clear sync history.");
            if (this.isViewOpen && this.lifecycleVersion === clearVersion) {
                this.isClearingHistory = false;
                this.confirmingClear = false;
                this.syncToolbarState();
            }
            return;
        }
        if (!this.isViewOpen || this.lifecycleVersion !== clearVersion) {
            return;
        }
        if (this.isClearingHistory) {
            this.resetForHistoryClear();
        }
        log.notify("Sync history cleared.");
    }

    private async handleCopySummary(
        run: SyncRunRecord | null,
        activeConflicts: ReadonlyArray<ActiveConflictItem>
    ): Promise<void> {
        const text: string = formatRunSummaryMarkdown(
            run,
            activeConflicts,
            this.getConfigDir(),
            util.sanitizeConfigSyncOptions(this.plugin?.settings)
        );
        if (
            typeof navigator !== "undefined" &&
            navigator.clipboard !== undefined &&
            typeof navigator.clipboard.writeText === "function"
        ) {
            try {
                await navigator.clipboard.writeText(text);
                log.notify("Sync summary copied to clipboard.");
                return;
            } catch (err: unknown) {
                log.warn("Failed to copy sync summary to clipboard:", err);
            }
        }
        log.notify("Clipboard is unavailable on this device.");
    }

    private async handleOpenVaultPath(path: string): Promise<void> {
        const normalized: string | null = normalizeVisibleVaultPath(path, this.getConfigDir());
        if (normalized === null) {
            return;
        }
        const file: TFile | null = this.resolveVaultFile(normalized);
        if (file === null) {
            log.notify("File no longer exists in vault.");
            return;
        }
        try {
            if (this.app.workspace === undefined) {
                return;
            }
            if (typeof this.app.workspace.getLeaf === "function") {
                const leaf: WorkspaceLeaf | null = this.app.workspace.getLeaf(false);
                if (leaf !== null && typeof leaf.openFile === "function") {
                    await leaf.openFile(file);
                    return;
                }
            }
            if (typeof this.app.workspace.openLinkText === "function") {
                if (LINKTEXT_META_REGEX.test(normalized)) {
                    log.notify("Cannot open file path safely in this workspace.");
                    return;
                }
                await this.app.workspace.openLinkText(normalized, "", false);
            }
        } catch (err: unknown) {
            log.warn("Failed to open vault file:", err);
            log.notify("Failed to open file in vault.");
        }
    }

    private async handlePreviewSync(): Promise<void> {
        if (typeof this.plugin.previewSync !== "function") {
            return;
        }
        try {
            await this.plugin.previewSync();
        } catch (err: unknown) {
            log.warn("Failed to preview sync changes:", err);
        }
    }

    private async handleResolveConflict(item: ActiveConflictItem): Promise<void> {
        if (typeof this.plugin.resolveActiveConflict !== "function") {
            return;
        }
        try {
            await this.plugin.resolveActiveConflict(item);
        } catch (err: unknown) {
            log.warn("Failed to resolve active conflict:", err);
        }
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
        this.activeEventFilter = "all";
        this.eventSearchQuery = "";
        this.visibleEventLimit = EVENT_PAGE_SIZE;
        const nextBtn: HTMLButtonElement | undefined = this.runButtonMap.get(runId);
        if (nextBtn !== undefined) {
            nextBtn.classList.add("is-selected");
            nextBtn.setAttribute("aria-pressed", "true");
        }
        this.renderDetailsSection();
    }

    private async handleTriggerSync(): Promise<void> {
        try {
            await this.plugin.triggerSync("manual");
        } catch (err: unknown) {
            log.warn("Failed to trigger manual sync:", err);
        }
    }

    private handleVaultConflictEvent(file: TAbstractFile, oldPath?: string): void {
        if (!this.isViewOpen || !this.hasLoadedInitialHistory) {
            return;
        }
        if (!this.isTrackedConflictPath(file?.path) && !this.isTrackedConflictPath(oldPath)) {
            return;
        }
        this.scheduleActiveConflictsRefresh();
    }

    private isConflictResolutionDisabled(): boolean {
        return (
            this.plugin.isSyncing ||
            this.isPreviewingSync() ||
            (typeof this.plugin.isResolvingConflictState === "function" &&
                this.plugin.isResolvingConflictState())
        );
    }

    private isOpenableVaultPath(path: string): boolean {
        return normalizeVisibleVaultPath(path, this.getConfigDir()) !== null;
    }

    private isPreviewingSync(): boolean {
        return (
            typeof this.plugin.isPreviewingSyncState === "function" &&
            this.plugin.isPreviewingSyncState()
        );
    }

    private isTrackedConflictPath(candidatePath: unknown): boolean {
        if (
            typeof candidatePath !== "string" ||
            candidatePath === "" ||
            !CONFLICT_MARKER_REGEX.test(candidatePath)
        ) {
            return false;
        }
        const configDir: string = this.getConfigDir();
        const normalized: string | null = normalizeVisibleVaultPath(candidatePath, configDir);
        if (normalized === null) {
            return false;
        }
        const parsed: { originalPath: string; timestampUtc: string } | null =
            util.parseConflictCopyPath(normalized);
        return parsed !== null && !util.isExcludedPath(parsed.originalPath, configDir);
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
        this.isViewOpen = true;
        this.hasLoadedInitialHistory = false;
        this.lifecycleVersion += 1;
        const openVersion: number = this.lifecycleVersion;
        this.contentEl.classList.add("vaultdav-log");
        try {
            await this.plugin.loadSyncHistory();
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
        if (
            this.vaultEventsComponent !== null ||
            this.app.vault === undefined ||
            this.app.vault === null ||
            typeof this.app.vault.on !== "function"
        ) {
            return;
        }
        const child: Component = new Component();
        child.load();
        this.addChild(child);
        this.vaultEventsComponent = child;
        child.registerEvent(
            this.app.vault.on("create", (file: TAbstractFile): void => {
                this.handleVaultConflictEvent(file);
            })
        );
        child.registerEvent(
            this.app.vault.on("delete", (file: TAbstractFile): void => {
                this.handleVaultConflictEvent(file);
            })
        );
        child.registerEvent(
            this.app.vault.on("rename", (file: TAbstractFile, oldPath: string): void => {
                this.handleVaultConflictEvent(file, oldPath);
            })
        );
    }

    private render(): void {
        const container: HTMLElement = this.contentEl;
        const savedSearchFocus: SearchFocusSnapshot | null = this.captureSearchFocusState();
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
        this.activeConflictsCache = this.getActiveConflicts();
        this.runSearchHaystacks.clear();
        if (runs.length === 0) {
            this.confirmingClear = false;
        }

        const newestRun: SyncRunRecord | undefined = runs[0];
        const newestRunId: string | null = newestRun?.id ?? null;
        const queryLower: string = this.runSearchQuery.trim().toLowerCase();
        if (
            newestRun !== undefined &&
            newestRunId !== null &&
            this.lastLatestRunId !== null &&
            newestRunId !== this.lastLatestRunId &&
            this.selectedRunId === this.lastLatestRunId &&
            matchesRunFilter(
                newestRun,
                this.activeRunFilter,
                queryLower,
                queryLower !== "" ? this.getRunSearchHaystack(newestRun) : undefined
            )
        ) {
            this.selectedRunId = newestRunId;
            this.activeEventFilter = "all";
            this.eventSearchQuery = "";
            this.visibleEventLimit = EVENT_PAGE_SIZE;
        }
        this.lastLatestRunId = newestRunId;

        this.renderToolbarSection(container);
        this.activeConflictsEl = container.createDiv({ cls: "vaultdav-log-section" });
        this.renderActiveConflictsPanel(savedConflictListScrollTop);

        if (runs.length === 0) {
            const emptySection: HTMLElement = container.createDiv({ cls: "vaultdav-log-section" });
            emptySection.createDiv({ cls: "vaultdav-log-section-title", text: "Sync history" });
            emptySection.createDiv({ cls: "vaultdav-log-empty", text: "No sync runs recorded yet." });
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
        this.updateRunListView(false, savedRunListScrollTop, initialEventsScrollTop);
        if (savedSearchFocus !== null) {
            const targetInput: HTMLInputElement | null =
                savedSearchFocus.target === "run"
                    ? (this.runHistoryRefs?.runSearchInputEl ?? null)
                    : this.eventSearchInputEl;
            restoreInputFocusAndSelection(targetInput, savedSearchFocus);
        }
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
                    void this.handleOpenVaultPath(path);
                },
                onResolveConflict: (item: ActiveConflictItem): void => {
                    void this.handleResolveConflict(item);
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
        const selectedRun: SyncRunRecord | null = this.getSelectedRun(this.filteredRunsCache);
        const detailsRefs: RunDetailsRefs = renderRunDetails(this.detailsSectionEl, selectedRun, {
            getActiveFilter: (): SyncLogFilter => this.activeEventFilter,
            getSearchQuery: (): string => this.eventSearchQuery,
            getVisibleEventLimit: (): number => this.visibleEventLimit,
            initialEventsScrollTop,
            isOpenableVaultPath: (path: string): boolean => this.isOpenableVaultPath(path),
            onCopySummary: (run: SyncRunRecord): void => {
                void this.handleCopySummary(run, this.activeConflictsCache);
            },
            onFilterChange: (filter: SyncLogFilter): void => {
                this.activeEventFilter = filter;
                this.visibleEventLimit = EVENT_PAGE_SIZE;
            },
            onOpenPath: (path: string): void => {
                void this.handleOpenVaultPath(path);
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
                void this.handlePreviewSync();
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
                void this.handleTriggerSync();
            }
        });
        this.syncToolbarState();
    }

    public resetForHistoryClear(): void {
        this.isClearingHistory = false;
        this.confirmingClear = false;
        this.selectedRunId = null;
        this.lastLatestRunId = null;
        this.activeRunFilter = "all";
        this.runSearchQuery = "";
        this.activeEventFilter = "all";
        this.eventSearchQuery = "";
        this.visibleConflictLimit = CONFLICT_PAGE_SIZE;
        this.visibleEventLimit = EVENT_PAGE_SIZE;
        this.visibleRunLimit = RUN_PAGE_SIZE;
        if (this.isViewOpen && this.hasLoadedInitialHistory) {
            this.render();
        }
    }

    private resolveVaultFile(normalized: string): TFile | null {
        const configDir: string = this.getConfigDir();
        if (util.isExcludedPath(normalized, configDir)) {
            return null;
        }
        let candidate: TAbstractFile | null = null;
        if (typeof this.app.vault.getFileByPath === "function") {
            candidate = this.app.vault.getFileByPath(normalized);
        } else if (typeof this.app.vault.getAbstractFileByPath === "function") {
            candidate = this.app.vault.getAbstractFileByPath(normalized);
        } else {
            return null;
        }
        if (!isVaultFileHandle(candidate)) {
            return null;
        }
        const candidateNormalized: string = util.normalizeVaultPath(candidate.path);
        if (
            candidateNormalized === "" ||
            candidateNormalized !== normalized ||
            util.isExcludedPath(candidateNormalized, configDir)
        ) {
            return null;
        }
        return candidate;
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
            this.activeConflictsCache = this.getActiveConflicts();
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
        initialEventsScrollTop?: number
    ): void {
        const queryLower: string = this.runSearchQuery.trim().toLowerCase();
        this.filteredRunsCache = this.runsCache.filter((run: SyncRunRecord): boolean =>
            matchesRunFilter(
                run,
                this.activeRunFilter,
                queryLower,
                queryLower !== "" ? this.getRunSearchHaystack(run) : undefined
            )
        );

        const prevSelectedId: string | null = this.selectedRunId;
        if (this.filteredRunsCache.length === 0) {
            this.selectedRunId = null;
        } else if (resetScroll) {
            const visibleSlice: SyncRunRecord[] = this.filteredRunsCache.slice(
                0,
                this.visibleRunLimit
            );
            const stillVisible: boolean =
                this.selectedRunId !== null &&
                visibleSlice.some((run: SyncRunRecord) => run.id === this.selectedRunId);
            if (!stillVisible) {
                this.selectedRunId = this.filteredRunsCache[0]?.id ?? null;
            }
        } else {
            const matched: SyncRunRecord | null = this.getSelectedRun(this.filteredRunsCache);
            this.selectedRunId = matched?.id ?? null;
        }

        if (this.selectedRunId !== prevSelectedId) {
            this.activeEventFilter = "all";
            this.eventSearchQuery = "";
            this.visibleEventLimit = EVENT_PAGE_SIZE;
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
