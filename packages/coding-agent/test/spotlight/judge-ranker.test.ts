import { describe, expect, it } from "bun:test";
import { AGGRESSIVE_SHAKE_CONFIG, type SessionEntry, Tokenizer } from "@oh-my-pi/pi-agent-core";
import type { JudgmentRequest, JudgmentResult, Questions } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgJudgmentEnabled } from "@oh-my-pi/pi-coding-agent/judgment/settings";
import {
	COMPACTION_JUDGE_QUESTIONS,
	planSpotlightCompaction,
	type SpotlightRanker,
} from "@oh-my-pi/pi-coding-agent/session/compaction";
import { rankerSessionAccess } from "@oh-my-pi/pi-coding-agent/spotlight/access";
import { SpotlightError } from "@oh-my-pi/pi-coding-agent/spotlight/client";
import { FallbackRanker, JudgeRanker } from "@oh-my-pi/pi-coding-agent/spotlight/judge-ranker";
import { JUDGE_CHUNK_CHARS } from "@oh-my-pi/pi-coding-agent/spotlight/judge-scorer";

const tokenizer = new Tokenizer();
const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

let nextId = 0;
function entryOf(message: unknown): SessionEntry {
	nextId++;
	return {
		type: "message",
		id: `e${nextId}`,
		parentId: nextId > 1 ? `e${nextId - 1}` : null,
		timestamp: new Date().toISOString(),
		message,
	} as SessionEntry;
}
const user = (text: string) => entryOf({ role: "user", content: text, timestamp: Date.now() });
const call = (id: string, path: string) =>
	entryOf({
		role: "assistant",
		content: [{ type: "toolCall", id, name: "read", arguments: { path } }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-5-5",
		stopReason: "toolUse",
		usage: ZERO_USAGE,
		timestamp: Date.now(),
	});
const out = (id: string, text: string) =>
	entryOf({
		role: "toolResult",
		toolCallId: id,
		toolName: "read",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: Date.now(),
	});
const reply = (text: string) =>
	entryOf({
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-5-5",
		stopReason: "stop",
		usage: ZERO_USAGE,
		timestamp: Date.now(),
	});
const body = (topic: string, lines = 60) => Array.from({ length: lines }, (_, i) => `${topic} line ${i}`).join("\n");

/** Three read turns; only `dpop.ts` matters for the followup. */
function session(): SessionEntry[] {
	return [
		user("Investigate auth and billing"),
		call("c-auth", "src/auth/dpop.ts"),
		out("c-auth", body("DPoP token proof verification")),
		reply("Checked DPoP flow."),
		user("Also check billing"),
		call("c-bill", "src/billing/invoice.ts"),
		out("c-bill", body("Stripe invoice PDF generator")),
		reply("Checked billing."),
		user("Also check theme"),
		call("c-theme", "src/ui/theme.ts"),
		out("c-theme", body("CSS color palette variables")),
		reply("Checked theme. Ready."),
	];
}

/** The keyed items a {@link JudgeRanker} request carries in its state. */
function itemsOf(request: JudgmentRequest): Record<string, string> {
	const state = request.state;
	if (!state || typeof state !== "object" || Array.isArray(state) || !("items" in state)) throw new Error("no items");
	const items: Record<string, string> = {};
	for (const [key, text] of Object.entries(state.items as object)) items[key] = String(text);
	return items;
}

/** A judge answering each `<question>_<item>` key with `answer(item text, question)`, recording every request. */
function fakeJudge(answer: (item: string, question: string) => number) {
	const requests: JudgmentRequest[] = [];
	const judge = {
		async judge<Q extends Questions>(request: JudgmentRequest<Q>): Promise<JudgmentResult<Q>> {
			requests.push(request);
			const items = itemsOf(request);
			const answers: Record<string, unknown> = {};
			for (const key of Object.keys(request.questions)) {
				const [question, item] = key.split("_");
				answers[key] = { type: "noul", noul: answer(items[item!]!, question!) };
			}
			return {
				answers,
				usage: { input: 100, output: 0, totalTokens: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.002 } },
			} as unknown as JudgmentResult<Q>;
		},
	};
	return { judge, requests };
}

const plan = (client: SpotlightRanker) =>
	planSpotlightCompaction(
		session(),
		tokenizer,
		{ ...AGGRESSIVE_SHAKE_CONFIG, protectTokens: 0, targetTokens: 1_200 },
		{ client, query: "does DPoP replay check validate jti?" },
	);

describe("judge-ranked compaction", () => {
	it("ranks with the judge alone, reports its spend, and keeps the followup's context", async () => {
		const { judge, requests } = fakeJudge((item, question) =>
			question === "followup" && item.includes("dpop") ? 0.99 : 0.05,
		);
		const entries = session();
		const { plan: result, ranking } = await planSpotlightCompaction(
			entries,
			tokenizer,
			{ ...AGGRESSIVE_SHAKE_CONFIG, protectTokens: 0, targetTokens: 1_200 },
			{
				client: new JudgeRanker(judge, 5_000, COMPACTION_JUDGE_QUESTIONS),
				query: "does DPoP replay check validate jti?",
			},
		);

		expect(ranking.usedSpotlight).toBe(true);
		expect(ranking.fallbackCause).toBeUndefined();
		expect(ranking.calls).toBe(requests.length);
		expect(ranking.inputTokens).toBe(100 * requests.length);
		expect(ranking.costUsd).toBeCloseTo(0.002 * requests.length);
		// Both rubrics ride the state once; every question points at one.
		expect(requests[0]!.state).toMatchObject({ intent: "does DPoP replay check validate jti?" });
		expect(Object.keys((requests[0]!.state as { criteria: object }).criteria)).toEqual(["followup", "state"]);
		expect(JSON.stringify(requests[0]!.questions)).not.toContain(COMPACTION_JUDGE_QUESTIONS.state!.criteria.yes);
		expect(result.items.some(item => item.region.entry === entries[2])).toBe(false);
		expect(result.items.some(item => item.region.entry === entries[6])).toBe(true);
	});

	it("splits long briefs by size, never truncating an item or dropping a score", async () => {
		const { judge, requests } = fakeJudge(item => (item.startsWith("keep") ? 1 : 0));
		const items = Array.from({ length: 40 }, (_, i) => `${i === 33 ? "keep" : "drop"} ${"x".repeat(3_590)}`);
		const reply = await new JudgeRanker(judge, 5_000, COMPACTION_JUDGE_QUESTIONS).rank({
			state: {},
			source: "turns",
			items,
			questions: { state: "probe" },
		});
		for (const request of requests) {
			const sent = Object.values(itemsOf(request));
			expect(sent.reduce((sum, text) => sum + text.length, 0)).toBeLessThanOrEqual(JUDGE_CHUNK_CHARS);
			expect(sent.every(text => text.length === 3_595)).toBe(true);
		}
		expect(requests.length).toBeGreaterThan(1);
		expect(reply.calls).toBe(requests.length);
		expect(reply.scores.state).toHaveLength(40);
		expect(reply.scores.state!.indexOf(1)).toBe(33);
	});

	it("falls back to the algorithmic ranking with the judge's cause and spend when the judge fails", async () => {
		const failing = {
			judge: async () => {
				throw new Error("judgment: no judge model available");
			},
		};
		const { plan: result, ranking } = await plan(new JudgeRanker(failing, 5_000, COMPACTION_JUDGE_QUESTIONS));
		expect(ranking.usedSpotlight).toBe(false);
		expect(ranking.fallbackCause).toBe("no_judge");
		expect(ranking.calls).toBe(1);
		expect(result.tokensFreed).toBeGreaterThan(0);

		const { ranking: unresolved } = await plan(new JudgeRanker(undefined, 5_000, COMPACTION_JUDGE_QUESTIONS));
		expect(unresolved.fallbackCause).toBe("no_judge");
		expect(unresolved.calls).toBe(0);
	});

	it("under auto, hands a request Stencil refuses to the judge and counts both", async () => {
		const stencil: SpotlightRanker = {
			rank: async () => {
				throw new SpotlightError("no stencil credential", 0, "no_credential");
			},
		};
		const { judge, requests } = fakeJudge(item => (item.includes("dpop") ? 0.9 : 0.1));
		const { ranking } = await plan(
			new FallbackRanker(stencil, new JudgeRanker(judge, 5_000, COMPACTION_JUDGE_QUESTIONS)),
		);
		expect(ranking.usedSpotlight).toBe(true);
		expect(requests.length).toBeGreaterThan(0);
		expect(ranking.calls).toBe(requests.length + 1);

		const { ranking: both } = await plan(
			new FallbackRanker(stencil, new JudgeRanker(undefined, 5_000, COMPACTION_JUDGE_QUESTIONS)),
		);
		expect(both.usedSpotlight).toBe(false);
		expect(both.fallbackCause).toBe("no_judge");
		expect(both.calls).toBe(1);
	});
});

describe("rankerSessionAccess", () => {
	const noStencil = {};

	it("grants the judge ranker without any Stencil credential, and Stencil without one is unavailable", () => {
		expect(
			rankerSessionAccess(Settings.isolated({ "spotlight.ranker": "judge" }), undefined, "anthropic", noStencil),
		).toBe("granted");
		expect(
			rankerSessionAccess(Settings.isolated({ "spotlight.ranker": "auto" }), undefined, "anthropic", noStencil),
		).toBe("granted");
		expect(rankerSessionAccess(Settings.isolated({}), undefined, "anthropic", noStencil)).toBe("unavailable");
	});

	it("follows judgment policy under judge", () => {
		const off = Settings.isolated({ "spotlight.ranker": "judge" });
		// Judgment policy is trusted-global: only the global layer can turn it off.
		off.writeValue(cfgJudgmentEnabled, false, "global");
		expect(rankerSessionAccess(off, undefined, "anthropic", noStencil)).toBe("unavailable");
	});
});
