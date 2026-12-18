import { describe, expect, test } from "bun:test";
import { buildModel } from "../src/build";
import { seedModels } from "../src/compat/providers";
import { calculateUsageCost, getBundledModel, getEffectiveTokenCost, getModelPricingStatus } from "../src/models";
import { modelCostToWirePricing } from "../src/wire/models-list";

const timestamp = Date.parse("2026-10-28T00:00:00Z");
const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

// Public list rates, USD per million tokens; source URLs and retrieval dates
// live with the authored KDL cards, not in the generated JSON.
const referencePrices = [
	["Drex", "drex-latest", 0.06, 0, 0, 0],
	["Drex", "drex-v1.5", 0.05, 0, 0, 0],
	["typesafe", "jev-preview", 0.042, 0, 0, 0],
	["typesafe", "jev-latest", 0.042, 0, 0, 0],
	["typesafe", "jev-1.14.0", 0.042, 0, 0, 0],
	["Voyage AI", "voyage-4-large", 0.12, 0, 0, 0],
	["Voyage AI", "voyage-code-4", 0.12, 0, 0, 0],
	["Voyage AI", "rerank-2.5", 0.05, 0, 0, 0],
	["cloudflare-workers-ai", "@cf/cloudflare/clef", 0.24, 0, 0, 0],
	["zai", "glm-5.2", 1.4, 4.4, 0.26, 0],
	["devin", "swe-1-6", 0.5, 2.5, 0.2, 0],
] as const;

describe("official public-reference prices", () => {
	test.each(referencePrices)(
		"resolves %s/%s through the bundled and effective rate cards",
		(provider, id, input, output, cacheRead, cacheWrite) => {
			const model = getBundledModel(provider, id);
			expect(model).toBeDefined();
			expect(getEffectiveTokenCost(model.cost, timestamp)).toMatchObject({ input, output, cacheRead, cacheWrite });
			expect(getModelPricingStatus(model)).toBe("fixed");
		},
	);

	test.each([
		["claude-sonnet-4-20250514", 3, 15, 0.3, 3.75],
		["claude-opus-4-20250514", 15, 75, 1.5, 18.75],
	] as const)(
		"retains the %s historical price without reviving retired inference",
		(id, input, output, cacheRead, cacheWrite) => {
			const seed = seedModels("anthropic").find(model => model.id === id);
			if (!seed) throw new Error(`Missing historical Anthropic price: ${id}`);
			const model = buildModel(seed);
			expect(getEffectiveTokenCost(model.cost, timestamp)).toMatchObject({ input, output, cacheRead, cacheWrite });
			expect(getBundledModel("anthropic", id)).toBeUndefined();
		},
	);

	test.each(referencePrices.filter(([, , , output]) => output === 0))(
		"keeps %s/%s output zero known",
		(provider, id, input) => {
			const model = getBundledModel(provider, id);
			const cost = getEffectiveTokenCost(model.cost, timestamp);
			expect(cost.unknown).toBeUndefined();
			expect(cost.unknownLegs ?? []).not.toContain("output");
			const wire = modelCostToWirePricing(cost, timestamp);
			expect(wire).toMatchObject({ completion: "0" });
			if (provider === "Drex" || provider === "Voyage AI") {
				expect(cost.unknownLegs).toEqual(["cacheRead", "cacheWrite"]);
				expect(wire).not.toHaveProperty("input_cache_read");
				expect(wire).not.toHaveProperty("input_cache_write");
			}
			expect(
				calculateUsageCost(
					cost,
					{ ...zero, input: 1_000_000, output: 1_000_000, totalTokens: 2_000_000, cost: { ...zero, total: 0 } },
					timestamp,
				),
			).toMatchObject({ input, output: 0, total: input });
		},
	);

	test("preserves the non-chat kinds of the reference-only custom providers", () => {
		expect(getBundledModel("Drex", "drex-latest").kind).toBe("judge");
		expect(getBundledModel("Voyage AI", "voyage-4-large").kind).toBe("embedding");
		expect(getBundledModel("Voyage AI", "voyage-code-4").kind).toBe("embedding");
		expect(getBundledModel("Voyage AI", "rerank-2.5").kind).toBe("rerank");
	});

	test("fills only unquoted SWE-1.6 prices and never the unpublished slow id", () => {
		const seed = seedModels("devin").find(model => model.id === "swe-1-6");
		if (!seed) throw new Error("Missing curated SWE-1.6 seed");
		expect(buildModel({ ...seed, cost: zero }).cost).toMatchObject({ input: 0.5, output: 2.5, cacheRead: 0.2 });
		const accountPrice = { input: 0.25, output: 1.25, cacheRead: 0.1, cacheWrite: 0 };
		expect(buildModel({ ...seed, cost: accountPrice }).cost).toEqual(accountPrice);
		expect(buildModel({ ...seed, id: "swe-1-6-slow", cost: { ...zero, unknown: true } }).cost.unknown).toBe(true);
	});

	test("keeps the OpenCode free JEV card explicitly zero rather than unknown", () => {
		const model = getBundledModel("opencode-zen", "jev-1.13-free");
		expect(getEffectiveTokenCost(model.cost, timestamp)).toEqual(zero);
		expect(modelCostToWirePricing(model.cost, timestamp)).toMatchObject({ prompt: "0", completion: "0" });
	});
});
