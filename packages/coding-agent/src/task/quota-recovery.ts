/**
 * Automatic continuation of a subagent's assignment once its provider quota ran out.
 *
 * A turn can fail after normal retries, credential rotation and eligible fallbacks are spent on a rate
 * or usage limit the provider says lifts at a known time (`auto_retry_end.quotaResetAtMs`). The run then
 * does not fail: it journals the pause in its own transcript, gives its execution slot back, waits for
 * the reset (an explicit model switch or a recovered credential ends the wait sooner), holds a slot
 * again, journals the resume and retries the failed turn on the same session. An assignment gets at
 * most {@link MAX_QUOTA_RECOVERIES} continuations, counted across model changes and restarts.
 *
 * A pause still pending when the process ends survives it: `omp --restore` revives the subagent
 * ({@link pendingQuotaPause}) and its drive goes on waiting for the journaled reset. A cancel, a
 * deadline, a cost cap or disabled auto-retry never continue; a resume is journaled before its
 * retry is sent, so a crash cannot send it twice.
 */
import { sleepUntil } from "@oh-my-pi/pi-utils";
import { formatModelStringWithRouting } from "../config/model-resolver";
import type { AgentSession } from "../session/agent-session";
import { watchCredentialRecovery } from "../session/credential-recovery";
import { isProviderPolicyDenial } from "../session/provider-refusal";
import type { SessionEntry } from "../session/session-entries";
import type { AgentProgress } from "./task-details";

export const QUOTA_RECOVERY_CUSTOM_TYPE = "subagent_quota_recovery";
/** Automatic continuations one assignment may consume. */
export const MAX_QUOTA_RECOVERIES = 2;

/** A journaled wait for a provider quota reset, recorded before the wait starts. */
export interface QuotaPause {
	phase: "pause";
	/** Which continuation of the assignment (1..{@link MAX_QUOTA_RECOVERIES}) the wait leads to. */
	attempt: number;
	/** Epoch ms the provider stated the limit lifts. */
	resetAtMs: number;
	errorMessage: string;
	/** Epoch ms the run's wall-clock cap stops it; a revival keeps it. */
	deadlineMs?: number;
}

/**
 * The quota journal of a subagent transcript. `resume` is written before the retry is sent; `end`
 * closes the assignment (it settled, or its pause was cancelled) so the next one starts a fresh count.
 */
export type QuotaRecoveryRecord = QuotaPause | { phase: "resume"; attempt: number } | { phase: "end" };

/** What the journal says about the current assignment. */
export interface QuotaRecoveryJournal {
	/** Continuations consumed, a pending pause included. */
	consumed: number;
	/** Continuations whose retry was sent. */
	resumed: number;
	/** The pause no resume, end or later message followed: a wake still owed. */
	pending?: QuotaPause;
}

function quotaRecoveryRecord(entry: SessionEntry): QuotaRecoveryRecord | undefined {
	if (entry.type !== "custom" || entry.customType !== QUOTA_RECOVERY_CUSTOM_TYPE) return undefined;
	const data = entry.data as Partial<QuotaPause> | Partial<QuotaRecoveryRecord> | undefined;
	if (data?.phase === "end") return { phase: "end" };
	if (data?.phase !== "pause" && data?.phase !== "resume") return undefined;
	if (data.attempt !== 1 && data.attempt !== MAX_QUOTA_RECOVERIES) return undefined;
	if (data.phase === "resume") return { phase: "resume", attempt: data.attempt };
	const pause = data as Partial<QuotaPause>;
	if (typeof pause.resetAtMs !== "number" || !Number.isSafeInteger(pause.resetAtMs) || pause.resetAtMs <= 0) {
		return undefined;
	}
	return {
		phase: "pause",
		attempt: data.attempt,
		resetAtMs: pause.resetAtMs,
		errorMessage: typeof pause.errorMessage === "string" ? pause.errorMessage : "",
		...(typeof pause.deadlineMs === "number" ? { deadlineMs: pause.deadlineMs } : {}),
	};
}

/** Reads the quota journal of the transcript's current assignment. */
export function readQuotaRecoveryJournal(entries: readonly SessionEntry[]): QuotaRecoveryJournal {
	let consumed = 0;
	let resumed = 0;
	let pending: QuotaPause | undefined;
	for (const entry of entries) {
		// Any later conversation turn means the failed turn the pause owed a retry is no longer the tail.
		if (entry.type === "message") {
			pending = undefined;
			continue;
		}
		const record = quotaRecoveryRecord(entry);
		if (!record) continue;
		if (record.phase === "end") {
			consumed = 0;
			resumed = 0;
			pending = undefined;
		} else if (record.phase === "pause") {
			consumed = Math.max(consumed, record.attempt);
			pending = record;
		} else {
			resumed = Math.max(resumed, record.attempt);
			pending = undefined;
		}
	}
	return { consumed, resumed, ...(pending ? { pending } : {}) };
}

/** The pause a restored subagent still owes a retry, when its transcript ended inside one. */
export function pendingQuotaPause(entries: readonly SessionEntry[]): QuotaPause | undefined {
	return readQuotaRecoveryJournal(entries).pending;
}

/** The failed turn's provider-stated reset, from its closing `auto_retry_end`. */
export interface QuotaExhaustion {
	resetAtMs: number;
	errorMessage: string;
}

/** The run a continuation belongs to. */
export interface QuotaRecoveryRun {
	session: AgentSession;
	/** The run's stop: a cancel, its deadline, its budget or a process shutdown. */
	signal: AbortSignal;
	progress: AgentProgress;
	publish(): void;
	/** Epoch ms the run's wall-clock cap stops it. */
	deadlineMs: number | undefined;
	/** The failed turn's exhaustion; absent when its retries did not end on a stated reset. */
	exhaustion: QuotaExhaustion | undefined;
	/** Whether a stop is the process ending (`--restore` goes on with a pending pause). */
	cutOff(): boolean;
}

async function journal(session: AgentSession, record: QuotaRecoveryRecord): Promise<void> {
	session.sessionManager.appendCustomEntry(QUOTA_RECOVERY_CUSTOM_TYPE, record);
	await session.sessionManager.flush();
}

/**
 * Sleeps until `resetAtMs`. An explicit switch to another model or a credential that recovers for the
 * current one ends the wait sooner; only `signal` rejects.
 */
async function waitForQuotaReset(session: AgentSession, resetAtMs: number, signal: AbortSignal): Promise<void> {
	const wake = new AbortController();
	const model = session.model;
	const selector = model ? formatModelStringWithRouting(model) : undefined;
	const stopModelWatch = session.subscribe(event => {
		if (event.type === "model_changed" && event.model !== selector) wake.abort();
	});
	const stopCredentialWatch = model
		? watchCredentialRecovery(
				session.modelRegistry.authStorage,
				{ provider: model.provider, modelId: model.id, sessionId: session.sessionId },
				() => wake.abort(),
			)
		: undefined;
	try {
		await sleepUntil(resetAtMs, AbortSignal.any([signal, wake.signal]));
	} catch (error) {
		if (signal.aborted || !wake.signal.aborted) throw error;
	} finally {
		stopModelWatch();
		stopCredentialWatch?.();
	}
}

/**
 * Continue the assignment after its last turn failed on an exhausted quota: journal the pause (or take
 * the one a previous process journaled), wait for the reset with the slot given back, then retry the
 * failed turn. Returns whether the retry was scheduled; false leaves the failure as the run's result.
 */
export async function continueAfterQuotaExhaustion(run: QuotaRecoveryRun): Promise<boolean> {
	const { session, signal, progress } = run;
	if (signal.aborted) return false;
	const recorded = readQuotaRecoveryJournal(session.sessionManager.getBranch());
	// A journaled pause vouches for its failed tail, which a revived session holds outside active context.
	// A provider prompt-policy denial is never a quota wait: the retry would resend the denied prompt.
	if (!recorded.pending) {
		const last = session.getLastAssistantMessage();
		if (last?.stopReason !== "error" || isProviderPolicyDenial(last)) return false;
	}
	let pause = recorded.pending;
	if (!pause) {
		const { exhaustion } = run;
		if (!exhaustion || recorded.consumed >= MAX_QUOTA_RECOVERIES) return false;
		pause = {
			phase: "pause",
			attempt: recorded.consumed + 1,
			resetAtMs: exhaustion.resetAtMs,
			errorMessage: exhaustion.errorMessage,
			...(run.deadlineMs !== undefined ? { deadlineMs: run.deadlineMs } : {}),
		};
	}
	const deadlineMs =
		run.deadlineMs === undefined || pause.deadlineMs === undefined
			? (run.deadlineMs ?? pause.deadlineMs)
			: Math.min(run.deadlineMs, pause.deadlineMs);
	// Re-checked for a journaled pause too: settings, spend or the clock may have moved since.
	if (
		!session.autoRetryEnabled ||
		session.costGate.check() !== undefined ||
		(deadlineMs !== undefined && Math.max(Date.now(), pause.resetAtMs) >= deadlineMs)
	) {
		if (recorded.pending) await journal(session, { phase: "end" });
		return false;
	}
	// Durable before the wait: a restart honors it, and the count holds across processes.
	if (!recorded.pending) await journal(session, pause);

	const startedAtMs = Date.now();
	progress.retryState = {
		attempt: pause.attempt,
		maxAttempts: MAX_QUOTA_RECOVERIES,
		delayMs: Math.max(0, pause.resetAtMs - startedAtMs),
		errorMessage: pause.errorMessage,
		startedAtMs,
		recoveryAttempt: pause.attempt,
		...(deadlineMs !== undefined ? { deadlineMs } : {}),
	};
	progress.retryFailure = undefined;
	run.publish();
	const slot = session.executionSlot;
	try {
		await slot?.release();
		await waitForQuotaReset(session, pause.resetAtMs, signal);
		await slot?.reacquire(signal);
	} catch (error) {
		progress.retryState = undefined;
		run.publish();
		if (!signal.aborted) throw error;
		// A process ending keeps the pause for `--restore`; any other stop ends it for good.
		if (!run.cutOff()) await journal(session, { phase: "end" });
		return false;
	}
	// A cancel, a newly exhausted shared budget or an operator turn can win
	// while this run queues for its slot. Only the same failed turn may retry.
	const eligible = () =>
		!signal.aborted &&
		(deadlineMs === undefined || Date.now() < deadlineMs) &&
		session.autoRetryEnabled &&
		session.costGate.check() === undefined;
	progress.retryState = undefined;
	if (!eligible() || pendingQuotaPause(session.sessionManager.getBranch())?.attempt !== pause.attempt) {
		if (!run.cutOff()) await journal(session, { phase: "end" });
		run.publish();
		return false;
	}
	// Claim before dispatch. A crash or cancellation after this point must not replay side effects.
	await journal(session, { phase: "resume", attempt: pause.attempt });
	const sent = eligible() && (await session.retry({ replayTools: false }));
	if (sent) progress.quotaRecoveries = pause.attempt;
	run.publish();
	return sent;
}

/**
 * Close the assignment's quota journal once its drive settled, so the agent's next assignment starts
 * a fresh count. A run cut off by the process ending keeps it open: `--restore` goes on with it.
 */
export async function settleQuotaRecovery(session: AgentSession, cutOff: boolean): Promise<void> {
	if (cutOff || readQuotaRecoveryJournal(session.sessionManager.getBranch()).consumed === 0) return;
	await journal(session, { phase: "end" });
}
