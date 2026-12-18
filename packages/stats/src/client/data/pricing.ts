/**
 * Cost provenance labels: where a request's API-equivalent cost came from.
 * Shared by every view that prices requests so the wording never drifts.
 */

import type { Tone } from "../ui/Badge";
import type { CostProvenance, UnifiedSessionUsage, UnpricedModelStats } from "../types";
import { formatInteger } from "./formatters";

export interface ProvenanceMeta {
	label: string;
	tone: Tone;
	/** Tooltip sentence explaining the provenance. */
	description: string;
}

/** Display order: known charges first, unknown spend last. */
export const PROVENANCES: readonly CostProvenance[] = [
	"source",
	"catalog-public",
	"catalog-gateway",
	"catalog-free",
	"no-usage",
	"non-billable",
	"unpriced",
];

export const PROVENANCE_META: Record<CostProvenance, ProvenanceMeta> = {
	source: {
		label: "Recorded",
		tone: "ok",
		description: "The source recorded this charge itself.",
	},
	"catalog-public": {
		label: "Catalog",
		tone: "neutral",
		description: "Priced from the public catalog rate card at the request time, including cache reads and writes.",
	},
	"catalog-gateway": {
		label: "Gateway catalog",
		tone: "neutral",
		description: "Priced from the gateway's published rate card cached during model discovery.",
	},
	"catalog-free": {
		label: "Free",
		tone: "ok",
		description: "The catalog explicitly marks this model or route free, so $0 is a known price.",
	},
	"no-usage": {
		label: "No usage",
		tone: "neutral",
		description: "A confirmed zero-token attempt without a source charge; counted as a request at $0.",
	},
	"non-billable": {
		label: "Non-billable",
		tone: "neutral",
		description: "A synthetic transcript placeholder, not a billable provider request.",
	},
	unpriced: {
		label: "Unpriced",
		tone: "warn",
		description: "No recorded or catalog price: the cost is unknown, not $0, and is excluded from estimates.",
	},
};

/** Tooltip for one request's cost: what the provenance means, plus the pricer's own reason when it gave one. */
export function provenanceTitle(provenance: CostProvenance, reason: string | null | undefined): string {
	const meta = PROVENANCE_META[provenance];
	return reason ? `${meta.label}: ${meta.description}\nReason: ${reason}` : `${meta.label}: ${meta.description}`;
}

/** Tooltip breaking an aggregate's requests down by provenance, known charges first. */
export function provenanceBreakdownTitle(usage: Pick<UnifiedSessionUsage, "costProvenance" | "requests">): string {
	const lines = PROVENANCES.filter(provenance => usage.costProvenance[provenance] > 0).map(
		provenance =>
			`${PROVENANCE_META[provenance].label}: ${formatInteger(usage.costProvenance[provenance])} request${usage.costProvenance[provenance] === 1 ? "" : "s"}`,
	);
	return lines.length > 0 ? lines.join("\n") : "No requests";
}

/** Unpriced requests per pricing reason, busiest first, for the summary chips. */
export function summarizeUnpricedReasons(
	rows: readonly UnpricedModelStats[],
): { reason: string; requests: number; models: number }[] {
	const byReason = new Map<string, { requests: number; models: number }>();
	for (const row of rows) {
		const reason = row.reason ?? "No reason recorded";
		const entry = byReason.get(reason) ?? { requests: 0, models: 0 };
		entry.requests += row.requests;
		entry.models++;
		byReason.set(reason, entry);
	}
	return [...byReason]
		.map(([reason, entry]) => ({ reason, ...entry }))
		.sort((a, b) => b.requests - a.requests || a.reason.localeCompare(b.reason));
}
