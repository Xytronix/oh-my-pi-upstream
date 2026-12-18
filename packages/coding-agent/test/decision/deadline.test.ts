import { afterEach, describe, expect, it } from "bun:test";
import {
	__resetDecisionConcurrencyForTesting,
	decide,
	getDecisionRuntime,
	type DecisionEntryContext,
} from "../../src/decision/index";
import { DecisionBreaker } from "../../src/decision/breaker";
import type { DecisionLogRecord, DecisionResult } from "../../src/decision/types";
import { choiceQuestion, fakeBackend, testPolicy, testResult, testSettings, testState } from "./fixtures";
import {
	cfgDecisionLog,
	cfgDecisionManualDeadlineMs,
	cfgDecisionManualLog,
	cfgDecisionManualMode,
	cfgDecisionManualRetries,
	cfgDecisionTypesafeApiKey,
} from "../../src/decision/settings";

// These integration cases exercise AbortSignal.timeout(), whose platform deadline
// is not controlled by Bun's fake JS timers. Backend completion uses deferred
// promises; real timers below are limited to deadline probes and failure releases.

const answer = {
	kind: "choice",
	candidateId: "cand-a",
	probabilities: { a: 1 },
	confidence: 1,
	confidenceKind: "distribution",
} as const;

function entry(overrides: Partial<DecisionEntryContext> = {}): DecisionEntryContext {
	return {
		settings: testSettings({ "decision.backend": "typesafe", "decision.manual.mode": "automatic" }),
		sessionId: "lifecycle",
		generation: 1,
		sequence: 1,
		agentKind: "main",
		isAdvisorSession: false,
		depth: 0,
		backend: fakeBackend({ answer }),
		...overrides,
	};
}

function defer<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>(done => {
		resolve = done;
	});
	return { promise, resolve };
}

const successfulResult = () => testResult({ pick: { questionId: "pick", version: 1, abstained: false, answer } });

afterEach(() => __resetDecisionConcurrencyForTesting());

describe("decide lifecycle under one entry deadline", () => {
	it("keeps backend off inert before state building and journaling", async () => {
		let built = 0;
		const records: unknown[] = [];
		const ctx = entry({ settings: testSettings() });
		ctx.sink = {
			appendCustomEntry: (_kind, record) => {
				records.push(record);
				return "j";
			},
		};
		const outcome = await decide(
			testPolicy({
				buildState: () => {
					built++;
					return testState();
				},
			}),
			"x",
			ctx,
		);
		expect(outcome).toEqual({ applied: "existing", reason: "disabled" });
		expect(built).toBe(0);
		expect(records).toEqual([]);
	});

	it("bounds a backend's retries without starting a second retry budget", async () => {
		const ctx = entry();
		cfgDecisionManualDeadlineMs.set(ctx.settings, 60);
		cfgDecisionManualRetries.set(ctx.settings, 10);
		let attempts = 0;
		let evaluations = 0;
		ctx.backend = {
			...fakeBackend(),
			evaluate: async (_req, call) => {
				evaluations++;
				for (let n = 0; n <= call.retries && !call.signal.aborted; n++) {
					attempts++;
					await new Promise<void>(resolve => {
						const timer = setTimeout(resolve, 30);
						call.signal.addEventListener(
							"abort",
							() => {
								clearTimeout(timer);
								resolve();
							},
							{ once: true },
						);
					});
				}
				return successfulResult();
			},
		};
		const started = performance.now();
		const outcome = await decide(testPolicy(), "x", ctx);
		expect(outcome.reason).toBe("deadline_exceeded");
		expect(evaluations).toBe(1);
		expect(attempts).toBeLessThanOrEqual(3);
		expect(performance.now() - started).toBeLessThan(200);
	});

	it("does not retry a backend that exhausted its own attempt budget", async () => {
		const backend = fakeBackend({ error: { kind: "transport", retryable: true } });
		const ctx = entry({ backend });
		cfgDecisionManualRetries.set(ctx.settings, 4);
		await decide(testPolicy(), "x", ctx);
		expect(backend.calls).toBe(1);
	});

	it("returns at the deadline even when the backend ignores cancellation", async () => {
		const pending = defer<DecisionResult>();
		const ctx = entry({ backend: { ...fakeBackend(), evaluate: () => pending.promise } });
		cfgDecisionManualDeadlineMs.set(ctx.settings, 30);
		const running = decide(testPolicy(), "x", ctx);
		// A safety release makes the pre-fix failure bounded instead of hanging the test runner.
		const release = setTimeout(() => pending.resolve(successfulResult()), 250);
		const started = performance.now();
		try {
			expect((await running).reason).toBe("deadline_exceeded");
			expect(performance.now() - started).toBeLessThan(150);
		} finally {
			clearTimeout(release);
			pending.resolve(successfulResult());
		}
	});

	it("discards a late result after caller abort without invoking fallback or counting failure", async () => {
		const abort = new AbortController();
		const started = defer<void>();
		const pending = defer<DecisionResult>();
		const ctx = entry({
			signal: abort.signal,
			backend: {
				...fakeBackend(),
				evaluate: () => {
					started.resolve();
					return pending.promise;
				},
			},
		});
		let fallbacks = 0;
		let applied = 0;
		const running = decide(
			testPolicy({
				fallback: () => {
					fallbacks++;
					return { applied: "unexpected", reason: "applied" };
				},
				decide: () => {
					applied++;
					return { applied: "unexpected", reason: "applied" };
				},
			}),
			"x",
			ctx,
		);
		await started.promise;
		abort.abort();
		pending.resolve(successfulResult());
		expect(await running).toMatchObject({ reason: "cancelled", applied: undefined });
		expect(applied).toBe(0);
		expect(fallbacks).toBe(0);
		expect(getDecisionRuntime(ctx.settings).breaker.peek("manual", "typesafe")).toBe("closed");
	});

	it("rejects a snapshot that changes at apply time, after the policy runs", async () => {
		let state = testState();
		let fallbacks = 0;
		const outcome = await decide(
			testPolicy({
				buildState: () => state,
				decide: () => {
					state = { ...state, permissionScopeId: "new-permissions" };
					return { applied: "cand-a", reason: "applied" };
				},
				fallback: () => {
					fallbacks++;
					return { applied: "unexpected", reason: "applied" };
				},
			}),
			"x",
			entry(),
		);
		expect(outcome.reason).toBe("stale_snapshot");
		expect(outcome.applied).toBeUndefined();
		expect(fallbacks).toBe(0);
	});

	it("rechecks generation and sequence supplied by the caller before applying", async () => {
		const current = { ...testState(), generation: 1, sequence: 1 };
		const ctx = entry({ currentSnapshot: () => current });
		const outcome = await decide(
			testPolicy({
				decide: () => {
					current.sequence++;
					return { applied: "cand-a", reason: "applied" };
				},
			}),
			"x",
			ctx,
		);
		expect(outcome.reason).toBe("stale_snapshot");
		expect(outcome.applied).toBeUndefined();
	});

	it("includes synchronous state assembly in the same deadline", async () => {
		let now = 0;
		const backend = fakeBackend({ answer });
		const ctx = entry({ backend, now: () => now });
		cfgDecisionManualDeadlineMs.set(ctx.settings, 20);
		const outcome = await decide(
			testPolicy({
				buildState: () => {
					now = 25;
					return testState();
				},
			}),
			"x",
			ctx,
		);
		expect(outcome.reason).toBe("deadline_exceeded");
		expect(backend.calls).toBe(0);
	});

	it("times out while waiting for a concurrency slot without calling the backend", async () => {
		const entered = defer<void>();
		const pending = defer<DecisionResult>();
		const first = entry({
			backend: {
				...fakeBackend(),
				evaluate: () => {
					entered.resolve();
					return pending.promise;
				},
			},
		});
		const running = decide(testPolicy(), "x", first);
		await entered.promise;
		const secondBackend = fakeBackend({ answer });
		const second = entry({ backend: secondBackend, sessionId: "another" });
		cfgDecisionManualDeadlineMs.set(second.settings, 30);
		const outcome = await decide(testPolicy(), "x", second);
		pending.resolve(successfulResult());
		await running;
		expect(outcome.reason).toBe("deadline_exceeded");
		expect(secondBackend.calls).toBe(0);
	});

	it("schedules shadow after the foreground return and never applies its proposal", async () => {
		const pending = defer<DecisionResult>();
		const recorded = defer<DecisionLogRecord>();
		let builds = 0;
		const ctx = entry({
			backend: { ...fakeBackend(), evaluate: () => pending.promise },
			sink: {
				appendCustomEntry: (_kind, value) => {
					recorded.resolve(structuredClone(value) as DecisionLogRecord);
					return "shadow-journal";
				},
			},
		});
		cfgDecisionManualMode.set(ctx.settings, "shadow");
		const running = decide(
			testPolicy({
				buildState: () => {
					builds++;
					return testState();
				},
			}),
			"x",
			ctx,
		);
		const safety = setTimeout(() => pending.resolve(successfulResult()), 250);
		try {
			const outcome = await running;
			expect(builds).toBe(0);
			expect(outcome).toEqual({ applied: "existing", reason: "shadow_only" });
			pending.resolve(successfulResult());
			const record = await recorded.promise;
			expect(record.applied).toEqual([]);
			expect(record.proposed).toEqual(["cand-a"]);
			expect(record.reason).toBe("shadow_only");
		} finally {
			clearTimeout(safety);
			pending.resolve(successfulResult());
		}
	});

	it.each([401, 402])("opens the breaker immediately on %s and consults it before the next call", async status => {
		const backend = fakeBackend({
			error: { kind: status === 401 ? "auth" : "quota", httpStatus: status, retryable: true },
		});
		const ctx = entry({ backend });
		await decide(testPolicy(), "x", ctx);
		const second = await decide(testPolicy(), "x", ctx);
		expect(second.reason).toBe("breaker_open");
		expect(backend.calls).toBe(1);
	});

	it("abstains incomplete-answer-set when the backend omitted a required question", async () => {
		const outcome = await decide(testPolicy(), "x", entry({ backend: fakeBackend() }));
		expect(outcome.reason).toBe("incomplete_answer_set");
		expect(outcome.applied).toBe("existing");
	});

	it("rejects invalid probabilities in automatic mode before an ungated policy can apply", async () => {
		const outcome = await decide(
			testPolicy(),
			"x",
			entry({ backend: fakeBackend({ answer: { ...answer, probabilities: { a: 0.1 } } }) }),
		);
		expect(outcome.reason).toBe("probabilities_unreliable");
		expect(outcome.applied).toBe("existing");
	});

	it("marks cache hits while rebinding provenance to the current snapshot", async () => {
		const backend = fakeBackend({ answer });
		const ctx = entry({ backend });
		let state = testState();
		const policy = testPolicy({ buildState: () => state, buildQuestions: () => [choiceQuestion()] });
		await decide(policy, "x", ctx);
		state = { ...state, snapshotId: "snap-2" };
		const outcome = await decide(policy, "x", ctx);
		expect(backend.calls).toBe(1);
		expect(outcome.result?.provenance).toMatchObject({ cacheHit: true, snapshotId: "snap-2" });
	});

	it("releases a half-open probe when apply-time state is stale", async () => {
		let clock = 0;
		const backend = fakeBackend({ answer });
		const ctx = entry({ backend });
		const runtime = getDecisionRuntime(ctx.settings);
		runtime.breaker = new DecisionBreaker({ failureThreshold: 1, cooldownMs: 1 }, () => clock);
		runtime.breaker.recordFailure("manual", "typesafe", { kind: "transport", retryable: true });
		clock = 2;
		let state = testState();
		await decide(
			testPolicy({
				buildState: () => state,
				decide: () => {
					state = { ...state, snapshotId: "moved" };
					return { applied: "cand-a", reason: "applied" };
				},
			}),
			"x",
			ctx,
		);
		expect((await decide(testPolicy(), "x", ctx)).reason).toBe("applied");
		expect(backend.calls).toBe(2);
	});

	it("releases a terminal breaker latch when the configured credential changes", async () => {
		const ctx = entry({ backend: fakeBackend({ error: { kind: "auth", httpStatus: 401, retryable: false } }) });
		await decide(testPolicy(), "x", ctx);
		cfgDecisionTypesafeApiKey.set(ctx.settings, "synthetic-replacement");
		ctx.backend = fakeBackend({ answer });
		expect((await decide(testPolicy(), "x", ctx)).reason).toBe("applied");
	});

	it("honours resolved per-feature log overrides", async () => {
		const entries: unknown[] = [];
		const ctx = entry({
			sink: {
				appendCustomEntry: (_kind, data) => {
					entries.push(data);
					return "journal";
				},
			},
		});
		cfgDecisionManualLog.set(ctx.settings, "off");
		await decide(testPolicy(), "x", ctx);
		expect(entries).toEqual([]);
		cfgDecisionLog.set(ctx.settings, "off");
		cfgDecisionManualLog.set(ctx.settings, "decisions");
		await decide(testPolicy(), "x", ctx);
		expect(entries).toHaveLength(1);
	});

	it("checks feature spend before another model call", async () => {
		const backend = fakeBackend({ answer });
		backend.status = () => ({
			id: "typesafe",
			configured: true,
			availability: "available",
			breaker: "closed",
			callsThisSession: 1,
			spendThisSessionUsd: 0.25,
			spendByFeatureUsd: { manual: 0.25 },
		});
		const outcome = await decide(testPolicy(), "x", entry({ backend }));
		expect(outcome.reason).toBe("spend_cap");
		expect(backend.calls).toBe(0);
	});
	it("does not treat missing backend confidence as automatic permission", async () => {
		const outcome = await decide(
			testPolicy(),
			"x",
			entry({
				backend: fakeBackend({ answer: { kind: "choice", candidateId: "cand-a", confidenceKind: "none" } }),
			}),
		);
		expect(outcome.reason).toBe("below_threshold");
		expect(outcome.applied).toBe("existing");
	});
});
