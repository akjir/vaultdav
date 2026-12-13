import {
    type App,
    type FileManager,
    type Stat,
    type TAbstractFile,
    TFile,
    TFolder
} from "obsidian";
import { log } from "../log";
import type {
    ActiveConflictItem,
    ConflictModalContext,
    ConflictResolutionDecision
} from "../types";
import { resolveConflictModal } from "../ui/conflict_modal";
import { collectActiveConflicts } from "../ui/sync_log_view";
import { util } from "../utilities";
import { MAX_DIFF_TEXT_BYTES } from "./diff";

export interface ActiveConflictHost {
    app: App;
    getFileManager: () => FileManager | null;
    getLifecycleVersion: () => number;
    isSyncing: () => boolean;
    isUnloaded: () => boolean;
    refreshSyncLogViews: (toolbarOnly: boolean) => void;
}

interface ActiveConflictAttemptResult {
    needsRefresh: boolean;
    outcome: ActiveConflictResolutionOutcome;
}

interface ActiveConflictLoaded {
    conflictContent: ArrayBuffer | undefined;
    conflictStat: Stat;
    localContent: ArrayBuffer | undefined;
    originalStat: Stat | null;
}

type ActiveConflictReadResult =
    | (ActiveConflictLoaded & { ok: true })
    | {
          attempt: ActiveConflictAttemptResult;
          ok: false;
      };

type ActiveConflictResolutionOutcome =
    | "aborted"
    | "cancelled"
    | "error"
    | "missing"
    | "resolved"
    | "skipped";

type LazyConflictContentResult =
    | { content: ArrayBuffer; ok: true }
    | { attempt: ActiveConflictAttemptResult; ok: false };

function hasOriginalStatChanged(
    initialStat: Stat | null,
    currentStat: Stat | null
): boolean {
    if (initialStat === null) {
        return currentStat !== null;
    }
    if (currentStat === null) {
        return true;
    }
    return (
        currentStat.mtime !== initialStat.mtime ||
        currentStat.size !== initialStat.size
    );
}

function isFolderLikeAbstractFile(candidate: TAbstractFile): boolean {
    return (
        candidate instanceof TFolder ||
        ("children" in candidate &&
            Array.isArray((candidate as { children?: unknown }).children)) ||
        typeof (candidate as { isRoot?: unknown }).isRoot === "function"
    );
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
    return signal?.aborted === true;
}

function normalizeConflictMtime(mtime: number | undefined): number {
    return mtime !== undefined && Number.isFinite(mtime) && mtime > 0
        ? Math.floor(mtime)
        : 0;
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
        switch (decision.choice) {
            case "keep_both":
                return { needsRefresh: false, outcome: "cancelled" };
            case "keep_local": {
                const keepLocalGuard: ActiveConflictAttemptResult | null =
                    await this.guardOriginalBeforeKeepLocal(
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
                        await this.readLazyConflictContent(
                            normalizedConflict,
                            signal
                        );
                    if (!lazyRead.ok) {
                        return lazyRead.attempt;
                    }
                    contentToWrite = lazyRead.content;
                }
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
                break;
            default: {
                const exhaustive: never = decision.choice;
                return exhaustive;
            }
        }

        if (contentToWrite !== null) {
            const writeResult: ActiveConflictAttemptResult | null =
                await this.writeResolvedOriginal(
                    normalizedOriginal,
                    contentToWrite,
                    loaded.originalStat,
                    signal
                );
            if (writeResult !== null) {
                return writeResult;
            }
        }

        try {
            await this.trashResolvedConflictCopy(
                normalizedConflict,
                configDir,
                signal
            );
        } catch (err: unknown) {
            if (isSignalAborted(signal) || this.host.isUnloaded()) {
                return { needsRefresh: false, outcome: "aborted" };
            }
            if (contentToWrite !== null) {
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
        if (isSignalAborted(signal) || this.host.isUnloaded()) {
            return { needsRefresh: false, outcome: "aborted" };
        }

        if (notifyOnResolve) {
            log.notify("Conflict resolved.");
        }
        return { needsRefresh: true, outcome: "resolved" };
    }

    private async guardOriginalBeforeKeepLocal(
        initialOriginalStat: Stat | null,
        normalizedOriginal: string,
        signal: AbortSignal
    ): Promise<ActiveConflictAttemptResult | null> {
        if (initialOriginalStat === null) {
            return null;
        }
        try {
            const stillPresent: boolean =
                await this.verifyOriginalExistsForKeepLocal(normalizedOriginal);
            if (isSignalAborted(signal) || this.host.isUnloaded()) {
                return { needsRefresh: false, outcome: "aborted" };
            }
            if (!stillPresent) {
                log.warn(
                    "Aborted conflict resolution because original file no longer exists:",
                    normalizedOriginal
                );
                log.notify(
                    "Original file no longer exists; conflict resolution aborted."
                );
                return { needsRefresh: true, outcome: "error" };
            }
            return null;
        } catch (err: unknown) {
            if (isSignalAborted(signal) || this.host.isUnloaded()) {
                return { needsRefresh: false, outcome: "aborted" };
            }
            log.warn("Failed to verify original conflict target:", err);
            log.notify("Failed to apply conflict resolution.");
            return { needsRefresh: true, outcome: "error" };
        }
    }

    public isResolvingConflictState(): boolean {
        return this.resolvingConflict;
    }

    private async readActiveConflictPair(
        normalizedOriginal: string,
        normalizedConflict: string,
        signal: AbortSignal
    ): Promise<ActiveConflictReadResult> {
        try {
            const conflictStat: Stat | null =
                (await this.host.app.vault.adapter.stat(normalizedConflict)) ??
                null;
            if (isSignalAborted(signal) || this.host.isUnloaded()) {
                return {
                    attempt: { needsRefresh: false, outcome: "aborted" },
                    ok: false
                };
            }
            const originalStat: Stat | null =
                (await this.host.app.vault.adapter.stat(normalizedOriginal)) ??
                null;
            if (isSignalAborted(signal) || this.host.isUnloaded()) {
                return {
                    attempt: { needsRefresh: false, outcome: "aborted" },
                    ok: false
                };
            }
            if (conflictStat === null) {
                log.notify("Conflict copy no longer exists.");
                return {
                    attempt: { needsRefresh: true, outcome: "missing" },
                    ok: false
                };
            }
            if (
                conflictStat.type !== "file" ||
                (originalStat !== null && originalStat.type !== "file")
            ) {
                log.notify("Conflict target must be a file.");
                return {
                    attempt: { needsRefresh: false, outcome: "skipped" },
                    ok: false
                };
            }
            const hasInvalidConflictSize: boolean =
                !Number.isFinite(conflictStat.size) || conflictStat.size < 0;
            const hasInvalidOriginalSize: boolean =
                originalStat !== null &&
                (!Number.isFinite(originalStat.size) || originalStat.size < 0);
            if (hasInvalidConflictSize || hasInvalidOriginalSize) {
                log.notify("Failed to read conflict files.");
                return {
                    attempt: { needsRefresh: false, outcome: "error" },
                    ok: false
                };
            }
            if (
                conflictStat.size > util.MAX_FILE_SIZE_BYTES ||
                (originalStat !== null &&
                    originalStat.size > util.MAX_FILE_SIZE_BYTES)
            ) {
                log.notify(
                    "Conflict file exceeds the 50 MB resolution limit."
                );
                return {
                    attempt: { needsRefresh: false, outcome: "skipped" },
                    ok: false
                };
            }
            const isOversizedForDiff: boolean =
                conflictStat.size > MAX_DIFF_TEXT_BYTES ||
                (originalStat !== null &&
                    originalStat.size > MAX_DIFF_TEXT_BYTES);
            if (isOversizedForDiff) {
                return {
                    conflictContent: undefined,
                    conflictStat,
                    localContent: undefined,
                    ok: true,
                    originalStat
                };
            }
            const conflictContent: ArrayBuffer =
                await this.host.app.vault.adapter.readBinary(
                    normalizedConflict
                );
            if (isSignalAborted(signal) || this.host.isUnloaded()) {
                return {
                    attempt: { needsRefresh: false, outcome: "aborted" },
                    ok: false
                };
            }
            const localContent: ArrayBuffer =
                originalStat !== null
                    ? await this.host.app.vault.adapter.readBinary(
                          normalizedOriginal
                      )
                    : new ArrayBuffer(0);
            if (isSignalAborted(signal) || this.host.isUnloaded()) {
                return {
                    attempt: { needsRefresh: false, outcome: "aborted" },
                    ok: false
                };
            }
            if (
                localContent.byteLength > util.MAX_FILE_SIZE_BYTES ||
                conflictContent.byteLength > util.MAX_FILE_SIZE_BYTES
            ) {
                log.notify(
                    "Conflict file exceeds the 50 MB resolution limit."
                );
                return {
                    attempt: { needsRefresh: false, outcome: "skipped" },
                    ok: false
                };
            }
            return {
                conflictContent,
                conflictStat,
                localContent,
                ok: true,
                originalStat
            };
        } catch (err: unknown) {
            if (isSignalAborted(signal) || this.host.isUnloaded()) {
                return {
                    attempt: { needsRefresh: false, outcome: "aborted" },
                    ok: false
                };
            }
            log.warn("Failed to read conflict files:", err);
            log.notify("Failed to read conflict files.");
            return {
                attempt: { needsRefresh: false, outcome: "error" },
                ok: false
            };
        }
    }

    private async readLazyConflictContent(
        normalizedConflict: string,
        signal: AbortSignal
    ): Promise<LazyConflictContentResult> {
        try {
            const freshStat: Stat | null =
                typeof this.host.app.vault.adapter.stat === "function"
                    ? ((await this.host.app.vault.adapter.stat(
                          normalizedConflict
                      )) ?? null)
                    : null;
            if (isSignalAborted(signal) || this.host.isUnloaded()) {
                return {
                    attempt: { needsRefresh: false, outcome: "aborted" },
                    ok: false
                };
            }
            if (freshStat === null) {
                log.notify("Conflict copy no longer exists.");
                return {
                    attempt: { needsRefresh: true, outcome: "missing" },
                    ok: false
                };
            }
            if (freshStat.type !== "file") {
                log.notify("Conflict target must be a file.");
                return {
                    attempt: { needsRefresh: false, outcome: "skipped" },
                    ok: false
                };
            }
            if (!Number.isFinite(freshStat.size) || freshStat.size < 0) {
                log.notify("Failed to read conflict files.");
                return {
                    attempt: { needsRefresh: false, outcome: "error" },
                    ok: false
                };
            }
            if (freshStat.size > util.MAX_FILE_SIZE_BYTES) {
                log.notify(
                    "Conflict file exceeds the 50 MB resolution limit."
                );
                return {
                    attempt: { needsRefresh: false, outcome: "skipped" },
                    ok: false
                };
            }
            const content: ArrayBuffer =
                await this.host.app.vault.adapter.readBinary(
                    normalizedConflict
                );
            if (isSignalAborted(signal) || this.host.isUnloaded()) {
                return {
                    attempt: { needsRefresh: false, outcome: "aborted" },
                    ok: false
                };
            }
            if (content.byteLength > util.MAX_FILE_SIZE_BYTES) {
                log.notify(
                    "Conflict file exceeds the 50 MB resolution limit."
                );
                return {
                    attempt: { needsRefresh: false, outcome: "skipped" },
                    ok: false
                };
            }
            return { content, ok: true };
        } catch (err: unknown) {
            if (isSignalAborted(signal) || this.host.isUnloaded()) {
                return {
                    attempt: { needsRefresh: false, outcome: "aborted" },
                    ok: false
                };
            }
            log.warn("Failed to read conflict files:", err);
            log.notify("Failed to read conflict files.");
            return {
                attempt: { needsRefresh: true, outcome: "error" },
                ok: false
            };
        }
    }

    public resetOnLoad(): void {
        this.activeConflictAbortController = null;
        this.resolvingConflict = false;
    }

    public async resolveActiveConflict(
        item: ActiveConflictItem
    ): Promise<boolean> {
        if (this.host.isUnloaded()) {
            return false;
        }
        if (this.host.isSyncing()) {
            log.notify(
                "Wait for synchronization to finish before resolving conflicts."
            );
            return false;
        }
        if (this.resolvingConflict) {
            log.notify("Conflict resolution is already in progress.");
            return false;
        }

        const sessionVersion: number = this.host.getLifecycleVersion();
        this.resolvingConflict = true;
        let needsFullRefresh: boolean = false;
        try {
            this.host.refreshSyncLogViews(true);
            const attempt: ActiveConflictAttemptResult =
                await this.resolveActiveConflictItem(item, true);
            needsFullRefresh = attempt.needsRefresh;
            return attempt.outcome === "resolved";
        } catch (err: unknown) {
            if (
                !this.host.isUnloaded() &&
                this.host.getLifecycleVersion() === sessionVersion
            ) {
                log.warn("Failed to resolve active conflict:", err);
                log.notify("Failed to apply conflict resolution.");
            }
            return false;
        } finally {
            if (this.host.getLifecycleVersion() === sessionVersion) {
                this.resolvingConflict = false;
                if (!this.host.isUnloaded()) {
                    this.host.refreshSyncLogViews(!needsFullRefresh);
                }
            }
        }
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
                await this.readActiveConflictPair(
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
        if (this.host.isUnloaded()) {
            return;
        }
        if (this.host.isSyncing()) {
            log.notify(
                "Wait for synchronization to finish before resolving conflicts."
            );
            return;
        }
        if (this.resolvingConflict) {
            log.notify("Conflict resolution is already in progress.");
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

        const sessionVersion: number = this.host.getLifecycleVersion();
        this.resolvingConflict = true;
        let needsFullRefresh: boolean = false;
        let resolvedCount: number = 0;
        try {
            this.host.refreshSyncLogViews(true);
            for (const item of conflicts) {
                if (
                    this.host.isUnloaded() ||
                    this.host.isSyncing() ||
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
        } catch (err: unknown) {
            if (
                !this.host.isUnloaded() &&
                this.host.getLifecycleVersion() === sessionVersion
            ) {
                log.warn("Failed to resolve active conflicts:", err);
                log.notify("Failed to apply conflict resolution.");
            }
        } finally {
            if (this.host.getLifecycleVersion() === sessionVersion) {
                this.resolvingConflict = false;
                if (!this.host.isUnloaded()) {
                    this.host.refreshSyncLogViews(!needsFullRefresh);
                }
                if (!this.host.isUnloaded() && resolvedCount > 0) {
                    log.notify(
                        `Resolved ${resolvedCount} ${resolvedCount === 1 ? "conflict copy" : "conflict copies"}.`
                    );
                }
            }
        }
    }

    private resolveIndexedConflictFile(
        normalizedPath: string,
        configDir: string
    ): TFile | null {
        const fileManager: FileManager | null = this.host.getFileManager();
        if (
            typeof fileManager?.trashFile !== "function" ||
            typeof this.host.app.vault.getAbstractFileByPath !== "function"
        ) {
            return null;
        }
        const candidate: TAbstractFile | null =
            this.host.app.vault.getAbstractFileByPath(normalizedPath);
        if (candidate === null) {
            return null;
        }
        if (isFolderLikeAbstractFile(candidate)) {
            throw new Error(
                `Conflict copy delete refused because target is a directory: ${normalizedPath}`
            );
        }
        if (!(candidate instanceof TFile)) {
            throw new Error(
                `Conflict copy delete refused because indexed target is not a file: ${normalizedPath}`
            );
        }
        const candidatePath: string = util.normalizeVaultPath(candidate.path);
        if (
            candidatePath !== normalizedPath ||
            util.isExcludedPath(candidatePath, configDir)
        ) {
            throw new Error(
                `Conflict copy delete refused because indexed file failed identity check: ${normalizedPath}`
            );
        }
        return candidate;
    }

    private async trashResolvedConflictCopy(
        normalizedPath: string,
        configDir: string,
        signal?: AbortSignal
    ): Promise<void> {
        const safePath: string = util.normalizeVaultPath(normalizedPath);
        if (
            safePath === "" ||
            safePath !== normalizedPath ||
            util.isExcludedPath(safePath, configDir)
        ) {
            throw new Error(
                `Conflict copy delete refused on invalid or excluded path: ${normalizedPath}`
            );
        }
        const exists: boolean =
            await this.host.app.vault.adapter.exists(safePath);
        if (!exists || this.host.isUnloaded() || isSignalAborted(signal)) {
            return;
        }
        if (typeof this.host.app.vault.adapter.stat === "function") {
            const targetStat: Stat | null =
                (await this.host.app.vault.adapter.stat(safePath)) ?? null;
            if (this.host.isUnloaded() || isSignalAborted(signal)) {
                return;
            }
            if (targetStat === null) {
                return;
            }
            if (targetStat.type !== "file") {
                throw new Error(
                    `Conflict copy delete refused because target is not a file: ${safePath}`
                );
            }
        }
        const indexedFile: TFile | null = this.resolveIndexedConflictFile(
            safePath,
            configDir
        );
        const fileManager: FileManager | null = this.host.getFileManager();
        if (
            indexedFile !== null &&
            typeof fileManager?.trashFile === "function"
        ) {
            await fileManager.trashFile(indexedFile);
            return;
        }
        if (typeof this.host.app.vault.adapter.trashLocal === "function") {
            await this.host.app.vault.adapter.trashLocal(safePath);
            return;
        }
        await this.host.app.vault.adapter.remove(safePath);
    }

    private async verifyOriginalExistsForKeepLocal(
        normalizedOriginal: string
    ): Promise<boolean> {
        if (typeof this.host.app.vault.adapter.stat === "function") {
            const currentStat: Stat | null =
                (await this.host.app.vault.adapter.stat(normalizedOriginal)) ??
                null;
            return currentStat !== null && currentStat.type === "file";
        }
        return await this.host.app.vault.adapter.exists(normalizedOriginal);
    }

    private async writeResolvedOriginal(
        normalizedOriginal: string,
        contentToWrite: ArrayBuffer,
        initialOriginalStat: Stat | null,
        signal: AbortSignal
    ): Promise<ActiveConflictAttemptResult | null> {
        try {
            if (typeof this.host.app.vault.adapter.stat === "function") {
                const targetStat: Stat | null =
                    (await this.host.app.vault.adapter.stat(
                        normalizedOriginal
                    )) ?? null;
                if (isSignalAborted(signal) || this.host.isUnloaded()) {
                    return { needsRefresh: false, outcome: "aborted" };
                }
                if (targetStat !== null && targetStat.type !== "file") {
                    throw new Error(
                        `Conflict target is not a file: ${normalizedOriginal}`
                    );
                }
                if (hasOriginalStatChanged(initialOriginalStat, targetStat)) {
                    log.warn(
                        "Aborted conflict resolution because original file changed while modal was open:",
                        normalizedOriginal
                    );
                    log.notify(
                        "Original file changed while modal was open; conflict resolution aborted."
                    );
                    return { needsRefresh: true, outcome: "error" };
                }
            }
            await this.host.app.vault.adapter.writeBinary(
                normalizedOriginal,
                contentToWrite
            );
        } catch (err: unknown) {
            if (isSignalAborted(signal) || this.host.isUnloaded()) {
                return { needsRefresh: false, outcome: "aborted" };
            }
            log.warn("Failed to apply conflict resolution:", err);
            log.notify("Failed to apply conflict resolution.");
            return { needsRefresh: true, outcome: "error" };
        }
        if (isSignalAborted(signal) || this.host.isUnloaded()) {
            return { needsRefresh: false, outcome: "aborted" };
        }
        return null;
    }
}
