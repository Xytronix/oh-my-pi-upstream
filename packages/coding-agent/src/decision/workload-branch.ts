import { stateDigest } from "./cache";
import { resolveFeatureConfig } from "./resolve";
import { consumeChoice, DECISION_THRESHOLDS, DECISION_AUTHORITY } from "./policy";
import { decide, type DecisionEntryContext } from "./index";
import type {
	ChoiceQuestion,
	DecisionCallContext,
	DecisionOutcome,
	DecisionPolicy,
	DecisionReasonCode,
	DecisionResult,
	DecisionState,
} from "./types";

const POLICY_VERSION = 1;
const QUESTION_ID = "workload_choice";

/** One interpolated, validated workload decision input. */
export interface WorkloadBranchInput {
	instructions: string;
	state: string;
	choices: Readonly<Record<string, string>>;
	fallback: string;
}

/** Observable result returned to the workload runner. */
export interface WorkloadBranchDecision {
	choice: string;
	reason: DecisionReasonCode;
	applied: boolean;
}

/** Build the identity used by both the decision state and its apply-time check. */
export function workloadBranchSnapshot(
	input: WorkloadBranchInput,
	ctx: Pick<DecisionCallContext, "generation" | "sequence" | "sessionId">,
): Pick<DecisionState, "snapshotId" | "workspaceId" | "permissionScopeId"> {
	return {
		snapshotId: stateDigest({ generation: ctx.generation, sequence: ctx.sequence, ...input }),
		workspaceId: ctx.sessionId,
		permissionScopeId: stateDigest(input.choices),
	};
}

function question(input: WorkloadBranchInput): ChoiceQuestion {
	return {
		kind: "choice",
		id: QUESTION_ID,
		version: 1,
		cacheable: false,
		instructions: input.instructions,
		candidates: Object.keys(input.choices)
			.sort()
			.map(id => ({ id, label: id, text: input.choices[id]! })),
	};
}

/** Shared policy consumed through the decision layer's one public entry point. */
export const workloadBranchPolicy: DecisionPolicy<WorkloadBranchInput, string> = {
	feature: "workloadBranch",
	policyVersion: POLICY_VERSION,
	authority: DECISION_AUTHORITY.workloadBranch,
	thresholds: { typesafe: DECISION_THRESHOLDS.workloadBranch.typesafe },
	buildState(input, ctx): DecisionState {
		const identity = workloadBranchSnapshot(input, ctx);
		const bytes = Buffer.byteLength(JSON.stringify(input.state));
		return {
			...identity,
			redactedFields: [],
			bytes,
			tier: 3,
			payload: input.state,
		};
	},
	buildQuestions: input => [question(input)],
	decide(result: DecisionResult, input: WorkloadBranchInput): DecisionOutcome<string> {
		const choiceQuestion = question(input);
		const consumed = consumeChoice(
			result.results[QUESTION_ID],
			choiceQuestion,
			DECISION_THRESHOLDS.workloadBranch[result.provenance.backend],
		);
		return consumed.ok
			? { applied: consumed.value, proposed: consumed.value, reason: "applied" }
			: { reason: consumed.code };
	},
	fallback: input => ({ proposed: input.fallback, reason: "abstain_no_candidate" }),
};

/** Run one bounded workload branch decision with all normal decision-layer gates. */
export async function decideWorkloadBranch(
	input: WorkloadBranchInput,
	entry: DecisionEntryContext,
): Promise<WorkloadBranchDecision & { outcome: DecisionOutcome<string> }> {
	const config = resolveFeatureConfig(entry.settings, "workloadBranch");
	const runsShadow =
		config.mode !== "off" &&
		config.backendId !== "off" &&
		(config.mode === "shadow" || workloadBranchPolicy.thresholds[config.backendId] === undefined);
	const completed = runsShadow ? Promise.withResolvers<DecisionOutcome<unknown>>() : undefined;
	let outcome = await decide(
		workloadBranchPolicy,
		input,
		completed
			? {
					...entry,
					onShadowResult: async result => {
						try {
							await entry.onShadowResult?.(result);
						} finally {
							completed.resolve(result);
						}
					},
				}
			: entry,
	);
	if (completed && outcome.reason === "shadow_only") {
		// A finite workflow owns its journal until the shadow observation is recorded.
		const observed = await completed.promise;
		outcome = { ...outcome, result: observed.result };
	}
	const applied = outcome.applied !== undefined && outcome.reason === "applied";
	return {
		choice: applied ? outcome.applied! : input.fallback,
		reason: outcome.reason,
		applied,
		outcome,
	};
}
