import type { App } from "obsidian";
import { log } from "../log";
import type { ActiveCredentialsResult } from "../settings_store";
import {
    type ConnectionCheckResult,
    isSyncCancelledError,
    type RemoteQuotaInfo,
    type VaultDavSettings
} from "../types";
import { browseRemoteFolderModal } from "../ui/folder_browser_modal";
import type { WebDavClient } from "../webdav/client";
import { resolveClientCapabilities } from "../webdav/targets/registry";
import {
    notifyTestConnectionFailureState,
    notifyTestConnectionResult
} from "./coordinator_results";

export interface CoordinatorProbeHost {
    app: App;
    createWebDavClient: (
        resolvedSettings: VaultDavSettings,
        appPassword: string
    ) => WebDavClient;
    getLifecycleVersion: () => number;
    getResolvedSettings: () => VaultDavSettings;
    getSettings: () => VaultDavSettings;
    isUnloaded: () => boolean;
    resolveActiveCredentials: () => ActiveCredentialsResult;
}

export class SyncProbeRunner {
    private readonly activeConnectionProbes: Set<AbortController> =
        new Set<AbortController>();
    private readonly host: CoordinatorProbeHost;

    public constructor(host: CoordinatorProbeHost) {
        this.host = host;
    }

    public abortProbes(): void {
        for (const probeController of [...this.activeConnectionProbes]) {
            this.activeConnectionProbes.delete(probeController);
            if (!probeController.signal.aborted) {
                probeController.abort();
            }
        }
    }

    public async browseRemoteFolders(
        initialPath?: string,
        externalSignal?: AbortSignal
    ): Promise<string | null> {
        return await this.runLinkedProbe<string | null>(
            externalSignal,
            null,
            "Remote folder browser failed:",
            (msg: string): string => `Could not open folder browser: ${msg}`,
            async (
                client: WebDavClient,
                controller: AbortController
            ): Promise<string | null> =>
                await browseRemoteFolderModal(
                    this.host.app,
                    client,
                    initialPath ?? this.host.getSettings().remoteBaseDir,
                    this.host.app.vault.configDir,
                    controller.signal
                )
        );
    }

    private isStale(version: number): boolean {
        return (
            this.host.isUnloaded() ||
            this.host.getLifecycleVersion() !== version
        );
    }

    private async probeOptionalQuota(
        client: WebDavClient,
        controller: AbortController,
        testVersion: number
    ): Promise<{ cancelled: boolean; quota: RemoteQuotaInfo | null }> {
        if (!resolveClientCapabilities(client).supportsQuota) {
            return { cancelled: false, quota: null };
        }
        try {
            const quota: RemoteQuotaInfo | null = await client.getQuota(
                controller.signal
            );
            if (this.isStale(testVersion) || controller.signal.aborted) {
                return { cancelled: true, quota: null };
            }
            return { cancelled: false, quota };
        } catch (quotaErr: unknown) {
            if (
                this.isStale(testVersion) ||
                controller.signal.aborted ||
                isSyncCancelledError(quotaErr)
            ) {
                return { cancelled: true, quota: null };
            }
            log.debug("Storage quota probe failed:", quotaErr);
            return { cancelled: false, quota: null };
        }
    }

    private async runLinkedProbe<T>(
        externalSignal: AbortSignal | undefined,
        fallback: T,
        errorLogMessage: string,
        formatErrorNotice: (message: string) => string,
        execute: (
            client: WebDavClient,
            controller: AbortController,
            probeVersion: number
        ) => Promise<T>
    ): Promise<T> {
        if (this.host.isUnloaded() || externalSignal?.aborted === true) {
            return fallback;
        }
        const probeVersion: number = this.host.getLifecycleVersion();
        const creds: ActiveCredentialsResult =
            this.host.resolveActiveCredentials();
        if (creds.failureState !== null) {
            notifyTestConnectionFailureState(creds.failureState);
            return fallback;
        }

        const controller: AbortController = new AbortController();
        this.activeConnectionProbes.add(controller);
        const onExternalAbort = (): void => {
            if (!controller.signal.aborted) {
                controller.abort();
            }
        };
        if (externalSignal !== undefined) {
            externalSignal.addEventListener("abort", onExternalAbort, {
                once: true
            });
        }

        try {
            const client: WebDavClient = this.host.createWebDavClient(
                this.host.getResolvedSettings(),
                creds.appPassword
            );
            const outcome: T = await execute(client, controller, probeVersion);
            if (this.isStale(probeVersion) || controller.signal.aborted) {
                return fallback;
            }
            return outcome;
        } catch (err: unknown) {
            if (
                this.isStale(probeVersion) ||
                controller.signal.aborted ||
                isSyncCancelledError(err)
            ) {
                return fallback;
            }
            const msg: string =
                err instanceof Error ? err.message : String(err);
            log.error(errorLogMessage, err);
            log.notify(formatErrorNotice(msg));
            return fallback;
        } finally {
            this.activeConnectionProbes.delete(controller);
            if (externalSignal !== undefined) {
                externalSignal.removeEventListener("abort", onExternalAbort);
            }
        }
    }

    public async testConnection(
        externalSignal?: AbortSignal
    ): Promise<boolean> {
        return await this.runLinkedProbe<boolean>(
            externalSignal,
            false,
            "Connection test failed:",
            (msg: string): string => `Connection failed: ${msg}`,
            async (
                client: WebDavClient,
                controller: AbortController,
                testVersion: number
            ): Promise<boolean> => {
                const result: ConnectionCheckResult =
                    await client.probeConnection(controller.signal);
                if (this.isStale(testVersion) || controller.signal.aborted) {
                    return false;
                }
                if (!result.ok) {
                    return notifyTestConnectionResult(result);
                }
                const quotaOutcome: {
                    cancelled: boolean;
                    quota: RemoteQuotaInfo | null;
                } = await this.probeOptionalQuota(
                    client,
                    controller,
                    testVersion
                );
                if (quotaOutcome.cancelled) {
                    return false;
                }
                return notifyTestConnectionResult(result, quotaOutcome.quota);
            }
        );
    }
}
