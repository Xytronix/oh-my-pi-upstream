/**
 * Route a user message submitted while a turn is running.
 *
 * Main should call:
 *   await routeUserSteer(text, { entry, facts })
 * where `entry` is the existing `DecisionEntryContext` (including its
 * `settings`, prompt generation/sequence, session id, cancellation signal,
 * backend seam and journal sink) and `facts` is a cheap snapshot of the live
 * session. If the returned `applied` value is true, deliver `route ===
 * "steer"` through `AgentSession.steer` and `route === "queue"` through
 * `AgentSession.followUp`. In `suggest` mode the recommendation is returned
 * with `applied: false`; preserve the shipped steer path in that case.
 *
 * Fact sources in AgentSession:
 * - `currentToolNames`: `activeToolExecutionUpdates().map(update => update.toolName)`.
 * - `toolInFlight`: `activeToolExecutionUpdates().length > 0`.
 * - `lastAssistantSummary`: the first non-empty text line from the latest
 *   assistant message in `agent.state.messages`, truncated by this module.
 * - `todoCounts`: count `getTodoPhases().flatMap(phase => phase.tasks)` using
 *   the same completed/abandoned rule as `buildTurnTriageContext`.
 * - `previousTurnErrored`: latest assistant message `stopReason === "error"`.
 * - `turnProgress`: current-turn assistant/tool counts from the live message
 *   list (and an elapsed counter when the session exposes one); omit fields
 *   unavailable at the submission boundary.
 *
 * Facts are intentionally optional: missing live evidence uses conservative
 * scalar defaults and never prevents a routing decision.
 */

import { createHash } from "node:crypto";
import { decide, type DecisionEntryContext } from "./index";
import { consumeNoul, DECISION_THRESHOLDS } from "./policy";
import { redactDecisionPayload, redactDecisionText } from "./redact";
import { resolveFeatureConfig } from "./resolve";
import type {
	DecisionCallContext,
	DecisionMode,
	DecisionOutcome,
	DecisionPolicy,
	DecisionReasonCode,
	DecisionResult,
	DecisionState,
	NoulQuestion,
} from "./types";

export interface SteerRoutingProgress {
	assistantMessageCount?: number;
	toolCallCount?: number;
	elapsedMs?: number;
}

export interface SteerRoutingFacts {
	/** Active tool names only; never pass tool arguments or results. */
	currentToolNames?: readonly string[];
	/** One short assistant progress/summary line, not the assistant transcript. */
	lastAssistantSummary?: string;
	/** Whether a tool execution is currently in flight. */
	toolInFlight?: boolean;
	/** Cheap current-turn progress counters; unavailable fields may be omitted. */
	turnProgress?: SteerRoutingProgress;
	/** Open/closed todo counts at submission time. */
	todoCounts?: { open?: number; closed?: number };
	/** Whether the preceding assistant turn ended with an error. */
	previousTurnErrored?: boolean;
}

export interface SteerRoutingContext {
	entry: DecisionEntryContext;
	facts?: SteerRoutingFacts;
}

export interface SteerRoutingInput {
	text: string;
	facts?: SteerRoutingFacts;
}

export type SteerRoute = "steer" | "queue";

export interface SteerRoutingNouls {
	needsChange?: number;
	independentFollowOn?: number;
}

export interface SteerRoutingResult {
	route: SteerRoute;
	/** Whether the caller should apply the route rather than keep its incumbent behavior. */
	applied: boolean;
	reason: DecisionReasonCode;
	/** Effective feature mode used for this result. */
	mode: DecisionMode;
	/** Raw Noul scores when the backend returned them. */
	nouls?: SteerRoutingNouls;
}

const NEEDS_CHANGE_ID = "needs_change_in_flight";
const INDEPENDENT_FOLLOW_ON_ID = "independent_follow_on";

const NEEDS_CHANGE_QUESTION: NoulQuestion = {
	id: NEEDS_CHANGE_ID,
	version: 1,
	kind: "noul",
	cacheable: false,
	instructions:
		"Does this newly typed message need to change what the agent is doing RIGHT NOW rather than being additional work for afterwards? Use the message and the compact live-turn evidence only.",
	criteria: {
		true: "The message is a correction, stop request, or new constraint that must affect work currently in flight.",
		false: "The message does not need to alter the current work and can wait until this turn ends.",
	},
};

const INDEPENDENT_FOLLOW_ON_QUESTION: NoulQuestion = {
	id: INDEPENDENT_FOLLOW_ON_ID,
	version: 1,
	kind: "noul",
	cacheable: false,
	instructions:
		"Is this message independent follow-on work that should be delivered after the current turn instead of interrupting it?",
	criteria: {
		true: "The message adds separate work or a later request and does not correct, stop, or constrain work in flight.",
		false: "The message changes, stops, or constrains the work currently in flight, or its timing is unclear.",
	},
};

const QUESTIONS = [NEEDS_CHANGE_QUESTION, INDEPENDENT_FOLLOW_ON_QUESTION] as const;

/** Explicit interruption words are handled locally so an abort is never delayed by a round trip. */
const IMMEDIATE_STEER_UTTERANCES: Record<string, true> = {
	stop: true,
	"stop now": true,
	"stop that": true,
	cancel: true,
	"cancel that": true,
	abort: true,
	"abort that": true,
	halt: true,
	pause: true,
	"undo that": true,
	"revert that": true,
	"that's wrong": true,
	"thats wrong": true,
	"that's incorrect": true,
	"thats incorrect": true,
	"correct that": true,
	"do not do that": true,
	"don't do that": true,
};

export function isImmediateSteer(text: string): boolean {
	return Object.hasOwn(IMMEDIATE_STEER_UTTERANCES, text.trim().toLowerCase().replace(/\s+/g, " "));
}

// A type alias (not an interface) so it satisfies `DecisionStatePayload`'s
// `Record<string, unknown>` branch.
type SteerRoutingPayload = {
	message: string;
	currentToolNames: string[];
	lastAssistantSummary?: string;
	toolInFlight: boolean;
	turnProgress: {
		assistantMessageCount: number;
		toolCallCount: number;
		elapsedMs: number;
	};
	todoCounts: { open: number; closed: number };
	previousTurnErrored: boolean;
};

type SnapshotIdentity = Pick<DecisionState, "snapshotId" | "workspaceId" | "permissionScopeId"> & {
	generation: number;
	sequence: number;
};

function nonNegative(value: number | undefined): number {
	return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

function truncateUtf8(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	if (Buffer.byteLength(text) <= maxBytes) return text;
	let low = 0;
	let high = text.length;
	while (low < high) {
		const middle = Math.ceil((low + high) / 2);
		if (Buffer.byteLength(text.slice(0, middle)) <= maxBytes) low = middle;
		else high = middle - 1;
	}
	return text.slice(0, low);
}

function fitPayload(
	payload: SteerRoutingPayload,
	maxBytes: number,
): { payload: SteerRoutingPayload; serialized: string } {
	let current: SteerRoutingPayload = {
		...payload,
		currentToolNames: [...payload.currentToolNames],
		turnProgress: { ...payload.turnProgress },
		todoCounts: { ...payload.todoCounts },
	};
	for (let attempt = 0; attempt < 32; attempt++) {
		const serialized = JSON.stringify(current);
		if (Buffer.byteLength(serialized) <= maxBytes) return { payload: current, serialized };
		const messageBytes = Buffer.byteLength(current.message);
		if (messageBytes > 0) {
			current = { ...current, message: truncateUtf8(current.message, Math.floor(messageBytes * 0.75)) };
			continue;
		}
		if (current.lastAssistantSummary) {
			current = {
				...current,
				lastAssistantSummary: truncateUtf8(
					current.lastAssistantSummary,
					Math.floor(Buffer.byteLength(current.lastAssistantSummary) * 0.75),
				),
			};
			continue;
		}
		if (current.currentToolNames.length > 0) {
			current = { ...current, currentToolNames: current.currentToolNames.slice(0, -1) };
			continue;
		}
		break;
	}
	const serialized = JSON.stringify(current);
	return { payload: current, serialized };
}

function statePayload(
	input: SteerRoutingInput,
	maxStateBytes: number,
): { payload: SteerRoutingPayload; serialized: string; redactedFields: string[] } {
	const facts = input.facts ?? {};
	const progress = facts.turnProgress ?? {};
	const todoCounts = facts.todoCounts ?? {};
	const payload: SteerRoutingPayload = {
		message: truncateUtf8(redactDecisionText(input.text), Math.min(16_000, Math.max(0, maxStateBytes))),
		currentToolNames: (facts.currentToolNames ?? [])
			.slice(0, 32)
			.map(name => truncateUtf8(redactDecisionText(name), 120)),
		...(facts.lastAssistantSummary
			? { lastAssistantSummary: truncateUtf8(redactDecisionText(facts.lastAssistantSummary), 1_000) }
			: {}),
		toolInFlight: facts.toolInFlight === true,
		turnProgress: {
			assistantMessageCount: nonNegative(progress.assistantMessageCount),
			toolCallCount: nonNegative(progress.toolCallCount),
			elapsedMs: nonNegative(progress.elapsedMs),
		},
		todoCounts: { open: nonNegative(todoCounts.open), closed: nonNegative(todoCounts.closed) },
		previousTurnErrored: facts.previousTurnErrored === true,
	};
	const redaction = redactDecisionPayload(payload);
	const bounded = fitPayload(redaction.value as SteerRoutingPayload, Math.max(0, maxStateBytes));
	return { ...bounded, redactedFields: redaction.redactedFields };
}

function buildSteerRoutingState(
	input: SteerRoutingInput,
	ctx: Pick<DecisionCallContext, "generation" | "sequence" | "sessionId">,
	maxStateBytes: number,
): DecisionState {
	const bounded = statePayload(input, maxStateBytes);
	return {
		snapshotId: createHash("sha256").update(`${ctx.generation}:${ctx.sequence}:${bounded.serialized}`).digest("hex"),
		workspaceId: ctx.sessionId,
		permissionScopeId: createHash("sha256").update(JSON.stringify(bounded.payload.currentToolNames)).digest("hex"),
		redactedFields: bounded.redactedFields,
		bytes: Buffer.byteLength(bounded.serialized),
		tier: 3,
		payload: bounded.payload,
	};
}

/** Validate the host identity before adapting it to this policy's payload identity. */
function bindEntryToState(
	entry: DecisionEntryContext,
	state: DecisionState,
	baseline: SnapshotIdentity | undefined,
): DecisionEntryContext {
	const originalCurrentSnapshot = entry.currentSnapshot;
	return {
		...entry,
		currentSnapshot: originalCurrentSnapshot
			? () => {
					const live = originalCurrentSnapshot();
					if (
						!live ||
						!baseline ||
						live.snapshotId !== baseline.snapshotId ||
						live.workspaceId !== baseline.workspaceId ||
						live.permissionScopeId !== baseline.permissionScopeId ||
						live.generation !== baseline.generation ||
						live.sequence !== baseline.sequence
					)
						return undefined;
					return {
						...live,
						snapshotId: state.snapshotId,
						workspaceId: state.workspaceId,
						permissionScopeId: state.permissionScopeId,
					};
				}
			: undefined,
	};
}

function noulsFrom(result: DecisionResult | undefined): SteerRoutingNouls | undefined {
	if (!result) return undefined;
	const needs = result.results[NEEDS_CHANGE_ID]?.answer;
	const followOn = result.results[INDEPENDENT_FOLLOW_ON_ID]?.answer;
	const nouls: SteerRoutingNouls = {};
	if (needs?.kind === "noul") nouls.needsChange = needs.noul;
	if (followOn?.kind === "noul") nouls.independentFollowOn = followOn.noul;
	return Object.keys(nouls).length > 0 ? nouls : undefined;
}

function routeOutcome(outcome: DecisionOutcome<SteerRoute>, configMode: DecisionMode): SteerRoutingResult {
	const nouls = noulsFrom(outcome.result);
	if (outcome.reason === "shadow_only") {
		return { route: "steer", applied: true, reason: outcome.reason, mode: "shadow", ...(nouls ? { nouls } : {}) };
	}
	if (configMode === "suggest") {
		return {
			route: outcome.proposed ?? outcome.applied ?? "steer",
			applied: false,
			reason: outcome.reason,
			mode: "suggest",
			...(nouls ? { nouls } : {}),
		};
	}
	return {
		route: outcome.applied ?? outcome.proposed ?? "steer",
		applied: true,
		reason: outcome.reason,
		mode: configMode,
		...(nouls ? { nouls } : {}),
	};
}

export const steerRoutingPolicy: DecisionPolicy<SteerRoutingInput, SteerRoute> = {
	feature: "steerRouting",
	policyVersion: 1,
	authority: "select-eligible",
	thresholds: DECISION_THRESHOLDS.steerRouting,
	buildState(input, ctx) {
		return buildSteerRoutingState(input, ctx, ctx.config.maxStateBytes);
	},
	buildQuestions: () => [...QUESTIONS],
	decide(result) {
		const thresholds = DECISION_THRESHOLDS.steerRouting[result.provenance.backend];
		const needsChange = consumeNoul(result.results[NEEDS_CHANGE_ID], NEEDS_CHANGE_QUESTION, thresholds);
		if (!needsChange.ok) return { proposed: "steer", reason: needsChange.code };
		const independentFollowOn = consumeNoul(
			result.results[INDEPENDENT_FOLLOW_ON_ID],
			INDEPENDENT_FOLLOW_ON_QUESTION,
			thresholds,
		);
		if (!independentFollowOn.ok) return { proposed: "steer", reason: independentFollowOn.code };
		if (needsChange.value.keep || needsChange.value.contradicting)
			return { applied: "steer", proposed: "steer", reason: "applied" };
		if (independentFollowOn.value.keep || independentFollowOn.value.contradicting)
			return { applied: "queue", proposed: "queue", reason: "applied" };
		return { proposed: "steer", reason: "abstain_low_confidence" };
	},
	fallback: () => ({ applied: "steer", proposed: "steer", reason: "policy_gate" }),
};

export async function routeUserSteer(text: string, ctx: SteerRoutingContext): Promise<SteerRoutingResult> {
	const config = resolveFeatureConfig(ctx.entry.settings, "steerRouting");
	if (config.mode === "off" || config.backendId === "off")
		return { route: "steer", applied: true, reason: "disabled", mode: config.mode };
	if (isImmediateSteer(text)) return { route: "steer", applied: true, reason: "policy_gate", mode: config.mode };
	const input = { text, facts: ctx.facts };
	let policy = steerRoutingPolicy;
	let entry = ctx.entry;
	if (entry.currentSnapshot) {
		const hostSnapshot = entry.currentSnapshot();
		const baseline = hostSnapshot ? { ...hostSnapshot } : undefined;
		const state = buildSteerRoutingState(input, entry, config.maxStateBytes);
		policy = { ...steerRoutingPolicy, buildState: () => state };
		entry = bindEntryToState(entry, state, baseline);
	}
	const outcome = await decide(policy, input, entry);
	return routeOutcome(outcome, config.mode);
}
