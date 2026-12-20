import { log } from "../log";
import type {
    ActiveConflictItem,
    ConflictModalContext,
    ConflictResolutionDecision
} from "../types";
import { resolveConflictModal } from "../ui/conflict_modal";
import { collectActiveConflicts } from "../ui/sync_log_model";
import { util } from "../utilities";
import {
    type ActiveConflictAttemptResult,
    type ActiveConflictHost,
    type ActiveConflictLoaded,
    type ActiveConflictReadResult,
    type ConflictStatExpectation,
    guardOriginalBeforeKeepLocal,
    type LazyConflictContentResult,
    normalizeConflictMtime,
    readActiveConflictPair,
    readLazyConflictContent,
    type TrashConflictCopyOutcome,
    trashResolvedConflictCopy,
    writeResolvedOriginal
} from "./active_conflict_io";
import { isSignalAborted } from "./engine_helpers";

export type { ActiveConflictHost };

interface ResolutionSessionOutcome<T> {
    needsFullRefresh: boolean;
    value: T;
}

export class ActiveConflictResolver {
    private activeConflictAbortController: AbortController | null = null;
    private readonly host: ActiveConflictHost;
    private resolvingConflict: boolean = false;

    public constructor(host: ActiveConflictHost) {
        this.host = host;
    }

    public abortActiveResolution(): void {
        if (this.activeConflictAbortController !== null) {
            const controller: AbortController =
                this.activeConflictAbortController;
            this.activeConflictAbortController = null;
            if (!controller.signal.aborted) {
                controller.abort();
            }
        }
        this.resolvingConflict = false;
    }

    private async applyActiveConflictDecision(
        decision: ConflictResolutionDecision,
        loaded: ActiveConflictLoaded,
        normalizedOriginal: string,
        normalizedConflict: string,
        configDir: string,
        signal: AbortSignal,
        notifyOnResolve: boolean
    ): Promise<ActiveConflictAttemptResult> {
        if (isSignalAborted(signal) || this.host.isUnloaded()) {
            return { needsRefresh: false, outcome: "aborted" };
        }
        let contentToWrite: ArrayBuffer | null = null;
        let verifyConflictBeforeWrite: ConflictStatExpectation | null = null;
        switch (decision.choice) {
            case "keep_both":
                return { needsRefresh: false, outcome: "cancelled" };
            case "keep_local": {
                const keepLocalGuard: ActiveConflictAttemptResult | null =
                    await guardOriginalBeforeKeepLocal(
                        this.host,
                        loaded.originalStat,
                        normalizedOriginal,
                        signal
                    );
                if (keepLocalGuard !== null) {
                    return keepLocalGuard;
                }
                break;
            }
            case "keep_remote": {
                if (loaded.conflictContent !== undefined) {
                    contentToWrite = loaded.conflictContent;
                } else {
                    const lazyRead: LazyConflictContentResult =
                        await readLazyConflictContent(
                            this.host,
                            normalizedConflict,
                            loaded.conflictStat,
                            signal
                        );
                    if (!lazyRead.ok) {
                        return lazyRead.attempt;
                    }
                    contentToWrite = lazyRead.content;
                }
                verifyConflictBeforeWrite = {
                    initialStat: loaded.conflictStat,
                    path: normalizedConflict
                };
                break;
            }
            case "merge":
                if (
                    !(decision.mergedContent instanceof ArrayBuffer) ||
                    decision.mergedContent.byteLength > util.MAX_FILE_SIZE_BYTES
                ) {
                    log.warn(
                        "Conflict merge content is invalid or exceeds maximum size."
                    );
                    log.notify("Failed to apply conflict resolution.");
                    return { needsRefresh: false, outcome: "error" };
                }
                contentToWrite = decision.mergedContent;
                verifyConflictBeforeWrite = {
                    initialStat: loaded.conflictStat,
                    path: normalizedConflict
                };
                break;
            default: {
                const exhaustive: never = decision.choice;
                return exhaustive;
            }
        }

        if (contentToWrite !== null) {
            const writeResult: ActiveConflictAttemptResult | null =
                await writeResolvedOriginal(
                    this.host,
                    normalizedOriginal,
                    contentToWrite,
                    loaded.originalStat,
                    verifyConflictBeforeWrite,
                    signal
                );
            if (writeResult !== null) {
                return writeResult;
            }
        }

        const trashError: ActiveConflictAttemptResult | null =
            await this.removeResolvedConflictCopy(
                normalizedConflict,
                configDir,
                loaded.conflictStat,
                contentToWrite !== null,
                signal
            );
        if (trashError !== null) {
            return trashError;
        }
        if (isSignalAborted(signal) || this.host.isUnloaded()) {
            return { needsRefresh: false, outcome: "aborted" };
        }

        if (notifyOnResolve) {
            log.notify("Conflict resolved.");
        }
        return { needsRefresh: true, outcome: "resolved" };
    }

    private canStartResolution(): boolean {
        if (this.host.isUnloaded()) {
            return false;
        }
        if (this.host.isSyncing()) {
            log.notify(
                "Wait for synchronization to finish before resolving conflicts."
            );
            return false;
        }
        if (this.host.isPreviewingSync?.() === true) {
            log.notify("Close the sync preview before resolving conflicts.");
            return false;
        }
        if (this.host.isResettingSyncIndex?.() === true) {
            log.notify("Local sync index reset is in progress.");
            return false;
        }
        if (this.resolvingConflict) {
            log.notify("Conflict resolution is already in progress.");
            return false;
        }
        return true;
    }

    public isResolvingConflictState(): boolean {
        return this.resolvingConflict;
    }

    private async removeResolvedConflictCopy(
        normalizedConflict: string,
        configDir: string,
        initialConflictStat: ActiveConflictLoaded["conflictStat"],
        originalWasUpdated: boolean,
        signal: AbortSignal
    ): Promise<ActiveConflictAttemptResult | null> {
        try {
            const trashOutcome: TrashConflictCopyOutcome =
                await trashResolvedConflictCopy(
                    this.host,
                    normalizedConflict,
                    configDir,
                    initialConflictStat,
                    signal
                );
            if (trashOutcome === "aborted") {
                return { needsRefresh: false, outcome: "aborted" };
            }
            if (trashOutcome === "changed") {
                if (originalWasUpdated) {
                    log.warn(
                        "Updated original file, but kept conflict copy because it changed during resolution:",
                        normalizedConflict
                    );
                    log.notify(
                        "Updated original file, but kept the conflict copy because it changed."
                    );
                } else {
                    log.warn(
                        "Aborted conflict resolution because conflict copy changed while modal was open:",
                        normalizedConflict
                    );
                    log.notify(
                        "Conflict copy changed while modal was open; conflict resolution aborted."
                    );
                }
                return { needsRefresh: true, outcome: "error" };
            }
            return null;
        } catch (err: unknown) {
            if (isSignalAborted(signal) || this.host.isUnloaded()) {
                return { needsRefresh: false, outcome: "aborted" };
            }
            if (originalWasUpdated) {
                log.warn(
                    "Updated original file, but could not remove conflict copy:",
                    err
                );
                log.notify(
                    "Updated original file, but could not remove the conflict copy."
                );
            } else {
                log.warn("Failed to apply conflict resolution:", err);
                log.notify("Failed to apply conflict resolution.");
            }
            return { needsRefresh: true, outcome: "error" };
        }
    }

    public resetOnLoad(): void {
        this.abortActiveResolution();
    }

    public async resolveActiveConflict(
        item: ActiveConflictItem
    ): Promise<boolean> {
        if (!this.canStartResolution()) {
            return false;
        }
        return await this.runResolutionSession<boolean>(
            false,
            "Failed to resolve active conflict:",
            async (): Promise<ResolutionSessionOutcome<boolean>> => {
                const attempt: ActiveConflictAttemptResult =
                    await this.resolveActiveConflictItem(item, true);
                return {
                    needsFullRefresh: attempt.needsRefresh,
                    value: attempt.outcome === "resolved"
                };
            }
        );
    }

    private async resolveActiveConflictItem(
        item: ActiveConflictItem,
        notifyOnResolve: boolean
    ): Promise<ActiveConflictAttemptResult> {
        if (this.host.isUnloaded()) {
            return { needsRefresh: false, outcome: "aborted" };
        }
        if (this.host.isSyncing()) {
            log.notify(
                "Wait for synchronization to finish before resolving conflicts."
            );
            return { needsRefresh: false, outcome: "skipped" };
        }
        if (this.host.isPreviewingSync?.() === true) {
            log.notify("Close the sync preview before resolving conflicts.");
            return { needsRefresh: false, outcome: "skipped" };
        }
        if (this.host.isResettingSyncIndex?.() === true) {
            log.notify("Local sync index reset is in progress.");
            return { needsRefresh: false, outcome: "skipped" };
        }

        const controller: AbortController = new AbortController();
        this.activeConflictAbortController = controller;
        try {
            const configDir: string = this.host.app.vault.configDir;
            const normalizedOriginal: string =
                typeof item.originalPath === "string"
                    ? util.normalizeVaultPath(item.originalPath)
                    : "";
            const normalizedConflict: string =
                typeof item.conflictPath === "string"
                    ? util.normalizeVaultPath(item.conflictPath)
                    : "";
            const parsed: { originalPath: string; timestampUtc: string } | null =
                normalizedConflict !== ""
                    ? util.parseConflictCopyPath(normalizedConflict)
                    : null;
            if (
                normalizedOriginal === "" ||
                normalizedConflict === "" ||
                normalizedOriginal === normalizedConflict ||
                util.isExcludedPath(normalizedOriginal, configDir) ||
                util.isExcludedPath(normalizedConflict, configDir) ||
                parsed === null ||
                parsed.originalPath !== normalizedOriginal
            ) {
                log.notify(
                    "Cannot resolve conflict for an invalid or excluded file path."
                );
                return { needsRefresh: false, outcome: "skipped" };
            }

            const loaded: ActiveConflictReadResult =
                await readActiveConflictPair(
                    this.host,
                    normalizedOriginal,
                    normalizedConflict,
                    controller.signal
                );
            if (!loaded.ok) {
                return loaded.attempt;
            }

            const context: ConflictModalContext = {
                keepBothLabel: "Cancel",
                keepLocalLabel:
                    loaded.originalStat !== null
                        ? "Keep original"
                        : "Delete conflict copy",
                keepRemoteLabel: "Keep conflict copy",
                localContent: loaded.localContent,
                localLabel:
                    loaded.originalStat !== null
                        ? "Original file"
                        : "Original file (missing)",
                localMtime: normalizeConflictMtime(loaded.originalStat?.mtime),
                localSize:
                    loaded.localContent !== undefined
                        ? loaded.localContent.byteLength
                        : (loaded.originalStat?.size ?? 0),
                path: normalizedOriginal,
                remoteContent: loaded.conflictContent,
                remoteLabel: "Conflict copy",
                remoteMtime: normalizeConflictMtime(loaded.conflictStat.mtime),
                remoteSize:
                    loaded.conflictContent !== undefined
                        ? loaded.conflictContent.byteLength
                        : loaded.conflictStat.size,
                title: "Resolve conflict"
            };
            const decision: ConflictResolutionDecision =
                await resolveConflictModal(
                    this.host.app,
                    context,
                    controller.signal
                );
            if (isSignalAborted(controller.signal) || this.host.isUnloaded()) {
                return { needsRefresh: false, outcome: "aborted" };
            }

            return await this.applyActiveConflictDecision(
                decision,
                loaded,
                normalizedOriginal,
                normalizedConflict,
                configDir,
                controller.signal,
                notifyOnResolve
            );
        } finally {
            if (this.activeConflictAbortController === controller) {
                this.activeConflictAbortController = null;
            }
        }
    }

    public async resolveActiveConflicts(): Promise<void> {
        if (!this.canStartResolution()) {
            return;
        }
        let conflicts: ActiveConflictItem[] = [];
        try {
            conflicts =
                typeof this.host.app.vault.getFiles === "function"
                    ? collectActiveConflicts(
                          this.host.app.vault.getFiles(),
                          this.host.app.vault.configDir
                      )
                    : [];
        } catch (err: unknown) {
            if (!this.host.isUnloaded()) {
                log.warn("Failed to collect active conflicts:", err);
                log.notify("Failed to apply conflict resolution.");
            }
            return;
        }
        if (conflicts.length === 0) {
            log.notify("No active conflict copies found.");
            return;
        }

        let resolvedCount: number = 0;
        await this.runResolutionSession<void>(
            undefined,
            "Failed to resolve active conflicts:",
            async (
                sessionVersion: number
            ): Promise<ResolutionSessionOutcome<void>> => {
                let needsFullRefresh: boolean = false;
                for (const item of conflicts) {
                    if (
                        this.host.isUnloaded() ||
                        this.host.isSyncing() ||
                        this.host.isPreviewingSync?.() === true ||
                        this.host.isResettingSyncIndex?.() === true ||
                        this.host.getLifecycleVersion() !== sessionVersion
                    ) {
                        break;
                    }
                    const attempt: ActiveConflictAttemptResult =
                        await this.resolveActiveConflictItem(item, false);
                    if (attempt.needsRefresh) {
                        needsFullRefresh = true;
                    }
                    if (attempt.outcome === "resolved") {
                        resolvedCount += 1;
                    } else if (
                        attempt.outcome === "cancelled" ||
                        attempt.outcome === "aborted"
                    ) {
                        break;
                    }
                }
                return { needsFullRefresh, value: undefined };
            },
            (): void => {
                if (resolvedCount > 0) {
                    log.notify(
                        `Resolved ${resolvedCount} ${resolvedCount === 1 ? "conflict copy" : "conflict copies"}.`
                    );
                }
            }
        );
    }

    private async runResolutionSession<T>(
        fallback: T,
        errorLogMessage: string,
        execute: (
            sessionVersion: number
        ) => Promise<ResolutionSessionOutcome<T>>,
        onAfterRefresh?: () => void
    ): Promise<T> {
        const sessionVersion: number = this.host.getLifecycleVersion();
        this.resolvingConflict = true;
        let needsFullRefresh: boolean = false;
        try {
            this.host.refreshSyncLogViews(true);
            const outcome: ResolutionSessionOutcome<T> =
                await execute(sessionVersion);
            needsFullRefresh = outcome.needsFullRefresh;
            return outcome.value;
        } catch (err: unknown) {
            if (
                !this.host.isUnloaded() &&
                this.host.getLifecycleVersion() === sessionVersion
            ) {
                log.warn(errorLogMessage, err);
                log.notify("Failed to apply conflict resolution.");
            }
            return fallback;
        } finally {
            if (this.host.getLifecycleVersion() === sessionVersion) {
                this.resolvingConflict = false;
                if (!this.host.isUnloaded()) {
                    this.host.refreshSyncLogViews(!needsFullRefresh);
                    onAfterRefresh?.();
                }
            }
        }
    }
}
