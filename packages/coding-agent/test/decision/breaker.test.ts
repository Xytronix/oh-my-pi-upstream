import { describe, expect, it } from "bun:test";
import {
	classifyBreakerSignal,
	DecisionBreaker,
	MODEL_MISMATCH_CODE,
} from "@oh-my-pi/pi-coding-agent/decision/breaker";

describe("classifyBreakerSignal", () => {
	it("never counts a user cancellation", () => {
		expect(classifyBreakerSignal({ kind: "cancelled", retryable: false })).toBe("ignore");
		expect(classifyBreakerSignal(undefined)).toBe("ignore");
	});

	it("treats credential and billing failures as terminal", () => {
		expect(classifyBreakerSignal({ kind: "auth", httpStatus: 401, retryable: false })).toBe("terminal-open");
		expect(classifyBreakerSignal({ kind: "quota", httpStatus: 402, retryable: false })).toBe("terminal-open");
		expect(classifyBreakerSignal({ kind: "transport", httpStatus: 403, retryable: true })).toBe("terminal-open");
	});

	it("opens only the feature on a pinned-model mismatch", () => {
		expect(classifyBreakerSignal({ kind: "validation", code: MODEL_MISMATCH_CODE, retryable: false })).toBe(
			"feature-open",
		);
	});

	it("counts transport, timeout, overload and validation faults", () => {
		expect(classifyBreakerSignal({ kind: "transport", retryable: true })).toBe("failure");
		expect(classifyBreakerSignal({ kind: "timeout", retryable: false })).toBe("failure");
		expect(classifyBreakerSignal({ kind: "overload", httpStatus: 529, retryable: true })).toBe("failure");
		expect(classifyBreakerSignal({ kind: "validation", httpStatus: 422, retryable: false })).toBe("failure");
	});
});

describe("DecisionBreaker", () => {
	it("opens after the failure threshold and blocks admission", () => {
		const breaker = new DecisionBreaker({ failureThreshold: 3, cooldownMs: 1000 });
		const transport = { kind: "transport" as const, retryable: true };
		expect(breaker.check("tools", "typesafe").allowed).toBe(true);
		expect(breaker.recordFailure("tools", "typesafe", transport)).toBe("closed");
		expect(breaker.recordFailure("tools", "typesafe", transport)).toBe("closed");
		expect(breaker.recordFailure("tools", "typesafe", transport)).toBe("open");
		expect(breaker.check("tools", "typesafe")).toEqual({ allowed: false, state: "open", global: false });
		// Another feature is untouched.
		expect(breaker.check("skills", "typesafe").allowed).toBe(true);
	});

	it("admits exactly halfOpenProbes after the cooldown, and closes on success", () => {
		let now = 0;
		const breaker = new DecisionBreaker({ failureThreshold: 1, cooldownMs: 100, halfOpenProbes: 1 }, () => now);
		breaker.recordFailure("tools", "typesafe", { kind: "transport", retryable: true });
		expect(breaker.check("tools", "typesafe").allowed).toBe(false);
		now = 100;
		expect(breaker.check("tools", "typesafe")).toEqual({ allowed: true, state: "half-open", global: false });
		// The single probe is in flight: no second probe.
		expect(breaker.check("tools", "typesafe")).toEqual({ allowed: false, state: "half-open", global: false });
		breaker.recordSuccess("tools", "typesafe");
		expect(breaker.check("tools", "typesafe")).toEqual({ allowed: true, state: "closed", global: false });
	});

	it("re-opens immediately when the half-open probe fails", () => {
		let now = 0;
		const breaker = new DecisionBreaker({ failureThreshold: 1, cooldownMs: 100, halfOpenProbes: 1 }, () => now);
		breaker.recordFailure("tools", "typesafe", { kind: "transport", retryable: true });
		now = 100;
		expect(breaker.check("tools", "typesafe").state).toBe("half-open");
		expect(breaker.recordFailure("tools", "typesafe", { kind: "transport", retryable: true })).toBe("open");
		expect(breaker.check("tools", "typesafe").allowed).toBe(false);
	});

	it("opens globally and instantly on 401/402, blocking every feature", () => {
		const breaker = new DecisionBreaker({ failureThreshold: 10 });
		expect(breaker.recordFailure("tools", "typesafe", { kind: "auth", httpStatus: 401, retryable: false })).toBe(
			"open",
		);
		expect(breaker.globalOpen).toBe(true);
		expect(breaker.check("skills", "typesafe")).toEqual({ allowed: false, state: "open", global: true });
		expect(breaker.peek("rerank", "completion")).toBe("open");
		expect(breaker.lastGlobalError?.httpStatus).toBe(401);
		// A settings/env change releases the latch (§5.7).
		breaker.resetGlobal();
		expect(breaker.check("skills", "typesafe").allowed).toBe(true);
	});

	it("opens the feature at once on a model mismatch without latching globally", () => {
		const breaker = new DecisionBreaker({ failureThreshold: 10 });
		expect(
			breaker.recordFailure("tools", "typesafe", {
				kind: "validation",
				code: MODEL_MISMATCH_CODE,
				retryable: false,
			}),
		).toBe("open");
		expect(breaker.globalOpen).toBe(false);
		expect(breaker.check("skills", "typesafe").allowed).toBe(true);
	});

	it("does not count an aborted call", () => {
		const breaker = new DecisionBreaker({ failureThreshold: 1 });
		expect(breaker.recordFailure("tools", "typesafe", { kind: "cancelled", retryable: false })).toBe("closed");
		expect(breaker.check("tools", "typesafe").allowed).toBe(true);
	});
});
