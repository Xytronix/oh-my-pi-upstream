import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { Settings, resetSettingsForTest } from "../../src/config/settings";
import { buildDecisionResult } from "../../src/decision/result";
import { routeUserSteer, type SteerRoutingContext, type SteerRoutingFacts } from "../../src/decision/steer-routing";
import type { DecisionEntryContext } from "../../src/decision";
import type { DecisionBackend, DecisionRequest, DecisionResult } from "../../src/decision/types";
import { cfgDecisionSteerRoutingMaxStateBytes } from "@oh-my-pi/pi-coding-agent/decision/settings";

const DEFAULT_FACTS: SteerRoutingFacts = {
	currentToolNames: ["read"],
	lastAssistantSummary: "Inspecting the current implementation.",
	toolInFlight: true,
	turnProgress: { assistantMessageCount: 1, toolCallCount: 2, elapsedMs: 500 },
	todoCounts: { open: 2, closed: 1 },
	previousTurnErrored: false,
};

type Answers = { needsChange: number; independentFollowOn: number };

type BackendOptions = {
	answers?: Answers;
	error?: DecisionResult["error"];
	pending?: boolean;
};

function backend(options: BackendOptions = {}): DecisionBackend & { calls: number; requests: DecisionRequest[] } {
	const fixture: DecisionBackend & { calls: number; requests: DecisionRequest[] } = {
		id: "typesafe",
		modelVersion: "steer-fixture",
		calls: 0,
		requests: [],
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
			callsThisSession: fixture.calls,
			spendThisSessionUsd: 0,
		}),
		evaluate: async (request, context): Promise<DecisionResult> => {
			fixture.calls++;
			fixture.requests.push(request);
			if (options.pending) await Promise.withResolvers<never>().promise;
			const results = Object.fromEntries(
				request.questions.map(question => {
					const noul =
						question.id === "needs_change_in_flight"
							? (options.answers?.needsChange ?? 0)
							: (options.answers?.independentFollowOn ?? 0);
					return [
						question.id,
						{
							questionId: question.id,
							version: question.version,
							abstained: false,
							answer: { kind: "noul" as const, noul, confidenceKind: "none" as const },
						},
					];
				}),
			);
			return buildDecisionResult({
				request,
				backend: "typesafe",
				modelVersion: "steer-fixture",
				results,
				startedAtMs: Date.now(),
				deadlineMs: context.config.deadlineMs,
				error: options.error,
			});
		},
	};
	return fixture;
}

function holdBackendResult(decisionBackend: DecisionBackend): { started: Promise<void>; release: () => void } {
	const started = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const evaluate = decisionBackend.evaluate;
	let holdNext = true;
	decisionBackend.evaluate = async (request, context) => {
		const hold = holdNext;
		holdNext = false;
		const result = await evaluate(request, context);
		if (hold) {
			started.resolve();
			await released.promise;
		}
		return result;
	};
	return { started: started.promise, release: () => released.resolve() };
}

function hostSnapshot(settings: Settings): HostSnapshot {
	return {
		snapshotId: "3:1:1",
		workspaceId: "steer-routing-test",
		permissionScopeId: String(settings.revision),
		generation: 1,
		sequence: 1,
	};
}

interface HostSnapshot {
	snapshotId: string;
	workspaceId: string;
	permissionScopeId: string;
	generation: number;
	sequence: number;
}

function entry(
	settings: Settings,
	decisionBackend: DecisionBackend,
	overrides: Partial<DecisionEntryContext> = {},
): SteerRoutingContext {
	return {
		entry: {
			settings,
			sessionId: "steer-routing-test",
			generation: 1,
			sequence: 1,
			agentKind: "main",
			isAdvisorSession: false,
			depth: 0,
			backend: decisionBackend,
			...overrides,
		},
		facts: DEFAULT_FACTS,
	};
}

function settings(mode: "off" | "shadow" | "suggest" | "automatic" = "automatic", deadlineMs = 900): Settings {
	return Settings.isolated({
		"decision.backend": "typesafe",
		"decision.steerRouting.mode": mode,
		"decision.steerRouting.log": "off",
		"decision.steerRouting.deadlineMs": deadlineMs,
	});
}

afterEach(() => resetSettingsForTest());

describe("steer routing", () => {
	it("keeps the shipped steer behavior when the feature is off without calling a backend", async () => {
		const decisionBackend = backend({ answers: { needsChange: 0, independentFollowOn: 1 } });
		const result = await routeUserSteer("add a separate follow-up", entry(settings("off"), decisionBackend));
		expect(result).toMatchObject({ route: "steer", applied: true, mode: "off", reason: "disabled" });
		expect(decisionBackend.calls).toBe(0);
	});

	it("bypasses the backend for an explicit stop or correction imperative", async () => {
		const decisionBackend = backend({ answers: { needsChange: 0, independentFollowOn: 1 } });
		const result = await routeUserSteer("stop", entry(settings(), decisionBackend));
		expect(result).toMatchObject({ route: "steer", applied: true, reason: "policy_gate" });
		expect(decisionBackend.calls).toBe(0);
	});

	it("steers a correction that must change work in flight", async () => {
		const decisionBackend = backend({ answers: { needsChange: 0.9, independentFollowOn: 0.1 } });
		const result = await routeUserSteer("Use the other file instead", entry(settings(), decisionBackend));
		expect(result).toMatchObject({ route: "steer", applied: true, mode: "automatic", reason: "applied" });
		expect(result.nouls).toEqual({ needsChange: 0.9, independentFollowOn: 0.1 });
	});

	it("queues independent follow-on work against the current host snapshot without changing request identity", async () => {
		const configured = settings();
		const snapshot = hostSnapshot(configured);
		const decisionBackend = backend({ answers: { needsChange: 0.1, independentFollowOn: 0.9 } });
		const result = await routeUserSteer(
			"After that, update the changelog",
			entry(configured, decisionBackend, { currentSnapshot: () => ({ ...snapshot }) }),
		);
		expect(result).toMatchObject({ route: "queue", applied: true, mode: "automatic", reason: "applied" });
		const state = decisionBackend.requests[0]!.state;
		expect(state.snapshotId).toBe(
			createHash("sha256")
				.update(`1:1:${JSON.stringify(state.payload)}`)
				.digest("hex"),
		);
		expect(state.permissionScopeId).toBe(
			createHash("sha256").update(JSON.stringify(DEFAULT_FACTS.currentToolNames)).digest("hex"),
		);
	});

	it.each([
		{
			name: "session generation",
			change: (snapshot: HostSnapshot) => ({ ...snapshot, snapshotId: "4:1:1" }),
		},
		{
			name: "workspace",
			change: (snapshot: HostSnapshot) => ({ ...snapshot, workspaceId: "another-session" }),
		},
		{
			name: "settings revision",
			change: (snapshot: HostSnapshot) => ({
				...snapshot,
				permissionScopeId: String(Number(snapshot.permissionScopeId) + 1),
			}),
		},
		{
			name: "prompt generation",
			change: (snapshot: HostSnapshot) => ({ ...snapshot, generation: snapshot.generation + 1 }),
		},
		{
			name: "prompt sequence",
			change: (snapshot: HostSnapshot) => ({ ...snapshot, sequence: snapshot.sequence + 1 }),
		},
		{ name: "departed session", change: (_snapshot: HostSnapshot) => undefined },
	])("retains steer when the $name changes while a queue decision is in flight", async ({ change }) => {
		const configured = settings();
		let snapshot: HostSnapshot | undefined = hostSnapshot(configured);
		const decisionBackend = backend({ answers: { needsChange: 0.1, independentFollowOn: 0.9 } });
		const held = holdBackendResult(decisionBackend);
		const routing = routeUserSteer(
			"After that, update the changelog",
			entry(configured, decisionBackend, { currentSnapshot: () => snapshot }),
		);
		await held.started;
		snapshot = change(snapshot!);
		held.release();
		expect(await routing).toMatchObject({ route: "steer", reason: "stale_snapshot" });
		expect(decisionBackend.calls).toBe(1);
	});

	it("rejects a decision when its original host snapshot was unavailable", async () => {
		const configured = settings();
		let snapshot: HostSnapshot | undefined = undefined;
		const decisionBackend = backend({ answers: { needsChange: 0.1, independentFollowOn: 0.9 } });
		const held = holdBackendResult(decisionBackend);
		const routing = routeUserSteer(
			"After that, update the changelog",
			entry(configured, decisionBackend, { currentSnapshot: () => snapshot }),
		);
		await held.started;
		snapshot = hostSnapshot(configured);
		held.release();
		expect(await routing).toMatchObject({ route: "steer", reason: "stale_snapshot" });
	});

	it("retains steer when the caller aborts an in-flight queue decision", async () => {
		const configured = settings();
		const controller = new AbortController();
		const decisionBackend = backend({ answers: { needsChange: 0.1, independentFollowOn: 0.9 } });
		const held = holdBackendResult(decisionBackend);
		const routing = routeUserSteer(
			"After that, update the changelog",
			entry(configured, decisionBackend, {
				currentSnapshot: () => hostSnapshot(configured),
				signal: controller.signal,
			}),
		);
		await held.started;
		controller.abort();
		held.release();
		expect(await routing).toMatchObject({ route: "steer", reason: "cancelled" });
	});

	it("detects host mutations when the snapshot callback reuses a mutable object", async () => {
		const configured = settings();
		const snapshot = hostSnapshot(configured);
		const decisionBackend = backend({ answers: { needsChange: 0.1, independentFollowOn: 0.9 } });
		const held = holdBackendResult(decisionBackend);
		const routing = routeUserSteer(
			"After that, update the changelog",
			entry(configured, decisionBackend, { currentSnapshot: () => snapshot }),
		);
		await held.started;
		snapshot.permissionScopeId = String(Number(snapshot.permissionScopeId) + 1);
		held.release();
		expect(await routing).toMatchObject({ route: "steer", reason: "stale_snapshot" });
	});

	it("keeps concurrent decision payload identities local when responses arrive out of order", async () => {
		const configured = settings();
		const decisionBackend = backend({ answers: { needsChange: 0.1, independentFollowOn: 0.9 } });
		const held = holdBackendResult(decisionBackend);
		const context = entry(configured, decisionBackend, { currentSnapshot: () => hostSnapshot(configured) });
		const first = routeUserSteer("After that, update the changelog", context);
		await held.started;
		const second = await routeUserSteer("After that, update the release notes", context);
		expect(second).toMatchObject({ route: "queue", reason: "applied" });
		held.release();
		expect(await first).toMatchObject({ route: "queue", reason: "applied" });
		expect(decisionBackend.requests).toHaveLength(2);
		expect(decisionBackend.requests[0]!.state.snapshotId).not.toBe(decisionBackend.requests[1]!.state.snapshotId);
	});

	it("returns a suggestion without applying it", async () => {
		const decisionBackend = backend({ answers: { needsChange: 0.1, independentFollowOn: 0.9 } });
		const result = await routeUserSteer(
			"After that, update the changelog",
			entry(settings("suggest"), decisionBackend),
		);
		expect(result).toMatchObject({ route: "queue", applied: false, mode: "suggest", reason: "suggest_only" });
	});

	it.each([
		{
			name: "backend failure",
			options: { error: { kind: "transport" as const, retryable: false } },
			settings: settings(),
			reason: "validation_failed",
		},
		{
			name: "deadline",
			options: { pending: true },
			settings: settings("automatic", 5),
			reason: "deadline_exceeded",
		},
		{
			name: "low confidence",
			options: { answers: { needsChange: 0.1, independentFollowOn: 0.1 } },
			settings: settings(),
			reason: "abstain_low_confidence",
		},
	] as const)(
		"falls back to steer with an abstention reason for $name",
		async ({ options, settings: configured, reason }) => {
			const decisionBackend = backend(options);
			const result = await routeUserSteer("continue with the current work", entry(configured, decisionBackend));
			expect(result.route).toBe("steer");
			expect(result.applied).toBe(true);
			expect(result.reason).toBe(reason);
		},
	);

	it("caps redacted state and never sends tool output or file contents", async () => {
		const decisionBackend = backend({ answers: { needsChange: 0.1, independentFollowOn: 0.9 } });
		const facts: SteerRoutingFacts = {
			...DEFAULT_FACTS,
			lastAssistantSummary: "Progress line only",
		};
		const configured = settings();
		const result = await routeUserSteer("x".repeat(100_000), { ...entry(configured, decisionBackend), facts });
		const state = decisionBackend.requests[0]?.state;
		expect(result.route).toBe("queue");
		expect(state).toBeDefined();
		expect(state!.bytes).toBeLessThanOrEqual(cfgDecisionSteerRoutingMaxStateBytes.get(configured));
		const serialized = JSON.stringify(state!.payload);
		expect(serialized).toContain("Progress line only");
		expect(serialized).not.toContain("toolOutput");
	});
});
