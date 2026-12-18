/**
 * A kept-alive subagent that handed off through prewalk and then parked must revive on
 * the handoff target, not on the model it was spawned with, and must not re-arm the
 * consumed handoff.
 */
import { expect, it, vi } from "bun:test";
import { Effort } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { EPHEMERAL_MODEL_CHANGE_ROLE } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import {
	mockPrewalkModels,
	prewalkPlanner,
	prewalkThinking,
	quietWorkerSettings,
	useMockWorkspace,
} from "../helpers/Ucodingagen10";

const AGENT_ID = "HandedOff";
const MOCK_API_SOURCE = "test/parked-subagent-prewalk-revive";
const workspace = useMockWorkspace("omp-prewalk-revive-", MOCK_API_SOURCE, { headless: true });

it.each([false, true])(
	"revives a parked subagent on its prewalk handoff target, keeping its todo list and not re-arming (route-only=%s)",
	async routeOnly => {
		const cwd = workspace.join("home", "work");
		const artifactsDir = workspace.join("artifacts");

		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("mock", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		if (routeOnly) {
			authStorage.keys.setRuntime("openrouter", "test-key");
			vi.spyOn(globalThis, "fetch").mockRejectedValue(
				new Error("Unexpected network request in routed prewalk fixture"),
			);
		}
		const { requests, sourceSelector, targetSelector, targetModel } = mockPrewalkModels(
			modelRegistry,
			cwd,
			routeOnly,
			"explicit",
		);

		try {
			const result = await runSubprocess({
				outputSchema: {},
				cwd,
				artifactsDir,
				agent: {
					name: "task",
					description: "test",
					systemPrompt: "test",
					tools: ["read", "write", "todo"],
					source: "bundled",
				},
				task: "write out.txt",
				index: 0,
				id: AGENT_ID,
				modelOverride: `${sourceSelector}:medium`,
				authStorage,
				modelRegistry,
				settings: quietWorkerSettings({
					"task.agentPrewalk": { task: `${targetSelector}:${routeOnly ? "medium" : "high"}` },
					modelRoles: { default: sourceSelector },
				}),
				enableLsp: false,
				enableMCP: false,
				enableIrc: false,
			});
			expect(result.exitCode, JSON.stringify(result)).toBe(0);

			const handle = AgentRegistry.global().get(AGENT_ID)?.session;
			if (!handle) throw new Error("Expected a kept-alive subagent session");
			const live = localSession(handle);
			expect(live.model?.id).toBe(targetModel);
			expect(live.configuredThinkingLevel()).toBe(routeOnly ? Effort.Medium : Effort.High);
			if (routeOnly) {
				expect(requests.map(model => model.compat)).toMatchObject([
					{ openRouterRouting: { only: ["cerebras"] } },
					{ openRouterRouting: { only: ["cerebras"] } },
					{ openRouterRouting: { only: ["sambanova"] } },
				]);
				expect(
					live.sessionManager.getSessionLocalModelChange(),
					JSON.stringify(live.sessionManager.getBranch().filter(entry => entry.type === "model_change")),
				).toMatchObject({
					model: targetSelector,
					role: "prewalk",
				});
			}

			await AgentLifecycleManager.global().park(AGENT_ID);
			const revived = localSession(await AgentLifecycleManager.global().ensureLive(AGENT_ID));

			expect(revived.model?.id).toBe(targetModel);
			expect(revived.configuredThinkingLevel()).toBe(routeOnly ? Effort.Medium : Effort.High);
			if (routeOnly) {
				expect(revived.model?.compat).toMatchObject({ openRouterRouting: { only: ["sambanova"] } });
				expect(revived.sessionManager.getSessionLocalModelChange()).toMatchObject({
					model: targetSelector,
					role: "prewalk",
				});
			}
			expect(revived.getPrewalkState()).toBeUndefined();
			expect(revived.getActiveToolNames()).toContain("todo");
		} finally {
			authStorage.close();
		}
	},
	30_000,
);

it.each(
	["backup", "backup:low"].flatMap(backupId =>
		[
			{
				change: "a manual switch",
				ephemeral: false,
				afterRevival: "none",
				revivedOn: prewalkPlanner,
				revivedAgainOn: prewalkPlanner,
			},
			{
				change: "a runtime fallback",
				ephemeral: true,
				afterRevival: "none",
				revivedOn: backupId,
				revivedAgainOn: backupId,
			},
			{
				change: "a runtime fallback then /model",
				ephemeral: true,
				afterRevival: "model",
				revivedOn: backupId,
				revivedAgainOn: prewalkPlanner,
			},
			{
				change: "a runtime fallback then /switch",
				ephemeral: true,
				afterRevival: "switch",
				revivedOn: backupId,
				revivedAgainOn: prewalkPlanner,
			},
			{
				change: "a fallback back to primary",
				ephemeral: true,
				afterRevival: "primary",
				revivedOn: backupId,
				revivedAgainOn: prewalkPlanner,
			},
		].map(testCase => ({ ...testCase, backupId })),
	),
)(
	"revives a parked per-call worker twice with $backupId after $change",
	async ({ backupId, ephemeral, afterRevival, revivedOn, revivedAgainOn }) => {
		const cwd = workspace.join("home", "work");
		const artifactsDir = workspace.join("artifacts");

		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("mock", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const [exact, switched, manual] = [prewalkPlanner, backupId, "mock-manual"].map(id =>
			Object.assign(
				createMockModel({
					id,
					reasoning: true,
					handler: context =>
						(context.tools ?? []).some(tool => tool.name === "yield")
							? { content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data: "done" } }] }
							: { content: ["label"] },
				}),
				{ thinking: prewalkThinking },
			),
		);
		const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
		vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [
			exact,
			switched,
			manual,
			...catalogAvailable(kind),
		]);
		const catalogAll = modelRegistry.getAll.bind(modelRegistry);
		vi.spyOn(modelRegistry, "getAll").mockImplementation(() => [exact, switched, manual, ...catalogAll()]);
		vi.spyOn(modelRegistry, "awaitBackgroundRefresh").mockResolvedValue(undefined);
		// All models are operator-approved, so only the revive's model choice can move the worker.
		const settings = quietWorkerSettings({
			"modelPolicy.select": "on",
			"modelPolicy.fallback": "within-policy",
			modelRoles: { default: `mock/${prewalkPlanner}`, review: "mock/mock-manual", smol: `mock/${backupId}` },
		});

		try {
			const result = await runSubprocess({
				outputSchema: {},
				cwd,
				artifactsDir,
				agent: { name: "task", description: "test", systemPrompt: "test", tools: ["read"], source: "bundled" },
				task: "answer",
				index: 0,
				id: AGENT_ID,
				modelOverride: `mock/${prewalkPlanner}:medium`,
				perCallModelGrants: { settings, agentName: "task", agentSource: "bundled" },
				authStorage,
				modelRegistry,
				settings,
				enableLsp: false,
				enableMCP: false,
				enableIrc: false,
			});
			expect(result.exitCode).toBe(0);

			const handle = AgentRegistry.global().get(AGENT_ID)?.session;
			if (!handle) throw new Error("Expected a kept-alive subagent session");
			const live = localSession(handle);
			expect(live.model?.id).toBe(prewalkPlanner);
			// A manual switch is session-local and never moves a per-call worker; a runtime fallback
			// records an ephemeral change, the model the worker then actually runs.
			await live.setModelTemporary(switched, undefined, { ephemeral });
			expect(live.sessionManager.getBranch().findLast(entry => entry.type === "model_change")).toMatchObject({
				model: `mock/${backupId}`,
				role: ephemeral ? EPHEMERAL_MODEL_CHANGE_ROLE : "temporary",
			});

			await AgentLifecycleManager.global().park(AGENT_ID);
			const revived = localSession(await AgentLifecycleManager.global().ensureLive(AGENT_ID));

			expect(revived.model?.id).toBe(revivedOn);
			expect(revived.configuredThinkingLevel()).toBe(Effort.Medium);

			if (afterRevival === "model") await revived.setModel(manual);
			else if (afterRevival === "switch") await revived.setModelTemporary(manual);
			else if (afterRevival === "primary") await revived.setModelTemporary(exact, undefined, { ephemeral: true });

			await AgentLifecycleManager.global().park(AGENT_ID);
			const revivedAgain = localSession(await AgentLifecycleManager.global().ensureLive(AGENT_ID));

			expect(revivedAgain.model?.id).toBe(revivedAgainOn);
			expect(revivedAgain.configuredThinkingLevel()).toBe(Effort.Medium);
			expect(revivedAgain.sessionManager.getBranch().findLast(entry => entry.type === "model_change")).toMatchObject(
				{
					model: `mock/${revivedAgainOn}`,
					role: EPHEMERAL_MODEL_CHANGE_ROLE,
				},
			);
		} finally {
			authStorage.close();
		}
	},
	30_000,
);
