import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { type InbandScanEvent, ThinkingInbandScanner } from "@oh-my-pi/pi-ai/dialect";

const projectedReasoning = Symbol("projectedReasoning");

/** Raw reply index of a display block, even when reasoning projection split an earlier block. */
export function assistantDisplayContentIndex(message: AssistantMessage, displayIndex: number): number {
	return (message as ProjectedMessage)[projectedReasoning]?.[displayIndex] ?? displayIndex;
}

type ProjectedMessage = AssistantMessage & { [projectedReasoning]?: readonly number[] };
type DisplayPart = { type: "text" | "thinking"; value: string };

/** One exact-input memo per channel; reveal counting and rendering share a snapshot. */
const lastProjection: Partial<
	Record<DisplayPart["type"], { text: string; transient: boolean; parts: readonly DisplayPart[] }>
> = {};

function projectText(text: string, typedThinking: boolean, transient: boolean): readonly DisplayPart[] {
	const key = typedThinking ? "thinking" : "text";
	const cached = lastProjection[key];
	if (cached?.text === text && cached.transient === transient) return cached.parts;
	// Ordinary prose cannot contain a known delimiter. Leave its bytes alone.
	if (!text.includes("<") && !text.includes("`")) {
		return [{ type: typedThinking ? "thinking" : "text", value: text }];
	}
	const scanner = new ThinkingInbandScanner({ impliedOpen: typedThinking });
	const parts: DisplayPart[] = [];
	let inThinking = false;
	let inThinkingFence = false;
	let marker = "\u0000";
	while (text.includes(marker)) marker += "\u0000";
	let literal = "";
	const append = (type: DisplayPart["type"], value: string) => {
		if (!value) return;
		const previous = parts.at(-1);
		if (previous?.type === type) previous.value += value;
		else parts.push({ type, value });
	};
	const consume = (events: readonly InbandScanEvent[]) => {
		for (const event of events) {
			if (event.type === "thinkingStart") inThinking = true;
			else if (event.type === "thinkingEnd") inThinking = false;
			else if (event.type === "text" || event.type === "thinkingDelta") {
				const value = event.type === "text" ? event.text : event.delta;
				append(
					typedThinking || event.type === "thinkingDelta" ? "thinking" : "text",
					// A replacer function: a string replacement would read `$$` in the literal as an escaped `$`.
					value.replaceAll(marker, () => literal),
				);
			}
		}
	};
	// The dialect scanner owns all reasoning grammar. Shield Markdown literals
	// before feeding it: its text-channel code guard lacks tilde fences, and XML
	// reasoning closers inside code otherwise terminate a thinking block early.
	const code = /`+|~{3,}/g;
	let offset = 0;
	for (let match = code.exec(text); match; match = code.exec(text)) {
		const start = match.index;
		consume(scanner.feed(text.slice(offset, start)));
		const run = match[0];
		const lineStart = text.lastIndexOf("\n", start - 1) + 1;
		const atFence = run.length >= 3 && /^ {0,3}$/.test(text.slice(lineStart, start));
		const nl = text.indexOf("\n", start);
		const lineEnd = nl === -1 ? text.length : nl + 1;
		const opener = text.slice(start, lineEnd);
		const probe = new ThinkingInbandScanner();
		const probeText = inThinkingFence ? `\`\`\`thinking\n${opener}` : opener;
		const events = probe.feed(inThinkingFence && nl === -1 && !transient ? `${probeText}\n` : probeText);
		if (inThinkingFence && atFence && events.some(event => event.type === "thinkingEnd")) {
			consume(scanner.feed(opener));
			inThinkingFence = false;
			offset = code.lastIndex = lineEnd;
			continue;
		}
		if (!inThinking && events[0]?.type === "thinkingStart") {
			consume(scanner.feed(opener));
			inThinkingFence = true;
			offset = code.lastIndex = lineEnd;
			continue;
		}
		if (inThinkingFence && nl === -1) {
			consume(scanner.feed(opener));
			offset = text.length;
			break;
		}
		if (transient && nl === -1 && events.length === 0 && run[0] === "`") {
			consume(scanner.feed(opener));
			offset = text.length;
			break;
		}
		let end = text.length;
		if (atFence && !(run[0] === "`" && text.slice(start + run.length, lineEnd).includes("`"))) {
			const close = new RegExp(`^ {0,3}${run[0]}{${run.length},}[ \\t]*(?:\\r?\\n|$)`, "gm");
			close.lastIndex = lineEnd;
			const closing = nl === -1 ? null : close.exec(text);
			if (closing) end = closing.index + closing[0].length;
		} else if (run[0] === "`") {
			const close = /`+/g;
			close.lastIndex = start + run.length;
			for (let closing = close.exec(text); closing; closing = close.exec(text)) {
				if (closing[0].length === run.length) {
					end = close.lastIndex;
					break;
				}
			}
		} else {
			consume(scanner.feed(run));
			offset = code.lastIndex;
			continue;
		}
		literal = text.slice(start, end);
		// Keep a terminating newline visible to the scanner's fence/line state.
		const newline = literal.endsWith("\n") ? "\n" : "";
		if (newline) literal = literal.slice(0, -1);
		consume(scanner.feed(marker + newline));
		offset = code.lastIndex = end;
	}
	consume(scanner.feed(text.slice(offset)));
	if (!transient) consume(scanner.flush());
	lastProjection[key] = { text, transient, parts };
	return parts;
}

/**
 * Display-only projection of typed assistant content. No provider/model guesses,
 * arbitrary XML stripping, or mutation of source blocks/signatures. A bare close
 * never retroactively turns assistant prose into reasoning (unsafe for scrollback).
 * The message-level symbol carries raw content indexes through reveal's shallow
 * copies and prevents reinterpreting projected text; content blocks stay unchanged.
 * JSON history never receives this display-only copy.
 */
export function projectAssistantReasoningForDisplay(message: AssistantMessage, transient = false): AssistantMessage {
	if ((message as ProjectedMessage)[projectedReasoning]) return message;
	if (
		!message.content.some(block => {
			const text = block.type === "text" ? block.text : block.type === "thinking" ? block.thinking : "";
			return text.includes("<") || text.includes("`");
		})
	)
		return message;
	const content: AssistantMessage["content"] = [];
	const sourceIndexes: number[] = [];
	for (let index = 0; index < message.content.length; index++) {
		const block = message.content[index]!;
		if (block.type !== "text" && block.type !== "thinking") {
			content.push(block);
			sourceIndexes.push(index);
			continue;
		}
		let text = block.type === "text" ? block.text : block.thinking;
		const firstIndex = index;
		// Providers can split one text channel across adjacent content blocks.
		// Parse the run together so neither delimiter halves nor literal code
		// lose their context at that display-only boundary.
		if (block.type === "text") {
			while (message.content[index + 1]?.type === "text") {
				text += (message.content[++index] as Extract<AssistantMessage["content"][number], { type: "text" }>).text;
			}
		}
		const parts = projectText(text, block.type === "thinking", transient && index === message.content.length - 1);
		if (firstIndex === index && parts.length === 1 && parts[0]!.type === block.type && parts[0]!.value === text) {
			content.push(block);
			sourceIndexes.push(firstIndex);
			continue;
		}
		for (const part of parts) {
			const projected =
				part.type === "text"
					? { ...block, type: "text" as const, text: part.value }
					: block.type === "thinking"
						? { ...block, thinking: part.value }
						: { type: "thinking" as const, thinking: part.value };
			content.push(projected);
			sourceIndexes.push(firstIndex);
		}
	}
	return { ...message, content, [projectedReasoning]: sourceIndexes } as ProjectedMessage;
}
