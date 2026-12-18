/**
 * Decision-log writer (report §5.8, §4.O).
 *
 * Two append-only records, joined by `decisionId`:
 *   - `custom/decision`         — what was asked, answered, proposed, applied.
 *   - `custom/decision-outcome` — what happened next, written later and
 *     possibly never. There is deliberately NO outcome field on the decision
 *     record, so a missing label can never be read as a success.
 *
 * `CustomEntry` is ignored by `buildSessionContext`, so nothing written here
 * enters LLM context or touches the prompt prefix (INVARIANT-C1/D1). No
 * model-authored prose is ever stored: `reason` is a templated enum and
 * `evidence` holds ids/refs only.
 */

import type {
	DecisionAbstainReason,
	DecisionAuthority,
	DecisionBackendId,
	DecisionFeature,
	DecisionLogRecord,
	DecisionLogScore,
	DecisionMode,
	DecisionOutcomeRecord,
	DecisionQuestionResult,
	DecisionReasonCode,
	DecisionResult,
	DecisionUsage,
} from "./types";
import { DECISION_LOG_CUSTOM_TYPE, DECISION_OUTCOME_CUSTOM_TYPE } from "./types";
import type { ModelUsageLedger } from "../session/model-usage-journal";

/**
 * The one session-manager method this module needs.
 *
 * Declared structurally so the decision layer does not import the session
 * manager (and so tests can record what was written without a session). A
 * sink that is also a usage ledger receives the judge's billed attempts.
 */
export interface DecisionLogSink extends Partial<ModelUsageLedger> {
	appendCustomEntry(customType: string, data?: unknown): string;
}

/** Top-3 probabilities, highest first — never the whole distribution (§5.8). */
export function topProbabilities(
	probabilities: Record<string, number> | undefined,
	limit = 3,
): Array<[string, number]> | undefined {
	if (!probabilities) return undefined;
	return Object.entries(probabilities)
		.sort((a, b) => b[1] - a[1])
		.slice(0, limit);
}

export function toLogScore(result: DecisionQuestionResult): DecisionLogScore {
	const answer = result.answer;
	if (!answer) {
		return {
			questionId: result.questionId,
			// An abstained question still records the kind it was asked as; when
			// no answer arrived the kind is unknowable, so `choice` would be a
			// lie — record the abstention shape instead.
			kind: "noul",
			confidenceKind: "none",
			abstained: true,
			abstainReason: result.abstainReason,
		};
	}
	if (answer.kind === "choice") {
		return {
			questionId: result.questionId,
			kind: "choice",
			candidateId: answer.candidateId,
			confidence: answer.confidence,
			confidenceKind: answer.confidenceKind,
			probabilitiesTop: topProbabilities(answer.probabilities),
		};
	}
	if (answer.kind === "score") {
		return {
			questionId: result.questionId,
			kind: "score",
			score: answer.score,
			confidence: answer.confidence,
			confidenceKind: answer.confidenceKind,
			probabilitiesTop: topProbabilities(answer.probabilities),
		};
	}
	if (answer.kind === "box") {
		return {
			questionId: result.questionId,
			kind: "box",
			confidence: answer.confidence,
			confidenceKind: "native",
		};
	}
	return {
		questionId: result.questionId,
		kind: "noul",
		noul: answer.noul,
		confidenceKind: "none",
	};
}

export interface BuildLogRecordInput {
	decisionId: string;
	feature: DecisionFeature;
	mode: DecisionMode;
	authority: DecisionAuthority;
	backend: DecisionBackendId;
	requestedModelVersion: string;
	policyVersion: number;
	candidateCatalogueHash: string;
	questionHash: string;
	skillCatalogueDigest?: string;
	toolCatalogueDigest?: string;
	result?: DecisionResult;
	/** Present when the layer abstained before/without a backend result. */
	abstainReason?: DecisionAbstainReason;
	reason: DecisionReasonCode;
	proposed?: string[];
	applied?: string[];
	evidence?: string[];
	stateBytes: number;
	redactedFields: string[];
	snapshotId: string;
	workspaceId: string;
	permissionScopeId: string;
	deadlineMs: number;
	durationMs: number;
	timedOut?: boolean;
	usage?: DecisionUsage;
}

/**
 * Assemble the canonical decision record.
 *
 * `mode: "off"` cannot reach here: with the feature off no decision is made,
 * so no record exists. The type reflects that by narrowing to the three live
 * modes, and an `off` input is recorded as `shadow` only to keep this function
 * total.
 */
export function buildDecisionLogRecord(input: BuildLogRecordInput): DecisionLogRecord {
	const results = input.result ? Object.values(input.result.results) : [];
	const scores = results.map(toLogScore);
	if (scores.length === 0 && input.abstainReason) {
		scores.push({
			questionId: "*",
			kind: "noul",
			confidenceKind: "none",
			abstained: true,
			abstainReason: input.abstainReason,
		});
	}
	const failure = input.result?.error
		? {
				kind: input.result.error.kind,
				httpStatus: input.result.error.httpStatus,
				attempts: input.result.provenance.attempts,
			}
		: undefined;
	return {
		v: 1,
		decisionId: input.decisionId,
		feature: input.feature,
		mode: input.mode === "off" ? "shadow" : input.mode,
		authority: input.authority,
		snapshotId: input.snapshotId,
		workspaceId: input.workspaceId,
		permissionScopeId: input.permissionScopeId,
		candidateCatalogueHash: input.candidateCatalogueHash,
		skillCatalogueDigest: input.skillCatalogueDigest,
		toolCatalogueDigest: input.toolCatalogueDigest,
		questionHash: input.questionHash,
		policyVersion: input.policyVersion,
		backend: input.backend,
		modelVersion: input.result?.provenance.modelVersion ?? input.requestedModelVersion,
		requestedModelVersion: input.requestedModelVersion,
		cacheHit: input.result?.provenance.cacheHit ?? false,
		scores,
		proposed: input.proposed ?? [],
		applied: input.applied ?? [],
		reason: input.reason,
		evidence: input.evidence ?? [],
		timing: {
			durationMs: input.durationMs,
			deadlineMs: input.deadlineMs,
			timedOut: input.timedOut ?? input.result?.timing.timedOut ?? false,
		},
		usage: input.usage ?? input.result?.usage,
		failure,
		stateBytes: input.stateBytes,
		redactedFields: input.redactedFields,
	};
}

/**
 * Write the decision record, returning the journal entry id.
 *
 * A missing sink (a headless call with no session) is not an error: the
 * decision still happened, it is simply unlogged.
 */
export function writeDecisionLog(sink: DecisionLogSink | undefined, record: DecisionLogRecord): string | undefined {
	if (!sink) return undefined;
	const journalEntryId = sink.appendCustomEntry(DECISION_LOG_CUSTOM_TYPE, record);
	record.journalEntryId = journalEntryId;
	return journalEntryId;
}

/** Write the separate outcome record (§4.O). Never merged into the decision record. */
export function writeDecisionOutcome(
	sink: DecisionLogSink | undefined,
	record: DecisionOutcomeRecord,
): string | undefined {
	if (!sink) return undefined;
	return sink.appendCustomEntry(DECISION_OUTCOME_CUSTOM_TYPE, record);
}
