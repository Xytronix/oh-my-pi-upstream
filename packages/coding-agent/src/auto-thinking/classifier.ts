/**
 * Per-prompt difficulty classifier for the `auto` thinking level.
 *
 * Asks a native {@link ChoiceQuestion} when multiple supported effort tiers exist,
 * short-circuiting without a judge request when zero or one tier is available.
 * Task-spawned turns use the delegator's `solutionSpace` alone. The configured
 * native `judge` role chain supplies the answer, with deterministic handling of
 * genuinely uncertain adjacent levels and the active model's effort ceiling.
 *
 * Opt-in turn triage uses compact conversation evidence. Abstentions retain the
 * judge classification; shadow runs after it returns, and suggest keeps its effort.
 *
 * Throws on any failure (no judge, no key, unparseable output, abort/timeout);
 * the caller falls back to a concrete level and continues the turn.
 */
import type { AgentTelemetryConfig } from "@oh-my-pi/pi-agent-core";
import { type ChoiceQuestion, Effort, judgeQuestions, type Model, renderQuestion } from "@oh-my-pi/pi-ai";
import type { InferenceSessionContext } from "@oh-my-pi/pi-ai";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import type { ModelRegistry } from "../config/model-registry";
import { decide, resolveFeatureConfig, scheduleShadow, type DecisionEntryContext } from "../decision";
import type { DecisionLogRecord } from "../decision/types";
import { turnTriagePolicy, TURN_TRIAGE_CLARIFY_HINT, type TurnTriageContext } from "../decision/turn-triage";
import questionFile from "../prompts/judge/auto-thinking.json" with { type: "json" };
import { clampAutoThinkingEffort } from "../thinking/levels";
import { preprocessTinyMessage } from "../tiny/message-preproc";
import { resolveUncertainEffort } from "./uncertain-effort";
import type { Settings } from "../config/settings";
import { type JudgmentUsage, resolveJudge, sharedJudgmentCache } from "../judgment";

import { cfgDecisionTurnTriageMode } from "../decision/settings";
import { cfgProvidersAutoThinkingMaxEffort } from "../session/settings";

type Level = "low" | "medium" | "high" | "xhigh" | "max";

const LEVEL_EFFORT: Record<Level, Effort> = {
	low: Effort.Low,
	medium: Effort.Medium,
	high: Effort.High,
	xhigh: Effort.XHigh,
	max: Effort.Max,
};

const QUESTIONS = judgeQuestions(questionFile);

/** Full effort ladders for one classification input kind, with and without `max`. */
interface QuestionSet {
	level: ChoiceQuestion<Exclude<Level, "max">>;
	/** Offers `max`; used only when the target model exposes that tier. */
	levelWithMax: ChoiceQuestion<Level>;
}

/**
 * Build the question set for one input kind. Only the instructions differ;
 * both kinds share the same effort levels.
 */
function buildQuestionSet(instructions: string): QuestionSet {
	const ladder: ChoiceQuestion<Level> = { ...QUESTIONS.level, instructions };
	const { max: _max, ...levels } = ladder.criteria;
	return {
		level: { ...renderQuestion(ladder, {}), criteria: levels },
		levelWithMax: renderQuestion(ladder, { withMax: true }),
	};
}

function isLevel(label: string): label is Level {
	return Object.hasOwn(LEVEL_EFFORT, label);
}

/** The native ladder question narrowed to the effort surface the target can use. */
function filterSupportedLevels(
	question: ChoiceQuestion<Level> | ChoiceQuestion<Exclude<Level, "max">>,
	model: Model,
): { question: ChoiceQuestion; levels: Level[] } {
	const supported = getSupportedEfforts(model);
	const criteria: ChoiceQuestion["criteria"] = {};
	const levels: Level[] = [];
	for (const [label, rubric] of Object.entries(question.criteria)) {
		if (!isLevel(label) || !supported.includes(LEVEL_EFFORT[label])) continue;
		criteria[label] = rubric;
		levels.push(label);
	}
	return { question: { ...question, criteria }, levels };
}

const REQUEST_QUESTIONS = buildQuestionSet(QUESTIONS.level.instructions);
const SOLUTION_SPACE_QUESTIONS = buildQuestionSet(QUESTIONS.solutionSpace.instructions);

/** The turn to classify. */
export interface DifficultyInput {
	/** The prompt text the agent is about to act on. */
	request: string;
	/**
	 * Delegator's description of how open-ended the subtask is (task `solutionSpace` field).
	 * When non-blank it replaces `request` as the sole classification input.
	 */
	solutionSpace?: string;
}

export interface ClassifyDifficultyDeps {
	settings: Settings;
	registry: ModelRegistry;
	model: Model;
	sessionId?: string;
	inferenceSession?: InferenceSessionContext | Promise<InferenceSessionContext>;
	signal?: AbortSignal;
	onUsage?: (usage: JudgmentUsage) => void;
	triage?: {
		context: TurnTriageContext;
		currentEffort?: Effort;
		entry: Omit<DecisionEntryContext, "settings" | "modelRegistry" | "signal">;
		onHint?: (hint: string) => void;
	};
	telemetry?: AgentTelemetryConfig;
}

/**
 * Highest effort this turn's classification may resolve to: the configured
 * ceiling, further limited by what the target model actually exposes. The
 * default keeps `auto` one tier below the top, so only an explicit
 * `ultrathink` reaches {@link Effort.Max}.
 */
function autoEffortCeiling(deps: ClassifyDifficultyDeps): Effort {
	if (cfgProvidersAutoThinkingMaxEffort.get(deps.settings) !== Effort.Max) return Effort.XHigh;
	return getSupportedEfforts(deps.model).includes(Effort.Max) ? Effort.Max : Effort.XHigh;
}

/**
 * Classify `input` and return a concrete effort clamped to `deps.model`,
 * or `undefined` when the model has no controllable effort surface or no
 * supported effort under the active ceiling (auto has nothing to pick — the
 * caller falls back to its provisional auto level).
 * A string is the request text. A {@link DifficultyInput} classifies
 * `solutionSpace` instead when that description is non-blank.
 * @throws when the backend cannot produce a usable classification.
 */
export async function classifyDifficulty(
	input: DifficultyInput | string,
	deps: ClassifyDifficultyDeps,
): Promise<Effort | undefined> {
	const requestText = typeof input === "string" ? input : input.request;
	const solutionSpace = typeof input === "string" ? undefined : input.solutionSpace?.trim() || undefined;
	const legacy = async () => {
		const questions = solutionSpace ? SOLUTION_SPACE_QUESTIONS : REQUEST_QUESTIONS;
		const ceiling = autoEffortCeiling(deps);
		const level = filterSupportedLevels(
			ceiling === Effort.Max ? questions.levelWithMax : questions.level,
			deps.model,
		);
		const [onlyLevel, ...otherLevels] = level.levels;
		if (onlyLevel !== undefined && otherLevels.length === 0 && onlyLevel !== "max") return LEVEL_EFFORT[onlyLevel];
		if (onlyLevel === undefined) return clampAutoThinkingEffort(deps.model, Effort.Low, Effort.XHigh);
		const judge = resolveJudge({
			settings: deps.settings,
			registry: deps.registry,
			sessionId: deps.sessionId,
			inferenceSession: deps.inferenceSession,
			purpose: "auto-thinking",
			onUsage: deps.onUsage,
			telemetry: deps.telemetry,
			cache: sharedJudgmentCache(),
		});
		const state: Record<string, string> = solutionSpace
			? { solution_space: preprocessTinyMessage(solutionSpace) }
			: { request: preprocessTinyMessage(requestText) };
		const options = { signal: deps.signal };
		const classified = await judge.withSystemOneCandidate(async candidate => {
			if (otherLevels.length === 0) return { effort: LEVEL_EFFORT[onlyLevel], ceiling };
			const result = await candidate.judge({ state, questions: { level: level.question } }, options);
			const selected = resolveUncertainEffort<Level>(result.answers.level, level.levels, result.confidenceKind);
			return selected === undefined ? undefined : { effort: LEVEL_EFFORT[selected], ceiling };
		}, options);
		if (classified === undefined) return undefined;
		// The successful branch's ceiling goes into the clamp itself: capping the
		// request alone is not enough, because a sparse ladder snaps an excluded
		// request back up.
		return clampAutoThinkingEffort(deps.model, classified.effort, classified.ceiling);
	};
	const triage = deps.triage;
	if (!triage || cfgDecisionTurnTriageMode.get(deps.settings) === "off") return legacy();
	const config = resolveFeatureConfig(deps.settings, "turnTriage");
	if (config.mode === "off" || config.backendId === "off") return legacy();
	const state = {
		...triage.context,
		request: preprocessTinyMessage(solutionSpace ?? requestText),
		supportedEfforts: getSupportedEfforts(deps.model),
		currentEffort: triage.currentEffort,
	};
	const entry = { ...triage.entry, settings: deps.settings, modelRegistry: deps.registry, signal: deps.signal };
	const policyInput = { state, model: deps.model, ceiling: autoEffortCeiling(deps) };
	if (config.mode === "shadow") {
		const effort = await legacy();
		// The legacy request owns the foreground. Schedule all shadow entry work,
		// including its deadline, after that boundary.
		scheduleShadow(async () => {
			const sink = entry.sink;
			await decide(turnTriagePolicy, policyInput, {
				...entry,
				sink: sink && {
					appendCustomEntry(type, data) {
						if (type === "decision") {
							const record = data as DecisionLogRecord;
							const proposed = record.proposed[0] === "clarify" ? triage.currentEffort : record.proposed[0];
							record.evidence.push(`legacy-effort:${effort ?? "none"}`);
							if (proposed !== undefined) record.evidence.push(`legacy-agreement:${proposed === effort}`);
						}
						return sink.appendCustomEntry(type, data);
					},
				},
			});
		});
		return effort;
	}
	let outcome;
	try {
		outcome = await decide(turnTriagePolicy, policyInput, entry);
	} catch {
		// A decision integration/backend failure never disables the incumbent.
		return legacy();
	}
	const selection = outcome.applied ?? outcome.proposed;
	if (selection === "clarify") {
		triage.onHint?.(TURN_TRIAGE_CLARIFY_HINT);
		return outcome.applied === "clarify" ? triage.currentEffort : legacy();
	}
	if (config.mode === "suggest" && selection !== undefined) {
		triage.onHint?.(`Consider ${selection} reasoning effort for this turn; this is a non-binding suggestion.`);
	}
	return outcome.applied !== undefined && outcome.applied !== "clarify" ? outcome.applied : legacy();
}
