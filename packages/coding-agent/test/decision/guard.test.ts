import { afterEach, describe, expect, it } from "bun:test";
import { DecisionGuard } from "@oh-my-pi/pi-coding-agent/decision/guard";
import {
	__resetDecisionConcurrencyForTesting,
	__resetDecisionRuntimeForTesting,
	decide,
} from "../../src/decision/index";
import type { DecisionCallContext } from "../../src/decision/types";
import { fakeBackend, testPolicy, testSettings } from "./fixtures";

function ctx(overrides: Partial<DecisionCallContext> = {}): DecisionCallContext {
	return {
		signal: AbortSignal.timeout(1000),
		deadlineAtMs: Date.now() + 1000,
		retries: 0,
		generation: 1,
		sequence: 1,
		sessionId: "session-1",
		agentKind: "main",
		isAdvisorSession: false,
		depth: 0,
		decisionDepth: 0,
		feature: "manual",
		config: {
			feature: "manual",
			mode: "automatic",
			backendId: "typesafe",
			model: "",
			deadlineMs: 1000,
			retries: 0,
			maxStateBytes: 1_000_000,
			concurrency: 1,
			spendCapUsd: 1,
			fallback: "existing",
			log: "decisions",
		},
		...overrides,
	};
}

afterEach(() => {
	__resetDecisionConcurrencyForTesting();
});

describe("DecisionGuard", () => {
	it("refuses async descendants without blocking the next independent call", async () => {
		const guard = new DecisionGuard({ maxDepth: 0 });
		expect(guard.check(ctx()).allowed).toBe(true);
		await expect(
			guard.run(1, async () => {
				await Promise.resolve();
				expect(guard.check(ctx()).allowed).toBe(false);
				throw new Error("backend failed");
			}),
		).rejects.toThrow("backend failed");
		expect(guard.check(ctx()).allowed).toBe(true);
	});

	it("clamps decision-caused spawns at the ceiling while preserving shadow", () => {
		const guard = new DecisionGuard({ maxDepth: 0, maxSpawnDepth: 1 });
		expect(guard.check(ctx({ decisionDepth: 1 })).allowed).toBe(false);
		expect(guard.check(ctx({ decisionDepth: 1, config: { ...ctx().config, mode: "shadow" } })).allowed).toBe(true);
	});

	it("uses explicit call depth even in a different session", () => {
		const guard = new DecisionGuard();
		expect(guard.check(ctx({ sessionId: "other", depth: 1 })).allowed).toBe(false);
	});

	it("guards advisor origin without disabling ordinary subagents", () => {
		const guard = new DecisionGuard();
		expect(guard.check(ctx({ isAdvisorSession: true })).allowed).toBe(false);
		expect(guard.check(ctx({ agentKind: "sub" })).allowed).toBe(true);
	});
});

describe("decide() recursion guard", () => {
	it("evaluates overlapping same-session siblings while refusing actual async recursion", async () => {
		const settings = testSettings({
			"decision.backend": "typesafe",
			"decision.manual.mode": "automatic",
			"decision.manual.concurrency": 2,
			"decision.manual.deadlineMs": 1000,
			"decision.maxDepth": 0,
		});
		__resetDecisionRuntimeForTesting(settings);
		const policy = testPolicy();
		const firstEntered = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		let first = true;
		let inner: Awaited<ReturnType<typeof decide>> | undefined;
		const backend = fakeBackend({
			answer: {
				kind: "choice",
				candidateId: "cand-a",
				probabilities: { a: 1 },
				confidence: 1,
				confidenceKind: "distribution",
			},
		});
		const entry = {
			settings,
			sessionId: "session-1",
			generation: 1,
			sequence: 1,
			agentKind: "main" as const,
			isAdvisorSession: false,
			depth: 0,
		};
		const reentrant = {
			...backend,
			evaluate: async (
				req: Parameters<typeof backend.evaluate>[0],
				callCtx: Parameters<typeof backend.evaluate>[1],
			) => {
				if (first) {
					first = false;
					firstEntered.resolve();
					await releaseFirst.promise;
				} else {
					await Promise.resolve();
					// Reusing depth=0 cannot erase the active decision ancestry.
					inner = await decide(policy, "x", { ...entry, backend });
				}
				return backend.evaluate(req, callCtx);
			},
		};
		const firstCall = decide(policy, "x", { ...entry, backend: reentrant });
		await firstEntered.promise;
		let second: Awaited<ReturnType<typeof decide>>;
		try {
			second = await decide(policy, "x", { ...entry, backend: reentrant });
		} finally {
			releaseFirst.resolve();
		}
		const firstOutcome = await firstCall;
		expect(firstOutcome.applied).toBe("cand-a");
		expect(second.applied).toBe("cand-a");
		expect(inner?.reason).toBe("recursion_guard");
		expect(inner?.applied).toBe("existing");
	});
});
