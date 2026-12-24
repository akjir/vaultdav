import type { SecretStorage } from "obsidian";
import { log } from "./log";
import {
    DEFAULT_APP_PASSWORD_SECRET_ID,
    hasEmbeddedUrlCredentials,
    hasServerUrlQueryOrHash,
    resolveRemoteBaseDir,
    sanitizeAppPassword,
    sanitizeSecretId,
    sanitizeServerTarget,
    sanitizeServerUrl,
    sanitizeSettings,
    sanitizeUsername
} from "./settings_schema";
import type { VaultDavSettings, WebDavClientConfig } from "./types";

export interface ActiveCredentialsResult {
    appPassword: string;
    failureState: AutoConfigFailureState | null;
}

export type AutoConfigFailureState =
    | "missing_app_password"
    | "missing_secret_storage"
    | "unconfigured";

export interface StoredAppPasswordResult {
    readonly previousSecretValue: string | null;
    readonly reusedExistingSlot: boolean;
    readonly secretId: string;
}

interface SettingsStoreHost {
    getConfigDir: () => string;
    getLifecycleVersion: () => number;
    getSecretStorage: () => SecretStorage | null | undefined;
    getVaultName: () => string;
    isUnloaded: () => boolean;
    loadData: () => Promise<unknown>;
    saveData: (data: VaultDavSettings) => Promise<void>;
}

const MAX_MIGRATION_SECRET_ATTEMPTS: number = 1000;

export class SettingsStore {
    private readonly host: SettingsStoreHost;
    private settingsQueueTail: Promise<void> | null = null;

    public constructor(host: SettingsStoreHost) {
        this.host = host;
    }

    private enqueueSettingsTask<T>(task: () => Promise<T>): Promise<T> {
        const previous: Promise<void> | null = this.settingsQueueTail;
        if (previous === null) {
            let resolveTail: () => void = (): void => undefined;
            const currentTail: Promise<void> = new Promise<void>(
                (resolve: () => void): void => {
                    resolveTail = resolve;
                }
            );
            this.settingsQueueTail = currentTail;
            const nextPromise: Promise<T> = this.invokeTaskSafely(task);
            const finalizeTail = (): void => {
                if (this.settingsQueueTail === currentTail) {
                    this.settingsQueueTail = null;
                }
                resolveTail();
            };
            void nextPromise.then(finalizeTail, finalizeTail);
            return nextPromise;
        }
        const nextPromise: Promise<T> = previous.then(task, task);
        const finalizeQueuedTail = (): void => {
            if (this.settingsQueueTail === wrappedTail) {
                this.settingsQueueTail = null;
            }
        };
        const wrappedTail: Promise<void> = nextPromise.then(
            finalizeQueuedTail,
            finalizeQueuedTail
        );
        this.settingsQueueTail = wrappedTail;
        return nextPromise;
    }

    private findAvailableSecretId(
        storage: SecretStorage,
        appPassword: string
    ): { secretId: string; shouldWrite: boolean } | null {
        const rawList: unknown =
            typeof storage.listSecrets === "function"
                ? storage.listSecrets()
                : [];
        const listedIds: ReadonlySet<string> = new Set<string>(
            Array.isArray(rawList)
                ? rawList.filter(
                      (entry: unknown): entry is string =>
                          typeof entry === "string"
                  )
                : []
        );
        for (
            let attempt: number = 1;
            attempt <= MAX_MIGRATION_SECRET_ATTEMPTS;
            attempt += 1
        ) {
            const candidate: string =
                attempt === 1
                    ? DEFAULT_APP_PASSWORD_SECRET_ID
                    : `${DEFAULT_APP_PASSWORD_SECRET_ID}-${attempt}`;
            const existingValue: string | null | undefined =
                storage.getSecret(candidate);
            if (
                typeof existingValue === "string" &&
                sanitizeAppPassword(existingValue) === appPassword
            ) {
                return { secretId: candidate, shouldWrite: false };
            }
            const isAvailableSlot: boolean =
                existingValue === null ||
                existingValue === undefined ||
                (typeof existingValue === "string" &&
                    sanitizeAppPassword(existingValue) === "");
            if (!listedIds.has(candidate) && isAvailableSlot) {
                return { secretId: candidate, shouldWrite: true };
            }
        }
        return null;
    }

    public getAppPassword(settings: VaultDavSettings): string {
        const secretId: string = sanitizeSecretId(settings.appPasswordSecret);
        if (secretId === "") {
            return "";
        }
        const storage: SecretStorage | null = this.getSecretStorage();
        if (storage === null) {
            return "";
        }
        return this.readSecretPassword(storage, secretId);
    }

    public getResolvedClientConfig(
        resolvedSettings: VaultDavSettings,
        appPassword: string
    ): WebDavClientConfig {
        return {
            appPassword,
            chunkSizeMB: resolvedSettings.chunkSizeMB,
            chunkingThresholdMB: resolvedSettings.chunkingThresholdMB,
            maxConcurrency: resolvedSettings.maxConcurrency,
            remoteBaseDir: resolvedSettings.remoteBaseDir,
            requestTimeoutSeconds: resolvedSettings.requestTimeoutSeconds,
            target: sanitizeServerTarget(resolvedSettings.serverTarget),
            url: resolvedSettings.url,
            username: resolvedSettings.username
        };
    }

    public getResolvedSettings(settings: VaultDavSettings): VaultDavSettings {
        const configDir: string = this.host.getConfigDir();
        const sanitized: VaultDavSettings = sanitizeSettings(
            settings,
            configDir
        );
        const fallbackBaseDir: string = resolveRemoteBaseDir(
            sanitized.remoteBaseDir,
            this.host.getVaultName(),
            configDir
        );
        return {
            ...sanitized,
            remoteBaseDir: fallbackBaseDir
        };
    }

    private getSecretStorage(): SecretStorage | null {
        const storage: SecretStorage | null | undefined =
            this.host.getSecretStorage();
        if (
            storage === undefined ||
            storage === null ||
            typeof storage.getSecret !== "function" ||
            typeof storage.setSecret !== "function"
        ) {
            return null;
        }
        return storage;
    }

    public hasSecretStorage(): boolean {
        return this.getSecretStorage() !== null;
    }

    private async invokeTaskSafely<T>(task: () => Promise<T>): Promise<T> {
        return await task();
    }

    public isConfigured(settings: VaultDavSettings): boolean {
        return this.resolveActiveCredentials(settings).failureState === null;
    }

    public async loadSettings(
        applySettings: (settings: VaultDavSettings) => void
    ): Promise<void> {
        const loadVersion: number = this.host.getLifecycleVersion();
        const loaded: unknown = await this.host.loadData();
        if (
            this.host.isUnloaded() ||
            this.host.getLifecycleVersion() !== loadVersion
        ) {
            return;
        }
        const record: Record<string, unknown> =
            typeof loaded === "object" && loaded !== null
                ? (loaded as Record<string, unknown>)
                : {};
        const configDir: string = this.host.getConfigDir();
        const sanitized: VaultDavSettings = sanitizeSettings(record, configDir);

        const rawUrl: string =
            Object.hasOwn(record, "url") && typeof record.url === "string"
                ? record.url
                : "";
        const hadEmbeddedUrlCredentials: boolean =
            rawUrl !== "" &&
            (hasEmbeddedUrlCredentials(rawUrl) ||
                (sanitized.url === "" && rawUrl.includes("@")));
        const hadQueryOrHashUrl: boolean =
            rawUrl !== "" && hasServerUrlQueryOrHash(rawUrl);

        const hasLegacyPasswordField: boolean = Object.hasOwn(
            record,
            "appPassword"
        );
        const legacyAppPassword: string =
            hasLegacyPasswordField && typeof record.appPassword === "string"
                ? sanitizeAppPassword(record.appPassword)
                : "";
        let shouldPersistScrubbedSettings: boolean =
            hadEmbeddedUrlCredentials || hadQueryOrHashUrl;
        let migratedSecretId: string | null = null;

        if (hasLegacyPasswordField) {
            if (legacyAppPassword === "") {
                shouldPersistScrubbedSettings = true;
            } else {
                migratedSecretId = this.migrateLegacyAppPassword(
                    legacyAppPassword,
                    sanitized.appPasswordSecret
                );
                if (migratedSecretId !== null) {
                    sanitized.appPasswordSecret = migratedSecretId;
                    shouldPersistScrubbedSettings = true;
                }
            }
        }

        const legacyMigrationFailed: boolean =
            hasLegacyPasswordField &&
            legacyAppPassword !== "" &&
            migratedSecretId === null;

        applySettings(sanitized);

        if (legacyMigrationFailed) {
            if (shouldPersistScrubbedSettings) {
                log.warn(
                    "Preserving plugin data without scrubbing URL parameters because legacy app password migration failed."
                );
            }
            return;
        }

        if (
            shouldPersistScrubbedSettings &&
            !this.host.isUnloaded() &&
            this.host.getLifecycleVersion() === loadVersion
        ) {
            try {
                await this.persistSettingsData(sanitized);
            } catch (err: unknown) {
                log.error(
                    "Failed to remove legacy plaintext credentials from plugin data:",
                    err
                );
            }
        }
    }

    private migrateLegacyAppPassword(
        legacyAppPassword: string,
        existingSecretId: string
    ): string | null {
        const storage: SecretStorage | null = this.getSecretStorage();
        if (storage === null) {
            log.warn(
                "Obsidian 1.13.2 or newer is required to migrate the stored app password into secret storage."
            );
            return null;
        }
        try {
            const resolved: { secretId: string; shouldWrite: boolean } | null =
                this.resolveMigrationSecretId(
                    storage,
                    existingSecretId,
                    legacyAppPassword
                );
            if (resolved === null) {
                log.warn(
                    "Unable to allocate an unused secret ID for legacy app password migration."
                );
                return null;
            }
            if (resolved.shouldWrite) {
                storage.setSecret(resolved.secretId, legacyAppPassword);
                const verified: string | null = storage.getSecret(
                    resolved.secretId
                );
                if (
                    typeof verified !== "string" ||
                    sanitizeAppPassword(verified) !== legacyAppPassword
                ) {
                    log.error(
                        "Failed to verify migrated app password in secret storage."
                    );
                    return null;
                }
            }
            return resolved.secretId;
        } catch {
            log.error(
                "Failed to migrate legacy app password to secret storage."
            );
            return null;
        }
    }

    public persistSettingsData(
        settingsOrGetter: VaultDavSettings | (() => VaultDavSettings)
    ): Promise<boolean> {
        if (this.host.isUnloaded()) {
            return Promise.resolve(false);
        }
        const saveVersion: number = this.host.getLifecycleVersion();
        return this.enqueueSettingsTask(async (): Promise<boolean> => {
            if (
                this.host.isUnloaded() ||
                this.host.getLifecycleVersion() !== saveVersion
            ) {
                return false;
            }
            const rawSettings: VaultDavSettings =
                typeof settingsOrGetter === "function"
                    ? settingsOrGetter()
                    : settingsOrGetter;
            const snapshot: VaultDavSettings = sanitizeSettings(
                rawSettings,
                this.host.getConfigDir()
            );
            await this.host.saveData(snapshot);
            return true;
        });
    }

    private readSecretPassword(
        storage: SecretStorage,
        secretId: string
    ): string {
        try {
            const storedSecret: string | null = storage.getSecret(secretId);
            if (typeof storedSecret !== "string") {
                return "";
            }
            return sanitizeAppPassword(storedSecret);
        } catch {
            log.warn("Failed to read app password from secret storage.");
            return "";
        }
    }

    public resolveActiveCredentials(
        settings: VaultDavSettings
    ): ActiveCredentialsResult {
        const storage: SecretStorage | null = this.getSecretStorage();
        if (storage === null) {
            return {
                appPassword: "",
                failureState: "missing_secret_storage"
            };
        }
        const secretId: string = sanitizeSecretId(settings.appPasswordSecret);
        if (
            typeof settings.url !== "string" ||
            sanitizeServerUrl(settings.url) === "" ||
            typeof settings.username !== "string" ||
            sanitizeUsername(settings.username) === "" ||
            secretId === ""
        ) {
            return {
                appPassword: "",
                failureState: "unconfigured"
            };
        }
        const appPassword: string = this.readSecretPassword(storage, secretId);
        if (appPassword === "") {
            return {
                appPassword: "",
                failureState: "missing_app_password"
            };
        }
        return {
            appPassword,
            failureState: null
        };
    }

    private resolveMigrationSecretId(
        storage: SecretStorage,
        existingSecretId: string,
        legacyAppPassword: string
    ): { secretId: string; shouldWrite: boolean } | null {
        if (existingSecretId !== "") {
            const existingSecret: string | null =
                storage.getSecret(existingSecretId);
            if (
                typeof existingSecret === "string" &&
                sanitizeAppPassword(existingSecret) !== ""
            ) {
                return { secretId: existingSecretId, shouldWrite: false };
            }
            return { secretId: existingSecretId, shouldWrite: true };
        }
        return this.findAvailableSecretId(storage, legacyAppPassword);
    }

    public restoreAppPassword(
        stored: StoredAppPasswordResult,
        expectedCurrentPassword?: string
    ): boolean {
        if (
            !stored.reusedExistingSlot ||
            stored.previousSecretValue === null
        ) {
            return false;
        }
        const secretId: string = sanitizeSecretId(stored.secretId);
        if (secretId === "") {
            return false;
        }
        const storage: SecretStorage | null = this.getSecretStorage();
        if (storage === null) {
            return false;
        }
        try {
            if (expectedCurrentPassword !== undefined) {
                const expectedSanitized: string = sanitizeAppPassword(
                    expectedCurrentPassword
                );
                const currentRaw: string | null = storage.getSecret(secretId);
                if (
                    expectedSanitized === "" ||
                    typeof currentRaw !== "string" ||
                    sanitizeAppPassword(currentRaw) !== expectedSanitized
                ) {
                    return false;
                }
            }
            storage.setSecret(secretId, stored.previousSecretValue);
            const verified: string | null = storage.getSecret(secretId);
            if (verified !== stored.previousSecretValue) {
                log.error(
                    "Failed to verify restored app password in secret storage."
                );
                return false;
            }
            return true;
        } catch {
            log.error(
                "Failed to restore previous app password in secret storage."
            );
            return false;
        }
    }

    public runSerializedSettingsMutation<T>(
        mutator: (
            persistSnapshot: (snapshot: VaultDavSettings) => Promise<boolean>
        ) => Promise<T>
    ): Promise<T> {
        const mutationVersion: number = this.host.getLifecycleVersion();
        const persistSnapshot = async (
            snapshot: VaultDavSettings
        ): Promise<boolean> => {
            if (
                this.host.isUnloaded() ||
                this.host.getLifecycleVersion() !== mutationVersion
            ) {
                return false;
            }
            const sanitized: VaultDavSettings = sanitizeSettings(
                snapshot,
                this.host.getConfigDir()
            );
            await this.host.saveData(sanitized);
            return (
                !this.host.isUnloaded() &&
                this.host.getLifecycleVersion() === mutationVersion
            );
        };
        return this.enqueueSettingsTask((): Promise<T> =>
            mutator(persistSnapshot)
        );
    }

    public storeAppPassword(
        appPassword: string,
        existingSecretId: string = ""
    ): string | null {
        const stored: StoredAppPasswordResult | null =
            this.storeAppPasswordWithRollback(appPassword, existingSecretId);
        return stored === null ? null : stored.secretId;
    }

    public storeAppPasswordWithRollback(
        appPassword: string,
        existingSecretId: string = ""
    ): StoredAppPasswordResult | null {
        const storage: SecretStorage | null = this.getSecretStorage();
        if (storage === null) {
            return null;
        }
        const sanitizedPassword: string = sanitizeAppPassword(appPassword);
        if (sanitizedPassword === "") {
            return null;
        }
        const sanitizedExistingId: string = sanitizeSecretId(existingSecretId);
        try {
            let previousSecretValue: string | null = null;
            let reusedExistingSlot: boolean = false;
            let secretId: string = sanitizedExistingId;
            let shouldWrite: boolean = true;
            if (secretId !== "") {
                reusedExistingSlot = true;
                const existingRaw: string | null | undefined =
                    storage.getSecret(secretId);
                if (
                    typeof existingRaw === "string" &&
                    sanitizeAppPassword(existingRaw) !== ""
                ) {
                    previousSecretValue = existingRaw;
                }
            } else {
                const resolved: {
                    secretId: string;
                    shouldWrite: boolean;
                } | null = this.findAvailableSecretId(
                    storage,
                    sanitizedPassword
                );
                if (resolved === null) {
                    log.warn(
                        "Unable to allocate an unused secret ID for the app password."
                    );
                    return null;
                }
                secretId = resolved.secretId;
                shouldWrite = resolved.shouldWrite;
            }
            if (shouldWrite) {
                storage.setSecret(secretId, sanitizedPassword);
                const verified: string | null = storage.getSecret(secretId);
                if (
                    typeof verified !== "string" ||
                    sanitizeAppPassword(verified) !== sanitizedPassword
                ) {
                    log.error(
                        "Failed to verify stored app password in secret storage."
                    );
                    return null;
                }
            }
            return Object.freeze<StoredAppPasswordResult>({
                previousSecretValue,
                reusedExistingSlot,
                secretId
            });
        } catch {
            log.error("Failed to store app password in secret storage.");
            return null;
        }
    }
}
