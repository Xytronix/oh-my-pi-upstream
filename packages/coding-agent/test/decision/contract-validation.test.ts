import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { logger } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import { createCompletionBackend } from "../../src/decision/completion-backend";
import { toLogScore } from "../../src/decision/log";
import type { BoxQuestion, DecisionRequest } from "../../src/decision/types";
import {
	__resetDecisionValidationWarningsForTesting,
	parseWireAnswers,
	validateDecisionResult,
	validateDecisionPayload,
	validateUsage,
} from "@oh-my-pi/pi-coding-agent/decision/validate";
import { context } from "./backend-fixtures";
import { choiceQuestion, noulQuestion, scoreQuestion, testRequest, testResult } from "./fixtures";

const boxQuestion: BoxQuestion = {
	kind: "box",
	id: "region",
	version: 1,
	instructions: { target: "Locate the private target in the image" },
	cacheable: false,
};

afterEach(() => {
	__resetDecisionValidationWarningsForTesting();
});

describe("decision contract validation (report §5.5)", () => {
	it("abstains missing-answer for a question the response skipped", () => {
		const req = testRequest();
		const validation = validateDecisionResult(testResult({}), req);
		expect(validation.results.pick).toEqual({
			questionId: "pick",
			version: 1,
			abstained: true,
			abstainReason: "missing-answer",
		});
		expect(validation.incompleteAnswerSet).toBe(true);
	});

	it("does not mark an optional question as an incomplete answer set", () => {
		const req = testRequest({ questions: [choiceQuestion({ optional: true })] });
		const validation = validateDecisionResult(testResult({}), req);
		expect(validation.results.pick.abstained).toBe(true);
		expect(validation.incompleteAnswerSet).toBe(false);
	});

	it("drops a question id we never asked for", () => {
		const req = testRequest();
		const validation = validateDecisionResult(
			testResult({
				pick: {
					questionId: "pick",
					version: 1,
					abstained: false,
					answer: { kind: "choice", candidateId: "cand-a", confidenceKind: "none" },
				},
				invented: {
					questionId: "invented",
					version: 1,
					abstained: false,
					answer: { kind: "noul", noul: 1, confidenceKind: "none" },
				},
			}),
			req,
		);
		expect(validation.unknownQuestionIds).toEqual(["invented"]);
		expect(Object.keys(validation.results)).toEqual(["pick"]);
		expect(validation.violations).toContain("invented: unknown_question_id");
	});

	it("abstains validation-failed when the answer kind does not match the question", () => {
		const req = testRequest();
		const validation = validateDecisionResult(
			testResult({
				pick: {
					questionId: "pick",
					version: 1,
					abstained: false,
					answer: { kind: "noul", noul: 0.9, confidenceKind: "none" },
				},
			}),
			req,
		);
		expect(validation.results.pick.abstainReason).toBe("validation-failed");
		expect(validation.violations).toContain("pick: kind_mismatch");
	});

	it("never turns a hallucinated label into a candidateId (I8)", () => {
		const req = testRequest();
		const parse = parseWireAnswers({ pick: { type: "choice", choice: "c" } }, req);
		expect(parse.results.pick.abstained).toBe(true);
		expect(parse.results.pick.abstainReason).toBe("validation-failed");
		expect(parse.violations).toContain("pick: unsent_label");
	});

	it("resolves an exactly-matching label to its local candidate id", () => {
		const parse = parseWireAnswers({ pick: { type: "choice", choice: "b" } }, testRequest());
		expect(parse.results.pick.answer).toEqual({
			kind: "choice",
			candidateId: "cand-b",
			confidenceKind: "none",
			confidence: undefined,
			probabilities: undefined,
		});
	});

	it("marks probabilities unreliable when they do not sum to 1 ± 0.02", () => {
		const req = testRequest();
		const validation = validateDecisionResult(
			testResult({
				pick: {
					questionId: "pick",
					version: 1,
					abstained: false,
					answer: {
						kind: "choice",
						candidateId: "cand-a",
						probabilities: { a: 0.5, b: 0.2 },
						confidence: 0.5,
						confidenceKind: "distribution",
					},
				},
			}),
			req,
		);
		const answer = validation.results.pick.answer;
		expect(answer?.kind).toBe("choice");
		expect(answer && "probabilities" in answer ? answer.probabilities : "set").toBeUndefined();
		// Distribution-derived confidence cannot survive an unusable distribution.
		expect(answer && "confidence" in answer ? answer.confidence : "set").toBeUndefined();
		// Backends may validate before the entry layer. A second pass must not
		// turn the sanitized distribution into a safe automatic answer.
		const repeated = validateDecisionResult(testResult(validation.results), req);
		expect(repeated.violations).toContain("pick: probabilities_unreliable");
		expect(validation.violations).toContain("pick: probabilities_unreliable");
	});

	it("rejects a probability key that was never sent as a label", () => {
		const req = testRequest();
		const validation = validateDecisionResult(
			testResult({
				pick: {
					questionId: "pick",
					version: 1,
					abstained: false,
					answer: {
						kind: "choice",
						candidateId: "cand-a",
						probabilities: { a: 0.5, zz: 0.5 },
						confidence: 0.5,
						confidenceKind: "distribution",
					},
				},
			}),
			req,
		);
		expect(validation.violations).toContain("pick: probabilities_unreliable");
	});

	it("abstains a score outside [0, levels - 1] but accepts a fractional score", () => {
		const req = testRequest({ questions: [scoreQuestion()] });
		const tooHigh = validateDecisionResult(
			testResult({
				level: {
					questionId: "level",
					version: 1,
					abstained: false,
					answer: { kind: "score", score: 3, levelCount: 3, confidenceKind: "none" },
				},
			}),
			req,
		);
		expect(tooHigh.results.level.abstainReason).toBe("validation-failed");
		expect(tooHigh.violations).toContain("level: score_out_of_range");

		const weightedMean = validateDecisionResult(
			testResult({
				level: {
					questionId: "level",
					version: 1,
					abstained: false,
					answer: { kind: "score", score: 1.3, levelCount: 3, confidenceKind: "none" },
				},
			}),
			req,
		);
		const answer = weightedMean.results.level.answer;
		expect(answer?.kind === "score" ? answer.score : undefined).toBe(1.3);
	});

	it("abstains a noul outside [0,1]", () => {
		const req = testRequest({ questions: [noulQuestion()] });
		const validation = validateDecisionResult(
			testResult({
				keep: {
					questionId: "keep",
					version: 1,
					abstained: false,
					answer: { kind: "noul", noul: 1.5, confidenceKind: "none" },
				},
			}),
			req,
		);
		expect(validation.results.keep.abstainReason).toBe("validation-failed");
		expect(validation.violations).toContain("keep: noul_out_of_range");
	});

	it("strips a confidence a Noul answer must not carry (I9)", () => {
		const req = testRequest({ questions: [noulQuestion()] });
		const validation = validateDecisionResult(
			testResult({
				keep: {
					questionId: "keep",
					version: 1,
					abstained: false,
					answer: { kind: "noul", noul: 0.8, confidence: 0.9, confidenceKind: "none" } as never,
				},
			}),
			req,
		);
		expect(validation.results.keep.answer).toEqual({ kind: "noul", noul: 0.8, confidenceKind: "none" });
		// Dropped, not an abstention: the Noul itself is still usable.
		expect(validation.results.keep.abstained).toBe(false);
	});

	it("warns once per process about stray Noul confidence and ignores null", () => {
		const warn = spyOn(logger, "warn");
		const debug = spyOn(logger, "debug");
		try {
			const strayWarnings = () =>
				warn.mock.calls.filter(([message]) => String(message).includes("stray confidence")).length;
			const strayDebugs = () =>
				debug.mock.calls.filter(([message]) => String(message).includes("stray confidence")).length;
			const questions = ["a", "b", "c"].map(id => ({ ...noulQuestion(), id }));
			const req = testRequest({ questions });

			// JSON backends send `null` for a field they have no value for.
			parseWireAnswers({ a: { type: "noul", noul: 0.5, confidence: null } }, req);
			expect(strayWarnings()).toBe(0);
			expect(strayDebugs()).toBe(0);

			// Distinct question ids across calls collapse to one warning.
			for (let call = 0; call < 2; call++) {
				parseWireAnswers(
					{
						a: { type: "noul", noul: 0.5, confidence: 0.9 },
						b: { type: "noul", noul: 0.5, confidence: 0.9 },
						c: { type: "noul", noul: 0.5, confidence: 0.9 },
					},
					req,
				);
			}
			expect(strayWarnings()).toBe(1);
			expect(strayDebugs()).toBe(5);
			expect(debug.mock.calls.at(-1)?.[1]).toMatchObject({ count: 6 });
		} finally {
			warn.mockRestore();
			debug.mockRestore();
		}
	});

	it("treats an out-of-range Choice confidence as absent", () => {
		const req = testRequest();
		const validation = validateDecisionResult(
			testResult({
				pick: {
					questionId: "pick",
					version: 1,
					abstained: false,
					answer: {
						kind: "choice",
						candidateId: "cand-a",
						probabilities: { a: 1 },
						confidence: 42,
						confidenceKind: "distribution",
					},
				},
			}),
			req,
		);
		const answer = validation.results.pick.answer;
		expect(answer && "confidence" in answer ? answer.confidence : "set").toBeUndefined();
		expect(validation.violations).toContain("pick: confidence_out_of_range");
	});

	it("rejects an unannounced model rotation and abstains every answer", () => {
		const req = testRequest();
		const validation = validateDecisionResult(
			testResult({
				pick: {
					questionId: "pick",
					version: 1,
					abstained: false,
					answer: { kind: "choice", candidateId: "cand-a", confidenceKind: "none" },
				},
			}),
			req,
			"jev-9.99",
		);
		expect(validation.modelMismatch).toBe(true);
		expect(validation.results.pick.abstainReason).toBe("validation-failed");
		expect(validation.violations).toContain("model_mismatch:jev-1.12");
	});

	it("omits usage rather than fabricating a cost", () => {
		const violations: string[] = [];
		expect(validateUsage({ inputTokens: 10, outputTokens: 2 }, violations)).toEqual({
			inputTokens: 10,
			outputTokens: 2,
		});
		expect(validateUsage({ inputTokens: -1 }, violations)).toBeUndefined();
		expect(violations).toContain("usage_omitted:inputTokens");
	});

	it("never promotes a self-reported confidence into a distribution", () => {
		const parse = parseWireAnswers(
			{ answers: { pick: { type: "choice", choice: "a", probabilities: { a: 1 }, confidence: 0.7 } } },
			testRequest(),
			{ confidenceKind: "self-report" },
		);
		expect(parse.results.pick.answer).toEqual({
			kind: "choice",
			candidateId: "cand-a",
			confidence: 0.7,
			confidenceKind: "self-report",
		});
	});
	it("rejects unknown wire kinds instead of interpreting them as the requested kind", () => {
		const parsed = parseWireAnswers({ pick: { type: "made-up", choice: "a" } }, testRequest());
		expect(parsed.results.pick.abstainReason).toBe("validation-failed");
	});

	it("rejects negative and non-finite probability mass", () => {
		for (const probabilities of [
			{ a: -0.1, b: 1.1 },
			{ a: Number.NaN, b: 1 },
		]) {
			const parsed = parseWireAnswers({ pick: { type: "choice", choice: "a", probabilities } }, testRequest());
			const validated = validateDecisionResult(testResult(parsed.results), testRequest());
			expect(validated.violations).toContain("pick: probabilities_unreliable");
		}
	});

	it("preserves self-report as a logged feature, not a distribution", () => {
		const parsed = parseWireAnswers({ pick: { type: "choice", choice: "a", confidence: 0.8 } }, testRequest(), {
			confidenceKind: "self-report",
		});
		const validation = validateDecisionResult(testResult(parsed.results), testRequest());
		expect(validation.results.pick.answer).toEqual({
			kind: "choice",
			candidateId: "cand-a",
			confidence: 0.8,
			confidenceKind: "self-report",
			probabilities: undefined,
		});
	});

	it("preserves structured Score legends without coercion", () => {
		const legend = {
			"0": "absent",
			"1": { description: "partial", examples: [false, 0.5, null] },
			"2": ["present", { complete: true }],
			"3": null,
		};
		const req = testRequest({ questions: [scoreQuestion({ levels: Object.values(legend) })] });
		const parsed = parseWireAnswers(
			{ level: { type: "score", score: 1.5, legend, probabilities: { "1": 0.5, "2": 0.5 }, confidence: 0.5 } },
			req,
			{ confidenceKind: "native" },
		);
		const validation = validateDecisionResult(testResult(parsed.results), req);
		const answer = validation.results.level.answer;
		expect(answer?.kind).toBe("score");
		expect(answer?.kind === "score" ? answer.legend : undefined).toEqual(legend);
		expect(answer?.confidenceKind).toBe("distribution");
		expect(validation.violations).toEqual([]);
	});

	it("rejects Score legends that are not maps of native JSON content", () => {
		const cycle: Record<string, unknown> = {};
		cycle.self = cycle;
		const req = testRequest({ questions: [scoreQuestion()] });
		for (const legend of [
			null,
			[],
			"coerced legend",
			{ "0": true },
			{ "0": 1 },
			{ "0": { invalid: undefined } },
			{ "0": [Number.NaN] },
			{ "0": { invalid: Number.POSITIVE_INFINITY } },
			{ "0": new Date(0) },
			{ "0": cycle },
		]) {
			const parsed = parseWireAnswers({ level: { type: "score", score: 1, legend } }, req);
			expect(parsed.results.level.abstainReason).toBe("validation-failed");
			expect(parsed.violations).toContain("level: invalid_legend");
			const validation = validateDecisionResult(
				testResult({
					level: {
						questionId: "level",
						version: 1,
						abstained: false,
						answer: { kind: "score", score: 1, levelCount: 3, confidenceKind: "none", legend } as never,
					},
				}),
				req,
			);
			expect(validation.results.level.abstainReason).toBe("validation-failed");
		}
	});

	it("accepts native Box boundary coordinates and confidence without a distribution", () => {
		const req = testRequest({ questions: [boxQuestion] });
		const box = { top: 0, bottom: 1, left: 0, right: 1 };
		for (const confidence of [0, 1]) {
			const parsed = parseWireAnswers({ region: { type: "box", box, confidence } }, req, {
				confidenceKind: "native",
			});
			const validation = validateDecisionResult(testResult(parsed.results), req);
			expect(validation.results.region.answer).toEqual({ kind: "box", box, confidence, confidenceKind: "native" });
			expect(validation.results.region.abstained).toBe(false);
			expect(validation.incompleteAnswerSet).toBe(false);
			expect(validation.violations).toEqual([]);
		}
	});

	it("abstains malformed Box coordinates or missing, coerced, and out-of-range confidence", () => {
		const req = testRequest({ questions: [boxQuestion] });
		const box = { top: 0.1, bottom: 0.8, left: 0.2, right: 0.9 };
		for (const entry of [
			{ box: null, confidence: 0.8 },
			{ box: [0.1, 0.8, 0.2, 0.9], confidence: 0.8 },
			{ box: { ...box, top: -0.1 }, confidence: 0.8 },
			{ box: { ...box, bottom: 1.1 }, confidence: 0.8 },
			{ box: { ...box, left: -0.1 }, confidence: 0.8 },
			{ box: { ...box, right: 1.1 }, confidence: 0.8 },
			{ box: { ...box, top: box.bottom }, confidence: 0.8 },
			{ box: { ...box, left: box.right }, confidence: 0.8 },
			{ box: { ...box, top: 0.9 }, confidence: 0.8 },
			{ box: { ...box, right: 0.1 }, confidence: 0.8 },
			{ box: { ...box, top: Number.NaN }, confidence: 0.8 },
			{ box: { ...box, bottom: Number.POSITIVE_INFINITY }, confidence: 0.8 },
			{ box: { ...box, left: "0.2" }, confidence: 0.8 },
			{ box: { top: 0.1, bottom: 0.8, left: 0.2 }, confidence: 0.8 },
			{ box },
			{ box, confidence: null },
			{ box, confidence: "0.8" },
			{ box, confidence: Number.NaN },
			{ box, confidence: Number.NEGATIVE_INFINITY },
			{ box, confidence: -0.1 },
			{ box, confidence: 1.1 },
			{ box, confidence: 0.8, probabilities: {} },
		]) {
			const parsed = parseWireAnswers({ region: { type: "box", ...entry } }, req, { confidenceKind: "native" });
			expect(parsed.results.region.abstainReason).toBe("validation-failed");
			expect(parsed.results.region.answer).toBeUndefined();
			const validation = validateDecisionResult(
				testResult({
					region: {
						questionId: "region",
						version: 1,
						abstained: false,
						answer: { kind: "box", confidenceKind: "native", ...entry } as never,
					},
				}),
				req,
			);
			expect(validation.results.region.abstainReason).toBe("validation-failed");
			expect(validation.results.region.answer).toBeUndefined();
			expect(validation.incompleteAnswerSet).toBe(true);
		}
	});

	it("does not promote a completion or distribution Box confidence into native confidence", () => {
		const req = testRequest({ questions: [boxQuestion] });
		const box = { top: 0.1, bottom: 0.8, left: 0.2, right: 0.9 };
		for (const confidenceKind of [undefined, "distribution", "self-report", "none"] as const) {
			const parsed = parseWireAnswers(
				{ region: { type: "box", box, confidence: 0.8, confidenceKind: "native" } },
				req,
				{ confidenceKind },
			);
			expect(parsed.results.region.abstainReason).toBe("validation-failed");
			const validation = validateDecisionResult(
				testResult({
					region: {
						questionId: "region",
						version: 1,
						abstained: false,
						answer: { kind: "box", box, confidence: 0.8, confidenceKind } as never,
					},
				}),
				req,
			);
			expect(validation.results.region.abstainReason).toBe("validation-failed");
		}
		const parsed = parseWireAnswers({ region: { type: "box", box, confidence: 0.8 } }, req, {
			confidenceKind: "native",
		});
		const result = testResult(parsed.results);
		result.provenance.backend = "completion";
		const validation = validateDecisionResult(result, req);
		expect(validation.results.region.abstainReason).toBe("validation-failed");
		expect(validation.violations).toContain("region: native_provenance_required");
	});

	it("keeps Choice and Score distribution semantics per answer in a native Box batch", () => {
		const req = testRequest({ questions: [boxQuestion, choiceQuestion(), scoreQuestion(), noulQuestion()] });
		const region = { type: "box", box: { top: 0.1, bottom: 0.8, left: 0.2, right: 0.9 }, confidence: 0.9 };
		const parsed = parseWireAnswers(
			{
				region,
				pick: { type: "choice", choice: "a", probabilities: { a: 0.8, b: 0.2 }, confidence: 0.8 },
				level: { type: "score", score: 1.3, probabilities: { "1": 0.7, "2": 0.3 }, confidence: 0.7 },
				keep: { type: "noul", noul: 0.6, confidence: 0.99 },
			},
			req,
			{ confidenceKind: "native" },
		);
		const validation = validateDecisionResult(testResult(parsed.results), req);
		expect(validation.results.region.answer?.confidenceKind).toBe("native");
		expect(validation.results.pick.answer).toMatchObject({
			kind: "choice",
			confidenceKind: "distribution",
			confidence: 0.8,
			probabilities: { a: 0.8, b: 0.2 },
		});
		expect(validation.results.level.answer).toMatchObject({
			kind: "score",
			confidenceKind: "distribution",
			confidence: 0.7,
			probabilities: { "1": 0.7, "2": 0.3 },
		});
		expect(validation.results.keep.answer).toEqual({ kind: "noul", noul: 0.6, confidenceKind: "none" });
		expect(validation.violations).toEqual([]);

		const unreliable = parseWireAnswers(
			{
				region,
				pick: { type: "choice", choice: "a", probabilities: { a: 0.8 }, confidence: 0.8 },
				level: { type: "score", score: 1.3, probabilities: { "1": 0.7 }, confidence: 0.7 },
				keep: { type: "noul", noul: 0.6 },
			},
			req,
			{ confidenceKind: "native" },
		);
		const rejected = validateDecisionResult(testResult(unreliable.results), req);
		for (const id of ["pick", "level"]) {
			const answer = rejected.results[id].answer;
			expect(answer?.confidenceKind).toBe("distribution");
			expect(answer && "confidence" in answer ? answer.confidence : "set").toBeUndefined();
			expect(answer && "probabilities" in answer ? answer.probabilities : "set").toBeUndefined();
			expect(rejected.violations).toContain(`${id}: probabilities_unreliable`);
		}
	});

	it("logs Box kind and native confidence without coordinates or request content", () => {
		const req = testRequest({ questions: [boxQuestion] });
		const parsed = parseWireAnswers(
			{ region: { type: "box", box: { top: 0.1, bottom: 0.8, left: 0.2, right: 0.9 }, confidence: 0.8 } },
			req,
			{ confidenceKind: "native" },
		);
		const validation = validateDecisionResult(testResult(parsed.results), req);
		expect(toLogScore(validation.results.region)).toEqual({
			questionId: "region",
			kind: "box",
			confidence: 0.8,
			confidenceKind: "native",
		});
	});

	it("rejects direct completion evaluation of Box, assets, and headers before model routing", async () => {
		const backend = createCompletionBackend(Settings.isolated({}));
		const requests: DecisionRequest[] = [
			testRequest({ questions: [boxQuestion] }),
			testRequest({ assets: { image: { format: "png", data_base64: "aW1hZ2U=" } } }),
			testRequest({ headers: { "TypeSafe-Danger-Zone-Images": "true" } }),
			testRequest({ assets: {} }),
			testRequest({ headers: {} }),
		];
		for (const req of requests) {
			const result = await backend.evaluate(req, context());
			expect(result.error).toEqual({ kind: "validation", code: "unsupported-native-request", retryable: false });
			expect(result.provenance.attempts).toBe(0);
			for (const question of req.questions) {
				expect(result.results[question.id].abstainReason).toBe("unsupported-by-backend");
				expect(result.results[question.id].answer).toBeUndefined();
			}
		}
		expect(backend.status().callsThisSession).toBe(0);
	});

	it("rejects oversized and over-depth response envelopes at request level", () => {
		expect(validateDecisionPayload({ text: "x".repeat(1024 * 1024) })).toMatchObject({
			kind: "malformed",
			code: "response-too-large",
		});
		let payload: unknown = { leaf: true };
		for (let depth = 0; depth < 9; depth++) payload = { nested: payload };
		expect(validateDecisionPayload(payload)).toMatchObject({ kind: "malformed", code: "response-too-deep" });
		expect(validateDecisionPayload({ answers: { q: { type: "noul", noul: 0.8 } } })).toBeUndefined();
	});
});
