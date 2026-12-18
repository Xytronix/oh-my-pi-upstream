import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	screenStopSnapshot,
	STOP_SCREEN_POLICY,
	type StopScreenRecommendation,
} from "@oh-my-pi/pi-coding-agent/decision/inputs/stop-screen";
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
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { cfgDecisionAdvisorScreenMode, cfgDecisionBackend } from "@oh-my-pi/pi-coding-agent/decision/settings";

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

function snapshot(overrides: Partial<StopSnapshotInput> = {}): StopSnapshot {
	const message = overrides.message ?? assistant("Done.");
	return buildStopSnapshot({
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
		sessionId: "semantic-stop",
		promptGeneration: 1,
		promptSequence: 2,
		...overrides,
	});
}

function choice(candidateId: string, confidence = 0.9): DecisionAnswer {
	const ids = ["completed_answer", "premature_completion", "awaiting_user_input", "blocked_external", "unknown"];
	const rest = (1 - confidence) / (ids.length - 1);
	return {
		kind: "choice",
		candidateId,
		confidence,
		confidenceKind: "distribution",
		probabilities: Object.fromEntries(ids.map(id => [id, id === candidateId ? confidence : rest])),
	};
}

class ScriptedBackend implements DecisionBackend {
	readonly id = "typesafe" as const;
	readonly modelVersion = "jev-1.12";
	calls = 0;
	constructor(readonly answers: Record<string, DecisionAnswer>) {}
	readonly capabilities = {
		choice: true,
		score: true,
		noul: true,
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
	async evaluate(req: DecisionRequest, _ctx: DecisionCallContext): Promise<DecisionResult> {
		this.calls++;
		const results: Record<string, DecisionQuestionResult> = {};
		for (const question of req.questions) {
			const answer = this.answers[question.id];
			results[question.id] = answer
				? { questionId: question.id, version: question.version, answer, abstained: false }
				: { questionId: question.id, version: question.version, abstained: true, abstainReason: "missing-answer" };
		}
		return {
			contractVersion: 1,
			results,
			timing: { startedAtMs: 0, durationMs: 1, deadlineMs: 1000, timedOut: false },
			provenance: {
				backend: "typesafe",
				modelVersion: this.modelVersion,
				policyVersion: STOP_SCREEN_POLICY.policyVersion,
				snapshotId: req.state.snapshotId,
				workspaceId: req.state.workspaceId,
				permissionScopeId: req.state.permissionScopeId,
				cacheHit: false,
				attempts: 1,
			},
		};
	}
}

function noul(value: number): DecisionAnswer {
	return { kind: "noul", noul: value, confidenceKind: "none" };
}

function settings(mode: "shadow" | "suggest" | "automatic"): Settings {
	return Settings.isolated({
		"decision.backend": "typesafe",
		"decision.advisorScreen.mode": mode,
		"decision.advisorScreen.spendCapUsd": 1,
		"decision.advisorScreen.log": "off",
	});
}

async function run(
	answers: Record<string, DecisionAnswer>,
	mode: "shadow" | "suggest" | "automatic" = "automatic",
	overrides: Partial<Parameters<typeof screenStopSnapshot>[1]> = {},
): Promise<{ recommendation?: StopScreenRecommendation; backend: ScriptedBackend }> {
	const backend = new ScriptedBackend(answers);
	const value = await screenStopSnapshot(snapshot(), {
		settings: settings(mode),
		sessionId: "semantic-stop",
		generation: 1,
		sequence: 2,
		agentKind: "main",
		isAdvisorSession: false,
		depth: 0,
		backend,
		currentRevision: () => "semantic-stop:1:2",
		...overrides,
	});
	return { recommendation: value, backend };
}

const quiet = {
	progress_state: choice("completed_answer"),
	announces_further_work: noul(0),
	unsupported_completion_claim: noul(0),
	repeats_failing_action: noul(0),
	merits_stronger_review: noul(0),
};

describe("semantic stop screen", () => {
	it("recommends continuation only when premature state and a corroborating Noul both pass", async () => {
		const stateOnly = await run({ ...quiet, progress_state: choice("premature_completion") });
		const noulOnly = await run({ ...quiet, announces_further_work: noul(0.95) });
		const unsupportedOnly = await run({
			...quiet,
			progress_state: choice("premature_completion"),
			unsupported_completion_claim: noul(0.95),
		});
		const both = await run({
			...quiet,
			progress_state: choice("premature_completion"),
			announces_further_work: noul(0.95),
		});

		expect(stateOnly.recommendation?.kind).toBe("silent");
		expect(noulOnly.recommendation?.kind).toBe("silent");
		expect(unsupportedOnly.recommendation?.kind).toBe("silent");
		expect(both.recommendation?.kind).toBe("continuation");
	});

	it("requests consult or reviewer when stronger review reaches its threshold", async () => {
		const { recommendation } = await run({ ...quiet, merits_stronger_review: noul(0.95) });
		expect(recommendation?.kind).toBe("requests-review");
		expect(recommendation?.reason).toContain("consult");
		expect(recommendation?.reason).toContain("reviewer");
	});

	it("suggest returns a visible recommendation without automatic authority", async () => {
		const { recommendation } = await run(
			{ ...quiet, progress_state: choice("premature_completion"), announces_further_work: noul(0.95) },
			"suggest",
		);
		expect(recommendation?.kind).toBe("continuation");
		expect(recommendation?.binding).toBe(false);
	});

	it("does not call the decision backend for an exact interruption", async () => {
		const backend = new ScriptedBackend({
			...quiet,
			progress_state: choice("premature_completion"),
			announces_further_work: noul(0.95),
		});
		const interrupted = snapshot({
			message: { ...assistant("partial"), stopReason: "aborted" },
			isRecoveryCandidate: false,
		});
		const recommendation = await screenStopSnapshot(interrupted, {
			settings: settings("automatic"),
			sessionId: "semantic-stop",
			generation: 1,
			sequence: 2,
			agentKind: "main",
			isAdvisorSession: false,
			depth: 0,
			backend,
			currentRevision: () => interrupted.snapshotRevision,
		});
		expect(recommendation).toBeUndefined();
		expect(backend.calls).toBe(0);
	});

	it("does not call the decision backend after the harness requested wrap-up", async () => {
		const backend = new ScriptedBackend({
			...quiet,
			progress_state: choice("premature_completion"),
			announces_further_work: noul(0.95),
		});
		const wrappedUp = snapshot({ wrapUpRequested: true });
		const recommendation = await screenStopSnapshot(wrappedUp, {
			settings: settings("automatic"),
			sessionId: "semantic-stop",
			generation: 1,
			sequence: 2,
			agentKind: "main",
			isAdvisorSession: false,
			depth: 0,
			backend,
			currentRevision: () => wrappedUp.snapshotRevision,
		});
		expect(recommendation).toBeUndefined();
		expect(backend.calls).toBe(0);
	});

	it("shadow returns immediately without changing foreground behavior", async () => {
		const { recommendation, backend } = await run(
			{ ...quiet, progress_state: choice("premature_completion"), announces_further_work: noul(0.95) },
			"shadow",
		);
		expect(recommendation).toBeUndefined();
		expect(backend.calls).toBe(0);
	});

	it("rejects a result after the snapshot revision changes", async () => {
		const { recommendation } = await run(
			{ ...quiet, progress_state: choice("premature_completion"), announces_further_work: noul(0.95) },
			"automatic",
			{ currentRevision: () => "semantic-stop:2:3" },
		);
		expect(recommendation).toBeUndefined();
	});
	it("requires corroboration but not fabricated confidence for completion continuations", async () => {
		async function categorical(corroboration: number) {
			const source = new ScriptedBackend({
				...quiet,
				progress_state: { kind: "choice", candidateId: "premature_completion", confidenceKind: "self-report" },
				announces_further_work: noul(corroboration),
			});
			const completion: DecisionBackend = {
				...source,
				id: "completion",
				modelVersion: source.modelVersion,
				capabilities: { ...source.capabilities, confidenceKind: "self-report" },
				status: () => ({ ...source.status(), id: "completion" }),
				evaluate: async (request, context) => {
					const result = await source.evaluate(request, context);
					result.provenance.backend = "completion";
					return result;
				},
			};
			const configured = settings("automatic");
			cfgDecisionBackend.override(configured, "completion");
			return (await run({}, "automatic", { settings: configured, backend: completion })).recommendation;
		}
		expect(await categorical(0)).toMatchObject({ kind: "silent", binding: false });
		expect(await categorical(0.95)).toMatchObject({ kind: "continuation", binding: true });
	});
});

afterEach(() => vi.restoreAllMocks());
it("cannot promote a globally advisory stop screen through project settings", async () => {
	const s = settings("suggest");
	cfgDecisionAdvisorScreenMode.set(s, "suggest");
	vi.spyOn(s, "getProjectSettings").mockReturnValue({ decision: { advisorScreen: { mode: "automatic" } } });
	cfgDecisionAdvisorScreenMode.override(s, "automatic");
	const { recommendation } = await run(
		{ ...quiet, progress_state: choice("premature_completion"), announces_further_work: noul(0.95) },
		"suggest",
		{ settings: s },
	);
	expect(recommendation).toMatchObject({ kind: "continuation", binding: false });
});
