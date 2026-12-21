import { afterEach, describe, expect, test } from "bun:test";
import { buildModel } from "../src/build";
import { applyDiscoveryCatalogMetadata, discoveryReasoningEffortSupport } from "../src/discovery/openai-compatible";
import { Effort } from "../src/effort";
import {
	enrichDiscoveredModelMetadata,
	enrichDiscoveryCatalogMetadata,
	loadBifrostVendorCatalog,
	loadModelsDevCatalogIndex,
	loadModelsDevEffortLadders,
	moonshotModelManagerOptions,
	readDiscoveryCatalogMetadata,
	resetVendorCatalogGatewayForTest,
	setVendorCatalogGateway,
} from "../src/provider-models/openai-compat";
import type { FetchImpl, ModelSpec } from "../src/types";

const gateway = "https://metadata.test/v1";
const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
function spec(id = "exact", provider = "fixture"): ModelSpec<"openai-completions"> {
	return {
		id,
		provider,
		api: "openai-completions",
		name: id,
		baseUrl: "https://endpoint.test/v1",
		reasoning: false,
		input: ["text"],
		contextWindow: null,
		maxTokens: null,
		cost: { ...zeroCost, unknown: true },
	};
}

afterEach(() => resetVendorCatalogGatewayForTest());

describe("presence-aware discovery metadata", () => {
	test.each(["reasoning_efforts", "reasoning_effort_support_list", "thinking"])(
		"decodes the advertised %s ladder without inheriting unknown wire values",
		field => {
			const metadata = readDiscoveryCatalogMetadata({ [field]: ["xhigh", "low", "turbo", "low"] });
			expect(metadata.reasoning).toBe(true);
			expect(metadata.efforts).toEqual([Effort.Low, Effort.XHigh]);
			expect(readDiscoveryCatalogMetadata({ [field]: [] }).efforts).toEqual([]);
		},
	);

	test("decodes native Grok effort objects and current context without inventing an output cap", () => {
		const metadata = readDiscoveryCatalogMetadata({
			id: "grok-4.7-build-fast",
			model: "grok-4.7-build-fast",
			name: "Grok 4.7 Fast",
			description: "Fast variant. 2x the price.",
			model_family: "xai",
			api_backend: "responses",
			context_window: 256_000,
			context_windows: [256_000, 500_000],
			reasoning_effort: "high",
			supports_reasoning_effort: true,
			reasoning_efforts: [
				{ id: "xhigh", value: "xhigh", label: "Extra High", default: false },
				{ id: "high", value: "high", label: "High", default: true },
				{ id: "medium", value: "medium", label: "Medium", default: false },
				{ id: "low", value: "low", label: "Low", default: false },
			],
		});
		expect(metadata).toMatchObject({
			contextWindow: 256_000,
			reasoning: true,
			efforts: ["low", "medium", "high", "xhigh"],
			defaultEffort: "high",
			publishedMetadata: {
				reasoning: { supportedEfforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high" },
			},
		});
		expect(metadata.maxTokens).toBeUndefined();
		expect(metadata.input).toBeUndefined();
		expect(metadata.cost).toBeUndefined();
	});

	test("a structured reasoning object means support even when mandatory and default_enabled are false", () => {
		const metadata = readDiscoveryCatalogMetadata({
			reasoning: {
				supported_efforts: ["low", "high"],
				default_effort: "high",
				mandatory: false,
				default_enabled: false,
			},
			supported_parameters: [],
		});
		expect(metadata).toMatchObject({
			reasoning: true,
			efforts: ["low", "high"],
			defaultEffort: "high",
			mandatory: false,
		});
		expect(metadata.publishedMetadata?.reasoning?.defaultEnabled).toBe(false);
		expect(
			readDiscoveryCatalogMetadata({ supports_reasoning_effort: false, reasoning_efforts: [{ value: "high" }] })
				.efforts,
		).toEqual([]);
	});

	test("fills partial exact Bifrost rows fieldwise without erasing explicit false, zero, [], or quoted zero legs", async () => {
		setVendorCatalogGateway({ baseUrl: gateway });
		const requests: string[] = [];
		const fetch: FetchImpl = async input => {
			requests.push(String(input));
			if (String(input) === `${gateway}/models`)
				return Response.json({
					data: [
						{
							id: "fixture/exact",
							name: "Exact native title",
							pricing: { completion: "0.000002" },
							default_parameters: { top_p: 0.9 },
							is_deprecated: true,
						},
						{
							id: "omp-gw/fixture/exact",
							context_length: 999_999,
							architecture: { input_modalities: ["text", "image"] },
							pricing: { input_cache_read: "0.000003" },
						},
					],
				});
			return Response.json({
				fixture: {
					models: {
						exact: {
							name: "Fallback title",
							reasoning: true,
							tool_call: true,
							limit: { context: 888_888, output: 777 },
							modalities: { input: ["text", "image"] },
							reasoning_options: [{ type: "effort", values: ["low", "high"] }],
							cost: { input: 9, output: 9, cache_read: 9, cache_write: 4 },
						},
					},
				},
			});
		};
		const endpoint = readDiscoveryCatalogMetadata({
			context_length: 0,
			max_output_tokens: 0,
			architecture: { input_modalities: [] },
			supports_tools: false,
			capabilities: { reasoning: false },
			reasoning: { supported_efforts: [], mandatory: false, default_enabled: false },
			pricing: { prompt: "0" },
			default_parameters: { temperature: 0 },
			is_deprecated: false,
		});
		expect(endpoint.contextWindow).toBeUndefined();
		expect(endpoint.maxTokens).toBeUndefined();
		const [metadata] = await enrichDiscoveryCatalogMetadata(
			[{ provider: "fixture", id: "exact", metadata: endpoint }],
			fetch,
		);
		expect(metadata).toMatchObject({
			name: "Exact native title",
			contextWindow: 999_999,
			maxTokens: 777,
			reasoning: false,
			supportsTools: false,
			input: [],
			efforts: [],
			cost: { input: 0, output: 2, cacheRead: 3, cacheWrite: 4 },
			publishedMetadata: {
				deprecated: false,
				defaultParameters: { temperature: 0, topP: 0.9 },
				reasoning: { mandatory: false, defaultEnabled: false },
			},
		});
		expect(metadata.cost?.unknownLegs).toBeUndefined();
		expect(requests.filter(url => url.includes("models.dev"))).toHaveLength(1);
		const [model] = await enrichDiscoveredModelMetadata([{ model: spec(), metadata }]);
		const cached = buildModel(JSON.parse(JSON.stringify(model)) as ModelSpec<"openai-completions">);
		expect(cached.thinking).toBeUndefined();
		expect(cached.reasoning).toBe(false);
		expect(cached.input).toEqual([]);
		expect(cached.compat.supportsReasoningEffort).toBe(false);
	});

	test("a complete Bifrost row skips models.dev, while arbitrary prefixes and bare IDs never match", async () => {
		setVendorCatalogGateway({ baseUrl: gateway });
		let calls = 0;
		const fetch: FetchImpl = async input => {
			calls++;
			expect(String(input)).toBe(`${gateway}/models`);
			return Response.json({
				data: [
					{
						id: "fixture/exact",
						name: "Free no-dial",
						reasoning: false,
						// Zero/unavailable token caps are gaps, unlike valid zero prices.
						context_length: 65_536,
						max_output_tokens: 8_192,
						architecture: { input_modalities: [] },
						supported_parameters: [],
						pricing: { prompt: "0", completion: "0", input_cache_read: "0", input_cache_write: "0" },
					},
				],
			});
		};
		const [complete] = await enrichDiscoveryCatalogMetadata([{ provider: "fixture", id: "exact" }], fetch);
		expect(complete).toMatchObject({
			contextWindow: 65_536,
			maxTokens: 8_192,
			input: [],
			reasoning: false,
			supportsTools: false,
			efforts: [],
		});
		expect(complete.cost).toEqual(zeroCost);
		expect(calls).toBe(1);
		const unknownFetch: FetchImpl = async input =>
			String(input) === `${gateway}/models`
				? Response.json({
						data: [
							{
								id: "foreign/fixture/nested/model",
								context_length: 123,
								reasoning: { supported_efforts: ["max"] },
							},
						],
					})
				: Response.json({
						fixture: {
							models: {
								model: {
									reasoning: true,
									limit: { context: 123 },
									reasoning_options: [{ type: "effort", values: ["max"] }],
								},
							},
						},
					});
		const [unknown] = await enrichDiscoveryCatalogMetadata(
			[{ provider: "fixture", id: "nested/model" }],
			unknownFetch,
		);
		expect(unknown).toEqual({});
	});

	test("billing peers fill prices only and catalog-cost suppression preserves the endpoint card", async () => {
		const fetch: FetchImpl = async () =>
			Response.json({
				xai: {
					models: {
						"grok-4.5": {
							name: "Foreign paid deployment",
							reasoning: true,
							tool_call: true,
							limit: { context: 999, output: 999 },
							modalities: { input: ["text", "image"] },
							reasoning_options: [{ type: "effort", values: ["max"] }],
							cost: { input: 7, output: 17, cache_read: 3 },
						},
					},
				},
			});
		const [peer, build, suppressed] = await enrichDiscoveryCatalogMetadata(
			[
				{ provider: "xai-oauth", id: "grok-4.5" },
				{ provider: "xai-grok-build", id: "grok-4.5", allowCatalogCost: false },
				{ provider: "xai-oauth", id: "grok-4.5", allowCatalogCost: false, metadata: { cost: zeroCost } },
			],
			fetch,
		);
		expect(peer.cost).toMatchObject({ input: 7, output: 17, cacheRead: 3, unknownLegs: ["cacheWrite"] });
		expect(peer.name).toBeUndefined();
		expect(peer.contextWindow).toBeUndefined();
		expect(peer.efforts).toBeUndefined();
		expect(build.cost).toBeUndefined();
		expect(suppressed.cost).toEqual(zeroCost);
	});

	test("empty and unverified batches never fetch; unknown and fixed-depth reasoning never invent effort tiers", async () => {
		const fetch: FetchImpl = async () => {
			throw new Error("unexpected metadata request");
		};
		expect(await enrichDiscoveryCatalogMetadata([], fetch)).toEqual([]);
		expect(
			await enrichDiscoveryCatalogMetadata([{ id: "unverified", metadata: { reasoning: true } }], fetch),
		).toEqual([{ reasoning: true }]);
		const legacy = buildModel({ ...spec(), reasoning: true });
		expect(legacy.thinking).toBeDefined();
		expect(legacy.reasoningEffortSupport).toBeUndefined();
		const unsupported = buildModel({
			...spec(),
			reasoning: true,
			reasoningEffortSupport: "unsupported",
			thinking: { mode: "effort", efforts: [Effort.High], defaultLevel: Effort.High, requiresEffort: true },
			compat: { supportsReasoningEffort: true },
		});
		expect(unsupported.thinking).toBeUndefined();
		expect(unsupported.compat.supportsReasoningEffort).toBe(false);
		expect(unsupported.compat.omitReasoningEffort).toBe(true);
		const [unknown, veto] = await enrichDiscoveredModelMetadata(
			[
				{ model: spec(), metadata: { reasoning: true } },
				{
					model: { ...spec(), compat: { supportsReasoningEffort: false } },
					metadata: { reasoning: true, efforts: [Effort.Low, Effort.High] },
				},
			],
			fetch,
		);
		expect(unknown.reasoningEffortSupport).toBe("unknown");
		expect(unknown.compat?.supportsReasoningEffort).toBeUndefined();
		expect(unknown.compat?.omitReasoningEffort).toBeUndefined();
		expect(veto.reasoningEffortSupport).toBe("unsupported");
		const [publishedOnly] = await enrichDiscoveredModelMetadata(
			[
				{
					model: spec(),
					metadata: {
						publishedMetadata: {
							reasoning: { supportedEfforts: [Effort.High], defaultEffort: Effort.High, mandatory: false },
						},
					},
				},
			],
			fetch,
		);
		expect(publishedOnly.reasoningEffortSupport).toBe("supported");
		expect(buildModel(publishedOnly).thinking).toMatchObject({
			efforts: ["high"],
			defaultLevel: "high",
			requiresEffort: false,
		});
		for (const model of [unknown, veto]) {
			const built = buildModel(JSON.parse(JSON.stringify(model)) as ModelSpec<"openai-completions">);
			expect(built.reasoning).toBe(true);
			expect(built.thinking).toBeUndefined();
			expect(built.compat.omitReasoningEffort).toBe(true);
		}
	});

	test("reviewed native model rules fill missing tiers without overriding negatives or unknown models", async () => {
		const fetch: FetchImpl = async input =>
			String(input) === "https://api.moonshot.ai/v1/models"
				? Response.json({
						data: [
							{ id: "kimi-k3" },
							{ id: "kimi-k3-muted", reasoning: false },
							{ id: "unreviewed-thinking", reasoning: true },
						],
					})
				: new Response("not found", { status: 404 });
		const models = (await moonshotModelManagerOptions({ apiKey: "test-key", fetch }).fetchDynamicModels?.()) ?? [];
		const byId = new Map(models.map(model => [model.id, buildModel(model)]));
		expect(byId.get("kimi-k3")?.thinking?.efforts).toEqual([Effort.Low, Effort.High, Effort.Max]);
		expect(byId.get("kimi-k3")?.reasoningEffortSupport).toBe("supported");
		expect(byId.get("kimi-k3-muted")?.reasoning).toBe(false);
		expect(byId.get("kimi-k3-muted")?.reasoningEffortSupport).toBe("unsupported");
		expect(byId.get("kimi-k3-muted")?.thinking).toBeUndefined();
		expect(byId.get("unreviewed-thinking")?.reasoningEffortSupport).toBe("unknown");
		expect(byId.get("unreviewed-thinking")?.thinking).toBeUndefined();
	});

	test("a parameter list naming reasoning without an effort control leaves effort support unknown", () => {
		// OpenRouter-shaped rows list `reasoning` alone for models whose ladder is not published.
		const reasoningOnly = { reasoning: true, supported_parameters: ["tools", "reasoning"] };
		expect(readDiscoveryCatalogMetadata(reasoningOnly).efforts).toBeUndefined();
		expect(discoveryReasoningEffortSupport(readDiscoveryCatalogMetadata(reasoningOnly))).toBe("unknown");
		expect(readDiscoveryCatalogMetadata({ supported_parameters: ["tools", "include_reasoning"] }).efforts).toBe(
			undefined,
		);
		// A list naming no reasoning control at all is still a published veto.
		expect(readDiscoveryCatalogMetadata({ supported_parameters: ["tools", "temperature"] }).efforts).toEqual([]);
	});

	test("published tiers keep the rule-derived anthropic-messages thinking mode", () => {
		const claude: ModelSpec<"anthropic-messages"> = {
			id: "anthropic/claude-opus-4.7",
			provider: "vercel-ai-gateway",
			api: "anthropic-messages",
			name: "Claude Opus 4.7",
			baseUrl: "https://ai-gateway.vercel.sh",
			reasoning: true,
			input: ["text", "image"],
			contextWindow: null,
			maxTokens: null,
			cost: { ...zeroCost, unknown: true },
		};
		const efforts = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max];
		const model = buildModel(applyDiscoveryCatalogMetadata(claude, { reasoning: true, efforts }));
		expect(model.thinking?.mode).toBe("anthropic-adaptive");
		expect(model.thinking?.efforts).toEqual(efforts);
	});
});

describe("existing catalog session cache boundaries", () => {
	test("labels every Bifrost metadata attempt without a session and never reuses its request id", async () => {
		setVendorCatalogGateway({ baseUrl: gateway, apiKey: "metadata-key" });
		const calls: RequestInit[] = [];
		const fetch: FetchImpl = async (_input, init) => {
			calls.push(init ?? {});
			return calls.length === 1
				? new Response("try again", { status: 503 })
				: Response.json({ data: [{ id: "fixture/exact" }] });
		};
		expect(await loadBifrostVendorCatalog(fetch)).toBeUndefined();
		expect((await loadBifrostVendorCatalog(fetch))?.native.has("fixture/exact")).toBe(true);
		expect(calls).toHaveLength(2);
		for (const call of calls) {
			const headers = new Headers(call.headers);
			expect(headers.get("authorization")).toBe("Bearer metadata-key");
			expect(headers.get("x-bf-lh-purpose")).toBe("discovery");
			expect(headers.get("x-request-id")).toBeTruthy();
			expect(headers.has("x-bf-session-id")).toBe(false);
			expect(headers.has("x-bf-lh-parent-session")).toBe(false);
			expect(headers.has("x-bf-lh-project")).toBe(false);
			expect(headers.has("x-bf-lh-agent")).toBe(false);
			expect(call.redirect).toBe("error");
		}
		expect(new Headers(calls[0].headers).get("x-request-id")).not.toBe(
			new Headers(calls[1].headers).get("x-request-id"),
		);
	});

	test("Bifrost coalesces concurrent work and isolates different fetch contexts", async () => {
		setVendorCatalogGateway({ baseUrl: gateway });
		const ready = Promise.withResolvers<void>();
		let calls = 0;
		const fetch: FetchImpl = async () => {
			calls++;
			await ready.promise;
			return Response.json({ data: [{ id: "fixture/exact", name: "First context" }] });
		};
		const first = loadBifrostVendorCatalog(fetch);
		const concurrent = loadBifrostVendorCatalog(fetch);
		expect(calls).toBe(1);
		ready.resolve();
		const [a, b] = await Promise.all([first, concurrent]);
		expect(a).toBe(b);
		const other: FetchImpl = async () => Response.json({ data: [{ id: "fixture/exact", name: "Other context" }] });
		expect((await loadBifrostVendorCatalog(other))?.native.get("fixture/exact")?.name).toBe("Other context");
		expect((await loadBifrostVendorCatalog(fetch))?.native.get("fixture/exact")?.name).toBe("First context");
		expect(calls).toBe(1);
	});

	test("effective environment auth/base changes cannot be overwritten by an older in-flight request", async () => {
		const oldBase = process.env.OMP_BIFROST_BASE_URL;
		const oldKey = process.env.OMP_BIFROST_API_KEY;
		resetVendorCatalogGatewayForTest();
		const ready = Promise.withResolvers<void>();
		const calls: string[] = [];
		const fetch: FetchImpl = async (input, init) => {
			const key = new Headers(init?.headers).get("authorization");
			calls.push(`${input}:${key}`);
			if (key === "Bearer first-test-key") await ready.promise;
			return Response.json({
				data: [{ id: "fixture/exact", name: key === "Bearer first-test-key" ? "First" : "Second" }],
			});
		};
		try {
			process.env.OMP_BIFROST_BASE_URL = gateway;
			process.env.OMP_BIFROST_API_KEY = "first-test-key";
			const first = loadBifrostVendorCatalog(fetch);
			process.env.OMP_BIFROST_BASE_URL = "https://other-metadata.test/v1";
			process.env.OMP_BIFROST_API_KEY = "second-test-key";
			expect((await loadBifrostVendorCatalog(fetch))?.native.get("fixture/exact")?.name).toBe("Second");
			ready.resolve();
			expect((await first)?.native.get("fixture/exact")?.name).toBe("First");
			expect((await loadBifrostVendorCatalog(fetch))?.native.get("fixture/exact")?.name).toBe("Second");
			expect(calls).toHaveLength(2);
		} finally {
			ready.resolve();
			if (oldBase === undefined) delete process.env.OMP_BIFROST_BASE_URL;
			else process.env.OMP_BIFROST_BASE_URL = oldBase;
			if (oldKey === undefined) delete process.env.OMP_BIFROST_API_KEY;
			else process.env.OMP_BIFROST_API_KEY = oldKey;
		}
	});

	test("malformed Bifrost envelopes retry, successful empty catalogs cache, and TTL expiration revalidates", async () => {
		setVendorCatalogGateway({ baseUrl: gateway });
		let calls = 0;
		const fetch: FetchImpl = async () => {
			calls++;
			return Response.json(calls === 1 ? { data: "malformed" } : { data: [] });
		};
		expect(await loadBifrostVendorCatalog(fetch, () => 0)).toBeUndefined();
		expect((await loadBifrostVendorCatalog(fetch, () => 0))?.native.size).toBe(0);
		await loadBifrostVendorCatalog(fetch, () => 0);
		expect(calls).toBe(2);
		await loadBifrostVendorCatalog(fetch, () => 3_600_001);
		expect(calls).toBe(3);
	});

	test("models.dev indices and consensus ladders are fetch-scoped, with conflicts and dialless hosts excluded", async () => {
		const first: FetchImpl = async () =>
			Response.json({
				one: {
					models: {
						same: { name: "First", reasoning_options: [{ type: "effort", values: ["low", "high"] }] },
						dialless: { reasoning_options: [{ type: "effort", values: ["high"] }] },
					},
				},
				two: {
					models: {
						same: { reasoning_options: [{ type: "effort", values: ["low", "xhigh"] }] },
						dialless: { reasoning: true },
					},
				},
			});
		const second: FetchImpl = async () =>
			Response.json({
				one: {
					models: { same: { name: "Second", reasoning_options: [{ type: "effort", values: ["low", "high"] }] } },
				},
			});
		expect((await loadModelsDevCatalogIndex(first)).get("one\u0000same")?.name).toBe("First");
		expect((await loadModelsDevCatalogIndex(second)).get("one\u0000same")?.name).toBe("Second");
		const conflict = await loadModelsDevEffortLadders(first);
		expect(conflict.has("same")).toBe(false);
		expect(conflict.has("dialless")).toBe(false);
		expect((await loadModelsDevEffortLadders(second)).get("same")).toEqual([Effort.Low, Effort.High]);
	});

	test("a stale models.dev refresh retains published efforts and retries after failure", async () => {
		let calls = 0;
		const fetch: FetchImpl = async () => {
			calls++;
			if (calls === 2) return new Response("unavailable", { status: 503 });
			return Response.json(
				{
					fixture: {
						models: {
							exact: {
								name: calls === 1 ? "First" : "Recovered",
								reasoning: true,
								reasoning_options: [{ type: "effort", values: calls === 1 ? ["low", "high"] : ["high"] }],
							},
						},
					},
				},
				{ headers: { etag: "fixture-version" } },
			);
		};
		await loadModelsDevCatalogIndex(fetch, () => Date.now() - 3_600_001);
		const discover = async () => {
			const [model] = await enrichDiscoveredModelMetadata(
				[
					{
						model: spec(),
						metadata: { reasoning: true },
						catalogIdentity: { provider: "fixture", id: "exact" },
						skipBifrost: true,
					},
				],
				fetch,
			);
			return buildModel(model);
		};
		const stale = await discover();
		expect(stale.name).toBe("First");
		expect(stale.reasoningEffortSupport).toBe("supported");
		expect(stale.thinking?.efforts).toEqual([Effort.Low, Effort.High]);
		const recovered = await discover();
		expect(recovered.name).toBe("Recovered");
		expect(recovered.reasoningEffortSupport).toBe("supported");
		expect(recovered.thinking?.efforts).toEqual([Effort.High]);
		expect(calls).toBe(3);
	});
});
