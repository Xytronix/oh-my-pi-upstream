import { describe, expect, test } from "bun:test";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { zenmuxModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverById, listFetch, restoreEnvAfterEach, spec } from "./helpers/ucatalog2";

restoreEnvAfterEach("ZENMUX_API_KEY");

const price = (value: number) => [{ value, unit: "perMTokens", currency: "USD" }];

describe("zenmux provider support", () => {
	test("routes Anthropic-owned models to anthropic-messages and the rest to openai-completions", async () => {
		const { fetch, calls } = listFetch([
			{
				id: "anthropic/claude-opus-4.6",
				owned_by: "anthropic",
				input_modalities: ["text", "image"],
				capabilities: { reasoning: true },
				pricings: {
					prompt: price(15),
					completion: price(75),
					input_cache_read: price(1.5),
					input_cache_write_1_h: price(18.75),
				},
			},
			{ id: "openai/gpt-5.2", owned_by: "openai", pricings: { prompt: price(1.25), completion: price(10) } },
		]);
		const options = zenmuxModelManagerOptions({ apiKey: "zenmux-test-key", fetch });
		expect(options.providerId).toBe("zenmux");
		const models = await discoverById(options);

		expect(calls[0]?.url).toBe("https://zenmux.ai/api/v1/models");
		expect(models.get("anthropic/claude-opus-4.6")).toMatchObject({
			api: "anthropic-messages",
			baseUrl: "https://zenmux.ai/api/anthropic",
			input: ["text", "image"],
			cost: { input: 15, cacheWrite: 18.75 },
		});
		expect(models.get("openai/gpt-5.2")).toMatchObject({
			api: "openai-completions",
			baseUrl: "https://zenmux.ai/api/v1",
			cost: { output: 10 },
		});
	});

	test("discovers models without an API key and sends no Authorization header", async () => {
		delete Bun.env.ZENMUX_API_KEY;
		const { fetch, calls } = listFetch([
			{
				id: "anthropic/claude-fable-5-free",
				owned_by: "anthropic",
				pricings: { prompt: price(0), completion: price(0) },
			},
		]);
		const models = await discoverById(zenmuxModelManagerOptions({ fetch }));
		expect(calls).toMatchObject([{ url: "https://zenmux.ai/api/v1/models", authorization: null }]);
		expect(models.get("anthropic/claude-fable-5-free")).toMatchObject({
			api: "anthropic-messages",
			baseUrl: "https://zenmux.ai/api/anthropic",
			cost: { input: 0 },
		});
	});

	test("a row that publishes no price keeps the bundled rates instead of zeroing them", async () => {
		const { fetch } = listFetch([
			{ id: "openai/o4-mini", owned_by: "openai", pricings: { input_cache_read: price(0.275) } },
		]);
		const options = zenmuxModelManagerOptions({ apiKey: "zenmux-test-key", fetch });
		const discovered = (await discoverById(options)).get("openai/o4-mini");
		expect(discovered?.cost.unknownLegs).toEqual(["input", "output", "cacheWrite"]);
		const bundled = spec("openai-completions", "zenmux", "openai/o4-mini", {
			cost: { input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 0 },
		});
		const { models } = await resolveProviderModels(
			{ ...options, modelsDev: undefined, staticModels: [bundled], cacheDbPath: ":memory:" },
			"online",
		);
		expect(models.find(model => model.id === "openai/o4-mini")?.cost).toMatchObject({
			input: 1.1,
			output: 4.4,
			cacheRead: 0.275,
		});
	});
});
