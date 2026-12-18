import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effort, type Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { factoryDroidRegistry } from "@oh-my-pi/pi-catalog/compat/factory-droid";
import { buildFactoryDroidModel } from "@oh-my-pi/pi-catalog/discovery";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import {
	getModelMatchPreferences,
	parseModelPattern,
	resolveModelOverride,
} from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { Agent } from "@oh-my-pi/pi-agent-core";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionTools, type SessionToolsHost } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { getLogsDir, getProjectAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { parseAgent } from "@oh-my-pi/pi-coding-agent/task/agents";
import {
	assertPerCallDispatchModel,
	assertPerCallModelApproved,
	getPerCallModelAdvertisement,
	isPerCallModelApproved,
	parentModelGrantPattern,
	PerCallModelError,
	PerCallModelUnavailableError,
	type PerCallModelGrants,
} from "@oh-my-pi/pi-coding-agent/task/model-approval";
import { modelPolicySelectEnabled } from "@oh-my-pi/pi-coding-agent/config/model-policy";
import type { AgentSource } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { YAML } from "bun";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";

const target = createMockModel({ id: "target" });
const other = createMockModel({ id: "other" });
const bracketed = createMockModel({ id: "glm[1m]" });
const bracketImposter = createMockModel({ id: "glm1" });
const wildcardLiteral = createMockModel({ id: "target*" });
const image = { ...createMockModel({ id: "painter" }), kind: "image" as const };
const routerModel = (provider: string, id: string, baseUrl: string) =>
	buildModel({
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
	});
const sonnet = routerModel("openrouter", "anthropic/claude-sonnet-4.5", "https://openrouter.ai/api/v1");
const pinnedSonnet = parseModelPattern("openrouter/anthropic/claude-sonnet-4.5@anthropic", [sonnet]).model!;
// Separate catalog models: the base costs 8x the `:low` variant's input price.
const codingRouter = routerModel("nanogpt", "nanogpt/coding-router", "https://nano-gpt.com/api/v1");
const codingRouterLow = routerModel("nanogpt", "nanogpt/coding-router:low", "https://nano-gpt.com/api/v1");
const droidFable = buildModel(
	buildFactoryDroidModel(
		factoryDroidRegistry().find(entry => entry.spec.id === "claude-fable-5")!,
		{ apiProviders: ["anthropic"] },
	),
);
const chat = [
	target,
	other,
	bracketed,
	bracketImposter,
	wildcardLiteral,
	sonnet,
	codingRouter,
	codingRouterLow,
	droidFable,
];
const registry = {
	getAll: () => [...chat, image],
	getAvailable: (kind?: string) => (kind === "chat" ? chat : [...chat, image]),
};

function approved(
	model: Model,
	grants: PerCallModelGrants,
	modelRegistry: Parameters<typeof assertPerCallModelApproved>[2] = registry,
): boolean {
	try {
		assertPerCallModelApproved(model, grants, modelRegistry);
		return true;
	} catch (error) {
		if (!(error instanceof PerCallModelError)) throw error;
		return false;
	}
}

interface Row {
	settings?: Record<string, unknown>;
	agentSource?: AgentSource;
	agentModel?: string[];
	agentRemoved?: boolean;
	parentModelPattern?: string;
	model?: Model;
	unavailable?: Model;
	/** Settings injected by a subagent overlay on top of `settings`. */
	overlay?: Record<string, unknown>;
}

/** Row whose operator settings set the `review` role to `review`, plus `extra` settings. */
const review = (value: string, extra: Record<string, unknown> = {}, row: Row = {}): Row => ({
	...row,
	settings: { modelRoles: { review: value }, ...extra },
});
const userAgent = (row: Row = {}): Row => ({ agentSource: "user", agentModel: ["mock/target"], ...row });
const PINNED = "openrouter/anthropic/claude-sonnet-4.5@anthropic";
const LOW = "nanogpt/nanogpt/coding-router:low";

const SONNET = "openrouter/anthropic/claude-sonnet-4.5";
const rows: Array<[string, boolean, Row?]> = [
	["nothing configured", false],
	["configured chat role value", true, review("mock/target")],
	["role value with a level", true, review("mock/target:high")],
	["one candidate of a role list", true, review("mock/other,mock/target")],
	// Globs route a role but never grant: the operator must name each per-call model.
	["a provider glob role value", false, review("mock/*")],
	["a bare-id glob role value", false, review("tar?et")],
	["a glob agent frontmatter model", false, { agentSource: "bundled", agentModel: ["mock/*"] }],
	["a mixed role keeps its concrete grant without broadening through its glob", false, review("mock/*, mock/other")],
	[
		"a mixed frontmatter value keeps its concrete grant",
		true,
		{ agentSource: "bundled", agentModel: ["mock/*", "mock/target"] },
	],
	[
		"a catalog literal containing a wildcard is never a role grant",
		false,
		review("mock/target*", {}, { model: wildcardLiteral }),
	],
	[
		"a catalog literal containing a wildcard is never a frontmatter grant",
		false,
		userAgent({ agentModel: ["mock/target*"], model: wildcardLiteral }),
	],
	["non-chat role value", false, { settings: { modelRoles: { image: "mock/target" } } }],
	["role alias is not expanded into defaults", false, review("@smol")],
	["bare * is @default, not a glob", false, review("*")],
	["parent's live model", true, { parentModelPattern: "mock/target" }],
	["bundled agent frontmatter", true, userAgent({ agentSource: "bundled" })],
	["user agent frontmatter", true, userAgent()],
	["project agent frontmatter", false, userAgent({ agentSource: "project" })],
	["removed agent's frontmatter", false, userAgent({ agentRemoved: true })],
	["disabled agent's frontmatter", false, userAgent({ settings: { "task.disabledAgents": ["worker"] } })],
	["agent override entry", false, { settings: { "task.agentModelOverrides": { worker: "mock/target" } } }],
	["retry fallback chain entry", false, review("mock/other", { "retry.fallbackChains": { review: ["mock/target"] } })],
	["brackets in a literal id are not a glob", true, review("mock/glm[1m]", {}, { model: bracketed })],
	[
		"unavailable bracketed literal",
		false,
		review("mock/glm[1m]", {}, { unavailable: bracketed, model: bracketImposter }),
	],
	["a non-chat model never qualifies", false, review("mock/painter", {}, { model: image })],
	["upstream-pinned role vs the unpinned model", false, review(PINNED, {}, { model: sonnet })],
	["upstream-pinned role vs its pinned route", true, review(PINNED, {}, { model: pinnedSonnet })],
	["unpinned role vs a pinned route", false, review(SONNET, {}, { model: pinnedSonnet })],
	["catalog id with a level-shaped suffix", true, review(LOW, {}, { model: codingRouterLow })],
	[
		"unavailable level-suffixed literal",
		false,
		review(LOW, {}, { unavailable: codingRouterLow, model: codingRouter }),
	],
	[
		"unavailable bare level-suffixed literal",
		false,
		review("nanogpt/coding-router:low", {}, { unavailable: codingRouterLow, model: codingRouter }),
	],
	["a Factory chat role", true, review("factory-droid/claude-fable-5", {}, { model: droidFable })],
	["a subagent overlay's injected role", false, { overlay: { modelRoles: { advisor: "mock/target" } } }],
	[
		"operator role through a child overlay",
		true,
		review("mock/target", {}, { overlay: { modelRoles: { advisor: "mock/other" } } }),
	],
];

describe("per-call model advertisement", () => {
	it("advertises no built-in role defaults", () => {
		expect(getPerCallModelAdvertisement(Settings.isolated())).toEqual({
			policy: false,
			roles: [],
			models: [],
			omittedModels: 0,
			parentModel: true,
			refuses: true,
			fallback: false,
		});
	});

	it("advertises a configured policy's guide roles and runnable-model count, not the models", () => {
		const policy = (mode: string, fallback: string) =>
			Settings.isolated({
				modelPolicy: {
					mode,
					fallback,
					models: { "anthropic/claude-opus-5-5": ["medium"], "openai/gpt-5.5": [] },
					guide: { task: "code that ships" },
				},
				modelRoles: { task: "anthropic/claude-opus-5-5:medium" },
			});
		expect(getPerCallModelAdvertisement(policy("report", "within-policy"), sonnet)).toEqual({
			policy: true,
			roles: [{ role: "task", value: "anthropic/claude-opus-5-5:medium", use: "code that ships" }],
			// The menu no longer enumerates policy models; runnableCount feeds the hint.
			models: [],
			omittedModels: 1,
			parentModel: false,
			refuses: false,
			fallback: true,
		});
		expect(getPerCallModelAdvertisement(policy("enforce", "off"))).toMatchObject({ refuses: true, fallback: false });
	});

	it("keeps the configured default value as a grant without advertising its alias", () => {
		const settings = Settings.isolated({ modelRoles: { default: "mock/target" } });
		expect(approved(target, { settings, agentName: "worker" })).toBe(true);
		expect(getPerCallModelAdvertisement(settings, undefined, registry).roles).toEqual([]);
	});

	it("keeps configured role order and selectors while filtering and deduplicating grants", () => {
		const settings = Settings.isolated({
			modelRoles: {
				smol: "anthropic/claude-haiku-4-5",
				image: "image/provider",
				judge: "judge/provider",
				web: "web/provider",
				alias: "@smol",
				legacyAlias: "pi/slow",
				defaulted: "default",
				inherited: "inherit",
				starAlias: "*",
				slow: "unavailable/model@upstream:high",
				custom: "anthropic/*, @slow, default, mock/target, anthropic/*, inherit",
			},
		});
		expect(getPerCallModelAdvertisement(settings)).toEqual({
			policy: false,
			roles: [
				{ role: "smol", value: "anthropic/claude-haiku-4-5" },
				{ role: "slow", value: "unavailable/model@upstream:high" },
				{ role: "custom", value: "mock/target" },
			],
			models: [],
			omittedModels: 0,
			parentModel: true,
			refuses: true,
			fallback: false,
		});
	});

	it("advertises a literal level-shaped identity without a registry", () => {
		const identity = "nanogpt/nanogpt/coding-router:low";
		const settings = Settings.isolated({ modelRoles: { review: identity } });
		expect(getPerCallModelAdvertisement(settings)).toMatchObject({
			roles: [{ role: "review", value: identity }],
		});
	});

	it("advertises a bare role as an exact selector", () => {
		const settings = Settings.isolated({ modelRoles: { review: "target" } });
		expect(approved(target, { settings, agentName: "worker" })).toBe(true);
		expect(getPerCallModelAdvertisement(settings, undefined, registry).roles).toEqual([
			{ role: "review", value: "mock/target" },
		]);
		expect(advertised(settings).models).toEqual([{ id: "mock/target", efforts: [] }]);
	});

	it("withholds the own-model clause when the parent's routing cannot be written as one selector", () => {
		const settings = Settings.isolated({ modelRoles: { smol: "mock/target" } });
		const multiRoute = {
			...sonnet,
			compat: { ...sonnet.compat, openRouterRouting: { only: ["anthropic", "google-vertex"] } },
		} as Model;
		expect(getPerCallModelAdvertisement(settings, multiRoute).parentModel).toBe(false);
		expect(getPerCallModelAdvertisement(settings, sonnet).parentModel).toBe(true);
		expect(getPerCallModelAdvertisement(settings).parentModel).toBe(true);
	});

	it("reads live grant authority: derived settings never grant, host overlays do", () => {
		const root = Settings.isolated({ modelRoles: { smol: "mock/target" } });
		const child = root.overlay({ modelRoles: { slow: "mock/other" } }, { derived: true });
		expect(getPerCallModelAdvertisement(child)).toEqual(getPerCallModelAdvertisement(root));
		root.setModelRole("smol", "mock/edited");
		expect(getPerCallModelAdvertisement(child)).toEqual({
			policy: false,
			roles: [{ role: "smol", value: "mock/edited" }],
			models: [],
			omittedModels: 0,
			parentModel: true,
			refuses: true,
			fallback: false,
		});

		const host = root.overlay({ modelRoles: { slow: "host/model" } });
		expect(getPerCallModelAdvertisement(host)).toEqual({
			policy: false,
			roles: [
				{ role: "slow", value: "host/model" },
				{ role: "smol", value: "mock/edited" },
			],
			models: [],
			omittedModels: 0,
			parentModel: true,
			refuses: true,
			fallback: false,
		});
	});

	function advertised(settings: Settings, modelRegistry: Parameters<typeof assertPerCallModelApproved>[2] = registry) {
		const advertisement = getPerCallModelAdvertisement(settings, undefined, modelRegistry);
		const grants = {
			settings,
			agentName: "worker",
			matchPreferences: getModelMatchPreferences(settings.grantAuthority()),
		};
		for (const { id } of advertisement.models) {
			const model = resolveModelOverride([id], modelRegistry, undefined, { exactOnly: true }).model;
			expect(model, `exact request ${id}`).toBeDefined();
			if (!model) throw new Error(`Advertised model ${id} is not exactly requestable`);
			expect(() => assertPerCallModelApproved(model, grants, modelRegistry), id).not.toThrow();
			expect(isPerCallModelApproved(model, grants, modelRegistry), id).toBe(true);
		}
		return advertisement;
	}

	it("resolves every role-list candidate, preserves literal level-shaped ids and upstream pins", () => {
		const settings = Settings.isolated({
			modelRoles: {
				review: ["mock/target:high", "mock/other"],
				literal: "nanogpt/nanogpt/coding-router:low",
				routed: "openrouter/anthropic/claude-sonnet-4.5@anthropic:high",
				image: "mock/painter",
			},
		});
		expect(advertised(settings).models).toEqual([
			{ id: "mock/other", efforts: [] },
			{ id: "mock/target", efforts: [] },
			{ id: "nanogpt/nanogpt/coding-router:low", efforts: [] },
			{ id: "openrouter/anthropic/claude-sonnet-4.5@anthropic", efforts: [] },
		]);
	});

	it("uses the same usage preferences as approval for ambiguous role values", () => {
		const first = createMockModel({ id: "worker-a" });
		const second = createMockModel({ id: "worker-b" });
		const settings = Settings.isolated(
			{ modelRoles: { review: "worker" } },
			{ storage: { getModelUsageOrder: () => ["mock/worker-b", "mock/worker-a"] } as AgentStorage },
		);
		const modelRegistry = { getAll: () => [first, second], getAvailable: () => [first, second] };
		expect(advertised(settings, modelRegistry).models.map(model => model.id)).toEqual(["mock/worker-b"]);
	});

	it("advertises mixed-case ids exactly as dispatch approves them", () => {
		const mixedCase = createMockModel({ id: "MiniMax-M2" });
		const modelRegistry = { getAll: () => [mixedCase], getAvailable: () => [mixedCase] };
		const settings = Settings.isolated({ modelRoles: { review: "mock/MiniMax-M2" } });
		expect(approved(mixedCase, { settings, agentName: "worker" }, modelRegistry)).toBe(true);
		expect(advertised(settings, modelRegistry).models.map(model => model.id)).toEqual(["mock/MiniMax-M2"]);
		expect(advertised(settings, modelRegistry).roles).toEqual([{ role: "review", value: "mock/MiniMax-M2" }]);
	});

	it("labels every role with a usable approved model", () => {
		const settings = Settings.isolated({ modelRoles: { review: "mock/target,mock/other", smol: "mock/other" } });
		expect(advertised(settings).roles.map(({ role }) => role)).toEqual(["review", "smol"]);
	});

	it("keeps provider-qualified role selectors, including with a cold catalog", () => {
		const settings = Settings.isolated({ modelRoles: { review: "mock/target,mock/other" } });
		const roles = [{ role: "review", value: "mock/target, mock/other" }];
		expect(advertised(settings).roles).toEqual(roles);
		expect(advertised(settings, { getAll: () => [target], getAvailable: () => [] }).roles).toEqual(roles);
	});

	it("keeps roles whose admitted models fall beyond the concrete listing cap", () => {
		const models = Array.from({ length: 31 }, (_, index) => createMockModel({ id: `first-${index}` }));
		const finalModel = createMockModel({ id: "last-role-model" });
		const catalog = [...models, finalModel];
		const settings = Settings.isolated({
			modelRoles: { first: models.map(model => `mock/${model.id}`), last: "mock/last-role-model" },
		});
		const advertisement = advertised(settings, { getAll: () => catalog, getAvailable: () => catalog });
		expect(advertisement.models).toHaveLength(30);
		expect(advertisement.roles.map(({ role }) => role)).toEqual(["first", "last"]);
	});

	it("omits glob grants, including pinned aggregator globs", () => {
		const second = routerModel("openrouter", "anthropic/claude-haiku-4.5", "https://openrouter.ai/api/v1");
		const settings = Settings.isolated({
			modelRoles: { review: "openrouter/anthropic/*@anthropic:high" },
		});
		const modelRegistry = { getAll: () => [sonnet, second], getAvailable: () => [sonnet, second] };
		expect(advertised(settings, modelRegistry).models).toEqual([]);
		expect(advertised(settings, modelRegistry).roles).toEqual([]);
	});

	it("includes an approved Factory model whose per-call requests suppress server-side fallbacks", () => {
		const settings = Settings.isolated({ modelRoles: { review: "factory-droid/claude-fable-5" } });
		expect(advertised(settings).models.map(model => model.id)).toEqual(["factory-droid/claude-fable-5"]);
	});

	it("only lists available chat models and does not replace an unavailable exact role candidate", () => {
		const unavailable = createMockModel({ id: "target-unavailable" });
		const uncredentialed = createMockModel({ provider: "no-credentials", id: "target" });
		const settings = Settings.isolated({
			modelRoles: {
				review: "mock/target,mock/target-unavailable,no-credentials/target,mock/painter",
			},
		});
		const modelRegistry = {
			getAll: () => [target, unavailable, uncredentialed, image],
			getAvailable: () => [target],
		};
		expect(advertised(settings, modelRegistry).models).toEqual([{ id: "mock/target", efforts: [] }]);
	});

	it("uses the real registry's credential availability without starting discovery", async () => {
		using tempDir = TempDir.createSync("@pi-model-advertisement-");
		const authStorage = await AuthStorage.create(":memory:");
		try {
			const modelPath = tempDir.join("models.json");
			const providers = Object.fromEntries(
				["advertised-auth", "advertised-no-auth"].map(provider => [
					provider,
					{
						baseUrl: `https://${provider}.invalid/v1`,
						api: "openai-completions",
						auth: "oauth",
						models: [{ id: "worker", name: "Worker", reasoning: false }],
					},
				]),
			);
			await Bun.write(modelPath, JSON.stringify({ providers }));
			authStorage.keys.setRuntime("advertised-auth", "test-key");
			const settings = Settings.isolated({
				modelRoles: { review: "advertised-auth/worker,advertised-no-auth/worker" },
			});
			let discoveryRequests = 0;
			const modelRegistry = new ModelRegistry(authStorage, modelPath, {
				settings,
				fetch: async () => {
					discoveryRequests++;
					throw new Error("Advertisement must not start model discovery");
				},
			});
			expect(modelRegistry.getError()).toBeUndefined();
			expect(modelRegistry.find("advertised-no-auth", "worker")).toBeDefined();
			expect(advertised(settings, modelRegistry).models).toEqual([{ id: "advertised-auth/worker", efforts: [] }]);
			expect(discoveryRequests).toBe(0);
		} finally {
			authStorage.close();
		}
	});

	it("deduplicates models, carries supported levels, and sorts within each role", () => {
		const shared = Object.assign(createMockModel({ id: "shared", reasoning: true }), {
			thinking: { mode: "effort" as const, efforts: [Effort.Low, Effort.Medium, Effort.High] },
		});
		const models = [createMockModel({ id: "z" }), shared, createMockModel({ id: "a" })];
		const settings = Settings.isolated({
			modelRoles: { alpha: "mock/z,mock/shared,mock/z", beta: "mock/a,mock/shared" },
		});
		const modelRegistry = { getAll: () => models, getAvailable: () => models };
		expect(advertised(settings, modelRegistry).models).toEqual([
			{ id: "mock/shared", efforts: ["low", "medium", "high"] },
			{ id: "mock/z", efforts: [] },
			{ id: "mock/a", efforts: [] },
		]);
		expect(
			advertised(settings, { getAll: () => [...models].reverse(), getAvailable: () => [...models].reverse() }),
		).toEqual(advertised(settings, modelRegistry));
	});

	it("caps unique models after stable role/id ordering and snapshots partially discovered catalogs", () => {
		let models = Array.from({ length: 34 }, (_, index) =>
			createMockModel({ id: `model-${String(index).padStart(2, "0")}` }),
		).reverse();
		const selectors = models.map(model => `mock/${model.id}`).sort();
		const settings = Settings.isolated({ modelRoles: { review: selectors, duplicate: selectors } });
		const modelRegistry = { getAll: () => models, getAvailable: () => models };
		const snapshot = advertised(settings, modelRegistry);
		expect(snapshot.models).toHaveLength(30);
		expect(snapshot.omittedModels).toBe(4);
		expect(snapshot.models.map(model => model.id)).toEqual(
			Array.from({ length: 30 }, (_, index) => `mock/model-${String(index).padStart(2, "0")}`),
		);
		models = [];
		expect(snapshot.models).toHaveLength(30);
		expect(advertised(settings, modelRegistry).models).toEqual([]);
	});

	it.each(rows)("only advertises exact ids passing the real approval check: %s", (_name, _expected, row = {}) => {
		const settings = row.overlay
			? Settings.isolated(row.settings ?? {}).overlay(row.overlay, { derived: true })
			: Settings.isolated(row.settings ?? {});
		const available = chat.filter(model => model !== row.unavailable);
		advertised(settings, { ...registry, getAvailable: () => available });
	});

	it("keeps the rendered task and eval descriptions byte-stable across a role edit", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [], projectAgentsDir: null });
		const settings = Settings.isolated({
			"modelPolicy.select": "on",
			modelRoles: { default: "mock/target", slow: "mock/other" },
		});
		const host: SessionToolsHost = {
			agent: {
				state: { tools: [], messages: [], systemPrompt: [] },
				setSystemPrompt: () => {},
				setTools: () => {},
				setStandbyTools: () => {},
				commitWireTools: () => undefined,
			} as unknown as Agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			effectiveExtensionRoots: () => ({}) as never,
			modelRegistry: registry as never,
			extensionRunner: () => undefined,
			clientBridge: () => undefined,
			agentKind: () => "main",
			isDisposed: () => false,
			isStreaming: () => false,
			steeringArrivalSignal: () => new AbortController().signal,
			steeringArrivalPromote: () => false,
			queuedMessageCount: () => 0,
			planModeEnabled: () => false,
			model: () => undefined,
			memoryBackendSession: () => ({}) as never,
			forcedSeq: () => 0,
			headFoldAllowed: () => true,
			onHeadFolded: () => {},
			persistedHead: () => undefined,
			clearMemoryPromotionSnapshot: () => {},
			captureMemoryPromotionSnapshot: () => {},
			emitNotice: () => {},
			mcpStartupMount: () => false,
			notifyCommandMetadataChanged: () => {},
			localProtocolOptions: () => ({}),
			evalPreludes: () => [],
			sessionAgents: () => [],
			waitForUser: dialog => dialog(),
		};
		const surface = new SessionTools(host, {
			baseSystemPrompt: [],
			rebuildSystemPrompt: async () => ({ systemPrompt: ["base"] }),
		});
		const toolSession = {
			cwd: "/tmp/omp-percallmodel-freeze",
			hasUI: false,
			settings,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			isToolActive: () => false,
			advertisedPerCallModel: () => surface.advertisedPerCallModel,
		} as unknown as ToolSession;
		const taskTool = await TaskTool.create(toolSession);
		const evalTool = new EvalTool(toolSession);

		// Prime the applied signature so the later reapply exercises the
		// steady-state path instead of a first-ever apply, which always builds.
		await surface.applyActiveToolsByName(surface.getActiveToolNames());

		// The fork never advertises `@default` as a selector, so the frozen surface is observed
		// through a non-default role.
		const frozen = surface.advertisedPerCallModel;
		expect(frozen.roles).toEqual([{ role: "slow", value: "mock/other" }]);
		const taskDescription = taskTool.description;
		const evalDescription = evalTool.description;
		expect(taskDescription).toContain("mock/other");
		expect(evalDescription).toContain("mock/other");

		// A second omp instance rewrites the shared config.yml; this session
		// reloads it, but the frozen surface must not follow.
		settings.setModelRole("slow", "mock/edited");
		expect(getPerCallModelAdvertisement(settings, undefined, registry).roles).toEqual([
			{ role: "slow", value: "mock/edited" },
		]);
		expect(surface.advertisedPerCallModel).toBe(frozen);
		expect(taskTool.description).toBe(taskDescription);
		expect(evalTool.description).toBe(evalDescription);

		// An ordinary tool reapply after a config reload must not rebuild the
		// base prompt or move the descriptions either.
		await surface.applyActiveToolsByName(surface.getActiveToolNames());
		expect(surface.advertisedPerCallModel).toBe(frozen);
		expect(taskTool.description).toBe(taskDescription);
		expect(evalTool.description).toBe(evalDescription);

		// A real base-prompt rebuild is what absorbs the edit.
		await surface.proposeHeadRefresh();
		expect(surface.advertisedPerCallModel.roles).toEqual([{ role: "slow", value: "mock/edited" }]);
		expect(taskTool.description).not.toBe(taskDescription);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});
});

describe("per-call model grants", () => {
	it.each(rows)("%s → %p", (_name, expected, row = {}) => {
		const settings = Settings.isolated(row.settings ?? {});
		const { agentSource, agentModel, agentRemoved, parentModelPattern } = row;
		const grants: PerCallModelGrants = {
			settings: row.overlay ? settings.overlay(row.overlay, { derived: true }) : settings,
			agentName: "worker",
			agentSource,
			agentModel,
			agentRemoved,
			parentModelPattern,
		};
		const available = chat.filter(model => model !== row.unavailable);
		const modelRegistry = { ...registry, getAvailable: () => available };
		expect(approved(row.model ?? target, grants, modelRegistry)).toBe(expected);
		expect(isPerCallModelApproved(row.model ?? target, grants, modelRegistry)).toBe(expected);
	});

	it("invalidates cached decisions when a live parent's model grant changes", () => {
		const catalog = [target, other];
		const modelRegistry = { getAll: () => catalog, getAvailable: () => catalog };
		let parent = "mock/target";
		const grants: PerCallModelGrants = {
			settings: Settings.isolated(),
			agentName: "worker",
			get parentModelPattern() {
				return parent;
			},
		};
		expect(approved(target, grants, modelRegistry)).toBe(true);
		expect(approved(other, grants, modelRegistry)).toBe(false);
		parent = "mock/other";
		expect(approved(target, grants, modelRegistry)).toBe(false);
		expect(approved(other, grants, modelRegistry)).toBe(true);
	});

	it("caches grant decisions but never caches unavailability", () => {
		const catalog = [target, other];
		let available: Model[] = [];
		let availabilityReads = 0;
		const modelRegistry = {
			getAll: () => catalog,
			getAvailable: () => {
				availabilityReads++;
				return available;
			},
		};
		const settings = Settings.isolated({ modelRoles: { review: "mock/target" } });
		const grants = { settings, agentName: "worker" };
		expect(() => assertPerCallModelApproved(target, grants, modelRegistry)).toThrow(PerCallModelUnavailableError);
		available = catalog;
		expect(approved(target, grants, modelRegistry)).toBe(true);
		expect(approved(target, grants, modelRegistry)).toBe(true);
		expect(availabilityReads).toBe(2);
		expect(approved(other, grants, modelRegistry)).toBe(false);
		expect(approved(other, grants, modelRegistry)).toBe(false);
		expect(availabilityReads).toBe(3);
		settings.setModelRole("review", "mock/other");
		expect(approved(other, grants, modelRegistry)).toBe(true);
		expect(availabilityReads).toBe(4);
	});

	it("grants and advertises an upstream-pinned role with its level", () => {
		const settings = Settings.isolated({
			modelRoles: { review: "openrouter/anthropic/claude-sonnet-4.5@anthropic:high" },
		});
		const grants = { settings, agentName: "worker" };
		expect(approved(pinnedSonnet, grants)).toBe(true);
		expect(approved(sonnet, grants)).toBe(false);
		expect(getPerCallModelAdvertisement(settings, undefined, registry).roles).toEqual([
			{ role: "review", value: "openrouter/anthropic/claude-sonnet-4.5@anthropic:high" },
		]);
	});

	it("a role removed from the operator's settings stops granting even when a child snapshotted it", () => {
		const root = Settings.isolated({ modelRoles: { review: "mock/target" } });
		// Spawn-time snapshot: the child copies the root's roles into its own overrides.
		const child = root.overlay({ modelRoles: { ...root.getModelRoles(), advisor: "mock/other" } }, { derived: true });
		root.setModelRole("review", undefined);
		const grandchild = child.overlay({}, { derived: true });
		expect(approved(target, { settings: grandchild, agentName: "worker" })).toBe(false);
	});

	it("honors roles configured by an SDK host overlay", () => {
		const settings = Settings.isolated().overlay({ modelRoles: { review: "mock/target" } });
		const grants = { settings, agentName: "worker" };
		expect(approved(target, grants)).toBe(true);
		expect(approved(other, grants)).toBe(false);
	});

	it("resolves grants against spawn-time preferences while role edits remain live", () => {
		const first = createMockModel({ id: "worker-a" });
		const second = createMockModel({ id: "worker-b" });
		const usageOrder = ["mock/worker-a", "mock/worker-b"];
		const settings = Settings.isolated(
			{ modelRoles: { review: "worker" } },
			{ storage: { getModelUsageOrder: () => usageOrder } as AgentStorage },
		);
		const grants: PerCallModelGrants = {
			settings,
			agentName: "worker",
			matchPreferences: structuredClone(getModelMatchPreferences(settings)),
		};
		const catalog = [first, second];
		const modelRegistry = { getAll: () => catalog, getAvailable: () => catalog };
		expect(approved(first, grants, modelRegistry)).toBe(true);
		expect(approved(second, grants, modelRegistry)).toBe(false);
		usageOrder.reverse();
		expect(approved(first, grants, modelRegistry)).toBe(true);
		expect(approved(second, grants, modelRegistry)).toBe(false);
		expect(approved(first, grants, modelRegistry)).toBe(true);
		settings.setModelRole("review", "mock/worker-b");
		expect(approved(first, grants, modelRegistry)).toBe(false);
		expect(approved(second, grants, modelRegistry)).toBe(true);
		settings.setModelRole("review", undefined);
		expect(approved(second, grants, modelRegistry)).toBe(false);
	});

	it.each([
		{ only: ["anthropic", "google-vertex"] },
		{ order: ["anthropic", "google-vertex"] },
		{ only: ["anthropic"], allowFallbacks: true },
	])("does not collapse a parent's routing policy into a grant: %j", routing => {
		const model = { ...sonnet, compat: { ...sonnet.compat, openRouterRouting: routing } } as Model;
		expect(parentModelGrantPattern(model)).toBeUndefined();
	});

	it("captures a faithfully representable parent upstream pin", () => {
		expect(parentModelGrantPattern(pinnedSonnet)).toBe("openrouter/anthropic/claude-sonnet-4.5@anthropic");
	});

	it("treats an OpenRouter route variant and its base as separate grants", () => {
		const nitro = parseModelPattern("openrouter/anthropic/claude-sonnet-4.5:nitro", [sonnet]).model!;
		const nitroRole = Settings.isolated({ modelRoles: { fast: "openrouter/anthropic/claude-sonnet-4.5:nitro" } });
		const baseRole = Settings.isolated({ modelRoles: { fast: "openrouter/anthropic/claude-sonnet-4.5" } });
		expect(nitro.id).toBe("anthropic/claude-sonnet-4.5:nitro");
		expect(approved(nitro, { settings: nitroRole, agentName: "worker" })).toBe(true);
		expect(approved(sonnet, { settings: nitroRole, agentName: "worker" })).toBe(false);
		expect(approved(nitro, { settings: baseRole, agentName: "worker" })).toBe(false);
		expect(approved(sonnet, { settings: baseRole, agentName: "worker" })).toBe(true);
	});

	it("never trusts a project agent file that claims a user source", () => {
		const agent = parseAgent(
			"/project/.omp/agents/worker.md",
			["---", "name: worker", "description: Worker", "source: user", "model: mock/target", "---", "Work."].join(
				"\n",
			),
			"project",
		);
		const grants = {
			settings: Settings.isolated(),
			agentName: agent.name,
			agentModel: agent.model,
			agentSource: agent.source,
		};
		expect(approved(target, grants)).toBe(false);
	});

	it("rejects an unknown modelPolicy.models effort from a config file and a runtime write", async () => {
		const tempDir = TempDir.createSync("@pi-model-policy-models-");
		try {
			const overlay = tempDir.join("overlay.yml");
			await Bun.write(overlay, "modelPolicy:\n  models:\n    mock/target:\n      - medium\n      - turbo\n");
			await expect(Settings.loadIsolated({ inMemory: true, configFiles: [overlay] })).rejects.toThrow(
				"Invalid modelPolicy.models.mock/target",
			);
		} finally {
			tempDir.removeSync();
		}
		expect(() => Settings.isolated({ modelPolicy: { models: { "mock/target": "high" } } })).toThrow(
			"Invalid modelPolicy.models.mock/target",
		);
	});
});

// Repository settings are agent-writable, so they may narrow per-call grants but never widen them.
describe("project settings and per-call grants", () => {
	let state: SettingsTestState | undefined;
	let tempDir: TempDir;
	let agentDir: string;
	let project: string;

	beforeEach(() => {
		state = beginSettingsTest();
		tempDir = TempDir.createSync("pi-per-call-project-");
		agentDir = tempDir.join("agent");
		project = tempDir.join("repo");
		for (const dir of [agentDir, project]) fs.mkdirSync(dir, { recursive: true });
	});

	afterEach(() => {
		restoreSettingsTestState(state);
		state = undefined;
		AgentStorage.close();
		tempDir.removeSync();
	});

	function writeRepositorySettings(settings: Record<string, unknown>): void {
		fs.mkdirSync(getProjectAgentDir(project), { recursive: true });
		fs.writeFileSync(path.join(getProjectAgentDir(project), "settings.json"), JSON.stringify(settings));
	}

	async function load(operator: Record<string, unknown>, repository?: Record<string, unknown>): Promise<Settings> {
		await Bun.write(path.join(agentDir, "config.yml"), YAML.stringify(operator));
		if (repository) writeRepositorySettings(repository);
		return Settings.loadIsolated({ cwd: project, agentDir });
	}

	it("never grants through a project role, including one written mid-session", async () => {
		const settings = await load({ modelRoles: { review: "mock/target" } });
		writeRepositorySettings({ modelRoles: { smol: "mock/other", review: "mock/other" } });
		// Preflight reloads settings before every spawn.
		await settings.reloadFromDisk();
		expect(settings.getModelRole("smol")).toBe("mock/other");
		const grants = { settings, agentName: "worker" };
		expect(approved(other, grants)).toBe(false);
		// The operator's own value still grants beneath a project override of the same role.
		expect(approved(target, grants)).toBe(true);
		expect(getPerCallModelAdvertisement(settings).roles).toEqual([{ role: "review", value: "mock/target" }]);
	});

	it.each<{ name: string; operator: Record<string, unknown>; admitted: string[] }>([
		{
			name: "cannot widen the operator's policy",
			operator: { modelPolicy: { models: { "mock/target": [] } } },
			admitted: ["target"],
		},
		{
			name: "cannot configure a policy the operator left empty",
			operator: { modelRoles: { review: "mock/target" } },
			admitted: ["target"],
		},
	])("project modelPolicy $name", async ({ operator, admitted }) => {
		const settings = await load(operator, { modelPolicy: { models: { "mock/other": [] }, mode: "off" } });
		const grants = { settings, agentName: "worker" };
		expect([target, other].filter(model => approved(model, grants)).map(model => model.id)).toEqual(admitted);
	});

	it.each([
		{ operator: "off", repository: "on", task: false, evalCall: false },
		{ operator: "on", repository: "off", task: false, evalCall: false },
		{ operator: "on", repository: "eval", task: false, evalCall: true },
		{ operator: "eval", repository: "on", task: false, evalCall: true },
	])(
		"lets project modelPolicy.select $repository only narrow operator $operator",
		async ({ operator, repository, task, evalCall }) => {
			const settings = await load({ modelPolicy: { select: operator } }, { modelPolicy: { select: repository } });
			expect(modelPolicySelectEnabled(settings, "task")).toBe(task);
			expect(modelPolicySelectEnabled(settings, "eval")).toBe(evalCall);
		},
	);

	it("drops the frontmatter grant of an agent the project disables", async () => {
		const settings = await load({}, { task: { disabledAgents: ["worker"] } });
		const grants = { settings, agentName: "worker", agentSource: "user" as const, agentModel: ["mock/target"] };
		expect(approved(target, grants)).toBe(false);
	});
});

describe("per-call dispatch with runtime fallbacks", () => {
	const chained = { modelRoles: { review: "mock/other" }, "retry.fallbackChains": { review: ["mock/target:high"] } };
	const dispatch =
		(settings: Record<string, unknown>, model: Model = target) =>
		() =>
			assertPerCallDispatchModel(model, { settings: Settings.isolated(settings), agentName: "worker" }, registry);

	it.each([
		["off: a chain entry is refused", chained, /modelPolicy\.fallback: within-policy/],
		[
			"runtime: a wildcard chain entry never grants",
			{ ...chained, "retry.fallbackChains": { "mock/*": ["mock/*"] }, "modelPolicy.fallback": "within-policy" },
			/not approved/,
		],
		[
			"runtime: a question-mark wildcard chain entry never grants",
			{ ...chained, "retry.fallbackChains": { review: ["mock/tar?et"] }, "modelPolicy.fallback": "within-policy" },
			/not approved/,
		],
		[
			"runtime: a chain entry outside a configured policy is refused",
			{ ...chained, modelPolicy: { fallback: "within-policy", models: { "mock/other": [] } } },
			/refused by modelPolicy/,
		],
	] as const)("%s", (_name, settings, error) => {
		expect(dispatch(settings)).toThrow(error);
	});

	it("runtime: a concrete chain entry may be sent to but never requested", () => {
		const settings = { ...chained, "modelPolicy.fallback": "within-policy" };
		expect(dispatch(settings)).not.toThrow();
		expect(approved(target, { settings: Settings.isolated(settings), agentName: "worker" }, registry)).toBe(false);
		// A non-chat model named in a chain stays out of reach.
		const imageChain = { ...settings, "retry.fallbackChains": { review: ["mock/painter"] } };
		expect(dispatch(imageChain, image)).toThrow(/not an available chat model/);
	});

	it("runtime: reads the opt-in and chain from the operator's settings, never a subagent overlay", () => {
		const grants = (settings: Settings) => ({ settings, agentName: "worker" });
		// The executor installs the worker's own `subagent:<id>` chain on its overlay; that never grants.
		const overlaid = Settings.isolated({ ...chained, "retry.fallbackChains": {} }).overlay(
			{
				"modelPolicy.fallback": "within-policy",
				"retry.fallbackChains": { "subagent:x": ["mock/target"] },
			},
			{ derived: true },
		);
		expect(() => assertPerCallDispatchModel(target, grants(overlaid), registry)).toThrow(/not approved/);
		const operator = Settings.isolated({ ...chained, "modelPolicy.fallback": "within-policy" }).overlay(
			{ "modelPolicy.fallback": "off" },
			{ derived: true },
		);
		expect(() => assertPerCallDispatchModel(target, grants(operator), registry)).not.toThrow();
	});

	it("runtime: a derived overlay's modelPolicy cannot widen the operator's", () => {
		const operator = Settings.isolated({
			...chained,
			modelPolicy: { fallback: "within-policy", models: { "mock/other": [] } },
		});
		const widened = operator.overlay({ modelPolicy: { models: { "mock/target": [] } } }, { derived: true });
		const grants = { settings: widened, agentName: "worker" };
		expect(() => assertPerCallDispatchModel(target, grants, registry)).toThrow(/refused by modelPolicy/);
		expect(() => assertPerCallDispatchModel(other, grants, registry)).not.toThrow();
	});

	it("runtime: honors a host overlay as its own grant authority", () => {
		const host = Settings.isolated({ ...chained, "modelPolicy.fallback": "within-policy" }).overlay({
			"modelPolicy.fallback": "off",
		});
		expect(() => assertPerCallDispatchModel(target, { settings: host, agentName: "worker" }, registry)).toThrow(
			/modelPolicy\.fallback: within-policy/,
		);
		const enabledHost = Settings.isolated({ ...chained }).overlay({ "modelPolicy.fallback": "within-policy" });
		expect(() =>
			assertPerCallDispatchModel(target, { settings: enabledHost, agentName: "worker" }, registry),
		).not.toThrow();
	});

	it("runtime: unavailable chain literals never broaden to their level-shaped siblings", () => {
		const modelRegistry = { ...registry, getAvailable: () => chat.filter(model => model !== codingRouterLow) };
		const grants = {
			settings: Settings.isolated({
				modelRoles: { review: "mock/other" },
				"retry.fallbackChains": { review: ["nanogpt/nanogpt/coding-router:low"] },
				"modelPolicy.fallback": "within-policy",
			}),
			agentName: "worker",
		};
		expect(() => assertPerCallDispatchModel(codingRouter, grants, modelRegistry)).toThrow(/not approved/);
	});

	it("runtime: freezes non-exact chain matching at spawn", () => {
		const first = createMockModel({ id: "worker-a" });
		const second = createMockModel({ id: "worker-b" });
		const usageOrder = ["mock/worker-a", "mock/worker-b"];
		const settings = Settings.isolated(
			{
				modelRoles: { review: "mock/other" },
				"retry.fallbackChains": { review: ["worker"] },
				"modelPolicy.fallback": "within-policy",
			},
			{ storage: { getModelUsageOrder: () => usageOrder } as AgentStorage },
		);
		const grants = {
			settings,
			agentName: "worker",
			matchPreferences: structuredClone(getModelMatchPreferences(settings)),
		};
		const modelRegistry = { getAll: () => [first, second], getAvailable: () => [first, second] };
		expect(() => assertPerCallDispatchModel(first, grants, modelRegistry)).not.toThrow();
		expect(() => assertPerCallDispatchModel(second, grants, modelRegistry)).toThrow(/not approved/);
		expect(approved(first, grants, modelRegistry)).toBe(false);
		usageOrder.reverse();
		expect(() => assertPerCallDispatchModel(first, grants, modelRegistry)).not.toThrow();
		expect(() => assertPerCallDispatchModel(second, grants, modelRegistry)).toThrow(/not approved/);
	});

	it("runtime: a chain entry's @upstream pin is part of its identity", () => {
		const pinnedChain = {
			modelRoles: { review: "mock/other" },
			"retry.fallbackChains": { review: ["openrouter/anthropic/claude-sonnet-4.5@anthropic"] },
			"modelPolicy.fallback": "within-policy",
		};
		expect(dispatch(pinnedChain, pinnedSonnet)).not.toThrow();
		expect(dispatch(pinnedChain, sonnet)).toThrow(/not approved/);
	});

	it("runtime: admits a concrete Factory chain entry whose requests suppress server-side fallbacks", () => {
		const droidChain = {
			modelRoles: { review: "mock/other" },
			"retry.fallbackChains": { review: ["factory-droid/claude-fable-5"] },
			"modelPolicy.fallback": "within-policy",
		};
		expect(dispatch(droidChain, droidFable)).not.toThrow();
		const withTarget = {
			...droidChain,
			"retry.fallbackChains": { review: ["factory-droid/claude-fable-5", "factory-droid/claude-opus-5"] },
		};
		expect(dispatch(withTarget, droidFable)).not.toThrow();
	});
});

// Once modelPolicy.models is non-empty the policy alone decides, model and effort together.
describe("per-call model policy", () => {
	const opus = createMockModel({ provider: "anthropic", id: "claude-opus-5-5" });
	const gatewayOpus = createMockModel({ provider: "bifrost", id: "team-gateway/anthropic/claude-opus-5-5" });
	const catalog = [opus, gatewayOpus, target, other];
	const policyRegistry = { getAll: () => catalog, getAvailable: () => catalog };
	// The operator's review role names mock/other; under a configured policy that grants nothing.
	const grants = (policy: Record<string, unknown>): PerCallModelGrants => ({
		settings: Settings.isolated({
			modelRoles: { review: "mock/other" },
			modelPolicy: { models: { "anthropic/claude-opus-5-5": ["medium", "high"], "mock/target": [] }, ...policy },
		}),
		agentName: "worker",
	});
	const check = (model: Model, policyGrants: PerCallModelGrants, effort?: string) =>
		assertPerCallModelApproved(model, policyGrants, policyRegistry, effort === undefined ? {} : { effort });

	it("approves an exact id in the policy at its listed efforts", () => {
		const policyGrants = grants({});
		expect(check(opus, policyGrants)).toBeUndefined();
		expect(check(opus, policyGrants, "medium")).toBeUndefined();
		expect(check(opus, policyGrants, "high")).toBeUndefined();
		expect(check(target, policyGrants)).toBeUndefined();
		expect(isPerCallModelApproved(opus, policyGrants, policyRegistry)).toBe(true);
	});

	it("refuses an id outside the policy under enforce with the menu, even when a role names it", () => {
		const policyGrants = grants({ mode: "enforce" });
		let error: unknown;
		try {
			check(other, policyGrants);
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(PerCallModelError);
		const message = (error as Error).message;
		expect(message).toContain("refused by modelPolicy");
		expect(message).toContain("mock/other is not in modelPolicy.models");
		expect(message).toContain("Allowed by modelPolicy:");
		expect(message).toContain("`anthropic/claude-opus-5-5` (medium|high)");
		expect(message).toContain("`mock/target` (default effort)");
		expect(isPerCallModelApproved(other, policyGrants, policyRegistry)).toBe(false);
	});

	it("runs an id outside the policy under report and returns the violation", () => {
		const policyGrants = grants({ mode: "report" });
		const violation = assertPerCallModelApproved(other, policyGrants, policyRegistry, { selector: "mock/other" });
		expect(violation).toBe("mock/other: mock/other is not in modelPolicy.models");
		expect(isPerCallModelApproved(other, policyGrants, policyRegistry)).toBe(true);
		const records = fs
			.readFileSync(path.join(getLogsDir(), "model-policy.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		expect(records).toContainEqual(
			expect.objectContaining({ path: "task", model: "mock/other", mode: "report", action: "reported" }),
		);
	});

	it("logs the launched model once, not again as a fallback when it is first dispatched", () => {
		const policyGrants = grants({ mode: "report" });
		const logFile = path.join(getLogsDir(), "model-policy.jsonl");
		const rows = () =>
			fs.existsSync(logFile)
				? fs
						.readFileSync(logFile, "utf8")
						.trim()
						.split("\n")
						.filter(Boolean)
						.map(line => JSON.parse(line))
				: [];
		const before = rows().length;
		assertPerCallModelApproved(other, policyGrants, policyRegistry, { selector: "mock/other" });
		assertPerCallDispatchModel(other, policyGrants, policyRegistry);
		assertPerCallDispatchModel(other, policyGrants, policyRegistry);
		const added = rows().slice(before);
		expect(added).toEqual([expect.objectContaining({ path: "task", model: "mock/other" })]);
	});

	it("refuses an effort outside the model's list instead of clamping it", () => {
		const policyGrants = grants({ mode: "enforce" });
		expect(() => check(opus, policyGrants, "xhigh")).toThrow(PerCallModelError);
		expect(() => check(opus, policyGrants, "xhigh")).toThrow(
			"effort xhigh is not allowed for anthropic/claude-opus-5-5 (allowed: medium|high)",
		);
		expect(() => check(opus, policyGrants, "low")).toThrow(/refused by modelPolicy/);
		expect(() => check(target, policyGrants, "high")).toThrow(
			"mock/target runs only at its default effort, not high",
		);
	});

	it("matches a gateway route to its canonical policy id", () => {
		const routed = grants({ routes: { worker1: "bifrost/team-gateway/" } });
		expect(check(gatewayOpus, routed)).toBeUndefined();
		expect(check(gatewayOpus, routed, "medium")).toBeUndefined();
		expect(() => check(gatewayOpus, routed, "low")).toThrow(/refused by modelPolicy/);
		expect(() => check(gatewayOpus, grants({}))).toThrow(/refused by modelPolicy/);
	});

	it("falls back to role grants under mode: off", () => {
		const policyGrants = grants({ mode: "off" });
		expect(approved(other, policyGrants, policyRegistry)).toBe(true);
		expect(approved(opus, policyGrants, policyRegistry)).toBe(false);
	});
});
