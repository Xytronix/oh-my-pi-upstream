/**
 * Gateway route dimension: the ordered hops a request crossed, joined by the
 * canonical `→` (`direct`, `bifrost`, `bifrost→team-gateway`). Routes are
 * open-ended, so options come from the data in view rather than a fixed list.
 * `null` selects every route and is what the API receives when `?route=` is omitted.
 */

import type { ModelStats } from "../types";

/** One selected route, or `null` for all routes. */
export type RouteSelection = string | null;

/** Display form of a route: hops spaced around the arrow; a legacy row without one is unknown, never guessed. */
export function formatRoute(route: string | null | undefined): string {
	return route ? route.split("→").join(" → ") : "unknown";
}

/** Distinct routes across model aggregates, sorted. */
export function collectModelRoutes(models: readonly Pick<ModelStats, "routes">[]): string[] {
	const routes = new Set<string>();
	for (const model of models) for (const route of model.routes ?? []) routes.add(route);
	return [...routes].sort();
}

/**
 * Route choices for a filter: every available route, plus the selected one
 * when the data in view no longer contains it, so it stays visible and clearable.
 */
export function routeChoices(available: readonly string[], selected: RouteSelection): string[] {
	return selected === null || available.includes(selected) ? [...available] : [...available, selected];
}
