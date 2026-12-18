import { describe, expect, it } from "bun:test";
import { attributeSubagentError, PROVIDER_POLICY_DENIAL_NOTE } from "@oh-my-pi/pi-coding-agent/task/error-attribution";

const POLICY_TEXT =
	"Codex error event: Invalid prompt: your prompt was flagged as potentially violating our usage policy. Please try again with a different prompt.";

describe("attributeSubagentError", () => {
	it.each([
		// Misrouted subagent failures name their transport.
		[
			"Connect error invalid_argument: Error",
			{ provider: "cursor", model: "cursor/default" },
			"[cursor/cursor/default] Connect error invalid_argument: Error",
		],
		[
			undefined,
			{ provider: "anthropic", model: "claude-sonnet-4-5" },
			"[anthropic/claude-sonnet-4-5] Subagent failed",
		],
		["   ", undefined, "Subagent failed"],
		// The provider's original text is preserved verbatim.
		["  first line\nsecond line  ", undefined, "  first line\nsecond line  "],
		["boom", undefined, "boom"],
		["boom", {}, "boom"],
		// No prefix when the message already names the provider.
		[
			"Cursor stream ended before turnEnded",
			{ provider: "cursor", model: "gpt-5" },
			"Cursor stream ended before turnEnded",
		],
		["boom", { model: "gpt-5" }, "[gpt-5] boom"],
		["boom", { provider: "openai" }, "[openai] boom"],
	])("%p with %p → %p", (message, identity, expected) => {
		expect(attributeSubagentError(message, identity)).toBe(expected);
	});
	it.each([
		{
			label: "a stamped denial",
			message: "Request was rejected upstream",
			source: {
				provider: "openai-codex",
				model: "gpt-5.5",
				stopReason: "error",
				stopDetails: { type: "refusal", category: "provider_policy" },
			},
			denied: true,
		},
		{
			label: "an unstamped Codex denial envelope",
			message: POLICY_TEXT,
			source: { provider: "openai-codex", model: "gpt-5.5", stopReason: "error" },
			denied: true,
		},
		{
			label: "a classifier refusal of another category",
			message: "Refusal (cyber): Classifier declined.",
			source: {
				provider: "anthropic",
				model: "claude",
				stopReason: "error",
				stopDetails: { type: "refusal", category: "cyber" },
			},
			denied: false,
		},
		{
			label: "a transient 502",
			message: "502 Bad Gateway",
			source: { provider: "openai-codex", model: "gpt-5.5", stopReason: "error" },
			denied: false,
		},
	] as const)("marks $label final only when the provider denied the prompt", ({ message, source, denied }) => {
		const text = attributeSubagentError(message, source);
		expect(text.endsWith(PROVIDER_POLICY_DENIAL_NOTE)).toBe(denied);
		expect(text).toContain(message);
	});
});
