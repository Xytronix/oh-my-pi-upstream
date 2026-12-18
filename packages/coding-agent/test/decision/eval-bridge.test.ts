import { describe, expect, it } from "bun:test";
import * as vm from "node:vm";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	evalDecide,
	evalRank,
	runEvalDecision,
	type EvalDecisionBridgeOptions,
} from "@oh-my-pi/pi-coding-agent/decision/eval-bridge";
import type {
	DecisionBackend,
	DecisionCallContext,
	DecisionQuestionResult,
	DecisionRequest,
	DecisionResult,
} from "@oh-my-pi/pi-coding-agent/decision/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { testResult } from "./fixtures";
import { cfgDecisionPrivacyMode } from "../../src/decision/settings";
import { JAVASCRIPT_PRELUDE_SOURCE } from "../../src/eval/js/shared/prelude";

function settings(overrides: Record<string, unknown> = {}): Settings {
	return Settings.isolated({
		"decision.backend": "typesafe",
		"decision.manual.mode": "automatic",
		"decision.eval.enabled": true,
		...overrides,
	});
}

function session(overrides: Record<string, unknown> = {}): ToolSession {
	return {
		cwd: process.cwd(),
		hasUI: false,
		settings: settings(overrides),
		getSessionId: () => "eval-bridge-test",
		getSessionFile: () => null,
		getSessionSpawns: () => null,
	};
}

function backend(answer: (request: DecisionRequest) => Record<string, DecisionQuestionResult>): DecisionBackend {
	return {
		id: "typesafe",
		modelVersion: "jev-1.12",
		capabilities: {
			choice: true,
			score: true,
			noul: true,
			maxChoiceOptions: 255,
			maxScoreLevels: 10,
			batch: true,
			maxStateBytes: 1_000_000,
			confidenceKind: "distribution",
		},
		status: () => ({
			id: "typesafe",
			configured: true,
			availability: "available",
			breaker: "closed",
			callsThisSession: 0,
			spendThisSessionUsd: 0,
		}),
		evaluate: async (request: DecisionRequest, _context: DecisionCallContext): Promise<DecisionResult> =>
			testResult(answer(request)),
	};
}

function bridge(
	decisionBackend: DecisionBackend,
	overrides: Partial<EvalDecisionBridgeOptions> = {},
): EvalDecisionBridgeOptions {
	return { session: session(), backend: decisionBackend, ...overrides };
}

describe("decision eval bridge", () => {
	it("returns a typed Choice result through the shared decision entry", async () => {
		const result = await evalDecide(
			"Which option best fits?",
			["alpha", "beta"],
			{
				state: { query: "beta" },
				kind: "choice",
				instructions: "Choose the closest option.",
			},
			bridge(
				backend(request => ({
					manual: {
						questionId: "manual",
						version: 1,
						abstained: false,
						answer: {
							kind: "choice",
							candidateId: request.questions[0]?.kind === "choice" ? request.questions[0].candidates[1]!.id : "",
							probabilities: { "0": 0.1, "1": 0.9 },
							confidence: 0.9,
							confidenceKind: "distribution",
						},
					},
				})),
			),
		);

		expect(result).toMatchObject({ choice: "1", abstained: false, reason: "applied", confidence: 0.9 });
		expect(result.provenance?.backend).toBe("typesafe");
	});

	it("uses candidate labels as score levels and rejects colliding manual candidates", async () => {
		const score = await evalDecide(
			"How strong is the evidence?",
			["Weak evidence", { id: "strong", label: "Strong evidence" }],
			{ state: { claim: "x" }, kind: "score", instructions: "Rate the evidence." },
			bridge(
				backend(request => {
					const question = request.questions[0];
					expect(question?.kind === "score" ? question.levels : undefined).toEqual([
						"Weak evidence",
						"Strong evidence",
					]);
					return {
						manual: {
							questionId: "manual",
							version: 1,
							abstained: false,
							answer: {
								kind: "score",
								score: 1,
								levelCount: 2,
								probabilities: { "0": 0, "1": 1 },
								confidence: 1,
								confidenceKind: "distribution",
							},
						},
					};
				}),
			),
		);
		expect(score).toMatchObject({ score: 1, abstained: false, reason: "applied" });

		const duplicate = await evalDecide(
			"Which?",
			[
				{ id: "same", label: "first" },
				{ id: "same", label: "second" },
				{ id: "third", label: "second" },
			],
			{ state: { query: "x" }, kind: "choice", instructions: "Choose." },
			bridge(
				backend(() => {
					throw new Error("duplicate candidates must be rejected before backend evaluation");
				}),
			),
		);
		expect(duplicate).toEqual({
			abstained: true,
			abstainReason: "validation-failed",
			reason: "validation_failed",
		});
	});

	it("accepts structured score levels and preserves the returned legend", async () => {
		const legend = { "0": null, "1": { evidence: ["clear", { cited: true }] } };
		const result = await runEvalDecision(
			{
				question: "How strong is the evidence?",
				options: [],
				config: {
					state: { evidence: "a direct observation" },
					kind: "score",
					instructions: { rubric: ["Use only the supplied evidence.", null] },
					levels: Object.values(legend),
				},
			},
			bridge(
				backend(() => ({
					manual: {
						questionId: "manual",
						version: 1,
						abstained: false,
						answer: {
							kind: "score",
							score: 1,
							levelCount: 2,
							probabilities: { "0": 0, "1": 1 },
							confidence: 1,
							confidenceKind: "distribution",
							legend,
						},
					},
				})),
			),
		);
		expect(result).toMatchObject({ score: 1, legend, abstained: false, reason: "applied" });
	});

	it("rejects non-JSON instructions and binary eval assets before backend evaluation", async () => {
		let calls = 0;
		const unused = bridge(
			backend(() => {
				calls++;
				throw new Error("invalid eval input must not reach the backend");
			}),
		);
		for (const extra of [
			{ instructions: { invalid: Number.NaN } },
			{ assets: { "<image>": { data: new Blob(["image"], { type: "image/png" }) } } },
			{ headers: { "TypeSafe-Danger-Zone-Images": true } },
			{ criteria: { true: "supported", false: "unsupported", maybe: null } },
		]) {
			const result = await runEvalDecision(
				{
					question: "Supported?",
					options: [],
					config: { state: { image: "<image>" }, kind: "noul", instructions: "Judge support.", ...extra },
				},
				unused,
			);
			expect(result).toEqual({
				abstained: true,
				abstainReason: "validation-failed",
				reason: "validation_failed",
			});
		}
		expect(calls).toBe(0);
	});

	it("keeps JS Box decisions behind the eval enable gate", async () => {
		let calls = 0;
		const disabledBridge = bridge(
			backend(() => {
				calls++;
				throw new Error("disabled decisions must not reach the backend");
			}),
			{ session: session({ "decision.eval.enabled": false }) },
		);
		const sandbox = {
			__omp_call_tool__: async (name: string, args: unknown) => {
				if (name !== "__decision__") throw new Error(`unexpected bridge call ${name}`);
				return runEvalDecision(JSON.parse(JSON.stringify(args)), disabledBridge);
			},
		};
		vm.createContext(sandbox);
		vm.runInContext(JAVASCRIPT_PRELUDE_SOURCE, sandbox);
		const result = await vm.runInContext(
			`decide("Find the target.", [], {
				state: { image: "<image>" }, kind: "box", instructions: { target: ["the whole image", null] },
				assets: { "<image>": { format: "png", data_base64: "aW1hZ2U=" } },
				headers: { "TypeSafe-Danger-Zone-Images": "true" },
			})`,
			sandbox,
		);
		expect(result).toEqual({ abstained: true, abstainReason: "disabled", reason: "disabled" });
		expect(calls).toBe(0);
	});
	it("returns visible disabled and privacy abstentions instead of throwing", async () => {
		const unused = backend(() => ({}));
		const disabled = await evalDecide(
			"Relevant?",
			["item"],
			{ state: "private text", kind: "noul", instructions: "Judge relevance." },
			{ session: session({ "decision.eval.enabled": false }), backend: unused },
		);
		expect(disabled).toEqual({ abstained: true, abstainReason: "disabled", reason: "disabled" });

		const privacySession = session();
		cfgDecisionPrivacyMode.set(privacySession.settings, "metadata");
		const blocked = await evalDecide(
			"Relevant?",
			["item"],
			{ state: "private text", kind: "noul", instructions: "Judge relevance." },
			{ session: privacySession, backend: unused },
		);

		const ranked = await evalRank(
			["first", "second"],
			{ query: "private query" },
			{
				session: privacySession,
				backend: unused,
			},
		);
		expect(ranked).toMatchObject({
			abstained: true,
			abstainReason: "privacy-blocked",
			reason: "privacy_blocked",
			fallbackUsed: true,
			kept: [{ item: "first" }, { item: "second" }],
		});
		expect(blocked).toEqual({ abstained: true, abstainReason: "privacy-blocked", reason: "privacy_blocked" });
	});

	it("increments direct decision depth without over-blocking inherited session origin", async () => {
		const nested = await evalDecide(
			"Relevant?",
			["item"],
			{ state: { count: 1 }, kind: "noul", instructions: "Judge relevance." },
			bridge(
				backend(() => ({})),
				{ context: { depth: 0 } },
			),
		);
		expect(nested).toEqual({ abstained: true, abstainReason: "recursion-guard", reason: "recursion_guard" });

		const inheritedOrigin = session({ "decision.maxSpawnDepth": 2 });
		inheritedOrigin.getDecisionCallContext = () => ({ depth: 0, decisionDepth: 1 });
		const allowed = await evalDecide(
			"Relevant?",
			["item"],
			{ state: { count: 1 }, kind: "noul", instructions: "Judge relevance." },
			{
				session: inheritedOrigin,
				backend: backend(() => ({
					manual: {
						questionId: "manual",
						version: 1,
						abstained: false,
						answer: { kind: "noul", noul: 0.8, confidenceKind: "none" },
					},
				})),
			},
		);
		expect(allowed).toMatchObject({ noul: 0.8, abstained: false, reason: "applied" });
	});

	it("ranks independent relevance Nouls, retains contradictions, and never returns an empty kept set", async () => {
		const scores = new Map([
			["relevance:0", 0.8],
			["contradiction:0", 0.1],
			["relevance:1", 0.2],
			["contradiction:1", 0.9],
			["relevance:2", 0.1],
			["contradiction:2", 0.2],
		]);
		const rankBackend = backend(request => {
			expect(request.questions[0]?.instructions).toContain("Prefer direct evidence.");
			expect(request.questions[0]?.instructions).toContain("item 0");
			expect(request.questions[0]?.instructions).toContain("working hypothesis");
			return Object.fromEntries(
				request.questions.map(question => [
					question.id,
					{
						questionId: question.id,
						version: 1,
						abstained: false,
						answer: { kind: "noul", noul: scores.get(question.id) ?? 0, confidenceKind: "none" },
					},
				]),
			);
		});
		const result = await evalRank(
			["first", "second", "third"],
			{ query: "working hypothesis", instructions: "Prefer direct evidence.", top_k: 2 },
			bridge(rankBackend),
		);

		expect(result.items.map(item => [item.id, item.noul, item.keep])).toEqual([
			["0", 0.8, true],
			["1", 0.2, false],
			["2", 0.1, false],
		]);
		expect(result.kept.map(item => item.item)).toEqual(["first"]);
		expect(result.contradicting.map(item => item.item)).toEqual(["second"]);

		const noneBackend = backend(request =>
			Object.fromEntries(
				request.questions.map(question => [
					question.id,
					{
						questionId: question.id,
						version: 1,
						abstained: false,
						answer: { kind: "noul", noul: 0, confidenceKind: "none" },
					},
				]),
			),
		);
		const fallback = await evalRank(["a", "b", "c"], { query: "nothing", top_k: 2 }, bridge(noneBackend));
		expect(fallback.kept.map(item => item.item)).toEqual(["a", "b", "c"]);
		expect(fallback.kept.every(item => item.keep)).toBe(true);
		expect(fallback.fallbackUsed).toBe(true);
	});
});
