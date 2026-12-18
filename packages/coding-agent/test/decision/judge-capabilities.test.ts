import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Api, JudgmentLimits, ModelSpec, Provider } from "@oh-my-pi/pi-catalog/types";
import { judgeCapabilities } from "../../src/decision/typesafe-backend";

function judge(api: Api, provider: Provider, id: string, judgmentLimits?: JudgmentLimits) {
	return buildModel({
		id,
		name: id,
		api,
		provider,
		baseUrl: "",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: null,
		maxTokens: null,
		...(judgmentLimits ? { judgmentLimits } : {}),
	} as ModelSpec<Api>);
}

test.each<[string, Api, string, number, number, number]>([
	// Hosted jev: the 32-question wire cap, a 64k-token state, a 32-item sharp batch.
	["jev-latest", "typesafe", "typesafe", 32, 65536, 32],
	// Perplexity's decider has no question cap: planned at the practical 1024.
	["openrouter/perplexity/pplx-decider-v1.3:free", "openai-decisions", "bifrost", 1024, 262144, 128],
	// An uncatalogued System One judge plans with the safest common values.
	["my-judge", "typesafe", "my-provider", 32, 65536, 32],
	// Drex relayed by Bifrost keeps Nace's 512-question cap.
	["Drex/drex-max-v1.1", "typesafe", "bifrost", 512, 65536, 32],
])("plans %s via %s against its own limits", (id, api, provider, questions, tokens, sharp) => {
	const capabilities = judgeCapabilities([judge(api, provider, id)]);
	expect(capabilities.maxQuestionsPerRequest).toBe(questions);
	expect(capabilities.maxStateTokens).toBe(tokens);
	expect(capabilities.sharpBatch).toBe(sharp);
});

test("plans a chain against the smallest limit any of its judges accepts", () => {
	const capabilities = judgeCapabilities([
		judge("openai-decisions", "bifrost", "openrouter/perplexity/pplx-decider-v1.3:free"),
		judge("typesafe", "bifrost", "Drex/drex-max-v1.1"),
		judge("typesafe", "typesafe", "jev-latest"),
	]);
	expect(capabilities.maxQuestionsPerRequest).toBe(32);
	expect(capabilities.maxStateTokens).toBe(65536);
	expect(capabilities.sharpBatch).toBe(32);
});

test("plans against the limits the model list published over the catalog's", () => {
	const published = judge("typesafe", "typesafe", "jev-latest", { questionsMax: 8 });
	const capabilities = judgeCapabilities([published]);
	expect(capabilities.maxQuestionsPerRequest).toBe(8);
	expect(capabilities.maxStateTokens).toBe(65536);
});

test("advertises no judge limits without a resolved judge", () => {
	const capabilities = judgeCapabilities([]);
	expect(capabilities.maxQuestionsPerRequest).toBeUndefined();
	expect(capabilities.maxStateTokens).toBeUndefined();
	expect(capabilities.sharpBatch).toBeUndefined();
});
