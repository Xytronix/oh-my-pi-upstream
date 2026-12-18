import { describe, expect, test } from "bun:test";
import { bifrostModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverById, listFetch } from "./helpers/ucatalog2";

const discover = (rows: Record<string, unknown>[]) =>
	discoverById(
		bifrostModelManagerOptions({
			apiKey: "sk-bf-test",
			baseUrl: "http://bifrost.test:8080/v1",
			fetch: listFetch(rows).fetch,
		}),
	);
const OPUS = "anthropic/claude-opus-5-5";

describe("Bifrost discovery", () => {
	test("routes decision models to openai-decisions and drops non-chat rows", async () => {
		const models = await discover([
			{
				id: OPUS,
				context_length: 1_000_000,
				max_output_tokens: 128_000,
				architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
				supported_parameters: ["tools", "reasoning"],
				pricing: { prompt: "0.000005", completion: "0.000025" },
			},
			// Declared by the row (OpenRouter's decision roster).
			{ id: "openrouter/google/gemini-decision-1", architecture: { output_modalities: ["decisions"] } },
			// The upstream provider's bundled row is a judge.
			{ id: "openai/gpt-6-luna-decisions" },
			// Unknown upstream name: the model part is a bundled judge id.
			{ id: "custom/drex-max-v1.1" },
			// Unknown upstream name: the full id is a bundled judge id.
			{ id: "cloudflare/clef" },
			// The upstream's bundled row is a chat model, although the id is a judge on OpenRouter.
			{ id: "nanogpt/cloudflare/clef" },
			// Declared chat output wins over a bundled judge id.
			{ id: "custom/gpt-6-luna-decisions", architecture: { output_modalities: ["text"] } },
			{ id: "openai/text-embedding-3-large" },
			{ id: "openai/sora-9", architecture: { output_modalities: ["video"] } },
		]);

		expect(Object.fromEntries([...models].map(([id, model]) => [id, model.api]))).toEqual({
			[OPUS]: "openai-completions",
			"openrouter/google/gemini-decision-1": "openai-decisions",
			"openai/gpt-6-luna-decisions": "openai-decisions",
			"custom/drex-max-v1.1": "openai-decisions",
			"cloudflare/clef": "openai-decisions",
			"nanogpt/cloudflare/clef": "openai-completions",
			"custom/gpt-6-luna-decisions": "openai-completions",
		});
		expect(models.get("openai/gpt-6-luna-decisions")?.kind).toBe("judge");
		// A judge matched by its full id also takes its metadata from the bundled reference for that id.
		expect(models.get("cloudflare/clef")?.contextWindow).toBeGreaterThan(0);
		expect(models.get(OPUS)).toMatchObject({
			reasoning: true,
			supportsTools: true,
			input: ["text", "image"],
			contextWindow: 1_000_000,
			maxTokens: 128_000,
			cost: { input: 5, output: 25 },
		});
	});

	test("catalogues realtime voice rows for the live role, never as chat", async () => {
		const models = await discover([
			// Opera's voice call: audio in and out, a name of no known family.
			{ id: "Opera/opera-live", architecture: { input_modalities: ["audio"], output_modalities: ["audio"] } },
			{
				id: "gemini/gemini-4-live",
				architecture: { input_modalities: ["audio", "image", "text"], output_modalities: ["audio", "text"] },
			},
			{ id: "openai/gpt-realtime-2" },
			// The omp auth gateway declares the kind (and publishes text input only).
			{
				id: "omp-gw/xai-grok-build/grok-voice-latest",
				kind: "realtime",
				architecture: { input_modalities: ["text"] },
			},
			// Realtime transcription answers in text: no voice session.
			{
				id: "openai/gpt-realtime-whisper",
				architecture: { input_modalities: ["audio"], output_modalities: ["text"] },
			},
			// Audio chat completions stay chat.
			{
				id: "openai/gpt-audio",
				architecture: { input_modalities: ["text", "audio"], output_modalities: ["text", "audio"] },
			},
		]);

		expect(Object.fromEntries([...models].map(([id, model]) => [id, [model.kind ?? "chat", model.api]]))).toEqual({
			"Opera/opera-live": ["realtime", "openai-realtime"],
			"gemini/gemini-4-live": ["realtime", "openai-realtime"],
			"openai/gpt-realtime-2": ["realtime", "openai-realtime"],
			"omp-gw/xai-grok-build/grok-voice-latest": ["realtime", "openai-realtime"],
			"openai/gpt-audio": ["chat", "openai-completions"],
		});
	});

	test("keeps explicit zero pricing and inherits bundled rates only when pricing is absent", async () => {
		const free = await discover([{ id: OPUS, pricing: { prompt: "0", completion: "0" } }]);
		expect(free.get(OPUS)?.cost).toMatchObject({ input: 0, output: 0 });
		expect((await discover([{ id: OPUS }])).get(OPUS)?.cost.input).toBeGreaterThan(0);
	});
});
