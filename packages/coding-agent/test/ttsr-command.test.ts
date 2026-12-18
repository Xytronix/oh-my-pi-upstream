import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolCall } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TtsrManager } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import { isRecord, removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

function rule(name: string, fields: Partial<Rule>): Rule {
	return {
		name,
		path: `/rules/${name}.md`,
		content: `${name} guidance`,
		_source: { provider: "test", providerName: "test", path: `/rules/${name}.md`, level: "project" },
		...fields,
	};
}

/** Interrupts a reply that calls `.unwrap(`. */
const NO_UNWRAP = rule("no-unwrap", { condition: ["\\.unwrap\\("], scope: ["text"] });
/** Interrupts a reply that says TODO. */
const NO_TODO = rule("no-todo", { condition: ["TODO"], scope: ["text"] });
/** Refuses every bash call: with judged rules off, `onJudgeError: block` decides. */
const NO_RM = rule("no-rm", {
	question: "Does the command delete files?",
	gate: "before",
	onJudgeError: "block",
	scope: ["tool:bash"],
});

/** A model reply: text, or one tool call. */
type Reply = string | { bash: string } | { notes: string };

function assistantMessage(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"],
	timestamp: number,
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp,
	};
}

/**
 * Streams `text` in one delta. A TTSR interrupt aborts it; otherwise the returned function, called
 * once the session has checked the delta, completes it.
 */
function streamText(stream: AssistantMessageEventStream, text: string, signal: AbortSignal | undefined): () => void {
	const timestamp = Date.now();
	const message = (body: string, stopReason: AssistantMessage["stopReason"] = "stop") =>
		assistantMessage([{ type: "text", text: body }], stopReason, timestamp);
	const onAbort = () => stream.push({ type: "error", reason: "aborted", error: message(text, "aborted") });
	signal?.addEventListener("abort", onAbort, { once: true });
	stream.push({ type: "start", partial: message("") });
	stream.push({ type: "text_start", contentIndex: 0, partial: message("") });
	stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message(text) });
	return () => {
		if (signal?.aborted) return;
		signal?.removeEventListener("abort", onAbort);
		stream.push({ type: "text_end", contentIndex: 0, content: text, partial: message(text) });
		stream.push({ type: "done", reason: "stop", message: message(text) });
	};
}

function streamCall(stream: AssistantMessageEventStream, call: ToolCall): void {
	const timestamp = Date.now();
	stream.push({ type: "start", partial: assistantMessage([], "stop", timestamp) });
	stream.push({ type: "toolcall_start", contentIndex: 0, partial: assistantMessage([call], "stop", timestamp) });
	stream.push({
		type: "toolcall_end",
		contentIndex: 0,
		toolCall: call,
		partial: assistantMessage([call], "stop", timestamp),
	});
	stream.push({ type: "done", reason: "toolUse", message: assistantMessage([call], "toolUse", timestamp) });
}

// AgentSession schedules the TTSR retry through `scheduler.wait`; one macrotask hop keeps it ordered.
const originalSchedulerWait = scheduler.wait.bind(scheduler);

let sharedDir: string;
let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;

beforeAll(async () => {
	sharedDir = path.join(os.tmpdir(), `pi-ttsr-command-${Snowflake.next()}`);
	fs.mkdirSync(sharedDir, { recursive: true });
	authStorage = await AuthStorage.create(path.join(sharedDir, "auth.db"));
	authStorage.keys.setRuntime("anthropic", "test-key");
	modelRegistry = new ModelRegistry(authStorage, path.join(sharedDir, "models.yml"));
});

afterAll(() => {
	authStorage.close();
	removeSyncWithRetries(sharedDir);
});

describe("/ttsr stream-rule suspensions", () => {
	let session: AgentSession | undefined;

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		vi.restoreAllMocks();
	});

	/** A session over `rules` whose model answers with the queued replies, then "Done.". */
	function harness(rules: Rule[]) {
		vi.spyOn(scheduler, "wait").mockImplementation((_delayMs, options) => originalSchedulerWait(0, options));
		const ttsrManager = new TtsrManager({
			enabled: true,
			contextMode: "discard",
			interruptMode: "always",
			repeatMode: "once",
			repeatGap: 10,
		});
		for (const entry of rules) expect(ttsrManager.addRule(entry)).toBe(true);
		const sessionManager = SessionManager.inMemory(sharedDir);
		const settings = Settings.isolated({
			"tools.approvalMode": "yolo",
			"ttsr.judge": "off",
			"compaction.enabled": false,
		});
		const runner = new ExtensionRunner([], new ExtensionRuntime(), sharedDir, sessionManager, modelRegistry);
		const parameters = type({ command: "string" });
		const ran: string[] = [];
		const bash: AgentTool<typeof parameters> = {
			name: "bash",
			label: "Bash",
			description: "Run a command",
			parameters,
			execute: async (_id, args) => {
				ran.push(args.command);
				return { content: [{ type: "text", text: "ran" }] };
			},
		};
		const notesParameters = type({ topic: "string" });
		const notes: AgentTool<typeof notesParameters> = {
			name: "notes",
			label: "Notes",
			description: "Read the notes on a topic",
			parameters: notesParameters,
			execute: async (_id, args) => ({ content: [{ type: "text", text: args.topic }] }),
		};
		const replies: Reply[] = [];
		let calls = 0;
		let completeText: (() => void) | undefined;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model: getBundledModel("anthropic", "claude-sonnet-4-5")!,
				systemPrompt: ["Test"],
				tools: [new ExtensionToolWrapper(bash, runner), new ExtensionToolWrapper(notes, runner)],
			},
			streamFn: (_model, _context, options) => {
				const stream = new AssistantMessageEventStream();
				const next = replies.shift() ?? "Done.";
				queueMicrotask(() => {
					if (typeof next === "string") completeText = streamText(stream, next, options?.signal);
					else if ("bash" in next)
						streamCall(stream, {
							type: "toolCall",
							id: `call-${++calls}`,
							name: "bash",
							arguments: { command: next.bash },
						});
					else
						streamCall(stream, {
							type: "toolCall",
							id: `call-${++calls}`,
							name: "notes",
							arguments: { topic: next.notes },
						});
				});
				return stream;
			},
			convertToLlm,
			getToolContext: () => ({ settings, autoApprove: true }) as never,
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			ttsrManager,
			extensionRunner: runner,
			autoApprove: true,
		});
		const fired: string[] = [];
		const overridden: string[] = [];
		session.subscribe(event => {
			if (event.type === "ttsr_triggered") {
				(event.overridden ? overridden : fired).push(...event.rules.map(entry => entry.name));
			}
			// The session checks a delta a few microtasks after announcing it; a macrotask later the
			// check has interrupted the reply or let it pass.
			if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta" && completeText) {
				setImmediate(completeText);
				completeText = undefined;
			}
		});
		const current = session;
		return {
			session: current,
			ran,
			fired,
			overridden,
			/** Runs `/ttsr …` the way every host dispatches it; returns what it reported. */
			async command(text: string): Promise<string[]> {
				const output: string[] = [];
				const runtime = {
					session: current,
					sessionManager,
					settings,
					cwd: sharedDir,
					output: (line: string) => {
						output.push(line);
					},
					refreshCommands: () => {},
					reloadPlugins: async () => {},
				} as unknown as SlashCommandRuntime;
				expect(await executeAcpBuiltinSlashCommand(text, runtime)).toEqual({ consumed: true });
				return output;
			},
			/** Prompts as the user typing `text`, the model answering with `answers`. */
			async typed(text: string, ...answers: Reply[]) {
				replies.push(...answers);
				await current.prompt(text, { humanTyped: true });
				await current.waitForIdle();
			},
			/** Rule names of each interrupt or reminder injected so far. */
			injected(): unknown[] {
				return sessionManager
					.getEntries()
					.flatMap(entry =>
						entry.type === "custom_message" && entry.customType === "ttsr-injection" && isRecord(entry.details)
							? [entry.details.rules]
							: [],
					);
			},
			replies,
		};
	}

	it("suspends interrupts and gates for the next typed prompt only, then fires again", async () => {
		const h = harness([NO_UNWRAP, NO_RM]);

		expect(await h.command("/ttsr once")).toEqual(["Stream rules suspended for your next prompt: all stream rules"]);
		await h.typed("Clean up", { bash: "rm -rf build" }, "let v = r.unwrap()");

		expect(h.ran).toEqual(["rm -rf build"]);
		expect(h.fired).toEqual([]);
		expect(h.injected()).toEqual([]);
		expect(h.overridden.sort()).toEqual(["no-rm", "no-unwrap"]);

		await h.typed("Clean up again", { bash: "rm -rf dist" }, "let w = r.unwrap()", "Fixed.");

		expect(h.ran).toEqual(["rm -rf build"]);
		expect(h.fired.sort()).toEqual(["no-rm", "no-unwrap"]);
		expect(h.injected()).toEqual([["no-unwrap"]]);
	});

	it("suspends only the named rules and reports a name matching no active rule", async () => {
		const h = harness([NO_UNWRAP, NO_TODO, NO_RM]);

		expect(await h.command("/ttsr once no-unwrap, no-unwarp")).toEqual([
			"ttsr: no active stream rule named no-unwarp",
			"Stream rules suspended for your next prompt: no-unwrap",
		]);
		await h.typed("Please fix it", { bash: "rm -rf build" }, "x.unwrap() TODO", "Fixed.");

		expect(h.ran).toEqual([]);
		expect(h.fired.sort()).toEqual(["no-rm", "no-todo"]);
		expect(h.injected()).toEqual([["no-todo"]]);
		expect(h.overridden).toEqual(["no-unwrap"]);
	});

	it("suspends every rule when every name is mistyped, and says so", async () => {
		const h = harness([NO_UNWRAP, NO_RM]);

		expect(await h.command("/ttsr once no-unwrapp")).toEqual([
			"ttsr: no active stream rule named no-unwrapp",
			"Stream rules suspended for your next prompt: all stream rules",
		]);
		await h.typed("Do X", { bash: "rm -rf build" }, "r.unwrap()");

		expect(h.ran).toEqual(["rm -rf build"]);
		expect(h.fired).toEqual([]);
	});

	it("lets only a prompt the user typed claim the suspension", async () => {
		const h = harness([NO_UNWRAP, NO_RM]);

		await h.command("/ttsr once");
		// Through the extension API, and as an agent-authored prompt (how a subagent gets its task).
		h.replies.push({ bash: "rm -rf build" });
		await h.session.sendUserMessage("delete it");
		await h.session.waitForIdle();
		h.replies.push({ bash: "rm -rf build" });
		await h.session.prompt("delete it", { attribution: "agent" });
		await h.session.waitForIdle();

		expect(h.ran).toEqual([]);
		expect(h.overridden).toEqual([]);

		await h.typed("Delete it", { bash: "rm -rf build" });

		expect(h.ran).toEqual(["rm -rf build"]);
		expect(h.overridden).toEqual(["no-rm"]);
	});

	it("keeps a session suspension across turns until the user resumes the rules", async () => {
		const h = harness([NO_UNWRAP, NO_RM]);

		expect(await h.command("/ttsr suspend")).toEqual(["Stream rules suspended for this session: all stream rules"]);
		await h.typed("Go", "let a = r.unwrap()");
		await h.typed("Keep going", { bash: "rm -rf build" }, "let b = r.unwrap()");

		expect(h.ran).toEqual(["rm -rf build"]);
		expect(h.fired).toEqual([]);

		expect(await h.command("/ttsr resume")).toEqual(["Stream rules active again"]);
		await h.typed("Next", { bash: "rm -rf dist" }, "let c = r.unwrap()", "Fixed.");

		expect(h.ran).toEqual(["rm -rf build"]);
		expect(h.fired.sort()).toEqual(["no-rm", "no-unwrap"]);
		expect(await h.command("/ttsr resume")).toEqual(["No stream rules were suspended"]);
	});

	it("suspends the session set plus the next prompt's set", async () => {
		const h = harness([NO_UNWRAP, NO_TODO, NO_RM]);

		await h.command("/ttsr suspend no-unwrap");
		await h.command("/ttsr once no-todo");
		await h.typed("Go", { bash: "rm -rf build" }, "let b = r.unwrap() // TODO");

		expect(h.fired).toEqual(["no-rm"]);
		expect(h.overridden.sort()).toEqual(["no-todo", "no-unwrap"]);

		await h.typed("Next", "let c = r.unwrap() // TODO", "Fixed.");

		expect(h.fired.sort()).toEqual(["no-rm", "no-todo"]);
		expect(h.injected()).toEqual([["no-todo"]]);
	});

	it("lists the active rules with what suspends each", async () => {
		const h = harness([NO_UNWRAP, NO_TODO, NO_RM]);

		await h.command("/ttsr suspend no-unwrap");
		await h.command("/ttsr once no-todo");

		expect(await h.command("/ttsr")).toEqual([
			[
				"Stream rules (3)",
				"no-unwrap  scope: text  [suspended for this session]",
				"no-todo  scope: text  [suspended for your next prompt]",
				"no-rm  scope: tool:bash",
			].join("\n"),
		]);
	});

	it("starts a new session protected", async () => {
		const h = harness([NO_UNWRAP]);

		await h.command("/ttsr suspend");
		await h.command("/ttsr once");
		expect(await h.session.newSession()).toBe(true);
		await h.typed("Write it again", "let b = r.unwrap()", "Fixed.");

		expect(h.overridden).toEqual([]);
		expect(h.fired).toEqual(["no-unwrap"]);
	});
});
