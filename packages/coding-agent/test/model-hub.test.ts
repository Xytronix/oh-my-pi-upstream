import { afterEach, describe, expect, type Mock, test, vi } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model, ServiceTierByFamily } from "@oh-my-pi/pi-ai";
import { JUDGMENT_API_PATHS, type JudgmentApi, type NativeJudgeRouteDraft } from "@oh-my-pi/pi-ai/judgment/native";
import { serviceTierFamily } from "@oh-my-pi/pi-ai/types";
import { type FastServiceTier, familyFastTier } from "@oh-my-pi/pi-coding-agent/config/service-tier";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { STANDARD_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { getSelectableEfforts, getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ModelKind } from "@oh-my-pi/pi-catalog/types";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { cfgCycleOrder, cfgModelPresets, cfgModelRoleStorage } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import {
	cfgModelPolicyChainOnly,
	cfgModelPolicyKinds,
	cfgModelPolicyMode,
	cfgModelPolicyModels,
	setModelPolicyChainOnly,
	setModelPolicyGrant,
} from "@oh-my-pi/pi-coding-agent/config/model-policy";
import { formatModelSelectorValue } from "@oh-my-pi/pi-coding-agent/config/model-selector";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type {
	ModelHubCallbacks,
	ModelHubOptions,
	ModelHubSource,
	ModelRoleSelectionScope,
} from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/model-hub";
import { cfgDefaultThinkingLevel, cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { AUTO_THINKING } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import { initTheme, setSymbolPreset } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { createModelBrowserSource } from "../src/modes/model-browser-source";
import {
	buildBrowserItems,
	buildSearchAffinity,
	buildSessionModelScope,
	modelSearchText,
	rankModelItems,
	resolveRoleAssignments,
} from "../src/modes/view-model/overlays/model-browser";
import { isSeparator } from "../src/ui/overlays/pickers/model-browser-state";
import { ModelHub } from "../src/ui/overlays/pickers/model-hub";
import { ModelHubState, resetProviderAutoRefreshGuard, rolesRowKey } from "../src/ui/overlays/pickers/model-hub-state";
import { prewarmModelPicker } from "../src/ui/overlays/pickers/model-picker";
import { fuzzyRank } from "../src/utils/fuzzy";
import { firstOfKind, type LayerTerminal, mountLayer } from "./helpers/layer-terminal";
import { nativeShell } from "./helpers/native-shell";

function normalize(lines: readonly string[]): string {
	return stripVTControlCharacters(lines.join("\n")).replace(/\s+/g, " ").trim();
}

/** The footer row (hint line or an active chip strip) of a rendered frame. */
function footerLine(lines: readonly string[]): string {
	return stripVTControlCharacters(lines[lines.length - 2] ?? "");
}

function roleRow(hub: LayerTerminal, tag: string, width = 220): string {
	return (
		hub
			.render(width)
			.map(line => stripVTControlCharacters(line))
			.find(line => line.includes(tag)) ?? ""
	);
}

/** A saved assignment, as opposed to an auto-selected row that merely mentions the id. */
function configuredAssignment(line: string, modelId: string): boolean {
	return line.includes(modelId) && !line.includes("auto →");
}

/** Persisted layers the Global scope reads. Constructor overrides would stay on the session runtime. */
function persistedSettings(
	values: {
		modelRoleStorage?: "global" | "project";
		modelRoles?: Record<string, string>;
		cycleOrder?: string[];
		fallbackChains?: Record<string, string[]>;
		defaultThinkingLevel?: Parameters<typeof cfgDefaultThinkingLevel.set>[1];
	} = {},
): Settings {
	const settings = Settings.isolated({});
	if (values.modelRoleStorage) cfgModelRoleStorage.set(settings, values.modelRoleStorage);
	if (values.defaultThinkingLevel !== undefined) cfgDefaultThinkingLevel.set(settings, values.defaultThinkingLevel);
	if (values.cycleOrder) cfgCycleOrder.set(settings, values.cycleOrder);
	if (values.fallbackChains) cfgRetryFallbackChains.set(settings, values.fallbackChains);
	for (const [role, modelId] of Object.entries(values.modelRoles ?? {})) {
		settings.setModelRole(role, modelId, { preserveRuntime: true });
	}
	return settings;
}

function applyScopedRole(
	settings: Settings,
	role: string,
	selector: string,
	thinkingLevel: ConfiguredThinkingLevel | undefined,
	scope: ModelRoleSelectionScope,
): void {
	const value = formatModelSelectorValue(selector, thinkingLevel);
	// Session default's live model switch belongs to the TUI controller.
	// The runtime role override is the settings mutation this harness applies.
	if (scope === "session") {
		settings.overrideModelRoles({ [role]: value });
		return;
	}
	if (scope === "project") {
		settings.setProjectModelRole(role, value, { preserveRuntime: true });
		return;
	}
	settings.setModelRole(role, value, { preserveRuntime: true });
}

function clearScopedRole(settings: Settings, role: string, scope: ModelRoleSelectionScope): void {
	if (scope === "session") {
		settings.overrideModelRoles({ [role]: null });
		return;
	}
	if (scope === "project") {
		settings.clearProjectModelRole(role, { preserveRuntime: true });
		return;
	}
	settings.setModelRole(role, undefined, { preserveRuntime: true });
}

function applyScopedFallback(settings: Settings, role: string, chain: string[], scope: ModelRoleSelectionScope): void {
	if (scope === "project") return;
	// Global reads the persisted layer, so Session must not set() an override back over it.
	const current =
		scope === "global" ? settings.getTrustedGlobal(cfgRetryFallbackChains) : cfgRetryFallbackChains.get(settings);
	const chains = { ...current };
	// Global clears by deleting the key; Session stores [] so the empty chain still masks global.
	if (chain.length === 0 && scope === "global") delete chains[role];
	else chains[role] = chain;
	if (scope === "session") cfgRetryFallbackChains.override(settings, chains);
	else cfgRetryFallbackChains.set(settings, chains);
}

function applyScopedCycle(settings: Settings, order: string[], scope: ModelRoleSelectionScope): void {
	if (scope === "project") return;
	if (scope === "session") cfgCycleOrder.override(settings, order);
	else cfgCycleOrder.set(settings, order);
}

function openRoles(hub: LayerTerminal): void {
	hub.handleInput(UP); // All models → Roles
	hub.handleInput("\n"); // dive into the rows
}

/** Click a scope label on the rendered scope row (Global / Session / Project). */
function clickScope(hub: LayerTerminal, label: string, width = 220): void {
	const lines = hub.render(width).map(line => stripVTControlCharacters(line));
	const row = lines.findIndex(line => line.includes("Ctrl+S"));
	if (row < 0) throw new Error("scope row not rendered");
	const col = lines[row]?.indexOf(label) ?? -1;
	if (col < 0) throw new Error(`scope label ${label} not on the scope row`);
	hub.handleInput(`\x1b[<0;${col + 1};${row + 1}M`);
}

function makeModel(
	provider: string,
	id: string,
	contextWindow = 128_000,
	cost?: Model["cost"],
	kind?: Model["kind"],
): Model {
	return buildModel({
		id,
		name: id,
		api: kind === "image" ? "openai-images" : "ollama-chat",
		...(kind ? { kind } : {}),
		provider,
		baseUrl: "https://example.com",
		reasoning: false,
		input: ["text"],
		cost: cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens: 1024,
	});
}

interface RegistryOverrides {
	refreshIfStale?: () => Promise<boolean>;
	refreshProvider?: ModelRegistry["refreshProvider"];
	getAvailable?: (kind?: ModelKind | "all") => Model[];
	getAll?: () => Model[];
	getDiscoverableProviders?: () => string[];
	getProviderDiscoveryState?: (providerId: string) => unknown;
	find?: (provider: string, id: string) => Model | undefined;
	hasAuth?: (providerId: string) => boolean;
}

function makeRegistry(models: () => Model[], overrides: RegistryOverrides = {}): ModelRegistry {
	const getAll = overrides.getAll ?? models;
	return {
		refreshIfStale: overrides.refreshIfStale ?? (async () => false),
		onCatalogLanded: () => () => {},
		refreshProvider: overrides.refreshProvider ?? (async () => {}),
		getError: () => undefined,
		getAvailable: overrides.getAvailable ?? models,
		getAll,
		// Mirrors the production lookup's case-insensitivity (alias/variant
		// tables live in the real resolver and need no mock here).
		find:
			overrides.find ??
			((provider: string, id: string) =>
				getAll().find(
					model =>
						model.provider.toLowerCase() === provider.toLowerCase() &&
						model.id.toLowerCase() === id.toLowerCase(),
				)),
		getDiscoverableProviders: overrides.getDiscoverableProviders ?? (() => []),
		getProviderDiscoveryState: overrides.getProviderDiscoveryState ?? (() => undefined),
		authStorage: {
			keys: {
				source: (providerId: string) =>
					overrides.hasAuth?.(providerId) ? { kind: "api_key", concrete: true } : undefined,
			},
		},
	} as unknown as ModelRegistry;
}

interface HubHarness {
	hub: LayerTerminal;
	/** The mounted hub's state (native picker events, paste, native route editor). */
	state: ModelHubState;
	source: ModelHubSource;
	settings: Settings;
	onAssign: Mock<ModelHubCallbacks["onAssign"]>;
	onUnassign: Mock<ModelHubCallbacks["onUnassign"]>;
	onLoginRequest: Mock<NonNullable<ModelHubCallbacks["onLoginRequest"]>>;
	onCancel: Mock<() => void>;
	onFallbackChainChange: Mock<NonNullable<ModelHubCallbacks["onFallbackChainChange"]>>;
}

const openHubs: LayerTerminal[] = [];
const hubStates = new WeakMap<LayerTerminal, ModelHubState>();

/** The state behind a hub mounted by {@link createHub}. */
function hubState(hub: LayerTerminal): ModelHubState {
	const state = hubStates.get(hub);
	if (!state) throw new Error("hub was not mounted by createHub");
	return state;
}

/**
 * Deliver a native picker event to a mounted hub: row select/activate, a
 * native route step's choice (activate picks it and continues), or an action
 * (`close` is the route form's Cancel).
 */
function hubEvent(
	hub: LayerTerminal,
	event: { type: "select" | "activate" | "action"; item?: string; act?: string; value?: string },
): void {
	hubState(hub).handleEvent(event);
}

/** Whether a native route form (Ctrl+R / Ctrl+N) is open in the hub. */
function nativeFormOpen(hub: LayerTerminal): boolean {
	return Boolean(hubState(hub).nativeEditor);
}

/** The picker props the hub publishes (what a native frontend draws). */
function hubPickerProps(hub: LayerTerminal): TspPickerProps {
	hub.render();
	const layer = hub.term.surface.layer()[0];
	const picker = layer ? firstOfKind(layer, "picker") : null;
	if (!picker) throw new Error("Expected the model picker");
	return picker.props() as unknown as TspPickerProps;
}

function createHub(options: {
	models: Model[] | (() => Model[]);
	scoped?: boolean;
	settings?: Settings;
	registry?: RegistryOverrides;
	hub?: ModelHubOptions;
	callbacks?: Partial<ModelHubCallbacks>;
	terminalRows?: number;
	/** The session's live per-family tiers the hub shows and `F` on a model row steps. */
	serviceTiers?: ServiceTierByFamily;
	/** The tier each model realizes (the statusline's mark); defaults to the family map's tier. */
	realizedFastTier?: (model: Model) => FastServiceTier | undefined;
}): HubHarness {
	const modelsFn = typeof options.models === "function" ? options.models : () => options.models as Model[];
	const settings = options.settings ?? Settings.isolated({});
	const tiers = options.serviceTiers;
	const source = createModelBrowserSource(
		settings,
		undefined,
		undefined,
		tiers
			? { byFamily: () => tiers, realized: options.realizedFastTier ?? (model => familyFastTier(model, tiers)) }
			: undefined,
	);
	const registry = makeRegistry(modelsFn, options.registry);
	const rows = options.terminalRows ?? 40;
	const onAssign = vi.fn<ModelHubCallbacks["onAssign"]>((_model, role, thinkingLevel, selector, scope) =>
		applyScopedRole(settings, role, selector, thinkingLevel, scope),
	);
	const onUnassign = vi.fn<ModelHubCallbacks["onUnassign"]>((role, scope) => clearScopedRole(settings, role, scope));
	const onLoginRequest = vi.fn<NonNullable<ModelHubCallbacks["onLoginRequest"]>>();
	const onCancel = vi.fn<() => void>();
	// Mirror the controller: persist chain edits on the selected scope's layer so the hub's re-read sees them.
	const onFallbackChainChange = vi.fn<NonNullable<ModelHubCallbacks["onFallbackChainChange"]>>((role, chain, scope) =>
		applyScopedFallback(settings, role, chain, scope),
	);
	const onCycleOrderChange: ModelHubCallbacks["onCycleOrderChange"] = (order, scope) =>
		applyScopedCycle(settings, order, scope);
	const callbacks: ModelHubCallbacks = {
		onCatalogRefreshed: options.callbacks?.onCatalogRefreshed,
		onAssign: options.callbacks?.onAssign ?? onAssign,
		onUnassign: options.callbacks?.onUnassign ?? onUnassign,
		onLoginRequest: options.callbacks?.onLoginRequest ?? onLoginRequest,
		onCycleOrderChange: options.callbacks?.onCycleOrderChange ?? onCycleOrderChange,
		onSavePreset: options.callbacks?.onSavePreset,
		onSwitchPreset: options.callbacks?.onSwitchPreset,
		onFallbackChainChange: options.callbacks?.onFallbackChainChange ?? onFallbackChainChange,
		onSaveNativeRoute: options.callbacks?.onSaveNativeRoute,
		onCreateNativeJudgeRoute: options.callbacks?.onCreateNativeJudgeRoute,
		onSaveNativeJudgeCredential: options.callbacks?.onSaveNativeJudgeCredential,
		nativeJudgeKeySource: options.callbacks?.nativeJudgeKeySource,
		onTestNativeRoute: options.callbacks?.onTestNativeRoute,
		onRoleFastChange: options.callbacks?.onRoleFastChange,
		// Mirror the controller: grants and chain-only membership are Global writes whatever the scope.
		onPolicyGrantChange:
			options.callbacks?.onPolicyGrantChange ?? ((id, efforts) => setModelPolicyGrant(settings, id, efforts)),
		onPolicyChainOnlyChange:
			options.callbacks?.onPolicyChainOnlyChange ??
			((id, chainOnly) => setModelPolicyChainOnly(settings, id, chainOnly)),
		onServiceTierChange:
			options.callbacks?.onServiceTierChange ??
			(tiers
				? (model, tier) => {
						const family = serviceTierFamily(model)!;
						if (tier) tiers[family] = tier;
						else delete tiers[family];
					}
				: undefined),
		onCancel: options.callbacks?.onCancel ?? onCancel,
	};
	let state: ModelHubState | undefined;
	const hub = mountLayer(
		() =>
			ModelHub({
				source,
				registry,
				scopedModels: options.scoped ? modelsFn().map(model => ({ model })) : [],
				callbacks,
				options: options.hub,
				terminalRows: () => rows,
				onState: mounted => {
					state = mounted;
				},
			}),
		{ columns: 120, rows },
	);
	if (!state) throw new Error("ModelHub did not report its state");
	openHubs.push(hub);
	hubStates.set(hub, state);
	return {
		hub,
		state,
		source,
		settings,
		onAssign,
		onUnassign,
		onLoginRequest,
		onCancel,
		onFallbackChainChange,
	};
}

const DOWN = "\x1b[B";
const UP = "\x1b[A";
const LEFT = "\x1b[D";
const ALT_RIGHT = "\x1b[1;3C";
/** What macOS terminals (ghostty, Terminal.app, iTerm) emit for Option+→. */
const OPTION_RIGHT_MAC = "\x1bf";
const CTRL_LEFT = "\x1b[1;5D";
const CTRL_RIGHT = "\x1b[1;5C";
const ESC = "\x1b";
const CTRL_S = "\x13";

describe("ModelHub", () => {
	test("scoped browser ranking and catalog-wide provider counts match independent searches on every edit", () => {
		const models = [makeModel("demo", "axxxbc"), makeModel("demo", "abc"), makeModel("other", "abc")];
		const source = createModelBrowserSource(Settings.isolated({}));
		const items = buildBrowserItems(models);
		const state = new ModelHubState(
			source,
			makeRegistry(() => models),
			models.map(model => ({ model })),
			{ onAssign: vi.fn(), onUnassign: vi.fn(), onCancel: vi.fn() },
			{ initialProviderId: "demo" },
		);
		try {
			for (const query of ["ab", "abc", "ab", "de/abc", "free"]) {
				state.browser.editQuery({ text: query, cursor: query.length });
				const counts = new Map<string, number>();
				for (const { item } of fuzzyRank(items, query, modelSearchText)) {
					counts.set(item.provider, (counts.get(item.provider) ?? 0) + 1);
				}
				expect(state.searchCounts).toEqual(counts);
				const provider = state.activeEntry().providerId;
				const ranked = rankModelItems(
					query,
					items.filter(item => !provider || item.provider === provider),
					{
						roles: {},
						mruOrder: [],
						affinity: buildSearchAffinity(source.modelProviderOrder, {}, []),
					},
				);
				expect(state.browser.visible.flatMap(row => (isSeparator(row) ? [] : [row.selector]))).toEqual(
					ranked.map(item => item.selector),
				);
			}
		} finally {
			state.dispose();
		}
	});

	test("an open search, its provider counts and its provider scope follow a dated plan-rate change unedited", () => {
		const now = Date.UTC(2027, 0, 1);
		const change = Date.UTC(2027, 0, 15);
		vi.useFakeTimers({ now });
		// Free until the change, then drawing the plan: the `free` search word leaves it there.
		const metered: Model = {
			...makeModel("demo", "metered-soon"),
			planRate: { rate: 0, changes: [{ effectiveFrom: change, rate: 2 }] },
		};
		const models = [metered, makeModel("other", "always-free")];
		const state = new ModelHubState(
			createModelBrowserSource(Settings.isolated({})),
			makeRegistry(() => models),
			models.map(model => ({ model })),
			{ onAssign: vi.fn(), onUnassign: vi.fn(), onCancel: vi.fn() },
			{ initialProviderId: "demo" },
		);
		try {
			state.browser.editQuery({ text: "free", cursor: 4 });
			expect(state.searchCounts).toEqual(
				new Map([
					["demo", 1],
					["other", 1],
				]),
			);
			expect(state.browser.visible.flatMap(row => (isSeparator(row) ? [] : [row.selector]))).toEqual([
				"demo/metered-soon",
			]);

			vi.advanceTimersByTime(change - now);
			expect(state.searchCounts).toEqual(new Map([["other", 1]]));
			expect(state.activeEntry().id).toBe("all");
			expect(state.browser.visible.flatMap(row => (isSeparator(row) ? [] : [row.selector]))).toEqual([
				"other/always-free",
			]);
		} finally {
			state.dispose();
			// This file's afterEach does not reset the clock; later native tests need real timers.
			vi.useRealTimers();
		}
	});

	test("a native /model role action changes the quick-switch cycle in isolated settings", async () => {
		await using ui = await nativeShell();
		const settings = Settings.isolated();
		const model = makeModel("ollama", "local");
		const ctx = {
			shell: ui.shell,
			session: {
				model,
				modelRegistry: makeRegistry(() => [model]),
				scopedModels: [{ model }],
				effectiveServiceTier: () => undefined,
				realizedFastTier: () => undefined,
				refreshScopedModels: async () => {},
			},
			settings,
			showStatus: () => {},
			showError: (message: string) => {
				throw new Error(message);
			},
		} as unknown as InteractiveModeContext;
		new SelectorController(ctx).showModelSelector();
		const picker = ui.node("picker");
		const shown = (): TspPickerProps => ui.node("picker").p;
		const roles = shown().scopes!.find(scope => scope.id === "roles")!;
		ui.send({ ev: "action", sf: ui.sf, id: picker.id, act: "scope", value: roles.id });
		const slow = shown().items!.find(item => item.id === "role:slow")!;
		ui.send({ ev: "select", sf: ui.sf, id: picker.id, item: slow.id });
		expect(shown().selected).toBe(slow.id);
		const leave = shown().actions!.find(action => action.label === "Leave cycle")!;
		const before = [...cfgCycleOrder.get(settings)];
		expect(before).toContain("slow");
		ui.send({ ev: "action", sf: ui.sf, id: picker.id, act: leave.id });
		expect(cfgCycleOrder.get(settings)).toEqual(before.filter(role => role !== "slow"));
		expect(shown().actions!.some(action => action.label === "Add to cycle")).toBe(true);
	});

	afterEach(() => {
		resetProviderAutoRefreshGuard();
		for (const hub of openHubs.splice(0)) {
			hub.dispose();
		}
	});

	describe("responsive layout", () => {
		test("keeps model scopes and names visible at phone-sized widths", () => {
			const { hub } = createHub({ models: [makeModel("test", "phone-model")] });
			const lines = hub.render(36).map(line => stripVTControlCharacters(line));

			expect(lines.some(line => line.includes("Models"))).toBe(true);
			expect(lines.some(line => line.includes("All models"))).toBe(true);
			expect(lines.some(line => line.includes("test/ph"))).toBe(true);
		});

		test("shrinks a wide provider sidebar so model rows stay readable", () => {
			const { hub } = createHub({
				models: [makeModel("github-copilot-enterprise", "phone-model")],
			});
			const lines = hub.render(36).map(line => stripVTControlCharacters(line));

			expect(lines[0]).toStartWith("╭─ Models ───────────┬");
			// Body row (not the sidebar's "● github-…" entry) keeps the provider-qualified name.
			expect(lines.some(line => /│ {2,}github-/.test(line))).toBe(true);
		});
	});

	describe("frontier chart in the native preview", () => {
		const scored = (provider: string, id: string, int: number, price: number): Model => ({
			...makeModel(provider, id),
			int,
			cost: { input: price, output: price, cacheRead: 0, cacheWrite: 0 },
		});
		/** The hub over `models` in a native shell `cols` wide, `prov/smart-one` holding the default role. */
		const open = async (models: Model[], cols: number) => {
			const ui = await nativeShell(undefined, { cols });
			const ctx = {
				shell: ui.shell,
				session: {
					model: models[0],
					modelRegistry: makeRegistry(() => models),
					scopedModels: [],
					effectiveServiceTier: () => undefined,
					realizedFastTier: () => undefined,
					refreshScopedModels: async () => {},
				},
				// The hub opens in Global scope, which reads persisted role values, not runtime overrides.
				settings: persistedSettings({ modelRoles: { default: "prov/smart-one" } }),
				showStatus: () => {},
				showError: (message: string) => {
					throw new Error(message);
				},
			} as unknown as InteractiveModeContext;
			new SelectorController(ctx).showModelSelector();
			return ui;
		};
		const pair = (provider: string) => [scored(provider, "smart-one", 60, 3), scored(provider, "cheap-one", 30, 0.2)];

		test("a wide terminal leads All models' preview with the chart, the role holder in the Assigned group", async () => {
			await using ui = await open(pair("prov"), 160);
			const points = ui.node("chart").p.points as { id: string; group?: string }[];
			expect(points.find(point => point.id === "prov/smart-one")?.group).toBe("Assigned");
			// Another scope (a provider) shows the model facts alone.
			const picker = ui.node("picker");
			const provider = (picker.p as TspPickerProps).scopes!.find(scope => scope.id === "provider:prov")!;
			ui.send({ ev: "action", sf: ui.sf, id: picker.id, act: "scope", value: provider.id });
			expect((ui.node("picker").p as TspPickerProps).scope).toBe("provider:prov");
			expect(() => ui.node("chart")).toThrow("No chart");
		});

		test("a narrow terminal leaves the chart out", async () => {
			await using ui = await open(pair("prov"), 100);
			ui.node("picker"); // The hub is up, so the missing chart is the width gate, not a closed hub.
			expect(() => ui.node("chart")).toThrow("No chart");
		});

		test("clicking a point whose preferred route the query hides selects the model's listed route", async () => {
			await using ui = await open([...pair("prov"), ...pair("prov-b")], 160);
			ui.type("prov-b");
			const chart = ui.node("chart");
			const picker = ui.node("picker");
			const order = (picker.p as TspPickerProps).order!;
			const other = order.find(id => typeof id === "string" && id !== "prov-b/smart-one") as string;
			ui.send({ ev: "select", sf: ui.sf, id: picker.id, item: other });
			expect(ui.node("picker").p.selected).toBe(other);
			const point = (chart.p.points as { id: string }[]).find(p => p.id.endsWith("/smart-one"))!;
			expect(point.id).toBe("prov/smart-one");
			ui.send({ ev: "select", sf: ui.sf, id: chart.id, item: point.id });
			expect(ui.node("picker").p.selected).toBe("prov-b/smart-one");
		});
	});

	describe("role chips and roles view", () => {
		test("a prewarmed chat picker opens the hub without resolving roles again or hiding kind runners", async () => {
			const chat = makeModel("test", "chat");
			const image = makeModel("test", "image", 128_000, undefined, "image");
			const settings = Settings.isolated({ modelRoles: { image: "test/image" } });
			const registry = Object.assign(
				makeRegistry(() => [chat, image]),
				{ prewarmCatalog: () => undefined },
			);
			await prewarmModelPicker({ source: createModelBrowserSource(settings), registry, scopedModels: [chat] });

			const source = createModelBrowserSource(settings);
			const resolve = vi.spyOn(source, "resolveRoleValue");
			// The picker prewarms the Session scope (its roles come from the session's settings); the hub
			// shares it there. Global, the hub's default, resolves the persisted global layer instead.
			const hub = new ModelHubState(
				source,
				registry,
				[{ model: chat }],
				{
					onAssign: () => {},
					onUnassign: () => {},
					onCancel: () => {},
				},
				{ initialScope: "session" },
			);
			try {
				expect(hub.roles.image?.model).toBe(image);
				expect(hub.availableItems.map(item => item.model)).toContain(image);
				expect(buildSessionModelScope(source, registry, [chat]).items.map(item => item.model)).toEqual([chat]);
				expect(resolve).not.toHaveBeenCalled();
			} finally {
				hub.dispose();
			}
		});

		test("separates chat and kind roles and filters role tabs", () => {
			const chat = makeModel("test", "chat-model");
			const image = makeModel("test", "image-model", 128_000, undefined, "image");
			const settings = persistedSettings({
				modelRoles: {
					default: "test/chat-model",
					image: "test/image-model",
				},
			});
			const { hub } = createHub({
				models: [chat, image],
				scoped: true,
				settings,
			});

			hub.handleInput(UP);
			let lines = hub.render(220).map(line => stripVTControlCharacters(line));
			const chatIndex = lines.findIndex(line => line.includes("DEFAULT"));
			const kindIndex = lines.findIndex(line => line.includes("IMAGE"));
			expect(chatIndex).toBeGreaterThan(-1);
			expect(kindIndex).toBeGreaterThan(chatIndex);
			expect(lines.slice(chatIndex + 1, kindIndex).some(line => line.includes("─"))).toBe(true);

			hub.handleInput(ALT_RIGHT);
			lines = hub.render(220).map(line => stripVTControlCharacters(line));
			expect(lines.some(line => line.includes("DEFAULT"))).toBe(true);
			expect(lines.some(line => line.includes("IMAGE"))).toBe(false);

			hub.handleInput(OPTION_RIGHT_MAC);
			lines = hub.render(220).map(line => stripVTControlCharacters(line));
			expect(lines.some(line => line.includes("DEFAULT"))).toBe(false);
			expect(lines.some(line => line.includes("IMAGE"))).toBe(true);
		});

		test("role assignment candidates honor the role's accepted model kinds", () => {
			const chat = makeModel("test", "chat-model");
			const image = makeModel("test", "image-model", 128_000, undefined, "image");
			const { hub } = createHub({ models: [chat, image], scoped: true });

			hub.handleInput(UP);
			hub.handleInput(ALT_RIGHT);
			hub.handleInput(ALT_RIGHT);
			hub.handleInput("\n");
			hub.handleInput("\n");

			const rendered = normalize(hub.render(220));
			expect(rendered).toContain("Assigning IMAGE");
			expect(rendered).toContain("image-model");
			expect(rendered).not.toContain("chat-model");
		});

		test("a chat-only --models scope keeps non-chat runners and their role assignments (#14016)", () => {
			// The startup scope only ever holds chat models; judge/search/image
			// runners must still be browsable and assignable from the catalog.
			const chat = makeModel("test", "chat-model");
			const judge = makeModel("openrouter", "~typesafe/jev-latest", 128_000, undefined, "judge");
			const settings = persistedSettings({ modelRoles: { judge: "openrouter/~typesafe/jev-latest" } });
			const { hub } = createHub({
				models: [chat],
				scoped: true,
				settings,
				registry: {
					getAvailable: kind => (kind === "all" ? [chat, judge] : [chat]),
				},
			});

			hub.handleInput(UP); // All models → Roles.
			hub.handleInput(OPTION_RIGHT_MAC);
			hub.handleInput(OPTION_RIGHT_MAC); // Kind roles tab.
			const judgeRow = hub
				.render(220)
				.map(line => stripVTControlCharacters(line))
				.find(line => line.includes("JUDGE"));
			expect(judgeRow).toContain("~typesafe/jev-latest");

			hub.handleInput(DOWN); // Roles → All models.
			for (const ch of "jev") hub.handleInput(ch);
			const rendered = normalize(hub.render(220));
			expect(rendered).not.toContain("No matching models");
			expect(rendered).toContain("● judge");
		});

		test("tags the selected model's roles in the detail line, including custom roles", () => {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected bundled model anthropic/claude-sonnet-4-5");
			const settings = persistedSettings({
				cycleOrder: ["smol", "custom-fast", "default"],
				modelRoles: {
					default: `${model.provider}/${model.id}`,
					"custom-fast": `${model.provider}/${model.id}:low`,
					smol: `${model.provider}/${model.id}`,
				},
			});
			const { hub } = createHub({ models: [model], scoped: true, settings });

			const rendered = normalize(hub.render(220));
			expect(rendered).toContain("● default");
			expect(rendered).toContain("● custom-fast");
			// Explicit :low suffix surfaces as the low thinking glyph on the chip.
			expect(rendered).toContain("◔");
			expect(rendered).toContain("● smol");
		});

		test("list rows carry no role chips; only the selected model's detail line is tagged", () => {
			const settings = Settings.isolated({});
			const haiku = makeModel("test", "claude-haiku-4.5");
			const codex = makeModel("test", "gpt-5.1-codex");
			const { hub } = createHub({
				models: [codex, haiku],
				scoped: true,
				settings,
			});

			const rendered = normalize(hub.render(220));
			// Auto-selection tags smol → haiku and slow → codex, but only the
			// selected model's chips render (in the detail line). With row
			// chips both would appear at once.
			const hollow = ["○ smol", "○ slow"].filter(chip => rendered.includes(chip));
			expect(hollow).toHaveLength(1);
			expect(rendered).not.toContain("● smol");
		});

		test("roles view reflects auto thinking from defaultThinkingLevel and :auto suffixes", () => {
			const model = getBundledModel("openai", "gpt-5.5");
			if (!model) throw new Error("Expected bundled model openai/gpt-5.5");
			const settings = persistedSettings({
				defaultThinkingLevel: AUTO_THINKING,
				modelRoles: {
					default: `${model.provider}/${model.id}`,
					smol: `${model.provider}/${model.id}:auto`,
				},
			});
			const { hub } = createHub({ models: [model], scoped: true, settings });

			hub.handleInput(UP); // All models → Roles (since Recent is removed)
			const lines = hub.render(220).map(line => stripVTControlCharacters(line));
			const defaultRow = lines.find(line => line.includes("DEFAULT"));
			const smolRow = lines.find(line => line.includes("SMOL"));
			expect(defaultRow).toContain("auto");
			expect(defaultRow).not.toContain("inherit");
			expect(smolRow).toContain("auto");
		});
		test("thinking-only edits preserve the model and scope from the persisted role layer", () => {
			// Reasoning models: `t` only opens a strip where a level can apply.
			const storedModel = getBundledModel("openai", "gpt-5.5");
			const effectiveModel = getBundledModel("openai", "gpt-5.6");
			if (!storedModel || !effectiveModel) throw new Error("Expected bundled OpenAI models");
			const settings = Settings.isolated({ modelRoleStorage: "project" });
			settings.setModelRole("default", `${storedModel.provider}/${storedModel.id}`);
			settings.overrideModelRoles({
				default: `${effectiveModel.provider}/${effectiveModel.id}`,
			});
			const { hub, onAssign } = createHub({
				models: [storedModel, effectiveModel],
				scoped: true,
				settings,
			});

			hub.handleInput(UP); // All models → Roles.
			hub.handleInput("\n"); // Dive into role rows on DEFAULT.
			hub.handleInput("t");
			hub.handleInput("\x1b[C"); // One step from the role's current level (default thinking is high, not inherit).
			hub.handleInput("\n");

			expect(onAssign.mock.calls[0]?.[0]).toBe(storedModel);
			expect(onAssign.mock.calls[0]?.[1]).toBe("default");
			expect(onAssign.mock.calls[0]?.[4]).toBe("global");
			const level = onAssign.mock.calls[0]?.[2];
			expect(level).not.toBe(ThinkingLevel.Inherit);
			expect(settings.getGlobalModelRole("default")).toBe(
				formatModelSelectorValue(`${storedModel.provider}/${storedModel.id}`, level),
			);
			expect(settings.getModelRole("default")).toBe(`${effectiveModel.provider}/${effectiveModel.id}`);
			expect(settings.getProjectModelRole("default")).toBeUndefined();
		});

		test("on a model preset, thinking-only edits keep the session's model on the Session scope", () => {
			const gpt55 = getBundledModel("openai", "gpt-5.5");
			const gpt56 = getBundledModel("openai", "gpt-5.6");
			if (!gpt55 || !gpt56) throw new Error("Expected bundled OpenAI models");
			const settings = Settings.isolated({ modelRoleStorage: "project" });
			settings.setModelRole("default", "openai/gpt-5.5");
			cfgModelPresets.setEntry(settings, "p", { modelRoles: { default: "openai/gpt-5.6" } });
			settings.setSessionModelPreset({ preset: "p" });
			const { hub, onAssign } = createHub({ models: [gpt55, gpt56], scoped: true, settings });

			hub.handleInput(UP); // All models → Roles.
			hub.handleInput("\n"); // Dive into role rows on DEFAULT.
			hub.handleInput("t");
			hub.handleInput("\x1b[C");
			hub.handleInput("\n");

			expect(onAssign.mock.calls[0]?.[0]).toBe(gpt56);
			expect(onAssign.mock.calls[0]?.[1]).toBe("default");
			expect(onAssign.mock.calls[0]?.[4]).toBe("session");
		});

		test("x clears a configured role back to auto-selection", () => {
			const model = makeModel("test", "worker-model");
			const settings = persistedSettings({
				modelRoles: { smol: "test/worker-model" },
			});
			const { hub } = createHub({
				models: [model],
				scoped: true,
				settings,
			});

			hub.handleInput(UP); // All models → Roles (top of the sidebar)
			hub.handleInput("\n"); // dive into the role rows
			hub.handleInput(DOWN); // default → smol row
			hub.handleInput("x");

			expect(settings.getModelRole("smol")).toBeUndefined();
			const lines = hub.render(220).map(line => stripVTControlCharacters(line));
			const smolRow = lines.find(line => line.includes("SMOL"));
			// No auto candidate resolves for this synthetic model, so the row
			// reads as unassigned instead of keeping the cleared value.
			expect(smolRow).not.toContain("worker-model");
			expect(smolRow).toContain("—");
		});
	});

	describe("model kind tabs", () => {
		test("filters the browser to the selected catalog kind", () => {
			const chat = makeModel("test", "chat-model");
			const image = makeModel("test", "image-model", 128_000, undefined, "image");
			const { hub } = createHub({ models: [chat, image], scoped: true });

			const initial = normalize(hub.render(220));
			expect(initial).toContain("Kind:");
			expect(initial).toContain("all");
			expect(initial).toContain("chat");
			expect(initial).toContain("image");
			hub.handleInput(ALT_RIGHT);
			hub.handleInput(ALT_RIGHT);
			hub.handleInput(ALT_RIGHT);

			const rendered = normalize(hub.render(220));
			expect(rendered).toContain("image-model");
			expect(rendered).not.toContain("chat-model");
		});

		test("picking a role lists its models even when the Kind tab shows another kind", () => {
			const chat = makeModel("test", "chat-model");
			const voice = makeModel("test", "voice-model", 128_000, undefined, "realtime");
			const { hub, state } = createHub({ models: [chat, voice] });
			state.setModelKind("chat");
			hubEvent(hub, { type: "action", act: "scope", value: "roles" });
			hubEvent(hub, { type: "select", item: "role:live" });
			hub.handleInput("\r");
			expect(state.assigning).toEqual({ kind: "role", role: "live" });

			const rendered = normalize(hub.render(220));
			expect(rendered).toContain("voice-model");
			expect(rendered).not.toContain("chat-model");
		});
	});

	describe("hop focus stability", () => {
		test("hopping onto Roles keeps provider navigation instead of capturing the arrows", () => {
			const model = makeModel("prov-a", "model-a");
			const { hub } = createHub({ models: [model] });

			hub.handleInput(UP); // All models → Roles (since Recent is removed)
			// The roles view shows as a preview, but arrows keep hopping.
			hub.handleInput(DOWN); // continues to All models — not a role row
			expect(normalize(hub.render(220))).toContain("Saved global defaults");
		});

		test("while searching, the hop skips Roles", () => {
			const model = makeModel("prov-a", "target-model");
			const { hub } = createHub({ models: [model] });

			for (const ch of "target") hub.handleInput(ch);
			hub.handleInput(LEFT); // switch focus to sidebar
			hub.handleInput(UP); // skips Roles → wraps to prov-a
			expect(normalize(hub.render(220))).toContain("prov-a ·");
		});

		test("provider sidebar counts agree with the free keyword", () => {
			// Regression: the sidebar counts come from the hub's own filter, so
			// if only the browser learned the cost keyword a free provider would
			// render 0, gray out, and drop out of the scope hop while its rows
			// were still listed.
			const { hub } = createHub({
				models: [
					makeModel("nvidia", "nemotron-3-nano"),
					makeModel("anthropic", "claude-sonnet-4-5", 128_000, {
						input: 3,
						output: 15,
						cacheRead: 0.3,
						cacheWrite: 3.75,
					}),
				],
			});

			for (const ch of "free") hub.handleInput(ch);

			const rendered = normalize(hub.render(220));
			expect(rendered).toContain("All models 1");
			expect(rendered).toContain("NVIDIA 1");
			expect(rendered).toContain("Anthropic 0");
		});
	});

	describe("sidebar rebuild during navigation", () => {
		test("keeps focus on a surviving provider when the focused entry vanishes on refresh", async () => {
			vi.useFakeTimers();
			try {
				let models = [
					makeModel("alpha", "m"),
					makeModel("beta", "m"),
					makeModel("delta-local", "m"),
					makeModel("gamma", "m"),
				];
				// A discovered local provider disappears when a refresh drops its last model.
				let localStatus = "ok";
				const { hub } = createHub({
					models: () => models,
					registry: {
						getDiscoverableProviders: () => ["delta-local"],
						getProviderDiscoveryState: providerId =>
							providerId === "delta-local" ? { optional: true, status: localStatus } : undefined,
						refreshProvider: async providerId => {
							if (providerId === "delta-local") {
								localStatus = "unavailable";
								models = models.filter(model => model.provider !== "delta-local");
							}
						},
					},
				});

				// Sidebar order: Roles, All models, Task models, [sep], alpha, beta, delta-local, gamma.
				// Hop down onto the keyless provider, which schedules its refresh.
				hub.handleInput(DOWN); // all → Task models
				hub.handleInput(DOWN); // Task models → alpha
				hub.handleInput(DOWN); // alpha → beta
				hub.handleInput(DOWN); // beta → delta-local
				expect(normalize(hub.render(220))).toContain("delta-local ·");

				// Fire the debounced on-focus refresh, then flush the async rebuild
				// (refreshProvider resolves on a microtask before #syncFromRegistryState).
				vi.advanceTimersByTime(200);
				await Promise.resolve();
				await Promise.resolve();

				// delta-local is gone; focus must land on the neighbouring provider,
				// not snap back to "All models" at the top.
				const rendered = normalize(hub.render(220));
				expect(rendered).toContain("gamma ·");
			} finally {
				vi.useRealTimers();
			}
		});
	});

	describe("discoverable provider sidebar visibility", () => {
		// Optional discoverable providers (implicit ollama, llama.cpp, lm-studio)
		// stay hidden while discovery is "idle" or "unavailable"; explicitly
		// configured or authed providers stay visible, and hidden ones are
		// re-probed once per open so a freshly started server resurfaces its tab.
		function discoveryState(provider: string, status: string, optional = true): unknown {
			return { provider, status, optional, stale: false, models: [] };
		}

		/** Flush the constructor's freshness-check promise chain and any re-probes. */
		async function settle(): Promise<void> {
			for (let i = 0; i < 5; i++) {
				await Bun.sleep(0);
			}
		}

		test("hides an implicit local provider whose discovery never ran (idle)", async () => {
			const { hub } = createHub({
				models: [makeModel("prov-a", "model-a")],
				registry: {
					getDiscoverableProviders: () => ["lm-studio"],
					getProviderDiscoveryState: id => discoveryState(id, "idle"),
				},
			});
			await settle();
			const rendered = normalize(hub.render(220));
			expect(rendered).toContain("prov-a");
			expect(rendered).not.toContain("LM Studio");
		});

		test("hides an implicit local provider whose endpoint is unreachable (unavailable)", async () => {
			const { hub } = createHub({
				models: [makeModel("prov-a", "model-a")],
				registry: {
					getDiscoverableProviders: () => ["lm-studio"],
					getProviderDiscoveryState: id => discoveryState(id, "unavailable"),
				},
			});
			await settle();
			expect(normalize(hub.render(220))).not.toContain("LM Studio");
		});

		test("keeps a reachable local provider visible even when it serves zero models (empty)", async () => {
			const { hub } = createHub({
				models: [makeModel("prov-a", "model-a")],
				registry: {
					getDiscoverableProviders: () => ["lm-studio"],
					getProviderDiscoveryState: id => discoveryState(id, "empty"),
				},
			});
			await settle();
			expect(normalize(hub.render(220))).toContain("LM Studio");
		});

		test("keeps an explicitly configured discovery provider visible when unreachable", async () => {
			// models.yml discovery providers carry optional: false; hiding them
			// would bury a misconfigured baseUrl instead of surfacing it.
			const { hub } = createHub({
				models: [makeModel("prov-a", "model-a")],
				registry: {
					getDiscoverableProviders: () => ["my-endpoint"],
					getProviderDiscoveryState: id => discoveryState(id, "unavailable", false),
				},
			});
			await settle();
			expect(normalize(hub.render(220))).toContain("my-endpoint");
		});

		test("keeps a discoverable provider with stored auth visible", async () => {
			const { hub } = createHub({
				models: [makeModel("prov-a", "model-a")],
				registry: {
					getDiscoverableProviders: () => ["lm-studio"],
					getProviderDiscoveryState: id => discoveryState(id, "unavailable"),
					hasAuth: id => id === "lm-studio",
				},
			});
			await settle();
			expect(normalize(hub.render(220))).toContain("LM Studio");
		});

		test("keeps a discoverable provider visible when discovery state is unknown", async () => {
			// Fail open: no recorded discovery state means the registry has not
			// probed at all yet, so the tab stays until discovery says otherwise.
			const { hub } = createHub({
				models: [makeModel("prov-a", "model-a")],
				registry: {
					getDiscoverableProviders: () => ["lm-studio"],
					getProviderDiscoveryState: () => undefined,
				},
			});
			await settle();
			expect(normalize(hub.render(220))).toContain("LM Studio");
		});

		test("a stale catalog refresh resurfaces a hidden local when its server appears", async () => {
			let serving = false;
			let checks = 0;
			const { hub } = createHub({
				models: () => {
					if (serving) return [makeModel("prov-a", "model-a"), makeModel("lm-studio", "local-model")];
					return [makeModel("prov-a", "model-a")];
				},
				registry: {
					getDiscoverableProviders: () => ["lm-studio"],
					getProviderDiscoveryState: id => discoveryState(id, serving ? "ok" : "unavailable"),
					refreshIfStale: async () => {
						checks++;
						serving = true;
						return true;
					},
				},
			});
			await settle();
			expect(checks).toBe(1);
			const rendered = normalize(hub.render(220));
			expect(rendered).toContain("LM Studio");
			expect(rendered).toContain("local-model");
		});

		test("does not refresh a hidden local that stays down more than once when the hub opens", async () => {
			let checks = 0;
			const { hub } = createHub({
				models: [makeModel("prov-a", "model-a")],
				registry: {
					getDiscoverableProviders: () => ["lm-studio"],
					getProviderDiscoveryState: id => discoveryState(id, "unavailable"),
					refreshIfStale: async () => {
						checks++;
						return true;
					},
				},
			});
			await settle();
			expect(checks).toBe(1);
			expect(normalize(hub.render(220))).not.toContain("LM Studio");
		});
	});

	describe("discovery status hints", () => {
		async function openProviderTab(state: Record<string, unknown>): Promise<LayerTerminal> {
			const { hub } = createHub({
				models: [],
				registry: {
					getDiscoverableProviders: () => ["vllm"],
					getProviderDiscoveryState: () => state,
				},
			});
			await Bun.sleep(0);
			// Scope-hop is the default arrow mode: All models → Task models → the
			// sole provider entry (separators are skipped).
			hub.handleInput(DOWN);
			hub.handleInput(DOWN);
			await Bun.sleep(0);
			return hub;
		}

		test("shows a provider-tab hint when discovery succeeds but returns zero models", async () => {
			const hub = await openProviderTab({
				provider: "vllm",
				status: "empty",
				optional: false,
				stale: false,
				fetchedAt: Date.now(),
				models: [],
			});

			const rendered = normalize(hub.render(200));
			expect(rendered).toContain("Discovery succeeded but returned 0 models");
			expect(rendered).toContain("/models returns { data: [{ id }] }");
		});

		test("shows a provider-tab hint when the discovery endpoint returns 404", async () => {
			const hub = await openProviderTab({
				provider: "vllm",
				status: "unavailable",
				optional: false,
				stale: false,
				fetchedAt: Date.now(),
				models: [],
				error: "HTTP 404 from http://192.0.2.3:8085/v1/models",
			});

			const rendered = normalize(hub.render(200));
			expect(rendered).toContain("http://192.0.2.3:8085/v1/models returned 404");
			expect(rendered).toContain("baseUrl");
		});
	});

	describe("typing focus", () => {
		test("typing on All models switches focus to model list and navigates results with arrows", () => {
			const modelA = makeModel("test", "model-a");
			const modelB = makeModel("test", "model-b");
			const { hub, settings } = createHub({ models: [modelA, modelB], scoped: true });

			// Type to search; focus moves from the sidebar to the model list.
			for (const ch of "model") hub.handleInput(ch);

			// Down arrow navigates within the model list (from model-a to model-b)
			hub.handleInput(DOWN);
			hub.handleInput("\n"); // open role strip for model-b
			expect(footerLine(hub.render(220))).toContain("model-b →");

			hub.handleInput("\n"); // assign to default
			expect(settings.getGlobalModelRole("default")).toBe(`${modelB.provider}/${modelB.id}`);
			expect(settings.getModelRoleProvenance("default")).toBe("global");
		});

		test("typing while on Roles in scope focus switches to All models and focuses model list", () => {
			const model = makeModel("prov-a", "target-model");
			const { hub } = createHub({ models: [model] });

			hub.handleInput(UP); // All models → Roles (scope focus)

			// Typing a search character switches away from Roles to All models and focuses list
			hub.handleInput("t");
			expect(normalize(hub.render(220))).toContain("Saved global defaults");
		});

		test("a locked provider keeps the status symbol in the sidebar; a connected one shows its glyph", async () => {
			const previous = currentTheme().symbols.preset;
			initTheme({ symbolPreset: "unicode" });
			try {
				const symbols = currentTheme().symbols;
				const sidebarLine = (available: boolean): string | undefined => {
					const model = makeModel("anthropic", "claude-glyph-test");
					const { hub } = createHub({
						models: [model],
						registry: { getAvailable: () => (available ? [model] : []) },
					});
					return (
						hub
							.render(220)
							// The sidebar column only: a model row can share the line with the provider entry.
							.map(line => stripVTControlCharacters(line).split("│")[1] ?? "")
							.find(line => / Anthropic\b(?!\/)/.test(line))
					);
				};
				const locked = sidebarLine(false);
				expect(locked).toContain(`${symbols.symbol("status.shadowed")} Anthropic`);
				expect(locked).not.toContain("✻");
				expect(sidebarLine(true)).toContain("✻ Anthropic");
			} finally {
				await setSymbolPreset(previous);
			}
		});

		test("typing while on a locked provider in scope focus switches to All models and focuses model list", () => {
			const model = makeModel("anthropic", "claude-locked-test");
			const { hub } = createHub({
				models: [model],
				registry: { getAvailable: () => [] },
			});

			hub.handleInput(DOWN); // All models → Task models
			hub.handleInput(DOWN); // → locked anthropic
			expect(normalize(hub.render(220))).toContain("Anthropic has no credentials configured");

			// Typing a search character switches to All models and focuses list
			hub.handleInput("t");
			expect(normalize(hub.render(220))).toContain("Saved global defaults");
		});
	});

	describe("quick-switch cycle and custom roles", () => {
		test("c toggles cycle membership, [ reorders, and the preview tracks the order", () => {
			const model = makeModel("test", "cycle-model");
			const settings = Settings.isolated({});
			const { hub } = createHub({
				models: [model],
				scoped: true,
				settings,
			});

			hub.handleInput(UP); // All models → Roles (since Recent is removed)
			hub.handleInput("\n"); // dive into rows; cursor on DEFAULT

			// Default cycle is [smol, default, slow]: c removes default…
			hub.handleInput("c");
			expect(settings.getTrustedGlobal(cfgCycleOrder)).toEqual(["smol", "slow"]);
			// …c again re-appends it at the end…
			hub.handleInput("c");
			expect(settings.getTrustedGlobal(cfgCycleOrder)).toEqual(["smol", "slow", "default"]);
			// …and [ moves it one slot earlier.
			hub.handleInput("[");
			expect(settings.getTrustedGlobal(cfgCycleOrder)).toEqual(["smol", "default", "slow"]);

			// The preview line renders the resulting ctrl+p track in order.
			const preview = hub
				.render(220)
				.map(line => stripVTControlCharacters(line))
				.find(line => line.includes("cycle:"));
			expect(preview).toBeDefined();
			const previewText = preview ?? "";
			expect(previewText.indexOf("smol")).toBeGreaterThan(-1);
			expect(previewText.indexOf("smol")).toBeLessThan(previewText.indexOf("default"));
			expect(previewText.indexOf("default")).toBeLessThan(previewText.indexOf("slow"));
		});

		test("separates the quick-cycle icon from its ordinal", () => {
			const model = makeModel("test", "cycle-model");
			const settings = persistedSettings({
				cycleOrder: ["default"],
				modelRoles: { default: `${model.provider}/${model.id}` },
			});
			const { hub } = createHub({ models: [model], scoped: true, settings });

			hub.handleInput(UP); // All models → Roles.
			const defaultRow = hub
				.render(220)
				.map(line => stripVTControlCharacters(line))
				.find(line => line.includes("DEFAULT"));

			expect(defaultRow).toContain(`${currentTheme().symbols.icon("loop")} 1`);
		});

		test("the + New role row names a custom role and jumps into assigning it", () => {
			const model = makeModel("test", "reviewer-model");
			const { hub, settings } = createHub({ models: [model], scoped: true });

			hub.handleInput(UP); // All models → Roles (since Recent is removed)
			hub.handleInput("\n"); // dive into rows
			hub.handleInput(UP); // wraps to the trailing "+ New fallback…" row
			hub.handleInput(UP); // skips the section divider up to "+ New role…"
			hub.handleInput("\n");
			expect(footerLine(hub.render(220))).toContain("New role name:");

			for (const ch of "reviewer") hub.handleInput(ch);
			hub.handleInput("\n");
			expect(normalize(hub.render(220))).toContain("Assigning reviewer");

			hub.handleInput("\n"); // focus already on the model rows: pick the sole model
			expect(settings.getGlobalModelRole("reviewer")).toBe("test/reviewer-model");
			expect(settings.getModelRoleProvenance("reviewer")).toBe("global");
		});

		test("a refused role name keeps the prompt open and says why until the name is edited", () => {
			const { hub } = createHub({ models: [makeModel("test", "role-model")], scoped: true });
			const press = (...keys: string[]) => {
				for (const key of keys) hub.handleInput(key);
			};
			press(UP, "\n", UP, UP, "\n");
			const steps: [string[], string][] = [
				[[..."Taste Advisor", "\n"], "No spaces"],
				[[..."\x7f".repeat(13), ..."default", "\n"], 'Role "default" already exists'],
				[[..."\x7f".repeat(7), ..."1abc", "\n"], "Start with a letter"],
				[[..."\x7f".repeat(4), ..."a.b", "\n"], "Use only letters, digits, - and _"],
				[[..."\x7f".repeat(3), "\n"], "Enter a name"],
				[["x"], "letters, digits, - and _"],
			];
			for (const [keys, notice] of steps) {
				press(...keys);
				const footer = footerLine(hub.render(220));
				expect(footer).toContain("New role name:");
				expect(footer).toContain(notice);
			}
			expect(normalize(hub.render(220))).not.toContain("Assigning");
		});

		test("s saves the current setup as a named model preset", () => {
			const model = makeModel("test", "preset-model");
			const onSavePreset = vi.fn();
			const { hub } = createHub({
				models: [model],
				scoped: true,
				callbacks: { onSavePreset },
			});

			hub.handleInput(UP); // All models → Roles (since Recent is removed)
			hub.handleInput("\n"); // dive into rows
			expect(footerLine(hub.render(220))).toContain("save preset");

			hub.handleInput("s");
			expect(footerLine(hub.render(220))).toContain("Preset name:");

			for (const ch of "work-setup") hub.handleInput(ch);
			hub.handleInput("\n");
			expect(onSavePreset).toHaveBeenCalledTimes(1);
			expect(onSavePreset).toHaveBeenCalledWith("work-setup");

			hub.handleInput("s");
			for (const ch of "1bad") hub.handleInput(ch);
			hub.handleInput("\n");
			expect(onSavePreset).toHaveBeenCalledTimes(1);
			expect(footerLine(hub.render(220))).toContain("Preset name:");

			const { hub: bareHub } = createHub({ models: [model], scoped: true });
			bareHub.handleInput(UP); // All models → Roles (since Recent is removed)
			bareHub.handleInput("\n"); // dive into rows
			expect(footerLine(bareHub.render(220))).not.toContain("save preset");

			bareHub.handleInput("s");
			expect(footerLine(bareHub.render(220))).not.toContain("Preset name:");
		});

		test("ctrl+←/→ and p/P switch between saved model presets from the Roles view", () => {
			const a = makeModel("test", "model-a");
			const b = makeModel("test", "model-b");
			const c = makeModel("test", "model-c");
			const settings = Settings.isolated();
			cfgModelPresets.setEntry(settings, "alpha", {
				modelRoles: { default: "test/model-a" },
			});
			cfgModelPresets.setEntry(settings, "beta", {
				modelRoles: { default: "test/model-b" },
			});
			cfgModelPresets.setEntry(settings, "gamma", {
				modelRoles: { default: "test/model-c" },
			});
			settings.setSessionModelPreset({ preset: "alpha" });
			// Mirror the controller: applying a preset puts the session on it; "beta" is refused and changes nothing.
			const onSwitchPreset = vi.fn((name: string) => {
				if (name !== "beta") settings.setSessionModelPreset({ preset: name });
			});
			const { hub } = createHub({
				models: [a, b, c],
				scoped: true,
				settings,
				callbacks: { onSwitchPreset },
			});

			hub.handleInput(UP); // All models → Roles
			expect(normalize(hub.render(220))).toContain("Preset: alpha");

			hub.handleInput(CTRL_RIGHT); // alpha → beta (refused: nothing written)
			expect(onSwitchPreset).toHaveBeenLastCalledWith("beta");
			expect(normalize(hub.render(220))).toContain("Preset: alpha");

			hub.handleInput(CTRL_RIGHT); // steps past the refused preset
			expect(onSwitchPreset).toHaveBeenLastCalledWith("gamma");
			expect(normalize(hub.render(220))).toContain("Preset: gamma");
			expect(settings.getModelRole("default")).toBe("test/model-c");

			hub.handleInput(CTRL_RIGHT); // wraps to the first preset
			expect(onSwitchPreset).toHaveBeenLastCalledWith("alpha");
			expect(normalize(hub.render(220))).toContain("Preset: alpha");

			hub.handleInput(CTRL_LEFT); // wraps back to the last preset
			expect(onSwitchPreset).toHaveBeenLastCalledWith("gamma");

			// The letter twins (macOS reserves ctrl+←/→) work on the role rows.
			hub.handleInput("\n"); // dive into the rows
			hub.handleInput("p"); // gamma → alpha
			expect(onSwitchPreset).toHaveBeenLastCalledWith("alpha");
			hub.handleInput("P"); // alpha → gamma
			expect(onSwitchPreset).toHaveBeenLastCalledWith("gamma");

			// Outside the Roles view the keys never switch presets.
			hub.handleInput(LEFT); // back to the sidebar
			hub.handleInput(DOWN); // Roles → All models
			hub.handleInput(CTRL_RIGHT);
			expect(onSwitchPreset).toHaveBeenCalledTimes(6);
		});

		test("picking a role lands the arrows on the model rows, keeping the assignment flow", () => {
			const a = makeModel("test", "model-a");
			const b = makeModel("test", "model-b");
			const { hub, onAssign } = createHub({ models: [a, b], scoped: true });

			hub.handleInput(UP); // All models → Roles
			hub.handleInput("\n"); // dive into the rows
			hub.handleInput("\n"); // pick a model for DEFAULT
			expect(normalize(hub.render(220))).toContain("Assigning DEFAULT");

			hub.handleInput(DOWN); // moves through the models, not the sidebar
			hub.handleInput("\n");
			expect(onAssign).toHaveBeenCalledTimes(1);
			expect(onAssign.mock.calls[0]?.[1]).toBe("default");
			expect(onAssign.mock.calls[0]?.[3]).toBe("test/model-b");
		});
	});

	describe("assignment strips", () => {
		test("Enter opens the role strip; assigning persists the global role and opens the thinking strip", () => {
			const model = getBundledModel("openai", "gpt-5.5");
			if (!model) throw new Error("Expected bundled model openai/gpt-5.5");
			const { hub, settings } = createHub({ models: [model], scoped: true });

			hub.handleInput("\n"); // sidebar → model list
			hub.handleInput("\n");
			const strip = footerLine(hub.render(220));
			expect(strip).toContain("default");
			expect(strip).toContain("retry-fallback");

			hub.handleInput("\n"); // assign to default (first chip)
			expect(settings.getGlobalModelRole("default")).toBe(`${model.provider}/${model.id}`);
			expect(settings.getModelRoleProvenance("default")).toBe("global");

			// The thinking strip follows immediately, scoped to the model's
			// real ladder: gpt-5.5 tops out at xhigh — no invented max tier.
			const thinking = footerLine(hub.render(220));
			expect(thinking).toContain("inherit");
			expect(thinking).toContain("xhigh");
			expect(thinking).not.toContain("max");
		});
		test("a model with no reasoning surface is assigned without a thinking strip", () => {
			// inherit/off/auto are all no-ops for an STT/TTS/image model, so the
			// assignment completes instead of parking on a dead strip (#13111).
			const model = makeModel("local", "fluid-speech-pro", 128_000, undefined, "stt");
			const { hub, onAssign } = createHub({ models: [model], scoped: true });

			hub.handleInput("\n"); // Sidebar → model list.
			hub.handleInput("\n");
			expect(footerLine(hub.render(220))).toContain("dictation");

			hub.handleInput("\n"); // assign to dictation (first chip)
			expect(onAssign).toHaveBeenCalledTimes(1);
			expect(onAssign.mock.calls[0]?.[1]).toBe("dictation");
			expect(onAssign.mock.calls[0]?.[2]).toBe(ThinkingLevel.Inherit);
			const footer = footerLine(hub.render(220));
			expect(footer).not.toContain("inherit");
			expect(footer).not.toContain("auto");
		});
		test("t and its hint stay inert on a role row whose model cannot reason", () => {
			const model = makeModel("local", "fluid-speech-pro", 128_000, undefined, "stt");
			const settings = Settings.isolated({
				modelRoles: { dictation: "local/fluid-speech-pro" },
			});
			const { hub } = createHub({ models: [model], scoped: true, settings });

			hub.handleInput(UP); // All models → Roles.
			hub.handleInput("\n"); // Dive into the role rows.
			const selected = () =>
				hub
					.render(220)
					.map(line => stripVTControlCharacters(line))
					.find(line => line.includes("❯")) ?? "";
			for (let step = 0; step < 20 && !selected().includes("DICTATION"); step++) hub.handleInput(DOWN);
			expect(selected()).toContain("DICTATION");

			expect(footerLine(hub.render(220))).not.toContain("t thinking");
			hub.handleInput("t");
			expect(footerLine(hub.render(220))).not.toContain("inherit");
		});
		test("a reasoner without an effort ladder keeps the always-on levels", () => {
			// `thinking: undefined` means "no dial", not "no thinking": off and
			// auto still change what the model does, so the strip must open.
			const model = getBundledModel("xai", "grok-code-fast-1");
			if (!model) throw new Error("Expected bundled model xai/grok-code-fast-1");
			const { hub } = createHub({ models: [model], scoped: true });

			hub.handleInput("\n"); // Sidebar → model list.
			hub.handleInput("\n");
			hub.handleInput("\n"); // assign to default (first chip)
			const thinking = footerLine(hub.render(220));
			expect(thinking).toContain("inherit");
			expect(thinking).toContain("off");
			expect(thinking).toContain("auto");
			expect(thinking).not.toContain("high");
		});
		test("awaits an async default assignment and does not recommit its preselected thinking", async () => {
			const model = getBundledModel("openai", "gpt-5.5");
			if (!model) throw new Error("Expected bundled model openai/gpt-5.5");
			const assignment = Promise.withResolvers<boolean>();
			const onAssign = vi.fn(() => assignment.promise);
			const { hub } = createHub({
				models: [model],
				scoped: true,
				callbacks: { onAssign },
			});

			hub.handleInput("\n"); // Sidebar → model list.
			hub.handleInput("\n"); // Open role strip.
			hub.handleInput("\n"); // Assign default.
			expect(onAssign).toHaveBeenCalledTimes(1);
			expect(normalize(hub.render(220))).toContain("Applying model");

			hub.handleInput("\n"); // A repeated Enter while persistence is pending is ignored.
			expect(onAssign).toHaveBeenCalledTimes(1);

			assignment.resolve(true);
			await assignment.promise;
			await Promise.resolve();
			expect(footerLine(hub.render(220))).toContain("inherit");

			hub.handleInput("\n"); // Confirming unchanged thinking only closes the strip.
			expect(onAssign).toHaveBeenCalledTimes(1);
		});
		test("does not open thinking controls when an async assignment is rejected", async () => {
			const model = getBundledModel("openai", "gpt-5.5");
			if (!model) throw new Error("Expected bundled model openai/gpt-5.5");
			const assignment = Promise.withResolvers<boolean>();
			const onAssign = vi.fn(() => assignment.promise);
			const { hub } = createHub({
				models: [model],
				scoped: true,
				callbacks: { onAssign },
			});

			hub.handleInput("\n"); // Sidebar → model list.
			hub.handleInput("\n");
			hub.handleInput("\n");
			assignment.resolve(false);
			await assignment.promise;
			await Promise.resolve();

			expect(onAssign).toHaveBeenCalledTimes(1);
			expect(footerLine(hub.render(220))).not.toContain("inherit");
		});
		test("hides thinking chips while a changed level is being applied", async () => {
			const model = getBundledModel("openai", "gpt-5.5");
			if (!model) throw new Error("Expected bundled model openai/gpt-5.5");
			const thinking = Promise.withResolvers<boolean>();
			let assignments = 0;
			const onAssign = vi.fn(() => (++assignments === 1 ? true : thinking.promise));
			const { hub } = createHub({
				models: [model],
				scoped: true,
				callbacks: { onAssign },
			});

			hub.handleInput("\n"); // Sidebar → model list.
			hub.handleInput("\n");
			hub.handleInput("\n");
			hub.handleInput("\x1b[C"); // Inherit → off.
			hub.handleInput("\n");

			expect(normalize(hub.render(220))).toContain("Applying model");
			expect(footerLine(hub.render(220))).not.toContain("inherit");

			thinking.resolve(true);
			await thinking.promise;
			await Promise.resolve();
			expect(onAssign).toHaveBeenCalledTimes(2);
		});
		test("auto-selected roles remain assignable when the selected scope has no stored role", () => {
			const model = makeModel("test", "claude-haiku-4.5");
			const settings = Settings.isolated({});
			const { hub } = createHub({ models: [model], scoped: true, settings });
			expect(normalize(hub.render(220))).toContain("○ smol");

			hub.handleInput("\n"); // Sidebar → model list.
			hub.handleInput("\n");
			hub.handleInput(DOWN); // default → smol
			hub.handleInput("\n");

			expect(settings.getGlobalModelRole("smol")).toBe(`${model.provider}/${model.id}`);
			expect(settings.getModelRoleProvenance("smol")).toBe("global");
		});

		test("global assignments preserve thinking from the global role instead of the project override", () => {
			const configuredModel = getBundledModel("openai", "gpt-5.5");
			const targetModel = getBundledModel("openai", "gpt-5.6");
			if (!configuredModel || !targetModel) {
				throw new Error("Expected bundled OpenAI models for scoped thinking test");
			}
			const selector = `${configuredModel.provider}/${configuredModel.id}`;
			const settings = persistedSettings({ modelRoleStorage: "project" });
			settings.setModelRole("smol", `${selector}:low,missing/unavailable:high`, { preserveRuntime: true });
			settings.setModelRole("default", "@smol", { preserveRuntime: true });
			settings.setProjectModelRole("smol", `${selector}:high`, { preserveRuntime: true });
			settings.setProjectModelRole("default", "@smol", { preserveRuntime: true });
			const { hub, source } = createHub({ models: [configuredModel, targetModel], scoped: true, settings });
			expect(source.selectionScope).toBe("global");

			for (const ch of targetModel.id) hub.handleInput(ch);
			hub.handleInput("\n"); // Open the role strip for gpt-5.6.
			hub.handleInput("\n"); // Assign default from the global role's resolved thinking.

			const assigned = `${targetModel.provider}/${targetModel.id}:low`;
			expect(settings.getGlobalModelRole("default")).toBe(assigned);
			expect(settings.getGlobalModelRole("smol")).toBe(`${selector}:low,missing/unavailable:high`);
			expect(settings.getProjectModelRole("default")).toBe("@smol");
			expect(settings.getProjectModelRole("smol")).toBe(`${selector}:high`);
			expect(settings.getModelRole("default")).toBe("@smol");
			hub.handleInput("\n"); // Confirm the already committed thinking level.
			expect(settings.getGlobalModelRole("default")).toBe(assigned);
		});

		test("project-scope alias falls back to the global role when the project role is absent", () => {
			const configuredModel = getBundledModel("openai", "gpt-5.5");
			const targetModel = getBundledModel("openai", "gpt-5.6");
			if (!configuredModel || !targetModel) {
				throw new Error("Expected bundled OpenAI models for project alias fallback test");
			}
			const selector = `${configuredModel.provider}/${configuredModel.id}`;
			const target = `${targetModel.provider}/${targetModel.id}:low`;
			const globalSmol = `${selector}:low,missing/unavailable:high`;

			const fresh = () => {
				const settings = persistedSettings({ modelRoleStorage: "project" });
				// Global smol selects a concrete model with :low plus an unavailable
				// fallback — the alias must resolve to this, not built-in priority.
				settings.setModelRole("smol", globalSmol, { preserveRuntime: true });
				// Global default also points at @smol — another project/effective
				// conflict that would expose merged-resolution contamination if the
				// alias lookup consulted merged settings instead of project-first.
				settings.setModelRole("default", "@smol", { preserveRuntime: true });
				// Project default is @smol; project smol is absent — the alias must
				// fall back to the global smol, not built-in priority defaults.
				settings.setProjectModelRole("default", "@smol", { preserveRuntime: true });
				return settings;
			};

			const display = fresh();
			const displayHub = createHub({
				models: [configuredModel, targetModel],
				scoped: true,
				settings: display,
				hub: { initialScope: "project" },
			});
			expect(displayHub.source.selectionScope).toBe("project");
			displayHub.hub.handleInput(UP);
			const defaultRow = roleRow(displayHub.hub, "DEFAULT");
			expect(defaultRow).toContain(configuredModel.id);
			expect(defaultRow).toContain("low");
			expect(configuredAssignment(defaultRow, configuredModel.id)).toBe(true);

			const classify = fresh();
			const classifyHub = createHub({
				models: [configuredModel, targetModel],
				scoped: true,
				settings: classify,
				hub: { initialScope: "project" },
			});
			for (const ch of configuredModel.id) classifyHub.hub.handleInput(ch);
			classifyHub.hub.handleInput("\n"); // Role strip for the model @smol resolves to.
			classifyHub.hub.handleInput("\n"); // Default is assigned here, so this clears the project role.
			expect(classify.getProjectModelRole("default")).toBeUndefined();
			expect(classify.getGlobalModelRole("default")).toBe("@smol");
			expect(classify.getGlobalModelRole("smol")).toBe(globalSmol);
			expect(classify.getProjectModelRole("smol")).toBeUndefined();

			const assign = fresh();
			const assignHub = createHub({
				models: [configuredModel, targetModel],
				scoped: true,
				settings: assign,
				hub: { initialScope: "project" },
			});
			for (const ch of targetModel.id) assignHub.hub.handleInput(ch);
			assignHub.hub.handleInput("\n");
			assignHub.hub.handleInput("\n"); // Assign project default, preserving global smol's :low.
			expect(assign.getProjectModelRole("default")).toBe(target);
			expect(assign.getGlobalModelRole("default")).toBe("@smol");
			expect(assign.getGlobalModelRole("smol")).toBe(globalSmol);
			expect(assign.getProjectModelRole("smol")).toBeUndefined();
		});

		test("renders max as a real final tier on max-capable models (gpt-5.6)", () => {
			const model = getBundledModel("openai", "gpt-5.6");
			if (!model) throw new Error("Expected bundled model openai/gpt-5.6");
			const { hub } = createHub({ models: [model], scoped: true });

			hub.handleInput("\n"); // Sidebar → model list.
			hub.handleInput("\n");
			hub.handleInput("\n");
			const thinking = footerLine(hub.render(220));
			expect(thinking).toContain("xhigh");
			expect(thinking).toContain("max");
			// Persistent is an opt-in Codex mode, never invented for a model that lacks it.
			expect(thinking).not.toContain("persistent");
		});

		test("renders persistent after max on Codex models that offer it (gpt-6.3-astra)", () => {
			const model = getBundledModel("openai-codex", "gpt-6.3-astra");
			if (!model) throw new Error("Expected bundled model openai-codex/gpt-6.3-astra");
			const { hub } = createHub({ models: [model], scoped: true });

			hub.handleInput("\n"); // Sidebar → model list.
			hub.handleInput("\n");
			hub.handleInput("\n");
			const thinking = footerLine(hub.render(220));
			expect(thinking).toContain("max");
			expect(thinking).toContain("persistent");
			expect(thinking).not.toContain("ultra");
		});

		// #21016: the strip resolved level glyphs from the unicode table, ignoring the theme's preset.
		test("thinking strip chips draw the theme's symbol preset", async () => {
			const previous = currentTheme().symbols.preset;
			initTheme({ symbolPreset: "ascii" });
			try {
				const model = getBundledModel("openai", "gpt-5.6");
				if (!model) throw new Error("Expected bundled model openai/gpt-5.6");
				const { hub } = createHub({ models: [model], scoped: true });
				hub.handleInput("\n");
				hub.handleInput("\n");
				hub.handleInput("\n");
				const thinking = footerLine(hub.render(220));
				expect(thinking).toContain("[med] medium");
				expect(thinking).toContain("[high] high");
				expect(thinking).not.toContain("◑");
			} finally {
				await setSymbolPreset(previous);
			}
		});

		test("Enter on a chip already holding this model unassigns it", () => {
			const model = makeModel("test", "toggled-model");
			const settings = persistedSettings({ modelRoles: { smol: "test/toggled-model" } });
			const { hub } = createHub({ models: [model], scoped: true, settings });

			hub.handleInput("\n"); // Sidebar → model list.
			hub.handleInput("\n"); // role strip
			hub.handleInput(DOWN); // default → smol chip (down moves right)
			hub.handleInput("\n");

			expect(settings.getGlobalModelRole("smol")).toBeUndefined();
			expect(settings.getModelRole("smol")).toBeUndefined();
			// Toggle closes the strip without a thinking step.
			expect(footerLine(hub.render(220))).not.toContain("inherit");
		});

		test("role strip offers only roles the model can fill", () => {
			const chat = makeModel("test", "chat-model");
			const search = makeModel("web", "perplexity", 128_000, undefined, "search");
			const { hub } = createHub({ models: [chat, search], scoped: true });
			hub.handleInput("\t");

			for (const ch of "chat-model") hub.handleInput(ch);
			hub.handleInput("\n");
			const chatStrip = footerLine(hub.render(400));
			expect(chatStrip).toContain("default");
			expect(chatStrip).toContain("smol");
			expect(chatStrip).toContain("judge");
			expect(chatStrip).toContain("retry-fallback");
			expect(chatStrip).not.toContain("image");
			expect(chatStrip).not.toContain("web");
			expect(chatStrip).not.toContain("speech");
			expect(chatStrip).not.toContain("dictation");
			hub.handleInput(ESC);

			hub.handleInput(ESC); // clear query
			for (const ch of "perplexity") hub.handleInput(ch);
			hub.handleInput("\n");
			const searchStrip = footerLine(hub.render(400));
			expect(searchStrip).toContain("web");
			// Fallback chains feed chat-section roles: a search model is no chain key.
			expect(searchStrip).not.toContain("fallbacks:");
			expect(searchStrip).not.toContain("default");
			expect(searchStrip).not.toContain("smol");
			expect(searchStrip).not.toContain("judge");
			expect(searchStrip).not.toContain("retry-fallback");
		});

		test("retry-fallback chip appends the model to the default chain without a thinking strip", () => {
			const model = makeModel("test", "retry-fallback-model");
			const { hub, settings } = createHub({ models: [model], scoped: true });

			hub.handleInput("\n"); // Sidebar → model list.
			hub.handleInput("\n");
			hub.handleInput(LEFT); // wraps to the trailing retry-fallback chip
			hub.handleInput("\n");

			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).default).toEqual(["test/retry-fallback-model"]);
			expect(settings.getGlobalModelRole("default")).toBeUndefined();
			expect(footerLine(hub.render(220))).not.toContain("inherit");

			// A second registration of the same model is a no-op, not a duplicate.
			hub.handleInput("\n");
			hub.handleInput(LEFT);
			hub.handleInput("\n");
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).default).toEqual(["test/retry-fallback-model"]);
		});

		test("overflowing role strip scrolls left so the selected chip stays visible", () => {
			const model = makeModel("test", "narrow-strip-model");
			const { hub } = createHub({ models: [model], scoped: true });

			hub.handleInput("\n"); // Sidebar → model list.
			hub.handleInput("\n"); // open the role strip
			// At full width every chip fits and no left ellipsis appears.
			expect(footerLine(hub.render(220))).not.toContain("…");

			hub.handleInput(LEFT); // wrap to the trailing retry-fallback chip
			const narrow = footerLine(hub.render(80));
			expect(narrow).toContain("[ retry-fallback ]");
			expect(narrow).toContain("…");

			// Back on the first chip the window resets — no leading ellipsis.
			hub.handleInput("\x1b[C"); // wrap right back to the first chip
			const reset = footerLine(hub.render(80));
			expect(reset).toContain("[ default");
			expect(reset.trimStart().startsWith("…")).toBe(false);
		});
	});

	describe("selection scope", () => {
		const scopeModels = () => [
			makeModel("test", "global-default"),
			makeModel("test", "session-default"),
			makeModel("test", "other-model"),
		];

		function layeredSettings(): Settings {
			const settings = Settings.isolated({});
			settings.setModelRole("default", "test/global-default", { preserveRuntime: true });
			settings.setModelRole("smol", "test/global-default", { preserveRuntime: true });
			settings.overrideModelRoles({
				default: "test/session-default",
				smol: "test/session-default",
			});
			cfgRetryFallbackChains.set(settings, { default: ["test/global-default"] });
			cfgRetryFallbackChains.override(settings, { default: ["test/session-default"] });
			cfgCycleOrder.set(settings, ["default", "smol"]);
			cfgCycleOrder.override(settings, ["slow"]);
			return settings;
		}

		function cyclePreview(hub: LayerTerminal): string {
			return (
				hub
					.render(220)
					.map(line => stripVTControlCharacters(line))
					.find(line => line.includes("cycle:")) ?? ""
			);
		}

		test("global and session scopes show their own roles, fallbacks, and cycle", () => {
			const globalHub = createHub({ models: scopeModels(), scoped: true, settings: layeredSettings() });
			expect(globalHub.source.selectionScope).toBe("global");
			globalHub.hub.handleInput(UP);
			expect(configuredAssignment(roleRow(globalHub.hub, "DEFAULT"), "global-default")).toBe(true);
			expect(configuredAssignment(roleRow(globalHub.hub, "DEFAULT"), "session-default")).toBe(false);
			expect(configuredAssignment(roleRow(globalHub.hub, "SMOL"), "global-default")).toBe(true);
			expect(normalize(globalHub.hub.render(220))).toContain("↳ test/global-default");
			expect(normalize(globalHub.hub.render(220))).not.toContain("↳ test/session-default");
			const globalCycle = cyclePreview(globalHub.hub);
			expect(globalCycle.indexOf("default")).toBeGreaterThan(-1);
			expect(globalCycle.indexOf("default")).toBeLessThan(globalCycle.indexOf("smol"));
			expect(globalCycle).not.toContain("slow");
			expect(footerLine(globalHub.hub.render(220))).not.toContain("switch active model");

			const sessionHub = createHub({
				models: scopeModels(),
				scoped: true,
				settings: layeredSettings(),
				hub: { initialScope: "session" },
			});
			expect(sessionHub.source.selectionScope).toBe("session");
			sessionHub.hub.handleInput(UP);
			sessionHub.hub.handleInput("\n");
			expect(configuredAssignment(roleRow(sessionHub.hub, "DEFAULT"), "session-default")).toBe(true);
			expect(configuredAssignment(roleRow(sessionHub.hub, "DEFAULT"), "global-default")).toBe(false);
			expect(configuredAssignment(roleRow(sessionHub.hub, "SMOL"), "session-default")).toBe(true);
			expect(normalize(sessionHub.hub.render(220))).toContain("↳ test/session-default");
			expect(normalize(sessionHub.hub.render(220))).not.toContain("↳ test/global-default");
			const sessionCycle = cyclePreview(sessionHub.hub);
			expect(sessionCycle).toContain("slow");
			expect(sessionCycle).not.toContain("default");
			expect(sessionCycle).not.toContain("smol");
			expect(footerLine(sessionHub.hub.render(220))).toContain("⏎ switch active model");
		});

		test("global and session role edits stay on their settings layer", () => {
			const globalSettings = layeredSettings();
			const globalHub = createHub({ models: scopeModels(), scoped: true, settings: globalSettings });
			for (const ch of "global-default") globalHub.hub.handleInput(ch);
			globalHub.hub.handleInput("\n");
			globalHub.hub.handleInput(DOWN); // default → smol, both assigned to this model
			globalHub.hub.handleInput("\n");
			expect(globalSettings.getGlobalModelRole("smol")).toBeUndefined();
			expect(globalSettings.getModelRole("smol")).toBe("test/session-default");
			expect(globalSettings.getGlobalModelRole("default")).toBe("test/global-default");

			const sessionSettings = layeredSettings();
			const sessionHub = createHub({
				models: scopeModels(),
				scoped: true,
				settings: sessionSettings,
				hub: { initialScope: "session" },
			});
			openRoles(sessionHub.hub);
			sessionHub.hub.handleInput("x"); // Session default cannot be cleared.
			expect(sessionSettings.getModelRole("default")).toBe("test/session-default");
			expect(sessionSettings.getGlobalModelRole("default")).toBe("test/global-default");

			sessionHub.hub.handleInput(LEFT);
			sessionHub.hub.handleInput(DOWN); // Roles → All models
			for (const ch of "other-model") sessionHub.hub.handleInput(ch);
			sessionHub.hub.handleInput("\n");
			expect(footerLine(sessionHub.hub.render(220))).toContain("switch active model");
			sessionHub.hub.handleInput("\n");
			expect(sessionSettings.getModelRole("default")).toBe("test/other-model");
			expect(sessionSettings.getModelRoleProvenance("default")).toBe("runtime");
			expect(sessionSettings.getGlobalModelRole("default")).toBe("test/global-default");

			const clearSmol = layeredSettings();
			const clearHub = createHub({
				models: scopeModels(),
				scoped: true,
				settings: clearSmol,
				hub: { initialScope: "session" },
			});
			for (const ch of "session-default") clearHub.hub.handleInput(ch);
			clearHub.hub.handleInput("\n");
			clearHub.hub.handleInput(DOWN); // default → smol
			clearHub.hub.handleInput("\n");
			expect(clearSmol.getModelRole("smol")).toBeUndefined();
			expect(clearSmol.getModelRoleProvenance("smol")).toBe("runtime");
			expect(clearSmol.getGlobalModelRole("smol")).toBe("test/global-default");
		});

		test("session fallback and cycle edits do not change persisted global settings", () => {
			const globalSettings = layeredSettings();
			const globalHub = createHub({ models: scopeModels(), scoped: true, settings: globalSettings });
			openRoles(globalHub.hub);
			globalHub.hub.handleInput("c");
			expect(globalSettings.getTrustedGlobal(cfgCycleOrder)).toEqual(["smol"]);
			expect(cfgCycleOrder.get(globalSettings)).toEqual(["slow"]);

			globalHub.hub.handleInput("f");
			for (const ch of "other-model") globalHub.hub.handleInput(ch);
			globalHub.hub.handleInput("\n");
			expect(globalSettings.getTrustedGlobal(cfgRetryFallbackChains).default).toEqual([
				"test/global-default",
				"test/other-model",
			]);
			expect(cfgRetryFallbackChains.get(globalSettings).default).toEqual(["test/session-default"]);

			const sessionSettings = layeredSettings();
			const sessionHub = createHub({
				models: scopeModels(),
				scoped: true,
				settings: sessionSettings,
				hub: { initialScope: "session" },
			});
			openRoles(sessionHub.hub);
			sessionHub.hub.handleInput("c");
			expect(cfgCycleOrder.get(sessionSettings)).toEqual(["slow", "default"]);
			expect(sessionSettings.getTrustedGlobal(cfgCycleOrder)).toEqual(["default", "smol"]);

			sessionHub.hub.handleInput("f");
			for (const ch of "other-model") sessionHub.hub.handleInput(ch);
			sessionHub.hub.handleInput("\n");
			expect(cfgRetryFallbackChains.get(sessionSettings).default).toEqual([
				"test/session-default",
				"test/other-model",
			]);
			expect(sessionSettings.getTrustedGlobal(cfgRetryFallbackChains).default).toEqual(["test/global-default"]);
		});

		test("Ctrl+S cycles the selection scope and dismisses an open strip", () => {
			const projectSettings = persistedSettings({ modelRoleStorage: "project" });
			const projectHub = createHub({
				models: [makeModel("test", "scope-model")],
				scoped: true,
				settings: projectSettings,
			});
			expect(projectHub.source.selectionScope).toBe("global");
			expect(normalize(projectHub.hub.render(220))).toContain("Project");
			projectHub.hub.handleInput("\n");
			projectHub.hub.handleInput("\n");
			expect(footerLine(projectHub.hub.render(220))).toContain("retry-fallback");

			projectHub.hub.handleInput(CTRL_S);
			expect(projectHub.source.selectionScope).toBe("session");
			expect(footerLine(projectHub.hub.render(220))).not.toContain("retry-fallback");

			projectHub.hub.handleInput(CTRL_S);
			expect(projectHub.source.selectionScope).toBe("project");

			projectHub.hub.handleInput(CTRL_S);
			expect(projectHub.source.selectionScope).toBe("global");

			const globalOnly = createHub({ models: [makeModel("test", "scope-model")], scoped: true });
			expect(normalize(globalOnly.hub.render(220))).not.toContain("Project");
			globalOnly.hub.handleInput(CTRL_S);
			expect(globalOnly.source.selectionScope).toBe("session");
			globalOnly.hub.handleInput(CTRL_S);
			expect(globalOnly.source.selectionScope).toBe("global");
		});

		test("clicking the scope row selects that scope", () => {
			const settings = persistedSettings({ modelRoleStorage: "project" });
			const { hub, source } = createHub({
				models: [makeModel("test", "scope-model")],
				scoped: true,
				settings,
			});
			clickScope(hub, "Session");
			expect(source.selectionScope).toBe("session");
			clickScope(hub, "Project");
			expect(source.selectionScope).toBe("project");
			clickScope(hub, "Global");
			expect(source.selectionScope).toBe("global");
			clickScope(hub, "Global");
			expect(source.selectionScope).toBe("global");
		});

		test("a pending assignment blocks scope changes", async () => {
			const model = makeModel("test", "pending-model");
			const assignment = Promise.withResolvers<boolean>();
			const onAssign = () => assignment.promise;
			const settings = persistedSettings({
				modelRoleStorage: "project",
				modelRoles: { smol: "test/pending-model" },
			});
			const { hub, source } = createHub({
				models: [model],
				scoped: true,
				settings,
				callbacks: { onAssign },
			});

			hub.handleInput("\n");
			hub.handleInput("\n");
			hub.handleInput("\n");
			expect(source.selectionScope).toBe("global");

			hub.handleInput(CTRL_S);
			clickScope(hub, "Session");
			clickScope(hub, "Project");
			expect(source.selectionScope).toBe("global");
			expect(settings.getGlobalModelRole("smol")).toBe("test/pending-model");

			assignment.resolve(true);
			await assignment.promise;
			await Promise.resolve();
			hub.handleInput(CTRL_S);
			expect(source.selectionScope).toBe("session");
		});

		test("session runtime tombstones stay isolated from global and project roles", () => {
			const settings = persistedSettings({ modelRoleStorage: "project" });
			settings.setModelRole("smol", "test/global-kept", { preserveRuntime: true });
			settings.setProjectModelRole("smol", "test/project-kept", { preserveRuntime: true });
			settings.overrideModelRoles({ smol: null, slow: "test/session-live" });
			const models = [
				makeModel("test", "global-kept"),
				makeModel("test", "project-kept"),
				makeModel("test", "session-live"),
			];
			const { hub, source } = createHub({ models, scoped: true, settings });

			hub.handleInput(UP);
			expect(source.selectionScope).toBe("global");
			expect(configuredAssignment(roleRow(hub, "SMOL"), "global-kept")).toBe(true);
			expect(configuredAssignment(roleRow(hub, "SLOW"), "session-live")).toBe(false);

			hub.handleInput(CTRL_S);
			expect(source.selectionScope).toBe("session");
			expect(configuredAssignment(roleRow(hub, "SMOL"), "global-kept")).toBe(false);
			expect(configuredAssignment(roleRow(hub, "SMOL"), "project-kept")).toBe(false);
			expect(configuredAssignment(roleRow(hub, "SLOW"), "session-live")).toBe(true);

			hub.handleInput(CTRL_S);
			expect(source.selectionScope).toBe("project");
			expect(configuredAssignment(roleRow(hub, "SMOL"), "project-kept")).toBe(true);
			expect(configuredAssignment(roleRow(hub, "SLOW"), "session-live")).toBe(false);

			expect(settings.getGlobalModelRole("smol")).toBe("test/global-kept");
			expect(settings.getProjectModelRole("smol")).toBe("test/project-kept");
			expect(settings.getModelRole("smol")).toBeUndefined();
			expect(settings.getModelRoleProvenance("smol")).toBe("runtime");
			expect(settings.getModelRole("slow")).toBe("test/session-live");
			expect(settings.getGlobalModelRole("slow")).toBeUndefined();
			expect(settings.getProjectModelRole("slow")).toBeUndefined();
		});

		test("clearing an inherited fallback masks it only in Session", () => {
			const settings = persistedSettings({
				fallbackChains: { default: ["test/inherited-fallback"] },
			});
			const { hub, source } = createHub({
				models: [makeModel("test", "inherited-fallback")],
				scoped: true,
				settings,
			});
			hub.handleInput(CTRL_S);
			openRoles(hub);
			hub.handleInput(DOWN);
			hub.handleInput("x");
			expect(cfgRetryFallbackChains.get(settings).default).toEqual([]);
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).default).toEqual(["test/inherited-fallback"]);
			expect(normalize(hub.render(220))).not.toContain("↳ test/inherited-fallback");
			hub.handleInput(CTRL_S);
			expect(source.selectionScope).toBe("global");
			expect(normalize(hub.render(220))).toContain("↳ test/inherited-fallback");
		});

		test("Global keeps custom roles editable when Session masks them", () => {
			const settings = persistedSettings({ modelRoles: { reviewer: "test/custom-model" } });
			settings.overrideModelRoles({ reviewer: null });
			const { hub, source } = createHub({
				models: [makeModel("test", "custom-model")],
				scoped: true,
				settings,
			});
			expect(source.knownRoleIds).toContain("reviewer");
			openRoles(hub);
			const lines = hub.render(220).map(line => stripVTControlCharacters(line));
			const row = lines.findIndex(line => line.includes("reviewer"));
			expect(row).toBeGreaterThan(0);
			const column = lines[row]?.indexOf("reviewer") ?? -1;
			expect(column).toBeGreaterThan(0);
			hub.handleInput(`\x1b[<0;${column + 1};${row + 1}M`);
			hub.handleInput("x");
			expect(settings.getGlobalModelRole("reviewer")).toBeUndefined();
			expect(settings.getModelRoleProvenance("reviewer")).toBe("runtime");
			expect(settings.getModelRole("reviewer")).toBeUndefined();
		});
	});

	describe("native Judge routes", () => {
		const ctrlR = "\x12";
		const ctrlT = "\x14";
		const native = (id: string, extra: Partial<Model> = {}) =>
			buildModel({
				...makeModel("fixture", id),
				api: "typesafe",
				kind: "judge",
				supportsTools: false,
				...extra,
			});
		const pickerProps = hubPickerProps;
		const selectJudge = (hub: LayerTerminal, open = true) => {
			if (open) openRoles(hub);
			hubEvent(hub, { type: "action", act: "tab", value: "kind" });
			const row = pickerProps(hub).items?.find(item => item.id === "role:judge");
			if (!row) throw new Error("Judge role is missing");
			hubEvent(hub, { type: "select", item: row.id });
		};
		const replaceInput = (hub: LayerTerminal, value: string) => {
			hub.handleInput("\x01");
			hub.handleInput("\x0b");
			hubState(hub).paste(value);
		};
		const settle = async (result: unknown) => {
			await result;
			await Promise.resolve();
		};

		const fillNativeCreate = (hub: LayerTerminal, draft: NativeJudgeRouteDraft, stopAt = "token"): void => {
			hubEvent(hub, { type: "action", act: "nativeJudgeCreate" });
			if (stopAt === "provider") return;
			hubState(hub).paste(draft.provider);
			hub.handleInput("\n");
			if (stopAt === "id") return;
			hubState(hub).paste(draft.id);
			hub.handleInput("\n");
			if (stopAt === "protocol") return;
			hubEvent(hub, { type: "activate", item: draft.api });
			if (stopAt === "baseUrl") return;
			hubState(hub).paste(draft.baseUrl);
			hub.handleInput("\n");
			if (stopAt === "requestModelId") return;
			if (draft.requestModelId) hubState(hub).paste(draft.requestModelId);
			hub.handleInput("\n");
			if (stopAt === "expectedResponseModelId") return;
			if (draft.expectedResponseModelId) hubState(hub).paste(draft.expectedResponseModelId);
			hub.handleInput("\n");
		};

		for (const api of Object.keys(JUDGMENT_API_PATHS) as JudgmentApi[]) {
			test(`creates an uncataloged ${api} candidate but requires a separate primary assignment`, async () => {
				let models: Model[] = [];
				const draft: NativeJudgeRouteDraft = {
					provider: "new-native",
					id: "nested/judge/selector",
					api,
					baseUrl:
						api === "workers-ai-systemone"
							? "https://api.cloudflare.com/client/v4/accounts/<account>/ai/run"
							: "https://native.example/proxy",
					requestModelId: "upstream/native/judge",
					expectedResponseModelId: "producer/judge-v2",
				};
				const create = vi.fn<NonNullable<ModelHubCallbacks["onCreateNativeJudgeRoute"]>>(async route => {
					const saved = native(route.id, route);
					models = [saved];
					return saved;
				});
				const credentials = vi.fn<NonNullable<ModelHubCallbacks["onSaveNativeJudgeCredential"]>>();
				const settings = persistedSettings({ modelRoles: { judge: "missing-provider/missing" } });
				const { hub, onAssign } = createHub({
					models: () => models,
					settings,
					callbacks: { onCreateNativeJudgeRoute: create, onSaveNativeJudgeCredential: credentials },
				});
				selectJudge(hub);
				expect(pickerProps(hub).actions).toContainEqual(
					expect.objectContaining({ id: "nativeJudgeCreate", label: "Add native Judge model" }),
				);
				hub.handleInput("\n");
				expect(pickerProps(hub).selected).toBeNull();
				expect(pickerProps(hub).actions?.some(action => action.id === "nativeJudgeCreate")).toBe(true);
				fillNativeCreate(hub, draft);
				expect(nativeFormOpen(hub)).toBe(true);
				hubEvent(hub, { type: "action", act: "nativeRouteSubmit" });
				await settle(create.mock.results[0]!.value);
				expect(create).toHaveBeenCalledWith(draft);
				expect(credentials).not.toHaveBeenCalled();
				expect(onAssign).not.toHaveBeenCalled();
				expect(settings.getGlobalModelRole("judge")).toBe("missing-provider/missing");
				expect(settings.getTrustedGlobal(cfgRetryFallbackChains).judge).toBeUndefined();
				expect(pickerProps(hub).selected).toBe("new-native/nested/judge/selector");
				hub.handleInput("\n");
				expect(onAssign).toHaveBeenCalledTimes(1);
				expect(onAssign.mock.calls[0]?.[0]).toBe(models[0]);
				expect(settings.getGlobalModelRole("judge")).toBe("new-native/nested/judge/selector");
			});
		}

		for (const target of ["append", "replace"] as const) {
			test(`creation preserves the pending ${target} fallback target and every existing selector until Enter`, async () => {
				let models = [native("primary"), native("backup", { api: "openrouter-decisions" })];
				const chain = ["fixture/backup:high", "fixture/primary:low"];
				const settings = persistedSettings({
					modelRoles: { judge: "fixture/primary" },
					fallbackChains: { judge: chain },
				});
				const create = vi.fn<NonNullable<ModelHubCallbacks["onCreateNativeJudgeRoute"]>>(async draft => {
					const saved = native(draft.id, draft);
					models = [...models, saved];
					return saved;
				});
				const { hub, onAssign } = createHub({
					models: () => models,
					settings,
					callbacks: { onCreateNativeJudgeRoute: create },
				});
				selectJudge(hub);
				if (target === "append") hub.handleInput("f");
				else {
					hub.handleInput(DOWN);
					hub.handleInput("\n");
				}
				fillNativeCreate(hub, {
					provider: "new-native",
					id: "nested/backup",
					api: "openai-decisions",
					baseUrl: "https://native.example/v1",
				});
				hub.handleInput("\n");
				await settle(create.mock.results[0]!.value);
				expect(pickerProps(hub).selected).toBe("new-native/nested/backup");
				expect(pickerProps(hub).actions?.find(action => action.id === "assign")?.label).toBe("Pick fallback");
				expect(settings.getTrustedGlobal(cfgRetryFallbackChains).judge).toEqual(chain);
				expect(settings.getGlobalModelRole("judge")).toBe("fixture/primary");
				expect(onAssign).not.toHaveBeenCalled();
				hub.handleInput("\n");
				expect(settings.getTrustedGlobal(cfgRetryFallbackChains).judge).toEqual(
					target === "append"
						? [...chain, "new-native/nested/backup"]
						: ["new-native/nested/backup", "fixture/primary:low"],
				);
				expect(onAssign).not.toHaveBeenCalled();
			});
		}

		for (const stopAt of [
			"provider",
			"id",
			"protocol",
			"baseUrl",
			"requestModelId",
			"expectedResponseModelId",
			"token",
			"accountId",
		]) {
			test(`canceling native creation at ${stopAt} leaves metadata, credentials, and assignments untouched`, () => {
				const primary = native("primary");
				const chain = ["fixture/primary:high"];
				const settings = persistedSettings({
					modelRoles: { judge: "fixture/primary" },
					fallbackChains: { judge: chain },
				});
				const create = vi.fn<NonNullable<ModelHubCallbacks["onCreateNativeJudgeRoute"]>>();
				const credentials = vi.fn<NonNullable<ModelHubCallbacks["onSaveNativeJudgeCredential"]>>();
				const { hub, onAssign } = createHub({
					models: [primary],
					settings,
					callbacks: { onCreateNativeJudgeRoute: create, onSaveNativeJudgeCredential: credentials },
				});
				selectJudge(hub);
				hub.handleInput("f");
				fillNativeCreate(
					hub,
					{
						provider: "new-native",
						id: "@cf/cloudflare/clef",
						api: "workers-ai-systemone",
						baseUrl: "https://api.cloudflare.com/client/v4/accounts/<account>/ai/run",
					},
					stopAt,
				);
				if (stopAt === "accountId") {
					hubState(hub).paste("secret-api-token");
					hub.handleInput("\n");
				}
				hubEvent(hub, { type: "action", act: "close" });
				expect(nativeFormOpen(hub)).toBe(false);
				expect(pickerProps(hub).actions?.find(action => action.id === "assign")?.label).toBe("Pick fallback");
				expect(create).not.toHaveBeenCalled();
				expect(credentials).not.toHaveBeenCalled();
				expect(onAssign).not.toHaveBeenCalled();
				expect(primary.api).toBe("typesafe");
				expect(settings.getGlobalModelRole("judge")).toBe("fixture/primary");
				expect(settings.getTrustedGlobal(cfgRetryFallbackChains).judge).toEqual(chain);
			});
		}

		test("creation is Global-only and its key remains inert in Session and Project", () => {
			const create = vi.fn<NonNullable<ModelHubCallbacks["onCreateNativeJudgeRoute"]>>();
			const { hub } = createHub({
				models: [],
				settings: persistedSettings({ modelRoleStorage: "project", modelRoles: { judge: "missing/model" } }),
				callbacks: { onCreateNativeJudgeRoute: create },
			});
			selectJudge(hub);
			for (const scope of ["Session", "Project"]) {
				clickScope(hub, scope);
				selectJudge(hub, false);
				expect(pickerProps(hub).actions?.some(action => action.id === "nativeJudgeCreate")).toBe(false);
				hub.handleInput("\x0e");
				expect(nativeFormOpen(hub)).toBe(false);
			}
			clickScope(hub, "Global");
			selectJudge(hub, false);
			hub.handleInput("\x0e");
			expect(nativeFormOpen(hub)).toBe(true);
			expect(create).not.toHaveBeenCalled();
		});

		test("create form shows all native protocol names, paths, and Cloudflare account guidance", () => {
			const { hub } = createHub({
				models: [],
				callbacks: { onCreateNativeJudgeRoute: vi.fn() },
			});
			selectJudge(hub);
			fillNativeCreate(
				hub,
				{ provider: "native", id: "judge", api: "typesafe", baseUrl: "https://native.example" },
				"protocol",
			);
			const protocols = normalize(hub.render(220));
			for (const label of ["TypeSafe SystemOne", "OpenRouter Decisions", "OpenAI Decisions", "Workers AI SystemOne"])
				expect(protocols).toContain(label);
			for (const api of Object.keys(JUDGMENT_API_PATHS) as JudgmentApi[]) {
				if (!nativeFormOpen(hub)) throw new Error("Expected the protocol form");
				hubEvent(hub, { type: "activate", item: api });
				expect(normalize(hub.render(220))).toContain(JUDGMENT_API_PATHS[api]);
				if (api === "workers-ai-systemone") expect(normalize(hub.render(220))).toContain("CLOUDFLARE_ACCOUNT_ID");
				hub.handleInput(ESC);
				fillNativeCreate(
					hub,
					{ provider: "native", id: "judge", api, baseUrl: "https://native.example" },
					"protocol",
				);
			}
		});

		test("creation rejects unsafe provider IDs and full native operation URLs before saving", () => {
			const create = vi.fn<NonNullable<ModelHubCallbacks["onCreateNativeJudgeRoute"]>>();
			const { hub } = createHub({ models: [], callbacks: { onCreateNativeJudgeRoute: create } });
			selectJudge(hub);
			hub.handleInput("\x0e");
			for (const value of ["Native", "native/provider", "__proto__", "constructor", "native--provider"]) {
				replaceInput(hub, value);
				hub.handleInput("\n");
				expect(normalize(hub.render(220))).toContain("Provider namespace");
				expect(create).not.toHaveBeenCalled();
			}
			replaceInput(hub, "native");
			hub.handleInput("\n");
			hubState(hub).paste("@cf/cloudflare/clef");
			hub.handleInput("\n");
			hubEvent(hub, { type: "activate", item: "workers-ai-systemone" });
			for (const value of [
				"https://native.example/v1/systemone",
				"https://native.example/decisions",
				"https://native.example/ai/run/@cf/cloudflare/clef",
				"https://user:password@native.example",
				"https://native.example?token=secret",
			]) {
				replaceInput(hub, value);
				hub.handleInput("\n");
				expect(normalize(hub.render(220))).toContain("Native API base URL");
				expect(create).not.toHaveBeenCalled();
			}
		});

		test("missing credentials stay visibly unavailable while the saved model is selected", async () => {
			let models: Model[] = [];
			const create = vi.fn<NonNullable<ModelHubCallbacks["onCreateNativeJudgeRoute"]>>(async draft => {
				const saved = native(draft.id, draft);
				models = [saved];
				return saved;
			});
			const { hub, onAssign } = createHub({
				models: () => models,
				registry: { getAvailable: () => [] },
				callbacks: { onCreateNativeJudgeRoute: create },
			});
			selectJudge(hub);
			fillNativeCreate(hub, {
				provider: "new-native",
				id: "judge",
				api: "typesafe",
				baseUrl: "https://native.example",
			});
			hub.handleInput("\n");
			await settle(create.mock.results[0]!.value);
			expect(pickerProps(hub).selected).toBe("new-native/judge");
			expect(normalize(hub.render(220))).toContain("provider is unavailable");
			expect(normalize(hub.render(220))).toContain("blank input never enables keyless access");
			expect(onAssign).not.toHaveBeenCalled();
		});

		test("failed metadata creation retains the form and permits retry without assigning", async () => {
			let models: Model[] = [];
			const create = vi
				.fn<NonNullable<ModelHubCallbacks["onCreateNativeJudgeRoute"]>>()
				.mockRejectedValueOnce(new Error("Read-only model configuration"))
				.mockImplementation(async draft => {
					const saved = native(draft.id, draft);
					models = [saved];
					return saved;
				});
			const { hub, onAssign } = createHub({
				models: () => models,
				callbacks: { onCreateNativeJudgeRoute: create },
			});
			selectJudge(hub);
			fillNativeCreate(hub, {
				provider: "new-native",
				id: "judge",
				api: "typesafe",
				baseUrl: "https://native.example",
			});
			hub.handleInput("\n");
			await settle(Promise.resolve(create.mock.results[0]!.value).catch(() => undefined));
			await Promise.resolve();
			expect(normalize(hub.render(220))).toContain("Read-only model configuration");
			expect(nativeFormOpen(hub)).toBe(true);
			expect(onAssign).not.toHaveBeenCalled();
			hub.handleInput("\n");
			await settle(create.mock.results[1]!.value);
			expect(create).toHaveBeenCalledTimes(2);
			expect(pickerProps(hub).selected).toBe("new-native/judge");
			expect(onAssign).not.toHaveBeenCalled();
		});

		test("a persisted-but-unreloadable route blocks repeat creation and guides reopening Models", async () => {
			const create = vi
				.fn<NonNullable<ModelHubCallbacks["onCreateNativeJudgeRoute"]>>()
				.mockRejectedValue(
					Object.assign(new Error("Could not reload saved route"), { nativeJudgeRouteSaved: true }),
				);
			const credentials = vi.fn<NonNullable<ModelHubCallbacks["onSaveNativeJudgeCredential"]>>();
			const { hub, onAssign, settings } = createHub({
				models: [],
				callbacks: { onCreateNativeJudgeRoute: create, onSaveNativeJudgeCredential: credentials },
			});
			selectJudge(hub);
			fillNativeCreate(hub, {
				provider: "new-native",
				id: "judge",
				api: "typesafe",
				baseUrl: "https://native.example",
			});
			hubState(hub).paste("private-token");
			hub.handleInput("\n");
			await settle(Promise.resolve(create.mock.results[0]!.value).catch(() => undefined));
			await Promise.resolve();
			expect(normalize(hub.render(220))).toContain("Close and reopen Models");
			expect(normalize(hub.render(220))).not.toContain("private-token");
			hub.handleInput("\n");
			hubEvent(hub, { type: "action", act: "nativeRouteSubmit" });
			expect(create).toHaveBeenCalledTimes(1);
			expect(credentials).not.toHaveBeenCalled();
			expect(onAssign).not.toHaveBeenCalled();
			hub.handleInput(ESC);
			expect(nativeFormOpen(hub)).toBe(false);
			expect(settings.getGlobalModelRole("judge")).toBeUndefined();
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).judge).toBeUndefined();
		});

		test("credential failures are masked and retries never re-create saved metadata", async () => {
			let models: Model[] = [];
			const token = "private-api-token";
			const pending = Promise.withResolvers<void>();
			const create = vi.fn<NonNullable<ModelHubCallbacks["onCreateNativeJudgeRoute"]>>(async draft => {
				const saved = native(draft.id, draft);
				models = [saved];
				return saved;
			});
			const credentials = vi
				.fn<NonNullable<ModelHubCallbacks["onSaveNativeJudgeCredential"]>>()
				.mockImplementationOnce(() => pending.promise)
				.mockResolvedValue(undefined);
			const { hub, onAssign, onCancel, settings } = createHub({
				models: () => models,
				callbacks: { onCreateNativeJudgeRoute: create, onSaveNativeJudgeCredential: credentials },
			});
			selectJudge(hub);
			fillNativeCreate(hub, {
				provider: "new-native",
				id: "judge",
				api: "typesafe",
				baseUrl: "https://native.example",
			});
			hubState(hub).paste(token);
			expect(normalize(hub.render(220))).not.toContain(token);
			hub.handleInput("\n");
			await settle(create.mock.results[0]!.value);
			expect(credentials).toHaveBeenCalledWith(models[0], { token });
			hub.handleInput("\n");
			expect(create).toHaveBeenCalledTimes(1);
			expect(credentials).toHaveBeenCalledTimes(1);
			hub.handleInput(ESC);
			expect(onCancel).not.toHaveBeenCalled();
			pending.reject(new Error(`Storage rejected ${token}`));
			await settle(pending.promise.catch(() => undefined));
			await Promise.resolve();
			expect(normalize(hub.render(220))).toContain("credential storage did not complete");
			expect(normalize(hub.render(220))).not.toContain(token);
			expect(nativeFormOpen(hub)).toBe(true);
			expect(settings.getGlobalModelRole("judge")).toBeUndefined();
			hub.handleInput("\n");
			await settle(credentials.mock.results[1]!.value);
			expect(create).toHaveBeenCalledTimes(1);
			expect(credentials).toHaveBeenCalledTimes(2);
			expect(pickerProps(hub).selected).toBe("new-native/judge");
			expect(onAssign).not.toHaveBeenCalled();
			hub.handleInput("\n");
			expect(onAssign).toHaveBeenCalledTimes(1);
		});

		test("cancel after credential failure keeps saved metadata but no assignment", async () => {
			let models: Model[] = [];
			const create = vi.fn<NonNullable<ModelHubCallbacks["onCreateNativeJudgeRoute"]>>(async draft => {
				const saved = native(draft.id, draft);
				models = [saved];
				return saved;
			});
			const credentials = vi
				.fn<NonNullable<ModelHubCallbacks["onSaveNativeJudgeCredential"]>>()
				.mockRejectedValue(new Error("Credential storage unavailable"));
			const { hub, settings, onAssign } = createHub({
				models: () => models,
				callbacks: { onCreateNativeJudgeRoute: create, onSaveNativeJudgeCredential: credentials },
			});
			selectJudge(hub);
			fillNativeCreate(hub, {
				provider: "new-native",
				id: "judge",
				api: "typesafe",
				baseUrl: "https://native.example",
			});
			hubState(hub).paste("private-api-token");
			hub.handleInput("\n");
			await settle(create.mock.results[0]!.value);
			await settle(Promise.resolve(credentials.mock.results[0]!.value).catch(() => undefined));
			await Promise.resolve();
			hub.handleInput(ESC);
			expect(nativeFormOpen(hub)).toBe(false);
			expect(normalize(hub.render(220))).toContain("metadata remains saved");
			expect(create).toHaveBeenCalledTimes(1);
			expect(credentials).toHaveBeenCalledTimes(1);
			expect(settings.getGlobalModelRole("judge")).toBeUndefined();
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).judge).toBeUndefined();
			expect(onAssign).not.toHaveBeenCalled();
		});

		test("Workers AI requires masked account input with a new plain token and keeps auth out of its draft", async () => {
			let models: Model[] = [];
			const draft: NativeJudgeRouteDraft = {
				provider: "new-native",
				id: "@cf/cloudflare/clef",
				api: "workers-ai-systemone",
				baseUrl: "https://api.cloudflare.com/client/v4/accounts/<account>/ai/run",
			};
			const create = vi.fn<NonNullable<ModelHubCallbacks["onCreateNativeJudgeRoute"]>>(async route => {
				const saved = native(route.id, route);
				models = [saved];
				return saved;
			});
			const credentials = vi
				.fn<NonNullable<ModelHubCallbacks["onSaveNativeJudgeCredential"]>>()
				.mockResolvedValue(undefined);
			const { hub, onAssign } = createHub({
				models: () => models,
				callbacks: { onCreateNativeJudgeRoute: create, onSaveNativeJudgeCredential: credentials },
			});
			selectJudge(hub);
			fillNativeCreate(hub, draft);
			hubState(hub).paste("private-cloudflare-token");
			hub.handleInput("\n");
			expect(normalize(hub.render(220))).toContain("Cloudflare account ID");
			hub.handleInput("\n");
			expect(create).not.toHaveBeenCalled();
			hubState(hub).paste("private-cloudflare-account");
			const rendered = normalize(hub.render(220));
			expect(rendered).not.toContain("private-cloudflare-token");
			expect(rendered).not.toContain("private-cloudflare-account");
			hub.handleInput("\n");
			await settle(create.mock.results[0]!.value);
			await settle(credentials.mock.results[0]!.value);
			expect(create).toHaveBeenCalledWith(draft);
			expect(credentials).toHaveBeenCalledWith(models[0], {
				token: "private-cloudflare-token",
				accountId: "private-cloudflare-account",
			});
			expect(pickerProps(hub).selected).toBe("new-native/@cf/cloudflare/clef");
			expect(onAssign).not.toHaveBeenCalled();
		});

		test("keeps chat candidates reachable but rejects primary and fallback writes", () => {
			const chat = makeModel("fixture", "undeclared");
			const settings = persistedSettings({ modelRoles: { judge: "fixture/undeclared" } });
			const fallback = vi.fn<NonNullable<ModelHubCallbacks["onFallbackChainChange"]>>();
			const { hub, onAssign } = createHub({
				models: [chat],
				scoped: true,
				settings,
				callbacks: { onFallbackChainChange: fallback },
			});
			selectJudge(hub);
			const row = pickerProps(hub).items?.find(item => item.id === "role:judge");
			expect(row?.tone).toBe("error");
			hub.handleInput("\n");
			expect(pickerProps(hub).order).toContain("fixture/undeclared");
			hub.handleInput("\n");
			expect(onAssign).not.toHaveBeenCalled();
			expect(settings.getGlobalModelRole("judge")).toBe("fixture/undeclared");
			hub.handleInput(ESC);
			hub.handleInput("f");
			hub.handleInput("\n");
			expect(fallback).not.toHaveBeenCalled();
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).judge).toBeUndefined();
		});

		test("explicit typesafe metadata save refreshes a scoped candidate without assigning it", async () => {
			const chat = makeModel("fixture", "undeclared");
			let models = [chat];
			const save = vi.fn<NonNullable<ModelHubCallbacks["onSaveNativeRoute"]>>(async (model, api, baseUrl) => {
				const saved = native(model.id, { api, baseUrl });
				models = [saved];
				return saved;
			});
			const settings = persistedSettings({ modelRoles: { judge: "fixture/undeclared" } });
			const { hub, onAssign } = createHub({
				models: () => models,
				scoped: true,
				settings,
				callbacks: { onSaveNativeRoute: save },
			});
			selectJudge(hub);
			hub.handleInput("\n");
			hub.handleInput(ctrlR);
			hub.handleInput("\n");
			hub.handleInput("\n"); // A chat URL is never reused as the native root.
			expect(save).not.toHaveBeenCalled();
			replaceInput(hub, "not-a-url");
			hub.handleInput("\n");
			expect(save).not.toHaveBeenCalled();
			replaceInput(hub, "https://native.example/proxy");
			hub.handleInput("\n");
			await settle(save.mock.results[0]!.value);
			expect(save).toHaveBeenCalledWith(chat, "typesafe", "https://native.example/proxy");
			expect(chat.api).toBe("ollama-chat");
			expect(chat.baseUrl).toBe("https://example.com");
			expect(onAssign).not.toHaveBeenCalled();
			expect(settings.getGlobalModelRole("judge")).toBe("fixture/undeclared");
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).judge).toBeUndefined();
			hub.handleInput("\n");
			expect(onAssign).toHaveBeenCalledTimes(1);
			expect(onAssign.mock.calls[0]?.[0]).toBe(models[0]);
			expect(onAssign.mock.calls[0]?.[0]).not.toBe(chat);
		});

		test("saving a route keeps the Kind tab the picker was on", async () => {
			const jevA = native("jev-a", { baseUrl: "https://native.example/a" });
			const jevB = native("jev-b", { baseUrl: "https://native.example/b" });
			const chat = makeModel("fixture", "chat-only");
			const save = vi.fn<NonNullable<ModelHubCallbacks["onSaveNativeRoute"]>>(async (model, api, baseUrl) =>
				native(model.id, { api, baseUrl }),
			);
			const settings = persistedSettings({ modelRoles: { judge: "fixture/jev-a" } });
			const { hub } = createHub({
				models: [jevA, jevB, chat],
				settings,
				callbacks: { onSaveNativeRoute: save },
			});
			selectJudge(hub);
			hub.handleInput("\n");
			// The judge tab lists both native rows and no chat row (the active tab is a color chip, not text).
			const onJudgeTab = () => {
				const frame = normalize(hub.render(220));
				return frame.includes("fixture/jev-b") && !frame.includes("fixture/chat-only");
			};
			for (let i = 0; i < 12 && !onJudgeTab(); i++) hub.handleInput(ALT_RIGHT);
			expect(onJudgeTab()).toBe(true);
			hub.handleInput(ctrlR);
			hub.handleInput("\n"); // the preselected typesafe
			hub.handleInput("\n"); // the model's current root
			await settle(save.mock.results[0]?.value);
			expect(save).toHaveBeenCalledWith(jevA, "typesafe", "https://native.example/a");
			expect(onJudgeTab()).toBe(true);
		});

		test("the Judge fallback picker lists no runner that can never judge", () => {
			const jev = native("jev");
			const chat = makeModel("fixture", "chat-only");
			const image = makeModel("fixture", "image-only", 128_000, undefined, "image");
			const settings = persistedSettings({ modelRoles: { judge: "fixture/jev" } });
			const { hub } = createHub({ models: [jev, chat, image], settings });
			selectJudge(hub);
			hub.handleInput("f");
			const picker = normalize(hub.render(220));
			// Only session roles rank first, so the chat row may hold the cursor and its
			// Judge warning the subtitle; the action bar still names the fallback pick.
			expect(picker).toContain("pick fallback");
			expect(picker).toContain("fixture/chat-only");
			expect(picker).not.toContain("fixture/image-only");
		});

		test("Ctrl+R preselects a provider's catalog protocol and prefills its catalog root", async () => {
			const chat = makeModel("openrouter", "some-chat");
			const save = vi.fn<NonNullable<ModelHubCallbacks["onSaveNativeRoute"]>>(async (model, api, baseUrl) =>
				native(model.id, { provider: model.provider, api, baseUrl }),
			);
			const settings = persistedSettings({ modelRoles: { judge: "openrouter/some-chat" } });
			const { hub } = createHub({ models: [chat], settings, callbacks: { onSaveNativeRoute: save } });
			selectJudge(hub);
			hub.handleInput("\n");
			hub.handleInput(ctrlR);
			hub.handleInput("\n"); // the preselected openrouter-decisions
			const form = normalize(hub.render(220));
			expect(form).toContain("POST https://openrouter.ai/api/alpha/decisions");
			expect(form).toContain("Prefilled from the catalog's OpenRouter Decisions");
			hub.handleInput("\n");
			await settle(save.mock.results[0]?.value);
			expect(save).toHaveBeenCalledWith(chat, "openrouter-decisions", "https://openrouter.ai/api/alpha");
		});

		test("Ctrl+R prefills OpenAI Decisions from the provider's chat root", () => {
			const chat = buildModel({
				...makeModel("gateway", "chat"),
				api: "openai-completions",
				baseUrl: "https://gateway.example/v1",
			});
			const settings = persistedSettings({ modelRoles: { judge: "gateway/chat" } });
			const { hub } = createHub({
				models: [chat],
				settings,
				callbacks: { onSaveNativeRoute: vi.fn<NonNullable<ModelHubCallbacks["onSaveNativeRoute"]>>() },
			});
			selectJudge(hub);
			hub.handleInput("\n");
			hub.handleInput(ctrlR);
			hubEvent(hub, { type: "activate", item: "openai-decisions" });
			// Wide enough that the field's description sentence is not wrapped across the hub's columns.
			const form = normalize(hub.render(320));
			expect(form).toContain("POST https://gateway.example/v1/decisions");
			expect(form).toContain("Prefilled from gateway's chat endpoint (gateway/chat)");
		});

		test("Ctrl+R on a gateway model never points it at another provider's public root", () => {
			const gatewayModel = (id: string, extra: Partial<Model> = {}) =>
				buildModel({
					...makeModel("gateway", id),
					api: "openai-completions",
					baseUrl: "https://gateway.example/v1",
					...extra,
				});
			const decider = gatewayModel("openrouter/decider");
			// A route already misdeclared on OpenRouter's host must not seed the next one.
			const leaked = gatewayModel("openrouter/old-decider", {
				api: "openrouter-decisions",
				baseUrl: "https://openrouter.ai/api/alpha",
				kind: "judge",
			});
			const settings = persistedSettings({ modelRoles: { judge: "gateway/openrouter/decider" } });
			const { hub } = createHub({
				models: [decider, leaked],
				settings,
				callbacks: { onSaveNativeRoute: vi.fn<NonNullable<ModelHubCallbacks["onSaveNativeRoute"]>>() },
			});
			selectJudge(hub);
			hub.handleInput("\n");
			hub.handleInput(ctrlR);
			hubEvent(hub, { type: "activate", item: "openrouter-decisions" });
			let form = normalize(hub.render(400));
			expect(form).not.toContain("openrouter.ai");
			expect(form).not.toContain("Prefilled from");
			expect(form).toContain(
				"Requests carry gateway's credentials, so enter gateway's own OpenRouter Decisions root",
			);
			replaceInput(hub, "https://openrouter.ai/api/alpha");
			form = normalize(hub.render(400));
			expect(form).toContain(
				"Sends gateway's credentials to openrouter.ai; gateway's other routes use gateway.example.",
			);
			replaceInput(hub, "https://gateway.example/v1");
			expect(normalize(hub.render(400))).not.toContain("Sends gateway's credentials");
		});

		test("Ctrl+R prefills a protocol from the provider's existing route on its own host", () => {
			const chat = buildModel({
				...makeModel("gateway", "chat"),
				api: "openai-completions",
				baseUrl: "https://gateway.example/v1",
			});
			const jev = native("jev", { provider: "gateway", baseUrl: "https://gateway.example/typesafe" });
			const settings = persistedSettings({ modelRoles: { judge: "gateway/chat" } });
			const { hub } = createHub({
				models: [chat, jev],
				settings,
				callbacks: { onSaveNativeRoute: vi.fn<NonNullable<ModelHubCallbacks["onSaveNativeRoute"]>>() },
			});
			selectJudge(hub);
			hub.handleInput("\n");
			hub.handleInput(ctrlR);
			hubEvent(hub, { type: "activate", item: "typesafe" });
			const form = normalize(hub.render(400));
			expect(form).toContain("POST https://gateway.example/typesafe/v1/systemone");
			expect(form).toContain("Prefilled from gateway's existing TypeSafe SystemOne route (gateway/jev)");
		});

		test("Ctrl+N under a catalog provider preselects its protocol and prefills its root", async () => {
			let models: Model[] = [];
			const create = vi.fn<NonNullable<ModelHubCallbacks["onCreateNativeJudgeRoute"]>>(async draft => {
				const saved = native(draft.id, draft);
				models = [saved];
				return saved;
			});
			const { hub } = createHub({ models: () => models, callbacks: { onCreateNativeJudgeRoute: create } });
			selectJudge(hub);
			fillNativeCreate(hub, { provider: "liquid", id: "d1-new", api: "liquid-systemone", baseUrl: "" }, "protocol");
			hub.handleInput("\n"); // the preselected liquid-systemone
			expect(normalize(hub.render(220))).toContain("POST https://api.liquid.ai/decisions/v1/systemone");
			hub.handleInput("\n"); // accept the root
			hub.handleInput("\n"); // no request model id
			hub.handleInput("\n"); // no expected response model id
			hub.handleInput("\n"); // no token
			await settle(create.mock.results[0]?.value);
			expect(create).toHaveBeenCalledWith({
				provider: "liquid",
				id: "d1-new",
				api: "liquid-systemone",
				baseUrl: "https://api.liquid.ai",
			});
		});

		test("Ctrl+N under a new namespace preselects nothing and asks for the root", () => {
			const { hub } = createHub({
				models: [],
				callbacks: {
					onCreateNativeJudgeRoute: vi.fn<NonNullable<ModelHubCallbacks["onCreateNativeJudgeRoute"]>>(),
				},
			});
			selectJudge(hub);
			fillNativeCreate(hub, { provider: "brand-new", id: "judge", api: "typesafe", baseUrl: "" }, "baseUrl");
			const form = normalize(hub.render(220));
			expect(form).toContain("POST <base URL>/v1/systemone");
			expect(form).not.toContain("Prefilled from");
		});

		test("Ctrl+N names a key source that outranks a stored token and asks for none", async () => {
			let models: Model[] = [];
			const create = vi.fn<NonNullable<ModelHubCallbacks["onCreateNativeJudgeRoute"]>>(async draft => {
				const saved = native(draft.id, draft);
				models = [saved];
				return saved;
			});
			const credentials = vi.fn<NonNullable<ModelHubCallbacks["onSaveNativeJudgeCredential"]>>(async () => {});
			const keySource = vi.fn((provider: string) =>
				provider === "gateway" ? "the GATEWAY_API_KEY environment variable" : undefined,
			);
			const { hub, onAssign } = createHub({
				models: () => models,
				callbacks: {
					onCreateNativeJudgeRoute: create,
					onSaveNativeJudgeCredential: credentials,
					nativeJudgeKeySource: keySource,
				},
			});
			selectJudge(hub);
			fillNativeCreate(hub, {
				provider: "gateway",
				id: "judge",
				api: "typesafe",
				baseUrl: "https://native.example",
			});
			const form = normalize(hub.render(220));
			expect(form).toContain("Requests to gateway authenticate with the GATEWAY_API_KEY environment variable");
			expect(form).not.toContain("Provider API token (optional)");
			hub.handleInput("\n");
			await settle(create.mock.results[0]?.value);
			expect(keySource).toHaveBeenCalledWith("gateway");
			expect(create).toHaveBeenCalledTimes(1);
			expect(credentials).not.toHaveBeenCalled();
			expect(onAssign).not.toHaveBeenCalled();
			expect(pickerProps(hub).selected).toBe("gateway/judge");
		});

		test("Ctrl+N still asks for the optional token when a stored token would be used", () => {
			const { hub } = createHub({
				models: [],
				callbacks: {
					onCreateNativeJudgeRoute: vi.fn<NonNullable<ModelHubCallbacks["onCreateNativeJudgeRoute"]>>(),
					nativeJudgeKeySource: () => undefined,
				},
			});
			selectJudge(hub);
			fillNativeCreate(hub, {
				provider: "new-judge",
				id: "judge",
				api: "typesafe",
				baseUrl: "https://native.example",
			});
			expect(normalize(hub.render(220))).toContain("Provider API token (optional)");
		});

		test("Ctrl+T tests the drafted route without saving it and shows the outcome", async () => {
			const chat = makeModel("fixture", "chat-judge");
			const save = vi.fn<NonNullable<ModelHubCallbacks["onSaveNativeRoute"]>>();
			const { promise, resolve } = Promise.withResolvers<{ ok: boolean; message: string }>();
			const probe = vi.fn<NonNullable<ModelHubCallbacks["onTestNativeRoute"]>>(() => promise);
			const settings = persistedSettings({ modelRoles: { judge: "fixture/chat-judge" } });
			const { hub } = createHub({
				models: [chat],
				settings,
				callbacks: { onSaveNativeRoute: save, onTestNativeRoute: probe },
			});
			selectJudge(hub);
			hub.handleInput("\n");
			hub.handleInput(ctrlR);
			hub.handleInput(ctrlT); // protocol step: no route to test yet
			hubEvent(hub, { type: "activate", item: "typesafe" });
			replaceInput(hub, "https://native.example/v1/systemone");
			hub.handleInput(ctrlT);
			expect(probe).not.toHaveBeenCalled();

			replaceInput(hub, "https://native.example");
			hub.handleInput(ctrlT);
			expect(probe).toHaveBeenCalledTimes(1);
			expect(probe.mock.calls[0]?.[0]).toEqual({
				model: chat,
				route: { provider: "fixture", id: "chat-judge", api: "typesafe", baseUrl: "https://native.example" },
			});
			expect(normalize(hub.render(220))).toContain("Testing native route…");

			resolve({ ok: false, message: "Test of fixture/chat-judge failed · HTTP 401:\tthe API key was refused" });
			await settle(promise);
			expect(normalize(hub.render(220))).toContain(
				"Test of fixture/chat-judge failed · HTTP 401: the API key was refused",
			);
			expect(JSON.stringify(hubPickerProps(hub))).toContain("the API key was refused");
			expect(save).not.toHaveBeenCalled();
		});

		test("Ctrl+T on the Ctrl+N token step sends the typed token and wire ids with the draft", () => {
			const probe = vi.fn<NonNullable<ModelHubCallbacks["onTestNativeRoute"]>>(async () => ({
				ok: true,
				message: "passed",
			}));
			const create = vi.fn<NonNullable<ModelHubCallbacks["onCreateNativeJudgeRoute"]>>();
			const { hub } = createHub({
				models: [],
				callbacks: {
					onCreateNativeJudgeRoute: create,
					onTestNativeRoute: probe,
					nativeJudgeKeySource: () => undefined,
				},
			});
			selectJudge(hub);
			fillNativeCreate(hub, {
				provider: "new-judge",
				id: "judge",
				api: "typesafe",
				baseUrl: "https://native.example",
				requestModelId: "upstream/judge",
			});
			hubState(hub).paste("secret-key");
			hub.handleInput(ctrlT);
			expect(probe.mock.calls[0]?.[0]).toEqual({
				route: {
					provider: "new-judge",
					id: "judge",
					api: "typesafe",
					baseUrl: "https://native.example",
					requestModelId: "upstream/judge",
				},
				credential: { token: "secret-key" },
			});
			expect(create).not.toHaveBeenCalled();
		});

		test("Judge status and route editor labels sanitize tabs and control characters in ids", () => {
			const broken = native("broken\tid\x1b[31mred", { baseUrl: "https://native.example/v1/systemone" });
			const settings = persistedSettings({ modelRoles: { judge: `fixture/${broken.id}` } });
			const { hub } = createHub({
				models: [broken],
				settings,
				callbacks: { onSaveNativeRoute: vi.fn<NonNullable<ModelHubCallbacks["onSaveNativeRoute"]>>() },
			});
			selectJudge(hub);
			const status = hub.render(220).find(line => line.includes("operation URL")) ?? "";
			expect(status).not.toBe("");
			expect(status).not.toContain("\t");
			expect(status).not.toContain("\x1b[31mred");
			hub.handleInput("\n");
			hub.handleInput(ctrlR);
			const label = hub.render(220).find(line => line.includes("Native protocol ·")) ?? "";
			expect(stripVTControlCharacters(label)).toContain("fixture/broken   idred");
			expect(label).not.toContain("\t");
			expect(label).not.toContain("\x1b[31mred");
		});

		test("native pointer actions repair a fallback without rewriting its selector or order", async () => {
			const chat = makeModel("fixture", "undeclared");
			const backup = native("backup");
			let models = [chat, backup];
			const chain = ["fixture/undeclared:high", "fixture/backup"];
			const settings = persistedSettings({
				modelRoles: { judge: "fixture/backup" },
				fallbackChains: { judge: chain },
			});
			const save = vi.fn<NonNullable<ModelHubCallbacks["onSaveNativeRoute"]>>(async (model, api, baseUrl) => {
				const saved = native(model.id, { api, baseUrl });
				models = [saved, backup];
				return saved;
			});
			const { hub, onAssign } = createHub({
				models: () => models,
				scoped: true,
				settings,
				callbacks: { onSaveNativeRoute: save },
			});
			selectJudge(hub);
			hub.handleInput(DOWN);
			hubEvent(hub, { type: "action", act: "nativeRoute" });
			expect(nativeFormOpen(hub)).toBe(true);
			hubEvent(hub, { type: "activate", item: "openrouter-decisions" });
			hubState(hub).paste("https://native.example/api");
			hubEvent(hub, { type: "action", act: "nativeRouteSubmit" });
			await settle(save.mock.results[0]!.value);
			expect(save).toHaveBeenCalledWith(chat, "openrouter-decisions", "https://native.example/api");
			expect(onAssign).not.toHaveBeenCalled();
			expect(settings.getGlobalModelRole("judge")).toBe("fixture/backup");
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).judge).toEqual(chain);
			const selected = pickerProps(hub).items?.find(item => item.id === pickerProps(hub).selected);
			expect(selected?.tone).not.toBe("error");
			hub.handleInput("]");
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).judge).toEqual([
				"fixture/backup",
				"fixture/undeclared:high",
			]);
			hub.handleInput("x");
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).judge).toEqual(["fixture/backup"]);
		});

		test("a repaired fallback picker requires a separate explicit insertion", async () => {
			const chat = makeModel("fixture", "undeclared");
			const primary = native("primary");
			let models = [chat, primary];
			const settings = persistedSettings({
				modelRoles: { judge: "fixture/primary" },
				fallbackChains: { judge: ["fixture/primary"] },
			});
			const save = vi.fn<NonNullable<ModelHubCallbacks["onSaveNativeRoute"]>>(async (model, api, baseUrl) => {
				const saved = native(model.id, { api, baseUrl });
				models = [saved, primary];
				return saved;
			});
			const { hub, onAssign } = createHub({
				models: () => models,
				scoped: true,
				settings,
				callbacks: { onSaveNativeRoute: save },
			});
			selectJudge(hub);
			hub.handleInput("f");
			hub.handleInput("undeclared");
			hub.handleInput(ctrlR);
			hub.handleInput("\n");
			hubState(hub).paste("https://native.example");
			hub.handleInput("\n");
			await settle(save.mock.results[0]!.value);
			expect(onAssign).not.toHaveBeenCalled();
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).judge).toEqual(["fixture/primary"]);
			hub.handleInput("\n");
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).judge).toEqual([
				"fixture/primary",
				"fixture/undeclared",
			]);
		});

		test("canceling either route field leaves metadata and assignments untouched", () => {
			const chat = makeModel("fixture", "undeclared");
			const save = vi.fn<NonNullable<ModelHubCallbacks["onSaveNativeRoute"]>>();
			const settings = persistedSettings({ modelRoles: { judge: "fixture/undeclared" } });
			const { hub, onAssign } = createHub({
				models: [chat],
				scoped: true,
				settings,
				callbacks: { onSaveNativeRoute: save },
			});
			selectJudge(hub);
			hub.handleInput(ctrlR);
			hub.handleInput(ESC);
			expect(nativeFormOpen(hub)).toBe(false);
			hub.handleInput(ctrlR);
			hub.handleInput("\n");
			hubState(hub).paste("https://native.example");
			hubEvent(hub, { type: "action", act: "close" });
			expect(nativeFormOpen(hub)).toBe(false);
			expect(save).not.toHaveBeenCalled();
			expect(onAssign).not.toHaveBeenCalled();
			expect(chat.api).toBe("ollama-chat");
			expect(settings.getGlobalModelRole("judge")).toBe("fixture/undeclared");
		});

		for (const scope of ["Session", "Project"]) {
			test(`${scope} cannot edit Global route metadata`, () => {
				const chat = makeModel("fixture", "undeclared");
				const save = vi.fn<NonNullable<ModelHubCallbacks["onSaveNativeRoute"]>>();
				const settings = persistedSettings({
					modelRoleStorage: "project",
					modelRoles: { judge: "fixture/undeclared" },
				});
				const { hub } = createHub({
					models: [chat],
					scoped: true,
					settings,
					callbacks: { onSaveNativeRoute: save },
				});
				selectJudge(hub);
				clickScope(hub, scope);
				selectJudge(hub, false);
				hub.handleInput(ctrlR);
				expect(nativeFormOpen(hub)).toBe(false);
				expect(save).not.toHaveBeenCalled();
				clickScope(hub, "Global");
				selectJudge(hub, false);
				hub.handleInput(ctrlR);
				expect(nativeFormOpen(hub)).toBe(true);
			});
		}

		test("invalid native roots remain unassignable until explicitly corrected", async () => {
			const model = native("broken-root", { baseUrl: "https://native.example/v1/systemone" });
			let models = [model];
			const save = vi.fn<NonNullable<ModelHubCallbacks["onSaveNativeRoute"]>>(async (selected, api, baseUrl) => {
				const saved = native(selected.id, { api, baseUrl });
				models = [saved];
				return saved;
			});
			const settings = persistedSettings({ modelRoles: { judge: "fixture/broken-root" } });
			const { hub, onAssign } = createHub({
				models: () => models,
				scoped: true,
				settings,
				callbacks: { onSaveNativeRoute: save },
			});
			selectJudge(hub);
			hub.handleInput("\n");
			hub.handleInput("\n");
			expect(onAssign).not.toHaveBeenCalled();
			hub.handleInput(ctrlR);
			hub.handleInput("\n");
			for (const url of [
				"ftp://native.example",
				"https://user:secret@native.example",
				"https://native.example?key=secret",
				"https://native.example#anchor",
			]) {
				replaceInput(hub, url);
				hub.handleInput("\n");
				expect(save).not.toHaveBeenCalled();
			}
			replaceInput(hub, "https://native.example");
			hub.handleInput("\n");
			await settle(save.mock.results[0]!.value);
			hub.handleInput("\n");
			expect(onAssign).toHaveBeenCalledTimes(1);
		});

		test("failed route saves retain the editor and permit a deliberate retry", async () => {
			const chat = makeModel("fixture", "undeclared");
			let models = [chat];
			const pending = Promise.withResolvers<Model>();
			const save = vi
				.fn<NonNullable<ModelHubCallbacks["onSaveNativeRoute"]>>()
				.mockImplementationOnce(() => pending.promise)
				.mockImplementation(async (model, api, baseUrl) => {
					const saved = native(model.id, { api, baseUrl });
					models = [saved];
					return saved;
				});
			const settings = persistedSettings({ modelRoles: { judge: "fixture/undeclared" } });
			const { hub, onAssign } = createHub({
				models: () => models,
				scoped: true,
				settings,
				callbacks: { onSaveNativeRoute: save },
			});
			selectJudge(hub);
			hub.handleInput(ctrlR);
			hub.handleInput("\n");
			hubState(hub).paste("https://native.example");
			hub.handleInput("\n");
			hub.handleInput("\n");
			expect(save).toHaveBeenCalledTimes(1);
			pending.reject(new Error("read-only models file"));
			await pending.promise.catch(() => undefined);
			await Promise.resolve();
			expect(nativeFormOpen(hub)).toBe(true);
			expect(onAssign).not.toHaveBeenCalled();
			expect(models[0]).toBe(chat);
			hub.handleInput("\n");
			await settle(save.mock.results[1]!.value);
			expect(save).toHaveBeenCalledTimes(2);
			expect(nativeFormOpen(hub)).toBe(false);
			expect(onAssign).not.toHaveBeenCalled();
		});

		test("unresolved Judge assignments can be cleared and invalid fallbacks remain removable", () => {
			const chat = makeModel("fixture", "undeclared");
			const settings = persistedSettings({
				modelRoles: { judge: "fixture/missing" },
				fallbackChains: { judge: ["fixture/undeclared", "fixture/missing"] },
			});
			const { hub } = createHub({ models: [chat], scoped: true, settings });
			selectJudge(hub);
			expect(pickerProps(hub).items?.find(item => item.id === "role:judge")?.tone).toBe("error");
			hub.handleInput(DOWN);
			hub.handleInput("]");
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).judge).toEqual([
				"fixture/missing",
				"fixture/undeclared",
			]);
			hub.handleInput("x");
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).judge).toEqual(["fixture/missing"]);
			selectJudge(hub, false);
			hub.handleInput("x");
			expect(settings.getGlobalModelRole("judge")).toBeUndefined();
		});

		test("failed asynchronous fallback persistence does not leave pick mode or change the chain", async () => {
			const a = native("primary");
			const b = native("backup");
			const pending = Promise.withResolvers<boolean>();
			const change = vi
				.fn<NonNullable<ModelHubCallbacks["onFallbackChainChange"]>>()
				.mockImplementationOnce(() => pending.promise)
				.mockImplementation((role, chain, scope) => {
					applyScopedFallback(settings, role, chain, scope);
					return true;
				});
			const settings = persistedSettings({
				modelRoles: { judge: "fixture/primary" },
				fallbackChains: { judge: ["fixture/primary"] },
			});
			const { hub } = createHub({
				models: [a, b],
				scoped: true,
				settings,
				callbacks: { onFallbackChainChange: change },
			});
			selectJudge(hub);
			hub.handleInput("f");
			hub.handleInput("backup");
			hub.handleInput("\n");
			hub.handleInput("\n");
			expect(change).toHaveBeenCalledTimes(1);
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).judge).toEqual(["fixture/primary"]);
			pending.resolve(false);
			await settle(pending.promise);
			expect(pickerProps(hub).noun).toBe("models");
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).judge).toEqual(["fixture/primary"]);
			hub.handleInput("\n");
			expect(change).toHaveBeenCalledTimes(2);
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).judge).toEqual(["fixture/primary", "fixture/backup"]);
		});
	});

	describe("fallback chains in the roles view", () => {
		/** Hop to the Roles sidebar entry and dive into its rows. */
		function enterRolesView(hub: LayerTerminal): void {
			hub.handleInput(UP); // All models → Roles
			hub.handleInput("\n"); // dive into the rows
		}

		/** Move the open footer strip until `label` is the bracketed chip. */
		function selectStripChip(hub: LayerTerminal, label: string): void {
			const selected = new RegExp(`\\[[^\\]]*\\b${label}\\b[^\\]]*\\]`);
			for (let step = 0; step < 12; step++) {
				if (selected.test(footerLine(hub.render(220)))) return;
				hub.handleInput("\x1b[C");
			}
			throw new Error(`Expected selected footer chip ${label}, saw ${footerLine(hub.render(220))}`);
		}

		/** A fallback row as the Roles view paints it: its model, then its effort word (glyph dropped) if any. */
		function fallbackRow(hub: LayerTerminal, model: string): { model: string; effort: string | undefined } {
			const line = roleRow(hub, `↳ ${model}`);
			const words = line
				.slice(line.indexOf("↳") + 1)
				.split("│")[0]!
				.trim()
				.split(/\s+/);
			return { model: words[0] ?? "", effort: words.length > 1 ? words[words.length - 1] : undefined };
		}

		test("renders configured chain entries as indented rows under their role", () => {
			const a = makeModel("test", "model-a");
			const b = makeModel("test", "model-b");
			const settings = persistedSettings({
				fallbackChains: { default: ["test/model-a", "test/model-b"] },
			});
			const { hub } = createHub({ models: [a, b], scoped: true, settings });

			enterRolesView(hub);
			const rendered = normalize(hub.render(220));
			expect(rendered).toContain("↳ test/model-a");
			expect(rendered).toContain("↳ test/model-b");
		});

		test("chain entries show their model and effort apart, keeping @upstream routing", () => {
			const a = makeModel("test", "model-a");
			const routed = makeModel("openrouter", "z-ai/glm-4.7");
			const b = makeModel("test", "model-b");
			const c = makeModel("test", "model-c");
			const settings = persistedSettings({
				fallbackChains: {
					default: [
						"test/model-a:high",
						"openrouter/z-ai/glm-4.7:high@fireworks",
						"test/model-b",
						"test/model-c:auto",
					],
				},
			});
			const { hub } = createHub({ models: [a, routed, b, c], scoped: true, settings });

			enterRolesView(hub);
			expect(fallbackRow(hub, "test/model-a")).toEqual({ model: "test/model-a", effort: "high" });
			expect(fallbackRow(hub, "openrouter/z-ai/glm-4.7@fireworks")).toEqual({
				model: "openrouter/z-ai/glm-4.7@fireworks",
				effort: "high",
			});
			expect(fallbackRow(hub, "test/model-b")).toEqual({ model: "test/model-b", effort: undefined });
			expect(fallbackRow(hub, "test/model-c")).toEqual({ model: "test/model-c", effort: "auto" });
			expect(normalize(hub.render(220))).not.toContain(":high");

			// A native frontend gets the same split: the model as the row, the effort in the Thinking column.
			const items = (hubPickerProps(hub).items ?? []).filter(item => item.id.startsWith("fallback:default:"));
			expect(
				items.map(item => ({ label: item.label, detail: item.detail, thinking: item.facts?.thinking })),
			).toEqual([
				{ label: "test/model-a", detail: "fallback 1", thinking: "high" },
				{ label: "openrouter/z-ai/glm-4.7@fireworks", detail: "fallback 2", thinking: "high" },
				{ label: "test/model-b", detail: "fallback 3", thinking: undefined },
				{ label: "test/model-c", detail: "fallback 4", thinking: "auto" },
			]);
		});

		test("reordering and removing entries writes the untouched ones back as authored", () => {
			const a = makeModel("test", "model-a");
			const routed = makeModel("openrouter", "z-ai/glm-4.7");
			const b = makeModel("test", "model-b");
			const authored = ["test/model-a:high", "openrouter/z-ai/glm-4.7:high@fireworks", "test/model-b"];
			const settings = persistedSettings({ fallbackChains: { default: authored } });
			const { hub } = createHub({ models: [a, routed, b], scoped: true, settings });

			enterRolesView(hub);
			hub.handleInput(DOWN); // first chain entry (model-a:high)
			hub.handleInput("]");
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).default).toEqual([
				"openrouter/z-ai/glm-4.7:high@fireworks",
				"test/model-a:high",
				"test/model-b",
			]);

			hub.handleInput("x"); // the cursor followed model-a:high
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).default).toEqual([
				"openrouter/z-ai/glm-4.7:high@fireworks",
				"test/model-b",
			]);
		});

		test("f on a role opens fallback assignment and Enter appends the picked model", () => {
			const a = makeModel("test", "model-a");
			const settings = Settings.isolated({});
			const { hub } = createHub({ models: [a], scoped: true, settings });

			enterRolesView(hub);
			hub.handleInput("f"); // add a fallback for the first role (default)
			expect(normalize(hub.render(220))).toContain("Adding fallback for");

			hub.handleInput("\n"); // focus already on the model rows: pick the only model
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).default).toEqual(["test/model-a"]);
			expect(settings.getGlobalModelRole("default")).toBeUndefined();
			expect(normalize(hub.render(220))).toContain("↳ test/model-a");
		});

		test("picking a new fallback opens effort chips and accepting inherit stores the bare selector", () => {
			const model = getBundledModel("openai", "gpt-5.5");
			if (!model) throw new Error("Expected bundled model openai/gpt-5.5");
			const selector = `${model.provider}/${model.id}`;
			const settings = Settings.isolated({});
			const { hub } = createHub({ models: [model], scoped: true, settings });

			enterRolesView(hub);
			hub.handleInput("f");
			hub.handleInput("\n"); // pick the only model

			const strip = footerLine(hub.render(220));
			expect(strip).toContain("[ inherit ]");
			expect(strip).toContain("off");
			expect(strip).toContain("high");
			expect(strip).not.toContain("auto");
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).default).toEqual([selector]);

			hub.handleInput("\n"); // accept the preselected Inherit chip
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).default).toEqual([selector]);
			expect(footerLine(hub.render(220))).not.toContain("[ inherit ]");
			expect(fallbackRow(hub, selector)).toEqual({ model: selector, effort: undefined });
		});

		test("choosing high on a new fallback stores the effort suffix", () => {
			const model = getBundledModel("openai", "gpt-5.5");
			if (!model) throw new Error("Expected bundled model openai/gpt-5.5");
			const selector = `${model.provider}/${model.id}`;
			const settings = Settings.isolated({});
			const { hub } = createHub({ models: [model], scoped: true, settings });

			enterRolesView(hub);
			hub.handleInput("f");
			hub.handleInput("\n");
			selectStripChip(hub, "high");
			hub.handleInput("\n");

			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).default).toEqual([`${selector}:high`]);
			expect(fallbackRow(hub, selector)).toEqual({ model: selector, effort: "high" });
		});

		test("a non-reasoning fallback is added without an effort strip", () => {
			const model = makeModel("test", "plain-fallback");
			const settings = Settings.isolated({});
			const { hub } = createHub({ models: [model], scoped: true, settings });

			enterRolesView(hub);
			hub.handleInput("f");
			hub.handleInput("\n");

			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).default).toEqual(["test/plain-fallback"]);
			expect(footerLine(hub.render(220))).not.toContain("inherit");
			expect(normalize(hub.render(220))).toContain("↳ test/plain-fallback");
		});

		test("a reasoner without an effort ladder is added without an effort strip", () => {
			const model = getBundledModel("xai", "grok-code-fast-1");
			if (!model) throw new Error("Expected bundled model xai/grok-code-fast-1");
			const selector = `${model.provider}/${model.id}`;
			const settings = Settings.isolated({});
			const { hub } = createHub({ models: [model], scoped: true, settings });

			enterRolesView(hub);
			hub.handleInput("f");
			hub.handleInput("\n");

			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).default).toEqual([selector]);
			expect(footerLine(hub.render(220))).not.toContain("inherit");
			expect(normalize(hub.render(220))).toContain(`↳ ${selector}`);

			// `t` still edits the entry later; only the automatic strip is skipped.
			hub.handleInput("t");
			expect(footerLine(hub.render(220))).toContain("inherit");
			expect(footerLine(hub.render(220))).toContain("off");
			expect(footerLine(hub.render(220))).not.toContain("high");
		});

		test("replacing a fallback with a model already in the chain does not duplicate it", () => {
			const kept = getBundledModel("openai", "gpt-5.5");
			const replaced = getBundledModel("openai", "gpt-5.6");
			if (!kept || !replaced) throw new Error("Expected bundled OpenAI models");
			const keptSelector = `${kept.provider}/${kept.id}`;
			const replacedSelector = `${replaced.provider}/${replaced.id}`;
			const settings = persistedSettings({
				fallbackChains: { default: [replacedSelector, keptSelector] },
			});
			const { hub } = createHub({ models: [kept, replaced], scoped: true, settings });

			enterRolesView(hub);
			hub.handleInput(DOWN); // default → the entry being replaced
			hub.handleInput("\n");
			for (const ch of kept.id) hub.handleInput(ch);
			hub.handleInput("\n");

			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).default).toEqual([keptSelector]);
			expect(footerLine(hub.render(220))).toContain("[ inherit ]");

			selectStripChip(hub, "high");
			hub.handleInput("\n");
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).default).toEqual([`${keptSelector}:high`]);
		});

		test("role fallback candidates honor the role's accepted model kinds", () => {
			const chat = makeModel("test", "chat-model");
			const image = makeModel("test", "image-model", 128_000, undefined, "image");
			const { hub } = createHub({ models: [chat, image], scoped: true });

			enterRolesView(hub);
			hub.handleInput("f"); // add a fallback for the first role (default)
			const rendered = normalize(hub.render(220));
			expect(rendered).toContain("Adding fallback for");
			expect(rendered).toContain("chat-model");
			expect(rendered).not.toContain("image-model");
		});

		test("model-keyed fallback candidates exclude models no chat-section role accepts", () => {
			const chat = makeModel("test", "chat-model");
			const image = makeModel("test", "image-model", 128_000, undefined, "image");
			const { hub } = createHub({ models: [chat, image], scoped: true });

			for (const ch of "chat-model") hub.handleInput(ch);
			hub.handleInput("\n"); // open the strip for chat-model
			hub.handleInput(LEFT); // retry-fallback
			hub.handleInput(LEFT); // fallbacks:test/*
			hub.handleInput("\n");
			const rendered = normalize(hub.render(220));
			expect(rendered).toContain("Adding fallback for test/*");
			expect(rendered).toContain("chat-model");
			expect(rendered).not.toContain("image-model");
		});

		test("x removes a chain entry and Enter on an entry replaces it", () => {
			const a = makeModel("test", "model-a");
			const b = makeModel("test", "model-b");
			const settings = persistedSettings({
				fallbackChains: { default: ["test/model-a", "test/model-b"] },
			});
			const { hub } = createHub({ models: [a, b], scoped: true, settings });

			enterRolesView(hub);
			hub.handleInput(DOWN); // default → its first chain entry (model-a)
			hub.handleInput("\n"); // replace this entry
			expect(normalize(hub.render(220))).toContain("Replacing fallback of");
			for (const ch of "model-b") hub.handleInput(ch); // search for the replacement
			hub.handleInput("\n");
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).default).toEqual(["test/model-b"]);

			hub.handleInput("x"); // cursor landed on the replaced entry — remove it
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).default).toBeUndefined();
			expect(normalize(hub.render(220))).not.toContain("↳");
		});

		test("] moves a chain entry later and the cursor follows it", () => {
			const a = makeModel("test", "model-a");
			const b = makeModel("test", "model-b");
			const settings = persistedSettings({
				fallbackChains: { default: ["test/model-a", "test/model-b"] },
			});
			const { hub } = createHub({ models: [a, b], scoped: true, settings });

			enterRolesView(hub);
			hub.handleInput(DOWN); // first chain entry (model-a)
			hub.handleInput("]");
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).default).toEqual(["test/model-b", "test/model-a"]);

			// Cursor followed the moved entry: x removes model-a, not model-b.
			hub.handleInput("x");
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).default).toEqual(["test/model-b"]);
		});

		test("windows the roles list so model-keyed chains past the panel height stay reachable", () => {
			const settings = persistedSettings({
				// Model-keyed chains sort alphabetically; the unique tail key lands last.
				fallbackChains: {
					"aa-provider/head-chain": ["x/y"],
					"mm-provider/mid-chain": ["x/y"],
					"zz-provider/tail-chain-marker": ["x/y"],
				},
			});
			// A short terminal makes the built-in roles alone fill the panel, so the
			// model-keyed chains that follow the separator land below the fold. The
			// chain keys are not available models, so no role auto-assignment leaks
			// their names into the visible role rows.
			const { hub } = createHub({
				models: [makeModel("test", "solo")],
				settings,
				terminalRows: 16,
			});

			enterRolesView(hub);
			const top = normalize(hub.render(120));
			// The alphabetically last model-keyed chain is clipped, but the panel
			// now advertises the hidden rows instead of dropping them silently.
			expect(top).not.toContain("tail-chain-marker");
			expect(top).toContain("more");

			// Wrapping up from the top row lands on the trailing "+ New fallback…"
			// row; the window scrolls to the bottom and reveals the clipped chain.
			hub.handleInput(UP);
			const bottom = normalize(hub.render(120));
			expect(bottom).toContain("tail-chain-marker");
		});

		test("clicking a roles row hits the row under the pointer", () => {
			const a = makeModel("test", "model-a");
			const { hub } = createHub({ models: [a], scoped: true });

			hub.handleInput(UP); // All models → Roles
			// Derive the pointer row from the frame itself: the fullscreen
			// overlay paints from screen row 0, so frame index == screen row.
			const frame = hub.render(220).map(line => stripVTControlCharacters(line));
			const screenRow = frame.findIndex(line => line.includes("DEFAULT"));
			expect(screenRow).toBeGreaterThan(0);
			const sgr = `\x1b[<0;61;${screenRow + 1}M`; // SGR reports are 1-based
			hub.handleInput(sgr); // select (dive into rows)
			hub.handleInput(sgr); // click-again activates
			expect(normalize(hub.render(220))).toContain("Assigning DEFAULT");
		});

		test("fallbacks chip keys a new chain by the selected model", () => {
			const a = makeModel("test", "model-a");
			const b = makeModel("test", "model-b");
			const { hub, settings } = createHub({ models: [a, b], scoped: true });

			for (const ch of "model-a") hub.handleInput(ch);
			hub.handleInput("\n"); // open the strip for model-a
			hub.handleInput(LEFT); // retry-fallback
			hub.handleInput(LEFT); // fallbacks:test/*
			hub.handleInput(LEFT); // fallbacks:model-a
			hub.handleInput("\n");
			expect(normalize(hub.render(220))).toContain("Adding fallback for test/model-a");

			for (const ch of "model-b") hub.handleInput(ch);
			hub.handleInput("\n");
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains)["test/model-a"]).toEqual(["test/model-b"]);
			const rendered = normalize(hub.render(220));
			expect(rendered).toContain("test/model-a");
			expect(rendered).toContain("↳ test/model-b");
		});

		test("provider chip keys the chain by provider/*", () => {
			const a = makeModel("test", "model-a");
			const b = makeModel("test", "model-b");
			const { hub, settings } = createHub({ models: [a, b], scoped: true });

			for (const ch of "model-a") hub.handleInput(ch);
			hub.handleInput("\n");
			hub.handleInput(LEFT); // retry-fallback
			hub.handleInput(LEFT); // fallbacks:test/*
			hub.handleInput("\n");
			expect(normalize(hub.render(220))).toContain("Adding fallback for test/*");

			for (const ch of "model-b") hub.handleInput(ch);
			hub.handleInput("\n");
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains)["test/*"]).toEqual(["test/model-b"]);
		});

		test("+ New fallback… picks the protected model, then keys the chain via the strip", () => {
			const a = makeModel("test", "model-a");
			const b = makeModel("test", "model-b");
			const { hub, settings } = createHub({ models: [a, b], scoped: true });

			enterRolesView(hub);
			hub.handleInput(UP); // wrap to the trailing "+ New fallback…"
			hub.handleInput("\n");
			expect(normalize(hub.render(220))).toContain("New fallback chain");

			for (const ch of "model-a") hub.handleInput(ch);
			hub.handleInput("\n"); // pick the protected model
			const strip = footerLine(hub.render(220));
			expect(strip).toContain("for test/model-a");
			expect(strip).toContain("for test/*");

			hub.handleInput("\n"); // key by the exact model
			expect(normalize(hub.render(220))).toContain("Adding fallback for test/model-a");
			for (const ch of "model-b") hub.handleInput(ch);
			hub.handleInput("\n");
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains)["test/model-a"]).toEqual(["test/model-b"]);
		});

		test("model-keyed chains render below the separator and x clears the whole chain", () => {
			const a = makeModel("test", "model-a");
			const settings = persistedSettings({
				fallbackChains: { "test/*": ["test/model-a"] },
			});
			const { hub } = createHub({ models: [a], scoped: true, settings });

			enterRolesView(hub);
			const rendered = normalize(hub.render(220));
			expect(rendered).toContain("test/*");
			expect(rendered).toContain("↳ test/model-a");
			expect(rendered).toContain("+ New fallback…");
			expect(rendered).toMatch(/─{10,}/); // the roles/fallbacks divider

			hub.handleInput(UP); // + New fallback…
			hub.handleInput(UP); // ↳ test/model-a
			hub.handleInput(UP); // test/* header (separator is skipped)
			hub.handleInput("x");
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains)["test/*"]).toBeUndefined();
			expect(normalize(hub.render(220))).not.toContain("↳ test/model-a");
		});

		test("t on a fallback entry sets an explicit effort suffix", () => {
			const model = getBundledModel("openai", "gpt-5.5");
			if (!model) throw new Error("Expected bundled model openai/gpt-5.5");
			const selector = `${model.provider}/${model.id}`;
			const settings = persistedSettings({ fallbackChains: { default: [selector] } });
			const { hub } = createHub({ models: [model], scoped: true, settings });

			enterRolesView(hub);
			hub.handleInput(DOWN); // default → its fallback entry
			expect(footerLine(hub.render(220))).toContain("t thinking");

			hub.handleInput("t");
			const strip = footerLine(hub.render(220));
			expect(strip).toContain("inherit");
			expect(strip).toContain("off");
			expect(strip).not.toContain("auto");

			hub.handleInput("\x1b[C"); // inherit → off
			hub.handleInput("\n");
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).default).toEqual([`${selector}:off`]);
			expect(fallbackRow(hub, selector)).toEqual({ model: selector, effort: "off" });
		});

		test("t on a suffixed fallback entry clears back to inherit", () => {
			const model = getBundledModel("openai", "gpt-5.5");
			if (!model) throw new Error("Expected bundled model openai/gpt-5.5");
			const selector = `${model.provider}/${model.id}`;
			const settings = persistedSettings({ fallbackChains: { default: [`${selector}:off`] } });
			const { hub } = createHub({ models: [model], scoped: true, settings });

			enterRolesView(hub);
			hub.handleInput(DOWN); // default → its fallback entry
			expect(fallbackRow(hub, selector)).toEqual({ model: selector, effort: "off" });

			hub.handleInput("t");
			hub.handleInput(LEFT); // off → inherit
			hub.handleInput("\n");
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).default).toEqual([selector]);
			expect(fallbackRow(hub, selector)).toEqual({ model: selector, effort: undefined });
		});

		test("t on a routed fallback entry preserves @upstream when setting effort", () => {
			const model = makeModel("openrouter", "z-ai/glm-4.7");
			const routed = `${model.provider}/${model.id}@fireworks`;
			const settings = persistedSettings({ fallbackChains: { default: [routed] } });
			const { hub } = createHub({ models: [model], scoped: true, settings });

			enterRolesView(hub);
			hub.handleInput(DOWN); // default → its fallback entry
			expect(fallbackRow(hub, routed)).toEqual({ model: routed, effort: undefined });

			hub.handleInput("t");
			hub.handleInput("\x1b[C"); // inherit → off
			hub.handleInput("\n");
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).default).toEqual([`${routed}:off`]);
			expect(fallbackRow(hub, routed)).toEqual({ model: routed, effort: "off" });
		});

		test("t on a routed+suffixed entry clears back to the bare route", () => {
			const model = makeModel("openrouter", "z-ai/glm-4.7");
			const routed = `${model.provider}/${model.id}@fireworks`;
			const settings = persistedSettings({ fallbackChains: { default: [`${routed}:off`] } });
			const { hub } = createHub({ models: [model], scoped: true, settings });

			enterRolesView(hub);
			hub.handleInput(DOWN); // default → its fallback entry
			expect(fallbackRow(hub, routed)).toEqual({ model: routed, effort: "off" });
			hub.handleInput("t");
			hub.handleInput(LEFT); // off → inherit
			hub.handleInput("\n");
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).default).toEqual([routed]);
			expect(fallbackRow(hub, routed)).toEqual({ model: routed, effort: undefined });
		});

		test("wildcard fallback rows hide the thinking hint and ignore t", () => {
			const a = makeModel("test", "model-a");
			const settings = persistedSettings({ fallbackChains: { default: ["test/*"] } });
			const { hub } = createHub({ models: [a], scoped: true, settings });

			enterRolesView(hub);
			hub.handleInput(DOWN); // default → its wildcard entry
			expect(normalize(hub.render(220))).toContain("↳ test/*");
			expect(footerLine(hub.render(220))).not.toContain("t thinking");

			hub.handleInput("t"); // inert: no strip, no chain write
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).default).toEqual(["test/*"]);
			expect(footerLine(hub.render(220))).not.toContain("inherit");
		});

		test("t on a literal @-suffixed id does not strip it as routing", () => {
			const model = makeModel("test", "model@default");
			const selector = `${model.provider}/${model.id}`;
			const settings = persistedSettings({ fallbackChains: { default: [selector] } });
			const { hub } = createHub({ models: [model], scoped: true, settings });

			enterRolesView(hub);
			hub.handleInput(DOWN); // default → its fallback entry
			expect(normalize(hub.render(220))).toContain(`↳ ${selector}`);

			hub.handleInput("t");
			hub.handleInput("\x1b[C"); // inherit → off
			hub.handleInput("\n");
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).default).toEqual([`${selector}:off`]);
		});

		test("t on a locked fallback entry resolves the ladder from the catalog", () => {
			const available = makeModel("test", "model-a");
			const locked = makeModel("locked", "model-x");
			const selector = `${locked.provider}/${locked.id}`;
			const settings = persistedSettings({ fallbackChains: { default: [selector] } });
			const { hub } = createHub({
				models: [available],
				scoped: true,
				settings,
				registry: {
					getAvailable: () => [available],
					getAll: () => [available, locked],
				},
			});

			enterRolesView(hub);
			hub.handleInput(DOWN); // default → its fallback entry
			expect(footerLine(hub.render(220))).toContain("t thinking");

			hub.handleInput("t");
			hub.handleInput("\x1b[C"); // inherit → off
			hub.handleInput("\n");
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).default).toEqual([`${selector}:off`]);
		});

		test("t on a case-variant entry resolves through the registry and saves canonically", () => {
			const model = getBundledModel("openai", "gpt-5.5");
			if (!model) throw new Error("Expected bundled model openai/gpt-5.5");
			const selector = `${model.provider}/${model.id}`;
			const settings = persistedSettings({ fallbackChains: { default: ["OpenAI/GPT-5.5"] } });
			const { hub } = createHub({ models: [model], scoped: true, settings });

			enterRolesView(hub);
			hub.handleInput(DOWN); // default → its fallback entry
			expect(normalize(hub.render(220))).toContain("↳ OpenAI/GPT-5.5");
			expect(footerLine(hub.render(220))).toContain("t thinking");

			hub.handleInput("t");
			hub.handleInput("\x1b[C"); // inherit → off
			hub.handleInput("\n");
			expect(settings.getTrustedGlobal(cfgRetryFallbackChains).default).toEqual([`${selector}:off`]);
		});
	});

	describe("mouse wheel", () => {
		// SGR wheel reports: button 64 = up, 65 = down. Column 100 lands in the
		// body pane, column 3 in the sidebar; row 10 is inside the content rows.
		const WHEEL_UP_BODY = "\x1b[<64;100;10M";
		const WHEEL_DOWN_BODY = "\x1b[<65;100;10M";
		const WHEEL_UP_SIDEBAR = "\x1b[<64;3;10M";
		const WHEEL_DOWN_SIDEBAR = "\x1b[<65;3;10M";

		test("wheel pans the model list without moving the selection and clamps at the ends", () => {
			const models = Array.from({ length: 40 }, (_, i) => makeModel("test", `model-${String(i).padStart(2, "0")}`));
			const { hub } = createHub({ models, scoped: true });

			hub.handleInput("\n"); // Sidebar → model list.
			const before = normalize(hub.render(220)); // establishes mouse geometry
			// Enter opens the role strip for the selected model — its footer
			// (`<model-id> → …`) identifies the selection.
			hub.handleInput("\n");
			const initialStrip = footerLine(hub.render(220));
			expect(initialStrip).toContain("→");
			hub.handleInput(ESC); // close the strip

			// Panning reveals rows that were below the fold...
			for (let i = 0; i < 8; i++) hub.handleInput(WHEEL_DOWN_BODY);
			const panned = normalize(hub.render(220));
			const modelIdsIn = (frame: string) => new Set(Array.from(frame.matchAll(/model-\d\d/g), match => match[0]));
			const beforeIds = modelIdsIn(before);
			const revealed = [...modelIdsIn(panned)].filter(id => !beforeIds.has(id));
			expect(revealed.length).toBeGreaterThan(0);

			// ...but never moves the selection: Enter still opens the same model's strip.
			hub.handleInput("\n");
			expect(footerLine(hub.render(220))).toBe(initialStrip);
			hub.handleInput(ESC);

			// The window clamps at the bottom instead of wrapping back to the top...
			for (let i = 0; i < 500; i++) hub.handleInput(WHEEL_DOWN_BODY);
			const saturated = normalize(hub.render(220));
			hub.handleInput(WHEEL_DOWN_BODY);
			expect(normalize(hub.render(220))).toBe(saturated);

			// ...and scrolling back up restores the original window exactly.
			for (let i = 0; i < 500; i++) hub.handleInput(WHEEL_UP_BODY);
			expect(normalize(hub.render(220))).toBe(before);
		});

		test("wheel over the sidebar never changes the active scope or schedules refreshes", () => {
			vi.useFakeTimers();
			try {
				const refreshProvider = vi.fn(async () => {});
				const { hub } = createHub({
					models: [makeModel("prov-a", "model-a"), makeModel("prov-b", "model-b")],
					registry: { refreshProvider },
				});

				// Two hops under the old wheel-selects behavior would land on a
				// provider scope; the viewport pan must leave the scope alone.
				for (let i = 0; i < 2; i++) hub.handleInput(WHEEL_DOWN_SIDEBAR);
				for (let i = 0; i < 2; i++) hub.handleInput(WHEEL_UP_SIDEBAR);

				// No scope change means no provider auto-refresh either.
				vi.advanceTimersByTime(200); // past the 120ms provider-refresh debounce
				expect(refreshProvider).not.toHaveBeenCalled();
			} finally {
				vi.useRealTimers();
			}
		});

		test("wheel in the roles view clamps at the top instead of wrapping to the bottom rows", () => {
			const { hub } = createHub({
				models: [makeModel("test", "model-a")],
				scoped: true,
			});

			hub.handleInput(UP); // All models → Roles
			hub.render(220); // establish mouse geometry
			for (let i = 0; i < 4; i++) hub.handleInput(WHEEL_UP_BODY); // cursor stays on the first role
			hub.handleInput("\n"); // dive into the rows
			hub.handleInput("\n"); // activate the cursor row
			expect(normalize(hub.render(220))).toContain("Assigning DEFAULT");
		});
	});

	describe("provider scopes and search", () => {
		test("search inside a provider scope keeps that provider's model (#4522)", () => {
			const openrouterGlm = makeModel("openrouter", "z-ai/glm-5.2");
			const customGlm = makeModel("custom-provider", "glm-5.2");
			const { hub } = createHub({ models: [openrouterGlm, customGlm] });

			// Scope-hop: All models → Task models → custom-provider → openrouter.
			hub.handleInput(DOWN);
			hub.handleInput(DOWN);
			hub.handleInput(DOWN);
			expect(normalize(hub.render(220))).toContain("OpenRouter ·");

			for (const ch of "glm-5.2") hub.handleInput(ch);
			hub.handleInput("\n");

			// The role strip opened for the provider-scoped match, not the
			// identically named custom-provider model.
			expect(footerLine(hub.render(220))).toContain("z-ai/glm-5.2 →");
		});

		test("search on All models spans every provider", () => {
			const openrouterGlm = makeModel("openrouter", "z-ai/glm-5.2");
			const customGlm = makeModel("custom-provider", "glm-5.2");
			const { hub } = createHub({ models: [openrouterGlm, customGlm] });

			for (const ch of "glm") hub.handleInput(ch);
			const rendered = normalize(hub.render(220));
			expect(rendered).toContain("OpenRouter/z-ai/glm-5.2");
			expect(rendered).toContain("custom-provider/glm-5.2");
		});

		test("scope hop skips providers without matches while searching", () => {
			const openrouterGlm = makeModel("openrouter", "z-ai/glm-5.2");
			const customOther = makeModel("custom-provider", "different-model");
			const { hub } = createHub({ models: [openrouterGlm, customOther] });

			for (const ch of "z-ai") hub.handleInput(ch);
			hub.handleInput(LEFT); // switch focus to sidebar
			hub.handleInput(DOWN); // skips custom-provider (0 matches), lands on openrouter
			expect(normalize(hub.render(220))).toContain("OpenRouter ·");
		});
		test("providers with matches float to the top of the sidebar while searching", () => {
			const noMatch = makeModel("aaa-provider", "different-model");
			const withMatch = makeModel("zzz-provider", "target-model");
			const { hub } = createHub({ models: [noMatch, withMatch] });

			// Sidebar cell = the first `│`-delimited column of each split row;
			// body rows may also mention provider names, so scope the check.
			const sidebarIndexOf = (provider: string): number =>
				hub
					.render(220)
					.map(line => stripVTControlCharacters(line).split("│")[1] ?? "")
					.findIndex(cell => cell.includes(provider));

			expect(sidebarIndexOf("aaa-provider")).toBeLessThan(sidebarIndexOf("zzz-provider"));

			for (const ch of "target") hub.handleInput(ch);
			expect(sidebarIndexOf("zzz-provider")).toBeLessThan(sidebarIndexOf("aaa-provider"));

			// Clearing the query restores the alphabetical order.
			hub.handleInput("\x1b");
			expect(sidebarIndexOf("aaa-provider")).toBeLessThan(sidebarIndexOf("zzz-provider"));
		});

		test("empty optional (local) providers are hidden from the sidebar", () => {
			// Implicit local providers (ollama, llama.cpp, lm-studio) register as
			// optional with no bundled models; with nothing discovered they must
			// not surface as empty sidebar tabs. A configured discoverable
			// provider (optional:false) still appears so it can be unlocked.
			const cloud = makeModel("anthropic", "claude-x");
			const { hub } = createHub({
				models: [cloud],
				registry: {
					getDiscoverableProviders: () => ["ollama", "some-cloud"],
					getProviderDiscoveryState: (provider: string) =>
						provider === "ollama"
							? { optional: true, status: "idle", models: [] }
							: { optional: false, status: "idle", models: [] },
				},
			});
			const sidebar = (): string =>
				hub
					.render(220)
					.map(line => stripVTControlCharacters(line).split("│")[1] ?? "")
					.join("\n");
			expect(sidebar()).not.toContain("ollama");
			expect(sidebar()).toContain("some-cloud");
		});

		test("Escape clears an active query before closing the hub", () => {
			const model = makeModel("test", "escape-model");
			const { hub, onCancel } = createHub({ models: [model] });

			for (const ch of "esc") hub.handleInput(ch);
			hub.handleInput("\x1b");
			expect(onCancel).not.toHaveBeenCalled();
			hub.handleInput("\x1b");
			expect(onCancel).toHaveBeenCalledTimes(1);
		});

		test("left/right arrows switch between the sidebar and the model list", () => {
			const modelA = makeModel("prov-a", "model-a");
			const modelB = makeModel("prov-b", "model-b");
			const { hub } = createHub({ models: [modelA, modelB] });

			// Right enters list mode: Down now moves the model selection, the
			// scope stays on All models.
			hub.handleInput("\x1b[C");
			hub.handleInput(DOWN);

			// Left returns to the sidebar: Down hops past Task models to the first provider.
			hub.handleInput(LEFT);
			hub.handleInput(DOWN);
			hub.handleInput(DOWN);
			expect(normalize(hub.render(220))).toContain("prov-a ·");
		});
	});

	describe("provider refresh lifecycle", () => {
		test("a fresh catalog opens without forcing discovery or reloading the session scope", async () => {
			const refreshIfStale = vi.fn(async () => false);
			const onCatalogRefreshed = vi.fn(async () => undefined);
			createHub({ models: [], registry: { refreshIfStale }, callbacks: { onCatalogRefreshed } });
			await Bun.sleep(0);
			expect(refreshIfStale).toHaveBeenCalledTimes(1);
			expect(onCatalogRefreshed).not.toHaveBeenCalled();
		});

		test("auto-refreshes a provider once per process; F5 forces a re-fetch", async () => {
			const model = makeModel("prov-a", "model-a");
			const refreshProvider = vi.fn<ModelRegistry["refreshProvider"]>(async () => {});
			const { hub } = createHub({
				models: [model],
				registry: { refreshProvider },
			});

			// Real waits: the hub debounces provider refreshes with a real
			// 120ms setTimeout (no injection seam), and the fetch completion is
			// a promise chain — fake timers cannot drive the mixed path.
			hub.handleInput(DOWN); // All models → Task models
			hub.handleInput(DOWN); // → prov-a, schedules the refresh
			await Bun.sleep(140);
			expect(refreshProvider).toHaveBeenCalledTimes(1);
			expect(refreshProvider).toHaveBeenCalledWith("prov-a", "online");
			expect(refreshProvider.mock.calls[0]?.[2]).toBeUndefined();

			hub.handleInput(UP); // back to Task models
			hub.handleInput(DOWN); // revisit prov-a
			await Bun.sleep(140);
			// Lifetime guard: revisiting must not re-fetch.
			expect(refreshProvider).toHaveBeenCalledTimes(1);

			hub.handleInput("\x1b[15~"); // F5
			await Bun.sleep(140);
			expect(refreshProvider).toHaveBeenCalledTimes(2);
			expect(refreshProvider).toHaveBeenCalledWith("prov-a", "online", {
				refreshCommandCredentials: true,
				resetCooldowns: true,
			});
		});

		test("F5 during the hover debounce upgrades the pending catalog refresh", async () => {
			const model = makeModel("prov-a", "model-a");
			const refreshProvider = vi.fn(async () => {});
			const { hub } = createHub({
				models: [model],
				registry: { refreshProvider },
			});

			hub.handleInput(DOWN); // All models → Task models
			hub.handleInput(DOWN); // schedules catalog-only refresh
			hub.handleInput("\x1b[15~"); // F5 before the 120ms debounce fires
			await Bun.sleep(40);
			expect(refreshProvider).toHaveBeenCalledTimes(1);
			expect(refreshProvider).toHaveBeenCalledWith("prov-a", "online", {
				refreshCommandCredentials: true,
				resetCooldowns: true,
			});
			await Bun.sleep(140);
			expect(refreshProvider).toHaveBeenCalledTimes(1);
		});

		test("F5 while a catalog refresh is in flight queues a credential re-mint", async () => {
			const model = makeModel("prov-a", "model-a");
			const gate = Promise.withResolvers<void>();
			const refreshProvider = vi.fn<ModelRegistry["refreshProvider"]>(() => gate.promise);
			const { hub } = createHub({
				models: [model],
				registry: { refreshProvider },
			});

			hub.handleInput(DOWN); // All models → Task models
			hub.handleInput(DOWN);
			await Bun.sleep(140);
			expect(refreshProvider).toHaveBeenCalledTimes(1);
			expect(refreshProvider.mock.calls[0]?.[2]).toBeUndefined();

			hub.handleInput("\x1b[15~");
			expect(refreshProvider).toHaveBeenCalledTimes(1);

			gate.resolve();
			await Bun.sleep(0);
			expect(refreshProvider).toHaveBeenCalledTimes(2);
			expect(refreshProvider).toHaveBeenLastCalledWith("prov-a", "online", {
				refreshCommandCredentials: true,
				resetCooldowns: true,
			});
		});

		test("F5 still re-mints credentials after navigating away mid-fetch", async () => {
			const modelA = makeModel("prov-a", "model-a");
			const modelB = makeModel("prov-b", "model-b");
			const gate = Promise.withResolvers<void>();
			const refreshProvider = vi.fn<ModelRegistry["refreshProvider"]>(() => gate.promise);
			const { hub } = createHub({
				models: [modelA, modelB],
				registry: { refreshProvider },
			});

			hub.handleInput(DOWN); // All models → Task models
			hub.handleInput(DOWN); // → prov-a
			await Bun.sleep(140);
			expect(refreshProvider).toHaveBeenCalledTimes(1);
			expect(refreshProvider.mock.calls[0]?.[2]).toBeUndefined();

			hub.handleInput("\x1b[15~"); // queue credential refresh behind the in-flight catalog fetch
			hub.handleInput(UP); // All models — must not drop the F5
			expect(refreshProvider).toHaveBeenCalledTimes(1);

			gate.resolve();
			await Bun.sleep(0);
			expect(refreshProvider).toHaveBeenCalledTimes(2);
			expect(refreshProvider).toHaveBeenLastCalledWith("prov-a", "online", {
				refreshCommandCredentials: true,
				resetCooldowns: true,
			});
		});

		test("shows a refreshing status while the provider fetch is in flight", async () => {
			const model = makeModel("prov-b", "model-b");
			const gate = Promise.withResolvers<void>();
			const { hub } = createHub({
				models: [model],
				registry: { refreshProvider: () => gate.promise },
			});

			hub.handleInput(DOWN); // All models → Task models
			hub.handleInput(DOWN);
			await Bun.sleep(140);
			expect(normalize(hub.render(220))).toContain("refreshing model list");

			gate.resolve();
			await Bun.sleep(0);
			expect(normalize(hub.render(220))).not.toContain("refreshing model list");
		});
	});
	describe("unverified unknown-capability effort choices", () => {
		for (const reasoning of [false, true]) {
			test(`keyboard selection renders all tiers and persists/reloads :max when reasoning=${reasoning}`, () => {
				const model = buildModel({
					...makeModel("manual-loopback", "opaque-chat"),
					reasoning,
					reasoningEffortSupport: "unknown",
					compat: { trustExplicitThinkingOnly: true },
				});
				const { hub, settings, onAssign } = createHub({ models: [model], scoped: true });
				hub.handleInput("\n"); // Sidebar -> model list.
				hub.handleInput("\n"); // Model -> role strip.
				hub.handleInput("\n"); // Assign default, open thinking strip.
				const strip = footerLine(hub.render(260));
				expect(strip).toContain("inherit");
				expect(strip).toContain("off");
				expect(strip).toContain("auto");
				for (const label of ["min", "low", "medium", "high", "xhigh", "max"]) {
					expect(strip).toContain(label + " (unverified)");
				}
				expect(getSupportedEfforts(model)).toEqual([]);
				expect(getSelectableEfforts(model)).toEqual(STANDARD_EFFORTS);
				for (let index = 0; index < 8; index++) hub.handleInput("\x1b[C");
				hub.handleInput("\n");
				expect(onAssign.mock.calls.at(-1)?.[2]).toBe(ThinkingLevel.Max);
				expect(settings.getGlobalModelRole("default")).toBe("manual-loopback/opaque-chat:max");
				const { hub: reloaded } = createHub({ models: [model], settings, scoped: true });
				openRoles(reloaded);
				reloaded.handleInput("t");
				expect(footerLine(reloaded.render(260))).toContain("max (unverified)");
				reloaded.handleInput("\n"); // Committed max is preselected on reload.
				expect(settings.getGlobalModelRole("default")).toBe("manual-loopback/opaque-chat:max");
				expect(model.thinking).toBeUndefined();
			});
		}

		test("unknown native judge and image rows do not offer chat effort chips", () => {
			for (const [kind, api, role] of [
				["judge", "typesafe", "judge"],
				["image", "openai-images", "image"],
			] as const) {
				const model = buildModel({
					...makeModel("manual-loopback", "opaque-" + kind, 128_000, undefined, kind),
					api,
					reasoning: true,
					reasoningEffortSupport: "unknown",
					compat: { trustExplicitThinkingOnly: true },
				});
				const settings = persistedSettings({ modelRoles: { [role]: model.provider + "/" + model.id } });
				const { hub } = createHub({ models: [model], settings, scoped: true });
				expect(getSelectableEfforts(model)).toEqual([]);
				openRoles(hub);
				hub.handleInput("t");
				expect(footerLine(hub.render(260))).not.toContain("(unverified)");
			}
		});
		for (const [currentKind, targetProvider] of [
			["unknown", "manual-loopback"],
			["verified", "manual-loopback"],
			["verified", "meta"],
		] as const) {
			test(`bare ${currentKind} default does not author an effort for ${targetProvider}'s unverified target`, () => {
				const unknown = buildModel({
					...makeModel(targetProvider, "unknown-target"),
					...(targetProvider === "manual-loopback"
						? { reasoningEffortSupport: "unknown" as const, compat: { trustExplicitThinkingOnly: true } }
						: {}),
				});
				const current =
					currentKind === "unknown"
						? buildModel({
								...makeModel("manual-loopback", "unknown-current"),
								reasoningEffortSupport: "unknown",
								compat: { trustExplicitThinkingOnly: true },
							})
						: getBundledModel("openai", "gpt-5.5");
				if (!current) throw new Error("Current fixture missing");
				const settings = persistedSettings({ modelRoles: { default: current.provider + "/" + current.id } });
				const { hub, source, onAssign } = createHub({ models: [current, unknown], settings, scoped: true });
				const assignment = resolveRoleAssignments(source, [current, unknown], [current, unknown]).default;
				expect(assignment?.thinkingLevel).toBe(
					currentKind === "unknown" ? ThinkingLevel.Inherit : ThinkingLevel.High,
				);
				for (const ch of "unknown-target") hub.handleInput(ch);
				expect(normalize(hub.render(260))).toContain("unknown-target");
				hub.handleInput("\n"); // Open role strip.
				hub.handleInput("\n"); // Reassign default without choosing an effort.
				expect(onAssign.mock.calls.at(-1)?.[2]).toBe(ThinkingLevel.Inherit);
				expect(settings.getGlobalModelRole("default")).toBe(`${targetProvider}/unknown-target`);
				hub.handleInput("\n"); // Keep preselected inherit.
				expect(settings.getGlobalModelRole("default")).not.toContain(":high");
			});
		}
		for (const level of [ThinkingLevel.High, ThinkingLevel.Max]) {
			test(`authored global ${level} remains a configured manual choice across unknown model reassignment`, () => {
				const current = buildModel({
					...makeModel("manual-loopback", "unknown-current"),
					reasoningEffortSupport: "unknown",
					compat: { trustExplicitThinkingOnly: true },
				});
				const target = buildModel({
					...makeModel("manual-loopback", "unknown-target"),
					reasoningEffortSupport: "unknown",
					compat: { trustExplicitThinkingOnly: true },
				});
				const settings = persistedSettings({
					modelRoles: { default: "manual-loopback/unknown-current" },
					defaultThinkingLevel: level,
				});
				const { hub, source, onAssign } = createHub({ models: [current, target], settings, scoped: true });
				expect(source.defaultThinkingLevelConfigured).toBe(true);
				for (const ch of "unknown-target") hub.handleInput(ch);
				hub.handleInput("\n");
				hub.handleInput("\n");
				expect(onAssign.mock.calls.at(-1)?.[2]).toBe(level);
				expect(settings.getGlobalModelRole("default")).toBe(`manual-loopback/unknown-target:${level}`);
			});
		}
		test("global default presence does not mistake an effective runtime override for a saved global effort", () => {
			const model = buildModel({
				...makeModel("manual-loopback", "unknown-current"),
				reasoningEffortSupport: "unknown",
				compat: { trustExplicitThinkingOnly: true },
			});
			const settings = persistedSettings({ modelRoles: { default: "manual-loopback/unknown-current" } });
			cfgDefaultThinkingLevel.override(settings, ThinkingLevel.High);
			expect(settings.isConfigured(cfgDefaultThinkingLevel)).toBe(true);
			expect(settings.isConfigured(cfgDefaultThinkingLevel, "global")).toBe(false);
			const { hub, source } = createHub({ models: [model], settings, scoped: true });
			expect(source.defaultThinkingLevelConfigured).toBe(false);
			expect(resolveRoleAssignments(source, [model], [model]).default?.thinkingLevel).toBe(ThinkingLevel.Inherit);
			clickScope(hub, "Session", 260);
			expect(source.defaultThinkingLevelConfigured).toBe(true);
		});
	});
});

describe("ModelHub fast mode", () => {
	const gpt = (): Model => getBundledModel("openai", "gpt-5.5")!;
	const sonnet = (): Model => getBundledModel("anthropic", "claude-sonnet-4-5")!;
	const selectorOf = (model: Model): string => `${model.provider}/${model.id}`;

	/** The picker row `id` as last sent (a patched row wins over the base). */
	function pickerRow(hub: LayerTerminal, id: string) {
		const props = hubPickerProps(hub);
		return [...(props.itemsAdd ?? []), ...(props.items ?? [])].find(item => item.id === id);
	}

	function selectRole(hub: LayerTerminal, role: string): void {
		const state = hubState(hub);
		const index = state.rolesRows.findIndex(row => row.kind === "role" && row.role === role);
		hubEvent(hub, { type: "select", item: rolesRowKey(state.rolesRows[index]!, index) });
	}

	test("F on a model row steps its family's session tier, skipping Ultrafast where the model lacks it", () => {
		const tiers: ServiceTierByFamily = {};
		const { hub } = createHub({ models: [gpt(), sonnet()], serviceTiers: tiers });
		hubEvent(hub, { type: "select", item: selectorOf(gpt()) });
		hub.handleInput("F");
		expect(tiers.openai).toBe("priority");
		expect(pickerRow(hub, selectorOf(gpt()))?.badges).toContainEqual(expect.objectContaining({ text: "fast" }));
		hub.handleInput("F");
		expect(tiers.openai).toBe("ultrafast");
		expect(pickerRow(hub, selectorOf(gpt()))?.badges).toContainEqual(expect.objectContaining({ text: "ultrafast" }));
		hub.handleInput("F");
		expect(tiers.openai).toBeUndefined();
		expect(pickerRow(hub, selectorOf(gpt()))?.badges ?? []).not.toContainEqual(
			expect.objectContaining({ text: "fast" }),
		);

		hubEvent(hub, { type: "select", item: selectorOf(sonnet()) });
		hub.handleInput("F");
		expect(tiers.anthropic).toBe("priority");
		hub.handleInput("F");
		expect(tiers.anthropic).toBeUndefined();
	});

	test("F types into a live query instead of stepping the tier", () => {
		const tiers: ServiceTierByFamily = {};
		const { hub, state } = createHub({ models: [gpt(), sonnet()], serviceTiers: tiers });
		hubEvent(hub, { type: "select", item: selectorOf(gpt()) });
		hub.handleInput("g");
		hub.handleInput("F");
		expect(state.browser.query).toBe("gF");
		expect(tiers).toEqual({});
	});

	test("F on a row without a tier step types into the search", () => {
		const tiers: ServiceTierByFamily = {};
		const local = makeModel("test", "chat-model");
		const { hub, state } = createHub({ models: [local], serviceTiers: tiers });
		hubEvent(hub, { type: "select", item: selectorOf(local) });
		hub.handleInput("F");
		expect(state.browser.query).toBe("F");
	});

	test("row marks follow the tier a request realizes, not the raw family map", () => {
		const fireworks = makeModel("fireworks", "glm-test");
		// Fireworks runs Priority through its provider setting; the active GPT model's tier is withheld.
		const { hub } = createHub({
			models: [gpt(), fireworks],
			serviceTiers: { openai: "priority" },
			realizedFastTier: model => (model.provider === "fireworks" ? "priority" : undefined),
		});
		expect(pickerRow(hub, selectorOf(fireworks))?.badges).toContainEqual(expect.objectContaining({ text: "fast" }));
		expect(pickerRow(hub, selectorOf(gpt()))?.badges ?? []).not.toContainEqual(
			expect.objectContaining({ text: "fast" }),
		);
	});

	test("F enables a tier through the session's re-arm path for the selected row's model", async () => {
		await using ui = await nativeShell();
		const active = makeModel("ollama", "local");
		const setFamilyFastTier = vi.fn();
		const ctx = {
			shell: ui.shell,
			session: {
				model: active,
				modelRegistry: makeRegistry(() => [active, gpt()]),
				scopedModels: [],
				serviceTierByFamily: {},
				effectiveServiceTier: () => undefined,
				realizedFastTier: () => undefined,
				configuredThinkingLevel: () => undefined,
				setFamilyFastTier,
				refreshScopedModels: async () => {},
			},
			settings: Settings.isolated(),
			statusLine: { refresh: () => {} },
			showStatus: () => {},
			showError: (message: string) => {
				throw new Error(message);
			},
		} as unknown as InteractiveModeContext;
		new SelectorController(ctx).showModelSelector();
		const picker = ui.node("picker");
		ui.send({ ev: "select", sf: ui.sf, id: picker.id, item: selectorOf(gpt()) });
		ui.send({ ev: "action", sf: ui.sf, id: picker.id, act: "tier" });
		expect(setFamilyFastTier).toHaveBeenCalledWith(gpt(), "priority");
	});

	test("role rows mark the session tier of their model's family", () => {
		const settings = persistedSettings({ modelRoles: { smol: selectorOf(sonnet()) } });
		const { hub } = createHub({ models: [gpt(), sonnet()], settings, serviceTiers: { anthropic: "priority" } });
		openRoles(hub);
		const state = hubState(hub);
		const index = state.rolesRows.findIndex(row => row.kind === "role" && row.role === "smol");
		expect(pickerRow(hub, rolesRowKey(state.rolesRows[index]!, index))?.badges).toContainEqual(
			expect.objectContaining({ text: "fast" }),
		);
	});

	test("F on a role row cycles its fast preference in the selected scope", () => {
		const settings = persistedSettings({ modelRoles: { smol: selectorOf(sonnet()) } });
		const onRoleFastChange = vi.fn<NonNullable<ModelHubCallbacks["onRoleFastChange"]>>((role, fast, scope) => {
			if (scope === "session") settings.overrideModelRoleFast({ [role]: fast ?? null });
			else if (scope === "project") {
				if (fast === undefined) settings.clearProjectModelRoleFast(role, { preserveRuntime: true });
				else settings.setProjectModelRoleFast(role, fast, { preserveRuntime: true });
			} else settings.setModelRoleFast(role, fast, { preserveRuntime: true });
		});
		const { hub } = createHub({ models: [gpt(), sonnet()], settings, callbacks: { onRoleFastChange } });
		openRoles(hub);
		selectRole(hub, "smol");
		hub.handleInput("F");
		expect(onRoleFastChange).toHaveBeenLastCalledWith("smol", true, "global");
		expect(settings.getGlobalModelRoleFast("smol")).toBe(true);
		expect(hubPickerProps(hub).actions?.find(action => action.id === "roles:fast")?.label).toBe("Run standard");
		hub.handleInput("F");
		expect(settings.getGlobalModelRoleFast("smol")).toBe(false);
		hub.handleInput("F");
		expect(settings.getGlobalModelRoleFast("smol")).toBeUndefined();

		settings.setModelRoleFast("smol", true);
		clickScope(hub, "Session", 260);
		selectRole(hub, "smol");
		hub.handleInput("F");
		expect(onRoleFastChange).toHaveBeenLastCalledWith("smol", false, "session");
		expect(settings.getModelRoleFast("smol")).toBe(false);
		// A session write never reaches the saved global preference.
		expect(settings.getGlobalModelRoleFast("smol")).toBe(true);
	});
});

describe("ModelHub task models", () => {
	const gpt = (): Model => getBundledModel("openai", "gpt-5.5")!;
	const sonnet = (): Model => getBundledModel("anthropic", "claude-sonnet-4-5")!;
	const selectorOf = (model: Model): string => `${model.provider}/${model.id}`;
	const RIGHT = "\x1b[C";

	/** Settings whose operator (Global) layer grants `models`. */
	function policySettings(values: {
		models: Record<string, string[]>;
		chainOnly?: string[];
		kinds?: Record<string, string>;
		modelRoles?: Record<string, string>;
		fallbackChains?: Record<string, string[]>;
	}): Settings {
		const settings = persistedSettings({ modelRoles: values.modelRoles, fallbackChains: values.fallbackChains });
		for (const [id, efforts] of Object.entries(values.models)) setModelPolicyGrant(settings, id, efforts);
		for (const id of values.chainOnly ?? []) setModelPolicyChainOnly(settings, id, true);
		if (values.kinds) cfgModelPolicyKinds.set(settings, values.kinds);
		return settings;
	}

	/** The grants the operator's layers hold. */
	function grants(settings: Settings): Readonly<Record<string, readonly string[] | null>> {
		return cfgModelPolicyModels.get(settings.grantAuthority());
	}

	function openTaskModels(hub: LayerTerminal): void {
		hubEvent(hub, { type: "action", act: "scope", value: "policy" });
	}

	function pickerRow(hub: LayerTerminal, id: string) {
		const props = hubPickerProps(hub);
		return [...(props.itemsAdd ?? []), ...(props.items ?? [])].find(item => item.id === id);
	}

	/** The badge texts of picker row `id` as last sent (a patched row wins over the base). */
	function badges(hub: LayerTerminal, id: string): string[] {
		return (pickerRow(hub, id)?.badges ?? []).map(badge => badge.text);
	}

	function onEfforts(state: ModelHubState): (string | undefined)[] {
		const strip = state.strip;
		if (strip?.kind !== "efforts") throw new Error(`expected an efforts strip, got ${strip?.kind}`);
		return strip.chips.filter(chip => chip.on).map(chip => chip.thinkingLevel);
	}

	test("G grants every effort the model supports, then Space and Enter narrow the list", () => {
		const settings = Settings.isolated({});
		const { hub, state } = createHub({ models: [gpt(), sonnet()], settings });
		const id = selectorOf(gpt());
		const supported = ["off", ...getSelectableEfforts(gpt())];
		hubEvent(hub, { type: "select", item: id });
		hub.handleInput("G");
		expect(grants(settings)[id]).toEqual(supported);
		expect(onEfforts(state)).toEqual(supported);
		expect(footerLine(hub.render(220))).toContain("none on = default effort only");

		hub.handleInput(" "); // off → off
		hub.handleInput(RIGHT);
		hub.handleInput(" "); // the lowest effort → off
		hub.handleInput("\r");
		expect(state.strip).toBeNull();
		expect(grants(settings)[id]).toEqual(supported.slice(2));

		// Once the policy lists a model, its rows carry the mark and the others' previews say they are outside.
		expect(badges(hub, id)).toContain("policy");
		expect(badges(hub, selectorOf(sonnet()))).not.toContain("policy");
		expect(state.policyNote(sonnet())).toBe("not in modelPolicy");
		expect(state.policyNote(gpt())).toBeUndefined();
	});

	test("lowercase g in a model list types the search instead of granting", () => {
		const settings = Settings.isolated({});
		const { hub, state } = createHub({ models: [gpt(), sonnet()], settings });
		hubEvent(hub, { type: "select", item: selectorOf(gpt()) });
		hub.handleInput("g");
		expect(state.browser.query).toBe("g");
		expect(grants(settings)).toEqual({});
	});

	test("G on a granted model reopens its efforts; every chip off saves the default effort only", () => {
		const id = selectorOf(gpt());
		const settings = policySettings({ models: { [id]: ["high"] } });
		const { hub, state } = createHub({ models: [gpt(), sonnet()], settings });
		hubEvent(hub, { type: "select", item: id });
		hub.handleInput("G");
		expect(onEfforts(state)).toEqual(["high"]);
		const strip = state.strip;
		const high = strip?.kind === "efforts" ? strip.chips.findIndex(chip => chip.thinkingLevel === "high") : -1;

		// A chip click toggles; Esc keeps the grant as it was.
		hubEvent(hub, { type: "action", act: "strip", value: String(high) });
		expect(onEfforts(state)).toEqual([]);
		hub.handleInput(ESC);
		expect(grants(settings)[id]).toEqual(["high"]);

		hub.handleInput("G");
		hubEvent(hub, { type: "action", act: "strip", value: String(high) });
		hubEvent(hub, { type: "action", act: "stripApply" });
		expect(grants(settings)[id]).toEqual([]);
		openTaskModels(hub);
		expect(pickerRow(hub, `grant:${id}`)?.facts?.thinking).toBe("default only");
	});

	test("lists each grant with its efforts, default, chain-only and kind marks; an unknown grant stays, muted", () => {
		const gptId = selectorOf(gpt());
		const sonnetId = selectorOf(sonnet());
		const settings = policySettings({
			models: { [gptId]: ["high", "low"], [sonnetId]: [], "ghost/missing-model": [] },
			chainOnly: [sonnetId],
			kinds: { "ghost/missing-model": "judge" },
			modelRoles: { task: `${gptId}:high` },
		});
		const { hub } = createHub({ models: [gpt(), sonnet()], settings });
		openTaskModels(hub);
		expect(hubPickerProps(hub).subtitle).toBe("modelPolicy enforce · 3 granted · edits save to Global");
		expect(pickerRow(hub, `grant:${gptId}`)?.facts?.thinking).toBe("low high");
		expect(badges(hub, `grant:${gptId}`)).toEqual(["default"]);
		expect(pickerRow(hub, `grant:${sonnetId}`)?.facts?.thinking).toBe("default only");
		expect(badges(hub, `grant:${sonnetId}`)).toEqual(["chain-only"]);
		const ghost = pickerRow(hub, "grant:ghost/missing-model");
		expect(ghost?.detail).toBe("not in this host's catalog");
		expect(ghost?.tone).toBe("muted");
		expect(badges(hub, "grant:ghost/missing-model")).toEqual(["judge"]);

		const lines = hub.render(220).map(line => stripVTControlCharacters(line));
		expect(lines.find(line => line.includes(gptId))).toContain("default");
		expect(lines.find(line => line.includes(gptId))).toContain("low high");
		expect(lines.find(line => line.includes(sonnetId))).toContain("chain-only");
		expect(lines.find(line => line.includes("missing-model"))).toContain("not in this host's catalog");
	});

	test("an empty policy explains Task models instead of showing a blank list", () => {
		const { hub } = createHub({ models: [gpt()] });
		openTaskModels(hub);
		const props = hubPickerProps(hub);
		expect(props.subtitle).toBe("modelPolicy unconfigured · every model allowed");
		expect(props.empty).toContain("modelPolicy.models is empty");
		expect(normalize(hub.render(220))).toContain("No task models");
	});

	test("Add task model picks a model to grant and lands back on its Task models row", () => {
		const settings = Settings.isolated({});
		const { hub, state } = createHub({ models: [gpt(), sonnet()], settings });
		openTaskModels(hub);
		expect(hubPickerProps(hub).empty).toContain("Press n to add one");
		const add = hubPickerProps(hub).actions?.find(action => action.id === "roles:addGrant");
		expect(add?.label).toBe("Add task model");
		hubEvent(hub, { type: "action", act: add!.id });
		expect(state.assigning).toEqual({ kind: "grant" });

		const id = selectorOf(gpt());
		hubEvent(hub, { type: "activate", item: id });
		const supported = ["off", ...getSelectableEfforts(gpt())];
		expect(grants(settings)[id]).toEqual(supported);
		expect(onEfforts(state)).toEqual(supported);
		hub.handleInput("\r");
		expect(state.policyView()).toBe(true);
		expect(state.rolesRows[state.roleIndex]).toEqual({ kind: "grant", role: id, id });

		// `n` on a grant row opens the same picker; Escape returns to Task models without a grant.
		hub.handleInput("n");
		expect(state.assigning).toEqual({ kind: "grant" });
		hub.handleInput(ESC);
		expect(state.policyView()).toBe(true);
		expect(Object.keys(grants(settings))).toEqual([id]);
	});

	test("o toggles chain-only and x revokes a grant, keeping its model-keyed fallback chain", () => {
		const gptId = selectorOf(gpt());
		const sonnetId = selectorOf(sonnet());
		const settings = policySettings({
			models: { [gptId]: ["high"], [sonnetId]: [] },
			fallbackChains: { [gptId]: [sonnetId] },
		});
		const { hub, state } = createHub({ models: [gpt(), sonnet()], settings });
		openTaskModels(hub);
		// Grants in id order, each over its model-keyed chain.
		expect(state.rolesRows.map(row => row.kind)).toEqual(["grant", "grant", "fallback"]);

		hubEvent(hub, { type: "select", item: `grant:${gptId}` });
		hub.handleInput("o");
		expect(cfgModelPolicyChainOnly.get(settings)).toEqual([gptId]);
		expect(badges(hub, `grant:${gptId}`)).toContain("chain-only");
		hub.handleInput("o");
		expect(cfgModelPolicyChainOnly.get(settings)).toEqual([]);

		hub.handleInput("x");
		expect(Object.keys(grants(settings))).toEqual([sonnetId]);
		expect(cfgRetryFallbackChains.get(settings)[gptId]).toEqual([sonnetId]);
		expect(state.rolesRows.map(row => row.kind)).toEqual(["grant"]);
	});

	test("Enter makes a grant the task model, keeping the role's effort until the strip picks another", () => {
		const gptId = selectorOf(gpt());
		const sonnetId = selectorOf(sonnet());
		const settings = policySettings({
			models: { [gptId]: [], [sonnetId]: [] },
			modelRoles: { task: `${sonnetId}:high` },
		});
		const { hub, state } = createHub({ models: [gpt(), sonnet()], settings });
		openTaskModels(hub);
		expect(badges(hub, `grant:${sonnetId}`)).toContain("default");

		hubEvent(hub, { type: "select", item: `grant:${gptId}` });
		hub.handleInput("\r");
		expect(settings.getModelRole("task")).toBe(`${gptId}:high`);
		// The task role's thinking strip offers another effort; closing it keeps the one carried over.
		expect(state.strip?.kind).toBe("thinking");
		hub.handleInput(ESC);
		expect(state.policyView()).toBe(true);
		expect(settings.getModelRole("task")).toBe(`${gptId}:high`);
		expect(badges(hub, `grant:${gptId}`)).toContain("default");
		expect(badges(hub, `grant:${sonnetId}`)).not.toContain("default");

		hub.handleInput("\r");
		const strip = state.strip;
		const low = strip?.kind === "thinking" ? strip.chips.findIndex(chip => chip.thinkingLevel === "low") : -1;
		hubEvent(hub, { type: "action", act: "strip", value: String(low) });
		expect(settings.getModelRole("task")).toBe(`${gptId}:low`);
	});

	test("f on a grant extends its model-keyed chain and lands back on Task models", () => {
		const gptId = selectorOf(gpt());
		const sonnetId = selectorOf(sonnet());
		const settings = policySettings({ models: { [gptId]: [], [sonnetId]: [] } });
		const { hub, state } = createHub({ models: [gpt(), sonnet()], settings });
		openTaskModels(hub);
		hubEvent(hub, { type: "select", item: `grant:${gptId}` });
		hub.handleInput("f");
		expect(state.assigning).toEqual({ kind: "fallback", role: gptId, index: null });

		hubEvent(hub, { type: "activate", item: sonnetId });
		expect(cfgRetryFallbackChains.get(settings)[gptId]).toEqual([sonnetId]);
		// A model with an effort ladder opens the entry's thinking strip; closing it stays on Task models.
		if (state.strip) hub.handleInput(ESC);
		expect(state.policyView()).toBe(true);
		const row = state.rolesRows[state.roleIndex];
		expect(row).toMatchObject({ kind: "fallback", role: gptId, selector: sonnetId });
		// The entry is granted: no policy warning.
		expect(badges(hub, rolesRowKey(row!, state.roleIndex))).toEqual([]);
	});

	test("model-keyed fallback entries outside an enforced policy are marked, not refused", () => {
		const gptId = selectorOf(gpt());
		const sonnetId = selectorOf(sonnet());
		const settings = policySettings({ models: { [gptId]: [] }, fallbackChains: { [gptId]: [sonnetId] } });
		const { hub, state } = createHub({ models: [gpt(), sonnet()], settings });
		openTaskModels(hub);
		const at = state.rolesRows.findIndex(row => row.kind === "fallback");
		const key = rolesRowKey(state.rolesRows[at]!, at);
		expect(badges(hub, key)).toEqual(["not in modelPolicy"]);

		cfgModelPolicyMode.set(settings, "report");
		state.refreshAfterExternalMutation();
		expect(badges(hub, key)).toEqual([]);
	});

	test("model rows carry the policy mark only while the policy is on", () => {
		const gptId = selectorOf(gpt());
		const settings = policySettings({ models: { [gptId]: [] } });
		const { hub, state } = createHub({ models: [gpt(), sonnet()], settings });
		expect(badges(hub, gptId)).toContain("policy");
		cfgModelPolicyMode.set(settings, "off");
		state.refreshAfterExternalMutation();
		expect(badges(hub, gptId)).not.toContain("policy");
		expect(state.policyNote(sonnet())).toBeUndefined();
	});

	test("policy edits from the Session scope still write the Global config", () => {
		const gptId = selectorOf(gpt());
		const settings = policySettings({ models: { [gptId]: [] } });
		const { hub } = createHub({ models: [gpt()], settings });
		clickScope(hub, "Session", 260);
		openTaskModels(hub);
		expect(hubPickerProps(hub).subtitle).toBe("modelPolicy enforce · 1 granted · edits save to Global, not Session");
		hubEvent(hub, { type: "select", item: `grant:${gptId}` });
		hub.handleInput("o");
		expect(settings.getProvenance(cfgModelPolicyChainOnly)).toBe("global");
		expect(cfgModelPolicyChainOnly.get(settings.grantAuthority())).toEqual([gptId]);
	});
});
