import { afterEach, describe, expect, test } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, AssistantMessageEvent, Context, Model } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { MAX_RPC_FRAME_BYTES, RpcFrameEncoder } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-frame";
import { RpcSessionEventForwarder } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-session-events";
import type {
	RpcDeltaMessageUpdateFrame,
	RpcProjectedSessionEventFrame,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "./session-manager/helpers";

const reply = { role: "assistant", content: [] } as unknown as AgentMessage;
const card = { role: "custom", customType: "advisor-card", content: "note" } as unknown as AgentMessage;

function messageEvent(
	type: "message_start" | "message_end",
	message: AgentMessage,
): Extract<AgentSessionEvent, { type: "message_start" | "message_end" }> {
	return { type, message };
}

function update(): AgentSessionEvent {
	return {
		type: "message_update",
		message: reply,
		assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hi", partial: reply },
	} as unknown as AgentSessionEvent;
}

function idsOf(frames: RpcProjectedSessionEventFrame[]): Array<[string, string | undefined]> {
	return frames.map(frame => [frame.type, "messageId" in frame ? frame.messageId : undefined]);
}

function projection(delta = false) {
	const frames: RpcProjectedSessionEventFrame[] = [];
	const forwarder = new RpcSessionEventForwarder(frame => frames.push(frame));
	if (delta) forwarder.setFilter(null, "delta");
	const emit = (message: AssistantMessage, assistantMessageEvent: AssistantMessageEvent) =>
		forwarder.forward({ type: "message_update", message, assistantMessageEvent });
	return { frames, forwarder, emit };
}

describe("RpcSessionEventForwarder", () => {
	test("distinguishes a denied quota recovery from an older sender without a decision", () => {
		const { forwarder, frames } = projection(true);
		const finalError = "429 rate_limit_error retry-after-ms=300000";
		const end = { type: "auto_retry_end", success: false, attempt: 1, finalError } as const;
		forwarder.forward(end);
		const quotaResetAtMs = Date.now() + 300_000;
		forwarder.forward({ ...end, quotaResetAtMs });
		expect(frames).toEqual([
			{ ...end, quotaResetAtMs: 0 },
			{ ...end, quotaResetAtMs },
		]);
	});

	test("projects goal state without leaking or mutating the pending-input activation binding", () => {
		const state = {
			enabled: false,
			mode: "exiting" as const,
			reason: "completed" as const,
			pendingInputId: "private-submission-id",
			goal: {
				id: "goal-1",
				objective: "Finish the task",
				status: "complete" as const,
				tokensUsed: 10,
				timeUsedSeconds: 1,
				createdAt: 1,
				updatedAt: 2,
			},
		};
		const frames: RpcProjectedSessionEventFrame[] = [];
		const forwarder = new RpcSessionEventForwarder(frame => frames.push(frame));
		Object.freeze(state);
		forwarder.forward({ type: "goal_updated", goal: state.goal, state });
		forwarder.forward({ type: "goal_updated", goal: null });
		expect(frames).toEqual([
			{
				type: "goal_updated",
				goal: state.goal,
				state: { enabled: false, mode: "exiting", reason: "completed", goal: state.goal },
			},
			{ type: "goal_updated", goal: null },
		]);
		expect(JSON.stringify(frames)).not.toContain("private-submission-id");
		expect(state.pendingInputId).toBe("private-submission-id");
	});

	test("delta updates preserve each streaming subtype without mutating shared events", () => {
		const message = makeAssistantMessage();
		const toolCall = { type: "toolCall" as const, id: "call-1", name: "read", arguments: { path: "file" } };
		const events: AssistantMessageEvent[] = [
			{ type: "start", partial: message },
			{ type: "text_start", contentIndex: 0, partial: message },
			{ type: "text_delta", contentIndex: 0, delta: "hello", partial: message },
			{ type: "text_end", contentIndex: 0, content: "hello", partial: message },
			{ type: "thinking_start", contentIndex: 1, partial: message },
			{ type: "thinking_delta", contentIndex: 1, delta: "consider", partial: message },
			{ type: "thinking_end", contentIndex: 1, content: "consider", partial: message },
			{
				type: "image_end",
				contentIndex: 2,
				content: { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
				partial: message,
			},
			{ type: "toolcall_start", contentIndex: 3, partial: message },
			{ type: "toolcall_delta", contentIndex: 3, delta: '{"path":"file"}', partial: message },
			{ type: "toolcall_end", contentIndex: 3, toolCall, partial: message },
			{ type: "done", reason: "stop", message },
			{ type: "error", reason: "error", error: message },
		];
		const { frames, forwarder } = projection(true);
		for (const assistantMessageEvent of events) {
			const event = { type: "message_update" as const, message, assistantMessageEvent, extra: "preserved" };
			const before = JSON.stringify(event);
			Object.freeze(assistantMessageEvent);
			Object.freeze(event);
			forwarder.forward(event);
			const { partial: _partial, ...expected } = assistantMessageEvent as AssistantMessageEvent & {
				partial?: unknown;
			};
			expect(frames.at(-1)).toMatchObject({
				...event,
				message: { role: "assistant" },
				assistantMessageEvent: expected,
				messageId: "msg-1",
			});
			expect(frames.at(-1)).toHaveProperty("message", { role: "assistant" });
			expect(frames.at(-1)).not.toHaveProperty("assistantMessageEvent.partial");
			expect(JSON.stringify(event)).toBe(before);
		}
	});

	test("delta toolcall frames keep call identity after the partial snapshot is dropped", () => {
		const message: AssistantMessage = makeAssistantMessage();
		message.content = [
			{
				type: "toolCall",
				id: "call-read",
				name: "read",
				arguments: {},
				intent: "open the file",
				customWireName: "apply_patch",
			},
		];
		const frames: RpcProjectedSessionEventFrame[] = [];
		const forwarder = new RpcSessionEventForwarder(frame => frames.push(frame));
		forwarder.setFilter(null, "delta");
		forwarder.forward({
			type: "message_update",
			message,
			assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, partial: message },
		});
		forwarder.forward({
			type: "message_update",
			message,
			assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: "{}", partial: message },
		});
		forwarder.forward({
			type: "message_update",
			message,
			assistantMessageEvent: {
				type: "toolcall_end",
				contentIndex: 0,
				toolCall: message.content[0] as Extract<(typeof message.content)[number], { type: "toolCall" }>,
				partial: message,
			},
		});
		expect(frames[0]).toMatchObject({
			message: { role: "assistant" },
			assistantMessageEvent: {
				type: "toolcall_start",
				contentIndex: 0,
				toolCallMetadata: {
					id: "call-read",
					name: "read",
					intent: "open the file",
					customWireName: "apply_patch",
				},
			},
		});
		expect(frames[0]).not.toHaveProperty("assistantMessageEvent.partial");
		expect(JSON.stringify(frames[0])).not.toContain('"partial"');
		expect(frames[1]).toMatchObject({
			assistantMessageEvent: {
				type: "toolcall_delta",
				delta: "{}",
				toolCallMetadata: { id: "call-read", name: "read" },
			},
		});
		expect(frames[2]).toMatchObject({
			assistantMessageEvent: { type: "toolcall_end", toolCall: { id: "call-read", name: "read" } },
		});
		const ended = frames[2];
		if (ended?.type !== "message_update") throw new Error("expected message_update");
		expect(ended.assistantMessageEvent).not.toHaveProperty("toolCallMetadata");
	});

	test("a delta stream carries each block once: whole at its start, only the missing metadata at its end", () => {
		const message = makeAssistantMessage();
		const text = { type: "text" as const, text: "hello", textSignature: "sig-1" };
		const thinking = { type: "thinking" as const, thinking: "hmm", thinkingSignature: "sig-2" };
		const image = { type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" };
		const toolCall = { type: "toolCall" as const, id: "call-1", name: "read", arguments: { path: "file" } };
		message.content = [text, thinking, image, toolCall] as unknown as typeof message.content;
		const { frames, emit } = projection(true);
		const send = (event: AssistantMessageEvent) => emit(message, event);
		send({ type: "start", partial: message });
		send({ type: "text_start", contentIndex: 0, partial: message });
		send({ type: "text_delta", contentIndex: 0, delta: "hello", partial: message });
		send({ type: "text_end", contentIndex: 0, content: "hello", partial: message });
		send({ type: "thinking_start", contentIndex: 1, partial: message });
		send({ type: "thinking_delta", contentIndex: 1, delta: "hmm", partial: message });
		send({ type: "thinking_end", contentIndex: 1, content: "hmm", partial: message });
		send({ type: "image_end", contentIndex: 2, content: image, partial: message });
		send({ type: "toolcall_start", contentIndex: 3, partial: message });
		send({ type: "toolcall_delta", contentIndex: 3, delta: "{}", partial: message });
		send({ type: "toolcall_end", contentIndex: 3, toolCall, partial: message });
		const events = frames.flatMap(frame => (frame.type === "message_update" ? [frame.assistantMessageEvent] : []));

		expect(events).toEqual([
			{ type: "start", message },
			{ type: "text_start", contentIndex: 0, block: { ...text, text: "" } },
			{ type: "text_delta", contentIndex: 0, delta: "hello" },
			{ type: "text_end", contentIndex: 0, content: "hello", block: { type: "text", textSignature: "sig-1" } },
			{ type: "thinking_start", contentIndex: 1, block: { ...thinking, thinking: "" } },
			{ type: "thinking_delta", contentIndex: 1, delta: "hmm" },
			{
				type: "thinking_end",
				contentIndex: 1,
				content: "hmm",
				block: { type: "thinking", thinkingSignature: "sig-2" },
			},
			{ type: "image_end", contentIndex: 2, content: image },
			{
				type: "toolcall_start",
				contentIndex: 3,
				block: { ...toolCall, arguments: {} },
				toolCallMetadata: { id: "call-1", name: "read" },
			},
			{
				type: "toolcall_delta",
				contentIndex: 3,
				delta: "{}",
				toolCallMetadata: { id: "call-1", name: "read" },
			},
			{ type: "toolcall_end", contentIndex: 3, toolCall },
		]);
		for (const event of events) expect(event).not.toHaveProperty("partial");
	});

	test("a large end event is not doubled and still rebuilds its block", () => {
		const size = 600_000;
		const text = "x".repeat(size);
		const message = makeAssistantMessage();
		message.content = [{ type: "text", text, textSignature: "sig" }] as unknown as typeof message.content;
		const { frames, forwarder } = projection(true);
		forwarder.forward({
			type: "message_update",
			message,
			assistantMessageEvent: { type: "text_end", contentIndex: 0, content: text, partial: message },
		});
		const line = JSON.stringify(frames[0]);
		expect(line.length).toBeLessThan(size + 1_000);
		const update = (frames[0] as RpcDeltaMessageUpdateFrame).assistantMessageEvent;
		if (update.type !== "text_end") throw new Error("expected text_end");
		expect({ ...update.block, text: update.content }).toEqual(message.content[0]);
	});

	test("a contentIndex pointing at no block omits `block` instead of sending undefined", () => {
		const message = makeAssistantMessage();
		const { frames, forwarder } = projection(true);
		for (const assistantMessageEvent of [
			{ type: "text_start", contentIndex: 5, partial: message },
			{ type: "text_end", contentIndex: 5, content: "", partial: message },
			{ type: "thinking_end", contentIndex: 5, content: "", partial: message },
		] satisfies AssistantMessageEvent[])
			forwarder.forward({ type: "message_update", message, assistantMessageEvent });
		for (const frame of frames) expect(frame).not.toHaveProperty("assistantMessageEvent.block");
	});

	test("switching projection mid-message keeps identity and omission restores byte-identical full updates", () => {
		const { frames, forwarder } = projection();
		const event = update();
		forwarder.forward(messageEvent("message_start", reply));
		forwarder.forward(event);
		forwarder.setFilter(["message_update", "message_end"], "delta");
		forwarder.forward(event);
		forwarder.setFilter(null);
		forwarder.forward(event);
		forwarder.setFilter(null, "full");
		forwarder.forward(event);
		forwarder.setFilter(null, "delta");
		forwarder.forward(messageEvent("message_end", reply));
		expect(idsOf(frames)).toEqual([
			["message_start", "msg-1"],
			["message_update", "msg-1"],
			["message_update", "msg-1"],
			["message_update", "msg-1"],
			["message_update", "msg-1"],
			["message_end", "msg-1"],
		]);
		for (const index of [1, 3, 4])
			expect(JSON.stringify(frames[index])).toBe(JSON.stringify({ ...event, messageId: "msg-1" }));
		expect(frames[2]).toEqual({
			type: "message_update",
			messageId: "msg-1",
			message: { role: "assistant" },
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hi" },
		});
		expect(frames[5]).toEqual({ ...messageEvent("message_end", reply), messageId: "msg-1" });
	});

	test("delta mode keeps message_start as a full snapshot", () => {
		const frames: RpcProjectedSessionEventFrame[] = [];
		const forwarder = new RpcSessionEventForwarder(frame => frames.push(frame));
		const started = makeAssistantMessage();
		started.content = [{ type: "text", text: "seed" }];
		forwarder.setFilter(null, "delta");
		forwarder.forward(messageEvent("message_start", started));
		forwarder.forward(update());
		expect(frames[0]).toEqual({ ...messageEvent("message_start", started), messageId: "msg-1" });
		expect(frames[1]).toMatchObject({
			type: "message_update",
			message: { role: "assistant" },
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hi" },
		});
	});

	test("delta projection avoids v2 chunking caused by accumulated snapshots, not by the text delta", () => {
		const message = makeAssistantMessage();
		message.content = [{ type: "text", text: "x".repeat(3 * 512000) }];
		const event: AgentSessionEvent = {
			type: "message_update",
			message,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x".repeat(512000), partial: message },
		};
		const encoder = new RpcFrameEncoder();
		encoder.setProtocolVersion(2);
		const lines: string[] = [];
		const forwarder = new RpcSessionEventForwarder(frame => lines.push(...encoder.encodeFrames(frame)));
		forwarder.setFilter(null, "delta");
		forwarder.forward(event);
		expect(lines).toHaveLength(1);
		expect(Buffer.byteLength(lines[0])).toBeLessThan(MAX_RPC_FRAME_BYTES);
		expect(JSON.parse(lines[0]).assistantMessageEvent.delta).toBe("x".repeat(512000));
		expect(JSON.parse(lines[0]).type).toBe("message_update");
		lines.length = 0;
		forwarder.setFilter(null, "full");
		forwarder.forward(event);
		expect(JSON.parse(lines[0]).type).toBe("rpc_chunk");
	});
	test("keeps one messageId per message while an external record nests inside a streaming reply", () => {
		const { frames, forwarder } = projection();

		forwarder.forward(messageEvent("message_start", reply));
		forwarder.forward(update());
		forwarder.forward(messageEvent("message_start", card));
		forwarder.forward(messageEvent("message_end", card));
		forwarder.forward(update());
		forwarder.forward(messageEvent("message_end", reply));
		forwarder.forward(messageEvent("message_start", reply));

		expect(idsOf(frames)).toEqual([
			["message_start", "msg-1"],
			["message_update", "msg-1"],
			["message_start", "msg-2"],
			["message_end", "msg-2"],
			["message_update", "msg-1"],
			["message_end", "msg-1"],
			["message_start", "msg-3"],
		]);
	});

	test("filters unlisted event types without shifting message ids, and null restores everything", () => {
		const { frames, forwarder } = projection();

		forwarder.setFilter(["message_end", "agent_end"]);
		forwarder.forward({ type: "agent_start" });
		forwarder.forward(messageEvent("message_start", reply));
		forwarder.forward(update());
		forwarder.forward(messageEvent("message_end", reply));
		forwarder.forward({ type: "agent_end", messages: [reply] });

		forwarder.setFilter(null);
		forwarder.forward(messageEvent("message_start", reply));

		expect(idsOf(frames)).toEqual([
			["message_end", "msg-1"],
			["agent_end", undefined],
			["message_start", "msg-2"],
		]);
	});
});

type Block = AssistantMessage["content"][number];

/** What a plain RPC client does with delta frames: no snapshots, only starts, increments, and ends. */
function applyDelta(message: AssistantMessage, event: RpcDeltaMessageUpdateFrame) {
	const update = event.assistantMessageEvent;
	if (update.type === "start") return structuredClone(update.message);
	if (update.type === "done" || update.type === "error") return message;
	const index = update.contentIndex;
	switch (update.type) {
		case "text_start":
		case "thinking_start":
		case "toolcall_start":
			message.content[index] = structuredClone(update.block!);
			break;
		case "text_delta":
			(message.content[index] as { text: string }).text += update.delta;
			break;
		case "thinking_delta":
			(message.content[index] as { thinking: string }).thinking += update.delta;
			break;
		case "text_end":
			message.content[index] = { ...update.block!, text: update.content } as Block;
			break;
		case "thinking_end":
			message.content[index] = { ...update.block!, thinking: update.content } as Block;
			break;
		case "image_end":
			message.content[index] = structuredClone(update.content);
			break;
		case "toolcall_end":
			message.content[index] = structuredClone(update.toolCall);
			break;
		case "toolcall_delta":
			// A fragment of the arguments JSON: the arguments are complete only at toolcall_end.
			break;
	}
	return message;
}

describe("delta message updates over a real session run", () => {
	let session: AgentSession | undefined;
	let authStorage: AuthStorage | undefined;
	let tempDir: TempDir | undefined;

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		authStorage?.close();
		await tempDir?.remove();
	});

	// `burst`: the provider queues every event before the agent loop reads one, so each snapshot is far ahead of its event.
	test.each([
		["paced", true],
		["burst", false],
	])(
		"every streamed message rebuilds from delta frames alone and matches the full-mode message (%s)",
		async (_name, paced) => {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
			let turn = 0;
			// Mutates one partial message in place and yields between events, like a provider reading a socket.
			const streamFn = (streamModel: Model, _context: Context) => {
				const stream = new AssistantMessageEventStream();
				const first = turn++ === 0;
				void (async () => {
					const push = async (event: AssistantMessageEvent) => {
						stream.push(event);
						if (paced) await Bun.sleep(0);
					};
					const partial: AssistantMessage = {
						...makeAssistantMessage(),
						content: [],
						api: streamModel.api,
						provider: streamModel.provider,
						model: streamModel.id,
					};
					await push({ type: "start", partial });
					if (first) {
						partial.content.push({ type: "thinking", thinking: "" });
						await push({ type: "thinking_start", contentIndex: 0, partial });
						for (const delta of ["let me ", "think"]) {
							(partial.content[0] as { thinking: string }).thinking += delta;
							await push({ type: "thinking_delta", contentIndex: 0, delta, partial });
						}
						(partial.content[0] as { thinkingSignature?: string }).thinkingSignature = "sig-think";
						await push({ type: "thinking_end", contentIndex: 0, content: "let me think", partial });
					}
					partial.content.push({ type: "text", text: "" });
					const textIndex = partial.content.length - 1;
					await push({ type: "text_start", contentIndex: textIndex, partial });
					for (const delta of ["hel", "lo ", "there"]) {
						(partial.content[textIndex] as { text: string }).text += delta;
						await push({ type: "text_delta", contentIndex: textIndex, delta, partial });
					}
					(partial.content[textIndex] as { textSignature?: string }).textSignature = "sig-text";
					await push({ type: "text_end", contentIndex: textIndex, content: "hello there", partial });
					if (first) {
						const toolCall = { type: "toolCall" as const, id: "call-1", name: "missing_tool", arguments: {} };
						partial.content.push(toolCall);
						await push({ type: "toolcall_start", contentIndex: 2, partial });
						await push({ type: "toolcall_delta", contentIndex: 2, delta: '{"path":', partial });
						await push({ type: "toolcall_delta", contentIndex: 2, delta: '"file"}', partial });
						toolCall.arguments = { path: "file" };
						await push({ type: "toolcall_end", contentIndex: 2, toolCall, partial });
						partial.stopReason = "toolUse";
					}
					await push({ type: "done", reason: first ? "toolUse" : "stop", message: partial });
				})();
				return stream;
			};

			tempDir = TempDir.createSync("rpc-delta-rebuild-");
			authStorage = await AuthStorage.create(":memory:");
			authStorage.keys.setRuntime("anthropic", "test-key");
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn,
				convertToLlm,
			});
			session = new AgentSession({
				agent,
				sessionManager: SessionManager.inMemory(),
				settings: Settings.isolated(),
				modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
			});

			// Frames are serialized when emitted, as on the wire: the provider keeps mutating its partial afterwards.
			const full: string[] = [];
			const delta: string[] = [];
			const fullForwarder = new RpcSessionEventForwarder(frame => full.push(JSON.stringify(frame)));
			const deltaForwarder = new RpcSessionEventForwarder(frame => delta.push(JSON.stringify(frame)));
			deltaForwarder.setFilter(null, "delta");
			session.subscribe(event => {
				fullForwarder.forward(event);
				deltaForwarder.forward(event);
			});
			await session.prompt("go");

			const fullFrames = full.map(line => JSON.parse(line) as RpcProjectedSessionEventFrame);
			const deltaFrames = delta.map(line => JSON.parse(line) as RpcProjectedSessionEventFrame);
			expect(deltaFrames.map(frame => frame.type)).toEqual(fullFrames.map(frame => frame.type));

			// Block by block: a start's shell plus deltas must equal the full-mode block at its end, and the message's
			// content must equal message_end's. Intermediate frames are not compared: a snapshot can be ahead of its event.
			let rebuilt: AssistantMessage | undefined;
			let streamed = 0;
			let blocksCompared = 0;
			for (const [index, fullFrame] of fullFrames.entries()) {
				const deltaFrame = deltaFrames[index]!;
				if (deltaFrame.type === "message_start" && deltaFrame.message.role === "assistant") {
					rebuilt = structuredClone(deltaFrame.message);
					streamed++;
				}
				if (deltaFrame.type === "message_end" && deltaFrame.message.role === "assistant") {
					expect(rebuilt!.content).toEqual(deltaFrame.message.content);
				}
				if (fullFrame.type !== "message_update" || deltaFrame.type !== "message_update") continue;
				expect(deltaFrame.messageId).toBe(fullFrame.messageId);
				const delta = deltaFrame as RpcDeltaMessageUpdateFrame;
				rebuilt = applyDelta(rebuilt!, delta);
				const type = delta.assistantMessageEvent.type;
				if (delta.assistantMessageEvent.type === "text_start")
					expect(delta.assistantMessageEvent.block).toMatchObject({ type: "text", text: "" });
				if (delta.assistantMessageEvent.type === "thinking_start")
					expect(delta.assistantMessageEvent.block).toMatchObject({ type: "thinking", thinking: "" });
				if (delta.assistantMessageEvent.type === "toolcall_start")
					expect(delta.assistantMessageEvent.block).toMatchObject({ type: "toolCall", arguments: {} });
				if (type === "text_end" || type === "thinking_end" || type === "toolcall_end") {
					const at = delta.assistantMessageEvent.contentIndex!;
					expect(rebuilt.content[at]).toEqual((fullFrame.message as AssistantMessage).content[at]);
					blocksCompared++;
				}
			}
			expect(streamed).toBe(2);
			expect(blocksCompared).toBe(4);
		},
	);
});
