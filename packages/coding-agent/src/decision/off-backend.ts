/**
 * The `off` backend: every question abstains `backend-off`.
 *
 * INVARIANT-I1 requires byte-identical behavior with `decision.backend=off`,
 * which the guard in `index.ts` already delivers by returning before any state
 * is built. This module exists so the resolver always has a real
 * `DecisionBackend` to hand back, and it allocates nothing at rest: the
 * capability table, the status object and the timing shell are module-level
 * frozen singletons.
 */

import {
	DECISION_CONTRACT_VERSION,
	type DecisionBackend,
	type DecisionBackendStatus,
	type DecisionCapabilities,
	type DecisionQuestionResult,
	type DecisionRequest,
	type DecisionResult,
} from "./types";

const OFF_CAPABILITIES: DecisionCapabilities = Object.freeze({
	choice: false,
	score: false,
	noul: false,
	maxChoiceOptions: 0,
	maxScoreLevels: 0,
	batch: false,
	maxStateBytes: 0,
	confidenceKind: "none",
});

const OFF_STATUS: DecisionBackendStatus = Object.freeze({
	id: "off",
	configured: false,
	availability: "unavailable",
	breaker: "closed",
	callsThisSession: 0,
	spendThisSessionUsd: 0,
});

export const offBackend: DecisionBackend = {
	id: "off",
	modelVersion: "off",
	capabilities: OFF_CAPABILITIES,
	status: () => OFF_STATUS,
	evaluate: async (req: DecisionRequest): Promise<DecisionResult> => {
		const results: Record<string, DecisionQuestionResult> = {};
		for (const question of req.questions) {
			results[question.id] = {
				questionId: question.id,
				version: question.version,
				abstained: true,
				abstainReason: "backend-off",
			};
		}
		return {
			contractVersion: DECISION_CONTRACT_VERSION,
			results,
			timing: { startedAtMs: 0, durationMs: 0, deadlineMs: 0, timedOut: false },
			provenance: {
				backend: "off",
				modelVersion: "off",
				policyVersion: req.policyVersion,
				snapshotId: req.state.snapshotId,
				workspaceId: req.state.workspaceId,
				permissionScopeId: req.state.permissionScopeId,
				cacheHit: false,
				attempts: 0,
			},
		};
	},
};
