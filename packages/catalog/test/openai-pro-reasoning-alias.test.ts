import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	isDirectOpenAIResponsesDiscoveryId,
	projectDiscoveredOpenAIProReasoningAliases,
	projectOpenAIProReasoningAliases,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { Api, ModelSpec } from "@oh-my-pi/pi-catalog/types";

function spec(overrides: Partial<ModelSpec<Api>> & Pick<ModelSpec<Api>, "id" | "provider">): ModelSpec<Api> {
	return {
		name: overrides.name ?? overrides.id,
		api: "openai-responses",
		baseUrl: "https://gateway.example/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 32_000,
		...overrides,
	};
}

describe("direct OpenAI responses discovery ids", () => {
	test("accepts openai/ and bare ids that pass the responses heuristic", () => {
		for (const id of ["openai/gpt-6-luna", "gpt-6-luna", "gpt-6-sol", "gpt-6-astra", "o3", "chatgpt-4o-latest"]) {
			expect(isDirectOpenAIResponsesDiscoveryId(id)).toBe(true);
		}
	});

	test("rejects reseller routes and non-chat OpenAI surfaces", () => {
		for (const id of [
			"anthropic/claude-x",
			"openrouter/openai/gpt-6-luna",
			"Opera/gpt-6-luna",
			"OpenAI/gpt-6-luna",
			"openai/gpt-image-1",
			"openai/text-embedding-3-small",
			"whisper-1",
			"openai/",
			"",
		]) {
			expect(isDirectOpenAIResponsesDiscoveryId(id)).toBe(false);
		}
	});
});

describe("OpenAI pro reasoning aliases", () => {
	test("generator projects reviewed bases and lets a real upstream id win", () => {
		const projected = projectOpenAIProReasoningAliases([
			spec({
				id: "gpt-6-luna-pro",
				provider: "openai",
				name: "Stale",
				reasoningMode: "pro",
				requestModelId: "stale-wire",
			}),
			spec({ id: "gpt-6-luna", provider: "openai", name: "GPT-6 Luna" }),
			spec({ id: "gpt-6-sol", provider: "openai", name: "GPT-6 Sol" }),
			spec({ id: "gpt-6-sol-pro", provider: "openai", name: "Real Sol Pro" }),
			spec({ id: "gpt-5.6-luna", provider: "openai", name: "GPT-5.6 Luna" }),
			spec({ id: "gpt-6-luna", provider: "bifrost", name: "Gateway Luna" }),
		]);
		const byKey = new Map(projected.map(model => [`${model.provider}/${model.id}`, model]));

		expect(byKey.get("openai/gpt-6-luna-pro")).toMatchObject({
			name: "GPT-6 Luna Pro",
			requestModelId: "gpt-6-luna",
			reasoningMode: "pro",
		});
		expect(byKey.get("openai/gpt-6-sol-pro")).toMatchObject({
			name: "Real Sol Pro",
		});
		expect(byKey.get("openai/gpt-6-sol-pro")?.reasoningMode).toBeUndefined();
		expect(byKey.get("openai/gpt-6-sol-pro")?.requestModelId).toBeUndefined();
		expect(byKey.get("openai/gpt-5.6-luna-pro")).toMatchObject({
			name: "GPT-5.6 Luna Pro",
			requestModelId: "gpt-5.6-luna",
			reasoningMode: "pro",
		});
		expect(byKey.has("bifrost/gpt-6-luna-pro")).toBe(false);
	});

	test("discovery aliases keep the base wire id and skip an occupied id", () => {
		const projected = projectDiscoveredOpenAIProReasoningAliases([
			buildModel(spec({ id: "openai/gpt-6-luna", provider: "bifrost", name: "GPT-6 Luna" })),
			buildModel(
				spec({
					id: "gpt-6-sol",
					provider: "bifrost",
					name: "GPT-6 Sol",
					requestModelId: "wire-sol",
				}),
			),
			buildModel(spec({ id: "openrouter/openai/gpt-6-luna", provider: "bifrost", api: "openai-responses" })),
			buildModel(spec({ id: "Opera/gpt-6-luna", provider: "bifrost", api: "openai-completions" })),
			buildModel(spec({ id: "anthropic/claude-x", provider: "bifrost", api: "openai-completions" })),
			buildModel(spec({ id: "openai/gpt-6-astra", provider: "bifrost", name: "GPT-6 Astra" })),
			buildModel(
				spec({
					id: "openai/gpt-6-astra-pro",
					provider: "bifrost",
					name: "Upstream Astra Pro",
				}),
			),
			buildModel(
				spec({ id: "openai/gpt-6-luna", provider: "bifrost", api: "openai-completions", name: "Chat Luna" }),
			),
		]);
		const byId = new Map(projected.map(model => [model.id, model]));

		expect(byId.get("openai/gpt-6-luna-pro")).toMatchObject({
			name: "GPT-6 Luna Pro",
			requestModelId: "openai/gpt-6-luna",
			reasoningMode: "pro",
			api: "openai-responses",
		});
		expect(byId.get("gpt-6-sol-pro")).toMatchObject({
			name: "GPT-6 Sol Pro",
			requestModelId: "wire-sol",
			reasoningMode: "pro",
		});
		expect(byId.get("openai/gpt-6-astra-pro")).toMatchObject({ name: "Upstream Astra Pro" });
		expect(byId.get("openai/gpt-6-astra-pro")?.reasoningMode).toBeUndefined();
		expect(byId.has("openrouter/openai/gpt-6-luna-pro")).toBe(false);
		expect(byId.has("Opera/gpt-6-luna-pro")).toBe(false);
		expect(byId.has("anthropic/claude-x-pro")).toBe(false);
		// Chat-completions rows are not aliased, even when the id is direct.
		expect(projected.filter(model => model.id === "openai/gpt-6-luna-pro")).toHaveLength(1);
	});
});
