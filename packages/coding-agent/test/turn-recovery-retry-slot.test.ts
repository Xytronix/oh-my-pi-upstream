import { describe, expect, it } from "bun:test";
import type { ExecutionSlot } from "@oh-my-pi/pi-coding-agent/task/execution-slot";
import { bundled, MINI, SONNET, turn, useRetryFallbackHarness } from "./helpers/retry-fallback-harness";

const waitFirst = { "retry.waitForUsageReset": true, "retry.rateLimitWalksChain": false };
const longReset = { throw: "429 rate_limit_error: account usage limit reached retry-after-ms=11180001" };
const shortReset = { throw: "429 rate_limit_error: account usage limit reached retry-after-ms=80" };

/** A slot whose reacquire waits until the test admits it, rejecting when its signal aborts first. */
function gatedSlot() {
	const calls: string[] = [];
	const admitted = Promise.withResolvers<void>();
	const queued = Promise.withResolvers<AbortSignal>();
	const slot: ExecutionSlot = {
		release: () => {
			calls.push("release");
		},
		reacquire: signal => {
			calls.push("reacquire");
			queued.resolve(signal);
			const { promise, resolve, reject } = Promise.withResolvers<void>();
			signal.addEventListener("abort", () => reject(signal.reason), { once: true });
			void admitted.promise.then(resolve);
			return promise;
		},
	};
	return { calls, slot, admit: () => admitted.resolve(), queued: queued.promise };
}

describe("retry waits free the run's execution slot", () => {
	const h = useRetryFallbackHarness();

	it("sends a long reset's retry only once the slot is held again, even after a model-switch wake", async () => {
		const { session, requested, events } = h.fallback({
			chains: [MINI],
			settings: { ...waitFirst, "retry.fallbackOn": "except-usage-limit" },
			respond: { [SONNET]: longReset },
		});
		const gate = gatedSlot();
		session.executionSlot = gate.slot;
		const waiting = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_retry_start") waiting.resolve();
		});
		const running = turn(session);
		await waiting.promise;
		await session.setModel(bundled(MINI));
		const signal = await gate.queued;
		// The wake aborted the sleep, not the admission wait: nothing went out while queued.
		expect(signal.aborted).toBe(false);
		expect(requested).toEqual([SONNET]);
		gate.admit();
		await running;
		expect(gate.calls).toEqual(["release", "reacquire"]);
		expect(requested).toEqual([SONNET, MINI]);
		expect(events("auto_retry_end").at(-1)?.success).toBe(true);
	});

	it("a cancel while queued for the slot ends the retry without sending it", async () => {
		const { session, requested, events } = h.fallback({
			chains: [MINI],
			settings: { ...waitFirst, "retry.fallbackOn": "except-usage-limit" },
			respond: { [SONNET]: longReset },
		});
		const gate = gatedSlot();
		session.executionSlot = gate.slot;
		const waiting = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_retry_start") waiting.resolve();
		});
		const running = turn(session);
		await waiting.promise;
		await session.setModel(bundled(MINI));
		const signal = await gate.queued;
		session.abortRetry();
		await running;
		expect(signal.aborted).toBe(true);
		expect(requested).toEqual([SONNET]);
		expect(events("auto_retry_end").at(-1)).toMatchObject({ success: false, finalError: "Retry cancelled" });
	});

	it("keeps the slot through a short wait", async () => {
		const { session, requested } = h.fallback({
			settings: waitFirst,
			respond: { [SONNET]: [shortReset] },
		});
		const gate = gatedSlot();
		session.executionSlot = gate.slot;
		await turn(session);
		expect(requested).toEqual([SONNET, SONNET]);
		expect(gate.calls).toEqual([]);
	});
});
