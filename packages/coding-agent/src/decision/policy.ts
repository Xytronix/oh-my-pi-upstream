/**
 * Decision policy registry and the deterministic consuming helpers.
 *
 * Thresholds are CODE CONSTANTS keyed by (feature, backend) and versioned by
 * `policyVersion` — never settings (report §5.6, INVARIANT-I10). A model may
 * not rewrite its own thresholds, and the absence of a setting is the guard.
 *
 * The consuming helpers are pure and synchronous: they turn a validated
 * `DecisionResult` into either a value or an abstention, so a feature never
 * has to reimplement confidence/margin gating (and therefore cannot forget it).
 */

import type {
	ChoiceQuestion,
	DecisionAbstainReason,
	DecisionAuthority,
	DecisionBackendId,
	DecisionFeature,
	DecisionPolicy,
	DecisionQuestionResult,
	DecisionReasonCode,
	NoulQuestion,
	ScoreQuestion,
} from "./types";

/**
 * Global policy generation. Bumped whenever ANY threshold table below changes,
 * so every cache key and every log record changes with it (§5.8).
 */
export const DECISION_POLICY_VERSION = 4;

/** `needsTools`: whether the task needs any candidate's docs at all, asked before relevance is consumed. */
export const TOOL_PREFLIGHT_POLICY = { version: 2, needsTools: 0.35, relevance: 0.7, sufficiency: 0.7 } as const;

// --- skills ---
/** Experimental policy constants, not calibrated probabilities or user settings. */
export const SKILL_POLICY = {
	policyVersion: 8,
	/** Broad-stage cap per {@link candidatesDeadlineMs} of skill deadline, also when the judge advertises larger limits. */
	maxCandidates: 64,
	/** Deadline at which {@link maxCandidates} candidates answer in time (about 20 KB, ~1.3 s median through the gateway). */
	candidatesDeadlineMs: 5000,
	/** Share of the judge's state tokens the broad-stage candidate metadata may fill. */
	stateTokenShare: 0.5,
	/** Conservative token estimate of one candidate's name and description. */
	tokensPerCandidate: 60,
	commonTermFraction: 0.25,
	panelSize: 254,
	topK: 3,
	excerptChars: 700,
	gateThreshold: 0.35,
	fitThreshold: 0.7,
	/** Rerank-role roster cap: lexical matches first, then the rest of the catalogue. */
	rerankMaxCandidates: 256,
	/** Query prefix sent to the reranker; a reranker bills query tokens once per document. */
	rerankQueryChars: 2000,
	/** Rerank relevance below which a candidate never reaches the fit stage. */
	rerankMinScore: 0.3,
} as const;
export const SKILL_THRESHOLDS = {
	deterministic: {},
	completion: { keepNoul: SKILL_POLICY.fitThreshold },
	typesafe: { keepNoul: SKILL_POLICY.fitThreshold },
};

/** What each feature is allowed to do with an answer (report §4, §5.4). */
export const DECISION_AUTHORITY: Record<DecisionFeature, DecisionAuthority> = {
	skills: "recommend",
	tools: "recommend",
	turnTriage: "select-eligible",
	subagentRouting: "select-eligible",
	advisorScreen: "request-review",
	ruleReview: "recommend",
	workloadBranch: "select-eligible",
	rerank: "recommend",
	contextSelect: "recommend",
	toolResultTriage: "recommend",
	verification: "request-review",
	closedSet: "select-eligible",
	injectionScreen: "request-review",
	steerRouting: "select-eligible",
	manual: "recommend",
};
// --- rerank ---
// Noul thresholds/weights are consumed by decision/rerank.ts. Contradiction
// preservation intentionally outranks the semantic relevance score.
export const RERANK_POLICY_VERSION = 2;
export const RERANK_CONTRADICTION_KEEP = 0.7;
export const RERANK_RELEVANCE_WEIGHT = 2;
export const RERANK_ANSWER_WEIGHT = 1;
export const RERANK_STALE_WEIGHT = 1;

// --- turnTriage ---
// Policy version 1: completion is a categorical baseline (no fabricated
// distribution); TypeSafe must meet the confidence/margin floor.
export const TURN_TRIAGE_THRESHOLDS: Partial<Record<DecisionBackendId, Readonly<Record<string, number>>>> = {
	deterministic: { keepNoul: 0.7 },
	completion: { keepNoul: 0.7 },
	typesafe: { minConfidence: 0.6, minMargin: 0.15, keepNoul: 0.7 },
};

/**
 * Per (feature, backend) thresholds — TO-BE-CALIBRATED numbers, not
 * measurements. A (feature, backend) pair without an entry is uncalibrated and
 * may run in `shadow` only; `deterministic` deliberately declares no
 * confidence gate because it reports `confidenceKind: "none"` and a
 * confidence-gated rule would abstain by construction.
 */
export const ADVISOR_SCREEN_COMPLETION_THRESHOLDS = Object.freeze({
	announceNoul: 0.7,
	repeatFailureNoul: 0.8,
	reviewNoul: 0.8,
});
export const ADVISOR_SCREEN_THRESHOLDS = Object.freeze({
	...ADVISOR_SCREEN_COMPLETION_THRESHOLDS,
	stateConfidence: 0.7,
});

export const DECISION_THRESHOLDS: Record<
	DecisionFeature,
	Partial<Record<DecisionBackendId, Readonly<Record<string, number>>>>
> = {
	skills: SKILL_THRESHOLDS,
	ruleReview: { typesafe: { minConfidence: 0.8, minMargin: 0.15 } },
	tools: {
		deterministic: {},
		completion: { keepNoul: TOOL_PREFLIGHT_POLICY.relevance },
		typesafe: { keepNoul: TOOL_PREFLIGHT_POLICY.relevance },
	},
	turnTriage: TURN_TRIAGE_THRESHOLDS,
	subagentRouting: { completion: {}, typesafe: { minConfidence: 0.6, minMargin: 0.15 } },
	// --- advisorScreen ---
	advisorScreen: {
		typesafe: ADVISOR_SCREEN_THRESHOLDS,
		completion: ADVISOR_SCREEN_COMPLETION_THRESHOLDS,
	},
	workloadBranch: { typesafe: { minConfidence: 0.65, minMargin: 0.2 } },
	rerank: { deterministic: {}, completion: {}, typesafe: { keepNoul: 0.5 } },
	contextSelect: { deterministic: {}, typesafe: { keepNoul: 0.5 } },
	toolResultTriage: { typesafe: { keepNoul: 0.6 } },
	verification: { typesafe: { minScore: 2 } },
	closedSet: { typesafe: { minConfidence: 0.7, minMargin: 0.2 } },
	injectionScreen: { typesafe: { keepNoul: 0.5, contraNoul: 0.3 } },
	steerRouting: { deterministic: {}, completion: { keepNoul: 0.6 }, typesafe: { keepNoul: 0.6, contraNoul: 0.35 } },
	manual: {
		deterministic: { keepNoul: 0.5, contraNoul: 0.5 },
		completion: { keepNoul: 0.5, contraNoul: 0.5 },
		typesafe: { keepNoul: 0.5, contraNoul: 0.5 },
	},
};

/** Threshold table for one (feature, backend) pair, or `undefined` if uncalibrated. */
export function thresholdsFor(
	feature: DecisionFeature,
	backend: DecisionBackendId,
): Readonly<Record<string, number>> | undefined {
	return DECISION_THRESHOLDS[feature][backend];
}

/**
 * True when the pair has no calibration entry, which restricts it to `shadow`
 * (INVARIANT-I10). Kept as a named predicate because three call sites — mode
 * resolution, `/decision status` and the log record — must agree.
 */
export function isUncalibrated(feature: DecisionFeature, backend: DecisionBackendId): boolean {
	return backend !== "off" && DECISION_THRESHOLDS[feature][backend] === undefined;
}

// ═══════════════════════════════════════════════════════════════════════════
// Registry
// ═══════════════════════════════════════════════════════════════════════════

// Runtime insertion by feature policies as their modules load; `Map` (not a
// Record literal) because entries appear dynamically and the registry is
// cleared between tests.
const policies = new Map<DecisionFeature, DecisionPolicy<unknown, unknown>>();

export function registerDecisionPolicy<TIn, TOut>(policy: DecisionPolicy<TIn, TOut>): void {
	policies.set(policy.feature, policy as DecisionPolicy<unknown, unknown>);
}

export function getDecisionPolicy(feature: DecisionFeature): DecisionPolicy<unknown, unknown> | undefined {
	return policies.get(feature);
}

export function __clearDecisionPoliciesForTesting(): void {
	policies.clear();
}

// ═══════════════════════════════════════════════════════════════════════════
// Consuming helpers
// ═══════════════════════════════════════════════════════════════════════════

export type ConsumeResult<T> =
	| { ok: true; value: T }
	| { ok: false; reason: DecisionAbstainReason; code: DecisionReasonCode };

/** Noul consumption output: kept items and the contradiction flag (§5.12). */
export interface NoulVerdict {
	noul: number;
	keep: boolean;
	contradicting: boolean;
}

function missing(result: DecisionQuestionResult | undefined): ConsumeResult<never> | undefined {
	if (!result) return { ok: false, reason: "missing-answer", code: "incomplete_answer_set" };
	if (result.abstained || !result.answer) {
		return { ok: false, reason: result.abstainReason ?? "missing-answer", code: "abstain_no_candidate" };
	}
	return undefined;
}

function topTwo(probabilities: Record<string, number>): { top: number; second: number } {
	let top = 0;
	let second = 0;
	for (const value of Object.values(probabilities)) {
		if (value > top) {
			second = top;
			top = value;
		} else if (value > second) {
			second = value;
		}
	}
	return { top, second };
}

/**
 * Resolve a Choice answer to a local candidate id under the (feature, backend)
 * thresholds.
 *
 * A confidence threshold on a backend that reports `confidenceKind: "none"`
 * abstains rather than treating "no confidence" as high confidence.
 */
export function consumeChoice(
	result: DecisionQuestionResult | undefined,
	question: ChoiceQuestion,
	thresholds: Readonly<Record<string, number>> | undefined,
): ConsumeResult<string> {
	const absent = missing(result);
	if (absent) return absent;
	const answer = result?.answer;
	if (!answer || answer.kind !== "choice") {
		return { ok: false, reason: "validation-failed", code: "validation_failed" };
	}
	if (!question.candidates.some(candidate => candidate.id === answer.candidateId)) {
		return { ok: false, reason: "validation-failed", code: "validation_failed" };
	}
	const minConfidence = thresholds?.minConfidence;
	if (minConfidence !== undefined) {
		// No confidence at all (deterministic backend, or a baseline that did
		// not report one) is not high confidence: abstain.
		if (answer.confidenceKind !== "distribution" || answer.confidence === undefined) {
			return { ok: false, reason: "below-threshold", code: "abstain_low_confidence" };
		}
		if (answer.confidence < minConfidence) {
			return { ok: false, reason: "below-threshold", code: "abstain_low_confidence" };
		}
	}
	const minMargin = thresholds?.minMargin;
	if (minMargin !== undefined) {
		// A margin rule needs a distribution; without one there is no margin to
		// measure, so the rule abstains rather than passing silently.
		if (!answer.probabilities) {
			return { ok: false, reason: "below-threshold", code: "probabilities_unreliable" };
		}
		const { top, second } = topTwo(answer.probabilities);
		if (top - second < minMargin) return { ok: false, reason: "below-threshold", code: "margin_too_small" };
	}
	return { ok: true, value: answer.candidateId };
}

/** Resolve a Score (including fractional means), gated by `minScore`. */
export function consumeScore(
	result: DecisionQuestionResult | undefined,
	question: ScoreQuestion,
	thresholds: Readonly<Record<string, number>> | undefined,
): ConsumeResult<number> {
	const absent = missing(result);
	if (absent) return absent;
	const answer = result?.answer;
	if (!answer || answer.kind !== "score" || answer.levelCount !== question.levels.length) {
		return { ok: false, reason: "validation-failed", code: "validation_failed" };
	}
	const minScore = thresholds?.minScore;
	if (minScore !== undefined && answer.score < minScore) {
		return { ok: false, reason: "below-threshold", code: "below_threshold" };
	}
	return { ok: true, value: answer.score };
}

/**
 * Resolve a Noul answer into keep/contradicting flags.
 *
 * Both thresholds are kept because a contradiction must never be dropped just
 * because it failed the keep threshold (§5.12).
 */
export function consumeNoul(
	result: DecisionQuestionResult | undefined,
	_question: NoulQuestion,
	thresholds: Readonly<Record<string, number>> | undefined,
): ConsumeResult<NoulVerdict> {
	const absent = missing(result);
	if (absent) return absent;
	const answer = result?.answer;
	if (!answer || answer.kind !== "noul") {
		return { ok: false, reason: "validation-failed", code: "validation_failed" };
	}
	const keepAt = thresholds?.keepNoul;
	if (keepAt === undefined) return { ok: false, reason: "below-threshold", code: "policy_gate" };
	const contraAt = thresholds?.contraNoul;
	return {
		ok: true,
		value: {
			noul: answer.noul,
			keep: answer.noul >= keepAt,
			contradicting: contraAt !== undefined && answer.noul >= contraAt,
		},
	};
}

/**
 * Never-return-nothing helper (§5.12): the deterministic top-k, used when a
 * Noul sweep keeps no item at all.
 */
export function deterministicTopK<T>(items: readonly T[], k: number): T[] {
	return items.slice(0, Math.max(0, k));
}
