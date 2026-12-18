/**
 * A run's execution capacity: the `task.maxConcurrency` spawn permit and, for a background job, its
 * running-job slot. A run that waits out a provider quota reset gives it back for the wait and holds
 * it again before its next request, so a paused worker never blocks queued work and a resumed one
 * never pushes concurrency past the cap.
 *
 * Calls on one slot are sequential: the run that owns it releases and reacquires it in turn.
 */
export interface ExecutionSlot {
	/** Give the slot back; a no-op while not held. */
	release(): void | Promise<void>;
	/**
	 * Hold the slot again, queued behind earlier waiters; a no-op while held. Rejects, holding nothing,
	 * when `signal` aborts first.
	 */
	reacquire(signal: AbortSignal): Promise<void>;
}

/** `outer` and then `inner`, the order a background spawn first took them (spawn permit, then job slot). */
export function chainExecutionSlots(outer: ExecutionSlot, inner: ExecutionSlot | undefined): ExecutionSlot {
	if (!inner) return outer;
	return {
		async release() {
			await inner.release();
			await outer.release();
		},
		async reacquire(signal) {
			await outer.reacquire(signal);
			try {
				await inner.reacquire(signal);
			} catch (error) {
				await outer.release();
				throw error;
			}
		},
	};
}

/**
 * A view of `slot` that knows locally whether it is held, so a reacquire before every prompt costs
 * nothing while held, even when `slot` lives on another thread.
 */
export function localExecutionSlot(slot: ExecutionSlot): ExecutionSlot {
	let held = true;
	return {
		async release() {
			if (!held) return;
			held = false;
			await slot.release();
		},
		async reacquire(signal) {
			if (held) return;
			await slot.reacquire(signal);
			held = true;
		},
	};
}
