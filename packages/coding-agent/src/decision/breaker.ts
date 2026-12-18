/**
 * Circuit breaker for decision backends (report §5.7).
 *
 * `closed → open → half-open → closed`, per (feature, backend) plus one
 * global breaker:
 *   - `failureThreshold` consecutive timeouts / transport faults / 5xx ⇒ the
 *     FEATURE breaker opens for `cooldownMs`, then admits `halfOpenProbes`.
 *   - 401/403 (auth) and 402 (billing) ⇒ the GLOBAL breaker opens immediately,
 *     with no retry and one log line, and stays open until settings/env
 *     change. Rationale (scoped): the direct decision client holds exactly one
 *     credential and no candidate list, so there is nothing to rotate to and a
 *     retry can only burn the interactive budget.
 *   - ≥3 validation failures ⇒ contract drift, treated as a feature failure.
 */

import { logger } from "@oh-my-pi/pi-utils";
import type { DecisionBackendId, DecisionBreakerState, DecisionError, DecisionFeature } from "./types";

export interface BreakerLimits {
	failureThreshold: number;
	cooldownMs: number;
	halfOpenProbes: number;
}

export const DEFAULT_BREAKER_LIMITS: BreakerLimits = { failureThreshold: 3, cooldownMs: 60_000, halfOpenProbes: 1 };

/**
 * What a backend error does to breaker state.
 *
 * `ignore`        — user cancellation: no increment, ever (§6.2).
 * `failure`       — counts toward the feature threshold.
 * `feature-open`  — opens THIS feature's breaker immediately (contract drift:
 *                   the pinned model rotated under us, §5.5).
 * `terminal-open` — opens the global breaker immediately.
 */
export type BreakerSignal = "ignore" | "failure" | "feature-open" | "terminal-open";

/** Error code a backend sets when the response model is not the pinned one. */
export const MODEL_MISMATCH_CODE = "model-mismatch";

/**
 * Map a backend error onto its breaker signal.
 *
 * Exported so backends never reimplement the 401/402 rule: they report a
 * `DecisionError`, the breaker decides what it means.
 */
export function classifyBreakerSignal(error: DecisionError | undefined): BreakerSignal {
	if (!error) return "ignore";
	if (error.kind === "cancelled") return "ignore";
	if (error.kind === "auth" || error.kind === "quota") return "terminal-open";
	if (error.httpStatus === 401 || error.httpStatus === 402 || error.httpStatus === 403) return "terminal-open";
	// An unannounced model rotation is not a transient fault: stop asking this
	// feature's backend until the pin is reconciled (§5.5).
	if (error.code === MODEL_MISMATCH_CODE) return "feature-open";
	return "failure";
}

interface BreakerCell {
	state: DecisionBreakerState;
	consecutiveFailures: number;
	openedAtMs: number;
	probesInFlight: number;
	lastError?: DecisionError;
}

function freshCell(): BreakerCell {
	return { state: "closed", consecutiveFailures: 0, openedAtMs: 0, probesInFlight: 0 };
}

export interface BreakerDecision {
	/** False ⇒ the caller must abstain `breaker-open`. */
	allowed: boolean;
	state: DecisionBreakerState;
	/** Set when the block came from the global breaker rather than the feature. */
	global: boolean;
}

/**
 * One breaker set per session/Settings scope.
 *
 * Instances are created by the decision entry point and handed to
 * `/decision status`; keeping the state in an object (not module globals)
 * keeps tests independent and matches the per-caller backend instances.
 */
export class DecisionBreaker {
	readonly #limits: BreakerLimits;
	readonly #now: () => number;
	// Runtime keys (`feature:backend`) inserted as features fire ⇒ Map.
	readonly #cells = new Map<string, BreakerCell>();
	#globalOpen = false;
	#globalError: DecisionError | undefined;

	constructor(limits: Partial<BreakerLimits> = {}, now: () => number = Date.now) {
		this.#limits = { ...DEFAULT_BREAKER_LIMITS, ...limits };
		this.#now = now;
	}

	#cell(feature: DecisionFeature, backend: DecisionBackendId): BreakerCell {
		const key = `${feature}:${backend}`;
		let cell = this.#cells.get(key);
		if (!cell) {
			cell = freshCell();
			this.#cells.set(key, cell);
		}
		return cell;
	}

	/** Current state without mutating anything (for `/decision status`). */
	peek(feature: DecisionFeature, backend: DecisionBackendId): DecisionBreakerState {
		if (this.#globalOpen) return "open";
		return this.#cell(feature, backend).state;
	}

	get globalOpen(): boolean {
		return this.#globalOpen;
	}

	get lastGlobalError(): DecisionError | undefined {
		return this.#globalError;
	}

	/**
	 * Admission check. Transitions `open → half-open` once the cooldown has
	 * elapsed and admits at most `halfOpenProbes` concurrent probes.
	 */
	check(feature: DecisionFeature, backend: DecisionBackendId): BreakerDecision {
		if (this.#globalOpen) return { allowed: false, state: "open", global: true };
		const cell = this.#cell(feature, backend);
		if (cell.state === "open") {
			if (this.#now() - cell.openedAtMs < this.#limits.cooldownMs) {
				return { allowed: false, state: "open", global: false };
			}
			cell.state = "half-open";
			cell.probesInFlight = 0;
		}
		if (cell.state === "half-open") {
			if (cell.probesInFlight >= this.#limits.halfOpenProbes) {
				return { allowed: false, state: "half-open", global: false };
			}
			cell.probesInFlight += 1;
			return { allowed: true, state: "half-open", global: false };
		}
		return { allowed: true, state: "closed", global: false };
	}

	/** A completed call with a usable answer: closes the breaker. */
	recordSuccess(feature: DecisionFeature, backend: DecisionBackendId): void {
		const cell = this.#cell(feature, backend);
		cell.state = "closed";
		cell.consecutiveFailures = 0;
		cell.probesInFlight = 0;
		cell.lastError = undefined;
	}

	/** A failed call. Returns the resulting state for logging. */
	recordFailure(
		feature: DecisionFeature,
		backend: DecisionBackendId,
		error: DecisionError | undefined,
	): DecisionBreakerState {
		const signal = classifyBreakerSignal(error);
		const cell = this.#cell(feature, backend);
		cell.probesInFlight = Math.max(0, cell.probesInFlight - 1);
		if (signal === "ignore") return cell.state;
		cell.lastError = error;
		if (signal === "terminal-open") {
			this.#globalOpen = true;
			this.#globalError = error;
			cell.state = "open";
			cell.openedAtMs = this.#now();
			logger.warn("decision: global breaker open (credential/billing failure); no retry", {
				kind: error?.kind,
				httpStatus: error?.httpStatus,
			});
			return "open";
		}
		if (signal === "feature-open") {
			cell.state = "open";
			cell.openedAtMs = this.#now();
			cell.consecutiveFailures += 1;
			logger.warn("decision: feature breaker open (pinned model mismatch)", { detail: error?.detail });
			return "open";
		}
		cell.consecutiveFailures += 1;
		if (cell.state === "half-open" || cell.consecutiveFailures >= this.#limits.failureThreshold) {
			cell.state = "open";
			cell.openedAtMs = this.#now();
		}
		return cell.state;
	}

	/** Settings or env changed: the global latch is released (§5.7). */
	resetGlobal(): void {
		this.#globalOpen = false;
		this.#globalError = undefined;
	}

	reset(): void {
		this.#cells.clear();
		this.resetGlobal();
	}
}
