import { afterAll, describe, expect, it } from "bun:test";
import { Agent, type AgentTool, type AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { isEvalTimeoutControlEvent } from "@oh-my-pi/pi-coding-agent/eval/bridge-timeout";
import {
	disposePyToolBridge,
	ensurePyToolBridge,
	registerPyToolBridge,
} from "@oh-my-pi/pi-coding-agent/eval/py/tool-bridge";
import { createMCPToolName } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { isRecord } from "@oh-my-pi/pi-utils";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import { runPrelude } from "../eval/py/run-prelude";

const text = (value: string): AgentToolResult => ({ content: [{ type: "text", text: value }] });

function fakeTool(
	name: string,
	execute: (args: unknown) => Promise<AgentToolResult>,
	parameters: object = { type: "object" },
): AgentTool {
	return {
		name,
		label: name,
		description: name,
		parameters,
		execute: (_id: string, args: unknown) => execute(args),
	} as unknown as AgentTool;
}

function makeAgentSession(tools: AgentTool[], activeTools: AgentTool[] = tools) {
	const cwd = "/tmp/test";
	const settings = Settings.isolated({ "compaction.enabled": false });
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: activeTools, messages: [] },
		convertToLlm,
		streamFn: () => new AssistantMessageEventStream(),
	});
	const agentSession = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(cwd),
		settings,
		modelRegistry: {} as never,
		toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
	});
	const toolSession: ToolSession = {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings,
		getToolByName: name => agentSession.getToolByName(name),
		getToolForEvalBridge: name => agentSession.getToolForEvalBridge(name),
		getEvalBridgeToolNames: () => agentSession.getEvalBridgeToolNames(),
	};
	return { agentSession, toolSession };
}

/** A tool that records each call's arguments into `calls` and answers `result`. */
function recordingTool(name: string, calls: unknown[], result: AgentToolResult): AgentTool {
	return fakeTool(name, async args => {
		calls.push(args);
		return result;
	});
}

function makeMCPTool(serverName: string, toolName: string, calls: unknown[], result: AgentToolResult) {
	return {
		...recordingTool(createMCPToolName(serverName, toolName), calls, result),
		loadMode: "discoverable" as const,
		mcpServerName: serverName,
		mcpToolName: toolName,
		mcpReadOnlyHint: true,
	};
}

async function call(body: Record<string, unknown>, token?: string): Promise<Response> {
	const info = await ensurePyToolBridge();
	return await fetch(`${info.url}/v1/tool`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Authorization: `Bearer ${token ?? info.token}` },
		body: JSON.stringify(body),
	});
}

/** Registers `tools` under a fresh session id; returns that id and the unregister hook. */
function register(tools: AgentTool[], emitStatus?: (event: { op: string }) => void) {
	const session = `session-${crypto.randomUUID()}`;
	const toolSession = {
		getToolByName: (name: string) => tools.find(tool => tool.name === name),
	} as unknown as ToolSession;
	const unregister = registerPyToolBridge(session, "run", { toolSession, emitStatus });
	return {
		session,
		unregister,
		callTool: (name: string, args: unknown = {}) => call({ session, run: "run", name, args }),
	};
}

describe("Python tool bridge HTTP server", () => {
	afterAll(async () => {
		await disposePyToolBridge();
	});

	it("dispatches calls to the registered ToolSession and returns the tool value, dropping undeclared intent", async () => {
		const calls: unknown[] = [];
		const { callTool, unregister } = register([
			fakeTool("read", async args => {
				calls.push(args);
				return text("file body");
			}),
		]);
		try {
			const res = await callTool("read", { path: "foo.ts", [INTENT_FIELD]: "caller supplied" });
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ ok: true, value: "file body" });
			expect(calls).toEqual([{ path: "foo.ts" }]);
		} finally {
			unregister();
		}
	});

	it("calls discoverable MCP aliases and unmounted discoverable tools from the Python prelude before activation", async () => {
		const mcpCalls: unknown[] = [];
		const reportCalls: unknown[] = [];
		const mcpTool = makeMCPTool("fixture-server", "read-value", mcpCalls, text("mcp body"));
		const report = { ...recordingTool("report", reportCalls, text("report")), loadMode: "discoverable" as const };
		const read = recordingTool("read", [], { content: [] });
		const info = await ensurePyToolBridge();
		const { agentSession, toolSession } = makeAgentSession([read, mcpTool, report], [read]);
		const sessionId = `python-discovery-${crypto.randomUUID()}`;
		const unregister = registerPyToolBridge(sessionId, "run", { toolSession });
		const aliases = [mcpTool.name, "mcp__fixture-server__read-value", "mcp__fixture_server_read_value"];
		try {
			expect(agentSession.getActiveToolNames()).toEqual(["read"]);
			expect(agentSession.getMountedToolCommandNames()).toEqual([]);
			expect(agentSession.getEvalBridgeToolNames()).toContain(mcpTool.name);
			const output = await runPrelude(
				`print(await tool.${mcpTool.name}())
for name in ${JSON.stringify(aliases.slice(1))}:
    print(await tool[name]())
print(await tool["report"]())`,
				{
					PI_TOOL_BRIDGE_URL: info.url,
					PI_TOOL_BRIDGE_TOKEN: info.token,
					PI_TOOL_BRIDGE_SESSION: sessionId,
				},
			);
			expect(output).toBe(`${"mcp body\n".repeat(aliases.length)}report\n`);
			expect(mcpCalls).toHaveLength(aliases.length);
			expect(reportCalls).toHaveLength(1);
		} finally {
			unregister();
			await agentSession.dispose();
		}
	}, 15_000);

	it("preserves disabled, ambiguous, direct-only, and unknown-tool errors through the Python prelude", async () => {
		const blockedCalls: unknown[] = [];
		const readCalls: unknown[] = [];
		const result = text("unexpected");
		const read = recordingTool("read", readCalls, result);
		const edit = { ...recordingTool("edit", blockedCalls, result), customWireName: "apply_patch" };
		const first = { ...recordingTool("first", blockedCalls, result), customWireName: "shared" };
		const second = { ...recordingTool("second", blockedCalls, result), customWireName: "shared" };
		const checkpoint = { ...recordingTool("checkpoint", blockedCalls, result), customWireName: "savepoint" };
		const rewind = { ...recordingTool("rewind", blockedCalls, result), customWireName: "restorepoint" };
		const firstMCP = makeMCPTool("foo", "bar__foo_bar_baz", blockedCalls, result);
		const secondMCP = makeMCPTool("foo__bar", "foo_bar_baz", blockedCalls, result);
		const activeTools = [read, edit, first, second, checkpoint, rewind];
		const info = await ensurePyToolBridge();
		const { agentSession, toolSession } = makeAgentSession([...activeTools, firstMCP, secondMCP], activeTools);
		const sessionId = `python-resolution-errors-${crypto.randomUUID()}`;
		const unregister = registerPyToolBridge(sessionId, "run", { toolSession });
		const cases = [
			["edit", "edit is disabled in this session"],
			["apply_patch", "apply_patch is disabled in this session"],
			["shared", "ambiguous"],
			["mcp__foo__bar__foo_bar_baz", "ambiguous"],
			["savepoint", "`checkpoint` cannot run through the eval bridge"],
			["restorepoint", "`rewind` cannot run through the eval bridge"],
			["reed", "Unknown tool reed"],
		];
		try {
			await agentSession.setActiveToolsByName(activeTools.filter(tool => tool !== edit).map(tool => tool.name));
			const output = await runPrelude(
				`for name, expected in ${JSON.stringify(cases)}:
    try:
        await tool[name]()
    except RuntimeError as error:
        message = str(error)
        assert expected.lower() in message.lower(), f"{name}: {message}"
        if name == "reed":
            assert "read" in message, message
        print(f"{name} rejected")
    else:
        raise AssertionError(f"{name} unexpectedly executed")`,
				{
					PI_TOOL_BRIDGE_URL: info.url,
					PI_TOOL_BRIDGE_TOKEN: info.token,
					PI_TOOL_BRIDGE_SESSION: sessionId,
				},
			);
			expect(output).toBe(cases.map(([name]) => `${name} rejected\n`).join(""));
			expect(blockedCalls).toHaveLength(0);
			expect(readCalls).toHaveLength(0);
		} finally {
			unregister();
			await agentSession.dispose();
		}
	}, 15_000);

	it("keeps Python defaults out of schema-owned intent parameters", async () => {
		let executions = 0;
		const constrained = fakeTool(
			"constrained",
			async args => {
				executions++;
				if (!isRecord(args)) throw new Error("Expected object arguments");
				return text(String(args.i ?? "omitted"));
			},
			{ type: "object", properties: { i: { type: "string", enum: ["allowed"] } }, additionalProperties: false },
		);
		const info = await ensurePyToolBridge();
		const { session, unregister } = register([constrained]);
		try {
			const code = `print(await tool.constrained())
print(await tool.constrained(i=None))
print(await tool.constrained(i="allowed"))
try:
    await tool.constrained(i="py prelude")
except RuntimeError:
    print("invalid rejected")
else:
    raise AssertionError("Invalid tool-owned intent reached execution")
`;
			const output = await runPrelude(code, {
				PI_TOOL_BRIDGE_URL: info.url,
				PI_TOOL_BRIDGE_TOKEN: info.token,
				PI_TOOL_BRIDGE_SESSION: session,
			});
			expect(output).toBe("omitted\nomitted\nallowed\ninvalid rejected\n");
			expect(executions).toBe(3);
		} finally {
			unregister();
		}
	}, 15_000);

	it("returns ok=false for an unknown session, a throwing tool, and yield (which never executes)", async () => {
		const missing = await call({ session: "missing", run: "run-missing", name: "read", args: {} });
		expect(missing.status).toBe(200);
		expect(await missing.json()).toMatchObject({ ok: false, error: expect.any(String) });

		let yielded = false;
		const { callTool, unregister } = register([
			fakeTool("boom", async () => {
				throw new Error("kapow");
			}),
			fakeTool("yield", async () => {
				yielded = true;
				return text("Result submitted.");
			}),
		]);
		try {
			expect(await (await callTool("boom")).json()).toEqual({ ok: false, error: "kapow" });
			expect(await (await callTool("yield", { data: { result: "done" } })).json()).toMatchObject({
				ok: false,
				error: expect.stringContaining("call the direct `yield` tool"),
			});
			expect(yielded).toBe(false);
		} finally {
			unregister();
		}
	});

	it("rejects a bad bearer token with 403 and a body missing required fields with 400", async () => {
		expect((await call({ session: "anything", run: "run-anything", name: "read", args: {} }, "wrong")).status).toBe(
			403,
		);
		expect((await call({ name: "read" })).status).toBe(400);
	});

	it("invokes emitStatus alongside the tool result", async () => {
		const statusEvents: Array<{ op: string }> = [];
		const { callTool, unregister } = register([fakeTool("read", async () => text("abc"))], event =>
			statusEvents.push(event),
		);
		try {
			expect((await callTool("read", { path: "foo.ts" })).status).toBe(200);
			// Timeout pause/resume control events surround the tool's own status.
			expect(statusEvents.filter(event => !isEvalTimeoutControlEvent(event)).map(event => event.op)).toEqual([
				"read",
			]);
		} finally {
			unregister();
		}
	});

	it("force-stops with an in-flight response without an unhandled socket rejection", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { callTool, unregister } = register([
			fakeTool("slow", async () => {
				started.resolve();
				await release.promise;
				return text("done");
			}),
		]);
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			const response = callTool("slow").then(
				res => res.text(),
				() => undefined,
			);
			await started.promise;
			const stopping = disposePyToolBridge();
			await Promise.resolve();
			release.resolve();
			await stopping;
			await response;
			const nextTurn = Promise.withResolvers<void>();
			setImmediate(nextTurn.resolve);
			await nextTurn.promise;
			expect(unhandled).toEqual([]);
		} finally {
			release.resolve();
			unregister();
			process.off("unhandledRejection", onUnhandled);
			await disposePyToolBridge();
		}
	});
});
