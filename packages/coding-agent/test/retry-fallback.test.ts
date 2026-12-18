import { describe, expect, it } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { Api, Model, ModelKind, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	expandDefaultRetryFallbackChains,
	findRetryFallbackCandidates,
	type RetryFallbackResolutionContext,
	parseRetryFallbackSelector,
	resolveRetryFallbackChainKey,
	validateRetryFallbackChains,
} from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import { resolveProviderModelReference } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";

function fixtureModel(provider: string, id: string, api: Api, overrides: Partial<Model> = {}): Model {
	const spec = {
		provider,
		id,
		name: id,
		api,
		baseUrl: "https://fixture.invalid",
		reasoning: false,
		thinking: undefined,
		input: ["text"],
		supportsTools: true,
		contextWindow: 128_000,
		maxTokens: 4096,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		...overrides,
	} satisfies ModelSpec;
	return { ...buildModel(spec), ...spec };
}

const geminiThinking: Partial<Model> = {
	reasoning: true,
	thinking: { mode: "budget", efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High] },
};
const selectorModels = [
	fixtureModel("google", "gemini-2.5-flash", "google-generative-ai", geminiThinking),
	fixtureModel("google-vertex", "gemini-2.5-flash", "google-vertex", geminiThinking),
	fixtureModel("openrouter", "google/gemini-2.5-flash", "openai-completions", geminiThinking),
	fixtureModel("openai", "gpt-4o-mini", "openai-responses"),
	fixtureModel("xai-oauth", "grok-4.7", "openai-responses", {
		reasoning: true,
		thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh] },
	}),
];
const geminiModel = selectorModels[0]!;
const vertexModel = selectorModels[1]!;
const routedModel = selectorModels[2]!;
const geminiSelector = `${geminiModel.provider}/${geminiModel.id}`;
const vertexSelector = `${vertexModel.provider}/${vertexModel.id}`;
const routedSelector = `${routedModel.provider}/${routedModel.id}`;

function getTestModel(provider: string, id: string): Model {
	const model = selectorModels.find(candidate => candidate.provider === provider && candidate.id === id);
	if (!model) throw new Error(`Missing fallback selector fixture: ${provider}/${id}`);
	return model;
}

function createContext(
	chains: RetryFallbackResolutionContext["chains"],
	roles: Record<string, string> = {},
	modelLookup = bundledLookup,
): RetryFallbackResolutionContext {
	return {
		chains,
		getModelRole: role => roles[role],
		getAvailableModels: () => selectorModels,
		modelLookup,
	};
}

function lookup(models: Model[]): NonNullable<RetryFallbackResolutionContext["modelLookup"]> {
	return {
		find: (provider, id) => resolveProviderModelReference(provider, id, models),
		hasProvider: provider => models.some(model => model.provider === provider),
	};
}

// Fixture selectors (exact thinking metadata) plus the bundled models the upstream cases name.
const bundledLookup = lookup([
	...selectorModels,
	...[
		getBundledModel("google", "gemini-3.5-flash"),
		getBundledModel("google-vertex", "gemini-3.5-flash"),
		getBundledModel("openrouter", "google/gemini-3.5-flash"),
	].filter(model => model !== undefined),
]);

describe("retry fallback selector resolution", () => {
	it("chooses exact model, longest wildcard, role and default in order", () => {
		const selector = routedSelector;
		const priority = ["default", "task", "openrouter/*", "openrouter/google/*", selector];
		const chains = Object.fromEntries(priority.map(key => [key, ["openai/gpt-4o-mini"]]));
		const context = createContext(chains, { task: selector });
		for (const key of priority.toReversed()) {
			expect(resolveRetryFallbackChainKey(context, selector, undefined, "task")).toBe(key);
			delete chains[key];
		}
	});

	it("matches keys and entries by catalog identity across dotted and dashed spellings", () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-5-5");
		const models = [sonnet, getBundledModel("openai", "gpt-4o-mini")].filter(model => model !== undefined);
		expect(models).toHaveLength(2);
		const modelLookup = lookup(models);
		const live = "anthropic/claude-sonnet-5-5";

		// The registry accepts the dotted key, so it must outrank the provider wildcard.
		const keyed = createContext(
			{ "anthropic/*": ["openai/gpt-4o-mini:high"], "anthropic/claude-sonnet-5.5": ["openai/gpt-4o-mini"] },
			{},
			modelLookup,
		);
		const key = resolveRetryFallbackChainKey(keyed, live, sonnet);
		expect(key).toBe("anthropic/claude-sonnet-5.5");
		expect(findRetryFallbackCandidates(keyed, key!, live, sonnet).map(candidate => candidate.raw)).toEqual([
			"openai/gpt-4o-mini",
		]);

		// A dotted entry naming the live model is the live model: never a candidate for itself.
		const listed = createContext({ default: ["anthropic/claude-sonnet-5.5", "openai/gpt-4o-mini"] }, {}, modelLookup);
		expect(
			findRetryFallbackCandidates(listed, "default", live, sonnet, { allowMissingPrimary: true }).map(
				candidate => candidate.raw,
			),
		).toEqual(["openai/gpt-4o-mini"]);
	});

	it("keeps effort-routed wire ids distinct from their logical model", () => {
		const mythos = buildModel({
			id: "claude-mythos-9",
			name: "claude-mythos-9",
			api: "devin-agent",
			provider: "devin",
			baseUrl: "https://server.codeium.com",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 64_000,
			requestModelId: "claude-mythos-9-medium",
			thinking: {
				mode: "effort",
				efforts: [Effort.Medium, Effort.High],
				effortRouting: { [Effort.Medium]: "claude-mythos-9-medium", [Effort.High]: "claude-mythos-9-high" },
				requiresEffort: true,
			},
		});
		const modelLookup = lookup([mythos]);

		// An effort-downgrade chain keeps its lower tier as a fallback.
		const downgrade = createContext(
			{ default: ["devin/claude-mythos-9-high", "devin/claude-mythos-9-medium"] },
			{},
			modelLookup,
		);
		expect(
			findRetryFallbackCandidates(downgrade, "default", "devin/claude-mythos-9-high", mythos).map(
				candidate => candidate.raw,
			),
		).toEqual(["devin/claude-mythos-9-medium"]);

		// A key naming the high tier does not capture medium-effort turns.
		const tierKey = createContext(
			{ "devin/claude-mythos-9-high": ["openai/gpt-4o-mini"], "devin/*": ["openai/gpt-4o-mini:high"] },
			{},
			modelLookup,
		);
		expect(resolveRetryFallbackChainKey(tierKey, "devin/claude-mythos-9:medium", mythos)).toBe("devin/*");
	});

	it("does not let a later shared-assignment role steal the default chain", () => {
		const selector = routedSelector;
		const context = createContext(
			{
				vision: ["openai/gpt-4o-mini"],
				default: [geminiSelector],
			},
			{ default: selector, vision: selector },
		);
		expect(resolveRetryFallbackChainKey(context, selector)).toBe("default");
		expect(resolveRetryFallbackChainKey(context, selector, undefined, "default")).toBe("default");
		expect(resolveRetryFallbackChainKey(context, selector, undefined, "vision")).toBe("vision");
	});

	it("uses a hinted role chain when its unqualified primary cannot resolve", () => {
		const context = createContext({ task: ["openai/gpt-4o-mini"] });
		const chainKey = resolveRetryFallbackChainKey(context, "missing-model:high", undefined, "task");
		expect(chainKey).toBe("task");
		if (!chainKey) throw new Error("Expected hinted role fallback chain");
		expect(
			findRetryFallbackCandidates(context, chainKey, "missing-model:high", undefined, {
				allowMissingPrimary: true,
			}),
		).toEqual([
			{
				raw: "openai/gpt-4o-mini",
				provider: "openai",
				id: "gpt-4o-mini",
				thinkingLevel: undefined,
			},
		]);
	});

	it("stops a role chain when its primary assignment is removed at runtime", () => {
		const context = createContext({
			slow: [geminiSelector, "openai/gpt-4o-mini"],
		});
		expect(findRetryFallbackCandidates(context, "slow", geminiSelector)).toEqual([]);
	});

	it("expands wildcard candidates from the current selector", () => {
		const selector = routedSelector;
		const context = createContext({ "openrouter/google/*": ["google-vertex/*"] });
		const candidates = findRetryFallbackCandidates(context, "openrouter/google/*", selector);
		expect(candidates).toEqual([
			{
				raw: vertexSelector,
				provider: vertexModel.provider,
				id: vertexModel.id,
				thinkingLevel: undefined,
			},
		]);
	});

	it("keeps fixed and automatic effort distinct from inherited effort", () => {
		const entries = ["openai/gpt-4o-mini:low", "openai/gpt-4o-mini:auto", geminiSelector];
		const context = createContext({ default: entries });
		const expected = [ThinkingLevel.Low, "auto", undefined] as const;
		expect(entries.map(entry => parseRetryFallbackSelector(entry, context.modelLookup)?.thinkingLevel)).toEqual([
			...expected,
		]);
		const candidates = findRetryFallbackCandidates(context, "default", "xai-oauth/grok-4.7:high");
		expect(candidates.map(candidate => candidate.raw)).toEqual(entries);
		expect(candidates.map(candidate => candidate.thinkingLevel)).toEqual([...expected]);
	});

	it("matches an auto-keyed primary at any effort without demoting it behind a fixed effort", () => {
		const model = geminiModel;
		const auto = `${geminiSelector}:auto`;
		const low = `${geminiSelector}:low`;
		const context = createContext({
			[auto]: ["openai/gpt-4o-mini"],
			[low]: [vertexSelector],
		});
		expect(resolveRetryFallbackChainKey(context, auto, model)).toBe(auto);
		expect(resolveRetryFallbackChainKey(context, low, model)).toBe(low);
		expect(resolveRetryFallbackChainKey(context, `${geminiSelector}:high`, model)).toBe(auto);
	});

	it("inherits the default chain only for chat roles and preserves explicit empty kind chains", () => {
		const defaultChain = ["openai/gpt-4o-mini"];
		const expanded = expandDefaultRetryFallbackChains({ default: defaultChain, slow: [geminiSelector], judge: [] }, [
			"default",
			"task",
			"slow",
			"judge",
			"image",
			"web",
		]);
		expect(expanded.task).toEqual(defaultChain);
		expect(expanded.judge).toEqual([]);
		expect(expanded.image).toBeUndefined();
		expect(expanded.web).toBeUndefined();
	});

	// Fixture gemini supports minimal..high, so `max` is an unsupported effort that clamps to `high`.
	const gemini = geminiModel;
	const base = geminiSelector;
	const low = `${base}:low`;
	const high = `${base}:high`;
	const max = `${base}:max`;
	const alias = `${base}:hi`;
	it.each([
		["exact effort beats first different effort", [max, low], low, undefined, low],
		["exact effort beats later different effort", [low, max], low, undefined, low],
		["bare key matches any effort", [base], low, undefined, base],
		["explicit effort beats bare key", [base, low], low, undefined, low],
		["different effort is not adopted", [max], low, undefined, undefined],
		["different effort falls back to default", [max, "default"], low, undefined, "default"],
		["different effort falls back to hinted role", [max, "smol"], low, "smol", "smol"],
		["alias matches canonical effort", [alias], high, undefined, alias],
		["unsupported effort clamps to active effort", [max], high, undefined, max],
		["exact effort beats a clamped match", [max, high], high, undefined, high],
	] as const)("%s", (_name, keys, live, hint, expected) => {
		const context = createContext(Object.fromEntries(keys.map(key => [key, ["openai/gpt-4o-mini"]])));
		expect(resolveRetryFallbackChainKey(context, live, gemini, hint)).toBe(expected);
	});

	it("uses the default chain when the live model matches no role primary (#12421)", () => {
		const live = "openrouter/google/gemini-3.5-flash";
		const context = createContext(
			{
				default: ["openai/gpt-4o-mini", "google/gemini-3.5-flash"],
				slow: ["openai/gpt-4o-mini"],
			},
			{ default: "google/gemini-3.5-flash", slow: "openai/gpt-4o-mini" },
		);
		expect(resolveRetryFallbackChainKey(context, live)).toBe("default");
		// The effective chain leads with `default`'s primary, then the configured entries.
		expect(findRetryFallbackCandidates(context, "default", live).map(candidate => candidate.raw)).toEqual([
			"google/gemini-3.5-flash",
			"openai/gpt-4o-mini",
		]);
	});

	it("keeps a role's chain when the live effort differs from the role's explicit effort (#13789)", () => {
		const model = getTestModel("xai-oauth", "grok-4.7");
		const high = "xai-oauth/grok-4.7:high";
		const xhigh = "xai-oauth/grok-4.7:xhigh";

		// A spawn `effort` or `/thinking` moved the session off the role's effort.
		const roleOnly = createContext({ task: ["openai/gpt-4o-mini"] }, { task: high });
		expect(resolveRetryFallbackChainKey(roleOnly, xhigh, model)).toBe("task");
		expect(findRetryFallbackCandidates(roleOnly, "task", xhigh, model).map(candidate => candidate.raw)).toEqual([
			"openai/gpt-4o-mini",
		]);

		// A role assigned the live effort still outranks one assigned another effort.
		const exactRole = createContext(
			{ task: ["openai/gpt-4o-mini"], slow: ["openai/gpt-4o-mini:high"] },
			{ task: high, slow: xhigh },
		);
		expect(resolveRetryFallbackChainKey(exactRole, xhigh, model)).toBe("slow");

		// Model-selector keys stay effort-exact.
		const modelKey = createContext({ [high]: ["openai/gpt-4o-mini"] });
		expect(resolveRetryFallbackChainKey(modelKey, xhigh, model)).toBeUndefined();
	});

	it("does not adopt a model-kind role's chain for a chat session on the same model", () => {
		const model = fixtureModel("google-antigravity", "gemini-3.8-flash", "google-gemini-cli", geminiThinking);
		const webModel = fixtureModel("web", "parallel", "web-search");
		const live = "google-antigravity/gemini-3.8-flash:medium";
		const models = [model, webModel];
		const roleModels: Record<string, string> = {
			web: "google-antigravity/gemini-3.8-flash:minimal",
			task: live,
		};
		const withWebChain = (chains: RetryFallbackResolutionContext["chains"]) =>
			createContext(chains, roleModels, lookup(models));

		// `web` owns the live model at a different effort; its chain is search providers.
		const webOnly = withWebChain({ web: ["web/parallel"] });
		expect(resolveRetryFallbackChainKey(webOnly, live, model)).toBeUndefined();

		// A matching chat role or `default` is still found past the kind role.
		const withTask = withWebChain({ web: ["web/parallel"], task: ["google/gemini-3.5-flash"] });
		expect(resolveRetryFallbackChainKey(withTask, live, model)).toBe("task");
		const withDefault = withWebChain({ web: ["web/parallel"], default: ["google/gemini-3.5-flash"] });
		expect(resolveRetryFallbackChainKey(withDefault, live, model)).toBe("default");

		// A web-search caller names its role explicitly and keeps its own chain.
		expect(resolveRetryFallbackChainKey(webOnly, live, model, "web")).toBe("web");
	});
});

describe("direct Bifrost fallback occurrences", () => {
	it("retains primary aliases, effort, live alias expansion, current index and wraparound without extra attempts", () => {
		const make = (id: string) =>
			buildModel({
				provider: "bifrost",
				id,
				name: id,
				api: "openai-completions",
				baseUrl: "https://bifrost.invalid/v1",
				reasoning: true,
				thinking: { mode: "effort", efforts: [Effort.Low, Effort.High] },
				input: ["text"],
				supportsTools: true,
				contextWindow: 128000,
				maxTokens: 4096,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			});
		const primary = make("team-gateway/bifrost/vendor/primary");
		const gateway = make("team-gateway/bifrost/vendor/fallback");
		const direct = {
			...make("vendor/fallback"),
			requestModelId: "direct-wire",
			baseUrl: "https://direct.invalid/v1",
		};
		const tail = make("vendor/tail");
		const nextGateway = make("team-gateway/bifrost/vendor/next");
		const nextDirect = make("vendor/next");
		const models = [primary, gateway, direct, tail, nextGateway, nextDirect, make("vendor/primary")];
		let available = models;
		const settings = Settings.isolated({
			modelRoles: {
				worker: "bifrost/team-gateway/bifrost/vendor/primary:high",
				tiny: "bifrost/team-gateway/bifrost/vendor/fallback:low",
			},
		});
		const context: RetryFallbackResolutionContext = {
			chains: { worker: ["@worker", "@tiny", "bifrost/vendor/fallback:low", "bifrost/vendor/tail"] },
			getModelRole: role => settings.getModelRole(role),
			modelLookup: {
				find: (provider, id) => models.find(model => model.provider === provider && model.id === id),
				hasProvider: provider => models.some(model => model.provider === provider),
			},
			getAvailableModels: () => available,
		};
		const primarySelector = "bifrost/team-gateway/bifrost/vendor/primary:high";
		const first = findRetryFallbackCandidates(context, "worker", primarySelector, primary);
		expect(first.map(candidate => candidate.raw)).toEqual(["bifrost/vendor/fallback:low", "bifrost/vendor/tail"]);
		expect(first[0]).toMatchObject({
			thinkingLevel: Effort.Low,
			originalRaw: "bifrost/team-gateway/bifrost/vendor/fallback:low",
		});
		expect(
			findRetryFallbackCandidates(
				context,
				"worker",
				"bifrost/team-gateway/bifrost/vendor/fallback:low",
				gateway,
			).map(candidate => candidate.raw),
		).toEqual(["bifrost/vendor/tail"]);
		expect(
			findRetryFallbackCandidates(context, "worker", "bifrost/vendor/fallback:low", direct, {
				wrapAround: true,
			}).map(candidate => candidate.raw),
		).toEqual(["bifrost/vendor/tail", primarySelector]);
		available = models.filter(model => model !== direct);
		expect(
			findRetryFallbackCandidates(context, "worker", "bifrost/vendor/fallback:low", direct, {
				wrapAround: true,
			}).map(candidate => candidate.raw),
		).toEqual(["bifrost/vendor/tail", primarySelector]);
		settings.overrideModelRoles({ tiny: "bifrost/team-gateway/bifrost/vendor/next:low" });
		expect(
			findRetryFallbackCandidates(context, "worker", primarySelector, primary).map(candidate => candidate.raw),
		).toEqual(["bifrost/vendor/next:low", "bifrost/vendor/fallback:low", "bifrost/vendor/tail"]);
	});

	it("retains automatic mode separately from fixed effort at the same preferred fallback identity", () => {
		const make = (id: string) =>
			buildModel({
				provider: "bifrost",
				id,
				name: id,
				api: "openai-completions",
				baseUrl: "https://bifrost.invalid/v1",
				reasoning: true,
				thinking: { mode: "effort", efforts: [Effort.Low, Effort.High] },
				input: ["text"],
				supportsTools: true,
				contextWindow: 128000,
				maxTokens: 4096,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			});
		const primary = make("team-gateway/bifrost/vendor/primary");
		const gateway = make("team-gateway/bifrost/vendor/fallback");
		const direct = make("vendor/fallback");
		const models = [primary, gateway, direct];
		let available = models;
		const primarySelector = "bifrost/team-gateway/bifrost/vendor/primary:high";
		const context: RetryFallbackResolutionContext = {
			chains: {
				worker: [
					"bifrost/team-gateway/bifrost/vendor/fallback:auto",
					"bifrost/team-gateway/bifrost/vendor/fallback:high",
				],
			},
			getModelRole: () => primarySelector,
			modelLookup: {
				find: (provider, id) => models.find(model => model.provider === provider && model.id === id),
				hasProvider: provider => provider === "bifrost",
			},
			getAvailableModels: () => available,
		};
		const candidates = findRetryFallbackCandidates(context, "worker", primarySelector, primary);
		expect(candidates.map(candidate => candidate.raw)).toEqual([
			"bifrost/vendor/fallback:auto",
			"bifrost/vendor/fallback:high",
		]);
		expect(candidates[0]).toMatchObject({
			thinkingLevel: "auto",
			originalRaw: "bifrost/team-gateway/bifrost/vendor/fallback:auto",
		});
		expect(
			findRetryFallbackCandidates(context, "worker", "bifrost/vendor/fallback:high", direct, {
				wrapAround: true,
			}).map(candidate => candidate.raw),
		).toEqual([primarySelector, "bifrost/vendor/fallback:auto"]);
		available = models.filter(model => model !== direct);
		expect(
			findRetryFallbackCandidates(context, "worker", "bifrost/vendor/fallback:high", direct, {
				wrapAround: true,
			}).map(candidate => candidate.raw),
		).toEqual([primarySelector, "bifrost/team-gateway/bifrost/vendor/fallback:auto"]);
	});

	it("continues after the exact fixed-effort occurrence when a preferred route disappears behind an earlier suffixless occurrence", () => {
		const make = (id: string) =>
			buildModel({
				provider: "bifrost",
				id,
				name: id,
				api: "openai-completions",
				baseUrl: "https://bifrost.invalid/v1",
				reasoning: true,
				thinking: { mode: "effort", efforts: [Effort.Low, Effort.High] },
				input: ["text"],
				supportsTools: true,
				contextWindow: 128000,
				maxTokens: 4096,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			});
		const primary = make("vendor/primary");
		const gateway = make("team-gateway/bifrost/vendor/fallback");
		const direct = make("vendor/fallback");
		const tail = make("vendor/tail");
		const models = [primary, gateway, direct, tail];
		let available = models;
		const context: RetryFallbackResolutionContext = {
			chains: {
				worker: [
					"bifrost/team-gateway/bifrost/vendor/fallback",
					"bifrost/team-gateway/bifrost/vendor/fallback:low",
					"bifrost/vendor/tail",
				],
			},
			getModelRole: () => "bifrost/vendor/primary",
			modelLookup: {
				find: (provider, id) => models.find(model => model.provider === provider && model.id === id),
				hasProvider: provider => provider === "bifrost",
			},
			getAvailableModels: () => available,
		};
		expect(
			findRetryFallbackCandidates(context, "worker", "bifrost/vendor/fallback:low", direct).map(
				candidate => candidate.raw,
			),
		).toEqual(["bifrost/vendor/tail"]);
		available = models.filter(model => model !== direct);
		expect(
			findRetryFallbackCandidates(context, "worker", "bifrost/vendor/fallback:low", direct).map(
				candidate => candidate.raw,
			),
		).toEqual(["bifrost/vendor/tail"]);
		expect(
			findRetryFallbackCandidates(context, "worker", "bifrost/vendor/fallback:low", direct, {
				wrapAround: true,
			}).map(candidate => candidate.raw),
		).toEqual(["bifrost/vendor/tail", "bifrost/vendor/primary", "bifrost/team-gateway/bifrost/vendor/fallback"]);
	});

	it("keeps configured wrappers when no authorized counterpart pool exists", () => {
		const base = getTestModel("openai", "gpt-4o-mini");
		const primary = { ...base, provider: "bifrost", id: "vendor/primary" };
		const gateway = { ...base, provider: "bifrost", id: "team-gateway/bifrost/vendor/fallback" };
		const direct = { ...gateway, id: "vendor/fallback" };
		const models = [primary, gateway, direct];
		const context: RetryFallbackResolutionContext = {
			chains: { worker: ["bifrost/team-gateway/bifrost/vendor/fallback"] },
			getModelRole: () => "bifrost/vendor/primary",
			modelLookup: {
				find: (provider, id) => models.find(model => model.provider === provider && model.id === id),
				hasProvider: provider => provider === "bifrost",
			},
			getAvailableModels: () => [primary, gateway],
		};
		expect(
			findRetryFallbackCandidates(context, "worker", "bifrost/vendor/primary", primary).map(
				candidate => candidate.raw,
			),
		).toEqual(["bifrost/team-gateway/bifrost/vendor/fallback"]);
	});
});

describe("retry fallback route validation", () => {
	it("accepts upstream-pinned keys and entries without credentials or the full catalog but warns for unknown models", () => {
		const model = getBundledModel("openrouter", "qwen/qwen3-coder");
		if (!model) throw new Error("Expected bundled OpenRouter test model");
		const models = [model];
		const registry = {
			find: (provider: string, id: string) => resolveProviderModelReference(provider, id, models),
			hasProvider: (provider: string) => provider === "openrouter",
			getProviderModels: (provider: string) => models.filter(candidate => candidate.provider === provider),
			getAll: (): Model[] => {
				throw new Error("Route validation must not compose the full catalog");
			},
		};
		const pinned = "openrouter/qwen/qwen3-coder:exacto@cerebras";
		const unknown = "openrouter/unknown-model:exacto@cerebras";
		const settings = Settings.isolated({
			"retry.fallbackChains": {
				[pinned]: [],
				[unknown]: [],
				default: [pinned, "openrouter/qwen/qwen3-coder:high@cerebras", unknown],
			},
		});
		const warnings: string[] = [];

		validateRetryFallbackChains(settings, registry, warning => warnings.push(warning));

		expect(warnings).toEqual([
			`retry.fallbackChains key references unknown model: ${unknown}`,
			`Fallback chain for role 'default' references unknown model: ${unknown}`,
		]);
	});
});

describe("retry fallback kind-role validation", () => {
	const chatModel = getTestModel("openai", "gpt-4o-mini");
	const judgeModel = fixtureModel("fixture", "test-judge", "typesafe", { kind: "judge", supportsTools: false });
	const imageModel = fixtureModel("fixture", "test-image", "openai-images", { kind: "image", supportsTools: false });
	const models = [chatModel, judgeModel, imageModel];
	const registry = {
		getAll: (kind: ModelKind | "all" = "chat") =>
			kind === "all" ? models : models.filter(model => (model.kind ?? "chat") === kind),
		find: (provider: string, id: string) => models.find(model => model.provider === provider && model.id === id),
		hasProvider: (provider: string) => models.some(model => model.provider === provider),
		getProviderModels: (provider: string) => models.filter(model => model.provider === provider),
	};

	function warningsFor(chains: Record<string, string[]>, modelRoles: Record<string, string> = {}, pending = false) {
		const warnings: string[] = [];
		validateRetryFallbackChains(
			Settings.isolated({ "retry.fallbackChains": chains, modelRoles }),
			registry,
			warning => warnings.push(warning),
			{ isDiscoveryPending: provider => pending && provider === "litellm" },
		);
		return warnings;
	}

	it("accepts aliases and fuzzy kind selectors without provider credentials", () => {
		expect(
			warningsFor({ judge: ["@judge", "test-judge"] }, { judge: `${judgeModel.provider}/${judgeModel.id}` }),
		).toEqual([]);
	});

	it("warns for wrong-kind or unknown selectors but defers pending discovery", () => {
		const wrong = `${imageModel.provider}/${imageModel.id}`;
		const missing = `${chatModel.provider}/missing-judge`;
		expect(warningsFor({ judge: [wrong, missing, "litellm/pending-judge"] }, {}, true)).toEqual([
			expect.stringContaining(wrong),
			expect.stringContaining(missing),
		]);
	});

	it("validates provider-qualified kind-role entries without composing the full catalog", () => {
		let fullCatalogReads = 0;
		const countingRegistry = {
			...registry,
			getAll: (kind: ModelKind | "all" = "chat") => {
				fullCatalogReads++;
				return registry.getAll(kind);
			},
		};
		const warnings: string[] = [];

		validateRetryFallbackChains(
			Settings.isolated({ "retry.fallbackChains": { judge: [`${judgeModel.provider}/${judgeModel.id}`] } }),
			countingRegistry,
			warning => warnings.push(warning),
		);
		expect(warnings).toEqual([]);
		expect(fullCatalogReads).toBe(0);

		// A provider-less pattern has no provider slice to check; it must still resolve.
		validateRetryFallbackChains(
			Settings.isolated({ "retry.fallbackChains": { judge: ["test-judge"] } }),
			countingRegistry,
			warning => warnings.push(warning),
		);
		expect(warnings).toEqual([]);
		expect(fullCatalogReads).toBe(1);
	});
});
