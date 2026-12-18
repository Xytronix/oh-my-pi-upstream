import { describe, expect, it } from "bun:test";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ExecutionSlot } from "@oh-my-pi/pi-coding-agent/task/execution-slot";
import {
	continueAfterQuotaExhaustion,
	QUOTA_RECOVERY_CUSTOM_TYPE,
	type QuotaRecoveryRun,
	readQuotaRecoveryJournal,
	settleQuotaRecovery,
} from "@oh-my-pi/pi-coding-agent/task/quota-recovery";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { isRecord } from "@oh-my-pi/pi-utils";

/** The session surface a quota continuation touches, with a failed tail and no model (no credential watch). */
function fakeSession(overrides: { autoRetry?: boolean; capped?: boolean; last?: object } = {}) {
	const sessionManager = SessionManager.inMemory();
	const calls: string[] = [];
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	const waiting = Promise.withResolvers<void>();
	const slot: ExecutionSlot = {
		release: () => {
			calls.push("release");
		},
		reacquire: async () => {
			calls.push("reacquire");
		},
	};
	const session = {
		sessionManager,
		executionSlot: slot,
		model: undefined,
		autoRetryEnabled: overrides.autoRetry ?? true,
		costGate: { check: () => (overrides.capped ? { spent: 2, cap: 1, message: "capped" } : undefined) },
		getLastAssistantMessage: () => overrides.last ?? { role: "assistant", stopReason: "error" },
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			listeners.add(listener);
			waiting.resolve();
			return () => listeners.delete(listener);
		},
		retry: async () => {
			calls.push("retry");
			return true;
		},
	} as unknown as AgentSession;
	const emit = (event: AgentSessionEvent) => {
		for (const listener of listeners) listener(event);
	};
	// Resolves once the continuation journaled its pause, gave the slot back and began the wait.
	return { session, sessionManager, calls, emit, waiting: waiting.promise };
}

function quotaRun(session: AgentSession, overrides: Partial<QuotaRecoveryRun> = {}) {
	const progress = { id: "Worker" } as AgentProgress;
	const published: AgentProgress["retryState"][] = [];
	const run: QuotaRecoveryRun = {
		session,
		signal: new AbortController().signal,
		progress,
		publish: () => published.push(progress.retryState && { ...progress.retryState }),
		deadlineMs: undefined,
		exhaustion: { resetAtMs: Date.now() + 20, errorMessage: "429 usage limit" },
		cutOff: () => false,
		...overrides,
	};
	return { run, progress, published };
}

const phases = (manager: SessionManager) =>
	manager
		.getBranch()
		.flatMap(entry =>
			entry.type === "custom" && entry.customType === QUOTA_RECOVERY_CUSTOM_TYPE && isRecord(entry.data)
				? [entry.data.phase]
				: [],
		);

describe("subagent quota continuation", () => {
	it("journals the pause first, frees the slot for the wait, then resumes the failed turn on the same session", async () => {
		const { session, sessionManager, calls } = fakeSession();
		const { run, progress, published } = quotaRun(session);
		expect(await continueAfterQuotaExhaustion(run)).toBe(true);
		expect(phases(sessionManager)).toEqual(["pause", "resume"]);
		expect(calls).toEqual(["release", "reacquire", "retry"]);
		expect(published[0]).toMatchObject({ recoveryAttempt: 1, attempt: 1, maxAttempts: 2 });
		expect(progress.retryState).toBeUndefined();
		expect(progress.quotaRecoveries).toBe(1);
	});

	it("allows at most two continuations per assignment, then a settled assignment starts over", async () => {
		const { session, sessionManager, calls } = fakeSession();
		expect(await continueAfterQuotaExhaustion(quotaRun(session).run)).toBe(true);
		expect(await continueAfterQuotaExhaustion(quotaRun(session).run)).toBe(true);
		expect(await continueAfterQuotaExhaustion(quotaRun(session).run)).toBe(false);
		expect(calls.filter(call => call === "retry")).toHaveLength(2);
		await settleQuotaRecovery(session, false);
		expect(readQuotaRecoveryJournal(sessionManager.getBranch()).consumed).toBe(0);
		expect(await continueAfterQuotaExhaustion(quotaRun(session).run)).toBe(true);
	});

	it("never continues past a cancel, and closes the journal for good", async () => {
		const { session, sessionManager, calls, waiting } = fakeSession();
		const controller = new AbortController();
		const { run } = quotaRun(session, {
			signal: controller.signal,
			exhaustion: { resetAtMs: Date.now() + 60_000, errorMessage: "429" },
		});
		const continuing = continueAfterQuotaExhaustion(run);
		await waiting;
		controller.abort(new Error("cancelled"));
		expect(await continuing).toBe(false);
		expect(calls).toEqual(["release"]);
		expect(phases(sessionManager)).toEqual(["pause", "end"]);
		expect(readQuotaRecoveryJournal(sessionManager.getBranch()).pending).toBeUndefined();
	});

	it("does not retry if cancellation races successful slot re-admission", async () => {
		const { session, calls, sessionManager } = fakeSession();
		const controller = new AbortController();
		const { run } = quotaRun(session, { signal: controller.signal });
		session.executionSlot!.reacquire = async () => controller.abort();
		expect(await continueAfterQuotaExhaustion(run)).toBe(false);
		expect(calls).not.toContain("retry");
		expect(readQuotaRecoveryJournal(sessionManager.getBranch()).pending).toBeUndefined();
	});

	it("keeps a pause pending through a process shutdown, and a revival honors it without a fresh signal", async () => {
		const { session, sessionManager, calls, waiting } = fakeSession();
		const controller = new AbortController();
		const { run } = quotaRun(session, {
			signal: controller.signal,
			exhaustion: { resetAtMs: Date.now() + 60, errorMessage: "429" },
			cutOff: () => true,
		});
		const continuing = continueAfterQuotaExhaustion(run);
		await waiting;
		controller.abort(new Error("shutdown"));
		expect(await continuing).toBe(false);
		await settleQuotaRecovery(session, true);
		expect(readQuotaRecoveryJournal(sessionManager.getBranch()).pending?.attempt).toBe(1);
		// The revived drive has no exhaustion event of its own: the journal carries the wake and its count.
		const revived = quotaRun(session, { exhaustion: undefined });
		expect(await continueAfterQuotaExhaustion(revived.run)).toBe(true);
		expect(phases(sessionManager)).toEqual(["pause", "resume"]);
		expect(calls.filter(call => call === "retry")).toHaveLength(1);
	});

	it("an explicit model switch wakes the post-exhaustion wait", async () => {
		const { session, calls, emit, waiting } = fakeSession();
		const { run } = quotaRun(session, { exhaustion: { resetAtMs: Date.now() + 3_600_000, errorMessage: "429" } });
		const continuing = continueAfterQuotaExhaustion(run);
		await waiting;
		emit({ type: "model_changed", model: "openai/gpt-4o-mini" });
		expect(await continuing).toBe(true);
		expect(calls).toEqual(["release", "reacquire", "retry"]);
	});

	it.each([
		["the reset lies past the run's deadline", {}, { deadlineMs: Date.now() + 10 }],
		["auto-retry is disabled", { autoRetry: false }, {}],
		["the cost cap is reached", { capped: true }, {}],
		[
			"the failed turn is a provider policy denial",
			{
				last: {
					role: "assistant",
					stopReason: "error",
					stopDetails: { type: "refusal", category: "provider_policy" },
					errorMessage: "Codex error event: Request blocked. (code=invalid_request_error)",
				},
			},
			{},
		],
		["the failure carried no stated reset", {}, { exhaustion: undefined }],
	] as const)("does not pause when %s", async (_label, sessionOverrides, runOverrides) => {
		const { session, sessionManager, calls } = fakeSession(sessionOverrides);
		const { run } = quotaRun(session, {
			exhaustion: { resetAtMs: Date.now() + 1_000, errorMessage: "429" },
			...runOverrides,
		});
		expect(await continueAfterQuotaExhaustion(run)).toBe(false);
		expect(phases(sessionManager)).toEqual([]);
		expect(calls).toEqual([]);
	});
});
