import { log } from "./log";
import { sanitizeServerUrl } from "./settings_schema";
import type { StoredAppPasswordResult } from "./settings_store";
import {
    isSyncCancelledError,
    isWebDavTimeoutError,
    type NextcloudLoginFlowCredentials,
    type NextcloudLoginFlowInit,
    type VaultDavSettings,
    type WebDavTargetId
} from "./types";
import { openExternalUrl } from "./ui/ui_utils";
import {
    initiateLoginFlow,
    pollLoginFlow
} from "./webdav/targets/nextcloud_login_flow";
import { getWebDavTarget } from "./webdav/targets/registry";

export interface LoginFlowHost {
    cancelSignIn: () => void;
    getActiveTargetId: () => WebDavTargetId;
    getLifecycleVersion: () => number;
    getSettings: () => VaultDavSettings;
    hasSecretStorage: () => boolean;
    isUnloaded: () => boolean;
    restoreAppPassword: (
        stored: StoredAppPasswordResult,
        expectedCurrentPassword?: string
    ) => boolean;
    saveSettings?: () => Promise<void>;
    saveSettingsPersisted: () => Promise<boolean>;
    storeAppPasswordWithRollback: (
        appPassword: string,
        existingSecretId?: string
    ) => StoredAppPasswordResult | null;
}

export class LoginFlowController {
    private readonly host: LoginFlowHost;
    private loginFlowController: AbortController | null = null;

    public constructor(host: LoginFlowHost) {
        this.host = host;
    }

    private async applySignedInCredentials(
        credentials: NextcloudLoginFlowCredentials,
        stored: StoredAppPasswordResult,
        flowVersion: number,
        signal: AbortSignal
    ): Promise<boolean> {
        const settings: VaultDavSettings = this.host.getSettings();
        const prevUrl: string = settings.url;
        const prevUsername: string = settings.username;
        const prevSecretId: string = settings.appPasswordSecret;
        settings.url = credentials.server;
        settings.username = credentials.loginName;
        settings.appPasswordSecret = stored.secretId;
        try {
            const persisted: boolean = await this.host.saveSettingsPersisted();
            if (!persisted) {
                this.rollbackSignedInCredentials(
                    credentials,
                    stored,
                    prevUrl,
                    prevUsername,
                    prevSecretId
                );
                return false;
            }
            return !this.isLoginFlowStale(flowVersion, signal);
        } catch (saveErr: unknown) {
            this.rollbackSignedInCredentials(
                credentials,
                stored,
                prevUrl,
                prevUsername,
                prevSecretId
            );
            if (!this.isLoginFlowStale(flowVersion, signal)) {
                log.error(
                    "Failed to save Nextcloud sign-in settings:",
                    saveErr
                );
                log.notify("Sign-in failed: could not save settings.");
            }
            return false;
        }
    }

    public cancelSignIn(): void {
        if (this.loginFlowController === null) {
            return;
        }
        const controller: AbortController = this.loginFlowController;
        this.loginFlowController = null;
        if (!controller.signal.aborted) {
            controller.abort();
        }
    }

    private isLoginFlowStale(
        flowVersion: number,
        signal?: AbortSignal
    ): boolean {
        return (
            this.host.isUnloaded() ||
            this.host.getLifecycleVersion() !== flowVersion ||
            signal?.aborted === true
        );
    }

    private openLoginFlowPage(loginUrl: string): boolean {
        if (openExternalUrl(loginUrl)) {
            return true;
        }
        log.error("Failed to open Nextcloud sign-in page.");
        log.notify("Could not open the sign-in page in your browser.");
        return false;
    }

    private rollbackSignedInCredentials(
        credentials: NextcloudLoginFlowCredentials,
        stored: StoredAppPasswordResult,
        prevUrl: string,
        prevUsername: string,
        prevSecretId: string
    ): void {
        const currentSettings: VaultDavSettings = this.host.getSettings();
        if (currentSettings.url === credentials.server) {
            currentSettings.url = prevUrl;
        }
        if (currentSettings.username === credentials.loginName) {
            currentSettings.username = prevUsername;
        }
        if (currentSettings.appPasswordSecret === stored.secretId) {
            currentSettings.appPasswordSecret = prevSecretId;
            this.host.restoreAppPassword(stored, credentials.appPassword);
        }
    }

    public async signInWithNextcloud(
        externalSignal?: AbortSignal
    ): Promise<boolean> {
        if (this.host.isUnloaded() || externalSignal?.aborted === true) {
            return false;
        }
        if (
            !getWebDavTarget(this.host.getActiveTargetId()).capabilities
                .supportsLoginFlowV2
        ) {
            return false;
        }
        if (!this.host.hasSecretStorage()) {
            log.notify(
                "Obsidian 1.13.2 or newer is required for secure password storage."
            );
            return false;
        }
        const serverUrl: string = sanitizeServerUrl(
            this.host.getSettings().url
        );
        if (serverUrl === "") {
            log.notify("Enter a valid server URL first.");
            return false;
        }
        const flowVersion: number = this.host.getLifecycleVersion();
        this.host.cancelSignIn();
        if (this.isLoginFlowStale(flowVersion, externalSignal)) {
            return false;
        }
        const controller: AbortController = new AbortController();
        this.loginFlowController = controller;
        let onExternalAbort: (() => void) | null = null;
        if (externalSignal !== undefined) {
            onExternalAbort = (): void => {
                if (!controller.signal.aborted) {
                    controller.abort();
                }
            };
            externalSignal.addEventListener("abort", onExternalAbort, {
                once: true
            });
        }
        try {
            const init: NextcloudLoginFlowInit = await initiateLoginFlow(
                serverUrl,
                controller.signal
            );
            if (this.isLoginFlowStale(flowVersion, controller.signal)) {
                return false;
            }
            if (!this.openLoginFlowPage(init.loginUrl)) {
                return false;
            }
            if (this.isLoginFlowStale(flowVersion, controller.signal)) {
                return false;
            }
            log.notify("Complete Nextcloud sign-in in your browser.");
            const credentials: NextcloudLoginFlowCredentials =
                await pollLoginFlow(init, controller.signal);
            if (
                this.isLoginFlowStale(flowVersion, controller.signal) ||
                !getWebDavTarget(this.host.getActiveTargetId()).capabilities
                    .supportsLoginFlowV2
            ) {
                return false;
            }
            const stored: StoredAppPasswordResult | null =
                this.host.storeAppPasswordWithRollback(
                    credentials.appPassword,
                    this.host.getSettings().appPasswordSecret
                );
            if (stored === null) {
                log.notify("Could not store the app password in secret storage.");
                return false;
            }
            const saved: boolean = await this.applySignedInCredentials(
                credentials,
                stored,
                flowVersion,
                controller.signal
            );
            if (
                !saved ||
                this.isLoginFlowStale(flowVersion, controller.signal)
            ) {
                return false;
            }
            log.notify("Signed in to Nextcloud.");
            return true;
        } catch (err: unknown) {
            if (
                this.isLoginFlowStale(flowVersion, controller.signal) ||
                isSyncCancelledError(err)
            ) {
                return false;
            }
            if (isWebDavTimeoutError(err)) {
                log.notify("Nextcloud sign-in timed out.");
                return false;
            }
            log.error("Nextcloud sign-in failed:", err);
            const message: string =
                err instanceof Error ? err.message.trim() : "";
            if (message !== "") {
                log.notify(`Sign-in failed: ${message}`);
            } else {
                log.notify("Sign-in failed.");
            }
            return false;
        } finally {
            if (this.loginFlowController === controller) {
                this.loginFlowController = null;
            }
            if (externalSignal !== undefined && onExternalAbort !== null) {
                externalSignal.removeEventListener("abort", onExternalAbort);
            }
        }
    }
}
