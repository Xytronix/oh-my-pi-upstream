import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { applyCatalogMetrics, CatalogMetricsIndex } from "@oh-my-pi/pi-catalog/identity/metrics";
import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { spec } from "./helpers/ucatalog2";

const model = (
	provider: string,
	id: string,
	metrics?: Pick<Model<Api>, "int" | "tps" | "catalogMetricSources">,
): Model<Api> => buildModel(spec("openai-completions", provider, id, metrics));

const scored = new CatalogMetricsIndex([
	model("anthropic", "claude-fable-5-1", { int: 65.7, tps: 66.2 }),
	model("anthropic", "claude-opus-4-1-20250805", { int: 50.2, tps: 40 }),
	model("anthropic", "claude-opus-4", { int: 44.1, tps: 42 }),
	model("openai", "gpt-5.6-sol", { int: 60.9, tps: 70.4 }),
	model("openai", "gpt-5.6-terra", { int: 56.6, tps: 97.7 }),
	model("openai", "gpt-5.5", { int: 56.3, tps: 79.4 }),
	model("xai", "grok-4.6", { int: 60.9, tps: 61.3 }),
]);

describe("CatalogMetricsIndex", () => {
	test.each([
		["dot-spelled revision", "github-copilot", "claude-fable-5.1", 65.7],
		["bedrock region and vendor prefixes", "amazon-bedrock", "global.anthropic.claude-fable-5-1", 65.7],
		[
			"bedrock version suffix keeps the dated snapshot",
			"amazon-bedrock",
			"us.anthropic.claude-opus-4-1-20250805-v1:0",
			50.2,
		],
		[
			"dated snapshot never strips to a sibling revision",
			"amazon-bedrock",
			"anthropic.claude-opus-4-1-20250805-v1:0",
			50.2,
		],
		["bare id inherits its sole dated snapshot", "anthropic", "claude-opus-4-1", 50.2],
		["no sibling-revision fallback", "anthropic", "claude-opus-4-5", undefined],
		["no crossing product lines sharing a revision", "openai", "gpt-5.6-luna", undefined],
		["no crossing to a pro line", "openai", "gpt-5.5-pro", undefined],
		["mantle vendor prefix with dotted revision", "bedrock-mantle", "openai.gpt-5.5", 56.3],
		["effort lane collapses to its base id", "cursor", "claude-fable-5-1-high", 65.7],
		["host name badge", "cursor", "cursor-grok-4.6", 60.9],
		["sku lane", "cursor", "gpt-5.6-sol-fast", 60.9],
		["sku lane over an effort lane", "cursor", "claude-fable-5-1-high-fast", 65.7],
		["host name badge under a sku lane", "cursor", "cursor-grok-4.6-fast", 60.9],
		["namespaced gateway id", "openrouter", "openai/gpt-5.6-terra", 56.6],
	] as const)("resolves %s", (_label, provider, id, int) => {
		expect(scored.resolve(model(provider, id))?.int).toBe(int);
	});

	test("name badge and sku lane stay scoped to the declaring host", () => {
		expect(scored.resolve(model("openrouter", "cursor-grok-4.6"))).toBeUndefined();
		expect(scored.resolve(model("openrouter", "gpt-5.6-sol-fast"))).toBeUndefined();
	});

	describe("provider aliases of a scored model", () => {
		const served = new CatalogMetricsIndex([
			model("deepinfra", "deepseek-ai/DeepSeek-V4.1-Flash-1017", { int: 32.4, tps: 159.4 }),
			model("moonshot", "kimi-k3.1-pro", { int: 46.6, tps: 41.2 }),
			model("moonshot", "kimi-k3.2-flash", { int: 42.9, tps: 108.4 }),
			// Other hosts' `deepseek-v4-flash` is still V4 Flash and must not shadow DeepSeek's own row.
			model("fireworks", "deepseek-v4-flash", { tps: 159.3 }),
			// DeepSeek's own row carries a baked speed but no Int; its logical id supplies the score.
			model("deepseek", "deepseek-v4-flash", { tps: 159.3 }),
		]);

		test.each([
			["DeepSeek's bare Flash alias", "deepseek", "deepseek-flash", 32.4],
			["DeepSeek's retired V4 Flash name", "deepseek", "deepseek-v4-flash", 32.4],
			["DeepSeek's retired V4 Flash vision preview", "deepseek", "deepseek-v4-flash-vision-exp", 32.4],
			["another host's V4 Flash", "opencode-go", "deepseek-v4-flash", undefined],
			["Verda's dash-spelled Flash 1017", "verda", "deepseek-4-1-flash-1017", 32.4],
			["Kimi Code's bare K3.1 Pro id", "kimi-code", "k3.1-pro", 46.6],
			["Kimi Code global's bare K3.1 Pro id", "kimi-code-global", "k3.1-pro", 46.6],
			["Kimi Code's bare K3.2 Flash id", "kimi-code", "k3.2-flash", 42.9],
			["Kimi Code global's bare K3.2 Flash id", "kimi-code-global", "k3.2-flash", 42.9],
			["OpenRouter's TEE lane", "openrouter", "deepseek/deepseek-v4.1-flash-1017:tee", 32.4],
			["Chutes' TEE lane", "chutes", "deepseek-ai/DeepSeek-V4.1-Flash-1017-TEE", 32.4],
			["a Vertex AI MaaS endpoint", "google-vertex", "deepseek-ai/deepseek-v4.1-flash-1017-maas", 32.4],
			["an unreviewed host's bare Flash alias", "custom", "deepseek-flash", undefined],
		] as const)("%s", (_label, provider, id, int) => {
			expect(served.resolve(model(provider, id))?.int).toBe(int);
		});

		test("rows that share an id but not a model never fill each other, in either order", () => {
			const v41 = model("deepseek", "deepseek-v4-flash", { int: 32.4 });
			const v4 = model("fireworks", "deepseek-v4-flash", { tps: 159.3 });
			for (const rows of [
				[v4, v41],
				[v41, v4],
			]) {
				const index = new CatalogMetricsIndex(rows);
				const resolved = index.resolve(model("openrouter", "deepseek/deepseek-v4-flash"));
				expect([resolved?.int, resolved?.tps]).toEqual([undefined, 159.3]);
			}
		});
	});

	test("an incompatible first canonical key falls through to wire candidates before the logical id", () => {
		const base = model("openai", "gpt-5.5", { int: 10 });
		const logical = "gpt-5.5-logical";
		const id = "gateway/gpt-5.5:cloud";
		const query = { ...base, id, identity: { ...base.identity, logicalId: logical } };
		const index = new CatalogMetricsIndex([
			{ ...base, id: "gpt-5.5-cloud", identity: { ...base.identity, thinkingVariant: true }, int: 20 },
			{ ...base, id: logical, int: 30 },
			base,
		]);
		expect(index.resolve(query)?.int).toBe(10);
		// The same wire id's expanded keys may be reused, not its identity-specific winner.
		expect(index.resolve({ ...query, identity: { ...query.identity, thinkingVariant: true } })?.int).toBe(20);
	});

	test("an unscored class can acquire a canonical match on add; unknown still matches only by exact id", () => {
		const row = model("openai", "gpt-5.5", { int: 10 });
		const query = { ...row, id: " proxy/gpt-5.5 " };
		const index = new CatalogMetricsIndex([{ ...row, id: "opaque", identity: { class: "unknown" } }]);
		expect(index.resolve(query)).toBeUndefined();
		index.add([row]);
		expect(index.resolve(query)?.int).toBe(10);
		expect(index.resolve({ ...row, id: "proxy/opaque", identity: { class: "unknown" } })).toBeUndefined();
		expect(index.resolve({ ...row, id: "opaque", identity: { class: "unknown" } })?.int).toBe(10);
	});

	test("an unknown row sharing a canonical key never absorbs or fills a classified row, in either order", () => {
		const classified = model("openai", "gpt-5.5", { int: 10 });
		const unknown = { ...model("custom", "GPT-5.5", { int: 5, tps: 50 }), identity: { class: "unknown" } };
		for (const rows of [
			[unknown, classified],
			[classified, unknown],
		]) {
			const resolved = new CatalogMetricsIndex(rows).resolve(model("openrouter", "openai/gpt-5.5"));
			expect([resolved?.int, resolved?.tps]).toEqual([10, undefined]);
		}
	});

	test("a dated snapshot fills only fields the bare id lacks, and two snapshots fill nothing", () => {
		const index = new CatalogMetricsIndex([
			model("deepseek", "deepseek-v4.1-flash", { tps: 204.3 }),
			model("deepinfra", "deepseek-ai/DeepSeek-V4.1-Flash-1017", { int: 32.4, tps: 159.4 }),
			model("openai", "gpt-5.5-0423", { int: 50 }),
			model("openai", "gpt-5.5-0813", { int: 56 }),
		]);
		expect(index.resolve(model("opencode-go", "deepseek-v4.1-flash"))).toEqual({ int: 32.4, tps: 204.3 });
		expect(index.resolve(model("openrouter", "openai/gpt-5.5"))).toBeUndefined();
		// A different revision never borrows the snapshot.
		expect(index.resolve(model("deepinfra", "deepseek-ai/DeepSeek-V4-Flash"))).toBeUndefined();
	});

	test("an explicitly dated id never inherits a different dated snapshot's metrics", () => {
		const index = new CatalogMetricsIndex([
			model("openai", "gpt-5.5-0423", { int: 50, tps: 70 }),
			model("anthropic", "claude-opus-4-1-20250805", { int: 40 }),
		]);
		expect(index.resolve(model("openai", "gpt-5.5-0813"))).toBeUndefined();
		expect(index.resolve(model("amazon-bedrock", "us.anthropic.claude-opus-4-1-20250901-v1:0"))).toBeUndefined();
		expect(index.resolve(model("amazon-bedrock", "us.anthropic.claude-opus-4-1-20250805-v1:0"))?.int).toBe(40);
		const alias = model("openai", "gpt-5.5");
		expect(index.resolve(alias)).toEqual({ int: 50, tps: 70 });
		expect(index.resolve({ ...alias, identity: { ...alias.identity, logicalId: "gpt-5.5-0813" } })).toBeUndefined();
	});

	test("exact id wins over dialect matching and merges partial rows", () => {
		const index = new CatalogMetricsIndex([
			model("a", "gpt-5.5", { int: 10 }),
			model("b", "gpt-5.5", { tps: 20 }),
			model("c", "openai/gpt-5.5", { int: 99, tps: 99 }),
		]);
		expect(index.resolve(model("d", "GPT-5.5"))).toEqual({ int: 10, tps: 20 });
	});

	test("reorders a host that spells the revision before the family", () => {
		// Cursor's `claude-4.6-opus-high` is the catalog's `claude-opus-4-6`.
		const index = new CatalogMetricsIndex([model("anthropic", "claude-opus-4-6", { int: 38.8, tps: 36.7 })]);
		expect(index.resolve(model("cursor", "claude-4.6-opus-high"))?.int).toBe(38.8);
		expect(index.resolve(model("cursor", "claude-4.6-opus-max-fast"))?.int).toBe(38.8);
		// A reorder still may not cross a revision.
		expect(index.resolve(model("cursor", "claude-4.7-opus-high"))).toBeUndefined();
	});

	test("live rows replace a frozen bundled score and keep dialect matching", () => {
		const index = new CatalogMetricsIndex([model("anthropic", "claude-opus-5", { int: 63.1, tps: 58.7 })]);
		index.addLive([{ provider: "anthropic", id: "claude-opus-5", int: 54.1, tps: 59.1 }]);
		expect(index.resolve(model("anthropic", "claude-opus-5"))?.int).toBe(54.1);
		expect(index.resolve(model("cursor", "claude-opus-5-high-fast"))?.int).toBe(54.1);
	});

	test("resolves a house id through its provider's vendor", () => {
		const index = new CatalogMetricsIndex([model("moonshot", "kimi-k3", { int: 59.7, tps: 38 })]);
		// `kimi-code/k3` and `k3-256k` are unclassifiable house ids: only the
		// provider's own vendor can vouch for them.
		expect(index.resolve(model("kimi-code", "k3"))?.int).toBe(59.7);
		expect(index.resolve(model("kimi-code", "k3-256k"))?.int).toBe(59.7);
		// A different host's unrelated house id must not borrow it.
		expect(index.resolve(model("cursor", "composer-2.5"))).toBeUndefined();
		expect(index.resolve(model("kimi-code", "kimi-for-coding"))).toBeUndefined();
	});

	test("an unclassifiable scored row still scores its vendor's house id", () => {
		const index = new CatalogMetricsIndex([model("venice", "nvidia-nemotron-3-ultra-550b-a55b", { tps: 163.7 })]);
		expect(index.resolve(model("nvidia", "nvidia/nemotron-3-ultra-550b-a55b"))?.tps).toBe(163.7);
		expect(index.resolve(model("openrouter", "nvidia/nemotron-3-ultra-550b-a55b"))).toBeUndefined();
	});

	test("a live score for the alias re-scores the pinned snapshot too", () => {
		const index = new CatalogMetricsIndex([
			model("anthropic", "claude-opus-4-5", { int: 35.6 }),
			model("anthropic", "claude-opus-4-5-20251101", { int: 35.6 }),
		]);
		index.addLive([{ provider: "anthropic", id: "claude-opus-4-5", int: 27.6 }]);
		// The snapshot's own frozen row must not short-circuit its alias's live score.
		expect(index.resolve(model("anthropic", "claude-opus-4-5-20251101"))?.int).toBe(27.6);
	});
});

describe("applyCatalogMetrics", () => {
	test("fills only unscored models and preserves array identity when nothing changes", () => {
		const already = model("openai", "gpt-5.5", { int: 1, tps: 2 });
		const unknown = model("ollama", "lfm2.5:2.6b");
		const untouched = [already, unknown];
		expect(applyCatalogMetrics(untouched, scored)).toBe(untouched);

		const filled = applyCatalogMetrics([already, model("openai-codex", "gpt-5.6-terra")], scored);
		expect(filled[0]).toBe(already);
		expect(filled[1].int).toBe(56.6);
		expect(filled[1].tps).toBe(97.7);
	});

	test("a live score overwrites a model's own stale score", () => {
		const stale = model("anthropic", "claude-opus-5", { int: 63.1, tps: 58.7 });
		const index = new CatalogMetricsIndex([stale]);
		index.addLive([{ provider: "anthropic", id: "claude-opus-5", int: 54.1 }]);
		const [rescored] = applyCatalogMetrics([stale], index);
		expect(rescored.int).toBe(54.1);
		// Only the re-scored field moves; the live row published no speed.
		expect(rescored.tps).toBe(58.7);
	});

	test("attaches field-specific provenance even when the published number did not change", () => {
		const unchanged = model("anthropic", "claude-opus-5", { int: 54.1, tps: 59.1 });
		const index = new CatalogMetricsIndex([unchanged]);
		const source = { source: "artificial-analysis", metric: "coding", intelligenceIndexVersion: 4.3 } as const;
		index.addLive([{ provider: "anthropic", id: "claude-opus-5", int: 54.1, catalogMetricSources: { int: source } }]);
		const [attributed] = applyCatalogMetrics([unchanged], index);
		expect(attributed.int).toBe(54.1);
		expect(attributed.tps).toBe(59.1);
		expect(attributed.catalogMetricSources?.int).toEqual(source);
		expect(attributed.catalogMetricSources?.tps).toBeUndefined();
		expect(applyCatalogMetrics([attributed], index)[0]).toBe(attributed);
	});

	test("does not replace unmeasured live fields with scores from an older vintage", () => {
		const stale = model("anthropic", "claude-opus-5", { int: 63.1, tps: 58.7 });
		const index = new CatalogMetricsIndex([stale]);
		index.addLive([
			{
				provider: "anthropic",
				id: "claude-opus-5",
				catalogMetricSources: {
					int: { source: "artificial-analysis", metric: "intelligence", intelligenceIndexVersion: 4.3 },
					tps: { source: "artificial-analysis", metric: "output-speed", intelligenceIndexVersion: 4.3 },
				},
			},
		]);
		const [unmeasured] = applyCatalogMetrics([stale], index);
		expect(unmeasured.int).toBeUndefined();
		expect(unmeasured.tps).toBeUndefined();
	});

	test("does not inherit Artificial Analysis attribution for a gateway's unrelated replacement score", () => {
		const attributed = model("anthropic", "claude-opus-5", {
			int: 54.1,
			catalogMetricSources: {
				int: { source: "artificial-analysis", metric: "intelligence", intelligenceIndexVersion: 4.3 },
			},
		});
		const index = new CatalogMetricsIndex();
		index.addLive([{ provider: "anthropic", id: "claude-opus-5", int: 70 }]);
		const [replacement] = applyCatalogMetrics([attributed], index);
		expect(replacement.int).toBe(70);
		expect(replacement.catalogMetricSources?.int).toBeUndefined();
	});
});
