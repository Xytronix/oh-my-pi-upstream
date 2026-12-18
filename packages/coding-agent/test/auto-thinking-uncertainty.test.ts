import { afterEach, expect, it, vi } from "bun:test";
import { Effort, type ChoiceAnswer } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { classifyDifficulty } from "../src/auto-thinking/classifier";
import type { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { asGlobalFetch } from "./helpers/fetch-mock";

afterEach(() => vi.restoreAllMocks());
const levels = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max];
const model = buildModel({
	id: "effort-fixture",
	name: "Fixture",
	provider: "fixture",
	api: "openai-completions",
	baseUrl: "https://fixture.invalid",
	reasoning: true,
	thinking: { mode: "effort", efforts: levels },
	input: ["text"],
	contextWindow: 32000,
	maxTokens: 8192,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});
async function classify(probabilities: number[], choice: string, confidence = 0.3) {
	const settings = Settings.isolated({
		"providers.autoThinkingMaxEffort": "max",
		modelRoles: { judge: "typesafe/jev-latest" },
	});
	const registry = {
		authStorage: {
			credentials: { list: () => [{ id: 1 }] },
			keys: { source: () => ({ kind: "api_key" }), resolver: () => "fixture" },
		},
		getAvailable: () => [getBundledModel("typesafe", "jev-latest")!],
		getApiKey: async () => "fixture",
		resolver: () => "fixture",
		resolveModelHeaders: async () => undefined,
	} as unknown as ModelRegistry;
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async () =>
			Response.json({
				model: "jev-1.13.0",
				answers: {
					level: {
						type: "choice",
						choice,
						confidence,
						probabilities: Object.fromEntries(levels.map((l, i) => [l, probabilities[i]])),
					} satisfies ChoiceAnswer<string>,
				},
				usage: { input_tokens: 10, output_tokens: 1 },
			}),
		),
	);
	return classifyDifficulty("Investigate the retry behavior", { settings, registry, model });
}
it("uses the lower adjacent effort only for a concentrated native near-tie", async () => {
	expect(await classify([0.02, 0.03, 0.43, 0.45, 0.07], "xhigh")).toBe(Effort.High);
});
it("uncertain max versus xhigh does not automatically consume maximum effort", async () => {
	expect(await classify([0, 0.02, 0.02, 0.47, 0.49], "max")).toBe(Effort.XHigh);
});
it("broad uncertainty does not imply the task is easy", async () => {
	expect(await classify([0.05, 0.2, 0.25, 0.3, 0.2], "xhigh")).toBe(Effort.XHigh);
});
it("does not jump downward across non-adjacent efforts", async () => {
	expect(await classify([0.44, 0.02, 0.02, 0.46, 0.06], "xhigh")).toBe(Effort.XHigh);
});
it("a confident answer remains unchanged", async () => {
	expect(await classify([0.02, 0.03, 0.43, 0.45, 0.07], "xhigh", 0.72)).toBe(Effort.XHigh);
});
it("invalid native distributions do not select an effort", async () => {
	expect(await classify([-0.1, 0.01, 0.4, 0.5, 0.19], "xhigh")).toBeUndefined();
});
