/**
 * View models for the gateway transport view. Gateway observations are not
 * additive: linked requests are already counted under their journal's source,
 * gateway-only requests are the `gateway` source, and excluded (unjournaled)
 * requests are never counted. These helpers keep that split explicit.
 */

import type { GatewayClientStats, GatewayTotals } from "../types";
import type { Tone } from "../ui/Badge";
import { formatCompact, formatCost, formatInteger } from "./formatters";
import { SOURCE_META } from "./sources";

export type GatewaySubsetKey = "linked" | "gatewayOnly" | "pending" | "excluded";

export interface GatewaySubset {
	key: GatewaySubsetKey;
	label: string;
	description: string;
	requests: number;
	/** Raw charge the gateway observed; `null` when no request in the subset reported one. */
	observedCost: number | null;
	/** How the subset enters the dashboard's additive totals. */
	accounting: string;
	accountingTone: Tone;
	color: string;
}

/** Accounting subsets in display order; together they partition the observed requests. */
export function buildGatewaySubsets(totals: GatewayTotals): GatewaySubset[] {
	return [
		{
			key: "linked",
			label: "Linked",
			description: "Matched to an omp or AgentsView journal",
			requests: totals.linkedRequests,
			observedCost: totals.linkedCost,
			accounting: "Counted under its journal's source",
			accountingTone: "neutral",
			color: "#5b8cff",
		},
		{
			key: "gatewayOnly",
			label: "Gateway-only",
			description: "No journal recorded the request",
			requests: totals.gatewayOnlyRequests,
			observedCost: totals.gatewayOnlyCost,
			accounting: "Counted as the Gateway source",
			accountingTone: "accent",
			color: SOURCE_META.gateway.color,
		},
		{
			key: "pending",
			label: "Pending",
			description: "Waiting for a journal before it is counted",
			requests: totals.pendingRequests,
			observedCost: totals.pendingCost,
			accounting: "Not counted yet",
			accountingTone: "warn",
			color: "#2dd4bf",
		},
		{
			key: "excluded",
			label: "Excluded",
			description: "Journaled client, but no journal matched",
			requests: totals.unjournaledRequests,
			observedCost: totals.unjournaledGateway.totalCost,
			accounting: "Never counted",
			accountingTone: "neutral",
			color: "#6c6c74",
		},
	];
}

/** Explains excluded journaled-client traffic beside additive totals. */
export function excludedGatewayNote(requests: number, observedCost: number | null): string {
	const cost = observedCost === null ? "" : ` (${formatCost(observedCost)} observed)`;
	return `The gateway also saw ${formatInteger(requests)} request${requests === 1 ? "" : "s"} from journaled clients that no journal recorded${cost}. They are excluded and never added to these totals.`;
}

/** Observed gateway charge; `N/A` when the gateway reported none. */
export function formatObservedCost(value: number | null): string {
	return value === null ? "N/A" : formatCost(value);
}

/** Gateway counter that may be unmeasured. */
export function formatMeasuredCompact(value: number | null): string {
	return value === null ? "–" : formatCompact(value);
}

/** Badge tone for a raw upstream status. */
export function gatewayStatusTone(status: string | null): Tone {
	switch (status?.trim().toLowerCase()) {
		case "success":
			return "ok";
		case "error":
		case "failed":
		case "timeout":
			return "bad";
		case "cancelled":
		case "canceled":
		case "aborted":
			return "warn";
		default:
			return "neutral";
	}
}

/** Primary and secondary label of a client row: app (or user agent), then key and agent. */
export function gatewayClientLabel(row: GatewayClientStats): { primary: string; secondary: string } {
	const primary = row.app ?? row.userAgent ?? "Unknown client";
	const details = [row.virtualKeyName ?? "no virtual key", row.app !== null ? row.userAgent : null];
	return { primary, secondary: details.filter((part): part is string => part !== null).join(" · ") };
}
