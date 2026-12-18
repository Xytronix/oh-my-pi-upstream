import type { AgentEvent, AgentMessage } from "@oh-my-pi/pi-agent-core";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	ImageContent,
	ThinkingContent,
	ToolCall,
	ToolResultMessage,
} from "@oh-my-pi/pi-ai";
import { getStreamingPartialJson, setStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { isEffortTier } from "@oh-my-pi/pi-catalog/compat/axes";
import type { ExternalAgentExecution, ExternalAgentViewEvent } from "./agent-hub-types";
import { oneLineLabel, summarizeToolArgs, type AgentProgress } from "../task/task-details";
import { isRecord, parseStreamingJson } from "@oh-my-pi/pi-utils";
import type { AgentSessionEvent } from "../session/agent-session-events";

export type SupervisorStatus = "running" | "done" | "error" | "canceled" | "timed_out";

export interface SupervisorEvent {
	cursor: number;
	event: Record<string, unknown>;
}

export interface SupervisorEventPage {
	from_cursor: number;
	next_cursor: number;
	reset: boolean;
	has_more: boolean;
	stream_closed: boolean;
	events: SupervisorEvent[];
}

export function supervisorStatus(value: unknown): SupervisorStatus | undefined {
	return value === "running" || value === "done" || value === "error" || value === "canceled" || value === "timed_out"
		? value
		: undefined;
}

/** Only the live observation can say a job is still waiting. Never wake from historical RPC frames. */
export function activeSupervisorRetry(payload: Record<string, unknown>): AgentProgress["retryState"] {
	const state = payload.retry_state;
	if (payload.status !== "running" || !isRecord(state)) return undefined;
	const { startedAtMs, delayMs, attempt, maxAttempts, errorMessage } = state;
	if (
		typeof startedAtMs !== "number" ||
		typeof delayMs !== "number" ||
		typeof attempt !== "number" ||
		typeof maxAttempts !== "number" ||
		typeof errorMessage !== "string" ||
		!(new Date(startedAtMs + delayMs).getTime() > Date.now())
	)
		return undefined;
	const { recoveryAttempt } = state;
	return {
		startedAtMs,
		delayMs,
		attempt,
		maxAttempts,
		errorMessage,
		...(recoveryAttempt === 1 || recoveryAttempt === 2 ? { recoveryAttempt } : {}),
	};
}

export function supervisorPayload(result: unknown): Record<string, unknown> {
	if (isRecord(result) && Array.isArray(result.content)) {
		for (const block of result.content) {
			if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
			let payload: unknown;
			try {
				payload = JSON.parse(block.text);
			} catch {
				continue;
			}
			if (isRecord(payload)) return payload;
		}
	}
	throw new Error("Supervisor returned no JSON job payload");
}

export function supervisorEventPage(value: Record<string, unknown>, after: number): SupervisorEventPage {
	const { from_cursor, next_cursor, reset, has_more, stream_closed, events } = value;
	if (
		typeof from_cursor !== "number" ||
		!Number.isSafeInteger(from_cursor) ||
		from_cursor < 0 ||
		typeof next_cursor !== "number" ||
		!Number.isSafeInteger(next_cursor) ||
		next_cursor < from_cursor ||
		typeof reset !== "boolean" ||
		typeof has_more !== "boolean" ||
		typeof stream_closed !== "boolean" ||
		!Array.isArray(events) ||
		from_cursor !== (reset ? 0 : after) ||
		(has_more && next_cursor === from_cursor)
	)
		throw new Error("Supervisor returned an invalid event cursor");
	const parsed: SupervisorEvent[] = [];
	let previous = from_cursor;
	for (const row of events) {
		if (
			!isRecord(row) ||
			typeof row.cursor !== "number" ||
			!Number.isSafeInteger(row.cursor) ||
			row.cursor <= previous ||
			row.cursor > next_cursor ||
			!isRecord(row.event)
		) {
			throw new Error("Supervisor returned an invalid event page");
		}
		previous = row.cursor;
		parsed.push({ cursor: row.cursor, event: row.event });
	}
	return { from_cursor, next_cursor, reset, has_more, stream_closed, events: parsed };
}

export type SupervisorSessionEvent = Extract<
	AgentSessionEvent,
	{ type: AgentEvent["type"] | "agent_pause" | "model_changed" | "thinking_level_changed" }
>;

/**
 * Rebuilds compact RPC `message_update` deltas into the full snapshots legacy
 * mode already carries. State follows the exclusive event cursor and lives only
 * in this process; durable transcripts keep the raw frames.
 */
export class SupervisorMessageAssembler {
	#messageId?: string;
	#message?: AssistantMessage;
	/** Raw tool-call JSON accumulated per content index, not the parsed object. */
	readonly #partialJson = new Map<number, string>();

	/** Drop the open message. A cursor reset or replay from its start begins empty. */
	reset(): void {
		this.close();
	}

	/** Close the open message. Cursor identity is not retained here. */
	close(): void {
		this.#messageId = undefined;
		this.#message = undefined;
		this.#partialJson.clear();
	}

	/** Deep copy so one event page can project without mutating the committed assembler. */
	clone(): SupervisorMessageAssembler {
		const copy = new SupervisorMessageAssembler();
		copy.#messageId = this.#messageId;
		copy.#message = this.#message ? cloneAssistant(this.#message) : undefined;
		for (const [index, raw] of this.#partialJson) copy.#partialJson.set(index, raw);
		return copy;
	}

	/** Adopt a page draft after its checkpoint is durable. */
	commit(draft: SupervisorMessageAssembler): void {
		this.#messageId = draft.#messageId;
		this.#message = draft.#message;
		this.#partialJson.clear();
		for (const [index, raw] of draft.#partialJson) this.#partialJson.set(index, raw);
	}

	/** A full snapshot replaces the open partial so a later delta continues from it. */
	observe(messageId: unknown, message: AssistantMessage): void {
		if (typeof messageId === "string" && messageId !== this.#messageId) this.close();
		if (typeof messageId === "string") this.#messageId = messageId;
		this.#message = cloneAssistant(message);
		this.#partialJson.clear();
		for (const [index, block] of message.content.entries()) {
			if (block.type !== "toolCall") continue;
			const raw = getStreamingPartialJson(block);
			if (raw !== undefined) this.#partialJson.set(index, raw);
		}
	}

	apply(messageId: unknown, variant: Record<string, unknown>): SupervisorSessionEvent | undefined {
		if (typeof messageId === "string" && messageId !== this.#messageId) this.close();
		if (typeof messageId === "string") this.#messageId = messageId;
		const type = variant.type;
		if (typeof type !== "string") return undefined;
		if (type === "start") {
			this.#message ??= placeholderAssistant(variant);
			return this.#update({ type: "start" });
		}
		if (type === "done" || type === "error") return this.#terminal(variant);
		const contentIndex = variant.contentIndex;
		if (typeof contentIndex !== "number" || !Number.isSafeInteger(contentIndex) || contentIndex < 0) return undefined;
		this.#message ??= placeholderAssistant(variant);
		switch (type) {
			case "text_start":
				textBlock(this.#message, contentIndex);
				return this.#update({ type, contentIndex });
			case "text_delta":
				if (typeof variant.delta !== "string") return undefined;
				textBlock(this.#message, contentIndex).text += variant.delta;
				return this.#update({ type, contentIndex, delta: variant.delta });
			case "text_end":
				if (typeof variant.content !== "string") return undefined;
				textBlock(this.#message, contentIndex).text = variant.content;
				return this.#update({ type, contentIndex, content: variant.content });
			case "thinking_start":
				thinkingBlock(this.#message, contentIndex);
				return this.#update({ type, contentIndex });
			case "thinking_delta":
				if (typeof variant.delta !== "string") return undefined;
				thinkingBlock(this.#message, contentIndex).thinking += variant.delta;
				return this.#update({ type, contentIndex, delta: variant.delta });
			case "thinking_end":
				if (typeof variant.content !== "string") return undefined;
				thinkingBlock(this.#message, contentIndex).thinking = variant.content;
				return this.#update({ type, contentIndex, content: variant.content });
			case "image_end":
				if (!isImage(variant.content)) return undefined;
				this.#message.content[contentIndex] = { ...variant.content };
				return this.#update({ type, contentIndex, content: variant.content });
			case "toolcall_start": {
				toolBlock(this.#message, contentIndex, variant);
				this.#partialJson.set(contentIndex, this.#partialJson.get(contentIndex) ?? "");
				return this.#update({ type, contentIndex });
			}
			case "toolcall_delta": {
				if (typeof variant.delta !== "string") return undefined;
				const block = toolBlock(this.#message, contentIndex, variant);
				const raw = (this.#partialJson.get(contentIndex) ?? "") + variant.delta;
				this.#partialJson.set(contentIndex, raw);
				block.arguments = parseStreamingJson<Record<string, unknown>>(raw);
				setStreamingPartialJson(block, raw);
				return this.#update({ type, contentIndex, delta: variant.delta });
			}
			case "toolcall_end": {
				if (!isToolCall(variant.toolCall)) return undefined;
				const block = cloneToolCall(variant.toolCall);
				setStreamingPartialJson(block, undefined);
				this.#message.content[contentIndex] = block;
				this.#partialJson.delete(contentIndex);
				return this.#update({ type, contentIndex, toolCall: block });
			}
			default:
				return undefined;
		}
	}

	#terminal(variant: Record<string, unknown>): SupervisorSessionEvent | undefined {
		const source = variant.type === "done" ? variant.message : variant.error;
		if (!isAssistant(source)) return undefined;
		this.#message = cloneAssistant(source);
		const event =
			variant.type === "done"
				? this.#update({
						type: "done",
						reason: variant.reason === "length" || variant.reason === "toolUse" ? variant.reason : "stop",
						message: this.#message,
					})
				: this.#update({
						type: "error",
						reason: variant.reason === "aborted" ? "aborted" : "error",
						error: this.#message,
					});
		this.close();
		return event;
	}

	#update(
		variant:
			| Exclude<AssistantMessageEvent, { partial: AssistantMessage }>
			| {
					[K in Exclude<AssistantMessageEvent, { type: "done" | "error" }>["type"]]: Omit<
						Extract<AssistantMessageEvent, { type: K }>,
						"partial"
					>;
			  }[Exclude<AssistantMessageEvent, { type: "done" | "error" }>["type"]],
	): SupervisorSessionEvent {
		const message = cloneAssistant(this.#message ?? placeholderAssistant({}));
		const assistantMessageEvent: AssistantMessageEvent =
			variant.type === "done" || variant.type === "error" ? variant : { ...variant, partial: message };
		if (assistantMessageEvent.type === "toolcall_end") {
			assistantMessageEvent.toolCall = message.content[assistantMessageEvent.contentIndex] as ToolCall;
			setStreamingPartialJson(assistantMessageEvent.toolCall, undefined);
		} else if ("contentIndex" in assistantMessageEvent && typeof assistantMessageEvent.contentIndex === "number") {
			const raw = this.#partialJson.get(assistantMessageEvent.contentIndex);
			const block = message.content[assistantMessageEvent.contentIndex];
			if (raw !== undefined && block?.type === "toolCall") setStreamingPartialJson(block, raw);
		}
		return { type: "message_update", message, assistantMessageEvent };
	}
}

function placeholderAssistant(variant: Record<string, unknown>): AssistantMessage {
	const base = isAssistant(variant.partial)
		? variant.partial
		: isAssistant(variant.message)
			? variant.message
			: isAssistant(variant.error)
				? variant.error
				: undefined;
	if (base) return cloneAssistant({ ...base, content: [] });
	return {
		role: "assistant",
		content: [],
		api: "openai-completions",
		provider: "openai",
		model: "supervisor",
		usage: emptyUsage(),
		stopReason: "stop",
		timestamp: 0,
	};
}

function isAssistant(value: unknown): value is AssistantMessage {
	return isTranscriptMessage(value) && value.role === "assistant" && Array.isArray(value.content);
}

function cloneAssistant(message: AssistantMessage): AssistantMessage {
	// Wire frames are untrusted: `isAssistant` does not require usage, so default it.
	const usage = isRecord(message.usage) ? message.usage : emptyUsage();
	return {
		...message,
		content: message.content.map(block => (block.type === "toolCall" ? cloneToolCall(block) : { ...block })),
		usage: { ...usage, cost: isRecord(usage.cost) ? { ...usage.cost } : emptyUsage().cost },
	};
}

function emptyUsage(): AssistantMessage["usage"] {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function cloneToolCall(block: ToolCall): ToolCall {
	const copy: ToolCall = { ...block, arguments: { ...block.arguments } };
	const raw = getStreamingPartialJson(block);
	if (raw !== undefined) setStreamingPartialJson(copy, raw);
	return copy;
}

function textBlock(message: AssistantMessage, index: number): { type: "text"; text: string } {
	const block = message.content[index];
	if (block?.type === "text") return block;
	const created = { type: "text" as const, text: "" };
	message.content[index] = created;
	return created;
}

function thinkingBlock(message: AssistantMessage, index: number): ThinkingContent {
	const block = message.content[index];
	if (block?.type === "thinking") return block;
	const created: ThinkingContent = { type: "thinking", thinking: "" };
	message.content[index] = created;
	return created;
}

function textField(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Prefer a direct field, then `toolCallMetadata`, for one identity property. */
function toolIdentity(variant: Record<string, unknown>): {
	id?: string;
	name?: string;
	intent?: string;
	customWireName?: string;
} {
	const meta = isRecord(variant.toolCallMetadata) ? variant.toolCallMetadata : undefined;
	return {
		id: textField(variant.id) ?? textField(meta?.id),
		name: textField(variant.name) ?? textField(meta?.name),
		intent: textField(variant.intent) ?? textField(meta?.intent),
		customWireName: textField(variant.customWireName) ?? textField(meta?.customWireName),
	};
}

/** Fill only missing identity. A placeholder `call-N` yields to metadata; a real id does not. */
function seedToolIdentity(block: ToolCall, index: number, variant: Record<string, unknown>): void {
	const identity = toolIdentity(variant);
	if (identity.id && (block.id === "" || block.id === `call-${index}`)) block.id = identity.id;
	if (identity.name && block.name === "") block.name = identity.name;
	if (identity.intent && block.intent === undefined) block.intent = identity.intent;
	if (identity.customWireName && block.customWireName === undefined) block.customWireName = identity.customWireName;
}

function toolBlock(message: AssistantMessage, index: number, variant: Record<string, unknown>): ToolCall {
	const block = message.content[index];
	if (block?.type === "toolCall") {
		seedToolIdentity(block, index, variant);
		return block;
	}
	const identity = toolIdentity(variant);
	const created: ToolCall = {
		type: "toolCall",
		id: identity.id ?? `call-${index}`,
		name: identity.name ?? "",
		arguments: {},
		...(identity.intent ? { intent: identity.intent } : {}),
		...(identity.customWireName ? { customWireName: identity.customWireName } : {}),
	};
	message.content[index] = created;
	return created;
}

function isImage(value: unknown): value is ImageContent {
	return (
		isRecord(value) && value.type === "image" && typeof value.data === "string" && typeof value.mimeType === "string"
	);
}

function isToolCall(value: unknown): value is ToolCall {
	return (
		isRecord(value) &&
		value.type === "toolCall" &&
		typeof value.id === "string" &&
		typeof value.name === "string" &&
		isRecord(value.arguments)
	);
}

export function supervisorSessionEvent(
	event: Record<string, unknown>,
	assembler?: SupervisorMessageAssembler,
): SupervisorSessionEvent | undefined {
	switch (event.type) {
		case "agent_start":
		case "turn_start":
			return { type: event.type };
		case "agent_end": {
			if (!Array.isArray(event.messages)) return undefined;
			assembler?.close();
			const messages = event.messages.filter(isTranscriptMessage);
			// The RPC wire flags a stopped loop whose run goes on (see `loop-end-wire.ts`).
			if (event.isTerminal === false) {
				return {
					type: "agent_pause",
					messages,
					yielded: event.yielded === true,
					awaiting: event.awaitingAsyncWork === true,
				};
			}
			return { type: "agent_end", messages };
		}
		case "message_start":
		case "message_end":
			if (!isTranscriptMessage(event.message)) return undefined;
			if (assembler && isAssistant(event.message)) assembler.observe(event.messageId, event.message);
			if (event.type === "message_end") assembler?.close();
			return { type: event.type, message: event.message };
		case "message_update": {
			if (!isRecord(event.assistantMessageEvent) || typeof event.assistantMessageEvent.type !== "string")
				return undefined;
			if (isTranscriptMessage(event.message)) {
				if (assembler && isAssistant(event.message)) assembler.observe(event.messageId, event.message);
				break;
			}
			if (!assembler || !isRecord(event.message) || event.message.role !== "assistant") return undefined;
			return assembler.apply(event.messageId, event.assistantMessageEvent);
		}
		case "turn_end":
			if (!isTranscriptMessage(event.message) || !Array.isArray(event.toolResults)) return undefined;
			break;
		case "tool_execution_start":
		case "tool_execution_update":
		case "tool_execution_end":
			if (typeof event.toolName !== "string" || typeof event.toolCallId !== "string") return undefined;
			break;
		case "model_changed":
			return { type: "model_changed" };
		case "thinking_level_changed": {
			const thinkingLevel =
				effectiveSupervisorThinking(event.resolved) ?? effectiveSupervisorThinking(event.thinkingLevel);
			return { type: "thinking_level_changed", thinkingLevel };
		}
		default:
			return undefined;
	}
	// The backend is an OMP RPC host; the envelope above excludes executable RPC messages.
	return event as unknown as SupervisorSessionEvent;
}

/** `auto` and configuration selectors are not observations of effective effort. */
export function effectiveSupervisorThinking(value: unknown) {
	return typeof value === "string" && isEffortTier(value) ? value : undefined;
}

export function isTranscriptMessage(value: unknown): value is AgentMessage {
	if (!isRecord(value) || typeof value.role !== "string") return false;
	if (!["user", "assistant", "toolResult", "custom"].includes(value.role)) return false;
	return typeof value.content === "string" || Array.isArray(value.content);
}

function number(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function messageText(value: Record<string, unknown>): string {
	if (typeof value.content === "string") return value.content;
	if (!Array.isArray(value.content)) return "";
	return value.content
		.flatMap(block =>
			isRecord(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : [],
		)
		.join("\n");
}

export function initialSupervisorProgress(id: string, task: string, index: number): AgentProgress {
	return {
		id,
		index,
		agent: "supervisor",
		agentSource: "user",
		task,
		description: oneLineLabel(task),
		status: "running",
		recentTools: [],
		recentOutput: [],
		toolCount: 0,
		requests: 0,
		tokens: 0,
		cost: 0,
		durationMs: 0,
	};
}

/** Reduce one cursor-delimited frame; only completed messages enter the durable transcript. */
export function projectSupervisorEvent(
	row: SupervisorEvent,
	progress: AgentProgress,
	execution: ExternalAgentExecution,
	appendTranscript: (entry: Record<string, unknown>) => void,
): void {
	const event = row.event;
	const now = typeof event.timestamp === "number" ? event.timestamp : Date.now();
	if (event.type === "model_changed") {
		execution.model = undefined;
		execution.thinking = undefined;
	}
	if (event.type === "thinking_level_changed") {
		execution.thinking =
			effectiveSupervisorThinking(event.resolved) ?? effectiveSupervisorThinking(event.thinkingLevel);
	}
	if (event.type === "tool_execution_start" && typeof event.toolName === "string") {
		progress.toolCount++;
		progress.currentTool = event.toolName;
		progress.currentToolStartMs = now;
		progress.currentToolArgs = summarizeToolArgs(event.args) || undefined;
		if (typeof event.intent === "string") progress.lastIntent = oneLineLabel(event.intent);
	} else if (event.type === "tool_execution_end") {
		if (progress.currentTool) {
			progress.recentTools.unshift({ tool: progress.currentTool, args: progress.currentToolArgs ?? "", endMs: now });
			progress.recentTools.length = Math.min(progress.recentTools.length, 5);
		}
		progress.currentTool = undefined;
		progress.currentToolArgs = undefined;
		progress.currentToolStartMs = undefined;
	}
	if ((event.type === "message_update" || event.type === "message_end") && isRecord(event.message)) {
		const message = event.message;
		if (message.role === "assistant") {
			progress.recentOutput = messageText(message)
				.split("\n")
				.filter(line => line.trim())
				.slice(-8)
				.reverse()
				.map(line => oneLineLabel(line));
			if (event.type === "message_end") {
				progress.requests++;
				if (isRecord(message.usage)) {
					const usage = message.usage;
					progress.tokens += number(usage.input) + number(usage.output) + number(usage.cacheWrite);
					progress.contextTokens = number(usage.totalTokens);
					if (isRecord(usage.cost)) progress.cost += number(usage.cost.total);
				}
				if (typeof message.model === "string" && typeof message.provider === "string") {
					execution.model = `${message.provider}/${message.model}`;
				}
			}
		}
		if (event.type === "message_end" && isTranscriptMessage(message)) {
			appendTranscript({
				type: "message",
				id: `${progress.id}:${row.cursor}`,
				parentId: null,
				timestamp: new Date(typeof message.timestamp === "number" ? message.timestamp : now).toISOString(),
				message,
			});
		}
	}
}

/** Live rendering state is bounded to the current message and unfinished tools, not every delta. */
export class SupervisorViewState {
	readonly messages: AgentMessage[] = [];
	readonly #active = new Map<string, AgentEvent[]>();
	#terminalSeen = false;

	reset(): void {
		this.messages.length = 0;
		this.#active.clear();
		this.#terminalSeen = false;
	}

	snapshot(): ExternalAgentViewEvent {
		const events: AgentEvent[] = [];
		for (const active of this.#active.values()) events.push(...active);
		return { type: "reset", messages: this.messages.slice(), events };
	}

	/**
	 * The job's final answer is both its last assistant text and the result report. Drop that
	 * text from the view's copy of the message so the result card that follows is the one
	 * representation drawn; the durable transcript (`readTranscript`, model reads) keeps it.
	 */
	dropRepeatedReport(report: string): void {
		const wanted = report.trim();
		if (!wanted) return;
		for (let index = this.messages.length - 1; index >= 0; index--) {
			const message = this.messages[index]!;
			if (message.role !== "assistant") continue;
			if (messageText(message as unknown as Record<string, unknown>).trim() === wanted) {
				this.messages[index] = { ...message, content: message.content.filter(block => block.type !== "text") };
			}
			return;
		}
	}

	/** Close interrupted stream/tool cards honestly when the process ended without its last frame. */
	terminalEvents(status: SupervisorStatus): AgentEvent[] {
		if (this.#terminalSeen) return [];
		const events: AgentEvent[] = [];
		const explanation = `Supervisor execution ${status}; the stream ended before this operation completed.`;
		for (const active of this.#active.values()) {
			const event = active.at(-1);
			if (!event) continue;
			if (
				(event.type === "message_start" || event.type === "message_update") &&
				event.message.role === "assistant"
			) {
				events.push({
					type: "message_end",
					message: {
						...event.message,
						stopReason: status === "canceled" ? "aborted" : "error",
						errorMessage: explanation,
					},
				});
			} else if (event.type === "tool_execution_start" || event.type === "tool_execution_update") {
				const partial =
					event.type === "tool_execution_update" && isRecord(event.partialResult)
						? event.partialResult
						: undefined;
				const content: ToolResultMessage["content"] = [];
				if (Array.isArray(partial?.content)) {
					for (const block of partial.content) {
						if (!isRecord(block)) continue;
						if (block.type === "text" && typeof block.text === "string")
							content.push({ type: "text", text: block.text });
						else if (
							block.type === "image" &&
							typeof block.data === "string" &&
							typeof block.mimeType === "string"
						)
							content.push({ type: "image", data: block.data, mimeType: block.mimeType });
					}
				}
				content.push({ type: "text", text: explanation });
				events.push(
					{
						type: "tool_execution_end",
						toolCallId: event.toolCallId,
						toolName: event.toolName,
						result: { ...partial, content },
						isError: true,
					},
					{
						type: "message_end",
						message: {
							role: "toolResult",
							toolCallId: event.toolCallId,
							toolName: event.toolName,
							content,
							details: partial?.details,
							isError: true,
							timestamp: Date.now(),
						},
					},
				);
			}
		}
		events.push({ type: "agent_end", messages: [] });
		return events;
	}

	apply(event: Exclude<SupervisorSessionEvent, { type: "model_changed" | "thinking_level_changed" }>): void {
		switch (event.type) {
			case "agent_start":
			case "turn_start":
				this.#terminalSeen = false;
				break;
			case "message_start":
				this.#active.set("message", [event]);
				break;
			case "message_update":
				this.#active.set("message", [{ type: "message_start", message: event.message }, event]);
				break;
			case "message_end":
				this.#active.delete("message");
				break;
			case "tool_execution_start":
				this.#active.set(`tool:${event.toolCallId}`, [event]);
				break;
			case "tool_execution_update": {
				const start = this.#active.get(`tool:${event.toolCallId}`)?.[0] ?? {
					type: "tool_execution_start",
					toolCallId: event.toolCallId,
					toolName: event.toolName,
					args: event.args,
				};
				this.#active.set(`tool:${event.toolCallId}`, [start, event]);
				break;
			}
			case "tool_execution_end":
				this.#active.delete(`tool:${event.toolCallId}`);
				break;
			case "agent_pause":
				this.#terminalSeen = false;
				this.#active.clear();
				break;
			case "agent_end":
				this.#terminalSeen = true;
				this.#active.clear();
				break;
		}
	}
}
