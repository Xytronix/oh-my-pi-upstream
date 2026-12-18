/**
 * Result construction shared by every backend.
 *
 * The timing/provenance shell is part of the contract (§5.4), so it is built
 * here rather than in each backend: a backend that assembled its own shell
 * could omit `contractVersion`, forget `snapshotId`, or report an attempt
 * count that the log then treats as authoritative.
 */

import {
	DECISION_CONTRACT_VERSION,
	type DecisionAbstainReason,
	type DecisionBackendId,
	type DecisionError,
	type DecisionQuestionResult,
	type DecisionRequest,
	type DecisionResult,
	type DecisionUsage,
} from "./types";

export interface BuildResultInput {
	request: DecisionRequest;
	backend: DecisionBackendId;
	modelVersion: string;
	results: Record<string, DecisionQuestionResult>;
	startedAtMs: number;
	deadlineMs: number;
	/** Total attempts spent (1 = no retry). */
	attempts?: number;
	cacheHit?: boolean;
	requestId?: string;
	usage?: DecisionUsage;
	error?: DecisionError;
	timedOut?: boolean;
	now?: () => number;
}

export function buildDecisionResult(input: BuildResultInput): DecisionResult {
	const now = input.now ?? Date.now;
	return {
		contractVersion: DECISION_CONTRACT_VERSION,
		results: input.results,
		usage: input.usage,
		timing: {
			startedAtMs: input.startedAtMs,
			durationMs: Math.max(0, now() - input.startedAtMs),
			deadlineMs: input.deadlineMs,
			timedOut: input.timedOut ?? false,
		},
		provenance: {
			backend: input.backend,
			modelVersion: input.modelVersion,
			policyVersion: input.request.policyVersion,
			snapshotId: input.request.state.snapshotId,
			workspaceId: input.request.state.workspaceId,
			permissionScopeId: input.request.state.permissionScopeId,
			cacheHit: input.cacheHit ?? false,
			attempts: input.attempts ?? 1,
			requestId: input.requestId,
		},
		error: input.error,
	};
}

/** Abstain every question of a request with one reason. */
export function abstainAll(
	request: DecisionRequest,
	reason: DecisionAbstainReason,
	error?: DecisionError,
): Record<string, DecisionQuestionResult> {
	const results: Record<string, DecisionQuestionResult> = {};
	for (const question of request.questions) {
		results[question.id] = {
			questionId: question.id,
			version: question.version,
			abstained: true,
			abstainReason: reason,
			error,
		};
	}
	return results;
}

/**
 * Map a thrown value onto a `DecisionError`.
 *
 * Shared so "was this an abort or a transport fault?" has one answer: an
 * aborted call is `cancelled` (never counted against the breaker), everything
 * else is a retryable transport fault.
 */
export function errorFromThrown(thrown: unknown, signal?: AbortSignal): DecisionError {
	const name = thrown instanceof Error ? thrown.name : "";
	if (name === "AbortError" || name === "TimeoutError" || signal?.aborted) {
		return {
			kind: signal?.reason instanceof Error && signal.reason.name === "TimeoutError" ? "timeout" : "cancelled",
			retryable: false,
			detail: name || String(thrown),
		};
	}
	return { kind: "transport", retryable: true, detail: thrown instanceof Error ? thrown.message : String(thrown) };
}
