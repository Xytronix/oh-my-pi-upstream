import { describe, expect, it } from "bun:test";
import { buildRequest } from "@oh-my-pi/pi-ai/providers/google-gemini-cli";
import type { AssistantMessage, Context, Model, Usage } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

function antigravityModel(
	id = "gemini-3-flash",
	provider: "google-antigravity" | "custom-cca" = "google-antigravity",
): Model<"google-gemini-cli"> {
	return buildModel({
		id,
		name: id,
		api: "google-gemini-cli",
		provider,
		baseUrl: "https://example.com",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens: 8192,
	});
}

const usage: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(model: string, content: AssistantMessage["content"], timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		api: "google-gemini-cli",
		provider: "google-antigravity",
		model,
		content,
		usage,
		stopReason: content.some(part => part.type === "toolCall") ? "toolUse" : "stop",
		timestamp,
	};
}

interface Payload {
	request: {
		contents: { role: string; parts: Record<string, any>[] }[];
		systemInstruction?: { parts: { text: string }[] };
		labels?: Record<string, string>;
	};
}

const send = (context: Context, model = antigravityModel()) =>
	buildRequest(model, context, "proj-123", {}, true) as unknown as Payload;

describe("google-antigravity conversation-wide model labels", () => {
	const labelsOf = (payload: Payload) => {
		const labels = payload.request.labels ?? {};
		return [labels.used_claude, labels.used_claude_conservative, labels.used_non_gemini_model];
	};

	it("labels the conversation with every model it used, not only the serving one", () => {
		const geminiOnly = send({
			messages: [
				{ role: "user", content: "hi", timestamp: 1 },
				assistant("gemini-3-flash", [{ type: "text", text: "Hello." }], 2),
				{ role: "user", content: "and now?", timestamp: 3 },
			],
		});
		expect(labelsOf(geminiOnly)).toEqual(["false", "false", "false"]);
		const afterClaude = send({
			messages: [
				{ role: "user", content: "hi", timestamp: 1 },
				assistant("claude-sonnet-4-6", [{ type: "text", text: "Sure." }], 2),
				{ role: "user", content: "and now?", timestamp: 3 },
			],
		});
		expect(labelsOf(afterClaude)).toEqual(["true", "true", "true"]);
	});
});
