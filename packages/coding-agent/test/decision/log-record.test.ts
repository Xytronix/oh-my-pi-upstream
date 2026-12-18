import { describe, expect, it } from "bun:test";
import {
	buildDecisionLogRecord,
	type BuildLogRecordInput,
	type DecisionLogSink,
	writeDecisionLog,
	writeDecisionOutcome,
} from "../../src/decision/log";
import type { DecisionLogRecord, DecisionOutcomeRecord } from "../../src/decision/types";
import { testResult, testState } from "./fixtures";

function journal() {
	const entries: Array<{ id: string; customType: string; serialized: string }> = [];
	const sink: DecisionLogSink = {
		appendCustomEntry(customType, data) {
			const id = `entry-${entries.length + 1}`;
			// Capture the persisted bytes, not a reference later mutated by the writer.
			entries.push({ id, customType, serialized: JSON.stringify(data) });
			return id;
		},
	};
	return { entries, sink };
}

function logInput(overrides: Partial<BuildLogRecordInput> = {}): BuildLogRecordInput {
	const state = testState();
	return {
		decisionId: "decision-1",
		feature: "manual",
		mode: "automatic",
		authority: "select-eligible",
		backend: "typesafe",
		requestedModelVersion: "jev-latest",
		policyVersion: 2,
		candidateCatalogueHash: "candidates-1",
		questionHash: "questions-1",
		skillCatalogueDigest: "skills-1",
		toolCatalogueDigest: "tools-1",
		reason: "applied",
		stateBytes: state.bytes,
		redactedFields: ["credentials.apiKey"],
		snapshotId: state.snapshotId,
		workspaceId: state.workspaceId,
		permissionScopeId: state.permissionScopeId,
		deadlineMs: 500,
		durationMs: 12,
		...overrides,
	};
}

describe("decision journal records", () => {
	it("persists the canonical decision with only the three highest probabilities", () => {
		const { entries, sink } = journal();
		const record = buildDecisionLogRecord(
			logInput({
				result: testResult(
					{
						pick: {
							questionId: "pick",
							version: 1,
							abstained: false,
							answer: {
								kind: "choice",
								candidateId: "cand-c",
								confidence: 0.5,
								confidenceKind: "distribution",
								probabilities: { "cand-a": 0.1, "cand-b": 0.25, "cand-c": 0.5, "cand-d": 0.15 },
							},
						},
						level: {
							questionId: "level",
							version: 1,
							abstained: false,
							answer: {
								kind: "score",
								score: 2.25,
								levelCount: 4,
								confidence: 0.5,
								confidenceKind: "distribution",
								probabilities: { none: 0.05, low: 0.15, medium: 0.3, high: 0.5 },
							},
						},
						keep: {
							questionId: "keep",
							version: 1,
							abstained: false,
							answer: { kind: "noul", noul: 0.2, confidenceKind: "none" },
						},
					},
					{ usage: { inputTokens: 100, outputTokens: 20, estCostUsd: 0.002 } },
				),
				proposed: ["cand-c"],
				applied: ["cand-c"],
				evidence: ["artifact://evidence-1"],
			}),
		);

		expect(writeDecisionLog(sink, record)).toBe("entry-1");
		expect(entries[0].customType).toBe("decision");
		const persisted = JSON.parse(entries[0].serialized) as DecisionLogRecord;
		expect(persisted).toEqual({
			v: 1,
			decisionId: "decision-1",
			feature: "manual",
			mode: "automatic",
			authority: "select-eligible",
			snapshotId: "snap-1",
			workspaceId: "commit-1",
			permissionScopeId: "perm-1",
			candidateCatalogueHash: "candidates-1",
			skillCatalogueDigest: "skills-1",
			toolCatalogueDigest: "tools-1",
			questionHash: "questions-1",
			policyVersion: 2,
			backend: "typesafe",
			modelVersion: "jev-1.12",
			requestedModelVersion: "jev-latest",
			cacheHit: false,
			scores: [
				{
					questionId: "pick",
					kind: "choice",
					candidateId: "cand-c",
					confidence: 0.5,
					confidenceKind: "distribution",
					probabilitiesTop: [
						["cand-c", 0.5],
						["cand-b", 0.25],
						["cand-d", 0.15],
					],
				},
				{
					questionId: "level",
					kind: "score",
					score: 2.25,
					confidence: 0.5,
					confidenceKind: "distribution",
					probabilitiesTop: [
						["high", 0.5],
						["medium", 0.3],
						["low", 0.15],
					],
				},
				{ questionId: "keep", kind: "noul", noul: 0.2, confidenceKind: "none" },
			],
			proposed: ["cand-c"],
			applied: ["cand-c"],
			reason: "applied",
			evidence: ["artifact://evidence-1"],
			timing: { durationMs: 12, deadlineMs: 500, timedOut: false },
			usage: { inputTokens: 100, outputTokens: 20, estCostUsd: 0.002 },
			stateBytes: 64,
			redactedFields: ["credentials.apiKey"],
		});
		expect(persisted).not.toHaveProperty("outcome");
	});

	it("keeps later adjudication separate and joins it by decision id, not journal entry id", () => {
		const { entries, sink } = journal();
		const record = buildDecisionLogRecord(logInput({ mode: "suggest", reason: "suggest_only" }));
		writeDecisionLog(sink, record);
		const originalDecision = entries[0].serialized;
		const outcome: DecisionOutcomeRecord = {
			v: 1,
			decisionId: record.decisionId,
			atMs: 1000,
			observedOutcome: "failure",
			evidenceRefs: ["artifact://failed-check"],
			label: { value: "regression", labelerId: "reviewer-1", labelVersion: 1, confidence: "adjudicated" },
		};

		writeDecisionOutcome(sink, outcome);

		expect(entries.map(entry => entry.customType)).toEqual(["decision", "decision-outcome"]);
		const persistedDecision = JSON.parse(entries[0].serialized) as DecisionLogRecord;
		const persistedOutcome = JSON.parse(entries[1].serialized) as DecisionOutcomeRecord;
		expect(persistedOutcome).toEqual(outcome);
		expect(persistedOutcome.decisionId).toBe(persistedDecision.decisionId);
		expect(persistedOutcome.decisionId).not.toBe(entries[0].id);
		expect(entries[0].serialized).toBe(originalDecision);
		expect(persistedDecision).not.toHaveProperty("outcome");
		expect(persistedDecision).not.toHaveProperty("observedOutcome");
	});

	it("retains actionable failure metadata without provider detail or echoed raw payload", () => {
		const { entries, sink } = journal();
		const rawPayload = { prompt: "private customer request", apiKey: "sk-test-EXAMPLE0123456789abcdefghijklmnop" };
		const detail = `Vendor rejected payload: ${JSON.stringify(rawPayload)}`;
		const result = testResult(
			{
				pick: {
					questionId: "pick",
					version: 1,
					abstained: true,
					abstainReason: "backend-error",
					error: { kind: "transport", retryable: true, detail },
				},
			},
			{ error: { kind: "transport", httpStatus: 502, retryable: true, detail } },
		);
		result.provenance.attempts = 2;
		writeDecisionLog(sink, buildDecisionLogRecord(logInput({ result, reason: "abstain_no_candidate" })));

		const persisted = JSON.parse(entries[0].serialized) as DecisionLogRecord;
		expect(persisted.failure).toEqual({ kind: "transport", httpStatus: 502, attempts: 2 });
		expect(persisted.scores[0]).toMatchObject({
			questionId: "pick",
			abstained: true,
			abstainReason: "backend-error",
		});
		expect(persisted).not.toHaveProperty("payload");
		expect(persisted.failure).not.toHaveProperty("detail");
		expect(persisted.scores[0]).not.toHaveProperty("error");
		expect(entries[0].serialized).not.toContain(rawPayload.prompt);
		expect(entries[0].serialized).not.toContain(rawPayload.apiKey);
	});
});
