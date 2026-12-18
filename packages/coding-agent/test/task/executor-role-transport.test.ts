import { afterEach, expect, test, vi } from "bun:test";
import type { Message, Model } from "@oh-my-pi/pi-ai";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { cfgTaskRoutingProfiles } from "../../src/config/fork-settings";
import { cfgModelPolicySelect } from "../../src/config/model-policy";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { cfgEnabledModels, cfgModelRoles } from "../../src/config/model-settings";
import { resetRegisteredArtifactDirsForTests } from "../../src/internal-urls/registry-helpers";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { AgentRegistry } from "../../src/registry/agent-registry";
import * as sdk from "../../src/sdk";
import type { AgentSession } from "../../src/session/agent-session";
import { AgentStorage } from "../../src/session/agent-storage";
import { EPHEMERAL_MODEL_CHANGE_ROLE, type SessionEntry } from "../../src/session/session-entries";
import { cfgRetryFallbackChains, cfgRetryModelFallback } from "../../src/session/settings";
import { TaskTool } from "../../src/task";
import * as discovery from "../../src/task/discovery";
import { type ExecutorOptions, runSubprocess } from "../../src/task/executor";
import { runStructuredSubagent } from "../../src/task/structured-subagent";
import { cfgTaskBatch, cfgTaskEnableLsp, cfgTaskIsolationEnabled, cfgTaskStructured } from "../../src/task/settings";
import type { AgentDefinition, AgentProgress, SingleResult } from "../../src/task/types";
import type { ToolSession } from "../../src/tools";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { asGlobalFetch } from "../helpers/fetch-mock";
import { localSession } from "../helpers/local-session";

const provider = "executor-role-recovery";
const missingProvider = `${provider}-missing`;
const directoryEnvKeys = ["PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
const syntheticModel = {
	reasoning: true,
	thinking: { mode: "effort" as const, efforts: [Effort.Low, Effort.Medium, Effort.High] },
	compat: {
		supportsReasoningEffort: true,
		thinkingFormat: "openai" as const,
		reasoningDisableMode: "none-effort" as const,
		supportsMultipleSystemMessages: true,
	},
	input: ["text" as const],
	contextWindow: 100_000,
	maxTokens: 1024,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	await AgentLifecycleManager.global().dispose();
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	resetRegisteredArtifactDirsForTests();
});

function textBlocks(content: Message["content"]): string[] {
	return typeof content === "string"
		? [content]
		: content.flatMap(block => (block.type === "text" ? [block.text] : []));
}

interface ChildSnapshot {
	model: Model | undefined;
	modelRole: string | undefined;
	thinkingLevel: ConfiguredThinkingLevel | undefined;
	branch: SessionEntry[];
	userTexts: string[];
}

type ProgressSnapshot = Pick<AgentProgress, "status" | "modelRole" | "resolvedModel" | "resolvedThinkingLevel">;

interface ServedRequest {
	model: string;
	reasoning_effort?: string;
	messages: Array<{ role: string; content: string | Array<{ type: "text"; text: string }> }>;
}

function systemTextBlocks(request: ServedRequest): string[] {
	return request.messages.flatMap(message =>
		message.role === "system" || message.role === "developer" ? textBlocks(message.content) : [],
	);
}

interface ExecutorObservations {
	calls: string[];
	requests: ServedRequest[];
	sessions: AgentSession[];
	childSnapshots: ChildSnapshot[];
	disposed: string[];
	progressUpdates: ProgressSnapshot[];
	networkCalls: unknown[][];
}

async function fixture(
	options: {
		modelRoles?: Record<string, string>;
	} = {},
) {
	const temp = TempDir.createSync("executor-role-recovery-");
	const savedEnv = Object.fromEntries(directoryEnvKeys.map(key => [key, process.env[key]]));
	setAgentDir(temp.path());
	vi.spyOn(fetch, "preconnect").mockImplementation(() => {});
	const foreignRequests: unknown[][] = [];
	const realFetch = globalThis.fetch;
	const guardedFetch = asGlobalFetch(async (input, init) => {
		const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
		if (new URL(url).origin !== server.url.origin) {
			foreignRequests.push([input, init]);
			throw new Error("Network disabled outside the executor fixture");
		}
		return realFetch(input, init);
	});
	vi.spyOn(globalThis, "fetch").mockImplementation(guardedFetch);
	const authStorage = createInMemoryAuthStorage();
	const registry = new ModelRegistry(authStorage, temp.join("models.yml"));
	const sessions: AgentSession[] = [];
	const childSnapshots: ChildSnapshot[] = [];
	cleanups.push(async () => {
		for (const session of sessions) await session.dispose();
		registry.unregisterProvider(provider);
		registry.unregisterProvider(missingProvider);
		authStorage.close();
		server.stop(true);
		AgentStorage.close();
		closeModelCache();
		for (const key of directoryEnvKeys) {
			if (savedEnv[key] === undefined) {
				delete process.env[key];
				delete Bun.env[key];
			} else {
				process.env[key] = savedEnv[key];
				Bun.env[key] = savedEnv[key];
			}
		}
		__resetDirsFromEnvForTests();
		await temp.remove();
	});
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const body = (await request.json()) as ServedRequest;
			calls.push(body.model);
			requests.push(body);
			const toolCall = {
				index: 0,
				id: `call-${calls.length}`,
				type: "function",
				function: {
					name: "yield",
					arguments: JSON.stringify({ data: "done" }),
				},
			};
			const chunk = (delta: unknown, finishReason?: string) =>
				`data: ${JSON.stringify({
					id: `executor-${calls.length}`,
					object: "chat.completion.chunk",
					choices: [{ index: 0, delta, finish_reason: finishReason ?? null }],
				})}\n\n`;
			const events = chunk({ tool_calls: [toolCall] }) + chunk({}, "tool_calls") + "data: [DONE]\n\n";
			return new Response(events, { headers: { "content-type": "text/event-stream" } });
		},
	});
	registry.registerProvider(provider, {
		api: "openai-completions",
		baseUrl: `${server.url.origin}/v1`,
		apiKey: "local-fixture-key",
		models: ["first", "second", "third"].map(id => ({
			id,
			name: id,
			...syntheticModel,
		})),
	});
	const settings = Settings.isolated({
		"retry.enabled": false,
		"retry.modelFallback": true,
		"retry.fallbackChains": {},
		"task.routingProfiles": { investigation: "@investigation" },
		"task.routingConservativeProfile": "",
		modelRoles: options.modelRoles ?? { investigation: `${provider}/first:high` },
		"compaction.enabled": false,
		"todo.enabled": false,
		"autolearn.enabled": false,
		"advisor.enabled": false,
		"prewalk.enabled": false,
		"features.unexpectedStopDetection": "none",
		"task.agentIdleTtlMs": 0,
	});
	const calls: string[] = [];
	const requests: ServedRequest[] = [];
	const disposed: string[] = [];
	const progressUpdates: ProgressSnapshot[] = [];
	const createSession = sdk.createAgentSession;
	vi.spyOn(sdk, "createAgentSession").mockImplementation(async sessionOptions => {
		const created = await createSession({
			...sessionOptions,
			agentDir: temp.path(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			rules: [],
			skipPythonPreflight: true,
		});
		sessions.push(created.session);
		const dispose = created.session.dispose.bind(created.session);
		let captured = false;
		vi.spyOn(created.session, "dispose").mockImplementation(async () => {
			if (!captured) {
				captured = true;
				disposed.push(created.session.model!.id);
				childSnapshots.push({
					model: created.session.model,
					modelRole: created.session.sessionManager.getActiveModelRole(),
					thinkingLevel: created.session.configuredThinkingLevel(),
					branch: created.session.sessionManager.getBranch(),
					userTexts: created.session.state.messages.flatMap(message =>
						message.role === "user" ? textBlocks(message.content) : [],
					),
				});
			}
			await dispose();
		});
		return created;
	});
	const runOptions: ExecutorOptions = {
		// The served model answers through `yield`, which only a schema-bound run has.
		outputSchema: {},
		cwd: temp.path(),
		artifactsDir: temp.path(),
		index: 0,
		id: "HostRoleRecovery",
		task: "Complete the assignment and yield.",
		agent: {
			name: "task",
			description: "test",
			systemPrompt: "test",
			source: "bundled",
			tools: ["yield"],
		},
		modelOverride: "@investigation",
		modelRegistry: registry,
		authStorage,
		settings,
		keepAlive: false,
		enableIrc: false,
		enableLsp: false,
		enableMCP: false,
		maxRuntimeMs: 10_000,
		onProgress: value => {
			progressUpdates.push({
				status: value.status,
				modelRole: value.modelRole,
				resolvedModel: value.resolvedModel,
				resolvedThinkingLevel: value.resolvedThinkingLevel,
			});
		},
	};
	return {
		runOptions,
		registry,
		settings,
		calls,
		requests,
		sessions,
		childSnapshots,
		disposed,
		progressUpdates,
		networkCalls: foreignRequests,
	};
}

const orderedAssignment = "Complete the ordered role assignment 世界 and yield.";
const orderedSystemPrompt = "Ordered worker system Ω";

async function orderedFixture(
	missingEffort: Effort = Effort.Low,
	agentThinkingLevel: Effort = Effort.High,
	parentThinkingLevel: Effort = Effort.Low,
) {
	const f = await fixture({
		modelRoles: {
			missing: `${missingProvider}/first:${missingEffort}`,
			customrole: `${missingProvider}/first:${missingEffort},${provider}/second:high`,
			plaintext: `${missingProvider}/first:${missingEffort},${provider}/second:high`,
			default: `${missingProvider}/first:high`,
		},
	});
	// The first configured model exists, but has no credential. The real registry
	// excludes it without contacting a provider; the third fixture model is not a grant.
	await Bun.write(
		`${f.runOptions.cwd}/models.yml`,
		JSON.stringify({
			providers: {
				[missingProvider]: {
					api: provider,
					baseUrl: "http://127.0.0.1:1/v1",
					auth: "oauth",
					models: [{ id: "first", name: "Unavailable first", ...syntheticModel }],
				},
			},
		}),
	);
	await f.registry.refresh("offline");
	cfgEnabledModels.override(f.settings, [`${missingProvider}/first`, `${provider}/second`]);
	cfgRetryModelFallback.override(f.settings, false);
	cfgRetryFallbackChains.override(f.settings, {});
	cfgTaskRoutingProfiles.override(f.settings, {});
	cfgTaskIsolationEnabled.override(f.settings, false);
	cfgTaskEnableLsp.override(f.settings, false);
	cfgModelPolicySelect.override(f.settings, "on");
	vi.spyOn(discovery, "discoverAgents").mockResolvedValue({ agents: [], projectAgentsDir: null });
	const agent: AgentDefinition = {
		name: "ordered-worker",
		description: "Ordered role worker",
		systemPrompt: orderedSystemPrompt,
		source: "user",
		tools: ["yield"],
		thinkingLevel: agentThinkingLevel,
	};
	const parent: ToolSession = {
		cwd: f.runOptions.cwd,
		hasUI: false,
		settings: f.settings,
		authStorage: f.registry.authStorage,
		modelRegistry: f.registry,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getSessionAgents: () => [agent],
		getActiveModelString: () => `${provider}/second:${parentThinkingLevel}`,
		getActiveModelSelector: () => parent.getActiveModelString?.(),
		getActiveModel: () => f.registry.find(provider, "second"),
		getModelString: () => `${missingProvider}/first:high`,
		enableMCP: false,
		enableLsp: false,
		enableIrc: false,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		rules: [],
	};
	return {
		...f,
		parent,
		run: (model: string, keepAlive = false) =>
			runStructuredSubagent({
				session: parent,
				invocationKind: "task",
				agent: agent.name,
				assignment: orderedAssignment,
				outputSchema: {},
				model,
				keepAlive,
				retainArtifacts: keepAlive,
				onArtifactsRetained: cleanup => {
					cleanups.push(cleanup);
				},
				enableLsp: false,
				enableIrc: false,
				maxRuntimeMs: 10_000,
				onProgress: f.runOptions.onProgress,
			}),
	};
}

function expectOrderedChild(f: ExecutorObservations, result: SingleResult, modelRole: string, effort: Effort) {
	expect(result.exitCode).toBe(0);
	expect(result.output).toBe('"done"');
	expect(result.modelRole).toBe(modelRole);
	expect(result.resolvedModelIdentity).toBe(`${provider}/second`);
	expect(result.resolvedThinkingLevel).toBe(effort);
	expect(result.resolvedModel).toBe(`${provider}/second:${effort}`);
	expect(f.calls).toEqual(["second"]);
	expect(f.requests).toHaveLength(1);
	expect(f.requests[0].reasoning_effort).toBe(effort);
	expect(f.sessions).toHaveLength(1);
	expect(f.childSnapshots).toHaveLength(1);
	expect(f.disposed).toEqual(["second"]);
	expect(f.sessions[0].isDisposed).toBe(true);
	expect(AgentRegistry.global().get(result.id)?.session ?? null).toBeNull();
	expect(f.networkCalls).toEqual([]);
	const child = f.childSnapshots[0];
	expect(child.model?.provider).toBe(provider);
	expect(child.model?.id).toBe("second");
	expect(child.modelRole).toBe(modelRole);
	expect(child.thinkingLevel).toBe(effort);
	expect(child.userTexts.join("\n")).toContain(orderedAssignment);
	expect(child.branch.findLast(entry => entry.type === "session_init")).toMatchObject({
		agent: "ordered-worker",
		modelRole,
		resolvedModel: `${provider}/second:${effort}`,
	});
	const persistedUserTexts = child.branch.flatMap(entry =>
		entry.type === "message" && entry.message.role === "user" ? textBlocks(entry.message.content) : [],
	);
	expect(persistedUserTexts.join("\n")).toContain(orderedAssignment);
	expect(f.progressUpdates.at(-1)).toMatchObject({
		status: "completed",
		modelRole,
		resolvedModel: `${provider}/second:${effort}`,
		resolvedThinkingLevel: effort,
	});
	return f.requests[0];
}

test("parking an implicit worker restores its latest selected model, effort, and role rather than launch defaults", async () => {
	const f = await fixture({
		modelRoles: { default: `${provider}/first:high`, investigation: `${provider}/first:high` },
	});
	f.runOptions.keepAlive = true;
	const result = await runSubprocess(f.runOptions);
	expect(result.exitCode).toBe(0);
	const live = localSession(AgentRegistry.global().get(f.runOptions.id)?.session);
	const selected = f.registry.find(provider, "second");
	if (!selected) throw new Error("Expected the worker's selected model");
	await live.setModel(selected, "review", { thinkingLevel: Effort.Low });
	live.sessionManager.appendModelChange(`${provider}/second`, EPHEMERAL_MODEL_CHANGE_ROLE);
	const lifecycle = AgentLifecycleManager.global();
	await lifecycle.park(f.runOptions.id);
	f.settings.overrideModelRoles({
		default: `${provider}/first:high`,
		investigation: `${provider}/third:high`,
		review: `${provider}/third:high`,
	});

	const revived = localSession(await lifecycle.ensureLive(f.runOptions.id));
	expect(revived.model?.id).toBe("second");
	expect(revived.configuredThinkingLevel()).toBe(Effort.Low);
	expect(revived.sessionManager.getActiveModelRole()).toBe("review");
	await revived.prompt("Continue the retained assignment.", { runCommands: false, attribution: "agent" });
	await revived.waitForIdle();
	expect(f.calls).toEqual(["first", "second"]);
	expect(f.requests.map(request => request.reasoning_effort)).toEqual([Effort.High, Effort.Low]);
	expect(revived.sessionManager.getActiveModelRole()).toBe("review");
	expect(f.networkCalls).toEqual([]);
	await lifecycle.release(f.runOptions.id);
});

test("a configured multi-candidate non-customrole role keeps the customrole model plaintext in the real child", async () => {
	const f = await orderedFixture();
	const { result } = await f.run("@plaintext");
	const outbound = expectOrderedChild(f, result, "plaintext", Effort.High);
	expect(systemTextBlocks(outbound).join("\n")).toContain(orderedSystemPrompt);
	const userTexts = outbound.messages.flatMap(message => (message.role === "user" ? textBlocks(message.content) : []));
	expect(userTexts.join("\n")).toContain(orderedAssignment);
});

test.each([
	["@default", Effort.Medium, Effort.Low],
	["@default:low", Effort.Low, Effort.High],
] as const)(
	"%s honors agent medium over borrowed parent high and keeps explicit low exact",
	async (selector, effort, missingEffort) => {
		const f = await orderedFixture(missingEffort, Effort.Medium, Effort.High);
		const { result } = await f.run(selector);
		const outbound = expectOrderedChild(f, result, "default", effort);
		const userTexts = outbound.messages.flatMap(message =>
			message.role === "user" ? textBlocks(message.content) : [],
		);
		expect(userTexts.join("\n")).toContain(orderedAssignment);
	},
);

test("an exact model id does not activate a same-model customrole role", async () => {
	const f = await orderedFixture();
	const { result } = await f.run(`${provider}/second:high`);
	expect(result.exitCode, result.stderr).toBe(0);
	expect(result.modelRole).toBeUndefined();
	expect(f.childSnapshots[0].modelRole).toBe("default");
	expect(f.calls).toEqual(["second"]);
	const userTexts = f.requests[0].messages.flatMap(message =>
		message.role === "user" ? textBlocks(message.content) : [],
	);
	expect(userTexts.join("\n")).toContain(orderedAssignment);
});

test.each([
	["plaintext", "customrole", Effort.High],
	["customrole", "plaintext", Effort.Low],
] as const)("a spawn hook selects %s semantics when reordering same-model roles", async (role, otherRole, effort) => {
	const f = await orderedFixture();
	cfgModelRoles.override(f.settings, {
		customrole: `${provider}/second:low`,
		plaintext: `${provider}/second:high`,
	});
	f.parent.emitBeforeSubagentSpawn = async () => ({ model: [`@${role}`, `@${otherRole}`] });
	const { result } = await f.run(`@${otherRole}`);
	const outbound = expectOrderedChild(f, result, role, effort);
	expect(systemTextBlocks(outbound).join("\n")).toContain(orderedSystemPrompt);
	const init = f.childSnapshots[0].branch.findLast(entry => entry.type === "session_init");
	expect(init).toMatchObject({ modelRole: role });
	// This fixture uses the trusted host `model`, not the model-facing `perCallModel`.
	expect(init).not.toHaveProperty("perCallModel");
	expect(f.childSnapshots[0].branch.findLast(entry => entry.type === "model_change")).toMatchObject({
		role: `subagent:${result.id}`,
		resolvedModelIsFallback: false,
	});
});

test.each(["customrole", "plaintext"] as const)(
	"parking a hook-selected %s worker preserves semantic transport behind its retry role",
	async role => {
		const f = await orderedFixture();
		cfgModelRoles.override(f.settings, {
			customrole: `${provider}/second:low`,
			plaintext: `${provider}/second:high`,
		});
		const otherRole = role === "customrole" ? "plaintext" : "customrole";
		f.parent.emitBeforeSubagentSpawn = async () => ({ model: [`@${role}`, `@${otherRole}`] });
		const { result } = await f.run(`@${otherRole}`, true);
		expect(result.exitCode, result.stderr).toBe(0);
		const live = localSession(AgentRegistry.global().get(result.id)?.session);
		expect(live.sessionManager.getLastModelChangeRole()).toBe(`subagent:${result.id}`);
		expect(live.sessionManager.getActiveModelRole()).toBe(role);

		const lifecycle = AgentLifecycleManager.global();
		await lifecycle.park(result.id);
		const revived = localSession(await lifecycle.ensureLive(result.id));
		expect(revived.sessionManager.getLastModelChangeRole()).toBe(`subagent:${result.id}`);
		expect(revived.sessionManager.getActiveModelRole()).toBe(role);
		expect(revived.configuredThinkingLevel()).toBe(role === "customrole" ? Effort.Low : Effort.High);
		await revived.prompt("Continue with the retained role.", { runCommands: false, attribution: "agent" });
		await revived.waitForIdle();
		expect(f.requests).toHaveLength(2);
		await lifecycle.release(result.id);
	},
);

test.each(["batch item", "flat call"] as const)(
	"TaskTool accepts an explicit %s selector through the real child SDK",
	async shape => {
		const f = await orderedFixture();
		cfgTaskBatch.override(f.settings, true);
		cfgTaskStructured.override(f.settings, true);
		const tool = await TaskTool.create(f.parent);
		const item = {
			agent: "ordered-worker",
			name: "SelectedOccurrence",
			task: orderedAssignment,
			model: "@plaintext",
			outputSchema: {},
		};
		const payload = await tool.execute(
			"task-explicit-selector",
			shape === "batch item" ? { context: "Shared authorized assignment.", tasks: [item] } : item,
			undefined,
			update => {
				const progress = update.details?.progress?.[0];
				if (progress) f.runOptions.onProgress?.(progress);
			},
		);
		expect(payload.isError).not.toBe(true);
		expect(payload.details?.results).toHaveLength(1);
		const result = payload.details!.results[0];
		await AgentLifecycleManager.global().release(result.id);
		const outbound = expectOrderedChild(f, result, "plaintext", Effort.High);
		const userTexts = outbound.messages.flatMap(message =>
			message.role === "user" ? textBlocks(message.content) : [],
		);
		expect(userTexts.join("\n")).toContain(orderedAssignment);
	},
);

test.each([
	[`${provider}/second:low`, Effort.Low],
	["@default:low", Effort.Low],
	["@default", Effort.Medium],
] as const)(
	"a spawn hook preserves agent medium over borrowed high and explicit replacement effort for %s",
	async (replacement, effort) => {
		const f = await orderedFixture(Effort.Low, Effort.Medium, Effort.High);
		f.parent.emitBeforeSubagentSpawn = async () => ({ model: replacement });
		const { result } = await f.run("@default");
		expectOrderedChild(f, result, "default", effort);
		const init = f.childSnapshots[0].branch.findLast(entry => entry.type === "session_init");
		expect(init).toMatchObject({ modelRole: "default" });
		expect(init).not.toHaveProperty("perCallModel");
	},
);
