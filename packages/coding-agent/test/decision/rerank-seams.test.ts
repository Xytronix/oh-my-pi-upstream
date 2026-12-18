import { describe, expect, it } from "bun:test";
import { rerankEvidence, type EvidenceItem } from "../../src/decision/rerank";
import {
	DECISION_CONTRACT_VERSION,
	type DecisionBackend,
	type DecisionEntryContext,
	type DecisionQuestionResult,
	type DecisionResult,
} from "../../src/decision";
import { testSettings } from "./fixtures";

const fake: DecisionBackend = {
	id: "typesafe",
	modelVersion: "seam-test",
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
			const value = question.id.endsWith("::1") ? 0.9 : 0.1;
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
				modelVersion: "seam-test",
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

function entry(mode: "off" | "automatic"): DecisionEntryContext {
	return {
		settings: testSettings({ "decision.backend": "typesafe", "decision.rerank.mode": mode }),
		sessionId: "seam",
		generation: 0,
		sequence: 0,
		agentKind: "main",
		isAdvisorSession: false,
		depth: 0,
		backend: fake,
	};
}

const cases: Array<[string, EvidenceItem[]]> = [
	[
		"mnemopi",
		[
			{ id: "mnemopi:a", sourceKind: "mnemopi", sourceId: "bank", timestamp: "2026-01-01", text: "old" },
			{ id: "mnemopi:b", sourceKind: "mnemopi", sourceId: "bank", timestamp: "2026-02-01", text: "answer" },
		],
	],
	[
		"hindsight",
		[
			{ id: "hindsight:a", sourceKind: "hindsight", sourceId: "a", timestamp: "2026-01-01", text: "old" },
			{ id: "hindsight:b", sourceKind: "hindsight", sourceId: "b", timestamp: "2026-02-01", text: "answer" },
		],
	],
	[
		"web search",
		[
			{
				id: "web:a",
				sourceKind: "web",
				sourceId: "https://a",
				lineRange: { kind: "snippet", start: 0, end: 3 },
				text: "old",
			},
			{
				id: "web:b",
				sourceKind: "web",
				sourceId: "https://b",
				lineRange: { kind: "snippet", start: 0, end: 6 },
				text: "answer",
			},
		],
	],
	[
		"deep research",
		[
			{ id: "research:a", sourceKind: "research", sourceId: "https://a", text: "old" },
			{ id: "research:b", sourceKind: "research", sourceId: "https://b", text: "answer" },
		],
	],
];

describe("retrieval rerank seams", () => {
	for (const [name, items] of cases) {
		it(`${name}: off is byte-identical and automatic reorders with provenance`, async () => {
			const off = await rerankEvidence(items, "answer", entry("off"));
			expect(JSON.stringify(off)).toBe(JSON.stringify(items));
			const automatic = await rerankEvidence(items, "answer", entry("automatic"));
			expect(automatic.map(item => item.id)).toEqual([items[1].id, items[0].id]);
			expect(automatic[0].text).toContain(`[evidence id=${items[1].id}`);
			expect(automatic).toHaveLength(items.length);
		});
	}
});
