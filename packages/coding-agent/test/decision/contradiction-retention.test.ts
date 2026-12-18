import { describe, expect, it } from "bun:test";
import { rerankEvidence, type EvidenceItem } from "../../src/decision/rerank";
import type { DecisionBackend, DecisionEntryContext, DecisionQuestionResult, DecisionResult } from "../../src/decision";
import { DECISION_CONTRACT_VERSION } from "../../src/decision";
import { testSettings } from "./fixtures";

const items: EvidenceItem[] = [
	{ id: "popular", sourceKind: "memory", sourceId: "memory:popular", text: "popular but wrong", score: 0.9 },
	{ id: "counter", sourceKind: "memory", sourceId: "memory:counter", text: "counterevidence", score: 0.1 },
	{ id: "answer", sourceKind: "memory", sourceId: "memory:answer", text: "direct answer", score: 0.2 },
];

const backend: DecisionBackend = {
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
		const results: Record<string, DecisionQuestionResult> = {};
		for (const question of request.questions) {
			const value =
				question.id === "contradicts_current_hypothesis::1" ? 0.95 : question.id.endsWith("::2") ? 0.9 : 0.1;
			results[question.id] = {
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

function entry(): DecisionEntryContext {
	return {
		settings: testSettings({ "decision.backend": "typesafe", "decision.rerank.mode": "automatic" }),
		sessionId: "rerank",
		generation: 0,
		sequence: 0,
		agentKind: "main",
		isAdvisorSession: false,
		depth: 0,
		backend,
	};
}

describe("rerank contradiction retention", () => {
	it("moves contradicting evidence near the top, marks it, and retains every item", async () => {
		const result = await rerankEvidence(items, "current hypothesis", entry());
		expect(result.map(item => item.id)).toEqual(["counter", "answer", "popular"]);
		expect(result[0].text).toBe("[contradicts] [evidence id=counter source=memory:memory:counter] counterevidence");
		expect(result.map(item => item.id).sort()).toEqual(items.map(item => item.id).sort());
	});
});
