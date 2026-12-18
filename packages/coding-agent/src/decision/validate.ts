/**
 * Validation of received data (report §5.5).
 *
 * Mandatory despite the vendor's constrained-output promise: the rules below
 * are the only thing standing between a hallucinated label and a
 * `candidateId` (INVARIANT-I8).
 *
 * | Rule                                              | Action on violation |
 * |---------------------------------------------------|---------------------|
 * | an entry for every requested question             | that question abstains `missing-answer` |
 * | an id we did not ask for                          | drop it; never let it reach the policy |
 * | `answers[q].type` matches the requested kind      | abstain `validation-failed` |
 * | Choice label is exactly one sent label            | abstain `validation-failed` |
 * | probability keys ⊆ sent labels, values ∈ [0,1], Σ = 1 ± 0.02 | mark probabilities unreliable |
 * | Score ∈ [0, levels.length - 1]                    | abstain `validation-failed` |
 * | Noul ∈ [0,1]                                      | abstain `validation-failed` |
 * | any confidence on a Noul                          | drop it silently + log once |
 * | Choice/Score confidence ∈ [0,1]                   | treat as absent |
 * | Box coordinates/confidence satisfy the native contract | abstain `validation-failed` |
 * | `usage.*` numeric ≥ 0                             | absent ⇒ usage omitted, never fabricated |
 * | response `model` = configured `modelVersion`      | `validation-failed`, open the breaker |
 * | a required (non-optional) question had no answer  | whole decision abstains `incomplete-answer-set` |
 */

import { typeSafeModelMatches } from "@oh-my-pi/pi-ai/judgment/native";
import { logger } from "@oh-my-pi/pi-utils";
import {
	type ChoiceQuestion,
	type DecisionAnswer,
	type DecisionContent,
	type DecisionConfidenceKind,
	type DecisionError,
	type DecisionQuestion,
	type DecisionQuestionResult,
	type DecisionRequest,
	type DecisionResult,
	type DecisionUsage,
	type NoulQuestion,
	type ScoreQuestion,
} from "./types";

/** Tolerance on the probability sum (§5.5). */
export const PROBABILITY_SUM_TOLERANCE = 0.02;

const warnedOnce = new Set<string>();

function warnOnce(message: string): void {
	if (warnedOnce.has(message)) return;
	warnedOnce.add(message);
	logger.warn(message);
}

let strayNoulConfidenceDrops = 0;

/**
 * A Noul has no confidence (I9); a stray one is dropped, not honored. `null`
 * is how JSON backends spell "absent" and is not stray. Batched skills put
 * many Noul questions in every call, so only the first drop in a process warns;
 * the rest log at debug with the running count.
 */
function noteStrayNoulConfidence(answer: object, questionId: string): void {
	const confidence = "confidence" in answer ? answer.confidence : undefined;
	if (confidence === undefined || confidence === null) return;
	strayNoulConfidenceDrops++;
	if (strayNoulConfidenceDrops === 1) {
		logger.warn("decision: dropped stray confidence on a Noul answer (later drops log at debug)", { questionId });
		return;
	}
	logger.debug("decision: dropped stray confidence on a Noul answer", {
		questionId,
		count: strayNoulConfidenceDrops,
	});
}

export function __resetDecisionValidationWarningsForTesting(): void {
	warnedOnce.clear();
	strayNoulConfidenceDrops = 0;
}

export interface DecisionValidation {
	/** Per-question results after validation; abstentions replace bad answers. */
	results: Record<string, DecisionQuestionResult>;
	/** True when a required question ended without an answer. */
	incompleteAnswerSet: boolean;
	/** Question ids the response invented and we dropped. */
	unknownQuestionIds: string[];
	/** True when the response model did not match the pinned model version. */
	modelMismatch: boolean;
	/** Rule violations, for the log record. Templated, never model prose. */
	violations: string[];
}

/** Raw response envelopes are bounded before parsing can discard unknown fields. */
export function validateDecisionPayload(payload: unknown): DecisionError | undefined {
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
		return { kind: "malformed", code: "invalid-response", retryable: false };
	}
	const ancestors = new Set<object>();
	const withinDepth = (value: unknown, depth: number): boolean => {
		if (depth > 8) return false;
		if (!value || typeof value !== "object") return true;
		if (ancestors.has(value)) return false;
		ancestors.add(value);
		const valid = Object.values(value).every(child => withinDepth(child, depth + 1));
		ancestors.delete(value);
		return valid;
	};
	if (!withinDepth(payload, 0)) return { kind: "malformed", code: "response-too-deep", retryable: false };
	try {
		if (Buffer.byteLength(JSON.stringify(payload)) > 1024 * 1024) {
			return { kind: "malformed", code: "response-too-large", retryable: false };
		}
	} catch {
		return { kind: "malformed", code: "invalid-response", retryable: false };
	}
	return undefined;
}

function abstain(question: DecisionQuestion, reason: DecisionQuestionResult["abstainReason"]): DecisionQuestionResult {
	return { questionId: question.id, version: question.version, abstained: true, abstainReason: reason };
}

/**
 * Check a probability map against the sent labels.
 *
 * Returns the map when it is usable, or `undefined` when it is unreliable —
 * the answer survives, the distribution does not (so distribution-derived
 * confidence disappears with it).
 */
function checkProbabilities(
	probabilities: Record<string, number> | undefined,
	labels: readonly string[],
	violations: string[],
	questionId: string,
): Record<string, number> | undefined {
	if (probabilities === undefined) return undefined;
	let sum = 0;
	for (const [label, value] of Object.entries(probabilities)) {
		if (!labels.includes(label) || typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
			violations.push(`${questionId}: probabilities_unreliable`);
			return undefined;
		}
		sum += value;
	}
	if (Math.abs(sum - 1) > PROBABILITY_SUM_TOLERANCE) {
		violations.push(`${questionId}: probabilities_unreliable`);
		return undefined;
	}
	return probabilities;
}

function checkConfidence(confidence: unknown, violations: string[], questionId: string): number | undefined {
	if (confidence === undefined || confidence === null) return undefined;
	if (typeof confidence !== "number" || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
		violations.push(`${questionId}: confidence_out_of_range`);
		return undefined;
	}
	return confidence;
}

function checkBox(
	questionId: string,
	answer: { box?: unknown; confidence?: unknown; probabilities?: unknown },
	confidenceKind: DecisionConfidenceKind | undefined,
	violations: string[],
): Extract<DecisionAnswer, { kind: "box" }> | undefined {
	if (confidenceKind !== "native") {
		violations.push(`${questionId}: native_confidence_required`);
		return undefined;
	}
	if ("probabilities" in answer) {
		violations.push(`${questionId}: unexpected_probabilities`);
		return undefined;
	}
	if (!isPlainObject(answer.box)) {
		violations.push(`${questionId}: invalid_box`);
		return undefined;
	}
	const { top, bottom, left, right } = answer.box;
	if (
		typeof top !== "number" ||
		!Number.isFinite(top) ||
		top < 0 ||
		top > 1 ||
		typeof bottom !== "number" ||
		!Number.isFinite(bottom) ||
		bottom < 0 ||
		bottom > 1 ||
		typeof left !== "number" ||
		!Number.isFinite(left) ||
		left < 0 ||
		left > 1 ||
		typeof right !== "number" ||
		!Number.isFinite(right) ||
		right < 0 ||
		right > 1 ||
		top >= bottom ||
		left >= right
	) {
		violations.push(`${questionId}: invalid_box`);
		return undefined;
	}
	const confidence = checkConfidence(answer.confidence, violations, questionId);
	if (confidence === undefined) {
		if (answer.confidence === undefined || answer.confidence === null) {
			violations.push(`${questionId}: missing_confidence`);
		}
		return undefined;
	}
	return { kind: "box", box: { top, bottom, left, right }, confidence, confidenceKind: "native" };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function isJsonValue(value: unknown, depth = 0): boolean {
	if (value === null || typeof value === "string" || typeof value === "boolean") return true;
	if (typeof value === "number" && Number.isFinite(value)) return true;
	if (depth >= 64) return false;
	if (Array.isArray(value)) {
		for (const entry of value) if (!isJsonValue(entry, depth + 1)) return false;
		return true;
	}
	return isPlainObject(value) && Object.values(value).every(entry => isJsonValue(entry, depth + 1));
}

function isScoreLegend(value: unknown): value is Record<string, DecisionContent> {
	return (
		isPlainObject(value) &&
		Object.values(value).every(
			entry =>
				(entry === null || typeof entry === "string" || Array.isArray(entry) || isPlainObject(entry)) &&
				isJsonValue(entry),
		)
	);
}

/** Validate one already-typed answer against its question. */
export function validateAnswer(
	question: DecisionQuestion,
	answer: DecisionAnswer,
	violations: string[],
): DecisionAnswer | undefined {
	if (question.kind !== answer.kind) {
		violations.push(`${question.id}: kind_mismatch`);
		return undefined;
	}
	if (
		(answer.kind === "choice" || answer.kind === "score") &&
		answer.confidenceKind === "distribution" &&
		!answer.probabilities
	) {
		violations.push(`${question.id}: probabilities_unreliable`);
	}
	if (answer.kind === "choice" && question.kind === "choice") {
		const candidate = question.candidates.find(entry => entry.id === answer.candidateId);
		if (!candidate) {
			violations.push(`${question.id}: unknown_candidate`);
			return undefined;
		}
		const labels = question.candidates.map(entry => entry.label);
		const probabilities = checkProbabilities(answer.probabilities, labels, violations, question.id);
		const confidence = checkConfidence(answer.confidence, violations, question.id);
		return {
			...answer,
			probabilities,
			confidence:
				answer.confidenceKind === "self-report" || (answer.confidenceKind === "distribution" && probabilities)
					? confidence
					: undefined,
		};
	}
	if (answer.kind === "score" && question.kind === "score") {
		const levelCount = question.levels.length;
		// Fractional scores are legal: the vendor returns a probability-weighted
		// mean over the rubric levels, so 1.30 on a 4-level rubric is valid.
		if (
			typeof answer.score !== "number" ||
			!Number.isFinite(answer.score) ||
			answer.score < 0 ||
			answer.score > levelCount - 1
		) {
			violations.push(`${question.id}: score_out_of_range`);
			return undefined;
		}
		if (answer.legend !== undefined && !isScoreLegend(answer.legend)) {
			violations.push(`${question.id}: invalid_legend`);
			return undefined;
		}
		const labels = question.levels.map((_level, index) => String(index));
		const probabilities = checkProbabilities(answer.probabilities, labels, violations, question.id);
		const confidence = checkConfidence(answer.confidence, violations, question.id);
		return {
			...answer,
			levelCount,
			probabilities,
			confidence:
				answer.confidenceKind === "self-report" || (answer.confidenceKind === "distribution" && probabilities)
					? confidence
					: undefined,
		};
	}
	if (answer.kind === "box") return checkBox(question.id, answer, answer.confidenceKind, violations);
	if (answer.kind === "noul") {
		if (typeof answer.noul !== "number" || !Number.isFinite(answer.noul) || answer.noul < 0 || answer.noul > 1) {
			violations.push(`${question.id}: noul_out_of_range`);
			return undefined;
		}
		noteStrayNoulConfidence(answer, question.id);
		return { kind: "noul", noul: answer.noul, confidenceKind: "none" };
	}
	violations.push(`${question.id}: kind_mismatch`);
	return undefined;
}

/** Usage is reported only when every present field is a non-negative number. */
export function validateUsage(usage: DecisionUsage | undefined, violations: string[]): DecisionUsage | undefined {
	if (!usage) {
		warnOnce("decision: usage omitted");
		return undefined;
	}
	for (const [field, value] of Object.entries(usage)) {
		if (value === undefined) continue;
		if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
			violations.push(`usage_omitted:${field}`);
			return undefined;
		}
	}
	return usage;
}

/**
 * Validate a backend result against the request that produced it.
 *
 * The returned `results` map always has exactly one entry per requested
 * question, so a policy can never index into a hole.
 */
export function validateDecisionResult(
	result: DecisionResult,
	req: DecisionRequest,
	expectedModelVersion?: string,
): DecisionValidation {
	const violations: string[] = [];
	const results: Record<string, DecisionQuestionResult> = {};
	const requested = new Set(req.questions.map(question => question.id));
	const unknownQuestionIds = Object.keys(result.results).filter(id => !requested.has(id));
	for (const id of unknownQuestionIds) violations.push(`${id}: unknown_question_id`);

	const modelMismatch =
		expectedModelVersion !== undefined &&
		(result.provenance.backend === "typesafe"
			? !typeSafeModelMatches(expectedModelVersion, result.provenance.modelVersion)
			: result.provenance.modelVersion !== expectedModelVersion);
	if (modelMismatch) {
		violations.push(`model_mismatch:${result.provenance.modelVersion}`);
	}

	let incompleteAnswerSet = false;
	for (const question of req.questions) {
		const received = result.results[question.id];
		if (!received) {
			results[question.id] = abstain(question, "missing-answer");
			if (!question.optional) incompleteAnswerSet = true;
			continue;
		}
		if (received.abstained || !received.answer) {
			results[question.id] = {
				...received,
				abstained: true,
				abstainReason: received.abstainReason ?? "missing-answer",
			};
			if (!question.optional) incompleteAnswerSet = true;
			continue;
		}
		if (modelMismatch) {
			results[question.id] = abstain(question, "validation-failed");
			continue;
		}
		if (received.answer.kind === "box" && result.provenance.backend !== "typesafe") {
			violations.push(`${question.id}: native_provenance_required`);
			results[question.id] = abstain(question, "validation-failed");
			if (!question.optional) incompleteAnswerSet = true;
			continue;
		}
		const answer = validateAnswer(question, received.answer, violations);
		if (!answer) {
			results[question.id] = abstain(question, "validation-failed");
			if (!question.optional) incompleteAnswerSet = true;
			continue;
		}
		results[question.id] = { questionId: question.id, version: question.version, answer, abstained: false };
	}
	return { results, incompleteAnswerSet, unknownQuestionIds, modelMismatch, violations };
}

// ═══════════════════════════════════════════════════════════════════════════
// Wire parsing
// ═══════════════════════════════════════════════════════════════════════════

/**
 * One raw wire answer: `{type, answer|label|score|noul, probabilities?,
 * confidence?}` keyed by our question name.
 */
interface RawAnswer {
	type?: unknown;
	/** The vendor's Choice field. `answer`/`label` are tolerated aliases. */
	choice?: unknown;
	answer?: unknown;
	label?: unknown;
	score?: unknown;
	noul?: unknown;
	box?: unknown;
	legend?: unknown;
	probabilities?: unknown;
	confidence?: unknown;
}

const WIRE_KIND: Record<string, DecisionQuestion["kind"]> = {
	choice: "choice",
	score: "score",
	noul: "noul",
	box: "box",
};

function numberProbabilities(value: unknown): Record<string, number> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const out: Record<string, number> = {};
	for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
		if (typeof entry !== "number") return undefined;
		out[key] = entry;
	}
	return out;
}

/**
 * How a backend's confidence numbers must be interpreted.
 *
 * `distribution` keeps a returned probability map; `self-report` forbids one
 * (a baseline's number is not a distribution and must never be promoted to
 * one); `none` discards both. `native` permits Box confidence while retaining
 * the usual per-answer distribution interpretation for Choice and Score.
 */
export interface WireParseOptions {
	confidenceKind?: DecisionConfidenceKind;
}

function confidenceFrom(
	raw: RawAnswer,
	options: WireParseOptions,
): { probabilities?: Record<string, number>; confidence?: number; confidenceKind: DecisionConfidenceKind } {
	const declared = options.confidenceKind;
	if (declared === "none") return { confidenceKind: "none" };
	const confidence = typeof raw.confidence === "number" ? raw.confidence : undefined;
	if (declared === "self-report") {
		// A self-reporting backend may not publish a distribution.
		return { confidence, confidenceKind: "self-report" };
	}
	const probabilities = numberProbabilities(raw.probabilities);
	if (probabilities) return { probabilities, confidence, confidenceKind: "distribution" };
	return { confidence, confidenceKind: confidence !== undefined ? "self-report" : "none" };
}

function parseChoice(
	question: ChoiceQuestion,
	raw: RawAnswer,
	violations: string[],
	options: WireParseOptions,
): DecisionAnswer | undefined {
	const label =
		typeof raw.choice === "string"
			? raw.choice
			: typeof raw.answer === "string"
				? raw.answer
				: typeof raw.label === "string"
					? raw.label
					: undefined;
	if (label === undefined) {
		violations.push(`${question.id}: missing_label`);
		return undefined;
	}
	// Exact member of the sent set — never a fuzzy or renamed match (I8).
	const candidate = question.candidates.find(entry => entry.label === label);
	if (!candidate) {
		violations.push(`${question.id}: unsent_label`);
		return undefined;
	}
	return { kind: "choice", candidateId: candidate.id, ...confidenceFrom(raw, options) };
}

function parseScore(
	question: ScoreQuestion,
	raw: RawAnswer,
	violations: string[],
	options: WireParseOptions,
): DecisionAnswer | undefined {
	const value = typeof raw.score === "number" ? raw.score : typeof raw.answer === "number" ? raw.answer : undefined;
	if (value === undefined) {
		violations.push(`${question.id}: missing_score`);
		return undefined;
	}
	const legend = raw.legend;
	if (legend !== undefined && !isScoreLegend(legend)) {
		violations.push(`${question.id}: invalid_legend`);
		return undefined;
	}
	return {
		kind: "score",
		score: value,
		levelCount: question.levels.length,
		...(legend === undefined ? {} : { legend }),
		...confidenceFrom(raw, options),
	};
}

function parseNoul(question: NoulQuestion, raw: RawAnswer, violations: string[]): DecisionAnswer | undefined {
	noteStrayNoulConfidence(raw, question.id);
	const value = typeof raw.noul === "number" ? raw.noul : typeof raw.answer === "number" ? raw.answer : undefined;
	if (value === undefined) {
		violations.push(`${question.id}: missing_noul`);
		return undefined;
	}
	return { kind: "noul", noul: value, confidenceKind: "none" };
}

export interface WireParse {
	results: Record<string, DecisionQuestionResult>;
	violations: string[];
	unknownQuestionIds: string[];
}

/**
 * Turn a raw wire `questions` object into typed per-question results.
 *
 * Shared by every backend so label → `candidateId` resolution exists exactly
 * once: a second parser would be a second chance to accept a label we never
 * sent. Answers are typed here and *validated* by `validateDecisionResult`;
 * this function never widens a range or invents a confidence.
 */
export function parseWireAnswers(raw: unknown, req: DecisionRequest, options: WireParseOptions = {}): WireParse {
	const violations: string[] = [];
	const results: Record<string, DecisionQuestionResult> = {};
	const envelope = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	// Accepts either the bare answers map or the full response envelope
	// (`{model, answers, usage}`), so a backend never has to reshape it first.
	const nested = envelope.answers ?? envelope.questions;
	const answers = nested && typeof nested === "object" ? (nested as Record<string, unknown>) : envelope;
	const requested = new Set(req.questions.map(question => question.id));
	const unknownQuestionIds = Object.keys(answers).filter(id => !requested.has(id));
	for (const id of unknownQuestionIds) violations.push(`${id}: unknown_question_id`);

	for (const question of req.questions) {
		const rawAnswer = answers[question.id];
		if (!rawAnswer || typeof rawAnswer !== "object") {
			results[question.id] = abstain(question, "missing-answer");
			continue;
		}
		const entry = rawAnswer as RawAnswer;
		const declared = typeof entry.type === "string" ? WIRE_KIND[entry.type] : undefined;
		if (declared !== question.kind) {
			violations.push(`${question.id}: kind_mismatch`);
			results[question.id] = abstain(question, "validation-failed");
			continue;
		}
		const answer =
			question.kind === "choice"
				? parseChoice(question, entry, violations, options)
				: question.kind === "score"
					? parseScore(question, entry, violations, options)
					: question.kind === "box"
						? checkBox(question.id, entry, options.confidenceKind, violations)
						: parseNoul(question, entry, violations);
		results[question.id] = answer
			? { questionId: question.id, version: question.version, answer, abstained: false }
			: abstain(question, "validation-failed");
	}
	return { results, violations, unknownQuestionIds };
}
