import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { callSessionTool } from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import { type CustomTool, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createSubagentSettings } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const mcpTool: CustomTool = {
	name: "mcp__fixture_probe",
	label: "Fixture probe",
	description: "Probe the fixture server.",
	parameters: type({ query: "string" }),
	mcpServerName: "fixture",
	mcpToolName: "probe",
	async execute() {
		return { content: [{ type: "text", text: "fixture" }] };
	},
};

const inactiveMcpTools = Array.from({ length: 20 }, (_, index): CustomTool => ({
	...mcpTool,
	name: `mcp__fixture_probe_${index}`,
	mcpToolName: `probe_${index}`,
	hidden: true,
}));

function baseOptions(cwd: string) {
	return {
		cwd,
		agentDir: cwd,
		model: getBundledModel("openai", "gpt-4o-mini"),
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableLsp: false,
		enableMCP: false,
		disableExtensionDiscovery: true,
		skipPythonPreflight: true,
		mcpTools: [mcpTool, ...inactiveMcpTools],
	};
}

function bridgeSession(session: AgentSession): ToolSession {
	return {
		cwd: session.sessionManager.getCwd(),
		hasUI: false,
		settings: session.settings,
		getSessionFile: () => session.sessionManager.getSessionFile() ?? null,
		getSessionSpawns: () => null,
		getToolByName: name => session.getToolByName(name),
		getToolForEvalBridge: name => session.getToolForEvalBridge(name),
		getEvalBridgeToolNames: () => session.getEvalBridgeToolNames(),
	};
}

describe("/tan prompt-cache tool presentation", () => {
	for (const toolCommands of [true, false]) {
		it(`preserves the parent's request tools with tool commands ${toolCommands ? "enabled" : "disabled"}`, async () => {
			using dir = TempDir.createSync("omp-tan-tools-");
			const cwd = dir.path();
			const settings = Settings.isolated({ "tools.commands": toolCommands, "marketplace.autoUpdate": "off" });
			const auth = createInMemoryAuthStorage();
			auth.keys.setRuntime("openai", "test-key");
			const base = {
				...baseOptions(cwd),
				modelRegistry: new ModelRegistry(auth, undefined, { settings }),
			};
			const { session: parent } = await createAgentSession({
				...base,
				settings,
				hasUI: true,
				sessionManager: SessionManager.inMemory(cwd),
			});
			try {
				const { session: child } = await createAgentSession({
					...base,
					settings: createSubagentSettings(settings),
					hasUI: false,
					systemPrompt: [...parent.systemPrompt],
					toolNames: parent.getEnabledToolNames(),
					mountedToolNames: parent.getMountedToolCommandNames(),
					evalBridgeSnapshot: parent.getEvalBridgeSnapshot(),
					advertiseHeadlessAsk: parent.getActiveToolNames().includes("ask"),
					parentTaskPrefix: "Tan-fixture",
					// As the real /tan spawn: with an owner, the default `task.pendingJobs` (handoff)
					// leaves the job scope as loose as the parent's, so `bash` reads the same.
					parentAgentId: parent.getAgentId() ?? MAIN_AGENT_ID,
					sessionManager: SessionManager.inMemory(cwd),
				});
				await child.setActiveToolPresentation(parent.getEnabledToolNames(), parent.getMountedToolCommandNames());
				try {
					const advertised = (session: typeof parent) =>
						session.agent.state.tools.map(tool => ({
							name: tool.name,
							description: tool.description,
							parameters: tool.parameters,
						}));
					if (toolCommands) expect(parent.getMountedToolCommandNames()).toContain(mcpTool.name);
					else expect(parent.getMountedToolCommandNames()).toEqual([]);
					expect(parent.getActiveToolNames()).toContain("ask");
					expect(child.getMountedToolCommandNames()).toEqual(parent.getMountedToolCommandNames());
					expect(child.systemPrompt).toEqual(parent.systemPrompt);
					expect(advertised(child)).toEqual(advertised(parent));
					expect(JSON.stringify(advertised(child))).toBe(JSON.stringify(advertised(parent)));
					expect(child.getEvalBridgeToolNames()).toEqual(parent.getEvalBridgeToolNames());
					for (const name of ["init_experiment", "run_experiment", "log_experiment", "update_notes"]) {
						expect(parent.getEvalBridgeToolNames()).toContain(name);
						expect(child.getToolForEvalBridge(name)?.name).toBe(name);
					}
					const inactiveMcp = inactiveMcpTools.at(-1)!;
					expect(parent.getEvalBridgeToolNames()).not.toContain(inactiveMcp.name);
					expect(parent.getEnabledToolNames()).not.toContain(inactiveMcp.name);
					expect(child.getEnabledToolNames()).not.toContain(inactiveMcp.name);
					expect(
						await callSessionTool(inactiveMcp.name, { query: "fork" }, { session: bridgeSession(child) }),
					).toBe("fixture");
					child.setPlanModeState({ enabled: true, planFilePath: "local://test-plan.md" });
					expect(child.getToolForEvalBridge(inactiveMcp.name)).toBeUndefined();
					child.setPlanModeState(undefined);
					expect(child.getToolForEvalBridge(inactiveMcp.name)?.name).toBe(inactiveMcp.name);
					// Run a real turn: the model calls the inherited ask with a schema-valid payload, so the
					// call goes through argument validation and tool execution in the agent loop.
					const mock = createMockModel({
						responses: [
							{
								content: [
									{
										type: "toolCall",
										id: "ask-fixture",
										name: "ask",
										arguments: {
											html: '<form><p>Which scope?</p><label><input type="radio" name="scope" value="narrow" checked> Narrow</label><label><input type="radio" name="scope" value="wide"> Wide</label></form>',
										},
									},
								],
							},
							{ content: ["Open question: which scope?"] },
						],
					});
					child.agent.streamFn = mock.stream;
					await child.prompt("Pick a scope.");
					const messages = child.agent.state.messages;
					const result = messages.find(
						message => message.role === "toolResult" && message.toolCallId === "ask-fixture",
					);
					if (result?.role !== "toolResult") throw new Error("The ask call produced no tool result");
					// The model gets a recoverable error instead of an aborted run, so the clone reaches its final answer.
					expect(result.isError).toBe(true);
					expect(mock.calls).toHaveLength(2);
					expect(messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
				} finally {
					await child.dispose();
				}
			} finally {
				await parent.dispose();
				auth.close();
			}
		}, 30_000);

		for (const restriction of ["explicit filter", "disabled tool"] as const) {
			it(`inherits eval's ${restriction} with tool commands ${toolCommands ? "enabled" : "disabled"}`, async () => {
				using dir = TempDir.createSync("@omp-tan-eval-restrictions-");
				const cwd = dir.path();
				const settings = Settings.isolated({ "tools.commands": toolCommands, "marketplace.autoUpdate": "off" });
				const base = baseOptions(cwd);
				const { session: parent } = await createAgentSession({
					...base,
					settings,
					hasUI: true,
					toolNames: restriction === "explicit filter" ? ["read", "eval"] : undefined,
					sessionManager: SessionManager.inMemory(cwd),
				});
				try {
					const inactiveMcp = inactiveMcpTools.at(-1)!;
					if (restriction === "disabled tool") {
						const enabled = parent.getEnabledToolNames();
						await parent.setActiveToolsByName([...enabled, inactiveMcp.name]);
						await parent.setActiveToolsByName(enabled);
					}
					expect(parent.getToolForEvalBridge(inactiveMcp.name)).toBeUndefined();
					const { session: child } = await createAgentSession({
						...base,
						settings: createSubagentSettings(settings),
						hasUI: false,
						systemPrompt: [...parent.systemPrompt],
						toolNames: parent.getEnabledToolNames(),
						mountedToolNames: parent.getMountedToolCommandNames(),
						evalBridgeSnapshot: parent.getEvalBridgeSnapshot(),
						parentTaskPrefix: "Tan-restrictions",
						sessionManager: SessionManager.inMemory(cwd),
					});
					try {
						await child.setActiveToolPresentation(
							parent.getEnabledToolNames(),
							parent.getMountedToolCommandNames(),
						);
						expect(child.getEvalBridgeToolNames()).toEqual(parent.getEvalBridgeToolNames());
						expect(child.getToolForEvalBridge(inactiveMcp.name)).toBeUndefined();
						await expect(
							callSessionTool(inactiveMcp.name, { query: "fork" }, { session: bridgeSession(child) }),
						).rejects.toThrow(`${inactiveMcp.name} is disabled in this session`);
						if (restriction === "disabled tool") {
							const allowed = inactiveMcpTools[0]!;
							expect(
								await callSessionTool(allowed.name, { query: "fork" }, { session: bridgeSession(child) }),
							).toBe("fixture");
						}
					} finally {
						await child.dispose();
					}
				} finally {
					await parent.dispose();
				}
			}, 30_000);
		}
	}
});
