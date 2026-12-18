import {
	DECISION_CONTRACT_VERSION,
	type ChoiceQuestion,
	type DecisionBackend,
	type DecisionCallContext,
	type DecisionOutcome,
	type DecisionPolicy,
	type DecisionQuestionResult,
	type DecisionRequest,
	type DecisionResult,
	type DecisionState,
	type NoulQuestion,
	type ScoreQuestion,
} from "../../src/decision/types";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
export function testSettings(overrides: Readonly<Record<string, unknown>> = {}): Settings {
	resetSettingsForTest();
	return Settings.isolated(overrides);
}

export function testState(payload: DecisionState["payload"] = { query: "alpha" }, bytes = 64): DecisionState {
	return {
		snapshotId: "snap-1",
		workspaceId: "commit-1",
		permissionScopeId: "perm-1",
		redactedFields: [],
		bytes,
		payload,
	};
}

export function choiceQuestion(overrides: Partial<ChoiceQuestion> = {}): ChoiceQuestion {
	return {
		kind: "choice",
		id: "pick",
		version: 1,
		instructions: "pick one",
		cacheable: true,
		candidates: [
			{ id: "cand-a", label: "a", text: "alpha" },
			{ id: "cand-b", label: "b", text: "beta" },
		],
		...overrides,
	};
}

export function scoreQuestion(overrides: Partial<ScoreQuestion> = {}): ScoreQuestion {
	return {
		kind: "score",
		id: "level",
		version: 1,
		instructions: "rate it",
		cacheable: true,
		levels: ["none", "low", "high"],
		...overrides,
	};
}

export function noulQuestion(overrides: Partial<NoulQuestion> = {}): NoulQuestion {
	return {
		kind: "noul",
		id: "keep",
		version: 1,
		instructions: "keep it?",
		cacheable: true,
		criteria: { true: "yes", false: "no" },
		...overrides,
	};
}

export function testRequest(overrides: Partial<DecisionRequest> = {}): DecisionRequest {
	return {
		contractVersion: DECISION_CONTRACT_VERSION,
		feature: "manual",
		state: testState(),
		questions: [choiceQuestion()],
		policyVersion: 1,
		...overrides,
	};
}

export function testResult(
	results: Record<string, DecisionQuestionResult>,
	overrides: Partial<DecisionResult> = {},
): DecisionResult {
	return {
		contractVersion: DECISION_CONTRACT_VERSION,
		results,
		timing: { startedAtMs: 0, durationMs: 1, deadlineMs: 500, timedOut: false },
		provenance: {
			backend: "typesafe",
			modelVersion: "jev-1.12",
			policyVersion: 1,
			snapshotId: "snap-1",
			workspaceId: "commit-1",
			permissionScopeId: "perm-1",
			cacheHit: false,
			attempts: 1,
		},
		...overrides,
	};
}

/** A minimal policy over one Choice question; `applied` is the candidate id. */
export function testPolicy(overrides: Partial<DecisionPolicy<string, string>> = {}): DecisionPolicy<string, string> {
	return {
		feature: "manual",
		policyVersion: 1,
		authority: "recommend",
		thresholds: { deterministic: {}, typesafe: {} },
		buildState: () => testState(),
		buildQuestions: () => [choiceQuestion()],
		decide: (result): DecisionOutcome<string> => {
			const answer = result.results.pick?.answer;
			if (!answer || answer.kind !== "choice") return { reason: "abstain_no_candidate" };
			return { applied: answer.candidateId, proposed: answer.candidateId, reason: "applied" };
		},
		fallback: (): DecisionOutcome<string> => ({ applied: "existing", reason: "applied" }),
		...overrides,
	};
}

export interface FakeBackendOptions {
	/** Answer to return; omit to abstain every question. */
	answer?: DecisionQuestionResult["answer"];
	error?: DecisionResult["error"];
	/** Milliseconds the call takes. */
	delayMs?: number;
	/** Resolve regardless of abort (to test late-result discarding). */
	ignoreSignal?: boolean;
}

export interface FakeBackend extends DecisionBackend {
	calls: number;
}

export function fakeBackend(options: FakeBackendOptions = {}): FakeBackend {
	const backend: FakeBackend = {
		id: "typesafe",
		modelVersion: "jev-1.12",
		calls: 0,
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
			callsThisSession: backend.calls,
			spendThisSessionUsd: 0,
		}),
		evaluate: async (req: DecisionRequest, ctx: DecisionCallContext): Promise<DecisionResult> => {
			backend.calls += 1;
			if (options.delayMs) {
				await new Promise<void>(resolve => {
					const timer = setTimeout(resolve, options.delayMs);
					if (!options.ignoreSignal) {
						ctx.signal.addEventListener(
							"abort",
							() => {
								clearTimeout(timer);
								resolve();
							},
							{ once: true },
						);
					}
				});
				if (!options.ignoreSignal && ctx.signal.aborted) {
					return testResult({}, { error: { kind: "timeout", retryable: false } });
				}
			}
			const results: Record<string, DecisionQuestionResult> = {};
			for (const question of req.questions) {
				results[question.id] = options.answer
					? { questionId: question.id, version: question.version, answer: options.answer, abstained: false }
					: {
							questionId: question.id,
							version: question.version,
							abstained: true,
							abstainReason: "missing-answer",
						};
			}
			return testResult(results, { error: options.error });
		},
	};
	return backend;
}
