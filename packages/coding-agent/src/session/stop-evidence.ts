/**
 * Evidence-first premature-stop screen.
 *
 * `features.unexpectedStopDetection` has two pre-existing arms: `mechanical`
 * retries only stops with no visible assistant message, and `smart` hands the
 * assistant text — and nothing else — to a tiny classifier. Both are blind to
 * the state the session already holds at `agent_end`: todo status, tool-result
 * error flags, approval decisions, error classification, and pending async
 * wakes.
 *
 * The `evidence` arm screens that exact state instead. This module owns the
 * immutable snapshot and the ordered rule table; it performs no I/O and holds
 * no session state, so both are directly testable and a semantic screen can be
 * layered on top without re-deriving any of it.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import type { TodoPhase, TodoStatus } from "../tools/details/todo";
import type { ApprovalSnapshot, ApprovalState } from "./approval-tracker";
import { isTerminalTextAssistantAnswer } from "./queued-messages";

/** Custom-message type of the visible progress card. Rendered by the advisor card renderer. */
export const STOP_SCREEN_CUSTOM_TYPE = "progress-screen";

/** Bumped whenever the rule table changes, so logged/labelled outcomes stay comparable. */
export const STOP_POLICY_VERSION = "stop-evidence-1";

/** Shared end-to-end budget for optional semantic stop advice. */
export const STOP_SEMANTICS_TIMEOUT_MS = 4000;

/** Assistant text carried in the snapshot, bounded so the semantic seam stays cheap. */
const MAX_TEXT_CHARS = 4000;
/** Tool results retained from the tail of the current prompt cycle. */
const MAX_TOOL_RESULTS = 8;
/** `in_progress` titles retained for the card and the semantic seam. */
const MAX_IN_PROGRESS_TITLES = 5;
const MAX_TITLE_CHARS = 120;

const TODO_STATUSES = ["pending", "in_progress", "completed", "abandoned", "blocked"] as const;

/**
 * Text that commits the assistant to doing more work itself. Deliberately
 * narrow: an optional next step offered to the user ("you could also…") is a
 * complete answer, not a premature stop.
 */
const FURTHER_WORK_RE =
	/(?:\bnext(?:,)?\s+(?:i|I)\b|\blet me\s+(?:now|go|just|first|start|check|run|look|read|test|verify|fix|update|add|apply|implement|inspect|continue|report)\b|\bi(?:'|’)?(?:ll| will| am going to| shall)\s+(?:now\s+)?(?:continue|proceed|check|run|look|read|test|verify|fix|update|add|apply|implement|inspect|investigate|start|do|keep|report)\b|\b(?:continuing|proceeding)\s+(?:now|with)\b|\b(?:one moment|hold on|stand by|standing by|give me a moment)\b|\bdoing (?:that|this) now\b|\bon it now\b)/i;

const MISSING_CREDENTIAL_RE = /\b(?:MissingApiKeyError|ApiKeyRequiredError|OAuthTokenExpiredError)\b/;

/** Error-flag names surfaced on the snapshot. Raw provider text never is. */
const SNAPSHOT_ERROR_FLAGS: Record<string, AIError.Flag> = {
	"auth-failed": AIError.Flag.AuthFailed,
	"oauth-expiry": AIError.Flag.OAuthExpiry,
	"account-policy": AIError.Flag.AccountPolicy,
	"usage-limit": AIError.Flag.UsageLimit,
	transient: AIError.Flag.Transient,
	timeout: AIError.Flag.Timeout,
	"context-overflow": AIError.Flag.ContextOverflow,
	"payload-rejected": AIError.Flag.PayloadRejected,
	"content-blocked": AIError.Flag.ContentBlocked,
	"empty-response": AIError.Flag.EmptyResponse,
	"thinking-loop": AIError.Flag.ThinkingLoop,
	"malformed-function-call": AIError.Flag.MalformedFunctionCall,
	"provider-finish-error": AIError.Flag.ProviderFinishError,
	grammar: AIError.Flag.Grammar,
	"user-interrupt": AIError.Flag.UserInterrupt,
	"silent-abort": AIError.Flag.SilentAbort,
	abort: AIError.Flag.Abort,
};

export type ErrorStatusClass = "none" | "client" | "server" | "other";

export interface StopToolResultSummary {
	readonly name: string;
	readonly isError: boolean;
	readonly firstLine: string;
}

export interface StopTodoSummary {
	readonly counts: Readonly<Record<TodoStatus, number>>;
	readonly inProgressTitles: readonly string[];
}

/** Immutable turn-end evidence. Assembled once at `agent_end`, never mutated afterwards. */
export interface StopSnapshot {
	/** Session/prompt identity; a decision applied against a newer revision is discarded. */
	readonly snapshotRevision: string;
	readonly agentKind: "main" | "sub";
	readonly stopReason: string;
	readonly toolCallCount: number;
	readonly lastAssistantText: string;
	readonly hasVisibleText: boolean;
	readonly isTerminalTextAssistantAnswer: boolean;
	/** The pre-existing candidate gate (`stopReason === "stop"`, no tool calls, text or signed thinking). */
	readonly isRecoveryCandidate: boolean;
	readonly hasPendingAsyncWake: boolean;
	readonly willContinue: boolean;
	readonly successfulYield: boolean;
	/** The harness steered this session to wrap up at its request budget; its stop is final. */
	readonly wrapUpRequested: boolean;
	readonly todo: StopTodoSummary;
	readonly toolResults: readonly StopToolResultSummary[];
	readonly errorFlags: readonly string[];
	readonly errorStatusClass: ErrorStatusClass;
	readonly missingCredential: boolean;
	readonly userAbort: boolean;
	readonly cancelled: boolean;
	readonly approvalState: ApprovalState;
	readonly approvalRequested: boolean;
}

export interface StopSnapshotInput {
	readonly message: AssistantMessage;
	readonly isRecoveryCandidate: boolean;
	readonly messages: readonly AgentMessage[];
	readonly todoPhases: readonly TodoPhase[];
	readonly approval: ApprovalSnapshot;
	readonly hasPendingAsyncWake: boolean;
	readonly willContinue: boolean;
	readonly successfulYield: boolean;
	readonly wrapUpRequested: boolean;
	readonly abortInProgress: boolean;
	readonly cancelled: boolean;
	readonly agentKind: "main" | "sub";
	readonly sessionId: string;
	readonly promptGeneration: number;
	readonly promptSequence: number;
}

/** Semantic screen answers. Supplied by the decision layer; absent in exact-only mode. */
export type StopProgressState =
	| "completed_answer"
	| "premature_completion"
	| "awaiting_user_input"
	| "blocked_external"
	| "unknown"
	| "awaiting_approval"
	| "missing_credentials"
	| "genuine_blocker"
	| "user_interruption"
	| "cancellation";

export interface StopSemantics {
	readonly progress_state: StopProgressState;
	readonly recommendation?: "silent" | "continuation" | "requests-review";
	readonly binding?: boolean;
	readonly decisionId?: string;
	readonly announces_further_work?: boolean;
	readonly unsupported_completion_claim?: boolean;
}

/**
 * Wave-B seam: an optional semantic screen over the same immutable snapshot.
 * Returning `undefined` (sync or async) abstains to the exact rules.
 */
export type StopSemanticsEvaluator = (
	snapshot: StopSnapshot,
	signal?: AbortSignal,
) => Promise<StopSemantics | undefined> | StopSemantics | undefined;

export type StopRuleId =
	| "user-abort"
	| "cancelled"
	| "awaiting-approval"
	| "approval-denied"
	| "approval-cancelled"
	| "credential-error"
	| "pending-async-wake"
	| "successful-yield"
	| "wrap-up-requested"
	| "not-a-candidate"
	| "no-visible-answer"
	| "announced-further-work"
	| "failed-tool-tail"
	| "unfinished-todo"
	| "semantic-premature"
	| "semantic-suggestion"
	| "semantic-review"
	| "semantic-blocker"
	| "terminal-answer"
	| "settled"
	| "stale-snapshot"
	| "retry-cap"
	| "duplicate-steer";

export interface StopEvidenceOutcome {
	readonly rule: StopRuleId;
	readonly action: "settle" | "continue";
	readonly reason: string;
	/** Whether the intervention is visible in the transcript. */
	readonly card: boolean;
	/** Whether a semantic screen may still change this outcome. */
	readonly semanticEligible: boolean;
	/** Dedupe key: one continuation per (rule, evidence) within a stop streak. */
	readonly steerKey: string;
}

export interface StopEvidenceState {
	/** Continuations already scheduled in this stop streak. */
	readonly attempts: number;
	/** Maximum continuations per streak (the pre-existing unexpected-stop cap). */
	readonly maxAttempts: number;
	/** Snapshot revision the session is on right now. */
	readonly liveRevision: string;
	readonly steeredKeys: ReadonlySet<string>;
}

function truncate(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max)}…` : text;
}

function statusClass(status: number | undefined): ErrorStatusClass {
	if (status === undefined || status === 0) return "none";
	if (status >= 400 && status < 500) return "client";
	if (status >= 500 && status < 600) return "server";
	return "other";
}

function summarizeTodos(phases: readonly TodoPhase[]): StopTodoSummary {
	const counts: Record<TodoStatus, number> = {
		pending: 0,
		in_progress: 0,
		completed: 0,
		abandoned: 0,
	};
	const inProgressTitles: string[] = [];
	for (const phase of phases) {
		for (const task of phase.tasks) {
			if (TODO_STATUSES.includes(task.status)) counts[task.status]++;
			if (task.status === "in_progress" && inProgressTitles.length < MAX_IN_PROGRESS_TITLES) {
				inProgressTitles.push(truncate(task.content.trim(), MAX_TITLE_CHARS));
			}
		}
	}
	return Object.freeze({ counts: Object.freeze(counts), inProgressTitles: Object.freeze(inProgressTitles) });
}

/** Tool results from the tail of the current prompt cycle, oldest first. */
function summarizeToolResults(messages: readonly AgentMessage[]): StopToolResultSummary[] {
	const tail: StopToolResultSummary[] = [];
	for (let index = messages.length - 1; index >= 0 && tail.length < MAX_TOOL_RESULTS; index--) {
		const message = messages[index];
		if (message.role === "user") break;
		if (message.role !== "toolResult") continue;
		const text =
			message.content.find((part): part is { type: "text"; text: string } => part.type === "text")?.text ?? "";
		tail.push(
			Object.freeze({
				name: message.toolName,
				isError: message.isError === true,
				firstLine: truncate(text.split(/\r?\n/, 1)[0] ?? "", 240),
			}),
		);
	}
	return tail.reverse();
}

/** Whether the tail of the turn is a failed tool call with no later success. */
export function hasFailedToolTail(toolResults: readonly StopToolResultSummary[]): boolean {
	return toolResults[toolResults.length - 1]?.isError === true;
}

/** Whether the assistant committed itself to more work. */
export function announcesFurtherWork(text: string): boolean {
	const trimmed = text.trimEnd();
	if (trimmed.length === 0) return false;
	if (trimmed.endsWith("...") || trimmed.endsWith("…")) return true;
	return FURTHER_WORK_RE.test(trimmed);
}

/**
 * Identity a decision is applied against. A screen that finishes after the
 * session moved on (new prompt, switched session) is discarded rather than
 * steering a turn it never saw.
 */
export function stopSnapshotRevision(sessionId: string, promptGeneration: number, promptSequence: number): string {
	return `${sessionId}:${promptGeneration}:${promptSequence}`;
}

export function buildStopSnapshot(input: StopSnapshotInput): StopSnapshot {
	const { message } = input;
	let toolCallCount = 0;
	const textParts: string[] = [];
	for (const part of message.content) {
		if (part.type === "toolCall") toolCallCount++;
		else if (part.type === "text") textParts.push(part.text);
	}
	const lastAssistantText = truncate(textParts.join("\n").trim(), MAX_TEXT_CHARS);
	const errorId = AIError.classifyMessage({
		api: message.api,
		provider: message.provider,
		model: message.model,
		errorId: message.errorId,
		errorMessage: message.errorMessage,
		errorClassificationMessage: message.errorClassificationMessage,
		errorStatus: message.errorStatus,
	});
	const errorFlags = Object.entries(SNAPSHOT_ERROR_FLAGS)
		.filter(([, flag]) => AIError.is(errorId, flag))
		.map(([name]) => name);
	const missingCredential =
		AIError.is(errorId, AIError.Flag.AuthFailed) ||
		AIError.is(errorId, AIError.Flag.OAuthExpiry) ||
		MISSING_CREDENTIAL_RE.test(message.errorMessage ?? "");
	const toolResults = summarizeToolResults(input.messages);
	return Object.freeze({
		snapshotRevision: stopSnapshotRevision(input.sessionId, input.promptGeneration, input.promptSequence),
		agentKind: input.agentKind,
		stopReason: message.stopReason,
		toolCallCount,
		lastAssistantText,
		hasVisibleText: lastAssistantText.length > 0,
		isTerminalTextAssistantAnswer: isTerminalTextAssistantAnswer(message),
		isRecoveryCandidate: input.isRecoveryCandidate,
		hasPendingAsyncWake: input.hasPendingAsyncWake,
		willContinue: input.willContinue,
		successfulYield: input.successfulYield,
		wrapUpRequested: input.wrapUpRequested,
		todo: summarizeTodos(input.todoPhases),
		toolResults: Object.freeze(toolResults),
		errorFlags: Object.freeze(errorFlags),
		errorStatusClass: statusClass(message.errorStatus),
		missingCredential,
		userAbort:
			message.stopReason === "aborted" || input.abortInProgress || AIError.is(errorId, AIError.Flag.UserInterrupt),
		cancelled: input.cancelled || AIError.is(errorId, AIError.Flag.SilentAbort),
		approvalState: input.approval.state,
		approvalRequested: input.approval.requested,
	});
}

function outcome(
	rule: StopRuleId,
	action: "settle" | "continue",
	reason: string,
	card: boolean,
	steerKey = "",
	semanticEligible = false,
): StopEvidenceOutcome {
	return Object.freeze({ rule, action, reason, card, semanticEligible, steerKey });
}

/** Evidence digest of the facts a continuation would steer on. */
function evidenceDigest(snapshot: StopSnapshot): string {
	const tail = snapshot.toolResults[snapshot.toolResults.length - 1];
	const failedTail = tail?.isError === true ? tail : undefined;
	return [
		STOP_POLICY_VERSION,
		snapshot.todo.counts.in_progress,
		snapshot.todo.counts.pending,
		failedTail ? `fail:${failedTail.name}` : "fail:none",
		snapshot.hasVisibleText ? "text" : "silent",
	].join("|");
}

/**
 * The ordered rule table. Exact state short-circuits first — interruption,
 * cancellation, approval, credentials and pending wakes are facts, not
 * judgments, and no semantic answer may override them.
 */
export function evaluateStopEvidence(
	snapshot: StopSnapshot,
	state: StopEvidenceState,
	semantics?: StopSemantics,
): StopEvidenceOutcome {
	if (snapshot.userAbort) {
		return outcome("user-abort", "settle", "the user interrupted this turn", false);
	}
	if (snapshot.cancelled) {
		return outcome("cancelled", "settle", "the run was cancelled", false);
	}
	if (snapshot.approvalRequested && (snapshot.approvalState === "pending" || snapshot.approvalState === "unknown")) {
		return outcome("awaiting-approval", "settle", "a tool approval is still awaiting a decision", false);
	}
	if (snapshot.approvalState === "denied") {
		return outcome("approval-denied", "settle", "a tool call was denied in this turn", false);
	}
	if (snapshot.approvalState === "cancelled") {
		return outcome("approval-cancelled", "settle", "a tool approval was cancelled in this turn", false);
	}
	if (snapshot.missingCredential) {
		return outcome(
			"credential-error",
			"settle",
			"the turn ended on a credential/auth failure — re-authenticate before continuing",
			true,
		);
	}
	if (snapshot.hasPendingAsyncWake) {
		return outcome("pending-async-wake", "settle", "a background job is still expected to wake this session", false);
	}
	if (snapshot.successfulYield) {
		return outcome("successful-yield", "settle", "the turn ended on a successful yield", false);
	}
	if (snapshot.wrapUpRequested) {
		return outcome("wrap-up-requested", "settle", "the harness requested wrap-up at the request budget", false);
	}
	if (!snapshot.isRecoveryCandidate) {
		return outcome("not-a-candidate", "settle", "the turn is not an unexpected-stop candidate", false);
	}
	if (snapshot.snapshotRevision !== state.liveRevision) {
		return outcome("stale-snapshot", "settle", "the session moved on before the screen finished", false);
	}

	// The streak position is part of the key, mirroring the design's
	// `(session, stopStreak, reason, evidenceHash, policyVersion)`: successive
	// attempts on the same evidence are allowed up to the cap, while a repeated
	// screen of the *same* stop (a replayed `agent_end`, a re-entrant settle)
	// cannot steer twice.
	const steerKey = `${STOP_POLICY_VERSION}:${state.attempts}:${evidenceDigest(snapshot)}`;
	const guard = (rule: StopRuleId, reason: string, key = steerKey): StopEvidenceOutcome => {
		if (state.attempts >= state.maxAttempts) {
			return outcome("retry-cap", "settle", `continuation cap of ${state.maxAttempts} reached: ${reason}`, true);
		}
		if (state.steeredKeys.has(key)) {
			return outcome("duplicate-steer", "settle", `already steered on the same evidence: ${reason}`, true);
		}
		// An exact continuation is still a candidate for the semantic screen, which
		// may veto it (approval, blocker, complete answer). The mechanical-parity
		// thinking-only retry is not: it is silent and model-free by contract.
		const eligible = semantics === undefined && rule !== "no-visible-answer";
		return outcome(rule, "continue", reason, rule !== "no-visible-answer", key, eligible);
	};

	// A thinking-only stop has no visible answer at all: the pre-existing
	// mechanical baseline retries it, and the evidence arm keeps that exactly,
	// silently and without consulting any semantic screen.
	if (!snapshot.hasVisibleText) {
		const key = `no-visible-answer:${steerKey}`;
		return guard("no-visible-answer", "the turn produced no visible assistant message", key);
	}

	if (semantics !== undefined) {
		if (semantics.recommendation === "requests-review") {
			return outcome("semantic-review", "settle", "request the consult or reviewer agent for stronger review", true);
		}
		if (semantics.recommendation === "continuation") {
			if (semantics.binding === true) {
				return guard("semantic-premature", "the screen judged the stop premature");
			}
			return outcome("semantic-suggestion", "settle", "the screen recommends continuing the unfinished work", true);
		}
		if (semantics.progress_state === "completed_answer") {
			return outcome("terminal-answer", "settle", "the screen judged the answer complete", false);
		}
		if (semantics.progress_state === "premature_completion") {
			return outcome("semantic-suggestion", "settle", "the screen found possible unfinished work", true);
		}
		return outcome("semantic-blocker", "settle", `the screen judged the stop ${semantics.progress_state}`, true);
	}

	if (snapshot.todo.counts.in_progress > 0) {
		const titles = snapshot.todo.inProgressTitles;
		const detail = titles.length > 0 ? `: ${titles.join("; ")}` : "";
		const count = snapshot.todo.counts.in_progress;
		return guard("unfinished-todo", `the turn ended with ${count} todo in progress${detail}`);
	}
	if (announcesFurtherWork(snapshot.lastAssistantText)) {
		return guard("announced-further-work", "the message announced further work the turn never performed");
	}
	if (hasFailedToolTail(snapshot.toolResults)) {
		const failed = snapshot.toolResults[snapshot.toolResults.length - 1];
		return guard("failed-tool-tail", `the turn ended after a failed \`${failed?.name}\` call with no later success`);
	}
	if (snapshot.isTerminalTextAssistantAnswer) {
		return outcome("terminal-answer", "settle", "the turn ended on a complete answer", false, "", true);
	}
	return outcome("settled", "settle", "no evidence of unfinished work", false, "", true);
}
