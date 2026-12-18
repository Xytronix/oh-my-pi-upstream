import { describe, expect, it } from "bun:test";
import { Effort } from "@oh-my-pi/pi-ai";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { inspectPayload, userContext } from "./helpers/uai9";

interface CapturedPayload {
	reasoning?: { effort?: string; enabled?: boolean };
	reasoning_effort?: string;
}

type RouteApi = "openai-completions" | "openrouter";

const context = userContext("hello");

async function capturePayload(model: Model<RouteApi>, options: SimpleStreamOptions) {
	const { payload } = await inspectPayload<CapturedPayload>(observer =>
		streamSimple(model, context, { ...options, ...observer, apiKey: "test-key" }),
	);
	return payload;
}

// Moonshot's native K2.7 Code route supports omission when reasoning is disabled.
const chatCompletions = getBundledModel<"openai-completions">("moonshot", "kimi-k2.7-code");
const openRouter = getBundledModel<"openrouter">("openrouter", "openai/gpt-5.1");

describe("OpenAI-compatible route reasoning disablement", () => {
	it("drops reasoning effort on a forced-off chat-completions request", async () => {
		const active = await capturePayload(chatCompletions, { reasoning: Effort.Medium });
		expect(active.reasoning_effort).toBe(Effort.Medium);

		const forcedOff = await capturePayload(chatCompletions, { reasoning: Effort.Medium, forceReasoningOff: true });
		expect(forcedOff.reasoning_effort).toBeUndefined();
	});

	it("sends effort none for a forced-off OpenRouter responses request", async () => {
		const active = await capturePayload(openRouter, { reasoning: Effort.Medium });
		expect(active.reasoning?.effort).toBe(Effort.Medium);

		const forcedOff = await capturePayload(openRouter, { reasoning: Effort.Medium, forceReasoningOff: true });
		expect(forcedOff.reasoning).toEqual({ effort: "none" });
	});
});
