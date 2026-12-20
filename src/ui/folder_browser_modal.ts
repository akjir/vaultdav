import { type App, type ButtonComponent, Setting } from "obsidian";
import { log, redactSensitiveText } from "../log";
import type { RemoteItem } from "../types";
import { util } from "../utilities";
import {
    AbortableModal,
    clearElement,
    focusElementIfPossible,
    openAbortableModal
} from "./ui_utils";

export interface RemoteDirectoryBrowserClient {
    readonly listDirectories: (
        relativeDirPath?: string,
        signal?: AbortSignal
    ) => Promise<RemoteItem[]>;
}

interface BrowseDirectoryEntry {
    readonly displayName: string;
    readonly normalizedPath: string;
}

export const MAX_BROWSE_RENDERED_DIRECTORIES: number = 500;

const DEFAULT_LOAD_ERROR_MESSAGE: string = "Could not load remote folders.";
const NOT_FOUND_STATUS_REGEX: RegExp = /\((?:HTTP\s+)?404(?:\s+[^)]*)?\)\s*$/i;

export function browseRemoteFolderModal(
    app: App,
    client: RemoteDirectoryBrowserClient,
    initialPath: string,
    configDir: string,
    signal?: AbortSignal
): Promise<string | null> {
    return openAbortableModal<string | null>(
        (resolve: (selected: string | null) => void) =>
            new RemoteFolderBrowserModal(
                app,
                client,
                initialPath,
                configDir,
                resolve,
                signal
            ),
        null,
        signal,
        true
    );
}

function formatBrowseLoadError(err: unknown): string {
    try {
        if (err instanceof Error) {
            const message: string =
                typeof err.message === "string" ? err.message.trim() : "";
            return message !== ""
                ? redactSensitiveText(message)
                : DEFAULT_LOAD_ERROR_MESSAGE;
        }
        if (
            typeof err === "string" ||
            typeof err === "number" ||
            typeof err === "boolean"
        ) {
            const text: string = String(err).trim();
            return text !== ""
                ? redactSensitiveText(text)
                : DEFAULT_LOAD_ERROR_MESSAGE;
        }
        return DEFAULT_LOAD_ERROR_MESSAGE;
    } catch {
        return DEFAULT_LOAD_ERROR_MESSAGE;
    }
}

function getNormalizedDisplayName(normalizedPath: string): string {
    const lastSlash: number = normalizedPath.lastIndexOf("/");
    return lastSlash === -1
        ? normalizedPath
        : normalizedPath.slice(lastSlash + 1);
}

function isNotFoundBrowseError(err: unknown): boolean {
    if (!(err instanceof Error)) {
        return false;
    }
    try {
        return (
            typeof err.message === "string" &&
            NOT_FOUND_STATUS_REGEX.test(err.message)
        );
    } catch {
        return false;
    }
}

function isSafeNormalizedBrowsePath(
    normalizedPath: string,
    configDirLower: string | null
): boolean {
    return (
        normalizedPath !== "" &&
        configDirLower !== null &&
        !util.isExcludedNormalizedPath(normalizedPath, configDirLower) &&
        util.countNormalizedPathDepth(normalizedPath) <= util.MAX_WALK_DEPTH
    );
}

function normalizeConfigDirLower(configDir: string): string | null {
    if (configDir === "") {
        return "";
    }
    const normalized: string = util.normalizeVaultPath(configDir).toLowerCase();
    return normalized === "" ? null : normalized;
}

function sanitizeInitialBrowsePath(
    initialPath: string,
    configDirLower: string | null
): string {
    const normalized: string = util.normalizeVaultPath(initialPath);
    if (!isSafeNormalizedBrowsePath(normalized, configDirLower)) {
        return "";
    }
    return normalized;
}

export class RemoteFolderBrowserModal extends AbortableModal<string | null> {
    private activeExternalAbortDetach: (() => void) | null = null;
    private activeNavController: AbortController | null = null;
    private breadcrumbsEl: HTMLDivElement | null = null;
    private readonly client: RemoteDirectoryBrowserClient;
    private readonly configDirLower: string | null;
    private currentPath: string = "";
    private directories: BrowseDirectoryEntry[] = [];
    private readonly externalSignal: AbortSignal | undefined;
    private readonly initialPath: string;
    private isClosed: boolean = false;
    private isLoading: boolean = false;
    private listEl: HTMLDivElement | null = null;
    private loadError: string | null = null;
    private requestVersion: number = 0;
    private selectButton: ButtonComponent | null = null;

    public constructor(
        app: App,
        client: RemoteDirectoryBrowserClient,
        initialPath: string,
        configDir: string,
        onResolve: (selected: string | null) => void,
        signal?: AbortSignal
    ) {
        super(app, null, onResolve, signal);
        this.client = client;
        this.initialPath = initialPath;
        this.configDirLower = normalizeConfigDirLower(configDir);
        this.externalSignal = signal;
    }

    private abortActiveNavigation(): void {
        if (this.activeExternalAbortDetach !== null) {
            const detach: () => void = this.activeExternalAbortDetach;
            this.activeExternalAbortDetach = null;
            try {
                detach();
            } catch (err: unknown) {
                log.warn(
                    "Failed to detach folder browser abort listener:",
                    err
                );
            }
        }
        if (this.activeNavController === null) {
            return;
        }
        const controller: AbortController = this.activeNavController;
        this.activeNavController = null;
        if (!controller.signal.aborted) {
            try {
                controller.abort();
            } catch (err: unknown) {
                log.warn("Failed to abort folder browser navigation:", err);
            }
        }
    }

    private attachExternalAbortForwarder(
        externalSignal: AbortSignal,
        navController: AbortController
    ): () => void {
        const onExternalAbort = (): void => {
            if (!navController.signal.aborted) {
                navController.abort();
            }
        };
        let detached: boolean = false;
        const detach = (): void => {
            if (detached) {
                return;
            }
            detached = true;
            externalSignal.removeEventListener("abort", onExternalAbort);
            if (this.activeExternalAbortDetach === detach) {
                this.activeExternalAbortDetach = null;
            }
        };
        this.activeExternalAbortDetach = detach;
        externalSignal.addEventListener("abort", onExternalAbort, {
            once: true
        });
        return detach;
    }

    private canSelectCurrentFolder(): boolean {
        if (
            this.isLoading ||
            this.loadError !== null ||
            this.currentPath === ""
        ) {
            return false;
        }
        return isSafeNormalizedBrowsePath(
            this.currentPath,
            this.configDirLower
        );
    }

    protected cleanupOnClose(): void {
        this.isClosed = true;
        this.requestVersion += 1;
        this.abortActiveNavigation();
        this.breadcrumbsEl = null;
        this.listEl = null;
        this.selectButton = null;
        this.contentEl.removeClass("vaultdav-folder-browser-modal");
    }

    private confirmSelection(): void {
        if (!this.canSelectCurrentFolder()) {
            this.updateSelectButtonState();
            return;
        }
        const normalizedPath: string = util.normalizeVaultPath(
            this.currentPath
        );
        if (!isSafeNormalizedBrowsePath(normalizedPath, this.configDirLower)) {
            this.updateSelectButtonState();
            return;
        }
        this.settleAndClose(normalizedPath);
    }

    private filterBrowseDirectories(
        listed: ReadonlyArray<RemoteItem>
    ): BrowseDirectoryEntry[] {
        const entries: BrowseDirectoryEntry[] = [];
        for (const item of listed) {
            if (!item.isDirectory) {
                continue;
            }
            const normalizedPath: string = util.normalizeVaultPath(item.path);
            if (
                !isSafeNormalizedBrowsePath(normalizedPath, this.configDirLower)
            ) {
                continue;
            }
            entries.push({
                displayName: getNormalizedDisplayName(normalizedPath),
                normalizedPath
            });
        }
        return entries;
    }

    private hasFocusedNavigationControl(): boolean {
        if (typeof activeDocument === "undefined") {
            return false;
        }
        const activeEl: Element | null = activeDocument.activeElement;
        if (activeEl === null) {
            return false;
        }
        if (
            this.breadcrumbsEl !== null &&
            this.breadcrumbsEl.contains(activeEl)
        ) {
            return true;
        }
        return (
            this.listEl !== null &&
            activeEl !== this.listEl &&
            this.listEl.contains(activeEl)
        );
    }

    private isExternalAborted(): boolean {
        return this.externalSignal?.aborted === true;
    }

    private async loadDirectory(
        targetPath: string,
        allowNotFoundFallback: boolean
    ): Promise<void> {
        if (this.isClosed || this.isExternalAborted()) {
            return;
        }
        this.abortActiveNavigation();
        if (this.isClosed || this.isExternalAborted()) {
            return;
        }
        this.requestVersion += 1;
        const version: number = this.requestVersion;
        const navController: AbortController = new AbortController();
        let detachExternalAbort: (() => void) | null = null;
        let shouldFallbackToRoot: boolean = false;

        try {
            this.activeNavController = navController;
            if (this.externalSignal !== undefined) {
                detachExternalAbort = this.attachExternalAbortForwarder(
                    this.externalSignal,
                    navController
                );
            }

            const directoryChanged: boolean = this.currentPath !== targetPath;
            this.currentPath = targetPath;
            this.directories = [];
            this.isLoading = true;
            this.loadError = null;
            this.renderState(directoryChanged);

            const listed: RemoteItem[] = await this.client.listDirectories(
                targetPath,
                navController.signal
            );
            if (
                this.isClosed ||
                version !== this.requestVersion ||
                navController.signal.aborted ||
                this.isExternalAborted()
            ) {
                return;
            }
            this.directories = this.filterBrowseDirectories(listed);
            this.isLoading = false;
            this.loadError = null;
            this.renderState(directoryChanged);
        } catch (err: unknown) {
            if (
                this.isClosed ||
                version !== this.requestVersion ||
                navController.signal.aborted ||
                this.isExternalAborted()
            ) {
                return;
            }
            if (
                allowNotFoundFallback &&
                targetPath !== "" &&
                isNotFoundBrowseError(err)
            ) {
                shouldFallbackToRoot = true;
            } else {
                this.isLoading = false;
                this.loadError = formatBrowseLoadError(err);
                this.safeRenderState(false);
            }
        } finally {
            if (this.activeNavController === navController) {
                this.activeNavController = null;
            }
            if (detachExternalAbort !== null) {
                try {
                    detachExternalAbort();
                } catch (err: unknown) {
                    log.warn(
                        "Failed to detach folder browser abort listener:",
                        err
                    );
                }
            }
        }

        if (shouldFallbackToRoot) {
            await this.loadDirectory("", false);
        }
    }

    private navigateTo(normalizedTargetPath: string): void {
        if (normalizedTargetPath === "") {
            void this.loadDirectory("", false);
            return;
        }
        if (
            !isSafeNormalizedBrowsePath(
                normalizedTargetPath,
                this.configDirLower
            )
        ) {
            return;
        }
        void this.loadDirectory(normalizedTargetPath, false);
    }

    private renderBreadcrumbs(): void {
        const navEl: HTMLDivElement | null = this.breadcrumbsEl;
        if (navEl === null) {
            return;
        }
        clearElement(navEl);
        const segments: string[] =
            this.currentPath === "" ? [] : this.currentPath.split("/");
        const rootBtn: HTMLButtonElement = navEl.createEl("button", {
            cls: "vaultdav-folder-browser-crumb",
            text: "Root"
        });
        rootBtn.type = "button";
        if (segments.length === 0) {
            rootBtn.disabled = true;
            rootBtn.setAttribute("aria-current", "location");
            rootBtn.classList.add("is-current");
        } else {
            rootBtn.addEventListener("click", (): void => {
                this.navigateTo("");
            });
        }

        let accumulated: string = "";
        for (let i: number = 0; i < segments.length; i += 1) {
            const segment: string = segments[i] ?? "";
            accumulated =
                accumulated === "" ? segment : `${accumulated}/${segment}`;
            const targetPath: string = accumulated;
            const sepEl: HTMLSpanElement = navEl.createSpan({
                cls: "vaultdav-folder-browser-crumb-sep",
                text: "/"
            });
            sepEl.setAttribute("aria-hidden", "true");

            const crumbBtn: HTMLButtonElement = navEl.createEl("button", {
                cls: "vaultdav-folder-browser-crumb",
                text: segment
            });
            crumbBtn.type = "button";
            if (i === segments.length - 1) {
                crumbBtn.disabled = true;
                crumbBtn.setAttribute("aria-current", "location");
                crumbBtn.classList.add("is-current");
            } else {
                crumbBtn.addEventListener("click", (): void => {
                    this.navigateTo(targetPath);
                });
            }
        }
    }

    protected renderContent(): void {
        this.isClosed = false;
        this.setTitle("Browse remote folders");
        this.contentEl.addClass("vaultdav-folder-browser-modal");

        const breadcrumbsEl: HTMLDivElement = this.contentEl.createDiv({
            cls: "vaultdav-folder-browser-breadcrumbs"
        });
        breadcrumbsEl.setAttribute("role", "navigation");
        breadcrumbsEl.setAttribute("aria-label", "Remote folder path");
        this.breadcrumbsEl = breadcrumbsEl;

        const listEl: HTMLDivElement = this.contentEl.createDiv({
            cls: "vaultdav-folder-browser-list"
        });
        listEl.setAttribute("role", "region");
        listEl.setAttribute("aria-label", "Remote folders");
        listEl.setAttribute("tabindex", "0");
        this.listEl = listEl;

        const focusTargets: HTMLButtonElement[] = [];
        const actionsSetting: Setting = new Setting(this.contentEl);
        actionsSetting.settingEl.classList.add(
            "vaultdav-folder-browser-actions"
        );
        actionsSetting.addButton((button: ButtonComponent): ButtonComponent => {
            focusTargets.push(button.buttonEl);
            return button.setButtonText("Cancel").onClick((): void => {
                this.settleAndClose(null);
            });
        });
        actionsSetting.addButton((button: ButtonComponent): ButtonComponent => {
            this.selectButton = button;
            return button
                .setButtonText("Select current folder")
                .setCta()
                .onClick((): void => {
                    this.confirmSelection();
                });
        });

        focusElementIfPossible(focusTargets[0] ?? null);

        const startPath: string = sanitizeInitialBrowsePath(
            this.initialPath,
            this.configDirLower
        );
        void this.loadDirectory(startPath, startPath !== "");
    }

    private renderDirectoryList(resetScroll: boolean): void {
        const listEl: HTMLDivElement | null = this.listEl;
        if (listEl === null) {
            return;
        }
        clearElement(listEl);
        if (this.currentPath !== "") {
            const parentPath: string = util.getParentPathNormalized(
                this.currentPath
            );
            const parentBtn: HTMLButtonElement = listEl.createEl("button", {
                cls: "vaultdav-folder-browser-item vaultdav-folder-browser-parent",
                text: "Parent folder"
            });
            parentBtn.type = "button";
            parentBtn.addEventListener("click", (): void => {
                this.navigateTo(parentPath);
            });
        }
        this.renderListBody(listEl);
        if (resetScroll) {
            listEl.scrollTop = 0;
        }
    }

    private renderListBody(listEl: HTMLDivElement): void {
        if (this.isLoading) {
            const statusEl: HTMLDivElement = listEl.createDiv({
                cls: "vaultdav-folder-browser-status",
                text: "Loading folders..."
            });
            statusEl.setAttribute("role", "status");
            return;
        }
        if (this.loadError !== null) {
            const errorEl: HTMLDivElement = listEl.createDiv({
                cls: "vaultdav-folder-browser-error"
            });
            errorEl.createEl("p", {
                cls: "vaultdav-folder-browser-error-text",
                text: this.loadError
            });
            const retryBtn: HTMLButtonElement = errorEl.createEl("button", {
                cls: "vaultdav-folder-browser-retry",
                text: "Retry"
            });
            retryBtn.type = "button";
            retryBtn.addEventListener("click", (): void => {
                void this.loadDirectory(this.currentPath, false);
            });
            return;
        }
        if (this.directories.length === 0) {
            listEl.createDiv({
                cls: "vaultdav-folder-browser-empty",
                text: "No subfolders found."
            });
            return;
        }
        const visibleDirs: ReadonlyArray<BrowseDirectoryEntry> =
            this.directories.slice(0, MAX_BROWSE_RENDERED_DIRECTORIES);
        const fragment: DocumentFragment = createFragment(
            (frag: DocumentFragment): void => {
                for (const dir of visibleDirs) {
                    const itemBtn: HTMLButtonElement = frag.createEl("button", {
                        cls: "vaultdav-folder-browser-item",
                        text: dir.displayName
                    });
                    itemBtn.type = "button";
                    itemBtn.addEventListener("click", (): void => {
                        this.navigateTo(dir.normalizedPath);
                    });
                }
            }
        );
        listEl.appendChild(fragment);
        if (this.directories.length > MAX_BROWSE_RENDERED_DIRECTORIES) {
            listEl.createDiv({
                cls: "vaultdav-folder-browser-more",
                text: `Showing first ${MAX_BROWSE_RENDERED_DIRECTORIES} folders.`
            });
        }
    }

    private renderState(resetScroll: boolean): void {
        const restoreFocusToList: boolean = this.hasFocusedNavigationControl();
        this.renderBreadcrumbs();
        this.renderDirectoryList(resetScroll);
        this.updateSelectButtonState();
        if (restoreFocusToList) {
            focusElementIfPossible(this.listEl);
        }
    }

    private safeRenderState(resetScroll: boolean): void {
        try {
            this.renderState(resetScroll);
        } catch (renderErr: unknown) {
            log.error("Failed to render remote folder browser:", renderErr);
        }
    }

    private updateSelectButtonState(): void {
        if (this.selectButton !== null) {
            this.selectButton.setDisabled(!this.canSelectCurrentFolder());
        }
    }
}
