import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { type AuthStorage, type FetchImpl, isUnattributedRejection, type Model } from "@oh-my-pi/pi-ai";
import { USER_AGENT } from "@oh-my-pi/pi-utils";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { serializeCloudflareCredential } from "@oh-my-pi/pi-catalog/wire/cloudflare";
import { getAntigravityUserAgent } from "@oh-my-pi/pi-catalog/wire/gemini-headers";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { GeminiProvider, searchGemini } from "@oh-my-pi/pi-coding-agent/web/search/providers/gemini";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const devBase = "https://generativelanguage.googleapis.com/v1beta";
const endpoint = (id: string, base = devBase) => `${base}/models/${id}:streamGenerateContent?alt=sse`;
const answer = "Developer answer";
const sse = (body: object) => `data: ${JSON.stringify(body)}\n\n`;
const content = (text: string) => ({ role: "model", parts: [{ text }] });
const grounding = (uri: string, title: string, text: string) => ({
	groundingChunks: [{ web: { uri, title } }],
	groundingSupports: [{ segment: { text }, groundingChunkIndices: [0] }],
});
const developerResponse = (modelVersion?: string) =>
	sse({
		candidates: [
			{
				content: content(answer),
				groundingMetadata: {
					...grounding("https://bun.sh", "Bun", answer),
					webSearchQueries: ["latest Bun version"],
				},
			},
		],
		usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4, totalTokenCount: 7 },
		modelVersion,
	});
const responseStream = (body: string) => new Response(body, { headers: { "content-type": "text/event-stream" } });
/** Cloud Code Assist wraps each chunk in `response`. */
const CLOUD_CODE_RESPONSE = sse({
	response: { candidates: [{ content: content("Gemini answer") }], modelVersion: "gemini-2.5-flash" },
});

function geminiDeveloperModel(id: string, provider = "google", baseUrl = devBase): Model<"google-generative-ai"> {
	return buildModel({
		id,
		name: id,
		api: "google-generative-ai",
		provider,
		baseUrl,
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 65_536,
	});
}

function geminiOAuthModel(id: string): Model<"google-gemini-cli"> {
	return buildModel({
		id,
		name: id,
		api: "google-gemini-cli",
		provider: "google-gemini-cli",
		baseUrl: "https://cloudcode-pa.googleapis.com",
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 65_536,
	});
}

const developerModel = geminiDeveloperModel("gemini-2.5-flash");
const oauthModel = geminiOAuthModel("gemini-2.5-flash");

const BARE_429_BODY = JSON.stringify({
	error: { code: 429, message: "Resource has been exhausted (e.g. check quota).", status: "RESOURCE_EXHAUSTED" },
});
const QUOTA_FAILURE_429_BODY = JSON.stringify({
	error: {
		code: 429,
		message: "Resource has been exhausted (e.g. check quota).",
		status: "RESOURCE_EXHAUSTED",
		details: [
			{
				"@type": "type.googleapis.com/google.rpc.QuotaFailure",
				violations: [{ quotaMetric: "generate_content_requests", quotaId: "GenerateRequestsPerDayPerProject" }],
			},
		],
	},
});

type CapturedRequest = {
	url: string;
	headers: Record<string, string>;
	body: Record<string, unknown> | null;
};

describe("searchGemini tools serialization", () => {
	let capturedRequest: CapturedRequest | null = null;
	let capturedRequests: CapturedRequest[] = [];

	let oauthAuthStorage: AuthStorage;
	let apiKeyAuthStorage: AuthStorage;
	let oauthRegistry: ModelRegistry;
	let apiKeyRegistry: ModelRegistry;

	beforeEach(() => {
		oauthAuthStorage = createInMemoryAuthStorage();
		vi.spyOn(oauthAuthStorage.oauth, "access").mockResolvedValue({
			accessToken: "test-access-token",
			projectId: "test-project",
		});
		vi.spyOn(oauthAuthStorage.credentials, "hasOAuth").mockReturnValue(true);
		apiKeyAuthStorage = createInMemoryAuthStorage();
		apiKeyAuthStorage.keys.setRuntime("google", "test-gemini-api-key");
		oauthRegistry = new ModelRegistry(oauthAuthStorage);
		apiKeyRegistry = new ModelRegistry(apiKeyAuthStorage);
	});

	function mockGeminiFetch(responseText = developerResponse(developerModel.id), status = 200): FetchImpl {
		capturedRequest = null;
		capturedRequests = [];
		return (url, init) => {
			const headers = new Headers(init?.headers);
			capturedRequest = {
				url: String(url),
				headers: Object.fromEntries(headers.entries()),
				body: init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : null,
			};
			capturedRequests.push(capturedRequest);
			if (status === 200) return Promise.resolve(responseStream(responseText));
			return Promise.resolve(
				new Response(responseText, { status, headers: { "Content-Type": "application/json" } }),
			);
		};
	}

	/** Serves one of `bearers` per pooled account; `limits.rotate` switches to the next until the pool is spent. */
	function poolAntigravityAccounts(bearers: readonly string[]) {
		let current = 0;
		vi.spyOn(oauthAuthStorage.oauth, "access").mockImplementation(async () => ({
			accessToken: bearers[current],
			projectId: "test-project",
		}));
		return vi.spyOn(oauthAuthStorage.limits, "rotate").mockImplementation(async () => {
			if (current >= bearers.length - 1) return { switched: false };
			current += 1;
			return { switched: true };
		});
	}

	afterEach(() => {
		capturedRequest = null;
		capturedRequests = [];
		vi.restoreAllMocks();
		oauthAuthStorage.close();
		apiKeyAuthStorage.close();
	});

	function makeParams(query: string, model: Model = developerModel, modelRegistry = apiKeyRegistry) {
		return {
			query,
			authStorage: modelRegistry.authStorage,
			model,
			modelRegistry,
			system_prompt: "Gemini test prompt",
		};
	}

	it("treats a standard Google developer API key as available", () => {
		const provider = new GeminiProvider();
		expect(provider.isAvailable(apiKeyAuthStorage, developerModel)).toBe(true);
	});

	it("routes API key auth through the developer API with Google Search grounding", async () => {
		const fetchMock = mockGeminiFetch();
		const response = await searchGemini({
			...makeParams("developer api"),
			fetch: fetchMock,
		});

		expect(capturedRequest?.url).toBe(endpoint("gemini-2.5-flash"));
		expect(capturedRequest?.headers["x-goog-api-key"]).toBe("test-gemini-api-key");
		expect(capturedRequest?.body).toMatchObject({
			tools: [{ googleSearch: {} }],
		});
		expect(response).toMatchObject({
			answer: "Developer answer",
			sources: [{ title: "Bun", url: "https://bun.sh" }],
			searchQueries: ["latest Bun version"],
			usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 },
		});
	});

	it("rotates credentials for the selected developer model without changing its wire id", async () => {
		const authorizationHeaders: string[] = [];
		const requestUrls: string[] = [];
		let requestCount = 0;
		vi.spyOn(apiKeyRegistry, "getApiKeyWithCredentialForProvider")
			.mockResolvedValueOnce({ apiKey: "initial-gemini-key" })
			.mockResolvedValueOnce({ apiKey: "refreshed-gemini-key" })
			.mockResolvedValueOnce({ apiKey: "rotated-gemini-key" });
		const rotateSpy = vi.spyOn(apiKeyAuthStorage.limits, "rotate").mockResolvedValue({ switched: true });
		const fetchMock: FetchImpl = (url, init) => {
			requestCount += 1;
			requestUrls.push(String(url));
			authorizationHeaders.push(new Headers(init?.headers).get("x-goog-api-key") ?? "");
			if (requestCount < 3) return Promise.resolve(new Response("unauthorized", { status: 401 }));
			return Promise.resolve(responseStream(developerResponse(developerModel.id)));
		};
		const selectedModel = geminiDeveloperModel("gemini-selected");

		const response = await searchGemini({
			...makeParams("credential rotation", selectedModel),
			fetch: fetchMock,
		});

		expect(authorizationHeaders).toEqual(["initial-gemini-key", "refreshed-gemini-key", "rotated-gemini-key"]);
		expect(requestUrls).toEqual(Array(3).fill(endpoint("gemini-selected")));
		expect(rotateSpy).toHaveBeenCalledTimes(1);
		expect(response.answer).toBe("Developer answer");
	});

	it("routes Cloudflare AI Gateway auth through AuthStorage without leaking a Google API key", async () => {
		const gatewayAuthStorage = createInMemoryAuthStorage();
		gatewayAuthStorage.keys.setRuntime(
			"cloudflare-ai-gateway",
			serializeCloudflareCredential({ token: "test-cloudflare-key", accountId: "account", gatewayId: "gateway" }),
		);
		const gatewayRegistry = new ModelRegistry(gatewayAuthStorage);
		const gatewayModel = geminiDeveloperModel(
			"gemini-2.5-flash",
			"cloudflare-ai-gateway",
			"https://gateway.ai.cloudflare.com/v1/account/gateway/google-ai-studio/v1beta",
		);
		const fetchMock = mockGeminiFetch();

		expect(new GeminiProvider().isAvailable(gatewayAuthStorage, gatewayModel)).toBe(true);
		await searchGemini({
			...makeParams("gateway", gatewayModel, gatewayRegistry),
			fetch: fetchMock,
		});
		gatewayAuthStorage.close();

		expect(capturedRequest?.url).toBe(
			"https://gateway.ai.cloudflare.com/v1/account/gateway/google-ai-studio/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
		);
		expect(capturedRequest?.headers["cf-aig-authorization"]).toBe("Bearer test-cloudflare-key");
		expect(capturedRequest?.headers["x-goog-api-key"]).toBeUndefined();
	});

	it("redacts the active credential from Gemini API errors", async () => {
		let thrown: unknown;
		try {
			await searchGemini({
				...makeParams("redaction", developerModel, apiKeyRegistry),
				fetch: () =>
					Promise.resolve(
						new Response("upstream echoed test-gemini-api-key", {
							status: 418,
						}),
					),
			});
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toBeInstanceOf(Error);
		expect((thrown as Error).message).toContain("[redacted]");
		expect((thrown as Error).message).not.toContain("test-gemini-api-key");
	});

	it.each([
		["k8s domain:kubernetes.io since:2024", "k8s site:kubernetes.io after:2024-01-01"],
		["plain query with no operators", "plain query with no operators"],
	])("serializes upstream query %p", async (query, text) => {
		await searchGemini({ ...makeParams(query), fetch: mockGeminiFetch() });
		expect(capturedRequest?.body).toMatchObject({ contents: [{ role: "user", parts: [{ text }] }] });
	});

	it("uses the selected developer API model and reports it when modelVersion is absent", async () => {
		const fetchMock = mockGeminiFetch(developerResponse());
		const selectedModel = geminiDeveloperModel("gemini-3.5-flash");
		const response = await searchGemini({
			...makeParams("developer api configured", selectedModel),
			fetch: fetchMock,
		});

		expect(capturedRequest?.url).toBe(endpoint("gemini-3.5-flash"));
		expect(response.model).toBe("gemini-3.5-flash");
	});

	it("uses the selected OAuth model in the Cloud Code request body", async () => {
		const fetchMock = mockGeminiFetch(CLOUD_CODE_RESPONSE);
		const selectedModel = geminiOAuthModel("gemini-3.5-flash");
		await searchGemini({
			...makeParams("oauth configured", selectedModel, oauthRegistry),
			fetch: fetchMock,
		});

		expect(capturedRequest?.url).toBe("https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse");
		expect(capturedRequest?.body).toMatchObject({
			model: "gemini-3.5-flash",
		});
	});

	it("uses the collapsed OAuth model's default wire id", async () => {
		const fetchMock = mockGeminiFetch(CLOUD_CODE_RESPONSE);
		const selectedModel = getBundledModel("google-antigravity", "gemini-3.8-flash");
		await searchGemini({
			...makeParams("collapsed OAuth model", selectedModel, oauthRegistry),
			fetch: fetchMock,
		});

		expect(capturedRequest?.body).toMatchObject({
			model: "gemini-3.8-flash-low",
		});
	});

	it("routes an explicit thinking level to the matching OAuth wire id", async () => {
		const fetchMock = mockGeminiFetch(CLOUD_CODE_RESPONSE);
		const selectedModel = getBundledModel("google-antigravity", "gemini-3.8-flash");
		await searchGemini({
			...makeParams("collapsed OAuth model", selectedModel, oauthRegistry),
			thinkingLevel: ThinkingLevel.High,
			fetch: fetchMock,
		});

		expect(capturedRequest?.body).toMatchObject({
			model: "gemini-3.8-flash-high",
		});
	});

	it("clamps an unsupported thinking level onto the nearest routed wire id", async () => {
		const fetchMock = mockGeminiFetch(CLOUD_CODE_RESPONSE);
		const selectedModel = getBundledModel("google-antigravity", "gemini-3.8-flash");
		await searchGemini({
			...makeParams("collapsed OAuth model", selectedModel, oauthRegistry),
			thinkingLevel: ThinkingLevel.XHigh,
			fetch: fetchMock,
		});

		expect(capturedRequest?.body).toMatchObject({
			model: "gemini-3.8-flash-high",
		});
	});

	it("sends default googleSearch tool when no passthrough payloads are provided", async () => {
		const fetchMock = mockGeminiFetch(CLOUD_CODE_RESPONSE);
		await searchGemini({ ...makeParams("default tools", oauthModel, oauthRegistry), fetch: fetchMock });

		expect(capturedRequest).not.toBeNull();
		expect(capturedRequest?.body?.request).toMatchObject({
			tools: [{ googleSearch: {} }],
		});
		expect(capturedRequest?.body).toMatchObject({
			model: "gemini-2.5-flash",
		});
	});

	it.each([
		{
			label: "custom Google Search",
			options: { google_search: { dynamicRetrievalConfig: { mode: "MODE_DYNAMIC" } } },
			tools: [{ googleSearch: { dynamicRetrievalConfig: { mode: "MODE_DYNAMIC" } } }],
		},
		{
			label: "extended tools",
			options: { code_execution: {}, url_context: { allowedDomains: ["example.com"] } },
			tools: [{ googleSearch: {} }, { codeExecution: {} }, { urlContext: { allowedDomains: ["example.com"] } }],
		},
	])("serializes $label", async ({ options, tools }) => {
		await searchGemini({ ...makeParams("tools"), ...options, fetch: mockGeminiFetch() });
		expect(capturedRequest?.body).toMatchObject({ tools });
	});

	it("resolves Google grounding proxy URLs in both sources and citations", async () => {
		const proxyUrl = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc";
		const responseText = sse({
			candidates: [
				{
					content: content("Grounded answer"),
					groundingMetadata: grounding(proxyUrl, "Example", "Grounded answer"),
				},
			],
		});
		const methods: string[] = [];
		const fetchMock: FetchImpl = (_url, init) => {
			methods.push(init?.method ?? "GET");
			if (init?.method === "HEAD") {
				return Promise.resolve(
					new Response(null, {
						status: 302,
						headers: { location: "https://example.com/article" },
					}),
				);
			}
			return Promise.resolve(new Response(responseText, { status: 200 }));
		};

		const response = await searchGemini({
			...makeParams("grounding redirect"),
			fetch: fetchMock,
		});

		expect(methods).toEqual(["POST", "HEAD"]);
		expect(response.sources).toEqual([{ title: "Example", url: "https://example.com/article" }]);
		expect(response.citations).toEqual([
			{ title: "Example", url: "https://example.com/article", citedText: "Grounded answer" },
		]);
	});

	it("keeps reading after malformed events and joins multiline SSE data", async () => {
		const response = await searchGemini({
			...makeParams("grounded"),
			fetch: mockGeminiFetch(
				`data: {bad}\r\n\r\ndata: {"candidates":\r\ndata: ${JSON.stringify([{ content: content(answer) }])}}\r\n\r\n`,
			),
		});
		expect(response.answer).toBe(answer);
	});

	it("rejects a successful Gemini response with no answer or grounding results", async () => {
		await expect(
			searchGemini({
				...makeParams("empty"),
				fetch: mockGeminiFetch("data: {}\n\n"),
			}),
		).rejects.toThrow("Gemini API returned an empty grounded response");
	});

	it("does not tag Antigravity search requests with the requestType that draws false 429 quota errors", async () => {
		const saved = process.env.PI_AI_ANTIGRAVITY_SUBCLIENT;
		const search = async () => {
			const fetchMock = mockGeminiFetch(CLOUD_CODE_RESPONSE);
			await searchGemini({
				...makeParams(
					"antigravity search",
					getBundledModel("google-antigravity", "gemini-3.8-flash"),
					oauthRegistry,
				),
				fetch: fetchMock,
			});
		};
		try {
			// The default agy CLI identity: bare envelope userAgent, no correlation headers.
			delete process.env.PI_AI_ANTIGRAVITY_SUBCLIENT;
			await search();
			expect(capturedRequest?.body?.userAgent).toBe("antigravity");
			expect(capturedRequest?.body?.requestType).toBeUndefined();
			expect(capturedRequest?.headers?.["user-agent"]).toBe(getAntigravityUserAgent());
			expect(capturedRequest?.headers?.["x-cloudaicompanion-trace-id"]).toBeUndefined();
			expect(capturedRequest?.headers?.["x-aicode-request-id"]).toBeUndefined();

			process.env.PI_AI_ANTIGRAVITY_SUBCLIENT = "hub";
			await search();
			expect(capturedRequest?.body?.userAgent).toBe(getAntigravityUserAgent());
			expect(capturedRequest?.body?.requestType).toBeUndefined();
			expect(capturedRequest?.headers?.["x-cloudaicompanion-trace-id"]).toMatch(/^[0-9a-f]{32}$/);
			// `Headers` normalizes names to lowercase in the capture.
			expect(capturedRequest?.headers?.["x-aicode-request-id"]).toBe(String(capturedRequest?.body?.requestId));
		} finally {
			if (saved === undefined) delete process.env.PI_AI_ANTIGRAVITY_SUBCLIENT;
			else process.env.PI_AI_ANTIGRAVITY_SUBCLIENT = saved;
		}
	});

	it("refuses a bare Antigravity 429 on the account that received it", async () => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const rotateSpy = poolAntigravityAccounts(["antigravity-a", "antigravity-b", "antigravity-c"]);
		const fetchMock = mockGeminiFetch(BARE_429_BODY, 429);

		let thrown: unknown;
		try {
			await searchGemini({
				...makeParams("bare 429", getBundledModel("google-antigravity", "gemini-3.8-flash"), oauthRegistry),
				fetch: fetchMock,
			});
		} catch (error) {
			thrown = error;
		}

		expect(isUnattributedRejection(thrown)).toBe(true);
		expect(thrown).toMatchObject({ status: 429 });
		// One request on one account: no fetch retry, no refresh replay, no sibling rotation.
		expect(capturedRequests.map(request => request.headers.authorization)).toEqual(["Bearer antigravity-a"]);
		// Reported once so the rotation layer pauses the provider; never answered with another account.
		expect(rotateSpy).toHaveBeenCalledTimes(1);
	});

	it("keeps retrying and rotating an Antigravity 429 that names its quota", async () => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		poolAntigravityAccounts(["antigravity-a", "antigravity-b", "antigravity-c"]);
		const fetchMock = mockGeminiFetch(QUOTA_FAILURE_429_BODY, 429);

		let thrown: unknown;
		try {
			await searchGemini({
				...makeParams("quota 429", getBundledModel("google-antigravity", "gemini-3.8-flash"), oauthRegistry),
				fetch: fetchMock,
			});
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toBeInstanceOf(Error);
		expect(isUnattributedRejection(thrown)).toBe(false);
		const bearers = capturedRequests.map(request => request.headers.authorization);
		// Every account gets the full fetch retry budget (1 + MAX_RETRIES) before the pool rotates.
		expect(bearers).toEqual([
			...Array(4).fill("Bearer antigravity-a"),
			...Array(4).fill("Bearer antigravity-b"),
			...Array(4).fill("Bearer antigravity-c"),
		]);
	});
});

describe("searchGemini on the Google AI Ultra plan", () => {
	const planModel: Model<"google-interactions"> = buildModel({
		id: "gemini-3.5-flash-lite",
		name: "Gemini 3.5 Flash-Lite",
		api: "google-interactions",
		provider: "google-ai-ultra",
		baseUrl: devBase,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
	});
	const event = (body: object) => `event: x\ndata: ${JSON.stringify(body)}\n\n`;
	const cited = "Größte Städte: Wien";
	const searchCall = event({
		event_type: "step.delta",
		index: 0,
		delta: { type: "google_search_call", arguments: { queries: ["größte Städte Österreich"] } },
	});
	const output = [
		event({ event_type: "step.delta", index: 1, delta: { type: "text", text: "Größte Städte: " } }),
		event({ event_type: "step.delta", index: 1, delta: { type: "text", text: "Wien, Graz." } }),
		event({
			event_type: "step.delta",
			index: 1,
			delta: {
				type: "text_annotation_delta",
				annotations: [
					{
						type: "url_citation",
						url: "https://example.at/wien",
						title: "example.at",
						start_index: 0,
						// Offsets are UTF-8 bytes: three two-byte letters precede the span's end.
						end_index: Buffer.byteLength(cited),
					},
				],
			},
		}),
	].join("");
	const completed = event({
		event_type: "interaction.completed",
		interaction: {
			status: "completed",
			model: "gemini-3.5-flash-lite",
			usage: {
				total_input_tokens: 15,
				total_output_tokens: 111,
				total_tokens: 126,
				grounding_tool_count: [{ type: "google_search", count: 2 }],
			},
		},
	});

	let storage: AuthStorage;
	let registry: ModelRegistry;
	beforeEach(() => {
		storage = createInMemoryAuthStorage();
		storage.keys.setRuntime("google-ai-ultra", "plan-token");
		registry = new ModelRegistry(storage);
	});
	afterEach(() => storage.close());

	function search(body: string, onRequest?: (url: string, init: RequestInit | undefined) => void) {
		const fetch: FetchImpl = (url, init) => {
			onRequest?.(String(url), init);
			return Promise.resolve(responseStream(body));
		};
		return searchGemini({ query: "Städte", authStorage: storage, model: planModel, modelRegistry: registry, fetch });
	}

	it("grounds through the per-user quota method and cites UTF-8 byte spans", async () => {
		expect(new GeminiProvider().isAvailable(storage, planModel)).toBe(true);
		let url = "";
		let headers = new Headers();
		let body: unknown;
		const response = await search(searchCall + output + completed, (requestUrl, init) => {
			url = requestUrl;
			headers = new Headers(init?.headers);
			body = JSON.parse(String(init?.body));
		});

		expect(url).toBe(`${devBase}/interactions:createPerUserQuota`);
		expect(headers.get("authorization")).toBe("Bearer plan-token");
		expect(headers.get("user-agent")).toBe(USER_AGENT);
		expect(body).toMatchObject({ model: "gemini-3.5-flash-lite", tools: [{ type: "google_search" }] });
		expect(response).toMatchObject({
			answer: "Größte Städte: Wien, Graz.",
			sources: [{ title: "example.at", url: "https://example.at/wien" }],
			citations: [{ title: "example.at", url: "https://example.at/wien", citedText: cited }],
			searchQueries: ["größte Städte Österreich"],
			usage: { inputTokens: 15, outputTokens: 111, totalTokens: 126, searchRequests: 2 },
		});
	});

	it("rejects a stream cut off before the interaction completed", async () => {
		await expect(search(searchCall + output)).rejects.toThrow("Gemini stream ended before the interaction completed");
	});
});
