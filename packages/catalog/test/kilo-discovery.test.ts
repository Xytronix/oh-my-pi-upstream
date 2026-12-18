import { expect, it } from "bun:test";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { kiloModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverById, listFetch, spec } from "./helpers/ucatalog2";

it("prices rows from the gateway's per-token pricing and leaves router-priced rows unpriced", async () => {
	const { fetch } = listFetch([
		{
			id: "google/gemini-4-argon",
			pricing: {
				prompt: "0.000002000000",
				completion: "0.000010000000",
				input_cache_read: "0.000000100000",
				input_cache_write: "0.000000187500",
				discount: 0,
				request: "0.25",
			},
		},
		// Routers publish `-1`: no fixed rate, so the manager falls back to its reference sources.
		{ id: "kilo-auto/efficient", pricing: { prompt: "-1", completion: "-1" } },
		{ id: "kilo-auto/unpriced" },
		{ id: "kilo/free", pricing: { prompt: "0", completion: "0", input_cache_read: "0", input_cache_write: "0" } },
	]);
	const models = await discoverById(kiloModelManagerOptions({ fetch }));
	const argon = models.get("google/gemini-4-argon")!.cost;
	expect(argon.input).toBeCloseTo(2, 10);
	expect(argon.output).toBeCloseTo(10, 10);
	expect(argon.cacheRead).toBeCloseTo(0.1, 10);
	expect(argon.cacheWrite).toBeCloseTo(0.1875, 10);
	expect(argon.perRequest).toBe(0.25);
	expect(models.get("kilo-auto/efficient")?.cost).toEqual({
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		unknown: true,
	});
	expect(models.get("kilo-auto/unpriced")?.cost.unknown).toBe(true);
	expect(models.get("kilo/free")?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
});

it("retains reference prices only for unquoted dynamic legs, including router sentinels", async () => {
	const ids = ["gateway-omitted-cache", "gateway-zero-cache", "gateway-router", "gateway-absent"] as const;
	const staticModels = ids.map(id =>
		spec("openai-completions", "kilo", id, {
			baseUrl: "https://api.kilo.ai/api/gateway",
			contextWindow: 128_000,
			maxTokens: 8_192,
			cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
		}),
	);
	const { fetch } = listFetch([
		{ id: ids[0], pricing: { prompt: "0", completion: "0.000005" } },
		{
			id: ids[1],
			pricing: { prompt: "0.000002", completion: "0.000006", input_cache_read: "0", input_cache_write: "0" },
		},
		{ id: ids[2], pricing: { prompt: "-1", completion: "-1" } },
		{ id: ids[3] },
	]);
	const { models } = await resolveProviderModels(
		{ ...kiloModelManagerOptions({ fetch }), staticModels, cacheDbPath: ":memory:" },
		"online",
	);
	const byId = new Map(models.map(model => [model.id, model]));
	expect(byId.get(ids[0])?.cost).toEqual({ input: 0, output: 5, cacheRead: 3, cacheWrite: 4 });
	expect(byId.get(ids[1])?.cost).toEqual({ input: 2, output: 6, cacheRead: 0, cacheWrite: 0 });
	for (const id of ids.slice(2)) {
		expect(byId.get(id)?.cost).toEqual({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4 });
	}
});
