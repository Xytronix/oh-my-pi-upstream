import { describe, expect, it } from "bun:test";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { calculateUsageCost } from "@oh-my-pi/pi-catalog/models";
import { nanoGptModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { Usage } from "@oh-my-pi/pi-catalog/types";
import { modelCostToWirePricing } from "@oh-my-pi/pi-catalog/wire/models-list";
import { discoverById, listFetch } from "./helpers/ucatalog2";

const PER_M = { currency: "USD", unit: "per_million_tokens" };
const UNREFERENCED = "nimbz/gemma-4-giftige-blume-31b-v2";

async function discover(data: unknown[]) {
	const { fetch, calls } = listFetch(data);
	const models = await discoverById(
		nanoGptModelManagerOptions({ apiKey: "nano-key", baseUrl: "https://nano-gpt.com/api/v1", fetch }),
	);
	expect(calls.map(call => [call.url, call.init?.method, call.init?.headers])).toEqual([
		[
			"https://nano-gpt.com/api/v1/models?detailed=true",
			"GET",
			{ Accept: "application/json", Authorization: "Bearer nano-key" },
		],
	]);
	return models;
}

describe("nanogpt model limits mapping", () => {
	it("prefers OpenAI bundled metadata over Copilot metadata for gpt-5.4-mini", async () => {
		const models = await discover([{ id: "gpt-5.4-mini", context_length: 400_000, max_completion_tokens: 128_000 }]);
		const model = models.get("gpt-5.4-mini");
		expect(model).toMatchObject({
			api: "openai-completions",
			provider: "nanogpt",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 0.75, output: 4.5, cacheRead: 0.075, cacheWrite: 0 },
			thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh] },
		});
		expect(model?.premiumMultiplier).toBeUndefined();
	});

	it("prices and sizes rows from the detailed roster over the bundled reference", async () => {
		const models = await discover([
			{
				id: "google/gemini-4-argon",
				pricing: {
					prompt: 2,
					completion: 10,
					cacheReadInputPer1kTokens: 0.0001,
					cacheWriteInputPer1kTokens: 0.0001875,
					...PER_M,
				},
			},
			// Bundled at $0.75/$4.50: the live card and limits win; the omitted cache-read leg keeps the reference rate.
			{
				id: "gpt-5.4-mini",
				context_length: 300_000,
				max_output_tokens: 64_000,
				pricing: { prompt: 0.8, completion: 4.8, ...PER_M },
			},
			// Not bundled: the live name and limits are all there is.
			{ id: "nimbz/gemma-4-31b-v2", name: "Gemma 4 V2 31B", context_length: 65_536, max_output_tokens: 8_192 },
			// No bundled or global reference: every cache quote must survive on its own.
			{
				id: UNREFERENCED,
				pricing: {
					prompt: 2,
					completion: 10,
					cacheReadInputPer1kTokens: 0.0001,
					cacheWriteInputPer1kTokens: 0.0001875,
					...PER_M,
				},
			},
		]);
		const argon = models.get("google/gemini-4-argon")!.cost;
		expect([argon.input, argon.output]).toEqual([2, 10]);
		expect(argon.cacheRead).toBeCloseTo(0.1, 10);
		expect(argon.cacheWrite).toBeCloseTo(0.1875, 10);
		expect(models.get("gpt-5.4-mini")).toMatchObject({
			cost: { input: 0.8, output: 4.8, cacheRead: 0.075, cacheWrite: 0 },
			contextWindow: 300_000,
			maxTokens: 64_000,
		});
		expect(models.get("nimbz/gemma-4-31b-v2")).toMatchObject({
			name: "Gemma 4 V2 31B",
			contextWindow: 65_536,
			maxTokens: 8_192,
		});

		const resolved = await resolveProviderModels(
			{
				providerId: "nanogpt",
				staticModels: [],
				cacheDbPath: ":memory:",
				fetchDynamicModels: async () => [...models.values()],
			},
			"online",
		);
		const unreferenced = resolved.models.find(model => model.id === UNREFERENCED)!;
		expect(unreferenced.cost.unknown).toBeUndefined();
		expect(unreferenced.cost.unknownLegs).toBeUndefined();
		const usage: Usage = {
			input: 0,
			output: 0,
			cacheRead: 1_000_000,
			cacheWrite: 1_000_000,
			totalTokens: 2_000_000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const billed = calculateUsageCost(unreferenced.cost, usage);
		expect(billed.cacheRead).toBeCloseTo(0.1, 12);
		expect(billed.cacheWrite).toBeCloseTo(0.1875, 12);
		expect(modelCostToWirePricing(unreferenced.cost, Date.now())).toMatchObject({
			prompt: "0.000002",
			completion: "0.00001",
			input_cache_read: "0.0000001",
			input_cache_write: "0.0000001875",
		});
	});

	it.each([
		["omitted", undefined, 0.075],
		["invalid", -1, 0.075],
		["zero", 0, 0],
	] as const)(
		"treats %s cache pricing distinctly while published zero base legs beat the reference",
		async (_label, cacheRead, expected) => {
			const models = await discover([
				{
					id: "gpt-5.4-mini",
					pricing: { prompt: 0, completion: 0, cacheReadInputPer1kTokens: cacheRead, ...PER_M },
				},
			]);
			expect(models.get("gpt-5.4-mini")?.cost).toEqual({ input: 0, output: 0, cacheRead: expected, cacheWrite: 0 });
		},
	);

	it.each([
		["omitted", undefined],
		["invalid", -1],
		["zero", 0],
	] as const)("keeps %s unreferenced cache legs honest in canonical exports", async (label, cacheRead) => {
		const models = await discover([
			{
				id: UNREFERENCED,
				pricing: {
					prompt: 2,
					completion: 10,
					cacheReadInputPer1kTokens: cacheRead,
					cacheWriteInputPer1kTokens: 0.0001875,
					...PER_M,
				},
			},
		]);
		const model = models.get(UNREFERENCED)!;
		expect(model.cost.unknownLegs).toEqual(label === "zero" ? undefined : ["cacheRead"]);
		const pricing = modelCostToWirePricing(model.cost, Date.now());
		expect(pricing?.input_cache_read).toBe(label === "zero" ? "0" : undefined);
		expect(pricing?.input_cache_write).toBe("0.0000001875");
	});
});
