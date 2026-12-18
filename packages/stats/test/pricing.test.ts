import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import * as path from "node:path";
import {
	normalizeRequestIdentity,
	refreshRequestIdentityConfiguration,
	resolveRequestPricing,
} from "@oh-my-pi/omp-stats/pricing";
import * as catalogModels from "@oh-my-pi/pi-catalog/models";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import { closeModelCache, readModelCache, writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import {
	calculateUsageCost,
	type GeneratedProvider,
	getBundledModel,
	getBundledModels,
	getBundledProviders,
} from "@oh-my-pi/pi-catalog/models";
import type { Api, Model, Usage } from "@oh-my-pi/pi-catalog/types";
import { getAgentDir, getModelDbPath } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

afterEach(closeModelCache);

installStatsTestIsolation("@pi-stats-pricing-");

const timestamp = Date.parse("2026-10-27T12:00:00Z");
function usage(): Usage {
	return {
		input: 1_000,
		output: 500,
		cacheRead: 200,
		cacheWrite: 100,
		totalTokens: 1_800,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function expectedCost(provider: GeneratedProvider, id: string): Usage["cost"] {
	return calculateUsageCost(getBundledModel(provider, id).cost, usage(), timestamp);
}

function gatewayModel(id = "Drex/drex-fixture-v2.0", overrides: Partial<Model<Api>> = {}): Model<Api> {
	const reference = getBundledModel("typesafe", "jev-preview");
	return {
		...reference,
		provider: "bifrost",
		id,
		name: id,
		baseUrl: "https://pricing-cache.invalid/v1",
		requestModelId: undefined,
		cost: { ...reference.cost },
		...overrides,
	};
}

function cacheGatewayModels(
	models: Model<Api>[],
	cacheId = "bifrost",
	authoritative = true,
	updatedAt = Date.now(),
): void {
	const dbPath = getModelDbPath();
	mkdirSync(path.dirname(dbPath), { recursive: true });
	writeModelCache(cacheId, updatedAt, models, authoritative, "stats-pricing-fixture", dbPath);
	expect(readModelCache<Api>(cacheId, Infinity, Date.now, dbPath)?.models).toHaveLength(models.length);
}

async function configureGatewayCache(): Promise<string> {
	await Bun.write(
		path.join(getAgentDir(), "models.yml"),
		"providers:\n  bifrost:\n    discovery:\n      type: openai-models-list\n      openaiResponses: true\n      bifrost: true\n",
	);
	refreshRequestIdentityConfiguration();
	return "bifrost:openai-models-list-responses-bifrost-pages-v1-context-v9-client-v1";
}

function inputOnlyUsage(): Usage {
	const measured = usage();
	return { ...measured, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: measured.input };
}

describe("canonical request identities", () => {
	it.each([
		[
			"omp",
			"bifrost",
			"team-gateway/anthropic/claude-opus-5-5",
			"anthropic",
			"bifrost→team-gateway",
			"claude-opus-5-5",
		],
		["omp", "bifrost", "Drex/drex-latest", "Drex", "bifrost", "drex-latest"],
		["omp", "bifrost", "factory/gpt-6-luna", "factory-droid", "bifrost", "gpt-6-luna"],
		["gateway", "team-gateway", "openai-codex/gpt-6-astra", "openai-codex", "bifrost→team-gateway", "gpt-6-astra"],
		[
			"gateway",
			"team-gateway",
			"bifrost/typesafe/jev-preview",
			"typesafe",
			"bifrost→team-gateway→bifrost",
			"jev-preview",
		],
		["gateway", "Voyage AI", "voyage-4-large", "Voyage AI", "bifrost", "voyage-4-large"],
		["omp", "anthropic", "claude-opus-4-6", "anthropic", "direct", "claude-opus-4-6"],
		["omp", "bifrost", "Classifier/jev-preview", "Classifier", "bifrost", "jev-preview"],
		["omp", "bifrost", "ExperientalLabs/jev-latest", "ExperientalLabs", "bifrost", "jev-latest"],
		["omp", "bifrost", "opencode-zen/jev-1.13-free", "opencode-zen", "bifrost", "jev-1.13-free"],
		["agentsview", "claude", "claude-opus-4-8", "anthropic", "direct", "claude-opus-4-8"],
		["agentsview", "raycast", "GLM-5.2", "raycast", "direct", "glm-5.2"],
		["omp", "bifrost", "Chinese Router/gpt-5", "Chinese Router", "bifrost", "gpt-5"],
	] as const)("separates %s %s/%s", (source, rawProvider, rawModel, provider, route, model) => {
		const identity = normalizeRequestIdentity({ source, provider: rawProvider, model: rawModel });
		expect(identity).toEqual({ provider, route, model, rawProvider, rawModel });
		expect(normalizeRequestIdentity({ ...identity, source })).toEqual(identity);
	});

	it("recognizes configured gateway aliases and keeps configured custom names", async () => {
		await Bun.write(
			path.join(getAgentDir(), "models.yml"),
			"providers:\n  edge:\n    discovery:\n      bifrost: true\n  Muxufo:\n    baseUrl: https://example.invalid/v1\n",
		);
		refreshRequestIdentityConfiguration();
		expect(normalizeRequestIdentity({ provider: "edge", model: "muxufo/gpt-5" })).toMatchObject({
			provider: "Muxufo",
			model: "gpt-5",
			route: "bifrost",
		});
	});

	it("does not infer the serving provider from a model when gateway identity is absent", () => {
		expect(normalizeRequestIdentity({ provider: "bifrost", model: "gpt-5" })).toMatchObject({
			provider: "unknown",
			model: "gpt-5",
			route: "bifrost",
		});
	});

	it("retains canonical routes and evidence-based upstream recovery across normalization", () => {
		for (const input of [
			{ provider: "anthropic", model: "claude-opus-4-6", route: "bifrost" },
			{
				provider: "Drex",
				model: "drex-v1.5",
				route: "bifrost→team-gateway",
				rawProvider: "bifrost",
				rawModel: "drex-v1.5",
			},
			{
				provider: "Drex",
				model: "drex-v1.5",
				route: "bifrost",
				rawProvider: "bifrost",
				rawModel: "team-gateway/drex-v1.5",
			},
		]) {
			const identity = normalizeRequestIdentity(input);
			expect(identity.provider).toBe(input.provider);
			expect(identity.route).toBe(
				input.rawModel?.startsWith("team-gateway/") ? "bifrost→team-gateway" : input.route,
			);
			expect(normalizeRequestIdentity(identity)).toEqual(identity);
		}
	});
});

describe("shared exact catalog pricing", () => {
	it.each(["openai-codex", "opencode-zen", "factory-droid", "cursor", "raycast", "perplexity"])(
		"uses the public API equivalent for %s",
		provider => {
			const result = resolveRequestPricing({
				provider,
				model: "gpt-5",
				source: "agentsview",
				timestamp,
				usage: usage(),
			});
			expect(result.cost).toEqual(expectedCost("openai", "gpt-5"));
			expect(result.provenance).toBe("catalog-public");
			expect(result.unpriced).toBe(false);
			expect(result.provider).toBe(provider);
		},
	);

	it.each([
		["claude", "claude-opus-4-8", "anthropic"],
		["gemini", "gemini-3.5-flash", "google"],
		["raycast", "GLM-5.2", "zai"],
		["openclaude", "mimo-v2.6-pro", "xiaomi"],
		["raycast", "kimi-k3", "moonshot"],
		["grok", "grok-4.5", "xai"],
		["opera-neon", "gpt-5.6-sol", "openai"],
	] as const)("finds the exact public card for %s/%s", (provider, model, publicProvider) => {
		const result = resolveRequestPricing({ provider, model, source: "agentsview", timestamp, usage: usage() });
		expect(result.cost).toEqual(expectedCost(publicProvider, result.model));
		expect(result.provenance).toBe("catalog-public");
	});

	it.each(["Classifier", "ExperientalLabs"])(
		"prices %s JEV by its exact public TypeSafe card without changing serving provider",
		provider => {
			const result = resolveRequestPricing({
				provider: "bifrost",
				model: `${provider}/jev-preview`,
				timestamp,
				usage: usage(),
			});
			expect(result.cost).toEqual(expectedCost("typesafe", "jev-preview"));
			expect(result.provider).toBe(provider);
			expect(result.route).toBe("bifrost");
		},
	);

	it.each([
		["Drex", "drex-latest", 0.06, 0],
		["Drex", "drex-v1.5", 0.05, 0],
		["typesafe", "jev-preview", 0.042, 0],
		["typesafe", "jev-latest", 0.042, 0],
		["typesafe", "jev-1.14.0", 0.042, 0],
		["Voyage AI", "voyage-4-large", 0.12, 0],
		["Voyage AI", "voyage-code-4", 0.12, 0],
		["Voyage AI", "rerank-2.5", 0.05, 0],
		["ExperientalLabs", "clef", 0.24, 0],
		["anthropic", "claude-sonnet-4-20250514", 3, 15],
		["anthropic", "claude-opus-4-20250514", 15, 75],
		["raycast", "GLM-5.2", 1.4, 4.4],
		["devin", "swe-1-6", 0.5, 2.5],
	] as const)("prices documented %s/%s without unquoted cache usage", (provider, model, input, output) => {
		const measured = {
			...usage(),
			input: 1_000_000,
			output: 1_000_000,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2_000_000,
		};
		const result = resolveRequestPricing({ provider, model, timestamp, usage: measured });
		expect(result.provenance).toBe("catalog-public");
		expect(result.unpriced).toBe(false);
		expect(result.provider).toBe(provider);
		expect(result.cost.input).toBe(input);
		expect(result.cost.output).toBe(output);
	});

	it.each([
		["grok-4.7-xhigh", "grok-4.7"],
		["grok-4.7-medium", "grok-4.7"],
		["grok-4.7[context=500k,reasoning_effort=high,fast=false]", "grok-4.7-500k"],
		["grok-4.7[context=256k,reasoning_effort=low,fast=false]", "grok-4.7"],
		["grok-4.7[context=500k,reasoning_effort=high,fast=true]", "grok-4.7-500k-fast"],
		["cursor-grok-4.5-high", "cursor-grok-4.5"],
		["cursor-grok-4.6-high", "cursor-grok-4.6"],
	] as const)("prices Cursor selector %s as its %s lane", (selector, lane) => {
		const result = resolveRequestPricing({ provider: "cursor", model: selector, timestamp, usage: usage() });
		expect(result.model).toBe(lane);
		expect(result.rawModel).toBe(selector);
		expect(result.cost).toEqual(expectedCost("cursor", lane));
		expect(result.provenance).toBe("catalog-public");
	});

	it("keeps unknown Cursor lanes unpriced", () => {
		for (const model of ["grok-9-xhigh", "grok-4.7[context=2m,fast=false]-x"]) {
			expect(resolveRequestPricing({ provider: "cursor", model, timestamp, usage: usage() }).unpriced).toBe(true);
		}
	});

	it.each([
		["ExperientalLabs", "clef-flash", "@cf/cloudflare/clef-flash"],
		["bifrost", "Drex/clef", "@cf/cloudflare/clef"],
		["bifrost", "clef", "@cf/cloudflare/clef"],
	] as const)("prices %s/%s at Cloudflare's card", (provider, model, id) => {
		const result = resolveRequestPricing({
			provider,
			model,
			timestamp,
			usage: { ...usage(), cacheRead: 0, cacheWrite: 0 },
		});
		expect(result.provenance).toBe("catalog-public");
		expect(result.cost).toEqual(
			calculateUsageCost(
				getBundledModel("cloudflare-workers-ai", id).cost,
				{ ...usage(), cacheRead: 0, cacheWrite: 0 },
				timestamp,
			),
		);
	});

	it("prices Grok Build's grok-build selector as grok-build-0.1 only before Grok 4.5", () => {
		const july = Date.parse("2026-07-08T12:00:00Z");
		for (const provider of ["xai-oauth", "grok"]) {
			const result = resolveRequestPricing({ provider, model: "grok-build", timestamp: july, usage: usage() });
			expect(result.provenance).toBe("catalog-public");
			expect(result.cost).toEqual(calculateUsageCost(getBundledModel("xai", "grok-build-0.1").cost, usage(), july));
		}
		const later = resolveRequestPricing({ provider: "xai-oauth", model: "grok-build", timestamp, usage: usage() });
		expect(later.unpriced).toBe(true);
	});

	it("does not turn a missing Drex cache tariff into a free used cache leg", () => {
		expect(
			resolveRequestPricing({ provider: "Drex", model: "drex-latest", timestamp, usage: usage() }),
		).toMatchObject({
			provenance: "unpriced",
			reason: "Catalog rate missing for a used token leg",
		});
	});

	it("retains a nonzero source charge and its token legs ahead of catalog prices", () => {
		const recorded = { input: 3, output: 4, cacheRead: 1, cacheWrite: 2, total: 10 };
		const result = resolveRequestPricing({
			provider: "team-gateway",
			model: "openai-codex/gpt-5",
			source: "gateway",
			timestamp,
			usage: { ...usage(), cost: recorded },
			tokensKnown: false,
		});
		expect(result.cost).toEqual(recorded);
		expect(result.provenance).toBe("source");
		expect(result.unpriced).toBe(false);
		expect(result.noCacheInputCost).toBeNull();
	});

	it("normalizes partial source cost without discarding a reported total", () => {
		const result = resolveRequestPricing({
			provider: "unknown",
			model: "unlisted",
			timestamp,
			usage: { ...usage(), cost: { total: 7 } },
		});
		expect(result.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 7 });
		expect(result.provenance).toBe("source");
		expect(result.noCacheInputCost).toBeNull();
	});

	it.each(["omp", "agentsview", "gateway"] as const)("classifies confirmed empty %s attempts as no-usage", source => {
		const empty = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
		const result = resolveRequestPricing({
			provider: "unknown",
			model: "unlisted",
			source,
			timestamp,
			tokensKnown: true,
			usage: empty,
		});
		expect(result).toMatchObject({ provenance: "no-usage", unpriced: false, cost: { total: 0 }, reason: null });
		expect(
			resolveRequestPricing({
				provider: "unknown",
				model: "unlisted",
				source,
				timestamp,
				tokensKnown: false,
				usage: empty,
			}),
		).toMatchObject({ provenance: "unpriced", unpriced: true });
		expect(
			resolveRequestPricing({
				provider: "unknown",
				model: "unlisted",
				source,
				timestamp,
				usage: { ...empty, cost: { total: 1 } },
			}),
		).toMatchObject({ provenance: "source", cost: { total: 1 } });
	});

	it("recognizes the explicitly zero-priced free catalog identity through every route", () => {
		for (const [provider, model, source] of [
			["opencode-zen", "jev-1.13-free", "omp"],
			["bifrost", "opencode-zen/jev-1.13-free", "omp"],
			["team-gateway", "opencode-zen/jev-1.13-free", "gateway"],
		] as const) {
			const result = resolveRequestPricing({
				provider,
				model,
				source,
				timestamp,
				usage: usage(),
				tokensKnown: false,
			});
			expect(result.cost.total).toBe(0);
			expect(result.provenance).toBe("catalog-free");
			expect(result.unpriced).toBe(false);
		}
	});

	it("keeps exact namespaced paid and free catalog rows reachable after canonicalization", () => {
		// A distinctly priced variant suffix: OpenRouter delisted the `-fast` rows
		// (no endpoints), so the bundle no longer carries them.
		const paid = resolveRequestPricing({
			provider: "bifrost",
			model: "openrouter/anthropic/claude-opus-5.5:batch",
			timestamp,
			usage: usage(),
		});
		expect(paid).toMatchObject({
			provider: "openrouter",
			model: "claude-opus-5.5:batch",
			route: "bifrost",
			provenance: "catalog-public",
		});
		expect(paid.cost).toEqual(expectedCost("openrouter", "anthropic/claude-opus-5.5:batch"));
		const free = resolveRequestPricing({
			provider: "openrouter",
			model: "google/gemma-4-31b-it:free",
			timestamp,
			usage: usage(),
		});
		expect(free).toMatchObject({ model: "gemma-4-31b-it:free", provenance: "catalog-free", unpriced: false });
		expect(free.cost.total).toBe(0);
	});

	it.each([
		["google-antigravity", "gemini-3-pro", "google", "gemini-3-pro-preview"],
		["xai-oauth", "grok-4.20-multi-agent-0309", "xai", "grok-4.20-multi-agent-beta-latest"],
		["minimax-code", "MiniMax-M3.1-Flash", "minimax", "MiniMax-M3.1-Flash"],
	] as const)(
		"accepts an exact public model or catalog-declared same-revision alias for %s/%s",
		(provider, model, publicProvider, publicId) => {
			const result = resolveRequestPricing({ provider, model, timestamp, usage: usage() });
			expect(result.provenance).toBe("catalog-public");
			expect(result.cost).toEqual(expectedCost(publicProvider, publicId));
		},
	);

	it.each(["minimax-code", "minimax-code-cn"])("rejects a catalog-declared borrowed family price for %s", provider => {
		expect(
			resolveRequestPricing({ provider, model: "MiniMax-M3.1-Flash-Preview", timestamp, usage: usage() }),
		).toMatchObject({
			provenance: "unpriced",
			reason: "Catalog pricing alias does not establish the same model revision",
		});
	});

	it("does not choose an arbitrary reseller rate when exact cards conflict", () => {
		expect(
			resolveRequestPricing({ provider: "custom", model: "gpt-oss-120b", timestamp, usage: usage() }),
		).toMatchObject({
			provenance: "unpriced",
			reason: "Conflicting exact catalog prices without a public vendor card",
		});
	});

	it("does not count total-only source charges against a catalog cache-savings baseline", () => {
		const result = resolveRequestPricing({
			provider: "openai",
			model: "gpt-5",
			timestamp,
			usage: { ...usage(), cost: { total: 7 } },
		});
		expect(result.provenance).toBe("source");
		expect(result.noCacheInputCost).toBeNull();
	});

	it("does not treat missing price rows or a free-looking unlisted id as free", () => {
		for (const model of [
			"unlisted",
			"unlisted-free",
			"gpt52",
			"gpt5_thinking",
			"clev",
			"swe-1-6-slow",
			"grok-composer-2.5-fast",
		]) {
			const result = resolveRequestPricing({ provider: "custom", model, timestamp, usage: usage() });
			expect(result.unpriced).toBe(true);
			expect(result.provenance).toBe("unpriced");
			expect(result.reason).toBe(
				model === "grok-composer-2.5-fast"
					? "Unresolved subscription model alias"
					: "No exact priced catalog model",
			);
		}
	});

	it("does not mistake zero-cost subscription metadata for a free model", () => {
		const model = {
			...getBundledModel("openai", "gpt-5"),
			id: "seat-only-model",
			provider: "seat",
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		};
		const original = catalogModels.getBundledModel;
		const lookup = spyOn(catalogModels, "getBundledModel").mockImplementation((provider, id) =>
			provider === model.provider && id === model.id ? model : original(provider, id),
		);
		try {
			expect(
				resolveRequestPricing({ provider: "seat", model: model.id, timestamp, usage: usage() }).provenance,
			).toBe("unpriced");
		} finally {
			lookup.mockRestore();
		}
	});

	it("leaves a used unquoted rate leg and an unknown free-looking card unpriced", () => {
		const base = getBundledModel("openai", "gpt-5");
		const partial: Model<Api> = {
			...base,
			provider: "pricing-fixture",
			id: "partial-rate",
			cost: { ...base.cost, unknownLegs: ["cacheWrite"] },
		};
		const unknown: Model<Api> = {
			...base,
			provider: "pricing-fixture",
			id: "missing-free",
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, unknown: true },
		};
		const original = catalogModels.getBundledModel;
		const lookup = spyOn(catalogModels, "getBundledModel").mockImplementation((provider, id) =>
			provider === partial.provider && id === partial.id
				? partial
				: provider === unknown.provider && id === unknown.id
					? unknown
					: original(provider, id),
		);
		try {
			expect(
				resolveRequestPricing({ provider: partial.provider, model: partial.id, timestamp, usage: usage() }),
			).toMatchObject({
				unpriced: true,
				reason: "Catalog rate missing for a used token leg",
			});
			expect(
				resolveRequestPricing({ provider: unknown.provider, model: unknown.id, timestamp, usage: usage() })
					.provenance,
			).toBe("unpriced");
		} finally {
			lookup.mockRestore();
		}
	});

	it("uses a priced exact dated snapshot row but never guesses an unlisted snapshot's rolling alias", () => {
		const id = "claude-opus-4-20250514";
		const seed = seedModels("anthropic").find(model => model.id === id);
		if (!seed) throw new Error(`Missing historical price seed: ${id}`);
		const row = buildModel(seed);
		const result = resolveRequestPricing({ provider: "warp", model: id, timestamp, usage: usage() });
		expect(result.cost).toEqual(calculateUsageCost(row.cost, usage(), timestamp));
		expect(result.model).toBe(id);
		expect(result.provenance).toBe("catalog-public");
		const absent = resolveRequestPricing({
			provider: "anthropic",
			model: "claude-opus-4-20990101",
			timestamp,
			usage: usage(),
		});
		expect(absent.unpriced).toBe(true);
	});

	it("leaves incomplete counters unpriced even when a paid rate card exists", () => {
		const result = resolveRequestPricing({
			provider: "openai",
			model: "gpt-5",
			timestamp,
			usage: usage(),
			tokensKnown: false,
		});
		expect(result.unpriced).toBe(true);
		expect(result.reason).toBe("Incomplete token counters");
		expect(result.noCacheInputCost).toBeNull();
	});

	it("uses the request's dated card and every cache leg", () => {
		const base = getBundledModel("openai", "gpt-5");
		const cutover = Date.parse("2026-10-01T00:00:00Z");
		const model: Model<Api> = {
			...base,
			id: "dated-test-free",
			provider: "dated-test",
			cost: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				timeBased: {
					offPeakMultiplier: 1,
					peakWindows: [],
					effectiveRates: [
						{ effectiveFrom: -8_640_000_000_000_000, input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
						{ effectiveFrom: cutover, input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 },
					],
				},
			},
		};
		const original = catalogModels.getBundledModel;
		const lookup = spyOn(catalogModels, "getBundledModel").mockImplementation((provider, id) =>
			provider === model.provider && id === model.id ? model : original(provider, id),
		);
		try {
			for (const at of [cutover - 1, cutover]) {
				const result = resolveRequestPricing({
					provider: model.provider,
					model: model.id,
					source: "gateway",
					timestamp: at,
					usage: usage(),
				});
				expect(result.cost).toEqual(calculateUsageCost(model.cost, usage(), at));
				expect(result.cost.cacheRead).toBeGreaterThan(0);
				expect(result.cost.cacheWrite).toBeGreaterThan(0);
			}
			expect(
				resolveRequestPricing({ provider: model.provider, model: model.id, timestamp: 0, usage: usage() }).unpriced,
			).toBe(true);
		} finally {
			lookup.mockRestore();
		}
	});
});

describe("cached gateway catalog pricing", () => {
	it.each([
		["Drex/drex-fixture-v2.0", "bifrost"],
		["team-gateway/Drex/drex-fixture-v2.0", "bifrost→team-gateway"],
	] as const)("prices the exact cached serving identity %s", (selector, route) => {
		const model = gatewayModel();
		cacheGatewayModels([model]);
		const result = resolveRequestPricing({
			provider: "bifrost",
			model: selector,
			timestamp,
			usage: inputOnlyUsage(),
		});
		expect(result).toMatchObject({
			provider: "Drex",
			model: "drex-fixture-v2.0",
			route,
			rawModel: selector,
			provenance: "catalog-gateway",
			unpriced: false,
		});
		expect(result.cost).toEqual(calculateUsageCost(model.cost, inputOnlyUsage(), timestamp));
		expect(result.cost.input).toBeGreaterThan(0);
		expect(result.cost.output).toBe(0);
	});

	it("uses the same cached card for retained and transparently nested OMP routes", () => {
		const model = gatewayModel("team-gateway/Drex/drex-fixture-v2.0");
		cacheGatewayModels([model]);
		for (const route of ["bifrost", "bifrost→team-gateway", "bifrost->team-gateway"]) {
			const result = resolveRequestPricing({
				provider: "Drex",
				model: "drex-fixture-v2.0",
				route,
				timestamp,
				usage: inputOnlyUsage(),
			});
			expect(result.provenance).toBe("catalog-gateway");
			expect(result.cost).toEqual(calculateUsageCost(model.cost, inputOnlyUsage(), timestamp));
			expect(result.route).toBe(route.replaceAll("->", "→"));
		}
	});

	it("keeps bundled exact public prices ahead of a different cached tariff", () => {
		const cached = gatewayModel("openai/gpt-5", { cost: getBundledModel("openai", "gpt-4.1").cost });
		cacheGatewayModels([cached]);
		const result = resolveRequestPricing({
			provider: "bifrost",
			model: cached.id,
			timestamp,
			usage: usage(),
		});
		expect(result.provenance).toBe("catalog-public");
		expect(result.cost).toEqual(expectedCost("openai", "gpt-5"));
	});

	it("does not create a missing cache or infer a price from absent measurements", () => {
		const result = resolveRequestPricing({
			provider: "bifrost",
			model: "Drex/drex-fixture-v2.0",
			timestamp,
			usage: inputOnlyUsage(),
		});
		expect(result).toMatchObject({ provenance: "unpriced", reason: "No exact priced catalog model" });
		expect(existsSync(getModelDbPath())).toBe(false);
	});

	it("rejects unknown and unquoted zero cards instead of calling a paid model free", () => {
		for (const cost of [
			{ ...gatewayModel().cost, unknown: true },
			{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		]) {
			cacheGatewayModels([gatewayModel(undefined, { cost })]);
			const result = resolveRequestPricing({
				provider: "bifrost",
				model: "Drex/drex-fixture-v2.0",
				timestamp,
				usage: inputOnlyUsage(),
			});
			expect(result).toMatchObject({ provenance: "unpriced", unpriced: true });
		}
	});

	it("leaves a used unquoted dynamic rate leg unknown", () => {
		const model = gatewayModel();
		cacheGatewayModels([gatewayModel(undefined, { cost: { ...model.cost, unknownLegs: ["input"] } })]);
		expect(
			resolveRequestPricing({
				provider: "bifrost",
				model: model.id,
				timestamp,
				usage: inputOnlyUsage(),
			}),
		).toMatchObject({
			provenance: "unpriced",
			reason: "Catalog rate missing for a used token leg",
			noCacheInputCost: null,
		});
	});

	it("does not borrow rates from a different serving provider, revision, wire alias, or gateway path", () => {
		for (const model of [
			gatewayModel("Other/drex-fixture-v2.0"),
			gatewayModel("Drex/drex-v1.5"),
			gatewayModel("drex-fixture-v2.0"),
			gatewayModel("Drex/drex-fixture-v2.0", { provider: "openrouter" }),
			gatewayModel("drex-fixture-v2.0", { provider: "Drex" }),
			gatewayModel("bifrost/Drex/drex-fixture-v2.0"),
			gatewayModel(undefined, { requestModelId: "Other/drex-fixture-v2.0" }),
		]) {
			cacheGatewayModels([model]);
			expect(
				resolveRequestPricing({
					provider: "bifrost",
					model: "Drex/drex-fixture-v2.0",
					timestamp,
					usage: inputOnlyUsage(),
				}).provenance,
			).toBe("unpriced");
		}
	});

	it("does not use a cached gateway card for a direct or unidentified serving route", () => {
		cacheGatewayModels([gatewayModel()]);
		for (const [provider, model] of [
			["Drex", "drex-fixture-v2.0"],
			["bifrost", "drex-fixture-v2.0"],
		]) {
			expect(resolveRequestPricing({ provider, model, timestamp, usage: inputOnlyUsage() }).provenance).toBe(
				"unpriced",
			);
		}
	});

	it("reads the current coding-agent cache namespace and ignores retired and unrelated namespaces", async () => {
		const cacheId = await configureGatewayCache();
		const model = gatewayModel();
		cacheGatewayModels([model], "bifrost:openai-models-list-responses-bifrost-pages-v1-context-v7-client-v1");
		cacheGatewayModels([model], "unrelated:openai-models-list-context-v8");
		cacheGatewayModels([model]);
		const request = { provider: "bifrost", model: model.id, timestamp, usage: inputOnlyUsage() };
		expect(resolveRequestPricing(request).provenance).toBe("unpriced");
		cacheGatewayModels([model], cacheId);
		expect(resolveRequestPricing(request).provenance).toBe("catalog-gateway");
	});

	it("can read a retained authoritative card without live discovery or a freshness refresh", () => {
		const model = gatewayModel();
		cacheGatewayModels([model], "bifrost", true, timestamp);
		expect(
			resolveRequestPricing({
				provider: "bifrost",
				model: model.id,
				timestamp,
				usage: inputOnlyUsage(),
			}).provenance,
		).toBe("catalog-gateway");
	});

	it("rejects a snapshot that was never authoritative", () => {
		const model = gatewayModel();
		cacheGatewayModels([model], "bifrost", false);
		expect(
			resolveRequestPricing({
				provider: "bifrost",
				model: model.id,
				timestamp,
				usage: inputOnlyUsage(),
			}).provenance,
		).toBe("unpriced");
	});

	it("does not choose between conflicting exact client and gateway cards", async () => {
		const clientId = await configureGatewayCache();
		const model = gatewayModel();
		cacheGatewayModels([model], clientId);
		cacheGatewayModels(
			[gatewayModel(undefined, { cost: getBundledModel("openai", "gpt-5").cost })],
			clientId.replace("-client-v1", "-gateway-v1"),
		);
		expect(
			resolveRequestPricing({
				provider: "bifrost",
				model: model.id,
				timestamp,
				usage: inputOnlyUsage(),
			}),
		).toMatchObject({ provenance: "unpriced", reason: "Conflicting exact gateway catalog prices" });
	});

	it("preserves a recorded source charge ahead of cached pricing and incomplete counters", () => {
		const model = gatewayModel();
		cacheGatewayModels([model]);
		const result = resolveRequestPricing({
			provider: "bifrost",
			model: model.id,
			timestamp,
			tokensKnown: false,
			status: "failed",
			usage: { ...inputOnlyUsage(), cost: { total: 7 } },
		});
		expect(result).toMatchObject({ provenance: "source", cost: { total: 7 }, noCacheInputCost: null });
	});

	it("uses an exact cached card before a same-revision peer alias", () => {
		const request = {
			provider: "bifrost",
			model: "google-antigravity/gemini-3-pro",
			timestamp,
			usage: inputOnlyUsage(),
		};
		expect(resolveRequestPricing(request).provenance).toBe("catalog-public");
		const model = gatewayModel(request.model);
		cacheGatewayModels([model]);
		const result = resolveRequestPricing(request);
		expect(result.provenance).toBe("catalog-gateway");
		expect(result.cost).toEqual(calculateUsageCost(model.cost, request.usage, timestamp));
	});

	it("does not retain an exact card after its cache is replaced by an unrelated route", () => {
		const request = {
			provider: "bifrost",
			model: "Drex/drex-fixture-v2.0",
			timestamp,
			usage: inputOnlyUsage(),
		};
		cacheGatewayModels([gatewayModel()]);
		expect(resolveRequestPricing(request).provenance).toBe("catalog-gateway");
		cacheGatewayModels([gatewayModel("Other/drex-fixture-v2.0")]);
		expect(resolveRequestPricing(request).provenance).toBe("unpriced");
	});

	it("uses the configured namespace and provider identity for a named Bifrost gateway", async () => {
		await Bun.write(
			path.join(getAgentDir(), "models.yml"),
			"providers:\n  edge:\n    discovery:\n      type: openai-models-list\n      bifrost: true\n",
		);
		refreshRequestIdentityConfiguration();
		const model = gatewayModel(undefined, { provider: "edge" });
		cacheGatewayModels([model], "edge:openai-models-list-bifrost-pages-v1-context-v9");
		const result = resolveRequestPricing({
			provider: "edge",
			model: model.id,
			timestamp,
			usage: inputOnlyUsage(),
		});
		expect(result).toMatchObject({
			provider: "Drex",
			model: "drex-fixture-v2.0",
			route: "bifrost",
			provenance: "catalog-gateway",
		});
		expect(result.cost).toEqual(calculateUsageCost(model.cost, inputOnlyUsage(), timestamp));
	});

	it("uses Bifrost's catalog for implicit outer gateway observations of the OMP hop", async () => {
		await Bun.write(
			path.join(getAgentDir(), "models.yml"),
			"providers:\n  team-gateway:\n    discovery:\n      type: openai-models-list\n      bifrost: true\n",
		);
		refreshRequestIdentityConfiguration();
		const model = gatewayModel();
		cacheGatewayModels([model]);
		const result = resolveRequestPricing({
			source: "gateway",
			provider: "team-gateway",
			model: model.id,
			timestamp,
			usage: inputOnlyUsage(),
		});
		expect(result).toMatchObject({
			provider: "Drex",
			model: "drex-fixture-v2.0",
			route: "bifrost→team-gateway",
			provenance: "catalog-gateway",
		});
		expect(result.cost).toEqual(calculateUsageCost(model.cost, inputOnlyUsage(), timestamp));
	});

	it("normalizes ASCII routes when the serving identity was recovered from a gateway observation", () => {
		cacheGatewayModels([gatewayModel()]);
		const result = resolveRequestPricing({
			provider: "Drex",
			model: "drex-fixture-v2.0",
			rawProvider: "bifrost",
			rawModel: "drex-fixture-v2.0",
			route: "bifrost->team-gateway",
			timestamp,
			usage: inputOnlyUsage(),
		});
		expect(result).toMatchObject({
			provider: "Drex",
			model: "drex-fixture-v2.0",
			route: "bifrost→team-gateway",
			provenance: "catalog-gateway",
		});
	});
});

describe("exact subscription identity aliases", () => {
	it.each([
		["perplexity", "gpt52", "openai", "gpt-5.2"],
		["perplexity", "gpt5", "openai", "gpt-5"],
		["perplexity", "gpt54", "openai", "gpt-5.4"],
		["perplexity", "gpt51", "openai", "gpt-5.1"],
		["perplexity", "gpt52_thinking", "openai", "gpt-5.2"],
		["perplexity", "gpt5_thinking", "openai", "gpt-5"],
		["perplexity", "gpt54_thinking", "openai", "gpt-5.4"],
		["perplexity", "gpt51_thinking", "openai", "gpt-5.1"],
		["perplexity", "gpt41", "openai", "gpt-4.1"],
		["perplexity", "o4mini", "openai", "o4-mini"],
		["perplexity", "gemini31pro_high", "google", "gemini-3.1-pro-preview"],
		["perplexity", "gemini30pro", "google", "gemini-3-pro-preview"],
		["perplexity", "gemini25pro", "google", "gemini-2.5-pro"],
		["perplexity", "grok4", "xai", "grok-4"],
		["perplexity", "kimik26thinking", "nanogpt", "moonshotai/kimi-k2.6:thinking"],
		["perplexity", "r1", "nanogpt", "deepseek-r1"],
		["warp", "glm-5.2-fireworks", "zai", "glm-5.2"],
		["warp", "claude-5-sonnet-high", "anthropic", "claude-sonnet-5"],
	] as const)("prices %s/%s only from exact %s/%s", (provider, selector, publicProvider, id) => {
		const exact = getBundledModel(publicProvider, id);
		expect(exact?.id).toBe(id);
		expect(exact?.provider).toBe(publicProvider);
		const result = resolveRequestPricing({ provider, model: selector, timestamp, usage: usage() });
		expect(result).toMatchObject({
			provider,
			model: selector,
			rawModel: selector,
			provenance: "catalog-public",
			reason: null,
		});
		expect(result.cost).toEqual(calculateUsageCost(exact.cost, usage(), timestamp));
		expect(result.cost.total).toBeGreaterThan(0);
	});

	it.each(["missing", "unknown", "zero", "different-id"])(
		"leaves an alias unresolved when its exact target is %s",
		state => {
			const target = getBundledModel("openai", "gpt-5.2");
			const original = catalogModels.getBundledModel;
			const lookup = spyOn(catalogModels, "getBundledModel").mockImplementation((provider, id) => {
				if (provider !== "openai" || id !== target.id) return original(provider, id);
				if (state === "missing") return undefined!;
				return {
					...target,
					id: state === "different-id" ? "gpt-5" : target.id,
					cost:
						state === "unknown"
							? { ...target.cost, unknown: true }
							: state === "zero"
								? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
								: target.cost,
				};
			});
			try {
				expect(
					resolveRequestPricing({
						provider: "perplexity",
						model: "gpt52_thinking",
						timestamp,
						usage: usage(),
					}),
				).toMatchObject({ provenance: "unpriced", reason: "Unresolved subscription model alias" });
			} finally {
				lookup.mockRestore();
			}
		},
	);

	it.each([
		["perplexity", "pplx_asi_opus"],
		["perplexity", "pplx_beta"],
		["perplexity", "claude2"],
		["perplexity", "grok41reasoning"],
		["perplexity", "gpt52_thinking_extra"],
		["perplexity", "gpt53_thinking"],
		["perplexity", "gpt6_thinking"],
		["cursor", "default"],
		["lmarena", "unknown"],
		["factory-droid", "unknown"],
		["devin", "swe-1-6-slow"],
		["xai-oauth", "grok-composer-2.5-fast"],
		["xai", "grok-composer-2.5-fast"],
		["warp", "glm-5.2-unknown"],
		["warp", "claude-5-sonnet-unknown"],
	] as const)("keeps ambiguous %s/%s unresolved", (provider, model) => {
		expect(resolveRequestPricing({ provider, model, timestamp, usage: usage() })).toMatchObject({
			provenance: "unpriced",
			reason: "Unresolved subscription model alias",
		});
	});

	it("does not apply a subscription identity alias to unrelated providers", () => {
		for (const [provider, model] of [
			["custom", "gpt52_thinking"],
			["custom", "kimik26thinking"],
			["perplexity", "glm-5.2-fireworks"],
			["warp", "gpt5_thinking"],
		]) {
			expect(resolveRequestPricing({ provider, model, timestamp, usage: usage() }).provenance).toBe("unpriced");
		}
	});
});

describe("empty failure and non-billable classification", () => {
	const empty = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };

	it.each([
		"error",
		"failed",
		"aborted",
		"abort",
		"cancelled",
		"canceled",
		"timeout",
		"timed_out",
		"rejected",
		"blocked",
		" FAILED ",
	])("recognizes explicit empty %s failures even with missing counters", state => {
		for (const field of ["status", "stopReason"]) {
			expect(
				resolveRequestPricing({
					provider: "unknown",
					model: "unknown",
					timestamp,
					tokensKnown: false,
					[field]: state,
					usage: empty,
				}),
			).toMatchObject({ provenance: "no-usage", unpriced: false, cost: { total: 0 } });
		}
	});

	it("does not treat an absent counter as a confirmed empty successful report", () => {
		const result = resolveRequestPricing({
			provider: "unknown",
			model: "unknown",
			timestamp,
			status: "success",
			usage: { ...empty, totalTokens: undefined! },
		});
		expect(result.provenance).toBe("unpriced");
		expect(
			resolveRequestPricing({
				provider: "unknown",
				model: "unknown",
				timestamp,
				stopReason: "error",
				tokensKnown: false,
				usage: { ...empty, totalTokens: undefined! },
			}).provenance,
		).toBe("no-usage");
	});

	it.each(["success", "completed", "unknown", "stop", "end_turn", "length", "toolUse", "answered", "", null])(
		"does not use %s as proof that a missing usage report was empty",
		state => {
			const result = resolveRequestPricing({
				provider: "raycast",
				model: "gpt-5",
				timestamp,
				tokensKnown: false,
				status: state,
				stopReason: state,
				usage: { ...empty, cost: { total: 0 } },
			});
			expect(result).toMatchObject({ provenance: "unpriced", reason: "Incomplete token counters" });
			expect(
				resolveRequestPricing({
					provider: "unknown",
					model: "unknown",
					timestamp,
					tokensKnown: false,
					status: state,
					stopReason: state,
					usage: empty,
				}).provenance,
			).toBe("unpriced");
		},
	);

	it("never discards nonzero usage meters on a failed request", () => {
		for (const measured of [
			{ ...empty, input: 1 },
			{ ...empty, output: 1 },
			{ ...empty, cacheRead: 1 },
			{ ...empty, cacheWrite: 1 },
			{ ...empty, totalTokens: 1 },
			{ ...empty, contextTokens: 1 },
			{ ...empty, reasoningTokens: 1 },
			{ ...empty, premiumRequests: 1 },
			{ ...empty, orchestration: { input: 1 } },
			{ ...empty, orchestration: { output: 1 } },
			{ ...empty, orchestration: { cacheRead: 1 } },
			{ ...empty, cttl: { ephemeral5m: 1 } },
			{ ...empty, cttl: { ephemeral1h: 1 } },
			{ ...empty, server: { webSearch: 1 } },
			{ ...empty, server: { webFetch: 1 } },
			{ ...empty, credits: { cost: 1 } },
			{ ...empty, credits: { committedCost: 1 } },
			{ ...empty, credits: { acuCost: 1 } },
			{ ...empty, cost: { input: 1, total: 0 } },
		]) {
			for (const tokensKnown of [true, false]) {
				expect(
					resolveRequestPricing({
						provider: "unknown",
						model: "unknown",
						timestamp,
						tokensKnown,
						status: "failed",
						stopReason: "error",
						usage: measured,
					}).provenance,
				).toBe("unpriced");
			}
		}
	});

	it("still prices measured tokens and retains positive source charges on failed attempts", () => {
		const priced = resolveRequestPricing({
			provider: "openai",
			model: "gpt-5",
			timestamp,
			status: "error",
			usage: usage(),
		});
		expect(priced.provenance).toBe("catalog-public");
		expect(priced.cost).toEqual(expectedCost("openai", "gpt-5"));
		const charged = resolveRequestPricing({
			provider: "unknown",
			model: "unknown",
			timestamp,
			status: "failed",
			tokensKnown: false,
			usage: { ...empty, cost: { total: 7 } },
		});
		expect(charged).toMatchObject({ provenance: "source", cost: { total: 7 } });
	});

	it.each(["anthropic", "openclaude"])(
		"marks %s synthetic placeholders non-billable without removing counters",
		provider => {
			for (const measured of [empty, usage()]) {
				const original = structuredClone(measured);
				const result = resolveRequestPricing({
					provider,
					model: "<synthetic>",
					timestamp,
					tokensKnown: false,
					usage: measured,
				});
				expect(result).toMatchObject({
					provenance: "non-billable",
					reason: "Non-billable synthetic message",
					cost: { total: 0 },
					unpriced: false,
					noCacheInputCost: null,
				});
				expect(measured).toEqual(original);
			}
		},
	);

	it("does not hide a positive source charge on a synthetic identity", () => {
		expect(
			resolveRequestPricing({
				provider: "anthropic",
				model: "<synthetic>",
				timestamp,
				tokensKnown: false,
				status: "failed",
				usage: { ...empty, cost: { total: 7 } },
			}),
		).toMatchObject({ provenance: "source", cost: { total: 7 } });
	});
});
