import {
    type App,
    type FileManager,
    type Stat,
    type TAbstractFile,
    TFile,
    TFolder
} from "obsidian";
import { log } from "../log";
import { util } from "../utilities";
import { MAX_DIFF_TEXT_BYTES } from "./diff";
import { isSignalAborted, statLocalPathSafe } from "./engine_helpers";

export interface ActiveConflictAttemptResult {
    needsRefresh: boolean;
    outcome: ActiveConflictResolutionOutcome;
}

export interface ActiveConflictHost {
    app: App;
    getFileManager: () => FileManager | null;
    getLifecycleVersion: () => number;
    isPreviewingSync?: () => boolean;
    isResettingSyncIndex?: () => boolean;
    isSyncing: () => boolean;
    isUnloaded: () => boolean;
    refreshSyncLogViews: (toolbarOnly: boolean) => void;
}

export interface ActiveConflictLoaded {
    conflictContent: ArrayBuffer | undefined;
    conflictStat: Stat;
    localContent: ArrayBuffer | undefined;
    originalStat: Stat | null;
}

export type ActiveConflictReadResult =
    | (ActiveConflictLoaded & { ok: true })
    | {
          attempt: ActiveConflictAttemptResult;
          ok: false;
      };

export type ActiveConflictResolutionOutcome =
    | "aborted"
    | "cancelled"
    | "error"
    | "missing"
    | "resolved"
    | "skipped";

export interface ConflictStatExpectation {
    readonly initialStat: Stat;
    readonly path: string;
}

export type LazyConflictContentResult =
    | { content: ArrayBuffer; ok: true }
    | { attempt: ActiveConflictAttemptResult; ok: false };

export type TrashConflictCopyOutcome = "aborted" | "changed" | "trashed";

export async function guardOriginalBeforeKeepLocal(
    host: ActiveConflictHost,
    initialOriginalStat: Stat | null,
    normalizedOriginal: string,
    signal: AbortSignal
): Promise<ActiveConflictAttemptResult | null> {
    if (initialOriginalStat === null) {
        return null;
    }
    try {
        const stillPresent: boolean = await verifyOriginalExistsForKeepLocal(
            host,
            normalizedOriginal
        );
        if (isAbortedOrUnloaded(host, signal)) {
            return createAbortedAttempt();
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
        if (isAbortedOrUnloaded(host, signal)) {
            return createAbortedAttempt();
        }
        log.warn("Failed to verify original conflict target:", err);
        log.notify("Failed to apply conflict resolution.");
        return { needsRefresh: true, outcome: "error" };
    }
}

export function normalizeConflictMtime(mtime: number | undefined): number {
    return mtime !== undefined && Number.isFinite(mtime) && mtime > 0
        ? Math.floor(mtime)
        : 0;
}

export async function readActiveConflictPair(
    host: ActiveConflictHost,
    normalizedOriginal: string,
    normalizedConflict: string,
    signal: AbortSignal
): Promise<ActiveConflictReadResult> {
    try {
        const conflictStat: Stat | null = await statLocalPathSafe(
            host.app.vault.adapter,
            normalizedConflict
        );
        if (isAbortedOrUnloaded(host, signal)) {
            return { attempt: createAbortedAttempt(), ok: false };
        }
        const originalStat: Stat | null = await statLocalPathSafe(
            host.app.vault.adapter,
            normalizedOriginal
        );
        if (isAbortedOrUnloaded(host, signal)) {
            return { attempt: createAbortedAttempt(), ok: false };
        }
        if (conflictStat === null) {
            log.notify("Conflict copy no longer exists.");
            return {
                attempt: { needsRefresh: true, outcome: "missing" },
                ok: false
            };
        }
        const statError: ActiveConflictAttemptResult | null =
            validateConflictFileStat(conflictStat) ??
            (originalStat !== null
                ? validateConflictFileStat(originalStat)
                : null);
        if (statError !== null) {
            return { attempt: statError, ok: false };
        }
        const isOversizedForDiff: boolean =
            conflictStat.size > MAX_DIFF_TEXT_BYTES ||
            (originalStat !== null && originalStat.size > MAX_DIFF_TEXT_BYTES);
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
            await host.app.vault.adapter.readBinary(normalizedConflict);
        if (isAbortedOrUnloaded(host, signal)) {
            return { attempt: createAbortedAttempt(), ok: false };
        }
        const localContent: ArrayBuffer =
            originalStat !== null
                ? await host.app.vault.adapter.readBinary(normalizedOriginal)
                : new ArrayBuffer(0);
        if (isAbortedOrUnloaded(host, signal)) {
            return { attempt: createAbortedAttempt(), ok: false };
        }
        const byteError: ActiveConflictAttemptResult | null =
            validateBinaryByteLength(
                Math.max(localContent.byteLength, conflictContent.byteLength)
            );
        if (byteError !== null) {
            return { attempt: byteError, ok: false };
        }
        return {
            conflictContent,
            conflictStat,
            localContent,
            ok: true,
            originalStat
        };
    } catch (err: unknown) {
        if (isAbortedOrUnloaded(host, signal)) {
            return { attempt: createAbortedAttempt(), ok: false };
        }
        log.warn("Failed to read conflict files:", err);
        log.notify("Failed to read conflict files.");
        return {
            attempt: { needsRefresh: false, outcome: "error" },
            ok: false
        };
    }
}

export async function readLazyConflictContent(
    host: ActiveConflictHost,
    normalizedConflict: string,
    initialConflictStat: Stat,
    signal: AbortSignal
): Promise<LazyConflictContentResult> {
    try {
        const freshStat: Stat | null = await statLocalPathSafe(
            host.app.vault.adapter,
            normalizedConflict
        );
        if (isAbortedOrUnloaded(host, signal)) {
            return { attempt: createAbortedAttempt(), ok: false };
        }
        if (freshStat === null) {
            log.notify("Conflict copy no longer exists.");
            return {
                attempt: { needsRefresh: true, outcome: "missing" },
                ok: false
            };
        }
        const statError: ActiveConflictAttemptResult | null =
            validateConflictFileStat(freshStat);
        if (statError !== null) {
            return { attempt: statError, ok: false };
        }
        if (hasStatChanged(initialConflictStat, freshStat)) {
            log.warn(
                "Aborted conflict resolution because conflict copy changed while modal was open:",
                normalizedConflict
            );
            log.notify(
                "Conflict copy changed while modal was open; conflict resolution aborted."
            );
            return {
                attempt: { needsRefresh: true, outcome: "error" },
                ok: false
            };
        }
        const content: ArrayBuffer =
            await host.app.vault.adapter.readBinary(normalizedConflict);
        if (isAbortedOrUnloaded(host, signal)) {
            return { attempt: createAbortedAttempt(), ok: false };
        }
        const byteError: ActiveConflictAttemptResult | null =
            validateBinaryByteLength(content.byteLength);
        if (byteError !== null) {
            return { attempt: byteError, ok: false };
        }
        return { content, ok: true };
    } catch (err: unknown) {
        if (isAbortedOrUnloaded(host, signal)) {
            return { attempt: createAbortedAttempt(), ok: false };
        }
        log.warn("Failed to read conflict files:", err);
        log.notify("Failed to read conflict files.");
        return {
            attempt: { needsRefresh: true, outcome: "error" },
            ok: false
        };
    }
}

export async function trashResolvedConflictCopy(
    host: ActiveConflictHost,
    normalizedPath: string,
    configDir: string,
    initialConflictStat?: Stat,
    signal?: AbortSignal
): Promise<TrashConflictCopyOutcome> {
    const safePath: string = util.normalizeVaultPath(normalizedPath);
    if (
        safePath === "" ||
        safePath !== normalizedPath ||
        util.isExcludedPath(safePath, configDir) ||
        util.parseConflictCopyPath(safePath) === null
    ) {
        throw new Error(
            `Conflict copy delete refused on invalid or excluded path: ${normalizedPath}`
        );
    }
    const statOutcome: TrashConflictCopyOutcome | "proceed" =
        await verifyConflictCopyBeforeTrash(
            host,
            safePath,
            initialConflictStat,
            signal
        );
    if (statOutcome !== "proceed") {
        return statOutcome;
    }
    const indexedFile: TFile | null = resolveIndexedConflictFile(
        host,
        safePath,
        configDir
    );
    const fileManager: FileManager | null = host.getFileManager();
    if (
        indexedFile !== null &&
        typeof fileManager?.trashFile === "function"
    ) {
        await fileManager.trashFile(indexedFile);
        return "trashed";
    }
    if (typeof host.app.vault.adapter.trashLocal === "function") {
        await host.app.vault.adapter.trashLocal(safePath);
        return "trashed";
    }
    await host.app.vault.adapter.remove(safePath);
    return "trashed";
}

export async function writeResolvedOriginal(
    host: ActiveConflictHost,
    normalizedOriginal: string,
    contentToWrite: ArrayBuffer,
    initialOriginalStat: Stat | null,
    conflictExpectation: ConflictStatExpectation | null,
    signal: AbortSignal
): Promise<ActiveConflictAttemptResult | null> {
    try {
        const preWriteError: ActiveConflictAttemptResult | null =
            await verifyTargetsBeforeWrite(
                host,
                normalizedOriginal,
                initialOriginalStat,
                conflictExpectation,
                signal
            );
        if (preWriteError !== null) {
            return preWriteError;
        }
        await host.app.vault.adapter.writeBinary(
            normalizedOriginal,
            contentToWrite
        );
    } catch (err: unknown) {
        if (isAbortedOrUnloaded(host, signal)) {
            return createAbortedAttempt();
        }
        log.warn("Failed to apply conflict resolution:", err);
        log.notify("Failed to apply conflict resolution.");
        return { needsRefresh: true, outcome: "error" };
    }
    if (isAbortedOrUnloaded(host, signal)) {
        return createAbortedAttempt();
    }
    return null;
}

function createAbortedAttempt(): ActiveConflictAttemptResult {
    return { needsRefresh: false, outcome: "aborted" };
}

function hasStatChanged(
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

function isAbortedOrUnloaded(
    host: ActiveConflictHost,
    signal: AbortSignal | undefined
): boolean {
    return isSignalAborted(signal) || host.isUnloaded();
}

function isFolderLikeAbstractFile(candidate: TAbstractFile): boolean {
    return (
        candidate instanceof TFolder ||
        ("children" in candidate &&
            Array.isArray((candidate as { children?: unknown }).children)) ||
        typeof (candidate as { isRoot?: unknown }).isRoot === "function"
    );
}

function resolveIndexedConflictFile(
    host: ActiveConflictHost,
    normalizedPath: string,
    configDir: string
): TFile | null {
    if (typeof host.app.vault.getAbstractFileByPath !== "function") {
        return null;
    }
    const candidate: TAbstractFile | null =
        host.app.vault.getAbstractFileByPath(normalizedPath);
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

function validateBinaryByteLength(
    byteLength: number
): ActiveConflictAttemptResult | null {
    if (byteLength > util.MAX_FILE_SIZE_BYTES) {
        log.notify("Conflict file exceeds the 50 MB resolution limit.");
        return { needsRefresh: false, outcome: "skipped" };
    }
    return null;
}

function validateConflictFileStat(
    stat: Stat
): ActiveConflictAttemptResult | null {
    if (stat.type !== "file") {
        log.notify("Conflict target must be a file.");
        return { needsRefresh: false, outcome: "skipped" };
    }
    if (!Number.isFinite(stat.size) || stat.size < 0) {
        log.notify("Failed to read conflict files.");
        return { needsRefresh: false, outcome: "error" };
    }
    if (stat.size > util.MAX_FILE_SIZE_BYTES) {
        log.notify("Conflict file exceeds the 50 MB resolution limit.");
        return { needsRefresh: false, outcome: "skipped" };
    }
    return null;
}

async function verifyConflictCopyBeforeTrash(
    host: ActiveConflictHost,
    safePath: string,
    initialConflictStat: Stat | undefined,
    signal: AbortSignal | undefined
): Promise<TrashConflictCopyOutcome | "proceed"> {
    if (typeof host.app.vault.adapter.stat === "function") {
        const targetStat: Stat | null =
            (await host.app.vault.adapter.stat(safePath)) ?? null;
        if (isAbortedOrUnloaded(host, signal)) {
            return "aborted";
        }
        if (targetStat === null) {
            return "trashed";
        }
        if (targetStat.type !== "file") {
            throw new Error(
                `Conflict copy delete refused because target is not a file: ${safePath}`
            );
        }
        if (
            initialConflictStat !== undefined &&
            hasStatChanged(initialConflictStat, targetStat)
        ) {
            return "changed";
        }
        return "proceed";
    }
    const exists: boolean = await host.app.vault.adapter.exists(safePath);
    if (isAbortedOrUnloaded(host, signal)) {
        return "aborted";
    }
    return exists ? "proceed" : "trashed";
}

async function verifyConflictStatBeforeWrite(
    host: ActiveConflictHost,
    expectation: ConflictStatExpectation,
    signal: AbortSignal
): Promise<ActiveConflictAttemptResult | null> {
    const currentStat: Stat | null =
        (await host.app.vault.adapter.stat(expectation.path)) ?? null;
    if (isAbortedOrUnloaded(host, signal)) {
        return createAbortedAttempt();
    }
    if (currentStat === null) {
        log.warn(
            "Aborted conflict resolution because conflict copy no longer exists:",
            expectation.path
        );
        log.notify("Conflict copy no longer exists.");
        return { needsRefresh: true, outcome: "missing" };
    }
    if (currentStat.type !== "file") {
        throw new Error(`Conflict copy is not a file: ${expectation.path}`);
    }
    if (hasStatChanged(expectation.initialStat, currentStat)) {
        log.warn(
            "Aborted conflict resolution because conflict copy changed while modal was open:",
            expectation.path
        );
        log.notify(
            "Conflict copy changed while modal was open; conflict resolution aborted."
        );
        return { needsRefresh: true, outcome: "error" };
    }
    return null;
}

async function verifyOriginalExistsForKeepLocal(
    host: ActiveConflictHost,
    normalizedOriginal: string
): Promise<boolean> {
    if (typeof host.app.vault.adapter.stat === "function") {
        const currentStat: Stat | null =
            (await host.app.vault.adapter.stat(normalizedOriginal)) ?? null;
        return currentStat !== null && currentStat.type === "file";
    }
    return await host.app.vault.adapter.exists(normalizedOriginal);
}

async function verifyOriginalStatBeforeWrite(
    host: ActiveConflictHost,
    normalizedOriginal: string,
    initialOriginalStat: Stat | null,
    signal: AbortSignal
): Promise<ActiveConflictAttemptResult | null> {
    const targetStat: Stat | null =
        (await host.app.vault.adapter.stat(normalizedOriginal)) ?? null;
    if (isAbortedOrUnloaded(host, signal)) {
        return createAbortedAttempt();
    }
    if (targetStat !== null && targetStat.type !== "file") {
        throw new Error(`Conflict target is not a file: ${normalizedOriginal}`);
    }
    if (hasStatChanged(initialOriginalStat, targetStat)) {
        log.warn(
            "Aborted conflict resolution because original file changed while modal was open:",
            normalizedOriginal
        );
        log.notify(
            "Original file changed while modal was open; conflict resolution aborted."
        );
        return { needsRefresh: true, outcome: "error" };
    }
    return null;
}

async function verifyTargetsBeforeWrite(
    host: ActiveConflictHost,
    normalizedOriginal: string,
    initialOriginalStat: Stat | null,
    conflictExpectation: ConflictStatExpectation | null,
    signal: AbortSignal
): Promise<ActiveConflictAttemptResult | null> {
    if (typeof host.app.vault.adapter.stat !== "function") {
        if (initialOriginalStat !== null || conflictExpectation !== null) {
            throw new Error(
                `Cannot verify conflict target before write without adapter.stat(): ${normalizedOriginal}`
            );
        }
        return null;
    }
    const originalCheck: ActiveConflictAttemptResult | null =
        await verifyOriginalStatBeforeWrite(
            host,
            normalizedOriginal,
            initialOriginalStat,
            signal
        );
    if (originalCheck !== null || conflictExpectation === null) {
        return originalCheck;
    }
    return await verifyConflictStatBeforeWrite(
        host,
        conflictExpectation,
        signal
    );
}
