/**
 * Recursion guard (report §5.3, INVARIANT-I3/I4).
 *
 * A decision must never trigger a decision. Depth follows the async decision
 * chain, not concurrent calls sharing a session. Admission precedes state building.
 *
 * The guard keys on ORIGIN (`decisionDepth` and advisor-session identity), not
 * on `agentKind`: an `agentKind === "sub"` rule would have disabled exactly
 * the subagent stop screening that area E exists to provide.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { DecisionCallContext } from "./types";

export interface GuardLimits {
	/** `decision.maxDepth`: 0 = no nesting at all. */
	maxDepth: number;
	/** `decision.maxSpawnDepth`: ceiling for decision-caused spawns. */
	maxSpawnDepth: number;
}

export const DEFAULT_GUARD_LIMITS: GuardLimits = { maxDepth: 0, maxSpawnDepth: 1 };

export interface GuardVerdict {
	allowed: boolean;
	/** Depth this call would run at. */
	depth: number;
	/** Templated reason, only when blocked. */
	reason?: "recursion-guard";
}

// An active chain survives changes of session or Settings/runtime identity.
const activeDecisionDepth = new AsyncLocalStorage<number>();

export class DecisionGuard {
	readonly #limits: GuardLimits;

	constructor(limits: Partial<GuardLimits> = {}) {
		this.#limits = { ...DEFAULT_GUARD_LIMITS, ...limits };
	}

	/** Check explicit and inherited nesting without claiming a session-wide slot. */
	check(
		ctx: Pick<DecisionCallContext, "depth" | "decisionDepth" | "isAdvisorSession"> & {
			config: Pick<DecisionCallContext["config"], "mode">;
		},
	): GuardVerdict {
		const current = Math.max(ctx.depth, activeDecisionDepth.getStore() ?? 0);
		if (current > this.#limits.maxDepth) {
			return { allowed: false, depth: current, reason: "recursion-guard" };
		}
		if (
			ctx.config.mode !== "shadow" &&
			(ctx.isAdvisorSession || (ctx.decisionDepth > 0 && ctx.decisionDepth >= this.#limits.maxSpawnDepth))
		) {
			return { allowed: false, depth: current, reason: "recursion-guard" };
		}
		return { allowed: true, depth: current + 1 };
	}

	/** Scope admitted work and its async descendants; siblings retain their own depth. */
	run<T>(depth: number, callback: () => T): T {
		return activeDecisionDepth.run(depth, callback);
	}
}
