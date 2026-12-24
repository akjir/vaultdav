import {
    type App,
    Component,
    type TAbstractFile,
    type TFile,
    type WorkspaceLeaf
} from "obsidian";
import { log } from "../log";
import type {
    ActiveConflictItem,
    SyncRunRecord,
    VaultDavSettings
} from "../types";
import { util } from "../utilities";
import { formatRunSummaryMarkdown } from "./sync_log_markdown";
import {
    collectActiveConflicts,
    CONFLICT_MARKER_REGEX,
    isVaultFileHandle,
    normalizeVisibleVaultPath
} from "./sync_log_model";

const LINKTEXT_META_REGEX: RegExp = /[#|[\]]/;

export async function copyRunSummaryToClipboard(
    app: App,
    run: SyncRunRecord | null,
    activeConflicts: ReadonlyArray<ActiveConflictItem>,
    settings?: VaultDavSettings
): Promise<void> {
    const text: string = formatRunSummaryMarkdown(
        run,
        activeConflicts,
        getVaultConfigDir(app),
        util.sanitizeConfigSyncOptions(settings)
    );
    for (const clipboard of getClipboardCandidates()) {
        try {
            await clipboard.writeText(text);
            log.notify("Sync summary copied to clipboard.");
            return;
        } catch (err: unknown) {
            log.warn("Failed to copy sync summary to clipboard:", err);
        }
    }
    log.notify("Clipboard is unavailable on this device.");
}

export function createVaultConflictListenerComponent(
    app: App,
    onConflictEvent: (file: TAbstractFile, oldPath?: string) => void,
    onCleanup: () => void
): Component | null {
    if (
        app.vault === undefined ||
        app.vault === null ||
        typeof app.vault.on !== "function"
    ) {
        return null;
    }
    const child: Component = new Component();
    child.register(onCleanup);
    child.registerEvent(
        app.vault.on("create", (file: TAbstractFile): void => {
            onConflictEvent(file);
        })
    );
    child.registerEvent(
        app.vault.on("delete", (file: TAbstractFile): void => {
            onConflictEvent(file);
        })
    );
    child.registerEvent(
        app.vault.on("rename", (file: TAbstractFile, oldPath: string): void => {
            onConflictEvent(file, oldPath);
        })
    );
    return child;
}

export function getActiveVaultConflicts(app: App): ActiveConflictItem[] {
    if (typeof app.vault.getFiles !== "function") {
        return [];
    }
    return collectActiveConflicts(app.vault.getFiles(), getVaultConfigDir(app));
}

export function getVaultConfigDir(app: App): string {
    return typeof app.vault?.configDir === "string" ? app.vault.configDir : "";
}

export function isOpenableVaultPath(app: App, path: string): boolean {
    return normalizeVisibleVaultPath(path, getVaultConfigDir(app)) !== null;
}

export function isTrackedConflictPath(
    app: App,
    candidatePath: unknown
): boolean {
    if (
        typeof candidatePath !== "string" ||
        candidatePath === "" ||
        !CONFLICT_MARKER_REGEX.test(candidatePath)
    ) {
        return false;
    }
    const configDir: string = getVaultConfigDir(app);
    const normalized: string | null = normalizeVisibleVaultPath(
        candidatePath,
        configDir
    );
    if (normalized === null) {
        return false;
    }
    const parsed: { originalPath: string; timestampUtc: string } | null =
        util.parseConflictCopyPath(normalized);
    return (
        parsed !== null && !util.isExcludedPath(parsed.originalPath, configDir)
    );
}

export async function openVaultPath(app: App, path: string): Promise<void> {
    const normalized: string | null = normalizeVisibleVaultPath(
        path,
        getVaultConfigDir(app)
    );
    if (normalized === null) {
        return;
    }
    const file: TFile | null = resolveVaultFile(app, normalized);
    if (file === null) {
        log.notify("File no longer exists in vault.");
        return;
    }
    try {
        if (app.workspace === undefined || app.workspace === null) {
            return;
        }
        if (typeof app.workspace.getLeaf === "function") {
            const leaf: WorkspaceLeaf | null = app.workspace.getLeaf(false);
            if (leaf !== null && typeof leaf.openFile === "function") {
                await leaf.openFile(file);
                return;
            }
        }
        if (typeof app.workspace.openLinkText === "function") {
            if (LINKTEXT_META_REGEX.test(normalized)) {
                log.notify("Cannot open file path safely in this workspace.");
                return;
            }
            await app.workspace.openLinkText(normalized, "", false);
        }
    } catch (err: unknown) {
        log.warn("Failed to open vault file:", err);
        log.notify("Failed to open file in vault.");
    }
}

function getActiveWindowNavigator(): Navigator | null {
    try {
        return typeof activeWindow !== "undefined" && activeWindow !== null
            ? activeWindow.navigator
            : null;
    } catch {
        return null;
    }
}

function getClipboardCandidates(): Clipboard[] {
    const candidates: Clipboard[] = [];
    const activeClipboard: Clipboard | null = getWritableClipboard(
        getActiveWindowNavigator()
    );
    if (activeClipboard !== null) {
        candidates.push(activeClipboard);
    }
    const defaultClipboard: Clipboard | null =
        typeof navigator !== "undefined"
            ? getWritableClipboard(navigator)
            : null;
    if (defaultClipboard !== null && defaultClipboard !== activeClipboard) {
        candidates.push(defaultClipboard);
    }
    return candidates;
}

function getWritableClipboard(
    candidateNavigator: Navigator | null | undefined
): Clipboard | null {
    try {
        if (
            candidateNavigator === undefined ||
            candidateNavigator === null ||
            candidateNavigator.clipboard === undefined ||
            candidateNavigator.clipboard === null ||
            typeof candidateNavigator.clipboard.writeText !== "function"
        ) {
            return null;
        }
        return candidateNavigator.clipboard;
    } catch {
        return null;
    }
}

function resolveVaultFile(app: App, normalized: string): TFile | null {
    const configDir: string = getVaultConfigDir(app);
    if (util.isExcludedPath(normalized, configDir)) {
        return null;
    }
    let candidate: TAbstractFile | null = null;
    if (typeof app.vault.getFileByPath === "function") {
        candidate = app.vault.getFileByPath(normalized);
    } else if (typeof app.vault.getAbstractFileByPath === "function") {
        candidate = app.vault.getAbstractFileByPath(normalized);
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
