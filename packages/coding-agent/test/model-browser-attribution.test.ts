import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { applyCatalogMetrics, CatalogMetricsIndex } from "@oh-my-pi/pi-catalog/identity/metrics";
import type { CatalogMetricSources, Model } from "@oh-my-pi/pi-catalog/types";
import type { JSXNode, UiNode } from "@oh-my-pi/pi-tui";
import type { TspSpan, TspText } from "@oh-my-pi/pi-wire";
import type { ModelBrowserItem, ModelBrowserSource } from "../src/modes/view-model/overlays/model-browser";
import { modelPreview } from "../src/ui/overlays/pickers/model-browser";
import { ModelBrowserState } from "../src/ui/overlays/pickers/model-browser-state";

const AA_URL = "https://artificialanalysis.ai/";

const settings: ModelBrowserSource = {
	revision: 0,
	defaultThinkingLevel: "high",
	modelProviderOrder: [],
	knownRoleIds: [],
	mruOrder: [],
	modelPerf: new Map(),
	getModelRole: () => undefined,
	getRoleInfo: role => ({ name: role, section: "chat", hidden: false, accepts: () => true }),
	defaultRoleChain: () => [],
	resolveRoleValue: () => ({ model: undefined, explicitThinkingLevel: false }),
};

const sources: CatalogMetricSources = {
	int: { source: "artificial-analysis", metric: "coding", intelligenceIndexVersion: 4.3 },
	tps: { source: "artificial-analysis", metric: "output-speed", intelligenceIndexVersion: 4.3 },
};

function item(metrics: Pick<Model, "int" | "tps" | "catalogMetricSources">): ModelBrowserItem {
	const model = buildModel({
		id: "claude-opus-5",
		name: "Claude Opus",
		provider: "anthropic",
		api: "openai-completions",
		baseUrl: "https://example.test/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8192,
		...metrics,
	});
	return { provider: model.provider, id: model.id, selector: `${model.provider}/${model.id}`, model };
}

function textSpans(text: TspText | undefined): TspSpan[] {
	if (text === undefined) return [];
	return typeof text === "string" ? [{ t: text }] : [...text];
}

/** Visible text spans, links included, of the preview tree the model hub and picker sheets render. */
function previewSpans(nodes: JSXNode): TspSpan[] {
	const spans: TspSpan[] = [];
	const visit = (node: JSXNode): void => {
		if (Array.isArray(node)) {
			for (const child of node) visit(child);
			return;
		}
		if (!node || typeof node !== "object") return;
		const ui = node as UiNode;
		const props = ui.props() as { spans?: TspSpan[]; text?: string; items?: { k: TspText; v: TspText }[] };
		if (ui.kind === "text") spans.push(...(props.spans ?? textSpans(props.text)));
		if (ui.kind === "kv")
			for (const entry of props.items ?? []) spans.push(...textSpans(entry.k), ...textSpans(entry.v));
		for (const child of ui.children()) visit(child);
	};
	visit(nodes);
	return spans;
}

function preview(browser: ModelBrowserState, entry: ModelBrowserItem, mode: "full" | "compact"): TspSpan[] {
	return previewSpans(modelPreview(browser, entry, mode, undefined));
}

describe("model browser benchmark attribution", () => {
	test.each(["full", "compact"] as const)("shows a safe source link for a live %s preview", mode => {
		const bundled = item({ int: 47.3, tps: 59.1 });
		const index = new CatalogMetricsIndex([bundled.model]);
		index.addLive([
			{
				provider: bundled.provider,
				id: bundled.id,
				int: 47.3,
				tps: 59.1,
				catalogMetricSources: sources,
			},
		]);
		const [model] = applyCatalogMetrics([bundled.model], index);
		const browser = new ModelBrowserState(settings);
		const spans = preview(browser, { ...bundled, model: model! }, mode);
		const links = spans.filter(span => span.href !== undefined);
		expect(links).toHaveLength(1);
		expect(links[0]?.href).toBe(AA_URL);
		expect(spans.map(span => span.t).join("")).toContain("4.3");
	});

	test("does not attribute a gateway's unrelated score", () => {
		const browser = new ModelBrowserState(settings);
		const unrelated = item({ int: 47.3, tps: 59.1 });
		expect(preview(browser, unrelated, "full").some(span => span.href !== undefined)).toBe(false);
		expect(browser.pickerItems([unrelated]).items[0]?.facts?.int).toBe("47");
	});

	test("does not credit local performance to the catalog's speed source", () => {
		const browser = new ModelBrowserState(settings);
		const speedOnly = item({ tps: 59.1, catalogMetricSources: { tps: sources.tps } });
		browser.setPerfStats(new Map([[speedOnly.selector, { tps: 200, samples: 2, ttftMs: 100 }]]));
		expect(preview(browser, speedOnly, "full").some(span => span.href !== undefined)).toBe(false);
		browser.setPerfStats(new Map());
		expect(preview(browser, speedOnly, "full").filter(span => span.href === AA_URL)).toHaveLength(1);
	});

	test("does not display attribution for unmeasured fields", () => {
		const browser = new ModelBrowserState(settings);
		const unmeasured = item({ int: null, tps: null, catalogMetricSources: sources });
		expect(preview(browser, unmeasured, "full").some(span => span.href !== undefined)).toBe(false);
		expect(browser.pickerItems([unmeasured]).items[0]?.facts?.int).toBeUndefined();
	});

	test("links marked score cells without marking unrelated score cells", () => {
		const browser = new ModelBrowserState(settings);
		const attributed = item({ int: 47.3, catalogMetricSources: { int: sources.int } });
		const intelligence = browser.pickerItems([attributed]).items[0]?.facts?.int;
		expect(Array.isArray(intelligence)).toBe(true);
		if (!Array.isArray(intelligence)) throw new Error("expected styled benchmark score");
		expect((intelligence as TspSpan[]).filter(span => span.href === AA_URL)).toHaveLength(1);
	});

	test("names a coding-index score Coding in the preview", () => {
		const browser = new ModelBrowserState(settings);
		const coding = item({ int: 47.3, catalogMetricSources: { int: sources.int } });
		const text = preview(browser, coding, "full")
			.map(span => span.t)
			.join("|");
		expect(text).toContain("Coding|47");
		expect(text).not.toContain("Intelligence|");
	});
});
