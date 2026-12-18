import { describe, expect, it } from "bun:test";
import { MINI, SONNET, turn, useRetryFallbackHarness } from "./helpers/retry-fallback-harness";

const waitFirst = { "retry.waitForUsageReset": true, "retry.rateLimitWalksChain": false };
const quota = (retryAfterMs: number) => ({
	throw: `429 rate_limit_error: account usage limit reached retry-after-ms=${retryAfterMs}`,
});

/** Runs one turn and returns the wall-clock window the provider's relative hint was parsed in. */
async function timedTurn(run: Promise<void>): Promise<{ before: number; after: number }> {
	const before = Date.now();
	await run;
	return { before, after: Date.now() };
}

describe("provider quota reset on retry events", () => {
	const h = useRetryFallbackHarness();

	it("advertises the stated reset when a rate limit's wait exceeds the delay cap", async () => {
		const { session, requested, events } = h.fallback({
			settings: { "retry.maxDelayMs": 50 },
			respond: { [SONNET]: { throw: "429 Too many requests: rate limit exceeded retry-after-ms=600000" } },
		});
		const { before, after } = await timedTurn(turn(session));
		expect(requested).toEqual([SONNET]);
		const end = events("auto_retry_end").at(-1);
		expect(end?.success).toBe(false);
		expect(end?.quotaResetAtMs).toBeGreaterThanOrEqual(before + 600_000);
		expect(end?.quotaResetAtMs).toBeLessThanOrEqual(after + 600_000);
	});

	it("carries the reset on the pending wait and on the exhausted end", async () => {
		const { session, requested, events } = h.fallback({
			settings: { ...waitFirst, "retry.maxRetries": 1 },
			respond: { [SONNET]: quota(300) },
		});
		const { before, after } = await timedTurn(turn(session));
		expect(requested).toEqual([SONNET, SONNET]);
		const start = events("auto_retry_start")[0];
		expect(start?.quotaResetAtMs).toBeGreaterThanOrEqual(before + 300);
		expect(start?.quotaResetAtMs).toBeLessThanOrEqual(after);
		const end = events("auto_retry_end").at(-1);
		expect(end?.success).toBe(false);
		expect(end?.quotaResetAtMs).toBeGreaterThan(start?.quotaResetAtMs ?? Infinity);
		expect(end?.quotaResetAtMs).toBeLessThanOrEqual(after + 300);
	});

	it("never dates a reset from the heuristic backoff of a hintless rate limit", async () => {
		const { session, events } = h.fallback({
			settings: { "retry.maxDelayMs": 50, "retry.maxRetries": 0 },
			respond: { [SONNET]: { throw: "429 Too many requests: rate limit exceeded" } },
		});
		await turn(session);
		const end = events("auto_retry_end").at(-1);
		expect(end?.success).toBe(false);
		expect(end).not.toHaveProperty("quotaResetAtMs");
	});

	it("never offers a billing cap a reset, even with a stated retry-after", async () => {
		const { session, events } = h.fallback({
			settings: { "retry.maxDelayMs": 50, "retry.maxRetries": 0 },
			respond: {
				[SONNET]: {
					throw: "429 You exceeded your current quota (type=insufficient_quota) retry-after-ms=600000",
				},
			},
		});
		await turn(session);
		const end = events("auto_retry_end").at(-1);
		expect(end?.success).toBe(false);
		expect(end).not.toHaveProperty("quotaResetAtMs");
	});

	it("never offers a server error a reset, even with a stated retry-after", async () => {
		const { session, requested, events } = h.fallback({
			settings: { "retry.maxRetries": 1 },
			respond: { [SONNET]: { throw: "503 Service Unavailable: overloaded retry-after-ms=20" } },
		});
		await turn(session);
		expect(requested).toEqual([SONNET, SONNET]);
		expect(events("auto_retry_start")[0]).not.toHaveProperty("quotaResetAtMs");
		const end = events("auto_retry_end").at(-1);
		expect(end?.success).toBe(false);
		expect(end).not.toHaveProperty("quotaResetAtMs");
	});

	it("drops the reset from a cancelled wait's end", async () => {
		const { session, requested, events } = h.fallback({
			settings: waitFirst,
			respond: { [SONNET]: quota(11_180_001) },
		});
		session.subscribe(event => {
			if (event.type === "auto_retry_start") session.abortRetry();
		});
		await turn(session);
		expect(requested).toEqual([SONNET]);
		expect(events("auto_retry_start")[0]?.quotaResetAtMs).toBeGreaterThan(Date.now());
		const end = events("auto_retry_end").at(-1);
		expect(end).toMatchObject({ success: false, finalError: "Retry cancelled" });
		expect(end).not.toHaveProperty("quotaResetAtMs");
	});

	it("keeps an immediate fallback switch free of a reset", async () => {
		const { session, requested, events } = h.fallback({
			chains: [MINI],
			settings: { ...waitFirst, "retry.rateLimitWalksChain": true },
			respond: { [SONNET]: quota(80) },
		});
		await turn(session);
		expect(requested).toEqual([SONNET, MINI]);
		expect(events("auto_retry_start")[0]).not.toHaveProperty("quotaResetAtMs");
		const end = events("auto_retry_end").at(-1);
		expect(end?.success).toBe(true);
		expect(end).not.toHaveProperty("quotaResetAtMs");
	});
});
