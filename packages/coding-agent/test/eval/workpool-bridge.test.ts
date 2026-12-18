import { afterEach, describe, expect, it, vi } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelRegistry } from "../../src/config/model-registry";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "../../src/async";
import { Settings } from "../../src/config/settings";
import { runEvalWorkpool } from "../../src/eval/workpool-bridge";
import { AgentRegistry } from "../../src/registry/agent-registry";
import * as discovery from "../../src/task/discovery";
import * as structured from "../../src/task/structured-subagent";
import type { AgentDefinition } from "../../src/task/types";
import { WorkPoolRegistry } from "../../src/task/workpool";
import * as router from "../../src/decision/routing/subagent";
import type { ToolSession } from "../../src/tools";

const ROUTE_MODEL = buildModel({
	id: "role-model",
	name: "Role model",
	api: "openai-completions",
	provider: "provider",
	reasoning: false,
	baseUrl: "https://provider.invalid",
	input: ["text"],
	supportsTools: true,
	cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 4096,
});

const SCOUT: AgentDefinition = {
	name: "scout",
	description: "Test scout",
	systemPrompt: "Inspect things.",
	source: "bundled",
};

const managers = new Set<AsyncJobManager>();

function makeSession(settings: Record<string, unknown> = {}): ToolSession {
	const manager = new AsyncJobManager({ retentionMs: 0 });
	vi.spyOn(router, "routeSubagent").mockResolvedValue({
		profile: "mechanical_edit",
		tier: "automatic",
		reason: "test",
	});
	managers.add(manager);
	return {
		cwd: "/tmp",
		hasUI: false,
		settings: Settings.isolated({
			"task.maxConcurrency": 2,
			"task.maxRecursionDepth": 2,
			"task.isolation.enabled": false,
			"task.enableLsp": false,
			"task.routingProfiles": { mechanical_edit: "@mechanical" },
			"task.routingConservativeProfile": "mechanical_edit",
			modelRoles: { mechanical: "provider/role-model" },
			...settings,
		}),
		asyncJobManager: manager,
		getAgentId: () => "Main",
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getSessionAgents: () => [SCOUT],
		modelRegistry: {
			getAll: () => [ROUTE_MODEL, createMockModel({ provider: "p", id: "small" })],
			getAvailable: () => [ROUTE_MODEL, createMockModel({ provider: "p", id: "small" })],
			awaitBackgroundRefresh: async () => {},
			isBackgroundRefreshPending: () => false,
			hasConfiguredAuth: () => true,
			isModelUsageAvailable: () => true,
			isSelectorSuppressed: () => false,
			authStorage: { health: { model: async () => ({ state: "unknown", accounts: [] }) } },
		} as unknown as ModelRegistry,
		getArtifactsDir: () => null,
	};
}

afterEach(async () => {
	for (const manager of managers) await manager.dispose();
	managers.clear();
	vi.restoreAllMocks();
	AgentRegistry.resetGlobalForTests();
	WorkPoolRegistry.resetForTests();
});

describe("runEvalWorkpool", () => {
	it.each([
		[null, "arguments must be an object"],
		[{}, "requires an op"],
		[{ op: "create", agent: 4 }, "agent must be a non-empty string"],
		[{ op: "status", name: "" }, "requires a non-empty name"],
		[{ op: "status", name: "missing" }, 'unknown workpool "missing"'],
	])("rejects %j", async (args, error) => {
		await expect(runEvalWorkpool(args, { session: makeSession() })).rejects.toThrow(error);
	});

	it("creates unique default names and validates push and peek arguments", async () => {
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({ agents: [SCOUT], projectAgentsDir: null });
		const session = makeSession();
		const events: Array<Record<string, unknown>> = [];
		const first = await runEvalWorkpool(
			{ op: "create", agent: "scout" },
			{ session, emitStatus: event => events.push(event) },
		);
		const second = await runEvalWorkpool({ op: "create", agent: "scout" }, { session });
		expect(first).toEqual({ name: "scout-pool", agent: "scout", limit: 2 });
		expect(second).toEqual({ name: "scout-pool-2", agent: "scout", limit: 2 });
		expect(events).toEqual([{ op: "workpool", action: "create", pool: "scout-pool", count: 2 }]);
		await expect(runEvalWorkpool({ op: "push", name: "scout-pool", items: ["ok", 1] }, { session })).rejects.toThrow(
			"items string array",
		);
		expect(await runEvalWorkpool({ op: "peek", name: "scout-pool" }, { session })).toEqual({
			batches: [],
			pending: 0,
		});
		await expect(runEvalWorkpool({ op: "wait", name: "scout-pool" }, { session })).rejects.toThrow(
			'unknown workpool operation "wait"',
		);
	});
});

describe("workpool model validation", () => {
	it("eval mode admits an approved pinned worker and rejects an unapproved model before creating a pool", async () => {
		const approved = createMockModel();
		const unapproved = createMockModel({ id: "unapproved" });
		// A project agent's frontmatter never grants its own model.
		const agent: AgentDefinition = { ...SCOUT, source: "project", model: ["mock/unapproved"] };
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({ agents: [agent], projectAgentsDir: null });
		const session = Object.assign(
			makeSession({ "modelPolicy.select": "eval", modelRoles: { review: "mock/mock-model" } }),
			{
				modelRegistry: {
					getAll: () => [approved, unapproved],
					getAvailable: () => [approved, unapproved],
					awaitBackgroundRefresh: async () => {},
					isBackgroundRefreshPending: () => false,
				},
			},
		);
		await expect(
			runEvalWorkpool({ op: "create", name: "denied", agent: "scout", model: "mock/unapproved" }, { session }),
		).rejects.toThrow(/not approved/);
		expect(WorkPoolRegistry.global().get("Main", "denied")).toBeUndefined();
		await expect(
			runEvalWorkpool({ op: "create", name: "approved", agent: "scout", model: "mock/mock-model" }, { session }),
		).resolves.toEqual({ name: "approved", agent: "scout", limit: 2 });
	});

	it.each([
		// The gate wins over the selector check, so an invalid selector still reports the disabled gate.
		{ mode: "off", model: ["p/valid", "p/*"], reason: /modelPolicy\.select: off/ },
		{ mode: "on", model: " , ", reason: /invalid `model` value/ },
		{ mode: "on", model: ["p/valid", ""], reason: /invalid `model` value/ },
		{ mode: "on", model: [42], reason: /invalid `model` value/ },
		{ mode: "on", model: "default", reason: /invalid `model` value/ },
		{ mode: "on", model: "default:high", reason: /invalid `model` value/ },
		{ mode: "on", model: "@smol", reason: /has no modelRoles entry/ },
		{ mode: "on", model: "pi/default", reason: /invalid `model` value/ },
		{ mode: "on", model: ["p/valid", "p/*"], reason: /invalid `model` value/ },
	])("rejects $model under $mode before registering a pool", async ({ mode, model, reason }) => {
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({ agents: [SCOUT], projectAgentsDir: null });
		const session = makeSession({ "modelPolicy.select": mode });
		await expect(
			runEvalWorkpool({ op: "create", name: "invalid", agent: "scout", model }, { session }),
		).rejects.toThrow(reason);
		expect(WorkPoolRegistry.global().get("Main", "invalid")).toBeUndefined();
	});

	// Losing the selector between bridge and pool would silently run workers on the agent's own model.
	it.each([
		// The gate stays off: no per-call route may reach the pool or its workers.
		{ name: "drops a blank model", settings: { "modelPolicy.select": "off" }, model: "", expected: undefined },
		{
			name: "drops a whitespace model",
			settings: { "modelPolicy.select": "off" },
			model: "   ",
			expected: undefined,
		},
		{ name: "drops an empty model list", settings: { "modelPolicy.select": "off" }, model: [], expected: undefined },
		...(
			[
				["on", "p/small"],
				["eval", "p/small"],
				["on", ["@smol", "p/small"]],
			] as const
		).map(([mode, model]) => ({
			name: `hands the pool selector ${JSON.stringify(model)} to workers under ${mode}`,
			settings: { "modelPolicy.select": mode, modelRoles: { smol: "p/small" } },
			model,
			expected: model,
		})),
	])("$name", async ({ settings, model, expected }) => {
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({ agents: [SCOUT], projectAgentsDir: null });
		const requested = Promise.withResolvers<unknown>();
		vi.spyOn(structured, "runStructuredSubagent").mockImplementation(async request => {
			requested.resolve(request.perCallModel);
			throw new Error("stop after dispatch");
		});
		const session = makeSession(settings);
		await runEvalWorkpool({ op: "create", name: "picked", agent: "scout", model }, { session });
		await runEvalWorkpool({ op: "push", name: "picked", items: ["one"] }, { session });
		expect(await requested.promise).toEqual(expected);
	});
});
