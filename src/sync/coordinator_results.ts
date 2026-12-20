import { log, redactSensitiveText } from "../log";
import type { AutoConfigFailureState } from "../settings_store";
import {
    type ConnectionCheckResult,
    isSyncCancelledError,
    type RemoteQuotaInfo,
    type SyncLogEvent,
    type SyncResult,
    type SyncRunRecord,
    type SyncRunStatus,
    type SyncRunSummary,
    type SyncRunTrigger
} from "../types";
import { util } from "../utilities";
import { createEmptyRunSummary } from "./history";

export interface CompletedSyncOutcome {
    hasError: boolean;
    result: SyncResult | null;
}

export interface SyncResultRecordContext {
    readonly createRunRecord: (
        trigger: SyncRunTrigger,
        status: SyncRunStatus,
        startedAt: number,
        finishedAt: number,
        summary: SyncRunSummary,
        events: SyncLogEvent[]
    ) => SyncRunRecord;
    readonly isStale: (version: number) => boolean;
    readonly recordRunSafely: (run: SyncRunRecord) => Promise<void>;
    readonly setStatusBarError: (message: string) => void;
}

interface ConfigFailureNotificationDecision {
    nextState: AutoConfigFailureState | null;
    shouldNotify: boolean;
}

export function buildSyncRunRecord(
    id: string,
    trigger: SyncRunTrigger,
    status: SyncRunStatus,
    startedAt: number,
    finishedAt: number,
    summary: SyncRunSummary,
    events: SyncLogEvent[]
): SyncRunRecord {
    return {
        collapsedCount: 1,
        detailsPruned: false,
        durationMs: Math.max(0, finishedAt - startedAt),
        events,
        finishedAt,
        id,
        omittedEvents: 0,
        startedAt,
        status,
        summary,
        trigger
    };
}

export async function handleCompletedSyncResult(
    context: SyncResultRecordContext,
    result: SyncResult,
    trigger: SyncRunTrigger,
    isTargeted: boolean,
    startedAt: number,
    syncVersion: number
): Promise<CompletedSyncOutcome> {
    const finishedAt: number = Date.now();
    const runSummary: SyncRunSummary = createFallbackSummary(result);
    const events: SyncLogEvent[] = Array.isArray(result.events)
        ? result.events
        : [];

    if (result.cancelled === true) {
        const cancelledRecord: SyncRunRecord = context.createRunRecord(
            trigger,
            "cancelled",
            startedAt,
            finishedAt,
            runSummary,
            events
        );
        await context.recordRunSafely(cancelledRecord);
        if (context.isStale(syncVersion)) {
            return { hasError: false, result: null };
        }
        notifyCancelledSyncResult(result, isTargeted, trigger);
        return { hasError: false, result };
    }

    if (result.aborted === true) {
        const abortedRecord: SyncRunRecord = context.createRunRecord(
            trigger,
            result.errors.length > 0 ? "failed" : "cancelled",
            startedAt,
            finishedAt,
            runSummary,
            events
        );
        await context.recordRunSafely(abortedRecord);
        if (context.isStale(syncVersion)) {
            return { hasError: false, result: null };
        }
        if ((isTargeted && trigger !== "manual") || result.errors.length > 0) {
            context.setStatusBarError("VaultDAV: mass deletion blocked");
            log.notify(
                "Mass deletion blocked by safety guard; run a manual sync to review and confirm."
            );
            return { hasError: true, result };
        }
        log.notify("Synchronization aborted by mass deletion safety guard.");
        return { hasError: false, result };
    }

    const runRecord: SyncRunRecord = context.createRunRecord(
        trigger,
        result.errors.length > 0 ? "partial" : "success",
        startedAt,
        finishedAt,
        runSummary,
        events
    );
    await context.recordRunSafely(runRecord);
    if (context.isStale(syncVersion)) {
        return { hasError: false, result: null };
    }

    if (result.errors.length > 0) {
        const errorStatusText: string =
            result.errors.length === 1
                ? "VaultDAV: 1 sync error"
                : `VaultDAV: ${result.errors.length} sync errors`;
        context.setStatusBarError(errorStatusText);
        log.notify(
            `Sync completed with ${result.errors.length} error(s). Uploaded ${result.uploaded}, downloaded ${result.downloaded}.`
        );
        return { hasError: true, result };
    }

    if (
        trigger === "manual" ||
        (!isTargeted && hasVisibleSyncChanges(result))
    ) {
        const renamedLocal: number = getRenamedLocalCount(result);
        const renamedSuffix: string =
            renamedLocal > 0 ? `, renamed: ${renamedLocal}` : "";
        log.notify(
            `Sync complete (up: ${result.uploaded}, down: ${result.downloaded}, conflicts: ${result.conflictsResolved}, del: ${result.deletedLocal + result.deletedRemote}${renamedSuffix}).`
        );
    }
    return { hasError: false, result };
}

export async function handleSyncRunError(
    context: SyncResultRecordContext,
    err: unknown,
    trigger: SyncRunTrigger,
    isTargeted: boolean,
    startedAt: number,
    syncVersion: number
): Promise<boolean> {
    const finishedAt: number = Date.now();
    if (isSyncCancelledError(err)) {
        const cancelledRun: SyncRunRecord = context.createRunRecord(
            trigger,
            "cancelled",
            startedAt,
            finishedAt,
            createEmptyRunSummary(),
            []
        );
        await context.recordRunSafely(cancelledRun);
        if (context.isStale(syncVersion)) {
            return false;
        }
        if (!isTargeted || trigger === "manual") {
            log.notify("Sync cancelled.");
        }
        return false;
    }

    const msg: string = err instanceof Error ? err.message : String(err);
    const failedSummary: SyncRunSummary = createEmptyRunSummary();
    failedSummary.errors = 1;
    const failedRun: SyncRunRecord = context.createRunRecord(
        trigger,
        "failed",
        startedAt,
        finishedAt,
        failedSummary,
        [
            {
                kind: "error",
                message: redactSensitiveText(msg)
            }
        ]
    );
    await context.recordRunSafely(failedRun);
    if (context.isStale(syncVersion)) {
        return false;
    }
    context.setStatusBarError("VaultDAV: sync failed");
    log.error(
        isTargeted && trigger !== "manual"
            ? "Real-time synchronization failed:"
            : "Synchronization failed:",
        err
    );
    log.notify(`Sync failed: ${msg}`);
    return true;
}

export function notifyAutoOrManualConfigFailure(
    trigger: SyncRunTrigger,
    failureState: AutoConfigFailureState,
    lastAutoConfigFailureState: AutoConfigFailureState | null
): AutoConfigFailureState | null {
    switch (failureState) {
        case "missing_secret_storage": {
            const decision: ConfigFailureNotificationDecision =
                shouldNotifyConfigFailure(
                    trigger,
                    failureState,
                    lastAutoConfigFailureState,
                    "Skipping auto-sync: secret storage is unavailable."
                );
            if (decision.shouldNotify) {
                log.notify(
                    "Obsidian 1.13.2 or newer is required for secure password storage."
                );
            }
            return decision.nextState;
        }
        case "unconfigured": {
            const decision: ConfigFailureNotificationDecision =
                shouldNotifyConfigFailure(
                    trigger,
                    failureState,
                    lastAutoConfigFailureState,
                    "Skipping auto-sync: plugin is not configured."
                );
            if (decision.shouldNotify) {
                log.notify(
                    "Configure Nextcloud WebDAV settings before syncing."
                );
            }
            return decision.nextState;
        }
        case "missing_app_password": {
            const decision: ConfigFailureNotificationDecision =
                shouldNotifyConfigFailure(
                    trigger,
                    failureState,
                    lastAutoConfigFailureState,
                    "Skipping auto-sync: app password secret is missing."
                );
            if (decision.shouldNotify) {
                log.notify(
                    "App password secret was not found in secret storage."
                );
            }
            return decision.nextState;
        }
        default: {
            const exhaustive: never = failureState;
            return exhaustive;
        }
    }
}

export function notifyTestConnectionFailureState(
    failureState: AutoConfigFailureState
): void {
    switch (failureState) {
        case "missing_secret_storage":
            log.notify(
                "Obsidian 1.13.2 or newer is required for secure password storage."
            );
            return;
        case "unconfigured":
            log.notify(
                "Configure server URL, username, and app password first."
            );
            return;
        case "missing_app_password":
            log.notify("App password secret was not found in secret storage.");
            return;
        default: {
            const exhaustive: never = failureState;
            return exhaustive;
        }
    }
}

export function notifyTestConnectionResult(
    result: ConnectionCheckResult,
    quota?: RemoteQuotaInfo | null
): boolean {
    const hasAvailableQuota: boolean =
        quota !== null &&
        quota !== undefined &&
        quota.availableBytes !== null &&
        Number.isFinite(quota.availableBytes) &&
        quota.availableBytes >= 0;
    const availableText: string = hasAvailableQuota
        ? util.formatByteSize(quota?.availableBytes ?? 0)
        : "";
    if (result.ok && result.baseDirExists) {
        if (hasAvailableQuota) {
            log.notify(
                `Connection to Nextcloud WebDAV succeeded (${availableText} available).`
            );
        } else {
            log.notify("Connection to Nextcloud WebDAV succeeded.");
        }
        return true;
    }
    if (result.ok) {
        if (hasAvailableQuota) {
            log.notify(
                `Connection succeeded (${availableText} available); remote base directory will be created on first sync.`
            );
        } else {
            log.notify(
                "Connection succeeded; remote base directory will be created on first sync."
            );
        }
        return true;
    }
    const reason: string = (result.reason ?? "").trim();
    if (reason !== "") {
        log.notify(`Connection failed: ${reason}`);
    } else {
        log.notify("Connection failed: remote folder could not be verified.");
    }
    return false;
}

function createFallbackSummary(result: SyncResult): SyncRunSummary {
    if (result.summary !== undefined) {
        return { ...result.summary };
    }
    const summary: SyncRunSummary = createEmptyRunSummary();
    summary.conflictsResolved = result.conflictsResolved;
    summary.deletedLocal = result.deletedLocal;
    summary.deletedRemote = result.deletedRemote;
    summary.downloaded = result.downloaded;
    summary.errors = result.errors.length;
    summary.renamedLocal = getRenamedLocalCount(result);
    summary.uploaded = result.uploaded;
    return summary;
}

function getRenamedLocalCount(result: SyncResult): number {
    if (
        typeof result.renamedLocal === "number" &&
        Number.isFinite(result.renamedLocal) &&
        result.renamedLocal > 0
    ) {
        return Math.floor(result.renamedLocal);
    }
    const summaryCount: unknown = result.summary?.renamedLocal;
    if (
        typeof summaryCount === "number" &&
        Number.isFinite(summaryCount) &&
        summaryCount > 0
    ) {
        return Math.floor(summaryCount);
    }
    return 0;
}

function hasVisibleSyncChanges(result: SyncResult): boolean {
    return (
        (Number.isFinite(result.uploaded) && result.uploaded > 0) ||
        (Number.isFinite(result.downloaded) && result.downloaded > 0) ||
        (Number.isFinite(result.conflictsResolved) &&
            result.conflictsResolved > 0) ||
        (Number.isFinite(result.deletedLocal) && result.deletedLocal > 0) ||
        (Number.isFinite(result.deletedRemote) && result.deletedRemote > 0) ||
        getRenamedLocalCount(result) > 0
    );
}

function notifyCancelledSyncResult(
    result: SyncResult,
    isTargeted: boolean,
    trigger: SyncRunTrigger
): void {
    if (result.errors.length > 0) {
        log.notify(
            `Sync cancelled with ${result.errors.length} error(s) (up: ${result.uploaded}, down: ${result.downloaded}).`
        );
        return;
    }
    if (isTargeted && trigger !== "manual") {
        return;
    }
    if (hasVisibleSyncChanges(result)) {
        const renamedLocal: number = getRenamedLocalCount(result);
        const renamedSuffix: string =
            renamedLocal > 0 ? `, renamed: ${renamedLocal}` : "";
        log.notify(
            `Sync cancelled (up: ${result.uploaded}, down: ${result.downloaded}, conflicts: ${result.conflictsResolved}, del: ${result.deletedLocal + result.deletedRemote}${renamedSuffix}).`
        );
        return;
    }
    log.notify("Sync cancelled.");
}

function shouldNotifyConfigFailure(
    trigger: SyncRunTrigger,
    state: AutoConfigFailureState,
    lastAutoConfigFailureState: AutoConfigFailureState | null,
    debugMessage: string
): ConfigFailureNotificationDecision {
    if (trigger === "manual") {
        return {
            nextState: lastAutoConfigFailureState,
            shouldNotify: true
        };
    }
    if (lastAutoConfigFailureState === state) {
        log.debug(debugMessage);
        return {
            nextState: lastAutoConfigFailureState,
            shouldNotify: false
        };
    }
    return {
        nextState: state,
        shouldNotify: true
    };
}
