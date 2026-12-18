import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { inheritSnapshotThinking } from "@oh-my-pi/pi-catalog/models";
import type { Api, Model } from "@oh-my-pi/pi-catalog/types";

function snapshotModels(): Map<string, Model<Api>> {
	// These historical rows need not remain in the live bundle. Reproduce the
	// stale metadata that the registry repairs instead of depending on discovery.
	const models = new Map<string, Model<Api>>();
	for (const [snapshotId, aliasId, input] of [
		["claude-opus-4-20250514", "claude-opus-4-0", 15],
		["claude-opus-4-1-20250805", "claude-opus-4-1", 15],
		["claude-sonnet-4-20250514", "claude-sonnet-4-0", 3],
		["claude-3-5-sonnet-20240620", undefined, 3],
	] as const) {
		for (const id of aliasId === undefined ? [snapshotId] : [snapshotId, aliasId]) {
			const model = buildModel({
				id,
				name: id,
				api: "anthropic-messages",
				provider: "anthropic",
				baseUrl: "https://api.anthropic.com",
				reasoning: aliasId !== undefined,
				input: ["text", "image"],
				cost: { input, output: input * 5, cacheRead: input * 0.1, cacheWrite: input * 1.25 },
				contextWindow: 200_000,
				maxTokens: 32_000,
			});
			if (id === snapshotId) {
				model.reasoning = false;
				delete model.thinking;
			}
			models.set(id, model);
		}
	}
	inheritSnapshotThinking(models);
	return models;
}

describe("pinned snapshot rows inherit their rolling alias's thinking policy", () => {
	test.each(["claude-opus-4-20250514", "claude-opus-4-1-20250805", "claude-sonnet-4-20250514"])(
		"%s thinks like its alias",
		id => {
			const snapshot = snapshotModels().get(id)!;
			expect(snapshot.reasoning).toBe(true);
			expect(snapshot.thinking?.efforts.length).toBeGreaterThan(0);
		},
	);

	test("a snapshot with no thinking sibling stays non-reasoning", () => {
		// Sonnet 3.5 genuinely has no extended thinking; nothing may upgrade it.
		const sonnet35 = snapshotModels().get("claude-3-5-sonnet-20240620")!;
		expect(sonnet35.reasoning).toBe(false);
		expect(sonnet35.thinking).toBeUndefined();
	});

	test.each([
		["aimlapi", "deepseek/deepseek-chat-v3-0324", "deepseek/deepseek-chat-v3.1"],
		["coreweave", "Qwen/Qwen3-235B-A22B-Instruct-2507", "Qwen/Qwen3-235B-A22B-Thinking-2507"],
		["nanogpt", "Qwen/Qwen3-235B-A22B-Instruct-2507", "Qwen/Qwen3-235B-A22B-Thinking-2507"],
	])("does not infer thinking from an incomplete %s lineage", (provider, snapshotId, siblingId) => {
		const models = new Map<string, Model<Api>>();
		for (const id of [snapshotId, siblingId]) {
			const model = buildModel({
				id,
				name: id,
				api: "openai-completions",
				provider,
				baseUrl: "https://example.test/v1",
				reasoning: id === siblingId,
				input: ["text"],
				cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 200_000,
				maxTokens: 32_000,
			});
			if (id === snapshotId) {
				model.reasoning = false;
				delete model.thinking;
			}
			models.set(id, model);
		}
		expect(models.get(siblingId)?.thinking).toBeDefined();
		inheritSnapshotThinking(models);
		expect(models.get(snapshotId)?.reasoning).toBe(false);
		expect(models.get(snapshotId)?.thinking).toBeUndefined();
	});

	test("the rolling alias keeps its own policy", () => {
		const models = snapshotModels();
		const alias = models.get("claude-opus-4-0")!;
		const snapshot = models.get("claude-opus-4-20250514")!;
		expect(snapshot.thinking).toEqual(alias.thinking);
	});
});
