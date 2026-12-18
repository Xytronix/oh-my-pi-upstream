/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { signal, type UiNode } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import type { AssistantTextRenderer } from "../../../../src/extensibility/extensions/render-types";
import { projectAssistantReasoningForDisplay } from "../../../../src/session/transcript/reasoning-display";
import { messageHasDisplayableThinking } from "../../../../src/session/transcript/thinking-display";
import { splitAssistantMessageToolTimeline } from "../../../../src/session/transcript/transcript-render-helpers";
import {
	AssistantMessageBlock,
	type AssistantMessageModel,
} from "../../../../src/ui/transcript/messages/assistant-message";
import { single } from "./harness";

const env = staticEnvironment(loadThemeSync("dark"), { now: 0 });

function message(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-completions",
		provider: "openrouter",
		model: "display-fixture",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
	};
}

function prose(text: string): AssistantMessage {
	return message([{ type: "text", text }]);
}

function block(model: Omit<AssistantMessageModel, "now">): UiNode {
	return single(<AssistantMessageBlock model={{ ...model, now: () => 0 }} />);
}

/** The thinking sections under a rendered reply (the terminal paints their body without a head). */
function thinkingSections(node: UiNode): UiNode[] {
	const found: UiNode[] = [];
	const visit = (current: UiNode): void => {
		const role = (current.props() as { role?: string }).role;
		if (current.kind === "section" && role?.startsWith("omp.thinking")) found.push(current);
		for (const child of current.children()) visit(child);
	};
	visit(node);
	return found;
}

function plain(node: UiNode, width = 80): string {
	return paintNode(env, node, width)
		.rows.map(row => stripEscapes(row).trimEnd())
		.join("\n");
}

describe("assistant reasoning display projection", () => {
	it("routes recognized assistant reasoning into hideable thinking without changing history", () => {
		const open = "<think>";
		const source = prose(`${open}Private plan\n</think>Public answer`);
		const saved = JSON.stringify(source);
		const shownNode = block({ message: source, finalized: true, expandThinking: true });
		const shown = plain(shownNode);
		const hidden = plain(block({ message: source, finalized: true, hideThinking: true }));
		const sections = thinkingSections(shownNode);
		expect(sections).toHaveLength(1);
		expect((sections[0]!.props() as { collapsed?: boolean }).collapsed).toBe(false);
		expect(shown).toContain("Private plan");
		expect(shown).not.toContain(open);
		expect(hidden).not.toContain("Private plan");
		expect(hidden).toContain("Public answer");
		expect(messageHasDisplayableThinking(source, true)).toBe(true);
		expect(JSON.stringify(source)).toBe(saved);
	});

	it("preserves literal spans, backtick and tilde fences, and unrelated markup", () => {
		const text = [
			"`<think>inline</think>` and ``<thinking>wide</thinking>``",
			"~~~xml",
			"<think>tilde</think>",
			"```thinking",
			"still literal",
			"~~~",
			"````xml",
			"<thinking>backtick</thinking>",
			"```",
			"````",
			'<div>markup</div><thinking signature="literal">unchanged</thinking>',
		].join("\n");
		expect(projectAssistantReasoningForDisplay(prose(text)).content).toEqual([{ type: "text", text }]);
		expect(messageHasDisplayableThinking(prose(text), false)).toBe(false);
		expect(
			messageHasDisplayableThinking({ role: "user", content: "<think>human markup</think>", timestamp: 0 }, false),
		).toBe(false);
	});

	it("does not let code examples close typed or wrapped reasoning", () => {
		const body = "Use `</think>` literally.\n~~~xml\n</think>\n~~~\nContinue planning.";
		const thinking = {
			type: "thinking" as const,
			thinking: `<think>${body}</think>`,
			thinkingSignature: "opaque-signature",
		};
		const source = message([thinking, { type: "text", text: "Answer" }]);
		const projected = projectAssistantReasoningForDisplay(source);
		expect(projected.content).toEqual([
			{ ...thinking, thinking: body },
			{ type: "text", text: "Answer" },
		]);
		expect(thinking.thinking).toBe(`<think>${body}</think>`);
		expect(projectAssistantReasoningForDisplay(prose(`<think>${body}</think>Answer`)).content).toEqual([
			{ type: "thinking", thinking: body },
			{ type: "text", text: "Answer" },
		]);
	});

	it("keeps delimiter and code context across adjacent text blocks", () => {
		const source = message([
			{ type: "text", text: "<thi" },
			{ type: "text", text: "nk>Plan</think>\n~~~xml\n" },
			{ type: "text", text: "<think>literal</think>\n~~~" },
		]);
		expect(projectAssistantReasoningForDisplay(source).content).toEqual([
			{ type: "thinking", thinking: "Plan" },
			{ type: "text", text: "\n~~~xml\n<think>literal</think>\n~~~" },
		]);
	});

	it("holds partial delimiters without publishing wrapper bytes and settles like a replay", () => {
		const current = signal<AssistantMessage | undefined>(prose("<thi"));
		const transient = signal(true);
		const finalized = signal(false);
		const live = block({ message: current, transient, finalized, expandThinking: true });
		expect(plain(live).trim()).toBe("");
		const body = "First planning paragraph.\n\nSecond planning paragraph.\n\nPending";
		current.set(prose(`<think>${body}</thi`));
		const streamed = plain(live);
		expect(streamed).toContain("Pending");
		expect(streamed).not.toContain("</thi");
		expect(streamed).not.toContain("<think>");
		const final = prose(`<think>${body}</think>Answer`);
		current.set(final);
		transient.set(false);
		finalized.set(true);
		// The live block timed its thought; the replay never saw it stream. Compare the body.
		const settled = (text: string) =>
			text
				.split("\n")
				.filter(row => !row.includes("Thought"))
				.join("\n");
		const replay = plain(block({ message: final, finalized: true, expandThinking: true }));
		expect(settled(plain(live))).toBe(settled(replay));
		expect(replay).toContain("Answer");
		expect(replay).not.toContain("</think>");
	});

	it("resolves a streaming thinking fence at EOF without retaining its close", () => {
		const source = prose("```thinking\nPlan\n```");
		expect(projectAssistantReasoningForDisplay(source, true).content).toEqual([
			{ type: "thinking", thinking: "Plan\n" },
		]);
		expect(projectAssistantReasoningForDisplay(source).content).toEqual([{ type: "thinking", thinking: "Plan\n" }]);
	});

	it("never retroactively reclassifies prose from a bare closing tag", () => {
		const text = "Visible prose</think> remains prose";
		expect(projectAssistantReasoningForDisplay(prose(text)).content).toEqual([{ type: "text", text }]);
	});
});

describe("assistant text renderers under reasoning projection", () => {
	it("keeps full reply indexes when reasoning projection splits text after a tool call", () => {
		const source = {
			...message([
				{ type: "text", text: "before" },
				{ type: "toolCall", id: "call-1", name: "read", arguments: {} },
				{ type: "text", text: "<think>private reasoning</think>answer" },
				{ type: "thinking", thinking: "more reasoning" },
				{ type: "text", text: "after" },
			]),
			api: "anthropic-messages",
		} as AssistantMessage;
		const before = structuredClone(source);
		const seen = new Map<string, number>();
		const record: AssistantTextRenderer = ({ text, contentIndex }) => {
			seen.set(text, contentIndex);
			return undefined;
		};
		const timeline = splitAssistantMessageToolTimeline(source);
		const segments: [AssistantMessage, number][] = [[timeline.beforeTools, 0]];
		for (const [id, segment] of timeline.afterToolCalls) segments.push([segment, timeline.contentOffsets.get(id)!]);
		for (const [segment, contentOffset] of segments) {
			plain(block({ message: segment, finalized: true, textRenderers: [record], contentOffset }));
		}
		expect(Object.fromEntries(seen)).toEqual({ before: 0, answer: 2, after: 4 });
		expect(source).toEqual(before);
	});
});
