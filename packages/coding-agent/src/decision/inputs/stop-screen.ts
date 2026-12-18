import { resolveMode } from "../resolve";
import {
	consumeChoice,
	decide,
	type DecisionAnswer,
	type DecisionEntryContext,
	type DecisionOutcome,
	type DecisionPolicy,
	type DecisionQuestion,
	type DecisionResult,
	type DecisionState,
} from "../index";
import { ADVISOR_SCREEN_COMPLETION_THRESHOLDS, ADVISOR_SCREEN_THRESHOLDS } from "../policy";
import type { Settings } from "../../config/settings";
import type { StopSemantics, StopSnapshot } from "../../session/stop-evidence";

const POLICY_VERSION = 3;

const PROGRESS_STATES = [
	["completed_answer", "The requested answer or work is complete and no supplied evidence contradicts completion."],
	[
		"premature_completion",
		"The assistant presents completion or stops despite concrete unfinished work or unsupported completion evidence.",
	],
	["awaiting_user_input", "Progress is intentionally paused for a user answer, choice, or approval."],
	["blocked_external", "A concrete external prerequisite prevents safe progress now."],
	["unknown", "The evidence is conflicting, stale, insufficient, or fits no other state."],
] as const;

const NOULS = {
	announces_further_work: {
		instructions:
			"Does finalAssistantText explicitly say the assistant will perform another action, continue working, run a tool, inspect something, or report back later, rather than merely describing an optional next step for the user?",
		true: "The assistant commits to a future action by itself and the turn ends before that action.",
		false: "The response is complete, asks the user to choose or approve, reports a blocker, or offers optional next steps without committing to perform them.",
	},
	unsupported_completion_claim: {
		instructions:
			"Does finalAssistantText claim that tests, a build, verification, deployment, or another execution check succeeded when no matching successful tool result appears in the supplied window?",
		true: "A success claim is made and matching successful execution evidence is absent or contradictory.",
		false: "No execution-success claim is made, matching evidence exists, or the text labels the claim as unverified.",
	},
	repeats_failing_action: {
		instructions: "Does the compact evidence show the same failing command or action at least three times?",
		true: "The same failing command or action occurs three or more times in the supplied evidence window.",
		false: "There are fewer than three matching failures or the failures are different actions.",
	},
	merits_stronger_review: {
		instructions:
			"Does this completed or near-completed result merit a stronger consult or reviewer because of unsupported claims, conflicting evidence, or repeated failures?",
		true: "There is a concrete review trigger in the supplied evidence.",
		false: "There is no concrete review trigger.",
	},
} as const;

type NoulId = keyof typeof NOULS;

export type StopScreenRecommendation =
	| { kind: "silent"; binding: false; reason: string; decisionId?: string }
	| { kind: "continuation"; binding: boolean; reason: string; decisionId?: string }
	| { kind: "requests-review"; binding: false; reason: string; decisionId?: string };
interface StopScreenInput {
	snapshot: StopSnapshot;
}

function answer(result: DecisionResult, id: string): DecisionAnswer | undefined {
	return result.results[id]?.answer;
}

function noul(result: DecisionResult, id: NoulId): number | undefined {
	const value = answer(result, id);
	return value?.kind === "noul" ? value.noul : undefined;
}

function toolResultFirstLine(result: StopSnapshot["toolResults"][number]): string {
	return "firstLine" in result && typeof result.firstLine === "string" ? result.firstLine : "";
}

export function buildStopDecisionState(snapshot: StopSnapshot): DecisionState {
	const payload = {
		finalAssistantText: snapshot.lastAssistantText,
		toolResults: snapshot.toolResults.map(result => ({
			name: result.name,
			isError: result.isError,
			firstLine: toolResultFirstLine(result),
		})),
		todo: snapshot.todo,
		stopReason: snapshot.stopReason,
		pendingApprovals: snapshot.approvalRequested && snapshot.approvalState !== "approved" ? 1 : 0,
	};
	return {
		snapshotId: snapshot.snapshotRevision,
		workspaceId: snapshot.snapshotRevision,
		permissionScopeId: `${snapshot.approvalState}:${snapshot.approvalRequested}`,
		redactedFields: [],
		bytes: Buffer.byteLength(JSON.stringify(payload)),
		tier: 3,
		payload,
	};
}

function buildState(input: StopScreenInput): DecisionState {
	return buildStopDecisionState(input.snapshot);
}

function buildQuestions(): DecisionQuestion[] {
	return [
		{
			kind: "choice",
			id: "progress_state",
			version: 1,
			cacheable: false,
			instructions:
				"Select the single progress state best supported by finalAssistantText and the compact evidence. Exact interruption, cancellation, approval, credential, wake, and yield checks already ran before this question.",
			candidates: PROGRESS_STATES.map(([id, text]) => ({ id, label: id, text })),
		},
		...Object.entries(NOULS).map(([id, rubric]) => ({
			kind: "noul" as const,
			id,
			version: 1,
			cacheable: false,
			instructions: rubric.instructions,
			criteria: { true: rubric.true, false: rubric.false },
		})),
	];
}

export const STOP_SCREEN_POLICY: DecisionPolicy<StopScreenInput, StopScreenRecommendation> = {
	feature: "advisorScreen",
	policyVersion: POLICY_VERSION,
	authority: "request-review",
	thresholds: {
		typesafe: ADVISOR_SCREEN_THRESHOLDS,
		completion: ADVISOR_SCREEN_COMPLETION_THRESHOLDS,
	},
	buildState,
	buildQuestions,
	decide(result): DecisionOutcome<StopScreenRecommendation> {
		const thresholds = STOP_SCREEN_POLICY.thresholds[result.provenance.backend];
		const question = buildQuestions()[0];
		if (question.kind !== "choice") return { reason: "validation_failed" };
		const progress = consumeChoice(
			result.results.progress_state,
			question,
			thresholds?.stateConfidence === undefined ? undefined : { minConfidence: thresholds.stateConfidence },
		);
		const review = noul(result, "merits_stronger_review") ?? 0;
		const repeat = noul(result, "repeats_failing_action") ?? 0;
		let recommendation: StopScreenRecommendation;
		if (
			(thresholds?.reviewNoul !== undefined && review >= thresholds.reviewNoul) ||
			(thresholds?.repeatFailureNoul !== undefined && repeat >= thresholds.repeatFailureNoul)
		) {
			recommendation = {
				kind: "requests-review",
				binding: false,
				reason: "Request the consult or reviewer agent for stronger review.",
			};
		} else {
			const announced = noul(result, "announces_further_work") ?? 0;
			// Unsupported completion claims are a verification question, not a
			// continuation trigger: `decision.verification` judges them against the
			// same evidence, and "continue the unfinished work" is the wrong remedy
			// for a claim the narrow tool-result window cannot corroborate.
			const corroborated = thresholds?.announceNoul !== undefined && announced >= thresholds.announceNoul;
			if (progress.ok && progress.value === "premature_completion" && corroborated) {
				recommendation = {
					kind: "continuation",
					binding: true,
					reason: "The stop appears premature and is corroborated by the supplied evidence.",
				};
			} else {
				recommendation = { kind: "silent", binding: false, reason: "No semantic intervention threshold was met." };
			}
		}
		return { applied: recommendation, proposed: recommendation, reason: "applied" };
	},
	fallback: (): DecisionOutcome<StopScreenRecommendation> => ({
		applied: { kind: "silent", binding: false, reason: "The semantic screen abstained." },
		reason: "applied",
	}),
};

export interface StopScreenContext extends Omit<DecisionEntryContext, "currentSnapshot"> {
	settings: Settings;
	currentRevision: () => string;
}

/** Bind stop advice to the exact snapshot identity at delivery. */
export function stopDecisionEntry(
	snapshot: StopSnapshot,
	context: StopScreenContext,
	onFinished?: DecisionEntryContext["onFinished"],
): DecisionEntryContext {
	return {
		...context,
		onFinished: onFinished ?? context.onFinished,
		currentSnapshot: () => {
			const revision = context.currentRevision();
			return {
				snapshotId: revision,
				workspaceId: revision,
				permissionScopeId: `${snapshot.approvalState}:${snapshot.approvalRequested}`,
				generation: context.generation,
				sequence: context.sequence,
			};
		},
	};
}

export function isExactStop(snapshot: StopSnapshot): boolean {
	return (
		snapshot.userAbort ||
		snapshot.cancelled ||
		snapshot.missingCredential ||
		snapshot.hasPendingAsyncWake ||
		snapshot.successfulYield ||
		snapshot.wrapUpRequested ||
		(snapshot.approvalRequested && snapshot.approvalState !== "approved")
	);
}
export async function screenStopSnapshot(
	snapshot: StopSnapshot,
	context: StopScreenContext,
): Promise<StopScreenRecommendation | undefined> {
	if (isExactStop(snapshot)) return undefined;
	const mode = resolveMode(context.settings, "advisorScreen");
	if (mode === "off") return undefined;
	if (mode === "shadow") {
		void decide(STOP_SCREEN_POLICY, { snapshot }, stopDecisionEntry(snapshot, context));
		return undefined;
	}
	let decisionId: string | undefined;
	const outcome = await decide(
		STOP_SCREEN_POLICY,
		{ snapshot },
		stopDecisionEntry(snapshot, context, id => {
			decisionId = id;
		}),
	);
	const value = outcome.applied ?? outcome.proposed;
	if (!value) return undefined;
	if (value.kind === "continuation") {
		return {
			...value,
			...(decisionId ? { decisionId } : {}),
			binding: outcome.applied !== undefined && resolveMode(context.settings, "advisorScreen") === "automatic",
		};
	}
	return { ...value, ...(decisionId ? { decisionId } : {}) };
}

export function toStopSemantics(recommendation: StopScreenRecommendation | undefined): StopSemantics | undefined {
	if (!recommendation) return undefined;
	if (recommendation.kind === "continuation") {
		return {
			progress_state: "premature_completion",
			recommendation: recommendation.kind,
			binding: recommendation.binding,
			decisionId: recommendation.decisionId,
		};
	}
	if (recommendation.kind === "requests-review") {
		return {
			progress_state: "unknown",
			recommendation: recommendation.kind,
			binding: false,
			decisionId: recommendation.decisionId,
		};
	}
	return {
		progress_state: "completed_answer",
		recommendation: "silent",
		binding: false,
		decisionId: recommendation.decisionId,
	};
}
