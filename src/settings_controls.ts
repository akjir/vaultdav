import type { ButtonComponent, Setting, TextComponent } from "obsidian";
import { log } from "./log";
import { resolveWebDavUrlPreview, sanitizeServerUrl, type WebDavUrlPreview } from "./settings_schema";
import type { VaultDavSettings } from "./types";

export type DraftSettingKey = "remoteBaseDir" | "url" | "username";

export interface SettingsControlHost {
    browseRemoteFolders: (initialPath: string, signal: AbortSignal) => Promise<string | null>;
    forceFullScan: () => Promise<unknown>;
    getConfigDir: () => string;
    getSettings: () => Readonly<VaultDavSettings>;
    getVaultName: () => string;
    openSyncLog: () => Promise<void>;
    previewSync: () => Promise<unknown>;
    resetSyncIndex: () => Promise<boolean>;
    setControlValue: (key: DraftSettingKey, value: string) => Promise<void>;
    signInWithNextcloud: (signal: AbortSignal) => Promise<boolean>;
    testConnection: (signal: AbortSignal) => Promise<boolean>;
    updateDefinitions: () => void;
}

interface AbortableActionHandle {
    cancel: (resetUi?: boolean) => boolean;
    dispose: () => void;
    isActive: () => boolean;
    isDisposed: () => boolean;
    run: <T>(onStart: () => void, work: (signal: AbortSignal) => Promise<T>) => Promise<AbortableActionResult<T>>;
}

interface AbortableActionResult<T> {
    aborted: boolean;
    started: boolean;
    value: T | undefined;
}

type ControlSlot =
    | "forceFullScan"
    | "openSyncLog"
    | "previewSync"
    | "remoteBaseDir"
    | "resetSyncIndex"
    | "resolvedUrlPreview"
    | "serverUrl"
    | "signIn"
    | "testConnection"
    | "username";

interface TextSettingControlOptions {
    configureText: (text: TextComponent) => void;
    isUrl?: boolean;
    onBlur?: (inputEl: HTMLInputElement) => void;
}

function abortIfActive(controller: AbortController | null): void {
    if (controller !== null && !controller.signal.aborted) {
        controller.abort();
    }
}

function applyMobileLowercaseInputAttributes(inputEl: HTMLInputElement, isUrl: boolean = false): void {
    inputEl.autocapitalize = "none";
    inputEl.setAttribute("autocapitalize", "none");
    inputEl.setAttribute("autocorrect", "off");
    inputEl.autocomplete = "off";
    inputEl.spellcheck = false;
    if (isUrl) {
        inputEl.inputMode = "url";
        inputEl.setAttribute("inputmode", "url");
    }
}

function createAbortableAction(onResetUi?: () => void): AbortableActionHandle {
    let activeController: AbortController | null = null;
    let disposed: boolean = false;
    const cancel = (resetUi: boolean = true): boolean => {
        if (activeController === null) {
            return false;
        }
        const controller: AbortController = activeController;
        activeController = null;
        abortIfActive(controller);
        if (resetUi && !disposed) {
            onResetUi?.();
        }
        return true;
    };
    return {
        cancel,
        dispose: (): void => {
            if (disposed) {
                return;
            }
            disposed = true;
            const controller: AbortController | null = activeController;
            activeController = null;
            abortIfActive(controller);
        },
        isActive: (): boolean => activeController !== null,
        isDisposed: (): boolean => disposed,
        run: async <T>(
            onStart: () => void,
            work: (signal: AbortSignal) => Promise<T>
        ): Promise<AbortableActionResult<T>> => {
            if (disposed) {
                return { aborted: true, started: false, value: undefined };
            }
            const controller: AbortController = new AbortController();
            activeController = controller;
            onStart();
            try {
                const value: T = await work(controller.signal);
                return { aborted: controller.signal.aborted, started: true, value };
            } finally {
                if (activeController === controller) {
                    activeController = null;
                    if (!disposed) {
                        onResetUi?.();
                    }
                }
            }
        }
    };
}

export class SettingsControlManager {
    private activeSignInCanceller: (() => void) | null = null;
    private draftFromInputKey: DraftSettingKey | null = null;
    private readonly drafts: Map<DraftSettingKey, string> = new Map<DraftSettingKey, string>();
    private readonly host: SettingsControlHost;
    private readonly inputEls: Map<DraftSettingKey, HTMLInputElement> = new Map<DraftSettingKey, HTMLInputElement>();
    private resolvedUrlEl: HTMLElement | null = null;
    private readonly slotCleanups: Map<ControlSlot, () => void> = new Map<ControlSlot, () => void>();

    public constructor(host: SettingsControlHost) {
        this.host = host;
    }

    private async applyPickedRemoteBaseDir(selectedPath: string): Promise<void> {
        let pendingSave: Promise<void> = Promise.resolve();
        try {
            pendingSave = this.host.setControlValue("remoteBaseDir", selectedPath);
        } catch (err: unknown) {
            log.error('Failed to update setting "remoteBaseDir":', err);
            return;
        }
        const remoteDirInput: HTMLInputElement | undefined = this.inputEls.get("remoteBaseDir");
        if (remoteDirInput !== undefined) {
            remoteDirInput.value = this.host.getSettings().remoteBaseDir;
        }
        try {
            await pendingSave;
        } catch (err: unknown) {
            log.error('Failed to save setting "remoteBaseDir":', err);
        }
    }

    public attachForceFullScanButton(setting: Setting): () => void {
        this.disposeSlot("forceFullScan");
        return this.bindBusyActionButton(
            "forceFullScan",
            setting,
            "Run full scan",
            "Scanning...",
            "run full remote scan",
            (): Promise<unknown> => this.host.forceFullScan()
        );
    }

    public attachOpenSyncLogButton(setting: Setting): () => void {
        this.disposeSlot("openSyncLog");
        return this.bindBusyActionButton(
            "openSyncLog",
            setting,
            "Open sync log",
            "Opening...",
            "open sync log",
            (): Promise<void> => this.host.openSyncLog()
        );
    }

    public attachPreviewSyncButton(setting: Setting): () => void {
        this.disposeSlot("previewSync");
        return this.bindBusyActionButton(
            "previewSync",
            setting,
            "Preview changes",
            "Previewing...",
            "preview sync changes",
            (): Promise<unknown> => this.host.previewSync()
        );
    }

    public attachRemoteBaseDirControl(setting: Setting): () => void {
        this.disposeSlot("remoteBaseDir");
        const cleanupText: () => void = this.bindTextControl(setting, "remoteBaseDir", {
            configureText: (text: TextComponent): void => {
                text.setPlaceholder(this.host.getVaultName());
            }
        });
        return this.bindAbortableButton(
            "remoteBaseDir",
            setting,
            (button: ButtonComponent): void => void button.setDisabled(false),
            (button: ButtonComponent, action: AbortableActionHandle): void => {
                button.setButtonText("Browse...").onClick(async (): Promise<void> => {
                    if (action.isDisposed() || action.isActive()) {
                        return;
                    }
                    const result = await action.run(
                        (): void => void button.setDisabled(true),
                        (signal: AbortSignal): Promise<string | null> =>
                            this.host.browseRemoteFolders(
                                this.drafts.get("remoteBaseDir") ?? this.host.getSettings().remoteBaseDir,
                                signal
                            )
                    );
                    const selectedPath: string | null | undefined = result.value;
                    if (
                        !result.started || result.aborted || action.isDisposed() ||
                        selectedPath === undefined || selectedPath === null || selectedPath.trim() === ""
                    ) {
                        return;
                    }
                    await this.applyPickedRemoteBaseDir(selectedPath);
                });
            },
            cleanupText
        );
    }

    public attachResetSyncIndexButton(setting: Setting): () => void {
        this.disposeSlot("resetSyncIndex");
        return this.bindBusyActionButton(
            "resetSyncIndex",
            setting,
            "Reset index",
            "Resetting...",
            "reset local sync index",
            (): Promise<boolean> => this.host.resetSyncIndex(),
            true
        );
    }

    public attachResolvedUrlPreview(setting: Setting): () => void {
        this.disposeSlot("resolvedUrlPreview");
        setting.settingEl.classList.add("vaultdav-settings-endpoint-row");
        const previewEl: HTMLElement = setting.descEl.createDiv({ cls: "vaultdav-settings-endpoint-preview" });
        this.resolvedUrlEl = previewEl;
        this.refreshResolvedUrlPreview();
        return this.registerSlotCleanup("resolvedUrlPreview", (): void => {
            if (this.resolvedUrlEl === previewEl) {
                this.resolvedUrlEl = null;
            }
        });
    }

    public attachServerUrlControl(setting: Setting): () => void {
        this.disposeSlot("serverUrl");
        const cleanupText: () => void = this.bindTextControl(setting, "url", {
            configureText: (text: TextComponent): void => {
                text.setPlaceholder("https://cloud.example.com");
            },
            isUrl: true,
            onBlur: (inputEl: HTMLInputElement): void => {
                const rawValue: string = inputEl.value;
                if (rawValue.trim() === "") {
                    this.drafts.delete("url");
                    this.refreshResolvedUrlPreview();
                    return;
                }
                const normalized: string = sanitizeServerUrl(rawValue);
                if (normalized !== "") {
                    if (inputEl.value !== normalized) {
                        inputEl.value = normalized;
                    }
                    this.drafts.delete("url");
                    this.refreshResolvedUrlPreview();
                }
            }
        });
        return this.registerSlotCleanup("serverUrl", cleanupText);
    }

    public attachSignInButton(setting: Setting): () => void {
        this.disposeSlot("signIn");
        let cancelActive: (() => void) | null = null;
        return this.bindAbortableButton(
            "signIn",
            setting,
            (button: ButtonComponent): void => void button.setButtonText("Sign in with Nextcloud"),
            (button: ButtonComponent, action: AbortableActionHandle): void => {
                cancelActive = (): void => void action.cancel();
                this.activeSignInCanceller = cancelActive;
                button.setButtonText("Sign in with Nextcloud").onClick(async (): Promise<void> => {
                    if (action.isDisposed() || action.cancel()) {
                        return;
                    }
                    const result = await action.run(
                        (): void => void button.setButtonText("Cancel sign-in"),
                        (signal: AbortSignal): Promise<boolean> => this.host.signInWithNextcloud(signal)
                    );
                    if (result.started && result.value === true && !result.aborted && !action.isDisposed()) {
                        this.syncSignInSuccessFields();
                    }
                });
            },
            (): void => {
                if (cancelActive !== null && this.activeSignInCanceller === cancelActive) {
                    this.activeSignInCanceller = null;
                }
            }
        );
    }

    public attachTestConnectionButton(setting: Setting): () => void {
        this.disposeSlot("testConnection");
        return this.bindAbortableButton(
            "testConnection",
            setting,
            (button: ButtonComponent): void => void button.setDisabled(false).setButtonText("Test connection"),
            (button: ButtonComponent, action: AbortableActionHandle): void => {
                button.setButtonText("Test connection").setCta().onClick(async (): Promise<void> => {
                    if (action.isDisposed()) {
                        return;
                    }
                    action.cancel(false);
                    await action.run(
                        (): void => void button.setDisabled(true).setButtonText("Testing..."),
                        (signal: AbortSignal): Promise<boolean> => this.host.testConnection(signal)
                    );
                });
            }
        );
    }

    public attachUsernameControl(setting: Setting): () => void {
        this.disposeSlot("username");
        const cleanupText: () => void = this.bindTextControl(setting, "username", {
            configureText: (text: TextComponent): void => void text.setPlaceholder("Enter username")
        });
        return this.registerSlotCleanup("username", cleanupText);
    }

    private bindAbortableButton(
        slot: ControlSlot,
        setting: Setting,
        onResetUi: (button: ButtonComponent) => void,
        configureButton: (button: ButtonComponent, action: AbortableActionHandle) => void,
        onDispose?: () => void
    ): () => void {
        let buttonRef: ButtonComponent | null = null;
        const action: AbortableActionHandle = createAbortableAction((): void => {
            if (buttonRef !== null) {
                onResetUi(buttonRef);
            }
        });
        setting.addButton((button: ButtonComponent) => {
            buttonRef = button;
            configureButton(button, action);
            return button;
        });
        return this.registerSlotCleanup(slot, (): void => {
            action.dispose();
            onDispose?.();
        });
    }

    private bindBusyActionButton(
        slot: ControlSlot,
        setting: Setting,
        idleText: string,
        busyText: string,
        actionLabel: string,
        work: () => Promise<unknown>,
        destructive: boolean = false
    ): () => void {
        return this.bindAbortableButton(
            slot,
            setting,
            (button: ButtonComponent): void => {
                button.setDisabled(false).setButtonText(idleText);
            },
            (button: ButtonComponent, action: AbortableActionHandle): void => {
                button.setButtonText(idleText);
                if (destructive) {
                    button.setDestructive();
                }
                button.onClick(async (): Promise<void> => {
                    if (action.isDisposed() || action.isActive()) {
                        return;
                    }
                    try {
                        await action.run(
                            (): void => {
                                button.setDisabled(true).setButtonText(busyText);
                            },
                            async (): Promise<void> => {
                                await work();
                            }
                        );
                    } catch (err: unknown) {
                        log.error(`Failed to ${actionLabel}:`, err);
                    }
                });
            }
        );
    }

    private bindTextControl(
        setting: Setting,
        key: DraftSettingKey,
        options: TextSettingControlOptions
    ): () => void {
        this.drafts.delete(key);
        let inputEl: HTMLInputElement | null = null;
        const blurListener: (() => void) | null = options.onBlur !== undefined
            ? (): void => {
                  if (inputEl !== null) {
                      options.onBlur?.(inputEl);
                  }
              }
            : null;
        setting.addText((text: TextComponent) => {
            inputEl = text.inputEl;
            this.inputEls.set(key, text.inputEl);
            applyMobileLowercaseInputAttributes(text.inputEl, options.isUrl === true);
            if (blurListener !== null) {
                text.inputEl.addEventListener("blur", blurListener);
            }
            options.configureText(text);
            return text
                .setValue(this.host.getSettings()[key])
                .onChange((value: string): Promise<void> => this.handleTextControlChange(key, value));
        });
        return (): void => {
            if (inputEl !== null) {
                if (blurListener !== null) {
                    inputEl.removeEventListener("blur", blurListener);
                }
                if (this.inputEls.get(key) === inputEl) {
                    this.inputEls.delete(key);
                }
            }
            this.drafts.delete(key);
        };
    }

    public cancelActiveSignIn(): void {
        this.activeSignInCanceller?.();
    }

    public clearDraftIfExternal(key: DraftSettingKey): void {
        if (this.draftFromInputKey !== key) {
            this.drafts.delete(key);
        }
    }

    public disposeAll(): void {
        const cleanups: Array<() => void> = Array.from(this.slotCleanups.values());
        this.slotCleanups.clear();
        for (const cleanup of cleanups) {
            cleanup();
        }
        this.activeSignInCanceller = null;
        this.draftFromInputKey = null;
        this.drafts.clear();
        this.inputEls.clear();
        this.resolvedUrlEl = null;
    }

    public disposeSignIn(): void {
        this.disposeSlot("signIn");
    }

    private disposeSlot(slot: ControlSlot): void {
        const existing: (() => void) | undefined = this.slotCleanups.get(slot);
        if (existing !== undefined) {
            this.slotCleanups.delete(slot);
            existing();
        }
    }

    private async handleTextControlChange(key: DraftSettingKey, value: string): Promise<void> {
        let pendingSave: Promise<void> = Promise.resolve();
        this.draftFromInputKey = key;
        this.drafts.set(key, value);
        try {
            pendingSave = this.host.setControlValue(key, value);
        } catch (err: unknown) {
            log.error(`Failed to update setting "${key}":`, err);
            return;
        } finally {
            if (this.draftFromInputKey === key) {
                this.draftFromInputKey = null;
            }
        }
        try {
            await pendingSave;
        } catch (err: unknown) {
            log.error(`Failed to save setting "${key}":`, err);
        }
    }

    public refreshResolvedUrlPreview(): void {
        if (this.resolvedUrlEl === null) {
            return;
        }
        const settings: Readonly<VaultDavSettings> = this.host.getSettings();
        const preview: WebDavUrlPreview = resolveWebDavUrlPreview(
            this.drafts.get("url") ?? settings.url,
            this.drafts.get("username") ?? settings.username,
            this.drafts.get("remoteBaseDir") ?? settings.remoteBaseDir,
            this.host.getVaultName(),
            this.host.getConfigDir(),
            settings.serverTarget
        );
        this.resolvedUrlEl.textContent = preview.text;
        this.resolvedUrlEl.classList.toggle("is-error", preview.isError);
        this.resolvedUrlEl.classList.toggle("is-placeholder", !preview.isReady && !preview.isError);
    }

    private registerSlotCleanup(slot: ControlSlot, disposeBody: () => void): () => void {
        let disposed: boolean = false;
        const cleanup = (): void => {
            if (disposed) {
                return;
            }
            disposed = true;
            if (this.slotCleanups.get(slot) === cleanup) {
                this.slotCleanups.delete(slot);
            }
            disposeBody();
        };
        this.slotCleanups.set(slot, cleanup);
        return cleanup;
    }

    private syncSignInSuccessFields(): void {
        const settings: Readonly<VaultDavSettings> = this.host.getSettings();
        this.drafts.delete("url");
        this.drafts.delete("username");
        const urlInput: HTMLInputElement | undefined = this.inputEls.get("url");
        if (urlInput !== undefined) {
            urlInput.value = settings.url;
        }
        const usernameInput: HTMLInputElement | undefined = this.inputEls.get("username");
        if (usernameInput !== undefined) {
            usernameInput.value = settings.username;
        }
        this.refreshResolvedUrlPreview();
        this.host.updateDefinitions();
    }
}
