import { expect, test } from "bun:test";
import * as path from "node:path";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { spec, withTempDir } from "./helpers/ucatalog2";

test("authoritative capabilities preserve quoted prices and unknown-leg fallback through a failed-refresh cache merge", async () => {
	const bundled = spec("openai-completions", "custom", "future-model", {
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 7, output: 11, cacheRead: 2, cacheWrite: 5, internalReasoning: 1, perRequest: 0.1 },
		thinking: { mode: "effort", efforts: [Effort.High] },
	});
	let fail = false;
	const fetchDynamicModels = async (): Promise<ModelSpec<"openai-completions">[] | null> =>
		fail
			? null
			: [
					{
						...bundled,
						reasoning: false,
						thinking: undefined,
						input: [],
						cost: {
							input: 0,
							output: 2,
							cacheRead: 0,
							cacheWrite: 0,
							unknownLegs: ["cacheWrite"],
							perRequest: 0,
						},
					},
				];
	const base = { providerId: "custom", staticModels: [bundled], fetchDynamicModels };
	await withTempDir(async dir => {
		// Default merge behavior stays additive for discovery that omits capabilities.
		const additive = await resolveProviderModels({ ...base, cacheDbPath: path.join(dir, "additive.db") }, "online");
		expect(additive.models[0]?.reasoning).toBe(true);
		expect(additive.models[0]?.input).toEqual(["text", "image"]);

		// The failing pass merges the cached live row back over the bundled one.
		const options = {
			...base,
			cacheDbPath: path.join(dir, "authoritative.db"),
			dynamicReasoningAuthoritative: true,
			dynamicInputAuthoritative: true,
		};
		for (const failing of [false, true]) {
			fail = failing;
			const { models, stale } = await resolveProviderModels(options, "online");
			expect(stale).toBe(failing);
			expect(models[0]?.reasoning).toBe(false);
			expect(models[0]?.thinking).toBeUndefined();
			expect(models[0]?.input).toEqual([]);
			expect(models[0]?.cost).toEqual({
				input: 0,
				output: 2,
				cacheRead: 0,
				cacheWrite: 5,
				internalReasoning: 1,
				perRequest: 0,
			});
		}
	});
});
