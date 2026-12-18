import { describe, expect, it } from "bun:test";
import {
	consumeChoice,
	consumeNoul,
	consumeScore,
	deterministicTopK,
	isUncalibrated,
} from "@oh-my-pi/pi-coding-agent/decision/policy";
import { choiceQuestion, noulQuestion, scoreQuestion } from "./fixtures";

const question = choiceQuestion();

describe("consumeChoice", () => {
	it("returns the candidate id when no gate is declared", () => {
		const result = consumeChoice(
			{
				questionId: "pick",
				version: 1,
				abstained: false,
				answer: { kind: "choice", candidateId: "cand-b", confidenceKind: "none" },
			},
			question,
			{},
		);
		expect(result).toEqual({ ok: true, value: "cand-b" });
	});

	it("abstains when the question was never answered", () => {
		expect(consumeChoice(undefined, question, {})).toEqual({
			ok: false,
			reason: "missing-answer",
			code: "incomplete_answer_set",
		});
	});

	it("propagates the backend's own abstention reason", () => {
		expect(
			consumeChoice(
				{ questionId: "pick", version: 1, abstained: true, abstainReason: "unsupported-by-backend" },
				question,
				{},
			),
		).toEqual({ ok: false, reason: "unsupported-by-backend", code: "abstain_no_candidate" });
	});

	it("abstains rather than trusting a confidence-less answer under a confidence gate", () => {
		const result = consumeChoice(
			{
				questionId: "pick",
				version: 1,
				abstained: false,
				answer: { kind: "choice", candidateId: "cand-a", confidenceKind: "none" },
			},
			question,
			{ minConfidence: 0.5 },
		);
		expect(result).toEqual({ ok: false, reason: "below-threshold", code: "abstain_low_confidence" });
	});

	it("abstains below the confidence threshold and passes at it", () => {
		const answer = (confidence: number) =>
			consumeChoice(
				{
					questionId: "pick",
					version: 1,
					abstained: false,
					answer: {
						kind: "choice",
						candidateId: "cand-a",
						probabilities: { a: confidence, b: 1 - confidence },
						confidence,
						confidenceKind: "distribution",
					},
				},
				question,
				{ minConfidence: 0.6 },
			);
		expect(answer(0.59).ok).toBe(false);
		expect(answer(0.6)).toEqual({ ok: true, value: "cand-a" });
	});

	it("abstains when the top-two margin is too small", () => {
		const result = consumeChoice(
			{
				questionId: "pick",
				version: 1,
				abstained: false,
				answer: {
					kind: "choice",
					candidateId: "cand-a",
					probabilities: { a: 0.52, b: 0.48 },
					confidence: 0.52,
					confidenceKind: "distribution",
				},
			},
			question,
			{ minMargin: 0.1 },
		);
		expect(result).toEqual({ ok: false, reason: "below-threshold", code: "margin_too_small" });
	});

	it("abstains under a margin gate when no distribution exists", () => {
		const result = consumeChoice(
			{
				questionId: "pick",
				version: 1,
				abstained: false,
				answer: { kind: "choice", candidateId: "cand-a", confidence: 0.9, confidenceKind: "self-report" },
			},
			question,
			{ minMargin: 0.1 },
		);
		expect(result).toEqual({ ok: false, reason: "below-threshold", code: "probabilities_unreliable" });
	});

	it("refuses a candidate id that is not in the question", () => {
		const result = consumeChoice(
			{
				questionId: "pick",
				version: 1,
				abstained: false,
				answer: { kind: "choice", candidateId: "cand-zz", confidenceKind: "none" },
			},
			question,
			{},
		);
		expect(result).toEqual({ ok: false, reason: "validation-failed", code: "validation_failed" });
	});
	it("never uses self-reported confidence to pass a numeric gate", () => {
		expect(
			consumeChoice(
				{
					questionId: "pick",
					version: 1,
					abstained: false,
					answer: { kind: "choice", candidateId: "cand-a", confidence: 1, confidenceKind: "self-report" },
				},
				question,
				{ minConfidence: 0.5 },
			),
		).toEqual({
			ok: false,
			reason: "below-threshold",
			code: "abstain_low_confidence",
		});
	});
});

describe("consumeScore", () => {
	const scored = scoreQuestion();

	it("returns the level and gates on minScore", () => {
		const at = (score: number) =>
			consumeScore(
				{
					questionId: "level",
					version: 1,
					abstained: false,
					answer: { kind: "score", score, levelCount: 3, confidenceKind: "none" },
				},
				scored,
				{ minScore: 2 },
			);
		expect(at(2)).toEqual({ ok: true, value: 2 });
		expect(at(1)).toEqual({ ok: false, reason: "below-threshold", code: "below_threshold" });
	});

	it("rejects a level count that does not match the rubric", () => {
		const result = consumeScore(
			{
				questionId: "level",
				version: 1,
				abstained: false,
				answer: { kind: "score", score: 1, levelCount: 5, confidenceKind: "none" },
			},
			scored,
			{},
		);
		expect(result).toEqual({ ok: false, reason: "validation-failed", code: "validation_failed" });
	});
});

describe("consumeNoul", () => {
	const noul = noulQuestion();
	const answered = (value: number) => ({
		questionId: "keep",
		version: 1,
		abstained: false,
		answer: { kind: "noul" as const, noul: value, confidenceKind: "none" as const },
	});

	it("keeps at or above the keep threshold", () => {
		expect(consumeNoul(answered(0.7), noul, { keepNoul: 0.6 })).toEqual({
			ok: true,
			value: { noul: 0.7, keep: true, contradicting: false },
		});
		expect(consumeNoul(answered(0.5), noul, { keepNoul: 0.6 })).toEqual({
			ok: true,
			value: { noul: 0.5, keep: false, contradicting: false },
		});
	});

	it("flags a contradiction even when the keep threshold failed", () => {
		expect(consumeNoul(answered(0.45), noul, { keepNoul: 0.6, contraNoul: 0.4 })).toEqual({
			ok: true,
			value: { noul: 0.45, keep: false, contradicting: true },
		});
	});

	it("abstains when the pair has no keep threshold at all (uncalibrated)", () => {
		expect(consumeNoul(answered(0.9), noul, undefined)).toEqual({
			ok: false,
			reason: "below-threshold",
			code: "policy_gate",
		});
	});
});

describe("policy registry and thresholds", () => {
	it("marks an uncalibrated (feature, backend) pair", () => {
		expect(isUncalibrated("closedSet", "deterministic")).toBe(true);
		expect(isUncalibrated("closedSet", "typesafe")).toBe(false);
		expect(isUncalibrated("closedSet", "off")).toBe(false);
	});

	it("never returns nothing from the deterministic top-k", () => {
		expect(deterministicTopK(["a", "b", "c"], 2)).toEqual(["a", "b"]);
		expect(deterministicTopK(["a"], 5)).toEqual(["a"]);
		expect(deterministicTopK([], 3)).toEqual([]);
	});
});
