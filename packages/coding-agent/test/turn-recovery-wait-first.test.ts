import { describe, expect, it } from "bun:test";
import { bundled, MINI, SONNET, turn, useRetryFallbackHarness } from "./helpers/retry-fallback-harness";

const waitFirst = { "retry.waitForUsageReset": true, "retry.rateLimitWalksChain": false };
const quota = { throw: "429 rate_limit_error: account usage limit reached retry-after-ms=80" };

describe("wait-first rate-limit recovery", () => {
	const h = useRetryFallbackHarness();
	it.each([quota.throw, "429 Too many requests: rate limit exceeded retry-after-ms=80"])(
		"honors a stated reset past the delay cap before considering the chain: %s",
		async error => {
			const { session, requested, events } = h.fallback({
				chains: [MINI],
				settings: { ...waitFirst, "retry.maxDelayMs": 50 },
				respond: { [SONNET]: [{ throw: error }] },
			});
			await turn(session);
			expect(requested).toEqual([SONNET, SONNET]);
			expect(events("auto_retry_start")[0]?.delayMs).toBeGreaterThan(50);
		},
	);

	it("reaches the approved fallback when the same-model retry budget is spent", async () => {
		const { session, requested } = h.fallback({
			chains: [MINI],
			settings: { ...waitFirst, "retry.maxRetries": 1 },
			respond: { [SONNET]: quota },
		});
		await turn(session);
		expect(requested).toEqual([SONNET, SONNET, MINI]);
	});

	it("still supports an immediate configured chain", async () => {
		const { session, requested } = h.fallback({
			chains: [MINI],
			settings: { ...waitFirst, "retry.rateLimitWalksChain": true },
			respond: { [SONNET]: quota },
		});
		await turn(session);
		expect(requested).toEqual([SONNET, MINI]);
	});

	it("an explicit switch wakes a long reset without cancelling the pending turn", async () => {
		const { session, requested, events } = h.fallback({
			chains: [MINI],
			settings: { ...waitFirst, "retry.fallbackOn": "except-usage-limit" },
			respond: { [SONNET]: { throw: "429 rate_limit_error: account usage limit reached retry-after-ms=11180001" } },
		});
		const waiting = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_retry_start") waiting.resolve();
		});
		const running = turn(session);
		await waiting.promise;
		await session.setModel(bundled(MINI));
		await running;
		expect(requested).toEqual([SONNET, MINI]);
		expect(events("auto_retry_end").at(-1)?.success).toBe(true);
	});
});
