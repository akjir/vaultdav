import * as obsidian from "obsidian";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatTransferProgress, log, redactSensitiveText } from "../src/log";

describe("log", () => {
    beforeEach(() => {
        log.debugEnabled = false;
    });

    afterEach(() => {
        log.debugEnabled = false;
        vi.restoreAllMocks();
    });

    it("suppresses debug output when debugEnabled is false and logs with [VaultDAV] when true", () => {
        const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => undefined);

        log.debug("hidden debug message", { detail: 1 });
        expect(debugSpy).not.toHaveBeenCalled();

        log.debugEnabled = true;
        log.debug("visible debug message", { detail: 2 }, 42);
        expect(debugSpy).toHaveBeenCalledTimes(1);
        expect(debugSpy).toHaveBeenCalledWith(
            "[VaultDAV] visible debug message",
            { detail: 2 },
            42
        );
    });

    it("forwards info (via console.debug), warn, and error messages and extra arguments with the [VaultDAV] prefix", () => {
        const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => undefined);
        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const errObj: Error = new Error("failure");

        log.info("sync started", "phase-1");
        log.warn("lock detected", 423);
        log.error("sync failed", errObj);

        expect(debugSpy).toHaveBeenCalledTimes(1);
        expect(debugSpy).toHaveBeenCalledWith("[VaultDAV] sync started", "phase-1");

        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledWith("[VaultDAV] lock detected", 423);

        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(errorSpy).toHaveBeenCalledWith("[VaultDAV] sync failed", errObj);
    });

    it("instantiates Notice with VaultDAV prefix and handles default, custom, and invalid durations", () => {
        const noticeSpy = vi.spyOn(obsidian, "Notice").mockImplementation(function (
            this: obsidian.Notice,
            _message: string | DocumentFragment,
            _duration?: number
        ): obsidian.Notice {
            return this;
        });

        log.notify("Default notice");
        expect(noticeSpy).toHaveBeenNthCalledWith(1, "VaultDAV: Default notice", 4000);

        log.notify("Persistent notice", 0);
        expect(noticeSpy).toHaveBeenNthCalledWith(2, "VaultDAV: Persistent notice", 0);

        log.notify("Custom notice", 2500.9);
        expect(noticeSpy).toHaveBeenNthCalledWith(3, "VaultDAV: Custom notice", 2500);

        log.notify("NaN duration notice", Number.NaN);
        expect(noticeSpy).toHaveBeenNthCalledWith(4, "VaultDAV: NaN duration notice", 4000);

        log.notify("Negative duration notice", -500);
        expect(noticeSpy).toHaveBeenNthCalledWith(5, "VaultDAV: Negative duration notice", 4000);

        log.notify("Infinite duration notice", Number.POSITIVE_INFINITY);
        expect(noticeSpy).toHaveBeenNthCalledWith(6, "VaultDAV: Infinite duration notice", 4000);
    });

    it("redacts HTTP Basic Auth tokens and embedded URL credentials in log and notice output", () => {
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const noticeSpy = vi.spyOn(obsidian, "Notice").mockImplementation(function (
            this: obsidian.Notice,
            _message: string | DocumentFragment,
            _duration?: number
        ): obsidian.Notice {
            return this;
        });

        log.error(
            "Request to https://alice:super-secret@cloud.example.com/dav failed with Authorization: Basic YWxpY2U6c2VjcmV0MTIz",
            "extra https://bob:pw123@example.org/path",
            new Error("Header Basic dXNlcjpwYXNz== leaked")
        );

        expect(errorSpy).toHaveBeenCalledTimes(1);
        const loggedArgs: unknown[] = errorSpy.mock.calls[0] ?? [];
        expect(loggedArgs[0]).toBe(
            "[VaultDAV] Request to https://[REDACTED]@cloud.example.com/dav failed with Authorization: Basic [REDACTED]"
        );
        expect(loggedArgs[1]).toBe("extra https://[REDACTED]@example.org/path");
        expect((loggedArgs[2] as Error).message).toBe("Header Basic [REDACTED] leaked");

        log.notify(
            "Connection failed for https://alice:secret@cloud.example.com (Basic YWxpY2U6c2VjcmV0)"
        );
        expect(noticeSpy).toHaveBeenCalledWith(
            "VaultDAV: Connection failed for https://[REDACTED]@cloud.example.com (Basic [REDACTED])",
            4000
        );

        log.notify(
            "Lowercase basic dG9rZW4= and UPPER BASIC dG9rZW4y with https://alice@domain.com:p@ss@cloud.example.com/dav and https://cloud.example.com?email=user@example.org#tag@frag"
        );
        expect(noticeSpy).toHaveBeenLastCalledWith(
            "VaultDAV: Lowercase Basic [REDACTED] and UPPER Basic [REDACTED] with https://[REDACTED]@cloud.example.com/dav and https://cloud.example.com?email=user@example.org#tag@frag",
            4000
        );

        const stackError: Error = new Error("Generic failure");
        stackError.stack =
            "Error: Generic failure\n    at https://alice:topsecret@cloud.example.com/dav (Basic YWxpY2U6dG9wc2VjcmV0)";
        log.error("Stack redaction check", stackError);
        const stackLoggedArgs: unknown[] = errorSpy.mock.calls[1] ?? [];
        const sanitizedStackError: Error = stackLoggedArgs[1] as Error;
        expect(sanitizedStackError.message).toBe("Generic failure");
        expect(sanitizedStackError.stack).toContain("https://[REDACTED]@cloud.example.com/dav");
        expect(sanitizedStackError.stack).toContain("Basic [REDACTED]");
        expect(sanitizedStackError.stack).not.toContain("topsecret");
        expect(sanitizedStackError.stack).not.toContain("YWxpY2U6dG9wc2VjcmV0");
    });

    it("formats real-time status bar transfer progress strings with numeric guards", () => {
        expect(formatTransferProgress("Uploading", "notes.md", 5, 18, 3, 12)).toBe(
            "Uploading notes.md (3/12 · file 5/18)"
        );
        expect(formatTransferProgress("Downloading", "video.mp4", 1, 2, 1, 1)).toBe(
            "Downloading video.mp4 (1/1 · file 1/2)"
        );
        expect(
            formatTransferProgress(
                "Uploading",
                "notes.md",
                Number.NaN,
                -4,
                0,
                Number.NaN
            )
        ).toBe("Uploading notes.md (file 1/1)");
    });

    it("neutralizes quadratic ReDoS payloads in redactSensitiveText() while preserving edge-case URL redaction", () => {
        const redosPayload: string = "a".repeat(100_000);
        const startMs: number = performance.now();
        const redactedPlain: string = redactSensitiveText(redosPayload);
        const elapsedMs: number = performance.now() - startMs;

        expect(elapsedMs).toBeLessThan(200);
        expect(redactedPlain).toBe(redosPayload);

        const trailingUrlPayload: string = `${"a".repeat(60_000)} https://alice:secret@cloud.example.com/dav`;
        const startUrlMs: number = performance.now();
        const redactedTrailing: string = redactSensitiveText(trailingUrlPayload);
        const elapsedUrlMs: number = performance.now() - startUrlMs;

        expect(elapsedUrlMs).toBeLessThan(200);
        expect(redactedTrailing).toContain("https://[REDACTED]@cloud.example.com/dav");
        expect(redactedTrailing).not.toContain("secret");

        expect(redactSensitiveText("https://@cloud.example.com/dav")).toBe(
            "https://@cloud.example.com/dav"
        );
        expect(redactSensitiveText("https://foo:bar@baz://qux:pw@host/path")).toBe(
            "https://[REDACTED]@baz://[REDACTED]@host/path"
        );
        expect(redactSensitiveText("123https://u:p@example.com/x")).toBe(
            "123https://[REDACTED]@example.com/x"
        );
    });

    it("redacts credentials hidden inside Error.cause, enumerable Error properties, nested plain objects, arrays, and cyclic references", () => {
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

        const rootCause: Error = new Error(
            "Upstream https://alice:cause-secret@cloud.example.com/dav failed"
        );
        const wrappedError: Error & {
            cause?: unknown;
            headers?: Record<string, string>;
            url?: string;
        } = new Error("Request failed");
        wrappedError.cause = rootCause;
        wrappedError.headers = {
            Authorization: "Basic YWxpY2U6c2VjcmV0",
            "X-Custom": "safe-value"
        };
        wrappedError.url = "https://alice:prop-secret@cloud.example.com/dav";

        log.error("Wrapped failure", wrappedError);

        const loggedError: unknown = errorSpy.mock.calls[0]?.[1];
        expect(loggedError).toBeInstanceOf(Error);
        const serializedWrapped: string = JSON.stringify(
            loggedError,
            Object.getOwnPropertyNames(loggedError)
        );
        expect(serializedWrapped).not.toContain("cause-secret");
        expect(serializedWrapped).not.toContain("prop-secret");
        expect(serializedWrapped).not.toContain("YWxpY2U6c2VjcmV0");
        const loggedCause: unknown = (loggedError as Error & { cause?: unknown }).cause;
        expect(loggedCause).toBeInstanceOf(Error);
        expect((loggedCause as Error).message).toContain("https://[REDACTED]@cloud.example.com/dav");

        const cyclicPayload: Record<string, unknown> = {
            appPassword: "plain-app-password",
            headers: {
                authorization: "Basic dXNlcjpwYXNz",
                cookie: "session=secret-cookie"
            },
            nested: ["https://bob:nested-secret@cloud.example.com/remote.php/dav"]
        };
        cyclicPayload.self = cyclicPayload;

        log.error("Object failure", cyclicPayload);
        const loggedObj: Record<string, unknown> = errorSpy.mock.calls[1]?.[1] as Record<
            string,
            unknown
        >;
        expect(loggedObj.appPassword).toBe("[REDACTED]");
        expect((loggedObj.headers as Record<string, unknown>).authorization).toBe("[REDACTED]");
        expect((loggedObj.headers as Record<string, unknown>).cookie).toBe("[REDACTED]");
        expect((loggedObj.nested as string[])[0]).toBe(
            "https://[REDACTED]@cloud.example.com/remote.php/dav"
        );
        expect(loggedObj.self).toBe("[Circular]");
    });

    it("redacts credentials inside URL, Headers, Map, and Set arguments", () => {
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

        const secretUrl: URL = new URL(
            "https://alice:top-secret@cloud.example.com/remote.php/dav"
        );
        const safeUrl: URL = new URL("https://cloud.example.com/remote.php/dav");
        const headers: Headers = new Headers({
            Authorization: "Basic YWxpY2U6c2VjcmV0",
            "X-Trace": "https://bob:hdr-pw@cloud.example.com/dav"
        });
        const mapArg: Map<string, string> = new Map<string, string>([
            ["appPassword", "map-secret-pw"],
            ["endpoint", "https://carol:map-pw@cloud.example.com/dav"]
        ]);
        const setArg: Set<string> = new Set<string>([
            "Basic c2V0OnNlY3JldA==",
            "https://dave:set-pw@cloud.example.com/dav"
        ]);

        log.error("Container redaction", secretUrl, safeUrl, headers, mapArg, setArg);

        const args: unknown[] = errorSpy.mock.calls[0] ?? [];
        expect(args[1]).toBe("https://[REDACTED]@cloud.example.com/remote.php/dav");
        expect(args[2]).toBe(safeUrl);
        expect(args[3]).toEqual({
            authorization: "[REDACTED]",
            "x-trace": "https://[REDACTED]@cloud.example.com/dav"
        });
        const loggedMap: Map<unknown, unknown> = args[4] as Map<unknown, unknown>;
        expect(loggedMap.get("appPassword")).toBe("[REDACTED]");
        expect(loggedMap.get("endpoint")).toBe(
            "https://[REDACTED]@cloud.example.com/dav"
        );
        const loggedSet: Set<unknown> = args[5] as Set<unknown>;
        expect(loggedSet.has("Basic [REDACTED]")).toBe(true);
        expect(loggedSet.has("https://[REDACTED]@cloud.example.com/dav")).toBe(true);
    });

    it("preserves prototypes when sanitizing untrusted objects and Errors containing __proto__ keys", () => {
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

        const untrustedPayload: unknown = JSON.parse(
            '{"__proto__":{"polluted":true},"password":"secret","safe":"ok"}'
        );
        const untrustedError: Error = new Error("Failure");
        Object.defineProperty(untrustedError, "__proto__", {
            configurable: true,
            enumerable: true,
            value: { polluted: true },
            writable: true
        });
        Object.defineProperty(untrustedError, "password", {
            configurable: true,
            enumerable: true,
            value: "secret-err-pw",
            writable: true
        });

        log.error("Prototype check", untrustedPayload, untrustedError);

        const loggedPayload: unknown = errorSpy.mock.calls[0]?.[1];
        expect(typeof loggedPayload).toBe("object");
        expect(loggedPayload).not.toBeNull();
        expect(Object.getPrototypeOf(loggedPayload)).toBe(Object.prototype);
        expect((loggedPayload as { polluted?: unknown }).polluted).toBeUndefined();
        expect((loggedPayload as Record<string, unknown>).password).toBe("[REDACTED]");
        expect((loggedPayload as Record<string, unknown>).safe).toBe("ok");

        const loggedError: unknown = errorSpy.mock.calls[0]?.[2];
        expect(loggedError).toBeInstanceOf(Error);
        expect(Object.getPrototypeOf(loggedError)).toBe(Error.prototype);
        expect((loggedError as { polluted?: unknown }).polluted).toBeUndefined();
        expect(
            (loggedError as unknown as Record<string, unknown>).password
        ).toBe("[REDACTED]");
    });

    it("redacts AggregateError nested errors, Error.name, URLSearchParams, Bearer tokens, and guards TypedArrays and JSON-embedded URLs", () => {
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

        const nestedSecret: Error = new Error("Authorization: Basic c2VjcmV0OnB3");
        nestedSecret.name = "Bearer tok_nested_123";
        const agg: AggregateError = new AggregateError(
            [nestedSecret],
            "outer Bearer tok_outer_456"
        );
        const params: URLSearchParams = new URLSearchParams({
            safe: "ok",
            token: "secret-query-token"
        });
        const binaryChunk: Uint8Array = new Uint8Array([1, 2, 3, 4]);
        const throwingObj: Record<string, unknown> = {};
        Object.defineProperty(throwingObj, "boom", {
            enumerable: true,
            get(): never {
                throw new Error("getter failed");
            }
        });

        expect(
            redactSensitiveText(
                '{"url":"https://cloud.example.com","email":"alice@example.com"}'
            )
        ).toBe('{"url":"https://cloud.example.com","email":"alice@example.com"}');
        expect(redactSensitiveText("Authorization: Bearer abc.def_123")).toBe(
            "Authorization: Bearer [REDACTED]"
        );

        log.error("Audit log", agg, params, binaryChunk, throwingObj);

        const loggedAgg: unknown = errorSpy.mock.calls[0]?.[1];
        expect(loggedAgg).toBeInstanceOf(AggregateError);
        const typedAgg: AggregateError = loggedAgg as AggregateError;
        expect(typedAgg.message).toBe("outer Bearer [REDACTED]");
        expect(typedAgg.errors).toHaveLength(1);
        expect((typedAgg.errors[0] as Error).message).toBe(
            "Authorization: Basic [REDACTED]"
        );
        expect((typedAgg.errors[0] as Error).name).toBe("Bearer [REDACTED]");

        const loggedParams: unknown = errorSpy.mock.calls[0]?.[2];
        expect(loggedParams).toBeInstanceOf(URLSearchParams);
        expect((loggedParams as URLSearchParams).get("token")).toBe("[REDACTED]");
        expect((loggedParams as URLSearchParams).get("safe")).toBe("ok");

        expect(errorSpy.mock.calls[0]?.[3]).toBe("[Binary]");
        expect(errorSpy.mock.calls[0]?.[4]).toBe("[Unreadable]");
    });

    it("scrubs sensitive URL query params and redacts credentials in plain object, Error, and URLSearchParams keys", () => {
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

        const sensitiveQueryUrl: URL = new URL(
            "https://alice:pw123@cloud.example.com/remote.php/dav?token=tok_secret&password=my-pw&safe=ok&next=https%3A%2F%2Fbob%3Apw456%40other.example.com%2Fp&Bearer%20key_tok=val"
        );
        const queryOnlySecretUrl: URL = new URL(
            "https://cloud.example.com/remote.php/dav?secret=only_query_secret#Bearer%20frag_tok"
        );
        const safeQueryUrl: URL = new URL(
            "https://cloud.example.com/remote.php/dav?page=1&sort=asc"
        );
        const objWithSecretKeys: Record<string, unknown> = {
            "Authorization: Basic c2VjcmV0OnB3": "header-note",
            "https://carol:keypw@cloud.example.com/dav": "endpoint-note",
            safe: "ok"
        };
        const errWithSecretKey: Error = new Error("Request failed");
        Object.defineProperty(errWithSecretKey, "Bearer err_key_secret", {
            configurable: true,
            enumerable: true,
            value: "err-val",
            writable: true
        });
        const paramsWithSecretKey: URLSearchParams = new URLSearchParams([
            ["https://dave:param-key-pw@cloud.example.com/dav", "1"],
            ["Bearer param_key_tok", "2"],
            ["token", "param-secret"],
            ["safe", "ok"]
        ]);

        log.error(
            "Key and URL query redaction",
            sensitiveQueryUrl,
            safeQueryUrl,
            objWithSecretKeys,
            errWithSecretKey,
            paramsWithSecretKey,
            queryOnlySecretUrl
        );

        const args: unknown[] = errorSpy.mock.calls[0] ?? [];
        const loggedUrl: string = String(args[1]);
        expect(loggedUrl).not.toContain("pw123");
        expect(loggedUrl).not.toContain("tok_secret");
        expect(loggedUrl).not.toContain("my-pw");
        expect(loggedUrl).not.toContain("pw456");
        expect(loggedUrl).not.toContain("key_tok");
        expect(loggedUrl).toContain("https://[REDACTED]@cloud.example.com/remote.php/dav");
        expect(loggedUrl).toContain("token=[REDACTED]");
        expect(loggedUrl).toContain("password=[REDACTED]");
        expect(loggedUrl).toContain("safe=ok");
        expect(sensitiveQueryUrl.searchParams.get("token")).toBe("tok_secret");
        expect(args[2]).toBe(safeQueryUrl);

        const loggedQueryOnlyUrl: string = String(args[6]);
        expect(loggedQueryOnlyUrl).toContain("secret=[REDACTED]");
        expect(loggedQueryOnlyUrl).not.toContain("only_query_secret");

        const loggedObj: Record<string, unknown> = args[3] as Record<string, unknown>;
        expect(Object.keys(loggedObj)).toEqual([
            "Authorization: Basic [REDACTED]",
            "https://[REDACTED]@cloud.example.com/dav",
            "safe"
        ]);
        expect(loggedObj["safe"]).toBe("ok");

        const loggedErr: Error & Record<string, unknown> = args[4] as Error &
            Record<string, unknown>;
        expect(loggedErr).toBeInstanceOf(Error);
        expect(Object.getPrototypeOf(loggedErr)).toBe(Error.prototype);
        expect(Object.hasOwn(loggedErr, "Bearer [REDACTED]")).toBe(true);
        expect(loggedErr["Bearer [REDACTED]"]).toBe("err-val");
        expect(Object.hasOwn(loggedErr, "Bearer err_key_secret")).toBe(false);

        const loggedParams: URLSearchParams = args[5] as URLSearchParams;
        expect(loggedParams).toBeInstanceOf(URLSearchParams);
        expect(loggedParams.get("https://[REDACTED]@cloud.example.com/dav")).toBe("1");
        expect(loggedParams.get("Bearer [REDACTED]")).toBe("2");
        expect(loggedParams.get("token")).toBe("[REDACTED]");
        expect(loggedParams.get("safe")).toBe("ok");
        expect(loggedParams.toString()).not.toContain("param-key-pw");
        expect(loggedParams.toString()).not.toContain("param_key_tok");
        expect(loggedParams.toString()).not.toContain("param-secret");
    });

    it("redacts pollToken keys in logged objects and maps", () => {
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

        const payload: Record<string, unknown> = {
            nested: {
                POLLTOKEN: "upper-poll-secret",
                pollToken: "nested-poll-secret"
            },
            pollToken: "top-poll-secret",
            safe: "visible"
        };
        const mapPayload: Map<string, string> = new Map<string, string>([
            ["pollToken", "map-poll-secret"],
            ["polltoken", "map-lower-poll-secret"],
            ["safe", "ok"]
        ]);

        log.error("Login flow payload", payload, mapPayload);

        expect(errorSpy).toHaveBeenCalledTimes(1);
        const args: unknown[] = errorSpy.mock.calls[0] ?? [];
        const loggedObj: Record<string, unknown> = args[1] as Record<string, unknown>;
        expect(loggedObj.pollToken).toBe("[REDACTED]");
        expect((loggedObj.nested as Record<string, unknown>).pollToken).toBe("[REDACTED]");
        expect((loggedObj.nested as Record<string, unknown>).POLLTOKEN).toBe("[REDACTED]");
        expect(loggedObj.safe).toBe("visible");

        const loggedMap: Map<unknown, unknown> = args[2] as Map<unknown, unknown>;
        expect(loggedMap.get("pollToken")).toBe("[REDACTED]");
        expect(loggedMap.get("polltoken")).toBe("[REDACTED]");
        expect(loggedMap.get("safe")).toBe("ok");
    });
});
