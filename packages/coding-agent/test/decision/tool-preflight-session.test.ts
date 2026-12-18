import { createMCPToolName } from "../../src/mcp/tool-bridge";
import { afterEach, describe, expect, it } from "bun:test";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Type } from "@sinclair/typebox";
import { Settings } from "../../src/config/settings";
import { ModelRegistry } from "../../src/config/model-registry";
import { AgentSession } from "../../src/session/agent-session";
import { AuthStorage } from "../../src/session/auth-storage";
import { SessionManager } from "../../src/session/session-manager";
import { toolPreflightRecords } from "../../src/slash-commands/builtin-decision";
import { convertToLlm } from "../../src/session/messages";
import type { ExtensionRunner } from "../../src/extensibility/extensions";
import type { ToolCommandState } from "../../src/tools/tool-commands";
import { cfgDecisionToolsCodeModeServers } from "../../src/decision/settings";
import { cfgJudgmentPrivacyMode } from "../../src/judgment/settings";
import {
	cfgDecisionBackend,
	cfgDecisionToolsLog,
	cfgDecisionToolsMode,
} from "@oh-my-pi/pi-coding-agent/decision/settings";

const sessions: AgentSession[] = [];
const auths: AuthStorage[] = [];
afterEach(async () => {
	for (const session of sessions.splice(0)) await session.dispose();
	for (const auth of auths.splice(0)) auth.close();
});
async function fixture(mode: "off" | "shadow" | "suggest" | "automatic", extensionRunner?: ExtensionRunner) {
	const auth = await AuthStorage.create(":memory:");
	auths.push(auth);
	auth.keys.setRuntime("anthropic", "test-key");
	let executions = 0;
	const makeTool = (name: string, description: string): AgentTool => ({
		name,
		label: name,
		description,
		loadMode: "discoverable",
		parameters: Type.Object({ node: Type.String() }),
		execute: async () => {
			executions++;
			return { content: [{ type: "text", text: "never run by preflight" }], details: {} };
		},
	});
	const inspect = makeTool("inspect_node", "UNIQUE_INSPECT_CONTRACT: Inspect CPU and memory on the node.");
	const unrelated = makeTool("write_invoice", "UNIQUE_INVOICE_CONTRACT: Send an invoice.");
	const read = { ...makeTool("read", "Read an internal resource"), loadMode: "essential" as const };
	const bash = { ...makeTool("bash", "Run a shell command"), loadMode: "essential" as const };
	const tools = new Map([read, bash, inspect, unrelated].map(tool => [tool.name, tool]));
	const toolCommands: ToolCommandState = {
		tools,
		mountedNames: new Set([inspect.name, unrelated.name]),
		builtInNames: new Set(),
		isActive: name => name === "read" || name === "bash",
	};
	const requests: string[] = [];
	const mock = createMockModel({ responses: Array.from({ length: 6 }, () => ({ content: ["Done"] })) });
	const agent = new Agent({
		convertToLlm,
		getApiKey: () => "test-key",
		initialState: {
			model: getBundledModel("anthropic", "claude-sonnet-4-5")!,
			systemPrompt: ["Stable prefix"],
			tools: [read, bash],
			messages: [],
		},
		streamFn: (model, context, options) => {
			requests.push(JSON.stringify(context.messages));
			return mock.stream(model, context, options);
		},
	});
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		modelRegistry: new ModelRegistry(auth),
		settings: Settings.isolated({
			"compaction.enabled": false,
			"decision.backend": "deterministic",
			"decision.tools.mode": mode,
		}),
		toolRegistry: tools,
		toolCommands,
		skills: [],
		extensionRunner,
	});
	sessions.push(session);
	return { session, agent, requests, inspect, tools, toolCommands, executed: () => executions };
}
function contracts(session: AgentSession) {
	return session.messages.filter(
		message => message.role === "custom" && message.customType === "decision-tool-contract",
	);
}
describe("tool contracts at the real model request boundary", () => {
	it("preloads the authoritative selected contract without executing tools or changing native tools or prefix", async () => {
		const f = await fixture("automatic");
		const nativeNames = f.agent.state.tools.map(tool => tool.name);
		await f.session.prompt("Inspect `inspect_node` on Controller");
		expect(f.requests[0]).toContain("UNIQUE_INSPECT_CONTRACT");
		expect(f.requests[0]).toContain("<node> <STRING>");
		expect(f.requests[0]).not.toContain("UNIQUE_INVOICE_CONTRACT");
		expect(f.executed()).toBe(0);
		expect(f.agent.state.tools.map(tool => tool.name)).toEqual(nativeNames);
		expect(f.agent.state.systemPrompt).toEqual(["Stable prefix"]);
	});
	it("deduplicates active contracts but reloads them after compaction", async () => {
		const f = await fixture("automatic");
		await f.session.prompt("Inspect `inspect_node`");
		await f.session.prompt("Inspect `inspect_node` again");
		expect(contracts(f.session)).toHaveLength(1);
		f.agent.replaceMessages(
			f.agent.state.messages.filter(
				message => message.role !== "custom" || message.customType !== "decision-tool-contract",
			),
		);
		await f.session.prompt("Inspect `inspect_node` once more");
		expect(f.requests[2]).toContain("UNIQUE_INSPECT_CONTRACT");
		expect(contracts(f.session)).toHaveLength(1);
	});
	it("refreshes changed same-name contracts instead of reusing stale argument schemas", async () => {
		const f = await fixture("automatic");
		await f.session.prompt("Use `inspect_node`");
		f.tools.set("inspect_node", { ...f.inspect, parameters: Type.Object({ hostId: Type.Number() }) });
		await f.session.prompt("Use `inspect_node` again");
		expect(contracts(f.session)).toHaveLength(2);
		expect(f.requests[1]).toContain("<hostId> <NUMBER>");
	});
	for (const mode of ["off", "shadow", "suggest"] as const) {
		it(`${mode} never preloads full contracts`, async () => {
			const f = await fixture(mode);
			await f.session.prompt("Inspect `inspect_node`");
			expect(contracts(f.session)).toHaveLength(0);
			expect(f.requests[0]).not.toContain("UNIQUE_INSPECT_CONTRACT");
			expect(f.executed()).toBe(0);
		});
	}
	it("does not expose disabled or unmounted registered contracts", async () => {
		const f = await fixture("automatic");
		f.toolCommands.mountedNames.delete("inspect_node");
		await f.session.prompt("Inspect `inspect_node`");
		expect(f.requests[0]).not.toContain("UNIQUE_INSPECT_CONTRACT");
	});
	it("drops staged contracts if the registry changes before delivery", async () => {
		const extensionRunner = {
			emitBeforeAgentStart: async () => {
				f.tools.set("inspect_node", { ...f.inspect, description: "replacement" });
				return {};
			},
			emit: async () => undefined,
		} as unknown as ExtensionRunner;
		const f = await fixture("automatic", extensionRunner);
		await f.session.prompt("Inspect `inspect_node`");
		expect(f.requests[0]).not.toContain("UNIQUE_INSPECT_CONTRACT");
	});
	it("drops staged contracts if the effective mode is lowered before delivery", async () => {
		const extensionRunner = {
			emitBeforeAgentStart: async () => {
				cfgDecisionToolsMode.override(f.session.settings, "off");
				return {};
			},
			emit: async () => undefined,
		} as unknown as ExtensionRunner;
		const f = await fixture("automatic", extensionRunner);
		await f.session.prompt("Inspect `inspect_node`");
		expect(f.requests[0]).not.toContain("UNIQUE_INSPECT_CONTRACT");
	});
});

describe("actual delivery telemetry", () => {
	it("records loaded and reused contracts without persisting the user request in the trace", async () => {
		const f = await fixture("automatic");
		await f.session.prompt("Inspect `inspect_node` PRIVATE_TASK_MARKER");
		await f.session.prompt("Inspect `inspect_node` again");
		const records = toolPreflightRecords(f.session.sessionManager);
		expect(records).toHaveLength(2);
		expect(records[0].loaded).toEqual(["inspect_node"]);
		expect(records[1].reused).toEqual(["inspect_node"]);
		expect(JSON.stringify(records)).not.toContain("PRIVATE_TASK_MARKER");
	});
	it("does not claim delivery after a pre-delivery mode downgrade", async () => {
		const extensionRunner = {
			emitBeforeAgentStart: async () => {
				cfgDecisionToolsMode.override(f.session.settings, "off");
				return {};
			},
			emit: async () => undefined,
		} as unknown as ExtensionRunner;
		const f = await fixture("automatic", extensionRunner);
		await f.session.prompt("Inspect `inspect_node`");
		expect(toolPreflightRecords(f.session.sessionManager)).toEqual([]);
	});
	it("honors the feature-specific logging opt-out", async () => {
		const f = await fixture("automatic");
		cfgDecisionToolsLog.override(f.session.settings, "off");
		await f.session.prompt("Inspect `inspect_node`");
		expect(contracts(f.session)).toHaveLength(1);
		expect(toolPreflightRecords(f.session.sessionManager)).toEqual([]);
	});
});

it("delivers underlying Code Mode contracts and their mounted dispatcher schema in the first model request", async () => {
	const f = await fixture("automatic");
	f.toolCommands.mountedNames.clear();
	let executions = 0;
	const discovery: string[] = [];
	for (const [name, parameters] of [
		["listToolFiles", Type.Object({ query: Type.Optional(Type.String()), limit: Type.Optional(Type.Integer()) })],
		["readToolFile", Type.Object({ fileNames: Type.Optional(Type.Array(Type.String())) })],
		["executeToolCode", Type.Object({ code: Type.String() })],
	] as const) {
		const canonical = createMCPToolName("bifrost", name);
		f.tools.set(canonical, {
			name: canonical,
			label: name,
			description: name,
			parameters,
			loadMode: "discoverable",
			execute: async () => {
				if (name === "executeToolCode") executions++;
				else discovery.push(name);
				const text =
					name === "listToolFiles"
						? "# Discovery: Jev ranked shortlist, not exhaustive. requested=jev-latest actual=jev-1.13.0 catalogue=" +
							"b".repeat(64) +
							"\nservers/Netdata/list_nodes.pyi  # relevance=0.99; tool=Netdata.list_nodes"
						: "def list_nodes() -> dict: ...";
				return { content: [{ type: "text", text }], details: {} };
			},
		});
		f.toolCommands.mountedNames.add(canonical);
	}
	cfgDecisionBackend.override(f.session.settings, "typesafe");
	cfgDecisionToolsCodeModeServers.set(f.session.settings, ["bifrost"]);
	await f.session.prompt("Inspect the Controller server");
	expect(f.requests[0]).toContain("def list_nodes()");
	expect(f.requests[0]).toContain(createMCPToolName("bifrost", "executeToolCode") + " <code>");
	expect(f.requests[0]).toContain("<code> <STRING>");
	expect(discovery).toEqual(["listToolFiles", "readToolFile"]);
	expect(executions).toBe(0);
	expect(f.agent.state.tools.map(tool => tool.name)).toEqual(["read", "bash"]);
});

it("drops staged tool context when privacy changes before delivery", async () => {
	const extensionRunner = {
		emitBeforeAgentStart: async () => {
			cfgJudgmentPrivacyMode.set(f.session.settings, "no-network");
			return {};
		},
		emit: async () => undefined,
	} as unknown as ExtensionRunner;
	const f = await fixture("automatic", extensionRunner);
	await f.session.prompt("Inspect `inspect_node`");
	expect(contracts(f.session)).toEqual([]);
	expect(toolPreflightRecords(f.session.sessionManager)).toEqual([]);
});
