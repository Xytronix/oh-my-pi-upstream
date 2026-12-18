import { AsyncLocalStorage } from "node:async_hooks";
import type { StatsSource } from "../shared-types";

export const STATS_SOURCES: readonly StatsSource[] = Object.freeze(["omp", "agentsview", "gateway"]);
export type StatsSourceFilter = readonly StatsSource[] | null;
/** Selected canonical routes (`direct`, `bifrost→team-gateway`, …); `null` for every route. */
export type StatsRouteFilter = readonly string[] | null;

export interface StatsFilter {
	sources: StatsSourceFilter;
	routes: StatsRouteFilter;
}

const ALL: StatsFilter = Object.freeze({ sources: null, routes: null });
const filterScope = new AsyncLocalStorage<StatsFilter>();

/** Longest accepted route value and most routes per filter; both bound the bound-parameter list. */
const ROUTE_MAX_LENGTH = 200;
const ROUTE_MAX_COUNT = 32;
/** Canonical route: gateway hops joined by `→` (U+2192); each hop is a gateway or `direct` name. */
const ROUTE_PATTERN = /^[A-Za-z0-9_.:-]+(?:→[A-Za-z0-9_.:-]+)*$/u;
/** Hop separators accepted on input: ASCII `->` and the canonical arrow, either padded by spaces. */
const ROUTE_SEPARATOR = /\s*(?:->|→)\s*/gu;

export class SourceFilterError extends Error {
	constructor(value: string) {
		super(
			`Invalid source filter ${JSON.stringify(value)}. Expected a comma-separated list of: ${STATS_SOURCES.join(", ")}.`,
		);
		this.name = "SourceFilterError";
	}
}

export class RouteFilterError extends Error {
	constructor(value: string) {
		super(
			`Invalid route filter ${JSON.stringify(value.slice(0, ROUTE_MAX_LENGTH))}. Expected a comma-separated list of routes such as direct or bifrost→team-gateway.`,
		);
		this.name = "RouteFilterError";
	}
}

/** Parse the canonical `?source=` whitelist. Missing means all sources; empty is invalid. */
export function parseSourceFilter(value: string | null): StatsSourceFilter {
	if (value === null) return null;
	const selected = value.split(",").map(source => source.trim());
	if (selected.some(source => !STATS_SOURCES.includes(source as StatsSource))) throw new SourceFilterError(value);
	return Object.freeze([...new Set(selected as StatsSource[])]);
}

/**
 * Parse the `?route=` list into canonical routes. Routes are open-ended gateway
 * hop chains, so values are validated by shape and count rather than
 * whitelisted; they only ever reach SQL as bound parameters. ASCII `->` and
 * spaced arrows are normalized to the stored `→` form. Missing means all
 * routes; empty is invalid.
 */
export function parseRouteFilter(value: string | null): StatsRouteFilter {
	if (value === null) return null;
	const selected = value.split(",").map(route => route.trim().replace(ROUTE_SEPARATOR, "→"));
	if (
		selected.length > ROUTE_MAX_COUNT ||
		selected.some(route => route.length > ROUTE_MAX_LENGTH || !ROUTE_PATTERN.test(route))
	) {
		throw new RouteFilterError(value);
	}
	return Object.freeze([...new Set(selected)]);
}

/** Scope a read, including its asynchronous continuations, without mutating process-global filters. */
export function withStatsFilter<T>(filter: StatsFilter, read: () => T): T {
	return filterScope.run(filter, read);
}

/** Scope a read to `sources` across every route. */
export function withSourceFilter<T>(sources: StatsSourceFilter, read: () => T): T {
	return withStatsFilter({ sources, routes: null }, read);
}

export function currentStatsFilter(): StatsFilter {
	return filterScope.getStore() ?? ALL;
}

export function currentSourceFilter(): StatsSourceFilter {
	return currentStatsFilter().sources;
}

export function currentRouteFilter(): StatsRouteFilter {
	return currentStatsFilter().routes;
}

/** Whether any dimension is filtered, so reads must bypass rollups that lack it. */
export function hasStatsFilter(): boolean {
	const { sources, routes } = currentStatsFilter();
	return sources !== null || routes !== null;
}

export function includesSource(source: StatsSource): boolean {
	const selected = currentSourceFilter();
	return selected === null || selected.includes(source);
}

export type BoundPredicate = { sql: string; params: string[] };

function inList(expression: string, values: readonly string[] | null): BoundPredicate | null {
	if (values === null) return null;
	if (values.length === 0) return { sql: "0", params: [] };
	return { sql: `${expression} IN (${values.map(() => "?").join(", ")})`, params: [...values] };
}

/**
 * Bound predicate for the active source and route filters. Both expressions
 * are internal SQL columns/expressions, never request parameters; the route
 * expression defaults to the unqualified `messages.route` column.
 */
export function sourcePredicate(expression = "source", routeExpression = "route"): BoundPredicate {
	const { sources, routes } = currentStatsFilter();
	const parts = [inList(expression, sources), inList(routeExpression, routes)].filter(
		(part): part is BoundPredicate => part !== null,
	);
	if (parts.length === 0) return { sql: "1", params: [] };
	return { sql: parts.map(part => part.sql).join(" AND "), params: parts.flatMap(part => part.params) };
}
