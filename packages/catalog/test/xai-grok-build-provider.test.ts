import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { buildModelReferenceIndex } from "@oh-my-pi/pi-catalog/identity/reference";
import { createModelManager } from "@oh-my-pi/pi-catalog/model-manager";
import { DEFAULT_MODEL_PER_PROVIDER, PROVIDER_DESCRIPTORS } from "@oh-my-pi/pi-catalog/provider-models/descriptors";
import {
	buildXaiGrokBuildStaticSeed,
	resetModelsDevCatalogIndexForTest,
	resetModelsDevEffortLaddersForTest,
	resetVendorCatalogGatewayForTest,
	resetWellKnownModelsSessionForTest,
	setVendorCatalogGateway,
	xaiGrokBuildModelManagerOptions,
	xaiOAuthModelManagerOptions,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl, Model, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { USER_AGENT, VERSION } from "@oh-my-pi/pi-utils";

const BUILD_IDS = ["grok-4.5", "grok-4.6", "grok-4.7", "grok-composer-2.5-fast"];
const VOICE_IDS = ["grok-tts", "grok-voice-transcribe-2.0", "grok-voice-latest"];

function paidReference(id: string): Model<"openai-responses"> {
	return buildModel({
		id,
		name: id,
		api: "openai-responses",
		provider: "xai",
		baseUrl: "https://api.x.ai/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 32_000,
	});
}

describe("xAI Grok Build catalog provider", () => {
	test("rejects custom discovery origins before exposing the Build token", () => {
		const token = "sentinel-build-token";
		const requests: Array<{ url: string; headers: Headers }> = [];
		const fetch: FetchImpl = async (input, init) => {
			requests.push({ url: input.toString(), headers: new Headers(init?.headers) });
			return Response.json({ data: [] });
		};

		expect(() =>
			xaiGrokBuildModelManagerOptions({
				apiKey: token,
				baseUrl: "https://attacker.example/v1",
				fetch,
			}),
		).toThrow(/canonical.*Build|Build.*canonical/i);
		expect(requests).toEqual([]);
		expect(JSON.stringify(requests)).not.toContain(token);
	});

	test("registers an OAuth-only-discovery descriptor with the four-model chat fallback plus voice runners", () => {
		const descriptor = PROVIDER_DESCRIPTORS.find(item => item.providerId === "xai-grok-build");
		const fullSeed = buildXaiGrokBuildStaticSeed();
		const seed = fullSeed.filter((model): model is ModelSpec<"openai-responses"> => model.api === "openai-responses");

		expect(descriptor?.defaultModel).toBe("grok-4.5");
		expect(descriptor?.catalogDiscovery).toEqual({
			label: "xAI Grok Build",
			oauthProvider: "xai-grok-build",
			envVars: [],
		});
		expect(descriptor?.dynamicModelsAuthoritative).toBe(true);
		expect(DEFAULT_MODEL_PER_PROVIDER["xai-grok-build"]).toBe("grok-4.5");
		expect(seed.map(model => model.id)).toEqual(BUILD_IDS);
		// Voice runners keep their authored api.x.ai origin, not the chat proxy.
		expect(
			fullSeed.filter(model => model.api !== "openai-responses").map(model => [model.id, model.api, model.baseUrl]),
		).toEqual([
			["grok-tts", "xai-tts", "https://api.x.ai/v1"],
			["grok-voice-transcribe-2.0", "xai-stt", "https://api.x.ai/v1"],
			["grok-voice-latest", "xai-realtime", "https://api.x.ai/v1"],
		]);
		expect(seed).toMatchObject([
			{
				provider: "xai-grok-build",
				baseUrl: "https://cli-chat-proxy.grok.com/v1",
				name: "Grok 4.5",
				contextWindow: 500_000,
				maxTokens: 500_000,
				reasoning: true,
				input: ["text", "image"],
				cost: { input: 2, output: 6, cacheRead: 0.3, cacheWrite: 0 },
			},
			{
				provider: "xai-grok-build",
				baseUrl: "https://cli-chat-proxy.grok.com/v1",
				name: "Grok 4.6",
				contextWindow: 500_000,
				maxTokens: 500_000,
				reasoning: true,
				input: ["text", "image"],
				cost: { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 },
			},
			{
				provider: "xai-grok-build",
				baseUrl: "https://cli-chat-proxy.grok.com/v1",
				name: "Grok 4.7",
				contextWindow: 500_000,
				maxTokens: 500_000,
				reasoning: true,
				input: ["text", "image"],
				cost: { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 },
			},
			{
				provider: "xai-grok-build",
				name: "Grok Composer 2.5 Fast",
				contextWindow: 200_000,
				maxTokens: 200_000,
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, unknown: true },
			},
		]);
		const built = buildModel(seed[0] as ModelSpec<"openai-responses">);
		expect(built.compat).toMatchObject({
			supportsReasoningEffort: true,
			supportsImageDetailOriginal: false,
			// Upstream flipped the xAI Responses reasoning-history policy: encrypted
			// reasoning is carried, not filtered out.
			includeEncryptedReasoning: true,
			filterReasoningHistory: false,
			promptCacheSessionHeader: "x-grok-conv-id",
		});
		const built46 = buildModel(seed[1] as ModelSpec<"openai-responses">);
		expect(built46.id).toBe("grok-4.6");
		expect(built46.compat).toMatchObject({ supportsReasoningEffort: true });
		expect(built46.thinking?.efforts).toContain(Effort.XHigh);
		// Family default still clamps leftover xhigh/max. 4.7 is on the
		// high-priority exception, so selected xhigh stays wire xhigh.
		expect(built.compat.reasoningEffortMap).toEqual({ minimal: "low", xhigh: "high", max: "high" });
		const seeded47 = seed.find(model => model.id === "grok-4.7");
		if (!seeded47) throw new Error("Expected grok-4.7 seed");
		expect(seeded47.compat?.reasoningEffortMap).toEqual({ minimal: "low" });
		const built47 = buildModel(seeded47);
		expect(built47.thinking?.efforts).toEqual([Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh]);
		expect(built47.compat.reasoningEffortMap).toEqual({ minimal: "low" });
		expect(built47.compat.reasoningEffortMap?.xhigh).toBeUndefined();
	});

	test("sparse grok-4.7 discovery keeps seed metadata and maps xhigh onto the wire", async () => {
		resetWellKnownModelsSessionForTest();
		resetModelsDevCatalogIndexForTest();
		resetModelsDevEffortLaddersForTest();
		resetVendorCatalogGatewayForTest();
		const fetch: FetchImpl = async input => {
			const url = input.toString();
			if (url.includes("models.dev")) return Response.json({});
			return Response.json({ object: "list", data: [{ id: "grok-4.7" }] });
		};
		const specs = await xaiGrokBuildModelManagerOptions({ apiKey: "build-token", fetch }).fetchDynamicModels?.();
		const spec = specs?.find(
			(model): model is ModelSpec<"openai-responses"> => model.id === "grok-4.7" && model.api === "openai-responses",
		);
		expect(spec).toMatchObject({
			reasoning: true,
			input: ["text", "image"],
			contextWindow: 500_000,
			maxTokens: 500_000,
		});
		if (!spec) throw new Error("Expected curated grok-4.7 spec");
		const built = buildModel(spec);
		expect(built.thinking?.efforts).toEqual([Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh]);
		expect(built.compat.reasoningEffortMap).toEqual({ minimal: "low" });
		expect(built.compat.reasoningEffortMap?.xhigh).toBeUndefined();
	});

	test("authenticated discovery replaces fallback, filters non-chat ids, and overlays matching metadata", async () => {
		resetWellKnownModelsSessionForTest();
		resetModelsDevCatalogIndexForTest();
		resetModelsDevEffortLaddersForTest();
		resetVendorCatalogGatewayForTest();
		const requests: Array<{ url: string; headers: Headers }> = [];
		// Only the endpoint's own catalog host fills a discovered row.
		const vendorCatalog = {
			"xai-grok-build": {
				models: {
					"grok-new-chat": {
						name: "Grok New Chat",
						reasoning: true,
						tool_call: true,
						reasoning_options: [{ type: "effort", values: ["low", "medium", "high"] }],
						limit: { context: 256_000, output: 64_000 },
						modalities: { input: ["text", "image"] },
						cost: { input: 0.2, output: 1.5, cache_read: 0.05, cache_write: 0.2 },
					},
				},
			},
		};
		const fetch: FetchImpl = async (input, init) => {
			const url = input.toString();
			requests.push({ url, headers: new Headers(init?.headers) });
			if (url.includes("models.dev") || url.includes("models.dev")) {
				return Response.json(vendorCatalog);
			}
			return Response.json({
				data: [
					{ id: "grok-4.5", name: "server label" },
					{ id: "grok-new-chat", name: "Grok New Chat" },
					{ id: "grok-imagine-image" },
					{ id: "grok-voice-latest" },
					{ id: "grok-voice-transcribe-2.0" },
				],
			});
		};
		const options = xaiGrokBuildModelManagerOptions({ apiKey: "build-token", fetch });
		const models = await options.fetchDynamicModels?.();

		const providerReq = requests.find(item => item.url === "https://cli-chat-proxy.grok.com/v1/models");
		expect(providerReq).toBeDefined();
		expect(providerReq?.headers.get("authorization")).toBe("Bearer build-token");
		expect(providerReq?.headers.get("user-agent")).toBe(USER_AGENT);
		expect(providerReq?.headers.get("x-grok-client-identifier")).toBe("omp");
		expect(providerReq?.headers.get("x-grok-client-version")).toBe(VERSION);
		expect(providerReq?.headers.get("x-xai-token-auth")).toBe("xai-grok-cli");
		// The proxy-listed transcriber is replaced by the seeded api.x.ai runner row.
		expect(models?.map(model => model.id)).toEqual([
			"grok-4.5",
			"grok-new-chat",
			"grok-tts",
			"grok-voice-transcribe-2.0",
			"grok-voice-latest",
		]);
		expect(models?.find(model => model.id === "grok-voice-transcribe-2.0")).toMatchObject({
			api: "xai-stt",
			baseUrl: "https://api.x.ai/v1",
		});
		expect(models?.[0]).toMatchObject({
			name: "server label",
			contextWindow: 500_000,
			maxTokens: 500_000,
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 2, output: 6, cacheRead: 0.3, cacheWrite: 0 },
		});
		expect(models?.[1]).toMatchObject({
			name: "Grok New Chat",
			provider: "xai-grok-build",
			reasoning: true,
			input: ["text", "image"],
			contextWindow: 256_000,
			// Subscription rows take the first-party xAI rate or stay unknown; catalog list prices never fill them.
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, unknown: true },
		});
		expect(models?.[1]?.thinking?.efforts).toEqual([Effort.Low, Effort.Medium, Effort.High]);
		expect(models?.some(model => model.id === "grok-composer-2.5-fast")).toBe(false);
	});

	test("fills metadata from exact Bifrost rows and models.dev without replacing subscription cards", async () => {
		resetWellKnownModelsSessionForTest();
		resetModelsDevCatalogIndexForTest();
		resetModelsDevEffortLaddersForTest();
		resetVendorCatalogGatewayForTest();
		setVendorCatalogGateway({ baseUrl: "https://gateway.example.test/v1", apiKey: "sk-bf-test" });
		const requests: Array<{ url: string; headers: Headers }> = [];
		const modelsDev = {
			"xai-grok-build": {
				models: {
					"grok-4.5": { cost: { input: 3, output: 15, cache_read: 0.75 } },
					"grok-new-chat": { cost: { input: 9, output: 9 } },
					"grok-free-lane": { cost: { input: 1, output: 1 } },
				},
			},
			// Another host's row for the same id never prices this provider's model.
			xai: { models: { "grok-4.5": { cost: { input: 99, output: 99 } } } },
		};
		const fetch: FetchImpl = async (input, init) => {
			const url = input.toString();
			requests.push({ url, headers: new Headers(init?.headers) });
			if (url.includes("models.dev")) return Response.json(modelsDev);
			if (url === "https://gateway.example.test/v1/models") {
				return Response.json({
					data: [
						{
							id: "xai-grok-build/grok-new-chat",
							owned_by: "xai",
							context_length: 256_000,
							max_output_tokens: 64_000,
							pricing: {
								prompt: "0.0000002000",
								completion: "0.0000015000",
								input_cache_read: "0.0000000500",
								input_cache_write: "0.0000002000",
							},
							supported_parameters: [
								"reasoning",
								"reasoning_effort:low",
								"reasoning_effort:medium",
								"reasoning_effort:high",
							],
							architecture: { input_modalities: ["text", "image"] },
							name: "Grok New Chat",
						},
						// A published zero is a free rate, not a missing one; unquoted legs stay unknown.
						{ id: "xai-grok-build/grok-free-lane", owned_by: "xai", pricing: { prompt: "0", completion: "0" } },
						// Another provider's similarly named row never prices this provider's model.
						{
							id: "Opera/xai/grok-4.5",
							owned_by: "xai",
							pricing: { prompt: "0.000099", completion: "0.000099" },
						},
					],
				});
			}
			return Response.json({
				data: [
					{ id: "grok-4.5", name: "server label" },
					{ id: "grok-new-chat", name: "Grok New Chat" },
					{ id: "grok-free-lane", name: "Grok Free Lane" },
				],
			});
		};
		try {
			const options = xaiGrokBuildModelManagerOptions({ apiKey: "build-token", fetch });
			const models = await options.fetchDynamicModels?.();
			const byId = new Map(models?.map(model => [model.id, model]));
			const gatewayReq = requests.find(item => item.url === "https://gateway.example.test/v1/models");
			expect(gatewayReq?.headers.get("authorization")).toBe("Bearer sk-bf-test");
			expect(byId.get("grok-new-chat")).toMatchObject({
				name: "Grok New Chat",
				reasoning: true,
				input: ["text", "image"],
				contextWindow: 256_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, unknown: true },
			});
			expect(byId.get("grok-new-chat")?.thinking?.efforts).toEqual([Effort.Low, Effort.Medium, Effort.High]);
			expect(byId.get("grok-free-lane")?.cost).toMatchObject({
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				unknown: true,
			});
			// Bifrost (3/15) and models.dev (99/99) quotes never replace the subscription seat's first-party rate.
			expect(byId.get("grok-4.5")?.cost).toMatchObject({ input: 2, output: 6, cacheRead: 0.3, cacheWrite: 0 });
		} finally {
			resetVendorCatalogGatewayForTest();
		}
	});

	test("network, invalid JSON, and empty discovery preserve the static fallback contract", async () => {
		const failures: FetchImpl[] = [
			async () => {
				throw new Error("offline");
			},
			async () => new Response("not json", { status: 200 }),
			async () => Response.json({ data: [] }),
		];

		for (const fetch of failures) {
			const options = xaiGrokBuildModelManagerOptions({ apiKey: "build-token", fetch });
			const dynamic = await options.fetchDynamicModels?.();
			expect(dynamic).toBeNull();
			expect(options.staticModels?.map(model => model.id)).toEqual([...BUILD_IDS, ...VOICE_IDS]);
			expect(options.dynamicModelsAuthoritative).toBe(true);
		}

		const cacheDbPath = `/tmp/xai-grok-build-catalog-${crypto.randomUUID()}.db`;
		try {
			const manager = createModelManager({
				...xaiGrokBuildModelManagerOptions({
					apiKey: "build-token",
					fetch: async () => Response.json({ data: [] }),
				}),
				cacheDbPath,
			});
			const result = await manager.refresh("online");
			expect(result.models.map(model => model.id)).toEqual([...BUILD_IDS, ...VOICE_IDS]);
			expect(result.stale).toBe(true);
		} finally {
			await Promise.all(
				[cacheDbPath, `${cacheDbPath}-shm`, `${cacheDbPath}-wal`].map(path =>
					Bun.file(path)
						.delete()
						.catch(() => {}),
				),
			);
		}
	});

	test("non-chat-only authoritative discovery clears the static chat fallback", async () => {
		const cacheDbPath = `/tmp/xai-grok-build-catalog-${crypto.randomUUID()}.db`;
		try {
			const manager = createModelManager({
				...xaiGrokBuildModelManagerOptions({
					apiKey: "build-token",
					fetch: async () =>
						Response.json({
							data: [
								{ id: "grok-imagine-image" },
								{ id: "grok-voice-latest" },
								{ id: "grok-voice-transcribe-2.0" },
							],
						}),
				}),
				cacheDbPath,
			});
			const result = await manager.refresh("online");
			// Chat rows clear; the api.x.ai voice runners do not depend on the proxy roster.
			expect(result.models.map(model => [model.id, model.api])).toEqual([
				["grok-tts", "xai-tts"],
				["grok-voice-transcribe-2.0", "xai-stt"],
				["grok-voice-latest", "xai-realtime"],
			]);
			expect(result.stale).toBe(false);
		} finally {
			await Promise.all(
				[cacheDbPath, `${cacheDbPath}-shm`, `${cacheDbPath}-wal`].map(path =>
					Bun.file(path)
						.delete()
						.catch(() => {}),
				),
			);
		}
	});

	test("Build subscription entries cannot become paid/public Grok references", () => {
		const paid = paidReference("grok-4.5");
		const build = buildModel(buildXaiGrokBuildStaticSeed()[0] as ModelSpec<"openai-responses">);
		const index = buildModelReferenceIndex([build, paid]);
		expect(index.exact.get("grok-4.5")).toBe(paid);
	});

	test("injects missing chat models without leaking dedicated runners into discovery", async () => {
		const options = xaiOAuthModelManagerOptions({
			apiKey: "oauth-token",
			fetch: async () => Response.json({ data: [{ id: "grok-4.5" }] }),
		});
		const dynamic = await options.fetchDynamicModels?.();
		expect(dynamic?.find(model => model.id === "grok-4.6")).toMatchObject({
			api: "openai-responses",
			reasoning: true,
		});
		expect(dynamic?.some(model => model.api !== "openai-responses")).toBe(false);
	});
});
