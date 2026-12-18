import { createHash } from "node:crypto";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { Effort, type Model } from "@oh-my-pi/pi-ai";
import type { StandardEffort } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedStandardEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { clampAutoThinkingEffort } from "../thinking/levels";
import { preprocessTinyMessage } from "../tiny/message-preproc";
import { consumeChoice, consumeNoul, TURN_TRIAGE_THRESHOLDS } from "./policy";
import type { ChoiceQuestion, DecisionPolicy, NoulQuestion } from "./types";

export interface TurnTriageContext {
	lastUserTurn?: string;
	lastAssistantSummary?: string;
	todoCounts: { open: number; closed: number };
	activeToolNames: string[];
	previousTurnErrored: boolean;
}

export interface TurnTriageState extends TurnTriageContext {
	request: string;
	supportedEfforts: readonly Effort[];
	currentEffort?: Effort;
}

export const TURN_TRIAGE_CLARIFY_HINT =
	"The request may be ambiguous; consider asking a clarifying question before acting.";

const SAFE_UTTERANCES: Record<string, true> = {
	hi: true,
	hello: true,
	hey: true,
	ok: true,
	okay: true,
	continue: true,
	yes: true,
};
export function isTurnTriageBypass(text: string): boolean {
	const normalized = text.trim().toLowerCase();
	return normalized.startsWith("/") || normalized.startsWith("!") || Object.hasOwn(SAFE_UTTERANCES, normalized);
}
/** Compact, text-only evidence; no system prompt or tool output enters the state. */
export function buildTurnTriageContext(
	messages: readonly AgentMessage[],
	tasks: readonly { status: string }[],
	activeToolNames: string[],
): TurnTriageContext {
	const context: TurnTriageContext = {
		todoCounts: { open: 0, closed: 0 },
		activeToolNames,
		previousTurnErrored: false,
	};
	for (const task of tasks) {
		if (task.status === "completed" || task.status === "abandoned") context.todoCounts.closed++;
		else context.todoCounts.open++;
	}
	let foundUser = false;
	let foundAssistant = false;
	for (let index = messages.length - 1; index >= 0 && (!foundUser || !foundAssistant); index--) {
		const message = messages[index];
		if (message.role !== "user" && message.role !== "assistant") continue;
		if ((message.role === "user" && foundUser) || (message.role === "assistant" && foundAssistant)) continue;
		const text =
			typeof message.content === "string"
				? message.content
				: message.content.flatMap(part => (part.type === "text" && "text" in part ? [part.text] : [])).join("\n");
		if (message.role === "user") {
			context.lastUserTurn = preprocessTinyMessage(text).slice(0, 2000);
			foundUser = true;
		} else {
			context.lastAssistantSummary = preprocessTinyMessage(text)
				.split("\n")
				.find(line => line.trim())
				?.slice(0, 500);
			context.previousTurnErrored = message.stopReason === "error";
			foundAssistant = true;
		}
	}
	return context;
}

// Depths only: the opt-in `persistent` mode is never a triage answer.
const EFFORT_MEANINGS: Record<StandardEffort, string> = {
	minimal: "Minimal reasoning: the next action is fully determined and mechanical.",
	low: "Light reasoning: one obvious approach with a small amount of local checking.",
	medium: "Moderate reasoning: compare a few local alternatives and inspect relevant context.",
	high: "Substantial reasoning: investigate unfamiliar code or constraints before choosing an approach.",
	xhigh: "Very deep reasoning: reconcile interacting constraints across multiple components.",
	max: "Maximum reasoning: unusually difficult architecture or correctness work with conflicting system-wide constraints.",
};
const TURN_KINDS: Record<string, string> = {
	explanation: "Answer or explain existing code or behavior; no operation or edit is requested.",
	direct_operation: "Perform the specific operation the user has already identified.",
	routine_edit: "Make a small localized change to identified code using an obvious approach.",
	investigation: "Find or diagnose an issue whose location or cause is not yet known.",
	architecture: "Design or evaluate a system-wide change with interacting constraints.",
	ambiguous: "The request and recent context do not establish what action the user wants.",
};
const KIND_QUESTION: ChoiceQuestion = {
	id: "turn_kind",
	version: 1,
	kind: "choice",
	cacheable: false,
	instructions: "Classify the latest request using the request AND recent context, not its last sentence alone.",
	candidates: Object.entries(TURN_KINDS).map(([label, text]) => ({ id: label, label, text })),
};
const CLARIFY_QUESTION: NoulQuestion = {
	id: "needs_clarifying_question",
	version: 1,
	kind: "noul",
	cacheable: false,
	instructions: "Does a missing user decision prevent safely choosing the next action? Use all provided context.",
	criteria: {
		true: "A necessary user decision or requirement is missing; ask before acting.",
		false: "The next action is sufficiently specified; reading code to discover facts does not require clarification.",
	},
};
interface TurnTriageInput {
	state: TurnTriageState;
	model: Model;
	ceiling: Effort;
}
export type TurnTriageSelection = Effort | "clarify";
function depthQuestion(input: TurnTriageInput): ChoiceQuestion {
	return {
		id: "reasoning_depth_needed",
		version: 1,
		kind: "choice",
		cacheable: false,
		instructions:
			"Choose the supported reasoning effort needed for this request given the recent context. Choose only from the supplied model ladder.",
		candidates: getSupportedStandardEfforts(input.model).map(level => ({
			id: level,
			label: level,
			text: EFFORT_MEANINGS[level],
		})),
	};
}

export const turnTriagePolicy: DecisionPolicy<TurnTriageInput, TurnTriageSelection> = {
	feature: "turnTriage",
	policyVersion: 1,
	authority: "select-eligible",
	thresholds: TURN_TRIAGE_THRESHOLDS,
	buildState(input, ctx) {
		const serialized = JSON.stringify(input.state);
		return {
			snapshotId: createHash("sha256").update(`${ctx.generation}:${ctx.sequence}:${serialized}`).digest("hex"),
			workspaceId: ctx.sessionId,
			permissionScopeId: createHash("sha256").update(JSON.stringify(input.state.activeToolNames)).digest("hex"),
			payload: { ...input.state },
			bytes: Buffer.byteLength(serialized),
			tier: 3,
			redactedFields: [],
		};
	},
	buildQuestions: input => [depthQuestion(input), KIND_QUESTION, CLARIFY_QUESTION],
	decide(result, input) {
		const thresholds = TURN_TRIAGE_THRESHOLDS[result.provenance.backend];
		const kind = consumeChoice(result.results.turn_kind, KIND_QUESTION, thresholds);
		const clarify = consumeNoul(result.results.needs_clarifying_question, CLARIFY_QUESTION, thresholds);
		if (!clarify.ok) return { reason: clarify.code };
		if (clarify.value.keep || (kind.ok && kind.value === "ambiguous")) {
			return { applied: "clarify", proposed: "clarify", reason: "applied" };
		}
		if (!kind.ok) return { reason: kind.code };
		const depth = consumeChoice(result.results.reasoning_depth_needed, depthQuestion(input), thresholds);
		if (!depth.ok) return { reason: depth.code };
		const effort = clampAutoThinkingEffort(input.model, depth.value as Effort, input.ceiling);
		return effort === undefined
			? { reason: "abstain_no_candidate" }
			: { applied: effort, proposed: effort, reason: "applied" };
	},
	fallback: () => ({ reason: "abstain_no_candidate" }),
};
