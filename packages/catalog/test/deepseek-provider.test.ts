import { expect, test } from "bun:test";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { getOAuthProviders } from "@oh-my-pi/pi-ai/registry/oauth";
import { MODELS_DEV_PROVIDER_DESCRIPTORS } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { OpenAICompat } from "@oh-my-pi/pi-catalog/types";
import { restoreEnvAfterEach } from "./helpers/ucatalog2";

restoreEnvAfterEach("DEEPSEEK_API_KEY");

test("registers DeepSeek as an API-key login provider resolving DEEPSEEK_API_KEY", () => {
	expect(getOAuthProviders().find(item => item.id === "deepseek")).toMatchObject({
		name: "DeepSeek",
		available: true,
	});
	Bun.env.DEEPSEEK_API_KEY = "deepseek-test-key";
	expect(getEnvApiKey("deepseek")).toBe("deepseek-test-key");
});

test("models.dev mapping descriptor uses api.deepseek.com and forces reasoning_content + no tool_choice", () => {
	const descriptor = MODELS_DEV_PROVIDER_DESCRIPTORS.find(d => d.providerId === "deepseek");
	expect(descriptor).toMatchObject({
		modelsDevKey: "deepseek",
		api: "openai-completions",
		baseUrl: "https://api.deepseek.com",
	});
	// DeepSeek V4 supports thinking-mode tool calls only with no explicit `tool_choice`,
	// max_tokens, and reasoning_content replay.
	const compat =
		descriptor?.api === "openai-completions" ? (descriptor.compat as OpenAICompat | undefined) : undefined;
	expect(compat).toMatchObject({
		supportsDeveloperRole: false,
		supportsReasoningEffort: true,
		supportsToolChoice: false,
		maxTokensField: "max_tokens",
		requiresReasoningContentForToolCalls: true,
		requiresAssistantContentForToolCalls: true,
		reasoningContentField: "reasoning_content",
		extraBody: { thinking: { type: "enabled" } },
	});
});
