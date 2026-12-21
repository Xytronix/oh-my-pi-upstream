/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, test } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { createRoot, resolveChildren, untrack, type UiNode } from "@oh-my-pi/pi-tui";
import type { TspPickerItem } from "@oh-my-pi/pi-wire";
import type { ModelPolicy } from "../../../../src/config/model-policy";
import type { ModelHubRegistry, ModelHubSource } from "../../../../src/modes/view-model/overlays/model-hub";
import { ModelHub } from "../../../../src/ui/overlays/pickers/model-hub";

const mk = (id: string, provider: string): Model =>
	buildModel({
		id,
		name: id,
		api: "ollama-chat",
		provider,
		baseUrl: "https://x",
		reasoning: true,
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8192,
	});

const models = [mk("swe-2-1", "devin"), mk("swe-2", "devin"), mk("claude-opus-5-5", "anthropic")];
const selectorOf = (model: Model) => `${model.provider}/${model.id}`;
const roles: Record<string, string> = { default: "devin/swe-2-1" };

/** `devin/swe-2-1` resolves here; `devin/gemini-4-neon` is a grant this host's catalog lacks. */
const policy: ModelPolicy = {
	configured: true,
	mode: "enforce",
	routes: [],
	models: new Map([
		["devin/swe-2-1", []],
		["devin/gemini-4-neon", []],
	]),
	guide: [],
	select: "on",
	fallback: "within-policy",
	cli: "agent-children",
	chainOnly: new Set(),
	kinds: new Map(),
};

const source: ModelHubSource = {
	modelPolicy: policy,
	revision: 0,
	disabledProviders: [],
	fallbackChains: { default: ["devin/swe-2:max", "anthropic/claude-opus-5-5:high"] },
	modelRoleStorage: "global",
	cycleOrder: ["default"],
	selectionScope: "global",
	setScope: () => {},
	defaultThinkingLevel: "high",
	modelProviderOrder: [],
	knownRoleIds: ["default"],
	mruOrder: [],
	modelPerf: new Map(),
	getModelRole: role => roles[role],
	getRoleInfo: role => ({ name: role, section: "chat", accepts: () => true }),
	defaultRoleChain: () => [],
	resolveRoleValue: value => ({
		model: models.find(model => selectorOf(model) === value),
		explicitThinkingLevel: false,
	}),
};

const registry: ModelHubRegistry = {
	getError: () => undefined,
	getAvailable: () => models,
	getAll: () => models,
	authStorage: { keys: { source: () => undefined }, credentials: { list: () => [] } },
	getDiscoverableProviders: () => [],
	getProviderDiscoveryState: () => undefined,
	find: (provider, id) => models.find(model => model.provider === provider && model.id === id),
	refreshIfStale: async () => false,
	onCatalogLanded: () => () => {},
	refreshProvider: async () => {},
};

function findKind(root: UiNode, kind: string): UiNode | undefined {
	if (root.kind === kind) return root;
	for (const child of root.children()) {
		const hit = findKind(child, kind);
		if (hit) return hit;
	}
	return undefined;
}

/** The picker rows' marks (by label) after opening the sidebar entry `entry`. */
function marksIn(entry: string): Record<string, string | undefined> {
	return createRoot(dispose => {
		let state: { clickSidebarEntry(id: string): void } | undefined;
		const nodes = resolveChildren(
			untrack(() => (
				<ModelHub
					source={source}
					registry={registry}
					scopedModels={[]}
					callbacks={{ onAssign: () => true, onUnassign: () => {}, onCancel: () => {} }}
					terminalRows={() => 30}
					onState={hub => {
						state = hub;
					}}
				/>
			)),
		);
		state!.clickSidebarEntry(entry);
		const picker = findKind(nodes()[0]!, "picker")!;
		const items = (picker.props() as { items?: TspPickerItem[] }).items ?? [];
		const marks = Object.fromEntries(
			items.filter(item => typeof item.label === "string").map(item => [item.label as string, item.mark?.icon]),
		);
		dispose();
		return marks;
	});
}

describe("model hub row marks", () => {
	test("Roles view fallback rows show their model's provider mark", () => {
		const marks = marksIn("roles");
		expect(Object.keys(marks)).toEqual(expect.arrayContaining(["devin/swe-2", "anthropic/claude-opus-5-5"]));
		expect(marks["devin/swe-2"]).toBe("provider:devin");
		expect(marks["anthropic/claude-opus-5-5"]).toBe("provider:anthropic");
	});

	test("Roles view role rows show their assigned model's provider mark", () => {
		const marks = marksIn("roles");
		expect(Object.keys(marks)).toContain("default");
		expect(marks.default).toBe("provider:devin");
	});

	test("a Task models grant this host's catalog lacks shows the provider its id names", () => {
		const marks = marksIn("policy");
		expect(Object.keys(marks)).toEqual(expect.arrayContaining(["devin/swe-2-1", "devin/gemini-4-neon"]));
		expect(marks["devin/swe-2-1"]).toBe("provider:devin");
		expect(marks["devin/gemini-4-neon"]).toBe("provider:devin");
	});
});
