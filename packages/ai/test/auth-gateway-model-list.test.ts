import { expect, test } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	discoveryMetadataFromModel,
	fetchOpenAICompatibleModels,
} from "@oh-my-pi/pi-catalog/discovery/openai-compatible";
import { Effort, STANDARD_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { getSelectableEfforts, getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { enrichDiscoveredModelMetadata } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { startGateway } from "./helpers/tai7";

test("model listing exposes one provider-qualified route per upstream model", async () => {
	const anthropic = createMockModel({ provider: "anthropic", id: "shared-model" });
	const devin = createMockModel({ provider: "devin", id: "shared-model" });
	await using gw = await startGateway({ bearerTokens: [], listModels: () => [anthropic, anthropic, devin, devin] });
	const response = await fetch(`${gw.url}/v1/models`);
	expect(response.status).toBe(200);
	const row = (provider: string) => ({
		id: `${provider}/shared-model`,
		object: "model",
		owned_by: provider,
		api: "mock",
		display_name: "shared-model",
		context_length: 200_000,
		max_output_tokens: 32_768,
		input_modalities: ["text"],
	});
	// The fork's rows also carry architecture, supported_parameters, and pricing metadata.
	expect(await response.json()).toMatchObject({ object: "list", data: [row("anthropic"), row("devin")] });
});

test("model listing preserves bundled multimodal context limits", async () => {
	const sol = getBundledModel("openai-codex", "gpt-5.6-sol");
	if (!sol) throw new Error("expected bundled GPT-5.6 Sol model");
	await using gw = await startGateway({ bearerTokens: [], models: [sol], listModels: () => [sol] });
	const response = await gw.get("/v1/models");
	expect(response.status).toBe(200);
	const body = (await response.json()) as { data: Array<Record<string, unknown>> };
	expect(body.data).toHaveLength(1);
	expect(body.data[0]).toMatchObject({
		id: "openai-codex/gpt-5.6-sol",
		context_length: sol.contextWindow,
		input_modalities: ["text", "image"],
	});
});

test("model listing exports the currently effective catalog rates per token without folding tiers", async () => {
	const now = Date.now();
	const priced = createMockModel({
		provider: "deepseek",
		id: "priced",
		cost: {
			input: 9,
			output: 9,
			cacheRead: 9,
			cacheWrite: 9,
			longContext: [{ input: 100, output: 100, cacheRead: 100, cacheWrite: 100, inputThreshold: 1 }],
			timeBased: {
				offPeakMultiplier: 0.5,
				peakWindows: [],
				effectiveRates: [
					{ effectiveFrom: now - 120_000, input: 7, output: 7, cacheRead: 7, cacheWrite: 7 },
					{ effectiveFrom: now - 60_000, input: 0.3, output: 15, cacheRead: 0.075, cacheWrite: 0 },
					{ effectiveFrom: now + 86_400_000, input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
				],
			},
		},
	});
	const free = createMockModel({
		id: "free",
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	});
	const unknown = createMockModel({
		id: "unknown",
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, unknown: true },
	});
	await using gw = await startGateway({ bearerTokens: [], listModels: () => [priced, free, unknown] });
	const response = await fetch(`${gw.url}/v1/models`);
	expect(response.status).toBe(200);
	const body = (await response.json()) as { data: Array<Record<string, unknown>> };
	// The effective base-tier card wins, without folding in the off-peak
	// discount, as exact plain decimals (no float noise or exponent form).
	const pricing = body.data[0]?.pricing as Record<string, unknown>;
	expect(pricing.prompt).toBe("0.0000003");
	expect(pricing.completion).toBe("0.000015");
	expect(pricing.input_cache_read).toBe("0.000000075");
	expect(pricing.input_cache_write).toBe("0");
	expect(body.data[1]?.pricing).toEqual({
		prompt: "0",
		completion: "0",
		input_cache_read: "0",
		input_cache_write: "0",
	});
	expect(body.data[2]?.pricing).toBeUndefined();
});

test("unknown effort metadata survives gateway export and public discovery without manufacturing negatives", async () => {
	const make = (id: string, fields: Partial<ModelSpec<"openai-completions">>) =>
		buildModel({
			id,
			name: id,
			provider: "fixture",
			api: "openai-completions",
			baseUrl: "https://unused.fixture/v1",
			reasoning: false,
			input: ["text"],
			contextWindow: 128_000,
			maxTokens: 8192,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			...fields,
		});
	const models = [
		make("opaque", { reasoningEffortSupport: "unknown" }),
		make("no-tiers", { reasoning: true, reasoningEffortSupport: "unknown" }),
		make("published-parameters", {
			reasoning: true,
			reasoningEffortSupport: "unknown",
			publishedMetadata: { supportedParameters: ["tools", "reasoning", "reasoning_effort"] },
		}),
		make("structured-unknown", {
			reasoning: true,
			reasoningEffortSupport: "unknown",
			publishedMetadata: { reasoning: { mandatory: false, defaultEnabled: false } },
		}),
		make("verified", {
			reasoning: true,
			reasoningEffortSupport: "supported",
			thinking: { mode: "effort", efforts: [Effort.Low, Effort.High], defaultLevel: Effort.High },
		}),
		make("disabled", {
			reasoningEffortSupport: "unsupported",
			supportsTools: false,
			publishedMetadata: { supportedParameters: [] },
		}),
		make("empty", {
			reasoning: true,
			reasoningEffortSupport: "unsupported",
			publishedMetadata: { reasoning: { supportedEfforts: [], mandatory: false, defaultEnabled: false } },
		}),
	];
	await using gw = await startGateway({ bearerTokens: [], listModels: () => models });
	const response = await fetch(gw.url + "/v1/models");
	expect(response.status).toBe(200);
	const body = (await response.json()) as { data: Array<Record<string, unknown>> };
	const rows = new Map(body.data.map(row => [row.id, row]));
	for (const id of ["opaque", "no-tiers", "structured-unknown"]) {
		expect(Object.hasOwn(rows.get("fixture/" + id)!, "supported_parameters")).toBe(false);
		expect(
			(rows.get("fixture/" + id)?.reasoning as Record<string, unknown> | undefined)?.supported_efforts,
		).toBeUndefined();
	}
	expect(rows.get("fixture/opaque")?.reasoning).toBeUndefined();
	expect(rows.get("fixture/no-tiers")?.reasoning).toEqual({});
	expect(rows.get("fixture/structured-unknown")?.reasoning).toEqual({ mandatory: false, default_enabled: false });
	expect(rows.get("fixture/published-parameters")?.supported_parameters).toEqual([
		"tools",
		"reasoning",
		"reasoning_effort",
	]);
	expect(rows.get("fixture/disabled")?.supported_parameters).toEqual([]);
	expect(rows.get("fixture/disabled")?.supports_tools).toBe(false);
	expect(rows.get("fixture/empty")?.reasoning).toEqual({
		supported_efforts: [],
		mandatory: false,
		default_enabled: false,
	});
	expect(rows.get("fixture/verified")?.reasoning).toEqual({
		supported_efforts: ["low", "high"],
		default_effort: "high",
	});

	const discovered = await fetchOpenAICompatibleModels({
		api: "openai-completions",
		provider: "export-client",
		baseUrl: gw.url + "/v1",
	});
	expect(discovered).toHaveLength(models.length);
	const enriched = await enrichDiscoveredModelMetadata(
		discovered!.map(model => ({
			model,
			metadata: discoveryMetadataFromModel(model),
		})),
		async () => {
			throw new Error("unverified export identities must not fetch outside the loopback");
		},
	);
	const imported = new Map(enriched.map(spec => [spec.id, buildModel(spec)]));
	for (const id of ["opaque", "no-tiers", "published-parameters", "structured-unknown"]) {
		const model = imported.get("fixture/" + id)!;
		expect(model.reasoningEffortSupport).toBe("unknown");
		expect(model.thinking).toBeUndefined();
		expect(getSupportedEfforts(model)).toEqual([]);
		expect(getSelectableEfforts(model)).toEqual(STANDARD_EFFORTS);
		expect(model.compatConfig?.supportsReasoningEffort).toBeUndefined();
		expect(model.compatConfig?.omitReasoningEffort).toBeUndefined();
	}
	for (const id of ["disabled", "empty"]) {
		const model = imported.get("fixture/" + id)!;
		expect(model.reasoningEffortSupport).toBe("unsupported");
		expect(getSupportedEfforts(model)).toEqual([]);
		expect(getSelectableEfforts(model)).toEqual([]);
	}
	expect(imported.get("fixture/opaque")?.reasoning).toBe(false);
	expect(imported.get("fixture/no-tiers")?.reasoning).toBe(true);
	expect(imported.get("fixture/verified")?.reasoningEffortSupport).toBe("supported");
	expect(getSupportedEfforts(imported.get("fixture/verified")!)).toEqual([Effort.Low, Effort.High]);
});

test("re-exported parameter lists without tools keep native tool support through discovery", async () => {
	const make = (id: string, fields: Partial<ModelSpec<"openai-completions">>) =>
		buildModel({
			id,
			name: id,
			provider: "fixture",
			api: "openai-completions",
			baseUrl: "https://unused.fixture/v1",
			reasoning: true,
			input: ["text"],
			contextWindow: 128_000,
			maxTokens: 8192,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			...fields,
		});
	// Sources such as Bifrost report tools through `supports_tools`, so their
	// published parameter list carries only reasoning tokens.
	const reasoningOnly = { supportedParameters: ["reasoning", "reasoning_effort:low", "reasoning_effort:high"] };
	const models = [
		make("flagged-tools", { supportsTools: true, publishedMetadata: reasoningOnly }),
		make("implicit-tools", { publishedMetadata: reasoningOnly }),
		make("listed-tools", { publishedMetadata: { supportedParameters: ["tools", "reasoning"] } }),
		make("no-tools", { supportsTools: false, publishedMetadata: reasoningOnly }),
	];
	await using gw = await startGateway({ bearerTokens: [], listModels: () => models });
	const response = await fetch(gw.url + "/v1/models");
	expect(response.status).toBe(200);
	const body = (await response.json()) as { data: Array<Record<string, unknown>> };
	const rows = new Map(body.data.map(row => [row.id, row]));
	expect(rows.get("fixture/flagged-tools")?.supported_parameters).toEqual(reasoningOnly.supportedParameters);
	expect(rows.get("fixture/flagged-tools")?.supports_tools).toBe(true);
	expect(rows.get("fixture/implicit-tools")?.supports_tools).toBe(true);
	expect(Object.hasOwn(rows.get("fixture/listed-tools")!, "supports_tools")).toBe(false);
	expect(rows.get("fixture/no-tools")?.supports_tools).toBe(false);

	const discovered = await fetchOpenAICompatibleModels({
		api: "openai-completions",
		provider: "export-client",
		baseUrl: gw.url + "/v1",
	});
	const imported = new Map(discovered!.map(spec => [spec.id, buildModel(spec)]));
	expect(imported.get("fixture/flagged-tools")?.supportsTools).toBe(true);
	expect(imported.get("fixture/implicit-tools")?.supportsTools).toBe(true);
	expect(imported.get("fixture/listed-tools")?.supportsTools).toBe(true);
	expect(imported.get("fixture/no-tools")?.supportsTools).toBe(false);
});
