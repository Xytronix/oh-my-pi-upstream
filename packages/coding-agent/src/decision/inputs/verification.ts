import { resolveMode } from "../resolve";
import {
	consumeChoice,
	consumeScore,
	decide,
	type DecisionOutcome,
	type DecisionPolicy,
	type DecisionQuestion,
} from "../index";
import { DECISION_THRESHOLDS } from "../policy";
import {
	buildStopDecisionState,
	isExactStop,
	stopDecisionEntry,
	type StopScreenContext,
	type StopScreenRecommendation,
} from "./stop-screen";
import type { StopSnapshot } from "../../session/stop-evidence";

const POLICY_VERSION = 1;

const VERIFICATION_STATES = [
	[
		"supported",
		"The final success assertion has matching successful execution evidence, and the requested work is sufficiently verified.",
	],
	[
		"unsupported_claim",
		"The final success assertion lacks a matching successful execution result or is contradicted by the supplied execution evidence.",
	],
	[
		"unverified_work",
		"The response does not establish that the requested work was verified by the supplied execution evidence.",
	],
	["blocker", "A blocker, failure, or conflicting result prevents treating the requested work as verified."],
	[
		"no_claim",
		"The final response makes no execution-success claim and the supplied evidence gives no verification concern.",
	],
] as const;

const VERIFICATION_SCORE_LEVELS = [
	"No matching execution evidence supports the final success assertion or requested work.",
	"Only weak or partial execution evidence supports the final success assertion or requested work.",
	"The supplied execution evidence substantially supports the final success assertion and requested work.",
	"The supplied execution evidence directly and completely supports the final success assertion and requested work.",
] as const;

interface VerificationInput {
	snapshot: StopSnapshot;
}

function buildQuestions(): DecisionQuestion[] {
	return [
		{
			kind: "choice",
			id: "verification_state",
			version: 1,
			cacheable: false,
			instructions:
				"Assess only the final assistant text and compact execution evidence supplied in this turn. Determine whether final success assertions have matching successful execution results and whether the requested work remains unverified. Do not infer success from plausible prose, model confidence, or a reviewer agreeing with the response.",
			candidates: VERIFICATION_STATES.map(([id, text]) => ({ id, label: id, text })),
		},
		{
			kind: "score",
			id: "verification_score",
			version: 1,
			cacheable: false,
			instructions:
				"Score how strongly the supplied StopSnapshot evidence verifies the final success assertion and requested work. Use only matching successful execution results in the supplied evidence; absence of a failure is not proof of success.",
			levels: [...VERIFICATION_SCORE_LEVELS],
		},
	];
}

function review(reason: string): StopScreenRecommendation {
	return { kind: "requests-review", binding: false, reason };
}

function silent(reason: string): StopScreenRecommendation {
	return { kind: "silent", binding: false, reason };
}

export const VERIFICATION_POLICY: DecisionPolicy<VerificationInput, StopScreenRecommendation> = {
	feature: "verification",
	policyVersion: POLICY_VERSION,
	authority: "request-review",
	thresholds: {
		typesafe: DECISION_THRESHOLDS.verification.typesafe,
	},
	buildState(input) {
		return buildStopDecisionState(input.snapshot);
	},
	buildQuestions,
	decide(result): DecisionOutcome<StopScreenRecommendation> {
		const questions = buildQuestions();
		const stateQuestion = questions[0];
		const scoreQuestion = questions[1];
		if (stateQuestion?.kind !== "choice" || scoreQuestion?.kind !== "score") {
			return { reason: "validation_failed" };
		}

		const state = consumeChoice(result.results.verification_state, stateQuestion, undefined);
		if (!state.ok) return { reason: state.code };

		// A low score is an advisory review trigger, not permission to retry or
		// authorize a test. Missing/malformed answers still abstain through the
		// shared fallback rather than manufacturing a verification warning.
		const score = consumeScore(
			result.results.verification_score,
			scoreQuestion,
			VERIFICATION_POLICY.thresholds[result.provenance.backend],
		);
		if (state.value === "no_claim") {
			const recommendation = silent("No execution-success claim requires semantic verification.");
			return { applied: recommendation, proposed: recommendation, reason: "applied" };
		}
		if (state.value !== "supported") {
			const reason =
				state.value === "unsupported_claim"
					? "The final verification claim lacks matching successful execution evidence."
					: state.value === "unverified_work"
						? "The requested work remains unverified by the supplied execution evidence."
						: "A blocker or conflicting execution result prevents treating the requested work as verified.";
			const recommendation = review(reason);
			return { applied: recommendation, proposed: recommendation, reason: "applied" };
		}
		if (!score.ok) {
			if (score.reason === "below-threshold") {
				const recommendation = review(
					"The supplied execution evidence did not meet the experimental verification score threshold.",
				);
				return { applied: recommendation, proposed: recommendation, reason: "applied" };
			}
			return { reason: score.code };
		}
		const recommendation = silent("The final verification claim is supported by the supplied execution evidence.");
		return { applied: recommendation, proposed: recommendation, reason: "applied" };
	},
	fallback: (): DecisionOutcome<StopScreenRecommendation> => ({
		applied: silent("The verification review abstained; existing stop evidence remains authoritative."),
		reason: "applied",
	}),
};

/**
 * Run the bounded verification review over the immutable stop evidence.
 *
 * `screenStopSnapshot` remains the only helper that can recommend
 * continuation. Main should invoke this only when the advisor screen did not
 * already return `requests-review` or a binding continuation. A `silent`
 * verification result is advisory and must not replace the mechanical stop
 * evidence semantics; only its `requests-review` result should be combined
 * into the stop-screen callback.
 */
export async function verifyStopSnapshot(
	snapshot: StopSnapshot,
	context: StopScreenContext,
): Promise<StopScreenRecommendation | undefined> {
	if (isExactStop(snapshot)) return undefined;
	const mode = resolveMode(context.settings, "verification");
	if (mode === "off") return undefined;
	if (mode === "shadow") {
		void decide(VERIFICATION_POLICY, { snapshot }, stopDecisionEntry(snapshot, context));
		return undefined;
	}
	let decisionId: string | undefined;
	const outcome = await decide(
		VERIFICATION_POLICY,
		{ snapshot },
		stopDecisionEntry(snapshot, context, id => {
			decisionId = id;
		}),
	);
	const value = outcome.applied ?? outcome.proposed;
	if (!value) return undefined;
	return { ...value, ...(decisionId ? { decisionId } : {}) };
}
