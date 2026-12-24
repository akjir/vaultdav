import type { App, WorkspaceLeaf } from "obsidian";
import { log } from "../log";
import { SYNC_LOG_VIEW_TYPE, SyncLogView } from "./sync_log_view";

export interface SyncLogWorkspaceHost {
    app: App;
    getLifecycleVersion: () => number;
    isUnloaded: () => boolean;
}

export class SyncLogWorkspaceController {
    private readonly host: SyncLogWorkspaceHost;
    private pendingOpenPromise: Promise<void> | null = null;

    public constructor(host: SyncLogWorkspaceHost) {
        this.host = host;
    }

    private forEachSyncLogView(visitor: (view: SyncLogView) => void): void {
        if (
            this.host.app.workspace === undefined ||
            this.host.app.workspace === null ||
            typeof this.host.app.workspace.getLeavesOfType !== "function"
        ) {
            return;
        }
        const leaves: WorkspaceLeaf[] =
            this.host.app.workspace.getLeavesOfType(SYNC_LOG_VIEW_TYPE);
        for (const leaf of leaves) {
            if (leaf.view instanceof SyncLogView) {
                visitor(leaf.view);
            }
        }
    }

    private isStale(openVersion: number): boolean {
        return (
            this.host.isUnloaded() ||
            this.host.getLifecycleVersion() !== openVersion
        );
    }

    public openSyncLogView(): Promise<void> {
        if (
            this.host.isUnloaded() ||
            this.host.app.workspace === undefined ||
            this.host.app.workspace === null ||
            typeof this.host.app.workspace.getLeavesOfType !== "function"
        ) {
            return Promise.resolve();
        }
        if (this.pendingOpenPromise !== null) {
            return this.pendingOpenPromise;
        }
        const openPromise: Promise<void> = this.runOpenSyncLogView().finally(
            (): void => {
                if (this.pendingOpenPromise === openPromise) {
                    this.pendingOpenPromise = null;
                }
            }
        );
        this.pendingOpenPromise = openPromise;
        return openPromise;
    }

    public refreshSyncLogViews(toolbarOnly: boolean = false): void {
        this.forEachSyncLogView((view: SyncLogView): void => {
            if (toolbarOnly) {
                view.refreshSyncStatus();
            } else {
                view.refresh();
            }
        });
    }

    public reset(): void {
        this.pendingOpenPromise = null;
    }

    public resetSyncLogViewsAfterClear(): void {
        this.forEachSyncLogView((view: SyncLogView): void => {
            view.resetForHistoryClear();
        });
    }

    private async runOpenSyncLogView(): Promise<void> {
        const openVersion: number = this.host.getLifecycleVersion();
        try {
            const existingLeaves: WorkspaceLeaf[] =
                this.host.app.workspace.getLeavesOfType(SYNC_LOG_VIEW_TYPE);
            let leaf: WorkspaceLeaf | null = existingLeaves[0] ?? null;
            if (leaf === null) {
                const rightLeaf: WorkspaceLeaf | null =
                    typeof this.host.app.workspace.getRightLeaf === "function"
                        ? this.host.app.workspace.getRightLeaf(false)
                        : null;
                leaf =
                    rightLeaf ??
                    (typeof this.host.app.workspace.getLeaf === "function"
                        ? this.host.app.workspace.getLeaf(true)
                        : null);
                if (leaf === null) {
                    return;
                }
                await leaf.setViewState({
                    active: true,
                    type: SYNC_LOG_VIEW_TYPE
                });
                if (this.isStale(openVersion)) {
                    return;
                }
            }
            if (typeof this.host.app.workspace.revealLeaf === "function") {
                await this.host.app.workspace.revealLeaf(leaf);
            }
        } catch (err: unknown) {
            if (this.isStale(openVersion)) {
                return;
            }
            log.warn("Failed to open sync log view:", err);
        }
    }
}
