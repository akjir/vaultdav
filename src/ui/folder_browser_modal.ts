import { type App, type ButtonComponent, Setting } from "obsidian";
import { redactSensitiveText } from "../log";
import { isSyncCancelledError, type RemoteItem } from "../types";
import { util } from "../utilities";
import {
    AbortableModal,
    clearElement,
    focusElementIfPossible
} from "./ui_utils";

export interface RemoteDirectoryBrowserClient {
    readonly listDirectories: (
        relativeDirPath?: string,
        signal?: AbortSignal
    ) => Promise<RemoteItem[]>;
}

export const MAX_BROWSE_RENDERED_DIRECTORIES: number = 500;

const NOT_FOUND_STATUS_REGEX: RegExp = /\((?:HTTP\s+)?404(?:\s+[^)]*)?\)\s*$/i;

export function browseRemoteFolderModal(
    app: App,
    client: RemoteDirectoryBrowserClient,
    initialPath: string,
    configDir: string,
    signal?: AbortSignal
): Promise<string | null> {
    if (signal?.aborted === true) {
        return Promise.resolve(null);
    }
    return new Promise<string | null>(
        (resolve: (selected: string | null) => void): void => {
            const modal: RemoteFolderBrowserModal =
                new RemoteFolderBrowserModal(
                    app,
                    client,
                    initialPath,
                    configDir,
                    resolve,
                    signal
                );
            modal.open();
        }
    );
}

function getFolderDisplayName(folderPath: string): string {
    const normalized: string = util.normalizeVaultPath(folderPath);
    const lastSlash: number = normalized.lastIndexOf("/");
    return lastSlash === -1 ? normalized : normalized.slice(lastSlash + 1);
}

function isSafeBrowseFolderPath(path: string, configDir: string): boolean {
    const normalized: string = util.normalizeVaultPath(path);
    return (
        normalized !== "" &&
        !util.isExcludedPath(normalized, configDir) &&
        util.countNormalizedPathDepth(normalized) <= util.MAX_WALK_DEPTH
    );
}

function sanitizeInitialBrowsePath(
    initialPath: string,
    configDir: string
): string {
    const normalized: string = util.normalizeVaultPath(initialPath);
    if (!isSafeBrowseFolderPath(normalized, configDir)) {
        return "";
    }
    return normalized;
}

export class RemoteFolderBrowserModal extends AbortableModal<string | null> {
    private activeExternalAbortDetach: (() => void) | null = null;
    private activeNavController: AbortController | null = null;
    private breadcrumbsEl: HTMLDivElement | null = null;
    private readonly client: RemoteDirectoryBrowserClient;
    private readonly configDir: string;
    private currentPath: string = "";
    private directories: RemoteItem[] = [];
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
        this.configDir = configDir;
        this.externalSignal = signal;
    }

    private abortActiveNavigation(): void {
        if (this.activeExternalAbortDetach !== null) {
            const detach: () => void = this.activeExternalAbortDetach;
            this.activeExternalAbortDetach = null;
            detach();
        }
        if (this.activeNavController === null) {
            return;
        }
        const controller: AbortController = this.activeNavController;
        this.activeNavController = null;
        if (!controller.signal.aborted) {
            controller.abort();
        }
    }

    private canSelectCurrentFolder(): boolean {
        if (
            this.isLoading ||
            this.loadError !== null ||
            this.currentPath === ""
        ) {
            return false;
        }
        return isSafeBrowseFolderPath(this.currentPath, this.configDir);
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
        if (!isSafeBrowseFolderPath(normalizedPath, this.configDir)) {
            this.updateSelectButtonState();
            return;
        }
        this.settleAndClose(normalizedPath);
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
        this.requestVersion += 1;
        const version: number = this.requestVersion;
        const navController: AbortController = new AbortController();
        this.activeNavController = navController;

        let detachExternalAbort: (() => void) | null = null;
        if (this.externalSignal !== undefined) {
            const externalSignal: AbortSignal = this.externalSignal;
            const onExternalAbort = (): void => {
                if (!navController.signal.aborted) {
                    navController.abort();
                }
            };
            let detached: boolean = false;
            detachExternalAbort = (): void => {
                if (detached) {
                    return;
                }
                detached = true;
                externalSignal.removeEventListener("abort", onExternalAbort);
                if (this.activeExternalAbortDetach === detachExternalAbort) {
                    this.activeExternalAbortDetach = null;
                }
            };
            this.activeExternalAbortDetach = detachExternalAbort;
            externalSignal.addEventListener("abort", onExternalAbort, {
                once: true
            });
        }

        this.currentPath = targetPath;
        this.directories = [];
        this.isLoading = true;
        this.loadError = null;
        this.renderState();

        let shouldFallbackToRoot: boolean = false;
        try {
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
            this.directories = listed.filter(
                (item: RemoteItem): boolean =>
                    item.isDirectory &&
                    isSafeBrowseFolderPath(item.path, this.configDir)
            );
            this.isLoading = false;
            this.loadError = null;
            this.renderState();
        } catch (err: unknown) {
            if (
                this.isClosed ||
                version !== this.requestVersion ||
                navController.signal.aborted ||
                this.isExternalAborted() ||
                isSyncCancelledError(err)
            ) {
                return;
            }
            if (
                allowNotFoundFallback &&
                targetPath !== "" &&
                err instanceof Error &&
                NOT_FOUND_STATUS_REGEX.test(err.message)
            ) {
                shouldFallbackToRoot = true;
            } else {
                const rawMessage: string =
                    err instanceof Error
                        ? err.message.trim()
                        : String(err).trim();
                this.isLoading = false;
                this.loadError =
                    rawMessage !== ""
                        ? redactSensitiveText(rawMessage)
                        : "Could not load remote folders.";
                this.renderState();
            }
        } finally {
            if (this.activeNavController === navController) {
                this.activeNavController = null;
            }
            if (detachExternalAbort !== null) {
                detachExternalAbort();
            }
        }

        if (shouldFallbackToRoot) {
            await this.loadDirectory("", false);
        }
    }

    private navigateTo(targetPath: string): void {
        if (targetPath === "") {
            void this.loadDirectory("", false);
            return;
        }
        const normalized: string = util.normalizeVaultPath(targetPath);
        if (!isSafeBrowseFolderPath(normalized, this.configDir)) {
            return;
        }
        void this.loadDirectory(normalized, false);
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
            this.configDir
        );
        void this.loadDirectory(startPath, startPath !== "");
    }

    private renderDirectoryList(): void {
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
        const visibleDirs: ReadonlyArray<RemoteItem> = this.directories.slice(
            0,
            MAX_BROWSE_RENDERED_DIRECTORIES
        );
        const fragment: DocumentFragment = createFragment(
            (frag: DocumentFragment): void => {
                for (const dir of visibleDirs) {
                    const itemBtn: HTMLButtonElement = frag.createEl("button", {
                        cls: "vaultdav-folder-browser-item",
                        text: getFolderDisplayName(dir.path)
                    });
                    itemBtn.type = "button";
                    itemBtn.addEventListener("click", (): void => {
                        this.navigateTo(dir.path);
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

    private renderState(): void {
        this.renderBreadcrumbs();
        this.renderDirectoryList();
        this.updateSelectButtonState();
    }

    private updateSelectButtonState(): void {
        if (this.selectButton !== null) {
            this.selectButton.setDisabled(!this.canSelectCurrentFolder());
        }
    }
}
