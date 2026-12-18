import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { ThinkingConfig } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as discovery from "@oh-my-pi/pi-coding-agent/task/discovery";
import { PerCallModelUnavailableError } from "@oh-my-pi/pi-coding-agent/task/model-approval";
import { runStructuredSubagent } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { TaskEffort } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import { mockDiscovery, taskSession, testAgent } from "../helpers/Ucodingagen10";

const perCallSettings = (model: Model, extra: Record<string, unknown> = {}) =>
	Settings.isolated({
		"task.maxRecursionDepth": 2,
		"modelPolicy.select": "on",
		"task.isolation.enabled": false,
		"compaction.enabled": false,
		modelRoles: { review: `mock/${model.id}` },
		...extra,
	});

const cleanups: (() => Promise<void>)[] = [];
let runs = 0;

/** Runs a bundled `worker` through the real executor against the supplied catalog. */
async function runWorker(options: {
	model: Model;
	models?: Model[];
	perCallModel: string | string[];
	effort?: TaskEffort;
	spawnHookModel?: string;
	settings?: Settings;
	assignment?: string;
	setup?: (modelRegistry: ModelRegistry) => void;
	/** Omit the session registry so preflight defers and the executor builds its own. */
	withoutSessionRegistry?: boolean;
}) {
	const { model } = options;
	const models = options.models ?? [model];
	const run = ++runs;
	const sourceId = `executor-exact-model-${run}`;
	const agentId = `ExactModel${run}`;
	const dir = await TempDir.create("omp-executor-exact-model-");
	const cwd = dir.path();
	const authStorage = await AuthStorage.create(":memory:");
	cleanups.push(async () => {
		await AgentRegistry.global().get(agentId)?.session?.dispose();
		AgentRegistry.global().unregister(agentId);
		unregisterCustomApis(sourceId);
		authStorage.close();
		await dir.remove();
	});
	authStorage.keys.setRuntime("mock", "test-key");
	registerMockApi(sourceId);
	const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
	// Without a session registry, the executor's own instance must see the same catalog.
	const target = options.withoutSessionRegistry ? ModelRegistry.prototype : modelRegistry;
	const find = modelRegistry.find.bind(modelRegistry);
	vi.spyOn(target, "find").mockImplementation(
		(provider, id) =>
			models.find(candidate => candidate.provider === provider && candidate.id === id) ?? find(provider, id),
	);
	vi.spyOn(target, "getAvailable").mockImplementation(() => models);
	vi.spyOn(target, "getAll").mockImplementation(() => models);
	if (options.withoutSessionRegistry) {
		vi.spyOn(target, "refreshInBackground").mockImplementation(() => {});
		vi.spyOn(target, "awaitBackgroundRefresh").mockResolvedValue(undefined);
	}
	options.setup?.(modelRegistry);
	mockDiscovery([{ ...testAgent("worker"), tools: ["read"] }]);
	const session = taskSession(undefined, {
		cwd,
		settings: options.settings ?? perCallSettings(model),
		authStorage,
		modelRegistry: options.withoutSessionRegistry ? undefined : modelRegistry,
		restrictToolNames: true,
		enableMCP: false,
		enableLsp: false,
		enableIrc: false,
		getSessionAgents: () => [],
		emitBeforeSubagentSpawn: options.spawnHookModel ? async () => ({ model: options.spawnHookModel }) : undefined,
	});
	const execution = await runStructuredSubagent({
		session,
		invocationKind: "task",
		assignment: options.assignment ?? "Answer the question.",
		agent: "worker",
		perCallModel: options.perCallModel,
		effort: options.effort,
		structured: false,
		identity: { id: agentId },
		keepAlive: false,
	});
	return execution.result;
}

function reasoningModel(id: string, efforts: readonly Effort[]) {
	return Object.assign(createMockModel({ id, reasoning: true, handler: () => ({ content: ["Answer."] }) }), {
		thinking: { mode: "effort", efforts: [...efforts] } satisfies ThinkingConfig,
	});
}

const failure = (result: { error?: string; stderr: string; output: string }) =>
	`${result.error ?? ""}${result.stderr}${result.output}`;

describe("per-call exact selection after background discovery", () => {
	afterEach(async () => {
		vi.restoreAllMocks();
		for (const cleanup of cleanups.splice(0)) await cleanup();
	});

	it.each([false, true])("holds exact selection through cold discovery (%s)", async exact => {
		const model = createMockModel({
			id: "requested-model-complete",
			handler: () => ({ content: ["Exact answer."] }),
		});
		let options: sdk.CreateAgentSessionOptions | undefined;
		const execution = runWorker({
			model,
			perCallModel: exact ? `mock/${model.id}` : "mock/requested-model",
			setup: modelRegistry => {
				let warm = false;
				vi.spyOn(modelRegistry, "getAvailable").mockImplementation(() => (warm ? [model] : []));
				vi.spyOn(modelRegistry, "awaitBackgroundRefresh").mockImplementation(async () => {
					warm = true;
				});
				const createAgentSession = sdk.createAgentSession;
				vi.spyOn(sdk, "createAgentSession").mockImplementation(created => {
					warm = true;
					options ??= created;
					return createAgentSession(created);
				});
			},
		});
		if (exact) {
			const result = await execution;
			expect(result.exitCode).toBe(0);
			expect(result.output).toBe("Exact answer.");
			expect(model.calls).toHaveLength(1);
			expect(options?.disableModelFallback).toBe(true);
			expect(options?.disableServerSideFallback).toBe(true);
			expect(options?.prewalk).toBeUndefined();
			expect(() => options?.assertDispatchModel?.(createMockModel({ id: "other" }))).toThrow(
				PerCallModelUnavailableError,
			);
		} else {
			// Discovery supplied only a near miss: preflight must refuse it before the executor runs.
			await expect(execution).rejects.toThrow(/No available model matches/);
			expect(model.calls).toHaveLength(0);
		}
	});

	it("refuses the next request once the operator revokes the grant mid-run", async () => {
		const settings = perCallSettings(createMockModel({ id: "revoked-model" }), { "retry.enabled": false });
		const model = createMockModel({
			id: "revoked-model",
			responses: [
				() => {
					// The operator points the only granting role elsewhere while the worker is running.
					settings.setModelRole("review", "mock/other-model");
					return { content: [{ type: "toolCall", name: "read", arguments: { path: "notes.txt" } }] };
				},
			],
			handler: () => ({ content: ["Answer after revocation."] }),
		});
		const result = await runWorker({
			model,
			settings,
			perCallModel: `mock/${model.id}`,
			assignment: "Read notes.txt, then answer.",
		});
		// Only the request admitted before the revocation reached the model.
		expect(model.calls).toHaveLength(1);
		expect(result.output).not.toContain("Answer after revocation.");
		expect(failure(result)).toMatch(/not approved/);
	});

	it.each([false, true])(
		"holds every listed literal to approval when preflight has no registry (unapproved later: %s)",
		async withUnapproved => {
			const approved = createMockModel({ id: "approved", handler: () => ({ content: ["Approved answer."] }) });
			const unapproved = createMockModel({
				id: "unapproved",
				handler: () => ({ content: ["Unapproved answer."] }),
			});
			const result = await runWorker({
				model: approved,
				models: [approved, unapproved],
				perCallModel: withUnapproved ? [`mock/${approved.id}`, `mock/${unapproved.id}`] : [`mock/${approved.id}`],
				withoutSessionRegistry: true,
			});
			expect(unapproved.calls).toHaveLength(0);
			if (withUnapproved) {
				expect(approved.calls).toHaveLength(0);
				expect(result.exitCode).not.toBe(0);
				expect(failure(result)).toMatch(/mock\/unapproved is not approved/);
			} else {
				expect(result.exitCode).toBe(0);
				expect(result.output).toBe("Approved answer.");
			}
		},
	);

	it("walks the candidates for working credentials and never falls back", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-executor-candidates-"));
		const authStorage = await AuthStorage.create(":memory:");
		const sourceId = "executor-candidates";
		const agentId = "Candidates";
		try {
			// Only the mock provider has credentials, so the first candidate cannot run.
			authStorage.keys.setRuntime("mock", "test-key");
			registerMockApi(sourceId);
			const locked = createMockModel({ provider: "nokey", id: "locked" });
			const open = createMockModel({ id: "open", handler: () => ({ content: ["Open answer."] }) });
			const backup = createMockModel({ id: "backup" });
			const models = [locked, open, backup];
			const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
			const find = modelRegistry.find.bind(modelRegistry);
			vi.spyOn(modelRegistry, "find").mockImplementation(
				(provider, id) =>
					models.find(model => model.provider === provider && model.id === id) ?? find(provider, id),
			);
			vi.spyOn(modelRegistry, "getAvailable").mockImplementation(() => models);
			const created = vi.spyOn(sdk, "createAgentSession");
			vi.spyOn(discovery, "discoverAgents").mockResolvedValue({
				agents: [{ name: "worker", description: "test", systemPrompt: "test", source: "bundled", tools: ["read"] }],
				projectAgentsDir: null,
			});
			const settings = Settings.isolated({
				"task.maxRecursionDepth": 2,
				"modelPolicy.select": "on",
				"task.isolation.enabled": false,
				"compaction.enabled": false,
				modelRoles: { review: "mock/open", locked: "nokey/locked" },
				"retry.fallbackChains": { review: ["mock/backup"] },
			});
			const session = {
				cwd,
				hasUI: false,
				settings,
				authStorage,
				modelRegistry,
				restrictToolNames: true,
				enableMCP: false,
				enableLsp: false,
				enableIrc: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				getSessionAgents: () => [],
			} as unknown as ToolSession;
			const execution = await runStructuredSubagent({
				session,
				invocationKind: "task",
				assignment: "Answer the question.",
				agent: "worker",
				perCallModel: ["nokey/locked", "@review"],
				structured: false,
				identity: { id: agentId },
				keepAlive: false,
			});
			expect(execution.result.exitCode).toBe(0);
			expect(execution.result.output).toBe("Open answer.");
			expect(locked.calls).toHaveLength(0);
			// The role's retry chain is not a grant: the worker still never switches models.
			const options = created.mock.calls[0]?.[0];
			expect(options?.disableModelFallback).toBe(true);
			expect(() => options?.assertDispatchModel?.(backup)).toThrow(/not approved/);
		} finally {
			await AgentRegistry.global().get(agentId)?.session?.dispose();
			AgentRegistry.global().unregister(agentId);
			unregisterCustomApis(sourceId);
			authStorage.close();
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});

	it.each(["off", "within-policy"] as const)(
		"falls back to the role's chain model only under modelPolicy.fallback: %s",
		async fallbacks => {
			const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-executor-runtime-fallback-"));
			const authStorage = await AuthStorage.create(":memory:");
			const sourceId = `executor-runtime-fallback-${fallbacks}`;
			const agentId = `RuntimeFallback${fallbacks}`;
			try {
				authStorage.keys.setRuntime("mock", "test-key");
				registerMockApi(sourceId);
				const failing = createMockModel({
					id: "failing",
					handler: () => ({ throw: "overloaded_error: provider returned error 503" }),
				});
				const backup = createMockModel({ id: "backup", handler: () => ({ content: ["Backup answer."] }) });
				const models = [failing, backup];
				const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
				const find = modelRegistry.find.bind(modelRegistry);
				vi.spyOn(modelRegistry, "find").mockImplementation(
					(provider, id) =>
						models.find(model => model.provider === provider && model.id === id) ?? find(provider, id),
				);
				vi.spyOn(modelRegistry, "getAvailable").mockImplementation(() => models);
				const created = vi.spyOn(sdk, "createAgentSession");
				vi.spyOn(discovery, "discoverAgents").mockResolvedValue({
					agents: [
						{ name: "worker", description: "test", systemPrompt: "test", source: "bundled", tools: ["read"] },
					],
					projectAgentsDir: null,
				});
				const settings = Settings.isolated({
					"task.maxRecursionDepth": 2,
					"modelPolicy.select": "on",
					"modelPolicy.fallback": fallbacks,
					"task.isolation.enabled": false,
					"compaction.enabled": false,
					"retry.baseDelayMs": 5,
					"retry.maxRetries": 1,
					modelRoles: { review: "mock/failing" },
					"retry.fallbackChains": { review: ["mock/backup"] },
				});
				const session = {
					cwd,
					hasUI: false,
					settings,
					authStorage,
					modelRegistry,
					restrictToolNames: true,
					enableMCP: false,
					enableLsp: false,
					enableIrc: false,
					getSessionFile: () => null,
					getSessionSpawns: () => "*",
					getSessionAgents: () => [],
				} as unknown as ToolSession;
				const execution = await runStructuredSubagent({
					session,
					invocationKind: "task",
					assignment: "Answer the question.",
					agent: "worker",
					perCallModel: "@review",
					structured: false,
					identity: { id: agentId },
					keepAlive: false,
				});
				const options = created.mock.calls[0]?.[0];
				// Context promotion never moves a per-call worker, whatever the fallback mode.
				expect(options?.disableContextPromotion).toBe(true);
				expect(options?.disableModelFallback).toBe(fallbacks === "off");
				// A provider's optional server-side fallback switches models inside a request the
				// dispatch check never sees, so it stays off even with runtime fallbacks allowed.
				expect(options?.disableServerSideFallback).toBe(true);
				// Even with runtime fallbacks, a model nobody configured stays out of reach.
				expect(() => options?.assertDispatchModel?.(createMockModel({ id: "other" }))).toThrow(
					PerCallModelUnavailableError,
				);
				if (fallbacks === "within-policy") {
					expect(execution.result.exitCode).toBe(0);
					expect(execution.result.output).toBe("Backup answer.");
				} else {
					expect(backup.calls).toHaveLength(0);
					expect(execution.result.exitCode).not.toBe(0);
				}
			} finally {
				await AgentRegistry.global().get(agentId)?.session?.dispose();
				AgentRegistry.global().unregister(agentId);
				unregisterCustomApis(sourceId);
				authStorage.close();
				await fs.rm(cwd, { recursive: true, force: true });
			}
		},
	);

	it.each(["mock/failing", "mock/*"])(
		"walks the worker's own chain before a refused %s chain covering its model",
		async shadowKey => {
			const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-executor-chain-shadow-"));
			const authStorage = await AuthStorage.create(":memory:");
			const sourceId = `executor-chain-shadow-${shadowKey}`;
			const agentId = `ChainShadow${shadowKey === "mock/*" ? "Wildcard" : "Model"}`;
			try {
				authStorage.keys.setRuntime("mock", "test-key");
				registerMockApi(sourceId);
				const failing = createMockModel({
					id: "failing",
					handler: () => ({ throw: "overloaded_error: provider returned error 503" }),
				});
				const blocked = createMockModel({ id: "blocked", handler: () => ({ content: ["Blocked answer."] }) });
				const backup = createMockModel({ id: "backup", handler: () => ({ content: ["Backup answer."] }) });
				const models = [failing, blocked, backup];
				const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
				const find = modelRegistry.find.bind(modelRegistry);
				vi.spyOn(modelRegistry, "find").mockImplementation(
					(provider, id) =>
						models.find(model => model.provider === provider && model.id === id) ?? find(provider, id),
				);
				vi.spyOn(modelRegistry, "getAvailable").mockImplementation(() => models);
				vi.spyOn(discovery, "discoverAgents").mockResolvedValue({
					agents: [
						{ name: "worker", description: "test", systemPrompt: "test", source: "bundled", tools: ["read"] },
					],
					projectAgentsDir: null,
				});
				const settings = Settings.isolated({
					"task.maxRecursionDepth": 2,
					"modelPolicy.select": "on",
					"modelPolicy.fallback": "within-policy",
					"modelPolicy.models": { "mock/failing": [], "mock/backup": [] },
					"task.isolation.enabled": false,
					"compaction.enabled": false,
					"retry.baseDelayMs": 5,
					"retry.maxRetries": 1,
					modelRoles: { review: "mock/failing" },
					// A model-keyed or wildcard chain outranks the role chain for the worker's model.
					"retry.fallbackChains": { review: ["mock/backup"], [shadowKey]: ["mock/blocked"] },
				});
				const session = {
					cwd,
					hasUI: false,
					settings,
					authStorage,
					modelRegistry,
					restrictToolNames: true,
					enableMCP: false,
					enableLsp: false,
					enableIrc: false,
					getSessionFile: () => null,
					getSessionSpawns: () => "*",
					getSessionAgents: () => [],
				} as unknown as ToolSession;
				const execution = await runStructuredSubagent({
					session,
					invocationKind: "task",
					assignment: "Answer the question.",
					agent: "worker",
					perCallModel: "@review",
					structured: false,
					identity: { id: agentId },
					keepAlive: false,
				});
				expect(execution.result.exitCode).toBe(0);
				expect(execution.result.output).toBe("Backup answer.");
				expect(blocked.calls).toHaveLength(0);
			} finally {
				await AgentRegistry.global().get(agentId)?.session?.dispose();
				AgentRegistry.global().unregister(agentId);
				unregisterCustomApis(sourceId);
				authStorage.close();
				await fs.rm(cwd, { recursive: true, force: true });
			}
		},
	);

	it("skips a runtime fallback outside modelPolicy at the switch and runs the one it takes at its chain effort", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-executor-fallback-gate-"));
		const authStorage = await AuthStorage.create(":memory:");
		const sourceId = "executor-fallback-gate";
		const agentId = "FallbackGate";
		try {
			authStorage.keys.setRuntime("mock", "test-key");
			registerMockApi(sourceId);
			const failing = createMockModel({
				id: "failing",
				handler: () => ({ throw: "overloaded_error: provider returned error 503" }),
			});
			const refused = createMockModel({ id: "refused", handler: () => ({ content: ["Refused answer."] }) });
			const highOnly = Object.assign(
				createMockModel({ id: "high-only", reasoning: true, handler: () => ({ content: ["High answer."] }) }),
				{ thinking: { mode: "effort", efforts: [Effort.High] } satisfies ThinkingConfig },
			);
			const laddered = Object.assign(
				createMockModel({ id: "laddered", reasoning: true, handler: () => ({ content: ["Laddered answer."] }) }),
				{
					thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High] } satisfies ThinkingConfig,
				},
			);
			const models = [failing, refused, highOnly, laddered];
			const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
			const find = modelRegistry.find.bind(modelRegistry);
			vi.spyOn(modelRegistry, "find").mockImplementation(
				(provider, id) =>
					models.find(model => model.provider === provider && model.id === id) ?? find(provider, id),
			);
			vi.spyOn(modelRegistry, "getAvailable").mockImplementation(() => models);
			vi.spyOn(discovery, "discoverAgents").mockResolvedValue({
				agents: [{ name: "worker", description: "test", systemPrompt: "test", source: "bundled", tools: ["read"] }],
				projectAgentsDir: null,
			});
			const session = {
				cwd,
				hasUI: false,
				settings: Settings.isolated({
					"task.maxRecursionDepth": 2,
					"modelPolicy.select": "on",
					"modelPolicy.fallback": "within-policy",
					// `mock/refused` and `mock/high-only` are in the chain but outside the policy.
					"modelPolicy.models": { "mock/failing": [], "mock/laddered": [Effort.High] },
					"task.isolation.enabled": false,
					"compaction.enabled": false,
					"retry.baseDelayMs": 5,
					"retry.maxRetries": 1,
					"retry.transientFallbackAfter": 0,
					modelRoles: { review: "mock/failing" },
					"retry.fallbackChains": { review: ["mock/refused", "mock/high-only", "mock/laddered:high"] },
				}),
				authStorage,
				modelRegistry,
				restrictToolNames: true,
				enableMCP: false,
				enableLsp: false,
				enableIrc: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				getSessionAgents: () => [],
			} as unknown as ToolSession;
			const execution = await runStructuredSubagent({
				session,
				invocationKind: "task",
				assignment: "Answer the question.",
				agent: "worker",
				perCallModel: "@review",
				structured: false,
				identity: { id: agentId },
				keepAlive: false,
			});
			expect(execution.result.exitCode).toBe(0);
			expect(execution.result.output).toBe("Laddered answer.");
			// The walk passes over the entries outside the policy without switching onto them:
			// one failed request on the primary, then the answer, and no request is spent
			// (and refused by the dispatch check) on a model the worker may not use.
			expect(execution.result.requests).toBe(2);
			expect(refused.calls).toHaveLength(0);
			expect(highOnly.calls).toHaveLength(0);
			// Nothing clamps the chain entry's `:high`.
			expect(laddered.calls.map(call => call.options?.reasoning)).toEqual([Effort.High]);
		} finally {
			await AgentRegistry.global().get(agentId)?.session?.dispose();
			AgentRegistry.global().unregister(agentId);
			unregisterCustomApis(sourceId);
			authStorage.close();
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});

	it.each(["enforce", "report"] as const)(
		"applies modelPolicy.mode %s to a :high selector outside the model's policy efforts",
		async mode => {
			const model = Object.assign(
				createMockModel({ id: "laddered", reasoning: true, handler: () => ({ content: ["Policy answer."] }) }),
				{
					thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High] } satisfies ThinkingConfig,
				},
			);
			const execution = runWorker({
				model,
				settings: perCallSettings(model, {
					"modelPolicy.models": { [`mock/${model.id}`]: [Effort.Low] },
					"modelPolicy.mode": mode,
				}),
				perCallModel: `mock/${model.id}:high`,
			});
			if (mode === "report") {
				const result = await execution;
				expect(result.exitCode).toBe(0);
				// Report mode runs the requested effort unclamped.
				expect(model.calls.map(call => call.options?.reasoning)).toEqual([Effort.High]);
			} else {
				// Preflight refuses before any session or request.
				await expect(execution).rejects.toThrow(/refused by modelPolicy/);
				expect(model.calls).toHaveLength(0);
			}
		},
	);

	it("inherits configured thinking for :inherit", async () => {
		const created = vi.spyOn(sdk, "createAgentSession");
		const model = Object.assign(
			createMockModel({ id: "inherited", reasoning: true, handler: () => ({ content: ["Inherited answer."] }) }),
			{ thinking: { mode: "effort", efforts: [Effort.Low, Effort.High] } satisfies ThinkingConfig },
		);
		const result = await runWorker({
			model,
			settings: perCallSettings(model, { defaultThinkingLevel: "high" }),
			perCallModel: `mock/${model.id}:inherit`,
		});
		expect(result.exitCode).toBe(0);
		expect(created.mock.calls[0]?.[0]?.thinkingLevel).toBeUndefined();
		expect(model.calls.map(call => call.options?.reasoning)).toEqual([Effort.High]);
	});

	it.each([
		// The fork's modelPolicy contract refuses a caller suffix that differs
		// from effort; ":medium" + hi is rejected, not silently overridden.
		{ suffix: ":medium", refuses: true },
		{ suffix: "", hookSuffix: ":low", reasoning: Effort.High },
		{ suffix: "", reasoning: Effort.High },
		{ suffix: ":auto", reasoning: Effort.High },
	])(
		"resolves caller suffix '$suffix' and effort: hi against routing hooks",
		async ({ suffix, hookSuffix, reasoning, refuses }) => {
			const model = reasoningModel("hinted", [Effort.Low, Effort.Medium, Effort.High]);
			if (refuses) {
				await expect(
					runWorker({
						model,
						perCallModel: `mock/${model.id}${suffix}`,
						spawnHookModel: hookSuffix ? `mock/${model.id}${hookSuffix}` : undefined,
						effort: Effort.High,
					}),
				).rejects.toThrow(/give one effort/);
				return;
			}
			const result = await runWorker({
				model,
				perCallModel: `mock/${model.id}${suffix}`,
				spawnHookModel: hookSuffix ? `mock/${model.id}${hookSuffix}` : undefined,
				effort: Effort.High,
			});
			expect(result.exitCode).toBe(0);
			expect(model.calls.map(call => call.options?.reasoning)).toEqual([reasoning]);
		},
	);

	it.each([
		{ id: "coding-router", selector: "mock/coding-router:low", identity: "mock/coding-router", level: Effort.Low },
		{
			id: "coding-router:low",
			selector: "mock/coding-router:low:high",
			identity: "mock/coding-router:low",
			level: Effort.High,
		},
	])("persists $selector as separate identity and thinking fields", async ({ id, selector, identity, level }) => {
		const model = Object.assign(
			createMockModel({ id, reasoning: true, handler: () => ({ content: ["Persisted."] }) }),
			{ thinking: { mode: "effort", efforts: [Effort.Low, Effort.High] } satisfies ThinkingConfig },
		);
		const init = vi.spyOn(SessionManager.prototype, "appendSessionInit");
		const result = await runWorker({
			model,
			settings: perCallSettings(model),
			perCallModel: selector,
		});
		expect(result.exitCode).toBe(0);
		expect(init.mock.calls[0]?.[0]).toMatchObject({
			perCallModel: true,
			perCallModelIdentity: identity,
			perCallThinkingLevel: level,
		});
	});

	it.each([false, true])("skips uncredentialed candidates without runtime fallback (failure: %s)", async fails => {
		const locked = createMockModel({ provider: "nokey", id: "locked" });
		const open = Object.assign(
			createMockModel({
				id: "open",
				reasoning: true,
				handler: () =>
					fails
						? { stopReason: "error", errorMessage: "503 overloaded: Candidate request failed." }
						: { content: ["Open answer."] },
			}),
			{ thinking: { mode: "effort", efforts: [Effort.Low, Effort.High] } satisfies ThinkingConfig },
		);
		const tail = createMockModel({ id: "tail", handler: () => ({ content: ["Wrong runtime fallback."] }) });
		const backup = createMockModel({ id: "backup" });
		const init = vi.spyOn(SessionManager.prototype, "appendSessionInit");
		const result = await runWorker({
			model: open,
			models: [locked, open, tail, backup],
			perCallModel: ["nokey/locked", "@review", "mock/tail"],
			settings: perCallSettings(open, {
				"retry.enabled": true,
				"retry.modelFallback": true,
				"retry.maxRetries": 1,
				"retry.baseDelayMs": 1,
				modelRoles: { locked: "nokey/locked", review: "mock/open:high", tail: "mock/tail" },
				"retry.fallbackChains": { default: ["mock/tail", "mock/backup"], review: ["mock/backup"] },
			}),
		});
		expect(locked.calls).toHaveLength(0);
		expect(open.calls.length).toBeGreaterThan(0);
		expect(tail.calls).toHaveLength(0);
		expect(backup.calls).toHaveLength(0);
		expect(open.calls.every(call => call.options?.reasoning === Effort.High)).toBe(true);
		expect(init.mock.calls[0]?.[0]).toMatchObject({
			perCallModel: true,
			perCallModelIdentity: "mock/open",
			perCallThinkingLevel: Effort.High,
		});
		if (fails) {
			expect(result.exitCode).not.toBe(0);
			expect(failure(result)).toContain("Candidate request failed.");
		} else {
			expect(result.exitCode).toBe(0);
			expect(open.calls).toHaveLength(1);
			expect(result.output).toBe("Open answer.");
		}
	});
});
