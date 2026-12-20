import type {
    AutoSyncEligibility,
    AutoSyncEligibilitySettings,
    BatteryManagerLike,
    NavigatorEnvironmentLike,
    NetworkInformationLike
} from "../types";

export const LOW_BATTERY_THRESHOLD: number = 0.15;
export const MAX_BATTERY_PROBE_TIMEOUT_MS: number = 2000;

const METERED_CONNECTION_TYPES: ReadonlySet<string> = new Set<string>([
    "bluetooth",
    "cellular",
    "none",
    "wimax"
]);

export async function checkAutoSyncEligibility(
    settings: AutoSyncEligibilitySettings,
    nav?: NavigatorEnvironmentLike,
    signal?: AbortSignal
): Promise<AutoSyncEligibility> {
    const syncEligibility: AutoSyncEligibility | null =
        checkAutoSyncEligibilitySync(settings, nav);
    if (syncEligibility !== null) {
        return syncEligibility;
    }
    const resolvedNav: NavigatorEnvironmentLike | undefined =
        resolveNavigatorEnvironment(nav);
    const getBattery: (() => Promise<BatteryManagerLike>) | undefined =
        resolvedNav !== undefined
            ? readNavigatorGetBattery(resolvedNav)
            : undefined;
    if (resolvedNav === undefined || getBattery === undefined) {
        return { allowed: true, reason: "" };
    }
    const battery: unknown = await probeBatteryManager(
        resolvedNav,
        getBattery,
        signal
    );
    if (isBatteryLevelLow(battery)) {
        return { allowed: false, reason: "Battery level is low" };
    }
    return { allowed: true, reason: "" };
}

export function checkAutoSyncEligibilitySync(
    settings: AutoSyncEligibilitySettings,
    nav?: NavigatorEnvironmentLike
): AutoSyncEligibility | null {
    const resolvedNav: NavigatorEnvironmentLike | undefined =
        resolveNavigatorEnvironment(nav);
    if (resolvedNav === undefined) {
        return { allowed: true, reason: "" };
    }
    if (readNavigatorOnLine(resolvedNav) === false) {
        return { allowed: false, reason: "Device is offline" };
    }
    const needsConnectionCheck: boolean =
        settings.syncOnlyOnWifi === true ||
        settings.pauseAutoSyncOnLowBattery === true;
    const connection: NetworkInformationLike | undefined = needsConnectionCheck
        ? readNavigatorConnection(resolvedNav)
        : undefined;
    let checkedSaveData: boolean = false;
    if (settings.syncOnlyOnWifi === true) {
        const connectionType: string = readConnectionType(connection);
        if (METERED_CONNECTION_TYPES.has(connectionType)) {
            return {
                allowed: false,
                reason: `Network connection is ${connectionType}`
            };
        }
        checkedSaveData = true;
        if (readConnectionSaveData(connection)) {
            return { allowed: false, reason: "Data saver mode is active" };
        }
    }
    if (settings.pauseAutoSyncOnLowBattery === true) {
        if (!checkedSaveData && readConnectionSaveData(connection)) {
            return { allowed: false, reason: "Data saver mode is active" };
        }
        if (readNavigatorGetBattery(resolvedNav) !== undefined) {
            return null;
        }
    }
    return { allowed: true, reason: "" };
}

function isBatteryLevelLow(battery: unknown): boolean {
    if (battery === null || typeof battery !== "object") {
        return false;
    }
    try {
        const candidate: BatteryManagerLike = battery as BatteryManagerLike;
        return (
            candidate.charging === false &&
            typeof candidate.level === "number" &&
            Number.isFinite(candidate.level) &&
            candidate.level >= 0 &&
            candidate.level <= LOW_BATTERY_THRESHOLD
        );
    } catch {
        return false;
    }
}

function probeBatteryManager(
    nav: NavigatorEnvironmentLike,
    getBattery: () => Promise<BatteryManagerLike>,
    signal?: AbortSignal
): Promise<unknown> {
    if (signal?.aborted === true) {
        return Promise.resolve(null);
    }
    let batteryPromise: Promise<unknown> = Promise.resolve(null);
    try {
        batteryPromise = Promise.resolve(getBattery.call(nav));
    } catch {
        return Promise.resolve(null);
    }
    return new Promise<unknown>((resolve: (value: unknown) => void): void => {
        let settled: boolean = false;
        let timerId: number = 0;
        const onAbort = (): void => {
            finish(null);
        };
        function finish(value: unknown): void {
            if (settled) {
                return;
            }
            settled = true;
            window.clearTimeout(timerId);
            signal?.removeEventListener("abort", onAbort);
            resolve(value);
        }
        timerId = window.setTimeout((): void => {
            finish(null);
        }, MAX_BATTERY_PROBE_TIMEOUT_MS);
        if (!settled && signal !== undefined) {
            if (signal.aborted) {
                finish(null);
            } else {
                signal.addEventListener("abort", onAbort, { once: true });
            }
        }
        batteryPromise.then(
            (battery: unknown): void => {
                finish(battery);
            },
            (): void => {
                finish(null);
            }
        );
    });
}

function readConnectionSaveData(
    connection: NetworkInformationLike | undefined
): boolean {
    if (connection === undefined) {
        return false;
    }
    try {
        return connection.saveData === true;
    } catch {
        return false;
    }
}

function readConnectionType(
    connection: NetworkInformationLike | undefined
): string {
    if (connection === undefined) {
        return "";
    }
    try {
        return typeof connection.type === "string"
            ? connection.type.trim().toLowerCase()
            : "";
    } catch {
        return "";
    }
}

function readNavigatorConnection(
    nav: NavigatorEnvironmentLike
): NetworkInformationLike | undefined {
    try {
        const connection: unknown = nav.connection;
        if (typeof connection === "object" && connection !== null) {
            return connection;
        }
        return undefined;
    } catch {
        return undefined;
    }
}

function readNavigatorGetBattery(
    nav: NavigatorEnvironmentLike
): (() => Promise<BatteryManagerLike>) | undefined {
    try {
        return typeof nav.getBattery === "function"
            ? nav.getBattery
            : undefined;
    } catch {
        return undefined;
    }
}

function readNavigatorOnLine(
    nav: NavigatorEnvironmentLike
): boolean | undefined {
    try {
        return typeof nav.onLine === "boolean" ? nav.onLine : undefined;
    } catch {
        return undefined;
    }
}

function resolveNavigatorEnvironment(
    nav?: NavigatorEnvironmentLike
): NavigatorEnvironmentLike | undefined {
    if (nav !== undefined) {
        return nav;
    }
    if (typeof navigator === "undefined" || navigator === null) {
        return undefined;
    }
    return navigator;
}
