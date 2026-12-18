import { expect, it, vi } from "bun:test";
import { decide, type DecisionEntryContext } from "../../src/decision";
import { fakeBackend, testPolicy, testSettings } from "./fixtures";

it("delivers shadow outcomes only after the foreground boundary", async () => {
	vi.useFakeTimers();
	try {
		const observed = Promise.withResolvers<unknown>();
		let delivered = false;
		const entry: DecisionEntryContext = {
			settings: testSettings({ "decision.backend": "typesafe", "decision.manual.mode": "shadow" }),
			sessionId: "shadow",
			generation: 0,
			sequence: 1,
			agentKind: "main",
			isAdvisorSession: false,
			depth: 0,
			backend: fakeBackend({
				answer: {
					kind: "choice",
					candidateId: "cand-a",
					probabilities: { a: 1 },
					confidence: 1,
					confidenceKind: "distribution",
				},
			}),
			onShadowResult: outcome => {
				delivered = true;
				observed.resolve(outcome);
			},
		};
		const foreground = await decide(testPolicy(), "request", entry);
		expect(foreground.reason).toBe("shadow_only");
		expect(delivered).toBe(false);
		vi.advanceTimersByTime(1);
		const outcome = await observed.promise;
		expect(outcome).toMatchObject({ proposed: "cand-a", reason: "shadow_only" });
		expect(outcome).not.toHaveProperty("applied");
	} finally {
		vi.useRealTimers();
	}
});
