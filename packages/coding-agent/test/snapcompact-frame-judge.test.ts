import { describe, expect, it } from "bun:test";
import type { Context, Judge, JudgmentRequest, Message, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { CompactionJudgeSource } from "@oh-my-pi/pi-coding-agent/session/compaction-judge";
import {
	estimateInlineSavings,
	planInlineSwaps,
	type SnapcompactInlineOptions,
	SnapcompactInlineTransformer,
} from "@oh-my-pi/pi-coding-agent/session/snapcompact-inline";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { isRecord } from "@oh-my-pi/pi-utils";

const SHAPE = "6x12-dim";
const CAPACITY = snapcompact.geometry(snapcompact.resolveShape(undefined, SHAPE)).capacity;
/** Token-dense text spanning two frames of the test shape: comfortably past the floor and the savings gate. */
const LARGE = Array.from({ length: Math.ceil((CAPACITY * 1.7) / 7) }, (_, i) => `w${(i * 7919) % 100000}`).join(" ");
const OPTIONS: SnapcompactInlineOptions = { renderSystemPrompt: "none", renderToolResults: true, shape: SHAPE };

const MODEL = buildModel({
	id: "test-model",
	name: "Test Model",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://example.invalid",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
});

const result = (id: string, toolName = "grep"): ToolResultMessage => ({
	role: "toolResult",
	toolCallId: id,
	toolName,
	content: [{ type: "text", text: LARGE }],
	isError: false,
	timestamp: 0,
});
const user = (text: string): Message => ({ role: "user", content: text, timestamp: 0 });
const context = (...messages: Message[]): Context => ({ systemPrompt: [], messages });
const imaged = (message: Message) =>
	Array.isArray(message.content) && message.content.some(part => part.type === "image");

interface FakeJudge extends Judge {
	requests: JudgmentRequest[];
}

/** Answers each result's relevance from `scores` by tool name; `answer` overrides the reply. */
function fakeJudge(scores: Record<string, number>, answer?: () => Promise<unknown>): FakeJudge {
	const requests: JudgmentRequest[] = [];
	return {
		label: "fake",
		requests,
		judge: (async (request: JudgmentRequest) => {
			requests.push(request);
			if (answer) return answer();
			const { state } = request;
			const tool = isRecord(state) && isRecord(state.result) ? String(state.result.tool) : "";
			return { answers: { needed: { type: "noul", noul: scores[tool] } } };
		}) as Judge["judge"],
	};
}

function judged(judge: Judge, deadlineMs = 3_500) {
	const source: CompactionJudgeSource = { enabled: () => true, deadlineMs: () => deadlineMs, judge: () => judge };
	return new SnapcompactInlineTransformer(OPTIONS, undefined, undefined, undefined, source);
}

describe("snapcompact frame judge", () => {
	it("keeps results the task needs verbatim as text and frees the frame budget for low-relevance ones", () => {
		const shape = snapcompact.resolveShape({ api: "anthropic-messages" });
		const plan = (relevance?: ReadonlyMap<string, number>) =>
			planInlineSwaps({
				options: OPTIONS,
				shape,
				imageLimit: 4,
				existingImages: 0,
				toolResults: [
					{ id: "needed", textTokens: 10_000, frames: 2, imagesThrough: 0 },
					{ id: "skimmed", textTokens: 10_000, frames: 2, imagesThrough: 0 },
					{ id: "unjudged", textTokens: 10_000, frames: 2, imagesThrough: 0 },
				],
				systemPrompt: undefined,
				hasUserMessage: true,
				imageReadResults: false,
				relevance,
			}).toolResults.map(swap => swap.id);
		expect(plan()).toEqual(["needed", "skimmed"]);
		expect(
			plan(
				new Map([
					["needed", 0.9],
					["skimmed", 0.1],
				]),
			),
		).toEqual(["skimmed", "unjudged"]);
	});

	it("judges each new result once against the requests before it, and keeps its form as history grows", async () => {
		const judge = fakeJudge({ grep: 0.9, bash: 0.1 });
		const transformer = judged(judge);
		const first = context(user("rename the parser"), result("call_1", "grep"), result("call_2", "bash"));
		const sent = await transformer.transform(first, MODEL);
		expect(sent.messages[1]).toBe(first.messages[1]);
		expect(imaged(sent.messages[2]!)).toBe(true);
		expect(judge.requests.map(request => request.state)).toEqual([
			{ task: ["rename the parser"], result: { tool: "grep", text: LARGE.slice(0, 6_000) } },
			{ task: ["rename the parser"], result: { tool: "bash", text: LARGE.slice(0, 6_000) } },
		]);

		const grown = context(...first.messages, user("now run the tests"), result("call_3", "bash"));
		const next = await transformer.transform(grown, MODEL);
		expect(next.messages.slice(0, 3)).toEqual(sent.messages);
		expect(judge.requests).toHaveLength(3);
		expect(judge.requests[2]!.state).toMatchObject({ task: ["rename the parser", "now run the tests"] });

		const estimate = await estimateInlineSavings({
			options: OPTIONS,
			model: MODEL,
			systemPrompt: [],
			messages: grown.messages,
			relevance: transformer.relevance,
		});
		expect(estimate.toolResults?.swapped).toBe(2);
	});

	it.each([
		["a failed judgment", () => Promise.reject(new Error("judge down"))],
		["a missing answer", async () => ({ answers: {} })],
		["a judge that never settles", () => new Promise(() => {})],
	])("keeps the deterministic choice on %s, for good", async (_label, answer) => {
		const judge = fakeJudge({}, answer);
		const transformer = judged(judge, 50);
		const sample = context(user("rename the parser"), result("call_1"), result("call_2"));
		const deterministic = await new SnapcompactInlineTransformer(OPTIONS).transform(sample, MODEL);
		expect(await transformer.transform(sample, MODEL)).toEqual(deterministic);
		const calls = judge.requests.length;
		expect(await transformer.transform(sample, MODEL)).toEqual(deterministic);
		expect(judge.requests).toHaveLength(calls);
	});
});
