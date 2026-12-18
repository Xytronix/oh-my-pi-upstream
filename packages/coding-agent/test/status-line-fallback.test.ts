/**
 * The status line's serving retry fallback: reported while a retry fallback
 * serves as the displayed model, never for the configured model or a model
 * the session switched to before its first answer.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeStatusLines, statusLine, statusSession } from "./helpers/session-status-line";

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

afterAll(() => {
	resetSettingsForTest();
});

afterEach(() => {
	disposeStatusLines();
});

const opus = getBundledModel("anthropic", "claude-opus-4-5");

function servingFallback(
	model: Model,
	serving: { selector: string; modelIdentity?: string; isFallback: boolean } | undefined,
) {
	const line = statusLine(
		statusSession({
			model,
			state: { messages: [], model, thinkingLevel: "high" },
			servingModel: serving,
		}),
	);
	return line.facts().servingFallback?.identity;
}

describe("status line serving retry fallback", () => {
	it("reports the displayed model while it serves as a retry fallback", () => {
		expect(
			servingFallback(opus, {
				selector: "anthropic/claude-opus-4-5:high",
				modelIdentity: "anthropic/claude-opus-4-5",
				isFallback: true,
			}),
		).toBe("anthropic/claude-opus-4-5");
	});

	it("reports nothing while the configured model serves", () => {
		expect(servingFallback(opus, { selector: "anthropic/claude-opus-4-5:high", isFallback: false })).toBeUndefined();
		expect(servingFallback(opus, undefined)).toBeUndefined();
	});

	it("drops the fallback once the displayed model is no longer the serving fallback", () => {
		// Attribution moves only when a model settles a turn: after `/model` or a primary
		// restore it still names the fallback while the session model is already the new one.
		expect(
			servingFallback(opus, {
				selector: "openai/gpt-4o-mini:high",
				modelIdentity: "openai/gpt-4o-mini",
				isFallback: true,
			}),
		).toBeUndefined();
		expect(servingFallback(opus, { selector: "openai/gpt-4o-mini:high", isFallback: true })).toBeUndefined();
	});

	it("matches a pinned aggregator fallback with its upstream", () => {
		const bundled = getBundledModel<"openai-completions">("openrouter", "z-ai/glm-4.7");
		const routed: Model<"openai-completions"> = {
			...bundled,
			compat: { ...bundled.compat, openRouterRouting: { only: ["cerebras"] } },
		};
		expect(servingFallback(routed, { selector: "openrouter/z-ai/glm-4.7@cerebras:high", isFallback: true })).toBe(
			"openrouter/z-ai/glm-4.7@cerebras",
		);
		expect(
			servingFallback(routed, { selector: "openrouter/z-ai/glm-4.7@sambanova:high", isFallback: true }),
		).toBeUndefined();
	});

	it("matches a fallback selector whose model id ends in a thinking-level word", () => {
		// A non-reasoning model gets no thinking suffix, so the selector is the bare id.
		const phi: Model = { ...opus, provider: "ollama", id: "phi3:medium", name: "phi3:medium" };
		expect(servingFallback(phi, { selector: "ollama/phi3:medium", isFallback: true })).toBe("ollama/phi3:medium");
		expect(servingFallback(phi, { selector: "ollama/phi3:medium:high", isFallback: true })).toBe(
			"ollama/phi3:medium",
		);
		expect(servingFallback(phi, { selector: "ollama/phi3", isFallback: true })).toBeUndefined();
	});
});
