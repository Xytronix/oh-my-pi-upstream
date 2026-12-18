import { describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool, type AgentToolContext, type AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	EVAL_TIMEOUT_PAUSE_OP,
	EVAL_TIMEOUT_RESUME_OP,
	isEvalTimeoutControlEvent,
} from "@oh-my-pi/pi-coding-agent/eval/bridge-timeout";
import { callSessionTool } from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import { createMCPToolName } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { TodoTool, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });

function createTool(name: string, execute: AgentTool["execute"], parameters: unknown = type({})): AgentTool {
	return {
		name,
		label: name,
		description: `${name} tool`,
		parameters,
		execute,
	} as unknown as AgentTool;
}

function createSession(tools: AgentTool[]): ToolSession {
	const registry = new Map(tools.map(tool => [tool.name, tool]));
	return {
		cwd: "/tmp/test",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated(),
		getToolByName: name => registry.get(name),
	};
}

function createAgentSession(tools: AgentTool[], activeTools: AgentTool[] = tools) {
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

function createMCPTool(serverName: string, toolName: string, execute: AgentTool["execute"]) {
	return {
		...createTool(createMCPToolName(serverName, toolName), execute),
		loadMode: "discoverable" as const,
		mcpServerName: serverName,
		mcpToolName: toolName,
		mcpReadOnlyHint: true,
	};
}

/** Session over `tools` whose calls record non-watchdog status events. */
function harness(tools: AgentTool[], extra?: Partial<ToolSession>) {
	const statuses: Array<Record<string, unknown>> = [];
	const session: ToolSession = { ...createSession(tools), ...extra };
	const call = (name: string, args: unknown) =>
		callSessionTool(name, args, {
			session,
			emitStatus: event => {
				if (!isEvalTimeoutControlEvent(event)) statuses.push(event);
			},
		});
	return { session, statuses, call };
}

/** A real TodoTool, optionally exposed under a wire alias, over in-memory phases. */
function todoHarness(phases: TodoPhase[], wireName = "todo") {
	const state = { phases, persisted: [] as TodoPhase[][] };
	const lookup = vi.fn((name: string) => (name === wireName ? (todoTool as unknown as AgentTool) : undefined));
	const h = harness([], {
		getTodoPhases: () => state.phases,
		setTodoPhases: next => {
			state.phases = next;
		},
		commitTodoPhases: next => state.persisted.push(next),
		getToolForEvalBridge: lookup,
	});
	const todoTool = new TodoTool(h.session);
	if (wireName !== "todo") Object.assign(todoTool, { customWireName: wireName });
	return { ...h, state, lookup, call: (args: unknown) => h.call(wireName, args) };
}

const numberIntent = { properties: { [INTENT_FIELD]: { type: "number" } }, required: [INTENT_FIELD] };
const intentOrValue = [
	{ type: "object", ...numberIntent, additionalProperties: false },
	{ type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false },
];
const presence = { required: ["i"] };
const annotatedPresence = { type: "object", required: ["i"], description: "Reserved name" };

// Each tool echoes `typeof args.i:args.i`; `null` expects validation to reject before execute.
const INTENT_CASES: Array<[string, unknown, Record<string, unknown>, string | null]> = [
	["rejects null for a required field", type({ value: "string" }), { value: null }, null],
	["coerces a declared intent field", type({ [INTENT_FIELD]: "number" }), { [INTENT_FIELD]: "5" }, "number:5"],
	["rejects a disallowed optional intent", type({ [`${INTENT_FIELD}?`]: "'allowed'" }), { i: "disallowed" }, null],
	["leaves a missing optional intent absent", type({ [`${INTENT_FIELD}?`]: "'allowed'" }), {}, "undefined:undefined"],
	[
		"strips harness intent from a closed schema",
		{ type: "object", properties: { value: { type: "string" } }, additionalProperties: false },
		{ value: "x", i: "caller intent" },
		"undefined:undefined",
	],
	[
		"preserves required-only intent",
		{ type: "object", required: ["i"] },
		{ i: "caller intent" },
		"string:caller intent",
	],
	[
		"preserves intent required by a dependent property",
		{ type: "object", properties: { mode: { type: "string" } }, dependentRequired: { mode: ["i"] } },
		{ mode: "active", i: "caller intent" },
		"string:caller intent",
	],
	[
		"rejects a missing field required by supplied intent",
		{ type: "object", dependentRequired: { i: ["value"] } },
		{ i: "caller intent" },
		null,
	],
	[
		"strips intent when propertyNames does not open a closed schema",
		{ type: "object", properties: { value: {} }, propertyNames: { type: "string" }, additionalProperties: false },
		{ value: "x", i: "caller intent" },
		"undefined:undefined",
	],
	[
		"preserves intent in object-valued const",
		{ type: "object", const: { i: "token" } },
		{ i: "token" },
		"string:token",
	],
	[
		"preserves intent in object-valued enum",
		{ type: "object", enum: [{ i: "token" }] },
		{ i: "token" },
		"string:token",
	],
	[
		"preserves intent admitted by propertyNames",
		{ type: "object", propertyNames: { const: "i" }, minProperties: 1 },
		{ i: "caller intent" },
		"string:caller intent",
	],
	[
		"preserves intent admitted by referenced propertyNames",
		{ type: "object", propertyNames: { $ref: "#/$defs/n" }, minProperties: 1, $defs: { n: { const: "i" } } },
		{ i: "caller intent" },
		"string:caller intent",
	],
	[
		"strips intent excluded by propertyNames",
		{ type: "object", propertyNames: { not: { const: "i" } } },
		{ i: "caller intent" },
		"undefined:undefined",
	],
	[
		"rejects invalid intent matched by patternProperties",
		{ type: "object", patternProperties: { "^i$": { type: "number" } } },
		{ i: "invalid" },
		null,
	],
	[
		"coerces intent consumed by additionalProperties",
		{ type: "object", additionalProperties: { type: "number" } },
		{ i: "5" },
		"number:5",
	],
	["validates intent schema-wide across anyOf", { anyOf: intentOrValue }, { value: "x", i: "invalid" }, null],
	[
		"leaves intent absent from the other anyOf branch",
		{ anyOf: intentOrValue },
		{ value: "x" },
		"undefined:undefined",
	],
	["coerces intent declared by an anyOf branch", { anyOf: intentOrValue }, { i: "5" }, "number:5"],
	["coerces intent declared by a oneOf branch", { oneOf: intentOrValue }, { i: "5" }, "number:5"],
	["coerces intent constrained by allOf", { type: "object", allOf: [numberIntent] }, { i: "5" }, "number:5"],
	[
		"coerces intent declared by a selected conditional branch",
		{
			type: "object",
			properties: { mode: { type: "string" } },
			required: ["mode"],
			if: { properties: { mode: { const: "intent" } }, required: ["mode"] },
			// oxlint-disable-next-line unicorn/no-thenable -- JSON Schema if/then/else keyword
			then: numberIntent,
		},
		{ mode: "intent", i: "5" },
		"number:5",
	],
	[
		"coerces intent declared by an activated dependent schema",
		{
			type: "object",
			properties: { enabled: { type: "boolean" } },
			required: ["enabled"],
			dependentSchemas: { enabled: numberIntent },
		},
		{ enabled: true, i: "5" },
		"number:5",
	],
	[
		"keeps intent predicates from bypassing conditional validation",
		{
			type: "object",
			if: { properties: { i: { const: "strict" } }, required: ["i"] },
			// oxlint-disable-next-line unicorn/no-thenable -- JSON Schema if/then/else keyword
			then: { properties: { value: { type: "number" } }, required: ["value"] },
		},
		{ i: "strict", value: "invalid" },
		null,
	],
	["strips intent from a presence prohibition", { type: "object", not: presence }, { i: "x" }, "undefined:undefined"],
	[
		"strips intent from an annotated presence prohibition",
		{ type: "object", not: annotatedPresence },
		{ i: "x" },
		"undefined:undefined",
	],
	[
		"strips intent from a referenced presence prohibition",
		{ type: "object", not: { $ref: "#/$defs/presence" }, $defs: { presence } },
		{ i: "x" },
		"undefined:undefined",
	],
	[
		"strips intent from a false property schema",
		{ type: "object", properties: { i: false } },
		{ i: "x" },
		"undefined:undefined",
	],
	[
		"strips intent prohibited by a false pattern schema",
		{ type: "object", patternProperties: { "^i$": false } },
		{ i: "x" },
		"undefined:undefined",
	],
	[
		"preserves intent constrained by unevaluatedProperties",
		{ type: "object", unevaluatedProperties: { type: "string" }, minProperties: 1 },
		{ i: "x" },
		"string:x",
	],
	[
		"preserves data required by negating a false property schema",
		{ type: "object", not: { properties: { i: false } } },
		{ i: "data" },
		"string:data",
	],
	[
		"preserves false-property predicates as decision inputs",
		// oxlint-disable-next-line unicorn/no-thenable -- JSON Schema if/then/else keyword
		{ type: "object", if: { properties: { i: false } }, then: false, else: true },
		{ i: "data" },
		"string:data",
	],
	[
		"preserves intent required by double negation",
		{ type: "object", not: { not: presence } },
		{ i: "data" },
		"string:data",
	],
	[
		"visits a shared reference under both negation polarities",
		{
			type: "object",
			anyOf: [{ $ref: "#/$defs/absent" }, { not: { $ref: "#/$defs/absent" } }],
			$defs: { absent: { not: presence } },
		},
		{},
		"undefined:undefined",
	],
	[
		"validates intent constraints inside a negated schema",
		{ type: "object", not: { properties: { i: { const: "forbidden" } }, required: ["i"] } },
		{ i: "forbidden" },
		null,
	],
	[
		"coerces intent through an escaped local reference",
		{
			$ref: "#/$defs/intent~1property~0schema",
			$defs: { "intent/property~schema": { type: "object", ...numberIntent, additionalProperties: false } },
		},
		{ i: "5" },
		"number:5",
	],
	[
		"terminates cyclic local references without claiming intent",
		{ $ref: "#/$defs/cycle", $defs: { cycle: { $ref: "#/$defs/cycle" } } },
		{ i: "caller intent" },
		"undefined:undefined",
	],
	[
		"does not treat a nested intent property as a root parameter",
		{
			type: "object",
			properties: { wrapper: { type: "object", properties: { i: { type: "number" } } } },
			additionalProperties: false,
		},
		{ wrapper: {}, i: "caller intent" },
		"undefined:undefined",
	],
];

describe("callSessionTool", () => {
	it.each(INTENT_CASES)("%s", async (_label, parameters, args, expected) => {
		const execute = vi.fn(async (_id: string, received: Record<string, unknown>) =>
			text(`${typeof received[INTENT_FIELD]}:${String(received[INTENT_FIELD])}`),
		);
		const { call } = harness([createTool("schema", execute as AgentTool["execute"], parameters)]);
		if (expected === null) {
			await expect(call("schema", args)).rejects.toThrow("Validation failed");
			expect(execute).not.toHaveBeenCalled();
		} else {
			expect(await call("schema", args)).toBe(expected);
		}
	});

	it("summarizes text results into the bridge value and status event", async () => {
		const { call, statuses } = harness([createTool("read", async () => text("hello"))]);
		expect(await call("read", { path: "/tmp/demo.txt" })).toBe("hello");
		expect(statuses).toEqual([expect.objectContaining({ op: "read", path: "/tmp/demo.txt", chars: 5 })]);
	});

	it("calls registered discoverable MCP tools before activation through canonical and normalized aliases", async () => {
		const execute = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "mcp body" }] });
		const mcpTool = createMCPTool("fixture-server", "read-value", execute);
		const read = createTool("read", async () => ({ content: [] }));
		const { agentSession, toolSession } = createAgentSession([read, mcpTool], [read]);
		const aliases = [mcpTool.name, "mcp__fixture-server__read-value", "mcp__fixture_server_read_value"];
		try {
			expect(agentSession.getActiveToolNames()).toEqual(["read"]);
			expect(agentSession.getMountedToolCommandNames()).toEqual([]);
			expect(agentSession.getEvalBridgeToolNames()).toContain(mcpTool.name);
			for (const name of aliases) {
				expect(agentSession.getToolForEvalBridge(name)?.name).toBe(mcpTool.name);
				expect(await callSessionTool(name, {}, { session: toolSession })).toBe("mcp body");
			}
			expect(execute).toHaveBeenCalledTimes(aliases.length);
		} finally {
			await agentSession.dispose();
		}
	});

	it("calls an unmounted discoverable tool through the session resolver", async () => {
		const execute = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "report" }] });
		const report = { ...createTool("report", execute), loadMode: "discoverable" as const };
		const read = createTool("read", async () => ({ content: [] }));
		const { agentSession, toolSession } = createAgentSession([read, report], [read]);
		try {
			expect(agentSession.getActiveToolNames()).toEqual(["read"]);
			expect(agentSession.getMountedToolCommandNames()).toEqual([]);
			expect(await callSessionTool("report", {}, { session: toolSession })).toBe("report");
			expect(execute).toHaveBeenCalledTimes(1);
		} finally {
			await agentSession.dispose();
		}
	});

	it("refuses an ambiguous MCP alias without executing either registered tool", async () => {
		const execute = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "unexpected" }] });
		const first = createMCPTool("foo", "bar__foo_bar_baz", execute);
		const second = createMCPTool("foo__bar", "foo_bar_baz", execute);
		const read = createTool("read", async () => ({ content: [] }));
		const { agentSession, toolSession } = createAgentSession([read, first, second], [read]);
		try {
			expect(() => agentSession.getToolForEvalBridge("mcp__foo__bar__foo_bar_baz")).toThrow(ToolError);
			await expect(callSessionTool("mcp__foo__bar__foo_bar_baz", {}, { session: toolSession })).rejects.toThrow(
				/ambiguous/i,
			);
			expect(execute).not.toHaveBeenCalled();
		} finally {
			await agentSession.dispose();
		}
	});

	it("refuses an ambiguous custom wire alias without executing either registered tool", async () => {
		const execute = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "unexpected" }] });
		const first = { ...createTool("first", execute), customWireName: "shared" };
		const second = { ...createTool("second", execute), customWireName: "shared" };
		const { agentSession, toolSession } = createAgentSession([first, second]);
		try {
			expect(() => agentSession.getToolForEvalBridge("shared")).toThrow(ToolError);
			await expect(callSessionTool("shared", {}, { session: toolSession })).rejects.toThrow(/ambiguous/i);
			expect(execute).not.toHaveBeenCalled();
		} finally {
			await agentSession.dispose();
		}
	});

	it("reports disabled canonical and custom wire names without falling back to registry execution", async () => {
		const execute = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "unexpected" }] });
		const edit = { ...createTool("edit", execute), customWireName: "apply_patch" };
		const read = createTool("read", async () => ({ content: [] }));
		const { agentSession, toolSession } = createAgentSession([edit, read]);
		try {
			await agentSession.setActiveToolsByName(["read"]);
			for (const name of ["edit", "apply_patch"]) {
				expect(agentSession.getToolByName(name)?.name).toBe("edit");
				expect(agentSession.getToolForEvalBridge(name)).toBeUndefined();
				expect(agentSession.getEvalBridgeToolNames()).not.toContain(name);
				await expect(callSessionTool(name, {}, { session: toolSession })).rejects.toThrow(
					`${name} is disabled in this session`,
				);
			}
			expect(execute).not.toHaveBeenCalled();
		} finally {
			await agentSession.dispose();
		}
	});

	it("suggests a close authorized name for an unknown session tool", async () => {
		const execute = vi.fn().mockResolvedValue({ content: [] });
		const { agentSession, toolSession } = createAgentSession([createTool("read", execute)]);
		try {
			await expect(callSessionTool("reed", {}, { session: toolSession })).rejects.toThrow(
				/Unknown tool reed[\s\S]*read/,
			);
			expect(execute).not.toHaveBeenCalled();
		} finally {
			await agentSession.dispose();
		}
	});

	it("returns a large result whole, without the model's artifact spill or notices", async () => {
		const payload = JSON.stringify({
			items: Array.from({ length: 4000 }, (_, i) => ({ id: i, title: `item ${i}` })),
		});
		const saved: string[] = [];
		const { call } = harness([wrapToolWithMetaNotice(createTool("mcp_list", async () => text(payload)))], {
			getToolContext: () =>
				({
					sessionManager: {
						saveArtifact: async (value: string) => {
							saved.push(value);
							return "1";
						},
					},
				}) as unknown as AgentToolContext,
		});
		expect(await call("mcp_list", {})).toBe(payload);
		expect(saved).toEqual([]);
	});

	it("passes a FREEFORM tool's raw string as its input field", async () => {
		const tool = {
			...createTool("edit", async (_id, args) => text(JSON.stringify(args)), type({ input: "string" })),
			customFormat: { syntax: "lark" as const, definition: "start: /.+/" },
		};
		expect(await harness([tool]).call("edit", "*** patch")).toBe(`{"input":"*** patch"}`);
	});

	it("returns structured tool results when details or images are present", async () => {
		const { call } = harness([
			createTool("custom", async () => ({
				content: [
					{ type: "text", text: "done" },
					{ type: "image", mimeType: "image/png", data: "abc123" },
				],
				details: { ok: true },
			})),
		]);
		expect(await call("custom", {})).toEqual({
			text: "done",
			details: { ok: true },
			images: [{ mimeType: "image/png", data: "abc123" }],
		});
	});

	it.each([
		["details.isError", { ...text("Error: bad input"), details: { server: "demo", isError: true } }],
		["top-level isError", { ...text("preview mismatch"), isError: true }],
	])("marks results and status events with %s as errors", async (_label, toolResult) => {
		const { call, statuses } = harness([createTool("custom", async () => toolResult as AgentToolResult)]);
		const message = toolResult.content[0]!.text;
		expect(await call("custom", {})).toEqual({
			text: message,
			details: "details" in toolResult ? toolResult.details : undefined,
			hasError: true,
		});
		expect(statuses).toEqual([
			expect.objectContaining({ op: "custom", chars: message.length, hasError: true, error: message }),
		]);
	});

	describe("todo", () => {
		it("validates optional nulls before executing", async () => {
			const todo = todoHarness([{ name: "Regression", tasks: [{ content: "Exercise", status: "in_progress" }] }]);
			const result = await todo.call({
				op: "done",
				phase: "Regression",
				list: null,
				task: null,
				items: null,
				reason: null,
			});
			expect(result).not.toEqual(expect.objectContaining({ hasError: true }));
			expect(todo.state.phases[0]?.tasks.map(task => task.status)).toEqual(["completed"]);
		});

		it("recovers a missing operation from raw parse metadata", async () => {
			const todo = todoHarness([]);
			const result = await todo.call({
				list: [{ phase: "Recovered", items: ["From malformed JSON"] }],
				__parseError: "Unexpected token",
				__rawJson: '{"list": [broken}',
			});
			expect(result).not.toEqual(expect.objectContaining({ hasError: true }));
			expect(todo.state.phases).toEqual([
				{ name: "Recovered", tasks: [{ content: "From malformed JSON", status: "in_progress" }] },
			]);
		});

		it.each(["todo", "checklist"])(
			"persists mutations reached as %s to the branch, but not reads or rejected batches",
			async wireName => {
				const todo = todoHarness(
					[{ name: "Ship", tasks: [{ content: "Persist", status: "in_progress" }] }],
					wireName,
				);
				await todo.call({ op: "done", task: "Persist" });
				expect(todo.lookup).toHaveBeenCalledTimes(1);
				expect(todo.state.persisted).toEqual([
					[{ name: "Ship", tasks: [{ content: "Persist", status: "completed" }] }],
				]);
				expect(todo.statuses).toEqual([expect.objectContaining({ op: "todo", committed: true })]);
				await todo.call({ op: "view" });
				await todo.call({ op: "done", task: "No such task" });
				expect(todo.state.persisted).toHaveLength(1);
			},
		);

		it("keeps status events bounded for large checklists", async () => {
			const todo = todoHarness([
				{
					name: "Ship",
					tasks: Array.from({ length: 100 }, (_, index) => ({
						content: `Task ${index}`,
						status: index === 0 ? ("in_progress" as const) : ("pending" as const),
					})),
				},
			]);
			await todo.call({ op: "done", task: "Task 0" });
			await todo.call({ op: "view" });
			expect(todo.state.phases[0]?.tasks[0]?.status).toBe("completed");
			expect(todo.statuses.map(event => event.committed)).toEqual([true, false]);
			expect(JSON.stringify(todo.statuses).length).toBeLessThan(500);
		});
	});

	it.each([
		["wait", "join_jobs"],
		["task", "delegate"],
	])("pauses the watchdog for %s reached through wire alias %s", async (name, alias) => {
		const ops: string[] = [];
		const tool = {
			...createTool(name, async () => {
				expect(ops).toEqual([EVAL_TIMEOUT_PAUSE_OP]);
				return text("done");
			}),
			customWireName: alias,
		};
		const session = {
			...createSession([tool]),
			getToolForEvalBridge: (n: string) => (n === alias ? tool : undefined),
		};
		expect(await callSessionTool(alias, {}, { session, emitStatus: event => ops.push(event.op) })).toBe("done");
		expect(ops).toEqual([EVAL_TIMEOUT_PAUSE_OP, EVAL_TIMEOUT_RESUME_OP, name]);
	});

	it.each([
		["checkpoint", "checkpoint", "cannot run through the eval bridge"],
		["rewind", "rewind", "cannot run through the eval bridge"],
		["yield", "yield", "call the direct `yield` tool"],
		["checkpoint", "savepoint", "`checkpoint` cannot run through the eval bridge"],
		["rewind", "restorepoint", "`rewind` cannot run through the eval bridge"],
		["yield", "submit", "`yield` cannot run through the eval bridge"],
	])("rejects %s (called as %s) that requires a direct tool result", async (name, alias, message) => {
		const execute = vi.fn().mockResolvedValue(text("not committed"));
		const tool = name === alias ? createTool(name, execute) : { ...createTool(name, execute), customWireName: alias };
		const extra =
			name === alias ? undefined : { getToolForEvalBridge: (n: string) => (n === alias ? tool : undefined) };
		await expect(harness([tool], extra).call(alias, {})).rejects.toThrow(message);
		expect(execute).not.toHaveBeenCalled();
	});

	it("resolves tools through the eval-bridge lookup, never the raw registry", async () => {
		await expect(harness([]).call("missing", {})).rejects.toThrow("Unknown tool missing");
		const rawExecute = vi.fn().mockResolvedValue(text("raw"));
		const authorized = createTool("write", async () => text("authorized"));
		const raw = [createTool("write", rawExecute)];
		expect(await harness(raw, { getToolForEvalBridge: () => authorized }).call("write", {})).toBe("authorized");
		await expect(harness(raw, { getToolForEvalBridge: () => undefined }).call("write", {})).rejects.toThrow(
			"registered but not available in this session",
		);
		expect(rawExecute).not.toHaveBeenCalled();
	});
});
