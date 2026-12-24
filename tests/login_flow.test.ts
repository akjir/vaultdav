import type {
    RequestUrlParam,
    RequestUrlResponse,
    RequestUrlResponsePromise
} from "obsidian";
import * as obsidian from "obsidian";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { log } from "../src/log";
import { LoginFlowController, type LoginFlowHost } from "../src/login_flow";
import { DEFAULT_SETTINGS } from "../src/settings_schema";
import type { StoredAppPasswordResult } from "../src/settings_store";
import {
    SyncCancelledError,
    type VaultDavSettings,
    WebDavTimeoutError
} from "../src/types";
import { MAX_RETRY_AFTER_MS } from "../src/webdav/http";
import {
    initiateLoginFlow,
    LOGIN_FLOW_POLL_INTERVAL_MS,
    LOGIN_FLOW_REQUEST_TIMEOUT_MS,
    MAX_LOGIN_FLOW_PASSWORD_LENGTH,
    MAX_LOGIN_FLOW_POLL_ATTEMPTS,
    MAX_LOGIN_FLOW_POLL_DURATION_MS,
    MAX_LOGIN_FLOW_RESPONSE_CHARS,
    MAX_LOGIN_FLOW_TOKEN_LENGTH,
    MAX_LOGIN_FLOW_TRANSIENT_ERRORS,
    MAX_LOGIN_FLOW_URL_LENGTH,
    MAX_LOGIN_FLOW_USERNAME_LENGTH,
    pollLoginFlow
} from "../src/webdav/targets/nextcloud_login_flow";

function createResponse(
    status: number,
    text: string,
    headers: Record<string, string> = {}
): RequestUrlResponse {
    return {
        arrayBuffer: new ArrayBuffer(0),
        headers,
        json: {},
        status,
        text
    };
}

function createResponsePromise(
    promise: Promise<RequestUrlResponse>
): RequestUrlResponsePromise {
    const safePromise: Promise<RequestUrlResponse> = promise;
    void safePromise.catch(() => undefined);
    const arrayBuffer: Promise<ArrayBuffer> = safePromise.then(
        (res: RequestUrlResponse): ArrayBuffer => res.arrayBuffer
    );
    const json: Promise<unknown> = safePromise.then(
        (res: RequestUrlResponse): unknown => res.json
    );
    const text: Promise<string> = safePromise.then(
        (res: RequestUrlResponse): string => res.text
    );
    void arrayBuffer.catch(() => undefined);
    void json.catch(() => undefined);
    void text.catch(() => undefined);
    return Object.assign(safePromise, { arrayBuffer, json, text });
}

function createValidInitJson(
    base: string = "https://cloud.example.com",
    loginSuffix: string = "/login/v2/flow/abc123",
    token: string = "tok+slash/eq="
): string {
    return JSON.stringify({
        login: `${base}${loginSuffix}`,
        poll: {
            endpoint: `${base}/login/v2/poll`,
            token
        }
    });
}

describe("Nextcloud Login Flow v2 client", () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("exports expected bounded constants", () => {
        expect(LOGIN_FLOW_POLL_INTERVAL_MS).toBe(2_000);
        expect(LOGIN_FLOW_REQUEST_TIMEOUT_MS).toBe(30_000);
        expect(MAX_LOGIN_FLOW_PASSWORD_LENGTH).toBe(4_096);
        expect(MAX_LOGIN_FLOW_POLL_ATTEMPTS).toBe(300);
        expect(MAX_LOGIN_FLOW_POLL_DURATION_MS).toBe(300_000);
        expect(MAX_LOGIN_FLOW_RESPONSE_CHARS).toBe(65_536);
        expect(MAX_LOGIN_FLOW_TOKEN_LENGTH).toBe(4_096);
        expect(MAX_LOGIN_FLOW_TRANSIENT_ERRORS).toBe(5);
        expect(MAX_LOGIN_FLOW_URL_LENGTH).toBe(4_096);
        expect(MAX_LOGIN_FLOW_USERNAME_LENGTH).toBe(1_024);
    });

    it("derives /index.php/login/v2 identically to Nextcloud target resolution and sends expected headers", async () => {
        const cases: ReadonlyArray<readonly [string, string, string]> = [
            [
                "cloud.example.com",
                "https://cloud.example.com",
                "https://cloud.example.com/index.php/login/v2"
            ],
            [
                "https://cloud.example.com/nextcloud///",
                "https://cloud.example.com",
                "https://cloud.example.com/nextcloud/index.php/login/v2"
            ],
            [
                "https://cloud.example.com/nextcloud/remote.php/dav/files/alice/Vault/",
                "https://cloud.example.com",
                "https://cloud.example.com/nextcloud/index.php/login/v2"
            ],
            [
                "https://cloud.example.com/remote.php/dav",
                "https://cloud.example.com",
                "https://cloud.example.com/index.php/login/v2"
            ],
            [
                "https://cloud.example.com/remote.php/webdav/",
                "https://cloud.example.com",
                "https://cloud.example.com/index.php/login/v2"
            ],
            [
                "https://cloud.example.com/remote.php/dav-custom",
                "https://cloud.example.com",
                "https://cloud.example.com/remote.php/dav-custom/index.php/login/v2"
            ],
            [
                "http://localhost:8080/nc",
                "http://localhost:8080",
                "http://localhost:8080/nc/index.php/login/v2"
            ]
        ];

        for (const [input, _origin, expectedUrl] of cases) {
            const expectedBase: string = expectedUrl.slice(
                0,
                -"/index.php/login/v2".length
            );
            const spy = vi
                .spyOn(obsidian, "requestUrl")
                .mockResolvedValueOnce(
                    createResponse(200, createValidInitJson(expectedBase))
                );
            const result = await initiateLoginFlow(input);
            expect(result).toEqual({
                loginUrl: `${expectedBase}/login/v2/flow/abc123`,
                pollEndpoint: `${expectedBase}/login/v2/poll`,
                pollToken: "tok+slash/eq="
            });
            expect(spy).toHaveBeenCalledTimes(1);
            const param: RequestUrlParam = spy.mock.calls[0]?.[0] as RequestUrlParam;
            expect(param.url).toBe(expectedUrl);
            expect(param.method).toBe("POST");
            expect(param.throw).toBe(false);
            expect(param.headers).toEqual({
                Accept: "application/json",
                "Cache-Control": "no-cache",
                "User-Agent": "VaultDAV"
            });
            expect(
                Object.keys(param.headers ?? {}).map((key: string): string =>
                    key.toLowerCase()
                )
            ).not.toContain("authorization");
            spy.mockRestore();
        }
    });

    it("fails fast on non-200 status codes, oversized/invalid server URLs, and redacts unexpected transport errors", async () => {
        for (const status of [400, 404, 500, 503]) {
            const spy = vi
                .spyOn(obsidian, "requestUrl")
                .mockResolvedValueOnce(createResponse(status, "error body"));
            await expect(initiateLoginFlow("https://cloud.example.com")).rejects.toThrow(
                `Nextcloud sign-in initiation failed (HTTP ${status})`
            );
            expect(spy).toHaveBeenCalledTimes(1);
            spy.mockRestore();
        }

        await expect(
            initiateLoginFlow(`https://cloud.example.com/${"a".repeat(MAX_LOGIN_FLOW_URL_LENGTH)}`)
        ).rejects.toThrow("Invalid Nextcloud server URL");
        await expect(
            initiateLoginFlow(null as unknown as string)
        ).rejects.toThrow("Invalid Nextcloud server URL");
        await expect(
            initiateLoginFlow("https://alice:secret@cloud.example.com")
        ).rejects.toThrow(/embedded credentials/i);
        await expect(
            initiateLoginFlow("https://cloud.example.com?foo=bar")
        ).rejects.toThrow(/query or hash/i);
        await expect(
            initiateLoginFlow("ftp://cloud.example.com")
        ).rejects.toThrow(/HTTP or HTTPS/i);

        const rawTransportErr: Error = new Error(
            "connect failed for https://alice:super-secret@cloud.example.com Basic YWxpY2U6c2VjcmV0"
        );
        vi.spyOn(obsidian, "requestUrl").mockRejectedValueOnce(rawTransportErr);
        let caught: unknown = null;
        try {
            await initiateLoginFlow("https://cloud.example.com");
        } catch (err: unknown) {
            caught = err;
        }
        expect(caught).toBeInstanceOf(Error);
        const caughtErr: Error = caught as Error;
        expect(caughtErr.message).not.toContain("super-secret");
        expect(caughtErr.message).not.toContain("YWxpY2U6c2VjcmV0");
        expect(caughtErr.message).toContain("[REDACTED]");
        expect("cause" in caughtErr).toBe(false);

        vi.spyOn(obsidian, "requestUrl").mockRejectedValueOnce(
            new Error("requestUrl must be mocked in unit tests")
        );
        await expect(initiateLoginFlow("https://cloud.example.com")).rejects.toThrow(
            "requestUrl must be mocked"
        );
    });

    it("parses response.text with size, JSON, and prototype-pollution guards without reading response.json", async () => {
        const jsonGetter = vi.fn((): never => {
            throw new Error("response.json must not be read");
        });
        const guardedResponse: RequestUrlResponse = {
            arrayBuffer: new ArrayBuffer(0),
            headers: {},
            status: 200,
            text: createValidInitJson("https://cloud.example.com", "/login/v2/flow/x?redirect=%2Fapps")
        } as RequestUrlResponse;
        Object.defineProperty(guardedResponse, "json", {
            configurable: true,
            enumerable: true,
            get: jsonGetter
        });
        vi.spyOn(obsidian, "requestUrl").mockResolvedValueOnce(guardedResponse);
        const init = await initiateLoginFlow("https://cloud.example.com");
        expect(init.loginUrl).toBe(
            "https://cloud.example.com/login/v2/flow/x?redirect=%2Fapps"
        );
        expect(jsonGetter).not.toHaveBeenCalled();

        vi.spyOn(obsidian, "requestUrl").mockResolvedValueOnce(
            createResponse(200, "x".repeat(MAX_LOGIN_FLOW_RESPONSE_CHARS + 1))
        );
        await expect(initiateLoginFlow("https://cloud.example.com")).rejects.toThrow(
            "Nextcloud sign-in response exceeded the maximum allowed size."
        );

        const baseInitJson: string = createValidInitJson();
        const padLength: number = MAX_LOGIN_FLOW_RESPONSE_CHARS - baseInitJson.length;
        const exactBoundaryJson: string = `${" ".repeat(padLength)}${baseInitJson}`;
        expect(exactBoundaryJson.length).toBe(MAX_LOGIN_FLOW_RESPONSE_CHARS);
        vi.spyOn(obsidian, "requestUrl").mockResolvedValueOnce(
            createResponse(200, exactBoundaryJson)
        );
        await expect(initiateLoginFlow("https://cloud.example.com")).resolves.toMatchObject({
            pollToken: "tok+slash/eq="
        });

        vi.spyOn(obsidian, "requestUrl").mockResolvedValueOnce({
            ...createResponse(200, ""),
            text: 123 as unknown as string
        });
        await expect(initiateLoginFlow("https://cloud.example.com")).rejects.toThrow(
            "Nextcloud sign-in returned invalid JSON."
        );

        vi.spyOn(obsidian, "requestUrl").mockResolvedValueOnce(
            createResponse(200, "{not-valid-secret-body")
        );
        await expect(initiateLoginFlow("https://cloud.example.com")).rejects.toThrow(
            /^Nextcloud sign-in returned invalid JSON\.$/
        );

        const pollutedBodies: ReadonlyArray<string> = [
            "null",
            "[]",
            '{"__proto__":{"polluted":true},"login":"https://cloud.example.com/l","poll":{"endpoint":"https://cloud.example.com/p","token":"t"}}',
            '{"constructor":{},"login":"https://cloud.example.com/l","poll":{"endpoint":"https://cloud.example.com/p","token":"t"}}',
            '{"prototype":{},"login":"https://cloud.example.com/l","poll":{"endpoint":"https://cloud.example.com/p","token":"t"}}',
            '{"login":"https://cloud.example.com/l","poll":{"__proto__":{"x":1},"endpoint":"https://cloud.example.com/p","token":"t"}}',
            '{"login":"https://cloud.example.com/l","poll":{"constructor":{},"endpoint":"https://cloud.example.com/p","token":"t"}}',
            '{"login":"https://cloud.example.com/l","poll":{"prototype":{},"endpoint":"https://cloud.example.com/p","token":"t"}}'
        ];
        for (const body of pollutedBodies) {
            vi.spyOn(obsidian, "requestUrl").mockResolvedValueOnce(createResponse(200, body));
            await expect(initiateLoginFlow("https://cloud.example.com")).rejects.toThrow(
                "Nextcloud sign-in returned an invalid response."
            );
        }
    });

    it("rejects malformed tokens and unsafe, cross-origin, downgraded, or credentialed URLs", async () => {
        const badUrls: ReadonlyArray<string> = [
            "",
            "javascript:alert(1)",
            "data:text/html,hi",
            "file:///etc/passwd",
            "vbscript:msgbox(1)",
            "/login/v2/flow/abc",
            "//cloud.example.com/login/v2/flow/abc",
            "https://user:pass@cloud.example.com/login",
            "https://@cloud.example.com/login",
            "https:///@cloud.example.com/login",
            "https:///cloud.example.com/login",
            "https:////cloud.example.com/login",
            "https://cloud.example.com\\@evil.example/login",
            "https://cloud.example.com/login with space",
            "https://cloud.example.com/login\u0000",
            "https://cloud.example.com/login#frag",
            "https://cloud.example.com/login#",
            "https://evil.example/login",
            "https://cloud.example.com:8443/login",
            "http://cloud.example.com/login",
            `https://cloud.example.com/${"a".repeat(MAX_LOGIN_FLOW_URL_LENGTH)}`
        ];

        for (const badUrl of badUrls) {
            vi.spyOn(obsidian, "requestUrl").mockResolvedValueOnce(
                createResponse(
                    200,
                    JSON.stringify({
                        login: badUrl,
                        poll: {
                            endpoint: "https://cloud.example.com/login/v2/poll",
                            token: "valid-token"
                        }
                    })
                )
            );
            await expect(
                initiateLoginFlow("https://cloud.example.com"),
                `login=${badUrl}`
            ).rejects.toThrow("Nextcloud sign-in returned an invalid response.");

            vi.spyOn(obsidian, "requestUrl").mockResolvedValueOnce(
                createResponse(
                    200,
                    JSON.stringify({
                        login: "https://cloud.example.com/login/v2/flow/abc",
                        poll: {
                            endpoint: badUrl,
                            token: "valid-token"
                        }
                    })
                )
            );
            await expect(
                initiateLoginFlow("https://cloud.example.com"),
                `poll.endpoint=${badUrl}`
            ).rejects.toThrow("Nextcloud sign-in returned an invalid response.");
        }

        // Query rejected on poll.endpoint (including trailing '?')
        for (const queryEndpoint of [
            "https://cloud.example.com/login/v2/poll?x=1",
            "https://cloud.example.com/login/v2/poll?"
        ]) {
            vi.spyOn(obsidian, "requestUrl").mockResolvedValueOnce(
                createResponse(
                    200,
                    JSON.stringify({
                        login: "https://cloud.example.com/login/v2/flow/abc",
                        poll: { endpoint: queryEndpoint, token: "valid-token" }
                    })
                )
            );
            await expect(initiateLoginFlow("https://cloud.example.com")).rejects.toThrow(
                "Nextcloud sign-in returned an invalid response."
            );
        }

        // Bad poll.token values
        const badTokens: ReadonlyArray<unknown> = [
            undefined,
            null,
            42,
            "",
            "has space",
            "has\ttab",
            "has\u0007ctrl",
            "t".repeat(MAX_LOGIN_FLOW_TOKEN_LENGTH + 1)
        ];
        for (const badToken of badTokens) {
            vi.spyOn(obsidian, "requestUrl").mockResolvedValueOnce(
                createResponse(
                    200,
                    JSON.stringify({
                        login: "https://cloud.example.com/login/v2/flow/abc",
                        poll: {
                            endpoint: "https://cloud.example.com/login/v2/poll",
                            token: badToken
                        }
                    })
                )
            );
            await expect(initiateLoginFlow("https://cloud.example.com")).rejects.toThrow(
                "Nextcloud sign-in returned an invalid response."
            );
        }
    });

    it("aborts and times out initiateLoginFlow cleanly", async () => {
        const preAborted: AbortController = new AbortController();
        preAborted.abort();
        const requestSpy = vi.spyOn(obsidian, "requestUrl");
        await expect(
            initiateLoginFlow("https://cloud.example.com", preAborted.signal)
        ).rejects.toBeInstanceOf(SyncCancelledError);
        expect(requestSpy).not.toHaveBeenCalled();

        // Mid-request abort
        const midController: AbortController = new AbortController();
        requestSpy.mockImplementationOnce((): RequestUrlResponsePromise => {
            return createResponsePromise(new Promise<RequestUrlResponse>(() => undefined));
        });
        const pending = initiateLoginFlow("https://cloud.example.com", midController.signal);
        midController.abort();
        await expect(pending).rejects.toBeInstanceOf(SyncCancelledError);

        // Synchronous abort during requestUrl call
        const syncController: AbortController = new AbortController();
        requestSpy.mockImplementationOnce((): RequestUrlResponsePromise => {
            syncController.abort();
            return createResponsePromise(Promise.resolve(createResponse(200, createValidInitJson())));
        });
        await expect(
            initiateLoginFlow("https://cloud.example.com", syncController.signal)
        ).rejects.toBeInstanceOf(SyncCancelledError);

        // Timeout
        vi.useFakeTimers();
        requestSpy.mockImplementationOnce((): RequestUrlResponsePromise => {
            return createResponsePromise(new Promise<RequestUrlResponse>(() => undefined));
        });
        const timeoutPromise = initiateLoginFlow("https://cloud.example.com");
        const timeoutAssertion = expect(timeoutPromise).rejects.toBeInstanceOf(WebDavTimeoutError);
        await vi.advanceTimersByTimeAsync(LOGIN_FLOW_REQUEST_TIMEOUT_MS);
        await timeoutAssertion;
    });

    it("validates pollLoginFlow init when called directly", async () => {
        const spy = vi.spyOn(obsidian, "requestUrl");
        const badInits: ReadonlyArray<{ loginUrl: string; pollEndpoint: string; pollToken: string }> = [
            { loginUrl: "", pollEndpoint: "javascript:alert(1)", pollToken: "tok" },
            { loginUrl: "", pollEndpoint: "https://cloud.example.com/poll?a=1", pollToken: "tok" },
            { loginUrl: "", pollEndpoint: "https://cloud.example.com/poll#h", pollToken: "tok" },
            { loginUrl: "", pollEndpoint: "https://@cloud.example.com/poll", pollToken: "tok" },
            { loginUrl: "", pollEndpoint: "https:///@cloud.example.com/poll", pollToken: "tok" },
            { loginUrl: "", pollEndpoint: "https:///cloud.example.com/poll", pollToken: "tok" },
            { loginUrl: "", pollEndpoint: "https://u:p@cloud.example.com/poll", pollToken: "tok" },
            { loginUrl: "", pollEndpoint: "cloud.example.com/poll", pollToken: "tok" },
            { loginUrl: "", pollEndpoint: "https://cloud.example.com/login/v2/poll", pollToken: "" },
            { loginUrl: "", pollEndpoint: "https://cloud.example.com/login/v2/poll", pollToken: "bad token" },
            { loginUrl: "", pollEndpoint: "https://cloud.example.com/login/v2/poll", pollToken: "bad\ntok" },
            {
                loginUrl: "",
                pollEndpoint: "https://cloud.example.com/login/v2/poll",
                pollToken: "t".repeat(MAX_LOGIN_FLOW_TOKEN_LENGTH + 1)
            }
        ];
        for (const badInit of badInits) {
            await expect(pollLoginFlow(badInit)).rejects.toThrow(
                "Invalid Nextcloud sign-in poll configuration."
            );
        }
        await expect(
            pollLoginFlow(null as unknown as { loginUrl: string; pollEndpoint: string; pollToken: string })
        ).rejects.toThrow("Invalid Nextcloud sign-in poll configuration.");
        expect(spy).not.toHaveBeenCalled();
    });

    it("polls with form-urlencoded token, handles 404 resets, retries transient statuses with bounded Retry-After, and resolves credentials", async () => {
        vi.useFakeTimers();
        const init = {
            loginUrl: "https://cloud.example.com/login/v2/flow/secret-flow",
            pollEndpoint: "https://cloud.example.com/login/v2/poll",
            pollToken: "abc+123/xyz="
        };
        const spy = vi.spyOn(obsidian, "requestUrl");
        // 5 retryable statuses (all retryable codes covered across batches) -> 404 resets counter -> 1 more 504 -> 200
        spy.mockResolvedValueOnce(createResponse(408, ""))
            .mockResolvedValueOnce(createResponse(425, ""))
            .mockResolvedValueOnce(createResponse(429, "", { "Retry-After": "4" }))
            .mockResolvedValueOnce(createResponse(502, ""))
            .mockResolvedValueOnce(createResponse(503, ""))
            .mockResolvedValueOnce(createResponse(404, ""))
            .mockResolvedValueOnce(createResponse(504, "", { "Retry-After": "1" }))
            .mockResolvedValueOnce(
                createResponse(
                    200,
                    JSON.stringify({
                        appPassword: "  app-pw-12345  ",
                        loginName: "  alice  ",
                        server: "https://cloud.example.com/nextcloud/"
                    })
                )
            );

        const setTimeoutSpy = vi.spyOn(window, "setTimeout");
        const pollPromise = pollLoginFlow(init);
        await vi.advanceTimersByTimeAsync(20_000);
        const creds = await pollPromise;
        expect(creds).toEqual({
            appPassword: "app-pw-12345",
            loginName: "alice",
            server: "https://cloud.example.com/nextcloud/"
        });
        expect(spy).toHaveBeenCalledTimes(8);
        const firstParam: RequestUrlParam = spy.mock.calls[0]?.[0] as RequestUrlParam;
        expect(firstParam).toEqual({
            body: `token=${encodeURIComponent(init.pollToken)}`,
            contentType: "application/x-www-form-urlencoded",
            headers: {
                Accept: "application/json",
                "Cache-Control": "no-cache"
            },
            method: "POST",
            throw: false,
            url: init.pollEndpoint
        });
        const recordedDelays: number[] = setTimeoutSpy.mock.calls
            .map((call): number => Number(call[1]))
            .filter((ms: number): boolean => ms !== LOGIN_FLOW_REQUEST_TIMEOUT_MS);
        expect(recordedDelays).toEqual([2_000, 2_000, 4_000, 2_000, 2_000, 2_000, 2_000]);
    });

    it("caps Retry-After at MAX_RETRY_AFTER_MS and fails after exceeding MAX_LOGIN_FLOW_TRANSIENT_ERRORS", async () => {
        vi.useFakeTimers();
        const init = {
            loginUrl: "https://cloud.example.com/login/v2/flow/secret-flow",
            pollEndpoint: "https://cloud.example.com/login/v2/poll",
            pollToken: "tok-retry"
        };
        const spy = vi.spyOn(obsidian, "requestUrl");
        for (let i: number = 0; i <= MAX_LOGIN_FLOW_TRANSIENT_ERRORS; i += 1) {
            spy.mockResolvedValueOnce(
                createResponse(429, "", i === 0 ? { "Retry-After": "999" } : {})
            );
        }
        const setTimeoutSpy = vi.spyOn(window, "setTimeout");
        const promise = pollLoginFlow(init);
        const assertion = expect(promise).rejects.toThrow(
            "Nextcloud sign-in poll failed (HTTP 429)"
        );
        await vi.advanceTimersByTimeAsync(MAX_RETRY_AFTER_MS + 20_000);
        await assertion;
        expect(spy).toHaveBeenCalledTimes(MAX_LOGIN_FLOW_TRANSIENT_ERRORS + 1);
        const delays: number[] = setTimeoutSpy.mock.calls
            .map((call): number => Number(call[1]))
            .filter((ms: number): boolean => ms !== LOGIN_FLOW_REQUEST_TIMEOUT_MS);
        expect(delays[0]).toBe(MAX_RETRY_AFTER_MS);
    });

    it("retries transient transport and timeout errors up to limit and scrubs secrets without raw cause", async () => {
        vi.useFakeTimers();
        const init = {
            loginUrl: "https://cloud.example.com/login/v2/flow/FLOW_SECRET_URL",
            pollEndpoint: "https://cloud.example.com/login/v2/poll",
            pollToken: "tok+secret/val="
        };
        const encodedToken: string = encodeURIComponent(init.pollToken);
        const spy = vi.spyOn(obsidian, "requestUrl");
        for (let i: number = 0; i <= MAX_LOGIN_FLOW_TRANSIENT_ERRORS; i += 1) {
            spy.mockRejectedValueOnce(
                new Error(
                    `boom token=${encodedToken} raw=${init.pollToken} url=${init.loginUrl} auth=Bearer secret-bearer`
                )
            );
        }
        const promise = pollLoginFlow(init);
        let caught: unknown = null;
        const capture = promise.catch((err: unknown): void => {
            caught = err;
        });
        await vi.advanceTimersByTimeAsync(20_000);
        await capture;
        expect(spy).toHaveBeenCalledTimes(MAX_LOGIN_FLOW_TRANSIENT_ERRORS + 1);
        expect(caught).toBeInstanceOf(Error);
        const errObj: Error = caught as Error;
        expect(errObj.message).not.toContain(init.pollToken);
        expect(errObj.message).not.toContain(encodedToken);
        expect(errObj.message).not.toContain(init.loginUrl);
        expect(errObj.message).not.toContain("secret-bearer");
        expect(errObj.message).toContain("Nextcloud sign-in poll failed:");
        expect(errObj.message).toContain("[REDACTED]");
        expect("cause" in errObj).toBe(false);

        // Longest-first scrubbing replaces overlapping loginUrl before shorter pollToken substring
        const overlapInit = {
            loginUrl: "https://cloud.example.com/login/v2/flow/tok+1",
            pollEndpoint: "https://cloud.example.com/login/v2/poll",
            pollToken: "tok+1"
        };
        spy.mockReset();
        for (let i: number = 0; i <= MAX_LOGIN_FLOW_TRANSIENT_ERRORS; i += 1) {
            spy.mockRejectedValueOnce(
                new Error(`failed at ${overlapInit.loginUrl}`)
            );
        }
        let overlapCaught: unknown = null;
        const overlapPromise = pollLoginFlow(overlapInit).catch((err: unknown): void => {
            overlapCaught = err;
        });
        await vi.advanceTimersByTimeAsync(20_000);
        await overlapPromise;
        expect((overlapCaught as Error).message).toBe(
            "Nextcloud sign-in poll failed: failed at [REDACTED]"
        );

        // Consecutive WebDavTimeoutError throws WebDavTimeoutError after exceeding limit
        spy.mockReset();
        for (let i: number = 0; i <= MAX_LOGIN_FLOW_TRANSIENT_ERRORS; i += 1) {
            spy.mockRejectedValueOnce(new WebDavTimeoutError("req timeout"));
        }
        const timeoutPromise = pollLoginFlow(init);
        const timeoutAssert = expect(timeoutPromise).rejects.toBeInstanceOf(WebDavTimeoutError);
        await vi.advanceTimersByTimeAsync(20_000);
        await timeoutAssert;
        expect(spy).toHaveBeenCalledTimes(MAX_LOGIN_FLOW_TRANSIENT_ERRORS + 1);

        // Non-Error rejection never leaks raw thrown value
        spy.mockReset();
        for (let i: number = 0; i <= MAX_LOGIN_FLOW_TRANSIENT_ERRORS; i += 1) {
            spy.mockRejectedValueOnce("raw-non-error-secret-string");
        }
        const nonErrPromise = pollLoginFlow(init);
        const nonErrAssert = expect(nonErrPromise).rejects.toThrow(
            /^Nextcloud sign-in poll failed\.$/
        );
        await vi.advanceTimersByTimeAsync(20_000);
        await nonErrAssert;
    });

    it("fails immediately on non-retryable statuses, mock-guard errors, and malformed or invalid 200 payloads", async () => {
        const init = {
            loginUrl: "https://cloud.example.com/login/v2/flow/abc",
            pollEndpoint: "https://cloud.example.com/login/v2/poll",
            pollToken: "tok"
        };
        for (const status of [302, 400, 401, 403, 405, 410, 500]) {
            const spy = vi
                .spyOn(obsidian, "requestUrl")
                .mockResolvedValueOnce(createResponse(status, ""));
            await expect(pollLoginFlow(init)).rejects.toThrow(
                `Nextcloud sign-in poll failed (HTTP ${status})`
            );
            expect(spy).toHaveBeenCalledTimes(1);
            spy.mockRestore();
        }

        const mockGuardSpy = vi
            .spyOn(obsidian, "requestUrl")
            .mockRejectedValueOnce(new Error("requestUrl must be mocked in unit tests"));
        await expect(pollLoginFlow(init)).rejects.toThrow("requestUrl must be mocked");
        expect(mockGuardSpy).toHaveBeenCalledTimes(1);
        mockGuardSpy.mockRestore();

        // Invalid JSON / oversized / polluted / invalid credentials on 200 must never retry
        const secretPw: string = "SUPER_SECRET_APP_PW";
        const invalidBodies: ReadonlyArray<readonly [string, string]> = [
            ["{bad-json", "Nextcloud sign-in returned invalid JSON."],
            [
                "a".repeat(MAX_LOGIN_FLOW_RESPONSE_CHARS + 1),
                "Nextcloud sign-in response exceeded the maximum allowed size."
            ],
            [
                '{"__proto__":{"a":1},"server":"https://cloud.example.com","loginName":"alice","appPassword":"pw"}',
                "Nextcloud sign-in returned invalid credentials."
            ],
            [
                '{"constructor":{},"server":"https://cloud.example.com","loginName":"alice","appPassword":"pw"}',
                "Nextcloud sign-in returned invalid credentials."
            ],
            [
                '{"prototype":{},"server":"https://cloud.example.com","loginName":"alice","appPassword":"pw"}',
                "Nextcloud sign-in returned invalid credentials."
            ],
            [
                JSON.stringify({ appPassword: secretPw, loginName: "alice", server: "https://evil.example" }),
                "Nextcloud sign-in returned invalid credentials."
            ],
            [
                JSON.stringify({ appPassword: secretPw, loginName: "alice", server: "http://cloud.example.com" }),
                "Nextcloud sign-in returned invalid credentials."
            ],
            [
                JSON.stringify({ appPassword: secretPw, loginName: "alice", server: "https://cloud.example.com:8443" }),
                "Nextcloud sign-in returned invalid credentials."
            ],
            [
                JSON.stringify({ appPassword: secretPw, loginName: "alice", server: "cloud.example.com" }),
                "Nextcloud sign-in returned invalid credentials."
            ],
            [
                JSON.stringify({ appPassword: secretPw, loginName: "alice", server: "https://u:p@cloud.example.com" }),
                "Nextcloud sign-in returned invalid credentials."
            ],
            [
                JSON.stringify({ appPassword: secretPw, loginName: "alice", server: "https://@cloud.example.com" }),
                "Nextcloud sign-in returned invalid credentials."
            ],
            [
                JSON.stringify({ appPassword: secretPw, loginName: "alice", server: "https:///@cloud.example.com" }),
                "Nextcloud sign-in returned invalid credentials."
            ],
            [
                JSON.stringify({ appPassword: secretPw, loginName: "alice", server: "https:///cloud.example.com" }),
                "Nextcloud sign-in returned invalid credentials."
            ],
            [
                JSON.stringify({ appPassword: secretPw, loginName: "alice", server: "https://cloud.example.com?q=1" }),
                "Nextcloud sign-in returned invalid credentials."
            ],
            [
                JSON.stringify({ appPassword: secretPw, loginName: "alice", server: "https://cloud.example.com#h" }),
                "Nextcloud sign-in returned invalid credentials."
            ],
            [
                JSON.stringify({ appPassword: secretPw, loginName: "", server: "https://cloud.example.com" }),
                "Nextcloud sign-in returned invalid credentials."
            ],
            [
                JSON.stringify({ appPassword: secretPw, loginName: "alice:bob", server: "https://cloud.example.com" }),
                "Nextcloud sign-in returned invalid credentials."
            ],
            [
                JSON.stringify({
                    appPassword: secretPw,
                    loginName: "a".repeat(MAX_LOGIN_FLOW_USERNAME_LENGTH + 1),
                    server: "https://cloud.example.com"
                }),
                "Nextcloud sign-in returned invalid credentials."
            ],
            [
                JSON.stringify({ appPassword: "   ", loginName: "alice", server: "https://cloud.example.com" }),
                "Nextcloud sign-in returned invalid credentials."
            ],
            [
                JSON.stringify({ appPassword: "pw\u0000bad", loginName: "alice", server: "https://cloud.example.com" }),
                "Nextcloud sign-in returned invalid credentials."
            ],
            [
                JSON.stringify({
                    appPassword: "p".repeat(MAX_LOGIN_FLOW_PASSWORD_LENGTH + 1),
                    loginName: "alice",
                    server: "https://cloud.example.com"
                }),
                "Nextcloud sign-in returned invalid credentials."
            ],
            [
                JSON.stringify({ loginName: "alice", server: "https://cloud.example.com" }),
                "Nextcloud sign-in returned invalid credentials."
            ]
        ];
        for (const [body, expectedMessage] of invalidBodies) {
            const spy = vi
                .spyOn(obsidian, "requestUrl")
                .mockResolvedValueOnce(createResponse(200, body));
            let caught: unknown = null;
            try {
                await pollLoginFlow(init);
            } catch (err: unknown) {
                caught = err;
            }
            expect(spy).toHaveBeenCalledTimes(1);
            expect(caught).toBeInstanceOf(Error);
            expect((caught as Error).message).toBe(expectedMessage);
            expect((caught as Error).message).not.toContain(secretPw);
            spy.mockRestore();
        }
    });

    it("aborts pollLoginFlow when pre-aborted, mid-request, or mid-delay", async () => {
        const init = {
            loginUrl: "https://cloud.example.com/login/v2/flow/abc",
            pollEndpoint: "https://cloud.example.com/login/v2/poll",
            pollToken: "tok"
        };
        const pre: AbortController = new AbortController();
        pre.abort();
        const spy = vi.spyOn(obsidian, "requestUrl");
        await expect(pollLoginFlow(init, pre.signal)).rejects.toBeInstanceOf(SyncCancelledError);
        expect(spy).not.toHaveBeenCalled();

        // Mid-request
        const midReq: AbortController = new AbortController();
        spy.mockImplementationOnce((): RequestUrlResponsePromise =>
            createResponsePromise(new Promise<RequestUrlResponse>(() => undefined))
        );
        const reqPromise = pollLoginFlow(init, midReq.signal);
        midReq.abort();
        await expect(reqPromise).rejects.toBeInstanceOf(SyncCancelledError);

        // Mid-delay
        vi.useFakeTimers();
        const midDelay: AbortController = new AbortController();
        spy.mockResolvedValueOnce(createResponse(404, ""));
        const delayPromise = pollLoginFlow(init, midDelay.signal);
        const delayAssert = expect(delayPromise).rejects.toBeInstanceOf(SyncCancelledError);
        await vi.advanceTimersByTimeAsync(500);
        midDelay.abort();
        await delayAssert;
    });

    it("handles backward clock steps, refreshes elapsed time after delay, and clamps timeout/delay to MAX_LOGIN_FLOW_POLL_DURATION_MS", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(10_000);
        const setTimeoutSpy = vi.spyOn(window, "setTimeout");
        const init = {
            loginUrl: "https://cloud.example.com/login/v2/flow/abc",
            pollEndpoint: "https://cloud.example.com/login/v2/poll",
            pollToken: "tok"
        };
        const spy = vi.spyOn(obsidian, "requestUrl");
        spy.mockImplementationOnce((): RequestUrlResponsePromise => {
            // Backward clock jump during first poll must not increase elapsed time or throw
            vi.setSystemTime(5_000);
            return createResponsePromise(Promise.resolve(createResponse(404, "")));
        })
            .mockImplementationOnce((): RequestUrlResponsePromise => {
                // Jump close to expiry: 500ms remaining (elapsed already = 2_000ms from first delay)
                vi.setSystemTime(
                    5_000 + MAX_LOGIN_FLOW_POLL_DURATION_MS - 500
                );
                return createResponsePromise(Promise.resolve(createResponse(404, "")));
            })
            .mockImplementationOnce((): RequestUrlResponsePromise => {
                return createResponsePromise(Promise.resolve(createResponse(404, "")));
            });

        const promise = pollLoginFlow(init);
        const assertion = expect(promise).rejects.toSatisfy(
            (err: unknown): boolean =>
                err instanceof WebDavTimeoutError &&
                err.message === "Nextcloud sign-in timed out."
        );
        await vi.advanceTimersByTimeAsync(LOGIN_FLOW_POLL_INTERVAL_MS);
        const recordedBeforeSecondDelay: number[] = setTimeoutSpy.mock.calls.map(
            (call): number => Number(call[1])
        );
        expect(recordedBeforeSecondDelay).toContain(500);
        await vi.advanceTimersByTimeAsync(500);
        await assertion;
        // Must NOT send a 3rd request because step 1 refreshes elapsedMs after the 500ms delay
        expect(spy).toHaveBeenCalledTimes(2);

        // Per-request timeout clamping when remainingMs < LOGIN_FLOW_REQUEST_TIMEOUT_MS
        setTimeoutSpy.mockClear();
        spy.mockReset();
        vi.setSystemTime(1_000);
        spy.mockImplementationOnce((): RequestUrlResponsePromise => {
            vi.setSystemTime(1_000 + MAX_LOGIN_FLOW_POLL_DURATION_MS - 3_500);
            return createResponsePromise(Promise.resolve(createResponse(404, "")));
        }).mockImplementationOnce((): RequestUrlResponsePromise => {
            return createResponsePromise(new Promise<RequestUrlResponse>(() => undefined));
        });
        const clampPromise = pollLoginFlow(init);
        const clampAssert = expect(clampPromise).rejects.toBeInstanceOf(WebDavTimeoutError);
        // Advance 2_000ms poll delay so attempt 2 starts with 1_500ms remaining
        await vi.advanceTimersByTimeAsync(LOGIN_FLOW_POLL_INTERVAL_MS);
        const clampedTimeouts: number[] = setTimeoutSpy.mock.calls.map((call): number =>
            Number(call[1])
        );
        expect(clampedTimeouts).toEqual([
            LOGIN_FLOW_REQUEST_TIMEOUT_MS,
            LOGIN_FLOW_POLL_INTERVAL_MS,
            1_500
        ]);
        await vi.advanceTimersByTimeAsync(1_500);
        await clampAssert;

        // Frozen clock terminates strictly at MAX_LOGIN_FLOW_POLL_ATTEMPTS with WebDavTimeoutError
        spy.mockReset();
        spy.mockResolvedValue(createResponse(404, ""));
        const dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(1_000);
        try {
            const capPromise = pollLoginFlow(init);
            const capAssert = expect(capPromise).rejects.toBeInstanceOf(WebDavTimeoutError);
            await vi.advanceTimersByTimeAsync(
                MAX_LOGIN_FLOW_POLL_ATTEMPTS * LOGIN_FLOW_POLL_INTERVAL_MS
            );
            await capAssert;
            expect(spy).toHaveBeenCalledTimes(MAX_LOGIN_FLOW_POLL_ATTEMPTS);
        } finally {
            dateNowSpy.mockRestore();
        }
    });

    it("rejects raw pathname traversal, malformed authority, and subpath escapes while skipping trailing delay on final poll attempt", async () => {
        // 1. deriveInstanceBaseUrl rejects raw traversal and bad percent escapes
        for (const badServer of [
            "https://cloud.example.com/nextcloud/../escape",
            "https://cloud.example.com/nextcloud/%2e%2e/escape",
            "https://cloud.example.com/nextcloud/a%2fb",
            "https://cloud.example.com/nextcloud/a%5cb",
            "https://cloud.example.com/nextcloud/a%00b",
            "https://cloud.example.com/nextcloud/%ZZ"
        ]) {
            await expect(
                initiateLoginFlow(badServer),
                `expected rejection for serverUrl=${badServer}`
            ).rejects.toThrow("Invalid Nextcloud server URL");
        }

        // 2. validateLoginFlowUrl rejects port 0, trailing colon, bad hostname dots, and raw path traversal
        const badFlowUrls: ReadonlyArray<string> = [
            "https://cloud.example.com:0/login/v2/flow/abc",
            "https://cloud.example.com:/login/v2/flow/abc",
            "https://cloud.example.com/login/../escape",
            "https://cloud.example.com/login/%2e%2e/escape",
            "https://cloud.example.com/login/a%2fb",
            "https://cloud.example.com/login/a%5cb",
            "https://cloud.example.com/login/%ZZ"
        ];
        for (const badFlowUrl of badFlowUrls) {
            vi.spyOn(obsidian, "requestUrl").mockResolvedValueOnce(
                createResponse(
                    200,
                    JSON.stringify({
                        login: badFlowUrl,
                        poll: {
                            endpoint: "https://cloud.example.com/login/v2/poll",
                            token: "valid-token"
                        }
                    })
                )
            );
            await expect(
                initiateLoginFlow("https://cloud.example.com"),
                `expected login rejection for ${badFlowUrl}`
            ).rejects.toThrow("Nextcloud sign-in returned an invalid response.");
        }

        // 3. Subpath scoping enforces boundary on login, poll.endpoint, and credentials.server
        for (const escapedUrl of [
            "https://cloud.example.com/login/v2/flow/abc",
            "https://cloud.example.com/other/login/v2/flow/abc",
            "https://cloud.example.com/nextcloud-evil/login/v2/flow/abc"
        ]) {
            vi.spyOn(obsidian, "requestUrl").mockResolvedValueOnce(
                createResponse(
                    200,
                    JSON.stringify({
                        login: escapedUrl,
                        poll: {
                            endpoint: "https://cloud.example.com/nextcloud/login/v2/poll",
                            token: "valid-token"
                        }
                    })
                )
            );
            await expect(
                initiateLoginFlow("https://cloud.example.com/nextcloud"),
                `expected subpath login escape rejection for ${escapedUrl}`
            ).rejects.toThrow("Nextcloud sign-in returned an invalid response.");
        }

        vi.spyOn(obsidian, "requestUrl").mockResolvedValueOnce(
            createResponse(
                200,
                JSON.stringify({
                    login: "https://cloud.example.com/nextcloud/login/v2/flow/abc",
                    poll: {
                        endpoint: "https://cloud.example.com/nextcloud-evil/login/v2/poll",
                        token: "valid-token"
                    }
                })
            )
        );
        await expect(
            initiateLoginFlow("https://cloud.example.com/nextcloud")
        ).rejects.toThrow("Nextcloud sign-in returned an invalid response.");

        // Valid subpath init propagates prefix through pollLoginFlow to reject escaped credentials.server
        vi.spyOn(obsidian, "requestUrl").mockResolvedValueOnce(
            createResponse(
                200,
                createValidInitJson("https://cloud.example.com/nextcloud")
            )
        );
        const subpathInit = await initiateLoginFlow("https://cloud.example.com/nextcloud");
        for (const escapedServer of [
            "https://cloud.example.com",
            "https://cloud.example.com/",
            "https://cloud.example.com/other/",
            "https://cloud.example.com/nextcloud-evil/"
        ]) {
            vi.spyOn(obsidian, "requestUrl").mockResolvedValueOnce(
                createResponse(
                    200,
                    JSON.stringify({
                        appPassword: "pw-1",
                        loginName: "alice",
                        server: escapedServer
                    })
                )
            );
            await expect(
                pollLoginFlow(subpathInit),
                `expected credentials.server escape rejection for ${escapedServer}`
            ).rejects.toThrow("Nextcloud sign-in returned invalid credentials.");
        }

        // Valid subpath credentials.server succeeds (exact subpath or trailing slash)
        vi.spyOn(obsidian, "requestUrl").mockResolvedValueOnce(
            createResponse(
                200,
                JSON.stringify({
                    appPassword: "pw-1",
                    loginName: "alice",
                    server: "https://cloud.example.com/nextcloud"
                })
            )
        );
        await expect(pollLoginFlow(subpathInit)).resolves.toEqual({
            appPassword: "pw-1",
            loginName: "alice",
            server: "https://cloud.example.com/nextcloud"
        });

        // Direct pollLoginFlow with subpath pollEndpoint also scopes credentials.server
        vi.spyOn(obsidian, "requestUrl").mockResolvedValueOnce(
            createResponse(
                200,
                JSON.stringify({
                    appPassword: "pw-1",
                    loginName: "alice",
                    server: "https://cloud.example.com/other"
                })
            )
        );
        await expect(
            pollLoginFlow({
                loginUrl: "https://cloud.example.com/team/nc/login/v2/flow/abc",
                pollEndpoint: "https://cloud.example.com/team/nc/index.php/login/v2/poll",
                pollToken: "tok"
            })
        ).rejects.toThrow("Nextcloud sign-in returned invalid credentials.");

        // Direct pollLoginFlow rejects port 0, trailing colon, and bad hostname dots on pollEndpoint
        for (const badEndpoint of [
            "https://cloud.example.com:0/login/v2/poll",
            "https://cloud.example.com:/login/v2/poll",
            "https://cloud.example.com./login/v2/poll"
        ]) {
            await expect(
                pollLoginFlow({
                    loginUrl: "https://cloud.example.com/login/v2/flow/abc",
                    pollEndpoint: badEndpoint,
                    pollToken: "tok"
                }),
                `expected pollEndpoint rejection for ${badEndpoint}`
            ).rejects.toThrow("Invalid Nextcloud sign-in poll configuration.");
        }

        // 4. Final poll attempt does not schedule a trailing util.delay()
        vi.useFakeTimers();
        const spy = vi
            .spyOn(obsidian, "requestUrl")
            .mockResolvedValue(createResponse(404, ""));
        const dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(1_000);
        const setTimeoutSpy = vi.spyOn(window, "setTimeout");
        try {
            const noTrailingSleepPromise = pollLoginFlow({
                loginUrl: "https://cloud.example.com/login/v2/flow/abc",
                pollEndpoint: "https://cloud.example.com/login/v2/poll",
                pollToken: "tok"
            });
            let settled: boolean = false;
            let caughtErr: unknown = null;
            const tracked = noTrailingSleepPromise.catch((err: unknown): void => {
                settled = true;
                caughtErr = err;
            });
            await vi.advanceTimersByTimeAsync(
                (MAX_LOGIN_FLOW_POLL_ATTEMPTS - 1) * LOGIN_FLOW_POLL_INTERVAL_MS
            );
            await tracked;
            expect(settled).toBe(true);
            expect(caughtErr).toBeInstanceOf(WebDavTimeoutError);
            expect(spy).toHaveBeenCalledTimes(MAX_LOGIN_FLOW_POLL_ATTEMPTS);
            const pollDelays: number[] = setTimeoutSpy.mock.calls
                .map((call): number => Number(call[1]))
                .filter((ms: number): boolean => ms === LOGIN_FLOW_POLL_INTERVAL_MS);
            expect(pollDelays).toHaveLength(MAX_LOGIN_FLOW_POLL_ATTEMPTS - 1);
        } finally {
            dateNowSpy.mockRestore();
        }
    });

    it("enforces exact Login Flow v2 path suffixes for login and poll.endpoint with and without subpath prefixes or index.php", async () => {
        // 1. Valid root and subpath forms (with and without /index.php) succeed in initiateLoginFlow
        const validInitCases: ReadonlyArray<{
            login: string;
            pollEndpoint: string;
            serverUrl: string;
        }> = [
            {
                login: "https://cloud.example.com/login/v2/flow/tok-1",
                pollEndpoint: "https://cloud.example.com/login/v2/poll",
                serverUrl: "https://cloud.example.com"
            },
            {
                login: "https://cloud.example.com/index.php/login/v2/flow/tok-2",
                pollEndpoint: "https://cloud.example.com/index.php/login/v2/poll",
                serverUrl: "https://cloud.example.com"
            },
            {
                login: "https://cloud.example.com/index.php/login/v2/flow/tok-3?redirect=%2Fapps",
                pollEndpoint: "https://cloud.example.com/login/v2/poll",
                serverUrl: "https://cloud.example.com"
            },
            {
                login: "https://cloud.example.com/nextcloud/login/v2/flow/tok-4",
                pollEndpoint: "https://cloud.example.com/nextcloud/login/v2/poll",
                serverUrl: "https://cloud.example.com/nextcloud"
            },
            {
                login: "https://cloud.example.com/nextcloud/index.php/login/v2/flow/tok-5",
                pollEndpoint: "https://cloud.example.com/nextcloud/index.php/login/v2/poll",
                serverUrl: "https://cloud.example.com/nextcloud"
            },
            {
                login: "https://cloud.example.com/team/nc/index.php/login/v2/flow/tok-6",
                pollEndpoint: "https://cloud.example.com/team/nc/login/v2/poll",
                serverUrl: "https://cloud.example.com/team/nc/"
            }
        ];

        for (const testCase of validInitCases) {
            const spy = vi
                .spyOn(obsidian, "requestUrl")
                .mockResolvedValueOnce(
                    createResponse(
                        200,
                        JSON.stringify({
                            login: testCase.login,
                            poll: {
                                endpoint: testCase.pollEndpoint,
                                token: "valid-token"
                            }
                        })
                    )
                );
            await expect(
                initiateLoginFlow(testCase.serverUrl),
                `expected valid init for ${testCase.login} / ${testCase.pollEndpoint}`
            ).resolves.toEqual({
                loginUrl: testCase.login,
                pollEndpoint: testCase.pollEndpoint,
                pollToken: "valid-token"
            });
            spy.mockRestore();
        }

        // 2. Arbitrary same-origin paths, missing flow token, and extra segments are rejected for login
        const invalidRootLogins: ReadonlyArray<string> = [
            "https://cloud.example.com/other-app/action",
            "https://cloud.example.com/other-app/internal-post",
            "https://cloud.example.com/login/v2/flow",
            "https://cloud.example.com/login/v2/flow/",
            "https://cloud.example.com/index.php/login/v2/flow",
            "https://cloud.example.com/index.php/login/v2/flow/",
            "https://cloud.example.com/login/v2/flow/abc/extra",
            "https://cloud.example.com/index.php/login/v2/flow/abc/extra",
            "https://cloud.example.com/login/v2/poll",
            "https://cloud.example.com/sub/login/v2/flow/abc",
            "https://cloud.example.com/index.php/index.php/login/v2/flow/abc"
        ];
        for (const badLogin of invalidRootLogins) {
            vi.spyOn(obsidian, "requestUrl").mockResolvedValueOnce(
                createResponse(
                    200,
                    JSON.stringify({
                        login: badLogin,
                        poll: {
                            endpoint: "https://cloud.example.com/login/v2/poll",
                            token: "valid-token"
                        }
                    })
                )
            );
            await expect(
                initiateLoginFlow("https://cloud.example.com"),
                `expected login rejection for ${badLogin}`
            ).rejects.toThrow("Nextcloud sign-in returned an invalid response.");
        }

        // 3. Arbitrary same-origin paths and extra segments are rejected for poll.endpoint in initiateLoginFlow
        const invalidRootEndpoints: ReadonlyArray<string> = [
            "https://cloud.example.com/other-app/internal-post",
            "https://cloud.example.com/other-app/action",
            "https://cloud.example.com/login/v2/poll/extra",
            "https://cloud.example.com/index.php/login/v2/poll/extra",
            "https://cloud.example.com/login/v2/flow/abc",
            "https://cloud.example.com/sub/login/v2/poll",
            "https://cloud.example.com/index.php/index.php/login/v2/poll"
        ];
        for (const badEndpoint of invalidRootEndpoints) {
            vi.spyOn(obsidian, "requestUrl").mockResolvedValueOnce(
                createResponse(
                    200,
                    JSON.stringify({
                        login: "https://cloud.example.com/login/v2/flow/abc",
                        poll: {
                            endpoint: badEndpoint,
                            token: "valid-token"
                        }
                    })
                )
            );
            await expect(
                initiateLoginFlow("https://cloud.example.com"),
                `expected poll.endpoint rejection for ${badEndpoint}`
            ).rejects.toThrow("Nextcloud sign-in returned an invalid response.");
        }

        // 4. Subpath server rejects non-Login-Flow-v2 paths under the same subpath prefix
        for (const badSubpathLogin of [
            "https://cloud.example.com/nextcloud/other-app/action",
            "https://cloud.example.com/nextcloud/sub/login/v2/flow/abc",
            "https://cloud.example.com/nextcloud/login/v2/flow/",
            "https://cloud.example.com/nextcloud/login/v2/flow/abc/extra"
        ]) {
            vi.spyOn(obsidian, "requestUrl").mockResolvedValueOnce(
                createResponse(
                    200,
                    JSON.stringify({
                        login: badSubpathLogin,
                        poll: {
                            endpoint: "https://cloud.example.com/nextcloud/login/v2/poll",
                            token: "valid-token"
                        }
                    })
                )
            );
            await expect(
                initiateLoginFlow("https://cloud.example.com/nextcloud"),
                `expected subpath login rejection for ${badSubpathLogin}`
            ).rejects.toThrow("Nextcloud sign-in returned an invalid response.");
        }

        for (const badSubpathEndpoint of [
            "https://cloud.example.com/nextcloud/other-app/internal-post",
            "https://cloud.example.com/nextcloud/sub/login/v2/poll",
            "https://cloud.example.com/nextcloud/login/v2/poll/extra"
        ]) {
            vi.spyOn(obsidian, "requestUrl").mockResolvedValueOnce(
                createResponse(
                    200,
                    JSON.stringify({
                        login: "https://cloud.example.com/nextcloud/login/v2/flow/abc",
                        poll: {
                            endpoint: badSubpathEndpoint,
                            token: "valid-token"
                        }
                    })
                )
            );
            await expect(
                initiateLoginFlow("https://cloud.example.com/nextcloud"),
                `expected subpath poll.endpoint rejection for ${badSubpathEndpoint}`
            ).rejects.toThrow("Nextcloud sign-in returned an invalid response.");
        }

        // 5. Direct pollLoginFlow rejects non-poll endpoints without issuing any request
        const directPollSpy = vi.spyOn(obsidian, "requestUrl");
        for (const badDirectEndpoint of [
            "https://cloud.example.com/other-app/internal-post",
            "https://cloud.example.com/other-app/action",
            "https://cloud.example.com/poll",
            "https://cloud.example.com/login/v2/poll/extra",
            "https://cloud.example.com/login/v2/flow/abc",
            "https://cloud.example.com/nextcloud/other-app/internal-post"
        ]) {
            await expect(
                pollLoginFlow({
                    loginUrl: "https://cloud.example.com/login/v2/flow/abc",
                    pollEndpoint: badDirectEndpoint,
                    pollToken: "tok"
                }),
                `expected direct pollLoginFlow rejection for ${badDirectEndpoint}`
            ).rejects.toThrow("Invalid Nextcloud sign-in poll configuration.");
        }
        expect(directPollSpy).not.toHaveBeenCalled();

        // 6. Mutated init.pollEndpoint after initiateLoginFlow is rejected by resolvePollEndpointScope
        directPollSpy.mockResolvedValueOnce(
            createResponse(200, createValidInitJson("https://cloud.example.com/nextcloud"))
        );
        const registeredInit = await initiateLoginFlow("https://cloud.example.com/nextcloud");
        directPollSpy.mockClear();
        const mutableInit: { loginUrl: string; pollEndpoint: string; pollToken: string } =
            registeredInit;
        mutableInit.pollEndpoint = "https://cloud.example.com/nextcloud/other-app/internal-post";
        await expect(pollLoginFlow(registeredInit)).rejects.toThrow(
            "Invalid Nextcloud sign-in poll configuration."
        );
        mutableInit.pollEndpoint = "https://cloud.example.com/nextcloud/sub/login/v2/poll";
        await expect(pollLoginFlow(registeredInit)).rejects.toThrow(
            "Invalid Nextcloud sign-in poll configuration."
        );
        expect(directPollSpy).not.toHaveBeenCalled();

        // 7. Direct pollLoginFlow accepts valid /login/v2/poll and /index.php/login/v2/poll (root and subpath)
        for (const [endpoint, server] of [
            ["https://cloud.example.com/login/v2/poll", "https://cloud.example.com"],
            ["https://cloud.example.com/index.php/login/v2/poll", "https://cloud.example.com"],
            ["https://cloud.example.com/nextcloud/login/v2/poll", "https://cloud.example.com/nextcloud"],
            ["https://cloud.example.com/nextcloud/index.php/login/v2/poll", "https://cloud.example.com/nextcloud"]
        ] as const) {
            directPollSpy.mockResolvedValueOnce(
                createResponse(
                    200,
                    JSON.stringify({
                        appPassword: "pw-ok",
                        loginName: "alice",
                        server
                    })
                )
            );
            await expect(
                pollLoginFlow({
                    loginUrl: `${server}/login/v2/flow/abc`,
                    pollEndpoint: endpoint,
                    pollToken: "tok"
                }),
                `expected valid direct pollLoginFlow for ${endpoint}`
            ).resolves.toEqual({
                appPassword: "pw-ok",
                loginName: "alice",
                server
            });
        }
    });
});

describe("LoginFlowController rollback and persistence safety", () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });

    it("rolls back settings and restores appPassword with CAS on mid-save abort rejection and skipped unload save", async () => {
        const initJson: string = createValidInitJson(
            "https://cloud.example.com",
            "/login/v2/flow/tok",
            "poll-tok"
        );
        const credsJson: string = JSON.stringify({
            appPassword: "generated-pw",
            loginName: "bob",
            server: "https://cloud.example.com/nextcloud"
        });
        const notifySpy = vi
            .spyOn(log, "notify")
            .mockImplementation((): void => undefined);
        const errorSpy = vi
            .spyOn(log, "error")
            .mockImplementation((): void => undefined);
        vi.spyOn(window, "open").mockReturnValue(null);

        // 1. Mid-save abort + saveSettingsPersisted rejection still rolls back settings and calls restoreAppPassword with CAS password
        const settings: VaultDavSettings = {
            ...DEFAULT_SETTINGS,
            appPasswordSecret: "existing-slot",
            url: "https://cloud.example.com",
            username: "alice"
        };
        const storedResult: StoredAppPasswordResult = {
            previousSecretValue: "prior-pw",
            reusedExistingSlot: true,
            secretId: "existing-slot"
        };
        const restoreSpy = vi.fn(
            (
                _stored: StoredAppPasswordResult,
                _expectedCurrentPassword?: string
            ): boolean => true
        );
        let rejectSave!: (err: Error) => void;
        let markSaveStarted!: () => void;
        const saveStarted: Promise<void> = new Promise<void>((resolve) => {
            markSaveStarted = resolve;
        });
        let controller!: LoginFlowController;
        const host: LoginFlowHost = {
            cancelSignIn: (): void => {
                controller.cancelSignIn();
            },
            getActiveTargetId: () => "nextcloud",
            getLifecycleVersion: (): number => 1,
            getSettings: (): VaultDavSettings => settings,
            hasSecretStorage: (): boolean => true,
            isUnloaded: (): boolean => false,
            restoreAppPassword: restoreSpy,
            saveSettings: async (): Promise<void> => undefined,
            saveSettingsPersisted: (): Promise<boolean> => {
                markSaveStarted();
                return new Promise<boolean>((_resolve, reject) => {
                    rejectSave = reject;
                });
            },
            storeAppPasswordWithRollback: (): StoredAppPasswordResult =>
                storedResult
        };
        controller = new LoginFlowController(host);

        vi.spyOn(obsidian, "requestUrl")
            .mockResolvedValueOnce(createResponse(200, initJson))
            .mockResolvedValueOnce(createResponse(200, credsJson));
        const abortedFlow: Promise<boolean> = controller.signInWithNextcloud();
        await saveStarted;
        controller.cancelSignIn();
        rejectSave(new Error("ENOSPC"));

        expect(await abortedFlow).toBe(false);
        expect(settings.url).toBe("https://cloud.example.com");
        expect(settings.username).toBe("alice");
        expect(settings.appPasswordSecret).toBe("existing-slot");
        expect(restoreSpy).toHaveBeenCalledTimes(1);
        expect(restoreSpy).toHaveBeenCalledWith(storedResult, "generated-pw");
        expect(errorSpy).not.toHaveBeenCalled();
        expect(notifySpy).not.toHaveBeenCalledWith(
            "Sign-in failed: could not save settings."
        );

        // 2. saveSettingsPersisted returning false (e.g. skipped after onunload) rolls back settings and restores secret with CAS
        restoreSpy.mockClear();
        notifySpy.mockClear();
        errorSpy.mockClear();
        let unloaded: boolean = false;
        let resolveSkippedSave!: (persisted: boolean) => void;
        let markSkippedSaveStarted!: () => void;
        const skippedSaveStarted: Promise<void> = new Promise<void>(
            (resolve) => {
                markSkippedSaveStarted = resolve;
            }
        );
        const unloadHost: LoginFlowHost = {
            cancelSignIn: (): void => {
                unloadController.cancelSignIn();
            },
            getActiveTargetId: () => "nextcloud",
            getLifecycleVersion: (): number => (unloaded ? 2 : 1),
            getSettings: (): VaultDavSettings => settings,
            hasSecretStorage: (): boolean => true,
            isUnloaded: (): boolean => unloaded,
            restoreAppPassword: restoreSpy,
            saveSettings: async (): Promise<void> => undefined,
            saveSettingsPersisted: (): Promise<boolean> => {
                markSkippedSaveStarted();
                return new Promise<boolean>((resolve) => {
                    resolveSkippedSave = resolve;
                });
            },
            storeAppPasswordWithRollback: (): StoredAppPasswordResult =>
                storedResult
        };
        const unloadController: LoginFlowController = new LoginFlowController(
            unloadHost
        );

        vi.spyOn(obsidian, "requestUrl")
            .mockResolvedValueOnce(createResponse(200, initJson))
            .mockResolvedValueOnce(createResponse(200, credsJson));
        const unloadedFlow: Promise<boolean> =
            unloadController.signInWithNextcloud();
        await skippedSaveStarted;
        unloaded = true;
        resolveSkippedSave(false);

        expect(await unloadedFlow).toBe(false);
        expect(settings.url).toBe("https://cloud.example.com");
        expect(settings.username).toBe("alice");
        expect(settings.appPasswordSecret).toBe("existing-slot");
        expect(restoreSpy).toHaveBeenCalledTimes(1);
        expect(restoreSpy).toHaveBeenCalledWith(storedResult, "generated-pw");
        expect(errorSpy).not.toHaveBeenCalled();
        expect(notifySpy).not.toHaveBeenCalledWith("Signed in to Nextcloud.");
    });
});
