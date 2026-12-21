import type { AssistantMessage, ModelUsageHealth } from "@oh-my-pi/pi-ai";
import { formatDuration, sanitizeText } from "@oh-my-pi/pi-utils";
import { PREVIEW_LIMITS, previewLine, TRUNCATE_LENGTHS } from "../utils/render-utils";
import { formatRetryFallbackSelectorLabel, type RetryFallbackModelLookup } from "./retry-fallback-chains";
import type { ModelFallbackCause } from "./session-entries";

/** A fallback cause before the switch adds the model it leaves. */
export type RetryFallbackCause = Omit<ModelFallbackCause, "from">;

/** Why a failed turn moves the session off its model: a turn the agent loop stopped itself, or a failed request. */
export function failedTurnFallbackCause(message: AssistantMessage): RetryFallbackCause {
	return { trigger: message.errorFromAgentLoop ? "agent-loop" : "request-error", reason: message.errorMessage };
}

/** The reason `retry_fallback_applied` shows for a cause. */
export function describeFallbackCause(cause: RetryFallbackCause): string | undefined {
	switch (cause.trigger) {
		case "request-error":
			return `Request failed: ${cause.reason ?? "provider returned an error without details"}`;
		case "agent-loop":
			return `Turn stopped: ${cause.reason ?? "the agent loop gave no details"}`;
		default:
			return cause.reason;
	}
}

/**
 * The warning shown for `retry_fallback_applied`, by the host terminal and by collab guests: the switch, then its
 * reason as a sanitized, bounded preview.
 */
export function describeFallbackApplied(
	event: { from: string; to: string; reason?: string },
	modelLookup?: Pick<RetryFallbackModelLookup, "find">,
): string {
	const reason = event.reason
		? `\n${previewLine(sanitizeText(event.reason), TRUNCATE_LENGTHS.LINE * PREVIEW_LIMITS.COLLAPSED_LINES)}`
		: "";
	const from = formatRetryFallbackSelectorLabel(event.from, modelLookup);
	const to = formatRetryFallbackSelectorLabel(event.to, modelLookup);
	return `Fallback: ${from} -> ${to}${reason}`;
}

/** Describe the health snapshot that actually caused a preflight switch. */
export function describeUsageFallback(health: ModelUsageHealth, reservePercent: number): string {
	const condition =
		health.state === "reserve"
			? `available quota is at or below the ${reservePercent}% reserve`
			: health.accounts.length === 0
				? "no account is eligible for this model's plan requirements"
				: "all eligible accounts are quota-exhausted or temporarily blocked";
	const now = Date.now();
	let earliestReset = Infinity;
	for (const account of health.accounts) {
		const reset = account.resetsAt;
		if (reset !== undefined && Number.isFinite(reset) && reset > now && reset < earliestReset) {
			earliestReset = reset;
		}
	}
	const reset = Number.isFinite(earliestReset)
		? ` Earliest reported reset in ${formatDuration(earliestReset - now)}.`
		: "";
	return `Usage preflight: ${condition}.${reset} No request was sent to the source model for this attempt.`;
}

/** Describe a preflight switch decided from what the registry already knew, before any usage fetch. */
export function describeKnownUsageBlock(block: { resetsAt?: number }): string {
	const now = Date.now();
	const reset =
		block.resetsAt !== undefined && block.resetsAt > now
			? ` Expected to serve again in ${formatDuration(block.resetsAt - now)}.`
			: "";
	return `Usage preflight: known to be quota-exhausted or cooling down after a rate limit.${reset} No request was sent to the source model for this attempt.`;
}

/**
 * Describe why startup could not use a configured primary selector. `model`
 * is `selector` without its thinking suffix; `known` says whether the catalog
 * holds it at all (it may exist yet be unauthenticated, disabled or out of scope).
 */
export function describeUnresolvedPrimary(model: string, known: boolean): string {
	return known
		? `Model "${model}" is unavailable (no credentials, or not in enabledModels)`
		: `Model "${model}" not found`;
}
