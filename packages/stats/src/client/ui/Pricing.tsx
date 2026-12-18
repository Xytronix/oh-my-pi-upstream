import { formatCompact, formatCost, formatEstimatedCost } from "../data/formatters";
import { PROVENANCE_META, provenanceBreakdownTitle, provenanceTitle } from "../data/pricing";
import type { CostProvenance, UnifiedSessionUsage } from "../types";
import { Badge } from "./Badge";

/** Provenance pill with an explanatory tooltip (and the pricer's reason when known). */
export function ProvenanceBadge({ provenance, reason }: { provenance: CostProvenance; reason?: string | null }) {
	return (
		<span className="provenance" title={provenanceTitle(provenance, reason)}>
			<Badge tone={PROVENANCE_META[provenance].tone}>{PROVENANCE_META[provenance].label}</Badge>
		</span>
	);
}

/** One request's cost: unknown spend reads N/A, never $0. */
export function RequestCost({
	cost,
	provenance,
	reason,
	digits = 4,
}: {
	cost: number;
	provenance: CostProvenance;
	reason?: string | null;
	digits?: number;
}) {
	return (
		<span className="num" title={provenanceTitle(provenance, reason)}>
			{provenance === "unpriced" ? "N/A" : formatCost(cost, digits)}
		</span>
	);
}

type CostUsage = Pick<
	UnifiedSessionUsage,
	"totalCost" | "requests" | "unpricedRequests" | "noUsageRequests" | "costProvenance"
>;

/**
 * An aggregate's API-equivalent cost with markers for requests it could not
 * price and zero-usage attempts; the tooltip breaks requests down by provenance.
 */
export function UsageCost({ usage }: { usage: CostUsage }) {
	return (
		<span className="usage-cost" title={provenanceBreakdownTitle(usage)}>
			<span className="num">{formatEstimatedCost(usage.totalCost, usage.unpricedRequests)}</span>
			{(usage.unpricedRequests > 0 || usage.noUsageRequests > 0) && (
				<span className="usage-cost-markers">
					{usage.unpricedRequests > 0 && (
						<span className="usage-cost-marker" data-tone="warn">
							+{formatCompact(usage.unpricedRequests)} unpriced
						</span>
					)}
					{usage.noUsageRequests > 0 && (
						<span className="usage-cost-marker">{formatCompact(usage.noUsageRequests)} no-usage</span>
					)}
				</span>
			)}
		</span>
	);
}
