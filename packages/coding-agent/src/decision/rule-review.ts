import type { ReviewEvidenceChange, ReviewSupportSet } from "../session/rule-review-context";
import violationCriterion from "../prompts/system/rule-review-violation.md" with { type: "text" };
import noViolationCriterion from "../prompts/system/rule-review-no-violation.md" with { type: "text" };
import insufficientCriterion from "../prompts/system/rule-review-insufficient.md" with { type: "text" };
import { prompt } from "@oh-my-pi/pi-utils";
import { stateDigest } from "./cache";
import { consumeChoice, DECISION_THRESHOLDS } from "./policy";
import type { ChoiceQuestion, DecisionPolicy, DecisionState } from "./types";
import type { ReviewRule } from "../session/rule-review-evidence";
import reviewInstructions from "../prompts/system/rule-review.md" with { type: "text" };

export const RULE_REVIEW_POLICY_VERSION = 2;
export type RuleVerdict = "violation" | "no_violation" | "insufficient";
export interface ReviewVerdict {
	ruleId: string;
	source: string;
	files: string[];
	verdict: RuleVerdict;
	confidence?: number;
	reason?: "repository-context-incomplete" | "whole-file-context-incomplete";
}
export interface ReviewInput {
	request: string;
	rules: ReviewRule[];
	changes: ReviewEvidenceChange[];
	support: ReviewSupportSet;
	ruleDigest: string;
	sessionId: string;
	generation: number;
	sequence: number;
}
export interface ReviewDecisions {
	verdicts: ReviewVerdict[];
	model: string;
}
export function ruleReviewQuestion(rule: ReviewRule): ChoiceQuestion {
	return {
		id: rule.id,
		kind: "choice",
		version: RULE_REVIEW_POLICY_VERSION,
		cacheable: false,
		instructions: prompt.render(reviewInstructions, { ruleId: rule.id }),
		candidates: [
			{ id: "violation", label: "violation", text: violationCriterion.trim() },
			{ id: "no_violation", label: "no_violation", text: noViolationCriterion.trim() },
			{ id: "insufficient", label: "insufficient", text: insufficientCriterion.trim() },
		],
	};
}
export const ruleReviewPolicy: DecisionPolicy<ReviewInput, ReviewDecisions> = {
	feature: "ruleReview",
	authority: "recommend",
	policyVersion: RULE_REVIEW_POLICY_VERSION,
	thresholds: DECISION_THRESHOLDS.ruleReview,
	buildState(input): DecisionState {
		const payload = {
			request: input.request,
			rules: input.rules.map(rule => ({
				id: rule.id,
				source: rule.source,
				evidence: rule.evidence ?? "whole-file",
			})),
			changes: input.changes,
			support: input.support,
			coverage: { allChangedRegions: true, repositoryComplete: false },
		};
		return {
			payload,
			bytes: Buffer.byteLength(JSON.stringify(payload)),
			tier: 3,
			redactedFields: [],
			snapshotId: stateDigest([payload, input.ruleDigest, input.generation, input.sequence]),
			workspaceId: input.sessionId,
			permissionScopeId: input.ruleDigest,
		};
	},
	buildQuestions: input => input.rules.map(ruleReviewQuestion),
	decide(result, input) {
		return {
			reason: "applied",
			proposed: {
				model: result.provenance.modelVersion,
				verdicts: input.rules.map(rule => {
					const answer = result.results[rule.id];
					const pick = consumeChoice(answer, ruleReviewQuestion(rule), DECISION_THRESHOLDS.ruleReview.typesafe);
					const selected = result.provenance.backend === "typesafe" && pick.ok ? pick.value : "insufficient";
					let verdict: RuleVerdict =
						selected === "violation" || selected === "no_violation" ? selected : "insufficient";
					let reason: ReviewVerdict["reason"];
					if (verdict === "no_violation") {
						if (rule.evidence === "repository") reason = "repository-context-incomplete";
						else if (
							rule.evidence !== "changed-code" &&
							input.changes.some(change => change.coverage !== "full-file")
						)
							reason = "whole-file-context-incomplete";
						if (reason) verdict = "insufficient";
					}
					return {
						ruleId: rule.id,
						reason,
						source: `${rule.source.path}:${rule.source.startLine}-${rule.source.endLine}`,
						files: input.changes.map(change => change.path),
						verdict,
						confidence: answer?.answer?.kind === "choice" ? answer.answer.confidence : undefined,
					};
				}),
			},
		};
	},
	fallback: () => ({ reason: "abstain_no_candidate" }),
};
