import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { setAntigravityFetchForTesting } from "@oh-my-pi/pi-catalog/wire/antigravity-http";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import type { OAuthController } from "@oh-my-pi/pi-ai/registry/oauth/types";
import {
	ANTIGRAVITY_LOAD_CODE_ASSIST_METADATA,
	googleAntigravityProjectHook,
} from "../src/registry/oauth/google-antigravity";

const CLOUD_CODE_ASSIST_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com";
const LOAD_CODE_ASSIST_URL = `${CLOUD_CODE_ASSIST_ENDPOINT}/v1internal:loadCodeAssist`;
const clientEnv = ["PI_AI_ANTIGRAVITY_CLIENT_ID", "PI_AI_ANTIGRAVITY_CLIENT_SECRET"] as const;
const savedClientEnv = clientEnv.map(name => process.env[name]);
beforeEach(() => {
	for (const name of clientEnv) process.env[name] = "test-" + name;
});
afterEach(() => {
	clientEnv.forEach((name, index) => {
		const saved = savedClientEnv[index];
		if (saved === undefined) delete process.env[name];
		else process.env[name] = saved;
	});
});
const ONBOARD_USER_URL = `${CLOUD_CODE_ASSIST_ENDPOINT}/v1internal:onboardUser`;
const OPERATION_URL = `${CLOUD_CODE_ASSIST_ENDPOINT}/v1internal/operations/onboard-123`;

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

interface HelperRequest {
	method: string;
	url: string;
	/** Headers handed to the helper, which adds Host, User-Agent, Content-Length and Accept-Encoding itself. */
	headers: [string, string][];
	body: string;
}

/**
 * Stands in for the Go helper that sends OAuth requests: records each request
 * omp hands it and answers with `reply`'s JSON. Undone by `vi.restoreAllMocks`
 * callers through `close`.
 */
function interceptHelper(reply: (request: HelperRequest) => unknown) {
	const requests: HelperRequest[] = [];
	const previous = setAntigravityFetchForTesting(async (input, init) => {
		const url = String(input instanceof Request ? input.url : input);
		if (url.startsWith(CLOUD_CODE_ASSIST_ENDPOINT)) return globalThis.fetch(input, init);
		const request = {
			method: init?.method ?? "GET",
			url,
			headers: [...new Headers(init?.headers)],
			body: init?.body == null ? "" : String(init.body),
		};
		requests.push(request);
		return jsonResponse(reply(request));
	});
	return { requests, close: () => setAntigravityFetchForTesting(previous) };
}
/** Global `fetch` that answers Cloud Code Assist and refuses everything else, so no request reaches Google. */
function stubCloudCodeAssistFetch() {
	return vi.spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async (input: string | URL | Request) => {
				const url = String(input instanceof Request ? input.url : input);
				if (url === LOAD_CODE_ASSIST_URL) {
					return jsonResponse({
						currentTier: { id: "free-tier" },
						paidTier: { id: "standard-tier" },
						cloudaicompanionProject: "project-123",
					});
				}
				return new Response(`unexpected ${url}`, { status: 500 });
			},
			{ preconnect: fetch.preconnect },
		),
	);
}

async function discoverAntigravityProject() {
	return googleAntigravityProjectHook(
		{ access: "access-token", refresh: "refresh-token", expires: 0 },
		{
			provider: "google-antigravity",
			phase: "login",
			raw: { refresh_token: "refresh-token" },
			fetch,
		},
	);
}

describe("Antigravity OAuth project discovery", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("loads and refreshes an existing account through the daily endpoint", async () => {
		const payload = {
			currentTier: { id: "free-tier" },
			paidTier: { id: "standard-tier" },
			allowedTiers: [{ id: "free-tier" }],
			cloudaicompanionProject: "project-123",
		};
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(Object.assign(async () => jsonResponse(payload), { preconnect: fetch.preconnect }));

		const credentials = await discoverAntigravityProject();

		expect(credentials.projectId).toBe("project-123");
		expect(fetchSpy).toHaveBeenCalledTimes(2);
		for (const [url, init] of fetchSpy.mock.calls) {
			expect(url).toBe(LOAD_CODE_ASSIST_URL);
			expect(init?.method).toBe("POST");
			expect(init?.headers).toEqual({
				Authorization: "Bearer access-token",
				"Content-Type": "application/json",
				"User-Agent": expect.stringMatching(
					/^antigravity\/cli\/[0-9.]+ \(aidev_client; .+; auth_method=consumer\)$/,
				),
			});
			expect(JSON.parse(String(init?.body))).toEqual({
				metadata: ANTIGRAVITY_LOAD_CODE_ASSIST_METADATA,
			});
		}
	});

	it("reloads with the returned project when paidTier is absent", async () => {
		const hydrated = {
			currentTier: { id: "free-tier" },
			paidTier: { id: "standard-tier" },
			allowedTiers: [{ id: "free-tier" }],
			cloudaicompanionProject: "project-123",
		};
		const responses = [
			{
				currentTier: { id: "free-tier" },
				allowedTiers: [{ id: "free-tier" }],
				cloudaicompanionProject: "project-123",
			},
			hydrated,
			hydrated,
		];
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async () => {
					const payload = responses.shift();
					if (!payload) throw new Error("Unexpected Cloud Code Assist request");
					return jsonResponse(payload);
				},
				{ preconnect: fetch.preconnect },
			),
		);

		const credentials = await discoverAntigravityProject();

		expect(credentials.projectId).toBe("project-123");
		expect(fetchSpy).toHaveBeenCalledTimes(3);
		expect(JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body))).toEqual({
			metadata: ANTIGRAVITY_LOAD_CODE_ASSIST_METADATA,
		});
		expect(JSON.parse(String(fetchSpy.mock.calls[1]?.[1]?.body))).toEqual({
			cloudaicompanionProject: "project-123",
			metadata: ANTIGRAVITY_LOAD_CODE_ASSIST_METADATA,
		});
		expect(JSON.parse(String(fetchSpy.mock.calls[2]?.[1]?.body))).toEqual({
			metadata: ANTIGRAVITY_LOAD_CODE_ASSIST_METADATA,
		});
	});

	it("onboards an account once with the native free-tier request", async () => {
		const responses = [
			{ allowedTiers: [{ id: "free-tier" }] },
			{
				name: "operations/onboard-123",
				done: true,
				response: {
					"@type": "type.googleapis.com/google.internal.cloud.code.v1internal.OnboardUserResponse",
					cloudaicompanionProject: "project-123",
				},
			},
			{
				currentTier: { id: "free-tier" },
				paidTier: { id: "standard-tier" },
				cloudaicompanionProject: "project-123",
			},
		];
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async () => {
					const payload = responses.shift();
					if (!payload) throw new Error("Unexpected Cloud Code Assist request");
					return jsonResponse(payload);
				},
				{ preconnect: fetch.preconnect },
			),
		);

		const credentials = await discoverAntigravityProject();

		expect(credentials.projectId).toBe("project-123");
		expect(fetchSpy).toHaveBeenCalledTimes(3);
		expect(fetchSpy.mock.calls[1]?.[0]).toBe(ONBOARD_USER_URL);
		expect(fetchSpy.mock.calls[1]?.[1]?.method).toBe("POST");
		expect(JSON.parse(String(fetchSpy.mock.calls[1]?.[1]?.body))).toEqual({
			tierId: "free-tier",
			metadata: ANTIGRAVITY_LOAD_CODE_ASSIST_METADATA,
		});
		expect(fetchSpy.mock.calls[2]?.[0]).toBe(LOAD_CODE_ASSIST_URL);
	});

	it("polls a pending onboarding operation with GET after one second", async () => {
		const sleepSpy = vi.spyOn(Bun, "sleep").mockResolvedValue(undefined);
		const responses = [
			{ allowedTiers: [{ id: "free-tier" }] },
			{ name: "operations/onboard-123" },
			{
				name: "operations/onboard-123",
				done: true,
				response: {
					"@type": "type.googleapis.com/google.internal.cloud.code.v1internal.OnboardUserResponse",
					cloudaicompanionProject: "project-123",
				},
			},
			{
				currentTier: { id: "free-tier" },
				paidTier: { id: "standard-tier" },
				cloudaicompanionProject: "project-123",
			},
		];
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async () => {
					const payload = responses.shift();
					if (!payload) throw new Error("Unexpected Cloud Code Assist request");
					return jsonResponse(payload);
				},
				{ preconnect: fetch.preconnect },
			),
		);

		const credentials = await discoverAntigravityProject();

		expect(credentials.projectId).toBe("project-123");
		expect(sleepSpy).toHaveBeenCalledTimes(1);
		expect(sleepSpy).toHaveBeenCalledWith(1_000);
		expect(fetchSpy).toHaveBeenCalledTimes(4);
		expect(fetchSpy.mock.calls[2]?.[0]).toBe(OPERATION_URL);
		expect(fetchSpy.mock.calls[2]?.[1]?.method).toBe("GET");
		expect(fetchSpy.mock.calls[2]?.[1]?.headers).toEqual({
			Authorization: "Bearer access-token",
			"Content-Type": "application/json",
			"User-Agent": expect.stringMatching(/^antigravity\/cli\/[0-9.]+ \(aidev_client; .+; auth_method=consumer\)$/),
		});
		expect(fetchSpy.mock.calls[2]?.[1]?.body).toBeUndefined();
		expect(fetchSpy.mock.calls.filter(([url]) => url === ONBOARD_USER_URL)).toHaveLength(1);
	});

	it("surfaces native free-tier ineligibility without onboarding", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			jsonResponse({
				ineligibleTiers: [
					{
						tierId: "free-tier",
						reasonMessage: "This account is not eligible for the free tier.",
						validationUrl: "https://example.test/validate",
					},
				],
			}),
		);

		await expect(discoverAntigravityProject()).rejects.toThrow("This account is not eligible for the free tier.");
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(fetchSpy.mock.calls[0]?.[0]).toBe(LOAD_CODE_ASSIST_URL);
	});

	it("rejects non-200 responses exactly like the native transport", async () => {
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response("created", { status: 201, statusText: "Created" }));

		await expect(discoverAntigravityProject()).rejects.toThrow("loadCodeAssist failed: 201 Created: created");
		expect(fetchSpy).toHaveBeenCalledTimes(1);
	});

	it("records the reported currentTier id and keeps it across refreshes", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async () =>
					jsonResponse({
						currentTier: { id: "standard-tier" },
						paidTier: { id: "standard-tier" },
						cloudaicompanionProject: "project-123",
					}),
				{ preconnect: fetch.preconnect },
			),
		);

		const credentials = await discoverAntigravityProject();
		expect(credentials).toMatchObject({ projectId: "project-123", userTier: "standard-tier" });

		const refreshed = await googleAntigravityProjectHook(
			{ access: "access-2", refresh: "refresh-2", expires: 0 },
			{ provider: "google-antigravity", phase: "refresh", stored: credentials, raw: {}, fetch },
		);
		expect(refreshed).toMatchObject({ access: "access-2", projectId: "project-123", userTier: "standard-tier" });
	});

	it("sends loadCodeAssist mode and authMethod only when their env overrides are set", async () => {
		const saved = {
			mode: process.env.PI_AI_ANTIGRAVITY_LOAD_MODE,
			authMethod: process.env.PI_AI_ANTIGRAVITY_AUTH_METHOD,
		};
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async () =>
					jsonResponse({
						currentTier: { id: "free-tier" },
						paidTier: { id: "standard-tier" },
						cloudaicompanionProject: "project-123",
					}),
				{ preconnect: fetch.preconnect },
			),
		);
		try {
			delete process.env.PI_AI_ANTIGRAVITY_LOAD_MODE;
			delete process.env.PI_AI_ANTIGRAVITY_AUTH_METHOD;
			await discoverAntigravityProject();
			expect(JSON.parse(String(fetchSpy.mock.calls.at(-1)?.[1]?.body))).toEqual({
				metadata: ANTIGRAVITY_LOAD_CODE_ASSIST_METADATA,
			});

			process.env.PI_AI_ANTIGRAVITY_LOAD_MODE = "FULL_ELIGIBILITY_CHECK";
			process.env.PI_AI_ANTIGRAVITY_AUTH_METHOD = "test-auth";
			await discoverAntigravityProject();
			expect(JSON.parse(String(fetchSpy.mock.calls.at(-1)?.[1]?.body))).toEqual({
				metadata: ANTIGRAVITY_LOAD_CODE_ASSIST_METADATA,
				mode: "FULL_ELIGIBILITY_CHECK",
				authMethod: "test-auth",
			});
		} finally {
			if (saved.mode === undefined) delete process.env.PI_AI_ANTIGRAVITY_LOAD_MODE;
			else process.env.PI_AI_ANTIGRAVITY_LOAD_MODE = saved.mode;
			if (saved.authMethod === undefined) delete process.env.PI_AI_ANTIGRAVITY_AUTH_METHOD;
			else process.env.PI_AI_ANTIGRAVITY_AUTH_METHOD = saved.authMethod;
		}
	});
});

describe("Antigravity OAuth login", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("registered login sends the native scopes and binds the PKCE verifier to the form token exchange", async () => {
		let tokenForm: URLSearchParams | undefined;
		const stub = Object.assign(
			async (input: string | URL | Request, init?: RequestInit) => {
				const url = String(input instanceof Request ? input.url : input);
				if (url === "https://oauth2.googleapis.com/token") {
					tokenForm = new URLSearchParams(String(init?.body));
					return jsonResponse({ access_token: "access-token", refresh_token: "refresh-token", expires_in: 3600 });
				}
				if (url === "https://www.googleapis.com/oauth2/v2/userinfo") {
					return jsonResponse({ email: "user@example.test" });
				}
				if (url === LOAD_CODE_ASSIST_URL) {
					return jsonResponse({
						currentTier: { id: "free-tier" },
						paidTier: { id: "standard-tier" },
						cloudaicompanionProject: "project-123",
					});
				}
				return new Response(`unexpected ${url}`, { status: 500 });
			},
			{ preconnect: fetch.preconnect },
		);
		// Project discovery runs through the shared Google transport on the global fetch.
		vi.spyOn(globalThis, "fetch").mockImplementation(stub);
		let authorize: URL | undefined;
		const ctrl: OAuthController = {
			onAuth: info => {
				authorize = new URL(info.url);
			},
			onManualCodeInput: async () => {
				const callback = new URL(authorize!.searchParams.get("redirect_uri")!);
				callback.searchParams.set("code", "auth-code");
				callback.searchParams.set("state", authorize!.searchParams.get("state")!);
				return callback.href;
			},
			fetch: stub,
			signal: AbortSignal.timeout(5_000),
		};

		const credentials = await getProviderDefinition("google-antigravity")!.login!(ctrl);
		if (typeof credentials === "string") throw new Error("Expected OAuth credentials");

		const params = authorize!.searchParams;
		expect(params.get("response_type")).toBe("code");
		expect(params.get("access_type")).toBe("offline");
		expect(params.get("prompt")).toBe("consent");
		expect(params.get("code_challenge_method")).toBe("S256");
		expect(params.get("scope")?.split(" ")).toEqual([
			"https://www.googleapis.com/auth/cloud-platform",
			"https://www.googleapis.com/auth/userinfo.email",
			"https://www.googleapis.com/auth/userinfo.profile",
			"https://www.googleapis.com/auth/cclog",
			"https://www.googleapis.com/auth/experimentsandconfigs",
			"https://www.googleapis.com/auth/aicode",
		]);
		expect(tokenForm?.get("grant_type")).toBe("authorization_code");
		expect(tokenForm?.get("code")).toBe("auth-code");
		expect(tokenForm?.get("client_id")).toBe(params.get("client_id"));
		expect(tokenForm?.get("client_secret")).toBeTruthy();
		expect(tokenForm?.get("redirect_uri")).toBe(params.get("redirect_uri"));
		expect(Bun.SHA256.hash(tokenForm!.get("code_verifier")!, "base64url")).toBe(params.get("code_challenge")!);
		expect(credentials).toMatchObject({ access: "access-token", refresh: "refresh-token", projectId: "project-123" });
	});
});

describe("Antigravity OAuth requests on the wire", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("refreshes with exactly the agy CLI's token request", async () => {
		const wire = interceptHelper(() => ({ access_token: "access-2", expires_in: 3599, token_type: "Bearer" }));
		const fetchSpy = stubCloudCodeAssistFetch();
		try {
			const refreshed = await getProviderDefinition("google-antigravity")!.refreshToken!({
				access: "access-1",
				refresh: "1//refresh-token",
				expires: 0,
				projectId: "project-123",
			});

			expect(fetchSpy).not.toHaveBeenCalled();
			expect(refreshed).toMatchObject({ access: "access-2", refresh: "1//refresh-token", projectId: "project-123" });
			expect(wire.requests).toHaveLength(1);
			const [request] = wire.requests;
			// Go's `url.Values.Encode`: sorted keys, `/` escaped.
			expect([...new URLSearchParams(request!.body).keys()]).toEqual([
				"client_id",
				"client_secret",
				"grant_type",
				"refresh_token",
			]);
			expect(request!.body).toEndWith("&grant_type=refresh_token&refresh_token=1%2F%2Frefresh-token");
			// The helper (Go net/http) adds Host, User-Agent: Go-http-client/1.1, Content-Length and Accept-Encoding.
			expect(request!.method).toBe("POST");
			expect(request!.url).toBe("https://oauth2.googleapis.com/token");
			expect(request!.headers).toEqual([["content-type", "application/x-www-form-urlencoded"]]);
		} finally {
			wire.close();
		}
	});

	it("signs in with exactly the agy CLI's token exchange and userinfo lookup", async () => {
		const wire = interceptHelper(request =>
			request.url === "https://www.googleapis.com/oauth2/v2/userinfo"
				? { email: "user@example.test" }
				: { access_token: "access-token", refresh_token: "refresh-token", expires_in: 3600 },
		);
		stubCloudCodeAssistFetch();
		let authorize: URL | undefined;
		const ctrl: OAuthController = {
			onAuth: info => {
				authorize = new URL(info.url);
			},
			onManualCodeInput: async () => {
				const callback = new URL(authorize!.searchParams.get("redirect_uri")!);
				callback.searchParams.set("code", "auth-code");
				callback.searchParams.set("state", authorize!.searchParams.get("state")!);
				return callback.href;
			},
			signal: AbortSignal.timeout(5_000),
		};
		try {
			const credentials = await getProviderDefinition("google-antigravity")!.login!(ctrl);

			expect(credentials).toMatchObject({
				access: "access-token",
				email: "user@example.test",
				projectId: "project-123",
			});
			expect(wire.requests).toHaveLength(2);
			const [exchange, userinfo] = wire.requests;
			expect([...new URLSearchParams(exchange!.body).keys()]).toEqual([
				"client_id",
				"client_secret",
				"code",
				"code_verifier",
				"grant_type",
				"redirect_uri",
			]);
			expect(exchange!.url).toBe("https://oauth2.googleapis.com/token");
			expect(exchange!.headers).toEqual([["content-type", "application/x-www-form-urlencoded"]]);
			expect(userinfo!.method).toBe("GET");
			expect(userinfo!.url).toBe("https://www.googleapis.com/oauth2/v2/userinfo");
			expect(userinfo!.headers).toEqual([["authorization", "Bearer access-token"]]);
		} finally {
			wire.close();
		}
	});
});
