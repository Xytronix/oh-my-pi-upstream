import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	resolveJudgmentBatchSharp,
	resolveJudgmentQuestionsMax,
	resolveJudgmentStateTokens,
} from "@oh-my-pi/pi-catalog/compat/judgment-questions";
import type { Api } from "@oh-my-pi/pi-catalog/types";
import { spec } from "./helpers/ucatalog2";

test.each<[string, Api, string, number | undefined]>([
	// Unidentified OpenJEV judges cap at 16; razorback16/openjev wire names at 256 over the glob.
	["openjev-4b", "typesafe", "my-openjev", 16],
	["openjev-latest", "typesafe", "my-openjev", 256],
	["verdict-1.4", "typesafe", "my-openjev", 256],
	// Hosted jev: 32 on TypeSafe, OpenRouter, Command Code, and OpenCode Zen.
	["jev-latest", "typesafe", "typesafe", 32],
	["jev-1.14.0", "typesafe", "typesafe", 32],
	["jev-1.16.0", "typesafe", "typesafe", 32],
	["~typesafe/jev-latest", "openrouter-decisions", "openrouter", 32],
	["typesafe/jev-1.14", "openrouter-decisions", "openrouter", 32],
	["typesafe/jev-1.16", "openrouter-decisions", "openrouter", 32],
	["typesafe/jev", "typesafe", "commandcode", 32],
	["jev-1.13-free", "typesafe", "opencode-zen", 32],
	["gpt-6-luna-decisions", "openai-decisions", "openai", undefined],
	// GitHub Copilot's direct API, per route; scoped to the provider, so OpenAI's own row stays uncapped.
	["gpt-6-luna-decisions", "openai-decisions", "github-copilot", 256],
	["microsoft-decision-1-1", "typesafe", "github-copilot", 255],
	// ExperientalLabs Clef, Clef Flash and its gateway-qualified JEV: 32 on System One only.
	["clef-flash", "typesafe", "ExperientalLabs", 32],
	["ExperientalLabs/clef-flash", "typesafe", "bifrost", 32],
	["clef", "typesafe", "ExperientalLabs", 32],
	["ExperientalLabs/clef", "typesafe", "bifrost", 32],
	["ExperientalLabs/jev-latest", "typesafe", "bifrost", 32],
	["ExperientalLabs/clef-flash", "openrouter-decisions", "openrouter", undefined],
	// Cloudflare Clef: the Workers AI schema's 64, on Workers AI and through OpenRouter only.
	["@cf/cloudflare/clef", "workers-ai-systemone", "cloudflare-workers-ai", 64],
	["@cf/cloudflare/clef-flash", "workers-ai-systemone", "cloudflare-workers-ai", 64],
	["cloudflare/clef-flash", "openrouter-decisions", "openrouter", 64],
	["cloudflare/clef", "typesafe", "my-judge", undefined],
	["gemini-decision-1", "google-decisions", "google", 1000],
	["gemini-decision-2", "stencil-systemone", "stencil", 1000],
	["google/gemini-decision-2", "openrouter-decisions", "openrouter", 1000],
	["nimble:latest", "ollama-systemone", "my-ollama", 64],
	["subq-snap-1.3", "subq-systemone", "subq", 256],
	["subq-snap-latest", "subq-systemone", "subq", 256],
	["subq-snap-1.2", "subq-systemone", "subq", 128],
	["subq-snap-1.1", "subq-systemone", "subq", 128],
	["subq-snap-preview", "subq-systemone", "subq", 128],
])("%s via %s on %s caps at %p questions", (id, api, provider, max) => {
	expect(resolveJudgmentQuestionsMax(buildModel(spec(api, provider, id)))).toBe(max);
});

test("keys the Clef Flash cap by route identity, not expected response identity", () => {
	const judge = (id: string, expectedResponseModelId: string) => ({
		...buildModel(spec("typesafe", "bifrost", id)),
		expectedResponseModelId,
	});
	expect(resolveJudgmentQuestionsMax(judge("ExperientalLabs/clef-flash", "test-producer"))).toBe(32);
	expect(resolveJudgmentQuestionsMax(judge("test-judge", "ExperientalLabs/clef-flash"))).toBeUndefined();
});

test.each<[string, Api, string, number | undefined, number | undefined]>([
	// Hosted jev: a 64k-token state and a 32-item sharp batch on every route that serves it.
	["jev-latest", "typesafe", "typesafe", 65536, 32],
	["~typesafe/jev-latest", "openrouter-decisions", "openrouter", 65536, 32],
	["typesafe/jev-latest", "openai-decisions", "bifrost", 65536, 32],
	// Perplexity's decider: a 262k-token context, sized for whole-catalogue batches.
	["openrouter/perplexity/pplx-decider-v1.3:free", "openai-decisions", "bifrost", 262144, 128],
	// Unassigned: callers apply their own defaults.
	["gpt-6-luna-decisions", "openai-decisions", "openai", undefined, undefined],
	["clef-flash", "typesafe", "ExperientalLabs", undefined, undefined],
])("%s via %s on %s carries %p state tokens with a sharp batch of %p", (id, api, provider, tokens, sharp) => {
	const model = buildModel(spec(api, provider, id));
	expect(resolveJudgmentStateTokens(model)).toBe(tokens);
	expect(resolveJudgmentBatchSharp(model)).toBe(sharp);
});
