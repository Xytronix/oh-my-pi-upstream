import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { VERIFICATION_POLICY, verifyStopSnapshot } from "@oh-my-pi/pi-coding-agent/decision/inputs/verification";
import type { StopScreenContext } from "@oh-my-pi/pi-coding-agent/decision/inputs/stop-screen";
import type {
	DecisionAnswer,
	DecisionBackend,
	DecisionCallContext,
	DecisionQuestionResult,
	DecisionRequest,
	DecisionResult,
} from "../../src/decision";
import {
	buildStopSnapshot,
	type StopSnapshot,
	type StopSnapshotInput,
} from "@oh-my-pi/pi-coding-agent/session/stop-evidence";
type VerificationCandidateId = "supported" | "unsupported_claim" | "unverified_work" | "blocker" | "no_claim";

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			totalTokens: 0,
			cacheRead: 0,
			cacheWrite: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function snapshot(overrides: Partial<StopSnapshot> = {}): StopSnapshot {
	const message = assistant("The test passed.");
	const input: StopSnapshotInput = {
		message,
		isRecoveryCandidate: true,
		messages: [message],
		todoPhases: [],
		approval: { state: "unknown", requested: false, pending: 0 },
		hasPendingAsyncWake: false,
		willContinue: false,
		successfulYield: false,
		wrapUpRequested: false,
		abortInProgress: false,
		cancelled: false,
		agentKind: "main",
		sessionId: "verification-stop",
		promptGeneration: 1,
		promptSequence: 2,
	};
	return { ...buildStopSnapshot(input), ...overrides };
}

function choice(candidateId: VerificationCandidateId): DecisionAnswer {
	const ids: VerificationCandidateId[] = ["supported", "unsupported_claim", "unverified_work", "blocker", "no_claim"];
	const rest = 0.05 / (ids.length - 1);
	return {
		kind: "choice",
		candidateId,
		confidence: 0.95,
		confidenceKind: "distribution",
		probabilities: Object.fromEntries(ids.map(id => [id, id === candidateId ? 0.95 : rest])),
	};
}

function score(value: number): DecisionAnswer {
	return {
		kind: "score",
		score: value,
		levelCount: 4,
		confidence: 0.95,
		confidenceKind: "distribution",
		probabilities: { [String(value)]: 0.95, ...(value === 0 ? { "1": 0.05 } : { "0": 0.05 }) },
	};
}

class ScriptedBackend implements DecisionBackend {
	readonly id = "typesafe" as const;
	readonly modelVersion = "jev-1.13.0";
	calls = 0;
	constructor(readonly answers: Record<string, DecisionAnswer>) {}
	readonly capabilities = {
		choice: true,
		score: true,
		noul: false,
		maxChoiceOptions: 255,
		maxScoreLevels: 10,
		batch: true,
		maxStateBytes: 1_000_000,
		confidenceKind: "distribution" as const,
	};
	status() {
		return {
			id: this.id,
			configured: true,
			availability: "available" as const,
			breaker: "closed" as const,
			callsThisSession: this.calls,
			spendThisSessionUsd: 0,
		};
	}
	async evaluate(request: DecisionRequest, _context: DecisionCallContext): Promise<DecisionResult> {
		this.calls++;
		const results: Record<string, DecisionQuestionResult> = {};
		for (const question of request.questions) {
			const answer = this.answers[question.id];
			results[question.id] = answer
				? { questionId: question.id, version: question.version, answer, abstained: false }
				: { questionId: question.id, version: question.version, abstained: true, abstainReason: "missing-answer" };
		}
		return {
			contractVersion: 1,
			results,
			timing: { startedAtMs: 0, durationMs: 1, deadlineMs: 1500, timedOut: false },
			provenance: {
				backend: "typesafe",
				modelVersion: this.modelVersion,
				policyVersion: VERIFICATION_POLICY.policyVersion,
				snapshotId: request.state.snapshotId,
				workspaceId: request.state.workspaceId,
				permissionScopeId: request.state.permissionScopeId,
				cacheHit: false,
				attempts: 1,
			},
		};
	}
}

function settings(mode: "off" | "shadow" | "suggest" | "automatic"): Settings {
	return Settings.isolated({
		"decision.backend": "typesafe",
		"decision.verification.mode": mode,
		"decision.verification.spendCapUsd": 1,
		"decision.verification.log": "off",
	});
}

function context(backend: ScriptedBackend, currentRevision = "verification-stop:1:2"): StopScreenContext {
	return {
		settings: settings("automatic"),
		sessionId: "verification-stop",
		generation: 1,
		sequence: 2,
		agentKind: "main",
		isAdvisorSession: false,
		depth: 0,
		backend,
		currentRevision: () => currentRevision,
	};
}

async function run(
	answers: Record<string, DecisionAnswer>,
	overrides: Partial<StopSnapshot> = {},
	contextOverrides: Partial<StopScreenContext> = {},
) {
	const backend = new ScriptedBackend(answers);
	const result = await verifyStopSnapshot(snapshot(overrides), { ...context(backend), ...contextOverrides });
	return { result, backend };
}

describe("verification stop review", () => {
	it("requests review for a success claim without matching execution evidence", async () => {
		const { result } = await run({
			verification_state: choice("unsupported_claim"),
			verification_score: score(1),
		});

		expect(result).toMatchObject({ kind: "requests-review", binding: false });
	});

	it("silently accepts a supported success claim only when the evidence score meets minScore", async () => {
		const low = await run({
			verification_state: choice("supported"),
			verification_score: score(1),
		});
		expect(low.result).toMatchObject({ kind: "requests-review", binding: false });

		const sufficient = await run({
			verification_state: choice("supported"),
			verification_score: score(2),
		});
		expect(sufficient.result).toMatchObject({ kind: "silent", binding: false });
	});

	it.each(["unverified_work", "blocker"] as const)(
		"requests review for %s without continuation authority",
		async state => {
			const { result } = await run({
				verification_state: choice(state),
				verification_score: score(0),
			});

			expect(result).toMatchObject({ kind: "requests-review", binding: false });
		},
	);

	it("never calls the backend for exact stop exemptions", async () => {
		const exemptions: Partial<StopSnapshot>[] = [
			{ userAbort: true },
			{ cancelled: true },
			{ missingCredential: true },
			{ hasPendingAsyncWake: true },
			{ successfulYield: true },
			{ wrapUpRequested: true },
			{ approvalRequested: true, approvalState: "pending" },
		];

		for (const override of exemptions) {
			const { result, backend } = await run(
				{ verification_state: choice("unsupported_claim"), verification_score: score(0) },
				override,
			);
			expect(result).toBeUndefined();
			expect(backend.calls).toBe(0);
		}
	});

	it("falls back silently when the decision is stale, disabled, or shadow-only", async () => {
		const stale = await run(
			{ verification_state: choice("unsupported_claim"), verification_score: score(0) },
			{},
			{ currentRevision: () => "verification-stop:2:3" },
		);
		expect(stale.result).toBeUndefined();

		const backend = new ScriptedBackend({
			verification_state: choice("unsupported_claim"),
			verification_score: score(0),
		});
		const disabled = await verifyStopSnapshot(snapshot(), { ...context(backend), settings: settings("off") });
		expect(disabled).toBeUndefined();
		expect(backend.calls).toBe(0);
	});

	it("does not call the backend when the caller signal is already cancelled", async () => {
		const controller = new AbortController();
		controller.abort();
		const backend = new ScriptedBackend({
			verification_state: choice("unsupported_claim"),
			verification_score: score(0),
		});

		const result = await verifyStopSnapshot(snapshot(), {
			...context(backend),
			signal: controller.signal,
		});

		expect(result).toBeUndefined();
		expect(backend.calls).toBe(0);
	});

	it("uses the silent fallback for an incomplete or unavailable semantic answer", async () => {
		const { result } = await run({ verification_state: choice("unsupported_claim") });
		expect(result).toMatchObject({ kind: "silent", binding: false });
	});
});
