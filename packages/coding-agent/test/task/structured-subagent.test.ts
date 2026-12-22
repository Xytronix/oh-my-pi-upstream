import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import {
	disableProvider,
	enableProvider,
	getDisabledProviders,
	isProviderEnabled,
	setDisabledProviders,
} from "@oh-my-pi/pi-coding-agent/capability";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	cfgTaskRoutingConservativeProfile,
	cfgTaskRoutingProfiles,
} from "@oh-my-pi/pi-coding-agent/config/fork-settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { normalizeModelPatternList } from "@oh-my-pi/pi-coding-agent/config/model-patterns";
import {
	parseModelPattern,
	resolveAgentModelPatternSource,
	resolveModelOverride,
} from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { cfgModelRoles } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as decisionResolver from "@oh-my-pi/pi-coding-agent/decision/resolve";
import type { DecisionQuestionResult } from "@oh-my-pi/pi-coding-agent/decision/types";
import type {
	BeforeSubagentSpawnEvent,
	LoadExtensionsResult,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import {
	artifactsDirsFromRegistry,
	resetRegisteredArtifactDirsForTests,
} from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import * as planHandoff from "@oh-my-pi/pi-coding-agent/plan-mode/plan-handoff";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";

import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import { createEvalCustomTools } from "@oh-my-pi/pi-coding-agent/task/eval-tools";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import * as isolationRunner from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import { getPerCallModelAdvertisement } from "@oh-my-pi/pi-coding-agent/task/model-approval";
import { cfgTaskAgentModelOverrides } from "@oh-my-pi/pi-coding-agent/task/settings";
import {
	buildStructuredSubagentRecoveryHint,
	resolveEffectiveSubagentPolicy,
	runStructuredSubagent,
	StructuredSubagentError,
	type StructuredSubagentRequest,
} from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import { fakeBackend, testResult } from "../decision/fixtures";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { liveAfterGc } from "../helpers/gc";
import { createSessionDefaults } from "../helpers/session-defaults";

import { cfgRetryModelFallback } from "@oh-my-pi/pi-coding-agent/session/settings";
import { cfgEvalToolsEnabled } from "@oh-my-pi/pi-coding-agent/eval/settings";

type Request = Partial<StructuredSubagentRequest>;
type Config = Record<string, unknown>;

const AGENT: AgentDefinition = {
	name: "worker",
	description: "Test worker",
	systemPrompt: "Do the assigned work.",
	source: "bundled",
	tools: ["read", "write", "ast_grep"],
	output: { type: "object", properties: { agent: { type: "boolean" } } },
};
const GPT = "openai/gpt-4o";

/** Concrete catalog entries exercise warm-registry validation without network access. */
const MODEL_SPEC = {
	id: "claude-sonnet-4-5",
	name: "Claude Sonnet 4.5",
	api: "anthropic-messages",
	provider: "anthropic",
	reasoning: true,
	supportsTools: true,
	baseUrl: "https://api.anthropic.com",
	input: ["text", "image"],
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	contextWindow: 200000,
	maxTokens: 8192,
} satisfies ModelSpec<"anthropic-messages">;
const MODEL = buildModel(MODEL_SPEC);
const OPUS = buildModel({ ...MODEL_SPEC, id: "claude-opus-4-5", name: "Claude Opus 4.5" });
const OPENAI_SPEC = {
	...MODEL_SPEC,
	id: "gpt-4o",
	name: "GPT-4o",
	api: "openai-completions",
	provider: "openai",
	reasoning: false,
	baseUrl: "https://api.openai.com/v1",
} satisfies ModelSpec<"openai-completions">;
const OPENAI = buildModel(OPENAI_SPEC);
const OPENAI_MINI = buildModel({ ...OPENAI_SPEC, id: "gpt-4o-mini", name: "GPT-4o Mini" });

const fixtureCleanups: Array<() => void> = [];

/**
 * Built outside `session()`: a closure made there shares its scope, which also holds the tool
 * session, so the cleanup list would keep every fixture session alive until the test ends.
 */
function fixtureCleanup(authStorage: AuthStorage, directory: TempDir): () => void {
	return () => {
		authStorage.close();
		directory.removeSync();
	};
}

interface SessionOptions {
	cwd?: string;
	/** Loaded settings; otherwise isolated settings built from `config`. */
	settings?: Settings;
	config?: Config;
	planMode?: boolean;
	outputSchema?: unknown;
	outputSchemaMode?: "strict";
	sessionAgents?: readonly AgentDefinition[];
	/** Extra role values on top of the default `investigation` routing role. */
	modelRoles?: Record<string, string>;
	/** Models the fixture registry serves (default: Sonnet, Opus, GPT-4o, GPT-4o Mini). */
	models?: Model[];
	availableModels?: Model[];
	/** The parent's effective thinking level, which caps its subagents. */
	thinkingLevel?: ThinkingLevel;
}

/**
 * A tool session whose registry serves concrete catalog models and whose settings route
 * ordinary tasks through the `investigation` profile under `modelPolicy.select: on`.
 */
function session(options: SessionOptions = {}): ToolSession {
	const models = options.models ?? [MODEL, OPUS, OPENAI, OPENAI_MINI];
	const availableModels = options.availableModels ?? models;
	const settings =
		options.settings ??
		Settings.isolated({
			"task.maxRecursionDepth": 2,
			"task.isolation.enabled": false,
			"isolation.backend": "rcopy",
			"task.enableLsp": true,
			"modelPolicy.select": "on",
			"task.routingProfiles": { investigation: "@investigation" },
			"task.routingConservativeProfile": "investigation",
			modelRoles: { investigation: "anthropic/claude-sonnet-4-5", ...options.modelRoles },
			...options.config,
		});
	if (Object.keys(cfgTaskRoutingProfiles.get(settings)).length === 0) {
		cfgTaskRoutingProfiles.override(settings, { investigation: "@investigation" });
	}
	if (!cfgTaskRoutingConservativeProfile.get(settings))
		cfgTaskRoutingConservativeProfile.override(settings, "investigation");
	if (!settings.getModelRole("investigation"))
		cfgModelRoles.override(settings, { ...settings.getModelRoles(), investigation: "anthropic/claude-sonnet-4-5" });
	const toolSession = {
		cwd: options.cwd ?? "/tmp",
		hasUI: false,
		outputSchema: options.outputSchema,
		outputSchemaMode: options.outputSchemaMode,
		settings,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getSessionAgents: () => options.sessionAgents ?? [],
		getThinkingLevel: () => options.thinkingLevel,
		getActiveModelString: () => "anthropic/claude-sonnet-4-5",
		getPlanModeState: () => (options.planMode ? { enabled: true } : undefined),
	} as unknown as ToolSession;
	const directory = TempDir.createSync("@pi-structured-models-");
	const authStorage = createInMemoryAuthStorage();
	const registry = new ModelRegistry(authStorage, directory.join("models.yml"), { settings });
	for (const provider of new Set(models.map(model => model.provider))) {
		const candidates = models.filter(model => model.provider === provider);
		registry.registerProvider(provider, {
			api: candidates[0]!.api,
			baseUrl: candidates[0]!.baseUrl,
			apiKey: "fixture-key",
			models: candidates.map(model => {
				if (model.contextWindow === null || model.maxTokens === null)
					throw new Error("Structured worker fixtures require published limits");
				return { ...toModelSpec(model), contextWindow: model.contextWindow, maxTokens: model.maxTokens };
			}),
		});
	}
	vi.spyOn(registry, "getAll").mockReturnValue(models);
	vi.spyOn(registry, "getAvailable").mockReturnValue(availableModels);
	toolSession.modelRegistry = registry;
	toolSession.authStorage = authStorage;
	fixtureCleanups.push(fixtureCleanup(authStorage, directory));
	toolSession.getActiveModelSelector = () => toolSession.getActiveModelString?.();
	return toolSession;
}

function request(overrides: Request = {}): StructuredSubagentRequest {
	return {
		session: session(),
		invocationKind: "task",
		assignment: "Inspect the target.",
		agent: "worker",
		...overrides,
	};
}

function result(): SingleResult {
	return {
		index: 0,
		id: "Worker",
		agent: "worker",
		agentSource: "bundled",
		task: "Inspect the target.",
		exitCode: 0,
		output: '{"ok":true}',
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		requests: 1,
	};
}

function mockDiscovery(agent: AgentDefinition = AGENT): void {
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [agent], projectAgentsDir: null });
}

/** Records every executor dispatch and settles it with `result()` plus `patch`. */
function captureDispatch(patch: Partial<SingleResult> = {}): executorModule.ExecutorOptions[] {
	const dispatched: executorModule.ExecutorOptions[] = [];
	vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
		dispatched.push(options);
		return { ...result(), ...patch };
	});
	return dispatched;
}

const leased: string[] = [];
/** Runs a retained invocation; its artifacts are removed after the test. */
async function settle(overrides: Request = {}) {
	const settled = await runStructuredSubagent(request({ retainArtifacts: true, ...overrides }));
	leased.push(settled.artifactsDir);
	return settled;
}

const isolated = (config: Config = {}): Request => ({
	session: session({ config: { "task.isolation.enabled": true, ...config } }),
	isolation: { requested: true },
});

/** Stubs isolated execution; returns a getter for the artifacts dir the run was given. */
function mockIsolatedRun(patch: Partial<SingleResult>): () => string | undefined {
	let artifactsDir: string | undefined;
	vi.spyOn(isolationRunner, "prepareIsolationContext").mockResolvedValue({ repoRoot: "/tmp" } as never);
	vi.spyOn(isolationRunner, "runIsolatedSubprocess").mockImplementation(async ({ baseOptions }) => {
		artifactsDir = baseOptions.artifactsDir;
		return { ...result(), ...patch };
	});
	return () => artifactsDir;
}

/** Settings loaded from a temp agent dir (initial `config.yml` = `agentConfig`) for a temp project. */
async function liveSettings(agentConfig = "{}\n") {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-structured-live-"));
	const projectDir = path.join(root, "project");
	const agentDir = path.join(root, "agent");
	const configPath = path.join(agentDir, "config.yml");
	await fs.mkdir(projectDir, { recursive: true });
	await Bun.write(configPath, agentConfig);
	const settings = await Settings.loadIsolated({ cwd: projectDir, agentDir });
	return {
		settings,
		projectDir,
		configPath,
		async [Symbol.asyncDispose]() {
			settings.cancelPendingSaves();
			// `Settings.loadIsolated` opened `<agentDir>/agent.db`; Windows cannot delete it while open.
			AgentStorage.close();
			await fs.rm(root, { recursive: true, force: true });
		},
	};
}

afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of fixtureCleanups.splice(0).reverse()) cleanup();
	resetRegisteredArtifactDirsForTests();
	await Promise.all(leased.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

describe("structured subagent policy", () => {
	interface PolicyCase {
		agent?: Partial<AgentDefinition>;
		session?: SessionOptions;
		call?: Request;
	}
	const resolvePolicy = ({ agent, session: options, call }: PolicyCase) => {
		mockDiscovery({ ...AGENT, ...agent });
		return resolveEffectiveSubagentPolicy(request({ session: session(options), ...call }));
	};
	const tagged = { sessionAgents: [{ ...AGENT, name: "m1", model: ["a/x"] }] };
	const AX = { agent: { name: "m1" }, modelOverride: ["a/x"] };
	// A discovered agent stays authoritative over a session-tagged one of the same name.
	const BY = { name: "m1", model: ["anthropic/claude-opus-4-5"] };
	const config = (settings: Config): PolicyCase => ({ session: { config: settings } });
	const tier = (overrides: Config) => config({ "task.agentServiceTierOverrides": overrides });
	const threshold = (overrides: Config) => config({ "task.agentCompactionThresholdOverrides": overrides });
	const retention = (overrides: Config) => config({ "task.agentCacheRetentionOverrides": overrides });
	const ROLES = { request: GPT, override: GPT, definition: GPT };
	/** The agent selects `model` (default `@definition`); every role alias resolves to GPT. */
	const roles = (call: Request, settings: Config = {}, model = "@definition"): PolicyCase => ({
		agent: { model: [model] },
		session: { config: { modelRoles: ROLES, ...settings } },
		call,
	});
	const override = (worker: string) => ({ "task.agentModelOverrides": { worker } });
	const EMPTY_ALIAS = { ...override("@empty"), modelRoles: { ...ROLES, empty: "" } };
	const DEFINITION = { modelRole: "definition", modelOverride: [GPT] };
	const NO_APPLY = { "task.isolation.apply": false };
	const effortAgents = [
		{ ...AGENT, name: "m1", model: ["mock/x:high"], thinkingLevel: Effort.High },
		{ ...AGENT, name: "m2", model: ["mock/x"], thinkingLevel: Effort.Medium },
	];
	const effort = (agent: string): PolicyCase => ({
		session: { sessionAgents: effortAgents },
		call: { agent, effort: Effort.High },
	});
	const inherited = { outputSchema: { session: true } };
	const callerSchema = { type: "object", properties: { caller: { type: "string" } } };
	const strictCaller = { outputSchema: callerSchema, schemaMode: "strict" } as const;
	const PERCENT_80 = { thresholdPercent: 80, thresholdTokens: -1 };
	const PERMISSIVE_AGENT = { source: "agent", mode: "permissive" };

	it.each<[string, PolicyCase, object]>([
		["a tagged agent (task)", { session: tagged, call: { agent: "m1" } }, AX],
		["a tagged agent (eval)", { session: tagged, call: { agent: "m1", invocationKind: "eval" } }, AX],
		[
			"discovered over tagged",
			{ agent: BY, session: tagged, call: { agent: "m1" } },
			{ modelRole: undefined, modelOverride: ["anthropic/claude-opus-4-5"] },
		],
		["an exact service tier", tier({ worker: "priority" }), { serviceTierOverride: "priority" }],
		["no tier for another case", tier({ Worker: "priority" }), { serviceTierOverride: undefined }],
		["an exact threshold", threshold({ worker: "80%", task: 90000 }), { compactionThresholdOverride: PERCENT_80 }],
		["no threshold for another case", threshold({ Worker: "80%" }), { compactionThresholdOverride: undefined }],
		["no threshold from the task key", threshold({ task: 90000 }), { compactionThresholdOverride: undefined }],
		["an exact cache retention", retention({ worker: "short", task: "none" }), { cacheRetentionOverride: "short" }],
		["no cache retention for another case", retention({ Worker: "short" }), { cacheRetentionOverride: undefined }],
		["role: request alias first", roles({ model: "@request" }, override("@override")), { modelRole: "request" }],
		["role: override alias next", roles({}, override("@override")), { modelRole: "override" }],
		["no role: concrete override", roles({}, override(GPT)), { modelRole: undefined }],
		["no role: explicit selector", roles({ model: GPT }), { modelRole: undefined }],
		["role: definition alias", roles({}), DEFINITION],
		["role: definition past an empty selector", roles({ model: "" }), DEFINITION],
		["role: definition past an empty override", roles({}, override("")), DEFINITION],
		["role: definition past an empty alias", roles({}, EMPTY_ALIAS), DEFINITION],
		["role: suffixed alias", roles({}, {}, "@definition:high"), { modelRole: "definition" }],
		["auto-apply (task)", { call: isolated() }, { applyChanges: true }],
		["capture when apply is off", { call: isolated(NO_APPLY) }, { applyChanges: false }],
		["auto-apply (eval)", { call: { ...isolated(NO_APPLY), invocationKind: "eval" } }, { applyChanges: true }],
		["no effort hint for a level-tagged agent", effort("m1"), { effort: undefined }],
		["the effort hint for others", effort("m2"), { effort: Effort.High }],
		[
			"read-only tools without LSP or IRC in plan mode",
			{ session: { planMode: true }, call: { enableLsp: true, enableIrc: true } },
			{
				effectiveAgent: { tools: ["read", "grep", "glob", "web_search", "ast_grep"], spawns: undefined },
				enableLsp: false,
				enableIrc: false,
			},
		],
		[
			"the caller schema first",
			{ session: inherited, call: strictCaller },
			{ schema: { schema: callerSchema, source: "caller", mode: "strict", outputSchemaOverridesAgent: true } },
		],
		["the agent schema next", { session: inherited }, { schema: { source: "agent", schema: AGENT.output } }],
		[
			"the inherited session schema and mode last",
			{ agent: { output: undefined }, session: { ...inherited, outputSchemaMode: "strict" } },
			{ schema: { source: "session", mode: "strict", outputSchemaOverridesAgent: false } },
		],
		["an invalid agent schema permissively", { agent: { output: false } }, { schema: PERMISSIVE_AGENT }],
		["no result contract when the caller opts out", { call: { structured: false } }, { structured: false }],
		[
			"the agent's own contract when it opts in past the caller",
			{ agent: { structured: true }, call: { structured: false } },
			{ structured: true, schema: { source: "agent", schema: AGENT.output } },
		],
	])("resolves %s", async (_name, policyCase, expected) => {
		expect(await resolvePolicy(policyCase)).toMatchObject(expected);
	});

	it.each<[string, PolicyCase, string]>([
		[
			"an untagged pseudonym",
			{ session: tagged, call: { agent: "m9" } },
			'Unknown agent "m9". Available: worker, m1',
		],
		[
			"an invalid schema under inherited strict mode",
			{ agent: { output: undefined }, session: { outputSchema: false, outputSchemaMode: "strict" } },
			"Invalid strict effective output schema: boolean false schema rejects all outputs",
		],
	])("rejects %s", async (_name, policyCase, message) => {
		await expect(resolvePolicy(policyCase)).rejects.toThrow(message);
	});

	it("rescans agents when a plugin provider is disabled while an earlier discovery is in flight", async () => {
		const previouslyDisabled = getDisabledProviders();
		enableProvider("omp-plugins");
		const firstEntered = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		let scans = 0;
		vi.spyOn(discoveryModule, "discoverAgents").mockImplementation(async () => {
			const pluginsEnabled = isProviderEnabled("omp-plugins");
			if (++scans === 1) {
				firstEntered.resolve();
				await releaseFirst.promise;
			}
			const agents = pluginsEnabled ? [AGENT, { ...AGENT, name: "plugin-worker" }] : [AGENT];
			return { agents, projectAgentsDir: null };
		});
		try {
			const first = resolveEffectiveSubagentPolicy(request({ agent: "plugin-worker" }));
			await firstEntered.promise;
			disableProvider("omp-plugins");
			const second = resolveEffectiveSubagentPolicy(request({ agent: "plugin-worker" }));
			const rejected = expect(second).rejects.toMatchObject({ kind: "preflight" });
			releaseFirst.resolve();

			expect((await first).agent.name).toBe("plugin-worker");
			await rejected;
		} finally {
			setDisabledProviders(previouslyDisabled);
		}
	});

	it("rejects recursion, plan-mode isolation controls, and plan-mode eval tools before discovery", async () => {
		const discover = vi.spyOn(discoveryModule, "discoverAgents");
		const previous = Bun.env.PI_BLOCKED_AGENT;
		Bun.env.PI_BLOCKED_AGENT = "worker";
		try {
			for (const invocationKind of ["task", "eval"] as const) {
				const error = await resolveEffectiveSubagentPolicy(request({ invocationKind })).catch((e: unknown) => e);
				expect(error).toBeInstanceOf(StructuredSubagentError);
				expect((error as Error).message).toBe(
					"Cannot spawn worker agent from within itself (recursion prevention). Use a different agent type.",
				);
			}
		} finally {
			if (previous === undefined) delete Bun.env.PI_BLOCKED_AGENT;
			else Bun.env.PI_BLOCKED_AGENT = previous;
		}

		const planSession = session({ planMode: true });
		await expect(
			resolveEffectiveSubagentPolicy(request({ session: planSession, isolation: { requested: false } })),
		).rejects.toThrow("isolation, apply, and merge controls are unavailable in plan mode");
		cfgEvalToolsEnabled.set(planSession.settings, true);
		const parameters = { type: "object", properties: {} };
		const descriptor = { name: "word_count", description: "Count words", parameters, language: "python" as const };
		const customTools = createEvalCustomTools(planSession, [descriptor]);
		await expect(resolveEffectiveSubagentPolicy(request({ session: planSession, customTools }))).rejects.toThrow(
			"Eval-defined tools are unavailable in plan mode.",
		);
		expect(discover).not.toHaveBeenCalled();
	});

	it("reloads project task, retry, and service-tier policy before each launch", async () => {
		await using live = await liveSettings("retry:\n  modelFallback: true\n");
		await Bun.write(
			path.join(live.projectDir, ".omp", "config.yml"),
			"task:\n  agentModelOverrides:\n    hot-worker: '@investigation'\nmodelRoles:\n  investigation: anthropic/claude-sonnet-4-5\nretry:\n  modelFallback: false\n",
		);
		await Bun.write(
			path.join(live.projectDir, ".omp", "agents", "hot-worker.md"),
			"---\nname: hot-worker\ndescription: Newly added worker.\nmodel: openai/gpt-4o\n---\n\nInspect the assignment.\n",
		);
		const liveSession = session({ cwd: live.projectDir, settings: live.settings });

		const policy = await resolveEffectiveSubagentPolicy(request({ session: liveSession, agent: "hot-worker" }));

		expect(policy.modelOverride).toEqual(["anthropic/claude-sonnet-4-5"]);
		expect(policy.selectionTier).toBe("agent-override");
		expect(policy.agent.model).toEqual(["openai/gpt-4o"]);
		expect(cfgRetryModelFallback.get(live.settings)).toBe(false);
		mockDiscovery();
		for (const tier of ["priority", "none"] as const) {
			await Bun.write(live.configPath, `task:\n  agentServiceTierOverrides:\n    worker: ${tier}\n`);
			const reloaded = await resolveEffectiveSubagentPolicy(request({ session: liveSession }));
			expect(reloaded.serviceTierOverride).toBe(tier);
		}
	});

	it("selects configured roles outside the automatic roster from requests and agent overrides", async () => {
		mockDiscovery();
		const childSession = session({ modelRoles: { frontend: "anthropic/claude-opus-4-5" } });
		cfgTaskAgentModelOverrides.override(childSession.settings, { worker: "@investigation" });

		await expect(
			resolveEffectiveSubagentPolicy(request({ session: childSession, perCallModel: "@frontend" })),
		).rejects.toThrow(/conflicts with task\.agentModelOverrides/);
		cfgTaskAgentModelOverrides.override(childSession.settings, {});
		expect(
			await resolveEffectiveSubagentPolicy(request({ session: childSession, perCallModel: "@frontend" })),
		).toMatchObject({
			modelRole: "frontend",
			modelOverride: ["anthropic/claude-opus-4-5"],
			selectionTier: "request-explicit",
		});

		cfgTaskAgentModelOverrides.override(childSession.settings, { worker: "@frontend" });
		expect(await resolveEffectiveSubagentPolicy(request({ session: childSession }))).toMatchObject({
			modelRole: "frontend",
			modelOverride: ["anthropic/claude-opus-4-5"],
			selectionTier: "agent-override",
		});
	});

	it.each(["@investigation", "@frontend"])(
		"keeps explicit text-only roles independent of a vision category mapped to %s",
		async visionRole => {
			mockDiscovery();
			const childSession = session({
				modelRoles: { frontend: "anthropic/claude-opus-4-5" },
				models: [
					{ ...MODEL, input: ["text"] },
					{ ...OPUS, input: ["text"] },
				],
			});
			cfgTaskRoutingProfiles.override(childSession.settings, { vision: visionRole });
			cfgTaskRoutingConservativeProfile.override(childSession.settings, "vision");
			expect(
				await resolveEffectiveSubagentPolicy(request({ session: childSession, perCallModel: "@frontend" })),
			).toMatchObject({ modelOverride: ["anthropic/claude-opus-4-5"] });
			await expect(
				resolveEffectiveSubagentPolicy(
					request({
						session: childSession,
						perCallModel: "@frontend",
						images: [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }],
					}),
				),
			).rejects.toBeInstanceOf(StructuredSubagentError);
			expect((await resolveEffectiveSubagentPolicy(request({ session: childSession }))).modelOverride).toEqual([
				"anthropic/claude-sonnet-4-5",
			]);
		},
	);

	it("rejects unconfigured explicit roles instead of falling back to automatic routing", async () => {
		mockDiscovery();
		await expect(resolveEffectiveSubagentPolicy(request({ perCallModel: "@missing-role" }))).rejects.toMatchObject({
			kind: "preflight",
		});
	});

	it("routes ordinary nested tasks but abstains for decision and advisor origins", async () => {
		mockDiscovery();
		const backend = fakeBackend();
		backend.evaluate = async req =>
			testResult(
				Object.fromEntries(
					req.questions.map((question): [string, DecisionQuestionResult] => [
						question.id,
						{
							questionId: question.id,
							version: question.version,
							abstained: false,
							answer:
								question.kind === "choice"
									? {
											kind: "choice",
											candidateId: "investigation",
											confidence: 1,
											confidenceKind: "distribution",
											probabilities: { investigation: 1 },
										}
									: question.kind === "score"
										? {
												kind: "score",
												score: 0,
												levelCount: 3,
												confidence: 1,
												confidenceKind: "distribution",
												probabilities: { "0": 1, "1": 0, "2": 0 },
											}
										: { kind: "noul", noul: 0, confidenceKind: "none" },
						},
					]),
				),
			);
		const evaluate = vi.spyOn(backend, "evaluate");
		vi.spyOn(decisionResolver, "resolveDecisionBackend").mockResolvedValue({ backend, requestedId: "typesafe" });
		const nested = session({
			settings: Settings.isolated({
				"task.maxRecursionDepth": 2,
				"decision.backend": "typesafe",
				"decision.subagentRouting.mode": "automatic",
				"decision.subagentRouting.spendCapUsd": 1,
				"decision.subagentRouting.log": "off",
				"task.routingProfiles": { investigation: "@investigation" },
				modelRoles: { investigation: "anthropic/claude-sonnet-4-5" },
			}),
		});
		nested.taskDepth = 1;
		nested.getActiveModelString = () => "anthropic/claude-sonnet-4-5";

		// Task nesting is not decision nesting, including legacy sessions without a context getter.
		expect(await resolveEffectiveSubagentPolicy(request({ session: nested }))).toMatchObject({
			selectionTier: "routed",
			modelOverride: ["anthropic/claude-sonnet-4-5"],
		});
		nested.getDecisionCallContext = () => ({ depth: 0, decisionDepth: 0 });
		expect(await resolveEffectiveSubagentPolicy(request({ session: nested }))).toMatchObject({
			selectionTier: "routed",
			modelOverride: ["anthropic/claude-sonnet-4-5"],
		});

		const ordinaryCallCount = evaluate.mock.calls.length;
		expect(ordinaryCallCount).toBeGreaterThan(0);
		// Decision/advisor origin guards keep the normal inherited parent route.
		nested.taskDepth = 0;
		for (const origin of [{ depth: 1 }, { depth: 0, decisionDepth: 1 }, { depth: 0, isAdvisorSession: true }]) {
			nested.getDecisionCallContext = () => origin;
			const policy = await resolveEffectiveSubagentPolicy(request({ session: nested }));
			expect(policy).toMatchObject({
				selectionTier: "inherit-parent",
				modelOverride: ["anthropic/claude-sonnet-4-5"],
			});
		}
		expect(evaluate.mock.calls).toHaveLength(ordinaryCallCount);
	});

	it("resolves requests, configured overrides, and frontmatter before ordinary routing", async () => {
		mockDiscovery({ ...AGENT, model: ["@definition"] });
		const roleSession = session({
			modelRoles: {
				request: "openai/gpt-4o",
				override: "anthropic/claude-opus-4-5",
				definition: "openai/gpt-4o-mini",
			},
		});
		cfgTaskAgentModelOverrides.override(roleSession.settings, { worker: "@override" });

		await expect(
			resolveEffectiveSubagentPolicy(request({ session: roleSession, perCallModel: "@request" })),
		).rejects.toThrow(/conflicts with task\.agentModelOverrides/);
		const unpinnedSession = session({ modelRoles: { request: "openai/gpt-4o", definition: "openai/gpt-4o-mini" } });
		const requestPolicy = await resolveEffectiveSubagentPolicy(
			request({ session: unpinnedSession, perCallModel: "@request" }),
		);
		expect(requestPolicy.modelRole).toBe("request");
		expect(requestPolicy.modelOverride).toEqual(["openai/gpt-4o"]);

		const overridePolicy = await resolveEffectiveSubagentPolicy(request({ session: roleSession }));
		expect(overridePolicy.modelRole).toBe("override");
		expect(overridePolicy.modelOverride).toEqual(["anthropic/claude-opus-4-5"]);

		const concreteOverrideSession = session({ modelRoles: { definition: "openai/gpt-4o-mini" } });
		cfgTaskAgentModelOverrides.override(concreteOverrideSession.settings, { worker: "openai/gpt-4o" });
		const concretePolicy = await resolveEffectiveSubagentPolicy(request({ session: concreteOverrideSession }));
		expect(concretePolicy.modelRole).toBeUndefined();
		expect(concretePolicy.modelOverride).toEqual(["openai/gpt-4o"]);

		const hostPolicy = await resolveEffectiveSubagentPolicy(
			request({ session: session({ modelRoles: { definition: "openai/gpt-4o-mini" } }) }),
		);
		expect(hostPolicy.modelRole).toBe("definition");
		expect(hostPolicy.modelOverride).toEqual(["openai/gpt-4o-mini"]);
	});

	it("bypasses the routing judge for configured roles, concrete selectors, and ordered alternatives", async () => {
		mockDiscovery();
		const childSession = session({
			settings: Settings.isolated({
				"decision.backend": "typesafe",
				"decision.subagentRouting.mode": "automatic",
				modelRoles: { advisor: "anthropic/claude-opus-4-5", requested: "openai/gpt-4o" },
				"modelPolicy.select": "on",
			}),
		});
		const judge = vi.spyOn(decisionResolver, "resolveDecisionBackend").mockResolvedValue({
			backend: fakeBackend(),
			requestedId: "typesafe",
		});
		for (const { model, patterns } of [
			{ model: "@advisor", patterns: ["anthropic/claude-opus-4-5"] },
			{ model: "openai/gpt-4o", patterns: ["openai/gpt-4o"] },
			{ model: "@advisor:low", patterns: ["anthropic/claude-opus-4-5:low"] },
		]) {
			const policy = await resolveEffectiveSubagentPolicy(request({ session: childSession, perCallModel: model }));
			expect(policy.selectionTier).toBe("request-explicit");
			expect(policy.modelOverride).toEqual(patterns);
		}
		expect(judge).not.toHaveBeenCalled();
	});

	it("rejects an empty per-call selector instead of silently using the host or agent model", async () => {
		mockDiscovery({ ...AGENT, model: ["@definition"] });
		const childSession = session({ modelRoles: { definition: "openai/gpt-4o" } });
		await expect(
			resolveEffectiveSubagentPolicy(request({ session: childSession, perCallModel: "" })),
		).rejects.toThrow(/invalid .*model/);
	});

	it("rejects an ambiguous per-call selector instead of resolving it as the default role", async () => {
		mockDiscovery({ ...AGENT, model: ["@definition"] });
		const childSession = session({ modelRoles: { definition: "openai/gpt-4o" } });
		for (const model of ["default", "openai/gpt-4o,default"]) {
			await expect(
				resolveEffectiveSubagentPolicy(request({ session: childSession, perCallModel: model })),
			).rejects.toThrow(/invalid .*model/);
		}
	});

	it("rejects an ambiguous per-call selector carrying a thinking suffix", async () => {
		mockDiscovery({ ...AGENT, model: ["@definition"] });
		const childSession = session({ modelRoles: { definition: "openai/gpt-4o" } });
		for (const model of ["default:high", "DEFAULT:high", "inherit:low"]) {
			await expect(
				resolveEffectiveSubagentPolicy(request({ session: childSession, perCallModel: model })),
			).rejects.toThrow(/invalid .*model/);
		}
	});

	it("fails an explicit role that is undefined or expands to nothing rather than demoting it", async () => {
		mockDiscovery({ ...AGENT, model: ["@definition"] });
		const childSession = session({ modelRoles: { empty: "", definition: "openai/gpt-4o" } });
		childSession.getActiveModelString = () => "anthropic/claude-sonnet-4-5";
		for (const model of ["@empty", "@unconfigured"]) {
			await expect(
				resolveEffectiveSubagentPolicy(request({ session: childSession, perCallModel: model })),
			).rejects.toThrow(/names no configured model role|has no modelRoles entry/);
		}
	});

	it("fails a per-call selector that matches no available model", async () => {
		mockDiscovery({ ...AGENT, model: ["@definition"] });
		const childSession = session({ models: [MODEL], modelRoles: { definition: "openai/gpt-4o" } });
		await expect(
			resolveEffectiveSubagentPolicy(request({ session: childSession, perCallModel: "openai/does-not-exist" })),
		).rejects.toBeInstanceOf(StructuredSubagentError);

		const policy = await resolveEffectiveSubagentPolicy(
			request({ session: childSession, perCallModel: "anthropic/claude-sonnet-4-5" }),
		);
		expect(policy.modelOverride).toEqual(["anthropic/claude-sonnet-4-5"]);
	});

	it("does not substitute the authenticated parent for an unauthenticated explicit model", async () => {
		mockDiscovery();
		const childSession = session({ availableModels: [MODEL, OPUS], modelRoles: { requested: "openai/gpt-4o" } });
		childSession.getActiveModelString = () => "anthropic/claude-sonnet-4-5";
		const run = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(result());
		await expect(
			runStructuredSubagent(request({ session: childSession, perCallModel: "openai/gpt-4o" })),
		).rejects.toThrow(/No available model matches/i);
		expect(run).not.toHaveBeenCalled();
		expect(artifactsDirsFromRegistry()).toEqual([]);
	});

	it("inherits the parent's active model for a host @default, not the configured default role", async () => {
		mockDiscovery({ ...AGENT, model: ["@definition"] });
		const childSession = session({
			modelRoles: { default: "openai/gpt-4o", definition: "anthropic/claude-opus-4-5" },
		});
		childSession.getActiveModelString = () => "anthropic/claude-sonnet-4-5:high";
		childSession.getModelString = () => "openai/gpt-4o";
		const policy = await resolveEffectiveSubagentPolicy(request({ session: childSession, model: "@default" }));
		expect(policy.modelOverride).toEqual(["anthropic/claude-sonnet-4-5:high"]);
		expect(policy.perCallModelGrants).toBeUndefined();
	});

	it("keeps explicit credentials separate from ordinary parent-auth fallback", async () => {
		mockDiscovery();
		const parent = "anthropic/claude-sonnet-4-5:high";
		const childSession = session({ modelRoles: { manual: "openai/gpt-4o,openai/gpt-4o-mini" } });
		childSession.getActiveModelString = () => parent;
		const dispatched: executorModule.ExecutorOptions[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			dispatched.push(options);
			return result();
		});
		for (const perCallModel of ["openai/gpt-4o", "@manual", undefined]) {
			await runStructuredSubagent(request({ session: childSession, perCallModel }));
		}
		expect(dispatched.map(options => options.modelOverride)).toEqual([
			["openai/gpt-4o"],
			["openai/gpt-4o", "openai/gpt-4o-mini"],
			[parent],
		]);
		expect(dispatched.map(options => options.parentActiveModelPattern)).toEqual([undefined, undefined, parent]);
		expect(dispatched.map(options => Boolean(options.perCallModelGrants))).toEqual([true, true, false]);
	});

	it.each(["max", "auto"])("preserves a literal :%s model ID when replacing inherited effort", async suffix => {
		mockDiscovery();
		const literal = buildModel({ ...MODEL_SPEC, id: `literal:${suffix}` });
		const childSession = session({ models: [literal] });
		childSession.getActiveModelString = () => `anthropic/${literal.id}`;
		const policy = await resolveEffectiveSubagentPolicy(request({ session: childSession, model: "@default:low" }));
		expect(policy.modelOverride).toEqual([`anthropic/${literal.id}:low`]);
		expect(policy.perCallModelGrants).toBeUndefined();
		const selected = resolveModelOverride(
			normalizeModelPatternList(policy.modelOverride),
			childSession.modelRegistry!,
			childSession.settings,
		);
		expect(selected.model?.id).toBe(literal.id);
		expect(selected.thinkingLevel).toBe(ThinkingLevel.Low);
	});

	it("falls through empty configured overrides to the agent frontmatter", async () => {
		mockDiscovery({ ...AGENT, model: ["@definition"] });
		for (const override of ["", "@empty"]) {
			const childSession = session({ modelRoles: { empty: "", definition: "openai/gpt-4o" } });
			cfgTaskAgentModelOverrides.override(childSession.settings, { worker: override });
			const policy = await resolveEffectiveSubagentPolicy(request({ session: childSession }));
			expect(policy.modelRole).toBe("definition");
			expect(policy.modelOverride).toEqual(["openai/gpt-4o"]);
		}
	});
});

describe("structured subagent dispatch", () => {
	it("forwards parent-authorized model agents and exempts a level-tagged one from effort hints and the parent's effort", async () => {
		mockDiscovery();
		const inheritedAgent: AgentDefinition = { ...AGENT, name: "m1", model: ["b/y:high"], thinkingLevel: Effort.High };
		const levelless: AgentDefinition = { ...AGENT, name: "m2", model: ["b/y"], thinkingLevel: "auto" };
		const parent = session({ sessionAgents: [inheritedAgent, levelless], thinkingLevel: ThinkingLevel.Low });
		const dispatched = captureDispatch();
		await settle({ session: parent, agent: "m1", effort: Effort.High });
		await settle({ session: parent, agent: "m2" });

		expect(dispatched[0]).toMatchObject({
			inheritedSessionAgents: [inheritedAgent, levelless],
			thinkingLevel: Effort.High,
		});
		expect(dispatched[0]?.effort).toBeUndefined();
		expect(dispatched[0]?.parentThinkingLevel).toBeUndefined();
		// A tag without a level picks only the model: the parent's effort still caps it.
		expect(dispatched[1]?.parentThinkingLevel).toBe(ThinkingLevel.Low);
	});

	it("pins a tagged agent to its model until an operator override or a spawn hook replaces it", async () => {
		mockDiscovery();
		const tagged: AgentDefinition = { ...AGENT, name: "m1", model: ["b/y"] };
		const dispatched = captureDispatch();
		const spawnTagged = (config: Config = {}, reroute?: string) => {
			const parent = session({ sessionAgents: [tagged], config });
			if (reroute) parent.emitBeforeSubagentSpawn = async () => ({ model: reroute });
			return settle({ session: parent, agent: "m1" });
		};

		await spawnTagged();
		await spawnTagged({ "task.agentModelOverrides": { m1: GPT } });
		await spawnTagged({}, GPT);
		await settle();

		expect(dispatched.map(options => options.pinnedModel)).toEqual([true, false, false, false]);
	});

	it("holds the parent on an inline child until it settles, but not on a detached one", async () => {
		mockDiscovery();
		const awaits = AgentRegistry.global().awaits;
		const heldDuringRun: boolean[] = [];
		const childIds: string[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			childIds.push(options.id);
			heldDuringRun.push(awaits.blocksOn("Main", options.id, Date.now()));
			return result();
		});

		await settle({ detached: false });
		await settle({ detached: true });

		expect(heldDuringRun).toEqual([true, false]);
		expect(awaits.blocksOn("Main", childIds[0]!, 0)).toBe(false);
	});

	it("normalizes a lone step without stepping, steps several, and keeps spawn handles out of the HUD", async () => {
		mockDiscovery();
		const dispatched = captureDispatch();
		await settle({ steps: ["# Target\r\nsrc/a.ts\n"], identity: { id: "AuthLoader", label: "AuthLoader" } });
		await settle({ steps: ["Add the parser.", "Wire it in."] });
		await settle({ invocationKind: "eval", identity: { label: "Refactor the auth flow" } });

		expect(dispatched[0]).toMatchObject({ task: "# Target\nsrc/a.ts", id: "AuthLoader" });
		expect(dispatched[0]?.steps).toBeUndefined();
		expect(dispatched[0]?.description).toBeUndefined();
		expect(dispatched[1]?.steps).toHaveLength(2);
		expect(dispatched[2]?.description).toBe("Refactor the auth flow");
	});

	it("reuses a cached output manager across concurrent allocations and sanitizes artifact ids", async () => {
		mockDiscovery();
		const sharedSession = session();
		const dispatched = captureDispatch();
		const run = () => settle({ session: sharedSession, identity: { label: "../../Worker" } });
		await Promise.all([run(), run()]);
		expect(dispatched.map(options => options.id).sort()).toEqual(["Worker", "Worker-2"]);
	});

	it("rejects an invalid caller schema before executor dispatch in both modes", async () => {
		mockDiscovery();
		const dispatch = vi.spyOn(executorModule, "runSubprocess");
		await expect(runStructuredSubagent(request({ outputSchema: false, schemaMode: "permissive" }))).rejects.toThrow(
			"Invalid caller output schema: boolean false schema rejects all outputs",
		);
		await expect(runStructuredSubagent(request({ outputSchema: false, schemaMode: "strict" }))).rejects.toThrow(
			"Invalid strict caller output schema: boolean false schema rejects all outputs",
		);
		expect(dispatch).not.toHaveBeenCalled();
	});

	it("lets before_subagent_spawn reroute a dispatch keeping its role, or block it before leasing", async () => {
		mockDiscovery({ ...AGENT, model: ["@definition"] });
		const OPUS = "anthropic/claude-opus-4-5";
		const childSession = session({ config: { modelRoles: { definition: OPUS } } });
		const events: BeforeSubagentSpawnEvent[] = [];
		childSession.emitBeforeSubagentSpawn = async event => {
			events.push(event);
			return events.length === 1 ? { model: GPT, note: "pool test" } : { block: true, reason: "pool exhausted" };
		};
		const dispatched = captureDispatch();

		// Frontend preflight is side-effect free: stateful routers must not advance.
		await resolveEffectiveSubagentPolicy(request({ session: childSession }));
		expect(events).toEqual([]);

		await runStructuredSubagent(request({ session: childSession }));
		expect(dispatched[0]).toMatchObject({ modelOverride: [GPT], modelRole: "definition", modelRoute: "pool test" });
		expect(events[0]).toEqual({
			type: "before_subagent_spawn",
			agent: "worker",
			invocationKind: "task",
			modelRole: "definition",
			patterns: [OPUS],
		});

		for (const index of [undefined, 2]) {
			const blocked = request({
				session: childSession,
				parentToolCallId: "call_task",
				index,
				identity: { label: "Cheap" },
			});
			const error = await runStructuredSubagent(blocked).catch((cause: unknown) => cause);
			expect(error).toBeInstanceOf(StructuredSubagentError);
			expect(error).toMatchObject({ kind: "preflight", message: "pool exhausted" });
		}
		expect(
			events
				.slice(1)
				.map(({ spawnKey, parentToolCallId, itemIndex }) => ({ spawnKey, parentToolCallId, itemIndex })),
		).toEqual([
			{ spawnKey: "Cheap", parentToolCallId: "call_task", itemIndex: 0 },
			{ spawnKey: "Cheap", parentToolCallId: "call_task", itemIndex: 2 },
		]);
		expect(dispatched).toHaveLength(1);
		expect(artifactsDirsFromRegistry()).toEqual([]);
	});

	it("suppresses plan capability sources while preserving non-plan propagation", async () => {
		mockDiscovery();
		const mcpManager = {};
		const extensionPaths = ["/plugins/example.ts"];
		const preparedExtensions = [
			{ path: extensionPaths[0], resolvedPath: extensionPaths[0], factory: () => {}, error: null },
		];
		const customToolPaths = [{ path: "/tools/example.ts", source: "project" }];
		const sources = { mcpManager, extensionPaths, customToolPaths };
		let explicitRoot = "/plugins/explicit";
		const extensionRoots = () => ({
			explicit: [explicitRoot],
			mode: "explicit-only" as const,
			configured: ["/plugins/configured"],
			configuredLevel: "project" as const,
		});
		const getApiKey = async () => "exact-account-key";
		const options = captureDispatch();
		for (const runSession of [
			Object.assign(session({ planMode: true }), sources),
			Object.assign(session(), sources, { preparedExtensions, effectiveExtensionRoots: extensionRoots }),
			Object.assign(session(), { enableMCP: false }),
			Object.assign(session(), sources, { restrictToolNames: true, getApiKey }),
		]) {
			await settle({ session: runSession });
		}

		const suppressed = {
			enableMCP: false,
			restrictToolNames: true,
			preloadedExtensionPaths: [],
			preloadedCustomToolPaths: [],
		};
		expect(options[0]).toMatchObject(suppressed);
		expect(options[1]).toMatchObject({
			enableMCP: true,
			restrictToolNames: false,
			mcpManager,
			preloadedExtensionPaths: extensionPaths,
			preloadedPreparedExtensions: preparedExtensions,
			preloadedCustomToolPaths: customToolPaths,
		});
		expect(options[1]?.extensionRoots?.()).toEqual(extensionRoots());
		explicitRoot = "/plugins/explicit-after-spawn";
		expect(options[1]?.extensionRoots?.().explicit).toEqual([explicitRoot]);
		expect(options[2]).toMatchObject({ enableMCP: false });
		expect(options[3]).toMatchObject({ ...suppressed, getApiKey });
		for (const index of [0, 2, 3]) expect(options[index]?.mcpManager).toBeUndefined();
	});

	it("forwards a restricted parent's extension-tool opt-in to its children (#20291)", async () => {
		mockDiscovery();
		const preparedExtensions = [{ path: "<inline-0>", resolvedPath: "<inline-0>", factory: () => {}, error: null }];
		const options = captureDispatch();
		for (const runSession of [
			Object.assign(session(), { preparedExtensions, restrictToolNames: true, allowRestrictedExtensionTools: true }),
			Object.assign(session(), { preparedExtensions, restrictToolNames: true }),
		]) {
			await settle({ session: runSession });
		}

		expect(options[0]).toMatchObject({
			restrictToolNames: true,
			allowRestrictedExtensionTools: true,
			preloadedPreparedExtensions: preparedExtensions,
		});
		expect(options[1]?.allowRestrictedExtensionTools).toBeFalsy();
	});

	it("keeps nothing of the spawning session alive in what a parked child retains", async () => {
		// A parked child keeps its spawn options (its revive capture) while revivable. Nothing in them may
		// hold the spawning session: a lead whose lanes spawn reviewers would keep every finished lane alive.
		mockDiscovery();
		const roots = { explicit: [], mode: "merge" as const, configured: [], configuredLevel: "user" as const };
		const extensionRoots = () => roots;
		// createAgentSession gives every tool session its own protocol options; the fallback built from a
		// bare test session would close over that session.
		const localProtocolOptions = { getArtifactsDir: () => null, getSessionId: () => null };
		const parameters = { type: "object", properties: {} };
		const descriptor = {
			name: "review_echo",
			description: "Echo a review note.",
			parameters,
			language: "python" as const,
		};
		// What the executor carries past the run; these four end with it.
		const runScoped = new Set(["onProgress", "onToolResult", "onCleanupDeferred", "signal"]);
		const kept: Array<Partial<executorModule.ExecutorOptions>> = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async executorOptions => {
			kept.push(Object.fromEntries(Object.entries(executorOptions).filter(([key]) => !runScoped.has(key))));
			return result();
		});
		const spawners: WeakRef<ToolSession>[] = [];
		for (let i = 0; i < 3; i++) {
			const parent = session();
			cfgEvalToolsEnabled.set(parent.settings, true);
			Object.assign(parent, { effectiveExtensionRoots: extensionRoots, localProtocolOptions });
			spawners.push(new WeakRef(parent));
			await settle({ session: parent, customTools: createEvalCustomTools(parent, [descriptor]) });
		}
		// The spy's call log holds each run's whole options; keep only `kept`.
		vi.restoreAllMocks();

		// A leak pins every spawner; the conservative stack scan may pin the last one dropped (see liveAfterGc).
		expect(await liveAfterGc(spawners)).toBeLessThanOrEqual(1);
		expect(kept).toHaveLength(3);
		for (const options of kept) {
			expect(options.extensionRoots?.()).toBe(roots);
			expect(options.customTools?.map(tool => tool.name)).toEqual(["review_echo"]);
		}
		// With its spawner gone, the child's kernel-defined tool reports itself unavailable.
		const outcome = await kept[0]!.customTools![0]!.execute("call-1", {}, undefined, undefined as never, undefined);
		expect(outcome.content).toEqual([
			{
				type: "text",
				text: expect.stringContaining('The session whose python kernel defined "review_echo" has ended.'),
			},
		]);
	});

	it("starts a level-tagged agent at its tagged effort and other agents at the requested effort", async () => {
		const model = buildModel({
			id: "effort-target",
			name: "Effort Target",
			api: "openai-responses",
			provider: "mock",
			baseUrl: "https://example.com",
			reasoning: true,
			thinking: { mode: "budget", efforts: [Effort.Low, Effort.Medium, Effort.High] },
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 1024,
		});
		const selector = `${model.provider}/${model.id}`;
		mockDiscovery({ ...AGENT, model: [selector], thinkingLevel: Effort.High });
		const tagged: AgentDefinition = { ...AGENT, name: "m1", model: [`${selector}:high`], thinkingLevel: Effort.High };
		const untagged: AgentDefinition = { ...AGENT, name: "m2", model: [selector], thinkingLevel: Effort.Medium };
		const settings = Settings.isolated({ "task.isolation.enabled": false });
		// The fixture registry serves the model with credentials: the executor resolves auth before creating the child.
		const parent = Object.assign(session({ settings, sessionAgents: [tagged, untagged], models: [model] }), {
			getApiKey: async () => "test-key",
		});
		const create = vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async () => {
			const listeners: Array<(event: AgentSessionEvent) => void> = [];
			const child = {
				...createSessionDefaults(),
				state: { messages: [] },
				agent: { state: { systemPrompt: ["test"] } },
				sessionManager: { appendSessionInit: () => {} },
				getActiveToolNames: () => ["read", "yield"],
				getEnabledToolNames: () => ["read", "yield"],
				subscribe: (listener: (event: AgentSessionEvent) => void) => {
					listeners.push(listener);
					return () => {};
				},
				prompt: async () => {
					for (const listener of listeners) {
						listener({
							type: "tool_execution_end",
							toolCallId: "yield",
							toolName: "yield",
							result: { content: [], details: { status: "success", data: { agent: true } } },
							isError: false,
						});
					}
					return true;
				},
			} as unknown as AgentSession;
			return {
				session: child,
				extensionsResult: {} as unknown as LoadExtensionsResult,
				setToolUIContext: () => {},
				eventBus: new EventBus(),
			};
		});

		for (const agent of ["m1", "m2", "worker"]) {
			await runStructuredSubagent(request({ session: parent, agent, effort: Effort.Low }));
		}

		expect(create.mock.calls.map(([options]) => options?.thinkingLevel)).toEqual([
			Effort.High,
			Effort.Low,
			Effort.Low,
		]);
		expect(create.mock.calls[0]?.[0]?.thinkingLevelCeiling).toBeUndefined();
	});

	it("propagates a custom thinking-suffixed role alias through policy, dispatch, and settlement", async () => {
		const customAgent = { ...AGENT, model: ["@reviewer:high"] };
		mockDiscovery(customAgent);
		const childSession = session({ modelRoles: { reviewer: "anthropic/claude-sonnet-4-5" } });
		const dispatched: executorModule.ExecutorOptions[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			dispatched.push(options);
			return { ...result(), modelRole: options.modelRole };
		});

		const settled = await runStructuredSubagent(
			request({ session: childSession, agent: "worker", retainArtifacts: true }),
		);

		expect(settled.policy.modelRole).toBe("reviewer");
		expect(settled.policy.modelOverride).toEqual(["anthropic/claude-sonnet-4-5:high"]);
		expect(dispatched[0]?.modelRole).toBe("reviewer");
		expect(dispatched[0]?.modelOverride).toEqual(["anthropic/claude-sonnet-4-5:high"]);
		expect(settled.result.modelRole).toBe("reviewer");
		await fs.rm(settled.artifactsDir, { recursive: true, force: true });
	});

	it("carries borrowed parent effort into implicit task and bare default dispatches", async () => {
		mockDiscovery({ ...AGENT, model: ["@task"], thinkingLevel: "auto" });
		const childSession = session({ modelRoles: { task: "" } });
		cfgTaskRoutingProfiles.override(childSession.settings, {});
		childSession.getActiveModelString = () => "anthropic/claude-sonnet-4-5:high";
		const dispatched: executorModule.ExecutorOptions[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			dispatched.push(options);
			return result();
		});

		for (const model of [undefined, "@default"] as const) {
			await runStructuredSubagent(request({ session: childSession, model }));
			expect(dispatched.at(-1)).toMatchObject({
				modelOverride: ["anthropic/claude-sonnet-4-5:high"],
				modelPatternSources: [{ pattern: "anthropic/claude-sonnet-4-5:high", inheritsLiveThinkingLevel: true }],
				thinkingLevel: "auto",
			});
		}

		await runStructuredSubagent(request({ session: childSession, model: "@default:low" }));
		expect(dispatched.at(-1)?.modelOverride).toEqual(["anthropic/claude-sonnet-4-5:low"]);
		expect(dispatched.at(-1)?.modelPatternSources?.[0]?.inheritsLiveThinkingLevel).not.toBe(true);
	});

	it("lets before_subagent_spawn replace a model without dropping the selected role", async () => {
		mockDiscovery({ ...AGENT, model: ["@definition"] });
		const childSession = session({
			modelRoles: {
				investigation: "anthropic/claude-sonnet-4-5,anthropic/claude-opus-4-5",
				definition: "openai/gpt-4o",
			},
		});
		cfgRetryModelFallback.override(childSession.settings, true);
		const events: BeforeSubagentSpawnEvent[] = [];
		childSession.emitBeforeSubagentSpawn = async event => {
			events.push(event);
			return { model: "anthropic/claude-opus-4-5", note: "pool test" };
		};
		const dispatched: executorModule.ExecutorOptions[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			dispatched.push(options);
			return result();
		});
		// Stateful extension routers advance only on dispatch, never on frontend preflight.
		await resolveEffectiveSubagentPolicy(request({ session: childSession }));
		expect(events).toEqual([]);
		const settled = await runStructuredSubagent(request({ session: childSession, retainArtifacts: true }));
		expect(dispatched[0]).toMatchObject({
			modelOverride: ["anthropic/claude-opus-4-5"],
			modelRole: "definition",
			modelRoute: "pool test",
		});
		expect(events).toEqual([
			{
				type: "before_subagent_spawn",
				agent: "worker",
				invocationKind: "task",
				modelRole: "definition",
				patterns: ["openai/gpt-4o"],
				spawnKey: undefined,
			},
		]);
		await fs.rm(settled.artifactsDir, { recursive: true, force: true });
	});

	it.each([
		[
			"refuses",
			"anthropic/claude-opus-4-5",
			"from a before_subagent_spawn extension handler refused by modelPolicy",
			0,
		],
		["runs", "openai/gpt-4o", "session creation reached", 1],
	] as const)(
		"%s a top-level spawn's hook model as the enforcing model policy decides",
		async (_verdict, model, stderr, created) => {
			mockDiscovery();
			const parent = session({
				config: { "modelPolicy.models": { "openai/gpt-4o": [] }, "modelPolicy.mode": "enforce" },
			});
			parent.emitBeforeSubagentSpawn = async () => ({ model });
			const create = vi
				.spyOn(sdkModule, "createAgentSession")
				.mockRejectedValue(new Error("session creation reached"));
			const settled = await settle({ session: parent });
			expect(settled.result.exitCode).toBe(1);
			expect(settled.result.stderr).toContain(stderr);
			expect(settled.result.selectionTier).toBe("spawn-hook");
			expect(create).toHaveBeenCalledTimes(created);
		},
	);

	it.each([
		["@default", "inherit-parent", 1],
		[["@default", "anthropic/claude-opus-4-5"], "spawn-hook", 0],
	] as const)("treats a spawn hook's %j as %s under an enforcing model policy", async (model, tier, created) => {
		mockDiscovery();
		const parent = session({
			config: { "modelPolicy.models": { "openai/gpt-4o": [] }, "modelPolicy.mode": "enforce" },
		});
		parent.emitBeforeSubagentSpawn = async () => ({ model: typeof model === "string" ? model : [...model] });
		const create = vi.spyOn(sdkModule, "createAgentSession").mockRejectedValue(new Error("session creation reached"));
		const settled = await settle({ session: parent });
		expect(settled.result.selectionTier).toBe(tier);
		expect(create).toHaveBeenCalledTimes(created);
	});

	it("keeps the configured tier when a spawn hook names no usable model", async () => {
		mockDiscovery({ ...AGENT, model: ["openai/gpt-4o"] });
		const parent = session();
		parent.emitBeforeSubagentSpawn = async () => ({ model: [] });
		const dispatched = captureDispatch();
		await settle({ session: parent });
		expect(dispatched[0]).toMatchObject({ modelOverride: ["openai/gpt-4o"], selectionTier: "agent-frontmatter" });
	});
});

describe("structured subagent artifacts and results", () => {
	// PR #10625 review: a failed run stays interrogable via agent://<id> when it yielded schema-valid
	// data (even past its runtime limit) or ran detached; other failed handles are cleaned.
	it.each<[string, Partial<SingleResult>, Request, boolean]>([
		["retains a successful run", {}, {}, true],
		[
			"retains a failed run that yielded schema-valid output",
			{
				exitCode: 1,
				structuredOutput: { source: "agent", mode: "permissive", status: "valid", data: { ok: true } },
			},
			{},
			true,
		],
		["retains a failed detached run without valid output", { exitCode: 1 }, { detached: true }, true],
		["cleans a failed nonisolated eval handle", { exitCode: 1 }, { invocationKind: "eval" }, false],
	])("leases temporary artifacts for agent URLs and %s", async (_name, patch, overrides, retained) => {
		mockDiscovery();
		let existedDuringRun = false;
		let artifactsDir = "";
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			artifactsDir = options.artifactsDir ?? "";
			existedDuringRun = (await fs.stat(artifactsDir)).isDirectory();
			return { ...result(), error: patch.exitCode ? "agent failed" : undefined, ...patch };
		});

		const settled = await settle(overrides);

		expect(existedDuringRun).toBe(true);
		expect(settled).toMatchObject({ artifactsDir, temporaryArtifacts: true });
		expect(path.basename(artifactsDir)).toMatch(/^omp-(task|eval-agent)-/);
		expect(settled.result.structuredOutput).toMatchObject({ source: "agent", mode: "permissive" });
		if (retained) {
			expect(artifactsDirsFromRegistry()).toContain(artifactsDir);
			await expect(fs.stat(artifactsDir)).resolves.toBeDefined();
		} else {
			expect(artifactsDirsFromRegistry()).toEqual([]);
			await expect(fs.stat(artifactsDir)).rejects.toThrow();
		}
		if (!patch.exitCode) expect(settled.result.structuredOutput?.data).toEqual({ ok: true });
	});

	it("keeps a parked agent's transcript in a temporary lease until its lifecycle releases it", async () => {
		// `--no-session` runs lease a temp dir that also holds the child's transcript. The async job's
		// cleanup used to delete it once the result was delivered, so a message to the parked agent
		// failed to revive it (ENOENT on `<id>.jsonl`).
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		try {
			mockDiscovery();
			let transcript = "";
			vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
				// What the executor does for a kept-alive child: transcript in the lease, then lifecycle adoption.
				transcript = path.join(options.artifactsDir!, `${options.id}.jsonl`);
				await Bun.write(transcript, "{}\n");
				const ref = AgentRegistry.global().register({
					id: options.id,
					displayName: "worker",
					kind: "sub",
					session: null,
					sessionFile: transcript,
					status: "parked",
				});
				AgentLifecycleManager.global().adopt(options.id, { idleTtlMs: 0, onRelease: options.onRelease }, ref);
				return { ...result(), id: options.id };
			});
			const retained: Array<() => Promise<void>> = [];

			const settled = await settle({ detached: true, onArtifactsRetained: cleanup => retained.push(cleanup) });
			expect(retained).toHaveLength(1);
			await retained[0]!();

			expect(await Bun.file(transcript).exists()).toBe(true);
			expect(artifactsDirsFromRegistry()).toContain(settled.artifactsDir);
			expect(await AgentLifecycleManager.global().release(settled.result.id)).toBe(true);
			await expect(fs.stat(settled.artifactsDir)).rejects.toThrow();
			expect(artifactsDirsFromRegistry()).toEqual([]);
		} finally {
			await AgentLifecycleManager.global().dispose();
			AgentRegistry.resetGlobalForTests();
		}
	});

	it("reports a run that failed before yielding as unavailable, not schema-invalid", async () => {
		// Production 2026-09-21: a stream that died mid-prose was delivered as "schema invalid" with its
		// half-streamed text as payload. Nothing was validated: status is "unavailable", the error is the
		// provider's, and the partial prose is not presented as data.
		mockDiscovery();
		const error = "Anthropic stream envelope error: stream ended before message_stop";
		captureDispatch({ exitCode: 1, output: "I'll systematically investigate the codebase", stderr: error, error });

		const settled = await settle({ retainArtifacts: false });

		expect(settled.result.structuredOutput).toEqual({
			source: "agent",
			mode: "permissive",
			status: "unavailable",
			error,
		});
	});

	it("does not return unavailable structured metadata without an effective schema", async () => {
		mockDiscovery({ ...AGENT, output: undefined });
		captureDispatch({ structuredOutput: { source: "none", mode: "permissive", status: "unavailable" } });
		expect((await settle()).result).not.toHaveProperty("structuredOutput");
	});

	it("unregisters and removes a temporary lease when output ID allocation or plan loading fails", async () => {
		mockDiscovery();
		const remove = vi.spyOn(fs, "rm");
		const expectLeaseRemoved = async (run: Promise<unknown>, message: string) => {
			remove.mockClear();
			await expect(run).rejects.toThrow(`Subagent execution failed: ${message}`);
			const artifactsDir = remove.mock.calls[0]?.[0];
			expect(typeof artifactsDir).toBe("string");
			expect(artifactsDirsFromRegistry()).toEqual([]);
			await expect(fs.stat(artifactsDir as string)).rejects.toThrow();
		};

		const failingSession = session();
		failingSession.agentOutputManager = {
			allocate: async () => {
				throw new Error("allocate failed");
			},
		} as unknown as ToolSession["agentOutputManager"];
		await expectLeaseRemoved(runStructuredSubagent(request({ session: failingSession })), "allocate failed");

		vi.spyOn(planHandoff, "loadOverallPlanReference").mockRejectedValue(new Error("plan unavailable"));
		await expectLeaseRemoved(runStructuredSubagent(request()), "plan unavailable");
	});

	it("persists nested patch text in the recovery hint, or names why it could not", async () => {
		using dir = TempDir.createSync("omp-structured-subagent-");
		const nestedPatches = [{ relativePath: "sub/nested", patch: "diff --git a/file b/file\n" }];
		const completed = {
			...result(),
			patchPath: "/recovery/Worker.patch",
			branchName: "omp/task/Worker",
			nestedPatches,
		};

		const hint = await buildStructuredSubagentRecoveryHint(completed, dir.join("ok"));
		const nestedPath = dir.join("ok", "Worker.nested-0-sub_nested.patch");

		expect(hint).toContain("Captured patch preserved at /recovery/Worker.patch.");
		expect(hint).toContain(`Captured nested patch preserved at ${nestedPath}.`);
		expect(hint).toContain("Captured branch preserved as omp/task/Worker.");
		expect(await Bun.file(nestedPath).text()).toBe("diff --git a/file b/file\n");

		// `Bun.write` creates missing parents; a regular file in place of the directory makes it fail.
		await Bun.write(dir.join("file"), "");
		const failed = await buildStructuredSubagentRecoveryHint({ ...result(), nestedPatches }, dir.join("file"));
		expect(failed).toMatch(/Nested patches could not be written: .*(ENOTDIR|EEXIST)/);
		expect(failed).not.toContain("Captured nested patch preserved");
	});

	it("cleans ephemeral artifacts when isolation setup fails without recovery", async () => {
		mockDiscovery();
		vi.spyOn(isolationRunner, "prepareIsolationContext").mockRejectedValue(new Error("not a repository"));
		await expect(runStructuredSubagent(request(isolated()))).rejects.toThrow(
			"Isolated subagent execution could not be prepared: not a repository",
		);
		expect(artifactsDirsFromRegistry()).toEqual([]);
	});

	it("names the preserved branch when nested persistence fails after a branch commit", async () => {
		mockDiscovery();
		mockIsolatedRun({
			branchName: "omp/task/Worker",
			branchBaseSha: "base",
			nestedPatches: [{ relativePath: "inner", patch: "diff --git a/b.txt b/b.txt\n" }],
			error: "Nested patch capture failed: ENOSPC. Isolation workspace retained at /wt/abc.",
		});
		expect((await settle(isolated())).mergeSummary).toContain("omp/task/Worker");
	});

	it.each<[string, Partial<SingleResult>, Config, RegExp]>([
		["a failed run for recovery", { exitCode: 1, error: "agent failed" }, {}, /^$/],
		[
			"a successful task run when auto-apply is disabled",
			{},
			{ "task.isolation.apply": false },
			/\/recovery\/Worker\.patch/,
		],
	])("retains isolated artifacts of %s", async (_name, patch, config, summary) => {
		mockDiscovery();
		const artifactsDir = mockIsolatedRun({ patchPath: "/recovery/Worker.patch", ...patch });
		const merge = vi.spyOn(isolationRunner, "mergeIsolatedChanges");

		const settled = await settle(isolated(config));

		expect(merge).not.toHaveBeenCalled();
		expect(settled.changesApplied).toBeNull();
		expect(settled.mergeSummary).toMatch(summary);
		expect(artifactsDirsFromRegistry()).toContain(settled.artifactsDir);
		await expect(fs.stat(artifactsDir() ?? "")).resolves.toBeDefined();
	});
});

describe("per-call model preflight", () => {
	const target = createMockModel({ id: "target" });
	const painter = { ...createMockModel({ id: "painter" }), kind: "image" as const };
	interface PerCallCase {
		config?: Config;
		agent?: AgentDefinition;
		sessionAgents?: AgentDefinition[];
		/** Registry has no available models yet. */
		cold?: boolean;
		/** Background model discovery is still running. */
		refreshing?: boolean;
		call: Request;
	}
	function perCallSession({ config, sessionAgents = [], cold, refreshing }: Omit<PerCallCase, "call">): ToolSession {
		return Object.assign(session({ config: { "modelPolicy.select": "on", ...config }, sessionAgents }), {
			getActiveModelString: () => "mock/parent",
			modelRegistry: {
				getAll: () => [target, painter],
				getAvailable: (kind?: string) => (cold ? [] : kind === "chat" ? [target] : [target, painter]),
				awaitBackgroundRefresh: async () => {},
				isBackgroundRefreshPending: () => refreshing === true,
			},
		});
	}
	/** A warm per-call session whose settings are exactly `config` on top of the session defaults. */
	const policySession = (config: Config) => perCallSession({ config });
	const resolvePerCall = ({ agent, call, ...rest }: PerCallCase) => {
		mockDiscovery(agent);
		return resolveEffectiveSubagentPolicy(request({ session: perCallSession(rest), ...call }));
	};
	const OWN = { ...AGENT, model: ["mock/agent-own"] };
	const REVIEW = { modelRoles: { review: "mock/target" } };
	const TAGGED: AgentDefinition = { ...AGENT, name: "m1", model: ["mock/target:high"], thinkingLevel: Effort.High };
	/** A call requesting `perCallModel`; `mock/target` is an approved review role unless `extra.config` replaces it. */
	const pick = (perCallModel: string | string[], extra: Partial<PerCallCase> = {}): PerCallCase => ({
		config: REVIEW,
		...extra,
		call: { perCallModel, ...extra.call },
	});
	const mode = (select: string) => ({ ...REVIEW, "modelPolicy.select": select });
	const ROUTED = { modelOverride: ["mock/target:high"], parentActiveModelPattern: undefined };
	const deferred = (model: string) => ({ modelOverride: [model], perCallModelGrants: expect.anything() });
	const LOW = { modelOverride: ["mock/target:low"] };
	const discoveredM1 = { ...AGENT, name: "m1", source: "project" as const, thinkingLevel: Effort.High };
	const untaggedM1 = { ...AGENT, name: "m1", model: ["mock/target"], thinkingLevel: "auto" as const };

	it.each<[string, PerCallCase, object]>([
		["routes an approved model above the agent's own (on, task)", pick("mock/target:high", { agent: OWN }), ROUTED],
		[
			"routes an approved model above the agent's own (eval, eval)",
			pick("mock/target:high", { agent: OWN, config: mode("eval"), call: { invocationKind: "eval" } }),
			ROUTED,
		],
		[
			"defers an unloaded model while discovery runs",
			pick("mock/missing", { refreshing: true }),
			deferred("mock/missing"),
		],
		[
			"defers approval while the registry is cold",
			pick("mock/target", { cold: true, config: {} }),
			deferred("mock/target"),
		],
		[
			"leaves calls without model on their configured routing",
			{ agent: OWN, call: {} },
			{ modelOverride: ["mock/agent-own"], perCallModelGrants: undefined, parentActiveModelPattern: "mock/parent" },
		],
		[
			"routes an untagged mention through its own grant",
			pick("mock/target:low", { sessionAgents: [untaggedM1], config: {}, call: { agent: "m1" } }),
			LOW,
		],
		[
			"treats a discovered agent's frontmatter level as its own, not a user tag",
			pick("mock/target:low", { agent: discoveredM1, sessionAgents: [TAGGED], call: { agent: "m1" } }),
			LOW,
		],
	])("%s", async (_name, perCallCase, expected) => {
		expect(await resolvePerCall(perCallCase)).toMatchObject(expected);
	});

	// `off` refuses every kind and `eval` refuses task calls; `@smol` is invalid on purpose: the disabled
	// gate is reported first, so a caller is never told to fix a selector it may not send.
	it.each<[string, PerCallCase, RegExp]>([
		[
			"eval calls under off",
			pick("@smol", { config: mode("off"), call: { invocationKind: "eval" } }),
			/modelPolicy\.select: off/,
		],
		["task calls under eval", pick("@smol", { config: mode("eval") }), /modelPolicy\.select: eval/],
		["an unconfigured role", pick("@smol"), /has no modelRoles entry/],
		["an unknown role", pick("@nonexistent"), /names no configured model role/],
		["a legacy default alias", pick("pi/default"), /invalid `model`/],
		// Shaped like provider/model-id, but names the configured custom role `review`.
		["a legacy alias of a custom role", pick("pi/review"), /invalid `model`/],
		[
			"@default",
			pick("@default:high", { config: { modelRoles: { default: "mock/target" } } }),
			/not a per-call selector/,
		],
		["a non-chat role", pick("@image", { config: { modelRoles: { image: "mock/painter" } } }), /non-chat role/],
		["a glob", pick("mock/*"), /invalid `model`/],
		["a bare id", pick("target"), /invalid `model`/],
		["a comma list", pick("mock/target,mock/other"), /invalid `model`/],
		["an empty list", pick([]), /invalid `model`/],
		["an unavailable model", pick("mock/missing"), /No available model matches/],
		["only unavailable candidates", pick(["mock/missing", "mock/gone"]), /any `model` candidate/],
		["a non-chat model", pick("mock/painter"), /image model; a subagent needs a chat model/],
		["a non-chat model while discovery is running", pick("mock/painter", { refreshing: true }), /image model/],
		["an unapproved model", pick("mock/target", { config: { modelRoles: {} } }), /not approved/],
		[
			"an unapproved candidate in a list",
			pick(["mock/missing", "mock/target"], { config: { modelRoles: {} } }),
			/not approved/,
		],
		[
			"a role whose value only aliases an unconfigured role",
			pick("@review", { config: { modelRoles: { review: "@smol" } } }),
			/No available approved model matches/,
		],
		[
			"a model for an agent with an override",
			pick("mock/target", { config: { ...REVIEW, "task.agentModelOverrides": { worker: "mock/target" } } }),
			/conflicts with task\.agentModelOverrides/,
		],
		[
			"a model for a level-tagged agent, even its own selector",
			pick("mock/target:high", {
				sessionAgents: [TAGGED],
				call: { agent: "m1" },
			}),
			/agent "m1"[\s\S]*Omit model/,
		],
	])("rejects %s", async (_name, perCallCase, message) => {
		const error = await resolvePerCall(perCallCase).catch((cause: unknown) => cause);
		expect(error).toBeInstanceOf(StructuredSubagentError);
		expect(error).toMatchObject({ kind: "preflight", message: expect.stringMatching(message) });
	});

	it.each(["SDK overlay", "nested subagent"])("reloads removed on-disk role grants through an %s", async kind => {
		const taskConfig = 'modelPolicy:\n  select: "on"\ntask:\n  isolation:\n    enabled: false\n';
		await using live = await liveSettings(`${taskConfig}modelRoles:\n  review: mock/target\n`);
		const child = executorModule.createSubagentSettings(live.settings, {
			modelRoles: { ...live.settings.getModelRoles(), advisor: "mock/other" },
		});
		const settings =
			kind === "SDK overlay" ? live.settings.overlay({}) : executorModule.createSubagentSettings(child);
		const liveSession = Object.assign(perCallSession({}), { cwd: live.projectDir, settings });
		const call = request({ session: liveSession, perCallModel: "mock/target:high" });
		mockDiscovery();

		expect((await resolveEffectiveSubagentPolicy(call)).modelOverride).toEqual(["mock/target:high"]);
		await Bun.write(live.configPath, taskConfig);
		await expect(resolveEffectiveSubagentPolicy(call)).rejects.toThrow(
			'Per-call model mock/target is not approved for agent "worker"',
		);
	});

	// With `modelPolicy.models` set, the policy alone admits a pick and the menu lists only guided in-policy roles.
	it.each([
		{ models: {}, admitted: true },
		{ models: { "mock/target": [] }, admitted: true },
		{ models: { "mock/other": [] }, admitted: false },
		{ models: { "mock/TARGET": [] }, admitted: false },
	])("advertises role selectors exactly when preflight admits $models", async ({ models, admitted }) => {
		mockDiscovery();
		const liveSession = policySession({
			"modelPolicy.select": "on",
			"modelPolicy.models": models,
			"modelPolicy.guide": { review: "Reviews diffs." },
			modelRoles: { review: "mock/target" },
		});
		const call = request({ session: liveSession, perCallModel: "@review" });
		if (admitted) expect((await resolveEffectiveSubagentPolicy(call)).modelOverride).toEqual(["mock/target"]);
		else await expect(resolveEffectiveSubagentPolicy(call)).rejects.toThrow(/No available approved model matches/);
		const advertisement = getPerCallModelAdvertisement(liveSession.settings, undefined, liveSession.modelRegistry);
		expect(advertisement.roles.some(({ role }) => role === "review")).toBe(admitted);
	});

	it.each([
		["a configured role", "@review", "mock/target:high", ["mock/target:high"]],
		["a role with its own level", "@review:low", "mock/target", ["mock/target:low"]],
		["a role with a fuzzy value", "@review", "target", ["mock/target"]],
	] as const)("expands %s through its configured value", async (_name, perCallModel, value, expected) => {
		mockDiscovery({ ...AGENT, model: ["mock/agent-own"] });
		const policy = await resolveEffectiveSubagentPolicy(
			request({
				session: policySession({ "modelPolicy.select": "on", modelRoles: { review: value } }),
				perCallModel,
			}),
		);
		expect(policy.modelOverride).toEqual([...expected]);
		// A single role request keeps its identity for the inherited retry chain and revival.
		expect(policy.modelRole).toBe("review");
		expect(policy.parentActiveModelPattern).toBeUndefined();
	});

	it("resolves a fuzzy role value against a registry built for a session without one", async () => {
		mockDiscovery({ ...AGENT, model: ["mock/agent-own"] });
		const authStorage = createInMemoryAuthStorage();
		const noRegistry = Object.assign(policySession({ modelRoles: { review: "target" } }), {
			modelRegistry: undefined,
			authStorage,
		});
		const call = request({ session: noRegistry, perCallModel: "@review" });
		// Fixture sessions spy their own registries; install the prototype stubs after building them.
		vi.spyOn(ModelRegistry.prototype, "refreshInBackground").mockImplementation(() => {});
		vi.spyOn(ModelRegistry.prototype, "awaitBackgroundRefresh").mockResolvedValue(undefined);
		vi.spyOn(ModelRegistry.prototype, "isBackgroundRefreshPending").mockReturnValue(false);
		vi.spyOn(ModelRegistry.prototype, "getAll").mockReturnValue([target, painter]);
		vi.spyOn(ModelRegistry.prototype, "getAvailable").mockImplementation(kind =>
			kind === "chat" ? [target] : [target, painter],
		);
		try {
			const policy = await resolveEffectiveSubagentPolicy(call);
			// The executor matches per-call patterns exactly, so the bare value must arrive resolved.
			expect(policy.modelOverride).toEqual(["mock/target"]);
			expect(policy.modelRegistry).toBeInstanceOf(ModelRegistry);
			expect(policy.modelRegistry?.authStorage).toBe(authStorage);
		} finally {
			authStorage.close();
		}
	});

	it("requires a literal best role entry instead of borrowing a configured quality role", async () => {
		mockDiscovery();
		const unconfigured = policySession({
			"modelPolicy.select": "on",
			modelRoles: { slow: "mock/target" },
		});
		for (const perCallModel of ["@best", "@best:low"]) {
			await expect(resolveEffectiveSubagentPolicy(request({ session: unconfigured, perCallModel }))).rejects.toThrow(
				/role "best".*has no modelRoles entry/,
			);
		}
		const configured = policySession({
			"modelPolicy.select": "on",
			modelRoles: { best: "mock/target", slow: "mock/missing" },
		});
		const policy = await resolveEffectiveSubagentPolicy(request({ session: configured, perCallModel: "@best" }));
		expect(policy.modelOverride).toEqual(["mock/target"]);
		expect(policy.modelRole).toBe("best");
	});

	it.each([
		{
			name: "in-policy model without a role grant",
			models: { "mock/target": [] },
			roles: {},
			selector: "mock/target",
		},
		{ name: "in-policy effort", models: { "mock/target": ["low"] }, roles: {}, selector: "mock/target:low" },
		{
			name: "out-of-policy model despite a role grant",
			models: { "mock/other": [] },
			roles: { slow: "mock/target" },
			selector: "mock/target",
			refused: true,
		},
		{ name: "case mismatch", models: { "mock/TARGET": [] }, roles: {}, selector: "mock/target", refused: true },
		{
			name: "effort outside the model's list",
			models: { "mock/target": ["low"] },
			roles: { slow: "mock/target" },
			selector: "mock/target:high",
			refused: true,
		},
		{
			name: "out-of-policy model in report mode",
			models: { "mock/other": [] },
			roles: {},
			selector: "mock/target",
			mode: "report",
		},
	])("lets modelPolicy alone decide approval: $name", async ({ models, roles, selector, refused, mode }) => {
		mockDiscovery();
		const preflight = resolveEffectiveSubagentPolicy(
			request({
				session: policySession({
					"modelPolicy.select": "on",
					"modelPolicy.models": models,
					...(mode ? { "modelPolicy.mode": mode } : {}),
					modelRoles: roles,
				}),
				perCallModel: selector,
			}),
		);
		if (refused) {
			await expect(preflight).rejects.toThrow(/refused by modelPolicy/);
		} else {
			await expect(preflight).resolves.toMatchObject({ modelOverride: [selector] });
		}
	});

	it("resolves role selectors against the operator's settings, not a subagent overlay", async () => {
		mockDiscovery();
		const base = policySession({ "modelPolicy.select": "on", modelRoles: { review: "mock/target" } });
		// An overlay (advisor frontmatter, a retry-role snapshot) injects a role the operator never configured.
		const overlaid = Object.assign(base, {
			settings: base.settings.overlay(
				{ modelRoles: { ...base.settings.getModelRoles(), sneaky: "mock/target" } },
				{ derived: true },
			),
		});
		await expect(
			resolveEffectiveSubagentPolicy(request({ session: overlaid, perCallModel: "@sneaky" })),
		).rejects.toThrow(/names no configured model role/);
	});

	it("honors a configured role from an SDK host overlay", async () => {
		mockDiscovery();
		const base = policySession({ "modelPolicy.select": "on" });
		base.settings = base.settings.overlay({ modelRoles: { review: "mock/target" } });
		const policy = await resolveEffectiveSubagentPolicy(request({ session: base, perCallModel: "@review" }));
		expect(policy.modelOverride).toEqual(["mock/target"]);
	});

	it.each(["populated", "absent"] as const)(
		"expands role values with %s usage preferences captured before discovery settles",
		async usage => {
			mockDiscovery();
			const first = createMockModel({ id: "worker-a" });
			const second = createMockModel({ id: "worker-b" });
			const usageOrder = ["mock/worker-a", "mock/worker-b"];
			let usageRecorded = usage === "populated";
			const storage = { getModelUsageOrder: () => (usageRecorded ? usageOrder : undefined) } as AgentStorage;
			const base = policySession({ "modelPolicy.select": "on" });
			base.settings = Settings.isolated(
				{ "modelPolicy.select": "on", modelRoles: { review: "worker" } },
				{ storage },
			);
			const refreshEntered = Promise.withResolvers<void>();
			const refresh = Promise.withResolvers<void>();
			Object.assign(base, {
				modelRegistry: {
					getAll: () => [first, second],
					getAvailable: () => [first, second],
					awaitBackgroundRefresh: () => {
						refreshEntered.resolve();
						return refresh.promise;
					},
				},
			});
			const pendingPolicy = resolveEffectiveSubagentPolicy(request({ session: base, perCallModel: "@review" }));
			await refreshEntered.promise;
			usageOrder.reverse();
			usageRecorded = true;
			refresh.resolve();
			const policy = await pendingPolicy;
			expect(policy.modelOverride).toEqual(["mock/worker-a"]);
			expect(policy.perCallModelGrants?.matchPreferences?.usageOrder).toEqual(
				usage === "populated" ? ["mock/worker-a", "mock/worker-b"] : undefined,
			);
		},
	);

	it("does not backfill absent spawn-time preferences after discovery settles", async () => {
		mockDiscovery();
		const first = createMockModel({ id: "worker-a" });
		const second = createMockModel({ id: "worker-b" });
		let usageOrder: string[] | undefined;
		const base = policySession({ "modelPolicy.select": "on" });
		base.settings = Settings.isolated(
			{ "modelPolicy.select": "on", modelRoles: { review: "worker" } },
			{ storage: { getModelUsageOrder: () => usageOrder } as AgentStorage },
		);
		Object.assign(base, {
			modelRegistry: {
				getAll: () => [first, second],
				getAvailable: () => [first, second],
				awaitBackgroundRefresh: async () => {
					usageOrder = ["mock/worker-b", "mock/worker-a"];
				},
			},
		});
		const policy = await resolveEffectiveSubagentPolicy(request({ session: base, perCallModel: "@review" }));
		expect(policy.modelOverride).toEqual(["mock/worker-a"]);
		expect(policy.perCallModelGrants?.matchPreferences?.usageOrder).toBeUndefined();
		expect(usageOrder).toEqual(["mock/worker-b", "mock/worker-a"]);
	});

	it("skips unavailable candidates in caller order and drops the role identity of a list", async () => {
		mockDiscovery();
		const policy = await resolveEffectiveSubagentPolicy(
			request({
				session: policySession({ "modelPolicy.select": "on", modelRoles: { review: "mock/target" } }),
				perCallModel: ["mock/missing", "@review", "mock/target"],
			}),
		);
		expect(policy.modelOverride).toEqual(["mock/target"]);
		expect(policy.modelRole).toBeUndefined();
	});

	it.each([
		{ selectors: ["@customrole", "mock/target"], role: "customrole" },
		{ selectors: ["mock/target", "@customrole"], role: undefined },
	])(
		"keeps the first selected candidate's role separate from its shared model identity: $selectors",
		async ({ selectors, role }) => {
			mockDiscovery();
			const childSession = policySession({
				"modelPolicy.select": "on",
				modelRoles: { customrole: "mock/target" },
			});
			const policy = await resolveEffectiveSubagentPolicy(
				request({ session: childSession, perCallModel: [...selectors] }),
			);
			expect(policy.modelRole).toBeUndefined();
			expect(policy.modelOverride).toEqual(["mock/target"]);
			const selected = resolveModelOverride(
				policy.modelOverride!,
				childSession.modelRegistry!,
				childSession.settings,
				{
					exactOnly: true,
				},
			);
			expect(
				resolveAgentModelPatternSource(
					policy.modelPatternSources,
					selected,
					childSession.modelRegistry!,
					childSession.settings,
				)?.role,
			).toBe(role);
		},
	);

	it("waits for a cold registry before expanding a role", async () => {
		mockDiscovery();
		let warm = false;
		const coldSession = Object.assign(
			policySession({ "modelPolicy.select": "on", modelRoles: { review: "target" } }),
			{
				modelRegistry: {
					getAll: () => [target],
					getAvailable: () => (warm ? [target] : []),
					awaitBackgroundRefresh: async () => {
						warm = true;
					},
				},
			},
		);
		const policy = await resolveEffectiveSubagentPolicy(request({ session: coldSession, perCallModel: "@review" }));
		expect(policy.modelOverride).toEqual(["mock/target"]);
	});

	it.each([
		["a configured role", "@review"],
		["a later list candidate", ["mock/missing", "mock/target"]],
	] as const)("waits for a partly loaded registry before resolving %s", async (_name, perCallModel) => {
		mockDiscovery();
		// Built-in models are already listed while the role's provider is still loading.
		const builtIn = createMockModel({ provider: "builtin", id: "other" });
		let loaded = false;
		const partialSession = Object.assign(
			policySession({ "modelPolicy.select": "on", modelRoles: { review: "mock/target" } }),
			{
				modelRegistry: {
					getAll: () => [builtIn, target],
					getAvailable: () => (loaded ? [builtIn, target] : [builtIn]),
					awaitBackgroundRefresh: async () => {
						loaded = true;
					},
					isBackgroundRefreshPending: () => !loaded,
				},
			},
		);
		const policy = await resolveEffectiveSubagentPolicy(
			request({
				session: partialSession,
				perCallModel: typeof perCallModel === "string" ? perCallModel : [...perCallModel],
			}),
		);
		expect(policy.modelOverride).toEqual(["mock/target"]);
	});
});

describe("session upstream routing inheritance", () => {
	it("preserves @upstream provider pinning on inherited subagent models", async () => {
		const ROUTED = "openrouter/z-ai/glm-4.7@cerebras";
		const routedModel = parseModelPattern(ROUTED, [getBundledModel("openrouter", "z-ai/glm-4.7")!]).model;

		using dir = TempDir.createSync("omp-subagent-upstream-");
		const authStorage = await AuthStorage.create(dir.join("auth.db"));
		authStorage.keys.setRuntime("openrouter", "test-key");
		const { session: parentSession } = await sdkModule.createAgentSession({
			cwd: dir.path(),
			authStorage,
			settings: Settings.isolated({ "task.isolation.enabled": false }),
			sessionManager: SessionManager.inMemory(dir.path()),
			model: routedModel,
			enableMCP: false,
			enableLsp: false,
			hasUI: false,
		});

		try {
			const dispatched = captureDispatch({ agent: "task" });
			const taskResult = await parentSession.getToolByName("task")!.execute("call-1", {
				context: "test",
				tasks: [{ name: "Worker", solutionSpace: "single", steps: ["do work"] }],
			});
			expect(taskResult.isError).toBeFalsy();
			const manager = parentSession.asyncJobManager;
			const job = manager?.getJob("Worker");
			if (!manager || !job) throw new Error("Worker was not scheduled");
			manager.acknowledgeDeliveries([job.id]);
			await job.promise;
			expect(job.status, job.errorText).toBe("completed");
			expect(dispatched).toHaveLength(1);
			expect(dispatched[0]).toMatchObject({ modelOverride: [ROUTED], parentActiveModelPattern: ROUTED });
		} finally {
			await parentSession.dispose();
		}
	});
});
