/**
 * Live Cursor exec cards must show up in the TUI, not only in the session log.
 *
 * Cursor runs the tool inside the assistant stream and reports it through
 * `CursorExecHandlers` `emitEvent`. The agent loop does not emit
 * `tool_execution_*` for those calls (`kCursorExecResolved`). The interactive
 * transcript therefore depends on `emitExternalEvent` reaching
 * `EventController`, and on the rebuilt transcript pairing the toolCall block
 * inside the one assistant message with the buffered toolResult.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Usage } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CursorExecHandlers } from "@oh-my-pi/pi-coding-agent/cursor";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { initTheme } from "../src/ui/theme/service";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { transcriptText } from "./helpers/transcript-text";

const COMMAND = "pwd";
const RESULT = "/workspace";
const INTRO = "INTRO BEFORE TOOL";
const FINAL = "FINAL AFTER TOOL";

function zeroUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function rendered(ctx: InteractiveModeContext): string {
	return transcriptText(ctx.shell, 120);
}

/** Tool cards the transcript shows, in order. */
function toolCards(ctx: InteractiveModeContext) {
	return ctx.shell.transcript
		.blocks()
		.map(block => ctx.transcriptEntry(block))
		.flatMap(entry => (entry?.kind === "tool" && entry.tool.call ? [entry.tool] : []));
}

describe("Cursor exec cards in the live TUI", () => {
	const sessions: AgentSession[] = [];

	beforeAll(async () => {
		initTheme();
	});

	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({
			inMemory: true,
			overrides: { "display.smoothStreaming": false, "compaction.enabled": false },
		});
	});

	afterEach(async () => {
		resetSettingsForTest();
		for (const session of sessions.splice(0)) {
			await session.dispose();
		}
	});

	it("shows the executed command live and again after transcript rebuild", async () => {
		let executions = 0;
		const bashSchema = type({ command: "string" });
		const bash: AgentTool<typeof bashSchema> = {
			name: "bash",
			label: "Bash",
			description: "Run a command",
			parameters: bashSchema,
			async execute() {
				executions++;
				return { content: [{ type: "text", text: RESULT }], details: {} };
			},
		};

		const handlers = new CursorExecHandlers({
			cwd: "/tmp",
			tools: new Map([["bash", bash]]),
			// Called only during prompt execution, after `agent` is initialized.
			emitEvent: event => agent.emitExternalEvent(event),
		});

		// A mock model reports api/provider "mock". Cursor persistence and the live
		// card path key off the real cursor-agent identity; a mismatched model
		// never exercises that timing.
		const model = buildModel({
			id: "cursor-composer-2.5",
			name: "Cursor Composer 2.5",
			api: "cursor-agent",
			provider: "cursor",
			baseUrl: "",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1,
			maxTokens: 1,
		});
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [bash], messages: [] },
			cursorExecHandlers: handlers,
			streamFn: (_model, _context, options) => {
				const stream = new AssistantMessageEventStream();
				const output: AssistantMessage = {
					role: "assistant",
					content: [],
					api: "cursor-agent",
					provider: "cursor",
					model: model.id,
					stopReason: "stop",
					timestamp: Date.now(),
					usage: zeroUsage(),
				};
				queueMicrotask(async () => {
					stream.push({ type: "start", partial: output });
					output.content.push({ type: "text", text: INTRO });
					stream.push({ type: "text_start", contentIndex: 0, partial: output });
					stream.push({ type: "text_delta", contentIndex: 0, delta: INTRO, partial: output });
					stream.push({ type: "text_end", contentIndex: 0, content: INTRO, partial: output });

					const toolCallId = "cursor-bash-1";
					const block = {
						type: "toolCall" as const,
						id: toolCallId,
						name: "bash",
						arguments: { command: COMMAND },
						[kCursorExecResolved]: true as const,
					};
					output.content.push(block);
					const index = output.content.length - 1;
					stream.push({ type: "toolcall_start", contentIndex: index, partial: output });
					stream.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: output });

					const result = await options?.cursorExecHandlers?.shell?.({
						command: COMMAND,
						toolCallId,
					} as Parameters<
						NonNullable<NonNullable<NonNullable<typeof options>["cursorExecHandlers"]>["shell"]>
					>[0]);
					if (result && options?.cursorOnToolResult) {
						await options.cursorOnToolResult(result as never);
					}

					output.content.push({ type: "text", text: FINAL });
					const finalIndex = output.content.length - 1;
					stream.push({ type: "text_start", contentIndex: finalIndex, partial: output });
					stream.push({ type: "text_delta", contentIndex: finalIndex, delta: FINAL, partial: output });
					stream.push({ type: "text_end", contentIndex: finalIndex, content: FINAL, partial: output });
					stream.push({ type: "done", reason: "stop", message: output });
				});
				return stream;
			},
		});

		const session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: {
				getApiKey: async () => "key",
				resolver: () => async () => "key",
				authStorage: { usage: { ingestHeaders: () => {} }, oauth: { identity: () => undefined } },
				hasLazyRuntimeMetadata: () => false,
			} as never,
		});
		sessions.push(session);

		const ctx = createInteractiveModeContext({ session });
		ctx.toolActivity = "detailed";
		const controller = new EventController(ctx);
		controller.subscribeToAgent();

		// The prompt must not contain the command. Rebuild renders the user
		// message above the assistant turn, and indexOf("pwd") would hit it first.
		await agent.prompt("show the working directory");
		await Bun.sleep(50);

		const live = rendered(ctx);
		const cards = toolCards(ctx);
		expect(executions).toBe(1);
		expect(cards, live).toHaveLength(1);
		expect(live).toContain(COMMAND);
		expect(live).toContain(RESULT);
		expect(live.indexOf(INTRO)).toBeLessThan(live.indexOf(COMMAND));
		expect(live.indexOf(COMMAND)).toBeLessThan(live.indexOf(FINAL));

		const rebuilt = createInteractiveModeContext({
			session,
			viewSession: session,
		});
		rebuilt.toolActivity = "detailed";
		const helpers = new UiHelpers(rebuilt);
		rebuilt.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
		helpers.renderSessionContext(session.buildTranscriptSessionContext());
		const history = rendered(rebuilt);
		const historyCards = toolCards(rebuilt);
		expect(historyCards, history).toHaveLength(1);
		expect(history).toContain(RESULT);
		expect(history.indexOf(INTRO)).toBeLessThan(history.indexOf(COMMAND));
		expect(history.indexOf(COMMAND)).toBeLessThan(history.indexOf(FINAL));
	});
});
