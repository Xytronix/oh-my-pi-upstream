import { describe, expect, it } from "bun:test";
import { rerankEvidence, RERANK_MAX_ITEMS, type EvidenceItem } from "../../src/decision/rerank";
import type {
	DecisionBackend,
	DecisionEntryContext,
	DecisionQuestionResult,
	DecisionRequest,
	DecisionResult,
} from "../../src/decision";
import { DECISION_CONTRACT_VERSION } from "../../src/decision";
import { testSettings } from "./fixtures";
import { cfgDecisionBackend } from "@oh-my-pi/pi-coding-agent/decision/settings";
interface CapturingBackend extends DecisionBackend {
	request?: DecisionRequest;
}

function backend(answer: (questionId: string) => number | undefined): CapturingBackend {
	const out: CapturingBackend = {
		id: "typesafe",
		modelVersion: "test-rerank",
		capabilities: {
			choice: true,
			score: true,
			noul: true,
			maxChoiceOptions: 255,
			maxScoreLevels: 10,
			batch: true,
			maxStateBytes: 1_000_000,
			confidenceKind: "none",
		},
		status: () => ({
			id: "typesafe",
			configured: true,
			availability: "available",
			breaker: "closed",
			callsThisSession: 0,
			spendThisSessionUsd: 0,
		}),
		evaluate: async request => {
			out.request = request;
			const results: Record<string, DecisionQuestionResult> = {};
			for (const question of request.questions) {
				const value = answer(question.id);
				results[question.id] =
					value === undefined
						? {
								questionId: question.id,
								version: question.version,
								abstained: true,
								abstainReason: "missing-answer",
							}
						: {
								questionId: question.id,
								version: question.version,
								abstained: false,
								answer: { kind: "noul", noul: value, confidenceKind: "none" },
							};
			}
			return {
				contractVersion: DECISION_CONTRACT_VERSION,
				results,
				timing: { startedAtMs: 0, durationMs: 1, deadlineMs: 100, timedOut: false },
				provenance: {
					backend: "typesafe",
					modelVersion: "test-rerank",
					policyVersion: 1,
					snapshotId: request.state.snapshotId,
					workspaceId: request.state.workspaceId,
					permissionScopeId: request.state.permissionScopeId,
					cacheHit: false,
					attempts: 1,
				},
			} satisfies DecisionResult;
		},
	};
	return out;
}

function entry(fake: DecisionBackend, mode: "automatic" | "suggest" = "automatic"): DecisionEntryContext {
	return {
		settings: testSettings({ "decision.backend": "typesafe", "decision.rerank.mode": mode }),
		sessionId: "rerank",
		generation: 0,
		sequence: 0,
		agentKind: "main",
		isAdvisorSession: false,
		depth: 0,
		backend: fake,
	};
}

const items: EvidenceItem[] = [
	{
		id: "a",
		sourceKind: "grep",
		sourceId: "file-a",
		lineRange: { start: 4, end: 8 },
		timestamp: "2026-01-01",
		text: "unrelated",
		score: 0.9,
	},
	{
		id: "b",
		sourceKind: "grep",
		sourceId: "file-b",
		lineRange: { start: 20, end: 21 },
		timestamp: "2026-02-02",
		text: "direct answer",
		score: 0.2,
	},
];

describe("rerank evidence identity", () => {
	it("reorders without dropping identity or provenance", async () => {
		const result = await rerankEvidence(
			items,
			"answer",
			entry(backend(id => (id === "is_relevant::1" || id === "answers_question::1" ? 0.95 : 0.05))),
		);
		expect(result.map(item => item.id)).toEqual(["b", "a"]);
		expect(result).toHaveLength(items.length);
		expect(result.find(item => item.id === "a")).toMatchObject({
			sourceId: "file-a",
			lineRange: { start: 4, end: 8 },
			timestamp: "2026-01-01",
		});
		expect(result.find(item => item.id === "a")?.text).toContain(
			"[evidence id=a source=grep:file-a range=source-lines:4-8 timestamp=2026-01-01]",
		);
	});

	it("returns the original order and object identities on abstention", async () => {
		const result = await rerankEvidence(items, "answer", entry(backend(() => undefined)));
		expect(result).toEqual(items);
		expect(result[0]).toBe(items[0]);
		expect(result[1]).toBe(items[1]);
	});

	it("preselects over-limit candidates deterministically by score", async () => {
		const many = Array.from({ length: RERANK_MAX_ITEMS + 3 }, (_, index) => ({
			id: `i${index}`,
			sourceKind: "web",
			sourceId: `u${index}`,
			text: `text ${index}`,
			score: index,
		}));
		const fake = backend(() => 0.8);
		const result = await rerankEvidence(many, "text", entry(fake));
		const sent = fake.request?.state.payload as { candidates: Array<{ id: string }> };
		expect(sent.candidates).toHaveLength(RERANK_MAX_ITEMS);
		expect(sent.candidates[0].id).toBe(`i${many.length - 1}`);
		expect(result).toHaveLength(many.length);
		expect(new Set(result.map(item => item.id)).size).toBe(many.length);
	});
	it("applies completion Noul reranking instead of silently downgrading to shadow", async () => {
		const source = backend(id => (id === "is_relevant::1" || id === "answers_question::1" ? 0.95 : 0.05));
		const completion: DecisionBackend = {
			...source,
			id: "completion",
			capabilities: { ...source.capabilities, confidenceKind: "self-report" },
			status: () => ({ ...source.status(), id: "completion" }),
			evaluate: async (request, context) => {
				const result = await source.evaluate(request, context);
				result.provenance.backend = "completion";
				return result;
			},
		};
		const context = entry(completion);
		cfgDecisionBackend.override(context.settings, "completion");
		const result = await rerankEvidence(items, "answer", context);
		expect(result.map(item => item.id)).toEqual(["b", "a"]);
		expect(result[0]).toMatchObject({
			sourceId: "file-b",
			lineRange: { start: 20, end: 21 },
			timestamp: "2026-02-02",
		});
	});
});
