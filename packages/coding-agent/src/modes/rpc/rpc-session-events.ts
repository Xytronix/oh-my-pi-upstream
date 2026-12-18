/**
 * Session-event forwarding for RPC mode: stamps message lifecycle frames with a
 * `messageId` and applies the host's `set_event_filter` selection.
 */
import type { AssistantMessage, AssistantMessageEvent } from "@oh-my-pi/pi-ai";
import type { AgentSessionEvent } from "../../session/agent-session";
import { toRpcGoalState } from "./rpc-goal";
import { toWireEvent, type WireSessionEvent } from "../../session/loop-end-wire";
import type {
	RpcAgentSessionEventFrame,
	RpcDeltaAssistantMessageEvent,
	RpcGoalUpdatedEventFrame,
	RpcMessageUpdates,
	RpcProjectedSessionEventFrame,
	RpcToolCallMetadata,
} from "./rpc-types";

function textField(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Identity of the tool card at this index, copied off the snapshot delta mode otherwise drops. */
function toolCallMetadata(event: AssistantMessageEvent): RpcToolCallMetadata | undefined {
	if (event.type !== "toolcall_start" && event.type !== "toolcall_delta") return undefined;
	const block = event.partial.content[event.contentIndex];
	if (block?.type !== "toolCall") return undefined;
	const id = textField(block.id);
	const name = textField(block.name);
	if (!id && !name) return undefined;
	const intent = textField(block.intent);
	const customWireName = textField(block.customWireName);
	return {
		id: id ?? "",
		name: name ?? "",
		...(intent ? { intent } : {}),
		...(customWireName ? { customWireName } : {}),
	};
}

/**
 * The shell of a block a `*_start` opens. The snapshot behind a start event is cloned when the agent loop consumes the
 * event, after the provider may have streamed more into the same partial, so its streamed content is not trustworthy:
 * empty it, and every following delta applies cleanly. The matching `*_end` carries the final content.
 */
function openedBlock(block: AssistantMessage["content"][number] | undefined) {
	switch (block?.type) {
		case "text":
			return { ...block, text: "" };
		case "thinking":
			return { ...block, thinking: "" };
		case "toolCall":
			return { ...block, arguments: {} };
		default:
			return block;
	}
}

/** Drops the accumulated snapshot a streaming event carries, keeping what a client needs to rebuild it; `done` and `error` have none. */
function toDelta(event: AssistantMessageEvent): RpcDeltaAssistantMessageEvent {
	switch (event.type) {
		case "done":
		case "error":
			return event;
		case "start": {
			const { partial, ...rest } = event;
			return { ...rest, message: partial };
		}
		case "text_delta":
		case "thinking_delta": {
			const { partial: _partial, ...increment } = event;
			return increment;
		}
		case "toolcall_delta": {
			const { partial: _partial, ...increment } = event;
			const metadata = toolCallMetadata(event);
			return metadata ? { ...increment, toolCallMetadata: metadata } : increment;
		}
		case "text_end": {
			// `content` already carries the text; the block adds only what it cannot (the signature).
			const { partial, ...rest } = event;
			const block = partial.content[event.contentIndex];
			if (block?.type !== "text") return rest;
			const { text: _text, ...meta } = block;
			return { ...rest, block: meta };
		}
		case "thinking_end": {
			const { partial, ...rest } = event;
			const block = partial.content[event.contentIndex];
			if (block?.type !== "thinking") return rest;
			const { thinking: _thinking, ...meta } = block;
			return { ...rest, block: meta };
		}
		case "image_end":
		case "toolcall_end": {
			// `content` / `toolCall` is the whole block.
			const { partial: _partial, ...rest } = event;
			return rest;
		}
		default: {
			const { partial, ...rest } = event;
			const block = openedBlock(partial.content[event.contentIndex]);
			const metadata = toolCallMetadata(event);
			return {
				...rest,
				...(block === undefined ? {} : { block }),
				...(metadata ? { toolCallMetadata: metadata } : {}),
			};
		}
	}
}

/**
 * Writes session events to the RPC output. Message ids are assigned whether or
 * not the frame passes the filter, so changing the filter mid-message never
 * splits one message across two ids.
 */
export class RpcSessionEventForwarder {
	#filter: Set<string> | undefined;
	#messageUpdates: RpcMessageUpdates = "full";
	#messageCount = 0;
	/** Ids of started, unfinished messages. External records (advisor cards, IRC) nest inside a streaming reply. */
	#openMessageIds: string[] = [];
	readonly #output: (frame: RpcProjectedSessionEventFrame) => void;

	constructor(output: (frame: RpcProjectedSessionEventFrame) => void) {
		this.#output = output;
	}
	/** Forward only the listed event types; `null` forwards everything. Returns the active selection. */
	setFilter(events: readonly string[] | null, messageUpdates: RpcMessageUpdates = "full"): string[] | null {
		this.#filter = events === null ? undefined : new Set(events);
		this.#messageUpdates = messageUpdates;
		return this.#filter ? Array.from(this.#filter) : null;
	}

	forward(event: AgentSessionEvent): void {
		const frame = this.#stamp(toWireEvent(event));
		if (this.#filter && !this.#filter.has(frame.type)) return;
		// Delta reduces message_update only. message_start stays a full snapshot so a consumer can seed before the first increment.
		if (frame.type === "message_update" && this.#messageUpdates === "delta") {
			this.#output({
				...frame,
				message: { role: frame.message.role },
				assistantMessageEvent: toDelta(frame.assistantMessageEvent),
			});
			return;
		}
		this.#output(frame);
	}

	#stamp(event: WireSessionEvent): RpcAgentSessionEventFrame {
		switch (event.type) {
			case "auto_retry_start":
			case "auto_retry_end":
				// Explicitly decline recovery on the wire. An absent field means the
				// sender predates provider-timed recovery and has not classified it.
				return event.quotaResetAtMs === undefined ? { ...event, quotaResetAtMs: 0 } : event;
			case "goal_updated": {
				const frame: RpcGoalUpdatedEventFrame = { type: "goal_updated", goal: event.goal };
				const state = toRpcGoalState(event.state);
				if (state) frame.state = state;
				return frame;
			}
			case "message_start": {
				const messageId = this.#mintMessageId();
				this.#openMessageIds.push(messageId);
				return { ...event, messageId };
			}
			case "message_update": {
				let messageId = this.#openMessageIds.at(-1);
				if (messageId === undefined) {
					messageId = this.#mintMessageId();
					this.#openMessageIds.push(messageId);
				}
				return { ...event, messageId };
			}
			case "message_end":
				return { ...event, messageId: this.#openMessageIds.pop() ?? this.#mintMessageId() };
			case "agent_end":
				// A run never leaves a message open; drop anything a dropped frame stranded.
				this.#openMessageIds.length = 0;
				return event;
			default:
				return event;
		}
	}

	#mintMessageId(): string {
		return `msg-${++this.#messageCount}`;
	}
}
