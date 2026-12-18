/**
 * The dashboard-wide usage source filter. Canonical sources partition every
 * request exactly once, so any selection can be summed; `null` selects all of
 * them and is what the API receives when `?source=` is omitted.
 */

import type { StatsSource } from "../types";

/** Canonical sources in display (and URL) order. */
export const STATS_SOURCES: readonly StatsSource[] = ["omp", "agentsview", "gateway"];

/** Selected sources in canonical order; `null` for all sources. Never empty. */
export type SourceSelection = readonly StatsSource[] | null;

export interface SourceMeta {
	label: string;
	color: string;
	/** What a request attributed to this source is. */
	description: string;
}

export const SOURCE_META: Record<StatsSource, SourceMeta> = {
	omp: {
		label: "omp",
		color: "var(--chart-primary)",
		description: "Local omp session transcripts",
	},
	agentsview: {
		label: "AgentsView",
		color: "#9d7bff",
		description: "Sessions imported from AgentsView",
	},
	gateway: {
		label: "Gateway",
		color: "#f5b54a",
		description: "Gateway requests with no matching omp or AgentsView journal",
	},
};

function isStatsSource(value: string): value is StatsSource {
	return (STATS_SOURCES as readonly string[]).includes(value);
}

/**
 * Canonical selection for a set of source names: unknown names dropped,
 * duplicates folded, canonical order. Nothing or everything selected is `null`.
 */
export function normalizeSources(values: Iterable<string>): SourceSelection {
	const picked = new Set<string>();
	for (const value of values) if (isStatsSource(value)) picked.add(value);
	const selected = STATS_SOURCES.filter(source => picked.has(source));
	return selected.length === 0 || selected.length === STATS_SOURCES.length ? null : selected;
}

/** Parse the comma-separated `source` URL parameter. */
export function parseSourceParam(value: string | null): SourceSelection {
	return value === null ? null : normalizeSources(value.split(","));
}

/** The `source` URL parameter for a selection; `null` when every source is selected. */
export function formatSourceParam(selection: SourceSelection): string | null {
	return selection === null ? null : selection.join(",");
}

/**
 * Selection after clicking `source`: from all sources, narrow to that source;
 * otherwise toggle it. Clearing the last source returns to all sources.
 */
export function toggleSource(selection: SourceSelection, source: StatsSource): SourceSelection {
	if (selection === null) return [source];
	return normalizeSources(
		selection.includes(source) ? selection.filter(selected => selected !== source) : [...selection, source],
	);
}

export function includesSource(selection: SourceSelection, source: StatsSource): boolean {
	return selection === null || selection.includes(source);
}

/** Prose name of a selection ("all sources", "omp and Gateway"). */
export function describeSources(selection: SourceSelection): string {
	if (selection === null) return "all sources";
	const labels = selection.map(source => SOURCE_META[source].label);
	return labels.length === 1 ? labels[0] : `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;
}
