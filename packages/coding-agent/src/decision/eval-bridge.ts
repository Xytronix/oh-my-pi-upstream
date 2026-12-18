import type { BoxEdges } from "@oh-my-pi/pi-ai";
import { stableStringifyJson } from "@oh-my-pi/pi-utils";
import {
	type EvalJudgmentAssets,
	isEvalJudgmentAssets,
	isJudgmentContent,
	isJudgmentHeaders,
} from "../eval/judgment-input";
import type { ToolSession } from "../tools";
import {
	DECISION_POLICY_VERSION,
	decide as runDecision,
	deterministicTopK,
	decisionReasonForAbstain,
	thresholdsFor,
	MAX_SCORE_LEVELS,
	MIN_SCORE_LEVELS,
	type DecisionAbstainReason,
	type DecisionBackend,
	type DecisionCallContext,
	type DecisionEntryContext,
	type DecisionCandidate,
	type DecisionConfidenceKind,
	type DecisionContent,
	type DecisionOutcome,
	type DecisionPolicy,
	type DecisionProvenance,
	type DecisionQuestion,
	type DecisionReasonCode,
	type DecisionResult,
	type DecisionState,
	type NoulQuestion,
} from "./index";
import { consumeChoice, consumeNoul, consumeScore } from "./policy";
import { cfgDecisionEvalEnabled, cfgDecisionToolEnabled } from "./settings";

export const EVAL_DECISION_BRIDGE_NAME = "__decision__";
export const EVAL_RANK_BRIDGE_NAME = "__decision_rank__";
export const EVAL_KEEP_NOUL_THRESHOLD = 0.5;
export const EVAL_CONTRADICTION_NOUL_THRESHOLD = 0.5;

export type EvalDecisionKind = "choice" | "score" | "noul" | "box";
export type EvalDecisionOption = string | { id?: string; label?: string; text?: DecisionContent };

export interface EvalDecisionOptions {
	state: DecisionState["payload"];
	kind: EvalDecisionKind;
	instructions: DecisionContent;
	criteria?: { true: DecisionContent; false: DecisionContent };
	levels?: DecisionContent[];
	assets?: EvalJudgmentAssets;
	headers?: Record<string, string>;
	deadlineMs?: number;
}

export interface EvalDecisionResult {
	choice?: string;
	score?: number;
	noul?: number;
	box?: BoxEdges;
	legend?: Record<string, DecisionContent>;
	probabilities?: Record<string, number>;
	confidence?: number;
	confidenceKind?: DecisionConfidenceKind;
	abstained: boolean;
	abstainReason?: DecisionAbstainReason;
	reason: DecisionReasonCode;
	provenance?: DecisionProvenance;
}

export interface EvalRankOptions {
	query: string;
	instructions?: string;
	top_k?: number;
	deadlineMs?: number;
}

export interface EvalRankItem<T> {
	id: string;
	item: T;
	noul?: number;
	keep: boolean;
	abstained: boolean;
	abstainReason?: DecisionAbstainReason;
}

export interface EvalRankResult<T> {
	items: EvalRankItem<T>[];
	kept: EvalRankItem<T>[];
	contradicting: EvalRankItem<T>[];
	fallbackUsed: boolean;
	abstained: boolean;
	abstainReason?: DecisionAbstainReason;
	reason: DecisionReasonCode;
	provenance?: DecisionProvenance;
}

export interface EvalDecisionBridgeOptions {
	session: ToolSession;
	signal?: AbortSignal;
	backend?: DecisionBackend;
	context?: Partial<DecisionCallContext>;
	/** The independently gated surface using the shared manual decision path. */
	surface?: "eval" | "tool";
}

interface ManualInput {
	state: DecisionState;
	questions: DecisionQuestion[];
}

function digest(value: unknown): string {
	return new Bun.CryptoHasher("sha256").update(stableStringifyJson(value)).digest("hex");
}

function buildState(payload: DecisionState["payload"]): DecisionState {
	const serialized = stableStringifyJson(payload);
	const snapshotId = digest(payload);
	return {
		snapshotId,
		workspaceId: "eval",
		permissionScopeId: "eval",
		redactedFields: [],
		bytes: Buffer.byteLength(serialized),
		tier: 3,
		payload,
	};
}

function candidatesFrom(options: readonly EvalDecisionOption[]): DecisionCandidate[] | undefined {
	const candidates: DecisionCandidate[] = [];
	const ids = new Set<string>();
	const labels = new Set<string>();
	for (const [index, option] of options.entries()) {
		const id = typeof option === "string" ? String(index) : (option.id ?? String(index));
		const label = typeof option === "string" ? String(index) : (option.label ?? id);
		if (ids.has(id) || labels.has(label)) return undefined;
		ids.add(id);
		labels.add(label);
		candidates.push({
			id,
			label,
			text: typeof option === "string" ? option : option.text !== undefined ? option.text : (option.label ?? id),
		});
	}
	return candidates;
}

function abstained(
	reason: DecisionAbstainReason,
	code: DecisionReasonCode,
	provenance?: DecisionProvenance,
): EvalDecisionResult {
	return { abstained: true, abstainReason: reason, reason: code, ...(provenance ? { provenance } : {}) };
}

function terminalAbstainReason(reason: DecisionReasonCode): DecisionAbstainReason {
	return reason === "stale_snapshot" ? "stale-snapshot" : "cancelled";
}

function resultForQuestion(result: DecisionResult, question: DecisionQuestion): EvalDecisionResult {
	const questionResult = result.results[question.id];
	if (question.kind === "box") {
		if (!questionResult) return abstained("missing-answer", "incomplete_answer_set", result.provenance);
		if (questionResult.abstained || !questionResult.answer) {
			const reason = questionResult.abstainReason ?? "missing-answer";
			return abstained(reason, decisionReasonForAbstain(reason), result.provenance);
		}
		const answer = questionResult.answer;
		if (answer.kind !== "box" || answer.confidenceKind !== "native") {
			return abstained("validation-failed", "validation_failed", result.provenance);
		}
		return {
			box: answer.box,
			confidence: answer.confidence,
			confidenceKind: answer.confidenceKind,
			abstained: false,
			reason: "applied",
			provenance: result.provenance,
		};
	}
	const thresholds = thresholdsFor("manual", result.provenance.backend);
	if (question.kind === "choice") {
		const consumed = consumeChoice(questionResult, question, thresholds);
		if (!consumed.ok) return abstained(consumed.reason, consumed.code, result.provenance);
		const answer = questionResult?.answer;
		if (!answer || answer.kind !== "choice")
			return abstained("validation-failed", "validation_failed", result.provenance);
		return {
			choice: consumed.value,
			probabilities: answer.probabilities,
			confidence: answer.confidence,
			abstained: false,
			reason: "applied",
			provenance: result.provenance,
		};
	}
	if (question.kind === "score") {
		const consumed = consumeScore(questionResult, question, thresholds);
		if (!consumed.ok) return abstained(consumed.reason, consumed.code, result.provenance);
		const answer = questionResult?.answer;
		if (!answer || answer.kind !== "score")
			return abstained("validation-failed", "validation_failed", result.provenance);
		return {
			score: consumed.value,
			...(answer.legend !== undefined ? { legend: answer.legend } : {}),
			probabilities: answer.probabilities,
			confidence: answer.confidence,
			abstained: false,
			reason: "applied",
			provenance: result.provenance,
		};
	}
	const consumed = consumeNoul(questionResult, question, thresholds);
	if (!consumed.ok) return abstained(consumed.reason, consumed.code, result.provenance);
	return { noul: consumed.value.noul, abstained: false, reason: "applied", provenance: result.provenance };
}

const manualPolicy: DecisionPolicy<ManualInput, EvalDecisionResult> = {
	feature: "manual",
	policyVersion: DECISION_POLICY_VERSION,
	authority: "recommend",
	thresholds: {
		deterministic: { keepNoul: EVAL_KEEP_NOUL_THRESHOLD, contraNoul: EVAL_CONTRADICTION_NOUL_THRESHOLD },
		completion: { keepNoul: EVAL_KEEP_NOUL_THRESHOLD, contraNoul: EVAL_CONTRADICTION_NOUL_THRESHOLD },
		typesafe: { keepNoul: EVAL_KEEP_NOUL_THRESHOLD, contraNoul: EVAL_CONTRADICTION_NOUL_THRESHOLD },
	},
	buildState: input => input.state,
	buildQuestions: input => input.questions,
	decide: (result, input) => {
		const question = input.questions[0];
		if (!question) return { proposed: abstained("catalogue-empty", "catalogue_empty"), reason: "catalogue_empty" };
		const value = resultForQuestion(result, question);
		return { applied: value, proposed: value, reason: value.reason, result };
	},
	fallback: (_input, reason) => {
		const value = abstained(reason, decisionReasonForAbstain(reason));
		return { applied: value, proposed: value, reason: value.reason };
	},
};

function entryOptions(
	bridge: EvalDecisionBridgeOptions,
	deadlineMs?: number,
	options?: Pick<EvalDecisionOptions, "assets" | "headers">,
): DecisionEntryContext {
	const directContext = bridge.context;
	const sessionContext = bridge.session.getDecisionCallContext?.();
	const context = directContext ?? sessionContext;
	return {
		settings: bridge.session.settings,
		sessionId: bridge.session.getSessionId?.() ?? "eval",
		inferenceSession:
			bridge.session.getInferenceSessionContext?.() ?? bridge.session.sessionManager?.getInferenceSessionContext?.(),
		signal: bridge.signal,
		generation: context?.generation ?? 0,
		sequence: context?.sequence ?? 0,
		agentKind: context?.agentKind ?? ((bridge.session.taskDepth ?? 0) > 0 ? "sub" : "main"),
		isAdvisorSession: context?.isAdvisorSession ?? false,
		depth: directContext ? (directContext.depth ?? 0) + 1 : (sessionContext?.depth ?? 0),
		decisionDepth: context?.decisionDepth,
		modelRegistry: bridge.session.modelRegistry,
		backend: bridge.backend,
		deadlineMs,
		assets: options?.assets,
		headers: options?.headers,
	};
}

export async function evalDecide(
	question: string,
	options: readonly EvalDecisionOption[],
	config: EvalDecisionOptions,
	bridge: EvalDecisionBridgeOptions,
): Promise<EvalDecisionResult> {
	const enabled =
		bridge.surface === "tool"
			? cfgDecisionToolEnabled.get(bridge.session.settings)
			: cfgDecisionEvalEnabled.get(bridge.session.settings);
	if (enabled !== true) return abstained("disabled", "disabled");
	if (config.kind === "box" && options.length > 0) return abstained("validation-failed", "validation_failed");
	const candidates = candidatesFrom(options);
	if (!candidates) return abstained("validation-failed", "validation_failed");
	if (config.kind === "choice" && candidates.length === 0) return abstained("catalogue-empty", "catalogue_empty");
	const instructions =
		typeof config.instructions === "string"
			? `${config.instructions}\nQuestion: ${question}`
			: { instructions: config.instructions, question };
	let decisionQuestion: DecisionQuestion;
	if (config.kind === "choice") {
		decisionQuestion = { id: "manual", version: 1, kind: "choice", candidates, instructions, cacheable: false };
	} else if (config.kind === "score") {
		const levels =
			config.levels ??
			options.map((option, index) => {
				if (typeof option === "string") return option;
				if (option.text !== undefined && typeof option.text !== "string") return option.text;
				if (option.label !== undefined) return option.label;
				return option.text !== undefined ? option.text : (option.id ?? String(index));
			});
		if (levels.length < MIN_SCORE_LEVELS) return abstained("validation-failed", "validation_failed");
		if (levels.length > MAX_SCORE_LEVELS) return abstained("catalogue-too-large", "catalogue_too_large");
		decisionQuestion = {
			id: "manual",
			version: 1,
			kind: "score",
			levels,
			instructions,
			cacheable: false,
		};
	} else if (config.kind === "box") {
		if (config.criteria !== undefined || config.levels !== undefined) {
			return abstained("validation-failed", "validation_failed");
		}
		decisionQuestion = { id: "manual", version: 1, kind: "box", instructions, cacheable: false };
	} else {
		decisionQuestion = {
			id: "manual",
			version: 1,
			kind: "noul",
			...(config.criteria !== undefined ? { criteria: config.criteria } : {}),
			instructions,
			cacheable: false,
		};
	}
	const input = { state: buildState(config.state), questions: [decisionQuestion] };
	const outcome = await runDecision(manualPolicy, input, entryOptions(bridge, config.deadlineMs, config));
	return outcome.applied ?? outcome.proposed ?? abstained(terminalAbstainReason(outcome.reason), outcome.reason);
}

interface RankPolicyOutput<T> {
	value: EvalRankResult<T>;
}

function rankPolicy<T>(items: readonly T[]): DecisionPolicy<ManualInput, RankPolicyOutput<T>> {
	return {
		...manualPolicy,
		decide: (result, input): DecisionOutcome<RankPolicyOutput<T>> => {
			const rows: EvalRankItem<T>[] = [];
			const kept: EvalRankItem<T>[] = [];
			const contradictions: EvalRankItem<T>[] = [];
			for (const [index, item] of items.entries()) {
				const relevanceQuestion = input.questions[index * 2];
				let row: EvalRankItem<T>;
				if (!relevanceQuestion || relevanceQuestion.kind !== "noul") {
					row = {
						id: String(index),
						item,
						keep: false,
						abstained: true,
						abstainReason: "missing-answer",
					};
				} else {
					const relevance = resultForQuestion(result, relevanceQuestion);
					row = {
						id: String(index),
						item,
						noul: relevance.noul,
						keep: (relevance.noul ?? 0) >= EVAL_KEEP_NOUL_THRESHOLD,
						abstained: relevance.abstained,
						abstainReason: relevance.abstainReason,
					};
				}
				rows.push(row);
				if (row.keep) kept.push(row);

				const contradictionQuestion = input.questions[index * 2 + 1];
				if (!contradictionQuestion || contradictionQuestion.kind !== "noul") continue;
				const contradiction = resultForQuestion(result, contradictionQuestion);
				if ((contradiction.noul ?? 0) < EVAL_CONTRADICTION_NOUL_THRESHOLD) continue;
				contradictions.push({
					id: String(index),
					item,
					noul: contradiction.noul,
					keep: false,
					abstained: contradiction.abstained,
					abstainReason: contradiction.abstainReason,
				});
			}
			const value: EvalRankResult<T> = {
				items: rows,
				kept,
				contradicting: contradictions,
				fallbackUsed: false,
				abstained: rows.every(row => row.abstained),
				reason: "applied",
				provenance: result.provenance,
			};
			return { applied: { value }, proposed: { value }, reason: "applied", result };
		},
		fallback: (_input, reason) => {
			const reasonCode = decisionReasonForAbstain(reason);
			return {
				applied: {
					value: {
						items: [],
						kept: [],
						contradicting: [],
						fallbackUsed: false,
						abstained: true,
						abstainReason: reason,
						reason: reasonCode,
					},
				},
				reason: reasonCode,
			};
		},
	};
}

export async function evalRank<T>(
	items: readonly T[],
	config: EvalRankOptions,
	bridge: EvalDecisionBridgeOptions,
): Promise<EvalRankResult<T>> {
	const requestedTopK = Math.max(1, Math.trunc(config.top_k ?? 5));
	if (cfgDecisionEvalEnabled.get(bridge.session.settings) !== true) {
		const rows = items.map((item, index) => ({
			id: String(index),
			item,
			keep: index < Math.min(5, items.length),
			abstained: true,
			abstainReason: "disabled" as const,
		}));
		return {
			items: rows,
			kept: rows.slice(0, 5),
			contradicting: [],
			fallbackUsed: true,
			abstained: true,
			abstainReason: "disabled",
			reason: "disabled",
		};
	}

	const instructionPrefix = config.instructions ? `${config.instructions}\n` : "";
	const questions: NoulQuestion[] = [];
	for (let index = 0; index < items.length; index++) {
		questions.push(
			{
				id: `relevance:${index}`,
				version: 1,
				kind: "noul",
				cacheable: false,
				instructions: `${instructionPrefix}Does item ${index} materially answer or constrain this query: ${config.query}`,
				criteria: { true: "Materially relevant to the query.", false: "Irrelevant or only incidental." },
			},
			{
				id: `contradiction:${index}`,
				version: 1,
				kind: "noul",
				cacheable: false,
				instructions: `${instructionPrefix}Does item ${index} contradict the query or working hypothesis: ${config.query}`,
				criteria: {
					true: "States something incompatible with the query or hypothesis.",
					false: "Consistent with, or silent about, it.",
				},
			},
		);
	}

	const input: ManualInput = { state: buildState({ query: config.query, items }), questions };
	const outcome = await runDecision(rankPolicy(items), input, entryOptions(bridge, config.deadlineMs));
	const value = outcome.applied?.value ??
		outcome.proposed?.value ?? {
			items: [],
			kept: [],
			contradicting: [],
			fallbackUsed: false,
			abstained: true,
			abstainReason: terminalAbstainReason(outcome.reason),
			reason: outcome.reason,
		};
	if (value.kept.length > 0) {
		value.kept = value.kept.slice(0, requestedTopK);
		return value;
	}
	if (value.items.length === 0 && items.length > 0) {
		value.items = items.map((item, index) => ({
			id: String(index),
			item,
			keep: false,
			abstained: true,
			abstainReason: value.abstainReason,
		}));
	}
	value.kept = deterministicTopK(items, 5).map((item, index) => {
		const scored = value.items[index];
		return scored
			? { ...scored, keep: true }
			: {
					id: String(index),
					item,
					keep: true,
					abstained: value.abstained,
					abstainReason: value.abstainReason,
				};
	});
	value.fallbackUsed = true;
	return value;
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function parseDecisionConfig(config: Record<string, unknown>): EvalDecisionOptions | undefined {
	const { state, kind, instructions, criteria, levels, assets, headers, deadlineMs } = config;
	if (state === null || !isJudgmentContent(state)) return undefined;
	if (kind !== "choice" && kind !== "score" && kind !== "noul" && kind !== "box") return undefined;
	if (!isJudgmentContent(instructions)) return undefined;
	let parsedCriteria: EvalDecisionOptions["criteria"];
	if (criteria !== undefined) {
		const criteriaRecord = record(criteria);
		if (!criteriaRecord || Object.keys(criteriaRecord).some(side => side !== "true" && side !== "false")) {
			return undefined;
		}
		const trueCriterion = criteriaRecord.true;
		const falseCriterion = criteriaRecord.false;
		if (!isJudgmentContent(trueCriterion) || !isJudgmentContent(falseCriterion)) return undefined;
		parsedCriteria = { true: trueCriterion, false: falseCriterion };
	}
	if (levels !== undefined && (!Array.isArray(levels) || !levels.every(isJudgmentContent))) return undefined;
	if (kind === "box" && (criteria !== undefined || levels !== undefined)) return undefined;
	if (assets !== undefined && !isEvalJudgmentAssets(assets)) return undefined;
	if (headers !== undefined && !isJudgmentHeaders(headers)) return undefined;
	if (
		deadlineMs !== undefined &&
		(typeof deadlineMs !== "number" || !Number.isFinite(deadlineMs) || deadlineMs <= 0)
	) {
		return undefined;
	}
	return {
		state,
		kind,
		instructions,
		criteria: parsedCriteria,
		levels,
		assets,
		headers,
		deadlineMs,
	};
}

function parseRankConfig(config: Record<string, unknown>): EvalRankOptions | undefined {
	const { query, instructions, top_k, deadlineMs } = config;
	if (typeof query !== "string" || query.length === 0) return undefined;
	if (instructions !== undefined && typeof instructions !== "string") return undefined;
	if (top_k !== undefined && (typeof top_k !== "number" || !Number.isInteger(top_k) || top_k < 0)) return undefined;
	if (
		deadlineMs !== undefined &&
		(typeof deadlineMs !== "number" || !Number.isFinite(deadlineMs) || deadlineMs <= 0)
	) {
		return undefined;
	}
	return { query, instructions, top_k, deadlineMs };
}

export async function runEvalDecision(args: unknown, bridge: EvalDecisionBridgeOptions): Promise<EvalDecisionResult> {
	const input = record(args);
	const rawConfig = record(input?.config);
	const config = rawConfig ? parseDecisionConfig(rawConfig) : undefined;
	if (typeof input?.question !== "string" || !Array.isArray(input.options) || !config) {
		return abstained("validation-failed", "validation_failed");
	}
	const options: EvalDecisionOption[] = [];
	for (const option of input.options) {
		if (typeof option === "string") {
			options.push(option);
			continue;
		}
		const candidate = record(option);
		if (!candidate) return abstained("validation-failed", "validation_failed");
		const { id, label, text } = candidate;
		const parsedText = text === undefined || isJudgmentContent(text) ? text : undefined;
		if (
			(id !== undefined && typeof id !== "string") ||
			(label !== undefined && typeof label !== "string") ||
			(text !== undefined && parsedText === undefined)
		)
			return abstained("validation-failed", "validation_failed");
		options.push({ id, label, text: parsedText });
	}
	return evalDecide(input.question, options, config, bridge);
}

export async function runEvalRank(args: unknown, bridge: EvalDecisionBridgeOptions): Promise<EvalRankResult<unknown>> {
	const input = record(args);
	const rawConfig = record(input?.config);
	const config = rawConfig ? parseRankConfig(rawConfig) : undefined;
	if (!Array.isArray(input?.items) || !config) {
		return {
			items: [],
			kept: [],
			contradicting: [],
			fallbackUsed: true,
			abstained: true,
			abstainReason: "validation-failed",
			reason: "validation_failed",
		};
	}
	return evalRank(input.items, config, bridge);
}
