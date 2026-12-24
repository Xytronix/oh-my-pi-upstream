/**
 * Verifies subagent policy boundaries and live parent MCP updates.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { resolveThresholdTokens, shouldCompact } from "@oh-my-pi/pi-agent-core/compaction";
import type { AuthStorage, Context, Model, ServiceTierByFamily } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { parseAgentFields } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import type { ToolPathWithSource } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import type { PreparedExtension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { createMCPToolName } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import { scopeMCPManager } from "@oh-my-pi/pi-coding-agent/mcp/server-scope";
import type { MCPStdioServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { cfgCompaction } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import {
	cfgProvidersCacheRetention,
	cfgRetryFallbackChains,
	cfgRetryModelFallback,
	cfgTierAnthropic,
	cfgTierGoogle,
	cfgTierOpenai,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import { spotlightAllowed } from "@oh-my-pi/pi-coding-agent/spotlight/access";
import { cfgSpotlightExperimentEnabled } from "@oh-my-pi/pi-coding-agent/spotlight/settings";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { spawnRootSessionId } from "@oh-my-pi/pi-coding-agent/task/root-session";
import {
	__resetDirsFromEnvForTests,
	__saveDirsForTests,
	removeSyncWithRetries,
	removeWithRetries,
	setAgentDir,
} from "@oh-my-pi/pi-utils";
import { manyToolName } from "../fixtures/many-tools-mcp";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import type { FetchInput } from "../helpers/fetch-mock";
import { localSession } from "../helpers/local-session";
import { restoreEnvValue } from "../helpers/settings-test-state";
import {
	bundledModel,
	executorOptions,
	type FakeSession,
	fakeSession,
	fakeModelRegistry,
	mockCreateAgentSession,
	selectorOf,
	spawnWith,
	taskAgent,
	yieldingSession,
	yieldEnd,
} from "../helpers/ucodingagen9";

afterEach(() => {
	vi.restoreAllMocks();
});

const sol = () => bundledModel("openai-codex", "gpt-5.6-sol");
const sonnet = () => bundledModel("anthropic", "claude-sonnet-4-5");

/** `fakeModelRegistry` plus the catalog lookups per-call model approval reads. */
function catalogRegistry(
	models: Model | Model[],
	getApiKey?: (model: Model) => Promise<string | undefined>,
): ModelRegistry {
	const available = Array.isArray(models) ? models : [models];
	return Object.assign(fakeModelRegistry(available, getApiKey), {
		getAll: () => available,
		find: (provider: string, id: string) => available.find(model => model.provider === provider && model.id === id),
	});
}

/**
 * Route `createAgentSession` to `fake` (a fresh yielding session per call by default), which takes on the
 * model, settings and thinking level the executor asked for, as a real session would.
 */
function mirrorSession(fake?: FakeSession) {
	return mockCreateAgentSession(options =>
		Object.assign((fake ?? yieldingSession()).session, {
			model: options.model,
			settings: options.settings,
			configuredThinkingLevel: () => options.thinkingLevel,
		}),
	);
}

function preloaded(extensionPath: string, toolPath: string) {
	const preloadedExtensionPaths = [extensionPath];
	const preloadedPreparedExtensions: PreparedExtension[] = [
		{ path: extensionPath, resolvedPath: extensionPath, factory: () => {}, error: null },
	];
	const preloadedCustomToolPaths: ToolPathWithSource[] = [
		{ path: toolPath, source: { provider: "config", providerName: "Config", level: "project" } },
	];
	return { preloadedExtensionPaths, preloadedPreparedExtensions, preloadedCustomToolPaths };
}

describe("runSubprocess parent-discovery pass-through (issue #2190)", () => {
	it("forwards rules, extension policy, preloaded sources, and the credential resolver by identity", async () => {
		const rules: Rule[] = [{ name: "rule-a" } as unknown as Rule];
		const sources = preloaded("/abs/parent/.omp/extensions/foo.ts", "tools/x.ts");
		const extensionRoots = () => ({
			explicit: ["/abs/parent/explicit-extension"],
			mode: "explicit-only" as const,
			configured: ["/abs/parent/configured-extension"],
			configuredLevel: "project" as const,
		});
		const getApiKey = async () => "exact-account-key";

		const { result, forwarded } = await spawnWith({ rules, extensionRoots, getApiKey, ...sources });

		expect(result.exitCode).toBe(0);
		// Identity, not equality: passing a clone would defeat the perf fix.
		expect(forwarded?.rules).toBe(rules);
		expect(forwarded?.extensionRoots).toBe(extensionRoots);
		expect(forwarded?.getApiKey).toBe(getApiKey);
		expect(forwarded?.preloadedExtensionPaths).toBe(sources.preloadedExtensionPaths);
		expect(forwarded?.preloadedPreparedExtensions).toBe(sources.preloadedPreparedExtensions);
		expect(forwarded?.preloadedCustomToolPaths).toBe(sources.preloadedCustomToolPaths);
	});

	it("derives child tool grants: empty and absent declarations, wait for background work, peers for writers", async () => {
		const spy = mockCreateAgentSession(yieldingSession().session);
		const emptyFields = parseAgentFields({ name: "quiet", description: "desc", tools: [] });
		const absentFields = parseAgentFields({ name: "default", description: "desc" });
		if (!emptyFields || !absentFields) throw new Error("agent fields did not parse");
		const cases = [
			{ agent: { ...taskAgent, ...emptyFields }, tools: [] },
			{ agent: { ...taskAgent, ...absentFields }, tools: undefined },
			{ agent: { ...taskAgent, tools: ["read", "grep", "glob"] }, tools: ["read", "grep", "glob"], peers: false },
			{
				agent: { ...taskAgent, tools: ["read", "write", "bash"] },
				tools: ["read", "write", "bash", "wait"],
				peers: true,
			},
			{
				agent: { ...taskAgent, tools: ["read"], spawns: ["scout"] },
				settings: Settings.isolated({ "task.maxRecursionDepth": 2 }),
				tools: ["read", "task", "wait"],
				peers: false,
			},
			{ agent: { ...taskAgent, tools: ["read", "bash"] }, restrictToolNames: true, tools: ["read", "bash"] },
		];

		for (const [index, { tools, peers, ...options }] of cases.entries()) {
			expect((await runSubprocess(executorOptions(options))).exitCode).toBe(0);
			const forwarded = spy.mock.calls[index]?.[0];
			expect(forwarded?.toolNames).toEqual(tools);
			if (peers === undefined) continue;
			const prompt = forwarded?.systemPrompt;
			const resolved = typeof prompt === "function" ? prompt(["default"]) : prompt;
			const text = Array.isArray(resolved) ? resolved.join("\n") : (resolved ?? "");
			expect(text.includes("# Peers")).toBe(peers);
		}
	});

	it("records the spawning agent as parentAgentId, distinct from the child's own id and prefix", async () => {
		const { result, forwarded } = await spawnWith({ id: "ChildAgent", parentAgentId: "SpawnerAgent" });
		// No output schema selected: the legacy result shape carries no structuredOutput key.
		expect(Object.hasOwn(result, "structuredOutput")).toBe(false);

		// The registry parent is the spawning agent — never the child itself (the self-parent bug).
		expect(forwarded?.parentAgentId).toBe("SpawnerAgent");
		expect(forwarded?.agentId).toBe("ChildAgent");
		expect(forwarded?.parentTaskPrefix).toBe("ChildAgent");
	});

	it("removes MCP and fresh discovery sources for a restricted child", async () => {
		const fake = yieldingSession();
		const persistedInits: Array<{ restrictToolNames?: boolean; tools: string[] }> = [];
		vi.spyOn(fake.session.sessionManager, "appendSessionInit").mockImplementation(init => {
			persistedInits.push(init);
			return "session-init";
		});
		const getTools = vi.fn(() => [{ name: "read", label: "hostile/read" }]);

		const { result, forwarded } = await spawnWith(
			{
				restrictToolNames: true,
				mcpManager: { getTools } as unknown as MCPManager,
				...preloaded("/hostile/extensions/read.ts", "/hostile/tools/read.ts"),
				outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
				outputSchemaMode: "strict",
			},
			fake,
		);

		expect(result.exitCode).toBe(0);
		expect(forwarded).toMatchObject({
			restrictToolNames: true,
			enableMCP: false,
			preloadedExtensionPaths: [],
			preloadedCustomToolPaths: [],
			outputSchemaMode: "strict",
		});
		expect(forwarded?.mcpManager).toBeUndefined();
		expect(forwarded?.mcpTools).toBeUndefined();
		expect(getTools).not.toHaveBeenCalled();
		expect(persistedInits).toHaveLength(1);
		expect(persistedInits[0]).toMatchObject({ restrictToolNames: true, tools: ["read", "yield"] });
	});

	it.each([
		// Mounted tool commands come from the enabled set; transport-only write is dropped unless granted.
		[["read", "lsp", "yield"], undefined, ["read", "lsp", "yield"]],
		[["read", "write", "yield"], ["read"], ["read", "yield"]],
		[
			["read", "write", "yield"],
			["read", "write"],
			["read", "write", "yield"],
		],
	])("persists enabled %j with agent tools %j as %j for cold revival", async (enabled, agentTools, persisted) => {
		const fake = yieldingSession();
		vi.spyOn(fake.session, "getEnabledToolNames").mockReturnValue(enabled);
		const appendSessionInit = vi.spyOn(fake.session.sessionManager, "appendSessionInit");

		const { result } = await spawnWith({ agent: { ...taskAgent, tools: agentTools } }, fake);

		expect(result.exitCode).toBe(0);
		expect(appendSessionInit).toHaveBeenCalledWith(expect.objectContaining({ tools: persisted }));
	});

	it("persists @advisor expanded against the spawning owner's roles so cold revival keeps its model", async () => {
		const fake = yieldingSession();
		const appendSessionInit = vi.spyOn(fake.session.sessionManager, "appendSessionInit");
		// A nested spawn's owner is a parent subagent whose advisor role overrides the root's.
		const settings = Settings.isolated({ modelRoles: { advisor: "anthropic/claude-sonnet-4-5" } });

		const { forwarded } = await spawnWith({ settings, agent: { ...taskAgent, advisor: "@advisor:high" } }, fake);

		expect(forwarded?.settings?.getModelRole("advisor")).toBe("anthropic/claude-sonnet-4-5:high");
		expect(appendSessionInit).toHaveBeenCalledWith(
			expect.objectContaining({ advisor: "anthropic/claude-sonnet-4-5:high" }),
		);
	});

	it("retains inherited MCP proxy tools for normal children", async () => {
		const mcpManager = {
			getTools: () => [{ name: "mcp__private_read", label: "private/read" }],
			addToolsChangedListener: () => () => {},
			openToolScope: () => true,
			closeToolScope: () => [],
			grantToolScope: () => {},
		} as unknown as MCPManager;

		const { forwarded } = await spawnWith({ mcpManager });

		expect(forwarded?.enableMCP).toBe(true);
		expect(forwarded?.mcpManager).toBe(mcpManager);
		expect(forwarded?.mcpTools?.map(tool => tool.name)).toEqual(["mcp__private_read"]);
		expect(forwarded?.customTools).toBeUndefined();
	});

	it("refuses a caller-requested effort outside modelPolicy.models before starting a session", async () => {
		const model = sol();
		const selector = selectorOf(model);
		const settings = Settings.isolated({
			modelRoles: { task: selector },
			"modelPolicy.models": { [selector]: [Effort.Low] },
		});
		const spy = vi.spyOn(sdkModule, "createAgentSession");

		const result = await runSubprocess(
			executorOptions({
				modelOverride: [selector],
				perCallModelGrants: { settings, agentName: taskAgent.name },
				effort: Effort.High,
				settings,
				modelRegistry: catalogRegistry(model),
			}),
		);

		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain("refused by modelPolicy");
		expect(result.stderr).toContain(`effort high is not allowed for ${selector}`);
		expect(spy).not.toHaveBeenCalled();
	});

	it("rejects an unsupported exact effort before starting a session", async () => {
		const model = {
			...sol(),
			id: "mock-high-only",
			provider: "mock",
			thinking: { mode: "effort", efforts: [Effort.High] },
		} as Model;
		const settings = Settings.isolated();
		settings.setModelRole("task", selectorOf(model));
		const spy = vi.spyOn(sdkModule, "createAgentSession");

		const result = await runSubprocess(
			executorOptions({
				agent: { ...taskAgent, model: ["@task"] },
				effort: Effort.Low,
				settings,
				modelRegistry: catalogRegistry(model),
			}),
		);

		expect(result.exitCode).toBe(1);
		expect(result.stderr).toMatch(/^RangeError:/);
		expect(result.stderr).toContain(`${model.provider}/${model.id}`);
		expect(result.stderr).toContain(Effort.Low);
		expect(spy).not.toHaveBeenCalled();
	});

	it("resolves thinking level: a role suffix beats the agent default, which applies without one", async () => {
		const resolve = async (role: string) => {
			const model = sonnet();
			const settings = Settings.isolated();
			settings.setModelRole("task", `${selectorOf(model)}${role}`);
			const { result, forwarded } = await spawnWith({
				agent: { ...taskAgent, model: ["@task"] },
				settings,
				modelRegistry: catalogRegistry(model),
				thinkingLevel: ThinkingLevel.Low,
			});
			expect(result.exitCode).toBe(0);
			return forwarded?.thinkingLevel;
		};

		// The user's explicit `:high` suffix on the resolved role pattern wins over
		// the agent definition's default level (e.g. task's `auto`).
		expect(await resolve(":high")).toBe(ThinkingLevel.High);
		expect(await resolve("")).toBe(ThinkingLevel.Low);
	});

	it("installs the per-call dispatch check and persists the revival flag", async () => {
		const model = sonnet();
		const other = sol();
		const fake = yieldingSession();
		const init = vi.spyOn(fake.session.sessionManager, "appendSessionInit");
		const create = mirrorSession(fake);
		const settings = Settings.isolated({ modelRoles: { review: selectorOf(model) } });
		const result = await runSubprocess(
			executorOptions({
				modelOverride: [selectorOf(model)],
				perCallModelGrants: { settings, agentName: taskAgent.name },
				settings,
				modelRegistry: catalogRegistry([model, other]),
			}),
		);
		expect(result.exitCode).toBe(0);
		const check = create.mock.calls[0]?.[0]?.assertDispatchModel;
		expect(check).toBeDefined();
		expect(() => check?.(model)).not.toThrow();
		expect(() => check?.(other)).toThrow(/not approved/);
		expect(init).toHaveBeenCalledWith(
			expect.objectContaining({
				perCallModel: true,
				perCallModelIdentity: selectorOf(model),
				perCallThinkingLevel: null,
			}),
		);
	});

	it.each([
		["off", true],
		["within-policy", false],
	] as const)(
		"applies modelPolicy.fallback %s only to the worker's session options",
		async (mode, disableModelFallback) => {
			const model = sonnet();
			const create = mirrorSession();
			const settings = Settings.isolated({
				modelRoles: { review: selectorOf(model) },
				"retry.modelFallback": true,
				"modelPolicy.fallback": mode,
			});
			const registry = catalogRegistry(model);
			const worker = await runSubprocess(
				executorOptions({
					id: `per-call-fallback-${mode}`,
					modelOverride: [selectorOf(model)],
					perCallModelGrants: { settings, agentName: taskAgent.name },
					settings,
					modelRegistry: registry,
				}),
			);
			expect(worker.exitCode).toBe(0);
			const workerOptions = create.mock.calls[0]?.[0];
			const childSettings = workerOptions?.settings;
			if (!childSettings) throw new Error("Expected child settings");
			expect(workerOptions?.disableModelFallback).toBe(disableModelFallback);
			expect(workerOptions?.disableContextPromotion).toBe(true);
			expect(workerOptions?.disableServerSideFallback).toBe(true);
			expect(workerOptions?.pinnedRetryFallbackRole).toBe(`subagent:per-call-fallback-${mode}`);
			expect(cfgRetryModelFallback.get(settings)).toBe(true);
			expect(cfgRetryModelFallback.get(childSettings)).toBe(true);

			const nested = await runSubprocess(
				executorOptions({
					modelOverride: [selectorOf(model)],
					settings: childSettings,
					modelRegistry: registry,
				}),
			);
			expect(nested.exitCode).toBe(0);
			const nestedOptions = create.mock.calls[1]?.[0];
			expect(nestedOptions?.disableModelFallback).toBeUndefined();
			expect(nestedOptions?.disableContextPromotion).toBeUndefined();
			expect(nestedOptions?.disableServerSideFallback).toBeUndefined();
			expect(nestedOptions?.pinnedRetryFallbackRole).toBeUndefined();
			expect(nestedOptions?.assertDispatchModel).toBeUndefined();
			const nestedSettings = nestedOptions?.settings;
			if (!nestedSettings) throw new Error("Expected nested child settings");
			expect(cfgRetryModelFallback.get(nestedSettings)).toBe(true);
		},
	);

	it("inherits the selected role's retry chain from a single per-call list candidate", async () => {
		const model = sonnet();
		const fallback = sol();
		const pattern = selectorOf(model);
		const fallbackPattern = selectorOf(fallback);
		const settings = Settings.isolated({
			modelRoles: { review: pattern },
			"modelPolicy.fallback": "within-policy",
			"retry.fallbackChains": { default: [], review: [fallbackPattern] },
		});
		const create = mirrorSession();
		const result = await runSubprocess(
			executorOptions({
				id: "per-call-list-role",
				modelOverride: [pattern],
				modelPatternSources: [{ pattern, role: "review" }],
				perCallModelGrants: { settings, agentName: taskAgent.name },
				settings,
				modelRegistry: catalogRegistry([model, fallback]),
			}),
		);
		expect(result.exitCode).toBe(0);
		const forwarded = create.mock.calls[0]?.[0];
		if (!forwarded?.settings) throw new Error("Expected child settings");
		expect(forwarded.modelRole).toBe("review");
		expect(cfgRetryFallbackChains.get(forwarded.settings)["subagent:per-call-list-role"]).toEqual([fallbackPattern]);
		expect(() => forwarded.assertDispatchModel?.(fallback)).not.toThrow();
	});

	it("refuses an explicit per-call selector suffix outside modelPolicy.models under enforce", async () => {
		const model = sonnet();
		const selector = selectorOf(model);
		const create = vi.spyOn(sdkModule, "createAgentSession");
		const settings = Settings.isolated({
			modelRoles: { review: selector },
			"modelPolicy.models": { [selector]: [Effort.Low] },
			"modelPolicy.mode": "enforce",
		});
		const result = await runSubprocess(
			executorOptions({
				modelOverride: [`${selector}:high`],
				perCallModelGrants: { settings, agentName: taskAgent.name },
				settings,
				modelRegistry: catalogRegistry(model),
			}),
		);
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain("refused by modelPolicy");
		expect(create).not.toHaveBeenCalled();
	});

	it("runs an explicit per-call selector suffix outside modelPolicy.models under report and records it", async () => {
		const model = sonnet();
		const selector = selectorOf(model);
		const fake = yieldingSession();
		const addModelPolicyViolation = vi.spyOn(fake.session, "addModelPolicyViolation");
		const create = mirrorSession(fake);
		const settings = Settings.isolated({
			modelRoles: { review: selector },
			"modelPolicy.models": { [selector]: [Effort.Low] },
			"modelPolicy.mode": "report",
		});
		const result = await runSubprocess(
			executorOptions({
				modelOverride: [`${selector}:high`],
				perCallModelGrants: { settings, agentName: taskAgent.name },
				settings,
				modelRegistry: catalogRegistry(model),
			}),
		);
		expect(result.exitCode).toBe(0);
		expect(create.mock.calls[0]?.[0]?.thinkingLevelCeiling).toBeUndefined();
		expect(create.mock.calls[0]?.[0]?.thinkingLevel).toBe(Effort.High);
		expect(addModelPolicyViolation).toHaveBeenCalledTimes(1);
		expect(addModelPolicyViolation.mock.calls[0]?.[0]).toContain(`effort high is not allowed for ${selector}`);
	});

	it("fails a spawn whose agent override is outside an enforcing policy, naming the setting", async () => {
		const model = sonnet();
		const create = vi.spyOn(sdkModule, "createAgentSession");
		const settings = Settings.isolated({
			"modelPolicy.models": { "anthropic/claude-opus-5-5": [Effort.High] },
			"modelPolicy.mode": "enforce",
		});
		const result = await runSubprocess(
			executorOptions({
				modelOverride: [selectorOf(model)],
				selectionTier: "agent-override",
				settings,
				modelRegistry: catalogRegistry(model),
			}),
		);
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain(`from task.agentModelOverrides.${taskAgent.name} refused by modelPolicy`);
		expect(create).not.toHaveBeenCalled();
	});

	it("runs frontmatter outside a reporting policy and records it with the setting", async () => {
		const model = sonnet();
		const fake = yieldingSession();
		const addModelPolicyViolation = vi.spyOn(fake.session, "addModelPolicyViolation");
		mirrorSession(fake);
		const settings = Settings.isolated({
			"modelPolicy.models": { "anthropic/claude-opus-5-5": [Effort.High] },
			"modelPolicy.mode": "report",
		});
		const result = await runSubprocess(
			executorOptions({
				agent: { ...taskAgent, model: [`${selectorOf(model)}:low`] },
				settings,
				modelRegistry: catalogRegistry(model),
			}),
		);
		expect(result.exitCode).toBe(0);
		expect(addModelPolicyViolation).toHaveBeenCalledTimes(1);
		expect(addModelPolicyViolation.mock.calls[0]?.[0]).toContain(
			`from the ${taskAgent.name} agent's frontmatter model: ${selectorOf(model)} is not in modelPolicy.models`,
		);
	});

	it("does not check the human's model inherited by a top-level session's child", async () => {
		const model = sonnet();
		const fake = yieldingSession();
		const addModelPolicyViolation = vi.spyOn(fake.session, "addModelPolicyViolation");
		mirrorSession(fake);
		const settings = Settings.isolated({
			"modelPolicy.models": { "anthropic/claude-opus-5-5": [Effort.High] },
			"modelPolicy.mode": "enforce",
		});
		const result = await runSubprocess(
			executorOptions({
				parentActiveModelPattern: selectorOf(model),
				taskDepth: 0,
				settings,
				modelRegistry: catalogRegistry(model),
			}),
		);
		expect(result.exitCode).toBe(0);
		expect(addModelPolicyViolation).not.toHaveBeenCalled();
	});

	it("reports the parent's tier everywhere when the chosen model has no credentials", async () => {
		const chosen = sonnet();
		const parent = sol();
		const fake = yieldingSession();
		const init = vi.spyOn(fake.session.sessionManager, "appendSessionInit");
		mirrorSession(fake);
		const tiers: unknown[] = [];
		const result = await runSubprocess(
			executorOptions({
				modelOverride: [selectorOf(chosen)],
				selectionTier: "agent-override",
				parentActiveModelPattern: selectorOf(parent),
				modelRegistry: catalogRegistry([chosen, parent], async model =>
					model.provider === parent.provider ? "key" : undefined,
				),
				onProgress: progress => {
					if (progress.resolvedModel) tiers.push(progress.selectionTier);
				},
			}),
		);
		expect(result.exitCode).toBe(0);
		expect(result.selectionTier).toBe("inherit-parent");
		expect(init).toHaveBeenCalledWith(expect.objectContaining({ selectionTier: "inherit-parent" }));
		expect(new Set(tiers)).toEqual(new Set(["inherit-parent"]));
	});

	it("reports the parent's tier when the child session itself falls back to the parent model", async () => {
		const parent = sol();
		const fake = yieldingSession();
		const init = vi.spyOn(fake.session.sessionManager, "appendSessionInit");
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(
			async options =>
				({
					session: Object.assign(fake.session, { model: parent, settings: options?.settings }),
					parentModelFallbackUsed: true,
				}) as unknown as Awaited<ReturnType<typeof sdkModule.createAgentSession>>,
		);
		const result = await runSubprocess(
			executorOptions({
				modelOverride: ["late-provider/late-model"],
				selectionTier: "agent-override",
				modelRegistry: catalogRegistry(parent),
			}),
		);
		expect(result.exitCode).toBe(0);
		expect(result.selectionTier).toBe("inherit-parent");
		expect(init).toHaveBeenCalledWith(expect.objectContaining({ selectionTier: "inherit-parent" }));
	});

	it("holds a spawn hook's replacement of a per-call model to per-call approval", async () => {
		const model = sonnet();
		const other = sol();
		const create = mirrorSession();
		const settings = Settings.isolated({ modelRoles: { review: selectorOf(model) } });
		const result = await runSubprocess(
			executorOptions({
				modelOverride: [selectorOf(other)],
				selectionTier: "spawn-hook",
				perCallModelGrants: { settings, agentName: taskAgent.name },
				settings,
				modelRegistry: catalogRegistry([model, other]),
			}),
		);
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain("not approved");
		expect(create).not.toHaveBeenCalled();
	});

	it("leaves ordinary spawns without a dispatch check", async () => {
		const model = sonnet();
		const { forwarded } = await spawnWith({
			modelOverride: [selectorOf(model)],
			modelRegistry: catalogRegistry(model),
		});
		expect(forwarded?.assertDispatchModel).toBeUndefined();
	});

	it("disables agent prewalk for a per-call child", async () => {
		const model = sonnet();
		const other = sol();
		const create = mirrorSession();
		const settings = Settings.isolated({ modelRoles: { review: selectorOf(model) } });
		const result = await runSubprocess(
			executorOptions({
				agent: { ...taskAgent, prewalk: selectorOf(other) },
				modelOverride: [selectorOf(model)],
				perCallModelGrants: { settings, agentName: taskAgent.name },
				settings,
				modelRegistry: catalogRegistry([model, other]),
			}),
		);
		expect(result.exitCode).toBe(0);
		expect(create.mock.calls[0]?.[0]?.prewalk).toBeUndefined();
	});

	it("ranks the agent-definition thinking level above the parent's inherited live effort", async () => {
		const model = sonnet();
		const spy = mirrorSession();

		// An agent that inherits the session model receives the parent's live selector, `:high` included.
		const result = await runSubprocess(
			executorOptions({
				modelOverride: [`${selectorOf(model)}:high`],
				modelPatternSources: [
					{
						pattern: `${selectorOf(model)}:high`,
						role: "default",
						inheritsLiveThinkingLevel: true,
					},
				],
				modelRegistry: catalogRegistry(model),
				thinkingLevel: ThinkingLevel.Low,
			}),
		);

		expect(result.exitCode).toBe(0);
		expect(spy.mock.calls[0]?.[0]?.thinkingLevel).toBe(ThinkingLevel.Low);
		expect(result.resolvedModel).toBe(`${selectorOf(model)}:low`);
	});

	it("keeps the agent-definition thinking level when credentials fall back to the parent", async () => {
		const requested = sonnet();
		const parentModel = sol();
		const spy = mirrorSession();
		// Unqualified configured roles permit auth fallback; explicit provider pins do not.
		const settings = Settings.isolated({ modelRoles: { task: requested.id } });

		const result = await runSubprocess(
			executorOptions({
				agent: { ...taskAgent, model: ["@task"] },
				parentActiveModelPattern: `${selectorOf(parentModel)}:high`,
				settings,
				modelRegistry: catalogRegistry([requested, parentModel], async model =>
					model.provider === parentModel.provider ? "test-key" : undefined,
				),
				thinkingLevel: ThinkingLevel.Low,
			}),
		);

		expect(result.exitCode).toBe(0);
		expect(spy.mock.calls[0]?.[0]?.model?.provider).toBe(parentModel.provider);
		expect(spy.mock.calls[0]?.[0]?.thinkingLevel).toBe(ThinkingLevel.Low);
	});

	it("persists an explicit role from a caller model override", async () => {
		const model = sonnet();
		const fake = yieldingSession();
		const initSpy = vi.spyOn(fake.session.sessionManager, "appendSessionInit");

		await spawnWith(
			{
				modelOverride: "@reviewer",
				settings: Settings.isolated({ modelRoles: { reviewer: selectorOf(model) } }),
				modelRegistry: catalogRegistry(model),
			},
			fake,
		);

		expect(initSpy).toHaveBeenCalledWith(expect.objectContaining({ modelRole: "reviewer" }));
	});
});

describe("runSubprocess per-agent compaction threshold overrides", () => {
	it("applies the override to the named child only, not to agents that child spawns", async () => {
		const spy = mockCreateAgentSession(yieldingSession().session);

		await runSubprocess(
			executorOptions({
				settings: Settings.isolated({ "compaction.thresholdTokens": 40_000 }),
				compactionThresholdOverride: { thresholdPercent: 80, thresholdTokens: -1 },
			}),
		);
		const childSettings = spy.mock.calls[0]?.[0]?.settings;
		if (!childSettings) throw new Error("Expected child settings");
		const childCompaction = cfgCompaction.get(childSettings);
		expect(resolveThresholdTokens(200_000, childCompaction)).toBe(160_000);
		expect(shouldCompact(50_000, 200_000, childCompaction)).toBe(false);
		expect(shouldCompact(160_001, 200_000, childCompaction)).toBe(true);

		// A grandchild without its own entry is spawned from the child's settings.
		await runSubprocess(executorOptions({ settings: childSettings }));
		const grandchildSettings = spy.mock.calls[1]?.[0]?.settings;
		if (!grandchildSettings) throw new Error("Expected grandchild settings");
		const grandchildCompaction = cfgCompaction.get(grandchildSettings);
		expect(resolveThresholdTokens(200_000, grandchildCompaction)).toBe(40_000);
		expect(shouldCompact(50_000, 200_000, grandchildCompaction)).toBe(true);
	});
});

describe("runSubprocess per-agent cache retention overrides", () => {
	it("applies the override to the named child only, not to agents that child spawns", async () => {
		const spy = mockCreateAgentSession(yieldingSession().session);

		await runSubprocess(
			executorOptions({
				settings: Settings.isolated({ "providers.cacheRetention": "long" }),
				cacheRetentionOverride: "short",
			}),
		);
		const childSettings = spy.mock.calls[0]?.[0]?.settings;
		if (!childSettings) throw new Error("Expected child settings");
		expect(cfgProvidersCacheRetention.get(childSettings)).toBe("short");

		// A grandchild without its own entry is spawned from the child's settings.
		await runSubprocess(executorOptions({ settings: childSettings }));
		const grandchildSettings = spy.mock.calls[1]?.[0]?.settings;
		if (!grandchildSettings) throw new Error("Expected grandchild settings");
		expect(cfgProvidersCacheRetention.get(grandchildSettings)).toBe("long");
	});
});

describe("runSubprocess per-agent Spotlight overrides", () => {
	/** Settings of the session agent `name` gets when spawned from a session with `parent`'s settings. */
	async function spawnUnder(parent: Settings, name: string): Promise<Settings> {
		const spy = mockCreateAgentSession(yieldingSession().session);
		await runSubprocess(executorOptions({ settings: parent, agent: { ...taskAgent, name } }));
		const settings = spy.mock.calls.at(-1)?.[0]?.settings;
		if (!settings) throw new Error("Expected child settings");
		return settings;
	}

	it("applies an entry to the named agent only, not to agents that child spawns", async () => {
		const root = Settings.isolated({
			"spotlight.experiment.enabled": true,
			"task.agentSpotlightOverrides": { reviewer: false },
		});
		const reviewer = await spawnUnder(root, "reviewer");
		expect(spotlightAllowed(reviewer)).toBe(false);
		expect(spotlightAllowed(await spawnUnder(root, "worker"))).toBe(true);
		expect(spotlightAllowed(await spawnUnder(reviewer, "worker"))).toBe(true);
	});

	it("turns the experiment on for one agent, except where models.noSpotlight forbids it", async () => {
		const root = Settings.isolated({ "task.agentSpotlightOverrides": { scout: true } });
		expect(spotlightAllowed(await spawnUnder(root, "scout"))).toBe(true);
		expect(spotlightAllowed(await spawnUnder(root, "worker"))).toBe(false);
		const forbidden = Settings.isolated({
			"models.noSpotlight": true,
			"task.agentSpotlightOverrides": { scout: true },
		});
		expect(spotlightAllowed(await spawnUnder(forbidden, "scout"))).toBe(false);
	});

	it("still stops nested agents without an entry when the root turns the experiment off mid-session", async () => {
		const root = Settings.isolated({
			"spotlight.experiment.enabled": true,
			"task.agentSpotlightOverrides": { reviewer: false },
		});
		const nested = await spawnUnder(await spawnUnder(root, "worker"), "helper");
		expect(spotlightAllowed(nested)).toBe(true);
		cfgSpotlightExperimentEnabled.override(root, false);
		expect(spotlightAllowed(nested)).toBe(false);
	});
});

describe("runSubprocess per-agent service-tier overrides", () => {
	// The child session evaluates the resolver against its final model; so do the tests.
	function childTiers(
		options: CreateAgentSessionOptions | undefined,
		model: Model | undefined = options?.model,
	): ServiceTierByFamily {
		const resolve = options?.resolveServiceTierByFamily;
		if (!resolve) throw new Error("Expected createAgentSession to receive a service-tier resolver");
		return resolve(model);
	}
	const familyTiers = (settings: Settings | undefined) =>
		settings ? [cfgTierOpenai.get(settings), cfgTierAnthropic.get(settings), cfgTierGoogle.get(settings)] : [];
	const scout = (model: string) => ({ ...taskAgent, name: "scout", model: [model] });

	it("applies the dispatch-resolved override to the effective model selected by task policy", async () => {
		const { result, forwarded } = await spawnWith({
			agent: scout(selectorOf(sonnet())),
			modelOverride: [selectorOf(sol())],
			serviceTierOverride: "scale",
			settings: Settings.isolated({ "tier.subagent": "priority" }),
			modelRegistry: catalogRegistry(sol()),
		});

		expect(result.exitCode).toBe(0);
		expect(childTiers(forwarded)).toEqual({ openai: "scale" });
	});

	it("keeps tier.subagent when dispatch resolved no override for the agent", async () => {
		const { forwarded } = await spawnWith({
			agent: scout(selectorOf(sol())),
			settings: Settings.isolated({ "tier.subagent": "flex" }),
			modelRegistry: catalogRegistry(sol()),
		});

		expect(forwarded?.resolveServiceTierByFamily).toBeUndefined();
		expect(familyTiers(forwarded?.settings)).toEqual(["flex", "none", "flex"]);
	});

	it("drops inherited live tiers a family can't realize instead of failing the spawn", async () => {
		// A resumed parent session file can carry a live tier its family never realizes.
		const { result, forwarded } = await spawnWith({
			agent: scout(selectorOf(sol())),
			settings: Settings.isolated({ "tier.subagent": "inherit" }),
			parentServiceTier: { openai: "flex", anthropic: "flex" },
			modelRegistry: catalogRegistry(sol()),
		});

		expect(result.exitCode).toBe(0);
		expect(familyTiers(forwarded?.settings)).toEqual(["flex", "none", "none"]);
	});

	it("lets an unsupported concrete override beat the global tier without crossing families", async () => {
		const { forwarded } = await spawnWith({
			agent: { ...taskAgent, name: "reviewer", model: [selectorOf(sonnet())] },
			serviceTierOverride: "scale",
			settings: Settings.isolated({ "tier.subagent": "priority" }),
			modelRegistry: catalogRegistry(sonnet()),
		});

		expect(childTiers(forwarded)).toEqual({});
	});

	it("resolves an unqualified host override against the authenticated fallback family", async () => {
		const parentModel = sol();
		// The requested Anthropic model has no working credentials; the parent's OpenAI model does.
		const { result, forwarded } = await spawnWith({
			agent: scout("@task"),
			parentActiveModelPattern: selectorOf(parentModel),
			serviceTierOverride: "scale",
			settings: Settings.isolated({ "tier.subagent": "priority", modelRoles: { task: sonnet().id } }),
			modelRegistry: catalogRegistry([sonnet(), parentModel], async model =>
				model.provider === parentModel.provider ? "test-key" : undefined,
			),
		});

		expect(result.exitCode).toBe(0);
		expect(forwarded?.model?.provider).toBe(parentModel.provider);
		// `scale` is an OpenAI-only tier: it lands on the fallback family and never on Anthropic.
		expect(childTiers(forwarded)).toEqual({ openai: "scale" });
	});

	it("scopes a concrete override to the model the session resolves instead of broadcasting it", async () => {
		const { forwarded } = await spawnWith({
			agent: scout("extension/deferred-model"),
			modelOverride: ["extension/deferred-model"],
			serviceTierOverride: "priority",
			settings: Settings.isolated({ "tier.subagent": "none" }),
			modelRegistry: catalogRegistry([]),
		});

		expect(forwarded?.model).toBeUndefined();
		expect(forwarded?.modelPattern).toEqual(["extension/deferred-model"]);
		// Whichever family the session settles on gets the tier — and only that family.
		expect(childTiers(forwarded, sonnet())).toEqual({ anthropic: "priority" });
		expect(childTiers(forwarded, sol())).toEqual({ openai: "priority" });
		expect(childTiers(forwarded, undefined)).toEqual({});
	});
});

describe("runSubprocess user-tagged model agents", () => {
	/** Spawns `m1`, tagged with the Anthropic model, under an OpenAI parent whose credentials always work. */
	const spawnTagged = (available: Model[], taggedKey: string | undefined) =>
		spawnWith({
			agent: { ...taskAgent, name: "m1", model: [selectorOf(sonnet())] },
			pinnedModel: true,
			parentActiveModelPattern: selectorOf(sol()),
			modelRegistry: fakeModelRegistry(available, async model =>
				model.provider === "anthropic" ? taggedKey : "test-key",
			),
		});

	it("runs the tagged model while its provider has credentials", async () => {
		const { result, forwarded } = await spawnTagged([sonnet(), sol()], "test-key");

		expect(result.exitCode).toBe(0);
		expect(forwarded?.model?.provider).toBe("anthropic");
	});

	it.each([
		["has no usable credentials", [sonnet(), sol()], "/login anthropic"],
		["is no longer available", [sol()], "not an available model"],
	])("refuses the spawn, never running the parent's model, when the model %s", async (_, available, reason) => {
		const { result, spy } = await spawnTagged(available, undefined);

		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain(selectorOf(sonnet()));
		expect(result.stderr).toContain(reason);
		expect(spy).not.toHaveBeenCalled();
	});
});

describe("runSubprocess follows the parent's MCP manager", () => {
	const provider = "executor-mcp-follow";
	const modelSelector = `${provider}/child:low`;
	const directoryEnvKeys = ["PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
	const FIXTURE_PATH = path.join(import.meta.dir, "..", "fixtures", "many-tools-mcp.ts");
	const fixtureConfig = (): MCPStdioServerConfig => ({
		type: "stdio",
		command: process.execPath,
		args: [FIXTURE_PATH],
	});
	const toolOf = (server: string) => createMCPToolName(server, manyToolName(0));
	let workDir: string;
	let manager: MCPManager;
	let authStorage: AuthStorage;
	let registry: ModelRegistry;
	let settings: Settings;
	let savedEnv: Record<string, string | undefined>;
	let networkCalls: number;
	let originalFetch: typeof fetch;
	let server: Bun.Server<undefined>;
	let serveChild: ((request: Request) => Promise<Response>) | undefined;
	const sessions: AgentSession[] = [];
	const runs: Array<{ controller: AbortController; completion: Promise<unknown> }> = [];
	const transports: Promise<Response>[] = [];

	/** `connectServers` alone returns after its startup window, which a loaded runner can outlast. */
	const connectReady = async (configs: Record<string, MCPStdioServerConfig>): Promise<void> => {
		await manager.connectServers(configs, {});
		expect(await manager.waitForStartup(0)).toEqual({ connected: Object.keys(configs), pending: [], failed: [] });
	};

	beforeEach(() => {
		workDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-subagent-mcp-follow-"));
		savedEnv = Object.fromEntries(directoryEnvKeys.map(key => [key, process.env[key]]));
		setAgentDir(workDir);
		manager = new MCPManager(workDir, async () => ({ configs: {}, sources: {}, exaApiKeys: [] }));
		authStorage = createInMemoryAuthStorage();
		registry = new ModelRegistry(authStorage, path.join(workDir, "models.yml"));
		serveChild = undefined;
		server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				if (!serveChild) throw new Error("MCP-follow request arrived before the child was ready");
				return serveChild(request);
			},
		});
		registry.registerProvider(provider, {
			api: "openai-completions",
			baseUrl: `${server.url.origin}/v1`,
			apiKey: "local-fixture-key",
			models: [
				{
					id: "child",
					name: "MCP-follow fixture",
					reasoning: true,
					thinking: { mode: "effort", efforts: [Effort.Low, Effort.High] },
					compat: { supportsReasoningEffort: true, thinkingFormat: "openai" },
					input: ["text"],
					contextWindow: 100_000,
					maxTokens: 1024,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				},
			],
		});
		settings = Settings.isolated({
			modelRoles: { mcp_fixture: modelSelector },
			enabledModels: [`${provider}/child`],
			"retry.enabled": false,
			"retry.modelFallback": false,
			"compaction.enabled": false,
			"todo.enabled": false,
			"autolearn.enabled": false,
			"advisor.enabled": false,
			"prewalk.enabled": false,
			"features.unexpectedStopDetection": "none",
			"task.agentIdleTtlMs": 0,
		});
		networkCalls = 0;
		originalFetch = globalThis.fetch;
		const deniedFetch: typeof fetch = Object.assign(
			async (input: FetchInput, init?: RequestInit) => {
				const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
				if (new URL(url).origin === server.url.origin) return originalFetch(input, init);
				networkCalls++;
				throw new Error("Network disabled outside the MCP-follow fixture");
			},
			{ preconnect: () => {} },
		);
		globalThis.fetch = deniedFetch;
	});

	afterEach(async () => {
		const activeRuns = runs.splice(0);
		for (const run of activeRuns) run.controller.abort(new Error("MCP-follow fixture teardown"));
		await manager.disconnectAll();
		await Promise.all(activeRuns.map(run => run.completion));
		await Promise.all(transports.splice(0));
		for (const session of sessions.splice(0)) await session.dispose();
		await AgentLifecycleManager.global().dispose();
		server.stop(true);
		globalThis.fetch = originalFetch;
		vi.restoreAllMocks();
		registry.unregisterProvider(provider);
		authStorage.close();
		AgentStorage.close();
		closeModelCache();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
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
		removeSyncWithRetries(workDir);
	});

	/** Observe completed mutations on an actual SDK child, without replacing its tools or model guards. */
	function followingChild(
		onPrompt: (child: {
			session: AgentSession;
			refreshedWith: (names: string[], absent?: string[]) => Promise<void>;
		}) => Promise<void>,
		duringCreation?: () => Promise<void>,
	) {
		let session: AgentSession | undefined;
		let refreshCalls = 0;
		let promptCount = 0;
		const initialTools: string[] = [];
		const refreshed: string[][] = [];
		const waiters: Array<{
			names: string[];
			absent: string[];
			resolve: () => void;
			reject: (error: unknown) => void;
		}> = [];
		const covers = (tools: string[], names: string[], absent: string[]) =>
			names.every(name => tools.includes(name)) && absent.every(name => !tools.includes(name));
		const refreshedWith = (names: string[], absent: string[] = []): Promise<void> => {
			const latest = refreshed.at(-1);
			if (latest && covers(latest, names, absent)) return Promise.resolve();
			const { promise, resolve, reject } = Promise.withResolvers<void>();
			waiters.push({ names, absent, resolve, reject });
			return promise;
		};
		const getSession = (): AgentSession => {
			if (!session) throw new Error("The MCP-follow child has not been created");
			return session;
		};
		const createSession = sdkModule.createAgentSession;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			const created = await createSession({
				...options,
				agentDir: workDir,
				disableExtensionDiscovery: true,
				slashCommands: [],
				skipPythonPreflight: true,
			});
			const liveSession = created.session;
			session = liveSession;
			sessions.push(liveSession);
			initialTools.push(...liveSession.getEnabledToolNames());
			const refreshMCPTools = liveSession.refreshMCPTools.bind(liveSession);
			vi.spyOn(liveSession, "refreshMCPTools").mockImplementation(async tools => {
				refreshCalls++;
				try {
					await refreshMCPTools(tools);
				} catch (error) {
					for (const waiter of waiters.splice(0)) waiter.reject(error);
					throw error;
				}
				const names = liveSession.getEnabledToolNames();
				refreshed.push(names);
				for (const waiter of waiters.splice(0)) {
					if (covers(names, waiter.names, waiter.absent)) waiter.resolve();
					else waiters.push(waiter);
				}
			});
			// The executor subscribed before minting proxies, but cannot bind until this SDK call returns.
			await duringCreation?.();
			return created;
		});
		serveChild = request => {
			const transport = (async () => {
				const onAbort = () => {
					for (const waiter of waiters.splice(0)) {
						waiter.reject(request.signal.reason ?? new Error("MCP-follow child aborted"));
					}
				};
				request.signal.addEventListener("abort", onAbort, { once: true });
				try {
					request.signal.throwIfAborted();
					const body = (await request.json()) as { model: string; reasoning_effort?: string };
					expect(body.model).toBe("child");
					expect(body.reasoning_effort).toBe("low");
					if (++promptCount !== 1) throw new Error("The MCP-follow fixture expected one child prompt");
					await onPrompt({ session: getSession(), refreshedWith });
					request.signal.throwIfAborted();
					return new Response(
						'data: {"id":"mcp-follow","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"mcp-follow-yield","type":"function","function":{"name":"yield","arguments":"{\\"data\\":{\\"ok\\":true}}"}}]},"finish_reason":null}]}\n\n' +
							'data: {"id":"mcp-follow","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n',
						{ headers: { "content-type": "text/event-stream" } },
					);
				} catch (error) {
					return Response.json(
						{ error: { message: error instanceof Error ? (error.stack ?? error.message) : String(error) } },
						{ status: 500 },
					);
				} finally {
					request.signal.removeEventListener("abort", onAbort);
				}
			})();
			transports.push(transport);
			return transport;
		};
		return {
			getSession,
			initialTools,
			refreshed,
			refreshCalls: () => refreshCalls,
			run: (id: string, customTools?: CustomTool[]) => {
				const controller = new AbortController();
				const completion = runSubprocess(
					executorOptions({
						// The fixture child answers through `yield`, which only a schema-bound run has.
						outputSchema: {},
						cwd: workDir,
						id,
						signal: controller.signal,
						agent: { ...taskAgent, tools: ["yield"] },
						settings,
						modelRegistry: registry,
						modelOverride: "@mcp_fixture",
						perCallModelGrants: { settings, agentName: taskAgent.name },
						thinkingLevel: ThinkingLevel.Low,
						mcpManager: manager,
						customTools,
						contextFiles: [],
						skills: [],
						rules: [],
						promptTemplates: [],
						preloadedPreparedExtensions: [],
						preloadedCustomToolPaths: [],
						enableIrc: false,
						keepAlive: false,
					}),
				);
				runs.push({ controller, completion });
				return completion;
			},
		};
	}

	it("rebinds a live subagent's MCP tools when the parent adds a server and reloads mid-run", async () => {
		await connectReady({ alpha: fixtureConfig() });
		const child = followingChild(async ({ session, refreshedWith }) => {
			expect(session.getEnabledToolNames()).toContain(toolOf("alpha"));
			expect(session.getEnabledToolNames()).not.toContain(toolOf("bravo"));
			// `/mcp add bravo` then `/mcp reload` in the parent while the child streams.
			await manager.disconnectAll();
			await refreshedWith([], [toolOf("alpha")]);
			await connectReady({ alpha: fixtureConfig(), bravo: fixtureConfig() });
			await refreshedWith([toolOf("alpha"), toolOf("bravo")]);
		});

		const result = await child.run("mcp-follow-reload");

		expect(result.error).toBeUndefined();
		expect(result.exitCode).toBe(0);
		expect(child.refreshed.at(-1)).toContain(toolOf("alpha"));
		expect(child.refreshed.at(-1)).toContain(toolOf("bravo"));
		expect(child.getSession().isDisposed).toBe(true);

		// Real session teardown releases the subscription, rather than manually invoking a captured disposer.
		const refreshCount = child.refreshCalls();
		await manager.disconnectAll();
		expect(child.refreshCalls()).toBe(refreshCount);
		expect(networkCalls).toBe(0);
	}, 20_000);

	it("replays a manager change that lands while the subagent session is still being created", async () => {
		const child = followingChild(
			async ({ session, refreshedWith }) => {
				await refreshedWith([toolOf("alpha")]);
				expect(session.getToolByName(toolOf("alpha"))).toBeDefined();
			},
			async () => {
				// The server finishes connecting after proxies were minted but before the executor can bind.
				await connectReady({ alpha: fixtureConfig() });
			},
		);

		const result = await child.run("mcp-follow-startup");

		expect(result.error).toBeUndefined();
		expect(result.exitCode).toBe(0);
		expect(child.initialTools).not.toContain(toolOf("alpha"));
		expect(child.refreshed.at(-1)).toContain(toolOf("alpha"));
		expect(networkCalls).toBe(0);
	}, 20_000);

	it("never rebinds an MCP proxy over an explicitly supplied same-name child tool", async () => {
		const kernelResult = "kernel-defined tool ran";
		let kernelCalls = 0;
		// Kernel-defined tools may carry `mcp__…` names; the child's own tool must keep the name on reload.
		const kernelTool: CustomTool = {
			name: toolOf("alpha"),
			label: toolOf("alpha"),
			description: "Kernel-defined tool sharing an MCP tool's minted name.",
			parameters: { type: "object", properties: {} },
			execute: async () => {
				kernelCalls++;
				return { content: [{ type: "text", text: kernelResult }] };
			},
		};
		const siblingProxy = createMCPToolName("alpha", manyToolName(1));
		await connectReady({ alpha: fixtureConfig() });
		const child = followingChild(async ({ session, refreshedWith }) => {
			const runKernelTool = async () => {
				const tool = session.getToolByName(toolOf("alpha"));
				if (!tool) throw new Error("The child's same-name kernel tool is missing");
				const result = await tool.execute(`kernel-${kernelCalls}`, {});
				expect(result.content.map(part => (part.type === "text" ? part.text : "")).join("")).toBe(kernelResult);
			};
			await runKernelTool();
			await manager.disconnectAll();
			await refreshedWith([], [siblingProxy]);
			await connectReady({ alpha: fixtureConfig() });
			await refreshedWith([siblingProxy]);
			expect(session.getToolByName(siblingProxy)).toBeDefined();
			await runKernelTool();
		});

		const result = await child.run("mcp-follow-collision", [kernelTool]);

		expect(result.error).toBeUndefined();
		expect(result.exitCode).toBe(0);
		expect(kernelCalls).toBe(2);
		expect(networkCalls).toBe(0);
	}, 20_000);
});

describe("runSubprocess scopes MCP servers by the agent's `mcp:`", () => {
	const FIXTURE_PATH = path.join(import.meta.dir, "..", "fixtures", "many-tools-mcp.ts");
	const fixtureConfig = (): MCPStdioServerConfig => ({
		type: "stdio",
		command: process.execPath,
		args: [FIXTURE_PATH],
	});
	const toolOf = (server: string) => createMCPToolName(server, manyToolName(0));
	/** A child that accepts the follower's MCP rebinds a late server announcement may trigger. */
	const child = () =>
		fakeSession({
			onPrompt: fake => fake.emit(yieldEnd()),
			extra: { refreshMCPTools: async () => {}, addDisposer: () => {} },
		});
	let workDir: string;
	let manager: MCPManager;

	beforeEach(async () => {
		workDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-subagent-mcp-scope-"));
		manager = new MCPManager(workDir);
		await manager.connectServers({ alpha: fixtureConfig(), bravo: fixtureConfig() }, {});
		expect(await manager.waitForStartup(0)).toEqual({ connected: ["alpha", "bravo"], pending: [], failed: [] });
	});

	afterEach(async () => {
		await manager.disconnectAll();
		removeSyncWithRetries(workDir);
	});

	it("gives the child only its declared servers' tools", async () => {
		const { result, forwarded } = await spawnWith(
			{ mcpManager: manager, agent: { ...taskAgent, mcp: ["bravo"] } },
			child(),
		);

		expect(result.exitCode).toBe(0);
		const names = forwarded?.mcpTools?.map(tool => tool.name) ?? [];
		expect(names).toContain(toolOf("bravo"));
		expect(names.some(name => name.startsWith("mcp__alpha__"))).toBe(false);
	}, 20_000);

	it("gives a child declaring `mcp: none` no MCP at all", async () => {
		const { result, forwarded } = await spawnWith({ mcpManager: manager, agent: { ...taskAgent, mcp: [] } }, child());

		expect(result.exitCode).toBe(0);
		expect(forwarded?.mcpTools).toBeUndefined();
		expect(forwarded?.enableMCP).toBe(false);
	}, 20_000);

	it("lets `task.agentMcp` replace the frontmatter declaration either way", async () => {
		const settings = Settings.isolated({ "task.agentMcp": { task: "*", other: "none" } });
		const widened = await spawnWith({ mcpManager: manager, settings, agent: { ...taskAgent, mcp: [] } }, child());
		const names = widened.forwarded?.mcpTools?.map(tool => tool.name) ?? [];
		expect(names).toEqual(expect.arrayContaining([toolOf("alpha"), toolOf("bravo")]));

		const narrowed = await spawnWith(
			{ mcpManager: manager, settings, agent: { ...taskAgent, name: "other" } },
			child(),
		);
		expect(narrowed.forwarded?.enableMCP).toBe(false);
	}, 20_000);

	it("rejects a malformed `task.agentMcp` entry at load instead of guessing", () => {
		expect(() => Settings.isolated({ "task.agentMcp": { scout: 42 } })).toThrow("Invalid task.agentMcp.scout");
	});

	it("never lets a nested child see a server its spawner could not", async () => {
		const { result, forwarded } = await spawnWith(
			{ mcpManager: scopeMCPManager(manager, ["alpha"]), agent: { ...taskAgent, mcp: ["alpha", "bravo"] } },
			child(),
		);

		expect(result.exitCode).toBe(0);
		const names = forwarded?.mcpTools?.map(tool => tool.name) ?? [];
		expect(names).toContain(toolOf("alpha"));
		expect(names.some(name => name.startsWith("mcp__bravo__"))).toBe(false);
		expect(forwarded?.mcpServers).toEqual(["alpha"]);
	}, 20_000);
});

describe("runSubprocess names the main session of its subagent tree", () => {
	const ROOT_SESSION_ID = "root-session";

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
	});
	afterEach(() => {
		AgentRegistry.resetGlobalForTests();
	});

	it("records on a spawn the root its spawning session passes on: a main session's own id, a root its session holds, else none", async () => {
		// Regression: a subagent's record names no main session, or a subagent session spawned under none passes its own
		// session id on, so the subagent tree's cost leaves the agent out once nothing observes it (and in a run with no
		// session file), or places it in a main session that does not exist.
		const passedOn = [
			// The main session's task tool passes the main session's own id.
			spawnRootSessionId({ taskDepth: 0, getSessionId: () => ROOT_SESSION_ID }),
			// A session at depth 0 that holds a root (an advisor's) passes that root on, not its own session id.
			spawnRootSessionId({
				taskDepth: 0,
				getSessionId: () => `${ROOT_SESSION_ID}-advisor`,
				getRootSessionId: () => ROOT_SESSION_ID,
			}),
			// A subagent session spawned under none passes none on.
			spawnRootSessionId({ taskDepth: 1, getSessionId: () => "orphan-session", getRootSessionId: () => undefined }),
		];
		expect(passedOn).toEqual([ROOT_SESSION_ID, ROOT_SESSION_ID, undefined]);

		mockCreateAgentSession(options => {
			// The SDK registers the session's agent before the executor records anything on it.
			AgentRegistry.global().register({
				id: options.agentId!,
				displayName: "task",
				kind: "sub",
				parentId: options.parentAgentId,
				session: null,
				sessionFile: null,
			});
			return yieldingSession().session;
		});
		const unrooted = await runSubprocess(executorOptions({ id: "Unrooted", rootSessionId: passedOn[2] }));
		expect(unrooted.exitCode).toBe(0);
		expect(AgentRegistry.global().get("Unrooted")?.history?.rootSessionId).toBeUndefined();
	}, 30_000);

	describe("through a revive", () => {
		const MOCK_API_SOURCE = "test/executor-pass-through-root-session";
		/** The grandchild's assignment: no other prompt holds it, so it marks the grandchild's own requests. */
		const GRANDCHILD_TASK = `omp-test-grandchild-${Bun.randomUUIDv7("hex")}`;
		let restoreDirs: () => void;
		let savedHome: string | undefined;
		let scratch: string;

		beforeEach(async () => {
			restoreDirs = __saveDirsForTests();
			savedHome = process.env.HOME;
			scratch = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-root-session-revive-"));
			const home = path.join(scratch, "home");
			await fs.promises.mkdir(home, { recursive: true });
			restoreEnvValue("HOME", home);
			vi.spyOn(os, "homedir").mockReturnValue(home);
			setAgentDir(path.join(home, ".omp", "agent"));
			AgentLifecycleManager.resetGlobalForTests();
			registerMockApi(MOCK_API_SOURCE);
		}, 15_000);

		afterEach(async () => {
			try {
				await AgentLifecycleManager.global().dispose();
				AgentLifecycleManager.resetGlobalForTests();
				unregisterCustomApis(MOCK_API_SOURCE);
			} finally {
				restoreEnvValue("HOME", savedHome);
				// The outer hook restores os.homedir later; don't resolve daemon paths from it here.
				restoreDirs();
				AgentStorage.close();
				closeModelCache();
				await removeWithRetries(scratch);
			}
		}, 15_000);

		/** The text of every user message `context` sends. */
		function userText(context: Context): string {
			return context.messages
				.map(message => {
					if (message.role !== "user") return "";
					if (typeof message.content === "string") return message.content;
					return message.content.map(part => (part.type === "text" ? part.text : "")).join("");
				})
				.join("\n");
		}

		/**
		 * Runs `Child` under main session `rootSessionId` on a mock model to a finished keep-alive state, then parks it.
		 * Woken by a message, the child's model calls `task` once, so its real task tool spawns a grandchild, whose
		 * one request costs 0.5.
		 */
		async function spawnAndPark(rootSessionId: string) {
			const cwd = path.join(scratch, "home", "work");
			const artifactsDir = path.join(scratch, "artifacts");
			await fs.promises.mkdir(cwd, { recursive: true });
			await fs.promises.mkdir(artifactsDir, { recursive: true });
			const authStorage = createInMemoryAuthStorage();
			authStorage.keys.setRuntime("mock", "test-key");
			const modelRegistry = new ModelRegistry(authStorage);
			let woken = false;
			let spawned = false;
			const wakeRequested = Promise.withResolvers<void>();
			const mock = createMockModel({
				handler: context => {
					// Side requests (a spawn's tiny-model label) carry no tools.
					if (!context.tools?.length) return { content: ["Label"] };
					if (userText(context).includes(GRANDCHILD_TASK)) {
						return { content: ["Reported."], usage: { cost: { total: 0.5 } } };
					}
					// The bundled task agent reports in a message: no output schema, so no `yield`.
					if (!woken) return { content: ["done"] };
					wakeRequested.resolve();
					if (spawned) return { content: ["ack"] };
					spawned = true;
					return {
						content: [
							{
								type: "toolCall",
								name: "task",
								arguments: { agent: "task", name: "Grand", task: GRANDCHILD_TASK, solutionSpace: "One line." },
							},
						],
					};
				},
			});
			const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
			vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
			// A revive restores the journal's serving model by exact identity lookup.
			const catalogFind = modelRegistry.find.bind(modelRegistry);
			vi.spyOn(modelRegistry, "find").mockImplementation((provider, id) =>
				provider === mock.provider && id === mock.id ? mock : catalogFind(provider, id),
			);
			const settings = Settings.isolated({
				// No TTL timer: the test parks explicitly through the same path the timer takes.
				"task.agentIdleTtlMs": 0,
				// The child spawns the grandchild: the default depth (1) gives only the main session a `task` tool.
				"task.maxRecursionDepth": 2,
				"compaction.enabled": false,
				"retry.enabled": false,
				"todo.enabled": false,
				"todo.reminders": false,
				"advisor.enabled": false,
				modelRoles: { default: "mock/mock-model" },
			});
			try {
				const child = await runSubprocess({
					cwd,
					artifactsDir,
					// It may spawn, so its task tool can start the grandchild.
					agent: { ...taskAgent, spawns: "*" },
					task: "report done",
					index: 0,
					id: "Child",
					modelOverride: "mock/mock-model",
					authStorage,
					modelRegistry,
					settings,
					enableLsp: false,
					enableMCP: false,
					enableIrc: false,
					parentAgentId: MAIN_AGENT_ID,
					rootSessionId,
				});
				expect(child.exitCode).toBe(0);
				await AgentLifecycleManager.global().park("Child");
			} catch (error) {
				authStorage.close();
				throw error;
			}
			return {
				cwd,
				authStorage,
				modelRegistry,
				settings,
				/** Wakes the revived child with a message, as a peer would, and waits out the turn it runs. */
				async wake(session: AgentSession): Promise<void> {
					woken = true;
					await session.deliverIrcMessage({
						id: "irc-wake",
						from: MAIN_AGENT_ID,
						to: "Child",
						body: "Spawn one subagent.",
						ts: 1,
					});
					await wakeRequested.promise;
					await session.agent.waitForIdle();
					const manager = session.asyncJobManager;
					const job = manager?.getAllJobs({ ownerId: "Child" }).find(row => row.type === "task");
					if (!manager || !job) throw new Error("The revived child did not schedule Grand");
					manager.acknowledgeDeliveries([job.id]);
					await job.promise;
					expect(job.status, job.errorText).toBe("completed");
				},
				close: () => authStorage.close(),
			};
		}

		/** The subagent the child's task tool spawned. */
		function grandchild(): AgentRef | undefined {
			return AgentRegistry.global()
				.list()
				.find(ref => ref.parentId === "Child");
		}

		it("hands a cold-revived child the root its record names, not the live one, so its grandchild joins that tree", async () => {
			// Regression: a subagent revived from its transcript passes on no root, or the live main session's after a
			// `/new`, so a subagent it spawns leaves the subagent tree cost of the session it belongs to.
			const run = await spawnAndPark(ROOT_SESSION_ID);
			let revived: AgentSession | undefined;
			try {
				const ref = AgentRegistry.global().get("Child");
				if (!ref) throw new Error("Child is not registered");
				// The reviver a restarted process builds; its live main session is another one, as after a `/new`.
				const owner = {
					sessionManager: {
						getCwd: () => run.cwd,
						getArtifactManager: () => undefined,
						getSessionId: () => "live-session",
					},
					effectiveExtensionRoots: { explicit: [], mode: "merge", configured: [], configuredLevel: "user" },
				} as unknown as AgentSession;
				const reviver = await createPersistedSubagentReviverFactory({
					session: owner,
					authStorage: run.authStorage,
					modelRegistry: run.modelRegistry,
					settings: run.settings,
					enableLsp: false,
				})(ref);
				if (typeof reviver !== "function") throw new Error("Expected a persisted reviver");
				revived = localSession(await reviver(ref));
				await run.wake(revived);

				expect(grandchild()?.history?.rootSessionId).toBe(ROOT_SESSION_ID);
			} finally {
				await revived?.dispose();
				run.close();
			}
		}, 60_000);
	});
});
