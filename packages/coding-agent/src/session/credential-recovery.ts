import { logger, MAX_TIMER_DELAY_MS } from "@oh-my-pi/pi-utils";
import type { AuthStorage } from "./auth-storage";

/** The request a quota pause holds: its provider, model and credential-affinity session. */
export interface CredentialRecoveryTarget {
	provider: string;
	modelId: string;
	sessionId: string | undefined;
}

/**
 * Calls `onRecover` once a credential that can serve `target` is newly added or newly unblocked:
 * a provider-timed block that lifted (checked again at its deadline) or any block lifting early.
 * A guessed backoff expiring is not evidence of restored quota. Returns the stop function.
 */
export function watchCredentialRecovery(
	auth: AuthStorage,
	target: CredentialRecoveryTarget,
	onRecover: () => void,
): () => void {
	const { provider, modelId, sessionId } = target;
	let previous = new Map(
		auth.limits.credentialBlocks(provider, sessionId, modelId).map(block => [block.credentialId, block]),
	);
	let timer: NodeJS.Timeout | undefined;
	let queued = false;
	let stopped = false;
	const check = (): void => {
		queued = false;
		if (stopped) return;
		clearTimeout(timer);
		try {
			const current = auth.limits.credentialBlocks(provider, sessionId, modelId);
			const now = Date.now();
			let nextDeadline = Infinity;
			for (const block of current) {
				if (block.blockedUntilMs === undefined) {
					const prior = previous.get(block.credentialId);
					// A guessed backoff expiring is not evidence of restored quota,
					// even if an unrelated auth change happens to arrive afterward.
					if (
						prior === undefined ||
						(prior.blockedUntilMs !== undefined && (prior.providerTimed || prior.blockedUntilMs > now))
					) {
						onRecover();
						return;
					}
				} else if (block.providerTimed) {
					nextDeadline = Math.min(nextDeadline, block.blockedUntilMs);
				}
			}
			previous = new Map(current.map(block => [block.credentialId, block]));
			if (Number.isFinite(nextDeadline)) {
				// Long quota windows can exceed the platform's single-timer limit.
				timer = setTimeout(check, Math.min(MAX_TIMER_DELAY_MS, Math.max(1, nextDeadline - now))).unref();
			}
		} catch (err) {
			logger.debug("credential recovery check failed", { provider, err: String(err) });
		}
	};
	const scheduleCheck = (): void => {
		// Pool notifications precede some local mutations' final bookkeeping.
		// Defer the read and coalesce changes to credentials and their blocks.
		if (queued || stopped) return;
		queued = true;
		queueMicrotask(check);
	};
	const unsubscribe = auth.credentials.onGeneration(scheduleCheck);
	scheduleCheck();
	return () => {
		stopped = true;
		unsubscribe();
		clearTimeout(timer);
	};
}
