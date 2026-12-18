import { describe, expect, test } from "bun:test";
import { type Api, Effort, type Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveModelOverride, resolveModelOverrideWithAuthFallback } from "../src/config/model-resolver";
import { Settings } from "../src/config/settings";

function model(provider: string, id: string): Model<Api> {
	return buildModel({
		provider,
		id,
		name: id,
		api: "openai-completions",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
	});
}

describe("task provider routing", () => {
	test("preserves an exact nested gateway route and explicit effort despite rival namespaces", () => {
		const selected = model("bifrost", "factory/shared-model");
		const rival = model("bifrost", "factory-core/shared-model");
		const settings = Settings.isolated({ modelRoles: { task: "bifrost/factory/shared-model:high" } });
		const result = resolveModelOverride(["@task"], { getAvailable: () => [rival, selected] }, settings);
		expect(result.model?.provider).toBe("bifrost");
		expect(result.model?.id).toBe("factory/shared-model");
		expect(result.explicitThinkingLevel).toBe(true);
		expect(result.thinkingLevel).toBe(Effort.High);
	});

	test("does not reinterpret an unavailable first-party selector as a custom gateway model ID", () => {
		const shadow = model("bifrost", "anthropic/claude-sonnet-4-5");
		const result = resolveModelOverride(["anthropic/claude-sonnet-4-5:high"], { getAvailable: () => [shadow] });
		expect(result.model).toBeUndefined();
	});
	test("does not fuzzy-match a different gateway upstream namespace", () => {
		const shadow = model("bifrost", "factory-core/shared-model");
		const result = resolveModelOverride(["bifrost/factory/shared-model"], { getAvailable: () => [shadow] });
		expect(result.model).toBeUndefined();
	});
	test("tries the next requested route instead of a fuzzy gateway upstream", async () => {
		const shadow = model("bifrost", "factory-core/shared-model");
		const next = model("other-provider", "shared-model");
		const result = await resolveModelOverrideWithAuthFallback(
			["bifrost/factory/shared-model", "other-provider/shared-model"],
			undefined,
			{ getAvailable: () => [shadow, next], getApiKey: async () => "test-key" },
		);
		expect(result.model?.provider).toBe("other-provider");
		expect(result.model?.id).toBe("shared-model");
	});
	test("preserves a filtered custom provider lock from the full catalog", async () => {
		const requested = model("private-provider", "shared-model");
		const shadow = model("relay", "private-provider/shared-model");
		const result = await resolveModelOverrideWithAuthFallback(["private-provider/shared-model"], undefined, {
			getAvailable: () => [shadow],
			getAll: () => [requested, shadow],
			getApiKey: async () => "test-key",
		});
		expect(result.model).toBeUndefined();
	});
	test("uses the configured parent auth fallback after a provider-qualified model misses auth", async () => {
		const requested = model("task-provider", "shared-model");
		const parent = model("parent-provider", "shared-model");
		const result = await resolveModelOverrideWithAuthFallback(
			["task-provider/shared-model"],
			"parent-provider/shared-model",
			{
				getAvailable: () => [requested, parent],
				getApiKey: async selected => (selected.provider === parent.provider ? "test-key" : undefined),
			},
		);
		expect(result.model?.provider).toBe("parent-provider");
		expect(result.authFallbackUsed).toBe(true);
	});
	test("retains parent auth fallback for provider-qualified task role values", async () => {
		const requested = model("task-provider", "shared-model");
		const parent = model("parent-provider", "shared-model");
		const settings = Settings.isolated({ modelRoles: { task: "task-provider/shared-model" } });
		const result = await resolveModelOverrideWithAuthFallback(
			["@task"],
			"parent-provider/shared-model",
			{
				getAvailable: () => [requested, parent],
				getApiKey: async selected => (selected.provider === parent.provider ? "test-key" : undefined),
			},
			settings,
		);
		expect(result.model?.provider).toBe("parent-provider");
		expect(result.authFallbackUsed).toBe(true);
	});
});
