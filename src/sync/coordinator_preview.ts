import type { App } from "obsidian";
import { log, redactSensitiveText } from "../log";
import type {
    ActiveCredentialsResult,
    AutoConfigFailureState
} from "../settings_store";
import {
    isSyncCancelledError,
    type SyncPreviewSummary,
    type SyncResult
} from "../types";
import { openSyncPreviewModal } from "../ui/preview_modal";
import type { SyncEngine } from "./engine";

export interface CoordinatorPreviewHost {
    app: App;
    createSyncEngine: (
        appPassword: string,
        allowInteractiveModals: boolean
    ) => SyncEngine;
    getLifecycleVersion: () => number;
    isResettingSyncIndex: () => boolean;
    isResolvingConflict: () => boolean;
    isSyncing: () => boolean;
    isUnloaded: () => boolean;
    notifyConfigFailure: (failureState: AutoConfigFailureState) => void;
    refreshSyncLogViews: (toolbarOnly: boolean) => void;
    reportProgress: (message: string) => void;
    resolveActiveCredentials: () => ActiveCredentialsResult;
    triggerManualSync: () => Promise<SyncResult | null>;
}

export class SyncPreviewRunner {
    private activePreviewController: AbortController | null = null;
    private readonly host: CoordinatorPreviewHost;
    private isPreviewingSync: boolean = false;

    public constructor(host: CoordinatorPreviewHost) {
        this.host = host;
    }

    public abortPreview(): void {
        if (this.activePreviewController !== null) {
            const previewController: AbortController =
                this.activePreviewController;
            this.activePreviewController = null;
            if (!previewController.signal.aborted) {
                previewController.abort();
            }
        }
        this.isPreviewingSync = false;
    }

    public isPreviewingSyncState(): boolean {
        return this.isPreviewingSync;
    }

    private isStale(version: number): boolean {
        return (
            this.host.isUnloaded() ||
            this.host.getLifecycleVersion() !== version
        );
    }

    public async previewSync(): Promise<SyncPreviewSummary | null> {
        if (this.host.isUnloaded()) {
            return null;
        }
        if (this.host.isSyncing()) {
            log.notify(
                "Wait for synchronization to finish before previewing changes."
            );
            return null;
        }
        if (this.host.isResolvingConflict()) {
            log.notify(
                "Finish resolving conflicts before previewing changes."
            );
            return null;
        }
        if (this.host.isResettingSyncIndex()) {
            log.notify("Local sync index reset is in progress.");
            return null;
        }
        if (this.isPreviewingSync || this.activePreviewController !== null) {
            log.notify("Sync preview is already in progress.");
            return null;
        }
        const creds: ActiveCredentialsResult =
            this.host.resolveActiveCredentials();
        if (creds.failureState !== null) {
            this.host.notifyConfigFailure(creds.failureState);
            return null;
        }

        const previewVersion: number = this.host.getLifecycleVersion();
        const controller: AbortController = new AbortController();
        this.activePreviewController = controller;
        this.isPreviewingSync = true;

        let summary: SyncPreviewSummary | null = null;
        let shouldApply: boolean = false;
        try {
            this.host.reportProgress("Previewing sync changes...");
            this.host.refreshSyncLogViews(true);
            const engine: SyncEngine = this.host.createSyncEngine(
                creds.appPassword,
                false
            );
            summary = await engine.previewSync(controller.signal);
            if (this.isStale(previewVersion) || controller.signal.aborted) {
                return null;
            }
            this.host.reportProgress("");
            shouldApply = await openSyncPreviewModal(
                this.host.app,
                summary,
                controller.signal
            );
        } catch (err: unknown) {
            if (
                this.isStale(previewVersion) ||
                controller.signal.aborted ||
                isSyncCancelledError(err)
            ) {
                return null;
            }
            const rawMsg: string =
                err instanceof Error ? err.message.trim() : String(err).trim();
            const safeMsg: string =
                rawMsg !== "" ? redactSensitiveText(rawMsg) : "";
            log.error("Sync preview failed:", err);
            if (safeMsg !== "") {
                log.notify(`Sync preview failed: ${safeMsg}`);
            } else {
                log.notify("Sync preview failed.");
            }
            return null;
        } finally {
            if (this.activePreviewController === controller) {
                this.activePreviewController = null;
            }
            if (this.host.getLifecycleVersion() === previewVersion) {
                this.isPreviewingSync = false;
                if (!this.host.isUnloaded()) {
                    this.host.reportProgress("");
                    this.host.refreshSyncLogViews(true);
                }
            }
        }
        if (
            summary === null ||
            this.isStale(previewVersion) ||
            controller.signal.aborted
        ) {
            return null;
        }
        if (shouldApply) {
            await this.host.triggerManualSync();
        }
        return summary;
    }
}
